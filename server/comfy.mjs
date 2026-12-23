/**
 * 5.4.50（2026-12-13）：ComfyUI 启停改成**异步**（立即返回 + 后台执行 + 状态轮询）。
 *
 * 起因：用户指出「stop 会卡 1 分钟等本地模型加载完才返回」。长任务应当
 * POST 立即 202 + GET /api/services/comfy 轮询进度，而不是阻塞 HTTP。
 *
 * 显存策略（2026-12-16 用户定）：**起/停 ComfyUI 本身不碰本地模型**——ComfyUI 空闲只占 ~1.8GB，
 * 本地模型（~28GB）能和它共存。只有「工作流开始」才停本地模型（由 ComfyUI 的 dsh-gpu-lease 节点
 * 在提交任务前调 acquire 完成：停本地模型 → 会话切云端），「工作流结束」清 ComfyUI 显存缓存后切回本地。
 *  - 起 ComfyUI：直接起（等 /system_stats 最多 180s）
 *  - 停 ComfyUI：关进程（不强制停本地模型；本地若在跑就继续）
 */

import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { execSync, spawn } from 'node:child_process'
import { readConfig, DIRS } from './core.mjs'

const comfyDir = () => String(readConfig().COMFYUI_DIR ?? '').trim() || 'D:\\ComfyUI'
const comfyPort = () => Number(readConfig().COMFYUI_PORT) || 8188

async function httpOk(url, ms = 1500) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) })
    return r.ok
  } catch { return false }
}

function pidOnPort(port) {
  try {
    const out = execSync(`netstat -ano | findstr :${port}`, { windowsHide: true, timeout: 15000, encoding: 'utf8' })
    const m = out.match(/LISTENING\s+(\d+)/)
    return m ? Number(m[1]) : null
  } catch { return null }
}

/** 后台任务进度（GET /api/services/comfy 会带出来）。 */
let op = null
let opChain = Promise.resolve()

export function comfyOp() {
  if (op === null) return null
  const ageMs = Date.now() - op.at
  return { ...op, ageMs, stale: ageMs > 20 * 60 * 1000 }
}

export async function comfyStatus() {
  const port = comfyPort()
  return {
    running: await httpOk(`http://127.0.0.1:${port}/system_stats`),
    port,
    dir: comfyDir(),
    op: comfyOp(),
  }
}

function beginOp(kind) {
  op = { kind, phase: kind === 'start' ? 'starting-comfy' : 'stopping-comfy', at: Date.now(), error: null, done: false, llmStarted: null }
  return op
}

function endOp(patch) { if (op !== null) op = { ...op, ...patch, done: true, at: Date.now() } }

/** 后台跑一段任务，串行化（避免两次操作互相打架）。 */
function runInBackground(fn) {
  opChain = opChain.then(fn).catch((e) => { endOp({ error: e?.message ?? String(e), phase: 'error' }) })
  return opChain
}

/** 启动 ComfyUI（后台）。调用前用 beginOp('start') 记录进度。 */
export async function startComfy() {
  const st = await comfyStatus()
  if (st.running) return { ok: true, already: true, ...st }
  const dir = comfyDir()
  const py = join(dir, 'python', 'python.exe')
  const main = join(dir, 'ComfyUI', 'main.py')
  if (!existsSync(py)) throw new Error(`ComfyUI 不完整：找不到 ${py}`)
  if (!existsSync(main)) throw new Error(`ComfyUI 不完整：找不到 ${main}`)
  if (op !== null) op.phase = 'starting-comfy'
  const proc = spawn(py, ['-s', 'main.py', '--port', String(comfyPort()), '--listen', '127.0.0.1'], {
    cwd: join(dir, 'ComfyUI'), stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true, detached: true,
  })
  proc.unref()
  const deadline = Date.now() + 180000
  while (Date.now() < deadline) {
    await new Promise((r) => { setTimeout(r, 2000) })
    if ((await comfyStatus()).running) return { ok: true, started: true, port: comfyPort() }
  }
  throw new Error(`ComfyUI 180 秒内没起来（端口 ${comfyPort()}）`)
}

