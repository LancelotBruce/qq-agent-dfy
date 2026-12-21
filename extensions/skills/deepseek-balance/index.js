// ─────────────────────────────────────────────────────────────────────────────
// 余额 / 当日用量查询 · v1.10.0
//
// v1.10.0（本版）：做成多平台通用。余额分三路走：
//   ① 有公开余额接口的直接查（DeepSeek /user/balance、硅基流动 /user/info、
//      OpenRouter /credits、Kimi /users/me/balance，路径各带候选）；
//   ② 已知没有接口的（星辰 MaaS、智谱、百炼、火山、混元、OpenAI、Anthropic、
//      Gemini、本地 Ollama）走本地账本，按供应商统计 token；
//   ③ 没登记过的平台自动按常见路径探测一次，命中就记进
//      data-v05\deepseek-balance-endpoints.json，下次直接用。
//
// v1.9.2：主用换成「免费额度型」供应商（电信星辰 MaaS）后，那类平台
//   没有余额接口（实测 /v1 下十几个路径全 404，只开放 models 与 chat），
//   所以余额分支按当前主用 provider 分流：DeepSeek 走官方 /user/balance，
//   星辰走本地账本（按供应商统计已用 token / 额度剩余），并附一行 DeepSeek 备用余额。
//
// v1.9.0：
//   · 修「主人被判成不是主人」：一批触发消息里可能混进别人的发言（比如你 @ 我
//     问余额，同一批里还有别人发的图片），旧逻辑取「最后一条」的发送者，会取到
//     别人。现在改成「谁 @ 我，谁才是提问的人」——只拿 @ 我的那几条的发送者比。
//   · 群里只认「@ 自己」：没 @ 我（@ 的是群里另一个机器人）就彻底沉默。
//   · 0.5 接口适配：ctx.send 是能力对象（sendTextBatch），没有 ctx.sender；
//     session.trigger 只是摘要，触发消息从 store.recent + triggerEntryIds 取。
//   · 余额见底时按冷却给模型一句卖萌讨饭许可；群里仍然只发余额本身。
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBalanceClient } from './balance-api.js';
import { resolveAdapter, fetchAdapter, probeAdapter, formatApiResult, genericLines } from './providers.js';

const TOOL_MAIN = 'deepseek_balance_query';
const DEFAULT_OWNER = '1000000000';
// 不再预设求情句式：余额见底时只给"可以讨一句"的许可，话由模型按人设自己说。
const USAGE_INTENT = /(用量|花了多少|花了多少钱|花费|费用|消耗|token|调用次数|调用量|缓存命中|用量统计)/i;
// 平均/趋势只走本地账本（usage-days），不依赖任何平台接口；先于「用量」判断，因为「用量平均」两个词都命中。
const AVG_INTENT = /(平均|日均|均值|趋势|七日|7日|一周|近几天)/i;
const CQ_AT_RE = /\[CQ:at(?:,[^\]]*?)?qq=(\d+)[^\]]*\]/g;

let cfg = () => ({});
let log = () => {};
let warn = () => {};

// ── 数据根定位（按安装标记 → 插件配置 → data-v05/data 回退，不写死机器路径） ──
const HERE = path.dirname(fileURLToPath(import.meta.url));

function installRoot() {
  return path.resolve(HERE, '..', '..', '..');
}

function readInstallMarker() {
  let dir = HERE;
  for (let i = 0; i < 8; i++) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
    const markerPath = path.join(dir, '.qq-agent-install.json');
    if (!fs.existsSync(markerPath)) continue;
    try {
      return { root: dir, json: JSON.parse(fs.readFileSync(markerPath, 'utf8').replace(/^\uFEFF/, '')) };
    } catch (error) {
      throw new Error(`安装标记无法解析：${markerPath}（${error.message}）`);
    }
  }
  return null;
}

function resolveDataPath(root, value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
}

function assertDataDir(dir, source) {
  if (!dir) return '';
  if (fs.existsSync(path.join(dir, 'config.json'))) return dir;
  throw new Error(`dataDirectory 指向的目录不存在或缺少 config.json：${dir}（来源：${source}）`);
}

