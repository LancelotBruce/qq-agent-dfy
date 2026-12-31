// 水聊免回（chatter-guard）—— QQ Agent 0.5 原生版本
//
// 0.4 时代它包 `Orchestrator.prototype.onIncoming` 实现「入站即挡、0 token」。
// 0.5 没有这个类（core.orchestrator 是构造出来的方法对象，且经 guards.methods 包装，
// 没有可包的原型），所以改为宿主新增的 `before-incoming` 钩子：
//   kernel/orchestrator.js 的 onIncoming 里、判定/排唤醒之前调用；
//   返回 { skip: true } 即「不触发会话」——宿主负责标已读 + 通知界面，模型不会被叫醒。
//
// 判定规则与 0.4 完全一致：三类水（只有表情/图片、命中水词、同字重复或全标点）
// + 必须连着 N 条且在时间窗内 + 私聊主人一律放行 + @ 它时默认仍然回。

const PLUGIN_ID = 'chatter-guard';

/** 内置水词表（纯水、没有信息量的）。刻意**不含**「在吗」「谢谢」「好的」这类需要回应的。 */
const DEFAULT_FILLERS = [
  '哈哈', '哈哈哈', '哈哈哈哈', '嘿嘿', '嘻嘻', '呵呵', '噗', '草', '卧槽', '我草',
  '6', '666', '牛', '牛啊', '秀', '好活', '绝了', '笑死', '笑死我', '绷', '乐',
  'emmm', 'emm', '呃', '嗯', '啊这', '这', '?', '？', '。。。', '...', '……',
  '233', 'hhh', 'hhhh', 'xd', 'ojbk', '彳亍', '行吧', 'ok', 'OK',
];

let ctxRef = null;
const stats = { suppressed: 0, lastReason: '', lastAt: 0, lastChat: '' };
/** `${chatKey}|${senderId}` → { count, at } */
const streaks = new Map();
const MAX_STREAK_KEYS = 600;
/** chatKey → 机器人最近一次发言时刻（ms），由 message.sent 只读观察维护；用于 shadow 第 3 维。 */
const lastBotSpeakAt = new Map();
const MAX_BOT_SPEAK_KEYS = 600;

// ── 双 Bot 连击刹车（2026-12-10）────────────────────────────────────────
// 群里另一台机的机器人（默认占位 1000000000，本机改成自己那台的号）可以照常跟它你来我往——
// 那是群里的乐子；但不许两人半夜无人看管连聊 100 轮把 token 烧光。
// 规则：同一群连续第 (N+1) 条对方 Bot 的发言 → 立刻冷却 M 分钟（默认 4 轮 / 5 分钟）。
// 任何**真人**说话（文字、表情包、@都算）= 计数清零 + 当场解除冷却，不必等满 5 分钟。
// 状态按 chatKey 记，落 kv.json（重启不丢，但真人在冷却期内说话仍会立刻解封）。
const BOT_BRAKE_KEY = 'botBrake';
const botBrake = new Map();      // chatKey → { count, lastBotAt, cooldownUntil }
const MAX_BRAKE_KEYS = 200;

function botBrakeSettings(cfg = {}) {
  const ids = String(cfg.botUins ?? '1000000000').split(/[\s,，;；、]+/)
    .map((x) => x.replace(/\D/g, '')).filter(Boolean);
  return {
    enabled: cfg.botBrakeEnabled !== false,
    uins: new Set(ids.length ? ids : ['1000000000']),
    max: Math.max(1, Math.min(20, Number(cfg.botBurstMax) || 4)),
    cooldownMs: Math.max(1, Math.min(180, Number(cfg.botCooldownMin) || 5)) * 60000,
    staleMs: Math.max(1, Math.min(120, Number(cfg.botBurstWindowMin) || 15)) * 60000,
  };
}

function botBrakeSave() {
  try {
    const out = {};
    for (const [k, v] of botBrake) if (v.count || v.cooldownUntil) out[k] = { count: v.count, lastBotAt: v.lastBotAt, cooldownUntil: v.cooldownUntil };
    ctxRef?.storage?.set?.(BOT_BRAKE_KEY, out);
    while (botBrake.size > MAX_BRAKE_KEYS) botBrake.delete(botBrake.keys().next().value);
  } catch { /* 落盘失败不影响判定 */ }
}

