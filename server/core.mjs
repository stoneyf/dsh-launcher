/**
 * DSH 本地启动器 V3 后端 — 核心模块
 * 路径常量、launcher.env 读写、settings.yaml 片段同步、通用工具。
 * 零第三方依赖，仅使用 Node 内置模块。
 * V3 新增：DSH_LAUNCHER_ROOT 环境变量可覆盖根目录（测试用）；
 * 端口占用者查询（netstat）与等待端口释放，服务重启编排依赖。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import net from 'node:net'

export const LAUNCHER_VERSION = '5.4.80'

const serverDir = dirname(fileURLToPath(import.meta.url))
/** 根目录：默认取 server 上一级；DSH_LAUNCHER_ROOT 可覆盖（与传给 dsh 进程的同名变量一致，便于测试与外部发现）。 */
export const ROOT = resolve(process.env.DSH_LAUNCHER_ROOT || join(serverDir, '..'))

// 6.0：把启动器自带的 CLI 放到 PATH 最前面（pnpm 用于插件安装、bsk 用于 browser-skill 插件）。
// 不能再依赖 %APPDATA%\npm、%USERPROFILE%\.local\bin 里的全局副本——C 盘一被清理，
// 「装插件」「浏览器工具」就全废，且报错很难懂（spawn pnpm ENOENT / spawn bsk ENOENT）。
for (const cliDir of [join(ROOT, 'vendor', 'bin'), join(ROOT, 'vendor', 'pnpm', 'node_modules', '.bin'), join(ROOT, 'vendor', 'pnpm')]) {
  if (existsSync(cliDir)) process.env.PATH = `${cliDir};${process.env.PATH ?? ''}`
}

// 6.1：插件自己的「用户级状态目录」也收进启动器，否则默认会写 C:\Users\<用户>\
//   meow-memory → ~/.dsh-meow（原生支持 MEOW_MEMORY_HOME）
//   browser-skill 的 bsk → ~/.bsk（原生支持 BSK_HOME）
//   modlens → ~/.modlens（原生没有覆盖变量，插件代码已按 MODLENS_HOME 打了小补丁）
for (const [name, sub] of [['MEOW_MEMORY_HOME', 'storages/meow-memory'], ['BSK_HOME', 'bsk'], ['MODLENS_HOME', 'modlens']]) {
  if (!process.env[name]) process.env[name] = join(ROOT, 'data', ...sub.split('/'))
}

/** 6.2：确保 browser-skill 的 bsk daemon 在跑。
 *  bsk daemon 必须跑在「不是 agent 命令 Job」的宿主里，否则 detach 会被 Job Object 拒绝（os error 5），
 *  所以由 Windows 计划任务 "DSH bsk Daemon"（ONLOGON）托管；启动器启动时顺手 Run 一次，
 *  已在跑时 bsk 会自己抢锁失败退出，不会起第二份。找不到任务就静默跳过。 */
export function ensureBskDaemon() {
  try {
    const task = 'DSH bsk Daemon'
    const bsk = join(ROOT, 'vendor', 'bin', 'bsk.exe')
    if (!existsSync(bsk)) return false
    const bat = join(ROOT, 'scripts', 'bsk-daemon.cmd')
    if (!existsSync(bat)) {
      mkdirSync(dirname(bat), { recursive: true })
      writeFileSync(bat, [
        '@echo off',
        `set BSK_HOME=${join(ROOT, 'data', 'bsk')}`,
        `"${bsk}" daemon start --foreground`,
        '',
      ].join('\r\n'), 'ascii')
    }
    const q = spawnSync('schtasks', ['/Query', '/TN', task], { windowsHide: true, timeout: 10000 })
    if (q.status !== 0) {
      spawnSync('schtasks', ['/Create', '/TN', task, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F', '/TR', `"${bat}"`], { windowsHide: true, timeout: 15000 })
    }
    spawnSync('schtasks', ['/Run', '/TN', task], { windowsHide: true, timeout: 10000 })
    return true
  } catch { return false }
}

export const DIRS = {
  root: ROOT,
  config: join(ROOT, 'config'),
  data: join(ROOT, 'data'),
  logs: join(ROOT, 'logs'),
  models: join(ROOT, 'models'),
  harness: join(ROOT, 'harness'),
  llm: join(ROOT, 'llm'),
  runtimeNode: join(ROOT, 'runtime', 'node'),
  gui: join(ROOT, 'gui'),
  tarballs: join(ROOT, 'vendor', 'tarballs'),
  npmCache: join(ROOT, 'npm-cache'),
}

export const CONFIG_FILE = join(DIRS.config, 'launcher.env')
export const SETTINGS_FILE = join(DIRS.data, 'settings.yaml')

// ---------- Strata 推理引擎（5.1.9：作为「可切换的本地推理引擎」，不只在参数测试里用） ----------
/** Strata 安装根目录（STRATA_HOME 可覆盖）。CLI 入口是 control\bin\strata.cmd。
 *  6.0：优先用启动器自带的 vendor\strata\app（2026-12-10 起依赖一律放启动器文件夹内，
 *  不再依赖 %LOCALAPPDATA%\Programs\Strata——C 盘一被清理启动器就认不到引擎）。 */
const STRATA_VENDOR_APP = join(ROOT, 'vendor', 'strata', 'app')
const STRATA_VENDOR_COMPONENTS = join(ROOT, 'vendor', 'strata', 'data', 'components')
export const STRATA_HOME = process.env.STRATA_HOME
  || (existsSync(join(STRATA_VENDOR_APP, 'control', 'bin', 'strata.cmd'))
    ? STRATA_VENDOR_APP
    : join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE ?? '', 'AppData', 'Local'), 'Programs', 'Strata'))
export const STRATA_CMD = join(STRATA_HOME, 'control', 'bin', 'strata.cmd')
/** Strata 的「用户数据」根（它把 launch/runtime 日志写死在 %LOCALAPPDATA%\Strata，没有配置项）。
 *  2026-12-11：spawn strata 时把 LOCALAPPDATA 指到这里，C 盘不再被写。
 *  只覆盖 strata 子进程——启动器自身进程的 LOCALAPPDATA 不动（会影响 dsh / 插件缓存）。 */
export const STRATA_LOCALAPPDATA = process.env.STRATA_LOCALAPPDATA || join(ROOT, 'vendor', 'strata', 'data', 'localappdata')
try { mkdirSync(STRATA_LOCALAPPDATA, { recursive: true }) } catch { /* 建不出来就交给原路径 */ }
/** strata 子进程的环境：LOCALAPPDATA 指向启动器内目录，其余沿用当前环境。 */
export function strataEnv(extra) {
  return { ...process.env, LOCALAPPDATA: STRATA_LOCALAPPDATA, ...(extra || {}) }
}
// 组件目录（control/引擎/python）也从启动器目录读：子进程继承 process.env，strata.py 认 STRATA_COMPONENTS_DIR。
if (!process.env.STRATA_COMPONENTS_DIR && existsSync(STRATA_VENDOR_COMPONENTS)) {
  process.env.STRATA_COMPONENTS_DIR = STRATA_VENDOR_COMPONENTS
}
// CUDA JIT 缓存目录（2026-12-10 定位 Strata 秒崩的元凶）：
//   Strata 的引擎是 portable 构建（BUILD.json ptx:true），每次启动要为 RTX 5090 现场 JIT 编译内核，
//   默认缓存在 %LOCALAPPDATA%\NVIDIA\ComputeCache（C 盘）。C 盘被清理后该目录不存在，引擎每次重新编译，
//   实测直接 0xC0000005 崩在 nvcuda64.dll（固定偏移）；把 CUDA_CACHE_PATH 指到启动器内可写目录后一次就起。
//   注意：必须在启动器进程里设置——strata 子进程继承 process.env（services.mjs 里 env: {...process.env}）。
{
  const cudaCache = join(DIRS.data, 'cuda-cache')
  try { mkdirSync(cudaCache, { recursive: true }) } catch { /* 占位失败就交给系统默认 */ }
  if (!process.env.CUDA_CACHE_PATH) process.env.CUDA_CACHE_PATH = cudaCache
  if (!process.env.CUDA_CACHE_MAXSIZE) process.env.CUDA_CACHE_MAXSIZE = '6442450944'
}
/** Strata 的模型数据目录（pack/PLE/视觉都在这），默认 D:\Strata-data。 */
export const STRATA_DATA = process.env.STRATA_DATA || join(ROOT, 'models', 'strata')
export function strataInstalled() { return existsSync(STRATA_CMD) }

