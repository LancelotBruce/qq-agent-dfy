// 鱼鱼找鸡：被引图片 → 反查来源 → 抽 coser 社媒账号 → 回一句话（有账号时顺带「已找到鸡」图）。
//
// 设计要点（都是踩过才知道的）：
//   · 引擎能力差别极大：SauceNAO / trace.moe 是「无 key、纯 HTTP、直连可达」的；
//     yandex 走 HTTP 直传（2026-12-21 实测 yandex.ru：上传接口 + 结果页直抓，不开浏览器）；
//     只有 bing / baidu 的直连接口是空壳或被拒，必须真浏览器跑 DOM。
//     所以：业务只读 state/fish-find-engines.json 决定用谁，探针没跑过就只开 saucenao。
//   · 浏览器是**单例**：headless Edge 起来一次、复用一个 page、一次只跑一个引擎。
//     每次命令新开浏览器既慢又会漏进程（验收第 7 条就是查这个）。
//   · 出站请求一律走 safeFetch（防 SSRF）或白名单里的固定 POST；候选页面的 og/作者
//     信息同样走 safeFetch。绝不把用户图片发到白名单外的域名。
//   · 这个模块零 token：它不碰 DSH、不建会话、不写 social-v2。桥接那边只做接线。

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { safeFetch, validateFetchUrl } from './safe-fetch.js';
import { loadSearchConfig, deepseekSearch } from './web-search.js';

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 给 inferAccounts 用的搜索函数（复用 DSH 那一套 DeepSeek 搜索，不新增 key）。 */
/** 必应的搜索结果链接会包一层 `bing.com/ck/a?…&u=a1<base64url>`，这里还原成真实地址。 */
export function decodeBingHref(href) {
  const raw = String(href ?? '');
  const m = raw.match(/[?&]u=a1([^&]+)/);
  if (!m) return raw;
  try {
    const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    return /^https?:\/\//i.test(decoded) ? decoded : raw;
  } catch {
    return raw;
  }
}

/** 把必应页面上抓到的 (href,text) 列表洗成 [{url,title}]：解包、去重、去掉必应自家链接。 */
export function parseBingSearchLinks(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const url = decodeBingHref(item?.href ?? item?.url ?? '');
    if (!/^https?:\/\//i.test(url)) continue;
    const host = hostOf(url);
    if (!host || host.endsWith('bing.com') || host.endsWith('microsoft.com')) continue;
    const key = url.split('#')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url: key, title: trimText(String(item?.text ?? ''), 160) });
  }
  return out;
}

/**
 * 兜底搜索：没有可用的 DeepSeek key 时，用已经在用的无头 Edge 直接读必应结果页。
 * 慢（约 4~8 秒一次），但不需要任何 key，而且能真的给出 `x.com/<handle>` 这种链接。
 */
export async function bingWebSearch(query, { timeoutMs = 20000, exe } = {}) {
  const q = encodeURIComponent(trimText(String(query ?? ''), 200));
  if (!q) return [];
  const url = `https://www.bing.com/search?q=${q}&setlang=zh-Hans&mkt=zh-CN`;
  const expression = `(() => {
    const anchors = Array.from(document.querySelectorAll('#b_results a[href]')).slice(0, 80);
    return JSON.stringify(anchors.map((a) => ({ href: a.getAttribute('href'), text: (a.textContent || '').trim().slice(0, 120) })));
  })()`;
  const raw = await browserProbe(url, expression, { timeoutMs, settleMs: 1200, exe });
  let list = [];
  try {
    list = JSON.parse(String(raw ?? '[]'));
  } catch {
    list = [];
  }
  return parseBingSearchLinks(list);
}

/** 谷歌结果页的链接是 `/url?q=<真实地址>&sa=…`，这里还原；自家链接（google.*、gstatic）丢掉。 */
export function parseGoogleSearchLinks(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    let url = String(item?.href ?? item?.url ?? '');
    const wrapped = url.match(/^\/url\?q=([^&]+)/) || url.match(/[?&]url=([^&]+)/);
    if (wrapped) {
      try {
        url = decodeURIComponent(wrapped[1]);
      } catch {
        continue;
      }
    }
    if (!/^https?:\/\//i.test(url)) continue;
    const host = hostOf(url);
    if (!host || /(^|\.)google\./.test(host) || host.endsWith('gstatic.com') || host.endsWith('googleusercontent.com')) continue;
    const key = url.split('#')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url: key, title: trimText(String(item?.text ?? ''), 160) });
  }
  return out;
}

/**
 * 谷歌搜索（需要魔法）。国内网络下必应/360 会刻意不返回 `x.com` 链接，
 * 所以「用作者名反查推特」这条路只能走谷歌 —— 由调用方套 withVpn 使用。
 */
export async function googleWebSearch(query, { timeoutMs = 25000, exe } = {}) {
  const q = encodeURIComponent(trimText(String(query ?? ''), 200));
  if (!q) return [];
  const url = `https://www.google.com/search?q=${q}&hl=zh-CN&num=20`;
  const expression = `(() => {
    const anchors = Array.from(document.querySelectorAll('a[href]')).slice(0, 200);
    return JSON.stringify(anchors.map((a) => ({ href: a.getAttribute('href'), text: (a.textContent || '').trim().slice(0, 120) })));
  })()`;
  const raw = await browserProbe(url, expression, { timeoutMs, settleMs: 1200, exe });
  let list = [];
  try {
    list = JSON.parse(String(raw ?? '[]'));
  } catch {
    list = [];
  }
  return parseGoogleSearchLinks(list);
}

/** 结果里有没有「像账号」的链接（推特/微博/B站/ins/pixiv）。用来判断要不要再上谷歌。 */
export function hasPlatformResult(rows) {
  for (const row of Array.isArray(rows) ? rows : []) {
    if (matchPlatform(row?.url)) return true;
  }
  return false;
}

export function createSearchFn(root = MODULE_ROOT, { withVpn = null, onLog = null } = {}) {
  let config = null;
  let preferBing = false;
  return async (query) => {
    if (!config) config = loadSearchConfig(root);
    const text = String(query);
    if (!preferBing) {
      try {
        const results = await deepseekSearch(text, config);
        if (Array.isArray(results) && results.length) return results;
      } catch (error) {
        const code = String(error?.code ?? '');
        // 没 key / 认证失败：以后都走必应；其它错误（超时、429）这次先退必应，下次再试 DeepSeek
        if (code === 'NO_KEY' || code === 'HTTP_401' || code === 'HTTP_403') preferBing = true;
        else if (!code && !/没有可用的/.test(String(error?.message ?? ''))) throw error;
      }
    }
    let rows = [];
    try {
      rows = await bingWebSearch(text);
    } catch (error) {
      if (onLog) onLog(`[鱼鱼找鸡] 必应搜索失败：${error?.message ?? error}`);
    }
    // 必应在中国区不返回推特链接 —— 一个平台链接都没有时，套上魔法再问谷歌
    if (!hasPlatformResult(rows) && typeof withVpn === 'function') {
      try {
        const viaGoogle = await withVpn(() => googleWebSearch(text));
        if (Array.isArray(viaGoogle) && viaGoogle.length) {
          if (onLog) onLog(`[鱼鱼找鸡] 谷歌搜索给了 ${viaGoogle.length} 条（走魔法）`);
          return viaGoogle;
        }
      } catch (error) {
        if (onLog) onLog(`[鱼鱼找鸡] 谷歌搜索失败：${error?.message ?? error}`);
      }
    }
    return rows;
  };
}

export const ENGINE_IDS = ['saucenao', 'lens', 'yandex', 'bing', 'baidu', 'google', 'iqdb', 'tracemoe'];

// 只允许把图发给这几个域名（写死在代码里，不读配置 —— 这是安全边界，不是可调项）。
// 2026-10-29 加：iqdb.org（动漫图库）、api.trace.moe（动画截图）。
// 2026-11-04 加：pic.sogou.com（搜狗识图，国内直连可用；无外网环境下替代 lens/saucenao 的来源链接通道）。
// ascii2d 试过但被 Cloudflare 拦（headless 永远停在「正在进行安全验证」），不列进来。
const UPLOAD_HOSTS = [
  'saucenao.com', 'yandex.com', 'yandex.ru', 'bing.com', 'baidu.com', 'google.com', 'lens.google.com',
  'iqdb.org', 'trace.moe', 'pic.sogou.com',
  // 搜索类（只在 need-search 的场合用：必应/谷歌/DDG/Brave/Startpage）
  'duckduckgo.com', 'brave.com', 'startpage.com'
];

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
const BROWSER_ENGINES = new Set(['bing', 'baidu', 'google']); // yandex 已改 HTTP 直传，见 yandexHttpSearch

// Lens 撞谷歌风控（/sorry 人机验证页）时会稳定失败：插件每次起的都是匿名无头 profile，
// 谷歌按出口 IP 判「异常流量」，页面永远等不到结果。原设计里这件事本来是靠 vpnEnsure
// 自动换节点解决的，但本机没配 core，所以这里先加一道熔断 —— 失败一次就歇 10 分钟，
// 免得每轮查询都拿三十秒去撞同一堵墙。
let lensBlockedUntil = 0;
const LENS_COOLDOWN_MS = 10 * 60 * 1000;

/** Lens 是否正处在风控冷却里。给回话层用：冷却期只剩兜底引擎时得提前跟群友讲一声。 */
export function lensCoolingDown(now = Date.now()) {
  return now < lensBlockedUntil;
}

// 浏览器只有一台（模块级单例：一个 Edge 进程、一个 page）。
// 插件自己的冷却按「群 + 用户」算，挡不住两个群同时发指令；真并发进来时两轮搜索
// 会抢同一个 page —— A 刚 Page.navigate，B 又把它导走，两边读到的都是对方的 DOM。
// 所以浏览器引擎排一条全局队列严格串行：多花几秒排队，好过整轮结果串味或 CDP 崩溃。
let browserQueue = Promise.resolve();
let browserPending = 0;

function withBrowserLock(task, onLog) {
  browserPending += 1;
  if (browserPending > 1 && typeof onLog === 'function') {
    onLog(`[鱼鱼找鸡] 浏览器被占用，本轮排队（前面还有 ${browserPending - 1} 个）`);
  }
  const run = browserQueue.then(task, task);
  browserQueue = run.then(
    () => { browserPending -= 1; },
    () => { browserPending -= 1; }
  );
  return run;
}

// 3：新增 Google Lens 渠道。缓存 key 里带版本号，升版本等于让旧缓存（只查 SauceNAO 的结果）
// 全部失效 —— 否则同一张图会一直吃老结果，看起来「改了跟没改一样」。
// 4：判据改成「无强证据时报相邻两条候选」、补 threads / tiktok / 小红书账号识别。
//    规则变了，旧缓存里的成品文案是按老规则算的（只报一条），必须一并作废。
// 5：Lens 失败时严格降级（lensOk）、超大图先压再查。这两项都会改变同一张图的产出，
//    且第一次真实链路回归要看到新逻辑真的跑到，不能吃 1.4.4 时代的老文案，故再作废一次。
export const ENGINES_VERSION = 5;

// ── 小工具 ────────────────────────────────────────────────────────────────
// 计时器不 unref：unref 后独自跑脚本时会「事件循环空了」直接退出（exit 13）。
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function hostOf(url) {
  try { return new URL(String(url)).hostname.toLowerCase(); } catch { return ''; }
}

function hostAllowed(url) {
  const host = hostOf(url);
  if (!host) return false;
  return UPLOAD_HOSTS.some((allowed) => host === allowed || host.endsWith('.' + allowed));
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripTags(s) {
  return decodeEntities(String(s ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function absUrl(href, base) {
  try { return new URL(decodeEntities(href), base).toString(); } catch { return ''; }
}

function trimText(s, max) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// ── 单例 headless 浏览器（零依赖，裸驱 CDP） ────────────────────────────────
const BROWSER_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];

let browserState = null; // { proc, userDataDir, port, ws, pageId, nextId, pending }
// 用固定 profile：谷歌这类站点会把「已验证」写进 cookie，临时目录一关就全丢。
// 但不能放在插件目录里：宿主算插件指纹时会遍历目录（限额 1024 文件 / 32MB），
// Edge 的 profile 一跑就是上千个文件，直接把插件装不上；而且运行时写入还会撞 EBUSY。
// 所以挪到系统临时目录下的固定路径，既不进指纹，也仍然长期保留 cookie。
const BROWSER_PROFILE_DIR = path.join(os.tmpdir(), 'qq-agent-fish-find-profile');
// 无头 Edge 的默认 UA 里带 HeadlessChrome，谷歌一眼就判机器人，改成一个正常的 Chrome UA。
const BROWSER_UA_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
let browserStarting = null;

function resolveBrowserExe(exe) {
  if (exe && fs.existsSync(exe)) return exe;
  for (const candidate of BROWSER_CANDIDATES) if (fs.existsSync(candidate)) return candidate;
  return '';
}

async function waitForFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf8').trim();
        if (text) return text;
      }
    } catch {}
    await sleep(120);
  }
  throw new Error('浏览器没起来（等不到 DevToolsActivePort）');
}

async function startBrowser({ timeoutMs = 25000, exe, headed = false, profileDir = '', proxy = '' } = {}) {
  const exePath = resolveBrowserExe(exe);
  if (!exePath) throw new Error('找不到 Edge/Chrome 可执行文件');
  const userDataDir = profileDir || fs.mkdtempSync(path.join(os.tmpdir(), 'fish-find-browser-'));
  try { fs.mkdirSync(userDataDir, { recursive: true }); } catch {}
  // 上一次留下的 DevToolsActivePort 是过期值，留着会连到死端口
  try { fs.rmSync(path.join(userDataDir, 'DevToolsActivePort'), { force: true }); } catch {}
  const args = [
    ...(headed ? [] : ['--headless=new']),
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=Translate,MediaRouter',
    '--lang=zh-CN',
    `--user-agent=${BROWSER_UA_CHROME}`,
    ...(proxy ? [`--proxy-server=${proxy}`] : []),
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank'
  ];
  const proc = spawn(exePath, args, { stdio: 'ignore', windowsHide: true });
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const raw = await waitForFile(portFile, timeoutMs);
  const port = Number(String(raw).split(/\r?\n/)[0]);
  if (!Number.isFinite(port) || port <= 0) throw new Error('DevToolsActivePort 内容异常');

  // 拿一个 page target 的 ws 地址
  const deadline = Date.now() + timeoutMs;
  let target = null;
  while (Date.now() < deadline && !target) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
      const list = await response.json();
      target = (Array.isArray(list) ? list : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? null;
    } catch {}
    if (!target) await sleep(150);
  }
  if (!target) throw new Error('浏览器没有可用的 page target');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;
  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP 连接超时')), timeoutMs);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); });
    ws.addEventListener('error', (event) => { clearTimeout(timer); reject(new Error('CDP 连接失败')); });
  });
  ws.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)); } catch { return; }
    if (!msg?.id) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message || 'CDP 错误'));
    else entry.resolve(msg.result);
  });
  await opened;

  browserState = {
    proc, userDataDir, port, ws, pending, proxy,
    send(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        // 页面正在跳转 / 目标进程卡死时，CDP 可能永远不回 —— 没有这个超时，
        // 一条 evaluate 就能把整个任务挂住十几分钟（真实踩过）。
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }, 25000);
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); }
        });
        try { ws.send(JSON.stringify({ id, method, params })); }
        catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
      });
    }
  };
  return browserState;
}

let browserProxyUrl = ''; // 这次任务要不要让浏览器单独走代理（--proxy-server）
export function setBrowserProxy(url) { browserProxyUrl = String(url ?? ''); }
export function currentBrowserProxy() { return browserProxyUrl; }

// 复用一个已经变哑的浏览器实例，是这只插件最坑的一种故障：进程还活着、ws 也连着，
// 但所有 CDP 请求都不回，于是每个浏览器引擎都要干等满 45 秒硬超时 —— 表面现象就是
// 「鱼鱼找鸡什么都找不到」。所以复用前必须真的问它一句，1.5 秒没回应就当它死了。
async function browserAlive(state, timeoutMs = 1500) {
  if (!state?.ws || state.ws.readyState !== 1) return false;
  try {
    await Promise.race([
      state.send('Browser.getVersion'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('活性检查超时')), timeoutMs))
    ]);
    return true;
  } catch {
    return false;
  }
}

async function ensureBrowser(options = {}) {
  // 代理通道是启动参数（--proxy-server），起来之后改不了：换了通道只能重开浏览器。
  const wantProxy = String(options.proxy ?? browserProxyUrl ?? '');
  if (browserState) {
    if (String(browserState.proxy ?? '') === wantProxy && await browserAlive(browserState)) return browserState;
    await closeBrowser();
  }
  if (!browserStarting) {
    browserStarting = (async () => {
      try {
        return await startBrowser({ ...options, proxy: wantProxy, profileDir: BROWSER_PROFILE_DIR });
      } catch {
        // 固定 profile 被占用/损坏时就退回临时目录：宁可丢 cookie，也不能让整条命令失败
        return await startBrowser({ ...options, proxy: wantProxy, profileDir: fs.mkdtempSync(path.join(os.tmpdir(), 'fish-find-browser-')) });
      }
    })().finally(() => { browserStarting = null; });
  }
  return browserStarting;
}

