// 说话腔调词（style stopwords）：不进检索键。
//
// 背景：小时块的关键词是从高频词里机械抽的，模型返回的关键词也直接落盘。
// 「账本 / 台账 / 记小本本」这类词是语气和八股，不是可检索的实体；
// 一旦进了 keywords，同类历史就会被反复捞回上下文，等于每轮再示范一遍——
// 群记忆里那些「鱼尾一抽你那空账本就得散」就是这么越滚越多的。
// ai-flavor 那边已经把这一批列进禁写清单（extraBanned），记忆侧不该再用它们当检索入口。
//
// 只挡检索键，不改写正文：原始 messages 与 snippets 保持原样。

export const STYLE_STOP = new Set([
  '账本', '台账', '记账', '算账', '清算', '欠账', '赊账',
  '这笔账', '那笔账', '账还没清', '账清了', '账照算', '账先欠着',
  '记小本本', '记谁一笔', '记你一账',
  '我记下了', '记下了', '我得记着', '这话我记着'
]);

export function isStyleWord(value) {
  return STYLE_STOP.has(String(value ?? '').trim());
}

/** 一次性过滤一组关键词，保持顺序。 */
export function dropStyleWords(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((item) => !isStyleWord(item));
}
