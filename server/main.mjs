/**
 * 启动器后端入口：HTTP 服务 + 路由 + token 认证 + SSE + 静态资源 + 生命周期。
 * 可被 electron 主进程 import（startServer），也可独立运行：
 *   node server\main.mjs [--browser] [--port 7610]
 *
 * 3.x 特性：
 *  - POST /api/services/{llm,dsh}/restart —— 由启动器独立完成的重启编排，
 *    立即 202 返回（调用方可以是正在被重启的 dsh 会话里的 agent）；
 *  - GET  /api/services/events —— 重启阶段进度 SSE；
 *  - /api/status 携带 versions.launcher 与 restarting 状态；
 *  - 令牌文件 logs\launcher.token（每次启动重新生成）。
 */
import http from 'node:http'
import crypto from 'node:crypto'
import {
  existsSync, readFileSync, writeFileSync, appendFileSync, statSync, openSync, readSync, closeSync,
  mkdirSync, readdirSync, unlinkSync, copyFileSync, statfsSync,
} from 'node:fs'
import { extname, join, basename, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, execFileSync } from 'node:child_process'
// 5.4.75：全部模块改成**动态 import**。原来顶层静态 import 只要有一个模块语法错，
//   整个 main.mjs 就起不来——连「catch 住再走保底引导」的机会都没有（实测：改坏
//   core.mjs 后 main.mjs 直接 SyntaxError 退出，保底引导根本没被触发）。
//   动态 import 把「加载」变成运行时可捕获的失败，保底引导才真正接得住。
let DIRS, ROOT, readConfig, writeConfig, ensureDirs, logPath, modelPath, syncSettings, tcpPortBusy
let waitPortFree, sleep, LAUNCHER_VERSION, resolveCtx, resolveMaxTokens, probeModel, setAutoStart, isAutoStart
let estimateVram, ctxForModel, bumpAutoMoeOverride, autoMoeLayers, moePerLayerMiB, isRouterMode
let llmEngine, strataInstalled, strataModelList, actualLlmParams, ensureBskDaemon
let basaltInstalled, basaltModelList, basaltModelId, basaltCtxFor, BASALT_DIR, engineRegistry
let services, gpu, chat, downloads, versions, bench, launcherUpdate, sessions, resmon
let enablePlugins, runChecks, safeCleanup

// 5.4.75：DIRS 现在是动态加载后才赋值的，顶层不能再直接用。
//   TOKEN_FILE 改成惰性求值（模块加载失败时它也读不到，但保底引导不依赖它）。
let TOKEN_FILE_CACHE = null
function tokenFile() {
  if (TOKEN_FILE_CACHE) return TOKEN_FILE_CACHE
  try { TOKEN_FILE_CACHE = join(DIRS.logs, 'launcher.token') } catch { TOKEN_FILE_CACHE = join(process.cwd(), 'logs', 'launcher.token') }
  return TOKEN_FILE_CACHE
}
const token = crypto.randomBytes(24).toString('hex')

// GUI 宿主（Electron）的 stdout 可能已断管：吞掉 EPIPE，避免 console.log 抛异常。
process.stdout.on('error', () => {})
process.stderr.on('error', () => {})

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message })
}

function sse(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  res.write('retry: 2000\n\n')
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 20000)
  res.on('close', () => clearInterval(keepAlive))
  return {
    send(event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) },
    close() { clearInterval(keepAlive); res.end() },
  }
}

function authorized(req, url) {
  if (req.headers.authorization === `Bearer ${token}`) return true
  return new URL(url, 'http://127.0.0.1').searchParams.get('token') === token
}

function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let data = ''
    req.on('data', chunk => {
      data += chunk
      if (data.length > 1024 * 1024) { req.destroy(); rejectBody(new Error('请求体过大')) }
    })
    req.on('end', () => {
      if (data === '') return resolveBody({})
      try { resolveBody(JSON.parse(data)) } catch { rejectBody(new Error('JSON 解析失败')) }
    })
    req.on('error', rejectBody)
  })
}

// ---------- 模型 API ----------

