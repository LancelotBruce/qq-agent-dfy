# dfy-state —— 某机器人状态灯

给某机器人加一层很轻的“此刻状态”：精力、心情、不适、困意。  
它只影响语气、句长和主动性，不影响判断、权限、拒绝、安全与工具选择。

## 边界

- 不模拟内分泌、激素、月经周期、疾病、药物或治疗。
- 不推断用户或某机器人身体，不输出诊断、用药、就医建议。
- 不读用户健康隐私；状态不写进用户画像或长期记忆。
- 状态是某机器人自己的全局状态，不按群 / 私聊分裂。
- 默认不注入提示词；打开后每轮只在最后一条 user 消息末尾追加最多 40 字。
- 状态永远不会被用来决定拒绝、权限、安全或工具调用。

## 状态项

| 项 | 范围 | 默认 | 结算 |
|---|---:|---:|---|
| 精力 energy | 0–100 | 70 | 清醒 -1/小时；睡眠窗口 +6/小时；封顶 100 |
| 心情 mood | -3–+3 | 0 | 每小时向 0 回 0.2 |
| 不适 discomfort | 0–2 | 0 | 每 6 小时降 1 级 |
| 困意 sleepy | 0–100 | 推导 | 本地时间 + 精力推导，不单独存 |
| 困意加成 sleepyBoost | 0–60 | 0 | `/状态 困` +20，每小时 -8 |

睡眠窗口默认 `00:30–07:30`。所有结算惰性触发，不常驻 `setInterval`。

## 主人指令

只有 `ownerQq` 里的 QQ 能用；默认 `1000000000`，多个用英文逗号分隔。

- `/状态` 查看四项
- `/状态 累` 精力 -10
- `/状态 困` 困意 +20
- `/状态 难受` 不适 +1
- `/状态 好了` 不适清零、心情回中

非主人使用会收到“状态灯只给主人看”。

## 工具

- `dfy-state__state_get`：读取状态，任何会话可用。
- `dfy-state__state_set`：主人专用，只在主人私聊可用；参数 `energy / mood / discomfort / reset / note`。群里请用 `/状态` 指令。

## 设置

`plugin.json` 的 `configSchema` 会自动生成设置页：

- `enabled` 总开关
- `inject` 注入提示词（默认关）
- `ownerQq` 主人 QQ
- `energyDecayPerHour`、`sleepStart`、`sleepEnd`、`sleepRecoverPerHour`
- `moodReturnPerHour`、`discomfortDecayHours`
- `maxAdjust` 单次手动调整上限
- `injectMaxChars` 注入字数上限

## 存储

状态存在插件自己的 `ctx.storage` 命名空间，键名 `state`；不写 `data-v05/dfy-state.json`，避免申请外部文件权限。  
结构含 `version / updatedAt / energy / mood / discomfort / sleepyBoost / lastTickAt / history`；`history` 只保留最近 30 条。读坏回默认值并 WARN。

## 安装 / 重载

插件默认启用，状态在后台记账；「注入提示词」默认关闭（`inject:false`）。若要整体关掉插件，在控制台设置页关闭总开关，或调 `POST /api/skills/dfy-state` 传 `{"enabled":false}`。

```powershell
# 单插件热重载
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3210/api/skills/dfy-state/hot-reload'
# 新装插件先全量重扫
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3210/api/skills/reload'
```

## 更新记录

- 0.1.0（2026-11-29）首版：四项状态、惰性结算、JSON 存储、`/状态` 指令、`state_get` / `state_set`；默认不注入，先观察。
