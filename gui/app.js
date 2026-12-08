/* DSH 启动器 V5 前端应用（无构建、零依赖） */
/* V5：移除模型广场（搜索/浏览 HuggingFace）；下载任务独立常显；UI 视觉翻新 */
'use strict'

const token = new URLSearchParams(location.search).get('token') ?? ''
const $ = sel => document.querySelector(sel)
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
// 模型显示名：去掉 .gguf，和 dsh 下拉框里的模型 id 保持一致（4.5.10）
const ggufBase = n => String(n ?? '').replace(/\.gguf$/i, '')

let status = null
let activeModel = null      // 当前激活模型文件（status.models 中 active=true 的项；主页/维护页共用）
let activeLogTab = 'llm'
let logSource = null
let updateBusy = false
const downloadBars = new Map() // fileName -> {outer, inner, label}
const downloadSpeed = new Map() // fileName -> {lastBytes, lastTs, speed}
let componentVersions = {}     // key(harness|llama|node) -> {current, options, notes}
let launcherVersionsData = null // { current, installed, github, githubError }
let launcherInfoCache = null   // GET /api/launcher/info 的缓存（用于更新提示横幅）

// 5.0：模型广场（hub 搜索/浏览/下载面板）已整体移除；下载任务区独立常显。

// ---------- 主题 ----------
function applyTheme(theme) {
  let actual = theme
  if (theme === 'system') actual = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  document.documentElement.setAttribute('data-theme', actual)
  try { localStorage.setItem('dsh-theme', theme) } catch { /* 忽略 */ }
}
function bindTheme() {
  const sel = $('#theme-select')
  if (!sel) return
  const sync = () => { applyTheme(sel.value); if (sel.value === 'system') applyTheme('system') }
  sel.addEventListener('change', async () => {
    applyTheme(sel.value)
    const msg = $('#theme-msg')
    try {
      await api('PUT', '/api/config', { THEME: sel.value })
      msg.textContent = '已保存 ✓'; msg.className = 'msg ok'
    } catch (e) { msg.textContent = `保存失败：${e.message}`; msg.className = 'msg err' }
  })
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (sel.value === 'system') applyTheme('system')
  })
  return sel
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let data = null
  try { data = await res.json() } catch { /* 非 JSON */ }
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`)
  return data
}

function fmtBytes(n) {
  if (n === null || n === undefined) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++ }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${units[i]}`
}
const fmtDownloads = n => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n ?? 0)
const quantOf = name => (name.match(/(?:Q[2-8](?:_[A-Z0-9]+)?|IQ\d_[A-Z0-9]+|F16|BF16)/i) ?? [])[0] ?? ''

function notice(text, isError = false) {
  const box = $('#home-notice')
  box.textContent = text
  box.classList.remove('hidden', 'error')
  if (isError) box.classList.add('error')
  if (text) box.classList.remove('hidden')
  // 5.0：提示自动收起（成功类 6s、错误 12s），不再永久挂在页顶
  clearTimeout(notice._timer)
  notice._timer = setTimeout(hideNotice, isError ? 12000 : 6000)
}

/** 收起顶部提示横幅（4.2：重启等长流程结束后必须能收掉，否则像卡住）。 */
function hideNotice() {
  const box = $('#home-notice')
  if (!box) return
  box.textContent = ''
  box.classList.add('hidden')
  box.classList.remove('error')
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function setBadge(el, on, text) {
  el.textContent = text
  el.classList.toggle('on', Boolean(on))
  el.classList.toggle('off', !on)
}

// ---------- V3：重启进度 ----------
const RESTART_INPROGRESS = ['stopping', 'killing-port-holder', 'waiting-port', 'starting', 'loading']
const RESTART_LABELS = {
  stopping: '正在停止……',
  'killing-port-holder': '查杀孤儿进程……',
  'waiting-port': '等待端口释放……',
  starting: '正在启动……',
  loading: '正在加载模型……',
  ready: '✓ 已就绪',
  error: '✗ 重启失败',
}

function renderRestartProgress(svc, info, progressEl, btnRestart, btnStart, btnStop) {
  const phase = info?.phase
  const label = phase ? RESTART_LABELS[phase] ?? '' : ''
  if (phase && label) {
    progressEl.textContent = (info.detail && phase !== 'ready') ? `${label} ${info.detail}` : label
    progressEl.classList.remove('hidden')
    progressEl.classList.toggle('error', phase === 'error')
  } else {
    progressEl.classList.add('hidden')
    progressEl.classList.remove('error')
  }
  const busy = phase ? RESTART_INPROGRESS.includes(phase) : false
  for (const b of [btnRestart, btnStart, btnStop]) b.disabled = busy
}

// ---------- 状态轮询 ----------
async function refreshStatus() {
  try {
    status = await api('GET', '/api/status')
  } catch {
    $('#mini-status').textContent = '后端不可用'
    return
  }
  activeModel = (status.models ?? []).find(m => m.active) ?? null
  try {
    renderHome()
    renderMaintain()
    renderResBars()
    renderResMonBanner()
    if (!status.services.llm.running && !status.services.dsh.running) {
      $('#mini-status').textContent = '服务未运行'
    } else {
      const parts = []
      if (status.services.llm.running) parts.push(status.services.llm.health ? '模型 ✓' : '模型加载中')
      if (status.services.dsh.running) parts.push('Harness ✓')
      $('#mini-status').textContent = parts.join(' · ') || '—'
    }
  } catch (error) {
    // 渲染异常也要看得见，别误报成「后端不可用」
    $('#mini-status').textContent = `渲染出错：${error.message}`
  }
}

// ---------- 主页 ----------
/** 5.1.4：显存/内存告警横幅（用户要求「不能任由显存内存爆满，至少要警告」）。
 *  数据来自 /api/status 的 resmon（后端每 10s 采样），这里只做展示。 */
function renderResMonBanner() {
  const el = $('#resmon-banner')
  if (!el) return
  const r = status?.resmon
  if (!r || r.level === 'ok' || !r.message) {
    el.classList.add('hidden')
    el.innerHTML = ''
    return
  }
  const v = r.vram ?? {}
  const ram = r.ram ?? {}
  const detail = []
  if (v.available && v.usedMiB != null) detail.push(`显存 ${(v.usedMiB / 1024).toFixed(1)}/${(v.totalMiB / 1024).toFixed(1)}GB`)
  if (ram.availableMiB != null) detail.push(`可用内存 ${(ram.availableMiB / 1024).toFixed(1)}GB`)
  el.className = `resmon-banner ${r.level}`
  el.innerHTML = `<b>${r.level === 'critical' ? '⚠ 资源已满' : '⚠ 资源紧张'}</b>
    <span>${esc(r.message)}</span>
    <span class="resmon-tip">${esc(detail.join(' · '))}${r.level === 'critical' ? ' · 建议：停掉本地模型或关掉吃显存/内存的程序' : ''}</span>`
}

function renderHome() {
  if (!status) return
  const { llm, dsh } = status.services
  // 4.5.10：router 模式下 llm.model 只是启动别名，实际加载哪个模型要看 llama-server 的逐模型状态
  const loadedRouter = (status.routerModels ?? []).filter(r => r.status === 'loaded').map(r => r.id)
  setBadge($('#badge-llm'), llm.running, llm.running ? '运行中' : '未运行')
  $('#llm-model').textContent = loadedRouter.length
    ? loadedRouter.join(' + ')
    : (status.routerModels ? (llm.running ? '未加载' : '未启动') : llm.model)
  $('#llm-endpoint').textContent = llm.endpoint
  $('#llm-health').textContent = llm.running ? (llm.health ? '模型已加载 ✓' : '加载中/不可用') : '—'
  setBadge($('#badge-dsh'), dsh.running, dsh.running ? '运行中' : '未运行')
  $('#dsh-url').textContent = dsh.url ?? '—'
  $('#dsh-health').textContent = dsh.running ? '服务监听中' : '—'
  const rr = status.restarting ?? {}
  renderRestartProgress('llm', rr.llm, $('#llm-restart-progress'), $('#btn-llm-restart'), $('#btn-llm-start'), $('#btn-llm-stop'))
  renderRestartProgress('dsh', rr.dsh, $('#dsh-restart-progress'), $('#btn-dsh-restart'), $('#btn-dsh-start'), $('#btn-dsh-stop'))
  const gpu = status.gpu
  if (gpu?.available) {
    $('#gpu-name').textContent = gpu.name
    $('#gpu-driver').textContent = gpu.driver
    const used = gpu.totalMiB - gpu.freeMiB
    $('#gpu-bar').style.width = `${Math.min(100, used / gpu.totalMiB * 100)}%`
    $('#gpu-free').textContent = `${(gpu.freeMiB / 1024).toFixed(1)}GB`
    $('#gpu-used').textContent = `${(used / 1024).toFixed(1)}GB`
    $('#gpu-total').textContent = `${(gpu.totalMiB / 1024).toFixed(1)}GB`
  } else {
    $('#gpu-name').textContent = '未检测到 NVIDIA 显卡'
    $('#gpu-driver').textContent = '—'
  }
  const v = status.versions
  $('#ver-launcher').textContent = v.launcher ?? '—'
  $('#ver-dsh').textContent = v.harness.current
  $('#ver-llama').textContent = v.llama.current
  $('#ver-node').textContent = v.node.current
  if (status.config?.THEME) {
    const sel = $('#theme-select')
    if (sel && sel.value !== status.config.THEME) { sel.value = status.config.THEME; applyTheme(sel.value) }
  }
  if (status.disk) {
    $('#disk-free').textContent = fmtBytes(status.disk.free)
    $('#disk-total').textContent = fmtBytes(status.disk.total)
  }
  $('#btn-start-all').disabled = false
  // 启动器地址（当前页面地址，含访问令牌）
  const lurl = $('#launcher-url')
  if (lurl) lurl.textContent = location.origin + location.pathname
  // 本地模型快捷卡片
  const quickModel = $('#quick-model')
  const quickCount = $('#quick-model-count')
  const installedCount = (status.models ?? []).length
  if (quickModel) {
    quickModel.textContent = loadedRouter.length
      ? loadedRouter.join(' + ')
      : activeModel ? ggufBase(activeModel.name) : (installedCount ? '未加载' : '未安装')
  }
  if (quickCount) quickCount.textContent = `${installedCount} 个`
  // 首启引导：没有模型文件、或服务全停时才提示（原来按 activeModel 判断，router 模式下恒为 null → 有模型也在催下载）
  const onboard = $('#home-onboard')
  const servicesOff = !status.services.llm.running && !status.services.dsh.running
  if (installedCount === 0 || servicesOff) {
    const steps = []
    if (installedCount === 0) steps.push('① 到「模型」页导入本地模型')
    if (servicesOff) steps.push('② 点击下方「一键启动」')
    onboard.querySelector('.onboard-steps').textContent = steps.join('　')
    onboard.classList.remove('hidden')
  } else {
    onboard.classList.add('hidden')
  }
}

function goPage(name) {
  document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.page === name))
  document.querySelectorAll('.page').forEach(p => p.classList.toggle('active', p.id === `page-${name}`))
  if (name === 'models') {
    loadDownloadBars()   // 进模型页就恢复进行中的下载条
    renderResBars()
    loadBenchData()      // 引擎/模型下拉在这里面统一渲染
    loadInstalled()      // 刷新模型列表 → 下拉
    bindBenchEvents()
  }
  if (name === 'settings') loadSettings()
}