function listModels() {
  // 【2026-10-19】router 模式下 LLM_MODEL **不再决定加载哪个模型**（启动参数里没有 --model，
  // 具体加载谁由 dsh 会话 / Auto 按需 autoload）。原来这里按文件名比对 LLM_MODEL 打「当前配置」标签，
  // 会让用户以为正在跑那个模型（实测配置写 27B-Q4、实际跑的是 35B-A3B）—— router 模式下不再标 active。
  const routerMode = isRouterMode()
  const active = routerMode ? null : basename(modelPath()).toLowerCase()
  // 5.1.0：实测记录（vram-estimate.json 的 bench 字段）优先于公式 ctx
  let benchMap = null
  try { benchMap = JSON.parse(readFileSync(join(DIRS.models, 'vram-estimate.json'), 'utf8')) } catch { /* 无实测 */ }
  let items = []
  try {
    items = readdirSync(DIRS.models)
      .filter(n => /\.gguf$/i.test(n))
      .map(name => {
        let size = 0
        try { size = statSync(join(DIRS.models, name)).size } catch { /* 忽略 */ }
        let ctx = null
        try { ctx = ctxForModel(join(DIRS.models, name)) } catch { /* 忽略 */ }
        const entry = benchMap?.[name.replace(/\.gguf$/i, '')] ?? null
        // 5.2.0：current（改参数后的当前配置实测）> bench（详细测试推荐）> 公式
        const measured = entry?.current ?? entry?.bench ?? null
        return { name, size, active: active !== null && name.toLowerCase() === active, ctx: measured?.ctx ?? ctx, ctxSource: entry?.current ? 'current' : (entry?.bench ? 'bench' : 'formula'), bench: entry }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  } catch { /* 目录不存在 */ }
  return items
}

function switchModel(name) {
  const model = listModels().find(m => m.name === name)
  if (!model) throw new Error(`模型不存在：${name}`)
  writeConfig({ LLM_MODEL: `models\\${name}` })
  syncSettings()
  return { name, active: true }
}

function deleteModel(name) {
  const model = listModels().find(m => m.name === name)
  if (!model) throw new Error(`模型不存在：${name}`)
  if (model.active) throw new Error('不能删除当前正在使用的模型，请先切换。')
  unlinkSync(join(DIRS.models, name))
  return { name, deleted: true }
}

// ---------- 日志流 ----------

function streamLog(res, name) {
  const stream = sse(res)
  const path = logPath(name)
  let size = 0
  try { size = statSync(path).size } catch { /* 尚未创建 */ }
  if (size > 0) {
    try {
      const fd = openSync(path, 'r')
      const len = Math.min(size, 8192)
      const buf = Buffer.alloc(len)
      readSync(fd, buf, 0, len, size - len)
      closeSync(fd)
      stream.send('history', buf.toString('utf8'))
    } catch { /* 忽略 */ }
  }
  const timer = setInterval(() => {
    try {
      const st = statSync(path)
      if (st.size > size) {
        const fd = openSync(path, 'r')
        const len = st.size - size
        const buf = Buffer.alloc(len)
        readSync(fd, buf, 0, len, size)
        closeSync(fd)
        size = st.size
        stream.send('log', buf.toString('utf8'))
      }
    } catch { /* 文件被删/未出现 */ }
  }, 800)
  res.on('close', () => clearInterval(timer))
}

// ---------- 路由 ----------

const routes = []

function route(method, pattern, handler) {
  routes.push({ method, pattern, handler })
}

route('GET', /^\/api\/ping$/, (req, res) => sendJson(res, 200, { ok: true }))

route('GET', /^\/api\/status$/, async (req, res) => {
  const cfg = readConfig()
  let disk = null
  try {
    const s = statfsSync(ROOT)
    disk = { free: s.bavail * s.bsize, total: s.blocks * s.bsize }
  } catch { /* 不可用 */ }
  // 解析后的上下文 / 最大输出（供设置页"自动"时提示实际值）
  const ctx = resolveCtx()
  const probe = probeModel()
  const llmResolved = {
    ctx,
    maxTokens: resolveMaxTokens(ctx),
    modelMaxOutput: probe?.max_output ?? 32768,
    modelNativeContext: probe?.native_context ?? null,
  }
  // 4.4：显存占用预估（模型 + KV 缓存 + 开销，启动前就知道够不够）
  const vramEstimate = estimateVram()
  // 4.4：router 模式下各模型状态（unloaded/loading/loaded）；非 router 模式为 null
  const routerModels = await services.routerModels()
  // 5.1.0：内存概况（模型页占用条用；CIM 取值与系统语言无关）
  let memory = null
  try {
    const os = await import('node:os')
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory | ForEach-Object { \"$($_.AvailableMBytes),$($_.CommittedBytes)\" }"],
      { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim()
    const [avail, committedBytes] = out.split(',').map(Number)
    memory = {
      totalMiB: Math.round(os.totalmem() / 1048576),
      availableMiB: Number.isFinite(avail) ? avail : null,
      // CommittedBytes 是字节，转 MiB（实测 46334488576 B ≈ 44.2GB 提交内存）
      committedMiB: Number.isFinite(committedBytes) ? Math.round(committedBytes / 1048576) : null,
    }
  } catch { /* 取不到就不显示 */ }
  sendJson(res, 200, {
    services: { llm: await services.llmStatus(), dsh: services.dshStatus() },
    restarting: services.restartStates(),
    gpu: await gpu.gpuInfo(),
    memory,
    config: cfg,
    llm: llmResolved,
    vramEstimate,
    routerModels,
    models: listModels(),
    // 5.4.71：引擎注册表（单一真相源），dsh-tasks 面板的切换候选与白名单消费它
    engines: engineRegistry(),
    // 5.1.9：推理引擎（llama.cpp / strata / basalt）与各引擎已装模型，给模型页的引擎下拉用
    engine: {
      current: llmEngine(),
      strataInstalled: strataInstalled(), strataModels: strataModelList().filter(m => m.state === 'present'),
      basaltInstalled: basaltInstalled(), basaltModels: basaltModelList(),
    },
    versions: { launcher: LAUNCHER_VERSION, ...versions.versionSummary() },
    ports: {
      llm: await tcpPortBusy(cfg.LLM_HOST, Number(cfg.LLM_PORT)),
      dsh: await tcpPortBusy(cfg.DSH_HOST, Number(cfg.DSH_PORT)),
    },
    disk,
    // 4.2：最近一次启动前体检的结论（未体检过为 null）
    preflight: preflightSummary(),
    // 5.1.4：显存/内存监控（用户要求「不能任由显存内存爆满，至少要警告」）
    resmon: resmon.getResMon(),
  })
})

/** 4.2：把体检结论压成 GUI 好用的摘要（不返回全部细节，避免 /api/status 过大）。 */
function preflightSummary() {
  const r = services.lastPreflightResult()
  if (!r) return null
  const brief = c => ({
    id: c.id, level: c.level, title: c.title, detail: c.detail, fix: c.fix ?? null,
    // 带上受影响的插件名，GUI 才能做「恢复这个插件」这类操作
    packages: c.packages ?? null, plugins: c.plugins ?? null,
  })
  // 兼容两种形状：preflight() 的结论（含 before/after/actions）与 runChecks() 的裸结论。
  // 前者看 after（修复后的终态），后者本身就是终态。
  const view = r.after ?? r
  return {
    ok: r.ok,
    at: r.at ?? view.at,
    fatal: (view.fatal ?? []).map(brief),
    repairable: (view.repairable ?? []).map(brief),
    warn: (view.warn ?? []).map(brief),
    advisory: (view.advisory ?? []).map(brief),
    actions: (r.actions ?? []).map(a => ({ action: a.action, ok: a.ok, detail: a.detail ?? '', plugins: a.plugins ?? null })),
  }
}

/** 只读体检的返回：统一成上面的摘要形状（GUI 只认一种格式）。 */
function preflightReport(auto) {
  const r = services.runPreflight('web', { auto })
  if (!r) return { ok: false, fatal: [], repairable: [], warn: [], advisory: [], actions: [], error: '体检不可用' }
  const s = preflightSummary()
  return s ?? { ok: false, fatal: [], repairable: [], warn: [], advisory: [], actions: [], error: '体检结果为空' }
}

route('GET', /^\/api\/gpu$/, async (req, res) => sendJson(res, 200, await gpu.gpuInfo(true)))

route('POST', /^\/api\/start-all$/, async (req, res) => sendJson(res, 200, await services.startAll()))
route('POST', /^\/api\/stop-all$/, async (req, res) => { await services.stopAll(); sendJson(res, 200, { ok: true }) })

route('POST', /^\/api\/services\/(llm|dsh)\/start$/, async (req, res, m) => {
  try {
    // 4.2：dsh 走「体检 + 失败自愈」路径，尽量保证起得来
    const result = m[1] === 'llm'
      ? await services.startLlm()
      : await services.startDshResilient()
    sendJson(res, 200, result)
  } catch (error) { sendError(res, 500, error.message) }
})

// ---------- 4.2：启动前体检 ----------

/** 只读体检（不修）：给 GUI 展示，可先看问题再决定修不修。 */
route('GET', /^\/api\/preflight$/, (req, res) => sendJson(res, 200, preflightReport(false)))

/** 体检并自动修复（装依赖 / 修 patch / 禁用坏插件）。 */
route('POST', /^\/api\/preflight\/repair$/, (req, res) => sendJson(res, 200, preflightReport(true)))

/** 恢复被体检禁用的插件。 */
route('POST', /^\/api\/preflight\/enable$/, async (req, res) => {
  try {
    const body = await readBody(req)
    const names = Array.isArray(body?.plugins) ? body.plugins : []
    if (names.length === 0) return sendError(res, 400, '未指定要恢复的插件')
    sendJson(res, 200, enablePlugins(names, 'web'))
  } catch (error) { sendError(res, 500, error.message) }
})

route('POST', /^\/api\/services\/(llm|dsh)\/stop$/, async (req, res, m) => {
  await (m[1] === 'llm' ? services.stopLlm() : services.stopDsh())
  sendJson(res, 200, { ok: true })
})

// V3：重启编排 —— 立即 202 返回，进度走 /api/services/events 与 /api/status。
// 关键：调用方可能是正在被重启的 dsh 会话内的 agent，其进程树会在
// stopping 阶段被一起杀掉，所以不能等响应体。
route('POST', /^\/api\/services\/(llm|dsh)\/restart$/, async (req, res, m) => {
  const svc = m[1]
  if (services.restartInProgress(svc)) return sendError(res, 409, `${svc === 'dsh' ? 'Harness' : '本地大模型'} 正在重启中，请稍候。`)
  // 6.2.1（2026-12-13）：**只有「对话进行中」的重启才发「继续」**。
  //   原来只有整机 /api/launcher/restart 会写续跑意图（listen 回调里 consumeResumeIntent），
  //   单重启 dsh 直接 restartDsh() 就结束了 —— 用户看到的「继续没发」就是这个。
  //   用户明确要求（2026-12-13 原话「只有对话过程重启才发继续，正常重启别发」）：
  //   启动器界面上的普通重启**不发**；只有请求体显式带 resume/sessionId/resumeText 时才续跑。
  let intent = null
  try {
    const body = await readBody(req)
    const wantsResume = body !== null && typeof body === 'object'
      && (body.resume === true
        || (typeof body.resumeText === 'string' && body.resumeText.trim() !== '')
        || (typeof body.sessionId === 'string' && body.sessionId.trim() !== ''))
    if (wantsResume) intent = buildResumeIntent(body)
    if (intent) writeFileSync(RESUME_STATE_FILE(), JSON.stringify(intent, null, 2), 'utf8')
  } catch (error) { console.warn('[launcher] 写入重启续跑意图失败:', error.message) }
  sendJson(res, 202, { started: true, service: svc, resume: intent?.sessionId ?? null })
  void (svc === 'dsh' ? services.restartDsh() : services.restartLlm())
    .then(async () => {
      if (svc !== 'dsh') return
      // restarted 传 false：**没写意图就不兜底发「继续」**（否则正常重启也会发一条）
      try { await consumeResumeIntent(false) } catch (error) { console.warn('[launcher] 续跑失败:', error.message) }
    })
    .catch(error => console.error(`[launcher] ${svc} 重启失败:`, error?.stack ?? error))
})

// 2026-12-16：ComfyUI 启停不再碰本地模型（它空闲只占 ~1.8GB，能共存）；
// 停本地模型/切回本地只跟工作流走（ComfyUI 的 dsh-gpu-lease 节点：提交前 acquire、跑完 release）。
route('GET', /^\/api\/services\/comfy$/, async (req, res) => {
  try { const { comfyStatus } = await import('./comfy.mjs'); sendJson(res, 200, await comfyStatus()) } catch (e) { sendError(res, 500, e.message) }
})
route('POST', /^\/api\/services\/comfy\/start$/, async (req, res) => {
  try {
    const { startComfyAsync } = await import('./comfy.mjs')
    const r = startComfyAsync()
    sendJson(res, 202, { ...r })
  } catch (e) { sendError(res, 500, e.message) }
})
route('POST', /^\/api\/services\/comfy\/stop$/, async (req, res) => {
  try {
    const { stopComfyAsync } = await import('./comfy.mjs')
    // 5.4.50：立即 202，后台关 ComfyUI + 拉起本地模型（加载要 1~2 分钟，不能卡住 HTTP）
    const r = stopComfyAsync({ startLocal: () => services.startLlm(readConfig()) })
    sendJson(res, 202, r)
  } catch (e) { sendError(res, 500, e.message) }
})
route('GET', /^\/api\/services\/events$/, (req, res) => {
  const stream = sse(res)
  for (const evt of services.serviceEventHistory) stream.send('service', evt) // 回放历史，防漏早期阶段
  const onService = evt => stream.send('service', evt)
  services.serviceEvents.on('service', onService)
  res.on('close', () => services.serviceEvents.off('service', onService))
})

route('GET', /^\/api\/logs\/(llm|dsh)$/, (req, res, m) =>
  streamLog(res, m[1] === 'llm' ? 'llm.out.log' : 'dsh.out.log'))

route('GET', /^\/api\/config$/, (req, res) => sendJson(res, 200, readConfig()))
route('PUT', /^\/api\/config$/, async (req, res) => {
  try {
    const body = await readBody(req)
    writeConfig(body)
    syncSettings()
    sendJson(res, 200, readConfig())
  } catch (error) { sendError(res, 400, error.message) }
})

route('GET', /^\/api\/autostart$/, (req, res) => sendJson(res, 200, { enabled: isAutoStart() }))
route('POST', /^\/api\/autostart$/, async (req, res) => {
  try {
    const body = await readBody(req)
    const enabled = Boolean(body.enabled)
    setAutoStart(enabled)
    writeConfig({ AUTO_START: enabled ? '1' : '0' })
    sendJson(res, 200, { enabled: isAutoStart() })
  } catch (error) { sendError(res, 400, error.message) }
})

route('GET', /^\/api\/models$/, (req, res) => sendJson(res, 200, listModels()))
route('POST', /^\/api\/models\/switch$/, async (req, res) => {
  try {
    const body = await readBody(req)
    sendJson(res, 200, switchModel(String(body.name ?? '')))
  } catch (error) { sendError(res, 400, error.message) }
})
route('DELETE', /^\/api\/models\/([^/]+)$/, (req, res, m) => {
  try { sendJson(res, 200, deleteModel(decodeURIComponent(m[1]))) } catch (error) { sendError(res, 400, error.message) }
})
route('POST', /^\/api\/models\/import$/, async (req, res) => {
  try {
    const body = await readBody(req)
    const source = String(body.path ?? '')
    if (!source || !/\.(gguf|basalt)$/i.test(source)) throw new Error('请提供 .gguf 或 .basalt 文件路径')
    if (!existsSync(source)) throw new Error(`文件不存在：${source}`)
    const name = basename(source)
    // 6.x：.basalt 是 Basalt 专用单文件模型包，放 models\basalt\（与 GGUF 分开，避免被 llama router 当 GGUF 扫描）
    const isBasalt = /\.basalt$/i.test(name)
    const destDir = isBasalt ? BASALT_DIR : DIRS.models
    const dest = join(destDir, name)
    if (existsSync(dest)) throw new Error('同名模型已存在')
    mkdirSync(destDir, { recursive: true })
    copyFileSync(source, dest)
    sendJson(res, 200, { name, size: statSync(dest).size })
  } catch (error) { sendError(res, 400, error.message) }
})

// 4.4：router 多模型热切换（代理到 llama-server 的 /models 接口）。
// 仅在 router 模式（LLM_ROUTER=1）且 llama 已启动时可用。
// 5.4.7：「恢复实际参数」——返回正在执行的那套参数（服务没跑时退回配置值）。
// 5.4.19：Strata 的 launch --no-tui 就绪后自退 → pid 判活必然失败（报「本地模型未运行」），
// 改由端口健康判据（llmStatus）告诉 actualLlmParams 它其实在跑。
route('GET', /^\/api\/llm\/actual$/, async (req, res) => {
  const llm = await services.llmStatus()
  // Strata 的 launch 会自退、Basalt 的 pid 判活也可能在交接后失效 → 健康检查通过时都按「在跑」认 lastLlmRun
  sendJson(res, 200, actualLlmParams((llm.engine === 'strata' || llm.engine === 'basalt') && llm.health === true))
})
route('GET', /^\/api\/llm\/router\/models$/, async (req, res) => {
  try { sendJson(res, 200, { models: await services.routerModels() }) } catch (error) { sendError(res, 502, error.message) }
})
route('POST', /^\/api\/llm\/router\/load$/, async (req, res) => {
  try {
    const body = await readBody(req)
    const r = await services.routerLoadModel(String(body.model ?? ''))
    if (!r.ok) throw new Error(`加载失败（llama-server 返回 ${r.status}）：${JSON.stringify(r.body ?? null)}`)
    sendJson(res, 200, r)
  } catch (error) { sendError(res, 502, error.message) }
})
route('POST', /^\/api\/llm\/router\/unload$/, async (req, res) => {
  try {
    const body = await readBody(req)
    const r = await services.routerUnloadModel(String(body.model ?? ''))
    if (!r.ok) throw new Error(`卸载失败（llama-server 返回 ${r.status}）：${JSON.stringify(r.body ?? null)}`)
    sendJson(res, 200, r)
  } catch (error) { sendError(res, 502, error.message) }
})

// 5.0：模型广场接口（/api/hub/search、/api/hub/files、/api/hub/info）已随功能移除。
// 下载接口保留（断点续传仍可用）；HUB_MIRROR 配置保留——downloads.mjs 仍用它改写 huggingface.co 直链。

// ---------- 5.1.0 模型参数测试（bench） ----------
route('GET', /^\/api\/bench\/engines$/, (req, res) => sendJson(res, 200, bench.engineList()))
route('GET', /^\/api\/bench\/support$/, (req, res) => sendJson(res, 200, bench.supportMatrix()))
route('GET', /^\/api\/bench\/state$/, (req, res) => sendJson(res, 200, bench.benchState()))
route('GET', /^\/api\/bench\/history$/, (req, res) => {
  const q = new URL(req.url, 'http://127.0.0.1').searchParams
  sendJson(res, 200, bench.benchHistory(q.get('model') ?? ''))
})
// 5.2.1：测试记录（每模型一张表，一条测试 = 一行；可选择、可删除）
route('GET', /^\/api\/bench\/records$/, (req, res) => {
  const q = new URL(req.url, 'http://127.0.0.1').searchParams
  sendJson(res, 200, bench.listRecords(q.get('model') || null))
})
route('POST', /^\/api\/bench\/records\/delete$/, async (req, res) => {
  try {
    const body = await readBody(req)
    sendJson(res, 200, bench.deleteRecords(String(body.model ?? ''), body.ids ?? []))
  } catch (error) { sendError(res, 400, error.message) }
})
route('GET', /^\/api\/bench\/tested$/, (req, res) => sendJson(res, 200, bench.testedModels()))
route('POST', /^\/api\/bench\/start$/, async (req, res) => {
  try {
    const body = await readBody(req)
    sendJson(res, 202, await bench.startBench(body))
  } catch (error) { sendError(res, 400, error.message) }
})
// 5.2.0：「每次修改参数后都测试实际的资源使用」——单组实测当前配置（mode=current）。
// 结果存 logs\bench + 写 vram-estimate.json 的 current 字段，dsh-tasks 门禁直接读它。
route('POST', /^\/api\/bench\/measure-current$/, async (req, res) => {
  try {
    const body = await readBody(req)
    sendJson(res, 202, await bench.startBench({ ...body, mode: 'current' }))
  } catch (error) { sendError(res, 400, error.message) }
})
// 5.4.7：「测试当前参数」——按界面当下选择的那套参数只测一组，结果追加到记录表。
// 与 measure-current 的区别：它测**正在生效的配置**（结果当门禁数），这里测**界面选的组合**（只入库）。
route('POST', /^\/api\/bench\/run-custom$/, async (req, res) => {
  try {
    const body = await readBody(req)
    sendJson(res, 202, await bench.startBench({ ...body, mode: 'custom' }))
  } catch (error) { sendError(res, 400, error.message) }
})
// 5.2.0：测试结果可选择、可删除（GUI 结果区下拉 + 删除按钮）。
route('DELETE', /^\/api\/bench\/results\/([^/]+)$/, (req, res, m) => {
  sendJson(res, 200, bench.deleteResult(decodeURIComponent(m[1])))
})
route('POST', /^\/api\/bench\/stop$/, (req, res) => { bench.requestStop(); sendJson(res, 200, { stopping: true }) })
route('GET', /^\/api\/bench\/presets$/, (req, res) => sendJson(res, 200, bench.listPresets()))
route('POST', /^\/api\/bench\/presets$/, async (req, res) => {
  try {
    const body = await readBody(req)
    sendJson(res, 200, bench.savePreset(body))
  } catch (error) { sendError(res, 400, error.message) }
})
route('DELETE', /^\/api\/bench\/presets\/([^/]+)$/, (req, res, m) => {
  sendJson(res, 200, bench.deletePreset(decodeURIComponent(m[1])))
})
route('GET', /^\/api\/bench\/events$/, (req, res) => {
  const stream = sse(res)
  const onEvent = evt => stream.send('event', evt)
  bench.benchEvents.on('event', onEvent)
  res.on('close', () => bench.benchEvents.off('event', onEvent))
})

route('GET', /^\/api\/downloads$/, (req, res) => sendJson(res, 200, downloads.taskList()))
route('POST', /^\/api\/downloads$/, async (req, res) => {
  try {
    const body = await readBody(req)
    const url = String(body.url ?? '')
    if (!url) throw new Error('缺少下载 URL')
    let dest = String(body.dest ?? '')
    if (!dest) {
      dest = join(DIRS.models, basename(new URL(url).pathname))
    } else if (!/^[a-zA-Z]:[\\/]/.test(dest) && !dest.startsWith('\\\\')) {
      dest = join(ROOT, dest)
    }
    sendJson(res, 200, downloads.startDownload({ url, dest, label: String(body.label ?? 'download') }))
  } catch (error) { sendError(res, 400, error.message) }
})
route('POST', /^\/api\/downloads\/([^/]+)\/cancel$/, (req, res, m) => {
  sendJson(res, 200, { ok: downloads.cancelDownload(decodeURIComponent(m[1])) })
})
route('DELETE', /^\/api\/downloads\/([^/]+)$/, (req, res, m) => {
  sendJson(res, 200, { ok: downloads.deleteTask(decodeURIComponent(m[1])) })
})
route('GET', /^\/api\/downloads\/events$/, (req, res) => {
  const stream = sse(res)
  for (const task of downloads.taskList()) stream.send('task', task)
  const onTask = task => stream.send('task', task)
  downloads.downloadEvents.on('task', onTask)
  res.on('close', () => downloads.downloadEvents.off('task', onTask))
})

route('POST', /^\/api\/chat\/test$/, async (req, res) => {
  try {
    const body = await readBody(req)
    const stream = sse(res)
    await chat.chatTest(body, evt => stream.send(evt.type, evt.data))
    stream.close()
  } catch (error) {
    if (!res.headersSent) sendError(res, error.status ?? 500, error.message)
    else res.end()
  }
})

route('GET', /^\/api\/harness\/url$/, (req, res) => {
  let url = null
  try { url = readFileSync(join(DIRS.logs, 'dsh.url'), 'utf8').trim() } catch { /* 未运行 */ }
  // 5.4.72：本机打开走回环直连——dsh.url 是对外地址（公网域名 → Cloudflare → 隧道），
  // 本机照它打开也要出公网绕一圈；publicUrl 字段保留原对外地址（发给手机用）。
  const local = services.localHarnessUrl()
  sendJson(res, 200, { url: local ?? url, publicUrl: url })
})
route('POST', /^\/api\/harness\/open$/, (req, res) => {
  let url = null
  try { url = readFileSync(join(DIRS.logs, 'dsh.url'), 'utf8').trim() } catch { /* 未运行 */ }
  // 5.4.72：同 /api/harness/url——本机打开优先回环直连。
  const local = services.localHarnessUrl()
  if (local) openBrowser(local)
  sendJson(res, 200, { url: local ?? url, publicUrl: url, opened: Boolean(local) })
})

// 5.4.48：自动调参——按当下真实余量给出「该用多大上下文」，并说明依据。
//   查询：GET /api/autotune；记录一次实测：POST /api/autotune { model, ctx, tps }
route('GET', /^\/api\/autotune$/, async (req, res) => {
  try {
    const { chooseCtx, readTuneState } = await import('./autotune.mjs')
    const st = await services.llmStatus()
    const cfg = readConfig()
    const rm = resmon.getResMon()
    const file = join(DIRS.data, 'autotune.json')
    const tune = readTuneState(file)
    const model = String(st?.model ?? '')
    const hist = tune.models?.[model]?.history ?? []
    const plan = chooseCtx({
      modelMiB: 21000,
      totalVramMiB: rm.vram.totalMiB ?? 0,
      availableVramMiB: rm.vram.totalMiB ? rm.vram.totalMiB - rm.vram.usedMiB + (Number(cfg.LLM_STRATA_MODEL_MIB) || 21000) : 0,
      freeRamMiB: rm.ram.availableMiB ?? 0,
      cap: Number(cfg.LLM_CTX_CAP) || 1048576,
      history: hist,
      elasticKv: ['strata', 'basalt'].includes(String(cfg.LLM_ENGINE || '').trim().toLowerCase()),
    })
    sendJson(res, 200, { ok: true, model, running: st?.running === true, currentCtx: st?.ctx ?? null, plan, history: hist, thresholds: { minCtx: 131072, minTps: 70, vramPct: 95 } })
  } catch (e) { sendError(res, 500, e.message) }
})
route('GET', /^\/api\/versions$/, (req, res) => sendJson(res, 200, versions.versionSummary()))
route('GET', /^\/api\/versions\/strata$/, async (req, res) => {
  try { sendJson(res, 200, await versions.strataVersionInfo()) } catch (error) { sendError(res, 502, error.message) }
})
route('POST', /^\/api\/update\/(harness|llama|node|launcher|strata|basalt)\/check$/, async (req, res, m) => {
  try {
    if (m[1] === 'strata') return sendJson(res, 200, await versions.strataVersionInfo())
    sendJson(res, 200, await versions.checkUpdate(m[1]))
  } catch (error) { sendError(res, 502, error.message) }
})
route('POST', /^\/api\/update\/(harness|llama|node|launcher|strata|basalt)\/update$/, async (req, res, m) => {
  // 更新可能耗时数分钟：立即返回 202，异步执行，进度与结果走 SSE。
  if (versions.isUpdateRunning()) return sendError(res, 409, '已有更新任务进行中，请稍候。')
  sendJson(res, 202, { started: true })
  void versions.updateComponent(m[1]).catch(error => {
    versions.updateEvents.emit('event', { component: m[1], type: 'error', line: error?.message ?? String(error), ts: Date.now() })
    console.error(`[launcher] update ${m[1]} 失败:`, error?.stack ?? error)
  })
})
route('POST', /^\/api\/update\/(harness|llama|node|launcher)\/rollback$/, async (req, res, m) => {
  try { sendJson(res, 200, await versions.rollbackComponent(m[1])) } catch (error) { sendError(res, 500, error.message) }
})
route('GET', /^\/api\/versions\/(harness|llama|node|basalt)\/versions$/, async (req, res, m) => {
  try {
    const v = await versions.listComponentVersions(m[1])
    sendJson(res, 200, { ...v, notes: versions.componentNotes(m[1]) })
  } catch (error) { sendError(res, 400, error.message) }
})
route('POST', /^\/api\/versions\/(harness|llama|node|basalt)\/switch$/, async (req, res, m) => {
  try {
    const body = await readBody(req)
    sendJson(res, 200, await versions.switchComponentVersion(m[1], body.version))
  } catch (error) { sendError(res, 500, error.message) }
})
route('GET', /^\/api\/update\/events$/, (req, res) => {
  const stream = sse(res)
  const onEvent = evt => stream.send('event', evt)
  versions.updateEvents.on('event', onEvent)
  res.on('close', () => versions.updateEvents.off('event', onEvent))
})

route('GET', /^\/api\/launcher\/info$/, (req, res) => sendJson(res, 200, launcherUpdate.launcherInfo()))
route('GET', /^\/api\/launcher\/versions$/, async (req, res) => {
  try {
    const installed = launcherUpdate.launcherVersions()
    const gh = await launcherUpdate.listGitHubVersions()
    sendJson(res, 200, {
      current: LAUNCHER_VERSION,
      installed: installed.installed,
      github: gh.versions,
      githubError: gh.error ?? null,
    })
  } catch (error) { sendError(res, 500, error.message) }
})
route('POST', /^\/api\/launcher\/switch$/, async (req, res) => {
  try {
    const body = await readBody(req)
    sendJson(res, 200, await launcherUpdate.switchLauncherVersion(body.version))
  } catch (error) { sendError(res, 500, error.message) }
})
// 重启生效（electron relaunch）：退出前把运行中的服务状态落盘，
// 新实例启动时自动恢复 —— dsh 靠浏览器 cookie（data\.credentials.yaml）
// 还原 agent 会话，正在对话的窗口刷新后继续。
// 5.4.75：DIRS 动态加载后才赋值，顶层常量改成惰性求值函数。
const SERVICE_STATE_FILE = () => join(DIRS.data, 'launcher-services.json')
// 重启续跑意图：重启请求里指定（或默认取最近更新的）会话，新实例恢复 dsh 后自动发「继续」
const RESUME_STATE_FILE = () => join(DIRS.data, 'launcher-resume.json')
// 5.4.66 中断兜底：意图 TTL。agent 预写的意图若超过 30 分钟才被消费（重启没发生／信使死在路上），
// 视为过期丢弃——避免很久之后一次无关的 GUI 重启突然发出一条陈旧「继续」。
const INTENT_TTL_MS = 30 * 60 * 1000

/** 从重启请求体解析续跑意图：显式 sessionId 优先，缺省取最近更新过的会话。 */
function buildResumeIntent(body) {
  let sessionId = String(body?.sessionId ?? '').trim()
  if (!sessionId) sessionId = sessions.listSessions()[0]?.id ?? ''
  if (!sessionId) return null
  const text = String(body?.resumeText ?? body?.text ?? '').trim().slice(0, 500) || '继续'
  return { sessionId, text, at: Date.now() }
}

route('POST', /^\/api\/launcher\/restart$/, async (req, res) => {
  let intent = null
  try {
    const body = await readBody(req)
    // 6.2.2（2026-12-13）：**只有显式要求续跑才发「继续」**——与单重启 dsh 同一规则。
    //   用户原话「正常重启别发继续，只有对话过程中的重启才发」；
    //   加上这条，agent 自己重启（带 sessionId/resumeText）能自动接活，
    //   用户在界面点重启（不带参数）不会多出一条消息。
    const wantsResume = body !== null && typeof body === 'object'
      && (body.resume === true
        || (typeof body.resumeText === 'string' && body.resumeText.trim() !== '')
        || (typeof body.sessionId === 'string' && body.sessionId.trim() !== ''))
    if (wantsResume) intent = buildResumeIntent(body)
    if (intent) writeFileSync(RESUME_STATE_FILE(), JSON.stringify(intent, null, 2), 'utf8')
  } catch (error) { console.warn('[launcher] 写入重启续跑意图失败:', error.message) }
  const r = launcherUpdate.requestRelaunch()
  sendJson(res, r?.ok === false ? 500 : 200, { ...(r ?? { ok: true }), resume: intent?.sessionId ?? null })
})

route('POST', /^\/api\/quit$/, (req, res) => {
  sendJson(res, 200, { ok: true })
  void shutdown('api-quit')
})

// ---------- 5.4.66 中断兜底：注入端点与 ComfyUI 完成 watch 登记 ----------
// /api/launcher/inject：脱离进程脚本／dsh-tasks 在任意时刻向会话发一条消息
//（复用 sendSessionMessage 的等待与回落逻辑），不依赖重启链路。
route('POST', /^\/api\/launcher\/inject$/, async (req, res) => {
  let body = null
  try { body = await readBody(req) } catch { body = null }
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  if (sessionId === '' || text === '') { sendError(res, 400, '需要 sessionId 与 text'); return }
  sendJson(res, 202, { ok: true, queued: true, sessionId, text: text.slice(0, 120) })
  void sendSessionMessage(sessionId, text).then((r) => {
    if (!r?.ok) console.error('[launcher] inject 未送达:', JSON.stringify(r))
  })
})

// /api/launcher/comfy/watch：登记／清除／查询 ComfyUI 完成 watcher。
// 登记来源：dsh-tasks gpu acquire（带 sessionId）；清除用 { clear: true }。
route('POST', /^\/api\/launcher\/comfy\/watch$/, async (req, res) => {
  try {
    const body = await readBody(req)
    const { armComfyWatch, disarmComfyWatch } = await import('./comfy.mjs')
    if (body?.clear === true) { sendJson(res, 200, disarmComfyWatch()); return }
    const r = armComfyWatch({
      sessionId: typeof body?.sessionId === 'string' ? body.sessionId : '',
      holder: typeof body?.holder === 'string' ? body.holder : null,
      inject: sendSessionMessage,
    })
    sendJson(res, r.ok ? 200 : 400, r)
  } catch (e) { sendError(res, 500, e.message) }
})
route('GET', /^\/api\/launcher\/comfy\/watch$/, async (req, res) => {
  try {
    const { comfyWatchStatus } = await import('./comfy.mjs')
    sendJson(res, 200, { watch: comfyWatchStatus() })
  } catch (e) { sendError(res, 500, e.message) }
})

// Win11 24H2+ 的资源管理器会为每次打开创建独立进程/窗口，且窗口常常停在
// 隐藏或后台状态，用户看不到。open-dir-helper.ps1 负责：找到（或等 start 创建）
// 显示目标文件夹的窗口 → 显示 + SetForegroundWindow，并清理同文件夹的重复隐藏窗口。
const OPEN_DIR_HELPER = join(dirname(fileURLToPath(import.meta.url)), 'open-dir-helper.ps1')
const OPEN_DIR_HELPER_LOG = () => join(DIRS.logs, 'open-dir-helper.log')

route('POST', /^\/api\/open-dir$/, async (req, res) => {
  try {
    const body = await readBody(req)
    const map = { data: DIRS.data, logs: DIRS.logs, models: DIRS.models, root: ROOT, harness: DIRS.harness, config: DIRS.config, sessions: sessions.SESSIONS_DIR }
    const dir = map[String(body.path ?? '')]
    if (!dir) throw new Error('无效目录')
    if (existsSync(OPEN_DIR_HELPER)) {
      const ps = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
      // 注意：不能用 detached —— DETACHED_PROCESS + 无 stdio 启动的 powershell.exe
      // 在本机（Win11 24H2）会静默退出（exit 0、脚本根本不执行），助手脚本就永远不会跑。
      const child = spawn(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', OPEN_DIR_HELPER, dir, OPEN_DIR_HELPER_LOG()], {
        stdio: 'ignore', windowsHide: true,
      })
      child.on('error', e => {
        try { appendFileSync(OPEN_DIR_HELPER_LOG(), `${new Date().toISOString()} spawn failed: ${e.message}\n`) } catch { /* 忽略 */ }
      })
      child.unref()
    } else {
      // 回退：ShellExecute（start）。窗口可能不前置，但至少能打开。
      spawn(process.env.ComSpec ?? 'cmd.exe', ['/c', 'start', '', dir], {
        detached: true, stdio: 'ignore', windowsHide: true,
      }).unref()
    }
    sendJson(res, 200, { ok: true })
  } catch (error) { sendError(res, 400, error.message) }
})

// ---------- 静态资源 ----------

function serveStatic(res, pathname) {
  const safe = (pathname === '/' ? 'index.html' : pathname).replace(/^\/+/, '').replace(/\.\./g, '')
  const file = join(DIRS.gui, safe)
  if (!existsSync(file) || !file.startsWith(DIRS.gui)) {
    return sendError(res, 404, '页面不存在')
  }
  try {
    // 5.2.1：GUI 是「改完刷新即生效」的零构建前端，必须禁掉浏览器缓存——
    // 用 no-store 后改了 app.js/index.html 刷新就拿到新文件（曾经因为缓存跑着旧 app.js 排查半天）。
    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-store, must-revalidate',
    })
    res.end(readFileSync(file))
  } catch {
    sendError(res, 500, '读取页面失败')
  }
}

