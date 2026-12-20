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
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync, openSync, closeSync, writeSync, rmSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { totalmem } from 'node:os'
import { EventEmitter } from 'node:events'
import {
  DIRS, readConfig, sleep, listGgufNames, probeModel, ctxForModel,
  killProcessTree, tcpPortBusy, isRouterMode, mtpFor, autoMoeLayers, portHolderPids,
  resolveCtx, effectiveCpuMoe, mtpEnabled, getTotalVramMiB, kvQuantFactor, strataLaunchTarget, strataRunConfig,
  STRATA_CMD, STRATA_HOME, STRATA_DATA,
  basaltInstalled, basaltModelList, basaltModelId, basaltCtxFor, basaltKvFor, basaltNativeContext, basaltEnv,
  BASALT_EXE, BASALT_HOME, BASALT_DATA, TASKKILL,
} from './core.mjs'
import * as services from './services.mjs'
import * as gpu from './gpu.mjs'

export const benchEvents = new EventEmitter()

const BENCH_PORT = 8099          // 第一组的端口；后续每组 +1（避免跨组抢占同一端口）
/** 第 i 组用哪个端口（2026-12-08：实测同一端口复用会被上一组的 Strata runtime 拖住，
 *  出现「第 1 组成功、第 2 组失败」和「两组都失败」交替。每组独立端口最省心）。 */
const portFor = (i) => BENCH_PORT + (Number(i) || 0)
const VRAM_SOFT_LIMIT = 0.98     // 5.3.3：目标区间是 92~98%，只有 >98% 才算「太满」；92~98% 是想要的结果
const PAGEFILE_WARN_GB = 4       // 页面文件增量超过此值标「硬盘压力大」
const BENCH_DIR = join(DIRS.logs, 'bench')

// ---------- 固定提示词（每次测试可比；短/中/长文） ----------
// 5.4.0：长 prompt 回放（用户要求「加吧，要不没有意义」）——普通 3 条提示词只有几千 token，
// 看不出长上下文的代价；这里再喂一条 ~64K token 的长文，量真实预填充/解码。
const LONG_PROMPT_TOKENS = 65536
const LONG_PROMPT_SEED = '模型参数测试：这段文字会被反复拼接，目的只是把上下文占满，用来测量长上下文下的预填充与解码速度。'
/** 拼一条大约 targetTokens 个 token 的长提示词（中文约 1 token = 1.2 字，宁多勿少）。 */
function buildLongPrompt(targetTokens) {
  const seed = LONG_PROMPT_SEED
  const need = Math.ceil(targetTokens * 1.15)
  let text = ''
  while (text.length < need) text += seed
  return text.slice(0, need)
}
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
// 5.4.37 修：路径改由 core.mjs 统一解析（它 5.4.34 起优先用 vendor\strata，C 盘旧装位置只做兜底）。
// 之前这里自己拼 %LOCALAPPDATA%\Programs\Strata，本机移装后 bench 仍指着 C 盘 → engineList 报 Strata「未安装」，
// 模型页/测试与实际不符（test-strata-edge 硬编码路径掩盖了这个问题）。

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

/** 5.4.57：bench 的 Strata 启动不再写死 `--ple q4`（Q4 表 2026-12-18 已删，写死会让 Strata
 *  测试直接缺表失败）。跟随「当前 PLE」：先读该模型运行配置里实际生效的 PLE 表——args 之后
 *  叠 user_args（人的手工选项），取最后一个 --ple-gguf 的文件名判 Q8/Q4；读不到再退回
 *  launcher.env 的 STRATA_PLE（默认 q4）。 */
function strataPleKindOf(modelName) {
  if (String(modelName).startsWith('strata:')) {
    const cfg = strataRunConfig(String(modelName).slice('strata:'.length))
    const all = [...(Array.isArray(cfg?.args) ? cfg.args : []), ...(Array.isArray(cfg?.user_args) ? cfg.user_args : [])]
    for (let i = all.length - 2; i >= 0; i -= 1) {
      if (all[i] === '--ple-gguf') {
        const f = String(all[i + 1] ?? '').toLowerCase()
        if (f.includes('q8')) return 'q8'
        if (f.includes('q4')) return 'q4'
      }
    }
  }
  return String(readConfig().STRATA_PLE ?? '').trim().toLowerCase() === 'q8' ? 'q8' : 'q4'
}

/** Strata 启动参数（纯函数，便于自测）。
 *  与 llama.cpp 的差异：没有 load-mode / cpuMoe（专家排布是 Strata 自己的事），
 *  KV 用 --kv int8|q4_0|k8v4|fp16，MTP 用 --mtp on|off/auto。
 *  @param {string} size 尺寸名（Compact / UD-Q4_K_XL / IQ3_XXS …）
 *  @param {string} [family] 家族；不传则由 strataFamily(size) 反查
 *  @param {object} [custom] 自定义构建（strataLaunchTarget 的 custom 分支，含 modelPath /
 *    customLabel）。给了就改走 `--model-path <文件> --custom-label <名>`：Strata 不认
 *    `custom-…` 这种尺寸名（实测报「There is no model called 'custom-…'」），只有
 *    --model-path 能让它用上磁盘上自己的 .strata。modelPath 为空时退回 --model（让它报错）。 */