async function startAll() {
  $('#btn-start-all').disabled = true
  $('#btn-start-all').textContent = '启动中……'
  notice('正在启动本地大模型与 Harness，模型加载可能需要一两分钟……')
  try {
    const r = await api('POST', '/api/start-all')
    const errors = []
    if (r.llm?.error) errors.push(`大模型：${r.llm.error}`)
    if (r.dsh?.error) errors.push(`Harness：${r.dsh.error}`)
    if (errors.length) notice(errors.join('；'), true)
    else notice('全部服务已启动 ✓')
  } catch (error) {
    notice(`启动失败：${error.message}`, true)
  }
  $('#btn-start-all').textContent = '▶ 一键启动'
  await refreshStatus()
}

async function stopAll() {
  notice('正在停止全部服务……')
  try {
    await api('POST', '/api/stop-all')
    notice('已停止全部服务')
  } catch (error) {
    notice(`停止失败：${error.message}`, true)
  }
  await refreshStatus()
}

// V3：重启 —— API 立即 202 返回，进度由 SSE 即时推送 + 状态轮询兜底
//
// 4.2 修：此前这里 notice('正在重启…') 之后**从来没有人清掉它**，
// 于是横幅会一直挂在页面上，看起来像「卡在正在重启、起不来」——
// 尤其重启 dsh 时浏览器会话断开重连，重连后横幅还在，用户会以为没起来。
// 现在改为「等到服务确实回来（或明确失败）再把横幅收掉」。
async function restartService(svc) {
  const label = svc === 'dsh' ? 'Harness' : '本地大模型'
  notice(`正在重启${label}……浏览器会话会短暂断开后自动重连`)
  try {
    await api('POST', `/api/services/${svc}/restart`)
  } catch (error) {
    notice(`重启失败：${error.message}`, true)
    await refreshStatus()
    return
  }
  // 轮询等结果：上游用 202 立即返回，真正完成与否要看服务状态与重启阶段。
  const deadline = Date.now() + 180000
  let ok = false
  let lastErr = ''
  while (Date.now() < deadline) {
    await sleep(2000)
    let st = null
    try {
      st = await api('GET', '/api/status')
      status = st
    } catch {
      // 重启 dsh 时本页连的就是 dsh，断开属正常，继续等
      continue
    }
    const phase = st?.restarting?.[svc]
    const running = st?.services?.[svc]?.running === true
    if (phase?.phase === 'error') { lastErr = phase.detail ?? ''; break }
    if (running && phase?.phase !== 'error') { ok = true; break }
  }
  await refreshStatus()
  if (ok) notice(`${label}已重启完成`)
  else if (lastErr) notice(`重启失败：${lastErr}`, true)
  else notice(`${label}重启超时，请查看日志`, true)
  // 成功提示 6 秒后自动收起，避免长期占位
  if (ok) setTimeout(() => { if ($('#home-notice')?.textContent === `${label}已重启完成`) hideNotice() }, 6000)
}

// ---------- 模型页 ----------
// 4.4：router 模式（LLM_ROUTER=1）下，models 目录里的模型可以「热加载/卸载」，
// 不用重启 llama-server。这里把每个模型当前的 loaded/loading/unloaded 状态列出来，
// 点击「加载」/「卸载」即代理到 llama-server 的 /models/load|unload（异步，需轮询）。
async function loadRouterBox() {
  // 5.1.1：router 状态条与模型卡片都已按用户要求移除（加载状态看首页/占用条注释即可）
  return
}

async function loadInstalled() {
  // 5.1.1：模型卡片网格已按用户要求去掉——模型统一在顶部「模型」下拉里选，
  // 这里只负责把模型列表喂给下拉、刷新参数区与测试结果。
  try {
    const models = await api('GET', '/api/models')
    if (status) status.models = models
    renderModelSelect()
  } catch (error) {
    console.error('模型列表加载失败', error)
  }
}

function renderPresets() {
  // 【2026-10-19 已停用】这里原来硬编码 huihui-ai/Huihui-Qwen3.8-27B-abliterated 的三个量化
  // 当"快捷下载"，既和模型广场的热门推荐重复（同一个仓库），指向的也不是用户现在实际在用的模型。
  // 保留空函数只为兼容可能的调用点，实际不再渲染任何东西。
  return
}

// ---------- 5.1.0 资源占用条（显存/内存，模型页顶部） ----------
function renderResBars() {
  const gpu = status?.gpu
  const mem = status?.memory
  const loadedRouter = (status?.routerModels ?? []).filter(r => r.status === 'loaded').map(r => r.id)
  const gpuEl = $('#res-gpu-bar')
  if (gpuEl) {
    if (gpu?.available) {
      const used = gpu.totalMiB - gpu.freeMiB
      gpuEl.style.width = `${Math.min(100, used / gpu.totalMiB * 100)}%`
      $('#res-gpu-name').textContent = `显存 · ${gpu.name}`
      $('#res-gpu-note').textContent = loadedRouter.length ? `${loadedRouter.join(' + ')} 已加载` : ''
      $('#res-gpu-used').textContent = `${(used / 1024).toFixed(1)} GB`
      $('#res-gpu-free').textContent = `${(gpu.freeMiB / 1024).toFixed(1)} GB`
      $('#res-gpu-total').textContent = `${(gpu.totalMiB / 1024).toFixed(1)} GB`
    } else {
      gpuEl.style.width = '0%'
      $('#res-gpu-name').textContent = '显存'
      $('#res-gpu-note').textContent = '未检测到 NVIDIA 显卡'
    }
  }
  const memEl = $('#res-mem-bar')
  if (memEl) {
    if (mem?.totalMiB) {
      const used = mem.totalMiB - (mem.availableMiB ?? 0)
      memEl.style.width = `${Math.min(100, used / mem.totalMiB * 100)}%`
      $('#res-mem-used').textContent = `${(used / 1024).toFixed(1)} GB`
      $('#res-mem-avail').textContent = mem.availableMiB != null ? `${(mem.availableMiB / 1024).toFixed(1)} GB` : '—'
      $('#res-mem-total').textContent = `${(mem.totalMiB / 1024).toFixed(1)} GB`
    }
  }
}

// ---------- 5.1.1 模型下拉（卡片已去掉，选模型只看这里） ----------
let paramsModel = null   // 当前选中模型的 gguf 文件名

function renderModelSelect() {
  const sel = $('#bench-model')
  if (!sel) return
  // 5.1.8：下拉的模型集 = models\ 的 GGUF **并上** Strata 已装的模型（supportMatrix 里
  // 名字带 `strata:` 前缀的那些）—— Strata 的模型在它自己的数据目录，不在 models\ 里，
  // 不并进来就会出现「选 Strata 引擎 → 无模型可选」。
  const models = status?.models ?? []
  const strataNames = benchSupport.filter(x => x.name.startsWith('strata:')).map(x => x.name)
  const all = [...models.map(m => m.name), ...strataNames]
  const prev = paramsModel ?? sel.value
  sel.innerHTML = all.length
    ? all.map(name => {
        // 【5.1.1 修】tested 接口的 model 带 .gguf 后缀，统一去后缀比对
        const id = name.replace(/\.gguf$/i, '')
        const t = benchTestedCache.find(x => (x.model ?? '').replace(/\.gguf$/i, '') === id)
        const tag = t?.bestDecodeTps ? `已测 ${t.bestDecodeTps} t/s` : '未测试'
        // 5.1.4：有匹配草稿头就标出来，方便知道哪些模型能开 MTP
        const sup = benchSupport.find(x => x.name === name)
        const mtpTag = sup?.mtp ? ' · MTP 可用' : ''
        const label = name.startsWith('strata:') ? `Strata · ${name.slice('strata:'.length)}` : ggufBase(name)
        return `<option value="${esc(name)}">${esc(label)} · ${tag}${mtpTag}</option>`
      }).join('')
    : '<option value="">（models 目录为空，请先导入 GGUF）</option>'
  // 保持上次选择；否则默认第一个
  if (prev && [...sel.options].some(o => o.value === prev)) sel.value = prev
  paramsModel = sel.value || null
  syncModelSelection()
}

