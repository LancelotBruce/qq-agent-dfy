// 小黑盒帖子转发（plugins/xhh-post）
// ─────────────────────────────────────────────────────────────
// 群里有人贴小黑盒帖子链接 → 打开链接抓正文与评论 → 转发封面图
// → 生成内容总结（太长就压缩）→ 提炼评论区在聊什么 → 发回群。
//
// 数据来源（实测 2026-11-20，无需登录态）：
//   GET /bbs/app/link/tree/v2?link_id=<hash>   → result.link.body.text（block JSON 正文）
//   GET /bbs/app/link/tree?link_id=<hash>      → result.comments（评论树）
// 每个请求都要 hkey 签名（hkey + _time + nonce），算法移植自市场技能 xiaoheihe v1.1.0。
//
// 安全线：
//   · allowSenders 白名单，默认只认主人自己的 QQ 号
//   · 同一条链接 10 分钟内只转一次
//   · 抓取限速 1.5s/次，撞验证码冷却 3 分钟，失败只回一句带链接的提示，不刷屏
//   · 总结只发"归纳"，不假装看过视频画面

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { DATA_DIR } from '../../src/config.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

// 真机上插件会被复制到 data*\extension-cache\<hash>\ 里运行，按固定层级推安装根会指到缓存目录，
// 所以向上逐层找：哪一层目录里能读到 data*/config.json（且含 api 段），那一层就是安装根
function detectInstallRoot(from) {
  let dir = path.resolve(from);
  for (let i = 0; i < 8; i++) {
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/^data/i.test(name)) continue;
      try {
        const raw = fs.readFileSync(path.join(dir, name, 'config.json'), 'utf8');
        if (raw.includes('"api"')) return dir;
      } catch { /* 这个 data 目录没有可读的 config，继续找 */ }
    }
  }
  return path.resolve(from);
}
const INSTALL_ROOT = detectInstallRoot(PLUGIN_DIR);

let apiRef = null;
let cfg = () => ({});
let log = () => {};
let warn = () => {};

// ── 日志落盘（插件 api.log 不进主日志，必须自己写）──────────────────
function dataDir() {
  try {
    for (const name of fs.readdirSync(INSTALL_ROOT)) {
      if (!/^data/i.test(name)) continue;
      const d = path.join(INSTALL_ROOT, name);
      try {
        fs.readFileSync(path.join(d, 'config.json'), 'utf8');
        return d;
      } catch { /* 继续 */ }
    }
  } catch { /* ignore */ }
  return INSTALL_ROOT;
}
function logDir() {
  try {
    const names = fs.readdirSync(INSTALL_ROOT);
    for (const name of names) {
      if (!/^data/i.test(name)) continue;
      const probe = path.join(INSTALL_ROOT, name, 'config.json');
      try {
        fs.readFileSync(probe, 'utf8');
        return path.join(INSTALL_ROOT, name, 'logs');
      } catch { /* 继续 */ }
    }
  } catch { /* ignore */ }
  return path.join(INSTALL_ROOT, 'logs');
}
function writeFileLog(level, msg) {
  try {
    const d = logDir();
    fs.mkdirSync(d, { recursive: true });
    const now = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const day = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
    const ts = `${day} ${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;
    fs.appendFileSync(path.join(d, `xhh-post-${day}.log`), `[${ts}] [${level}] ${msg}\n`, 'utf8');
  } catch { /* ignore */ }
}

// ── 配置 ────────────────────────────────────────────────────────────────
function settings() {
  const c = cfg() || {};
  const num = (v, d, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min) return d;
    return max && n > max ? max : n;
  };
  return {
    allowSenders: String(c.allowSenders ?? '').trim(),
    commentCount: num(c.commentCount, 8, 1, 20),
    summaryChars: num(c.summaryChars, 220, 60, 600),
    maxTextChars: num(c.maxTextChars, 800, 100, 3000),
    memeChars: num(c.memeChars, 800, 200, 2000),
    sendImages: c.sendImages === true,
    useModel: c.useModel !== false,
    cookie: String(c.cookie ?? '').trim(),
    timeoutMs: num(c.timeoutMs, 20000, 5000, 60000),
    modelMaxTokens: num(c.modelMaxTokens, 900, 200, 2000),
    maxImages: num(c.maxImages, 3, 1, 9),
    visionChars: num(c.visionChars, 220, 60, 500),
    // 喂给模型的楼层数：比展示楼层多，才不会把后面几楼的声音整类漏掉
    feedLimit: num(c.feedLimit, 20, 3, 50)
  };
}

// ── 签名（小黑盒要求的 hkey / _rnd）───────────────────────────────────
const ALPHABET = 'AB45STUVWZEFGJ6CH01D237IXYPQRKLMN89';
const SALT = 'Z7mFG4tQp9Ws2LxB8H';
const md5 = (s) => createHash('md5').update(s).digest('hex');
const _double = (v) => ((v << 1) ^ (v & 128 ? 27 : 0)) & 255;
const _three = (v) => _double(v) ^ v;
const _nine = (v) => _three(_double(v));
const _eleven = (v) => _nine(_three(_double(v)));
const _thirteen = (v) => _eleven(v) ^ _nine(v) ^ _three(v);
const mapChars = (value, alphabet) => [...String(value)].map((c) => alphabet[c.charCodeAt(0) % alphabet.length]).join('');

function sign(pathname, timestamp, nonce) {
  const norm = '/' + pathname.split('/').filter(Boolean).join('/') + '/';
  const parts = [
    mapChars(String(timestamp + 1), ALPHABET.slice(0, -2)),
    mapChars(norm, ALPHABET),
    mapChars(nonce, ALPHABET)
  ];
  const maxLen = Math.max(...parts.map((p) => p.length));
  let seed = '';
  for (let i = 0; i < maxLen; i++) seed += (parts[0][i] || '') + (parts[1][i] || '') + (parts[2][i] || '');
  seed = seed.slice(0, 20);
  const digest = md5(seed);
  const L = digest.length;
  const a = digest.charCodeAt(L - 6);
  const b = digest.charCodeAt(L - 5);
  const c = digest.charCodeAt(L - 4);
  const d = digest.charCodeAt(L - 3);
  const mixed = [
    _thirteen(a) ^ _eleven(b) ^ _nine(c) ^ _three(d),
    _three(a) ^ _thirteen(b) ^ _eleven(c) ^ _nine(d),
    _nine(a) ^ _three(b) ^ _thirteen(c) ^ _eleven(d),
    _eleven(a) ^ _nine(b) ^ _three(c) ^ _thirteen(d)
  ];
  const checksum = (mixed[0] + mixed[1] + mixed[2] + mixed[3] + digest.charCodeAt(L - 2) + digest.charCodeAt(L - 1)) % 100;
  return mapChars(digest.slice(0, 5), ALPHABET.slice(0, -4)) + String(checksum).padStart(2, '0');
}

function signedParams(pathname) {
  const _time = Math.floor(Date.now() / 1000);
  const nonce = md5(`${_time}${randomBytes(16).toString('hex')}`).toUpperCase();
  return { hkey: sign(pathname, _time, nonce), _time, nonce };
}

function workshopRnd(nonce, _time) {
  return '15:' + createHmac('sha256', SALT).update(`${SALT}${nonce}${_time}:${nonce}`).digest('hex');
}

// ── 限速 ────────────────────────────────────────────────────────────────
let lastCallAt = 0;
let coolUntil = 0;
const MIN_GAP_MS = 2500;
const CAPTCHA_COOL_MS = 30 * 60 * 1000;

// 风控冷却要跨进程生效：否则一重启(或每次离线测试)就从头撞墙
const STATE_FILE = path.join(dataDir(), 'xhh-post-state.json');
function loadCoolUntil() {
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const t = Number(j?.captchaUntil) || 0;
    if (t > Date.now()) coolUntil = t;
    return t;
  } catch { return 0; }
}
function saveCoolUntil(t) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    // tmp + rename 原子替换：写一半被重启也不会留下半截 JSON（那样冷却会被静默清空）
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ captchaUntil: t, at: new Date().toISOString() }, null, 2), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  } catch { /* ignore */ }
}
loadCoolUntil();

async function throttle() {
  if (Date.now() < coolUntil) {
    const left = coolUntil - Date.now();
    // 冷却期不干等：短就等，长就直接跳过，别把消息拖死
    if (left > 15000) {
      const err = new Error(`小黑盒风控冷却中，还有 ${Math.round(left / 60000)} 分钟`);
      err.code = 'COOLDOWN';
      throw err;
    }
    warn(`小黑盒风控冷却中，等待 ${Math.round(left / 1000)}s`);
    await new Promise((r) => setTimeout(r, left + 500));
  }
  const gap = Date.now() - lastCallAt;
  if (gap < MIN_GAP_MS) await new Promise((r) => setTimeout(r, MIN_GAP_MS - gap));
  lastCallAt = Date.now();
}

function netFetch(url, init = {}) {
  const f = apiRef?.http?.fetch;
  if (typeof f === 'function') return f(url, init);
  // 裸 fetch 没有超时：宿主 http 能力缺失（离线脚本、降级路径）时会一直挂着
  const signal = init.signal ?? AbortSignal.timeout(settings().timeoutMs);
  return fetch(url, { ...init, signal });
}

async function xhhGet(pathname, params = {}, { signal } = {}) {
  await throttle();
  const s = settings();
  const signed = signedParams(pathname);
  const query = {
    os_type: 'web', app: 'heybox', x_client_type: 'web', x_os_type: 'Mac',
    x_app: 'heybox', x_client_version: '999.999.999', version: '999.0.4',
    ...params, hkey: signed.hkey, _time: signed._time, nonce: signed.nonce
  };
  const url = `https://api.xiaoheihe.cn${pathname}?${new URLSearchParams(query).toString()}`;
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36',
    Origin: 'https://www.xiaoheihe.cn',
    Referer: 'https://www.xiaoheihe.cn/',
    Accept: 'application/json'
  };
  if (s.cookie) headers.Cookie = s.cookie;

  const res = await netFetch(url, { headers, signal });
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  const status = json?.status ?? '';
  if (status === 'show_captcha') {
    coolUntil = Date.now() + CAPTCHA_COOL_MS;
    saveCoolUntil(coolUntil);
    const err = new Error('小黑盒要求验证码（请求太频繁）');
    err.code = 'CAPTCHA';
    throw err;
  }
  if (status === 'login') {
    const err = new Error('小黑盒要求登录态');
    err.code = 'LOGIN';
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.code = 'HTTP';
    throw err;
  }
  return { json, status, text };
}