/** 返回 { skip: true } 表示这条不理；undefined 表示照常走后面的水聊判定。 */
function botBrakeDecide(senderId, chatKey, cfg = {}) {
  const st = botBrakeSettings(cfg);
  if (!st.enabled) return undefined;
  const now = Date.now();
  let s = botBrake.get(chatKey);
  if (!s) { s = { count: 0, lastBotAt: 0, cooldownUntil: 0 }; botBrake.set(chatKey, s); }
  if (st.uins.has(String(senderId))) {
    if (s.cooldownUntil > now) {
      stats.botBrakeBlocked = (stats.botBrakeBlocked || 0) + 1;
      stats.lastReason = `双 Bot 连击冷却中（还剩 ${Math.ceil((s.cooldownUntil - now) / 60000)} 分钟）`;
      stats.lastChat = chatKey; stats.lastAt = now;
      return { skip: true, reason: stats.lastReason };
    }
    if (s.cooldownUntil) s.cooldownUntil = 0;
    if (s.lastBotAt && now - s.lastBotAt > st.staleMs) s.count = 0;
    s.count += 1; s.lastBotAt = now;
    if (s.count > st.max) {
      s.cooldownUntil = now + st.cooldownMs; s.count = 0;
      stats.botBrakeBlocked = (stats.botBrakeBlocked || 0) + 1;
      stats.lastReason = `双 Bot 连击刹车：已连 ${st.max} 轮，冷却 ${Math.round(st.cooldownMs / 60000)} 分钟`;
      stats.lastChat = chatKey; stats.lastAt = now;
      botBrakeSave();
      return { skip: true, reason: stats.lastReason };
    }
    botBrakeSave();
    return undefined;
  }
  // 真人插话：计数清零 + 立即解除冷却，不用死等满 5 分钟
  if (s.count || s.cooldownUntil) { s.count = 0; s.cooldownUntil = 0; botBrakeSave(); }
  return undefined;
}

// ── 免回判官（shadow 只统计 / active 严格拦截）────────────────────────────
// 目的：回答「单条低价值但没连着发」这类消息占多少。规则层（连续水聊）照旧
// 0-token 入口拦截；判官对规则放行的消息打四维分。
// 1.2.2（2026-12-21，N24）：新增 active 模式，但**不是**按 0.45 阈值一刀切——
// 历史 360 条 pass 样本抽查发现 0.45 会误杀「饭点」「想你了」「起来吃药了」等正常对话。
// active 只拦同时满足：群聊 + 非 @ + 非媒体占位 + 纯水短句命中 + 不在近期对话流 + 分数 < 0.1。
// 其余照旧只记 shadow，不改变任何实际放行。四维打分思路来自 hakimipara silence-judge。
const SHADOW_STORAGE_KEY = 'shadowStats';
const SHADOW_FLUSH_EVERY = 20;        // 每 20 次评估落一次盘
const SHADOW_FLUSH_MS = 60 * 1000;    // 或距上次落盘超过 60 秒
const SHADOW_TRACE_MAX = 20;          // 轨迹样本上限（人工抽检「低价值比例」用）
// 按天归档：recent 是滑动窗口，一周后早已被新消息挤掉；这里的每日桶不会滑走，
// 是「判定标准②」唯一可靠的抽检材料来源。每天最多留 40 条样本、总共留 14 天。
const SHADOW_DAILY_KEEP = 14;
const SHADOW_DAILY_SAMPLES = 40;
const SHADOW_NOISE_RE = /^(?:[哈啊哦嗯哼啧呃额呵嘿嘻呀哇草艹卧槽牛批nb6？?！!。.、,~～]+|\[(?:表情|动画表情|图片|语音|视频)[^\]]*\]|\d{1,6}|[a-zA-Z]{1,3}|[+＋]1|确实|好耶|收到|行吧|可以|懂了|乐|典|绷|急|寄|笑死|哈哈+|[123456]+)$/i;
const SHADOW_ENGAGING_RE = /[?？吗呢啥怎么为啥为什么谁哪推荐看看试试帮觉得意思好不好]/;

/** shadow 内存态；落盘形状见 shadowSnapshot()。 */
const shadow = {
  enabled: true,            // 由 config.shadowMode 控制：'off' 关闭，其余（默认 shadow）统计
  threshold: 0.45,
  // 注意（2026-12-10 修口径）：evaluated 不等于"规则放行"的条数。
  // guard() 在两个位置调用 shadowObserve：规则放行（src=pass），以及规则判水但连续条数没到门槛（src=water/media）。
  // 后者是"核心观察对象"，但判官对它们天然打低分，混进同一个分母会让 skipRate 结构性偏高。
  // 故按来源分桶计数；判断"该不该免回"只用 byRule.pass，water/media 只用来量判官与规则的一致性。
  evaluated: 0,             // 进判官的条数（三个桶之和，保留给旧口径兼容）
  wouldSkip: 0,             // 判官认为该拦的条数（含四维扣分）
  passed: 0,                // 判官认为该回的条数
  byRule: Object.create(null),   // 'pass' | 'media' | 'water' → { evaluated, wouldSkip }
  byReason: Object.create(null), // 扣分理由 → 次数（便于人工归因）
  recent: [],               // 最近 20 条轨迹样本
  daily: Object.create(null),    // 'YYYY-MM-DD' → { evaluated, wouldSkip, byRule, samples[] }，不随窗口滑动
  lowValueConfirmed: null,  // 判定②：人工抽检后写入，重启后从 kv.json 读回，不被程序覆盖
  startedAt: 0,
  lastFlushAt: 0,
  pendingFlush: 0,          // 距上次落盘后新增的评估数
};
/** 三个来源桶；顺序即快照里的固定输出顺序。 */
const RULE_BUCKETS = ['pass', 'media', 'water'];

