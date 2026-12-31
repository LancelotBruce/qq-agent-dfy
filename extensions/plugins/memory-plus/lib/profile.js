/**
 * 档案层（profile-v1）：一人一份，按 QQ 号跨会话合并。
 *
 * 与旧的「按会话 store」并存：旧 store 继续管短期/标签/面板，
 * 这里只管长期档案 —— 人物画像、个性标签、长期记忆（外加事件卡与候选层，不进提示词）。
 *
 * 文件：<profilesDir>/<uid>.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { normStamp } from './stamp.js';

const CACHE = new Map();          // uid -> { mtimeMs, data }
const SENSITIVE = ['黄油', '黄游', '小黄游', '成人游戏', '隆胸', '黄图', '色情', '本子', '约炮', '裸聊'];
const MAX_CACHE = 400;

/**
 * 档案默认目录（最后兜底）。
 * 跟着宿主数据目录走：宿主启动时会把真实数据目录写进 QQ_AGENT_DATA_DIR，
 * 拿不到才回落到进程目录。不再写死任何一台机器的路径，换机不用改代码。
 */
export function defaultDir() {
  const root = String(process.env.QQ_AGENT_DATA_DIR || '').trim();
  return path.join(root || process.cwd(), '记忆', 'profiles');
}
export const DEFAULT_DIR = defaultDir();

export function profileDir(dir) {
  const d = String(dir || '').trim();
  return d || DEFAULT_DIR;
}

function isSensitive(text) {
  const t = String(text || '');
  return SENSITIVE.some((k) => t.includes(k));
}

function bigrams(s) {
  const t = String(s || '').replace(/\s+/g, '');
  if (t.length < 2) return t ? new Set([t]) : new Set();
  const out = new Set();
  for (let i = 0; i < t.length - 1; i += 1) out.add(t.slice(i, i + 2));
  return out;
}

export function sim(a, b) {
  const A = bigrams(a); const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const g of A) if (B.has(g)) n += 1;
  return n / (A.size + B.size - n);
}

// ── 长期重复合并（2026-12-31）────────────────────────────────────────────
// 同一件事被不同轮整理换句话写进 longTerm（例：北北川的「弟弟/车」、无一的「贵民大/放假」
// 各写了两三条）。这里只做保守的本地同义判定：宁漏不误并。
// 两条硬护栏：否定词的有无不同不并（「喜欢/不喜欢」），数字集合互不包含不并（日期/金额冲突）。
const LONG_STOP_WORDS = new Set(
  '的 了 在 是 有 和 也 都 还 就 才 不 没 自己 他 她 它 这 那 一个 一辆 什么 怎么 等 吧 呢 啊 呀 我 你 他们 她们 给 被 把 让 对 说 时 要 会 能 可以 因为 所以 但 但是 而 而且 或 或者 将 于 与 跟 同 及 以及 并 并且 其 之 着 过 地 得 表示 称 叫 到 来 去 上 下 里 中 后 前 时候 现在 已经 正在 一直 很 太 更 最 比较 非常 挺 好 多 少 大 小 又 再 只 只要 只有 还是 就是'.split(' ')
);
const LONG_NEG_WORDS = new Set(
  '不 没 没有 无 未 别 勿 不是 不会 不能 不要 不再 从不 从未 并不 还没 不用 不必 不太 不算 不在 不给 不到 不够 不如 不愿 不想 不肯 不常 没再'.split(' ')
);
const LONG_MEASURE_RE = /^[0-9一二两三四五六七八九十百千万几]+[个只辆条位次件年天月日岁块元角分兆张本台把碗杯瓶顿回](.+)$/;
const LONG_SEGMENTER = (() => {
  try { return typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('zh', { granularity: 'word' }) : null; } catch { return null; }
})();

