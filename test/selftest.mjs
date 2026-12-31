/**
 * V3 启动器自测：mock dsh 全流程。
 * 覆盖：启动 / 重启编排（202 + SSE 阶段）/ 陈旧状态自愈 / 孤儿端口占用者查杀 / llm 重启错误路径。
 * 用法：node test\selftest.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(here, 'fixture')
const DSH_PORT = 3999
const BACKEND_PORT = 7999
const STEPLOG = join(here, 'selftest.steps.log')
const step = m => appendFileSync(STEPLOG, `[${new Date().toISOString()}] ${m}\n`)
rmSync(STEPLOG, { force: true })
step('test start')

// 关键：core.mjs 在 import 时缓存 ROOT（DSH_LAUNCHER_ROOT 环境变量）。
// 必须先设好环境变量，再用「动态 import」取 LAUNCHER_VERSION —— 若用静态 import，
// 它会被提升到赋值之前，ROOT 就会指向开发树而非 fixture，甚至查杀真实 3080 端口。
process.env.DSH_LAUNCHER_ROOT = FIXTURE
const { LAUNCHER_VERSION } = await import(pathToFileURL(join(here, '..', 'server', 'core.mjs')).href)

let passed = 0
let failed = 0
function ok(cond, label) {
  if (cond) { passed++; console.log(`  ✓ ${label}`) }
  else { failed++; console.log(`  ✗ ${label}`) }
  step(`${cond ? 'PASS' : 'FAIL'} ${label}`)
}
async function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

// ---------- 1. 建 fixture ----------
console.log('① 准备 fixture')
step('① fixture setup start')
rmSync(FIXTURE, { recursive: true, force: true })
mkdirSync(join(FIXTURE, 'config'), { recursive: true })
mkdirSync(join(FIXTURE, 'harness', 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
writeFileSync(join(FIXTURE, 'config', 'launcher.env'),
  `# V3 selftest\nDSH_PORT=${DSH_PORT}\nLLM_PORT=3998\nOPEN_BROWSER=0\n`)
writeFileSync(join(FIXTURE, 'harness', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  readFileSync(join(here, 'mock-dsh.js'), 'utf8'))
ok(true, `fixture @ ${FIXTURE}`)
step('① fixture done')

// ---------- 2. 启动 V4 后端（进程内） ----------
console.log('② 启动 V4 后端（DSH_LAUNCHER_ROOT=fixture）')
step('② backend import start')
process.env.DSH_LAUNCHER_ROOT = FIXTURE
const { startServer, shutdown } = await import(pathToFileURL(join(here, '..', 'server', 'main.mjs')).href)
const { port: bport, token } = await startServer({ port: BACKEND_PORT })
ok(bport > 0, `后端监听 :${bport}`)
step('② backend up')

const base = `http://127.0.0.1:${bport}`
async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => null)
  return { status: res.status, data }
}
const tokenOf = url => { const m = /token=([A-Za-z0-9-]+)/.exec(url ?? ''); return m?.[1] ?? null }
const pidOf = url => { const m = /MOCKTOKEN-(\d+)/.exec(url ?? ''); return m ? Number(m[1]) : null }

async function waitFor(fn, timeoutMs = 30000, stepMs = 300) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const v = await fn()
      if (v) return v
    } catch { /* 轮询中瞬时异常，继续等 */ }
    await sleep(stepMs)
  }
  return null
}

// SSE 收集器：收集直到收到目标服务的终态（ready/error）或超时
async function collectServiceEvents(service, timeoutMs = 30000) {
  const events = []
  const controller = new AbortController()
  try {
    const res = await fetch(`${base}/api/services/events?token=${encodeURIComponent(token)}`, { signal: controller.signal })
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    const started = Date.now()
    let finished = false
    while (!finished && Date.now() - started < timeoutMs) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const data = /^data: (.*)$/m.exec(chunk)?.[1]
        if (!data) continue
        try {
          const evt = JSON.parse(data)
          events.push(evt)
          if (evt.type === 'restart' && evt.service === service && (evt.phase === 'ready' || evt.phase === 'error')) finished = true
        } catch { /* 忽略 */ }
      }
      if (finished) break
    }
  } catch { /* 中止 */ }
  controller.abort()
  return events
}

// ---------- 3. 初始状态 ----------
console.log('③ 初始状态')
step('③ initial status')
{
  const ping = await fetch(`${base}/api/ping`).then(r => r.json())
  ok(ping.ok === true, '/api/ping 无需认证')
  const unauth = await fetch(`${base}/api/status`)
  ok(unauth.status === 401, '无 token → 401')
  const st = await api('GET', '/api/status')
  ok(st.data.versions?.launcher === LAUNCHER_VERSION, `status 携带 launcher 版本 ${LAUNCHER_VERSION}`)
  ok(st.data.services.dsh.running === false, 'dsh 初始未运行')
  ok(st.data.restarting && typeof st.data.restarting === 'object', 'status 携带 restarting 字段')
}

// ---------- 4. 启动 dsh ----------
console.log('④ 启动 dsh')
step('④ dsh start')
let dshUrl1 = null
let dshPid1 = null
{
  const r = await api('POST', '/api/services/dsh/start')
  if (!(r.status === 200 && r.data?.running === true)) console.log('    ④ 失败响应:', r.status, JSON.stringify(r.data))
  ok(r.status === 200 && r.data?.running === true, `dsh 启动成功 pid=${r.data?.pid}`)
  dshUrl1 = r.data?.url
  dshPid1 = r.data?.pid
  ok(/MOCKTOKEN-/.test(dshUrl1 ?? ''), `token URL 已解析: ${dshUrl1}`)
}

// ---------- 5. 重启编排（GUI 场景：调用方存活） ----------
console.log('⑤ 重启 dsh（202 + SSE 阶段）')
step('⑤ dsh restart')
{
  const collector = collectServiceEvents('dsh') // 与重启并行，收到终态即停
  const r = await api('POST', '/api/services/dsh/restart')
  ok(r.status === 202 && r.data.started === true, 'restart 立即 202 返回')
  // 409 重复提交
  const dup = await api('POST', '/api/services/dsh/restart')
  ok(dup.status === 409, '重启中重复提交 → 409')
  const ready = await waitFor(async () => {
    const st = await api('GET', '/api/status')
    const done = st.data.restarting.dsh?.phase === 'ready' || !st.data.restarting.dsh
    return done && st.data.services.dsh.running ? st.data.services.dsh : null
  }, 30000)
  ok(ready !== null, '重启完成，dsh 恢复运行')
  const dshUrl2 = ready?.url ?? null
  const events = await collector
  const phases = events.filter(e => e.type === 'restart' && e.service === 'dsh').map(e => e.phase)
  console.log('    SSE 阶段:', phases.join(' → '))
  ok(phases.includes('stopping') && phases.includes('starting') && phases.includes('ready'), 'SSE 收到 stopping → starting → ready')
  ok(dshUrl2 !== dshUrl1, '新 token URL 已更新（logs\\dsh.url 随之刷新）')
  const newPid = pidOf(dshUrl2)
  ok(newPid !== null && newPid !== dshPid1, `新进程 pid=${newPid}（旧 ${dshPid1}）`)
  const fileUrl = readFileSync(join(FIXTURE, 'logs', 'dsh.url'), 'utf8').trim()
  ok(fileUrl === dshUrl2, 'dsh.url 文件与状态一致')
  dshUrl1 = dshUrl2; dshPid1 = newPid
}

// ---------- 6. 陈旧状态自愈（绕过启动器杀进程后直接 start） ----------
console.log('⑥ 陈旧状态自愈（agent 绕过启动器杀 dsh）')
step('⑥ stale-state self-heal')
{
  spawnSync('taskkill', ['/PID', String(dshPid1), '/T', '/F'], { windowsHide: true })
  await sleep(1000)
  const stBefore = await api('GET', '/api/status')
  ok(stBefore.data.services.dsh.running === false, '直接杀后 status 显示未运行')
  const r = await api('POST', '/api/services/dsh/start')
  ok(r.status === 200 && r.data.running === true, '陈旧内存状态自愈，start 未被「已在运行」挡住')
  dshUrl1 = r.data.url; dshPid1 = pidOf(r.data.url)
}