/** 本地日键（按宿主时区，避免 UTC 跨日把一天的样本劈成两半）。 */
function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function judgeMode(cfg = {}) {
  const mode = String(cfg?.shadowMode ?? 'shadow').toLowerCase();
  if (mode === 'off') return 'off';
  if (mode === 'active') return 'active';
  return 'shadow';
}

function shadowEnabled(cfg) {
  return judgeMode(cfg) !== 'off';
}

/** active 安全闸门：只拦「纯文字水稿 + 群聊 + 没 @ + 不在对话流」的极低分消息。 */
function activeJudgeEligible(entry, result, { priv = false } = {}) {
  if (priv || result?.skip !== true) return false;
  if (entry?.atMe === true || entry?.atAll === true) return false;
  const text = String(entry?.text ?? '').trim();
  if (!text || isMediaOnly(text)) return false;
  if (text.includes('@') || text.includes('＠')) return false;
  if (SHADOW_ENGAGING_RE.test(text)) return false;
  if (!SHADOW_NOISE_RE.test(text)) return false;
  const reasons = Array.isArray(result?.reasons) ? result.reasons : [];
  if (reasons.includes('处于近期对话流')) return false;
  return Number(result?.score) < 0.1;
}

/**
 * 四维打分：返回 { score, skip, reasons }。
 * 第 3 维借助外部传入的「bot 最近发言时刻」判断，函数本身不读全局态、无副作用。
 * ctx 可选：{ botSpokeAt: number|0, now: number }。
 */
function shadowScore(text, cfg, ctx = {}) {
  const t = String(text ?? '').trim();
  const reasons = [];
  let score = 0.28;
  // 1. 纯水短句/感叹词大幅扣分；够长则加分（hakimipara 长度档 8/16）
  if (!t || SHADOW_NOISE_RE.test(t)) { score -= 0.25; reasons.push('纯水短句/感叹词'); }
  else if (t.length >= 16) { score += 0.28; reasons.push('信息量充足'); }
  else if (t.length >= 8) { score += 0.14; reasons.push('中等长度'); }
  // 2. 提问/讨论信号加分
  if (SHADOW_ENGAGING_RE.test(t)) { score += 0.22; reasons.push('包含讨论/提问信号'); }
  // 3. 对话连贯流：机器人本人近 3 分钟在该 chat 发过言才加分。信号来自 message.sent
  //    （只读观察，不改发送行为）；订阅不到/无近况数据时诚实记 0，不给任何消息恒加分。
  const botSpokeAt = Number(ctx.botSpokeAt) || 0;
  const now = Number(ctx.now) || Date.now();
  if (botSpokeAt > 0 && now - botSpokeAt < 180000) {
    score += 0.25; reasons.push('处于近期对话流');
  }
  // 4. 关键词触发：incoming.filter 在 resolveWake 之前调用，拿不到唤醒 reason，
  //    这里只识别 entry.atMe/atAll——但这类直通分支本就不进判官，故此维本地恒 0。
  const bounded = Math.max(0, Math.min(1, Number(score.toFixed(2))));
  const threshold = Math.max(0.1, Math.min(0.95, Number(cfg.shadowThreshold) || 0.45));
  return { score: bounded, skip: bounded < threshold, reasons, threshold };
}

/** 快照固定输出三个桶，缺的补零；rate 为 0 时写 0 而不是 NaN。 */
function bucketView(map) {
  const out = {};
  for (const k of RULE_BUCKETS) {
    const v = map?.[k] ?? {};
    const evaluated = Number(v.evaluated) || 0;
    const wouldSkip = Number(v.wouldSkip) || 0;
    out[k] = { evaluated, wouldSkip, skipRate: evaluated > 0 ? Number((wouldSkip / evaluated).toFixed(4)) : 0 };
  }
  return out;
}

