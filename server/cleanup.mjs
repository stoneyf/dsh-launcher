/**
 * 5.4.46（2026-12-13）：硬盘紧张时的安全清理。
 *
 * 用户要求：「硬盘警戒线 30GB；提示之后呢？你自己想个办法」——只弹横幅没用，
 * 超线要自己动手把**确定可以删的东西**清掉。
 *
 * 只碰这几类（都在 D:\dsh-launcher 内，且都是可再生/日志类）：
 *  1. `logs\*.log`：启动器/dsh/引擎日志里**超过 3 天**的（当前正在写的几个名字跳过）。
 *  2. `workspace\*.log / *.out.log / *.err.log / *.txt`：我调试时留下的临时输出，**超过 7 天**。
 *  3. `vendor\strata\data\components\.updates\partial\*`：Strata 更新残留分片，**超过 1 天**（更新器会重下）。
 *  4. `logs\bench\*.json` 里超过 60 天的旧测试记录（bench 表只显示最近，旧的可再生）。
 *
 * 绝不碰：models\、packs\、data\（会话/配置）、config\、gui\、server\、harness\、node_modules。
 * 每次清理返回删了多少 MB，写进 resmon.lastAction 给界面看。
 */
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const DAY = 24 * 60 * 60 * 1000
/** 正在写入的日志名（别删，否则 handle 写空） */
const LIVE_LOGS = new Set(['launcher.log', 'dsh.out.log', 'dsh.err.log', 'llm.out.log', 'llm.err.log', 'electron.log', 'downloads.log'])

function pruneDir(dir, { maxAgeMs, keep = new Set(), filter = () => true, limit = 0 } = {}) {
  const out = { removed: 0, freedMB: 0, names: [] }
  if (!existsSync(dir)) return out
  const now = Date.now()
  let list
  try { list = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const ent of list) {
    if (!ent.isFile()) continue
    if (keep.has(ent.name)) continue
    if (!filter(ent.name)) continue
    const p = join(dir, ent.name)
    let st
    try { st = statSync(p) } catch { continue }
    if (now - st.mtimeMs < maxAgeMs) continue
    try {
      unlinkSync(p)
      out.removed += 1
      out.freedMB += st.size / 1048576
      out.names.push(ent.name)
    } catch { /* 占用中/权限不够就跳过 */ }
    if (limit > 0 && out.removed >= limit) break
  }
  return out
}

/**
 * 跑一次安全清理。返回 { ok, freedMB, removed, details }。
 * @param {{ root: string, logsDir: string, workspaceDir: string, strataComponents?: string }} paths
 */
export function safeCleanup({ root, logsDir, workspaceDir, strataComponents = null }) {
  const details = []
  const add = (label, r) => {
    if (r.removed > 0) details.push(`${label} 删 ${r.removed} 个（${r.freedMB.toFixed(1)}MB）`)
    return r
  }
  let freed = 0
  let removed = 0
  try {
    const r = add('旧日志', pruneDir(logsDir, { maxAgeMs: 3 * DAY, keep: LIVE_LOGS, filter: (n) => n.endsWith('.log') }))
    freed += r.freedMB; removed += r.removed
  } catch { /* 忽略 */ }
  try {
    const r = add('bench 旧记录', pruneDir(join(logsDir, 'bench'), { maxAgeMs: 60 * DAY, filter: (n) => n.endsWith('.json') }))
    freed += r.freedMB; removed += r.removed
  } catch { /* 忽略 */ }
  try {
    const r = add('临时输出', pruneDir(workspaceDir, { maxAgeMs: 7 * DAY, filter: (n) => /\.(log|out|err|txt)$/i.test(n) }))
    freed += r.freedMB; removed += r.removed
  } catch { /* 忽略 */ }
  try {
    if (strataComponents !== null) {
      const r = add('Strata 更新分片', pruneDir(join(strataComponents, '.updates', 'partial'), { maxAgeMs: 1 * DAY, filter: (n) => n.endsWith('.part') }))
      freed += r.freedMB; removed += r.removed
    }
  } catch { /* 忽略 */ }
  return { ok: true, freedMB: Math.round(freed * 10) / 10, removed, details, at: new Date().toISOString(), root }
}