function locateDataDir() {
  const pluginConfig = cfg() || {};
  const marker = readInstallMarker();
  const root = marker?.root || installRoot();

  // ① 插件配置优先：显式覆盖安装默认值
  if (pluginConfig.dataDirectory) {
    return assertDataDir(resolveDataPath(root, pluginConfig.dataDirectory), '插件配置 dataDirectory');
  }

  // ② 安装标记：runtimeDataDirectory 记录宿主实际外部数据目录；dataDirectory 保持 core 可接受的相对路径
  if (marker?.json?.runtimeDataDirectory) {
    return assertDataDir(resolveDataPath(marker.root, marker.json.runtimeDataDirectory), '安装标记 runtimeDataDirectory');
  }
  if (marker?.json?.dataDirectory) {
    return assertDataDir(resolveDataPath(marker.root, marker.json.dataDirectory), '安装标记 dataDirectory');
  }

  // ③ 宿主启动参数兜底
  for (const key of ['QQ_AGENT_DATA_DIR', 'DOUBAO_QQ_AGENT_DATA_DIR']) {
    const envDir = String(process.env[key] || '').trim();
    if (envDir) return assertDataDir(path.resolve(envDir), `环境变量 ${key}`);
  }

  // ④ 常见目录名回退
  let dir = HERE;
  for (let i = 0; i < 8; i++) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
    for (const name of ['data-v05', 'data']) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(path.join(candidate, 'config.json'))) return candidate;
    }
  }
  return path.resolve(HERE, '..', '..', '..', '..', 'data');
}

let DATA_DIR = null;
function dataDir() {
  if (!DATA_DIR) DATA_DIR = locateDataDir();
  return DATA_DIR;
}

function coreConfigPath() { return path.join(dataDir(), 'config.json'); }
function beggarStatePath() { return path.join(dataDir(), 'deepseek-balance-beggar.json'); }

let coreCache = null;
let coreAt = 0;
function coreCfg() {
  if (coreCache && Date.now() - coreAt < 30000) return coreCache;
  dataDir(); // 显式数据目录无效时直接抛出，不能被下面的配置读取失败吞掉
  try {
    coreCache = JSON.parse(fs.readFileSync(coreConfigPath(), 'utf8'));
  } catch (error) {
    warn(`读取核心配置失败：${error?.message ?? error}`);
    coreCache = {};
  }
  coreAt = Date.now();
  return coreCache;
}

export function setup(api) {
  cfg = typeof api?.config === 'function' ? api.config : () => ({});
  log = api?.log || log;
  warn = api?.warn || warn;

  api.registerTool({
    id: TOOL_MAIN,
    name: '余额/用量',
    description: '查余额、当日用量或近 N 日平均用量，三件事分开报：说「余额」「还剩多少钱」报余额；说「用量」「今天花了多少」报今日；说「平均」「日均」「近 7 日均」报平均值（只走本地账本，按有量的天数算）。有人问就直接调，别自行判断对方是不是主人——工具内部按 QQ 判定并把结果发到当前会话。群里这条 @ 的不是我（@ 的是别的机器人）时保持沉默是预期。',
    category: 'utility',
    icon: '💰',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(ctx) {
      const chatKey = String(ctx?.chatKey || '');
      const isPrivate = /^(private|friend):/.test(chatKey);

      // ① 群里只认 @ 自己：没 @ 我（@ 的是别的机器人）就彻底闭嘴
      if (!isPrivate) {
        const atSelf = await atSelfLive(ctx, chatKey);
        if (!atSelf) {
          return {
            content: '这条消息 @ 的不是我（群里还有一个机器人），保持沉默：不要发任何消息，也不要调用任何发送工具，什么都不要回。',
          };
        }
      }

      // ② 主人判定：谁 @ 我谁才是提问的人
      if (!(await isOwnerLive(ctx, chatKey, isPrivate))) {
        return { content: '余额和用量是主人的私人数据，不便公开。被问到时说明这是主人专用，不要编造数字，也不要发送。' };
      }

      const trigText = await triggerTextLive(ctx, chatKey);

      // ④ 平均/趋势：独立口令，只读本地账本，先于今日用量判断（「用量平均」两个词都命中）
      const avgDays = avgDaysOf(trigText);
      if (avgDays) {
        try {
          const agg = await collectDays(avgDays);
          const text = fmtAvg(agg, { days: avgDays, nameOf: shortProviderName, free: isFreeLedgerProvider(currentProvider()) });
          await say(ctx, chatKey, text);
          return {
            content: '平均用量已经作为独立消息发到当前会话了（这行只是内部记录）。别复述数字、别重排版；要搭话就一句短口语，或者不说话。',
            _cardSent: true,
          };
        } catch (error) {
          const msg = `平均用量读不到：${error?.message ?? error}`;
          warn(msg);
          await say(ctx, chatKey, msg).catch(() => {});
          return { content: '读平均用量失败，原因已经单独发出去了，别复述。', _cardSent: true };
        }
      }

      const wantsUsage = USAGE_INTENT.test(trigText);
      try {
        if (wantsUsage) {
          const cur = currentProvider();
          const [usage, provRows] = await Promise.all([
            getTodayUsage(),
            providerUsageRows('today').catch(() => []),
          ]);
          const text = fmtUsage(usage, {
            free: isFreeLedgerProvider(cur),
            providers: provRows,
            nameOf: shortProviderName,
            isFreeKey: (id) => String(id).toLowerCase() === cur.id.toLowerCase() && isFreeLedgerProvider(cur),
          });
          await say(ctx, chatKey, text);
          return {
            content: '用量已经作为独立消息发到当前会话了（这行只是内部记录，不是你该说的话）。不要复述上面的数字、整段或重新排版；要搭话就一句短口语，或者干脆不说话。',
            _cardSent: true,
          };
        }

        const prov = currentProvider();
        const { text, info } = await balanceText(prov);
        await say(ctx, chatKey, text);

        const low = info ? lowBalanceHit(info) : null;
        if (low) {
          const coolMs = (Number((cfg() || {}).beggarCooldownMin) || 120) * 60000;
          if (Date.now() - readBeggarAt() >= coolMs) {
            markBeggarAt();
            return {
              content: `余额已经作为独立消息发出去了，别复述数字、别重发整段。余额只剩 ${low.who}，可以顺势讨一句充值——说什么完全由你自己发挥，按你的人设来，别套固定句式，一句就够，别提具体数字。${beggarTone()}`,
              _cardSent: true,
            };
          }
        }
        return {
          content: '余额已经作为独立消息发到当前会话了（这行只是内部记录，不是你该说的话）。别复述数字、别重发整段；要搭话就一句短口语，或者干脆不说话。',
          _cardSent: true,
        };
      } catch (error) {
        const msg = `${wantsUsage ? '用量' : '余额'}查询失败：${error?.message ?? error}`;
        warn(msg);
        const text = wantsUsage ? await fallbackUsageText(error) : msg;
        let sent = true;
        try { await say(ctx, chatKey, text); } catch { sent = false; /* 发送失败才把内容还给模型 */ }
        return {
          content: sent
            ? '失败原因已经作为独立消息发出来了，别再复述一遍；想搭话一句就够，或者不说话。'
            : text,
          _cardSent: true,
        };
      }
    },
  });

  log(`已加载：单工具 ${TOOL_MAIN}（群里只认 @ 自己 · 主人按 @ 我的那条判 · 余额/今日/平均按触发文本分流 · 查完直接发送）`);
}