function shadowSnapshot() {
  const rate = shadow.evaluated > 0 ? Number((shadow.wouldSkip / shadow.evaluated).toFixed(4)) : 0;
  const byRule = bucketView(shadow.byRule);
  return {
    schema: 1,
    mode: judgeMode(settings()),
    enabled: shadowEnabled(settings()),  // 现算，避免 shadowMode=off 仍自述 enabled:true
    activeSkips: Number(stats.activeSkips) || 0,
    threshold: shadow.threshold,
    evaluated: shadow.evaluated,
    wouldSkip: shadow.wouldSkip,
    passed: shadow.passed,
    skipRate: rate,                       // 旧口径：三个来源混算（含规则已判水的），仅供与历史数字对照
    // 2026-12-10 修口径后的判定口径：只有 byRule.pass 才是"规则放行、判官独立判断"的样本。
    // active 门槛（<5%）应对照 passSkipRate，不是 skipRate。
    metricBucket: 'pass',
    passSkipRate: byRule.pass.skipRate,
    passEvaluated: byRule.pass.evaluated,
    passWouldSkip: byRule.pass.wouldSkip,
    byRule,
    lowValueConfirmed: shadow.lowValueConfirmed, // 判定标准②：人工抽检后填，程序不臆断、也不覆盖
    byReason: { ...shadow.byReason },
    recent: shadow.recent.slice(),        // 最近 20 条，供人工核对"低价值"
    daily: Object.keys(shadow.daily).sort().reverse().slice(0, SHADOW_DAILY_KEEP).map((date) => {
      const b = shadow.daily[date];
      return {
        date,
        evaluated: b.evaluated,
        wouldSkip: b.wouldSkip,
        skipRate: b.evaluated > 0 ? Number((b.wouldSkip / b.evaluated).toFixed(4)) : 0,
        byRule: bucketView(b.byRule),
        samples: b.samples.slice(),
      };
    }),
    startedAt: shadow.startedAt,
    updatedAt: Date.now(),
  };
}

/** 节流落盘：每 20 条或每 60 秒写一次到 data/plugins/chatter-guard/kv.json。 */
function shadowFlush(force = false) {
  try {
    const now = Date.now();
    // 首次评估立即落盘建立 kv.json，避免样本不足 20 条且期间不重启时一周后无文件可看
    const due = force || !shadow.lastFlushAt || shadow.pendingFlush >= SHADOW_FLUSH_EVERY || (shadow.lastFlushAt && now - shadow.lastFlushAt >= SHADOW_FLUSH_MS);
    if (!due) return;
    const snap = shadowSnapshot();
    ctxRef?.storage?.set?.(SHADOW_STORAGE_KEY, snap);
    shadow.lastFlushAt = now;
    shadow.pendingFlush = 0;
    // 无通用能力调用端点，日志摘要是 skipRate 的一路可读出口（读日志或 kv.json 任一即可）
    ctxRef?.log?.info?.(`[chatter-guard] ${snap.mode} 评估 ${snap.evaluated} 条 / wouldSkip ${snap.wouldSkip} / skipRate ${(snap.skipRate * 100).toFixed(2)}%（混算，仅历史对照） / 规则放行 ${snap.passEvaluated} 条 · passSkipRate ${(snap.passSkipRate * 100).toFixed(2)}%（判定用这个） / active免回 ${snap.activeSkips} / media ${snap.byRule.media.evaluated} · water ${snap.byRule.water.evaluated} / 阈值 ${snap.threshold}`);
  } catch (error) {
    ctxRef?.log?.warn?.(`[chatter-guard] shadow 落盘失败：${error?.message ?? error}`);
  }
}

/**
 * 对一条进入判官的消息做评估并记账；返回 { score, skip, reasons } 供 active 模式进一步判断。
 * @param {'pass'|'media'|'water'} src 来源桶：pass=规则放行；media=规则因"只有表情/图片"判水但没连够条数；
 *   water=规则因其他原因（水词/重复/纯标点…）判水但没连够条数。分桶是为了让 passSkipRate 不被结构性低分污染。
 */
function shadowObserve(entry, chatKey, cfg, src = 'pass') {
  try {
    if (!shadowEnabled(cfg)) return null;
    const bucketKey = RULE_BUCKETS.includes(src) ? src : 'pass';
    if (!shadow.startedAt) shadow.startedAt = Date.now();
    shadow.threshold = Math.max(0.1, Math.min(0.95, Number(cfg.shadowThreshold) || 0.45));
    const now = Date.now();
    const botSpokeAt = lastBotSpeakAt.get(String(chatKey ?? '')) || 0;
    // 2026-12-10：媒体桶走专用启发式（不看占位符，看张数/@/对话流/图文混发），其余桶仍用原打分
    const result = bucketKey === 'media'
      ? shadowScoreMedia(entry, cfg, { botSpokeAt, now })
      : shadowScore(String(entry?.text ?? ''), cfg, { botSpokeAt, now });
    shadow.evaluated += 1;
    shadow.pendingFlush += 1;
    if (result.skip) shadow.wouldSkip += 1; else shadow.passed += 1;
    const rb = shadow.byRule[bucketKey] ?? (shadow.byRule[bucketKey] = { evaluated: 0, wouldSkip: 0 });
    rb.evaluated += 1;
    if (result.skip) rb.wouldSkip += 1;
    for (const r of result.reasons) shadow.byReason[r] = (shadow.byReason[r] ?? 0) + 1;
    shadow.recent.push({
      ts: Date.now(), chat: String(chatKey ?? ''), text: String(entry?.text ?? '').slice(0, 40),
      score: result.score, skip: result.skip, reasons: result.reasons, src: bucketKey,
    });
    if (shadow.recent.length > SHADOW_TRACE_MAX) shadow.recent.shift();
    // 每日桶：只累计、不滑动，供一周后人工抽检；超过保留天数的最旧一天丢弃
    const day = dayKey(now);
    const bucket = shadow.daily[day] ?? (shadow.daily[day] = { evaluated: 0, wouldSkip: 0, byRule: Object.create(null), samples: [] });
    bucket.evaluated += 1;
    if (result.skip) bucket.wouldSkip += 1;
    if (!bucket.byRule) bucket.byRule = Object.create(null);   // 兼容旧版恢复回来的日桶
    const db = bucket.byRule[bucketKey] ?? (bucket.byRule[bucketKey] = { evaluated: 0, wouldSkip: 0 });
    db.evaluated += 1;
    if (result.skip) db.wouldSkip += 1;
    if (bucket.samples.length < SHADOW_DAILY_SAMPLES) {
      bucket.samples.push({ ts: now, chat: String(chatKey ?? ''), text: String(entry?.text ?? '').slice(0, 40), score: result.score, skip: result.skip, reasons: result.reasons, src: bucketKey });
    }
    const days = Object.keys(shadow.daily).sort();
    while (days.length > SHADOW_DAILY_KEEP) delete shadow.daily[days.shift()];
    shadowFlush();
    return { score: result.score, skip: result.skip, reasons: result.reasons, threshold: result.threshold };
  } catch (error) {
    ctxRef?.log?.warn?.(`[chatter-guard] shadow 评估异常（不影响放行）：${error?.message ?? error}`);
    return null;
  }
}

