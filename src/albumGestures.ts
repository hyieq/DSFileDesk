/**
 * 相册列表的两个手势数学：捏合改列数、右侧时间滑块映射。
 *
 * 都是纯函数，先在 Node 里把边界算对，真机上只剩下事件绑定。
 */

export const MIN_COLS = 3;
export const MAX_COLS = 6;

export function clampCols(value: number) {
  return Math.min(MAX_COLS, Math.max(MIN_COLS, Math.round(value || MIN_COLS)));
}

/**
 * 双指距离 → 列数。张开放大（距离变大）列数变少，捏合缩小列数变多。
 * 用 0.5 的舍入门限天然形成回滞，避免手指微抖在两列之间来回跳。
 */
export function colsFromPinch(startCols: number, startDist: number, dist: number) {
  if (!startDist || !dist) return clampCols(startCols);
  return clampCols(clampCols(startCols) * (startDist / dist));
}

export type MonthCount = { month: string; count: number };
export type MonthScale = { months: MonthCount[]; starts: number[]; total: number };

/** 月份累计张数刻度。滑块用它把纵向比例映射到月份，不需要额外接口。 */
export function monthScale(months: MonthCount[]): MonthScale {
  const starts: number[] = [];
  let total = 0;
  for (const item of months) {
    starts.push(total);
    total += Math.max(0, item.count || 0);
  }
  return { months, starts, total };
}

/** 比例（0=最新，1=最早）→ 月份下标。用二分，月份多也不卡。 */
export function monthIndexAtRatio(scale: MonthScale, ratio: number) {
  const { months, starts, total } = scale;
  if (!months.length) return -1;
  if (total <= 0) return 0;
  const target = Math.min(total - 1, Math.max(0, Math.floor(ratio * total)));
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= target) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** 月份下标 → 比例（该月第一张所在位置） */
export function ratioAtMonth(scale: MonthScale, index: number) {
  const { starts, total } = scale;
  if (total <= 0 || index < 0 || index >= starts.length) return 0;
  return starts[index] / total;
}

export function monthLabel(month: string) {
  const [year, mm] = month.split("-");
  return `${year}年${Number(mm)}月`;
}

/** 滑块气泡文案：月份为主，张数为辅；已加载窗口内可传精确日期替换副文案 */
export function scrubLabel(scale: MonthScale, index: number, exactDate?: string) {
  const item = scale.months[index];
  if (!item) return { title: "", sub: "" };
  return {
    title: monthLabel(item.month),
    sub: exactDate || `${item.count.toLocaleString("zh-CN")} 张`,
  };
}

/** 已加载窗口内，用分组日期算出更精确的副文案（例如「8月12日 周六」） */
export function exactDateLabel(date: string) {
  const [year, mm, dd] = date.split("-").map(Number);
  if (!year || !mm || !dd) return "";
  const week = "日一二三四五六"[new Date(year, mm - 1, dd).getDay()];
  return `${mm}月${dd}日 周${week}`;
}