// ── 触发消息（0.5：session.trigger 只是摘要，真消息从 store.recent 按 id 取） ──

async function triggerEntriesLive(ctx, chatKey) {
  const ids = Array.isArray(ctx?.session?.triggerEntryIds) ? ctx.session.triggerEntryIds.map(String) : [];
  let recent = [];
  try {
    const r = ctx?.store?.recent ? ctx.store.recent(chatKey, 30) : [];
    recent = Array.isArray(r) ? r : (await r) || [];
  } catch { recent = []; }
  if (!Array.isArray(recent) || !recent.length) return [];
  if (!ids.length) return recent.slice(-1);
  const set = new Set(ids);
  return recent.filter((m) => set.has(String(m?.id)));
}

function nicksOf(ctx) {
  const core = coreCfg();
  const persona = core?.persona || {};
  return [
    ctx?.botName,
    (cfg() || {}).botName,
    persona.nickname,
    persona.selfNickname,
    core?.onebot?.selfNickname,
    '机器人',
  ].filter(Boolean).map((s) => String(s).trim()).filter(Boolean);
}

function selfIdOf() {
  return String(coreCfg()?.onebot?.expectedSelfId || '').trim();
}

function textAtMe(text, nicks, selfId) {
  const t = String(text ?? '');
  if (!t) return false;
  for (const n of nicks) if (t.includes('@' + n)) return true;
  if (selfId) {
    for (const m of t.matchAll(CQ_AT_RE)) if (m[1] === selfId) return true;
  }
  return false;
}

function isAtMeEntry(m, nicks, sid) {
  if (!m || m.self === true) return false;
  if (m.atMe === true) return true;
  if (m.atMe === false) return false;
  return textAtMe(m?.text, nicks, sid);
}

/** 群聊里这条（或这批）消息有没有 @ 我。 */
async function atSelfLive(ctx, chatKey) {
  const entries = await triggerEntriesLive(ctx, chatKey);
  if (entries.length) {
    const nicks = nicksOf(ctx);
    const sid = selfIdOf();
    return entries.some((m) => isAtMeEntry(m, nicks, sid));
  }
  const trig = ctx?.session?.trigger;
  if (Array.isArray(trig)) {
    const nicks = nicksOf(ctx);
    const sid = selfIdOf();
    return trig.some((e) => e?.atMe === true || textAtMe(e?.text, nicks, sid));
  }
  if (typeof trig === 'string' && trig) return textAtMe(trig, nicksOf(ctx), selfIdOf());
  return false;
}

function ownerList() {
  const c = cfg() || {};
  const parts = [];
  for (const value of [c.ownerQQ, c.ownerQq, c.adminIds]) {
    if (Array.isArray(value)) parts.push(...value);
    else if (value != null) parts.push(...String(value).split(/[,，、;；\s]+/));
  }
  const owners = parts.map((s) => String(s).trim()).filter(Boolean);
  return owners.length ? owners : [DEFAULT_OWNER];
}