/** 顶部模型下拉变化 → 参数区 + 测试结果 + bench 支持矩阵联动 */
function syncModelSelection() {
  const name = $('#bench-model')?.value ?? null
  paramsModel = name
  renderModelParams()
  renderBenchResults()   // 结果区下拉默认跟随顶部选中模型
  const target = $('#bench-target-note')
  if (target) {
    const eng = benchEngines.find(e => e.id === ($('#bench-engine')?.value ?? 'llamacpp'))
    const shown = name?.startsWith('strata:') ? name.slice('strata:'.length) : ggufBase(name)
    target.textContent = name && eng ? `按 ${eng.label} + ${shown} 执行` : '按上方选定的引擎 + 模型执行'
  }
}

function renderModelParams() {
  const box = $('#model-params')
  if (!box) return
  const models = status?.models ?? []
  // 5.1.8：下拉里可能有 `strata:<id>` 这种不在 models\ 的条目 → 造一个同形状的对象，
  // 否则 find 落空会回落到 models[0]，参数区显示成别的模型。
  let m = models.find(x => x.name === paramsModel)
  if (!m && paramsModel?.startsWith('strata:')) {
    m = { name: paramsModel, size: 0, active: false, ctx: null, ctxSource: null, bench: null }
  }
  m = m ?? models[0]
  if (!m) { box.classList.add('hidden'); return }
  box.classList.remove('hidden')
  const base = paramsModel?.startsWith('strata:')
    ? `Strata · ${paramsModel.slice('strata:'.length)}`
    : ggufBase(m.name)
  $('#mp-title').textContent = `${base} 参数`
  // ctx 下拉（5.1.6）：常用档位按 K 显示 + 实测档位 + 自定义手填
  const id = m.name.replace(/\.gguf$/i, '')
  // 【5.1.1 修】历史 JSON 的 model 带 .gguf 后缀，统一去后缀比对
  const hist = benchHistoryCache.find(h => (h.model ?? '').replace(/\.gguf$/i, '') === id)
  // 常用档位（token 数 → 显示成 K）
  const COMMON_CTX = [32768, 65536, 131072, 196608, 262144, 327680, 393216, 524288]
  const ctxOptions = []
  const seen = new Set()
  const kLabel = (v) => `${Math.round(v / 1024)}K`
  for (const v of COMMON_CTX) {
    seen.add(v)
    ctxOptions.push({ ctx: v, decodeTps: null, vramPct: null, best: false, common: true })
  }
  // 实测档位（最近一次测试的所有组合）——和常用档位重复的就把实测数据合并进去
  if (hist) {
    for (const c of hist.combos) {
      const v = Number(c.params?.ctx) || 0
      if (v <= 0) continue
      const tps = c.decodeTpsAvg
      const best = c.label === hist.recommend?.label
      const exist = ctxOptions.find(o => o.ctx === v)
      if (exist) {
        exist.decodeTps = tps
        exist.vramPct = c.vramPct
        exist.best = exist.best || best
      } else if (!seen.has(v)) {
        seen.add(v)
        ctxOptions.push({ ctx: v, decodeTps: tps, vramPct: c.vramPct, best })
      }
    }
  }
  ctxOptions.sort((a, b) => b.ctx - a.ctx)
  const ctxSel = $('#mp-ctx')
  ctxSel.innerHTML = [
    '<option value="">自动（按显存公式，不设上限）</option>',
    ...ctxOptions.map(o => {
      const tag = o.decodeTps ? ` · 实测 ${o.decodeTps} t/s${o.vramPct ? ` · 显存 ${(o.vramPct * 100).toFixed(0)}%` : ''}` : ''
      return `<option value="${o.ctx}">${kLabel(o.ctx)}${tag}${o.best ? '（推荐）' : ''}</option>`
    }),
    '<option value="custom">自定义…</option>',
  ].join('')
  // 当前配置值回填（LLM_CTX_CAP 就是上下文硬顶）
  const cfg = status?.config ?? {}
  const curCtx = String(cfg.LLM_CTX_CAP ?? '').trim()
  const ctxCustom = $('#mp-ctx-custom')
  const inList = curCtx && [...ctxSel.options].some(o => o.value === curCtx)
  if (!curCtx) ctxSel.value = ''
  else if (inList) ctxSel.value = curCtx
  else { ctxSel.value = 'custom'; if (ctxCustom) ctxCustom.value = curCtx }
  if (ctxCustom) ctxCustom.style.display = ctxSel.value === 'custom' ? '' : 'none'
  // 「实测」小胶囊：当前选中档位是实测的就显示
  const pill = $('#mp-ctx-pill')
  const selOpt = ctxOptions.find(o => String(o.ctx) === ctxSel.value)
  if (pill) {
    if (selOpt?.decodeTps) {
      pill.textContent = `实测 ${selOpt.ctx.toLocaleString()} · ${selOpt.decodeTps} t/s`
      pill.style.display = ''
    } else pill.style.display = 'none'
  }
  $('#mp-ctx-hint').textContent = hist
    ? '常用档位 + 该模型实测档位；选「自定义…」可手填任意 token 数'
    : '常用档位（K 为单位）；选「自定义…」可手填任意 token 数'
  $('#mp-kv').value = String(cfg.LLM_KV_QUANT ?? '')
  $('#mp-moe').value = String(cfg.LLM_CPU_MOE ?? '')
  // 5.1.9：推理引擎下拉 + Strata 模型下拉（选 Strata 才显示模型列表）
  const engSel = $('#mp-engine')
  if (engSel) {
    const cur = String(cfg.LLM_ENGINE ?? '').trim().toLowerCase() === 'strata' ? 'strata' : ''
    engSel.value = cur
    const strata = status?.engine ?? {}
    const ms = $('#mp-strata-model')
    if (ms) {
      const list = strata.strataModels ?? []
      ms.innerHTML = list.length
        ? list.map(m => `<option value="${esc(m.id)}"${m.id === String(cfg.STRATA_MODEL ?? '') ? ' selected' : ''}>${esc(m.id)}</option>`).join('')
        : '<option value="">（Strata 未装模型）</option>'
      ms.style.display = cur === 'strata' ? '' : 'none'
    }
    if (cur === 'strata' && strata.strataInstalled === false) {
      engSel.value = ''
    }
  }
  // 5.1.4：MTP 开关（配置缺省视为开）
  const mtpSel = $('#mp-mtp')
  if (mtpSel) mtpSel.value = String(cfg.LLM_MTP ?? '1').trim() === '0' ? '0' : '1'
  // 额外参数：常用下拉 + 自定义
  const extra = String(cfg.LLM_EXTRA_ARGS ?? '').trim()
  const presetSel = $('#mp-extra-preset')
  const customInput = $('#mp-extra')
  const known = [...presetSel.options].map(o => o.value)
  if (extra && !known.includes(extra)) {
    presetSel.value = 'custom'; customInput.style.display = ''; customInput.value = extra
  } else {
    presetSel.value = extra || ''; customInput.style.display = extra ? '' : 'none'; customInput.value = extra
  }
  $('#mp-msg').textContent = ''
}

/** 读额外参数：下拉选常用项直接用它；选「自定义…」用输入框 */
function readExtraArgs() {
  const preset = $('#mp-extra-preset')?.value ?? ''
  if (preset === 'custom') return ($('#mp-extra')?.value ?? '').trim()
  return preset
}

async function applyModelParams() {
  // 5.1.6：下拉选「自定义…」才用输入框；选「自动」= 清空上限；其余用档位值
  const selVal = $('#mp-ctx')?.value ?? ''
  let ctx = 0
  if (selVal === 'custom') ctx = Number($('#mp-ctx-custom')?.value) || 0
  else if (selVal) ctx = Number(selVal) || 0
  const body = {
    LLM_CTX_CAP: ctx > 0 ? String(ctx) : '',
    LLM_KV_QUANT: $('#mp-kv').value,
    LLM_CPU_MOE: $('#mp-moe').value,
    LLM_MTP: $('#mp-mtp')?.value ?? '1',
    LLM_EXTRA_ARGS: readExtraArgs(),
    // 5.1.9：推理引擎（'' = llama.cpp / 'strata' = Strata）+ Strata 用哪个模型
    LLM_ENGINE: $('#mp-engine')?.value ?? '',
    STRATA_MODEL: $('#mp-strata-model')?.value ?? '',
  }
  const msg = $('#mp-msg')
  try {
    msg.textContent = '保存中……'; msg.className = 'msg'
    await api('PUT', '/api/config', body)
    await refreshStatus()
    msg.textContent = '已保存，正在重启本地模型……'; msg.className = 'msg'
    try {
      await api('POST', '/api/services/llm/restart')
      msg.textContent = '已应用 ✓'; msg.className = 'msg ok'
    } catch (e) {
      msg.textContent = `配置已保存，但重启失败：${e.message}`; msg.className = 'msg err'
    }
  } catch (e) {
    msg.textContent = `保存失败：${e.message}`; msg.className = 'msg err'
  }
}

// ---------- 5.1.0 参数测试（bench） ----------
let benchEngines = []
let benchSupport = []
let benchTestedCache = []
let benchHistoryCache = []
let benchMode = 'simple'
let benchEventsBound = false

