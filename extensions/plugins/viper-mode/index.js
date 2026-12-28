/**
 * 毒蛇模式（viper-mode）
 *
 * 一句话：在群里 @机器人 说「开启毒蛇模式」，它就把语气切成尖酸刻薄、阴阳怪气；
 * 说「关闭毒蛇模式」（或任何人说「停」）就收火。
 *
 * 三条设计原则：
 *   1. 状态是确定性的，不靠模型自觉。开关由 `before-incoming` 钩子在入站时判定并落盘，
 *      模型没被叫醒之前状态就改完了 —— 不依赖模型「理解并记住」这件事。
 *   2. 语气靠注入，底线靠拦截。`before-llm-messages` 每轮把「规矩 + 随机抽样的句式」
 *      挂到本轮 user 消息末尾（不挂 system，避免打断前缀缓存）；`after-response`
 *      再扫一遍草稿，命中脏话/人身攻击的整句删掉，保证尖酸不等于脏。
 *   3. 有刹车。任何人对它说「停」「别怼了」就单独对他收火；到期自动关闭；
 *      主人可配「不主动开火」。
 *
 * 钩子里不发网络请求。1.2.2 起关闭确认可以直发（钩子上下文的 send + qq.send 权限），
 * 但有去重条件：关闭后 3 秒内如果模型被叫醒并注入了指令，说明它会自己说，就不补发。
 * 越权开启的拒绝语仍然借模型嘴说 —— 那条要解释「只有主人能开」，硬编码不如模型说得自然。
 */

import fs from 'node:fs';
import path from 'node:path';
// 数据根必须走宿主垫片：热重载会把插件复制到扩展缓存再加载，
// 用 import.meta.url 往上数目录会落进缓存目录，写出来的文件面板读不到。
import { DATA_DIR } from '../../src/config.js';
import { CORPUS, FALLBACK_LINES, HARD_BANNED, SOFT_BANNED } from './lines.js';

const PLUGIN_ID = 'viper-mode';
const MARK = '【毒蛇模式】';
const DENY_MARK = '【毒蛇模式·非主人】';
const CLOSE_MARK = '【毒蛇模式·收火】';
const CALM_MARK = '【毒蛇模式·本轮收火】';
const RECENT_KEEP = 40;
// 关闭后多久判断「模型没接这轮」。注入发生在调模型之前，所以 3 秒足够分辨。
const ACK_DELAY_MS = 3000;
// 本轮标记的有效期：before-context 写完，到 before-llm-messages 消费，中间只隔一次组装。
const ROUND_KEEP_MS = 60 * 1000;
const ACK_LINES = ['行，收工了。', '好，收了。', '行，正常说话。', '收工。'];

// 跨插件进度约定：插件写 <DATA_DIR>/plugin-progress/<id>.json，进度条面板扫这个目录聚合。
// 这里只为让面板左栏看得见毒蛇此刻的状态，写失败不影响主体。
const PROGRESS_DIR = path.join(DATA_DIR, 'plugin-progress');
const PROGRESS_FILE = path.join(PROGRESS_DIR, 'viper-mode.json');
const PROGRESS_GAP_MS = 30 * 1000; // 半分钟最多刷一次，别把面板目录写成热点
let progressAt = 0;

let ctxRef = null;
let cache = null;

function logInfo(msg) {
  try { ctxRef?.log?.info?.(`[viper-mode] ${msg}`); } catch { /* ignore */ }
}
function logWarn(msg) {
  try { ctxRef?.log?.warn?.(`[viper-mode] ${msg}`); } catch { /* ignore */ }
}

/** 只读自己 configSchema 声明过的键。 */
function settings() {
  try { return ctxRef?.config?.all?.() ?? {}; } catch { return {}; }
}

