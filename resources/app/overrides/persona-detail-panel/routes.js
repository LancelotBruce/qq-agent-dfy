// 人设细节库管理面板 —— 0.5 组合层桥接
//
// 背景：0.4 的 persona-detail 靠 api.registerPluginRoutes() 自注册 13 条
// /api/persona-detail/* 路由（含 admin.html 管理页）。0.5 不再给插件这条通道，
// 官方替代是 overrides/ 组合层里的「路由贡献」。这个层不重写任何业务逻辑：
// 直接加载扩展运行时快照里的同一份技能模块，把技能自己的路由表挂到宿主作用域，
// 档案读写、备份、待确认队列、查询统计全部沿用技能自身实现，行为与 0.4 一致。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { APP_ROOT, resolveDataDir } from '../../src/kernel/env.js';

const SKILL = 'persona-detail';
const ROUTES = [
  ['GET', '/api/persona-detail/ui'],
  ['GET', '/api/persona-detail/bridge.js'],
  ['GET', '/api/persona-detail/panel.js'],
  ['GET', '/api/persona-detail/entries'],
  ['POST', '/api/persona-detail/entries'],
  ['POST', '/api/persona-detail/delete'],
  ['POST', '/api/persona-detail/import'],
  ['GET', '/api/persona-detail/staging'],
  ['POST', '/api/persona-detail/staging'],
  ['GET', '/api/persona-detail/export'],
  ['GET', '/api/persona-detail/backups'],
  ['POST', '/api/persona-detail/backups'],
  ['POST', '/api/persona-detail/restore'],
  ['GET', '/api/persona-detail/queries'],
  ['GET', '/api/persona-detail/simulate'],
];

const reqBodies = new WeakMap();
let pending = null;
// 挂载失败后冷却，避免用户连点刷新时每个请求都重跑一遍全目录扫描
let failedAt = 0;
const COOLDOWN_MS = 5000;

function sendJson(res, status, payload) {
  if (!res || res.writableEnded) return;
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-cache',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function dataRoots() {
  const roots = [];
  try { roots.push(resolveDataDir()); } catch { /* 取不到环境就只看安装根 */ }
  try {
    const installRoot = path.resolve(APP_ROOT, '..', '..');
    for (const name of fs.readdirSync(installRoot)) {
      if (/^data(?:-\d+)?$/i.test(name)) roots.push(path.join(installRoot, name));
    }
  } catch { /* 目录读不到忽略 */ }
  return [...new Set(roots)];
}

/** 找一份含 persona-detail 的新鲜副本 + src 垫片的运行时快照。
 *  注意：别的插件快照里 persona-detail 只是到 extensions 的 junction，从那里 import
 *  会被 Node 解析回 extensions 真实路径，导致 ../../src 解析失败——必须挑真副本。
 *
 *  性能：extension-cache 会累积上千份解包目录，逐个 statSync 排序要几秒，
 *  面板首个请求就得干等。这里改成「先读上次成功的路径，校验还在就直接用」，
 *  缓存失效才退回全目录遍历（不再排序，命中即返回）。 */
const CACHE_FILE = (() => {
  // 取真正装着 extension-cache 的那个数据根（本机是 data-v05，
  // resolveDataDir 默认会拼成 <install>/data，指不到这里）。
  try {
    const roots = dataRoots();
    const root = roots.find((item) => {
      try { return fs.existsSync(path.join(item, 'extension-cache')); } catch { return false; }
    }) || roots.find((item) => {
      try { return fs.existsSync(item); } catch { return false; }
    });
    return root ? path.join(root, 'overrides-cache', 'persona-detail-entry.json') : null;
  } catch { return null; }
})();

function validSnapshot(entry) {
  if (!entry) return false;
  try {
    const configShim = path.join(path.dirname(entry), '..', '..', 'src', 'config.js');
    if (!fs.existsSync(entry) || !fs.existsSync(configShim)) return false;
    // 关键：junction 解开后必须仍落在 extension-cache 内。
    // 若解析成 extensions\skills\persona-detail\index.js，里面的 ../../src 就不存在了。
    const real = fs.realpathSync(entry);
    return real.includes(`${path.sep}extension-cache${path.sep}`);
  } catch { return false; }
}

function readEntryCache() {
  if (!CACHE_FILE) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    const entry = String(raw?.entry ?? '');
    return validSnapshot(entry) ? entry : null;
  } catch { return null; }
}

function writeEntryCache(entry) {
  if (!CACHE_FILE) return;
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ entry, at: Date.now() }), 'utf8');
  } catch { /* 缓存写不进去只影响下次启动速度，不报错 */ }
}

