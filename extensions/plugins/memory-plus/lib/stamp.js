/**
 * 记忆正文的时间戳口径：只到「月日 时:分」。
 * 带年份、带秒的写法一律收敛成同一口径，避免记忆里出现几种时间格式。
 */
export function normStamp(raw) {
  let s = String(raw == null ? '' : raw);
  s = s.replace(/(\d{4})-(\d{1,2})-(\d{1,2})(?:(\s*)(\d{1,2}:\d{2}))?(?::\d{2})?/g,
    (m, y, mo, d, sp, hm) => {
      const base = String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
      return hm ? base + (sp || ' ') + hm : base;
    });
  s = s.replace(/(\d{1,2}:\d{2}):\d{2}(?!\d)/g, '$1');
  return s;
}
