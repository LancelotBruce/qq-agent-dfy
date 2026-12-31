// 音乐链接转语音（music-link-voice）
//
// 场景：群里有人转发酷狗 / QQ音乐 / 网易云 / 酷我的分享链接，插件把这首歌变成
// 一条 QQ 语音条发出来；也可以 `/点歌 歌名` 或由模型调 music_voice 工具点歌。
//
// ── 链路（全部实测过，2026-12-02）──────────────────────────────────────────
//   1) 解析链接：Q音链接直接拿 songmid；网易云拿 id 调 song/detail；酷狗拿 hash 调
//      getSongInfo（付费歌也照样返回歌名+歌手，只是 url 为空）；酷我/短链退化成
//      抓页面 <title> 或 og:title 再拆「歌名 - 歌手」。
//   2) 到 Q音配对：c.y.qq.com/soso/fcgi-bin/client_search_cp（免签名，匿名可用）。
//   3) 取音频：u.y.qq.com/cgi-bin/musicu.fcg 的 vkey.GetVkeyServer。
//      · 请求 M500<media_mid>.mp3（320k mp3）→ 拿不到再退 C400<media_mid>.m4a（128k）。
//      · 匿名只给「免费歌」；付费歌必须带会员 Cookie（uin + qqmusic_key），
//        这就是设置里那两个字段的用途。没配时只会回一句「这首要会员」。
//   4) 发语音条：record 段 + 本地文件；协议端自己转 silk。
//      平台对超长语音会拒收，这里按 整首 →180→120→60→30 秒 逐级退（mp3 按帧边界切）。
//
// ── 零 token ─────────────────────────────────────────────────────────────
// 链接走 before-incoming 钩子：认出是音乐链接就直接 {skip:true} 把模型挡掉，
// 自己异步跑完整条链路再发语音。模型不会被告知，也不会花 token。
//
// ── 边界 ─────────────────────────────────────────────────────────────────
//   · 只下载「Q音 vkey 接口给出的地址」，不下载消息里出现的任意 URL。
//   · 单文件上限 60MB；非音频的响应（HTML/JSON）一律拒绝，不会把错误页当语音发。
//   · 同一时刻只跑一条，N 个群同时来链接就排队。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PLUGIN_ID = 'music-link-voice';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const MAX_BYTES = 60 * 1024 * 1024;
// 语音条只发「一首歌」，超过这个时长就不发了（BGM / 连弹 / 合集一类）
const MAX_SONG_SEC = Number(process.env.MLV_MAX_SEC || 600);
// 短于这个按「试听片段」算，不发。实测 Q音 真·短歌（两只老虎 70s、世上只有妈妈好 72s、
// 生日快乐 72s、小星星 80s）最短 70 秒，所以 60 秒不会误杀；试听片段普遍 30~60 秒。
const MIN_SONG_SEC = Number(process.env.MLV_MIN_SEC || 60);
// 60~90 秒之间不拦，只记一条 warn：剪辑版和真短歌在这里没法区分。
const WARN_SONG_SEC = Number(process.env.MLV_WARN_SEC || 90);

let ctxRef = null;
let log = () => {};
let warn = () => {};
let cacheDir = '';

// ── 进度条上报（控制台「进度条」面板直接扫 data/plugin-progress/*.json）────────
const PROGRESS_ID = 'music-link-voice';
const PROGRESS_NAME = '音乐转发';
let progressRunning = null;
let progressHistoryCache = null;

function progressDirOf() {
  const dataRoot = process.env.QQAGENT_CONFIG
    ? path.dirname(process.env.QQAGENT_CONFIG)
    : path.join(path.dirname(process.execPath || ''), 'data');
  return path.join(dataRoot, 'plugin-progress');
}

function progressFlush(stage, historyItem) {
  try {
    const dir = progressDirOf();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${PROGRESS_ID}.json`);
    if (!progressHistoryCache) {
      try {
        const old = JSON.parse(fs.readFileSync(file, 'utf8'));
        progressHistoryCache = Array.isArray(old?.history) ? old.history : [];
      } catch { progressHistoryCache = []; }
    }
    if (historyItem) {
      progressHistoryCache.unshift(historyItem);
      progressHistoryCache = progressHistoryCache.slice(0, 12);
    }
    const body = {
      id: PROGRESS_ID,
      name: PROGRESS_NAME,
      updatedAt: Date.now(),
      running: progressRunning
        ? [{ chatKey: progressRunning.chatKey, startedAt: progressRunning.startedAt, stage }]
        : [],
      history: progressHistoryCache,
    };
    fs.writeFileSync(file, JSON.stringify(body), 'utf8');
  } catch { /* 面板显示失败不影响点歌 */ }
}

function progressBegin(chatKey, stage = '准备中') {
  progressRunning = { chatKey: String(chatKey || ''), startedAt: Date.now() };
  progressFlush(stage);
}

function progressStage(stage) {
  if (!progressRunning) return;
  progressFlush(stage);
}

function progressEnd(outcome) {
  const startedAt = progressRunning?.startedAt || Date.now();
  const chatKey = progressRunning?.chatKey || '';
  progressRunning = null;
  progressFlush('空闲', {
    chatKey,
    startedAt,
    elapsedMs: Date.now() - startedAt,
    outcome: String(outcome || '完成').slice(0, 120),
  });
}

// ── 配置 ──────────────────────────────────────────────────────────────────

const DEFAULTS = {
  autoLink: true,
  allowSenders: '',
  qqUin: '',
  qqKey: '',
  cookie: '',
  autoRefresh: true,
  quality: '320',
  maxSeconds: 0,
  caption: false,
  cooldownSec: 5,
  atSong: true,
  atSongCooldownSec: 15,
  atSongAnnoyMax: 3,
  atSongIntro: true,
  atSongThink: true,
  thinkModel: '',
  timeoutMs: 15000,
};

function cfg() {
  const out = { ...DEFAULTS };
  try {
    for (const key of Object.keys(DEFAULTS)) {
      const value = ctxRef?.config?.get?.(key);
      if (value !== undefined && value !== null && value !== '') out[key] = value;
    }
  } catch { /* 配置读不到就用默认 */ }
  return out;
}

function allowSenders(c) {
  return String(c.allowSenders || '')
    .split(/[,，\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function senderAllowed(c, senderId) {
  const list = allowSenders(c);
  if (!list.length) return true;
  return list.includes(String(senderId || ''));
}

// ── 凭据：解析 / 运行时覆盖 / 被动续期 ─────────────────────────────────────
// 用户插件拿不到 ctx.config.set（SDK 只有 get/all/onChange），续期后的新票据只能落插件
// 私有 storage（data/plugins/music-link-voice/kv.json）。所以生效顺序固定为：
//   storage 里续期过的整条 Cookie → 面板 cookie → 面板 qqUin + qqKey
// 面板永远显示手填的旧值，实际生效以 storage 为准（plugin.json 设置页已写明）。
const STORE_COOKIE = 'renewedCookie';
const STORE_RENEWED_AT = 'renewedAt';
const STORE_BASE = 'renewedFrom'; // 续期时面板上那串，用来判断面板有没有被手改过
const REFRESH_FIELD = 'psrf_qqrefresh_token';
const OPENID_FIELD = 'psrf_qqopenid';
const REFRESH_COOLDOWN_MS = 10 * 60 * 1000;
const REFRESH_ENDPOINT = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
// 撞到这三类错误才值得试续期：PAYWALL=没配 Cookie 的会员歌，ONLY_PAID=配了但只给会员版，
// NO_VKEY=配了却一个直链都没拿到（票据过期最常见的表现）。
const REFRESH_CODES = new Set(['PAYWALL', 'ONLY_PAID', 'NO_VKEY']);

let sessionCookie = '';     // storage 写失败时的内存兜底，重启即失效
let sessionBase = '';       // 与 sessionCookie 配套的面板基准串
let refreshInFlight = null; // 在途锁：同一时刻只允许一次刷新
let lastRefreshAt = 0;      // 上次发起刷新（冷却从发起时算，失败也不立刻重试）
let lastRefreshResult = ''; // 上次结论，只进日志
let lastMp3OkAt = 0;        // 上次真的拿到 320k mp3 的时间，用来回答"320 为什么从没成"

/** "a=1; b=2" → { a:'1', b:'2' }，值原样保留（不 trim 内部、不 url 解码）。 */
function cookieFields(raw) {
  const out = {};
  for (const part of String(raw || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name) out[name] = part.slice(eq + 1).trim();
  }
  return out;
}

/** storage 里的续期 Cookie；读不到就当没有，随时能回落面板配置。 */
function storedCookie() {
  try {
    return String(ctxRef?.storage?.get?.(STORE_COOKIE) || '').trim();
  } catch {
    return '';
  }
}

function storedBase() {
  try {
    return String(ctxRef?.storage?.get?.(STORE_BASE) || '').trim();
  } catch {
    return '';
  }
}

/** 面板上那串（不看 storage）：cookie 整条优先，其次 uin + qqmusic_key。 */
function panelCookieOf(c) {
  const raw = String(c?.cookie || '').trim();
  if (raw) return raw.replace(/;$/, '');
  const uin = String(c?.qqUin || '').trim();
  const key = String(c?.qqKey || '').trim();
  if (!uin || !key) return '';
  const norm = /^o\d+$/.test(uin) ? uin : `o${uin.replace(/^o/, '')}`;
  return `uin=${norm}; qqmusic_key=${key}`;
}

/** 会员 Cookie：storage 续期值 > 面板整条 cookie > 面板 uin + qqmusic_key。 */
function cookieOf(c) {
  const stored = storedCookie() || sessionCookie;
  // 续期值只在「面板还是当初那串」时才认：手改过面板就立刻作废，避免旧票据压住新填的
  if (stored) {
    const base = storedCookie() ? (storedBase() || sessionBase) : sessionBase;
    if (!base || base === panelCookieOf(c)) return stored.replace(/;$/, '');
  }
  return panelCookieOf(c);
}

/** 生效凭据里的 uin：Cookie 是权威来源，面板 qqUin 只兜底（续期后两者可能不一致）。 */
function uinOf(c) {
  const fields = cookieFields(cookieOf(c));
  const raw = String(fields.uin || fields.p_uin || fields.o_cookie || c?.qqUin || '')
    .replace(/^o/, '')
    .trim();
  return /^\d+$/.test(raw) ? raw : '0';
}

function hasRefreshToken(c) {
  return Boolean(String(cookieFields(cookieOf(c))[REFRESH_FIELD] || '').trim());
}

/** 账号侧诊断：只报长度和有无，票据本身绝不出日志。 */
function diagOf(c) {
  const fields = cookieFields(cookieOf(c));
  const keyLen = String(fields.qqmusic_key || fields.qm_keyst || '').length;
  const uin = uinOf(c);
  const ago = (ts) => (ts ? `${Math.round((Date.now() - ts) / 60000)} 分钟前` : '');
  return [
    `key长=${keyLen}`,
    `uin=${uin !== '0' ? `${uin.slice(0, 2)}***${uin.slice(-2)}` : '空'}`,
    `续期令牌=${hasRefreshToken(c) ? '有' : '无'}`,
    `上次320k=${lastMp3OkAt ? ago(lastMp3OkAt) : '从未成功'}`,
    `上次续期=${lastRefreshAt ? `${ago(lastRefreshAt)}（${lastRefreshResult || '未知'}）` : '无'}`,
  ].join(' ');
}

/** 能不能续期：开关开 + 真有令牌 + 不在刷新中 + 冷却已过。 */
function canRefresh(c) {
  if (c?.autoRefresh === false) return false;
  if (!hasRefreshToken(c)) return false;
  if (refreshInFlight) return false;
  return Date.now() - lastRefreshAt >= REFRESH_COOLDOWN_MS;
}

/** 不能续期的原因，写日志用——别让"没令牌"和"真过期"混成一句话。 */
function whyNoRefresh(c) {
  if (c?.autoRefresh === false) return '设置里关了自动续期';
  if (!hasRefreshToken(c)) return `Cookie 里没有 ${REFRESH_FIELD}`;
  if (refreshInFlight) return '已在刷新中';
  const left = REFRESH_COOLDOWN_MS - (Date.now() - lastRefreshAt);
  return left > 0 ? `冷却中，还差 ${Math.ceil(left / 60000)} 分钟` : '可刷';
}

/** 响应结构摘要：只留字段名与长度，票据/密钥一律不进日志。 */
function shapeOf(value, depth = 0) {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'string') return `str(${value.length})`;
  if (typeof value === 'number' || typeof value === 'boolean') return `${typeof value}:${value}`;
  if (Array.isArray(value)) {
    return `[${value.length}]${depth < 2 && value.length ? shapeOf(value[0], depth + 1) : ''}`;
  }
  if (typeof value === 'object') {
    if (depth >= 3) return '{…}';
    const keys = Object.keys(value).slice(0, 12);
    return `{${keys.map((k) => `${k}:${shapeOf(value[k], depth + 1)}`).join(', ')}}`;
  }
  return typeof value;
}

/** 返回字段名还没联调过，多路径掏新 key；掏不到就返回空，交给日志兜底。 */
function renewedKeys(json) {
  const nodes = [json?.req?.data, json?.req?.data?.body, json?.req?.data?.data]
    .filter((x) => x && typeof x === 'object');
  let musickey = '';
  let refreshToken = '';
  for (const node of nodes) {
    if (!musickey && typeof node.musickey === 'string' && node.musickey.length >= 20) musickey = node.musickey;
    if (!musickey && typeof node.music_key === 'string' && node.music_key.length >= 20) musickey = node.music_key;
    if (!refreshToken && typeof node.refresh_token === 'string' && node.refresh_token.length >= 20) refreshToken = node.refresh_token;
  }
  return { musickey, refreshToken };
}

/** 换掉整条 Cookie 里的票据字段（缺的字段补在尾部）。 */
function withRenewedCookie(cookie, musickey, refreshToken) {
  let next = String(cookie || '');
  const put = (name, value) => {
    if (!value) return;
    const re = new RegExp(`(^|;\\s*)${name}=[^;]*`);
    if (re.test(next)) next = next.replace(re, (_m, lead) => `${lead}${name}=${value}`);
    else next = `${next.replace(/;?\s*$/, '')}; ${name}=${value}`;
  };
  put('qqmusic_key', musickey);
  put('qm_keyst', musickey);
  put(REFRESH_FIELD, refreshToken);
  return next;
}

function saveRenewedCookie(cookie, base) {
  sessionCookie = cookie; // 先落内存：storage 万一写不进去，本次运行仍然用新票据
  sessionBase = base;
  try {
    ctxRef?.storage?.set?.(STORE_COOKIE, cookie);
    ctxRef?.storage?.set?.(STORE_BASE, base);
    ctxRef?.storage?.set?.(STORE_RENEWED_AT, new Date().toISOString());
    return true;
  } catch (error) {
    warn(`续期 Cookie 落盘失败（本次运行用内存兜底）：${error?.message ?? error}`);
    return false;
  }
}

/**
 * 被动续期：拿 Cookie 里的 psrf_qqrefresh_token 去 LoginServer 换新 musickey。
 * 全流程只在 canRefresh() 通过时才被调用；失败一律静默返回空串，不影响点歌主流程。
 */
function renewCookieOnce(c) {
  if (refreshInFlight) return refreshInFlight;
  lastRefreshAt = Date.now();
  refreshInFlight = (async () => {
    const cookie = cookieOf(c);
    const fields = cookieFields(cookie);
    const body = {
      comm: { ct: 24, cv: 0 },
      req: {
        module: 'music.login.LoginServer',
        method: 'Login',
        param: {
          code: '',
          openid: String(fields[OPENID_FIELD] || ''),
          refresh_token: String(fields[REFRESH_FIELD] || ''),
          str_musicid: uinOf(c),
          musickey: String(fields.qqmusic_key || fields.qm_keyst || ''),
          platform: 'yqq',
        },
      },
    };
    let status = 0;
    let json = null;
    try {
      const resp = await httpFetch(REFRESH_ENDPOINT, c, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Referer: 'https://y.qq.com/', Cookie: cookie },
        body: JSON.stringify(body),
        expectJson: true,
      });
      status = Number(resp.status || 0);
      const text = await resp.text();
      try {
        json = JSON.parse(text);
      } catch {
        lastRefreshResult = `HTTP ${status}，返回不是 JSON`;
        warn(`续期失败：${lastRefreshResult}；原文 ${String(text).replace(/\s+/g, ' ').slice(0, 120)}`);
        return '';
      }
    } catch (error) {
      lastRefreshResult = `请求异常：${String(error?.message ?? error).slice(0, 60)}`;
      warn(`续期失败：${lastRefreshResult}；诊断 ${diagOf(c)}`);
      return '';
    }
    const picked = renewedKeys(json);
    if (!picked.musickey) {
      lastRefreshResult = `HTTP ${status}，没解析到 musickey`;
      warn(`续期失败：${lastRefreshResult}；响应结构 ${shapeOf(json)}；诊断 ${diagOf(c)}`);
      return '';
    }
    const next = withRenewedCookie(cookie, picked.musickey, picked.refreshToken);
    saveRenewedCookie(next, panelCookieOf(c));
    lastRefreshResult = `成功（HTTP ${status}，新 key 长 ${picked.musickey.length}${picked.refreshToken ? '，令牌已更新' : ''}）`;
    log(`会员 Cookie 已被动续期：${lastRefreshResult}`);
    return next;
  })().catch((error) => {
    lastRefreshResult = `未捕获异常：${String(error?.message ?? error).slice(0, 60)}`;
    warn(`续期失败：${lastRefreshResult}`);
    return '';
  }).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

/** 给群里看的撞墙文案：说人话，令牌细节只留在诊断日志里。 */
function wallText(c) {
  if (!cookieOf(c)) return '配会员 Cookie 才能发整首。';
  return hasRefreshToken(c)
    ? '会员 Cookie 疑似过期，自动续期也没换成新票据，回头让主人重扫一次码。'
    : '会员 Cookie 疑似过期（这串没有续期令牌，自动续不了），回头让主人重扫一次码。';
}

// ── HTTP ──────────────────────────────────────────────────────────────────

async function httpFetch(url, c, options = {}) {
  const timeout = Math.max(3000, Number(c?.timeoutMs) || 15000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`请求超时（${timeout}ms）`)), timeout);
  const headers = { 'User-Agent': UA };
  if (options.Referer !== '') headers.Referer = options.Referer || 'https://y.qq.com/';
  Object.assign(headers, options.headers || {});
  try {
    return await ctxRef.http.fetch(String(url), {
      method: options.method || 'GET',
      headers,
      body: options.body,
      signal: controller.signal,
      redirect: 'follow',
      // 宿主 safe-fetch 默认 5MB 就截断（truncated=true），不传这个参数等于所有音频都被砍成 5MB
      ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}),
    });
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url, c, options = {}) {
  const resp = await httpFetch(url, c, { ...options, expectJson: true });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const type = String(resp.headers.get('content-type') || '');
  if (!/json|text|javascript/i.test(type)) throw new Error(`返回的不是 JSON（${type}）`);
  return await resp.json();
}

// ── 链接识别 ──────────────────────────────────────────────────────────────

const URL_RE = /https?:\/\/[^\s<>"'）)】]+/gi;
// 只按 hostname 判，不拿整条 URL 做 test：
// 否则 https://evil.com/?next=https://y.qq.com/songDetail/xxx 会被整条接管去抓 evil.com。
const MUSIC_HOSTS = [
  'y.qq.com', 'i.y.qq.com', 'c6.y.qq.com',
  'music.163.com', '163cn.tv',
  'kugou.com', 'm.kugou.com',
  'kuwo.cn', 'm.kuwo.cn',
  '5sing.kugou.com', '5sing.com',
];

function isMusicUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  const h = u.hostname.toLowerCase();
  if (MUSIC_HOSTS.some((w) => h === w || h.endsWith(`.${w}`))) return true;
  // qq.com 下只有这几个已知子域，且必须路径里明确是 songDetail
  if (/^(?:c6|i|y|u|music)\.qq\.com$/.test(h) && /songDetail/i.test(u.pathname + u.search)) return true;
  return false;
}

function pickLink(text) {
  const src = String(text || '');
  for (const m of src.matchAll(URL_RE)) {
    // 「javascript:alert(1)//https://y.qq.com/」这种，URL_RE 会把 // 后面的半截当链接
    if (m.index > 0 && /[/:A-Za-z0-9_.-]/.test(src[m.index - 1])) continue;
    // 群里复制的链接常带尾部标点，先削掉再判
    const url = m[0].replace(/[，。、！？；：,.;:!?]+$/, '');
    if (isMusicUrl(url)) return url;
  }
  return '';
}

// 点歌没有触发词表：是不是想听歌、指代的是哪首，由主模型判断后调用 music_voice 工具。
// 插件这边只做「把一句话变成一首歌的语音条」这件事。

/** 从链接里认出平台与关键 id；认不出就交给「抓页面标题」兜底。 */
function parseLink(url) {
  const out = { platform: '', url, songmid: '', neteaseId: '', kugouHash: '', kuwoRid: '' };
  let u;
  try { u = new URL(url); } catch { return out; }

  if (/y\.qq\.com|c6\.y\.qq\.com|i\.y\.qq\.com/i.test(u.hostname)) {
    out.platform = 'qq';
    const m = url.match(/songDetail\s*[/=:]\s*([A-Za-z0-9]{10,24})/i)
      || url.match(/songmid\s*[=:%3D]+\s*([A-Za-z0-9]{10,24})/i)
      || url.match(/\/([A-Za-z0-9]{14})\b/);
    if (m) out.songmid = m[1];
    return out;
  }
  if (/music\.163\.com/i.test(u.hostname)) {
    out.platform = 'netease';
    const m = url.match(/[?&#]id=(\d{4,})/) || url.match(/song\/(\d{4,})/);
    if (m) out.neteaseId = m[1];
    return out;
  }
  if (/163cn\.tv/i.test(u.hostname)) {
    out.platform = 'netease';
    return out; // 短链，靠跟随跳转后再解析
  }
  if (/kugou\.com/i.test(u.hostname)) {
    out.platform = 'kugou';
    const hash = url.match(/hash=([0-9A-Fa-f]{32})/);
    if (hash) out.kugouHash = hash[1].toUpperCase();
    return out;
  }
  if (/kuwo\.cn/i.test(u.hostname)) {
    out.platform = 'kuwo';
    const m = url.match(/play_detail\/(\d+)/);
    if (m) out.kuwoRid = m[1];
    return out;
  }
  return out;
}

// ── 各平台 → 歌名 / 歌手 ───────────────────────────────────────────────────

async function resolveSong(link, c) {
  const parsed = parseLink(link);
  const info = { platform: parsed.platform, songmid: parsed.songmid, name: '', artist: '', seconds: 0, link };

  if (parsed.songmid) return { ...info, name: '', artist: '' }; // 有 mid 就直接配对

  if (parsed.neteaseId) {
    try {
      const json = await getJson(`https://music.163.com/api/song/detail/?ids=[${parsed.neteaseId}]`, c, { Referer: 'https://music.163.com/' });
      const s = json?.songs?.[0];
      if (s) {
        info.name = String(s.name || '').trim();
        info.artist = (s.artists || []).map((a) => String(a?.name || '')).filter(Boolean).join('/');
        info.seconds = Math.round(Number(s.duration || 0) / 1000);
      }
    } catch (error) { warn(`网易云详情失败：${error?.message ?? error}`); }
    if (info.name) return info;
  }

  if (parsed.kugouHash) {
    try {
      const json = await getJson(`https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${parsed.kugouHash}`, c, { Referer: 'https://m.kugou.com/' });
      info.name = String(json?.songName || '').trim();
      info.artist = String(json?.author_name || json?.singerName || '').trim();
      info.seconds = Math.round(Number(json?.timeLength || 0));
    } catch (error) { warn(`酷狗详情失败：${error?.message ?? error}`); }
    if (info.name) return info;
  }

  // 剩下的情况（酷我、网易云短链、酷狗 mixsong、以及任何没解析出 id 的链接）：
  // 抓一次页面，用 og:title / <title> 拆「歌名 - 歌手」。
  const page = await pageInfo(link, c);
  if (page.url) {
    const p2 = parseLink(page.url);
    if (!info.songmid && p2.songmid) info.songmid = p2.songmid;
    if (p2.neteaseId && !parsed.neteaseId) {
      try {
        const json = await getJson(`https://music.163.com/api/song/detail/?ids=[${p2.neteaseId}]`, c, { Referer: 'https://music.163.com/' });
        const s = json?.songs?.[0];
        if (s) {
          info.name = String(s.name || '').trim();
          info.artist = (s.artists || []).map((a) => String(a?.name || '')).filter(Boolean).join('/');
        }
      } catch { /* 用标题兜底 */ }
    }
  }
  if (info.songmid) return info;
  if (page.title) {
    const split = splitTitle(page.title);
    if (split.name) { info.name = split.name; info.artist = split.artist; return info; }
  }
  return info;
}

