# 重新生成 docs/目录结构.md 与 docs/仓库目录可视化.html。
# 扫描的是工作树（排除 .git），所以改完文件直接跑一遍即可；两份产物只依赖当前文件与字节数。
#
#    pwsh tools/gen-docs.ps1
#
# 口径：Git 树文件总数记为 N；目录表与页脚写 N-2，即排除本文件与可视化页自身。

param(
  [string]$RepoRoot = '',
  [int]$ExcludeCount = 2,
  [string]$ReleaseTag = '',
  [string]$RuntimeSha = '',
  [string]$AppSha = '',
  [string]$RuntimeMb = '',
  [string]$AppMb = '',
  [string]$Commit = ''
)

$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = Split-Path $PSScriptRoot -Parent }
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path
$docsDir = Join-Path $RepoRoot 'docs'
$mdPath = Join-Path $docsDir '目录结构.md'
$htmlPath = Join-Path $docsDir '仓库目录可视化.html'
New-Item -ItemType Directory -Force -Path $docsDir | Out-Null

function FmtSize([int64]$b) {
  if ($b -lt 1024) { return "$b B" }
  if ($b -lt 1048576) { return ([math]::Round($b / 1KB, 1)).ToString('0.0') + ' KB' }
  return ([math]::Round($b / 1MB, 1)).ToString('0.0') + ' MB'
}

# 目录节点：n=名字 t=d/f s=字节 k=文件数 c=子节点
function New-DirNode([string]$full, [string]$name) {
  $dirs = @(Get-ChildItem -LiteralPath $full -Directory -Force | Where-Object { $_.Name -ne '.git' } | Sort-Object Name)
  $files = @(Get-ChildItem -LiteralPath $full -File -Force | Sort-Object Name)
  $children = @()
  $sum = [int64]0
  $count = 0
  foreach ($d in $dirs) {
    $child = New-DirNode $d.FullName $d.Name
    $children += $child
    $sum += $child.s
    $count += $child.k
  }
  foreach ($f in $files) {
    $children += [pscustomobject]@{ n = $f.Name; t = 'f'; s = [int64]$f.Length; k = 1; c = @() }
    $sum += [int64]$f.Length
    $count += 1
  }
  return [pscustomobject]@{ n = $name; t = 'd'; s = $sum; k = $count; c = $children }
}

$root = New-DirNode $RepoRoot 'qq-agent-dfy'
$rawCount = $root.k
$shown = $rawCount - $ExcludeCount
$totalBytes = $root.s
$totalKb = [math]::Round($totalBytes / 1KB, 1)

# ---------------------------------------------------------------- 目录结构.md
$lines = New-Object System.Collections.Generic.List[string]
$lines.Add("# 目录结构（$shown 个文件 / $(FmtSize $totalBytes)）")
$lines.Add('')
$lines.Add("> 由本地仓库实际扫描生成，与 Git 树一致。口径：Git 树共 $rawCount 个文件，此处 $shown 为排除本文件与可视化页自身的计数。可视化版见 [仓库目录可视化.html](仓库目录可视化.html)（下载后用浏览器打开，可折叠、可搜索）。")
$lines.Add('')
$lines.Add('```text')

function Emit([object]$node, [string]$prefix, [bool]$last) {
  if ($last) { $conn = '└─ ' } else { $conn = '├─ ' }
  if ($node.t -eq 'd') {
    $label = $node.n + '/'
    $line = $prefix + $conn + $label + '  [' + $node.k + ' 项, ' + (FmtSize $node.s) + ']'
  } else {
    $label = $node.n
    $line = $prefix + $conn + $label + '  ' + (FmtSize $node.s)
  }
  $script:lines.Add($line)
  if ($node.t -eq 'd') {
    if ($last) { $childPrefix = $prefix + '    ' } else { $childPrefix = $prefix + '│   ' }
    $kids = @($node.c)
    for ($i = 0; $i -lt $kids.Count; $i++) {
      Emit $kids[$i] $childPrefix ($i -eq $kids.Count - 1)
    }
  }
}

$script:lines = $lines
$kids = @($root.c)
for ($i = 0; $i -lt $kids.Count; $i++) {
  Emit $kids[$i] '' ($i -eq $kids.Count - 1)
}
$lines.Add('```')
if (Test-Path -LiteralPath $mdPath) {
  $origMd = [IO.File]::ReadAllText($mdPath, (New-Object Text.UTF8Encoding($false)))
  if ($origMd.Contains("`r`n")) { $nl = "`r`n" } else { $nl = "`n" }
} else { $nl = "`n" }
$md = ($lines -join $nl) + $nl
[IO.File]::WriteAllText($mdPath, $md, (New-Object Text.UTF8Encoding($false)))

# ---------------------------------------------------------------- 仓库目录可视化.html
# 只更新 totalFiles / totalKb / binCount / tree，保留原有的 release 等其它字段
$html = [IO.File]::ReadAllText($htmlPath, (New-Object Text.UTF8Encoding($false)))
$oldDataLine = ($html -split "`n" | Where-Object { $_.StartsWith('const DATA = ') } | Select-Object -First 1)
if (-not $oldDataLine) { throw '可视化页里没找到 const DATA 行，可能是模板被改过' }
$oldJson = $oldDataLine.Substring('const DATA = '.Length) -replace ';\s*$', ''
$obj = $oldJson | ConvertFrom-Json
$obj.totalFiles = $shown
$obj.totalKb = $totalKb
$obj.binCount = 0
$obj.tree = $root
if ($obj.release) {
  if ($ReleaseTag) { $obj.release.tag = $ReleaseTag }
  if ($RuntimeSha) { $obj.release.runtimeSha = $RuntimeSha }
  if ($AppSha) { $obj.release.appSha = $AppSha }
  if ($RuntimeMb) { $obj.release.runtimeMb = [double]$RuntimeMb }
  if ($AppMb) { $obj.release.appMb = [double]$AppMb }
  if ($Commit) { $obj.release.commit = $Commit }
}
$json = $obj | ConvertTo-Json -Depth 100 -Compress
$newDataLine = 'const DATA = ' + $json + ';'
$newFooter = '<footer>数据由本地仓库实时扫描生成：' + $shown + ' 个文件，统计到 KB；展开/折叠与搜索均为本地计算，不联网。</footer>'
$htmlLines = $html -split "`n"
$replacedData = $false
$replacedFooter = $false
for ($i = 0; $i -lt $htmlLines.Count; $i++) {
  if (-not $replacedData -and $htmlLines[$i].StartsWith('const DATA = ')) {
    $htmlLines[$i] = $newDataLine
    $replacedData = $true
    continue
  }
  if (-not $replacedFooter -and $htmlLines[$i].Contains('<footer>')) {
    $htmlLines[$i] = [regex]::Replace($htmlLines[$i], '<footer>.*?</footer>', [System.Text.RegularExpressions.MatchEvaluator]{ param($m) $newFooter })
    $replacedFooter = $true
  }
}
if (-not $replacedData) { throw '可视化页里没找到 const DATA 行，可能是模板被改过' }
if (-not $replacedFooter) { throw '可视化页里没找到 <footer> 行' }
$html = $htmlLines -join "`n"
[IO.File]::WriteAllText($htmlPath, $html, (New-Object Text.UTF8Encoding($false)))

Write-Host ("目录结构.md：" + $shown + " 个文件 / " + (FmtSize $totalBytes) + "（Git 树 " + $rawCount + "）")
Write-Host ("仓库目录可视化.html：totalFiles=" + $shown + " totalKb=" + $totalKb)
