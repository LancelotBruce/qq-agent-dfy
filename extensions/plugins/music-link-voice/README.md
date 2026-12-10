# 音乐链接转语音（music-link-voice）

群里有人扔一条酷狗 / QQ音乐 / 网易云 / 酷我的歌曲链接，机器人直接把这首歌变成**一条 QQ 语音条**发出来。

## 怎么触发

| 方式 | 说明 |
| --- | --- |
| 直接贴链接 | 自动处理，模型不介入、不花 token（`before-incoming` 钩子直接 `skip`） |
| `/点歌 歌名` | 走 Q音搜索，取第一条直接发语音；搜不到会回一句 |
| `点歌 + 描述` | @机器人说「点歌 天气之子的主题曲」：先用宿主模型认歌（1.5.0），给出歌名歌手 + 一句短评，再搜 Q音 发语音条；描述本身就是干净歌名时免模型直接命中 |
| 模型调工具 `music_voice` | 参数 `link`（分享链接）或 `query`（歌名/歌名+歌手），`pick=0` 只列结果不点 |

支持链接：`y.qq.com/.../songDetail/<songmid>`、`music.163.com/song?id=<id>`、`163cn.tv/<短码>`、`kugou.com/...#hash=<32位>`、`kugou.com/mixsong/<id>.html`、`kuwo.cn/play_detail/<rid>`。

## 内部链路

1. **解析链接拿歌名/歌手**：Q音链接直接取 songmid（不再搜）；网易云取 id 调 `song/detail`；酷狗取 hash 调 `m.kugou.com/app/i/getSongInfo.php`（付费歌也会返回歌名+歌手，只是没有 url）；酷我、短链、酷狗 mixsong 退化成抓页面 `og:title`/`<title>` 再拆「歌名 - 歌手」。
2. **到 Q音配对**：`c.y.qq.com/soso/fcgi-bin/client_search_cp`（免签名，匿名可用），按歌名精确度 + 歌手命中 + 时长接近度打分，把 live/翻唱/伴奏/DJ/片段扣分，分数低于 3 就当没搜到，宁可不发也不发错歌。
3. **取音频**：`u.y.qq.com/cgi-bin/musicu.fcg` 的 `vkey.GetVkeyServer`，先要 `M500<media_mid>.mp3`（320k），拿不到再退 `C400<media_mid>.m4a`（128k）。
   - **匿名只能拿免费歌**；付费歌必须带会员 Cookie（`uin` + `qqmusic_key`）。
4. **发语音条**：`{type:'record', file:'<绝对路径>'}`，协议端自己转 silk。超长被拒时按 整首 → 180 → 120 → 60 → 30 秒逐级退（mp3 按帧边界切，切完仍是合法 mp3）。

## 设置项

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `autoLink` | true | 关掉后链接不再自动处理，只能用 `/点歌` 或工具 |
| `allowSenders` | 空 | 只处理这些 QQ 号的链接，逗号分隔；空=不限 |
| `qqUin` | 空 | 会员账号的 QQ 号（Cookie 里的 uin，可带 `o`） |
| `qqKey` | 空 | 会员 Cookie 里的 `qqmusic_key` |
| `cookie` | 空 | 整条 Cookie，填了就忽略上面两项；带 `psrf_qqrefresh_token` 才有自动续期 |
| `autoRefresh` | true | 撞墙时被动续期（详见下文），没令牌时一个请求都不发 |
| `quality` | 320 | `320`=优先 mp3；`128`=优先 m4a |
| `maxSeconds` | 0 | 0=整首；填数字则从 20% 位置切这么多秒 |
| `caption` | false | 是否在语音前先发一条《歌名》- 歌手 |
| `cooldownSec` | 5 | 同群冷却 |
| `timeoutMs` | 15000 | 单次请求超时 |

## 借来的会员 Cookie 怎么填

1. 用会员号登录网页版 `https://y.qq.com`（**用 QQ 扫码，别用微信扫码**，微信登录的 Cookie 不带刷新令牌）。
2. F12 → Network/网络 → Fetch/XHR 随便点一条 `musicu.fcg` 或 `musics.fcg` 请求 → Request Headers 里复制**整行 Cookie**（里面应含 `uin`、`qqmusic_key`、`qm_keyst`、`psrf_qqrefresh_token`）。
3. 先整行贴进设置里的 `cookie`；只想手拼票据就填 `qqUin=123456789`、`qqKey=<qqmusic_key 的值>`（这种不带令牌，续不了期）。
4. 过期表现：付费歌开始回「没取到音频：会员 Cookie 可能过期」。重新登一次换新值即可。

设置存在 `data/config.json` 的 `skills.music-link-voice.settings`（`.gitignore` 已排除，不会进 git）。

## 被动自动续期（2.7.4）

- **触发**：只在取音频撞墙（`PAYWALL` / `ONLY_PAID` / `NO_VKEY`）时试一次，同一首歌最多重试一次，10 分钟内不重复；没有后台定时器、不主动探活，正常点歌零额外请求。
- **前提**：生效 Cookie 里必须有 `psrf_qqrefresh_token`。没有令牌直接跳过网络请求，只在日志里打一行诊断。
- **落盘**：用户插件没有 `ctx.config.set`，续期后的整条 Cookie 写进插件私有 storage（`data/plugins/music-link-voice/kv.json`）。生效优先级：**storage 续期值 > 面板 `cookie` > 面板 `qqUin`+`qqKey`**。面板仍显示手填的旧串，实际生效的是 storage 里的新票据。
- **手改面板即作废**：续期时会记住当时面板的那串；以后你换了新 Cookie，旧 storage 值立刻失效，不会压住你新填的票据。
- **失败不猜**：换不到 `musickey` 时日志会写 HTTP 状态码 + 响应结构摘要（`{req:{code:num:..., data:{…}}}`，只给字段名和长度，票据不出日志），配合诊断行 `key长 / uin / 续期令牌有无 / 上次320k / 上次续期` 一起看，能区分「字段猜错」和「令牌真失效」。

## 实测记录（2026-12-02）

- 匿名 vkey：免费歌（`payplay=0`）能出 `M500...mp3` 直链；付费歌（如《海阔天空》BEYOND 原版）`purl` 为空 —— 所以会员 Cookie 是硬前提。
- `u.y.qq.com` 匿名搜索全 `sum=0`，只有 `client_search_cp` 可用（已用这条）。
- 酷狗 `getSongInfo` 对所有测试曲目都是 `err=需要付费`、`url` 空，所以酷狗只当「歌名来源」，音频一律走 Q音。
- 语音条实测：`send_private_msg` 带本地 mp3 绝对路径 → `retcode 0`，SnowLuma 正常转 silk。

## 失败时的行为

不会静默失败：拿不到音频会回一句说明（会员 / 无版权 / 超时），不会把错误网页当语音发出去。单文件上限 60MB，非 `audio/*` 的响应直接拒绝。