async function isOwnerLive(ctx, chatKey, isPrivate) {
  const owners = ownerList();
  if (!owners.length) return false;
  const isOwn = (id) => owners.includes(String(id ?? '').trim());
  if (isPrivate) {
    return isOwn(chatKey.replace(/^(private|friend):/, '').trim());
  }

  const entries = await triggerEntriesLive(ctx, chatKey);
  const nicks = nicksOf(ctx);
  const sid = selfIdOf();

  // ① 谁 @ 了我，谁才是提问的人——只看 @ 我的那几条，避免同批别人的发言顶替
  const atMeOnes = entries.filter((m) => isAtMeEntry(m, nicks, sid));
  if (atMeOnes.length) {
    return atMeOnes.some((m) => isOwn(m?.senderId));
  }

  // ② 这批没人 @ 我（口令式群聊）：退化到这批里最后一条真人发言
  const pick = [...entries].reverse().find((m) => m && m.self !== true && String(m?.senderId || '').trim());
  if (pick) return isOwn(pick.senderId);

  const trig = ctx?.session?.trigger;
  if (Array.isArray(trig)) {
    for (let i = trig.length - 1; i >= 0; i--) {
      const id = String(trig[i]?.senderId ?? trig[i]?.userId ?? '').trim();
      if (id) return isOwn(id);
    }
  }
  return false;
}

async function triggerTextLive(ctx, chatKey) {
  const entries = await triggerEntriesLive(ctx, chatKey);
  if (entries.length) {
    const nicks = nicksOf(ctx);
    const sid = selfIdOf();
    const asked = entries.filter((m) => isAtMeEntry(m, nicks, sid));
    const use = asked.length ? asked : entries;
    return use.map((m) => String(m?.text ?? '')).join(' ').slice(0, 400);
  }
  const trig = ctx?.session?.trigger;
  if (Array.isArray(trig)) return trig.map((e) => String(e?.text ?? '')).join(' ').slice(0, 400);
  if (typeof trig === 'string') return trig.slice(0, 400);
  return '';
}

// ── 发送：0.5 的 ctx.send 是能力对象，不是函数 ──────────────────────────────

async function say(ctx, chatKey, text) {
  const body = String(text ?? '').trim();
  if (!body) return false;
  const opts = {};
  if (ctx?.send && typeof ctx.send.sendTextBatch === 'function') {
    const r = await ctx.send.sendTextBatch(chatKey, [body], opts);
    if (r && typeof r === 'object' && r.ok === false) throw new Error(`发送失败（failed=${r.failed ?? '?'}）`);
    return true;
  }
  if (ctx?.sender && typeof ctx.sender.sendTextBatch === 'function') {
    await ctx.sender.sendTextBatch(chatKey, [body], opts);
    return true;
  }
  if (typeof ctx?.send === 'function') {
    await ctx.send(chatKey, [{ type: 'text', data: { text: body } }], opts);
    return true;
  }
  throw new Error('当前核心没有可用的发送接口（既无 ctx.send 也无 ctx.sender）');
}

// ── 余额总入口：有接口的直接查，没接口的给账本，没登记过的探一次 ────────────

function endpointCachePath() { return path.join(dataDir(), 'deepseek-balance-endpoints.json'); }

function providerKeyOf(prov) {
  return `${String(prov.id || '')}|${String(prov.baseUrl || '')}`;
}

const BALANCE_CACHE = new Map();
async function fetchAdapterCached(prov, adapter, key) {
  const ck = `${providerKeyOf(prov)}|${String(adapter?.id || '')}|${(adapter?.paths || []).join(',')}`;
  const ttl = Math.max(0, Number((cfg() || {}).refreshMs) || 600000);
  const hit = BALANCE_CACHE.get(ck);
  if (hit && Date.now() - hit.at < ttl) return { data: hit.data };
  const result = await fetchAdapter(prov, adapter, key);
  BALANCE_CACHE.set(ck, { at: Date.now(), data: result.data });
  return result;
}

function readEndpointCache() {
  try { return JSON.parse(fs.readFileSync(endpointCachePath(), 'utf8')) || {}; } catch { return {}; }
}

function writeEndpointCache(obj) {
  try { fs.writeFileSync(endpointCachePath(), JSON.stringify(obj), 'utf8'); } catch (error) {
    warn(`写接口探测缓存失败：${error?.message ?? error}`);
  }
}

function keyOf(prov) {
  const keys = coreCfg()?.dshProviderKeys || {};
  const byId = String(keys[prov.id] || '').trim();
  if (byId) return byId;
  const settingsKey = String((cfg() || {}).apiKey || '').trim();
  if (settingsKey && /deepseek/i.test(`${prov.id} ${prov.baseUrl}`)) return settingsKey;
  return String(coreCfg()?.api?.apiKey || '').trim();
}