// ---------- 生命周期 ----------

let shuttingDown = false
export async function shutdown(reason = 'shutdown') {
  if (shuttingDown) return
  shuttingDown = true
  // 删除令牌文件：停服务需要数秒，期间本后端仍在应答；若旧令牌文件留着，
  // 「重启生效」的新实例会误附着到这个正在退出的旧后端（旧实例一死界面即失联）。
  // 删掉后附着探测必不命中，新实例照常起自己的后端。
  try { unlinkSync(tokenFile()) } catch { /* 忽略 */ }
  // 退出前落盘运行中的服务（任何退出原因：关窗、重启、api-quit），
  // 新实例启动时自动恢复 —— 用户退出前手动停掉的服务状态为 false，不会误拉起。
  try {
    // dshStatus() 依赖 pid 文件；pid 文件可能被清空（见 clearPidIf 注释），再按端口占用兜底，
    // 否则「dsh 明明在跑」却被记成 false，重启后不恢复（2026-11-05 实际发生，用户只能手动重启）。
    let dshRunning = services.dshStatus().running === true
    if (!dshRunning) dshRunning = services.dshPortHeld() === true
    const svc = {
      dsh: dshRunning,
      llm: (await services.llmStatus()).running === true,
    }
    if (svc.dsh || svc.llm) {
      writeFileSync(SERVICE_STATE_FILE(), JSON.stringify(svc, null, 2), 'utf8')
      console.log(`[launcher] 已保存服务状态（下次启动自动恢复）: dsh=${svc.dsh} llm=${svc.llm}`)
    }
  } catch (error) { console.warn('[launcher] 保存服务状态失败:', error.message) }
  console.log(`[launcher] ${reason}：正在停止全部子进程……`)
  try { downloads.stopAllDownloads() } catch { /* 忽略 */ }
  try { await services.stopAll() } catch { /* 忽略 */ }
  console.log('[launcher] 已退出')
  setTimeout(() => process.exit(0), 500)
}

