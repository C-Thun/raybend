/**
 * 标签选择菜单（**全项目唯一一份「挑标签」界面**）。
 *
 * 两处用它（`specs/photo-organization.md` §6.2：标签选择器只有一套）：
 * * 浏览工具条的**筛选**（`TagFilterMenu`，键是 tag id）；
 * * 自动桶**规则弹窗**里给一条规则挑照片标签（键是折叠名，规则就是这么存的）。
 *
 * 规则本身在 `tag-filter.ts::filterChoices`（纯函数、有单测）：
 * 已选中的永远置顶 → 其余按词典顺序 → 只给一屏（系统上限 5000，平铺既慢也没法用）。
 * 点一条**不关**菜单：挑标签天然是多选动作。
 */

import { createMemo, createSignal, type JSX } from "solid-js";
import { IconSearch } from "@tabler/icons-solidjs";

import { Menu } from "../../components/ui/Menu.tsx";
import type { TriggerRender } from "../../components/ui/Tooltip.tsx";
import { t } from "../../i18n/index.ts";
import { filterChoices, type TagChoice } from "./tag-filter.ts";

export interface TagPickerMenuProps {
  /** 无障碍名 / 提示文字（如「按标签筛选」「添加标签」）。 */
  label: string;
  choices: readonly TagChoice[];
  /** 已选项的 key（与 `choices[].key` 同一套判据）。 */
  selected: readonly string[];
  onToggle: (key: string) => void;
  /** 触发器沿用 Ark 的 `asChild` 渲染函数（与 `Menu` 相同）。 */
  trigger: TriggerRender;
}

export function TagPickerMenu(props: TagPickerMenuProps): JSX.Element {
  const [query, setQuery] = createSignal("");
  const items = createMemo(() => filterChoices(props.choices, props.selected, query()));
  const picked = createMemo(() => new Set(props.selected));
  let inputEl: HTMLInputElement | undefined;

  const header = (
    <div class="flex flex-col gap-1">
      <div class="flex h-7 items-center gap-1.5 rounded-ui bg-surface-bar px-2">
        <IconSearch size={12} class="shrink-0 text-fg-3" aria-hidden="true" />
        <input
          ref={inputEl}
          class="min-w-0 flex-1 bg-transparent text-fs-2 text-fg-1 outline-none placeholder:text-fg-3"
          placeholder={t("tags.searchPlaceholder")}
          aria-label={t("tags.searchPlaceholder")}
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
          /*
           * 方向键留给 Ark 在菜单项之间移动；其余按键不往上冒 ——
           * 否则回车会选中高亮项，在搜索框里按回车就误加了标签。
           */
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") event.stopPropagation();
          }}
        />
      </div>
      {items().length === 0 ? (
        <p class="px-1 text-fs-0 text-fg-3">{t("browse.tagsNoMatch")}</p>
      ) : (
        query().trim() === "" &&
        props.choices.length > items().length && (
          <p class="px-1 text-fs-0 text-fg-3">
            {t("tags.searchHint").replace("{n}", String(props.choices.length))}
          </p>
        )
      )}
    </div>
  );

  return (
    <Menu
      label={props.label}
      closeOnSelect={false}
      header={header}
      /*
       * 打开时：清掉上一次的查询（否则关掉再开还带着旧词），并把焦点放进搜索框 ——
       * 「输入即搜」是它的主要用法，焦点不在框里就得先点一下。
       * 延到下一个宏任务：菜单是 lazyMount + portal，`onOpenChange` 那一刻 ref 还没挂上。
       */
      onOpenChange={(open) => {
        if (!open) return;
        setQuery("");
        setTimeout(() => inputEl?.focus(), 0);
      }}
      items={items().map((choice) => ({
        value: choice.key,
        label: choice.label,
        selected: picked().has(choice.key),
      }))}
      onSelect={(value) => {
        props.onToggle(value);
        setQuery("");
      }}
    >
      {props.trigger}
    </Menu>
  );
}
