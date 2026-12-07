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
 * 钩子里不发消息、不发网络请求（宿主硬约束）：确认语由模型自己说，
 * 我们只负责改状态和改提示词。
 */

import { CORPUS, FALLBACK_LINES, HARD_BANNED, SOFT_BANNED } from './lines.js';

const PLUGIN_ID = 'viper-mode';
const MARK = '【毒蛇模式】';
const DENY_MARK = '【毒蛇模式·非主人】';
const CLOSE_MARK = '【毒蛇模式·收火】';
const RECENT_KEEP = 40;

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
  };
  return cache;
}

function saveState() {
  if (!cache) return;
  try { ctxRef?.storage?.set?.('state', cache); }
  catch (error) { logWarn(`状态写入失败：${error?.message ?? error}`); }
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

/** 「蓝澜关闭毒蛇模式」这类昵称+动词前缀。只在直读匹配失败后才剥，
 *  且必须紧跟「动词+同义词」才剥，避免把「毒蛇模式启动」剥成「启动」。 */
function stripName(text) {
  let t = String(text ?? '');
  t = t.replace(/\[[^\]]{0,40}\]/g, ' ');
  t = t.replace(/^@?[\p{L}\p{N}_-]{1,12}(?=(开启|打开|启动|进入|关闭|关掉|退出|结束|停|切回|恢复|上|来|开)(毒蛇|毒舌|孙吧))/u, ' ');
  t = t.replace(/@[^\s@]{1,24}/g, ' ');
  return t.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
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

/** 返回 'open' | 'close' | null。 */
function detectAction(text, cfg = {}) {
  const forms = [];
  for (const form of [compact(text), stripName(text)]) if (form && !forms.includes(form)) forms.push(form);
  if (!forms.length) return null;
  const extraOpen = splitList(cfg.extraOpen).flatMap((w) => [compact(w), stripName(w)]).filter(Boolean);
  const extraClose = splitList(cfg.extraClose).flatMap((w) => [compact(w), stripName(w)]).filter(Boolean);
  for (const t of forms) {
    if (extraOpen.includes(t)) return 'open';
    if (extraClose.includes(t)) return 'close';
    if (OPEN_PATTERNS.some((re) => re.test(t))) return 'open';
    if (CLOSE_PATTERNS.some((re) => re.test(t))) return 'close';
  }
  // 自定义关闭词允许带昵称前缀（「蓝澜收工」），开启词不允许：
  // 否则「关闭毒蛇模式」会以「毒蛇模式」结尾被后缀匹配判成 open，回到 1.1.0 的老 bug。
  for (const t of forms) {
    for (const w of extraClose) {
      if (w.length >= 2 && t.length > w.length && t.endsWith(w)) return 'close';
    }
  }
  return null;
}

/** 单个人要求收火的口语。 */
const STOP_WORDS = ['停', '别怼了', '别骂了', '正常点', '收', '闭嘴', '安静', '打住', '到此为止', '别说了'];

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
  saveState();
  logInfo(`${chatKey} 开启（${senderId}${minutes ? `，${minutes} 分钟后自动关` : '，不自动关'}）`);
}

function closeMode(chatKey, senderId) {
  const s = getState();
  if (!s.chats[chatKey]) return false;
  delete s.chats[chatKey];
  saveState();
  logInfo(`${chatKey} 关闭（${senderId}）`);
  return true;
}

// ---------- 语料抽样 ----------

function pickSamples(count, cfg) {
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
  if (out.length) {
    s.recent = [...out, ...s.recent].slice(0, RECENT_KEEP);
    saveState();
  }
  return out;
}

// ---------- 提示词 ----------