// 新实例启动后消费服务状态文件：自动拉起上次退出前运行中的服务。
// 返回是否存在状态文件（true = 「重启生效/手动重启」路径，状态优先）。
async function consumeServiceState() {
  let svc = null
  let hadFile = false
  try {
    if (existsSync(SERVICE_STATE_FILE())) {
      hadFile = true
      svc = JSON.parse(readFileSync(SERVICE_STATE_FILE(), 'utf8'))
      unlinkSync(SERVICE_STATE_FILE())
    }
  } catch { svc = null }
  if (!svc) return hadFile
  console.log(`[launcher] 自动恢复服务: llm=${!!svc.llm} dsh=${!!svc.dsh}`)
  if (svc.llm) services.startLlm().catch(error => console.warn('[launcher] 自动恢复 llm 失败:', error.message))
  if (svc.dsh) {
    // 旧 dsh 可能还在退出、端口尚未释放：先等端口空闲再拉起，
    // 避免「端口已被占用」导致自动恢复静默失败。
    const cfg = readConfig()
    const dshPort = Number(cfg.DSH_PORT) || 3080
    const free = await waitPortFree(dshPort, 15000)
    console.log(`[launcher] dsh 端口 ${dshPort} ${free ? '已空闲' : '仍被占用'}`)
    services.startDshResilient({ openBrowser: false, allowPortFallback: false })
      .then(() => console.log('[launcher] 自动恢复 dsh 成功'))
      .catch(error => console.warn('[launcher] 自动恢复 dsh 失败:', error.message))
  }
  return hadFile
}