// ── 链接解析 ────────────────────────────────────────────────────────────
const XHH_URL_RE = /https?:\/\/(?:[\w-]+\.)*xiaoheihe\.cn\/[^\s"'<>]*/gi;

/** 小黑盒帖子 id 只有两种形态：hash（10~16 位 hex）和纯数字 linkid。 */
function isRealLinkId(id) {
  return /^[0-9a-f]{10,16}$/i.test(id) || /^\d{6,}$/.test(id);
}

function parseLinkId(raw) {
  const s = String(raw || '').trim();
  const m =
    s.match(/\/app\/bbs\/link\/([0-9a-z]+)/i) ||
    s.match(/[?&]link_id=([0-9a-z]+)/i) ||
    s.match(/\/link\/([0-9a-z]+)/i);
  if (!m) return '';
  return isRealLinkId(m[1]) ? m[1] : '';
}

/** 从一段消息里抽出所有小黑盒帖子链接（正确处理 QQ 卡片的 [] 包裹）。 */
function extractPosts(text) {
  const body = String(text || '');
  const out = [];
  for (const raw of body.match(XHH_URL_RE) || []) {
    const url = raw.replace(/[\]\[)(）】，。、！？]+$/g, '');
    const id = parseLinkId(url);
    if (!id) continue;
    const canon = `https://www.xiaoheihe.cn/app/bbs/link/${id}`;
    if (!out.some((x) => x.id === id)) out.push({ id, url: canon });
  }
  return out;
}

// ── 抓取 ────────────────────────────────────────────────────────────────
function stripHtml(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\[cube_[^\]]+\]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseBlocks(text) {
  if (!text) return [];
  try {
    const arr = JSON.parse(text);
    if (!Array.isArray(arr)) return [];
    return arr.map((b) => ({
      type: String(b.type || 'text'),
      text: String(b.text || ''),
      url: String(b.url || b.img?.url || b.image?.url || ''),
      live_url: String(b.live_url || b.video?.url || ''),
      width: b.width ? Number(b.width) : null,
      height: b.height ? Number(b.height) : null
    }));
  } catch {
    return [{ type: 'text', text: String(text), width: null, height: null }];
  }
}

async function fetchPost(id, { signal } = {}) {
  const r = await xhhGet('/bbs/app/link/tree/v2', {
    link_id: id, page: 1, is_first: 1, index: 1, owner_only: 0, offset: 0, limit: 3
  }, { signal });
  const link = r.json?.result?.link;
  if (!link) throw new Error('接口没返回帖子内容（可能已删除）');
  const body = link.body || {};
  const blocks = parseBlocks(body.text);
  const share = link.share_info || {};
  const sd = share.share_data || {};
  const textParts = blocks.filter((b) => b.type === 'text').map((b) => stripHtml(b.text)).filter(Boolean);
  const text = textParts.join('\n').trim();
  const imgs = blocks
    .filter((b) => b.type === 'img' && b.url)
    .map((b) => String(b.url).replace(/%3E$/i, '').trim())
    .filter(Boolean);
  return {
    id,
    numericId: String(body.link_id || ''),
    title: String(body.title || sd.share_title || '').trim(),
    author: (body.user || {}).username || (body.user || {}).nickname || '',
    linkStyle: body.link_style ?? null,
    text,
    textLen: text.length,
    blocks,
    images: imgs,
    imageCount: imgs.length,
    liveVideos: blocks.filter((b) => b.live_url).map((b) => String(b.live_url)).slice(0, 2),
    cover: String(sd.share_img || '').trim(),
    shareUrl: `https://www.xiaoheihe.cn/app/bbs/link/${id}`,
    commentNum: link.stats?.comment_num ?? 0,
    favourCount: link.stats?.favour_count ?? 0,
    topics: (body.bbs_topics || body.topics || []).map((t) => t.name || t.topic_name).filter(Boolean),
    desc: stripHtml(sd.share_desc || '')
  };
}

// 兜底：接口被风控时，从网页版的 meta 拿标题 / 摘要 / 封面（www 域名不吃接口那套风控）
function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

async function fetchPostHtml(id, { signal } = {}) {
  const url = `https://www.xiaoheihe.cn/app/bbs/link/${id}`;
  const res = await netFetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml'
    },
    signal
  });
  const html = await res.text().catch(() => '');
  const pick = (re) => {
    const m = html.match(re);
    return m ? decodeEntities(m[1]).trim() : '';
  };
  const title = pick(/<meta[property="og:title"]\s+content="([^"]*)"/i)
    || pick(/<title>([^<]*)<\/title>/i);
  const desc = pick(/<meta\s+name="description"\s+content="([^"]*)"/i)
    || pick(/<meta\s+content="([^"]*)"\s+name="description"/i);
  const cover = pick(/<meta[property="og:image"]\s+content="([^"]*)"/i)
    || (html.match(/https?:\/\/[^"'\s\\]*imgheybox[^"'\s\\]*/) || [''])[0].split('?')[0];
  if (!title && !desc) throw new Error('网页版也没取到内容');
  const text = desc.replace(/\s+/g, ' ').trim();
  return {
    id,
    numericId: '',
    title: title.replace(/\s*[-|]\s*小黑盒.*$/, '').trim(),
    author: '',
    linkStyle: null,
    text,
    textLen: text.length,
    blocks: [],
    cover,
    shareUrl: url,
    commentNum: 0,
    favourCount: 0,
    topics: [],
    desc: text,
    degraded: true
  };
}

// 评论树是"主评论 + 它的回复"混在一个 comment 数组里（回复带 replyid）。
// 旧版把它们拍平后按楼层顺序取前 N 条，等于随机丢掉高赞楼；这里按"赞"挑楼，
// 每条楼带 2 条高赞回复，并且用接口自带的 is_meaningless 先把水贴筛掉。
async function fetchComments(id, { limit = 8, signal } = {}) {
  const r = await xhhGet('/bbs/app/link/tree', {
    link_id: id, page: 1, is_first: 1, index: 1, owner_only: 0, offset: 0,
    // 多拉一些回来自己排，不依赖接口排序语义
    limit: Math.min(50, Math.max(limit * 3, 20)),
    sort_filter: 'oldest'
  }, { signal });
  const groups = r.json?.result?.comments || [];
  const tops = [];
  const byId = new Map();
  const toItem = (c) => {
    const u = c.user || {};
    return {
      id: String(c.commentid ?? ''),
      user: u.username || u.nickname || `用户${c.userid}`,
      text: stripHtml(c.text || ''),
      up: Number(c.up) || 0,
      isOwner: Boolean(c.is_link_owner),
      isAward: Boolean(c.is_author_award),
      isMeaningless: Boolean(c.is_meaningless),
      isTop: Boolean(c.is_top),
      childNum: Number(c.child_num) || 0,
      replies: []
    };
  };
  // 先把主评论收齐建索引，再把回复挂回去（回复可能排在主评论前面）
  for (const g of groups) for (const c of g.comment || []) {
    if (c.replyid) continue;
    const item = toItem(c);
    if (!item.text) continue;
    tops.push(item);
    if (item.id) byId.set(item.id, item);
  }
  for (const g of groups) for (const c of g.comment || []) {
    if (!c.replyid) continue;
    const item = toItem(c);
    if (!item.text) continue;
    const parent = byId.get(String(c.replyid));
    if (parent) parent.replies.push(item);
  }
  // 楼主置顶 → 赞数，水贴（接口标了 meaningless 又没人赞）直接丢
  const rank = (a) => (a.isTop ? 1e9 : 0) + a.up;
  const out = [];
  for (const t of tops.filter((x) => !(x.isMeaningless && x.up === 0)).sort((a, b) => rank(b) - rank(a))) {
    if (out.length >= limit) break;
    t.replies = t.replies
      .filter((x) => !(x.isMeaningless && x.up === 0))
      .sort((a, b) => b.up - a.up)
      .slice(0, 2);
    out.push(t);
  }
  return out;
}

// ── 模型调用（读应用自身的 api 配置，避免依赖插件拿不到的 llm 能力）────
let apiCfgCache = null;
let apiCfgAt = 0;
const API_CFG_TTL_MS = 60 * 1000; // 控制台换渠道/改 Key，等一分钟自动生效，不用重启客户端

// 模型健康状态：写进「插件工作进度」面板，出问题时不必翻日志
let modelState = { ok: null, at: 0, keySource: '', provider: '', lastError: '' };

/**
 * 1.3.1：按 api.provider 去 providers[] / dshProviderKeys 取 Key。
 * 为什么：config.api.apiKey 是历史字段，控制台换渠道只动 providers[]，两者会错配。
 * 12-10 起 api.apiKey 一直是天翼那把 55 位 Key，而 baseUrl 是 api.deepseek.com，
 * 插件每次调用都 401、静默降级成规则摘要，藏了一整天；宿主自身对话却正常，
 * 因为宿主按 provider id 取 Key，只有读 api.apiKey 的插件会中招。
 */
function pickProvider(cfgJson, providerId) {
  const providers = cfgJson?.providers;
  const list = Array.isArray(providers)
    ? providers
    : (providers && typeof providers === 'object'
      ? Object.entries(providers).map(([k, v]) => ({ id: k, ...(v || {}) }))
      : []);
  const id = String(providerId || '');
  const p = id ? list.find((x) => String(x?.id || '') === id) : null;
  const dsh = (cfgJson?.dshProviderKeys && typeof cfgJson.dshProviderKeys === 'object') ? cfgJson.dshProviderKeys : {};
  const providerKey = p?.apiKey ? String(p.apiKey) : '';
  const dshKey = id && dsh[id] ? String(dsh[id]) : '';
  return {
    id,
    entry: p,
    // providers[] 里两种写法都出现过：内置的 deepseek-cloud 用 baseURL，控制台新建的用 baseUrl
    baseUrl: String(p?.baseUrl || p?.baseURL || p?.base_url || '').replace(/\/+$/, ''),
    key: providerKey || dshKey,
    keySource: providerKey ? 'providers' : (dshKey ? 'dshProviderKeys' : '')
  };
}

/**
 * 1.3.1：按 api.provider / api.visionProvider 分别去 providers[] / dshProviderKeys 取 Key。
 * 为什么：config.api.apiKey 是历史字段，控制台换渠道只动 providers[]，两者会错配。
 * 12-10 起 api.apiKey 一直是天翼那把 55 位 Key，配的却是 deepseek 的 baseUrl，
 * 插件每次调用都 401、静默降级成规则摘要，藏了一整天；宿主自身对话却正常，
 * 因为宿主按 provider id 取 Key，只有读 api.apiKey 的插件会中招。
 * 视觉模型常常和主模型不同渠道（visionProvider 指向别家），也必须分开取，否则模型名对不上。
 */
function resolveApiEndpoint(cfgJson, a) {
  const main = pickProvider(cfgJson, a?.provider);
  const apiKey = main.key || (a?.apiKey ? String(a.apiKey) : '');
  if (!apiKey) return null;
  const baseUrl = String(main.baseUrl || a?.baseUrl || '').replace(/\/+$/, '');
  if (!baseUrl) return null;
  const vId = String(a?.visionProvider || a?.provider || '');
  const vis = vId && vId !== main.id ? pickProvider(cfgJson, vId) : main;
  return {
    baseUrl,
    apiKey,
    keySource: main.key ? main.keySource : 'api.apiKey',
    providerId: main.id,
    visionBaseUrl: String(vis.baseUrl || baseUrl).replace(/\/+$/, ''),
    visionApiKey: vis.key || apiKey,
    visionKeySource: vis.key ? vis.keySource : (main.key ? main.keySource : 'api.apiKey'),
    visionProviderId: vId || main.id
  };
}
function readApiConfig() {
  if (apiCfgCache && Date.now() - apiCfgAt < API_CFG_TTL_MS) return apiCfgCache;
  apiCfgCache = null;
  const scanned = [];
  try {
    for (const name of fs.readdirSync(INSTALL_ROOT)) {
      if (!/^data/i.test(name)) continue;
      const f = path.join(INSTALL_ROOT, name, 'config.json');
      let raw = '';
      try {
        raw = fs.readFileSync(f, 'utf8');
      } catch (e) {
        scanned.push(`${name}:读不到(${e?.code || e?.message})`);
        continue;
      }
      let cfgJson;
      try {
        cfgJson = JSON.parse(raw);
      } catch {
        scanned.push(`${name}:JSON坏`);
        continue;
      }
      const a = cfgJson?.api || {};
      const resolved = resolveApiEndpoint(cfgJson, a);
      if (resolved) {
        apiCfgCache = {
          baseUrl: resolved.baseUrl,
          apiKey: resolved.apiKey,
          keySource: resolved.keySource,
          providerId: resolved.providerId,
          visionBaseUrl: resolved.visionBaseUrl,
          visionApiKey: resolved.visionApiKey,
          visionKeySource: resolved.visionKeySource,
          visionProviderId: resolved.visionProviderId,
          model: String(a.model || ''),
          visionModel: String(a.visionModel || a.model || ''),
          visionEnabled: a.vision === true,
          temperature: Number(a.temperature) || 0.5,
          timeoutMs: Number(a.timeoutMs) || 120000
        };
        apiCfgAt = Date.now();
        return apiCfgCache;
      }
      scanned.push(`${name}:没有可用的 baseUrl/apiKey`);
    }
  } catch (e) {
    warn(`读模型配置失败：${e?.message ?? e}`);
  }
  warn(`[调试] 模型配置没找到，扫描结果：${scanned.join(' | ') || '(一个 data 目录都没看到)'}；INSTALL_ROOT=${INSTALL_ROOT}`);
  return null;
}

async function chatJson(messages, { maxTokens = 900, temperature = 0.5, signal, model, thinking, vision = false } = {}) {
  const a = readApiConfig();
  if (!a) throw new Error('没找到模型配置');
  const baseUrl = vision ? (a.visionBaseUrl || a.baseUrl) : a.baseUrl;
  const apiKey = vision ? (a.visionApiKey || a.apiKey) : a.apiKey;
  let res;
  try {
    res = await netFetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: model || a.model,
        messages,
        max_tokens: maxTokens,
        temperature,
        stream: false,
        ...(thinking ? { thinking } : {})
      }),
      signal: signal ?? AbortSignal.timeout(Math.min(a.timeoutMs, 90000))
    });
  } catch (e) {
    noteModelFail(e, { baseUrl, keySource: vision ? a.visionKeySource : a.keySource, providerId: vision ? a.visionProviderId : a.providerId });
    throw e;
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    const err = new Error(`模型 HTTP ${res.status} ${t.slice(0, 120)}`);
    err.httpStatus = res.status;
    err.auth = res.status === 401 || res.status === 403;
    noteModelFail(err, { baseUrl, keySource: vision ? a.visionKeySource : a.keySource, providerId: vision ? a.visionProviderId : a.providerId });
    throw err;
  }
  const j = await res.json();
  const content = j?.choices?.[0]?.message?.content ?? '';
  noteModelOk({ keySource: vision ? a.visionKeySource : a.keySource, providerId: vision ? a.visionProviderId : a.providerId });
  return String(content);
}

