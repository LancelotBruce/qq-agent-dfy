// web-tools：4 个联网工具（web_search / web_fetch / search_images / lookup_slang，全部经 safe-fetch 逐跳校验）。
// 默认搜索服务随插件注册和撤销，网络只走公共 HTTP 门。
import { createWebSearch, createImageSearch, normalizeImageResults } from './service.js';

export default {
  setup(ctx) {
    const cfg = () => ctx.capability('host.config').get();
    ctx.registerCapability('web.search', createWebSearch({ cfg, http: ctx.http, log: ctx.log }), { default: true });
    ctx.registerCapability('web.images', createImageSearch({ cfg, http: ctx.http }), { default: true });
    const K = { cfg, get webSearch() { return ctx.capability('web.search'); } };

    // T-19 web_search
    ctx.registerTool({
      id: 'web_search', name: '联网搜索', category: 'web', icon: '🔍', requiresSearch: true,
      description: '联网搜索（默认 Bing），返回相关网页标题、真实链接和摘要。需要实时信息或核实事实时使用；对关键结果继续用 web_fetch 读正文，摘要本身不是结论。',
      params: { type: 'object', properties: { query: { type: 'string', description: '简短、具体的核心关键词，保留人名、产品、术语及版本号；不要照抄整段聊天。可用 site:example.com 限定站点，双引号限定完整短语。不同问题分别搜索。' } }, required: ['query'] },
      scopes: ['net.outbound'],
      execute: async (args, context) => {
        const q = String(args.query ?? '').trim();
        if (!q) return { ok: false, error: '搜索关键词不能为空' };
        try {
          const res = await K.webSearch.search(q, { signal: context?.signal });
          return { ok: true, result: res };
        } catch (err) {
          return { ok: false, error: `搜索失败：${err?.message ?? err}` };
        }
      },
    });

    // T-20 web_fetch（≤2 万字符）
    ctx.registerTool({
      id: 'web_fetch', name: '读网页', category: 'web', icon: '📄', requiresSearch: true,
      description: '只读抓取网页正文（≤2 万字符）。',
      params: { type: 'object', properties: { url: { type: 'string', description: '网页地址' } }, required: ['url'] },
      scopes: ['net.outbound'],
      execute: async (args, context) => {
        const url = String(args.url ?? '').trim();
        if (!url) return { ok: false, error: 'url 不能为空' };
        try {
          const res = await K.webSearch.fetchPage(url, { signal: context?.signal });
          return { ok: true, result: res };
        } catch (err) {
          return { ok: false, error: `抓取失败：${err?.message ?? err}` };
        }
      },
    });

    // T-27 search_images（配 send_image）
    ctx.registerTool({
      id: 'search_images', name: '搜图片', category: 'web', icon: '🔎', requiresSearch: true, requiresVision: false,
      description: '搜网图并给出能直接发的图片直链（配合 send_image）。',
      params: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          limit: { type: 'number', description: '条数（默认 8，最多 12）' },
        },
        required: ['query'],
      },
      scopes: ['net.outbound'],
      execute: async (args, context) => {
        const q = String(args.query ?? '').trim();
        if (!q) return { ok: false, error: 'query 不能为空' };
        const limit = Math.min(12, Math.max(1, Number(args.limit) || 8));
        try {
          const provider = ctx.capability('web.images');
          if (typeof provider?.search !== 'function') throw new Error('图搜能力未就绪');
          // The public SDK exposes this provider object, not a registry epoch.
          // Reject a completion if the selected object or search method changed.
          const search = provider.search;
          const result = await search.call(provider, q, { limit, signal: context?.signal });
          if (context?.signal?.aborted) throw context.signal.reason ?? new Error('图搜已中止');
          const current = ctx.capability('web.images');
          if (current !== provider || current?.search !== search) throw new Error('图搜提供者已切换，旧结果已丢弃');
          if (!result || !Array.isArray(result.results)) throw new Error('图搜提供者返回格式不正确');
          return { ok: true, result: { ...result, query: q, results: normalizeImageResults(result.results, limit), note: result.note ?? '用 send_image 发送；先 preview=true 预览更稳妥' } };
        } catch (error) {
          return { ok: false, error: '错误：' + (error?.message ?? error) };
        }
      },
    });

    // O16 lookup_slang：群内黑话/梗的联网兜底。
    // 本地「群内黑话」分类命中就轮不到这里；这条只管本地没命中时别再瞎猜、也别反问用户。
    ctx.registerTool({
      id: 'lookup_slang', name: '查梗/黑话', category: 'web', icon: '🫧', requiresSearch: true,
      description: '遇到不懂的群内用语、梗、缩写、外号时用：联网查它大概什么意思、从哪来的。'
        + '用法顺序：先查本地（recall_impression / search_archive 看群里有没有约定用法），本地没命中再来这里；'
        + '不要自己硬猜，也不要反问「什么意思」把话头推回去。'
        + '返回的是网上通行释义，不是本群约定：回答时用「我理解是…」的口径，别当事实陈述。',
      params: {
        type: 'object',
        properties: {
          term: { type: 'string', description: '要查的词，2~12 个字，只填词不要整句' },
          context: { type: 'string', description: '可选：群里出现它的那半句话，用来锁定义项' },
        },
        required: ['term'],
      },
      scopes: ['net.outbound'],
      execute: async (args, context) => {
        const term = String(args.term ?? '').trim().slice(0, 24);
        if (!term) return { ok: false, error: 'term 不能为空' };
        const hint = String(args.context ?? '').trim().slice(0, 40);
        const q = hint ? `${term} 什么意思 梗 ${hint}` : `${term} 什么意思 梗 出处`;
        try {
          const provider = ctx.capability('web.search');
          if (typeof provider?.search !== 'function') throw new Error('联网搜索能力未就绪');
          const search = provider.search;
          const res = await search.call(provider, q, { signal: context?.signal });
          if (context?.signal?.aborted) throw context.signal.reason ?? new Error('查梗已中止');
          const current = ctx.capability('web.search');
          if (current !== provider || current?.search !== search) throw new Error('搜索提供者已切换，旧结果已丢弃');
          const rows = (Array.isArray(res?.results) ? res.results : []).slice(0, 3).map((row) => ({
            标题: String(row?.title ?? '').slice(0, 60),
            摘要: String(row?.snippet ?? '').slice(0, 160),
            链接: row?.url,
          }));
          if (!rows.length) return { ok: true, result: { term, results: [], note: '网上也没查到：别硬编，顺着语境糊过去，或者直接问一句' } };
          return { ok: true, result: { term, results: rows, note: '网上通行释义，不是本群约定；按「我理解是…」的口径回' } };
        } catch (error) {
          return { ok: false, error: '查梗失败：' + (error?.message ?? error) };
        }
      },
    });
  },
};
