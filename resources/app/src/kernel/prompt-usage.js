// 上下文用量观测（第十章 10.2 ④「token 先告警」的落地）。
//
// 目的只有一个：先量出真实长会话的分布，再决定要不要动闸门、要不要做自动换新。
// 因此本模块**纯观测**——不拦截、不改提示词、不改会话策略，异常一律吞掉并返回 0。
//
// 计数口径（避免与账单打架）：
// - chars 是实测字符数（systemPrompt + userPrompt），与 usage-days 的 promptChars 同源；
// - tokens 是**估算**：中日韩字符按 1 token/字，其余按 3.5 字符/token（经验值，偏保守）。
//   估算只用于分档与告警，不作为账单口径；真实用量仍以 usage 接口为准。
//
// 进程级计数，重启归零；与 uptimeMs / hookDegradeStats 同语义。

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;

/** 分档上限（按估算 token）。最后一档为「≥ 64k」。 */
const BUCKET_EDGES = [4000, 8000, 16000, 32000, 64000];

const state = {
  rounds: 0,          // 已记录轮次（每轮一次，不是每条消息）
  lastChars: 0,
  lastTokens: 0,
  maxChars: 0,
  maxTokens: 0,
  maxAt: 0,           // 峰值出现时刻（ms）
  buckets: Object.create(null), // '<4000' / '4000-8000' / ... → 轮数
  overThreshold: 0,   // 超过告警阈值的轮数（不论是否真的打了日志）
  lastWarnAt: 0,
  startedAt: 0,
};

for (let i = 0; i <= BUCKET_EDGES.length; i += 1) {
  const lo = i === 0 ? 0 : BUCKET_EDGES[i - 1];
  const hi = BUCKET_EDGES[i];
  state.buckets[bucketLabel(lo, hi)] = 0;
}

function bucketLabel(lo, hi) {
  return hi ? `${lo}-${hi}` : `${lo}+`;
}

/** 命中哪一档。 */
function bucketOf(tokens) {
  const lo = [...BUCKET_EDGES].reverse().find((edge) => tokens >= edge) ?? 0;
  const idx = BUCKET_EDGES.indexOf(lo);
  return bucketLabel(lo, idx + 1 < BUCKET_EDGES.length ? BUCKET_EDGES[idx + 1] : undefined);
}

/** 估算 token：CJK 计 1，其余按 3.5 字符/token。 */
export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const cjk = (s.match(CJK_RE) ?? []).length;
  const rest = s.length - cjk;
  return Math.round(cjk + rest / 3.5);
}

/**
 * 记录一轮的上下文用量。
 * @param {{ system?: string, user?: string, chatKey?: string, thresholdTokens?: number,
 *           warnEveryMs?: number, log?: { info?: Function, warn?: Function }, now?: number }} input
 * @returns {{ chars: number, tokens: number, bucket: string, warned: boolean }}
 */
export function recordPromptUsage(input = {}) {
  try {
    const now = Number(input.now) || Date.now();
    const system = String(input.system ?? '');
    const user = String(input.user ?? '');
    const chars = system.length + user.length;
    const tokens = estimateTokens(system) + estimateTokens(user);
    if (!state.startedAt) state.startedAt = now;

    state.rounds += 1;
    state.lastChars = chars;
    state.lastTokens = tokens;
    if (chars > state.maxChars) {
      state.maxChars = chars;
      state.maxTokens = tokens;
      state.maxAt = now;
    }
    state.buckets[bucketOf(tokens)] = (state.buckets[bucketOf(tokens)] ?? 0) + 1;

    const threshold = Number(input.thresholdTokens) > 0 ? Number(input.thresholdTokens) : 12000;
    const warnEveryMs = Number(input.warnEveryMs) > 0 ? Number(input.warnEveryMs) : 10 * 60 * 1000;
    let warned = false;
    if (tokens >= threshold) {
      state.overThreshold += 1;
      // 限流：同一进程内最多每 warnEveryMs 打一次，避免长会话把日志刷爆
      if (!state.lastWarnAt || now - state.lastWarnAt >= warnEveryMs) {
        state.lastWarnAt = now;
        warned = true;
        input.log?.info?.(`[ctx] 上下文偏大 chat=${input.chatKey ?? '-'} chars=${chars} ≈${tokens}tok 档=${bucketOf(tokens)} 累计超标轮=${state.overThreshold}`);
      }
    }
    return { chars, tokens, bucket: bucketOf(tokens), warned };
  } catch {
    return { chars: 0, tokens: 0, bucket: '', warned: false };
  }
}

/** 面板用快照。进程级，重启归零。 */
export function promptUsageSnapshot() {
  return {
    schema: 1,
    rounds: state.rounds,
    lastChars: state.lastChars,
    lastTokens: state.lastTokens,
    maxChars: state.maxChars,
    maxTokens: state.maxTokens,
    maxAt: state.maxAt,
    buckets: { ...state.buckets },
    overThreshold: state.overThreshold,
    thresholdTokens: 12000,
    startedAt: state.startedAt,
    updatedAt: Date.now(),
  };
}

/** 自测用。 */
export const internals = { estimateTokens, bucketOf, state, BUCKET_EDGES };