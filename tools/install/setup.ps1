# QQ Agent dfy · 安装 / 更新 / 启动 三合一
#
# 解决的问题：zip 覆盖解压只增不删。老版是 ABCDE、新版只剩 ABDE 时，C 会永久留在插件目录里
# （幽灵文件：扫目录自动注册的插件会把它当现行代码跑，下架的插件更是永远删不掉）。
#
# 做法：把「这个安装目录装过哪些文件」记进 <安装目录>\.dfy-setup\state.json。
# 更新时对比新旧清单，把新版不再提供的旧文件移进 <安装目录>\.dfy-setup\trash\ 而不是无视它们；
# 同时放过用户的配置与运行期数据（config.json / data-v05 / *.bak 等），既不删也不覆盖。
#
# 用法：
#   pwsh tools/install/setup.ps1                        # 交互菜单（双击 setup.cmd 也行）
#   pwsh tools/install/setup.ps1 -Action status          # 看装了什么、有多少残留
#   pwsh tools/install/setup.ps1 -Action install  -Source <小包目录> -Target <安装目录>
#   pwsh tools/install/setup.ps1 -Action update   -Source <小包目录> -DryRun   # 先预览：删什么、装什么
#   pwsh tools/install/setup.ps1 -Action download -Tag v0.5.4            # 从 Release 拉最新小包
#   pwsh tools/install/setup.ps1 -Action launch                               # 启动并等控制台起来
#   pwsh tools/install/setup.ps1 -Action marker                               # 按运行实例重写安装标记
#   pwsh tools/install/setup.ps1 -Action marker -Offline                      # 不查实例，按目标目录直接补标记
#   pwsh tools/install/setup.ps1 -Action verify                               # 完整性自检（含标记校验）
#   pwsh tools/install/setup.ps1 -Action verify -Source <小包目录>             # 额外对照包内清单 + SHA256SUMS.txt
#
# 小包目录里放：core-runtime / core-app / extensions 三个主包 + QQAgent-dfy-plugin-*.zip 单插件包。
# 更新时只装「目录里有的」组件，其它组件保持原样；-PrunePlugins 才会删除目录里已不存在的插件。

param(
  [ValidateSet('menu','install','update','download','launch','status','verify','adopt','marker')]
  [string]$Action = 'menu',
  [string]$Target = '',
  [string]$Source = '',
  [string]$Tag    = '',
  [string]$Repo   = 'LancelotBruce/qq-agent-dfy',
  [switch]$PrunePlugins,
  [switch]$Force,
  [switch]$DryRun,
  [switch]$DeepHash,
  [switch]$StrictBytes,
  [switch]$FailOnIssue,
  # marker 离线模式：不查运行实例，直接按目标目录写最小可用标记
  [switch]$Offline
)

$ErrorActionPreference = 'Stop'
$StateDir = '.dfy-setup'
$script:LogFile = ''
# 记下用户是否显式给了 -Source：verify 只在显式给源时才对照包内清单做字节比对，
# 否则会拿本机历史 release-split 清单去比新装的文件，报出一堆假的"大小不符"。
$script:SourceExplicit = [bool]$Source

# ---------------------------------------------------------------- 基础工具

function Test-IsInstallRoot([string]$p) {
  return ((Test-Path -LiteralPath (Join-Path $p 'resources\app')) -and (Test-Path -LiteralPath (Join-Path $p 'extensions\plugins')))
}

