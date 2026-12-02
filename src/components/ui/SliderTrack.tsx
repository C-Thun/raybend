/**
 * **拉杆的轨道块**（轨道 + 填充 + 把手 + 可选的两端极值槽位）。
 *
 * 抽出来的原因（`specs/editor-color-grade.md` §组件）：色轮的电平条和参数拉杆是
 * **同一件事的两种排版** —— 一样是 2px 轨道、主色填充、圆形把手、双击复位。
 * 写第二份就是「同一个手势两种手感」（`AGENTS.md` §2.12）。
 *
 * 分工：
 * - `features/editor/SliderRow.tsx`：标签行 + 极值槽位 + 本组件（参数拉杆）；
 * - `components/ui/ColorWheel.tsx`：色轮 + 本组件（紧凑电平条，无槽位）。
 *
 * ⚠️ 必须渲染在 `ArkSlider.Root` 里面（Ark 的三件套靠上下文），本组件只负责排版。
 */

import { Slider as ArkSlider } from "@ark-ui/solid";
import { Show, type JSX } from "solid-js";

export interface SliderTrackProps {
  /** 读屏用的名字（把手里的隐藏 input 用它）。 */
  ariaLabel: string;
  disabled?: boolean;
  /** 双击把手复位（参数拉杆与电平条同一条手势）。 */
  onReset?: () => void;
  /**
   * 两端的极值槽位：`undefined` = 不显示**也不占位**（色轮电平条，112px 放不下）；
   * `null` = 占位但空白（参数拉杆不显示极值时仍要等宽）。
   */
  minLabel?: string | null;
  maxLabel?: string | null;
  /** 把手尺寸：`md` = 14px（参数拉杆），`sm` = 10px（紧凑电平条）。 */
  thumb?: "md" | "sm";
  class?: string;
}

export function SliderTrack(props: SliderTrackProps): JSX.Element {
  const showSlots = (): boolean => props.minLabel !== undefined || props.maxLabel !== undefined;
  return (
    <div class={["flex items-center gap-gap", props.class ?? ""].filter(Boolean).join(" ")}>
      <Show when={showSlots()}>
        <LimitSlot text={props.minLabel ?? null} side="min" />
      </Show>
      <ArkSlider.Control class="relative flex min-w-0 flex-1 items-center">
        <ArkSlider.Track class="relative h-1 w-full rounded-full bg-slider-track">
          <ArkSlider.Range class="absolute h-full rounded-full bg-brand" />
        </ArkSlider.Track>
        {/*
          Thumb 必须带自己的尺寸类：Ark 只给位置（`--slider-thumb-offset-*`），
          不给大小 —— 不给尺寸会退化成一个 0×0 的点，看起来「把手不见了」。
        */}
        <ArkSlider.Thumb
          index={0}
          onDblClick={(event) => {
            if (props.disabled === true) return;
            event.preventDefault();
            event.stopPropagation();
            props.onReset?.();
          }}
          class={[
            "block rounded-full bg-brand shadow-ui outline-none",
            props.thumb === "sm" ? "size-2.5" : "size-3.5",
            "transition-transform hover:scale-110 focus-visible:scale-110",
            "data-[dragging]:scale-110 data-[dragging]:ring-2 data-[dragging]:ring-brand/40",
          ].join(" ")}
        >
          <ArkSlider.HiddenInput aria-label={props.ariaLabel} />
        </ArkSlider.Thumb>
      </ArkSlider.Control>
      <Show when={showSlots()}>
        <LimitSlot text={props.maxLabel ?? null} side="max" />
      </Show>
    </div>
  );
}

/**
 * 极值槽位：**宽度恒定**（40px），有没有文字都占着。
 *
 * 这就是「轨道等宽」的实现方式 —— 不给极值的时候若把槽位也去掉，
 * 上下两根拉杆的轨道就会左右不齐（人类 2026-09-23 特意点过这一条）。
 */
function LimitSlot(props: { text: string | null; side: "min" | "max" }): JSX.Element {
  return (
    <span
      class={[
        "w-10 shrink-0 text-fs-0 tabular-nums text-fg-3",
        props.side === "min" ? "text-right" : "text-left",
        props.text === null ? "opacity-0" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      aria-hidden={props.text === null ? "true" : undefined}
    >
      <Show when={props.text !== null} fallback={"0"}>
        {props.text}
      </Show>
    </span>
  );
}
