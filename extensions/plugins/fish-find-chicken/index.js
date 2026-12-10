// 鱼鱼找鸡 · QQ Agent 桥接插件
//
// 把「引用一张图 + /鱼鱼找鸡」接进 QQ Agent：
//   before-context 钩子扫最近消息发现 /鱼鱼找鸡 命令 → 后台 fire-and-forget 调用
//   fish-find-chicken 自带的 OneBot 适配器（handleFishCommand）→ 经 snowluma HTTP
//   接口反查并发结果回群。整条链路不经过 LLM：条件满足必然执行，零 token。
//
// 为什么在钩子里自建 OneBot 客户端而不是依赖注入的 sender：
//   钩子载荷只有公共 skillContext + store，没有 sender/onebot；发消息与 get_msg
//   都直接走 snowluma 的 HTTP API（httpUrl + httpAccessToken），与适配器同源。
//
// 安全边界：
//   · 只处理「最近 20 秒内、以 /鱼鱼找鸡 开头」的群友消息，且按消息 mid 去重；
//   · 不读、不执行任何消息参数里的本地路径（适配器侧默认已封禁 localPathRoot）；
//   · 钩子任何异常都吞掉，绝不影响对话主流程（钩子有 5 秒硬超时，只推后台任务）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 0.5 的兼容垫片：DATA_DIR 由宿主给出（本机实际是 data-v05），
// 不要再自己拼 install/data —— 0.5 后数据目录改名，拼出来的是不存在的路径。
import { DATA_DIR } from '../../src/config.js';
import { handleFishCommand } from './fish-find-chicken/adapters/onebot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.join(HERE, 'fish-find-chicken');

// 指令字面量的唯一真源。2026-12-06 踩过一次：打包上传的敏感词替换把「鱼鱼」批量换掉，
// 指令名跟着被换，群友发的命令完全不匹配、日志里连一行 [cmd] 都不留。出包后核一遍注册行。
const CMD_NAMES = ['鱼鱼找鸡'];
function isFishText(text) {
  const s = String(text ?? '');
  return CMD_NAMES.some((name) => s.includes(name));
}

let warn = () => {};
let progressApi = null; // 宿主下发的统一进度入口，setup 时注入

