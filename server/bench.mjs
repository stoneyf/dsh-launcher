/**
 * 5.1.0 模型参数测试（bench）——参考 Strata 的 bench/tune/presets 思路：
 * 固定提示词跑分、结果存 JSON 留证、推荐 = 有界搜索后按指标排序。
 *
 * 设计：
 *  - 引擎适配层：每个推理引擎一个对象（id/label/installed/supports/start/stop）。
 *    llama.cpp + Strata（5.1.8 加入）；ollama 预留下拉，装好后实现适配器即可接入。
 *  - 测试编排：停本地模型（等显存回落）→ 逐组起独立端口 llama-server →
 *    3 条固定提示词各跑 2 遍取第 2 遍（原生 /completion 的 timings）→
 *    同采显存/内存/页面文件 → 杀进程 → 全部测完恢复原服务。
 *  - 结果：logs\bench\<模型>-<时间戳>.json 留证；推荐写进 models\vram-estimate.json
 *    的实测字段（bench 字段），Auto 门禁与模型页 ctx 下拉直接参考，不再走公式。
 *
 * 指标口径（2026-12-05 实测教训）：
 *  - 内存用 Win32_PerfFormattedData_PerfOS_Memory（英文计数器路径在中文系统取不到值）；
 *  - load-mode 决定内存账本（mmap 把模型页算进工作集、none 落 standby），报告里标明；
 *  - 页面文件增量 > 4GB 标「硬盘压力大」；显存超 95% 不拦截、只标「不推荐」
 *    （5.1.7：原 92% 比 Auto 卸专家层的目标线 95% 更严，导致生产在用的 93.9% 配置被判「不推荐」）。
 *
 * 5.1.7 修（2026-12-06 实测发现）：
 *  - **load-mode 只写在标签里、从没传给 llama-server** → 「load-mode none」和「默认load」
 *    实际是同一组参数（简单模式实测 170 / 173 t/s、显存 29267 / 29220 MiB，几乎一模一样），
 *    既白跑一组，内存/页文件对比也失真。现在参数组装抽成 buildLlamaArgs() 并真传 `--load-mode`。
 *  - 详细模式的「MTP + 卸专家」原来只固定配 2 层，覆盖不到生产实际用的层数；
 *    现在把 autoMoeLayers() 算出的层数也纳入组合。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync, openSync, closeSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import {
  DIRS, readConfig, sleep, listGgufNames, probeModel, ctxForModel,
  killProcessTree, tcpPortBusy, isRouterMode, mtpFor, autoMoeLayers, portHolderPids,
} from './core.mjs'
import * as services from './services.mjs'
import * as gpu from './gpu.mjs'

export const benchEvents = new EventEmitter()

const BENCH_PORT = 8099          // 第一组的端口；后续每组 +1（避免跨组抢占同一端口）
/** 第 i 组用哪个端口（2026-12-08：实测同一端口复用会被上一组的 Strata runtime 拖住，
 *  出现「第 1 组成功、第 2 组失败」和「两组都失败」交替。每组独立端口最省心）。 */
const portFor = (i) => BENCH_PORT + (Number(i) || 0)
const VRAM_SOFT_LIMIT = 0.95     // 显存软上限：与 Auto 卸专家层的目标线一致，超了不拦截、只标「不推荐」
const PAGEFILE_WARN_GB = 4       // 页面文件增量超过此值标「硬盘压力大」
const BENCH_DIR = join(DIRS.logs, 'bench')

// ---------- 固定提示词（每次测试可比；短/中/长文） ----------
const PROMPTS = [
  { id: 'short', text: '用一句话解释什么是量子纠缠。', maxTokens: 120 },
  { id: 'medium', text: '写一段 200 字左右的介绍，说明启动器如何管理本地大模型与推理引擎。', maxTokens: 400 },
  { id: 'long', text: '请阅读以下材料并总结要点：' + '人工智能在近年来取得了显著进展，涵盖了自然语言处理、计算机视觉、语音识别等多个方向。'.repeat(220), maxTokens: 200 },
]

// ---------- 系统指标采集 ----------
function sysMem() {
  // 中文系统上 Get-Counter 英文路径会静默返回空 → 用 CIM（属性名与语言无关）
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory | ForEach-Object { \"$($_.AvailableMBytes),$($_.CommittedBytes)\" }"],
    { encoding: 'utf8', timeout: 8000, windowsHide: true })
  const m = (r.stdout ?? '').trim().split(',')
  return {
    availableMiB: Number(m[0]) || null,
    // CommittedBytes 是字节，转 MiB
    committedMiB: Number(m[1]) ? Math.round(Number(m[1]) / 1048576) : null,
  }
}
function procMemMiB(pid) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    `try { (Get-Process -Id ${pid}).WorkingSet64 / 1MB } catch { 0 }`],
    { encoding: 'utf8', timeout: 8000, windowsHide: true })
  return Number((r.stdout ?? '').trim()) || 0
}
async function vramMiB() {
  const g = await gpu.gpuInfo(true)
  return g?.available ? g.usedMiB : null
}

// ---------- 引擎适配层 ----------
// 每个引擎实现：{ id, label, installed(), supports(modelName, modelFilePath?) -> {ok, reason},
//                 start(modelName, params) -> {pid, loadMs}, stop(pid) }
// 5.1.8：start 统一收 modelName（llama.cpp 内部拼 models\ 路径；Strata 认 'strata:<id>' 与官方尺寸名）。
const engines = []

// ---------- Strata CLI 定位 ----------
/** Strata 安装根目录：默认 LocalAppData\Programs\Strata，STRATA_HOME 可覆盖（便于测试与换装位置）。 */
const STRATA_HOME = process.env.STRATA_HOME
  || join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE ?? '', 'AppData', 'Local'), 'Programs', 'Strata')
