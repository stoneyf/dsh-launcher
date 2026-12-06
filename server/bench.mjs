/**
 * 5.1.0 模型参数测试（bench）——参考 Strata 的 bench/tune/presets 思路：
 * 固定提示词跑分、结果存 JSON 留证、推荐 = 有界搜索后按指标排序。
 *
 * 设计：
 *  - 引擎适配层：每个推理引擎一个对象（id/label/installed/supports/start/stop）。
 *    本版只有 llama.cpp；Strata/ollama 预留下拉，装好后实现适配器即可接入。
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
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import {
  DIRS, readConfig, sleep, listGgufNames, probeModel, ctxForModel,
  killProcessTree, tcpPortBusy, isRouterMode, mtpFor, autoMoeLayers,
} from './core.mjs'
import * as services from './services.mjs'
import * as gpu from './gpu.mjs'

export const benchEvents = new EventEmitter()

const BENCH_PORT = 8099          // 测试专用端口（不与 8080 生产端口冲突）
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
// 每个引擎实现：{ id, label, installed(), supports(modelName) -> {ok, reason},
//                 start(modelPath, params) -> {pid, ctx}, stop(pid) }
const engines = []

/** llama-server 启动参数（纯函数，便于自测）。
 *  5.1.7：`--load-mode` 真正下发——'none' = 不进 mmap（内存账本落 standby），'' = llama.cpp 默认 auto(mmap)。 */
export function buildLlamaArgs(modelPath, params) {
  const args = [
    '-m', modelPath,
    '--alias', 'bench',
    '--host', '127.0.0.1', '--port', String(BENCH_PORT),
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
  async start(modelPath, params) {
    const exe = join(DIRS.llm, 'llama-server.exe')
    const args = buildLlamaArgs(modelPath, params)
    const t0 = Date.now()
    const proc = spawn(exe, args, { cwd: DIRS.llm, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    const pid = proc.pid
    // 等就绪（最长 120s：大模型加载 + KV 分配）
    const deadline = Date.now() + 120000
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw new Error(`llama-server 提前退出（exit ${proc.exitCode}）`)
      try {
        const r = await fetch(`http://127.0.0.1:${BENCH_PORT}/health`, { signal: AbortSignal.timeout(2000) })
        if (r.ok) return { pid, loadMs: Date.now() - t0 }
      } catch { /* 还没起来 */ }
      await sleep(1000)
    }
    await killProcessTree(pid).catch(() => {})
    throw new Error('llama-server 启动超时（120s）')
  },
  async stop(pid) { await killProcessTree(pid).catch(() => {}) },
})

export function engineList() {
  return engines.map(e => ({ id: e.id, label: e.label, installed: e.installed() }))
}
function engineById(id) { return engines.find(e => e.id === id) ?? null }

// 模型 × 引擎支持表（给 GUI 下拉分组用）；5.1.4 起带 mtp 标记（有匹配草稿头才能开加速）
export function supportMatrix() {
  const names = listGgufNames()
  return names.map(name => {
    const per = {}
    for (const e of engines) {
      per[e.id] = e.installed() ? e.supports(name) : { ok: false, reason: '引擎未安装' }
    }
    return { name, per, mtp: mtpFor(join(DIRS.models, name)) !== null }
  })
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
 *  与不挂的对比，让用户直接看到加速效果；没草稿头就自动跳过。 */
function buildCombos(mode, expert, modelName) {
  const isMoE = /A\d+B|moe/i.test(modelName) || /35B-A3B|30B-A3B/i.test(modelName)
  const ctx = Number(expert?.ctx) > 0 ? Number(expert.ctx) : ctxForModel(join(DIRS.models, modelName))
  const base = { ctx }
  const hasMtp = mtpFor(join(DIRS.models, modelName)) !== null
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
  const parts = [`ctx ${Math.round(c.ctx / 1024)}K`, c.kvQuant || 'f16']
  parts.push(c.cpuMoe ? `ncmoe ${c.cpuMoe}` : '不卸专家')
  parts.push(c.loadMode === 'none' ? 'load-mode none' : 'load-mode auto(mmap)')
  if (c.mtp === true) parts.push('MTP 开')
  if (c.extraArgs) parts.push(c.extraArgs)
  return parts.join(' · ')
}

/** 跑一条提示词（原生 /completion，timings 直接给 t/s）。跑 2 遍取第 2 遍。 */
async function runPrompt(combo, prompt) {
  let last = null
  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now()
    const r = await fetch(`http://127.0.0.1:${BENCH_PORT}/completion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: prompt.text, n_predict: prompt.maxTokens, cache_prompt: false, temperature: 0 }),
      signal: AbortSignal.timeout(600000),
    })
    if (!r.ok) throw new Error(`/completion HTTP ${r.status}`)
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
async function runCombo(engine, modelPath, modelName, combo, baseMem, baseVram, basePage) {
  const started = { pid: null }
  const srv = await engine.start(modelPath, combo)
  started.pid = srv.pid
  const prompts = []
  let peakVram = null
  let peakProcMem = 0
  try {
    for (const p of PROMPTS) {
      // 每条提示词期间采一次显存峰值（采样间隔 500ms 由 llama-server 自身负载决定，这里取前后包夹）
      const v0 = await vramMiB()
      const res = await runPrompt(combo, p)
      const v1 = await vramMiB()
      peakVram = Math.max(peakVram ?? 0, v0 ?? 0, v1 ?? 0)
      prompts.push(res)
      emit('progress', { model: modelName, combo: comboLabel(combo), prompt: p.id, decodeTps: res.decodeTps })
    }
  } finally {
    peakProcMem = procMemMiB(started.pid)
    await engine.stop(started.pid)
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
  const modelPath = join(DIRS.models, modelName)
  if (!existsSync(modelPath)) throw new Error(`模型文件不存在：${modelName}`)
  const engine = engineById(opts.engine ?? 'llamacpp')
  if (!engine) throw new Error('未知推理引擎')
  if (!engine.installed()) throw new Error(`${engine.label} 未安装`)
  const sup = engine.supports(modelName)
  if (!sup.ok) throw new Error(`${engine.label} 不支持该模型：${sup.reason}`)
  const mode = ['simple', 'full', 'expert'].includes(opts.mode) ? opts.mode : 'simple'
  const combos = buildCombos(mode, opts.expert ?? {}, modelName)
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

      // ③ 逐组测试
      const results = []
      for (const combo of combos) {
        if (running?.stopRequested) { emit('stopped', { reason: 'user' }); break }
        running.current = comboLabel(combo)
        emit('combo', { combo: comboLabel(combo), index: running.done + 1, total: combos.length })
        try {
          const r = await runCombo(engine, modelPath, modelName, combo, baseMem, baseVram, basePage)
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
