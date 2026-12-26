import assert from "node:assert/strict";
import { test } from "node:test";
import { stageTagEdit, tagDraftRows, tagKey } from "./tag-draft.ts";
import type { PhotoTagState } from "../../api/organization.ts";
const state: PhotoTagState = { version: 1, manual: ["海"], ai: ["海", "人物"], masks: ["人物"], result: { sourceKey: "x", modelSha256: "a", pipelineSha256: "b", generatedAt: 1, valid: true, origin: "local", evidence: [] } };
test("removing manual preserves AI and retaining a masked AI tag clears mask", () => {
  let edits = stageTagEdit([], { name: "海", manual: false, masked: null });
  assert.deepEqual(tagDraftRows(state, edits).find((row) => row.name === "海"), { name: "海", manual: false, ai: true, masked: false, staged: true, removing: false });
  edits = stageTagEdit(edits, { name: "人物", manual: true, masked: null });
  assert.deepEqual(tagDraftRows(state, edits).find((row) => row.name === "人物"), { name: "人物", manual: true, ai: true, masked: false, staged: true, removing: false });
  assert.deepEqual(state.masks, ["人物"]);
});
test("a staged removal keeps its row so the user can see and undo it", () => {
  // 纯手动标签被摘掉：没有 AI 来源也没有屏蔽，旧实现会把它从列表里过滤掉 ——
  // 用户看不到自己改了什么，也没有地方反悔（只能整窗取消）。
  const onlyManual: PhotoTagState = { version: 1, manual: ["森林"], ai: [], masks: [], result: null };
  const edits = stageTagEdit([], { name: "森林", manual: false, masked: null });
  const rows = tagDraftRows(onlyManual, edits);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { name: "森林", manual: false, ai: false, masked: false, staged: true, removing: true });
  // 再点一次「保留为手动」就撤回
  const undone = stageTagEdit(edits, { name: "森林", manual: true, masked: null });
  assert.deepEqual(tagDraftRows(onlyManual, undone)[0], { name: "森林", manual: true, ai: false, masked: false, staged: true, removing: false });
  // 没有任何草稿时不留空行
  assert.deepEqual(tagDraftRows(onlyManual, []), [{ name: "森林", manual: true, ai: false, masked: false, staged: false, removing: false }]);
});
test("text folding, same-term staged edits, invalid AI and empty state", () => {
  assert.equal(tagKey(" E\u0301TÉ "), tagKey("été"));
  const edits = stageTagEdit(stageTagEdit([], { name: "CAFÉ", manual: true, masked: null }), { name: "Cafe\u0301", manual: null, masked: true });
  assert.equal(edits.length, 1);
  assert.equal(tagDraftRows({ ...state, result: null }, []).some((row) => row.name === "人物" && row.ai), false);
  assert.deepEqual(tagDraftRows({ version: 1, manual: [], ai: [], masks: [], result: null }, []), []);
});