export async function closeBrowser() {
  const state = browserState;
  browserState = null;
  if (!state) return;
  try { state.ws.close(); } catch {}
  // Edge 会派生一堆子进程，只 kill 主进程会留下占着 profile 的孤儿
  try {
    const { spawnSync } = await import('node:child_process');
    spawnSync('taskkill', ['/PID', String(state.proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {}
  try { state.proc.kill(); } catch {}
}

export function browserRunning() {
  return Boolean(browserState);
}

// 超过这个体积就先压一遍再查。实测同一张 cos 图：8.11MB 交给谷歌 Lens 要 28.5 秒，
// 缩到 212KB 只要 10.4 秒，召回并没有掉（70 条 vs 77 条）。4K 长截图正好落在这个区间。
// 这条是「lens 提速线」，只在 lens 位于本轮引擎列表里时生效；其它引擎按下面各自的上限算。
const MAX_UPLOAD_BYTES = Math.round(4.5 * 1024 * 1024);
const SHRINK_MAX_EDGE = 1600;
const SHRINK_MIN_EDGE = 480;
const SHRINK_QUALITY = 0.85;

// 各引擎对「上传图片字节」的体积上限（字节）。数值取自 search-by-image 8.5.4
// src/utils/data.js 的 maxImageUploadSize：googleLens api 20MB、yandex api 5MB、
// saucenao ui 15MB、iqdb ui 8MB；trace.moe（表里的 whatanime）与百度 ui 为 Infinity，不设闸。
// 只管「真的把字节传上去」的引擎；bing/google 走公网 URL（imgurl / uploadbyurl），不在这张表里。
export const ENGINE_SIZE_LIMITS = {
  lens: 20 * 1024 * 1024,
  yandex: 5 * 1024 * 1024,
  saucenao: 15 * 1024 * 1024,
  iqdb: 8 * 1024 * 1024,
  tracemoe: Infinity,
  baidu: Infinity
};

// 「失败降级压缩循环」的参数：引擎回「图太大 / 413」这类错时，先压到 1.5MB 再试一次；
// 原图本来就小（< 350KB）就不折腾了，直接算失败。
const SIZE_RETRY_TARGET_BYTES = Math.round(1.5 * 1024 * 1024);
const SIZE_RETRY_MIN_BYTES = 350 * 1024;
const SIZE_RETRY_ENGINES = new Set(['yandex', 'saucenao', 'iqdb', 'tracemoe']);

/**
 * 按本轮引擎的体积上限，算这一轮要不要先压图、压到多小。
 * - lens 在列时沿用 4.5MB 提速线（压的是速度不是上限）；
 * - 其余引擎只看各自上限：原图不超过任何需要的上限，就不为压图去开 Edge 白压一遍；
 * - target 是「压到不超过它」；needsShrink=false 时保持原图。
 */
export function planImageBudget(engines, bytesLen) {
  const list = Array.isArray(engines) ? engines : [];
  const lensSpeed = list.includes('lens') ? MAX_UPLOAD_BYTES : Infinity;
  const minLimit = Math.min(...list.map((id) => ENGINE_SIZE_LIMITS[id] ?? Infinity), Infinity);
  const threshold = Math.min(lensSpeed, minLimit);
  const size = Number(bytesLen) || 0;
  const needsShrink = Number.isFinite(threshold) && size > threshold;
  return { needsShrink, target: needsShrink ? threshold : Infinity, threshold, minLimit };
}

// 引擎报的错像不像「嫌图太大」：只认明确的 413 / too large / 超限类说法，宁可不重试也不误判。
const SIZE_ERROR_RE = /(?:HTTP\s*413|payload too large|entity too large|file.{0,12}too (?:large|big)|image.{0,16}too (?:large|big)|too (?:large|big)|exceeds?.{0,24}(?:limit|size|maximum)|size limit|maximum (?:file|image) size|(?:超出|超过|过大|太大).{0,12}(?:大小|体积|上限|限制|MB))/i;
export function isSizeLimitError(message) {
  return SIZE_ERROR_RE.test(String(message ?? ''));
}

/**
 * 图太大时借已经开着的无头 Edge 的 canvas 压一遍（零新增依赖）。
 * 先缩长边到 1600 并转 JPEG 85；压完还超过 targetBytes 就把长边每次减 200 重来，
 * 直到压进目标或退到 480 地板（照 search-by-image 的降级循环）。
 * 不做裁剪 —— 认人靠的是整张图的构图。
 */
async function shrinkImage(bytes, mimeType, { exe, timeoutMs = 30000, onLog, targetBytes = MAX_UPLOAD_BYTES } = {}) {
  if (!bytes || bytes.length <= targetBytes) return { bytes, mimeType, shrunk: false };
  const state = await ensureBrowser({ timeoutMs, exe });
  await state.send('Page.enable');
  await state.send('Page.navigate', { url: 'about:blank' });
  await sleep(200);
  const b64 = Buffer.from(bytes).toString('base64');
  const mime = mimeType || 'image/jpeg';
  const target = Math.max(1, Math.round(Number(targetBytes) || MAX_UPLOAD_BYTES));
  // data: URL 不会被判定成跨域污染画布，toDataURL 能正常取回来
  const expression = `(async () => {
    const img = new Image();
    img.src = 'data:${mime};base64,${b64}';
    await img.decode();
    const side = Math.max(img.width, img.height);
    let edge = Math.min(${SHRINK_MAX_EDGE}, side);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    let out = '';
    let rounds = 0;
    while (true) {
      const scale = side > edge ? edge / side : 1;
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      // 透明 PNG 转 JPEG 会变黑底，先铺白再画
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      out = canvas.toDataURL('image/jpeg', ${SHRINK_QUALITY});
      rounds += 1;
      const approx = Math.floor((out.length - out.indexOf(',') - 1) * 0.75);
      if (approx <= ${target} || edge <= ${SHRINK_MIN_EDGE}) break;
      edge = Math.max(${SHRINK_MIN_EDGE}, edge - 200);
    }
    return JSON.stringify({ dataUrl: out, edge, rounds });
  })()`;
  const result = await state.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  const raw = String(result?.result?.value ?? '');
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { parsed = { dataUrl: raw }; }
  const dataUrl = String(parsed?.dataUrl ?? '');
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error('canvas 没有返回图像');
  const out = new Uint8Array(Buffer.from(dataUrl.slice(comma + 1), 'base64'));
  if (!out.length) throw new Error('canvas 压缩结果为空');
  if (typeof onLog === 'function') {
    const over = out.length > target ? `（仍超目标 ${(target / 1024 / 1024).toFixed(1)}MB）` : '';
    onLog(`[鱼鱼找鸡] 图太大（${(bytes.length / 1024 / 1024).toFixed(1)}MB），压到 ${Math.round(out.length / 1024)}KB 再查${over}（长边 ${parsed?.edge ?? '?'}，重压 ${parsed?.rounds ?? 1} 次）`);
  }
  return { bytes: out, mimeType: 'image/jpeg', shrunk: true, edge: parsed?.edge ?? null, rounds: parsed?.rounds ?? 1 };
}

// 用浏览器打开一个页面并取回 DOM。串行（一个 page，一次一个引擎）。
async function browserHtml(url, { timeoutMs = 25000, exe } = {}) {
  if (!hostAllowed(url)) throw new Error(`域名不在白名单：${hostOf(url)}`);
  const state = await ensureBrowser({ timeoutMs, exe });
  await state.send('Page.enable');
  // 等 loadEventFired 只给 8 秒：Yandex 那种页面会用长连接一直"在加载"，
  // 等满 20 秒纯属白等（实测页面 12 秒就渲染完了，DOM 早就能取）。
  const waitLoad = Math.min(timeoutMs, 8000);
  const loaded = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), waitLoad);
    const onMessage = (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg?.method === 'Page.loadEventFired') { clearTimeout(timer); resolve(true); }
    };
    state.ws.addEventListener('message', onMessage);
    setTimeout(() => state.ws.removeEventListener('message', onMessage), waitLoad + 500);
  });
  const nav = await state.send('Page.navigate', { url });
  if (nav?.errorText) throw new Error(`打开页面失败：${nav.errorText}`);
  await loaded;
  // 站点多半是 JS 渲染，等一小会儿再取 DOM
  await sleep(2500);
  const result = await state.send('Runtime.evaluate', {
    expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
    returnByValue: true
  });
  return String(result?.result?.value ?? '');
}

// ── 临时公网图床（只在配置里打开时才用）────────────────────────────────────
//
// 为什么需要：必应/谷歌/ Яндекс 的以图搜图只吃「公网能访问的图片地址」，
// QQ 的图片是带 rkey 的内网链接，传不上去。所以要做真人照片这一块，
// 只能先把图放一个几分钟后失效的临时地址上。**默认关闭**，由用户在 config.json 里开。
const PUBLIC_HOST_PROVIDERS = {
  // tmpfiles：2026-12-02 实测可用（3 次上传 1-2 秒返回直链）。
  // 它给的是页面地址 https://tmpfiles.org/<id>/<name>.jpg，真正的直链要插 /dl/，
  // 拿页面地址去喂 Yandex 会被当成网页抓，必空。
  tmpfiles: {
    url: 'https://tmpfiles.org/api/v1/upload',
    build(bytes, mimeType, filename) {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: mimeType || 'image/jpeg' }), filename);
      return { form, headers: { Accept: 'application/json' } };
    },
    parse(text) {
      try {
        return String(JSON.parse(text)?.data?.url ?? '').replace('https://tmpfiles.org/', 'https://tmpfiles.org/dl/');
      } catch {
        return '';
      }
    },
    // 上一步拼出来的 https://tmpfiles.org/dl/<id>/<name> 是个 HTML 落地页（实测 content-type 是 text/html），
    // 真正带签名时间戳的图片直链只在页面里（<img id="img_preview" src="…">）。
    // Yandex 拿到 HTML 会当成网页去抓，等于没给图。所以这里必须再取一次页面。
    async resolve(text, headers) {
      let page = '';
      try {
        page = String(JSON.parse(text)?.data?.url ?? '');
      } catch {}
      if (!page) return '';
      try {
        const html = await (await fetch(page, { headers, signal: AbortSignal.timeout(15000) })).text();
        const hit = (html.match(/<img id="img_preview" src="([^"]+)"/) ?? [])[1];
        if (hit) return hit;
      } catch {}
      return page.replace('https://tmpfiles.org/', 'https://tmpfiles.org/dl/');
    }
  },
  // litterbox = catbox 的临时版。2026-12-02 起持续返回 500，留作兜底。
  litterbox: {
    url: 'https://litterbox.catbox.moe/resources/internals/api.php',
    build(bytes, mimeType, filename, ttl) {
      const form = new FormData();
      form.append('reqtype', 'fileupload');
      form.append('time', String(ttl || '1h'));
      form.append('fileToUpload', new Blob([bytes], { type: mimeType || 'image/jpeg' }), filename);
      return { form, headers: { Accept: 'text/plain' } };
    }
  }
};

/** 把图片传到临时图床，返回公网 URL。按 provider 顺序逐个试，全挂了才抛错。 */
export async function uploadPublicImage(bytes, mimeType, { provider = 'tmpfiles', timeoutMs = 30000, filename = 'fish-find.jpg', ttl = '1h' } = {}) {
  const order = [provider, ...Object.keys(PUBLIC_HOST_PROVIDERS).filter((name) => name !== provider)];
  const errors = [];
  for (const name of order) {
    const spec = PUBLIC_HOST_PROVIDERS[name];
    if (!spec) continue;
    try {
      const { form, headers } = spec.build(bytes, mimeType, filename, ttl);
      const response = await fetch(spec.url, {
        method: 'POST',
        body: form,
        headers: { 'User-Agent': BROWSER_UA, ...headers },
        signal: AbortSignal.timeout(timeoutMs)
      });
      const text = (await response.text()).trim();
      if (!response.ok) throw new Error(`图床 ${name} HTTP ${response.status}`);
      const url = (spec.resolve ? await spec.resolve(text, { 'User-Agent': BROWSER_UA }) : '')
        || (spec.parse ? spec.parse(text) : '')
        || ((text.match(/https?:\/\/\S+/) ?? [])[0] ?? '');
      if (!/^https?:\/\//.test(url)) throw new Error(`图床 ${name} 没返回地址：${trimText(text, 80)}`);
      return url;
    } catch (error) {
      errors.push(`${name}:${error?.message ?? error}`);
    }
  }
  throw new Error(errors.join('；') || '没有可用的图床');
}

// ── 各引擎适配器 ──────────────────────────────────────────────────────────

/** 打开一个页面并执行一段 JS 取回结果（探针用：看站点结构、找选择器）。 */
export async function browserProbe(url, expression, { timeoutMs = 30000, settleMs = 2000, exe } = {}) {
  if (!hostAllowed(url)) throw new Error(`域名不在白名单：${hostOf(url)}`);
  const state = await ensureBrowser({ timeoutMs, exe });
  await state.send('Page.enable');
  const loaded = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.min(timeoutMs, 25000));
    const onMessage = (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg?.method === 'Page.loadEventFired') { clearTimeout(timer); resolve(true); }
    };
    state.ws.addEventListener('message', onMessage);
    setTimeout(() => state.ws.removeEventListener('message', onMessage), Math.min(timeoutMs, 25000) + 500);
  });
  const nav = await state.send('Page.navigate', { url });
  if (nav?.errorText) throw new Error(`打开页面失败：${nav.errorText}`);
  await loaded;
  await sleep(settleMs);
  const result = await state.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return result?.result?.value;
}

/**
 * 用真浏览器打开一个页面、把本地图片塞进 <input type=file>，再等结果页落地取 DOM。
 * 有些站（百度识图这类）只认「页面上真选了一个文件」，用 fetch 拼 multipart 会被判据非法
 * （graph.baidu.com 一律回 `{"status":1002,"msg":"Params illegal"}`），所以必须走这条路。
 */
