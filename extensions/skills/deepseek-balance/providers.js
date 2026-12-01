// 各家平台的余额适配器。
//
// 现实情况：只有少数平台给了公开的余额接口，绝大多数（尤其国内 MaaS）只在
// 网页控制台能看余额。所以这里分三类：
//   api    —— 有公开接口，直接查
//   ledger —— 已知没有余额接口，走本地账本（按供应商统计 token）
//   unknown—— 平台没登记过，按通用路径探测一次，命中就记住，不命中走账本

/** 数字归一：字符串里带 ¥ / $ / 千分位也能转。 */
export function num(v) {
  if (typeof v === 'number') return v;
  const s = String(v ?? '').replace(/[,\s¥$元]/g, '');
  if (!s) return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function money(v, unit = '') {
  const n = num(v);
  return Number.isFinite(n) ? `${unit}${n.toFixed(2)}` : String(v ?? '--');
}

const BALANCE_KEY = /(balance|credit|remain|left|available|quota|voucher|cash|recharge|used|usage|consume|arrear|grant)/i;

/**
 * 通用取值：从接口返回里挑「像余额」的字段，最多 6 条。
 * 平台各写各的字段名，硬编码不过来，这里只做兜底展示。
 */
export function genericLines(data, max = 6) {
  const out = [];
  const walk = (node, depth) => {
    if (!node || depth > 3 || out.length >= max) return;
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    if (typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (out.length >= max) return;
      if (v !== null && typeof v === 'object') { walk(v, depth + 1); continue; }
      if (!BALANCE_KEY.test(k)) continue;
      if (typeof v !== 'number' && typeof v !== 'string') continue;
      if (v === '' || v === '--') continue;
      out.push(`${k} = ${v}`);
    }
  };
  walk(data, 0);
  return out.length ? out : ['（接口返回里没找到余额字段）'];
}

/** 已知平台登记表。match 命中的第一项生效。 */
export const ADAPTERS = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    match: /deepseek/i,
    baseUrl: 'https://api.deepseek.com',
    paths: ['/user/balance', '/v1/user/balance'],
    unit: '¥',
    format(data) {
      const infos = Array.isArray(data?.balance_infos) ? data.balance_infos : [];
      if (!infos.length) return ['（接口没返回余额明细）'];
      return infos.map((b) => `${b.currency || 'CNY'} 总额 ${money(b.total_balance, '¥')}`
        + `（充值 ${money(b.topped_up_balance, '¥')} / 赠送 ${money(b.granted_balance, '¥')}）`);
    },
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    match: /siliconflow/i,
    baseUrl: 'https://api.siliconflow.cn/v1',
    paths: ['/v1/user/info', '/user/info'],
    unit: '¥',
    format(data) {
      const d = data?.data ?? data ?? {};
      const parts = [];
      if (d.totalBalance != null) parts.push(`总余额 ¥${money(d.totalBalance)}`);
      if (d.balance != null) parts.push(`余额 ¥${money(d.balance)}`);
      if (d.chargeBalance != null) parts.push(`充值余额 ¥${money(d.chargeBalance)}`);
      return parts.length ? [parts.join(' · ')] : genericLines(d);
    },
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    match: /openrouter/i,
    baseUrl: 'https://openrouter.ai/api/v1',
    paths: ['/credits', '/v1/credits'],
    unit: '$',
    format(data) {
      const d = data?.data ?? data ?? {};
      const total = num(d.total_credits);
      const used = num(d.total_usage);
      const lines = [];
      if (Number.isFinite(total) && Number.isFinite(used)) lines.push(`可用额度 $${(total - used).toFixed(2)}`);
      if (Number.isFinite(total)) lines.push(`累计充值 $${total.toFixed(2)}`);
      if (Number.isFinite(used)) lines.push(`已用 $${used.toFixed(2)}`);
      return lines.length ? lines : genericLines(d);
    },
  },
  {
    id: 'moonshot',
    name: 'Kimi / Moonshot',
    match: /moonshot|kimi/i,
    baseUrl: 'https://api.moonshot.cn/v1',
    paths: ['/users/me/balance', '/v1/users/me/balance'],
    unit: '¥',
    format(data) {
      const d = data?.data ?? data ?? {};
      const lines = [];
      if (d.available_balance != null) lines.push(`可用 ¥${money(d.available_balance)}`);
      if (d.voucher_balance != null) lines.push(`代金券 ¥${money(d.voucher_balance)}`);
      if (d.cash_balance != null) lines.push(`现金 ¥${money(d.cash_balance)}`);
      return lines.length ? lines : genericLines(d);
    },
  },
];

