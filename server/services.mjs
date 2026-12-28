/**
 * 进程管理：llama-server 与 dsh 的启动/停止/重启/状态。
 * 与 V1 PowerShell 脚本共享 pid 文件、日志文件与数据格式。
 *
 * V3 新增「重启编排」：stop → 端口占用者查杀 → 等待端口释放 → start → 就绪。
 * 重启由启动器进程独立完成（API 立即 202 返回），调用方即使是被重启进程的
 * 子孙（如 dsh 会话内的 agent 自己发起重启）也能完成整个流程。
 * 进度通过 serviceEvents（EventEmitter）广播，供 SSE 与 /api/status 查询。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createWriteStream, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import {
  DIRS, ROOT, readConfig, writePid, readPid, clearPid, clearPidIf, logPath, logTail,
  nodeExe, llmBaseUrl, modelPath, modelId, mmprojPath, mmprojFor, mtpFor, mtpEnabled, effectiveCpuMoe, syncSettings, killProcessTree,
  tcpPortBusy, freePortAfter, sleep, portHolderPids, waitPortFree, resolveCtx,
  isRouterMode, listGgufNames, writeLlmRun, clearLlmRun, runningLlmRun, buildLlmPreset,
  readProfileEntry,
  llmEngine, strataInstalled, strataModelId, strataSplitId, strataLaunchTarget, STRATA_CMD, STRATA_HOME, STRATA_DATA, strataEnv,
  lastLlmRun, TASKKILL,
  basaltInstalled, basaltModelList, basaltModelId, basaltCtxFor, basaltKvFor, basaltVisionMode, basaltConfig,
  BASALT_EXE, BASALT_HOME, BASALT_DATA, basaltEnv } from './core.mjs'
import { runChecks, preflight, disablePlugins, quarantineBrokenSessions } from './preflight.mjs'

const state = { llm: null, dsh: null }

const POLL_MS = 3000

/** 服务事件总线：{ service, type, phase?, detail?, ts }。type: restart | state。 */
export const serviceEvents = new EventEmitter()
serviceEvents.setMaxListeners(200)

/** 最近 64 条事件环形缓冲：新 SSE 订阅者先回放历史，避免连接晚于首发事件时漏掉 stopping 等早期阶段。 */
export const serviceEventHistory = []

/** 进行中的重启任务：{ phase, detail, startedAt }；未重启为 null。 */
const restarting = { llm: null, dsh: null }

function emitService(evt) {
  const full = { ts: Date.now(), ...evt }
  serviceEventHistory.push(full)
  if (serviceEventHistory.length > 64) serviceEventHistory.shift()
  serviceEvents.emit('service', full)
  try { console.log(`[launcher] ${evt.service ?? '?'} ${evt.type ?? ''}${evt.phase ? `:${evt.phase}` : ''}${evt.detail ? ` ${evt.detail}` : ''}`.trim()) } catch { /* 断管 */ }
}

/** 自愈：内存 state 声称在跑但 pid 已死（例如 agent 绕过启动器杀过进程）→ 清掉，避免「已在运行」误报。 */
function selfHeal(name) {
  const st = state[name]
  if (st?.running) {
    const pid = st.proc?.pid ?? readPid(name)
    if (!pidAlive(pid)) {
      state[name] = null
      emitService({ service: name, type: 'state', detail: 'stale-state-cleared' })
    }
  }
}

/** 查杀端口占用者（孤儿进程）。返回被杀的 pid 数。 */
async function killPortHolders(port, excludePid = null) {
  const holders = portHolderPids(port).filter(p => p !== excludePid && p !== process.pid)
  for (const pid of holders) {
    try { await killProcessTree(pid) } catch { /* 忽略 */ }
  }
  return holders.length
}

async function httpStatus(url, timeoutMs = 4000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    return res.status
  } catch { return null }
}

function openLog(name) {
  return createWriteStream(logPath(name), { flags: 'a' })
}

/** 等待 LLM 就绪：/v1/models 返回 200。 */
async function waitLlmReady(timeoutSec = 900) {
  const deadline = Date.now() + timeoutSec * 1000
  while (Date.now() < deadline) {
    if ((await httpStatus(`${llmBaseUrl()}/v1/models`)) === 200) return
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
  throw new Error(`等待本地大模型就绪超时（${timeoutSec}s）：` + logTail('llm.err.log', 10))
}

/** 等待 dsh 就绪：任意 HTTP 响应（含 401）即视为服务已监听。
 *
 *  4.2：同时盯着子进程是否已经退出——dsh 因插件/配置问题起不来时是**秒级退出**，
 *  旧实现会傻等到 90s 超时才报错（用户感觉「卡住不动」）。现在一旦发现进程已死就
 *  立刻返回，把「立即退出」和「超时」区分开，便于上层快速归因与重试。 */
async function waitDshReady(host, port, timeoutSec = 90, proc = null) {
  const deadline = Date.now() + timeoutSec * 1000
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`Harness 进程已退出（exitCode=${proc.exitCode}）。日志尾部：` + logTail('dsh.err.log', 15))
    }
    const code = await httpStatus(`http://${host}:${port}/`)
    if (code !== null) return
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  throw new Error(`等待 Harness 就绪超时（${timeoutSec}s）：` + logTail('dsh.err.log', 15))
}

/** 从 dsh 输出日志解析带 token 的访问地址。
 *  只读取本次启动之后写入的日志部分（按文件偏移），避免取到历史启动的旧 token。 */
