// 读取 CSS 设计令牌（:root 变量）的当前计算值。
// 单一来源是 index.css（含 [data-theme="dark"] 变体），图表等 JS 场景通过本函数读取，
// 保证与 CSS 主题完全同步，无需在 TS 中重复维护色板。
export function cssVar(name: string, fallback = ''): string {
  if (typeof document === 'undefined') return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}