// 开机自启带起服务：静默模式（--silent，即开机/静默拉起）下，「开机自动启动服务」
// （AUTO_START_SERVICES，独立选项）已勾选、且没有服务状态文件（干净开机，非「重启生效」）
// 时，自动拉起本地大模型 + dsh。有状态文件时仍按「恢复退出前运行中的」执行，
// 用户手动停掉的服务不会被误拉起。
//
// 4.1.8：加跨实例文件锁。免登录开机后会有两个实例（SYSTEM 开机实例 + 登录实例），
// 二者都会跑到这里；无锁时各拉一份 llama-server，同一模型被加载两次 → 显存/内存争抢 →
// 「切本地模型卡住」（见 2026-09-20 事故：两个 llama-server 同时加载 27B 模型）。
// 锁用排他创建（wx）+ 过期时间实现，进程崩溃留下的陈锁会自动被后续实例接管。
const AUTOSTART_LOCK = () => join(DIRS.logs, 'autostart-services.lock')
const AUTOSTART_LOCK_TTL = 5 * 60 * 1000

function acquireAutoStartLock() {
  try {
    mkdirSync(DIRS.logs, { recursive: true })
    try {
      const raw = readFileSync(AUTOSTART_LOCK(), 'utf8')
      const { at, pid } = JSON.parse(raw)
      if (Date.now() - Number(at) < AUTOSTART_LOCK_TTL) {
        console.log(`[launcher] 开机自启：已有实例（pid ${pid}）在处理带服务，本实例跳过`)
        return false
      }
      console.log(`[launcher] 开机自启：接管过期锁（原 pid ${pid}）`)
    } catch { /* 锁不存在或损坏 → 继续尝试创建 */ }
    writeFileSync(AUTOSTART_LOCK(), JSON.stringify({ at: Date.now(), pid: process.pid }), { flag: 'w' })
    return true
  } catch (error) {
    // 锁不可写时不阻塞主流程（宁可重复一次，也不要完全不启动服务）
    console.warn('[launcher] 开机自启：加锁失败，继续执行:', error.message)
    return true
  }
}