/** 关 ComfyUI（后台），可选把本地模型拉回来。 */
export async function stopComfy({ startLocal = null } = {}) {
  const st = await comfyStatus()
  if (!st.running) {
    if (typeof startLocal === 'function' && op !== null) { op.phase = 'starting-local'; try { await startLocal() } catch { /* 下次请求自动拉 */ } }
    return { ok: true, already: true }
  }
  const pid = pidOnPort(comfyPort())
  if (pid !== null) {
    try { execSync(`taskkill /PID ${pid} /T /F`, { windowsHide: true, timeout: 30000 }) } catch { /* 已退出 */ }
  }
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => { setTimeout(r, 1000) })
    if (!(await comfyStatus()).running) break
  }
  if (op !== null) op = { ...op, phase: 'stopping-comfy' }
  let llmStarted = false
  if (typeof startLocal === 'function') {
    if (op !== null) op.phase = 'starting-local'
    try { await startLocal(); llmStarted = true } catch { /* 下次请求自动拉 */ }
  }
  return { ok: true, stopped: true, llmStarted }
}

/**
 * 异步入口：立刻返回 202，后台执行。
 * 返回 { ok, queued, op }。
 */
export function startComfyAsync() {
  beginOp('start')
  runInBackground(async () => {
    await startComfy().then(() => endOp({ phase: 'done' }))
  })
  return { ok: true, queued: true, op: comfyOp() }
}

export function stopComfyAsync({ startLocal = null } = {}) {
  beginOp('stop')
  runInBackground(async () => { await stopComfy({ startLocal }).then(() => endOp({ phase: 'done' })) })
  return { ok: true, queued: true, op: comfyOp() }
}

// ---------- 5.4.66 中断兜底方案场景③：ComfyUI 完成 watcher ----------
// 登记来源：dsh-tasks 的 gpu acquire（带 sessionId）→ POST /api/launcher/comfy/watch。
// 完成判定：/queue 忙→闲的边沿；摘要取自 /history 最新条目（success/error/输出文件）。
// 完成后经 main.mjs 传入的 inject 回调（dshRpc session/prompt）向会话注入一条消息，触发新一轮。
// 启动器重启后 restoreComfyWatch() 从盘上恢复并对账：停机期间漏掉的完成也在这里补发。
// 沿用绘世启动器约定：watcher 只观察 8188，不代管 ComfyUI 启停。
const WATCH_FILE = () => join(DIRS.data, 'comfy-watch.json')
const WATCH_MAX_MS = 4 * 60 * 60 * 1000
let watch = null
let watchWasBusy = false
let watchTimer = null
let watchInject = null

async function watchFetchJson(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) })
    if (!r.ok) return null
    return await r.json()
  } catch { return null }
}

function normTs(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n > 1e12 ? n : n * 1000
}

function latestHistoryEntry(hist) {
  if (hist === null || typeof hist !== 'object') return null
  const entries = Object.entries(hist)
  if (entries.length === 0) return null
  entries.sort((a, b) => normTs(b[1]?.status?.completed ?? b[1]?.status?.completed_ts) - normTs(a[1]?.status?.completed ?? a[1]?.status?.completed_ts))
  const [promptId, v] = entries[0]
  return { promptId, ...v }
}

function watchSummary(w, entry) {
  const status = entry?.status?.status_str ?? 'unknown'
  const files = []
  const outputs = entry?.outputs ?? {}
  for (const nodeId of Object.keys(outputs)) {
    const msgs = outputs[nodeId]?.images ?? outputs[nodeId]?.gifs ?? outputs[nodeId]?.videos ?? []
    for (const m of msgs) if (m?.filename) files.push(m.filename)
  }
  const head = status === 'success' ? '成功' : status === 'error' ? '失败' : `状态 ${status}`
  return `ComfyUI 生成${head}（watcher：holder=${w.holder ?? 'comfyui'}，prompt=${entry?.promptId ?? '-'}${files.length ? `，输出：${files.slice(0, 5).join(', ')}` : ''}）。请按会话账本继续后续工作。`
}

function persistWatch() {
  try {
    if (watch === null || watch.state === 'done' || watch.state === 'expired') rmSync(WATCH_FILE(), { force: true })
    else writeFileSync(WATCH_FILE(), JSON.stringify({ sessionId: watch.sessionId, holder: watch.holder, armedAt: watch.armedAt, state: watch.state }, null, 2), 'utf8')
  } catch (e) { console.error('[launcher] comfy-watch 持久化失败:', e.message) }
}

