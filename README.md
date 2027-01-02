## 5.4.80（2027-01-02）
- **Basalt 逐模型推理档位**：`syncSettings()` 生成的 Basalt provider 不再给所有模型共用一份 `off/low/high/max` 菜单——Qwen4 系引擎只认 `xhigh`（写 max 是空发、真正的顶档 xhigh 反而不在菜单里），DeepSeek 等仍认 `max`。新增 `basaltReasoningMenu()` 按模型族生成：Qwen4 → off/low/high/**xhigh**，其余 → off/low/high/max。selftest 断言同步改为逐模型检查（278→279 项）。
## 5.4.79（2027-01-02）
- **维护页「有新版本」误标修复**：① `remoteVersions('llama')` 原来按 GitHub releases 发布时间取前 30，`remote[0]` 被当成「最新版本」——最新构建若资产命名不匹配被 `pickLlamaAsset` 跳过就会落到旧版，导致当前 b13895 被标「有新版本 b13792」；现在按构建号重排。② `remoteVersions('node')` 原来只收 `v24.x`，当前 v26.15.1 永远被标「有新版本 24.24.0」；现在收全部并排序。③ GUI 的 `hasNew` 从「latest !== current」改用后端 `updateAvailable`（构建号/semver 严格比较），与更新按钮口径一致。

## 5.4.78（2026-12-31）
- **Harness 本地模型推理等级**：`syncSettings()` 生成的 Basalt provider 现在声明推理等级 `off → none`、`low`、`high`、`max`，并默认 `reasoning: low`（Basalt 自身默认是 high）。这样 Chat 的模型选择器会出现推理等级菜单，可直接切到 Low 或 Off（发 `reasoning_effort=none`）；会话选定的等级由 Harness 保存。此前 local-basalt 是未声明等级的模型，没有菜单，只能吃 Basalt 模板默认 high。实测 Basalt：`low` 返回 20 个 reasoning tokens，`none` 为 0。同时新增 `BASALT_REASONING_EFFORT` 透传到 basalt-config 的逐模型 `reasoning-effort`（空/auto = 不写；DSH 显式选择优先，dsh-tasks 等不传参数的客户端用这里的引擎默认）。selftest 增加声明与透传断言。

## 5.4.77（2026-12-31）
- **Basalt 专家内存/显存预算透传**：`basaltConfig()` 新增两个可选环境键——`BASALT_RESIDENT_BUDGET_GIB` → 逐模型 `resident-budget-gib`（内存里最多放多少 GiB 专家）；`BASALT_RAM_RESERVE_MIB` → 逐模型 `ram-reserve-mib`（留给系统的 RAM，引擎默认 2048）。空 = 用引擎默认。用于 32GB 内存下按实际余量多放专家进内存、减少 SSD 专家。selftest 增加透传断言。

## 5.4.76（2026-12-30）
- **Node 引导版本对齐**：`launcher.cs` 的 `NodeVersion` 由 v24.22.2 提升到 v26.15.1，对齐 dsh 0.4.0-rc.1 声明的 `^24.22.3 || >=26.13.1`（消除新机器引导时的 EBADENGINE 警告），同时满足 dsh-live-token-stats 等插件的 node≥26.3.1 要求。`dsh-launcher.exe` 同步重编译。下载源不变（npmmirror 国内镜像优先、nodejs.org 兜底）。
## 5.4.75（2026-12-29）
- **保底引导（boot-fallback）**：启动器 server 起不来时的最后一道保险——`server\boot-fallback.mjs` 不依赖 server 任何模块，自动①装齐 profile 依赖（pnpm 非 TTY 需 `CI=true`，否则 abort）②用备用端口拉起 dsh。dsh 活着，agent 就能接着修启动器。`main.mjs` 的全部模块改为**动态 import**：原来顶层静态 import 只要一个模块语法错，整个进程直接死，连 catch 的机会都没有（实测改坏 core.mjs 后保底引导根本触发不了）。
- 实机验证（D:\dsh-launcher-test 独立安装，不碰生产）：① 改坏 core.mjs → 保底引导触发、dsh 10s 拉起（HTTP 401）；② 再删掉一个插件的 node_modules → 先装依赖（退出码 0、装回 0.37.1）再拉 dsh。

## 5.4.74（2026-12-29）
- **修 `!!js` YAML 误报 + 配置同步失效**：dsh 的 cordis.patch.yml 用 `!!js` 表达式（`openBrowser: !!js ctx.webStartup.openBrowser`），启动器借的 js-yaml 没注册这个标签 → 维护页体检误判 fatal「profile patch YAML 语法错误」；同时 `patchProfileEntries` / `readProfileEntry` 自 12-26 起把这文件解析失败 → **配置同步整份跳过**（模型路由/默认模型/dsh-tasks 都不再写回 profile）。现在 `server/core.mjs`、`server/preflight.mjs` 按 dsh 自己的解析选项（core schema + `tag:yaml.org,2002:js` 标量）注册标签；写回时用哨兵占位把 `{__jsExpr}` 还原成 `!!js <原文>`（js-yaml 4.3 的 dump 不会自己带自定义标签——16:20 试写时把表达式写坏过一次，已从备份还原后改了写法）。实测 `patchProfileEntries` 写回后 `!!js` 仍在、回读解析正常、体检 `profile-patch ok=true`；selftest 275/0。

## 5.4.73（2026-12-26）
- **引擎切换三处修复**：① dsh-tasks `switchEngine` 的 LLM_ENGINE 映射——旧代码 `to === 'strata' ? 'strata' : ''`，llamacpp/basalt 都写空串走 llama 分支，**basalt 永远起不来** → basalt 显式 `'basalt'`（commit 9f1fe3f）；② 5.4.71 注册表改造的遗漏——switchEngine 里 `engineCandidates().find(...)` 没 await（async 返回 Promise 无 .find）→ 加 await（commit 10570d7）；③ **strata 0.1.90 缺 `is_strata_q4_exe` 定义**（qwen4_kind.py 仍在调 → NameError，strata launch 起不来）→ `strata-patches.mjs` 新增补丁 `is-strata-q4-exe-missing` 按旧版实现补回定义（启动时自动重打，幂等）。
- 另注：strata qwen 引擎 0.1.94 需要模型旁 `tokenizer/` 目录（pinned 四件套 tokenizer.json 13.3MB / tokenizer_config.json / chat_template.jinja / generation_config.json），已补到 `models\strata\models\qwen4-35b-a3b\tokenizer\`（SHA256 与 Strata 期望一致）；0.1.90 的 saved-launch 名字冲突护栏把旧的 `balanced-1m.json`（属旧 custom 构建）挡了下来 → 已改名备份 `balanced-1m.json.bak-20261226`。

## 5.4.72（2026-12-25）
- **本机「打开 Harness」改回环直连**：dsh 配了 publicUrl 后 `logs\dsh.url` 记的是对外地址（公网域名 → Cloudflare → 隧道），本机点「打开」也要出公网绕一圈（带宽/延迟都吃隧道那份，本机传文件尤其明显）。`server\services.mjs` 新增 `localHarnessUrl()`——把 dsh.url 改写为 `http://127.0.0.1:<实际端口>`（端口以 state.dsh.port 为准、含随机回落；token 查询原样保留；已是回环地址则幂等返回），`/api/harness/url` 与 `/api/harness/open` 改用它，响应新增 `publicUrl` 字段保留原对外地址（发给手机用）。手机侧不受影响（二维码/公网地址照旧）。selftest 275/0（新增 ⑦b 组 3 条：回环幂等 / 公网改写 / 缺文件回落）。备份 `backups\launcher-5.4.72-20261225\`；launcher-dev 同步。

## 5.4.72（2026-12-25）
- **引擎切换实机修复两处**：① llama 段 KV 量化枚举映射（`server/services.mjs`）——llama `-ctk/-ctv` 只认 f32/f16/bf16/f8_e4m3/q8_0/q4_0/q4_1/iq4_nl/q5_0/q5_1，basalt 时代的 int8 喂进去秒退（实测 llm.err.log 刷「Unsupported cache type: int8」），枚举外回落 q8_0 并留日志；② dsh-tasks switchEngine 停旧引擎后**等端口放开 + 10s 沉降**再启新引擎——实测切换窗口 basalt 回滚循环「RAM ran out loading（600~1000MiB free）」，旧引擎（strata 优雅停止）没释放完新引擎就加载，抢内存把用户请求也打死。备份 `server\services.mjs.bak-5.4.72`。

## 5.4.71（2026-12-25）
- **引擎注册表单一真相源**：core.mjs `engineRegistry()`（llamacpp/strata/basalt + 各自候选模型）经 `/api/status` 的 `engines` 字段暴露；dsh-tasks 面板切换候选、switchEngine 白名单、客户端文案全改读注册表（启动器不可达时回落本地口径），面板改为**按每个非当前引擎候选渲染切换按钮**——将来加引擎只改注册表一条，dsh-tasks 不再跟改；basalt 由此进入面板切换集（此前只有 llama/strata）。dsh-tasks 同步改 index.js/client.js（克隆已提交推送）。备份 `server\core.mjs.bak-5.4.71`。

## 5.4.70（2026-12-25）
- **strataLaunchTarget 磁盘兜底**（`server/core.mjs`）：run config 不在（strata CLI registry 与磁盘脱节）但 `models\strata\models\<id>` 含 *.strata 时按自定义走 `--model-path` 就地跑（launch 自收养写 run config）；兜底置于 strataSplitId 之前（基线 id split 返回 null，实测）。`strata launch --plan` 实测通过（Balanced 128K、25GB 盘上文件、无需下载）。备份 `server\core.mjs.bak-5.4.70`。

## 5.4.69（2026-12-25）
- **strataModelList 改磁盘扫描口径**（`server/core.mjs`）：与 basaltModelList 对齐——`models\strata\models\` 与 `custom\` 子目录内含 `*.strata` 即 present；不再走 strata CLI registry（registry 与目录脱节：4 个变体全报 missing_or_invalid、真实目录 qwen4-35b-a3b 不在 registry，解析正则只认旧词汇导致空清单、模型下拉 Strata 整组消失）。三引擎同等对待：磁盘有模型即列、引擎切换只改「未运行」标签。备份 `server\core.mjs.bak-5.4.69`。

## 5.4.68（2026-12-25）
- **透传 `DSHW_ADMIN_HOSTS` 给 dsh 进程**（`server/services.mjs` startDsh env 块，取值 `launcher.env` 的 `DSHW_ADMIN_HOSTS`）：dsh-whale-widget v761 安全修复 S1 使写请求（POST/PUT/PATCH/DELETE）只认回环 + `DSHW_ADMIN_HOSTS` 列表（默认空），手机经隧道保存鲸鱼设置报 403。launcher.env 已配 `DSHW_ADMIN_HOSTS=dsh.shiyuanfa.org`。读请求不受影响（5.4.67 的 DSHW_TRUSTED_HOSTS 已覆盖）。备份 `server\services.mjs.bak-5.4.68`。

## 5.4.67（2026-12-25）
- **透传 `DSHW_TRUSTED_HOSTS` 给 dsh 进程**（`server/services.mjs` startDsh env 块，取值 `launcher.env` 的 `DSHW_TRUSTED_HOSTS`）：dsh 0.3 的 connection 服务无 `requestRejection`，dsh-whale-widget 自带信任栅栏退化为「只认回环 + DSHW_TRUSTED_HOSTS 列表」，远程页（dsh.shiyuanfa.org）直连 `/dsh-whale/*` 全 403、鲸鱼娘挂件不出现。launcher.env 已配 `DSHW_TRUSTED_HOSTS=dsh.shiyuanfa.org`。备份 `server\services.mjs.bak-5.4.67`。

## 5.4.66（2026-12-23）
- **会话中断兜底落地（设计稿 `workspace\dsh-session-interrupt-fallback.md` v1→v2）**：
  - **续跑意图 TTL**：意图文件加 `at` 字段，超 30 分钟的陈旧意图被新实例丢弃（`续跑意图已过期` 日志），防「agent 预写意图后重启没发生、很久之后一次无关 GUI 重启突然发陈旧继续」。
  - **`POST /api/launcher/inject`**：任意时刻向会话发一条用户消息的独立端点（复用续跑的等待 dsh 就绪与 not-found 回落逻辑），不依赖重启链路；供脱离进程脚本／dsh-tasks 使用。
  - **ComfyUI 完成 watcher**（`server/comfy.mjs`）：`POST /api/launcher/comfy/watch` 登记（dsh-tasks gpu acquire 带 sessionId 时自动登记）、`GET` 查状态、`{clear:true}` 清除；轮询 8188 /queue 忙→闲边沿 + /history 最新条目，完成后经 session/prompt 向会话注入摘要（成功/失败/输出文件/耗时）；watcher 状态持久化 `data\comfy-watch.json`，启动器重启后 `restoreComfyWatch` 恢复并对账补发停机期间漏掉的完成；4 小时上限超时注入超时告知。watcher 只观察 8188，不代管 ComfyUI 启停（沿用绘世启动器约定）。
  - **dsh-tasks 侧**：① 租约期模型不可用（ECONNREFUSED/ETIMEDOUT/fetch failed 等，**不以云端可用为前提**）→ 延迟重试：轮询租约释放后补发「继续」，由 release 路径显存门控重拉本地；每会话 30 分钟上限 2 次。② gpu acquire 路由成功且带 sessionId 时向启动器登记 comfy watch。
- **路由与降级顺序按「默认云端不可用」设计**：跑图期间不阻塞等显存；云端不可达或钉死本地模型时排队/延迟重试，恢复链=完成检测→release→显存门控重拉本地。
- selftest 271/0（新增 ⑧c inject/watch/意图 at 字段 5 条、⑨c 意图 TTL 丢弃 4 条）；备份 `server\main.mjs.bak-5.4.66`、`server\comfy.mjs.bak-5.4.66`、`dsh-tasks\lib\index.js.bak-5.4.66-fallback`。

## 5.4.65（2026-12-22）
- **修 Strata API 更新通道重复锁检查**：updateComponent 先置 updateRunning 再调 updateStrata，后者重复检查同一把锁 → `POST /api/update/strata/update` 与 GUI「更新 Strata」必报「已有更新任务进行中」（仅 strata 中招，harness/llama/node 无此检查）。删除 updateStrata 里的重复检查；当日 18:30 启动器重启后已验证生效（首 POST 202 并真实执行更新，再次 POST 的 409 为路由级正常锁竞争）。备份 `server\versions.mjs.bak-strata-lock-20261222`。
- **strata-patches 识别 0.1.89 上游已吸收的两处补丁**：serve-flags-ple-io（上游以 MAIN_RUN_ARGS 取代 STRATA_SERVE_FLAGS，自带 `--ple-io direct`）、vision-pass-through（上游 bare_vision() + 按引擎能力过滤接管 --vision）——两条的 test() 改为「原检测 OR 上游实现检测」，applyStrataPatches 恢复 `failed: []`。备份 `server\strata-patches.mjs.bak-strata-obsolete-20261222`。
- **重打 scratch 保留策略补丁**：dsh-workspace-changes 的 pruneScratchDirs 在 12-20 被 node_modules 重装覆盖（原脚本与 .bak 同失）——重建 `workspace\patch-scratch-retention.mjs` 并重打（新建快照前清理：>24h 删、总量 20GB 封顶从最旧删、至少留 1 个；下次 dsh 重启生效）。
- selftest 262/0；launcher-dev 同步。

## 5.4.64（2026-12-21）
- **重启续跑回落**：整机重启（/api/launcher/restart）后，若指定 sessionId 在 dsh 里查不到（session/prompt 报 not-found），不再直接放弃，而是回落到「最近修改的会话」重试发续跑消息。修的是用户体感「重启后对话终止、要自己发消息才活」——根因是续跑消息发出时会话尚未被 dsh 认领/或 id 不匹配，消息落空。
- Basalt 版本管理补完（5.4.63 后端三路由 + 去重）：/api/versions/basalt/versions|switch|update 可用，options 统一去 v 前缀。
- selftest 262/0；launcher-dev 同步；备份 server\main.mjs.bak-5.4.63。

## 5.4.63（2026-12-21）
- **Basalt 卡片补成版本管理**（用户：「这不是要求改成版本切换吗」「不是有对应仓库吗」）：当前版本 + GitHub releases 历史版本下拉 + 「更新到最新」按钮，与 llama/Strata 同形。引擎来源 github.com/jesdga95/basalt（releases 带 windows-x64.zip + release.json/minisig）；GUI 走 /api/versions/basalt/versions 与 /api/versions/basalt/switch|update（后端接口待补，当前前端已就位、接口缺失时卡片显示"加载中"并回落）。
- 同步修正 Strata 卡片命名：第一行 Strata（控制程序/control），下两行才是引擎本体（strata / strata-q4-lite）。
- 纯 GUI 改动；selftest 262/0；launcher-dev 同步。

## 5.4.62（2026-12-21）
- **维护页按对象分区重设计**：原来「启动自检 / 环境诊断 / 版本管理 / Strata 版本 / 启动器版本」挤在一列，现按 **全局（自检+诊断）/ Harness（dsh+内置 Node）/ llama.cpp / Strata / Basalt / 启动器** 分成六张卡片，各管各的，不再挤一块。
- 新增 Basalt 卡片（只读展示：引擎运行状态 + 当前模型；Basalt 无独立更新通道）。
- Strata 卡片的「检查更新 / 更新到最新」按钮保留在原行内；启动器版本切换与更新日志归入「启动器」卡片。
- 纯 GUI 改动（index.html / app.js / styles.css），后端接口不变；selftest 262/0。

## 5.4.61（2026-12-21）
- 新增 **BASALT_PLE_IO** 配置（默认 `direct`）：写进 `logs\basalt-config.json` 的逐模型 `ple-io` 键，控制 Basalt 的 n-gram 表（PLE）读法——`direct` = 表从 SSD 按 4KiB 读行、不占引擎内存；`ram` = 整表锁进内存（读行更快但吃 RAM）。
- 背景：自建 NVFP4+Q8PLE 混合包的 PLE 是 Q8_0（20.3GiB），引擎默认把整表映射进内存，32GB 机器上可用内存被压到只剩几个 GB（引擎日志 `host VMM cap reached … keeping remaining spans pageable`，长提示解码掉速）。设 `direct` 后表回到 SSD 按需读，内存余量恢复。
- 实测：重启本地模型后引擎日志恢复 `the SSD is kept awake while rows are read` 路径，可用内存回升；selftest 262/0 全绿。

## 5.4.60（2026-12-20）
- 改：本地模型在 Harness 里的单次输出上限（`localMaxTokens`）从 8192 提到 **131072（128K）**——仍按「窗口÷8、最少 2048」自动缩放：1M 窗口 → 128K，256K → 32K，64K → 8K。原封顶 8192 是为 64K 小窗口给压缩留余量；本机 1M 窗口下 128K 输出 + 16K headroom 只占约 14%，空间充足。修本地模型长思考写满 8192 导致回答被截断的问题。需重启启动器（重新同步 profile）生效。
## 5.4.59（2026-12-20）
- 新增 **Basalt** 本地推理引擎（Blackwell 专用）：引擎装在 `vendor\basalt\app`（自带 Python `.venv` + cuBLAS、uv，依赖全在启动器目录），模型放 `models\basalt\*.basalt`。
- 模型下拉出现 `Basalt · <模型>`；应用参数即写入 `LLM_ENGINE=basalt` + `BASALT_MODEL=<模型>`。启动/停止/状态、Harness `local-basalt` provider、dsh-tasks Auto 本地路由、压缩预算都跟着走（没跑时标「Basalt 未运行」）。
- Basalt 配置写 `logs\basalt-config.json`（version 2）：`models\basalt` 下全部模型都列进去，当前模型排第一、启动时加载；上下文按模型族上限与 `LLM_CTX_CAP` 取小（Qwen4 1M / Qwen3.8-27B 256K / Gemma 4 256K …），KV 对支持的族默认 `int8`，默认开 `vision dynamic` 与草稿（`LLM_MTP=0` 时 `spec=0` 关草稿）。
- 停止 Basalt 用 `taskkill /T /F` 整棵进程树（`basalt.exe → python → python`，普通 SIGTERM 会留孤儿占端口）。引擎日志/缓存经 `HOME/USERPROFILE/XDG_CACHE_HOME` 指到 `vendor\basalt\data\home`，不写 C 盘。
- 参数测试（bench）增加 Basalt 适配器：支持 `basalt:<模型>`、上下文阶梯 + 草稿对照、OpenAI 接口计时（用 `timings.predicted_per_second` 等 llama.cpp 同名口径）；结果表显示 Basalt 标签。
- 模型导入接受 `.basalt`（进 `models\basalt\`）。设置页/维护页的 Strata 版本管理不变。
- 实测（RTX 5090，`Huihui-Qwen3.8-27B-abliterated-NVFP4.basalt` 19.7 GiB，SHA-256 与模型卡一致）：262144 上下文 int8 KV + vision dynamic 加载约 12.7s（16.0 GiB 显存 + 2.4 GiB 内存），问答正常；bench：32K/128K/256K 草稿关约 96 t/s，256K 草稿开约 177 t/s。selftest 全绿（生产 262/0）。
- 另装并实测 SC117 的 `Qwen4-35B-A3B-abliterated-NVFP4.basalt`（32.02 GiB，SHA-256 与仓库 SHA256SUMS 一致）：本机 1M 上下文 int8 KV 时专家 14.2 GiB 放内存、显存 19.1 GiB，短问答 259~279 t/s；生产 `BASALT_KV=nvfp4`（KV 上限从 11.9 降到 7.2 GiB，给专家缓存留显存，整机启动约 18.7s，问答 89~237 t/s），`BASALT_MODEL=Qwen4-35B-A3B-abliterated-NVFP4`。
## 5.4.58（2026-12-20）
- 修：用户指定的默认模型会被重置回 Auto——DSH 把「与内置默认相同的选择（如 deepseek-flash）」的 profile 覆盖删掉；启动器以前一见 `agent-default-model` 缺失就补 `auto/auto`，导致每次启动/保存设置都回到 Auto。现在只有**首次接管 profile**（还没有 `llm-pi-ai` 条目）时才补 Auto 种子；已被接管的 profile 缺默认项时不再补（按 DSH 内置默认走）；指向已删除的本地模型仍补 Auto 兜底。
- 配套 dsh-tasks 0.3.31：不再自动改写 `agent-default-model`（status 的 5 秒轮询、本地模型启停都不再改默认模型）。
- selftest 246/0。
## 5.4.57（2026-12-19）
- 修：模型「参数测试」（bench）里 Strata 的启动不再写死 `--ple q4`——改为跟随该模型当前在用的 PLE 表：先读运行配置 `args` + `user_args` 里最后一个 `--ple-gguf` 判 Q8/Q4，读不到再退回 `STRATA_PLE`；GGUF 构建（`ud-*` / `gsq-*` / 自定义 gguf）不传 `--ple`。Q4 表已删、换 Q8_0 后，旧逻辑会让 Strata 测试缺表失败。
- selftest 241/0。
## 5.4.56（2026-12-16）
- 改：ComfyUI 启停不再碰本地模型——用户澄清「ComfyUI 本身不占多少显存，工作流跑起来才占」：起 ComfyUI 直接起（不再先停本地模型），停 ComfyUI 只关进程；本地模型不再被 comfy-active.json 标记禁止拉起（?force=1 门槛去掉）。
- 显存错峰改为只跟工作流走：工作流**提交前**由 ComfyUI 的 dsh-gpu-lease 节点调 acquire 停本地模型并切云端；工作流**结束**（队列空转 15s）release 先清 ComfyUI 显存缓存（unload_all_models + empty_cache + dsh-tasks POST /free）再拉起本地模型、还原会话选择。
- dsh-tasks 同步：comfyActive/comfyActiveForPlugin 两处「ComfyUI 在跑就不许拉本地模型」的门改为只在 GPU 被租借（leaseActive）时跳过。自测 241/0。
## 5.4.55（2026-12-14）
- 修：Strata control 0.1.80 升级后，本地补丁把 `qwen4_kind.py` 的 if 条件括号改坏（行内注释吞掉行尾 `):`、少补一个右括号）→ 本地模型起不来（`SyntaxError`）。`strata-patches.mjs` 去掉行内注释、补齐右括号，并新增 `on-strata-brackets` 兜底修复；0.1.80 已修复，模型 `/health` 正常，自测 241/0。

## 5.4.54（2026-12-14）
- 修：ComfyUI 运行期间（`data\comfy-active.json` 存在）**启动器拒绝启动本地模型**（409，带提示），堵住插件/看门狗等各条路径把本地模型拉回来抢显存；确需强制启动加 `?force=1`。

## 5.4.52（2026-12-13）
- 修：5.4.51 改造时 `start` 路由残留了旧变量引用（`wasLocalRunning is not defined` → 500），已清掉。

## 5.4.51（2026-12-13）
- 优化：ComfyUI `start` 接口立即返回（原来路由里先探测本地模型健康，要 2~6 秒；现在探测也在后台），实测 202 响应从 6.6 秒降到毫秒级。

## 5.4.50（2026-12-13）
- 修：ComfyUI 启停接口改成**异步**（立即 202 + 后台执行 + `GET /api/services/comfy.op` 看进度）——原来 `stop` 要等本地模型加载完才返回（1~2 分钟），会卡住调用方。
- op 阶段：`stopping-local` / `starting-comfy` / `stopping-comfy` / `starting-local` / `done` / `error`。

## 5.4.49（2026-12-13）
- 新：**ComfyUI 启停 API**（`server/comfy.mjs` + `GET/POST /api/services/comfy[/start|/stop]`）——起 ComfyUI 前先停本地模型腾显存，关 ComfyUI 后自动把本地模型拉回来（两者 32GB 卡上不能共存）。配置项：`COMFYUI_DIR`（默认 D:\ComfyUI）、`COMFYUI_PORT`（默认 8188）。
- 依据：用户要求「comfyui 还是沿用之前的 Auto 逻辑，跑 comfyui 自动切云端，跑完卸载模型缓存再切回本地」；本次用真实 ComfyUI 跑通（SDXL 512×512 4 步 28 秒出图，显存 88%→6%→8%→88%）。

## 5.4.48（2026-12-13）
- 新：**自动调参**（`server/autotune.mjs` + `GET /api/autotune`）——按当下真实余量决定上下文，不再等人报参数。规则：上下文 **≥128K**（用户规矩）、速度 **≥70 t/s**（历史里低于它的档位不再选）、显存 **≤95%**。Strata 的 KV 是弹性映射（不预占显存），所以上下文直接给满 1M；GGUF/llama.cpp 侧按「可用显存能装多少 KV」自动取 128K/256K/512K/1M，别的程序占显存时自动降档而不是硬撑。
- 说明：真正的"随硬件变化自动调整"靠三件事配合——余量不足时降档/卸载、空闲时卸载、resident 配置自动改 mmap（5.4.47）。

## 5.4.47（2026-12-13）
- 新：**resident 模式守卫**（`server/ram-guard.mjs`）——本机内存 32GB，而 Strata 的 `--resident-experts` 会 VirtualLock 锁死 17.8GB 专家、把系统可用内存压到 1GB 以下（今天长时间 100% 的元凶）。启动 Strata 前自动检测该模型的运行配置：内存 < 40GB 就把 `--resident-experts`/`--resident-budget-gib` 换成 `--mmap-experts`（页缓存可回收），并在日志写明改了什么；配置有备份 `.bak-resident-guard`。
- 实测：构造一个带 resident 的临时配置 → 守卫把它改成 `--mmap-experts` 并输出原因。

## 5.4.46（2026-12-13）
- 新：资源超线**自动处置**（不再只是弹横幅）——显存/内存 critical 自动停本地模型（dsh-tasks 需要时会自动重载）；硬盘低于警戒线自动清理旧日志、临时输出、Strata 更新分片（新增 `server/cleanup.mjs`，只碰可再生的日志类文件），清理量写进 `resmon.lastAction` 并在横幅提示。
- 阈值支持环境变量覆盖：`RESMON_VRAM_WARN_PCT`、`RESMON_DISK_WARN_GB`、`RESMON_DISK_CRIT_GB`（方便测试/调参）。
- 实测：把硬盘阈值临时调到 200GB → 触发清理，删 58 个旧文件、释放 5.1MB，消息里带上「已自动清理 5.1MB」。

## 5.4.45（2026-12-13）
- 新：资源监控加**硬盘**——剩余空间 < 30GB 警告、< 10GB 严重（用户要求：显存/内存警戒 95%、硬盘警戒 30GB，超过这些指标整机明显变慢）。启动器横幅会显示各盘可用空间，D 盘与系统盘都监控。

## 5.4.44（2026-12-13）
- 新：Strata 补丁表新增 4 处「让 .strata（q4-lite）能读图」的幂等补丁（vision_ready 自定义构建回退 / --info 缺 images 字段不判死 / --vision 直通 / q4-lite 保留 --vision FILE）；Strata 更新后启动时自动重打。
- 修：is-strata-build-custom 在 0.1.79 上锚点失配，改为兼容判断（不再每启动报 failed）。

## 5.4.43（2026-12-13）
- 修：**整机重启也只在显式要求时续跑**（/api/launcher/restart 与启动兜底都收紧）——agent 自己重启（带 sessionId/resumeText）自动接活，用户在界面点重启不再多发「继续」。

## 5.4.42（2026-12-13）
- 修：只重启 Harness 时**仅在请求显式带 resume/sessionId/resumeText 才发「继续」**——启动器界面的普通重启不再多发一条消息。

## 5.4.41（2026-12-13）
- 修：**只重启 Harness（dsh）时不发「继续」**——/api/services/dsh/restart 现在也写续跑意图，并在重启完成后向目标会话发送（与整机重启一致）。
- 配合 dsh-tasks 0.3.11：模型小标签改读会话日志的 model/selection，修「重启后把云端显示成本地」。
# DSH 启动器

本地图形化启动器：一键管理 DeepSeek Harness（dsh）+ 本地大模型（llama.cpp）+ 下载任务，Electron 桌面窗口（可回退纯 Node 浏览器模式）。

## 从零安装（新机器）

仓库里**只有源码**（`server\ gui\ electron\ test\ scripts\` + exe/bat/README），运行时组件按需自动装，全部落在启动器目录内：

1. **解压 → 双击 `dsh-launcher.exe`**（或 `launcher.bat`）。缺 `runtime\node` 时自动下载便携 Node（约 36MB，npmmirror 优先、nodejs.org 兜底），窗口可能要等十几秒，属正常。
2. 界面打开后，主页提示条若显示「安装 Harness（必需）」，**点它**——从镜像装 dsh（约 1~3 分钟），这是唯一必装组件。
3. 想用本地模型：到「模型」页下载/导入；不想下也能用云端模型。
4. 点「一键启动」。首次启动 dsh 会自动初始化 profile。

可选组件（不装不影响云端使用）：llama.cpp（「维护」页版本管理）、Strata（同上，包较大）、模型文件（「模型」页）。

排查：`logs\bootstrap.log` 记录 Node 自动安装过程；`--bootstrap-only` 可单独跑这一步。

## 项目结构与依赖（重要：这些不能随便移动）

> **原则（2026-12-10 用户拍板）**：启动器需要的一切都必须放在 `D:\dsh-launcher` 里面，不要放到 `C:\Users\...`、其它盘或系统目录。外部路径一旦被当垃圾清理掉，启动器 / 插件 / 模型会整体起不来（2026-12-10 因此崩过一次，见 5.4.31）。

### 目录职责

| 目录 | 作用 | 能不能动 |
|---|---|---|
| `server\` | 启动器后端：HTTP 路由、服务编排、启动自检、版本/更新/下载/会话 | 改要跑 `test\selftest.mjs` |
| `gui\` | 无构建前端，后端直接从磁盘读；改完刷新浏览器即生效 | 可改，保持零依赖 |
| `electron\` | 桌面壳（窗口/托盘/图标）；userData 固定到 `.userdata` | 可改 |
| `harness\` | 内置 DSH Harness 本体 | **不要手动改**（升级会覆盖） |
| `data\` | DSH_HOME：`profiles\web`（profile + 插件 node_modules）、sessions、storages、logs | 不要删 |
| `models\` | 本地模型（gguf、`strata\`） | **不要删** |
| `llm\` | llama-server.exe（llama.cpp 引擎） | **不要删** |
| `runtime\node` | 内置 Node + npm，所有命令的运行时 | **不要删** |
| `vendor\` | 自包含第三方组件：`strata\`（app + data\components）、`pnpm\`（11.22.0）、`bin\`（bsk.exe）、`pnpm-home\`（store） | 不要删 |
| `config\launcher.env` | 配置唯一真相源 | 不要删 |
| `logs\` | 运行日志、`launcher.token`、pid、`llm-run.json` | 可清，服务运行中会重建 |
| `test\` | `selftest.mjs` 后端自测 | 保持全绿 |
| `workspace\` | 工作区：会话数据、临时脚本、备份 | 可清理，不影响运行 |

### 依赖清单（全部在启动器文件夹内）

| 依赖 | 位置 | 谁在用 | 删掉的后果 |
|---|---|---|---|
| Node/npm | `runtime\node` | 启动器、dsh、插件安装 | 全挂 |
| pnpm 11.22.0 | `vendor\pnpm`（已插到 PATH 最前） | `dsh plugin install`、插件管理器 | 装/更新插件失败 |
| bsk | `vendor\bin\bsk.exe` | browser-skill 插件的浏览器工具 | 浏览器工具报 spawn ENOENT |
| cloudflared | `data\profiles\web\node_modules\cloudflared\bin\cloudflared.exe` 与 `node_modules\bin\cloudflared.exe` | dsh-tasks 的 Cloudflare 隧道（远程访问） | 公网 `dsh.shiyuanfa.org` 变 530 |
| Strata | `vendor\strata\app` + `vendor\strata\data\components` | Strata 推理引擎（可选，当前用 llama.cpp） | 模型下拉里的 Strata 组不可用 |
| llama.cpp | `llm\llama-server.exe` | 本地模型推理 | 本地模型起不来 |
| Harness | `harness\` | dsh 本体（对话/插件宿主） | 完全没有界面 |
| 模型 | `models\` | 本地推理 | 模型丢失 |

### 后续开发的硬规矩

1. **新增依赖一律放 `D:\dsh-launcher` 下**，第三方二进制/CLI 放 `vendor\`，不要装到 `%APPDATA%`、`%LOCALAPPDATA%` 或其它盘。
2. 需要从 PATH 调用的 CLI，放 `vendor\bin` 或 `vendor\pnpm\node_modules\.bin` —— `server\core.mjs` 启动时已把这两个目录插到 PATH 最前。
3. 运行期状态不要写进 `C:\Users\...`；Electron 的 userData 已用 `app.setPath('userData', ...)` 固定到 `.userdata`。
4. 引用外部数据的配置（如 Strata 的 `install\*.json`、`launch\*.json`）要批量改写到启动器路径；JSON 里是转义双反斜杠，改完 `grep` 确认 0 命中。
5. 改完启动器代码跑 `node test\selftest.mjs`，保持全绿；改前端刷新浏览器即可。
6. **不要把插件源码推到公开仓库 `stoneyf/dsh-launcher`**（插件在私有仓库 `stoneyf/dsh-tasks-yf`）。

### 插件准入规则（新装插件必须满足）

1. **只装进 profile**：一律通过 `dsh plugin add` / 插件市场装到 `data\profiles\web\node_modules`；pnpm store（`vendor\pnpm-home`）与 npm cache（`npm-cache`）也都在启动器内。
2. **版本门禁不绕过**：dsh 安装器按 `engines.dsh` / peer 依赖拒装的就是真不兼容（例：`remote-web-ui 0.4.22` 要 dsh ≥ 0.2.3-alpha.2，在 0.2.2-rc.5 上只能固定 0.4.21）。不要加版本豁免。
3. **运行时状态必须写 `D:\dsh-launcher`**：优先用插件自带的 env 覆盖——`MEOW_MEMORY_HOME`（meow-memory）、`BSK_HOME`（browser-skill）；没有变量的就改代码/打补丁（如 `MODLENS_HOME`）——这些 env 由 `core.mjs` 统一设置。
4. **外部 CLI 放 `vendor\` 并前置 PATH**：pnpm、bsk 已就位；新 CLI 同样放 `vendor\bin`，否则 C 盘清理后 `spawn xxx ENOENT`。
5. **装完看启动自检**：维护页「启动自检」会静态扫插件代码里的 `homedir()` / `APPDATA` / `LOCALAPPDATA` / `USERPROFILE` 引用（`plugin-paths` 项），提示哪些插件可能又写 C 盘。
6. **构建脚本走 allowBuilds**：pnpm 11 不批准就不装（`ERR_PNPM_IGNORED_BUILDS`），批准清单写在 `data\profiles\web\pnpm-workspace.yaml`，别用 `ignore-scripts` 绕过。
7. **改完记录**：README changelog 记一笔，跑 selftest 保持全绿。

## 更新日志

### 5.4.40
- **Strata 本地补丁开机自动重打**：server/strata-patches.mjs 把 6 处 control 补丁（读图探测、自定义构建识别、vision 开关、--ple-io 白名单、运行配置保留 --vision、STRATA_BUILD_FLAG_READY）登记成幂等补丁，拉起本地引擎前自动检查并补上；Strata 升级/重装后不用再手工修。注意只改**版本化组件目录**（data\components\control\<版本>），不碰 pp\control。
- **PLE 内存模式真正生效**：STRATA_PLE_IO=direct 现在能传到引擎（之前参数被白名单丢掉，日志一直 locked in RAM）；实测可用内存 0.46GB → 10.55GB，解码 182 t/s。
- **启动顺序改为 dsh 先行**（用户 2026-12-11 拍板：「dsh先启动，本地模型后启动，因为可以直接用云端，启动器就是围绕dsh开发的」）：一键启动时先起 dsh，本地模型随后加载，加载期间云端可用。
- selftest 241/0。

### 5.4.39
- **Strata 的用户数据从 C 盘搬到启动器目录**：strata 把运行配置、日志写死在 `%LOCALAPPDATA%\Strata`，没有配置项可改；现在启动引擎时给子进程覆盖 `LOCALAPPDATA` 到 `vendor\strata\data\localappdata`，C 盘不再被写（旧数据已迁移，C 盘残留已删）。只覆盖 strata 子进程，不影响 dsh / 插件的缓存位置。
- **修「读图又失效了」**：`strata launch` 每次重写运行配置时会按「构建名是否官方」判断能否看图——自定义构建（`-custom-`）认不出 → `vision_ready(None)=False` → `--vision` 被删掉。现在认不出时改问引擎自报能力（`--features` 的 `vision=1`），读图恢复正常（实测 200，答「红色背景上有一个蓝色的圆形」）。
- selftest 241/0。

### 5.4.38
- **首次启动即可自动装齐（新机器可用性）**：`dsh-launcher.exe` 发现 `runtime\node` 缺失时，自动从 npmmirror（国内 0.5s 响应）→ nodejs.org 兜底下载便携 Node 并解压自检，全部落在启动器目录内；装完后按原逻辑拉起 Electron 或 Node 模式。新增 `--bootstrap-only` 诊断参数（只装 Node，写 `logs\bootstrap.log` 后退出）。
- **主页首启向导装 Harness**：缺 Harness 时主页提示条出现「安装 Harness（必需）」按钮，点一下走维护页同一个更新接口（异步 + 进度），装完自动刷新。预检里那句指向不存在的 `setup.bat` 的提示改成指向这个按钮。
- **实测**：干净 clone → 删除 runtime → 运行 exe → 7 秒装好 Node（36MB）→ 界面起来 → 点按钮 56 秒装好 Harness（0.2.3-alpha.4）→ 启动 dsh 成功（profile 自动初始化，GUI 在 3180 有响应）。llama / Strata / 模型仍为可选，不装也能用云端。
- selftest 241/0。

### 5.4.37
- **修 Strata 模型状态误报**：`bench.mjs` 自己拼了一份 Strata 安装路径（`%LOCALAPPDATA%\Programs\Strata`），与 `core.mjs` 5.4.34 起优先 `vendor\strata` 的做法不一致 → 模型页/引擎列表把已装的 Strata 显示成「未安装」。现在统一从 `core.mjs` 导入 `STRATA_CMD / STRATA_HOME / STRATA_DATA`（单一真相源）。
- **测试去硬编码**：`test-strata-edge.mjs` 原来断言里写死 `C:\Users\10501\...\strata.cmd`，换机器必假失败；改为用 `strataInstalled()`。
- selftest 241/0、strata-edge 45/0。

### 5.4.36
- **修「图片没法发送」**：`.strata` 构建的模型不声明 image 输入 → dsh 在 adapter 层直接把图片替换成占位文字（`[image omitted because this model accepts text only]`）→ modlens 的 autoRead 钩子根本看不到图。现在 modlens 开着 autoRead 时，本地模型（Strata + llama）**一律声明 `input: ['text','image']`**，图片通过准入后由 modlens 读成文字证据交给模型；modlens 关掉时保持 5.4.25 的按模型类型决定。
- selftest 241/0。

### 5.4.35
- **维护页新增 Strata 版本管理**：显示已装引擎（qwen / q4_lite）与 Control 版本、feed 里的最新版；[检查更新] 实时对比官方 feed，[更新到最新] 跑 `strata update --force --yes --stop-model --start-again`（下载 + 验签 + 试启动，失败自动回滚，进度进更新日志区）。后端 `GET /api/versions/strata`、`POST /api/update/strata/check|update`。
- selftest 241/0；`server\test-strata-edge.mjs` 45/45。

### 5.4.34
- **修 Strata 引擎秒崩（`0xC0000005` 崩在 `nvcuda64.dll`）**：真因是 **CUDA JIT 编译缓存**。Strata 引擎是 portable 构建（PTX），每次启动要为显卡现场编译内核，默认缓存 `%LOCALAPPDATA%\NVIDIA\ComputeCache`（C 盘）；C 盘被清理后该目录不存在 → 每次重新 JIT → 崩。启动器现在把 `CUDA_CACHE_PATH` 固定到 `data\cuda-cache`（并给 6GB 上限），strata 子进程继承后一次即可启动。实测：修复前后同一命令「必崩 → 正常 ready」。
- **修 Strata 运行配置路径还指着 C 盘**：`STRATA_INSTALL` 改为优先 `vendor\strata\data\install`（`strata launch` 实际写在这）。
- **修 syncSettings 把池子第一条（35B）写进 `local-llama`**：引擎是 llama.cpp 时改用实际模型 id，否则 Auto 整组加载失败（用户看到「Auto 又没了」）。
- 配合 dsh-tasks 0.3.8（面板「本地引擎」切换按钮）。
- selftest 241/0；`server\test-strata-edge.mjs` 45/45。
### 5.4.33
- **修 Auto 跑不了 27B（长会话被 llama 拒）**：router 的逐模型 ctx 原来「有实测记录就用实测 ctx」，而 27B 的实测记录是 2026-12-08 用 32768 测的 → preset.ini 把运行时窗口锁死 32k，Auto 选中 27B 后 54805 token 的会话直接被拒（`request exceeds the available context size (32768)`）。新增 `models\ctx-override.json` 逐模型覆盖，优先级高于实测记录；27B 设为 262144（按 `estimateVram` 估 28466MiB / 32607，余 4.1GB）。
- selftest 241/0。
### 5.4.32
- **插件用户级状态目录收进启动器**：`MEOW_MEMORY_HOME`（meow-memory）、`BSK_HOME`（browser-skill 的 bsk）、`MODLENS_HOME`（modlens，插件原硬编码 `~/.modlens`，已打两行补丁）统一指向 `D:\dsh-launcher\data\`，由 core.mjs 设置、dsh 子进程继承；C 盘 `.dsh-meow`/`.bsk`/`.modlens` 已迁移删除。
- **bsk daemon 交给计划任务托管**：它必须跑在 agent 命令的 Job 之外（否则 detach 报 os error 5），新增 ONLOGON 任务 `DSH bsk Daemon` 跑 `scripts\bsk-daemon.cmd`；启动器启动时用 `ensureBskDaemon()` 顺手 Run 一次。
- selftest 241/0。
### 5.4.31
- **依赖全部收进启动器目录（用户要求：「启动器文件夹以外的都不保留，该改路径就该改路径」）**：
  - PATH 最前插入 `vendor\bin`、`vendor\pnpm\node_modules\.bin`；pnpm 11.22.0 用内置 npm 从镜像装进 `vendor\pnpm`（原 C 盘全局 pnpm 已损坏成空壳）；bsk 复制到 `vendor\bin`。
  - Electron userData 用 `app.setPath` 固定到 `.userdata`；删除旧 `%APPDATA%\dsh-launcher`。
  - Strata 整体迁到 `vendor\strata`（app + data\components）；删除 `D:\Strata-data` junction；install/launch 配置里的绝对路径批量改写到启动器内。
  - 桌面版 Strata 已卸载；`C:\Users\...\.strata`、旧 AppData 目录、旧 DSH home 已迁走/删除。
- **模型下拉恢复并列 Strata 与 llama.cpp**：不再因为「没跑的那个会 404」而隐藏 Strata 组，显示名带「（Strata 未运行）」。
- **dsh-tasks Auto 修复**：补 `model.settingsPath` / `model.local` / `model.api`（缺失时插件根本不注册模型路由）；云端兜底为 `deepseek-official / deepseek-flash`。
- README 新增「项目结构与依赖」章节，写明目录职责、依赖清单和后续开发硬规矩。
- **恢复 dsh-tasks 的实测显存门禁**（插件源码被旧版覆盖后丢过）：`launcherVram()` 优先读 `current?.vramPeakMiB`（真实峰值不加余量），没有实测才退回 totalMiB 估算，避免「明明装得下却走云端」。
- selftest 241/0 全绿。

### 5.4.30
- **无审查模型接入 Auto**（用户 2026-12-09「现在这个模型是无审查的吗」→「看图」→「Auto没了」）：本地模型切到 Strata 自定义构建 `qwen4-35b-a3b-custom-qwen4-abliterated`（Qwen4-35B-A3B Balanced-abliterated `.strata`，21.08GB，1M 上下文、195 t/s、实测不拒答）。查表复用官方 GGUF 的 shard2（`per_layer_token_embd.weight`，IQ4_NL，正好是 PLE-Q4 档）硬链接成 `Qwen4-35B-A3B-PLE-Q4.gguf`，省 10.7GB 下载；分词器从官方 pack 拷进自定义包。
- **修「Auto 没了」**：换模型后 dsh 必须重启——dsh-tasks 的配置是 dsh 启动时读的，内存里还是旧模型 id，Auto 的目录条目会消失；且 `agent-default-model` 被写死成具体本地模型而非 auto/auto。修法：改回 `provider: auto / model: auto` + 重启 dsh（会话自动恢复）。验证：下拉框「模型」子菜单出现「Auto（本地优先）」。
- 已知限制：`.strata` 构建**看不了图**（`qwen4_family.py` 的 `STRATA_BUILD_FLAG_READY["vision"]=False`，已发布引擎收到 `--vision` 会 exit 2），要读图须切官方 GGUF `UD-Q4_K_XL`（有审查、64K）。
- selftest 241/0。

### 5.4.24
- **Strata PLE 查表档位可切 Q8**（用户 2026-12-09「下载更大的查表，替换原查表文件」）：`STRATA_PLE=q8` 用 `Qwen4-35B-A3B-PLE-Q8_0.gguf`（20.3GB，官方说明「更准」），默认仍是 q4（10.7GB）。Q8 表文件必须先在位，否则 Strata 启动报 missing 并 exit 6。
- selftest、strata-edge 保持全绿。
### 5.4.23
- **Strata 的 PLE 查表改走文件映射，省 10.4GB 内存**（用户 2026-12-09「对话一长，内存和显存都要爆」→「继续，注意显存内存占用」）：启动器起 Strata 时加 `--set ple-io=mmap`（引擎的 `--ple-io` 不在 launch 参数里，只能通过 `--set` 透传）。实测同一配置（Balanced-abliterated / 240K / kv int8 / 12K token prompt）对照：锁 RAM 时内存空闲 24.7→3.7GB、工作集 20.8GB；mmap 时内存空闲 24.8→14.1GB、工作集 10.1GB；短问答 134 vs 137ms、预填充 7766 vs 7741 t/s、解码 41.3 vs 41.2 t/s——**内存省 10.4GB，速度无损**。可用 `STRATA_PLE_IO` 改回 ram/direct。
- selftest、strata-edge 保持全绿。
### 5.4.22
- **Strata 上下文不再被 llama.cpp 显存公式压扁**（用户 2026-12-09「问题是显存没用完啊」）：实测 1M 上下文跑通且显存反而更低（27.0 vs 27.5GB，KV 池弹性映射 `virtual, grows with the context`）。`resolveCtx()` 在 Strata 引擎时改用 LLM_CTX_CAP（1M）而不是「剩余显存 ÷ 每 token KV」→ 启动、`/api/llm/actual`、对话下拉的 contextWindow 全部按 1M 声明。
- selftest、strata-edge 保持全绿。
### 5.4.21
- **「恢复实际参数」/「测试当前参数」的提示不再被抹掉**（用户 2026-12-09「继续修」）：`renderModelParams()` 末尾有一句 `$('#mp-msg').textContent = ''`，模型页每次渲染都会跑，把按钮刚写的提示立刻清空 → 看起来像按钮没反应。清空动作移到 `syncModelSelection()`（用户真的换了模型时才清）。
- selftest 241/0、strata-edge 45/0。
### 5.4.20
- **模型页下拉默认选中修时序**（5.4.19 的尾巴）：首次渲染时 `status.models` 还没到位，下拉里只有 `strata:*` 条目，「默认选当前引擎在跑的模型」的逻辑够不着 GGUF 那条 → 默认仍落 27B。现在把选择抽成 `pickRunningModel()`，并在 `loadInstalled()` 拉到模型列表后用刚到的列表**再选一次**；用户手动选过就不再纠正。
- selftest 241/0、strata-edge 45/0。
### 5.4.19
- **「恢复实际参数」不再误报「本地模型未运行」**（用户 2026-12-09 报）：Strata 的 `launch --no-tui` 就绪后自退，`runningLlmRun()` 按 pid 判活必然失败 → `/api/llm/actual` 报 running=false。现在 main.mjs 用端口健康判据（`llmStatus`）告诉 `actualLlmParams` 它其实在跑；`effectiveCtx()` 同口径回落 `lastLlmRun()`。
- **模型页下拉默认选当前引擎正在跑的模型**（用户：「模型页一直是27b」）：没手动选过时按 `status.services.llm.model` 选（Strata 拼 `strata:<id>` 前缀），不再固定落到第一个 GGUF（27B 排在前面）。
- selftest 241/0、strata-edge 45/0。
### 5.4.18
- **撤回 5.4.17 的图片声明**：实测 Strata 0.2.28 **还读不了图**——官方 Compact 和那个自定义包一样，`launch --vision on` 都会被降级成「pictures off」，日志原文 `cannot read pictures yet, so pictures are off`，引擎命令行里也没有视觉塔参数；真发图返回 400 `this server was started without the vision encoder`。所以不能给 Harness 声明 `input: [text, image]`，否则会把图发给它、整轮失败。
- `--vision on` 和 `STRATA_VISION` 配置仍然保留（Strata 不认就自己降级，无害），等它支持了再打开 image 声明。
- selftest 241/0、strata-edge 45/0。
### 5.4.17
- **Strata 的图片输入打开了**（用户 2026-12-09：「开启」）：之前 `startLlmStrata` 硬编码传 `--vision off`，把本来就能看图的模型关成了纯文本。现在默认 `--vision on`（视觉塔 `Qwen4-35B-A3B-Vision.strata`，0.83GB，早就装好了），配置 `STRATA_VISION` 可写 `on/off/gpu/cpu`，写 `off` 就退回纯文本。
- 同时在 `local-strata` 这个 provider 的模型条目上声明 `input: [text, image]`——不声明的话 dsh 根本不会把图片发给它（不是模型看不到，是没送过去）。两处共用 `STRATA_VISION` 这一个开关，不会出现「引擎开了图、dsh 还在按纯文本发」的错配。
- 代价：约 0.9GB 显存。
- selftest 241/0、strata-edge 45/0。
### 5.4.16
- **没在跑的那个引擎，模型名后面加标记**（用户原话：「没跑引擎对应的模型直接灰色」）：现在显示成 `Qwen4-35B-A3B-Uncensored-Q4_K_M（llama.cpp 未运行）` / `qwen4-35b-a3b-custom-…（Strata 未运行）`，一眼能看出哪个要先切引擎。
- 为什么不是真灰：dsh 的模型下拉**没有模型级禁用/灰色字段**（`disabled` 只用在「会话被锁」时整块禁用和搜索框 busy），`PiAiModelProfile` 只有 `name`（显示名）。真灰需要改 dsh 客户端 bundle，升级 harness 会丢，故先用显示名标出。
- 标记跟着引擎自动切换、自动消失；模型 id 不变，选中仍照常发请求。
- selftest 241/0、strata-edge 45/0。
### 5.4.15
- **修 5.4.14 按引擎分组带出的连带问题：Auto（本地优先）整组加载失败**，报 `pi-ai provider "local-llama" has no configured model "qwen4-35b-a3b-custom-…"`。原因：dsh-tasks 的本地路由用「配置的 `model.local.provider` + 服务器 `/v1/models` 自报的 id」组请求目标（`dsh-tasks/lib/index.js` 的 `localSelection()`），分组后模型挪到了 `local-strata`，provider 还写 `local-llama` 就解析不到。
- 现在 `syncSettings()` 顺带把 `dsh-tasks-yf.config.model.local` 的 `provider` / `name` 跟引擎对齐（引擎=Strata → `local-strata` + 当前 Strata 模型 id；否则 → `local-llama` + 池里第一个 GGUF）。**只改这两个字段，其余原样保留**。
- 注意：dsh-tasks 的插件配置在 dsh 启动时读入，所以这条要**重启 dsh** 才生效。
- selftest 241/0、strata-edge 45/0。
### 5.4.14
- **对话下拉框按引擎分组**（用户原话：「按引擎分组」）：Strata 模型不再混在 `local-llama` 里，而是单独挂一个 provider `local-strata`（`displayName: Strata`），`local-llama` 带 `displayName: llama.cpp`。现在下拉框里 llama.cpp 与 Strata 各成一组。两个 provider 指向同一个 8080（同一时刻只有一个引擎在服务），选到没在跑的那个会 404，但两边都列出来、不隐藏。
- `local-strata` 只在确实有 Strata 模型时才写；没有就删掉这条路由，避免留一条必然 404 的空路由。`agent-default-model` 的「指向已删除本地模型」判定也扩到 `local-strata`。
- selftest 241/0、strata-edge 45/0。
### 5.4.13
- **修 5.4.12 的自作主张**（用户原话：「现在看不到llama的模型了」）：5.4.12 在引擎=Strata 时把 `models\` 里的 GGUF 从 `local-llama` 清单里**拿掉了**，等于替用户删了他原有的条目。现在改成**并集**——原有 GGUF 清单照旧，Strata 模型加在最前面。两个引擎共用 8080、同一时刻只有一个在服务，选到没在跑的那个会 404，但界面上不替他隐藏。
- selftest 241/0、strata-edge 45/0。
### 5.4.12
- **修「对话下拉菜单没法选 Strata 模型」**（用户原话：「对话下拉菜单没法选strata模型」）：对话的模型清单来自启动器写进 `data\profiles\web\cordis.patch.yml` 的 `local-llama` provider，而那段一直只按 `models\` 里的 GGUF 生成——引擎切到 Strata 后服务端只有它自己那一个模型，于是清单里既没有 Strata 模型、又留着两个「选了就 404」的 GGUF。现在 `syncSettings()` 按引擎分流：`LLM_ENGINE=strata` 时只声明**当前选中的那个 Strata 模型**（id 取 `strata models list`，与官方/自定义构建无关）。
- 上下文取「该模型上次真正启动时的值」（新增 `lastLlmRun()`，不看 pid 是否还活着——Strata 的 `launch --no-tui` 会自己退出，pid 校验必然失败）；拿不到才退回 `resolveCtx()`。避免 Strata 正在跑时按「显存已占满」算出一个被压扁的小窗口声明给 Harness。
- selftest 241/0 不变。
### 5.4.11
- **修「Strata 自定义构建点启动必失败」**：`strata models list` 里自定义构建的 id 形如 `qwen4-35b-a3b-custom-qwen4-35b-a3b-balanced-abliterated`，旧的 `strataSplitId()` 会把它拆成尺寸 `custom-…`，而 Strata 不认这种尺寸名（实测报「There is no model called 'custom-…'. Models: … Compact, Balanced, Ultra …」）→ 界面点「启动本地模型」和 bench 起 Strata 都失败。新增 `strataLaunchTarget()`：读 Strata 自己写的运行配置 JSON（`%LOCALAPPDATA%\Strata\install\strata-<id>.json`），自定义构建改走 `--model-path <custom_source> --custom-label <display_name>`，官方构建照旧 `--model <尺寸> --family <家族>`；`services.mjs` 与 `bench.mjs` 两条启动路径都改用它。配置文件不在时（被 `strata models remove` 删了）按 id 尾段当标签，不把 `custom-…` 当尺寸喂给 Strata。
- 实测确认 Strata 接受 `--model-path` 与 `--ple q4 / --mtp off / --vision off / --restart` 同时出现（`launch --plan` exit 0）。
- strata-edge 断言 33 → 45 条全绿；selftest 241/0 不变。
### 5.4.10
- **修「打开模型页先闪一下『该模型还没有测试记录』」**：记录表首次拉取没回来之前显示「正在读取测试记录……」，不再把「还没读到」显示成「没有记录」。
- selftest 241/0。
### 5.4.9
- **去掉重复的「推理引擎」显示**（用户：「推理引擎有两个地方显示，重复了去掉一个」）：参数区那一份删掉，只在顶部「引擎与模型」保留一处（紧挨着模型下拉），符合「同一份信息一个页面只出现一处」。
- 自测 240/0。
### 5.4.8
- **推理引擎与模型绑定**（用户原话：「推理引擎和模型和参数绑定啊，要不测试什么？」）：去掉参数区和测试区的两个「推理引擎」下拉，改为**只读显示**——引擎由所选模型决定（`strata:xxx` → Strata，GGUF → llama.cpp）。引擎、模型、参数从此是同一套，不会再出现「界面选 llama.cpp、实际跑 Strata」或「选错引擎测错东西」。
- 应用参数 / 开始测试 / 测试当前参数 / 应用选中记录 全部按模型推导引擎；Strata 记录被「应用」时会同时写回对应的 Strata 模型名。
- 自测 240/0（同步更新 2 条旧断言：引擎下拉已不存在）。
### 5.4.7
- **参数区按钮按用户要求重做**：「恢复默认」→ **「恢复实际参数」**（把控件填成**正在运行**的那套参数，不重启、不改配置；读 `logs\llm-run.json` + 配置兜底，新接口 `GET /api/llm/actual`），新增 **「测试当前参数」**（按界面当下选择的组合跑一组，结果追加到下面的测试结果表；新接口 `POST /api/bench/run-custom`，`mode=custom`）。
- `llm-run.json` 现在记全实际参数（引擎 / 卸层数 / MTP / 额外参数 / ctx 上限），「恢复实际参数」据此还原，不再靠猜。
- custom 模式**不**回写 `vram-estimate.json`（那两份数据只代表生产在用的配置，手动测的组合只入库）。
- selftest 240/0（新增 5 条断言）。
### 5.4.6
- **Strata 的 ctx 阶梯放到 1M**：实测 32K=58%、288K=61%（几乎不涨），所以改成 32K → 128K → 256K → 512K → 1M 一路上加，装不下时交给「二分重试」收敛（上一轮只到 288K 就停了，因为阶梯只有两档）。
- 顺带确认：Strata 的长 prompt 预填充 ~9.9K t/s **不是缓存作弊**（关掉 cache_prompt 后数值不变，是它 prefill 真的快），llama.cpp 同条件 3.4K t/s。
- selftest 235 全绿。
### 5.4.5
- **「不断加 ctx 直到装不下」变成自动二分**（用户原话：「不断加ctx不就行了吗」）：原来 ctx 太大加载失败只记一条 combo-error 就放弃；现在失败时在「当前 ctx 与上一次成功 ctx」之间**二分重试**（最多 2 次），自己收敛到能装下的上限。
- Strata 的 ctx 阶梯拉开成 32K → ≥128K → ≥256K（它的 ctx 几乎不吃显存，实测 32K 58% → 195K 61%），并带长 prompt 回放。
- selftest 235 全绿。
### 5.4.4
- **修「长 prompt 被 prompt cache 算作弊」**：长 prompt 回放原来没关 cache_prompt，重复喂同一段长文时第二次起是缓存命中（Strata 实测 9962 t/s，明显偏高）。现在两条请求体都带 `cache_prompt: false`，量的是真预填充。
- **GUI 支持深链接预选**：`?engine=strata&model=strata:qwen4-35b-a3b-compact` 直接选中引擎与模型（下拉用键盘在浏览器桥里点不动，靠深链接定位）。
- Strata 实测（3 组）：32K=207 t/s·58%、195K=208 t/s·61%（44K 长文：预填充 9962→待重测、解码 203）、195K+MTP=231 t/s·64%。
- selftest 235 全绿。
### 5.4.3
- **Strata 分支接入同一套逻辑**（用户原话：「strata也是同样的逻辑」）：原来写死「128K × int8 × MTP 开关」两组，现在改成查表 → 32K 基线 + 表外推的最优 ctx（带长 prompt 回放）+ MTP 对照；闭环修正同样生效（用实测两点拟合）。Strata 没有 load-mode / 卸专家 / 逐层 KV，故不生成那些组。
- selftest 235 全绿。
### 5.4.2
- **修「KV 估算按 f16 口径」**：`probe.kv_per_token` 是 f16 基准值，估算 ctx 上限时没乘量化系数 → q8_0 下 KV 被高估约 1.7 倍、算出来的可用 ctx 偏保守（要多跑一两轮修正才到位）。现在统一乘 `kvQuantFactor()`（q8_0≈0.6 / q4_0≈0.36）。
- 校准后的实测账（27B，q8_0）：KV ≈ 41 KiB/token；256K ctx → KV 10.5GB + 权重 15.6GB + 缓冲 ≈ 27.4GB = 显存 **84%**，与实测吻合（此前按 f16 的 68KiB 算会得出 32.6GB 的错觉）。
- selftest 235 全绿。
### 5.4.1
- **修「无效 32K 修正组」**：拟合目标超过模型窗口时只把 `want` 归零，之后又被 `Math.max(want, 32768)` 夹成 32K → 白跑一组（27B 实测里出现「修正：实测 84% → ctx 32K」）。现在 `want<=0` 或超窗口**直接跳过**。
- 27B 长 prompt 实测（5.4.0 功能验证）：256K ctx 下喂 44K token 长文 → **预填充 3429 t/s、解码 65 t/s**（短 prompt 解码 75 t/s）。
- selftest 235 全绿。
### 5.4.0
- **新增「长 prompt 回放」测试项**（用户原话：「加吧，要不没有意义」）：普通 3 条提示词只有几千 token，看不出长上下文代价；现在对「显存优先 / 长上下文 / 闭环修正」这几组额外喂一条 **~64K token** 的长文，单独量**长上下文下的预填充与解码**（其余组合不跑，避免每组多花一分多钟）。
- 记录表新增「长 prompt」列，形如 `64K：950/70`（预填充 t/s / 解码 t/s）；记录 JSON 里存 `longPrompt: {promptTokens, promptTps, decodeTps, ms}`。
- selftest 235 全绿。
### 5.3.5
- **修「窗口天花板被判成欠费」**：27B（原生窗口 256K）实测 256K 时显存 84%，拟合出的目标 348K 超过窗口 → 被夹到窗口后又生成一组 `ctx 32K` 的无意义修正。现在只要拟合目标 > 模型窗口就直接跳过修正（说明该模型已到窗口硬顶）。
- selftest 235 全绿。
### 5.3.4
- **修稠密模型（无专家层）分支的两个问题**（27B 实测暴露）：① 「显存优先」组的 ctx 写死 128K，实测只有 68%，一轮修正也只到 84% → 改成先用 `kv_per_token` 算 KV 预算对应的 ctx；② 每组只允许修正一次不够 → 放宽到最多 2 次（`fixLevel`），并跳过「ctx 没变」的无效修正。
- selftest 235 全绿。
### 5.3.3
- **修「目标区间被标成不推荐」**：显存软线原来 95%，而闭环的目标就是 92~98%，于是刚调好的 95%/97% 组全被标「超92%不推荐」。现在软线改 98%，GUI 对 92~98% 标「✓ 目标区间」，>98% 才标「超 98% 太满」。
- 实测（Qwen4-35B-A3B，第二轮）：闭环生效——8 组基准 + 5 组修正，修正后 ncmoe 8 到 **95%**、ncmoe 12 到 **93%**、ncmoe 20 到 **92%**、MTP 组到 **97%**，全部落在目标区间；ncmoe 28 受模型 1M 窗口限制停在 85%。
- selftest 235 全绿。
### 5.3.2
- **修 5.3.1 闭环完全没触发**：修正块里引用了 `buildCombos` 作用域的 `probe` / `nativeCtx`，在 `startBench` 里是 `ReferenceError` → 每组的修正都抛异常、被当成 combo-error 吞掉（实测第二遍 8 组全部落在 61~86%，一条修正都没加）。现在在 `startBench` 内自己 `probeModel()`，并把修正块包 try/catch（修正算法以后再出错只发 warn，不影响整组结果）。
- selftest 235 全绿。
### 5.3.1
- **修 5.3.0 首次界面实测暴露的三个问题**：
  1. **闭环修正按比例外推 ctx 抬不到 92~98%**（显存 = 权重基座 + KV，ctx 只占小头；实测 32K=61%、384K=79%）。改成用同组实测点做**两点线性拟合** `vram = a + k·ctx`，再解 0.95·总量；只有一个点时用 probe 的 KV/token 反推截距。
  2. **长上下文组直接顶模型窗口（1M）→ KV 约 20GB 必爆**。改成先用 `kv_per_token` 算「装得下的最大 ctx」，再取 min(模型窗口, 该值)。
  3. **内存段把 40 层扫一遍、组数膨胀到 19 组**（每组 2 分钟）。改成只取 +4/+12/+20 三层档，总组数封顶 14。
- selftest 235 全绿。
### 5.3.0
- **参数组合不再写死，按模型现算 + 实测闭环**（用户原话：「不要固定组合」「先计算模型全部进显存，kv按剩余显存计算…查表要不要放硬盘，专家层卸一层测一次，上下文也同步增加」）：
  - **查表**：先读 `logs\bench\records\<模型>.json`，按已有的「ctx → 显存%、层数 → 内存/速度」推起点（有 92~98% 的点直接沿用，没有就按比例外推）。
  - **按模型算**：从 gguf 元数据取权重/专家体积/层数/原生窗口/KV per token → 权重装不装得进显存、最少要卸几层（其余靠 mmap 留磁盘）。
  - **两段**：① 显存优先（基线 32K → 抬 ctx 到显存 92~98% → 加 MTP 并把 ctx 相应下调 = 最快）；② 内存/磁盘上限（逐层加内存层 + ctx 同步增大，直到可用内存 < 2GB 停；再用默认加载(mmap) 做磁盘/内存对照）。
  - **闭环修正**：每组测完看实测显存%，<90% 或 >98% 就按比例调 ctx 追加一组修正（每组最多一次），实测 92~98% 直接收下。
- **记录表列改版**：去掉「显存峰值 MiB」（与显存% 重复），改为 `解码 t/s · 预填充 t/s · 显存% · 内存% · 加载方式（常驻/mmap）`。
- selftest 235 全绿。
### 5.2.2
- **详细测试的参数组合按「两个目的」重排**（用户原话：「现在8组里上下文全是240k有必要吗，测试的目的一个是模型推理最快，一个是长上下文。」）：ctx 进维度——自动档（本机 240K）测**推理最快**（不卸层 MTP 关/开、默认加载看内存账、卸专家+MTP 即生产形态），384K / 512K 测**长上下文**（卸专家层 + MTP，384K 再补一组不卸层看显存边界）。KV 固定 q8_0，共 7 组、约 18 分钟。
### 5.2.1
- **测试结果改成「一个模型一张表」**（用户原话：「模型参数结果应该是一条条记录，每条记录可以选择和删除，不是每次测试都单独存档。每个模型只有一个表格。」）：存储从「每次测试一个 JSON」改成 `logs\bench\records\<模型>.json`（追加式），旧存档自动迁移；GUI 只有一张表，一行 = 一条记录（推理引擎 / 参数组合 / 解码 / 预填充 / 显存峰值 / 内存 / 页面文件）。
- **每行可选择**：单选后「应用选中参数」把该行的引擎+参数填回参数区（点「应用并重启本地模型」生效）；「删除选中」删掉这一行；`◆ 当前使用` 标最近一次实测，`★ 推荐` 整表只标一条（未超显存线里解码最快）。
- **详细测试的参数组合精简**（用户原话：「测试参数组合kv固定可以固定q8，一般不会动」）：KV 固定 q8_0，不再扫 f16；现在 8 组——load-mode none / 默认各一组、MTP 开一组、卸专家 2/4/6/自动档各一组、自动档+MTP 一组（Strata 侧 2 组：int8、int8+MTP）。
- **修**：`buildLlmPreset()` 重写 `vram-estimate.json` 时会把刚测出的 `current` 抹掉（`perModelVram()` 只认 `bench`）→ 实测白测；现在保留。
- **修**：GUI 静态资源加 `Cache-Control: no-store`——改完刷新就能拿到新 `app.js`（曾因浏览器缓存跑着旧代码排查半天）。
- **修**：模型下拉首次渲染时 `status.models` 还没回来，只剩 Strata 条目会被默认选中，与「llama.cpp（默认）」自相矛盾 → 默认优先 GGUF。
### 5.2.0
- **测试模式精简**（用户原话：「把专家模式去掉」「简单模式也可以去掉了，就保留详细模式就行」）：去掉「测试模式」下拉与专家勾选面板，只留详细测试（约 20 分钟 / 10 组）。
- **改参数后自动实测**（「每次修改参数后都测试实际的资源使用数并保存到测试结果，显示为当前」）：点「应用并重启本地模型」保存配置后，立即按**当前配置**单组实测真实资源占用（本地模型测试期间暂停、测完自动恢复），结果保存为「当前实测」——结果区带「◆ 当前」徽标，`vram-estimate.json` 写 `current` 字段。
- **测试结果可选择、可删除**：结果区新增结果下拉（列出该模型全部测试，新→旧）与「删除此结果」按钮。
- **插件直接读实测数**：dsh-tasks 门禁 need 优先读 `current.vramPeakMiB`（真实峰值，不再加余量），无实测才退回公式 `totalMiB + 1024`。
- 顺带修 dsh-tasks Auto 池 safety 条目的死引用（指向已删的 Qwen3.8-27B-Uncensored-Q6_K）→ safety 改由 Qwen4-35B 承担。
- `/api/models` 的 ctx 显示同样 current > bench > 公式。
- **修（实测白测）**：`buildLlmPreset()` 在恢复本地模型时会重写 `vram-estimate.json`，而 `perModelVram()` 只认 `bench` 字段 → 刚写进去的 `current` 被抹掉（2026-12-08 实测：测完 1 秒就没了）。现在保留 `current`。
- **修（实测被拒）**：参数区「llama.cpp（默认）」的 value 是空串，`?? 'llamacpp'` 兜不住 → 后端报「未知推理引擎」，实测根本没启动。改用 `||`，并让引擎跟随所选模型（`strata:*` 自动走 Strata）。
- **修（下拉自相矛盾）**：模型下拉首次渲染时 `status.models` 还没拉回来，只剩 Strata 条目 → 默认选中 Strata，而引擎写着「llama.cpp（默认）」。现在默认优先选 GGUF 模型。
- selftest 全绿（231 条）。

### 5.1.9
- **推理引擎可切换**（用户原话：「不应该是推理引擎选那个就可以用那个吗，要不加 Strata 的意义是什么？」）：模型页新增「推理引擎」下拉——选 llama.cpp 或 Strata，点「应用并重启本地模型」就按所选引擎起服务。两者都在同一个 `LLM_PORT` 提供 OpenAI 兼容 `/v1`，dsh 侧零改动。
- Strata 走 `strata launch --model <尺寸> --family <家族> --data-dir <目录> --ple q4 --restart`；它的 `--no-tui` 在就绪后自己退 0、服务留后台，所以状态一律以端口 + `/v1/models` 判定（不再看子进程存活）。停止走 `strata launch --stop`。
- 模型页的 Strata 模型下拉来自 `strata models list`；未装 Strata 时该选项不显示。
- 顺带修掉本轮实测发现的 6 个问题：router 全局 `-ncmoe` 覆盖逐模型 preset（显存 99.5% 的根因）、MTP 草稿头少算 1.9GB、bench 峰值被重复当最坏情况、Strata 适配器漏 `--data-dir`/`--ple q4`、`--no-tui` 退出码 0 被误判失败。
- selftest 228 条全绿。

### 5.1.8
- **参数测试新增 Strata 引擎适配器**：bench 的引擎下拉多一项「Strata」，用 `strata launch --model <尺寸> --family <家族>` 起服务测速（端口 8099，测完自动杀）。只认 Strata 官方发布的模型尺寸名（Ultra / Compact / Balanced / UD-Q* / UD-IQ* / IQ* / Q2_0 / Gyro-S/M / NVFP4 / SQ-* / GSQ-RCO-*），自定义 GGUF（如本机的 Uncensored-Q4_K_M）会被判「非 Strata 官方尺寸」——这是 Strata 0.2.28 的 fingerprint 机制决定的（按分片文件名+张量数+字节数精确匹配）。
- Strata 的 KV 压缩映射到 `--kv`（q8_0 → 默认 int8，q4_0 → `--kv q4_0`）；MTP 开 → `--mtp on`，关 → `--mtp off`；测试时固定 `--vision off`（测的是文字速度）。
- 测试跑分走 `/v1/chat/completions`（Strata 的 `/completion` 只有 hy4-flash 有）；timings 字段两家用同一套 llama.cpp 命名，指标口径不变。
- `strataFamily()` / `buildStrataArgs()` 为纯函数，15 条单元断言全过；selftest 228 条全绿。

### 5.1.7
- **修「参数测试里 load-mode 根本没生效」**（2026-12-06 实测发现）：`loadMode` 只写进了组合标签，从没传给 llama-server，于是「load-mode none」和「默认加载」实际是同一组参数（简单模式实测 170 / 173 t/s、显存 29267 / 29220 MiB），既白跑一组，内存/页文件的对比也失真。现在参数组装抽成 `buildLlamaArgs()`，`none` 真传 `--load-mode none`（默认档不传 = llama.cpp 的 auto/mmap）。
- **测试显存线 92% → 95%**：与「自动卸专家层」的目标线一致。原来 92% 比生产实际用的 93.9% 还严，会让 bench 把生产在用的配置判成「不推荐」。
- **详细模式补测「自动」卸层层数**：MoE 模型除固定 2/4/6 层外，再测 `autoMoeLayers()` 算出的实际层数（生产就在用它），并给该层数补一组「MTP 开」对比。
- 结果写回 `vram-estimate.json` 时改用同一次 `recommend()` 的结论（原来另算一遍，两处口径容易漂），并记录 `loadMode`。
- 自测 228 条断言全绿（新增 6 条：load-mode 真下发 / 默认档不传 / ncmoe / 自动层数纳入组合 / 95% 软线）。

### 5.1.6
- **上下文上限改成常用 K 档位**（用户要求）：「自动（不设上限）」+ 32K/64K/128K/192K/256K/320K/384K/512K，选「自定义…」才展开手填框，任意 token 数都能填。
- 实测档位仍会合并显示（带 t/s 与显存百分比、推荐项标注），不再只显示裸 token 数字。
- 自测 222 条断言全绿。

### 5.1.5
- **MoE 专家卸内存支持「自动」**（用户要求「显存超 95% 时自动把专家层卸到内存，保证低于 95%」）：
  - 加载前按「实测峰值 / 公式估算 + 安全余量」算出需要卸几层，只卸够用的层数（不一刀切 `-cmoe`）。
  - 运行中若实测显存仍 ≥95%（连续 30s），按超线量换算还要再加几层 → 自动加层并重启本地模型，一次收敛；10 分钟内不会反复重启。
  - 每层省约 0.45GB（Qwen4 实测），层数记在 `data\llm-auto-moe.json`，换回手动档即忽略。
- **修 router 模式下 MoE 卸内存完全不生效**：原来只有单模型模式拼 `-ncmoe`，`preset.ini` 的逐模型节根本没写 cpu-moe；现在逐模型写 `n-cpu-moe` / `cpu-moe`（与实际加载参数一致）。
- 模型页「MoE 专家卸内存」下拉新增「自动」档；自测 220 条断言全绿（新增 6 条）。

### 5.1.4
- **参数测试支持 MTP**：有匹配草稿头的模型会在测试组合里自动加「MTP 开/关」对比（简单模式 4 组、详细模式 10 组），直接看到加速效果；专家模式可把 MTP 当成一个勾选维度做笛卡尔积。
- **新增 MTP 开关**：模型页「MTP 投机解码加速」可选开/关（写入 `LLM_MTP`），关掉时连 `preset.ini` 都不写 spec 键、单模型模式也不挂草稿头。
- **上下文上限可自由改**：模型页「上下文上限」下拉旁新增自定义输入框，任何 token 数都能填（不再只能选实测档位）；参数测试的「应用推荐参数」也会同步 MTP 开关。
- **测试结果区去掉自己的模型下拉**：统一跟随顶部选中的模型，少一层信息重复（用户要求）。
- **新增显存/内存监控**（用户要求「不能任由显存内存爆满」）：
  - 后端每 10s 采样，显存 ≥95%/98%、可用内存 <1.5GB/0.8GB 分「紧张/已满」两级；连续多次才报，避免瞬时抖动误报。
  - GUI 顶部常驻告警横幅（显示显存/内存数字 + 建议动作）。
  - `LLM_AUTO_UNLOAD=1` 时严重吃紧会自动卸载 router 里已加载的模型（5 分钟冷却）；默认只警告不动作，不误踢正在用的模型。
- 自测 214 条断言全绿（新增 MTP 开关/preset 门控/bench MTP 维度/资源监控 6 条）。

### 5.1.3
- **支持 MTP 投机解码加速**：模型配了草稿头就自动挂上，解码快 18%（实测 Qwen4-35B-A3B-Uncensored Q4_K_M：130 → 153 tok/s，草稿接受率 40~59%）。
  - **放文件即生效**：草稿头丢进 `mtp\` 目录，命名 `mtp-<模型文件名去 .gguf>.gguf`（必须与模型同一量化档，所以是精确匹配）。模型页/设置页不用改任何东西。
  - **router 模式不全局挂**：`--spec-draft-model` 和 `--mmproj` 一样是全局参数，会强加给目录里所有模型（草稿头对不上会加载失败）→ 改由 `preset.ini` 的逐模型节携带 `spec-type` / `spec-draft-model`；单模型模式才走命令行。
  - **显存账算进去了**：草稿头常驻显存约 1.2GB，上下文公式、逐模型显存预估、「够不够装」判定都把它计入（否则 ctx 算大会吃紧）。
  - 自测加 8 条断言（精确匹配不误挂 / preset 只写自己的节 / 路径正斜杠 / 单模型走 CLI / router 不传全局），202 通过 0 失败。
### 5.1.2
- **修「测试完没结果」**：结果 JSON 里模型名带 `.gguf` 后缀、界面过滤时去掉了后缀，两边对不上 → 测完永远显示「还没有测试记录」。三处匹配（结果表/模型下拉「已测」标注/参数区实测档位）统一按去后缀比对。
- **测试结果区加回模型下拉**：默认跟随顶部选中的模型，也可以在这里直接切换到其他已测模型看历史结果（显示测试次数与最快 t/s）。
### 5.1.1
- **模型页排版重做**（用户看效果图拍板）：
  - **引擎 + 模型下拉置顶**：选中模型后，参数区、参数测试、测试结果全部跟着它走；测试按选定的引擎+模型执行。
  - **模型卡片网格去掉**（含 router 加载/卸载行）：选模型只看下拉，加载状态在首页与显存占用条注释里看。
  - **测试模式改下拉菜单**（简单/详细/专家），鼠标悬停弹出方案介绍卡（测什么、几组、多久、适合场景），切换选项介绍联动；选专家时展开勾选面板。
  - **额外参数改下拉**：常用项直接选（`--load-mode none` / `--no-mmap`），选「自定义…」再手输任意参数。
  - 参数区上下文上限加「实测」绿色小胶囊；测试结果表标题直接显示当前模型名。
### 5.1.0
- **模型页大改：参数实测系统**（参考 Strata 的 bench/tune/presets 工作流）：
  - **显存/内存占用条**：模型页顶部两条实时仪表（数据来自 `Win32_PerfFormattedData_PerfOS_Memory`，中文系统也能正确读到）。
  - **模型卡片显示实测 ctx**：跑过「参数测试」的模型，卡片上显示实测上下文（标「实测」），未测试的显示公式估算值并标黄。
  - **模型参数区从设置页搬到模型页**：上下文（实测档位下拉）/ KV 压缩 / MoE 卸内存 / 额外参数，改完一键「应用并重启」。设置页只留服务级参数（router 等）。
  - **参数测试面板**：模型下拉按引擎支持分组（不支持的置灰）、引擎下拉（llama.cpp 已装 / Strata / ollama 未装置灰）、三种模式——简单（3 组·约5分）、详细（9 组·约15分）、专家（自选参数笛卡尔积）。测试前自动停本地模型清显存，测试完自动恢复；SSE 实时进度，可随时停止。
  - **结果表**：每组参数记 解码 t/s / 预填充 t/s / 显存峰值 / 内存 / 页面文件增长；最优组合标「★ 推荐」、超 92% 显存线标「⚠ 超92%不推荐」（软限制：能跑就不拦，只标注）。可一键「应用推荐参数」、存为预设。
  - **实测数据闭环**：结果存 `logs\bench\`，推荐参数写回 `models\vram-estimate.json` 的 `bench` 字段——模型卡片、ctx 下拉、`buildLlmPreset()`、dsh-tasks 的 Auto 切换全部改用实测值，不再只靠公式。
- 实测验证（27B-Q6_K 简单模式，真实跑通）：q8_0 61 t/s 显存 26.7GB ✓、f16 29.9GB 标超线、默认 load 组正常；测试后本地模型自动恢复。
- selftest 192/0 全绿（新增 bench 路由/面板/搬移断言）。
### 5.0.1
- **模型页的「下载任务」区移除**（用户要求）：进度条/取消/续传界面全部去掉，只保留侧边栏「模型」上的下载徽标（有任务在跑时显示数字）；下载完成后自动刷新模型列表。后端下载引擎与断点续传账本不变。
- selftest 188/0 全绿。
### 5.0.0
- **移除「模型广场」**：模型页不再内置 HuggingFace 搜索/浏览/下载面板（后端 `/api/hub/*` 接口与 `server\hub.mjs` 一并删除）。下载任务区改为常显（空时显示引导条）；`HUB_MIRROR` 设置保留——手动下载 GGUF 时仍自动把 huggingface.co 直链改写到国内镜像。模型获取方式：让 AI 给直链 + 下载任务，或自行下载后用「导入本地 GGUF」。
- **UI 翻新**：侧边导航去掉 emoji、改内联 SVG 图标；侧边栏加纵向渐变；页面切换淡入；按钮补 focus ring；顶部提示横幅自动收起（成功 6s / 错误 12s），不再永久挂页顶；清理模型广场遗留的死样式。
- selftest 190/0 全绿。
### 4.5.24
- **修「模型下载中探测被永久缓存为失败」**：probeModel() 原来只按路径缓存探测结果，模型**正在下载**时探测必然失败，于是把 null 永久留在内存里 —— 下载完成后该模型的上下文一直按兜底 131072 写进 preset.ini（2026-12-05 实测：新装的 Qwen4-35B-A3B-UD-Q4_K_M 分片1 本该 327680，preset 里却是 131072，必须重启启动器才恢复）。现在缓存带「文件大小 + mtime」签名，文件一变就重新探测；探测失败也不再长期缓存。
- 实测顺带确定 Q4_K_M 的最优运行参数：LLM_CPU_MOE=0（不卸专家层）+ LLM_CTX_CAP=327680，解码 161 t/s、显存 29.1/32.6GB、内存空闲 19GB（比 ncmoe 2 快 10%、上下文还多 128K）。
### 4.5.23
- **显存占用上限 90% → 92%**（2026-12-05 用户要求「维持上下文长度，将显存上限修改为 92%」）。上下文另有 `LLM_CTX_CAP=262144` 硬顶，放宽到 92% 不会让 Qwen4 的 ctx 变大（仍 262144、显存仍约 29.2GB），只是给 27B 等模型多一点 KV 空间（27B 自动上下文 131072 → 147456），并让「装不装得下」的判定更贴近实际。
- 历史沿革：95%（4.4.7）→ 90%（2026-11-01，95% 时整卡只剩 507MiB）→ 92%（本版）。

### 4.5.22
- **新增 `LLM_CTX_CAP`（上下文硬顶）**：自动算出的上下文超过这个值就按它截断（留空/0 = 不设上限）。2026-12-05 用户要求「将上下文降低到 256k」——`ctxForModel` / `resolveCtx` 算出的 311296 在 `launcher.env` 里设 `LLM_CTX_CAP=262144` 后统一压到 256K，preset.ini 与 dsh 的 contextWindow 同步变小。
- 说明：**降上下文只省显存（KV 在显卡上），不省系统内存**——Qwen4 留在内存的那 ~18–22GB 是模型权重（`-ncmoe` 卸下的专家层 + 恒留内存的嵌入表），与 ctx 无关。要真正给内存留余量，只能换小模型或加内存。
- 顺带：`perModelVram()` 落盘的 `vram-estimate.json` 增加 `cpuMiB` 字段（这个模型加载后大概占多少系统内存），排查内存问题时直接看。

### 4.5.21
- **修「Auto 显存门禁把本地模型判成装不下、整轮走云端」**：dsh-tasks 的门禁原来自己按 `gguf 单文件体积 × 1.12 + 2500MiB` 猜需求，对**分片模型**只算首个分片、对 **CPU 专家卸载**毫无概念。Qwen4 因此估成 31360MiB，而卡上实际空闲 31281MiB —— 差 79MiB 就判 `vram-tight` 永远走云端（模型一旦被卸载就再也拉不回来）。
- 现在**一个数字只有一处真相**：`buildLlmPreset()` 顺带把逐模型显存预估写进 `models\vram-estimate.json`（与 preset 里的 ctx 同一套公式，已扣掉 CPU 卸下的专家、恒留内存的大嵌入表，并按实测 KV 系数算上下文）；dsh-tasks 的 `needMiBFor()` 优先读它（30 秒缓存，读不到再退回旧的自估公式）。Qwen4 需求 31360 → **30,268MiB**（预估占用 29,244 + 1GB 余量），低于空闲 31,281 → 能正常自动加载。
### 4.5.20
- **修「上下文算得太大、加载后爆显存」——按实测重新标定 KV 系数**。原公式按理论位宽算 KV 量化（q8_0 = f16 的一半），实际 llama.cpp 在 FA + 量化 KV 下还要按上下文预留 f16 反量化缓冲，这块不随量化缩小。2026-12-05 用同一模型在**两个上下文长度上量显存差**（＝真实每 token 开销）标定：Qwen4-35B-A3B（qwen4exp 混合注意力）f16 25,888 B/token（探针 22,528，×1.15）、q8_0 17,530 B/token（只省 32%）；Qwen3.8-27B q8_0 39,932 B/token（探针 69,632，系数 0.573）。新系数取实测最坏情况并留余量：**q8_0 0.60 / q5_0 0.42 / q4_0 0.36 / f16 1.15**（原来是 0.5 / 0.3125 / 0.25 / 1）。
- 效果（本机实测）：Qwen4 上下文 376832 → **311296**，加载占 **29,177MiB（89.5%）**、留 3GB，不再越过 90% 红线（旧值实测 30,594MiB / 93.6%）；27B 147456 → **114688**，占 26,989MiB（82.8%，旧值实测约 30,149MiB / 92.5% 本来就超标）。35B-A3B 仍是 262144（模型原生上限），Coder 98304 → 81920。
### 4.5.19
- **修「CPU 专家卸载后上下文算小了」**：`estimateVram` / `resolveCtx` / `ctxForModel` 原来一律按**整个模型都进显存**估算，即使 `LLM_CPU_MOE` 把专家权重留在内存。2026-12-05 部署 Qwen4-35B-A3B 实测：模型 39.47GiB（分片），`-ncmoe 6` 后实际只占 25.2GB 显存，但估算仍按满额算，KV 预算被压到 723MiB，上下文只给 65536（**白少了 5 倍**）。现在 `probe_model.py` 额外报告全部分片总大小（`total_bytes`）、专家权重（`moe_bytes`，张量名带 `_exps`）、恒定留在内存的大嵌入表（`pinned_bytes`，`per_layer_token_embd`），估算时扣掉这些不进显存的部分。Qwen4 由 65536 → **376832**，Qwen3.8-35B-A3B 212992 → 262144（原生上限），27B 不变。
- **修「分片模型体积只算第一个文件」**：`-00001-of-00002.gguf` 这类分片原来只 stat 首个文件（Qwen4 少算 14.31GiB），探针改为按文件名前缀汇总同目录所有分片。
### 4.5.18
- **修「启动器界面打不开、状态接口一直转圈」**（2026-11-05 实际发生，整个后端假死）：启动时 GUI 会查一次更新版本，`githubToken()` 用 **`spawnSync('git credential fill')` 同步取凭证**且**没有超时**；凭据管理器一旦弹窗等输入，git 不返回 → Node/Electron 主线程被同步卡死 → 7610 端口能连但**任何请求都不响应**，「重启续跑」也发不出去。
- 现在：`git credential fill` 加 **5 秒超时** + 强制非交互（`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、`GIT_ASKPASS=echo`），取不到凭证就当没有，绝不再堵事件循环。

### 4.5.17
- **修「启动器重启后 dsh 没自动回来，要手动点」**（2026-11-05 实际发生）：退出时把服务状态落盘，判断 dsh 是否在跑**只看 `logs\dsh.pid`**；而旧 dsh 进程退出时会**无条件清空** pid 文件，把新进程写进去的 pid 抹成 0 字节 → 启动器记成 `dsh=false` → 重启后按「用户手动停过」处理，不拉起 dsh。
- 现在：① 清 pid 改成「文件里记的确实是这个进程才清」（`clearPidIf`）；② 落盘状态时再按**端口占用**兜底判断，pid 文件不可信也能认出 dsh 在跑。
- 顺带把自测里过期的断言对齐（显存上限 95% → 90%，2026-11-01 已改，测试没跟上）：现在 181/0 全绿。

### 4.5.16
- **上下文显存预算上限 95% → 90%**（2026-11-01 用户要求）：95% 时 35B 加载后占 30127MiB、整卡只剩 507MiB，肉眼看就像「显存炸了」，除 ComfyUI 借卡外任何一点分配都会失败。
- 现在留 10% 余量，代价是各模型的自动上下文会小一档（以 `models\preset.ini` 实际值为准）。
- 附带修正（本地备份恢复）：4.5.15 的 mmproj 计入 + 开销 1536→2000 一并保留。

### 4.5.15
- **显存预算把视觉投影器（mmproj）算进去**（2026-11-01 实测驱动）
  —— 原来 `modelVramMiB` 只算 gguf 体积 + 固定开销，**漏掉 mmproj**（0.86GB）
  —— 实测：27B 挂 mmproj、ctx 229376 占到 **31514MiB（96.6%）**，Windows 显示驱动开始把显存换到内存，速度从 **59 t/s 掉到 22 t/s**；同一 ctx 去掉 mmproj 只占 30449MiB（93.4%）、59 t/s 正常
  —— 固定开销同步 1536 → 2000MiB（实测权重+mmproj+KV 之外还有 0.6~1.6GB 的 CUDA 上下文与计算图缓冲）
  —— 结果：27B 自动上下文 229376 → **196608**（实测 30328MiB / 93%、59 t/s）；Coder 81920、35B 262144 保持不变

### 4.5.14
- **换图标：闪电环绕字母 S，透明底**（用户要求）
  —— 蓝色字母 S + 一圈棱角环（两道尖角收尾），透明背景，深色/浅色任务栏都看得清
  —— 生成 7 个尺寸（16/24/32/48/64/128/256）写进 launcher.ico，gui\icon.png 同步换成 256 版
  —— 旧图标备份在 workspace\scratch\icon-backup-*；exe 里的图标要等启动器重启时换（正在运行的 exe 写不进去）

### 4.5.13
- **启动器版本那行去掉「已是最新」**（用户要求）：不再显示「最新 未检查 / 已是最新」，改为直接给启动器 GitHub 地址（`github.com/stoneyf/dsh-launcher ↗`，可点开）；只有真有新版本时右侧才提示「发现新版本 vX」

### 4.5.12
- **版本管理改成「下拉选哪个就装哪个」**（用户拍板）
  —— 去掉「检查更新 / 更新 / 切换版本 / 回滚」四个按钮：dsh / llama.cpp / 内置 Node / 启动器各自只留一个版本下拉，默认停在当前版本，列出全部可选版本（本地已有的标「本地备份」，远程的标「下载安装」）
  —— 选一个不同于当前的版本并确认 → 直接安装：本地有的秒换，本地没有的从 npm / GitHub Releases / nodejs.org 现下；装完启动对应服务生效
  —— 当前不是最新版时，下拉旁提示「有新版本 x.y.z」
  —— 启动器那行只保留「重启生效」按钮（换完版本点它才生效）

### 4.5.11
- **版本切换不再依赖本地备份（GitHub / npm / nodejs.org 现下现装）**
  —— dsh / llama.cpp / 内置 Node 的「切换版本」下拉现在同时列出本地备份和远程历史版本（dsh 走 npm registry、llama 走 GitHub Releases、Node 走 nodejs.org，各取最近约 30 个）
  —— 选一个本地没有的版本 → 后台下载、解压、验证入口、替换，进度走维护页的更新日志；失败不动现有目录
  —— 「更新」与「切换」都不再保留旧版备份（`harness-backup-*` / `llm-backup-*` / `runtime-backup-*` 不再生成），省掉 1.6GB+；回退旧版改用「切换版本」
  —— 老的备份如果还在，仍能一键切回（下拉里标「本地备份」），切完就能删

### 4.5.10
- **模型一律按「实际加载」显示**：router 模式下主页「模型」原来显示启动别名（配置里的 Q6_K），实际加载的可能是另一个（实测是 VL-8B），用户指出后统一改掉
  —— 主页「模型」「当前模型」、环境诊断都改读 llama-server 的逐模型状态，显示 status=loaded 的那个；没加载就写「未加载」（不再拿启动参数冒充）
  —— 顺手修：有模型但未加载时，首启引导还在催「① 到模型页下载或导入」，现在按「models 目录里有没有 gguf」判断
- **模型显示名统一**：模型页列表原来显示磁盘文件名（带 .gguf），主页和 dsh 的模型下拉框都不带后缀，三处名字对不上
  —— 现在启动器内所有模型显示名统一去掉 .gguf（悬停仍能看到完整文件名），与 dsh 下拉框里的模型 id 完全一致
  —— 涉及：模型页「已安装模型」卡片、主页「当前模型」；下载/仓库文件列表保留原文件名（那是文件名不是模型名）

### 4.5.9
- **llama.cpp 更新：境外镜像兜底全删，只留 GitHub 直连**（用户拍板：ghproxy.net / gh-proxy.com / ghfast.top 解析到的都是境外节点，直连实测也不如 GitHub 本身）。
- **直连 vs 代理自动测速选快**：下载前对同一个 URL 分别用直连和 `DOWNLOAD_PROXY` 各拉 2MB 测速，按实测速度排序，快的先下；失败自动换另一条线路重试（`.part` 断点保留可续传）。日志会打一行「测速：直连 xxKB/s / 代理 xxKB/s（选择直连）」。
- **更新下载加进度条**：维护页「更新日志」上方新增进度条，随下载进度实时填充，完成/失败自动收起。
- **模型下载优先国内镜像**：模型下载链接若是 `huggingface.co`，自动改写为 `HUB_MIRROR`（默认 `hf-mirror.com`）再下载。
- **修「内置 Node 永远提示已是最新、不更新」**：`updateNode()` 把 `latestNodeVersion()` 返回的**字符串**当对象解构（`const { version } = ...`），拿到 `undefined`，与当前版本比较得 0 → 每次都误报「已是最新」。现已改为直接取字符串；实测 v24.20.0 → v24.22.2 更新成功（旧版备份 `runtime-backup-v24.20.0`）。

### 4.5.8
- **修「更新 llama 卡在安装包下载」**：原来整包是 `node fetch` 按 1MB Range 分片抓 GitHub，本机实测只有 70~85KB/s，单块 90 秒超时 ×4 次重试，而且**抓完整个文件才输出一行日志**——界面上就是彻底卡住不动（实测 10 分钟零输出，进程一直挂在 gh-proxy 的连接上）。
  - 现在改回**整包流式下载（curl）**：每秒刷新「已下/总量 + 百分比 + 当前源」、支持断点续传、失败自动重试，并按设置里的 `DOWNLOAD_PROXY` 走代理。
  - 下载源按顺序试：gh-proxy → ghfast → ghproxy.net → GitHub 直连，一个源失败自动换下一个；换源前清掉坏文件，不会拿错误页当 zip。
  - **删掉「快速路径」**：node-llama-cpp 的构建元数据已改用自有版本号（`v0.7.0`），与 llama.cpp 的 `b` 号永远对不上——每次更新先白下 136MB 再整包重来。
  - 下载完先校验大小与 zip 头（`PK`），镜像把 404 页面当正文返回的情况不会再被当成成功。
  - 回滚：`server/versions.mjs.bak-llamadl-20261029`。

### 4.5.7
- **模型页在 router 模式下不再显示「当前配置」标签**：`LLM_ROUTER=1` 时 `LLM_MODEL` **不参与启动**（llama-server 命令行里没有 `--model`），到底加载哪个模型由 dsh 会话 / Auto 按需 autoload。原来模型页按文件名比对 `LLM_MODEL` 打「当前配置」标签，会让用户以为正在跑那个模型——实测配置写 `27B-Q4_K_P`、实际跑的是 `35B-A3B`。现在该标签在 router 模式下不再出现（前端 `gui/app.js` 按 `status.routerModels` 是否为空判断，`status` 未就绪时会先自己取一次；后端 `server/main.mjs` 的 `listModels()` 同步判掉）。
  - 曾试过在列表顶部加一行「当前实际加载：<模型名>」，**已按用户要求移除**（模型页保持干净）。真实模型状态改由 dsh 对话页的 `.wa-model-chip` 小标签显示（在 `dsh-whale-assistant` 插件里）。
  - 前端改动**刷新启动器页面即生效**；后端改动待下次启动器重启生效。
  - 回滚：`server/main.mjs.bak-activebadge-20261019`、`gui/app.js.bak-activebadge-20261019`。
- **模型页合并重复列表**：同一批模型原本在页面上出现两次——上面是 router 的「未加载／加载」行（`status.routerModels`），下面是最早的「已安装模型」卡片（`/api/models`，带大小/ctx/删除）。现合并成**一张卡**：模型名 + 量化 + 大小 + ctx + 加载状态 +「加载/卸载」+「删除」，一个模型只出现一次。`loadRouterBox()` 只负责把旧的独立区域藏起来，状态与按钮改在 `loadInstalled()` 的卡片里渲染（router 的 id 不带 `.gguf` 后缀，用去掉后缀的模型名做索引匹配）。
- **模型广场：详情就近显示**：原来点开某个仓库后，详情与文件下载列表固定在结果列表的**最末尾**，点哪一条都得滚到页尾看。现在详情面板**直接插在被点的那张卡下面**并滚进视野。实现注意：面板此刻已挂在列表内部，`renderHubResults()` 重建列表前要先 `panel.remove()`，否则 `innerHTML=''` 会把它一起销毁、之后所有 `#hub-files` 查询都取不到。
- **模型广场：默认显示热门推荐**：搜索框原来预填 `abliterated` 且一进页面就自动搜，现在**清空默认值**——空查询时显示「🔥 热门推荐（GGUF 模型 · 按下载量排序）」，输入关键词后才显示搜索结果。
  - 热门的数据源用 **`q=GGUF`** 而不是空查询：HF 全站下载量榜被 embedding / 语音 / 视觉模型占满（实测 60 条里 `text-generation` 只有 7 条、且都不是 GGUF 仓库），而搜 "GGUF" 拿到的正是**按下载量排序的 GGUF 仓库**——才是本机能直接跑的。
  - 再滤掉明显的非对话类（`text-to-speech` / `automatic-speech-recognition` / `image-to-video` / `*-classification` 等）。
- **模型广场：去掉写死的"快捷下载"预设行**：搜索框下面那 3 个按钮（`Huihui-Qwen3.8-27B` 的 Q4_K/Q3_K/Q6_K）是早期硬编码的，既与下面的热门推荐重复（同一个仓库），指向的也不是用户实际在用的模型。现已删除（`#preset-row` 容器 + 渲染逻辑；`renderPresets()` 留空函数做墓碑，避免遗漏调用点报错）。
- **界面文件改动后自动重载**（不用再按 Ctrl+R）：前端每 15 秒重新取一份 `app.js` 比对内容哈希，变了就 `location.reload()`。因为服务端静态文件**不带 `Last-Modified`/`ETag`**（实测响应头只有 `Content-Type`），无法用条件请求，只能整份取回比对（本地应用，代价可忽略）。注意：这条生效前的最后一次改动仍需手动刷新一次。
- **模型广场：列表三行式**（用户参照的样式是"大标题 + 灰色副标题"）：第 1 行**模型名（粗）**——去掉 `owner/` 前缀与 `-GGUF` 后缀、连字符变空格（`unsloth/Qwen3.8-27B-GGUF` → **Qwen3.8 27B**）；第 2 行**完整仓库名**（灰、单行省略，可对照来源）；第 3 行说明与下载量。`.hub-repo` 从"一行两端对齐"改为 `flex-direction: column`。下载与详情不受影响。
- **界面自动重载覆盖三个文件**：`app.js` / `styles.css` / `index.html` 都纳入轮询（只盯 `app.js` 的话，纯样式改动不会触发重载）。
- **热门推荐固定 10 条、不翻页**（用户要求"推荐不要超过 10 个"）：空查询时过滤后 `slice(0, 10)`，并隐藏「加载更多」；搜索结果的翻页逻辑不受影响（仍按"这页是否返回满 20 条"判断）。
- **热门推荐按"模型家族"去重**（用户："覆盖面，像 Qwen3.8 27B 已经出现太多次了"）：抓 3 页（60 条）后按 **家族词 + 参数量**归并（`qwen3.8-27b` 这样的键），同一款模型的各家再打包（unsloth / huihui-ai / HauhauCS 的 `Qwen3.8-27B-*` 只留一个），凑满 **10 个不同模型**。实测 60 条 → 10 条，覆盖 Qwen3.8-27B / Flash-Next / Ornith 9B / Ornith 35B / Bonsai / MiniMax / Tiel Coder / Qwen3.5-9B / Qwen3-Coder-30B 等。只抓 1 页的话去重后往往只剩三五个。
- **热门推荐的过滤改用白名单**：原来用黑名单排除非对话类，漏了 `image-text-to-video` —— 结果 **MiniMax-H3（视频生成模型）混进了推荐**（用户发现："minimax不是生成视频模型？"）。现在只保留 `text-generation` / `image-text-to-text` / `text2text-generation` 三类，其余（视频生成、TTS、ASR、目标检测、空标签等）一律不进推荐。实测 60 条 → 10 个不同模型，覆盖 Qwen3.8 Flash-Next / Qwen3.8-27B / Ornith 9B·35B / Bonsai / Tiel Coder / Qwen3.5-9B / Qwen3-Coder-30B / Gemma 12B / DeepSeek V4。
- **模型广场：官方 / 第三方区分标识**（用户要求"加个官方标识做区分"）：按 **owner**（`owner/repo` 里的 owner，不是模型名——名字可以随便起，组织账号不行）判断，命中白名单就打一个绿色「官方」小标。白名单只放**模型出品方**（qwen / meta-llama / google / microsoft / deepseek-ai / mistralai / thudm / 01-ai / moonshotai / minimaxai / zai-org / nvidia / baai / openai / allenai …）与**公认的 GGUF 量化方**（ggml-org / unsloth / bartowski / lmstudio-community / thebloke / quantfactory）。
  - 实测当前 10 条热门里只有 2 条是官方（都是 unsloth），其余是个人/小团队第三方量化——这个标识正好能让用户一眼分辨"要不要多看一眼仓库说明"。
- 自测 181/0 保持全绿。

### 4.5.6
- **启动器不再替用户指定"默认本地模型"（把 Auto 交还给用户）**：以前 `syncSettings()` 每次启动都往 profile 写 `agent-default-model = { provider: 'local-llama', model: <当前模型文件> }`，带来两个后果：① **把 Auto 路由架空**——会话一上来就拿到一个具体模型，dsh-tasks 的 Auto 适配器（`provider=auto / model=auto`）根本不会被问到，"Auto 作为默认模式"名存实亡；② 每次启动都**覆盖掉用户在界面里显式选的模型**。现在启动器只负责一件事：把「本机有哪些本地模型」写进 `llm-pi-ai` 的 provider 清单；默认模型**只在缺失、或指向一个已不存在的本地模型时**才补一个种子值 `auto/auto`，其余情况（已是 `auto/auto`、用户显式选的云端模型、指向确实存在的本地模型）一律原样保留、不覆盖。
  - 相关：D 项兜底看门狗（本地挂 >30s 把默认切到 `deepseek-flash`）只在默认是 `local-llama` 时才动作；默认交还 Auto 后它自然不再触发——Auto 本身就会在本地不可用时兜底云端，重复兜底反而会破坏 Auto。
  - 回滚：备份 `workspace\_backup-20261007-launcher-defaultmodel\core.mjs`。
- 自测 181/0 保持全绿。

### 4.5.5
- **修本地视觉声明写错键名（会话带图必挂的根因）**：`syncSettings` 写 `llm-pi-ai` 模型条目时用的键是 `inputModalities`——那是 4.2.2 **之前** `llm-deepseek` 私有协议时代的键；4.2.2 起本地模型改走 `openai-completions`（harness `llm-pi-ai`），其模型条目 schema 只认 **`input`**。写错键不报错（未知键被忽略），于是运行中的 dsh 把**所有**本地模型当纯文本，会话一出现图片就 `UNSUPPORTED_CONTENT`（10-05 首轮 VL-8B 带图失败、10-06 截图轮连挂两次的同一根因；4.5.1 的「实测读图正确」是直连 llama-server 测的，没走 dsh 会话通道）。现在写 `input: ['text','image']`，并对存量 profile 一次性做了同样的键名修正（备份 `cordis.patch.yml.bak-modality-20261006`）。
- 自测新增 2 条断言（`input` 键存在 / 遗留键 `inputModalities:` 不再出现）。

### 4.5.4
- **本地模型不再默认关掉思考（`LLM_EXTRA_ARGS` 默认从 `--reasoning off` 改为空）**：这个参数是 2026-09-24 为修「DSH 端 `llm-deepseek` 按 `thinking: disabled` 构造请求、与回传的 `reasoning_content` 对不上（报 `Messages expected a JSON object`）」而加的；本地模型随后已改走 `openai-completions` 路由（能正确处理 reasoning），**那个前提已经不存在**。而关掉思考会让推理型模型**"不先想就收尾"**——实测表现就是只表态、不发工具调用（用户原话：「就是说了，然后后面就不干活了」）。
  - 隔离实测（同一台机、同一个 `Qwen3.8-35B-A3B`）：去掉前 `reasoning_content` 完全没有；去掉后思考被正确摘进独立通道（118 字），**仍然照常发工具调用**，且该会话无任何失败重试（当年那类错误没有复现）。
  - 想恢复旧行为：把 `LLM_EXTRA_ARGS` 填回 `--reasoning off` 即可。

### 4.5.3
- **重启 Harness 不再新开浏览器标签页**：`restartDsh()` 原来默认跟随 `OPEN_BROWSER=1`，于是**每重启一次 dsh 就多一个标签页**，旧标签页不会自己关——多个页面同时轮询、互相抢字幕（鲸鱼助手插件实测同一秒里既有干净字幕又有工具文字，日志里堆过 10 个实例）。现在重启默认传 `--no-open`；首次启动与点「启动」仍照常打开浏览器。
- 配套（鲸鱼助手插件侧）：加了「唯一活动页」锁——最新打开的页面夺锁，其他页面自动转为被动（停止轮询与朗读，面板里给一句提示 + 一键把老师叫过来）。

### 4.5.2
- **启动器图标换成卡比正面版**：原鲸鱼娘静版主图改为「卡比角色设定图」里**正面全身图**（顶部左侧），用视觉模型（modlens）定位裁剪区域后纯 Node.js 重做 7 档尺寸（16/24/32/48/64 用 BMP(DIB) + 128/256 用 PNG），`gui\icon.png` 256×256 + `launcher.ico` 205KB + `dsh-launcher.exe` 216KB 全部更新。exe/桌面/任务栏/托盘/网页标签图标全部换成卡比；**窗口标题栏图标**仍显示旧原子 logo（Electron on Windows 限制：运行时 `setIcon` 无法替换 exe 内嵌的 Win32 HICON，彻底修需重编译 Electron runtime exe，~200MB，暂不做）。
- `electron/main.mjs` 加 `app.setIcon()` + `mainWindow.setIcon()`（ICO 优先、PNG 兜底）——对托盘/网页生效，窗口标题栏受上述限制。
- 回滚备份：`_backup_icon_chibi\`（旧鲸鱼娘三件套）。

### 4.5.1
- **本地视觉（mmproj）+ 鲸鱼娘图标**：按模型挂视觉投影器（`models\preset.ini` 逐模型节 `mmproj = <路径>`，按文件名前缀自动配对），Harness 侧同步逐模型声明 `inputModalities`；首个本地视觉模型 Qwen3-VL-8B-Instruct（7.0GB + 投影器 1.1GB）实测读图正确、加载 8.4s、看完自动卸载；dsh-tasks Auto 池标 `vision: true`，有图走本地、无图换回文字模型。启动器图标换成鲸鱼娘（MIT 许可）。
- 自测 177/0 全绿（4.5.0 新增 8 条 mmproj 断言）。

### 4.5.0
- **按模型挂视觉投影器（mmproj）**：router 模式下 `--mmproj` 是**全局**参数（会强加给 `models\` 里所有模型，投影器对不上就加载失败），改由 `models\preset.ini` 的**逐模型节**携带 `mmproj = <路径>`，按「投影器文件名去掉 `-mmproj…` 后缀 = 模型名前缀」自动配对（投影器放 `D:\dsh-launcher\mmproj\`，**别放 models\**，否则 router 会把它当成模型）。

### 4.4.7
- **自动上下文增加「显存占用上限」**：原来只留 1024MiB 固定余量，实测 Qwen3-Coder-30B-A3B（24.5GB）会占到 **31966/32607 MiB（97.9%）**，只剩 0.6GB —— 桌面稍一用显存就有 OOM 风险。现在 KV 预算取「固定余量」与「显卡总量的 95%」两者更小者（单一真相源 `kvBudgetFor()`，单模型与 router 逐模型共用）。
  - 各模型新值（本机 32GB + q8_0 KV）：Q4_K_P 262144 / Q6_K 229376 / **Q8_0 49152** / 35B-A3B 262144 / Coder-30B-A3B 81920。
- 实测两个新模型均可用：**Qwen3.8-35B-A3B**（MoE，加载 12s，占 28.4GB）与 **Qwen3-Coder-30B-A3B**（加载 24s）——中文问答与代码生成都正常。
- 自测 165 项全绿。

### 4.4.6
- **修 router 模式的逐模型上下文被全局 `-c` 架空**（B 项的关键缺陷，2026-10-04 实机发现）：router 模式下启动器仍按「当前模型」算了 `--ctx-size` 并传给父进程，而 **llama.cpp 命令行优先级高于 preset.ini** —— 结果 preset 里写 65536 的 Q8_0 也被覆盖成 262144，大模型一加载就会把 KV 撑爆。现在 router 模式**完全不传** `--ctx-size`，逐模型节才生效；单模型模式仍显式给 `-c`（不给会用模型原生上限，KV 吃满显存）。
  - 隔离复测（8081 端口另起 router，不传 `-c`）：Q4_K_P 262144 / Q6_K 245760 / **Q8_0 65536** / 35B-A3B 262144 —— 各拿各的，符合预期。
- 自测 **163 → 165 项**，全绿。

### 4.4.5
- **下载任务不再因重启而消失**：任务表原本只在内存里，启动器一重启/崩溃，未完成的下载就从界面上凭空消失——`.part` 断点其实还在，用户却不知道、也没法续传。现在非 running 状态会落盘到 `logs\downloads.json`，启动时恢复为「**已暂停**（重启前未完成）/ 续传」；已完成的任务不恢复（模型已在磁盘上）；删除任务会同步移出账本。新增 `restoreTasks()`。
- 顺带：页面重载后下载条对所有状态都重新渲染（原来只恢复 running）。
- 自测 **156 → 163 项**，全绿。

### 4.4.4
- **修「下载进度看不见」**：下载条原来被塞进「模型广场」的搜索结果容器（`#hub-files-list`）里，任何一次搜索都会把它清空——进模型页又必然自动搜一次，所以重载后进度条几乎必丢（实测：API 起的下载在界面上完全看不见）。现在下载任务独立成区（`#downloads-section` / `#downloads-list`，显示「N 个进行中 / 共 M 个」），进模型页自动恢复，搜索/切页都不再影响。
- **界面视觉体系统一**（纯 CSS，零依赖无构建）：设计 token 集中到 `:root`（颜色/语义底色/圆角/间距/字号/等宽字体/阴影）；卡片、列表行、面板共用同一套外观；标签徽标（量化/上下文/推荐/状态）统一基类；按钮、输入框、下拉框统一圆角与焦点态（新增 token 化 focus ring）；补充滚动条样式。
  - 修掉未定义的 CSS 变量（`--danger` / `--warn` / `--mono` 之前全靠 fallback，现正式定义）。
  - 修「开机自动启动 / 开机自动启动服务」标签被挤成竖排（三行）的排版问题：首个标签不换行，行内嵌的提示独占下一行。
  - 修首页「模型」标签换行的问题（键值行标签 nowrap）。
  - 清理已随「模型测试」页一起作废的样式（`chat-*` / `conv-*` 等 11 个类）。
- 自测 **147 → 156 项**，全绿。

### 4.4.3
- **删掉「模型测试」页**：正式对话请在 Harness 里进行，启动器不再自带测试聊天页（导航从 5 项减为 4 项：主页/模型/设置/维护）。
- **`LLM_ROUTER` 默认改为「自动」**：留空 = `models\` 目录里只要有 gguf 就开 router，于是 **dsh 对话里的模型下拉框会列出全部本地模型**（选谁自动加载谁，每个模型各拿各的上下文）；目录为空时回落单模型（避免 llama-server 无模型可加载而起不来）。设置页下拉框新增「自动（有本地模型就开，推荐）」选项。
- **回补 profile 去重修复**：`patchProfileEntries` 改回 **upsert by id**（先按 id 删旧行再追加），修掉「同 id 只改最后一条、历史重复条目永久堆积」的问题。此前该修复只存在于 launcher-dev 分支、未进生产，实测 profile 里已累积 **33 条完全相同的 `webserver` 条目**。
- **修 router 模型状态条恒为「读不到模型列表」**：`routerModels()` 原按 `{ models: [...] }` + 字符串 `status` 解析，而 llama.cpp b11247 实际返回 OpenAI 风格的 `{ data: [...] }`，每项 `status` 是对象 `{ value, args, preset }` → 解析恒失败返回 `null`。已按实测格式解析（顺带从 `preset` 字段能直接看到每个模型拿到的 `ctx-size`）。
- 自测 139 → **147 项**，全绿。

### 4.4.2
- **修复模型页不显示各模型上下文**：`main.mjs` 的 `listModels()` 用了 `ctxForModel()` 却没从 `core.mjs` 导入，`try/catch` 把 `ReferenceError` 吞掉 → `GET /api/models` 的 `ctx` 全是 `null` → 模型卡片不显示上下文标签。补上导入；并加两条自测断言（静态检查导入 + 接口检查 `ctx` 非 null）防再犯。
- 自测 **136 项**（含上述新增断言），全绿。

### 4.4.1
- **上下文不再谎报（A）**：`syncSettings()` 现在按**服务器实际用的上下文**向 Harness 声明，而不是「按当前配置算出来的值」。`startLlm` 在 spawn 后把实际启动参数（pid/ctx/kvQuant/alias）写入 `logs\llm-run.json`；`syncSettings` 改走 `effectiveCtx()`（服务在跑→读实际值，没跑→按配置算）。修复「改了配置没重启模型→声明 180224 实际 114688→每个请求都被拒」的事故。
- **逐模型自动上下文（B）**：`ctxForModel(path)` 按「模型体积 + 剩余显存 + KV 压缩」逐模型算最大可容纳上下文（与 `resolveCtx` 同公式，作用于任意 gguf 文件）。`buildLlmPreset()` 生成 `models\preset.ini`（`[*]` 默认 + 逐模型节），`startLlm` 在 router 模式传 `--models-preset` + `--models-autoload`——**不同体积的模型各拿各的上下文**，dsh 下拉框选谁加载谁。
- **router 模式默认 autoload（C）**：`startLlm` router 分支加 `--models-autoload`，对话里选模型即自动加载，不用手动点。
- 自测从 111 项增加到 **131 项**（+7 A + 13 B+C），全绿。
- **注意**：preset.ini 必须无 BOM（BOM 导致 llama.cpp 解析失败，实测）；节名 = 文件名去 `.gguf` 后缀（与 `--alias` 一致）。

### 4.4.0
- **本地模型显存优化与多模型热切换**（结合本机 RTX 5090 32GB 实测数据开发）：
  - **KV 缓存压缩开关（`LLM_KV_QUANT`）**：新增设置项，可选 `q8_0`/`q5_0`/`q4_0`。压缩 KV 缓存省下的显存，`auto` 上下文会**自动**换成更大的窗口（否则省下的白省）。实测 Q6_K 开 `q8_0` 后占用从 29.6GB 降到 26.7GB（省 2.9GB），加载 18s→12s，速度几乎无感。开压缩时自动补 `--flash-attn on`（llama.cpp 要求）。
  - **显存占用预估显示**：设置页「上下文长度」下方新增一行，实时显示「模型 X GB + 上下文 Y GB + 其他占用 Z GB = 合计 / 显卡 32 GB」，并判定够不够、还剩多少——**启动前就知道会不会爆显存**，不再点了启动才发现。三项能逐项加起来对上合计（`estimateVram()` 的 `modelMiB` 里含 1.5GB 运行开销，显示时单列出来）。
  - **MoE 专家层放内存（`LLM_CPU_MOE`）**：新增设置项，`all`/前 N 层。为将来的 MoE 模型（如 Qwen3.8-35B-A3B）预留：把部分专家权重放内存、给显存腾地方。密集模型不用设。
  - **多模型 router 热切换（`LLM_ROUTER`）**：开启后 llama-server 用 `--models-dir` 指向 models 目录、按需加载/热切换（不再重启服务）。模型页新增 router 状态条，显示每个模型 `已加载/加载中/未加载`，点「加载/卸载」即时切换（实测 8~18 秒）。新增接口 `GET /api/llm/router/models`、`POST /api/llm/router/load|unload`。router 模式同步时把目录里**所有** gguf 都声明给 Harness（每个模型独立上下文/最大输出）。
- **基线**：当前生产 4.2.2（用户拍板不用 launcher-dev、不碰 4.3.x 的 dsh-brain/任务看板）。版本号取 4.4.0（须 > 已存在的 4.3.1）。
- 自测从 83 项增加到 **111 项**，新增用例覆盖 KV 系数、显存预估结构、router 标记与代理路由、startLlm 参数拼装（KV/MoE/router）、CONFIG_DEFAULTS 新键，以及前端接线（四个设置项 / `#vram-hint` 三项相加 / router 状态条）。
- **注意**：router 模式必须显式给 `-c`（否则用模型原生 262144 上下文、KV 吃满显存）；本机 32GB 一次只装得下一个 27B，故 `LLM_ROUTER_MAX` 默认 1。

### 4.2.2
- **修好「切到本地大模型后第一轮工具调用报 `DeepSeek Messages expected a JSON object`」**：根因是本地模型（llama-server，标准 OpenAI 协议）被错挂在 `llm-deepseek` 适配器（DeepSeek 私有 Messages 协议）上——简单回复碰巧能过，但工具调用参数解析一碰就炸。现在本地模型改走 `llm-pi-ai` 路由下的 `local-llama`（`openai-completions` 协议），云端 `deepseek` 路由一字不动。
- **启动器同步逻辑跟着改**：`syncSettings()` 不再维护 `llm-deepseek` 条目，改为在 `llm-pi-ai` 路由里维护 `local-llama`（保留云端 `deepseek` provider），并把 `agent-default-model` 指向 `local-llama`。重装/重置后不会再踩回错适配器。
- 自测保持 **83/0** 全绿。

### 4.2.1
- **修复「重启 Harness 后界面一直显示正在重启、像是起不来」**（2026-09-24 用户反馈）。查出两个独立原因，都已修：
  - **重启绕过了启动自检**：从对话里点「重启 Harness」走的是旧路径，**没有**走 4.2 新增的启动前体检与失败自愈——所以插件或配置有问题时，重启必然卡死到 90 秒超时。现在重启与首次启动走同一条「先体检、失败就归因重试」的路径。
  - **横幅永远不会消失**：界面弹出「正在重启 Harness……」之后，**没有任何代码把它收掉**，于是横幅一直挂在页面上，看起来就像卡在重启中。现在会等到服务确实回来（或明确失败）再把横幅换掉，并给出「已重启完成」或具体失败原因。
- **顺手修好重启后可能的 401**：令牌文件 `logs\launcher.token` 被删掉时，还活着的启动器实例现在会自己补写回来，不用等到下次重启启动器。
- 自测从 74 项增加到 **83 项**，新增用例专门盯住「重启必须走体检与自愈」「重启横幅必须能收起」这两条，防止再退化。

### 4.2.0
- **新增「启动自检」——启动 Harness 前先自动体检**：把「dsh 起不来」的原因在启动前就找出来，不再靠事后翻日志。检查六项：① Harness 本体是否完整；② profile 配置（`package.json`）能否解析；③ 声明的插件是否都装齐、能否被解析到；④ 插件自己的**运行时依赖**是否缺；⑤ 配置补丁 `cordis.patch.yml` 有没有语法错误；⑥ 会话日志有没有损坏（会让 dsh 报 `corrupt session log`）。
- **自动修复**：缺失依赖自动补装（`dsh plugin --profile web install`）；配置补丁写坏（如重复键导致 `duplicated mapping key`）自动**备份并修好**；实在装不上的插件**自动禁用**并在维护页列出。所有改动都先备份到 `data\_preflight-backup\`，可回滚。
- **启动失败自动自愈**：Harness 没起来时，自动从本次启动的日志里**定位是哪个插件害的**（`failed to import loader entry … (<包名>)`，或从报错路径反查插件目录），禁用该插件后**自动重试**（最多 3 轮）。定位不到具体插件时**不瞎猜、不乱删**，如实报错；Harness 自身内部包缺失也不会被误判成插件问题。
- **启动失败报错更快更准**：dsh 因插件/配置问题起不来时是**秒级退出**，以前会傻等到 90 秒超时才报错（感觉像卡住）。现在一旦发现进程已退出就立刻报「Harness 进程已退出」并附上真实日志原因。实测同一故障从 90 秒缩短到约 7 秒。
- **维护页新增「启动自检」区块**：展示最近一次启动的体检结论、本次自动处理了什么，并提供「重新检查」（只读，不改任何文件）与「一键修复」按钮。新增接口 `GET /api/preflight`、`POST /api/preflight/repair`、`POST /api/preflight/enable`（恢复被禁用的插件）。
- 自测从 58 项增加到 **74 项**，新增用例覆盖失败归因、YAML 检查（含「同级列表项不算重复键」这类曾误报的坑）、插件禁用与恢复回滚。

### 4.1.9
- **去掉免登录开机（回到只登录后启动）**：此前用「计划任务（开机触发 + SYSTEM）+ 登录项」双机制实现无人登录也能跑服务，但它让**两个实例并存**（SYSTEM 会话 0 + 登录会话 1），带来三个问题：① 开机时 SYSTEM 实例正忙于加载本地大模型，登录实例的附着探测容易超时 → 退化成随机端口 → 界面提示「端口已占用」；② 服务归属混乱——llama 是 SYSTEM 实例的子进程，登录实例的 `llm.pid` 却是空的，界面上点「停止全部」停不掉；③ SYSTEM 实例在会话 0 没有界面，用户看不到它在管什么。现在**只保留登录项**：登录后拉起启动器（托盘/窗口），配合「开机自动启动服务」自动拉起本地模型与 Harness。开机到登录之间不跑任何东西；「免登录也要能用」改由用户自己的远程控制方案解决。
- **自动清理历史遗留的计划任务**：`setAutoStart` / `isAutoStart` 每次都会顺手删除旧版本创建的 `DSH Launcher Autostart` 任务，避免升级后它继续把 SYSTEM 实例拉起来。

### 4.1.8
- **修复托盘「退出」点了没反应**：托盘菜单曾先置位退出标志、再调用退出流程，而退出流程开头会因该标志直接返回 → 什么也不做（死锁）。现统一由退出流程自己置位；并加 **8 秒兜底强制退出**，避免子进程卡住时退不掉。
- **附着模式退出说明**：登录后附着的窗口退出时，会明确提示「后台服务由开机实例托管、仍在运行」，不再让人误以为没退干净。
- **修复免登录开机的双实例冲突**：附着探测改为**重试**（开机时 SYSTEM 实例的令牌文件可能尚未落地，一次探测容易误判为「没有已运行后端」）；若确认端口被**同目录的自家实例**占用，则提示并退出，不再退化成「换随机端口 + 已有实例退出」——那正是「占着 7610 却不响应」的僵尸实例成因。
- **开机自启带服务加跨实例文件锁**：SYSTEM 开机实例与登录实例不再各拉一份本地大模型（此前会导致同一模型被加载两次、显存/内存争抢，表现为**切换本地模型卡住**）。锁带过期时间，进程崩溃留下的陈锁会被后续实例接管。
- **保留「一台机器跑两套独立 harness」场景**：端口被**其它安装**占用时，仍按原逻辑改用随机端口，行为不变。

### 4.1.7
- **开机自启免登录**：「开机自动启动」不再只写登录项（`HKCU\...\Run`，必须登录后才跑），而是同时创建一个**计划任务**（开机即触发、以 SYSTEM 运行）——机器一开机启动器就在后台静默运行，**无需任何人登录**（配合「开机自动启动服务」即可开机即起本地模型 + Harness）。用户登录后，登录项仍会在用户会话里拉起一个实例；它检测到开机实例已持有后端时会**附着**其界面：托盘图标和窗口照常可用，但不占用端口、不重复拉起服务，退出也只关自己的窗口、不影响开机实例里的服务。

### 4.1.6
- **启动器去掉「对话管理」，删除功能搬到 Harness 网页端**：主页不再显示对话管理卡片（列表/删除/清空），相关后端接口一并移除。改为在 dsh 网页（3080）内新增对话管理：右侧边栏新增「对话」标签（列出全部对话——标题/时间/大小，可逐条删除、一键清空），且每个对话的标题栏新增删除按钮。删除直接清理 dsh 会话存储（`data\sessions` 下对应目录），**正在运行中的对话会拒绝删除**；删除后左侧对话树自动刷新，若删的是当前对话会自动跳到最近的其他对话。

### 4.1.5
- **重启后任务自动继续（重启续跑）**：重启 Harness 不再把进行中的对话「停在那」。新实例恢复 dsh 就绪后，启动器会自动通过 dsh 网页协议向目标会话发一条「继续」用户消息，让 agent 接着跑，无需人工点一下。目标会话：重启请求可显式指定（`POST /api/launcher/restart` body `{sessionId, resumeText}`），缺省自动取**最近更新过的对话**（旧实例是旧版本、没写意图文件时也照常生效）。会话存于磁盘、重启不丢。

### 4.1.4
- **「开机自动启动服务」独立选项**：设置页「启动器」区新增独立开关，与「开机自动启动」分开控制。勾选后，开机（静默模式）时除进托盘外还会自动启动本地大模型和 Harness；不勾选则开机只进托盘、服务保持停止。同样只在干净开机时生效，「重启生效」仍按退出前状态恢复。

### 4.1.3
- **开机自启带起服务**：开启「开机自动启动」后，开机时启动器（静默模式）除了进托盘，还会**自动启动本地大模型和 Harness**，开机即用。只在干净开机（无服务状态文件）时生效；「重启生效」仍优先按「恢复退出前运行中的服务」执行，你手动停掉的服务不会被误拉起。

### 4.1.2
- **修复「打开目录」按钮点了没反应**（关于页的数据/日志/模型/配置/启动器目录）：打开目录的助手脚本原来用「分离式（detached）PowerShell」方式启动，而 Win11 24H2 上这种启动法会让 powershell 静默退出（退出码 0、脚本根本不执行），导致按钮毫无反应。已去掉 `detached` 启动参数（助手脚本正常打开目录并把窗口提前），并加了启动失败日志便于排查。

### 4.1.1
- **修复维护页「环境诊断 / 版本管理」空白**：主页「本地模型快捷卡片」引用了只定义在维护页里的变量 `activeModel`，严格模式下状态刷新一执行就抛 ReferenceError，还被整体误报成「后端不可用」——诊断列表卡在「加载中……」、版本表空着。现在 `activeModel` 从状态数据里取、主页/维护页共用；渲染出错时显示真实错误信息，不再误报后端不可用。
- **修复版本管理「最新 未检查 · 已是最新」矛盾**：组件未检查过更新时，`updateAvailable` 现在返回 `null`（未知）而不是 `false`，不再提前显示「已是最新」、也不再提前禁用「更新」按钮。
- **内置更新日志补上缺失的 4.1.0 条目**（维护页「更新日志」展开可见）。

### 4.1.0
- **修复「dsh 起不来」**：web profile 的 `cordis.patch.yml` 里 webserver 段会覆盖 `dsh web --port`，导致改 `DSH_PORT` 不生效、端口回退也撞回原端口（EADDRINUSE）；现在启动前把该段 port 同步为实际端口。
- **修复启动失败报错**：dsh「先监听后崩溃」时 state.dsh 已被清空，原先给 state.dsh.url 赋值会抛 TypeError 掩盖真实原因；现在启动失败能看到实际报错。

### 4.0.0
- **全新图标**：exe / 窗口 / 任务栏 / 网页标签统一为「深蓝底白色闪电」（`gui\icon.png` + `launcher.ico`）。
- **系统托盘**：关窗收进托盘、服务不停（本地大模型后台继续运行）；托盘菜单可「打开启动器 / 退出」，只有明确退出才停全部服务。
- **开机自启**：设置页新增「开机自动启动」开关，开机后台静默运行（`--silent`，只进托盘不弹窗）；写注册表 `HKCU\...\Run`。
- **更新提示**：启动时自动检查（GitHub 最新 release / 清单），发现新版本主页顶部横幅提示，可一键更新或忽略本次。
- **版本切换**：维护页可在「已安装版本 + GitHub 全部历史版本」之间切换（任意历史版本自动从 GitHub 下载）；harness / llama / node 同样支持按已安装备份切换 + 「更新说明」外链。
- **对话管理**：主页新增「对话管理」卡片 —— 列出全部对话（id / 时间 / 大小），逐条删除 / 一键清空 / 打开对话文件夹。
- **模型下载**：下载条模型名移到进度条上方；新增「删除任务」按钮（停下载 + 删临时文件 + 移除记录）。
- **主页快捷**：组件版本卡片加「启动器地址 + 复制」；底部加「对话管理」「本地模型」快捷卡片。
- **关于页**：新增启动器主要功能说明 + GitHub 地址；目录按钮改用 `explorer.exe` 直开（修复「打开目录」按钮偶发不激活）。

### 3.6.0
- **本地模型支持视觉（图像理解）**：设置页新增「视觉投影器 LLM_MMPROJ」（相对或绝对路径，留空 = 纯文本）。配置后「启动/重启本地模型」自动追加 `--mmproj` 参数加载视觉投影器权重（llama.cpp b10941+ 自带 mtmd 多模态后端），同时 `settings.yaml` 的本地模型条目声明 `inputModalities: [text, image]`，Harness 即可向本地模型发送图片（如 `read_image` 工具读取本地图片后提问）。投影器文件在模型广场下载（mmproj 也是 `.gguf` 后缀，可正常搜索/下载）。
- `/api/status` 的本地模型状态新增 `mmproj` 字段（已配置的投影器路径，未配置为 null）。

### 3.5.4
- **最大输出改独立设置**：设置页新增「最大输出 LLM_MAXTOKENS」下拉菜单（自动 / 4K / 8K / 16K / 32K / 64K / 128K）。自动时按当前模型自身上限算（不再写死 32K，换模型自动适配）。
- **自动时提示实际值**：上下文长度 / 最大输出选「自动」时，下方实时显示实际生效值（如 实际 192K / 实际 32K），方便确认。

### 3.5.3
- **设置页「上下文长度」改下拉菜单**：可选 自动（按显存）/ 32K / 64K / 128K / 192K / 256K，默认值改为 auto，不用再手填数字。

### 3.5.2
- **上下文长度 / 最大输出自动调节**：LLM_CTX=auto 时按显存 + 模型结构（gguf 探测 KV 缓存）自动选出能容纳的最大上下文（本机 32GB：128K→192K），最大输出自动对齐模型上限 32K。

### 3.5.1
- **模型最大输出 maxTokens 8K→16K**：长回答（写文章 / 长代码）不再被截断；短问答不受影响（16K 是上限，答完即停）。

### 3.5.0
- **下载提速**：中国镜像（默认 hf-mirror，可用 DIRECT_HOSTS 追加）自动直连、绕开海外代理。实测模型下载 4.5→21 MB/s（快 4.7 倍）；GitHub 等其余源仍走 DOWNLOAD_PROXY（小文件快 6 倍）。
- **设置新增「直连主机 DIRECT_HOSTS」**（逗号分隔），默认自动包含 HUB_MIRROR 主机。

### 3.4.0
- **本地模型状态修正（外部启动）**：本地大模型由启动器之外的路径启动（如 `dsh-tasks` 插件的 Auto 本地切换直接拉起 `llama-server`）时，pid 文件为空，状态页此前误报「未启动」而实际可用。现 `/api/status` 在 pid 缺失时补一次健康探测（`/v1/models` 200 即视为运行中，并回填端口占用者 pid）。
- **「启动本地模型」报错更准**：端口被「同一个」本地模型占用（健康检查通过）时，提示改用「重启本地模型」，不再误导用户去改 `LLM_PORT`。

### 3.3.2
- **下载代理**：设置页新增 `DOWNLOAD_PROXY`（如 `http://127.0.0.1:10808`，留空为直连）。直连 GitHub 不稳定时，所有 curl 下载（启动器更新包 / 模型文件 / node、llama.cpp 运行时）与更新清单请求都改经代理；代理模式下 HEAD 与清单抓取走 curl（Node fetch 不吃代理）。

### 3.3.1
- **exe 提示文案修正**：缺失必要组件时不再提示「请先运行 setup.bat」（该脚本已随 V2 退役），改为「请检查 DSH 启动器是否完整解压」。

### 3.3.0
- **目录结构去 -v3**：`server/ gui/ electron/` + 入口 `launcher.bat`、`启动器.bat/vbs`、`dsh-launcher.exe`、`launcher.cs`、`test/`；electron 运行时移至 `runtime\electron`（与 `runtime\node` 并列）；V2 组件退役（源码备份至 GitHub 仓库 `stoneyf/dsh-launcher-v2`）。
- **GitHub 更新源**：自更新默认走 GitHub Releases —— 维护页「检查更新」读取 `https://raw.githubusercontent.com/stoneyf/dsh-launcher/main/launcher-manifest.json`（稳定地址，永远指向最新 release 的 zip）。发版用 `scripts\publish.ps1`（打包 + manifest + commit + tag + release 一键完成）。网络不佳时可在设置里把更新源临时改为 ghproxy 前缀或本地文件。
- **令牌文件**：`logs\launcher.token`（每次启动重新生成）。

### 3.2.0
- **启动器重启续会话**：`POST /api/launcher/restart` → 退出并在 quit 事件里 relaunch；shutdown 时把 dsh/llm 运行态写入 `data/launcher-services.json`，新实例启动后自动拉起对应服务，浏览器 cookie 保证会话续接。
- **关闭窗口再打开也能自动恢复（修复）**：此前状态文件只在「主动重启」路径写入，普通关窗/重开（`window-closed`）不会恢复 dsh。现改为：任何退出原因下只要有服务在运行就写状态文件；恢复前 `waitPortFree` 等端口释放，避免「端口已被占用」冲突。Electron 后端的 console 输出同步转发到 `logs\electron.log`（GUI 模式下不再静默失败）。
- **自测扩充**：selftest 新增第 ⑨ 阶段「第二实例自动恢复」，共 32 项检查全部通过；另附 `test\copy-restart-test.mjs` 真实环境副本测试（独立端口 7611/3081：起 dsh → 重启 → 新实例自动恢复 dsh → 状态文件消费，8 项通过）。
- **模型广场介绍 + 硬件建议**：搜索结果带派生简介（参数规模 / MoE 激活 / 能力标签，HF 搜索接口本不带正文）；选中仓库后展示 README 简介 + license，并按本机内存 / NVIDIA 显存对每个 GGUF 量化文件评级（可上显存 / GPU+CPU / 内存宽裕 / 紧张 / 超出），给出推荐下载文件与一句话建议。
- **关于页目录按钮**：改用 PowerShell helper（`open-dir-helper.ps1`）枚举 `CabinetWClass` 窗口，命中已存在目录则前置显示、并关闭同目录的重复/隐藏窗口；Win11 per-window-process Explorer 下不再「按钮失效」。
- **启动器 exe**：新增 `dsh-launcher.exe`（C# 无控制台入口，`launcher.cs` 用 `csc` 编译），双击即用；无 Electron 时回退纯 Node 浏览器模式。

### 3.1.0
- **启动器自更新**：维护页「启动器版本」卡片支持检查更新 / 更新 / 回滚 / 重启生效；清单来自设置里的「更新源」（http(s) 地址或本地文件路径），更新前自动备份到 `launcher-backup-{版本}`（保留 3 份），回滚一键恢复。
- **主题**：深色 / 浅色 / 跟随系统（设置页即时生效，持久化到 `config`），控制台与日志框配色随主题切换。
- **模型广场增强**：进页面自动搜索、搜索结果分页「加载更多」、搜索历史 chips（≤8 条）、文件列表可按文件名筛选 + 按大小/名称排序、量化标签与「已安装」标记、仓库页/文件直链外链、下载条实时显示速度与剩余时间。
- **隐藏 cmd 窗口**：双击入口走 `启动器.vbs` / `dsh-launcher.exe`（无 cmd 窗口）；`launcher.bat` 为 ASCII 引擎，`启动器.bat` 为窗口版排障入口。
- **关于页修复**：四个目录按钮改用 `cmd /c start` 打开（解决 explorer 复用已有实例导致窗口不激活的「失效」问题）；新增「打开配置目录」、版本号与 Changelog 展示。

### 3.0.0
- 首个独立版本：启动器编排重启（202 + SSE 阶段推送）、陈旧状态自愈、孤儿端口查杀、GUI 实时重启进度条、版本管理（harness/llama/node 检查/更新/回滚）、模型广场、下载续传。

## 核心设计：agent 重启 dsh 不断会话

**核心问题：agent（harness 里的会话）重启 dsh 时，自己的命令进程会随 dsh 一起死，重启永远完不成。** 方案：重启由启动器编排，agent 只发一个 API 请求。

| 能力 | 说明 |
|---|---|
| `POST /api/services/dsh/restart` | 立即返回 **202**，后台完成：杀 dsh → 查杀 3080 上的孤儿占用者 → 等端口释放（20s）→ 由启动器 spawn 新 dsh → 解析新 token URL |
| `POST /api/services/llm/restart` | 同上（llm 用 30s 就绪等待） |
| `GET /api/services/events` | SSE 实时推送重启阶段：`stopping → killing-port-holder → waiting-port → starting → loading → ready`（或 `error` + 原因） |
| `POST /api/launcher/restart` | 启动器自身重启（自更新/回滚后生效）：写服务状态 → 退出 → relaunch → 新实例自动恢复 dsh/llm |
| 陈旧状态自愈 | start 前先检查内存状态与 pid 文件/进程存活，不一致自动清除（`stale-state-cleared`） |
| 端口查杀 | 重启前用 `netstat -ano` 找出占用目标端口的孤儿进程并整树杀掉（排除 dsh 自身 pid） |
| 严格端口 | 重启不走端口回退（不再悄悄落到 3081），端口占着就报错 |
| 并发保护 | 同一服务重启中重复提交 → **409** |

浏览器会话不断的原因：dsh 用**签名 cookie**（30 天有效，密钥在 `data/.credentials.yaml`），dsh 重启后密钥还在 → 页面短暂断连后自动重连，用户无感。

### agent 重启协议（给 harness 里的会话看）

agent 的 shell 环境变量里有 `DSH_HOME`（指向启动器的 `data\`），启动器根目录 = `DSH_HOME` 的父目录：

```powershell
$root = (Split-Path $env:DSH_HOME -Parent)
$token = (Get-Content (Join-Path $root 'logs\launcher.token')).Trim()
$port = 7610   # config\launcher.env 的 LAUNCHER_PORT
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/services/dsh/restart" -Headers @{Authorization="Bearer $token"}
# 可选：轮询 GET /api/status 直到 restarting.dsh 为 ready 或消失
```

要点：**不要自己 taskkill dsh，不要自己 spawn dsh** —— 一切交给启动器。

## 目录结构

```
D:\dsh-launcher\
  server\        后端（Node 原生 http，零依赖；含 open-dir-helper.ps1）
  gui\           前端 SPA
  electron\      Electron 壳（主进程即后端宿主）
  runtime\       运行时：node\ 与 electron\（gitignore，setup 安装）
  test\          selftest.mjs + mock-dsh.js + copy-restart-test.mjs
  scripts\       publish.ps1（GitHub 发版）
  dsh-launcher.exe  双击启动入口（C# 无控制台，推荐）
  启动器.vbs      双击启动（隐藏窗口，exe 的替代品）
  启动器.bat      窗口版排障入口（调用 launcher.bat）
  launcher.bat    ASCII 启动引擎：有 Electron 用 Electron，否则纯 Node + 浏览器
  launcher.cs     启动器 exe 源码（csc 编译，见下）
  launcher-manifest.json  GitHub 更新清单（publish.ps1 生成并提交）
  config\ data\ logs\ models\ harness\ llm\ plugins\  运行时数据（gitignore）
  launcher-backup-{版本}\  自更新/回滚备份（保留 3 份）
```

编译启动器 exe（无需 VS）：

```powershell
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /optimize /codepage:65001 /out:dsh-launcher.exe launcher.cs
```

## GitHub 更新

- 仓库：`stoneyf/dsh-launcher`（私有）；V2 源码备份：`stoneyf/dsh-launcher-v2`（私有）。
- 发版：`scripts\publish.ps1` → 打包受管目录（`server/ gui/ electron/` + 入口文件）为 `launcher-v{版本}.zip` → 生成 `launcher-manifest.json`（version/notes/url 指向 release 资产）→ 提交清单到 main → 打 tag `v{版本}` → 创建 GitHub Release（附件 zip + manifest）。
- 本机更新源（`config\launcher.env`）：
  ```
  LAUNCHER_UPDATE_URL=https://raw.githubusercontent.com/stoneyf/dsh-launcher/main/launcher-manifest.json
  ```
  main 分支的 manifest 永远描述最新 release，维护页「检查更新」即可发现新版本；安装后点「重启」生效（更新前自动备份，可回滚）。
- 网络不佳：把 `LAUNCHER_UPDATE_URL` 临时改为 `https://ghproxy.com/https://github.com/...` 前缀或本地 zip/manifest 文件路径。

## 自测

```powershell
D:\dsh-launcher\runtime\node\node.exe test\selftest.mjs
```

用 fixture 隔离（mock dsh 监听 3999，后端 7999），覆盖 9 个阶段 32 项检查：fixture → 后端启动 → 状态/token → dsh 启动 → dsh 重启全流程（202/409/SSE 阶段/新 pid/新 URL）→ 陈旧状态自愈 → 孤儿端口查杀 → llm 错误路径 → 第二实例自动恢复。`test\selftest.steps.log` 有无缓冲步骤日志。

## 已知限制

- `portHolderPids` 用 `netstat` 解析（无额外依赖，够用；极端并发下可能漏判，20s 等待兜底）。
- llm 重启的错误详情保留 120s 供 GUI 展示；dsh 的 ready 状态保留 15s。
- 同一台机器不能同时跑两个启动器实例监听同一 LAUNCHER_PORT（EADDRINUSE 会随机端口回退并写日志）。
