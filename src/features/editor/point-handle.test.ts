import assert from "node:assert/strict";
import { test } from "node:test";

import { POINT_RANGE_DEFAULT } from "../../lib/mask-debug.ts";
import {
  clampCoreValue,
  clampDeltaValue,
  dragRange,
  handleValueToPx,
  nearHandlePx,
  nearestHandleKind,
} from "./point-handle.ts";

const DEFAULTS = { ...POINT_RANGE_DEFAULT };
const LINE = { min: 32, max: 320 };

test("双柄几何：100..1000 与线长同尺，1:1 跟手", () => {
  assert.equal(handleValueToPx(100, LINE), 32);
  assert.equal(handleValueToPx(1000, LINE), 320);
  assert.equal(handleValueToPx(550, LINE), 176);

  // 默认 core=300、end=400：近点 96、远点 128，像素距离就是差值的映射。
  assert.equal(nearHandlePx(300, 400, LINE), 96);
  assert.equal(handleValueToPx(400, LINE) - nearHandlePx(300, 400, LINE), 32);

  // 最小 delta=50 时仍有 16px；自定义短尺时也至少保留 10px 的视觉间距。
  assert.equal(handleValueToPx(150, LINE) - nearHandlePx(100, 150, LINE), 16);
  const short = { min: 8, max: 16 };
  assert.equal(handleValueToPx(150, short) - nearHandlePx(100, 150, short), 10);
});

test("拖拽不变量：近手柄不改 delta，远手柄不改 core", () => {
  const start = { core: 300, delta: 100 };
  assert.deepEqual(dragRange("core", start, 100, DEFAULTS), { core: 400, delta: 100 });
  assert.deepEqual(dragRange("delta", start, 150, DEFAULTS), { core: 300, delta: 250 });

  // 自定义范围允许 core 到 1000 时，到边界是停住当前手柄，不是缩小另一个值。
  const wide = { ...DEFAULTS, coreMax: 1000 };
  const migrated = { core: 900, delta: 100 };
  assert.deepEqual(dragRange("core", migrated, 200, wide), { core: 900, delta: 100 });
  assert.deepEqual(dragRange("delta", migrated, 500, wide), { core: 900, delta: 100 });
});

test("迁移宽值：远手柄不会把 core 夹回默认上限；近手柄也不吞 delta", () => {
  // 旧 tolerance=1000 迁移为 core=900、delta=100；远手柄编辑不得把 core 变成 600。
  assert.deepEqual(clampDeltaValue(900, 150, DEFAULTS), { core: 900, delta: 100 });

  // 近手柄按产品上限夹 core，但 delta 必须原样保留（即使因此停在边界）。
  assert.deepEqual(clampCoreValue(950, 100, DEFAULTS), { core: 600, delta: 100 });
});

test("重叠抓取区：按离指针中心最近者判定，同距稳定给近手柄", () => {
  assert.equal(nearestHandleKind(100, 200, 110), "core");
  assert.equal(nearestHandleKind(100, 200, 190), "delta");
  assert.equal(nearestHandleKind(100, 200, 150), "core");
});