export async function browserFileUploadHtml({ startUrl, filePath, fileSelector = 'input[type=file]', timeoutMs = 30000, settleMs = 4000, prepareExpression = '', submitExpression = '', waitForExpression = '', extractExpression = '', exe } = {}) {
  if (!hostAllowed(startUrl)) throw new Error(`域名不在白名单：${hostOf(startUrl)}`);
  if (!filePath || !fs.existsSync(filePath)) throw new Error('上传用的临时图片不存在');
  const state = await ensureBrowser({ timeoutMs, exe });
  await state.send('Page.enable');
  await state.send('DOM.enable');
  const loaded = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.min(timeoutMs, 25000));
    const onMessage = (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg?.method === 'Page.loadEventFired') { clearTimeout(timer); resolve(true); }
    };
    state.ws.addEventListener('message', onMessage);
    setTimeout(() => state.ws.removeEventListener('message', onMessage), Math.min(timeoutMs, 25000) + 500);
  });
  const nav = await state.send('Page.navigate', { url: startUrl });
  if (nav?.errorText) throw new Error(`打开页面失败：${nav.errorText}`);
  await loaded;
  // 有些站点（谷歌 Lens 的 v3/upload）没有页面上的上传入口，得自己塞一个 form：
  // 用 prepareExpression 在页面里造出 <input type=file>，再走同一条「真选文件」的路。
  if (prepareExpression) {
    try { await state.send('Runtime.evaluate', { expression: prepareExpression, returnByValue: true, awaitPromise: true }); } catch {}
    await sleep(300);
  }
  const nodeIdByObject = async () => {
    try {
      const evaluated = await state.send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(fileSelector)})` });
      const objectId = evaluated?.result?.objectId;
      if (!objectId) return 0;
      const node = await state.send('DOM.requestNode', { objectId });
      return Number(node?.nodeId) || 0;
    } catch { return 0; }
  };

  // 等 input 出现（JS 渲染的站点要等）
  const deadline = Date.now() + Math.min(timeoutMs, 20000);
  let nodeId = 0;
  while (Date.now() < deadline) {
    if (prepareExpression) {
      nodeId = await nodeIdByObject();
      if (nodeId) break;
    }
    const doc = await state.send('DOM.getDocument', { depth: 2, pierce: false });
    const found = await state.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: fileSelector });
    if (found?.nodeId) { nodeId = found.nodeId; break; }
    await sleep(400);
  }
  if (!nodeId) throw new Error(`页面上找不到 ${fileSelector}（站点结构变了或需要交互）`);
  // 记下当前 URL：上传成功后通常会发生跳转，用「URL 变了」当第一条信号。
  const beforeUrl = String((await state.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }))?.result?.value ?? '');
  await state.send('DOM.setFileInputFiles', { files: [filePath], nodeId });
  if (submitExpression) {
    try { await state.send('Runtime.evaluate', { expression: submitExpression, returnByValue: true }); } catch {}
  }
  // 等结果：优先等 waitForExpression 变真；否则等一次 navigation/load 再 settle。
  if (waitForExpression) {
    const waitDeadline = Date.now() + Math.min(timeoutMs, 30000);
    while (Date.now() < waitDeadline) {
      try {
        const probe = await state.send('Runtime.evaluate', { expression: waitForExpression, returnByValue: true });
        if (probe?.result?.value) break;
      } catch { /* 跳转中的一瞬间页面上下文会消失，忽略继续等 */ }
      await sleep(500);
    }
    // 条件满足只代表「壳子在了」，结果卡片是异步渲染的，再给一段固定渲染时间
    await sleep(settleMs);
  } else {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.min(timeoutMs, 25000));
      const onMessage = (event) => {
        let msg;
        try { msg = JSON.parse(String(event.data)); } catch { return; }
        if (msg?.method !== 'Page.loadEventFired') return;
        clearTimeout(timer);
        state.ws.removeEventListener('message', onMessage);
        setTimeout(resolve, settleMs);
      };
      state.ws.addEventListener('message', onMessage);
    });
    // 页面没跳转（纯 JS 上传）也要给渲染时间
    const afterUrl = String((await state.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }))?.result?.value ?? '');
    if (afterUrl === beforeUrl) await sleep(settleMs);
  }
  const result = await state.send('Runtime.evaluate', {
    expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
    returnByValue: true
  });
  const html = String(result?.result?.value ?? '');
  const url = String((await state.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }))?.result?.value ?? '');
  if (extractExpression) {
    const extracted = await state.send('Runtime.evaluate', { expression: extractExpression, returnByValue: true, awaitPromise: true });
    return { html, url, data: extracted?.result?.value };
  }
  return { html, url };
}

/**
 * 不带文件地打开一个页面、等它渲染完、把结果交回来。
 * Lens 的「完全匹配」标签页就是在同一个结果页上换 udm 参数，所以需要这个轻量版本。
 */
export async function browserVisit({ url, waitForExpression = '', settleMs = 2200, extractExpression = '', timeoutMs = 30000, exe } = {}) {
  if (!hostAllowed(url)) throw new Error(`域名不在白名单：${hostOf(url)}`);
  const state = await ensureBrowser({ timeoutMs, exe });
  await state.send('Page.enable');
  const nav = await state.send('Page.navigate', { url });
  if (nav?.errorText) throw new Error(`打开页面失败：${nav.errorText}`);
  const condition = waitForExpression || 'document.readyState === "complete"';
  const deadline = Date.now() + Math.min(timeoutMs, 30000);
  while (Date.now() < deadline) {
    try {
      const probe = await state.send('Runtime.evaluate', { expression: condition, returnByValue: true });
      if (probe?.result?.value) break;
    } catch { /* 跳转中的一瞬间页面上下文会消失，忽略继续等 */ }
    await sleep(400);
  }
  await sleep(settleMs);
  const html = String((await state.send('Runtime.evaluate', {
    expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
    returnByValue: true
  }))?.result?.value ?? '');
  const finalUrl = String((await state.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }))?.result?.value ?? '');
  if (!extractExpression) return { html, url: finalUrl };
  const extracted = await state.send('Runtime.evaluate', { expression: extractExpression, returnByValue: true, awaitPromise: true });
  return { html, url: finalUrl, data: extracted?.result?.value };
}

// ── Google Lens ───────────────────────────────────────────────────────────
// 移植自 koishi-plugin-imgsearch-coser（WhiteBr1ck）的核心思路：找 coser 最准的一条路是
// Google Lens 反查图片，结果里往往直接是原帖（x.com/xxx/status/…）。
// 它没有公开 JSON 接口，只有 lens.google.com/v3/upload 这个「POST 图片 → 302 到结果页」的网页接口。
// fetch 会踩 CORS，所以这里用真浏览器在页面里造一个 form 去 POST：浏览器天然走系统代理（魔法在线时
// 才通），也天然带着谷歌自己的 cookie。
export const LENS_EXTRACT = `(() => {
  const isGoogle = (host) => /(^|\\.)google\\.[a-z.]+$/i.test(host);
  const isAsset = (host) => /(^|\\.)(gstatic|googleusercontent)\\.com$/i.test(host);
  const cleanTitle = (node) => {
    const heading = node.querySelector('h1,h2,h3,[role=heading]');
    const text = String(
      (heading && heading.textContent) ||
      node.getAttribute('aria-label') ||
      node.textContent || ''
    ).replace(/\\s+/g, ' ').trim();
    return text.slice(0, 200);
  };
  const rows = [];
  const cards = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('a[href]')) {
    if (a.closest('header, footer, nav, [role=navigation]')) continue;
    const raw = a.getAttribute('href') || '';
    let u;
    try { u = new URL(raw, location.href); } catch (e) { continue; }
    if (u.protocol !== 'https:') continue;
    const title = cleanTitle(a);
    if (!title) continue;
    // 谷歌视觉搜索的结果卡片全是 /goto?url=<不透明 token>：真实域名只有浏览器自己知道，
    // 交给外面用 CDP 请求拦截去解（页面里 fetch 会吃 CORS）。
    if (isGoogle(u.hostname) && u.pathname === '/goto' && u.searchParams.get('url')) {
      if (cards.length < 24) cards.push({ wrapper: u.href, title });
      continue;
    }
    if (isGoogle(u.hostname) || isAsset(u.hostname)) {
      const wrapped = u.searchParams.get('url') || u.searchParams.get('q') || '';
      if (!/^https?:\\/\\//.test(wrapped) || seen.has(wrapped)) continue;
      seen.add(wrapped);
      rows.push({ url: wrapped, title });
      continue;
    }
    if (seen.has(u.href)) continue;
    seen.add(u.href);
    rows.push({ url: u.href, title });
  }
  const bodyText = document.body ? document.body.innerText.slice(0, 4000) : '';
  return JSON.stringify({
    url: location.href,
    count: rows.length,
    cards: cards,
    results: rows,
    captcha: /unusual traffic|our systems have detected/i.test(bodyText) || /\\/sorry\\//.test(location.href),
    empty: /No matches|No results|找不到相符|没有找到|未找到/i.test(bodyText)
  });
})()`;

/**
 * 把 google 的 `/goto?url=<token>` 卡片解成真实域名。
 * 页面里 fetch 会被 CORS 挡死（跨域 302 → TypeError），所以让浏览器自己跳：
 * 开 Fetch 域拦请求，谷歌自己的请求放行，一旦出现非谷歌域名就记下来并中止加载 —— 不真的把目标页拉下来。
 */
async function resolveLensGoto(state, wrapperUrl, { timeoutMs = 12000 } = {}) {
  const isGoogleHost = (url) => {
    try { return /(^|\.)google\.[a-z.]+$/i.test(new URL(url).hostname); } catch { return true; }
  };
  try { await state.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }); } catch { return ''; }
  const hit = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(''), timeoutMs);
    const onMessage = (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg?.method !== 'Fetch.requestPaused') return;
      const requestId = msg.params?.requestId;
      const url = String(msg.params?.request?.url ?? '');
      if (!requestId) return;
      if (isGoogleHost(url)) {
        state.send('Fetch.continueRequest', { requestId }).catch(() => {});
        return;
      }
      clearTimeout(timer);
      state.ws.removeEventListener('message', onMessage);
      state.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {});
      resolve(url);
    };
    state.ws.addEventListener('message', onMessage);
    setTimeout(() => state.ws.removeEventListener('message', onMessage), timeoutMs + 500);
  });
  try { await state.send('Page.navigate', { url: wrapperUrl }); } catch {}
  const found = await hit;
  try { await state.send('Page.stopLoading'); } catch {}
  try { await state.send('Fetch.disable'); } catch {}
  return found;
}

// 只有这几类卡片值得多花时间解域名：真人 coser 的号基本只在社交平台上。
const LENS_SOCIAL_RE = /^(x|twitter|推特|instagram|ig|ins|微博|weibo|bilibili|哔哩|tiktok|抖音|facebook|fb|threads|xiaohongshu|小红书)/i;
// 已经解出真实域名时用它判断「这条是不是社交站点」，比看标题更可靠
const LENS_SOCIAL_HOST_RE = /^https?:\/\/(?:www\.|m\.)?(?:x|twitter|instagram|weibo|bilibili|tiktok|facebook|threads|xiaohongshu)\.(?:com|net)\//i;

/**
 * Lens 预检（2026-12-10）：启动浏览器前先探一次谷歌主域，3 秒拿不到响应就本轮跳过 Lens，
 * 别让 Edge 去撞墙干等 22.7 秒。
 *   · 探 www.google.com 而不是 lens.google.com：2026-12-10 实测断网时 lens 子域反而 302 可达，
 *     真正 SSL 握不上的是 www.google.com —— 而它正是浏览器 Lens 的 startUrl。
 *   · 只在走系统链路（proxy 为空）时用 Node fetch 探测：此时它与浏览器同走 TUN/系统代理，
 *     实测可达性一致。走显式 --proxy-server 时内置 fetch 无法精确复现该链路，保守返回 true，
 *     交给原流程自己判断，绝不因预检误判把主力引擎关掉。
 *   · 预检失败不写 lensBlockedUntil：网络断不等于风控/验证码，不该拉黑十分钟。
 */
async function lensReachable(proxy, onLog) {
  if (String(proxy ?? '')) {
    // 走显式 --proxy-server 时，内置 fetch 复现不了浏览器那条链路，不能拿它的结果去否掉主力引擎。
    // 但也不能一声不吭地放行：代理节点挂掉时，日志里只会看到 Edge 干等几十秒，查不出原因。
    if (onLog) onLog('[鱼鱼找鸡] lens 预检跳过：配置了显式代理，可达性交给浏览器自己判断');
    return true;
  }
  const t0 = Date.now();
  try {
    const res = await fetch('https://www.google.com/generate_204', {
      redirect: 'manual',
      signal: AbortSignal.timeout(3000)
    });
    // 只要链路通就算过：204/200/3xx 都行，预检只判断「能不能连到谷歌」
    const ok = res.status >= 200 && res.status < 400;
    if (onLog) onLog(`[鱼鱼找鸡] lens 预检${ok ? '通过' : '异常'}：www.google.com ${res.status}，${Date.now() - t0}ms`);
    return ok;
  } catch (err) {
    if (onLog) onLog(`[鱼鱼找鸡] lens 预检失败：${String(err?.name ?? '')}:${String(err?.message ?? err)}，${Date.now() - t0}ms`);
    return false;
  }
}

export async function googleLensSearch(bytes, mimeType, { hl = 'zh-CN', timeoutMs = 45000, exe, tempDir, debug = false, exactPass = true } = {}) {
  if (!bytes || !bytes.length) throw new Error('没有图片');
  const dir = tempDir || os.tmpdir();
  const ext = /png/i.test(String(mimeType ?? '')) ? 'png' : 'jpg';
  const file = path.join(dir, `fish-lens-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.${ext}`);
  fs.writeFileSync(file, bytes);
  const prepare = [
    '(function () {',
    "  if (document.getElementById('fishLensForm')) return 'exists';",
    "  var form = document.createElement('form');",
    "  form.id = 'fishLensForm'; form.method = 'POST'; form.enctype = 'multipart/form-data';",
    "  form.action = 'https://lens.google.com/v3/upload?hl=" + hl + "';",
    "  form.target = '_self'; form.style.display = 'none';",
    "  var picker = document.createElement('input');",
    "  picker.type = 'file'; picker.name = 'encoded_image'; picker.id = 'fishLensFile';",
    '  form.appendChild(picker);',
    "  var marker = document.createElement('input');",
    "  marker.type = 'hidden'; marker.name = 'image_content'; marker.value = '';",
    '  form.appendChild(marker);',
    '  document.body.appendChild(form);',
    "  return 'ok';",
    '})()'
  ].join('\n');
  try {
    const out = await browserFileUploadHtml({
      startUrl: 'https://www.google.com/',
      filePath: file,
      fileSelector: '#fishLensFile',
      prepareExpression: prepare,
      submitExpression: "document.getElementById('fishLensForm').submit()",
      // 跳转到结果页之后还有一段 JS 渲染：只看 URL 会抓到一张空壳，必须等结果卡片真落地
      waitForExpression: 'document.body && document.body.innerText.length > 400 && document.querySelectorAll("a[href]").length > 25',
      extractExpression: LENS_EXTRACT,
      settleMs: 2500,
      timeoutMs: Math.max(timeoutMs, 30000),
      exe
    });
    let page = out?.data;
    if (typeof page === 'string') {
      try { page = JSON.parse(page); } catch { page = {}; }
    }
    page = page && typeof page === 'object' ? page : {};
    if (page.captcha) throw new Error('GOOGLE_CAPTCHA：谷歌要求验证，稍后再试');
    const state = await ensureBrowser({ timeoutMs: Math.max(timeoutMs, 30000), exe });
    // 一页结果分两段解析：先拿结果卡片，再逐条解出 /goto?url= 背后的真实域名。
    // 逐条解 /goto?url= 很贵（每条都要开一次页面），所以条数和单条超时都得能调：
    // 「完全匹配」那一趟只要认出处，解 3 条、每条 6 秒就够，不然一张图能耗掉两分钟。
    const collectFrom = async (parsed, { limit = 6, cardTimeoutMs = 12000 } = {}) => {
      const out2 = { rows: Array.isArray(parsed?.results) ? parsed.results.slice() : [], cards: Array.isArray(parsed?.cards) ? parsed.cards : [] };
      if (!out2.cards.length) return out2.rows;
      // 社交卡片优先解：它们最可能就是原帖/作者；解够 limit 条就停，别把时间花在文章页上
      const social = out2.cards.filter((card) => LENS_SOCIAL_RE.test(String(card.title ?? '')));
      const queue = social.concat(out2.cards.filter((card) => !LENS_SOCIAL_RE.test(String(card.title ?? '')))).slice(0, limit);
      for (const card of queue) {
        const target = await resolveLensGoto(state, String(card.wrapper ?? ''), { timeoutMs: cardTimeoutMs });
        if (!target) continue;
        if (out2.rows.some((row) => String(row?.url ?? '') === target)) continue;
        const cardTitle = String(card.title ?? '').slice(0, 200);
        out2.rows.push({ url: target, title: cardTitle, authorName: socialNameFromTitle(cardTitle) });
      }
      return out2.rows;
    };
    const visualRows = await collectFrom(page);
    const looksSocial = (list) => list.some((row) => LENS_SOCIAL_RE.test(String(row?.title ?? '')) || LENS_SOCIAL_HOST_RE.test(String(row?.url ?? '')));
    // 「完全匹配」= 同一张图在网上的原出处，通常直接就是原帖；外观相似则只是长得像。
    // 外观那页已经捞到社交账号就不再跑第二趟（省 5 秒），否则补一趟。
    let exactRows = [];
    let exactUrlUsed = '';
    let exactReason = '';
    // 「完全匹配」= 同一张图在网上的原出处，通常直接就是原帖；外观相似则只是长得像。
    // 2026-12-02 实测：谷歌改版后 udm=48 这页会返回空（cards=0/results=0），
    // 所以它不再是「同图确认」的可靠来源，只能当补充线索 —— 视觉页已经捞到社交账号就不再跑第二趟（省 5 秒）。
    if (exactPass !== false && !looksSocial(visualRows)) {
      const exactUrl = (() => {
        try {
          const u = new URL(String(out?.url ?? ''));
          if (!/^https:\/\/www\.google\.[a-z.]+\/search/i.test(u.href)) return '';
          u.searchParams.set('udm', '48');
          return u.href;
        } catch { return ''; }
      })();
      if (exactUrl) {
        exactUrlUsed = exactUrl;
        try {
          const visit = await browserVisit({
            url: exactUrl,
            waitForExpression: 'document.body && document.querySelectorAll("a[href]").length > 20',
            extractExpression: LENS_EXTRACT,
            settleMs: 2200,
            timeoutMs: Math.min(Math.max(timeoutMs, 8000), 12000),
            exe
          });
          let exactPage = visit?.data;
          if (typeof exactPage === 'string') {
            try { exactPage = JSON.parse(exactPage); } catch { exactPage = {}; }
          }
          if (exactPage && !exactPage.captcha) {
            exactRows = (await collectFrom(exactPage, { limit: 3, cardTimeoutMs: 6000 })).map((row) => ({ ...row, exact: true }));
            if (!exactRows.length) exactReason = `页面无卡片（cards=${Array.isArray(exactPage.cards) ? exactPage.cards.length : 0}，results=${Array.isArray(exactPage.results) ? exactPage.results.length : 0}）`;
          } else if (exactPage && exactPage.captcha) {
            exactReason = '完全匹配页撞验证';
          }
        } catch (error) { exactReason = String(error?.message ?? error); }
      }
    }
    const rows = exactRows.concat(visualRows);
    const mapped = rows
      .filter((row) => row && typeof row.url === 'string')
      .map((row) => ({
        url: row.url,
        title: String(row.title ?? '').slice(0, 200),
        similarity: null,
        sourceUrl: row.url,
        // 「完全匹配」页捞出来的行：谷歌已经认定「你发的就是这一页上的那张图」，
        // 是同一张图的硬证据，和「视觉相似」不是一回事。
        exact: row.exact === true
      }));
    return debug ? { rows: mapped, page, exactCount: exactRows.length, exactUrl: exactUrlUsed, exactReason, finalUrl: out?.url ?? '' } : mapped;
  } catch (error) {
    const message = String(error?.message ?? '');
    if (/ERR_CONNECTION|ERR_NAME_NOT_RESOLVED|ERR_TUNNEL|ERR_PROXY|ERR_TIMED_OUT/i.test(message)) {
      throw new Error('GOOGLE_UNREACHABLE：谷歌连不上（猫猫云没开或系统代理没开）');
    }
    throw error;
  } finally {
    try { fs.rmSync(file, { force: true }); } catch {}
  }
}

// SauceNAO：multipart POST，无 key 也能出结果；连续调用会被 403 限流。
async function saucenaoSearch(bytes, mimeType, { timeoutMs, onLog } = {}) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mimeType || 'image/png' }), 'image.' + (mimeType === 'image/jpeg' ? 'jpg' : 'png'));
  form.append('db', '999');
  form.append('output_type', '0');
  const url = 'https://saucenao.com/search.php';
  await validateFetchUrl(url);
  const response = await fetch(url, {
    method: 'POST',
    body: form,
    redirect: 'follow',
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (response.status === 403) {
    const error = new Error('SauceNAO 限流（403），至少等 60 秒再试');
    error.code = 'RATE_LIMITED';
    throw error;
  }
  if (!response.ok) throw new Error(`SauceNAO HTTP ${response.status}`);
  const html = await response.text();
  return parseSaucenao(html);
}

export function parseSaucenao(html) {
  const text = String(html ?? '');
  const blocks = text.split(/<div class="result\b/).slice(1);
  if (!blocks.length) {
    // 有些版本用 <div id="res<index>" class="result">，退一步按 similarity 直接抓
    const fallback = [];
    const re = /resultsimilarityinfo[^>]*>\s*([\d.]+)%/g;
    let m;
    while ((m = re.exec(text))) fallback.push({ similarity: Number(m[1]) / 100 });
    return fallback;
  }
  const candidates = [];
  for (const block of blocks) {
    const simMatch = block.match(/resultsimilarityinfo[^>]*>\s*([\d.]+)%/)
      || block.match(/similarity-info[^>]*>[\s\S]{0,120}?([\d.]+)%/)
      || block.match(/([\d.]+)%/);
    const similarity = simMatch ? Number(simMatch[1]) / 100 : null;

    const titleMatch = block.match(/class="resulttitle"[\s\S]{0,400}?<strong[^>]*>([\s\S]*?)<\/strong>/i)
      || block.match(/class="resulttitle"[\s\S]{0,200}?>\s*([^<]{2,200})</i);
    const title = titleMatch ? stripTags(titleMatch[1]) : '';

    // 结果里所有外链：第一个一般就是图源
    const links = [];
    const hrefRe = /href="([^"]+)"/g;
    let hm;
    while ((hm = hrefRe.exec(block))) {
      const href = absUrl(hm[1], 'https://saucenao.com/');
      if (!href) continue;
      const host = hostOf(href);
      if (!host || host.endsWith('saucenao.com')) continue;
      if (!links.includes(href)) links.push(href);
    }

    // 作者行：SauceNAO 实际写的是 `Member: <a href=...>作者名</a>`（pixiv 老格式 member.php?id=），
    // 也有 `Author:` 的写法 —— 两种都认，抓错了顶多是空，不会误认。
    const authorMatch = block.match(/(?:Member|Author)[\s\S]{0,240}?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
      || block.match(/author[^>]*>[\s\S]{0,200}?href="([^"]+)"/i);
    const authorUrl = authorMatch ? absUrl(authorMatch[1], 'https://saucenao.com/') : '';
    // 作者名（如 `豊栄@ﾄﾞﾔｧ…`）：拿它去搜推特比拿作品标题搜准得多。
    const authorName = authorMatch && authorMatch[2] ? trimText(stripTags(authorMatch[2]), 40) : '';

    const snippet = trimText(stripTags(block), 200);
    if (!links.length && !title) continue;
    candidates.push({
      engine: 'saucenao',
      similarity,
      title,
      sourceUrl: links[0] ?? '',
      authorUrl,
      authorName,
      host: hostOf(links[0] ?? authorUrl),
      snippet,
      links
    });
  }
  return candidates;
}

// ── IQDB：multipart POST，动漫图库（danbooru / konachan / yande.re）─────────
export function parseIqdb(html) {
  const text = String(html ?? '');
  if (/Place in queue|under high load/i.test(text)) {
    const error = new Error('IQDB 在排队（站点高负载），过一会儿再试');
    error.code = 'QUEUED';
    throw error;
  }
  if (/No relevant matches/i.test(text)) return [];
  const links = [];
  const re = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(text))) {
    const url = absUrl(String(m[1]).replace(/^\/\//, 'https://'), 'https://iqdb.org/');
    if (!url) continue;
    const host = hostOf(url);
    if (!host || host.endsWith('iqdb.org')) continue;
    if (/\.(?:css|js|ico|png|jpe?g|gif|svg)(?:\?|$)/i.test(url)) continue;
    if (links.some((item) => item.url === url)) continue;
    links.push({ url, host, title: trimText(stripTags(m[2]), 100) });
  }
  const sim = text.match(/(\d{1,3})%\s*similarity/i);
  const similarity = sim ? Number(sim[1]) / 100 : null;
  return links.slice(0, 12).map((item) => ({
    engine: 'iqdb',
    similarity,
    title: item.title,
    sourceUrl: item.url,
    authorUrl: '',
    host: item.host,
    snippet: '',
    links: [item.url]
  }));
}

async function iqdbSearch(bytes, mimeType, { timeoutMs, onLog } = {}) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mimeType || 'image/png' }), 'image.' + (mimeType === 'image/jpeg' ? 'jpg' : 'png'));
  for (const n of [1, 2, 3, 4, 5, 6]) form.append('service[]', String(n));
  const url = 'https://iqdb.org/';
  await validateFetchUrl(url);
  const response = await fetch(url, {
    method: 'POST',
    body: form,
    redirect: 'follow',
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(Math.max(timeoutMs, 35000))
  });
  if (!response.ok) throw new Error(`IQDB HTTP ${response.status}`);
  return parseIqdb(await response.text());
}

// ── trace.moe：动画截图反查（给的是番剧/集数，不是社媒账号）────────────────
export function parseTracemoe(payload) {
  const list = Array.isArray(payload?.result) ? payload.result : [];
  const out = [];
  const seen = new Set();
  for (const item of list.slice(0, 10)) {
    // 0.87 以下基本是「随便一个番的某帧」，真命中一般 0.9 以上 —— 低于门槛的宁可不要，
    // 否则每次都会往结果里塞十条无关番剧。
    const similarity = Number.isFinite(item?.similarity) ? item.similarity : 0;
    if (similarity < 0.87) continue;
    const anilistId = item?.anilist?.id ?? item?.anilist?.anime_id ?? null;
    const title = item?.anilist?.title?.native || item?.anilist?.title?.romaji || item?.anilist?.title?.english || item?.filename || '';
    const sourceUrl = anilistId ? `https://anilist.co/anime/${anilistId}` : '';
    if (!sourceUrl || seen.has(sourceUrl)) continue;
    seen.add(sourceUrl);
    const episode = Number.isFinite(item?.episode) ? ` 第${item.episode}集` : '';
    out.push({
      engine: 'tracemoe',
      similarity,
      title: trimText(`${title}${episode}`, 120),
      sourceUrl,
      authorUrl: '',
      host: 'anilist.co',
      snippet: trimText(String(item?.filename ?? ''), 120),
      links: [sourceUrl]
    });
    if (out.length >= 3) break;
  }
  return out;
}