export function buildStrataArgs(size, params, family, port, custom) {
  const args = ['launch']
  if (custom && custom.modelPath) {
    args.push('--model-path', String(custom.modelPath))
    if (custom.customLabel) args.push('--custom-label', String(custom.customLabel))
  } else {
    args.push('--model', size, '--family', family ?? strataFamily(size) ?? 'qwen')
  }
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
  // 5.4.57：PLE 档不再写死 q4，用调用方给的（start() 按模型当前在用的表算）或 STRATA_PLE。
  // GGUF 构建（ud-/gsq- 或自定义 gguf）的 PLE 在分片里，不能传 --ple（传了会去下 20GB 表）。
  const isGgufBuild = /^(ud-|gsq-)/i.test(String(size ?? '')) ||
    (custom && /\.gguf$/i.test(String(custom.modelPath ?? '')))
  const pleFallback = String(readConfig().STRATA_PLE ?? '').trim().toLowerCase() === 'q8' ? 'q8' : 'q4'
  if (!isGgufBuild) args.push('--ple', String(params.ple ?? pleFallback))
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
      // id 带家族前缀（qwen4-35b-a3b-compact）→ 拆成家族 + 尺寸两段；
      // id 里带 -custom- 的是**自定义构建**，Strata 不认它的尺寸名，得走 --model-path（见 strataLaunchTarget）。
      return strataLaunchTarget(id) ? { ok: true } : { ok: false, reason: `认不出 Strata 模型 id：${id}` }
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
    let size, family, custom = null
    if (String(modelName).startsWith('strata:')) {
      const id = String(modelName).slice('strata:'.length)
      const target = strataLaunchTarget(id)
      if (!target) throw new Error(`认不出 Strata 模型 id：${modelName}`)
      if (target.custom) custom = target                      // 自定义构建 → --model-path/--custom-label
      else { size = target.size; family = target.family }
    } else {
      size = strataSizeFromFile(modelName)
      if (!size) throw new Error(`认不出 Strata 的模型尺寸名：${modelName}`)
    }
    // 5.4.57：Strata 模型跟随它当前在用的 PLE（运行配置里的 user_args/args 优先，其次 STRATA_PLE）。
    const args = buildStrataArgs(size, { ...params, ple: params.ple ?? strataPleKindOf(modelName) }, family, P, custom)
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

// ---------- Basalt 适配器（6.x）----------
/** Basalt 模型引用 'basalt:<id>' → models\basalt 里的模型条目；找不到返回 null。 */
function basaltRef(modelName) {
  const s = String(modelName ?? '')
  if (!s.startsWith('basalt:')) return null
  const id = s.slice('basalt:'.length)
  return basaltModelList().find(m => m.id === id || m.fileName === id) ?? null
}

/** 生成 bench 用的 Basalt 配置（纯函数，便于自测）：单模型、独立端口、API 别名统一为 'bench'。 */
export function buildBasaltBenchConfig(modelName, params, port) {
  const m = basaltRef(modelName)
  if (!m) throw new Error(`认不出 Basalt 模型：${modelName}`)
  const native = Number(basaltNativeContext(m.id)) || 1048576
  const ctx = Math.max(2048, Math.min(Math.round(Number(params?.ctx) || 32768), native, 1048576))
  const entry = { model: m.path.replace(/\\/g, '/'), alias: 'bench', gpu: 0, 'max-context': ctx }
  const kv = String(params?.kvQuant ?? '').trim()
  const kvUse = ['int8', 'fp16', 'fp8', 'nvfp4', 'k8v4', 'k8v5'].includes(kv) ? kv : basaltKvFor(m.id)
  if (kvUse) entry.kv = kvUse
  // 草稿：Basalt 默认开（Qwen4 用 DFlash 2/MTP）；基准/关草稿的组合明确传 spec=0
  if (params?.mtp !== true) entry.spec = 0
  return { version: 2, models: [entry], server: { host: '127.0.0.1', port: Number(port) || BENCH_PORT } }
}

engines.push({
  id: 'basalt',
  label: 'Basalt',
  installed() { return basaltInstalled() },
  supports(modelName) {
    if (!String(modelName).startsWith('basalt:')) return { ok: false, reason: '不是 Basalt 模型（要用 basalt:<名称>）' }
    return basaltRef(modelName) ? { ok: true } : { ok: false, reason: `models\\basalt 里找不到模型：${String(modelName).slice('basalt:'.length)}` }
  },
  async start(modelName, params, port) {
    const P = Number(port) || BENCH_PORT
    const config = buildBasaltBenchConfig(modelName, params, P)
    mkdirSync(BENCH_DIR, { recursive: true })
    const configFile = join(BENCH_DIR, `basalt-config-${P}.json`)
    writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n', 'utf8')
    const logPath = join(DIRS.logs, 'bench-basalt.log')
    const logFd = openSync(logPath, 'a')
    writeSync(logFd, `\n===== ${new Date().toISOString()} ${JSON.stringify(config)}\n`)
    for (const holder of portHolderPids(P)) await killProcessTree(holder).catch(() => {})
    const freeBy = Date.now() + 30000
    while (Date.now() < freeBy && await tcpPortBusy('127.0.0.1', P)) await sleep(1000)
    const proc = spawn(BASALT_EXE, ['serve', '--config', configFile], {
      cwd: BASALT_HOME, stdio: ['ignore', logFd, logFd], windowsHide: true, env: basaltEnv(),
    })
    const pid = proc.pid
    const t0 = Date.now()
    const deadline = Date.now() + 600000
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        closeSync(logFd)
        throw new Error(`Basalt bench 提前退出（exit ${proc.exitCode}），详见 logs\\bench-basalt.log`)
      }
      try {
        const r = await fetch(`http://127.0.0.1:${P}/v1/models`, { signal: AbortSignal.timeout(2000) })
        if (r.ok) {
          const j = await r.json()
          const rows = Array.isArray(j?.data) ? j.data : []
          const row = rows.find(x => String(x?.id ?? '') === 'bench')
          const st = row?.status !== null && typeof row?.status === 'object' ? row.status.value : row?.status
          if (st === 'loaded' || row?.loaded === true) { closeSync(logFd); return { pid, loadMs: Date.now() - t0 } }
          if (st === 'failed') {
            closeSync(logFd)
            try { spawnSync(TASKKILL, ['/PID', String(pid), '/T', '/F'], { windowsHide: true }) } catch { /* 收尾 */ }
            throw new Error(`Basalt 校验失败：${row?.error?.message ?? row?.error ?? row?.reason ?? '未知原因'}（详见 logs\\bench-basalt.log）`)
          }
        }
      } catch (e) {
        if (/校验失败/.test(String(e?.message ?? ''))) throw e
      }
      await sleep(1500)
    }
    closeSync(logFd)
    try { spawnSync(TASKKILL, ['/PID', String(pid), '/T', '/F'], { windowsHide: true }) } catch { /* 收尾 */ }
    await killProcessTree(pid).catch(() => {})
    for (const holder of portHolderPids(P)) await killProcessTree(holder).catch(() => {})
    throw new Error('Basalt 启动超时（600s），详见 logs\\bench-basalt.log')
  },
  async stop(pid, port) {
    const P = Number(port) || BENCH_PORT
    try { spawnSync(TASKKILL, ['/PID', String(pid), '/T', '/F'], { windowsHide: true }) } catch { /* 落回通用杀树 */ }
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
  // 6.x：Basalt 模型（models\basalt\*.basalt）也并进来，名字带 basalt: 前缀。
  for (const m of basaltModelList()) {
    const name = `basalt:${m.id}`
    if (rows.some(r => r.name === name)) continue
    rows.push({ name, per: per(name, m.path), mtp: true })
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

/** 组合生成（5.2.0：简单/专家模式已去掉，只剩「详细」一种 + current 单组实测）。
 *  维度：load-mode(none/默认) + MTP 对比 +（MoE）专家卸层逐层扫描。
 *  【2026-12-08 用户要求】**KV 固定 q8_0**，不再扫 f16 那一组（原话：「测试参数组合kv固定可以固定q8，
 *  一般不会动」）——q8_0 是生产在用的口径，f16 只多占显存、没人会切。 */
export function buildCombos(mode, modelName, engineId) {
  const isStrata = engineId === 'strata'
  if (mode === 'current') return [currentCombo(modelName, engineId)]
  if (engineId === 'basalt') {
    const m = basaltRef(modelName)
    const native = Math.max(32768, Math.min(Number(basaltNativeContext(m?.id ?? '')) || 262144, 1048576))
    const ladder = [...new Set([32768, 131072, 262144, 524288, 1048576].filter(c => c <= native).concat([native]))].sort((a, b) => a - b)
    const kv = basaltKvFor(m?.id ?? modelName)
    const out = ladder.map((ctx, i) => ({
      basalt: true, ctx, kvQuant: kv, mtp: false, loadMode: '', cpuMoe: '', extraArgs: '',
      longCheck: i === ladder.length - 1,
      why: i === 0 ? '基线（最小上下文）' : '显存优先：抬上下文到上限',
    }))
    // 草稿对照：同 ctx 下开 DFlash 2 / MTP（Basalt 默认草稿策略）
    out.push({ basalt: true, ctx: ladder[ladder.length - 1], kvQuant: kv, mtp: true, loadMode: '', cpuMoe: '', extraArgs: '', why: '最快：开草稿（DFlash 2 / MTP）' })
    return out
  }
  if (isStrata) {
    // 5.4.3：Strata 也按同一套逻辑（用户原话「strata也是同样的逻辑」）——查表 → 上下文档位 → MTP → 闭环。
    // 它的旋钮只有：ctx、KV(int8/f16)、MTP，没有 load-mode / 卸专家 / 逐层 KV 探测。
    const table = listRecords(modelName)
    const okCtx = table.filter(r => r.vramPct > 0 && r.params?.ctx).map(r => ({ ctx: r.params.ctx, pct: r.vramPct }))
    // 表里 92~98% 的点直接用；否则按比例外推（Strata 的显存几乎全是权重+KV，没有逐层可卸）
    let best = 131072
    const inRange = okCtx.find(r => r.pct >= 0.92 && r.pct <= 0.98)
    if (inRange) best = inRange.ctx
    else if (okCtx.length) {
      const near = okCtx.reduce((a, b) => (Math.abs(b.pct - 0.95) < Math.abs(a.pct - 0.95) ? b : a))
      best = Math.round(near.ctx * (0.95 / near.pct))
    }
    // 5.4.5：Strata 的 ctx 基本不占显存（实测 32K 58% → 195K 61%），所以要一档档往上加到装不下为止
    // 5.4.6：Strata 的 ctx 几乎不占显存（实测 32K 58% → 288K 61%），所以要一路往上加：
    // 32K → 128K → 256K → 512K → 1M，装不下时由「二分重试」收敛到真实上限。
    const ladder = [...new Set([32768, 131072, 262144, 524288, 1048576])].sort((a, b) => a - b)
    const out = ladder.map((ctx, i) => ({
      strata: true, ctx, loadMode: '', kvQuant: 'q8_0', cpuMoe: '', extraArgs: '', mtp: false,
      longCheck: i === ladder.length - 1,
      why: i === 0 ? '基线（最小上下文）' : '显存优先：抬上下文到 92~98%',
    }))
    // MTP 对照（挂在最优 ctx 上）
    out.push({ strata: true, ctx: ladder[ladder.length - 1], loadMode: '', kvQuant: 'q8_0', cpuMoe: '', extraArgs: '', mtp: true, why: '最快：加 MTP' })
    return out
  }
  const path = join(DIRS.models, modelName)
  const probe = probeModel(path)
  const total = getTotalVramMiB() || 0
  const MIN_CTX = 32768
  const weightMiB = probe?.total_bytes ? probe.total_bytes / 1048576 : 0
  const blocks = Number(probe?.block_count) || 1
  const moeMiB = probe?.moe_bytes ? probe.moe_bytes / 1048576 : 0
  const perLayer = moeMiB > 0 ? Math.ceil(moeMiB / blocks) : 0      // 每层专家体积（MiB）
  const hasMtp = mtpFor(path) !== null
  const nativeCtx = Number(probe?.native_context) || 0
  const capCtx = (c) => Math.max(MIN_CTX, Math.min(Math.round(c), nativeCtx > 0 ? nativeCtx : 1048576, 1048576))

  // ---------- 查表：这个模型测过什么 ----------
  const table = listRecords(modelName)
  // 从表里推「显存 92~98% 对应的 ctx」：取 vramPct 落在 0.88~0.99 的最近一条，按比例外推
  const tableCtx = (() => {
    const usable = table.filter(r => r.vramPct > 0 && r.params?.ctx)
    if (!usable.length) return 0
    const best = usable.reduce((a, b) => (Math.abs(b.vramPct - 0.95) < Math.abs(a.vramPct - 0.95) ? b : a))
    if (best.vramPct >= 0.92 && best.vramPct <= 0.98) return capCtx(best.params.ctx)
    const scaled = best.params.ctx * (0.95 / best.vramPct)
    return capCtx(scaled)
  })()

  const combos = []
  const push = (ctx, o = {}) => {
    const c = {
      ctx: capCtx(ctx), loadMode: o.loadMode ?? 'none', kvQuant: 'q8_0',
      cpuMoe: o.cpuMoe ?? '', extraArgs: '', mtp: o.mtp === true,
      why: o.why ?? '', longCheck: o.longCheck === true,
    }
    // 去重（同 ctx + 卸层 + mtp 只留一条）
    if (!combos.some(x => x.ctx === c.ctx && x.cpuMoe === c.cpuMoe && x.mtp === c.mtp && x.loadMode === c.loadMode)) combos.push(c)
  }

  // ---------- 稠密模型（没有专家层可卸） ----------
  if (perLayer === 0) {
    // 5.3.4：稠密模型的 ctx 初值按 KV 预算算（原来写死 128K，实测只有 68%，白跑一轮修正）
    const kvTokD = (Number(probe?.kv_per_token) / 1048576) * kvQuantFactor()
    const baseD = weightMiB + 2500
    const kvBudget = (total * 0.95 - baseD) / (kvTokD > 0 ? kvTokD : 1)
    const want = capCtx(tableCtx || (kvBudget > MIN_CTX ? kvBudget : 262144))
    push(MIN_CTX, { why: '基线（最小上下文）' })
    push(want, { longCheck: true, why: '显存优先：抬上下文到 92~98%' })
    if (hasMtp) push(Math.round(want * 0.7), { mtp: true, why: '最快：加 MTP（ctx 相应下调）' })
    push(want, { loadMode: '', why: '默认加载(mmap)：内存/磁盘对照' })
    return combos
  }

  // ---------- MoE：载入量能进显存吗 ----------
  const budget = total * 0.95
  const cannotFit = weightMiB > budget
  // 最少卸几层才能让权重进显存（其余靠 mmap 留磁盘）
  const baseLayers = cannotFit ? Math.ceil((weightMiB - budget) / perLayer) : 0

  // ① 基线：最小 ctx + 现算卸层（装不下的部分靠磁盘）
  push(MIN_CTX, { cpuMoe: baseLayers ? String(baseLayers) : '', why: cannotFit ? '基线：最小 ctx + 现算卸层（其余靠磁盘）' : '基线：最小 ctx，全权重进显存' })

  // ② 显存优先段：内存层降到 0（能全进显存时），否则保持最少卸层
  const vramLayers = cannotFit ? baseLayers : 0
  push(tableCtx || 262144, { cpuMoe: vramLayers ? String(vramLayers) : '', longCheck: true, why: '显存优先：抬上下文到 92~98%' })

  // ③ 最快：加 MTP（ctx 相应下调，留出草稿头约 2.8GB）
  if (hasMtp) {
    const mtpCtx = Math.round((tableCtx || 262144) * 0.55)
    push(mtpCtx, { cpuMoe: vramLayers ? String(vramLayers) : '', mtp: true, why: '最快：加 MTP（ctx 相应下调）' })
  }

  // ④ 长上下文：用 probe 的 KV 预算反推「装得下的最大 ctx」（5.3.1 修：原来直接顶模型窗口 1M，KV 必爆）
  // 5.4.2：probe 的 kv_per_token 是 f16 口径基准，实际 KV 量化要乘系数（q8_0≈0.6）
  const kvFactor = kvQuantFactor()
  const kvTokMiB = (Number(probe?.kv_per_token) / 1048576) * kvFactor
  const baseMiB = weightMiB - (vramLayers * perLayer) + 2500
  const maxCtxKV = kvTokMiB > 0 && total ? Math.floor((total * 0.95 - baseMiB) / kvTokMiB) : 0
  const longCtx = Math.min(maxCtxKV > 0 ? maxCtxKV : 524288, nativeCtx > 0 ? nativeCtx : 524288, 1048576)
  if (longCtx > (tableCtx || 262144)) {
    push(longCtx, { cpuMoe: vramLayers ? String(vramLayers) : '', longCheck: true, why: '长上下文：抬到模型窗口上限' })
  }

  // ⑤ 内存/磁盘段：关 mmap（load-mode none / 默认对照）+ 逐层加内存层，直到内存 95%
  //    每加一层腾 ~perLayer 显存，ctx 同步 +Math.round(perLayer * 1048576 / kvPerTok)
  const kvPerTok = (Number(probe?.kv_per_token) || 0) * kvQuantFactor()
  const ctxPerLayer = kvPerTok > 0 ? Math.round((perLayer * 1048576) / kvPerTok) : 0
  // 内存段只取 3 档（+4 / +12 / +20 层），避免把 40 层扫一遍（每组 2 分钟、还会撞内存上限）
  for (const n of [baseLayers + 4, baseLayers + 12, baseLayers + 20]) {
    if (n >= blocks) break
    push((tableCtx || 262144) + ctxPerLayer * (n - baseLayers), { cpuMoe: String(n), why: `内存段：卸 ${n} 层 + ctx 同步增加` })
  }
  // 关 mmap 的对照（磁盘不兜底，权重真进内存）
  push((tableCtx || 262144), { cpuMoe: String(baseLayers || 1), loadMode: '', why: '默认加载(mmap)：磁盘/内存对照' })

  return combos
}

/** 5.2.0：当前配置对应的那一组参数（改参数后自动实测用）。
 *  口径必须和真正起服务的 startLlm 一致：ctx 走 resolveCtx/ctxForModel、KV/卸层/额外参数/
 *  MTP 都从当前配置读，否则「实测值」测的不是生产在跑的东西。 */
/** 5.4.7：把界面当下选择的参数拼成一条组合（「测试当前参数」用）。
 *  与 buildCombos 无关——不查表、不推导，用户选什么就测什么。 */
export function customCombo(engineId, params = {}, modelName = '') {
  const isStrata = engineId === 'strata'
  const isBasalt = engineId === 'basalt'
  const bmId = String(modelName ?? '').replace(/^basalt:/, '')
  const native = isBasalt ? (Number(basaltNativeContext(bmId)) || 1048576) : 1048576
  const ctx = Math.max(2048, Math.min(Math.round(Number(params.ctx) || 32768), 1048576, native))
  const kv = String(params.kvQuant ?? '').trim()
  return {
    strata: isStrata,
    basalt: isBasalt,
    ctx,
    loadMode: String(params.loadMode ?? '').trim(),
    // Strata 的 KV 只有 int8 口径（记录里统一记 q8_0），不认 f16/q5/q4
    kvQuant: isStrata ? 'q8_0' : (isBasalt ? basaltKvFor(bmId) : kv),
    cpuMoe: String(params.cpuMoe ?? '').trim(),
    extraArgs: String(params.extraArgs ?? '').trim(),
    mtp: params.mtp === true,
    longCheck: params.longCheck === true,
    why: '手动测试：界面当前选择的参数',
  }
}

function currentCombo(modelName, engineId) {
  if (engineId === 'strata') {
    // Strata 的旋钮只有 KV（int8/f16）与 MTP；ctx 沿用它的 128K 口径。
    return { strata: true, ctx: 131072, loadMode: '', kvQuant: 'q8_0', cpuMoe: '', extraArgs: '', mtp: mtpEnabled() }
  }
  if (engineId === 'basalt') {
    const bmId = String(modelName).replace(/^basalt:/, '')
    return { basalt: true, ctx: basaltCtxFor(bmId), loadMode: '', kvQuant: basaltKvFor(bmId), cpuMoe: '', extraArgs: '', mtp: mtpEnabled() }
  }
  const cfg = readConfig()
  const p = join(DIRS.models, modelName)
  const moe = effectiveCpuMoe(p)
  const cpuMoe = moe?.mode === 'all' ? 'all'
    : (moe?.mode === 'layers' && Number(moe.layers) > 0 ? String(moe.layers) : '')
  const extra = String(cfg.LLM_EXTRA_ARGS ?? '').trim()
  const rawCtx = String(cfg.LLM_CTX ?? '').trim().toLowerCase()
  // LLM_CTX 是数字 → 用它；是 auto → 按**这个模型**的公式算（与 buildLlmPreset 的逐模型口径一致）。
  const ctx = rawCtx === 'auto' ? ctxForModel(p) : resolveCtx()
  return {
    ctx,
    loadMode: /--load-mode\s+none/.test(extra) ? 'none' : '',
    kvQuant: String(cfg.LLM_KV_QUANT ?? ''),
    cpuMoe,
    extraArgs: extra,
    mtp: mtpEnabled(),
  }
}

export function comboLabel(c) {
  if (c.basalt === true) {
    const parts = [`ctx ${Math.round(c.ctx / 1024)}K`, c.kvQuant ? `KV ${c.kvQuant}` : 'KV 默认']
    parts.push(c.mtp === true ? '草稿 开' : '草稿 关')
    if (c.extraArgs) parts.push(c.extraArgs)
    return parts.join(' · ')
  }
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
  const basalt = engineId === 'basalt'
  const openai = strata || basalt
  let last = null
  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now()
    const body = openai
      ? JSON.stringify({
          ...(basalt ? { model: 'bench', reasoning_effort: 'none' } : {}),
          messages: [{ role: 'user', content: prompt.text }], max_tokens: prompt.maxTokens, temperature: 0, cache_prompt: false,
        })
      : JSON.stringify({ prompt: prompt.text, n_predict: prompt.maxTokens, cache_prompt: false, temperature: 0 })
    const r = await fetch(`http://127.0.0.1:${P}${openai ? '/v1/chat/completions' : '/completion'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(600000),
    })
    if (!r.ok) throw new Error(`${openai ? '/v1/chat/completions' : '/completion'} HTTP ${r.status}`)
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
  let longPrompt = null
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
    // 5.4.0：长 prompt 回放（只对标记了 longCheck 的组合跑，避免每组都多花一分多钟）
    if (combo.longCheck === true && combo.ctx >= LONG_PROMPT_TOKENS + 4096) {
      const text = buildLongPrompt(LONG_PROMPT_TOKENS)
      const t0 = Date.now()
      const openaiLong = engine.id === 'strata' || engine.id === 'basalt'
      const r = await fetch(`http://127.0.0.1:${port}${openaiLong ? '/v1/chat/completions' : '/completion'}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(openaiLong
          ? { ...(engine.id === 'basalt' ? { model: 'bench', reasoning_effort: 'none' } : {}), messages: [{ role: 'user', content: text }], max_tokens: 96, temperature: 0, cache_prompt: false }
          : { prompt: text, n_predict: 96, cache_prompt: false, temperature: 0 }),
        signal: AbortSignal.timeout(900000),
      })
      if (r.ok) {
        const jj = await r.json()
        const pt = jj.timings?.prompt_n ?? null
        const pms = jj.timings?.prompt_ms ?? null
        const dn = jj.timings?.predicted_n ?? null
        const dms = jj.timings?.predicted_ms ?? null
        longPrompt = {
          promptTokens: pt,
          promptTps: pt && pms ? Math.round(pt / (pms / 1000)) : null,
          decodeTps: dn && dms ? Math.round(dn / (dms / 1000)) : null,
          ms: Date.now() - t0,
        }
        emit('progress', { model: modelName, combo: comboLabel(combo), prompt: `long-${pt ?? '?'}tok`, decodeTps: longPrompt.decodeTps })
      }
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
    longPrompt,
    pagefileGrowthGB: pageGrowthGB !== null ? Number(pageGrowthGB.toFixed(2)) : null,
    // 5.3.0：内存占用%（闭环要用；mmap 时已用会虚高，所以要配合 memAvailableMiB 一起看）
    memUsedPct: (() => {
      const totalRam = totalmem()
      if (!totalRam || mem.availableMiB === null) return null
      return Number(((1 - (mem.availableMiB / (totalRam / 1048576))) * 100).toFixed(1))
    })(),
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
 * @param {{model:string, engine?:string, mode?:'full'|'current'}} opts
 *   mode=full   → 详细测试（扫 load-mode / MTP / 卸专家层，KV 固定 q8_0）
 *   mode=current→ 按当前配置只测一组（改参数后自动触发，结果写 vram-estimate 的 current）
 */
export async function startBench(opts) {
  if (running) throw new Error('已有测试在进行中')
  const modelName = String(opts.model ?? '')
  // 5.1.8：`strata:<id>` 是 Strata 自己数据目录里的模型，没有 models\ 下的文件路径
  const isStrataRef = modelName.startsWith('strata:')
  const isBasaltRef = modelName.startsWith('basalt:')
  const modelPath = (isStrataRef || isBasaltRef) ? null : join(DIRS.models, modelName)
  if (modelPath && !existsSync(modelPath)) throw new Error(`模型文件不存在：${modelName}`)
  const engine = engineById(opts.engine ?? 'llamacpp')
  if (!engine) throw new Error('未知推理引擎')
  if (!engine.installed()) throw new Error(`${engine.label} 未安装`)
  const sup = engine.supports(modelName, modelPath)
  if (!sup.ok) throw new Error(`${engine.label} 不支持该模型：${sup.reason}`)
  // 5.2.0：模式只剩两种——'full'（详细，按钮触发）与 'current'（当前配置实测，改参数后自动触发）。
  // 旧记录里的 simple/expert 一律按 full 处理（组合表已没有这两个分支）。
  // 5.4.7：'custom' = 按界面当下选择的参数只测一组（不查表、不推导、不改配置）
  const mode = opts.mode === 'current' ? 'current' : (opts.mode === 'custom' ? 'custom' : 'full')
  const combos = mode === 'custom'
    ? [customCombo(engine.id, opts.params ?? {}, modelName)]
    : buildCombos(mode, modelName, engine.id)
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
          emit('result', { combo: r.label, decodeTps: r.decodeTpsAvg, vramPeakMiB: r.vramPeakMiB, vramPct: r.vramPct, memAvailableMiB: r.memAvailableMiB })
          // 5.3.0 闭环：实测显存没落在 92~98% → 同一层数追加一组修正（每组最多一次）
          try {
            // 5.3.1 修：显存 = 权重(基座) + KV(ctx)，ctx 只占小头——按比例外推永远抬不到 92~98%。
            // 用同组（同卸层/同 MTP/同加载方式）的实测点做线性拟合 vram = a + k·ctx，再解 0.95·总量。
            const probeLocal = probeModel(join(DIRS.models, modelName))
            const nativeCtxLocal = Number(probeLocal?.native_context) || 1048576
            const fixLevel = Number(combo.fixLevel) || 0
          if (engine.id !== 'basalt' && fixLevel < 2 && r.vramPct !== null && (r.vramPct < 0.92 || r.vramPct > 0.98)) {
              const key = `${combo.cpuMoe}|${combo.mtp === true}|${combo.loadMode}`
              const pts = results
                .filter(x => x.vramPeakMiB && x.params && `${x.params.cpuMoe}|${x.params.mtp === true}|${x.params.loadMode}` === key)
                .map(x => ({ ctx: x.params.ctx, mib: x.vramPeakMiB }))
              const totalVram = getTotalVramMiB() || 0
              const targetMiB = totalVram * 0.95
              let want = 0
              if (pts.length >= 2 && totalVram) {
                const p1 = pts[pts.length - 1]
                const p2 = pts[pts.length - 2]
                const k = (p1.mib - p2.mib) / Math.max(1, p1.ctx - p2.ctx)
                if (k > 0.0005) want = Math.round(p2.ctx + (targetMiB - p2.mib) / k)
              } else if (totalVram) {
                // 只有一个点：用 probe 的 KV 每 token 估斜率，反推截距
                const kvTok = (Number(probeLocal?.kv_per_token) / 1048576) * kvQuantFactor()   // MiB / token
                if (kvTok > 0) {
                  const base = r.vramPeakMiB - kvTok * r.params.ctx
                  want = Math.round((targetMiB - base) / kvTok)
                }
              }
              // 5.3.5 / 5.4.1：拟合目标超过模型窗口 = 窗口就是天花板；want<=0 时**直接跳过**
            // （原来把 want 归零后又被 Math.max(want,32768) 夹成 32K，结果追加了一组 ctx 32K 的无效修正）
            const capped = want > nativeCtxLocal || want <= 0
              ? 0
              : Math.min(Math.max(want, 32768), nativeCtxLocal, 1048576)
              if (capped > 0 && Math.abs(capped - r.params.ctx) > Math.max(4096, r.params.ctx * 0.02) && combos.length < 14) {
                combos.splice(ci + 1, 0, { ...combo, ctx: capped, corrected: true, longCheck: true, fixLevel: fixLevel + 1, why: `修正${fixLevel + 1}：实测 ${(r.vramPct * 100).toFixed(0)}% → ctx ${Math.round(capped / 1024)}K（线性拟合）` })
                if (running) running.total = combos.length
              }
            }

          } catch (e) {
            emit('warn', { message: `闭环修正跳过：${e.message}` })
          }          // 内存硬闸：可用内存 < 2GB（要开始换页）就停，后面的组合不再跑
          if (r.memAvailableMiB !== null && r.memAvailableMiB < 2048) {
            emit('phase', { phase: 'memory-limit', memAvailableMiB: r.memAvailableMiB })
            break
          }
        } catch (error) {
          emit('combo-error', { combo: comboLabel(combo), error: error.message })
          // 5.4.5：ctx 太大导致加载失败 → 在当前 ctx 与上一次成功 ctx 之间二分重试（最多 2 次），
          // 这样「不断加 ctx 直到装不下」能自己找到上限，而不是一次失败就放弃。
          const fixLevelErr = Number(combo.fixLevel) || 0
          if (fixLevelErr < 2 && combos.length < 14) {
            const key = `${combo.cpuMoe}|${combo.mtp === true}|${combo.loadMode}|${combo.strata === true}`
            const okPts = results
              .filter(x => x.params && `${x.params.cpuMoe}|${x.params.mtp === true}|${x.params.loadMode}|${x.params.strata === true}` === key)
              .map(x => x.params.ctx)
            const prevOk = okPts.length ? Math.max(...okPts) : 32768
            const mid = Math.round((prevOk + combo.ctx) / 2)
            if (mid > prevOk * 1.1 && mid < combo.ctx) {
              combos.splice(ci + 1, 0, { ...combo, ctx: mid, corrected: true, fixLevel: fixLevelErr + 1, why: `二分重试：${Math.round(combo.ctx / 1024)}K 装不下 → ${Math.round(mid / 1024)}K` })
              if (running) running.total = combos.length
            }
          }
        }
        if (running) running.done += 1
      }

      // ④ 写入「这个模型的记录表」+ 推荐（5.2.1：不再每次测试单独存档，一个模型一个记录文件）
      const rec = recommend(results)
      const appended = appendRecords({
        modelName, engineId: engine.id, mode,
        testedAt: new Date(startedAt).toISOString(),
        results, recommend: rec,
      })
      emit('done', { model: modelName, results: results.length, records: appended.length, recommend: rec, mode })

      // ⑤ 实测结果回写 models\vram-estimate.json：
      //    - current（改参数后的实测）→ 写 `current` 字段，**dsh-tasks 门禁直接读它**；
      //    - full（详细测试）→ 写 `bench` 字段（推荐组合，模型页/ctx 下拉参考）。
      try {
        if (mode === 'current') {
          if (results.length) writeCurrentToEstimate(modelName, results[0])
        } else if (mode === 'full') {
          // custom（手动测界面选择的组合）不写 bench/current：它不是生产在用的那套配置
          writeBenchToEstimate(modelName, rec, results)
        }
      } catch { /* 不影响主流程 */ }
    } catch (error) {
      emit('error', { error: error.message, mode })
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

/** 5.2.0：把「当前配置实测」写进 models\vram-estimate.json 的 **current** 字段。
 *  dsh-tasks 门禁的 need 直接读它（用户原话：「插件直接读这个数就行」）——
 *  这是真实峰值（含 MTP/mmproj/KV 的全部占用），不再需要 +1024 余量。 */
function writeCurrentToEstimate(modelName, r) {
  const file = join(DIRS.models, 'vram-estimate.json')
  let data = {}
  try { data = JSON.parse(readFileSync(file, 'utf8')) } catch { /* 没有就新建 */ }
  const id = modelName.replace(/\.gguf$/i, '')
  data[id] = {
    ...(data[id] ?? {}),
    current: {
      testedAt: new Date().toISOString(),
      ctx: r.params?.ctx ?? null,
      kvQuant: r.params?.kvQuant || 'f16',
      loadMode: String(r.params?.loadMode ?? ''),
      cpuMoe: r.params?.cpuMoe || '',
      extraArgs: r.params?.extraArgs || '',
      mtp: r.params?.mtp === true,
      decodeTps: r.decodeTpsAvg ?? null,
      promptTpsAvg: r.promptTpsAvg ?? null,
      vramPeakMiB: r.vramPeakMiB ?? null,
      vramPct: r.vramPct ?? null,
      procMemMiB: r.procMemMiB ?? null,
      source: 'measure',
    },
  }
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8' })
}
// ---------- 测试记录（5.2.1：每模型一个记录文件，一条测试 = 一行） ----------
//  用户要求（原话）：「模型参数结果应该是一条条记录，每条记录可以选择和删除，不是每次测试都
//  单独存档。每个模型只有一个表格。」 → 存储从「logs\bench\<模型>-<时间>.json」改成
//  「logs\bench\records\<模型>.json = { model, updatedAt, records: [...] }」，追加式。
//  旧存档（每次运行一个文件）在第一次读取时迁移进记录表，原文件挪到 logs\bench\_legacy\。
const RECORDS_DIR = join(BENCH_DIR, 'records')
const LEGACY_DIR = join(BENCH_DIR, '_legacy')
const safeModelName = (m) => String(m ?? '').replace(/[\\/:*?"<>|]/g, '_')
const recordsFileOf = (modelName) => join(RECORDS_DIR, `${safeModelName(modelName)}.json`)

function readRecordsOf(modelName) {
  try {
    const j = JSON.parse(readFileSync(recordsFileOf(modelName), 'utf8'))
    return { model: modelName, updatedAt: j.updatedAt ?? null, records: Array.isArray(j.records) ? j.records : [] }
  } catch { return { model: modelName, updatedAt: null, records: [] } }
}

function writeRecordsOf(modelName, doc) {
  mkdirSync(RECORDS_DIR, { recursive: true })
  doc.model = modelName
  doc.updatedAt = new Date().toISOString()
  writeFileSync(recordsFileOf(modelName), JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8' })
}

/** 旧「一次运行一个文件」→ 记录表（只跑一次；跑过就把旧文件挪进 _legacy）。 */
function migrateLegacyRuns() {
  if (!existsSync(BENCH_DIR)) return
  const files = readdirSync(BENCH_DIR).filter(f => f.endsWith('.json'))
  if (!files.length) return
  for (const f of files) {
    try {
      const j = JSON.parse(readFileSync(join(BENCH_DIR, f), 'utf8'))
      if (!j || !j.model || !Array.isArray(j.results)) continue
      const doc = readRecordsOf(j.model)
      const rec = j.recommend ?? null
      const testedAt = j.startedAt ?? new Date().toISOString()
      const mode = j.mode === 'current' ? 'current' : 'full'
      const fresh = j.results.map((r, idx) => toRecord({
        modelName: j.model, engineId: j.engine ?? 'llamacpp', mode, testedAt,
        r, recommended: rec?.label === r.label,
        index: idx, current: mode === 'current' && idx === 0,
      })).filter(Boolean)
      // 已在记录表里的（同 testedAt + label）不重复搬
      const exists = new Set(doc.records.map(r => `${r.testedAt}|${r.label}`))
      const add = fresh.filter(r => !exists.has(`${r.testedAt}|${r.label}`))
      if (add.length) {
        doc.records = [...add, ...doc.records].sort((a, b) => String(b.testedAt).localeCompare(String(a.testedAt)))
        normalizeCurrentFlag(doc)
        writeRecordsOf(j.model, doc)
      }
      mkdirSync(LEGACY_DIR, { recursive: true })
      try { renameSync(join(BENCH_DIR, f), join(LEGACY_DIR, f)) } catch { /* 搬不动就留着，下次跳过 */ }
    } catch { /* 坏文件跳过 */ }
  }
}

/** 一条记录 = 一次测试里的一组参数及其实测指标。 */
function toRecord({ modelName, engineId, mode, testedAt, r, recommended, index, current }) {
  if (!r || !r.params) return null
  const id = `${new Date(testedAt).getTime().toString(36)}-${index ?? 0}`
  return {
    id,
    model: modelName,
    engine: engineId,
    mode,
    testedAt,
    label: r.label ?? comboLabel(r.params),
    params: r.params,
    loadMs: r.loadMs ?? null,
    decodeTpsAvg: r.decodeTpsAvg ?? null,
    promptTpsAvg: r.promptTpsAvg ?? null,
    vramPeakMiB: r.vramPeakMiB ?? null,
    vramPct: r.vramPct ?? null,
    procMemMiB: r.procMemMiB ?? null,
    pagefileGrowthGB: r.pagefileGrowthGB ?? null,
    memUsedPct: r.memUsedPct ?? null,
    longPrompt: r.longPrompt ?? null,
    why: r.params?.why ?? r.why ?? '',
    flags: Array.isArray(r.flags) ? r.flags : [],
    recommended: recommended === true,
    current: current === true,
  }
}

/** 每个模型只留一条「当前使用」——最新那次实测（旧存档迁移会把多条标成 current）。 */
function normalizeCurrentFlag(doc) {
  const recs = doc.records ?? []
  let keep = null
  for (const r of recs) {
    if (r.current !== true) continue
    if (!keep || String(r.testedAt) > String(keep.testedAt)) keep = r
  }
  for (const r of recs) r.current = (r === keep)
  // 一条 current 都没有时，退回「最新一条 current 模式的记录」
  if (!keep) {
    const newest = recs.find(r => r.mode === 'current')
    if (newest) newest.current = true
  }
}

/** 追加一批记录；mode=current 时把旧的 current 标记清掉（只有最新那次实测是「当前使用」）。 */
function appendRecords({ modelName, engineId, mode, testedAt, results, recommend: rec }) {
  const doc = readRecordsOf(modelName)
  const fresh = results.map((r, idx) => toRecord({
    modelName, engineId, mode, testedAt, r,
    recommended: rec?.label === r.label, index: idx,
    current: mode === 'current' && idx === 0,
  })).filter(Boolean)
  if (mode === 'current') for (const r of doc.records) r.current = false
  doc.records = [...fresh, ...doc.records].sort((a, b) => String(b.testedAt).localeCompare(String(a.testedAt)))
  normalizeCurrentFlag(doc)
  writeRecordsOf(modelName, doc)
  return fresh
}

/** 列出记录（不传 modelName = 全部模型）。新→旧。 */
export function listRecords(modelName) {
  migrateLegacyRuns()
  if (!existsSync(RECORDS_DIR)) return []
  const out = []
  for (const f of readdirSync(RECORDS_DIR)) {
    if (!f.endsWith('.json')) continue
    try {
      const j = JSON.parse(readFileSync(join(RECORDS_DIR, f), 'utf8'))
      if (!Array.isArray(j.records)) continue
      if (modelName && j.model !== modelName) continue
      for (const r of j.records) out.push({ ...r, model: r.model ?? j.model })
    } catch { /* 坏文件跳过 */ }
  }
  return out.sort((a, b) => String(b.testedAt).localeCompare(String(a.testedAt)))
}

/** 删除选中记录；删掉的如果是「当前使用」，把 current 顺延给最新的同类记录并回写 vram-estimate。 */
export function deleteRecords(modelName, ids) {
  const idSet = new Set((Array.isArray(ids) ? ids : [ids]).map(String))
  if (!idSet.size) return { ok: false, reason: '没有选中记录' }
  const doc = readRecordsOf(modelName)
  const before = doc.records.length
  const removedCurrent = doc.records.some(r => idSet.has(String(r.id)) && r.current === true)
  doc.records = doc.records.filter(r => !idSet.has(String(r.id)))
  if (doc.records.length === before) return { ok: false, reason: '记录不存在' }
  if (removedCurrent) {
    const next = doc.records.find(r => r.mode === 'current')
    if (next) {
      next.current = true
      try { writeCurrentToEstimate(modelName, nextFromRecord(next)) } catch { /* 回写失败不影响删除 */ }
    }
  }
  writeRecordsOf(modelName, doc)
  return { ok: true, deleted: before - doc.records.length, remaining: doc.records.length }
}

/** 记录 → writeCurrentToEstimate 需要的形状（它要 r.params / decodeTpsAvg 等）。 */
function nextFromRecord(rec) {
  return {
    params: rec.params,
    decodeTpsAvg: rec.decodeTpsAvg,
    promptTpsAvg: rec.promptTpsAvg,
    vramPeakMiB: rec.vramPeakMiB,
    vramPct: rec.vramPct,
    procMemMiB: rec.procMemMiB,
  }
}

/** 兼容旧调用：/api/bench/history 历史上返回「按运行分组」的数组，现在换成记录（不再是分组）。 */
export function benchHistory(modelName) {
  return listRecords(modelName)
}

/** 兼容旧调用：删除一条记录（旧 GUI/脚本按文件名调的路径已不再使用）。 */
export function deleteResult(file) {
  const name = String(file ?? '')
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) return { ok: false, reason: '文件名不合法' }
  const f = join(BENCH_DIR, name)
  if (!existsSync(f)) return { ok: false, reason: '结果已不存在' }
  rmSync(f)
  return { ok: true, deleted: name }
}

/** 已测模型清单（GUI 顶部「已测 t/s」标注）：[{model, runs, lastTestedAt, bestDecodeTps}] */
export function testedModels() {
  const recs = listRecords(null)
  const byModel = new Map()
  for (const r of recs) {
    const e = byModel.get(r.model) ?? { model: r.model, runs: 0, lastTestedAt: null, bestDecodeTps: null }
    e.runs += 1
    if (!e.lastTestedAt || String(r.testedAt) > String(e.lastTestedAt)) e.lastTestedAt = r.testedAt
    if (r.decodeTpsAvg !== null && (e.bestDecodeTps === null || r.decodeTpsAvg > e.bestDecodeTps)) e.bestDecodeTps = r.decodeTpsAvg
    byModel.set(r.model, e)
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