const TITLE_SUFFIX = /(?:单曲在线试听|在线试听|酷狗音乐|酷我音乐|QQ音乐|网易云音乐|音乐|单曲|歌曲|免费在线|无损|试听)/g;
// 站点名整段，只在**最后一段**出现时才当尾巴削掉（QQ音乐那个超长尾巴就是这么来的）
const SITE_TAIL = /^(?:QQ音乐|网易云音乐|酷狗音乐|酷我音乐|5sing|哔哩哔哩|bilibili)\b[\s\S]*$/i;
const SITE_WORD = /(?:QQ音乐|网易云音乐|酷狗音乐|酷我音乐|5sing|bilibili|哔哩哔哩)/i;
// 「晴天」「夜曲 (Live)」这种看着像歌名、不像歌手的段
const VERSION_IN = /[（(\[【][^）)\]】]*[）)\]】]|版$|live$|remix$|伴奏$|纯音乐$|cover$/i;

function looksLikeTitle(x) {
  return VERSION_IN.test(x);
}

function cleanPart(x) {
  return String(x || '').replace(TITLE_SUFFIX, '').trim();
}

/** 把网页标题拆成 {name, artist}。
 *  各站格式不统一，实测：
 *    QQ音乐   「晴天 - 周杰伦 - QQ音乐-千万正版音乐海量无损曲库…」  歌名在前
 *    网易云   「夜曲 (Live) - 周杰伦 - 单曲 - 网易云音乐」          歌名在前
 *    酷我     「雨爱 - 杨丞琳 - 酷我音乐」                          歌名在前
 *    分享卡片 「周杰伦 - 晴天」                                     歌手在前
 *  所以不能死认第一段是歌名：先按站点尾巴定序，再看哪段更像歌名。 */
function splitTitle(raw) {
  const text = String(raw || '')
    .replace(/[_|]+/g, ' - ')
    .replace(/\s*-\s*/g, ' - ')
    .trim();
  let parts = text.split(' - ').map((x) => x.trim()).filter(Boolean);
  if (parts.length > 2 && SITE_WORD.test(parts[parts.length - 1])) parts = parts.slice(0, -1);
  parts = parts.map(cleanPart).filter(Boolean);
  if (!parts.length) return { name: '', artist: '' };
  if (parts.length === 1) return { name: parts[0], artist: '' };

  const [a, b] = parts;
  // 哪段带版本括号/后缀（Live、伴奏、翻唱…），哪段就是歌名
  if (looksLikeTitle(a) && !looksLikeTitle(b)) return { name: a, artist: b };
  if (looksLikeTitle(b) && !looksLikeTitle(a)) return { name: b, artist: a };
  // 剩下的按站点惯例：默认第一段是歌名（QQ/网易/酷我都是这个顺序）
  return { name: a, artist: b };
}

