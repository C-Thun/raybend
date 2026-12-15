/**
 * ScrollBar / ScrollBox（.agents/memory/DESIGN.md §10.1 #15、§8.9）。
 *
 * `ScrollBox` = 「可滚动的内容区」，滚动条样式来自 `src/styles/scrollbar.css`：
 *   默认   滑块用注释色派生的半透明色（几乎不抢视线）
 *   指向   滑块提亮（`fg-2` 派生）
 *   拖拽   同指向态
 *
 * 选型理由写在 `scrollbar.css` 里（一句话：不牺牲系统惯性滚动与触控板手势）。
 * 这个组件只负责把「可滚动」这件事做对：
 *   - `min-h-0`：flex 子项默认 `min-height:auto`，不写这个就会把容器撑破而不是滚动
 *   - `overscroll-contain`：滚到头不要把滚动传递给外层（避免「滚着滚着整页跳了」）
 *
 * ## 两种「条的形态」（`bar`，2026-12-09 崔总定）
 *
 * 规则：**滚动条只有一级** —— 滚动区的祖先链上还有滚动区时，它就是「二级滚动」，
 * 不再画条，改用「无条 + 边缘 10px 淡出 + 三角提示」（画稿 `design/scroll-hint.ptr`、
 * 规格 `design/scroll-hint.md`）。同级并列的两个滚动区都算一级，各留细滚动条。
 *
 * | bar      | 用途 | 表现 |
 * | -------- | ---- | ---- |
 * | `auto`（默认） | 一级（列的主滚动区） | 细滚动条 + `scrollbar-gutter: stable` 槽位 |
 * | `hint`   | 二级（嵌在滚动区里） | 不画条、不占宽；能滚的方向 10px 淡出 + 8×5 三角（`fg-accent`），滚到头消失 |
 *
 * `hint` 只对纵向滚动有意义；它需要「包装层 + 滚动层」两层，所以**只在 bar="hint" 时**
 * 渲染包装层（默认分支保持原来那个单 div，调用点零变化）。
 *
 * 尺寸契约：调用方的 `class` 落在**滚动层**（与默认分支同一个盒子，`max-h-*` / `flex-1` 语义不变）；
 * 包装层固定 `flex-1`，在块级父级里是惰性、在 flex 列里跟着填满。
 */

import { createEffect, createSignal, onCleanup, Show, splitProps, type JSX } from "solid-js";

export interface ScrollBoxProps extends JSX.HTMLAttributes<HTMLDivElement> {
  /** 只滚纵向 / 只滚横向 / 都滚 */
  axis?: "y" | "x" | "both";
  /** 条的形态：`auto` = 一级细滚动条（默认）；`hint` = 二级无条 + 淡出 + 三角 */
  bar?: "auto" | "hint";
}

type ScrollEdge = "none" | "top" | "bottom" | "both";

export function ScrollBox(props: ScrollBoxProps) {
  const [local, rest] = splitProps(props, ["axis", "class", "bar", "children"]);

  const axis = () => local.axis ?? "y";
  const hint = () => local.bar === "hint" && axis() === "y";

  /*
   * `data-scroll-edge` 挂在**包装层**上（不是滚动层）：
   *   * 滚动层的 mask 由 `[data-scroll-edge=…] > .scroll-hint` 选到；
   *   * 两枚三角是滚动层的**兄弟**（必须在 mask 外面，否则会被淡出吃掉）。
   */
  const [edge, setEdge] = createSignal<ScrollEdge>("none");
  let viewport: HTMLDivElement | undefined;
  let frame = 0;

  /** 只按「该方向还有没有内容」判定，阈值 1px（`design/scroll-hint.md` §4） */
  const recompute = (): void => {
    const el = viewport;
    if (el === undefined) return;
    const up = el.scrollTop > 1;
    const down = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    setEdge(up ? (down ? "both" : "top") : down ? "bottom" : "none");
  };

  /** 滚动 / 尺寸 / 内容三路变更都可能改判定，合并到一帧里算 */
  const schedule = (): void => {
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      recompute();
    });
  };

  createEffect(() => {
    const el = viewport;
    if (el === undefined) return;
    /*
     * 自己那条监听器用**原生 listener**（而不是 `onScroll` 回调）：
     * `onScroll` 属性的类型是 `EventHandlerUnion`（可以是 `[handler, data]` 形式），
     * 拆出来再调会丢类型；两套机制并存也不冲突 —— 调用方传的 `onScroll` 仍然照常绑定。
     */
    el.addEventListener("scroll", schedule, { passive: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(el);
    // 内容高度变了（换照片 / EXIF 行数变化）但滚动层本身尺寸没变时，ResizeObserver 不报
    const mutation = new MutationObserver(schedule);
    mutation.observe(el, { childList: true, subtree: true, characterData: true });
    recompute();
    onCleanup(() => {
      el.removeEventListener("scroll", schedule);
      resize.disconnect();
      mutation.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
    });
  });

  return (
    <Show
      when={hint()}
      fallback={
        <div
          {...rest}
          class={[
            "min-h-0 min-w-0 flex-1 overscroll-contain",
            /*
             * 纵向滚动一律带 `scroll-y-reserved`：**滚动条落在预留空间里**
             * （人类 2026-09-23 定的全局规则，见 `.agents/memory/DESIGN.md` §8.9 与 `scrollbar.css`）。
             * 写进组件而不是每个调用点各写一遍：这是「可滚动」这件事本身的一部分，
             * 漏写就会重新出现「滚动条一出现、内容缩一下」的抽动。
             */
            axis() === "y" ? "scroll-y-reserved overflow-x-hidden" : "",
            axis() === "x" ? "overflow-x-auto overflow-y-hidden" : "",
            axis() === "both" ? "scroll-both overscroll-contain" : "",
            local.class ?? "",
          ]
            .filter(Boolean)
            .join(" ")}
        >
          {local.children}
        </div>
      }
    >
      <div
        class="scroll-hint-frame relative flex min-h-0 min-w-0 flex-1 flex-col"
        data-scroll-edge={edge()}
      >
        <div
          {...rest}
          ref={viewport}
          class={["scroll-hint min-h-0 min-w-0 grow shrink basis-auto overscroll-contain", local.class ?? ""]
            .filter(Boolean)
            .join(" ")}
        >
          {local.children}
        </div>
        {/* 三角是纯提示：不接受点击、不进无障碍树（`design/scroll-hint.md` §5） */}
        <span class="scroll-hint-arrow scroll-hint-arrow-top" aria-hidden="true">
          <svg width="8" height="5" viewBox="0 0 8 5" class="text-fg-accent">
            <path d="M0 5 L4 0 L8 5 Z" fill="currentColor" />
          </svg>
        </span>
        <span class="scroll-hint-arrow scroll-hint-arrow-bottom" aria-hidden="true">
          <svg width="8" height="5" viewBox="0 0 8 5" class="text-fg-accent">
            <path d="M0 0 L4 5 L8 0 Z" fill="currentColor" />
          </svg>
        </span>
      </div>
    </Show>
  );
}
