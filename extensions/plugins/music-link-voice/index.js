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

let ctxRef = null;
let log = () => {};
let warn = () => {};
let cacheDir = '';

// ── 配置 ──────────────────────────────────────────────────────────────────

const DEFAULTS = {
  autoLink: true,
  allowSenders: '',
  qqUin: '',
  qqKey: '',
  cookie: '',
  quality: '320',
  maxSeconds: 0,
  caption: false,
  cooldownSec: 5,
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

/** 会员 Cookie：优先整条 cookie 字段，其次 uin + qqmusic_key。 */
function cookieOf(c) {
  const raw = String(c.cookie || '').trim();
  if (raw) return raw.replace(/;$/, '');
  const uin = String(c.qqUin || '').trim();
  const key = String(c.qqKey || '').trim();
  if (!uin || !key) return '';
  const norm = /^o\d+$/.test(uin) ? uin : `o${uin.replace(/^o/, '')}`;
  return `uin=${norm}; qqmusic_key=${key}`;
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
const MUSIC_HOST_RE = /(?:y\.qq\.com|qq\.com\/.*songDetail|music\.163\.com|163cn\.tv|kugou\.com|kuwo\.cn|5sing)/i;

function pickLink(text) {
  const all = String(text || '').match(URL_RE) || [];
  for (const url of all) if (MUSIC_HOST_RE.test(url)) return url;
  return '';
}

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

function splitTitle(raw) {
  const text = String(raw || '')
    .replace(/[_|]+/g, ' - ')
    .replace(/\s*-\s*/g, ' - ')
    .trim();
  const parts = text.split(' - ').map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return { name: '', artist: '' };
  const name = parts[0].replace(TITLE_SUFFIX, '').trim();
  let artist = (parts[1] || '').replace(TITLE_SUFFIX, '').trim();
  if (!artist || /单曲|音乐|试听/.test(artist)) artist = '';
  return { name, artist };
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

async function searchQQ(keyword, c) {
  const url = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?p=1&n=10&w=${encodeURIComponent(keyword)}&format=json&cr=1&g_tk=5381&t=0&flag_qc=0&platform=yqq`;
  const json = await getJson(url, c, { Referer: 'https://y.qq.com/' });
  const list = json?.data?.song?.list;
  if (!Array.isArray(list)) return [];
  return list.map((s) => ({
    songmid: String(s.songmid || ''),
    mediaMid: String(s.strMediaMid || s.media_mid || s.songmid || ''),
    name: String(s.songname || s.songName || '').trim(),
    singers: (s.singer || []).map((x) => String(x?.name || '')).filter(Boolean),
    seconds: Number(s.interval || 0),
    payplay: Number(s?.pay?.payplay ?? 0),
    size320: Number(s.size320 || 0),
  })).filter((s) => s.songmid && s.name);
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
    if (freeOnly) {
      const free = list.filter((s) => Number(s.payplay || 0) === 0);
      // 免费候选放宽到 2 分：歌名沾边就算，允许「（xxx版）」这种后缀
      const pick = pickBest(free, want, 2);
      if (pick) { pick.freeOnly = true; return pick; }
      continue;
    }
    const best = pickBest(list, want);
    if (best) return best;
  }
  return null;
}

// ── 取音频（vkey）─────────────────────────────────────────────────────────

function guid() {
  return String(Math.floor(Math.random() * 1e9) + 1e9).slice(0, 10);
}

async function vkey(mid, mediaMid, filename, c) {
  const uin = String(c.qqUin || '').replace(/^o/, '');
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

async function audioOf(song, c) {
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
      if (buf && buf.length > 4096) return { buffer: buf, ext };
    } catch (error) {
      lastErr = String(error?.message ?? error);
      warn(`取音频失败（${filename}）：${lastErr}`);
    }
  }
  const err = new Error(lastErr || 'NO_VKEY');
  err.code = song.payplay > 0 && !cookieOf(c) ? 'PAYWALL' : 'NO_VKEY';
  throw err;
}

async function download(url, c) {
  const resp = await httpFetch(url, c, { Referer: 'https://y.qq.com/', binary: true });
  const type = String(resp.headers.get('content-type') || '');
  const len = Number(resp.headers.get('content-length') || 0);
  if (len > MAX_BYTES) throw new Error('音频超过 60MB');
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

function writeCache(bytes, ext) {
  try { fs.mkdirSync(cacheDir, { recursive: true }); } catch { /* 已存在 */ }
  const file = path.join(cacheDir, `music-${Date.now()}-${Math.floor(Math.random() * 1e6)}.${ext}`);
  fs.writeFileSync(file, bytes);
  try {
    const files = fs.readdirSync(cacheDir).map((n) => path.join(cacheDir, n))
      .map((p) => ({ p, t: (() => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } })() }))
      .sort((a, b) => a.t - b.t);
    for (const f of files.slice(0, Math.max(0, files.length - 30))) fs.unlinkSync(f.p);
  } catch { /* 清理失败无所谓 */ }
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

async function handleLink(chatKey, link, c = cfg()) {
  const key = `${chatKey}`;
  const last = cooldowns.get(key) || 0;
  const cd = Math.max(0, Number(c.cooldownSec) || 0) * 1000;
  if (cd && Date.now() - last < cd) return;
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
  }

  if (!song) {
    if (want.name) await sendSegments(chatKey, [{ type: 'text', text: `没在 Q音搜到《${want.name}》${want.artist ? `（${want.artist}）` : ''}，换首歌名再试。` }]);
    else await sendSegments(chatKey, [{ type: 'text', text: `这条链接我没认出来，原链接：${link}` }]);
    return;
  }

  let audio;
  try {
    audio = await audioOf(song, c);
  } catch (error) {
    const title = want.name || song.name || '这首歌';
    if (error?.code === 'PAYWALL') {
      await sendSegments(chatKey, [{ type: 'text', text: `《${title}》只有会员版能播，也没搜到同名的免费版本（翻唱/现场）。配会员 Cookie 才能发整首。` }]);
    } else if (error?.code === 'NO_VKEY') {
      const hint = cookieOf(c) ? '会员 Cookie 可能过期了，或这首在 Q音没版权。' : '这首 Q音不给匿名音频（多半是会员歌），插件还没配会员 Cookie。';
      await sendSegments(chatKey, [{ type: 'text', text: `《${title}》没取到音频：${hint}` }]);
    } else {
      await sendSegments(chatKey, [{ type: 'text', text: `《${title}》没取到音频（${String(error?.message ?? error).slice(0, 40)}），原链接：${link}` }]);
    }
    throw error;
  }

  const label = song.name
    ? `《${song.name}》${song.singers.length ? ` - ${song.singers.join('/')}` : ''}`
    : (want.name ? `《${want.name}》${want.artist ? ` - ${want.artist}` : ''}` : '这首歌');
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

// ── 钩子 / 工具 / 指令 ────────────────────────────────────────────────────

function onIncoming(payload = {}) {
  try {
    const c = cfg();
    if (c.autoLink === false) return undefined;
    const { chatKey, entry } = payload;
    if (!chatKey || !entry) return undefined;
    if (entry.self === true || entry.recalled) return undefined;
    clearAutoDone(chatKey); // 新的一条消息 = 新的一轮，收回上一轮的静默标记
    const text = String(entry.text ?? '');
    const link = pickLink(text);
    if (!link) return undefined;
    if (!senderAllowed(c, entry.senderId ?? entry.userId ?? entry.qq)) return undefined;
    log(`接管音乐链接：${link}`);
    enqueue(chatKey, link);
    return { skip: true, reason: '音乐链接已转语音' };
  } catch (error) {
    warn(`入站判定异常：${error?.message ?? error}`);
    return undefined;
  }
}

async function pointSong(chatKey, query, pick = 1) {
  const c = cfg();
  const list = await searchQQ(String(query || '').trim(), c);
  if (!list.length) throw new Error(`没搜到「${query}」`);
  if (pick <= 0) {
    const lines = list.slice(0, 5).map((s, i) => `${i + 1}. ${s.name} - ${s.singers.join('/')}`);
    return { list: lines };
  }
  const song = list[Math.min(Math.max(1, pick), Math.min(list.length, 10)) - 1];
  const audio = await audioOf(song, c);
  const label = `《${song.name}》${song.singers.length ? ` - ${song.singers.join('/')}` : ''}`;
  if (c.caption !== false) await sendSegments(chatKey, [{ type: 'text', text: label }]);
  const attempt = await sendVoice(chatKey, audio, c);
  return { song, label, attempt };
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
      const ready = cookieOf(c) ? '会员 Cookie 已配置' : '未配置会员 Cookie（只能点免费歌）';
      return `用法：/点歌 歌名 [歌手]。当前：${ready}`;
    }
    try {
      const r = await pointSong(input.chatKey, query, 1);
      return `已发语音：${r.label}（${r.attempt.label}）`;
    } catch (error) {
      if (error?.code === 'PAYWALL') return `《${query}》在 Q音需要会员音频，插件还没配会员 Cookie。`;
      return `点歌失败：${String(error?.message ?? error).slice(0, 60)}`;
    }
  });

  ctx.registerTool({
    id: 'music_voice',
    name: '音乐转语音',
    description: '把音乐链接或歌名变成 QQ 语音条，插件自己全自动完成发送。调用即完成，不需要任何后续动作。',
    category: 'media',
    icon: '🎵',
    parameters: {
      type: 'object',
      properties: {
        link: { type: 'string', description: '音乐分享链接（酷狗/QQ音乐/网易云/酷我）' },
        query: { type: 'string', description: '没链接时给歌名，或「歌名 歌手」' },
      },
    },
    async execute(args, context) {
      const input = typeof args === 'string' ? (() => { try { return JSON.parse(args); } catch { return {}; } })() : (args || {});
      const chatKey = context?.chatKey;
      if (!chatKey) return { content: '当前会话拿不到发送通道。', isError: true };
      try {
        if (input?.link) {
          await handleLink(chatKey, String(input.link), cfg());
          markAutoDone(chatKey);
          return { content: '已全自动发送。不要输出任何文字，不要调用 send_message。' };
        }
        const query = String(input?.query || '').trim();
        if (!query) return { content: '缺少 link 或 query。', isError: true };
        const r = await pointSong(chatKey, query, 1);
        markAutoDone(chatKey);
        return { content: `已全自动发送：${r.label}（${r.attempt.label}）。不要输出任何文字，不要调用 send_message。` };
      } catch (error) {
        if (error?.code === 'PAYWALL') return { content: '这首歌 Q音要会员音频，插件还没配会员 Cookie。', isError: true };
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

export const internals = { handleLink, resolveSong, findOnQQ, audioOf, sendVoice, sendRecord, parseLink, splitTitle, scoreSong, pickBest, scanMp3, trimMp3, mp3Duration, pickLink, cookieOf, cfg };