async function loadBenchData() {
  try {
    const [engines, support, tested] = await Promise.all([
      api('GET', '/api/bench/engines'),
      api('GET', '/api/bench/support'),
      api('GET', '/api/bench/tested'),
    ])
    benchEngines = engines ?? []
    benchSupport = support ?? []
    benchTestedCache = tested ?? []
    renderBenchControls()
    loadBenchResults()   // 拉全部历史 → 结果区下拉与表格
  } catch { /* 后端没起全就跳过 */ }
}

function renderBenchControls() {
  // 引擎下拉：未安装置灰
  const esel = $('#bench-engine')
  if (esel) {
    const cur = esel.value || 'llamacpp'
    esel.innerHTML = benchEngines.map(e =>
      `<option value="${esc(e.id)}"${e.installed ? '' : ' disabled'}${e.id === cur ? ' selected' : ''}>${esc(e.label)}（${e.installed ? '已安装' : '未安装'}）</option>`
    ).join('')
  }
  // 模型下拉由 renderModelSelect() 统一渲染（5.1.1 起顶部下拉就是唯一入口），
  // 引擎切换只更新「是否支持」标注与禁用态。
  renderModelSelect()
  // 测试模式说明（tooltip 由 CSS hover 控制，这里只管专家面板展开）
  onBenchModeChange()
  syncModelSelection()
}

function onBenchModeChange() {
  const sel = $('#bench-mode')
  benchMode = sel?.value ?? 'simple'
  $('#bench-desc-simple')?.classList.toggle('hidden', benchMode !== 'simple')
  $('#bench-desc-full')?.classList.toggle('hidden', benchMode !== 'full')
  $('#bench-expert')?.classList.toggle('hidden', benchMode !== 'expert')
  if (benchMode === 'expert') updateExpertSummary()
}

function benchExpertPayload() {
  const pick = (id, val) => $(id)?.checked ? val : null
  const loadModes = [pick('#be-lm-none', 'none'), pick('#be-lm-default', '')].filter(v => v !== null)
  const kvQuants = [pick('#be-kv-q8', 'q8_0'), pick('#be-kv-q5', 'q5_0'), pick('#be-kv-f16', 'f16')].filter(v => v !== null)
  const cpuMoes = [pick('#be-cm-0', ''), pick('#be-cm-2', '2'), pick('#be-cm-4', '4'), pick('#be-cm-6', '6')].filter(v => v !== null)
  // 5.1.4：MTP 也是组合维度（开/关）
  const mtps = [pick('#be-mtp-off', false), pick('#be-mtp-on', true)].filter(v => v !== null)
  return {
    loadModes, kvQuants, cpuMoes, mtps,
    ctx: Number($('#be-ctx')?.value) || 0,
    extraArgs: $('#be-extra')?.value.trim() ?? '',
  }
}

function updateExpertSummary() {
  const el = $('#be-summary')
  if (!el) return
  const p = benchExpertPayload()
  const mtpDims = p.mtps.length || 1
  const n = Math.max(1, p.loadModes.length) * Math.max(1, p.kvQuants.length) * Math.max(1, p.cpuMoes.length) * mtpDims
  const mins = Math.ceil(n * 2)
  el.textContent = `将测试 ${n} 个组合，预计约 ${mins} 分钟`
}

async function startBenchTest() {
  const model = $('#bench-model')?.value
  const engine = $('#bench-engine')?.value ?? 'llamacpp'
  if (!model) { notice('请先选一个模型', true); return }
  const payload = { model, engine, mode: benchMode }
  if (benchMode === 'expert') payload.expert = benchExpertPayload()
  try {
    await api('POST', '/api/bench/start', payload)
    $('#bench-progress').classList.remove('hidden')
    $('#btn-bench-stop').classList.remove('hidden')
    $('#btn-bench-start').disabled = true
    $('#bench-progress-label').textContent = '准备中……'
  } catch (e) {
    notice(`测试启动失败：${e.message}`, true)
  }
}

function bindBenchEvents() {
  if (benchEventsBound) return
  benchEventsBound = true
  const es = new EventSource(`/api/bench/events?token=${encodeURIComponent(token)}`)
  es.addEventListener('event', e => {
    let evt
    try { evt = JSON.parse(e.data) } catch { return }
    const label = $('#bench-progress-label')
    const tps = $('#bench-progress-tps')
    const bar = $('#bench-progress-bar')
    if (evt.type === 'started') {
      label.textContent = `测试 ${evt.total} 组参数……`
    } else if (evt.type === 'phase') {
      if (evt.phase === 'stopping-llm') label.textContent = '正在停止本地模型、清理显存……'
      if (evt.phase === 'testing') label.textContent = '开始逐组测试……'
      if (evt.phase === 'restoring-llm') label.textContent = '测试完成，正在恢复本地模型……'
    } else if (evt.type === 'combo') {
      label.textContent = `第 ${evt.index}/${evt.total} 组 · ${evt.combo}`
      if (bar) bar.style.width = `${Math.round(evt.index / evt.total * 100)}%`
    } else if (evt.type === 'progress') {
      if (evt.decodeTps && tps) tps.textContent = `解码 ${evt.decodeTps} t/s`
    } else if (evt.type === 'result') {
      if (tps) tps.textContent = `解码 ${evt.decodeTps ?? '—'} t/s`
    } else if (evt.type === 'combo-error') {
      notice(`组「${evt.combo}」测试失败：${evt.error}`, true)
    } else if (evt.type === 'done') {
      $('#bench-progress').classList.add('hidden')
      $('#btn-bench-stop').classList.add('hidden')
      $('#btn-bench-start').disabled = false
      notice(`测试完成：${evt.results} 组结果已保存${evt.recommend ? `，推荐「${evt.recommend.label}」` : ''}`)
      loadBenchData()
      refreshStatus()
    } else if (evt.type === 'error') {
      $('#bench-progress').classList.add('hidden')
      $('#btn-bench-stop').classList.add('hidden')
      $('#btn-bench-start').disabled = false
      notice(`测试出错：${evt.error}`, true)
    } else if (evt.type === 'stopped') {
      $('#bench-progress').classList.add('hidden')
      $('#btn-bench-stop').classList.add('hidden')
      $('#btn-bench-start').disabled = false
      notice('测试已停止（已完成的部分保留）')
      loadBenchData()
    }
  })
}

async function loadBenchResults(modelName) {
  const box = $('#bench-results')
  if (!box) return
  try {
    // 5.1.1：一次拉全部历史（模型不多），渲染时按顶部选中模型过滤
    const hist = await api('GET', '/api/bench/history')
    benchHistoryCache = hist ?? []
    renderBenchResults()
  } catch { box.innerHTML = '<div class="notice error">读取测试记录失败</div>' }
}

function renderBenchResults() {
  const box = $('#bench-results')
  if (!box) return
  // 5.1.4：结果区不再有自己的模型下拉（用户要求去掉），一律跟随顶部选中的模型。
  // 【5.1.1 修】结果 JSON 里 model 带 .gguf 后缀，paramsModel 也带——统一按去后缀比对。
  const model = paramsModel?.replace(/\.gguf$/i, '') ?? ''
  const hist = benchHistoryCache.filter(h => (h.model ?? '').replace(/\.gguf$/i, '') === model)
  if (!hist.length) {
    box.innerHTML = `<div class="notice">${model ? '该模型还没有测试记录。' : '还没有测试记录。'}选模型点「开始测试」。</div>`
    return
  }
  const h = hist[0]   // 最近一次
  const rows = h.combos.map(c => {
    const isBest = c.label === h.recommend?.label
    const warn = (c.flags ?? []).includes('vram-over')
    const cls = isBest ? 'best' : (warn ? 'warn' : '')
    const verdict = isBest ? '<span class="ok">★ 推荐</span>' : warn ? '<span class="mid">超92%不推荐</span>' : (c.flags ?? []).includes('pagefile-heavy') ? '<span class="mid">硬盘压力大</span>' : ''
    return `<tr class="${cls}">
      <td class="combo">${esc(c.label)}</td>
      <td class="num${isBest ? ' ok' : ''}">${c.decodeTpsAvg ?? '—'}</td>
      <td class="num">${c.promptTpsAvg ?? '—'}</td>
      <td class="num${warn ? ' mid' : ''}">${c.vramPeakMiB ? `${(c.vramPeakMiB / 1024).toFixed(1)}GB` : '—'}</td>
      <td class="num">${c.procMemMiB ? `${(c.procMemMiB / 1024).toFixed(1)}GB` : '—'}</td>
      <td class="num${(c.pagefileGrowthGB ?? 0) > 4 ? ' mid' : ''}">${c.pagefileGrowthGB != null ? `+${c.pagefileGrowthGB}GB` : '—'}</td>
      <td class="num">${verdict}</td>
    </tr>`
  }).join('')
  box.innerHTML = `
    <table class="bench-table">
      <tr><th>参数组合</th><th>解码 t/s</th><th>预填充 t/s</th><th>显存峰值</th><th>内存</th><th>页面文件</th><th></th></tr>
      ${rows}
    </table>
    <div class="bench-foot">
      <button class="btn btn-sm btn-primary" id="btn-bench-apply">应用推荐参数</button>
      <button class="btn btn-sm" id="btn-bench-save-preset">存为预设</button>
      <span class="form-hint">⚠ = 超 92% 显存线，能跑但不推荐 · 测试于 ${esc(new Date(h.startedAt).toLocaleString())}</span>
    </div>`
  $('#btn-bench-apply')?.addEventListener('click', async () => {
    const rec = h.recommend
    if (!rec) { notice('没有可应用的推荐', true); return }
    try {
      await api('PUT', '/api/config', {
        LLM_CTX_CAP: String(rec.params.ctx ?? ''),
        LLM_KV_QUANT: rec.params.kvQuant ?? '',
        LLM_CPU_MOE: rec.params.cpuMoe ?? '',
        LLM_MTP: rec.params.mtp === true ? '1' : '0',
        LLM_EXTRA_ARGS: rec.params.extraArgs ?? '',
      })
      await refreshStatus()
      notice(`已应用推荐参数「${rec.label}」，重启本地模型后生效`)
      renderModelParams()
    } catch (e) { notice(`应用失败：${e.message}`, true) }
  })
  $('#btn-bench-save-preset')?.addEventListener('click', async () => {
    const name = prompt('给这组参数起个名：', `${ggufBase(model)} 推荐参数`)
    if (!name) return
    try {
      await api('POST', '/api/bench/presets', { name, model, engine: h.engine, mode: h.mode, expert: h.recommend?.params ?? null })
      notice(`预设「${name}」已保存`)
    } catch (e) { notice(`保存失败：${e.message}`, true) }
  })
}