function cleanJson(text) {
  const s = String(text || '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fence ? fence[1] : s;
  const a = raw.indexOf('{');
  const b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(raw.slice(a, b + 1)); } catch { return null; }
}

/** 规则兜底：没有模型时也要给出能看的东西。 */
function ruleSummary(post, { maxChars }) {
  const src = post.text || post.desc || '';
  if (!src) return post.linkStyle === 101 ? '这条是短视频/动态帖，没有文字正文，看图就行。' : '';
  const clean = src.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  // 按句子切，尽量取到 maxChars
  const parts = clean.split(/(?<=[。！？!?；;])\s*/);
  let out = '';
  for (const p of parts) {
    if ((out + p).length > maxChars) break;
    out += p;
  }
  return (out || clean.slice(0, maxChars)).trim() + '…';
}

// 帖子"实际可读的内容"：正文优先；没有正文时 desc 只有不是推广语才算数
const AD_DESC_RE = /^(?:下载小黑盒|打开小黑盒|立即下载|安装小黑盒|小黑盒[^。]{0,8}(?:查看|了解)更多)/;
function bodyOf(post) {
  const text = String(post.text || '').trim();
  if (text) return text;
  const desc = String(post.desc || '').trim();
  if (desc && !AD_DESC_RE.test(desc) && desc.length >= 12) return desc;
  return '';
}