function longClean(raw) {
  return String(raw || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：""''「」『』（）()【】\[\]…—～~,.!?;:'"`]/g, '')
    .toLowerCase();
}

/** 去掉括号里的补充说明（如「无一9218（无一）」「贵民大（贵州民族大学）」），避免同一事实因括注不同判成两条。 */
function longStripParen(raw) {
  let s = String(raw || '');
  for (let i = 0; i < 3; i += 1) {
    const next = s.replace(/[（(][^（）()]*[）)]/g, '');
    if (next === s) break;
    s = next;
  }
  return s;
}

function longWordsOf(raw) {
  if (LONG_SEGMENTER) {
    try { return [...LONG_SEGMENTER.segment(String(raw || ''))].filter((x) => x.isWordLike).map((x) => x.segment.toLowerCase()); } catch { /* 回退到标点切分 */ }
  }
  return String(raw || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function longNegSet(raw) {
  return new Set(longWordsOf(raw).filter((w) => LONG_NEG_WORDS.has(w) || w.startsWith('不')));
}

function longNumbersCompatible(a, b) {
  const A = new Set(String(a || '').match(/\d+/g) || []);
  const B = new Set(String(b || '').match(/\d+/g) || []);
  if (!A.size || !B.size) return true;
  let aInB = true; let bInA = true;
  for (const x of A) if (!B.has(x)) aInB = false;
  for (const x of B) if (!A.has(x)) bInA = false;
  return aInB || bInA;
}

function longTokens(s) {
  const out = new Set();
  for (let w of longWordsOf(s)) {
    if (!w || LONG_STOP_WORDS.has(w)) continue;
    if (/^\d+$/.test(w)) { out.add(w); continue; }
    const m = LONG_MEASURE_RE.exec(w);
    if (m && m[1]) w = m[1];
    if (w) out.add(w);
  }
  return [...out];
}

/**
 * 两条长期记忆是不是同一件事（写前防重 + 存量合并共用）。
 * 命中规则任一：
 *   ① 去标点/括注后完全相同；
 *   ② 剥掉短公共前缀（人名/昵称）后，2-gram Jaccard ≥0.55（换语序、加转折词）；
 *   ③ 分词关键词包含度 ≥0.62 且 Jaccard ≥0.35（补日期写法、量词差异等）。
 * 否定有无不同、数字集合互不包含时直接判不同。
 */
export function sameLongTerm(a, b) {
  const rawA = String(a ?? ''); const rawB = String(b ?? '');
  if (!rawA.trim() || !rawB.trim()) return false;
  if ((longNegSet(rawA).size > 0) !== (longNegSet(rawB).size > 0)) return false;
  if (!longNumbersCompatible(rawA, rawB)) return false;
  const A = longClean(longStripParen(rawA)) || longClean(rawA);
  const B = longClean(longStripParen(rawB)) || longClean(rawB);
  if (!A || !B) return false;
  if (A === B) return true;
  let px = 0; const max = Math.min(A.length, B.length);
  while (px < max && A[px] === B[px]) px += 1;
  // 只剥「短公共前缀」；像「半夜发现…」这种 22 字公共上下文要留下来贡献相似度。
  const canStrip = px >= 2 && px <= 12 && A.length - px >= 1 && B.length - px >= 1;
  const x = canStrip ? A.slice(px) : A;
  const y = canStrip ? B.slice(px) : B;
  if (sim(x, y) >= 0.55) return true;
  const TA = longTokens(x); const TB = longTokens(y);
  if (TA.length < 4 || TB.length < 4) return false;
  const sa = new Set(TA); const sb = new Set(TB);
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter += 1;
  const containment = inter / Math.min(sa.size, sb.size);
  const jaccard = inter / (sa.size + sb.size - inter);
  return inter >= 3 && containment >= 0.62 && jaccard >= 0.35;
}

const LONG_KIND_RANK = { general: 1, event: 1, fact: 2, preference: 3, relation: 4, correction: 5, appointment: 6 };

/** 受保护条目（主人亲口/置顶/红线/约定/雷区/已升画像）不能被合并掉，只能作为保留项。 */
function isProtectedLong(it) {
  return !!(it && (it.pinned || it.redline || it.source === 'owner' || it.promoted
    || it.kind === 'appointment' || it.kind === 'correction'));
}

/** 把 extra 并入 keep（保留 keep 的 id 和正文），命中次数累加、字段取更强者。 */
function mergeLongInto(keep, other, now = nowMs()) {
  if (!keep || !other || keep === other) return keep;
  const keepProtected = isProtectedLong(keep);
  keep.hits = (Number(keep.hits) || 1) + (Number(other.hits) || 1);
  keep.lastVerified = Math.max(Number(keep.lastVerified) || 0, Number(other.lastVerified) || 0, Number(now) || 0);
  keep.confidence = Math.max(Number(keep.confidence) || 0, Number(other.confidence) || 0);
  const kc = Number(keep.createdAt) || 0; const oc = Number(other.createdAt) || 0;
  if (oc && (!kc || oc < kc)) keep.createdAt = oc;
  if (!keepProtected && (LONG_KIND_RANK[other.kind] || 0) > (LONG_KIND_RANK[keep.kind] || 0)) keep.kind = other.kind;
  if (other.source === 'owner') keep.source = 'owner';
  else if (!keep.source && other.source) keep.source = other.source;
  if (other.pinned) keep.pinned = true;
  if (other.redline) keep.redline = true;
  if (other.promoted) { keep.promoted = true; if (other.traitId && !keep.traitId) keep.traitId = other.traitId; }
  if (other.flag && !keep.flag) keep.flag = other.flag;
  if (!keep.evidence || (other.evidence && String(other.evidence).length > String(keep.evidence).length)) {
    if (other.evidence) keep.evidence = other.evidence;
  }
  if (!Array.isArray(keep.chats)) keep.chats = [];
  for (const c of (Array.isArray(other.chats) ? other.chats : [])) if (c && !keep.chats.includes(c)) keep.chats.push(c);
  if (Array.isArray(other.hitDays) || Array.isArray(keep.hitDays)) {
    keep.hitDays = [...new Set([
      ...(Array.isArray(keep.hitDays) ? keep.hitDays : []),
      ...(Array.isArray(other.hitDays) ? other.hitDays : [])
    ])].sort().slice(-60);
  }
  if (other.dueAt && !keep.dueAt) keep.dueAt = other.dueAt;
  keep.mergedFrom = Array.isArray(keep.mergedFrom) ? keep.mergedFrom : [];
  keep.mergedFrom.push({
    id: other.id || '', text: other.text || '', hits: Number(other.hits) || 1,
    createdAt: Number(other.createdAt) || 0, mergedAt: Number(now) || nowMs()
  });
  if (keep.mergedFrom.length > 20) keep.mergedFrom = keep.mergedFrom.slice(-20);
  return keep;
}

function longKeepOrder(a, b) {
  const pa = isProtectedLong(a) ? 1 : 0; const pb = isProtectedLong(b) ? 1 : 0;
  if (pa !== pb) return pb - pa;
  const la = longClean(longStripParen(a.text)).length; const lb = longClean(longStripParen(b.text)).length;
  if (la !== lb) return lb - la;
  const ha = Number(a.hits) || 0; const hb = Number(b.hits) || 0;
  if (ha !== hb) return hb - ha;
  const ca = Number(a.confidence) || 0; const cb = Number(b.confidence) || 0;
  if (ca !== cb) return cb - ca;
  return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
}

/**
 * 扫描全部人物档案，把同一人名下判定为同一件事的 longTerm 合并成一条。
 * 不物理丢弃被合并项：先写 <记忆根>/_长期合并留存.jsonl，再改写档案；dryRun=true 只看方案不改盘。
 */
export function mergeDuplicateLongTerms(dir, { dryRun = false, now = nowMs() } = {}) {
  const d = profileDir(dir);
  const plans = [];
  const details = [];
  let scanned = 0;
  for (const p of listProfiles(d)) {
    scanned += 1;
    const data = dryRun ? JSON.parse(JSON.stringify(p)) : p;
    const L = Array.isArray(data.longTerm) ? data.longTerm : [];
    if (L.length < 2) continue;
    const idx = L.map((_it, i) => i).filter((i) => {
      const it = L[i];
      return it && it.text && it.status !== '废弃' && it.kind !== 'event'
        && it.flag !== 'sensitive' && !isSensitive(it.text);
    });
    if (idx.length < 2) continue;
    const parent = new Map(idx.map((i) => [i, i]));
    const find = (x) => {
      let cur = x;
      while (parent.get(cur) !== cur) cur = parent.get(cur);
      while (parent.get(x) !== x) { const nx = parent.get(x); parent.set(x, cur); x = nx; }
      return cur;
    };
    const union = (a, b) => {
      const ra = find(a); const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    };
    for (let a = 0; a < idx.length; a += 1) {
      for (let b = a + 1; b < idx.length; b += 1) {
        if (sameLongTerm(L[idx[a]].text, L[idx[b]].text)) union(idx[a], idx[b]);
      }
    }
    const clusters = new Map();
    for (const i of idx) {
      const r = find(i);
      if (!clusters.has(r)) clusters.set(r, []);
      clusters.get(r).push(L[i]);
    }
    for (const items of clusters.values()) {
      if (items.length < 2) continue;
      const sorted = items.slice().sort(longKeepOrder);
      const keep = sorted[0];
      const deletable = sorted.slice(1).filter((it) => !isProtectedLong(it));
      if (!deletable.length) continue;
      plans.push({ data, keep, deletable });
      details.push({
        userId: String(data.userId || ''), name: String(data.name || ''),
        keptId: keep.id || '', keptText: keep.text || '',
        removed: deletable.map((it) => ({ id: it.id || '', text: it.text || '', hits: Number(it.hits) || 0, kind: it.kind || '', createdAt: Number(it.createdAt) || 0 }))
      });
    }
  }
  const removedCount = plans.reduce((n, p) => n + p.deletable.length, 0);
  const archived = path.join(path.dirname(d), '_长期合并留存.jsonl');
  if (!removedCount) return { scanned, profiles: 0, merged: 0, archived: '', details: [] };
  if (dryRun) return { scanned, profiles: new Set(plans.map((p) => p.data.userId)).size, merged: removedCount, archived: '', details };
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  const rows = [];
  for (const plan of plans) {
    for (const it of plan.deletable) {
      rows.push({
        ...it, profileUserId: String(plan.data.userId || ''), name: String(plan.data.name || ''),
        layer: 'profile.longTerm', keptId: plan.keep.id || '', keptText: plan.keep.text || '',
        mergedAt: now, mergedReason: 'long-duplicate'
      });
    }
  }
  fs.appendFileSync(archived, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  for (const plan of plans) {
    for (const it of plan.deletable) mergeLongInto(plan.keep, it, now);
    const drop = new Set(plan.deletable);
    plan.data.longTerm = (plan.data.longTerm || []).filter((x) => !drop.has(x));
    plan.data.updatedAt = now;
    audit(plan.data, 'merge-long', 'longTerm', `${plan.deletable.length} 条并入 ${String(plan.keep.text || '').slice(0, 60)}`);
    writeProfile(d, plan.data);
  }
  return { scanned, profiles: new Set(plans.map((p) => p.data.userId)).size, merged: removedCount, archived, details };
}

function uidOf(uid) {
  return String(uid ?? '').replace(/\D/g, '');
}

function nowMs() {
  return Date.now();
}

/** 本地日期键：按“不同天命中”计数，不用 UTC。 */
function dayKeyOf(ts = Date.now()) {
  const d = new Date(Number(ts) || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addHitDay(record, ts = Date.now()) {
  if (!record || typeof record !== 'object') return [];
  const key = dayKeyOf(ts);
  const days = Array.isArray(record.hitDays) ? record.hitDays.map(String).filter(Boolean) : [];
  if (!days.includes(key)) days.push(key);
  record.hitDays = days.slice(-60);
  return record.hitDays;
}

export function distinctHitDays(record) {
  if (!record) return 0;
  if (Array.isArray(record.hitDays) && record.hitDays.length) {
    return new Set(record.hitDays.map(String).filter(Boolean)).size;
  }
  return Number(record.createdAt) ? 1 : 0;
}

function emptyProfile(uid) {
  return {
    schema: 'profile-v1', userId: String(uid), name: String(uid), aliases: [String(uid)],
    scopes: [], updatedAt: nowMs(), persona: { traits: [], tags: [] },
    longTerm: [], state: [], candidates: [], events: [], observations: [], selfPromises: [], audit: []
  };
}

export function readProfile(dir, uid) {
  const u = uidOf(uid);
  if (!u) return null;
  const file = path.join(profileDir(dir), `${u}.json`);
  try {
    const st = fs.statSync(file);
    const hit = CACHE.get(u);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.data;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    CACHE.set(u, { mtimeMs: st.mtimeMs, data });
    if (CACHE.size > MAX_CACHE) CACHE.delete(CACHE.keys().next().value);
    return data;
  } catch {
    return null;
  }
}

export function listProfiles(dir) {
  const d = profileDir(dir);
  try {
    return fs.readdirSync(d).filter((f) => f.endsWith('.json') && !f.startsWith('_'))
      .map((f) => readProfile(d, f.slice(0, -5))).filter(Boolean);
  } catch {
    return [];
  }
}

export function writeProfile(dir, data) {
  const d = profileDir(dir);
  try { fs.mkdirSync(d, { recursive: true }); } catch { /* 已存在 */ }
  const file = path.join(d, `${data.userId}.json`);
  const tmp = `${file}.tmp${nowMs()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
  fs.renameSync(tmp, file);
  try {
    const st = fs.statSync(file);
    CACHE.set(String(data.userId), { mtimeMs: st.mtimeMs, data });
  } catch { CACHE.delete(String(data.userId)); }
  return file;
}

function audit(data, action, layer, detail = '') {
  if (!data || typeof data !== 'object') return;
  data.audit = Array.isArray(data.audit) ? data.audit : [];
  data.audit.unshift({ at: nowMs(), action: String(action || ''), layer: String(layer || ''), detail: String(detail || '').slice(0, 160) });
  if (data.audit.length > 200) data.audit = data.audit.slice(0, 200);
}

function touch(data, chatKey) {
  data.updatedAt = nowMs();
  const ck = String(chatKey || '');
  if (ck && Array.isArray(data.scopes) && !data.scopes.includes(ck)) data.scopes.push(ck);
}

function longScore(it, now) {
  const ref = Math.max(Number(it.lastVerified) || 0, Number(it.createdAt) || 0);
  const daysAgo = ref ? Math.max(0, (now - ref) / 86400000) : 30;
  let score = (Number(it.hits) || 0) * 2 + (Number(it.confidence) || 0) / 10;
  if (it.source === 'owner') score += 100;
  if (it.pinned) score += 80;
  if (it.promoted) score += 60;
  if (it.kind === 'correction') score += 40;
  score -= Math.min(30, daysAgo) * 0.5;
  return score;
}

/**
 * 长期硬上限（默认每人 5 条）。
 * 超出的按“提及/复核/置信度/主人/红线”综合分从低到高淘汰，
 * 被淘汰的不删除，落到 state 短期层，保留原文并重新给 21 天。
 * 返回 { cap, demoted: [text...] }，调用方负责 writeProfile。
 */
/** 条数上限不该动的东西：约定（到点还要提醒）、纠错雷区、主人亲口、红线、被钉住的。 */
function capExempt(it) {
  return !!it && (it.pinned || it.redline || it.source === 'owner'
    || it.kind === 'appointment' || it.kind === 'correction');
}

export function enforceLongCap(data, { cap = 5, shortTtlDays = 60, now = nowMs(), protectId = '', trim = false } = {}) {
  const capN = Math.max(1, Number(cap) || 5);
  const ttlMs = Math.max(1, Number(shortTtlDays) || 60) * 86400000;
  data.longTerm = Array.isArray(data.longTerm) ? data.longTerm : [];
  data.state = Array.isArray(data.state) ? data.state : [];
  const demoted = [];
  // 上限只管"喂给模型几条"，不再管"存几条"：长期层可以一直变长，注入时按分数取前 N。
  // 真要腾位置才传 trim=true（目前没有调用方）。
  if (!trim) return { cap: capN, demoted, over: Math.max(0, data.longTerm.length - capN) };
  while (data.longTerm.length > capN) {
    // 刚晋升的一条先保住，淘汰一条旧的；否则“刚转正就被挤掉”会白干。
    const pool = data.longTerm.filter((it) => String(it.id) !== String(protectId) && !capExempt(it));
    // 可挤的一条都没有（全是约定/雷区/主人亲口/红线），宁可暂时超限也不动它们
    if (!pool.length) break;
    const ranked = pool.map((it) => ({ it, score: longScore(it, now) }))
      .sort((a, b) => a.score - b.score || (Number(a.it.createdAt) || 0) - (Number(b.it.createdAt) || 0));
    const worst = ranked[0]?.it;
    if (!worst) break;
    data.longTerm = data.longTerm.filter((x) => x !== worst);
    data.state.push({
      id: `st_${Math.random().toString(36).slice(2, 10)}`,
      text: worst.text,
      kind: worst.kind || 'general',
      createdAt: now,
      expiresAt: now + ttlMs,
      hits: 0,
      hitDays: [dayKeyOf(now)],
      scopes: Array.isArray(worst.chats) ? worst.chats.slice() : [],
      fromTier: 'longTerm',
      originalCreatedAt: Number(worst.createdAt) || 0,
      originalHits: Number(worst.hits) || 0,
      originalLastVerified: Number(worst.lastVerified) || 0,
      evidence: worst.evidence || ''
    });
    demoted.push(String(worst.text || '').slice(0, 60));
    audit(data, 'cap-demote', 'state', String(worst.text || '').slice(0, 60));
  }
  return { cap: capN, demoted };
}

/**
 * 上游提取到一条观察 -> 进候选层（同义合并，累加 hits）。
 * 命中已稳定的长期/画像 -> 只加 hits，不新增。
 * 返回 { status: 'duplicate'|'candidate'|'promoted' }
 */
/** 统一的晋升判定：约定/纠错/手工 直接过；其余「跨天够、次数够、模型把握 ≥75」任一即可。
 *  三条晋升路径（工具记满、候选转正、整理判定）都走这一处，避免各写一套阈值互相打架。 */
export function promotionReady({ days = 0, hits = 0, confidence = 0, kind = 'general', manual = false, minHits = 2 } = {}) {
  const min = Math.max(2, Number(minHits) || 2);
  if (manual) return true;
  if (kind === 'appointment' || kind === 'correction') return true;
  return (Number(days) || 0) >= min || (Number(hits) || 0) >= min || (Number(confidence) || 0) >= 75;
}

export function ingestObservation(dir, uid, chatKey, { content, kind = 'general', confidence = 60, name = '', trusted = false, evidence = '', minHits = 3, longCap = 5, shortTtlDays = 60 } = {}) {
  const u = uidOf(uid);
  const text = String(content || '').trim();
  if (!u || !text) return { status: 'skip' };
  const data = readProfile(dir, u) || emptyProfile(u);
  // 别名只认「原文里真的出现过」的名字：模型自己写的名字（"某用户￥"）一旦进别名，
  // 之后每次补主语都会用它，错名会越传越广，这里直接不收。
  if (trusted && name && String(name).trim() && String(name).trim() !== u) {
    if (!data.aliases.includes(String(name).trim())) data.aliases.push(String(name).trim());
  }
  touch(data, chatKey);
  const conf = Number(confidence) || 60;

  const hitLong = data.longTerm.find((it) => sameLongTerm(it.text, text));
  if (hitLong) {
    hitLong.hits = (hitLong.hits || 1) + 1;
    hitLong.lastVerified = nowMs();
    if (conf > (hitLong.confidence || 0)) hitLong.confidence = conf;
    audit(data, 'hit', 'longTerm', text.slice(0, 60));
    writeProfile(dir, data);
    return { status: 'duplicate', id: hitLong.id };
  }

  // 被回落进短期的老条目：再被提到就是"重新激活"—— 命中续命 21 天，
  // 攒够不同天再搬回长期。不这么做，回落过的条目只会拖着到期被归档，永远回不来。
  const hitState = (data.state || []).find((it) => it.text === text || sim(it.text, text) >= 0.78);
  if (hitState) {
    const at = nowMs();
    hitState.hits = (Number(hitState.hits) || 1) + 1;
    hitState.lastSeen = at;
    addHitDay(hitState, at);
    hitState.kind = kind || hitState.kind;
    hitState.expiresAt = at + (Math.max(1, Number(shortTtlDays) || 60) * 86400000);
    const sDays = distinctHitDays(hitState);
    if (sDays >= Math.max(2, Number(minHits) || 3)) {
      data.state = data.state.filter((x) => x !== hitState);
      const back = {
        id: `lt_${Math.random().toString(36).slice(2, 10)}`, text: hitState.text, kind: hitState.kind || 'general',
        confidence: Math.max(conf, Number(hitState.confidence) || 70), status: '稳定',
        createdAt: Number(hitState.originalCreatedAt) || Number(hitState.createdAt) || at,
        lastVerified: at, hits: hitState.hits, source: 'reactivated',
        flag: isSensitive(hitState.text) ? 'sensitive' : '', promoted: false,
        evidence: hitState.evidence || '',
        chats: Array.isArray(hitState.scopes) ? hitState.scopes.slice() : []
      };
      data.longTerm.push(back);
      audit(data, 'reactivate', 'longTerm', String(hitState.text || '').slice(0, 60));
      writeProfile(dir, data);
      return { status: 'reactivated', id: back.id, days: sDays };
    }
    writeProfile(dir, data);
    return { status: 'state-hit', id: hitState.id, days: sDays };
  }

  const hitCand = data.candidates.find((it) => it.text === text || sim(it.text, text) >= 0.78);
  if (hitCand) {
    hitCand.hits = (hitCand.hits || 1) + 1;
    hitCand.lastSeen = nowMs();
    addHitDay(hitCand, nowMs());
    hitCand.kind = kind || hitCand.kind;
    hitCand.confidence = Math.max(Number(hitCand.confidence) || 0, conf);
  } else {
    const at = nowMs();
    data.candidates.push({
      id: `cd_${Math.random().toString(36).slice(2, 10)}`, text, kind,
      confidence: conf, hits: 1, createdAt: at, lastSeen: at, hitDays: [dayKeyOf(at)], evidence: evidence || ''
    });
  }
  const cand = data.candidates.find((it) => it.text === text || sim(it.text, text) >= 0.78);
  // 转正门槛：命中次数到 minHits，或在 minHits 个“不同天”被提到；约定类带时刻，单次就收。
  const min = Math.max(2, Number(minHits) || 3);
  const days = distinctHitDays(cand);
  const hitsN = Math.max(0, Number(cand?.hits) || 0);
  const shouldPromote = cand && promotionReady({ days, hits: hitsN, confidence: cand.confidence, kind: cand.kind, minHits: min });
  if (shouldPromote) {
    const promotedItem = {
      id: `lt_${Math.random().toString(36).slice(2, 10)}`, text: cand.text, kind: cand.kind || 'general',
      confidence: Math.max(conf, 70), status: '稳定', createdAt: cand.createdAt,
      lastVerified: nowMs(), hits: cand.hits, source: 'candidate', flag: isSensitive(cand.text) ? 'sensitive' : '',
      promoted: false, evidence: cand.evidence || '', chats: chatKey ? [String(chatKey)] : []
    };
    data.longTerm.push(promotedItem);
    data.candidates = data.candidates.filter((it) => it !== cand);
    audit(data, 'promote', 'longTerm', cand.text.slice(0, 60));
    const cap = enforceLongCap(data, { cap: longCap, shortTtlDays, now: nowMs(), protectId: promotedItem.id });
    writeProfile(dir, data);
    return { status: 'promoted', id: promotedItem.id, days, cap };
  }
  writeProfile(dir, data);
  return { status: 'candidate' };
}

/**
 * 短期原料（跨群观察池）：这个人不管出现在哪个会话，都写进同一份档案。
 * 只当「最近聊到过什么」喂给模型（每人取最近几条），不直接当长期结论；
 * 同一个意思在不同群/不同天被提到两次，才走 addLongTerm 转正。
 * 返回 { status: 'new'|'hit'|'long'|'duplicate' }
 */
export function ingestShortObservation(dir, uid, chatKey, { content, kind = 'general', evidence = '', source = 'short', name = '', ttlDays = 60, longCap = 5, shortTtlDays = 60, hardCap = 80, allowPromote = true, evidenceMsgId = 0 } = {}) {
  const u = uidOf(uid);
  const text = String(content || '').trim().slice(0, 300);
  if (!u || !text) return { status: 'skip' };
  const data = readProfile(dir, u) || emptyProfile(u);
  if (name && String(name).trim() && String(name).trim() !== u && !data.aliases.includes(String(name).trim())) {
    data.aliases.push(String(name).trim());
  }
  if (name && String(name).trim() && (!data.name || data.name === u)) data.name = String(name).trim();
  touch(data, chatKey);
  data.observations = Array.isArray(data.observations) ? data.observations : [];
  const ttl = Math.max(1, Number(ttlDays) || 60) * 86400000;
  const at = nowMs();
  const ck = String(chatKey || '');
  // 已经是长期结论的，不再占原料池；但上面的别名/名字改动仍要落盘（此前这里直接 return 会丢）
  if (data.longTerm.some((it) => sameLongTerm(it.text, text))) {
    writeProfile(dir, data);
    return { status: 'duplicate' };
  }
  // 同源去重（2.15.2）：模型常把同一句原话拆成好几条近义总结，0.72 的相似度线拦不住 0.70 那种
  // 擦边改写 —— 一句随口的话被拆成碎片，第二条还能把 hits 顶到 2、当场晋升长期，
  // 「跨天复现才算数」的纪律就此失效。所以同一句原话（uid + sourceMsgId）只算一次观察：
  // 只刷新时间、出处、来源范围，不新建、不累加 hits、不触发晋升。
  const msgId = Number(evidenceMsgId) || 0;
  if (msgId) {
    const sameSrc = data.observations.find((it) => Number(it.sourceMsgId) === msgId);
    if (sameSrc) {
      sameSrc.lastSeen = at;
      sameSrc.expiresAt = at + ttl;
      sameSrc.scopes = Array.isArray(sameSrc.scopes) ? sameSrc.scopes : [];
      if (ck && !sameSrc.scopes.includes(ck)) sameSrc.scopes.push(ck);
      if (evidence && !sameSrc.evidence) sameSrc.evidence = String(evidence).slice(0, 120);
      writeProfile(dir, data);
      return { status: 'hit', id: sameSrc.id, sameSource: true };
    }
  }
  const hit = data.observations.find((it) => it.text === text || sim(it.text, text) >= 0.72);
  if (hit) {
    hit.hits = (Number(hit.hits) || 1) + 1;
    hit.lastSeen = at;
    hit.expiresAt = at + ttl;
    hit.scopes = Array.isArray(hit.scopes) ? hit.scopes : [];
    if (ck && !hit.scopes.includes(ck)) hit.scopes.push(ck);   // 跨群命中：来源记全
    if (String(text).length > String(hit.text || '').length) hit.text = text;
    if (evidence && !hit.evidence) hit.evidence = String(evidence).slice(0, 120);
    hit.kind = kind || hit.kind;
    const hitsN = Number(hit.hits) || 0;
    const crossChat = (hit.scopes || []).length > 1;
    // 同一意思第二次出现（或跨群出现，或约定类）→ 转正进长期，之后所有群都能看到
    if (allowPromote && (hitsN >= 2 || crossChat || kind === 'appointment')) {
      // 顺序必须是「先写长期，成功后再移除原料」：反过来的话 addLongTerm 抛错，
      // 原料已经从池子里删掉、长期又没写进去，这条观察就静默丢了。
      try {
        addLongTerm(dir, u, chatKey, {
          content: hit.text, kind: hit.kind || kind, confidence: 75, source: 'short', name,
          longCap, shortTtlDays
        });
      } catch (error) {
        writeProfile(dir, data);
        return { status: 'hit', id: hit.id, error: String(error?.message ?? error) };
      }
      data.observations = data.observations.filter((x) => x !== hit);
      audit(data, 'promote-short', 'longTerm', String(hit.text || '').slice(0, 60));
      writeProfile(dir, data);
      return { status: 'long', id: hit.id, hits: hitsN };
    }
    writeProfile(dir, data);
    return { status: 'hit', id: hit.id };
  }
  data.observations.push({
    id: `ob_${Math.random().toString(36).slice(2, 10)}`,
    text, kind, confidence: 60, hits: 1, createdAt: at, lastSeen: at, scopes: ck ? [ck] : [],
    evidence: String(evidence || '').slice(0, 120), source: String(source || 'short'),
    sourceMsgId: Number(evidenceMsgId) || 0,
    expiresAt: at + ttl
  });
  // 过期/超量的不物理删：挪进档案的 expired 存档，面板和导出还能查
  data.expired = Array.isArray(data.expired) ? data.expired : [];
  const gone = data.observations.filter((x) => Number(x.expiresAt) && Number(x.expiresAt) <= at);
  if (gone.length) {
    data.expired.push(...gone.map((x) => ({ ...x, fromTier: 'observation', expiredAt: at, expiredReason: 'observation-ttl' })));
    data.observations = data.observations.filter((x) => !gone.includes(x));
  }
  const capN = Math.max(10, Number(hardCap) || 80);
  if (data.observations.length > capN) {
    const sorted = data.observations.slice().sort((a, b) => (Number(b.lastSeen) || 0) - (Number(a.lastSeen) || 0));
    const drop = sorted.slice(capN);
    data.expired.push(...drop.map((x) => ({ ...x, fromTier: 'observation', expiredAt: at, expiredReason: 'observation-overflow' })));
    data.observations = sorted.slice(0, capN);
  }
  if (data.expired.length > 300) data.expired = data.expired.slice(-300);
  writeProfile(dir, data);
  return { status: 'new' };
}

/** 人工/整理确认的一条长期结论（直接写长期，做同义合并）。pinned=红线豁免，不参与 stale 下沉。 */
export function addLongTerm(dir, uid, chatKey, { content, kind = 'general', confidence = 75, source = 'consolidate', name = '', pinned = false, longCap = 5, shortTtlDays = 60 } = {}) {
  const u = uidOf(uid);
  const text = normStamp(String(content || '').trim());
  if (!u || !text) return null;
  const data = readProfile(dir, u) || emptyProfile(u);
  if (name && String(name).trim() && String(name).trim() !== u && !data.aliases.includes(String(name).trim())) {
    data.aliases.push(String(name).trim());
  }
  touch(data, chatKey);
  const hit = data.longTerm.find((it) => sameLongTerm(it.text, text));
  if (hit) {
    hit.hits = (hit.hits || 1) + 1;
    hit.lastVerified = nowMs();
    hit.confidence = Math.max(Number(hit.confidence) || 0, Number(confidence) || 0);
    if (source === 'owner') hit.source = 'owner';   // 主人后来亲口确认过的，升级成 owner
    if (pinned) hit.pinned = true;
    if (!Array.isArray(hit.chats)) hit.chats = [];
    if (!hit.chats.includes(String(chatKey))) hit.chats.push(String(chatKey));
    data.candidates = (data.candidates || []).filter((c) => !sameLongTerm(c.text, text));
    enforceLongCap(data, { cap: longCap, shortTtlDays, now: nowMs(), protectId: hit.id });
    writeProfile(dir, data);
    return hit;
  }
  const item = {
    id: `lt_${Math.random().toString(36).slice(2, 10)}`, text, kind, confidence: Number(confidence) || 75,
    status: '稳定', createdAt: nowMs(), lastVerified: nowMs(), hits: 1, source,
    flag: isSensitive(text) ? 'sensitive' : '', promoted: false, pinned: !!pinned,
    chats: chatKey ? [String(chatKey)] : []
  };
  data.longTerm.push(item);
  data.candidates = (data.candidates || []).filter((c) => !sameLongTerm(c.text, text));
  audit(data, 'add', 'longTerm', text.slice(0, 60));
  enforceLongCap(data, { cap: longCap, shortTtlDays, now: nowMs(), protectId: item.id });
  writeProfile(dir, data);
  return item;
}

/** 一批标签（模型压缩出来的）写入档案，同义合并、去碎片、上限 12。 */
export function setTags(dir, uid, chatKey, tags = [], { name = '', limit = 12 } = {}) {
  const u = uidOf(uid);
  const data = readProfile(dir, u) || emptyProfile(u);
  if (name && String(name).trim() && String(name).trim() !== u && !data.aliases.includes(String(name).trim())) {
    data.aliases.push(String(name).trim());
  }
  touch(data, chatKey);
  for (const raw of tags || []) {
    const tag = String(raw || '').trim();
    if (!tag || tag.length < 2 || tag.length > 10) continue;
    const hit = data.persona.tags.find((t) => t.tag === tag
      || sim(t.tag, tag) >= 0.62
      || (new Set([...t.tag].filter((c) => tag.includes(c))).size >= 2 && Math.abs(t.tag.length - tag.length) <= 2));
    if (hit) {
      hit.hits = (hit.hits || 1) + 1;
      // 保留更完整的词形（「说话简短」不能被截成「话简短」）
      if (tag.length > hit.tag.length) hit.tag = tag;
      if (chatKey && !hit.scopes.includes(String(chatKey))) hit.scopes.push(String(chatKey));
    } else {
      data.persona.tags.push({ tag, hits: 1, scopes: chatKey ? [String(chatKey)] : [], confidence: 60, source: 'consolidate' });
    }
  }
  data.persona.tags.sort((a, b) => (b.hits || 0) - (a.hits || 0) || a.tag.length - b.tag.length);
  data.persona.tags = data.persona.tags.slice(0, limit);
  writeProfile(dir, data);
  return data.persona.tags.map((t) => t.tag);
}

/** 画像结论（模型判定稳定的人格/关系句）。 */
export function addTrait(dir, uid, chatKey, { text, dim = '人格', confidence = 70, name = '' } = {}) {
  const u = uidOf(uid);
  const body = normStamp(String(text || '').trim());
  if (!u || !body) return null;
  const data = readProfile(dir, u) || emptyProfile(u);
  if (name && String(name).trim() && String(name).trim() !== u && !data.aliases.includes(String(name).trim())) {
    data.aliases.push(String(name).trim());
  }
  touch(data, chatKey);
  const hit = data.persona.traits.find((t) => t.text === body || sim(t.text, body) >= 0.78);
  if (hit) {
    hit.hits = (hit.hits || 1) + 1;
    hit.lastVerified = nowMs();
    hit.confidence = Math.max(Number(hit.confidence) || 0, Number(confidence) || 0);
    writeProfile(dir, data);
    return hit;
  }
  const item = { id: `pt_${Math.random().toString(36).slice(2, 10)}`, dim, text: body,
    confidence: Number(confidence) || 70, status: '稳定', hits: 1, firstSeen: nowMs(), lastVerified: nowMs(), evidence: [] };
  data.persona.traits.push(item);
  writeProfile(dir, data);
  return item;
}

/** 把一条长期结论升级进人物画像（同一个人的最高层）。升级后长期条目打 promoted 标记，提示词里不再重复。 */
export function promoteLongToTrait(dir, uid, { id = '', text = '', dim = '人格' } = {}) {
  const u = uidOf(uid);
  const data = readProfile(dir, u);
  if (!data) return null;
  const item = id
    ? (data.longTerm || []).find((it) => String(it.id) === String(id))
    : (data.longTerm || []).find((it) => it.text === String(text || '').trim());
  if (!item) return null;
  if (item.promoted) return { already: true, item };
  const trait = addTrait(dir, u, '', {
    text: item.text, dim: dim || '人格', confidence: Number(item.confidence) || 70, name: data.name || ''
  });
  const d2 = readProfile(dir, u);
  const it2 = d2 && (d2.longTerm || []).find((x) => String(x.id) === String(item.id));
  if (it2) {
    it2.promoted = true;
    it2.promotedAt = nowMs();
    it2.traitId = (trait && trait.id) || '';
    audit(d2, 'promote-trait', 'persona', String(it2.text || '').slice(0, 60));
    writeProfile(dir, d2);
  }
  return { item: it2 || item, trait };
}

function label(data) {
  const nm = String(data.name || '').trim();
  return nm && nm !== data.userId ? `${data.userId}（${nm}）` : `QQ:${data.userId}`;
}

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/** 去掉句末标点，避免拼接出「。。；」这种。 */
function tidy(s, n) {
  return clip(s, n).replace(/[。；;，、]+$/u, '');
}

/** 长期条目排序权重：约定最前，其次硬事实（病/钱/家/工作/日程），性格类垫底。 */
function kindWeight(it) {
  if (!it) return 0;
  if (it.kind === 'appointment') return 3;
  if (it.kind === 'fact') return 2;
  return 1;
}


/** 调试：改一条画像结论（文字 / 维度 / 置信度 / 状态）。只改点名的字段。 */
export function updateTrait(dir, uid, { id = '', text, dim, confidence, status } = {}) {
  const u = uidOf(uid);
  const data = readProfile(dir, u);
  if (!data) return null;
  const t = (data.persona?.traits || []).find((x) => String(x.id) === String(id));
  if (!t) return null;
  if (text != null && String(text).trim()) t.text = normStamp(String(text).trim()).slice(0, 300);
  if (dim != null && String(dim).trim()) t.dim = String(dim).trim().slice(0, 20);
  if (confidence != null && Number.isFinite(Number(confidence))) t.confidence = Math.max(0, Math.min(100, Number(confidence)));
  if (status && ['稳定', '观察', '废弃'].includes(String(status))) t.status = String(status);
  t.lastVerified = nowMs();
  audit(data, 'trait-edit', 'persona', String(t.text || '').slice(0, 60));
  writeProfile(dir, data);
  return t;
}

/** 调试：删掉一条画像结论。 */
export function removeTrait(dir, uid, id = '') {
  const u = uidOf(uid);
  const data = readProfile(dir, u);
  if (!data) return 0;
  const list = data.persona?.traits || [];
  const keep = list.filter((x) => String(x.id) !== String(id));
  if (keep.length === list.length) return 0;
  data.persona.traits = keep;
  audit(data, 'trait-del', 'persona', String(id));
  writeProfile(dir, data);
  return 1;
}

/** 降级一：画像 → 长期（从最高层拿下来，回到可读层，longTerm 里重新占一位）。 */
export function demoteTraitToLong(dir, uid, id = '') {
  const u = uidOf(uid);
  const data = readProfile(dir, u);
  if (!data) return null;
  const t = (data.persona?.traits || []).find((x) => String(x.id) === String(id));
  if (!t) return null;
  data.persona.traits = data.persona.traits.filter((x) => String(x.id) !== String(id));
  const hit = (data.longTerm || []).find((x) => sameLongTerm(x.text, t.text));
  if (hit) {
    hit.hits = (Number(hit.hits) || 1) + 1;
    hit.lastVerified = nowMs();
    hit.confidence = Math.max(Number(hit.confidence) || 0, Number(t.confidence) || 0);
    hit.promoted = false;
  } else {
    data.longTerm.push({
      id: `lt_${Math.random().toString(36).slice(2, 10)}`, text: t.text, kind: 'general',
      confidence: Number(t.confidence) || 70, status: '稳定', createdAt: Number(t.firstSeen) || nowMs(),
      lastVerified: nowMs(), hits: Math.max(1, Number(t.hits) || 1), source: 'demote-trait',
      dim: t.dim || '人格', flag: isSensitive(t.text) ? 'sensitive' : '', promoted: false, chats: []
    });
  }
  audit(data, 'demote-trait', 'longTerm', String(t.text || '').slice(0, 60));
  enforceLongCap(data, { cap: 5, shortTtlDays: 21, now: nowMs() });
  writeProfile(dir, data);
  return { text: t.text };
}

/** 降级二：长期 → 候选（不再进提示词，得重新攒够提及次数才转正）。 */
export function demoteLongToCandidate(dir, uid, id = '') {
  const u = uidOf(uid);
  const data = readProfile(dir, u);
  if (!data) return null;
  const it = (data.longTerm || []).find((x) => String(x.id) === String(id));
  if (!it) return null;
  data.longTerm = data.longTerm.filter((x) => String(x.id) !== String(id));
  const hit = (data.candidates || []).find((x) => x.text === it.text || sim(x.text, it.text) >= 0.78);
  if (hit) {
    hit.hits = Math.max(Number(hit.hits) || 1, Number(it.hits) || 1);
    hit.lastSeen = nowMs();
    addHitDay(hit, nowMs());
  } else {
    const at = nowMs();
    data.candidates.push({
      id: `cd_${Math.random().toString(36).slice(2, 10)}`, text: it.text, kind: it.kind || 'general',
      confidence: Number(it.confidence) || 60, hits: 1, createdAt: at,
      lastSeen: at, hitDays: [dayKeyOf(at)], evidence: it.evidence || '', aspect: it.aspect || ''
    });
  }
  audit(data, 'demote-long', 'candidate', String(it.text || '').slice(0, 60));
  writeProfile(dir, data);
  return { text: it.text };
}

/** 自动降级（遗忘曲线）：长期 N 天没再被复核 → 回短期；画像 M 天没再被复核 → 回长期。0 = 不动这一层。 */
/** 越"持久"的类型越该容忍沉默：性格、关系、偏好不是一次性事实，不该按同一把尺子砍。 */
const STICKY_KINDS = new Set(['preference', 'relation', 'general']);

export function demoteStale(dir, { longDays = 0, stickyDays = 0, traitDays = 0, shortTtlDays = 60, longCap = 5 } = {}) {
  const out = { scanned: 0, long: 0, trait: 0, cap: 0, candidates: 0, merged: 0 };
  const now = nowMs();
  try { out.candidates = pruneCandidates(dir, { now }).removed; } catch { /* 清候选失败不影响回落 */ }
  try { out.merged = mergeDuplicateLongTerms(dir, { now }).merged; } catch { /* 合并失败不影响回落 */ }
  const ttlMs = Math.max(1, Number(shortTtlDays) || 60) * 86400000;
  const cutLong = longDays > 0 ? now - longDays * 86400000 : 0;
  // 属性类窗口：stickyDays 为 0 时跟随 longDays（等于旧行为），两者都给 0 就都不动
  const sticky = Number(stickyDays) > 0 ? Number(stickyDays) : Number(longDays);
  const cutSticky = sticky > 0 ? now - sticky * 86400000 : 0;
  const cutTrait = traitDays > 0 ? now - traitDays * 86400000 : 0;
  for (const p of listProfiles(dir)) {
    out.scanned += 1;
    const data = readProfile(dir, p.userId);
    if (!data || data.self) continue;
    let changed = false;
    if (cutLong || cutSticky) {
      data.state = Array.isArray(data.state) ? data.state : [];
      for (const it of (data.longTerm || []).slice()) {
        if (it.kind === 'event' || it.kind === 'appointment' || it.kind === 'correction'
          || it.promoted || it.pinned) continue;
        if (it.source === 'owner') continue;   // 主人亲口交代的，不自动往下沉
        // 性格/关系/偏好按属性类窗口，其余（事实、一次性观察）按通用窗口
        const isSticky = STICKY_KINDS.has(String(it.kind || 'general'));
        const cut = isSticky ? cutSticky : cutLong;
        if (!cut) continue;
        const ref = Math.max(Number(it.lastVerified) || 0, Number(it.createdAt) || 0);
        if (!ref || ref >= cut) continue;
        data.longTerm = data.longTerm.filter((x) => x !== it);
        data.state.push({
          id: `st_${Math.random().toString(36).slice(2, 10)}`, text: it.text, kind: it.kind || 'general',
          createdAt: now, expiresAt: now + ttlMs, hits: 0, hitDays: [dayKeyOf(now)],
          scopes: Array.isArray(it.chats) ? it.chats.slice() : [],
          fromTier: 'longTerm', originalCreatedAt: Number(it.createdAt) || 0,
          originalHits: Number(it.hits) || 0, evidence: it.evidence || ''
        });
        out.long += 1; changed = true;
      }
    }
    if (cutTrait) {
      for (const t of (data.persona?.traits || []).slice()) {
        if (t.pinned) continue;
        const ref = Math.max(Number(t.lastVerified) || 0, Number(t.firstSeen) || 0);
        if (!ref || ref >= cutTrait) continue;
        data.persona.traits = data.persona.traits.filter((x) => x !== t);
        const hit = (data.longTerm || []).find((x) => sameLongTerm(x.text, t.text));
        if (hit) {
          hit.hits = (Number(hit.hits) || 1) + 1;
          hit.lastVerified = now;
          hit.confidence = Math.max(Number(hit.confidence) || 0, Number(t.confidence) || 0);
          hit.promoted = false;
        } else {
          data.longTerm.push({
            id: `lt_${Math.random().toString(36).slice(2, 10)}`, text: t.text, kind: 'general',
            confidence: Number(t.confidence) || 70, status: '稳定', createdAt: Number(t.firstSeen) || now,
            lastVerified: now, hits: Math.max(1, Number(t.hits) || 1), source: 'demote-stale',
            dim: t.dim || '人格', flag: isSensitive(t.text) ? 'sensitive' : '', promoted: false, chats: []
          });
        }
        out.trait += 1; changed = true;
      }
    }
    const cap = enforceLongCap(data, { cap: longCap, shortTtlDays, now });
    out.cap += cap.demoted.length;
    if (cap.demoted.length) changed = true;
    if (changed) {
      audit(data, 'demote-stale', 'mix', `long-${out.long} trait-${out.trait} cap-${out.cap}`);
      writeProfile(dir, data);
    }
  }
  return out;
}

/**
 * 档案层短期（state）过期清理：超过 TTL 先逐条写进记忆根的
 * `_过期记忆留存.jsonl`，写成功后才从档案里删；写失败就整批不删。
 */
/**
 * 候选层的垃圾场问题：只增不减，冷门人物一年也没人看。
 * 超过 maxAgeDays 没再命中、或单人超过 maxPerPerson 条的，先整条写进
 * 记忆根的 _过期候选留存.jsonl，再移出档案（不删）。
 */
export function pruneCandidates(dir, { maxAgeDays = 45, maxPerPerson = 120, now = nowMs() } = {}) {
  const d = profileDir(dir);
  const cut = maxAgeDays > 0 ? now - maxAgeDays * 86400000 : 0;
  const gone = [];
  const touched = [];
  for (const p of listProfiles(d)) {
    const cands = Array.isArray(p.candidates) ? p.candidates.slice() : [];
    if (!cands.length) continue;
    const keep = [];
    for (const c of cands) {
      const ref = Math.max(Number(c.lastSeen) || 0, Number(c.createdAt) || 0);
      if (cut && ref && ref < cut) { gone.push({ ...c, profileUserId: p.userId, name: p.name || '', layer: 'profile.candidates', expiredAt: now, expiredReason: 'candidate-stale' }); continue; }
      keep.push(c);
    }
    if (keep.length > maxPerPerson) {
      keep.sort((a, b) => (Number(b.hits) || 0) - (Number(a.hits) || 0) || (Number(b.lastSeen) || 0) - (Number(a.lastSeen) || 0));
      for (const c of keep.slice(maxPerPerson)) gone.push({ ...c, profileUserId: p.userId, name: p.name || '', layer: 'profile.candidates', expiredAt: now, expiredReason: 'candidate-overflow' });
      keep.length = maxPerPerson;
    }
    if (keep.length !== cands.length) touched.push({ data: p, keep });
  }
  if (!gone.length) return { removed: 0, archived: '' };
  const file = path.join(path.dirname(d), '_过期候选留存.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, gone.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  for (const it of touched) { it.data.candidates = it.keep; audit(it.data, 'prune-candidates', 'candidates', String(it.keep.length)); writeProfile(d, it.data); }
  return { removed: gone.length, archived: file };
}

export function expireProfileShort(dir, { ttlDays = 45, now = nowMs() } = {}) {
  const ttl = Math.max(1, Number(ttlDays) || 60) * 86400000;
  const d = profileDir(dir);
  const expired = [];
  const pending = [];
  for (const p of listProfiles(d)) {
    if (!p) continue;
    const keep = [];
    const gone = [];
    const keepObs = [];
    const goneObs = [];
    for (const s of (Array.isArray(p.state) ? p.state : [])) {
      const base = Number(s.createdAt) || 0;
      const exp = Number(s.expiresAt) || (base ? base + ttl : 0);
      if (exp && exp <= now) {
        gone.push(s);
        expired.push({
          ...s,
          profileUserId: String(p.userId || ''),
          name: String(p.name || ''),
          layer: 'profile.state',
          expiredAt: now,
          expiredReason: 'profile-ttl',
          ttlDays: Math.max(1, Number(ttlDays) || 60)
        });
      } else {
        keep.push(s);
        if (!Number(s.expiresAt) && base) s.expiresAt = base + ttl;
      }
    }
    for (const s of (Array.isArray(p.observations) ? p.observations : [])) {
      const base = Number(s.createdAt) || Number(s.lastSeen) || 0;
      const exp = Number(s.expiresAt) || (base ? base + ttl : 0);
      if (exp && exp <= now) {
        goneObs.push(s);
        expired.push({
          ...s,
          profileUserId: String(p.userId || ''),
          name: String(p.name || ''),
          layer: 'profile.observations',
          expiredAt: now,
          expiredReason: 'observation-ttl',
          ttlDays: Math.max(1, Number(ttlDays) || 60)
        });
      } else {
        keepObs.push(s);
        if (!Number(s.expiresAt) && base) s.expiresAt = base + ttl;
      }
    }
    if (gone.length || goneObs.length) {
      pending.push({ data: p, keep, count: gone.length + goneObs.length, keepObs, goneObs: goneObs.length });
    }
  }
  if (!expired.length) return { removed: 0, profiles: 0, archive: '' };
  const archive = path.join(path.dirname(d), '_过期记忆留存.jsonl');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.appendFileSync(archive, expired.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  let profiles = 0;
  for (const item of pending) {
    item.data.state = item.keep;
    if (Array.isArray(item.keepObs)) item.data.observations = item.keepObs;
    audit(item.data, 'expire-profile', 'state', `${item.count} 条`);
    writeProfile(d, item.data);
    profiles += 1;
  }
  return { removed: expired.length, profiles, archive };
}

// ── O10 第二步 · self-promise（机器人自己的承诺，挂在对方档案下，跨群/跨天跟着人走）──
// 和 longTerm/observations 分开存：不占每人长期 5 条名额，也不参与晋升/降级/过期那套规则。
// 只记「我（机器人）答应对方的事」；对方答应的事仍走 note_impression kind=appointment。

const PROMISE_KEEP_OPEN = 8;      // 每人最多 8 条未兑现，超了收掉最久没动的
const PROMISE_KEEP_TOTAL = 40;    // 每人档案里最多留 40 条（含已兑现/作废）

/** 一条承诺还算不算「还欠着」。过点超过 7 天、或没写时间超过 14 天，就不再往提示词里塞。 */
function selfPromiseActive(sp, now) {
  if (!sp || sp.status !== 'open') return false;
  const text = String(sp.content || '').trim();
  if (!text || isSensitive(text)) return false;
  const due = Number(sp.dueAt) || 0;
  const created = Number(sp.createdAt) || 0;
  if (due && now - due > 7 * 86400000) return false;
  if (!due && created && now - created > 14 * 86400000) return false;
  return true;
}

function activeSelfPromises(data, now = nowMs()) {
  const list = Array.isArray(data?.selfPromises) ? data.selfPromises : [];
  return list.filter((sp) => selfPromiseActive(sp, now)).sort((a, b) => {
    const ad = Number(a.dueAt) || 0;
    const bd = Number(b.dueAt) || 0;
    if (ad && bd) return ad - bd;
    if (ad) return -1;
    if (bd) return 1;
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  });
}

function promiseDueNote(sp, now = nowMs()) {
  const due = Number(sp?.dueAt) || 0;
  if (!due) return '';
  const d = new Date(due);
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return due < now ? `（原定 ${stamp}，已过点）` : `（约 ${stamp}）`;
}

/** 只读：某人还欠着的承诺（已按到期先后排好）。 */
export function listOpenSelfPromises(dir, uid, { now = nowMs() } = {}) {
  return activeSelfPromises(readProfile(dir, uid), now);
}

/**
 * 记一条「我答应对方的事」。同一件事反复说会合并（像 ≥0.72 或互相包含），不重复占位。
 * @returns {{ok:boolean, merged?:boolean, promise?:object, open?:number, error?:string}}
 */
export function addSelfPromise(dir, uid, { content, dueAt = 0, quote = '', chatKey = '', name = '', source = 'auto', now = nowMs() } = {}) {
  try {
    const id = uidOf(uid);
    const text = String(content ?? '').trim().replace(/[。.!！~～]+$/u, '').trim().slice(0, 80);
    if (!id) return { ok: false, error: '没识别到 QQ 号' };
    if (!text) return { ok: false, error: '承诺内容是空的' };
    if (isSensitive(text)) return { ok: false, error: '内容像敏感话题，不记' };
    const data = readProfile(dir, id) || emptyProfile(id);
    if (name && (!data.name || data.name === id)) data.name = String(name).slice(0, 30);
    data.selfPromises = Array.isArray(data.selfPromises) ? data.selfPromises : [];
    const due = Number(dueAt) || 0;
    const open = data.selfPromises.filter((sp) => sp && sp.status === 'open');
    const hit = open.find((sp) => {
      const a = String(sp.content || '');
      return a && (a === text || a.includes(text) || text.includes(a) || sim(a, text) >= 0.72);
    });
    if (hit) {
      hit.hits = (Number(hit.hits) || 1) + 1;
      hit.updatedAt = now;
      if (due && !Number(hit.dueAt)) hit.dueAt = due;
      if (quote && !hit.quote) hit.quote = String(quote).slice(0, 160);
      if (chatKey && !hit.chatKey) hit.chatKey = String(chatKey);
      audit(data, 'self-promise-merge', 'profile', `${text.slice(0, 30)} ×${hit.hits}`);
      touch(data, chatKey);
      writeProfile(dir, data);
      return { ok: true, merged: true, promise: hit, open: activeSelfPromises(data, now).length };
    }
    const rec = {
      id: `sp${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      content: text, quote: String(quote || text).slice(0, 160),
      dueAt: due, chatKey: String(chatKey || ''), createdAt: now, updatedAt: now,
      hits: 1, status: 'open', source: ['auto', 'model', 'owner'].includes(source) ? source : 'auto'
    };
    data.selfPromises.push(rec);
    // 防止账本无限长：未兑现超过 8 条收掉最久没动的；总条数超过 40 先清最老的已兑现/作废
    const stillOpen = data.selfPromises
      .filter((sp) => sp && sp.status === 'open')
      .sort((a, b) => (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0));
    for (let i = 0; stillOpen.length - i > PROMISE_KEEP_OPEN; i += 1) {
      stillOpen[i].status = 'dropped';
      stillOpen[i].droppedAt = now;
      stillOpen[i].droppedReason = 'open-cap';
      stillOpen[i].updatedAt = now;
    }
    if (data.selfPromises.length > PROMISE_KEEP_TOTAL) {
      const dead = data.selfPromises
        .filter((sp) => sp && sp.status !== 'open')
        .sort((a, b) => (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0));
      const cut = new Set(dead.slice(0, data.selfPromises.length - PROMISE_KEEP_TOTAL).map((sp) => sp.id));
      data.selfPromises = data.selfPromises.filter((sp) => !cut.has(sp.id));
    }
    audit(data, 'self-promise-add', 'profile', text.slice(0, 40));
    touch(data, chatKey);
    writeProfile(dir, data);
    return { ok: true, merged: false, promise: rec, open: activeSelfPromises(data, now).length };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/**
 * 销掉一条未兑现承诺（done=做到了 / dropped=不做了作废）。模糊匹配与 supersede_memory 同口径。
 * @returns {{ok:boolean, promise?:object, error?:string, open?:string[], candidates?:string[]}}
 */
export function markSelfPromiseDone(dir, uid, probe, { status = 'done', now = nowMs(), reason = '' } = {}) {
  try {
    const id = uidOf(uid);
    const p = String(probe ?? '').trim();
    if (!id) return { ok: false, error: '没识别到 QQ 号' };
    if (!p) return { ok: false, error: '要销哪条？抄前面几个字' };
    const data = readProfile(dir, id);
    if (!data) return { ok: false, error: '这个人的档案不存在' };
    const open = (Array.isArray(data.selfPromises) ? data.selfPromises : []).filter((sp) => sp && sp.status === 'open');
    const hit = open.filter((sp) => {
      const t = String(sp.content || '');
      return t && (t === p || t.includes(p) || p.includes(t));
    });
    if (!hit.length) return { ok: false, error: `没找到「${p}」这条未兑现承诺`, open: open.map((sp) => sp.content) };
    if (hit.length > 1) return { ok: false, error: `「${p}」匹配到 ${hit.length} 条，说具体一点`, candidates: hit.map((sp) => sp.content) };
    const item = hit[0];
    item.status = status === 'dropped' ? 'dropped' : 'done';
    item.doneAt = now;
    item.updatedAt = now;
    if (reason) item.doneNote = String(reason).slice(0, 80);
    audit(data, item.status === 'done' ? 'self-promise-done' : 'self-promise-drop', 'profile', item.content.slice(0, 40));
    writeProfile(dir, data);
    return { ok: true, promise: item };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

function bucketOf(text) {
  const t = String(text || '');
  if (/说话|语气|口吻|腔|自称|称呼|文白/.test(t)) return 'speech';
  if (/关系|扮演|父皇|母后|姐姐|弟弟|一家|视作|称呼/.test(t)) return 'social';
  if (/情绪|脾气|性格|稳|激动|丧|敏感/.test(t)) return 'mood';
  if (/游戏|吃|爱|喜欢|偏好|玩|技术|插件/.test(t)) return 'hobby';
  return 'other';
}

/**
 * 生成给模型的记忆块（2026-12-21 优化清单 N04：按 Warm-Isle 3.3.5 口径分三块）：
 *   【关于对方】稳定画像与事实（人物画像 + 标签 + 长期结论）
 *   【你们之间】约定与雷区（长期/近期里的 appointment、correction）
 *   【最近发生】其余近期观察（原料池，可能不准、会过期）
 * 只改分组和标题，筛选、排序、每人条数上限与旧版完全一致（迁移零丢条）。
 * 敏感项、机器人本体、过期短期一律不出现。
 * 2026-12-10：其他机器人（botUins）的档案也不进提示词——它的「孤/太子/父皇」
 * 是被双 Bot 互怼写出来的扮演记录，塞进【记忆】段等于给模型当范本学。
 */
let botProfileFilter = () => false;
export function setProfileBotFilter(fn) { botProfileFilter = typeof fn === 'function' ? fn : () => false; }

const DEAL_KINDS = new Set(['appointment', 'correction']);
function dealTag(it) {
  return it?.kind === 'appointment' ? '〔约定·原文〕' : '〔雷区·勿再犯〕';
}

export function buildProfileBlock({ dir, chatKey = '', userIds = null, limits = {} } = {}) {
  const people = [];
  for (const uid of (userIds || [])) {
    if (botProfileFilter(String(uid ?? ''))) continue;
    const data = readProfile(dir, uid);
    if (!data || data.self) continue;
    people.push(data);
  }
  if (!people.length) return { text: '', members: 0, portrait: 0, tags: 0, long: 0, recent: 0, between: 0, promises: 0 };
  const maxPortrait = Math.max(1, Number(limits.portrait) || 3);
  const maxTags = Math.max(1, Number(limits.tags) || 8);
  const maxLong = Math.max(1, Number(limits.long) || 5);
  const maxRecent = Math.max(0, Number(limits.recent) || 2);
  const maxPromises = limits.promises === undefined ? 3 : Math.max(0, Number(limits.promises) || 0);
  const aboutLines = [];
  const betweenLines = [];
  const recentLines = [];
  let portraitN = 0; let tagN = 0; let longN = 0; let recentN = 0; let betweenN = 0; let promiseN = 0;

  const byScore = (a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0) || (Number(b.hits) || 0) - (Number(a.hits) || 0);

  for (const p of people) {
    const about = [];      // 【关于对方】：画像 + 标签（先）+ 长期事实（后）
    const between = [];    // 【你们之间】：约定 / 雷区

    const traits = (p.persona?.traits || []).filter((t) => t.status !== '废弃' && !isSensitive(t.text)).sort(byScore);
    const aboutHead = [];
    if (traits.length) {
      // 同主题只留一条：优先置信度高、文本长（信息全）
      const buckets = new Map();
      for (const t of traits) {
        const k = bucketOf(t.text);
        const cur = buckets.get(k);
        if (!cur) { buckets.set(k, t); continue; }
        const tConf = Number(t.confidence) || 0;
        const cConf = Number(cur.confidence) || 0;
        if (tConf > cConf || (tConf === cConf && String(t.text).length > String(cur.text).length)) buckets.set(k, t);
      }
      const order = ['speech', 'social', 'mood', 'hobby', 'other'];
      const picked = order.map((k) => buckets.get(k)).filter(Boolean).slice(0, maxPortrait);
      portraitN += picked.length;
      aboutHead.push(picked.map((t) => tidy(t.text, 110)).join('；'));
    }
    const tags = (p.persona?.tags || []).filter((t) => !isSensitive(t.tag)).map((t) => t.tag).slice(0, maxTags);
    if (tags.length) {
      tagN += tags.length;
      aboutHead.push(`标签：${tags.join(' · ')}`);
    }
    if (aboutHead.length) about.push(...aboutHead);
    // 长期记忆一层：结论优先；事件流水留在档案里备查，不往提示词里塞（避免设备码、刷屏流水污染语境）
    const conclusions = (p.longTerm || [])
      .filter((it) => it.status !== '废弃' && it.flag !== 'sensitive' && !isSensitive(it.text))
      .filter((it) => it.kind !== 'event')
      // 已升级进画像的，画像里已经在说，别在长期段重复一遍
      .filter((it) => !it.promoted)
      .filter((it) => {
        if (it.kind !== 'appointment') return true;
        const due = Number(it.dueAt) || 0;
        return !due || due > nowMs();
      })
      // 长期时效：只带最近 N 天内出现过/复核过的结论（话题换得快的群，三天前的旧结论基本没用）；
      // 约定不吃时效，留到约定时刻之后由过期清理处理。N=0 表示不限。
      .filter((it) => {
        if (it.kind === 'appointment') return true;
        const days = Number(limits.longTtlDays) || 0;
        if (!days) return true;
        const ref = Math.max(Number(it.lastVerified) || 0, Number(it.createdAt) || 0);
        return !ref || ref >= nowMs() - days * 86400000;
      })
      // 排序：关键事实优先，其次「被提到几次 → 最近一次」
      .sort((a, b) => (b.source === 'owner' ? 1 : 0) - (a.source === 'owner' ? 1 : 0)
        || kindWeight(b) - kindWeight(a)
        || (Number(b.hits) || 0) - (Number(a.hits) || 0)
        || (Math.max(Number(b.lastVerified) || 0, Number(b.createdAt) || 0)) - (Math.max(Number(a.lastVerified) || 0, Number(a.createdAt) || 0))
        || (Number(b.confidence) || 0) - (Number(a.confidence) || 0));
    const picked = conclusions.slice(0, maxLong);
    if (picked.length) {
      longN += picked.length;
      // N04：约定/雷区归【你们之间】（用原文），其余结论归【关于对方】。
      const longFacts = picked.filter((it) => !DEAL_KINDS.has(it.kind));
      const longDeals = picked.filter((it) => DEAL_KINDS.has(it.kind));
      if (longFacts.length) about.push(longFacts.map((it) => tidy(it.text, 110)).join('；'));
      for (const it of longDeals) between.push(`${dealTag(it)}${tidy(it.text, it.kind === 'appointment' ? 120 : 110)}`);
    }
    // 近期印象：跨群原料池里最近聊到的几条，只当"最近印象"，不当结论；
    // 和长期/画像重复的不再占位。私聊与群聊一视同仁（用户已确认可以跨群）。
    if (maxRecent) {
      const now = nowMs();
      const obs = (p.observations || [])
        .filter((it) => it.status !== '废弃' && !it.flag && !isSensitive(it.text))
        .filter((it) => !Number(it.expiresAt) || Number(it.expiresAt) > now)
        .filter((it) => !(p.longTerm || []).some((l) => sameLongTerm(l.text, it.text)))
        .filter((it) => !(p.persona?.traits || []).some((t) => sim(t.text, it.text) >= 0.8))
        .filter((it) => !picked.some((l) => sim(l.text, it.text) >= 0.8))
        .sort((a, b) => (Number(b.lastSeen) || 0) - (Number(a.lastSeen) || 0)
          || (Number(b.hits) || 0) - (Number(a.hits) || 0));
      const pickedObs = obs.slice(0, maxRecent);
      if (pickedObs.length) {
        recentN += pickedObs.length;
        // N04：原料池里的约定/纠正也归【你们之间】，其余才是【最近发生】。
        const obsDeals = pickedObs.filter((it) => DEAL_KINDS.has(it.kind));
        const obsRecent = pickedObs.filter((it) => !DEAL_KINDS.has(it.kind));
        for (const it of obsDeals) between.push(`${dealTag(it)}${tidy(it.text, 110)}`);
        if (obsRecent.length) {
          recentLines.push(`- ${label(p)}：${obsRecent.map((it) => `${tidy(it.text, 90)}${(it.scopes || []).length > 1 ? '（跨群）' : ''}`).join('；')}`);
        }
      }
    }
    if (maxPromises) {
      // O10 第二步：我（机器人）自己答应过、还没兑现的事，按到期先后最多带 3 条，放进【你们之间】。
      const nowP = nowMs();
      const sps = activeSelfPromises(p, nowP).slice(0, maxPromises);
      for (const sp of sps) {
        between.push(`〔我答应过·别忘〕${tidy(sp.content, 110)}${promiseDueNote(sp, nowP)}`);
      }
      promiseN += sps.length;
    }
    if (about.length) aboutLines.push(`- ${label(p)}：${about.join('；')}`);
    if (between.length) { betweenN += between.length; betweenLines.push(`- ${label(p)}：${between.join('；')}`); }
  }

  const parts = [];
  if (aboutLines.length) parts.push('【关于对方 · 稳定画像与事实，可直接引用】', ...aboutLines);
  if (betweenLines.length) parts.push('【你们之间 · 约定与雷区，用原文别改】', ...betweenLines);
  if (recentLines.length) parts.push('【最近发生 · 近期观察，可能不准，会过期】', ...recentLines);
  if (!parts.length) return { text: '', members: people.length, portrait: 0, tags: 0, long: 0, recent: 0, between: 0, promises: 0 };
  return { text: parts.join('\n'), members: people.length, portrait: portraitN, tags: tagN, long: longN, recent: recentN, between: betweenN, promises: promiseN };
}

/** 面板用：某人档案摘要。 */
export function profileSummary(dir, uid) {
  const p = readProfile(dir, uid);
  if (!p) return null;
  return {
    userId: p.userId, name: p.name, aliases: p.aliases, scopes: p.scopes, self: !!p.self,
    portrait: (p.persona?.traits || []).length, tags: (p.persona?.tags || []).map((t) => t.tag),
    long: (p.longTerm || []).filter((it) => it.kind !== 'event').length,
    events: (p.longTerm || []).filter((it) => it.kind === 'event').length,
    shortTerm: (p.state || p.shortTerm || []).length,
    recent: (p.observations || []).length,
    promises: activeSelfPromises(p, nowMs()).length,
    demoted: (p.state || p.shortTerm || []).filter((it) => it.fromTier === 'longTerm').length,
    candidates: (p.candidates || []).length, updatedAt: p.updatedAt
  };
}
