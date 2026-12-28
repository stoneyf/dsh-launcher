/**
 * Strata control 本地补丁（2026-12-11）
 * ------------------------------------------------------------------
 * 为什么需要：Strata 是第三方引擎，官方还没修的几个问题只能改它的 Python 源码，
 * 而 `strata update` / 重装会把源码整份换掉 → 补丁丢失 → 症状复发（读图坏、PLE 吃 10GB 内存）。
 * 做法：启动器启动时（以及每次拉起本地模型前）自动检查并重打，幂等。
 *
 * 6 处补丁：
 *  1. qwen4_kind.probe()：改跑 `--features`（旧 `--info <模型>` 位置参数引擎不认）
 *  2. qwen4_kind.extra_args()：vision 门改成「引擎自报优先」
 *  3. qwen4_kind.strata_engine_args()：pictures_ok 同上
 *  4. qwen4_kind.is_strata_build()：自定义 -custom- 构建也走 standalone 通道
 *  5. qwen4_family.STRATA_BUILD_FLAG_READY["vision"]：False → True
 *  6. qwen4_family.STRATA_SERVE_FLAGS 加 "--ple-io"；runner.derive_config 不再剥 --vision
 */
import { existsSync, readFileSync, writeFileSync, copyFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { STRATA_HOME, STRATA_CMD } from './core.mjs'

/**
 * 真正跑起来的 control 在 **版本化组件目录** 里（`data\components\control\<版本>`，由 active.json 指定），
 * 不是 `app\control`（那是 CLI 壳的一份旧拷贝）。2026-12-11 踩过：补丁打到了 app 树里，
 * 引擎用的是 components 树，于是「补丁已打」但行为没变。
 */
function controlRoot() {
  const comps = process.env.STRATA_COMPONENTS_DIR || join(STRATA_HOME, '..', 'data', 'components')
  const base = join(comps, 'control')
  if (!existsSync(base)) return join(STRATA_HOME, 'control')   // 老布局兜底
  try {
    const active = JSON.parse(readFileSync(join(base, 'active.json'), 'utf8'))
    if (active?.folder && existsSync(join(base, active.folder))) return join(base, active.folder)
  } catch { /* 没 active.json：取最新版本目录 */ }
  const dirs = readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  return dirs.length ? join(base, dirs[dirs.length - 1]) : join(STRATA_HOME, 'control')
}

const CONTROL = controlRoot()

/** 每处补丁：file 相对 control 目录；test 判断是否已打；apply 返回新内容。 */
const PATCHES = [
  {
    id: 'probe-features',
    file: join('serve', 'qwen4_kind.py'),
    test: (s) => /subprocess\.run\(\[str\(exe\), "--features"\]/.test(s),
    apply: (s) => {
      const re = /subprocess\.run\(\s*\[str\(exe\),\s*"--info",[\s\S]{0,200}?\]/
      if (!re.test(s)) return null
      return s.replace(re, 'subprocess.run([str(exe), "--features"]')
    },
  },
  {
    id: 'is-strata-build-custom',
    file: join('serve', 'qwen4_kind.py'),
    // 0.1.79 起 is_strata_build 改写成 BUILDS 白名单判断，本地不再需要这一处（保留条目只为兼容旧版本）
    test: (s) => s.includes('if build not in qwen4_family.BUILDS:') || s.includes('strata-q4-lite" in ref'),
    apply: (s) => {
      const anchor = 'return qwen4_family.uses_standalone_host(build, cfg.get("backend")) if build in qwen4_family.BUILDS else False'
      if (!s.includes(anchor)) return null
      return s.replace(anchor, [
        'if build is not None:',
        '        return qwen4_family.uses_standalone_host(build, cfg.get("backend")) if build in qwen4_family.BUILDS else False',
        '    ref = str(cfg.get("exe") or "").replace("\\\\", "/")',
        '    model = str(qwen4_family.model_arg(cfg.get("args")) or "")',
        '    return ("strata-q4-lite" in ref) and model.lower().endswith(".strata")',
      ].join('\n'))
    },
  },
  {
    id: 'vision-flag-ready',
    file: join('strata_control', 'qwen4_family.py'),
    test: (s) => /STRATA_BUILD_FLAG_READY = \{[^}]*"vision": True/.test(s),
    apply: (s) => s.replace(/("mtp": True, )"vision": False/, '$1"vision": True'),
  },
  {
    id: 'serve-flags-ple-io',
    file: join('strata_control', 'qwen4_family.py'),
    test: (s) => /STRATA_SERVE_FLAGS = _HaloFlagDict\(\{"--ple-io": 1,/.test(s) || /MAIN_RUN_ARGS = \["--ple-io"/.test(s),  // 0.1.89: upstream MAIN_RUN_ARGS carries --ple-io
    apply: (s) => {
      const anchor = 'STRATA_SERVE_FLAGS = _HaloFlagDict({"--model": 1,'
      if (!s.includes(anchor)) return null
      return s.replace(anchor, 'STRATA_SERVE_FLAGS = _HaloFlagDict({"--ple-io": 1, "--model": 1,')
    },
  },
  {
    id: 'derive-config-keeps-vision',
    file: join('strata_cli', 'launch', 'runner.py'),
    test: (s) => s.includes('_vision_ok'),
    apply: (s) => {
      const old = '        if isinstance(cfg.get("args"), list) and (s.vision in ("off", "no") or not qwen4_family.vision_ready(q4_build, cfg.get("backend"))):'
      if (!s.includes(old)) return null
      return s.replace(old, [
        '        _vision_ok = qwen4_family.vision_ready(q4_build, cfg.get("backend")) if q4_build is not None else qwen4_family.strata_vision_ready()',
        '        if isinstance(cfg.get("args"), list) and (s.vision in ("off", "no") or not _vision_ok):',
      ].join('\n'))
    },
  },
  // ---- 2026-12-13：让 .strata（q4-lite）真的能读图（0.1.79 引擎已支持，控制层拦着）----
  {
    id: 'vision-ready-custom',
    file: join('strata_control', 'qwen4_family.py'),
    test: (s) => s.includes('custom .strata builds fall back to the engine check'),
    apply: (s) => {
      const old = '    return True if build in GGUF_BUILDS else strata_vision_ready() if build in BUILDS else False'
      if (!s.includes(old)) return null
      return s.replace(old, '    return True if build in GGUF_BUILDS else strata_vision_ready()   # custom .strata builds fall back to the engine check')
    },
  },
  {
    id: 'probe-images-missing',
    file: join('serve', 'qwen4_kind.py'),
    test: (s) => s.includes('"images" in info and str(info.get("images")) != "1"'),
    apply: (s) => {
      const old = '(info is not None and info.get("images") != "1")'
      if (!s.includes(old)) return null
      // 不要把注释插在行内：它会把行尾的 `):` 一起注释掉 → if 条件括号永远不闭合（0.1.80 事故）。
      return s.replace(old, '(info is not None and "images" in info and str(info.get("images")) != "1")')
    },
  },
  {
    id: 'vision-pass-through',
    file: join('serve', 'qwen4_kind.py'),
    test: (s) => s.includes('if a == "--vision":') || s.includes('def bare_vision(args'),  // 0.1.89: upstream bare_vision() handles --vision
    apply: (s) => {
      const old = '    while i < len(args):\n        a = args[i]\n        if a in known:'
      if (!s.includes(old)) return null
      return s.replace(old, [
        '    while i < len(args):',
        '        a = args[i]',
        '        if a == "--vision":     # the 0.1.79 engine reads pictures; this filter used to drop the flag',
        '            out.append(a)',
        '            if i + 1 < len(args) and not str(args[i + 1]).startswith("--"):',
        '                out.append(args[i + 1])',
        '                i += 1',
        '            i += 1',
        '            continue',
        '        if a in known:',
      ].join('\n'))
    },
  },
  {
    id: 'vision-file-for-q4lite',
    file: join('serve', 'qwen4_kind.py'),
    test: (s) => s.includes('(not is_strata_q4_exe(exe)) and (main_conv'),
    apply: (s) => {
      const old = '    on_strata = main_conv or not qwen4_family.uses_standalone_host('
      if (!s.includes(old)) return null
      const lines = s.split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].includes(old)) continue
        let line = lines[i].replace(old, '    on_strata = (not is_strata_q4_exe(exe)) and (main_conv or not qwen4_family.uses_standalone_host(')
        // 新加的 `(main_conv ...` 必须有对应右括号：只补在行尾注释之前（注释里也可能有括号，不数）。
        const commentAt = line.indexOf('  #')
        const code = commentAt >= 0 ? line.slice(0, commentAt) : line
        const comment = commentAt >= 0 ? line.slice(commentAt) : ''
        const open = (code.match(/\(/g) || []).length
        const close = (code.match(/\)/g) || []).length
        if (open > close) line = code + ')'.repeat(open - close) + comment
        lines[i] = line
      }
      return lines.join('\n')
    },
  },
  // 2026-12-14（0.1.80 升级事故）：上面两处补丁各少补一个右括号——上游在行尾注释里塞进了 `**_route(renv)`、
  // 又把 `!= "1")` 改成注释开头，括号配对被破坏 → `SyntaxError: invalid syntax` → 本地模型起不来。
  // 这一条不独立做替换，而是接在另外两条之后**兜底修括号**：只改「注释之前」的代码段，注释原样保留。
  {
    id: 'on-strata-brackets',
    file: join('serve', 'qwen4_kind.py'),
    test: (s) => fixOnStrataBrackets(s) === null,
    apply: (s) => fixOnStrataBrackets(s),
  },
  // 2026-12-26：0.1.90 重构漏了 is_strata_q4_exe 的定义（qwen4_kind.py 仍在调 → NameError:
  //   name 'is_strata_q4_exe' is not defined → strata launch 起不来）。按旧版 app\control 的实现补回。
  {
    id: 'is-strata-q4-exe-missing',
    file: join('serve', 'qwen4_kind.py'),
    test: (s) => /def is_strata_q4_exe\b/.test(s) || !s.includes('is_strata_q4_exe'),
    apply: (s) => {
      const anchor = 'REFERENCE = "component:strata-q4-lite"\n'
      if (!s.includes(anchor)) return null
      const def = '\n\ndef is_strata_q4_exe(exe) -> bool:\n    """The program is the standalone `strata-q4-lite` (the .strata builds\' engine), not the Strata engine program that runs the GGUF build."""\n    return str(exe or "").replace("\\\\", "/").rsplit("/", 1)[-1].lower().startswith("strata-q4-lite")\n'
      return s.replace(anchor, anchor + def)
    },
  },
]

/** 把 0.1.80 的两处括号错误修好；已修好（或锚点变了）返回 null。 */
function fixOnStrataBrackets(s) {
  const aOld = 'uses_standalone_host(build or qwen4_family.build_of_file(qwen4_family.model_arg(args)), be, **_route(renv))        # the program'
  const aNew = 'uses_standalone_host(build or qwen4_family.build_of_file(qwen4_family.model_arg(args)), be, **_route(renv)))        # the program'
  const bOld = '!= "1")   # a probe that prints no images key says nothing):'
  const bNew = '!= "1")):'
  if (!s.includes(aOld) || !s.includes(bOld)) return null
  return s.replace(aOld, aNew).replace(bOld, bNew)
}

const done = new Set()

/**
 * 应用全部补丁（幂等）。返回 { applied: [...], skipped: [...], failed: [...] }。
 * 只在 strata control 真的存在时动作；任何异常都不抛出（不能因此挡住宿主启动）。
 */
export function applyStrataPatches({ log = () => {} } = {}) {
  const result = { applied: [], skipped: [], failed: [] }
  if (!existsSync(STRATA_CMD) || !existsSync(CONTROL)) {
    log('[strata-patches] 没装 Strata，跳过')
    return result
  }
  for (const p of PATCHES) {
    const path = join(CONTROL, p.file)
    if (!existsSync(path)) { result.failed.push(`${p.id}: 文件不存在`); continue }
    let src
    try { src = readFileSync(path, 'utf8') } catch (e) { result.failed.push(`${p.id}: 读取失败 ${e.message}`); continue }
    try {
      if (p.test(src)) { result.skipped.push(p.id); continue }
      const next = p.apply(src)
      if (next === null || next === src) { result.failed.push(`${p.id}: 锚点不匹配（Strata 版本变了？）`); continue }
      try { copyFileSync(path, `${path}.bak-auto`) } catch { /* 备份失败不挡 */ }
      writeFileSync(path, next, 'utf8')
      result.applied.push(p.id)
    } catch (e) {
      result.failed.push(`${p.id}: ${e.message}`)
    }
  }
  const key = JSON.stringify([result.applied, result.failed])
  if (!done.has(key)) {
    done.add(key)
    if (result.applied.length) log(`[strata-patches] 已重打 ${result.applied.length} 处: ${result.applied.join(', ')}`)
    if (result.failed.length) log(`[strata-patches] 失败 ${result.failed.length} 处: ${result.failed.join(' | ')}`)
    if (!result.applied.length && !result.failed.length) log('[strata-patches] 6 处补丁都已在位')
  }
  return result
}