// 硬截断：优先在句号处收尾，别把一句话切一半
function clampText(text, limit) {
  const t = String(text || '').trim();
  if (!t || t.length <= limit) return t;
  const parts = t.split(/(?<=[。！？!?；;])\s*/);
  let out = '';
  for (const p of parts) {
    if ((out + p).length > limit) break;
    out += p;
  }
  if (!out) return t.slice(0, limit - 1) + '…';
  return out.trim() + (out.length < t.length ? '…' : '');
}

// 没有模型时的"话题"：直接挑几条评论原句
function commentTopics(comments, n = 2) {
  return (comments || [])
    .map((c) => stripLinks((c && c.text) || '').replace(/\s+/g, ' ').trim())
    .filter((t) => t.length >= 8 && !/^[a-z0-9]+$/i.test(t))
    .slice(0, n)
    .map((t) => t.slice(0, 30));
}

// 帖子体裁：资讯 / 攻略 / 评测 / 观点 / 玩梗。梗帖不能走"压缩总结"，
// 原文就是作品本身，压一句就毁一句。
const POST_KINDS = new Set(['news', 'guide', 'review', 'opinion', 'meme']);

// 喂给模型的评论素材：主评论带赞数、楼主/作者赞过标记，下面挂 2 条高赞回复。
// 拍平成一句话喂进去，模型分不清谁在接谁，也就分不清"接梗"和"自己另起话题"。
function commentDigest(comments) {
  return (comments || []).map((c, i) => {
    const flags = [];
    if (c.isOwner) flags.push('楼主');
    if (c.isAward) flags.push('作者赞过');
    const mark = [];
    if (c.up) mark.push(`${c.up} 赞`);
    if (flags.length) mark.push(flags.join('、'));
    const head = `${i + 1}. ${c.user}${mark.length ? `（${mark.join('，')}）` : ''}：${String(c.text || '').replace(/\s+/g, ' ').trim()}`;
    const reps = (c.replies || [])
      .map((r) => `    └ ${r.user}${r.up ? `（${r.up} 赞）` : ''}：${String(r.text || '').replace(/\s+/g, ' ').trim()}`);
    return [head, ...reps].join('\n');
  }).join('\n');
}

// 模型偶尔会把"用户名：评论原文"整段塞进话题，或者只剩一个"标签 · "空壳。
// 这里只做格式清洗，不改内容；水贴不给位置。
function tidyTopics(list) {
  return (Array.isArray(list) ? list : [])
    .map((t) => String(t || '').trim().replace(/\s+/g, ' '))
    .filter((t) => t && t.length <= 20 && !/^水\s*·/.test(t) && !/^[^·]{1,3}·$/.test(t))
    .slice(0, 4);
}

// 评论分类：模型只负责"每条楼归哪类"，声量（几楼在说）由代码数——别让模型自己报"多数/少数"，
// 它对声量的判断经常和真实楼数对不上，还会为了写短把整整一类并掉。
// 1.3.2 补了五类高频但原来会被吞掉的：纠错 / 共鸣 / 求资源 / 对线 / 催更。
// 原来这些楼不是被塞进"观点"，就是被"实测""疑问""嘲讽"吸收，评论区那种"七嘴八舌"的味道就没了。
const COMMENT_TAGS = [
  '接梗', '补设定', '纠错', '共鸣', '实测', '求资源', '疑问',
  '观点', '质疑口径', '对线', '吐槽帖本身', '催更', '嘲讽', '水'
];

// 评论里贴的原帖链接、截图链接不能带进话题文案。模型还会把链接截断成
// "https://www.xiao…" 这种半截，所以从协议头一直清到空白或中文标点为止。
function stripLinks(text) {
  return String(text || '')
    .replace(/(?:https?:\/\/|www\.)[^\s，。；、）)]*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[，,、；;:：]+$/, '')
    .replace(/…+$/, '')
    .trim();
}

