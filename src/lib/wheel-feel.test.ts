/**
 * 色盘手感数学的测试（`lib/wheel-feel.ts`）。
 *
 * 覆盖：恒等（不位移）、盘内/越界的分段与连续性、方向、单击落点、夹取、
 * 非法输入。手感本身只能在真机上判，这里钉的是**坐标与分段的算术**。
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  CLICK_SLOP,
  CENTER_HIT_RADIUS,
  WHEEL_FEEL_DEFAULT,
  directionHue,
  distanceToSat,
  dragToValue,
  movement,
  overflowFraction,
  pointToValue,
  puckOffset,
  satToDistance,
} from "./wheel-feel.ts";

const feel = WHEEL_FEEL_DEFAULT;

test("不位移时值不变（按下不会跳）", () => {
  for (const value of [
    { hue: 0, sat: 0 },
    { hue: 212, sat: 8.4 },
    { hue: 30, sat: 60 },
  ]) {
    const next = dragToValue(value, { x: 0, y: 0 }, feel);
    assert.ok(Math.abs(next.sat - value.sat) < 1e-6, `sat ${next.sat} != ${value.sat}`);
    assert.ok(Math.abs(next.hue - value.hue) < 1e-6, `hue ${next.hue} != ${value.hue}`);
  }
});

test("盘内：行程走满刚好是 soft", () => {
  assert.equal(distanceToSat(0, feel), 0);
  assert.ok(Math.abs(distanceToSat(feel.travel, feel) - feel.soft) < 1e-6);
  assert.ok(Math.abs(distanceToSat(feel.travel / 2, feel) - feel.soft / 2) < 1e-6);
});

test("越界：再拖 1px 只加一点点，满量程约 300px", () => {
  const rim = distanceToSat(feel.travel, feel);
  const oneMore = distanceToSat(feel.travel + 1, feel);
  assert.ok(oneMore - rim > 0 && oneMore - rim < 0.5, `越界速率不对：${oneMore - rim}`);
  const full = (100 - feel.soft) / feel.overflow;
  assert.equal(distanceToSat(feel.travel + full, feel), 100);
  assert.equal(distanceToSat(feel.travel + full * 2, feel), 100, "超过满量程要夹住");
});

test("分段在盘边连续（没有跳变）", () => {
  const inside = distanceToSat(feel.travel - 1e-4, feel);
  const outside = distanceToSat(feel.travel + 1e-4, feel);
  assert.ok(Math.abs(inside - outside) < 1e-3, `${inside} vs ${outside}`);
});

test("方向：0° 朝上、90° 朝右、180° 朝下", () => {
  const up = hueDirectionOrThrow(0);
  assert.ok(Math.abs(up.x) < 1e-6 && Math.abs(up.y + 1) < 1e-6);
  const right = hueDirectionOrThrow(90);
  assert.ok(Math.abs(right.x - 1) < 1e-6 && Math.abs(right.y) < 1e-6);
  const down = hueDirectionOrThrow(180);
  assert.ok(Math.abs(down.x) < 1e-6 && Math.abs(down.y - 1) < 1e-6);
  // 反解
  assert.ok(Math.abs(directionHue(0, -1) - 0) < 1e-6);
  assert.ok(Math.abs(directionHue(1, 0) - 90) < 1e-6);
  assert.ok(Math.abs(directionHue(0, 1) - 180) < 1e-6);
  assert.ok(Math.abs(directionHue(-1, 0) - 270) < 1e-6);
});

test("拖动：向右拖 = 色相 90，饱和随距离增长", () => {
  const from = { hue: 0, sat: 0 };
  const next = dragToValue(from, { x: feel.travel, y: 0 }, feel);
  assert.ok(Math.abs(next.hue - 90) < 1e-6, `hue ${next.hue}`);
  assert.ok(Math.abs(next.sat - feel.soft) < 1e-6, `sat ${next.sat}`);
});

test("拖动：从已越界的值继续拖，不会掉回盘内", () => {
  const from = { hue: 90, sat: 60 };
  const still = dragToValue(from, { x: 0, y: 0 }, feel);
  assert.ok(Math.abs(still.sat - 60) < 1e-6, `松手前的起点必须还原：${still.sat}`);
  const further = dragToValue(from, { x: 10, y: 0 }, feel);
  assert.ok(further.sat > 60, "继续外拖应该继续加");
  const back = dragToValue(from, { x: -10, y: 0 }, feel);
  assert.ok(back.sat < 60, "往回拖应该减");
});

test("Shift 精调：同一段位移只走 1/4", () => {
  const from = { hue: 0, sat: 0 };
  const normal = dragToValue(from, { x: 12, y: 0 }, feel);
  const fine = dragToValue(from, { x: 12, y: 0 }, feel, true);
  assert.ok(normal.sat > 0);
  assert.ok(Math.abs(fine.sat - normal.sat * feel.fine) < 1e-6, `${fine.sat} vs ${normal.sat}`);
});

test("单击落点：盘内按半径给饱和，盘外夹在盘边", () => {
  const inside = pointToValue({ x: feel.travel / 2, y: 0 }, feel);
  assert.ok(Math.abs(inside.hue - 90) < 1e-6);
  assert.ok(Math.abs(inside.sat - feel.soft / 2) < 1e-6);
  const outside = pointToValue({ x: feel.travel * 5, y: 0 }, feel);
  assert.ok(Math.abs(outside.sat - feel.soft) < 1e-6, "单击不该越界加量");
  const center = pointToValue({ x: 0, y: 0 }, feel);
  assert.equal(center.sat, 0);
});

test("越界比例：给环外的小珠用，0..1", () => {
  assert.equal(overflowFraction({ hue: 0, sat: 0 }, feel), 0);
  assert.equal(overflowFraction({ hue: 0, sat: feel.soft }, feel), 0);
  assert.ok(Math.abs(overflowFraction({ hue: 0, sat: 100 }, feel) - 1) < 1e-6);
  const mid = overflowFraction({ hue: 0, sat: (100 + feel.soft) / 2 }, feel);
  assert.ok(Math.abs(mid - 0.5) < 1e-6);
});

test("准星偏移与饱和互为反函数", () => {
  for (const sat of [0, 3, feel.soft, 40, 100]) {
    const offset = puckOffset({ hue: 137, sat }, feel);
    const distance = Math.hypot(offset.x, offset.y);
    assert.ok(Math.abs(distanceToSat(distance, feel) - sat) < 1e-6, `sat ${sat}`);
  }
});

test("非法输入不产生 NaN", () => {
  const next = dragToValue({ hue: 30, sat: 5 }, { x: Number.NaN, y: Number.POSITIVE_INFINITY }, feel);
  assert.ok(Number.isFinite(next.hue) && Number.isFinite(next.sat));
  const point = pointToValue({ x: Number.NaN, y: Number.NaN }, feel);
  assert.ok(Number.isFinite(point.hue) && Number.isFinite(point.sat));
  assert.ok(Number.isFinite(satToDistance(Number.NaN, feel)));
});

test("判定与热区常量是有意义的小数", () => {
  assert.ok(CLICK_SLOP > 0 && CLICK_SLOP < 8);
  assert.ok(CENTER_HIT_RADIUS > 6 && CENTER_HIT_RADIUS < 20);
  assert.ok(Math.abs(movement({ x: 0, y: 0 }, { x: 3, y: 4 }) - 5) < 1e-6);
});

function hueDirectionOrThrow(hue: number): { x: number; y: number } {
  const direction = { x: Math.sin((hue * Math.PI) / 180), y: -Math.cos((hue * Math.PI) / 180) };
  return direction;
}