async function tracemoeSearch(bytes, mimeType, { timeoutMs } = {}) {
  const form = new FormData();
  form.append('image', new Blob([bytes], { type: mimeType || 'image/png' }), 'image.' + (mimeType === 'image/jpeg' ? 'jpg' : 'png'));
  const url = 'https://api.trace.moe/search?anilistInfo';
  await validateFetchUrl(url);
  const response = await fetch(url, {
    method: 'POST',
    body: form,
    headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw new Error(`trace.moe HTTP ${response.status}`);
  return parseTracemoe(await response.json());
}

// ── 百度识图（真浏览器上传）：中文互联网那半边的兜底 ──
//
// 它给的东西和另外几家不一样：不是「这人是谁」，而是
//   1) 「图中可能是 xxx」——它把图认成了什么（服装、商品、植物…）
//   2) 「相关商品」——淘宝/京东同款
//   3) 「图片来源」——堆糖、B站、百家号这类搬运页
// 所以这里产三种候选：kind=label（认成啥）、kind=source（哪来的）、以及能认出的账号主页。
const BAIDU_SOURCE_LABEL = {
  'duitang.com': '堆糖',
  'bilibili.com': 'B站',
  'weibo.com': '微博',
  'xiaohongshu.com': '小红书',
  'douyin.com': '抖音',
  'zhihu.com': '知乎',
  'douban.com': '豆瓣',
  'sohu.com': '搜狐',
  '163.com': '网易',
  'toutiao.com': '头条',
  'taobao.com': '淘宝',
  'tmall.com': '天猫',
  'jd.com': '京东'
};

export function parseBaiduGraph(html, pageUrl = '') {
  const text = String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const plain = stripTags(text).replace(/\s+/g, ' ');
  const out = [];
  // 「图中可能是 jk过膝压力丝袜」——百度这次的结论，比一堆相似图有用
  const labelHit = plain.match(/图中可能是[：:]?\s*([^\s，。；、]{2,30})/);
  if (labelHit) {
    out.push({
      engine: 'baidu',
      kind: 'label',
      title: labelHit[1],
      similarity: null,
      weak: true,
      authorUrl: '',
      sourceUrl: '',
      host: '',
      links: []
    });
  }
  const links = collectExternalLinks(text, {
    base: pageUrl || 'https://graph.baidu.com/',
    excludeHosts: ['baidu.com', 'bdstatic.com', 'baidupcs.com', 'bdimg.com', 'bdurl.net', 'gstatic.com'],
    cap: 60
  });
  const seen = new Set();
  const sources = [];
  for (const item of links) {
    const hit = matchPlatform(item.url);
    if (hit) {
      // 能认出账号主页的照旧当账号候选，让它进正常的抽取流程
      const url = hit.url || item.url;
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({
        engine: 'baidu',
        similarity: null,
        weak: true,
        title: item.title,
        sourceUrl: url,
        authorUrl: '',
        host: hostOf(url),
        snippet: '',
        links: [url]
      });
      continue;
    }
    if (sources.length >= 3) continue;
    const host = hostOf(item.url);
    if (!host || seen.has(item.url)) continue;
    seen.add(item.url);
    sources.push({
      engine: 'baidu',
      kind: 'source',
      title: item.title,
      similarity: null,
      weak: true,
      authorUrl: '',
      sourceUrl: item.url,
      host,
      hostLabel: BAIDU_SOURCE_LABEL[host.replace(/^www\./, '')] || host,
      links: [item.url]
    });
  }
  out.push(...sources);
  return out;
}

// 三家浏览器引擎的 DOM 都是「一堆外链卡片」，结构天天变，所以统一退到最稳的做法：
// 抓所有外链、去重、排除引擎自家域名，锚文本能取到就取（取不到不影响账号抽取）。
function collectExternalLinks(html, { base, excludeHosts = [], cap = 24 } = {}) {
  const text = String(html ?? '');
  const out = [];
  const seen = new Set();
  const anchorRe = /<a\b[^>]*?href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const push = (href, label) => {
    const url = absUrl(href, base);
    const host = hostOf(url);
    if (!url || !host) return;
    if (excludeHosts.some((bad) => host === bad || host.endsWith('.' + bad))) return;
    if (seen.has(url)) return;
    seen.add(url);
    out.push({
      url,
      host,
      title: label ? trimText(stripTags(label), 120) : ''
    });
  };
  let m;
  while ((m = anchorRe.exec(text))) {
    push(m[1], m[2]);
    if (out.length >= cap * 3) break;
  }
  // 兜底：还有没被锚点包住的链接（JS 里拼的、property 里的）
  if (out.length < cap) {
    const hrefRe = /href="(https?:\/\/[^"]+)"/gi;
    while ((m = hrefRe.exec(text))) {
      push(m[1], '');
      if (out.length >= cap * 3) break;
    }
  }
  return out.slice(0, cap);
}

function linksToCandidates(engine, html, options) {
  return collectExternalLinks(html, options).map((item) => ({
    engine,
    similarity: null,
    title: item.title,
    sourceUrl: item.url,
    authorUrl: '',
    host: item.host,
    snippet: '',
    links: [item.url]
  }));
}

export function parseBingDom(html) {
  return linksToCandidates('bing', html, {
    base: 'https://www.bing.com/',
    excludeHosts: ['bing.com', 'microsoft.com', 'msn.com', 'microsofttranslator.com', 'live.com'],
    cap: 24
  });
}

export function parseYandexDom(html) {
  return linksToCandidates('yandex', html, {
    base: 'https://yandex.com/',
    excludeHosts: ['yandex.com', 'yandex.ru', 'yastatic.net', 'yandex.net'],
    cap: 24
  });
}

export function parseBaiduDom(html) {
  return linksToCandidates('baidu', html, {
    base: 'https://graph.baidu.com/',
    excludeHosts: ['baidu.com', 'bdstatic.com', 'baidupcs.com'],
    cap: 24
  });
}

// ── Yandex HTTP 直传（优化清单 N20，思路来自 search-by-image 8.5.4 的 yandex.js）──
// 老路：图床传公网 → 无头 Edge 开 `?url=` 结果页读 DOM（9–13 秒，还要付图床和浏览器冷启动）。
// 新路：POST /images/touch/search?rpt=imageview&format=json 直传图片字节 → 拿 cbirId →
//       GET /images/search?cbir_id=… 结果页 HTML → 同一套 parseYandexDom 抽外链。
// 2026-12-21 实测：yandex.com 在本机只剩「service is under construction」维护页（浏览器那条路
// 因此跑了 11.3 秒、交回 0 条）；yandex.ru 正常：上传 3.4s + 结果页 1.6s ≈ 5s、10 条候选。
// 整条链路不需要公网图床，也不需要开浏览器。结果页要整页读（外链在 300KB 之后），不能走 safeFetch 的 50k 截断。
const YANDEX_HTTP_HOSTS = ['yandex.ru', 'yandex.com'];

export async function yandexHttpSearch(bytes, mimeType, { timeoutMs = 25000, onLog } = {}) {
  const errors = [];
  // 总预算对齐 record 的 30 秒硬超时：两个域名共用一份 deadline，别让第一个域名超时后第二个还在跑
  const deadline = Date.now() + Math.max(8000, Math.min(Number(timeoutMs) || 25000, 26000));
  const remain = () => deadline - Date.now();
  for (const host of YANDEX_HTTP_HOSTS) {
    if (remain() < 2500) break;
    const started = Date.now();
    try {
      const uploadUrl = `https://${host}/images/touch/search?rpt=imageview&format=json&request=` +
        encodeURIComponent(JSON.stringify({ blocks: [{ block: 'cbir-uploader__get-cbir-id' }] }));
      if (!hostAllowed(uploadUrl)) throw new Error('域名不在白名单');
      const form = new FormData();
      form.append('upfile', new Blob([bytes], { type: mimeType || 'image/jpeg' }), mimeType === 'image/png' ? 'blob.png' : 'blob.jpg');
      const res = await fetch(uploadUrl, {
        method: 'POST',
        body: form,
        headers: {
          'User-Agent': BROWSER_UA,
          'X-Requested-With': 'XMLHttpRequest',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'Accept-Language': 'en-US,en;q=0.9'
        },
        signal: AbortSignal.timeout(Math.min(15000, remain()))
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON 在下面按失败处理 */ }
      const params = json?.blocks?.[0]?.params;
      if (!res.ok || !params?.cbirId) {
        const hint = /under construction/i.test(text) ? '（该域名当前只回维护页）' : '';
        throw new Error(`${host} 没给 cbirId：HTTP ${res.status}${hint}`);
      }
      const pageUrl = `https://${host}/images/search?cbir_id=${encodeURIComponent(params.cbirId)}&rpt=imageview&tabInt=1&url=${encodeURIComponent(params.originalImageUrl || '')}`;
      const page = await fetch(pageUrl, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
        signal: AbortSignal.timeout(Math.min(12000, Math.max(2000, remain())))
      });
      const html = await page.text();
      if (!page.ok || !html) throw new Error(`${host} 结果页 HTTP ${page.status}`);
      const found = parseYandexDom(html);
      if (!found.length) throw new Error(`${host} 结果页里没有外链`);
      if (typeof onLog === 'function') onLog(`[鱼鱼找鸡] yandex 直连接口 ${host} 用时 ${Date.now() - started}ms`);
      return found;
    } catch (error) {
      errors.push(`${host}：${String(error?.message ?? error).slice(0, 80)}`);
    }
  }
  throw new Error(`HTTP 直传失败（${errors.join('；') || '预算不足'}）`);
}

// 浏览器引擎：把图片先传到一个「能收图」的临时宿主是不行的（要公网），
// 所以 Bing/百度/谷歌都只能靠「已上传到公网」的图片 URL —— 这里明确拒绝，
// 由调用方决定是否降级（当前实现：跳过并在 failures 里说明）。
async function browserEngineSearch(engine, bytes, mimeType, { timeoutMs, onLog, publicUrl }) {
  if (!publicUrl) {
    throw new Error(`${engine} 需要公网图片 URL（QQ 图片是内网 rkey，传不上去）`);
  }
  if (engine === 'bing') {
    const html = await browserHtml(`https://www.bing.com/images/search?q=${encodeURIComponent(`imgurl:${publicUrl}`)}&view=detailv2&iss=sbi`, { timeoutMs });
    return parseBingDom(html);
  }
  if (engine === 'baidu') {
    const html = await browserHtml(`https://graph.baidu.com/details?isfromtusoupc=1&tn=pc&carousel=0&image=${encodeURIComponent(publicUrl)}`, { timeoutMs });
    return parseBaiduDom(html);
  }
  if (engine === 'google') {
    const html = await browserHtml(`https://lens.google.com/uploadbyurl?url=${encodeURIComponent(publicUrl)}`, { timeoutMs });
    return parseBingDom(html); // Google Lens 的 DOM 结构本版不另写，能出外链就够
  }
  throw new Error(`未知引擎：${engine}`);
}

/**
 * 反查一张图。引擎选择由调用方从 state/fish-find-engines.json 读出后传进来。
 * 单个引擎失败不影响其它引擎；全失败返回 failures 说明原因。
 */
