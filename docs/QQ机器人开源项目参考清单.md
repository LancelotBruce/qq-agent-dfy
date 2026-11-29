# QQ 机器人开源项目参考清单

> 整理日期：2026-11-29。本项目是「薄内核 + 全插件」架构的 QQ 机器人桌面端，经 OneBot v11 协议端对接 OpenAI 兼容大模型。本清单收集 GitHub 上 QQ 相关的开源项目，按用途分四类，供对照架构、选型与参考设计。
>
> 说明：下表星数、最近提交活跃度、LICENSE 未逐一拉取仓库核实，以各仓库 README / LICENSE 为准；标注「归档/弃用」的仅作历史参考。

---

## 一、AI 群聊 / 陪聊机器人（与本项目定位最接近）

| 项目 | 仓库 | 语言 / 许可 | 定位与对照点 | 状态 |
|---|---|---|---|---|
| AstrBot | `AstrBotDevs/AstrBot` · https://github.com/AstrBotDevs/AstrBot | Python ≥3.12 · AGPL-3.0 | 一站式 Agentic AI 助手；QQ / TG / 企微 / 飞书 / 钉钉 / Slack 等 18+ 平台；原生接 DeepSeek、OpenAI、Claude，可接 Dify / Coze / 百炼 / DeerFlow；自带轻量 ChatUI、插件与 Agent 执行器。值得对照：多平台适配器抽象、模型提供商配置、上下文与插件组织方式 | 活跃 |
| 暖屿 Warm-Isle | `Anran3366/Warm-Isle`（GitHub 镜像）· https://github.com/Anran3366/Warm-Isle ；Gitee 主仓 `menran/warm_isle` | — · AGPL-3.0 | QQ 陪聊定位：DeepSeek 说话、NapCat 登录、业务层做人设 + 长期记忆 + 主动关心 + 表情包/语音；SQLite 存记忆，imageguard 图片预筛；协议端与业务层解耦（换协议端业务不动）。与人设、长期记忆、群友感这类能力思路最接近 | 活跃（以仓库为准） |
| qq-ai-bot | `happysnaker/qq-ai-bot` · https://github.com/happysnaker/qq-ai-bot | — · 以仓库为准 | 基于 OneBot 11 + ACP 的自托管 QQ↔AI 骨架；会话持久化、进度回传、Docker 部署。可对照：会话落盘与回传流程 | 以仓库为准 |
| chatgpt-mirai-qq-bot | `lss233/chatgpt-mirai-qq-bot` · https://github.com/lss233/chatgpt-mirai-qq-bot | Python · 以仓库为准 | 老牌 AI 聊天 bot：多模型（ChatGPT / 文心 / 星火 / Bing / Bard / ChatGLM / POE）、多账号、人设调教、图片渲染、语音；支持 QQ / TG / Discord / 微信。跑在 Mirai 生态上，NTQQ 时代偏旧，只作设计参考 | 旧生态，慎选 |
| qq-bridge | `Derpyu520/qq-bridge` · https://github.com/Derpyu520/qq-bridge | JS/MJS · 以仓库为准 | OneBot v11 ↔ DeepSeek Harness Web API 的 Node 桥接层；收消息后拼成 agent 会话，把回复发回 QQ。可对照：桥接层如何做会话编排与消息往返 | 以仓库为准 |

## 二、业务层机器人框架（自己写业务逻辑用）

| 项目 | 仓库 | 语言 / 许可 | 定位与对照点 | 状态 |
|---|---|---|---|---|
| NoneBot2 | `nonebot/nonebot2` · https://github.com/nonebot/nonebot2 | Python · 以仓库为准 | 异步跨平台框架，OneBot v11 / QQ 官方适配器；插件生态最大。适合从零写 Python 业务逻辑 | 活跃 |
| Koishi | `koishijs/koishi` · https://github.com/koishijs/koishi | TypeScript · MIT | 自带控制台与插件市场，支持 QQ / TG / Discord；检索记录约 6.4k star。适合 TS 技术栈、看重插件管理与可视化控制台 | 活跃 |
| AliceBot / OlivOS / PigBotFramework / Onebot.Net | OneBot 生态收录：https://onebot.dev/ecosystem | 多语言 | 其余 OneBot SDK 与框架：`AliceBotProject/alicebot`、`OlivOS-Team/OlivOS`、`PigBotFramework/next`、`theGravityLab/Onebot.Net`(C#)；`cczu-osa/aki` 为基于 NoneBot 的多功能 QQ bot 样本 | 以仓库为准 |

## 三、协议端（登录 QQ、对外提供 OneBot 接口）