async function pageInfo(url, c) {
  try {
    const resp = await httpFetch(url, c, { Referer: '' });
    const finalUrl = String(resp.url || url);
    const type = String(resp.headers.get('content-type') || '');
    if (!/html|text/i.test(type)) return { url: finalUrl, title: '' };
    const html = await resp.text();
    const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
    const title = (og?.[1] || (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')).trim();
    return { url: finalUrl, title };
  } catch (error) {
    warn(`抓页面失败（${url}）：${error?.message ?? error}`);
    return { url: '', title: '' };
  }
}

// ── Q音搜索与配对 ─────────────────────────────────────────────────────────

// 主用 musicu 搜索接口（和取 vkey 同一个域名，稳、字段全、不挑查询串）；
// 老的 soso 接口连打几次就回 HTTP 500（风控），只留作兜底。
let lastSearchAt = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function searchMusicu(keyword, c) {
  const uin = String(c.qqUin || '').replace(/^o/, '');
  const body = {
    comm: { uin: Number(uin) || 0, format: 'json', ct: 24, cv: 0 },
    req_0: {
      module: 'music.search.SearchCgiService',
      method: 'DoSearchForQQMusicDesktop',
      param: { num_per_page: 10, page_num: 1, query: keyword, search_type: 0 },
    },
  };
  const headers = { 'Content-Type': 'application/json', Referer: 'https://y.qq.com/' };
  const cookie = cookieOf(c);
  if (cookie) headers.Cookie = cookie;
  const resp = await httpFetch('https://u.y.qq.com/cgi-bin/musicu.fcg', c, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    expectJson: true,
  });
  const json = await resp.json();
  const list = json?.req_0?.data?.body?.song?.list;
  if (!Array.isArray(list)) return [];
  return list.map((s) => ({
    songmid: String(s.mid || s.songmid || ''),
    mediaMid: String(s?.file?.media_mid || s.strMediaMid || s.mid || ''),
    name: String(s.title || s.name || s.songname || '').trim(),
    album: String(s?.album?.name || s.albumname || '').trim(),
    year: String(s.time_public || '').slice(0, 4),
    singers: (s.singer || []).map((x) => String(x?.name || '')).filter(Boolean),
    seconds: Number(s.interval || 0),
    payplay: Number(s?.pay?.pay_play ?? s?.pay?.payplay ?? 0),
    size320: Number(s?.file?.size_320mp3 || s.size320 || 0),
    hot: Number(s.listenCount || 0) || 0,
  })).filter((s) => s.songmid && s.name);
}

async function searchSoso(keyword, c) {
  const url = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?p=1&n=10&w=${encodeURIComponent(keyword)}&format=json&cr=1&g_tk=5381&t=0&flag_qc=0&platform=yqq`;
  const json = await getJson(url, c, { Referer: 'https://y.qq.com/' });
  const list = json?.data?.song?.list;
  if (!Array.isArray(list)) return [];
  return list.map((s) => ({
    songmid: String(s.songmid || ''),
    mediaMid: String(s.strMediaMid || s.media_mid || s.songmid || ''),
    name: String(s.songname || s.songName || '').trim(),
    album: String(s.albumname || s.albumName || '').trim(),
    year: '',
    singers: (s.singer || []).map((x) => String(x?.name || '')).filter(Boolean),
    seconds: Number(s.interval || 0),
    payplay: Number(s?.pay?.payplay ?? 0),
    size320: Number(s.size320 || 0),
    hot: Number(s.listenCount ?? 0) || 0,
  })).filter((s) => s.songmid && s.name);
}

async function searchQQ(keyword, c) {
  const word = String(keyword || '').trim();
  if (!word) return [];
  const gap = 300 - (Date.now() - lastSearchAt);
  if (gap > 0) await sleep(gap);
  lastSearchAt = Date.now();
  try {
    const list = await searchMusicu(word, c);
    if (list.length) return list;
  } catch (error) {
    warn(`musicu 搜索失败（${word}）：${error?.message ?? error}`);
  }
  try { return await searchSoso(word, c); } catch (error) { warn(`soso 搜索失败（${word}）：${error?.message ?? error}`); }
  return [];
}

function normText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s·・\-—_/\\]+/g, '')
    .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '');
}

function scoreSong(song, want) {
  const name = normText(song.name);
  const wantName = normText(want.name);
  let score = 0;
  if (!wantName) return 0;
  if (name === wantName) score += 6;
  else if (name.includes(wantName) || wantName.includes(name)) score += 3;
  if (want.artist) {
    const artist = normText(want.artist);
    const hit = song.singers.some((s) => {
      const one = normText(s);
      return one && (one.includes(artist) || artist.includes(one) || one.split('/').some((part) => part && artist.includes(part)));
    });
    if (hit) score += 4;
  }
  if (want.seconds && song.seconds) {
    if (Math.abs(song.seconds - want.seconds) <= Math.max(8, want.seconds * 0.1)) score += 2;
    else if (song.seconds < 60) score -= 3;
  }
  const bad = /live|演唱会|翻唱|cover|伴奏|纯音乐|钢琴|吉他|dj|remix|片段|试听|铃声|童声|女声版|男声版/i;
  if (bad.test(song.name) && !bad.test(String(want.name || ''))) score -= 4;
  return score;
}

function pickBest(candidates, want, minScore = 3) {
  if (!candidates.length) return null;
  const ranked = candidates
    .map((song, index) => ({ song, index, score: scoreSong(song, want) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const top = ranked[0];
  // 完全对不上（歌名也不沾边、歌手也不沾边）就当没搜到，免得发错歌。
  if (top.score < minScore) return null;
  return top.song;
}

/** 已知 songmid 时补一次详情：歌名 / 歌手 / 时长（匿名可用）。 */
async function qqDetail(songmid, c) {
  try {
    const json = await getJson(`https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=${songmid}&format=json&platform=yqq`, c, { Referer: 'https://y.qq.com/' });
    const s = json?.data?.[0];
    if (!s) return null;
    return {
      songmid: String(s.songmid || songmid),
      mediaMid: String(s.file?.media_mid || s.strMediaMid || songmid),
      name: String(s.name || s.title || '').trim(),
      singers: (s.singer || []).map((x) => String(x?.name || '')).filter(Boolean),
      seconds: Number(s.interval || 0),
      payplay: Number(s?.pay?.payplay ?? 0),
      size320: Number(s?.file?.size_320mp3 ?? 0),
    };
  } catch (error) {
    warn(`Q音详情失败（${songmid}）：${error?.message ?? error}`);
    return null;
  }
}

/**
 * 在 Q音搜歌并配对。
 * freeOnly=true 时只在 payplay=0（免费可播）的候选里挑，挑不到就返回 null，
 * 用于没配会员 Cookie 的场景：宁可发同名的现场版/翻唱版，也不回一句「要会员」。
 */
async function findOnQQ(want, c, freeOnly = false) {
  const queries = [];
  const name = String(want.name || '').trim();
  const artist = String(want.artist || '').trim();
  if (name && artist) queries.push(`${name} ${artist}`);
  if (name) queries.push(name);
  if (!queries.length) return null;
  for (const q of queries) {
    let list = [];
    try { list = await searchQQ(q, c); } catch (error) { warn(`Q音搜索失败（${q}）：${error?.message ?? error}`); }
    // 认歌给了歌手，就只认这个歌手的版本，别把同名翻唱当原唱
    if (artist) list = list.filter((s) => singerLike(s.singers, artist));
    if (freeOnly) {
      const free = list.filter((s) => Number(s.payplay || 0) === 0);
      // 免费候选放宽到 2 分：歌名沾边就算，允许「（xxx版）」这种后缀
      const pick = pickBest(free, want, 2);
      if (pick) { pick.freeOnly = true; return pick; }
      continue;
    }
    const best = pickBest(list, want);
    // 只有歌手对得上、歌名完全不像的不算命中（否则搜「前前前世」会拿到同歌手的《スパークル》）
    if (best && nameLike(best.name, name)) return best;
  }
  return null;
}

/** 去掉【】（）「」这类装饰段与标点，只留「真正的歌名」，用来比对同名。 */
function titleCore(raw) {
  return String(raw || '')
    .replace(/[【\[（(「『][^】\]）)」』]{0,40}[】\]）)」』]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

function nameLike(have, want) {
  const a = normText(have);
  const b = normText(want);
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const hit = [...b].filter((ch) => a.includes(ch)).length;
  return hit / b.length >= 0.6;
}

/** 全角转半角 + 去掉所有分隔符前后的空白，只留字母数字汉字。 */
function flatName(raw) {
  return String(raw || '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .toLowerCase()
    .replace(/[\s·・\-—_/\\]+/g, '');
}

/** 把「A&B / A、B / A feat. B / A/B」拆成单个歌手名。 */
function splitSingers(singers) {
  const raw = Array.isArray(singers) ? singers : [String(singers || '')];
  const out = [];
  for (const one of raw) {
    for (const part of String(one || '').split(/[&、,，/／]|\bfeat\.?\b|\bft\.?\b|\bx\b/i)) {
      const t = flatName(part);
      if (t) out.push(t);
    }
  }
  return out;
}

// 中英名对照的种子表：Q音 里同一歌手的两种写法。只放确定无歧义的，需要时往这里加。
const SINGER_ALIAS = [
  ['周杰伦', 'jaychou'],
  ['邓紫棋', 'gem'],
  ['林俊杰', 'jjlin'],
  ['陈奕迅', 'easonchan'],
  ['王力宏', 'leehomwang'],
  ['蔡依林', 'jolintsai'],
  ['张学友', 'jackycheung'],
  ['五月天', 'mayday'],
];

/** 候选的歌手列表里有没有这个歌手（RADWIMPS / 陈百强 / 陈百强&xxx 都算） */
function singerLike(singers, want) {
  const w = flatName(want);
  if (!w) return true;
  const list = splitSingers(singers);
  if (!list.length) return true; // Q音偶尔缺歌手字段，别一票否决
  const ws = [w];
  for (const [zh, en] of SINGER_ALIAS) {
    if (w === zh) ws.push(en);
    if (w === en) ws.push(zh);
  }
  return list.some((s) => ws.some((x) => s.includes(x) || x.includes(s)));
}

// ── 按描述找歌（@点歌 用）──────────────────────────────────────────────────

// 描述里这些词不带信息量，别拿来给歌名加分
const DESC_STOP = /^(?:我想听|想听|我要听|要听|我要听这个|我要这个|听这个|就这个|随便|来点|有点|那种|那种的|这种感觉|感觉|风格|类似|像是|一首|一首歌|歌曲|歌|音乐|的|吧|呢|啊|呀|吗|就行)$/;

// 描述里的「要点词」：抠掉之后剩下的才是真正的检索核心（天气之子的主题曲 → 天气之子）
const DESC_FILLER = /(?:我想听|我要听这个|我要听|我要这个|听这个|就这个|帮我找|帮我|给我|麻烦你|麻烦|请|来一首|来首|放一首|放首|唱一首|唱首|点一首|点首|点歌|听一下|听下|找一下|找找|随便来|随便)/g;
const DESC_MEDIA = /(?:的)?(?:主题曲|片头曲|片尾曲|插曲|原声带|原声|ost|bgm|op|ed|mv|版本|现场版|伴奏版)/gi;

function descCore(desc) {
  return String(desc || '')
    .replace(DESC_FILLER, ' ')
    .replace(DESC_MEDIA, ' ')
    .replace(/[，,。、；;：:！!？?~～"'“”‘’（）()【】\[\]《》「」〈〉\/\\|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[的\s]+|[的\s]+$/g, '')
    .trim();
}

function descTokens(desc) {
  return String(desc || '')
    .replace(DESC_FILLER, ' ')
    .split(/[\s,，。、;；:：!！?？~～"'“”‘’()（）\[\]【】/\\|]+/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 2 && !DESC_STOP.test(x));
}

/** 描述 → 候选歌的贴合度：歌名/歌手命中越多、越像整句，分越高。 */
function scoreByDesc(song, desc, tokens) {
  const name = normText(song.name);
  const singers = (song.singers || []).map(normText).filter(Boolean);
  const all = normText(`${song.name}${(song.singers || []).join('')}`);
  const d = normText(desc);
  let score = 0;
  if (d && name === d) score += 8;
  else if (d && name && (name.includes(d) || d.includes(name))) score += 4;
  for (const token of tokens) {
    const t = normText(token);
    if (!t) continue;
    if (name.includes(t)) score += 3;
    else if (singers.some((s) => s.includes(t) || t.includes(s))) score += 3;
    else if (all.includes(t)) score += 1;
    else {
      // 只沾到部分字也给点分：「下雨天」→「雨天」
      const chars = [...t];
      const hit = chars.filter((ch) => all.includes(ch)).length;
      if (chars.length >= 2 && hit / chars.length >= 0.6) score += 1;
    }
  }
  if (song.hot > 0) score += Math.min(1.5, Math.log10(song.hot + 1) / 4); // 热度只做微弱加权
  // 没点明要现场/改编版，就把各种「非原版」压下去：DJ、慢摇、环绕、现场、综艺、伴奏、翻唱、片段…
  const wantVariant = /现场|live|演唱会|综艺|伴奏|纯音乐|dj|remix|翻唱|钢琴|慢摇/i.test(desc);
  if (!wantVariant && /live|现场|演唱会|综艺|伴奏|纯音乐|钢琴|吉他|铃声|片段|试听|翻唱|cover|dj|remix|mix|慢摇|环绕|加速|降调|抖音|童声|女声版|男声版/i.test(song.name)) score -= 3;
  // 有声书 / 电台 / 讲故事这类长音频，不是「一首歌」，没点名要就别推
  const wantTalk = /有声|广播剧|故事|电台|相声|节目|播客|小说/i.test(desc);
  if (!wantTalk && /讲故事|有声书|广播剧|电台|相声|节目|播客|小说|第\d+[集话]|\d{2,4}集/i.test(song.name)) score -= 3;
  // 带括号后缀的（「冰雨 (xx版)」）一般不是原版，轻压一手，让「冰雨」这种干净的原名排前面
  if (!wantVariant && /[（(\[【].+[）)\]】]\s*$/.test(song.name)) score -= 1;
  // 短视频/自媒体搬来的长标题（带 #话题、十几二十个字），多半不是正经曲目
  if (song.name.length > 20 || /#/.test(song.name)) score -= 4;
  if (Number(song.payplay || 0) > 0) score -= 0.5; // 会员曲略降，没配 Cookie 时更容易落到免费版
  return score;
}

// ── 版本判定 + 一句评价（发语音前那句介绍，不经过模型）──────────────────────

const REVIEWS = {
  录音室版: [
    '原版编曲最干净，越听越有味道',
    '最标准的一版，闭眼听就对了',
    '录音室原味，耐听不吵人',
    '被翻唱过无数次的底本，稳',
    '原唱才有的味道，编曲也稳',
    '开口就是回忆，循环也不腻',
  ],
  现场版: [
    '现场气息更活，欢呼声都在里头',
    '这版尾音拖得漂亮，氛围很足',
    'live 的呼吸感，比录音室更烫',
    '掌声一进来，情绪就到位了',
  ],
  综艺现场版: [
    '综艺舞台收音一般，气氛倒是热',
    '有掌声有互动，音质别太挑剔',
  ],
  翻唱版: [
    '换了人唱，情绪走向全不一样',
    '翻唱味道不同，当作另一种听法',
  ],
  伴奏版: [
    '纯伴奏没人声，想唱就自己顶上',
    '拿去练歌或当背景都挺合适',
  ],
  纯音乐版: [
    '没有词，情绪反而更满',
    '器乐铺底，安静时候听正好',
  ],
  试听片段: [
    '这只是试听片段，听个味道就完',
  ],
  节目音频: [
    '这是完整节目音频，当播客听吧',
    '电台节目整段放，别当成歌',
  ],
  影视原声: [
    '剧里听过的旋律，画面感很强',
    '前奏一起就想起那场戏',
  ],
  改编版: [
    '节奏改快了，适合路上听',
    '改编得挺野，原味淡了些',
  ],
};

function hashOf(text) {
  let h = 0;
  for (const ch of String(text || '')) h = (h * 131 + ch.codePointAt(0)) % 100003;
  return h;
}

/** 这一版是什么来头：从歌名/专辑名里认，认不出就当录音室版。 */
function versionOf(song) {
  const text = `${song?.name || ''} ${song?.album || ''}`;
  if (/节目|电台|广播剧|有声书|相声|播客/.test(text)) return '节目音频';
  if (/伴奏/.test(text)) return '伴奏版';
  if (/纯音乐|钢琴|吉他|八音盒|音乐盒|器乐/.test(text)) return '纯音乐版';
  if (/铃声|片段|试听/.test(text)) return '试听片段';
  if (/dj|remix|混音|加速|降调|女声版|男声版|童声版/i.test(text)) return '改编版';
  if (/综艺|大国民|歌手|蒙面|好声音|舞台|春晚|CCTV|音乐频道|跨年|金曲/i.test(text)) return '综艺现场版';
  if (/演唱会|现场|live/i.test(text)) return '现场版';
  if (/翻唱|cover|致敬/i.test(text)) return '翻唱版';
  if (/电视剧|电影|原声|ost|片头|片尾|插曲/i.test(text)) return '影视原声';
  return '录音室版';
}

function reviewOf(song, version) {
  const pool = REVIEWS[version] || REVIEWS['录音室版'];
  return pool[hashOf(song?.songmid || song?.name) % pool.length];
}

/** 语音条前面那句：谁唱的、哪年的什么版本、一句 20 字左右的评价。同一首歌永远同一句。 */
function captionOf(song, want = {}, review = '') {
  const name = song?.name || want?.name || '';
  const who = (song?.singers || []).filter(Boolean).join('/') || want?.artist || '';
  const version = versionOf(song);
  const year = (song?.year && /^(?:19|20)\d{2}$/.test(String(song.year)) ? String(song.year) : '')
    || (`${song?.name || ''} ${song?.album || ''}`.match(/(?:19|20)\d{2}/) || [''])[0];
  const words = String(review || '').trim() || reviewOf(song, version);
  return `《${name}》${who ? ` ${who}` : ''} · ${year ? `${year}年` : ''}${version}：${words}`;
}

// ── 「先想一下是哪一首」：借宿主配的模型，把口语描述翻成具体歌 ───────────────
// 只在认歌这一下用一次模型（约 900 token），不改人设、不进对话上下文。

let hostApiCache;
async function hostApi() {
  if (hostApiCache !== undefined) return hostApiCache;
  hostApiCache = null;
  let json = null;
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const tries = [];
    if (process.env.QQAGENT_CONFIG) tries.push(process.env.QQAGENT_CONFIG);
    // ① 装在哪：QQ Agent.exe 同级的 data/ ② 从插件文件往上三级 ③ 当前工作目录
    if (process.execPath) tries.push(path.join(path.dirname(process.execPath), 'data', 'config.json'));
    try { tries.push(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../data/config.json')); } catch { /* 忽略 */ }
    if (process.cwd()) tries.push(path.join(process.cwd(), 'data', 'config.json'));
    for (const file of tries) {
      if (!file) continue;
      try {
        const raw = fs.readFileSync(file, 'utf8');
        const cand = JSON.parse(raw);
        if (cand?.api?.baseUrl && cand?.api?.apiKey) { json = cand; log(`模型配置取自 ${file}`); break; }
      } catch { /* 换下一条路径 */ }
    }
    if (!json) warn(`没找到能用的模型配置（试过 ${tries.filter(Boolean).join(' | ')}）`);
  } catch (error) {
    warn(`读宿主模型配置失败：${error?.message ?? error}`);
  }
  if (json) {
    const api = json.api || {};
    const baseUrl = String(api.baseUrl || '').trim().replace(/\/+$/, '');
    const apiKey = String(api.apiKey || '').trim();
    const model = String(api.model || '').trim() || 'deepseek-chat';
    const plans = [{ baseUrl, apiKey, model, label: model }];
    const providers = Array.isArray(json.providers) ? json.providers : [];
    for (const f of (Array.isArray(api.fallbackModels) ? api.fallbackModels : [])) {
      const p = providers.find((x) => x && x.id === f?.provider) || {};
      const b = String(p.baseURL || p.baseUrl || '').trim().replace(/\/+$/, '');
      const k = String(p.apiKey || '').trim();
      const m = String(f?.model || '').trim();
      if (b && k && m) plans.push({ baseUrl: b, apiKey: k, model: m, label: m });
    }
    hostApiCache = { baseUrl, apiKey, model, plans };
  }
  return hostApiCache;
}

function parseLooseJson(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

async function thinkSong(desc, c, ctxHint = '') {
  const api = await hostApi();
  if (!api) { warn('没读到宿主模型配置，跳过认歌，直接按关键词搜'); return null; }
  const plans = [...(api.plans || [])];
  const override = String(c.thinkModel || '').trim();
  if (override) plans.unshift({ ...plans[0], model: override, label: override });
  if (!plans.length) return null;
  const userText = `用户的描述：「${String(desc).slice(0, 80)}」\n\n`
    + (ctxHint ? `这个群刚放过：${String(ctxHint).slice(0, 120)}。用户只打一个碎片或拼错的词时，先想"他是不是接着刚放的那位点歌"——在这些歌手的作品里找与原话最接近的那首，这层上下文比纯拼写距离更可靠；最后仍要跟原话的字母对得上，别硬套。\n` : '')
    + '按可能性从高到低给出最多 3 首歌，并为第一首写一句 20 字左右的中文短评（口语、具体，别用"经典""好听"这种空话）。\n'
    + 'name 只写歌本的官方原名，不要带版本后缀（DJ版/福音版/现场/伴奏这些都不写进 name）：日文/英文/韩文/粤语原名照抄，绝对不要翻译成中文标题；'
    + '中文歌就写中文原名。同一首歌有多个叫法时，name 放原名，另起一个别名放括号里，例如「愛にできることはまだあるかい（爱能做到的还有什么）」。\n'
    + 'version 写用户额外指定的演绎版本。用户原话里已经说了版本词（例如「司风版」「DJ版」「福音版」）时，必须一字不改地照抄那个词，不要替换成「翻唱」「现场」这类笼统说法；用户没说版本才填空字符串。\n'
    + 'artist 只在有把握时填，不确定就填空字符串，宁可空着也别猜。\n'
    + '用户手打的歌名经常拼错（少字母、多字母、字母顺序错、i/h/l 混淆）。原话和某首知名曲目只差一两个字母、读音也几乎一样时，就认定是那首，别因为拼错当成没这首歌；'
    + '这种情况在 review 里点一句「你打的是 xx，我按 yy 放的」。只认拼写高度接近的，别借机换成名字不沾边的歌。\n'
    + '如果描述是风格/情绪类（如“安静点的粤语老歌”“适合下雨天听的”），就给三首最符合这个味道的具体歌。\n'
    + '输出格式：{"songs":[{"name":"歌名","artist":"歌手","version":""}],"review":"一句短评"}';

  let round = 0;
  for (const plan of plans) {
    round += 1;
    const body = {
      model: plan.model,
      messages: [
        {
          role: 'system',
          content: round === 1
            ? '你是点歌台的值班编辑。用户用一句口语说想听什么，你负责判断他具体指的是哪一首歌。只输出 JSON，不要解释、不要客套。'
              + ' 铁律：只给真正对得上号的歌。用户报的歌名或歌词你没把握、曲库里也可能没有时，songs 必须返回空数组 []，绝对不许拿意境相近、名字沾个边别的歌凑数。'
              + ' 例外：明显是手打拼错的（少或多一两个字母、字母顺序颠倒、i/h/l 混淆、读音一致），按拼写最接近的那首知名曲目纠回来，这不算凑数。'
            : '只输出一个 JSON 对象，不要任何分析、英文、前后缀。格式固定为 {"songs":[{"name":"歌名","artist":"歌手","version":""}],"review":"短评"}，name 不带版本后缀，不确定就把 artist、version 留空；想不起来是哪首就返回 {"songs":[]}。',
        },
        { role: 'user', content: userText },
      ],
      temperature: round === 1 ? 0.4 : 0.2,
      max_tokens: 1500,
      stream: false,
    };
    try {
      const resp = await httpFetch(
        `${plan.baseUrl}/chat/completions`,
        { ...c, timeoutMs: Math.max(Number(c.timeoutMs) || 15000, 20000) },
        { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${plan.apiKey}` }, body: JSON.stringify(body) },
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      const message = json?.choices?.[0]?.message || {};
      const content = String(message.content || '').trim() || String(message.reasoning_content || '');
      const data = parseLooseJson(content);
      if (!data || !Array.isArray(data.songs) || !data.songs.length) {
        // 模型明确说"想不起来"（空 songs）是正确行为，别记成告警
        if (data && Array.isArray(data.songs) && !data.songs.length) log(`认歌（${plan.label}）：「${String(desc).slice(0, 30)}」→ 对不上号，模型主动留空`);
        else warn(`认歌输出没解析出来（${plan.label}）：${content.slice(0, 60)}`);
        continue;
      }
      const songs = data.songs
        .map((s) => ({
          name: String(s?.name || '').trim(),
          artist: String(s?.artist || '').trim(),
          version: String(s?.version || '').trim(),
        }))
        .filter((s) => s.name)
        .slice(0, 3);
      if (!songs.length) continue;
      const review = String(data.review || '').replace(/\s+/g, '').slice(0, 40);
      log(`认歌（${plan.label}）：「${String(desc).slice(0, 30)}」→ ${songs.map((s) => `${s.name}${s.artist ? '-' + s.artist : ''}${s.version ? '+' + s.version : ''}`).join(' / ')}${review ? `｜${review}` : ''}`);
      return { songs, review };
    } catch (error) {
      warn(`认歌失败（${plan.label}）：${error?.message ?? error}`);
    }
  }
  return null;
}

