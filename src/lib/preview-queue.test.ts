/**
 * 预览队列的纯逻辑测试（`lib/preview-queue.ts`）。
 *
 * 盯四件事：单飞、最新者优先、落库闸门（失败不渲染）、失败不卡队。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createPreviewQueue } from "./preview-queue.ts";

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 让微任务与已排的 promise 回调跑完 */
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("单飞 + 最新者优先：在飞时排队只留最后一次", async () => {
  const runs: string[] = [];
  const first = deferred();
  const queue = createPreviewQueue({
    run: (path) => {
      runs.push(path);
      return path === "a" ? first.promise : Promise.resolve();
    },
  });
  const a = queue.push("a");
  const b = queue.push("b");
  const c = queue.push("c");
  await tick();
  assert.deepEqual(runs, ["a"], "同一时刻只跑一张");
  first.resolve();
  await Promise.all([a, b, c]);
  assert.deepEqual(runs, ["a", "c"], "中间的 b 被 c 取代，不再单独渲染");
});

test("同路径同内容身份：合并到在飞任务，只执行一次并报告重复", async () => {
  const runs: string[] = [];
  const duplicates: Array<{ path: string; identity: string; where: string }> = [];
  const first = deferred();
  const queue = createPreviewQueue({
    run: (path) => { runs.push(path); return first.promise; },
    onDuplicate: (event) => duplicates.push(event),
  });
  const a = queue.push("a", undefined, "rev:7");
  const same = queue.push("a", undefined, "rev:7");
  await tick();
  assert.deepEqual(runs, ["a"], "重复的同内容请求不另起渲染");
  first.resolve();
  await Promise.all([a, same]);
  assert.deepEqual(runs, ["a"]);
  assert.deepEqual(duplicates, [{ path: "a", identity: "rev:7", where: "active" }]);
});

test("新 revision 立即取代在飞旧任务，所有等待者只等最新完成", async () => {
  const runs: string[] = [];
  const gates = [deferred(), deferred(), deferred()];
  const errors: unknown[] = [];
  const queue = createPreviewQueue({
    run: (path) => {
      const index = runs.length;
      runs.push(path);
      return gates[index].promise;
    },
    onError: (error) => errors.push(error),
  });
  let firstDone = false;
  let middleDone = false;
  const first = queue.push("a", undefined, "rev:1").then(() => { firstDone = true; });
  await tick(); // 让 rev:1 真正开始，覆盖“旧 run 已在飞后被取代”。
  const middle = queue.push("a", undefined, "rev:2").then(() => { middleDone = true; });
  await tick(); // rev:2 也进入在飞，随后再被 rev:3 取代。
  const middleDuplicate = queue.push("a", undefined, "rev:2");
  const latest = queue.push("a", undefined, "rev:3");
  await tick();
  assert.equal(runs.length, 3, "旧 Tauri 调用只在后台收尾，不阻塞 replacement 入队");
  gates[2].resolve();
  await Promise.all([first, middle, middleDuplicate, latest]);
  assert.equal(firstDone, true, "旧等待者已转交最新任务");
  assert.equal(middleDone, true);
  assert.equal(errors.length, 0);
  // 旧任务晚完成不能再清新 active，也不能让其它等待者提前结束。
  gates[0].reject(new Error("cancelled old"));
  gates[1].resolve();
  await tick();
  assert.equal(errors.length, 0, "被取代旧任务的错误只收尾，不进当前错误通道");
});

test("旧落库闸门晚开时不得重新启动被取代任务", async () => {
  const runs: string[] = [];
  const oldGate = deferred();
  const queue = createPreviewQueue({
    run: (path) => { runs.push(path); return Promise.resolve(); },
  });
  const old = queue.push("old", oldGate.promise, "rev:1");
  const latest = queue.push("new", Promise.resolve(), "rev:2");
  await latest;
  assert.deepEqual(runs, ["new"]);
  oldGate.resolve();
  await old;
  await tick();
  assert.deepEqual(runs, ["new"], "旧 gate 成功后也只收尾，不再执行过期渲染");
});

test("不传内容身份时保持旧行为：同路径也允许尾随新内容", async () => {
  const runs: string[] = [];
  const first = deferred();
  const queue = createPreviewQueue({
    run: (path) => { runs.push(path); return runs.length === 1 ? first.promise : Promise.resolve(); },
  });
  const a = queue.push("a");
  const b = queue.push("a");
  await tick();
  first.resolve();
  await Promise.all([a, b]);
  assert.equal(runs.length, 2, "没有身份就不能猜它是重复请求");
});

test("落库闸门：先落库再渲染；落库失败就不渲染", async () => {
  const runs: string[] = [];
  const queue = createPreviewQueue({
    run: (path) => {
      runs.push(path);
      return Promise.resolve();
    },
  });
  const gate = deferred();
  const first = queue.push("a", gate.promise);
  await tick();
  assert.deepEqual(runs, [], "闸门没开不渲染");
  gate.resolve();
  await first;
  assert.deepEqual(runs, ["a"]);

  const failed = deferred();
  const second = queue.push("b", failed.promise);
  await tick();
  failed.reject(new Error("commit failed"));
  await second;
  assert.deepEqual(runs, ["a"], "落库失败 → 不拿旧栈渲染一张过期预览");
});

test("渲染失败只报错，队列继续跑后面的", async () => {
  const runs: string[] = [];
  const errors: unknown[] = [];
  const queue = createPreviewQueue({
    run: (path) => {
      runs.push(path);
      return path === "a" ? Promise.reject(new Error("boom")) : Promise.resolve();
    },
    onError: (error) => errors.push(error),
  });
  await queue.push("a");
  await queue.push("b");
  assert.deepEqual(runs, ["a", "b"]);
  assert.equal(errors.length, 1);
});

test("dispose 放行等待者并停止后续渲染", async () => {
  const runs: string[] = [];
  const gate = deferred();
  const queue = createPreviewQueue({
    run: (path) => {
      runs.push(path);
      return Promise.resolve();
    },
  });
  const wait = queue.push("a", gate.promise);
  queue.dispose();
  await wait;
  await tick();
  assert.deepEqual(runs, [], "在飞那一次被丢弃，没有新渲染");
});
