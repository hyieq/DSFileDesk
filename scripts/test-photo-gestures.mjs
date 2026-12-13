/**
 * 手势变换的纯函数测试。这些公式错一次就会在真机上以奇怪的方式露出来，
 * 所以先在 Node 里把数算对。
 * 用法：node scripts/test-photo-gestures.mjs
 */
import {
  IDENTITY,
  clampPan,
  clampPager,
  clampScale,
  settle,
  shouldPager,
  toggleZoom,
  zoomAt,
} from "../src/photoGestures.ts";

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;

const stage = { width: 390, height: 800 };
const natural = { width: 1000, height: 750 };

/* 1. 以舞台中心为锚放大：中心不变，平移不变 */
{
  const t = zoomAt(IDENTITY, 2, 0, 0);
  check("中心锚点缩放不平移", near(t.x, 0) && near(t.y, 0) && near(t.scale, 2));
}

/* 2. 以偏离中心的点为锚：该点在屏幕上应保持不动 */
{
  const ax = 100;
  const ay = 50;
  const before = zoomAt(IDENTITY, 2, ax, ay);
  /* 锚点在缩放后的屏幕位置 = 缩放前位置（推导见 zoomAt 注释） */
  const screenX = before.x + ax * before.scale;
  check("锚点缩放后原位不动", near(screenX, ax), `x=${screenX}`);
}

/* 3. 同锚点连续缩放：最终倍率相乘，锚点始终不动 */
{
  let t = IDENTITY;
  for (let i = 0; i < 3; i++) t = zoomAt(t, t.scale * 1.5, 80, 40);
  check("连续缩放倍率相乘", near(t.scale, Math.pow(1.5, 3), 1e-6), `scale=${t.scale.toFixed(4)}`);
  /* 锚点在屏幕上位置守恒：x + ax*scale 恒等于 ax */
  check("连续缩放锚点不漂", near(t.x, 80 - 80 * t.scale, 1e-6), `x=${t.x.toFixed(4)}`);
}

/* 4. 倍率上下限 */
{
  check("最小值钳制", clampScale(0.2) === 1);
  check("最大值钳制", clampScale(99) === 8);
}

/* 5. 平移边界：放大后不能拖出空白 */
{
  /* 390 宽舞台，1000x750 图按 contain 适配后宽度略小于舞台（高受限） */
  const t = clampPan({ scale: 3, x: 9999, y: 9999, rotate: 0 }, stage, natural);
  const turned = false;
  const fit = Math.min(stage.width / natural.width, stage.height / natural.height, 1);
  const shownW = natural.width * fit * 3;
  const maxX = Math.max(0, (shownW - stage.width) / 2);
  check("横向不越界", near(t.x, maxX), `x=${t.x} max=${maxX.toFixed(1)}`);
  check("纵向不越界", Math.abs(t.y) <= stage.height, `y=${t.y}`);
}

/* 6. 图片比舞台小时不允许拖动 */
{
  const small = { width: 200, height: 100 };
  const t = clampPan({ scale: 1, x: 40, y: 40, rotate: 0 }, stage, small);
  check("小图锁定居中", near(t.x, 0) && near(t.y, 0));
}

/* 7. 旋转 90 度后按交换后的尺寸算边界 */
{
  const rotated = clampPan({ scale: 3, x: 9999, y: 9999, rotate: 90 }, stage, natural);
  const plain = clampPan({ scale: 3, x: 9999, y: 9999, rotate: 0 }, stage, natural);
  check("旋转后边界不同", !near(rotated.x, plain.x) || !near(rotated.y, plain.y),
    `rot=(${rotated.x.toFixed(0)},${rotated.y.toFixed(0)}) plain=(${plain.x.toFixed(0)},${plain.y.toFixed(0)})`);
}

/* 8. 松手小于阈值就归位 */
{
  const t = settle({ scale: 1.02, x: 30, y: 20, rotate: 0 }, stage, natural);
  check("轻微放大松手归位", t.scale === 1 && t.x === 0 && t.y === 0);
  const kept = settle({ scale: 2, x: 0, y: 0, rotate: 0 }, stage, natural);
  check("明显放大保持", kept.scale === 2);
}

/* 9. 双击：从 1 倍放大到 2.5，再双击回 1 */
{
  const inOnce = toggleZoom(IDENTITY, 50, 20);
  check("双击放大", near(inOnce.scale, 2.5), `scale=${inOnce.scale}`);
  const outOnce = toggleZoom(inOnce, 50, 20);
  check("再双击复位", outOnce.scale === 1 && outOnce.x === 0 && outOnce.y === 0);
}

/* 10. 翻页判定 */
{
  check("左滑够远翻下一页", shouldPager(-100, 5, 0) === 1);
  check("右滑够远翻上一页", shouldPager(100, 5, 0) === -1);
  check("位移太小不翻", shouldPager(-20, 2, 0) === 0);
  check("快速小幅甩动也翻", shouldPager(-40, 3, -0.9) === 1);
  check("偏竖直不翻", shouldPager(-100, 150, 0) === 0);
  check("往回拖不翻", shouldPager(20, 2, 0.9) === 0);
}

/* 11. 跟手连滑的位移限制 */
{
  check("正常横滑不被裁", clampPager(-120, 390, true, true) === -120);
  check("最多拖一个屏宽", clampPager(-500, 390, true, true) === -390);
  check("没有上一张时右滑只剩四分之一", near(clampPager(120, 390, false, true), 30));
  check("没有下一张时左滑只剩四分之一", near(clampPager(-120, 390, true, false), -30));
  check("第一张右滑不翻出空白", shouldPager(clampPager(120, 390, false, true), 0, 0) === 0);
}

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