function pickFromDir(cache, name) {
  const skillDir = path.join(cache, name, 'app', 'skills', SKILL);
  const entry = path.join(skillDir, 'index.js');
  const configShim = path.join(cache, name, 'app', 'src', 'config.js');
  try {
    if (fs.lstatSync(skillDir).isSymbolicLink()) return null;
    if (!fs.existsSync(entry) || !fs.existsSync(configShim)) return null;
    const real = fs.realpathSync(entry);
    if (!real.startsWith(cache + path.sep)) return null; // 指向缓存外的 junction 副本，跳过
    return entry;
  } catch { return null; }
}

/** 候选顺序：上次成功的缓存 → 最近解包的 40 份（mtime 降序）。
 *  注意：宿主只 bind 它自己加载的那份快照，别的副本 import 后 src/config.js
 *  会抛「兼容模块尚未绑定」。所以这里给出一串候选，让 buildRoutes 逐个试错筛掉。 */
function findSkillCandidates() {
  const list = [];
  const push = (entry) => { if (entry && !list.includes(entry)) list.push(entry); };
  push(readEntryCache());
  for (const root of dataRoots()) {
    const cache = path.join(root, 'extension-cache');
    let names = [];
    try {
      names = fs.readdirSync(cache, { withFileTypes: true })
        .filter((item) => item.isDirectory())
        .map((item) => item.name);
    } catch { continue; }
    // 先只看最近解包的 12 份（当前实例的真副本一定在里面），代价十几毫秒
    let recent = [];
    try {
      recent = names
        .map((name) => {
          try { return { name, at: fs.statSync(path.join(cache, name)).mtimeMs }; } catch { return null; }
        })
        .filter(Boolean)
        .sort((a, b) => b.at - a.at)
        .slice(0, 12)
        .map((item) => item.name);
    } catch { recent = []; }
    for (const name of recent) push(pickFromDir(cache, name));
  }
  return list;
}

async function buildRoutes() {
  const candidates = findSkillCandidates();
  if (!candidates.length) throw new Error(`在 extension-cache 里找不到 ${SKILL} 的运行时快照`);
  const rejects = [];
  for (const entry of candidates) {
    try {
      const module = await import(pathToFileURL(entry).href);
      const internals = module?.internals;
      if (!internals || typeof internals.registerHttpRoutes !== 'function') {
        throw new Error('技能模块未导出 registerHttpRoutes（检查 index.js 的 internals 段）');
      }
      let getConfig = null;
      try {
        const configModule = await import(pathToFileURL(path.join(path.dirname(entry), '..', '..', 'src', 'config.js')).href);
        getConfig = typeof configModule?.getConfig === 'function' ? configModule.getConfig : null;
      } catch { /* 配置垫片不可用时按空配置走 storeDir.hint 兜底 */ }

      const collected = [];
      internals.setApi({
        config: () => {
          try { return getConfig?.()?.skills?.[SKILL]?.settings ?? {}; } catch { return {}; }
        },
        json: (res, status, payload) => sendJson(res, status, payload),
        readBody: async (req) => reqBodies.get(req) ?? {},
        registerPluginRoutes: (id, routes) => {
          collected.push(...(Array.isArray(routes) ? routes : []));
          return { registered: collected.length, id };
        },
      });
      internals.registerHttpRoutes();
      if (!collected.length) throw new Error('技能没有产出管理路由');
      writeEntryCache(entry);
      return collected;
    } catch (error) {
      rejects.push(String(error?.message || error));
    }
  }
  throw new Error(`没有可用的运行时快照（试了 ${candidates.length} 份）：${rejects.slice(0, 3).join('；')}`);
}

function routes() {
  if (pending) return pending;
  if (failedAt && Date.now() - failedAt < COOLDOWN_MS) {
    return Promise.reject(new Error('管理接口挂载失败，稍后自动重试'));
  }
  pending = buildRoutes();
  pending.catch(() => { pending = null; failedAt = Date.now(); });
  return pending;
}

export function register(scopedHttp) {
  for (const [method, pattern] of ROUTES) {
    scopedHttp.route(method, pattern, async ({ req, res, params, body }) => {
      reqBodies.set(req, body ?? {});
      let list;
      try { list = await routes(); }
      catch (error) {
        return sendJson(res, 503, { ok: false, error: `人设细节库管理接口未就绪：${String(error?.message || error)}` });
      }
      const record = list.find((item) => String(item.method).toUpperCase() === method && item.pattern === pattern);
      if (!record) return sendJson(res, 503, { ok: false, error: `技能未注册该路由：${method} ${pattern}` });
      return record.handler({ req, res, params });
    });
  }
  // 后台预热：宿主刚开时技能可能还没 bind 自己的副本，失败了隔几秒再试。
  // 这样用户打开面板时路由已经就位，不用等首访现场构建。
  const warm = (attempt = 0) => {
    routes().catch(() => {
      if (attempt < 3) setTimeout(() => warm(attempt + 1), 3000 * (attempt + 1));
    });
  };
  warm();
}