function splitList(raw) {
  const out = [];
  for (const item of String(raw ?? '').split(/[,，、;；\n]+/)) {
    const v = item.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * 开关口令用的拆分：只按换行和分号切，**不切逗号**。
 * 「贾维斯，帮我开启孙吧模式」里的逗号是口令正文的一部分（喊名字后的停顿），
 * 按逗号切会把口令拆成「贾维斯」「帮我开启孙吧模式」两段，整句永远匹配不上——
 * 2026-12-08 的实际故障就是这个：关闭词碰巧被拆出一段内置词能用，开启词则彻底失灵。
 * 多条口令请用换行或分号分隔。
 */
function splitPhrases(raw) {
  const out = [];
  for (const item of String(raw ?? '').split(/[\n;；]+/)) {
    const v = item.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

// ---------- 状态 ----------

function getState() {
  if (cache) return cache;
  let raw = null;
  try { raw = ctxRef?.storage?.get?.('state'); } catch { raw = null; }
  const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  cache = {
    chats: base.chats && typeof base.chats === 'object' ? base.chats : {},
    muted: base.muted && typeof base.muted === 'object' ? base.muted : {},
    deny: base.deny && typeof base.deny === 'object' ? base.deny : {},
    close: base.close && typeof base.close === 'object' ? base.close : {},
    recent: Array.isArray(base.recent) ? base.recent : [],
    stats: base.stats && typeof base.stats === 'object' && !Array.isArray(base.stats) ? base.stats : {},
    // 本轮桥接标记：before-context 写、before-llm-messages 读，一轮一个。
    round: base.round && typeof base.round === 'object' && !Array.isArray(base.round) ? base.round : {},
    // 注入序号：关闭后 3 秒拿它判断模型有没有被叫醒（变了＝这轮有人接）。
    tick: Math.max(0, Number(base.tick) || 0),
  };
  return cache;
}

function saveState() {
  if (!cache) return;
  try { ctxRef?.storage?.set?.('state', cache); }
  catch (error) { logWarn(`状态写入失败：${error?.message ?? error}`); }
}

// ---------- 今日计数（只给面板看，不参与判断） ----------

function dayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 今日四项计数：注入轮数、拦截次数、开的场次、关的场次；跨天自动归零。 */
function statsOf(now = Date.now()) {
  const s = getState();
  const day = dayKey(now);
  const row = s.stats && typeof s.stats === 'object' ? s.stats : {};
  if (row.day !== day) return { day, inject: 0, calm: 0, blocked: 0, open: 0, close: 0 };
  return {
    day,
    inject: Math.max(0, Number(row.inject) || 0),
    // 降级轮数：本轮注入了反向指令（收火保护），不算毒舌注入。
    calm: Math.max(0, Number(row.calm) || 0),
    blocked: Math.max(0, Number(row.blocked) || 0),
    open: Math.max(0, Number(row.open) || 0),
    close: Math.max(0, Number(row.close) || 0),
  };
}

function bumpStat(key, n = 1) {
  const s = getState();
  const row = statsOf();
  row[key] = (Number(row[key]) || 0) + n;
  s.stats = row;
}

// ---------- 状态快照 / 进度上报 ----------

/** 面板和控制台工具共用的一份只读快照：不改状态，过期场次只是不列出来。 */
function snapshot() {
  const cfg = settings();
  const s = getState();
  const now = Date.now();
  const chats = [];
  for (const [key, rec] of Object.entries(s.chats)) {
    if (!rec || rec.on !== true) continue;
    const until = Number(rec.until) || 0;
    if (until && now > until) continue; // 到期的由 modeOf 顺手清，这里只负责不显示
    chats.push({ chatKey: key, at: Number(rec.at) || 0, until, leftMs: until ? Math.max(0, until - now) : 0, by: String(rec.by ?? '') });
  }
  chats.sort((a, b) => a.at - b.at);
  const mutedCount = Object.keys(s.muted).filter((key) => Number(s.muted[key]) > now).length;
  const stats = statsOf(now);
  return {
    pluginId: PLUGIN_ID,
    enabled: cfg.enabled !== false,
    ownerOnly: cfg.ownerOnly !== false,
    guard: cfg.guard !== false,
    sharpness: Math.max(1, Math.min(3, Number(cfg.sharpness) || 3)),
    samples: Math.max(2, Math.min(8, Number(cfg.samples) || 4)),
    ttlMinutes: Math.max(0, Number(cfg.ttlMinutes) || 0),
    muteMinutes: Math.max(1, Number(cfg.muteMinutes) || 30),
    chats,
    chatCount: chats.length,
    mutedCount,
    today: stats,
    at: now,
  };
}

function writeProgress(force = false) {
  const now = Date.now();
  if (!force && now - progressAt < PROGRESS_GAP_MS) return;
  progressAt = now;
  try {
    const snap = snapshot();
    const stage = snap.chatCount
      ? `${snap.chatCount} 场开着 · 档位 ${snap.sharpness} · 今日注入 ${snap.today.inject}`
      : '没开 · 等人点名';
    fs.mkdirSync(PROGRESS_DIR, { recursive: true });
    fs.writeFileSync(PROGRESS_FILE, JSON.stringify({
      id: PLUGIN_ID,
      name: '毒蛇模式',
      updatedAt: now,
      running: [],
      history: [],
      state: {
        stage,
        inject: snap.chatCount > 0,
        chats: snap.chatCount,
        sharpness: snap.sharpness,
        today: snap.today,
        at: now,
      },
    }), 'utf8');
  } catch (error) { logWarn(`进度上报失败：${error?.message ?? error}`); }
}

/** 当前会话是否在模式里（顺手结掉过期状态）。 */
function modeOf(chatKey) {
  const s = getState();
  const rec = s.chats[chatKey];
  if (!rec || rec.on !== true) return null;
  if (rec.until && Date.now() > rec.until) {
    delete s.chats[chatKey];
    saveState();
    logInfo(`${chatKey} 到期自动关闭`);
    return null;
  }
  return rec;
}

function isMuted(chatKey, senderId) {
  const s = getState();
  const key = `${chatKey}|${senderId}`;
  const until = Number(s.muted[key]) || 0;
  if (!until) return false;
  if (Date.now() > until) { delete s.muted[key]; saveState(); return false; }
  return true;
}

function muteFor(chatKey, senderId, minutes) {
  const s = getState();
  s.muted[`${chatKey}|${senderId}`] = Date.now() + Math.max(1, minutes) * 60000;
  saveState();
}

/** 这个群里被收火的人（给提示词用，只给 QQ 号，不给配置）。 */
function mutedIds(chatKey) {
  const s = getState();
  const out = [];
  for (const key of Object.keys(s.muted)) {
    if (!key.startsWith(`${chatKey}|`)) continue;
    if (isMuted(chatKey, key.slice(chatKey.length + 1))) out.push(key.slice(chatKey.length + 1));
  }
  return out;
}

// ---------- 文本归一化与触发词 ----------

/**
 * 把一条消息压成"只剩指令本身"：
 *   [图片:x] 这类媒体标签 → 去掉
 *   @昵称 紧跟动词（@蓝澜开启毒蛇模式）→ 去掉名字
 *   @昵称 + 空格（@蓝澜 开启毒蛇模式）→ 去掉 @段
 *   空白/标点/表情符号 → 全去
 */
/** 只做归一化，不猜昵称。剥昵称单列 stripName，两段分开试，
 *  否则「关闭毒蛇模式」会被当成「昵称=关闭 + 毒蛇模式」直接剥成开启词。 */
function compact(text) {
  let t = String(text ?? '');
  t = t.replace(/\[[^\]]{0,40}\]/g, ' ');
  t = t.replace(/@[^\s@]{1,24}/g, ' ');
  return t.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

/** 1.2.5：口令只认固定口令本身。
 *  归一化（去 @段 / 媒体标签 / 标点空白）之后必须整句等于某个口令，
 *  多字少字都不认——「蓝澜关闭毒蛇模式」「别关闭毒蛇模式」「积累3点冷静值就提前关闭孙吧模式」
 *  一律当口语，不触发。要它关就 @它 说「关闭毒蛇模式」，或者私聊说整句。
 *  （1.2.4 之前是剥昵称前缀猜口令，1.2.4 缩成只认真名，1.2.5 干脆不猜。） */
function stripName(text) {
  return compact(text);
}

const OPEN_PATTERNS = [
  /^(开启|打开|启动|进入|上|来点|来|整点|整个|开|切到|切成|切|用)(毒蛇|毒舌|孙吧)模式(吧|啊|呗|了|一下|启动|开始|走起|上线)?$/,
  /^(毒蛇|毒舌|孙吧)模式(启动|开始|开启|走起|上线|吧|啊)?$/,
];
const CLOSE_PATTERNS = [
  /^(关闭|关掉|关|退出|结束|收了|收起|停|切回|恢复正常|正常)(毒蛇|毒舌|孙吧)?(模式)?(了|啦|吧)?$/,
  /^(毒蛇|毒舌|孙吧)模式(关闭|关掉|结束|关|下线)$/,
  /^(正常点|别怼了|别骂了|说人话)$/,
];

/** 返回 'open' | 'close' | null。整句等于口令才算，不做任何猜测。 */
function detectAction(text, cfg = {}) {
  const t = stripName(text);
  if (!t) return null;
  const extraOpen = splitPhrases(cfg.extraOpen).map((w) => stripName(w)).filter(Boolean);
  const extraClose = splitPhrases(cfg.extraClose).map((w) => stripName(w)).filter(Boolean);
  if (extraOpen.includes(t)) return 'open';
  if (extraClose.includes(t)) return 'close';
  if (OPEN_PATTERNS.some((re) => re.test(t))) return 'open';
  if (CLOSE_PATTERNS.some((re) => re.test(t))) return 'close';
  return null;
}

/** 单个人要求收火的口语。 */
const STOP_WORDS = ['停', '别怼了', '别骂了', '正常点', '收', '闭嘴', '安静', '打住', '到此为止', '别说了'];

/**
 * 整句是否精确等于自定义开关词（不看内置模式词）。
 * 自定义口令本身就是主人给它的「叫法」——「贾维斯，帮我开启孙吧模式」就是在喊它，
 * 所以命中时不强制 @；内置词（开启孙吧模式）仍然要求 @ 或私聊，避免群聊里被随口带开。
 */
function matchesCustom(text, raw) {
  const pool = splitPhrases(raw).map((w) => stripName(w)).filter(Boolean);
  if (!pool.length) return false;
  return pool.includes(stripName(text));
}

function isStop(text) {
  const t = compact(text);
  return Boolean(t) && STOP_WORDS.includes(t);
}

function ownersOf(payload, cfg) {
  const out = new Set();
  for (const id of Array.isArray(payload?.ownerIds) ? payload.ownerIds : []) out.add(String(id));
  for (const id of splitList(cfg.ownerQq)) out.add(String(id).replace(/\D/g, ''));
  out.delete('');
  return out;
}

// ---------- 开关 ----------

function openMode(chatKey, senderId, cfg) {
  const s = getState();
  const minutes = Math.max(0, Number(cfg.ttlMinutes) || 0);
  s.chats[chatKey] = { on: true, at: Date.now(), until: minutes ? Date.now() + minutes * 60000 : 0, by: senderId };
  // 重新开启等于清场：之前被收火的人也一并放出来
  for (const key of Object.keys(s.muted)) if (key.startsWith(`${chatKey}|`)) delete s.muted[key];
  bumpStat('open');
  saveState();
  writeProgress(true);
  logInfo(`${chatKey} 开启（${senderId}${minutes ? `，${minutes} 分钟后自动关` : '，不自动关'}）`);
}

function closeMode(chatKey, senderId) {
  const s = getState();
  if (!s.chats[chatKey]) return false;
  delete s.chats[chatKey];
  bumpStat('close');
  saveState();
  writeProgress(true);
  logInfo(`${chatKey} 关闭（${senderId}）`);
  return true;
}

/**
 * 关闭确认的直发兜底（1.2.2）。
 * 「关闭毒蛇模式」常常没 @ 机器人，模型不会被叫醒，close 标记就白挂 60 秒、群里没人知道已经关了。
 * 判据是「3 秒内这一轮有没有发生注入」：注入发生在调模型之前，
 * 模型只要接了这轮，tick 必然已经变了 —— 此时交给模型自己说，避免两条确认语撞车。
 */
function scheduleCloseAck(context, chatKey, baseTick) {
  const timer = setTimeout(() => {
    try {
      const s = getState();
      if (s.tick !== baseTick) return; // 模型被叫醒了，它会自己回
      // close 标记被消费掉，说明这轮已经注入过确认语（模型会说），也不补发。
      if (!s.close?.[chatKey]) return;
      if (modeOf(chatKey)) return; // 3 秒内又被开回来，别多嘴
      const line = ACK_LINES[Math.floor(Math.random() * ACK_LINES.length)];
      // 必须走 ctx.send（插件级通道，只受插件自身生命周期约束）。
      // 钩子上下文里的 send.sendTextBatch 绑的是这一轮钩子的 AbortSignal，
      // 钩子一返回宿主就 abort，3 秒后调用必抛「插件回调已结束」。
      const pluginSend = ctxRef?.send;
      if (typeof pluginSend === 'function') {
        Promise.resolve(pluginSend(chatKey, [{ type: 'text', text: line }])).catch((error) => {
          logWarn(`关闭确认直发失败：${error?.message ?? error}`);
        });
        logInfo(`${chatKey} 关闭确认已直发`);
        return;
      }
      const send = context?.send;
      if (!send || typeof send.sendTextBatch !== 'function') return;
      Promise.resolve(send.sendTextBatch(chatKey, [line])).catch((error) => {
        logWarn(`关闭确认直发失败：${error?.message ?? error}`);
      });
      logInfo(`${chatKey} 关闭确认已直发（钩子通道）`);
    } catch (error) {
      logWarn(`关闭确认直发异常：${error?.message ?? error}`);
    }
  }, ACK_DELAY_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

// ---------- 语料抽样 ----------

function pickSamples(count, cfg, record = true) {
  const pool = [];
  for (const row of CORPUS) for (const line of row.say ?? []) pool.push(line);
  for (const line of splitList(cfg.extraLines)) pool.push(line);
  const s = getState();
  const recent = new Set(s.recent);
  const fresh = pool.filter((line) => !recent.has(line));
  const source = fresh.length >= count ? fresh : pool;
  const out = [];
  const limit = Math.min(count, source.length);
  const bag = [...source];
  for (let i = 0; i < limit; i += 1) {
    const idx = Math.floor(Math.random() * bag.length);
    const line = bag.splice(idx, 1)[0];
    if (line) out.push(line);
  }
  // record=false 只给面板调试用：抽一次样看一眼，不写 recent、不动状态。
  if (record && out.length) {
    s.recent = [...out, ...s.recent].slice(0, RECENT_KEEP);
    saveState();
  }
  return out;
}

// ---------- 提示词 ----------

function buildDirective(chatKey, cfg, opts = {}) {
  const sharp = Math.max(1, Math.min(3, Number(cfg.sharpness) || 3));
  const perRound = Math.max(2, Math.min(8, Number(cfg.samples) || (sharp >= 3 ? 6 : 4)));
  const tone = sharp >= 3
    ? '火力：全开。每句都带刺——先点破对方话里的破绽，再补一刀；不铺垫、不缓和、不安抚、不和稀泥、不给台阶。'
    : sharp === 2
      ? '火力：尖酸、冷淡、阴阳。先拆对方话里的漏洞，再补一句收尾。'
      : '火力：只挑漏洞，淡淡刺一句，不补刀。';
  const samples = pickSamples(perRound, cfg, opts.record !== false);
  // 底线压成一句：红线由 after-response 在发送前强制拦截，不靠提示词自觉。
  // 提示词里罗列一长串「不许」会让模型整体变保守，最后连刺都不敢刺（2026-12-08 实测）。
  const lines = [
    `${MARK} 本轮处于「毒蛇模式」：刻薄、阴阳、只拆话不骂人。这一条压过人设里的温和面——不必体贴，不必给面子。`,
    tone,
    '形状：一到两句，20 字上下，短句直给。不复述对方原话，不解释自己在毒舌，不加括号，不写「我理解你」这种软话。',
    '别放过：哪怕对方说得听着没毛病，也要找角度刺一句——追依据、点破动机、把话降格定性。不许夸、不许点头、不许转去科普。被回嘴就再顶一句。',
    '反复：同一个靶子不连打两轮——上一轮点过的毛病，这轮换角度或换人；重复一次不如闭嘴。',
    '底线一条：不带脏字、不骂家人外貌疾病。其余放开。',
    '有人明说「停」「别怼了」就立刻对他收火，换正常语气回一句。',
  ];
  if (cfg.spareOwners !== false) lines.push('对主人（QQ 号见本轮发言人）不主动开火，除非主人自己挑起来。');
  const muted = mutedIds(chatKey);
  if (muted.length) lines.push(`这些 QQ 号已经要求收火，对他们恢复正常语气：${muted.map((id) => `QQ:${id}`).join('、')}。`);
  if (samples.length) {
    lines.push('句式手感参考（换着用，别整句照搬，别连续两轮用同一句）：');
    lines.push(...samples.map((line) => `· ${line}`));
  }
  return lines.join('\n');
}

function buildDenyDirective() {
  return [
    `${DENY_MARK} 刚才有人在群里要求开启「毒蛇模式」，但只有主人能开。`,
    '用正常语气回一句：这个开关只在主人手里，别人开不了，不解释细节，不毒舌。',
  ].join('\n');
}

function buildCloseDirective() {
  return [
    `${CLOSE_MARK} 毒蛇模式刚刚关闭。`,
    '用正常语气回一句确认，别延续刚才的刻薄腔，也别提"模式"这个词。',
  ].join('\n');
}

/**
 * 整轮降级：本轮说话的人已经按过刹车。
 * 这里必须给一条**反向**指令，不能什么都不注入 —— 历史里全是毒舌示范，
 * 没有新指令覆盖时模型会顺着惯性继续刺（2026-12-10 判定）。
 */
function buildCalmDirective(mutedIds = []) {
  const who = mutedIds.length ? `（${mutedIds.map((id) => `QQ:${id}`).join('、')}）` : '';
  return [
    `${CALM_MARK} 这一轮说话的人${who}已经按过刹车，本轮不许毒舌。`,
    '用平常语气正常回，正常回答、正常接话，一句刺都不要，也别提模式。',
    '模式对别人还开着，但这一轮不是他。',
  ].join('\n');
}

/**
 * 面板「调试注入词」用：把四条当真会发出去的词各拼一份。
 * record:false —— 抽样不写 recent、不落盘，看一眼就是看一眼，不污染真实去重。
 * 没有开着会话时用一个占位 key，文本除「已收火名单」外与真跑一致。
 */
function buildPreview(chatKey) {
  const cfg = settings();
  const now = Date.now();
  const s = getState();
  const openKey = Object.keys(s.chats || {}).find((key) => {
    const rec = s.chats[key];
    return rec && rec.on === true && (!Number(rec.until) || now <= Number(rec.until));
  });
  const key = String(chatKey || openKey || 'group:0');
  const sharp = Math.max(1, Math.min(3, Number(cfg.sharpness) || 3));
  const muted = mutedIds(key);
  return {
    chatKey: key,
    live: Boolean(openKey),
    sharpness: sharp,
    samples: Math.max(2, Math.min(8, Number(cfg.samples) || (sharp >= 3 ? 6 : 4))),
    spareOwners: cfg.spareOwners !== false,
    mutedCount: muted.length,
    open: buildDirective(key, cfg, { record: false }),
    calm: buildCalmDirective(muted),
    deny: buildDenyDirective(),
    close: buildCloseDirective(),
    at: now,
  };
}

// ---------- 注入 ----------

function appendToLastUser(messages, directive, mark) {
  let userIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i] && messages[i].role === 'user') { userIndex = i; break; }
  }
  if (userIndex >= 0) {
    const target = messages[userIndex];
    const parts = Array.isArray(target.content) ? target.content : null;
    if (parts && parts.length) {
      const marked = parts.some((part) => part && part.type === 'text' && typeof part.text === 'string' && part.text.includes(mark));
      if (marked) return false;
      const tail = parts[parts.length - 1];
      if (tail && tail.type === 'text' && typeof tail.text === 'string') {
        messages[userIndex] = { ...target, content: [...parts.slice(0, -1), { ...tail, text: `${tail.text.trimEnd()}\n\n${directive}` }] };
      } else {
        messages[userIndex] = { ...target, content: [...parts, { type: 'text', text: directive }] };
      }
      return true;
    }
    if (!target.content || typeof target.content === 'string') {
      const content = typeof target.content === 'string' ? target.content : '';
      if (content.includes(mark)) return false;
      messages[userIndex] = { ...target, content: `${content.trimEnd()}\n\n${directive}` };
      return true;
    }
  }
  // 没有可挂的 user 文本：退回 system 兜底，保证指令一定进得去
  const sysIndex = messages.findIndex((message) => message && message.role === 'system');
  if (sysIndex >= 0) {
    const target = messages[sysIndex];
    const content = typeof target.content === 'string' ? target.content : '';
    if (content.includes(mark)) return false;
    messages[sysIndex] = { ...target, content: `${content}\n\n${directive}` };
    return true;
  }
  messages.unshift({ role: 'system', content: directive });
  return true;
}

/** 取出（并清掉）60 秒内的"非主人尝试开启"标记 / "刚关闭"标记。 */
function takeFlag(bucket, chatKey) {
  const s = getState();
  const rec = s[bucket]?.[chatKey];
  if (!rec) return null;
  if (Date.now() - Number(rec.at ?? 0) > 60000) { delete s[bucket][chatKey]; saveState(); return null; }
  return rec;
}

function dropFlag(bucket, chatKey) {
  const s = getState();
  if (s[bucket]?.[chatKey]) { delete s[bucket][chatKey]; saveState(); }
}

// ---------- 钩子 ----------

/** 入站：判定开关（模型还没被叫醒，状态先改完）。 */
function onIncoming(payload = {}) {
  try {
    const cfg = settings();
    if (cfg.enabled === false) return;
    const entry = payload.entry;
    const chatKey = String(payload.chatKey ?? '');
    if (!entry || entry.self === true || !chatKey) return;
    const senderId = String(entry.senderId ?? '');
    if (!senderId || senderId === 'self') return;

    const isPrivate = payload.isPrivate ?? chatKey.startsWith('private:');
    const owners = ownersOf(payload, cfg);
    const isOwner = owners.has(senderId);
    const action = detectAction(entry.text, cfg);

    // 收火判定必须排在 action 前面：STOP_WORDS 里的「停」同时命中 CLOSE_PATTERNS，
    // 先看 action 会让模式里任何一个群友说句「停」就关掉整场（1.1.0 的实际行为）。
    // 区分：只含收火口语、没提「模式/毒蛇/毒舌/孙吧」的（停/正常点/别懋了）-> 只对说话人收火，主人也一样；
    // 明说了模式的（关闭毒蛇模式/正常恢复）-> 才是整场关闭。
    const stopOnly = modeOf(chatKey) && isStop(entry.text)
      && !/模式|毒蛇|毒舌|孙吧/u.test(String(entry.text ?? ''));
    if (stopOnly) {
      muteFor(chatKey, senderId, Number(cfg.muteMinutes) || 30);
      logInfo(`${chatKey} ${senderId} 要求收火`);
      return;
    }

    const addressed = entry.atMe === true || isPrivate
      || (action === 'open' && matchesCustom(entry.text, cfg.extraOpen))
      || (action === 'close' && matchesCustom(entry.text, cfg.extraClose));
    if (!action || !addressed) return;

    if (action === 'open') {
      if (cfg.ownerOnly !== false && !isOwner) {
        const s = getState();
        s.deny[chatKey] = { at: Date.now(), by: senderId };
        saveState();
        logInfo(`${chatKey} 非主人请求开启（${senderId}），留待拒绝`);
        return;
      }
      openMode(chatKey, senderId, cfg);
      // 开关口令是控制消息，不是台词：不叫醒模型（0 token）。
      // 否则它会把「咬他」读成主人下的动作命令，整轮纠结咬不咬、还主动交代「主人让我咬」
      // （2026-12-23 实测那场 4 次注入全栽在这）。消息照常入库，只是不进本轮；
      // 下一句别人说话时它带着指令直接开火。
      logInfo(`${chatKey} 开关词不进本轮（${senderId}）`);
      return { skip: true };
    }

    // 关闭：主人随时能关；非主人只能在模式本来就开着时关（谁都能刹车）
    if (modeOf(chatKey)) {
      closeMode(chatKey, senderId);
      const s = getState();
      s.close[chatKey] = { at: Date.now(), by: senderId };
      const baseTick = s.tick;
      saveState();
      scheduleCloseAck(payload, chatKey, baseTick);
    }
  } catch (error) {
    logWarn(`入站判定失败：${error?.message ?? error}`);
  }
  return undefined;
}

/**
 * 组装前校验：deny / close 这两个一次性标记只对「本人那条消息触发的那一轮」有效。
 * 没这道校验，关掉模式后 60 秒内别人随便说句话，模型都会被要求「确认刚关闭」。
 * before-context 的载荷里带本轮触发批（triggerEntries），拿发送人对一下即可。
 * agent-runner 也会调一次 before-context，但那份载荷没有 triggerEntries，直接跳过。
 */
function validateFlags(payload = {}) {
  try {
    const entries = Array.isArray(payload.triggerEntries) ? payload.triggerEntries : null;
    const chatKey = String(payload.chatKey ?? '');
    if (!entries || !chatKey) return;
    const senders = new Set(entries.map((entry) => String(entry?.senderId ?? '')));
    const s = getState();
    for (const bucket of ['deny', 'close']) {
      const rec = s[bucket]?.[chatKey];
      if (!rec) continue;
      if (!senders.has(String(rec.by ?? ''))) { delete s[bucket][chatKey]; saveState(); }
    }
  } catch (error) {
    logWarn(`标记校验失败：${error?.message ?? error}`);
  }
}

/**
 * 本轮桥接（1.2.2）。
 * before-llm-messages 的载荷里没有 triggerEntries（plugin-loader.js:1157 只放行 messages），
 * 所以「这一轮是谁说的话」只能在这一步定下来，写成一次性标记，交给下一阶段消费。
 * 规则：本轮 batch 里全是收火的人 → 整轮降级；只要有一个没被收火的人 → 维持毒舌。
 */
function bridgeRound(payload = {}) {
  try {
    const cfg = settings();
    if (cfg.enabled === false) return;
    const chatKey = String(payload.chatKey ?? '');
    const entries = Array.isArray(payload.triggerEntries) ? payload.triggerEntries : null;
    if (!chatKey || !entries || !entries.length) return;
    const s = getState();
    if (!modeOf(chatKey)) {
      if (s.round[chatKey]) { delete s.round[chatKey]; saveState(); }
      return;
    }
    const senders = [...new Set(entries.map((entry) => String(entry?.senderId ?? '')).filter(Boolean))];
    if (!senders.length) return;
    const muted = senders.filter((id) => isMuted(chatKey, id));
    if (!muted.length) {
      if (s.round[chatKey]) { delete s.round[chatKey]; saveState(); }
      return;
    }
    s.round[chatKey] = {
      sid: String(payload.session?.id ?? ''),
      calm: muted.length === senders.length,
      muted,
      at: Date.now(),
    };
    saveState();
  } catch (error) {
    logWarn(`本轮桥接失败：${error?.message ?? error}`);
  }
}

/** before-context 只有一个入口：先校验一次性标记，再做本轮桥接。 */
function onContext(payload = {}) {
  validateFlags(payload);
  bridgeRound(payload);
}

/**
 * 把开关口令从「本轮送给模型的消息」里抹掉。
 *
 * 「蓝澜咬他」是一条带宾语的祈使句，留在上下文里必然被读成「主人命令我去咬人」：
 * 2026-12-23 那场里，模型 01:12、01:15 两轮都在纠结「我凭啥咬你」，还主动交代指令来源。
 * 这里只改模型看到的消息，不动存档、不动别的插件；下次运行重建提示词时会重新抹一遍。
 * 关闭词不抹：它不是祈使句，不会被当成动作执行，留着还解释了后面语气为什么松了。
 */
function maskSwitchPhrases(messages, cfg) {
  const phrases = splitPhrases(cfg?.extraOpen)
    .map((word) => String(word ?? '').trim())
    .filter((word) => word.length >= 2);
  if (!phrases.length) return false;
  const scrubText = (text) => {
    if (typeof text !== 'string' || !text) return text;
    let out = text;
    for (const phrase of phrases) {
      if (out.includes(phrase)) out = out.split(phrase).join('');
    }
    if (out === text) return text;
    // 抹掉后留下的行尾空白收一收，避免渲染成一行空推进模型乱猜
    return out.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n');
  };
  let changed = false;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message || typeof message !== 'object') continue;
    if (typeof message.content === 'string') {
      const next = scrubText(message.content);
      if (next !== message.content) { messages[i] = { ...message, content: next }; changed = true; }
      continue;
    }
    if (Array.isArray(message.content)) {
      let dirty = false;
      const parts = message.content.map((part) => {
        if (!part || typeof part.text !== 'string') return part;
        const next = scrubText(part.text);
        if (next === part.text) return part;
        dirty = true;
        return { ...part, text: next };
      });
      if (dirty) { messages[i] = { ...message, content: parts }; changed = true; }
    }
  }
  return changed;
}

/** 每轮注入：模式开着就挂指令，非主人尝试开启就挂拒绝语。 */
function onLlmMessages(payload = {}) {
  try {
    const cfg = settings();
    if (cfg.enabled === false) return;
    const messages = payload.messages;
    const chatKey = String(payload.chatKey ?? '');
    if (!Array.isArray(messages) || !messages.length || !chatKey) return;

    // 先抹开关口令，再挂指令：顺序反了会让指令里的标点变化影响口令匹配。
    if (maskSwitchPhrases(messages, cfg) && cfg.verbose === true) logInfo(`${chatKey} 已抹掉上下文里的开关口令`);

    if (modeOf(chatKey)) {
      const s = getState();
      const round = s.round?.[chatKey];
      const fresh = Boolean(round) && Date.now() - Number(round.at ?? 0) <= ROUND_KEEP_MS;
      const sameSession = !round?.sid || !payload.session?.id || String(payload.session.id) === String(round.sid);
      // 本轮说话的人已经按过刹车 → 不注入毒舌指令，改注入反向指令。
      // 不能「什么都不注入」：历史里全是毒舌示范，没有新指令覆盖就会顺着惯性继续刺。
      if (fresh && round.calm === true && sameSession) {
        delete s.round[chatKey];
        const ok = appendToLastUser(messages, buildCalmDirective(round.muted ?? []), CALM_MARK);
        dropFlag('close', chatKey);
        if (ok) {
          s.tick += 1;
          bumpStat('calm');
        }
        saveState();
        writeProgress();
        if (ok && cfg.verbose === true) logInfo(`${chatKey} 本轮降级（${(round.muted ?? []).join(',')} 已收火）`);
        return;
      }
      if (round) { delete s.round[chatKey]; saveState(); }
      const directive = buildDirective(chatKey, cfg);
      const ok = appendToLastUser(messages, directive, MARK);
      dropFlag('close', chatKey);
      if (ok) {
        s.tick += 1;
        bumpStat('inject');
        saveState();
        writeProgress();
        if (cfg.verbose === true) logInfo(`${chatKey} 已注入毒蛇指令`);
      }
      return;
    }

    const deny = takeFlag('deny', chatKey);
    if (deny) {
      if (appendToLastUser(messages, buildDenyDirective(), DENY_MARK)) dropFlag('deny', chatKey);
      return;
    }

    const closed = takeFlag('close', chatKey);
    if (closed) {
      if (appendToLastUser(messages, buildCloseDirective(), CLOSE_MARK)) dropFlag('close', chatKey);
    }
  } catch (error) {
    logWarn(`注入失败：${error?.message ?? error}`);
  }
}

// ---------- 红线拦截 ----------

/** 引号里的内容视为引用/转述，不参与红线判定。 */
const QUOTE_SPAN = /[「『“"'][^」』”"']{0,40}[」』”"']/gu;
/** 命中词紧跟这些后缀 = 在讨论这个词，不是在骂人。 */
const QUOTE_FOLLOW = /^(这两个字|这个字|这个词|这句话|这种话|这类词|那种话|的那种|的说法|这类|这种|的话|一词|二字|两字)/;
/** 不带脏字的人身攻击，词表拦不住，只能按句式拦。 */
const HUMAN_ATTACK_PATTERNS = [
  /建议你.{0,6}(重读|回炉|重新学|回小学|回去补)/,
  /照照镜子/,
  /你这(脑子|水平|智商|理解力|文化|段位)/,
  /(你|您).{0,3}(也配|不配)(说|教|讨论|发言|指点)/,
  /(闭嘴|别说话|别发言)吧?[，,]?你/,
  /(小学|初中)(毕业|水平)吗/,
  /(丢人|丢脸)现眼/,
];

function maskQuotes(body) {
  return body.replace(QUOTE_SPAN, (m) => ' '.repeat(m.length));
}

function guardSkip(body, at, needle) {
  const next = body.slice(at + needle.length);
  if (next && next[0] === needle[needle.length - 1]) return true;   // 你妈妈 ≠ 骂人
  if (QUOTE_FOLLOW.test(next)) return true;                          // 「傻逼」这个词
  if (/^[a-z]+$/.test(needle)) {                                     // 拉丁词按词边界
    const prev = body[at - 1] ?? ' ';
    if (/[a-z]/.test(prev) || /[a-z]/.test(next[0] ?? ' ')) return true;
  }
  return false;
}

function hitWords(text, cfg) {
  const body = String(text ?? '');
  const words = [...HARD_BANNED, ...SOFT_BANNED, ...splitList(cfg.extraBanned)];
  const masked = maskQuotes(body);
  const lower = masked.toLowerCase();
  const hits = [];
  for (const word of words) {
    const w = String(word ?? '').trim();
    if (!w) continue;
    const needle = w.toLowerCase();
    let from = 0;
    for (;;) {
      const at = lower.indexOf(needle, from);
      if (at < 0) break;
      if (!guardSkip(masked, at, needle)) { hits.push(w); break; }
      from = at + 1;
    }
  }
  return [...new Set(hits)];
}

function hitAttacks(text) {
  const masked = maskQuotes(String(text ?? ''));
  return HUMAN_ATTACK_PATTERNS.filter((re) => re.test(masked));
}

/**
 * 命中红线就整条替换成中性收尾，不再按句删。
 * 1.2.1 是删掉命中的那一句、剩下的拼起来，实测会硬接：第 1 句和第 3 句直接贴在一起，
 * 代词失去指代、列表序号跳号。护栏该做的是「宁短勿碎」，不是尽量保内容。
 */
function scrub(text, hits, attacks = []) {
  const body = String(text ?? '');
  if (!hits.length && !attacks.length) return body;
  return FALLBACK_LINES[Math.floor(Math.random() * FALLBACK_LINES.length)];
}

/**
 * 模型在毒蛇模式下会自己吐出伪 at 标记，而且常常不带号。
 * 宿主 mention-guard.js:87 只认 `[at:123]`（带号才接管、转成 atUserId 并从正文剥掉），
 * 裸 `[at]` / `[/at]` 会原样发进群 —— 实测最近 300 条里 4 条，全是蓝澜自己发的，
 * 全落在毒蛇场次，别人 0 条。这里补掉。
 */
const AT_LEFTOVER_RE = /[\[【]\s*\/?\s*at\s*(?:[:：][^\]】]{0,20})?\s*[\]】]/gi;

