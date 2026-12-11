// Strata 适配器单元测（2026-12-08 补：strataSplitId / strataSizeFromFile 两个新坑）
// 5.4.11 补：自定义构建（id 带 -custom-）要走 --model-path，见 strataLaunchTarget
import { buildStrataArgs, strataFamily, strataSplitId, strataSizeFromFile } from './bench.mjs'
import { strataLaunchTarget, strataInstalled } from './core.mjs'

let pass = 0, fail = 0
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (ok) pass++; else fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`}`)
}

// ---- strataFamily：尺寸名 → 家族 ----
t('family: UD-Q4_K_XL → unsloth', strataFamily('UD-Q4_K_XL'), 'unsloth')
t('family: Ultra → qwen4-35b-a3b', strataFamily('Ultra'), 'qwen4-35b-a3b')
t('family: Compact → qwen4-35b-a3b', strataFamily('Compact'), 'qwen4-35b-a3b')
t('family: IQ3_XXS → qwen', strataFamily('IQ3_XXS'), 'qwen')
t('family: Gyro-S → gyro', strataFamily('Gyro-S'), 'gyro')
t('family: SQ-64 → hy4-flash', strataFamily('SQ-64'), 'hy4-flash')
t('family: 未知 → null', strataFamily('Qwen4-35B-A3B-Uncensored-Q4_K_M'), null)

// ---- strataSplitId：模型 id（带家族前缀）→ {family, size} ----
// 这是本窗口踩的坑：`strata models list` 给的是 id，直接当尺寸喂 strataFamily 全判错。
t('splitId: qwen4-35b-a3b-compact', strataSplitId('qwen4-35b-a3b-compact'), { family: 'qwen4-35b-a3b', size: 'compact' })
t('splitId: 长家族优先（qwen 不抢 qwen4-35b-a3b）', strataSplitId('qwen4-35b-a3b-ultra')?.family, 'qwen4-35b-a3b')
t('splitId: hy4-flash', strataSplitId('hy4-flash-q4_k_m'), { family: 'hy4-flash', size: 'q4_k_m' })
t('splitId: inkling-2-mini', strataSplitId('inkling-2-mini-sq-20'), { family: 'inkling-2-mini', size: 'sq-20' })
t('splitId: qwen36', strataSplitId('qwen36-ud-q4_k_xl'), { family: 'qwen36', size: 'ud-q4_k_xl' })
t('splitId: 无家族前缀 → null', strataSplitId('compact'), null)
t('splitId: 只有家族没尺寸 → null', strataSplitId('qwen4-35b-a3b'), null)
t('splitId: 空 → null', strataSplitId(''), null)

// ---- strataSizeFromFile：从文件名取尺寸 ----
t('sizeFile: UD-Q4_K_XL.gguf（整体匹配）', strataSizeFromFile('UD-Q4_K_XL.gguf'), 'UD-Q4_K_XL')
t('sizeFile: 带前后缀 My-UD-IQ4_XS-v2.gguf', strataSizeFromFile('My-UD-IQ4_XS-v2.gguf'), 'UD-IQ4_XS')
t('sizeFile: 绝对路径 + Compact.gguf', strataSizeFromFile('D:\\x\\Compact.gguf'), 'Compact')
t('sizeFile: Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf → null', strataSizeFromFile('Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf'), null)
t('sizeFile: 空 → null', strataSizeFromFile(''), null)

// ---- buildStrataArgs 参数映射 ----
const a1 = buildStrataArgs('UD-Q4_K_XL', { ctx: 262144, kvQuant: 'q8_0', mtp: true })
t('args: --model/--family', a1.slice(0, 4), ['launch', '--model', 'UD-Q4_K_XL', '--family'])
t('args: family=unsloth', a1[4], 'unsloth')
t('args: q8_0 不传 --kv', a1.includes('--kv'), false)
t('args: mtp on', a1[a1.indexOf('--mtp') + 1], 'on')
t('args: 端口 8099', a1.includes('8099'), true)
t('args: --no-tui --yes --vision off', a1.includes('--no-tui') && a1.includes('--yes') && a1.includes('off'), true)

