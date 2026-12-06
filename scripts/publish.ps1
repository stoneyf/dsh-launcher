# ============================================================
#  DSH 启动器 GitHub 一键发版
#  用法:  pwsh scripts\publish.ps1 -Notes "本版本说明"
#  可选:  -Repo stoneyf/dsh-launcher  -Token <PAT>  -Force（同名 release 已存在时覆盖）
#  流程:  读 server\core.mjs 的版本号
#        → 打包受管文件（server\ gui\ electron\ + 入口文件）为 dist\launcher-v{版本}.zip
#        → 生成 launcher-manifest.json（url 指向 release 资产）
#        → git 提交清单 + 打 tag
#        → 创建 GitHub Release 并上传 zip + manifest 两个资产
#  与 server\launcher-update.mjs 的 MANAGED_DIRS / MANAGED_FILES 保持一致。
# ============================================================
param(
  [string]$Notes = '',
  [string]$Repo = 'stoneyf/dsh-launcher',
  [string]$Token = '',
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
# 2026-11-08：发版实测 `git push` 会卡在凭据管理器（GCM）的交互提示上，脚本同步等待 → 挂死。
# 统一强制非交互；若本机 gh 已登录，则用它的 token 走 http.extraheader 推送
# （不进 .git/config、也不会被凭据管理器拦）。
$env:GIT_TERMINAL_PROMPT = '0'
$env:GCM_INTERACTIVE = 'never'
$env:GIT_ASKPASS = 'echo'
# 2026-12-06 修（v5.1.7 实际踩到）：原来把 `-c credential.helper= -c http.extraheader=...`
# 作为参数数组传给 git，PowerShell 5.1 的 Start-Process 会把它 join 成一个字符串 →
# git 报 `unknown option: -c credential.helper= -c http...`，main 和 tag 都推不上去。
# 改用 git 原生支持的**环境变量配置**（GIT_CONFIG_COUNT/KEY/VALUE），完全不往命令行塞参数：
# Start-Process 会继承环境变量，行为稳定。注意 Windows 上环境变量不能设为空字符串
# （设空等于删除），所以只配 extraheader 这一条即可，git 拿到 Authorization 就不会再问凭据。
function Enable-PushAuthEnv {
  try {
    $t = (& gh auth token 2>$null | Select-Object -First 1)
    if ($t -and $t.Trim().Length -gt 10) {
      $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("x-access-token:$($t.Trim())"))
      $env:GIT_CONFIG_COUNT = '1'
      $env:GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader'
      $env:GIT_CONFIG_VALUE_0 = "AUTHORIZATION: basic $b64"
      return $true
    }
  } catch { }
  return $false
}

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# PS 5.1 会把原生命令（git）的 stderr 转成错误记录；EAP=Stop 下即使命令实际
# 成功也会中断脚本（git 的进度/结果信息恰恰都走 stderr）。统一经此函数调用
# git：临时降 EAP，按退出码判定成败。
#
# 2026-10-05 修：原来用 `& git @GitArgs 2>&1 | Out-String` + $LASTEXITCODE —— 在 PS 5.1 下
# **不可靠**：git 往 stderr 写东西时管道会吞掉输出（实测 `rev-parse HEAD` 拿到空串），
# 退出码也可能丢（实测 `git diff --cached --quiet` 明明返回 1 却被当成 0）→ 于是
# 「manifest 变了」被误判成「无变化、跳过提交」，线上 manifest 停在旧版本、Release 白建。
# 现在改用 Start-Process 分别重定向 stdout/stderr，退出码取进程对象的 ExitCode，稳。
function Run-Git {
  # 2026-10-29 修：原来没有 ValueFromRemainingArguments，PowerShell 只绑定第一个位置参数，
  # 于是 git add/diff/tag/rev-parse 实际只收到子命令名（后面的参数全丢）——表现为
  # 「manifest 无变化、跳过提交」「HEAD= 空串」，Release 半途失败且自检把整条提交打出来。
  param([Parameter(ValueFromRemainingArguments = $true)][string[]]$GitArgs)
  $outFile = [IO.Path]::GetTempFileName()
  $errFile = [IO.Path]::GetTempFileName()
  try {
    # 2026-10-29 再修：Start-Process 拼命令行时不会给含空格的参数加引号，
    # `commit -m "Release v4.5.8 manifest"` 会被拆成三个参数（pathspec 报错）。
    $quotedArgs = $GitArgs | ForEach-Object { if ($_ -match "\s") { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }
    $proc = Start-Process -FilePath 'git' -ArgumentList $quotedArgs -NoNewWindow -Wait -PassThru `
      -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    $text = ([IO.File]::ReadAllText($outFile)) + ([IO.File]::ReadAllText($errFile))
    [pscustomobject]@{ Code = $proc.ExitCode; Out = $text }
  } finally {
    Remove-Item $outFile, $errFile -Force -ErrorAction SilentlyContinue
  }
}

# ---------- 1) 版本号 ----------
$core = Get-Content (Join-Path $root 'server\core.mjs') -Raw -Encoding UTF8
if ($core -notmatch "LAUNCHER_VERSION\s*=\s*'([^']+)'") { throw '无法从 server\core.mjs 解析 LAUNCHER_VERSION' }
$ver = $Matches[1]
$tag = "v$ver"
$zipName = "launcher-$tag.zip"
$zipPath = Join-Path $root "dist\$zipName"
New-Item -ItemType Directory -Force -Path (Join-Path $root 'dist') | Out-Null
Write-Host "[publish] 版本 $ver（tag $tag）"

# ---------- 2) 受管文件清单（与 launcher-update.mjs 同步） ----------
$managedDirs = @('server', 'gui', 'electron')
$managedFiles = @('launcher.bat', '启动器.bat', '启动器.vbs', 'dsh-launcher.exe', 'launcher.cs', 'README.md')
$items = @()
foreach ($d in $managedDirs) {
  $p = Join-Path $root $d
  if (-not (Test-Path $p)) { throw "缺少目录 $d" }
  $items += $p
}
foreach ($f in $managedFiles) {
  $p = Join-Path $root $f
  if (-not (Test-Path $p)) { throw "缺少文件 $f" }
  $items += $p
}

# ---------- 3) 打 zip ----------
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
Compress-Archive -Path $items -DestinationPath $zipPath
$zipSize = (Get-Item $zipPath).Length
Write-Host "[publish] 已打包 $zipName（$([math]::Round($zipSize / 1kb, 1)) KB）"

# ---------- 4) manifest（UTF8 无 BOM） ----------
$zipUrl = "https://github.com/$Repo/releases/download/$tag/$zipName"
$manifestBody = [ordered]@{ version = $ver; notes = $Notes; url = $zipUrl }
$manifestJson = ($manifestBody | ConvertTo-Json -Depth 4)
$manifestPath = Join-Path $root 'launcher-manifest.json'
[IO.File]::WriteAllText($manifestPath, $manifestJson, (New-Object Text.UTF8Encoding($false)))
Write-Host "[publish] manifest -> $zipUrl"

# ---------- 5) git 提交 + tag ----------
# 顺序很重要（2026-09-24 踩坑）：必须**先提交 manifest、再打 tag**。
# 之前 tag 打在 manifest 提交之前，导致 tag/Release 指向的提交里 manifest 还是上一个版本，
# 而「检查更新」读的是 main 分支上的 launcher-manifest.json —— 版本对不上。
# 2026-12-06 修（v5.1.1/v5.1.2/v5.1.3/v5.1.7 都踩到）：原来只 `git add launcher-manifest.json`，
# 于是代码改动全留在工作区、tag 打在只含 manifest 的提交上（线上代码比 tag 落后）。
# 现在整树 add（.gitignore 已排除 dist/、logs/、backup-* 等非发布产物）。
$r = Run-Git add -A
if ($r.Code -ne 0) { throw "git add 失败`n$($r.Out)" }
$r = Run-Git diff --cached --quiet
if ($r.Code -ne 0) {
  $r = Run-Git commit -m "Release $tag（代码 + manifest）"
  if ($r.Code -ne 0) { throw "git commit 失败`n$($r.Out)" }
} else {
  Write-Host '[publish] 没有待提交的改动，跳过提交'
}
# 先推 main（manifest 已进去），确保 release/检查更新读到的 manifest 与本次版本一致
$authByEnv = Enable-PushAuthEnv
if (-not $authByEnv) { Write-Host '[publish] 未取到 gh token，push 可能走凭据管理器（非交互下会失败）' }
$r = Run-Git push origin main
if ($r.Code -ne 0) { Write-Host "[publish] 警告: git push main 失败（可稍后手动重推）`n$($r.Out)" }
# 再打 tag（此时指向已含新 manifest 的提交）；失败必须中断，否则会出现
# 「远程 tag 指向旧提交」的错位（历史上发生过）
$r = Run-Git tag -f $tag
if ($r.Code -ne 0) { throw "git tag $tag 失败`n$($r.Out)" }
$headAfter = ((Run-Git rev-parse HEAD).Out -replace '\s', '')
# 修 2026-10-03/10-04 两次踩到的崩溃：$headAfter 为空或含 BOM/短串时，.Substring(0,7) 会抛
# "Index and length must refer to a location within the string" —— 而它发生在「zip 已打包、
# manifest 已写、tag 已打」之后，会让脚本半途倒下（包和 tag 有了、GitHub 上没有 Release）。
$headShort = if ($headAfter.Length -ge 7) { $headAfter.Substring(0, 7) } else { $headAfter }
Write-Host "[publish] HEAD=$headShort tag=$tag"

# ---------- 5b) 自检：HEAD 里的 manifest 必须已经是本次版本 ----------
# 2026-10-05 新增。此前 Run-Git 不可靠导致「manifest 明明变了却被判成无变化、跳过提交」，
# 脚本照样往下走：Release 建了、资产传了，但 main 上的 manifest 仍是旧版本 → 启动器
# 「检查更新」永远看不到新版本。这种失败是**静默**的，所以这里显式断言一次。
$headManifest = (Run-Git show "HEAD:launcher-manifest.json").Out
if ($headManifest -notmatch ('"version"\s*:\s*"' + [regex]::Escape($ver) + '"')) {
  throw "自检失败：HEAD 里的 launcher-manifest.json 版本不是 $ver（说明 manifest 没被提交）。`n请检查上面的 git 提交/推送步骤，或手动提交 manifest 后重跑。`n$headManifest"
}
Write-Host "[publish] 自检通过：HEAD 里的 manifest 版本已是 $ver"

# ---------- 6) GitHub token ----------
# 2026-11-08：git credential fill 会弹凭据管理器窗口并无限等待（本次发版就这样卡死过）。
# 优先用 gh CLI 的 token（keyring，有 repo scope），取不到再退回 credential fill。
if (-not $Token) {
  try { $ghTok = (& gh auth token 2>$null | Select-Object -First 1); if ($ghTok) { $Token = $ghTok.Trim(); Write-Host '[publish] 使用 gh CLI 的 token' } } catch { }
}
if (-not $Token) {
  # 无 BOM 临时文件 + 文件重定向（部分环境下管道 stdin 带 BOM/编码问题，
  # git 会报 "refusing to work with credential missing protocol field"）
  $stamp = [guid]::NewGuid().ToString('N')
  $credInFile = Join-Path $env:TEMP "dsh-publish-cred-$stamp.txt"
  $credOutFile = Join-Path $env:TEMP "dsh-publish-cred-out-$stamp.txt"
  [System.IO.File]::WriteAllLines($credInFile, @("protocol=https", "host=github.com", "path=$Repo", ""), [System.Text.UTF8Encoding]::new($false))
  $null = Start-Process -FilePath 'git' -ArgumentList 'credential', 'fill' -RedirectStandardInput $credInFile -RedirectStandardOutput $credOutFile -NoNewWindow -Wait -PassThru
  $credOut = @(Get-Content $credOutFile -ErrorAction SilentlyContinue)
  Remove-Item $credInFile, $credOutFile -ErrorAction SilentlyContinue
  $Token = $null
  foreach ($line in $credOut) { if ($line -like 'token=*') { $Token = ($line -replace '^token=', '').Trim() } }
  if (-not $Token) { foreach ($line in $credOut) { if ($line -like 'password=*') { $Token = ($line -replace '^password=', '').Trim() } } }
  if (-not $Token) { throw 'git credential fill 未返回 token（先手动 git push 一次以缓存凭据）' }
}
$api = "https://api.github.com/repos/$Repo"
$headers = @{ Authorization = "Bearer $Token"; 'User-Agent' = 'dsh-publish'; Accept = 'application/json' }

# ---------- 7) 创建 Release（-Force 时先删同名） ----------
if ($Force) {
  try {
    $exist = Invoke-RestMethod -Uri "$api/releases/tags/$tag" -Headers $headers
    Invoke-RestMethod -Method Delete -Uri "$api/releases/$($exist.id)" -Headers $headers | Out-Null
    Write-Host "[publish] 已删除旧 release $tag"
  } catch {
    # 不存在则忽略
  }
}
$relBody = [ordered]@{
  tag_name = $tag
  target_commitish = 'main'
  name = $tag
  body = $Notes
  draft = $false
  prerelease = $false
}
$relJson = $relBody | ConvertTo-Json -Depth 4
# 用 UTF-8 字节发 body（PS5.1 字符串 body 遇多行中文会被 GitHub 400 "Problems parsing JSON"）
$rel = Invoke-RestMethod -Method Post -Uri "$api/releases" -Headers $headers -Body ([System.Text.Encoding]::UTF8.GetBytes($relJson)) -ContentType 'application/json; charset=utf-8'
$relId = $rel.id
Write-Host "[publish] Release 已创建: $relId"

# ---------- 8) 上传资产（必须走 uploads.github.com；
#    api.github.com 的 assets POST 在国内网络下会 404，2026-09-09 实测） ----------
$assetHeaders = @{ Authorization = "Bearer $Token"; 'User-Agent' = 'dsh-publish'; 'Content-Type' = 'application/octet-stream' }
$upApi = "https://uploads.github.com/repos/$Repo"
Invoke-RestMethod -Method Post -Uri "$upApi/releases/$relId/assets?name=$zipName" -Headers $assetHeaders -InFile $zipPath | Out-Null
Write-Host "[publish] 已上传 $zipName"
Invoke-RestMethod -Method Post -Uri "$upApi/releases/$relId/assets?name=launcher-manifest.json" -Headers $assetHeaders -InFile $manifestPath | Out-Null
Write-Host "[publish] 已上传 launcher-manifest.json"

# ---------- 9) 推 tag ----------
$r = Run-Git push origin $tag
if ($r.Code -ne 0) { throw "git push tag 失败（网络抖动时可手动重推）`n$($r.Out)" }
# 2026-12-06 加：推送后核对「本地 tag = HEAD = 远程 tag = 远程 main」——v5.1.3 曾出现
# 远程 tag 指向旧提交（gh release create 顺手在旧位置建了 tag，而我们的 push 又失败）。
$headNow = ((Run-Git rev-parse HEAD).Out -replace '\s', '')
$tagNow = ((Run-Git rev-parse "refs/tags/$tag").Out -replace '\s', '')
$remoteTag = ((Run-Git ls-remote origin "refs/tags/$tag").Out -replace '\s', '')
$remoteMain = ((Run-Git ls-remote origin refs/heads/main).Out -replace '\s', '')
$headShort2 = $headNow
if ($headNow.Length -ge 7) { $headShort2 = $headNow.Substring(0, 7) }
if ($headNow -and $tagNow -and ($headNow -ne $tagNow)) { throw "自检失败：本地 tag 与 HEAD 不一致（tag=$tagNow head=$headNow）" }
if ($remoteTag -and (-not $remoteTag.StartsWith($headNow))) { throw "自检失败：远程 tag 指向 $remoteTag，不是 HEAD $headNow" }
if ($remoteMain -and (-not $remoteMain.StartsWith($headNow))) { throw "自检失败：远程 main 指向 $remoteMain，不是 HEAD $headNow" }
Write-Host "[publish] 自检通过：tag / HEAD / 远程 tag / 远程 main 全部一致（$headShort2）"

Write-Host ''
Write-Host "[publish] 完成：$tag" -ForegroundColor Green
Write-Host "  zip:      $zipUrl"
Write-Host "  manifest: https://raw.githubusercontent.com/$Repo/main/launcher-manifest.json"