function startWatchTimer() {
  if (watchTimer) clearInterval(watchTimer)
  watchTimer = setInterval(() => { void watchTick() }, 10000)
  watchTimer.unref?.()
}

async function watchTick() {
  if (watch === null || watch.state === 'done' || watch.state === 'expired') return
  if (Date.now() - watch.armedAt > WATCH_MAX_MS) {
    watch.state = 'expired'
    persistWatch()
    if (watchInject) {
      try { await watchInject(watch.sessionId, 'ComfyUI watcher 超时（4 小时内未见完成信号），请人工检查 8188 的 /queue 与 /history。') } catch (e) { console.error('[launcher] comfy-watch 超时注入失败:', e.message) }
    }
    return
  }
  const q = await watchFetchJson(`http://127.0.0.1:${comfyPort()}/queue`)
  const busy = Boolean(q && ((q.queue_running ?? []).length > 0 || (q.queue_pending ?? []).length > 0))
  if (busy) {
    watchWasBusy = true
    if (watch.state !== 'running') { watch.state = 'running'; persistWatch() }
    return
  }
  if (watchWasBusy && watch.state === 'running') {
    watchWasBusy = false
    const hist = await watchFetchJson(`http://127.0.0.1:${comfyPort()}/history`)
    const entry = latestHistoryEntry(hist)
    const text = watchSummary(watch, entry)
    watch.state = 'done'
    persistWatch()
    if (watchInject) {
      try {
        await watchInject(watch.sessionId, text)
        console.log(`[launcher] comfy-watch：完成消息已注入 ${watch.sessionId}`)
      } catch (e) { console.error('[launcher] comfy-watch 注入失败:', e.message) }
    }
  }
}

export function armComfyWatch({ sessionId, holder = null, inject = null } = {}) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return { ok: false, error: '需要 sessionId' }
  watchInject = inject
  watch = { sessionId: sessionId.trim(), holder, armedAt: Date.now(), state: 'armed' }
  watchWasBusy = false
  persistWatch()
  startWatchTimer()
  console.log(`[launcher] comfy-watch 已登记：${watch.sessionId}（holder=${holder ?? 'comfyui'}）`)
  return { ok: true, watch: comfyWatchStatus() }
}

export function comfyWatchStatus() {
  if (watch === null) return null
  return { ...watch, ageMs: Date.now() - watch.armedAt }
}

export function disarmComfyWatch() {
  watch = null
  watchWasBusy = false
  if (watchTimer) { clearInterval(watchTimer); watchTimer = null }
  try { rmSync(WATCH_FILE(), { force: true }) } catch { /* 忽略 */ }
  return { ok: true }
}

export async function restoreComfyWatch(inject) {
  watchInject = inject
  let rec = null
  try {
    if (existsSync(WATCH_FILE())) rec = JSON.parse(readFileSync(WATCH_FILE(), 'utf8'))
  } catch { return null }
  if (rec === null || typeof rec.sessionId !== 'string') return null
  watch = {
    sessionId: rec.sessionId,
    holder: rec.holder ?? null,
    armedAt: Number(rec.armedAt) || Date.now(),
    state: rec.state === 'running' ? 'running' : 'armed',
  }
  startWatchTimer()
  console.log(`[launcher] comfy-watch 已从盘上恢复：${watch.sessionId}（state=${watch.state}）`)
  // 对账：队列空闲且 /history 有晚于登记时刻的完成记录 → 停机期间漏掉的完成，补发。
  const q = await watchFetchJson(`http://127.0.0.1:${comfyPort()}/queue`)
  const busy = Boolean(q && ((q.queue_running ?? []).length > 0 || (q.queue_pending ?? []).length > 0))
  if (!busy) {
    const hist = await watchFetchJson(`http://127.0.0.1:${comfyPort()}/history`)
    const entry = latestHistoryEntry(hist)
    const completedAt = normTs(entry?.status?.completed ?? entry?.status?.completed_ts)
    if (entry && completedAt > watch.armedAt) {
      watch.state = 'done'
      persistWatch()
      if (inject) {
        try {
          await inject(watch.sessionId, watchSummary(watch, entry))
          console.log(`[launcher] comfy-watch 恢复对账：漏掉的完成消息已补发 ${watch.sessionId}`)
        } catch (e) { console.error('[launcher] comfy-watch 恢复补发失败:', e.message) }
      }
    }
  }
  return comfyWatchStatus()
}
