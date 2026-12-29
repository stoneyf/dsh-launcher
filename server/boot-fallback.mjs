// 5.4.75 保底引导（fallback boot）：启动器 server 起不来时的最后一道保险。
// 目标：不依赖 server 的任何模块，把 dsh 拉起来——dsh 活着，agent 就能接着修启动器。
//
// 设计（对应用户原话「最恶劣的情况就是启动器彻底坏了没救了，他能自动把 dsh 相关依赖装完，
// 然后启动 dsh，dsh 可以继续修启动器」）：
//   1. 最小依赖装齐：profile 的 node_modules 缺包时跑一次 dsh plugin install（幂等）；
//   2. dsh 本体坏了（bin.js 语法错/缺失/启动即退）→ npm 重装 harness 再试；
//   3. 拉起 dsh：直接用 runtime\node\node.exe 跑 harness 的 bin.js web，端口用备用口；
//   4. 全程只写日志，不碰生产端口，不动生产配置。
//
// 触发方式：main.mjs 的顶层 import 失败 / startServer 抛异常时由外部脚本调用，
// 也可手动跑：node server\boot-fallback.mjs [--port 3099]
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, renameSync, rmSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import net from 'node:net'

const serverDir = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(process.env.DSH_LAUNCHER_ROOT || join(serverDir, '..'))
const DIRS = {
  config: join(ROOT, 'config'),
  data: join(ROOT, 'data'),
  logs: join(ROOT, 'logs'),
  harness: join(ROOT, 'harness'),
  runtimeNode: join(ROOT, 'runtime', 'node'),
  npmCache: join(ROOT, 'npm-cache'),
}
const FALLBACK_LOG = join(DIRS.logs, 'boot-fallback.log')