/**
 * 一句描述 → 排好序的候选列表。
 * 先拿整句搜，再拆词补搜（最多 4 轮），按贴合度重排；
 * 一条都对不上的时候仍然返回候选，交给 Q音 自己的相关度兜底（宁可选错也不哑掉）。
 */
async function rankByDescription(desc, c) {
  const text = String(desc || '').trim();
  if (!text) return [];
  const tokens = descTokens(text);
  const queries = [];
  const push = (q) => {
    const s = String(q || '').trim();
    if (s && !queries.includes(s)) queries.push(s);
  };
  push(text);
  const core = descCore(text);
  if (core && core !== text) push(core);
  if (tokens.length >= 2) push(`${tokens[0]} ${tokens[1]}`);
  if (tokens.length) push(tokens.join(' '));
  for (const t of tokens) push(t);

  const seen = new Map();
  for (const q of queries.slice(0, 4)) {
    let list = [];
    try { list = await searchQQ(q, c); } catch (error) { warn(`描述搜索失败（${q}）：${error?.message ?? error}`); }
    for (const song of list) if (!seen.has(song.songmid)) seen.set(song.songmid, song);
    if (seen.size >= 20) break;
  }
  const pool = [...seen.values()];
  if (!pool.length) return [];
  const ranked = pool
    .map((song, index) => ({ song, index, score: scoreByDesc(song, text, tokens) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  if (ranked[0].score < 1.5) log(`描述「${text}」没精确命中，Q音 相关度最高的候选：${ranked[0].song.name}（还要过相关性校验）`);
  return ranked.map((x) => x.song).slice(0, 10);
}

async function searchByDescription(desc, c) {
  const list = await rankByDescription(desc, c);
  return list[0] || null;
}

/** 描述本身就是个干净歌名（「鲸落万物生」「晴天」）时，直接搜，不花 token。 */
async function quickExactHit(text, c) {
  const key = String(text || '').trim();
  if (key.length < 2 || key.length > 24) return null;
  const parts = key.split(/\s+/).filter(Boolean);
  // 「麻雀 李荣浩」这种「歌名 + 歌手」直接认；带语气词/长句的不算
  if (parts.length > 2) return null;
  if (/[,，。、；;：:！!？?~～]/.test(key)) return null;
  // 单个词的才可能是歌名；带「想听/那种」这类语气词、又偏长的，交给认歌
  if (parts.length === 1 && key.length > 4 && /的|想|听|要|来|放|唱|点|那种|感觉|适合/.test(key)) return null;
  if (parts.length === 1 && key.length > 12) return null;
  const list = await searchQQ(key, c).catch(() => []);
  const want = normText(parts[0]);
  const artist = parts.length > 1 ? parts[1] : '';
  const ok = (s) => {
    const name = normText(s.name);
    const same = name === want || (name.startsWith(want) && name.length - want.length <= 4);
    if (!same) return false;
    return artist ? singerLike(s.singers, artist) : true;
  };
  return list.find((s) => ok(s) && normText(s.name) === want && (!artist || singerLike(s.singers, artist)))
    || list.find(ok)
    || null;
}

/** 超长就不发语音条；秒数未知的不拦 */
function tooLong(song) {
  const sec = Number(song?.seconds || 0);
  return sec > MAX_SONG_SEC;
}

/** 短得离谱就是试听片段（会员曲常只给 30~60 秒）；秒数未知的不拦 */
function tooShort(song) {
  const sec = Number(song?.seconds || 0);
  return sec > 0 && sec < MIN_SONG_SEC;
}

/** 60~90 秒：不拦，但要留痕，方便以后看要不要收紧 */
function isShortish(song) {
  const sec = Number(song?.seconds || 0);
  return sec >= MIN_SONG_SEC && sec < WARN_SONG_SEC;
}

/** 候选名里的版本标签（括号里的那段；没有括号算「原版」） */
function versionTags(list) {
  const out = [];
  for (const s of list) {
    const tag = (String(s.name).match(/[（(]([^）)]{1,20})[）)]/)?.[1] || '原版').trim();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out.slice(0, 4);
}

/** 按歌名捞同名候选：只要「同一首歌」，同歌手的别的歌不算。歌手匹配的排前面，免费版本优先。
 *  version 传进来时先搜「歌名 版本」，用户在括号外点版本词（「雨爱 司风版」）时才搜得到。 */
async function candidatesOf(name, singer, c, version = '') {
  const variants = [];
  const ver = String(version || '').trim();
  if (ver && String(name || '').trim()) variants.push(`${String(name).trim()} ${ver}`);
  variants.push(String(name || '').trim());
  const bare = String(name || '').replace(/[（(][^）)]*[）)]/g, '').trim();
  const alias = (String(name || '').match(/[（(]([^）)]{2,40})[）)]/)?.[1] || '').trim();
  for (const alt of [bare, alias]) if (alt && !variants.includes(alt)) variants.push(alt);

  const out = [];
  const seen = new Set();
  for (const q of variants) {
    if (!q) continue;
    let list = [];
    try { list = await searchQQ(q, c); } catch { list = []; }
    for (const s of list) {
      const key = s.songmid || s.name;
      if (!key || seen.has(key)) continue;
      const nm = normText(s.name);
      const core = normText(titleCore(s.name));
      const t = normText(q);
      const coreQ = normText(titleCore(q));
      const same = (t && nm.includes(t)) || (core && coreQ && (core === coreQ || core.includes(coreQ)));
      if (!same) continue;
      seen.add(key);
      out.push(s);
    }
    if (out.length) break;
  }
  // 点了歌手就只要这个歌手的版本：搜到一堆翻唱但没一个是他唱的，就是「没有」，
  // 不能拿别人的版本顶（实测：点《夜曲》周杰伦，回落到沐沐版发出去）。
  const bySinger = singer ? out.filter((s) => singerLike(s.singers, singer)) : [];
  if (singer && !bySinger.length) return [];
  const pool = bySinger.length ? bySinger : out;
  return pool
    .slice()
    .sort((a, b) => (Number(a.payplay || 0) - Number(b.payplay || 0)) || (Number(a.seconds || 0) - Number(b.seconds || 0)));
}

/** 挑用户要的版本：version 空就取默认那首；写了但候选里没有 → hit=false，不拿别的版本顶。 */
/** 同音容错：「司凤版」≈「司风版」。等长、首字相同、过半字一致才算同一个版本。 */
function versionNear(a, b) {
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  if (a.length < 2 || a.length !== b.length) return false;
  if (a[0] !== b[0]) return false;
  let hit = 0;
  for (let i = 0; i < a.length; i += 1) if (a[i] === b[i]) hit += 1;
  return hit / a.length >= 0.5;
}

function pickByVersion(list, version, baseName) {
  const raw = String(version || '').trim();
  if (!raw) {
    // 没点版本就优先「原版」（歌名就是原名、不带任何括号后缀），别默认挑电音版/现场版
    const flat = (x) => String(x).toLowerCase()
      .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '')
      .replace(/[\s·・\-—_/\\]+/g, '');
    const b = baseName ? flat(baseName) : '';
    if (b) {
      const noBracket = list.filter((s) => !/[（(\[【]/.test(String(s.name)));
      const exact = noBracket.find((s) => flat(s.name) === b) || list.find((s) => flat(s.name) === b);
      if (exact) return { song: exact, hit: true };
    }
    return { song: list[0], hit: true };
  }
  // 注意：不能用 normText 比，它会把括号里的「(DJ版)」整段删掉
  const flat = (x) => String(x).toLowerCase().replace(/[\s·・\-—_/\\]+/g, '');
  const keys = [raw, raw.replace(/版$/, ''), raw.replace(/版$/, '版')].map(flat).filter(Boolean);
  for (const s of list) {
    const nm = flat(s.name);
    if (keys.some((k) => nm.includes(k))) return { song: s, hit: true };
  }
  // 同音容错：用户嘴里是「司凤版」，曲库里写「司风版」。只拿括号里的版本片段比，
  // 等长、首字相同、过半字一致才算同一个版本（原版/翻版这种首字不同的不认）。
  const near = (a, b) => {
    if (!a || !b) return false;
    if (a.includes(b) || b.includes(a)) return true;
    if (a.length < 2 || a.length !== b.length) return false;
    if (a[0] !== b[0]) return false;
    let hit = 0;
    for (let i = 0; i < a.length; i += 1) if (a[i] === b[i]) hit += 1;
    return hit / a.length >= 0.5;
  };
  for (const s of list) {
    const tag = (String(s.name).match(/[（(\[【]([^）)\]】]*)[）)\]】]/)?.[1] || '').trim();
    const tg = flat(tag).replace(/版$/, '');
    if (!tg) continue;
    if (keys.some((k) => near(flat(k).replace(/版$/, ''), tg))) return { song: s, hit: true };
  }
  return { song: list[0], hit: false };
}

