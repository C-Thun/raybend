import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PREFLIGHT_STEPS, preflightGate, assertDenyIsInForce, assertPreflightRecord } from './release-gate.mjs';

/** 记录调用顺序；`failAt` 让第 N 道门抛错（模拟「这道门红了」）。 */
function recorder(failAt = null) {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    if (failAt !== null && calls.length === failAt) throw new Error(`gate step ${failAt} failed`);
    return '';
  };
  return { calls, run };
}

test('前门按固定顺序跑完七道门，全部通过才返回 passed', () => {
  const { calls, run } = recorder();
  const result = preflightGate({ root: '/repo', env: {}, run, log: () => {} });
  assert.deepEqual(calls, PREFLIGHT_STEPS.map((step) => [step.command, ...step.args]));
  assert.equal(result.status, 'passed');
  assert.equal(result.reason, null);
  assert.deepEqual(result.gates, PREFLIGHT_STEPS.map((step) => ({ id: step.id, status: 'passed' })));
});

test('任一道门失败即停，后面的门不再跑', () => {
  const { calls, run } = recorder(3);
  assert.throws(() => preflightGate({ root: '/repo', env: {}, run, log: () => {} }), /gate step 3 failed/);
  assert.equal(calls.length, 3, '第 3 道失败后第 4 道不该启动');
});

test('rustflags 被旁路时前门先报错，一道门都不跑', () => {
  const { calls, run } = recorder();
  assert.throws(
    () => preflightGate({ root: '/repo', env: { RUSTFLAGS: '-A warnings' }, run, log: () => {} }),
    /deny 被旁路/,
  );
  assert.equal(calls.length, 0);
  assert.doesNotThrow(() => assertDenyIsInForce({}));
  assert.doesNotThrow(() => assertDenyIsInForce({ RUSTFLAGS: '-C target-cpu=native -D warnings' }));
  assert.doesNotThrow(() => assertDenyIsInForce({ RUSTFLAGS: '--deny=warnings' }));
  assert.throws(() => assertDenyIsInForce({ RUSTFLAGS: '--allow warnings' }), /deny 被旁路/);
});

test('deny 自检覆盖空值、Cargo 专用变量与真实优先级（2026-12-27 实测矩阵）', () => {
  // 空 RUSTFLAGS / 空 encoded 都会覆盖配置；不是「未设置」。
  assert.throws(() => assertDenyIsInForce({ RUSTFLAGS: '' }), /RUSTFLAGS/);
  assert.throws(() => assertDenyIsInForce({ RUSTFLAGS: '  ' }), /RUSTFLAGS/);
  assert.throws(() => assertDenyIsInForce({ CARGO_ENCODED_RUSTFLAGS: '' }), /CARGO_ENCODED_RUSTFLAGS/);
  assert.throws(() => assertDenyIsInForce({ CARGO_BUILD_RUSTFLAGS: '-A warnings' }), /CARGO_BUILD_RUSTFLAGS/);
  // 空 CARGO_BUILD_RUSTFLAGS 实测不覆盖配置；不要为了“更严”制造假拦截。
  assert.doesNotThrow(() => assertDenyIsInForce({ CARGO_BUILD_RUSTFLAGS: '' }));
  assert.throws(() => assertDenyIsInForce({ CARGO_ENCODED_RUSTFLAGS: '-A\u001fwarnings' }), /deny 被旁路/);
  assert.doesNotThrow(() => assertDenyIsInForce({ CARGO_ENCODED_RUSTFLAGS: '-D\u001fwarnings' }));
  // 优先级：encoded > RUSTFLAGS > CARGO_BUILD_RUSTFLAGS。
  assert.throws(
    () => assertDenyIsInForce({ CARGO_ENCODED_RUSTFLAGS: '-A\u001fwarnings', RUSTFLAGS: '-D warnings' }),
    /CARGO_ENCODED_RUSTFLAGS/,
    '低优先级里的 deny 不能替实际生效的 encoded 挡枪',
  );
  assert.doesNotThrow(() => assertDenyIsInForce({ RUSTFLAGS: '-D warnings', CARGO_BUILD_RUSTFLAGS: '-A warnings' }));
});

test('逃生开关：必须带理由；跳过时记录全部被跳过的门', () => {
  const { calls, run } = recorder();
  const skipped = preflightGate({ root: '/repo', env: {}, run, log: () => {}, skip: '  紧急安全修复  ' });
  assert.equal(calls.length, 0, '跳过时一道门都不跑');
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.reason, '紧急安全修复', '理由要去掉首尾空白');
  assert.deepEqual(skipped.gates, PREFLIGHT_STEPS.map((step) => ({ id: step.id, status: 'skipped' })));
  assert.throws(() => preflightGate({ root: '/repo', env: {}, run, log: () => {}, skip: '   ' }), /必须写理由/);
});

test('落盘记录校验：老产物缺字段放行；自相矛盾的记录拒绝', () => {
  assert.doesNotThrow(() => assertPreflightRecord(undefined), '0.3.0 及以前的产物没有这道字段');
  assert.doesNotThrow(() =>
    assertPreflightRecord({ status: 'passed', reason: null, gates: [{ id: 'rust-clippy', status: 'passed' }] }),
  );
  assert.doesNotThrow(() =>
    assertPreflightRecord({ status: 'skipped', reason: '紧急', gates: [{ id: 'rust-clippy', status: 'skipped' }] }),
  );
  assert.throws(
    () => assertPreflightRecord({ status: 'passed', gates: [{ id: 'rust-clippy', status: 'skipped' }] }),
    /不能有被跳过的门/,
  );
  assert.throws(() => assertPreflightRecord({ status: 'skipped', reason: '  ', gates: [] }), /必须带理由/);
  assert.throws(() => assertPreflightRecord({ status: 'maybe' }), /status/);
  assert.throws(() => assertPreflightRecord({ status: 'passed', gates: [{ id: 1, status: 'passed' }] }), /gates/);
});
