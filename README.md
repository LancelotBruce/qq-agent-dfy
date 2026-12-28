# QQ Agent 0.5 · 内核源码与扩展插件（脱敏副本）

> **非官方二开版本。** 原作者为 **Kondius**（[GitHub](https://github.com/K0nd1us) ｜ [博客](https://www.kondius.cn/) ｜ [原项目 QQ-agent](https://github.com/K0nd1us/QQ-agent)）。授权依据与使用边界见文末「原作者与开源声明」。
>
> **版权归原作者。** 原始代码、架构设计与内置能力的著作权归 **Kondius** 所有，本仓库仅依 MIT 许可做修改与再分发，**不是官方版本、未获原作者授权或背书**。新增/改写的插件与整理工作归本仓库维护者。
>
> **责任自负。** 原作者**未参与**本版本开发、对其内容不知情、亦不承担任何责任；本仓库维护者同样不对功能、稳定性、合规性作任何担保。因使用本代码或发布包导致的账号封禁、限流、数据丢失、人身或财产损失、第三方索赔及一切法律责任，**全部由使用者自行承担**，且不得向原作者追责或提出要求。
>
> **仅供学习研究。** 本仓库与发布包面向**个人学习、技术研究与技术交流**。请勿用于商业运营、代他人批量操控账号、群发骚扰、诈骗或任何违反腾讯服务条款与当地法律法规的用途。此条为使用立场与免责声明，不构成对 MIT 许可文本的额外限制：MIT 仍允许商用与再分发，但商用者须自行评估并承担全部风险。

QQ Agent 是一套「薄内核 + 全插件」架构的 QQ 机器人桌面端：Electron 外壳负责界面与控制台，内核负责会话调度、提示词组装与插件加载，具体能力（记忆、表情、群聊收口与节奏、链接解析等）全部由 `extensions/` 下的插件与技能提供。

本仓库是 **0.5 线（当前 `0.5.6` 稳定版）的源码快照**，只保留可读、可改的代码部分：

- 仓库内包含：内核 `resources/app` 的 `src / ui / bundled / overrides / docs / examples / scripts`，以及 `extensions` 下的全部插件与技能
- 仓库内不包含：Electron 运行时二进制（`QQ Agent.exe`、`*.dll`、`*.pak`）、`node_modules`、OneBot 协议端的程序与配置、任何账号 / 密钥 / 令牌 / 聊天记录 / 记忆库 / 表情库 / 日志。**clone 下来的目录不能直接双击运行**；可运行的整包见 Releases 页 `v0.5.6` 的三个分包（核心运行时 / 核心应用 / 插件合集，说明见下方「运行方式」与「发布包」）
- 文中出现的 `1000000000`、`2000000000` 一类号码均为占位值，不是真实账号

## 运行方式

**整包改成三包分发。** 11-26 那个单文件便携包随旧 Release `v0.5.1-dfy.1` 下线（附件已归档，不再对外）。现行 `v0.5.6` 把整包拆成三个附件：核心运行时（155 MB）、核心应用（2.8 MB）、插件合集（3.4 MB），按「发布包」一节的顺序解压到同一目录即可运行。启动器也能一条命令拉齐再装：

```powershell
pwsh tools/install/setup.ps1 -Action download -Tag v0.5.6 -Source .\release-split
pwsh tools/install/setup.ps1 -Action install  -Source .\release-split -Target D:\QQAgent
```

`download` 会按包名里的日期与版本，每个组件各挑最新的一份（三个包各下一次），装完再跑 `-Action verify` 自检。

本仓库本身仍然只有源码：`resources/app` 与 `extensions` 的 JS/JSON/HTML，不含 Electron 运行时与 `node_modules`，**所以 clone 下来不能直接双击运行**。

要拿到可运行的客户端，有两种方式：

1. **直接下发布包**：从 Releases 下 `v0.5.6` 依次解压核心运行时、核心应用、插件合集到同一短路径，双击 `启动.cmd`；或者直接用上面那条 `download` + `install` 命令
2. **自行组装**：Electron 运行时 + 本仓库的 `resources/app`，在 `resources/app` 下补 `npm install --omit=dev` 生成 `node_modules`；或者拿已有的同版本安装目录，把本仓库的 `resources/app` 与 `extensions/` 覆盖进去，这是最快的替代法

下面的步骤适用于**已经拿到整包**之后（无论是别人传给你的，还是你自行组装的同结构目录）：

1. 解压到短路径，例如 `<安装目录>`（不要放 `C:\Program Files`，那里没有写权限，数据写不进去）
2. 双击 `启动.cmd`，或直接双击 `QQ Agent.exe`
3. 控制台出现 `控制台：http://127.0.0.1:3210/` 后，浏览器打开该地址即可
4. 连 QQ 需自备 OneBot v11 协议端（NapCat / LLOneBot 一类，需先装官方 QQ NT）。协议端不在仓库与发布包内：那属于第三方注入工具，不在本项目授权范围内，也不适合随包分发。协议端没起来时面板照样能开、插件照样能加载，只是发不出消息

整包里剥掉了 `data-v05` 个人数据、`config`（含 token 与账号）、`logs` 与全部 `*.bak`，首次启动会在包内新建空的数据目录。首次开机要填的必填项见下方「首次配置必填项」。

想改插件就用这份源码：`extensions/plugins/<id>/index.js` 改完在面板里重启该插件即可；改内核则改 `resources/app/src`，用发布的 `resources/app` 整目录替换。

## 目录结构

文件总数看着多，是因为内核源码本身就有 517 个文件，不是散落的杂物。仓库只有四块：

| 目录 | 文件数 | 是什么 | 什么时候动 |
|---|---|---|---|
| `resources/app/` | 517 | 内核源码：源自上游 0.5，已按本机长期使用演进并脱敏（对应安装根的 `resources\app`） | 只有改内核才动 |
| `extensions/` | 134 | 16 个插件 + 3 个技能（实际启用位置） | 日常改插件就在这里 |
| `tools/` | 7 | `pack-split.ps1` 打包（含 `__manifest__.json` 清单）、`apply-package.ps1` 单包安全安装、`install/` 整套安装启动器、`mp-diag.ps1` 记忆晋升诊断、`gen-docs.ps1` 重生成两份目录文档 | 改打包或安装规则才动 |
| `docs/` | 3 | 自动生成的目录树与可视化页，外加一份同类开源项目参考清单 | 每次提交后重生成，不用手改 |

根目录只放 `README.md`、`LICENSE`、`NOTICE`、`.gitignore`、`setup.cmd` 五份文件，不放别的东西；插件自带的 `README.md` / `CHANGELOG.md` 留在各自插件目录里，跟插件一起走。内核内部结构：

```
resources/app/
├─ src/        主进程、控制台路由、提示词、技能加载
├─ ui/         控制台前端（面板、外壳、组件）
├─ bundled/    内置能力（OneBot 传输层、兼容层、市场等）
├─ overrides/  组合层覆盖补丁（persona-detail 管理面板）
├─ docs/ examples/ scripts/
└─ package.json
```

逐文件清单见 [`docs/目录结构.md`](docs/目录结构.md)，可折叠可搜索的浏览器版见 [`docs/仓库目录可视化.html`](docs/仓库目录可视化.html)（下载后用浏览器打开，离线可用）。

## 插件

| 插件 | 版本 | 作用 |
|---|---|---|
| affinity | 1.7.5 | 记录群友对机器人的好感度与群友之间的关系网：按回复里的隐藏情绪标记涨跌、常发言缓慢加分，等级越高越不容易掉分；主人可口头调分或按打赏记账，面板能看名单、手改、导出 Excel。对外提供只读能力 `affinity.read(chatKey, uids)`，供别的插件按人取用（不写库、不落盘、查不到返回 `known:false`） |
| ai-flavor | 1.0.4 | 治 AI 八股腔：13 类禁句清单（承诺腔 / 自证腔 / 算账腔 / 称重腔 / 托词腔…），每轮只展示最常用的四类、随机抽样后挂在本轮 user 末尾；草稿里出现的八股句只换独立成句的短语（按位切片，句中夹带只告警不改） |
| bili-video | 1.0.14 | 识别 B 站链接与分享卡片（含 b23.tv / bili2233.cn 短链），下载视频发群并附标题 / UP 主 / 时长 + 一行视频简介：简介走 `cleanDesc`（约 80 字）清掉推广链接、`#话题#`、`@某人` 与「求三连」式短句，番剧取 `ep.desc` / 季 `evaluate` 兜底；发视频与降级只发链接两条路都带简介，机器人自己发的这段会进聊天上下文、后续接话有据。1.0.8 起补时长闸（`maxDurationSec` 默认 900 秒，超过不下载、只发文案 + 原链接），代码兜底的体积默认值对齐 manifest 的 40 MB。**1.0.10** 认 bili2233.cn 短链（QQ 小程序卡片 `meta.detail_1.qqdocurl`，配套内核两处域名闸门同步放行）；**1.0.11** 修断流重试后文件被写成零洞残片——两处写入改显式 position、收尾按逻辑长度 `ftruncate`，发送前校验文件头（ftyp / moov / mdat），坏文件绝不发进群，按「下载不完整」降级只发链接。不走模型；**1.0.12–1.0.14** 转发文案补 B 站热评（抓 20 条按赞降序取前 3、带图评论标 `·带图`、纯图仍过滤）；白名单外的人贴链接不再装没看见——不下载不上传，只回标题 / UP 主 / 时长 / 简介 / 热评 3 条 / 链接，同人同群 60 秒、同视频同群 10 分钟两道防刷屏闸 |
| cache-stability | 1.0.1 | 把易变内容（记忆、表情）移到历史之后，提高输入前缀复用率 |
| chatter-guard | 1.2.2 | 连续发表情或灌水时主动收口。影子统计按来源分三桶（规则放行 / 纯图 / 其他水词），active 门槛只看 `passSkipRate`——旧口径把「规则已判水」也算进分母，skipRate 结构性偏高、门槛在数学上不可达。纯图消息改用零成本启发式打分（图张数、是否 @、是否在近期对话流、图文混发；基准 0.40，@ +0.30、对话流 +0.12、2–3 张 +0.05、≥4 张 −0.25），`media` 桶不再恒定 100% 免回：单图无上下文 0.40 免回、被 @ 0.70 该回、4 张连发 0.15 免回。仍然不调任何视觉接口。**1.2.2** 免回判官新增 `active` 模式（严格安全闸门：群聊 + 非 @ + 非媒体 + 命中噪声词 + 无讨论信号 + 分数 <0.1 才拦，默认仍为保守的 `shadow`）；`shadowObserve` 改为返回打分明细供 active 判断，快照新增 `mode` / `activeSkips`；新增**双 Bot 连击刹车**：同一台机器人连发到第 5 条（`botBurstMax` 默认 4）进 5 分钟冷却（`botCooldownMin` 5），真人一插话立即清零，统计 `botBrakeBlocked` / `lastReason`，默认开、对端号默认占位 `1000000000` |
| conversation-memory | 1.1.2 | 把聊天压缩成日块索引，按需检索长期记忆，平时不进提示词。检索打分补文档频次权重（`log(1 + N/(1+df))`，df 取倒排链长度）：压掉「什么 / 可以 / 就是」这类几乎每块都出现的高频词，不再把无关日块顶上排名；只改相对次序，不引入绝对阈值 |
| dfy-chronicle | 1.0.10 | 调试编年史：把 2026-10-27 → 12-04 这 39 天做成结构化档案（16 段主线、90 条要点、10 起事故、8 组数字、7 条口径、6 个未决项），聊天发「/编年史」查总览、按关键词查条目、看详情或发长图；仓库侧按公开口径脱敏（正文无具体 QQ 号与群号），纯本地只读，不改人设、不动记忆 |
| dfy-state | 0.5.0 | 状态灯：精力 / 心情 / 不适 / 困意四项，惰性结算、重启保留；`/状态 累/困/难受/好了` 手动调，工具 `state_get` / `state_set`。第五版起心情多一路来源——**本轮开口的人是谁**：只取触发批里的发送者，走 affinity 的只读能力拿好感度档位（只认档位不认分数），不直读别人的数据文件；默认仍只记账，注入提示词要在设置页打开。**12-21** 给模型看的地方改走档位版：`state_get` 与群聊 `/状态` 只报档位词（精神足 / 精力偏低 / 有点困…），不再把精力数值、回血上限、熟人等级喂进上下文；私聊 `/状态` 与控制台面板仍用数值版对账 |
| fish-find-chicken | 1.5.0 | 群友引用一张图后发「/鱼鱼找鸡」，五引擎协作反查图的出处与可能对应的账号（Lens 认人为主，Yandex / SauceNAO / TraceMoe / 百度兜底），大图先压到长边 1600 再查；查不到账号时给「最接近的图源 + 相似度 + 作者」，不拿近似结果凑结论，Lens 没跑成时严格降级。不走模型、不花 token，并把自己挂进控制台的「插件工作进度」面板。1.4.8 私聊回执分会话类型（说「发你」而不是「发群里」）、私聊也补一句 30 秒慢速提醒；`plugin.json` 描述补准五引擎与大图预处理。**1.5.0** 各引擎体积上限表 `ENGINE_SIZE_LIMITS` + 压图循环降档（长边 1600 起每次 −200 到 480 地板）+ 引擎回 413 / too large 时降级压到 1.5MB 再试一次 + 超上限直接跳过该引擎并写明原因；**Yandex 改 HTTP 直传**（`yandex.ru` 上传接口 + 结果页直抓，约 5 秒、不开浏览器、不要公网图床） |
| group-pacing | 1.0.2 | 群聊动态节奏：按最近 60 秒的发言人数与密度自动缩短等待（3 人 12 秒、4 人 8 秒、5 人以上 5 秒），忙时档位保持 120 秒后按 30 秒一档回落，避免把四五个人同时说的话压进同一批 |
| memory-plus | 2.17.13 | 长期 / 短期两层记忆，接管控制台「记忆」页，含整理、检索、回档、省 token 护栏；对象污染护栏覆盖五条写入路径（别人的名字开头、群事件流水式记录不写进该号档案）。2.15.0 起整理过程写进「插件工作进度」面板（阶段文字实时落盘、留 12 条历史，写盘失败不影响整理），并修掉 `store.recent` 传对象当条数的老错——那会把整个会话史当成窗口。**12-10 加双 Bot 隔离**：`botUins`（仓库内为占位 `1000000000`）的发言一律不入档——扫描存档不进候选、不能当某个成员的原话出处、深扫与提取全部过滤、`【记忆】` 段也不注入它的画像，双 Bot 互怼再热闹都写不进任何档案；同批给机器人自己的旧发言加自称归一（只改本轮内存里的文本，磁盘存档不动）。**2.16.x** 提示词记忆段按用途重排成三块（【关于对方】【你们之间】【最近发生】）；「上次整理」三路取大并修掉进度卡停在「整理中 100%」。**2.17.0** 新增 self-promise 自诺账本（零 token 从 `send_message` 真正发出的文本里确定性捕获「N 分钟后 / 今晚 / 明早」类承诺，按人存 `selfPromises`、注入〔我答应过·别忘〕，新工具 `promise_memory` 可核销 / 丢弃 / 列出，工具数 12→13）与 supersede 取代回调钩子（`onSupersede`，内置日志与事件账本两个钩子）；**2.17.1–2.17.13** judgeMember 截断自愈（单次上限 2200 + `temperature:0` 复核）、画像写前去同义与每人条数上限、按小时+新消息门槛自动整理回归、机器人自己的号也进整理并 6h 自动刷新、身份键守卫只认真人 QQ 号、修自号刷新节流失效与三处重复消耗 |
| music-link-voice | 2.7.4 | 两条路径：① 群里出现酷狗 / QQ音乐 / 网易云 / 酷我的歌曲链接，钩子直接转成 QQ 语音条（不花 token）；② 是否在点歌交给模型判断，模型调 `music_voice`，插件负责认歌 → 认版本 → 没版权直说 → 取音频，语音条前先报歌名 / 歌手 / 哪个版本。同曲按次数递进（第 2 次带印象、第 3 次不耐烦、到阈值拒发），有冷却与「认歌用哪个模型」的设置，付费歌需自备会员整条 Cookie（含 `psrf_qqrefresh_token`）。提示词里工具名一律写全名 `music-link-voice__music_voice`——写成短名会被宿主当成「没这个工具」直接拒掉，被拒时按 `tool_search` 给的完整名重调一次，任何情况下不许改成用文字答应「这就放」。**2.7.4** 撞付费墙时被动自动续期一次（10 分钟冷却、默认开可关，没有令牌就一个请求都不发），续期值存插件 storage 并记面板 Cookie 指纹，换新 Cookie 旧缓存立刻作废；日志只打字段名与长度、不出票据明文 |
| sticker-steal | 5.5.10 | 自动收集群友表情到本地库并按需配图；启用后接管「发表情」这件事 |
| topic-ledger | 1.3.8 | 群聊话题台账：按话题归档、回溯与补录，减少重复讨论；台账页支持「精修收尾 / 强制收尾」、页头「全部精修 / 全部收尾」，右上角「编辑」可勾选两条相邻链「合并所选」；对应工具 `force_close` / `merge_chains` |
| viper-mode | 1.2.6 | 毒蛇模式：群里 @ 它说「开启毒蛇模式」，语气才切成尖酸刻薄、阴阳怪气——只拆话里的漏洞，不骂人。未激活时一句语料都不进提示词；开关在入站由钩子判定并落盘，不靠模型自觉；语料 152 句 / 14 类，其中一半以上是不依赖证据链的判决、降格与反问。1.2.0 修自定义口令带逗号整句失配（改按换行 / 分号切）、自定义词命中即认、不必 @；1.2.1 把自我审查清单压成一句「不带脏字、不骂家人外貌疾病」，红线改由发送前整句拦截兜底，补三条压人设的规则，默认抽样 4 → 6 句；**1.2.2** 关闭模式不再闷着——声明 `permissions: ["qq.send"]`，关成功当刻起 3 秒内若模型没接走就自己从 `ACK_LINES` 抽一句发出去（模型接了就不撞车）；本轮触发的全是已收火的人时整轮改注入「本轮收火」反向指令而不是跳过注入；红线命中改为整条替换成中性收尾句，不再按句删、留半截句与悬空序号。**1.2.3** 控制台进度页新增「调试注入词」预览（四类词分页签、可重抽可复制，预览抽样不写 `recent`）；**1.2.5** 口令改成**只认固定口令**：归一化后整句必须等于某个口令，猜昵称前缀与后缀模糊匹配全部撤掉——群里不 @ 只喊不算数，要关就 @它 说整句或私聊发整句；1.2.6 开关口令不再叫醒模型（`return {skip:true}`，0 token）并从本轮模型消息里抹掉，伪 `[at]`/`[/at]` 标记补漏，红线兜底改成改写 `send_message` 工具参数（实机首次真正生效） |
| xhh-post | 1.3.3 | 群里贴小黑盒帖子链接时自动读正文与评论、压成一段发群。先判体裁：资讯 / 攻略 / 评测 / 观点压摘要，玩梗帖原文照录，纯图 / 视频帖让视觉模型写画面描述。**1.2.0** 评论从「模型一句话概括」改成逐楼归类 + 程序计数：喂模型的楼层数（`feedLimit`，默认 20）与展示楼层数解耦，模型只输出 `{i, tag, gist}` 由程序聚合，声量（N 楼）由代码数；标签细分 9 类，排序按楼数、同楼数按最高赞降序。**1.3.0** 识图改成「文本模型按需唤醒」：同一次调用多出 `needVision` 字段，只有「正文极短或只有『如图』 + 评论区在讨论图里的具体数据 / 榜单 / 公告」才为真，有正文时先走文本模型、仅当 `needVision` 为真且有图才调视觉模型，结果以「【图内要点】」拼在总结后；视觉提示词只抄图里文字（≤150 字），表情包 / 立绘 / 晒图只回 `NONE` 并静默降级；识图张数改由 `maxImages` 控制（默认 3、硬顶 5）。**1.3.2 / 1.3.1** 评论分类 9 类扩到 14 类（补纠错 / 共鸣 / 求资源 / 对线 / 催更），归类上限 5→6，有几类标几类不许硬凑；**1.3.3** 14 类判据压成「标签=一句判据」连写，system 提示词 2201 → 1407 字，每次省回约 500 prompt token |

### 插件的来源与二次开发

表里没有一个是「原版原样」的插件，全部经过二次开发，别拿它和市场版对照着用：

- **起步来源**：多数插件最早是从原作者 Kondius 的「插件市场」下载的版本，作为起点；另一部分（`bili-video`、`xhh-post`、`dfy-chronicle` 等）直接在本地从零写的。粗略分辨法：看 `plugin.json` 的 `author`，写「本机定制 / 本地自建 / 为 QQ Agent 定制」的基本是自建或大改。
- **版本已经跑偏**：这些插件是长期在本机群聊里按真实反馈迭代出来的，版本号和功能都远超市场版（如 `memory-plus` 2.17.13、`music-link-voice` 2.7.4、`sticker-steal` 5.5.10、`topic-ledger` 1.3.8）。不少插件的原始行为被整段替换，配置项、数据结构、提示词注入方式都与市场版不同，**不保证兼容**，旧插件目录请整目录替换而不是挑文件覆盖。
- **融合了别处的思路**：分层记忆 + 按需检索、话题台账与收尾、好感度与关系网、抑制 AI 腔、前缀缓存稳定化等做法，参考了若干开源项目与同类机器人的实现，再按本机场景重写；思路可以借鉴，代码以本仓库为准。
- **欢迎反馈**：觉得某处有更省 token / 更稳的实现思路，或有功能建议、兼容问题，欢迎开 Issue（附插件版本号 + 相关日志片段最有效）。若有更好的方案，会直接改进来。

## 技能

| 技能 | 版本 | 作用 |
|---|---|---|
| deepseek-balance | 1.10.6 | 查 API 账户余额与当日用量：有公开余额接口的直接查（DeepSeek / 硅基流动 / OpenRouter / Kimi），没接口的平台按本地账本记，未登记的平台自动探一次；数据目录按安装标记 `runtimeDataDirectory` 解析、支持多主人号、同平台 10 分钟缓存。**1.10.6** 新增「平均 / 日均 / 趋势」分流（只读本地账本 `usage-days`，按有量的天数算，作为独立消息发群，不碰平台接口） |
| memory-recall | 1.1.5 | 按关键词与日期检索长期记忆块，支持「前天下午」这类相对时间 |
| persona-detail | 1.2.4 | 人设细节档案按需调取，新环境可用 `bootstrap_persona_detail` 从角色卡自举拆分 |

## 本地运行

本仓库不含运行时，需要一份已安装好的 QQ Agent 0.5 线宿主（0.5.5 或 0.5.6）（Electron 壳 + 协议端）：

1. 插件：把 `extensions/plugins/*`、`extensions/skills/*` 放进安装根的 `extensions/` 对应目录，重启宿主或在控制台「技能」页点重载。
2. 内核：把 `resources/app` 覆盖到安装根的 `resources\app`（覆盖前先备份），再执行 `npm install --omit=dev` 补齐依赖。
3. 宿主要求 Node.js ≥ 20（`resources/app/package.json` 的 `engines`）。
4. 协议端（OneBot）由宿主按自身设置拉起，不在本仓库内。

## 安装 / 更新（setup 启动器）

zip 覆盖解压有个通病：**只会多出文件，不会删掉新版里已经没有的旧文件**。老版本是 ABCDE、新版只剩 ABDE 时，C 会一直留在插件目录里；按目录扫代码的插件会把 C 当成现行代码再加载一遍，下架插件的目录更是永远删不掉。`tools/install/` 里的安装器就是为这件事写的：更新时优先读包根的 `__manifest__.json`（`deleted` 是打包时就比较过上一发布 tag 的结论，`removedPlugins` 是整插件下架名单），包里没清单（老包、手工打的包）才退回比对 `<安装目录>\.dfy-setup\state.json` 记的旧文件；两种来源算出来的文件都先进 `.dfy-setup\trash\<时间>\`（附 `orphans.txt`），再解压。

用法（安装器要 PowerShell 5.1+，两个都试过）：

1. 把 Release 里的小包（`core-runtime` / `core-app` / `extensions` / `QQAgent-dfy-plugin-*.zip`）放进 `tools\install\packages\`；也可以放任意目录，用 `-Source` 指定。
2. 双击仓库根目录的 `setup.cmd`（等价于 `tools\install\setup.cmd`），进菜单。
3. 菜单八项：新装、更新（比对清单+清幽灵文件）、从 GitHub 拉最新小包、启动、检查现状、完整性自检、以现有安装建档、修复安装标记。

命令行等价写法：

```powershell
pwsh tools/install/setup.ps1 -Action status                  # 看装了什么、extensions 下有多少清单外文件
pwsh tools/install/setup.ps1 -Action verify                  # 完整性自检：结构 / 清单 / 插件 / 版本
pwsh tools/install/setup.ps1 -Action verify -DeepHash        # 再逐个比对 SHA256（慢一点，能查内容被改）
pwsh tools/install/setup.ps1 -Action adopt                   # 手工解压的老目录：按磁盘现状建档（只登记，不动文件）
pwsh tools/install/setup.ps1 -Action marker                  # 按运行实例重写安装标记（数据目录/扩展目录/版本）
pwsh tools/install/setup.ps1 -Action marker -Offline         # 实例没启动也能补：按目标目录直接生成标记
pwsh tools/install/setup.ps1 -Action update -DryRun           # 先预览：装什么、删什么、哪些被防降级跳过
pwsh tools/install/setup.ps1 -Action update                   # 按清单更新，幽灵文件进 trash
pwsh tools/install/setup.ps1 -Action download -Tag v0.5.6  # 直接从 Release 拉，不必手动下
pwsh tools/install/setup.ps1 -Action launch                   # 启动并等控制台起来
```

`-Action verify` 查什么：

1. **安装根结构**：可执行文件、`resources\app\package.json`、`src\kernel`、`bundled`、`extensions\plugins`、`node_modules`；并拿 `package.json` 的 `dependencies` 逐个核对是否真装上了；运行数据目录只确认在不在。
2. **清单文件**：`.dfy-setup\state.json` 里记的文件逐个查在不在、大小对不对（`adopt` 建的基线带文件名+大小，能查出被删和被改）。没有清单的老目录会提示先 `adopt`。
3. **数据目录口径**：`.qq-agent-install.json` 必须存在且能解析；`dataDirectory`、`extensionDirectory` 为空都算故障，不再静默回退。外部数据目录记在 `runtimeDataDirectory`（由 `-Action marker` 按运行实例写入），verify 优先认它；`dataDirectory` 保持 core 能接受的安装目录内相对路径，避免下次启动被 `src/install/state.js` 拒绝。
4. **小包版本 vs 已装版本**：给了 `-Source` 就逐个比，**包比已装旧会直接告警**；合集包会拆开看里面的 16 个插件，同样能揪出“合集包夹带旧版”。
5. **包内声明**：打开小包的 `__manifest__.json`，比对路径有没有、大小对不对；除了已知二进制后缀，其余文件一律按文本处理，先统一换行再比哈希，避免 CRLF/LF 误报（`.py`/`.txt`/`.yml` 不再被当成二进制直接报“大小不符”）；加 `-StrictBytes` 恢复字节级严格比较，加 `-DeepHash` 再比原始 SHA256。这一项只在**显式给了 `-Source`** 时才做——不给源就不会拿本机历史小包目录去比，避免版本不同源时刷出一片假警报。小包目录里若有 `SHA256SUMS.txt`（`pack-split.ps1` 会一并产出），再逐个核对包本身是否下全。
6. **插件本身**：`plugin.json` 能否解析、`id` 是否与目录名一致、有没有 `index.js`、`panels[].entry` 指向的页面在不在（页面在 `ui\` 下的也认）；技能目录查 `skill.json`/`plugin.json` 与入口文件。

结论一行给判断：`完整` / `可用，有 N 处提示` / `发现 N 个问题`，有问题时给出对应的修复命令；`-FailOnIssue` 时发现问题以退出码 2 结束，方便写进计划任务或 CI。

`-Action marker` 不是手改 JSON：它从 `http://127.0.0.1:3210/api/status` 读运行实例的 `dataDir` 和版本，保留原 `installedAt`/`sourceVersion`，把外部数据目录写进 `runtimeDataDirectory`，同时把 `dataDirectory` 保持为 core 可接受的相对路径。实例没启动且没有 `QQ_AGENT_DATA_DIR` 时会直接报错，不会猜一个目录写进去。装完还没启动时用 `-Action marker -Offline`：只按目标目录写内核能接受的最小标记（`dataDirectory` 相对路径、`runtimeDataDirectory` 留空），首次启动或之后跑一次普通 `marker` 会回填真实数据目录。

`install` 和 `launch` 都会在收尾时自己检查标记，缺了就按目标目录补一份——这一步以前漏着，装完 15 个扩展全部静默不加载、`/api/status` 只剩内置插件，且不报错。另外 `install` 结束时会看 `protocols\`：三个安装包都不含 OneBot 协议端，目录为空会明说“需另备”，不再装完静默启动。

几条规则写在脚本里，不用记：

- **配置文件不覆盖、不删除**：`config.json`、`*.local.json`、`*.bak*`、`*.log`、`*.previous` 命中的一律跳过（已存在就不动），插件自带的 `data/` 同理；安装根上的运行数据目录（按 `.qq-agent-install.json` 的 `runtimeDataDirectory` / `dataDirectory` 解析）、`logs/`、`protocols/`、`_patch-kit/`、`_probe/`、`_backup-*` 整块不碰。
- **幽灵文件只搬不删**：移入 `.dfy-setup\trash\<时间>\`，原路径完整保留，回滚就是搬回去；清单写在同目录 `orphans.txt`。
- **只装目录里有的组件**：小包目录没有的组件保持原样；要下架某个插件，得显式加 `-PrunePlugins`，才会把整个插件目录（含它自己的 `config.json`）移进 trash。
- **防降级、防重复**：同一个组件，小包版本比已装版本旧就跳过（否则发布包落后于本机迭代时会把插件打回旧版）；版本一样也跳过，不做无意义重写。合集包会拆开看内嵌插件版本，只要夹带一个旧版就整包跳过。确认要覆盖才加 `-Force`。
- **首次建档**：手工解压出来的老安装目录没有清单，用 `-Action adopt` 按磁盘现状建档（版本读各自的 `plugin.json`，文件记“路径+大小”，只写 `.dfy-setup\state.json`，不动任何安装文件）；之后 `verify` 才能查文件少没少、被改没改。`-Action install` 只往空目录装，非空且无清单时要求 `-Force`。
- **同组件多包取最新**：同一个组件在目录里有多个日期/版本时，按打包日期再按版本号取最新那个。
- 从 Release 下载走公开 API，无需 token；碰到限流把 PAT 放进环境变量 `GITHUB_TOKEN` 即可。
- 只想装**单个**插件小包、不想用整套启动器时，用 `tools/apply-package.ps1`（默认演练、`-Apply` 才动手，规则在 `tools/apply-package.keep.json`），和启动器是两条入口、一套保留规则。

## 首次配置必填项

| 项目 | 位置 | 说明 |
|---|---|---|
| 机器人 QQ | 协议端登录 | 登录后自动识别 |
| 主人 / 管理员 QQ | 插件设置 `ownerQq` / `adminIds` / `allowSenders` / `ownerQQ` | 仓库内为占位号，必须改成自己的号，否则管理类权限不生效 |
| 模型接口 | 核心设置 `api.baseUrl` / `api.apiKey` / `api.model` | 任何 OpenAI 兼容服务均可 |
| 记忆目录 | `memory-plus` 的 `storeDir` | 默认 `<安装目录>\data\记忆`，按实际环境改 |
| 人设存档目录 | `persona-detail` 的 `storeDir` | `store.json` 首次由插件自动创建 |

## 安全与合规

- 仓库内不含任何真实凭据；如果你在自己的分支里填了 Key，请改用环境变量或本地配置文件，并确保它们被 `.gitignore` 排除。
- 自动化操作 QQ 账号存在被风控、限制登录甚至封号的风险，也可能违反平台服务条款。本项目仅供学习与研究，使用后果由使用者自行承担。
- 请勿用本项目批量加群、群发、采集他人信息或从事任何违法用途。
- 插件会读取群聊内容并落盘到本地（记忆、画像、话题台账），部署前请确认群内成员知情并遵守当地隐私法规。

## 原作者与开源声明

### 原作者与上游

| 项目 | 链接 |
|---|---|
| 原作者 | **Kondius** |
| 作者 GitHub 主页 | <https://github.com/K0nd1us> |
| 作者博客（开发后记 / 结语 / 使用说明） | <https://www.kondius.cn/> |
| 原项目仓库（QQ Agent，作者已停更；仓库当前不可公开访问） | <https://github.com/K0nd1us/QQ-agent> |

原项目 `package.json` 标注 `license: MIT`、`author: QQ Agent contributors`，作者本人署名 **Kondius**。本仓库是它 **0.5 版本**的二开快照（当前 `0.5.6`），不是官方仓库，也未获原作者背书。

### 开源声明

1. **来源与身份**：本仓库是基于 Kondius 开发的 QQ Agent 5.x（上游 0.5 线）修改而来的**非官方衍生版本**（modified version）。一切原始设计、内核代码与内置扩展的著作权归原作者；本仓库只对「新增/改写的插件与技能 + 脱敏整理」主张权利。
2. **许可**：上游与本仓库均采用 **MIT License**（全文见 `LICENSE`）。依 MIT 要求，本仓库保留原作者版权声明与许可全文，并在 `LICENSE` 中明确标注为修改版本、注明修改者。
3. **修改范围**：内核 `resources/app` 源自上游 0.5 代码，但已按本机长期使用持续演进（内核与界面都不再与上游一致），并做了脱敏——账号 / 群号 / 本机路径替换为占位值、移除运行期数据；`extensions/` 下的 16 个插件与 3 个技能是在本机长期迭代后的改写版，逐版变更见各插件目录的 `CHANGELOG.md`（部分插件另有 `plugin.json` 内的说明）。
4. **不含内容**：Git 树内不分发 Electron 运行时（`QQ Agent.exe`、`*.dll`、`*.pak`）、`node_modules`、OneBot 协议端（SnowLuma）程序或其配置、任何账号/密钥/令牌/聊天记录/记忆库/表情库/日志。便携包（Releases 附件）内会带 Electron 运行时（Electron 与 Node 的开源许可见 `LICENSE.electron.txt`、`LICENSES.chromium.html`），但**仍不含协议端与任何个人数据**。
5. **二次分发**：可以自由使用、修改、再分发，但**必须**保留 `LICENSE` 全文、本声明与原作者署名；介绍时请写成「基于 Kondius 的 QQ Agent」，不得标注为官方版本，也不得移除或改写版权行。
6. **与第三方的关系**：本项目与腾讯 / QQ、哔哩哔哩、小黑盒、DeepSeek 等公司均无关联，相关名称仅用于说明兼容对象；SnowLuma 等第三方组件有各自的 EULA / PRIVACY，须另行遵守。
7. **免责与撤回**：自动化操作 QQ 账号存在风控、限流、封号与违反平台条款的风险，使用后果自负，本项目仅供学习与研究。**若原作者对公开本仓库提出异议，维护者将立即转为私有或下架，不以任何理由对抗原作者意愿。**
8. **版权归属（再次明确）**：`resources/app` 内核、内置能力（`bundled`）与原始插件设计思路的著作权归 **Kondius** 所有；`extensions/` 下新增与改写的部分归本仓库维护者。本仓库不主张任何超出 MIT 许可范围的权利，也不代表原作者对外发表任何意见。
9. **责任划分**：原作者与本版本**无关**——他不是本仓库的发布者、维护者或审查者，未参与代码修改，也未授权、认可或背书本版本。任何人因使用本仓库代码或发布包产生的问题（封号、数据丢失、账号被盗、第三方主张权利、监管问询等），**应当且只能由使用者本人承担**：不得向原作者主张赔偿、技术支持或连带责任，亦不得以本仓库名义要求原作者配合。维护者仅提供代码，不提供担保与服务承诺（AS IS，无明示或默示担保）。
10. **使用范围**：仅供个人学习、技术研究与技术交流。**明令反对**将其用于商业运营、代他人批量操控账号、群发骚扰/诈骗、爬取或倒卖他人数据等用途；此类使用与本项目无关，后果与责任由使用者独自承担。MIT 许可本身允许商用与再分发，本条的“仅供学习”是发布者的立场与免责声明，不是对 MIT 的附加限制条款。


## 发布包（核心 / 插件分包）

便携包拆成四类附件：核心运行时包、核心应用包、插件合集包、每个插件的单独小包。插件迭代只重传插件包；内核与界面改动只重传几 MB 的应用包，一百多 MB 的运行时包基本不用动：

| 附件 | 大小（约） | 装什么 | 什么时候需要更新 |
|---|---|---|---|
| `QQAgent-dfy-0.5.6-core-runtime-YYYYMMDD.zip` | 155 MB | `QQ Agent.exe` + Electron 运行时（`*.dll`、`*.pak`、`locales`、`icudtl.dat` 等），不含 `resources/app` | 只有换 Electron / 换程序本体时才重打 |
| `QQAgent-dfy-0.5.6-core-app-YYYYMMDD.zip` | 2.5~6 MB | `resources/app`（内核源码 `src`/`ui`/`bundled`/`overrides` 与 `node_modules`），不含 `extensions/` | 每次改内核、界面就重打这一个 |
| `QQAgent-dfy-0.5.6-extensions-YYYYMMDD.zip` | 3.4 MB | `extensions/plugins`（16 个插件）+ `extensions/skills`（3 个技能） | 每次改插件就重打这一个 |

安装顺序：先把运行时包解压到一个目录，再把应用包解压到**同一目录**（覆盖 `resources/app`），最后把插件包解压到**同一目录**（包内已保留 `extensions/` 层级）。三者都不含协议端、账号、聊天记录与任何个人数据。

### 覆盖安装与旧文件清理

直接解压覆盖只会“只增不删”：旧版插件里的 `c.js`、`*.bak`、已经下架的整个插件目录，都会一直留在 `extensions/plugins/` 里。多数文件没人 import 只是脏；但扫目录自动注册的插件会把 `lib/*.js` 全量加载，残留文件可能被当成现行代码跑，出现同一功能两份实现、加载旧逻辑或面板多一个失效页。

插件包和单插件包现在都在包根带一份 `__manifest__.json`：当前版本全部文件（含大小与 SHA256）、本版相对上一发布 tag 删掉的文件、整插件下架列表。安装时不要直接解压覆盖，走：

```powershell
# 默认 dry-run：只打印将复制、将隔离、将保留的文件，不改任何东西
pwsh tools/apply-package.ps1 -Package .\release-split\QQAgent-dfy-0.5.6-extensions-20261228.zip -Target D:\QQAgent

# 确认无误后再真正执行
pwsh tools/apply-package.ps1 -Package .\release-split\QQAgent-dfy-0.5.6-extensions-20261228.zip -Target D:\QQAgent -Apply
```

脚本以**包内实际文件**为准扫描目标插件目录：包内没有、目标多出来的文件不直接删，移到 `_install-backup/<时间戳>/`；`config.json`、`data/**`、`*.local.json`、`.env`、`node_modules/**` 默认保留，规则在 `tools/apply-package.keep.json`。清单里的 `removedPlugins` 整目录移入备份。单插件包同样适用，把 `-Package` 换成对应的单插件 zip 即可。安装前先退出 QQ Agent；复制完成后重启宿主，或对改动插件做热重载。

打包时 `tools/pack-split.ps1` 会自动生成清单，并在输出目录留一份 `*.manifest.json` 和 `*.deletions.md`，Release 正文的“本次删除 / 下架”直接贴后者。默认用 `git describe --tags --abbrev=0 HEAD^` 找上一发布 tag；要指定基准就加 `-PrevRef v0.5.3`。

### 单插件包

每个插件另有一个独立小包，只更新某一个插件时不必拿整个插件合集：

| 附件命名 | 大小 | 说明 |
|---|---|---|
| `QQAgent-dfy-plugin-<插件名>-<版本>-YYYYMMDD.zip` | 5 KB ~ 2.5 MB | 只含 `extensions/plugins/<插件名>/`，用 `apply-package.ps1` 安装后重启或控制台热重载即可 |

单包体积差异主要来自资源文件（`dfy-chronicle` 带一张约 2.5 MB 的长图，其余多在 300 KB 以内）。Release 正文里有逐包的版本与大小清单。

重打命令（仓库自带脚本，插件包几秒就好）：

```powershell
pwsh tools/pack-split.ps1 -Only plugins   # 日常：只重打插件合集包
pwsh tools/pack-split.ps1 -Only single    # 只重打 16 个单插件小包（输出到 release-split/plugins/）
pwsh tools/pack-split.ps1 -Only core -SplitCore -CoreSrc <解包好的客户端目录>   # 换内核/界面：只重打 core-app
pwsh tools/pack-split.ps1 -Only core -CoreSrc <解包好的客户端目录>              # 换运行时：整包重打（155+ MB）
pwsh tools/pack-split.ps1                 # 三样都打
```

## 更新记录

- 2026-11：整理为可公开的源码快照；移除运行时二进制、协议端、`node_modules` 与全部个人数据；占位号统一为 `1000000000` 起、群号 `2000000000` 起；补全 `.gitignore`、README 与许可证声明。
- 2026-11-24：补上原作者 Kondius 的 GitHub / 博客 / 原项目链接，新增加 `NOTICE` 与「原作者与开源声明」（MIT 署名、修改标注、二次分发要求、撤回承诺）。
- 2026-11-26：按本机最新运行体重新同步——内核吸收 11-25 的改动，插件更新到 affinity 1.7.1 / conversation-memory 1.1.1 / memory-plus 2.12.1 / topic-ledger 1.2.9 / memory-recall 1.1.5；移除已卸载的 `emotion-profile`、`ai-cover`、`mimo-tts`、`api-beggar`、`persona-self-edit` 与过期的个人向 CHANGELOG。
- 2026-11-26：发布 `v0.5.1-dfy.1` 标签；便携包（Windows x64，162,252,835 字节，含 Electron 运行时与 `node_modules`，已剥离 `data-v05`、`config`、`logs`、`*.bak` 与协议端）**已挂为 Release 附件**。
- 2026-11-26：memory-plus 升到 2.12.1——档案默认目录不再硬编码旧机路径，改为按数据目录解析；换机部署不会再写错位置。
- 2026-11-26：仓库转为公开。置顶补充「版权归原作者 / 责任自负 / 仅供学习研究」三块声明；「原作者与开源声明」新增第 8~10 条（版权归属、责任划分、使用范围），`NOTICE` 增加「版权与责任」「使用范围」两节；同时把插件数订正为 13 个。
- 2026-11-26：便携包补传完成并复核——附件 `QQAgent-0.5.1-win64-portable-20261126.zip`，162,252,835 字节，SHA256 `809d872ebd0b877e209d889a3278effdb6d8257a9d95e77fef73aebb90aa932a`，包内 memory-plus 为 2.12.1。
- 2026-11-26：README 口径回正——插件表 memory-plus 版本由 2.12.0 订正为 2.12.1（与发布包、`目录结构.md`、`仓库目录可视化.html` 一致）；附件体积单位由「约 154.74 MB」改为「154.74 MiB」。
- 2026-11-26：标签对齐与统计口径注记——`v0.5.1-dfy.1` 改指向 `9b0eec9`（原指向初始提交 `6c399eb`，其 `memory-plus` 仍为 2.12.0，与发布包不同源）；`目录结构.md` / `仓库目录可视化.html` 注明 656 为排除两份自生成文档后的口径（Git 树共 658 个文件）。
- 2026-11-27（晚）：发布包改为**核心 / 插件分包**——`core` 包只含运行时与 `resources/`（158 MB），`extensions` 包只含插件与技能（4.6 MB）；插件更新不再需要重传整包，打包脚本见 `tools/pack-split.ps1`。
- 2026-11-27：按本机运行体再同步——`topic-ledger` 升到 1.3.3（台账页新增「精修收尾 / 强制收尾」与页头「全部精修 / 全部收尾」）；新增插件 `dfy-chronicle` 1.0.4（调试编年史：12 段主线、10 起事故档案、8 组数字、7 条口径、6 个未决项，支持 `/编年史` 查询与发长图）；插件数由 13 增至 14。同步时真实 QQ 号、昵称与本地路径统一替换为占位值，长图按脱敏后的 HTML 重新渲染。
- 2026-11-27：README 补「插件的来源与二次开发」一节——说明插件起步于原作者插件市场、版本已远超市场版且不保证兼容、融合了其他开源项目的思路，并开放 Issue 反馈渠道；仓库 About 简介同步改为 14 个插件 + 分包说明。
- 2026-11-27：`topic-ledger` 升到 1.3.4——台账页右上角「编辑」打开复选框，勾选同会话、时间相邻的两条链可「合并所选」，合并后保留「补精修」；新增 `merge_chains` 工具，`splitReason` 多记 `manual-merge`，手动收尾/合并过的链不再被碎片归并吞掉。
- 2026-11-27：发布附件补「每个插件一个独立小包」——`tools/pack-split.ps1` 新增 `-Only single`，按各插件 `plugin.json` 的版本号产出 `QQAgent-dfy-plugin-<名>-<版本>-<日期>.zip`（包内只含 `extensions/plugins/<名>/`）；14 个单插件包与重打的插件合集包均已上传，Release 正文附逐包清单。
- 2026-11-27：补入 `memory-plus` 与 `persona-detail` 的 `CHANGELOG.md`（脱敏后入库，真实 QQ 号与本地路径已替换为占位值），逐版改动不必再从 `plugin.json` 的更新记录里翻；目录统计同步更新。
- 2026-11-27：仓库整理——两份自动生成的目录文档移入 `docs/`，根目录只留 `README.md` / `LICENSE` / `NOTICE` / `.gitignore`；README 的「目录结构」改成四块说明并清掉工作树里的空目录。
- 2026-11-27：新增插件 `group-pacing` 1.0.2（群聊动态节奏）——按最近 60 秒的不同发言人数与消息密度自动切等待档位（闲时 25 秒、3 人 12 秒、4 人 8 秒、5 人以上 5 秒），命中后保持 120 秒再按 30 秒一档回落；走内核 `wake.delay` 扩展点，默认只管群聊，参数在设置页可调。插件数由 14 增至 15。

- 2026-11-28：核心包按本机运行体重建并替换 Release 附件——`QQAgent-0.5.1-dfy-win64-core-20261127.zip`，166,023,038 字节，SHA256 `1d1d76ee147b555310c551e8bc1e2c6fc9c2fc62a6dbd0347501525c7787d5ae`；同时把 `resources/app` 内核（`src/kernel` 的 orchestrator / prompt / store、`ui/shell/app.js`、`ui/panels/memory/panel.js`、`bundled/query-tools` 等 23 个文件）对齐本机版，并补一轮脱敏（真实群号、账号与本地路径残留清零）。
- 2026-11-29：新增插件 `dfy-state` 0.1.0（状态灯）——精力 / 心情 / 不适 / 困意四项惰性结算、重启保留；`/状态 累|困|难受|好了` 手动调，工具 `state_get` / `state_set`，非主人拒绝；默认只记账不注入提示词，设置页可开（末条 user 消息后最多追加 40 字）。插件数由 15 增至 16。
- 2026-11-29：`memory-plus` 升到 2.13.13——面板「自检」入口（长期/画像/候选/短期/成员/标签/待裁决七项计数与提取状态）、「待清理」徽章改为按队列长度判断（空数组不再常亮）、设置项说明与默认值对齐（短期 30 天 / 存档 45 天 / 清理间隔 7 天）；`affinity` 1.7.3、`dfy-chronicle` 1.0.5（补第 13 段「QQ 开机自启」，统计 32 条）。各插件补齐 `CHANGELOG.md`。
- 2026-11-30：发布包再拆一层——核心包拆成 **`core-runtime`（155 MB，程序本体与 Electron 运行时）+ `core-app`（3.2 MB，`resources/app`）**，内核/界面更新只需重传几 MB 的应用包；`tools/pack-split.ps1` 新增 `-SplitCore`。同批同步 `memory-plus` 2.13.16（计数层修正：公共前缀剥离、批量扫描不累加命中、`long-delete` 连档案层一起删）、`dfy-chronicle` 1.0.7（补 11-07 提示词瘦身总账，统计 34 条），新增 `persona-detail` 面板桥接（`bridge.js`/`panel.js`/`overrides/persona-detail-panel`）与 `memory-plus` 面板握手兜底（`ui/handshake.js`）。
- 2026-11-30（整理）：删掉 `resources/app/plugins`、`resources/app/skills` 下 63 个 `_1` 旧副本（版本停在内核早期、命名与主目录不一致，运行时只从 `resources/app/bundled` 与 `extensions/` 加载，全仓 0 处引用）；core-app 包随之缩到 2.7 MB。

- 2026-12-01：按本机运行体同步，插件数由 16 降为 14——移除 `early-finish`（1.2.0，残留动作判空收尾）、`group-manner`（1.0.0，群聊分寸）与 `at-identity`（1.0.0，把 @ 渲染成 @昵称(QQ号) 并注入身份锚点），本机已不再加载这三处；新增 `fish-find-chicken` 1.2.0（引用一张图后 `/鱼鱼找鸡`，SauceNAO + 谷歌 Lens 反查出处，零 token，附原作者小鲸鱼的 MIT 许可文件）。同批更新 `topic-ledger` 1.3.6（台账页合并所选改用 `lib/names.js` 统一取名，人物抬头与正文别名同源）、`deepseek-balance` 1.10.3（多平台余额：接口直查 / 本地账本 / 自动探测三路，新增 `providers.js`）、`bili-video`、`xhh-post`、`dfy-chronicle`（编年史数据 34 条）与内核 `src/kernel/llm.js`、`prompt.js`、`bundled/core-tools`、`bundled/media-service` 的小改。
- 2026-12-01（补）：`memory-plus` 升到 **2.13.17**——晋升口径定版为「至少 2 次且跨 2 天」（配置被清空时不再退回满 3 次，9 处兜底统一为 `|| 2`），短期保留 60 天、每人上限 120 条；修掉「全量重扫会刷续命」（`addShort` 里只有真实提及才更新 `lastHitAt`）与「过期基准被 `updatedAt` 开后门」（基准改为 `lastHitAt || createdAt || updatedAt`）；新增 `diag-promote` 动作与 `tools/mp-diag.ps1` 命令行入口，按次数/跨天/类型/正文长度四条归因「为什么升不上去」，另给 `explainSame` 展示四层判定明细。
- 2026-12-01（补）：修掉记忆写盘把 emoji 切成半个代理对导致的网关 400（`unexpected end of hex escape`）——新增 `conversation-memory/lib/textsafe.js`（按码点截断 + 清孤立代理与 `\uD8xx` 碎片），`analyzer.js` / `consolidator.js` 共 6 处 `slice()` 换成 `clipText()`，`conversation-memory` 记 1.1.2；内核 `src/kernel/llm.js` 在 `JSON.stringify` 前对请求体做一次深拷贝式清洗（成对代理保留、孤立剔除），作为发送端兜底。同批 `topic-ledger` 1.3.6（启动期取会话名失败不再立刻刷 warn：前两次记 info、1 分钟重试，并补上 `ECONNREFUSED` / `ECONNRESET` 真实错因），内核 `prompt.js` 补一条【发送兜底约束】——本轮要说的话必须落进一次 `send_message`，只写正文等于没说，决定不说就调 `finish`。
- 2026-12-01（补）：`memory-plus` 升到 **2.13.18**——合并阈值定档，2-gram Jaccard 0.6 → **0.30**（3-gram 的 0.4 不动：加个「很」这类改写卡在 `inter>=2` 上，调 ratio 无效）。定档依据是本机 155 条真实短期印象的 985 组同成员比对，0.4/0.6 命中 18 组、0.30 升到 24 组且新增全是一件事换措辞，0.25 起出现轻微误合、0.20 起「被称作母后常发图互动」与「被称作母后与鱼鱼是母子关系」被并掉。阈值收进 `lib/store.js` 顶部常量 `TRI_RATIO` / `JACCARD_MIN`，`sameImpression` 与 `explainSame` 同源（此前诊断自带一份 0.4/0.6，不同步会出现「显示未命中、实际已合并」）。
- 2026-12-01（补）：`ai-flavor` 升到 **1.0.2**——按「怎样说话才不像 AI」的对照表补三类语料：算账腔（把欠账记账当筹码）、称重腔（把对方随口一句抬成「这话」再按分量）、托词腔（一句短话把自己摆到「稳、有数、能扛」的位置）；同时修四个改写侧问题：长句被短句咬半截（改为全库按短语长度降序匹配）、同类语义串味（`banned` 支持 `{text, say}` 逐句指定替换说法）、禁句清单上限 15 → 24（用户加的禁句此前从未完整进过提示词）、`pickFew` 抽样上限算在循环里导致只有两条的类永远只抽一条。
- 2026-12-01（补）：内核 `prompt.js` 人物关系段去掉写死的「姐姐指的是我」——改成按关系表对号，表外称呼按字面理解、拿不准就问一句，避免把某个人的特定视角当成通用规则，也避免把别人的称呼安到自己头上（事故现场：把「姐姐」套到刚发话的爸爸身上）。
- 2026-12-02：把 12-01 之后本机实际跑起来的改动同步进仓库（46 个文件 + 4 个新增文件）。内核：群安静指令改 `/休息`、默认 20 分钟（`command-mute-state.js` / `config.js` / `plugin-commands.js`）；`sdk-services.js` 给 `before-incoming` 钩子补回只读入站数据（`entry` / `isPrivate` / `ownerIds`），群聊节奏统计才有得算；`reply-error-notice.js` 新增「上游内容审核」一类错误与对应提示；`protocols/manager.js`、`ui/shell/panel-registry.js`、`style.css`、`persona-detail-panel` 补进程扫描与面板缓存/加载态。插件：`ai-flavor` 1.0.3（多模态轮不再跳过注入、改写只换独立成句的短语、默认只展示四类、每轮注入 1080 → 411 字）；`memory-plus` 2.13.22（名字一律以原文为准、晋升判定收成 `promotionReady()`、5 条上限只管注入、重复扫描不再虚增次数，新增 `lib/stamp.js`）；`conversation-memory` 1.1.2（语气词不进检索键，新增 `lib/stopwords.js`）；`cache-stability` 1.0.1、`chatter-guard` 1.0.1、`topic-ledger` 1.3.6、`fish-find-chicken` 面板改「插件工作进度」汇总三插件。`dfy-chronicle` 保持仓库侧的脱敏子集（13 段），未随之更新。

- 2026-12-02（夜）：内核做了一轮「写盘与轮次」优化，插件补了记忆与找鸡两块。内核 `store.js`：`markEntryRead` 短路已读条目、同 tick 的整文件重写合并成一次、整文件写盘改异步（tmp 带序号 + `rename` 前 `isStale()` 拦旧内容）、100ms 节流把同步 `JSON.stringify` 降一个量级；`orchestrator.js`：锚点路径传 `text:false` 跳过逐条 `formatEntry`（19k 条已读 ≈ 16ms / 87 万字符直接丢弃）、档位判定快照从 `_tier`/`_reason` 改成非枚举属性（存档里历史脏字段同时清掉）、快速唤醒正则收窄、删掉 `keywordHit` 等死变量；`agent-runner.js` / `reply-completion.js`：发送协议纠正最多 2 次并强制 `toolChoice:\"required\"`，撞上复读守卫（`deduped`）且一条未发时直接收尾而不是继续烧轮次；`send.js` 新增发送前复读守卫（近 15 分钟内任一条 ≥8 字近似即拦，含跨机器人与自己）；会话面板对 `aborted` / `noreply` 显示「继续」；版本记为 `0.5.1-dfy.2`。
- 2026-12-02（夜）：`memory-plus` 由 2.13.22 连升到 **2.14.1**——2.13.23~2.13.27 加自称代词归属护栏（防「孤」「本宫」串人，排除孤独/孤儿/敬称）、出处不变量（三条写入路径全接闸，`addShort` 落 `evidence` / `sourceMsgId`，查无出处改存疑留存）、「已晋升」改数旁注+累计计数并新增「已降级」、整理加规则兜底晋升（每次最多 2 条）、画像条目行内直接给「降到长期」；2.14.0 做一人一档跨群原料池 + 近期印象注入；2.14.1 面板左栏改按 QQ 号列人（群列表收进「按群查看」），并按人视图加请求序号，防旧异步结果覆盖当前页面。
- 2026-12-02（夜）：`fish-find-chicken` 升到 **1.3.0**——插件改走本机谷歌登录态（`%TEMP%\qq-agent-fish-find-profile`）而不是每次冷启动，Yandex 反查回归，图床从 litterbox 换到 tmpfiles，收紧「同名不同人 / 同图不同源」的误报；`config.json` 不入库（含白名单与推送目标，仓库侧只保留 `config.example.json`）。
- 2026-12-02（夜）：按 `0.5.1-dfy.2` 重打四类附件（core-runtime / core-app / extensions / 14 个单插件包）挂到 Release。

- 2026-12-03：插件侧一轮「审查收尾」与新增。`ai-flavor` **1.0.4**：`rewriteText` 刷屏不再卡 8 次上限（改成扫到没有为止，十连刷屏 10/10 全换）、引用包裹（`「」`「（）」「《》」）不再被误判成句中夹带、写明「say 不许是另一条 banned」的双路径不变量。`memory-plus` **2.14.2**：命中已有长期时先落别名再返回 duplicate、转正改「先写长期成功再删原料」（写失败不再两头落空）、提示词旧层长期条数统一钳到 5 条、`applyToMessages` 不上时打日志、`resolveMember` 不再把「玩家10086」这类昵称当 QQ 号、`promote_impression` 文案与真实行为对齐。
- 2026-12-03：`fish-find-chicken` **1.3.1** 修提示词双写与 `available` 停用语义；`sticker-steal` **5.5.9 / 5.5.10**：指引死路、描述脱节、版本漂移、关闭开关显式化，挑图热路径去掉对全库的 `statSync`；`topic-ledger` **1.3.7 / 1.3.8**：截断索引、编号歧义、描述漂移、补录上限，以及两个「链迟迟不整理」的闸口补日志；`xhh-post` **1.0.12** 只标注真压缩、发图拿不到通道时告警。
- 2026-12-03：新增插件 `music-link-voice` **1.1.0**——群里出现酷狗 / QQ音乐 / 网易云 / 酷我的歌曲链接就转成一条 QQ 语音条（`before-incoming` 直接 skip，模型不介入），另有「/点歌 歌名」与模型工具 `music_voice`；取链走 Q音 `musicu.fcg` 的 `vkey` 接口、按歌名与歌手打分配对、平台拒收超长语音时自动退 180/120/60/30 秒，无会员 Cookie 只能拿免费歌。插件数由 14 增至 **15**，仍不含 `dfy-chronicle`（仓库侧保持脱敏子集）。
- 2026-12-03：打包 / 安装补「覆盖不删旧文件」的兜底。`tools/pack-split.ps1` 给插件包与单插件包生成 `__manifest__.json`（当前文件 + 大小 + SHA256、本版相对上一发布 tag 的 `deleted`、`removedPlugins`），并输出 `*.manifest.json` 与 `*.deletions.md`；新增 `tools/apply-package.ps1`（默认 dry-run，`-Apply` 才执行），按包内文件清单扫描目标插件目录，包外旧文件移到 `_install-backup/<时间戳>/` 而不是删除，`config.json` / `data/**` / `*.local.json` / `node_modules/**` 由 `tools/apply-package.keep.json` 保护。README 补「覆盖安装与旧文件清理」一节。
- 2026-12-03：新增 `tools/install/` 安装启动器（根目录 `setup.cmd` 是双击入口）——整套新装 / 更新不用记参数：`install / update / download / launch / status / verify` 六个动作，更新时优先读包内 `__manifest__.json` 的 `deleted` 与 `removedPlugins`，没有清单才退回比对 `.dfy-setup\state.json` 里记的旧文件；幽灵文件移进 `.dfy-setup\trash\<时间>\`（附 `orphans.txt`），`config.json` / `data/` / `data-v05` / `*.bak` 一类只跳过不覆盖不删除；支持 `-DryRun` 预览、`-PrunePlugins` 下架、从 Release 直接拉小包，并在启动后等控制台 3210 就绪。
- 2026-12-03：启动器补 `-Action verify` 完整性自检（菜单第 6 项）——四层检查：安装根结构（exe、`resources\app` 的 package.json/kernel/bundled/node_modules、`extensions`）、`state.json` 清单内文件是否还在、给了 `-Source` 时按包内 `__manifest__.json` 比对路径与大小（`-DeepHash` 再比 SHA256）、每个插件目录的 `plugin.json`（能否解析、`id` 与目录名是否一致、`index.js`、`panels[].entry` 是否落在根或 `ui\` 下）。结论分「完整 / 可用但有提示 / 发现 N 个问题」，后者直接打印对应的 `update` 修复命令；`-FailOnIssue` 发现问题退出码 2，可挂计划任务。
- 2026-12-03：启动器补 `-Action adopt`（菜单第 7 项）与防降级。`adopt` 给手工解压的老安装目录按磁盘现状建档：版本读插件/技能各自的 `plugin.json`，每个组件记「文件路径 + 字节数」，只写 `.dfy-setup\state.json`、不动安装文件，`verify` 从此能查文件缺失与大小变化。`update` 增加两道闸：小包版本低于已装版本一律跳过（合集包会拆开比对内嵌的 15 个插件，夹带旧版就整包跳过），版本相同也跳过不重写，`-Force` 才强制覆盖——防住“发布包落后于本机迭代，一更新把插件打回旧版”。`verify` 同步增加依赖声明核对、`dataDirectory` 解析、小包版本落后告警。
- 2026-12-03：远端仓库整理——旧 Release `v0.5.1-dfy.1`（18 附件 / 165 MB，含已下架 `at-identity`）下线并归档；`v0.5.1-dfy.2` 删掉 6 个被同版本号取代的旧插件包，插件合集包重打成 `QQAgent-dfy-0.5.3-extensions-20261204.zip`（15 个插件全部为当前版本、带 `__manifest__.json`），Release 正文同步改口径；`master` 分支强制对齐 `main`（`0ae9641`），旧线归档为 bundle。远端此后只有一条稳定分支。
- 2026-12-03：「运行方式」不再引用已下线的便携包，改为 `v0.5.1-dfy.2` 三包分发 + 启动器一条命令；仓库简介同步改为 15 个插件与分包说明。`docs/` 两份目录文档改由 `tools/gen-docs.ps1` 生成，口径写进文件头（Git 树 N 个文件，表内 N−2 为排除两份文档自身），可视化页的 `release` 元信息同步到 `v0.5.1-dfy.2`。
- 2026-12-03：`deepseek-balance` 回灌 **1.10.4**——把本地机的五项环境适配参数化：数据目录按安装标记 `runtimeDataDirectory` → 插件配置 `dataDirectory` → 环境变量 → `data-v05/data` 回退，显式路径无效直接报错；主人判定支持 `ownerQQ` / `ownerQq` / `adminIds` 多号；无接口平台走本地账本、域名映射中文名、1% 以下保留两位；DeepSeek 余额客户端改为进程内单例，第二次查询走 10 分钟缓存不打接口。`setup.ps1` 同步补 `-Action marker`（按运行实例重写标记，外部数据目录记 `runtimeDataDirectory`，`dataDirectory` 保持 core 可接受相对路径）与严格标记校验（缺失/解析失败/关键字段为空都算问题）；文本类文件 verify 改为统一换行后比哈希，`-StrictBytes` 保留字节级严格比较。
- 2026-12-03：`deepseek-balance` 升到 **1.10.5**——只改技能介绍文案（把说明对齐 1.10.4 的实际行为：多主人号、数据目录解析顺序、同平台缓存），不动任何代码；bump 版本号是为了避免「内容变了、版本号没变」，README 技能表与 `plugin.json` 随手同步。
- 2026-12-03：按一台真实安装（`v0.5.1-dfy.2` 三包 + 旧协议端备份）的复盘清单修安装器。**装完即写标记**：`install` 与 `launch` 收尾都会检查 `.qq-agent-install.json`，缺了或不能解析就按目标目录离线生成（`dataDirectory` 用相对路径、`runtimeDataDirectory` 留空待首次启动回填），另加 `-Action marker -Offline` 供实例如在关着时手工补——此前 `install` 只写 `.dfy-setup\state.json`，marker 缺失让内核把扩展根回退到 `resources/app`，15 个插件全部静默不加载且不报错。**`protocols\` 为空要说出来**：三个包都不含协议端，`install`/`launch` 检测到空目录直接提示“需另备放这里”，不再静默启动。**自检不再误报**：verify 第 4 项改为反向判断文本（`.py`/`.txt`/`.yml` 等不再被当二进制直接判“大小不符”），且只在显式给 `-Source` 时才对照包内清单，避免拿本机历史 `release-split` 与新装文件不同源时刷假警报、还教人去跑 `update`；新增 4b 对照小包目录的 `SHA256SUMS.txt`。**`pack-split.ps1` 现在输出 `SHA256SUMS.txt`**（输出目录内所有 zip 的 SHA256，随 Release 一起挂，下载方与 verify 都能核完整性）。**`Get-DefaultTarget` 多命中不再静默取最近修改的那个**：优先认带 `.dfy-setup\state.json` / `.qq-agent-install.json` 的目录，仍有多个就列出来让人用 `-Target` 指定。
- 2026-12-03：协议端配置备份不再无限堆积。`src/protocols/adapters.js` 每次写连接配置都会留 `<name>.qq-agent-<ts>-<rand>.bak`，而协议端端口每次启动都变，于是一台跑了几天的实例里攒了 26 份同名备份。现在写入成功后按文件名（时间戳定长，字典序即时间序）**每个配置文件只留最近 10 份**，多余的删掉，并在返回值里给出 `prunedBackups` 便于核对；删失败不影响配置写入。实测：预置 15 份旧备份 → 首次配置裁到 10 份、之后每次只再删 1 份、保持 10；配置文件本身内容与端口合并结果不变。
- 2026-12-03：热重载/停用不再刷“插件实例已失效”。`src/kernel/plugin-loader.js` 的 `deactivate()` 原本先置 `suspended`、再调插件 `deactivate()`，导致插件收尾时写存储/摘面板立刻被 guard 判失效，日志里出现“保存状态失败：插件实例已失效”（dfy-state）与“deactivate 异常：Error: 插件实例已失效”（memory-plus）。现在先让插件做完收尾再失效（`disposing` 同理挪到 `dispose()` 之后），并在收尾窗口内放开 `current()` 判断（仅当次同步调用，窗口结束立刻恢复严格）。`extensions/plugins/dfy-state` 的 `save()` 另外把这类失效错误当作正常停止静默跳过，不再当成故障报一条。
- 2026-12-03：协议端重连不再刷屏。`transport-onebot/client.js` 三处收敛：①端口没监听（`ECONNREFUSED` 等）时，退避窗口内改成每 250 ms 静默 TCP 探端口，**端口一就绪立刻连**，不再“到点撞一次、撞出一串 1006”；②同一端点同一类失败只报一次（`连接 WS` 也只有换端点时才打，其余转 debug），冷启动从几十条错误收敛成“未就绪一条 + 端口就绪一条 + 已连接一条”；③没真正打开过的 socket 不再补一行“WS 断开（code=1006）”。端点变更（宿主写回新端口）仍走原来的 `configure → 立即 reconnect`，另加一行“接入端点已更新”。`setup.ps1 -Action launch` 的“就绪”判断改为看 `/api/status` 的 `onebot.connected`（端口每次都变，连上端口不代表 QQ 在线），连上就报 QQ 号与昵称，没连上就打 `stage`/错误原文并提示宿主会自动重连。
- 2026-12-04：内核一轮「会话卡死 / 引用错引 / 断流」收口，16 个文件。`orchestrator.js` 加会话守卫：停滞守卫按「距上次进展还剩多少」排程（阈值 `max(2×单轮超时+60s, 180s)`），硬上限读 `cfg.sessionMaxMs`（默认 90 分钟，0 关闭），越界记 `error` 并广播 `session.stall` / `session.hard-limit`；`llm.js` 加首包看门狗（30 秒没首字节算 `MODEL_REQUEST_STALL`）、`llm-stream.js` 加流空闲看门狗（60 秒无新数据算 `MODEL_STREAM_STALL`），命中直接换候选模型、不在同一模型上重试；`send.js` 发送前用 `store.findByMid` 校正引用目标，落不到的引用整段丢掉、正文照发（发 `reply.dropped` / `reply.corrected`，`bus.js` 白名单同步）；`prompt.js` 给每条聊天记录标真实 mid 并写明「`[行N]` 只是序号、不能当 messageId」，人物关系表接进说话人标签（`角色·昵称(QQ:号)`），补一条「自称'我是你爹/你妈'先核对 QQ 号」；`ui/shell/sse-client.js` 加 45 秒空闲判定（`: ping` 也算活），超时主动 abort 转 reconnecting，`app.js` / `panel-registry.js` / `panel-client.js` / `live-refresh.js` 串起重连与面板回切后的 `resync`；`tools.js` 遇到「插件守卫指纹已失效」改为 fail-closed（返回 `skill-guard-stale`，不再按 0.4 放行）；`extension-fingerprint.js` 慢指纹日志改建数据目录；`transport.js` 卡片链接域名补酷狗 / Q音 / 网易云 / 酷我 / 5sing。
- 2026-12-04：`memory-plus` 升到 **2.14.3**——对象污染护栏统一到 `note_impression` / 镜像 / 回填 / 深扫 / 整理提取五条写入路径：句首是别人的名字、或整段是「时间戳 + ｜事实｜未决」式群事件流水时，不再写进该 QQ 号的档案与短期池；只拦不猜（「张三和李四」这类关系句放行），拦下的原文进 `记忆/_对象污染留存.jsonl` 不物理删；存量 14 人的 114 条混入摘要移入 `_群事件污染归档-20261204.jsonl`。
- 2026-12-04：`dfy-chronicle` 由 1.0.7 连升到 **1.0.10**——1.0.8 / 1.0.9 补 00 段「部署路线与组成」与 P16「把长跑收住：瘦身、封口、兜底」，跨度改到 2026-10-27 → 12-04（39 天 / 16 段 / 90 条），部署路线同步到 `D:\QQAgent-dfy` + `data`；1.0.10 按公开仓库口径脱敏——正文去掉具体 QQ 号与群号、机器人统一用「蓝澜」指代、群号改「主群」，正文 / `chronicle.json` / `chronicle.html` / 长图同步重出，条目结构不变。
- 2026-12-04：按 `0.5.3` 重打四类附件（核心运行时程序本体不变、随版重打并附根 README；核心应用含 12-03 的三条内核修复与 12-04 的 16 个文件；插件合集与 15 个单插件包全部为当前版本），`SHA256SUMS.txt` 随包挂出，Release 正文附逐包版本与大小。
- 2026-12-04：版本号统一为 **`0.5.3`**，包名改成 `QQAgent-dfy-<版本>-<类型>-<日期>.zip`（`QQAgent-0.5.1-dfy.2-…` 那套旧名到此为止；单插件包仍是 `QQAgent-dfy-plugin-<插件>-<插件版本>-<日期>.zip`）。`tools/pack-split.ps1` 新增 `-NamePrefix`（默认 `QQAgent-dfy`）与默认 `-Version 0.5.3`，`resources/app/package.json`、README 与启动器用法示例同步改口径；`v0.5.1-dfy.3` 这个过渡 tag 与 Release 一并退役，改为 `v0.5.3`。
- 2026-12-04：发布前自查修两处。① 删掉 `resources/app/src/` 下 6 个 11-14 兼容补丁的残渣文件（`config.js`、`onebot.js`、`llm.js`、`logger.js`、`thinking.js`、`skills/config.js`）：它们首行 `import {host} from '../.compat-04/host.js'`，其中 `onebot.js` / `thinking.js` 还留着字面占位路径 `<工作目录>/data-v05/extension-cache/<缓存目录>/…`。宿主从未引用它们——`.compat-04` 只在运行期由 `bundled/compat-04` 投影进 `data/extension-cache/<代>/app/`，删掉后核心应用包 871 → 865 个文件。② `memory-plus` 2.14.3 → **2.14.4**：`CHANGELOG.md` 里出现的账号号码与昵称改为称呼（仅修当前文件；该号码早已随公开仓库历史提交存在，需要彻底消除只能改写历史）。Release 正文与三个核心哈希随重打一并更新。
- 2026-12-07：`0.5.4` 从本机稳定运行态提取（内核 27 个文件更新 + 5 个新增、删除 4 个已停用文件）。新增 `src/kernel/progress.js`——插件工作进度的**唯一写入口**，落 `<数据目录>/plugin-progress/<插件 id>.json`，v2 结构区分 `running` / `history` / `steps`，面板只读；新增 `src/kernel/reply-stats.js`——订阅 `reply.dropped` / `reply.corrected` 两个此前无人消费的引用诊断事件，累计计数并暴露给 `/api/status`（纯内存，重启归零）；新增控制台「插件工作进度」面板（`ui/panels/progress/` 三件 + `manifest.json` / `panel-registry.js` 注册）。同一批同步的还有 `orchestrator.js` / `llm` 首包与流空闲看门狗、`send.js` 引用校正、`prompt.js` 说话人标签、`plugin-loader.js` 收尾顺序、`sessions` 面板与设置面板 `protocol-login` 的本地补丁。删掉 `src/console/mcp-adapter.js`、`src/console/panel-protocol.js`、`src/install/migration.js`、`src/kernel/transport-notice.js` 四个早期占位模块（运行期早已不引用）。
- 2026-12-07：插件七个版本跃迁。`affinity` **1.7.5** 对外给只读能力 `affinity.read(chatKey, uids)`（不写库、不落盘、查不到返回 `known:false`）；`dfy-state` **0.1.0 → 0.5.0**，心情多一路来源——按本轮开口的人去问好感度，只取触发批里的人、只认档位不认分数，走能力而不是直读别人的 `data/affinity.json`，`/状态` 显示同一份缓存；`fish-find-chicken` **1.4.2** 补「最接近的图源」的相似度与作者、新增 `ui/handshake.js` 把自己挂进进度面板；`memory-plus` **2.15.0** 整理过程写入进度文件（阶段文字实时落盘、结束后留 12 条历史），并修掉 `ctx.store.recent` 传对象当条数的老错——`slice(-NaN)` 会把整个会话史当成窗口；`music-link-voice` **1.1.0 → 2.7.0** 点歌链路重做：不再用关键词猜意图，改由模型判断后调 `music_voice`，插件负责认歌 → 认版本 → 没版权直说 → 取音频，语音条前先报歌名 / 歌手 / 哪个版本，同一首歌按次数递进（第 2 次带印象、第 3 次不耐烦、到阈值拒发）；`viper-mode` **1.1.2** 首次入库，语料 116 → 152 句，补「判决式 / 降格式 / 反问式」三类不靠证据链的句子；`xhh-post` **1.1.0** 先判体裁（资讯 / 攻略 / 评测 / 观点 / 玩梗）再决定怎么转，玩梗帖不再被压成资讯。
- 2026-12-07：脱敏与口径。`dfy-state` 的 `ownerQq` 回落占位 `1000000000`（真实主人号只存在本机 `data/config.json`，不进仓库），`dfy-state` / `memory-plus` 的 CHANGELOG 里出现的账号号码改为称呼；`memory-plus` 2.14.4 条目保留，2.15.0 补写。
- 2026-12-07：包名与版本串统一到 `0.5.4`（`resources/app/package.json`、`tools/pack-split.ps1` 默认值、README 与启动器示例），按 `0.5.4` 重打核心三包与 15 个单插件包。
- 2026-12-07：README 与实际仓库对齐一遍：目录表的文件数改成当前口径（内核 514、扩展 133、tools 7、docs 3），插件表按 0.5.4 逐个重述版本与作用并补上 `viper-mode`（16 个插件 / 3 个技能），「修改范围」不再写「内核为原样快照」——内核早已随本机使用改动，只保留了脱敏；上游版本统一称「0.5 线」，不再钉在 0.5.1。

- 2026-12-08：控制台「插件工作进度」面板扩成操作页（`ui/panels/progress/` 三件 + `manifest.json` 白名单，+347 / −6）。原先只读进度，现在分两块互不干扰：`GET /api/progress`（`kernel/progress.js` 归一化 `plugin-progress/*.json`）只报「走到哪一步」，最近任务可展开成同一条轨、失败停在哪一步直接看到，剩余时长只到分钟级（每几秒刷一次，秒数抖起来反而像坏表）；新增**毒蛇模式**区（`GET /api/viper/state` + `POST /api/viper/control`，走插件自己注册的 console 工具）看状态、关单场、全关、按群号手动开一场，插件没启用时 409 就地说明、不每秒报错，工具跑成功但业务没成（如这一场已到期）也把话写在卡片上；新增**插件增减**区（`GET /api/skills`）只列用户域插件——`bundled` 是安装包自带的，升级会重铺，不给在面板里动。
- 2026-12-09：内核按本机 12-08 的运行态再同步（9 个文件）。`bundled/runtime-defaults/business.js` 做**工具名归一**：模型常照插件提示词里的短名调用（`music_voice`），注册 id 其实是 `<插件 id>__<工具名>`，现在唯一后缀命中即补全，同名候选不止一个时保持原样、照旧被拒（不猜）；`bundled/query-tools/index.js` 沿引用链追图——触发消息只是「引用 + 文字」时，沿 `reply.mid` 最多追 3 跳找原图；`prompt.js` 引用块带上被引用消息的 `#mid`，模型要对引用里的图或旧消息调工具时能直接取到真实 ID，不用猜；`sdk-services.js` 加 SDK `live()` fail-closed 计数器（纯内存、零副作用，只在原本就要 throw 的指纹失效分支 +1，刻意不走 bus 发事件），`src/console/routes.js` 把它挂进 `/api/status`（进程级、重启归零，与 `uptimeMs` 同语义）；`llm.js` 区分两种 overrides：外部显式指定渠道不加兜底、内部 `completing` 复用第一轮端点仍保留跨模型兜底；`ui/shell/app.js` 只加观测不改排队逻辑——entry 在入队时刻就建好（`queueMs` = 真正开跑 − 入队，旧实现在 `.then` 里才建，链上排队时长完全看不见），另记 `apiMs` / `isCurrent` 起止与会话事件计数，用于「session 还在涨、面板不涨」式反证。`agent-runner.js`、`kernel.js` 各一处小改。
- 2026-12-09：插件三处更新，版本号只动该动的。`xhh-post` **1.1.0 → 1.2.0**（评论改逐楼归类 + 程序计数，详见插件表）；`viper-mode` 记 **1.2.1**（1.2.0 修自定义口令带逗号整句失配、自定义词不强制 @；1.2.1 压自我审查清单、补三条压人设的规则、默认抽样 4 → 6）；`music-link-voice` 仍 **2.7.0**，提示词补「工具名写全名 + 被拒按 `tool_search` 完整名重调 + 不许用文字答应『这就放』」两条，与内核的短名归一是一对。
- 2026-12-09：按 0.5.4 重打四类附件（core-runtime 程序本体未动、随版重打；core-app 含上述 9 个内核改动与进度面板；插件合集与 16 个单插件包按当前版本重打），`SHA256SUMS.txt` 随包挂出，Release 正文附逐包版本与大小。
- 2026-12-10：宿主「长期挂机加固」五个文件（先行独立提交）。`bundled/transport-onebot/client.js` 探活连续 3 次失败即判定连接假活，主动 reconnect 并重置计数（`PROBE_FAIL_LIMIT`）；`src/kernel/storage.js` 的 `delete()` 改 tmp + rename 原子写，`readKv()` 解析失败先把坏档改名 `kv.json.corrupt-<ts>` 再返回空，不再静默吞掉后被覆盖；`src/kernel/plugin-loader.js` 连续 10 次未捕获异常熔断为 `suspended`（bundled 核心豁免）、成功回调清零，新增 `plugin.circuit-open` 事件；`src/server.js` 复用 `electron/main.js` 的 pluginOrigin 判据，headless 下单插件异常不再带崩整个进程，诊断写 `data/boot-diag.log`；`docs/plugin-sdk.md` 补 `ctx.http.fetch` 默认限额（5 MiB / truncated）。
- 2026-12-10：内核按 12-09 运行态再同步（6 个文件改动 + 1 个新增）。新增 `src/kernel/prompt-usage.js`——上下文用量观测，给「token 先告警」先量分布：system + user 实测字符数与估算 token（中日韩按 1 token/字、其余按 3.5 字符/token，只用于分档、不作账单口径），按 4k / 8k / 16k / 32k / 64k 分档计数，超阈值按 10 分钟限流打一条 `[ctx]` 日志；纯观测，不拦不截、异常一律吞掉返回 0。`agent-runner.js` 两处：① 钩子降级可见化——发送类工具因指纹失效剥离钩子时累加 `eventCount` / `byTool`，首次置一次性提示，30 分钟后自动调 `loadAll({ hot: true })` 重建钩子（`setHookDegradeRebuilder` 由 `kernel.js` 注入，定时器 unref）；② 工具结果回灌裁剪——`tool` 消息正文默认截 200 字，`web_search` / `read_file` / `read_video` / `get_message_detail` 放宽到 500 字（截断后模型会重调、反而更贵），metadata、hooks 与 `batchResults` 仍用全文（错误熔断靠逐字比对），`clipSnapshot()` 暴露裁剪次数与省下的字数。`orchestrator.js` 加主人专属 `/清屏`（同义 `/忘掉刚才`）：入口直接吃掉、0 token、不叫醒模型，顺手清掉该群的 `promptAnchors` 让下一轮从最新消息重新起锚，回执一句「当前会话短期上下文已重置」，非主人发这条当没看见。`prompt.js` 加**分块审计**：内部 `P(label, text)` 逐段入数组，记录每段字符数与标签（人格模板 / 安全规则 / 工具协议 / 技能:… / 角色设定…），最终仍 `parts.join('\n\n')`，输出与原先逐字等价；技能段改为先物化再逐条入段（`render` 只调一次），`/api/prompt` 多返回 `systemPromptSections`。同一批把工具协议文案压紧一版（8 条同样内容、字数更少）。`routes.js` 把 `hookDegradeStats`、`promptUsage`、`toolClip` 三个进程级快照挂进 `/api/status`；`bus.js` 白名单补 `message.sent`。
- 2026-12-10：插件七个版本更新，另有三个只改口径。`bili-video` **1.0.5 → 1.0.9**（转发文案补一行视频简介、发视频与降级两条路都带；1.0.8 补 900 秒时长闸、体积默认值对齐 40 MB）；`chatter-guard` **1.0.1 → 1.2.1**（影子统计按来源分三桶、active 门槛只看 `passSkipRate`，纯图消息改用零成本启发式打分，`media` 桶不再恒定免回）；`fish-find-chicken` **1.4.2 → 1.4.8**（五引擎协作 + 大图先压长边 1600，1.4.8 私聊回执分会话类型、私聊也补慢速提醒）；`music-link-voice` **2.7.0 → 2.7.4**（撞付费墙用 `psrf_qqrefresh_token` 被动续期一次、10 分钟冷却、续期值存 storage 并以 Cookie 指纹防幽灵覆写）；`viper-mode` **1.2.1 → 1.2.2**（关闭模式 3 秒内模型没接走就自己发一句、按过刹车的人整轮降级、红线命中整条替换）；`xhh-post` **1.2.0 → 1.3.0**（识图改成文本模型按需唤醒：`needVision` 同一次调用产出、视觉提示词只抄图里文字、`maxImages` 也管识图）；`memory-plus` 仍 **2.15.0** 但补双 Bot 隔离（`botUins` 的发言不入档、不能当某个成员的原话出处、深扫与提取全过滤、`【记忆】` 段不注入它的画像）与机器人旧发言的自称归一（只改本轮内存、磁盘存档不动）。只改口径的三个：`conversation-memory` **1.1.2** 检索加文档频次权重（压掉「什么 / 可以 / 就是」这类高频词），`cache-stability` 与 `group-pacing` 只重写 `plugin.json` 描述。
- 2026-12-10：脱敏。`dfy-state` 的 `ownerQq` 回落占位 `1000000000`（真实主人号只在本机 `data/config.json`），`chatter-guard` / `memory-plus` 的 `botUins` 默认值改占位 `1000000000`（描述里写明本机自行填另一台机器人号），`dfy-state` / `memory-plus` 的 CHANGELOG 里出现的账号号码与昵称改为称呼；全仓 `*.js / *.json / *.md / *.ps1 / *.html` 复扫 0 命中。
- 2026-12-10：版本串统一为 **`0.5.5-beta`**（`resources/app/package.json`、`tools/pack-split.ps1` 默认值、README、启动器示例），按 `0.5.5-beta` 重打核心三包与 16 个单插件包（19 个 zip + `SHA256SUMS.txt`）；本版以 **Beta** 发布，Release 标 `prerelease`、tag `v0.5.5`，`v0.5.4` 留作最新稳定版。

- 2026-12-21：`0.5.5` 正式版从本机 12-10 之后的运行态提取（内核 20 个文件改动 + 2 个新增，插件与技能 34 个文件改动 + 1 个新增）。**内核新增两个发送前守卫**：`src/kernel/mention-guard.js`（O1 空承诺守卫：正文里 @了某人却没填 `atUserId` 时拦下本次发送，把正确的号告诉模型重发；索引只取本轮对话参与者与人物关系表，同名不同号直接放弃，不自动改正文）+ `src/kernel/empty-action-promise.js`（N23 行动型空承诺守卫：只说「稍等我查一下 / 让我看看」却本轮没调任何查询、看图、搜索类工具时先催它真调工具或如实拒绝，每轮最多拦一次）；顺手认了模型偶发的 `[at:号]` 伪语法，转成 `atUserId` 并从正文剥离。`reply-completion.js` 发送协议纠正改成「原文照搬 / 判定它不是话就 finish」二选一，不再让模型重写正文。`agent-runner.js` 工具结果回灌放宽阈值 500 → 2500 字（`web_fetch` 并入放宽名单），裁完不更短就不裁。`orchestrator.js` 加**单轮消费上限**（`backlogBatchCap` 默认 30 条、`backlogBatchChars` 默认 12000 字软上限），积压多的会话一次只消费最早一段、其余留待接续，把一次巨型运行摊成多次小运行。`http.js` + `ui/shell/sse-client.js` + `app.js` 给 SSE 加**全局事件序号**（每帧带 `id:`，断线重连带 `last-event-id`，宿主发现有漏回一条 `resync` 带漏掉条数与 `server-restart` 标记，客户端抖动 200ms 后集中重拉快照）。`media-service/reader.js` 无 ffmpeg 时用 Electron `nativeImage` 降采样兜底（单张内联预算 1200 KB，超 3 MB 硬天花板才略过），`query-tools/index.js` 给单条消息加 2400 KB 内联总预算、超预算的图不内联并计数。`web-tools` 新增第 4 个联网工具 `lookup_slang`（群内黑话 / 梗的联网兜底），`web-tools/service.js` 4xx/5xx 不再当成功返回。`safe-fetch.js` 按响应头 `charset` 解码（GBK 站点不再乱码）。`send.js` 复读守卫扩到 4–7 字短句（只比最近 3 分钟，纯语气短句走白名单不拦）。`prompt.js` 给模型看的文本按 `ts` 重排（`.messages` 保持入库序）。`runtime-defaults/business.js` / `transport.js` 放行 `bili2233.cn`；`ui/panels/progress/` 新增毒蛇模式「调试注入词」预览（四类词分页签、可重抽可复制，预览抽样不写 `recent`），插件页样式微调。
- 2026-12-21：插件版本跃迁。`bili-video` **1.0.9 → 1.0.11**（1.0.10 认 `bili2233.cn` 短链；1.0.11 修断流重试后文件被写成零洞残片，改显式 position + 收尾 `ftruncate` + 发送前检查文件头）；`chatter-guard` **1.2.1 → 1.2.2**（免回判官新增严格 `active` 模式；新增双 Bot 连击刹车 `botBrakeEnabled` / `botUins` / `botBurstMax` / `botCooldownMin`）；`fish-find-chicken` **1.4.8 → 1.5.0**（引擎体积上限表 + 压图循环降档 + 413 降级重试 + 上限闸；Yandex 改 HTTP 直传不开浏览器）；`memory-plus` **2.15.0 → 2.17.0**（2.16.x 记忆块三块重排、进度卡与「上次整理」修正；2.17.0 self-promise 自诺账本 + `promise_memory` 工具 + supersede 取代回调钩子，新增 `lib/promises.js`）；`viper-mode` **1.2.2 → 1.2.5**（口令改成只认固定整句）；`xhh-post` **1.3.0 → 1.3.3**（评论分类 9 → 14 类、归类上限 5 → 6，1.3.3 提示词瘦身约 500 token/次）；`dfy-state` 仍 **0.5.0**（`state_get` 与群聊 `/状态` 改走档位版 `textOfShort`，不再把数值与熟人等级喂给模型）；`deepseek-balance` 技能 **1.10.5 → 1.10.6**（新增「平均 / 日均 / 趋势」分流，只读本地账本 `usage-days`）。
- 2026-12-21：脱敏。`chatter-guard` / `memory-plus` 的 `botUins` 默认值占位 `1000000000`（描述写明本机自行填另一台机器人号），`dfy-state` 的 `ownerQq` 回落占位 `1000000000`，`dfy-state` / `memory-plus` 的 CHANGELOG 与注释里出现的账号号码和昵称改为称呼；全仓 `*.js / *.json / *.md / *.ps1 / *.html / *.mjs / *.cmd / *.txt / *.css` 复扫 0 命中（`dfy-chronicle` 历史素材存量除外）。
- 2026-12-21：版本串统一为 **`0.5.5`**（`resources/app/package.json`、`tools/pack-split.ps1` 默认值、README、启动器示例），按 `0.5.5` 重打核心三包与 16 个单插件包（19 个 zip + `SHA256SUMS.txt`）；本版以**稳定版**发布，tag `v0.5.5`、Release 标 `prerelease=false`，`v0.5.4` 保留作上一稳定版归档。
- 2026-12-21：README 口径同步：目录表文件数改成当前值（内核 517、扩展 134、tools 7、docs 3），插件表与技能表按本版逐个更新版本与说明。

- 2026-12-28：`0.5.6` 维护版从本机 12-21 之后的运行态提取（内核 4 个文件小改 + 插件 8 个文件改动 + `viper-mode` 1.2.6）。**内核**：`search_images` 纳入工具结果放宽名单（一次 6 条不再被砍成 200 字）；提示词补 `lookup_slang` 查群内黑话/梗的用法口径；`electron/main.js` 新增 `manual-stop.flag`（手动停止后不被守护拉起）；`bundled/web-tools/service.js` 图搜改走百度 `acjson` 并为 Bing 结果补标题/来源页。**插件**：`memory-plus` **2.17.0 → 2.17.13**（自动整理按规则回归、自号入整理与 6h 自动刷新、画像去同义与条数上限、身份键守卫、修截断自愈与三处重复消耗）；`bili-video` **1.0.11 → 1.0.14**（转发文案带 B 站热评前 3、带图评论标注、白名单外链接只回标题与热评）；`viper-mode` **1.2.5 → 1.2.6**（开关口令不进本轮/上下文、伪 at 标记清理、红线兜底改改写工具参数）。
- 2026-12-28：脱敏。`memory-plus` 的 `selfUins` / `botUins` 默认值占位 `1000000000`，`chatter-guard` 的 `botUins` 保持占位 `1000000000`；`memory-plus` 的 CHANGELOG、注释与示例里出现的 QQ 号、群号、群友昵称与本地路径改为占位值或泛称；全仓 `*.js / *.json / *.md / *.ps1 / *.html / *.mjs / *.cmd / *.txt / *.css` 复扫 0 命中（`dfy-chronicle` 历史素材存量除外）。
- 2026-12-28：版本串统一为 **`0.5.6`**（`resources/app/package.json`、`tools/pack-split.ps1` 默认值、README、启动器示例），按 `0.5.6` 重打核心三包与 16 个单插件包（19 个 zip + `SHA256SUMS.txt`）；本版以**稳定版**发布，tag `v0.5.6`、Release 标 `prerelease=false`，`v0.5.5` 保留作上一稳定版归档。