/**
 * `ColorWheel` —— 编辑右栏「色盘」里的**一个色轮单元格**（`specs/editor-color-grade.md`）。
 *
 * ```text
 * 阴影                          ⟳       ← 名字（fg-2）+ 重置按钮（整轮归位）
 *      ╭─────────╮                       ← 色环（96）+ 内盘（66）+ 十字 + 中心点（6，双击复位）
 *      │    ⊙    │                        准星（9）按饱和半径走，最远到盘边（travel = 30px）
 *      ╰─────────╯                        环外 12 颗小珠 = 越界计量（拖出盘外继续加才点亮）
 *  ─────●────────────                     ← 电平条（与参数拉杆共用 `SliderTrack`）
 * ```
 *
 * 三条与别处不同的手感（`lib/wheel-feel.ts` 是唯一的数学出处）：
 * 1. **相对拖动**：按下后鼠标隐去，准星按**位移**走；指针停在哪不重要；
 * 2. **盘面只放常用区间**：盘内 0→满盘 = 饱和 0→17，强染色靠拖出盘外续加；
 * 3. **单击跳点、双击轮心复位**：中心 22px 是复位热区（视觉只有 6px）。
 *
 * 右上角原来是「电平数值槽」（拖动中改显 H/S）—— 2026-12-14 崔总：
 * 那个数字平时恒为 0、偶尔因电平拖动跳一下，**跟盘面拖动无关**，看着莫名其妙；
 * 换成**重置按钮**（与 DaVinci 同位置）：一次把偏色（色相 + 饱和）与亮度（电平）都归零。
 * 双击轮心走同一条重置（整轮），双击电平条把手只回亮度 —— 两条路都保留。
 *
 * 这个组件不知道参数表、不碰 store：它只发 `onChange / onCommit / onReset`，
 * 数字口径由调用方给（`levelRange`）。这样它才能被别处复用。
 */

import { Slider as ArkSlider } from "@ark-ui/solid";
import { createSignal, For, Show, type JSX } from "solid-js";
import { IconRefresh } from "@tabler/icons-solidjs";

import { IconButton } from "./Button.tsx";
import { SliderTrack } from "./SliderTrack.tsx";
import { t } from "../../i18n/index.ts";
import {
  CENTER_HIT_RADIUS,
  CLICK_SLOP,
  WHEEL_FEEL_DEFAULT,
  dragToValue,
  hueDirection,
  movement,
  overflowFraction,
  pointToValue,
  satToDistance,
  type WheelFeel,
  type WheelValue,
} from "../../lib/wheel-feel.ts";

/** 盘面几何（与画稿 `wrChrome` 逐项对齐；改一处要连 `--wheel-ring-mask` 一起核）。 */
const BOX = 108;
const RING = 96;
const DISC = 66;
const PUCK = 9;
const CENTER_DOT = 6;
const GAUGE_RADIUS = 51.5;
const GAUGE_BEAD = 3.6;
const GAUGE_COUNT = 12;

const CENTER = BOX / 2;
const RING_INSET = (BOX - RING) / 2;
const DISC_INSET = (BOX - DISC) / 2;

export interface ColorWheelValue extends WheelValue {
  level: number;
}