function releaseAutoStartLock() {
  try { unlinkSync(AUTOSTART_LOCK()) } catch { /* 已被清掉 */ }
}

async function ensureAutoStartServices() {
  if (!acquireAutoStartLock()) return
  try {
    if (readConfig().AUTO_START_SERVICES !== '1') { releaseAutoStartLock(); return }
    const llmRunning = (await services.llmStatus()).running === true
    const dshRunning = services.dshStatus().running === true
    if (!llmRunning) {
      console.log('[launcher] 开机自启：启动本地大模型……')
      services.startLlm().catch(error => console.warn('[launcher] 开机自启 llm 失败:', error.message))
    } else {
      console.log('[launcher] 开机自启：本地大模型已在运行，跳过')
    }
    if (!dshRunning) {
      const cfg = readConfig()
      const dshPort = Number(cfg.DSH_PORT) || 3080
      const free = await waitPortFree(dshPort, 15000)
      console.log(`[launcher] 开机自启：启动 dsh（端口 ${dshPort} ${free ? '已空闲' : '仍被占用'}）……`)
      services.startDshResilient({ openBrowser: false, allowPortFallback: false })
        .then(() => console.log('[launcher] 开机自启 dsh 成功'))
        .catch(error => console.warn('[launcher] 开机自启 dsh 失败:', error.message))
    } else {
      console.log('[launcher] 开机自启：dsh 已在运行，跳过')
    }
  } catch (error) { console.warn('[launcher] 开机自启失败:', error.message) }
  finally { releaseAutoStartLock() }
}

// ---------- 重启续跑（4.1.5）：新实例恢复 dsh 后，自动向指定会话发「继续」 ----------

/**
 * dsh web RPC（无浏览器直连）：
 *  1) 认证：GET <base>/?token=<dsh token> → 303 + Set-Cookie（launch token 只在此处交换）；
 *  2) 调用：POST <base>/api/<endpoint>，带 cookie，
 *     body = { type:'client-request', rpcId, method:<endpoint>, payload }（endpoint 取自 URL 路径）。
 */
