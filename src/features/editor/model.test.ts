/**
 * 编辑模块的纯逻辑测试：参数表 / 空态判定 / 胶片带适配。
 *
 * 这三块都是「组件里只能靠肉眼验」的规则，抽出来就是为了钉住边界
 * （`AGENTS.md` §2.10：边界与非法值都要覆盖，不只测正常路径）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { batch, createEffect, createRoot } from "solid-js";

import { createThumbQueue } from "../../components/ui/thumb-queue.ts";

import {
  CROP_RATIOS,
  DECORATED_IDS,
  PARAMS,
  PARAM_CONTRACT_VERSION,
  PARAM_DEFAULTS,
  cropRatioLabel,
  defaultParams,
  formatLimit,
  formatParamValue,
  invertRatio,
  isParamDirty,
  isParamWired,
  paramSpec,
  PARAM_GROUPS,
  paramsInGroup,
  type ParamSpec,
} from "./params.ts";
import contract from "../../../crates/raybend/assets/develop-params.json" with { type: "json" };
import {
  createEditorStrip,
  editorEmptyIcon,
  editorEmptyKind,
  editorEmptyOffersImport,
  editorViewportNotice,
  editorVisibleRenderState,
  overviewImageUrl,
  type EditorViewportNoticeInput,
} from "./source.ts";
import type { ViewerPhoto } from "../../components/ui/viewer/index.ts";
import type { EditorRenderState } from "../../api/types.ts";
import type { MessageKey } from "../../i18n/index.ts";

test("参数表：数字全部来自 develop-params.json（唯一真相）", () => {
  assert.equal(PARAM_CONTRACT_VERSION, 1, "契约版本变了要一起改这里的断言");
  assert.deepEqual(
    PARAMS.map((p) => p.id),
    // 掩膜参数（`target = mask`）不进面板：它们由层自己消费，不是拉杆
    contract.params.filter((p) => p.target !== "mask").map((p) => p.id),
    "两侧的 id 与顺序必须一致（Rust 侧还有一条同样的断言）",
  );
  assert.deepEqual(
    [...DECORATED_IDS].sort(),
    PARAMS.map((p) => p.id).sort(),
    "装饰表与契约必须一一对应（多一条少一条都是 bug）",
  );
  const panelParams = contract.params.filter((p) => p.target !== "mask");
  for (const [index, spec] of PARAMS.entries()) {
    const json = panelParams[index];
    assert.equal(spec.min, json.min, `${spec.id}: min`);
    assert.equal(spec.max, json.max, `${spec.id}: max`);
    assert.equal(spec.step, json.step, `${spec.id}: step`);
    assert.equal(spec.origin, json.origin, `${spec.id}: origin`);
    assert.equal(spec.wired, json.wired, `${spec.id}: wired`);
    assert.equal(spec.baseline, json.baseline, `${spec.id}: baseline`);
  }
  // 影调、色彩（含色调）、清晰度、镜头微调、四路调色（色盘）均接入同一参数管线。
  assert.deepEqual(
    PARAMS.filter((p) => p.wired).map((p) => p.id),
    [
      "exposure",
      "contrast",
      "highlights",
      "blacks",
      "dynamicContrast",
      "temperature",
      "tint",
      "saturation",
      "vibrance",
      "lumaNr",
      "colorNr",
      "sharpenAmount",
      "sharpenRadius",
      "distortion",
      "vignette",
      "vignetteRange",
      "chromatic",
      "chromaticBlue",
      "liftHue",
      "liftSat",
      "liftLevel",
      "gammaHue",
      "gammaSat",
      "gammaLevel",
      "gainHue",
      "gainSat",
      "gainLevel",
      "offsetHue",
      "offsetSat",
      "offsetLevel",
    ],
  );
  assert.equal(isParamWired("exposure"), true);
  assert.equal(isParamWired("sharpenAmount"), true, "清晰度已在 M3-W4 接入");
  assert.equal(isParamWired("vignette"), true, "镜头手动微调已接入");
  assert.equal(isParamWired("不存在"), false);
  assert.equal(paramSpec("temperature")?.baseline, "as-shot", "色温的默认值随照片");
  assert.equal(paramSpec("exposure")?.baseline, "static");
});

test("动过没有：可以把「这张照片的基线」传进来（色温用）", () => {
  assert.equal(isParamDirty("temperature", 5200), true, "拿静态兜底 6250 比，5200 算动过");
  assert.equal(isParamDirty("temperature", 5200, 5200), false, "按照片基线比就不算动过");
  assert.equal(isParamDirty("temperature", 7000, 5200), true);
});

test("每根杆都住在参数组里（没有「寄居」的例外）", () => {
  // `AGENTS.md` §2.12：同一个东西两种表达本身就是 bug。
  // 动态反差曾一度寄居在总览页（`placement: "overview"`）—— 2026-09-24 收进影调组，
  // 与曝光/反差走同一套框架（落库 / 撤销 / 重置全一样）。
  // 这条断言钉住：**每个拉杆参数都必须落在某一个组的页签里**，且只出现一次。
  // 色盘（`grade`）是唯一例外：它有自己的面板（色轮），不进拉杆列表，也不占页签。
  const inGroups = PARAM_GROUPS.flatMap((group) => paramsInGroup(group).map((p) => p.id));
  const tabParams = PARAMS.filter((p) => p.group !== "grade").map((p) => p.id);
  assert.deepEqual(
    [...inGroups].sort(),
    [...tabParams].sort(),
    "页签必须正好覆盖参数表（不许有杆掉进缝里）",
  );
  assert.equal(new Set(inGroups).size, inGroups.length, "同一根杆不许出现在两个组里");
  assert.equal(paramsInGroup("tone")[0]?.id, "dynamicContrast", "动态反差位于影调首位");
});

test("参数表：id 唯一、分组齐全、范围合法", () => {
  const ids = PARAMS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, "id 不能重复（它同时是 IPC 字段名）");
  for (const spec of PARAMS) {
    assert.ok(spec.min < spec.max, `${spec.id}: min 必须小于 max`);
    assert.ok(spec.step > 0, `${spec.id}: 步长必须为正`);
    // 极值文案只在 `limits` 为真时才显示；给了就应该是**字符串**（界面上直接画）
    if (spec.limits) {
      assert.equal(typeof formatLimit(spec, "min"), "string");
      assert.equal(typeof formatLimit(spec, "max"), "string");
    }
  }
  // 四组各有参数（页签不会空着）
  for (const group of ["tone", "color", "detail", "lens"] as const) {
    assert.ok(paramsInGroup(group).length > 0, `${group} 组不能是空的`);
  }
});

test("默认值取参数契约，与填充原点无关", () => {
  // 掩膜参数不进面板参数表（`target = mask`），它们的默认值另有入口
  for (const entry of contract.params.filter((p) => p.target !== "mask")) {
    assert.equal(PARAM_DEFAULTS[entry.id], entry.default, entry.id);
    assert.ok(entry.default >= entry.min && entry.default <= entry.max);
  }
  assert.deepEqual(defaultParams(), { ...PARAM_DEFAULTS });
  // 每次调用都是**新的**对象（否则「全部重置」之后面板还引用同一份）
  assert.notEqual(defaultParams(), defaultParams());
});

test("值文本：双极带正号、小数位与单位都对", () => {
  const exposure = PARAMS.find((p) => p.id === "exposure") as ParamSpec;
  assert.equal(formatParamValue(exposure, 0.35), "+0.35");
  assert.equal(formatParamValue(exposure, -1.5), "-1.50");
  assert.equal(formatParamValue(exposure, 0), "0.00");

  const temperature = PARAMS.find((p) => p.id === "temperature") as ParamSpec;
  assert.equal(formatParamValue(temperature, 5600), "+5600K");
  assert.equal(formatParamValue(temperature, 6250), "+6250K", "默认值不带正负歧义");

  const noise = PARAMS.find((p) => p.id === "lumaNr") as ParamSpec;
  assert.equal(formatParamValue(noise, 40), "40", "单极参数不带正号");
});

test("极值文案：有自定义用自定义，否则按小数位格式化", () => {
  const temperature = PARAMS.find((p) => p.id === "temperature") as ParamSpec;
  assert.equal(formatLimit(temperature, "min"), "2500");
  assert.equal(formatLimit(temperature, "max"), "10000");
  const contrast = PARAMS.find((p) => p.id === "contrast") as ParamSpec;
  assert.equal(formatLimit(contrast, "min"), "-100");
  assert.equal(formatLimit(contrast, "max"), "100");
});

test("动过没有：与默认值比较（未知 id 一律算没动）", () => {
  assert.equal(isParamDirty("exposure", 0), false);
  assert.equal(isParamDirty("exposure", 0.5), true);
  assert.equal(isParamDirty("不存在", 1), false);
});

test("裁切比例：固定项写自己、语义项走语言包", () => {
  const translate = (key: MessageKey): string => `t:${key}`;
  const free = CROP_RATIOS.find((item) => item.id === "free");
  const threeTwo = CROP_RATIOS.find((item) => item.id === "3:2");
  assert.ok(free !== undefined && threeTwo !== undefined);
  assert.equal(cropRatioLabel(free, translate), "t:editor.crop.free");
  assert.equal(cropRatioLabel(threeTwo, translate), "3:2");
});

test("反转比例：4:3 ⇄ 3:4、16:9 ⇄ 9:16、自由项不动", () => {
  const fourThree = CROP_RATIOS.find((item) => item.id === "4:3");
  const sixteenNine = CROP_RATIOS.find((item) => item.id === "16:9");
  const free = CROP_RATIOS.find((item) => item.id === "free");
  assert.ok(fourThree !== undefined && sixteenNine !== undefined && free !== undefined);
  assert.equal(invertRatio(fourThree).id, "3:4");
  assert.equal(invertRatio(sixteenNine).id, "9:16");
  assert.equal(invertRatio(free).id, "free", "自由没有比例可反转");
});

test("空态优先级：没有库 > 没有目录 > 没有照片 > 没选中", () => {
  const base = {
    loadingRepositories: false,
    repositoryId: "repo",
    scopePath: "photos/a",
    photoCount: 5,
    hasSelection: true,
    loadingPhotos: false,
  };
  assert.equal(editorEmptyKind(base), null, "有照片有选中 = 不出空态");
  assert.equal(editorEmptyKind({ ...base, hasSelection: false }), "no-selection");
  assert.equal(editorEmptyKind({ ...base, photoCount: 0, hasSelection: false }), "no-photos");
  assert.equal(
    editorEmptyKind({ ...base, scopePath: null, photoCount: 0, hasSelection: false }),
    "no-directory",
  );
  assert.equal(
    editorEmptyKind({ ...base, repositoryId: null, scopePath: null, photoCount: 0 }),
    "no-repository",
  );
});

test("读盘途中不报空态（否则会闪一下「还没有库」）", () => {
  const loading = {
    loadingRepositories: true,
    repositoryId: null,
    scopePath: null,
    photoCount: 0,
    hasSelection: false,
    loadingPhotos: false,
  };
  assert.equal(editorEmptyKind(loading), null);
  assert.equal(
    editorEmptyKind({ ...loading, loadingRepositories: false, repositoryId: "r", scopePath: "photos", loadingPhotos: true, photoCount: 0 }),
    null,
    "照片清单还在读时也不报空态",
  );
});

test("空态图标与「去导入」按钮：只有没有库那一态给按钮", () => {
  assert.equal(editorEmptyIcon("no-repository"), "library");
  assert.equal(editorEmptyIcon("no-directory"), "folder");
  assert.equal(editorEmptyIcon("no-photos"), "photo");
  assert.equal(editorEmptyIcon("no-selection"), "select");
  assert.equal(editorEmptyOffersImport("no-repository"), true);
  for (const kind of ["no-directory", "no-photos", "no-selection"] as const) {
    assert.equal(editorEmptyOffersImport(kind), false, `${kind} 去了导入也解决不了`);
  }
  assert.equal(editorEmptyOffersImport(null), false);
});

const PHOTOS: ViewerPhoto[] = [
  { id: "1", path: "/a.jpg", fileName: "a.jpg" },
  { id: "2", path: "/b.jpg", fileName: "b.jpg" },
];

test("胶片带适配：下标跟着锚点走，点一格写回选择", () => {
  let anchor = "2";
  const jumps: number[] = [];
  const strip = createEditorStrip({
    photos: () => PHOTOS,
    anchorId: () => anchor,
    goTo: (index) => jumps.push(index),
  });

  assert.equal(strip.state().index, 1, "锚点在第二张");
  assert.equal(strip.state().active, true);
  assert.equal(strip.current()?.id, "2");

  strip.goTo(0);
  assert.deepEqual(jumps, [0], "点选要交给调用方（写回 browse store 的选择）");

  anchor = "1";
  assert.equal(strip.state().index, 0);
  assert.equal(strip.current()?.id, "1");
});

test("胶片带适配：锚点不在清单里（刚换目录 / 被筛掉）不报错、也不高亮", () => {
  const strip = createEditorStrip({
    photos: () => PHOTOS,
    anchorId: () => "999",
    goTo: () => undefined,
  });
  assert.equal(strip.state().active, false, "不在清单里 = 没有当前照片");
  assert.equal(strip.state().index, 0, "下标给 0（胶片带不会越界）");
  assert.equal(strip.current(), null);

  const empty = createEditorStrip({ photos: () => [], anchorId: () => null, goTo: () => undefined });
  assert.equal(empty.state().active, false);
  assert.equal(empty.current(), null);
});

/* ══════════════════════════════════════════════════════════════
 * 洞口提示（M3-W2）
 * ══════════════════════════════════════════════════════════════ */