export interface ColorWheelProps {
  /** 已翻译的轮名（阴影 / 中间调 / 高光 / 偏移）。 */
  label: string;
  value: ColorWheelValue;
  /** 电平条的数值域（来自参数契约，组件自己不猜）。 */
  levelRange: { min: number; max: number; step: number };
  disabled?: boolean;
  /** DEV 可覆盖的手感常数；缺省用产品默认。 */
  feel?: WheelFeel;
  onChange: (patch: Partial<ColorWheelValue>) => void;
  /** 手势开始 / 结束（拖动中只走预览档，与拉杆的 `beginParamDrag` 同口径）。 */
  onGestureStart?: () => void;
  onGestureEnd?: () => void;
  /** 一次手势结束（松手 / 键盘动作）—— 调用方据此落库与建快照。 */
  onCommit: () => void;
  /** 双击轮心 / 点重置按钮：**整轮归位**（色相、饱和、电平） */
  onReset: () => void;
  /** 双击电平条把手：只有电平回中性 */
  onResetLevel: () => void;
  class?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundSat(value: number): number {
  return Math.round(value * 10) / 10;
}

function wrapHue(value: number): number {
  return ((value % 360) + 360) % 360;
}

export function ColorWheel(props: ColorWheelProps): JSX.Element {
  const [dragging, setDragging] = createSignal(false);
  let surface: HTMLDivElement | undefined;
  let gesture: {
    startX: number;
    startY: number;
    from: WheelValue;
    fine: boolean;
    moved: boolean;
  } | null = null;
  let levelChanged = false;

  const feel = (): WheelFeel => props.feel ?? WHEEL_FEEL_DEFAULT;
  const enabled = (): boolean => props.disabled !== true;

  /** 盘面中心在屏幕上的位置（指针事件都是 clientX/Y）。 */
  const centerOnScreen = (): { x: number; y: number } => {
    const rect = surface?.getBoundingClientRect();
    if (rect === undefined) return { x: 0, y: 0 };
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };

  const commitValue = (patch: Partial<ColorWheelValue>): void => {
    props.onChange(patch);
    props.onCommit();
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (!enabled() || event.button !== 0) return;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    gesture = {
      startX: event.clientX,
      startY: event.clientY,
      from: { hue: props.value.hue, sat: props.value.sat },
      // Shift 只在**起手**判定：中途按下/松开都不改变这个手势的速率（避免跳变）。
      fine: event.shiftKey,
      moved: false,
    };
    setDragging(true);
    props.onGestureStart?.();
    event.preventDefault();
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (gesture === null) return;
    const delta = { x: event.clientX - gesture.startX, y: event.clientY - gesture.startY };
    if (!gesture.moved) {
      if (movement({ x: 0, y: 0 }, delta) < CLICK_SLOP) return;
      gesture.moved = true;
    }
    const next = dragToValue(gesture.from, delta, feel(), gesture.fine);
    props.onChange({ hue: wrapHue(next.hue), sat: roundSat(next.sat) });
  };

  const finishGesture = (event: PointerEvent, cancelled: boolean): void => {
    if (gesture === null) return;
    const moved = gesture.moved;
    gesture = null;
    setDragging(false);
    props.onGestureEnd?.();
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    } catch {
      // 指针已经不在捕获里（取消了 / 窗口失焦）：不用处理。
    }
    if (moved) {
      if (!cancelled) props.onCommit();
      return;
    }
    if (cancelled) return;
    // 单击：落在中心热区里**不跳**（那是复位的热区，留给双击），别处直接跳到该点。
    const center = centerOnScreen();
    const offset = { x: event.clientX - center.x, y: event.clientY - center.y };
    if (Math.hypot(offset.x, offset.y) <= CENTER_HIT_RADIUS) return;
    const next = pointToValue(offset, feel());
    commitValue({ hue: wrapHue(next.hue), sat: roundSat(next.sat) });
  };

