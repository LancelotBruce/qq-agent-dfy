// O1 空承诺守卫（2026-12-20）
//
// 问题：模型在正文里写「@张三 你来说说」，却忘了给 send_message 填 atUserId。
// OneBot 的 at 段只由 atUserId 生成（send.js:211），正文里的 "@张三" 只是普通文字，
// 对方收不到任何提醒 —— 这就是「嘴上喊人实际没@」。
//
// 这里做的是**发送前拦截**，不改正文、不猜号：
//   1. 只在没有 atUserId 时才检查；
//   2. 只用「本轮真正说话的人」和「人物关系表」建名字→QQ 索引，不在里面的名字一律不管；
//   3. 名字必须唯一命中一个号才拦（同名不同号就放弃，宁可不拦也不能 @错人）；
//   4. 拦下时不发送，把正确的号告诉模型，让它带上 atUserId 重发同一条。
//
// 故意不做的事：不自动改 args、不自动补 at、不删正文里的 "@称呼"。
// 自动补 at 会让正文出现「@张三 @张三」的双重 @，而删正文是在改模型的话，风险更高。

/** 正文里的 @称呼。@ 后面到空白或标点为止，最多 20 字（昵称长度上限）。 */
const AT_RE = /[@＠]([^\s@＠，。！？、,.!?:：;；'"“”‘’()（）[\]【】<>《》|\\/]{1,20})/g;

/** 名字 → QQ 集合。只收两处可信来源：本轮对话参与者、人物关系表。 */
export function buildNameIndex(entries = [], relations = []) {
  const index = new Map();
  const add = (name, id) => {
    const key = String(name ?? '').trim();
    const qq = String(id ?? '').trim();
    // 纯数字才算号；'self'、undefined、空串都跳过。
    if (!key || !/^\d{5,12}$/.test(qq)) return;
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(qq);
  };
  for (const m of Array.isArray(entries) ? entries : []) {
    if (!m || m.self || m.recalled) continue;
    // m.senderName 是渲染用的昵称（prompt.js 用 m.senderName），sender 是老字段。
    add(m.senderName ?? m.sender, m.senderId);
  }
  for (const r of Array.isArray(relations) ? relations : []) {
    if (!r) continue;
    add(r.label, r.id);
    // 关系表常把身份写在 note 里，label 可能是「老张（班长）」这种，额外收一遍括号前的主体。
    const bare = String(r.label ?? '').split(/[（(]/)[0].trim();
    if (bare && bare !== String(r.label ?? '').trim()) add(bare, r.id);
  }
  return index;
}

/**
 * 找出「正文 @了、却没填 atUserId」的名字。
 * @returns {Array<{name:string, qq:string}>} 空数组表示没问题（或无法唯一确定，不拦）
 */
export function findUngroundedMentions(texts, atUserId, index) {
  if (atUserId != null && String(atUserId).trim() !== '') return [];
  if (!index || typeof index.get !== 'function') return [];
  const list = Array.isArray(texts) ? texts : [texts];
  const found = new Map();
  for (const text of list) {
    if (typeof text !== 'string' || !text.includes('@') && !text.includes('＠')) continue;
    for (const match of text.matchAll(AT_RE)) {
      const name = String(match[1] ?? '').trim();
      if (!name || found.has(name)) continue;
      const ids = index.get(name);
      // 唯一命中才拦：同名多号、查无此人，都放行（宁可不拦，不可 @ 错人）。
      if (ids && ids.size === 1) found.set(name, [...ids][0]);
    }
  }
  return [...found].map(([name, qq]) => ({ name, qq }));
}

/**
 * 给模型看的纠正语。要求它带上 atUserId 重发，并明确正文不用改。
 * 注意：tool 结果会被 clipToolResult 截到 200 字，这里必须短。
 */
export function buildMentionHint(mentions) {
  const pairs = mentions.slice(0, 3).map((m) => `${m.name}=${m.qq}`).join('、');
  const names = mentions.slice(0, 3).map((m) => `@${m.name}`).join('、');
  return `没发出：正文里的 ${names} 只是文字，没填 atUserId 对方收不到提醒。`
    + `请重新调用 send_message，正文照原样，atUserId 填 ${pairs}。不想提醒就删掉 @ 再发。`;
}

/**
 * 模型偶发幻觉语法 `[at:123456789]` / `【at：123456789】`。
 * 代码里从来没有这个语法（2026-12-20 全库实测仅 1 例：23:45「爸下午睡过午觉」那条），
 * 是模型自己编的——它以为这样写就能 @ 到人，实际会被当成普通文字发进群，@ 完全失效。
 *
 * 但里面的号是**明确的**，不需要任何猜测，比 `@昵称` 更可靠。
 * 所以这里不拦、不要求重写：直接认它的号，并把伪语法从正文里剥掉。
 * 只在恰好一个号时接管；多个号不敢猜对应关系，交回正常路径。
 */
const AT_MARKER_RE = /[\[【]\s*at\s*[:：]\s*(\d{5,12})\s*[\]】]/gi;

export function extractAtMarkers(texts) {
  const list = Array.isArray(texts) ? texts : [texts];
  const ids = [];
  const cleaned = list.map((text) => {
    if (typeof text !== 'string') return text;
    return text.replace(AT_MARKER_RE, (_all, id) => { ids.push(String(id)); return ''; });
  });
  return { ids: [...new Set(ids)], texts: Array.isArray(texts) ? cleaned : cleaned[0] };
}
