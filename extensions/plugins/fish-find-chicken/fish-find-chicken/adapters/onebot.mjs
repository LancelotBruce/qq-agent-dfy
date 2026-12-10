// OneBot 11 适配层：把「引用一张图 + /鱼鱼找鸡」接进任何 OneBot 实现。
//
// 跟漫画下载一样，只跟你换一个函数：`onebot(action, params)`。
//
// 用法：
//
//   import { handleFishCommand } from './adapters/onebot.mjs';
//   const onebot = (action, params) => fetch(`http://127.0.0.1:3000/${action}`, {
//     method: 'POST',
//     headers: { 'content-type': 'application/json', authorization: 'Bearer 你的token' },
//     body: JSON.stringify(params)
//   }).then((r) => r.json());
//
//   onMessage(async (event) => {
//     const key = event.group_id ? `group:${event.group_id}` : `private:${event.user_id}`;
//     const done = await handleFishCommand({ text: event.raw_message, key, event, onebot });
//     if (done.handled) return;
//   });
//
// 它做的事：取被引用的那张图 → 反查 → 把账号用人话发回去（有账号时顺带发一张「已找到」图）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  reverseSearch,
  extractAccounts,
  formatReply,
  engineLabels,
  uploadPublicImage,
  // 原作者写了但适配层一直没接的两件：拿名字去站内搜索交叉验证（inferAccounts），
  // 以及丢掉「相似度不够」的画作号（dropWeakArtwork）。这里把它们接回来。
  createSearchFn,
  inferAccounts,
  dropWeakArtwork,
  // 缓存三件：源码里早就写好，但适配层一次都没调用过（2026-12-10 核对：全仓库 0 处调用）。
  // 同一张图（字节哈希一致）30 天内直接复用上次的文案，不再打外网。
  cacheKeyFor,
  cacheGet,
  cachePut,
  // 配额两件：源码里同样是写好但零调用。接上之后才有「每人每天 / 全站每天」的天花板，
  // 光靠 30 秒冷却挡不住脚本循环刷爆代理流量。
  quotaOk,
  chargeQuota
} from '../src/fish-find-chicken.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 按 URL 搜的引擎（yandex 等）需要公网可访问的图片直链：
 *  QQ 的 rkey 链接只对本机和短时有效，搜索引擎抓不到。
 *  ① litterbox（1 小时自动过期）；② 失败退 tmpfiles.org（抓页面里的签名直链，约 1 小时）。 */
async function publicImageUrl(bytes, mimeType) {
  try {
    return await uploadPublicImage(bytes, mimeType, { timeoutMs: 20000 });
  } catch (error) {
    console.warn('[鱼鱼找鸡] litterbox 不可用，改走 tmpfiles：', error?.message ?? error);
  }
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mimeType || 'image/jpeg' }), mimeType === 'image/png' ? 'fish-find.png' : 'fish-find.jpg');
  const res = await fetch('https://tmpfiles.org/api/v1/upload', {
    method: 'POST', body: form, headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000)
  });
  const json = await res.json().catch(() => null);
  const page = String(json?.data?.url ?? '');
  if (!/^https?:\/\//.test(page)) throw new Error('tmpfiles 没有返回地址');
  const html = await (await fetch(page, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) })).text();
  const direct = (html.match(/<img id="img_preview" src="([^"]+)"/) ?? html.match(/<a class="download" href="([^"]+)"/) ?? [])[1] ?? '';
  if (!/^https?:\/\//.test(direct)) throw new Error('tmpfiles 直链解析失败');
  return direct;
}

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 缓存放数据目录（宿主会传 cacheFile 过来）；没传就落在插件目录，保证 CLI 单独跑也能用。
// 只存最终文案，一条约 600 字节，500 条封顶 —— 不要把整个候选池写进去。
function readCache(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}
function writeCache(file, entries) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(entries));
  } catch { /* 缓存写不进去不影响发结果 */ }
}

// 配额状态：{ last: { "group:123|456": ts }, day: { user: { "456": {day,count} }, global: {day,count} } }
// 按北京时间分天（quotaOk 内部处理），跨重启要留着，所以落盘而不是放内存。
function readQuota(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}
function writeQuota(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
  } catch { /* 写不进去就当这轮不计数，别因为写盘失败把查询挡了 */ }
}