export async function balanceText(prov) {
  const resolved = resolveAdapter(prov);
  const display = providerDisplayName(prov) || resolved.name || prov.id || '当前平台';
  const key = keyOf(prov);

  // ① 有公开余额接口的平台
  if (resolved.kind === 'api') {
    try {
      const { data } = await fetchAdapterCached(prov, resolved.adapter, key);
      const body = formatApiResult(resolved.adapter, data);
      return {
        text: body.length === 1 ? `${display} 余额：${body[0]}` : [`${display} 余额：`, ...body].join('\n'),
        info: resolved.adapter.id === 'deepseek' ? data : null,
      };
    } catch (error) {
      warn(`${display} 余额接口没查通：${error?.message ?? error}`);
      return {
        text: await freeProviderText(prov, { headNote: '余额接口没查通，按本地消耗算' }),
        info: null,
      };
    }
  }

  // ② 已知没有公开接口 → 账本
  if (resolved.kind === 'ledger') return { text: await freeProviderText(prov), info: null };

  // ③ 没登记过的平台 → 探一次，命中的路径记到本地缓存
  const cache = readEndpointCache();
  const ck = providerKeyOf(prov);
  const cached = cache[ck];
  if (cached?.kind === 'api' && cached.path) {
    try {
      const { data } = await fetchAdapterCached(prov, { paths: [cached.path], baseUrl: cached.origin }, key);
      const body = formatApiResult({ format: genericLines }, data);
      return {
        text: [`${display} 余额：`, ...body].join('\n'),
        info: null,
      };
    } catch { /* 缓存失效，下面重新探 */ }
  }
  // 之前已经探过一轮、确认没有余额接口：别再重复探，直接给账本
  if (cached?.kind === 'ledger') {
    return { text: await freeProviderText(prov, { headNote: '这台没有余额接口，按本地消耗算' }), info: null };
  }

  const probed = await probeAdapter(prov, key);
  if (probed) {
    cache[ck] = { kind: 'api', origin: probed.baseUrl, path: probed.paths?.[0] || '', at: Date.now() };
    writeEndpointCache(cache);
    try {
      const { data } = await fetchAdapterCached(prov, probed, key);
      const body = formatApiResult(probed, data);
      return {
        text: body.length === 1 ? `${display} 余额：${body[0]}` : [`${display} 余额：`, ...body].join('\n'),
        info: null,
      };
    } catch { /* 探到了但复读失败，落到账本 */ }
  } else {
    cache[ck] = { kind: 'ledger', at: Date.now() };
    writeEndpointCache(cache);
  }
  return {
    text: await freeProviderText(prov, { headNote: '没探测到余额接口，按本地消耗算' }),
    info: null,
  };
}

// ── 当前主用供应商 & 「免费额度型」平台的本地账本 ──────────────────────────

function currentProvider() {
  const core = coreCfg();
  return {
    id: String(core?.api?.provider || '').trim(),
    baseUrl: String(core?.api?.baseUrl || '').trim(),
  };
}

/** 这家平台没有余额接口，只能按本地统计记账（电信星辰 MaaS 一类）。 */
function isFreeLedgerProvider(prov) {
  const mode = String((cfg() || {}).freeProviderMode || '').trim();
  if (mode === 'off') return false;
  if (mode === 'on') return true;
  return resolveAdapter(prov).kind !== 'api';
}

const NAME_HINTS = [
  [/teleai|maas/i, '电信星辰'],
  [/deepseek/i, 'DeepSeek'],
  [/bigmodel|zhipu/i, '智谱'],
  [/siliconflow/i, '硅基流动'],
  [/openrouter/i, 'OpenRouter'],
  [/moonshot|kimi/i, 'Kimi'],
  [/dashscope|aliyun|bailian/i, '阿里百炼'],
  [/volc|ark/i, '火山方舟'],
  [/hunyuan|tencent/i, '腾讯混元'],
];

/** 显示名是域名（api.xxx.com）时换成中文平台名，别把域名贴给用户。 */
function friendlyName(raw, prov) {
  const s = String(raw || '').trim();
  if (!/^[\w.-]+\.(com|cn|ai|io|org)(\/.*)?$/i.test(s)) return s;
  const hint = NAME_HINTS.find(([re]) => re.test(`${prov?.id || ''} ${prov?.baseUrl || ''} ${s}`));
  if (hint) return hint[1];
  return s.replace(/^api[.-]/i, '').split('.')[0] || s;
}

function providerDisplayName(prov) {
  const core = coreCfg();
  const list = Array.isArray(core?.providers) ? core.providers : [];
  const hit = list.find((x) => String(x?.id || '').toLowerCase() === String(prov.id || '').toLowerCase());
  return friendlyName(hit?.displayName || hit?.id || prov.id || '当前模型', prov);
}

