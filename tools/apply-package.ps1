#Requires -Version 7.0
<#
.SYNOPSIS
  安全覆盖安装 QQ Agent 的核心包 / 插件包：先按包内清单比对目标目录，把包外旧文件隔离，再覆盖。

.DESCRIPTION
  覆盖式解压只会“只增不删”。本脚本以包内实际文件为准，扫描目标插件目录：
    - 包内没有、目标目录里多出来的文件 → 移到 _install-backup/<时间戳>/，不直接删除
    - config.json、data/、*.local.json、node_modules/ 等运行期状态默认保留
    - 清单里 removedPlugins 列出的整插件 → 整目录移入备份
  默认只做 dry-run；加 -Apply 才真正复制和移动。

.EXAMPLE
  pwsh tools/apply-package.ps1 -Package .\release-split\QQAgent-0.5.1-dfy.2-extensions-20261203.zip -Target D:\desktop\怀瑾\程序\QQAgent-0.5.1

.EXAMPLE
  pwsh tools/apply-package.ps1 -Package .\release-split\plugins\QQAgent-dfy-plugin-ai-flavor-1.0.4-20261203.zip -Target D:\desktop\怀瑾\程序\QQAgent-0.5.1 -Apply
#>
param(
  [Parameter(Mandatory = $true)][string]$Package,
  [Parameter(Mandatory = $true)][string]$Target,
  [switch]$Apply,
  [switch]$NoBackup,
  [string]$BackupDir = '',
  [string]$KeepList = '',
  [switch]$Strict
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Write-Info([string]$Message) { Write-Host $Message }
function Write-WarnLine([string]$Message) { Write-Warning $Message }

function Get-RelPath([string]$Base, [string]$Full) {
  $rel = [IO.Path]::GetRelativePath($Base, $Full)
  return $rel.Replace('\', '/')
}

function Test-KeepPath([string]$Rel, [string[]]$Patterns) {
  foreach ($p in $Patterns) {
    if ([string]::IsNullOrWhiteSpace($p)) { continue }
    $pattern = $p.Trim()
    if ($pattern -match '\*\*') {
      $prefix = ($pattern -replace '\*\*.*$', '').TrimEnd('/')
      if ($prefix -and ($Rel -eq $prefix -or $Rel.StartsWith($prefix + '/'))) { return $true }
    }
    if ($Rel -like $pattern) { return $true }
  }
  return $false
}

$targetPath = (Resolve-Path -LiteralPath $Target).Path
if (-not (Test-Path -LiteralPath $targetPath -PathType Container)) {
  throw "目标不是目录：$targetPath"
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$tempDir = $null
$packageRoot = $null
$usingZip = $false

try {
  if ($Package -match '\.zip$') {
    if (-not (Test-Path -LiteralPath $Package -PathType Leaf)) { throw "包不存在：$Package" }
    $usingZip = $true
    $tempDir = Join-Path ([IO.Path]::GetTempPath()) ("qq-agent-apply-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tempDir | Out-Null
    [IO.Compression.ZipFile]::ExtractToDirectory((Resolve-Path -LiteralPath $Package).Path, $tempDir)
    $packageRoot = $tempDir
  } else {
    if (-not (Test-Path -LiteralPath $Package -PathType Container)) { throw "包目录不存在：$Package" }
    $packageRoot = (Resolve-Path -LiteralPath $Package).Path
  }

  $manifestFile = Join-Path $packageRoot '__manifest__.json'
  $manifest = $null
  if (Test-Path -LiteralPath $manifestFile -PathType Leaf) {
    $manifest = Get-Content -LiteralPath $manifestFile -Raw -Encoding UTF8 | ConvertFrom-Json
  } else {
    Write-WarnLine "包内没有 __manifest__.json；本次只做覆盖复制，不做孤儿文件扫描。"
  }

  $packageFiles = @(Get-ChildItem -LiteralPath $packageRoot -Recurse -File | Where-Object {
    $_.Name -ne '__manifest__.json' -and
    $_.Name -notmatch '\.bak($|-|\.)' -and
    $_.Name -notmatch '\.previous$'
  })

  $packageRelSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $packageRelList = @()
  foreach ($f in $packageFiles) {
    $rel = Get-RelPath $packageRoot $f.FullName
    if ([IO.Path]::IsPathRooted($rel) -or $rel -match '(^|/)\.\.(/|$)') {
      throw "包内路径不安全：$rel"
    }
    [void]$packageRelSet.Add($rel)
    $packageRelList += $rel
  }

  $pluginIds = @()
  foreach ($rel in $packageRelList) {
    if ($rel -match '^extensions/plugins/([^/]+)/') {
      $id = $Matches[1]
      if ($pluginIds -notcontains $id) { $pluginIds += $id }
    }
  }

  # 清单自检：包内实际文件与 __manifest__.json 的 files 是否一致
  if ($manifest -and $manifest.plugins) {
    $problems = @()
    foreach ($prop in $manifest.plugins.PSObject.Properties) {
      $id = $prop.Name
      $declared = @()
      foreach ($entry in @($prop.Value.files)) {
        if ($null -eq $entry) { continue }
        if ($entry.PSObject.Properties.Name -contains 'path') { $declared += [string]$entry.path }
        else { $declared += [string]$entry }
      }
      $actual = @($packageRelList | Where-Object { $_ -match ("^extensions/plugins/" + [regex]::Escape($id) + "/") })
      foreach ($d in $declared) { if ($packageRelSet.Contains($d) -eq $false) { $problems += "清单有、包里没有：$d" } }
      foreach ($a in $actual) { if ($declared -notcontains $a) { $problems += "包里有、清单没写：$a" } }
    }
    if ($problems.Count -gt 0) {
      $problems | Select-Object -First 20 | ForEach-Object { Write-WarnLine $_ }
      if ($Strict) { throw "包内清单与实际文件不一致（$($problems.Count) 处）。加 -Strict 时终止。" }
    }
  }

  # 保留规则：默认配置优先，其次内置
  $keepPatterns = @('config.json', 'data/**', '*.local.json', '*.local', '.env', 'node_modules/**')
  if ([string]::IsNullOrWhiteSpace($KeepList)) {
    $defaultKeep = Join-Path $PSScriptRoot 'apply-package.keep.json'
    if (Test-Path -LiteralPath $defaultKeep -PathType Leaf) { $KeepList = $defaultKeep }
  }
  if (-not [string]::IsNullOrWhiteSpace($KeepList) -and (Test-Path -LiteralPath $KeepList -PathType Leaf)) {
    $keepJson = Get-Content -LiteralPath $KeepList -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($keepJson.patterns) { $keepPatterns = @($keepJson.patterns) }
  }

  # 复制计划
  $copyPlan = @()
  foreach ($rel in $packageRelList) {
    $dest = Join-Path $targetPath ($rel.Replace('/', '\'))
    if (Test-Path -LiteralPath $dest -PathType Container) { throw "目标路径是目录，不能覆盖：$dest" }
    $exists = Test-Path -LiteralPath $dest -PathType Leaf
    $copyPlan += [pscustomobject]@{ Rel = $rel; Dest = $dest; Exists = $exists }
  }

  # 孤儿扫描：仅扫包内出现的插件目录
  $orphanPlan = @()
  $keepPlan = @()
  foreach ($id in $pluginIds) {
    $targetPlugin = Join-Path $targetPath ("extensions\plugins\" + $id)
    if (-not (Test-Path -LiteralPath $targetPlugin -PathType Container)) { continue }
    foreach ($f in @(Get-ChildItem -LiteralPath $targetPlugin -Recurse -File)) {
      $relInPlugin = Get-RelPath $targetPlugin $f.FullName
      $relInTarget = "extensions/plugins/$id/$relInPlugin"
      if ($packageRelSet.Contains($relInTarget)) { continue }
      if (Test-KeepPath $relInPlugin $keepPatterns) {
        $keepPlan += [pscustomobject]@{ Rel = $relInTarget; Path = $f.FullName; Plugin = $id }
      } else {
        $orphanPlan += [pscustomobject]@{ Rel = $relInTarget; Path = $f.FullName; Plugin = $id }
      }
    }
  }

  # 清单里的整插件下架
  $removedPlugins = @()
  if ($manifest -and $manifest.removedPlugins) {
    foreach ($id in @($manifest.removedPlugins)) {
      $dir = Join-Path $targetPath ("extensions\plugins\" + $id)
      if ((Test-Path -LiteralPath $dir -PathType Container) -and ($pluginIds -notcontains $id)) {
        $removedPlugins += [pscustomobject]@{ Id = $id; Path = $dir }
      }
    }
  }

  $newCount = @($copyPlan | Where-Object { -not $_.Exists }).Count
  $overwriteCount = @($copyPlan | Where-Object { $_.Exists }).Count

  Write-Info "包：$Package"
  Write-Info "目标：$targetPath"
  Write-Info "模式：$(if ($Apply) { 'APPLY' } else { 'DRY-RUN（只看不改）' })"
  Write-Info "复制：$($copyPlan.Count) 个（新增 $newCount / 覆盖 $overwriteCount）"
  Write-Info "隔离旧文件：$($orphanPlan.Count) 个"
  Write-Info "保留运行配置：$($keepPlan.Count) 个"
  Write-Info "整插件下架：$($removedPlugins.Count) 个"

  if ($orphanPlan.Count -gt 0) {
    Write-Info "---- 将隔离的旧文件（前 20 个）----"
    $orphanPlan | Select-Object -First 20 | ForEach-Object { Write-Info "  $($_.Rel)" }
    if ($orphanPlan.Count -gt 20) { Write-Info "  ... 另有 $($orphanPlan.Count - 20) 个" }
  }
  if ($keepPlan.Count -gt 0) {
    Write-Info "---- 保留的运行文件（前 10 个）----"
    $keepPlan | Select-Object -First 10 | ForEach-Object { Write-Info "  $($_.Rel)" }
    if ($keepPlan.Count -gt 10) { Write-Info "  ... 另有 $($keepPlan.Count - 10) 个" }
  }
  if ($removedPlugins.Count -gt 0) {
    Write-Info "---- 将整目录移走的插件 ----"
    $removedPlugins | ForEach-Object { Write-Info "  $($_.Id)" }
  }

  if (-not $Apply) {
    Write-Info "未加 -Apply，未做任何修改。确认无误后重跑并加 -Apply。"
    exit 0
  }

  if ([string]::IsNullOrWhiteSpace($BackupDir)) {
    $BackupDir = Join-Path $targetPath ("_install-backup\" + $stamp)
  } else {
    $BackupDir = [IO.Path]::GetFullPath($BackupDir)
  }
  New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null

  # 覆盖前备份旧文件
  if (-not $NoBackup) {
    foreach ($item in $copyPlan | Where-Object { $_.Exists }) {
      $bpath = Join-Path $BackupDir ($item.Rel.Replace('/', '\'))
      New-Item -ItemType Directory -Force -Path (Split-Path $bpath -Parent) | Out-Null
      Copy-Item -LiteralPath $item.Dest -Destination $bpath -Force
    }
  }

  # 隔离孤儿文件（移动，不删除）
  foreach ($item in $orphanPlan) {
    $bpath = Join-Path $BackupDir ($item.Rel.Replace('/', '\'))
    New-Item -ItemType Directory -Force -Path (Split-Path $bpath -Parent) | Out-Null
    Move-Item -LiteralPath $item.Path -Destination $bpath -Force
  }

  # 整插件下架：整目录移入备份
  foreach ($item in $removedPlugins) {
    $bpath = Join-Path $BackupDir ("removed-plugins\" + $item.Id)
    New-Item -ItemType Directory -Force -Path (Split-Path $bpath -Parent) | Out-Null
    Move-Item -LiteralPath $item.Path -Destination $bpath -Force
  }

  # 复制新包
  foreach ($item in $copyPlan) {
    New-Item -ItemType Directory -Force -Path (Split-Path $item.Dest -Parent) | Out-Null
    Copy-Item -LiteralPath (Join-Path $packageRoot ($item.Rel.Replace('/', '\'))) -Destination $item.Dest -Force
  }

  Write-Info "完成：复制 $($copyPlan.Count) 个，隔离 $($orphanPlan.Count) 个，保留 $($keepPlan.Count) 个。"
  Write-Info "备份目录：$BackupDir"
  Write-Info "提示：插件文件复制后需重启宿主，或对改动插件 POST /api/skills/<id>/hot-reload；核心文件必须重启。"
  exit 0
} catch {
  Write-Error $_
  exit 2
} finally {
  if ($usingZip -and $tempDir -and (Test-Path -LiteralPath $tempDir)) {
    Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}