const log = (m) => {
  const s = new Date().toISOString() + ' ' + m
  try { appendFileSync(FALLBACK_LOG, s + '\n') } catch { /* ignore */ }
  console.log(s)
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

function readConfig() {
  const cfg = {}
  const f = join(DIRS.config, 'launcher.env')
  if (!existsSync(f)) return cfg
  for (const raw of readFileSync(f, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const i = line.indexOf('=')
    if (i <= 0) continue
    cfg[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return cfg
}

function portBusy(port, host = '127.0.0.1') {
  return new Promise((res) => {
    const s = net.connect({ host, port })
    let done = false
    const fin = (v) => { if (done) return; done = true; try { s.destroy() } catch {} res(v) }
    s.once('connect', () => fin(true)); s.once('error', () => fin(false)); s.setTimeout(1500, () => fin(false))
  })
}

/** 1) 最小依赖：profile 的 bundles 里有包在 node_modules 找不到 → 跑一次 install。 */
function ensureDeps() {
  const profile = join(DIRS.data, 'profiles', 'web')
  const pkgFile = join(profile, 'package.json')
  if (!existsSync(pkgFile)) return { ok: false, detail: 'profile package.json 不存在' }
  let pkg
  try { pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) } catch (e) { return { ok: false, detail: 'package.json 解析失败：' + e.message } }
  const bundles = pkg.dsh?.profile?.bundles ?? []
  const nodeExe = join(DIRS.runtimeNode, 'node.exe')
  const bin = join(DIRS.harness, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  if (!existsSync(bin)) return { ok: false, detail: 'dsh bin.js 不存在' }
  // 只查 profile 层插件（@deepseek-ai/* 内置包在 harness 的 node_modules 里，不用装）
  const missing = bundles.filter(b => {
    if (b.startsWith('@deepseek-ai/')) return false
    const seg = b.split('/')
    return !existsSync(join(profile, 'node_modules', ...seg, 'package.json'))
  })
  if (missing.length === 0) return { ok: true, detail: '依赖齐全', installed: [] }
  log(`[fallback] 缺 ${missing.length} 个依赖：${missing.join(', ')} → 跑 dsh plugin install`)
  const r = spawnSync(nodeExe, [bin, 'plugin', '--profile', 'web', 'install'], {
    cwd: profile, encoding: 'utf8', timeout: 600000, windowsHide: true,
    env: {
      ...process.env,
      DSH_HOME: DIRS.data,
      NPM_CONFIG_CACHE: DIRS.npmCache,
      PNPM_HOME: join(ROOT, 'vendor', 'pnpm-home'),
      COREPACK_HOME: join(ROOT, 'vendor', 'corepack-home'),
      PATH: `${DIRS.runtimeNode};${process.env.PATH ?? ''}`,
      // 5.4.75：pnpm 在非 TTY 下要删整个 node_modules 时会停下来问「确认吗」，
      //   没人应答就 abort（ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY）。
      //   保底引导是无人值守路径，必须显式 CI=true 让它直接确认。
      CI: 'true',
    },
  })
  const still = bundles.filter(b => {
    if (b.startsWith('@deepseek-ai/')) return false
    const seg = b.split('/')
    return !existsSync(join(profile, 'node_modules', ...seg, 'package.json'))
  })
  return { ok: still.length === 0, detail: `install 退出码 ${r.status}；仍缺 ${still.length} 个`, installed: missing, tail: `${r.stdout}\n${r.stderr}`.trim().slice(-400) }
}

/**
 * 1.5) dsh 本体坏了的自愈（5.4.75）：bin.js 语法错 / 关键文件缺失 / 启动即退，
 * 都意味着「dsh 代码坏」——启动器版本回滚救不了它（回滚的是启动器，不是 dsh），
 * 只能重装 harness。这里用 npm 把 @deepseek-ai/dsh 装进 staging，验证 --version
 * 通过后整目录替换 harness（旧的先改名留底，失败自动换回）。
 * @returns {{ ok: boolean, detail: string, reinstalled: boolean }}
 */
function ensureHarness() {
  const nodeExe = join(DIRS.runtimeNode, 'node.exe')
  const bin = join(DIRS.harness, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const pkgJson = join(DIRS.harness, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  // a) 文件齐不齐
  if (!existsSync(bin) || !existsSync(pkgJson)) {
    log('[fallback] dsh 本体缺失（bin.js/package.json 不在）→ npm 重装')
    return reinstallHarness()
  }
  // b) 版本能不能读出来（语法坏了这里就炸）
  let ver = null
  try {
    const r = spawnSync(nodeExe, [bin, '--version'], { cwd: DIRS.harness, encoding: 'utf8', timeout: 60000, windowsHide: true })
    if (r.status === 0) ver = (r.stdout || '').trim()
  } catch { /* 下面统一处理 */ }
  if (ver) return { ok: true, detail: `dsh 本体完好（${ver}）`, reinstalled: false }
  log('[fallback] dsh 本体坏了（--version 失败）→ npm 重装')
  return reinstallHarness()
}

/** npm 重装 harness：staging 安装 → 验证 → 替换（旧的留底，失败换回）。 */
function reinstallHarness() {
  const nodeExe = join(DIRS.runtimeNode, 'node.exe')
  const npm = join(DIRS.runtimeNode, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (!existsSync(npm)) return { ok: false, detail: '内置 npm 不存在，无法重装 harness', reinstalled: false }
  const staging = join(ROOT, 'harness-fallback-update')
  try {
    mkdirSync(staging, { recursive: true })
    writeFileSync(join(staging, 'package.json'), JSON.stringify({ name: 'dsh-fallback', version: '1.0.0', private: true, dependencies: { '@deepseek-ai/dsh': 'latest' } }, null, 2) + '\n')
    writeFileSync(join(staging, '.npmrc'), 'registry=https://registry.npmmirror.com/\naudit=false\nfund=false\npackage-lock=false\n')
    const r = spawnSync(nodeExe, [npm, 'install', '--no-audit', '--no-fund'], {
      cwd: staging, encoding: 'utf8', timeout: 900000, windowsHide: true,
      env: { ...process.env, NPM_CONFIG_CACHE: DIRS.npmCache, CI: 'true' },
    })
    if (r.status !== 0) return { ok: false, detail: `npm install 失败（退出码 ${r.status}）：${(r.stderr || r.stdout || '').trim().slice(-300)}`, reinstalled: false }
    const newBin = join(staging, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    if (!existsSync(newBin)) return { ok: false, detail: '安装完成但没有 dsh 入口', reinstalled: false }
    const v = spawnSync(nodeExe, [newBin, '--version'], { cwd: staging, encoding: 'utf8', timeout: 60000, windowsHide: true })
    if (v.status !== 0) return { ok: false, detail: `新装 dsh 验证失败：${(v.stderr || v.stdout || '').trim().slice(-200)}`, reinstalled: false }
    // 替换：旧 harness 改名留底 → staging 顶上 → 失败换回
    const stamp = Date.now()
    const oldName = join(ROOT, `harness-fallback-old-${stamp}`)
    try {
      if (existsSync(DIRS.harness)) renameSync(DIRS.harness, oldName)
      renameSync(staging, DIRS.harness)
    } catch (e) {
      try { if (existsSync(oldName) && !existsSync(DIRS.harness)) renameSync(oldName, DIRS.harness) } catch { /* 换回也失败就如实报 */ }
      return { ok: false, detail: `替换失败：${e.message}`, reinstalled: false }
    }
    return { ok: true, detail: `harness 已重装为 ${v.stdout.trim()}（旧版留底 ${oldName}）`, reinstalled: true, version: v.stdout.trim() }
  } catch (e) {
    return { ok: false, detail: `重装异常：${e.message}`, reinstalled: false }
  }
}

/** 2) 拉起 dsh（备用端口），返回子进程句柄与 url。 */
async function startDsh(port) {
  const cfg = readConfig()
  const host = cfg.DSH_HOST || '127.0.0.1'
  const bin = join(DIRS.harness, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const nodeExe = join(DIRS.runtimeNode, 'node.exe')
  const args = [bin, 'web', '--host', host, '--port', String(port), '--no-open']
  const env = {
    ...process.env,
    DSH_LAUNCHER_ROOT: ROOT,
    DSH_HOME: DIRS.data,
    DSH_AGENTS_HOME: join(DIRS.data, 'agents'),
    DSH_TELEMETRY_DISABLED: '1',
    NPM_CONFIG_CACHE: DIRS.npmCache,
    PNPM_HOME: join(ROOT, 'vendor', 'pnpm-home'),
    COREPACK_HOME: join(ROOT, 'vendor', 'corepack-home'),
    PATH: `${DIRS.runtimeNode};${process.env.PATH ?? ''}`,
  }
  mkdirSync(DIRS.logs, { recursive: true })
  const proc = spawn(nodeExe, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const out = []
  proc.stdout.on('data', d => out.push(String(d)))
  proc.stderr.on('data', d => out.push(String(d)))
  // 等端口有响应（dsh 先监听后加载模型，401 也算活着）
  const t0 = Date.now()
  while (Date.now() - t0 < 120000) {
    await sleep(2000)
    if (await portBusy(port, host)) {
      try {
        const r = await fetch(`http://${host}:${port}/`, { signal: AbortSignal.timeout(4000) })
        log(`[fallback] dsh 已监听 ${host}:${port}（HTTP ${r.status}），用时 ${Math.round((Date.now() - t0) / 1000)}s`)
        return { ok: true, proc, port, url: `http://${host}:${port}/`, log: out.join('').slice(-400) }
      } catch { /* 端口开着但还没响应，继续等 */ }
    }
    if (proc.exitCode !== null) break
  }
  return { ok: false, proc, port, url: null, log: out.join('').slice(-600) }
}

/** 主流程：装依赖 → 拉 dsh → 写一份「怎么连」的提示文件。 */
export async function bootFallback({ port = 0 } = {}) {
  log('=== boot-fallback start ===')
  const deps = ensureDeps()
  log(`[fallback] deps: ${deps.detail}`)
  if (!deps.ok) {
    writeFileSync(join(DIRS.logs, 'boot-fallback.result.json'), JSON.stringify({ at: new Date().toISOString(), ok: false, deps }, null, 2))
    return { ok: false, stage: 'deps', deps }
  }
  // dsh 本体坏了（启动器版本回滚救不了 dsh）→ 先重装 harness 再拉
  const harness = ensureHarness()
  log(`[fallback] harness: ${harness.detail}`)
  if (!harness.ok) {
    writeFileSync(join(DIRS.logs, 'boot-fallback.result.json'), JSON.stringify({ at: new Date().toISOString(), ok: false, stage: 'harness', deps, harness }, null, 2))
    return { ok: false, stage: 'harness', deps, harness }
  }
  const targetPort = port || Number(readConfig().DSH_PORT) || 3080
  // 备用端口被占就顺移，最多试 10 个
  let p = targetPort
  for (let i = 0; i < 10; i++) {
    if (!(await portBusy(p))) break
    p++
  }
  const started = await startDsh(p)
  const result = { at: new Date().toISOString(), ok: started.ok, stage: started.ok ? 'dsh' : 'dsh-failed', port: started.port, url: started.url, deps: { installed: deps.installed }, harness: { reinstalled: harness.reinstalled, detail: harness.detail }, log: started.log }
  writeFileSync(join(DIRS.logs, 'boot-fallback.result.json'), JSON.stringify(result, null, 2))
  log(`[fallback] ${started.ok ? 'dsh 已拉起：' + started.url : 'dsh 未拉起'}（端口 ${started.port}）`)
  log('=== boot-fallback end ===')
  return result
}

// 直接运行时：解析 --port 并执行
const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntry) {
  const arg = process.argv.find(a => a.startsWith('--port='))
  const port = arg ? Number(arg.slice('--port='.length)) : 0
  bootFallback({ port }).then(r => process.exit(r.ok ? 0 : 1))
}