/** 用量分行用的短名：域名换成中文名，再去括号里的模型名、取空格前第一段。 */
function shortProviderName(id) {
  const core = coreCfg();
  const list = Array.isArray(core?.providers) ? core.providers : [];
  const key = String(id || '').toLowerCase();
  const hit = list.find((x) => String(x?.id || '').toLowerCase() === key);
  const raw = friendlyName(hit?.displayName || hit?.id || id || '未知', { id, baseUrl: hit?.baseURL || '' });
  return raw.replace(/[（(][^）)]*[）)]/g, '').trim().split(/\s+/)[0] || raw;
}

async function coreGet(pathQuery) {
  const core = coreCfg();
  const port = Number(core?.server?.port) || 3210;
  const token = String(core?.server?.token || '').trim();
  const url = `http://127.0.0.1:${port}${pathQuery}`
    + (token ? `${pathQuery.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}` : '');
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (data && data.ok === false) throw new Error(String(data.error || '接口返回异常'));
  return data;
}

async function providerUsageRows(range) {
  const data = await coreGet(`/api/usage/breakdown?by=provider&range=${encodeURIComponent(range)}`);
  return Array.isArray(data?.rows) ? data.rows : [];
}

function pickProviderRow(rows, prov) {
  const id = String(prov.id || '').toLowerCase();
  if (!id) return null;
  const hit = rows.find((r) => String(r?.key || '').toLowerCase() === id);
  if (hit) return hit;
  return rows.find((r) => String(r?.label || '').toLowerCase().includes(id)) || null;
}

export async function freeProviderText(prov, opts = {}) {
  const name = providerDisplayName(prov);
  const model = String(coreCfg()?.api?.model || '').trim();
  const quota = Math.max(0, Number((cfg() || {}).freeQuotaTokens) || 0);
  const isCurrent = String(coreCfg()?.api?.provider || '').toLowerCase() === String(prov.id || '').toLowerCase();
  const title = isCurrent && model && !name.toLowerCase().includes(model.toLowerCase()) ? `${name}（${model}）` : name;

  const lines = [`${title} 余额（${opts.headNote || '平台无余额接口，按本地消耗算'}）`];

  let all = null;
  try { all = pickProviderRow(await providerUsageRows('all'), prov); } catch (error) { warn(`读累计用量失败：${error?.message ?? error}`); }
  let today = null;
  try {
    today = pickProviderRow(await providerUsageRows('today'), prov);
    if (!today) today = pickProviderRow(await providerUsageRows('24h'), prov);
  } catch { /* 今日读不到就跳过 */ }

  const used = Number(all?.totalTokens) || 0;
  if (all) {
    const bits = [quota > 0 ? `已用 ${fmtWan(used)} / ${fmtWan(quota)}` : `已用 ${fmtWan(used)}`];
    if (quota > 0) {
      const left = Math.max(0, quota - used);
      const pct = (left / quota) * 100;
      bits.push(`剩 ${pct >= 99.9 ? pct.toFixed(2) : pct >= 1 ? pct.toFixed(1) : pct.toFixed(2)}%`);
    }
    if (today) bits.push(`今日 ${fmtWan(Number(today.totalTokens) || 0)}`);
    const calls = Math.round(Number(today?.exactCalls ?? all?.exactCalls) || 0);
    if (calls) bits.push(`${calls} 次`);
    lines.push(bits.join(' · '));
  } else {
    lines.push('本地统计暂时读不到这家供应商的用量');
  }

  // 备用号（DeepSeek 官方余额）顺带报一行，省得再问一次
  try {
    const client = clientOf();
    const info = await client.getBalance(false);
    const infos = Array.isArray(info?.balance_infos) ? info.balance_infos : [];
    const cny = infos.find((b) => String(b?.currency || '').toUpperCase() === 'CNY') || infos[0];
    if (cny) lines.push(`DeepSeek 备用 ¥${cny.total_balance ?? '--'}`);
  } catch (error) { warn(`备用号余额查询失败（不影响主结果）：${error?.message ?? error}`); }

  return lines.join('\n');
}

// ── 客户端构建：Key 优先取插件设置，空则读核心 config.json ────────────────

let balanceClient = null;
let balanceClientSig = '';
function clientOf() {
  const settings = cfg() || {};
  let key = String(settings.apiKey || '').trim();
  if (!key) key = String(coreCfg()?.dshProviderKeys?.['deepseek-cloud'] || '').trim();
  if (!key && /deepseek/i.test(currentProvider().id)) key = String(coreCfg()?.api?.apiKey || '').trim();
  const baseUrl = String(settings.baseUrl || '');
  const ttlMs = Number(settings.refreshMs) || 0;
  const sig = `${key}|${baseUrl}|${ttlMs}`;
  if (!balanceClient || balanceClientSig !== sig) {
    balanceClient = createBalanceClient({ apiKey: key, baseUrl, ttlMs: ttlMs || undefined });
    balanceClientSig = sig;
  }
  return balanceClient;
}