export async function reverseSearch(bytes, mimeType, { engines, timeoutMs = 25000, onLog, publicUrl, publicUrlProvider, browserExe, tempDir, proxy = '' } = {}) {
  // 浏览器是单例、代理是启动参数：本次要走的通道先摆好（空串 = 直连）
  setBrowserProxy(proxy);
  const list = (Array.isArray(engines) && engines.length ? engines : ['saucenao'])
    .filter((id) => ENGINE_IDS.includes(id));
  // 超大图先压一遍（N21：按本轮引擎的体积上限表算，不再一律 4.5MB）：
  // - lens 在列时照旧走 4.5MB 提速线（4000px 上下的长截图交给 Lens 要多花十几秒）；
  // - 只跑 yandex / saucenao 等 HTTP 引擎时，原图没过它自己的上限，就不为压图去开 Edge。
  // 浏览器反正这一轮也要开（lens 就在同一个浏览器里跑），所以压缩几乎不额外付冷启动。
  const budget = planImageBudget(list, bytes ? bytes.length : 0);
  if (budget.needsShrink) {
    try {
      const shrunk = await withBrowserLock(
        () => shrinkImage(bytes, mimeType, { exe: browserExe, timeoutMs, onLog, targetBytes: budget.target }),
        onLog
      );
      if (shrunk?.shrunk) {
        bytes = shrunk.bytes;
        mimeType = shrunk.mimeType;
      }
    } catch (error) {
      // 压不了就按原图继续：大不了慢一点，不能因为压缩失败把整轮查询废掉；
      // 下面 runEngine 顶部还有一道按引擎上限的闸，超了只跳过那一个引擎。
      if (typeof onLog === 'function') {
        onLog(`[鱼鱼找鸡] 压图失败，按原图继续：${String(error?.message ?? error).slice(0, 60)}`);
      }
    }
  }
  const candidates = [];
  const failures = [];
  const enginesUsed = [];
  // 「按 URL 搜」的引擎：只有它们要公网直链，lens 与百度都是本地文件上传；
  // yandex 已改 HTTP 直传（自己上传字节），不再要公网图床。
  const NEEDS_PUBLIC_URL = new Set(['bing', 'google']);
  // 调用方直接给了 publicUrl 就当已经传过，不再问 provider
  let publicUrlTried = Boolean(publicUrl);

  const runEngine = async (engine) => {
    // 体积上限闸（N21）：压图失败或压到底仍超上限时，别把注定被拒的图传上去，直接给出人话原因。
    const hardLimit = ENGINE_SIZE_LIMITS[engine];
    if (Number.isFinite(hardLimit) && bytes && bytes.length > hardLimit) {
      throw new Error(`图片 ${(bytes.length / 1024 / 1024).toFixed(1)}MB 超过 ${engine} 上限 ${Math.round(hardLimit / 1024 / 1024)}MB，未上传`);
    }
    if (engine === 'saucenao') return saucenaoSearch(bytes, mimeType, { timeoutMs, onLog });
    if (engine === 'iqdb') return iqdbSearch(bytes, mimeType, { timeoutMs, onLog });
    if (engine === 'tracemoe') return tracemoeSearch(bytes, mimeType, { timeoutMs, onLog });
    if (engine === 'lens') {
      // 内层预算要和 record 的硬超时对齐，否则外层还没到点、内层先自杀
      return googleLensSearch(bytes, mimeType, { timeoutMs: Math.max(timeoutMs, 45000), exe: browserExe, tempDir });
    }
    if (engine === 'baidu') {
      const dir = tempDir || os.tmpdir();
      const file = path.join(dir, `fish-find-upload-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.${mimeType === 'image/png' ? 'png' : 'jpg'}`);
      fs.writeFileSync(file, bytes);
      try {
        const { html, url } = await browserFileUploadHtml({
          startUrl: 'https://graph.baidu.com/pcpage/index?tpl_from=pc',
          filePath: file,
          fileSelector: 'input[type=file].general-upload-file',
          // 结果卡片是异步渲染的：2026-12-02 实测上传后 8 秒 URL 已跳到 /s，但正文只有 69 字，
          // 「图中可能是 / 图片来源」这些分组要再等几秒才落地，所以 settle 给足 5 秒。
          settleMs: 5000,
          timeoutMs: Math.max(timeoutMs, 30000),
          exe: browserExe,
          // 百度现在是 SPA：上传完直接把 location 改到 /s?sign=…，页面不会长出一堆 <a> 外链。
          // 老的「外链 > 12 且正文 > 600 字」永远不成立 —— 这就是以前每次都干等 45 秒的直接原因。
          waitForExpression: "(() => (location.pathname === '/s' && document.body.innerText.length > 250))()"
        });
        // URL 没到 /s 说明上传没成功（选择器失效或页面改版），别拿落地页当结果
        if (!/graph\.baidu\.com\/s/i.test(String(url ?? ''))) {
          throw new Error(`百度没跳到结果页（当前 ${String(url ?? '').slice(0, 80)}）`);
        }
        return parseBaiduGraph(html, url);
      } finally {
        try { fs.rmSync(file, { force: true }); } catch {}
      }
    }
    // yandex：HTTP 直传 + 结果页直抓（不碰浏览器、不要公网图床）
    if (engine === 'yandex') return yandexHttpSearch(bytes, mimeType, { timeoutMs, onLog });
    if (BROWSER_ENGINES.has(engine)) return browserEngineSearch(engine, bytes, mimeType, { timeoutMs, onLog, publicUrl });
    throw new Error('未实现的引擎');
  };

  const sizeRetried = new Set();
  const record = async (engine, task) => {
    const started = Date.now();
    // 每个引擎都带硬超时：浏览器那台最容易卡在 CDP 上，之前 Yandex 就是因为
    // 没有这一层，一条查询能挂到四分钟以上。超时只记失败，不牵连别的引擎。
    // Lens 的预算按「现在这台机器的真实速度」来定：2026-12-02 实测单跑一趟要 38 秒
    // （早上只有 9 秒），22 秒那档会让主力引擎每次都白等 + 触发 10 分钟熔断，直接废掉整轮。
    const limit = engine === 'lens'
      ? 45000
      : (engine === 'baidu' ? 45000 : ((BROWSER_ENGINES.has(engine) || engine === 'yandex') ? 30000 : Math.max(timeoutMs, 15000)));
    let timer = null;
    try {
      const found = await Promise.race([
        task(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`硬超时 ${Math.round(limit / 1000)} 秒，先跳过`)), limit);
        })
      ]);
      enginesUsed.push(engine);
      if (Array.isArray(found) && found.length) {
        for (const item of found) candidates.push({ ...item, engine });
      } else {
        failures.push({ engine, reason: '空结果' });
      }
      if (onLog) onLog(`[鱼鱼找鸡] ${engine} 完成 ${Date.now() - started}ms，结果 ${Array.isArray(found) ? found.length : 0} 条`);
    } catch (error) {
      let reason = String(error?.message ?? error);
      // 失败降级压缩循环（N21）：引擎回「图太大 / 413」时，压一档到 1.5MB 再试一次；
      // 重试成功后 `bytes` 也换成压过的，后面还没跑的引擎直接用小的那份。
      if (isSizeLimitError(reason) && SIZE_RETRY_ENGINES.has(engine) && bytes && bytes.length > SIZE_RETRY_MIN_BYTES && !sizeRetried.has(engine)) {
        sizeRetried.add(engine);
        if (onLog) onLog(`[鱼鱼找鸡] ${engine} 报图太大类错误（${reason.slice(0, 60)}…），降级压缩后再试一次`);
        try {
          const smaller = await withBrowserLock(
            () => shrinkImage(bytes, mimeType, { exe: browserExe, timeoutMs, onLog, targetBytes: SIZE_RETRY_TARGET_BYTES }),
            onLog
          );
          if (smaller?.shrunk && smaller.bytes.length < bytes.length) {
            bytes = smaller.bytes;
            mimeType = smaller.mimeType;
            const retried = await task();
            enginesUsed.push(engine);
            if (Array.isArray(retried) && retried.length) {
              for (const item of retried) candidates.push({ ...item, engine });
            } else {
              failures.push({ engine, reason: '空结果（降级压缩重试）' });
            }
            if (onLog) onLog(`[鱼鱼找鸡] ${engine} 降级重试完成 ${Date.now() - started}ms，结果 ${Array.isArray(retried) ? retried.length : 0} 条`);
            return;
          }
          reason = `${reason}；压图没把体积降下来`;
        } catch (error2) {
          reason = `${reason}；降级压缩失败：${String(error2?.message ?? error2).slice(0, 60)}`;
        }
      }
      failures.push({ engine, reason });
      if (onLog) onLog(`[鱼鱼找鸡] ${engine} 失败 ${Date.now() - started}ms：${reason}`);
      // 谷歌按 IP 判「异常流量」时会稳定跳 /sorry，换 profile 也没用 —— 失败一次就先歇一会儿。
      // 但「硬超时」不算风控：现在这台机器网络慢，Lens 光是等页面就要三四十秒，
      // 超时一次就拉黑十分钟，等于把主力引擎直接关掉。只有真验证页/真拒连才熔断。
      if (engine === 'lens' && /GOOGLE_CAPTCHA|sorry|GOOGLE_UNREACHABLE/i.test(reason)) {
        lensBlockedUntil = Date.now() + LENS_COOLDOWN_MS;
        if (onLog) onLog(`[鱼鱼找鸡] lens 撞谷歌风控，${Math.round(LENS_COOLDOWN_MS / 60000)} 分钟内不再试`);
      }
      // 只有「CDP 本身不回话」才算浏览器脏了，该关掉重开；
      // 单纯的硬超时（比如 Lens 卡在谷歌风控页）浏览器还是健康的，
      // 关掉反而让下一个引擎多付一次冷启动，实测能把 yandex 拖到三十秒超时。
      if (BROWSER_ENGINES.has(engine) && /CDP 超时|CDP 连接|DevTools/i.test(reason)) {
        try { await closeBrowser(); } catch { /* 关不掉也不影响本次结果 */ }
      }
    } finally {
      if (timer) clearTimeout(timer);
      // 浏览器引擎一次只用一个实例：lens 跑完页面会停在「导航中」，
      // 下一个引擎复用同一个 target 时 Page.navigate 直接挂到 CDP 25 秒超时
      // （2026-12-02 实测：lens 6.9 秒成功，紧跟的 yandex 25 秒失败）。
      // 关掉重开只多付 3 秒冷启动，换来每个引擎都在干净的页面上跑。
      if (engine === 'lens' || engine === 'baidu' || BROWSER_ENGINES.has(engine)) {
        try { await closeBrowser(); } catch { /* 关不掉不影响本次结果 */ }
      }
    }
  };

  // 纯网络的三个引擎并发跑（互不影响），浏览器那台独占一个 page，必须串行。
  const NETWORK = new Set(['saucenao', 'iqdb', 'tracemoe']);
  const parallel = list.filter((engine) => NETWORK.has(engine));
  const serial = list.filter((engine) => !NETWORK.has(engine));
  await Promise.all(parallel.map((engine) => record(engine, () => runEngine(engine))));
  for (const engine of serial) {
    // 谷歌风控熔断期直接跳过，别让后面的引擎陪着一起等三十秒
    if (engine === 'lens' && Date.now() < lensBlockedUntil) {
      failures.push({ engine, reason: '谷歌风控熔断中，暂时不试' });
      if (onLog) onLog('[鱼鱼找鸡] lens 跳过（风控熔断中）');
      continue;
    }
    // 浏览器开跑前先探谷歌链路：断网时直接跳过，省掉 Edge 撞墙的 22.7 秒。
    // 预检失败不进熔断——下轮网络恢复后还能立刻重试 Lens。
    if (engine === 'lens' && !(await lensReachable(proxy, onLog))) {
      failures.push({ engine, reason: '预检：谷歌连不上，本轮跳过' });
      if (onLog) onLog('[鱼鱼找鸡] lens 预检未通过，本轮跳过');
      continue;
    }
    // 百度是「备选」：Lens 已经认出账号，就不必再花二十秒去问「这图是什么」——
    // 它更擅长回答「图里是什么、还在哪些站出现」，不擅长认人。
    // 2026-12-10：这条短路只挡了百度，yandex 仍然每轮跟着跑 8–12 秒（含 3 秒冷启动），
    // 五次实测只回商品和图站、extractAccounts 一条账号都抽不出来。也没必要为它上传图床。
    if ((engine === 'baidu' || engine === 'yandex')
      && candidates.some((item) => item.engine === 'lens' && (!item.kind || item.kind === 'account'))) {
      if (onLog) onLog(`[鱼鱼找鸡] lens 已经认出账号，${engine === 'baidu' ? '百度识图' : 'Yandex'} 这次不用跑`);
      continue;
    }
    // 图床惰性化：lens 吃的是本地文件字节，yandex 走 HTTP 直传，只有 bing / google 这一拨要公网直链。
    // 而 lens 一旦认出账号，它们在上面那条短路里就不跑了 —— 提前上传等于白付 1–2 秒网络和一次失败风险。
    // 所以挪到「真要跑 URL 类引擎」这一刻才上传，且一次任务只试一次。
    if (NEEDS_PUBLIC_URL.has(engine)) {
      if (!publicUrlTried) {
        publicUrlTried = true;
        try {
          publicUrl = String(await (typeof publicUrlProvider === 'function' ? publicUrlProvider() : publicUrl) || '');
        } catch (error) {
          if (onLog) onLog(`[鱼鱼找鸡] 图床上传失败：${String(error?.message ?? error).slice(0, 60)}`);
          publicUrl = '';
        }
      }
      // 没有直链就别让 bing / google 去开一个空的 ?url= 页面 —— 实测会卡到 CDP 25 秒超时，把整轮拖死
      if (!publicUrl) {
        failures.push({ engine, reason: '没有公网直链，跳过' });
        if (onLog) onLog(`[鱼鱼找鸡] 没有公网直链，${engine} 本次跳过`);
        continue;
      }
    }
    // yandex 走 HTTP 直传、不开浏览器，不占浏览器锁：别的轮次正开着 Edge 跑 lens 时它照跑
    await record(engine, () => (engine === 'yandex' ? runEngine(engine) : withBrowserLock(() => runEngine(engine), onLog)));
    if (failures.some((item) => item.engine === engine && /RATE_LIMITED|403/i.test(item.reason))) await sleep(1200);
  }
  // 任务结束就把浏览器收掉。跨任务留着复用看起来省了 3~4 秒冷启动，实际上很容易
  // 撞上「进程还在、CDP 全哑」，然后整轮查询每个引擎干等 45 秒 —— 宁可每次都重开。
  // N21：本轮没有串行引擎（只跑 saucenao 等纯网络引擎）但压图把 Edge 开起来了，也要收掉。
  if (serial.length || browserRunning()) {
    try { await closeBrowser(); } catch { /* 关不掉不影响结果 */ }
  }
  return { candidates, failures, enginesUsed };
}

// ── 账号抽取 ──────────────────────────────────────────────────────────────

