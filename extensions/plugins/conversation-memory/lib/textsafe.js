// 文本安全：截断和清洗都别把 emoji 劈成两半。
// 事故背景：按 UTF-16 码元 slice(0,180) 会切在代理对中间，落盘后变成孤立高位代理，
// 再拼进模型请求体时序列化成 "\ud83c" 这种半截转义，网关直接 400
//（unexpected end of hex escape）。写盘和拼请求两边都过一遍这里。

/** 去掉孤立代理字符（成对的保留），并把残留的字面量 \uD8xx 碎片清掉。 */
export function stripBrokenText(value) {
  let s = String(value ?? '');
  if (!s) return '';
  // 字面量转义碎片：之前被切坏的 emoji 会以 "\ud83c" 这种纯文本形式留在数据里
  s = s
    .replace(/\\u[dD][89abAB][0-9a-fA-F]{2}/g, '')
    .replace(/\\u[dD][c-fC-F][0-9a-fA-F]{2}/g, '')
    .replace(/\\u[0-9a-fA-F]{0,3}$/g, '');
  if (!/[\uD800-\uDFFF]/.test(s)) return s;
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) { out += s[i] + s[i + 1]; i += 1; }
      continue; // 孤立高位：丢掉
    }
    if (code >= 0xDC00 && code <= 0xDFFF) continue; // 孤立低位：丢掉
    out += s[i];
  }
  return out;
}

/** 按码点截断（不会切断代理对），顺带清洗。limit 为空则只清洗不截断。 */
export function clipText(value, limit) {
  let s = stripBrokenText(value).replace(/\s+/g, ' ').trim();
  if (limit && s.length > limit) {
    const points = Array.from(s);
    s = points.length > limit ? points.slice(0, limit).join('') : s;
  }
  return s;
}