const DEFAULTS = {
  enabled: true,
  engines: ['lens', 'saucenao', 'tracemoe'],
  timeoutMs: 45000,
  maxAccounts: 3,
  strictConsensus: true,
  proxy: '',
  browserExe: '',
  foundImage: '',
  sendOnMiss: false,
  cooldownSec: 30,
  // 安全加固：本机文件读取白名单根目录。留空 = 完全禁止从消息参数读本地文件。
  // 原版允许「/鱼鱼找鸡 <任意本地路径>」——群成员可借此把机器人所在机器的任意文件
  // 上传到搜索引擎（任意文件读取+外传、文件存在性探针），故默认关闭，仅管理员
  // 可自行在 config.json 里指定一个白名单目录放开。
  localPathRoot: '',
  // 每天的天花板。30 秒冷却挡得住手点，挡不住脚本循环 —— 反查要吃代理流量，
  // 谷歌风控也是按 IP 记的，打爆了整台机器都用不了。50 / 500 对正常群聊宽松得离谱，
  // 只有真被刷的时候才会碰到。设 0 表示不限。
  perUserDay: 50,
  globalDay: 500
};

function loadConfig(overrides = {}) {
  let saved = {};
  const file = path.join(PLUGIN_ROOT, 'config.json');
  if (fs.existsSync(file)) {
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  }
  return { ...DEFAULTS, ...saved, ...overrides };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendText(onebot, key, text) {
  const [kind, id] = String(key).split(':');
  const action = kind === 'group' ? 'send_group_msg' : 'send_private_msg';
  const params = kind === 'group' ? { group_id: Number(id), message: text } : { user_id: Number(id), message: text };
  try { await onebot(action, params); } catch (error) { console.warn('[鱼鱼找鸡] 发文字失败：', error?.message ?? error); }
}

/** 从被引用/当前消息里取图。OneBot 的图是 url 或 file，直接抓它的 url 最省事。 */
async function imageFromSegments(segments) {
  const seg = (segments ?? []).find((s) => s?.type === 'image');
  if (!seg) return null;
  const url = seg.data?.url || seg.data?.file || '';
  if (!/^https?:\/\//i.test(url)) {
    // file 字段有时是 base64:// 或本机路径
    if (String(url).startsWith('base64://')) {
      return { bytes: Buffer.from(String(url).slice(9), 'base64'), mimeType: 'image/jpeg' };
    }
    return null;
  }
  const res = await fetch(url, { signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined });
  if (!res.ok) throw new Error(`取图失败 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const mimeType = res.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
  if (!/^image\//.test(mimeType)) throw new Error(`那个地址不是图片（${mimeType}）`);
  return { bytes: buf, mimeType };
}

/** 拿被引用的那条消息里的图；没有引用就看本条消息自己有没有图。 */
async function quotedImage(event, onebot) {
  const replyId = event?.reply?.id ?? event?.message?.[0]?.data?.id ?? 0;
  if (replyId) {
    // 协议端重启会换端口，第一次 get_msg 可能打在老端口（fetch failed）；
    // onebot() 失败后会作废端口缓存，隔半秒再试一次基本就自愈了。
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const got = await onebot('get_msg', { message_id: Number(replyId) });
        const data = got?.data ?? got;
        const segs = data?.message ?? [];
        const img = await imageFromSegments(segs);
        if (img) return img;
        break; // 消息拿到了只是里面没图，重试也没意义
      } catch (error) {
        console.warn(`[鱼鱼找鸡] 取被引用的消息失败（第${attempt}次）：`, error?.message ?? error);
        if (attempt === 1) await sleep(500);
      }
    }
  }
  return imageFromSegments(event?.message);
}

const lastUse = new Map();

/**
 * 处理一条消息里的 /鱼鱼找鸡。
 * @returns {Promise<{handled: boolean}>} handled=false 表示不归我管。
 */
export async function handleFishCommand({ text, key, event = null, onebot, config = {}, onLog = null, cacheFile = null, quotaFile = null }) {
  const cfg = loadConfig(config);
  const raw = String(text ?? '').trim();
  // 命令可能带「[引用 xx：…]」前缀（QQ 引用渲染），所以不锚定开头；
  // 斜杠可省（用户习惯直接发「鱼鱼找鸡」），「鱼鱼找鸡」四字足够独特。
  const m = raw.match(/鱼鱼找鸡(?:\s+(.+))?$/);
  if (!m) return { handled: false };
  if (!cfg.enabled) {
    await sendText(onebot, key, '鱼鱼找鸡现在是关的（config.json 的 enabled）');
    return { handled: true };
  }

  // 冷却：同一个人 30 秒内别刷 —— 反查引擎有免费额度，刷爆了大家都不能用。
  const who = `${key}|${event?.user_id ?? ''}`;
  const now = Date.now();
  const gap = Math.max(0, Number(cfg.cooldownSec) || 0) * 1000;
  const last = lastUse.get(who) ?? 0;
  if (gap && now - last < gap) {
    await sendText(onebot, key, `刚查过，${Math.ceil((gap - (now - last)) / 1000)} 秒后再试`);
    return { handled: true };
  }
  lastUse.set(who, now);

  const arg = String(m[1] ?? '').trim();
  let image = null;
  // 安全加固后的本地文件分支：只有配置了 localPathRoot 白名单目录，
  // 且参数解析出的路径落在该目录内，才允许读取；否则一律只走引用图。
  if (arg && !/^[1-3]$/.test(arg)) {
    const root = String(cfg.localPathRoot || '').trim();
    if (root) {
      try {
        const base = path.resolve(root);
        const file = path.resolve(base, arg);
        if ((file === base || file.startsWith(base + path.sep)) && fs.existsSync(file) && fs.statSync(file).isFile()) {
          image = { bytes: fs.readFileSync(file), mimeType: file.endsWith('.png') ? 'image/png' : 'image/jpeg' };
        }
      } catch { /* 路径解析异常：忽略，走引用图 */ }
    }
  }
  if (!image) {
    image = await quotedImage(event, onebot);
  }
  if (!image) {
    await sendText(onebot, key, '要引用有图的那条再发 /鱼鱼找鸡');
    return { handled: true };
  }

  // 缓存命中就不打外网了：同一张图被群里反复引用很常见，命中后直接复用上次的整段文案。
  // 放在 ack 之前 —— 命中的轮次连「收到，开始找鸡」都不用发，直接出结果。
  const cachePath = cacheFile || path.join(PLUGIN_ROOT, 'cache.json');
  let cacheKey = '';
  let cache = {};
  try {
    cache = readCache(cachePath);
    cacheKey = cacheKeyFor(image.bytes);
    const hit = cacheGet(cache, cacheKey);
    if (typeof hit === 'string' && hit.trim()) {
      if (onLog) onLog('[鱼鱼找鸡] 缓存命中，本次不打外网');
      await sendText(onebot, key, hit.replace('🎯 鱼鱼找鸡结果', '🎯 鱼鱼找鸡结果（缓存）'));
      return { handled: true };
    }
  } catch { /* 缓存出错就当没开 */ }

  // 日配额：缓存命中已经先 return 了，这里管的是「真要打外网」的那一批。
  // 冷却（cdMs）交给上面的 lastUse 管，这里不再叠一层，免得提示文案互相打架。
  const quotaPath = quotaFile || path.join(PLUGIN_ROOT, 'quota.json');
  const quotaState = readQuota(quotaPath);
  const quotaSubject = { key: who, userId: event?.user_id ?? '' };
  const gate = quotaOk(quotaState, quotaSubject, {
    perUserDay: Number(cfg.perUserDay ?? 50),
    globalDay: Number(cfg.globalDay ?? 500),
    cdMs: 0
  });
  if (!gate.ok) {
    await sendText(onebot, key, gate.reason);
    return { handled: true };
  }

  if (cfg.ackText !== false) await sendText(onebot, key, typeof cfg.ackText === 'string' && cfg.ackText.trim() ? cfg.ackText : '收到，开始找鸡');
  // 真要出网了才记账：查完失败也算用掉一次（外网额度已经消耗掉了）
  writeQuota(quotaPath, chargeQuota(quotaState, quotaSubject));

  // 图床改成「要用时再传」：lens 吃的是本地字节，而 lens 一旦认出账号，yandex/bing/google
  // 会被引擎层那条短路直接跳过 —— 提前上传等于白付 1–2 秒网络和一次失败风险（实测 1.5–2s）。
  // 这里只交一个懒加载函数，由引擎层在真要跑 URL 类引擎时回调一次；失败就当没有直链。
  let uploadTried = false;
  const publicUrlProvider = async () => {
    if (uploadTried) return '';
    uploadTried = true;
    return publicImageUrl(image.bytes, image.mimeType);
  };
  const runEngines = cfg.engines;

  const log = (line) => {
    try { console.warn(String(line)); } catch { /* 控制台不可用就算了 */ }
    try { if (onLog) onLog(line); } catch { /* 上报失败不影响搜索 */ }
  };
  const result = await reverseSearch(image.bytes, image.mimeType, {
    engines: runEngines,
    timeoutMs: cfg.timeoutMs,
    proxy: cfg.proxy || '',
    browserExe: cfg.browserExe || '',
    publicUrlProvider,
    onLog: log
  });
  // Lens 是唯一稳定认出「谁发的」的引擎。它没跑成（风控熔断 / 谷歌不通）时只剩兜底引擎，
  // 而兜底引擎会把「同角色另一个 coser」的帖子一并交回来 —— 判据层这时要切严格降级。
  const lensWanted = Array.isArray(runEngines) && runEngines.includes('lens');
  const lensOk = !lensWanted || result.enginesUsed.includes('lens');
  const accounts = extractAccounts(result.candidates, {
    max: cfg.maxAccounts,
    strictNames: cfg.strictConsensus !== false,
    lensOk
  });
  if (!lensOk) log('[鱼鱼找鸡] 主引擎本轮没成功，判据切严格降级：只认原图命中或直达证据');

  // 第二层（原作者的思路）：已经认出这个人了，就拿名字去站内搜索，把推特/微博/B站 的号补齐。
  // 反查图只能命中「这张图被谁发过」，找不到「这个人还有哪些号」，这一层补的就是这个缺口。
  let inferred = [];
  if (accounts.length && cfg.inferAccounts !== false) {
    try {
      inferred = await inferAccounts({
        accounts,
        candidates: result.candidates,
        search: createSearchFn(PLUGIN_ROOT, { onLog: log }),
        max: Math.max(0, Number(cfg.maxInferAccounts) || 2),
        onLog: log
      });
    } catch (error) {
      log(`[鱼鱼找鸡] 推断账号失败：${error?.message ?? error}`);
    }
  }
  const merged = [...accounts, ...inferred].slice(0, Math.max(1, Number(cfg.maxAccounts) || 3));
  const artwork = dropWeakArtwork(merged, Number(cfg.artworkMinSimilarity) || 0.8);

  const text2 = formatReply({
    accounts: artwork.accounts,
    candidates: result.candidates,
    enginesUsed: result.enginesUsed,
    failures: result.failures,
    artworkDropped: artwork.dropped
  });

  // 只存成品文案：候选池有多达 90 条，整包写进去一条就可能几十 KB。
  try {
    if (cacheKey) writeCache(cachePath, cachePut(cache, cacheKey, text2));
  } catch { /* 写缓存失败不影响发结果 */ }

  // 有账号、又有「已找到」图：图+文一条发出去（一条比两条稳）。
  if (artwork.accounts.length && cfg.foundImage && fs.existsSync(cfg.foundImage)) {
    const base64 = 'base64://' + fs.readFileSync(cfg.foundImage).toString('base64');
    const [kind, id] = String(key).split(':');
    const message = [
      { type: 'image', data: { file: base64 } },
      { type: 'text', data: { text: text2 } }
    ];
    const action = kind === 'group' ? 'send_group_msg' : 'send_private_msg';
    const params = kind === 'group' ? { group_id: Number(id), message } : { user_id: Number(id), message };
    try {
      await onebot(action, params);
      return { handled: true };
    } catch (error) {
      console.warn('[鱼鱼找鸡] 图文混排被拒，改成两条：', error?.message ?? error);
      try { await onebot(action, { ...params, message: [message[0]] }); } catch {}
      await sleep(400);
    }
  }
  await sendText(onebot, key, text2);
  return { handled: true };
}

export default { handleFishCommand, engineLabels };