/** 关键词兜底的闸门：描述里的有效词得**全部**落到歌名/歌手里，只沾一个不算。
 *  例：「不代表不等于」只有《不代表》沾一半 → 不算；「周杰伦 稻香」词都落在歌名+歌手 → 算。 */
function nameCovers(name, desc, singers = []) {
  const nm = normText(name);
  const hay = nm + (Array.isArray(singers) ? singers.map(normText).join('') : '');
  if (!hay) return false;
  const toks = descTokens(desc).map(normText).filter((t) => t.length >= 2);
  if (!toks.length) return false;
  // 歌名里带括号版本标签的，抽出来单独比（「雨爱 (司凤版)」里的「司凤版」）
  const tags = (String(name).match(/[（(\[【]([^）)\]】]*)[）)\]】]/g) || [])
    .map((x) => normText(String(x).replace(/[（()）\[\]【】]/g, '')).replace(/版$/, ''))
    .filter(Boolean);
  return toks.every((t) => {
    if (hay.includes(t) || t.includes(hay)) return true;
    // 版本词「司风版」：曲库里写成「司凤版」，走同音容错，别一票否决
    if (/版$/.test(t)) {
      const core = normText(t).replace(/版$/, '');
      if (core && tags.some((x) => versionNear(x, core))) return true;
      if (core && hay.includes(core)) return true;
    }
    if (t.length < 4) return false; // 太短的词不比相似度，避免「最后的」糊到「最后的记忆」
    const hit = [...t].filter((ch) => hay.includes(ch)).length;
    return hit / t.length >= 0.8;
  });
}

/** 认歌候选跟用户原话得有实打实的交集：模型想不起来时爱瞎猜一首别的歌，这里把它挡掉。 */
function relatedTo(name, artist, desc) {
  const d = normText(desc);
  if (!d) return false;
  // 判据只看歌名：歌名（或去掉括号后的核心名）出现在原话里就算相关。
  // 以前拿「歌名+歌手」的字符重合率当闸门，「雨爱 司凤版 古岛斐」这种
  // 「歌名+版本+歌手」会因为分母变大而掉到 0.5 以下，被误判成凑数。
  const names = [name, titleCore(name)].map((x) => normText(x)).filter((x) => x.length >= 2);
  if (!names.length) return false;
  if (names.some((x) => d.includes(x) || x.includes(d))) return true;
  // 用户只点了歌手、没点歌名（「来首周杰伦的」）：模型按歌手挑歌是合理的
  const ar = normText(artist || '');
  if (ar.length >= 2 && (d.includes(ar) || ar.includes(d))) return true;
  // 同音/形近兜底：原话里有一段跟歌名等长、逐字基本对得上（司凤 / 司风）
  for (const x of names) {
    for (let i = 0; i + x.length <= d.length; i += 1) {
      const w = d.slice(i, i + x.length);
      let hit = 0;
      for (let k = 0; k < x.length; k += 1) if (w[k] === x[k]) hit += 1;
      if (hit / x.length >= 0.6) return true;
    }
  }
  return false;
}

