// 会话名字：台账里原来只显示「群 2000000000」，看不出是哪个群。
// 这里向协议端的 OneBot HTTP 接口要一份 get_group_list / get_friend_list，
// 落到 ledger/chat-names.json 里缓存；台账页和 /台账 指令都用这个缓存拼接标题。
// 只做只读查询、失败就退回数字，不影响记账。

import fs from 'node:fs';
import path from 'node:path';
import { LEDGER_ROOT, CONFIG_FILE, DATA_DIR } from './paths.js';

const NAMES_FILE = path.join(LEDGER_ROOT, 'chat-names.json');
const REFRESH_MS = 60 * 60 * 1000;   // 1 小时刷一遍，群改名能跟上
const RETRY_MS = 5 * 60 * 1000;      // 没连上或失败，5 分钟后再试
const FIRST_RETRY_MS = 60 * 1000;    // 刚启动时协议端还没起来：1 分钟一次，别等 5 分钟
const REQUEST_TIMEOUT_MS = 6000;

let cache = { at: 0, groups: {}, private: {} };
let inflight = null;
let timer = null;
let failCount = 0;   // 连续失败次数：前两次只记 info，避免启动期刷 warn
let logger = () => {};
let warner = () => {};

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** 协议端端点：config.json 的 onebot 段优先（端口每次重启会变，所以现读）。 */
function endpoint() {
  const cfg = readJson(CONFIG_FILE, null) ?? {};
  const norm = (url, token) => (url ? { url: String(url).trim().replace(/\/+$/, ''), token: String(token ?? '').trim() } : null);
  const found = norm(cfg?.onebot?.httpUrl, cfg?.onebot?.httpAccessToken || cfg?.onebot?.accessToken)
    ?? norm(cfg?.snowluma?.httpUrl, cfg?.snowluma?.httpAccessToken || cfg?.snowluma?.accessToken);
  if (found) return found;
  // 兜底：协议端自己的配置文件里有一份实际端口
  try {
    const dir = path.join(DATA_DIR, '..', 'protocols', 'SnowLuma', 'config');
    for (const name of fs.readdirSync(dir).filter((n) => /^onebot_\d+\.json$/.test(n))) {
      const body = readJson(path.join(dir, name), null);
      const srv = (body?.networks?.httpServers ?? []).find((s) => s?.enabled && s?.port);
      if (srv) return { url: `http://127.0.0.1:${srv.port}`, token: String(srv.accessToken ?? '') };
    }
  } catch { /* 没有就算了 */ }
  return null;
}

async function call(action, body = {}) {
  const ep = endpoint();
  if (!ep) throw new Error('onebot.httpUrl 未配置');
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${ep.url}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(ep.token ? { Authorization: `Bearer ${ep.token}` } : {}) },
      body: JSON.stringify(body),
      signal: controller.signal,
    }).catch((error) => {
      // Node 的 fetch 只抛 "fetch failed"，真正的错因在 cause 里（ECONNREFUSED / ECONNRESET…）
      const code = error?.cause?.code || error?.code || '';
      const detail = error?.cause?.message || error?.message || String(error);
      throw new Error(`连不上协议端 ${ep.url}${code ? `（${code}）` : ''}：${detail}`);
    });
    const text = await res.text();
    let payload;
    try { payload = JSON.parse(text); } catch { throw new Error(`协议端返回非 JSON：${text.slice(0, 80)}`); }
    if (payload?.status && payload.status !== 'ok') throw new Error(String(payload?.message || payload?.wording || '协议端返回失败'));
    return payload?.data ?? payload;
  } finally { clearTimeout(abort); }
}

function save() {
  try {
    fs.mkdirSync(LEDGER_ROOT, { recursive: true });
    fs.writeFileSync(NAMES_FILE, JSON.stringify(cache, null, 2), 'utf8');
  } catch (error) { warner('会话名字缓存写入失败：', error?.message ?? error); }
}

function load() {
  const saved = readJson(NAMES_FILE, null);
  if (saved && typeof saved === 'object') {
    cache = {
      at: Number(saved.at) || 0,
      groups: saved.groups && typeof saved.groups === 'object' ? saved.groups : {},
      private: saved.private && typeof saved.private === 'object' ? saved.private : {},
    };
  }
}

function normList(list, idKey, nameKeys) {
  const out = {};
  for (const item of Array.isArray(list) ? list : []) {
    const id = String(item?.[idKey] ?? '').trim();
    if (!id) continue;
    const name = String(nameKeys.map((k) => item?.[k]).find((v) => v && String(v).trim()) ?? '').trim();
    if (name) out[id] = name;
  }
  return out;
}

/** 拉一次群名 + 好友名；并发保护，失败不抛给调用方。 */
export function refresh(force = false) {
  if (inflight) return inflight;
  if (!force && cache.at && Date.now() - cache.at < REFRESH_MS) return Promise.resolve(cache);
  inflight = (async () => {
    try {
      const groups = normList(await call('get_group_list'), 'group_id', ['group_name', 'group_remark']);
      const friends = normList(await call('get_friend_list'), 'user_id', ['remark', 'nickname']);
      cache = { at: Date.now(), groups, private: friends };
      failCount = 0;
      save();
      logger(`会话名字已更新：群 ${Object.keys(groups).length} 个、好友 ${Object.keys(friends).length} 个`);
    } catch (error) {
      failCount += 1;
      const msg = error?.message ?? error;
      if (failCount <= 2) {
        logger(`会话名字暂不可用（第 ${failCount} 次，协议端可能还没起来），稍后重试：${msg}`);
        schedule(FIRST_RETRY_MS);
      } else {
        warner('拉取会话名字失败（先用缓存）：', msg);
        schedule(failCount < 5 ? FIRST_RETRY_MS : RETRY_MS);
      }
    } finally {
      inflight = null;
    }
    return cache;
  })();
  return inflight;
}

function schedule(ms) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; refresh(true); }, ms);
  timer.unref?.();
}

export function init(log = () => {}, warn = () => {}) {
  logger = log;
  warner = warn;
  load();
  // 起来的时候协议端还没连好，给 10 秒；之后一小时一次。
  schedule(10000);
  const hourly = setInterval(() => refresh(true), REFRESH_MS);
  hourly.unref?.();
  return cache;
}

export function stop() {
  if (timer) { clearTimeout(timer); timer = null; }
}

/** 群名 / 好友备注；没有就返回空串，让调用方退回数字。 */
export function groupName(id) { return cache.groups[String(id)] || ''; }
export function friendName(id) { return cache.private[String(id)] || ''; }
export function snapshot() { return { ...cache }; }
export { NAMES_FILE };