const PLATFORM_RULES = [
  {
    platform: 'twitter',
    re: /^https?:\/\/(?:www\.|mobile\.|m\.)?(?:twitter|x)\.com\/([A-Za-z0-9_]{2,20})(?:\/|$|\?)/i,
    // 命中的常常是某条推文（/status/…），但人问的是「账号」，所以一律收敛到主页地址。
    clean: (m) => ({
      handle: '@' + m[1],
      handleKey: m[1].toLowerCase(),
      url: `https://x.com/${m[1]}`
    })
  },
  {
    platform: 'weibo',
    re: /^https?:\/\/(?:www\.|m\.)?weibo\.(?:com|cn)\/(?:u\/|n\/)?(\d{6,}|[A-Za-z0-9_\-]{3,40})(?:\/|$|\?)/i,
    clean: (m) => ({ handle: m[1], handleKey: m[1].toLowerCase() })
  },
  {
    platform: 'bilibili',
    re: /^https?:\/\/(?:space\.bilibili\.com|www\.bilibili\.com\/space)\/(\d{3,})(?:\/|$|\?)/i,
    clean: (m) => ({ handle: m[1], handleKey: m[1] })
  },
  {
    platform: 'instagram',
    re: /^https?:\/\/(?:www\.)?instagram\.com\/([A-Za-z0-9_.]{2,30})\/?(?:\?|$)/i,
    clean: (m) => ({ handle: '@' + m[1], handleKey: m[1].toLowerCase() })
  },
  {
    platform: 'pixiv',
    // 两种真实形态：新站 /users/<id>，老站 /member.php?id=<id>（SauceNAO 的 Member 行就是后者）
    re: /^https?:\/\/(?:www\.)?pixiv\.net\/(?:(?:en\/)?users\/(\d{2,})|member\.php\?(?:[^#]*&)?id=(\d{2,}))/i,
    clean: (m) => {
      const id = m[1] ?? m[2];
      return { handle: id, handleKey: id, url: `https://www.pixiv.net/users/${id}` };
    }
  },
  {
    // Threads 的路径里自带 @，而且官方正在从 threads.net 往 threads.com 迁，
    // 两个域名都得认；否则 Lens 给的 `threads.com/@xxx/post/...` 会被整条丢掉。
    platform: 'threads',
    re: /^https?:\/\/(?:www\.)?threads\.(?:net|com)\/@([A-Za-z0-9_.]{2,30})(?:\/|$|\?)/i,
    clean: (m) => ({
      handle: '@' + m[1],
      handleKey: m[1].toLowerCase(),
      url: `https://www.threads.com/@${m[1]}`
    })
  },
  {
    // TikTok 同样是 @handle 形态，但 /discover/、/tag/、/music/ 这类页面没有 handle，靠 deny 挡。
    platform: 'tiktok',
    re: /^https?:\/\/(?:www\.)?tiktok\.com\/@([A-Za-z0-9_.]{2,30})(?:\/|$|\?)/i,
    clean: (m) => ({
      handle: '@' + m[1],
      handleKey: m[1].toLowerCase(),
      url: `https://www.tiktok.com/@${m[1]}`
    })
  },
  {
    // 小红书只认博主主页 /user/profile/<24位十六进制>。笔记详情页的 URL 里没有作者 ID，
    // 硬抽会把 note_id 当成账号报出去，所以那种形态干脆不认（宁可少报）。
    platform: 'xiaohongshu',
    re: /^https?:\/\/(?:www\.)?xiaohongshu\.com\/user\/profile\/([a-f0-9]{24})/i,
    clean: (m) => ({
      handle: m[1],
      handleKey: m[1],
      url: `https://www.xiaohongshu.com/user/profile/${m[1]}`
    })
  }
];

// bilibili 的图文/视频页里带作者 mid 时才算 direct
const BILIBILI_AUTHOR_RE = /\/(?:opus|video|read)\/.*?(?:mid=|space\.bilibili\.com\/)(\d{3,})/i;

// 同分时的平台顺序：Twitter → Instagram → B站 → 微博 → Pixiv。
// 真人 coser 的主号基本在推特和 IG，回话里前两条就该是它们；
// 国内平台排在后面当补充；Pixiv 是画作平台（画师的作品页），不是这个人自己的号，所以垫底。
const PLATFORM_WEIGHT = {
  twitter: 1,
  instagram: 2,
  threads: 2,
  bilibili: 3,
  tiktok: 3,
  weibo: 4,
  xiaohongshu: 4,
  pixiv: 9
};

// 画作平台：pixiv 上的是画师的作品/会员号，不是 coser 的主页。
const ARTWORK_PLATFORMS = new Set(['pixiv']);

// 「看着像账号、其实是页面」的路径前缀 —— 百度识图/搜索结果里这类链接特别多，
// 不挡掉就会把 `weibo.com/ttarticle/p/show?id=…` 当成一个叫 ttarticle 的账号报出去。
const PATH_DENY = {
  weibo: ['ttarticle', 'p', 'show', 'status', 'detail', 'photo', 'video', 'article', 'fav', 'like', 'comment', 'search', 'hot', 'topic', 'tv', 'page', 's', 'weibo', 'login', 'signup', 'reg'],
  twitter: ['i', 'intent', 'share', 'home', 'search', 'hashtag', 'status', 'explore', 'notifications', 'messages', 'settings', 'login', 'signup', 'tos', 'privacy', 'account'],
  instagram: ['p', 'reel', 'reels', 'explore', 'accounts', 'stories', 'tv', 'about', 'legal', 'directory'],
  bilibili: ['video', 'read', 'opus', 'bangumi', 'search', 'account'],
  pixiv: ['artworks', 'i', 'en', 'tags', 'search', 'ranking', 'novel', 'ajax'],
  threads: ['search', 'explore', 'login', 'accounts', 'about', 'tos', 'privacy', 'intent', 'activity', 'settings'],
  tiktok: ['discover', 'tag', 'music', 'search', 'login', 'about', 'legal', 'foryou', 'explore', 'embed'],
  xiaohongshu: ['explore', 'discovery', 'search_result', 'user']
};

function matchPlatform(url) {
  for (const rule of PLATFORM_RULES) {
    const m = String(url ?? '').match(rule.re);
    if (!m) continue;
    const handle = String(m[1] ?? '');
    const deny = PATH_DENY[rule.platform] ?? [];
    if (deny.includes(handle.toLowerCase())) continue;
    if (rule.platform === 'weibo') {
      // weibo.com/123456 这种纯数字才是 uid；weibo.com/abc 是昵称路径，也能用
      if (!/^\d+$/.test(handle) && !/^[A-Za-z0-9_\-]{3,}$/.test(handle)) continue;
    }
    if (rule.platform === 'instagram' && /^(p|reel|explore|accounts|stories)$/i.test(handle)) continue;
    if (rule.platform === 'twitter' && /^(i|intent|share|home|search)$/i.test(handle)) continue;
    const cleaned = rule.clean(m);
    // clean() 可以给出归一化后的 url（比如 pixiv 老站 member.php → /users/<id>）
    return { platform: rule.platform, ...cleaned, url: cleaned.url || String(url) };
  }
  return null;
}

/** 整条标题当人名的兜底太脏（会得到「阿抽崽on X: \"hi\" / X」这种），先过滤掉不像名字的。 */
export function looksLikePersonName(value) {
  const text = String(value ?? '').trim();
  if (text.length < 2 || text.length > 24) return false;
  if (/["':：/|]/.test(text)) return false;
  // 纯域名/站点名不是人名（Lens 有些卡片标题就只写 `x.com`、`weibo.com`，
  // 当成名字会把真正该报的号按「名字对不上」挡掉）
  if (/^[\w.-]+\.(com|net|org|cn|jp|tv|co|me|io|app|site)(\/.*)?$/i.test(text)) return false;
  if (/\b(on|via|by)\s+(x|twitter|instagram|ig|weibo|bilibili|tiktok|facebook|threads)\b/i.test(text)) return false;
  return true;
}

/** 人名归一：小写、去空格与常见标点，用来做「这俩是不是同一串字」的粗比较。 */
export function normalizePersonName(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s\-_·・.,，。:：;；!！?？'"“”‘’()（）\[\]【】{}<>《》|/\\~—–]+/g, '');
}

/**
 * 找出「这一批结果主要在讲谁」：把候选里出现过的名字（作者行、社交卡片、主页标题）逐个拿去
 * 比对所有结果的标题，某个名字或它的前几个字命中最多条结果，就以它为主轴。
 * 只命中自己那一条的名字（hits 减掉自身后为 0）不算证据 —— 那就是搭便车的别人。
 */
export function dominantPersonName(candidates, { minHits = 1, minPrefix = 4 } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const titles = list
    .map((candidate) => normalizePersonName(`${candidate?.title ?? ''} ${candidate?.snippet ?? ''}`))
    .filter((text) => text.length >= minPrefix);
  if (!titles.length) return { name: '', prefix: '', hits: 0 };
  const names = new Map();
  const add = (raw) => {
    const key = normalizePersonName(raw);
    if (key.length < minPrefix || names.has(key)) return;
    names.set(key, String(raw ?? '').trim());
  };
  for (const candidate of list) {
    add(candidate?.authorName);
    add(profileTitleName(String(candidate?.title ?? '')).name);
    add(socialNameFromTitle(String(candidate?.title ?? '')));
    // 标题里写的名字（`CN : 阿薰kaOri`）也是证据：同一批结果里它出现在好几条标题上，
    // 就说明这张图讲的是这个人 —— 哪怕账号卡片是别人发的。
    add(nameFromTitleMention(String(candidate?.title ?? '')));
  }
  let best = { name: '', prefix: '', hits: 0 };
  // 短名先占位：同票时留「阿薰kaori」这种干净写法，而不是「阿薰kaOriCOSPlayerVN」。
  const keys = [...names.keys()].sort((a, b) => a.length - b.length);
  for (const key of keys) {
    // 从长到短试前缀：「阿薰kaori防盗版」整串只命中 1 条，砍到「阿薰kaori」就命中好几条
    for (let len = Math.min(key.length, 12); len >= minPrefix; len -= 1) {
      const head = key.slice(0, len);
      const hits = titles.filter((text) => text.includes(head)).length - 1;
      if (hits < minHits) continue;
      if (hits > best.hits) best = { name: names.get(key) ?? key, prefix: head, hits };
      break;
    }
  }
  return best;
}

/** 从候选结果里抽社媒账号。只认 URL 证据 —— 没有证据的 handle 一律不写。 */
export function extractAccounts(candidates, { max = 3, onDrop = null, strictNames = true, lensOk = true } = {}) {
  const out = [];
  const seen = new Set();
  // label / source 是百度给的「这图是什么、从哪来的」说明条目，不是账号，不能参与认人
  const list = (Array.isArray(candidates) ? candidates : []).filter((c) => !c?.kind || c?.kind === 'account');
  // 浏览器引擎（Lens / Yandex / 必应 / 百度 / 谷歌）吐的是「一堆外链卡片」，天生没有相似度分数 —
  // 这种命中只能算弱证据；SauceNAO 那种带分数的，低于 0.6 也说明「只是像」，不是同一个人。
  const WEAK_ENGINES = new Set(['lens', 'yandex', 'bing', 'baidu', 'google']);
  const similarityOf = (candidate) => {
    const value = Number(candidate?.similarity);
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  // 0.45 以下基本是「同一类衣服/同一个展台」的误匹配，宁可当没查到，也别报个错人
  const tooWeak = (candidate) => {
    const similarity = similarityOf(candidate);
    return similarity !== null && similarity < 0.45;
  };
  const confidenceOf = (candidate, platform) => {
    const similarity = similarityOf(candidate);
    const engine = String(candidate?.engine ?? '');
    // 谷歌「完全匹配」= 同一张图出现在那一页上，这是同图证据，不是「长得像」。
    // 画作平台（pixiv）除外：那是作品页，不能当成本人账号。
    if (candidate?.exact === true && !ARTWORK_PLATFORMS.has(platform)) return 'exact';
    // 谷歌 Lens 的视觉匹配质量明显高于其它浏览器引擎（会指向图片发布的原始页面），
    // 所以给它单独一档「视觉匹配」：不是原图命中的铁证，但也比一堆相似卡片靠谱。
    if (!Boolean(candidate?.weak) && engine === 'lens' && similarity === null && !ARTWORK_PLATFORMS.has(platform)) {
      return 'match';
    }
    const weak = Boolean(candidate?.weak)
      || WEAK_ENGINES.has(engine)
      || (similarity !== null && similarity < 0.6)
      || ARTWORK_PLATFORMS.has(platform);
    return weak ? 'weak' : 'direct';
  };
  // 候选在列表里的原始位次要留下来：Lens 的排序本身有方差，同一条结果
  // 有时第 3 名有时第 5 名，后面「无强证据时报几条」要靠位次判断是不是同一档竞争者。
  for (let candIndex = 0; candIndex < list.length; candIndex += 1) {
    const candidate = list[candIndex];
    if (tooWeak(candidate)) continue;
    const authorHit = candidate?.authorUrl ? matchPlatform(candidate.authorUrl) : null;
    const authorKey = authorHit ? authorHit.platform + '|' + authorHit.handleKey : '';
    const urls = [];
    for (const value of [candidate?.authorUrl, candidate?.sourceUrl, candidate?.url, ...(candidate?.links ?? [])]) {
      if (value) urls.push(value);
    }
    // 标题/摘要里偶尔也带完整链接
    for (const text of [candidate?.title, candidate?.snippet]) {
      const found = String(text ?? '').match(/https?:\/\/[^\s"'<>）)]+/g);
      if (found) urls.push(...found);
    }
    for (const url of urls) {
      const hit = matchPlatform(url);
      if (!hit) continue;
      const dedupe = hit.platform + '|' + hit.handleKey;
      const profileName = profileTitleName(candidate?.title);
      const fallbackName = authorNameFromTitle(candidate?.title);
      const ownName =
        profileName.name ||
        socialNameFromTitle(candidate?.title) ||
        String(candidate?.authorName ?? '') ||
        // `CN : 阿薰kaOri` 这种标题里写死的人名也算：没有它，这个号的 authorName 就是空的，
        // 后面「名字对不上主轴」的过滤根本用不上，只能靠猜
        nameFromTitleMention(String(candidate?.title ?? '')) ||
        (dedupe === authorKey || !looksLikePersonName(fallbackName) ? '' : fallbackName);
      if (seen.has(dedupe)) {
        // 同一个号被多个引擎撞见时，谁先到并不代表谁的标题更完整（扫描日期在前、作者在后很常见），
        // 所以后面再遇到带名字的就补上。
        const existing = out.find((item) => item.platform + '|' + String(item.handle ?? '').replace(/^@/, '').toLowerCase() === dedupe);
        if (existing) {
          if (!existing.authorName && ownName) existing.authorName = ownName;
          // 两个不同引擎都指向同一个号 —— 这才叫「互证」，可以把弱证据提成已确认
          const engines = existing.engines instanceof Set ? existing.engines : new Set([existing.evidence?.engine].filter(Boolean));
          if (candidate.engine) engines.add(String(candidate.engine));
          existing.engines = engines;
          if (engines.size >= 2 && (existing.confidence === 'weak' || existing.confidence === 'match')) existing.confidence = 'direct';
          // 只要有任何一条是谷歌「完全匹配」来的，这个号就按同图证据处理，比其他引擎的相似卡片硬
          if (candidate?.exact === true && !ARTWORK_PLATFORMS.has(hit.platform)) existing.confidence = 'exact';
        }
        continue;
      }
      seen.add(dedupe);
      out.push({
        platform: hit.platform,
        handle: hit.handle,
        url: hit.url,
        pos: candIndex,
        // 作者行带出来的名字（`Member: ... <a>名字</a>`）比作品标题更像「这个人叫什么」
        authorName: ownName,
        confidence: confidenceOf(candidate, hit.platform),
        engines: new Set([String(candidate.engine ?? '')].filter(Boolean)),
        evidence: {
          engine: candidate.engine ?? '',
          similarity: candidate.similarity ?? null,
          sourceUrl: candidate.sourceUrl ?? '',
          exact: candidate.exact === true
        }
      });
    }
    // bilibili 图文页：从 sourceUrl 里挖 mid
    const bili = String(candidate?.sourceUrl ?? '').match(BILIBILI_AUTHOR_RE);
    if (bili) {
      const dedupe = 'bilibili|' + bili[1];
      if (!seen.has(dedupe)) {
        seen.add(dedupe);
        out.push({
          platform: 'bilibili',
          handle: bili[1],
          url: `https://space.bilibili.com/${bili[1]}`,
          pos: candIndex,
          confidence: confidenceOf(candidate, 'bilibili'),
          engines: new Set([String(candidate.engine ?? '')].filter(Boolean)),
          evidence: {
            engine: candidate.engine ?? '',
            similarity: candidate.similarity ?? null,
            sourceUrl: candidate.sourceUrl ?? '',
            exact: candidate.exact === true
          }
        });
      }
    }
  }
  // 同一张图/同一条原帖只能对应一个作者：SauceNAO 常同时给出
  // `weibo.com/n/昵称` 与 `weibo.com/u/数字uid` —— 那是一个人，不能当成两个账号报出去。
  // 归一规则：按 platform + 原帖地址分组，组内只留「最正式」的那条 URL。
  const canonicalScore = (account) => {
    const url = String(account.url ?? '');
    if (/\/u\/\d{3,}/.test(url)) return 3;              // weibo.com/u/<uid>
    if (/space\.bilibili\.com\/\d+/.test(url)) return 3;
    if (/members?\.php\?|pixiv\.net\/users\/\d+/.test(url)) return 3;
    if (/\/(?:n|profile)\//.test(url)) return 1;        // weibo.com/n/<昵称>：会 302 到 uid
    return 2;
  };
  const bySource = new Map();
  const rank = (account) => (account.confidence === 'exact' ? 0
    : account.confidence === 'direct' ? 1
      : account.confidence === 'match' ? 2
        : account.confidence === 'weak' ? 3 : 4);
  for (const account of out) {
    // 没有原帖地址时退回自己的 url 分组：否则「同平台但没 sourceUrl」的两个人会被当成同一个人，
    // 只留下一个（真机上 Lens 的候选是带 sourceUrl 的，但其他引擎不一定）。
    const group = `${account.platform}|${account.evidence?.sourceUrl || account.url || ''}`;
    const prev = bySource.get(group);
    if (!prev) { bySource.set(group, account); continue; }
    if (rank(account) < rank(prev)) { bySource.set(group, account); continue; }
    if (rank(account) === rank(prev) && canonicalScore(account) > canonicalScore(prev)) bySource.set(group, account);
  }
  const deduped = [...new Set(bySource.values())];
  // 同一个 cos 角色常有好几个 coser 各拍一版，Lens 会把别人的原帖一起带回来（查「尤诺」时
  // 混进另一个 coser 的推文就是这种情况）。判断「谁是这张图的人」看出现次数：某个名字（或它
  // 的前几个字）在多条结果的标题里都出现，说明整批结果都在讲同一个人；只出现一次的就是搭便车。
  // 名字对不上的号一律不报 —— 宁可少报，也别把小鲸鱼报成别人的号。
  const consensus = dominantPersonName(list);
  const artworkOnly = deduped.length > 0 && deduped.every((account) => ARTWORK_PLATFORMS.has(account.platform));
  const nameOf = (account) => normalizePersonName(account?.authorName);
  const namedMatch = consensus.prefix && !artworkOnly
    ? deduped.filter((account) => {
      const name = nameOf(account);
      if (name) return name.startsWith(consensus.prefix) || consensus.prefix.startsWith(name);
      // 拿不到名字、但确实是 Lens 给的视觉匹配：放出来并标「视觉匹配，未核实」。
      // 严格模式原来把这类一律砍掉，实测会出现「明明翻到了却报没查到」——
      // 而名字明确对不上的号，上面那个 if 仍然挡着，不会把小鲸鱼报成别人。
      // 谷歌「完全匹配」（exact）是同图证据，名字拿不到也要放出来。
      return account.confidence === 'match' || account.confidence === 'exact';
    })
    : [];
  // 只要认出了主轴，就只报「名字对得上」的号：对不上的、没名字的一律不报 ——
  // 报出去就是把别人的账号当成这个人（查尤诺那次报成 @Akane_ACZ 就是这么漏的）。
  // 主轴要求「同一串名字出现在 ≥2 条结果标题里」，所以单个候选的噪声名字不会触发这条。
  // strictNames=false 是给本人留的后门：有的作者压根不在标题里写名字，
  // 严格模式会变成「明明翻到了却报没查到」。关掉它就把所有号都报出来，
  // 由本人自己认。默认仍然是严格的那一套。
  const strictName = strictNames !== false && Boolean(consensus.prefix) && !artworkOnly;
  const keptList = strictName ? namedMatch : deduped;
  // 被「名字对不上主轴」挡掉的号要报给调用方：否则用户只看到「没查到」，
  // 不知道其实翻到了别人的帖子，只是没把它当成这个人。
  if (strictName && typeof onDrop === 'function') {
    for (const account of deduped) {
      if (namedMatch.includes(account)) continue;
      try {
        onDrop({ account, consensus });
      } catch {
        // 统计用的回调，出错也不能影响结果
      }
    }
  }

  // 标题里的 @handle 佐证：真实网页标题多为「某coser (@abc) • Instagram photos and videos」，
  // 这个 @abc 如果也出现在别的候选标题里，说明整批结果反复指向同一个人 —— 拿它当平局决胜器。
  // 只做「提权」，绝不靠它凭空造账号：账号仍然只认 URL 证据。
  const looseHandleOf = (title) => {
    const m = String(title ?? '').match(/[（(]\s*@([A-Za-z0-9_.\-]{2,30})\s*[)）]/);
    return m ? m[1].toLowerCase() : '';
  };
  const handleSeen = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const handle = looseHandleOf(list[i]?.title);
    if (!handle) continue;
    if (!handleSeen.has(handle)) handleSeen.set(handle, new Set());
    handleSeen.get(handle).add(i);
  }
  for (const account of keptList) {
    const key = String(account?.handle ?? '').replace(/^@/, '').toLowerCase();
    const seen = handleSeen.get(key);
    // 出现在自己那条标题里是自证，不算数；必须出现在别的候选里才算印证。
    account.titleCorroborated = Boolean(seen && [...seen].some((i) => i !== account.pos));
  }

  // 排序：direct → weak（相似图）→ inferred；同级优先按平台（推特 → IG → B站 → 微博 → Pixiv），
  // 但相似度差距拉到 15 个百分点以上时，仍让更像的那个先 —— 免得一条低分推特挤掉一条高分微博。
  keptList.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const sa = Number(a.evidence?.similarity ?? -1);
    const sb = Number(b.evidence?.similarity ?? -1);
    if (Number.isFinite(sa) && Number.isFinite(sb) && Math.abs(sb - sa) >= 0.15) return sb - sa;
    const wa = PLATFORM_WEIGHT[a.platform] ?? 9;
    const wb = PLATFORM_WEIGHT[b.platform] ?? 9;
    if (wa !== wb) return wa - wb;
    // 平台也一样时，谁的 handle 在别的候选标题里也被提到，谁先
    const ca = a.titleCorroborated ? 0 : 1;
    const cb = b.titleCorroborated ? 0 : 1;
    if (ca !== cb) return ca - cb;
    return sb - sa;
  });
  // Lens 是唯一能稳定交出「直达社交账号」的引擎：指纹/画作引擎回答的是「这图在哪出现过」，
// Yandex、百度回答的是「这图还出现在哪些站」。Lens 挂掉（风控熔断、谷歌不通）时，
// 兜底引擎会照常吐回「同角色另一个 coser」的帖子 —— 实测 Yandex 单跑 8 条里全是
// Pinterest 和图床，一条直达社交链接都没有。所以明确知道 Lens 本轮没成功时，
  // 只认「原图命中 / 多引擎互证」这一档，其余全部丢掉：宁可回「没查到」，
  // 也别把别人的号顶着这个人的名字报出去。
  const lensDowngraded = lensOk === false;
  const usableList = lensDowngraded
    ? keptList.filter((account) => account.confidence === 'direct' || account.confidence === 'exact')
    : keptList;
  // 一条「原图命中」或「多引擎互证」都没有时，过去只报最强的那一条。但 Lens 自己的排序有方差
  // （同一张图跑两次，同角色不同 coser 的位次会上下浮动），只报第一条会把这点浮动放大成误报：
  // 实测真身排第 3、另一个同角色 coser 排第 4，谁在前只看那一次抓取。所以改成
  // 「并列同档 + 位次相邻报前两条」，让群友点开源图自己认；位次拉开或不同档，仍然只报第一条。
  const hasStrong = usableList.some((account) => account.confidence === 'direct' || account.confidence === 'exact');
  let finalList = usableList;
  if (!hasStrong && usableList.length > 1) {
    const [first, second] = usableList;
    const sameTier = rank(first) === rank(second);
    const adjacent = Math.abs(Number(second.pos ?? 99) - Number(first.pos ?? -99)) <= 4;
    finalList = sameTier && adjacent ? [first, second] : [first];
  }
  return finalList.slice(0, Math.max(1, Number(max) || 3));
}

/** 画作平台的「相似画作」不等于图源：相似度不够的一律丢，别当 coser 的号报出去。 */
export function dropWeakArtwork(accounts, minSimilarity = 0.8) {
  const min = Number(minSimilarity);
  const limit = Number.isFinite(min) && min > 0 ? min : 0.8;
  const kept = [];
  let dropped = 0;
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!ARTWORK_PLATFORMS.has(account?.platform)) { kept.push(account); continue; }
    const similarity = Number(account?.evidence?.similarity ?? 0);
    if (Number.isFinite(similarity) && similarity >= limit) kept.push(account);
    else dropped += 1;
  }
  return { accounts: kept, dropped };
}

function platformLabel(platform) {
  const name = ({
    twitter: 'Twitter',
    weibo: '微博',
    bilibili: 'B站',
    instagram: 'Instagram',
    threads: 'Threads',
    tiktok: 'TikTok',
    xiaohongshu: '小红书',
    pixiv: 'Pixiv'
  })[platform] ?? platform;
  return ARTWORK_PLATFORMS.has(platform) ? `${name}（画作平台）` : name;
}

// ── inferred 账号（搜索交叉验证，最多 2 个） ──────────────────────────────
//
// 口径：**direct 优先且必须已有 direct**。只有「同一作品/作者名 + 同平台账号页」
// 在同一份搜索结果里同时出现时才采纳，否则丢弃 —— 宁缺毋滥，绝不凭名字猜 handle。

const INFER_PLATFORMS = ['twitter', 'weibo', 'bilibili'];
const INFER_QUERY_HINT = { weibo: '微博', twitter: 'Twitter', bilibili: 'B站' };

/** 从候选标题里剥出「像作者名」的片段（去掉【分组】【漫画】这类方括号内容）。 */
export function authorNameFromTitle(title) {
  const text = trimText(stripTags(String(title ?? '')), 120);
  if (!text) return '';
  const cleaned = text
    .replace(/【[^】]*】|\[[^\]]*\]|（[^）]*）|\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const candidate = cleaned || text;
  return candidate.length >= 2 && candidate.length <= 24 ? candidate : '';
}

/**
 * 谷歌 Lens 的社交卡片标题长这样：`X吴二棒on X: "…"`、`Instagram 某coser on Instagram: 1/3`。
 * 作者名就是那个「on <站点>」前面的部分 —— 比从整段文案里猜准得多。
 */
/**
 * 从标题里挖 coser 名字。Lens 的脸书 / Coser吧 / 贴吧卡片常把名字直接写在标题里
 * （`CN : 阿薰kaOri`、`动漫博主阿薰kaOri NO.049`），那不是账号卡片，
 * 所以原来的名字来源取不到 —— 「整批结果都在讲阿薰kaOri」这条最有力的证据就丢了。
 * 只做保守提取：抓到的东西还必须在别的标题里也出现，才会被当成主轴（见 dominantPersonName）。
 */
export function nameFromTitleMention(title) {
  const text = String(title ?? '');
  if (!text) return '';
  const patterns = [
    // 注意不要写 \bCN：`FacebookCN : 阿薰kaOri` 里 k 和 C 之间没有词边界，带上 \b 就匹配不到了
    /CN\s*[:：]\s*([\p{L}\p{N}_@.]{2,24})/iu,
    /(?:coser|cosplayer|cos)\s*[:：\-_]\s*([\p{L}\p{N}_@.]{2,24})/iu,
    /(?:博主|coser|cosplayer)(?![吧网站群])([\u4e00-\u9fff][\p{L}\p{N}_@.]{1,23})/iu
  ];
  for (const pattern of patterns) {
    const hit = text.match(pattern);
    if (!hit) continue;
    // 中文里常见「Coser吧…」「博主网…」，把开头的语气词/站点词削掉再当名字
    const name = String(hit[1] ?? '').replace(/^(?:吧|网|站|群|们|的)+/, '').trim();
    if (name && looksLikePersonName(name)) return name;
  }
  return '';
}

export function socialNameFromTitle(title) {
  const text = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const m = text.match(
    /^(?:X|Twitter|推特|Instagram|IG|Ins|TikTok|抖音|微博|Weibo|Bilibili|哔哩哔哩|Facebook|Threads)\s*(.{1,32}?)\s*on\s*(?:X|Twitter|Instagram|TikTok|Facebook|Threads|微博|Bilibili)\b/i
  );
  if (!m) return '';
  return m[1].trim().replace(/[:："'“”]+$/, '').slice(0, 40);
}

/**
 * 主页卡片标题长这样：`X阿薰kaOri防盗版(@izayoill) / X`、`Instagram 某coser(@abc) • Instagram`。
 * 名字取 `(` 之前、去掉开头的平台徽标；顺带把 handle 也带出来（和 URL 互相印证）。
 */
export function profileTitleName(title) {
  const text = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return { name: '', handle: '' };
  const m = text.match(
    /^(?:X|Twitter|推特|Instagram|IG|Ins|TikTok|抖音|微博|Weibo|Bilibili|哔哩哔哩|Facebook|Threads)\s*(.{1,40}?)\s*[（(]\s*@?([A-Za-z0-9_.\-]{2,30})\s*[)）]/i
  );
  if (!m) return { name: '', handle: '' };
  const name = m[1].trim().replace(/[:：]+$/, '');
  return { name, handle: m[2] };
}

function accountKeyOf(account) {
  const handle = String(account?.handle ?? '').replace(/^@/, '').toLowerCase();
  return `${account?.platform}|${handle}`;
}

/**
 * 搜索交叉验证，产出 inferred 账号。
 * @param {object} options
 * @param {Array} options.accounts  已有的 direct 账号（为空则直接返回 []）
 * @param {Array} options.candidates 引擎候选（从中取作者名）
 * @param {(query: string) => Promise<Array<{url?: string, title?: string}>>} options.search
 */
export async function inferAccounts({ accounts = [], candidates = [], search, max = 2, platforms = INFER_PLATFORMS, nameLimit = 3, onLog } = {}) {
  // 已经认准的人才值得去反查补号：原图命中（direct）和谷歌完全匹配（exact）都算。
  const direct = (Array.isArray(accounts) ? accounts : [])
    .filter((item) => item?.confidence === 'direct' || item?.confidence === 'exact');
  if (!direct.length) return [];
  if (typeof search !== 'function' || max <= 0) return [];

  // 搜索用的名字：作者行给的名字最准（`豊栄@ﾄﾞﾔｧ…`），没有才退回作品标题里的片段。
  const namesRaw = [];
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const own = String(candidate?.authorName ?? '').replace(/[…\.]{2,}$/g, '').trim();
    const name = own || authorNameFromTitle(candidate?.title);
    if (name) namesRaw.push(name);
  }
  const names = [...new Set(namesRaw)].slice(0, Math.max(1, Number(nameLimit) || 3));
  if (!names.length) return [];

  const seen = new Set(direct.map(accountKeyOf));
  const wanted = (Array.isArray(platforms) && platforms.length ? platforms : INFER_PLATFORMS)
    .filter((platform) => !direct.some((item) => item.platform === platform));
  const out = [];

  for (const name of names) {
    for (const platform of wanted) {
      if (out.length >= max) return out;
      let results = [];
      try {
        results = await search(`${name} ${INFER_QUERY_HINT[platform] ?? platform} 账号`);
      } catch (error) {
        if (onLog) onLog(`[鱼鱼找鸡] 推断搜索失败（${name} / ${platform}）：${error?.message ?? error}`);
        continue;
      }
      for (const result of Array.isArray(results) ? results : []) {
        const hit = matchPlatform(result?.url);
        if (!hit || hit.platform !== platform) continue;
        // 「同名」必须能在结果标题里看到，否则就是撞了别人的号
        if (!String(result?.title ?? '').includes(name)) continue;
        const key = hit.platform + '|' + String(hit.handle).replace(/^@/, '').toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          platform: hit.platform,
          handle: hit.handle,
          url: hit.url,
          confidence: 'inferred',
          evidence: { engine: 'search', similarity: null, sourceUrl: hit.url, name }
        });
        if (out.length >= max) return out;
      }
    }
  }
  return out;
}

/** 名字：优先 weibo 昵称形态的 handle，其次「图源那一条候选的标题里像人名的片段」，最后退回 handle。 */
export function accountNameOf(account, candidates = []) {
  const url = String(account?.url ?? '');
  const nick = url.match(/weibo\.com\/n\/([^/?#]+)/i);
  if (nick) {
    try { return decodeURIComponent(nick[1]); } catch { return nick[1]; }
  }
  const handle = String(account?.handle ?? '').replace(/^@/, '');
  const own = String(account?.authorName ?? '').trim();
  if (own) return own;
  const source = account?.evidence?.sourceUrl ?? '';
  const list = Array.isArray(candidates) ? candidates : [];
  const same = list.find((c) => c?.sourceUrl && source && c.sourceUrl === source)
    ?? list.find((c) => c?.sourceUrl && c.title);
  const fromTitle = same
    ? profileTitleName(same.title).name || authorNameFromTitle(same.title)
    : '';
  if (fromTitle) return fromTitle;
  if (handle && !/^\d+$/.test(handle)) return handle;
  // 纯数字 id（pixiv 会员号 / 微博 uid）看不出是谁，别硬编名字
  return '未知';
}

/** 账号展示：昵称类加 @，纯数字 id（微博 uid / B站 mid / pixiv 会员号）只给数字，链接另附。 */
function displayHandle(account) {
  const handle = String(account?.handle ?? '').replace(/^@/, '').trim();
  if (!handle) return '未知';
  return /^\d+$/.test(handle) ? handle : `@${handle}`;
}

/**
 * 拼回话。账号回复按用户指定的固定版式：
 *   🎯 鱼鱼找鸡结果
 *   🌐 平台：…
 *   👤 名字：…
 *   🆔 账号：…（主页链接跟在账号后面，方便点开核对）
 * 多个账号之间空一行；inferred 的账号在账号行尾标「推断」。
 */
export function formatReply({ accounts = [], candidates = [], enginesUsed = [], failures = [], cached = false, withImage = false, artworkDropped = 0, nameDropped = 0, consensusName = '', droppedHandles = [] } = {}) {
  const list = Array.isArray(accounts) ? accounts : [];
  // 认出主轴时，优先给「写着这个人名字」的原帖：那才是你要顺着找的那条。
  const pool = (Array.isArray(candidates) ? candidates : []).filter((c) => c?.sourceUrl);
  // 百度识图给的两类说明条目：它把图认成了什么（label）、图还出现在哪些站（source）。
  // 这两条不走账号流程，但恰恰是「查不到人」时最该告诉群友的东西。
  const labelCand = (Array.isArray(candidates) ? candidates : []).find((c) => c?.kind === 'label');
  const sourceCands = (Array.isArray(candidates) ? candidates : [])
    .filter((c) => c?.kind === 'source')
    .slice(0, 3);
  const sourceLineOf = () => (sourceCands.length
    ? `\n📎 相似来源：${sourceCands.map((s) => s.hostLabel || hostOf(s.sourceUrl) || '?').join('、')}`
    : '');
  const consensusKey = normalizePersonName(consensusName);
  const decode = (value) => {
    try {
      return decodeURIComponent(String(value ?? ''));
    } catch {
      return String(value ?? '');
    }
  };
  const top = (consensusKey
    ? pool.find((candidate) => normalizePersonName(
      `${candidate?.title ?? ''} ${decode(candidate?.sourceUrl)}`
    ).includes(consensusKey))
    : null) ?? pool[0] ?? null;
  if (list.length) {
    const blocks = list.map((account) => {
      const url = String(account?.url ?? '').trim();
      // 证据行：告诉群友这条是哪个引擎给的、像到什么程度、源图在哪 ——
      // 认得对不对，点一下源图就能自己判断，比机器人嘴硬可靠。
      const evidence = account?.evidence ?? {};
      // 引擎集合：同一账号被几个引擎撞见，直接决定「已确认」这个标签的分量
      const engineSet = account?.engines instanceof Set && account.engines.size
        ? account.engines
        : new Set([evidence.engine].filter(Boolean));
      const engineName = engineLabels([...engineSet]).join(' / ');
      const similar = Number(evidence.similarity);
      const simText = Number.isFinite(similar) && similar > 0 ? `，相似度 ${(similar * 100).toFixed(0)}%` : '';
      const level = account.confidence === 'exact'
        ? '同图确认（谷歌完全匹配，就是你发的这张）'
        : account.confidence === 'direct'
          ? (engineSet.size >= 2 ? `已确认（${engineSet.size} 个引擎互证）` : '已确认（原图命中）')
          : account.confidence === 'match' ? '视觉匹配，未核实'
            : account.confidence === 'inferred' ? '推断，未核实' : '相似图，未核实';
      const via = engineName ? `，来自 ${engineName}${simText}` : '';
      const source = String(evidence.sourceUrl ?? '').trim();
      const sourceLine = source && source !== url ? `\n🔗 图源：${trimText(source, 110)}` : '';
      // 「已确认」和「视觉匹配」才报名字；更弱的证据一律写「待核对」，
      // 免得一个长得像的号顶着别人的名字被当成结论。
      const nameText = (account.confidence === 'direct' || account.confidence === 'match' || account.confidence === 'exact')
        ? accountNameOf(account, candidates)
        : (String(account?.name ?? '').trim() || '待核对');
      return [
        `🌐 平台：${platformLabel(account.platform)}`,
        `👤 名字：${nameText}`,
        `🆔 账号：${displayHandle(account)}${url ? ` · ${url}` : ''}`,
        `🏷 可信度：${level}${via}${sourceLine}`
      ].join('\n');
    });
    const head = `🎯 鱼鱼找鸡结果${cached ? '（缓存）' : ''}`;
    // 主引擎在风控冷却里，本轮只剩兜底引擎 —— 先讲清楚，免得群友以为插件坏了
    const coolNote = lensCoolingDown()
      ? '⚠️ 主引擎（谷歌 Lens）风控冷却中，本次只用备用引擎，结果可能不完整'
      : '';
    let text = [head, ...(coolNote ? ['', coolNote] : []), '', blocks.join('\n\n')].join('\n');
    // 报了两个以上、且都只是视觉匹配时，必须说清楚「这是候选不是结论」：
    // 同角色常有好几个 coser，机器人列出来是让群友自己点开认，不是替人拍板。
    const allWeak = list.every((account) => account?.confidence !== 'direct' && account?.confidence !== 'exact');
    if (list.length > 1 && allWeak) {
      text += '\n\n· 同一角色常有好几个 coser，这里按可信度列了前几条候选，点图源确认哪个是本人才准';
    }
    // 只有画作平台的结果时，得说清楚这不是 coser 本人的号
    if (list.every((account) => ARTWORK_PLATFORMS.has(account?.platform))) {
      text += '\n\n· Pixiv 是画作平台（画师的作品页），不是 coser 本人的账号；真人号一般在推特或 Instagram';
    }
    if (list.some((account) => account?.confidence !== 'direct' && account?.confidence !== 'exact')) {
      // 已经写明「列了几条候选」时不再重复这一句，免得群聊里占屏
      if (!(list.length > 1 && allWeak)) text += '\n\n· 标「未核实」的只是长得像，点图源核对过再认人';
    }
    if (labelCand) text += `\n\n🔍 百度识图：图中可能是${labelCand.title}`;
    text += sourceLineOf();
    if (text.length > 1000) text = text.slice(0, 997) + '…';
    return text;
  }
  const tried = enginesUsed.length ? engineLabels(enginesUsed).join(' / ') : '';
  const why = failures.length ? `（${failures.map((f) => `${f.engine}:${trimText(f.reason, 30)}`).join('；')}）` : '';
  // 三种「没查到」要分开说，否则用户分不清是引擎没工作、还是翻到了但对不上人：
  //   · 一个引擎都没跑通 —— 是环境/网络问题（该看 why）
  //   · 跑通了、也翻到相似图 —— 是「对不上人」，比「都空」更接近事实
  //   · 跑通了但一片空白 —— 才是「私图/新图/裁过」
  const cacheTag = cached ? '（缓存）' : '';
  const head = !enginesUsed.length
    ? `❌ 这次没查成，一个引擎都没跑通${why ? ' ' + why : ''}`
    : String(candidates?.length ?? 0) > 0
      ? `❌ 没查到账号。${tried}${cacheTag}翻到 ${candidates.length} 条相似图，但没有能确认的账号${why ? ' ' + why : ''}`
      : `❌ 没查到账号。${tried}${cacheTag}，都空——这种一般是私图、新图，或者裁过${why ? ' ' + why : ''}`;
  const lines = [`🎯 鱼鱼找鸡结果`, '', head];
  // 冷却期连「没查到」这两个字都要打折听：不是真没有，是主力引擎这轮被关着
  if (lensCoolingDown()) lines.push('⚠️ 主引擎（谷歌 Lens）风控冷却中，本次只用备用引擎，结果可能不完整');
  if (Number(artworkDropped) > 0) {
    lines.push(`只翻到 ${Number(artworkDropped)} 张相似画作（相似度不够，没当成图源）；真人 coser 的号一般在推特或 Instagram`);
  }
  if (Number(nameDropped) > 0) {
    // 把被挡掉的 handle 也念出来：用户一眼能认出「这是另一个 coser 的号」。
    const handles = (Array.isArray(droppedHandles) ? droppedHandles : [])
      .map((handle) => String(handle ?? '').trim())
      .filter(Boolean)
      .slice(0, 3);
    const shown = handles.length ? `（${handles.join('、')}）` : '';
    lines.push(`翻到 ${Number(nameDropped)} 个别人的号${shown}，名字对不上${consensusName ? `「${trimText(consensusName, 24)}」` : '主轴'}，没当成这个人报`);
  }
  if (top) {
    // 弱命中也要把「像多少、是谁的」写出来：43% 这种平铺命中很容易被当成结论，
    // 补上百分比和作者，群友点一下就知道该不该信（比只甩一条链接诚实）。
    const sim = Number(top.similarity);
    const pct = Number.isFinite(sim) && sim > 0 ? `相似度 ${Math.round(sim * 100)}%，未必是同一张` : '';
    const tail = [pct, top.authorName ? `作者 ${top.authorName}` : ''].filter(Boolean).join('，');
    lines.push(`最接近的图源：${trimText(top.sourceUrl, 120)}${tail ? `（${tail}）` : ''}`);
  }
  // 查不到人时，百度这边至少能说明「这图是什么、还在哪些站出现过」
  if (labelCand) lines.push(`🔍 百度识图：图中可能是${labelCand.title}`);
  if (sourceCands.length) {
    lines.push(`📎 相似来源：${sourceCands.map((s) => s.hostLabel || hostOf(s.sourceUrl) || '?').join('、')}`);
  }
  let text = lines.join('\n');
  if (text.length > 900) text = text.slice(0, 897) + '…';
  return text;
}

// ── 配额 ──────────────────────────────────────────────────────────────────

function dayKey(nowMs) {
  const d = new Date(nowMs + 8 * 3600 * 1000); // 按北京时间分天
  return d.toISOString().slice(0, 10);
}

/** 能不能查。返回 {ok, reason}，reason 直接能拿来回话。 */
export function quotaOk(state, { key, userId, isOwner = false, now = Date.now() } = {}, cfg = {}) {
  if (isOwner) return { ok: true, reason: '' };
  const cdMs = Number(cfg.cdMs ?? 30000);
  const s = state && typeof state === 'object' ? state : {};
  const last = Number(s.last?.[key] ?? 0);
  if (cdMs > 0 && now - last < cdMs) {
    const wait = Math.ceil((cdMs - (now - last)) / 1000);
    return { ok: false, reason: `慢点，${wait} 秒后再发` };
  }
  const day = dayKey(now);
  const userCount = Number(s.day?.user?.[String(userId)]?.count ?? 0);
  const userDay = String(s.day?.user?.[String(userId)]?.day ?? '');
  const perUser = Number(cfg.perUserDay ?? 20);
  if (userDay === day && perUser > 0 && userCount >= perUser) {
    return { ok: false, reason: `今天的 ${perUser} 次用完了，明天再来` };
  }
  const globalCount = Number(s.day?.global?.count ?? 0);
  const globalDay = String(s.day?.global?.day ?? '');
  const perGlobal = Number(cfg.globalDay ?? 100);
  if (globalDay === day && perGlobal > 0 && globalCount >= perGlobal) {
    return { ok: false, reason: `今天全站 ${perGlobal} 次用完了，明天再来` };
  }
  return { ok: true, reason: '' };
}

/** 扣一次配额，返回新 state（纯函数，调用方负责原子写）。 */
export function chargeQuota(state, { key, userId } = {}, now = Date.now()) {
  const s = state && typeof state === 'object' ? state : {};
  const day = dayKey(now);
  const next = {
    ...s,
    last: { ...(s.last ?? {}), [key]: now },
    day: {
      ...(s.day ?? {}),
      user: { ...(s.day?.user ?? {}) },
      global: { ...(s.day?.global ?? {}) }
    }
  };
  const uid = String(userId);
  const prevUser = next.day.user[uid];
  next.day.user[uid] = {
    day,
    count: (prevUser?.day === day ? Number(prevUser?.count ?? 0) : 0) + 1
  };
  next.day.global = {
    day,
    count: (next.day.global?.day === day ? Number(next.day.global?.count ?? 0) : 0) + 1
  };
  return next;
}

// ── 缓存 ──────────────────────────────────────────────────────────────────

export function cacheKeyFor(bytes, enginesVersion = ENGINES_VERSION) {
  return `${sha256Hex(bytes)}:${enginesVersion}`;
}

export function cacheGet(cache, key, now = Date.now(), { cacheDays = 30 } = {}) {
  const entry = cache && typeof cache === 'object' ? cache[key] : null;
  if (!entry || typeof entry !== 'object') return null;
  const ageDays = (now - Number(entry.at ?? 0)) / 86400000;
  if (!Number.isFinite(ageDays) || ageDays > Number(cacheDays ?? 30)) return null;
  return entry.result ?? null;
}

export function cachePut(cache, key, result, now = Date.now(), { cacheMax = 500 } = {}) {
  const next = { ...(cache && typeof cache === 'object' ? cache : {}) };
  next[key] = { at: now, result };
  const keys = Object.keys(next);
  const max = Math.max(1, Number(cacheMax) || 500);
  if (keys.length > max) {
    keys.sort((a, b) => Number(next[a]?.at ?? 0) - Number(next[b]?.at ?? 0));
    for (const stale of keys.slice(0, keys.length - max)) delete next[stale];
  }
  return next;
}

// ── 引擎可用性 ────────────────────────────────────────────────────────────

// 已验证「开箱即用」的引擎：不给探针结果也跑（探针只用来记录健康度）。
// 回话里给用户看的名字：光甩 id（lens / tracemoe）没人看得懂。
export const ENGINE_LABELS = {
  saucenao: 'SauceNAO',
  lens: '谷歌 Lens',
  tracemoe: '动漫截图溯源',
  iqdb: 'IQDB',
  baidu: '百度识图',
  bing: '必应',
  yandex: 'Yandex',
  google: '谷歌识图'
};

/** 把引擎 id 列表变成人话，例如 `谷歌 Lens / SauceNAO`。 */
export function engineLabels(engines) {
  const list = Array.isArray(engines) ? engines : [];
  return list.map((id) => ENGINE_LABELS[id] ?? String(id)).filter(Boolean);
}

export const PROXY_ENGINES = new Set(['lens', 'yandex', 'google']);
export const DIRECT_ENGINES = new Set(['saucenao', 'tracemoe', 'iqdb', 'bing', 'baidu']);

/** 按「要不要外网」把引擎分两拨：直连的先跑，不够再开魔法跑另一拨。 */
export function splitEnginesByProxy(engines = []) {
  const list = Array.isArray(engines) ? engines.filter((id) => typeof id === 'string') : [];
  return {
    direct: list.filter((id) => !PROXY_ENGINES.has(id)),
    proxied: list.filter((id) => PROXY_ENGINES.has(id))
  };
}

export const ALWAYS_ON_ENGINES = new Set(['saucenao', 'iqdb', 'tracemoe', 'lens']);

/** 读探针结果，决定这次能用哪些引擎。探针没跑过 → 只开已验证的那几个。 */
export function pickEngines(cfg = {}, probe = null) {
  const wanted = Array.isArray(cfg.engines) && cfg.engines.length ? cfg.engines : ['saucenao', 'iqdb', 'tracemoe'];
  const probed = probe?.engines && typeof probe.engines === 'object' ? probe.engines : null;
  if (!probed) return wanted.filter((id) => ALWAYS_ON_ENGINES.has(id));
  return wanted
    .filter((id) => ENGINE_IDS.includes(id))
    .filter((id) => {
      if (ALWAYS_ON_ENGINES.has(id)) return probed[id]?.ok !== false;
      return probed[id]?.ok === true;
    });
}

/** 回话里说明「为什么只查了这些」。 */
export function describeEngines(engines, probe = null) {
  const list = Array.isArray(engines) && engines.length ? engines : [];
  if (!list.length) return '没有可用引擎';
  const text = engineLabels(list).join(' / ');
  const probed = probe?.engines ?? {};
  const dead = Object.entries(probed)
    .filter(([id, info]) => info && info.ok === false && !list.includes(id))
    .map(([id]) => id);
  return dead.length ? `${text}（${engineLabels(dead).join('、')} 目前不可用）` : text;
}

// ── 状态文件读写（原子） ──────────────────────────────────────────────────

export function readJsonFile(file, fallback) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : fallback;
  } catch {
    return fallback;
  }
}

export function writeJsonFileAtomic(file, value) {
  const dir = path.dirname(file);
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

/** 「已找到鸡」素材：读得到、没超限才返回 Buffer，否则 null（调用方只发文字）。 */
export function loadFoundImage(cfg = {}, { fsModule = fs } = {}) {
  const file = String(cfg.foundImage ?? '');
  if (!file) return null;
  const cap = Number(cfg.foundImageMaxBytes ?? 4 * 1024 * 1024);
  try {
    const stat = fsModule.statSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > cap) return null;
    const buffer = fsModule.readFileSync(file);
    return buffer?.length ? buffer : null;
  } catch {
    return null;
  }
}

// ── 猫猫云：按需开 / 关 VPN（只碰 core，不碰 GUI）─────────────────────────────
//
// 猫猫云的「连接」按钮程序点不到（窗口不可显示、无 UIA、无托盘项、无 IPC/CLI），
// 所以这里复现它自己会做的那串动作：按它日志里的写法把 core（libcore / mihomo）用
// `-d <coreDir>` 拉起来，拿到 mixed 代理端口。默认**不动系统代理**：node 侧自己用
// CONNECT 建隧道，浏览器侧单开 --proxy-server —— 用户原本的代理设置一个字都不改，
// 跑完只把自己起的那个 core 收掉。
//
// 三条底线：①不 kill 猫猫云 GUI、不起第二个实例；②只 kill 状态文件里记下的 pid，
// 绝不通配（taskkill /IM mihomo* 会误伤别人的核）；③先还原代理、再杀 core。

const VPN_STATE_FILE = path.join(MODULE_ROOT, 'state', 'fish-find-vpn.json');

export function vpnConfig(cfg = {}) {
  // 两种形状都认：{ vpn: {...} }（外面传进来的 fishFind 配置）
  // 和 {...}（模块内部把已解析好的 core 配置再传回来）。
  const raw = (cfg && cfg.vpn) || ((cfg && (cfg.mixedPort !== undefined || cfg.coreDir || Array.isArray(cfg.coreBins))) ? cfg : {});
  const vpn = raw || {};
  const coreBins = Array.isArray(vpn.coreBins) ? vpn.coreBins.filter((item) => typeof item === 'string' && item.trim()) : [];
  return {
    coreDir: String(vpn.coreDir ?? ''),
    coreBins,
    mixedPort: Number(vpn.mixedPort) || 10090,
    controllerPort: Number(vpn.controllerPort) || 0,
    sysproxy: String(vpn.sysproxy ?? ''),
    manageSystemProxy: vpn.manageSystemProxy === true,
    egressHost: String(vpn.egressHost ?? 'www.google.com'),
    startTimeoutMs: Number(vpn.startTimeoutMs) || 25000,
    egressTimeoutMs: Number(vpn.egressTimeoutMs) || 12000,
    maxHoldMs: Number(vpn.maxHoldMs) || 180000,
    autoSelectNode: vpn.autoSelectNode === true
  };
}

/** 浏览器要用的代理地址（--proxy-server 的值）。 */
export function vpnProxyUrl(cfg = {}) {
  return 'http://127.0.0.1:' + vpnConfig(cfg).mixedPort;
}

function tcpOpen(port, host = '127.0.0.1', timeoutMs = 500) {
  return new Promise((resolve) => {
    let settled = false;
    let socket;
    const done = (value) => {
      if (settled) return;
      settled = true;
      try { if (socket) socket.destroy(); } catch {}
      resolve(value);
    };
    try { socket = net.connect({ host, port: Number(port) }); } catch { return done(false); }
    socket.setTimeout(Math.max(120, Number(timeoutMs) || 500));
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * 哪个 pid 在监听这个端口？（netstat 里 LISTENING 行）
 * 用来核对「端口通了」是不是真的我们刚 spawn 的那个核 —— 猫猫云 GUI 自己也会重拉。
 */
function listeningPid(port) {
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    const needle = ':' + Number(port);
    for (const line of String(out).split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue;
      const cols = line.trim().split(/\s+/);
      if (!cols[1] || !cols[1].endsWith(needle)) continue;
      const pid = Number(cols[4]);
      if (pid) return pid;
    }
  } catch {}
  return 0;
}

/** mixed 端口在监听？（500ms 内建得上 TCP 就算） */
export function vpnCoreUp(cfg = {}, timeoutMs = 500) {
  return tcpOpen(vpnConfig(cfg).mixedPort, '127.0.0.1', timeoutMs);
}

/** 真能出网吗：向 mixed 端口发 CONNECT，首行 200 才算（节点坏了会是 502 / 超时）。 */
export function vpnEgressOk(cfg = {}, { host, timeoutMs } = {}) {
  const c = vpnConfig(cfg);
  const targetHost = String(host || c.egressHost);
  return new Promise((resolve) => {
    let settled = false;
    let socket;
    const done = (value) => {
      if (settled) return;
      settled = true;
      try { if (socket) socket.destroy(); } catch {}
      resolve(value);
    };
    try { socket = net.connect({ host: '127.0.0.1', port: c.mixedPort }); } catch { return done(false); }
    let buffer = '';
    socket.setTimeout(Math.max(1000, Number(timeoutMs) || c.egressTimeoutMs));
    socket.once('connect', () => {
      try { socket.write('CONNECT ' + targetHost + ':443 HTTP/1.1\r\nHost: ' + targetHost + ':443\r\n\r\n'); }
      catch { done(false); }
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      const line = buffer.split('\r\n')[0] || '';
      if (line) done(/^HTTP\/1\.[01] 200/.test(line));
    });
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** 系统代理是不是指着我们的 mixed 端口（只读注册表，绝不改）。 */
export function vpnSystemProxyOn(cfg = {}) {
  const c = vpnConfig(cfg);
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(String(out))) return false;
    try {
      const srv = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      return String(srv).indexOf('127.0.0.1:' + c.mixedPort) >= 0;
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

export async function vpnState(cfg = {}) {
  const core = await vpnCoreUp(cfg);
  const proxy = vpnSystemProxyOn(cfg);
  const egress = core ? await vpnEgressOk(cfg) : false;
  return { core, proxy, egress };
}

function readVpnStateFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(VPN_STATE_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeVpnStateFile(value) {
  try { fs.mkdirSync(path.dirname(VPN_STATE_FILE), { recursive: true }); } catch {}
  const tmp = VPN_STATE_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, VPN_STATE_FILE);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

function clearVpnStateFile() {
  try { fs.rmSync(VPN_STATE_FILE, { force: true }); } catch {}
}

function killPidTree(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    execFileSync('taskkill', ['/PID', String(n), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

function pickCoreBin(c) {
  for (const bin of c.coreBins) {
    try { if (bin && fs.existsSync(bin)) return bin; } catch {}
  }
  return '';
}

function holdFresh(file, c) {
  if (!file || file.state !== 'hold') return false;
  const started = Number(file.startedAt) || 0;
  if (!started) return false;
  return Date.now() - started < c.maxHoldMs;
}

// 互斥：别的任务正 hold 着就排队等它结束（最多 maxHoldMs），绝不重复开关。
async function waitForOtherHold(c, tag, onLog) {
  const deadline = Date.now() + c.maxHoldMs;
  while (Date.now() < deadline) {
    const file = readVpnStateFile();
    if (!file || String(file.holder ?? '') === String(tag)) return null;
    if (!holdFresh(file, c)) return null; // 过期的 hold 交给 vpnRepair / 下面的流程处理
    if (onLog) onLog('[鱼鱼找鸡] 别的任务正在用魔法，排队等它收工');
    await sleep(700);
  }
  return null;
}

// 挑延迟最低的可用节点（默认关）。失败一律忽略 —— 这是锦上添花，不是主流程。
async function autoSelectNode(c, onLog) {
  if (!c.controllerPort) return;
  const base = 'http://127.0.0.1:' + c.controllerPort;
  try {
    const response = await fetch(base + '/proxies', { signal: AbortSignal.timeout(6000) });
    const body = await response.json();
    const groups = body && typeof body.proxies === 'object' ? body.proxies : {};
    let best = null;
    for (const [name, info] of Object.entries(groups)) {
      if (!info || String(info.type ?? '') !== 'Selector') continue;
      const all = Array.isArray(info.all) ? info.all : [];
      if (!all.length) continue;
      for (const member of all) {
        const node = groups[member];
        const history = Array.isArray(node?.history) ? node.history : [];
        const delay = Number(history.length ? history[history.length - 1]?.delay : 0);
        if (!Number.isFinite(delay) || delay <= 0) continue;
        if (!best || delay < best.delay) best = { group: name, member, delay };
      }
      if (best) break;
    }
    if (!best) return;
    await fetch(base + '/proxies/' + encodeURIComponent(best.group), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: best.member }),
      signal: AbortSignal.timeout(6000)
    });
    if (onLog) onLog('[鱼鱼找鸡] 已切到延迟最低的节点：' + best.member + '（' + best.delay + 'ms）');
  } catch (error) {
    if (onLog) onLog('[鱼鱼找鸡] 切节点失败（不影响使用）：' + (error?.message ?? error));
  }
}

/**
 * 保证有一条能出网的通道。
 * 返回 { acquired, changed, pid, before, reason? }：
 *   · 已经通 → acquired:true, changed:false（不写状态文件、不拉 core）
 *   · 自己拉的 → changed:true, pid=core 的 pid（release 时要还）
 */
export async function vpnEnsure(cfg = {}, tag = '', { onLog } = {}) {
  const c = vpnConfig(cfg);
  const before = { core: await vpnCoreUp(c), proxy: vpnSystemProxyOn(cfg) };
  if (before.core && (await vpnEgressOk(cfg))) {
    if (onLog) onLog('[鱼鱼找鸡] 魔法本来就在线，直接用（这条不会被我们关掉）');
    return { acquired: true, changed: false, pid: 0, before };
  }
  await waitForOtherHold(c, tag, onLog);
  // 排到之后可能已经有人把核拉起来了
  const again = await vpnCoreUp(c);
  const handle = {
    holder: String(tag || process.pid),
    pid: 0,
    spawnedCore: false,
    proxyTouched: false,
    before,
    startedAt: Date.now(),
    state: 'hold'
  };
  if (!again) {
    const bin = pickCoreBin(c);
    if (!bin) {
      if (onLog) onLog('[鱼鱼找鸡] 找不到 core（coreBins 都不在），这次只能直连');
      return { ...handle, acquired: false, changed: false, pid: 0, reason: 'no-core' };
    }
    let spawnError = null;
    let proc = null;
    try {
      proc = spawn(bin, ['-d', c.coreDir], {
        cwd: c.coreDir || undefined,
        windowsHide: true,
        detached: true,
        stdio: 'ignore'
      });
      // spawn 的失败是**异步** error 事件 —— 不接住会把桥接整个带崩
      proc.on('error', (error) => { spawnError = error; });
      proc.unref();
      handle.pid = Number(proc.pid) || 0;
    } catch (error) {
      spawnError = error;
    }
    await sleep(1200);
    if (spawnError) {
      const code = String(spawnError?.code ?? '');
      if (onLog) onLog('[鱼鱼找鸡] core 起不来（' + (code || spawnError?.message || '未知') + '）');
      if (handle.pid) killPidTree(handle.pid);
      return { ...handle, acquired: false, changed: false, pid: 0, reason: 'spawn' };
    }
    const deadline = Date.now() + c.startTimeoutMs;
    let up = false;
    while (Date.now() < deadline) {
      if (await vpnCoreUp(c, 400)) { up = true; break; }
      await sleep(300);
    }
    if (!up) {
      if (onLog) onLog('[鱼鱼找鸡] core 没能在 ' + Math.round(c.startTimeoutMs / 1000) + ' 秒内监听 ' + c.mixedPort + '，回收');
      if (handle.pid) killPidTree(handle.pid);
      return { ...handle, acquired: false, changed: false, pid: 0, reason: 'no-listen' };
    }
    // 端口通了不一定是我们这个核：猫猫云 GUI 自己发现核没了会重拉一个。
    // 只有「监听端口的 pid 就是刚 spawn 的 pid」才算我们起的，否则一律按复用处理（不收走）。
    const listening = listeningPid(c.mixedPort);
    if (listening && handle.pid && listening !== handle.pid) {
      if (onLog) onLog('[鱼鱼找鸡] 端口 ' + c.mixedPort + ' 被猫猫云自己的 core 占了（pid ' + listening + '），复用、不关');
      if (handle.pid) killPidTree(handle.pid);
      handle.pid = 0;
      handle.spawnedCore = false;
    } else {
      handle.spawnedCore = true;
    }
  }
  try {
    writeVpnStateFile(handle);
  } catch (error) {
    if (onLog) onLog('[鱼鱼找鸡] 写魔法状态文件失败（不影响本次）：' + (error?.message ?? error));
  }
  if (c.manageSystemProxy && !vpnSystemProxyOn(cfg) && c.sysproxy) {
    try {
      execFileSync(c.sysproxy, ['global', '127.0.0.1:' + c.mixedPort, ''], { windowsHide: true, stdio: 'ignore', timeout: 15000 });
      handle.proxyTouched = true;
      try { writeVpnStateFile(handle); } catch {}
    } catch (error) {
      if (onLog) onLog('[鱼鱼找鸡] 设系统代理失败：' + (error?.message ?? error));
    }
  }
  if (!(await vpnEgressOk(cfg))) {
    if (onLog) onLog('[鱼鱼找鸡] core 在跑但出口不通（节点挂了？）');
    await vpnRelease(cfg, handle, { onLog });
    return { ...handle, acquired: false, changed: false, pid: 0, reason: 'no-egress' };
  }
  if (c.autoSelectNode) await autoSelectNode(c, onLog);
  return { ...handle, acquired: true, changed: true };
}

/** 收工：只还原我们改过的部分；顺序固定「先代理、后 core」。 */
export async function vpnRelease(cfg = {}, handle, { onLog } = {}) {
  if (!handle) return;
  const c = vpnConfig(cfg);
  // 状态文件只收自己写的那条：holder 或 pid 对得上才算我们的。
  const file = readVpnStateFile();
  const mine = !!file && (
    String(file.holder ?? '') === String(handle.holder ?? '')
    || ((Number(file.pid) || 0) !== 0 && (Number(file.pid) || 0) === (Number(handle.pid) || 0))
  );
  if (handle.proxyTouched && !handle.before?.proxy && c.sysproxy) {
    try {
      // flags=1 是 PROXY_TYPE_DIRECT：直连模式，等于把系统代理关掉
      execFileSync(c.sysproxy, ['set', '1', '-', '-', '-'], { windowsHide: true, stdio: 'ignore', timeout: 15000 });
    } catch (error) {
      if (onLog) onLog('[鱼鱼找鸡] 还原系统代理失败，请手动关一下：' + (error?.message ?? error));
    }
  }
  const pid = Number(handle.pid) || 0;
  if (handle.spawnedCore && pid) {
    killPidTree(pid);
    if (onLog) onLog('[鱼鱼找鸡] 已收起自己起的 core（pid ' + pid + '）');
  }
  // 复用的别人的核（changed/spawnedCore/proxyTouched 全为假）时，进程与代理一根手指都不碰，
  // 但自己写下的状态文件必须收掉，否则会被当成「有人在用」卡住后续任务。
  if (mine || handle.changed) clearVpnStateFile();
}

/**
 * 崩溃兜底：桥接启动时调一次。只处理「状态文件说我们自己起过、但已经过期/脏了」的残留，
 * 用户自己开的核一律不碰。
 */
export async function vpnRepair(cfg = {}, { onLog } = {}) {
  const file = readVpnStateFile();
  if (!file) return;
  const c = vpnConfig(cfg);
  const stale = file.state === 'dirty' || !holdFresh(file, c);
  if (!stale) {
    if (onLog) onLog('[鱼鱼找鸡] 上次魔法还留着（' + String(file.holder ?? '?') + '），先不管');
    return;
  }
  const pid = Number(file.pid) || 0;
  if (file.spawnedCore && pid) {
    killPidTree(pid);
    if (onLog) onLog('[鱼鱼找鸡] 清掉上次残留的 core（pid ' + pid + '）');
  }
  if (file.proxyTouched && !file.before?.proxy && c.sysproxy) {
    try {
      execFileSync(c.sysproxy, ['set', '1', '-', '-', '-'], { windowsHide: true, stdio: 'ignore', timeout: 15000 });
      if (onLog) onLog('[鱼鱼找鸡] 顺手把上次留下的系统代理关回去');
    } catch {}
  }
  clearVpnStateFile();
}