const a2 = buildStrataArgs('Ultra', { ctx: 131072, kvQuant: 'q4_0', mtp: false })
t('args: q4_0 真传 --kv', a2.includes('q4_0'), true)
t('args: mtp off', a2[a2.indexOf('--mtp') + 1], 'off')

// 显式 family 优先于反查（strata: id 拆分出来的家族）
const a3 = buildStrataArgs('compact', { ctx: 131072, kvQuant: '', mtp: false }, 'qwen4-35b-a3b')
t('args: 显式 family 生效', a3[4], 'qwen4-35b-a3b')
const a4 = buildStrataArgs('compact', { ctx: 32768, kvQuant: '', mtp: false, extraArgs: '--set prefill=65536' })
t('args: extraArgs 透传', a4.includes('prefill=65536'), true)

// ---- strataLaunchTarget：自定义构建（5.4.11）----
// 踩的坑：`strata models list` 给的自定义 id = `qwen4-35b-a3b-custom-<label>`，
// strataSplitId 会把它拆成 size=`custom-<label>`，Strata 报「There is no model called 'custom-…'」，
// 界面点「启动本地模型」必失败。自定义构建得走 --model-path + --custom-label。
const CUSTOM_ID = 'qwen4-35b-a3b-custom-qwen4-35b-a3b-balanced-abliterated'
t('launchTarget: 官方 id → {custom:false, family, size}',
  strataLaunchTarget('qwen4-35b-a3b-compact'), { custom: false, family: 'qwen4-35b-a3b', size: 'compact' })
t('launchTarget: 拆不出来 → null', strataLaunchTarget('compact'), null)
t('launchTarget: 空 → null', strataLaunchTarget(''), null)
const ct = strataLaunchTarget(CUSTOM_ID)
t('launchTarget: 自定义 id → custom:true', ct?.custom, true)
t('launchTarget: 自定义 id 保留家族', ct?.family, 'qwen4-35b-a3b')
t('launchTarget: 自定义 id 有标签', typeof ct?.customLabel === 'string' && ct.customLabel.length > 0, true)
// modelPath 来自运行配置 JSON（%LOCALAPPDATA%\Strata\install\strata-<id>.json 的 custom_source）；
// 配置不在时退回空串 → buildStrataArgs 会退回 --model，所以这里只断言「有配置就有 .strata 路径」。
t('launchTarget: 自定义 id 的 modelPath 指向 .strata', !ct?.modelPath || ct.modelPath.endsWith('.strata'), true)

// ---- buildStrataArgs：自定义构建改走 --model-path ----
const a5 = buildStrataArgs('', { ctx: 131072, kvQuant: '', mtp: false }, 'qwen4-35b-a3b', 8099,
  { custom: true, modelPath: 'D:\\Strata-data\\models\\qwen4-35b-a3b\\X-abliterated.strata', customLabel: 'X-abliterated' })
t('args(custom): --model-path 生效', a5[a5.indexOf('--model-path') + 1], 'D:\\Strata-data\\models\\qwen4-35b-a3b\\X-abliterated.strata')
t('args(custom): --custom-label 生效', a5[a5.indexOf('--custom-label') + 1], 'X-abliterated')
t('args(custom): 不再传 --model / --family', a5.includes('--model') || a5.includes('--family'), false)
t('args(custom): 仍带 --data-dir / --restart / --no-tui', ['--data-dir', '--restart', '--no-tui'].every(f => a5.includes(f)), true)
t('args(custom): 仍带 --context', a5[a5.indexOf('--context') + 1], '131072')

// ---- engineList ----
const engines = (await import('./bench.mjs')).engineList()
const st = engines.find(e => e.id === 'strata')
t('engineList 含 strata', st !== undefined, true)
// 不写死安装路径（5.4.37 修）：换到别人的机器上 C 盘路径必然不同，这条会假失败。
// 断言改成「bench.engineList 与实际安装判断一致」——两处各自解析 STRATA_CMD，能抓出路径漂移。
t('engineList strata.installed 与 core.strataInstalled() 一致', st?.installed, strataInstalled())
t('engineList 含 llamacpp', engines.some(e => e.id === 'llamacpp'), true)

console.log(fail === 0 ? `\n全部通过：${pass} 条` : `\n${fail} 失败 / ${pass} 通过`)
process.exit(fail === 0 ? 0 : 1)