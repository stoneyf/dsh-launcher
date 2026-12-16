/**
 * 5.1.4 资源监控（显存 / 内存）——用户要求「启动器要监控显存和内存占用情况，
 * 不能任由显存内存爆满，至少要警告提示；可以考虑显存满了自动卸载到内存」。
 *
 * 设计：
 *  - 每 10s 采一次：显存（nvidia-smi force）+ 内存（os.freemem，开销为 0，不 spawn 子进程）
 *  - 分级：ok → warn（接近满）→ critical（已经满）
 *      显存：>= RESMON_VRAM_WARN（默认 95）% 连续 2 次 → warn；>= 98% 连续 3 次 → critical
 *      内存：可用 < 1536MiB 连续 2 次 → warn；< 800MiB 连续 3 次 → critical
 *  - critical 且 LLM_AUTO_UNLOAD=1 → 调 unloadLoaded() 卸载 router 里已加载的模型（5 分钟冷却）
 *  - 结果可通过 getResMon() 读，或订阅 resMonEvents 的 'warn' 事件（SSE 转发给 GUI）
 *
 * 为什么不碰 pagefile：换页是 Windows 自己管的，我们只能提示「内存不够」并给动作建议。
 */
import { EventEmitter } from 'node:events'
import { freemem, totalmem } from 'node:os'
import { statfsSync } from 'node:fs'
import { readConfig } from './core.mjs'
import { gpuInfo } from './gpu.mjs'

export const resMonEvents = new EventEmitter()

const SAMPLE_MS = 10000
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d }
const VRAM_WARN_PCT = num(process.env.RESMON_VRAM_WARN_PCT, 95)
const VRAM_CRIT_PCT = 98
const RAM_WARN_MIB = 1536
const RAM_CRIT_MIB = 800
// 2026-12-13 用户要求：显存/内存警戒线 95%，硬盘警戒线 30GB（低于这个电脑明显变慢）
const DISK_WARN_FREE_GB = num(process.env.RESMON_DISK_WARN_GB, 30)
const DISK_CRIT_FREE_GB = num(process.env.RESMON_DISK_CRIT_GB, 10)
const DISK_DRIVES = (() => {
  const sys = String(process.env.SystemDrive || 'C:').replace(/\\+$/, '')
  return ['D:', sys === 'D:' ? 'C:' : sys]
})()
const WARN_STREAK = 2
const CRIT_STREAK = 3
const UNLOAD_COOLDOWN_MS = 5 * 60 * 1000

/** 最近一次采样结果（/api/status 与 GUI 轮询直接读这个，不再额外 spawn）。 */
let state = {
  ok: true,
  level: 'ok',
  at: null,
  vram: { usedMiB: null, totalMiB: null, pct: null, available: false },
  ram: { availableMiB: null, totalMiB: null },
  disk: { drives: [], minFreeGB: null, level: 'ok' },
  message: '',
  streak: { vram: 0, ram: 0 },
  lastAction: null,
  lastActionAt: null,
}

let timer = null
let warningStreak = 0
let unloading = false

function miB(bytes) { return Math.round(bytes / 1048576) }