function Get-DefaultTarget {
  if ($env:DFY_TARGET) { return $env:DFY_TARGET }
  # 先按名字找：D:\ 与 C:\ 下两级里以 QQAgent 开头的目录（-Depth 1 只枚举目录，很快）
  $all = @()
  foreach ($drive in @('D:\', 'C:\')) {
    if (-not (Test-Path -LiteralPath $drive)) { continue }
    $hits = @(Get-ChildItem -LiteralPath $drive -Directory -Recurse -Depth 1 -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match 'QQAgent' })
    foreach ($h in $hits) { if (Test-IsInstallRoot $h.FullName) { $all += $h } }
  }
  if ($all.Count -eq 0) {
    if (Test-Path -LiteralPath 'D:\') { return 'D:\QQAgent-dfy' }
    return (Join-Path $env:USERPROFILE 'QQAgent-dfy')
  }
  # 多命中时不能静默取"最近修改"的那个：一台机器装两台机器人（如 QQAgent-Huaijin 与 QQAgent-dfy）时极易选错。
  # 优先认带安装标记的目录（.dfy-setup\state.json 或 .qq-agent-install.json）。
  $marked = @($all | Where-Object {
      (Test-Path -LiteralPath (Join-Path $_.FullName '.dfy-setup\state.json')) -or
      (Test-Path -LiteralPath (Join-Path $_.FullName '.qq-agent-install.json'))
    })
  if ($marked.Count -eq 1) { return $marked[0].FullName }
  $pool = if ($marked.Count -gt 1) { $marked } else { $all }
  $pool = @($pool | Sort-Object LastWriteTime -Descending)
  if ($pool.Count -eq 1) { return $pool[0].FullName }
  Say ("发现 " + $pool.Count + " 个像样的安装目录，默认先取最近改动的那个；不对就用 -Target 指定：") 'Yellow'
  foreach ($p in $pool) { Say ("    " + $p.FullName) 'DarkYellow' }
  return $pool[0].FullName
}

function Get-DefaultSource {
  if ($env:DFY_SOURCE) { return $env:DFY_SOURCE }
  $local = Join-Path $PSScriptRoot 'packages'
  if (Test-Path -LiteralPath $local) { return $local }
  $sib = Join-Path $PSScriptRoot '..\..\..\release-split'
  if (Test-Path -LiteralPath $sib) { return (Resolve-Path -LiteralPath $sib).Path }
  return $local
}

function Say([string]$text, [string]$color = 'Gray') {
  Write-Host $text -ForegroundColor $color
  if ($script:LogFile) { Add-Content -LiteralPath $script:LogFile -Value $text -Encoding UTF8 }
}

function Start-Log([string]$target) {
  $dir = Join-Path $target $StateDir
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $script:LogFile = Join-Path $dir 'setup.log'
  Add-Content -LiteralPath $script:LogFile -Value ("`r`n==== " + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + " $Action ====") -Encoding UTF8
}

function Read-State([string]$target) {
  $p = Join-Path (Join-Path $target $StateDir) 'state.json'
  if (Test-Path -LiteralPath $p) {
    try { return (Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
  }
  return $null
}

function Save-State([string]$target, $state) {
  $p = Join-Path (Join-Path $target $StateDir) 'state.json'
  $state | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $p -Encoding UTF8
}

function Get-DataDirName([string]$target) {
  $p = Join-Path $target '.qq-agent-install.json'
  if (Test-Path -LiteralPath $p) {
    try {
      $j = Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($j.runtimeDataDirectory) { return [string]$j.runtimeDataDirectory }
      if ($j.dataDirectory) { return [string]$j.dataDirectory }
    } catch { }
  }
  return 'data-v05'
}

function Resolve-InstallPath([string]$root, [string]$value) {
  $raw = [string]$value
  if (-not $raw) { return '' }
  if ([IO.Path]::IsPathRooted($raw)) { return [IO.Path]::GetFullPath($raw) }
  return [IO.Path]::GetFullPath((Join-Path $root $raw))
}

function Get-RuntimeInstallInfo([string]$root) {
  try {
    $s = Invoke-RestMethod -Uri 'http://127.0.0.1:3210/api/status' -TimeoutSec 5
    if ($s -and $s.dataDir) {
      return @{ dataDir = [IO.Path]::GetFullPath([string]$s.dataDir); version = [string]$s.version; source = 'api/status' }
    }
  } catch { }
  $envDir = [string]$env:QQ_AGENT_DATA_DIR
  if ($envDir) { return @{ dataDir = [IO.Path]::GetFullPath($envDir); version = ''; source = 'QQ_AGENT_DATA_DIR' } }
  return $null
}

function Test-MarkerComplete($marker) {
  if (-not $marker) { return $false }
  if ($marker.schema -ne 1) { return $false }
  if (-not $marker.dataDirectory -or [IO.Path]::IsPathRooted([string]$marker.dataDirectory) -or ([string]$marker.dataDirectory).Contains(':')) { return $false }
  if (-not $marker.extensionDirectory -or [IO.Path]::IsPathRooted([string]$marker.extensionDirectory) -or ([string]$marker.extensionDirectory).Contains(':')) { return $false }
  if (@('accepted', 'declined', 'not-needed') -notcontains [string]$marker.legacyMigration) { return $false }
  return $true
}

# 离线写安装标记：不依赖运行实例（装完还没启动时也能写），内核只校验 schema / legacyMigration /
# dataDirectory / extensionDirectory 四项，runtimeDataDirectory 留空，由首次启动或 -Action marker 回填。
function New-InstallMarker([string]$root, [string]$countedFrom = 'install') {
  if (-not (Test-Path -LiteralPath $root)) { throw "安装目录不存在：$root" }
  $markerPath = Join-Path $root '.qq-agent-install.json'
  $old = $null
  if (Test-Path -LiteralPath $markerPath) {
    try { $old = Get-Content -LiteralPath $markerPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $old = $null }
  }
  if (Test-MarkerComplete $old) {
    return [pscustomobject]@{ written = $false; path = $markerPath; reason = '现有标记完整，未覆盖' }
  }

  $dataRel = if ($old -and $old.dataDirectory -and -not [IO.Path]::IsPathRooted([string]$old.dataDirectory)) { [string]$old.dataDirectory } else { 'data-v05' }
  $extRel = if ($old -and $old.extensionDirectory -and -not [IO.Path]::IsPathRooted([string]$old.extensionDirectory)) { [string]$old.extensionDirectory } else { 'extensions' }
  if (-not $extRel) { $extRel = 'extensions' }
  if ($dataRel -eq $extRel) { $dataRel = 'data-v05' }  # 内核要求两者不重合

  $version = ''
  if ($old -and $old.version) { $version = [string]$old.version }
  if (-not $version) {
    try { $version = [string]((Get-Content -LiteralPath (Join-Path $root 'resources\app\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version) } catch { $version = 'unknown' }
  }
  $installedAt = if ($old -and $old.installedAt) { [string]$old.installedAt } else { (Get-Date).ToString('o') }
  $legacy = if ($old -and @('accepted', 'declined', 'not-needed') -contains [string]$old.legacyMigration) { [string]$old.legacyMigration } else { 'accepted' }

  $new = [ordered]@{
    schema                     = 1
    version                    = $version
    dataDirectory              = $dataRel
    runtimeDataDirectory       = ''
    runtimeDataDirectorySource = 'pending-first-launch'
    extensionDirectory         = $extRel
    legacyMigration            = $legacy
    installedAt                = $installedAt
    sourceVersion              = if ($old -and $old.sourceVersion) { [string]$old.sourceVersion } else { '' }
    markerRepairedAt           = (Get-Date).ToString('o')
    markerSource               = $countedFrom
  }
  $new | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $markerPath -Encoding UTF8
  return [pscustomobject]@{ written = $true; path = $markerPath; reason = '按目标目录生成' }
}

function Show-ProtocolsHint([string]$root) {
  $prot = Join-Path $root 'protocols'
  $has = (Test-Path -LiteralPath $prot) -and (@(Get-ChildItem -LiteralPath $prot -Force -ErrorAction SilentlyContinue).Count -gt 0)
  if ($has) { return }
  Say ""
  Say "  [!] protocols\ 是空的：三个安装包都不含 OneBot 协议端，装完还不能连 QQ。" 'Yellow'
  Say ("      把协议端（如 SnowLuma 整个目录）放进 " + $prot + " 再启动；面板里填 WS 地址与 token。") 'DarkYellow'
}

# ---------------------------------------------------------------- 小包识别

function Get-PackageInfo([string]$path) {
  $n = Split-Path $path -Leaf
  $m = [regex]::Match($n, '^QQAgent-(\S+)-core-runtime-(\d{8})\.zip$')
  if ($m.Success) { return @{ Key = 'core-runtime'; Kind = 'runtime'; Version = $m.Groups[1].Value; Stamp = $m.Groups[2].Value; PluginId = '' } }
  $m = [regex]::Match($n, '^QQAgent-(\S+)-core-app-(\d{8})\.zip$')
  if ($m.Success) { return @{ Key = 'core-app'; Kind = 'app'; Version = $m.Groups[1].Value; Stamp = $m.Groups[2].Value; PluginId = '' } }
  $m = [regex]::Match($n, '^QQAgent-(\S+)-extensions-(\d{8})\.zip$')
  if ($m.Success) { return @{ Key = 'extensions'; Kind = 'extensions'; Version = $m.Groups[1].Value; Stamp = $m.Groups[2].Value; PluginId = '' } }
  $m = [regex]::Match($n, '^QQAgent-dfy-plugin-(\S+)-(\d+(?:\.\d+)+)-(\d{8})\.zip$')
  if ($m.Success) { return @{ Key = 'plugin:' + $m.Groups[1].Value; Kind = 'plugin'; Version = $m.Groups[2].Value; Stamp = $m.Groups[3].Value; PluginId = $m.Groups[1].Value } }
  $m = [regex]::Match($n, '^QQAgent-(\S+)-win64-portable-(\d{8})\.zip$')
  if ($m.Success) { return @{ Key = 'portable'; Kind = 'portable'; Version = $m.Groups[1].Value; Stamp = $m.Groups[2].Value; PluginId = '' } }
  return $null
}

function Select-Packages([string]$dir) {
  $items = @()
  foreach ($f in (Get-ChildItem -LiteralPath $dir -Filter *.zip -Recurse -File)) {
    $info = Get-PackageInfo $f.FullName
    if (-not $info) { continue }
    $items += [pscustomobject]@{
      Key      = $info.Key
      Kind     = $info.Kind
      Version  = $info.Version
      Stamp    = $info.Stamp
      PluginId = $info.PluginId
      Path     = $f.FullName
      MB       = [math]::Round($f.Length / 1MB, 2)
    }
  }
  # 同一组件有多个日期/版本时取最新（先比打包日期，再比版本号）
  return @($items | Group-Object Key | ForEach-Object {
    $_.Group | Sort-Object @{ Expression = { $_.Stamp } }, @{ Expression = { $_.Version } } -Descending | Select-Object -First 1
  })
}

# ---------------------------------------------------------------- 保留规则

# 命中这些的路径：已经存在就不覆盖、永不删除 —— 用户的配置与运行期数据。
function Test-KeepPath([string]$rel, [string]$dataDir) {
  $p = $rel.Replace('\', '/')
  $prefixes = @('logs/', 'protocols/', '_patch-kit/', '_probe/', '_backup-')
  if ($dataDir) { $prefixes += ($dataDir.Replace('\', '/') + '/') }
  foreach ($pre in $prefixes) { if ($p.StartsWith($pre, [StringComparison]::OrdinalIgnoreCase)) { return $true } }
  if ($p -match '(^|/)data/') { return $true }        # 插件自带的运行期数据目录
  $name = Split-Path $p -Leaf
  if ($name -eq 'config.json') { return $true }
  if ($name -match '\.(local\.json|bak|bak-\S+|previous|log)$') { return $true }
  if ($name -match '\.bak-\S+$') { return $true }
  return $false
}

# ---------------------------------------------------------------- 解包

function Get-ZipFileList([string]$zipPath) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
  $z = [IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    $out = @()
    foreach ($e in $z.Entries) {
      if ($e.FullName.EndsWith('/')) { continue }
      if ($e.FullName -eq '__manifest__.json') { continue }
      $out += $e.FullName.Replace('\', '/')
    }
    return $out
  } finally { $z.Dispose() }
}

# 包根带的 __manifest__.json：当前文件清单 + 本版相对上一发布 tag 的 deleted + removedPlugins。
# 有清单就以清单为准，没有才退回比对 state.json 里的旧文件（老包、手工打的包都没有清单）。
function Get-ZipManifest([string]$zipPath) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
  try {
    $z = [IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
      $entry = $z.Entries | Where-Object { $_.FullName -eq '__manifest__.json' } | Select-Object -First 1
      if (-not $entry) { return $null }
      $sr = New-Object IO.StreamReader($entry.Open(), [Text.Encoding]::UTF8)
      try { return ($sr.ReadToEnd() | ConvertFrom-Json) } finally { $sr.Dispose() }
    } finally { $z.Dispose() }
  } catch { return $null }
}

# 读合集包里每个插件的 plugin.json 版本（用于判断合集包会不会把已装的插件打回旧版）
function Get-ZipPluginVersions([string]$zipPath) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
  $map = @{}
  try {
    $z = [IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
      foreach ($e in $z.Entries) {
        if ($e.FullName -notmatch '^extensions/plugins/([^/]+)/plugin\.json$') { continue }
        $id = $Matches[1]
        $sr = New-Object IO.StreamReader($e.Open(), [Text.Encoding]::UTF8)
        try {
          $j = $sr.ReadToEnd() | ConvertFrom-Json
          if ($j.version) { $map[$id] = [string]$j.version }
        } catch {} finally { $sr.Dispose() }
      }
    } finally { $z.Dispose() }
  } catch {}
  return $map
}

function Get-ManifestFacts($manifest) {
  $deleted = @()
  $removed = @()
  if ($manifest) {
    if ($manifest.deleted) { foreach ($d in @($manifest.deleted)) { if ($d) { $deleted += [string]$d } } }
    if ($manifest.removedPlugins) { foreach ($r in @($manifest.removedPlugins)) { if ($r) { $removed += [string]$r } } }
    if ($manifest.plugins) {
      foreach ($prop in $manifest.plugins.PSObject.Properties) {
        foreach ($d in @($prop.Value.deleted)) { if ($d) { $deleted += [string]$d } }
      }
    }
  }
  return @{ Deleted = @($deleted | Sort-Object -Unique); Removed = @($removed | Sort-Object -Unique) }
}

function Expand-Package([string]$zipPath, [string]$target, [string]$dataDir) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
  $written = @()
  $skipped = 0
  $z = [IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    foreach ($e in $z.Entries) {
      $rel = $e.FullName.Replace('\', '/')
      if ($rel.EndsWith('/')) { continue }
      if ($rel -eq '__manifest__.json') { continue }   # 清单只给脚本读，不落到安装目录
      $dest = Join-Path $target ($rel.Replace('/', '\'))
      if ((Test-KeepPath $rel $dataDir) -and (Test-Path -LiteralPath $dest)) { $skipped++; continue }
      if (-not $DryRun) {
        $d = [IO.Path]::GetDirectoryName($dest)
        if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $dest, $true)
        $written += $rel
      } else {
        $written += $rel
      }
    }
  } finally { $z.Dispose() }
  return @{ Files = $written; Skipped = $skipped }
}

# ---------------------------------------------------------------- 幽灵文件处理

function Move-Orphans([string]$target, [string[]]$rels, [string]$dataDir, [string]$stampDir) {
  $moved = @()
  foreach ($rel in $rels) {
    $src = Join-Path $target ($rel.Replace('/', '\'))
    if (-not (Test-Path -LiteralPath $src)) { continue }
    if (Test-KeepPath $rel $dataDir) { continue }
    if ($DryRun) { $moved += $rel; continue }
    $dst = Join-Path $stampDir ($rel.Replace('/', '\'))
    $dd = [IO.Path]::GetDirectoryName($dst)
    if (-not (Test-Path -LiteralPath $dd)) { New-Item -ItemType Directory -Force -Path $dd | Out-Null }
    Move-Item -LiteralPath $src -Destination $dst -Force
    $moved += $rel
  }
  return $moved
}

# ---------------------------------------------------------------- 安装 / 更新

function Invoke-Install([bool]$isUpdate) {
  $pkgs = Select-Packages $Source
  if ($pkgs.Count -eq 0) { throw "小包目录里没有可识别的 zip：$Source" }

  $hasRuntime = @($pkgs | Where-Object { $_.Kind -eq 'runtime' }).Count -gt 0
  $hasApp     = @($pkgs | Where-Object { $_.Kind -eq 'app' }).Count -gt 0
  $hasExt     = @($pkgs | Where-Object { $_.Kind -eq 'extensions' }).Count -gt 0
  $portable   = @($pkgs | Where-Object { $_.Kind -eq 'portable' })

  if ($isUpdate -and -not (Test-Path -LiteralPath $Target)) { throw "安装目录不存在，无法更新：$Target（要新装请用 -Action install）" }
  if (-not (Test-Path -LiteralPath $Target)) {
    if ($DryRun) { Say "[预览] 将新建安装目录：$Target" } else { New-Item -ItemType Directory -Force -Path $Target | Out-Null }
  }

  $state = Read-State $Target
  $dataDir = Get-DataDirName $Target

  # 防降级 / 防重复：组件小包版本比已装旧就跳过；版本相同也跳过（要重装同版本加 -Force）。
  # （发布包落后于本机迭代时，盲目 update 会把插件打回旧版；chronicle 那类事故在这里拦住）
  $olderSkipped = @()
  $sameSkipped = @()
  if ($state -and $state.components) {
    $kept = @()
    foreach ($p in $pkgs) {
      # 合集包（extensions）也带插件代码：只要包里某个插件的版本比已装旧，整包就跳过
      if ($p.Kind -eq 'extensions') {
        $inside = Get-ZipPluginVersions $p.Path
        $regress = @()
        foreach ($id in $inside.Keys) {
          $cKey = 'plugin:' + $id
          if (-not ($state.components.PSObject.Properties.Name -contains $cKey)) { continue }
          $iv = $state.components.($cKey).version
          if ($iv -and (Test-VersionOlder $inside[$id] $iv)) { $regress += ($id + ' ' + $inside[$id] + '<' + $iv) }
        }
        if ($regress.Count -gt 0) {
          $olderSkipped += [pscustomobject]@{ Key = $p.Key; Pkg = $p.Version; Installed = ($regress -join '、'); File = (Split-Path $p.Path -Leaf); Note = '包内含旧版插件' }
          continue
        }
      }
      $inst = $null
      if ($state.components.PSObject.Properties.Name -contains $p.Key) { $inst = $state.components.($p.Key) }
      if ($inst -and $inst.version) {
        if (Test-VersionOlder $p.Version $inst.version) {
          $olderSkipped += [pscustomobject]@{ Key = $p.Key; Pkg = $p.Version; Installed = $inst.version; File = (Split-Path $p.Path -Leaf); Note = '' }
          continue
        }
        if (-not $Force -and -not (Test-VersionOlder $inst.version $p.Version)) {
          $sameSkipped += [pscustomobject]@{ Key = $p.Key; Ver = $p.Version }
          continue
        }
      }
      $kept += $p
    }
    $pkgs = @($kept)
  }
  if ($olderSkipped.Count -gt 0) {
    Say ""
    Say ("防降级：跳过 " + $olderSkipped.Count + " 个比已装版本旧的小包（要强制覆盖加 -Force）") 'Yellow'
    foreach ($s in $olderSkipped) { Say ("  - " + $s.Key + "：包 " + $s.Pkg + "，" + $(if ($s.Note) { $s.Note + "（" + $s.Installed + "）" } else { "< 已装 " + $s.Installed }) + "（" + $s.File + "）") 'DarkYellow' }
  }
  if ($sameSkipped.Count -gt 0) {
    Say ""
    Say ("已是同版本，跳过 " + $sameSkipped.Count + " 个组件（-Force 可强制重装）") 'Gray'
    foreach ($s in $sameSkipped) { Say ("  - " + $s.Key + " " + $s.Ver) 'DarkGray' }
  }
  if ($pkgs.Count -eq 0) {
    Say ""
    Say "本次没有需要装的组件：全部与已装版本相同或被防降级跳过，安装目录不做任何改动。" 'Green'
    return
  }
  if (-not $state -and -not $isUpdate -and -not $DryRun) {
    $existing = @(Get-ChildItem -LiteralPath $Target -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne $StateDir })
    if ($existing.Count -gt 0 -and -not $Force) {
      throw "目录非空且没有安装清单：$Target。确认往里覆盖请加 -Force（建议先清空或换个目录）。"
    }
  }
  if ($state -and -not $isUpdate -and -not $Force) {
    throw "该目录已由本脚本装过（$(Split-Path $Target -Leaf)）。要覆盖安装请用 -Action update，或加 -Force 重建清单。"
  }
  $splitReady = $hasRuntime -and $hasApp
  if (-not $isUpdate -and -not $splitReady -and $portable.Count -eq 0) {
    throw "这不是可用的安装源：缺少 core-runtime / core-app（也没有 portable 整包）。"
  }

  Say ""
  Say ("安装目标：" + $Target) 'White'
  Say ("小包来源：" + $Source) 'White'

  # 只有整包、没有分包时退化成整套解压；分包才是能清理幽灵文件的那条路
  if (-not $splitReady -and $portable.Count -gt 0) {
    $p = $portable[0]
    Say "只有 portable 整包：整套解压（没有分包清单，本次不做幽灵文件清理）" 'Yellow'
    $r = Expand-Package $p.Path $Target $dataDir
    if (-not $DryRun) {
      $newState = [pscustomobject]@{
        schema      = 2
        tag         = $(if ($Tag) { $Tag } else { $p.Version })
        target      = (Resolve-Path -LiteralPath $Target).Path
        installedAt = (Get-Date).ToString('o')
        components  = [pscustomobject]@{ portable = [pscustomobject]@{ version = $p.Version; stamp = $p.Stamp; files = @($r.Files) } }
      }
      Save-State $Target $newState
    }
    Say ("完成：" + @($r.Files).Count + " 个文件，跳过已存在的配置 " + $r.Skipped + " 个") 'Green'
    return
  }

  # --- 计划
  Say ""
  Say "组件计划：" 'White'
  $rows = @()
  foreach ($p in ($pkgs | Sort-Object Kind, Key)) {
    $rows += [pscustomobject]@{
      组件     = $p.Key
      版本     = $p.Version
      日期     = $p.Stamp
      大小MB   = $p.MB
      文件数   = (Get-ZipFileList $p.Path).Count
    }
  }
  ($rows | Format-Table -AutoSize | Out-String).Trim() | ForEach-Object { Say $_ }

  # --- 幽灵文件：本次要装的组件里，旧清单有、新包没有的
  $keys = @($pkgs | Where-Object { $_.Kind -ne 'portable' } | ForEach-Object { $_.Key })
  $newAll = New-Object System.Collections.Generic.HashSet[string]
  foreach ($p in ($pkgs | Where-Object { $_.Kind -ne 'portable' })) {
    foreach ($f in (Get-ZipFileList $p.Path)) { [void]$newAll.Add($f) }
  }
  $oldFiles = @()
  if ($state -and $state.components) {
    foreach ($k in $keys) {
      $c = $state.components.$k
      if ($c -and $c.files) { $oldFiles += @($c.files) }
    }
  }
  # 包根带 __manifest__.json 时以它为准（deleted 是打包时就比较过上一发布 tag 的结论，比 state.json 更准）
  $manifestDeleted = @()
  $manifestRemoved = @()
  $manifestCount = 0
  foreach ($p in ($pkgs | Where-Object { $_.Kind -ne 'portable' })) {
    $mf = Get-ZipManifest $p.Path
    if ($mf) {
      $manifestCount++
      $f = Get-ManifestFacts $mf
      $manifestDeleted += $f.Deleted
      $manifestRemoved += $f.Removed
    }
  }
  $manifestDeleted = @($manifestDeleted | Sort-Object -Unique)
  $manifestRemoved = @($manifestRemoved | Sort-Object -Unique)

  $orphans = @(($oldFiles + $manifestDeleted) | Where-Object { -not $newAll.Contains($_) } | Sort-Object -Unique)
  $ghosts = @()
  foreach ($o in $orphans) { if (-not (Test-KeepPath $o $dataDir)) { $ghosts += $o } }

  if ($ghosts.Count -gt 0) {
    Say ""
    Say ("发现 " + $ghosts.Count + " 个新版已不带、旧版留下的文件（幽灵文件），将从安装目录移入 .dfy-setup\trash\：" + $(if ($manifestCount) { "（依据包内清单）" } else { '' })) 'Yellow'
    $ghosts | Select-Object -First 15 | ForEach-Object { Say ("  - " + $_) 'DarkYellow' }
    if ($ghosts.Count -gt 15) { Say ("  … 其余 " + ($ghosts.Count - 15) + " 个见 orphans.txt") 'DarkYellow' }
  } else {
    Say ""
    if ($manifestCount -gt 0) { Say ("没有幽灵文件（" + $manifestCount + " 个包都带清单，且声明本版没有删除文件）") 'Green' }
    else { Say "没有幽灵文件（旧清单与新版一致，或这是首次安装）" 'Green' }
  }

  $stampDir = Join-Path (Join-Path $Target $StateDir) ('trash\' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
  $moved = @()
  if (-not $DryRun) {
    if ($ghosts.Count -gt 0) {
      $moved = Move-Orphans $Target $ghosts $dataDir $stampDir
      $lst = Join-Path $stampDir 'orphans.txt'
      $null = New-Item -ItemType Directory -Force -Path ([IO.Path]::GetDirectoryName($lst))
      Set-Content -LiteralPath $lst -Value $moved -Encoding UTF8
      Say ("已移入 trash：" + $moved.Count + " 个 → " + $stampDir) 'Green'
    }
  } else {
    $moved = $ghosts
  }

  # --- 解包
  Say ""
  $newComps = @{}
  $totalWritten = 0
  $totalSkipped = 0
  foreach ($p in ($pkgs | Where-Object { $_.Kind -ne 'portable' })) {
    $r = Expand-Package $p.Path $Target $dataDir
    $totalWritten += $r.Files.Count
    $totalSkipped += $r.Skipped
    $newComps[$p.Key] = [pscustomobject]@{
      version = $p.Version; stamp = $p.Stamp
      package = (Split-Path $p.Path -Leaf); files = @($r.Files)
    }
    Say ("  [解包] " + $p.Key + " " + $p.Version + " → " + $r.Files.Count + " 个文件" + $(if ($r.Skipped) { "，跳过已存在的配置 " + $r.Skipped + " 个" } else { '' })) 'Gray'
  }

  # --- 目录里有、包里没有的插件（疑似下架）
  # 只有「合集包」能说明全量清单；只装了零星几个单插件包时，别的插件不算下架，
  # 下架只认包内清单的 removedPlugins，避免 -PrunePlugins 误删没在本次更新里的插件。
  $removedPlugins = @()
  $pluginZips = @($pkgs | Where-Object { $_.Kind -eq 'plugin' } | ForEach-Object { $_.PluginId })
  $plugDir = Join-Path $Target 'extensions\plugins'
  $stale = @()
  if (Test-Path -LiteralPath $plugDir) {
    foreach ($id in $manifestRemoved) {
      if (Test-Path -LiteralPath (Join-Path $plugDir $id)) { if ($stale -notcontains $id) { $stale += $id } }
    }
    if ($hasExt) {
      foreach ($d in (Get-ChildItem -LiteralPath $plugDir -Directory)) {
        if ($pluginZips -notcontains $d.Name -and $stale -notcontains $d.Name) { $stale += $d.Name }
      }
    }
  }
  if ($stale.Count -gt 0) {
    Say ""
    if ($PrunePlugins) {
      $rmStamp = Join-Path (Join-Path $Target $StateDir) ('trash\' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-removed-plugins')
      foreach ($name in $stale) {
        $src = Join-Path $plugDir $name
        if ($DryRun) { Say ("  [预览] 将整目录移入 trash：" + $name) 'Yellow'; $removedPlugins += $name; continue }
        if (-not (Test-Path -LiteralPath $rmStamp)) { New-Item -ItemType Directory -Force -Path $rmStamp | Out-Null }
        Move-Item -LiteralPath $src -Destination (Join-Path $rmStamp $name) -Force
        Say ("  [下架] " + $name + "（整目录移入 trash，含它自己的 config.json）") 'Yellow'
        $removedPlugins += $name
      }
    } else {
      Say ("注意：这些插件在小包目录里没有对应的 zip，按现状保留：" + ($stale -join '、')) 'Yellow'
      Say "      确认要下架就用 -PrunePlugins（整目录移入 trash，不直接删）" 'DarkYellow'
    }
  }

  # --- 写清单
  if (-not $DryRun) {
    $comps = [ordered]@{}
    if ($state -and $state.components) {
      foreach ($prop in $state.components.PSObject.Properties) {
        $k = $prop.Name
        if ($k.StartsWith('plugin:') -and ($removedPlugins -contains $k.Substring(7))) { continue }
        $comps[$k] = $prop.Value
      }
    }
    foreach ($k in $newComps.Keys) { $comps[$k] = $newComps[$k] }
    $tag = $Tag
    if (-not $tag) { $tag = ($pkgs | Where-Object { $_.Kind -ne 'plugin' } | Select-Object -First 1).Version }
    $newState = [pscustomobject]@{
      schema      = 2
      tag         = $tag
      target      = (Resolve-Path -LiteralPath $Target).Path
      installedAt = (Get-Date).ToString('o')
      components  = [pscustomobject]$comps
    }
    Save-State $Target $newState
    Say ""
    Say ("清单已写入：" + (Join-Path $Target ($StateDir + '\state.json'))) 'Green'
  }

  Say ""
  Say ("本次写入 " + $newAll.Count + " 个文件（去重后）；幽灵文件 " + $moved.Count + " 个已处理") 'Green'
  if ($moved.Count -gt 0) {
    Say ("  回滚用：把 .dfy-setup\trash 里的文件按原路径搬回去即可，清单在 orphans.txt") 'DarkGray'
  }

  # 安装标记必须在装完就写：缺了它内核会把扩展根回退到 resources/app，15 个插件全部静默不加载，且不报错。
  if (-not $DryRun) {
    $mk = New-InstallMarker $Target 'install'
    Say ""
    if ($mk.written) {
      Say ("安装标记已写入：" + $mk.path + "（dataDirectory = 相对路径，runtimeDataDirectory 由首次启动回填）") 'Green'
    } else {
      Say ("安装标记已存在且完整，未覆盖：" + $mk.path) 'Gray'
    }
  }
  Show-ProtocolsHint $Target

  Say ""
  Say "下一步：双击 QQ Agent.exe 或跑 -Action launch；首次启动要填 API Key、主人 QQ 等，见 README「首次配置必填项」。" 'White'
}

# ---------------------------------------------------------------- 启动

function Invoke-Launch {
  if (-not (Test-Path -LiteralPath $Target)) { throw "安装目录不存在：$Target" }
  # 启动前兜底补标记：从旧版安装器升上来、或手工拷目录时常常没有这个文件。
  $mk = New-InstallMarker $Target 'launch'
  if ($mk.written) { Say ("[补] 安装标记缺失，已按目标目录生成：" + $mk.path + "（首次启动回填数据目录）") 'Yellow' }
  Show-ProtocolsHint $Target
  $exe = Join-Path $Target 'QQ Agent.exe'
  if (-not (Test-Path -LiteralPath $exe)) {
    $cand = @(Get-ChildItem -LiteralPath $Target -Filter *.exe -File | Where-Object { $_.Name -notlike 'Uninstall*' })
    if ($cand.Count -eq 0) { throw "目录里找不到可执行文件：$Target" }
    $exe = $cand[0].FullName
  }
  Say ("启动：" + $exe) 'White'
  Start-Process -FilePath $exe -WorkingDirectory $Target | Out-Null
  $uri = 'http://127.0.0.1:3210/'
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    try {
      $null = Invoke-WebRequest -Uri $uri -UseBasicParsing -TimeoutSec 2
      Say ("控制台已就绪：" + $uri) 'Green'
      # 就绪判断只看 /api/status 的 onebot.connected，不看端口：协议端端口每次启动都会变，
      # 端口能被连上也不代表 QQ 真的在线。
      $statusUri = 'http://127.0.0.1:3210/api/status'
      $stage = ''; $obError = ''
      for ($k = 0; $k -lt 24; $k++) {
        try {
          $s = Invoke-RestMethod -Uri $statusUri -TimeoutSec 3
          $ob = $s.onebot
          if ($ob -and $ob.connected) {
            $who = if ($ob.selfId) { [string]$ob.selfId } else { '账号校验中' }
            $nick = if ($ob.selfNickname) { '（' + $ob.selfNickname + '）' } else { '' }
            Say ("QQ 已连接：" + $who + $nick) 'Green'
            return
          }
          $stage = if ($ob -and $ob.stage) { [string]$ob.stage } else { '' }
          $obError = if ($ob -and $ob.error) { [string]$ob.error } else { '' }
        } catch { }
        Start-Sleep -Milliseconds 500
      }
      if ($stage -or $obError) {
        Say ("控制台起来了，QQ 暂未连上（stage=" + $stage + $(if ($obError) { '，' + $obError } else { '' }) + "）") 'Yellow'
      } else {
        Say "控制台起来了，但 12 秒内没读到 QQ 连接状态（/api/status 还没就绪）" 'Yellow'
      }
      Say "  协议端端口每次启动都会变，宿主会自己重连；一直停在 disconnected 的话，检查 protocols\ 里的协议端是否在跑。" 'DarkGray'
      return
    } catch { }
  }
  Say ("进程已启动，但 30 秒内还没连上控制台：" + $uri + "（插件加载慢或端口被占用，稍等一下再刷新）") 'Yellow'
}

# ---------------------------------------------------------------- 检查现状

function Invoke-Status {
  if (-not (Test-Path -LiteralPath $Target)) { throw "安装目录不存在：$Target" }
  $dataDir = Get-DataDirName $Target
  $state = Read-State $Target
  Say ""
  Say ("安装目录：" + (Resolve-Path -LiteralPath $Target).Path) 'White'
  Say ("数据目录：" + $dataDir + "（脚本不碰这里）") 'Gray'
  Say ("可执行：" + $(if (Test-Path -LiteralPath (Join-Path $Target 'QQ Agent.exe')) { 'QQ Agent.exe 在' } else { '未找到 QQ Agent.exe' })) 'Gray'
  if (-not $state) {
    Say "这个目录没有安装清单（不是本脚本装的，或是手工解压）。跑一次 update 即可建档，之后才有幽灵文件清理。" 'Yellow'
    return
  }
  Say ("清单：" + $state.installedAt + "  tag=" + $state.tag) 'Gray'
  Say ""
  Say "组件：" 'White'
  $rows = @()
  foreach ($prop in $state.components.PSObject.Properties) {
    $c = $prop.Value
    $missing = 0
    foreach ($f in @($c.files)) {
      if (-not (Test-Path -LiteralPath (Join-Path $Target ($f.Replace('/', '\'))))) { $missing++ }
    }
    $rows += [pscustomobject]@{ 组件 = $prop.Name; 版本 = $c.version; 日期 = $c.stamp; 文件数 = @($c.files).Count; 缺失 = $missing }
  }
  ($rows | Sort-Object @{ Expression = { if ($_.组件 -like 'core-*') { 0 } elseif ($_.组件 -eq 'extensions') { 1 } else { 2 } } }, 组件 | Format-Table -AutoSize | Out-String).Trim() | ForEach-Object { Say $_ }

  # 目录里有、清单里没有的文件（手工改的、残留的、*.bak）
  $known = New-Object System.Collections.Generic.HashSet[string]
  foreach ($prop in $state.components.PSObject.Properties) { foreach ($f in @($prop.Value.files)) { [void]$known.Add($f) } }
  $extra = @()
  foreach ($f in (Get-ChildItem -LiteralPath (Join-Path $Target 'extensions') -Recurse -File -ErrorAction SilentlyContinue)) {
    $rel = $f.FullName.Substring($Target.Length + 1).Replace('\', '/')
    if (-not $known.Contains($rel) -and -not (Test-KeepPath $rel $dataDir)) { $extra += $rel }
  }
  Say ""
  if ($extra.Count -eq 0) {
    Say "extensions/ 下没有清单外的多余文件，干净。" 'Green'
  } else {
    Say ("extensions/ 下有 " + $extra.Count + " 个清单外文件（手工放的、旧版残留、或你改过的）：") 'Yellow'
    $extra | Select-Object -First 12 | ForEach-Object { Say ("  - " + $_) 'DarkYellow' }
    if ($extra.Count -gt 12) { Say ("  … 还有 " + ($extra.Count - 12) + " 个") 'DarkYellow' }
    Say "  想让新版说了算：把目标目录换成一个干净的、跑 -Action update（会按清单处理）；只想清这些文件：确认后手工移进 .dfy-setup\trash。" 'DarkGray'
  }
}

# ---------------------------------------------------------------- 版本比较与防降级

function ConvertTo-VerParts([string]$v) {
  return @((([string]$v) -split '[^0-9]+') | Where-Object { $_ -ne '' } | ForEach-Object { [int]$_ })
}

function Test-VersionOlder([string]$candidate, [string]$baseline) {
  if (-not $candidate -or -not $baseline) { return $false }
  $a = ConvertTo-VerParts $candidate
  $b = ConvertTo-VerParts $baseline
  $n = [Math]::Max($a.Count, $b.Count)
  for ($i = 0; $i -lt $n; $i++) {
    $x = if ($i -lt $a.Count) { $a[$i] } else { 0 }
    $y = if ($i -lt $b.Count) { $b[$i] } else { 0 }
    if ($x -lt $y) { return $true }
    if ($x -gt $y) { return $false }
  }
  return $false
}

# ---------------------------------------------------------------- 以现有安装建档（adopt）

function Invoke-Adopt {
  if (-not (Test-Path -LiteralPath $Target)) { throw "安装目录不存在：$Target" }
  $root = (Resolve-Path -LiteralPath $Target).Path
  if (-not (Test-Path -LiteralPath (Join-Path $root 'resources\app'))) { throw "不像安装目录（缺 resources\app）：$root" }

  $state = Read-State $root
  if ($state -and -not $Force) {
    throw ("已经有安装清单（" + $state.installedAt + "）。要用当前磁盘状态重建请加 -Force——只重写 .dfy-setup\state.json，不动任何安装文件。")
  }

  $dataDir = Get-DataDirName $root
  $appVer = ''
  try { $appVer = [string]((Get-Content -LiteralPath (Join-Path $root 'resources\app\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version) } catch { $appVer = 'unknown' }

  Say ""
  Say ("以现有安装建档：" + $root) 'White'
  Say ("版本口径：" + $appVer + "（取自 resources\app\package.json，不是发布包）") 'Gray'
  Say ""

  $buckets = @{ 'core-runtime' = @(); 'core-app' = @(); 'extensions' = @() }
  $skipRe = '\\(data-v05|logs|protocols|_patch-kit|_probe|_backup-|\.git|\.dfy-setup)\\'
  foreach ($f in (Get-ChildItem -LiteralPath $root -Recurse -File -Force -ErrorAction SilentlyContinue)) {
    $rel = $f.FullName.Substring($root.Length + 1)
    $relFs = $rel.Replace('\', '/')
    if ($rel -match $skipRe) { continue }
    if ($rel -eq $dataDir -or $rel.StartsWith($dataDir + '\')) { continue }
    if (Test-KeepPath $relFs $dataDir) { continue }
    if ($rel -match '^resources\\app\\') { $k = 'core-app' }
    elseif ($rel -match '^extensions\\plugins\\([^\\]+)\\') { $k = 'plugin:' + $Matches[1] }
    elseif ($rel -match '^extensions\\skills\\([^\\]+)\\') { $k = 'skill:' + $Matches[1] }
    elseif ($rel -match '^extensions\\') { $k = 'extensions' }
    elseif ($rel -match '^locales\\' -or $rel -notmatch '\\') { $k = 'core-runtime' }
    else { continue }
    if (-not $buckets.ContainsKey($k)) { $buckets[$k] = @() }
    $buckets[$k] += [pscustomobject]@{ path = $relFs; size = [int64]$f.Length }
  }

  # 版本口径：插件/技能各自读自己的 plugin.json，别的组件用 app 版本
  $comps = [ordered]@{}
  $total = 0
  $order = @('core-runtime', 'core-app', 'extensions') + @($buckets.Keys | Where-Object { $_ -like 'plugin:*' -or $_ -like 'skill:*' } | Sort-Object)
  foreach ($k in $order) {
    if (-not $buckets.ContainsKey($k)) { continue }
    $list = @($buckets[$k])
    if ($list.Count -eq 0) { continue }
    $total += $list.Count
    $ver = $appVer
    if ($k -like 'plugin:*') {
      $pjPath = Join-Path $root ('extensions\plugins\' + $k.Substring(7) + '\plugin.json')
      if (Test-Path -LiteralPath $pjPath) { try { $ver = [string]((Get-Content -LiteralPath $pjPath -Raw -Encoding UTF8 | ConvertFrom-Json).version) } catch {} }
    } elseif ($k -like 'skill:*') {
      $skDir = Join-Path $root ('extensions\skills\' + $k.Substring(6))
      foreach ($meta in @('skill.json', 'plugin.json')) {
        $sjPath = Join-Path $skDir $meta
        if (-not (Test-Path -LiteralPath $sjPath)) { continue }
        try {
          $v = [string]((Get-Content -LiteralPath $sjPath -Raw -Encoding UTF8 | ConvertFrom-Json).version)
          if ($v) { $ver = $v; break }
        } catch {}
      }
    }
    $mb = [math]::Round((($list | Measure-Object -Property size -Sum).Sum) / 1MB, 1)
    Say ("  " + $k.PadRight(22) + $list.Count.ToString().PadLeft(5) + " 个文件  " + $mb.ToString().PadLeft(7) + " MB  " + $ver) 'Gray'
    $comps[$k] = [pscustomobject]@{
      version = $ver
      stamp   = (Get-Date -Format 'yyyyMMdd')
      package = '(adopt 当前安装，非发布包)'
      source  = 'adopt'
      files   = $list
    }
  }
  Say ""
  Say ("合计 " + $total + " 个文件进入基线（文件名 + 大小），运行期目录（" + $dataDir + " / logs / protocols）和数据目录外的东西不计") 'Gray'

  $newState = [pscustomobject]@{
    schema      = 2
    tag         = $appVer
    target      = $root
    installedAt = (Get-Date).ToString('o')
    adoptedAt   = (Get-Date).ToString('o')
    components  = [pscustomobject]$comps
  }
  if ($DryRun) {
    Say ""
    Say "[预览] 将写入 .dfy-setup\state.json（未写入）" 'Yellow'
    return
  }
  Save-State $root $newState
  Say ""
  Say ("清单已写入：" + (Join-Path $root ($StateDir + '\state.json'))) 'Green'
  Say "  这是磁盘现状快照，没有改动、也没有补装任何文件；之后 -Action verify 会按它查文件少没少、被改没改。" 'DarkGray'
}

# ---------------------------------------------------------------- 修复安装标记（marker）

function Invoke-Marker {
  $root = $Target
  if (-not (Test-Path -LiteralPath $root)) { throw "安装目录不存在：$root" }

  # 离线模式：装完还没启动、或实例压根连不上时，只按目标目录写一份内核能接受的最小标记。
  if ($Offline) {
    Say ""
    Say ("离线修复安装标记：" + (Join-Path $root '.qq-agent-install.json')) 'White'
    if ($DryRun) { Say "  [预览] 未写入" 'Yellow'; return }
    $mk = New-InstallMarker $root 'marker-offline'
    if ($mk.written) {
      Say "  已写入（dataDirectory 保持安装目录内相对路径；runtimeDataDirectory 留空，首次启动回填）" 'Green'
    } else {
      Say ("  " + $mk.reason) 'Gray'
    }
    return
  }

  $info = Get-RuntimeInstallInfo $root
  if (-not $info -or -not $info.dataDir) { throw "拿不到运行实例的数据目录（控制台未启动且没有 QQ_AGENT_DATA_DIR）。先启动实例，或设置环境变量后再跑。" }
  if (-not (Test-Path -LiteralPath $info.dataDir)) { throw ("运行实例的数据目录不存在：" + $info.dataDir) }

  $markerPath = Join-Path $root '.qq-agent-install.json'
  $old = $null
  $oldRaw = ''
  $oldInstalledAt = ''
  if (Test-Path -LiteralPath $markerPath) {
    try {
      $oldRaw = Get-Content -LiteralPath $markerPath -Raw -Encoding UTF8
      $old = $oldRaw | ConvertFrom-Json
      $m = [regex]::Match($oldRaw, '"installedAt"\s*:\s*"([^"]*)"')
      if ($m.Success) { $oldInstalledAt = $m.Groups[1].Value }
    }
    catch { throw ("现有安装标记解析失败，先备份再修：" + $_.Exception.Message) }
  }

  # core 的 src/install/state.js 只接受安装目录内的相对路径；外部数据目录单独记在 runtimeDataDirectory。
  $oldDataDir = if ($old -and $old.dataDirectory) { [string]$old.dataDirectory } else { '' }
  $coreSafeData = if ($oldDataDir -and -not [IO.Path]::IsPathRooted($oldDataDir) -and -not $oldDataDir.Contains(':')) { $oldDataDir } else { 'data-v05' }
  $rootFull = [IO.Path]::GetFullPath($root).TrimEnd('\')
  if ($info.dataDir.StartsWith($rootFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
    $coreSafeData = $info.dataDir.Substring($rootFull.Length + 1).Replace('\', '/')
  }

  $oldExt = if ($old -and $old.extensionDirectory) { [string]$old.extensionDirectory } else { 'extensions' }
  if (-not $oldExt -or [IO.Path]::IsPathRooted($oldExt) -or $oldExt.Contains(':')) { $oldExt = 'extensions' }

  $version = if ($info.version) { $info.version } elseif ($old -and $old.version) { [string]$old.version } else { '' }
  if (-not $version) {
    try { $version = [string]((Get-Content -LiteralPath (Join-Path $root 'resources\app\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version) } catch { $version = 'unknown' }
  }

  $new = [ordered]@{
    schema                    = if ($old -and $old.schema) { $old.schema } else { 1 }
    version                   = $version
    dataDirectory             = $coreSafeData
    runtimeDataDirectory      = $info.dataDir
    runtimeDataDirectorySource = $info.source
    extensionDirectory        = $oldExt
    legacyMigration           = if ($old -and $old.legacyMigration) { [string]$old.legacyMigration } else { 'accepted' }
    installedAt               = if ($oldInstalledAt) { $oldInstalledAt } elseif ($old -and $old.installedAt) { [string]$old.installedAt } else { (Get-Date).ToString('o') }
    sourceVersion             = if ($old -and $old.sourceVersion) { [string]$old.sourceVersion } else { '' }
    markerRepairedAt          = (Get-Date).ToString('o')
  }

  Say ""
  Say ("修复安装标记：" + $markerPath) 'White'
  Say ("  运行实例数据目录：" + $info.dataDir + "（" + $info.source + "）") 'Gray'
  Say ("  core dataDirectory：" + $coreSafeData + "（保持安装目录内相对路径，避免启动校验拒绝）") 'Gray'
  Say ("  扩展目录：" + $oldExt) 'Gray'
  if ($DryRun) { Say "  [预览] 未写入" 'Yellow'; return }
  $new | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $markerPath -Encoding UTF8
  Say "  已写入。下次 verify 会按 runtimeDataDirectory 认数据目录。" 'Green'
}

# ---------------------------------------------------------------- 完整性自检

function Test-FileAt([string]$rel) {
  return (Test-Path -LiteralPath (Join-Path $Target ($rel.Replace('/', '\'))))
}

function Get-NormalizedTextHash([string]$text) {
  $norm = $text.Replace("`r`n", "`n").Replace("`r", "`n")
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $bytes = [Text.Encoding]::UTF8.GetBytes($norm)
    return (($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) -join '')
  } finally { $sha.Dispose() }
}

function Get-LocalTextHash([string]$path) {
  return (Get-NormalizedTextHash ([IO.File]::ReadAllText($path, [Text.Encoding]::UTF8)))
}

function Get-ZipTextHash([string]$zipPath, [string]$rel) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
  $zip = [IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    $name = $rel.Replace('\', '/')
    $entry = $zip.Entries | Where-Object { $_.FullName.Replace('\', '/') -eq $name } | Select-Object -First 1
    if (-not $entry) { return '' }
    $reader = [IO.StreamReader]::new($entry.Open(), [Text.Encoding]::UTF8)
    try { return (Get-NormalizedTextHash $reader.ReadToEnd()) } finally { $reader.Dispose() }
  } finally { $zip.Dispose() }
}

function Get-StateFileMap($state) {
  $map = @{}
  if ($state -and $state.components) {
    foreach ($prop in $state.components.PSObject.Properties) {
      foreach ($f in @($prop.Value.files)) {
        if (-not $f) { continue }
        if ($f -is [string]) { $map[$f] = [pscustomobject]@{ component = $prop.Name; size = $null } }
        elseif ($f.path) { $map[[string]$f.path] = [pscustomobject]@{ component = $prop.Name; size = $f.size } }
      }
    }
  }
  return $map
}

function Invoke-Verify {
  if (-not (Test-Path -LiteralPath $Target)) { throw "安装目录不存在：$Target" }
  $root = (Resolve-Path -LiteralPath $Target).Path
  $dataDir = Get-DataDirName $root
  $state = Read-State $root
  $ok = 0; $bad = 0; $warn = 0
  $problems = @()
  $warnings = @()

  Say ""
  Say ("完整性自检：" + $root) 'White'
  Say ("数据目录：" + $dataDir + "（不参与检查，只确认在不在）") 'DarkGray'
  Say ""

  # ---- 1. 安装根结构
  Say "① 安装根结构" 'White'
  $exe = Get-ChildItem -LiteralPath $root -Filter *.exe -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notlike 'Uninstall*' } | Select-Object -First 1
  if ($exe) { Say ("  [OK] 可执行：" + $exe.Name) 'Green'; $ok++ }
  else { Say "  [!] 根目录没有可执行文件（QQ Agent.exe 丢了？）" 'Red'; $bad++; $problems += '缺少可执行文件' }

  $struct = @(
    @{ p = 'resources\app\package.json'; need = $true;  name = 'resources\app\package.json' },
    @{ p = 'resources\app\src\kernel';   need = $true;  name = 'resources\app\src\kernel' },
    @{ p = 'resources\app\node_modules'; need = $false; name = 'resources\app\node_modules（运行依赖）' },
    @{ p = 'resources\app\bundled';      need = $true;  name = 'resources\app\bundled' },
    @{ p = 'extensions\plugins';         need = $true;  name = 'extensions\plugins' },
    @{ p = 'extensions\skills';          need = $false; name = 'extensions\skills' },
    @{ p = $dataDir;                     need = $false; name = ($dataDir + '（运行期数据）') }
  )
  foreach ($s in $struct) {
    if (Test-Path -LiteralPath (Resolve-InstallPath $root $s.p)) {
      Say ("  [OK] " + $s.name) 'Green'; $ok++
    } elseif ($s.need) {
      Say ("  [!] 缺 " + $s.name) 'Red'; $bad++; $problems += ("缺 " + $s.name)
    } else {
      Say ("  [-] 没有 " + $s.name + "（不致命）") 'DarkYellow'; $warn++; $warnings += ("没有 " + $s.name)
    }
  }
  $nm = Join-Path $root 'resources\app\node_modules'
  if (Test-Path -LiteralPath $nm) {
    $nmCount = @(Get-ChildItem -LiteralPath $nm -Directory -ErrorAction SilentlyContinue).Count
    if ($nmCount -ge 10) { Say ("  [OK] node_modules 依赖目录 " + $nmCount + " 个") 'Green'; $ok++ }
    else { Say ("  [!] node_modules 只有 " + $nmCount + " 个依赖目录，疑似依赖不全（npm install --omit=dev 可补）") 'Red'; $bad++; $problems += ('node_modules 只有 ' + $nmCount + ' 个依赖目录') }
    # 依赖声明逐个核对（比数目录更准：声明了没装就是真缺）
    $pkgJson = Join-Path $root 'resources\app\package.json'
    if (Test-Path -LiteralPath $pkgJson) {
      try {
        $deps = @((Get-Content -LiteralPath $pkgJson -Raw -Encoding UTF8 | ConvertFrom-Json).dependencies.PSObject.Properties | ForEach-Object { $_.Name })
        $deps = @($deps | Where-Object { $_ -ne 'electron' })
        $depMissing = @($deps | Where-Object { -not (Test-Path -LiteralPath (Join-Path $nm $_)) })
        if ($depMissing.Count -eq 0) { Say ("  [OK] package.json 声明的 " + $deps.Count + " 个依赖都在") 'Green'; $ok++ }
        else {
          Say ("  [!] 声明了但没装：" + ($depMissing -join ', ')) 'Red'
          $bad++; $problems += ('依赖缺失：' + ($depMissing -join ', '))
        }
      } catch { Say ("  [-] package.json 读不了，跳过依赖核对：" + $_.Exception.Message) 'DarkYellow'; $warn++ }
    }
  }

  # ---- 2. 组件清单（state.json）
  Say ""
  Say "② 组件清单核对（.dfy-setup\state.json）" 'White'
  if (-not $state) {
    Say "  [-] 没有安装清单：这个目录不是启动器装的，或曾手工解压" 'DarkYellow'
    Say "      只能做结构与插件自检；跑一次 -Action update 即可建档，之后能查文件级缺失。" 'DarkGray'
    $warn++
  } else {
    $fileMap = Get-StateFileMap $state
    $missing = @()
    $sizeBad = @()
    foreach ($rel in $fileMap.Keys) {
      if (-not (Test-FileAt $rel)) { $missing += $rel; continue }
      $meta = $fileMap[$rel]
      if ($meta.size) {
        $actual = (Get-Item -LiteralPath (Join-Path $root ($rel.Replace('/', '\')))).Length
        if ([int64]$actual -ne [int64]$meta.size) { $sizeBad += ("{0}（清单 {1}，实际 {2}）" -f $rel, $meta.size, $actual) }
      }
    }
    $when = ''
    try { $when = ([datetime]$state.installedAt).ToString('yyyy-MM-dd HH:mm') } catch { $when = [string]$state.installedAt }
    $kindText = $(if ($state.adoptedAt) { '（adopt 现状快照）' } else { '' })
    Say ("  清单日期：" + $when + "  tag=" + $state.tag + "  组件 " + @($state.components.PSObject.Properties).Count + " 个、文件 " + $fileMap.Count + " 个" + $kindText) 'Gray'
    if ($missing.Count -eq 0 -and $sizeBad.Count -eq 0) {
      Say ("  [OK] 清单内文件都在" + $(if (@($fileMap.Values | Where-Object { $_.size }).Count -gt 0) { "、大小一致" } else { "" })) 'Green'; $ok++
    } else {
      if ($missing.Count -gt 0) {
        Say ("  [!] 清单内有 " + $missing.Count + " 个文件不见了：") 'Red'
        $missing | Select-Object -First 10 | ForEach-Object { Say ("      - " + $_) 'DarkRed' }
        if ($missing.Count -gt 10) { Say ("      … 还有 " + ($missing.Count - 10) + " 个") 'DarkRed' }
        $bad++; $problems += ('清单内缺 ' + $missing.Count + ' 个文件')
      }
      if ($sizeBad.Count -gt 0) {
        Say ("  [!] 大小与清单不符（被改过）：" + $sizeBad.Count + " 个") 'Red'
        $sizeBad | Select-Object -First 6 | ForEach-Object { Say ("      - " + $_) 'DarkRed' }
        $bad++; $problems += ('清单内大小不符 ' + $sizeBad.Count + ' 个')
      }
    }
  }

  # 数据目录口径：.qq-agent-install.json（缺失/解析失败/关键字段为空都算问题）
  $instJson = Join-Path $root '.qq-agent-install.json'
  if (Test-Path -LiteralPath $instJson) {
    try {
      $ij = Get-Content -LiteralPath $instJson -Raw -Encoding UTF8 | ConvertFrom-Json
      if (-not $ij) { throw '安装标记为空' }
      $dataValue = [string]$ij.dataDirectory
      $extValue = [string]$ij.extensionDirectory
      $runtimeValue = [string]$ij.runtimeDataDirectory

      if (-not $dataValue) {
        Say "  [!] 安装标记的 dataDirectory 为空" 'Red'; $bad++; $problems += '安装标记 dataDirectory 为空'
      }
      if (-not $extValue) {
        Say "  [!] 安装标记的 extensionDirectory 为空（会导致扩展根回退到 resources/app）" 'Red'; $bad++; $problems += '安装标记 extensionDirectory 为空'
      } else {
        $extPath = Resolve-InstallPath $root $extValue
        if (Test-Path -LiteralPath $extPath) { Say ("  [OK] 安装标记 extensionDirectory=" + $extValue) 'Green'; $ok++ }
        else { Say ("  [!] 安装标记 extensionDirectory=" + $extValue + "，但目录不在") 'Red'; $bad++; $problems += ('扩展目录不存在：' + $extValue) }
      }

      if ($runtimeValue) {
        $runtimePath = Resolve-InstallPath $root $runtimeValue
        if (Test-Path -LiteralPath $runtimePath) { Say ("  [OK] 运行数据目录=" + $runtimeValue + "（" + $ij.runtimeDataDirectorySource + "）") 'Green'; $ok++ }
        else { Say ("  [!] 运行数据目录=" + $runtimeValue + "，但目录不在") 'Red'; $bad++; $problems += ('运行数据目录不存在：' + $runtimeValue) }
      } elseif ($dataValue) {
        $dataPath = Resolve-InstallPath $root $dataValue
        if (Test-Path -LiteralPath $dataPath) { Say ("  [OK] 安装标记 dataDirectory=" + $dataValue + "，目录在") 'Green'; $ok++ }
        else { Say ("  [!] 安装标记 dataDirectory=" + $dataValue + "，但目录不在") 'Red'; $bad++; $problems += ('数据目录不存在：' + $dataValue) }
      }
    } catch {
      Say ("  [!] .qq-agent-install.json 解析失败：" + $_.Exception.Message) 'Red'
      $bad++; $problems += '安装标记解析失败'
    }
  } else {
    Say "  [!] 没有 .qq-agent-install.json：扩展根会回退，不能静默放行" 'Red'
    $bad++; $problems += '安装标记缺失'
  }

  # ---- 3. 小包版本 vs 已装版本（防降级）
  Say ""
  Say "③ 小包版本 vs 已装版本" 'White'
  if ($Source -and (Test-Path -LiteralPath $Source)) {
    $srcPkgs = @(Select-Packages $Source | Where-Object { $_.Kind -ne 'portable' })
    $drift = @(); $same = 0; $unknown = 0
    foreach ($p in $srcPkgs) {
      if ($p.Kind -eq 'extensions') {
        $inside = Get-ZipPluginVersions $p.Path
        foreach ($id in $inside.Keys) {
          $cKey = 'plugin:' + $id
          if (-not ($state -and $state.components -and ($state.components.PSObject.Properties.Name -contains $cKey))) { continue }
          $iv = $state.components.($cKey).version
          if ($iv -and (Test-VersionOlder $inside[$id] $iv)) { $drift += [pscustomobject]@{ Key = ('plugin:' + $id + '（合集包内）'); Pkg = $inside[$id]; Installed = $iv } }
        }
        continue
      }
      $instVer = $null
      if ($state -and $state.components -and ($state.components.PSObject.Properties.Name -contains $p.Key) -and $state.components.($p.Key).version) {
        $instVer = [string]$state.components.($p.Key).version
      } elseif ($p.Kind -eq 'plugin') {
        $pj = Join-Path $root ('extensions\plugins\' + $p.PluginId + '\plugin.json')
        if (Test-Path -LiteralPath $pj) { try { $instVer = [string]((Get-Content -LiteralPath $pj -Raw -Encoding UTF8 | ConvertFrom-Json).version) } catch {} }
      }
      if (-not $instVer) { $unknown++; continue }
      if (Test-VersionOlder $p.Version $instVer) { $drift += [pscustomobject]@{ Key = $p.Key; Pkg = $p.Version; Installed = $instVer } }
      else { $same++ }
    }
    if ($drift.Count -eq 0) {
      Say ("  [OK] " + $same + " 个组件包版本不低于已装版本" + $(if ($unknown) { "（" + $unknown + " 个无法比对）" } else { '' })) 'Green'; $ok++
    } else {
      Say ("  [!] " + $drift.Count + " 个包比已装旧，直接 update 会降级（启动器现在会自动跳过，加 -Force 才覆盖）：") 'Yellow'
      foreach ($d in $drift) { Say ("      - " + $d.Key + "：包 " + $d.Pkg + " < 已装 " + $d.Installed) 'Yellow' }
      $warn++; $warnings += ('包版本落后：' + (($drift | ForEach-Object { $_.Key + ' ' + $_.Pkg }) -join '、'))
    }
  } else {
    Say "  [-] 没给 -Source，跳过" 'DarkGray'
  }

  # ---- 3. 对照包内清单（必须显式给 -Source 才做）
  Say ""
  $srcGiven = $script:SourceExplicit -and $Source -and (Test-Path -LiteralPath $Source)
  $srcLabel = if ($srcGiven) { "（来源：" + $Source + "）" } elseif ($script:SourceExplicit) { "（-Source 指向的目录不存在，跳过）" } else { "（没显式给 -Source，跳过）" }
  Say ("④ 对照小包里声明的文件" + $srcLabel) 'White'
  if (-not $script:SourceExplicit) {
    Say "  [-] 不拿本机历史小包清单做比对：历史 release-split 与本机安装不同源时，换行差异会报出假的「大小不符」" 'DarkGray'
    Say "      要对照某个小包目录，请显式加 -Source <目录>" 'DarkGray'
  }
  $manifestPkgs = @()
  if ($srcGiven) {
    $pkgs = Select-Packages $Source
    $manifestPkgs = @($pkgs | Where-Object { $_.Kind -ne 'portable' })
  }
  if ($manifestPkgs.Count -eq 0) {
    Say "  [-] 跳过（没有小包目录或里面没有可识别的小包）" 'DarkGray'
  } else {
    $sumOk = 0; $sumBad = 0; $sumNoManifest = 0
    $missingList = @()
    $sizeBad = @()
    $hashBad = @()
    foreach ($p in $manifestPkgs) {
      $mf = Get-ZipManifest $p.Path
      if (-not $mf -or -not $mf.plugins) { $sumNoManifest++; continue }
      foreach ($prop in $mf.plugins.PSObject.Properties) {
        foreach ($f in @($prop.Value.files)) {
          $rel = [string]$f.path
          if (-not $rel) { continue }
          if (-not (Test-FileAt $rel)) { $missingList += $rel; continue }
          $dest = Join-Path $root ($rel.Replace('/', '\'))
          $actualSize = (Get-Item -LiteralPath $dest).Length
          if ($f.size -and $actualSize -ne [int64]$f.size) {
            # 反向判断：除已知二进制后缀外一律按文本比对换行归一化后的内容。
            # 之前是正向白名单 \.(js|json|md|ps1|html|css)$，.py/.txt/.yml 等全被漏掉，直接报"大小不符"。
            $isText = $rel -notmatch '\.(zip|7z|gz|tgz|tar|exe|dll|msi|msix|pdb|node|so|dylib|jar|class|png|jpe?g|gif|webp|bmp|ico|svgz|woff2?|ttf|otf|eot|pdf|mp3|mp4|wav|flac|ogg|webm|dat|bin|pak|db|sqlite|pyc|pfx|cer|keystore)$'
            if ($isText -and -not $StrictBytes) {
              $localHash = Get-LocalTextHash $dest
              $zipHash = Get-ZipTextHash $p.Path $rel
              if ($localHash -and $zipHash -and $localHash -eq $zipHash) {
                $sumOk++
                continue
              }
            }
            $sizeBad += ("{0}（声明 {1}，实际 {2}）" -f $rel, $f.size, $actualSize)
            continue
          }
          if ($DeepHash -and $f.sha256) {
            $h = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash.ToLower()
            if ($h -ne ([string]$f.sha256).ToLower()) { $hashBad += $rel; continue }
          }
          $sumOk++
        }
      }
    }
    $missingList = @($missingList | Select-Object -Unique)
    $sizeBad = @($sizeBad | Select-Object -Unique)
    $hashBad = @($hashBad | Select-Object -Unique)
    if ($sumOk -eq 0 -and $missingList.Count -eq 0 -and $sizeBad.Count -eq 0 -and $hashBad.Count -eq 0) {
      Say "  [-] 没读到任何清单文件（这批包可能是加清单之前打的，重打一次才带校验信息）" 'DarkYellow'
      $warn++
    } elseif ($missingList.Count -eq 0 -and $sizeBad.Count -eq 0 -and $hashBad.Count -eq 0) {
      Say ("  [OK] 小包声明的文件都在、大小一致（" + $sumOk + " 个" + $(if ($DeepHash) { "，含 SHA256" } else { '' }) + "）") 'Green'; $ok++
    } else {
      if ($missingList.Count) { Say ("  [!] 包里有、盘上没有 " + $missingList.Count + " 个：") 'Red' }
      $missingList | Select-Object -First 10 | ForEach-Object { Say ("      - " + $_) 'DarkRed' }
      if ($missingList.Count -gt 10) { Say ("      … 还有 " + ($missingList.Count - 10) + " 个") 'DarkRed' }
      if ($sizeBad.Count) {
        Say ("  [!] 与包内声明不一致" + $sizeBad.Count + " 个（版本不同 / 被改过 / 没解全）") 'Red'
        $sizeBad | Select-Object -First 6 | ForEach-Object { Say ("      - " + $_) 'DarkRed' }
      }
      if ($hashBad.Count) {
        Say ("  [!] SHA256 不符 " + $hashBad.Count + " 个：") 'Red'
        $hashBad | Select-Object -First 6 | ForEach-Object { Say ("      - " + $_) 'DarkRed' }
      }
      $bad++; $problems += ('包声明文件不一致 ' + ($missingList.Count + $sizeBad.Count + $hashBad.Count) + ' 处')
    }
    if ($sumNoManifest) { Say ("  [-] " + $sumNoManifest + " 个包没有清单（老包或手工打的），只参与了覆盖安装，不参与校验") 'DarkGray' }
  }

  # ---- 3b. 小包目录自带的 SHA256SUMS.txt（pack-split.ps1 会一并产出）
  if ($srcGiven) {
    $sumFile = Join-Path $Source 'SHA256SUMS.txt'
    Say ""
    Say "④b 对照 SHA256SUMS.txt" 'White'
    if (-not (Test-Path -LiteralPath $sumFile)) {
      Say "  [-] 目录里没有 SHA256SUMS.txt（老发布的包），跳过" 'DarkGray'
    } else {
      $sumOkN = 0; $sumBadN = 0; $sumMissN = 0
      foreach ($line in (Get-Content -LiteralPath $sumFile -Encoding UTF8)) {
        if (-not $line.Trim() -or $line.TrimStart().StartsWith('#')) { continue }
        $m = [regex]::Match($line, '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$')
        if (-not $m.Success) { continue }
        $want = $m.Groups[1].Value.ToLower()
        $name = $m.Groups[2].Value.Trim().Replace('/', '\')
        $f = Join-Path $Source $name
        if (-not (Test-Path -LiteralPath $f)) { $sumMissN++; continue }
        $got = (Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash.ToLower()
        if ($got -eq $want) { $sumOkN++ } else {
          $sumBadN++
          Say ("  [!] SHA256 不符：" + $name) 'Red'
        }
      }
      if ($sumBadN -eq 0 -and $sumMissN -eq 0) {
        Say ("  [OK] " + $sumOkN + " 个包与校验文件一致（下载完整）") 'Green'; $ok++
      } elseif ($sumBadN -eq 0) {
        Say ("  [-] 校验文件里列了、目录里没有的包 " + $sumMissN + " 个（只下一部分时正常）") 'DarkYellow'; $warn++
      } else {
        Say ("  [!] " + $sumBadN + " 个包下载不完整或被打过，重新下载这些包") 'Red'
        $bad++; $problems += ('SHA256SUMS 不符 ' + $sumBadN + ' 个')
      }
    }
  }

  # ---- 4. 插件自检
  Say ""
  Say "⑤ 插件目录自检" 'White'
  $plugDir = Join-Path $root 'extensions\plugins'
  $plugins = 0; $pluginBad = 0
  if (Test-Path -LiteralPath $plugDir) {
    foreach ($d in (Get-ChildItem -LiteralPath $plugDir -Directory | Sort-Object Name)) {
      $plugins++
      $problemsHere = @()
      $pj = Join-Path $d.FullName 'plugin.json'
      if (-not (Test-Path -LiteralPath $pj)) {
        $problemsHere += '缺 plugin.json'
      } else {
        try {
          $j = Get-Content -LiteralPath $pj -Raw -Encoding UTF8 | ConvertFrom-Json
          if ($j.id -and ([string]$j.id -ne $d.Name)) { $problemsHere += ('id 写成 ' + $j.id + '，与目录名不符') }
          if (-not $j.version) { $problemsHere += '没有 version' }
          foreach ($panel in @($j.panels)) {
            if (-not $panel -or -not $panel.entry) { continue }
            $entryRel = ([string]$panel.entry).Replace('/', '\')
            $hit = (Test-Path -LiteralPath (Join-Path $d.FullName $entryRel)) -or
                   (Test-Path -LiteralPath (Join-Path $d.FullName ('ui\' + $entryRel)))
            if (-not $hit) { $problemsHere += ('面板 ' + $panel.id + ' 的 ' + $panel.entry + ' 不存在') }
          }
        } catch { $problemsHere += 'plugin.json 不是合法 JSON' }
      }
      if (-not (Test-Path -LiteralPath (Join-Path $d.FullName 'index.js'))) { $problemsHere += '缺 index.js（插件的加载入口）' }
      if ($problemsHere.Count) {
        $pluginBad++
        Say ("  [!] " + $d.Name + "：" + ($problemsHere -join '；')) 'Red'
        $problems += ($d.Name + '：' + ($problemsHere -join '；'))
      }
    }
    if ($plugins -eq 0) {
      Say "  [!] extensions\plugins 是空的" 'Red'; $bad++; $problems += '插件目录为空'
    } elseif ($pluginBad -eq 0) { Say ("  [OK] " + $plugins + " 个插件目录结构都正常（plugin.json / index.js / 面板入口）") 'Green'; $ok++ }
    else { Say ("  " + $plugins + " 个插件里有 " + $pluginBad + " 个不对劲") 'Yellow'; $bad++ }

    $skillsDir = Join-Path $root 'extensions\skills'
    if (Test-Path -LiteralPath $skillsDir) {
      $skillBad = 0
      foreach ($d in (Get-ChildItem -LiteralPath $skillsDir -Directory)) {
        $sj = Join-Path $d.FullName 'skill.json'
        $pj2 = Join-Path $d.FullName 'plugin.json'
        $hasMeta = (Test-Path -LiteralPath $sj) -or (Test-Path -LiteralPath $pj2)
        $hasEntry = (Test-Path -LiteralPath (Join-Path $d.FullName 'index.js')) -or (Test-Path -LiteralPath (Join-Path $d.FullName 'SKILL.md'))
        if (-not $hasMeta) { Say ("  [!] 技能 " + $d.Name + " 缺 skill.json / plugin.json") 'Red'; $skillBad++ }
        elseif (-not $hasEntry) { Say ("  [!] 技能 " + $d.Name + " 既没有 index.js 也没有 SKILL.md") 'Red'; $skillBad++ }
      }
      if ($skillBad -eq 0) { Say ("  [OK] 技能目录结构正常") 'Green' }
      else { $bad++ }
    }
  } else {
    Say "  [!] 没有 extensions\plugins" 'Red'; $bad++
  }

  # ---- 5. 结论
  Say ""
  Say ("-" * 58) 'DarkGray'
  if ($bad -eq 0) {
    if ($warn -eq 0) { Say ("结论：完整（" + $ok + " 项通过）") 'Green' }
    else { Say ("结论：可用，有 " + $warn + " 处提示（" + $ok + " 项通过）") 'Green' }
    foreach ($w in $warnings) { Say ("  · " + $w) 'DarkYellow' }
  } else {
    Say ("结论：发现 " + $problems.Count + " 个问题（" + $ok + " 项通过）") 'Red'
    foreach ($p in $problems) { Say ("  · " + $p) 'Red' }
    Say ""
    if ($srcGiven) {
      Say ("修复：pwsh tools/install/setup.ps1 -Action update -Source " + $Source + " -Target " + $root) 'White'
      Say "      更新会按包内清单补齐缺的文件、把多出来的移进 .dfy-setup\trash\；配置文件不会被覆盖。" 'DarkGray'
    } else {
      Say "修复：先 -Action download 或手动放好小包，再 -Action update -Source <包目录>（没给源就不知道拿哪个版本对齐）。" 'White'
    }
  }
  Say ""
  if ($FailOnIssue -and $bad -gt 0 -and $Action -eq 'verify') { exit 2 }
}

# ---------------------------------------------------------------- 下载小包
function Invoke-Download {
  $api = "https://api.github.com/repos/$Repo/releases"
  $uri = if ($Tag) { "$api/tags/$Tag" } else { "$api/latest" }
  Say ("查询 Release：" + $uri) 'Gray'
  $headers = @{ 'User-Agent' = 'qq-agent-dfy-setup'; 'Accept' = 'application/vnd.github+json' }
  if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "token $($env:GITHUB_TOKEN)" }
  $rel = Invoke-RestMethod -Uri $uri -Headers $headers -TimeoutSec 60
  $assets = @($rel.assets | Where-Object { $_.name -match '\.zip$' })
  $pick = @{}
  foreach ($a in $assets) {
    $info = Get-PackageInfo $a.name
    if (-not $info) { continue }
    $k = $info.Key
    if (-not $pick.ContainsKey($k)) { $pick[$k] = @{ info = $info; asset = $a } }
    else {
      $cur = $pick[$k].info
      if ($info.Stamp -gt $cur.Stamp -or ($info.Stamp -eq $cur.Stamp -and $info.Version -gt $cur.Version)) {
        $pick[$k] = @{ info = $info; asset = $a }
      }
    }
  }
  if (-not (Test-Path -LiteralPath $Source)) { New-Item -ItemType Directory -Force -Path $Source | Out-Null }
  Say ("Release " + $rel.tag_name + "：命中 " + $pick.Count + " 个组件，下载到 " + $Source) 'White'
  foreach ($k in ($pick.Keys | Sort-Object)) {
    $a = $pick[$k].asset
    $out = Join-Path $Source $a.name
    if ((Test-Path -LiteralPath $out) -and -not $Force) { Say ("  [跳过] " + $a.name + " 已存在") 'DarkGray'; continue }
    $mb = [math]::Round($a.size / 1MB, 2)
    Say ("  [下载] " + $a.name + "  " + $mb + " MB") 'Gray'
    if (-not $DryRun) {
      Invoke-WebRequest -Uri $a.browser_download_url -OutFile $out -Headers @{ 'User-Agent' = 'qq-agent-dfy-setup' } -TimeoutSec 1800
    }
  }
  Say "完成。接着跑 -Action install（新装）或 -Action update（已有目录）。" 'Green'
}

# ---------------------------------------------------------------- 菜单

function Invoke-Menu {
  if (-not $script:Target) { $script:Target = Get-DefaultTarget }
  if (-not $script:Source) { $script:Source = Get-DefaultSource }
  if (-not (Test-Path -LiteralPath $Target)) {
    Say ("没找到 QQ Agent 安装目录：" + $Target + "（也可能是还没装）") 'Yellow'
    $ans = Read-Host "粘贴已有安装目录，直接回车就用上面这个路径（新装会建在这里）"
    if ($ans -and $ans.Trim()) { $script:Target = $ans.Trim().Trim([char]'"') }
  }
  while ($true) {
    Say ""
    Say "=============================================" 'Cyan'
    Say " QQ Agent dfy · 安装启动器" 'Cyan'
    Say ("  安装目录：" + $Target) 'Gray'
    Say ("  小包目录：" + $Source) 'Gray'
    Say "=============================================" 'Cyan'
    Say "  1  新装（空目录解压全套）"
    Say "  2  更新（比对清单、清理幽灵文件）"
    Say "  3  从 GitHub 拉最新小包"
    Say "  4  启动"
    Say "  5  检查现状"
    Say "  6  完整性自检（扫结构 / 清单 / 插件）"
    Say "  7  以现有安装建档（adopt，只登记不动文件）"
    Say "  8  修复安装标记（marker，按运行实例重写）"
    Say "  0  退出"
    $ans = Read-Host "选择"
    switch ($ans) {
      '1' { $Action = 'install'; Start-Log $Target; Invoke-Install $false }
      '2' { $Action = 'update'; Start-Log $Target; Invoke-Install $true }
      '3' { $Action = 'download'; Invoke-Download }
      '4' { $Action = 'launch'; Invoke-Launch }
      '5' { $Action = 'status'; Invoke-Status }
      '6' { $Action = 'verify'; Invoke-Verify }
      '7' { $Action = 'adopt'; Invoke-Adopt }
      '8' { $Action = 'marker'; Invoke-Marker }
      '0' { return }
      default { Say "没有这个选项" 'Yellow' }
    }
  }
}

# ---------------------------------------------------------------- 入口

if (-not $Target) { $Target = Get-DefaultTarget }
if (-not $Source) { $Source = Get-DefaultSource }

try {
  switch ($Action) {
    'menu'     { Invoke-Menu }
    'install'  { Start-Log $Target; Invoke-Install $false }
    'update'   { Start-Log $Target; Invoke-Install $true }
    'download' { Invoke-Download }
    'launch'   { Invoke-Launch }
    'status'   { Invoke-Status }
    'verify'   { Invoke-Verify }
    'adopt'    { Start-Log $Target; Invoke-Adopt }
    'marker'   { Start-Log $Target; Invoke-Marker }
  }
} catch {
  Say ""
  Say ("出错：" + $_.Exception.Message) 'Red'
  Say ("  位置：" + $_.InvocationInfo.PositionMessage.Trim()) 'DarkRed'
  exit 1
}