/** 点歌：外面这层只管进度条，真正干活的是 pointByDescriptionJob。 */
async function pointByDescription(chatKey, desc, c = cfg()) {
  progressBegin(chatKey, '认歌');
  try {
    const text = String(desc || '').replace(/[《》「」〈〉"'“”]/g, ' ').replace(/\s+/g, ' ').trim();
    const result = await pointByDescriptionJob(chatKey, text, c);
    progressEnd(result?.song?.name ? `《${result.song.name}》已发` : '曲库没有，回文字');
    return result;
  } catch (error) {
    progressEnd(`点歌失败：${String(error?.message ?? error).slice(0, 60)}`);
    throw error;
  }
}

/** 点歌主流程：先让模型认歌 → 再按关键词兜 → 音频 → 语音条。取不到音频就顺次换下一首。 */
async function pointByDescriptionJob(chatKey, desc, c = cfg()) {
  const noCookie = !cookieOf(c);
  const text = String(desc || '').trim();
  const picks = [];

  // 0) 描述就是干净歌名 → 直接命中，免模型
  const direct = await quickExactHit(text, c);
  if (direct) {
    log(`描述就是歌名，直接命中：${direct.name}`);
    picks.push({ song: direct, review: '' });
  }

  // 1) 先「想」：把口语描述翻成具体歌名歌手（模型只说歌名，不参与播放）
  const think = !picks.length && c.atSongThink !== false ? await thinkSong(text, c, recentSongsOf(chatKey).join(' / ')) : null;
  if (think) {
    let missing = null;
    // 用户点名了版本就只认这个版本（别拿同歌别的版本、也别拿别的歌冒充）；
    // 只是描述性的话，就允许模型的备选顶上，但那几首同样要过下面的同名/版本闸门
    const wantVersion = think.songs.map((s) => s.version).find(Boolean) || '';
    const tries = wantVersion
      ? think.songs.filter((s, i) => i === 0 || normText(text).includes(normText(s.name)))
      : think.songs;
    if (wantVersion) log(`用户要的版本：${wantVersion}`);
    let searched = 0; // 认歌给的歌里，有几首在 Q音 真搜到了
    // 用户报的是具体歌名/歌词（不是「适合下雨天听的」这种意境）时，候选歌名必须跟原话对得上，
    // 对不上就是模型在凑数（实测：点「不代表不等于」给回《暧昧》《慢冷》《说散就散》）。
    const strict = !/(?:那种|感觉|风格|类似|像|适合|听着|氛围|调调|味道|味儿|差不多|随便|来点|之类的)/.test(text);
    for (const want of tries) {
      if (strict && !relatedTo(want.name, want.artist, text)) {
        log(`认歌给的《${want.name}》跟「${String(text).slice(0, 20)}」对不上，跳过（不凑数）`);
        continue;
      }
      let list = await candidatesOf(want.name, want.artist, c, wantVersion || want.version || '');
      if (!list.length && want.artist) {
        // 认歌的歌手可能认错（「雨爱 司风版 古岛斐」被认成卓义峰）。pool 不回退是为了
        // 不拿别人的同名歌凑数，但如果这首歌确实存在、只是歌手不叫这个名，这里要再给一次机会。
        // 例外：这歌手正好是群里刚放过的那位，说明上下文已经把歌锁死了，同名歌只有别人的
        // 版本时不能拿别人的顶上——点 MJ 会收到一首别人的《Triller》，比没搜到更糟。
        const locked = recentSongsOf(chatKey).some((t) => t.includes(want.artist));
        const loose = await candidatesOf(want.name, '', c, wantVersion || want.version || '');
        list = locked ? loose.filter((s) => (s.singers || []).some((x) => singerLike([x], want.artist))) : loose;
        if (list.length) log(`认歌给的歌手「${want.artist}」在 Q音 没有《${want.name}》，去掉歌手再搜，找到 ${list.length} 个同名候选`);
        else if (loose.length) log(`《${want.name}》Q音 只有别人的版本，和刚放的 ${want.artist} 对不上，不拿别人的顶上`);
      }
      if (!list.length) {
        log(`认歌给的《${want.name}》在 Q音 没搜到，跳过`);
        continue;
      }
      searched += 1;
      let picked = pickByVersion(list, wantVersion || want.version, want.name);
      if (!picked.hit && (wantVersion || want.version)) {
        // 认歌可能把歌手认错了（「雨爱 司风版 古岛斐」被认成杨丞琳）：版本词在，
        // 就只按「歌名+版本」再搜一次，不带歌手过滤，让真版本有机会冒出来。
        const vlist = await candidatesOf(want.name, '', c, wantVersion || want.version);
        // 原话里如果点了歌手，先只在这个歌手的候选里找版本：点「雨爱 司风版 古岛斐」
        // 要的是古岛斐那版，不是同名的时年先生版。
        const said = normText(text);
        const bySaid = vlist.filter((s) => (s.singers || []).some((x) => said.includes(normText(x))));
        let vpick = { song: null, hit: false };
        if (bySaid.length) vpick = pickByVersion(bySaid, wantVersion || want.version, want.name);
        if (!vpick.hit) vpick = pickByVersion(vlist, wantVersion || want.version, want.name);
        // pickByVersion 在「没点版本」时会拿 list[0] 兜底（hit=true），这里必须区分：
        // 只有名字里真带这个版本标签的才算命中，否则会把杨丞琳原版当「司风版」发出去。
        const verKey = String(wantVersion || want.version || '').replace(/版$/, '');
        const reallyHasVersion = (s) => {
          const nm = String(s?.name || '');
          if (!verKey) return true;
          const tag = (nm.match(/[（(\[【]([^）)\]】]*)[）)\]】]/)?.[1] || '').trim().replace(/版$/, '');
          return (tag && versionNear(tag, verKey)) || nm.replace(/\s/g, '').includes(verKey);
        };
        if (vpick.hit && reallyHasVersion(vpick.song)) {
          log(`《${want.name}》按歌手没找到「${wantVersion || want.version}」，去掉歌手限制再搜，命中 ${vpick.song.name} / ${(vpick.song.singers || []).join('、')}`);
          picked = vpick;
          list.length = 0;
          list.push(...vlist);
        }
      }
      if (!picked.hit) {
        // 用户点名了某个版本，但曲库里只有别的版本：不拿别的版本冒充，直接说没有
        const tagsList = versionTags(list);
        const baseName = String(list[0].name).replace(/[（(][^）)]*[）)]/g, '').trim() || want.name;
        log(`认歌给的《${want.name}》没有「${wantVersion || want.version}」，Q音 现有：${tagsList.join(' / ')}`);
        missing = missing || { name: baseName, version: wantVersion || want.version, tags: tagsList };
        continue;
      }
      picks.push({ song: picked.song, review: '' });
    }
    if (think.review && picks.length) picks[0].review = think.review;
    if (!picks.length && missing) {
      const err = new Error(`《${missing.name}》没有「${missing.version}」这个版本`);
      err.code = 'VERSION_MISS';
      err.base = missing.name;
      err.want = missing.version;
      err.tags = missing.tags.join(' / ');
      throw err;
    }
    // 认歌给出了具体歌名，但 Q音 一首都没搜到：曲库就是没有，别拿关键词凑一首近似的顶上
    if (!picks.length && !searched) {
      const names = (think.songs || []).map((s) => `《${s.name}》`).join(' / ') || `「${String(desc).slice(0, 40)}」`;
      log(`认歌给的 ${names} 在 Q音 一首都没搜到，直接说没有`);
      const err = new Error(`曲库里没有 ${names}`);
      err.code = 'NO_CANDIDATE';
      throw err;
    }
  }

  // 2) 再按关键词捞一遍，**只在认歌没命中时**垫底（只认真沾边的，宁可不发也不发错）。
  //    这里必须判 picks.length：认歌已经认出周杰伦的《夜曲》，后面这步会把同名翻唱
  //    （沐沐版）一起塞进候选，取不到会员音频时顺着 continue 就发错人的歌了。
  if (!picks.length) {
    progressStage('查曲库');
    const keyword = (await rankByDescription(text, c)).filter((s) => nameCovers(s.name, text, s.singers));
    for (const song of keyword) picks.push({ song, review: '' });
  }

  // 去重（同一首只留第一次出现的）
  const seen = new Set();
  const list = picks.filter((p) => {
    const key = p.song?.songmid || `${p.song?.name}|${p.song?.singers?.join('/')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  if (!list.length) {
    const err = new Error(`曲库里没有「${String(desc).slice(0, 40)}」`);
    err.code = 'NO_CANDIDATE';
    throw err;
  }

  // 时长：太长的不发（BGM / 连弹 / 合集），太短的也不发（会员曲的试听片段）
  const fit = list.filter((p) => !tooLong(p.song) && !tooShort(p.song));
  for (const p of list.filter((x) => tooShort(x.song))) {
    log(`《${p.song.name}》只有 ${p.song.seconds} 秒，是试听片段，不发`);
  }
  for (const p of list.filter((x) => isShortish(x.song))) {
    log(`《${p.song.name}》只有 ${p.song.seconds} 秒（<${WARN_SONG_SEC}s），可能是剪辑版，先照发`);
  }
  if (!fit.length) {
    const s = list[0].song;
    const sec = Number(s.seconds || 0);
    if (sec && sec < MIN_SONG_SEC) {
      log(`《${s.name}》只搜到 ${sec} 秒的试听片段，不发`);
      await sendSegments(chatKey, [{ type: 'text', text: `《${s.name}》只找得到 ${sec} 秒的试听片段，整首要么是会员曲要么没版权，不发了。` }]);
    } else {
      log(`《${s.name}》${Math.round(sec / 60)} 分钟，超过 ${Math.round(MAX_SONG_SEC / 60)} 分钟上限，不发`);
      await sendSegments(chatKey, [{ type: 'text', text: `《${s.name}》有 ${Math.round(sec / 60)} 分钟，太长了，语音条发不动，换首短的？` }]);
    }
    return null;
  }
  list.length = 0;
  list.push(...fit);
  let lastError = null;
  progressStage('取音频');
  for (const pick of list.slice(0, 5)) {
    let song = pick.song;
    // 没配会员又挑到会员曲：换同名的免费版本，别直接哑掉
    if (noCookie && Number(song.payplay || 0) > 0) {
      const alt = await findOnQQ({
        name: song.name,
        artist: (song.singers || [])[0] || '',
        seconds: song.seconds || 0,
      }, c, true);
      if (alt) {
        log(`《${song.name}》是会员曲，改用免费版本：${alt.name}`);
        song = alt;
      }
    }
    try {
      progressStage(`发语音：${song.name}`);
      const audio = await audioOf(song, c);
      const label = captionOf(song, {}, pick.review);
      const intro = annoyMoodText(c?._annoy, label); // 厌烦计数器：重复点歌的介绍句带情绪
      if (c.atSongIntro !== false) await sendSegments(chatKey, [{ type: 'text', text: intro }]);
      const attempt = await sendVoice(chatKey, audio, c);
      recordSong(chatKey, song.name || label); // 发成功了才记账，失败不记
      rememberPlayed(chatKey, song); // 认歌上下文要多带歌手，账本里只有歌名
      log(`点歌已发：${label}（${attempt.label}，${audio.ext}）`);
      return { song, label, attempt };
    } catch (error) {
      lastError = error;
      if (error?.code === 'NO_VKEY' || error?.code === 'PAYWALL') {
        warn(`《${song.name}》取不到音频（${error.code}），换下一首`);
        continue;
      }
      throw error;
    }
  }
  {
    // 走到这里说明每一首都没取到音频。全是会员曲 → ONLY_PAID，否则保留原始错误码。
    const allPaid = list.slice(0, 5).every((p) => Number(p.song?.payplay || 0) > 0);
    const err = lastError || new Error('候选里都没有可用的音频');
    if (allPaid) {
      err.code = cookieOf(c) ? 'ONLY_PAID' : 'PAYWALL';
      err.message = '只有会员版，取不到音频';
      err.songName = list[0]?.song?.name || '';
    } else if (!err.code) {
      err.code = 'NO_VKEY';
    }
    throw err;
  }
}

// ── 取音频（vkey）─────────────────────────────────────────────────────────

function guid() {
  return String(Math.floor(Math.random() * 1e9) + 1e9).slice(0, 10);
}

async function vkey(mid, mediaMid, filename, c) {
  const uin = uinOf(c); // 续期后 Cookie 里的 uin 才是权威，面板 qqUin 只兜底
  const body = {
    req_0: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: {
        guid: guid(),
        songmid: [mid],
        songtype: [0],
        uin: uin || '0',
        loginflag: 1,
        platform: '20',
        filename: [filename],
      },
    },
    comm: { uin: Number(uin) || 0, format: 'json', ct: 24, cv: 0 },
  };
  const headers = { 'Content-Type': 'application/json', Referer: 'https://y.qq.com/' };
  const cookie = cookieOf(c);
  if (cookie) headers.Cookie = cookie;
  const resp = await httpFetch('https://u.y.qq.com/cgi-bin/musicu.fcg', c, {
    method: 'POST', headers, body: JSON.stringify(body), expectJson: true,
  });
  const json = await resp.json();
  const data = json?.req_0?.data;
  const item = data?.midurlinfo?.[0];
  const purl = String(item?.purl || '');
  const sip = String(data?.sip?.[0] || 'http://aqqmusic.tc.qq.com/');
  if (!purl) return '';
  return sip.replace(/\/$/, '') + '/' + purl.replace(/^\//, '');
}

async function audioOf(song, c, retried = false) {
  const mediaMid = song.mediaMid || song.songmid;
  const wants = String(c.quality) === '128'
    ? [`C400${mediaMid}.m4a`, `M500${mediaMid}.mp3`]
    : [`M500${mediaMid}.mp3`, `C400${mediaMid}.m4a`];
  let lastErr = '';
  for (const filename of wants) {
    try {
      const url = await vkey(song.songmid, mediaMid, filename, c);
      if (!url) continue;
      const ext = /\.mp3$/i.test(filename) ? 'mp3' : 'm4a';
      const buf = await download(url, c);
      if (buf && buf.length > 4096) {
        if (ext === 'mp3') lastMp3OkAt = Date.now(); // 320k 真走通了才记，缓存里 30/30 是 m4a 说明它从没成过
        return { buffer: buf, ext };
      }
    } catch (error) {
      lastErr = String(error?.message ?? error);
      warn(`取音频失败（${filename}）：${lastErr}`);
    }
  }
  const err = new Error(lastErr || 'NO_VKEY');
  err.code = song.payplay > 0 && !cookieOf(c) ? 'PAYWALL' : 'NO_VKEY';
  // 撞墙先试一次被动续期：只有 Cookie 里真有 psrf_qqrefresh_token 才出网，
  // 没令牌/冷却未到/已在刷 → 一个包都不发，直接按原错误码往上抛（零无效请求）。
  if (!retried && REFRESH_CODES.has(err.code)) {
    if (canRefresh(c)) {
      warn(`《${song.name}》取音频撞墙（${err.code}），试一次被动续期；诊断 ${diagOf(c)}`);
      const renewed = await renewCookieOnce(c);
      if (renewed) {
        warn(`续期完成，重试一次《${song.name}》`);
        return audioOf(song, c, true);
      }
    } else {
      log(`取音频诊断（不续期：${whyNoRefresh(c)}）${err.code} ${diagOf(c)}`);
    }
  }
  throw err;
}

async function download(url, c) {
  const resp = await httpFetch(url, c, { Referer: 'https://y.qq.com/', binary: true, maxBytes: MAX_BYTES });
  const type = String(resp.headers.get('content-type') || '');
  const len = Number(resp.headers.get('content-length') || 0);
  if (len > MAX_BYTES) throw new Error(`音频超过 ${Math.round(MAX_BYTES / 1024 / 1024)}MB`);
  // 宿主超出 maxBytes 时会把 body 截断并挂 truncated=true，不检查就会把半截音频当整首发出去
  if (resp.truncated === true) throw new Error('音频被截断（超过宿主抓取上限），不发半截');
  const buf = Buffer.from(await resp.arrayBuffer());
  if (!/audio|octet-stream|mpeg|mp4/i.test(type) && buf.slice(0, 1).toString() === '<') {
    throw new Error('拿到的是网页不是音频（这首可能没版权）');
  }
  return buf;
}

// ── mp3 裁剪（按帧边界，切出来仍是合法 mp3）────────────────────────────────

const BRI_V1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BRI_V2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATE = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function scanMp3(buf) {
  let offset = 0;
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'ID3') {
    const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    offset = 10 + size;
  }
  const frames = [];
  let time = 0;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff || (buf[offset + 1] & 0xe0) !== 0xe0) { offset += 1; continue; }
    const b1 = buf[offset + 1]; const b2 = buf[offset + 2];
    const verBits = (b1 >> 3) & 0x03; const layerBits = (b1 >> 1) & 0x03;
    if (verBits === 1 || layerBits !== 1) { offset += 1; continue; }
    const brIndex = (b2 >> 4) & 0x0f; const srIndex = (b2 >> 2) & 0x03;
    if (brIndex === 0 || brIndex === 15 || srIndex === 3) { offset += 1; continue; }
    const table = verBits === 3 ? BRI_V1L3 : BRI_V2L3;
    const bitrate = table[brIndex] * 1000; const sampleRate = RATE[verBits][srIndex];
    const padding = (b2 >> 1) & 0x01;
    const frameLen = Math.floor(((verBits === 3 ? 144 : 72) * bitrate) / sampleRate) + padding;
    if (frameLen < 24 || offset + frameLen > buf.length) break;
    const samples = verBits === 3 ? 1152 : 576;
    frames.push({ offset, len: frameLen, time });
    time += samples / sampleRate;
    offset += frameLen;
  }
  return { frames, total: time };
}

function trimMp3(buf, startSec, durSec) {
  const info = scanMp3(buf);
  if (!info.frames.length) return null;
  const picked = info.frames.filter((f) => f.time >= startSec && f.time < startSec + durSec);
  if (!picked.length) return null;
  return {
    buffer: Buffer.concat(picked.map((f) => buf.subarray(f.offset, f.offset + f.len))),
    seconds: Math.min(durSec, info.total - startSec),
  };
}

function mp3Duration(buf) {
  try { return scanMp3(buf).total; } catch { return 0; }
}

// ── 发送 ──────────────────────────────────────────────────────────────────

// 缓存目录只是「发送时要有个本地文件路径」的落脚点：文件名带时间戳+随机数，发完不复用。
// 原来只按「留最近 30 个」收口，但单条语音 4–7 MB，30 个就能堆到 100 MB 以上，所以再加一道
// 体积上限：旧的先删，刚写进去那一个（发送还要读）永远留着。
const CACHE_KEEP_FILES = 30;
const CACHE_MAX_BYTES = 40 * 1024 * 1024;

function pruneCache(keepPath = '') {
  const entries = [];
  let total = 0;
  for (const name of fs.readdirSync(cacheDir)) {
    const p = path.join(cacheDir, name);
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) continue;
      entries.push({ p, t: st.mtimeMs, size: st.size, keep: p === keepPath });
      total += st.size;
    } catch { /* 读不到就跳过 */ }
  }
  entries.sort((a, b) => a.t - b.t);   // 旧的在前
  let count = entries.length;
  for (const e of entries) {
    if (total <= CACHE_MAX_BYTES && count <= CACHE_KEEP_FILES) break;
    if (e.keep) continue;
    try { fs.unlinkSync(e.p); total -= e.size; count -= 1; } catch { /* 删不掉就下次再说 */ }
  }
}

function writeCache(bytes, ext) {
  try { fs.mkdirSync(cacheDir, { recursive: true }); } catch { /* 已存在 */ }
  const file = path.join(cacheDir, `music-${Date.now()}-${Math.floor(Math.random() * 1e6)}.${ext}`);
  fs.writeFileSync(file, bytes);
  try { pruneCache(file); } catch { /* 清理失败无所谓 */ }
  return file;
}

async function sendSegments(chatKey, segments) {
  if (typeof ctxRef?.send !== 'function') throw new Error('发送通道未就绪');
  return ctxRef.send(chatKey, segments);
}

async function sendRecord(chatKey, file) {
  const href = pathToFileURL(file).href;
  const size = (() => { try { return fs.statSync(file).size; } catch { return 0; } })();
  // 协议端实测：本地绝对路径最稳（含空格也行）；file:// 次之；base64 只给小文件兜底。
  try {
    await sendSegments(chatKey, [{ type: 'record', file }]);
    return;
  } catch (first) {
    try {
      await sendSegments(chatKey, [{ type: 'record', file: href }]);
      return;
    } catch {
      if (size > 2.5 * 1024 * 1024) throw first;
      const b64 = fs.readFileSync(file).toString('base64');
      await sendSegments(chatKey, [{ type: 'record', file: `base64://${b64}` }]);
    }
  }
}

/** 整首优先，拒收就按 180/120/60/30 秒逐级退；m4a 裁不了就只发整首。 */
async function sendVoice(chatKey, audio, c) {
  const { buffer, ext } = audio;
  const attempts = [];
  const wantSec = Math.max(0, Number(c.maxSeconds) || 0);
  if (ext === 'mp3') {
    const total = mp3Duration(buffer);
    if (wantSec > 0) {
      const start = total > wantSec ? Math.min(total * 0.2, total - wantSec) : 0;
      const cut = trimMp3(buffer, start, wantSec);
      attempts.push(cut ? { label: `${Math.round(cut.seconds)}秒`, buffer: cut.buffer, seconds: cut.seconds } : { label: '整首', buffer, seconds: total });
    } else {
      attempts.push({ label: '整首', buffer, seconds: total });
      for (const sec of [180, 120, 60, 30]) {
        if (!total || total > sec) {
          const cut = trimMp3(buffer, 0, sec);
          if (cut && cut.buffer.length > 4096) attempts.push({ label: `${sec}秒`, buffer: cut.buffer, seconds: cut.seconds });
        }
      }
    }
  } else {
    attempts.push({ label: '整首', buffer, seconds: 0 });
  }

  let last = null;
  for (const attempt of attempts) {
    try {
      const file = writeCache(attempt.buffer, ext === 'mp3' ? 'mp3' : 'm4a');
      await sendRecord(chatKey, file);
      return attempt;
    } catch (error) { last = error; }
  }
  throw last || new Error('语音条发送失败');
}

// ── 主流程 ────────────────────────────────────────────────────────────────

const cooldowns = new Map();
// 工具已经把语音发出去之后，本轮不该再有"已经发啦"这类文字：用一次性标记 +
// before-tool 拦 send_message。新消息进来就清掉，不跨轮、不误伤别人。
const autoDone = new Map();
const AUTO_DONE_TTL = 120000;
function markAutoDone(chatKey) { autoDone.set(String(chatKey), { at: Date.now(), blocked: 0 }); }
function clearAutoDone(chatKey) { autoDone.delete(String(chatKey)); }
function autoDoneFresh(chatKey) {
  const rec = autoDone.get(String(chatKey));
  if (!rec) return null;
  if (Date.now() - rec.at > AUTO_DONE_TTL) { autoDone.delete(String(chatKey)); return null; }
  return rec;
}

let chain = Promise.resolve();
function serialize(fn) {
  const next = chain.then(fn, fn);
  chain = next.then(() => {}, () => {});
  return next;
}

/** 链接转语音：外面这层只管进度条，真正干活的是 handleLinkJob。 */
async function handleLink(chatKey, link, c = cfg()) {
  progressBegin(chatKey, '解析链接');
  try {
    const outcome = await handleLinkJob(chatKey, link, c);
    progressEnd(outcome || '已处理');
    return outcome;
  } catch (error) {
    progressEnd(`转发失败：${String(error?.message ?? error).slice(0, 60)}`);
    throw error;
  }
}

