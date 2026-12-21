// N23 行动型空承诺守卫（2026-12-21）
//
// 问题：模型回一句「稍等我查一下 / 让我看看这张图 / 马上帮你搜」，
// 但本轮没有调用任何查询、看图、搜索或生成类工具，就直接结束/发送了。
// O1 的 mention-guard 只管「正文 @ 了人却没填 atUserId」，不管这种行动承诺。
//
// 做法：
//   1. 只在「本轮没有非发送工具调用」且未触发过纠正时检查；
//   2. 同时认两类文本：带动作动词的过渡承诺 + 整句只有「好哒，稍等一下」的占位；
//   3. 排除诚实拒绝/陈述已完成/提问句，避免误拦日常聊天；
//   4. 每个会话最多纠正一次，第二次直接放行（宁可少催一次，也不能把话吞掉）。

const HONEST_REFUSAL_RE = /(?:查不到|搜不到|看不到|打不开|没法查|没办法(?:查|看|搜)|无法(?:查看|查询|搜索|生成|画|读取)|不能(?:上网|联网|看图|生图|画图)|没有(?:联网|搜索|画图|看图|读取)(?:工具|权限|功能)?|不会画|你自己去?查|我不知道)/u;
const COMPLETED_PAST_RE = /(?:已经|刚才|刚刚|之前|查过|搜过|看过|翻过|读过|画过|查了|搜了|看了|翻了|读了|画了|找到了|搞定了)/u;
const QUESTION_RE = /(?:要不要我|需要我|想让我|是否|可以吗|好吗|行吗|[?？]\s*)$/u;

const DEFERRAL_RE = /(?:稍等(?:一下|片刻|一会儿?)?|等我(?:一下|几秒|一会儿?|片刻)?|等(?:一下|会儿?)|稍候|我?(?:马上|这就|现在就|立刻)(?:去|来|帮你|给你|替你)?|(?:让我|容我)先?(?:去|帮你|给你)?|我先(?:去|帮你|给你)?)([^。！？!?\n]{0,18})/u;
const ACTION_VERB_RE = /(?:查一下|查一查|查查|查下|查|搜一下|搜一搜|搜搜|搜下|搜索|检索|翻一下|翻翻|翻下|找一下|找找|读一下|读读|点开看|看看(?:这张|那张|图片|照片|视频|转发|记录|日志|文件|链接)?|看下(?:图|照片|视频|记录)|画一?[张幅个]|给你画|帮你画|生成一?[张幅个]|生图|设(?:个)?提醒|定(?:个)?提醒|打开(?:链接|文件|图片|视频))/u;

const ACK_PREFIX = '(?:好的?|好哒|好呀|好嘞|收到|明白|行|嗯嗯|噢|哦|ok|OK)';
const WAIT_PHRASE = '(?:稍等(?:一下|片刻|一会儿?)?|等我(?:一下|几秒|一会儿?|片刻)?|等(?:一下|会儿?)|容我(?:一下|想想))';
const PURE_PLACEHOLDER_RE = new RegExp(`^${ACK_PREFIX}?[，,、！!~～\\s]*${WAIT_PHRASE}(?:[哈哦喵呀啦哈~～！!。…\\s]*)$`, 'u');

function flattenTexts(value, out = []) {
  if (typeof value === 'string') {
    const s = value.replace(/\[(?:aff|CQ):[^\]]*\]/gi, ' ').trim();
    if (s) out.push(s);
  } else if (Array.isArray(value)) {
    for (const item of value) flattenTexts(item, out);
  } else if (value && typeof value === 'object') {
    for (const key of ['text', 'content', 'message']) {
      if (Object.hasOwn(value, key)) flattenTexts(value[key], out);
    }
  }
  return out;
}

export function extractActionPromiseText(value) {
  return flattenTexts(value).join('\n');
}

function classifyOne(text) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 120) return { detected: false, kind: null, text: raw, evidence: '' };
  if (HONEST_REFUSAL_RE.test(raw) || COMPLETED_PAST_RE.test(raw) || QUESTION_RE.test(raw)) {
    return { detected: false, kind: null, text: raw, evidence: '' };
  }
  if (PURE_PLACEHOLDER_RE.test(raw)) {
    return { detected: true, kind: 'placeholder', text: raw, evidence: raw.slice(0, 60) };
  }
  const deferral = DEFERRAL_RE.exec(raw);
  if (!deferral) return { detected: false, kind: null, text: raw, evidence: '' };
  const tail = String(deferral[1] ?? '');
  if (!ACTION_VERB_RE.test(tail) && !ACTION_VERB_RE.test(raw.slice(deferral.index))) {
    return { detected: false, kind: null, text: raw, evidence: '' };
  }
  return { detected: true, kind: 'deferral', text: raw, evidence: raw.slice(deferral.index, deferral.index + 60) };
}

export function detectEmptyActionPromise(value, { nonSendToolCount = 0, attempted = false } = {}) {
  if (attempted || Number(nonSendToolCount) > 0) return { detected: false, kind: null, text: '', evidence: '' };
  const texts = flattenTexts(value);
  for (const text of texts) {
    const hit = classifyOne(text);
    if (hit.detected) return hit;
  }
  return { detected: false, kind: null, text: texts.join('\n'), evidence: '' };
}

/** 工具结果里的短纠正语（clipToolResult 会截到 200 字，保持一句话能说完）。 */
export function buildActionPromiseHint(hit) {
  const quote = String(hit?.evidence || hit?.text || '').slice(0, 48);
  if (hit?.kind === 'placeholder') {
    return `没发出：你只说了“${quote}”，但没有调用任何实际工具。请现在直接调用需要的工具把事情做完再回复；如果这件事你做不到，就如实告诉对方，别只发空头承诺。`;
  }
  return `没发出：你说了“${quote}”，但本轮还没调用任何查询/看图/搜索/生成类工具。请现在直接调用对应工具完成；确实办不到就如实告诉对方，别只发空头承诺。`;
}

/** 纯文本回合（模型只输出正文、没调发送工具）的纠正语。 */
export function buildActionPromiseCorrection(hit) {
  const quote = String(hit?.evidence || hit?.text || '').slice(0, 60);
  return `【行动空承诺纠正】你上一条只说了“${quote}”，但没有调用任何查询、看图、搜索、画图或读取类工具。`
    + '请现在调用对应工具把事情做完再回复；如果做不到，就诚实地告诉对方看不到/查不到/不会画，不要再发空头承诺。';
}