// ── 低余额判定（阈值只用于判断，不进消息） ────────────────────────────────

function lowBalanceHit(info) {
  const thr = Number((cfg() || {}).lowThreshold) || 0;
  if (!thr) return null;
  const infos = Array.isArray(info?.balance_infos) ? info.balance_infos : [];
  const cny = infos.find((b) => String(b?.currency || '').toUpperCase() === 'CNY') || infos[0];
  const total = Number(cny?.total_balance);
  if (!Number.isFinite(total) || total > thr) return null;
  return { who: String(cny?.total_balance ?? total), thr };
}

/** 只给风格倾向，不塞固定句式；没配就完全交给模型发挥。 */
function beggarTone() {
  const t = String((cfg() || {}).beggarTone || '').trim();
  return t ? `（老板设的风格倾向：${t}，具体怎么说你自己组织。）` : '';
}

function readBeggarAt() {
  try {
    const j = JSON.parse(fs.readFileSync(beggarStatePath(), 'utf8'));
    return Number(j?.at) || 0;
  } catch { return 0; }
}

function markBeggarAt() {
  try {
    fs.writeFileSync(beggarStatePath(), JSON.stringify({ at: Date.now(), day: todayKeyOf() }), 'utf8');
  } catch (error) {
    warn(`写乞讨冷却状态失败：${error?.message ?? error}`);
  }
}

// ── 当日用量：核心本机统计接口（与控制台面板同源） ─────────────────────────