async function startDownload(url, dest, label) {
  try {
    const task = await api('POST', '/api/downloads', { url, dest, label })
    // 5.0.1：下载任务区已移除——不再建进度条，只维护导航徽标 + 顶部提示
    syncDownloadsSection()
    notice(`已开始下载：${task.fileName}（进度见侧边栏「模型」徽标）`, false)
  } catch (error) {
    notice(`下载失败：${error.message}`, true)
  }
}

/** 导航徽标：有下载任务在跑时显示数字（5.0.1 起下载任务区已从模型页移除）。 */
function syncDownloadsSection() {
  const running = [...downloadBars.values()].filter(b => b.state === 'running').length
  const badge = $('#nav-dl-badge')
  if (badge) {
    badge.textContent = running > 0 ? String(running) : ''
    badge.classList.toggle('hidden', running === 0)
  }
}

// 5.0.1：下载任务的进度条 UI 已按用户要求移除。这里只保留「状态记忆 + 导航徽标」：
// 记住每个任务的状态（含重启前中断的 paused），完成时刷新模型列表，其余只更新徽标。
function ensureDownloadBar(fileName, id, url, label = 'download') {
  let bar = downloadBars.get(fileName)
  if (bar) { bar.taskId = id; bar.url = url; bar.label = label }
  else {
    bar = { outer: null, inner: null, sizeEl: null, action: null, del: null, taskId: id, url, label, state: 'running' }
    downloadBars.set(fileName, bar)
  }
  syncDownloadsSection()
}

function removeDownloadBar(fileName) {
  downloadBars.delete(fileName)
  downloadSpeed.delete(fileName)
  syncDownloadsSection()
}

function onDownloadTask(task) {
  const bar = [...downloadBars.values()].find(b => b.taskId === task.id)
  if (!bar) return
  const wasRunning = bar.state === 'running'
  bar.state = task.state
  if (task.state === 'done' && wasRunning) {
    // 下载完成：刷新已安装模型列表
    setTimeout(async () => { await loadInstalled() }, 800)
  }
  syncDownloadsSection()
}

// ---------- 设置 ----------
async function loadSettings() {
  const cfg = status?.config ?? await api('GET', '/api/config')
  const form = $('#settings-form')
  for (const el of form.elements) {
    if (!el.name) continue
    const value = cfg[el.name] ?? ''
    if (el.type === 'checkbox') el.checked = value === '1' || value === true
    else if (el.tagName === 'SELECT') {
      el.value = value
      if (el.selectedIndex < 0) el.selectedIndex = 0  // 值不在选项里时回落第一项
    } else el.value = value
  }
  updateLlmHints()
  loadAutostart()
  if (!form.dataset.llmHintsBound) {
    form.dataset.llmHintsBound = '1'
    form.querySelector('[name=LLM_CTX]')?.addEventListener('change', updateLlmHints)
    form.querySelector('[name=LLM_MAXTOKENS]')?.addEventListener('change', updateLlmHints)
    // 4.4：KV 压缩 / router 切换会影响显存预估，同步刷新
    form.querySelector('[name=LLM_KV_QUANT]')?.addEventListener('change', updateLlmHints)
    form.querySelector('[name=LLM_ROUTER]')?.addEventListener('change', updateLlmHints)
  }
}

/** 开机自启：独立控件，只写登录项 HKCU Run（登录后拉起；不随设置表单保存）。 */
async function loadAutostart() {
  const toggle = $('#autostart-toggle')
  if (!toggle) return
  try {
    const r = await api('GET', '/api/autostart')
    if (document.activeElement !== toggle) toggle.checked = r.enabled
  } catch { /* 忽略 */ }
}
function bindAutostart() {
  const toggle = $('#autostart-toggle')
  if (!toggle || toggle.dataset.bound) return
  toggle.dataset.bound = '1'
  toggle.addEventListener('change', async () => {
    try {
      const r = await api('POST', '/api/autostart', { enabled: toggle.checked })
      notice(r.enabled ? '开机自启已开启（登录后自动后台静默启动，进托盘）' : '开机自启已关闭')
    } catch (e) {
      notice(`设置失败：${e.message}`, true)
      loadAutostart()
    }
  })
}

/** "自动"时按实际解析值给出提示：上下文按显存、最大输出取模型上限（都不超上下文）。 */
function updateLlmHints() {
  const llm = status?.llm
  const fmtK = n => (n >= 1024 ? `${Math.round(n / 1024)}K` : String(n))
  const form = $('#settings-form')
  const ctxSel = form?.querySelector('[name=LLM_CTX]')
  const tokSel = form?.querySelector('[name=LLM_MAXTOKENS]')
  if (!ctxSel || !tokSel) return
  const ctxHint = $('#ctx-hint')
  const tokHint = $('#maxtok-hint')
  const modelMax = llm?.modelMaxOutput ?? 32768
  const modelNative = llm?.modelNativeContext ?? null
  // 上下文：auto 用后端解析值，否则用所选值
  const ctx = (ctxSel.value === 'auto') ? (llm?.ctx ?? null) : (Number(ctxSel.value) || null)
  // 最大输出：auto 用模型上限，否则用所选值；最终都不超过上下文
  const cap = (tokSel.value === 'auto') ? modelMax : (Number(tokSel.value) || modelMax)
  const maxTok = (ctx != null) ? Math.min(cap, ctx) : cap
  if (ctxHint) {
    ctxHint.innerHTML = (ctx != null)
      ? (ctxSel.value === 'auto'
          ? `实际 <b>${fmtK(ctx)}</b>${modelNative ? ` · 模型上限 ${fmtK(modelNative)}` : ''}（按显存自动）`
          : `实际 <b>${fmtK(ctx)}</b>`)
      : ''
  }
  if (tokHint) {
    tokHint.innerHTML = (maxTok != null)
      ? (tokSel.value === 'auto'
          ? `实际 <b>${fmtK(maxTok)}</b>（模型上限 ${fmtK(modelMax)}${(ctx != null && maxTok < modelMax) ? `，受上下文 ${fmtK(ctx)} 限制` : ''}）`
          : `实际 <b>${fmtK(maxTok)}</b>${(ctx != null && maxTok < cap) ? `（受上下文 ${fmtK(ctx)} 限制）` : ''}`)
      : ''
  }
  // 4.4：显存占用预估（模型 + 上下文 + 其他占用 = 合计 / 显卡）
  // 注意 estimateVram() 的 modelMiB 里**含** overheadMiB，totalMiB = modelMiB + kvMiB；
  // 这里必须把「其他占用」单列出来，否则显示的三项加起来对不上合计（曾漏）。
  const vramHint = $('#vram-hint')
  const ve = status?.vramEstimate
  if (vramHint) {
    if (ve && ve.totalVramMiB > 0) {
      const gb = n => (n / 1024).toFixed(1)
      const modelGiB = ve.modelMiB - ve.overheadMiB
      const parts = [modelGiB > 0 ? `模型 <b>${gb(modelGiB)}GB</b>` : '模型 <b>未探测到</b>']
      if (ve.kvMiB != null) parts.push(`上下文 <b>${gb(ve.kvMiB)}GB</b>（${fmtK(ve.ctx)}，KV ${esc(ve.kvQuant)}）`)
      parts.push(`其他占用 <b>${gb(ve.overheadMiB)}GB</b>`)
      const verdict = ve.fits
        ? `，余 ${gb(ve.freeMiB)}GB ✓`
        : '，<b style="color:var(--warn, #e8a33d)">超出显存，请降上下文或开 KV 压缩</b>'
      vramHint.innerHTML = parts.join(' + ')
        + ` = 合计 <b>${gb(ve.totalMiB)}GB</b> / 显卡 ${gb(ve.totalVramMiB)}GB` + verdict
    } else vramHint.textContent = ''
  }
}

// ---------- 维护 ----------
// ---------- 组件版本列表（切换下拉） ----------
async function loadComponentVersions() {
  for (const key of ['harness', 'llama', 'node']) {
    try {
      componentVersions[key] = await api('GET', `/api/versions/${key}/versions`)
    } catch { componentVersions[key] = { current: null, options: [], notes: null } }
  }
}

