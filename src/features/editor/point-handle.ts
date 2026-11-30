/**
 * 控制点双柄的**纯几何与夹取规则**（无 DOM / Solid 依赖，便于单测）。
 *
 * 三条不变量：
 * 1. 拖近手柄只改 `core`，`delta` 不变；
 * 2. 拖远手柄只改 `delta`，`core` 不变；
 * 3. 数值 100..1000 与线长共用同一把尺，两个手柄因此同距同步。
 */

import type { PointRangeConfig } from "../../lib/mask-debug.ts";
import { POINT_RANGE } from "./params.ts";

export type HandleKind = "core" | "delta";

export interface HandleLineRange {
  min: number;
  max: number;
}

/** 两个手柄的最小视觉间距（屏幕像素）。 */
export const MIN_HANDLE_GAP = 10;

const finite = (value: number, fallback: number): number =>
  Number.isFinite(value) ? value : fallback;

const structuralCore = (value: number): number =>
  Math.min(POINT_RANGE.max - 50, Math.max(POINT_RANGE.min, value));

/** 通用夹取（同时给两个新值 / 整层规范化时用）。 */
export function clampPointRange(
  core: number,
  delta: number,
  limits: PointRangeConfig,
): { core: number; delta: number } {
  const coreMin = Math.max(POINT_RANGE.min, limits.coreMin);
  const deltaMin = Math.max(50, limits.deltaMin);
  const safeCore = finite(core, limits.coreInitial);
  const safeDelta = finite(delta, limits.deltaInitial);
  const nextCore = Math.min(
    Math.min(limits.coreMax, POINT_RANGE.max - deltaMin),
    Math.max(coreMin, safeCore),
  );
  const nextDelta = Math.min(
    Math.min(limits.deltaMax, POINT_RANGE.max - nextCore),
    Math.max(deltaMin, safeDelta),
  );
  return { core: nextCore, delta: nextDelta };
}

/**
 * 近手柄：只动 `core`。合法的既有 `delta` 原样保留（即使它超出当前产品上限），
 * 到边界时停住 core，**绝不靠缩小 delta 来让路**。
 */
export function clampCoreValue(
  core: number,
  delta: number,
  limits: PointRangeConfig,
): { core: number; delta: number } {
  const existingDelta = Number.isFinite(delta)
    && delta >= 50
    && delta <= POINT_RANGE.max - POINT_RANGE.min;
  const nextDelta = existingDelta ? delta : limits.deltaInitial;
  const coreMin = Math.max(POINT_RANGE.min, limits.coreMin);
  const coreMax = Math.min(limits.coreMax, POINT_RANGE.max - nextDelta);
  return {
    core: Math.min(coreMax, Math.max(coreMin, finite(core, limits.coreInitial))),
    delta: nextDelta,
  };
}

/** 远手柄：只动 `delta`，合法的既有 `core` 不被产品上限改写。 */
export function clampDeltaValue(
  core: number,
  delta: number,
  limits: PointRangeConfig,
): { core: number; delta: number } {
  const nextCore = Number.isFinite(core) && core >= POINT_RANGE.min
    ? structuralCore(core)
    : limits.coreInitial;
  const deltaMin = Math.max(50, limits.deltaMin);
  const deltaMax = Math.min(limits.deltaMax, POINT_RANGE.max - nextCore);
  return {
    core: nextCore,
    delta: Math.min(deltaMax, Math.max(deltaMin, finite(delta, limits.deltaInitial))),
  };
}

/** 一次拖拽的值（`step` 已按左 / 右半和像素↔数值比例换算好）。 */
export function dragRange(
  which: HandleKind,
  start: { core: number; delta: number },
  step: number,
  limits: PointRangeConfig,
): { core: number; delta: number } {
  return which === "core"
    ? clampCoreValue(Math.round(start.core + step), start.delta, limits)
    : clampDeltaValue(start.core, Math.round(start.delta + step), limits);
}

/** 数值 → 距圆片边缘的引线像素（1:1 跟手的同一把尺）。 */
export function handleValueToPx(value: number, line: HandleLineRange): number {
  const span = Math.max(1, line.max - line.min);
  const position = Math.min(
    1,
    Math.max(0, (value - POINT_RANGE.min) / (POINT_RANGE.max - POINT_RANGE.min)),
  );
  return line.min + span * position;
}

/** 近手柄的像素位置：至少离远手柄 `MIN_HANDLE_GAP`，避免视觉上点不中。 */
export function nearHandlePx(core: number, end: number, line: HandleLineRange): number {
  return Math.min(handleValueToPx(core, line), handleValueToPx(end, line) - MIN_HANDLE_GAP);
}

/** 重叠抓取区：离指针中心更近的手柄获胜；完全同距时给近手柄（稳定、可测）。 */
export function nearestHandleKind(coreX: number, deltaX: number, pointerX: number): HandleKind {
  return Math.abs(pointerX - coreX) <= Math.abs(pointerX - deltaX) ? "core" : "delta";
}
