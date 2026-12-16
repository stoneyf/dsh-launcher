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

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { execSync, spawn } from 'node:child_process'
import { readConfig } from './core.mjs'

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