async function resolveTokenUrl(plainUrl, logStartOffset) {
  for (let i = 0; i < 20; i++) {
    try {
      const { statSync, openSync, readSync, closeSync } = await import('node:fs')
      const size = statSync(logPath('dsh.out.log')).size
      if (size > logStartOffset) {
        const fd = openSync(logPath('dsh.out.log'), 'r')
        const len = size - logStartOffset
        const buf = Buffer.alloc(len)
        readSync(fd, buf, 0, len, logStartOffset)
        closeSync(fd)
        const matches = [...buf.toString('utf8').matchAll(/dsh web: (http\S+)/g)]
        if (matches.length > 0) return matches[matches.length - 1][1]
      }
    } catch { /* 文件尚未出现 */ }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  return plainUrl
}

function pidAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

export async function llmStatus() {
  const cfg = readConfig()
  const pid = readPid('llm')
  const health = (await httpStatus(`${llmBaseUrl()}/v1/models`, 1500)) === 200
  let running = state.llm?.running === true || pidAlive(pid)
  // 启动器之外启动的本地模型（如 dsh-tasks 插件的 Auto 本地切换）：pid 文件为空
  // 但端口健康检查通过 → 同样视为运行中，避免状态页误报「未启动」而实际可用。
  if (!running && health) running = true
  const holder = running ? (pid ?? portHolderPids(Number(cfg.LLM_PORT))[0] ?? null) : null
  // 服务在跑时，模型/上下文一律以**实际启动记录**为准（配置可能已改但没重启模型）。
  // 4.4 之前这里读的是配置 → 状态页会显示一个根本没在跑的模型（2026-10-03 实际发生）。
  const run = running ? runningLlmRun() : null
  const engine = llmEngine()
  const isStrata = engine === 'strata'
  const isBasalt = engine === 'basalt'
  const strataM = isStrata ? strataModelId() : null
  const basaltM = isBasalt ? basaltModelId() : null
  // Basalt 多模型会按请求热切换：状态里的「当前模型/上下文」以服务端 /v1/models 真正 loaded 的那条为准。
  let basaltLoaded = null
  if (isBasalt && running && health) {
    try {
      const r = await fetch(`${llmBaseUrl()}/v1/models`, { signal: AbortSignal.timeout(1500) })
      if (r.ok) {
        const j = await r.json()
        const rows = Array.isArray(j?.data) ? j.data : []
        basaltLoaded = rows.find(m => {
          const st = m?.status
          const sv = st !== null && typeof st === 'object' ? st.value : st
          return sv === 'loaded' || m?.loaded === true
        }) ?? null
      }
    } catch { /* 取不到就回落启动记录 */ }
  }
  const basaltModel = basaltLoaded?.id ?? run?.alias ?? (basaltM?.id ?? null)
  const basaltLiveCtx = Number(basaltLoaded?.context_length ?? basaltLoaded?.meta?.n_ctx) || 0
  const runCtx = Number(run?.ctx) > 0 ? Number(run.ctx) : null
  return {
    running,
    pid: holder,
    host: cfg.LLM_HOST,
    port: Number(cfg.LLM_PORT),
    engine,
    model: isBasalt ? basaltModel : (run?.alias ?? (isStrata ? (strataM?.id ?? null) : modelId())),
    modelFile: isBasalt ? (basaltM?.path ?? run?.modelPath ?? null) : (run?.modelPath ?? (isStrata ? null : modelPath())),
    mmproj: isStrata || isBasalt ? null : mmprojFor(run?.modelPath ?? modelPath()),
    endpoint: `${llmBaseUrl()}/v1`,
    health,
    router: isStrata || isBasalt ? false : (run?.router ?? isRouterMode()),
    ctx: isBasalt ? (basaltLiveCtx || runCtx || resolveCtx()) : (run?.ctx ?? (isStrata ? resolveCtx() : null)),      // 实际生效的上下文（null = 不是启动器起的，未知）
    ctxPending: resolveCtx(),   // 按当前配置「将会」用的上下文（重启模型才生效）
  }
}

/** 4.4：向 llama-server（router 模式）转发 JSON 请求。
 *  @returns {Promise<{status:number|null, body:any|null}>} 失败返回 status:null。 */
async function llmHttpJson(path, method = 'GET', body = undefined) {
  try {
    const res = await fetch(`${llmBaseUrl()}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    })
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = text || null }
    return { status: res.status, body: json }
  } catch { return { status: null, body: null } }
}

/** 4.4：查询 llama-server 里各模型的状态（unloaded/loading/loaded）。
 *  **实测（llama.cpp b11247）**：GET /models 返回 OpenAI 风格的 `{ data: [...] }`，
 *  每项的 `status` 是个**对象** `{ value: 'unloaded'|'loading'|'loaded', args: [...], preset: '...' }`。
 *  （早先按 `{ models: [...] }` + 字符串 status 解析，导致接口恒返回 null。）
 *  解析失败返回 null。 */
export async function routerModels() {
  if (!isRouterMode()) return null
  const r = await llmHttpJson('/models')
  if (r.status !== 200 || r.body == null) return null
  const raw = Array.isArray(r.body) ? r.body
    : Array.isArray(r.body.data) ? r.body.data
    : Array.isArray(r.body.models) ? r.body.models
    : null
  if (!raw) return null
  return raw.map(m => {
    const sv = m?.status !== null && typeof m?.status === 'object' ? m.status.value : m.status
    const status = sv ?? (m.loaded ? 'loaded' : m.loading ? 'loading' : 'unloaded')
    return {
      id: m.id ?? m.model ?? m.name ?? '',
      loaded: status === 'loaded',
      loading: status === 'loading',
      status,
    }
  })
}

/** 4.4：加载/卸载某个模型（异步，llama-server 立即返回，需轮询状态）。 */
export async function routerLoadModel(id) {
  const r = await llmHttpJson('/models/load', 'POST', { model: id })
  return { ok: r.status === 200 || r.status === 202, status: r.status, body: r.body }
}
export async function routerUnloadModel(id) {
  const r = await llmHttpJson('/models/unload', 'POST', { model: id })
  return { ok: r.status === 200 || r.status === 202, status: r.status, body: r.body }
}

export function dshStatus() {
  const cfg = readConfig()
  const pid = readPid('dsh')
  const running = state.dsh?.running === true || pidAlive(pid)
  let url = null
  try {
    url = state.dsh?.url ?? readFileSync(join(DIRS.logs, 'dsh.url'), 'utf8').trim() ?? null
  } catch { /* 无记录 */ }
  return { running, pid: running ? pid : null, host: cfg.DSH_HOST, port: Number(cfg.DSH_PORT), url }
}

/**
 * 5.4.72：本机「打开 Harness / 复制地址」走回环直连。
 * dsh 配了 publicUrl 后 logs\dsh.url 记的是对外地址（公网域名 → Cloudflare → 隧道），
 * 本机照它打开也要出公网绕一圈；这里把地址改写回 http://127.0.0.1:<实际端口>，
 * token 查询原样保留。端口以 state.dsh.port（启动时实际使用值，含随机回落）为准，
 * 缺失时回落 DSH_PORT 配置。已是回环/本地地址则原样返回；dsh.url 缺失返回 null。
 */
export function localHarnessUrl() {
  let raw = null
  try { raw = readFileSync(join(DIRS.logs, 'dsh.url'), 'utf8').trim() || null } catch { /* 未运行 */ }
  if (!raw) return null
  try {
    const u = new URL(raw)
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname.includes('::1')) return raw
    const port = Number(state.dsh?.port) || Number(readConfig().DSH_PORT)
    if (!Number.isInteger(port) || port <= 0) return raw
    u.protocol = 'http:'
    u.hostname = '127.0.0.1'
    u.port = String(port)
    return u.toString()
  } catch { return raw }
}

export function anyServiceRunning() {
  return state.llm?.running === true || state.dsh?.running === true
}

/**
 * dsh 端口上是否有别的进程在监听（排除启动器自己）。
 * 用于 pid 文件不可信时判断 dsh 是否真的在跑：2026-11-05 事故里 dsh.pid 被旧进程退出时抹成
 * 0 字节，启动器据此把状态记成 dsh=false → 重启后不自动拉起 dsh，用户只能手动点。
 */
export function dshPortHeld() {
  try {
    const port = Number(readConfig().DSH_PORT)
    return portHolderPids(port).filter((p) => p !== process.pid).length > 0
  } catch { return false }
}

export async function startLlm() {
  selfHeal('llm')
  if (state.llm?.running) throw new Error('本地大模型已在运行。')
  const cfg = readConfig()
  // 5.1.9：选了 Strata 就用 Strata 起本地模型（同一个 LLM_PORT、同一套 OpenAI /v1）。
  if (llmEngine() === 'strata') return startLlmStrata(cfg)
  // 6.x：选了 Basalt 就用 Basalt 起本地模型（同一个 LLM_PORT、同一套 OpenAI /v1）。
  if (llmEngine() === 'basalt') return startLlmBasalt(cfg)
  const exe = join(DIRS.llm, 'llama-server.exe')
  if (!existsSync(exe)) throw new Error(`llama-server.exe 不存在（${exe}）。请先运行 setup.bat。`)
  const model = modelPath()
  const router = isRouterMode()
  if (router) {
    // router 模式不指定单个模型文件，改为交给 llama-server 扫描整个 models 目录。
    const names = listGgufNames()
    if (names.length === 0) throw new Error(`models 目录里没有 .gguf 模型文件（${DIRS.models}）。请先在模型页下载或导入。`)
  } else if (!existsSync(model)) {
    throw new Error(`模型文件不存在（${model}）。请在启动器模型管理中下载。`)
  }
  // router 模式**不能**全局挂 mmproj：llama-server 会把 --mmproj 强加给 models 目录里
  // 所有模型（投影器与模型不匹配 → 加载失败）。router 的视觉能力改由 preset.ini 的
  // 逐模型节携带（见 buildLlmPreset）；这里的 mmproj 只管单模型模式。
  const mmproj = router ? null : mmprojFor()
  // 5.1.3：MTP 投机解码草稿头。单模型模式走命令行（--spec-type draft-mtp --spec-draft-model）；
  // router 模式由 preset.ini 的逐模型节携带（buildLlmPreset 写 spec-type/spec-draft-model），
  // 与 mmproj 同一思路——全局挂会强加给目录里所有模型。
  // 5.1.4：受 LLM_MTP 总开关控制（用户可在模型页关掉加速）。
  const mtp = (router || !mtpEnabled()) ? null : mtpFor()
  if (await tcpPortBusy(cfg.LLM_HOST, Number(cfg.LLM_PORT))) {
    // 端口被「同一个」本地模型占着（如 dsh-tasks 插件 Auto 本地切换启动的实例）：
    // 提示用「重启本地模型」，而不是误导用户去改端口号。
    if ((await httpStatus(`${llmBaseUrl()}/v1/models`, 1500)) === 200) {
      throw new Error(`本地大模型已在运行（端口 ${cfg.LLM_PORT} 健康检查通过，可能是插件 Auto 本地切换启动的）。想换配置请用「重启本地模型」。`)
    }
    throw new Error(`端口 ${cfg.LLM_PORT} 已被占用。请修改 config\\launcher.env 的 LLM_PORT。`)
  }
  syncSettings()
  const args = []
  if (router) {
    // 4.4：多模型模式。--models-dir 让 llama-server 自己发现目录里的 gguf，
    // 按需加载、LRU 淘汰，可以用 /models/load 热切换，不用重启服务。
    // 4.5（B+C）：--models-preset 让每个模型各拿各的上下文（按模型体积+显存+KV压缩逐模型算）；
    // --models-autoload 让 dsh 下拉框选谁就加载谁，不用手动点 load。
    const maxResident = Number(cfg.LLM_ROUTER_MAX) > 0 ? Number(cfg.LLM_ROUTER_MAX) : 1
    const preset = buildLlmPreset()
    args.push('--models-dir', DIRS.models, '--models-max', String(maxResident))
    args.push('--models-preset', preset.file)
    args.push('--models-autoload')
  } else {
    args.push('-m', model, '--alias', modelId())
  }
  // 上下文只算一次：既用于 -c，也写进 logs\llm-run.json（供 syncSettings 向 Harness 声明）。
  // 5.4.47：resident 模式守卫——内存 < 40GB 时把 --resident-experts 自动改成 --mmap-experts
  //   （今天内存 100% 的元凶就是它 VirtualLock 锁死 17.8GB）
  try {
    const { guardResidentExperts } = await import('./ram-guard.mjs')
    const g = guardResidentExperts(model.id, { log: (m) => console.log(m) })
    if (g.changed) console.log('[ram-guard] ' + g.reason)
  } catch (e) { console.error('[ram-guard] ' + (e?.message ?? e)) }
  const ctx = resolveCtx()
  args.push(
    '--host', cfg.LLM_HOST,
    '--port', String(cfg.LLM_PORT),
    '--n-gpu-layers', String(cfg.LLM_NGPU),
    '--parallel', String(cfg.LLM_PARALLEL),
    '--jinja',
  )
  // router 模式**绝对不能**给全局 -c：命令行优先级高于 preset.ini，会把逐模型的
  // ctx-size 全部覆盖掉（2026-10-04 实测：加了全局 --ctx-size 262144 后，preset 里写
  //  65536 的 Q8_0 也变成 262144，大模型会因此把 KV 撑爆；同理传 0 也会覆盖成“原生”）。
  // 只有完全不传，preset 的逐模型节才会生效（`[*]` 节已写 ctx-size = 0 作缺省）。
  // 单模型模式仍然要显式给 -c：不给就用模型原生上限，KV 直接吃满显存。
  if (!router) args.push('--ctx-size', String(ctx))
  // 4.4：KV 缓存量化。llama.cpp 要求 KV 量化必须配合 Flash Attention，这里自动补上 -fa on。
  // 5.4.72：llama 的 -ctk/-ctv 只认它自己的枚举（f32/f16/bf16/f8_e4m3/q8_0/q4_0/q4_1/iq4_nl/q5_0/q5_1）；
  //   basalt 时代的 int8 喂进来会让 llama 秒退（2026-12-25 实测 llm.err.log 刷
  //   「Unsupported cache type: int8」，切换 llama 段反复重启失败）。枚举外回落 q8_0 并留日志。
  const LLAMA_KV_ENUM = ['f32', 'f16', 'bf16', 'f8_e4m3', 'q8_0', 'q4_0', 'q4_1', 'iq4_nl', 'q5_0', 'q5_1']
  const kvqRaw = String(cfg.LLM_KV_QUANT ?? '').trim().toLowerCase()
  const kvq = kvqRaw ? (LLAMA_KV_ENUM.includes(kvqRaw) ? kvqRaw : 'q8_0') : ''
  if (kvqRaw && kvq !== kvqRaw) console.error('[llama] LLM_KV_QUANT=' + kvqRaw + ' 不在 llama 枚举内，回落 q8_0')
  if (kvq) args.push('-ctk', kvq, '-ctv', kvq, '-fa', 'on')
  // 4.4：MoE 专家层放内存（为将来的 MoE 模型预留）。
  // 5.1.5：'auto' 由 effectiveCpuMoe 折算成具体层数（显存超 95% 时自动卸专家层）。
  // **5.1.8 修（2026-12-08 实测）**：router 模式**绝对不能**给全局 -ncmoe —— 与上面的 -c 同一个坑：
  // 命令行优先级高于 preset.ini，会把逐模型的 `n-cpu-moe` 全部覆盖掉。实测事故：preset 写 24 层、
  // 实际进程只有 `-ncmoe 1`（全局值取自当前 LLM_MODEL 的 auto 结果），显存仍 99.5% 爆掉，
  // 表现成「MoE 自动卸内存没起作用」。逐模型节已由 buildLlmPreset 写好，这里只管单模型模式。
  // 5.4.7：把实际卸层数记下来（「恢复实际参数」要显示"真正在跑的"，不是配置里写的 auto）
  let moeApplied = ''
  if (!router) {
    const moeEff = effectiveCpuMoe(modelPath())
    if (moeEff.mode === 'all') { args.push('-cmoe'); moeApplied = 'all' }
    else if (moeEff.mode === 'layers' && moeEff.layers > 0) {
      args.push('-ncmoe', String(moeEff.layers))
      moeApplied = String(moeEff.layers)
    }
  } else {
    moeApplied = String(cfg.LLM_CPU_MOE ?? '').trim()
  }
  // 额外参数（config\launcher.env 的 LLM_EXTRA_ARGS，空格分隔）。
  // 用于关掉推理模型的思考链等：见 core.mjs CONFIG_DEFAULTS 里的说明。
  const extraArgs = String(cfg.LLM_EXTRA_ARGS ?? '').trim()
  if (extraArgs) args.push(...extraArgs.split(/\s+/).filter(Boolean))
  // 视觉：单模型模式在这里全局挂投影器（llama-server 支持图像/视频输入 image_url）；
  // router 模式由 preset.ini 的逐模型节负责（见 buildLlmPreset）。
  if (!router && mmproj) args.push('--mmproj', mmproj)
  // 5.1.3：MTP 草稿头（单模型模式）。实测 +18% 解码速度，接受率 40~59%。
  if (!router && mtp) args.push('--spec-type', 'draft-mtp', '--spec-draft-model', mtp)
  const proc = spawn(exe, args, {
    cwd: DIRS.llm,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  proc.stdout.pipe(openLog('llm.out.log'))
  proc.stderr.pipe(openLog('llm.err.log'))
  proc.on('exit', () => {
    state.llm = null
    clearPidIf('llm', proc.pid)
    clearLlmRun()
  })
  state.llm = { running: true, proc }
  writePid('llm', proc.pid)
  // A（4.5）：记录**实际**启动参数。syncSettings 与状态页据此声明上下文，
  // 避免「配置改了但模型没重启」时向 Harness 声明一个服务器给不了的窗口（会直接把本地会话卡死）。
  writeLlmRun({
    pid: proc.pid,
    engine: 'llamacpp',
    ctx,
    alias: router ? null : modelId(),
    modelPath: router ? null : model,
    router,
    kvQuant: String(cfg.LLM_KV_QUANT ?? '').trim() || 'f16',
    // 5.4.7：实际生效的卸层数 / MTP / 额外参数（界面「恢复实际参数」直接读这几项）
    cpuMoe: moeApplied,
    mtp: router ? mtpEnabled() : Boolean(mtp),
    extraArgs: String(cfg.LLM_EXTRA_ARGS ?? '').trim(),
    ctxCap: String(cfg.LLM_CTX_CAP ?? '').trim(),
    startedAt: new Date().toISOString(),
  })
  try {
    await waitLlmReady(900)
  } catch (error) {
    await stopLlm()
    throw error
  }
  return llmStatus()
}

/** Strata 的图片输入开关（5.4.17）。默认 `on`（用户 2026-12-09 要求开启）；
 *  `STRATA_VISION` 可写 on / off / gpu / cpu（gpu/cpu = 指定视觉塔跑在哪），非法值按 on。
 *  代价约 0.9GB 显存（Qwen4-35B-A3B-Vision.strata 视觉塔）。 */
function strataVision() {
  const v = String(readConfig().STRATA_VISION ?? '').trim().toLowerCase()
  return ['on', 'off', 'gpu', 'cpu'].includes(v) ? v : 'on'
}

/** PLE 表的存放方式（5.4.23）。默认 `mmap`。
 *  背景（2026-12-09 实测，Balanced-abliterated + 240K + kv int8）：
 *   - 默认（引擎自己锁 RAM）：内存空闲 24.7 → 3.7GB，引擎工作集 20.8GB
 *   - `--set ple-io=mmap`（文件映射）：内存空闲 24.8 → 14.1GB，引擎工作集 10.1GB
 *  速度几乎不变：短问答 134 vs 137ms、预填充 7766 vs 7741 t/s、解码 41.3 vs 41.2 t/s。
 *  即 PLE 的 10.7GB 从「锁死的私有内存」变成「可回收的文件页缓存」，32GB 内存机器不再爆。
 *  `STRATA_PLE_IO` 可写 mmap / ram / direct，非法值按 mmap。 */
function strataPleIo() {
  const v = String(readConfig().STRATA_PLE_IO ?? '').trim().toLowerCase()
  return ['mmap', 'ram', 'direct'].includes(v) ? v : 'mmap'
}

/** PLE 查表档位（5.4.24）。默认 `q4`（10.7GB）；`STRATA_PLE=q8` 用 Q8_0 表（20.3GB，更准）。
 *  Q8 表需要文件 `Qwen4-35B-A3B-PLE-Q8_0.gguf` 在位，否则 Strata 启动会报 missing 并 exit 6。 */
function strataPle() {
  const v = String(readConfig().STRATA_PLE ?? '').trim().toLowerCase()
  return v === 'q8' ? 'q8' : 'q4'
}

/** Strata 的下载源（5.4.27）。`STRATA_SOURCE` 写 modelscope（默认）/ hf-mirror / 留空=官方。
 *  影响两件事：① 模型文件从哪下；② MTP 草稿层张量从哪抓（`mtp-inventory.json` 记着源，
 *  两边不一致会让 Strata 重新读 28 个分片的 header，hf-mirror 慢时卡几分钟到几十分钟）。
 *  实测 ModelScope 15~20MB/s、hf-mirror 0.3MB/s。 */
function strataSource() {
  const v = String(readConfig().STRATA_SOURCE ?? '').trim().toLowerCase()
  if (v === 'hf-mirror' || v === 'huggingface') return ''
  return 'modelscope'
}

/** 5.1.9：用 Strata 起本地模型（Ctrl 用户要求「推理引擎选那个就可以用那个」）。
 *  Strata 与 llama-server 的区别：
 *   - `strata launch --no-tui` 在服务就绪后**自己退 0**、服务留在后台 → 不能用子进程存活判状态，
 *     统一用端口 + /v1/models 判（llmStatus 已经是这么做的）。
 *   - 同一 preset 只允许一个实例，重启必须带 `--restart`。
 *   - 模型不在 models\ 里，走 `--model <尺寸> --family <家族> --data-dir <目录>`。 */
async function startLlmStrata(cfg) {
  // 2026-12-11：Strata 的 6 处本地补丁在此确保（strata update 会覆盖它们，每次启动引擎前重打）
  try {
    const { applyStrataPatches } = await import('./strata-patches.mjs')
    applyStrataPatches({ log: (m) => console.log(m) })
  } catch (e) { console.error('[strata-patches] ' + (e?.message ?? e)) }
  if (!strataInstalled()) throw new Error('Strata 未安装（找不到 control\\bin\\strata.cmd）。')
  const model = strataModelId()
  if (!model) throw new Error('Strata 里没有可用模型（先运行 strata launch 装一个，或改 STRATA_MODEL）。')
  const target = strataLaunchTarget(model.id)
  if (!target) throw new Error(`认不出 Strata 模型 id：${model.id}`)
  if (await tcpPortBusy(cfg.LLM_HOST, Number(cfg.LLM_PORT))) {
    if ((await httpStatus(`${llmBaseUrl()}/v1/models`, 1500)) === 200) {
      throw new Error(`本地大模型已在运行（端口 ${cfg.LLM_PORT} 健康检查通过）。想换配置请用「重启本地模型」。`)
    }
    throw new Error(`端口 ${cfg.LLM_PORT} 已被占用。请修改 config\\launcher.env 的 LLM_PORT。`)
  }
  syncSettings()
  const ctx = resolveCtx()
  // 5.4.11：自定义构建（id 带 -custom-，如无审查版 …-balanced-abliterated）Strata 不认它的
  // 尺寸名，必须走 --model-path + --custom-label；官方构建照旧 --model <尺寸> --family <家族>。
  const head = target.custom && target.modelPath
    ? ['launch', '--model-path', target.modelPath, '--custom-label', target.customLabel]
    : ['launch', '--model', target.size, '--family', target.family]
  const args = [
    ...head,
    '--data-dir', STRATA_DATA,
    '--context', String(ctx),
    '--port', String(cfg.LLM_PORT),
    // 5.4.26：GGUF 构建（ud-* / gsq-*）的 PLE 是 shard2 的一部分，**不能传 --ple**——
    // 传了 Strata 会去下 `Qwen4-35B-A3B-PLE-<档>.gguf`（20GB+），卡在 `Waiting for hf-mirror.com`。
    // 只有 .strata 构建才用 --ple 选表。
    ...(target.custom || /^(ud-|gsq-)/i.test(String(target.size ?? '')) ? [] : ['--ple', strataPle()]),
    // 5.1.9：MTP 草稿层先关掉——不传的话 Strata 默认要下 ~1GB 的 draft 层，
    // 首次启动会卡在下载上（实测 160s 显存没动静）。要加速时下载好再开。
    '--mtp', mtpEnabled() ? 'on' : 'off',
    '--restart',                // 同 preset 只允许一个实例
    // 5.4.17：图片输入不再固定关掉（用户 2026-12-09：「开启」）。Strata 的视觉塔
    // （Qwen4-35B-A3B-Vision.strata，0.83GB）本来就装好了，之前是被这里硬编码 off 关掉的。
    // 配置 STRATA_VISION 可改 on/off/gpu/cpu，非法值按 on 处理；显存吃紧就写 off。
    '--no-tui', '--yes', '--vision', strataVision(),
    // 5.4.23：PLE 查表默认走文件映射（mmap）而不是锁死内存——实测省 10.4GB 内存、速度不掉
    // （见 strataPleIo() 注释）。`--ple-io` 不是 launch 的参数，必须用 `--set` 透传给引擎。
    '--set', `ple-io=${strataPleIo()}`,
  ]
  const proc = spawn(STRATA_CMD, args, {
    cwd: STRATA_HOME, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: true,
    // 5.4.27：MTP 草稿层要从 BF16 checkpoint 抓张量（约 5.2GB，31 段 Range 请求）。
    // `mtp-inventory.json` 里记着**下载源**（repo 全 URL），源不同 Strata 就认为「这份 inventory 不是本源的」
    // → 重新读 28 个分片的 header 才能开始，hf-mirror 慢时会卡在 `Waiting for hf-mirror.com to answer`。
    // 所以启动器也带同一个源（ModelScope 实测 15~20MB/s，hf-mirror 只有 0.3MB/s）。
    env: strataEnv({ STRATA_SOURCE: strataSource() }),   // 5.4.39: LOCALAPPDATA 指到启动器内，C 盘不再写
  })
  proc.stdout.pipe(openLog('llm.out.log'))
  proc.stderr.pipe(openLog('llm.err.log'))
  proc.on('exit', () => { /* exit 0 = 交接完成，服务在后台；状态靠端口判 */ })
  state.llm = { running: true, proc }
  writePid('llm', proc.pid)
  writeLlmRun({
    pid: proc.pid,
    ctx,
    alias: model.id,
    modelPath: null,
    router: false,
    kvQuant: 'int8',
    engine: 'strata',
    startedAt: new Date().toISOString(),
  })
  try {
    await waitLlmReady(300)     // 冷启动约 35s；240s 给足余量
  } catch (error) {
    await stopLlm()
    throw error
  }
  // 就绪后再写一次启动记录：Strata 的 launch 进程退出时可能已把记录清掉（实测 0 字节）
  writeLlmRun({
    pid: proc.pid, ctx, alias: model.id, modelPath: null, router: false,
    kvQuant: 'int8', engine: 'strata', startedAt: new Date().toISOString(),
  })
  return llmStatus()
}

/** 6.x：等 Basalt 的指定模型真正 loaded。
 *  不能只看 /v1/models 返回 200 —— Basalt 监听后立刻 200，模型还在后台加载/校验；
 *  只有选中模型 status=loaded 才算就绪，failed 立即报错（附上服务端给的 reason）。 */
async function waitBasaltReady(alias, proc, timeoutSec = 900) {
  const deadline = Date.now() + timeoutSec * 1000
  let last = ''
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`Basalt 提前退出（exit ${proc.exitCode}）：` + logTail('llm.err.log', 20) + '\n' + logTail('llm.out.log', 10))
    }
    try {
      const r = await fetch(`${llmBaseUrl()}/v1/models`, { signal: AbortSignal.timeout(2500) })
      if (r.ok) {
        const j = await r.json()
        const rows = Array.isArray(j?.data) ? j.data : []
        const row = rows.find(m => String(m?.id ?? '') === alias)
        const st = row?.status !== null && typeof row?.status === 'object' ? row.status.value : row?.status
        if (row) {
          last = String(st ?? '')
          if (st === 'loaded' || row.loaded === true) return
          if (st === 'failed') {
            throw new Error(`Basalt 模型 ${alias} 校验失败：` + (row?.error?.message ?? row?.error ?? row?.reason ?? logTail('llm.out.log', 10)))
          }
        }
      }
    } catch (e) {
      if (/校验失败/.test(String(e?.message ?? ''))) throw e
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
  throw new Error(`等待 Basalt 模型就绪超时（${timeoutSec}s，最后状态 ${last || '未知'}）：` + logTail('llm.out.log', 10))
}

/** 6.x：用 Basalt 起本地模型（Blackwell 专用引擎，.basalt 单文件模型；同一个 LLM_PORT + OpenAI /v1）。
 *  - 配置 version 2 写到 logs\basalt-config.json：models\basalt 下全部模型（当前模型排第一 → 启动时加载它）；
 *    server.max-loaded-models=1，请求另一个别名时 Basalt 自己换模型（dsh 下拉可列全部）。
 *  - basalt.exe 是原生引导器 + Python 服务（.venv）；会拉起子进程，停止必须整棵进程树杀（见 killLlmTree）。
 *  - 引擎日志/缓存默认写 ~/.cache/basalt：basaltEnv() 把 HOME/USERPROFILE 指到 vendor\basalt\data\home。 */
async function startLlmBasalt(cfg) {
  if (!basaltInstalled()) throw new Error('Basalt 未安装（找不到 vendor\\basalt\\app\\bin\\basalt.exe 或 .venv）。')
  const model = basaltModelId()
  if (!model) throw new Error('models\\basalt 里没有 .basalt 模型（Basalt 只吃专用 .basalt 包，GGUF 不能直接喂给它）。')
  if (await tcpPortBusy(cfg.LLM_HOST, Number(cfg.LLM_PORT))) {
    if ((await httpStatus(`${llmBaseUrl()}/v1/models`, 1500)) === 200) {
      throw new Error(`本地大模型已在运行（端口 ${cfg.LLM_PORT} 健康检查通过）。想换配置请用「重启本地模型」。`)
    }
    throw new Error(`端口 ${cfg.LLM_PORT} 已被占用。请修改 config\\launcher.env 的 LLM_PORT。`)
  }
  syncSettings()
  const ctx = basaltCtxFor(model.id)
  const configFile = logPath('basalt-config.json')
  writeFileSync(configFile, JSON.stringify(basaltConfig(cfg), null, 2) + '\n', 'utf8')
  const args = ['serve', '--config', configFile]
  const proc = spawn(BASALT_EXE, args, {
    cwd: BASALT_HOME, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: basaltEnv(),
  })
  proc.stdout.pipe(openLog('llm.out.log'))
  proc.stderr.pipe(openLog('llm.err.log'))
  proc.on('exit', () => {
    state.llm = null
    clearPidIf('llm', proc.pid)
    clearLlmRun()
  })
  state.llm = { running: true, proc }
  writePid('llm', proc.pid)
  const runRec = {
    pid: proc.pid, engine: 'basalt', ctx, alias: model.id, modelPath: model.path, router: false,
    kvQuant: basaltKvFor(model.id) || 'default', mtp: mtpEnabled(), extraArgs: '',
    ctxCap: String(cfg.LLM_CTX_CAP ?? '').trim(), startedAt: new Date().toISOString(),
  }
  writeLlmRun(runRec)
  try {
    await waitBasaltReady(model.id, proc, 900)   // 冷启动约 20~60s；大模型留足余量
  } catch (error) {
    await stopLlm()
    throw error
  }
  writeLlmRun({ ...runRec, loadedAt: new Date().toISOString() })
  return llmStatus()
}

/** 6.x：结束本地引擎进程树。Basalt 是 basalt.exe → python(launcher) → python(server) 三层；
 *  普通的 process.kill(SIGTERM) 在 Windows 只杀父进程，python 服务会变成孤儿继续占着端口，所以用 taskkill /T /F。 */
async function killLlmTree(pid) {
  const engine = (() => {
    try { return String(lastLlmRun()?.engine ?? '').toLowerCase() } catch { return '' }
  })()
  const isBasalt = llmEngine() === 'basalt' || engine === 'basalt'
  if (isBasalt && pid) {
    try { spawnSync(TASKKILL, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 30000 }) } catch { /* 落回通用杀树 */ }
    await new Promise(resolve => setTimeout(resolve, 800))
  }
  await killProcessTree(pid)
}

export async function stopLlm() {
  selfHeal('llm')
  const cfg = readConfig()
  const pid = readPid('llm')
  // 5.1.9：Strata 起的实例要用它自己的停止入口（python 套 python，杀 cmd 树停不掉里层）
  if (llmEngine() === 'strata') {
    try {
      spawnSync(STRATA_CMD, ['launch', '--stop'], { cwd: STRATA_HOME, encoding: 'utf8', timeout: 60000, windowsHide: true, shell: true })
    } catch { /* 落回杀进程 */ }
  }
  if (pid) await killLlmTree(pid)
  // 清掉绕过启动器启动、pid 文件失效但仍占着端口的孤儿进程
  await killPortHolders(Number(cfg.LLM_PORT), pid).catch(() => 0)
  state.llm = null
  clearPidIf('llm', pid)
  clearLlmRun()
}

/**
 * 让 profile 的 webserver 端口跟随启动器实际使用的端口。
 *
 * web profile 的 cordis.patch.yml 里有一行 webserver 配置（remote-web-ui 的
 * lan-bind 块，带「do not edit」标记），它在 patch 层覆盖 `dsh web --port`。
 * 不同步的话：改 config\launcher.env 的 DSH_PORT 不生效，端口回退也会让 dsh
 * 撞回原端口（EADDRINUSE）而不是换到新端口。只改 webserver 那一行，别的不动。
 *
 * @returns 变更说明，或 null（无需变更 / 找不到该配置）
 */
export function syncWebserverPort(port) {
  try {
    const file = join(DIRS.data, 'profiles', 'web', 'cordis.patch.yml')
    if (!existsSync(file)) return null
    const lines = readFileSync(file, 'utf8').split('\n')
    const start = lines.findIndex(line => line.includes('@deepseek-ai/dsh-host-webserver'))
    if (start < 0) return null
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
      if (/^- /.test(lines[i])) { end = i; break }
    }
    for (let i = start; i < end; i++) {
      const match = /^(\s*port:\s*)(\d+)\s*$/.exec(lines[i])
      if (!match) continue
      if (Number(match[2]) === port) return null
      const previous = Number(match[2])
      lines[i] = `${match[1]}${port}`
      const temp = `${file}.port-sync-${process.pid}`
      writeFileSync(temp, lines.join('\n'))
      renameSync(temp, file)
      return `webserver 端口 ${previous} → ${port}`
    }
    return null
  } catch (error) {
    // 同步失败不该挡住启动：dsh 的 --port 仍会尝试生效，失败原因以日志为准
    return `端口同步失败（${error.message}）`
  }
}

/**
 * 从 dsh 的启动日志里定位「哪个插件该为这次启动失败负责」。
 *
 * 依据（2026-09-24 对历史 dsh.err.log 取证）的真实报错形态：
 *   · failed to import loader entry <slot> (<包名>): Cannot find package ...   ← 可以精确定位到包
 *   · failed to apply loader entry <slot> (<包名>): ...
 *   · Cannot find package '@deepseek-ai/cordis' imported from <插件目录>        ← 反查插件目录
 * 只认能明确指到一个插件包的情况；定位不到就返回 null，交给调用方决定（不瞎禁用）。
 *
 * @param logText 本次启动新增的日志文本
 * @param name profile 名
 * @returns { plugins: string[], reason: string } 或 null
 */
export function attributeFailure(logText, name = 'web') {
  if (!logText) return null
  const dir = join(DIRS.data, 'profiles', name)
  const found = new Map() // 包名 -> 原因

  // 形态一：loader 条目导入/应用失败，括号里直接带包名
  const entryRe = /failed to (?:import|apply) loader entry\s+(\S+)\s+\(([^)]+)\)/g
  for (const m of logText.matchAll(entryRe)) {
    const pkg = m[2].trim().replace(/^['"]|['"]$/g, '')
    if (pkg && !found.has(pkg)) found.set(pkg, `loader 条目 ${m[1]} 加载失败`)
  }

  // 形态二：从某个插件目录里 import 失败 → 把该目录反查回包名
  const importRe = /Cannot find (?:package|module) '[^']*' imported from ([^\s]+)/g
  for (const m of logText.matchAll(importRe)) {
    const from = m[1].replace(/\\/g, '/')
    const marker = '/node_modules/'
    const idx = from.lastIndexOf(marker)
    if (idx < 0) continue
    const rest = from.slice(idx + marker.length).split('/')
    const pkg = rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0]
    // 只关心 profile 里的插件；harness 内部包的缺失属于「本体坏了」，不是插件问题
    if (from.includes('/profiles/') && !pkg.startsWith('@deepseek-ai/') && !found.has(pkg)) {
      found.set(pkg, '自身依赖解析失败')
    }
  }

  // 形态三：profile patch 的 YAML 错误（不是插件的锅，单独报）
  if (/failed to parse overlay .*cordis\.patch\.yml/.test(logText)) {
    return { plugins: [], reason: 'profile 的 cordis.patch.yml 解析失败', patchBroken: true }
  }

  if (found.size === 0) return null
  return {
    plugins: [...found.keys()],
    reason: [...found].map(([p, r]) => `${p}（${r}）`).join('；'),
  }
}

/** 动态取 node:fs（避免与顶部静态 import 重名，也便于测试打桩）。 */
let fsBuiltin = null
async function loadFs() {
  if (!fsBuiltin) fsBuiltin = await import('node:fs')
  return fsBuiltin
}

/**
 * 启动前体检 + 自动修复（4.2）。返回体检结论，供 GUI 与日志使用。
 * 体检本身绝不应该挡住启动——出任何异常都降级为「跳过体检」。
 */
export function runPreflight(name = 'web', { auto = true } = {}) {
  try {
    const result = preflight(name, { auto })
    lastPreflight = result
    const fixed = result.actions.filter(a => a.ok && a.detail)
    if (fixed.length > 0) {
      for (const a of fixed) console.log(`[launcher] 体检修复 ${a.action}: ${a.detail}`)
      emitService({ service: 'dsh', type: 'state', detail: `preflight-repaired:${fixed.map(a => a.action).join(',')}` })
    }
    if (!result.ok) {
      const fatal = result.after.fatal.map(c => c.title).join('；')
      console.warn(`[launcher] 体检仍有致命项：${fatal}`)
    }
    return result
  } catch (error) {
    console.warn('[launcher] 体检异常，跳过:', error.message)
    return null
  }
}

// ---------- 4.2：启动失败自愈 ----------

/** 记录本次体检结论（供 GUI 读取；不落盘，重启后重查）。 */
let lastPreflight = null
export function lastPreflightResult() { return lastPreflight }

/** 自愈尝试的上限：一次启动最多禁用 N 轮插件，避免把插件全禁用掉。 */
const MAX_HEAL_ROUNDS = 3

/**
 * 从日志文本里读出「本次启动」新写入的部分（用于归因）。
 * @param fromOffset 启动前的文件偏移
 */
async function readNewLog(fromOffset) {
  const fs = await loadFs()
  try {
    const file = logPath('dsh.err.log')
    const size = fs.statSync(file).size
    if (size <= fromOffset) return ''
    const fd = fs.openSync(file, 'r')
    const len = Math.min(size - fromOffset, 512 * 1024)
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, fromOffset)
    fs.closeSync(fd)
    return buf.toString('utf8')
  } catch { return '' }
}
/**
 * 带自愈的 dsh 启动（4.2）。
 *
 * 流程：体检（自动装依赖/修配置/禁用已知坏插件）→ 启动 →
 *      若「启动后立即退出」或「等待就绪超时」→ 从本次日志归因到具体插件 →
 *      禁用该插件 → 重试（最多 MAX_HEAL_ROUNDS 轮）。
 *
 * 关键点：只有能明确归因到某个插件时才禁用；归因不到就如实抛错，
 * 不做「猜一个删掉」的破坏性动作。
 */
/** 需要额外信任的对外域名：配置 DSH_TRUSTED_HOSTS（逗号分隔）+ profile 里 remote-web-ui 的 publicBaseUrl 主机名。
 *  为什么需要：dsh web 的 Host/Origin 围栏只认回环地址，远程访问时插件（插件市场等）会 403。 */
function trustedHosts() {
  const out = new Set()
  for (const h of String(readConfig().DSH_TRUSTED_HOSTS ?? '').split(',')) {
    const v = h.trim()
    if (v) out.add(v)
  }
  try {
    const entry = readProfileEntry('remote-web-ui')
    const base = entry?.config?.publicBaseUrl
    if (typeof base === 'string' && base) out.add(new URL(base).hostname)
  } catch { /* 没配就跳过 */ }
  return [...out]
}

export async function startDshResilient(options = {}) {
  const attempts = []
  const pre = runPreflight('web', { auto: true })
  lastPreflight = pre
  if (pre) attempts.push({ step: 'preflight', ok: pre.ok, actions: pre.actions.map(a => a.action) })

  let lastError = null
  for (let round = 0; round <= MAX_HEAL_ROUNDS; round++) {
    try {
      const result = await startDsh(options)
      attempts.push({ step: `start#${round + 1}`, ok: true })
      return { ...result, healed: round > 0, attempts }
    } catch (error) {
      lastError = error
      attempts.push({ step: `start#${round + 1}`, ok: false, error: error.message })
      // 归因：只看本次启动新增的日志
      const text = await readNewLog(error.logStartOffset ?? 0)
      const attributed = attributeFailure(text) ?? attributeFailure(logTail('dsh.err.log', 200))

      if (attributed?.patchBroken) {
        // profile patch 坏了：交给体检修，再重试一次
        console.warn('[launcher] 启动失败归因：profile 补丁解析失败，尝试修复后重试')
        const fixed = preflight('web', { auto: true })
        attempts.push({ step: `repair-patch#${round + 1}`, ok: fixed.ok })
        if (round === MAX_HEAL_ROUNDS) break
        continue
      }
      if (!attributed || attributed.plugins.length === 0) {
        console.warn('[launcher] 启动失败但无法归因到具体插件，不再盲目重试')
        break
      }
      if (round === MAX_HEAL_ROUNDS) {
        console.warn(`[launcher] 已达自愈上限（${MAX_HEAL_ROUNDS} 轮），停止`)
        break
      }
      console.warn(`[launcher] 启动失败归因：${attributed.reason} → 禁用后重试`)
      const disabled = disablePlugins(attributed.plugins, 'web')
      attempts.push({ step: `disable#${round + 1}`, plugins: attributed.plugins, ok: disabled.ok, detail: disabled.detail })
      if (!disabled.ok) break
      emitService({ service: 'dsh', type: 'state', detail: `auto-disabled:${attributed.plugins.join(',')}` })
    }
  }
  const err = new Error(
    `Harness 启动失败（已自愈 ${MAX_HEAL_ROUNDS} 轮仍未成功）：${lastError?.message ?? '未知原因'}`,
  )
  err.attempts = attempts
  throw err
}

export async function startDsh({ openBrowser = true, allowPortFallback = true } = {}) {
  selfHeal('dsh')
  if (state.dsh?.running) throw new Error('Harness 已在运行。')
  const cfg = readConfig()
  const bin = join(DIRS.harness, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  if (!existsSync(bin)) throw new Error(`Harness 未安装（${bin}）。请先运行 setup.bat。`)
  syncSettings()
  let port = Number(cfg.DSH_PORT)
  const host = cfg.DSH_HOST
  if (await tcpPortBusy(host, port)) {
    if (allowPortFallback) {
      port = await freePortAfter(host, port)
    } else {
      throw new Error(`端口 ${port} 已被占用。`)
    }
  }
  const portSync = syncWebserverPort(port)
  if (portSync) console.log(`[launcher] ${portSync}`)
  const args = [bin, 'web', '--host', host, '--port', String(port)]
  // 2026-12-11：远程访问时 dsh 的 Host/Origin 围栏只认回环，插件（如插件市场）会报
  // 「这个请求来自不受信任的地址」。把对外域名声明成 trusted-host，远程打开也能用插件。
  for (const th of trustedHosts()) args.push('--trusted-host', th)
  if (!openBrowser || cfg.OPEN_BROWSER !== '1') args.push('--no-open')
  const env = {
    ...process.env,
    DSH_LAUNCHER_ROOT: ROOT,
    DSH_HOME: DIRS.data,
    DSH_AGENTS_HOME: join(DIRS.data, 'agents'),
    DSH_TELEMETRY_DISABLED: '1',
    LLM_API_KEY: cfg.LLM_API_KEY,
    NPM_CONFIG_CACHE: DIRS.npmCache,
    PNPM_HOME: join(ROOT, 'vendor', 'pnpm-home'),
    COREPACK_HOME: join(ROOT, 'vendor', 'corepack-home'),
    // 5.4.67：鲸鱼娘围栏所需——dsh 0.3 的 connection 服务无 requestRejection，dsh-whale-widget
    //   自带校验只认回环 + DSHW_TRUSTED_HOSTS 声明的 Host；不透传则远程页直连 /dsh-whale/* 全 403。
    DSHW_TRUSTED_HOSTS: cfg.DSHW_TRUSTED_HOSTS || '',
    // 5.4.68：鲸鱼娘写栅栏（v761 S1：POST/PUT/PATCH/DELETE 只认回环 + DSHW_ADMIN_HOSTS 列表）——
    //   不透传则远程页（手机）保存设置 403。
    DSHW_ADMIN_HOSTS: cfg.DSHW_ADMIN_HOSTS || '',
    PATH: `${DIRS.runtimeNode};${process.env.PATH ?? ''}`,
  }
  // 记录启动前的日志偏移：token 只从本次启动写入的日志中解析；失败归因也只看这一段
  let logStartOffset = 0
  let errLogOffset = 0
  try {
    const { statSync } = await import('node:fs')
    logStartOffset = statSync(logPath('dsh.out.log')).size
  } catch { /* 日志尚不存在 */ }
  try {
    const { statSync } = await import('node:fs')
    errLogOffset = statSync(logPath('dsh.err.log')).size
  } catch { /* 日志尚不存在 */ }
  const proc = spawn(nodeExe(), args, {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  proc.stdout.pipe(openLog('dsh.out.log'))
  proc.stderr.pipe(openLog('dsh.err.log'))
  proc.on('exit', () => {
    state.dsh = null
    clearPidIf('dsh', proc.pid)
  })
  state.dsh = { running: true, proc, port }
  writePid('dsh', proc.pid)
  // 把偏移挂到抛出的错误上，供 startDshResilient 做「只看本次日志」的失败归因
  const fail = message => {
    const e = new Error(message)
    e.logStartOffset = errLogOffset
    return e
  }
  try {
    await waitDshReady(host, port, 90, proc)
  } catch (error) {
    await stopDsh()
    throw fail(error.message)
  }
  const url = await resolveTokenUrl(`http://${host}:${port}/`, logStartOffset)
  // dsh 可能「先监听、随后崩溃退出」（exit 事件已把 state.dsh 置空）：
  // 此时要报出真实原因，而不是让 state.dsh.url 赋值抛出 TypeError。
  if (!state.dsh) {
    throw fail(`Harness 启动后立即退出（端口 ${port} 已释放）。日志尾部：` + logTail('dsh.err.log', 15))
  }
  state.dsh.url = url
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(DIRS.logs, 'dsh.url'), url, 'ascii')
  return dshStatus()
}

export async function stopDsh() {
  selfHeal('dsh')
  const cfg = readConfig()
  const pid = readPid('dsh')
  if (pid) await killProcessTree(pid)
  // 清掉绕过启动器启动、pid 文件失效但仍占着端口的孤儿进程
  await killPortHolders(Number(cfg.DSH_PORT), pid).catch(() => 0)
  state.dsh = null
  clearPidIf('dsh', pid)
}

// ---------- V3：重启编排 ----------
// 停止（pid 文件 + 端口占用者查杀）→ 等待端口释放 → 启动 → 就绪。
// 全程由启动器进程独立完成；调用方（GUI、或 dsh 会话内的 agent 自己）
// 收到 202 后即可返回，自己的进程树被杀掉也不影响流程完成。

const RESTART_PHASES = ['stopping', 'killing-port-holder', 'waiting-port', 'starting', 'loading']

function setPhase(name, phase, detail) {
  const prev = restarting[name] ?? {}
  restarting[name] = { phase, detail: detail ?? '', startedAt: prev.startedAt ?? Date.now() }
  emitService({ service: name, type: 'restart', phase, detail: restarting[name].detail })
}

function clearPhaseLater(name, ms) {
  const snap = restarting[name]
  // 引用比对：若期间又开始了新一轮重启，旧定时器不清掉新状态
  setTimeout(() => { if (restarting[name] === snap) restarting[name] = null }, ms)
}

export function restartStates() {
  return { llm: restarting.llm, dsh: restarting.dsh }
}

export function restartInProgress(name) {
  return RESTART_PHASES.includes(restarting[name]?.phase)
}

async function restartService(name, { port, killFirst, start }) {
  setPhase(name, 'stopping', `正在停止……`)
  const pid = readPid(name)
  if (pid) await killFirst(pid)
  else emitService({ service: name, type: 'restart', phase: 'stopping', detail: '无 pid 文件，跳过' })
  if (await tcpPortBusy('127.0.0.1', port)) {
    setPhase(name, 'killing-port-holder', `查杀端口 ${port} 上的孤儿进程……`)
    const n = await killPortHolders(port, pid)
    emitService({ service: name, type: 'restart', phase: 'killing-port-holder', detail: `已查杀 ${n} 个占用进程` })
  }
  setPhase(name, 'waiting-port', `等待端口 ${port} 释放……`)
  if (!(await waitPortFree(port, 20000))) {
    throw new Error(`重启后端口 ${port} 仍被占用（taskkill 可能失败），请检查任务管理器。`)
  }
  setPhase(name, name === 'llm' ? 'loading' : 'starting', name === 'llm' ? '正在加载模型（可能需要一两分钟）……' : '正在启动……')
  const result = await start()
  setPhase(name, 'ready', name === 'dsh' ? (result.url ?? '') : '模型已加载')
  clearPhaseLater(name, name === 'dsh' ? 15000 : 30000)
  return result
}

export async function restartDsh({ openBrowser } = {}) {
  const cfg = readConfig()
  if (restartInProgress('dsh')) throw Object.assign(new Error('Harness 正在重启中，请稍候。'), { status: 409 })
  try {
    return await restartService('dsh', {
      port: Number(cfg.DSH_PORT),
      killFirst: pid => killProcessTree(pid),
      // 4.2：重启也必须走「体检 + 自愈」路径。此前这里调的是裸 startDsh，
      // 于是「从对话里重启 dsh」完全跳过了启动前体检与失败自愈——
      // 插件/patch 一旦有问题，重启必然失败（2026-09-24 实际发生：
      // cordis.patch.yml 重复键让重启卡到 90s 超时）。
      //
      // 4.5.3：**重启默认不再打开浏览器**。原来这里默认跟随 OPEN_BROWSER=1，
      // 于是每重启一次就新开一个 DSH 标签页，旧标签页不会自己关——多个页面同时
      // 轮询/抢字幕（鲸鱼助手实测堆过 10 个实例）。要新开请显式传 openBrowser: true。
      start: () => startDshResilient({
        openBrowser: openBrowser === true,
        allowPortFallback: false,
      }),
    })
  } catch (error) {
    setPhase('dsh', 'error', error.message)
    clearPhaseLater('dsh', 120000)
    throw error
  }
}

export async function restartLlm() {
  const cfg = readConfig()
  if (restartInProgress('llm')) throw Object.assign(new Error('本地大模型正在重启中，请稍候。'), { status: 409 })
  try {
    return await restartService('llm', {
      port: Number(cfg.LLM_PORT),
      killFirst: pid => killLlmTree(pid),
      start: () => startLlm(),
    })
  } catch (error) {
    setPhase('llm', 'error', error.message)
    clearPhaseLater('llm', 120000)
    throw error
  }
}

export async function startAll() {
  const results = {}
  // 2026-12-11（用户拍板）：dsh 先起——启动器就是围绕 dsh 做的，dsh 不依赖本地模型，云端立刻可用；
  // 本地模型随后加载，加载期间也能用云端对话。
  results.dsh = await startDshResilient().catch(error => ({ error: error.message }))
  results.llm = await startLlm().catch(error => ({ error: error.message }))
  return results
}

export async function stopAll() {
  await stopDsh()
  await stopLlm()
}

/** D（4.5）：Auto 兜底看门狗。
 *  每 10 秒检查：如果 Auto 模式（local + cloud）且 the local model's health endpoint is down
 *  for >30s, 自动 switch the session to cloud so unattended tasks don't stall.
 *  Only fires when the session is actually on a local-llama model (checked via the
 *  profile's agent-default-model entry).
 */
let watchdogTimer = null
let lastLocalDownAt = null

export function startWatchdog() {
  if (watchdogTimer) return
  watchdogTimer = setInterval(async () => {
    try {
      const cfg = readConfig()
      if (!isRouterMode() && !readPid('llm')) return  // not running
      const cfg2 = readConfig()
      const llmUrl = `${llmBaseUrl()}/health`
      let up = false
      try {
        const r = await fetch(llmUrl, { signal: AbortSignal.timeout(3000) })
        up = r.ok
      } catch { up = false }
      if (up) { lastLocalDownAt = null; return }
      // Local is down
      if (!lastLocalDownAt) lastLocalDownAt = Date.now()
      if (Date.now() - lastLocalDownAt < 30000) return  // wait 30s before switching
      // Check if the session is on a local-llama model
      const entry = readProfileEntry('agent-default-model')
      if (!entry?.config?.provider || entry.config.provider !== 'local-llama') return
      // Switch to cloud
      const patchFile = join(DIRS.data, 'profiles', 'web', 'cordis.patch.yml')
      if (existsSync(patchFile)) {
        const content = readFileSync(patchFile, 'utf8')
        const newContent = content.replace(
          /(- id: agent-default-model[\s\S]*?provider: local-llama[\s\S]*?model: [^\n]+)/,
          (m, p1) => p1.replace('local-llama', 'deepseek').replace(/model: [^\n]+/, 'model: deepseek-flash')
        )
        if (newContent !== content) {
          writeFileSync(patchFile, newContent, 'utf8')
          console.error('[watchdog] local model down >30s, switched session to cloud (deepseek-flash)')
        }
      }
      lastLocalDownAt = null  // reset to avoid re-firing every tick
    } catch { /* ignore */ }
  }, 10000)
  watchdogTimer.unref()  // don't keep the process alive
}

export function stopWatchdog() {
  if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null }
  lastLocalDownAt = null
}
