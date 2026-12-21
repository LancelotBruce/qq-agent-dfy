// 印象档案 · 提示词层
//
// 这里只干一件核心改造：**把核心拼出来的【记忆】段换掉**。
//
// 为什么必须换（而不是"再追加一段"）：
//   核心的 memory.formatForPrompt 每人固定只给最近 3 条（memory.js:467 的
//   `impressions.slice(-3)`），段尾还有【新加入成员】的重复注入。只追加等于
//   让模型同时看到两套口径，且旧的"只给三条"那份仍然在抢注意力。
//   换掉之后：长期/短期分层、约定类优先用原文、标签速览全都由本插件说了算，
//   而长期印象的**正文仍然来自核心记忆**（只是取法与排序被我们接管）。
//
// 注入形态（越靠前的越"硬"，也越贵，所以都带上限；2026-12-21 N04 起按三块分组）：
//   【记忆】
//   【关于对方 · 稳定事实与画像，可直接引用】  ← 长期事实 + 标签速览（约定类不在这里）
//   【你们之间 · 约定与雷区，用原文别改】      ← 约定（永远原文、带到期时刻）+ correction 雷区
//   【最近发生 · 最近才形成，可能不准】        ← 短期印象（带提及次数与过期天数）
//   （一行工具提示）
//
// ⚠️ 本文件**刻意不 import 其它 lib 模块**：index.js 用带 ?t= 的动态 import 加载
//    lib/*，让改了代码后热重载能立刻生效（静态子模块 import 会被 Node 的 ESM URL
//    缓存住，改了不生效 —— 本项目的 knowledge-hub-panel 也是用 ?t= 绕开的）。
//    所以这里的两个判定函数由调用方（index.js）注入。

const HEADER = '【记忆】';
const NOOP_APPT = () => false;
const NOOP_META = () => null;