// ---------- 7. 孤儿端口占用者查杀（agent 自启动 dsh 占着端口） ----------
console.log('⑦ 孤儿端口占用者查杀')
step('⑦ orphan port-holder kill')
{
  // 先经启动器停掉受管的 dsh
  await api('POST', '/api/services/dsh/stop')
  await sleep(500)
  // 起一个不受管理的进程占着 DSH_PORT（模拟 agent 自己 spawn 的 dsh）
  const nodeExe = process.execPath
  const orphan = spawn(nodeExe, [join(FIXTURE, 'harness', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'web', '--host', '127.0.0.1', '--port', String(DSH_PORT), '--no-open'], {
    cwd: FIXTURE, windowsHide: true, stdio: 'ignore',
  })
  await waitFor(async () => (await fetch(`http://127.0.0.1:${DSH_PORT}/`).then(() => true).catch(() => false)), 8000)
  ok(orphan.pid !== undefined, `孤儿进程占用 :${DSH_PORT} pid=${orphan.pid}`)
  const r = await api('POST', '/api/services/dsh/restart')
  ok(r.status === 202, 'restart 202')
  const ready = await waitFor(async () => {
    const st = await api('GET', '/api/status')
    const done = st.data.restarting.dsh?.phase === 'ready' || !st.data.restarting.dsh
    return done && st.data.services.dsh.running ? st.data.services.dsh : null
  }, 30000)
  ok(ready !== null, '孤儿被启动器查杀后重启成功')
  const orphanGone = await waitFor(() => (orphan.exitCode !== null ? true : null), 10000)
  ok(orphanGone === true, `孤儿进程已被查杀退出 (exitCode=${orphan.exitCode})`)
  const fileUrl = readFileSync(join(FIXTURE, 'logs', 'dsh.url'), 'utf8').trim()
  ok(pidOf(fileUrl) !== orphan.pid, 'dsh.url 指向新受管进程而非孤儿')
  dshUrl1 = ready.url; dshPid1 = ready.pid
}

// ---------- 7b. 本机打开直连回环（5.4.72） ----------
console.log('⑦b 本机打开直连回环（5.4.72）')
step('⑦b local harness url start')
{
  const dshUrlPath = join(FIXTURE, 'logs', 'dsh.url')
  const origFile = readFileSync(dshUrlPath, 'utf8').trim()
  // a) 文件本来就是回环地址 → 原样返回（幂等）
  const rA = await api('GET', '/api/harness/url')
  ok(rA.status === 200 && rA.data?.url === origFile && rA.data?.publicUrl === origFile,
    "回环地址幂等原样返回: " + rA.data?.url)
  // b) 文件是公网地址 → 改写为 127.0.0.1:实际端口，token 保留；publicUrl 保留原地址
  const pub = "https://dsh.shiyuanfa.org/?token=" + tokenOf(origFile)
  writeFileSync(dshUrlPath, pub, 'ascii')
  const rB = await api('GET', '/api/harness/url')
  ok(rB.data?.publicUrl === pub, "publicUrl 原样保留: " + rB.data?.publicUrl)
  ok(rB.data?.url === "http://127.0.0.1:" + DSH_PORT + "/?token=" + tokenOf(origFile),
    "公网地址已改写为回环直连: " + rB.data?.url)
  // c) dsh.url 缺失 → url/publicUrl 均为 null（沿用「未运行」语义）
  rmSync(dshUrlPath, { force: true })
  const rC = await api('GET', '/api/harness/url')
  ok(rC.data?.url === null && rC.data?.publicUrl === null, 'dsh.url 缺失时返回 null')
  writeFileSync(dshUrlPath, origFile, 'ascii')
}

// ---------- 8. llm 重启错误路径（fixture 无 llama-server.exe） ----------
console.log('⑧ llm 重启错误路径')
step('⑧ llm restart error path')
{
  const collector = collectServiceEvents('llm')
  const r = await api('POST', '/api/services/llm/restart')
  ok(r.status === 202, 'llm restart 202')
  const errState = await waitFor(async () => {
    const st = await api('GET', '/api/status')
    return st.data.restarting.llm?.phase === 'error' ? st.data.restarting.llm : null
  }, 20000)
  ok(errState !== null, `llm 重启进入 error 阶段: ${errState?.detail}`)
  ok(/llama-server/.test(errState?.detail ?? ''), '错误信息指向缺失的 llama-server')
  await collector
}

// ---------- 8b. 重启续跑意图（4.1.5） ----------
console.log('⑧b 重启续跑意图（launcher/restart + resume）')
step('⑧b resume intent')
{
  const rf = join(FIXTURE, 'data', 'launcher-resume.json')
  // 显式 sessionId：写入意图文件；自测模式无 relauncher → 500，但意图仍应落盘
  const r = await api('POST', '/api/launcher/restart', { sessionId: 'session-abc' })
  ok(r.status === 500, '自测模式（无 relauncher）→ 500')
  ok(r.data?.resume === 'session-abc', '响应回显续跑目标会话')
  ok(existsSync(rf), '意图文件 launcher-resume.json 已写入')
  const intent = JSON.parse(readFileSync(rf, 'utf8'))
  ok(intent.sessionId === 'session-abc' && intent.text === '继续', `意图内容正确（默认文案「继续」）: ${JSON.stringify(intent)}`)
  // 无 sessionId → 取最近更新过的会话（按 mtime）
  const sdir = join(FIXTURE, 'data', 'sessions', 'prof')
  mkdirSync(join(sdir, 'session-old'), { recursive: true })
  mkdirSync(join(sdir, 'session-new'), { recursive: true })
  const oldF = join(sdir, 'session-old', 'session.jsonl.zstd')
  const newF = join(sdir, 'session-new', 'session.jsonl.zstd')
  writeFileSync(oldF, 'old'); writeFileSync(newF, 'new')
  const now = Date.now()
  utimesSync(oldF, new Date(now - 100000), new Date(now - 100000))
  utimesSync(newF, new Date(now), new Date(now))
  // 6.2.2：不带参数的重启**不再**写意图（用户要求「正常重启别发继续」）
  rmSync(rf, { force: true })
  const r2 = await api('POST', '/api/launcher/restart', {})
  ok(!existsSync(rf), '不带参数的重启不写续跑意图（正常重启不发「继续」）')
  // 显式带 resumeText 时才兜底选最近更新的会话
  const r3 = await api('POST', '/api/launcher/restart', { resumeText: '继续' })
  const intent2 = JSON.parse(readFileSync(rf, 'utf8'))
  ok(intent2.sessionId === 'session-new', '显式 resumeText 且无 sessionId → 选最近更新的会话')
  rmSync(rf, { force: true })
  void r3
}

// ---------- 8c. 中断兜底新端点与意图 at 字段（5.4.66） ----------
console.log('⑧c inject / comfy watch / 意图 at 字段')
step('⑧c inject+watch+at-field')
{
  const r = await api('POST', '/api/launcher/inject', {})
  ok(r.status === 400, `inject 缺参 → 400 而非 404：${r.status}`)
  const w = await api('POST', '/api/launcher/comfy/watch', { sessionId: 'session-abc', holder: 'selftest' })
  ok(w.status === 200 && w.data?.ok === true, 'comfy watch 登记成功')
  const gs = await api('GET', '/api/launcher/comfy/watch')
  ok(gs.data?.watch?.sessionId === 'session-abc', 'watch 状态可读取（GET）')
  const wc = await api('POST', '/api/launcher/comfy/watch', { clear: true })
  ok(wc.status === 200, 'watch 清除成功')
  const rf8 = join(FIXTURE, 'data', 'launcher-resume.json')
  const r4 = await api('POST', '/api/launcher/restart', { sessionId: 'session-abc', resumeText: '继续' })
  void r4
  const intent8 = JSON.parse(readFileSync(rf8, 'utf8'))
  ok(Number.isFinite(intent8.at) && Math.abs(Date.now() - intent8.at) < 60000, `意图含 at 时间戳字段：${intent8.at}`)
  rmSync(rf8, { force: true })
}

// ---------- 9. 收尾 + 服务状态自动恢复（第二实例） ----------
// 退出前 dsh 仍在运行（⑦ 之后）→ 退出时写 launcher-services.json；
// 拉起第二个实例（模拟 relaunch）→ 新实例应自动恢复 dsh 并消费状态文件。
console.log('⑨ 状态文件 + 第二实例自动恢复')
step('⑨ service-state restore')
{
  const stateFile = join(FIXTURE, 'data', 'launcher-services.json')
  const realExit = process.exit.bind(process)
  // shutdown() 在停完子进程 500ms 后 process.exit(0)：吞掉，让测试进程继续跑
  process.exit = () => {}
  await shutdown('selftest')
  ok(true, '后端已停止（退出前 dsh 运行中）')
  ok(existsSync(stateFile), '退出时写入状态文件 launcher-services.json')
  const svc = JSON.parse(readFileSync(stateFile, 'utf8'))
  ok(svc.dsh === true && svc.llm === false, `状态内容 dsh=${svc.dsh} llm=${svc.llm}`)

  // 4.1.5 重启续跑：预置续跑意图，第二实例恢复 dsh 后应自动向该会话发「继续」
  const resumeFile = join(FIXTURE, 'data', 'launcher-resume.json')
  writeFileSync(resumeFile, JSON.stringify({ sessionId: 'session-resume-test', text: '继续' }, null, 2))

  // 第二实例（独立进程，模拟 relaunch 后的新实例）
  const childLog = join(here, 'selftest.child.log')
  const child = spawn(process.execPath, [join(here, '..', 'server', 'main.mjs'), '--port=7998'], {
    cwd: FIXTURE, env: { ...process.env, DSH_LAUNCHER_ROOT: FIXTURE }, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let childBuf = ''
  child.stdout.on('data', d => { childBuf += d.toString() })
  child.stderr.on('data', d => { childBuf += d.toString() })
  try { appendFileSync(childLog, '') } catch { /* 忽略 */ }
  const up = await waitFor(async () => {
    return (await fetch('http://127.0.0.1:7998/api/ping').then(() => true).catch(() => false))
  }, 15000)
  ok(up === true, '第二实例已启动 :7998')
  const childToken = readFileSync(join(FIXTURE, 'logs', 'launcher.token'), 'utf8').trim()
  const restored = await waitFor(async () => {
    const res = await fetch('http://127.0.0.1:7998/api/status', { headers: { Authorization: `Bearer ${childToken}` } })
    const st = await res.json().catch(() => null)
    return st?.services?.dsh?.running ? st.services.dsh : null
  }, 30000)
  ok(restored !== null, '第二实例自动恢复 dsh（状态文件被消费）')
  ok(!existsSync(stateFile), '状态文件已消费（删除）')
  // 重启续跑：第二实例应向目标会话发出 session/prompt（mock dsh 落盘 rpc-calls.log）
  const rpcLog = join(FIXTURE, 'rpc-calls.log')
  const prompted = await waitFor(async () => {
    if (!existsSync(rpcLog)) return null
    const lines = readFileSync(rpcLog, 'utf8').split('\n').filter(Boolean)
    const hit = lines.map(l => { try { return JSON.parse(l) } catch { return null } })
      .find(x => x?.endpoint === 'session/prompt' && x?.msg?.payload?.args?.request?.sessionId === 'session-resume-test')
    return hit ?? null
  }, 30000)
  ok(prompted !== null, '第二实例恢复 dsh 后自动发送「继续」（session/prompt 已送达）')
  if (prompted) {
    ok(prompted.msg.payload.args.request.content?.[0]?.text === '继续', '续跑消息内容为「继续」')
    ok(prompted.msg.type === 'client-request' && prompted.msg.method === 'session/prompt', 'RPC 封装正确（client-request / method 与路径一致）')
  }
  ok(!existsSync(resumeFile), '续跑意图文件已消费（删除）')
  if (!restored || !prompted) {
    try { appendFileSync(childLog, childBuf) } catch { /* 忽略 */ }
  }
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
  await sleep(300)
  // 收尾：恢复 process.exit 并显式退出（http server 未 close，需显式退出）
  process.exit = realExit
}

// ---------- 9b. 重启续跑缺省路径（无意图文件 → 最近更新的会话） ----------
step('⑨b resume default (no intent file)')
{
  // 上一实例被强杀（无干净退出）→ 手动补状态文件，模拟「上实例有运行中服务」的重启路径；
  // 不写续跑意图文件（模拟旧版本实例没写文件的首次重启场景），⑧b 已建 prof/session-old + prof/session-new（new 更新）
  const stateFile2 = join(FIXTURE, 'data', 'launcher-services.json')
  writeFileSync(stateFile2, JSON.stringify({ dsh: true, llm: false }))
  // 记录 spawn 前的日志行数（本块只关心「这个实例启动后有没有新增 session/prompt」）
  const rpcLog2 = join(FIXTURE, 'rpc-calls.log')
  const beforeLines = existsSync(rpcLog2) ? readFileSync(rpcLog2, 'utf8').split('\n').filter(Boolean).length : 0
  const childLog2 = join(here, 'selftest.child2.log')
  const child2 = spawn(process.execPath, [join(here, '..', 'server', 'main.mjs'), '--port=7998'], {
    cwd: FIXTURE, env: { ...process.env, DSH_LAUNCHER_ROOT: FIXTURE }, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let child2Buf = ''
  child2.stdout.on('data', d => { child2Buf += d.toString() })
  child2.stderr.on('data', d => { child2Buf += d.toString() })
  const up2 = await waitFor(async () => {
    return (await fetch('http://127.0.0.1:7998/api/ping').then(() => true).catch(() => false))
  }, 15000)
  ok(up2 === true, '第二实例 B 已启动 :7998（无意图文件）')
  const childToken2 = readFileSync(join(FIXTURE, 'logs', 'launcher.token'), 'utf8').trim()
  const restored2 = await waitFor(async () => {
    const res = await fetch('http://127.0.0.1:7998/api/status', { headers: { Authorization: `Bearer ${childToken2}` } })
    const st = await res.json().catch(() => null)
    return st?.services?.dsh?.running ? st.services.dsh : null
  }, 30000)
  ok(restored2 !== null, '第二实例 B 自动恢复 dsh（状态文件被消费）')
  // 6.2.2：没意图文件就不发「继续」（用户要求「正常重启别发」）。
  //   只比较「本实例启动之后」新增的 session/prompt 行，避免被前面步骤的记录干扰。
  await sleep(5000)
  const allLines = existsSync(rpcLog2) ? readFileSync(rpcLog2, 'utf8').split('\n').filter(Boolean) : []
  const added = allLines.slice(beforeLines).map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(x => x?.endpoint === 'session/prompt')
  ok(added.length === 0, '无意图文件 → 不发「继续」（正常重启不制造多余消息）')
  spawnSync('taskkill', ['/PID', String(child2.pid), '/T', '/F'], { windowsHide: true })
  await sleep(300)
  if (!restored2) {
    try { appendFileSync(childLog2, child2Buf) } catch { /* 忽略 */ }
  }
}

// ---------- 9c. 意图 TTL（5.4.66）：超 30 分钟的陈旧意图被新实例丢弃 ----------
step('⑨c intent ttl discard')
{
  const stateFile3 = join(FIXTURE, 'data', 'launcher-services.json')
  writeFileSync(stateFile3, JSON.stringify({ dsh: true, llm: false }))
  const rf3 = join(FIXTURE, 'data', 'launcher-resume.json')
  writeFileSync(rf3, JSON.stringify({ sessionId: 'session-new', text: '继续', at: Date.now() - 31 * 60 * 1000 }), 'utf8')
  const rpcLog3 = join(FIXTURE, 'rpc-calls.log')
  const beforeLines3 = existsSync(rpcLog3) ? readFileSync(rpcLog3, 'utf8').split('\n').filter(Boolean).length : 0
  const child5Buf = []
  const child5 = spawn(process.execPath, [join(here, '..', 'server', 'main.mjs'), '--port=7995'], {
    cwd: FIXTURE, env: { ...process.env, DSH_LAUNCHER_ROOT: FIXTURE }, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child5.stdout.on('data', d => child5Buf.push(d.toString()))
  child5.stderr.on('data', d => child5Buf.push(d.toString()))
  const up5 = await waitFor(async () => {
    return (await fetch('http://127.0.0.1:7995/api/ping').then(() => true).catch(() => false))
  }, 15000)
  ok(up5 === true, '第五实例已启动 :7995（带陈旧意图）')
  await sleep(6000)
  const allLines3 = existsSync(rpcLog3) ? readFileSync(rpcLog3, 'utf8').split('\n').filter(Boolean) : []
  const added3 = allLines3.slice(beforeLines3).map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(x => x?.endpoint === 'session/prompt')
  ok(added3.length === 0, '陈旧意图（超 30 分钟）→ 不发「继续」（TTL 丢弃）')
  ok(!existsSync(rf3), '陈旧意图文件已被消费丢弃（删除）')
  ok(child5Buf.join('').includes('续跑意图已过期'), '丢弃日志含「续跑意图已过期」')
  spawnSync('taskkill', ['/PID', String(child5.pid), '/T', '/F'], { windowsHide: true })
  await sleep(300)
  rmSync(rf3, { force: true })
}

// ---------- 10. 开机自启服务锁（4.1.8）：跨实例互斥 ----------
// 免登录开机后会有两个启动器实例（SYSTEM 开机实例 + 登录实例），二者都会跑到
// ensureAutoStartServices；无锁时各拉一份 llama-server，同一模型加载两次 → 显存争抢
// →「切本地模型卡住」。这里验证：锁已被持有（未过期）时，第二个实例会跳过带服务。
console.log('⑩ 开机自启服务锁（跨实例互斥）')
step('⑩ autostart lock start')
{
  const lockFile = join(FIXTURE, 'logs', 'autostart-services.lock')
  mkdirSync(join(FIXTURE, 'logs'), { recursive: true })
  // 模拟「另一个实例正在带服务」：写入未过期的锁
  writeFileSync(lockFile, JSON.stringify({ at: Date.now(), pid: 999999 }))
  const childLog3 = join(here, 'selftest.child3.log')
  const child3 = spawn(process.execPath, [join(here, '..', 'server', 'main.mjs'), '--port=7997', '--silent'], {
    cwd: FIXTURE, env: { ...process.env, DSH_LAUNCHER_ROOT: FIXTURE }, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let child3Buf = ''
  child3.stdout.on('data', d => { child3Buf += d.toString() })
  child3.stderr.on('data', d => { child3Buf += d.toString() })
  const up3 = await waitFor(async () => {
    return (await fetch('http://127.0.0.1:7997/api/ping').then(() => true).catch(() => false))
  }, 15000)
  ok(up3 === true, '第三实例已启动 :7997')
  // 未过期的锁 → 应看到「已有实例（pid …）在处理带服务，本实例跳过」，且不启动 llm
  const skipped = await waitFor(async () => {
    return /已有实例（pid \d+）在处理带服务/.test(child3Buf) ? true : null
  }, 10000)
  ok(skipped === true, '锁被持有时：第二实例跳过带服务（不重复拉起 llm/dsh）')
  ok(/本实例跳过/.test(child3Buf), '跳过日志含明确的「本实例跳过」提示')
  ok(!child3Buf.includes('开机自启：启动本地大模型'), '跳过带服务 → 没有重复启动本地大模型')
  spawnSync('taskkill', ['/PID', String(child3.pid), '/T', '/F'], { windowsHide: true })
  await sleep(300)
  // 过期锁 → 应被接管后正常执行
  writeFileSync(lockFile, JSON.stringify({ at: Date.now() - 10 * 60 * 1000, pid: 999998 }))
  const childLog4 = join(here, 'selftest.child4.log')
  const child4 = spawn(process.execPath, [join(here, '..', 'server', 'main.mjs'), '--port=7996', '--silent'], {
    cwd: FIXTURE, env: { ...process.env, DSH_LAUNCHER_ROOT: FIXTURE }, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let child4Buf = ''
  child4.stdout.on('data', d => { child4Buf += d.toString() })
  child4.stderr.on('data', d => { child4Buf += d.toString() })
  const up4 = await waitFor(async () => {
    return (await fetch('http://127.0.0.1:7996/api/ping').then(() => true).catch(() => false))
  }, 15000)
  ok(up4 === true, '第四实例已启动 :7996')
  const tookOver = await waitFor(async () => {
    return child4Buf.includes('接管过期锁') ? true : null
  }, 10000)
  ok(tookOver === true, '锁过期 → 新实例接管并继续（不会永久卡死）')
  spawnSync('taskkill', ['/PID', String(child4.pid), '/T', '/F'], { windowsHide: true })
  await sleep(300)
  if (failed > 0) {
    try { appendFileSync(childLog3, child3Buf); appendFileSync(childLog4, child4Buf) } catch { /* 忽略 */ }
  }
}

// ---------- 11. 退出路径静态检查（4.1.8）：托盘「退出」不得死锁 ----------
// 历史 bug：托盘菜单先 `quitting = true` 再调 quitAndShutdown，而后者开头是
// `if (quitting) return` → 直接返回、什么都不做，表现为「托盘点退出没反应」。
// 这里做静态源码检查，防止该写法回归。
console.log('⑪ 退出路径静态检查（托盘退出不死锁）')
step('⑪ exit-path static check start')
{
  const mainSrc = readFileSync(join(here, '..', 'electron', 'main.mjs'), 'utf8')
  // 1) quitting 的赋值只能出现在 quitAndShutdown 内部（函数体内），不得在调用点预先赋值
  const trayLine = mainSrc.split('\n').find(l => l.includes("label: '退出'")) ?? ''
  ok(trayLine.length > 0, '找到托盘「退出」菜单项')
  ok(!/quitting\s*=\s*true/.test(trayLine), '托盘菜单项不再预先设 quitting（死锁根因已消除）')
  // 2) quitting 赋值点应只有 1 处（声明处 let quitting = false 不计）
  const assigns = mainSrc.split('\n').filter(l => /(^|[^=!<>])quitting\s*=\s*true/.test(l))
  ok(assigns.length === 1, `quitting = true 只出现在 1 处（实际 ${assigns.length} 处）`)
  // 3) 退出流程要有兜底强制退出，避免子进程卡住导致退不掉
  ok(/app\.exit\(0\)/.test(mainSrc), '退出流程含兜底强制退出（app.exit）')
  ok(/退出超时/.test(mainSrc), '兜底路径有明确日志（退出超时）')
  // 4) 附着模式退出要有用户可见说明，避免「退了但服务还在」被当成没退干净
  ok(/附着模式，仅关闭本窗口/.test(mainSrc), '附着模式退出有独立分支')
  ok(/后台服务由开机实例托管/.test(mainSrc), '附着模式退出会告知用户服务仍在运行')
}

// ---------- 12. 启动前体检与失败自愈（4.2） ----------
// 目标：dsh 因插件依赖缺失 / 配置写坏而起不来时，启动器能自己查出、修好、
// 必要时禁用坏插件并重试，而不是让用户去手工改文件。
console.log('⑫ 启动前体检与失败自愈（4.2）')
step('⑫ preflight start')
{
  const { runChecks, findDuplicateIds, minimalYamlCheck, parseYaml, disablePlugins, enablePlugins } =
    await import(pathToFileURL(join(here, '..', 'server', 'preflight.mjs')).href)
  const { attributeFailure } = await import(pathToFileURL(join(here, '..', 'server', 'services.mjs')).href)

  // (a) 失败归因：能精确指到插件；不该冤枉 harness 内部包或开发树
  const a1 = attributeFailure("failed to import loader entry slot (bad-plugin): Cannot find package 'x'")
  ok(a1?.plugins?.[0] === 'bad-plugin', '归因：loader 条目失败 → 定位到插件')
  ok(attributeFailure("Cannot find package 'y' imported from D:\\dsh-launcher\\harness\\node_modules\\@deepseek-ai\\dsh-subagent\\lib\\index.js") === null,
    '归因：harness 内部包缺失不算插件问题')
  ok(attributeFailure('Error: AttachConsole failed') === null, '归因：无关报错不误判为插件问题')
  ok(attributeFailure("Cannot find package 'react' imported from D:\\dsh-launcher\\data\\profiles\\web\\node_modules\\dsh-raw-html\\lib\\c.js")?.plugins?.[0] === 'dsh-raw-html',
    '归因：从 profile 内插件目录反查出包名')

  // (b) YAML 检查：真重复键要报，合法文件不能误报
  ok(parseYaml('a:\n  b: 1\n  b: 2\n').ok === false, 'YAML：真实重复键被判定为非法')
  ok(parseYaml('- id: foo\n  name: a\n- id: bar\n  name: b\n').ok === true, 'YAML：同级列表项不算重复键（曾误报）')
  ok(minimalYamlCheck('- id: foo\n  name: a\n- id: bar\n  name: b\n').ok === true, '兜底检查：列表项首键不误报')
  ok(minimalYamlCheck('a:\n  b: 1\n  b: 2\n').ok === false, '兜底检查：能查出重复键')
  ok(findDuplicateIds('- id: foo\n- id: foo\n').length === 1, '重复 id 检测可用（仅提示，非致命）')

  // (c) 体检在 fixture 下不得抛异常；fixture 里有 mock dsh bin，所以本体应判定为「完整」
  const r = runChecks('web')
  ok(Array.isArray(r.checks) && r.checks.length > 0, '体检返回结果数组')
  ok(r.checks.every(c => c && c.id && typeof c.ok === 'boolean' && c.level), '每个检查项都有 id/ok/level')
  ok(r.checks.some(c => c.id === 'harness' && c.ok === true), 'fixture 有 mock dsh bin → 本体判定完整')
  ok(!r.checks.some(c => c.id === undefined), '没有未命名的检查项（曾因漏 spread 产生 undefined 项）')

  // (d) 禁用/恢复插件可回滚（bundles 进出，且留备份）
  const pdir = join(FIXTURE, 'data', 'profiles', 'web')
  mkdirSync(pdir, { recursive: true })
  const pkgFile = join(pdir, 'package.json')
  writeFileSync(pkgFile, JSON.stringify({ name: 'p', dsh: { profile: { bundles: ['a', 'b'] } } }, null, 2))
  const d = disablePlugins(['a'], 'web')
  ok(d.ok && JSON.parse(readFileSync(pkgFile, 'utf8')).dsh.profile.bundles.join(',') === 'b', '禁用插件：从 bundles 移除')
  ok(d.backup && existsSync(d.backup), '禁用插件：改动前留有备份（可回滚）')
  const e = enablePlugins(['a'], 'web')
  ok(e.ok && JSON.parse(readFileSync(pkgFile, 'utf8')).dsh.profile.bundles.includes('a'), '恢复插件：放回 bundles')
}

// ---------- 13. 重启路径必须走体检与自愈（4.2） ----------
// 真实事故（2026-09-24）：从对话里「重启 Harness」后界面一直显示
// 「正在重启 Harness……」，看起来起不来。两个独立原因：
//   ① restartDsh 调的是裸 startDsh，绕过了启动前体检与失败自愈；
//   ② gui 里 notice('正在重启…') 之后**没有任何代码清掉它**，横幅永久停留。
// 这里做静态检查，防止这两处回归。
console.log('⑬ 重启路径走体检与自愈（4.2）')
step('⑬ restart-path start')
{
  const svcSrc = readFileSync(join(here, '..', 'server', 'services.mjs'), 'utf8')
  const appSrc = readFileSync(join(here, '..', 'gui', 'app.js'), 'utf8')

  // (a) restartDsh 必须用 startDshResilient，不能用裸 startDsh
  const restartBlock = svcSrc.slice(svcSrc.indexOf('export async function restartDsh'))
    .slice(0, svcSrc.slice(svcSrc.indexOf('export async function restartDsh')).indexOf('export async function restartLlm'))
  ok(/startDshResilient\(/.test(restartBlock), 'restartDsh 走 startDshResilient（含体检 + 自愈）')
  ok(!/start:\s*\(\)\s*=>\s*startDsh\(\{/.test(restartBlock), 'restartDsh 不再直接调裸 startDsh')
  // (b) 自动恢复 / 开机自启 / startAll 也都走自愈路径
  ok(/results\.dsh = await startDshResilient\(\)/.test(svcSrc), 'startAll 走自愈路径')
  const mainSrc = readFileSync(join(here, '..', 'server', 'main.mjs'), 'utf8')
  const autoCalls = (mainSrc.match(/services\.startDsh\(\{/g) ?? []).length
  ok(autoCalls === 0, `main.mjs 不再调用裸 startDsh（实际 ${autoCalls} 处）`)

  // (c) GUI：重启横幅必须能被清掉
  ok(/function hideNotice\(/.test(appSrc), 'GUI 有 hideNotice()（横幅可收起）')
  const restartFn = appSrc.slice(appSrc.indexOf('async function restartService'))
    .slice(0, 2200)
  ok(/hideNotice\(\)/.test(restartFn), 'restartService 结束时会收起横幅')
  ok(/notice\(`\$\{label\}已重启完成`\)/.test(restartFn), '重启成功有明确完成提示')
  ok(/重启超时|重启失败/.test(restartFn), '重启失败/超时有明确提示（不会永远停在「正在重启」）')

  // (d) 令牌文件自愈：shutdown 删掉后，活着的实例要能补写回来
  ok(/__dshTokenGuard/.test(mainSrc), '令牌文件有自愈补写（避免删掉后永久 401）')
}

// ---------- 14. 4.4 新功能：KV 压缩 / MoE / router / 显存预估 ----------
// 覆盖：纯函数（kvQuantFactor/estimateVram/isRouterMode/listGgufNames）+
// /api/status 的 vramEstimate 与 router 标记 + router 代理路由 + startLlm 参数拼装。
console.log('⑭ 4.4 新功能（KV 压缩 / MoE / router / 显存预估）')
step('⑭ 4.4 features start')
{
  const core = await import(pathToFileURL(join(here, '..', 'server', 'core.mjs')).href)

  // (a) kvQuantFactor：各量化的相对 f16 占用系数
  // 先把 config 的 LLM_KV_QUANT 设为各值再读
  // 4.5.20 起这些值按实测标定，不再按理论位宽（q8_0 实测只省约 32%，f16 探针本身低估约一成半）
  await api('PUT', '/api/config', { LLM_KV_QUANT: '' })
  ok(core.kvQuantFactor() === 1.15, 'KV 系数：不压缩 = 1.15（f16 含反量化余量）')
  await api('PUT', '/api/config', { LLM_KV_QUANT: 'q8_0' })
  ok(core.kvQuantFactor() === 0.6, 'KV 系数：q8_0 = 0.6（实测 0.573~0.778）')
  await api('PUT', '/api/config', { LLM_KV_QUANT: 'q4_0' })
  ok(core.kvQuantFactor() === 0.36, 'KV 系数：q4_0 = 0.36')
  // 量化系数必须真的随量化变严格变小，否则「省下来的显存白省」的反面会成立
  ok(core.kvQuantFactor() < 1.15, 'KV 系数：量化档比 f16 小')

  // (b) estimateVram：返回完整结构，且数值自洽
  const ve = core.estimateVram()
  ok(typeof ve === 'object' && ve !== null, 'estimateVram 返回对象')
  ok(typeof ve.modelMiB === 'number' && ve.modelMiB > 0, 'estimateVram 有模型体积（MiB）')
  ok(typeof ve.totalVramMiB === 'number' && ve.totalVramMiB > 0, 'estimateVram 有显卡总显存（nvidia-smi）')
  ok(typeof ve.ctx === 'number' && ve.ctx > 0, 'estimateVram 带上下文窗口')
  ok(typeof ve.fits === 'boolean', 'estimateVram 给出 fits 判定')
  ok(typeof ve.model === 'string' && ve.model.length > 0, 'estimateVram 给出目标模型路径')
  // 4.5.21：逐模型显存预估（dsh-tasks 门禁读它，一个数字只有一处真相）
  const pmv = core.perModelVram()
  const ggufN = core.listGgufNames().length
  ok(typeof pmv === 'object' && Object.keys(pmv).length === ggufN, 'perModelVram 覆盖当前所有 gguf')
  ok(Object.values(pmv).every(v => v.ctx > 0 && v.totalMiB > 0), 'perModelVram 每项都有 ctx 与 totalMiB')
  ok(/vram-estimate\.json/.test(readFileSync(join(here, '..', 'server', 'core.mjs'), 'utf8')), 'buildLlmPreset 落盘 vram-estimate.json 给 dsh-tasks')
  // q8_0 下 totalMiB 应明显小于 f16（同 ctx 时 KV 减半）
  await api('PUT', '/api/config', { LLM_KV_QUANT: 'q8_0' })
  const ve8 = core.estimateVram()
  await api('PUT', '/api/config', { LLM_KV_QUANT: '' })
  const veF16 = core.estimateVram()
  ok(ve8.totalMiB <= veF16.totalMiB, 'KV q8_0 的显存预估 ≤ f16（同上下文）')
  ok(ve8.kvQuant === 'q8_0' && veF16.kvQuant === 'f16', 'estimateVram 回显当前 KV 量化')

  // (c) isRouterMode + listGgufNames + resolveCtx 随配置变化
  await api('PUT', '/api/config', { LLM_ROUTER: '0' })
  ok(core.isRouterMode() === false, 'isRouterMode：LLM_ROUTER=0 → false')
  await api('PUT', '/api/config', { LLM_ROUTER: '1' })
  ok(core.isRouterMode() === true, 'isRouterMode：LLM_ROUTER=1 → true')
  ok(Array.isArray(core.listGgufNames()), 'listGgufNames 返回数组（fixture 无 gguf 则为空）')
  ok(typeof core.resolveCtx() === 'number' && core.resolveCtx() > 0, 'resolveCtx 随配置返回正数')

  // (d) /api/status 携带 vramEstimate 与 router 标记
  const st = await api('GET', '/api/status')
  ok(st.data.vramEstimate && typeof st.data.vramEstimate.totalMiB === 'number', '/api/status 携带 vramEstimate')
  ok(typeof st.data.services.llm.router === 'boolean', '/api/status 的 llm.router 是布尔')
  ok(st.data.services.llm.router === true, 'router 模式下 llm.router=true')

  // (e) router 代理路由：llama 未运行时 GET /models 应 200（models:null）而非 500
  await api('PUT', '/api/config', { LLM_ROUTER: '1' })
  const rm = await api('GET', '/api/llm/router/models')
  ok(rm.status === 200 && rm.data && 'models' in rm.data, 'GET /api/llm/router/models 返回 { models }')
  // load 在 llama 没跑时 → 502（llama-server 无响应），而不是 500/崩溃
  const rl = await api('POST', '/api/llm/router/load', { model: 'x' })
  ok(rl.status === 502 || rl.status === 200, 'POST /api/llm/router/load 有明确返回（llama 未跑时 502）')

  // (f) startLlm 的参数拼装：KV/MoE/router 都写进 args（静态检查，避免误删）
  const svcSrc = readFileSync(join(here, '..', 'server', 'services.mjs'), 'utf8')
  const startBlock = svcSrc.slice(svcSrc.indexOf('export async function startLlm'))
    .slice(0, svcSrc.slice(svcSrc.indexOf('export async function startLlm')).indexOf('export async function stopLlm'))
  ok(/--models-dir/.test(startBlock), 'router 模式用 --models-dir（不指定单个 -m）')
  ok(/-ctk.*kvq/.test(startBlock) && /-ctv/.test(startBlock) && /-fa/.test(startBlock), 'KV 压缩会同时带 -ctk/-ctv/-fa on')
  ok(/-cmoe/.test(startBlock) && /-ncmoe/.test(startBlock), 'MoE 支持 -cmoe（全部）与 -ncmoe N（前 N 层）')

  // (g) CONFIG_DEFAULTS 含新增键
  const coreSrc0 = readFileSync(join(here, '..', 'server', 'core.mjs'), 'utf8')
  const svcSrc0 = svcSrc
  ok('LLM_KV_QUANT' in core.CONFIG_DEFAULTS && 'LLM_CPU_MOE' in core.CONFIG_DEFAULTS
    && 'LLM_ROUTER' in core.CONFIG_DEFAULTS && 'LLM_ROUTER_MAX' in core.CONFIG_DEFAULTS,
    'CONFIG_DEFAULTS 含 KV/MoE/router 四个新键')
  ok('LLM_CTX_CAP' in core.CONFIG_DEFAULTS, 'CONFIG_DEFAULTS 含 LLM_CTX_CAP（4.5.22 上下文硬顶）')
  // 5.1.4：MTP 总开关 + 自动卸载开关
  ok('LLM_MTP' in core.CONFIG_DEFAULTS && 'LLM_AUTO_UNLOAD' in core.CONFIG_DEFAULTS,
    'CONFIG_DEFAULTS 含 LLM_MTP / LLM_AUTO_UNLOAD（5.1.4 用户要求）')
  ok(typeof core.mtpEnabled === 'function', 'mtpEnabled() 导出（MTP 总开关）')
  ok(/mtpEnabled\(\) \? mtpFor\(p\) : null/.test(coreSrc0), 'buildLlmPreset 的 MTP 受总开关控制')
  ok(/mtpEnabled\(\)\) \? null : mtpFor\(\)/.test(svcSrc0), '单模型 startLlm 的 MTP 受总开关控制')
  // 5.1.4：bench 支持 MTP 维度
  const benchSrc = readFileSync(join(here, '..', 'server', 'bench.mjs'), 'utf8')
  ok(/params\.mtp === true/.test(benchSrc) && /--spec-type/.test(benchSrc) && /--spec-draft-model/.test(benchSrc),
    'bench 引擎按组合挂 MTP 草稿头')
  ok(/MTP 开/.test(benchSrc) && /function currentCombo/.test(benchSrc),
    'MTP 标签与 currentCombo（当前配置实测，5.2.0）都在')
  // 5.1.7：load-mode 必须真下发给 llama-server（原来只写标签、两组参数完全一样）
  ok(/export function buildLlamaArgs/.test(benchSrc) && /--load-mode', 'none'/.test(benchSrc),
    'bench 参数组装抽成 buildLlamaArgs 且真下发 --load-mode')
  const benchMod = await import(pathToFileURL(join(here, '..', 'server', 'bench.mjs')).href)
  const benchArgOf = (patch) => benchMod.buildLlamaArgs(join(FIXTURE, 'models', 'x.gguf'),
    { ctx: 4096, loadMode: 'none', kvQuant: 'q8_0', cpuMoe: '', extraArgs: '', mtp: false, ...patch })
  const argsNone = benchArgOf({})
  const argsAuto = benchArgOf({ loadMode: '' })
  ok(argsNone[argsNone.indexOf('--load-mode') + 1] === 'none', 'load-mode none → 传 --load-mode none')
  ok(!argsAuto.includes('--load-mode'), '默认加载 → 不传 --load-mode（走 llama.cpp 默认 mmap）')
  const argsMoe = benchArgOf({ cpuMoe: '5' })
  ok(argsMoe[argsMoe.indexOf('-ncmoe') + 1] === '5', 'cpuMoe 数字 → 传 -ncmoe N')
  // 5.3.0：组合不写死——查表 + 按模型现算 + 实测闭环
ok(/listRecords\(modelName\)/.test(benchSrc) && /查表/.test(benchSrc), '组合生成先查记录表（5.3.0）')
ok(/probe\.moe_bytes/.test(benchSrc) && /baseLayers/.test(benchSrc), '按模型元数据算最少卸层（5.3.0）')
ok(/r\.vramPct < 0\.92 \|\| r\.vramPct > 0\.98/.test(benchSrc) && /corrected/.test(benchSrc) && /线性拟合/.test(benchSrc), '实测显存不在 92~98% 时按线性拟合修正（5.3.1）')
ok(/memAvailableMiB < 2048/.test(benchSrc), '可用内存 < 2GB 立即停（内存硬闸，5.3.0）')
  // 5.4.10：记录表在首次加载完成前显示「读取中」，别闪「没有记录」的假信息
  const appSrc5410 = readFileSync(join(here, '..', 'gui', 'app.js'), 'utf8')
  ok(/benchLoaded/.test(appSrc5410) && appSrc5410.includes('正在读取测试记录'), '记录表首次加载前显示读取中（5.4.10）')
  ok(/VRAM_SOFT_LIMIT = 0\.98/.test(benchSrc), 'bench 显存软线 98%（92~98% 是闭环目标区间，5.3.3）')
  // 5.4.7：参数区「恢复实际参数」+「测试当前参数」
  ok(/export function customCombo\(/.test(benchSrc) && /opts\.mode === 'custom'/.test(benchSrc), 'bench 支持 custom 单组（测界面选择的参数，5.4.7）')
  const mainSrc547 = readFileSync(join(here, '..', 'server', 'main.mjs'), 'utf8')
  ok(mainSrc547.includes('api\\/llm\\/actual') && /actualLlmParams\(/.test(mainSrc547), '/api/llm/actual 路由 + actualLlmParams（恢复实际参数，5.4.7；5.4.19 传 strataRunning）')
  ok(mainSrc547.includes('api\\/bench\\/run-custom') && mainSrc547.includes("mode: 'custom'"), '/api/bench/run-custom 路由（测试当前参数，5.4.7）')
  ok(/export function actualLlmParams\(/.test(coreSrc0) && /runningLlmRun\(\)/.test(coreSrc0), 'core 导出 actualLlmParams（读实际运行参数，5.4.7）')
  ok(/cpuMoe: moeApplied/.test(svcSrc0) && /mtp: router \? mtpEnabled\(\) : Boolean\(mtp\)/.test(svcSrc0), 'llm-run.json 记实际卸层/MTP（5.4.7/5.4.8）')
  // 5.1.4：资源监控模块接进状态接口
  const resmonSrc = readFileSync(join(here, '..', 'server', 'resmon.mjs'), 'utf8')
  ok(/export function getResMon/.test(resmonSrc) && /VRAM_CRIT_PCT/.test(resmonSrc), 'resmon 模块导出 getResMon 与阈值')
  const mainSrc0 = readFileSync(join(here, '..', 'server', 'main.mjs'), 'utf8')
  ok(/resmon: resmon\.getResMon\(\)/.test(mainSrc0) && /resmon\.startResMon\(\)/.test(mainSrc0),
    '/api/status 带 resmon 且启动时开采样')
  // 5.1.5：MoE「自动卸专家层」
  ok(/export function autoMoeLayers/.test(coreSrc0) && /export function effectiveCpuMoe/.test(coreSrc0)
    && /export function bumpAutoMoeOverride/.test(coreSrc0), 'core 导出 autoMoeLayers/effectiveCpuMoe/bumpAutoMoeOverride')
  ok(/n-cpu-moe = /.test(coreSrc0) && /cpu-moe = 1/.test(coreSrc0), 'preset 逐模型写 n-cpu-moe / cpu-moe（修 router 模式不生效）')
  ok(/effectiveCpuMoe\(modelPath\(\)\)/.test(svcSrc0), '单模型 startLlm 走 effectiveCpuMoe（支持 auto）')
  ok(/resmon\.setEnforceImpl/.test(mainSrc0) && /bumpAutoMoeOverride\(id, step\)/.test(mainSrc0),
    'main 注入 MoE 自动升级执行器（按实测超线量补层并重启模型）')
  ok(/setEnforceImpl/.test(resmonSrc) && /AUTO_MOE_STREAK/.test(resmonSrc), 'resmon 支持 MoE 自动升级（连续超 95% 触发）')

  // (h) 前端接线：5.1.0 起模型级参数（ctx/KV/MoE/额外参数）搬到模型页，
  //     设置页只留服务级参数（router 等）；模型页要有参数区/测试面板/结果区。
  const htmlSrc = readFileSync(join(here, '..', 'gui', 'index.html'), 'utf8')
  const appSrc = readFileSync(join(here, '..', 'gui', 'app.js'), 'utf8')
  ok(/name="LLM_ROUTER"/.test(htmlSrc) && /name="LLM_ROUTER_MAX"/.test(htmlSrc),
    '设置页保留 router 服务级设置项')
  ok(!/name="LLM_CTX"/.test(htmlSrc) && !/name="LLM_KV_QUANT"/.test(htmlSrc) && !/name="LLM_CPU_MOE"/.test(htmlSrc),
    '模型级参数已从设置页移除（5.1.0 搬到模型页）')
  ok(/id="model-params"/.test(htmlSrc) && /id="mp-ctx"/.test(htmlSrc) && /id="mp-kv"/.test(htmlSrc) && /id="mp-moe"/.test(htmlSrc),
    '模型页有参数区（ctx/KV/MoE）')
  ok(/id="bench-model"/.test(htmlSrc) && /id="btn-bench-start"/.test(htmlSrc) && /id="bench-engine-label"/.test(htmlSrc) && !/id="bench-engine"/.test(htmlSrc),
    '模型页有参数测试面板（模型下拉 + 引擎显示 + 开始按钮，引擎跟模型绑定 5.4.8）')
  // 5.1.1：卡片去掉、下拉置顶、模式改下拉带悬停介绍、额外参数下拉
  ok(!/id="installed-list"/.test(htmlSrc) && !/id="router-box"/.test(htmlSrc),
    '模型卡片网格与 router 行已移除（5.1.1 用户要求）')
  ok(!/id="bench-mode"/.test(htmlSrc) && !/id="tip-expert"/.test(htmlSrc) && !/id="be-summary"/.test(htmlSrc),
    '测试模式下拉与专家面板已移除（5.2.0 只留详细测试）')
  ok(/id="mp-extra-preset"/.test(htmlSrc) && /value="custom"/.test(htmlSrc),
    '额外参数是下拉（常用项 + 自定义…）')
  // 5.1.4：用户要求去掉结果区自己的模型下拉（统一跟随顶部选中模型）
  ok(/id="bench-results"/.test(htmlSrc) && !/id="bench-tested-sel"/.test(htmlSrc),
    '测试结果区跟随顶部模型（5.1.4 去掉了结果区自己的下拉）')
  // 5.2.1：测试结果 = 一个模型一张表（一条记录一行），勾选后可应用/删除
  ok(/id="btn-bench-del"/.test(htmlSrc) && /id="btn-bench-apply-rec"/.test(htmlSrc) && /id="bench-records-count"/.test(htmlSrc),
    '测试结果区有「应用选中参数 / 删除选中」（5.2.1 一个模型一张表）')
  ok(!/id="bench-result-sel"/.test(htmlSrc) && /renderBenchRecordsTable/.test(appSrc) && /api\/bench\/records/.test(appSrc),
    '结果区不再按「每次运行」切换，改成一张记录表（5.2.1）')
  ok(/api\/bench\/measure-current/.test(appSrc) && /measure-current/.test(mainSrc0),
    '改参数后 GUI 与后端都接了「实测当前资源占用」（5.2.0）')
  ok(/export function deleteRecords/.test(benchSrc) && /bench\.deleteRecords/.test(mainSrc0) && /export function listRecords/.test(benchSrc),
    '后端按记录存/删（每模型一个记录文件，5.2.1）')
  // 本地插件只装在生产树里；发布仓库（launcher-dev）没有 data\profiles —— 没有就跳过这组
  const tasksPath = join(here, '..', 'data', 'profiles', 'web', 'dsh-tasks', 'lib', 'index.js')
  if (existsSync(tasksPath)) {
    const tasksSrc = readFileSync(tasksPath, 'utf8')
    ok(/current\?\.vramPeakMiB/.test(tasksSrc) && /launcherVram\b/.test(tasksSrc),
      'dsh-tasks 门禁优先读实测 current 值（5.2.0「插件直接读这个数」）')
  }
  // 5.1.4：MTP 开关 + 上下文上限可自定义 + 资源告警横幅
  ok(/id="mp-mtp"/.test(htmlSrc) && /id="mp-ctx-custom"/.test(htmlSrc), '模型页有 MTP 开关与自定义上下文上限输入')
  ok(/id="resmon-banner"/.test(htmlSrc) && /resmonBanner|renderResMonBanner/.test(appSrc), 'GUI 有显存/内存告警横幅')
  // 5.1.5：MoE 下拉要有「自动」档（用户要求）
  ok(/const autoBase = autoMoeLayers\(modelArg\)/.test(coreSrc0), 'bump 从实际生效值起算（否则 +1 会被 auto 值吃掉、来回重启不收敛）')
  ok(/COMMON_CTX/.test(appSrc) && /value="custom">自定义…/.test(appSrc), '上下文档位有常用 K 档 + 自定义手填（5.1.6）')
  ok(/<option value="auto">自动/.test(htmlSrc), '模型页 MoE 下拉有「自动（显存超 95% 卸专家层）」选项')
  ok(/id="res-gpu-bar"/.test(htmlSrc) && /id="res-mem-bar"/.test(htmlSrc),
    '模型页有显存/内存占用条')
  ok(/api\/bench\/start/.test(appSrc) && /api\/bench\/events/.test(appSrc),
    'GUI 接了 bench 启动接口与 SSE 事件')
  // 5.1.1：router-box 容器已随模型卡片一起移除（上一行已断言不存在）

  // (i) A：声明给 Harness 的上下文必须 = 服务器**实际**用的值，不能是「按配置算出来的值」。
  // 真实事故（2026-10-03）：配置算出 180224、服务器实际 114688，Harness 塞满 11 万 token 后
  // 每个请求都被 llama-server 拒（exceeds the available context size），本地会话直接卡死。
  const coreSrc = readFileSync(join(here, '..', 'server', 'core.mjs'), 'utf8')
  const runFile = join(FIXTURE, 'logs', 'llm-run.json')
  mkdirSync(join(FIXTURE, 'logs'), { recursive: true })
  writeFileSync(runFile, JSON.stringify({ pid: process.pid, ctx: 12345, router: false, kvQuant: 'f16' }))
  ok(core.runningLlmRun()?.ctx === 12345, '实际启动记录读得到（pid 还活着）')
  ok(core.effectiveCtx() === 12345, '服务在跑 → 用实际上下文，不用配置值')
  writeFileSync(runFile, JSON.stringify({ pid: 999999, ctx: 12345 }))
  ok(core.runningLlmRun() === null, 'pid 已死的启动记录作废（不当成在跑）')
  ok(core.effectiveCtx() === core.resolveCtx(), '没有运行记录 → 回落按配置计算')
  ok(/const ctx = effectiveCtx\(\)/.test(coreSrc), 'syncSettings 走 effectiveCtx（不再直接 resolveCtx）')
  // 2026-12-20：用户指定的默认模型不能被启动器重置回 Auto
  ok(typeof core.shouldSeedAutoDefault === 'function', '默认模型补种逻辑抽成可测函数')
  ok(core.shouldSeedAutoDefault({ hasDefault: false, danglingLocal: false, firstProfileSync: true }) === true,
    '首次接管 profile（还没有 llm-pi-ai）且缺默认模型 → 补 auto/auto')
  ok(core.shouldSeedAutoDefault({ hasDefault: false, danglingLocal: false, firstProfileSync: false }) === false,
    '已有 llm-pi-ai 却缺默认模型 → 视为用户选了内置默认，不补 auto（修「指定模型又被重置」）')
  ok(core.shouldSeedAutoDefault({ hasDefault: true, danglingLocal: false, firstProfileSync: false }) === false,
    '已有默认模型 → 不改')
  ok(core.shouldSeedAutoDefault({ hasDefault: true, danglingLocal: true, firstProfileSync: false }) === true,
    '默认模型指向已删除的本地模型 → 补 auto 兜底')
  ok(/shouldSeedAutoDefault\(\{ hasDefault, danglingLocal, firstProfileSync \}\)/.test(coreSrc),
    'syncSettings 用 shouldSeedAutoDefault 决定是否补 auto/auto')
  ok(/writeLlmRun\(\{/.test(svcSrc), 'startLlm 落盘实际启动参数')
  ok(/clearLlmRun\(\)/.test(svcSrc), '停止/退出时清掉运行记录')
  writeFileSync(runFile, '')

  // (j) B+C：router 模式逐模型算上下文 + preset.ini + autoload
  // fixture 里放两个假 gguf（不同大小），验证逐模型上下文不同
  const fModels = join(FIXTURE, 'models')
  mkdirSync(fModels, { recursive: true })
  const gguf1 = join(fModels, 'TestModel-A.gguf')
  const gguf2 = join(fModels, 'TestModel-B.gguf')
  if (!existsSync(gguf1)) { writeFileSync(gguf1, Buffer.alloc(10 * 1024 * 1024)) }  // 10MB
  if (!existsSync(gguf2)) { writeFileSync(gguf2, Buffer.alloc(20 * 1024 * 1024)) }  // 20MB
  const preset = core.buildLlmPreset()
  ok(preset.file.endsWith('preset.ini'), 'preset.ini 生成在 models 目录')
  ok(Array.isArray(preset.models) && preset.models.length >= 1, 'preset 含至少 1 个模型')
  const presetTxt = readFileSync(preset.file, 'utf8')
  ok(presetTxt.startsWith('[*]'), 'preset 以 [*] 默认节开头')
  ok(presetTxt.includes('ctx-size = 0'), '[*] 默认 ctx=0（模型原生）')
  for (const m of preset.models) {
    ok(presetTxt.includes(`[${m.name}]`), `preset 有节 [${m.name}]`)
    ok(presetTxt.includes(`ctx-size = ${m.ctx}`), `节 [${m.name}] 有 ctx-size = ${m.ctx}`)
  }
  // 每个模型都有自己的 ctx（逐模型算，不是全局统一——真实 gguf 下不同体积会算出不同值）
  if (preset.models.length >= 2) {
    ok(preset.models.every(m => Number.isInteger(m.ctx) && m.ctx >= 8192), '每个模型都有独立 ctx（逐模型而非全局统一）')
  }
  ok(/buildLlmPreset\(\)/.test(svcSrc), 'startLlm 调用 buildLlmPreset')
  ok(/--models-preset/.test(svcSrc), 'startLlm 传 --models-preset')
  ok(/--models-autoload/.test(svcSrc), 'startLlm 传 --models-autoload')
  // syncSettings router 模式逐模型 contextWindow
  ok(/ctxForModel\(p\)/.test(coreSrc), 'syncSettings router 模式用 ctxForModel 逐模型算')

  // (j2) 4.5：按模型挂视觉投影器（mmproj）——router 模式不能全局挂，改由 preset 逐模型节携带
  const fMmproj = join(FIXTURE, 'mmproj')
  mkdirSync(fMmproj, { recursive: true })
  writeFileSync(join(fMmproj, 'TestModel-A-mmproj-F16.gguf'), Buffer.alloc(1024))
  ok(core.mmprojFor(gguf1) !== null, 'mmprojFor：文件名前缀对得上的模型 → 找到投影器')
  ok(core.mmprojFor(gguf2) === null, 'mmprojFor：没配投影器的模型 → null（不能错挂）')
  const preset2 = core.buildLlmPreset()
  const tx2 = readFileSync(preset2.file, 'utf8')
  const secA = tx2.split('[TestModel-A]')[1]?.split('\n[')[0] ?? ''
  const secB = tx2.split('[TestModel-B]')[1]?.split('\n[')[0] ?? ''
  ok(/mmproj = /.test(secA) && secA.includes('TestModel-A-mmproj-F16.gguf'), 'preset 只在配了投影器的节里写 mmproj')
  ok(!/mmproj/.test(secB), 'preset 不给没配投影器的模型写 mmproj')
  ok(secA.includes('/') && !secA.includes('mmproj = ' + 'D:\\'), 'preset 里的路径用正斜杠（反斜杠有被当转义的风险）')
  ok(/mmprojFor\(p\) !== null/.test(coreSrc), 'syncSettings 逐模型声明图像输入能力')
  ok(/!router && mmproj/.test(svcSrc), 'router 模式不传全局 --mmproj（会强加给目录里所有模型）')
  ok(/mmprojFor.*?syncSettings/.test(svcSrc), 'services.mjs 从 core.mjs 导入了 mmprojFor')
  // 4.5.2：视觉声明键名必须是 `input`——harness llm-pi-ai（openai-completions 路由）模型条目 schema 只认 input；
  // 写 inputModalities（llm-deepseek 时代遗留键）会被静默忽略 → 运行中的 dsh 把本地模型当纯文本，
  // 会话带图必 UNSUPPORTED_CONTENT（2026-10-06 定位，10-05 首轮 VL-8B 带图失败同根因）。
  ok(/input: \['text', 'image'\]/.test(coreSrc), 'syncSettings 用 `input` 键声明图像输入能力（llm-pi-ai 只认 input）')
  ok(!/inputModalities:/.test(coreSrc), 'syncSettings 不再写遗留键 inputModalities（会被 llm-pi-ai 忽略）')

  // (j4) 5.1.3：MTP 投机解码草稿头——与 mmproj 同约定（<ROOT>\mtp\mtp-<模型名>.gguf 精确匹配），
  // router 模式由 preset 逐模型节携带 spec-type/spec-draft-model，单模型模式走命令行。
  const fMtp = join(FIXTURE, 'mtp')
  mkdirSync(fMtp, { recursive: true })
  writeFileSync(join(fMtp, 'mtp-TestModel-A.gguf'), Buffer.alloc(1024))
  // 干扰项：名字前缀对得上但不是精确匹配的草稿头（另一量化档），不能误挂
  writeFileSync(join(fMtp, 'mtp-TestModel-A-BF16.gguf'), Buffer.alloc(1024))
  ok(core.mtpFor(gguf1) !== null && core.mtpFor(gguf1).endsWith('mtp-TestModel-A.gguf'),
    'mtpFor：精确匹配的草稿头 → 找到（且不被近似名干扰）')
  ok(core.mtpFor(gguf2) === null, 'mtpFor：没配草稿头的模型 → null（不能错挂）')
  const preset3 = core.buildLlmPreset()
  const tx3 = readFileSync(preset3.file, 'utf8')
  const secM = tx3.split('[TestModel-A]')[1]?.split('\n[')[0] ?? ''
  const secN = tx3.split('[TestModel-B]')[1]?.split('\n[')[0] ?? ''
  ok(/spec-type = draft-mtp/.test(secM) && secM.includes('mtp-TestModel-A.gguf'),
    'preset 在配了草稿头的节里写 spec-type/spec-draft-model')
  ok(!/spec-type|spec-draft-model/.test(secN), 'preset 不给没配草稿头的模型写 spec 键')
  ok(secM.includes('/') && !secM.includes('spec-draft-model = ' + 'D:\\'), 'preset 里草稿头路径用正斜杠（反斜杠有被当转义的风险）')
  ok(/!router && mtp/.test(svcSrc), 'router 模式不传全局 --spec-draft-model（逐模型 preset 才生效）')
  ok(/--spec-type', 'draft-mtp'/.test(svcSrc), '单模型模式传 --spec-type draft-mtp --spec-draft-model')
  ok(/mtpFor.*?syncSettings/.test(svcSrc), 'services.mjs 从 core.mjs 导入了 mtpFor')
  // 5.1.4：MTP 总开关也要导入（关掉加速时连草稿头都不挂）
  ok(/mtpEnabled/.test(svcSrc.slice(0, svcSrc.indexOf('export async function startLlm'))), 'services.mjs 导入了 mtpEnabled')

  // (j3) 4.5.22：LLM_CTX_CAP 上下文硬顶（用户要求把自动算出的 311296 压到 262144）
  await api('PUT', '/api/config', { LLM_CTX_CAP: '16384' })
  ok(core.ctxForModel(gguf1) === 16384, 'ctxForModel 受 LLM_CTX_CAP 硬顶约束')
  ok(core.resolveCtx() <= 16384, 'resolveCtx 同样受 LLM_CTX_CAP 约束')
  const presetCap = core.buildLlmPreset()
  ok(readFileSync(presetCap.file, 'utf8').includes('ctx-size = 16384'), 'preset.ini 写入的是硬顶后的上下文')
  await api('PUT', '/api/config', { LLM_CTX_CAP: '' })
  ok(core.ctxForModel(gguf1) > 16384, '清空 LLM_CTX_CAP 后恢复自动（不再被硬顶）')

  // 漏 import 的坑（2026-10-03 实测踩到）：main.mjs 的 listModels() 用了 ctxForModel，
  // 但没从 core.mjs 导入 → try/catch 把 ReferenceError 吞掉 → /api/models 的 ctx 全是 null
  // （模型页因此不显示各模型上下文）。静态 + 接口双重断言，避免再犯。
  const mainSrcJ = readFileSync(join(here, '..', 'server', 'main.mjs'), 'utf8')
  const coreImportBlock = mainSrcJ.split("from './core.mjs'")[0]
  ok(/ctxForModel/.test(coreImportBlock), 'main.mjs 从 core.mjs 导入了 ctxForModel')
  const modelsRes = await api('GET', '/api/models')
  ok(modelsRes.status === 200 && Array.isArray(modelsRes.data) && modelsRes.data.length >= 2,
    'GET /api/models 返回模型列表')
  ok(modelsRes.data.every(m => Number.isInteger(m.ctx) && m.ctx > 0),
    'GET /api/models 每个模型都带 ctx（不是 null —— 漏 import 会全 null）')

  // (k) D：Auto 兜底看门狗——本地模型挂掉 >30s 自动切会话到云端
  ok(/startWatchdog/.test(svcSrc), 'services.mjs 有 startWatchdog')
  ok(/stopWatchdog/.test(svcSrc), 'services.mjs 有 stopWatchdog')
  ok(/setInterval\(/.test(svcSrc) && /10000\)/.test(svcSrc), '看门狗每 10 秒检查一次')
  ok(/Date\.now\(\) - lastLocalDownAt < 30000/.test(svcSrc), '本地挂掉 >30s 才切')
  const mainSrc = readFileSync(join(here, '..', 'server', 'main.mjs'), 'utf8')
  ok(/services\.startWatchdog\(\)/.test(mainSrc), 'main.mjs 在服务启动时启动看门狗')

  // (l) 4.4.3：profile 去重回补 + router 自动默认 + 模型测试页移除
  ok(/doc = doc\.filter\(/.test(coreSrc), 'patchProfileEntries 用 filter 去重（不再累积重复条目）')
  ok(!/只改最后一条/.test(coreSrc), '旧的 last-wins 实现已移除')
  ok(/if \(raw === '1'\) return true/.test(coreSrc) && /listGgufNames\(\)\.length > 0/.test(coreSrc),
    'LLM_ROUTER 留空 = 自动（有 gguf 就开 router）')
  const html433 = readFileSync(join(here, '..', 'gui', 'index.html'), 'utf8')
  const app433 = readFileSync(join(here, '..', 'gui', 'app.js'), 'utf8')
  ok(!/page-chat/.test(html433), '「模型测试」页已从 index.html 移除')
  ok(!/sendChat|chatHistory|chat-log/.test(app433), '「模型测试」页的 JS 已移除')
  ok(/name="LLM_ROUTER"/.test(html433) && /自动（有本地模型就开/.test(html433), '设置页 LLM_ROUTER 有「自动」选项')
  // routerModels 解析（实测 llama.cpp 返回 { data: [...] }，status 是对象）
  ok(/Array\.isArray\(r\.body\.data\)/.test(svcSrc), 'routerModels 兼容 llama.cpp 的 { data: [...] } 格式')
  ok(/m\.status\.value/.test(svcSrc), 'routerModels 读取 status.value（对象而非字符串）')

  // (m) 5.0.1：模型页的下载任务区已按用户要求移除，只留导航徽标；视觉 token 保留
  const css444 = readFileSync(join(here, '..', 'gui', 'styles.css'), 'utf8')
  ok(!/id="downloads-list"/.test(html433) && !/id="downloads-section"/.test(html433), '模型页不再有下载任务容器（5.0.1 移除）')
  ok(/id="nav-dl-badge"/.test(html433), '导航仍有下载徽标 #nav-dl-badge')
  ok(/loadDownloadBars\(\)/.test(app433), '启动时仍会恢复下载任务状态（徽标计数用）')
  ok(/--radius-lg:/.test(css444) && /--fs-md:/.test(css444) && /--mono:/.test(css444), '样式表有统一设计 token（圆角/字号/等宽）')
  ok(/--danger: var\(--red\)/.test(css444) && /--warn: var\(--yellow\)/.test(css444), '--danger/--warn 已正式定义（不再靠 fallback）')
  ok(!/\.chat-bubble/.test(css444), '已删除作废的模型测试页样式')
  ok(/\.form-row > label:first-child \{ white-space: nowrap/.test(css444), '设置页首个标签不换行（修竖排挤压）')

  // (n) 4.4.5：下载任务账本持久化——重启后未完成的任务要能恢复成「已暂停（可续传）」
  const dlMod = await import(pathToFileURL(join(here, '..', 'server', 'downloads.mjs')).href)
  const dlStore = join(FIXTURE, 'logs', 'downloads.json')
  mkdirSync(join(FIXTURE, 'logs'), { recursive: true })
  writeFileSync(dlStore, JSON.stringify([
    { id: 'dl-7', label: 'resume-me', url: 'https://example.com/a.gguf', dest: join(FIXTURE, 'models', 'a.gguf'), state: 'running', downloaded: 1234, total: 999999 },
    { id: 'dl-8', label: 'already-done', url: 'https://example.com/b.gguf', dest: join(FIXTURE, 'models', 'b.gguf'), state: 'done', downloaded: 10, total: 10 },
  ]), 'utf8')
  const restoredCount = dlMod.restoreTasks()
  ok(restoredCount === 1, '启动时只恢复未结束的任务（done 的跳过）')
  const restoredTask = dlMod.taskList().find(t => t.id === 'dl-7')
  ok(restoredTask?.state === 'paused', '重启前 running 的任务恢复为 paused（可续传）')
  ok(restoredTask?.url === 'https://example.com/a.gguf' && restoredTask?.downloaded === 1234,
    '恢复的任务保留 url 与已下载字节数（续传要用）')
  ok(!dlMod.taskList().some(t => t.id === 'dl-8'), '已完成任务不进入恢复列表')
  ok(/restoreTasks\(\)/.test(mainSrc), 'main.mjs 启动时调用 restoreTasks')
  ok(/state: 'paused'/.test(readFileSync(join(here, '..', 'server', 'downloads.mjs'), 'utf8')), '后端恢复任务时置为 paused（可续传）')
  ok(/function emit\(t\)/.test(readFileSync(join(here, '..', 'server', 'downloads.mjs'), 'utf8')), 'downloads.mjs 非 running 状态统一落盘')
  try { rmSync(dlStore, { force: true }) } catch { /* 忽略 */ }

  // (o) 4.4.6：router 模式不能传全局 --ctx-size（命令行优先级高于 preset.ini，
  //     会把逐模型的 ctx-size 全部覆盖掉；实测加了全局 262144 后，preset 写 65536 的
  //     Q8_0 也变成 262144，大模型会把 KV 撑爆）。
  const svcSrc446 = readFileSync(join(here, '..', 'server', 'services.mjs'), 'utf8')
  ok(/if \(!router\) args\.push\('--ctx-size'/.test(svcSrc446), 'router 模式不传全局 --ctx-size（逐模型 preset 才生效）')
  ok(!/'--ctx-size', String\(ctx\)/.test(svcSrc446) || /if \(!router\) args\.push\('--ctx-size', String\(ctx\)\)/.test(svcSrc446),
    '单模型模式仍显式给 -c（不给会用模型原生上限，KV 吃满显存）')

  // (p) 4.4.7：KV 预算要同时受「固定余量」和「显卡占用上限」约束（防 97.9% 那种贴顶占用）
  // 2026-11-01 用户拍板把上限从 95% 降到 90%（35B 在 95% 时整卡只剩 507MiB），断言跟着改。
  ok(/const VRAM_USAGE_RATIO = 0\.92/.test(coreSrc), '定义显存占用上限 92%')
  ok(/function kvBudgetFor\(/.test(coreSrc), 'KV 预算抽成单一真相源 kvBudgetFor()')
  ok(/Math\.min\(byMargin, byRatio\)/.test(coreSrc), 'KV 预算取「固定余量」与「95% 上限」中的更小者')
  const budgetCalls = (coreSrc.match(/kvBudgetFor\(totalVram, modelVramMiB\)/g) || []).length
  ok(budgetCalls >= 2, '单模型(resolveCtx)与逐模型(ctxForModel)共用同一预算函数')

  // 复位：router 关掉，避免影响后续
  await api('PUT', '/api/config', { LLM_ROUTER: '0', LLM_KV_QUANT: '' })
}

  // (r) 4.5.3：restartDsh 默认不打开浏览器标签页（用户反复被多开标签页烦到）
  // 断言 restartDsh 传 --no-open；且不再出现 `?? cfg.OPEN_BROWSER` 这种"默认打开"写法。
  // 2026-10-04 踩过的坑：旧写法 `openBrowser ?? cfg.OPEN_BROWSER === '1'` 把 restart
  // 的 openBrowser 默认为 true（首次启动也开），用户说「你重启一次就多一个标签页」。
  const svcSrc453 = readFileSync(join(here, '..', 'server', 'services.mjs'), 'utf8')
  ok(/restartDsh/.test(svcSrc453) && /openBrowser: openBrowser === true/.test(svcSrc453),
    'restartDsh 默认 openBrowser=false（不再无差别开浏览器）')
  ok(!/openBrowser \?\? cfg\.OPEN_BROWSER/.test(svcSrc453),
    '无 `openBrowser ?? cfg.OPEN_BROWSER`（旧写法会把 restart 默认设为 true）')

// ---------- 15. 6.x Basalt 引擎接入 ----------
{
  const coreB = await import(pathToFileURL(join(here, '..', 'server', 'core.mjs')).href)
  const svcB = readFileSync(join(here, '..', 'server', 'services.mjs'), 'utf8')
  const benchB = readFileSync(join(here, '..', 'server', 'bench.mjs'), 'utf8')
  const guiB = readFileSync(join(here, '..', 'gui', 'app.js'), 'utf8')
  ok(typeof coreB.basaltInstalled === 'function' && typeof coreB.basaltConfig === 'function', 'Basalt 引擎辅助函数已导出')
  ok(coreB.basaltNativeContext('Qwen4-35B-A3B-abliterated-NVFP4') === 1048576, 'Basalt：Qwen4 原生上下文上限 1M')
  ok(coreB.basaltNativeContext('Huihui-Qwen3.8-27B-abliterated-NVFP4') === 262144, 'Basalt：Qwen3.8-27B 上限 256K')
  ok(coreB.basaltKvFor('Huihui-Qwen3.8-27B-abliterated') === 'int8' && coreB.basaltKvFor('Gemma-4-31B') === '',
    'Basalt KV：支持 int8 的族用 int8，其余留给模型默认')
  ok(coreB.basaltVisionMode('Qwen4-35B-A3B') === 'dynamic' && coreB.basaltVisionMode('ERNIE-5.5-Flash') === '',
    'Basalt 视觉：支持族 dynamic，ERNIE 不算')
  ok(/if \(llmEngine\(\) === 'basalt'\) return startLlmBasalt\(cfg\)/.test(svcB), 'startLlm 按 LLM_ENGINE=basalt 走 Basalt 启动')
  ok(/TASKKILL, \['\/PID', String\(pid\), '\/T', '\/F'\]/.test(svcB), 'Basalt 停止走整棵进程树 taskkill（防 python 服务成孤儿）')
  ok(/local-basalt/.test(svcB) || /local-basalt/.test(readFileSync(join(here, '..', 'server', 'core.mjs'), 'utf8')), 'Harness 里挂了 local-basalt provider')
  ok(/engineId === 'basalt'/.test(benchB) && /id: 'basalt'/.test(benchB), 'bench 有 Basalt 适配器')
  ok(/s\.startsWith\('basalt:'\)/.test(guiB), 'GUI 识别 basalt: 模型引用')

  // 临时放一个假 .basalt 文件验证配置生成（不启动引擎）
  const bdir = join(FIXTURE, 'models', 'basalt')
  mkdirSync(bdir, { recursive: true })
  const bname = 'Fake-Qwen4-35B-A3B-Test.basalt'
  writeFileSync(join(bdir, bname), 'x')
  await api('PUT', '/api/config', { LLM_ENGINE: 'basalt', BASALT_MODEL: 'Fake-Qwen4-35B-A3B-Test', LLM_CTX: 'auto', LLM_CTX_CAP: '1048576' })
  ok(coreB.basaltInstalled() === false, 'fixture 里没有 Basalt 引擎 → 不误报已安装')
  ok(coreB.basaltModelList().some(m => m.id === 'Fake-Qwen4-35B-A3B-Test'), 'basaltModelList 能发现 models\\basalt\\*.basalt')
  const bc = coreB.basaltConfig()
  ok(bc.version === 2 && bc.models?.[0]?.alias === 'Fake-Qwen4-35B-A3B-Test' && bc.models[0]['max-context'] === 1048576,
    'basaltConfig：version 2，当前模型排第一，max-context 按模型族上限 1M')
  ok(bc.server?.port === 3998 && bc.server?.host === '127.0.0.1', 'basaltConfig：server 端口/地址跟 launcher.env 一致')
  const coreSrcB = readFileSync(join(here, '..', 'server', 'core.mjs'), 'utf8')
  ok(coreSrcB.includes("reasoningEfforts: { off: 'none', low: 'low', high: 'high', max: 'max' }")
    && /localBasalt = \{[\s\S]*?reasoning: 'low'/.test(coreSrcB),
    'Harness local-basalt 声明推理等级（off→none / low / high / max），默认 low')
  await api('PUT', '/api/config', { BASALT_RESIDENT_BUDGET_GIB: '15', BASALT_RAM_RESERVE_MIB: '1024' })
  const bcBudget = coreB.basaltConfig()
  ok(bcBudget.models?.[0]?.['resident-budget-gib'] === 15 && bcBudget.models?.[0]?.['ram-reserve-mib'] === 1024,
    'basaltConfig：透传 resident-budget-gib / ram-reserve-mib')
  await api('PUT', '/api/config', { BASALT_RESIDENT_BUDGET_GIB: '', BASALT_RAM_RESERVE_MIB: '' })
  await api('PUT', '/api/config', { BASALT_REASONING_EFFORT: 'low' })
  const bcReasoning = coreB.basaltConfig()
  ok(bcReasoning.models?.[0]?.['reasoning-effort'] === 'low', 'basaltConfig：透传 BASALT_REASONING_EFFORT → reasoning-effort')
  await api('PUT', '/api/config', { BASALT_REASONING_EFFORT: '' })
  ok(coreB.basaltConfig().models?.[0]?.['reasoning-effort'] === undefined, 'basaltConfig：BASALT_REASONING_EFFORT 留空时不写 reasoning-effort（用模型默认）')
  ok(coreB.resolveCtx() === 1048576, 'LLM_ENGINE=basalt 时 resolveCtx 用模型族上限')
  rmSync(join(bdir, bname), { force: true })
  await api('PUT', '/api/config', { LLM_ENGINE: '', BASALT_MODEL: '' })
}
console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
step(`RESULT ${passed} passed / ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