/** 已知「没有公开余额接口」的平台：直接走账本，不去撞接口。 */
export const LEDGER_ONLY = [
  { id: 'teleai', match: /teleai|maas|星辰|电信/i, name: '电信星辰 MaaS' },
  { id: 'bigmodel', match: /bigmodel|zhipu|智谱|glm/i, name: '智谱 GLM' },
  { id: 'dashscope', match: /dashscope|aliyun|百炼|通义/i, name: '阿里云百炼' },
  { id: 'ark', match: /ark|volc|火山|豆包/i, name: '火山方舟' },
  { id: 'hunyuan', match: /hunyuan|tencent|混元/i, name: '腾讯混元' },
  { id: 'openai', match: /openai|\bopenai\b|azure/i, name: 'OpenAI' },
  { id: 'anthropic', match: /anthropic|claude/i, name: 'Anthropic' },
  { id: 'gemini', match: /gemini|google/i, name: 'Gemini' },
  { id: 'ollama', match: /ollama|local/i, name: '本地模型' },
];

/** 未知平台按这些路径探一遍，命中就记住。 */
export const PROBE_PATHS = [
  '/user/balance',
  '/user/info',
  '/credits',
  '/users/me/balance',
  '/balance',
  '/account/balance',
  '/me',
  '/quota',
];

function normalizeBase(baseUrl) {
  const s = String(baseUrl || '').trim().replace(/\/+$/, '');
  return s;
}

/** 从 baseUrl 里拿 origin，给路径拼接用。 */
function originOf(baseUrl) {
  try { return new URL(baseUrl).origin; } catch { return ''; }
}

/**
 * 判断当前供应商该用哪种方式查余额。
 * @returns {{kind:'api'|'ledger'|'unknown', adapter?:object, name:string}}
 */
export function resolveAdapter(prov) {
  const key = `${prov.id || ''} ${prov.baseUrl || ''} ${prov.model || ''}`;
  const api = ADAPTERS.find((a) => a.match.test(key));
  if (api) return { kind: 'api', adapter: api, name: api.name };
  const ledger = LEDGER_ONLY.find((a) => a.match.test(key));
  if (ledger) return { kind: 'ledger', name: ledger.name };
  return { kind: 'unknown', name: prov.id || '当前平台' };
}

/** 调余额接口，拿到原始 JSON。 */
export async function fetchBalance(url, key, timeoutMs = 12000) {
  const run = (method) => fetch(url, {
    method,
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  let res = await run('GET');
  if (res.status === 405 || res.status === 400) res = await run('POST');
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`HTTP ${res.status}${text ? `：${text.slice(0, 160)}` : ''}`);
  try { return JSON.parse(text); } catch { throw new Error(`返回不是 JSON：${text.slice(0, 120)}`); }
}

/** 依次试候选路径，返回第一个通的。 */
export async function fetchAdapter(prov, adapter, key, timeoutMs = 10000) {
  const configured = String(prov.baseUrl || '').trim();
  const origin = originOf(configured) || originOf(adapter.baseUrl || '');
  if (!origin) throw new Error('没有可用的接口地址');
  if (!key) throw new Error('没有可用的 API Key');
  let lastError = null;
  for (const p of adapter.paths || [adapter.path]) {
    try {
      const data = await fetchBalance(`${origin}${p}`, key, timeoutMs);
      return { data, path: p, origin };
    } catch (error) { lastError = error; }
  }
  throw lastError || new Error('所有候选路径都不通');
}

/** 未知平台探测：按候选路径挨个试，返回第一个能解析出余额字段的。 */
export async function probeAdapter(prov, key, timeoutMs = 4000) {
  const baseUrl = normalizeBase(prov.baseUrl) || 'https://api.openai.com/v1';
  const origin = originOf(baseUrl);
  if (!key || !origin) return null;
  for (const p of PROBE_PATHS) {
    const url = `${origin}${p}`;
    try {
      const data = await fetchBalance(url, key, timeoutMs);
      const lines = genericLines(data, 3);
      if (lines.length && !/没找到/.test(lines[0])) {
        return { id: prov.id || 'probe', name: prov.id || '当前平台', baseUrl: origin, paths: [p], format: (d) => genericLines(d), unit: '' };
      }
    } catch { /* 这个路径不行就下一个 */ }
  }
  return null;
}

/** 给一个平台做完整余额文案（接口可用时）。 */
export function formatApiResult(adapter, data, extraLines = []) {
  const body = typeof adapter.format === 'function' ? adapter.format(data) : genericLines(data);
  return [...body, ...extraLines];
}




