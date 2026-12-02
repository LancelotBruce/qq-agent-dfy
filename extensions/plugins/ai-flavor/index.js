// 去 AI 味（ai-flavor）—— 拦截提示 + 草稿改写
//
// 思路来自「不能纯禁，禁的同时要给可替换语料」：
//   1. before-llm-messages：把「禁写清单 + 现成说法」塞进系统提示，且每次随机抽样，
//      避免固定的几条语料自己又变成新的八股；
//   2. after-response：模型已经写出来的草稿里如果还蹦出八股句，直接替换成语料库里的说法，
//      这一步是真正意义上的「拦截」，不依赖模型自觉。
//
// 两道都不碰宿主核心，只挂钩子；关掉设置里的开关即完全不生效。

import { CORPUS, TAG_HINT } from './corpus.js';

const PLUGIN_ID = 'ai-flavor';

let ctxRef = null;
const stats = { injected: 0, rewrites: 0, bannedHits: 0, lastAt: 0, lastChanges: [], samplesUsed: 0 };

function settings() {
  try { return ctxRef?.config?.all?.() ?? {}; } catch { return {}; }
}

/** 逗号/分号/换行 都能当分隔符。 */
function splitList(raw) {
  const out = [];
  for (const item of String(raw ?? '').split(/[,，、;；\n]+/)) {
    const v = item.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * 把设置里的自定义内容并进语料库。
 * extraBanned：一行一条，只进禁写清单（不改写，避免误删正文）。
 * extraSay：一行 `标签|说法1,说法2`，往对应标签的语料里追加；标签不存在就新建。
 */
function buildCorpus(cfg) {
  const rows = CORPUS.map((row) => {
    // banned 支持两种写法：纯字符串（整类共用 say），或 { text, say } 逐句指定替换。
    // 后者的用处：同一类里语义其实分好几摊（"记下了""评价重不重""质疑真假"），
    // 共用替换池会串味，逐句给才不出「这话说得不轻 → 行吧，你有理」这种反义改写。
    const pairs = [];
    for (const item of row.banned ?? []) {
      if (typeof item === 'string') {
        if (item.trim()) pairs.push({ phrase: item, say: null });
      } else if (item && typeof item.text === 'string' && item.text.trim()) {
        pairs.push({ phrase: item.text, say: Array.isArray(item.say) && item.say.length ? [...item.say] : null });
      }
    }
    return { tag: row.tag, pairs, banned: pairs.map((pair) => pair.phrase), say: [...(row.say ?? [])] };
  });
  const bannedOnly = splitList(cfg?.extraBanned);

  for (const line of String(cfg?.extraSay ?? '').split(/\n+/)) {
    const text = line.trim();
    if (!text || !text.includes('|')) continue;
    const [tagRaw, sayRaw] = text.split('|');
    const tag = tagRaw.trim();
    const says = splitList(sayRaw);
    if (!tag || !says.length) continue;
    let row = rows.find((item) => item.tag === tag);
    if (!row) { row = { tag, pairs: [], banned: [], say: [], custom: true }; rows.push(row); }
    for (const say of says) if (!row.say.includes(say)) row.say.push(say);
  }
  return { rows, bannedOnly };
}

function pickFew(list, count, used) {
  const pool = list.filter((item) => !used.has(item));
  const source = pool.length ? pool : list;
  const out = [];
  // 上限要在循环前算定：source 每轮 splice 后长度会缩，取一次就从 2 变 1，
  // 循环条件里的 source.length 跟着缩，池子只有两条的类永远只能抽出 1 条。
  const limit = Math.min(count, source.length);
  for (let i = 0; i < limit; i++) {
    const idx = Math.floor(Math.random() * source.length);
    const value = source.splice(idx, 1)[0];
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

/**
 * 每轮默认只注入这几类。依据是真实聊天记录（data-v05/messages 34899 条、
 * bot 自己 15283 条）的实际命中：表态承诺 39 次、算账腔 8 次、称重腔 4 次、
 * 客服腔 1 次，其余 9 类一次都没出现过。
 * 改写仍然用全库（rewriteText 不看这个），这里只决定提示词里展示哪些类。
 * 设 "injectTags": "*" 可恢复全类展示。
 */
const DEFAULT_INJECT_TAGS = ['表态承诺', '算账腔', '称重腔', '客服腔'];

function buildDirective(cfg, rows, bannedOnly) {
  const perTag = Math.max(1, Math.min(4, Number(cfg?.samplePerTag) || 2));
  const onlyTags = splitList(cfg?.injectTags);
  const tags = onlyTags.includes('*') ? null : (onlyTags.length ? onlyTags : DEFAULT_INJECT_TAGS);
  const used = new Set();
  const lines = ['【说人话·参考】字数照角色卡：闲聊一行一两句、1-15 字，讨论不受限；不写括号注释。少用直白的肯定否定，也别拿「这话 / 这事 / 我……」起头，给对方的发言称重、记账。下面是同类意思的现成说法，照着挑，别复述原句。'];
  const banned = [];
  const sampleLines = [];

  // 用户自己加的禁句排在最前：那一格是"临时抓到的漏网之鱼"，优先级高于内置语料，
  // 否则类目一多就会被下面的 slice 截掉（出现过加了却没进提示词的情况）。
  for (const phrase of bannedOnly) banned.push(phrase);

  for (const row of rows) {
    // 不在展示名单、也不是用户自己新建的类，就跳过：禁用句和语料都不写进提示词。
    // 库本身还在，改写照常能命中——只是不再每轮花 token 提醒它。
    if (tags && !tags.includes(row.tag) && !row.custom) continue;
    if (row.banned.length) banned.push(row.banned.slice(0, 3).join(' / '));
    if (row.say.length) {
      const picked = pickFew(row.say, perTag, used);
      if (picked.length) {
        picked.forEach((item) => used.add(item));
        const hint = TAG_HINT[row.tag] ? `（${TAG_HINT[row.tag]}）` : '';
        sampleLines.push(`· ${row.tag}${hint} → ${picked.join(' / ')}`);
      }
    }
  }

  if (banned.length) lines.push(`这些句式一律不许出现：${banned.slice(0, 24).join('；')}。`);
  if (sampleLines.length) {
    lines.push('要表达同类意思就从下面挑，换着用，别老用同一句：');
    lines.push(...sampleLines);
  }
  const text = lines.join('\n');
  stats.samplesUsed = used.size;
  if (text.length <= 1200) return text;
  // 超长时按整行裁，不切半句：以前 slice(0,1200) 会留下「· 对比转折（解释、澄清、转」
  // 这种半截解释，白占 token 还容易被模型当指令读。
  const kept = [];
  let len = 0;
  for (const line of lines) {
    if (len + line.length + 1 > 1200) break;
    kept.push(line);
    len += line.length + 1;
  }
  return kept.join('\n');
}

/** 把草稿里的八股句换成语料。返回 { text, changes }。 */
function rewriteText(raw, rows, bannedOnly) {
  let text = String(raw ?? '');
  const used = new Set();
  const changes = [];

  // 不能按类目顺序从左到右扫：短句会先把长句咬掉一半。
  // 例如「这话我记下了」里有「我记下了」，先命中短的就剩「这话 + 这条我收下」这种残句；
  // 「账还没清呢」也会被「账还没清」留下一个「呢」。所以所有短语先汇到一起，按长度降序再匹配。
  const pairs = [];
  for (const row of rows) {
    for (const pair of row.pairs ?? []) {
      if (!pair.phrase || pair.phrase.length < 3) continue;
      const say = pair.say && pair.say.length ? pair.say : row.say;
      if (!say || !say.length) continue; // 没有替换说法就不动正文
      pairs.push({ phrase: pair.phrase, say });
    }
  }
  pairs.sort((a, b) => b.phrase.length - a.phrase.length);

  // 只换「独立成句」的短语：前后必须是标点、空白或消息边界。
  // 句中夹在别的词里的（「这视频」+「我记下了」、「记下了」+「没用」）硬换会吐病句，
  // 实测「这事我记下了 → 这事这话我服」「记下了没用 → 嗯，有道理没用」。
  // 这类宁可留着八股并告警，也不产出残句——所以句中命中只记录，不动正文。
  // 引号、括号包起来的也算独立成句：「我记下了」/（我记下了）在群里就是引用原话，
  // 之前只放行右引号、不认左引号，这类全被判成"句中夹带"漏掉了。
  // 开口和闭合必须成对放：只加「（」不加「)」，半角括号 (狗头) 这种照样漏。
  const BLOCK_CHAR = /[^\s，。！？、；：,.!?;:）】」』》"'’”“‘…—（「『《【〈()〉\-]/;
  const blocked = [];
  for (const { phrase, say } of pairs) {
    let from = 0;
    // 扫到没有为止。原来卡 8 次是怕死循环，代价是同一条消息刷 10 遍「记下了」时
    // 后两遍静默漏网、连告警都没有——刷屏重复恰恰是八股最高发的场景。
    // from 每次都会前进（短语 ≥3 字、候选非空），必然终止。
    while (true) {
      const at = text.indexOf(phrase, from);
      if (at < 0) break;
      const before = at > 0 ? text[at - 1] : '';
      const after = text[at + phrase.length] ?? '';
      if ((before && BLOCK_CHAR.test(before)) || (after && BLOCK_CHAR.test(after))) {
        blocked.push(phrase); // 句中夹带：跳过这一处，继续往后找独立出现的
        from = at + 1;
        continue;
      }
      const pool = say.filter((item) => !used.has(item));
      let options = pool.length ? pool : say;
      // 别和紧邻的前一个分句撞成「行，行」：先看一眼前一句，能换就换个不一样的说法
      const prevSeg = text.slice(0, at).split(/[，。！？、；：,.!?;:\s]/).filter(Boolean).pop() ?? '';
      if (options.length > 1 && prevSeg) {
        const alt = options.filter((item) => item !== prevSeg);
        if (alt.length) options = alt;
      }
      const candidate = options[Math.floor(Math.random() * options.length)];
      if (!candidate) break;
      // 按位置切片替换：不再用 text.replace(phrase, …)，那会替换第一个出现处，
      // 和这里扫描到的位置可能不是同一个。
      text = text.slice(0, at) + candidate + text.slice(at + phrase.length);
      used.add(candidate);
      changes.push(`${phrase} → ${candidate}`);
      from = at + candidate.length;
    }
  }
  const bannedHits = [];
  for (const phrase of new Set(blocked)) {
    // 句中夹带、没能整句换掉的，也算命中：进告警，不进 changes（正文没动）
    bannedHits.push(phrase);
  }
  for (const phrase of bannedOnly) {
    // 没有替换语的（账本这类名词）只计命中，不硬删也不改 changes：
    // changes 现在只装「真换掉了的」，调用方据此判断正文有没有变。
    if (phrase && text.includes(phrase)) bannedHits.push(phrase);
  }
  return { text, changes, bannedHits };
}

/**
 * before-llm-messages：把风格指令挂到「当前这一轮 user 消息」末尾。
 *
 * 缓存稳定性：这段是每轮随机抽样的（buildDirective 里 Math.random 选语料），
 * 以前追加在 system 尾部，等于每轮都给 system 造一个新尾巴，前缀缓存在 system
 * 结尾处断掉，后面的 user/历史全部重算。user 消息本来就每轮都变，挂在这里零成本，
 * 措辞、抽样逻辑、@ 后的兜底拦截都不改，只换挂载位置。
 */
function injectStyle(payload = {}) {
  const cfg = settings();
  if (cfg.enabled === false || cfg.inject === false) return;
  const messages = payload?.messages;
  if (!Array.isArray(messages) || !messages.length) return;
  const { rows, bannedOnly } = buildCorpus(cfg);
  const directive = buildDirective(cfg, rows, bannedOnly);
  if (!directive) return;
  try {
    const MARK = '【说人话·参考】';
    let userIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i] && messages[i].role === 'user') { userIndex = i; break; }
    }
    let done = false;
    if (userIndex >= 0) {
      const target = messages[userIndex];
      const parts = Array.isArray(target.content) ? target.content : null;
      if (parts && parts.length) {
        // 多模态（图片/文件）轮：这里以前是直接 return，整轮连禁写清单都不挂，
        // 群里一有图就是漏拦窗口（「账本」那类词就是在这段时间没人管的）。
        // 改成在这条消息的 content 数组末尾补一个 text 块：语义仍是「挂在当前 user 消息尾部」，
        // 不动历史消息、不额外破前缀缓存。
        const marked = parts.some((part) => part && part.type === 'text' && typeof part.text === 'string' && part.text.includes(MARK));
        if (marked) return; // 已经注过了，别叠加
        const tail = parts[parts.length - 1];
        if (tail && tail.type === 'text' && typeof tail.text === 'string') {
          messages[userIndex] = { ...target, content: [...parts.slice(0, -1), { ...tail, text: `${tail.text.trimEnd()}\n\n${directive}` }] };
        } else {
          messages[userIndex] = { ...target, content: [...parts, { type: 'text', text: directive }] };
        }
        done = true;
      } else if (!target.content || typeof target.content === 'string') {
        const content = typeof target.content === 'string' ? target.content : '';
        if (content.includes(MARK)) return; // 已经注过了，别叠加
        messages[userIndex] = { ...target, content: `${content.trimEnd()}\n\n${directive}` };
        done = true;
      }
      // 其余富内容形态（对象而非数组）不硬插，落到下面的 system 兜底
    }
    if (!done) {
      // 没有可挂的 user 文本（极少数路径）：退回 system 兜底，保证指令一定进得去
      const sysIndex = messages.findIndex((message) => message && message.role === 'system');
      if (sysIndex >= 0) {
        const target = messages[sysIndex];
        const content = typeof target.content === 'string' ? target.content : '';
        if (content.includes(MARK)) return;
        messages[sysIndex] = { ...target, content: `${content}\n\n${directive}` };
      } else {
        messages.unshift({ role: 'system', content: directive });
      }
    }
    stats.injected += 1;
    stats.lastAt = Date.now();
    if (cfg.verbose === true) ctxRef?.log?.info?.(`[ai-flavor] 已注入风格指令（${stats.samplesUsed} 条语料）`);
  } catch (error) {
    ctxRef?.log?.warn?.(`[ai-flavor] 注入失败：${error?.message ?? error}`);
  }
}

/** after-response：草稿里还有八股句就当场换掉。 */
function rewriteDraft(payload = {}) {
  const cfg = settings();
  if (cfg.enabled === false || cfg.rewrite === false) return;
  const message = payload?.response?.message;
  if (!message || typeof message.content !== 'string' || !message.content.trim()) return;
  // 带工具调用的一轮内容通常是空的或过渡句，改了没意义，也怕影响工具解析
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) return;
  try {
    const { rows, bannedOnly } = buildCorpus(cfg);
    const { text, changes, bannedHits } = rewriteText(message.content, rows, bannedOnly);
    if (!changes.length && !bannedHits.length) return;
    if (changes.length) {
      message.content = text;
      stats.rewrites += changes.length;
      stats.lastChanges = changes.slice(-8);
    }
    stats.lastAt = Date.now();
    if (bannedHits.length) {
      stats.bannedHits += bannedHits.length;
      // 命中但没换：要么没有替身（账本/台账这类名词），要么是句中夹带、硬换会吐残句。
      // 打 warn 是为了下次看到「又在说八股」时，能分清是注入没进去，还是上下文示范太强。
      ctxRef?.log?.warn?.(`[ai-flavor] 禁写词仍在草稿：${bannedHits.slice(0, 6).join('、')}（未替换）`);
    }
    if (changes.length) ctxRef?.log?.info?.(`[ai-flavor] 改写 ${changes.length} 处：${changes.slice(0, 4).join('；')}`);
  } catch (error) {
    ctxRef?.log?.warn?.(`[ai-flavor] 改写失败：${error?.message ?? error}`);
  }
}

export const hooks = {
  'before-llm-messages': injectStyle,
  'after-response': rewriteDraft,
};

export function setup(ctx) {
  ctxRef = ctx;
  const cfg = settings();
  ctx?.log?.info?.(`[ai-flavor] 已挂载（注入=${cfg.inject !== false} 改写=${cfg.rewrite !== false} 语料 ${CORPUS.length} 类）`);
  ctx?.lifecycle?.onStop?.(() => { ctxRef = null; });
}

/** 自测/排查用：不启插件也能单独跑一遍改写。 */
export const internals = { buildCorpus, buildDirective, rewriteText, injectStyle, stats };

/**
 * 供 core-tools 的发送入口调用（flavor-bridge）。
 * 0.5 的真实消息走 send_message 工具，所以必须在这里拦一道，after-response 只是兜底。
 * 返回同长度数组；没有任何改动时原样返回。
 *
 * 不变量：corpus.js 里的 say 不许是另一条 banned。草稿侧已经改过的句子会再过这里一遍，
 * 一旦替换语本身命中禁令，就会二次改写（同一个梗被换两次，越换越走样），
 * 而且 stats.rewrites 会重复计数。加语料时守住这条，就不用额外带"已改写"标记。
 */
export function rewriteOutgoingTexts(texts, settingsOverride) {
  const cfg = { ...(settingsOverride ?? settings()) };
  if (cfg.enabled === false || cfg.rewrite === false) return texts;
  const { rows, bannedOnly } = buildCorpus(cfg);
  const out = [];
  let total = 0;
  for (const text of Array.isArray(texts) ? texts : []) {
    if (typeof text !== 'string' || !text.trim()) { out.push(text); continue; }
    const { text: rewritten, changes, bannedHits } = rewriteText(text, rows, bannedOnly);
    out.push(rewritten);
    if (bannedHits.length) {
      stats.bannedHits += bannedHits.length;
      ctxRef?.log?.warn?.(`[ai-flavor] 发送前禁写词仍在：${bannedHits.slice(0, 6).join('、')}（未替换，已放行）`);
    }
    if (changes.length) {
      total += changes.length;
      if (ctxRef) ctxRef?.log?.info?.(`[ai-flavor] 发送前改写 ${changes.length} 处：${changes.slice(0, 4).join('；')}`);
    }
  }
  if (total) { stats.rewrites += total; stats.lastAt = Date.now(); }
  return out;
}
