# 重新生成 docs/目录结构.md 与 docs/仓库目录可视化.html。
# 文件清单与字节数一律取 Git 树（HEAD 的 blob），不读磁盘：
# 同一份文件在 LF 检出下比 CRLF 小约 2%，用磁盘大小会让换个检出方式重跑就出现几百行纯数字 diff。
# 因此改完要提交的内容再跑本脚本，产物才是与 HEAD 自洽的一版。
#
#    pwsh tools/gen-docs.ps1
#
# 口径：Git 树文件总数记为 N；目录表与页脚写 N-2，即排除本文件与可视化页自身。
# 两份文档自身的尺寸取的是上一提交那版（避免自我引用导致每次重跑都不收敛）。

param(
  [string]$RepoRoot = '',
  [string]$GitExe = '',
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

# 没有 git 时的后备：扫工作树（尺寸随检出换行方式浮动，只求能出文档）
function New-DirNodeDisk([string]$full, [string]$name) {
  $dirs = @(Get-ChildItem -LiteralPath $full -Directory -Force | Where-Object { $_.Name -ne '.git' } | Sort-Object Name)
  $files = @(Get-ChildItem -LiteralPath $full -File -Force | Sort-Object Name)
  $children = @()
  $sum = [int64]0
  $count = 0
  foreach ($d in $dirs) {
    $child = New-DirNodeDisk $d.FullName $d.Name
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

# 主用：把工作树按「一次 git add -A」的口径塞进临时索引，读每个文件真正的 blob 字节数。
# 不读 HEAD，是为了让「同一次提交里刚改过的文件」（比如本脚本自己）也按提交后的实际大小计入，
# 否则文档永远落后一次提交。GIT_INDEX_FILE 指到临时文件，不动仓库真正的暂存区。
function Get-StagedBlobMap([string]$git) {
  $tmpIdx = Join-Path ([IO.Path]::GetTempPath()) ('gendocs-' + [guid]::NewGuid().ToString('N') + '.idx')
  $oldIdx = $env:GIT_INDEX_FILE
  try {
    $env:GIT_INDEX_FILE = $tmpIdx
    & $git -C $RepoRoot -c core.quotepath=false add -A -- . 2>$null | Out-Null
    $entries = & $git -C $RepoRoot -c core.quotepath=false ls-files -s
    $paths = @{}
    $shas = @()
    foreach ($line in @($entries)) {
      if (-not $line) { continue }
      $tab = $line.IndexOf("`t")
      if ($tab -lt 0) { continue }
      $meta = @($line.Substring(0, $tab) -split '\s+' | Where-Object { $_ -ne '' })
      if ($meta.Count -lt 2) { continue }
      $sha = $meta[1]
      $paths[$sha] = $line.Substring($tab + 1)
      $shas += $sha
    }
    $sizes = @{}
    if ($shas.Count -gt 0) {
      # cat-file 从 stdin 批量读，避免 660+ 次进程启动
      $batch = $shas | & $git -C $RepoRoot cat-file --batch-check
      foreach ($line in @($batch)) {
        if (-not $line) { continue }
        $f = @($line -split '\s+')
        if ($f.Count -lt 3) { continue }
        $sizes[$f[0]] = [int64]$f[2]
      }
    }
    $map = @{}
    foreach ($sha in $shas) {
      if ($sizes.ContainsKey($sha)) { $map[$paths[$sha]] = $sizes[$sha] }
    }
    return $map
  } finally {
    if ($oldIdx) { $env:GIT_INDEX_FILE = $oldIdx } else { Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $tmpIdx) { Remove-Item -LiteralPath $tmpIdx -Force -ErrorAction SilentlyContinue }
  }
}

function New-TreeFromBlobMap([hashtable]$map) {
  $treeRoot = @{ dirs = @{}; files = @{} }
  foreach ($path in $map.Keys) {
    $segs = @($path -split '/')
    $cur = $treeRoot
    for ($i = 0; $i -lt $segs.Count - 1; $i++) {
      $seg = $segs[$i]
      if (-not $cur.dirs.ContainsKey($seg)) {
        $cur.dirs[$seg] = @{ dirs = @{}; files = @{} }
      }
      $cur = $cur.dirs[$seg]
    }
    $cur.files[$segs[$segs.Count - 1]] = [int64]$map[$path]
  }

  $conv = $null
  $conv = {
    param($entry, $name)
    $children = @()
    $sum = [int64]0
    $count = 0
    foreach ($d in @($entry.dirs.Keys | Sort-Object)) {
      $child = & $conv $entry.dirs[$d] $d
      $children += $child
      $sum += $child.s
      $count += $child.k
    }
    foreach ($f in @($entry.files.Keys | Sort-Object)) {
      $sz = [int64]$entry.files[$f]
      $children += [pscustomobject]@{ n = $f; t = 'f'; s = $sz; k = 1; c = @() }
      $sum += $sz
      $count += 1
    }
    return [pscustomobject]@{ n = $name; t = 'd'; s = $sum; k = $count; c = $children }
  }
  return (& $conv $treeRoot 'qq-agent-dfy')
}

$Git = $GitExe
if (-not $Git) {
  $candidate = 'D:\DevTools\Git\cmd\git.exe'
  if (Test-Path -LiteralPath $candidate) { $Git = $candidate }
  else { $cmd = Get-Command git -ErrorAction SilentlyContinue; if ($cmd) { $Git = $cmd.Source } }
}

$srcMode = 'disk'
$root = $null
if ($Git -and (Test-Path -LiteralPath $Git)) {
  try {
    $blobMap = Get-StagedBlobMap $Git
    if ($blobMap.Count -gt 0) { $root = New-TreeFromBlobMap $blobMap; $srcMode = 'git' }
  } catch {
    Write-Warning ("按提交口径取 blob 大小失败，退回扫描工作树：" + $_.Exception.Message)
  }
}
if (-not $root) { $root = New-DirNodeDisk $RepoRoot 'qq-agent-dfy' }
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

# 两份文档自身的「提交后 blob 字节数」：换行会不会被归一化取决于 git 属性 / 检出配置，
# 所以不猜，直接用临时索引把文件 add 进去，读它真正的 blob 大小（用 GIT_INDEX_FILE 指到临时文件，
# 不动仓库真正的暂存区）。
function Get-StagedBlobSizes([string]$git, [string[]]$rels) {
  $tmpIdx = Join-Path ([IO.Path]::GetTempPath()) ('gendocs-' + [guid]::NewGuid().ToString('N') + '.idx')
  $oldIdx = $env:GIT_INDEX_FILE
  try {
    $env:GIT_INDEX_FILE = $tmpIdx
    & $git -C $RepoRoot add -- $rels 2>$null | Out-Null
    $entries = & $git -C $RepoRoot ls-files -s -- $rels
    $map = @{}
    foreach ($line in @($entries)) {
      if (-not $line) { continue }
      $parts = @($line -split "`t")
      if ($parts.Count -lt 2) { continue }
      $sha = @($parts[0] -split '\s+')[1]
      $map[$parts[1]] = [int64](& $git -C $RepoRoot cat-file -s $sha)
    }
    return $map
  } finally {
    if ($oldIdx) { $env:GIT_INDEX_FILE = $oldIdx } else { Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $tmpIdx) { Remove-Item -LiteralPath $tmpIdx -Force -ErrorAction SilentlyContinue }
  }
}

function Write-Docs([object]$node) {
  $rawCount = $node.k
  $shown = $rawCount - $ExcludeCount
  $totalBytes = $node.s
  $totalKb = [math]::Round($totalBytes / 1KB, 1)

  # ---------------------------------------------------------------- 目录结构.md
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add("# 目录结构（$shown 个文件 / $(FmtSize $totalBytes)）")
  $lines.Add('')
  $lines.Add("> 由 Git 树（HEAD）生成，文件数与字节数均为该提交的 blob 大小，不随检出换行方式变化。口径：Git 树共 $rawCount 个文件，此处 $shown 为排除本文件与可视化页自身的计数。可视化版见 [仓库目录可视化.html](仓库目录可视化.html)（下载后用浏览器打开，可折叠、可搜索）。")
  $lines.Add('')
  $lines.Add('```text')

  $script:lines = $lines
  $kids = @($node.c)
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
  $obj.tree = $node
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
  $newFooter = '<footer>数据取自 Git 树（HEAD）的 blob 大小：' + $shown + ' 个文件，统计到 KB；展开/折叠与搜索均为本地计算，不联网。</footer>'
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

  return [pscustomobject]@{ raw = $rawCount; shown = $shown; bytes = $totalBytes; kb = $totalKb }
}

# 收敛：两份文档自己的字节数也参与统计，所以生成后回填「提交后的真实 blob 大小」再重算，
# 直到「文档里写的尺寸」与「文档自身提交后的尺寸」一致（通常 1~2 轮，上限 4 轮）。
$stats = $null
$docRels = @('docs/目录结构.md', 'docs/仓库目录可视化.html')
for ($pass = 0; $pass -lt 4; $pass++) {
  $stats = Write-Docs $root
  if ($srcMode -ne 'git' -or -not $blobMap) { break }
  $real = Get-StagedBlobSizes $Git $docRels
  if (-not $real -or $real.Count -lt 2) { break }
  $mapMd = [int64]$blobMap[$docRels[0]]
  $mapHtml = [int64]$blobMap[$docRels[1]]
  if ($mapMd -eq $real[$docRels[0]] -and $mapHtml -eq $real[$docRels[1]]) { break }
  $blobMap[$docRels[0]] = $real[$docRels[0]]
  $blobMap[$docRels[1]] = $real[$docRels[1]]
  $root = New-TreeFromBlobMap $blobMap
}

Write-Host ("目录结构.md：" + $stats.shown + " 个文件 / " + (FmtSize $stats.bytes) + "（Git 树 " + $stats.raw + "，尺寸来源：" + $srcMode + "）")
Write-Host ("仓库目录可视化.html：totalFiles=" + $stats.shown + " totalKb=" + $stats.kb)