/** 一份「有照片、渲染器 ready、还没出图」的基线，测试里按需改字段。 */
function noticeInput(overrides: Partial<EditorViewportNoticeInput> = {}): EditorViewportNoticeInput {
  const base: EditorViewportNoticeInput = {
    empty: null,
    hasPhoto: true,
    state: {
      bound: true,
      ready: true,
      paintedPath: null,
      decode: "loading",
      decodeError: null,
      lastError: null,
    },
  };
  return { ...base, ...overrides };
}

test("洞口提示：空态优先（有水印就不挂提示）", () => {
  for (const empty of ["no-repository", "no-directory", "no-photos", "no-selection"] as const) {
    assert.equal(editorViewportNotice(noticeInput({ empty })), null, empty);
  }
});

test("洞口提示：没选中照片就不提示（那是水印的活）", () => {
  assert.equal(editorViewportNotice(noticeInput({ hasPhoto: false })), null);
});

test("洞口提示：真帧上屏了才什么都不显示（decode=ready + paintedPath）", () => {
  assert.equal(
    editorViewportNotice(
      noticeInput({ state: { ...noticeInput().state!, paintedPath: "/a.jpg", decode: "ready" } }),
    ),
    null,
  );
  // 真帧算完但还没画上（中途重启一帧）→ 仍然提示，不许出现「既无图也无提示」
  assert.equal(
    editorViewportNotice(noticeInput({ state: { ...noticeInput().state!, decode: "ready" } })),
    "loading",
  );
});