/** strata.cmd（CLI 入口）路径；不存在 = 未安装。 */
const STRATA_CMD = join(STRATA_HOME, 'control', 'bin', 'strata.cmd')
/** Strata 的模型数据目录（pack/MTP/图片文件都在这），默认 D:\Strata-data。 */
const STRATA_DATA = process.env.STRATA_DATA || 'D:\\Strata-data'

/** llama-server 启动参数（纯函数，便于自测）。
 *  5.1.7：`--load-mode` 真正下发——'none' = 不进 mmap（内存账本落 standby），'' = llama.cpp 默认 auto(mmap)。 */
export function buildLlamaArgs(modelPath, params, port) {
  const args = [
    '-m', modelPath,
    '--alias', 'bench',
    '--host', '127.0.0.1', '--port', String(Number(port) || BENCH_PORT),
    '--n-gpu-layers', String(readConfig().LLM_NGPU),
    '--parallel', '1',
    '--jinja',
    '--ctx-size', String(params.ctx),
  ]
  const lm = String(params.loadMode ?? '').trim().toLowerCase()
  if (lm === 'none') args.push('--load-mode', 'none')
  if (params.kvQuant) args.push('-ctk', params.kvQuant, '-ctv', params.kvQuant, '-fa', 'on')
  const moe = String(params.cpuMoe ?? '').trim()
  if (moe === 'all') args.push('-cmoe')
  else if (/^\d+$/.test(moe) && Number(moe) > 0) args.push('-ncmoe', moe)
  // 5.1.4：MTP 投机解码（用户要求「模型测试要考虑 MTP」）——按组合的 mtp 标记决定挂不挂。
  if (params.mtp === true) {
    const draft = mtpFor(modelPath)
    if (draft) args.push('--spec-type', 'draft-mtp', '--spec-draft-model', draft)
  }
  for (const a of String(params.extraArgs ?? '').split(/\s+/).filter(Boolean)) args.push(a)
  return args
}