// ── 旧话自称归一（2026-12-10）────────────────────────────────────────
// 2026-12-04 事故：蓝澜照抄另一台机器人的句式，一条一条开始用「孤」自称。写盘侧（玩梗降级 /
// 自称归属 / 整句丢弃）只能挡住新料，**历史里自己说过的「孤」仍会当 few-shot 示范**，
// 上下文示范的权重远比人设里的一句禁令高。所以在渲染层做一次瞬时归一转写：
//   · 只改机器人自己历史发言里的自称 → 「我」
//   · 群友的「孤」原样保留（那是另一台机器人或别人自己的词，改了就是把别人的话改坏）
//   · 只改内存里的本轮提示词，磁盘存档一个字节不动
// 千分注意：替换必须**确定性**（同一句话每轮渲染出同样文本），否则前缀缓存每轮都miss。
// 负向断言保护正常词汇：孤独/孤儿/孤军/孤岛/孤僻/孤勇/孤胆/孤芳/孤零零…
const SELF_NORM_RE = /孤(?![独立儿军岛僻苦高陋傲注身影品单寂胆芳勇零鸿])|朕|本王/g;
// 自己发言在提示词里的长相：[行12] [12-10 05:13] #900002 我(蓝澜,QQ:1000000000)：正文
const SELF_SPEAKER_RE = /^(?:\[行[^\]\n]*\]\s*)?(?:\[[^\]\n]*\]\s*)?(?:#-?\d+\s*)?我(?:\([^)）]*\))?：/;
// 自己的发言也可能出现在别人的引用块里：[引用 我(蓝澜,QQ:...)：正文 #900002]
const SELF_QUOTE_RE = /(\[引用\s*我(?:\([^)）]*\))?：)([^\]\n]*?)(\s*(?:#-?\d+)?\])/g;
// 本轮对象定位里的自引：我（旧话，里面的自称别沿用）「正文」
const LOCATE_QUOTE_RE = /(我（旧话，里面的自称别沿用）「)([^」\n]*)」/g;
// 记忆段里若真出现「- 我：/ - 蓝澜：」这种本人段，也一并归一（别人的段一个字不碰）
const MEM_SELF_LINE_RE = /^((?:\s*[-·•]\s*)?(?:我|蓝澜|望潮)[：:])/;
const NORM_NOTE_ANCHOR = '回复正文里不要输出 # 和那串数字。';
const NORM_NOTE = '\n自称归一：你自己历史发言里的其他自称已统一显示为「我」，照「我」说，不要顺着旧句式学。';

function normText(text, counter) {
  const s = String(text ?? '');
  if (!s) return s;
  SELF_NORM_RE.lastIndex = 0;
  if (!SELF_NORM_RE.test(s)) { SELF_NORM_RE.lastIndex = 0; return s; }
  SELF_NORM_RE.lastIndex = 0;
  counter.hits += 1;
  return s.replace(SELF_NORM_RE, '我');
}

/** 把本轮提示词里"机器人自己"的历史自称改写成「我」。返回 {text, hits}。 */
export function normalizeSelfSpeech(input) {
  const counter = { hits: 0 };
  let text = String(input ?? '');
  if (!text) return { text, hits: 0 };

  // ① 别人引用我的旧话
  text = text.replace(SELF_QUOTE_RE, (whole, head, body, tail) => `${head}${normText(body, counter)}${tail}`);
  // ② 对象定位里的自引
  text = text.replace(LOCATE_QUOTE_RE, (whole, head, body) => `${head}${normText(body, counter)}」`);

  // ③ 逐行：说话人是我 → 归一正文（行首的引用块已在 ① 处理过，这里跳过它）
  const lines = text.split('\n').map((line) => {
    const m = SELF_SPEAKER_RE.exec(line);
    if (!m) {
      const mm = MEM_SELF_LINE_RE.exec(line);
      if (!mm) return line;
      return mm[1] + normText(line.slice(mm[1].length), counter);
    }
    const head = m[0];
    let body = line.slice(head.length);
    if (body.startsWith('[引用 ')) {
      const end = body.indexOf('] ');
      if (end > 0) return head + body.slice(0, end + 2) + normText(body.slice(end + 2), counter);
    }
    return head + normText(body, counter);
  });
  text = lines.join('\n');

  // ④ 加一句固定说明（幂等；每轮文本一致，不会打穿前缀缓存）
  if (text.includes(NORM_NOTE_ANCHOR) && !text.includes('自称归一：')) {
    text = text.replace(NORM_NOTE_ANCHOR, NORM_NOTE_ANCHOR + NORM_NOTE);
  }
  return { text, hits: counter.hits };
}

// ── 同人短期条目的近义合并（MMR 的无向量近似）────────────────────────
// 目的：一个人只有 4 个名额，如果两条在讲同一件事（"答应辰时唤某用户起身" / "约定辰时唤某用户起身"），
//      等于白丢一个名额。用 4-gram 重合度判断是否同一件事，重合 ≥0.5 只保留信息更全的一条。
// 为什么不用向量：本机没有 embedding，也拿不到 query 向量；短期记忆全是中文短句，4-gram 够用。
// 为什么只在**注入层**做：不动存储、不动 hits/晋升逻辑，显示层错了整体回退即可。
const DEDUP_MIN_LEN = 8;      // 太短的句子 4-gram 噪声大，不参与合并（"在贵阳北"这种）
// 0.35 不是拍脑袋：在本机真实短期库上把每个成员内部的重复对全跑了一遍，
// ≥0.35 的 18 对逐条看过，全部是"同一件事换个说法"（"答应辰时唤某用户" / "约定辰时唤某用户"，
// "自称蓝鲸，从深海来" / "自称蓝鲸，来自深海"…），没有一对是两件不同的事。
// 「整理记忆」那边判重复用的是 0.5，这里更松一点——因为那边是**建议删除**，误判代价大；
// 这边只是**提示词里合并显示**，原文随时能展开，误判代价小。
const DEDUP_OVERLAP = 0.35;

function _grams(s, n = 4) {
  const t = String(s || '').replace(/[\s，。、！？“”"'：:；;（）()·—\-]/g, '');
  const set = new Set();
  for (let i = 0; i + n <= t.length; i += 1) set.add(t.slice(i, i + n));
  return set;
}

function _overlap(a, b, n = 4) {
  const A = _grams(a, n);
  const B = _grams(b, n);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit += 1;
  return hit / Math.min(A.size, B.size);
}

/**
 * 把同一人的短期条目按"先到先得 + 近义合并"压一遍。
 * 保留的顺序不变（调用方已按 hits/新近度排好），返回被合并掉多少条。
 * 合并规则：与已保留的用条重合 ≥0.5 视为同一件事；保留哪条：
 *   ① 约定类优先（约会被换说法盖掉就等于丢了"说好的事"）；
 *   ② 否则留信息更全的那条（更长）。
 * @param {(s:object)=>boolean} [isAppt] 判断一条是不是约定
 */
function _mergeNearDuplicates(items, isAppt = () => false) {
  const kept = [];
  let merged = 0;
  for (const it of items) {
    const text = String(it?.content || '');
    if (text.length < DEDUP_MIN_LEN) { kept.push(it); continue; }
    const nearIdx = kept.findIndex((k) => String(k?.content || '').length >= DEDUP_MIN_LEN
      && _overlap(k.content, text) >= DEDUP_OVERLAP);
    if (nearIdx === -1) { kept.push(it); continue; }
    merged += 1;
    const old = kept[nearIdx];
    const oldAppt = isAppt(old);
    const newAppt = isAppt(it);
    if ((newAppt && !oldAppt) || (newAppt === oldAppt && text.length > String(old?.content || '').length)) {
      kept[nearIdx] = it;
    }
  }
  return { kept, merged };
}

/** 把毫秒时间戳格式化成 2026-10-13 这样的短日期。 */
function day(ts) {
  const d = new Date(Number(ts) || 0);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function daysLeft(createdAt, ttlDays) {
  const ttl = Math.max(1, Number(ttlDays) || 14) * 86400000;
  const left = Math.ceil((Number(createdAt) + ttl - Date.now()) / 86400000);
  return Math.max(0, left);
}

/**
 * 给一条长期印象定"重要性"排序键。
 * 约定 > 提及次数 > 新近度。目的就是替掉核心的"固定取最近三条"。
 */
function longScore(item, meta, isAppointment) {
  const appointment = (meta?.kind === 'appointment') || isAppointment(item.content);
  const hits = Number(meta?.hits) || 0;
  return (appointment ? 1e12 : 0) + hits * 1e7 + (Number(item.createdAt) || 0) / 1000;
}

/**
 * 生成一整段【记忆】文本。
 *
 * @param {object} args
 * @param {Array} args.members       长期印象成员：[{userId,name,impressions:[{content,createdAt}]}]
 * @param {number[]} args.shortStats 本会话（chatKey）的短期印象来源
 * @param {object} args.shortByMember { [userId]: { name, short: [...], labels: [...] } }
 * @param {Set<string>} args.relevantUserIds 本轮相关的人（窗口里出现过的）
 * @param {object} args.cfg          本插件配置
 * @param {number} args.expireTtlDays 短期印象 TTL（天）
 * @returns {{ text: string, replaced: boolean, members: number, longItems: number, shortItems: number }}
 */
export function buildMemoryBlock({
  chatKey = '',
  members = [],
  shortByMember = {},
  relevantUserIds = null,
  cfg = {},
  helpers = {}
} = {}) {
  const looksLikeAppointment = typeof helpers.looksLikeAppointment === 'function' ? helpers.looksLikeAppointment : NOOP_APPT;
  const getLongMeta = typeof helpers.getLongMeta === 'function' ? helpers.getLongMeta : NOOP_META;
  const ttlDays = Math.max(1, Number(cfg.shortTtlDays) || 14);
  // 与档案层 longCapOf 同口径：不管设置填多大，喂给模型的长期最多 5 条（多出来的留在档案里）
  const maxLong = Math.min(5, Math.max(1, Number(cfg.longPerMember) || 5));
  const maxShort = Math.max(1, Number(cfg.shortPerMember) || 4);
  const maxLabels = Math.max(1, Number(cfg.labelsPerMember) || 6);
  const forceFullAppointment = cfg.appointmentAlwaysFull !== false;

  const filter = relevantUserIds && relevantUserIds.size ? relevantUserIds : null;

  // ── 组装每个人的条目 ──
  const people = [];
  const seen = new Set();

  const pushPerson = (userId, name) => {
    const uid = String(userId || '');
    if (seen.has(uid)) return null;
    seen.add(uid);
    const person = { userId: uid, name: String(name || uid || '用人'), long: [], short: [], labels: [], hiddenShort: 0 };
    people.push(person);
    return person;
  };

  for (const m of members || []) {
    const uid = String(m.userId || '');
    if (filter && uid && !filter.has(uid)) continue;
    const person = pushPerson(uid, m.name);
    if (!person) continue;
    for (const e of m.impressions || []) {
      const content = String(e?.content || '').trim();
      if (!content) continue;
      person.long.push({ content, createdAt: Number(e?.createdAt) || 0 });
    }
  }

  // 只有短期印象、还没有长期印象的人也要出现（否则"新认识的人"永远不进提示词）
  for (const [uid, entry] of Object.entries(shortByMember || {})) {
    if (filter && uid && !filter.has(uid)) continue;
    const person = seen.has(String(uid)) ? people.find((p) => p.userId === String(uid)) : pushPerson(uid, entry?.name);
    if (!person) continue;
    for (const s of entry?.short || []) {
      if (s.promotedAt) continue;
      person.short.push(s);
    }
    person.labels = (entry?.labels || []).map((l) => l.tag).filter(Boolean).slice(0, maxLabels);
  }
  if (!people.length) return { text: '', replaced: false, members: 0, longItems: 0, shortItems: 0 };

  // ── 排序与截断 ──
  const isDuePassed = typeof helpers.isDuePassed === 'function' ? helpers.isDuePassed : () => false;
  const dueGraceHours = Math.max(0, Number(cfg.appointmentGraceHours) || 12);
  for (const p of people) {
    // 约定过了到期时间（含宽限）就整条剔除，不进提示词。
    // 这是"机器人一直念叨别人五天前旧账"的根因：到期时间算出来了，但没人拿它筛。
    // 真正删除交给 store.sweepDueAppointments；这里先保证"不提"。
    // 必须放在排序/截断之前，否则过期项会白占每人 4 条的名额。
    p.short = (p.short || []).filter((s) => {
      const isAppt = s?.kind === 'appointment' || looksLikeAppointment(s?.content);
      return !(isAppt && isDuePassed(s, Date.now(), dueGraceHours));
    });
    // 长期印象：约定类 > 提及次数 > 新近度。这就是"不再固定取最近三条"的落点。
    // O10：已被新事实取代的旧条目不再注入（原文留在档案里、recall_impression 仍能看到）。
    // 必须放在排序之前：否则被取代的旧条目白占每人 5 条的名额，还把过时事实挤到最前。
    p.long = p.long.filter((it) => !(getLongMeta(chatKey, it.content) || {}).supersededBy);
    p.long = p.long
      .map((it) => ({ ...it, _score: longScore(it, getLongMeta(chatKey, it.content), looksLikeAppointment) }))
      .sort((a, b) => b._score - a._score);
    p.short.sort((a, b) => (Number(b.hits) || 0) - (Number(a.hits) || 0) || (Number(b.lastHitAt) || 0) - (Number(a.lastHitAt) || 0));
    // 排完之后再做近义合并：名额有限（每人 4 条），同一件事换个说法不该占两个位
    const merged = _mergeNearDuplicates(p.short, (s) => s?.kind === 'appointment' || looksLikeAppointment(s?.content));
    p.short = merged.kept;
    p.hiddenShort = merged.merged;
  }

  const manyPeople = people.length > Math.max(1, Number(cfg.injectCompactThreshold) || 6);
  const promoteMin = Math.max(1, Number(cfg.promoteMinHits) || 2);
  const lines = [HEADER];

  // 成员身份一律以 QQ 号为准：昵称随时会改、也可能解析成一句聊天内容。
  // 有昵称时渲染成「QQ号（昵称）」，让模型拿到可复制、唯一稳定的标识；
  // 昵称缺失或恰好等于号码时只写号码，避免出现「12345（QQ:12345）」这种重复。
  const labelOf = (p) => {
    const uid = String(p.userId || '').trim();
    const nm = String(p.name || '').trim();
    if (!uid) return nm || '用人';
    if (!nm || nm === uid) return `QQ:${uid}`;
    return `QQ:${uid}(${nm})`;
  };

  // ── 分三块（N04，2026-12-21）：【关于对方】画像/标签/长期事实 ·【你们之间】约定与雷区 ·【最近发生】短期观察 ──
  // 只改分组与标题：筛选、排序、每人条数、近义合并、过期剔除口径与旧版一致。
  const labelFirst = cfg.enableLabelFirst !== false;
  const aboutLines = [];
  const betweenLines = [];
  const recentLines = [];
  let longItems = 0;
  let shortItems = 0;
  let labelOnlyCount = 0;

  for (const p of people) {
    const about = [];
    const between = [];
    const recent = [];

    // ① 长期印象 → 事实进【关于对方】，约定/雷区进【你们之间】
    const all = p.long;
    let labelRendered = false;
    if (all.length) {
      const appts = all.filter((it) => {
        const meta = getLongMeta(chatKey, it.content) || {};
        return meta.kind === 'appointment' || looksLikeAppointment(it.content);
      });
      const isAppt = (it) => appts.some((a) => a.content === it.content && a.createdAt === it.createdAt);
      const normalCount = all.length - appts.length;
      const hasLabels = p.labels.length > 0;
      const labelOnly = labelFirst && hasLabels && normalCount > 0;
      const picked = labelOnly ? appts.slice(0, maxLong) : all.slice(0, maxLong);
      for (const it of picked) {
        const meta = getLongMeta(chatKey, it.content) || {};
        const hits = Number(meta.hits) || 0;
        const tail = hits > 0 ? `（提及×${hits}）` : '';
        longItems += 1;
        if (meta.kind === 'correction') {
          between.push(`〔雷区·勿再犯〕${it.content}${tail}`);
        } else if (isAppt(it)) {
          between.push(`〔约定·用原文〕${it.content}${tail}`);
        } else {
          about.push(`${meta.pinned ? '〔红线·勿删〕' : ''}${it.content}${tail}`);
        }
      }
      if (labelOnly) {
        labelOnlyCount += 1;
        labelRendered = true;
        const hidden = Math.max(0, normalCount - appts.length);
        about.push(`标签：${p.labels.slice(0, maxLabels).join(' · ')}`
          + `（另有 ${hidden || normalCount} 条原文没展开；要引用原话、或判断他到底怎么回事，就调 recall_impression 的 mode=full，别按标签硬猜）`);
      }
    }
    if (!labelRendered && p.labels.length) about.push(`标签：${p.labels.slice(0, maxLabels).join(' · ')}`);

    // ② 短期印象 → 约定/雷区进【你们之间】，其余进【最近发生】
    const items = p.short.slice(0, manyPeople ? Math.min(2, maxShort) : maxShort);
    for (const s of items) {
      shortItems += 1;
      const isAppt = s.kind === 'appointment' || looksLikeAppointment(s.content);
      const isCorrection = !isAppt && s.kind === 'correction';
      const hits = Math.max(0, Number(s.hits) || 0);
      // 提及次数到了阈值 → 明确标出来，让模型"看见"该不该晋升这件事
      const flag = hits >= promoteMin ? '⚑建议晋升：' : '';
      const bits = [];
      if (hits > 0) bits.push(`提及×${hits}`);
      bits.push(`${daysLeft(Number(s.lastHitAt) || Number(s.createdAt), ttlDays)} 天后过期`);
      const tail = bits.length ? `（${bits.join('，')}）` : '';
      if (isAppt) {
        // 约定必须带"说好的具体时刻"。只写"明天三点"的话，模型每过一天就重新理解一遍，
        // 等于永远算错日期。
        const due = s.dueNote ? `（约在 ${s.dueNote}）` : '';
        between.push(`${flag}〔约定·用原文〕${s.content}${due}${tail}`);
      } else if (isCorrection) {
        between.push(`${flag}〔雷区·勿再犯〕${s.content}${tail}`);
      } else {
        recent.push(`${flag}${s.content}${tail}`);
      }
    }
    const mergedNote = p.hiddenShort > 0
      ? `（另有 ${p.hiddenShort} 条近似记录已并进来，要看全部用 recall_impression mode=full）`
      : '';
    if (about.length) aboutLines.push(`- ${labelOf(p)}：${about.join('；')}`);
    if (between.length) betweenLines.push(`- ${labelOf(p)}：${between.join('；')}${(!recent.length && mergedNote) ? mergedNote : ''}`);
    if (recent.length) recentLines.push(`- ${labelOf(p)}：${recent.join('；')}${mergedNote}`);
  }

  if (aboutLines.length === 0 && betweenLines.length === 0 && recentLines.length === 0) {
    return { text: '', replaced: false, members: 0, longItems: 0, shortItems: 0 };
  }
  if (aboutLines.length) lines.push('【关于对方 · 稳定事实与画像，可直接引用】', ...aboutLines);
  if (betweenLines.length) lines.push('【你们之间 · 约定与雷区，用原文别改】', ...betweenLines);
  if (recentLines.length) lines.push('【最近发生 · 最近才形成，可能不准，会自动过期】', ...recentLines);

  // ⚠️ 实测：模型几乎不会主动记录（200 个会话里 note_impression 被调用 **0 次**）。
  //    原因之一是原来那段说明太长、像注解而不像"规则"。改成简短硬规则，并把记录动作
  //    绑定到具体触发条件上；同时明确"别用 memory_append 记新观察"。
  lines.push('【怎么记 · 每轮都扫一眼】');
  lines.push('- 只要有人透露出**稳定信息**（偏好/雷点/说话习惯/身份关系/近况），就调 **note_impression** 记成短期记忆，'
    + 'kind 选 general/preference/fact/relation/correction；"说好/答应/提醒我"这类一律 kind=appointment 且**用原话**；'
    + '被纠正过、明确不能碰的说法或举动用 correction。');
  lines.push('- 一条记忆一句话，事实类尽量不超过 60 字；偏好、决定、称呼保留对方原话措辞，别转述成自己的话。');
  lines.push('- **隐私红线**：密码、Token、密钥、证件号、手机号、支付账号这类凭证一律不记；拿不准该不该记就调 ask_owner。');
  lines.push('- 同一件事反复出现、已经很稳的，调 **promote_impression** 晋升成长期记忆。');
  lines.push('- **不要用 memory_append 记新观察**（那是核心的老接口，不走短期/晋升这套）。');
  lines.push('- 该不该记、算不算约定拿不准 → 调 **ask_owner** 问主人。'
    + '看记忆：标签档可以直接引用；要原话全文就调 **recall_impression** 的 mode=full，别按标签硬猜。'
    + `${forceFullAppointment ? '约定类一律按原文引用，不许改写细节。' : ''}`);

  return { text: lines.join('\n'), replaced: true, members: people.length, longItems, shortItems, labelOnly: labelOnlyCount };
}

/**
 * 裁剪喂给模型的聊天记录（【已读信息】/【新已读信息】），只保留最近 N 条。
 * 用户反馈：聊天记录太长会把上下文塞满、把人设带偏。
 *
 * ⚠️ 这里**绝不在块内插任何自己的行**（踩过一个狠坑）：
 *   session-memory-keeper 的核验机制会逐行核对块内每一行能否在存档里找到，
 *   找不到就把那一行替换成「[旧历史格式无法核验，本轮停用]」。我原来插的那行
 *   "（更早的 N 条已省略…）" 就被换成了这句吓人的文案 —— 功能没坏，但界面看着像坏了。
 *   所以裁剪只做"删掉更早的行"，说明文字用 note 返回，由调用方放到块**外面**。
 * 另外：行首锚定，且不用 /m（`$` 在 /m 下会变成行尾，非贪婪匹配会提前收尾）。
 * @returns {{text:string, trimmed:number, kept:number, note:string}}
 */
export function trimHistorySection(text, limit) {
  const n = Math.max(0, Number(limit) || 0);
  if (!n || typeof text !== 'string' || !text) return { text, trimmed: 0, kept: 0, note: '' };
  let trimmed = 0;
  let kept = 0;
  const out = text.replace(/(^|\n)【(已读信息|新已读信息)】([\s\S]*?)(?=\n\n【|$)/g, (whole, lead, title, body) => {
    const lines = String(body).split('\n');
    const head = lines[0] || '';                       // "以下是…：" 说明句
    const items = lines.slice(1).filter((l) => l.trim());
    if (items.length <= n) { kept += items.length; return whole; }
    const keep = items.slice(-n);
    const cut = items.length - keep.length;
    trimmed += cut;
    kept += keep.length;
    // 只保留头部说明句 + 最近 N 行，块内不掺任何自己的文字
    return `${lead}【${title}】${head}\n${keep.join('\n')}`;
  });
  const note = trimmed
    ? `本轮已读记录只带了最近 ${n} 条（更早的 ${trimmed} 条已省略；要翻旧账就调 search_archive 按时间/发送人/关键词查，或 get_recent_messages 往前翻）`
    : '';
  return { text: out, trimmed, kept, note };
}

/**
 * 裁剪系统提示里整段的技能规则（只认渲染器给的分段标记 "▸ 标题"）。
 * 核心规则段（安全规则/工具协议/人设…）不以 ▸ 开头，**永远不会被裁**。
 * @returns {{text:string, removed:string[]}}
 */
export function trimSystemSections(text, keywords) {
  const keys = (Array.isArray(keywords) ? keywords : String(keywords || '').split(/\r?\n/))
    .map((s) => String(s || '').trim()).filter(Boolean);
  if (!keys.length || typeof text !== 'string' || !text) return { text, removed: [] };
  const out = [];
  const removed = [];
  let skipping = false;
  for (const line of String(text).split('\n')) {
    if (line.startsWith('▸ ')) {
      const title = line.slice(2).trim();
      if (keys.some((k) => title.includes(k))) {
        removed.push(title);
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (skipping) continue;      // 丢掉这一段的所有内容行，直到下一个 ▸
    out.push(line);
  }
  return { text: out.join('\n'), removed };
}

/** 粗略量一下提示词体积（面板显示用）。 */
export function measurePrompt(text) {
  return String(text || '').length;
}

/**
 * 把【记忆】段替换掉。
 *
 * ⚠️ 必须**只认核心那一段**，不能随便找"【记忆】"四个字（踩过坑）：
 *   人设文本里会出现「我只看得到聊天记录、【记忆】…」，核心的记忆规则里也有
 *   「…会自动出现在【记忆】里」。按裸字符串找的话，会把我们的块插进人设中间 ——
 *   既打乱人设（实测会让群聊里的人设明显跑偏），又**没换掉**真正的记忆段。
 *   所以这里只认核心那段独一无二的签名：行首的【记忆】紧跟着【对群友的印象】。
 *
 * 三种情况：
 *   1. 有核心记忆块 → 整段替换（含它那行【对群友的印象】）
 *   2. 没有（该会话还没有任何印象）→ 插在行首的【已读信息】之前
 *   3. 都没有 → 不动（不冒险改结构）
 */
const CORE_MEMORY_RE = /(^|\n)【记忆】\n【对群友的印象】[\s\S]*?(?=\n\n【|$)/;

export function replaceMemorySection(text, block) {
  if (typeof text !== 'string' || !text || !block) return text;
  // ⚠️ 这里**不能**用 /m 标志：开了 m 之后 `$` 变成"行尾"，非贪婪的 *? 会在
  //    第一行行末就收尾，只吃掉标题那一行（踩过）。用 (^|\n) 代替行首锚定。
  if (CORE_MEMORY_RE.test(text)) {
    return text.replace(CORE_MEMORY_RE, (m, lead) => `${lead}${block}`);
  }
  // 只认行首的【已读信息】；句子中间的提及（"扫一眼【已读信息】…"）不算
  if (/(^|\n)【已读信息】/.test(text)) {
    return text.replace(/(^|\n)【已读信息】/, (m, p1) => `${p1}${block}\n\n【已读信息】`);
  }
  return text;
}

/** 对 OpenAI messages 数组原地做替换。 */
export function applyToMessages(messages, block) {
  if (!Array.isArray(messages) || !block) return false;
  let touched = false;
  for (const msg of messages) {
    if (!msg) continue;
    if (typeof msg.content === 'string') {
      const next = replaceMemorySection(msg.content, block);
      if (next !== msg.content) { msg.content = next; touched = true; }
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part && part.type === 'text' && typeof part.text === 'string') {
          const next = replaceMemorySection(part.text, block);
          if (next !== part.text) { part.text = next; touched = true; }
        }
      }
    }
  }
  return touched;
}

/**
 * 待裁决问题块：主人回答了模型之前问的记忆判定问题时，把"问题 + 主人的原话"
 * 追加到请求末尾（不动系统前缀，缓存不受影响），让模型当场落定。
 */
export function buildPendingAnswerBlock(questions = []) {
  const answered = questions.filter((q) => q && q.status === 'answered' && q.answer);
  if (!answered.length) return '';
  const lines = ['【记忆判定 · 主人已经回答你了】'];
  for (const q of answered.slice(0, 3)) {
    lines.push(`· 你问的：「${q.question}」`);
    lines.push(`  主人答：「${q.answer}」`);
    lines.push(`  → 按主人的意思落定：确认记下就 note_impression / promote_impression，否定就 drop_impression；`
      + `落定后必须调 resolve_owner_answer 报告结论（问题 id：${q.id}）。`);
  }
  return lines.join('\n');
}

/** 待主人裁决的问题块（给主人私聊里用：提醒他模型在等回答）。 */
export function buildAskReminderBlock(questions = []) {
  const pending = questions.filter((q) => q && q.status === 'pending');
  if (!pending.length) return '';
  const lines = ['【你在等主人回答的记忆判定问题】'];
  for (const q of pending.slice(0, 3)) {
    lines.push(`· （${day(q.askedAt)} 问的）${q.question}`);
  }
  lines.push('主人这一轮如果回答了，就按他的意思落定，并调 resolve_owner_answer 报告结论。不要重复追问同一个问题。');
  return lines.join('\n');
}

export { day, daysLeft };
