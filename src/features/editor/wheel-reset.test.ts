/**
 * 色轮整轮重置的持久化接线测试（`wheels-panel.tsx` 的唯一重置入口）。
 *
 * 这里直接跑真实 EditorStore，而不是把组件里的三行调用复制到测试里：
 * 必须证明「偏色与亮度一起归零、其它轮子不受影响、一次操作只确认一次」。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_EDITOR_PREFS } from "../../lib/editor-prefs.ts";
import { createEditorStore } from "./store.ts";
import { resetWheel, WHEEL_PREFIXES } from "./wheel-reset.ts";

function makeStore(): ReturnType<typeof createEditorStore> {
  return createEditorStore({
    readPrefs: () => ({ ...DEFAULT_EDITOR_PREFS }),
    writePrefs: () => undefined,
  });
}

test("整轮重置：四种色轮都把偏色与电平归零，且只确认一次", () => {
  const store = makeStore();
  for (const prefix of WHEEL_PREFIXES) {
    store.setParam(`${prefix}Hue`, 210);
    store.setParam(`${prefix}Sat`, 12.5);
    store.setParam(`${prefix}Level`, prefix === "offset" ? -8 : 8);
  }

  let confirmed = 0;
  for (const prefix of WHEEL_PREFIXES) {
    resetWheel(store, prefix, () => { confirmed += 1; });
    assert.equal(store.paramValue(`${prefix}Hue`), 0, `${prefix} 色相归零`);
    assert.equal(store.paramValue(`${prefix}Sat`), 0, `${prefix} 饱和归零`);
    assert.equal(store.paramValue(`${prefix}Level`), 0, `${prefix} 电平也归零`);
    assert.equal(store.developPayload().values[`${prefix}Hue`], undefined);
    assert.equal(store.developPayload().values[`${prefix}Sat`], undefined);
    assert.equal(store.developPayload().values[`${prefix}Level`], undefined);
  }
  assert.equal(confirmed, WHEEL_PREFIXES.length, "每轮恰好一次 confirm（一个撤销快照）");
});

test("整轮重置：只动当前轮，非默认层里的电平同样清掉", () => {
  const store = makeStore();
  store.createArea();
  store.setParam("liftHue", 120);
  store.setParam("liftSat", 8);
  store.setParam("liftLevel", 12);
  store.setParam("gammaHue", 240);
  store.setParam("gammaSat", 6);
  store.setParam("gammaLevel", -10);

  let confirmed = 0;
  resetWheel(store, "lift", () => { confirmed += 1; });

  assert.equal(store.paramValue("liftHue"), 0);
  assert.equal(store.paramValue("liftSat"), 0);
  assert.equal(store.paramValue("liftLevel"), 0);
  const area = store.developPayload().areas[0];
  assert.equal(area?.params.liftHue, 0);
  assert.equal(area?.params.liftSat, 0);
  assert.equal(area?.params.liftLevel, undefined, "层内电平回基线后不留下覆盖值");

  assert.equal(store.paramValue("gammaHue"), 240, "其它轮子的偏色不受影响");
  assert.equal(store.paramValue("gammaSat"), 6);
  assert.equal(store.paramValue("gammaLevel"), -10, "其它轮子的电平也不受影响");
  assert.deepEqual(store.developPayload().values, {}, "默认层不被污染");
  assert.equal(confirmed, 1);
});