/** 采一次并更新分级。返回新状态。 */
export async function sampleOnce() {
  let gpu = null
  try { gpu = await gpuInfo(true) } catch { /* 没显卡或 nvidia-smi 不可用 */ }
  const vram = {
    available: gpu?.available === true,
    usedMiB: gpu?.available ? gpu.usedMiB : null,
    totalMiB: gpu?.available ? gpu.totalMiB : null,
    pct: gpu?.available && gpu.totalMiB ? gpu.usedMiB / gpu.totalMiB : null,
  }
  const ram = { availableMiB: miB(freemem()), totalMiB: miB(totalmem()) }

  // 硬盘：低于 30GB 可用就警告（10GB 以下算严重）——实测磁盘将满时整机明显变慢
  const diskDrives = []
  for (const d of DISK_DRIVES) {
    try {
      const s = statfsSync(d + '\\')
      const freeGB = (s.bsize * s.bavail) / 1073741824
      const totalGB = (s.bsize * s.blocks) / 1073741824
      diskDrives.push({ drive: d, freeGB: Math.round(freeGB * 10) / 10, totalGB: Math.round(totalGB), level: freeGB < DISK_CRIT_FREE_GB ? 'critical' : freeGB < DISK_WARN_FREE_GB ? 'warn' : 'ok' })
    } catch { /* 该盘读不到就跳过 */ }
  }
  const worstDisk = diskDrives.find((x) => x.level === 'critical') ?? diskDrives.find((x) => x.level === 'warn') ?? null
  const disk = { drives: diskDrives, minFreeGB: diskDrives.length ? Math.min(...diskDrives.map((x) => x.freeGB)) : null, level: worstDisk === null ? 'ok' : worstDisk.level }

  // 连续超阈计数：回到正常就清零（避免瞬时抖动触发误报）
  warningStreak = 0
  const vramHigh = vram.pct !== null && vram.pct * 100 >= VRAM_WARN_PCT
  const vramFull = vram.pct !== null && vram.pct * 100 >= VRAM_CRIT_PCT
  const ramLow = ram.availableMiB < RAM_WARN_MIB
  const ramFull = ram.availableMiB < RAM_CRIT_MIB

  state = {
    ...state,
    ok: true,
    at: new Date().toISOString(),
    vram,
    ram,
    disk,
  }
  if (vramHigh) state.streak.vram += 1
  else state.streak.vram = 0
  if (ramLow) state.streak.ram += 1
  else state.streak.ram = 0

  const critVram = vramFull && state.streak.vram >= CRIT_STREAK
  const critRam = ramFull && state.streak.ram >= CRIT_STREAK
  const warnVram = vramHigh && state.streak.vram >= WARN_STREAK
  const warnRam = ramLow && state.streak.ram >= WARN_STREAK

  if (critVram || critRam || disk.level === 'critical') {
    state.level = 'critical'
    state.message = critVram
      ? `显存已满（${Math.round(vram.pct * 100)}%，剩 ${vram.totalMiB - vram.usedMiB}MiB）——本地模型可能开始换页掉速`
      : critRam
        ? `内存已耗尽（可用 ${ram.availableMiB}MiB）——系统可能开始换页到硬盘`
        : `硬盘空间严重不足（${worstDisk.drive} 剩 ${worstDisk.freeGB}GB）——整机会明显变慢`
  } else if (warnVram || warnRam || disk.level === 'warn') {
    state.level = 'warn'
    state.message = warnVram
      ? `显存紧张（${Math.round(vram.pct * 100)}%，剩 ${vram.totalMiB - vram.usedMiB}MiB）`
      : warnRam
        ? `内存紧张（可用 ${ram.availableMiB}MiB）`
        : `硬盘剩余不足 ${DISK_WARN_FREE_GB}GB（${worstDisk.drive} 剩 ${worstDisk.freeGB}GB）——建议清理`
  } else {
    state.level = 'ok'
    state.message = ''
    // 【5.1.4 修】这里**不能**把 streak 清零：warnVram 需要连续 2 次才成立，
    // 若 level 还是 ok 就清零，streak 永远到不了 2（第一次变 warn 的 4 次采样实测卡在 0）。
    // streak 由上面的「条件不成立就清零」负责，这里保持原样即可。
  }

  if (state.level !== 'ok') {
    resMonEvents.emit('warn', { level: state.level, message: state.message, vram, ram, disk, at: state.at })
  }
  // 5.4.46 自愈：只提示不够，超线就自己处置（有冷却，避免来回折腾）
  if (state.level !== 'ok' && remedyImpl !== null && !remedyBusy && Date.now() - lastRemedyAt > REMEDY_COOLDOWN_MS) {
    const pressure = state.level
    const diskLow = disk.level !== 'ok'
    remedyBusy = true
    lastRemedyAt = Date.now()
    try {
      const actions = []
      if (pressure === 'critical' && typeof remedyImpl.stopLocal === 'function') {
        const r = await remedyImpl.stopLocal().catch((e) => ({ ok: false, error: e?.message ?? String(e) }))
        actions.push({ what: 'stop-local', ...r })
      }
      if (diskLow && typeof remedyImpl.cleanDisk === 'function') {
        const r = await remedyImpl.cleanDisk().catch((e) => ({ ok: false, error: e?.message ?? String(e) }))
        actions.push({ what: 'clean-disk', ...r })
        if (r.ok === true) state.message = state.message + '（已自动清理 ' + r.freedMB + 'MB）'
      }
      if (actions.length > 0) {
        state.lastAction = actions
        state.lastActionAt = new Date().toISOString()
      }
    } finally {
      remedyBusy = false
    }
  }

  // 5.1.5：MoE 自动卸专家层 —— LLM_CPU_MOE='auto' 且显存连续 ≥95% 时把层数 +1（重启模型生效）
  if (String(readConfig().LLM_CPU_MOE ?? '').trim().toLowerCase() === 'auto') {
    const vramOver95 = vram.pct !== null && vram.pct >= 0.95
    autoMoeStreak = vramOver95 ? autoMoeStreak + 1 : 0
    if (autoMoeStreak >= AUTO_MOE_STREAK && Date.now() - autoMoeLastAt > AUTO_MOE_COOLDOWN_MS) {
      autoMoeLastAt = Date.now()
      state.lastAction = await autoMoeEnforce()
      state.lastActionAt = new Date().toISOString()
    }
  } else {
    autoMoeStreak = 0
  }

  // 严重 + 用户开了自动卸载 → 卸载 router 里已加载的模型（显存立刻回落）
  if (state.level === 'critical' && String(readConfig().LLM_AUTO_UNLOAD ?? '').trim() === '1') {
    const last = state.lastActionAt ? Date.now() - Date.parse(state.lastActionAt) : Infinity
    if (!unloading && last > UNLOAD_COOLDOWN_MS) {
      unloading = true
      state.lastActionAt = new Date().toISOString()
      try {
        const r = await autoUnload()
        state.lastAction = r
      } catch (e) {
        state.lastAction = { ok: false, error: e.message }
      } finally {
        unloading = false
      }
    }
  }
  return state
}

