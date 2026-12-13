/**
 * 相册列表手势纯函数测试：捏合列数、时间滑块的比例↔月份映射。
 * 用法：node --experimental-strip-types scripts/test-album-gestures.mjs
 */
import {
  clampCols,
  colsFromPinch,
  exactDateLabel,
  monthIndexAtRatio,
  monthScale,
  ratioAtMonth,
  scrubLabel,
} from "../src/albumGestures.ts";

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};
const near = (a, b, tol = 0.0001) => Math.abs(a - b) <= tol;

/* 1. 列数边界 */
check("低于 3 列被夹住", clampCols(1) === 3);
check("高于 6 列被夹住", clampCols(9) === 6);
check("四舍五入到整数列", clampCols(4.4) === 4);

/* 2. 捏合：张开放大 → 列数变少；捏合缩小 → 列数变多 */
check("张开 1.5 倍：3 列变 3 列（不足半列）", colsFromPinch(3, 100, 150) === 3);
check("张开 2 倍：3 列变 3 列（下限）", colsFromPinch(3, 100, 200) === 3);
check("捏合到 0.6：3 列变 5 列", colsFromPinch(3, 100, 60) === 5);
check("捏合到 0.5：3 列变 6 列", colsFromPinch(3, 100, 50) === 6);
check("从 6 列张开到 2 倍：仍是 3 列", colsFromPinch(6, 100, 200) === 3);
check("异常距离不炸", colsFromPinch(4, 0, 100) === 4);

/* 3. 月份刻度 */
const months = [
  { month: "2026-12", count: 90 },
  { month: "2026-11", count: 10 },
  { month: "2026-10", count: 100 },
];
const scale = monthScale(months);
check("累计起点正确", JSON.stringify(scale.starts) === "[0,90,100]");
check("总数正确", scale.total === 200);
check("顶部落在最新月", monthIndexAtRatio(scale, 0) === 0);
check("10% 仍在最新月", monthIndexAtRatio(scale, 0.1) === 0);
check("45% 落在第二月", monthIndexAtRatio(scale, 0.45) === 1);
check("50% 落在第三月", monthIndexAtRatio(scale, 0.5) === 2);
check("底部仍在最后一个月", monthIndexAtRatio(scale, 1) === 2);
check("负比例被夹住", monthIndexAtRatio(scale, -2) === 0);
check("月份→比例", near(ratioAtMonth(scale, 1), 0.45));
check("越界下标给 0", ratioAtMonth(scale, 99) === 0);

/* 4. 气泡文案 */
check("月份标题", scrubLabel(scale, 1).title === "2026年11月");
check("副标题是张数", scrubLabel(scale, 1).sub === "10 张");
check("窗口内用精确日期", scrubLabel(scale, 1, "11月3日 周二").sub === "11月3日 周二");
check("空月份不崩", scrubLabel(monthScale([]), 0).title === "");
check("日期标签去掉前导零", exactDateLabel("2026-11-03") === "11月3日 周二");
check("坏日期返回空", exactDateLabel("") === "");

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
