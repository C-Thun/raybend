/** 当前筛选 → 自动桶草稿。导航目录/标签/桶从来不在输入中。 */

import type { BrowseFilter, Tag } from "../../api/types.ts";
import type { RuleGroup, RuleSet } from "../../api/organization.ts";
import { tagKey } from "./tag-draft.ts";

export type DraftResult =
  | { ok: true; rules: RuleSet }
  | { ok: false; unsupported: string[] };

const has = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined && value !== "";

export function rulesFromBrowseFilter(
  filter: BrowseFilter,
  tags: readonly Tag[],
  repositoryIds: readonly string[] = [],
): DraftResult {
  const scope = [...new Set(repositoryIds.filter((id) => id.trim() !== ""))];
  const unsupported = [
    ["flag", filter.flag],
    ["takenFrom", filter.takenFrom],
    ["takenTo", filter.takenTo],
    ["cameras", filter.cameras],
    ["lenses", filter.lenses],
    ["isoFrom", filter.isoFrom],
    ["isoTo", filter.isoTo],
    ["focalFrom", filter.focalFrom],
    ["focalTo", filter.focalTo],
    ["text", filter.text],
  ].filter(([, value]) => has(value)).map(([name]) => name as string);
  const names = new Map(tags.map((tag) => [tag.id, tag.name]));
  const unknown = (filter.tags ?? []).filter((id) => !names.has(id));
  if (unknown.length > 0) unsupported.push("unknownTags");
  if (unsupported.length > 0) return { ok: false, unsupported };

  const values: Partial<RuleGroup>[] = [];
  if (has(filter.minRating)) values.push({ minRating: filter.minRating });
  if (has(filter.colors)) values.push({ colors: [...new Set(filter.colors)] });
  if (has(filter.likes)) values.push({ likes: [...new Set(filter.likes)] });
  if (has(filter.locks)) values.push({ locks: [...new Set(filter.locks)] });
  // 规则里的 `tagKeys` 存**折叠名**（后端 `normalize_rules` 也是这么存的），
  // 而 `TagPickerMenu` 用折叠名判「已选」。这里给显示名会让显示名 ≠ 折叠名的词
  // 在规则弹窗里不被标记为已选、再点一次就重复添加。
  if (has(filter.tags)) {
    values.push({ tagKeys: [...new Set((filter.tags ?? []).map((id) => tagKey(names.get(id)!)))] });
  }

  if (filter.combinator === "or") {
    return {
      ok: true,
      rules: { groups: (values.length > 0 ? values : [{}]).map((value) => ({
        repositoryIds: [...scope],
        ...value,
      })) },
    };
  }
  return {
    ok: true,
    rules: { groups: [{ repositoryIds: [...scope], ...Object.assign({}, ...values) }] },
  };
}

export function emptyRuleDraft(repositoryIds: readonly string[] = []): RuleSet {
  return { groups: [{ repositoryIds: [...new Set(repositoryIds.filter((id) => id.trim() !== ""))] }] };
}

/**
 * 规则里的 `tagKeys` 是**折叠名**（后端 `normalize_rules` 折过）。显示时尽量还原词典里的
 * 写法；词典里找不到的（历史遗留 / 别处删过）原样显示折叠名 —— 它仍然可以删掉。
 *
 * 自动桶规则弹窗与「规则预览」共用这一份，避免两处各拼一次。
 */
export function ruleTagChips(
  keys: readonly string[] | undefined,
  tags: readonly Tag[],
): { key: string; label: string }[] {
  const labels = new Map(tags.map((tag) => [tagKey(tag.name), tag.name]));
  return [...new Set(keys ?? [])].map((key) => ({ key, label: labels.get(key) ?? key }));
}
