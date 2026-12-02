/**
 * **色盘手感的运行时覆盖**（DEV / `pnpm debug:win` 才有入口；`specs/editor-color-grade.md` §Risks 1）。
 *
 * 手感三个数（`travel` / `soft` / `overflow`）只能在真机上拖着定：
 * 单测证明得了坐标算术，证明不了「跟不跟手」。这份覆盖让崔总能当场拧，
 * 定下来之后把值写回 `lib/wheel-feel.ts` 的 `WHEEL_FEEL_DEFAULT`，这里是空覆盖。
 *
 * 两条纪律（与 `lib/mask-debug.ts` 同款）：
 * 1. **只在开发期读取/写入**：生产构建（`pnpm build` / release）里 `DEV_BUILD` 为假，
 *    永远返回默认值、也永远不碰 `localStorage`；
 * 2. 它是**设备级偏好**，不进 profile / 哈希 / 撤销 / XMD。
 */

import { createSignal } from "solid-js";

import { DEV_BUILD } from "../../lib/dev-build.ts";
import { WHEEL_FEEL_DEFAULT, type WheelFeel } from "../../lib/wheel-feel.ts";

/** 存储键（设备级；改了形状就抬版本）。 */
const STORAGE_KEY = "raybend.wheel-feel.v1";

/** 调试面板里每个数的可调范围（不影响生产：生产只用默认值）。 */
export const WHEEL_FEEL_RANGES = Object.freeze({
  travel: { min: 12, max: 80, step: 1 },
  soft: { min: 4, max: 40, step: 0.5 },
  overflow: { min: 0.05, max: 2, step: 0.01 },
  fine: { min: 0.1, max: 1, step: 0.05 },
});

function sanitize(input: Partial<WheelFeel> | null | undefined): WheelFeel | null {
  if (input === null || input === undefined || typeof input !== "object") return null;
  const pick = (key: keyof WheelFeel): number => {
    const raw = input[key];
    const value = typeof raw === "number" && Number.isFinite(raw) ? raw : WHEEL_FEEL_DEFAULT[key];
    const range = WHEEL_FEEL_RANGES[key];
    return Math.min(range.max, Math.max(range.min, value));
  };
  return { travel: pick("travel"), soft: pick("soft"), overflow: pick("overflow"), fine: pick("fine") };
}

function load(): WheelFeel | null {
  if (!DEV_BUILD) return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    return sanitize(JSON.parse(raw) as Partial<WheelFeel>);
  } catch {
    // 坏 JSON / 读不到 localStorage：当没有覆盖，不影响主流程。
    return null;
  }
}

const [override, setOverride] = createSignal<WheelFeel | null>(load());

/** 当前生效的手感（面板每帧读它；没有覆盖就是产品默认）。 */
export function wheelFeel(): WheelFeel {
  return override() ?? WHEEL_FEEL_DEFAULT;
}

/** 是否有开发期的覆盖（调试面板据此显示「恢复默认」）。 */
export function wheelFeelOverridden(): boolean {
  return override() !== null;
}

/** 写一个覆盖（部分字段即可），DEV 之外是空操作。 */
export function setWheelFeel(patch: Partial<WheelFeel>): void {
  if (!DEV_BUILD) return;
  const next = sanitize({ ...wheelFeel(), ...patch });
  if (next === null) return;
  setOverride(next);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch (error) {
    // 存不下就只在这个会话里生效（DEV 覆盖，不影响主流程）。
    console.debug("[editor] wheel feel override not persisted", error); // i18n-exempt: 控制台诊断
  }
}

/** 清掉覆盖，回到产品默认。 */
export function resetWheelFeel(): void {
  if (!DEV_BUILD) return;
  setOverride(null);
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (error) {
    // 同 `setWheelFeel`：清不掉也先在这个会话里恢复默认。
    console.debug("[editor] wheel feel override not cleared", error); // i18n-exempt: 控制台诊断
  }
}
