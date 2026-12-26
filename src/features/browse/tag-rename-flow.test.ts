import assert from "node:assert/strict";
import { test } from "node:test";
import { runRename, type RenameFlowDeps } from "./tag-rename-flow.ts";

function harness(overrides: Partial<RenameFlowDeps> = {}) {
  const calls: Array<[number, string, boolean]> = [];
  const renamed: unknown[] = [];
  const state = { closed: 0 };
  const deps: RenameFlowDeps = {
    rename: async (id, name, merge) => {
      calls.push([id, name, merge]);
      return { status: "renamed", name, merged: merge, pending: [] };
    },
    onRenamed: (result) => { renamed.push(result); },
    onClose: () => { state.closed += 1; },
    ...overrides,
  };
  return { deps, calls, renamed, state };
}

test("an unconfirmed rename sends no request at all", async () => {
  const { deps, calls } = harness();
  assert.deepEqual(await runRename(deps, 7, "  远行  ", false, false), { kind: "confirm", name: "远行" });
  assert.deepEqual(calls, [], "重载操作必须先过确认");
});

test("only after confirmation does the rename go out", async () => {
  const { deps, calls, renamed, state } = harness();
  assert.deepEqual(await runRename(deps, 7, "远行", false, true), { kind: "done" });
  assert.deepEqual(calls, [[7, "远行", false]]);
  assert.equal(renamed.length, 1);
  assert.equal(state.closed, 1, "成功后关窗");
});

test("an empty name does nothing", async () => {
  const { deps, calls } = harness();
  assert.deepEqual(await runRename(deps, 7, "   ", false, true), { kind: "empty" });
  assert.deepEqual(calls, []);
});

test("a name clash stops without writing and asks about merging", async () => {
  const calls: Array<[number, string, boolean]> = [];
  const renamed: unknown[] = [];
  const deps: RenameFlowDeps = {
    rename: async (id, name, merge) => {
      calls.push([id, name, merge]);
      return { status: "conflicted", id: 9, name: "远行" };
    },
    onRenamed: (result) => { renamed.push(result); },
    onClose: () => {},
  };
  assert.deepEqual(await runRename(deps, 7, "远行", false, true), { kind: "conflicted", name: "远行" });
  assert.deepEqual(renamed, [], "撞名时后端什么都没改");
  // 合并走的是另一条确认（撞名后的确认），不需要再过普通改名的确认
  assert.deepEqual(await runRename(deps, 7, "远行", true, false), { kind: "conflicted", name: "远行" });
  assert.deepEqual(calls, [[7, "远行", false], [7, "远行", true]]);
});

test("a failure is reported inline, not thrown", async () => {
  const { deps, renamed, state } = harness({
    rename: async () => { throw new Error("库打不开"); },
  });
  assert.deepEqual(await runRename(deps, 7, "远行", false, true), { kind: "failed", message: "Error: 库打不开" });
  assert.deepEqual(renamed, []);
  assert.equal(state.closed, 0, "失败不关窗");
});