// ---------- 启动器版本（切换下拉：已安装 + GitHub 历史） ----------
async function loadLauncherVersionsData() {
  try {
    launcherVersionsData = await api('GET', '/api/launcher/versions')
    renderLauncherVersionSelect()
    renderUpdateBanner()
  } catch { /* 忽略 */ }
}
function renderLauncherVersionSelect() {
  const sel = $('#launcher-version-select')
  if (!sel || !launcherVersionsData) return
  const opts = []
  const seen = new Set()
  const push = (v, tag) => {
    const version = String(v.version ?? v).replace(/^v/, '')
    if (!/^\d+\.\d+\.\d+/.test(version) || seen.has(version)) return
    seen.add(version)
    opts.push({ version, tag })
  }
  for (const v of launcherVersionsData.installed ?? []) push(v, 'installed')
  for (const v of launcherVersionsData.github ?? []) push(v, 'github')
  sel.innerHTML = opts.map(v => `<option value="${esc(v.version)}" ${v.version === launcherVersionsData.current ? 'selected' : ''}>v${esc(v.version)}${v.version === launcherVersionsData.current ? '（当前）' : v.tag === 'github' ? '（下载安装）' : ''}</option>`).join('')
  sel.title = launcherVersionsData.githubError ? `GitHub 版本列表不可用：${launcherVersionsData.githubError}` : '已安装 + GitHub 历史版本'
}

