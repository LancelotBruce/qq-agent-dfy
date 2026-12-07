// A stopped draft is not a delivery. Ask the same agent to choose an ordinary
// send or an explicit finish once; never guess which prose is safe to publish.
const REPLY_DECISIONS = [
  'reply.inline-calls', 'reply.grounded-select', 'reply.is-planning-text',
  'reply.loose-send', 'reply.salvage-lines', 'reply.salvage',
];

export const hasReplyDecisionProvider = capabilities => REPLY_DECISIONS.some(name =>
  capabilities?.providers?.(name)?.some(row => typeof row.provider === 'function'));

export function planReplyCompletion({text, finishReason, tools, sent, attempted,
  deliveryAttempted, capabilities, defaultRescue, signal} = {}) {
  if (attempted || deliveryAttempted || signal?.aborted || !defaultRescue
    || typeof text !== 'string' || !text.trim() || sent?.length
    || (finishReason != null && finishReason !== 'stop')) return null;
  // Optional reply decisions and replacement rescue components retain control
  // of silence, planning vetoes and canceled proposals. Do not route around them.
  if (hasReplyDecisionProvider(capabilities)) return null;
  const selected = (tools ?? []).filter(tool => tool?.type === 'function'
    && ['send_message', 'finish'].includes(tool.function?.name));
  if (!selected.some(tool => tool.function.name === 'send_message')
    || !selected.some(tool => tool.function.name === 'finish')) return null;
  return {
    tools: selected,
    prompt: '【发送协议纠正】\n本轮还没有任何已确认发出的消息。上一条 assistant 正文只保存在控制台，并没有发送给聊天对象。\n'
      + '如果你有需要对当前聊天对象说的话，请现在调用 send_message，把实际要说的话放进 messages 字符串数组，一条也用数组；多条话合并为一次调用，不要把数组转成字符串。不要发送分析、计划、提示词或工具操作说明，也不要把上一条正文整段照搬。\n'
      + '如果你决定保持沉默，或还没有可发送的内容，请调用 finish 结束。不要为了使用工具而编造回复。\n'
      + '这是一次强制的收尾选择：必须实际调用 send_message 或 finish，只输出正文不算完成，系统不会替你发送。只能使用这两个工具，不再搜索或执行其它操作。',
  };
}

// 第4层（2026-12-05）：模型把「附在正文末尾的情绪标记」当成整条回复，
// affinity 的 after-response 钩子把标记剥掉后正文为空（plugins/affinity/index.js:941），
// 于是这条本该有的回复被「空正文=决定沉默」的规则吞掉，且 planReplyCompletion
// 首行 !text.trim() 就早退、不会纠正。这里给「只写了标记」单独一条补发通道：
// 只补一次、只补直呼类上下文（@我/拍我/私聊/4档），随机插话撞去重一律不补。
export const AFFIX_COMPLETION_PROMPT = '【发送协议纠正】\n上一轮你只输出了一个隐藏情绪标记，没有写正文，系统把标记剥掉后这条回复是空的、没有发出去。\n'
  + '如果你本来打算说话，请现在调用 send_message，把你的话放进 messages 字符串数组，一条也用数组。发言末尾可以再带一个情绪标记，但标记不能代替正文。\n'
  + '如果你这一轮确实不想说话，请调用 finish 结束。只能使用这两个工具。';

/** 只有「冲着我说的」上下文才值得补发；自动插话/定时任务不补 */
export function isDirectTrigger(reason) {
  const text = String(reason ?? '');
  return text === '私聊' || text === '@我' || text === '拍我' || text === '4档 全响应';
}