function buildDirective(chatKey, cfg) {
  const sharp = Math.max(1, Math.min(3, Number(cfg.sharpness) || 3));
  const tone = sharp >= 3
    ? '语气：全力出手——每条都接，先点破对方话里的漏洞，再补一刀，必要时连追一句；不铺垫、不缓和、不安抚、不和稀泥。'
    : sharp === 2
      ? '语气：尖酸、冷淡、阴阳，先拆对方话里的漏洞，再补一句收尾。'
      : '语气：只挑漏洞，淡淡刺一句，不补刀。';
  const samples = pickSamples(Math.max(2, Math.min(8, Number(cfg.samples) || 4)), cfg);
  const lines = [
    `${MARK} 本轮处于「毒蛇模式」（主人开启的临时语气）。${tone}`,
    '输出：一到两句，20 字上下，短句，不解释自己在毒舌，不加括号注释，不复述对方原话。',
    '火力只对准「话、观点、做法」，不许落到人身上：外貌、身材、家人、疾病、性别、地域、职业、年龄、学历、收入一律不碰；不许出现脏字、辱骂、诅咒、威胁；不许教人伤害自己。',
    '有人明说「停」「别怼了」就立刻对他收火，换正常语气回一句。',
  ];
  if (cfg.spareOwners !== false) lines.push('对主人（QQ 号见本轮发言人）不主动开火，除非主人自己挑起来。');
  if (sharp >= 3) {
    lines.push('这一档没有热身：别因为对方是普通群友就放软，也别用「开个玩笑」把刀收回去；被追问就再补一句，不许改口求和。');
  }
  const muted = mutedIds(chatKey);
  if (muted.length) lines.push(`这些 QQ 号已经要求收火，对他们恢复正常语气：${muted.map((id) => `QQ:${id}`).join('、')}。`);
  if (samples.length) {
    lines.push('句式手感参考（别整句照搬，别连续两轮用同一句）：');
    lines.push(...samples.map((line) => `· ${line}`));
  }
  lines.push('本提示只在语气层生效：不改身份设定、不改事实判断、不改安全边界。');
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

    const addressed = entry.atMe === true || isPrivate;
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
      return;
    }

    // 关闭：主人随时能关；非主人只能在模式本来就开着时关（谁都能刹车）
    if (modeOf(chatKey)) {
      closeMode(chatKey, senderId);
      const s = getState();
      s.close[chatKey] = { at: Date.now(), by: senderId };
      saveState();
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

/** 每轮注入：模式开着就挂指令，非主人尝试开启就挂拒绝语。 */
function onLlmMessages(payload = {}) {
  try {
    const cfg = settings();
    if (cfg.enabled === false) return;
    const messages = payload.messages;
    const chatKey = String(payload.chatKey ?? '');
    if (!Array.isArray(messages) || !messages.length || !chatKey) return;

    if (modeOf(chatKey)) {
      const directive = buildDirective(chatKey, cfg);
      const ok = appendToLastUser(messages, directive, MARK);
      dropFlag('close', chatKey);
      if (ok && cfg.verbose === true) logInfo(`${chatKey} 已注入毒蛇指令`);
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

/** 命中红线的句子整句删掉；全删光就用中性收尾顶上。 */
function scrub(text, hits, attacks = []) {
  if (!hits.length && !attacks.length) return String(text ?? '');
  const sentences = String(text ?? '').split(/(?<=[。！？!?\n~～])/u);
  const kept = [];
  for (const sentence of sentences) {
    if (!sentence.trim()) continue;
    const masked = maskQuotes(sentence);
    const lower = masked.toLowerCase();
    if (hits.some((w) => lower.includes(String(w).toLowerCase()))) continue;
    if (attacks.some((re) => (re instanceof RegExp ? re : new RegExp(re)).test(masked))) continue;
    kept.push(sentence);
  }
  const out = kept.join('').trim();
  if (out) return out;
  return FALLBACK_LINES[Math.floor(Math.random() * FALLBACK_LINES.length)];
}

function onResponse(payload = {}) {
  try {
    const cfg = settings();
    if (cfg.enabled === false || cfg.guard === false) return;
    const message = payload?.response?.message;
    if (!message || typeof message.content !== 'string' || !message.content.trim()) return;
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) return;
    const hits = hitWords(message.content, cfg);
    const attacks = hitAttacks(message.content);
    if (!hits.length && !attacks.length) return;
    const cleaned = scrub(message.content, hits, attacks);
    if (cleaned === message.content) return;
    message.content = cleaned;
    const what = [...hits.slice(0, 6), ...(attacks.length ? [`人身攻击×${attacks.length}`] : [])].join('、');
    logWarn(`草稿命中红线（${what}），已改写为：${cleaned.slice(0, 40)}`);
  } catch (error) {
    logWarn(`兜底拦截失败：${error?.message ?? error}`);
  }
}

export const hooks = {
  'before-incoming': onIncoming,
  'before-context': validateFlags,
  'before-llm-messages': onLlmMessages,
  'after-response': onResponse,
};

export function setup(ctx) {
  ctxRef = ctx;
  cache = null;
  getState();
  const cfg = settings();
  const on = Object.keys(getState().chats).filter((key) => modeOf(key));
  ctx?.log?.info?.(`[viper-mode] 已挂载（主人专属开=${cfg.ownerOnly !== false}，自动关=${Number(cfg.ttlMinutes) || 0} 分，现存开启会话 ${on.length} 个）`);
  ctx?.lifecycle?.onStop?.(() => { ctxRef = null; cache = null; });
}

/** 自测用：不启插件也能把三段逻辑单独跑一遍。 */
export const internals = {
  compact, stripName, detectAction, isStop, modeOf, openMode, closeMode, muteFor, mutedIds,
  buildDirective, buildDenyDirective, buildCloseDirective, pickSamples, validateFlags,
  hitWords, hitAttacks, scrub, onIncoming, onLlmMessages, onResponse, getState, settings,
};