// ---------- 更新提示横幅 ----------
function parseVer(v) { return String(v ?? '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0) }
function isNewer(a, b) {
  const pa = parseVer(a), pb = parseVer(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0
    if (x !== y) return x > y
  }
  return false
}
function getIgnoredUpdate() { try { return localStorage.getItem('dsh-ignored-update') } catch { return null } }
function setIgnoredUpdate(v) { try { localStorage.setItem('dsh-ignored-update', v) } catch { /* 忽略 */ } }
function latestAvailableVersion() {
  // 优先取 GitHub 最新发行版本；否则用本地清单检查
  let best = null
  if (launcherVersionsData?.github?.length) {
    for (const g of launcherVersionsData.github) {
      const ver = String(g.version)
      if (!best || isNewer(ver, best.ver)) best = { ver, notes: g.notes ?? '' }
    }
  }
  if (!best && launcherInfoCache?.updateAvailable === true && launcherInfoCache?.latest) {
    best = { ver: launcherInfoCache.latest, notes: launcherInfoCache.notes ?? '' }
  }
  return best
}
function renderUpdateBanner() {
  const banner = $('#update-banner')
  if (!banner) return
  const current = launcherInfoCache?.version
  const best = latestAvailableVersion()
  if (!current || !best || !isNewer(best.ver, current) || getIgnoredUpdate() === best.ver) {
    banner.classList.add('hidden'); banner.innerHTML = ''; return
  }
  const latest = best.ver
  const noteLine = (best.notes ?? '').split('\n')[0]
  banner.classList.remove('hidden')
  banner.innerHTML = `
    <span class="update-banner-text">🎉 发现新版本 <b>v${esc(latest)}</b>${noteLine ? `（${esc(noteLine)}）` : ''}</span>
    <button class="btn btn-sm btn-primary" id="update-banner-update">立即更新</button>
    <button class="btn btn-sm" id="update-banner-ignore">忽略本次</button>`
  banner.querySelector('#update-banner-update').addEventListener('click', async () => {
    if (!confirm(`确认更新启动器到 v${latest}？将下载该版本并重启后生效。`)) return
    try {
      const r = await api('POST', '/api/launcher/switch', { version: latest })
      notice(`已更新到 v${r.version ?? latest}，请在「维护 → 启动器版本」点「重启生效」`)
      goPage('maintain')
    } catch (e) { notice(`更新失败：${e.message}`, true) }
  })
  banner.querySelector('#update-banner-ignore').addEventListener('click', () => {
    setIgnoredUpdate(latest)
    banner.classList.add('hidden'); banner.innerHTML = ''
  })
}

// ---------- 启动自检（4.2） ----------

/** 渲染最近一次启动前体检的结论。pf 为 /api/status 里的 preflight 摘要（可能为 null）。 */
function renderPreflight(pf) {
  const box = $('#preflight-box')
  if (!box) return
  if (!pf) {
    box.textContent = '尚未检查。启动 Harness 时会自动检查。'
    return
  }
  box.innerHTML = ''
  const groups = [
    ['fatal', '致命（不修就起不来）'],
    ['repairable', '可自动修复'],
    ['warn', '提醒'],
    ['advisory', '仅供参考'],
  ]
  const head = document.createElement('div')
  head.className = 'preflight-head'
  const verdict = pf.ok ? '<span class="verdict ok">✓ 一切正常</span>' : '<span class="verdict bad">✗ 发现问题</span>'
  const when = pf.at ? new Date(pf.at).toLocaleString('zh-CN') : ''
  head.innerHTML = `${verdict}<span class="muted">检查时间 ${esc(when)}</span>`
  box.appendChild(head)

  let shown = 0
  for (const [key, label] of groups) {
    const items = pf[key] ?? []
    if (items.length === 0) continue
    for (const c of items) {
      shown++
      const row = document.createElement('div')
      row.className = `preflight-item ${key}`
      const applies = [...(c.plugins ?? []), ...(c.packages ?? [])]
      row.innerHTML = `<span class="t">${esc(c.title)}</span>` +
        (c.detail ? `<span class="d">${esc(c.detail)}</span>` : '') +
        (c.fix ? `<span class="f">建议：${esc(c.fix)}</span>` : '') +
        (applies.length ? `<span class="d">涉及插件：${esc(applies.join('、'))}</span>` : '')
      box.appendChild(row)
    }
  }
  if (shown === 0) {
    const row = document.createElement('div')
    row.className = 'preflight-item ok'
    row.innerHTML = '<span class="t">✓ 本体与插件依赖都正常</span>'
    box.appendChild(row)
  }
  // 本次启动做过的自动修复动作
  const acts = pf.actions ?? []
  if (acts.length > 0) {
    const wrap = document.createElement('div')
    wrap.className = 'preflight-actions'
    wrap.innerHTML = '<b>本次启动的自动处理：</b>' + acts.map(a =>
      `<span class="act">${esc(a.action)}：${esc(a.detail || (a.ok ? '完成' : '未生效'))}${a.plugins?.length ? `（${esc(a.plugins.join('、'))}）` : ''}</span>`,
    ).join('')
    box.appendChild(wrap)
  }
}

/** 手动跑一次体检（只读），用于「重新检查」按钮。 */
async function preflightCheck() {
  const box = $('#preflight-box')
  if (box) box.textContent = '检查中……'
  try {
    const r = await api('GET', '/api/preflight')
    renderPreflight({ ...r, actions: [] })
  } catch (error) {
    if (box) box.textContent = `检查失败：${error.message}`
  }
}

/** 体检并自动修复，用于「一键修复」按钮。 */
async function preflightRepair() {
  const box = $('#preflight-box')
  if (box) box.textContent = '正在修复（可能需要几分钟安装依赖）……'
  try {
    const r = await api('POST', '/api/preflight/repair')
    renderPreflight(r)
    await refresh()
  } catch (error) {
    if (box) box.textContent = `修复失败：${error.message}`
  }
}

function renderMaintain() {
  if (!status) return
  renderPreflight(status.preflight)
  const diag = []
  const add = (name, state, hint) => diag.push({ name, state, hint })
  const v = status.versions
  add('内置 Node 运行时', v.node.current !== '未安装' ? 'ok' : 'bad', v.node.current)
  add('llama.cpp（llama-server）', v.llama.current !== '未安装' ? 'ok' : 'bad', v.llama.current)
  add('Harness (dsh)', v.harness.current !== '未安装' ? 'ok' : 'bad', v.harness.current)
  if (status.gpu?.available) {
    add('NVIDIA GPU', 'ok', `${status.gpu.name} · 空闲 ${(status.gpu.freeMiB / 1024).toFixed(1)}GB`)
    add('显存余量', status.gpu.freeMiB > 4096 ? 'ok' : 'warn', `空闲 ${(status.gpu.freeMiB / 1024).toFixed(1)}GB${status.gpu.freeMiB <= 4096 ? '，偏紧，建议降低 LLM_CTX' : ''}`)
  } else {
    add('NVIDIA GPU', 'warn', '未检测到 NVIDIA 显卡（CPU 推理可用但较慢）')
  }
  const diagLoaded = (status.routerModels ?? []).filter(r => r.status === 'loaded').map(r => r.id)
  add('当前模型文件', diagLoaded.length || activeModel ? 'ok' : ((status.models ?? []).length ? 'warn' : 'bad'),
    diagLoaded.length ? `${diagLoaded.join(' + ')}（router 实际加载）`
      : activeModel ? `${activeModel.name}（${fmtBytes(activeModel.size)}）`
      : (status.models ?? []).length ? '未加载（router 模式，按需加载）' : '未安装，请到模型页下载')
  add('LLM 端口 8080', status.ports.llm && !status.services.llm.running ? 'warn' : 'ok', status.ports.llm && !status.services.llm.running ? '被其他程序占用，请在设置中更换 LLM_PORT' : status.ports.llm ? '本地大模型监听中' : '空闲')
  add('Harness 端口', status.ports.dsh && !status.services.dsh.running ? 'warn' : 'ok', status.ports.dsh && !status.services.dsh.running ? '被占用（启动时自动顺延）' : status.ports.dsh ? '监听中' : '空闲')
  add('磁盘空间', status.disk && status.disk.free > 20 * 1024 ** 3 ? 'ok' : 'warn', status.disk ? `剩余 ${fmtBytes(status.disk.free)}` : '未知')
  const box = $('#diag-list')
  box.innerHTML = ''
  for (const item of diag) {
    const row = document.createElement('div')
    row.className = 'diag-item'
    const label = { ok: '✓', bad: '✗', warn: '!' }[item.state] ?? '—'
    row.innerHTML = `<span>${label} ${esc(item.name)}</span><span class="state ${item.state}">${label}</span><span class="hint">${esc(item.hint)}</span>`
    box.appendChild(row)
  }
  // 版本表
  const table = $('#version-table')
  table.innerHTML = ''
  const comps = [
    { key: 'harness', name: 'Harness (dsh)' },
    { key: 'llama', name: 'llama.cpp' },
    { key: 'node', name: '内置 Node' },
  ]
  for (const c of comps) {
    const info = v[c.key]
    const cv = componentVersions[c.key]
    const notes = cv?.notes ?? null
    const verOptions = cv?.options ?? []
    const current = info.current
    const latest = cv?.latest ?? null
    const hasNew = !!latest && latest !== current
    const row = document.createElement('div')
    row.className = 'version-row'
    const verSelect = verOptions.length
      ? `<select class="version-select" data-vkey="${c.key}" title="选中哪个就装哪个；本地没有的会从网络下载">${verOptions.map(o => `<option value="${esc(o.version)}" ${o.version === current ? 'selected' : ''}>${esc(o.version)}${o.version === current ? '（当前）' : o.remote ? '（下载安装）' : o.local ? '（本地备份）' : ''}</option>`).join('')}</select>`
      : '<span class="muted">没有可切换的版本</span>'
    row.innerHTML = `
      <span class="name">${esc(c.name)}</span>
      <span class="ver">当前 <b>${esc(current)}</b>${hasNew ? ` · <span class="ver-new">有新版本 ${esc(latest)}</span>` : ' · <span class="muted">已是最新</span>'}</span>
      ${notes ? `<a class="ver-notes" href="${esc(notes.url)}" target="_blank" rel="noopener">${esc(notes.label)} ↗</a>` : ''}
      <span class="actions">${verSelect}</span>`
    const selEl = row.querySelector('.version-select')
    selEl?.addEventListener('change', async () => {
      if (updateBusy) { selEl.value = current; return }
      const target = selEl.value
      if (!target || target === current) return
      const opt = verOptions.find(o => o.version === target)
      const why = opt?.remote ? '本地没有该版本，会从网络下载安装（可能几分钟）。' : ''
      const stop = c.key === 'harness' ? 'Harness 会先停止。' : c.key === 'llama' ? '本地大模型会先停止。' : ''
      if (!confirm(`把 ${c.name} 从 ${current} 换成 ${target}？${why}${stop}`)) { selEl.value = current; return }
      updateBusy = true
      selEl.disabled = true
      appendUpdateLog(`[${c.name}] 安装 ${target} 开始……`)
      try {
        const r = await api('POST', `/api/versions/${c.key}/switch`, { version: target })
        appendUpdateLog(`[${c.name}] 已安装 ${r.version ?? r.restored}，启动后生效`)
        await refreshStatus()
        await loadComponentVersions()
        renderMaintain()
      } catch (error) {
        appendUpdateLog(`[${c.name}] 安装失败：${error.message}`)
        selEl.value = current
      } finally {
        updateBusy = false
        selEl.disabled = false
      }
    })
    table.appendChild(row)
  }
}

function appendUpdateLog(line) {
  $('#update-log').classList.remove('hidden')
  const body = $('#update-log-body')
  body.textContent += `${new Date().toLocaleTimeString()} ${line}\n`
  body.scrollTop = body.scrollHeight
}

// ---------- 控制台 ----------
function switchLogTab(name) {
  activeLogTab = name
  document.querySelectorAll('.console-tab').forEach(t => t.classList.toggle('active', t.dataset.log === name))
  $('#console-body').textContent = ''
  openLogSource()
}

function openLogSource() {
  if (logSource) logSource.close()
  const body = $('#console-body')
  logSource = new EventSource(`/api/logs/${activeLogTab}?token=${encodeURIComponent(token)}`)
  logSource.addEventListener('history', e => {
    try { body.textContent = JSON.parse(e.data) } catch { /* 忽略 */ }
    autoscrollConsole()
  })
  logSource.addEventListener('log', e => {
    try {
      const chunk = JSON.parse(e.data)
      body.textContent += chunk
      const max = 200000
      if (body.textContent.length > max) body.textContent = body.textContent.slice(-max)
      autoscrollConsole()
    } catch { /* 忽略 */ }
  })
}

function autoscrollConsole() {
  const body = $('#console-body')
  if ($('#console-autoscroll').checked) body.scrollTop = body.scrollHeight
}

// ---------- 初始化与事件 ----------
// ---------- 启动器版本管理 ----------
async function loadLauncherInfo() {
  try {
    const info = await api('GET', '/api/launcher/info')
    launcherInfoCache = info
    $('#ver-launcher').textContent = info.version
    const lv = $('#launcher-version')
    if (lv) lv.textContent = info.version
    const av = $('#about-launcher-version')
    if (av) av.textContent = `启动器 V5 · ${info.version}`
    const cl = $('#launcher-changelog')
    if (cl) cl.textContent = info.changelog
    renderUpdateBanner()
    // 4.5.13：这一行不再显示「已是最新」，只保留 GitHub 地址；有更新时才在 msg 里提示
    const msg = $('#launcher-msg')
    if (msg) {
      if (info.updateAvailable && info.latest) {
        msg.textContent = info.notes || `发现新版本 v${info.latest}`
        msg.className = 'msg err'
      } else {
        msg.textContent = ''
        msg.className = 'msg'
      }
    }
  } catch { /* 后端不可用 */ }
}

function bindLauncherUpdate() {
  const msg = $('#launcher-msg')
  const setMsg = (text, cls = '') => { msg.textContent = text; msg.className = cls ? `msg ${cls}` : 'msg' }
  // 启动自检（4.2）
  $('#btn-preflight-run')?.addEventListener('click', preflightCheck)
  $('#btn-preflight-repair')?.addEventListener('click', preflightRepair)
  $('#btn-launcher-restart').addEventListener('click', async () => {
    setMsg('启动器正在重启，窗口将自动重载……')
    try { await api('POST', '/api/launcher/restart') } catch (e) { setMsg(`重启失败：${e.message}`, 'err') }
  })
  // 4.5.12：版本管理只剩「下拉选哪个 = 装哪个」，检查/更新/回滚/切换按钮全部去掉
  const sel = $('#launcher-version-select')
  sel?.addEventListener('change', async () => {
    const target = sel.value
    const cur = launcherVersionsData?.current ?? launcherInfoCache?.version ?? target
    if (!target || target === cur) { setMsg(''); return }
    if (!confirm(`把启动器从 v${cur} 换成 v${target}？点「重启生效」后才会用新版本。`)) { sel.value = cur; return }
    setMsg(`安装 v${target} 进行中（进度见下方更新日志）……`)
    $('#update-log').classList.remove('hidden')
    try {
      const r = await api('POST', '/api/launcher/switch', { version: target })
      setMsg(`已安装 v${r.version ?? target}，点「重启生效」`, 'ok')
      await loadLauncherVersionsData()
    } catch (e) {
      setMsg(`安装失败：${e.message}`, 'err')
      sel.value = cur
    }
  })
}

// ---------- 事件绑定 ----------
function bindEvents() {
  // 导航
  document.querySelectorAll('.nav-item').forEach(item => {
    item.addEventListener('click', e => {
      e.preventDefault()
      goPage(item.dataset.page)
    })
  })
  $('#btn-onboard-models').addEventListener('click', () => goPage('models'))
  $('#btn-onboard-start').addEventListener('click', startAll)
  $('#btn-start-all').addEventListener('click', startAll)
  $('#btn-stop-all').addEventListener('click', stopAll)
  $('#btn-llm-start').addEventListener('click', async () => {
    try { await api('POST', '/api/services/llm/start'); await refreshStatus() } catch (e) { notice(e.message, true) }
  })
  $('#btn-llm-stop').addEventListener('click', async () => {
    await api('POST', '/api/services/llm/stop'); await refreshStatus()
  })
  $('#btn-dsh-start').addEventListener('click', async () => {
    try { await api('POST', '/api/services/dsh/start'); await refreshStatus() } catch (e) { notice(e.message, true) }
  })
  $('#btn-dsh-stop').addEventListener('click', async () => {
    await api('POST', '/api/services/dsh/stop'); await refreshStatus()
  })
  $('#btn-llm-restart').addEventListener('click', () => restartService('llm'))
  $('#btn-dsh-restart').addEventListener('click', () => restartService('dsh'))
  $('#btn-open-harness').addEventListener('click', openHarness)
  $('#btn-copy-llm').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(status?.services.llm.endpoint ?? ''); notice('已复制端点') } catch { /* 忽略 */ }
  })
  $('#btn-copy-launcher-url').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(location.origin + location.pathname); notice('已复制启动器地址') } catch { notice('复制失败', true) }
  })
  // 本地模型快捷卡片
  $('#btn-models-quick-go').addEventListener('click', () => goPage('models'))
  // 开机自启
  bindAutostart()
  $('#btn-import').addEventListener('click', async () => {
    const path = $('#import-path').value.trim()
    if (!path) return
    try {
      const r = await api('POST', '/api/models/import', { path })
      notice(`已导入 ${r.name}`)
      $('#import-path').value = ''
      await refreshStatus()
      await loadInstalled()
      loadBenchData()
    } catch (e) { notice(`导入失败：${e.message}`, true) }
  })
  // 5.1.0 模型参数区
  $('#btn-mp-apply')?.addEventListener('click', applyModelParams)
  // 5.1.9：切引擎时显示/隐藏 Strata 模型下拉
  $('#mp-engine')?.addEventListener('change', () => {
    const ms = $('#mp-strata-model')
    if (ms) ms.style.display = $('#mp-engine').value === 'strata' ? '' : 'none'
  })
  $('#btn-mp-default')?.addEventListener('click', async () => {
    try {
      await api('PUT', '/api/config', { LLM_CTX_CAP: '', LLM_KV_QUANT: '', LLM_CPU_MOE: '', LLM_EXTRA_ARGS: '' })
      await refreshStatus()
      renderModelParams()
      notice('已恢复默认参数')
    } catch (e) { notice(`恢复失败：${e.message}`, true) }
  })
  // 5.1.1 参数测试面板：模式改下拉（hover 出介绍），模型/引擎在顶部
  $('#bench-mode')?.addEventListener('change', onBenchModeChange)
  $('#bench-model')?.addEventListener('change', syncModelSelection)
  $('#bench-tested-sel')?.addEventListener('change', renderBenchResults)
  $('#bench-engine')?.addEventListener('change', () => { renderBenchControls() })
  // 5.1.6：上下文档位选「自定义…」时才显示手填框
  $('#mp-ctx')?.addEventListener('change', () => {
    const custom = $('#mp-ctx').value === 'custom'
    const input = $('#mp-ctx-custom')
    if (input) {
      input.style.display = custom ? '' : 'none'
      if (custom) input.focus()
    }
  })
  $('#mp-extra-preset')?.addEventListener('change', () => {
    const custom = $('#mp-extra-preset').value === 'custom'
    $('#mp-extra').style.display = custom ? '' : 'none'
    if (custom) $('#mp-extra').focus()
  })
  ;['#be-lm-none', '#be-lm-default', '#be-kv-q8', '#be-kv-q5', '#be-kv-f16', '#be-cm-0', '#be-cm-2', '#be-cm-4', '#be-cm-6', '#be-mtp-off', '#be-mtp-on', '#be-ctx'].forEach(id => {
    $(id)?.addEventListener('change', updateExpertSummary)
  })
  $('#btn-bench-start')?.addEventListener('click', startBenchTest)
  $('#btn-bench-stop')?.addEventListener('click', async () => {
    try { await api('POST', '/api/bench/stop') } catch { /* 忽略 */ }
  })
  $('#settings-form').addEventListener('submit', async e => {
    e.preventDefault()
    const body = {}
    for (const el of e.target.elements) {
      if (!el.name) continue
      body[el.name] = el.type === 'checkbox' ? (el.checked ? '1' : '0') : el.value
    }
    try {
      await api('PUT', '/api/config', body)
      $('#settings-msg').textContent = '已保存 ✓'
      $('#settings-msg').className = 'msg ok'
      await refreshStatus()
    } catch (err) {
      $('#settings-msg').textContent = `保存失败：${err.message}`
      $('#settings-msg').className = 'msg err'
    }
  })
  document.querySelectorAll('.console-tab').forEach(t => t.addEventListener('click', () => switchLogTab(t.dataset.log)))
  $('#btn-console-clear').addEventListener('click', () => { $('#console-body').textContent = '' })
  $('#btn-console-collapse').addEventListener('click', () => {
    const c = $('#console')
    c.classList.toggle('collapsed')
    $('#btn-console-collapse').textContent = c.classList.contains('collapsed') ? '展开' : '收起'
  })
  $('#btn-update-log-clear').addEventListener('click', () => { $('#update-log-body').textContent = '' })
  document.querySelectorAll('[data-dir]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try { await api('POST', '/api/open-dir', { path: btn.dataset.dir }) } catch (e) { notice(e.message, true) }
    })
  })
  const quitFn = async () => {
    if (!confirm('退出启动器将停止本地大模型与 Harness 等全部服务。确认退出？')) return
    try { await api('POST', '/api/quit') } catch { /* 已退出 */ }
    notice('启动器已退出，全部服务已停止。可以关闭此页面。')
  }
  $('#btn-quit-side').addEventListener('click', quitFn)
  bindLauncherUpdate()
  // 下载进度
  const dlEvents = new EventSource(`/api/downloads/events?token=${encodeURIComponent(token)}`)
  dlEvents.addEventListener('task', e => {
    try { onDownloadTask(JSON.parse(e.data)) } catch { /* 忽略 */ }
  })
  // 更新进度
  const updEvents = new EventSource(`/api/update/events?token=${encodeURIComponent(token)}`)
  updEvents.addEventListener('event', e => {
    try {
      const evt = JSON.parse(e.data)
      if (evt.type === 'log') appendUpdateLog(`[${evt.component}] ${evt.line}`)
      if (evt.type === 'progress') {
        appendUpdateLog(`[${evt.component}] ${evt.line}`)
        const box = document.getElementById('update-progress')
        if (box) {
          box.classList.remove('hidden')
          const inner = box.querySelector('.progress-inner')
          if (inner) inner.style.width = `${Math.max(0, Math.min(100, Number(evt.pct) || 0))}%`
        }
      }
      if (evt.type === 'done') {
        appendUpdateLog(`[${evt.component}] ✓ 完成`); updateBusy = false; refreshStatus()
        const box = document.getElementById('update-progress')
        if (box) { box.classList.add('hidden'); const inner = box.querySelector('.progress-inner'); if (inner) inner.style.width = '0%' }
        if (evt.component === 'launcher') {
          const msg = $('#launcher-msg')
          msg.textContent = '完成，点击「重启生效」'; msg.className = 'msg ok'
          loadLauncherInfo()
        }
      }
      if (evt.type === 'error') {
        appendUpdateLog(`[${evt.component}] ✗ 失败：${evt.line}`); updateBusy = false; refreshStatus()
        if (evt.component === 'launcher') {
          const msg = $('#launcher-msg')
          msg.textContent = `失败：${evt.line}`; msg.className = 'msg err'
        }
      }
    } catch { /* 忽略 */ }
  })
  // V3：服务重启进度
  const svcEvents = new EventSource(`/api/services/events?token=${encodeURIComponent(token)}`)
  svcEvents.addEventListener('service', e => {
    try {
      const evt = JSON.parse(e.data)
      if (evt.type !== 'restart') return
      const info = { phase: evt.phase, detail: evt.detail }
      if (evt.service === 'dsh') {
        renderRestartProgress('dsh', info, $('#dsh-restart-progress'), $('#btn-dsh-restart'), $('#btn-dsh-start'), $('#btn-dsh-stop'))
      } else {
        renderRestartProgress('llm', info, $('#llm-restart-progress'), $('#btn-llm-restart'), $('#btn-llm-start'), $('#btn-llm-stop'))
      }
      if (evt.phase === 'ready' || evt.phase === 'error') refreshStatus()
    } catch { /* 忽略 */ }
  })
}

