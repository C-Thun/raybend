import assert from "node:assert/strict";
import test from "node:test";
import { emptyRuleDraft, ruleTagChips, rulesFromBrowseFilter } from "./organization-rules.ts";

const tags = [{ id: 7, name: "飞鸟", useCount: 3 }];

test("AND remains one group with the current library scope", () => {
  assert.deepEqual(rulesFromBrowseFilter({
    minRating: 4, colors: ["red", "yellow"], tags: [7], combinator: "and",
  }, tags, ["A", "A", "B"]), { ok: true, rules: { groups: [{
    repositoryIds: ["A", "B"], minRating: 4, colors: ["red", "yellow"], tagKeys: ["飞鸟"],
  }] } });
});

test("rule tag keys are folded so the shared picker marks them selected", () => {
  // 显示名 ≠ 折叠名的词：规则里必须存折叠名，否则 TagPickerMenu 判不出「已选」。
  const cased = [{ id: 9, name: "Trip", useCount: 1 }];
  assert.deepEqual(rulesFromBrowseFilter({ tags: [9] }, cased, ["A"]), {
    ok: true, rules: { groups: [{ repositoryIds: ["A"], tagKeys: ["trip"] }] },
  });
});

test("OR becomes separate groups without expanding values", () => {
  assert.deepEqual(rulesFromBrowseFilter({
    minRating: 4, colors: ["red", "yellow"], combinator: "or",
  }, tags, ["A"]), { ok: true, rules: { groups: [
    { repositoryIds: ["A"], minRating: 4 },
    { repositoryIds: ["A"], colors: ["red", "yellow"] },
  ] } });
});

test("transient or unknown conditions fail rather than disappearing", () => {
  assert.deepEqual(rulesFromBrowseFilter({ flag: { mode: "pick" }, tags: [999] }, tags),
    { ok: false, unsupported: ["flag", "unknownTags"] });
  assert.deepEqual(rulesFromBrowseFilter({ takenFrom: 1, text: "鸟" }, tags),
    { ok: false, unsupported: ["takenFrom", "text"] });
});

test("empty filter starts one editable group in the current scope", () => {
  assert.deepEqual(rulesFromBrowseFilter({}, tags, ["A"]), { ok: true, rules: emptyRuleDraft(["A"]) });
  assert.deepEqual(emptyRuleDraft(), { groups: [{ repositoryIds: [] }] });
});

test("rule tag chips restore the dictionary spelling and keep unknown keys removable", () => {
  assert.deepEqual(ruleTagChips(["飞鸟", "旅行", "飞鸟"], tags), [
    { key: "飞鸟", label: "飞鸟" },
    { key: "旅行", label: "旅行" },
  ]);
  assert.deepEqual(ruleTagChips(["gone"], tags), [{ key: "gone", label: "gone" }]);
  assert.deepEqual(ruleTagChips(undefined, tags), []);
});
