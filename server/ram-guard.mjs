/**
 * 5.4.47（2026-12-13）：**resident 模式守卫**。
 *
 * 背景（用户原话「今天内存不就顶着100%一直运行了好久吗？」）：Strata 的
 * `--resident-experts` 会把显存放不下的专家层用 VirtualLock 锁死在内存（实测锁 17.8GB），
 * 32GB 的机器上系统可用内存会掉到 1GB 以下，长时间 100% —— 整机变慢、dsh 可能被系统回收。
 *
 * 规矩：**本机（内存 < 40GB）不允许 resident 模式**，启动前自动降级成 `--mmap-experts`
 * （页缓存可回收），并写一条日志说明改了什么。用户仍可在内存更大的机器上手工用 resident。
 *
 * 只在启动 Strata 引擎前调用；改的是该模型的运行配置 JSON（不碰 models/packs）。
 */
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { totalmem } from 'node:os'
import { STRATA_INSTALL } from './core.mjs'

const RAM_GUARD_GB = 40

/** 返回 { changed, reason, before, after }；异常不抛出（不能因此挡住宿主启动）。 */
export function guardResidentExperts(id, { log = () => {} } = {}) {
  const out = { changed: false, reason: '', before: null, after: null }
  const totalGB = totalmem() / 1073741824
  if (totalGB >= RAM_GUARD_GB) { out.reason = `内存 ${totalGB.toFixed(0)}GB ≥ ${RAM_GUARD_GB}GB，允许 resident`; return out }
  const file = join(STRATA_INSTALL, `strata-${String(id).trim().toLowerCase()}.json`)
  let cfg = null
  try { cfg = JSON.parse(readFileSync(file, 'utf8')) } catch { out.reason = '读不到运行配置'; return out }
  const args = Array.isArray(cfg.args) ? cfg.args : null
  if (args === null) { out.reason = '配置里没有 args'; return out }
  const hasResident = args.includes('--resident-experts')
  if (!hasResident) { out.reason = '未使用 resident 模式'; return out }

  const before = args.join(' ')
  const next = []
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (a === '--resident-experts') continue
    if (a === '--resident-budget-gib') { i += 1; continue }   // 连同它的值一起扔掉
    next.push(a)
  }
  if (!next.includes('--mmap-experts')) next.push('--mmap-experts')
  try {
    copyFileSync(file, `${file}.bak-resident-guard`)
    cfg.args = next
    if (Array.isArray(cfg.args_written)) cfg.args_written = [...next]
    if (Array.isArray(cfg.args_derived)) cfg.args_derived = [...next]
    writeFileSync(file, JSON.stringify(cfg, null, 1), 'utf8')
  } catch (e) {
    out.reason = `写配置失败：${e?.message ?? e}`
    return out
  }
  out.changed = true
  out.reason = `内存 ${totalGB.toFixed(0)}GB < ${RAM_GUARD_GB}GB：resident 模式会把专家锁进内存（今天 100% 的元凶），已自动改成 mmap`
  out.before = before
  out.after = next.join(' ')
  log('[ram-guard] ' + out.reason)
  return out
}