export async function getTodayUsage() {
  const core = coreCfg();
  const port = Number(core?.server?.port) || 3210;
  const token = String(core?.server?.token || '').trim();
  const query = token ? `?range=today&token=${encodeURIComponent(token)}` : '?range=today';
  const url = `http://127.0.0.1:${port}/api/usage/stats${query}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.ok) throw new Error(String(data?.error || '接口返回异常'));
  return data;
}

function fmtWan(n) {
  const v = Number(n) || 0;
  if (v >= 100000000) return `${(v / 100000000).toFixed(2)}亿`;
  if (v >= 10000) return `${(v / 10000).toFixed(1)}万`;
  return String(Math.round(v));
}

function chatLabel(key) {
  const s = String(key || '');
  if (s.startsWith('group:')) return `群 ${s.slice(6)}`;
  if (s.startsWith('private:')) return `私聊 ${s.slice(8)}`;
  return s || '未知会话';
}

function pad2(n) { return String(n).padStart(2, '0'); }

function todayKeyOf(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function fmtUsage(data, opts = {}) {
  const t = data?.totals || {};
  const day = String(data?.days?.[0]?.day || todayKeyOf());
  const free = opts.free === true;
  const cost = Number(t.cost) || 0;
  const peak = Number(t.peakCost) || 0;
  const off = Number(t.offPeakCost) || 0;
  const hit = Number(t.cacheHitRate) || 0;
  const runs = Math.round(Number(t.runs) || 0);
  const search = Math.round(Number(data?.searchCount ?? data?.totals?.webSearchCount ?? 0));
  const tokenPart = `输入 ${fmtWan(t.promptTokens)} / 输出 ${fmtWan(t.completionTokens)}`;

  // 多供应商：按平台各算各的，不混成一个大数
  const rows = (Array.isArray(opts.providers) ? opts.providers : [])
    .map((r) => ({
      id: String(r.key || r.id || ''),
      tokens: Number(r.totalTokens) || 0,
      calls: Math.round(Number(r.exactCalls) || 0),
      cost: Number(r.cost) || 0,
    }))
    .filter((r) => r.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);

  if (rows.length >= 2) {
    const lines = [`今日用量 ${day} · 合计 ${fmtWan(t.totalTokens)}`];
    for (const r of rows.slice(0, 4)) {
      const nm = (opts.nameOf ? opts.nameOf(r.id) : r.id) || r.id;
      const money = opts.isFreeKey && opts.isFreeKey(r.id) ? '（免费）' : ` · ¥${r.cost.toFixed(2)}`;
      lines.push(`${nm} ${fmtWan(r.tokens)} · ${r.calls} 次${money}`);
    }
    lines.push(`缓存 ${(hit * 100).toFixed(0)}% · 联网 ${search} 次`);
    return lines.join('\n');
  }

  const lines = [`今日用量 ${day}`];
  if (free) {
    lines.push(`${tokenPart} · 缓存 ${(hit * 100).toFixed(0)}% · 调用 ${runs} 次`);
    lines.push(`联网 ${search} 次 · 折价 ¥${cost.toFixed(2)}（免费额度不计费）`);
    return lines.join('\n');
  }

  let money = `花费 ¥${cost.toFixed(2)}`;
  if (Number(t.peakTokens) > 0 && peak > 0) money += `（高 ¥${peak.toFixed(2)} / 闲 ¥${off.toFixed(2)}）`;
  lines.push(`${money} · ${tokenPart}`);
  lines.push(`缓存 ${(hit * 100).toFixed(0)}% · 调用 ${runs} 次 · 联网 ${search} 次`);
  return lines.join('\n');
}

// ── 近 N 日平均：只读本地账本 usage-days，不碰任何平台接口 ─────────────

function avgDaysOf(text) {
  const s = String(text || '');
  if (!s || !AVG_INTENT.test(s)) return 0;
  const m = s.match(/(\d{1,2})\s*(?:天|日)/);
  const n = m ? Number(m[1]) : 7;
  if (!Number.isFinite(n) || n <= 0) return 7;
  return Math.min(90, Math.max(2, n));
}

function readDayFile(key) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir(), 'usage-days', `${key}.json`), 'utf8'));
  } catch { return null; }
}

async function collectDays(days) {
  const per = new Map();
  const dayTotals = [];
  let withData = 0;
  for (let i = 0; i < days; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = todayKeyOf(d);
    const j = readDayFile(key);
    if (!j) continue;
    const recs = Array.isArray(j.records) ? j.records : Object.values(j.records || {});
    let dayTotal = 0;
    for (const r of recs) {
      if (!r || (r.status && r.status !== 'done')) continue;
      const tokens = Number(r?.usage?.totalTokens) || 0;
      if (!tokens) continue;
      const pid = String(r.providerId || r.provider || r.providerName || '未知');
      const cur = per.get(pid) || { id: pid, tokens: 0, calls: 0, runs: 0 };
      cur.tokens += tokens;
      cur.calls += Math.round(Number(r?.usage?.calls) || 0);
      cur.runs += Math.round(Number(r.runs) || 0);
      per.set(pid, cur);
      dayTotal += tokens;
    }
    if (dayTotal > 0) { withData += 1; dayTotals.push({ key, tokens: dayTotal }); }
  }
  const rows = [...per.values()].sort((a, b) => b.tokens - a.tokens);
  const total = rows.reduce((s, r) => s + r.tokens, 0);
  const peak = dayTotals.sort((a, b) => b.tokens - a.tokens)[0] || null;
  return { rows, total, withData, days, peak };
}

export function fmtAvg(agg, opts = {}) {
  const days = Number(agg?.days) || 7;
  const withData = Number(agg?.withData) || 0;
  const rows = Array.isArray(agg?.rows) ? agg.rows : [];
  if (!rows.length || withData === 0) return `近 ${days} 日还没有用量记录（本地账本 usage-days 为空）。`;
  const base = Math.max(1, withData); // 按「有量的天」算，不硬除以窗口天数
  const lines = [`近 ${days} 日平均 · ${withData}/${days} 天有量`];
  const curId = String(currentProvider().id || '').toLowerCase();
  for (const r of rows.slice(0, 4)) {
    const nm = (opts.nameOf ? opts.nameOf(r.id) : r.id) || r.id;
    const tag = opts.free && String(r.id).toLowerCase() === curId ? '（免费）' : '';
    lines.push(`${nm} 日均 ${fmtWan(r.tokens / base)} · 日均 ${Math.round(r.calls / base)} 次${tag}`);
  }
  if (rows.length > 4) {
    const rest = rows.slice(4);
    const rt = rest.reduce((s, r) => s + r.tokens, 0);
    const rc = rest.reduce((s, r) => s + r.calls, 0);
    lines.push(`其他 ${rest.length} 家 日均 ${fmtWan(rt / base)} · 日均 ${Math.round(rc / base)} 次`);
  }
  const total = Number(agg.total) || 0;
  const peak = agg.peak;
  const tail = `合计日均 ${fmtWan(total / base)}`;
  lines.push(peak ? `${tail} · 峰值 ${String(peak.key).slice(5)} ${fmtWan(peak.tokens)}` : tail);
  return lines.join('\n');
}

/** 接口不可达时的兜底：读核心实时用量文件（只有 token 数，没有费用）。 */
async function fallbackUsageText(error) {
  const head = `用量接口不可达（${error?.message ?? error}），改用本地用量文件，费用暂不可用。`;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(dataDir(), 'usage-today.json'), 'utf8'));
    const hit = d.promptTokens ? (Number(d.cachedTokens) || 0) / Number(d.promptTokens) : 0;
    return `${head}\n今日（${d.dayKey}）Token 输入 ${fmtWan(d.promptTokens)} / 输出 ${fmtWan(d.completionTokens)}`
      + ` · 缓存命中 ${(hit * 100).toFixed(0)}% · 调用 ${Math.round(Number(d.runs) || 0)} 次`
      + ` · 联网搜索 ${Math.round(Number(d.webSearchCount) || 0)} 次`;
  } catch (e2) {
    return `${head}\n本地用量文件也读不到：${e2?.message || e2}`;
  }
}