async function openHarness() {
  try {
    const r = await api('GET', '/api/harness/url')
    if (r.url) window.open(r.url, '_blank')
    else notice('Harness 未运行，请先启动。', true)
  } catch (e) { notice(e.message, true) }
}

/** 页面重载后恢复下载条（服务端任务列表；含重启后恢复出来的「已暂停」任务）。 */
async function loadDownloadBars() {
  try {
    const tasks = await api('GET', '/api/downloads')
    for (const t of tasks) {
      ensureDownloadBar(t.fileName, t.id, t.url, t.label)
      onDownloadTask(t)
    }
  } catch { /* 忽略 */ }
}

/** 静默检查启动器更新（用于主页更新提示横幅）。 */
async function checkLauncherUpdateSilent() {
  try {
    const r = await api('POST', '/api/update/launcher/check')
    launcherInfoCache = { ...(launcherInfoCache ?? {}), latest: r.latest, updateAvailable: r.updateAvailable, notes: r.notes, current: r.current }
    renderUpdateBanner()
  } catch { /* 忽略 */ }
}

async function init() {
  bindEvents()
  const themeSel = bindTheme()
  if (themeSel) themeSel.addEventListener('change', () => {}) // 主题变更已在 bindTheme 内处理
  openLogSource()
  try {
    await refreshStatus()
    await loadInstalled()
    loadLauncherInfo()
    loadComponentVersions()
    loadLauncherVersionsData()
    loadDownloadBars()
    checkLauncherUpdateSilent()
    if (themeSel && status?.config?.THEME) {
      themeSel.value = status.config.THEME
      applyTheme(status.config.THEME)
    } else if (themeSel) {
      applyTheme(themeSel.value)
    }
  } catch (error) {
    notice(`无法连接启动器后端：${error.message}`, true)
  }
  setInterval(refreshStatus, 4000)
}

/**
 * 【2026-10-19】GUI 改完**自动重载**，不用用户去按 Ctrl+R。
 *
 * 用户原话：「你改完自己 Ctrl+r」。可启动器窗口是 Electron 且没开调试端口，
 * 外部没法让它刷新；那就让它自己发现文件变了就重载。
 *
 * 服务端的静态文件**不带 Last-Modified / ETag**（实测响应头只有 Content-Type），
 * 所以没法用条件请求，只能"每 N 秒重新取一份 app.js 比对内容"（本地应用，代价可忽略）。
 * 内容变了 → location.reload()。首次取到只记基线，不触发。
 */
const GUI_WATCH_MS = 15000
let guiWatchStamp = null
async function guiWatchTick() {
  try {
    let stamp = ''
    // app.js 和 styles.css 都盯（只盯 js 的话，纯样式改动不会触发重载）
    for (const f of ['/app.js', '/styles.css', '/index.html']) {
      const r = await fetch(`${f}?_=${Date.now()}`, { cache: 'no-store' })
      if (!r.ok) return
      const text = await r.text()
      let hash = 0
      for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0
      stamp += `${f}:${text.length}:${hash};`
    }
    if (guiWatchStamp === null) { guiWatchStamp = stamp; return }
    if (stamp !== guiWatchStamp) {
      guiWatchStamp = stamp
      console.log('[launcher] 界面文件已更新，自动重载')
      location.reload()
    }
  } catch { /* 后端短暂不可用时忽略，下一轮再试 */ }
}
setInterval(guiWatchTick, GUI_WATCH_MS)
guiWatchTick()

init()