function gistOf(text, n = 16) {
  const t = stripLinks(text).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

// 模型常把"质疑这个榜/这个平台"顺手写成观点或疑问。只在它落到这两类、且文本确实在说
// 平台或统计时才纠偏成质疑口径——不做关键词大分类，避免把正常观点也拖进来。
const CALIBER_HINT = /openrouter|聚合平台|榜单|统计|口径|份额|数据来源|样本/i;
function refineTag(text, tag) {
  if ((tag === '观点' || tag === '疑问') && CALIBER_HINT.test(String(text || ''))) return '质疑口径';
  return tag;
}

// 把逐楼归类聚合成"标签 · 概括（N 楼）"。未归类的楼只要有赞或有点字数，兜到"观点"，
// 避免某一类被模型整体漏掉时在文案里彻底消失。
function composeTopics(comments, buckets, { max = 6 } = {}) {
  const list = Array.isArray(comments) ? comments : [];
  if (!list.length) return [];
  const marks = new Map();
  for (const b of (Array.isArray(buckets) ? buckets : [])) {
    const i = Number(b && (b.i ?? b.index ?? b.n));
    if (!Number.isInteger(i) || i < 1 || i > list.length) continue;
    const tag = String((b && b.tag) || '').trim();
    if (!COMMENT_TAGS.includes(tag) || tag === '水') continue;
    if (marks.has(i)) continue;
    marks.set(i, { tag: refineTag(list[i] && list[i].text, tag), gist: String((b && (b.gist || b.text)) || '').trim() });
  }
  const orphans = [];
  for (let i = 0; i < list.length; i++) {
    if (marks.has(i + 1)) continue;
    const c = list[i];
    const up = Number((c && c.up) || 0) || 0;
    const text = String((c && c.text) || '').trim();
    if (up >= 2 || text.length >= 15) orphans.push({ c, up });
  }

  const groups = new Map();
  const add = (tag, c, gist) => {
    if (!groups.has(tag)) groups.set(tag, { tag, count: 0, top: -1, gists: [] });
    const g = groups.get(tag);
    g.count += 1;
    const up = Number((c && c.up) || 0) || 0;
    if (up > g.top) g.top = up;
    // 同一类里的楼各说各的，只留最高赞那句会把另外两楼的要点又吞掉；留两个要点就够看
    const cleaned = stripLinks(gist);
    const text = String(cleaned || gistOf(c && c.text)).trim();
    if (text && !g.gists.includes(text) && g.gists.length < 2) g.gists.push(text);
  };
  for (let i = 0; i < list.length; i++) {
    const m = marks.get(i + 1);
    if (m) add(m.tag, list[i], m.gist);
  }
  for (const o of orphans) add('观点', o.c, '');

  return [...groups.values()]
    .sort((a, b) => (b.count - a.count) || (b.top - a.top))
    .slice(0, max)
    .map((g) => `${g.tag} · ${g.gists.map((x) => gistOf(x, 20)).join('；')}（${g.count} 楼）`);
}

// 配图物理特征：接口 block 里自带宽高，不额外发任何请求。
// 只用来帮文本模型判断"信息是不是全在长图里"，不把画面内容透给它。
function figureHint(post) {
  const imgs = (post.blocks || []).filter((b) => b.type === 'img');
  const n = Number(post.imageCount) || imgs.length || 0;
  if (!n) return '';
  const dims = imgs.map((b) => (b.width && b.height ? { w: b.width, h: b.height } : null)).filter(Boolean);
  if (!dims.length) return `共 ${n} 张`;
  const tall = dims.filter((d) => d.h > d.w * 1.6).sort((a, b) => b.h - a.h)[0];
  const wide = dims.filter((d) => d.w > d.h * 1.6).sort((a, b) => b.w - a.w)[0];
  const bits = [`共 ${n} 张`];
  if (tall) bits.push(`含长竖图 ${tall.w}x${tall.h}`);
  else if (wide) bits.push(`含横图 ${wide.w}x${wide.h}`);
  return bits.join('，');
}

async function buildSummary(post, comments, { signal } = {}) {
  const s = settings();
  const limit = s.summaryChars;
  const bodyText = bodyOf(post);
  const bodyLen = bodyText.length;
  // 真正的"长文压缩"门槛是 maxTextChars；220 字以内本来就是正常篇幅，不该标"已压缩"
  const tooLong = bodyLen > s.maxTextChars;

  if (!s.useModel) {
    return {
      mode: 'summary',
      kind: 'news',
      summary: ruleSummary(post, { maxChars: limit }),
      aside: '',
      topics: commentTopics(comments, 2),
      byModel: false,
      needVision: false,
      compressed: tooLong
    };
  }

  // 展示楼层数和喂给模型的楼层数分开：文案里 8 楼够看，但归纳话题要看到更多楼，
  // 否则第 9 楼往后整类整类地丢（"统计不到三家用量""光吃 token 不干活"就是这么消失的）。
  const feed = comments.slice(0, Math.max(Number(s.commentCount) || 8, Number(s.feedLimit) || 20));
  const cmtText = commentDigest(feed);
  const topicsOf = (got) => (Array.isArray(got.buckets) && got.buckets.length
    ? composeTopics(feed, got.buckets)
    : got.topics);

  const system = '你在帮群友读一条小黑盒帖子。只描述帖子本身，不发表立场，不编造，不补充帖子里没有的信息。'
    + '\n\n第一步判断体裁 postKind，只能取这五个值之一：'
    + '\n- news 资讯/新闻/爆料/公告；guide 攻略/教程/配置/做法；review 评测/体验/使用感受；opinion 观点/讨论；'
    + '\nmeme 玩梗/整活/段子/仿写/接龙/错位调侃——只有帖子本身就是一段玩笑文字或梗图时才选这个。'
    + '\n\n输出严格 JSON：{"postKind":"...","summary":"...","aside":"...","needVision":false,"buckets":[{"i":1,"tag":"实测","gist":"一句话概括"}]}'
    + `\n\nsummary 规则：`
    + `\n- 非 meme：不超过 ${limit} 字${tooLong ? '。帖子很长，只抓最关键的几点，不要保留原文的分点结构' : '，保留原文的关键细节（数字、做法、结论、装备/价格）'}；`
    + '说清讲了什么、结论或观点是什么；不要以"这篇帖子""作者表示"开头；不要复述标题；不要加 emoji。'
    + '\n- meme：summary 必须给空字符串。梗帖正文由程序原样照抄，你改写一个字都会把笑点改没。'
    + '绝不要给梗帖加"网传/据悉/官方/爆料/流出"这类信源词——帖子里没写的性质不能写。'
    + '\n\naside 规则：一句话点出梗在哪，不超过 60 字，例如"把赐神之心的排比套在璃月角色上，包袱在最后"。'
    + '非 meme 帖给空字符串；梗一看就懂也给空字符串，别硬解释，解释多了反而扫兴。'
    + '\n\nneedVision 规则（决定要不要再花钱看一次图，判错就是白烧 token）：'
    + '\n- 只有一种情况填 true：正文极短或几乎没有（正文只是"如图 / 看图 / 详见下图 / 节奏榜如图"这类指路），'
    + '并且评论区在讨论图里的具体数据、榜单名次、公告条目、配装细节——说明核心资料确实在图片里。'
    + '\n- 其余一律 false：玩梗配图、表情包、角色立绘、单纯晒图、截图复述正文、以及文字已经把事说清楚（哪怕正文不长）。'
    + '\n- 帖子里没有配图，必须 false。postKind 是 meme，必须 false。'
    + '\n- 不要因为"有配图"就填 true，也不要因为"想知道图里是什么"就填 true。'
    + '\n\nbuckets 规则（逐楼归类，一条都不许漏）：'
    + '\n- 不要自己写话题清单。给 buckets 数组：[{"i":1,"tag":"实测","gist":"大肥鱼长任务越干越傻"}, …]，'
    + 'i 就是上面评论的序号（1、2、3…），每条主楼都要有一条，不许合并，不许跳过。'
    + '\n- 标签只能取这十四个之一：接梗 / 补设定 / 纠错 / 共鸣 / 实测 / 求资源 / 疑问 / 观点 / 质疑口径 / 对线 / 吐槽帖本身 / 催更 / 嘲讽 / 水。'
    + + '\n  接梗=顺梗往下续或谐音接话；补设定=懂哥解释原作背景；纠错=点出具体错处（"这不是 AK 是 M4""第三张图数据写反了"），只说"感觉不对"不算；'
    + + '共鸣=拿自己经历附和（"我也这样""我肝了三百小时"），只讲感受；实测=真用过并给 token / 价格 / 能力 / 装配细节，吐槽用得累也算实测；'
    + + '求资源=伸手要东西（原图、BV 号、出处、mod 名、配装表），要答案归疑问；疑问=真求解答，反问和"这也能…？"不算；'
    + + '质疑口径=质疑数据来源、统计方法、榜单代表性、平台利益，陈述和反问都算；对线=评论之间互怼争谁更强，冲人是它、冲模型或作者是嘲讽；'
    + + '催更=催下集、等实测、盼官方修；吐槽帖本身=只议论这条帖怎么发的、抄的谁，吐槽模型或产品不算；观点=正经表态但上面都不沾；水=纯语气无内容。'
    + + '\n- 短梗句（"又赢了""笑死"）算接梗不算水；0 赞的无内容回复标"水"。'
    + '\n- 问出处 / 求书名 / 求链接 / 求原图 / 求 BV、mod、群号，一律归求资源，句子长、带问号也一样；问怎么做、怎么选、是不是真的才是疑问。'
    + '\n- 想问出处 / 想看原文，归求资源；说来源不可信、数据有假，才归质疑口径。'
    + + '\n- gist 写这条楼在说什么，12 字以内，别照抄。几楼属哪一类由程序去数，你绝对不要写"多数 / 不少人 / 少数"。'
    + + '\n- 有几类标几类，一类只有一楼也照标；但没看到的类型不要硬凑，宁可少一类，也不要把楼塞错地方。'
    + '\n注意：整活圈里"参考文献/出处/抄格式"是玩梗术语，说的是段子的模板来源，不是学术引用，'
    + '不要读成"质疑来源可信度"。梗帖不要给"争议/质疑"这种标签，除非评论区真的在对骂。'
    + '\n评论楼全是 0 赞水回复、没有一句像样的话，buckets 给空数组，别为凑数硬编方向。';

  const fig = figureHint(post);
  const user = `标题：${post.title}\n\n正文：\n${bodyText.slice(0, 4000)}`
    + (fig ? `\n\n配图信息：${fig}（尺寸由接口给出，你没看过图）` : '')
    + (cmtText ? `\n\n评论区（帖子共 ${post.commentNum} 条，下面是按赞挑出来的主楼，缩进是它的回复）：\n${cmtText}` : '\n\n评论区：暂无评论');

  const ask = (extra = '') => chatJson(
    [{ role: 'system', content: system + extra }, { role: 'user', content: user }],
    {
      maxTokens: Math.max(s.modelMaxTokens, 1200),
      temperature: extra ? 0.2 : 0.4,
      thinking: { type: 'disabled' },
      signal
    }
  );

  // 模型不一定听话给 JSON：先按 JSON 取，取不到就从纯文本里捞，别把好总结浪费掉
  const takeFrom = (out) => {
    const parsed = cleanJson(out);
    if (parsed && typeof parsed === 'object') {
      const kind = POST_KINDS.has(String(parsed.postKind || '')) ? String(parsed.postKind) : 'news';
      const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
      const aside = typeof parsed.aside === 'string' ? parsed.aside.trim().slice(0, 80) : '';
      if (kind !== 'meme' && !summary) return null;
      // 梗帖一律不 waking 视觉模型；其余按模型判定，字段名两种写法都收
      const wantVision = (parsed.needVision === true || parsed.need_vision === true) && kind !== 'meme';
      return {
        kind,
        summary,
        aside,
        needVision: wantVision,
        topics: tidyTopics(parsed.topics),
        buckets: Array.isArray(parsed.buckets) ? parsed.buckets : []
      };
    }
    const plain = String(out || '').replace(/```(?:json)?/gi, '').trim();
    const m = plain.match(/"summary"\s*:\s*"([\s\S]*?)"\s*(?:,\s*"topics"|\})/);
    if (m && m[1].trim()) return { kind: 'news', summary: m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim(), aside: '', needVision: false, topics: [], buckets: [] };
    if (!plain.includes('"summary"') && plain.length >= 20) return { kind: 'news', summary: plain, aside: '', needVision: false, topics: [], buckets: [] };
    return null;
  };

  try {
    let got = takeFrom(await ask());
    if (!got) {
      warn('模型没按 JSON 返回，重试一次');
      got = takeFrom(await ask('\n注意：上一次输出格式不合要求。这次只输出 JSON 对象本身，不要解释、不要代码块。'));
    }
    if (!got) throw new Error('模型两次都没给出可用结果');

    // 梗帖：正文由本地原样填，模型只负责"梗在哪"和评论归类，一个字都不让它改
    if (got.kind === 'meme' && bodyLen >= 8 && bodyLen <= s.memeChars * 1.5) {
      return {
        mode: 'summary',
        kind: 'meme',
        // 抓来的正文段间常带空行，梗帖靠节奏吃饭，折成单换行更接近原帖
        summary: bodyText.slice(0, s.memeChars).replace(/\n{2,}/g, '\n'),
        aside: got.aside,
        needVision: false,
        topics: topicsOf(got),
        byModel: true,
        compressed: bodyLen > s.memeChars
      };
    }

    if (!got.summary) throw new Error('非梗帖但模型没给总结');
    const summary = clampText(got.summary.replace(/^["“]|["”]$/g, ''), limit);
    return {
      mode: 'summary',
      kind: got.kind === 'meme' ? 'news' : got.kind,
      summary,
      aside: '',
      needVision: got.needVision === true,
      topics: topicsOf(got),
      byModel: true,
      compressed: tooLong
    };
  } catch (e) {
    warn(`${e?.auth === true ? '模型凭证错，' : '总结失败，'}改用规则摘要：${e?.message ?? e}`);
    // 模型挂了也别糟蹋短帖：有真正文、160 字以内直接照录，大概率是段子或短讯，硬压反而失真。
    // 只有 desc 摘要、没有正文的帖子不在此列——那段是接口给的营销摘要，不是作者原文。
    const brief = String(post.text || '').trim().length > 0 && bodyLen <= 160;
    return {
      mode: 'summary',
      kind: brief ? 'meme' : 'news',
      summary: brief ? bodyText.replace(/\n{2,}/g, '\n') : ruleSummary(post, { maxChars: limit }),
      aside: '',
      topics: commentTopics(comments, 2),
      byModel: false,
      needVision: false,
      compressed: brief ? false : tooLong
    };
  }
}

// ── 图/视频帖：让视觉模型看画面 + 读评论，合成一段话 ────────────────────
async function buildVisionSummary(post, comments, { signal } = {}) {
  const s = settings();
  // 识图张数上限：走 settings.maxImages（默认 3），硬顶 5 张。
  // 6~9 张长图的 token 成本是线性涨的，前 3 张足够概括一份榜单/公告。
  const cap = Math.max(1, Math.min(Number(s.maxImages) || 3, 5));
  const imgs = (post.images || []).slice(0, cap);
  const limit = s.visionChars || 220;
  const cmt = (comments || [])
    .slice(0, Math.max(Number(s.commentCount) || 8, Number(s.feedLimit) || 20))
    .map((c) => String((c && c.text) || '').replace(/\s+/g, ' ').trim().slice(0, 60))
    .filter(Boolean)
    .map((t) => `- ${t}`);

  const ask = (extra = '') => chatJson([{
    role: 'user',
    content: [
      {
        type: 'text',
        text: [
          `这是小黑盒帖子《${post.title || ''}》的图片，共 ${post.imageCount || imgs.length} 张，下面是其中 ${imgs.length} 张（按帖子顺序）。`,
          (post.liveVideos || []).length ? '其中几张是实况照片/短视频，给的是封面帧。' : '',
          '任务只有一件：把图里的文字资料抄成文字。只提取核心文字、数据表格、更新公告、活动时间、配装/数值/排行榜要点，总长不超过 150 字。',
          '不要描述画面、不要评价画面、不要补充图片里没有的信息。',
          '如果这几张图只是表情包、角色立绘、截图晒图、风景照，或者看不出任何实质文字资料，严格只输出 NONE 四个字母：不要 JSON、不要解释、不要猜。',
          `有实质资料时输出严格 JSON：{"summary":"...","topics":["..."]}。summary 只写你从图里提取到的文字要点，不超过 ${limit} 字；`,
          'topics 把评论按实际在聊什么归类：每条「标签 · 一句话」，标签从 争议 / 质疑口径 / 玩梗 / 实测 / 提问 / 对比 / 吐槽 里挑，',
          '一句话 18 字内；不要写"多数 / 不少人 / 少数"这种声量词，方向多给 2~5 条，最多 5 条；只从下面的评论里提炼。',
          cmt.length ? `\n评论节选（共 ${post.commentNum || comments.length} 条）：\n${cmt.join('\n')}` : '\n没有可用评论，topics 给空数组。',
          extra
        ].filter(Boolean).join('\n')
      },
      ...imgs.map((u) => ({ type: 'image_url', image_url: { url: jpgUrl(u) } }))
    ]
  }], { model: (readApiConfig() || {}).visionModel, maxTokens: 1000, temperature: 0.2, thinking: { type: 'disabled' }, signal, vision: true });

  const parse = (out) => {
    const raw = String(out || '').replace(/```(?:json)?/gi, '').trim();
    // 快速拒答：模型按约定只吐 NONE，表示"图里没有可抄的文字资料"
    if (/^none[\s。.!！]*$/i.test(raw)) return { none: true };
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      const j = JSON.parse(m[0]);
      const summary = String(j.summary || '').trim();
      if (!summary || /^none$/i.test(summary)) return { none: true };
      const topics = Array.isArray(j.topics)
        ? j.topics.map((t) => String(t).replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 5)
        : [];
      return { summary, topics };
    } catch { return null; }
  };

  try {
    const a = readApiConfig();
    if (!a) throw new Error('没找到模型配置');
    if (!a.visionEnabled) throw new Error('视觉模型没开启（config.api.vision=false）');
    let got = parse(await ask());
    if (!got) {
      warn('图帖看图没按 JSON 返回，重试一次');
      got = parse(await ask('\n注意：上次输出不合格式。这次只输出 JSON 对象本身。'));
    }
    if (!got) throw new Error('视觉模型两次都没给出可用结果');
    if (got.none) {
      writeFileLog('INFO', `视觉模型判定图内无实质文字（NONE），跳过图片部分（${imgs.length} 张）`);
      return { mode: 'vision', summary: '', topics: commentTopics(comments, 2), byModel: true, none: true, compressed: false };
    }
    let summary = got.summary.replace(/^["“]|["”]$/g, '');
    summary = clampText(summary, limit);
    return { mode: 'vision', summary, topics: got.topics, byModel: true, compressed: false };
  } catch (e) {
    warn(`图帖看图失败${e?.auth === true ? '（凭证错）' : ''}：${e?.message ?? e}`);
    // 视觉不可用时静默降级：群里不再出现"画面没解析出来"这种内部话，只留日志。
    return { mode: 'vision', summary: '', topics: commentTopics(comments, 2), byModel: false, none: true, compressed: false };
  }
}

