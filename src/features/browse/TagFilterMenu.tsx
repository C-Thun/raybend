/**
 * 标签**筛选**菜单（崔总 2026-10-11：导出需要标签筛选；2026-10-25 加搜索）。
 *
 * 三条边界：
 *
 * 1. **只筛不设置** —— 不像浏览工具条的标签按钮那样打开 `TagDialog`，点这里的标签只改筛选条件；
 * 2. **不识别** —— 没有 AI 识别标签的入口（那是浏览侧的事）；
 * 3. **组内或**：多个标签条件是「命中任一」（与 `filter.tags` 的既有语义一致，`store/query.rs`）。
 *
 * 挑标签的界面本身在 `TagPickerMenu`（**全项目唯一一份**，自动桶规则弹窗也用它）；
 * 这里只负责把它接到筛选状态上。
 */

import { IconTag } from "@tabler/icons-solidjs";
import { createMemo, onMount, type JSX } from "solid-js";

import { ButtonTip } from "../../components/ui/Tooltip.tsx";
import { t } from "../../i18n/index.ts";
import type { BrowseStore } from "./store.ts";
import type { TagChoice } from "./tag-filter.ts";
import { TagPickerMenu } from "./TagPickerMenu.tsx";

export function TagFilterMenu(props: { store: BrowseStore }): JSX.Element {
  onMount(() => void props.store.loadTags());

  const ids = (): readonly number[] => props.store.filter().tags ?? [];
  const label = (): string => t("browse.filterByTag");
  const choices = createMemo<TagChoice[]>(() =>
    (props.store.tags() ?? []).map((tag) => ({ key: String(tag.id), label: tag.name })),
  );

  return (
    <TagPickerMenu
      label={label()}
      choices={choices()}
      selected={ids().map(String)}
      onToggle={(key) => {
        const id = Number(key);
        if (!Number.isSafeInteger(id)) return;
        const current = ids();
        props.store.patchFilter({
          tags: current.includes(id)
            ? current.filter((one) => one !== id)
            : [...current, id],
        });
      }}
      trigger={(trigger) => (
        <button
          {...trigger}
          type="button"
          aria-label={label()}
          class={[
            "flex size-7 items-center justify-center rounded-ui",
            ids().length > 0
              ? "bg-state-selected text-fg-1"
              : "text-fg-2 hover:bg-state-hover hover:text-fg-1",
          ].join(" ")}
        >
          {/*
            提示挂在内层的图标上：菜单触发器已经把 `ref`/键盘事件占在按钮上，
            再叠一层 Tooltip 的触发属性会互相踩；内层铺满按钮、命中不丢。
          */}
          <ButtonTip content={label()}>
            {(tipProps) => (
              <span {...tipProps} class="flex size-full items-center justify-center">
                <IconTag size={16} />
              </span>
            )}
          </ButtonTip>
        </button>
      )}
    />
  );
}