/** 已安装的 Strata 模型（`strata models list`）：[{id, state}]。state=present 才可用。 */
export function strataModelList() {
  // 5.4.69：口径与 basaltModelList 对齐——「磁盘上有模型」即 present（用户 2026-12-25 规矩：
  //   llama/strata/basalt 三引擎同等对待；引擎切换只改「未运行」标签）。
  //   旧版走 strata CLI 的 registry：registry 与目录脱节（4 个变体全报 missing_or_invalid，
  //   而真实目录 models\strata\models\qwen4-35b-a3b 不在 registry 里），解析正则又只认旧词汇
  //   present|missing|partial，空清单导致 local-strata 不挂载、模型下拉里 Strata 整组消失。
  //   现改为扫 models\ 与 custom\ 目录：子目录内含 *.strata 即 present。
  const out = []
  for (const sub of ['models', 'custom']) {
    let ents
    try { ents = readdirSync(join(DIRS.models, 'strata', sub), { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      if (!e.isDirectory()) continue
      let has = false
      try { has = readdirSync(join(DIRS.models, 'strata', sub, e.name)).some(f => /\.strata$/i.test(f)) } catch { has = false }
      if (has) out.push({ id: e.name, state: 'present' })
    }
  }
  return out
}

// ---------- Basalt 推理引擎（6.x：Blackwell 专用本地引擎，.basalt 单文件模型） ----------
/** Basalt 安装根（vendor\basalt\app，可用 BASALT_HOME 覆盖）。入口 bin\basalt.exe，Python 服务在 .venv。 */
export const BASALT_HOME = process.env.BASALT_HOME || join(ROOT, 'vendor', 'basalt', 'app')
export const BASALT_EXE = join(BASALT_HOME, 'bin', 'basalt.exe')
export const BASALT_DIR = join(DIRS.models, 'basalt')
/** Basalt 的数据/缓存目录。引擎日志默认写 ~/.cache/basalt——子进程把 HOME/USERPROFILE 指到这里，不写 C 盘。 */
export const BASALT_DATA = process.env.BASALT_DATA || join(ROOT, 'vendor', 'basalt', 'data')
export function basaltInstalled() {
  return existsSync(BASALT_EXE) && existsSync(join(BASALT_HOME, '.venv', 'Scripts', 'python.exe'))
}
/** Basalt 子进程环境：缓存/日志落在启动器目录内（与 Strata 的 LOCALAPPDATA 同理）。 */
export function basaltEnv(extra) {
  const home = join(BASALT_DATA, 'home')
  try { mkdirSync(home, { recursive: true }) } catch { /* 建不出来就交给默认 */ }
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CACHE_HOME: join(home, '.cache'),
    ...(extra || {}),
  }
}
/** models\basalt 下已装模型：[{id, fileName, path, size, state}]，id = 文件名去 .basalt。 */
export function basaltModelList() {
  try {
    return readdirSync(BASALT_DIR, { withFileTypes: true })
      .filter(e => e.isFile() && /\.basalt$/i.test(e.name))
      .map(e => e.name)
      .sort((a, b) => a.localeCompare(b))
      .map(n => {
        const p = join(BASALT_DIR, n)
        let size = 0
        try { size = statSync(p).size } catch { /* 忽略 */ }
        return { id: n.replace(/\.basalt$/i, ''), fileName: n, path: p, size, state: 'present' }
      })
  } catch { return [] }
}
/** Basalt 下当前选的模型（BASALT_MODEL 优先，否则第一个已装模型）。 */
export function basaltModelId() {
  const list = basaltModelList()
  if (!list.length) return null
  const want = String(readConfig().BASALT_MODEL ?? '').trim().toLowerCase()
  return list.find(m => m.id.toLowerCase() === want || m.fileName.toLowerCase() === want) ?? list[0]
}

/** 5.4.71：引擎注册表（单一真相源）——dsh-tasks 面板的切换候选与 switchEngine 白名单
 *  都经 /api/status 的 engines 字段读它；将来加引擎只在这里加一条（startLlm 分支已存在），
 *  dsh-tasks 不再需要跟着改。 */
export function engineRegistry() {
  const out = []
  const lm = String(readConfig().LLM_MODEL ?? '').trim()
  const llamaId = lm ? basename(lm).replace(/\.gguf$/i, '') : null
  if (llamaId) out.push({ id: 'llamacpp', label: 'llama.cpp', model: llamaId })
  const sm = strataModelId()
  if (sm !== null && sm !== undefined) out.push({ id: 'strata', label: 'Strata', model: String(sm.id ?? sm) })
  const bm = basaltModelId()
  if (bm !== null && bm !== undefined) out.push({ id: 'basalt', label: 'Basalt', model: String(bm.id ?? bm) })
  return out
}
/** Basalt 各模型族原生上下文上限（来自 Basalt 0.10.0 docs/models/index.md）。
 *  0 = 让模型包自己决定（GLM-5.3-Flash 这类「context 跟包走」的 / 不认识的模型）。 */
export function basaltNativeContext(name) {
  const s = String(name ?? '').toLowerCase()
  if (!s) return 0
  if (/qwen4|qwen-4|qwen4exp/.test(s)) return 1048576
  if (/flash-next|flash_next|qwen3[._-]?8.*flash/.test(s)) return 262144
  if (/qwen3[._-]?6|qwen36/.test(s)) return 262144
  if (/27b|qwen3[._-]?8|qwen38/.test(s)) return 262144
  if (/gemma/.test(s)) return 262144
  if (/deepseek|hy4|inkling|ernie|mistral|muse|glimmer/.test(s)) return 1048576
  if (/glm/.test(s)) return 0
  if (/qwen/.test(s)) return 262144
  return 0
}
/** Basalt 模型的上下文：取 LLM_CTX（数字）/ LLM_CTX_CAP（auto，默认 128K），再按模型族上限夹住。 */
export function basaltCtxFor(name) {
  const cfg = readConfig()
  const raw = String(cfg.LLM_CTX ?? '').trim()
  const cap = Number(cfg.LLM_CTX_CAP) || 0
  const want = raw !== '' && raw.toLowerCase() !== 'auto' ? (Number(raw) || 131072) : (cap > 0 ? cap : 131072)
  const max = basaltNativeContext(name)
  return Math.max(2048, max > 0 ? Math.min(want, max) : want)
}
/** Basalt KV 缓存格式（auto = 支持 int8 的族用 int8，其余交给模型默认；可用 BASALT_KV 显式覆盖）。 */
export function basaltKvFor(name) {
  const s = String(name ?? '').toLowerCase()
  const cfg = readConfig()
  const ask = String(cfg.BASALT_KV ?? '').trim().toLowerCase()
  if (ask && ask !== 'auto') return ask
  if (/qwen4|qwen-4|qwen3[._-]?8|qwen38|qwen3[._-]?6|qwen36|inkling|mistral|muse|glimmer/.test(s)) return 'int8'
  return ''
}
/** Basalt 图片输入模式：默认 dynamic（在看图时借专家缓存槽位，不常驻显存）；BASALT_VISION=off 可关。 */
export function basaltVisionMode(name) {
  const s = String(name ?? '').toLowerCase()
  const v = String(readConfig().BASALT_VISION ?? 'dynamic').trim().toLowerCase()
  if (!v || v === '0' || v === 'false' || v === 'off') return ''
  if (/ernie|glm/.test(s)) return ''
  if (v === 'cpu' || v === 'gpu') return v
  return 'dynamic'
}
/** 5.4.80：Basalt 各模型族的推理档位菜单（/v1/models 的 reasoning.supported_efforts 实拉）。
 *  Qwen4 系 = xhigh/high/low/none（引擎不认 max，菜单写 max 是空发）；其余（DeepSeek 等）= max/high/low/none。
 *  Harness 菜单由这份声明生成：off 发 reasoning_effort=none，其余原样发送。 */
export function basaltReasoningMenu(name) {
  const s = String(name ?? '').toLowerCase()
  const qwen4 = /qwen4|qwen-4|qwen4exp/.test(s)
  return qwen4
    ? { off: 'none', low: 'low', high: 'high', xhigh: 'xhigh' }
    : { off: 'none', low: 'low', high: 'high', max: 'max' }
}
/** 生成 Basalt 的 basalt_config.json（version 2，可多模型按需热切换）。
 *  当前模型排第一（Basalt 启动时加载第一个条目）；所有已装 .basalt 都列进去，dsh 下拉选谁就按需加载谁。 */
export function basaltConfig(cfg = readConfig()) {
  const list = basaltModelList()
  const cur = basaltModelId()
  const ordered = cur ? [cur, ...list.filter(m => m.id !== cur.id)] : list
  const models = ordered.map(m => {
    const entry = { model: m.path.replace(/\\/g, '/'), alias: m.id }
    if (basaltNativeContext(m.id) > 0) entry['max-context'] = basaltCtxFor(m.id)
    const kv = basaltKvFor(m.id)
    if (kv) entry.kv = kv
    const vision = basaltVisionMode(m.id)
    if (vision) entry.vision = vision
    if (!mtpEnabled()) entry.spec = 0
  // 5.4.61：PLE 读法（direct/ram），写进 basalt-config.json 的逐模型 "ple-io" 键。
  // direct = n-gram 表从 SSD 按 4KiB 读行（不占引擎内存）；ram = 整表锁进内存（读行快但吃 RAM）。
  // 2026-12-21：自建 NVFP4+Q8PLE 混合包的 PLE 是 Q8_0（20.3GiB），引擎默认把整表映射进内存，
  // 32GB 机器上可用内存被压到只剩几个 GB（host VMM cap 告警、长提示解码掉速）。
  const pleIo = String(cfg.BASALT_PLE_IO ?? '').trim().toLowerCase()
    if (pleIo === 'direct' || pleIo === 'ram') entry['ple-io'] = pleIo
  // 5.4.77：专家内存预算透传（Basalt 引擎参数）。
  // BASALT_RESIDENT_BUDGET_GIB = 内存里最多放多少 GiB 专家（留空/auto = 引擎自定）；
  // BASALT_RAM_RESERVE_MIB = 留给系统的 RAM（引擎默认 2048）；调低可多放专家，但系统余量变紧。
  const residentBudget = String(cfg.BASALT_RESIDENT_BUDGET_GIB ?? '').trim()
  if (residentBudget) entry['resident-budget-gib'] = /^\d+(\.\d+)?$/.test(residentBudget) ? Number(residentBudget) : residentBudget
  const ramReserve = String(cfg.BASALT_RAM_RESERVE_MIB ?? '').trim()
  if (/^\d+$/.test(ramReserve)) entry['ram-reserve-mib'] = Number(ramReserve)
  // 5.4.78：Basalt 引擎默认推理强度（none/low/medium/high/xhigh/max；留空/auto = 不写，用模型模板默认）。
  // DSH 会话里在模型选择器选的档位会以请求参数优先覆盖这里；dsh-tasks 等不传该参数的客户端吃这里的默认。
  const reasoningEffort = String(cfg.BASALT_REASONING_EFFORT ?? '').trim().toLowerCase()
  if (reasoningEffort && reasoningEffort !== 'auto') entry['reasoning-effort'] = reasoningEffort
    return entry
  })
  return {
    version: 2,
    models,
    server: { host: cfg.LLM_HOST, port: Number(cfg.LLM_PORT), 'max-loaded-models': 1 },
  }
}

/** 模型 id → {family, size}：id 形如 `qwen4-35b-a3b-compact`（带家族前缀）。 */
export function strataSplitId(id) {
  const s = String(id ?? '').trim().toLowerCase()
  if (!s) return null
  const FAMILIES = ['qwen4-35b-a3b', 'inkling-2-mini', 'hy4-flash', 'ling-3.2-air', 'qwen36', 'coder', 'swift', 'unsloth', 'gyro', 'nvfp4', 'qwen']
  for (const fam of FAMILIES) {                       // 长的先试，避免 qwen 抢掉 qwen4-35b-a3b
    if (!s.startsWith(fam + '-')) continue
    const rest = s.slice(fam.length + 1)
    if (!rest) continue
    return { family: fam, size: rest }
  }
  return null
}

/** 当前选的本地推理引擎：'strata' | 'basalt' | 'llamacpp'。 */
export function llmEngine() {
  const v = String(readConfig().LLM_ENGINE ?? '').trim().toLowerCase()
  if (v === 'strata') return 'strata'
  if (v === 'basalt') return 'basalt'
  return 'llamacpp'
}

/** Strata 下要跑哪个模型：配置的 STRATA_MODEL 优先，否则取第一个 present 的。 */
export function strataModelId() {
  const want = String(readConfig().STRATA_MODEL ?? '').trim()
  const list = strataModelList().filter(m => m.state === 'present')
  if (!list.length) return null
  return list.find(m => m.id === want) ?? list[0]
}

/** strata 模型 id → **引擎实际自报的 id**（`/v1/models` 里那个）。
 *  自定义构建的 `models list` id 是 `swift-custom-<label>`，而引擎启动时按
 *  「家族-自定义名」报成 `swift-qwen3.8-flash-next-custom-<label>`（运行配置的 model_name）。
 *  dsh / dsh-tasks 都按**自报 id** 去匹配，写错就 404 或 Auto 组为空（2026-12-13 实测：
 *  下拉里选新模型会 404、Auto 条目消失）。所以对外一律用这个 alias。 */
export function strataEngineAlias(id) {
  const cfg = strataRunConfig(id)
  const name = String(cfg?.model_name ?? '').trim()
  return name || String(id)
}

/** 把本地模型的 compaction 预算写进 **dsh-base 的 cordis.patch.yml**（5.4.29）。
 *  为什么不是 profile 的 patch：`compaction-basic` 在 dsh-base 里是**嵌套条目**（某个 bundle 的 children），
 *  profile 顶层写 `- id: compaction-basic` 匹配不到它，配置被静默忽略。
 *  而且实测发现**连 dsh-base 的 patch 也不被读**（顶层 config / modelPolicies 都无效），
 *  所以真正的修复是改插件源码的默认值——见 patchCompactionDefault()。
 *  这里保留写 patch 的动作（万一某个 dsh 版本读它），同时改源码默认值兜底。
 *  默认 `headroomTokens` 是 65536（等于整个 64K 窗口），配上 maxTokens 就把窗口占满，
 *  切换模型时上下文压缩没有压力预算 → `MODEL_SWITCH_COMPACTION_FAILED` → 用户看到的「无法切换本地模型」。
 *  注意：这些都是 harness 的 npm 包文件，**升级 harness 会覆盖**——syncSettings 每次启动会重写。 */
export function patchCompactionDefault() {
  const targets = [
    join(DIRS.harness, 'node_modules', '@deepseek-ai', 'dsh-compaction-basic', 'lib', 'index.js'),
    join(DIRS.data, 'profiles', 'web', 'node_modules', '@deepseek-ai', 'dsh-compaction-basic', 'lib', 'index.js'),
  ]
  const old = 'const headroomTokens = config.headroomTokens ?? 65536;'
  const neu = 'const headroomTokens = config.headroomTokens ?? 16384;'
  for (const file of targets) {
    try {
      if (!existsSync(file)) continue
      const text = readFileSync(file, 'utf8')
      if (!text.includes(old)) continue
      writeFileSync(file, text.replace(old, neu), 'utf8')
    } catch { /* 只读安装：不阻塞启动 */ }
  }
}

/** 把本地模型的 compaction 预算写进 **dsh-base 的 cordis.patch.yml**（5.4.29）。
 *  为什么不是 profile 的 patch：`compaction-basic` 在 dsh-base 里是**嵌套条目**（某个 bundle 的 children），
 *  profile 顶层写 `- id: compaction-basic` 匹配不到它，配置被静默忽略（踩过：maxTokens 生效、headroomTokens 没生效）。
 *  默认 `headroomTokens` 是 65536（等于整个 64K 窗口），配上 maxTokens 就把窗口占满，
 *  切换模型时上下文压缩没有压力预算 → `MODEL_SWITCH_COMPACTION_FAILED` → 用户看到的「无法切换本地模型」。
 *  这里给每个本地模型写 headroomTokens 16384 + 窗口 1/8 的输出，给对话留足空间。
 *  注意：dsh-base 是 harness 的 npm 包，**升级 harness 会覆盖**——升级后要重跑（selftest 有断言提醒）。 */
export function patchHarnessCompactionBasic(localTargets = [], llamaTargets = []) {
  try {
    const file = join(DIRS.harness, 'node_modules', '@deepseek-ai', 'dsh-base', 'cordis.patch.yml')
    if (!existsSync(file)) return
    let text = readFileSync(file, 'utf8')
    const policies = [
      { provider: 'auto', model: 'auto', headroomTokens: 16384, maxTokens: 8192 },
      ...localTargets.map(t => ({ provider: t.provider, model: t.model, headroomTokens: 16384, maxTokens: localMaxTokens(t.contextWindow) })),
      ...llamaTargets.map(t => ({ provider: t.provider, model: t.model, headroomTokens: 16384, maxTokens: localMaxTokens(t.contextWindow) })),
    ]
    const yamlLines = ['      config:', '        headroomTokens: 16384', '        maxTokens: 8192']
    const anchor = "    - id: compaction-basic\n      name: '@deepseek-ai/dsh-compaction-basic'\n"
    const anchorWithConfig = "    - id: compaction-basic\n      name: '@deepseek-ai/dsh-compaction-basic'\n      config:\n"
    if (text.includes(anchorWithConfig)) {
      // 已有 config：整段替换 modelPolicies（找到下一个 4 空格缩进的兄弟条目为止）
      const start = text.indexOf(anchorWithConfig)
      const rest = text.slice(start + anchorWithConfig.length)
      const m = rest.match(/\n    [#-]/)
      const end = m ? start + anchorWithConfig.length + m.index : text.length
      text = text.slice(0, start) + anchor + yamlLines.slice(0).join('\n') + '\n' + text.slice(end)
    } else if (text.includes(anchor)) {
      text = text.replace(anchor, anchor + yamlLines.join('\n') + '\n')
    } else {
      return
    }
    writeFileSync(file, text, 'utf8')
  } catch { /* 写不进去（只读安装/权限）：不阻塞启动，用户仍可用云端模型 */ }
}

/** 本地模型在 Harness 里声明的 maxTokens（5.4.29；5.4.60 上限 8192 → 131072）。
 *  取窗口的 1/8，最少 2048、最多 131072（128K）。背景：64K 窗口下如果 maxTokens 取满额（32768），加上
 *  compaction 的 headroom（默认等于窗口）会超出窗口本身，切换模型时压缩直接失败：
 *  `reserves 32768 completion tokens and 65536 headroom tokens of its 65536-token context window`。
 *  配套：profile 的 `dsh-compaction-basic` 里给本地模型写 headroomTokens 16384。
 *  1M 窗口 → 131072（128K）；256K → 32768；64K → 8192（仍按窗口自动缩放）。 */
export function localMaxTokens(ctx) {
  const n = Math.floor(Number(ctx) / 8)
  return Math.max(2048, Math.min(131072, n || 4096))
}

/** Strata 模型能不能看图（5.4.25）。判据是**构建类型**，不是引擎版本： *  - GGUF 构建（Unsloth 的 UD-* / ISTA 的 GSQ-*，`--model ud-q4_k_xl --family …`）跑在 strata.exe 上，
 *    协议有 GENI、启动行带 `--vision`、侧车视觉塔真加载 → 能看图（2026-12-09 实测发图 200 答对）。
 *  - `.strata` 构建（Compact/Balanced/Ultra 及 -custom- 自定义包）跑在 strata-q4-lite 上，协议只有 GEN，
 *    视觉塔装了也用不上（issue #8036）→ 不能看图。 */
export function strataModelReadsPictures(id) {
  const split = strataSplitId(id)
  if (!split) return false
  return true // 5.4.37：.strata 构建（含 -custom-）经 control 补丁已能读图（--vision Vision.strata），不再只认 GGUF
}

/** modlens 插件是否开着 autoRead（profile 里 modlens 条目的 config.autoRead）。
 *  开着时本地模型一律声明 image 输入——图片经 dsh 准入后由 modlens 读成文字证据，
 *  引擎看不了图也无妨（5.4.36，修「.strata 构建没法发送图片」）。 */
export function modlensAutoRead() {
  try {
    const entry = readProfileEntry('modlens')
    return entry?.config?.autoRead === true
  } catch { return false }
}

/** Strata 写运行配置的目录（`strata launch` 把 strata-<id>.json 落在这，不在 STRATA_HOME 下）。
 *  2026-12-10 修：原来硬编码 %LOCALAPPDATA%\Strata\install（C 盘）——C 盘一被清理这里的
 *  运行配置就全没了，strataLaunchTarget() 认不出自定义构建的模型路径，启动器拼出
 *  `launch --model <空> --family ...`，strata 秒退（argparse: argument --model: expected one argument），
 *  再傻等 300s 超时。现优先用启动器自带的 vendor\strata\data\install（Strata 自己就写在这），
 *  只有该目录不存在时才回落到旧的 C 盘位置。 */
const STRATA_VENDOR_INSTALL = join(ROOT, 'vendor', 'strata', 'data', 'install')
export const STRATA_INSTALL = process.env.STRATA_INSTALL
  || (existsSync(STRATA_VENDOR_INSTALL)
    ? STRATA_VENDOR_INSTALL
    : join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE ?? '', 'AppData', 'Local'), 'Strata', 'install'))

/** 读一个 Strata 模型的运行配置（strata-<id>.json）；不存在或坏掉 → null。 */
export function strataRunConfig(id) {
  try {
    return JSON.parse(readFileSync(join(STRATA_INSTALL, `strata-${String(id).trim().toLowerCase()}.json`), 'utf8'))
  } catch { return null }
}

/** **模型 id → Strata 的启动目标**（5.4.11 补，2026-12-09 实测踩的坑）。
 *
 *  `strata models list` 里**自定义构建**的 id 形如
 *  `qwen4-35b-a3b-custom-qwen4-35b-a3b-balanced-abliterated`。strataSplitId() 会把它拆成
 *  family=`qwen4-35b-a3b` + size=`custom-qwen4-35b-a3b-balanced-abliterated`，而 Strata 不认
 *  这种尺寸名（实测报「There is no model called 'custom-…'. Models: … Compact, Balanced, Ultra …」），
 *  于是界面点「启动本地模型」必失败。
 *
 *  自定义构建要走 `--model-path <文件> --custom-label <名>`——这两个字段运行配置里都有
 *  （custom_source / display_name），所以这里读配置来还原。
 *
 *  @returns {{custom:true, modelPath:string, customLabel:string, family:string}
 *           |{custom:false, family:string, size:string} | null}  null = 连家族都拆不出来 */
export function strataLaunchTarget(id) {
  // 5.4.70：run config 不在（strata CLI registry 与磁盘目录脱节）但模型目录在盘上
  //   （models\strata\models\<id> 含 *.strata）→ 按自定义走 --model-path 就地跑，
  //   launch 时自收养写 run config；否则官方形式会被 CLI 以 "not configured" 拒掉。
  //   兜底必须放在 strataSplitId 之前：基线 id（qwen4-35b-a3b）split 返回 null（实测）。
  const dir = join(DIRS.models, 'strata', 'models', id)
  if (existsSync(dir) && readdirSync(dir).some(f => /\.strata$/i.test(f)) && !strataRunConfig(id)) {
    return { custom: true, modelPath: dir, customLabel: id, family: '' }
  }
  const split = strataSplitId(id)
  if (!split) return null
  const cfg = strataRunConfig(id)
  if (cfg?.custom === true && cfg.custom_source) {
    return {
      custom: true,
      modelPath: String(cfg.custom_source),
      customLabel: String(cfg.display_name ?? id),
      family: split.family,
    }
  }
  // id 里带 -custom- 但配置文件不在（被 `strata models remove` 删了 / 换了机器）：
  // 仍按自定义处理，否则会把 `custom-…` 当尺寸喂给 Strata。标签只能拿 id 尾段凑。
  if (split.size.startsWith('custom-')) {
    return { custom: true, modelPath: '', customLabel: split.size.slice('custom-'.length), family: split.family }
  }
  return { custom: false, family: split.family, size: split.size }
}

/** js-yaml：复用 harness 自带的那份（与 dsh 解析 profile patch 用同一个库，避免行为差异）。
 *  启动器本体保持零第三方依赖——不装包，借 harness 的 node_modules。 */
const yaml = (() => {
  for (const anchor of [join(DIRS.harness, 'node_modules'), join(ROOT, 'node_modules')]) {
    try {
      return createRequire(join(anchor, 'noop.js'))('js-yaml')
    } catch { /* 换下一个锚点 */ }
  }
  return null
})()

/**
 * 5.4.74：dsh 的 cordis.patch.yml 用的是「Include 的 YAML 方言」——core schema 再加一个
 * `!!js` 自定义标签（`!!js ctx.webStartup.openBrowser` 这种表达式）。裸 js-yaml 的默认
 * schema 不认这个标签，于是启动器一直报「unknown tag !<tag:yaml.org,2002:js>」：
 *   - 体检把它判成 fatal「YAML 语法错误（dsh 会直接启动失败）」——**误报**，dsh 带着它起得好好的；
 *   - `patchProfileEntries`/`readProfileEntry` 解析失败 → **配置同步被整份跳过**（2026-12-26 起），
 *     模型路由、默认模型、dsh-tasks 的 roots 都不再写回 profile。
 * 这里按 dsh 自己的解析选项（dsh-app-boot：core schema + tag:yaml.org,2002:js 标量）注册标签，
 * 解析结果里 `!!js` 表达式变成 `{ __jsExpr: "<原文>" }`。
 * 写回注意：js-yaml 4.3 的 dump 不会把自定义标签写回去（represent 不生效），会退化成普通
 * 映射 `{__jsExpr: ...}`，把 dsh 的表达式写坏（16:20 实测过一次，已从备份还原）。所以这里
 * dump 前先把表达式节点换成唯一字符串占位，dump 完再把占位符换回 `!!js <原文>`。
 */
const JS_TAG = 'tag:yaml.org,2002:js'
const yamlSchema = (() => {
  if (!yaml || typeof yaml.Type !== 'function' || !yaml.CORE_SCHEMA) return null
  try {
    const jsType = new yaml.Type(JS_TAG, {
      kind: 'scalar',
      construct: (value) => ({ __jsExpr: String(value) }),
    })
    return yaml.CORE_SCHEMA.extend([jsType])
  } catch { return null }
})()

/** 带 dsh 方言的解析选项；schema 取不到时退回裸 js-yaml 默认行为。 */
function yamlLoadOptions() { return yamlSchema ? { schema: yamlSchema } : {} }
/** 解析出来的 !!js 表达式节点：{ __jsExpr: "<原文>" }（只认这个形状，避免误伤普通对象）。 */
function isJsExprNode(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && typeof v.__jsExpr === 'string' && Object.keys(v).length === 1
}
/** 按 dsh 方言写回：表达式节点用哨兵占位 → dump → 还原成 `!!js <原文>`。 */
function yamlDump(doc) {
  if (!yaml) return ''
  const exprs = []
  const swap = (v) => {
    if (Array.isArray(v)) return v.map(swap)
    if (v && typeof v === 'object') {
      if (isJsExprNode(v)) { exprs.push(v.__jsExpr); return `__DSH_JS_EXPR_${exprs.length - 1}__` }
      const out = {}
      for (const k of Object.keys(v)) out[k] = swap(v[k])
      return out
    }
    return v
  }
  const swapped = swap(doc)
  let text = yaml.dump(swapped, { lineWidth: -1, noRefs: true, quotingType: '"' })
  for (let i = 0; i < exprs.length; i++) {
    const token = `__DSH_JS_EXPR_${i}__`
    const repl = '!!js ' + exprs[i]
    text = text.split('"' + token + '"').join(repl).split("'" + token + "'").join(repl).split(token).join(repl)
  }
  return text
}

export const CONFIG_DEFAULTS = {
  LAUNCHER_PORT: '7610',
  DSH_HOST: '127.0.0.1',
  DSH_PORT: '3080',
  OPEN_BROWSER: '1',
  LLM_HOST: '127.0.0.1',
  LLM_PORT: '8080',
  LLM_MODEL: 'models\\Huihui-Qwen3.8-27B-abliterated-Q4_K.gguf',
  LLM_MMPROJ: '',
  LLM_CTX: 'auto',
  LLM_MAXTOKENS: 'auto',
  LLM_NGPU: '999',
  LLM_PARALLEL: '1',
  // 4.4：KV 缓存量化。'' = 不压缩（f16）| q8_0 | q5_0 | q4_0。
  // llama.cpp 要求 KV 量化必须同时开 Flash Attention，startLlm 会自动补 -fa on。
  // 实测（Q6_K + -c 114688）：f16 占用 29647 MiB，q8_0 只要 26678 MiB（省 2.9GB），
  // 加载 18s → 12.1s。省下的显存由 resolveCtx() 自动换成更大的上下文。
  LLM_KV_QUANT: '',
  // 4.4：MoE 专家层放内存（--cpu-moe / -n-cpu-moe）。'' = 不启用 | all | 数字 N（前 N 层）。
  // 给将来的 MoE 模型（如 Qwen3.8-35B-A3B）预留：权重放内存可给显存腾地方。
  // 5.1.5：新增 'auto' —— 显存超 95% 时自动卸专家层，层数按实测/公式算（见 autoMoeLayers）；
  // 运行中实测仍超则资源监控把层数 +1 并重启模型（见 resmon 的 enforce 回调）。
  LLM_CPU_MOE: '',
  // 4.4：多模型 router 模式。'' = 自动（models 目录里有 gguf 就开，4.4.3 起默认）、
  // '1' = 强制开（--models-dir 指向 models 目录，按需加载、热切换，不用重启服务）、
  // '0' = 强制关（单模型，-m 指定一个文件）。
  LLM_ROUTER: '',
  // router 模式同时驻留的模型数上限。本机 32GB 显存一次只装得下一个 27B，故默认 1。
  LLM_ROUTER_MAX: '1',
  // 4.5.22：上下文硬顶（token）。留空/0 = 不设上限（按显存的公式放开算）。
  // 2026-12-05 用户要求「将上下文降低到 256k」→ launcher.env 里设 262144。
  LLM_CTX_CAP: '',
  // 5.1.4：MTP 投机解码总开关。'0' = 关（即使 mtp\ 里有匹配的草稿头也不挂）、其它 = 开。
  // 用户要求「要有 MTP 开关」：模型页可切，bench 也会按开/关各测一组对比。
  LLM_MTP: '1',
  // 5.1.4：资源监控自动卸载。'1' = 显存连续吃紧时自动卸载 router 里已加载的模型；
  // ''/'0' = 只警告不动作（默认，避免误踢掉用户正在用的模型）。
  LLM_AUTO_UNLOAD: '',
  // 5.1.9：本地推理引擎。'' / 'llamacpp' = llama.cpp（默认）；'strata' = 用 Strata 起本地模型。
  // 两者都在同一个端口（LLM_PORT）提供 OpenAI 兼容 /v1，dsh 侧无需改动。用户要求：
  // 「不应该是推理引擎选那个就可以用那个吗」——所以它是**运行时可切换**的，不只挂在参数测试里。
  LLM_ENGINE: '',
  // 5.1.9：Strata 下要跑的模型 id（如 qwen4-35b-a3b-compact）。留空 = 取第一个已装好的。
  STRATA_MODEL: '',
  // 6.x：Basalt 引擎。BASALT_MODEL = models\basalt 下的文件名（去 .basalt）；留空 = 取第一个已装模型。
  // BASALT_VISION = dynamic（默认）/ off；其余参数（上下文、KV）沿用 LLM_CTX / LLM_CTX_CAP 和模型族规则。
  BASALT_MODEL: '',
  BASALT_VISION: 'dynamic',
  // 6.x：Basalt 的 n-gram 表（PLE）读法，写进 basalt-config.json 的逐模型 "ple-io" 键。
  // 'direct'（默认）= 表从 SSD 按 4KiB 读行，不占引擎内存；'ram' = 整表锁进内存（读行更快但吃 RAM）。
  // 2026-12-21：自建 NVFP4+Q8PLE 混合包的 PLE 是 Q8_0（20.3GiB），引擎默认把它整个映射进内存，
  // 32GB 机器上可用内存被压到只剩几个 GB（host VMM cap 告警、长提示解码掉速）。设 direct 让表回到 SSD。
  BASALT_PLE_IO: 'direct',
  // 5.4.77：Basalt 专家内存预算（透传到 basalt-config.json）。空 = 引擎自定。
  BASALT_RESIDENT_BUDGET_GIB: '',
  BASALT_RAM_RESERVE_MIB: '',
  // 5.4.78：Basalt 默认推理强度（none/low/medium/high/xhigh/max）。空/auto = 不写，由模型/模板决定。
  BASALT_REASONING_EFFORT: '',
  // 追加给 llama-server 的额外命令行参数（空格分隔）。默认留空 = 保持"思考"开启。
  // 历史：2026-09-24 这里曾是 '--reasoning off'，为修「DSH 端 llm-deepseek 按
  // thinking: disabled 构造请求、与回传的 reasoning_content 对不上（报
  // "Messages expected a JSON object"）」。本地模型随后已改走 openai-completions
  // 路由（能正确处理 reasoning），该前提不存在；而关掉思考会让推理型模型
  // "不先想就收尾"（只表态、不发工具调用）。故默认改为空。
  LLM_EXTRA_ARGS: '',
  LLM_API_KEY: 'local',
  HUB_ALLOWLIST_ONLY: '0',
  HUB_MIRROR: 'https://hf-mirror.com',
  THEME: 'dark',
  AUTO_START: '0',
  AUTO_START_SERVICES: '0',
  LAUNCHER_UPDATE_URL: '',
  DOWNLOAD_PROXY: '',
  DIRECT_HOSTS: '',
}

// ---------- 开机自启（仅登录后） ----------
// 4.1.9：**去掉免登录**。此前用「计划任务（ONSTART + SYSTEM）+ HKCU Run」双机制，
// 让开机时无人登录也能跑服务；但它引入了两个实例（SYSTEM 会话 0 + 登录会话 1）并存的
// 架构问题：① 开机时 SYSTEM 实例正忙于加载 15GB 本地模型，登录实例附着探测容易超时
// → 退化成随机端口 → 出现「端口已占用」提示；② 服务归属混乱（llama 是 SYSTEM 实例的
// 子进程，登录实例的 llm.pid 却是空的）→ 界面上点「停止全部」停不掉；③ SYSTEM 实例在
// Session 0 无界面，用户看不见它在管什么。
// 现在只保留 HKCU Run 登录项：用户登录后拉起启动器（托盘/窗口）+（若勾选
// 「开机自动启动服务」）本地模型与 Harness。开机到登录之间不跑任何东西；
// 「免登录也能用」改由用户自己的远程控制方案解决。
// 注意：setAutoStart 仍会**主动清理**历史遗留的计划任务，避免旧版本创建的任务
// 在升级后继续把 SYSTEM 实例拉起来。
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const RUN_VALUE = 'DSH Launcher'
const LEGACY_TASK_NAME = 'DSH Launcher Autostart'

/** 删除历史遗留的免登录计划任务（4.1.8 及更早版本创建）。 */
function removeLegacyAutoStartTask() {
  try {
    spawnSync('schtasks', ['/Delete', '/F', '/TN', LEGACY_TASK_NAME], { windowsHide: true })
  } catch { /* 任务不存在或 schtasks 不可用 */ }
}

/** 写入/删除「开机自启」：只写 HKCU Run（登录后拉起），并清理历史遗留的计划任务。 */
export function setAutoStart(enabled) {
  const exe = join(ROOT, 'dsh-launcher.exe')
  const target = existsSync(exe) ? exe : join(ROOT, 'launcher.bat')
  // 无论开启还是关闭，都清掉旧版留下的免登录计划任务
  removeLegacyAutoStartTask()
  const data = `"${target}"${enabled ? ' --silent' : ''}`
  if (enabled) {
    spawnSync('reg', ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', data, '/f'], { windowsHide: true })
  } else {
    spawnSync('reg', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'], { windowsHide: true })
  }
  return { enabled: Boolean(enabled), target }
}

/** 读取当前自启状态（只看 HKCU Run；历史遗留计划任务会被顺手清理）。 */
export function isAutoStart() {
  removeLegacyAutoStartTask()
  try {
    const r = spawnSync('reg', ['query', RUN_KEY, '/v', RUN_VALUE], { windowsHide: true, encoding: 'utf8' })
    if (r.status === 0 && /DSH Launcher/i.test(r.stdout ?? '')) return true
    if (r.status === 0) return false
  } catch { /* reg 不可用 */ }
  return readConfig().AUTO_START === '1'
}

export function ensureDirs() {
  for (const dir of [DIRS.config, DIRS.data, DIRS.logs, DIRS.models, DIRS.npmCache]) {
    mkdirSync(dir, { recursive: true })
  }
}

/** 读取 launcher.env，返回全部键值（缺失项用默认值）。 */
export function readConfig() {
  const cfg = { ...CONFIG_DEFAULTS }
  if (existsSync(CONFIG_FILE)) {
    for (const raw of readFileSync(CONFIG_FILE, 'utf8').split(/\r?\n/)) {
      const line = raw.trim()
      if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
      const i = line.indexOf('=')
      if (i <= 0) continue
      cfg[line.slice(0, i).trim()] = line.slice(i + 1).trim()
    }
  }
  return cfg
}

/** 合并写入 launcher.env（保留注释行，按键更新，新键追加）。 */
export function writeConfig(updates) {
  mkdirSync(DIRS.config, { recursive: true })
  const lines = existsSync(CONFIG_FILE)
    ? readFileSync(CONFIG_FILE, 'utf8').split(/\r?\n/)
    : []
  const merged = { ...readConfig(), ...updates }
  const written = new Set()
  const out = []
  for (const line of lines) {
    const t = line.trim()
    if (!t.startsWith('#') && !t.startsWith(';')) {
      const i = t.indexOf('=')
      if (i > 0) {
        const key = t.slice(0, i).trim()
        if (Object.prototype.hasOwnProperty.call(merged, key)) {
          out.push(`${key}=${merged[key]}`)
          written.add(key)
          continue
        }
      }
    }
    out.push(line)
  }
  for (const [key, value] of Object.entries(merged)) {
    if (!written.has(key)) out.push(`${key}=${value}`)
  }
  writeFileSync(CONFIG_FILE, out.join('\r\n') + '\r\n', 'utf8')
}

export function modelPath() {
  const p = readConfig().LLM_MODEL
  return p.includes(':\\') || p.startsWith('\\\\') ? p : join(ROOT, p)
}

export function modelId() {
  return modelPath().split(/[\\/]/).pop().replace(/\.gguf$/i, '')
}

/** 视觉投影器（mmproj）路径；LLM_MMPROJ 为空表示不启用视觉，返回 null。 */
export function mmprojPath() {
  const p = readConfig().LLM_MMPROJ
  if (!p || !String(p).trim()) return null
  const v = String(p).trim()
  return v.includes(':\\') || v.startsWith('\\\\') ? v : join(ROOT, v)
}

/** 某个模型配套的视觉投影器（mmproj）路径；没有就返回 null。
 *
 *  为什么必须「按模型」：router 模式下 llama-server 一次扫描整个 models 目录，而
 *  `--mmproj` 是**全局**参数 —— 挂上去会强加给目录里所有模型（投影器与模型对不上时
 *  加载会失败）。所以 router 模式改由 preset.ini 的**逐模型节**带 `mmproj = <path>`。
 *
 *  约定（以后换任何视觉模型都只放文件、不改代码）：投影器放 <ROOT>\mmproj\ 下，
 *  文件名去掉 `-mmproj…` 后缀后，是模型名的前缀。
 *  例：模型 `Qwen3-VL-8B-Instruct-UD-Q6_K_XL` 配
 *  `mmproj\Qwen3-VL-8B-Instruct-mmproj-F16.gguf`。
 *
 *  LLM_MMPROJ 显式指定时：单模型模式无条件采用（保持老行为）；router 模式要求前缀匹配，
 *  否则会把某个模型的投影器错挂到别的模型上。
 *  @param {string} [modelArg] gguf 路径；缺省 = 当前 LLM_MODEL
 *  @returns {string|null} */
export function mmprojFor(modelArg) {
  const model = modelArg || modelPath()
  const base = String(model).split(/[\\/]/).pop().replace(/\.gguf$/i, '').toLowerCase()
  const stemOf = (p) => String(p).split(/[\\/]/).pop().replace(/\.gguf$/i, '').replace(/-mmproj.*$/i, '').toLowerCase()
  const explicit = mmprojPath()
  if (explicit !== null) {
    if (!isRouterMode()) return explicit
    const s = stemOf(explicit)
    if (s !== '' && base.startsWith(s)) return explicit
  }
  const dir = join(ROOT, 'mmproj')
  if (!existsSync(dir)) return null
  let best = null
  try {
    for (const f of readdirSync(dir)) {
      if (!/\.gguf$/i.test(f)) continue
      const s = stemOf(f)
      if (s === '' || !base.startsWith(s)) continue
      if (best === null || s.length > stemOf(best).length) best = f
    }
  } catch { return null }
  return best === null ? null : join(dir, best)
}
/** 视觉投影器（mmproj）文件大小（MiB）；没有投影器返回 0。
 *  为什么必须算进来（2026-11-01 实测）：27B 带 mmproj 时 ctx 229376 占到 31514MiB(96.6%)，
 *  驱动开始换页，59 t/s 掉到 22 t/s；同一 ctx 去掉 mmproj 只占 30449MiB(93.4%)，59 t/s 正常。
 *  投影器那 0.86GB 正好越过安全线，漏算就会把 ctx 算大。 */
function mmprojMiB(modelArg) {
  const p = mmprojFor(modelArg)
  if (!p) return 0
  try { return Math.round(statSync(p).size / 1048576) } catch { return 0 }
}

/** 某个模型配套的 MTP 投机解码草稿头（draft）路径；没有就返回 null。
 *
 *  与 mmproj 同一约定：草稿头放 <ROOT>\mtp\ 下，文件名形如
 *  `mtp-<模型文件名去 .gguf>.gguf`。因为草稿头必须与模型**同一量化档**
 *  （不同量化的权重对不上），这里用**精确匹配**而不是 mmproj 的前缀匹配。
 *  例：模型 `Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf` 配
 *  `mtp\mtp-Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf`。
 *  @param {string} [modelArg] gguf 路径；缺省 = 当前 LLM_MODEL
 *  @returns {string|null} */
export function mtpFor(modelArg) {
  const model = modelArg || modelPath()
  const base = String(model).split(/[\\/]/).pop().replace(/\.gguf$/i, '').toLowerCase()
  const dir = join(ROOT, 'mtp')
  if (!existsSync(dir)) return null
  const want = `mtp-${base}.gguf`
  try {
    for (const f of readdirSync(dir)) {
      if (!/\.gguf$/i.test(f)) continue
      if (f.toLowerCase() !== want) continue
      return join(dir, f)
    }
  } catch { return null }
  return null
}
/** MTP 投机解码是否启用（5.1.4 用户要求加开关）。
 *  LLM_MTP = '0' 时彻底不挂草稿头（连 preset 都不写），其余情况按 mtpFor 的结果走。
 *  @returns {boolean} */
export function mtpEnabled() {
  return String(readConfig().LLM_MTP ?? '').trim() !== '0'
}

// ---------- 5.1.5：MoE「自动卸专家层」 ----------
/** 自动模式的目标显存占用（用户要求「保证显存低于 95%」）。 */
const AUTO_MOE_TARGET_RATIO = 0.95
/** 预测显存的安全余量：实测峰值是采样出来的，会漏掉一部分（本次 Qwen4 实测 31.7GB > bench 峰值 29.1GB）。 */
const AUTO_MOE_SAFETY_MIB = 3072
/** 运行中「越卸越多」的人工覆盖（每个模型单独记）：data\llm-auto-moe.json { '<模型id>': 层数 }。 */
const AUTO_MOE_OVERRIDE_FILE = () => join(DIRS.data, 'llm-auto-moe.json')

function readAutoMoeOverride() {
  try { return JSON.parse(readFileSync(AUTO_MOE_OVERRIDE_FILE(), 'utf8')) ?? {} } catch { return {} }
}
export function autoMoeOverrideFor(modelArg) {
  const base = String(modelArg || modelPath()).split(/[\\/]/).pop().replace(/\.gguf$/i, '')
  const n = Number(readAutoMoeOverride()[base]) || 0
  return n > 0 ? n : 0
}
/** 资源监控发现实测仍超 95% 时调用：把该模型的自动层数 +1 并落盘（下次加载生效）。 */
export function bumpAutoMoeOverride(modelArg, step = 1) {
  const base = String(modelArg || modelPath()).split(/[\\/]/).pop().replace(/\.gguf$/i, '')
  const map = readAutoMoeOverride()
  const probe = probeModel(modelArg || modelPath())
  const layers = Number(probe?.block_count) || 0
  // 【5.1.5 修】必须在「当前实际生效值」上加，不能只在覆盖值上加：auto 算出来是 4、
  // 覆盖值原来是 1 时，+1 写成 2 会被 max(auto, override) = 4 吃掉，升级等于没发生
  // （实测：显存 95.4% → 升级后仍是 4 层，再超线再升级，来回重启不收敛）。
  const autoBase = autoMoeLayers(modelArg)
  const current = Math.max(autoBase, Number(map[base]) || 0)
  const next = Math.max(1, current + step)
  map[base] = layers > 0 ? Math.min(next, layers) : next
  try {
    mkdirSync(DIRS.data, { recursive: true })
    writeFileSync(AUTO_MOE_OVERRIDE_FILE(), JSON.stringify(map, null, 2) + '\n', { encoding: 'utf8' })
  } catch { /* 写不进去下次重算也一样 */ }
  return map[base]
}
export function clearAutoMoeOverride(modelArg) {
  const base = String(modelArg || modelPath()).split(/[\\/]/).pop().replace(/\.gguf$/i, '')
  const map = readAutoMoeOverride()
  delete map[base]
  try { writeFileSync(AUTO_MOE_OVERRIDE_FILE(), JSON.stringify(map, null, 2) + '\n', { encoding: 'utf8' }) } catch { /* 忽略 */ }
  return map
}

/** 每层专家权重占多少 MiB（用于「实测超线后该再加几层」的换算）。 */
export function moePerLayerMiB(modelArg) {
  const probe = probeModel(modelArg || modelPath())
  const moe = Number(probe?.moe_bytes) || 0
  const layers = Number(probe?.block_count) || 0
  return moe > 0 && layers > 0 ? moe / layers / 1048576 : 0
}

/** auto 模式下这个模型应该卸几层专家（0 = 不用卸）。
 *  预测显存 = max(实测峰值, 公式值) + 安全余量；超过总显存 95% 就按每层专家体积折算层数。
 *  没有 moe_bytes（稠密模型）直接返回 0。 */
export function autoMoeLayers(modelArg) {
  const p = modelArg || modelPath()
  const probe = probeModel(p)
  const moe = Number(probe?.moe_bytes) || 0
  const layers = Number(probe?.block_count) || 0
  if (!(moe > 0) || !(layers > 0)) return 0
  const total = getTotalVramMiB()
  if (!total) return 0
  const perLayer = moe / layers / 1048576
  if (!(perLayer > 0)) return 0
  const id = String(p).split(/[\\/]/).pop().replace(/\.gguf$/i, '')
  let benchPeak = 0
  try {
    const m = JSON.parse(readFileSync(join(DIRS.models, 'vram-estimate.json'), 'utf8'))
    const b = m?.[id]?.bench ?? null
    // 【5.1.8 修·2026-12-08】bench 峰值只有「当时没卸专家层」时才代表最坏情况。
    // 实测事故：记录是 cpuMoe='' 的 29009MiB，但生产在跑「卸 N 层 + MTP + mmproj」，
    // 拿它当基准再叠 3GB 安全余量 = 在已卸层的现实上又算一遍最坏情况 → 越算越卸不收敛。
    // 记录里带 cpuMoe 说明测的时候已经卸过层，这时只能信公式。
    if (!String(b?.cpuMoe ?? '').trim()) benchPeak = Number(b?.vramPeakMiB) || 0
  } catch { /* 没有实测 */ }
  // 公式值：perModelVram 里 auto 视作不卸（cpuOffloadMiB 对 auto 返回 0），所以这里拿到的就是最坏情况
  let formulaTotal = 0
  try { formulaTotal = Number(perModelVram()[id]?.totalMiB) || 0 } catch { /* 忽略 */ }
  const predicted = Math.max(benchPeak, formulaTotal) + AUTO_MOE_SAFETY_MIB
  const budget = total * AUTO_MOE_TARGET_RATIO
  if (predicted <= budget) return 0
  const need = Math.ceil((predicted - budget) / perLayer)
  return Math.max(1, Math.min(layers, need))
}

/** 某模型「实际要传的专家卸层数」：'auto' 取自动计算与运行中覆盖值的较大者；
 *  数字/ all 原样；空 = 0。给 services / preset 生成共用，避免两处口径不一致。 */
export function effectiveCpuMoe(modelArg) {
  const mode = String(readConfig().LLM_CPU_MOE ?? '').trim().toLowerCase()
  if (mode === 'all') return { mode: 'all', layers: null }
  if (mode === 'auto') {
    const auto = autoMoeLayers(modelArg)
    const override = autoMoeOverrideFor(modelArg)
    const layers = Math.max(auto, override)
    return layers > 0 ? { mode: 'layers', layers } : { mode: 'none', layers: 0 }
  }
  if (/^\d+$/.test(mode) && Number(mode) > 0) return { mode: 'layers', layers: Number(mode) }
  return { mode: 'none', layers: 0 }
}

/** 草稿头运行时的额外显存（含它自己的 KV/缓冲），实测约 1.9GB。 */
const MTP_RUNTIME_MIB = 2000
/** 某模型的 MTP 草稿头**实际占的显存**（MiB）；没有返回 0。
 *  【5.1.8 修·2026-12-08 实测】不能只算文件大小：草稿层加载后还要占它自己的 KV 和执行缓冲。
 *  实测 Qwen4-35B-A3B 在 384K ctx 下 MTP 开/关差 **2854MiB**（31863 vs 29009），
 *  而草稿头文件只有 923MiB —— 少算的 ~1.9GB 正是显存爆掉的最后一根稻草。 */
function mtpMiB(modelArg) {
  const p = mtpFor(modelArg)
  if (!p) return 0
  try {
    const fileMiB = Math.round(statSync(p).size / 1048576)
    return fileMiB + MTP_RUNTIME_MIB
  } catch { return 0 }
}
export function llmBaseUrl() {
  const c = readConfig()
  return `http://${c.LLM_HOST}:${Number(c.LLM_PORT)}`
}

/** 替换 settings.yaml 顶层段（保留其他内容），与 V1 PowerShell 行为一致。 */
export function replaceYamlSection(content, sectionName, replacement) {
  const lines = content === '' ? [] : content.split(/\r?\n/)
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!/^\s/.test(line) && !line.startsWith('#') && line.trimStart().startsWith(`${sectionName}:`)) {
      i++
      while (i < lines.length && (/^\s/.test(lines[i]) || lines[i].trim() === '')) i++
      continue
    }
    out.push(line)
    i++
  }
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
  out.push(replacement)
  out.push('')
  return out.join('\r\n')
}

/** 探测模型 gguf：原生上下文 + 每 token KV 缓存字节数。按模型路径缓存；python/gguf 缺失返回 null。
 *  @param {string} [modelArg] 要探测的 gguf 路径；缺省 = 当前 LLM_MODEL。
 *  4.4：router 模式要逐个模型探测（每个模型的 kv_per_token / max_output 不同），故支持传路径。
 *  4.5.24：缓存按「路径 + 文件大小」失效。原来只按路径缓存，模型**正在下载**时探测会失败并把
 *  null 永久缓存下来，于是下完之后该模型的上下文一直是兜底 131072（2026-12-05 实测：Q4 分片1
 *  本该 327680，却写进 preset.ini 131072，重启启动器才恢复）。现在文件大小一变就重探。 */
const _probeCache = new Map()  // path -> { result, size, mtimeMs }
export function probeModel(modelArg) {
  const model = modelArg || modelPath()
  let sig = null
  try { const st = statSync(model); sig = `${st.size}:${st.mtimeMs}` } catch { sig = null }
  const hit = _probeCache.get(model)
  if (hit && hit.sig === sig) return hit.result
  const py = join(serverDir, 'probe_model.py')
  let result = null
  if (existsSync(py) && existsSync(model)) {
    try {
      const r = run('python', [py, model])
      if (r.ok) {
        const line = String(r.stdout).trim().split('\n').pop()
        if (line && line.startsWith('{')) result = JSON.parse(line)
      }
    } catch { /* 兜底：走固定上下文 */ }
  }
  // 探测失败（文件缺失/正在下载）不长期缓存：文件一变（sig 变化）就会重试。
  _probeCache.set(model, { result, sig })
  return result
}

/** models 目录下的所有 gguf 文件名（已排序）。目录不存在返回空数组。 */
export function listGgufNames() {
  try {
    return readdirSync(DIRS.models).filter(n => /\.gguf$/i.test(n)).sort((a, b) => a.localeCompare(b))
  } catch { return [] }
}

/** 是否处于多模型 router 模式。
 *  '1' = 开；'0' = 关（单模型）；**留空 = 自动**（4.4.3 起的默认）：
 *  models 目录里只要有一个 gguf 就用 router，这样 dsh 对话里的模型下拉框能列出全部本地模型、
 *  选谁加载谁（配合 --models-preset/--models-autoload）。空目录回落单模型——否则
 *  llama-server 会因为没有可加载的模型而起不来。 */
export function isRouterMode() {
  const raw = String(readConfig().LLM_ROUTER ?? '').trim()
  if (raw === '1') return true
  if (raw === '0') return false
  return listGgufNames().length > 0
}

/** KV 缓存量化后「每 token 实际占用的显存」相对 f16 的系数（4.4）。
 *
 *  **不要按理论位宽算**（q8_0 不是 0.5、q5_0 不是 0.3125）。2026-12-05 用同一模型在两个
 *  上下文长度上实测显存差（＝真实每 token 开销），结果都比理论值高得多：
 *    · Qwen4-35B-A3B（qwen4exp，混合注意力）：f16 25,888 B/token（探针 22,528，×1.149）；
 *      q8_0 17,530 B/token —— 相对 f16 只省 32%（理论 50%）。
 *    · Qwen3.8-27B（密集）：q8_0 39,932 B/token，探针 69,632 → 系数 0.573（理论 0.5）。
 *  原因：FA + 量化 KV 时 llama.cpp 还要按上下文预留 f16 反量化/临时缓冲，那块随上下文线性
 *  增长、并不随量化缩小。按理论值估算 → 上下文算大 → 加载后爆显存（376832 那次实测占
 *  30.5/32.6GB，超了本项目 90% 的上限）。
 *  下面取值取「实测最坏情况」并留余量：q8_0 = 0.60（实测 0.573~0.778）、f16 = 1.15。 */
export function kvQuantFactor() {
  const q = String(readConfig().LLM_KV_QUANT ?? '').trim().toLowerCase()
  if (q === 'q8_0') return 0.60
  if (q === 'q5_1' || q === 'q5_0') return 0.42
  if (q === 'q4_1' || q === 'q4_0') return 0.36
  return 1.15  // '' / f16 / 未知值：探针的 kv_per_token 本身低估约一成半
}

/** 显存与上下文估算所针对的模型文件。
 *  单模型模式 = LLM_MODEL；router 模式 = LLM_MODEL（若该文件确实存在），否则目录里第一个 gguf。 */
export function vramTargetModelPath() {
  const configured = modelPath()
  if (!isRouterMode()) return configured
  if (existsSync(configured)) return configured
  const names = listGgufNames()
  return names.length > 0 ? join(DIRS.models, names[0]) : configured
}

/** GPU 总显存（MiB）；nvidia-smi 缺失/失败返回 0。 */
export function getTotalVramMiB() {
  try {
    const r = run('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'])
    const n = Number(String(r.stdout).trim().split(/\s+/)[0])
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch { return 0 }
}

/** KV 缓存可用的显存预算（**单一真相源**，resolveCtx 与 ctxForModel 共用）。
 *  两条约束取更小者：
 *   ① 总显存 − 模型占用 − 固定安全余量 1024MiB；
 *   ② 总显存的 `VRAM_USAGE_RATIO` − 模型占用（留余量给桌面/浏览器/其它程序）。
 *  为什么要加 ②：实测 Qwen3-Coder-30B-A3B（24.5GB）只按 ① 算时占到了
 *  31966/32607 MiB（**97.9%**），只剩 0.6GB —— 桌面稍一用显存就有 OOM 风险。
 *  历史：95%（4.4.7）→ 90%（2026-11-01 用户拍板，整卡只剩 507MiB 太极端）
 *  → 92%（2026-12-05 用户要求「维持上下文长度，显存上限改 92%」；上下文另有
 *  LLM_CTX_CAP=262144 硬顶，放宽到 92% 不会让 Qwen4 的 ctx 变大，只是给其它
 *  模型（27B 等）多一点空间、并让「满不满」的判定更贴近实际）。 */
const VRAM_USAGE_RATIO = 0.92
function kvBudgetFor(totalVram, modelVramMiB) {
  const byMargin = totalVram - modelVramMiB - 1024
  const byRatio = totalVram * VRAM_USAGE_RATIO - modelVramMiB
  return Math.min(byMargin, byRatio)
}

/** 模型权重里有多少 MiB **不进显存**（留在内存），上下文估算要把它扣掉。
 *  ① probe.pinned_bytes：llama.cpp 恒定留在内存的大嵌入表（`per_layer_token_embd`，
 *     Qwen4 有 14.31GiB），不管 -ngl 多少都不上显存；
 *  ② probe.moe_bytes：LLM_CPU_MOE 指定把**前 N 层**（`-ncmoe N`）或**全部**（`-cmoe`）
 *     的专家权重放内存。
 *  2026-12-05 实测背景：不扣这两项时，Qwen4 按 39.47GiB「全进显存」估算，KV 预算被压到
 *  723MiB → 上下文只给 65536；实际只占 25.2GB 显存（还有 7GB 空着），上下文白少了 5 倍。 */
function cpuOffloadMiB(probe) {
  if (!probe) return 0
  const pinned = Number(probe.pinned_bytes) || 0
  const moe = Number(probe.moe_bytes) || 0
  const layers = Number(probe.block_count) || 0
  const mode = String(readConfig().LLM_CPU_MOE ?? '').trim().toLowerCase()
  let bytes = pinned
  if (moe > 0 && layers > 0) {
    if (mode === 'all') bytes += moe
    else if (/^\d+$/.test(mode) && Number(mode) > 0) bytes += moe * Math.min(Number(mode), layers) / layers
    // 5.1.5：'auto' 在这里**按不卸**算（返回 0）——auto 是「超了才卸」，上下文先按最坏情况估，
    // 真正加载时会带上 autoMoeLayers 的层数，显存只会更低、不会超估算。
  }
  return Math.round(bytes / 1048576)
}

/** 模型的权重总大小（MiB）——分片模型取**全部分片**之和（probe 已按文件名前缀汇总）。
 *  探测不到才退回单文件体积。分片只算首个文件会少算一半以上。 */
function modelTotalMiB(probe, modelPath) {
  const probed = Number(probe?.total_bytes) || 0
  if (probed > 0) return probed / 1048576
  return existsSync(modelPath) ? statSync(modelPath).size / 1048576 : 0
}

/** 上下文硬顶（4.5.22）：LLM_CTX_CAP 设了正数时，算出来的上下文不超过它。
 *  2026-12-05 用户要求「将上下文降低到 256k」——给自动公式一个上限，别让它把
 *  311296 顶满显存；留出的余量给桌面/ComfyUI，也便于对比不同上下文的实际速度。 */
function applyCtxCap(ctx) {
  const cap = Number(readConfig().LLM_CTX_CAP) || 0
  return cap > 0 ? Math.min(ctx, cap) : ctx
}


/** 解析上下文窗口：LLM_CTX=auto 时按显存自动计算（取能容纳的最大 16K 整数倍），否则用固定值。
 *  4.4：KV 缓存量化（LLM_KV_QUANT）后每 token 的 KV 占用按系数下降，
 *  这里同步折算——否则「省下来的显存白省」，auto 算出的上下文不会变大。
 *  5.4.22：Strata 引擎**不走显存公式**（用户 2026-12-09「问题是显存没用完啊」+ 实测确认）——
 *  Strata 的 KV 是弹性的（引擎日志：`kv: 0.12 of 10.31 GiB mapped ... virtual, grows with the context`），
 *  显存不够会自动溢到内存/SSD；实测 1M 上下文比 240K 显存还低（27.0 vs 27.5GB）、问答正常。
 *  按 llama.cpp 的「剩余显存 ÷ 每 token KV」算只会把窗口白白压到 240K。
 *  Strata 时直接用 LLM_CTX（固定值）或 LLM_CTX_CAP 硬顶（=1M），都不设就回落 1M。 */
export function resolveCtx() {
  const cfg = readConfig()
  const raw = String(cfg.LLM_CTX ?? '').trim().toLowerCase()
  if (llmEngine() === 'basalt') {
    const bm = basaltModelId()
    return bm ? basaltCtxFor(bm.id) : 131072
  }
  if (llmEngine() === 'strata') {
    const cap = Number(cfg.LLM_CTX_CAP) || 0
    if (raw !== 'auto' && raw !== '') return Number(cfg.LLM_CTX) || 32768
    return cap > 0 ? cap : 1048576
  }
  if (raw !== 'auto') return Number(cfg.LLM_CTX) || 32768
  const target = vramTargetModelPath()
  const probe = probeModel(target)
  const totalVram = getTotalVramMiB()
  const modelBytes = modelTotalMiB(probe, target)
  if (!probe?.kv_per_token || !totalVram || !modelBytes) return applyCtxCap(131072)  // 兜底：探测不到用 128K
  const overheadMiB = 2000   // CUDA 上下文 + embedding + 计算图缓冲（实测 2.7~3.2GB，旧值 1536 偏小）
  const modelVramMiB = modelBytes - cpuOffloadMiB(probe) + mmprojMiB(target) + mtpMiB(target) + overheadMiB
  const kvBudgetMiB = kvBudgetFor(totalVram, modelVramMiB)
  if (kvBudgetMiB <= 0) return 8192
  const kvPerToken = probe.kv_per_token * kvQuantFactor()
  let ctx = Math.floor(kvBudgetMiB * 1048576 / kvPerToken)
  if (probe.native_context) ctx = Math.min(ctx, probe.native_context)  // 不超过模型原生上限
  ctx = applyCtxCap(ctx)                  // 4.5.22：LLM_CTX_CAP 硬顶
  ctx = Math.floor(ctx / 16384) * 16384   // 向下取整到 16K 整数倍
  ctx = Math.max(ctx, 8192)               // 下限保护
  return ctx
}

/** 单模型自动上下文（B，4.5）：给定 gguf 路径，按「模型体积 + 剩余显存 + KV 压缩」算最大可容纳上下文。
 *  与 resolveCtx 同公式，但作用于任意模型文件（供 router 模式逐模型写 preset.ini）。
 *  @param {string} modelPath  gguf 文件绝对路径
 *  @returns {number} 上下文长度（16K 倍数，下限 8192，上限模型原生/硬顶） */
export function ctxForModel(modelPath) {
  const probe = probeModel(modelPath)
  const totalVram = getTotalVramMiB()
  const modelBytes = modelTotalMiB(probe, modelPath)
  if (!probe?.kv_per_token || !totalVram || !modelBytes) return applyCtxCap(131072)  // 兜底（也受硬顶约束）
  const overheadMiB = 2000   // 实测：权重+mmproj+KV 之外仍占 2.7~3.2GB（旧值 1536 偏小）
  const modelVramMiB = modelBytes - cpuOffloadMiB(probe) + mmprojMiB(modelPath) + mtpMiB(modelPath) + overheadMiB
  const kvBudgetMiB = kvBudgetFor(totalVram, modelVramMiB)
  if (kvBudgetMiB <= 0) return 8192
  const kvPerToken = probe.kv_per_token * kvQuantFactor()
  let ctx = Math.floor(kvBudgetMiB * 1048576 / kvPerToken)
  if (probe.native_context) ctx = Math.min(ctx, probe.native_context)
  ctx = applyCtxCap(ctx)                  // 4.5.22：LLM_CTX_CAP 硬顶
  ctx = Math.floor(ctx / 16384) * 16384
  return Math.max(ctx, 8192)
}

/** 生成 llama.cpp INI preset 文件（B，4.5）：router 模式下每个模型各拿各的上下文。
 *  节名 = 文件名去 .gguf 后缀（llama.cpp 的 --alias 与此一致，实测确认）。
 *  写法：`[*]` 默认 ctx=0（模型原生），逐模型节覆盖 ctx-size。
 *  **必须无 BOM**（BOM 导致 llama.cpp 解析失败，实测）。
 *  @returns {{file:string, models:Array<{name:string, ctx:number}>}} */
export function buildLlmPreset() {
  // 5.1.0：有实测记录的模型，ctx 用实测值（不再按公式）——与 perModelVram 同一数据源。
  let benchMap = null
  try { benchMap = JSON.parse(readFileSync(join(DIRS.models, 'vram-estimate.json'), 'utf8')) } catch { /* 无实测 */ }
  // 5.4.33：per-model ctx 覆盖（models\ctx-override.json）优先于实测记录。
  //   5.1.0 让 preset 用「实测 ctx」是为了别超出实测安全线，但 bench 的 ctx 只是**那次测试用的 ctx**
  //   （27B 在 2026-12-08 只测了 32k），一旦写进记录就把运行时锁死在 32k：
  //   Auto 选中 27B 后长会话直接被 llama 拒（实测 "54805 tokens exceeds the available context size
  //   (32768)"）。所以要更大窗口时写覆盖文件，而不是去改 bench 记录。
  let ctxOverride = {}
  try { ctxOverride = JSON.parse(readFileSync(join(DIRS.models, 'ctx-override.json'), 'utf8')) } catch { /* 无覆盖 */ }
  const models = listGgufNames().map(name => {
    const p = join(DIRS.models, name)
    const id = name.replace(/\.gguf$/i, '')
    const b = benchMap?.[id]?.bench ?? null
    const overrideCtx = Number(ctxOverride?.[id]) || 0
    return {
      name: id,
      ctx: overrideCtx > 0 ? overrideCtx : (b?.ctx ? Number(b.ctx) : ctxForModel(p)),
      // 这个模型配套的视觉投影器（没配就是 null）——只写进它自己的节，不污染别的模型。
      mmproj: mmprojFor(p),
      // 5.1.3：MTP 投机解码草稿头（同样只写进它自己的节；草稿头必须与量化档精确匹配）。
      // 5.1.4：受 LLM_MTP 总开关控制——关掉时连 preset 都不写。
      mtp: mtpEnabled() ? mtpFor(p) : null,
      // 5.1.5：MoE 专家层卸内存。**router 模式原来完全没处理 LLM_CPU_MOE**（只有单模型拼了
      // -ncmoe），所以设了也不生效——这次一并修好：逐模型节写 n-cpu-moe / cpu-moe。
      cpuMoe: effectiveCpuMoe(p),
    }
  })
  const lines = ['[*]', 'ctx-size = 0']
  for (const m of models) {
    lines.push('', `[${m.name}]`, `ctx-size = ${m.ctx}`)
    // 路径统一用正斜杠：preset 的值是「原样交给 CLI」的，反斜杠有被当转义的风险。
    if (m.mmproj) lines.push(`mmproj = ${String(m.mmproj).replace(/\\/g, "/")}`)
    if (m.mtp) {
      // llama.cpp 的 preset 键就是 CLI 参数名：spec-type / spec-draft-model。
      lines.push('spec-type = draft-mtp')
      lines.push(`spec-draft-model = ${String(m.mtp).replace(/\\/g, "/")}`)
    }
    // 5.1.5：preset 键名就是 CLI 长参数名（--cpu-moe / --n-cpu-moe）。
    if (m.cpuMoe?.mode === 'all') lines.push('cpu-moe = 1')
    else if (m.cpuMoe?.mode === 'layers' && m.cpuMoe.layers > 0) lines.push(`n-cpu-moe = ${m.cpuMoe.layers}`)
  }
  const file = join(DIRS.models, 'preset.ini')
  writeFileSync(file, lines.join('\n') + '\n', { encoding: 'utf8' })
  // 逐模型显存预估一起落盘（和 preset 的 ctx 同一套公式），给 dsh-tasks 的「显存门禁」用。
  // 那边原来按 gguf 体积 × 1.12 + 2500 猜，对分片模型/CPU 专家卸载会差很多（Qwen4 估 31360、
  // 实测只要 30594，差 79MiB 就判成装不下、整轮走云端）。一个数字只有一处真相。
  try {
    // 【5.1.8 修·2026-12-08】这里原来整份覆盖，会把 bench 写进去的 `strata:<id>` 实测记录抹掉
    // （Strata 模型不在 models\ 里，perModelVram 遍历不到它）。保留这些非 gguf 的键。
    const estFile = join(DIRS.models, 'vram-estimate.json')
    let prev = {}
    try { prev = JSON.parse(readFileSync(estFile, 'utf8')) } catch { /* 首次生成 */ }
    const fresh = perModelVram()
    for (const k of Object.keys(prev)) {
      // 5.2.0 修：perModelVram() 只认 bench 字段，**不认识 bench.mjs 写的 current**
      // （当前配置实测峰值）。这里原来整份覆盖 → 每次「应用参数/恢复本地模型」都会把
      // 刚测出来的 current 抹掉，插件门禁只能退回公式值（实测 2026-12-08 17:56：bench 测完
      // 1 秒后 restore 就把它清了）。凡是 prev 里有 current 的键，原样带过来。
      if (!(k in fresh)) {
        if (k.startsWith('strata:') || k.startsWith('basalt:')) fresh[k] = prev[k]
        continue
      }
      if (prev[k]?.current) fresh[k].current = prev[k].current
    }
    writeFileSync(estFile, JSON.stringify(fresh, null, 2) + '\n', { encoding: 'utf8' })
  } catch { /* 写不出来不影响 preset 本身 */ }
  return { file, models }
}

/** 逐模型显存预估（与 preset 的 ctx 同源）：id(=文件名去 .gguf) → {ctx, modelMiB, kvMiB, totalMiB}。
 *  totalMiB 就是「这个模型按当前配置加载后大概占多少显存」，dsh-tasks 的门禁直接拿它当需求。
 *  5.1.0：若该模型有实测记录（bench 字段，由 server\bench.mjs 测试后写入），
 *  ctx 以实测为准（用户要求「不再用公式计算，直接参考实测结果」）。 */
export function perModelVram() {
  const out = {}
  let benchMap = null
  try { benchMap = JSON.parse(readFileSync(join(DIRS.models, 'vram-estimate.json'), 'utf8')) } catch { /* 没有实测文件 */ }
  for (const name of listGgufNames()) {
    const p = join(DIRS.models, name)
    const probe = probeModel(p)
    const id = name.replace(/\.gguf$/i, '')
    const b = benchMap?.[id]?.bench ?? null
    const ctx = b?.ctx ? Number(b.ctx) : ctxForModel(p)
    const modelMiB = Math.round(modelTotalMiB(probe, p) - cpuOffloadMiB(probe)) + mmprojMiB(p) + mtpMiB(p) + 2000
    const kvMiB = probe?.kv_per_token ? Math.round(ctx * probe.kv_per_token * kvQuantFactor() / 1048576) : 0
    // 4.5.22：顺带报出这个模型留在内存的权重（dsh-tasks/排查时能看到内存账单）
    const cpuMiB = cpuOffloadMiB(probe)
    out[id] = { ctx, modelMiB, kvMiB, totalMiB: modelMiB + kvMiB, cpuMiB, ...(b ? { bench: b } : {}) }
  }
  return out
}

/** 显存占用预估（4.4）：把「模型 + KV 缓存 + 开销」拆开显示，启动前就知道够不够。
 *  @returns {{model:string, modelMiB:number, kvMiB:number|null, overheadMiB:number,
 *             totalMiB:number, totalVramMiB:number, freeMiB:number|null, ctx:number,
 *             kvQuant:string, router:boolean, fits:boolean|null}} */
export function estimateVram() {
  const cfg = readConfig()
  if (llmEngine() === 'basalt') {
    // Basalt 自己决定权重/专家放显存还是内存（放不下的专家溢到 RAM），没有 llama.cpp 那种确定性公式；
    // 这里只报模型文件体积与目标窗口，fits=null 表示「由引擎运行时决定」，不虚报装得下/装不下。
    const bm = basaltModelId()
    const totalVramMiB = getTotalVramMiB()
    const modelMiB = bm ? Math.round(bm.size / 1048576) : 0
    return {
      model: bm?.path ?? '',
      modelMiB,
      cpuOffloadMiB: 0,
      kvMiB: null,
      overheadMiB: 0,
      totalMiB: modelMiB,
      totalVramMiB,
      freeMiB: totalVramMiB ? totalVramMiB - modelMiB : null,
      ctx: resolveCtx(),
      kvQuant: 'int8/auto',
      router: false,
      fits: null,
      engine: 'basalt',
    }
  }
  const model = vramTargetModelPath()
  const probe = probeModel(model)
  const ctx = resolveCtx()
  const totalVramMiB = getTotalVramMiB()
  const overheadMiB = 2000
  const cpuMiB = cpuOffloadMiB(probe)
  const modelMiB = Math.round(modelTotalMiB(probe, model) - cpuMiB) + mmprojMiB(model) + mtpMiB(model) + overheadMiB
  const kvMiB = probe?.kv_per_token
    ? Math.round(ctx * probe.kv_per_token * kvQuantFactor() / 1048576)
    : null
  const totalMiB = modelMiB + (kvMiB ?? 0)
  return {
    model,
    modelMiB,
    cpuOffloadMiB: cpuMiB,
    kvMiB,
    overheadMiB,
    totalMiB,
    totalVramMiB,
    freeMiB: totalVramMiB ? totalVramMiB - totalMiB : null,
    ctx,
    kvQuant: String(cfg.LLM_KV_QUANT ?? '').trim() || 'f16',
    router: isRouterMode(),
    fits: totalVramMiB ? totalMiB <= totalVramMiB : null,
  }
}

/** 解析最大输出 token：LLM_MAXTOKENS=auto 时用模型自身上限（探测，缺省 32K），否则用固定值；最终都不超过上下文窗口。 */
export function resolveMaxTokens(ctx) {
  const cfg = readConfig()
  const raw = String(cfg.LLM_MAXTOKENS ?? '').trim().toLowerCase()
  const modelMax = probeModel()?.max_output ?? 32768
  const cap = raw === 'auto' ? modelMax : (Number(cfg.LLM_MAXTOKENS) || modelMax)
  return Math.min(cap, ctx)
}

/** 把本地大模型接入 Harness：在 profile patch 的 llm-pi-ai 路由里维护 local-llama 这条 OpenAI 协议 config，
 *  并把 agent-default-model 指向它（4.2.2 起本地模型改走 openai-completions 适配器，不再用 llm-deepseek 私有协议）。
 *
 *  0.1.7 起 harness 废弃了 `data\settings.yaml`：启动时 dsh-settings 会把该文件改名成
 *  `settings.yaml.imported` 并把各段迁进 profile 的 patch（= `cordis.patch.yml`），
 *  之后所有配置读写都走 configEditor.documentPath → patchPath。启动器若还往老路径写，
 *  会被 dsh 下次启动再次迁走，形成「写了就没、找不到就 ENOENT」的循环，
 *  dsh-tasks / ml-study 的模型自动切换因此失效（停不掉、也切不回）。
 */
/** 读取 profile patch 里指定 id 的条目（不存在返回 null）。解析失败也返回 null，不抛。 */
export function readProfileEntry(id) {
  const file = profilePatchFile()
  if (yaml === null || !existsSync(file)) return null
  let doc
  try {
    doc = yaml.load(readFileSync(file, 'utf8'), yamlLoadOptions())
  } catch {
    return null
  }
  if (!Array.isArray(doc)) return null
  let target = null
  for (const row of doc) {
    if (row && typeof row === 'object' && row.id === id) target = row
  }
  return target
}

/** 是否应由启动器补写默认模型 `auto/auto`（2026-12-20）。
 *  只在「这个 profile 还没被启动器接管过」（profile patch 里没有 `llm-pi-ai`）或
 *  「默认模型指向的本地模型已经不存在」时补。
 *  关键：profile 已有 `llm-pi-ai` 却缺 `agent-default-model`，说明用户显式选的是
 *  dsh-base 自带默认（deepseek-official/deepseek-flash）——dsh 的 config-editor 会
 *  把与继承值相同的覆盖删掉——这里绝不能再补回 auto/auto，否则用户每次启动/保存设置
 *  都会被重置成 Auto。
 */
export function shouldSeedAutoDefault({ hasDefault, danglingLocal, firstProfileSync }) {
  return danglingLocal === true || (hasDefault !== true && firstProfileSync === true)
}

export function syncSettings() {
  const cfg = readConfig()
  const id = modelId()
  const llmPort = Number(cfg.LLM_PORT)
  // A（4.5）：用**实际生效**的上下文，而不是「按当前配置算出来的值」。
  // 服务在跑时两者可能不同（改了配置没重启模型）——那时声明配置值会让 Harness 超出服务器能力。
  const ctx = effectiveCtx()
  const maxTok = resolveMaxTokens(ctx)
  // 视觉能力**按模型**声明（4.5）：只有配了对应投影器（mmproj）的模型才声明图像输入。
  // 声明错代价很大：Harness 会把图片发给看不了图的模型 → 整轮 UNSUPPORTED_CONTENT。

  // llama-server 说的是标准 OpenAI 协议，必须挂在 openai-completions 适配器下。
  // 4.2.2 之前本地模型误配在 llm-deepseek（DeepSeek 私有 Messages 协议）上，
  // 简单回复碰巧能过、但工具调用参数解析一碰就报 "DeepSeek Messages expected a JSON object"。
  // 现改走 llm-pi-ai 路由下的 local-llama（openai-completions），云端 deepseek 路由不动。
  // 4.4：router 模式一次把 models 目录里所有 gguf 都声明给 Harness（配合 --models-dir 热切换）；
  // 单模型模式仍只声明当前 LLM_MODEL 这一个。
  const router = isRouterMode()
  let llamaModels
  if (router) {
    // B（4.5）：router 模式下逐模型算上下文（不同体积的模型各拿各的），
    // 与 preset.ini 里的 ctx-size 保持一致。
    llamaModels = listGgufNames().map(name => {
      const p = join(DIRS.models, name)
      const mCtx = ctxForModel(p)
      const pMax = probeModel(p)?.max_output ?? 32768
      return {
        id: name.replace(/\.gguf$/i, ''),
        contextWindow: mCtx,
        maxTokens: Math.min(pMax, mCtx),
        // 键名必须是 `input`：harness llm-pi-ai（openai-completions 路由）模型条目 schema 只认 input，
        // 写 inputModalities（llm-deepseek 时代遗留键）会被静默忽略 → 本地模型在运行中的 dsh 里全是纯文本
        // （4.5.0 起每次会话带图必 UNSUPPORTED_CONTENT，2026-10-06 定位）。
        // 5.4.36：modlens 开着 autoRead 时一律声明 image（图片由 modlens 读成文字，引擎看不了图也无妨）。
        ...((mmprojFor(p) !== null || modlensAutoRead()) ? { input: ['text', 'image'] } : {}),
      }
    })
  } else {
    llamaModels = [
      {
        id,
        contextWindow: ctx,
        maxTokens: maxTok,
        ...((mmprojFor() !== null || modlensAutoRead()) ? { input: ['text', 'image'] } : {}),
      },
    ]
  }
  // 5.4.12/5.4.13：让对话下拉框也能选到 Strata 模型（2026-12-09 用户报「对话下拉菜单没法选strata模型」）。
  // 5.4.14：**按引擎分组**（用户原话「按引擎分组」）——Strata 模型单独挂一个 provider
  //   （displayName=Strata、路由 id `local-strata`），不再混在 `local-llama` 里，
  //   这样对话下拉框里 llama.cpp 和 Strata 各成一组。
  //   两个 provider 指向同一个 8080（同一时刻只有一个引擎在服务），选到没在跑的那个会 404；
  //   但两边都列出来、绝不隐藏——用户对「原有的东西少了一样」极敏感（5.4.12 的教训）。
  // 只有当前引擎是 Strata 时才把 local-strata 挂给 Harness。llama.cpp 引擎下 8080 上跑的是
  // 另一个模型，列出 strata 模型只会让下拉框里出现一个选了必 404 的选项。
  // 2026-12-10 用户反馈「下拉菜单没有 Strata 的模型」：**必须恢复两边都列**，没跑的那个靠
  // 显示名标「（Strata 未运行）」。用户对「原有的东西少了一样」极敏感（5.4.12 教训），
  // 不要自作聪明隐藏选项。
  const sm = strataModelId()
  let localStrata = null
  if (sm) {
    // 上下文优先用**该模型上次真正启动时的值**（lastLlmRun）：Strata 在跑的时候 resolveCtx()
    // 会因为显存已被占满而算出一个很小的窗口，声明它就等于把上下文压扁。
    const rec = lastLlmRun()
    // 6.x（2026-12-13 修）：声明的上下文**优先问正在服务的引擎**（/v1/models 的 context_length）。
    // 实测踩到：llm-run 记录里是 1048576（换 cap 之前），实际引擎只开 131072 → dsh 会以为有 1M，
    // 长会话直接被引擎拒。引擎在跑就以它为准，并且永远不超过 LLM_CTX_CAP。
    const ctxCap = Number(cfg.LLM_CTX_CAP) || 0
    const liveCtx = (() => {
      try {
        const r = spawnSync(nodeExe(), ['-e', `fetch('http://${cfg.LLM_HOST}:${llmPort}/v1/models').then(r=>r.json()).then(j=>{const m=(j.data||[])[0]||{};process.stdout.write(String(m.context_length||m.max_context_length||0))}).catch(()=>process.stdout.write('0'))`], { encoding: 'utf8', timeout: 4000, windowsHide: true })
        const v = Number(String(r.stdout ?? '').trim())
        return v > 0 ? v : 0
      } catch { return 0 }
    })()
    const recorded = rec?.engine === 'strata' && rec.alias === sm.id && Number(rec.ctx) > 0 ? Number(rec.ctx) : 0
    let strataCtx = liveCtx || recorded || ctx
    if (ctxCap > 0) strataCtx = Math.min(strataCtx, ctxCap)
    // 5.4.36：modlens 开着 autoRead 时一律声明 image——图片经 dsh 准入后由 modlens
    //   在 agent/pre-step 钩子里读成文字证据再交给模型，引擎看不了图也无妨（用户 2026-12-10
    //   「没法发送」：.strata 构建不声明 image → dsh 把图直接替换成占位文字 → modlens 读不到）。
    //   只有 modlens 关掉时才按模型类型决定（保持 5.4.25 的保守行为）。
    const declareImage = modlensAutoRead() || strataModelReadsPictures(sm.id)
    // 6.x（2026-12-13 修）：**列出全部 present 的 Strata 模型**，不再只列 STRATA_MODEL 那一个。
    // 用户报「对话下拉菜单怎么没有这个模型」：换 STRATA_MODEL 后 syncSettings 只写一条，
    // 旧模型（qwen4-35b-a3b-…）从下拉里消失 —— 用户对「原有的东西少了一样」极敏感，
    // 换引擎/换模型不该把别的模型从列表里抹掉。当前在跑的那个排最前。
    const strataIds = strataModelList().filter(m => m.state === 'present').map(m => m.id)
    const orderedIds = [sm.id, ...strataIds.filter(id => id !== sm.id)]
    const aliasOf = (id) => strataEngineAlias(id)
    const currentAlias = aliasOf(sm.id)
    const strataModels = orderedIds.map((id) => ({
      id: aliasOf(id),
      contextWindow: strataCtx,
      maxTokens: localMaxTokens(strataCtx),
      ...(modlensAutoRead() || strataModelReadsPictures(id) ? { input: ['text', 'image'] } : {}),
      ...(id === sm.id ? {} : { name: `${aliasOf(id)}（未加载，会热切换）` }),
    }))
    localStrata = {
      displayName: 'Strata',
      api: 'openai-completions',
      baseURL: `http://${cfg.LLM_HOST}:${llmPort}/v1`,
      apiKeyEnv: 'LLM_API_KEY',
      // 5.4.25：**GGUF 构建能看图**（Strata 官方支持的 UD-* / GSQ-* GGUF 跑在 strata.exe 上，
      //   启动行有 `--vision`、视觉塔真加载、实测发图 200 答对颜色）；`.strata` 构建仍不行
      //   （q4-lite 协议没有 GENI，见 0mxezs7eb）。所以按模型类型决定要不要声明 image：
      //   声明错代价很大——把图发给看不了的模型会整轮 UNSUPPORTED_CONTENT。
      // 5.4.29：`maxTokens` 不能再取满额（32768）——64K 窗口下它 + compaction 的 headroom 会超过窗口，
      //   切换模型时压缩直接失败（`reserves 32768 completion tokens and 65536 headroom tokens … leaving
      //   no pressure budget`）。这里取窗口的 1/8（64K → 8192），给压缩留出空间。
      models: declareImage ? strataModels.map(m => ({ ...m, input: ['text', 'image'] })) : strataModels,
    }
  }
  // ---------- Basalt provider（6.x）----------
  // 与 Strata 同样的策略：把 models\basalt 下所有 .basalt 都列给 dsh（当前模型排最前），
  // 模型没在跑时加「（Basalt 未运行）」标记。Basalt 服务端自己按请求的 model 别名热切换。
  const basaltList = basaltModelList()
  let localBasalt = null
  if (basaltList.length > 0) {
    const bmCur = basaltModelId()
    const orderedBm = bmCur ? [bmCur, ...basaltList.filter(m => m.id !== bmCur.id)] : basaltList
    const basaltModels = orderedBm.map((m) => {
      const mctx = basaltCtxFor(m.id)
      return {
        id: m.id,
        contextWindow: mctx,
        maxTokens: localMaxTokens(mctx),
        ...(modlensAutoRead() || basaltVisionMode(m.id) ? { input: ['text', 'image'] } : {}),
        // 5.4.80：逐模型声明推理档位（/v1/models 的 reasoning.supported_efforts）。
        // Qwen4 系只认 xhigh（写 max 是空发）；DeepSeek 等认 max。off 发送 reasoning_effort=none，其余原样发送。
        reasoningEfforts: basaltReasoningMenu(m.id),
        ...(bmCur && m.id === bmCur.id ? {} : { name: `${m.id}（未加载，会热切换）` }),
      }
    })
    localBasalt = {
      displayName: 'Basalt',
      api: 'openai-completions',
      baseURL: `http://${cfg.LLM_HOST}:${llmPort}/v1`,
      apiKeyEnv: 'LLM_API_KEY',
      // 5.4.78：未显式选择推理等级时默认 low（Basalt 自身默认是 high）。会话里在模型选择器中可改。
      reasoning: 'low',
      models: basaltModels,
    }
  }
  // 5.4.16：给「没在跑的那个引擎」的模型名加标记（用户 2026-12-09「没跑引擎对应的模型直接灰色」）。
  // dsh 的模型下拉里**没有模型级禁用/灰色字段**（disabled 只用在会话被锁和搜索框 busy），
  // `PiAiModelProfile` 只有 `name`（显示名，默认用 id）——所以退一步用显示名标出来：
  // 仍然可选、不被隐藏，但一眼能看出哪个要切引擎。换引擎后下次同步自动去掉标记。
  const activeEngine = llmEngine()
  const llamaRunning = activeEngine === 'llamacpp'
  if (!llamaRunning) for (const m of llamaModels) m.name = `${m.id}（llama.cpp 未运行）`
  if (localStrata !== null && activeEngine !== 'strata') {
    for (const m of localStrata.models) m.name = `${m.id}（Strata 未运行）`
  }
  if (localBasalt !== null && activeEngine !== 'basalt') {
    for (const m of localBasalt.models) m.name = `${m.id}（Basalt 未运行）`
  }
  const localLlama = {
    displayName: 'llama.cpp',
    api: 'openai-completions',
    baseURL: `http://${cfg.LLM_HOST}:${llmPort}/v1`,
    apiKeyEnv: 'LLM_API_KEY',
    models: llamaModels,
  }
  // 只更新本地 provider，云端 DeepSeek 交给 harness 自带的 deepseek-official（账号/API key 插件）。
  // 旧版这里还会再挂一条 pi-ai 的 `deepseek` 路由 → 模型下拉里同一批 DeepSeek 模型出现两次
  // （用户 2026-12-10「将DeepSeek模型合并一下，重复了」）。检测到内置插件就删掉 pi-ai 那条。
  const hasBuiltinDeepseek = existsSync(join(DIRS.harness, 'node_modules', '@deepseek-ai', 'dsh-llm-deepseek-api-key'))
  const existing = readProfileEntry('llm-pi-ai')
  // 这个 profile 是否第一次被启动器同步（还没有 llm-pi-ai 条目）。只有首次才补 Auto 种子。
  const firstProfileSync = existing === null
  // 不论 profile 里有没有旧的 llm-pi-ai 条目，都要把本地 provider 写全（旧的写法在
  // 「条目不存在」时什么都写不进去 → 首次启动模型下拉是空的，踩过一次）。
  const merged = (existing?.config?.providers && typeof existing.config.providers === 'object')
    ? { ...existing.config.providers }
    : {}
  merged['local-llama'] = localLlama
  if (localStrata) merged['local-strata'] = localStrata
  else delete merged['local-strata']        // 没有 Strata 模型时别留一条会 404 的空路由
  if (localBasalt) merged['local-basalt'] = localBasalt
  else delete merged['local-basalt']        // 没有 Basalt 模型时别留一条会 404 的空路由
  if (hasBuiltinDeepseek) delete merged.deepseek
  const piConfig = { providers: merged }
  // 默认模型（4.5.6 起）：启动器只负责"告诉 Harness 本机有哪些本地模型"
  // （上面 llm-pi-ai 的 provider 清单），默认模型交给用户 / Auto。
  // 种子 `auto/auto` 只在**首次接管这个 profile**、或默认指向一个**已经不存在的本地模型**
  // 时才补；其余情况（已是 auto/auto、用户显式选的云端/本地模型、以及缺条目但已经被
  // 启动器接管过的 profile）一律原样保留、不覆盖。
  // 2026-12-20 踩坑：用户选 dsh 内置默认 deepseek-flash 时，config-editor 会删掉与
  // 继承值相同的覆盖；以前把「缺条目」当成「没设过」而补 auto/auto，每次启动/保存设置
  // 都把用户指定的模型重置回 Auto。现在用 firstProfileSync 区分。
  const entries = [{ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: piConfig }]
  // 5.4.29：本地模型的 compaction 预算写在 **dsh-base 的 cordis.patch.yml**（`compaction-basic` 在那里是
  //   **嵌套条目**，profile 顶层 patch 写同 id 匹配不上，配置会被静默忽略——踩过一次）。
  //   这里不再往 profile 里塞 compaction 条目，改用 patchHarnessCompactionBasic() 直接补 dsh-base 那一份。
  const localCompactionTargets = [
    ...(localStrata && sm ? [{ provider: 'local-strata', model: sm.id, contextWindow: Number(localStrata?.models?.[0]?.contextWindow) || ctx }] : []),
    ...(localBasalt ? localBasalt.models.map(m => ({ provider: 'local-basalt', model: m.id, contextWindow: m.contextWindow || ctx })) : []),
  ]
  patchHarnessCompactionBasic(localCompactionTargets, llamaModels.map(m => ({ provider: 'local-llama', model: m.id, contextWindow: Number(m?.contextWindow) || ctx })))
  patchCompactionDefault()
  const curDefault = readProfileEntry('agent-default-model')?.config
  const hasDefault = curDefault !== null && curDefault !== undefined
    && typeof curDefault.provider === 'string' && typeof curDefault.model === 'string'
  const defaultPool = !hasDefault ? null
    : curDefault.provider === 'local-llama' ? llamaModels
      : curDefault.provider === 'local-strata' ? (localStrata?.models ?? [])
        : curDefault.provider === 'local-basalt' ? (localBasalt?.models ?? [])
          : null
  const danglingLocal = defaultPool !== null && !defaultPool.some(m => m.id === curDefault.model)
  if (shouldSeedAutoDefault({ hasDefault, danglingLocal, firstProfileSync })) {
    entries.push({
      id: 'agent-default-model',
      name: '@deepseek-ai/dsh-agent-default-model',
      config: { provider: 'auto', model: 'auto' },
    })
  }
  // 5.4.15：dsh-tasks（Auto 本地路由）也要跟着引擎走。
  //  它用「配置的 model.local.provider + 服务器自报的模型 id」组请求目标
  //  （dsh-tasks/lib/index.js 的 localSelection()；单模型池时 model 直接取 /v1/models 的 id）。
  //  引擎=Strata 时模型挂在 `local-strata` 下，provider 还写 `local-llama` 就会报
  //  「pi-ai provider "local-llama" has no configured model "qwen4-…"」，整个 Auto 组加载失败。
  //  只改 provider/name 两个字段，其余原样保留。
  const tasksEntry = readProfileEntry('dsh-tasks-yf')
  const tLocal = tasksEntry?.config?.model?.local
  if (tLocal && typeof tLocal === 'object') {
    // 关键：**只有引擎确实是 Strata / Basalt 时**才让 Auto 指向对应 provider。
    // 其它引擎的 provider 只是目录展示（名字带「未运行」），拿它去写 Auto 路由目标会导致
    // `pi-ai provider "local-xxx" has no configured model "..."`，Auto 失效。
    const routingStrata = llmEngine() === 'strata' && localStrata !== null
    const routingBasalt = llmEngine() === 'basalt' && localBasalt !== null
    const wantProvider = routingStrata ? 'local-strata' : (routingBasalt ? 'local-basalt' : 'local-llama')
    const poolFirst = Array.isArray(tLocal.pool) ? tLocal.pool[0]?.id : null
    // 2026-12-10 修：引擎=llama 时原来取 poolFirst（池子第一条），而池子第一条
    // 正是 Strata 的 35B → 写进 local-llama 下就成了「provider local-llama has no
    // configured model qwen4-…」，Auto 整组加载失败（用户看到「Auto 又没了」）。
    // 应该取 llama 实际有的模型：llamaModels[0]（router 模式 = models\ 里的 gguf）
    // 或当前运行模型 id，最后才退回池子第一条。
    const bmRoute = basaltModelId()
    const wantName = routingStrata ? strataEngineAlias(sm.id)
      : routingBasalt ? (bmRoute?.id ?? localBasalt.models[0]?.id ?? (id || poolFirst || tLocal.name))
        : (llamaModels.some(m => m.id === id) ? id : (llamaModels[0]?.id ?? (id || poolFirst || tLocal.name)))
    // 5.4.28：**pool 也要跟着换**（用户 2026-12-09「无法切换本地模型」）。
    //   dsh-tasks 用 pool[].id 去匹配服务器 `/v1/models` 自报的 id；换了模型（如 .strata → GGUF）后
    //   池里还是旧 id（`Qwen4-35B-A3B-Uncensored-Q4_K_M`，已删）→ 匹配不上 → Auto 组没有本候选 → 切不过去。
    //   只在「池里一个当前引擎的模型都没有」时整体替换（保留池里第一条的 tasks 列表），
    //   用户自己维护的多模型池不动。
    let newPool = tLocal.pool
    // 6.x（2026-12-13 修）：Strata 的「可用 id」不能只算当前这一个——`/v1/models` 只报在跑的那个，
    // 但同引擎的其他模型能热切换。只认当前 id 会把用户池子里的旧模型误判为失效并整体替换
    // （实测：池子从 [qwen4, 27B] 被冲成 [新模型]）。改成「present 的全部 strata 模型」，
    // 并且当前模型不在池里时**追加**而不是整体重写。
    const strataPresentIds = routingStrata ? strataModelList().filter(m => m.state === 'present').map(m => m.id) : []
    const serverIds = routingStrata
      ? [strataEngineAlias(sm.id), ...strataPresentIds.map(strataEngineAlias)]
      : routingBasalt ? localBasalt.models.map(m => m.id) : llamaModels.map(m => m.id)
    const poolHasCurrent = Array.isArray(tLocal.pool) && tLocal.pool.some(p => serverIds.includes(String(p?.id ?? '')))
    // 当前本地模型的 tasks/vision 标记：Strata/Basalt 各自按自己的规则给
    const routeVision = routingStrata ? strataModelReadsPictures(sm.id)
      : routingBasalt ? (Boolean(basaltVisionMode(wantName)) || modlensAutoRead())
        : false
    if ((routingStrata || routingBasalt) && !poolHasCurrent) {
      const tasks = Array.isArray(tLocal.pool?.[0]?.tasks) ? tLocal.pool[0].tasks : ['default', 'long', 'quality', 'safety']
      newPool = [{ id: wantName, tasks, ...(routeVision ? { vision: true } : {}) }]
    } else if ((routingStrata || routingBasalt) && Array.isArray(tLocal.pool) && !tLocal.pool.some(p => String(p?.id ?? '') === wantName)) {
      const tasks = Array.isArray(tLocal.pool[0]?.tasks) ? tLocal.pool[0].tasks : ['default', 'long', 'quality', 'safety']
      newPool = [...tLocal.pool, { id: wantName, tasks, ...(routeVision ? { vision: true } : {}) }]
    }
    const poolChanged = JSON.stringify(newPool) !== JSON.stringify(tLocal.pool)
    if (tLocal.provider !== wantProvider || tLocal.name !== wantName || poolChanged) {
      entries.push({
        id: 'dsh-tasks-yf',
        name: 'dsh-tasks-yf',
        config: { ...tasksEntry.config, model: { ...tasksEntry.config.model, local: { ...tLocal, provider: wantProvider, name: wantName, pool: newPool } } },
      })
    }
  }
  patchProfileEntries(entries)
}

/** profile patch 文件（cordis.patch.yml）：0.1.7 起 Harness 配置的唯一落盘位置。 */
export function profilePatchFile() {
  return join(DIRS.data, 'profiles', 'web', 'cordis.patch.yml')
}

/** 合并式写入 profile patch：按 id 更新/追加条目并保留其余内容与注释。
 *  用 js-yaml 解析（与 dsh 同款），写回前整份校验，避免写坏 dsh 起不来。
 *  @param {Array<{id: string, name?: string, config: object}>} entries 要同步的条目 */
export function patchProfileEntries(entries) {
  const file = profilePatchFile()
  if (yaml === null) {
    console.warn('[launcher] 取不到 js-yaml（harness 未安装？），跳过配置同步')
    return { ok: false, reason: 'no-yaml' }
  }
  if (!existsSync(file)) {
    // profile 尚未生成：写成裸 settings.yaml 也没用（dsh 会迁走），直接跳过并留下线索。
    console.warn(`[launcher] profile patch 不存在，跳过配置同步：${file}`)
    return { ok: false, reason: 'patch-missing' }
  }
  let doc
  try {
    doc = yaml.load(readFileSync(file, 'utf8'), yamlLoadOptions())
  } catch (error) {
    console.warn(`[launcher] profile patch 解析失败，跳过配置同步：${error.message}`)
    return { ok: false, reason: 'parse-failed' }
  }
  if (!Array.isArray(doc)) {
    console.warn('[launcher] profile patch 不是顶层数组，跳过配置同步')
    return { ok: false, reason: 'not-a-list' }
  }
  for (const entry of entries) {
    // Upsert by id：先删掉所有同 id 的旧行，再追加一条（last-wins 语义不变，
    // 顺带在每次同步时清理历史遗留的重复条目——曾累积到 33 条 webserver）。
    doc = doc.filter(row => !(row && typeof row === 'object' && row.id === entry.id))
    doc.push({ id: entry.id, ...(entry.name ? { name: entry.name } : {}), config: entry.config })
  }
  const text = yamlDump(doc)
  // 自校验：dump 出来的东西必须还能解析回等价结构，否则宁可不写。
  const round = yaml.load(text, yamlLoadOptions())
  if (!Array.isArray(round) || round.length !== doc.length) {
    console.warn('[launcher] profile patch 自校验失败，未写入')
    return { ok: false, reason: 'verify-failed' }
  }
  writeFileSync(file, text, 'utf8')
  return { ok: true, count: entries.length }
}


/** 运行外部命令（同步），返回 {ok, stdout, stderr, code}。 */
export function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, ...options })
  return { ok: r.status === 0, code: r.status ?? r.signal, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

export function nodeExe() {
  const bundled = join(DIRS.runtimeNode, 'node.exe')
  return existsSync(bundled) ? bundled : 'node'
}

export function npmCli() {
  const bundled = join(DIRS.runtimeNode, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return existsSync(bundled) ? bundled : null
}

export function pidFile(name) {
  return join(DIRS.logs, `${name}.pid`)
}

export function readPid(name) {
  try {
    const v = readFileSync(pidFile(name), 'utf8').trim()
    return /^\d+$/.test(v) ? Number(v) : null
  } catch { return null }
}

export function writePid(name, pid) {
  mkdirSync(DIRS.logs, { recursive: true })
  writeFileSync(pidFile(name), String(pid), 'ascii')
}

export function clearPid(name) {
  try { writeFileSync(pidFile(name), '', 'ascii') } catch { /* ignore */ }
}

/**
 * 只在 pid 文件里记录的**就是**这个进程时清空。
 * 2026-11-05 事故：旧 dsh 进程退出时无条件清空 dsh.pid，把**新**进程写进去的 pid 抹成 0 字节；
 * 启动器随后判断「dsh 没在跑」→ 重启后不自动恢复，用户只能手动点。
 */
export function clearPidIf(name, pid) {
  try {
    const cur = readPid(name)
    if (cur === null || (pid && Number(pid) === cur)) clearPid(name)
  } catch { /* ignore */ }
}

/** 进程是否还活着（services.mjs 里有一份同名私有函数；core 不依赖 services，故各持一份）。 */
function pidAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

/** 本次「实际」启动 llama-server 用的参数（services.mjs 在 spawn 后写 logs\llm-run.json）。
 *  为什么要落盘：配置改了但模型没重启时，配置值 ≠ 服务器实际值。
 *  向 Harness 声明上下文必须用**实际值**——否则 Harness 会往一个服务器给不了的窗口里塞内容，
 *  每个请求都被 llama-server 以 `exceeds the available context size` 拒掉。
 *  （2026-10-03 实际事故：向 Harness 声明 180224、服务器实际 114688 → 本地会话直接卡死。） */
export function runningLlmRun() {
  try {
    const rec = JSON.parse(readFileSync(join(DIRS.logs, 'llm-run.json'), 'utf8'))
    return rec && pidAlive(rec.pid) ? rec : null
  } catch { return null }
}

export function writeLlmRun(rec) {
  try {
    mkdirSync(DIRS.logs, { recursive: true })
    writeFileSync(join(DIRS.logs, 'llm-run.json'), JSON.stringify(rec), 'utf8')
  } catch { /* 落盘失败不影响启动 */ }
}

/** 最近一次启动记录，**不看 pid 是否还活着**。
 *  为什么需要：Strata 的 `strata launch --no-tui` 在服务就绪后自己退出、服务留在后台，
 *  pid 校验必然失败 → runningLlmRun() 返回 null，读不到实际 ctx（5.4.12 加）。 */
export function lastLlmRun() {
  try { return JSON.parse(readFileSync(join(DIRS.logs, 'llm-run.json'), 'utf8')) } catch { return null }
}

export function clearLlmRun() {
  try { writeFileSync(join(DIRS.logs, 'llm-run.json'), '', 'utf8') } catch { /* ignore */ }
}

/** 实际生效的上下文：服务在跑 → 用它启动时真正带上的值；没跑 → 按配置 + 显存算。
 *  原则（用户 2026-10-03 拍板）：「按准确的来」——唯一真相是实际运行的东西，
 *  绝不向 Harness 声明一个服务器给不了的窗口。
 *  5.4.19：Strata 时 pid 判活失败（launch --no-tui 自退）→ 回落 lastLlmRun()，
 *  与 actualLlmParams 同口径。 */
export function effectiveCtx() {
  let ctx = Number(runningLlmRun()?.ctx)
  if (!Number.isInteger(ctx) || ctx <= 0) {
    const rec = lastLlmRun()
    const eng = String(rec?.engine ?? '').toLowerCase()
    if (eng === 'strata' || eng === 'basalt') ctx = Number(rec?.ctx)
  }
  if (Number.isInteger(ctx) && ctx > 0) return ctx
  return resolveCtx()
}

export function logPath(name) {
  return join(DIRS.logs, name)
}

/** 读日志尾部 N 行。 */
export function logTail(name, lines = 50) {
  try {
    const content = readFileSync(logPath(name), 'utf8')
    return content.split(/\r?\n/).slice(-lines).join('\n')
  } catch { return '' }
}

export function isWindows() {
  return process.platform === 'win32'
}

export const TASKKILL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')

/** 结束进程树：先 graceful kill，超时后 taskkill /T /F。 */
export async function killProcessTree(pid) {
  if (!pid) return
  try { process.kill(pid, 'SIGTERM') } catch { /* 已退出 */ }
  await new Promise(resolve => setTimeout(resolve, 3000))
  try {
    process.kill(pid, 0)
  } catch {
    return // 已退出
  }
  run(TASKKILL, ['/PID', String(pid), '/T', '/F'])
}

/** TCP 端口是否被占用（任意进程）。 */
export function tcpPortBusy(host, port) {
  return new Promise(resolvePort => {
    const socket = net.connect({ host, port, timeout: 600 })
    socket.once('connect', () => { socket.destroy(); resolvePort(true) })
    socket.once('timeout', () => { socket.destroy(); resolvePort(false) })
    socket.once('error', () => resolvePort(false))
  })
}

/** 下一个空闲端口（从 start 起顺延）。 */
export async function freePortAfter(host, start) {
  let port = start
  while (await tcpPortBusy(host, port)) port++
  return port
}

/** 延时。 */
export function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

/** 查询监听指定端口的进程 PID 列表（netstat -ano）。
 *  用于识别「pid 文件已失效但仍占着端口」的孤儿进程（如 agent 自启动的 dsh）。 */
export function portHolderPids(port) {
  const r = run('netstat', ['-ano', '-p', 'TCP'])
  if (!r.ok) return []
  const suffix = `:${port} `
  const pids = new Set()
  for (const line of r.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    // 格式: Proto LocalAddr ForeignAddr State PID
    if (parts.length < 5) continue
    if (parts[3] !== 'LISTENING') continue
    if (!parts[1].endsWith(suffix) && !parts[1].endsWith(`:${port}`)) continue
    if (/^\d+$/.test(parts[4]) && parts[4] !== '0') pids.add(Number(parts[4]))
  }
  return [...pids]
}

/** 等待端口释放；超时返回 false。每轮间隔 intervalMs。 */
export async function waitPortFree(port, timeoutMs = 20000, intervalMs = 400) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (portHolderPids(port).length === 0) return true
    await sleep(intervalMs)
  }
  return portHolderPids(port).length === 0
}

