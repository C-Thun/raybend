import assert from "node:assert/strict";
import test from "node:test";

import {
  DERIVED_PAIR_CACHE_LIMIT,
  DERIVED_READ_MAX_RETRIES,
  derivedReadRetryDelayMs,
  derivedRevisionForPhoto,
  editorDerivedRevision,
} from "./editor-derived.ts";

test("派生 revision 必须同时匹配当前 path，且为正整数", () => {
  assert.equal(editorDerivedRevision(null, "a.raw"), null);
  assert.equal(editorDerivedRevision({}, "a.raw"), null);
  assert.equal(editorDerivedRevision({ derivedPath: "b.raw", derivedRevision: 3 }, "a.raw"), null);
  assert.equal(editorDerivedRevision({ derivedPath: "a.raw", derivedRevision: 0 }, "a.raw"), null);
  assert.equal(editorDerivedRevision({ derivedPath: "a.raw", derivedRevision: 1.5 }, "a.raw"), null);
  assert.equal(editorDerivedRevision({ derivedPath: "a.raw", derivedRevision: 3 }, "a.raw"), 3);
});

test("派生缓存与读取重试都有唯一、有限的预算", () => {
  assert.equal(DERIVED_PAIR_CACHE_LIMIT, 8);
  assert.equal(DERIVED_READ_MAX_RETRIES, 4);
  assert.deepEqual([0, 1, 2, 3].map(derivedReadRetryDelayMs), [100, 200, 400, 800]);
  assert.equal(derivedReadRetryDelayMs(99), 800);
  assert.equal(derivedReadRetryDelayMs(-1), 100);
  assert.equal(derivedReadRetryDelayMs(Number.NaN), 100);
});

test("派生 revision 按编辑目标匹配，队列键按浏览照片路径（JPG 显示 + RAW 基底不串）", () => {
  const raw = "photos/_RAW/A.RW2";
  const jpg = "photos/A.JPG";
  const state = { derivedPath: raw, derivedRevision: 7 };
  assert.equal(derivedRevisionForPhoto(state, raw, jpg, jpg), 7);
  assert.equal(derivedRevisionForPhoto(state, raw, jpg, "photos/B.JPG"), null, "非当前照片不用派生");
  assert.equal(derivedRevisionForPhoto({ ...state, derivedPath: jpg }, raw, jpg, jpg), null, "编辑目标没对上");
  assert.equal(derivedRevisionForPhoto(state, null, jpg, jpg), null, "目标路径未解析");
  assert.equal(derivedRevisionForPhoto(state, raw, null, jpg), null, "没有当前照片");
  const sooc = { derivedPath: jpg, derivedRevision: 2 };
  assert.equal(derivedRevisionForPhoto(sooc, jpg, jpg, jpg), 2, "SOOC 基底路径与显示文件相同");
});
