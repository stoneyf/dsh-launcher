/**
 * 5.4.48（2026-12-13）：本地模型**自动调参**。
 *
 * 用户要求（原话）：「无论任何上下文控制在 128k 以上……上下文低于这个数字，本地模型基本什么也干不了，
 * 推理速度 70 以上，低于这个值时间成本太高。你要学会遇到问题，自己想办法解决。」
 *
 * 目标：不再等人报参数，按**当下这台机器的真实余量**自动决定上下文，并且：
 *  - **下限 128K**：低于 128K 的上下文不用；
 *  - **速度下限 70 t/s**：低于这个值的配置算不合格（用实测/历史记录判定）；
 *  - **显存上限 95%**：留出余量，不让别的程序（ComfyUI 等）被挤爆；
 *  - **硬件空了就自动用满**：其他程序关闭、余量变大时，空闲时自动把上下文调大；
 *  - **硬件被占了就自动让**：余量不足时降到 128K/256K，而不是硬撑到爆。
 *
 * 判定依据（按可靠性排序）：
 *  1. 实测记录 `data\autotune.json`（每个模型在不同 ctx 下测过的 t/s 与显存）；
 *  2. bench 记录 `logs\bench\records\*.json`；
 *  3. 保守默认：假设 128K 时能跑满，随 ctx 线性放大（只用于“能不能再放大”的粗略判断）。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'

export const MIN_CTX = 131072          // 128K：低于这个数不用
export const MIN_TPS = 70              // 低于这个速度时间成本太高
export const VRAM_TARGET_PCT = 0.95    // 显存上限

const CTX_STEPS = [131072, 262144, 524288, 1048576]

/** 读自动调参状态（模型 → 历史记录 + 当前选择）。 */
export function readTuneState(file) {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'))
    if (j !== null && typeof j === 'object') return { models: {}, ...j }
  } catch { /* 没有就空 */ }
  return { models: {} }
}

export function writeTuneState(file, state) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(state, null, 1), 'utf8')
    return true
  } catch { return false }
}

/** 记录一次「这个模型在这个 ctx 下实测/观察到的表现」。 */
export function recordObservation(state, model, { ctx, tps = null, vramMiB = null, at = new Date().toISOString() }) {
  if (typeof model !== 'string' || model === '') return state
  const m = state.models[model] ?? { history: [] }
  m.history = Array.isArray(m.history) ? m.history : []
  const key = Number(ctx)
  const idx = m.history.findIndex((h) => Number(h.ctx) === key)
  const point = { ctx: key, tps: tps === null ? null : Math.round(tps * 10) / 10, vramMiB: vramMiB === null ? null : Math.round(vramMiB), at }
  if (idx >= 0) m.history[idx] = { ...m.history[idx], ...point }
  else m.history.push(point)
  m.history = m.history.slice(-12)
  m.best = m.history.reduce((best, h) => {
    if (h.tps === null) return best
    if (h.tps < MIN_TPS) return best
    if (best === null || Number(h.ctx) > Number(best.ctx)) return h
    return best
  }, m.best ?? null)
  state.models[model] = m
  return state
}

/**
 * 选上下文。返回 { ctx, reason, expectedTps, tier }。
 * @param {object} o
 * @param {number} o.modelMiB      模型本体占的显存（估算/实测）
 * @param {number} o.totalVramMiB  显卡总显存
 * @param {number} o.freeVramMiB   当前空闲显存（别的程序已占用之后）
 * @param {number} o.freeRamMiB    当前可用内存
 * @param {number} o.cap           用户/配置允许的最大上下文（LLM_CTX_CAP）
 * @param {Array}  o.history       该模型的历史记录 [{ctx,tps}]
 */