/** 读本插件的设置（configSchema 里声明的键）。 */
function settings() {
  try { return (ctxRef?.config?.all?.() ?? {}) || {}; } catch { return {}; }
}

function splitWords(raw) {
  const out = [];
  for (const item of String(raw ?? '').split(/[,，、;；\s]+/)) {
    const w = item.trim();
    if (w && !out.includes(w)) out.push(w);
  }
  return out;
}

/** 只有表情/图片/卡片，没有一个字。 */
function isMediaOnly(text) {
  const t = String(text ?? '').trim();
  if (!t) return true;
  // 存档里的渲染形式：[图片:xxx] [表情:xxx] [卡片：xxx] [视频:xxx] …
  const stripped = t.replace(/\[[^\]]{0,60}\]/g, '').replace(/[\s\p{P}\p{S}]/gu, '');
  return stripped.length === 0;
}

/** 纯水话：内置/自定义水词、同字重复、全标点。 */
function isFiller(text, cfg = {}) {
  const t = String(text ?? '').trim();
  if (!t) return true;
  const compacted = t.replace(/\s+/g, '');
  const words = [...DEFAULT_FILLERS, ...splitWords(cfg.fillerWords)];
  if (words.some((w) => compacted === w || (w.length >= 2 && compacted === w.repeat(2)))) return true;
  if (!/[\p{L}\p{N}]/u.test(compacted)) return true;          // 全是标点/符号
  if (compacted.length <= 12 && /^(.)\1{2,}$/u.test(compacted)) return true;   // 同一字重复 3 次以上
  return false;
}

/**
 * 带内容的「媒体」：合并转发、聊天记录、链接、卡片、视频、语音。
 * 渲染成 [xxx] 看着像纯媒体，其实里面是别人说的话/别人发的链接 —— 不能当表情包刷屏算水，
 * 否则会把「转发一段记录过来给你看」误拦掉（7 天回放里有 26 条是这类）。
 */