/** 列表目录下的 *-backup-* 目录名。 */
export function backupDirs(baseDir) {
  try {
    return readdirSync(baseDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && /-backup-/.test(e.name))
      .map(e => e.name)
      .sort()
  } catch { return [] }
}

/** 5.4.7：界面「恢复实际参数」用——返回**正在执行**的那套参数。
 *  口径与 effectiveCtx 一致：服务在跑就以 logs\llm-run.json（真实启动参数）为准，
 *  没跑才退回 config（此时"实际"=下次启动会用的值）。
 *  5.4.19：Strata 的 `launch --no-tui` 在服务就绪后自己退出 → runningLlmRun() 的 pid
 *  校验必然失败（llm-run.json 记的是那个已退出的 pid）。改由调用方传 `strataRunning`
 *  （main.mjs 用 llmStatus 的端口健康判据），为 true 时不判 pid、直接认 lastLlmRun()。 */
export function actualLlmParams(strataRunning = false) {
  const cfg = readConfig()
  const run = strataRunning ? lastLlmRun() : runningLlmRun()
  const confRaw = String(cfg.LLM_ENGINE ?? '').trim().toLowerCase()
  const confEngine = confRaw === 'strata' ? 'strata' : (confRaw === 'basalt' ? 'basalt' : 'llamacpp')
  const engine = run && (run.engine === 'strata' || run.engine === 'basalt') ? run.engine : (!run ? confEngine : 'llamacpp')
  const base = (p) => String(p ?? '').split(/[\\/]/).pop()
  // router 模式下 alias/modelPath 是 null（服务扫整个 models\ 目录）→ 退到配置里的当前模型
  const model = String(run?.alias ?? base(run?.modelPath) ?? '').trim() ||
    (engine === 'strata' ? String(cfg.STRATA_MODEL ?? '').trim()
      : engine === 'basalt' ? (basaltModelId()?.id ?? '')
        : base(cfg.LLM_MODEL))
  return {
    running: Boolean(run),
    engine,
    model: model || '',
    ctx: Number(run?.ctx) > 0 ? Number(run.ctx) : null,
    kvQuant: String(run?.kvQuant ?? cfg.LLM_KV_QUANT ?? '').trim(),
    cpuMoe: String(run?.cpuMoe ?? cfg.LLM_CPU_MOE ?? '').trim(),
    mtp: run && !run.router ? run.mtp !== false : String(cfg.LLM_MTP ?? '1').trim() !== '0',
    extraArgs: String(run?.extraArgs ?? cfg.LLM_EXTRA_ARGS ?? '').trim(),
  }
}