  const onDoubleClick = (event: MouseEvent): void => {
    if (!enabled()) return;
    const center = centerOnScreen();
    if (Math.hypot(event.clientX - center.x, event.clientY - center.y) > CENTER_HIT_RADIUS) return;
    event.preventDefault();
    props.onReset();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!enabled()) return;
    const step = event.shiftKey ? 10 : 1;
    if (event.key === "Home" || event.key === "Delete") {
      event.preventDefault();
      props.onReset();
      return;
    }
    let patch: Partial<ColorWheelValue> | null = null;
    if (event.key === "ArrowLeft") patch = { hue: wrapHue(props.value.hue - step) };
    else if (event.key === "ArrowRight") patch = { hue: wrapHue(props.value.hue + step) };
    else if (event.key === "ArrowUp") patch = { sat: roundSat(clamp(props.value.sat + step * 0.5, 0, 100)) };
    else if (event.key === "ArrowDown") patch = { sat: roundSat(clamp(props.value.sat - step * 0.5, 0, 100)) };
    if (patch === null) return;
    event.preventDefault();
    commitValue(patch);
  };

  /**
   * 整轮是否已偏离中性 —— 决定重置按钮亮不亮。
   *
   * 只看饱和与亮度：色相在饱和为 0 时不影响画面，单独归零没有意义。
   */
  const dirty = (): boolean => props.value.sat !== 0 || Math.round(props.value.level) !== 0;

  /** 准星位置：距离在盘内夹到当前手感的行程（越界时准星贴边）。 */
  const puck = (): { x: number; y: number } => {
    const direction = hueDirection(props.value.hue);
    // 行程必须读 `feel`：DEV 面板可以改它，写死 30 会让调试时准星与数值脱节。
    const distance = Math.min(feel().travel, satToDistance(props.value.sat, feel()));
    return {
      x: CENTER + direction.x * distance - PUCK / 2,
      y: CENTER + direction.y * distance - PUCK / 2,
    };
  };

  /** 越界计量：12 颗小珠从正上方顺时针点亮。 */
  const beads = (): { x: number; y: number; lit: boolean }[] => {
    const fraction = overflowFraction({ hue: props.value.hue, sat: props.value.sat }, feel());
    const lit = fraction <= 0 ? 0 : Math.ceil(fraction * GAUGE_COUNT);
    return Array.from({ length: GAUGE_COUNT }, (_, index) => {
      const direction = hueDirection((index * 360) / GAUGE_COUNT);
      return {
        x: CENTER + direction.x * GAUGE_RADIUS - GAUGE_BEAD / 2,
        y: CENTER + direction.y * GAUGE_RADIUS - GAUGE_BEAD / 2,
        lit: index < lit,
      };
    });
  };

  const levelLabel = (): string => t("editor.wheels.levelOf", { wheel: props.label });

  return (
    <div
      class={["flex min-w-0 flex-col gap-1 select-none", props.class ?? ""]
        .filter(Boolean)
        .join(" ")}
      data-color-wheel
    >
      {/* 上行：轮名 + 重置（整轮：偏色 + 亮度） */}
      <div class="flex h-6 items-center gap-1">
        {/*
          ⚠️ 这里**不能**加 `fade-x-end-fit`（2026-12-14 实测）：那个类是给「随内容收缩」的盒子
          让出渐隐区的（`padding-right:20px` + `margin-right:-20px`），而本行名字是 `flex-1`
          （宽度由外层给足）—— 再叠 -fit 会把 border box 撑得比槽位宽 8px，
          超出部分被右栏纵向滚动容器算进 `scrollWidth`，色盘页签就会冒横向滚动条
          （266 vs 258）。盒子由外层给足时只用 `.fade-x-end`。
        */}
        <span class="min-w-0 flex-1 overflow-hidden whitespace-nowrap fade-x-end text-fs-0 text-fg-2">
          {props.label}
        </span>
        <IconButton
          label={t("editor.wheels.reset")}
          disabled={props.disabled === true || !dirty()}
          onClick={() => props.onReset()}
        >
          <IconRefresh size={14} aria-hidden="true" />
        </IconButton>
      </div>

      {/* 盘面（整个 108 方框都是热区，含环外的越界计） */}
      <div
        ref={surface}
        role="slider"
        tabindex={enabled() ? 0 : -1}
        aria-label={props.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={props.value.sat}
        aria-valuetext={t("editor.wheels.aria", {
          hue: Math.round(props.value.hue),
          sat: props.value.sat.toFixed(1),
        })}
        aria-disabled={enabled() ? undefined : "true"}
        class={[
          "relative shrink-0 self-center rounded-full outline-none",
          dragging() ? "cursor-none" : "cursor-crosshair",
          "focus-visible:ring-2 focus-visible:ring-brand/50",
          enabled() ? "" : "opacity-50",
        ]
          .filter(Boolean)
          .join(" ")}
        style={{ width: `${BOX}px`, height: `${BOX}px`, "touch-action": "none" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => finishGesture(event, false)}
        onPointerCancel={(event) => finishGesture(event, true)}
        onDblClick={onDoubleClick}
        onKeyDown={onKeyDown}
      >
        {/* 色环：色相渐变（令牌）挖成环带 */}
        <div
          class="pointer-events-none absolute rounded-full"
          style={{
            left: `${RING_INSET}px`,
            top: `${RING_INSET}px`,
            width: `${RING}px`,
            height: `${RING}px`,
            "background-image": "var(--wheel-ring)",
            "mask-image": "var(--wheel-ring-mask)",
          }}
        />
        {/* 内盘 */}
        <div
          class="pointer-events-none absolute rounded-full bg-surface-bar"
          style={{
            left: `${DISC_INSET}px`,
            top: `${DISC_INSET}px`,
            width: `${DISC}px`,
            height: `${DISC}px`,
          }}
        />
        {/* 十字 */}
        <div
          class="pointer-events-none absolute h-px bg-fg-3/40"
          style={{ left: `${DISC_INSET}px`, top: `${CENTER}px`, width: `${DISC}px` }}
        />
        <div
          class="pointer-events-none absolute w-px bg-fg-3/40"
          style={{ left: `${CENTER}px`, top: `${DISC_INSET}px`, height: `${DISC}px` }}
        />
        {/* 越界计：12 颗小珠（只在饱和超过盘面量程时点亮） */}
        <For each={beads()}>
          {(bead) => (
            <div
              class={[
                "pointer-events-none absolute rounded-full transition-colors",
                bead.lit ? "bg-fg-1" : "bg-surface-layer",
              ].join(" ")}
              style={{
                left: `${bead.x}px`,
                top: `${bead.y}px`,
                width: `${GAUGE_BEAD}px`,
                height: `${GAUGE_BEAD}px`,
              }}
            />
          )}
        </For>
        {/* 中心点：双击复位（视觉 6px，热区 22px 由 `CENTER_HIT_RADIUS` 判） */}
        <div
          class="pointer-events-none absolute rounded-full bg-fg-3 transition-colors"
          style={{
            left: `${CENTER - CENTER_DOT / 2}px`,
            top: `${CENTER - CENTER_DOT / 2}px`,
            width: `${CENTER_DOT}px`,
            height: `${CENTER_DOT}px`,
          }}
        />
        {/* 准星 */}
        <Show when={props.value.sat > 0.05}>
          <div
            class="pointer-events-none absolute rounded-full bg-fg-1 ring-1 ring-surface-main"
            style={{
              left: `${puck().x}px`,
              top: `${puck().y}px`,
              width: `${PUCK}px`,
              height: `${PUCK}px`,
            }}
          />
        </Show>
      </div>

      {/* 电平条：与参数拉杆共用 `SliderTrack`（紧凑档，不带极值槽位） */}
      <ArkSlider.Root
        value={[props.value.level]}
        min={props.levelRange.min}
        max={props.levelRange.max}
        step={props.levelRange.step}
        origin="center"
        disabled={props.disabled ?? false}
        onValueChange={(details) => {
          const next = details.value[0];
          if (typeof next !== "number" || next === props.value.level) return;
          // 电平条与盘面 / 参数拉杆同一条口径：拖动中只算预览档，松手补全尺寸。
          if (!levelChanged) props.onGestureStart?.();
          levelChanged = true;
          props.onChange({ level: next });
        }}
        onValueChangeEnd={() => {
          if (!levelChanged) return;
          levelChanged = false;
          props.onGestureEnd?.();
          props.onCommit();
        }}
        class="w-full"
      >
        <SliderTrack
          thumb="sm"
          ariaLabel={levelLabel()}
          disabled={props.disabled}
          onReset={props.onResetLevel}
        />
      </ArkSlider.Root>
    </div>
  );
}
