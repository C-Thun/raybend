/**
 * **色盘手感的调试面板**（只有 DEV / `pnpm debug:win` 里存在这个入口）。
 *
 * 手感的三个数（盘内行程 / 满盘饱和 / 越界速率）只能在真机上拖着定 —— 单测证明得了
 * 坐标算术，证明不了「跟不跟手」。这里拧完立刻生效（`features/editor/wheel-debug.ts`
 * 存的是设备级覆盖），定下来之后把数字写回 `lib/wheel-feel.ts` 的 `WHEEL_FEEL_DEFAULT`。
 *
 * 边界（与 `MaskDebugDialog` 同一套规矩）：
 * * 只在调试构建里挂载（`TitleBar` 的 DEV 分支 + 惰性加载）；
 * * 生产构建里整条分支被摇掉，`wheel-debug.ts` 的读写也都被 `DEV_BUILD` 挡住；
 * * 不是用户功能：不进命令面板、不给快捷键。
 */

import { For, type JSX } from "solid-js";

import { Button } from "../components/ui/Button.tsx";
import { Dialog } from "../components/ui/Dialog.tsx";
import { t } from "../i18n/index.ts";
import type { MessageKey } from "../i18n/index.ts";
import { WHEEL_FEEL_DEFAULT, type WheelFeel } from "../lib/wheel-feel.ts";
import {
  WHEEL_FEEL_RANGES,
  resetWheelFeel,
  setWheelFeel,
  wheelFeel,
  wheelFeelOverridden,
} from "../features/editor/wheel-debug.ts";

/** 一行一个旋钮（键 → 文案 / 单位）。 */
const ROWS: readonly { key: keyof WheelFeel; labelKey: MessageKey; decimals: number }[] = [
  { key: "travel", labelKey: "debug.wheels.travel", decimals: 0 },
  { key: "soft", labelKey: "debug.wheels.soft", decimals: 1 },
  { key: "overflow", labelKey: "debug.wheels.overflow", decimals: 2 },
  { key: "fine", labelKey: "debug.wheels.fine", decimals: 2 },
];

export interface WheelDebugDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function WheelDebugDialog(props: WheelDebugDialogProps): JSX.Element {
  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={t("debug.wheels.title")}
      footer={
        <div class="flex items-center justify-end gap-2">
          <Button variant="secondary" onClick={() => resetWheelFeel()}>
            {t("debug.wheels.reset")}
          </Button>
          <Button variant="primary" onClick={() => props.onOpenChange(false)}>
            {t("common.close")}
          </Button>
        </div>
      }
    >
      <div class="flex flex-col gap-4">
        <p class="text-fs-1 text-fg-2">{t("debug.wheels.help")}</p>
        <For each={ROWS}>
          {(row) => {
            const range = WHEEL_FEEL_RANGES[row.key];
            return (
              <label class="flex flex-col gap-1">
                <span class="flex items-baseline gap-2">
                  <span class="flex-1 text-fs-1 text-fg-2">{t(row.labelKey)}</span>
                  <span class="tabular-nums text-fs-1 text-fg-1">
                    {wheelFeel()[row.key].toFixed(row.decimals)}
                  </span>
                </span>
                <input
                  type="range"
                  min={range.min}
                  max={range.max}
                  step={range.step}
                  value={wheelFeel()[row.key]}
                  class="w-full accent-brand"
                  onInput={(event) => {
                    const value = Number(event.currentTarget.value);
                    if (Number.isFinite(value)) setWheelFeel({ [row.key]: value });
                  }}
                />
              </label>
            );
          }}
        </For>
        <p class="text-fs-0 text-fg-3">
          {t("debug.wheels.current", {
            travel: wheelFeel().travel.toFixed(0),
            soft: wheelFeel().soft.toFixed(1),
            overflow: wheelFeel().overflow.toFixed(2),
            fine: wheelFeel().fine.toFixed(2),
            state: wheelFeelOverridden() ? t("debug.wheels.stateOverride") : t("debug.wheels.stateDefault"),
          })}
        </p>
        <p class="text-fs-0 text-fg-3">
          {t("debug.wheels.defaults", {
            travel: WHEEL_FEEL_DEFAULT.travel.toFixed(0),
            soft: WHEEL_FEEL_DEFAULT.soft.toFixed(1),
            overflow: WHEEL_FEEL_DEFAULT.overflow.toFixed(2),
            fine: WHEEL_FEEL_DEFAULT.fine.toFixed(2),
          })}
        </p>
      </div>
    </Dialog>
  );
}

export default WheelDebugDialog;
