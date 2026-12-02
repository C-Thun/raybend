/**
 * **色盘的手感数学**（纯函数；`specs/editor-color-grade.md` §手感）。
 *
 * ```text
 * 盘内：准星行程 TRAVEL（px）= 饱和 0 → SOFT
 * 盘外：每多拖 1px = OVERFLOW_RATE 点饱和，拖到 100 为止
 * ```
 *
 * 为什么盘内只到 17：DaVinci 那种大圆盘上，绝大多数调整都在圆心那一小圈，
 * 外圈基本没用。我们把整个盘面铺在“常用区间”上（崔总 2026-12-02 定），
 * 强染色靠拖出盘外继续加 —— 于是每一寸盘面都在干活。
 *
 * 这四个数只活在这里：界面、几何与单测都读它，DEV 面板可以实时覆盖
 * （`features/editor/wheel-debug.ts`）。改默认值就是改手感，别在组件里另写一份。
 */

/** 手感的四个常数（`WheelFeel`）。 */
export interface WheelFeel {
  /** 准星从圆心走到盘边的行程（px）。 */
  travel: number;
  /** 走到盘边时的饱和值（0..100）。 */
  soft: number;
  /** 盘外每 px 增加多少饱和。 */
  overflow: number;
  /** Shift 精调的速率倍数（起手时按住才生效）。 */
  fine: number;
}

/**
 * 默认手感（`specs/editor-color-grade.md` §手感）。
 *
 * `travel = 30`：盘内速率 ≈ 0.57 点饱和/px；越界 ≈ 0.28（约再拖 300px 到 100）。
 */
export const WHEEL_FEEL_DEFAULT: WheelFeel = Object.freeze({
  travel: 30,
  soft: 17,
  overflow: 0.28,
  fine: 0.25,
});

/** 中心复位热区的半径（px）：比准星大一圈，双击落在它里面才算复位。 */
export const CENTER_HIT_RADIUS = 11;

/** 单击判定的位移上限（px）：小于它算“点了一下”，直接跳到该点。 */
export const CLICK_SLOP = 3;

/** 一轮色盘的值（饱和 0..100、色相 0..360）。 */
export interface WheelValue {
  hue: number;
  sat: number;
}

function finite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

/** 色相 → 单位方向（0° = 正上方，顺时针；与色环画法一致）。 */
export function hueDirection(hue: number): { x: number; y: number } {
  const radians = (finite(hue) * Math.PI) / 180;
  return { x: Math.sin(radians), y: -Math.cos(radians) };
}

/** 向量 → 色相（0..360，正上方为 0，顺时针）。 */
export function directionHue(x: number, y: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(y) || (x === 0 && y === 0)) return 0;
  const degrees = (Math.atan2(x, -y) * 180) / Math.PI;
  return (degrees + 360) % 360;
}

/** 饱和 → 准星到圆心的距离（px，含越界那一段）。 */
export function satToDistance(sat: number, feel: WheelFeel = WHEEL_FEEL_DEFAULT): number {
  const value = Math.min(100, Math.max(0, finite(sat)));
  if (value <= feel.soft) return (value / feel.soft) * feel.travel;
  return feel.travel + (value - feel.soft) / feel.overflow;
}

/** 准星距离（px）→ 饱和（0..100）。 */
export function distanceToSat(distance: number, feel: WheelFeel = WHEEL_FEEL_DEFAULT): number {
  const value = Math.max(0, finite(distance));
  if (value <= feel.travel) return (value / feel.travel) * feel.soft;
  return Math.min(100, feel.soft + (value - feel.travel) * feel.overflow);
}

/** 准星在盘面上的偏移（px，相对圆心）。 */
export function puckOffset(value: WheelValue, feel: WheelFeel = WHEEL_FEEL_DEFAULT): { x: number; y: number } {
  const direction = hueDirection(value.hue);
  const distance = satToDistance(value.sat, feel);
  return { x: direction.x * distance, y: direction.y * distance };
}

/** 越界比例（0..1）：给环外那 12 颗小珠用。 */
export function overflowFraction(value: WheelValue, feel: WheelFeel = WHEEL_FEEL_DEFAULT): number {
  const sat = Math.min(100, Math.max(0, finite(value.sat)));
  if (sat <= feel.soft) return 0;
  return (sat - feel.soft) / (100 - feel.soft);
}

/**
 * **拖动**：相对位移 → 新值（橡皮筋）。
 *
 * `from` 是按下那一刻的值（准星在哪里），`delta` 是**按下之后**的指针位移。
 * 所以准星永远跟着手走、不会在按下瞬间跳一下；松手前都不会重新取起点。
 */
export function dragToValue(
  from: WheelValue,
  delta: { x: number; y: number },
  feel: WheelFeel = WHEEL_FEEL_DEFAULT,
  fine = false,
): WheelValue {
  const origin = puckOffset(from, feel);
  const scale = fine ? feel.fine : 1;
  const x = origin.x + finite(delta.x) * scale;
  const y = origin.y + finite(delta.y) * scale;
  const distance = Math.hypot(x, y);
  return {
    hue: distance < 1e-6 ? finite(from.hue) : directionHue(x, y),
    sat: distanceToSat(distance, feel),
  };
}

/**
 * **单击落点**：指针相对圆心的位置 → 值（不做越界累计，最远到盘边）。
 *
 * 点到盘外时夹在盘边（= `soft`），因为单击是“选一个方向”，不是“加剂量”。
 */
export function pointToValue(
  offset: { x: number; y: number },
  feel: WheelFeel = WHEEL_FEEL_DEFAULT,
): WheelValue {
  const x = finite(offset.x);
  const y = finite(offset.y);
  const distance = Math.min(feel.travel, Math.hypot(x, y));
  return { hue: directionHue(x, y), sat: distanceToSat(distance, feel) };
}

/** 两个指针位置之间的距离（单击 / 拖动的判定）。 */
export function movement(start: { x: number; y: number }, end: { x: number; y: number }): number {
  return Math.hypot(finite(end.x) - finite(start.x), finite(end.y) - finite(start.y));
}
