/**
 * `SliderRow` —— 编辑右栏的**参数拉杆**（`.agents/memory/DESIGN.md` §14.10，人类 2026-09-23 定）。
 *
 * ```text
 * 曝光                                 +0.35      ← 上行：标签（小一号 / fg-2）居左，当前值（fg-1）居右
 * [-2] ──────●───────────── [+2]                  ← 下行：两端**可选**极值 + **等宽**轨道
 * ```
 *
 * 几条硬规则（都来自人类口述，别自作主张简化）：
 *
 * 1. **标签不与轨道同行**（英文标签铁定放不下）；当前值同行居右；
 * 2. **轨道等宽**：两端为极值预留**固定槽位**（`--spacing-pad-x` 的两倍 ≈ 40px）——
 *    不显示极值时**槽位仍然保留**，否则同一列里的轨道会左右不齐；
 * 3. **双极/单极决定填充方向**（`origin`），**把手位置只由当前值决定**；
 * 4. 未填充段用 `--slider-track`：**反色 + 50% 半透**（实心时会把主色填充线压下去，主次颠倒）。
 *
 * 几何 / 键盘 / 无障碍 / 指针捕获由 Ark UI 的 `Slider` 承载（`origin="center"` 正是 Zag
 * 为双极填充提供的开关）；这里只负责我们的排版与配色。
 *
 * ⚠️ 与 `components/ui/Slider.tsx` 的分工：那个是「图标 + 轨道」的**档位**滑块（网格尺寸在用），
 * 不需要标签 / 值 / 极值；本组件是**参数**滑块。两者骨架同源（都是 Ark Slider），
 * 但排版差异太大，硬合成一个会变成一个到处是开关的怪物。
 *
 * ⚠️ 与 `components/ui/SliderTrack.tsx` 的分工：轨道 / 填充 / 把手 / 极值槽位全在那里
 * （色轮的电平条也用它），本文件只管标签行与接线。
 */

import { Slider as ArkSlider } from "@ark-ui/solid";
import type { JSX } from "solid-js";

import { formatLimit, formatParamValue, type ParamSpec } from "./params.ts";
import { t } from "../../i18n/index.ts";
import { SliderTrack } from "../../components/ui/SliderTrack.tsx";

export interface SliderRowProps {
  spec: ParamSpec;
  value: number;
  onValueChange: (value: number) => void;
  /** 拖拽结束（W3 用它落库；本波只接不写） */
  onValueCommit?: (value: number) => void;
  /**
   * 拖拽开始 / 结束（人类 2026-09-24）：拖动中只算预览档，松手才补全尺寸。
   *
   * 起点认在**第一次值变化**上（Zag 的 slider 只有 `onValueChange` / `onValueChangeEnd`，
   * 没有 `onValueChangeStart`）：点标签、点空白都不会误报「在拖」；
   * 结束那条由 Zag 报，它带指针捕获 —— 拖到控件外面松手也算结束。
   */
  onDragStart?: () => void;
  onDragEnd?: () => void;
  /** 双击把手时恢复这根拉杆自己的基准值，由调用方负责落库。 */
  onReset?: () => void;
  disabled?: boolean;
  class?: string;
}

export function SliderRow(props: SliderRowProps): JSX.Element {
  const valueText = (): string => formatParamValue(props.spec, props.value);
  let changedDuringGesture = false;

  return (
    <ArkSlider.Root
      value={[props.value]}
      min={props.spec.min}
      max={props.spec.max}
      step={props.spec.step}
      // 双极参数的填充从正中长出（Zag 的 `origin`），单极从左端长
      origin={props.spec.origin === "center" ? "center" : "start"}
      disabled={props.disabled ?? false}
      onValueChange={(details) => {
        const next = details.value[0];
        if (typeof next === "number" && next !== props.value) {
          if (!changedDuringGesture) props.onDragStart?.();
          changedDuringGesture = true;
          props.onValueChange(next);
        }
      }}
      onValueChangeEnd={(details) => {
        const next = details.value[0];
        // 单击把手未改值时无需落库；双击重置只由 onReset 提交一次。
        if (!changedDuringGesture) return;
        changedDuringGesture = false;
        // 顺序要紧：先松开「拖动中」（松手这一下要补全尺寸），再落库
        props.onDragEnd?.();
        if (typeof next === "number") props.onValueCommit?.(next);
      }}
      class={["flex min-w-0 flex-col gap-0.5 select-none", props.class ?? ""]
        .filter(Boolean)
        .join(" ")}
    >
      {/* 上行：标签 + 当前值 */}
      <div class="flex items-baseline gap-2">
        <ArkSlider.Label class="min-w-0 overflow-hidden whitespace-nowrap fade-x-end fade-x-end-fit text-fs-0 text-fg-2">
          {t(props.spec.labelKey)}
        </ArkSlider.Label>
        <span class="flex-1" />
        <ArkSlider.ValueText class="shrink-0 text-fs-1 tabular-nums text-fg-1">
          {valueText()}
        </ArkSlider.ValueText>
      </div>

      {/* 下行：极值槽位（恒定）+ 轨道（与色轮电平条共用一份实现） */}
      <SliderTrack
        ariaLabel={t(props.spec.labelKey)}
        disabled={props.disabled}
        onReset={props.onReset}
        minLabel={props.spec.limits ? formatLimit(props.spec, "min") : null}
        maxLabel={props.spec.limits ? formatLimit(props.spec, "max") : null}
      />
    </ArkSlider.Root>
  );
}