// 文件日志：业务过程全部落到 <安装目录>\data\logs\fish-find-chicken.log，
// 否则 console.warn 只进控制台、主日志不落盘，出问题无从定位。
const LOG_FILE = path.join(DATA_DIR, 'logs', 'fish-find-chicken.log');
function log(...parts) {
  try {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${parts.join(' ')}\n`);
  } catch { /* 日志失败不影响主流程 */ }
}

export function setup(api) {
  warn = api.warn || (() => {});
  // 宿主的统一进度入口（ctx.progress）：插件只报「走到第几步」，面板由宿主内置面板画。
  // 老宿主没有这个字段时退回旧的 plugin-progress 自写逻辑，不至于连进度都没了。
  progressApi = api.progress ?? null;
  log(`[progress] ${progressApi ? '使用宿主进度通道' : '宿主无进度通道，退回自写 JSON'}`);
  // 0.5 的斜杠指令在消息进模型之前就被 kernel 截走（handleProviderEvent → matchPluginCommand），
  // 命中即 dispatch 并 return，完全不创建会话、不花 token、也不受攒批/档位/冷却影响。
  // 这是「直接调用插件」的唯一干净入口；钩子只留作无斜杠说法的兜底。
  for (const name of CMD_NAMES) {
    try {
      api.registerCommand?.(`/${name}`, onFishCommand);
      log(`[cmd] 已注册指令 /${name}`);
    } catch (error) {
      log('[cmd] 指令注册失败', name, error?.message ?? error);
    }
  }
  // 面板数据通道：面板 iframe 是 sandbox，只能通过 ctx.call 调本插件工具取数。
  try {
    const toolId = api.registerTool?.({
      name: 'panel_api',
      description: '进度条数据：记忆整理 / 音乐转发 / 鱼鱼找鸡 / B站视频转发 / 小黑盒转发的进行中任务与最近记录，附带某机器人状态灯的当前刻度',
      params: { type: 'object', properties: {} },
      scopes: [],
      async handler() {
        // 交给 host 的是 JSON 文本，面板端统一 JSON.parse 解包；这样跨工具传输不会丢字段。
        return { content: JSON.stringify(panelSnapshot()) };
      }
    });
    if (toolId) log('[panel] 已注册数据工具', toolId);
  } catch (error) {
    log('[panel] 数据工具注册失败', error?.message ?? error);
  }
  // 面板已提升为宿主内置（ui/panels/progress，id=progress），此处不再注册插件面板，
  // 否则重启后侧栏会出现两个「进度条」。ui/ 下的旧面板文件保留，仅作回归时的对照。
  log('[panel] 插件面板已停用，进度改由宿主内置面板展示');
}

/** 指令通道的处理器：返回一句话作为即时回执，真正的搜图由后台任务完成并自行发结果。
 *  这里回查存档拿真实 mid —— dispatch 会把命令消息入库（raw_message 换成命令名、
 *  引用段被丢弃），只有 mid 是原样的，靠它 get_msg 才能取回被引用的图片。 */
async function onFishCommand({ chatKey } = {}) {
  const now = Date.now();
  // 控制台的「启用」开关要真的挡在入口上，否则关了也在回话。
  if (loadBridgeConfig().enabled === false) return '鱼鱼找鸡现在是关着的，去控制台把「启用 /鱼鱼找鸡」打开就行。';
  const entry = await recentCommandEntry(chatKey, now);
  if (!entry) return '没找到刚发的那条指令，麻烦重发一次。';
  const mid = String(entry.mid ?? '');
  // 同步去重标记到钩子那条路径，否则钩子会把同一条命令再补跑一次。
  if (Number(entry.id ?? 0) > 0) lastHandledIds.set(chatKey, Number(entry.id));
  if (handledMids.has(mid)) return '已经在找了，别急。';
  markHandled(mid, now);
  log('[cmd] 命中指令', chatKey, `mid=${mid}`, `text=${String(entry.text ?? '').slice(0, 60)}`);
  // 指令路径的即时回执由宿主 ctx.send 发出（会入档，模型也知道），
  // 所以关掉适配器那句「收到，开始找鸡」，避免两条重复。
  void runFishForEntry(entry, chatKey, chatKind(chatKey), { ack: false });
  // 回执按会话类型分文案：私聊里说「发群里」会显得错位。
  return chatKind(chatKey) === 'group' ? '在找了，出结果直接发群里。' : '在找了，出结果直接发你。';
}

/** 宿主控制台里的开关（skills['fish-find-chicken'].settings），留空就用文件默认值。 */
function hostSettings() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8'));
    return cfg?.skills?.['fish-find-chicken']?.settings ?? {};
  } catch {
    return {};
  }
}

/** 配置源：插件目录 config.json 做底稿，宿主控制台的开关覆盖它。
 *  这样在客户端点开关立刻生效，不用再去改文件。 */
function loadBridgeConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'config.json'), 'utf8'));
  } catch (error) {
    warn(`[鱼鱼找鸡] 读配置失败：${error?.message ?? error}`);
  }
  const cfg = { ...file };
  const s = hostSettings();
  if (typeof s.enabled === 'boolean') cfg.enabled = s.enabled;
  if (typeof s.sendOnMiss === 'boolean') cfg.sendOnMiss = s.sendOnMiss;
  if (typeof s.slowNotice === 'boolean') cfg.slowNotice = s.slowNotice;
  if (typeof s.useLens === 'boolean' || typeof s.useSaucenao === 'boolean') {
    // 以前这里是「按两个开关重建列表」，只 push saucenao / lens ——
    // 结果就是面板一保存，tracemoe 之类没开关的引擎全部消失，顺序还被改成 saucenao 在前。
    // 现在改成「过滤器」：保留 config.json 里原本的引擎和顺序（lens 第一），只用开关删掉被关掉的。
    const saved = Array.isArray(file.engines) && file.engines.length ? file.engines : ['lens', 'saucenao', 'tracemoe'];
    const engines = saved.filter((engine) => {
      if (engine === 'saucenao') return s.useSaucenao !== false;
      if (engine === 'lens') return s.useLens !== false;
      return true;
    });
    if (engines.length) cfg.engines = engines;
  }
  return cfg;
}

let oneBotCfg = null;
let oneBotCfgAt = 0;

/** OneBot HTTP 端点：0.5 的实际端口在 config.json 的 onebot 段（本机 63321）；
 *  snowluma.httpUrl 是旧口径（3000，实测无人监听），只作兜底；
 *  协议端若随机分配端口，则从它自己的 onebot_<QQ>.json 里读 httpServers[0]。 */
function oneBotConfig() {
  // 协议端每次重启会重新分配端口（实测 63321 → 65269），所以缓存只留 30 秒，
  // 且调用失败时立刻作废，下一轮重新读宿主配置，避免拿死端口一直失败。
  if (oneBotCfg && Date.now() - oneBotCfgAt < 30000) return oneBotCfg;
  const norm = (url, token) => (url ? { httpUrl: String(url).replace(/\/+$/, ''), token: String(token ?? '') } : null);
  let found = null;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8'));
    found = norm(cfg?.onebot?.httpUrl, cfg?.onebot?.httpAccessToken || cfg?.onebot?.accessToken)
      || norm(cfg?.snowluma?.httpUrl, cfg?.snowluma?.httpAccessToken || cfg?.snowluma?.accessToken);
  } catch (error) {
    warn(`[鱼鱼找鸡] 读宿主配置失败：${error?.message ?? error}`);
  }
  if (!found) {
    try {
      const dir = path.resolve(DATA_DIR, '..', 'protocols', 'SnowLuma', 'config');
      for (const name of fs.readdirSync(dir).filter((n) => /^onebot_\d+\.json$/.test(n))) {
        const body = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        const srv = (body?.networks?.httpServers ?? []).find((s) => s?.enabled && s?.port);
        if (srv) { found = { httpUrl: `http://127.0.0.1:${srv.port}`, token: String(srv.accessToken ?? '') }; break; }
      }
    } catch { /* 目录不存在就算了 */ }
  }
  oneBotCfg = found ?? { httpUrl: 'http://127.0.0.1:3000', token: '' };
  oneBotCfgAt = Date.now();
  return oneBotCfg;
}

