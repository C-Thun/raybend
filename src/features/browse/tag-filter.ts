/**
 * 标签筛选菜单的候选计算（纯函数，便于单测）。
 *
 * 规则：
 * 1. **已选中的标签永远置顶**（哪怕搜索词不匹配）—— 用户要能一眼看到/取消它；
 * 2. 其余按词典顺序（use_count 降序）给匹配项；
 * 3. 只给一屏（`TAG_MENU_LIMIT`）：系统上限 5000，平铺既慢又没法用。
 */

import type { Tag } from "../../api/types.ts";
import { tagKey } from "./tag-draft.ts";

export const TAG_MENU_LIMIT = 60;

/** 一条可选项：`key` 是稳定判据（筛选用 tag id、桶规则用折叠名），`label` 是给人看的。 */
export interface TagChoice {
  key: string;
  label: string;
}

/**
 * 通用版本：筛选菜单与自动桶规则弹窗共用同一套「已选置顶 + 前缀搜索 + 一屏」规则
 * （`specs/photo-organization.md` §6.2：标签选择器只有一套）。
 */
export function filterChoices<T extends TagChoice>(
  choices: readonly T[],
  selected: readonly string[],
  query: string,
  limit = TAG_MENU_LIMIT,
): T[] {
  const picked = new Set(selected);
  const pinned = choices.filter((choice) => picked.has(choice.key));
  const folded = tagKey(query.trim());
  const matched =
    folded === "" ? choices : choices.filter((choice) => tagKey(choice.label).includes(folded));
  const rest = matched.filter((choice) => !picked.has(choice.key));
  return [...pinned, ...rest].slice(0, limit);
}

export function filterTagMenu(
  /**
   * 标签词典。**允许 `null`**：词典还没拉回来时 store 给的是 `null`（不是 `[]`），
   * 而这里的调用点是一个 Solid 的 `createMemo` —— 在那里抛异常会带崩整个响应式根
   * （2026-11-05 实测：导出 smoke 里进过一次浏览后再切工作流就不刷新了，
   * 根因就是 `tags.filter` 打在 null 上）。
   */
  tags: readonly Tag[] | null,
  selectedIds: readonly number[],
  query: string,
  limit = TAG_MENU_LIMIT,
): Tag[] {
  const list = tags ?? [];
  const choices = list.map((tag) => ({ key: String(tag.id), label: tag.name, tag }));
  return filterChoices(choices, selectedIds.map(String), query, limit).map((choice) => choice.tag);
}
