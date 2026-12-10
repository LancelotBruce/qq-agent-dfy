# 核心程序包 / 插件包分开打：插件改动只重打 3~3.5 MB 的插件包，不用重新传 150 MB 的核心包。
#
# 用法（在仓库根目录跑）：
#   pwsh tools/pack-split.ps1                    # 全部：核心包 + 插件合集包 + 每个插件单独包
#   pwsh tools/pack-split.ps1 -Only plugins      # 只重打插件合集包（日常更新走这个）
#   pwsh tools/pack-split.ps1 -Only single       # 只打每个插件的单独包（当前 16 个小 zip）
#   pwsh tools/pack-split.ps1 -Only core         # 只打核心包（换内核/换版本时才用）
#
# 前置：核心包需要一个解包好的 QQ Agent 目录——本机是 ../release-build-core/QQAgent-0.5.1-win64，
# 用 -CoreSrc 指定；没指定时取默认的 ../release-build/QQAgent-0.5.1-win64。目录里应有
# QQ Agent.exe、resources/、locales/ 等。插件包直接取本仓库的 extensions/，
# 所以仓库里的插件必须是已脱敏、能直接用的那一份。
param(
  [ValidateSet('all','core','plugins','single')][string]$Only = 'all',
  [string]$CoreSrc = '',
  [string]$PlugSrc = '',
  [string]$OutDir  = '',
  [string]$Version = '0.5.5-beta',
  [string]$NamePrefix = 'QQAgent-dfy',   # 包名前缀：QQAgent-dfy-<版本>-core-runtime-<日期>.zip
  [switch]$SplitCore,
  [string]$PrevRef = '',
  [switch]$NoManifest,
  [string]$GitExe = ''
)

$RepoRoot = Split-Path $PSScriptRoot -Parent
if (-not $CoreSrc) { $CoreSrc = Join-Path $RepoRoot '..\release-build\QQAgent-0.5.1-win64' }
if (-not $PlugSrc) { $PlugSrc = Join-Path $RepoRoot 'extensions' }
if (-not $OutDir)  { $OutDir  = Join-Path $RepoRoot '..\release-split' }

$stamp = Get-Date -Format 'yyyyMMdd'
New-Item -ItemType Directory -Force $OutDir | Out-Null
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

# Git 只用于算“本版相对上一发布 tag 删了哪些文件”；没有 git / 没有 tag 时清单仍会生成，只是 deleted 为空。
$Git = $GitExe
if (-not $Git) {
  $candidate = 'D:\DevTools\Git\cmd\git.exe'
  if (Test-Path -LiteralPath $candidate) { $Git = $candidate }
  else { $cmd = Get-Command git -ErrorAction SilentlyContinue; if ($cmd) { $Git = $cmd.Source } }
}