/*
 * 崔总 2026-10-11：过渡帧（软化的画面）只是「别让我看空白」，
 * **不是载入结束** —— 提示要一直挂在它上面，直到真帧到位。
 * 以前只看 `paintedPath`：过渡帧一画上提示就撤，于是「载入中 → 塞预览 → 原图」三步。
 */
test("洞口提示：过渡帧（有画面但 decode 仍在 loading）仍然提示", () => {
  assert.equal(
    editorViewportNotice(noticeInput({ state: { ...noticeInput().state!, paintedPath: "/a.jpg" } })),
    "loading",
    "有画面 ≠ 载入完：提示要叠在过渡帧上，直到真帧把 decode 置 ready",
  );
});

test("洞口提示：浏览器里（拿不到状态）说清楚是「桌面版才有」", () => {
  assert.equal(editorViewportNotice(noticeInput({ state: null })), "browser");
});

test("洞口提示：错误压过进度（不许一直转圈）", () => {
  const decoding = noticeInput({
    state: { ...noticeInput().state!, decode: "error", decodeError: "文件损坏" },
  });
  assert.equal(editorViewportNotice(decoding), "decode-error");
  const rendering = noticeInput({
    state: { ...noticeInput().state!, lastError: "设备丢失", decode: "error" },
  });
  assert.equal(editorViewportNotice(rendering), "render-error");

  // 已经画出过图 + 有错误：**错误优先**（界面要让人看得见出事了）
  const paintedButBroken = noticeInput({
    state: { ...noticeInput().state!, paintedPath: "/a.jpg", lastError: "设备丢失" },
  });
  assert.equal(editorViewportNotice(paintedButBroken), "render-error");
});