/** 与适配器 README 相同的 onebot(action, params) 调用约定。 */
function onebot(action, params) {
  const { httpUrl, token } = oneBotConfig();
  return fetch(`${httpUrl}/${action}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(params)
  }).then((r) => r.json()).catch((error) => {
    oneBotCfg = null; // 连不上就作废缓存的端口/令牌，下轮重读配置
    oneBotCfgAt = 0;
    warn(`[鱼鱼找鸡] OneBot 调用失败 ${action}：${error?.message ?? error}`);
    return { status: 'failed', message: String(error?.message ?? error) };
  });
}

/** 按消息 mid 去重：同一命令 30 秒内只处理一次（与适配器 cooldown 双层保险）。 */
const handledMids = new Map(); // mid -> ts
let hookBootLogged = false; // 首次进入钩子写一行自检，确认 0.5 下钩子确实被调用

// ── 0.5 取消息的两条通道 ──────────────────────────────────────────────
// 0.5 的 before-context 只给 { session, chatKey, triggerEntries }，不再注入 store。
// ① 本批 triggerEntries：命令消息本身触发本轮时就在这里，最省 IO；0.4 下仍走 store。
// ② 存档兜底：store 每次 append 都原子落盘 data/messages/<kind>_<id>.json，
//    读文件即可拿到最新消息，且不会被内存缓存影响。3 秒节流，避免每轮都解析大文件。
const ARCHIVE_DIR = path.join(DATA_DIR, 'messages');
let lastArchiveRead = 0;

function chatKind(chatKey) {
  return /(^|:)group:/.test(String(chatKey)) ? 'group' : 'private';
}

function chatIdOf(chatKey) {
  const m = String(chatKey).match(/(\d+)$/);
  return m ? Number(m[1]) : 0;
}

function fromArchive(chatKey, limit) {
  try {
    // 与 store.js 的 sanitize 一致：非 [a-z0-9_] 一律换成下划线。
    const name = `${String(chatKey).replace(/[^a-zA-Z0-9_]/g, '_')}.json`;
    const raw = fs.readFileSync(path.join(ARCHIVE_DIR, name), 'utf8');
    const body = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed = JSON.parse(body);
    const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
    return messages.slice(-limit);
  } catch {
    return [];
  }
}

/** 命令判定只看两件事：不是自己发的、正文含「鱼鱼找鸡」。
 *  时间窗单独判且必须放宽——0.5 是攒批唤醒（wakeDelayMs=25 秒），
 *  实测命令发出到钩子执行能差 50 秒以上，20 秒窗会把正常命令直接拒掉。 */
const CMD_AGE_MS = 120000;
const lastHandledIds = new Map(); // chatKey -> 已处理的最大本地 id（存档自增 id，天然可比大小）
let lastScanLog = 0;

function isFishMatch(entry) {
  return Boolean(entry) && !entry.self && isFishText(entry?.text);
}

function ageOf(entry, now) {
  const ts = Number(entry?.ts ?? entry?.at ?? entry?.time ?? 0);
  if (!ts) return 0; // 没时间戳就当作刚刚发生，交给 id 去重兜底
  return now - (ts < 1e12 ? ts * 1000 : ts);
}

/** 协议端消息还原成纯文本（array 格式逐段取 text；string 格式去掉 CQ 码）。 */
function textOfMessage(message) {
  if (Array.isArray(message)) {
    return message.map((s) => (s?.type === 'text' ? String(s?.data?.text ?? '') : '')).join('');
  }
  return String(message ?? '').replace(/\[CQ:[a-z_]+[^\]]*\]/gi, '');
}

let botSelfIdCache = '';
function botSelfId() {
  if (botSelfIdCache) return botSelfIdCache;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8'));
    botSelfIdCache = String(cfg?.onebot?.expectedSelfId ?? cfg?.snowluma?.selfId ?? '');
  } catch { /* 读不到就留空，下面按「非自己」判断会失效但不致命 */ }
  return botSelfIdCache;
}

/** 指令消息回查：dispatch 入库时把文本换成了命令名、引用段也丢了，只有 mid 原样，
 *  所以要拿真实 mid。① 直接问协议端最近的群/好友消息——最快，且不受宿主存档刷盘时机
 *  影响（重启后实测存档要晚一拍才可见，会让回查落空）；② 存档兜底。 */
async function recentCommandEntry(chatKey, now, limitMs = 120000) {
  const chatId = chatIdOf(chatKey);
  const kind = chatKind(chatKey);
  if (chatId) {
    try {
      const got = kind === 'group'
        ? await onebot('get_group_msg_history', { group_id: chatId, count: 20 })
        : await onebot('get_friend_msg_history', { user_id: chatId, count: 20 });
      const list = Array.isArray(got?.data?.messages) ? got.data.messages : [];
      const self = botSelfId();
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const m = list[i];
        const mid = String(m?.message_id ?? '');
        if (!mid) continue;
        if (self && String(m?.user_id ?? '') === self) continue;
        const text = textOfMessage(m?.message);
        if (!isFishText(text)) continue;
        const raw = Number(m?.time ?? 0);
        const ts = raw < 1e12 ? raw * 1000 : raw; // 协议端给的是秒
        if (ts && now - ts > limitMs) continue;
        return { id: 0, mid, ts, text, senderId: Number(m?.user_id ?? 0) };
      }
    } catch (error) {
      warn(`[鱼鱼找鸡] 拉最近消息失败：${error?.message ?? error}`);
    }
  }
  const list = fromArchive(chatKey, 12);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const e = list[i];
    if (!e || e.self || !e.mid) continue;
    if (!isFishText(e.text)) continue;
    if (ageOf(e, now) > limitMs) continue;
    return e;
  }
  return null;
}
function markHandled(mid, now) {
  handledMids.set(mid, now);
  if (handledMids.size > 500) {
    const oldest = handledMids.keys().next().value;
    if (oldest !== undefined) handledMids.delete(oldest);
  }
}

// ── 面板状态：进行中任务与最近查询记录（只放内存，重启即清空）────────────
const jobs = new Map(); // mid -> 进行中的任务
const jobHistory = []; // 最近完成的 30 条
// 跨插件进度约定：每个插件把状态写到 data-v05/plugin-progress/<插件id>.json，
// 「插件工作进度」面板统一读这个目录，就不必让面板去碰别的插件的内部状态。
const PROGRESS_DIR = path.join(DATA_DIR, 'plugin-progress');
const SELF_PROGRESS_ID = 'fish-find-chicken';

function writeSelfProgress() {
  try {
    fs.mkdirSync(PROGRESS_DIR, { recursive: true });
    const running = [...jobs.values()].map((job) => ({
      key: job.mid, chatKey: job.chatKey, startedAt: job.startedAt, stage: job.stage, engines: job.engines ?? {}
    }));
    const history = jobHistory.slice(-20).reverse().map((job) => ({
      chatKey: job.chatKey, startedAt: job.startedAt, elapsedMs: job.elapsedMs ?? 0, outcome: job.outcome ?? ''
    }));
    fs.writeFileSync(
      path.join(PROGRESS_DIR, `${SELF_PROGRESS_ID}.json`),
      JSON.stringify({ id: SELF_PROGRESS_ID, name: '鱼鱼找鸡', updatedAt: Date.now(), running, history }),
      'utf8'
    );
  } catch { /* 进度写不进去不影响搜图 */ }
}

// 重启后把上次的历史读回来，面板不至于一片空白（文件里是新的在前，倒过来接在内存里）
try {
  const prev = JSON.parse(fs.readFileSync(path.join(PROGRESS_DIR, `${SELF_PROGRESS_ID}.json`), 'utf8'));
  for (const item of (prev.history ?? []).slice(0, 20).reverse()) jobHistory.push(item);
} catch { /* 首次启动没有历史文件 */ }

// 阶段链只描述「插件的动作顺序」，不描述人看的百分比：面板按「已完成步数 / 总步数」自己算。
// 改这里就等于改面板上看到的步骤，不需要动宿主一行代码。
const FISH_STEPS = ['拉取原图', '上传图床', '识别引擎', '汇总结果', '发送'];
const ENGINE_ALIAS = [
  [/lens/i, 'Lens'],
  [/saucenao|sauce/i, 'SauceNAO'],
  [/trace\s*moe|tracemoe|trace/i, 'TraceMoe'],
];
const engineName = (raw) => ENGINE_ALIAS.find(([re]) => re.test(String(raw)))?.[1] ?? String(raw);
const looksLikeEngine = (text) => /lens|saucenao|sauce|trace/i.test(String(text));

function startJob(entry, chatKey, kind) {
  const job = { mid: String(entry.mid ?? ''), chatKey, kind, startedAt: Date.now(), stage: '拉取原图', engines: {}, note: '', handle: null };
  // Lens 通常 10–30 秒，超过 45 秒面板会打「超出预估」，但不替插件判定失败。
  job.handle = progressApi?.start?.({
    key: job.mid || `fish-${job.startedAt}`,
    chatKey,
    title: '引用图找原图',
    steps: FISH_STEPS,
    etaMs: 45000
  }) ?? null;
  jobs.set(job.mid, job);
  if (!job.handle) writeSelfProgress();
  return job;
}

/** 从适配器的引擎日志里抠出每个引擎的耗时和结果数，面板就能一步步显示进度。 */
function onJobLog(job, line) {
  if (!job) return;
  const clean = String(line ?? '').replace(/^\[鱼鱼找鸡\]\s*/, '');
  const h = job.handle;
  const done = /([a-z0-9]+)\s*完成\s*(\d+)ms[，,]?\s*结果\s*(\d+)\s*条/i.exec(clean);
  if (done) {
    job.engines[done[1]] = { state: 'done', ms: Number(done[2]), count: Number(done[3]) };
    job.stage = `${done[1]} 已返回`;
    if (h) { h.step('识别引擎'); h.child(engineName(done[1]), 'done', { ms: Number(done[2]), note: `${done[3]} 条` }); }
    else writeSelfProgress();
    return;
  }
  const fail = /([a-z0-9]+)\s*失败\s*(\d+)ms/i.exec(clean);
  if (fail) {
    job.engines[fail[1]] = { state: 'fail', ms: Number(fail[2]), count: 0 };
    job.stage = `${fail[1]} 失败`;
    if (h) { h.step('识别引擎'); h.child(engineName(fail[1]), 'fail', { ms: Number(fail[2]) }); }
    else writeSelfProgress();
    return;
  }
  // 阶段词只认这几个：认不出来的一律当作当前阶段的补充说明，绝不凭空推进阶段。
  const stage = /图床|上传|网络图/.test(clean) ? '上传图床'
    : looksLikeEngine(clean) ? '识别引擎'
      : /汇总|合并|去重|择优|排序/.test(clean) ? '汇总结果'
        : /发送|回群|已回|发图/.test(clean) ? '发送' : '';
  job.note = clean.slice(0, 100);
  if (stage) {
    job.stage = stage;
    if (h) h.step(stage, { note: clean.slice(0, 40) });
  } else if (h && looksLikeEngine(clean)) {
    h.child(engineName(clean), 'running');
  }
  if (!h) writeSelfProgress();
}

function finishJob(job, outcome) {
  if (!job) return;
  job.finishedAt = Date.now();
  job.elapsedMs = job.finishedAt - job.startedAt;
  job.outcome = outcome;
  jobs.delete(job.mid);
  jobHistory.push(job);
  if (jobHistory.length > 30) jobHistory.shift();
  const ok = !/出错|中止|拿不到|失败/.test(String(outcome));
  if (job.handle) job.handle.end(outcome || '完成', { ok });
  else writeSelfProgress();
}

/** 读 data-v05/plugin-progress 下各插件写的进度文件，合并成统一视图。 */
function readAllProgress() {
  const list = [];
  try {
    for (const name of fs.readdirSync(PROGRESS_DIR)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      try {
        const body = JSON.parse(fs.readFileSync(path.join(PROGRESS_DIR, name), 'utf8'));
        if (body && body.id) list.push(body);
      } catch { /* 单个文件坏了跳过，不影响其它插件 */ }
    }
  } catch { /* 目录还没建 */ }
  return list;
}

/** 面板快照：所有自报进度的插件的进行中任务与最近记录合并后一起给。 */
function panelSnapshot() {
  const now = Date.now();
  const sources = readAllProgress();
  const running = [];
  const history = [];
  for (const source of sources) {
    const pluginName = source.name || source.id;
    for (const item of Array.isArray(source.running) ? source.running : []) {
      running.push({
        plugin: source.id, pluginName, chatKey: item.chatKey, startedAt: Number(item.startedAt) || 0,
        stage: item.stage || '进行中', engines: item.engines || {},
        elapsedMs: now - (Number(item.startedAt) || now)
      });
    }
    for (const item of Array.isArray(source.history) ? source.history : []) {
      history.push({
        plugin: source.id, pluginName, chatKey: item.chatKey, startedAt: Number(item.startedAt) || 0,
        elapsedMs: Number(item.elapsedMs) || 0, outcome: item.outcome || ''
      });
    }
  }
  running.sort((a, b) => b.startedAt - a.startedAt);
  history.sort((a, b) => b.startedAt - a.startedAt);
  return {
    now,
    engines: loadBridgeConfig().engines ?? [],
    running,
    history: history.slice(0, 24),
    sources: sources.map((s) => ({ id: s.id, name: s.name || s.id, last: s.updatedAt || 0, count: (s.history ?? []).length, state: s.state ?? null })),
  };
}

/**
 * 按 mid 取回那条消息的消息段。
 * 协议端每次重启都会换端口，第一次 get_msg 可能还打在老端口上（fetch failed）；
 * onebot() 内部已经会在失败时作废端口缓存，所以这里重试一次就能自愈。
 * 真碰上协议端不支持 get_msg，再退到「最近群消息历史按 message_id 匹配」。
 */
async function fetchMessageByMid(chatKey, mid) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const got = await onebot('get_msg', { message_id: Number(mid) });
      const data = got?.data ?? got;
      const message = Array.isArray(data?.message) ? data.message : [];
      if (message.length) {
        log('[run] get_msg', `mid=${mid}`, `status=${String(got?.status ?? '?')}`, `segments=${message.length}`, `第${attempt}次`);
        return message;
      }
      log('[run] get_msg 没有消息段', `mid=${mid}`, `第${attempt}次`);
    } catch (error) {
      log('[run] get_msg 失败', `mid=${mid}`, `第${attempt}次`, error?.message ?? error);
    }
    if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  try {
    const [kind, id] = String(chatKey ?? '').split(':');
    const action = kind === 'group' ? 'get_group_msg_history' : 'get_friend_msg_history';
    const params = kind === 'group' ? { group_id: Number(id), count: 20 } : { user_id: Number(id), count: 20 };
    const got = await onebot(action, params);
    const list = got?.data?.messages ?? got?.messages ?? [];
    const hit = list.find((item) => String(item?.message_id ?? item?.real_id ?? '') === String(mid));
    if (hit && Array.isArray(hit.message) && hit.message.length) {
      log('[run] get_msg 不可用，已从消息历史取到', `mid=${mid}`, `segments=${hit.message.length}`);
      return hit.message;
    }
    log('[run] 消息历史里也没找到这条', `mid=${mid}`);
  } catch (error) {
    log('[run] 消息历史兜底失败', error?.message ?? error);
  }
  return null;
}

async function runFishForEntry(entry, chatKey, kind, opts = {}) {
  const mid = String(entry.mid ?? '');
  const chatId = chatIdOf(chatKey);
  const cfg = loadBridgeConfig();
  let slowTimer = null;
  const job = startJob(entry, chatKey, kind);
  let outcome = '';
  try {
    log('[run] 开始', chatKey, `mid=${mid}`);
    // 慢速提示：30 秒还没出结果就先补一句，免得对方以为机器人没反应。
    // 私聊同样要提示：lens 单跑就 9 秒上下，私聊里干等十几秒什么都没发生，很像插件挂了。
    if (cfg.slowNotice !== false && chatId) {
      slowTimer = setTimeout(() => {
        const text = kind === 'group'
          ? '⏳ 还在跑图搜（Lens 偏慢），出结果直接发。'
          : '⏳ 还在跑图搜（Lens 偏慢），出结果就发你。';
        const action = kind === 'group' ? 'send_group_msg' : 'send_private_msg';
        const params = kind === 'group' ? { group_id: chatId, message: text } : { user_id: chatId, message: text };
        void onebot(action, params);
      }, 30000);
    }
    // 用 store 里的 mid 回拉 OneBot 原始消息：还原 reply 段和 image 段，
    // 适配器的 quotedImage 会自己沿着 reply 段去 get_msg 拿被引用的图。
    const message = await fetchMessageByMid(chatKey, entry.mid);
    if (!message?.length) {
      log('[run] 中止：拿不到这条消息的消息段');
      outcome = '拿不到消息';
      return;
    }
    const event = {
      user_id: Number(entry.senderId ?? entry.user_id ?? 0) || 0,
      group_id: kind === 'group' ? chatId : undefined,
      message,
      raw_message: String(entry.text ?? '')
    };
    log('[run] 调用适配器', `raw=${String(event.raw_message).slice(0, 80)}`);
    job.stage = '引擎搜索中';
    const done = await handleFishCommand({ text: event.raw_message, key: chatKey, event, onebot, config: opts.ack === false ? { ackText: false } : {}, cacheFile: path.join(DATA_DIR, 'fish-find-cache.json'), quotaFile: path.join(DATA_DIR, 'fish-find-quota.json'), onLog: (line) => {
      log('[engine]', String(line ?? '').replace(/^\[鱼鱼找鸡\]\s*/, ''));
      try { onJobLog(job, line); } catch { /* 面板进度只是展示用，出错不能连累日志 */ }
    } });
    log('[run] 适配器返回', `handled=${String(done?.handled)}`);
    outcome = done?.handled ? '已发结果' : '未处理';
    if (done?.handled) job.handle?.step('发送', { note: '结果已回群' });
  } catch (error) {
    log('[run] 异常', error?.message ?? error);
    warn(`[鱼鱼找鸡] 后台处理失败：${error?.message ?? error}`);
    outcome = '出错';
  } finally {
    if (slowTimer) clearTimeout(slowTimer); // 结果出来了就别再补进度
    finishJob(job, outcome || '中止');
  }
}

/**
 * before-context 钩子只做一件事：兜住「没写斜杠」的鱼鱼找鸡。
 * 带斜杠的那些早就被命令通道在进会话之前拦走了（dispatchPluginCommand 直接 return，
 * 不进模型、不花 token），钩子再去扫一遍只会重复触发、还会把重启前的旧命令翻出来重跑。
 * 所以这里只扫本批新进来的 triggerEntries，不读 store、不读归档，也不打诊断日志。
 */
export const hooks = {
  'before-context': ({ chatKey, triggerEntries }) => {
    try {
      const cfg = loadBridgeConfig();
      if (cfg.enabled === false || !chatKey) return;
      const list = Array.isArray(triggerEntries) ? triggerEntries : [];
      for (const entry of list) {
        const text = String(entry?.text ?? entry?.raw_message ?? '');
        if (!isFishText(text)) continue;
        // 带斜杠的归命令通道，这里跳过，免得同一条消息跑两遍
        if (CMD_NAMES.some((name) => new RegExp('^\\s*/\\s*' + name).test(text))) continue;
        const mid = String(entry?.mid ?? '');
        if (!mid) continue;
        const now = Date.now();
        const lastTs = handledMids.get(mid);
        if (lastTs && now - lastTs < 1800000) continue;
        markHandled(mid, now);
        log('[hook] 无斜杠兜底命中', chatKey, `mid=${mid}`);
        void runFishForEntry(entry, chatKey, chatKind(chatKey));
      }
    } catch {
      /* 钩子出错绝不影响对话 */
    }
  }
};

export function promptSections() {
  return [{
    id: 'fish-find-chicken-note',
    title: '鱼鱼找鸡',
    priority: 44,
    content: '群友发「/鱼鱼找鸡」并引用一张图时，插件会自动反查这人是哪个 coser、社交账号在哪，并把结果直接发到群里（不经过你、不花 token）。带斜杠的会由插件在消息进会话之前就拦走；不带斜杠的也能跑，但要等你这一轮上下文才触发，所以有机会就提醒对方加斜杠。看到 /鱼鱼找鸡 时你不需要自己执行任何操作，也不要追问、不要假装会，安静等待插件结果即可；只有群友用别的说法求助（认人/找coser/这张图是谁/图里是谁）时，才用普通对话能力回应。'
  }];
}

export function available() {
  try {
    const cfg = loadBridgeConfig();
    // 停用要说实话：宿主按 ok 判定「这个插件可用不可用」，
    // 停用却回 ok:true 会让控制台把它标成可用（指令入口另有 enabled 检查，
    // 所以功能上不会漏拦，只是状态显示会说谎）。
    if (cfg.enabled === false) return { ok: false, reason: '已停用' };
    return { ok: true };
  } catch {
    return { ok: true };
  }
}

export function activate() {}
export function deactivate() {}
export function dispose() {}

export const internals = {
  runFishForEntry,
  loadBridgeConfig,
  oneBotConfig,
  onebot
};