async function dshRpc(dshUrl, endpoint, payload) {
  const u = new URL(dshUrl)
  const base = `${u.protocol}//${u.host}`
  const exchange = await fetch(`${base}/?token=${encodeURIComponent(u.searchParams.get('token') ?? '')}`, { redirect: 'manual' })
  let cookies = []
  try { cookies = exchange.headers.getSetCookie?.() ?? [] } catch { cookies = [] }
  if (cookies.length === 0) {
    const raw = exchange.headers.get('set-cookie')
    if (raw) cookies = raw.split(',').map(c => c.trim())
  }
  const cookie = cookies.map(c => c.split(';')[0].trim()).filter(Boolean).join('; ')
  if (!cookie) throw new Error(`dsh 认证交换失败（HTTP ${exchange.status}）`)
  const body = JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: endpoint, payload })
  const r = await fetch(`${base}/api/${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body })
  let data = null
  try { data = await r.json() } catch { /* 非 JSON 响应 */ }
  if (data?.result?.ok === true) return data.result.value
  const err = data?.result?.error
  throw new Error(err ? `dsh ${endpoint}：${err.code} ${err.message}` : `dsh ${endpoint} HTTP ${r.status}`)
}

/** 向指定会话发一条用户消息：等 dsh 就绪（最长 4 分钟）；not-found 回落最近会话重试（5.4.64）。
 *  5.4.66：从 consumeResumeIntent 抽出，供 /api/launcher/inject 与 comfy-watch 复用。 */
async function sendSessionMessage(sessionId, text) {
  const deadline = Date.now() + 240000
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const st = services.dshStatus()
      if (!st.running || !st.url) { lastError = 'dsh 尚未就绪'; await sleep(3000); continue }
      const value = await dshRpc(st.url, 'session/prompt', {
        args: { request: { requestId: crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] } },
      })
      console.log(`[launcher] 会话消息已送达（accepted=${value?.accepted === true}）`)
      return { ok: true, accepted: value?.accepted === true, sessionId }
    } catch (error) {
      lastError = error.message
      if (/not-found/i.test(error.message)) {
        console.warn(`[launcher] 会话消息：${sessionId} 不存在，回落最近会话重试: ${error.message}`)
        const latest = sessions.listSessions()[0]
        if (latest?.id && latest.id !== sessionId) { sessionId = latest.id; await sleep(3000); continue }
        console.warn(`[launcher] 会话消息失败（无可用会话）: ${error.message}`)
        return { ok: false, error: error.message }
      }
    }
    await sleep(3000)
  }
  console.warn(`[launcher] 会话消息超时（等待 dsh 就绪 240s 未果）: ${lastError}`)
  return { ok: false, error: lastError }
}

/** 消费续跑意图：等 dsh 就绪（最长 4 分钟）后向目标会话发一条用户消息。
 *  目标优先级：显式意图文件（重启请求带 sessionId/resumeText）＞ 重启路径缺省（最近更新的会话）。
 *  缺省兜底很重要：重启前运行的旧实例若是老版本代码（还没写意图文件），新实例也能照常续跑最近会话。 */
async function consumeResumeIntent(restarted = false) {
  let intent = null
  try {
    if (existsSync(RESUME_STATE_FILE())) {
      intent = JSON.parse(readFileSync(RESUME_STATE_FILE(), 'utf8'))
      unlinkSync(RESUME_STATE_FILE())
    }
  } catch { return }
  if (!intent?.sessionId && restarted) {
    const latest = sessions.listSessions()[0]
    if (latest?.id) intent = { sessionId: latest.id, text: '继续' }
  }
  if (!intent?.sessionId) return
  if (intent?.at && Date.now() - Number(intent.at) > INTENT_TTL_MS) {
    console.log(`[launcher] 续跑意图已过期（超 30 分钟），丢弃：${intent.sessionId}`)
    return
  }
  const text = String(intent.text ?? '').trim() || '继续'
  console.log(`[launcher] 重启续跑：${intent.sessionId} ← 「${text}」`)
  await sendSessionMessage(intent.sessionId, text)
}

/** 5.4.75：模块是动态加载的，startServer 被外部（electron / selftest）直接调用时
 *  可能还没加载完。这里按需补加载一次，保证两种调用方式都能用。 */
async function ensureModulesLoaded() {
  if (DIRS && services && readConfig) return
  const core = await import('./core.mjs')
  DIRS = core.DIRS; ROOT = core.ROOT; readConfig = core.readConfig; writeConfig = core.writeConfig
  ensureDirs = core.ensureDirs; logPath = core.logPath; modelPath = core.modelPath; syncSettings = core.syncSettings
  tcpPortBusy = core.tcpPortBusy; waitPortFree = core.waitPortFree; sleep = core.sleep
  LAUNCHER_VERSION = core.LAUNCHER_VERSION; resolveCtx = core.resolveCtx; resolveMaxTokens = core.resolveMaxTokens
  probeModel = core.probeModel; setAutoStart = core.setAutoStart; isAutoStart = core.isAutoStart
  estimateVram = core.estimateVram; ctxForModel = core.ctxForModel
  bumpAutoMoeOverride = core.bumpAutoMoeOverride; autoMoeLayers = core.autoMoeLayers; moePerLayerMiB = core.moePerLayerMiB
  isRouterMode = core.isRouterMode
  llmEngine = core.llmEngine; strataInstalled = core.strataInstalled; strataModelList = core.strataModelList
  actualLlmParams = core.actualLlmParams; ensureBskDaemon = core.ensureBskDaemon
  basaltInstalled = core.basaltInstalled; basaltModelList = core.basaltModelList; basaltModelId = core.basaltModelId
  basaltCtxFor = core.basaltCtxFor; BASALT_DIR = core.BASALT_DIR; engineRegistry = core.engineRegistry
  services = await import('./services.mjs')
  gpu = await import('./gpu.mjs')
  chat = await import('./chat.mjs')
  downloads = await import('./downloads.mjs')
  versions = await import('./versions.mjs')
  bench = await import('./bench.mjs')
  launcherUpdate = await import('./launcher-update.mjs')
  sessions = await import('./sessions.mjs')
  const pre = await import('./preflight.mjs')
  enablePlugins = pre.enablePlugins; runChecks = pre.runChecks
  resmon = await import('./resmon.mjs')
  safeCleanup = (await import('./cleanup.mjs')).safeCleanup
}

export function startServer({ port = 0, onRelaunch = null } = {}) {
  return (async () => {
    await ensureModulesLoaded()
    return startServerInner({ port, onRelaunch })
  })()
}

async function startServerInner({ port = 0, onRelaunch = null } = {}) {
  ensureDirs()
  if (onRelaunch) launcherUpdate.setRelaunch(onRelaunch)
  writeFileSync(tokenFile(), token, 'ascii')
  // 4.2：令牌文件的自愈。
  // shutdown() 会删掉 logs\launcher.token（防止新实例附着到正在退出的旧后端），
  // 但若本实例其实没退（例如那次 shutdown 是别的路径触发的），令牌文件就永久缺失，
  // 命令行/外部调用会一直 401，直到下次重启启动器。这里定期补写回来：
  // 令牌值是本进程内存里的同一个 token，补写不影响已打开的页面。
  if (!globalThis.__dshTokenGuard) {
    globalThis.__dshTokenGuard = setInterval(() => {
      try {
        if (!existsSync(tokenFile())) writeFileSync(tokenFile(), token, 'ascii')
      } catch { /* 忽略：写不进去也不该影响服务 */ }
    }, 30000)
    globalThis.__dshTokenGuard.unref?.()
  }
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    try {
      if (pathname === '/api/ping') return sendJson(res, 200, { ok: true })
      if (!pathname.startsWith('/api/')) return serveStatic(res, pathname)
      if (!authorized(req, req.url ?? '/')) return sendError(res, 401, '需要访问令牌（logs\\launcher.token）')
      for (const r of routes) {
        const m = r.pattern.exec(pathname)
        if (m && r.method === req.method) {
          await r.handler(req, res, m)
          return
        }
      }
      sendError(res, 404, '接口不存在')
    } catch (error) {
      if (!res.headersSent) sendError(res, 500, error.message)
      else res.end()
    }
  })
  server.on('error', error => {
    if (error.code === 'EADDRINUSE' && !server.address()) {
      console.warn(`[launcher] 端口 ${port} 被占用，改用随机端口`)
      server.listen(0, '127.0.0.1')
      return
    }
    console.error('[launcher] HTTP 服务错误:', error.message)
  })
  return new Promise(resolveServer => {
    server.listen(port, '127.0.0.1', () => {
      setTimeout(async () => {
        const restored = await consumeServiceState()
        // 重启续跑（4.1.5）：重启路径（上实例有运行中的服务）时，等 dsh 就绪后自动向目标会话发「继续」
        void consumeResumeIntent(false) // 6.2.2：没显式意图就不兜底发「继续」（正常重启不该多发消息）
        // 5.4.66：ComfyUI 完成 watcher 从盘上恢复（停机期间漏掉的完成在此对账补发）。
        void (async () => {
          try {
            const { restoreComfyWatch } = await import('./comfy.mjs')
            await restoreComfyWatch(sendSessionMessage)
          } catch (e) { console.warn('[launcher] comfy-watch 恢复失败:', e.message) }
        })()
        // 静默模式 = 开机/静默拉起：干净开机（无状态文件）时，按「开机自动启动服务」选项启动服务
        if (!restored && process.argv.includes('--silent')) void ensureAutoStartServices()
        // D（4.5）：Auto 兜底看门狗——本地模型挂掉 >30s 时自动切会话到云端
        services.startWatchdog()
        // 6.2：顺手确保 browser-skill 的 bsk daemon（由计划任务托管，不能跑在 agent 的 Job 里）
        ensureBskDaemon()
        // 5.1.4：显存/内存监控。LLM_AUTO_UNLOAD=1 时严重吃紧自动卸载 router 里已加载的模型；
        // 否则只警告（GUI 横幅提示），不误踢用户正在用的模型。
        resmon.setUnloadImpl(async () => {
          const models = await services.routerModels()
          if (!models) return { ok: false, reason: '非 router 模式，不自动卸载' }
          const loaded = models.filter(m => m.loaded)
          if (!loaded.length) return { ok: false, reason: '没有已加载的模型' }
          for (const m of loaded) await services.routerUnloadModel(m.id).catch(() => {})
          return { ok: true, unloaded: loaded.map(m => m.id) }
        })
        // 5.4.46：资源超线不只提示，自己处置——
        //   显存/内存 critical → 停本地模型（dsh-tasks 会在需要时自动重载）；
        //   硬盘低于警戒线 → 清旧日志/临时输出/Strata 更新分片（cleanup.mjs，只碰确定可删的）。
        resmon.setRemedyImpl({
          stopLocal: async () => {
            const st = services.llmStatus()
            if (st?.running !== true) return { ok: false, reason: "本地模型未运行" }
            await services.stopLlm()
            return { ok: true, stopped: true }
          },
          cleanDisk: async () => safeCleanup({
            root: ROOT,
            logsDir: DIRS.logs,
            workspaceDir: join(ROOT, 'workspace'),
            strataComponents: join(ROOT, "vendor", "strata", "data", "components"),
          }),
        })
        // 5.1.5：MoE 自动卸专家层 —— auto 模式下显存持续 ≥95% 时按实测超线量补层并重启模型
        resmon.setEnforceImpl(async (vram) => {
          if (String(readConfig().LLM_CPU_MOE ?? '').trim().toLowerCase() !== 'auto') {
            return { ok: false, reason: '非 auto 模式' }
          }
          const models = await services.routerModels()
          const loaded = (models ?? []).filter(m => m.loaded)
          // router 没加载任何模型时（单模型模式 / 未加载）就用当前 LLM_MODEL 兜底
          const targets = loaded.length ? loaded.map(m => m.id) : [modelPath().split(/[\\/]/).pop().replace(/\.gguf$/i, '')]
          // 实测超线多少 → 换算成还要再加几层（一次收敛，不搞「每次只加一层」的来回折腾）
          const perLayer = moePerLayerMiB()
          const overMiB = (Number(vram?.usedMiB) || 0) - (Number(vram?.totalMiB) || 0) * 0.95
          const step = perLayer > 0 && overMiB > 0 ? Math.max(1, Math.ceil(overMiB / perLayer)) : 1
          const applied = targets.map(id => ({ model: id, ncmoe: bumpAutoMoeOverride(id, step) }))
          await services.restartLlm()
          console.log(`[launcher] MoE 自动卸专家层：超线 ${Math.round(overMiB)}MiB → +${step} 层 ${JSON.stringify(applied)}（已重启本地模型）`)
          return { ok: true, step, applied }
        })
        resmon.startResMon()
        // 4.4.5：恢复上次未结束的下载任务（重启前 running → paused，可续传）
        const restoredDl = downloads.restoreTasks()
        if (restoredDl > 0) console.log(`[launcher] 恢复了 ${restoredDl} 个未完成的下载任务（可续传）`)
      }, 1000)
      resolveServer({ server, port: server.address().port, token })
    })
  })
}

function openBrowser(url) {
  spawn(process.env.ComSpec ?? 'cmd.exe', ['/c', 'start', '', url], {
    detached: true, stdio: 'ignore', windowsHide: true,
  }).unref()
}

// ---------- 独立运行模式 ----------

const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntry) {
  const args = process.argv.slice(2)
  const browser = args.includes('--browser')
  const portArg = args.find(a => a.startsWith('--port='))
  // 5.4.75：先动态加载全部模块。任何一个模块坏掉都会在这里被捕获，
  //   然后走保底引导——而不是让顶层静态 import 直接把整个进程打死。
  let port
  try {
    const core = await import('./core.mjs')
    DIRS = core.DIRS; ROOT = core.ROOT; readConfig = core.readConfig; writeConfig = core.writeConfig
    ensureDirs = core.ensureDirs; logPath = core.logPath; modelPath = core.modelPath; syncSettings = core.syncSettings
    tcpPortBusy = core.tcpPortBusy; waitPortFree = core.waitPortFree; sleep = core.sleep
    LAUNCHER_VERSION = core.LAUNCHER_VERSION; resolveCtx = core.resolveCtx; resolveMaxTokens = core.resolveMaxTokens
    probeModel = core.probeModel; setAutoStart = core.setAutoStart; isAutoStart = core.isAutoStart
    estimateVram = core.estimateVram; ctxForModel = core.ctxForModel
    bumpAutoMoeOverride = core.bumpAutoMoeOverride; autoMoeLayers = core.autoMoeLayers; moePerLayerMiB = core.moePerLayerMiB
    isRouterMode = core.isRouterMode
    llmEngine = core.llmEngine; strataInstalled = core.strataInstalled; strataModelList = core.strataModelList
    actualLlmParams = core.actualLlmParams; ensureBskDaemon = core.ensureBskDaemon
    basaltInstalled = core.basaltInstalled; basaltModelList = core.basaltModelList; basaltModelId = core.basaltModelId
    basaltCtxFor = core.basaltCtxFor; BASALT_DIR = core.BASALT_DIR; engineRegistry = core.engineRegistry
    services = await import('./services.mjs')
    gpu = await import('./gpu.mjs')
    chat = await import('./chat.mjs')
    downloads = await import('./downloads.mjs')
    versions = await import('./versions.mjs')
    bench = await import('./bench.mjs')
    launcherUpdate = await import('./launcher-update.mjs')
    sessions = await import('./sessions.mjs')
    const pre = await import('./preflight.mjs')
    enablePlugins = pre.enablePlugins; runChecks = pre.runChecks
    resmon = await import('./resmon.mjs')
    safeCleanup = (await import('./cleanup.mjs')).safeCleanup
    port = portArg ? Number(portArg.slice('--port='.length)) : Number(readConfig().LAUNCHER_PORT) || 7610
  } catch (error) {
    console.error('[launcher] 模块加载失败（某个模块坏了）:', error?.stack ?? error)
    try {
      const { bootFallback } = await import('./boot-fallback.mjs')
      const r = await bootFallback({})
      console.error(`[launcher] 已走保底引导：${r.ok ? 'dsh 已拉起 ' + (r.url ?? '') : '失败 ' + (r.stage ?? '')}`)
    } catch (e) {
      console.error(`[launcher] 保底引导也失败：${e?.message ?? e}`)
    }
    process.exit(1)
  }
  ensureDirs()
  // 5.4.75 保底引导：server 起不来（任何一步抛异常）时，用 boot-fallback 把 dsh 拉起来——
  //   dsh 活着，agent 就能接着修启动器；这是「保证对话不死」的最后一道保险。
  //   只在独立运行模式生效；electron 模式下 server 由 main.mjs import，失败路径在那边处理。
  const runFallback = async (why) => {
    try {
      const { bootFallback } = await import('./boot-fallback.mjs')
      const r = await bootFallback({})
      console.error(`[launcher] server 启动失败（${why}），已走保底引导：${r.ok ? 'dsh 已拉起 ' + (r.url ?? '') : '失败 ' + (r.stage ?? '')}`)
    } catch (e) {
      console.error(`[launcher] server 启动失败（${why}），保底引导也失败：${e?.message ?? e}`)
    }
  }
  // 独立 Node 模式的「重启生效」：停止服务退出，在 exit 事件里拉起新实例
  // （此时端口已释放，避免新实例 EADDRINUSE 落到随机端口）。
  try {
    const started = await startServer({
      port,
      onRelaunch: () => {
        process.once('exit', () => {
          const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), ...(browser ? ['--browser'] : [])], {
            detached: true, stdio: 'ignore', windowsHide: true,
          }).unref()
          console.log(`[launcher] 已拉起新实例（pid ${proc.pid}），当前进程退出`)
        })
        console.log('[launcher] 重启生效：正在停止服务并退出……')
        void shutdown('relaunch')
      },
    })
    const url = `http://127.0.0.1:${started.port}/?token=${started.token}`
    console.log(`[launcher] 启动器已启动: ${url}`)
    console.log('[launcher] 关闭窗口或 Ctrl+C 即退出，退出时自动停止全部服务')
    if (browser) openBrowser(url)
    process.on('SIGINT', () => void shutdown('sigint'))
    process.on('SIGTERM', () => void shutdown('sigterm'))
  } catch (error) {
    console.error('[launcher] server 启动失败:', error?.stack ?? error)
    await runFallback('startServer 抛异常')
    process.exit(1)
  }
}