const FORWARD_LIKE = /\[(合并转发|聊天记录|链接|卡片|视频|语音)/;

/**
 * 单条消息里塞几张图，就算「表情包轰炸」——不用等连发，这一条当场就免回。
 * 4 张起算：一次发 1~3 张（对比图、截图）属于正常分享；4 张以上基本是在刷图。
 */
const BOMB_IMGS = 4;
const MEDIA_TAG = /\[(图片|表情|动画表情|商城表情)/g;

/** 这条消息一共几张图（渲染标签数 与 media 数组长度取较大者）。 */
function mediaCount(entry, text) {
  const tags = String(text ?? '').match(MEDIA_TAG);
  const fromTags = tags ? tags.length : 0;
  const fromList = Array.isArray(entry?.media) ? entry.media.length : 0;
  return Math.max(fromTags, fromList);
}

/**
 * 媒体桶专用打分（2026-12-10，阶段 1：零成本启发式）。
 *
 * 为什么需要单独一套：`shadowScore` 只看文本，而纯图消息的文本是占位符 `[图片]`，
 * 直接命中 SHADOW_NOISE_RE，必然 0.28 分、必然判免回——不是判断"图没价值"，是根本没拿到信息。
 * 这里改用「图张数 + 是否 @ + 是否处于对话流 + 图文混发」四个信号，仍然不调任何 API、不读文件。
 *
 * 分档刻意让单图在无上下文时略低于阈值（0.40 < 0.45，与规则层"纯图算水"一致），
 * 一旦进入对话流或被人 @，就抬到阈值之上（0.52 / 0.70）——这样 media 桶的 skipRate
 * 才有区分度，而不是恒定 100%。
 */
const MEDIA_SCORE_BASE = 0.40;
function shadowScoreMedia(entry, cfg, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const botSpokeAt = Number(opts.botSpokeAt) || 0;
  const text = String(entry?.text ?? '');
  const count = mediaCount(entry, text);
  const reasons = [];
  let score = MEDIA_SCORE_BASE;

  if (count >= BOMB_IMGS) { score -= 0.25; reasons.push('图轰炸'); }
  else if (count >= 2) { score += 0.05; reasons.push('多图分享'); }
  else if (count === 1) { reasons.push('单图'); }

  if (entry?.atMe === true || entry?.atAll === true) { score += 0.30; reasons.push('@提及'); }
  if (botSpokeAt > 0 && now - botSpokeAt <= 3 * 60 * 1000) { score += 0.12; reasons.push('处于近期对话流'); }

  // 图文混发：占位符之外还有真文字，说明这条主要信息在文字里，取原打分的更高者
  const stripped = text.replace(/\[[^\]]{0,60}\]/g, '').replace(/\s+/g, '');
  if (stripped.length >= 2) {
    const byText = shadowScore(text, cfg, { botSpokeAt, now });
    if (byText.score > score) score = byText.score;
    reasons.push('图文混发');
  }

  const bounded = Math.max(0, Math.min(1, Number(score.toFixed(2))));
  const threshold = Math.max(0.1, Math.min(0.95, Number(cfg?.shadowThreshold) || 0.45));
  return { score: bounded, skip: bounded < threshold, reasons, threshold };
}

/** 这条消息算不算「水」。返回原因字符串，正常消息返回 null。 */
function waterReason(entry, cfg = {}) {
  const text = String(entry?.text ?? '');
  if (cfg.skipMedia !== false && !FORWARD_LIKE.test(text)) {
    const imgs = mediaCount(entry, text);
    // 带文字的多图（「看这四张[图片]×4」）是正常分享，不算轰炸；只认一点字都没有的纯图。
    if (isMediaOnly(text)) {
      if (imgs >= BOMB_IMGS) return `单条 ${imgs} 张图`;
      return '只有表情/图片';
    }
  }
  if (cfg.skipFiller !== false && isFiller(text, cfg)) return '纯水话';
  return null;
}

/**
 * 连续计数。返回「连着第几条水」。
 * 超过时间窗、或者来了一句正常话 → 重新计数。
 */
function bumpStreak(chatKey, senderId, isWater, cfg = {}) {
  const key = `${chatKey}|${senderId}`;
  const windowMs = Math.max(10, Number(cfg.windowSec) || 180) * 1000;
  const now = Date.now();
  const rec = streaks.get(key);
  if (!isWater) { streaks.delete(key); return 0; }
  if (!rec || now - rec.at > windowMs) {
    streaks.set(key, { count: 1, at: now });
  } else {
    rec.count += 1; rec.at = now;
  }
  while (streaks.size > MAX_STREAK_KEYS) streaks.delete(streaks.keys().next().value);
  return streaks.get(key)?.count || 1;
}

/**
 * before-incoming 处理器。返回 { skip: true } = 免回；返回 undefined = 放行。
 * 任何异常都吞掉并放行 —— 过滤器坏掉不该让机器人整体不响应。
 *
 * 注册方式：0.5 没有 before-incoming 钩子（钩子只有 before-context /
 * before-llm-messages / before-tool / after-tool / after-response，全在
 * agent-runner 的 LLM 时序里，消息还没判定就轮不到它们）。所以这里走能力：
 * 向宿主注册 `incoming.filter`，由 kernel/orchestrator.js 的 onIncoming
 * 与补判定循环在 resolveWake 之前调用。
 *
 * payload: { chatKey, entry, isPrivate, ownerIds, cfg }
 * ownerIds 由宿主从 allow.private 透传（只给主人号，不给完整配置）。
 */
function decide(payload = {}) {
  try {
    const { chatKey, entry, isPrivate, ownerIds } = payload || {};
    const cfg = settings();
    if (cfg.enabled === false) return undefined;
    if (!chatKey || !entry) return undefined;                 // 没有具体条目不否决
    if (entry.self === true) return undefined;                // 机器人自己的消息
    const senderId = String(entry.senderId ?? '');
    if (!senderId || senderId === 'self') return undefined;
    const owners = Array.isArray(ownerIds) ? ownerIds.map(String) : [];

    // ★ 主人私聊是管理通道，一律放行
    const priv = isPrivate ?? String(chatKey).startsWith('private:');
    if (priv && owners.includes(senderId)) return undefined;

    // ★ 双 Bot 连击刹车：放在 @ 判定之前——否则「@ 它时仍然回」会把冷却绕过去
    const brake = botBrakeDecide(senderId, chatKey, cfg);
    if (brake) return brake;

    // @ 它时是否仍然回（默认回）
    if (cfg.alwaysReplyWhenAtMe === true && (entry.atMe === true || entry.atAll === true)) {
      streaks.delete(`${chatKey}|${senderId}`);
      return undefined;
    }

    const reason = waterReason(entry, cfg);
    const count = bumpStreak(chatKey, senderId, Boolean(reason), cfg);
    if (!reason) {
      const judged = shadowObserve(entry, chatKey, cfg, 'pass');   // 规则放行的正常消息 → 记账
      // N24 active：只对安全闸门内的极低分纯水短句生效；普通对话、媒体、@、私聊、对话流一律放行。
      if (judgeMode(cfg) === 'active' && activeJudgeEligible(entry, judged, { priv })) {
        stats.activeSkips = (Number(stats.activeSkips) || 0) + 1;
        stats.lastReason = `判官免回：纯水短句（${judged.score}）`;
        stats.lastChat = chatKey;
        stats.lastAt = Date.now();
        ctxRef?.log?.info?.(`[chatter-guard] active 判官免回「${String(entry?.text ?? '').slice(0, 24)}」（score=${judged.score}）`);
        return { skip: true, reason: stats.lastReason };
      }
      return undefined;
    }

    // 表情包轰炸：单条就塞了 4 张以上图。这一条本身就是刷屏，不用等凑够条数。
    if (reason.startsWith('单条')) {
      stats.suppressed++;
      stats.lastReason = `${reason}（图轰炸）`;
      stats.lastChat = chatKey;
      stats.lastAt = Date.now();
      return { skip: true, reason: stats.lastReason };
    }

    const threshold = Math.max(2, Number(cfg.threshold) || 3);
    if (count < threshold) {
      shadowObserve(entry, chatKey, cfg,
      reason.startsWith('只有表情') ? 'media' : 'water');   // shadow: 水但没连够条数 → 只记账（核心观察对象，按原因分桶）
      return undefined;
    }

    stats.suppressed++;
    stats.lastReason = `${reason}（连着第 ${count} 条）`;
    stats.lastChat = chatKey;
    stats.lastAt = Date.now();
    return { skip: true, reason: stats.lastReason };
  } catch (error) {
    ctxRef?.log?.warn?.(`[chatter-guard] 判定异常，本次放行：${error?.message ?? error}`);
    return undefined;
  }
}

/**
 * 同一条消息可能被两条路各问一次（宿主既调 before-incoming 钩子、又 claim incoming.filter），
 * 3 秒内对同一条目复用上次结论，避免「连续第 N 条」被算两遍。
 */
let dedupe = { key: '', at: 0, out: undefined };

function handle(payload = {}) {
  const key = `${payload?.chatKey ?? ''}#${payload?.entry?.id ?? ''}`;
  if (key === '#' || key.endsWith('#undefined')) return decide(payload);
  const now = Date.now();
  if (dedupe.key === key && now - dedupe.at < 3000) return dedupe.out;
  const out = decide(payload);
  dedupe = { key, at: now, out };
  return out;
}

export function setup(ctx) {
  ctxRef = ctx;
  // 重启不该抹掉一周的观测：从 kv.json 读回累计计数、每日桶与人工回填值。
  // 这一步也让「人工填的 lowValueConfirmed」在下次落盘时不被 null 覆盖。
  try {
    const saved = ctx?.storage?.get?.(SHADOW_STORAGE_KEY);
    if (saved && saved.schema === 1) {
      shadow.evaluated = Number(saved.evaluated) || 0;
      shadow.wouldSkip = Number(saved.wouldSkip) || 0;
      shadow.passed = Number(saved.passed) || 0;
      shadow.startedAt = Number(saved.startedAt) || 0;
      shadow.threshold = Math.max(0.1, Math.min(0.95, Number(saved.threshold) || 0.45));
      if (saved.lowValueConfirmed !== null && saved.lowValueConfirmed !== undefined) shadow.lowValueConfirmed = saved.lowValueConfirmed;
      if (saved.byReason && typeof saved.byReason === 'object') shadow.byReason = { ...saved.byReason };
      // 分桶计数（1.1.1 起）。旧 kv.json 没有这一块：不回溯、从零开始，
      // 历史总数仍留在 evaluated/wouldSkip 里，故 passEvaluated 会小于 evaluated——这是有意的，不是丢数据。
      if (saved.byRule && typeof saved.byRule === 'object') {
        for (const k of RULE_BUCKETS) {
          const v = saved.byRule[k];
          if (!v) continue;
          shadow.byRule[k] = { evaluated: Number(v.evaluated) || 0, wouldSkip: Number(v.wouldSkip) || 0 };
        }
      }
      if (Array.isArray(saved.recent)) shadow.recent = saved.recent.slice(-SHADOW_TRACE_MAX);
      if (Array.isArray(saved.daily)) {
        for (const d of saved.daily) {
          if (!d?.date) continue;
          const rb = Object.create(null);
          if (d.byRule && typeof d.byRule === 'object') {
            for (const k of RULE_BUCKETS) {
              const v = d.byRule[k];
              if (v) rb[k] = { evaluated: Number(v.evaluated) || 0, wouldSkip: Number(v.wouldSkip) || 0 };
            }
          }
          shadow.daily[d.date] = {
            evaluated: Number(d.evaluated) || 0,
            wouldSkip: Number(d.wouldSkip) || 0,
            byRule: rb,
            samples: Array.isArray(d.samples) ? d.samples.slice(0, SHADOW_DAILY_SAMPLES) : [],
          };
        }
      }
    }
  } catch (error) { ctx?.log?.warn?.(`[chatter-guard] shadow 恢复历史失败（从零开始）：${error?.message ?? error}`); }
  // 双 Bot 连击计数也读回来：重启不该让「已经连聊 4 轮」的记录归零。
  try {
    const savedBrake = ctx?.storage?.get?.(BOT_BRAKE_KEY);
    if (savedBrake && typeof savedBrake === 'object') {
      for (const [key, v] of Object.entries(savedBrake)) {
        if (!v || typeof v !== 'object') continue;
        botBrake.set(String(key), {
          count: Number(v.count) || 0,
          lastBotAt: Number(v.lastBotAt) || 0,
          cooldownUntil: Number(v.cooldownUntil) || 0,
        });
      }
    }
  } catch (error) { ctx?.log?.warn?.(`[chatter-guard] 双 Bot 计数恢复失败（从零开始）：${error?.message ?? error}`); }
  // 路线 A：宿主若在 onIncoming 里调 before-incoming 钩子
  ctx?.hooks?.on?.('before-incoming', handle);
  // 路线 B：宿主若用能力协商 incoming.filter（认领后返回 {skip:true} 即当场标已读）
  try { ctx?.registerCapability?.('incoming.filter', handle); }
  catch (error) { ctx?.log?.warn?.(`[chatter-guard] 注册 incoming.filter 失败：${error?.message ?? error}`); }
  // shadow 第 3 维信号：只读观察机器人发言时刻（message.sent 已在事件总线白名单）
  try {
    ctx?.events?.on?.('message.sent', (payload) => {
      const key = String(payload?.chatKey ?? '');
      if (!key) return;
      lastBotSpeakAt.set(key, Date.now());
      if (lastBotSpeakAt.size > MAX_BOT_SPEAK_KEYS) lastBotSpeakAt.delete(lastBotSpeakAt.keys().next().value);
    });
  } catch (error) { ctx?.log?.warn?.(`[chatter-guard] 订阅 message.sent 失败：${error?.message ?? error}`); }
  // 状态读取能力（清单已声明；当前无通用端点调用，读取出口为日志摘要 + kv.json）
  try { ctx?.registerCapability?.('chatter-guard.status', () => shadowSnapshot()); }
  catch (error) { ctx?.log?.warn?.(`[chatter-guard] 注册 chatter-guard.status 失败：${error?.message ?? error}`); }
  ctx?.log?.info?.('[chatter-guard] 已挂载入站否决（连续水聊即不触发会话，0 token）');
  ctx?.lifecycle?.onStop?.(() => {
    shadowFlush(true);   // 停插件时把不足 20 条的余量强制落盘
    ctxRef = null;
    lastBotSpeakAt.clear();   // 释放 bot 发言时刻缓存，避免跨会话残留
  });
}

/**
 * 宿主停用 / 热重载 / 退出时调用（loader 的 deactivate 阶段）。
 * 这是收尾落盘唯一有效的时机：此刻 entry.deactivating=true，ctx 仍判有效、storage 可写；
 * 若留给 dispose 阶段的 lifecycle.onStop，ctx 已失效，只会刷一条
 * 「shadow 落盘失败：插件实例已失效」并丢掉最后一批不足 20 条的样本。
 */
export function deactivate() {
  try { shadowFlush(true); } catch { /* 收尾失败不阻断卸载 */ }
  ctxRef = null;   // 之后 onStop 兜底再调一次也只会静默返回，不再误报
}
/** 自测用。 */
export const internals = { DEFAULT_FILLERS, isMediaOnly, isFiller, waterReason, bumpStreak, streaks, lastBotSpeakAt, stats, handle,
  botBrake, botBrakeDecide, botBrakeSettings, BOT_BRAKE_KEY,
  judgeMode, activeJudgeEligible,
  shadowScore, shadowScoreMedia, mediaCount, shadowSnapshot, shadowObserve, shadowFlush, shadow, bucketView, RULE_BUCKETS, SHADOW_STORAGE_KEY };
