/**
 * 照片查看器的手势与变换状态机。
 *
 * 单独抽出来是因为这里的数学很容易写错，而写错的表现都很隐蔽：
 * 双指缩放围绕的锚点、旋转后拖动的方向、放大到边缘时该不该翻页。
 * 全部集中在这一处，查看器组件只负责渲染。
 *
 * 坐标约定：
 *   - 所有平移量都是 CSS 像素，作用于图片元素自身的 transform
 *   - transform 顺序固定为 translate → scale → rotate（rotate 放最后，
 *     这样旋转不会带动平移方向，旋转后的拖动仍然是跟手的屏幕方向）
 */

export type Transform = {
  scale: number;
  x: number;
  y: number;
  rotate: number;
};

export const IDENTITY: Transform = { scale: 1, x: 0, y: 0, rotate: 0 };

export const MIN_SCALE = 1;
export const MAX_SCALE = 8;
/** 松手时低于这个倍率就退回 1，避免停在 1.02 这种尴尬状态 */
const SNAP_BACK = 1.08;

export function clampScale(value: number) {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
}

/**
 * 以 stage 上的某个点为锚缩放。
 *
 * 要让锚点在屏幕上保持不动，平移量必须满足：
 *   x' = ax - (ax - x) * (s' / s)
 * 其中 ax/ay 是锚点相对 stage 中心的坐标。旋转不影响这一步，
 * 因为旋转是围绕图片中心做的，锚点缩放先于旋转生效。
 */
export function zoomAt(
  current: Transform,
  nextScale: number,
  ax: number,
  ay: number,
): Transform {
  const scale = clampScale(nextScale);
  const ratio = scale / current.scale;
  return {
    ...current,
    scale,
    x: ax - (ax - current.x) * ratio,
    y: ay - (ay - current.y) * ratio,
  };
}

export type Bounds = { width: number; height: number };

/**
 * 把图片限制在可视范围内。
 *
 * 缩放后图片比 stage 大时，允许拖到边缘对齐但不能再往外套；
 * 比 stage 小时直接居中（不留可拖动的空白）。
 * 旋转 90/270 度时可视宽高互换，所以按旋转后的尺寸算。
 */
export function clampPan(t: Transform, stage: Bounds, natural: Bounds): Transform {
  if (!natural.width || !natural.height) return t;
  const turned = Math.abs(Math.round(t.rotate / 90)) % 2 === 1;
  const baseW = turned ? natural.height : natural.width;
  const baseH = turned ? natural.width : natural.height;
  /* 图片以 contain 方式铺在 stage 里，先算出 1 倍时的显示尺寸 */
  const fit = Math.min(stage.width / baseW, stage.height / baseH, 1);
  const shownW = baseW * fit * t.scale;
  const shownH = baseH * fit * t.scale;
  const maxX = Math.max(0, (shownW - stage.width) / 2);
  const maxY = Math.max(0, (shownH - stage.height) / 2);
  return {
    ...t,
    x: Math.min(maxX, Math.max(-maxX, t.x)),
    y: Math.min(maxY, Math.max(-maxY, t.y)),
  };
}

/** 松手后收尾：太小就归位，刚好在 1 附近就完全复位 */
export function settle(t: Transform, stage: Bounds, natural: Bounds): Transform {
  if (t.scale < SNAP_BACK) {
    return { ...t, scale: 1, x: 0, y: 0 };
  }
  return clampPan(t, stage, natural);
}

/** 双击缩放：在 1 倍和 2.5 倍之间切换，以点击位置为锚 */
export function toggleZoom(t: Transform, ax: number, ay: number): Transform {
  if (t.scale > 1.05) return { ...IDENTITY, rotate: t.rotate };
  return zoomAt(t, 2.5, ax, ay);
}

export function distance(
  a: { x: number; y: number },
  b: { x: number; y: number },
) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function midpoint(
  a: { x: number; y: number },
  b: { x: number; y: number },
) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * 翻页判定。
 *
 * 两个输入都要：位移够远，或甩得够快。只看位移会让轻快一划翻不动，
 * 只看速度又会在缓慢拖到底时误翻。方向必须明显偏横向。
 */
export function shouldPager(dx: number, dy: number, velocity: number) {
  if (Math.abs(dx) < Math.abs(dy) * 1.2) return 0;
  const far = Math.abs(dx) > 72;
  const fast = Math.abs(velocity) > 0.45 && Math.abs(dx) > 24;
  if (!far && !fast) return 0;
  return dx < 0 ? 1 : -1;
}

/**
 * 跟手翻页的位移限制：有相邻图时最多拖一个屏宽；
 * 到头了给 1/4 阻尼，让列表有"拉不动"的反馈但不会翻出空白。
 */
export function clampPager(
  value: number,
  width: number,
  hasPrev: boolean,
  hasNext: boolean,
) {
  let out = value;
  if (!hasPrev && out > 0) out *= 0.25;
  if (!hasNext && out < 0) out *= 0.25;
  return Math.min(width, Math.max(-width, out));
}

/** 单指拖动时是否还能继续在该方向平移（用来决定要不要接管手势） */
export function canPanFurther(t: Transform, stage: Bounds, natural: Bounds) {
  if (!natural.width) return false;
  const turned = Math.abs(Math.round(t.rotate / 90)) % 2 === 1;
  const baseW = turned ? natural.height : natural.width;
  const fit = Math.min(stage.width / baseW, stage.height / (turned ? natural.width : natural.height), 1);
  const shownW = baseW * fit * t.scale;
  return shownW > stage.width + 0.5;
}