// 七牛的图默认给 webp，QQ 那边不吃，加 format/jpg 让服务端转码
function jpgUrl(url) {
  const u = String(url || '').replace(/%3E$/i, '');
  if (!u.includes('imageMogr2')) return u;
  if (/imageMogr2\/[^?]*format\/jpg/i.test(u)) return u;
  return u.replace('imageMogr2/', 'imageMogr2/format/jpg/');
}

// ── 封面下载 ────────────────────────────────────────────────────────────
function mediaDir() {
  const custom = String(cfg().mediaDir || '').trim();
  if (custom) return custom;
  return path.join(dataDir(), 'xhh-media');
}

function pruneOldFiles(dir, maxAgeMs = 2 * 60 * 60 * 1000) {
  try {
    if (!fs.existsSync(dir)) return;
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      try {
        if (now - fs.statSync(p).mtimeMs > maxAgeMs) fs.unlinkSync(p);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

async function downloadCover(url, id, { signal, tag = '' } = {}) {
  if (!url) return null;
  const dir = mediaDir();
  fs.mkdirSync(dir, { recursive: true });
  pruneOldFiles(dir);
  const file = path.join(dir, `${id}${tag ? `-${tag}` : ''}-${Date.now()}.jpg`);
  // 宿主 http 能力默认 5MB 就截断且不报错，一图流攻略会被读成半张坏图，这里显式抬到 15MB 并查 truncated
  const res = await netFetch(jpgUrl(url), {
    signal,
    maxBytes: 15 * 1024 * 1024,
    headers: { Referer: 'https://www.xiaoheihe.cn/' }
  });
  if (!res.ok) throw new Error(`封面 HTTP ${res.status}`);
  if (res.truncated) throw new Error('封面超过 15MB，已被宿主截断');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1000) throw new Error('封面内容异常（太小）');
  fs.writeFileSync(file, buf);
  return file;
}

// ── 文案 ────────────────────────────────────────────────────────────────
function buildCaption(post, sum, comments) {
  const lines = [];
  lines.push(`【小黑盒】${post.title || '(无标题)'}`);
  const meta = [];
  if (post.author) meta.push(post.author);
  if (post.commentNum) meta.push(`${post.commentNum} 条评论`);
  if (post.favourCount) meta.push(`${post.favourCount} 赞`);
  if (meta.length) lines.push(meta.join(' · '));

  if (sum.kind === 'meme' && sum.summary) {
    // 梗帖：原文照录，不改一个字；梗看不懂时补一句短的，看得懂就什么也不加
    lines.push('');
    lines.push(sum.summary);
    if (sum.compressed) lines.push('（原文太长，后面略了）');
    else if (sum.aside) {
      lines.push('');
      lines.push(`（梗：${sum.aside}）`);
    }
  } else if (sum.summary) {
    lines.push('');
    lines.push(sum.summary);
    // 只有真压缩过才标注；原文本来就短、只是照常总结的不加这句，免得文案说谎
    if (sum.mode === 'summary' && sum.compressed) {
      lines.push(post.textLen ? `（原文 ${post.textLen} 字，已压缩）` : '（原文较长，已压缩）');
    }
  }
  if (sum.figure) {
    lines.push('');
    lines.push(`【图内要点】${sum.figure}`);
  }
  if (sum.mode === 'vision') {
    const n = post.imageCount || 0;
    if (sum.summary) lines.push(`（图帖 ${n} 张，已从图里提取要点）`);
    // 图里没字（NONE）或视觉不可用：有文字总结或评论要点就直接发，不提图片这一茬；
    // 只有整条帖子除此以外什么都没有时，才用一句极短说明垫住，避免发出一条空气泡。
    else if (!sum.topics.length) lines.push(`（图帖 ${n} 张，图里没读到可用文字）`);
  }
  if (post.degraded) lines.push('（接口在限流，这条只从网页拿了摘要，评论没取到）');

  if (sum.topics.length) {
    lines.push('');
    lines.push('评论区在聊：');
    for (const t of sum.topics) lines.push(`· ${t}`);
  } else if (sum.mode !== 'raw' && !sum.byModel && comments.length) {
    // 模型没跑起来时，退化成直接贴两条高赞评论；模型判"评论区没东西"就尊重它，不硬凑
    lines.push('');
    lines.push('评论区在聊：');
    for (const c of comments.slice(0, 2)) lines.push(`· ${c.text.slice(0, 40)}`);
  }

  lines.push('');
  lines.push(post.shareUrl || `https://www.xiaoheihe.cn/app/bbs/link/${post.id}`);
  return lines.join('\n').slice(0, 2000);
}

// ── 主流程 ──────────────────────────────────────────────────────────────
function senderIdOf(payload = {}) {
  const e = payload?.entry || {};
  const s = payload?.sender || {};
  return String(e.senderId ?? e.sender?.id ?? e.sender?.userId
    ?? s.uin ?? s.id ?? s.userId ?? s.qq
    ?? payload?.senderId ?? payload?.userId ?? '').replace(/\D/g, '');
}

function allowedSenders() {
  const list = settings().allowSenders.split(/[,，\s]+/).map((x) => x.replace(/\D/g, '')).filter(Boolean);
  return list.length ? new Set(list) : null;
}

function senderAllowed(payload = {}, { strict = false } = {}) {
  const allow = allowedSenders();
  if (!allow) return true;
  const id = senderIdOf(payload);
  if (!id) return strict ? false : true;
  return allow.has(id);
}

// 同链接去重：10 分钟内同一 id 只转一次
const recent = new Map();
const DEDUP_MS = 10 * 60 * 1000;
function seenRecently(id) {
  const now = Date.now();
  for (const [k, v] of recent) if (now - v > DEDUP_MS) recent.delete(k);
  if (recent.has(id)) return true;
  recent.set(id, now);
  return false;
}

// 串行闸门：多群同时贴链接时排队，避免把小黑盒风控撞穿
let chain = Promise.resolve();
function serialize(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

async function handlePost({ chatKey, id, url, signal }) {
  const s = settings();
  const send = typeof apiRef?.send === 'function' ? apiRef.send.bind(apiRef) : null;

  let post;
  let degraded = false;
  try {
    post = await fetchPost(id, { signal });
  } catch (e) {
    const code = e?.code;
    if (code === 'COOLDOWN' || code === 'CAPTCHA' || code === 'HTTP') {
      // 接口被限流时不吃瘪：退到网页版 meta 摘要，至少把标题和要点转出去
      try {
        post = await fetchPostHtml(id, { signal });
        degraded = true;
        warn(`接口限流，已降级用网页摘要（${post.textLen} 字）：${id}`);
      } catch (e2) {
        warn(`网页兜底也失败：${e2?.message ?? e2}`);
        throw Object.assign(new Error('小黑盒这会儿打不开（接口限流），过一会儿再贴'), { friendly: true });
      }
    } else {
      throw e;
    }
  }

  // 既没正文、也没拿到任何真实图片地址：这种帖子转发出去只剩标题，不转
  const body = bodyOf(post);
  const imgs = post.images || [];
  if (!body && !imgs.length) {
    log(`「${post.title}」没有正文也没有可取到的图片（视频/纯图帖），不转发`);
    return { skip: true, title: post.title };
  }

  let comments = [];
  if (!degraded) {
    try {
      // 一次多抓些：文案只展示 commentCount 楼，但归纳话题要看 feedLimit 楼，分两次抓没必要
      comments = await fetchComments(id, { limit: Math.max(s.commentCount, s.feedLimit), signal });
    } catch (e) {
      warn(`评论抓取失败（不影响正文转发）：${e?.message ?? e}`);
    }
  }

  // 时序不再是"有正文→文本、没正文→视觉"的硬二分：
  // 有标题/正文/评论一律先走便宜的文本模型，由它顺手判定 needVision，只有真需要才唤醒视觉模型。
  let sum;
  if (body) {
    sum = await buildSummary(post, comments, { signal });
    // 模型正常：只认它给的 needVision。模型整段挂了（byModel=false）而正文又只有"如图"这类几个字：
    // 没人能替它判断，这时才退回老路直接看图，别让一条真·一图流只剩一句"如图"。
    const wantVision = sum.needVision || (s.useModel && !sum.byModel && body.length <= 40);
    if (wantVision && imgs.length) {
      log(`文本模型判定核心资料在图里，唤醒视觉模型（取前 ${Math.min(imgs.length, Math.max(1, Math.min(Number(s.maxImages) || 3, 5)))} 张）`);
      const v = await buildVisionSummary(post, comments, { signal });
      if (v && v.summary) sum.figure = v.summary;
      else log('识图没拿到实质资料，只发文字总结');
    }
  } else {
    const v = await buildVisionSummary(post, comments, { signal });
    sum = v && v.summary
      ? { mode: 'vision', summary: v.summary, topics: v.topics, byModel: true, compressed: false }
      : { mode: 'vision', summary: '', topics: (v && v.topics) || [], byModel: !!(v && v.byModel), compressed: false };
  }
  const caption = buildCaption(post, sum, comments);

  // 默认不发图：图片靠文字描述代替，群里只出一条文案
  if (s.sendImages) {
    if (!send) {
      warn('sendImages 已打开，但没拿到 api.send 发送通道，这条只发文字');
    } else if (!body && imgs.length) {
      for (let i = 0; i < Math.min(imgs.length, Math.max(1, s.maxImages || 3)); i++) {
        try {
          const file = await downloadCover(imgs[i], id, { signal, tag: `p${i + 1}` });
          await send(chatKey, [{ type: 'image', file: `file://${file.replace(/\\/g, '/')}` }], { signal });
          log(`图帖第 ${i + 1} 张已发送`);
        } catch (e) {
          warn(`图帖第 ${i + 1} 张没发出去：${e?.message ?? e}`);
        }
      }
    } else if (post.cover) {
      try {
        const file = await downloadCover(post.cover, id, { signal });
        await send(chatKey, [{ type: 'image', file: `file://${file.replace(/\\/g, '/')}` }], { signal });
        log(`封面已发送（${(fs.statSync(file).size / 1024).toFixed(0)}KB）`);
      } catch (e) {
        warn(`封面没发出去：${e?.message ?? e}`);
      }
    }
  } else if (post.cover || imgs.length) {
    log('按配置不转发图片（sendImages=false），只发文字');
  }

  log(`已转发「${post.title}」：正文 ${post.textLen} 字、图 ${post.imageCount || 0} 张、评论 ${comments.length} 楼、`
    + `${sum.mode === 'vision' ? (sum.byModel ? '看图整理' : '看图失败兜底') : (sum.kind === 'meme' ? '梗帖照录' : (sum.byModel ? `模型总结(${sum.kind})` : '规则摘要'))}`
    + `${sum.compressed ? (sum.kind === 'meme' ? '（原文截断）' : '（已压缩）') : ''}`);
  return { segments: [{ type: 'text', text: caption }] };
}

// ── 插件工作进度上报（供「插件工作进度」面板聚合）─────────────────────────
// 约定：每个插件把状态写到 data-v05/plugin-progress/<插件id>.json，
// 面板只读这个目录，跨插件不用互相调用，也不会因为某个插件挂了就整块空白。
const PROGRESS_FILE = path.join(DATA_DIR, 'plugin-progress', 'xhh-post.json');
const PROGRESS_ID = 'xhh-post';
const PROGRESS_NAME = '小黑盒转发';

/** 只更新 model 字段，running/history 原样保留。 */
function flushModelState() {
  try {
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8')); } catch { /* 首次写 */ }
    fs.writeFileSync(
      PROGRESS_FILE,
      JSON.stringify({
        id: PROGRESS_ID,
        name: PROGRESS_NAME,
        updatedAt: Date.now(),
        running: Array.isArray(cur.running) ? cur.running : [],
        history: Array.isArray(cur.history) ? cur.history : [],
        model: modelState
      }),
      'utf8'
    );
  } catch { /* 写不进去不影响转发 */ }
}

function noteModelOk(a) {
  modelState = { ok: true, at: Date.now(), keySource: a?.keySource || '', provider: a?.providerId || '', lastError: '' };
  flushModelState();
}

function noteModelFail(e, a) {
  const auth = e?.auth === true;
  const msg = String(e?.message ?? e).slice(0, 200);
  modelState = {
    ok: false,
    at: Date.now(),
    keySource: a?.keySource || '',
    provider: a?.providerId || '',
    baseUrl: String(a?.baseUrl || ''),
    auth,
    httpStatus: Number(e?.httpStatus) || 0,
    lastError: msg
  };
  flushModelState();
  if (auth) {
    warn(`模型凭证错：baseUrl=${a?.baseUrl || '?'} Key来自=${a?.keySource || '?'}（${msg}）——api.apiKey 与 providers/${a?.providerId || '?'} 的 Key 不一致，或该渠道已失效`);
  }
}

/** 插件一加载就把状态文件建出来，面板上这一行才不会是空白。 */
function initProgressFile() {
  try {
    fs.mkdirSync(path.dirname(PROGRESS_FILE), { recursive: true });
    if (!fs.existsSync(PROGRESS_FILE)) {
      fs.writeFileSync(
        PROGRESS_FILE,
        JSON.stringify({ id: PROGRESS_ID, name: PROGRESS_NAME, updatedAt: Date.now(), running: [], history: [], model: modelState }),
        'utf8'
      );
    }
  } catch { /* 忽略 */ }
}

function reportProgress(chatKey, startedAt, stage, done = false) {
  if (!startedAt) return;
  try {
    fs.mkdirSync(path.dirname(PROGRESS_FILE), { recursive: true });
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8')); } catch { /* 首次写 */ }
    const now = Date.now();
    const key = String(startedAt);
    const other = (Array.isArray(cur.running) ? cur.running : []).filter((x) => x.key !== key);
    const history = Array.isArray(cur.history) ? cur.history : [];
    if (done) {
      history.unshift({ chatKey, startedAt, elapsedMs: now - startedAt, outcome: stage });
    } else {
      other.push({ key, chatKey, startedAt, stage });
    }
    fs.writeFileSync(
      PROGRESS_FILE,
      JSON.stringify({ id: PROGRESS_ID, name: PROGRESS_NAME, updatedAt: now, running: other, history: history.slice(0, 20), model: modelState }),
      'utf8'
    );
  } catch { /* 进度写不进去不影响转发 */ }
}

async function claimFor05({ chatKey, text, signal, entry } = {}) {
  if (!senderAllowed({ entry }, { strict: true })) {
    log(`链接来自白名单外的 ${senderIdOf({ entry }) || '未知发送者'}，跳过`);
    return { status: 'skip' };
  }
  const posts = extractPosts(text);
  if (!posts.length) return { status: 'skip' };
  const first = posts[0];
  if (seenRecently(first.id)) {
    log(`链接 ${first.id} 刚转过，跳过`);
    return { status: 'skip' };
  }

  const t0 = Date.now();
  let outcome = '已结束';
  reportProgress(chatKey, t0, '抓取帖子');
  try {
    const result = await serialize(async () => {
      try {
        const r = await handlePost({ chatKey, id: first.id, url: first.url, signal });
        if (r?.skip) return { status: 'skip' };
        outcome = '已转发';
        return r;
      } catch (e) {
        const msg = String(e?.message ?? e);
        warn(`转发失败：${msg}`);
        reportProgress(chatKey, t0, '转发失败');
        if (e?.friendly) {
          outcome = '转发失败';
          return { segments: [{ type: 'text', text: `${msg}，链接给你：${first.url}` }] };
        }
        outcome = '转发失败';
        return { segments: [{ type: 'text', text: `这条小黑盒帖子我没打开成功（${msg.slice(0, 60)}），链接：${first.url}` }] };
      }
    });
    if (result?.status === 'skip') outcome = '已跳过';
    return result;
  } finally {
    reportProgress(chatKey, t0, outcome, true);
  }
}

// ── 能力提供者 ──────────────────────────────────────────────────────────
export const providers = {
  'media.download': async (payload = {}) => {
    if (payload && payload.chatKey && !payload.url) return claimFor05(payload);
    // 0.4 形态：单条 url
    const { url, sender, kind, chatId, text } = payload;
    if (!url || !/xiaoheihe\.cn/i.test(String(url))) return { skip: true };
    const id = parseLinkId(url);
    if (!id) return { skip: true };
    if (!senderAllowed(payload)) {
      log(`链接来自白名单外的 ${senderIdOf(payload) || '未知发送者'}，跳过`);
      return { skip: true };
    }
    if (seenRecently(id)) return { skip: true };
    const chatKey = `${kind}:${chatId}`;
    return serialize(async () => {
      try {
        const r = await handlePost({ chatKey, id, url: `https://www.xiaoheihe.cn/app/bbs/link/${id}` });
        return { ok: true, segments: r.segments };
      } catch (e) {
        const msg = String(e?.message ?? e);
        return { ok: false, error: msg, friendly: '这条小黑盒帖子我没打开成功' };
      }
    });
  }
};

// ── 可用性与提示词 ──────────────────────────────────────────────────────
export function setup(api) {
  apiRef = api || null;
  cfg = api.config;
  log = (m) => { try { api.log(m); } catch { /* ignore */ } writeFileLog('INFO', m); };
  warn = (m) => { try { api.warn(m); } catch { /* ignore */ } writeFileLog('WARN', m); };

  // 手动工具：让模型也能"读一条小黑盒帖子"（只返回摘要，不发群）
  if (typeof api?.registerTool === 'function') {
    api.registerTool({
      id: 'xhh_post',
      name: '读小黑盒帖子',
      description: '打开一条小黑盒帖子，返回标题、作者、正文摘要和评论区话题。'
        + '有人贴小黑盒链接让你"看看讲了什么"时用；只读不发，不会往群里发消息。',
      category: 'media',
      icon: '📖',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '小黑盒帖子链接或 link_id' }
        },
        required: ['url']
      },
      async execute(ctx, args) {
        const id = parseLinkId(String(args?.url || ''));
        if (!id) return { content: '没认出小黑盒帖子 ID，请贴完整链接', isError: true };
        try {
          const post = await fetchPost(id);
          const comments = await fetchComments(id, { limit: Math.max(8, settings().feedLimit) }).catch(() => []);
          const sum = await buildSummary(post, comments);
          return {
            content: `标题：${post.title}\n作者：${post.author}\n评论：${post.commentNum} · 赞：${post.favourCount}\n\n`
              + `总结：${sum.summary}\n`
              + (sum.topics.length ? `\n评论区话题：${sum.topics.join(' / ')}\n` : '')
              + `\n正文长度：${post.textLen} 字\n链接：${post.shareUrl}`
          };
        } catch (e) {
          return { content: `读取失败：${e?.message ?? e}`, isError: true };
        }
      }
    });
  }
  let ver = '?';
  try { ver = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8')).version || '?'; } catch { /* ignore */ }
  initProgressFile();
  log(`小黑盒帖子转发已加载（${ver}）`);
}

export function available() {
  const s = settings();
  if (s.summaryChars <= 0) return { ok: false, reason: '总结字数上限配置不合法' };
  return { ok: true };
}

/**
 * 提示词片段统一放在 plugin.json 的 prompt.sections（面板可维护、可关）。
 * 这里返回空数组：loader 会同时读 manifest.prompt.sections 和本导出函数，
 * 两处都写同一段会让它在 system 里出现两遍（2026-11-23 去重）。
 */
export function promptSections() {
  return [];
}

export const internals = {
  sign,
  signedParams,
  parseLinkId,
  extractPosts,
  fetchPost,
  fetchPostHtml,
  fetchComments,
  buildSummary,
  buildVisionSummary,
  buildCaption,
  figureHint,
  readApiConfig,
  resolveApiEndpoint,
  senderAllowed,
  senderIdOf,
  seenRecently
};