function New-ZipFromFiles([string]$zipPath, [string]$root, [string[]]$files, [string]$manifestJson = '') {
  if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
  $fs = [IO.File]::Create($zipPath)
  try {
    $zip = New-Object IO.Compression.ZipArchive($fs, [IO.Compression.ZipArchiveMode]::Create)
    try {
      foreach ($f in $files) {
        $rel = $f.Substring($root.Length + 1).Replace('\', '/')
        $entry = $zip.CreateEntry($rel, [IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = (Get-Item -LiteralPath $f).LastWriteTime
        $es = $entry.Open()
        try {
          $src = [IO.File]::OpenRead($f)
          try { $src.CopyTo($es) } finally { $src.Dispose() }
        } finally { $es.Dispose() }
      }
      if ($manifestJson) {
        $entry = $zip.CreateEntry('__manifest__.json', [IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = Get-Date
        $es = $entry.Open()
        try {
          $bytes = [Text.UTF8Encoding]::new($false).GetBytes($manifestJson)
          $es.Write($bytes, 0, $bytes.Length)
        } finally { $es.Dispose() }
      }
    } finally { $zip.Dispose() }
  } finally { $fs.Dispose() }
}

function Get-GitDeletions([string]$Ref) {
  if (-not $Ref -or -not $Git -or -not (Test-Path -LiteralPath $Git)) { return @() }
  $out = & $Git -C $RepoRoot -c core.quotepath=false diff --name-status "$Ref..HEAD" -- extensions 2>$null
  if ($LASTEXITCODE -ne 0) { return @() }
  $paths = @()
  foreach ($line in @($out)) {
    $parts = $line -split "`t"
    if ($parts.Count -lt 2) { continue }
    if ($parts[0] -match '^D') { $paths += $parts[1] }
    elseif ($parts[0] -match '^R' -and $parts.Count -ge 3) { $paths += $parts[1] }
  }
  return $paths
}

function Write-Sums([string]$Dir) {
  # 输出目录里所有 zip 的 SHA256 清单：下载方（和 setup.ps1 verify 的 ④b）据此判断包是否下全。
  $files = @(Get-ChildItem -LiteralPath $Dir -Recurse -File -Filter *.zip | Sort-Object FullName)
  if ($files.Count -eq 0) { return }
  $lines = @()
  foreach ($f in $files) {
    $rel = $f.FullName.Substring($Dir.Length + 1).Replace('\', '/')
    $lines += ((Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash.ToLower() + '  ' + $rel)
  }
  $path = Join-Path $Dir 'SHA256SUMS.txt'
  [IO.File]::WriteAllText($path, (($lines -join "`n") + "`n"), [Text.UTF8Encoding]::new($false))
  "校验文件 $path  $($files.Count) 个包"
}

function Get-PluginRecord([System.IO.DirectoryInfo]$Dir, [string]$Root, [hashtable]$DeletedMap) {
  $manifest = Join-Path $Dir.FullName 'plugin.json'
  $ver = 'unknown'
  if (Test-Path -LiteralPath $manifest) {
    try { $ver = (Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json).version } catch { $ver = 'unknown' }
  }
  $files = @(Get-ChildItem -LiteralPath $Dir.FullName -Recurse -File | Where-Object {
    $_.Name -notmatch '\.bak($|-|\.)' -and $_.Name -notmatch '\.previous$' -and $_.Name -ne '__manifest__.json'
  })
  $entries = @()
  foreach ($f in $files) {
    $rel = $f.FullName.Substring($Root.Length + 1).Replace('\', '/')
    $entries += [ordered]@{
      path = $rel
      size = [int64]$f.Length
      sha256 = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash.ToLower()
    }
  }
  $deleted = @()
  if ($DeletedMap.ContainsKey($Dir.Name)) { $deleted = @($DeletedMap[$Dir.Name] | Sort-Object -Unique) }
  return [ordered]@{
    version = $ver
    files = @($entries | Sort-Object { $_.path })
    deleted = $deleted
  }
}

function New-ManifestJson([string]$Kind, $Records, [string[]]$Removed, [string]$Ref) {
  $obj = [ordered]@{
    schema = 1
    kind = $Kind
    version = $Version
    generatedAt = (Get-Date).ToString('o')
    prevRef = $Ref
    plugins = $Records
    removedPlugins = @($Removed | Sort-Object -Unique)
  }
  return ($obj | ConvertTo-Json -Depth 12)
}

function New-DeletionNotes($Records, [string[]]$Removed, [string]$Ref) {  $lines = @('# 本次删除 / 下架（自动生成）', '')
  if ($Ref) { $lines += "对比基准：``$Ref``"; $lines += '' }
  $deleted = @()
  foreach ($id in $Records.Keys) {
    foreach ($p in @($Records[$id].deleted)) { $deleted += "- ``$p``" }
  }
  if ($deleted.Count -eq 0) { $lines += '删除文件：无。' }
  else { $lines += '删除文件：'; $lines += $deleted }
  $lines += ''
  if ($Removed.Count -eq 0) { $lines += '下架插件：无。' }
  else { $lines += '下架插件：'; $Removed | Sort-Object -Unique | ForEach-Object { $lines += "- ``$_``" } }
  return ($lines -join "`n")
}

$prevRef = $PrevRef
if (-not $NoManifest -and -not $prevRef -and $Git -and (Test-Path -LiteralPath $Git)) {
  $prevRef = (& $Git -C $RepoRoot describe --tags --abbrev=0 HEAD^ 2>$null | Select-Object -First 1)
}
$deletedPaths = Get-GitDeletions $prevRef
$deletedMap = @{}
foreach ($p in @($deletedPaths)) {
  if ($p -match '^extensions/plugins/([^/]+)/') {
    $id = $Matches[1]
    if (-not $deletedMap.ContainsKey($id)) { $deletedMap[$id] = @() }
    $deletedMap[$id] += $p
  }
}

if ($Only -in @('all','core')) {
  if (-not (Test-Path $CoreSrc)) { throw "核心源不存在：$CoreSrc（先解包一个可运行的 QQ Agent 目录，或用 -CoreSrc 指定）" }
  # 核心包不含插件/技能，也不含运行期数据目录，换插件时完全不用动它
  # 也不含打包机上那份安装标记（.qq-agent-install.json 记着 dataDirectory / sourceVersion，
  # 跟包发出去会让新装的实例按别人的数据目录跑）与启动器本地状态（.dfy-setup\）、根目录日志。
  # 注意：这些只按安装根的位置判，不能按名字一刀切——resources\app\ui\panels\logs 是界面代码。
  $Root = $CoreSrc.TrimEnd('\')
  $all = Get-ChildItem $CoreSrc -Recurse -File | Where-Object {
    $_.FullName -notmatch '\\extensions\\plugins\\' -and
    $_.FullName -notmatch '\\extensions\\skills\\' -and
    $_.FullName -notmatch '\\data(-v\d)?\\' -and
    $_.FullName -ne (Join-Path $Root '.qq-agent-install.json') -and
    $_.FullName -notlike ((Join-Path $Root '.dfy-setup') + '\*') -and
    $_.FullName -notlike ((Join-Path $Root 'logs') + '\*') -and
    -not ($_.Extension -eq '.log' -and $_.FullName -notlike ((Join-Path $Root 'resources\app') + '\*'))
  }
  $zip = Join-Path $OutDir "$NamePrefix-$Version-win64-core-$stamp.zip"
  if ($SplitCore) {
    # 拆成运行时 + 应用两层：内核/界面/依赖更新只需要重传几 MB 的 core-app 包，
    # 几十 MB 的 core-runtime（Electron 本体、locales）只在换 Electron 版本时才重打。
    $runtime = $all | Where-Object { $_.FullName -notmatch '\\resources\\app\\' }
    $app     = $all | Where-Object { $_.FullName -match '\\resources\\app\\' -or $_.Name -eq '快速开始.md' }
    $zipRt = Join-Path $OutDir "$NamePrefix-$Version-core-runtime-$stamp.zip"
    $zipApp = Join-Path $OutDir "$NamePrefix-$Version-core-app-$stamp.zip"
    New-ZipFromFiles $zipRt $CoreSrc $runtime.FullName
    New-ZipFromFiles $zipApp $CoreSrc $app.FullName
    foreach ($z in @(@{p=$zipRt;n='运行时';c=$runtime}, @{p=$zipApp;n='应用';c=$app})) {
      $mb = [math]::Round((Get-Item $z.p).Length/1MB,1)
      $sha = (Get-FileHash $z.p -Algorithm SHA256).Hash.ToLower()
      "$($z.n)包 $($z.p)  $mb MB  $($z.c.Count) 个文件  sha256=$sha"
    }
    "合计 $([math]::Round(((Get-Item $zipRt).Length + (Get-Item $zipApp).Length)/1MB,1)) MB"
    # 只有 -Only core 才在这里收尾；-Only all 还要继续打插件包与单插件包（早前这里直接 return，
    # 会把 all 的插件部分整段跳过，输出目录里只剩两个核心包，SHA256SUMS 又把上一轮遗留的旧插件包算了进去）。
    if ($Only -eq 'core') { Write-Sums $OutDir; return }
  }
  # 拆包模式下不再额外打一个「运行时 + 应用」整包：那份附件从来没有挂过 Release，白白多 158 MB。
  if (-not $SplitCore) {
    New-ZipFromFiles $zip $CoreSrc $all.FullName
    $mb = [math]::Round((Get-Item $zip).Length/1MB,1)
    $sha = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
    "核心包 $zip  $mb MB  $($all.Count) 个文件  sha256=$sha"
  }
}

if ($Only -in @('all','plugins')) {
  if (-not (Test-Path $PlugSrc)) { throw "插件源不存在：$PlugSrc" }
  $all = Get-ChildItem $PlugSrc -Recurse -File | Where-Object {
    $_.Name -notmatch '\.bak($|-|\.)' -and $_.Name -notmatch '\.previous$' -and $_.Name -ne '__manifest__.json'
  }
  $zip = Join-Path $OutDir "$NamePrefix-$Version-extensions-$stamp.zip"
  # 以 extensions 上级为根，包内保留 extensions/plugins、extensions/skills 结构，解压即覆盖
  $root = Split-Path $PlugSrc -Parent
  $manifestJson = ''
  if (-not $NoManifest) {
    $PluginsDir = Join-Path $PlugSrc 'plugins'
    $records = [ordered]@{}
    foreach ($dir in Get-ChildItem -LiteralPath $PluginsDir -Directory) {
      $records[$dir.Name] = Get-PluginRecord $dir $root $deletedMap
    }
    $removed = @()
    foreach ($id in $deletedMap.Keys) {
      if (-not (Test-Path -LiteralPath (Join-Path $PluginsDir $id))) { $removed += $id }
    }
    $manifestJson = New-ManifestJson 'extensions' $records $removed $prevRef
    $manifestPath = Join-Path $OutDir "$NamePrefix-$Version-extensions-$stamp.manifest.json"
    [IO.File]::WriteAllText($manifestPath, $manifestJson, [Text.UTF8Encoding]::new($false))
    $notesPath = Join-Path $OutDir "$NamePrefix-$Version-extensions-$stamp.deletions.md"
    [IO.File]::WriteAllText($notesPath, (New-DeletionNotes $records $removed $prevRef), [Text.UTF8Encoding]::new($false))
  }
  New-ZipFromFiles $zip $root $all.FullName $manifestJson
  $mb = [math]::Round((Get-Item $zip).Length/1MB,1)
  $sha = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
  "插件包 $zip  $mb MB  $($all.Count) 个文件  sha256=$sha"
  if ($manifestJson) {
    "包内清单：__manifest__.json  |  包外副本：$manifestPath  |  删除清单：$notesPath"
  }
}

if ($Only -in @('all','single')) {
  # 每个插件单独一个 zip：只想更新某一个插件的人，下载对应小包覆盖即可，不必拿整个插件合集。
  $PluginsDir = Join-Path $PlugSrc 'plugins'
  if (-not (Test-Path $PluginsDir)) { throw "插件目录不存在：$PluginsDir" }
  $oneDir = Join-Path $OutDir 'plugins'
  New-Item -ItemType Directory -Force $oneDir | Out-Null
  $root = Split-Path $PlugSrc -Parent   # 仓库根，包内是 extensions/plugins/<name>/
  $rows = @()
  foreach ($dir in Get-ChildItem -LiteralPath $PluginsDir -Directory) {
    $manifest = Join-Path $dir.FullName 'plugin.json'
    $ver = 'unknown'
    if (Test-Path -LiteralPath $manifest) {
      $ver = (Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json).version
    }
    $files = Get-ChildItem -LiteralPath $dir.FullName -Recurse -File | Where-Object {
      $_.Name -notmatch '\.bak($|-|\.)' -and $_.Name -notmatch '\.previous$' -and $_.Name -ne '__manifest__.json'
    }
    $zip = Join-Path $oneDir ("QQAgent-dfy-plugin-{0}-{1}-{2}.zip" -f $dir.Name, $ver, $stamp)
    $manifestJson = ''
    if (-not $NoManifest) {
      $records = [ordered]@{}
      $records[$dir.Name] = Get-PluginRecord $dir $root $deletedMap
      $manifestJson = New-ManifestJson 'single' $records @() $prevRef
    }
    New-ZipFromFiles $zip $root $files.FullName $manifestJson
    $kb = [math]::Round((Get-Item $zip).Length/1KB,0)
    $sha = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
    $rows += [pscustomobject]@{
      插件 = $dir.Name; 版本 = $ver; KB = $kb; 文件 = $files.Count
      sha256 = $sha; 包 = [IO.Path]::GetFileName($zip)
    }
  }
  ($rows | Sort-Object 插件 | Format-Table -AutoSize | Out-String).Trim()
  "单插件包共 $($rows.Count) 个，输出目录 $oneDir"
}

Write-Sums $OutDir
