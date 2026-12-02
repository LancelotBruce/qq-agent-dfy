# fish-find-chicken 升级日志

群友引用一张图、再发 `/某群友找鸡`，机器人直接反查「这人是谁、账号在哪」并发进群；全程不经过模型、不花 token，常用 SauceNAO 与谷歌 Lens 两个引擎，一般 40–90 秒出结果。除指令本身，这个插件还挂着控制台里的「插件工作进度」面板。

## 1.3.1 · 2026-12-03

代码审查（55 项纯逻辑断言全绿）后修两个低危项：

- **提示词不再双写**。`plugin.json` 的 `prompt.sections` 与 `index.js` 的 `promptSections()` 导出用了同一个 id（`fish-find-chicken-note`），而宿主加载器对这两处是**合并而非按 id 去重**，同一段提示在 system 里出现短版和长版两份，每轮白占 token。删掉 manifest 那份，保留导出的长版（它写清了「带斜杠在进会话前就被拦走、无斜杠要等本轮上下文」的差别）。xhh-post 在 2026-11-23 修的是同一类问题。
- **`available()` 停用时说实话**。`enabled === false` 原来返回 `{ ok: true, reason: '已停用' }`，宿主按 `ok` 判定可用性，控制台会把停用的插件标成「可用」。改成 `ok: false`。功能上不受影响（指令入口有自己的 enabled 检查）。

审查另记录两处知情项，不改：Edge profile 放在 `%TEMP%`（避开插件指纹遍历的代价是系统清理临时目录会丢登录态，重登一次即可）；`oneBotConfig` 读不到配置时兜底 `127.0.0.1:3000`（无人监听，失败即快速返回）。

## 1.3.0 · 2026-12-02（夜间）

主线是「Lens 真正能认人」：匿名跑 Lens 会拿到一堆商品页，登录后才会给原帖。

- **插件现在带谷歌登录态**。给插件用的 Edge 独立 profile（`%TEMP%\qq-agent-fish-find-profile`）用有头窗口人工登录一次，登录态落在 profile 的 `Default\Network\Cookies` 里，之后每次 headless 启动都带着。实测同一张图：匿名 6 条候选、多为商品页；登录后 13–75 条，正确原帖稳定出现在 Lens 排序第一位。密钥是经典 v10/DPAPI 方案，49 条 google/youtube cookie 全部可解密（`SID / HSID / SSID / APISID / SAPISID / __Secure-1PSID / __Secure-3PSID / LSID / OSID` 齐全）。
  - 注：没有直接抓豆包内置浏览器的 cookie —— 那份 `Cookies` 被客户端主进程独占打开，共享读和备份模式都进不去；改走「插件自己登一次」。
- **Lens 不再 45 秒硬超时**：登录态下稳定 8–10 秒出结果，原先 22s→45s 的预算调参只是为了扛匿名慢速，现在不再需要靠它兜底。
- **浏览器引擎一引擎一实例**：每个浏览器引擎跑完立即关掉 Edge。原先复用同一个 page 时，Lens 结束把页面留在「导航中」，紧跟的 Yandex 会在 `Page.navigate` 上挂满 CDP 25 秒超时（实测 lens 6.9s 成功后 yandex 直接 26.8s 失败）。代价是多付 3 秒冷启动。
- **Yandex 回到引擎清单**：顺序为 `lens → yandex → saucenao / tracemoe（并发）→ baidu`。Lens 仍是第一 —— 认人只有它稳定做到，Yandex 给的是商品页和图片站。单轮耗时从约 19 秒变成约 21 秒。
- **图床从 litterbox 换成 tmpfiles**：litterbox 已持续返回 500，上传失败会让 `publicUrl` 变空串，Yandex 去开一个空的 `?url=` 页面然后卡到 CDP 超时。tmpfiles 约 2 秒返回，但它给的是 HTML 落地页，真直链要再解析页面里的 `<img id="img_preview" src>` 才能拿到 `image/jpeg`。litterbox 留作兜底。
- **拿不到公网直链就不再空跑**：上传失败的这一轮直接把 `yandex / bing / google` 从引擎清单里剔除（它们靠 URL 搜；`baidu` 是自己上传本地文件，不受影响），不再白等 25 秒。
- **收敛误报**：没有任何「原图命中 / 多引擎互证」时，只报 Lens 排名第一的那一条。之前会把 `@longtianye`、`@z153868421` 这类同题材的别人一起报出来，等于把别人的号塞给群友。
- **修掉引擎日志静默丢失**：`handleFishCommand` 的函数签名里没有 `onLog`，`if (onLog) onLog(...)` 会抛 ReferenceError 并被 `try/catch` 吞掉，所以引擎明细从来没落过盘。已补参数。
- **面板开关不再重排引擎清单**：`loadBridgeConfig` 原来会按 `useLens / useSaucenao` 两个开关重建 `engines` 列表（顺序被改成 saucenao 在前、tracemoe 消失），改成过滤语义：保留 `config.json` 原顺序，只用开关剔除被关掉的。

已知未做：

- SauceNAO 反复 429（按 IP 限流，非本地可解）；对真人照命中率本来就低。
- 动漫插画命中 Pixiv 作品时，因为「Pixiv 是画作平台、不算本人的号」，最终文案仍会落到「没查到账号」，只在末尾附一个 `最接近的图源：pixiv.net/.../illust_id=…`。要不要改成直接报「出自 Pixiv 作品 X、作者 Y」，待定。

## 1.2.0 · 2026-12-02

- 面板改为「插件工作进度」（原名「插件工作进度」）：左边插件清单、右边任务日志两栏布局，进度与失败原因就地可见，不再挤在一列里滚。
- 上报链路补齐：插件每次开工 / 收工 / 失败都会写一行任务日志，图片反查这类慢任务也能看到「跑了几秒、卡在哪个引擎」。
- 插件自己的提示词段收敛：只保留「这活由插件干、你别插手」一句，删掉与指令重复的说明，减少每轮占用的提示词预算。
- 面板状态灯接 `dfy-state`：某机器人此刻精力 / 心情 / 困意直接显示在值班台顶部。

## 1.1.x 及以前

- 双引擎反查（SauceNAO 查原图、Google Lens 认人）、超 30 秒补一句进度、查不到也回一句的开关已在早期版本落地，历史条目未逐条拆分。