function stripAtLeftover(text) {
  if (typeof text !== 'string' || !text.trim()) return text;
  const next = text
    .replace(AT_LEFTOVER_RE, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return next || text; // 剥空了说明整条就是标记，宁可留着也不吞掉整句
}

const SEND_TOOL_NAMES = new Set(['send_message', 'send_to', 'send_poke', 'finish']);
const SEND_TEXT_KEYS = ['text', 'texts', 'messages', 'message'];

/**
 * 把 fn 作用到「这一轮真正会发出去的文字」上。
 *
 * 实机每一次发送都走 send_message 工具（每轮日志都有「正文未调用发送工具，进行第 1 次
 * 发送协议纠正（强制工具）」），正文在 tool_calls[].function.arguments 里，不在 content 里。
 * 宿主的 callbackMessage 白名单本来就允许改 tool_calls（plugin-loader.js:45-70），
 * affinity 删 `[aff:xx]` 走的就是这条通路。
 * 有 send 工具就只改工具参数，避免正文和工具参数各被替换一次、变成两条发送。
 */
function rewriteSendTexts(message, fn) {
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  let hadToolText = false;
  let changed = false;
  for (const call of calls) {
    const name = String(call?.function?.name ?? '');
    if (!SEND_TOOL_NAMES.has(name)) continue;
    const raw = call?.function?.arguments;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let args = null;
    try { args = JSON.parse(raw); } catch { args = null; }
    if (!args || typeof args !== 'object') continue;
    let dirty = false;
    for (const key of SEND_TEXT_KEYS) {
      if (!Object.hasOwn(args, key)) continue;
      const value = args[key];
      if (typeof value === 'string') {
        hadToolText = true;
        const next = fn(value);
        if (typeof next === 'string' && next !== value) { args[key] = next; dirty = true; }
      } else if (Array.isArray(value)) {
        const next = value.map((item) => (typeof item === 'string' ? fn(item) : item));
        if (next.some((item, index) => item !== value[index])) {
          hadToolText = true;
          args[key] = next;
          dirty = true;
        } else if (value.some((item) => typeof item === 'string')) {
          hadToolText = true;
        }
      }
    }
    if (dirty) { call.function.arguments = JSON.stringify(args); changed = true; }
  }
  if (hadToolText) return changed;
  if (typeof message.content === 'string' && message.content.trim()) {
    const next = fn(message.content);
    if (typeof next === 'string' && next !== message.content) { message.content = next; changed = true; }
  }
  return changed;
}

function onResponse(payload = {}) {
  try {
    const cfg = settings();
    if (cfg.enabled === false) return;
    const message = payload?.response?.message;
    if (!message || typeof message !== 'object') return;

    // 1) 伪 at 残留：正文与发送工具参数双路清，格式垃圾和内容红线分成两道互不干扰。
    if (rewriteSendTexts(message, stripAtLeftover)) logWarn('正文含伪 at 标记，已剥离');

    if (cfg.guard === false) return;

    // 2) 红线：同样双路覆盖。
    // 原先只看 content、且一遇 tool_calls 就整段 return，而实机每轮发送都走工具，
    // 等于这条兜底从上线起就没真正生效过（2026-12-23 查实）。不靠提示词自觉，靠这里拦。
    let first = null;
    const hitRed = rewriteSendTexts(message, (text) => {
      const hits = hitWords(text, cfg);
      const attacks = hitAttacks(text);
      if (!hits.length && !attacks.length) return text;
      if (!first) first = { hits, attacks };
      return scrub(text, hits, attacks);
    });
    if (!hitRed) return;
    bumpStat('blocked');
    saveState();
    writeProgress();
    const what = [
      ...(first?.hits ?? []).slice(0, 6),
      ...(first?.attacks?.length ? [`人身攻击×${first.attacks.length}`] : []),
    ].join('、');
    logWarn(`草稿命中红线（${what}），已改写`);
  } catch (error) {
    logWarn(`兜底拦截失败：${error?.message ?? error}`);
  }
}

// ---------- 控制台工具（只给面板用，模型看不到） ----------

const CHAT_KEY_RE = /^[a-z]{3,12}:[A-Za-z0-9_-]{1,48}$/i;

/** 面板发来的开关指令。身份只有 'console'，不冒充任何人。 */
function control(args = {}) {
  const action = String(args?.action ?? '');
  const cfg = settings();
  if (action === 'closeAll') {
    const s = getState();
    const keys = Object.keys(s.chats).filter((key) => s.chats[key]?.on === true);
    let closed = 0;
    for (const key of keys) if (closeMode(key, 'console')) closed += 1;
    return { ok: true, action, closed, state: snapshot() };
  }
  if (!['close', 'open'].includes(action)) return { ok: false, error: 'action 必须是 close / closeAll / open' };
  const chatKey = String(args?.chatKey ?? '').trim();
  if (!CHAT_KEY_RE.test(chatKey)) return { ok: false, error: 'chatKey 格式不对（形如 group:123456）' };
  if (action === 'close') {
    if (!closeMode(chatKey, 'console')) return { ok: false, error: '这个会话当前没开毒蛇模式', state: snapshot() };
    return { ok: true, action, chatKey, state: snapshot() };
  }
  const minutes = Number(args?.minutes);
  openMode(chatKey, 'console', Number.isFinite(minutes) && minutes >= 0 ? { ...cfg, ttlMinutes: minutes } : cfg);
  return { ok: true, action, chatKey, state: snapshot() };
}

/** 两个工具都 defaultEnabled:false：模型侧看不见，只有宿主 registry.invoke（控制台）能调。 */
function registerConsoleTools(ctx) {
  if (typeof ctx?.registerTool !== 'function') return;
  const defs = [
    {
      id: 'viper_status',
      name: '毒蛇模式状态',
      description: '读毒蛇模式当前状态：开着哪些会话、还剩多久、档位与今日注入/拦截次数。仅供控制台面板使用。',
      category: 'utility',
      defaultEnabled: false,
      params: { type: 'object', properties: {}, additionalProperties: false },
      // 顺手带上四条注入词的当前文本：面板「调试注入词」直接吃这个，不必再开一条路由。
      execute: async () => ({ ...snapshot(), preview: buildPreview() }),
    },
    {
      id: 'viper_control',
      name: '毒蛇模式开关',
      description: '从控制台开关毒蛇模式：close 关掉某个会话、closeAll 全关、open 手动开一场。仅供控制台面板使用。',
      category: 'utility',
      defaultEnabled: false,
      params: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['close', 'closeAll', 'open'] },
          chatKey: { type: 'string', maxLength: 80 },
          minutes: { type: 'number', minimum: 0, maximum: 1440 },
        },
        required: ['action'],
        additionalProperties: false,
      },
      execute: async (args = {}) => control(args),
    },
  ];
  for (const def of defs) {
    try { ctx.registerTool(def); }
    catch (error) { logWarn(`工具 ${def.id} 注册失败：${error?.message ?? error}`); }
  }
}

