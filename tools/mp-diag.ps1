<#
记忆晋升诊断（memory-plus）—— 命令行调试入口

用法：
  .\mp-diag.ps1                         # 晋升健康度总览
  .\mp-diag.ps1 -A "文本1" -B "文本2"    # 测两条印象算不算"同一件事"
  .\mp-diag.ps1 -Raw                    # 输出原始 JSON（给脚本/工具吃）
  .\mp-diag.ps1 -Only ready             # 只打可晋升清单（ready / hist / chats / pair）

说明：
  这条链路走的是控制台面板的 RPC（/api/panels/memory-plus/call → memory-plus__panel_api），
  不是新开端口。面板重载（POST /api/skills/memory-plus/hot-reload）会换 generation，
  脚本每次都现取，所以随时可跑；页面侧不刷新才会 403（Failed to fetch）。

退出码：0 正常；2 服务没起或面板没注册。
#>
param(
  [string]$A,
  [string]$B,
  [switch]$Raw,
  [ValidateSet('all', 'ready', 'hist', 'chats', 'pair')]
  [string]$Only = 'all',
  [int]$Port = 3210
)

$ErrorActionPreference = 'Stop'
$base = "http://127.0.0.1:$Port"

try {
  $panels = (Invoke-RestMethod -Uri "$base/api/panels" -TimeoutSec 15).panels
} catch {
  Write-Output "连不上 $base —— 确认机器人已启动（服务端口/onebot 都得在线）"
  exit 2
}

$panel = $panels | Where-Object { $_.id -eq 'memory-plus' }
if (-not $panel) {
  Write-Output "面板列表里没有 memory-plus —— 插件没激活，或界面资产指纹不一致（先跑一次 hot-reload）"
  exit 2
}

$callArgs = @{ action = 'diag-promote'; body = @{} }
if ($A -and $B) { $callArgs.body = @{ a = $A; b = $B } }

$payload = @{ tool = 'memory-plus__panel_api'; args = $callArgs; generation = $panel.generation } |
  ConvertTo-Json -Depth 8 -Compress

try {
  $r = Invoke-RestMethod -Uri "$base/api/panels/memory-plus/call" -Method Post `
    -ContentType 'application/json; charset=utf-8' `
    -Body ([System.Text.Encoding]::UTF8.GetBytes($payload)) -TimeoutSec 40
} catch {
  Write-Output "调用失败：$($_.Exception.Message)"
  Write-Output "（面板刚重载过就重跑一次：脚本每次会现取 generation）"
  exit 2
}

$d = $r.result.content | ConvertFrom-Json

if ($Raw) { $d | ConvertTo-Json -Depth 8; exit 0 }

if ($Only -in @('all', 'hist')) {
  Write-Output "配置  短期 $($d.config.shortTtlDays) 天 / 晋升门槛 $($d.config.promoteMinHits) 次跨 $($d.rules.needDays) 天 / 每人长期上限 $($d.config.longPerMember)"
  Write-Output "库存  会话 $($d.totals.chats) 个、短期 $($d.totals.shortTotal) 条（平均已存 $($d.totals.avgAgeDays) 天）、档案 $($d.totals.profiles) 个、长期 $($d.totals.longTotal) 条"
  Write-Output "分布  hits=0:$($d.histogram.'0')  hits=1:$($d.histogram.'1')  hits=2:$($d.histogram.'2')  hits>=3:$($d.histogram.'3+')"
  Write-Output "卡点  次数不够 $($d.blocked.hits) / 跨天不够 $($d.blocked.days) / 类型不自动升 $($d.blocked.kind) / 正文太短 $($d.blocked.tooShort)"
}

if ($Only -in @('all', 'ready')) {
  Write-Output "可晋升 $($d.totals.readyCount) 条（下一次 note_impression 时自动转长期）："
  if (-not $d.ready.Count) { Write-Output '  （暂无）' }
  foreach ($x in $d.ready) {
    Write-Output "  $($x.chatKey) $($x.name)($($x.userId)) [$($x.kind)] hits=$($x.hits) days=$($x.days) 已存$($x.ageDays)天 :: $($x.content)"
  }
}

if ($Only -eq 'chats') {
  foreach ($c in $d.chats) { Write-Output "  $($c.chatKey) 短期=$($c.short)" }
}

if ($d.pair) {
  $p = $d.pair
  Write-Output "相似度判定  同一条=$($p.same)  命中规则=$($p.rule)  公共前缀=$($p.prefix) 字"
  Write-Output "  3-gram 重合 $($p.tri.inter) / 占比 $($p.tri.ratio)（要 $($p.tri.need)）"
  Write-Output "  2-gram Jaccard $($p.bigram.jaccard)（要 $($p.bigram.need)）"
}
