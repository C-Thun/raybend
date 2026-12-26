/** 标签草稿只描述人工操作；不复制 AI 结果，保存/撤销不会覆盖后台的新识别。 */
import type { PhotoTagState } from "../../api/organization.ts";
export interface TagEdit { name: string; manual: boolean | null; masked: boolean | null }
export const tagKey = (name: string): string => name.trim().normalize("NFC").toLowerCase();
export function stageTagEdit(current: readonly TagEdit[], next: TagEdit): TagEdit[] {
  const key = tagKey(next.name);
  const previous = current.find((item) => tagKey(item.name) === key);
  return [...current.filter((item) => tagKey(item.name) !== key), { name: next.name.trim(), manual: next.manual ?? previous?.manual ?? null, masked: next.manual === true ? false : next.masked ?? previous?.masked ?? null }];
}
/**
 * 草稿行。
 *
 * `staged` = 这一行有未落库的改动；`removing` = 草稿把它摘掉了（手动来源已取消、
 * 又没有 AI 来源与屏蔽）—— **这种行必须留在列表里**：摘掉的标签当场消失的话，
 * 用户看不到自己改了什么，也没有地方反悔（只能整窗取消）。
 */
export function tagDraftRows(state: PhotoTagState, edits: readonly TagEdit[]): { name: string; manual: boolean; ai: boolean; masked: boolean; staged: boolean; removing: boolean }[] {
  const names = new Map<string, string>();
  for (const name of [...state.manual, ...state.ai, ...state.masks, ...edits.map((item) => item.name)]) names.set(tagKey(name), name);
  const contains = (group: readonly string[], key: string) => group.some((name) => tagKey(name) === key);
  return [...names].map(([key, name]) => {
    const edit = edits.find((item) => tagKey(item.name) === key);
    const manual = edit?.manual ?? contains(state.manual, key);
    const ai = state.result?.valid === true && contains(state.ai, key);
    const masked = edit?.masked ?? contains(state.masks, key);
    return {
      name, manual, ai, masked,
      staged: edit !== undefined,
      removing: edit !== undefined && !manual && !ai && !masked,
    };
  }).filter((row) => row.manual || row.ai || row.masked || row.staged);
}
