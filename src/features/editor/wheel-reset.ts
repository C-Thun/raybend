/**
 * 单个色轮的**整轮归位**（崔总 2026-12-14）。
 *
 * 偏色（色相 + 饱和）与亮度（电平）必须一起回中性；只清前两项会留下亮度偏移。
 * 按钮、双击轮心与键盘 Home/Delete 都由 `WheelsPanel` 接到这里，避免三条入口各写一份。
 */

import type { EditorStore } from "./store.ts";

export const WHEEL_PREFIXES = ["lift", "gamma", "gain", "offset"] as const;
export type WheelPrefix = (typeof WHEEL_PREFIXES)[number];

type WheelResetStore = Pick<EditorStore, "setParam" | "resetParam">;

export function resetWheel(
  store: WheelResetStore,
  prefix: WheelPrefix,
  onConfirm?: () => void,
): void {
  store.setParam(`${prefix}Hue`, 0);
  store.setParam(`${prefix}Sat`, 0);
  store.resetParam(`${prefix}Level`);
  // 三个参数属于同一次用户操作，只建一个撤销快照。
  onConfirm?.();
}
