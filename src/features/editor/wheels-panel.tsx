/**
 * **色盘面板**（右栏第 3 组的第 2 个页签；`specs/editor-color-grade.md`）。
 *
 * ```text
 * ┌──────────────────────────────┐
 * │ 阴影           ⟳   中间调    ⟳ │   ← 2×2，每格 = 名字 + 重置按钮 + 色轮 + 电平条
 * │   ◯ 色轮              ◯ 色轮   │
 * │  ───●────           ───●────   │
 * │ 高光           ⟳   偏移      ⟳ │
 * └──────────────────────────────┘
 * ```
 *
 * 四路调色作用于**当前选中的层**（默认层 / 全图层 / 控制点层都行）：
 * 参数本身是 `target: layered`，所以层里的色盘与层共用同一条写入路径
 * （`store.setParam` 会按当前层写 `params` 或 `area.params`）。
 *
 * 这里只做接线：数字口径来自参数契约（`paramSpec`），几何与手感在
 * `components/ui/ColorWheel.tsx` + `lib/wheel-feel.ts`，本文件不重复一份。
 */

import { For, type JSX } from "solid-js";

import { ColorWheel } from "../../components/ui/ColorWheel.tsx";
import { paramSpec } from "./params.ts";
import { wheelFeel } from "./wheel-debug.ts";
import { resetWheel, WHEEL_PREFIXES, type WheelPrefix } from "./wheel-reset.ts";
import { t } from "../../i18n/index.ts";
import type { MessageKey } from "../../i18n/index.ts";
import type { EditorStore } from "./store.ts";

/** 四个轮子：id 前缀 + 文案 key。顺序即界面顺序（2×2，先上排后下排）。 */
const WHEELS = [
  { prefix: WHEEL_PREFIXES[0], labelKey: "editor.wheels.lift" },
  { prefix: WHEEL_PREFIXES[1], labelKey: "editor.wheels.gamma" },
  { prefix: WHEEL_PREFIXES[2], labelKey: "editor.wheels.gain" },
  { prefix: WHEEL_PREFIXES[3], labelKey: "editor.wheels.offset" },
] as const satisfies readonly { prefix: WheelPrefix; labelKey: MessageKey }[];

export interface WheelsPanelProps {
  store: EditorStore;
  /** 有没有可以编辑的照片（锁定 / 空态时整块禁用）。 */
  enabled: boolean;
  /** 松手落库（与拉杆同一条路：`EditorWorkspace.confirmEdit`）。 */
  onConfirm?: () => void;
  class?: string;
}

export function WheelsPanel(props: WheelsPanelProps): JSX.Element {
  const id = (prefix: string, suffix: "Hue" | "Sat" | "Level"): string => `${prefix}${suffix}`;
  const value = (wheelPrefix: string): { hue: number; sat: number; level: number } => ({
    hue: props.store.paramValue(id(wheelPrefix, "Hue")),
    sat: props.store.paramValue(id(wheelPrefix, "Sat")),
    level: props.store.paramValue(id(wheelPrefix, "Level")),
  });
  const levelRange = (): { min: number; max: number; step: number } => {
    const spec = paramSpec("liftLevel");
    return { min: spec?.min ?? -100, max: spec?.max ?? 100, step: spec?.step ?? 1 };
  };

  return (
    <div
      class={["grid grid-cols-2 gap-x-3.5 gap-y-2", props.class ?? ""].filter(Boolean).join(" ")}
      data-editor-wheels
    >
      <For each={WHEELS}>
        {(wheel) => (
          <ColorWheel
            label={t(wheel.labelKey)}
            value={value(wheel.prefix)}
            levelRange={levelRange()}
            feel={wheelFeel()}
            disabled={!props.enabled}
            onChange={(patch) => {
              if (patch.hue !== undefined) props.store.setParam(id(wheel.prefix, "Hue"), patch.hue);
              if (patch.sat !== undefined) props.store.setParam(id(wheel.prefix, "Sat"), patch.sat);
              if (patch.level !== undefined) {
                props.store.setParam(id(wheel.prefix, "Level"), patch.level);
              }
            }}
            onCommit={() => props.onConfirm?.()}
            onGestureStart={() => props.store.beginParamDrag()}
            onGestureEnd={() => props.store.endParamDrag()}
            onReset={() => resetWheel(props.store, wheel.prefix, props.onConfirm)}
            onResetLevel={() => {
              props.store.resetParam(id(wheel.prefix, "Level"));
              props.onConfirm?.();
            }}
          />
        )}
      </For>
    </div>
  );
}