engines.push({
  id: 'llamacpp',
  label: 'llama.cpp',
  installed() { return existsSync(join(DIRS.llm, 'llama-server.exe')) },
  // llama.cpp 支持判据（2026-12-05 实测）：GGUF 格式即可；abliterated 也能跑
  // （Strata 不认，但 llama.cpp 认）。分片模型支持。
  supports(modelName) {
    if (!/\.gguf$/i.test(modelName)) return { ok: false, reason: '非 GGUF 格式' }
    return { ok: true }
  },
  async start(modelName, params, port) {
    const P = Number(port) || BENCH_PORT
    const exe = join(DIRS.llm, 'llama-server.exe')
    // 5.1.8：两个引擎的 start 统一收 modelName（runCombo 不再分叉传参）。
    // llama.cpp 要文件路径 → 在这里拼；`strata:` 前缀的模型不会走到这（supports 已判掉）。
    const modelPath = join(DIRS.models, String(modelName))
    const args = buildLlamaArgs(modelPath, params, P)
    const t0 = Date.now()
    const proc = spawn(exe, args, { cwd: DIRS.llm, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    const pid = proc.pid
    // 等就绪（最长 120s：大模型加载 + KV 分配）
    const deadline = Date.now() + 120000
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw new Error(`llama-server 提前退出（exit ${proc.exitCode}）`)
      try {
        const r = await fetch(`http://127.0.0.1:${P}/health`, { signal: AbortSignal.timeout(2000) })
        if (r.ok) return { pid, loadMs: Date.now() - t0 }
      } catch { /* 还没起来 */ }
      await sleep(1000)
    }
    await killProcessTree(pid).catch(() => {})
    throw new Error('llama-server 启动超时（120s）')
  },
  async stop(pid) { await killProcessTree(pid).catch(() => {}) },
})

// ---------- Strata 适配器（5.1.8） ----------
/** Strata 支持判据（2026-12-08 实测 0.2.28）：**只认官方发布包**——fingerprint 表按
 *  「分片文件名 + 张量数 + 字节数 + 专家量化」精确匹配；自定义 GGUF（如本机的
 *  Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf）会被拒（"not a model size Strata knows"）。
 *  所以 supports() 认的是 Strata 的**模型尺寸名**（文件名去掉 .gguf），启动走
 *  `--model <尺寸> --family <家族>`，**不走 --model-path**。
 *  尺寸名规则：Ultra / Compact / Balanced（.strata 档）、UD-Q+ / UD-IQ+（Unsloth GGUF）、
 *  IQ2_XS / IQ3_S / Q2_0（Qwen3.8-Flash-Next 系）、Gyro-S/M、NVFP4+、SQ-数字、
 *  GSQ-RCO-IQ3_S。家族由尺寸名反查（见 strataFamily）。 */
// ⚠️ UD-Q4_K_XL / UD-IQ4_XS 这类尺寸名**自带下划线**，所以不能先按 [-_\s] 切再匹配
//    （切出来是 UD / Q4 / K / XL，没一段对得上）。strataSizeFromFile 因此先整体匹配。
const STRATA_SIZE_RE = /^(Ultra|Compact|Balanced|UD-Q\d[A-Z0-9_]*|UD-IQ\d[A-Z0-9_]*|Q8_0|IQ\d_[A-Z]+|Q\d_0|Gyro-[SM]|NVFP4(-NVIDIA|-QAD)?|SQ-\d+|GSQ-RCO-IQ\d_S)$/i
/** 同上但**不锚定**（g 全局）：给 strataSizeFromFile 在带前后缀的文件名里搜尺寸用。 */
const STRATA_SIZE_SCAN = [
  /UD-(?:Q|IQ)\d[A-Z0-9_]*/gi,
  /GSQ-RCO-IQ\d_S/gi,
  /Gyro-[SM]/gi,
  /NVFP4(?:-NVIDIA|-QAD)?/gi,
  /IQ\d_[A-Z]+/g,
  /Q\d_0/g,
  /SQ-\d+/g,
  /Ultra|Compact|Balanced/g,
]

/** 尺寸名 → --family（custom_models.FAMILY_TAGS 的键）。查不到 = null。 */
export function strataFamily(size) {
  const s = String(size ?? '').trim()
  if (!s) return null
  if (/^(Ultra|Compact|Balanced)$/i.test(s)) return 'qwen4-35b-a3b'
  if (/^UD-/i.test(s)) return 'unsloth'
  if (/^Q8_0$/i.test(s)) return 'unsloth'
  if (/^(IQ\d|Q\d_0)/i.test(s)) return 'qwen'
  if (/^Gyro-[SM]$/i.test(s)) return 'gyro'
  if (/^NVFP4/i.test(s)) return 'nvfp4'
  if (/^SQ-\d+$/i.test(s)) return 'hy4-flash'
  if (/^GSQ-RCO-/i.test(s)) return 'qwen'
  return null
}

/** **模型 id → {family, size}**（2026-12-08 实测补）。
 *
 *  `strata models list` 给的是 **id**，形如 `qwen4-35b-a3b-compact` / `qwen3.8-flash-next-iq3_xxs`
 *  —— id 里**带着家族前缀**，而 launch 要的是 `--model <尺寸> --family <家族>` 两个独立参数。
 *  直接把 id 当尺寸喂给 strataFamily() 会全部判「尺寸不认识」（本窗口踩过：
 *  strata:qwen4-35b-a3b-compact → ok=false）。
 *
 *  规则：id = `<家族slug>-<尺寸slug>`，家族 slug 是 FAMILY_TAGS 键里最长匹配的那一个
 *  （qwen4-35b-a3b / hy4-flash / inkling-2-mini / ling-3.2-air / qwen36 / coder / swift …），
 *  剩下的尾段就是尺寸。返回 null = 拆不出来。
 *  @returns {{family:string, size:string}|null} */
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

/** 从 GGUF 文件名里取 Strata 的**尺寸名**（纯函数）。
 *  先试「整个文件名当尺寸」（`UD-Q4_K_XL.gguf` → `UD-Q4_K_XL`），
 *  再试逐段切分（`My-UD-IQ4_XS-v2.gguf` → `UD-IQ4_XS`）。
 *  切分能救带前后缀的自定义包，但**不能**用它处理 `UD-Q4_K_XL` 本身——
 *  按 -/_ 切会得到 UD / Q4 / K / XL，没一段匹配得上（本窗口踩过）。
 *  @returns {string|null} */
export function strataSizeFromFile(fileName) {
  const base = String(fileName ?? '').split(/[\\/]/).pop().replace(/\.gguf$/i, '')
  if (!base) return null
  if (STRATA_SIZE_RE.test(base)) return base
  // 整体不是尺寸名 → 在串里**搜**最长的尺寸（`My-UD-IQ4_XS-v2` → `UD-IQ4_XS`）。
  // 不能只按 [-_\s] 切：UD-IQ4_XS 自己就含下划线和连字符，切完是 UD / IQ4_XS，前缀丢了。
  let best = null
  for (const re of STRATA_SIZE_SCAN) {
    const m = base.match(re)
    if (m && (!best || m[0].length > best.length)) best = m[0]
  }
  return best
}

/** 清掉所有 Strata 的 python 进程（runtime + serve.server）。
 *  【5.1.8 修·2026-12-08 实测】只杀端口持有者不够：`strata launch` 的 runtime 进程会
 *  在下一组启动时"接管"旧会话，导致新实例以为已就绪、随后又整体退出——第二组就是这样丢的。
 *  这里连 runtime 一起清，再等端口空出来。 */
function killStrataProcesses() {
  try {
    spawnSync('powershell.exe', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object { $_.CommandLine -match 'Strata' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
      { encoding: 'utf8', timeout: 30000, windowsHide: true })
  } catch { /* 清不掉就走端口兜底 */ }
}

/** Strata 启动参数（纯函数，便于自测）。
 *  与 llama.cpp 的差异：没有 load-mode / cpuMoe（专家排布是 Strata 自己的事），
 *  KV 用 --kv int8|q4_0|k8v4|fp16，MTP 用 --mtp on|off/auto。
 *  @param {string} size 尺寸名（Compact / UD-Q4_K_XL / IQ3_XXS …）
 *  @param {string} [family] 家族；不传则由 strataFamily(size) 反查 */
export function buildStrataArgs(size, params, family, port) {
  const args = ['launch', '--model', size, '--family', family ?? strataFamily(size) ?? 'qwen']
  // 【5.1.8 修·2026-12-08 实测】**必须带 --data-dir**：Strata 的模型文件可能不在它默认的
  // C 盘目录（本机在 D:\Strata-data）。漏了这行，它会去默认目录找、找不到就重新下载 23GB，
  // 于是 bench 的 180s 启动超时必然失败（实测三组全超时、还留下 3 个卡住的进程）。
  args.push('--data-dir', STRATA_DATA)
  args.push('--context', String(params.ctx))
  // KV 压缩：Strata 默认 int8；q8_0 就是 int8（不传）；f16 必须显式传 fp16，
  // 否则测出来和 int8 一模一样（2026-12-08 实测两组都是 210 t/s / 20258MiB，白跑一组）。
  const kv = String(params.kvQuant ?? '').trim().toLowerCase()
  if (kv === 'f16') args.push('--kv', 'fp16')
  else if (kv === 'q4_0') args.push('--kv', 'q4_0')
  // MTP 投机解码：on / off / auto（auto = 引擎自己决定要不要草稿层）
  if (params.mtp === true) args.push('--mtp', 'on')
  else if (params.mtp === false) args.push('--mtp', 'off')
  args.push('--port', String(Number(port) || BENCH_PORT))
  // 【5.1.8 修·2026-12-08 实测】Strata 同一个 preset **只允许一个实例**（换端口也拒绝）：
  // 「A model is already running: compact-128k is serving on port 8099 … Add --restart」。
  // 不加 --restart，上一组没停干净就直接把下一组挡掉——这就是反复「2 组只成 1 组」的根因。
  args.push('--restart')
  // 【5.1.8 修·2026-12-08 实测】固定 --ple q4：PLE 表按「内存够不够」自动选 Q4(11.5G)/Q8(21.7G)，
  // 本地模型一停内存变宽裕就会选 Q8 → 每次测速先下 21.7GB，启动必然超时。测速要的是同一份权重。
  args.push('--ple', String(params.ple ?? 'q4'))
  args.push('--no-tui', '--yes', '--vision', 'off')
  for (const a of String(params.extraArgs ?? '').split(/\s+/).filter(Boolean)) args.push(a)
  return args
}

engines.push({
  id: 'strata',
  label: 'Strata',
  installed() { return existsSync(STRATA_CMD) },
  // 两种来源：① `strata:<id>`（Strata 自己数据目录里已装的模型，走 --model <id>）；
  // ② models\ 下的 GGUF（文件名得正好是官方尺寸名，如 UD-Q4_K_XL.gguf）。
  supports(modelName, modelFilePath) {
    if (String(modelName).startsWith('strata:')) {
      const id = String(modelName).slice('strata:'.length)
      // id 带家族前缀（qwen4-35b-a3b-compact）→ 拆成家族 + 尺寸两段
      return strataSplitId(id) ? { ok: true } : { ok: false, reason: `认不出 Strata 模型 id：${id}` }
    }
    if (!/\.gguf$/i.test(modelName)) return { ok: false, reason: '非 GGUF 格式' }
    const base = modelName.replace(/\.gguf$/i, '')
    if (/abliterated/i.test(base)) return { ok: false, reason: 'abliterated 版 Strata 不认' }
    const seg = strataSizeFromFile(modelName)
    if (!seg) return { ok: false, reason: `非 Strata 官方尺寸（要 Ultra / Compact / Balanced / UD-Q4_K_XL / UD-IQ4_XS / IQ3_XXS / Q2_0 / Gyro-S / NVFP4 / SQ-64 这类官方包名）` }
    if (!strataFamily(seg)) return { ok: false, reason: `尺寸 ${seg} 不在已知家族` }
    return { ok: true }
  },
  async start(modelName, params, port) {
    const P = Number(port) || BENCH_PORT
    // modelName 是 'strata:<id>' 或 '<尺寸>.gguf'（supportMatrix 传的就是它）
    let size, family
    if (String(modelName).startsWith('strata:')) {
      const id = String(modelName).slice('strata:'.length)
      const split = strataSplitId(id)
      if (!split) throw new Error(`认不出 Strata 模型 id：${modelName}`)
      size = split.size
      family = split.family
    } else {
      size = strataSizeFromFile(modelName)
      if (!size) throw new Error(`认不出 Strata 的模型尺寸名：${modelName}`)
    }
    const args = buildStrataArgs(size, params, family, P)
    const t0 = Date.now()
    // 只清理**本组端口**的占用者（不再全局杀 Strata 进程：会波及用户自己跑的实例）
    for (const holder of portHolderPids(P)) await killProcessTree(holder).catch(() => {})
    const freeBy = Date.now() + 30000
    while (Date.now() < freeBy && await tcpPortBusy('127.0.0.1', P)) await sleep(1000)
    // strata.cmd 是批处理壳 → spawn 必须走 shell，否则 ENOENT。
    // stdout/stderr 落 logs\bench-strata.log：超时时能直接从日志看出是下载、加载还是报错
    // （2026-12-08 第一次端到端跑，三组全超时但完全看不到原因）。
    mkdirSync(BENCH_DIR, { recursive: true })
    const logPath = join(DIRS.logs, 'bench-strata.log')
    const logFd = openSync(logPath, 'a')
    writeSync(logFd, `\n===== ${new Date().toISOString()} ${args.join(' ')}\n`)
    const proc = spawn(STRATA_CMD, args, { cwd: STRATA_HOME, stdio: ['ignore', logFd, logFd], windowsHide: true, shell: true })
    const pid = proc.pid
    // 等就绪（最长 240s：Strata 要准备 pack/MTP，比 llama-server 慢；但**不该**再下载——
    // 如果日志里出现 Downloading，就是 --data-dir 指错了）
    const deadline = Date.now() + 240000
    while (Date.now() < deadline) {
      // 【5.1.8 修·2026-12-08 实测】`strata launch --no-tui` 在服务起来后**自己 exit(0)**、
      // 服务转身留在后台跑（帮助原文：prints the address and returns）。exit 0 不是失败，
      // 继续等 /v1/models 就绪即可；只有非 0 退出才是真失败。
      if (proc.exitCode !== null && proc.exitCode !== 0) {
        closeSync(logFd)
        throw new Error(`strata 提前退出（exit ${proc.exitCode}），详见 logs\\bench-strata.log`)
      }
      try {
        const r = await fetch(`http://127.0.0.1:${P}/v1/models`, { signal: AbortSignal.timeout(2000) })
        if (r.ok) { closeSync(logFd); return { pid, loadMs: Date.now() - t0 } }
      } catch { /* 还没起来 */ }
      await sleep(1500)
    }
    closeSync(logFd)
    await killProcessTree(pid).catch(() => {})
    // 杀树不够：strata 的 python 会脱离 cmd 继续跑（实测留下 3 个卡住进程）
    for (const holder of portHolderPids(P)) await killProcessTree(holder).catch(() => {})
    throw new Error('strata 启动超时（240s），详见 logs\\bench-strata.log')
  },
  // Strata 是 python 套 python（strata_control.runtime → serve.server），杀 cmd 的进程树
  // 未必停得掉里层；`strata launch --stop` 是它自己的停止入口（实测 5s 停干净、端口释放）。
  // 5.1.8：只对本组端口收尾，不动用户自己跑的 Strata 实例。
  async stop(pid, port) {
    const P = Number(port) || BENCH_PORT
    try {
      spawnSync(STRATA_CMD, ['launch', '--stop'], { cwd: STRATA_HOME, encoding: 'utf8', timeout: 60000, windowsHide: true, shell: true })
    } catch { /* 落回杀进程树 */ }
    await killProcessTree(pid).catch(() => {})
    for (const holder of portHolderPids(P)) await killProcessTree(holder).catch(() => {})
    const freeBy = Date.now() + 30000
    while (Date.now() < freeBy && await tcpPortBusy('127.0.0.1', P)) await sleep(1000)
  },
})

export function engineList() {
  return engines.map(e => ({ id: e.id, label: e.label, installed: e.installed() }))
}
function engineById(id) { return engines.find(e => e.id === id) ?? null }

/** Strata 已装模型清单（`strata models list` 的输出）：[{id, state}]。
 *  为什么需要：Strata 的模型在**它自己的数据目录**（默认 AppData\Local\Strata\Strata-data，
 *  或 --data-dir 指的盘），不在启动器的 models\ 里 —— GUI 的模型下拉只扫 models\*.gguf，
 *  不并进来就会出现「选 Strata 引擎 → 无模型可选」。实测 2026-12-08：
 *  qwen4-35b-a3b-compact present。 */
export function strataModels() {
  if (!existsSync(STRATA_CMD)) return []
  try {
    // strata.cmd 是批处理壳 → spawn/spawnSync 都要 shell:true，否则 ENOENT
    const r = spawnSync(STRATA_CMD, ['models', 'list'], { cwd: STRATA_HOME, encoding: 'utf8', timeout: 30000, windowsHide: true, shell: true })
    const out = String(r.stdout ?? '')
    const out2 = out + String(r.stderr ?? '')
    const rows = []
    for (const line of out2.split(/\r?\n/)) {
      // 格式：`qwen4-35b-a3b-compact  present  qwen4-35b-a3b-compact`
      const m = line.match(/^(\S+)\s+(present|missing|partial)\b/i)
      if (m) rows.push({ id: m[1], state: m[2].toLowerCase() })
    }
    return rows
  } catch { return [] }
}

// 模型 × 引擎支持表（给 GUI 下拉分组用）；5.1.4 起带 mtp 标记（有匹配草稿头才能开加速）
export function supportMatrix() {
  const names = listGgufNames()
  const per = (name, path) => {
    const o = {}
    for (const e of engines) {
      o[e.id] = e.installed() ? e.supports(name, path) : { ok: false, reason: '引擎未安装' }
    }
    return o
  }
  const rows = names.map(name => ({ name, per: per(name, join(DIRS.models, name)), mtp: mtpFor(join(DIRS.models, name)) !== null }))
  // 5.1.8：Strata 引擎只认它自己数据目录里的模型 → 把已装的并进来（名字带 strata: 前缀区分来源）。
  for (const m of strataModels()) {
    if (m.state !== 'present') continue
    const name = `strata:${m.id}`
    if (rows.some(r => r.name === name)) continue
    rows.push({ name, per: per(name, null), mtp: false })
  }
  return rows
}

// ---------- 测试编排 ----------
let running = null   // { model, engine, mode, combos, done, total, startedAt, stopRequested }

export function benchState() {
  if (!running) return { running: false }
  return {
    running: true,
    model: running.model,
    engine: running.engine,
    mode: running.mode,
    done: running.done,
    total: running.combos.length,
    current: running.current ?? null,
    startedAt: running.startedAt,
    elapsedMs: Date.now() - running.startedAt,
  }
}

export function requestStop() {
  if (running) running.stopRequested = true
}

function emit(type, data) { benchEvents.emit('event', { type, ...data, ts: Date.now() }) }

/** 组合生成：简单/详细/专家三种模式。
 *  5.1.4：加入 MTP（投机解码）维度——模型有匹配草稿头时，额外测一组「挂草稿头」
 *  与不挂的对比，让用户直接看到加速效果；没草稿头就自动跳过。
 *  5.1.8：Strata 的维度完全不同（没有 load-mode、没有 cpuMoe，KV 只有 int8/fp16/q4_0），
 *  按 llama.cpp 那套生成会得到两组**参数完全相同**的组合（实测 q8_0 与 f16 都没传 --kv，
 *  都是 210 t/s / 20258MiB，白跑一组）。所以 Strata 单独生成：int8 / fp16 / MTP 开。 */
function buildCombos(mode, expert, modelName, engineId) {
  const isStrata = engineId === 'strata'
  const isMoE = /A\d+B|moe/i.test(modelName) || /35B-A3B|30B-A3B/i.test(modelName)
  const ctx = Number(expert?.ctx) > 0
    ? Number(expert.ctx)
    : (isStrata ? 131072 : ctxForModel(join(DIRS.models, modelName)))   // Strata 不走 llama 的 ctx 公式
  const base = { ctx }
  const hasMtp = mtpFor(join(DIRS.models, modelName)) !== null
  if (isStrata) {
    // strata: true → comboLabel 不再打印无意义的 load-mode / 卸专家（Strata 没有这些旋钮）
    const combos = [
      { ...base, strata: true, loadMode: '', kvQuant: 'q8_0', cpuMoe: '', extraArgs: '', mtp: false },   // int8（默认）
      { ...base, strata: true, loadMode: '', kvQuant: 'f16', cpuMoe: '', extraArgs: '', mtp: false },    // fp16
      { ...base, strata: true, loadMode: '', kvQuant: 'q8_0', cpuMoe: '', extraArgs: '', mtp: true },    // MTP 开
    ]
    if (mode === 'simple') return combos.slice(0, 2)
    return combos
  }
  if (mode === 'expert') {
    const loadModes = expert.loadModes ?? ['none']
    const kvs = expert.kvQuants ?? ['q8_0']
    const moes = expert.cpuMoes ?? ['']
    // 5.1.4：MTP 也做成勾选项（on/off），组数 = 上面三维 × MTP 维
    const mtps = Array.isArray(expert.mtps) ? expert.mtps.filter(v => typeof v === 'boolean') : [false]
    const extra = expert.extraArgs ?? ''
    const out = []
    for (const lm of loadModes) for (const kv of kvs) for (const cm of moes) for (const mt of (hasMtp && mtps.length ? mtps : [false])) {
      out.push({ ...base, loadMode: lm, kvQuant: kv === 'f16' ? '' : kv, cpuMoe: cm, extraArgs: extra, mtp: mt === true })
    }
    return out
  }
  // 简单：load-mode × KV（2×2 去掉重复 = 3 组）
  const combos = [
    { ...base, loadMode: 'none', kvQuant: 'q8_0', cpuMoe: '', extraArgs: '', mtp: false },
    { ...base, loadMode: 'none', kvQuant: '', cpuMoe: '', extraArgs: '', mtp: false },          // f16
    { ...base, loadMode: '', kvQuant: 'q8_0', cpuMoe: '', extraArgs: '', mtp: false },           // 默认 load
  ]
  // 5.1.4：有草稿头就加一组「开 MTP」对比（其余参数取最常见的 none + q8_0）
  if (hasMtp) combos.push({ ...base, loadMode: 'none', kvQuant: 'q8_0', cpuMoe: '', extraArgs: '', mtp: true })
  if (mode === 'full' && isMoE) {
    // 卸专家层：固定 2/4/6，再加当前「自动」档会算出来的层数（生产实际就在用它，
    // 不测它就没法验证生产配置）。5.1.7 起包含。
    const layerVals = [2, 4, 6]
    let autoLayers = 0
    try { autoLayers = autoMoeLayers(join(DIRS.models, modelName)) } catch { /* 探针失败就不加 */ }
    if (autoLayers > 0 && !layerVals.includes(autoLayers)) layerVals.push(autoLayers)
    layerVals.sort((a, b) => a - b)
    for (const n of layerVals) combos.push({ ...base, loadMode: 'none', kvQuant: 'q8_0', cpuMoe: String(n), extraArgs: '', mtp: false })
    // 详细模式再补「MTP + 卸层」：显存吃紧时也要能享受加速（5.1.7：跟上面同一批层数，含自动档）
    if (hasMtp) {
      for (const n of (autoLayers > 0 ? [autoLayers] : [2])) {
        if (!combos.some(c => c.cpuMoe === String(n) && c.mtp === true)) {
          combos.push({ ...base, loadMode: 'none', kvQuant: 'q8_0', cpuMoe: String(n), extraArgs: '', mtp: true })
        }
      }
    }
  }
  return combos
}

function comboLabel(c) {
  // Strata 没有 load-mode / 卸专家这些旋钮 → 只报它真正会变的：ctx、KV、MTP
  if (c.strata === true) {
    const parts = [`ctx ${Math.round(c.ctx / 1024)}K`, c.kvQuant === 'f16' ? 'KV fp16' : 'KV int8']
    if (c.mtp === true) parts.push('MTP 开')
    if (c.extraArgs) parts.push(c.extraArgs)
    return parts.join(' · ')
  }
  const parts = [`ctx ${Math.round(c.ctx / 1024)}K`, c.kvQuant || 'f16']
  parts.push(c.cpuMoe ? `ncmoe ${c.cpuMoe}` : '不卸专家')
  parts.push(c.loadMode === 'none' ? 'load-mode none' : 'load-mode auto(mmap)')
  if (c.mtp === true) parts.push('MTP 开')
  if (c.extraArgs) parts.push(c.extraArgs)
  return parts.join(' · ')
}

/** 跑一条提示词（原生 /completion，timings 直接给 t/s）。跑 2 遍取第 2 遍。
 *  engineId='strata' 时走 /v1/chat/completions（Strata 的 /completion 只有 hy4-flash 有，
 *  Qwen 系要 OpenAI 协议；timings 字段两家用同一套 llama.cpp 命名）。 */
async function runPrompt(combo, prompt, engineId, port) {
  const P = Number(port) || BENCH_PORT
  const strata = engineId === 'strata'
  let last = null
  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now()
    const body = strata
      ? JSON.stringify({ messages: [{ role: 'user', content: prompt.text }], max_tokens: prompt.maxTokens, temperature: 0 })
      : JSON.stringify({ prompt: prompt.text, n_predict: prompt.maxTokens, cache_prompt: false, temperature: 0 })
    const r = await fetch(`http://127.0.0.1:${P}${strata ? '/v1/chat/completions' : '/completion'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(600000),
    })
    if (!r.ok) throw new Error(`${strata ? '/v1/chat/completions' : '/completion'} HTTP ${r.status}`)
    const j = await r.json()
    last = {
      id: prompt.id,
      attempt: attempt + 1,
      ms: Date.now() - t0,
      promptTokens: j.timings?.prompt_n ?? null,
      predictedTokens: j.timings?.predicted_n ?? null,
      promptPerTokenMs: j.timings?.prompt_ms ? j.timings.prompt_ms / (j.timings.prompt_n || 1) : null,
      predictedPerTokenMs: j.timings?.predicted_ms ? j.timings.predicted_ms / (j.timings.predicted_n || 1) : null,
    }
  }
  const t = last
  return {
    ...t,
    promptTps: t.promptPerTokenMs ? Math.round(1000 / t.promptPerTokenMs) : null,
    decodeTps: t.predictedPerTokenMs ? Math.round(1000 / t.predictedPerTokenMs) : null,
  }
}

/** 单组参数完整测试：起服务 → 3 提示词 → 采指标 → 杀。 */
async function runCombo(engine, modelName, combo, baseMem, baseVram, basePage, port) {
  const started = { pid: null }
  // 5.1.8：两个引擎的 start() 统一收 modelName（llama.cpp 内部自己拼 models\ 路径）。
  // port：每组一个独立端口，避免上一组的 Strata 实例拖住下一组。
  const srv = await engine.start(modelName, combo, port)
  started.pid = srv.pid
  const prompts = []
  let peakVram = null
  let peakProcMem = 0
  try {
    for (const p of PROMPTS) {
      // 每条提示词期间采一次显存峰值（采样间隔 500ms 由 llama-server 自身负载决定，这里取前后包夹）
      const v0 = await vramMiB()
      const res = await runPrompt(combo, p, engine.id, port)
      const v1 = await vramMiB()
      peakVram = Math.max(peakVram ?? 0, v0 ?? 0, v1 ?? 0)
      prompts.push(res)
      emit('progress', { model: modelName, combo: comboLabel(combo), prompt: p.id, decodeTps: res.decodeTps })
    }
  } finally {
    peakProcMem = procMemMiB(started.pid)
    await engine.stop(started.pid, port)
  }
  const mem = sysMem()
  const decodeTps = prompts.map(p => p.decodeTps).filter(Boolean)
  const promptTps = prompts.map(p => p.promptTps).filter(Boolean)
  const vramTotal = (await gpu.gpuInfo(true))?.totalMiB ?? null
  const pageGrowthGB = basePage && mem.committedMiB ? Math.max(0, (mem.committedMiB - basePage) / 1024) : null
  const vramPct = peakVram && vramTotal ? peakVram / vramTotal : null
  const flags = []
  if (vramPct !== null && vramPct > VRAM_SOFT_LIMIT) flags.push('vram-over')
  if (pageGrowthGB !== null && pageGrowthGB > PAGEFILE_WARN_GB) flags.push('pagefile-heavy')
  if (mem.availableMiB !== null && mem.availableMiB < 4096) flags.push('mem-tight')
  return {
    params: combo,
    label: comboLabel(combo),
    loadMs: srv.loadMs,
    prompts,
    decodeTpsAvg: decodeTps.length ? Math.round(decodeTps.reduce((a, b) => a + b, 0) / decodeTps.length) : null,
    promptTpsAvg: promptTps.length ? Math.round(promptTps.reduce((a, b) => a + b, 0) / promptTps.length) : null,
    vramPeakMiB: peakVram,
    vramPct,
    procMemMiB: peakProcMem || null,
    memAvailableMiB: mem.availableMiB,
    pagefileGrowthGB: pageGrowthGB !== null ? Number(pageGrowthGB.toFixed(2)) : null,
    flags,
    finishedAt: new Date().toISOString(),
  }
}

/** 推荐：92% 显存线内解码最快；全超标取最接近的并注明。 */
function recommend(results) {
  if (!results.length) return null
  const okList = results.filter(r => !r.flags.includes('vram-over'))
  const pool = okList.length ? okList : results
  const best = [...pool].sort((a, b) => (b.decodeTpsAvg ?? 0) - (a.decodeTpsAvg ?? 0))[0]
  return {
    label: best.label,
    params: best.params,
    decodeTpsAvg: best.decodeTpsAvg,
    vramOverLimit: !okList.length,
  }
}

/**
 * 启动一次测试。
 * @param {{model:string, engine?:string, mode?:'simple'|'full'|'expert', expert?:object}} opts
 */
export async function startBench(opts) {
  if (running) throw new Error('已有测试在进行中')
  const modelName = String(opts.model ?? '')
  // 5.1.8：`strata:<id>` 是 Strata 自己数据目录里的模型，没有 models\ 下的文件路径
  const isStrataRef = modelName.startsWith('strata:')
  const modelPath = isStrataRef ? null : join(DIRS.models, modelName)
  if (modelPath && !existsSync(modelPath)) throw new Error(`模型文件不存在：${modelName}`)
  const engine = engineById(opts.engine ?? 'llamacpp')
  if (!engine) throw new Error('未知推理引擎')
  if (!engine.installed()) throw new Error(`${engine.label} 未安装`)
  const sup = engine.supports(modelName, modelPath)
  if (!sup.ok) throw new Error(`${engine.label} 不支持该模型：${sup.reason}`)
  const mode = ['simple', 'full', 'expert'].includes(opts.mode) ? opts.mode : 'simple'
  const combos = buildCombos(mode, opts.expert ?? {}, modelName, engine.id)
  if (!combos.length) throw new Error('没有要测的参数组合')

  mkdirSync(BENCH_DIR, { recursive: true })
  const startedAt = Date.now()
  running = { model: modelName, engine: engine.id, mode, combos, done: 0, total: combos.length, startedAt, stopRequested: false }
  emit('started', { model: modelName, engine: engine.id, mode, total: combos.length })

  // 异步执行（API 立即返回，进度走 SSE）
  void (async () => {
    let llmWasRunning = false
    try {
      // ① 前置清理：停本地模型、等显存回落
      llmWasRunning = (await services.llmStatus())?.running === true
      if (llmWasRunning) {
        emit('phase', { phase: 'stopping-llm' })
        await services.stopLlm()
      }
      // 等显存回落 < 1GB（最多 60s）
      const deadline = Date.now() + 60000
      while (Date.now() < deadline) {
        const v = await vramMiB()
        if (v === null || v < 1024) break
        await sleep(2000)
      }
      // ② 基线
      const baseMem = sysMem()
      const baseVram = await vramMiB()
      const basePage = baseMem.committedMiB
      emit('phase', { phase: 'testing', baseline: { ...baseMem, vramMiB: baseVram } })

      // ③ 逐组测试（每组独立端口：8099、8100 …）
      const results = []
      for (let ci = 0; ci < combos.length; ci++) {
        const combo = combos[ci]
        const port = portFor(ci)
        if (running?.stopRequested) { emit('stopped', { reason: 'user' }); break }
        running.current = comboLabel(combo)
        emit('combo', { combo: comboLabel(combo), index: running.done + 1, total: combos.length })
        try {
          const r = await runCombo(engine, modelName, combo, baseMem, baseVram, basePage, port)
          results.push(r)
          emit('result', { combo: r.label, decodeTps: r.decodeTpsAvg, vramPeakMiB: r.vramPeakMiB })
        } catch (error) {
          emit('combo-error', { combo: comboLabel(combo), error: error.message })
        }
        if (running) running.done += 1
      }

      // ④ 落盘 + 推荐
      const rec = recommend(results)
      const outFile = join(BENCH_DIR, `${modelName.replace(/[\\/:*?"<>|]/g, '_')}-${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}.json`)
      writeFileSync(outFile, JSON.stringify({
        model: modelName, engine: engine.id, mode,
        startedAt: new Date(startedAt).toISOString(),
        baseline: baseMem, results, recommend: rec,
        aborted: running?.stopRequested === true,
      }, null, 2) + '\n', { encoding: 'utf8' })
      emit('done', { file: outFile, results: results.length, recommend: rec })

      // ⑤ 实测结果回写 vram-estimate.json 的 bench 字段（Auto 门禁/模型页参考）
      try { writeBenchToEstimate(modelName, rec, results) } catch { /* 不影响主流程 */ }
    } catch (error) {
      emit('error', { error: error.message })
    } finally {
      // ⑥ 恢复原服务
      if (llmWasRunning) {
        emit('phase', { phase: 'restoring-llm' })
        try { await services.startLlm() } catch (e) { emit('error', { error: `恢复本地模型失败：${e.message}` }) }
      }
      running = null
    }
  })()
  return benchState()
}

/** 把实测推荐写进 models\vram-estimate.json 的 bench 字段（不覆盖公式字段）。
 *  5.1.7：直接用 recommend() 的结果（原来另算一遍，两处口径容易漂）。 */
function writeBenchToEstimate(modelName, rec, results) {
  const file = join(DIRS.models, 'vram-estimate.json')
  let data = {}
  try { data = JSON.parse(readFileSync(file, 'utf8')) } catch { /* 没有就新建 */ }
  // 5.1.8：`strata:<id>` 前缀保留进 key（GUI 的「已测 t/s」按同名比对），只去 .gguf 后缀。
  const id = modelName.replace(/\.gguf$/i, '')
  const target = rec?.params
    ? results.find(r => r.params === rec.params) ?? null
    : null
  const best = target ?? results[0]
  if (!best) return
  data[id] = {
    ...(data[id] ?? {}),
    bench: {
      testedAt: new Date().toISOString(),
      ctx: best.params.ctx,
      kvQuant: best.params.kvQuant || 'f16',
      loadMode: String(best.params.loadMode ?? ''),
      cpuMoe: best.params.cpuMoe || '',
      extraArgs: best.params.extraArgs || '',
      mtp: best.params.mtp === true,
      decodeTps: best.decodeTpsAvg,
      vramPeakMiB: best.vramPeakMiB,
      source: 'bench',
    },
  }
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8' })
}

// ---------- 历史记录 / 预设 ----------
export function benchHistory(modelName) {
  if (!existsSync(BENCH_DIR)) return []
  const out = []
  for (const f of readdirSync(BENCH_DIR)) {
    if (!f.endsWith('.json')) continue
    if (modelName && !f.startsWith(modelName.replace(/[\\/:*?"<>|]/g, '_'))) continue
    try {
      const j = JSON.parse(readFileSync(join(BENCH_DIR, f), 'utf8'))
      out.push({
        file: f,
        model: j.model, engine: j.engine, mode: j.mode,
        startedAt: j.startedAt, aborted: j.aborted === true,
        combos: (j.results ?? []).map(r => ({
          label: r.label, decodeTpsAvg: r.decodeTpsAvg, promptTpsAvg: r.promptTpsAvg,
          vramPeakMiB: r.vramPeakMiB, vramPct: r.vramPct, procMemMiB: r.procMemMiB,
          pagefileGrowthGB: r.pagefileGrowthGB, flags: r.flags ?? [],
          params: r.params,
        })),
        recommend: j.recommend ?? null,
      })
    } catch { /* 损坏的跳过 */ }
  }
  return out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
}

/** 已测模型清单（给 GUI「已测模型」下拉）：[{model, runs, lastTestedAt, bestDecodeTps}] */
export function testedModels() {
  const hist = benchHistory(null)
  const byModel = new Map()
  for (const h of hist) {
    const e = byModel.get(h.model) ?? { model: h.model, runs: 0, lastTestedAt: null, bestDecodeTps: null }
    e.runs += 1
    if (!e.lastTestedAt || String(h.startedAt) > String(e.lastTestedAt)) e.lastTestedAt = h.startedAt
    for (const c of h.combos) if (c.decodeTpsAvg !== null && (e.bestDecodeTps === null || c.decodeTpsAvg > e.bestDecodeTps)) e.bestDecodeTps = c.decodeTpsAvg
    byModel.set(h.model, e)
  }
  return [...byModel.values()]
}

/** 预设：data\bench-presets.json，[{id, name, model, engine, mode, expert, createdAt}] */
const PRESET_FILE = join(DIRS.data, 'bench-presets.json')
export function listPresets() {
  try { return JSON.parse(readFileSync(PRESET_FILE, 'utf8')) } catch { return [] }
}
export function savePreset(p) {
  const list = listPresets()
  const item = { id: `bp-${Date.now()}`, createdAt: new Date().toISOString(), ...p }
  list.push(item)
  writeFileSync(PRESET_FILE, JSON.stringify(list, null, 2) + '\n', { encoding: 'utf8' })
  return item
}
export function deletePreset(id) {
  const list = listPresets().filter(p => p.id !== id)
  writeFileSync(PRESET_FILE, JSON.stringify(list, null, 2) + '\n', { encoding: 'utf8' })
  return list
}