test("洞口提示：初始化 / 载入中分得开", () => {
  const init = noticeInput({
    state: { ...noticeInput().state!, bound: true, ready: false, decode: "idle" },
  });
  assert.equal(editorViewportNotice(init), "init");
  const notBound = noticeInput({ state: { ...noticeInput().state!, bound: false } });
  assert.equal(editorViewportNotice(notBound), "init");
  const loading = noticeInput();
  assert.equal(editorViewportNotice(loading), "loading");
  /*
   * 解码好了但还没画（等渲染线程那一帧）：**报「正在载入照片…」**。
   * 以前这里是「初始化」那一档（2026-10-11 改）：对用户来说这一段等的就是照片，
   * 而且口径是「提示结束 ⇔ 原图已在屏上」—— 没画上就不算结束。
   */
  const decodedNotPainted = noticeInput({
    state: { ...noticeInput().state!, decode: "ready" },
  });
  assert.equal(editorViewportNotice(decodedNotPainted), "loading");
});


test("旧帧不能冒充新照片；目标帧到了才开放透明洞口", () => {
  const state = {
    photoPath: "C:/photos/old.rw2",
    paintedPath: "C:/photos/old.rw2",
    decode: "ready",
  } as EditorRenderState;
  const stale = editorVisibleRenderState(state, "C:/photos/new.rw2");
  assert.equal(stale?.paintedPath, null);
  assert.equal(stale?.decode, "loading");
  assert.equal(state.paintedPath, "C:/photos/old.rw2", "不能篡改原始状态快照");

  const loading = editorVisibleRenderState(
    { ...state, photoPath: "C:/photos/new.rw2" },
    "C:/photos/new.rw2",
  );
  assert.equal(loading?.paintedPath, null, "新照片还没画出时仍要等待");

  const current = editorVisibleRenderState(
    { ...state, photoPath: "C:/photos/new.rw2", paintedPath: "C:/photos/new.rw2" },
    "C:/photos/new.rw2",
  );
  assert.equal(current?.paintedPath, "C:/photos/new.rw2");
  assert.equal(editorVisibleRenderState(state, null)?.paintedPath, null);
  assert.equal(editorVisibleRenderState(null, "C:/photos/new.rw2"), null);
});