async function handleLinkJob(chatKey, link, c = cfg()) {
  const key = `${chatKey}`;
  const last = cooldowns.get(key) || 0;
  const cd = Math.max(0, Number(c.cooldownSec) || 0) * 1000;
  if (cd && Date.now() - last < cd) return '冷却中，跳过';
  cooldowns.set(key, Date.now());
  // 冷却表别无限长
  if (cooldowns.size > 500) cooldowns.delete(cooldowns.keys().next().value);

  const want = await resolveSong(link, c);
  const noCookie = !cookieOf(c);
  let song = null;
  if (want.songmid) {
    song = (await qqDetail(want.songmid, c)) || { songmid: want.songmid, mediaMid: want.songmid, name: '', singers: [], seconds: 0, payplay: 0, size320: 0 };
    // 直接给了付费曲目的链接、又没配会员：改发同名的免费版本（现场/DJ/翻唱），别直接哑掉
    if (noCookie && Number(song.payplay || 0) > 0) {
      const alt = await findOnQQ({
        name: song.name || want.name,
        artist: (song.singers || [])[0] || want.artist,
        seconds: song.seconds || want.seconds,
      }, c, true);
      if (alt) {
        log(`《${song.name || want.name}》是会员曲，改用免费版本：${alt.name}`);
        song = alt;
      }
    }
  } else {
    song = await findOnQQ(want, c, noCookie);
    if (!song && noCookie) song = await findOnQQ(want, c, false);

    // 网页标题有时会把歌手排在前面（分享卡片「周杰伦 - 晴天」），按标题拆出来的
    // name/artist 可能整个反了。真结果跟标题对不上时，拿 song.singers 反过来解释一遍，
    // 对上了就把 want 纠正过来，免得下面「曲库里没有《x》」误报。
    if (song?.name && want.name && song.singers?.length) {
      const got = [song.name, titleCore(song.name)].filter(Boolean);
      const okAsIs = got.some((g) => nameLike(g, want.name) || nameLike(want.name, g));
      if (!okAsIs) {
        const reversed = { name: want.artist, artist: want.name };
        const okRev = reversed.name && got.some((g) => nameLike(g, reversed.name) || nameLike(reversed.name, g));
        if (okRev) {
          log(`标题顺序反了（「${want.artist} - ${want.name}」），按歌手纠正成《${reversed.name}》`);
          want.name = reversed.name;
          want.artist = reversed.artist;
        }
      }
    }
  }

  if (!song) {
    if (want.name) await sendSegments(chatKey, [{ type: 'text', text: `曲库里没有《${want.name}》${want.artist ? `（${want.artist}）` : ''}。` }]);
    else await sendSegments(chatKey, [{ type: 'text', text: `这条链接我没认出来，原链接：${link}` }]);
    return;
  }

  // 链接里写明了是哪首，就别拿「同歌手的另一首」凑数：曲库里没有就说没有。
  if (want.name && song?.name) {
    const targets = [want.name, titleCore(want.name)].filter(Boolean);
    const got = [song.name, titleCore(song.name)].filter(Boolean);
    const same = targets.some((t) => got.some((g) => nameLike(g, t) || nameLike(t, g)));
    if (!same) {
      log(`链接《${want.name}》曲库里没有，只有同歌手的《${song.name}》`);
      await sendSegments(chatKey, [{ type: 'text', text: `曲库里没有《${want.name}》。` }]);
      return;
    }
  }
  log(`链接解析：${want.name || '(无名)'} → ${song.name || '(无名)'} · ${Number(song.seconds) || 0}s`);

  if (tooShort(song)) {
    log(`链接曲目《${song.name}》只有 ${song.seconds} 秒，是试听片段，不发`);
    return null;
  }
  if (tooLong(song)) {
    const mins = Math.max(1, Math.round(Number(song.seconds || 0) / 60));
    log(`链接曲目《${song.name}》${mins} 分钟，超过 ${Math.round(MAX_SONG_SEC / 60)} 分钟上限，不发`);
    await sendSegments(chatKey, [{ type: 'text', text: `《${song.name}》有 ${mins} 分钟，太长了，语音条发不动。` }]);
    return;
  }

  let audio;
  try {
    audio = await audioOf(song, c);
  } catch (error) {
    const title = want.name || song.name || '这首歌';
    if (error?.code === 'PAYWALL') {
      await sendSegments(chatKey, [{ type: 'text', text: `《${title}》只有会员版能播，也没搜到同名的免费版本（翻唱/现场）。${wallText(c)}` }]);
    } else if (error?.code === 'NO_VKEY') {
      const hint = cookieOf(c)
        ? `${hasRefreshToken(c) ? '会员 Cookie 可能过期了（自动续期没换成新票据）' : '会员 Cookie 可能过期了（这串没续期令牌）'}，或这首在 Q音没版权。`
        : '这首 Q音不给匿名音频（多半是会员歌），插件还没配会员 Cookie。';
      await sendSegments(chatKey, [{ type: 'text', text: `《${title}》没取到音频：${hint}` }]);
    } else {
      await sendSegments(chatKey, [{ type: 'text', text: `《${title}》没取到音频（${String(error?.message ?? error).slice(0, 40)}），原链接：${link}` }]);
    }
    throw error;
  }

  const label = song?.name ? captionOf(song) : `《${want.name || '这首歌'}》${want.artist ? ` ${want.artist}` : ''} · 按你贴的链接放的`;
  if (c.caption !== false) await sendSegments(chatKey, [{ type: 'text', text: label }]);
  const attempt = await sendVoice(chatKey, audio, c);
  log(`已发语音：${label}（${attempt.label}，${audio.ext}）`);
}

function enqueue(chatKey, link) {
  const c = cfg();
  serialize(async () => {
    try { await handleLink(chatKey, link, c); }
    catch (error) { warn(`音乐转语音失败：${error?.message ?? error}`); }
  }).catch(() => {});
}

/** 点歌兜底时排进同一条串行队列，避免和链接、工具调用抢发送。 */
function enqueueSong(chatKey, desc) {
  serialize(async () => {
    try { await playByQuery(chatKey, desc); }
    catch (error) { warn(`点歌失败：${error?.message ?? error}`); }
  }).catch(() => {});
}

// ── 钩子 / 工具 / 指令 ────────────────────────────────────────────────────

function onIncoming(payload = {}) {
  try {
    const c = cfg();
    const { chatKey, entry } = payload;
    if (!chatKey || !entry) return undefined;
    if (entry.self === true || entry.recalled) return undefined;
    clearAutoDone(chatKey); // 新的一条消息 = 新的一轮，收回上一轮的静默标记
    const text = String(entry.text ?? '');
    const sender = entry.senderId ?? entry.userId ?? entry.qq;

    if (c.autoLink !== false) {
      const link = pickLink(text);
      if (link && senderAllowed(c, sender)) {
        log(`接管音乐链接：${link}`);
        enqueue(chatKey, link);
        return { skip: true, reason: '音乐链接已转语音' };
      }
    }

    return undefined;
  } catch (error) {
    warn(`入站判定异常：${error?.message ?? error}`);
    return undefined;
  }
}



// ── 点歌：不再靠触发词判定 ────────────────────────────────────────────────
// 「点歌 / 来这首 / 听这个 / 点这个」这些话术判断交给主模型（它能看见引用和上下文），
// 插件只提供统一入口 playByQuery：认歌 → 取音频 → 先报是哪首 → 发语音条。

const playCooldowns = new Map();

// 一次点歌要走 认歌 → 取链 → 下载 → 转码，慢的时候 40 秒以上；宿主 30 秒就判工具超时，
// 模型收到「超时」会重试，第二遍就把同一首发两回（2026-12-09 01:22 Billie Jean 实测）。
// 两道闸：同群同一首还在途，第二次直接拒；刚发完 90 秒内点同一首，也算重复。
const playInFlight = new Map(); // chatKey -> { key, at }
const recentPlayed = new Map(); // chatKey -> { key, at, label }
const RECENT_PLAY_MS = 90 * 1000;

function sameSongKey(a, b) {
  const x = normSong(a);
  const y = normSong(b);
  if (!x || !y) return false;
  return x.includes(y) || y.includes(x);
}

function cooldownLeft(chatKey) {
  const cd = Math.max(0, Number(cfg().atSongCooldownSec) || 0) * 1000;
  if (!cd) return 0;
  const last = playCooldowns.get(String(chatKey)) || 0;
  return Math.max(0, cd - (Date.now() - last));
}

// ── 点歌厌烦计数器 ────────────────────────────────────────────────────────
// 跨轮次记住「这个群发过哪首歌、发过几次」。重复越多，介绍句语气越烦；
// 到 atSongAnnoyMax 次还点同一首，就傲娇拒发。key = chatKey|归一化歌名。
const songLedger = new Map();
const SONG_LEDGER_TTL = 24 * 3600 * 1000; // 一天一清，跟「一天一次」的人设对齐