| 项目 | 仓库 | 语言 | 定位与对照点 | 状态 |
|---|---|---|---|---|
| NapCatQQ | `NapNeko/NapCatQQ` · https://github.com/NapNeko/NapCatQQ | TS/NTQQ | 无头 NTQQ，Core/Adapter 架构，OneBot v11，WebUI；Win / Linux / Mac x64，内存约 50~100MB；Docker 镜像 `mlikiowa/napcat-docker`。当前主流可选协议端 | 活跃 |
| Lagrange | `LagrangeDev/Lagrange.Core` · https://github.com/LagrangeDev/Lagrange.Core ；`LagrangeDev/Lagrange.OneBot` | C# | NTQQ 协议实现。**注意：Lagrange.OneBot V1 已于 2025-10-10 归档到 v1 分支，LagrangeDev 停止积极维护**；后续有 Lagrange.Milky / LagrengeGo / LagrengePython 等分支，选型需先核实活跃度 | V1 归档 |
| OpenShamrock | OneBot 生态收录 · https://onebot.dev/ecosystem | Android Xposed | 手机 QQ 的 Xposed Hook 方案，OneBot 接口。适合有安卓设备挂机的场景 | 以仓库为准 |
| LLOneBot | 以仓库为准（基于 LiteLoaderQQNT） | TS/插件 | 挂在官方客户端上的 LiteLoaderQQNT 插件，兼容 OneBot11 / Satori | 以仓库为准 |
| go-cqhttp | `Mrs4s/go-cqhttp` · https://github.com/Mrs4s/go-cqhttp | Go | 老牌 OneBot 实现；因 QSign 方案可用性原因弃用 | 归档/弃用 |
| oicq / MiraiGo / mirai 系 | `takayama-lily/oicq`、`Mrs4s/MiraiGo`、`mamoe/mirai`、`mamoe/mirai-console`、`iTXTech/mirai-console-loader` | Go / Kotlin(JVM) | 历史协议端与支持库；受 NTQQ 冲击，维护受限，仅作背景 | 归档/受限 |
| Gensokyo | `Hoshinonyaruko/Gensokyo` · https://github.com/Hoshinonyaruko/Gensokyo | Go | 基于 QQ 官方 API、符合 OneBot 标准，轻量跨平台 | 以仓库为准 |

## 四、娱乐 / 功能向插件框架（游戏查询、点歌、群管等，非 AI 陪聊主线）

| 项目 | 仓库 | 语言 | 定位 | 状态 |
|---|---|---|---|---|
| Yunzai-Bot（原版） | `Le-niao/Yunzai-Bot` · https://github.com/Le-niao/Yunzai-Bot | JS/Node | 多功能娱乐 bot，米游社游戏数据查询，第三方插件生态庞大；官网 https://yunzai-bot.com/ | 以仓库为准 |
| Miao-Yunzai（喵版） | `yoimiya-kokomi/Miao-Yunzai` | JS/Node | Yunzai 二改版，插件索引见 https://gitee.com/monoku/Yunzai-Bot-plugins | 以仓库为准 |
| TRSS-Yunzai | `TimeRainStarSky/TRSS-Yunzai` | JS/Node | 多协议端改版，支持 go-cqhttp / ICQQ / QQBot / KOOK / TG / Discord 等适配器 | 以仓库为准 |
| ZeroBot-Plugin / NanoBot | `FloatTech/ZeroBot-Plugin` · https://github.com/FloatTech/ZeroBot-Plugin ；`fumiama/NanoBot` · https://github.com/fumiama/NanoBot | Go | OneBot / 官方频道域 Go 插件框架，插件合集式 | 以仓库为准 |
| PaimengBot | `RicheyJang/PaimengBot` · https://github.com/RicheyJang/PaimengBot | Go | OneBot 插件式聊天机器人，30+ 功能，支持 SQLite / PostgreSQL / MySQL | 以仓库为准 |

---

## 五、对照建议（后续精读优先级）

1. **AstrBot（P1 对照）**：先读官方文档「是什么」与 CLI 部署篇，重点看多平台适配器、模型提供商抽象、Agent 执行器与插件结构；代码体量大，按模块挑读，不全量跟。
2. **暖屿 Warm-Isle（P1 对照）**：重点看人设/记忆抽取、长期记忆存储（SQLite）、主动消息触发、表情与语音链路；与本项目的长期记忆、人设档案类能力直接对照。
3. **NapCatQQ（P2 备选协议端）**：仅在需要评估替换协议端、或排查协议端兼容性时再读；关注 OneBot v11 消息段格式与本项目传输层的适配成本。
4. **NoneBot2 / Koishi（P3 背景）**：仅在考虑重写业务层技术栈时深入；当前 TS/JS 链路下不作优先项。
5. **Yunzai / ZeroBot / PaimengBot（P3 背景）**：娱乐功能插件生态，与 AI 陪聊主线不同路，需要某类具体玩法（点歌、游戏查询、群管）时再按插件索引检索。

## 六、待核 / 未决

1. **星数与最近提交未逐一核实**：本清单来自公开联网检索，未逐个拉取 GitHub 仓库的 star、commit 时间与 issue 活跃度；选型前需进仓库确认是否仍在维护。
2. **许可以仓库 LICENSE 为准**：表中仅标注检索结果确认过的（AstrBot AGPL-3.0、暖屿 AGPL-3.0、Koishi MIT）；其余项目商用/分发限制需读 LICENSE 原文，个人内部自用不受影响。
3. **协议端存在 NTQQ 风控不确定性**：NapCat / Lagrange / OpenShamrock / LLOneBot 均为非官方客户端路线，登录稳定性与封号风险需实测，不能只看 README 承诺。
4. **官方渠道另一条路**：QQ 开放平台官方机器人 API（https://bot.qq.com/wiki/agent-qqbot/）走正规主体认证，与上述协议端路线不同；若后续要做对外公开机器人，需单独评估官方接口限制。