test("总览只读不请求：派生未就绪不会因 error 重试自激卡死（0.3.1 进编辑卡死回归）", async () => {
  let loads = 0;
  let ready = false;
  // 回归版本的读取里会调 request：第一次返回 null → error 触发响应式重跑 → 再 request。
  // 第二次起挂住，让回归版本停在可断言的有限状态，而不是把测试进程转死。
  const stalled = new Promise<Uint8Array | null>(() => {});
  const queue = createThumbQueue({
    load: () => {
      loads += 1;
      if (loads >= 2) return stalled;
      return Promise.resolve(ready ? new Uint8Array([1]) : null);
    },
    toUrl: () => "blob:overview",
    revokeUrl: () => undefined,
  });
  const seen: Array<string | null> = [];
  const stop = createRoot((dispose) => {
    createEffect(() => {
      // 与 PreviewFrame 的 <Show when={src}> 同形：响应式读取总览 URL。
      seen.push(overviewImageUrl(queue, "/a.jpg"));
    });
    return dispose;
  });
  batch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(loads, 0, "派生未就绪：读取只应等待，不应发起加载（否则 error 会反激重试）");
  assert.deepEqual(seen, [null]);

  // 同源派生就绪后由 derived effect 触发 refresh（唯一加载入口）→ URL 出现。
  ready = true;
  queue.refresh("/a.jpg");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(loads, 1);
  assert.equal(seen[seen.length - 1], "blob:overview");
  stop();
});