/** 5.4.46：自愈实现（由 main.mjs 注入）。
 *  - stopLocal：显存/内存告急时停掉本地模型（插件会在需要时自己重载）。
 *  - cleanDisk：硬盘低于警戒线时做一次安全清理。 */
let remedyImpl = null
export function setRemedyImpl(fn) { remedyImpl = fn }
const REMEDY_COOLDOWN_MS = 10 * 60 * 1000
let lastRemedyAt = 0
let remedyBusy = false

/** 自动卸载：由 main.mjs 注入（services.routerModels/routerUnloadModel）。
 *  未注入时只警告不动作（默认行为）。 */
let unloadImpl = null
export function setUnloadImpl(fn) { unloadImpl = fn }

/** 5.1.5：MoE「自动卸专家层」的执行器（由 main.mjs 注入：算层数 + 重启本地模型）。
 *  用户要求「显存超 95% 时自动把专家层卸到内存，保证低于 95%」——层数只能在加载时定，
 *  所以这里做的是「检测到持续超线 → 把该模型的自动层数 +1 → 重启本地模型（下次加载生效）」。 */
let enforceImpl = null
export function setEnforceImpl(fn) { enforceImpl = fn }
const AUTO_MOE_STREAK = 3            // 连续 3 次（约 30s）≥95% 才动手，避免抖动
const AUTO_MOE_COOLDOWN_MS = 3 * 60 * 1000
let autoMoeStreak = 0
let autoMoeLastAt = 0
let autoMoeBusy = false

async function autoMoeEnforce() {
  if (!enforceImpl) return { ok: false, reason: '未注入执行器' }
  if (autoMoeBusy) return { ok: false, reason: '正在执行' }
  autoMoeBusy = true
  try {
    // 把实测显存一起传出去：执行器据此算出「还差几层」而不是盲目 +1（一次就能收敛）
    const r = await enforceImpl({
      usedMiB: state.vram?.usedMiB ?? null,
      totalMiB: state.vram?.totalMiB ?? null,
      pct: state.vram?.pct ?? null,
    })
    resMonEvents.emit('action', { action: 'auto-moe', ...r, at: new Date().toISOString() })
    return r
  } catch (e) {
    return { ok: false, error: e.message }
  } finally {
    autoMoeBusy = false
  }
}

async function autoUnload() {
  if (!unloadImpl) return { ok: false, error: '未启用（LLM_AUTO_UNLOAD 需要启动器注入卸载实现）' }
  const r = await unloadImpl()
  resMonEvents.emit('action', { action: 'unload', ...r, at: new Date().toISOString() })
  return r
}

/** 采样循环（幂等）。 */
export function startResMon() {
  if (timer) return
  const tick = () => { sampleOnce().catch(() => { /* 采样失败不打断循环 */ }) }
  tick()
  timer = setInterval(tick, SAMPLE_MS)
  if (timer.unref) timer.unref()
}

export function stopResMon() {
  if (timer) { clearInterval(timer); timer = null }
}

export function getResMon() {
  return {
    ok: state.ok,
    level: state.level,
    at: state.at,
    vram: state.vram,
    ram: state.ram,
    disk: state.disk,
    message: state.message,
    lastAction: state.lastAction,
    lastActionAt: state.lastActionAt,
    thresholds: { vramWarnPct: VRAM_WARN_PCT, vramCritPct: VRAM_CRIT_PCT, ramWarnMiB: RAM_WARN_MIB, ramCritMiB: RAM_CRIT_MIB, diskWarnFreeGB: DISK_WARN_FREE_GB, diskCritFreeGB: DISK_CRIT_FREE_GB },
  }
}