export function chooseCtx({ modelMiB, totalVramMiB, availableVramMiB, freeRamMiB, cap = 1048576, history = [], elasticKv = false }) {
  // Strata（q4-lite / strata）：KV 是**弹性映射**（引擎日志 kv: 0.12 of 10.31 GiB virtual, grows with the context），
  //   不随 ctx 预占显存，所以上下文一律给到上限（≥128K 的规线下恒满足），只在内存极紧时提示会溢到硬盘。
  if (elasticKv) {
    const ctx = Math.max(MIN_CTX, Math.min(Number(cap) || 1048576, 1048576))
    const tight = Number(freeRamMiB) < 4000
    return { ctx, reason: tight ? 'Strata KV 弹性；内存偏紧，KV 会溢到内存/硬盘（速度略降）' : 'Strata KV 弹性映射，按上限给上下文', expectedTps: estimateTps(history, ctx), tier: ctx >= 1048576 ? 'max' : 'reduced' }
  }
  const maxCtx = Math.max(MIN_CTX, Math.min(Number(cap) || 1048576, 1048576))
  const usableVram = Math.min(Number(totalVramMiB || 0) * VRAM_TARGET_PCT || Infinity, Number(availableVramMiB < 0 ? 0 : availableVramMiB))
  const vramForKv = Math.max(0, usableVram - Number(modelMiB || 0) - 2048)   // 2GB 余量给计算图/驱动
  const ramOk = Number(freeRamMiB) >= 6000

  // 从大到小试：显存够 + 内存够 + 历史里没有「这个 ctx 速度不达标」的记录
  const slow = new Set((history ?? []).filter((h) => h && h.tps !== null && Number(h.tps) < MIN_TPS).map((h) => Number(h.ctx)))
  for (const ctx of [...CTX_STEPS].reverse()) {
    if (ctx > maxCtx) continue
    const kvNeeded = ctx * 0.011   // MiB/token 的粗估（int8 KV，约 11KB/token；实测 1M≈11GB）
    if (Number(totalVramMiB) > 0 && vramForKv < kvNeeded) continue
    if (!ramOk && ctx > MIN_CTX) continue
    if (slow.has(ctx)) continue
    const expectedTps = estimateTps(history, ctx)
    return { ctx, reason: `余量可容纳（显存可用 ${Math.round(vramForKv)}MiB 供 KV、内存可用 ${Math.round(Number(freeRamMiB))}MiB）`, expectedTps, tier: ctx === maxCtx ? 'max' : 'reduced' }
  }
  // 连 128K 都不满足：仍然给 128K，但明确说明「超了也别再降」
  return { ctx: MIN_CTX, reason: '余量不足以支撑更大上下文，按用户规矩保底 128K（引擎会自行溢出到内存/硬盘）', expectedTps: estimateTps(history, MIN_CTX), tier: 'floor' }
}

function estimateTps(history, ctx) {
  const withTps = (history ?? []).filter((h) => h && h.tps !== null)
  if (withTps.length === 0) return null
  const exact = withTps.find((h) => Number(h.ctx) === Number(ctx))
  if (exact) return Number(exact.tps)
  // 就近取：按 ctx 比例缩放（假设 KV 变大只带来轻微掉速）
  const nearest = withTps.reduce((best, h) => (Math.abs(Number(h.ctx) - ctx) < Math.abs(Number(best.ctx) - ctx) ? h : best), withTps[0])
  const ratio = Math.sqrt(Number(ctx) / Number(nearest.ctx))
  return Math.round((Number(nearest.tps) / ratio) * 10) / 10
}

/** 是否需要因为「余量变化」重启模型（返回 true/false + 原因）。 */
export function shouldRetune({ currentCtx, desiredCtx }) {
  if (!Number.isFinite(currentCtx) || !Number.isFinite(desiredCtx)) return { retune: false, reason: 'ctx 无效' }
  if (desiredCtx >= currentCtx * 2 && desiredCtx > currentCtx) return { retune: true, reason: `余量变大（${currentCtx} → ${desiredCtx}）` }
  if (desiredCtx <= currentCtx / 2 && desiredCtx < currentCtx) return { retune: true, reason: `余量变小（${currentCtx} → ${desiredCtx}）` }
  return { retune: false, reason: '当前档位合适' }
}