function normSong(s) {
  return String(s ?? '').toLowerCase()
    .replace(/[\s\-_·•《》〈〉"'，,。.!！?？:：;；()（）\[\]【】]/g, '')
    .trim();
}

function ledgerKey(chatKey, song) {
  return `${chatKey}|${normSong(song)}`;
}

// 这个群最近放过哪几首：认歌时当上下文喂给模型。用户只丢一个拼错的词时（trillier），
// 靠"刚才在听谁"才猜得到是 Thriller——所以这里要带歌手，光有歌名不够。
const playHistory = new Map(); // chatKey -> [{ name, singers, at }]

function rememberPlayed(chatKey, song) {
  const key = String(chatKey);
  const list = playHistory.get(key) || [];
  const sg = Array.isArray(song?.singers) ? song.singers.join('、')
    : Array.isArray(song?.singer) ? song.singer.join('、')
      : String(song?.singers || song?.singer || '');
  list.unshift({
    name: String(song?.name || '').replace(/[（(][^）)]*[）)]/g, '').trim(),
    singers: sg,
    at: Date.now(),
  });
  playHistory.set(key, list.slice(0, 5));
}

function recentSongsOf(chatKey, n = 3) {
  const list = playHistory.get(String(chatKey)) || [];
  const out = list
    .filter((x) => x.name)
    .slice(0, n)
    .map((x) => `《${x.name}》${x.singers ? ` ${x.singers}` : ''}`);
  if (out.length) return out;
  // 进程刚重启时内存里没有，退回账本（只有歌名，不带歌手）
  const prefix = `${chatKey}|`;
  const rows = [];
  for (const [k, rec] of songLedger) {
    if (!k.startsWith(prefix)) continue;
    rows.push({ name: rec.name || k.slice(prefix.length), at: rec.lastAt || 0 });
  }
  return rows.sort((a, b) => b.at - a.at).slice(0, n).map((x) => `《${x.name}》`);
}

// 用 query 找账本里那首歌：先精确，再按归一化串互相包含匹配（容忍带/不带歌手）。
function findLedgerEntry(chatKey, query) {
  const q = normSong(query);
  if (!q) return null;
  const prefix = `${chatKey}|`;
  const exactKey = ledgerKey(chatKey, q);
  const exact = songLedger.get(exactKey);
  if (exact) { exact.__key = exactKey; return exact; }
  let best = null;
  for (const [k, rec] of songLedger) {
    if (!k.startsWith(prefix)) continue;
    const name = k.slice(prefix.length);
    if (name.length < 2 || q.length < 2) continue;
    if (name.includes(q) || q.includes(name)) {
      if (!best || rec.count > best.count) best = rec;
    }
  }
  if (best) best.__key = best.__key || prefix + best.name; // 兜底：老账没__key时按name重建
  return best;
}

function recordSong(chatKey, songName) {
  const key = ledgerKey(chatKey, songName);
  if (normSong(songName).length < 2) return; // 太短的不记，免得误伤
  // 先找有没有模糊匹配的旧账（如「向天再借五百年」与「向天再借五百年 韩红」算同一首），
  // 有就并到旧 key 上累加，别另起一个 key——否则查账时count永远停在1。
  const existing = findLedgerEntry(chatKey, songName) || findLedgerEntry(chatKey, key.slice(String(chatKey).length + 1));
  const useKey = existing ? existing.__key : key;
  const rec = existing || { count: 0, lastAt: 0, name: String(songName || '').slice(0, 60) };
  rec.count += 1;
  rec.lastAt = Date.now();
  rec.name = String(songName || '').slice(0, 60);
  songLedger.set(useKey, rec);
  if (songLedger.size > 500) {
    for (const [k, v] of songLedger) {
      if (Date.now() - v.lastAt > SONG_LEDGER_TTL) songLedger.delete(k);
    }
    while (songLedger.size > 500) songLedger.delete(songLedger.keys().next().value);
  }
}

// count = 已经发过的次数；max = 阈值（发过这么多次后再点就拒发）
function annoyOf(count, max) {
  if (count >= max) return 'refuse';
  if (count >= 2) return 'annoyed';
  if (count >= 1) return 'mild';
  return 'first';
}

// 介绍句前缀：把「厌烦」写进真正发到群里的文字（模型那句会被 before-tool 拦掉）。
function annoyMoodText(annoy, label) {
  if (!annoy || annoy.mood === 'first') return label;
  const n = annoy.count + 1;
  if (annoy.mood === 'mild') return `这首刚发过哦——今天第 ${n} 次了。\n${label}`;
  if (annoy.mood === 'annoyed') return `又来？今天第 ${n} 遍了，我可都记着呢…\n${label}`;
  return label;
}

// 发送段：认歌 → 取音频 → 报是哪首 → 发语音 → 记账。/点歌 走同步，工具走后台，
// 都落到这里。失败文案也由这里自己发到群里——模型拿不到异常，就不会再多补一句。
async function runPoint(chatKey, desc, c, mood) {
  try {
    const r = await pointByDescription(chatKey, desc, c);
    const label = r?.label || '';
    recentPlayed.set(String(chatKey), { key: normSong(label || desc), at: Date.now(), label });
    if (recentPlayed.size > 500) recentPlayed.delete(recentPlayed.keys().next().value);
    return { ok: true, label, attempt: r?.attempt, mood: mood };
  } catch (error) {
    const title = String(desc).slice(0, 30);
    // 四种情况，四种话，别混着说：
    //   NO_CANDIDATE  → 曲库里压根没有这首歌
    //   ONLY_PAID     → 有这首，但只有会员版，取不到音频
    //   VERSION_MISS  → 这首歌有，但你要的那个版本没有
    //   NO_VKEY       → 兜底：音频接口没给
    if (error?.code === 'NO_CANDIDATE') {
      await sendSegments(chatKey, [{ type: 'text', text: `QQ音乐曲库里没搜到《${title}》，可能是歌名或歌手写得不一样，换个说法？` }]);
    } else if (error?.code === 'ONLY_PAID') {
      const nm = error.songName || title;
      await sendSegments(chatKey, [{ type: 'text', text: `《${nm}》在 Q音 只有会员版，取不到音频。${wallText(c)}` }]);
    } else if (error?.code === 'VERSION_MISS') {
      await sendSegments(chatKey, [{ type: 'text', text: `《${error.base || title}》有，但没找到「${error.want || ''}」这个版本：现有 ${error.tags || '其它版本'}。` }]);
    } else if (error?.code === 'PAYWALL') {
      await sendSegments(chatKey, [{ type: 'text', text: `《${title}》只有会员版能播，也没搜到同名的免费版本。${wallText(c)}` }]);
    } else if (error?.code === 'NO_VKEY') {
      await sendSegments(chatKey, [{ type: 'text', text: `《${title}》取不到音频（Q音 没给直链），换个歌名或歌手试试。` }]);
    } else {
      await sendSegments(chatKey, [{ type: 'text', text: `点歌失败（${String(error?.message ?? error).slice(0, 40)}），换个说法再试。` }]);
    }
    warn(`点歌失败：${error?.message ?? error}`);
    // replied：上面已经替模型把话说给群里了，工具回执就别再让它补一句，否则同一件事说两遍
    return { ok: false, replied: true, error: String(error?.message ?? error) };
  } finally {
    playInFlight.delete(String(chatKey));
  }
}

async function playByQuery(chatKey, desc, opts = {}) {
  const c = cfg();
  if (c.atSong === false) return { disabled: true };
  // 在途闸 / 刚发过闸：宿主超时重试是双发的直接来源，必须在入口就拦掉
  const flying = playInFlight.get(String(chatKey));
  if (flying && sameSongKey(flying.key, desc)) {
    warn(`同一首还在发（${flying.key}），本次不重复执行：${desc}`);
    return { busy: true, label: String(desc || '').slice(0, 40) };
  }
  const recent = recentPlayed.get(String(chatKey));
  if (recent && Date.now() - recent.at < RECENT_PLAY_MS && sameSongKey(recent.key, desc)) {
    warn(`刚发过 ${Math.round((Date.now() - recent.at) / 1000)}s，本次不重复：${desc}`);
    return { justSent: true, label: recent.label || desc };
  }
  const wait = cooldownLeft(chatKey);
  if (wait) {
    warn(`点歌冷却中（${Math.ceil(wait / 1000)}s）：${desc}`);
    return { cooldown: true, seconds: Math.ceil(wait / 1000) };
  }
  // 厌烦计数器：这一首在本群发过几次？到阈值就傲娇拒发。
  const max = Math.max(1, Number(c.atSongAnnoyMax) || 3);
  const prior = findLedgerEntry(chatKey, desc);
  const priorCount = prior ? prior.count : 0;
  const mood = annoyOf(priorCount, max);
  if (mood === 'refuse') {
    log(`厌烦拒发：本群《${desc}》已发 ${priorCount} 次（阈值 ${max}）`);
    return { refused: true, label: prior?.name || String(desc).slice(0, 40), count: priorCount };
  }
  // 把本次情绪带进认歌/发歌层（c 是 cfg() 每次新建的对象，挂这里不会污染别的请求）。
  c._annoy = { mood, count: priorCount };
  playCooldowns.set(String(chatKey), Date.now());
  if (playCooldowns.size > 500) playCooldowns.delete(playCooldowns.keys().next().value);
  playInFlight.set(String(chatKey), { key: normSong(desc) || String(desc), at: Date.now() });
  // 后台模式：宿主只给工具 30 秒，一次点歌要 40 秒往上。立刻把「已开始」回给模型，
  // 真正发送放到后台跑，成功失败都由插件自己往群里说，模型不用等、也不会误判失败再点一遍。
  if (opts.background) {
    void runPoint(chatKey, desc, c, mood).catch((e) => warn(`后台点歌未捕获异常：${e?.message ?? e}`));
    return { started: true, label: String(desc || '').slice(0, 40) };
  }
  return runPoint(chatKey, desc, c, mood);
}

// ── 插件入口 ──────────────────────────────────────────────────────────────

export function setup(ctx) {
  ctxRef = ctx;
  log = (m) => ctx.log?.(`[${PLUGIN_ID}] ${m}`);
  warn = (m) => ctx.warn?.(`[${PLUGIN_ID}] ${m}`);
  try {
    cacheDir = path.join(ctx.storage.dir, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
  } catch {
    cacheDir = path.join(process.cwd(), 'data', 'music-voice-cache');
    try { fs.mkdirSync(cacheDir, { recursive: true }); } catch { /* ignore */ }
  }
  // 启动时先按上限收一遍（旧版只按 30 个计数，可能已经堆到 100 MB 以上）。
  try { pruneCache(); } catch { /* 启动清理失败不影响使用 */ }

  // 点歌这件事的判断标准写在提示词里，交给模型泛化；插件不再用关键词猜意图。
  try {
    ctx.prompt?.add?.({
      id: 'music-voice-intent',
      title: '音乐语音条',
      priority: 55,
      content: [
        '【点歌】',
        '有人想听某首歌、想让你放一首、或指着刚聊到的歌说「来这首」时，调 music-link-voice__music_voice 发语音条。工具名必须写全名，写成短名 music_voice 会被宿主当成「没这个工具」直接拒掉。这是分享欲，不用等「点歌」两个字，也不用等被 @。',
        '- query 填你认定的那首歌的歌名，能带歌手就带上。别把人家原话整句塞进去（「帮我点一首夜曲」这种插件还得再猜一遍）。',
        '- 指代（「来这首」「就这个」「刚说的那首」）你自己从上下文和引用里认出是哪首再填。',
        '- 描述型（「适合下雨天听的」「李荣浩那种」）就填描述，插件按味道找。',
        '- 别用文字答应「明儿给你唱」「回头给你放」——想说就当场调工具；没有就说没版权，不拿别的歌凑合。',
        '- 工具调用被拒时（提示「本轮未提供此工具」「还没加载」之类），先看 tool_search 返回里的完整工具名，照那个原样重调一次；仍失败就直说放不了。任何情况下都不许改成用文字答应「这就放」。',
        '- 别人求推荐（「来首你喜欢的」）是你自己的事，挑你爱听的，别反过来问他要歌名。',
        '- 同一首歌一天发一次就够，别人没提就别主动发。插件会替你记着每首歌今天发过几次：再点同一首，你的语气就一次比一次不耐烦；发够次数会傲娇拒发——这是设定，不是你偷懒，照实说「我放腻了」就行，别偷偷又发一遍。',
      ].join('\n'),
    });
  } catch (error) {
    warn(`点歌提示词挂载失败：${error?.message ?? error}`);
  }
  ctx.hooks.on('before-incoming', onIncoming);

  // 语音已经由工具自动发出后，模型若还想补一句"已经发啦"，这次发送直接否掉；
  // 最多拦两次，避免模型死磕同一次发送卡住整轮。
  ctx.hooks.on('before-tool', (payload = {}) => {
    try {
      if (payload.toolName !== 'send_message') return undefined;
      const rec = autoDoneFresh(payload.chatKey);
      if (!rec) return undefined;
      if (rec.blocked >= 2) return undefined;
      rec.blocked += 1;
      log('拦住本轮多余文字回复（语音已自动发出）');
      return { block: true, reason: '语音条已自动发出，本轮不需要文字回复，直接结束。' };
    } catch {
      return undefined;
    }
  });

  ctx.registerCommand('/点歌', async (input) => {
    const query = String(input.args ?? '').trim();
    if (!query) {
      const c = cfg();
      const ready = !cookieOf(c)
        ? '未配置会员 Cookie（只能点免费歌）'
        : (hasRefreshToken(c) ? '会员 Cookie 已配置（带续期令牌，撞墙会自动续）' : '会员 Cookie 已配置（无续期令牌，过期只能手换）');
      return `用法：/点歌 歌名 [歌手]。当前：${ready}`;
    }
    try {
      const r = await playByQuery(input.chatKey, query);
      if (r?.disabled) return '点歌功能在设置里被关掉了。';
      if (r?.busy) return '这首正在发，等它出来就行，不重复发。';
      if (r?.justSent) return `《${r.label}》刚放完，不重复发了。`;
      if (r?.cooldown) return `刚点过一首，${r.seconds} 秒后再试。`;
      if (r?.refused) return `《${r.label}》今天已经发过 ${r.count} 遍了，这首我放腻了，换一首吧。`;
      if (!r?.ok) return `点歌失败：${r?.error || '未知原因'}`;
      return `已发语音：${r.label}`;
    } catch (error) {
      if (error?.code === 'PAYWALL') return `《${query}》在 Q音需要会员音频。${wallText(cfg())}`;
      return `点歌失败：${String(error?.message ?? error).slice(0, 60)}`;
    }
  });

  if (cfg().atSong !== false) ctx.registerTool({
    id: 'music_voice',
    name: '音乐转语音',
    description: '把一首歌变成 QQ 语音条发到当前会话，插件全自动完成。'
      + '什么时候用：对方想听歌的时候——给了歌名/歌手、用描述说想要的风格或场景（「适合下雨天听的」「李荣浩那种」）、'
      + '或者指代刚才聊到的那首（「来这首」「听这个」「就这个」）。'
      + '指代时你自己从上下文和引用里认出是哪首歌，把歌名（能带歌手就带）填进 query，不要把指代词或对方原话原样丢进来（「帮我点一首夜曲」这种要写成「夜曲」）。'
      + '调用即完成发送，前面会自动报一句是哪首；不要再补文字、不要调 send_message。',
    category: 'media',
    icon: '🎵',
    parameters: {
      type: 'object',
      properties: {
        link: { type: 'string', description: '音乐分享链接（酷狗/QQ音乐/网易云/酷我）' },
        query: { type: 'string', description: '歌名 / 「歌名 歌手」/ 一句听歌描述。指代场景填你认定的那首歌。' },
      },
    },
    async execute(a, b) {
      // 宿主兼容层有两种调用顺序（原生 execute(args, ctx) / 0.4 execute(ctx, args)），
      // 认哪个像上下文就用哪个，别赌顺序。
      const looksCtx = (x) => Boolean(x && typeof x === 'object' && !Array.isArray(x)
        && ('chatKey' in x || 'session' in x || 'send' in x || 'signal' in x || 'cfg' in x));
      const ctxObj = looksCtx(a) ? a : (looksCtx(b) ? b : {});
      const rawArgs = looksCtx(a) ? b : a;
      const input = typeof rawArgs === 'string' ? (() => { try { return JSON.parse(rawArgs); } catch { return {}; } })() : (rawArgs || {});
      // 会话键：优先顶层 chatKey；宿主某些调用路径只给 session，兜一层。
      const chatKey = String(ctxObj.chatKey || ctxObj.session?.chatKey || '').trim();
      if (!chatKey) {
        log(`工具拿不到会话键，ctx=(${Object.keys(ctxObj || {}).join(',')}) args=(${Object.keys(input || {}).join(',')})`);
        return { content: '当前会话拿不到发送通道。', isError: true };
      }
      try {
        if (input?.link) {
          await handleLink(chatKey, String(input.link), cfg());
          markAutoDone(chatKey);
          return { content: '已全自动发送。不要输出任何文字，不要调用 send_message。' };
        }
        const query = String(input?.query || '').trim();
        if (!query) return { content: '缺少 link 或 query。', isError: true };
        const r = await playByQuery(chatKey, query, { background: true });
        // 后台模式：工具立刻返回，不等 40 秒的点歌流程。介绍句和语音条由插件自己发，
        // 失败也会自己说，所以这里必须让模型闭嘴，否则它会再补一句「这就放」。
        if (r?.started) {
          markAutoDone(chatKey);
          return { content: '已经接手，后台在放了，发完插件自己会把介绍和语音条发到群里。不要输出任何文字，不要调用 send_message。' };
        }
        if (r?.busy) return { content: '这首正在发，别重复发，也不用说话。', isError: true };
        if (r?.justSent) return { content: `《${r.label}》刚放完，不要重复发；要提就提一句已经放过了。`, isError: true };
        if (r?.cooldown) return { content: `刚点过一首，还有 ${r.seconds} 秒冷却。跟对方说等一会儿，别重复发。`, isError: true };
        if (r?.refused) {
          // 厌烦计数器：到阈值了，机器人傲娇拒发，用口语把「我记着呢」说给对方听。
          log(`厌烦拒发回执：${r.label}（已发 ${r.count} 次）`);
          return { content: `《${r.label}》今天已经发过 ${r.count} 遍了，不发了，自己听去。跟对方说这首我已经放腻了，换一首吧。`, isError: true };
        }
        if (!r?.ok) {
          if (r?.disabled) return { content: '点歌功能在设置里被关掉了（atSong=false）。', isError: true };
          if (r?.replied) return { content: '插件已经自己把原因发到群里了。不要再输出任何文字，不要再调用 send_message。', isError: true };
          return { content: `没发成：${r?.error || '未知原因'}。跟对方说明一下。`, isError: true };
        }
        markAutoDone(chatKey);
        const moodTail = r?.mood === 'mild' ? '这首刚发过，带点印象地说。' : (r?.mood === 'annoyed' ? '这首今天发好几遍了，语气不耐烦点。' : '');
        return { content: `已全自动发送：${r.label}。${moodTail}不要输出任何文字，不要调用 send_message。` };
      } catch (error) {
        if (error?.code === 'PAYWALL') return { content: `这首歌 Q音要会员音频。${wallText(cfg())}`, isError: true };
        if (error?.code === 'NO_VKEY') return { content: '这首没取到音频（会员 Cookie 可能过期，或 Q音没版权）。', isError: true };
        return { content: `失败：${String(error?.message ?? error).slice(0, 80)}`, isError: true };
      }
    },
  });

  // 刻意不往系统提示词里注入任何说明：链接由入站钩子直接接管，模型看不到也不该看到。
  // 需要点歌时靠 /点歌 指令或工具自身的 description（工具清单，不属于系统提示词）。

  ctx.lifecycle?.onStop?.(() => { ctxRef = null; });
  log('已挂载：音乐链接 → 语音条');
}

export function available() { return true; }

export const internals = { singerLike, flatName, splitSingers, tooShort, tooLong, isShortish, candidatesOf, nameCovers, handleLink, resolveSong, findOnQQ, audioOf, sendVoice, sendRecord, writeCache, pruneCache, parseLink, splitTitle, scoreSong, pickBest, scanMp3, trimMp3, mp3Duration, pickLink, cookieOf, panelCookieOf, cookieFields, uinOf, hasRefreshToken, diagOf, canRefresh, whyNoRefresh, renewedKeys, withRenewedCookie, wallText, cfg, descTokens, scoreByDesc, rankByDescription, searchByDescription, pointByDescription, playByQuery, relatedTo, pickByVersion, versionOf, reviewOf, captionOf, onIncoming, normSong, ledgerKey, findLedgerEntry, recordSong, annoyOf, annoyMoodText, songLedger };