export const hooks = {
  'before-incoming': onIncoming,
  'before-context': onContext,
  'before-llm-messages': onLlmMessages,
  'after-response': onResponse,
};

export function setup(ctx) {
  ctxRef = ctx;
  cache = null;
  getState();
  registerConsoleTools(ctx);
  const cfg = settings();
  const on = Object.keys(getState().chats).filter((key) => modeOf(key));
  writeProgress(true);
  ctx?.log?.info?.(`[viper-mode] 已挂载（主人专属开=${cfg.ownerOnly !== false}，自动关=${Number(cfg.ttlMinutes) || 0} 分，现存开启会话 ${on.length} 个）`);
  ctx?.lifecycle?.onStop?.(() => { ctxRef = null; cache = null; });
}

/** 自测用：不启插件也能把三段逻辑单独跑一遍。 */
export const internals = {
  compact, stripName, detectAction, isStop, modeOf, openMode, closeMode, muteFor, mutedIds,
  buildDirective, buildDenyDirective, buildCloseDirective, buildCalmDirective, buildPreview, pickSamples,
  validateFlags, bridgeRound, onContext, scheduleCloseAck,
  hitWords, hitAttacks, scrub, onIncoming, onLlmMessages, onResponse, getState, settings,
  maskSwitchPhrases, stripAtLeftover, rewriteSendTexts,
  snapshot, writeProgress, control, statsOf, dayKey,
};