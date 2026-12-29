import { getVariantThumb } from "../../api/export.ts";
import { getColorProfileLibrary, preparePhotoColor, setEditorProof, reviewPhotoColors,commitPhotoColors,type ColorBatchReview,type ColorProfileEntry } from "../../api/color.ts";
import {ColorBatchDialog} from "../../features/editor/color-batch-dialog.tsx";
import { onCatalogChanged } from "../../api/db.ts";
/**
 * 编辑工作区：三列（`design/editor.md` §2）。
 *
 * ```text
 * ┌────────────┬──────────────────────────────┬──────────────┐
 * │ 左列 280    │ 中列（弹性，surface-bar）      │ 右列 255/267 │
 * │ LUT 面板    │ 视口 + 胶片带 + 照片状态栏      │ 三组页签      │
 * │ （可整列关） │ （档位控制显隐）               │ （档位控制）  │
 * └────────────┴──────────────────────────────┴──────────────┘
 * ```
 *
 * 这是**组装层**（`.agents/memory/ARCHITECTURE.md` §2）：把浏览侧的数据（库 / 目录 / 清单 / 选择）
 * 与编辑器自己的界面状态（档位 / 工具 / 参数）接起来，自己不做业务判断。
 *
 * # 三条结构纪律（`AGENTS.md` §11.1 / §11.4）
 *
 * 1. **workspace 下只有纵向分列，没有跨列行** —— 每列各自到底；
 * 2. **当前在编哪张 = browse store 的锚点**，编辑不另造选择模型
 *    （胶片带的点选写回 `browse.select` / `setAnchor`）；
 * 3. 胶片带 / 状态栏 / 三点把手**复用同一份组件**，不重做。
 *
 * # 与瀏览的关系
 *
 * 编辑**没有 tiles 模式**（要看网格回「浏览」）；进编辑时直接用浏览侧选定的库 / 目录 / 照片，
 * 挂载时重读一遍当前目录（`AGENTS.md` §2.13：本地应用以「看到真相」为先）。
 */

import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
  type JSX,
} from "solid-js";

import {
  bindEditorRenderer,
  commitDevelopStack,
  developSettingsOf,
  confirmEditorTool,
  getDevelopEditTarget,
  getDevelopStack,
  getLensMatch,
  getBaseCurveProfiles,
  fitBaseCurveAndAutoAdjust,
  getEditorRenderState,
  getEditorDerivedImage,
  refreshDevelopPreview,
  prefetchEditorNeighbors,
  sampleAreaSeed,
  renameBaseCurveProfile,
  setEditorParams,
  setEditorPhoto,
  setEditorReferenceIssue,
  unbindEditorRenderer,
  sendEditorViewportIntent,
} from "../../api/editor.ts";
import { createEasyDestroy, type ShiftLikeEvent } from "../../lib/easy-destroy.ts";
import { normalizeFromCss } from "../../lib/overlay-math.ts";
import { publishOverlayLive } from "../../lib/overlay-live.ts";
import { clearFlowHint, showFlowHint } from "../../lib/flow-hint.ts";
import type { ToastStore } from "../../components/ui/Toast.tsx";
import { SEED_VERSION } from "../../features/editor/store.ts";
import { AreaMarkers } from "../../features/editor/area-markers.tsx";
import { selectAllOnMount } from "../../lib/dom-focus.ts";
import { showsLatestRow } from "../../lib/issue-visibility.ts";
import { nextAreaFocus } from "../../lib/editor-area-focus.ts";
import { EasyDestroyHost } from "../../components/ui/EasyDestroy.tsx";
import { createLatestCoalescer } from "../../lib/editor-intent.ts";
import {
  DERIVED_PAIR_CACHE_LIMIT,
  DERIVED_READ_MAX_RETRIES,
  derivedReadRetryDelayMs,
  derivedRevisionForPhoto,
} from "../../lib/editor-derived.ts";
import { createPreviewQueue } from "../../lib/preview-queue.ts";
import type { EditorResponseStore } from "../../lib/editor-response.ts";
import { getLutLibrary, createLutCategory, importLutDirectory, hideLut, type LutLibrary } from "../../api/lut.ts";
import { ensureIssueSnapshots, getIssueLibrary, createIssue, renameIssue, deleteIssue, prepareIssueSources, type IssueLibrary, type Issue, type IssueSelection } from "../../api/issues.ts";
import { IconLoader2 } from "@tabler/icons-solidjs";
import { pendingLegacyLutCategories, markLegacyLutCategoriesImported } from "../../lib/editor-prefs.ts";
import { pickDirectory } from "../../api/dialog.ts";
import type { Area, DevelopStack } from "../../api/editor.ts";
import { newLutCategoryId } from "../../lib/lut-library.ts";
import {
  createPreset as createPresetApi,
  createPresetDirectory as createPresetDirectoryApi,
  deletePreset as deletePresetApi,
  deletePresetDirectory as deletePresetDirectoryApi,
  getPresetLibrary,
  movePreset as movePresetApi,
  renamePresetDirectory as renamePresetDirectoryApi,
} from "../../api/presets.ts";
import {
  hasLegacyWbPresets,
  newPresetDirectoryId,
  newPresetId,
  sanitizePresetLibrary,
  type PresetGroup,
  type PresetMutationOutcome,
  type PresetSnapshot,
  presetColorChoice,
} from "../../lib/presets.ts";
import { Button } from "../../components/ui/Button.tsx";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { isTauriRuntime } from "../../api/tauri-env.ts";
import type {
  DevelopParamsPayload,
  EditorRenderState,
  EditorViewportIntent,
} from "../../api/types.ts";
import type { AssetItem, RepositoryView } from "../../api/types.ts";
import type { BaseCurveLibrary } from "../../api/editor.ts";
import { getHistogram, getThumbBytes, listRepositories } from "../../api/db.ts";
import { formatDateTime } from "../../lib/datetime.ts";
import { browseSource } from "../../features/browse/grid-source.ts";
import type { BrowseStore } from "../../features/browse/store.ts";
import {
  EditorLeftPanel,
  EditorPanels,
  createLensQuery,
  EditorViewport,
  EDITOR_ZOOM_STEP,
  createEditorStrip,
  editorEmptyKind,
  editorVisibleRenderState,
  type EditorPhotoInfo,
  type EditorStore,
} from "../../features/editor/index.ts";
import { registerEditorActions, type EditorActions } from "../../features/editor/actions.ts";
import {
  formatAperture, formatDimensions, formatExposureBias, formatFocalLength,
  formatIso, formatShutter,
  assetItemExif,
  type SelectedFileMetadata,
} from "../../features/exif-strip/index.ts";
import { createThumbQueue } from "../../components/ui/thumb-queue.ts";
import { ConfirmDialog } from "../../components/ui/Dialog.tsx";
import { FilmStrip } from "../../components/ui/viewer/index.ts";
import { photosFromSource, viewingInfoOf } from "../../components/ui/viewer/index.ts";
import { buildFullscreenTarget } from "../../lib/fullscreen-target.ts";
import { registerViewerActions, type ViewerActions } from "../../components/ui/viewer/actions.ts";
import { PhotoStatusBar } from "../../components/ui/tiles/index.ts";
import { browseInfoMode } from "../../components/ui/tile-info.ts";
import {
  browseDisplayByTime,
  browseDisplayTileStep,
  commitBrowseDisplayTileStep,
  setBrowseDisplayTileStep,
} from "../../lib/display-prefs.ts";
import { locale, t } from "../../i18n/index.ts";

export interface EditorWorkspaceProps {
  store: EditorStore;
  /** 浏览侧的 store（库 / 目录 / 清单 / 选择 / 锚点都在它手里） */
  browse: BrowseStore;
  selectedMetadata: SelectedFileMetadata;
  /** browse 自己的胶片带尺寸档位（editor 用**自己那一份**，见 `lib/film-strip-prefs.ts`） */
  filmStripStep: number;
  onFilmStripStepChange: (step: number) => void;
  /** 「去导入」（空态里那颗按钮） */
  onOpenImport: () => void;
  onOpenColorProfiles: () => void;
  /** 调节响应率（设备级偏好；设置页改它、这里读它） */
  response: EditorResponseStore;
  /**
   * **提示通道**（`components/ui/Toast.tsx`）：编辑器里的失败 / 重要提示一律走它，
   * 不在面板里塞内联红字（崔总 2026-11-01：错误要统一口径）。
   */
  toast: ToastStore;
  class?: string;
}

export function EditorWorkspace(props: EditorWorkspaceProps): JSX.Element {
  const store = props.browse;
  const [sourceRevision, setSourceRevision] = createSignal(0);
  const [repositories, setRepositories] = createSignal<RepositoryView[]>([]);

  /**
   * 同一 derivedRevision 的两种字节；键是**浏览侧照片路径**（胶片带/总览队列的键），
   * 不是渲染线程的编辑目标路径（默认 RAW 基底时后者是 `_RAW/xxx.RW2`）。
   */
  const derivedPairs = new Map<string, { revision: number; overview: Uint8Array; grid: Uint8Array }>();
  const currentDerivedRevision = (path: string): number | null => untrack(() =>
    derivedRevisionForPhoto(props.store.renderState(), expectedPhotoPath(), currentPath(), path)
  );
  const loadDerived = async (path: string, size: "overview" | "grid"): Promise<Uint8Array | null> => {
    const revision = currentDerivedRevision(path);
    if (revision === null) return null;
    const pair = derivedPairs.get(path);
    if (pair?.revision === revision) return pair[size];
    // 取图命令按渲染线程的派生身份（编辑目标路径）检索。
    const derivedPath = untrack(() => props.store.renderState()?.derivedPath ?? null);
    if (derivedPath === null) return null;
    return getEditorDerivedImage(derivedPath, revision, size);
  };

  /** editor 胶片带与其它网格共用 384 thumb；当前张优先吃当前帧派生结果。 */
  const thumbs = createThumbQueue({
    load: async (path) => {
      if (currentDerivedRevision(path) !== null) return loadDerived(path, "grid");
      return (await getThumbBytes(path, "grid")) ?? null;
    },
  });
  const [issueThumbRevision, setIssueThumbRevision] = createSignal(0);
  const issueThumbs = createThumbQueue({
    load: (key) => {
      // key 由 issueThumbKey 生成（JSON.stringify）；包一层防异常路径的坏 key 崩掉队列
      try {
        const [repo, asset, variant] = JSON.parse(key) as [string, number, string];
        return getVariantThumb(repo, { assetId: asset, variant }, "grid");
      } catch {
        return Promise.resolve(null);
      }
    }, concurrency: 2, maxEntries: 128,
  });
  const issueThumbKey = (choice: string): string => {
    const repo = store.repositoryId(), asset = currentAssetId();
    if (repo === null || asset == null) return "";
    let variant = choice;
    if (choice === "latest" && !source().itemById(String(asset))?.edited) {
      variant = props.store.editBaseAvailable().bitmap ? "sooc" : "raw";
    }
    if ((variant === "sooc" && !props.store.editBaseAvailable().bitmap) ||
        (variant === "raw" && !props.store.editBaseAvailable().raw)) return "";
    /*
     * 修订号只推给**会随编辑变的两类**（sooc/raw/latest）；命名定稿是不可变快照，
     * 跟着重建只会让定稿列表在每次落库时整列闪一下（崔总 2026-10-10）。
     * 键一变就重取的闪白由 `IssueThumb` 的「旧图留守」兑现（panels.tsx）。
     */
    const revision = variant.startsWith("issue:") ? 0 : issueThumbRevision();
    return JSON.stringify([repo, Number(asset), variant, revision, choice]);
  };
  const overviewImages = createThumbQueue({
    /* 首张真帧派生前宁可等待，也不退回内嵌 JPEG/另一份 DB 栈凑图。 */
    load: (path) => loadDerived(path, "overview"),
    concurrency: 2,
    maxEntries: 24,
  });
  /*
   * 1920 预览的刷新**不押在任何用户动作的返回值上**（崔总 2026-10-10）：
   * 高质量降噪下这一张要跑十几秒（BM3D 在 3840 输入边上），以前 `confirmEdit`
   * 把它 await 在落库链里，连续调几根拉杆就排一串重复渲染，定稿时还要等完。
   * 现在：同内容单飞 + 新内容立即取代的后台队列；旧调用只在后台收尾。
   */
  let leavingEditor = false;
  const previews = createPreviewQueue({
    run: (path) => leavingEditor
      ? Promise.resolve(false)
      : refreshDevelopPreview(path, props.store.renderState()?.sessionId),
    onDuplicate: ({ identity, where }) => {
      // i18n-exempt: 控制台诊断（路径不进 console，后端日志另有脱敏）
      console.debug("[editor] 重复预览刷新已合并", { identity, where });
    },
    onError: (error) => {
      if (!leavingEditor) console.error("[editor] 预览图刷新失败", error); // i18n-exempt: 控制台诊断
    },
  });
  onCleanup(() => previews.dispose());
  onMount(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    void onCatalogChanged((change) => {
      if (change.repositoryId !== store.repositoryId()) return;
      for (const path of change.paths) {
        if (thumbs.get(path).status !== "idle") thumbs.refresh(path);
        if (overviewImages.get(path).status !== "idle") overviewImages.refresh(path);
      }
      if (change.assetIds.includes(Number(currentAssetId()))) setSourceRevision((value) => value + 1);
      void listRepositories().then(setRepositories).catch((error: unknown) => store.reportError(error));
    }).then((unsubscribe) => { if (disposed) unsubscribe(); else off = unsubscribe; });
    onCleanup(() => { disposed = true; off?.(); });
  });
  onCleanup(() => {
    thumbs.clear();
    overviewImages.clear();
    issueThumbs.clear();
    derivedPairs.clear();
  });

  onMount(() => {
    void (async () => {
      try {
        setRepositories(await listRepositories());
      } catch (error) {
        // 读不到库列表不该让工作区崩掉；空态会显示「还没有库」
        console.error("[editor] 读库列表失败", error); // i18n-exempt: 控制台诊断
      }
    })();
  });

  const applyLutLibrary = (library: LutLibrary): void => {
    props.store.setLutCategories(library.categories.map((category) => ({
      ...category,
      entries: library.entries.filter((entry) => entry.categoryId === category.id).map((entry) => ({
        id: entry.id, name: entry.originalFilename, available: entry.available,
        coverAvailable: entry.coverAvailable, hidden: entry.hidden,
      })),
    })));
  };
  onMount(() => {
    void getLutLibrary(pendingLegacyLutCategories())
      .then((library) => { if (library !== null) { applyLutLibrary(library); markLegacyLutCategoriesImported(); } })
      .catch((error: unknown) => reportError(String(error)));
  });
  /* 预设库（specs/editor-presets.md）：与 LUT 同一条路 —— 拿整库、清洗后进 store */
  /**
   * 旧预设（v1 / v2，白平衡按绝对值存）的迁移提示只出现一次（§6.5）。
   * 当次清洗已把它们规范成 v3（按「跟随拍摄色温」处理），这一步只是告知。
   */
  let wbMigratedNoticeShown = false;
  const applyPresetLibrary = (raw: unknown): void => {
    const legacyWb = hasLegacyWbPresets(raw);
    props.store.setPresetLibrary(sanitizePresetLibrary(raw));
    if (legacyWb && !wbMigratedNoticeShown) {
      wbMigratedNoticeShown = true;
      reportError(t("editor.preset.wbMigrated"));
    }
  };
  /*
   * 预设库的读写全部走**同一条串行链**（与 `persist` 同一个理由）：
   * IPC 完成顺序可能与发起顺序不同 —— 连续删除 / 移动时，晚回的旧整库
   * 会把已删条目重新显示（审计 2026-10-04）。串行后每次回写都是最新状态。
   */
  let presetTail: Promise<void> = Promise.resolve();
  const presetCall = <T,>(task: () => Promise<T>): Promise<T> => {
    const pending = presetTail.then(task, task);
    presetTail = pending.then(() => undefined, () => undefined);
    return pending;
  };
  onMount(() => {
    void presetCall(() => getPresetLibrary())
      .then((library) => { if (library !== null) applyPresetLibrary(library); })
      .catch((error: unknown) => reportError(String(error)));
  });
  /** 无 Tauri 运行时的统一回话（浏览器预览里点了保存也得说清原因）。 */
  const unavailable = (): PresetMutationOutcome =>
    ({ ok: false, message: t("editor.preset.unavailable") });
  const createPresetDirectoryW = async (name: string): Promise<PresetMutationOutcome> => {
    const trimmed = name.trim();
    const id = newPresetDirectoryId(props.store.presetDirectories());
    try {
      const library = await presetCall(() => createPresetDirectoryApi(id, trimmed));
      if (library === null) return unavailable();
      applyPresetLibrary(library);
      props.store.selectPresetDirectory(id);
      return { ok: true };
    } catch (error) {
      reportError(String(error));
      return { ok: false, message: String(error) };
    }
  };
  const createPresetW = async (name: string, directoryId: string, groups: readonly PresetGroup[]): Promise<PresetMutationOutcome> => {
    const trimmed = name.trim();
    const id = newPresetId(props.store.presets());
    const payload = JSON.stringify(props.store.presetSnapshot(groups));
    try {
      const library = await presetCall(() => createPresetApi(id, directoryId, trimmed, payload));
      if (library === null) return unavailable();
      applyPresetLibrary(library);
      props.store.selectPreset(id, { shiftKey: false });
      return { ok: true };
    } catch (error) {
      reportError(String(error));
      return { ok: false, message: String(error) };
    }
  };
  const deletePresetW = async (id: string): Promise<void> => {
    try {
      const library = await presetCall(() => deletePresetApi(id));
      if (library !== null) applyPresetLibrary(library);
    } catch (error) { reportError(String(error)); }
  };
  const deletePresetDirectoryW = async (id: string): Promise<void> => {
    try {
      const library = await presetCall(() => deletePresetDirectoryApi(id));
      if (library !== null) applyPresetLibrary(library);
    } catch (error) { reportError(String(error)); }
  };
  /*
   * 目录改名：走同一条串行链与整库回写。
   * 非空目录之所以是「改名」而不是「删除」（崔总 2026-10-10）：预设不能被顺手弄丢。
   * 重名 / 默认目录由后端报人话，弹窗里原样显示。
   */
  const renamePresetDirectoryW = async (id: string, name: string): Promise<PresetMutationOutcome> => {
    try {
      const library = await presetCall(() => renamePresetDirectoryApi(id, name.trim()));
      if (library === null) return unavailable();
      applyPresetLibrary(library);
      return { ok: true };
    } catch (error) {
      reportError(String(error));
      return { ok: false, message: String(error) };
    }
  };
  const movePresetsW = async (ids: readonly string[], directoryId: string): Promise<void> => {
    try {
      // 选中态在库刷新时已收敛，这里再排一次不存在的条目（审计 2026-10-04：
      // 拖动可能夹带已被其他操作删掉的幽灵 id）
      const known = new Set(props.store.presets().map((preset) => preset.id));
      const moving = ids.filter((id) => known.has(id));
      for (const id of moving) {
        const library = await presetCall(() => movePresetApi(id, directoryId));
        if (library !== null) applyPresetLibrary(library);
      }
    } catch (error) { reportError(String(error)); }
    // 释放后打开移入的目录（specs §5.3；原目录展开态从未被动过，自动还原）
    if (!props.store.presetExpanded(directoryId)) props.store.togglePresetDirectory(directoryId);
  };
  const createCategory = async (name: string): Promise<boolean> => {
    const trimmed = name.trim();
    if (trimmed === "" || props.store.lutCategories().some((item) => item.name.toLowerCase() === trimmed.toLowerCase())) return false;
    const id = newLutCategoryId(props.store.lutCategories());
    try {
      const library = await createLutCategory(id, trimmed);
      if (library === null) return props.store.addCategory(trimmed);
      applyLutLibrary(library);
      props.store.toggleCategory(id);
      return true;
    } catch (error) { reportError(String(error)); return false; }
  };
  const importDirectory = async (categoryId: string): Promise<string | null> => {
    if (lutBusy()) return null;
    const path = await pickDirectory({ title: t("editor.lut.import") });
    if (path === null) return null;
    setLutBusy(true);
    try {
      const result = await importLutDirectory(path, categoryId);
      if (result !== null) {
        applyLutLibrary(result.library);
        if (result.skipped.length > 0) reportError(result.skipped.slice(0, 3).join("；"));
        // 中止（用户点了取消）也要给摘要 —— 已导入的保留，数字必须看得见。
        const summary = t("editor.lut.importSummary", {
          imported: result.imported,
          restored: result.restored,
          duplicates: result.duplicates,
          failed: result.skipped.length,
        });
        return result.cancelled ? t("editor.lut.importCancelled", { summary }) : summary;
      }
    } catch (error) { reportError(String(error)); }
    finally { setLutBusy(false); }
    return null;
  };
  const hideLutEntry = async (id: string): Promise<void> => {
    try { const library = await hideLut(id); if (library !== null) applyLutLibrary(library); }
    catch (error) { reportError(String(error)); }
  };

  /** 库根目录（拼缩略图绝对路径用）。 */
  const root = createMemo(
    () => repositories().find((repo) => repo.id === store.repositoryId())?.root ?? null,
  );

  /*
   * 数据源：与浏览侧**同一个适配器**（`browseSource`）—— 显示序、分页、选择语义
   * 三者都与网格里看到的完全一致，编辑不另算一份顺序。
   */
  const source = createMemo(() =>
    browseSource({
      store,
      root,
      thumbs,
      tileStep: browseDisplayTileStep,
      setTileStep: setBrowseDisplayTileStep,
      commitTileStep: commitBrowseDisplayTileStep,
      grouped: browseDisplayByTime,
      infoMode: browseInfoMode,
    }),
  );

  const photos = createMemo(() => photosFromSource(source()));

  /**
   * 全屏看图要的清单（flowbar 的全屏按钮 + `viewer.fullscreen` 命令）。
   *
   * 与 browse / import 同一份显示序函数 —— 编辑里看到的邻居就是浏览里看到的邻居。
   */
  const fullscreenTarget = createMemo(() =>
    buildFullscreenTarget(photos(), store.selection().anchor),
  );

  /**
   * 胶片带适配：**读**锚点、**写**回 browse store 的选择（`AGENTS.md` §11.4 红线）。
   *
   * 点一格 = 把选择换成那一张（与网格里点一下同义），锚点随之移动 ——
   * 于是「编辑里换一张、回浏览还是它」自然成立。
   */
  const strip = createEditorStrip({
    photos,
    anchorId: () => store.selection().anchor,
    goTo: (index) => {
      const photo = photos()[index];
      if (photo === undefined) return;
      store.select(Number(photo.id), "replace");
    },
  });

  const current = createMemo(() => strip.current());
  // 只把稳定的 id 当作换图依赖：缩略图刷新会换 ViewerPhoto 对象引用。
  const currentAssetId = createMemo(() => current()?.id ?? null);
  const [compareReference, setCompareReference] = createSignal<string>("sooc");
  let compareReferenceSequence = 0;
  let lastCompareReferenceKey = "";
  /** 同一项再点一次的「强制重发」计数（信号值不变也要重跑 effect）。 */
  const [compareReferenceRevision, setCompareReferenceRevision] = createSignal(0);
  let toolAssetId: string | null | undefined;
  createEffect(() => {
    const id = currentAssetId();
    if (toolAssetId !== undefined && id !== toolAssetId) {
      props.store.closeTool();
      setCompareReference("sooc");
    }
    toolAssetId = id;
  });
  // 先读这张的 latest 来源和参数，再允许首帧显影；避免先解 RAW、随后因旧栈是 SOOC 又解一次。
  const [developReadyAssetId, setDevelopReadyAssetId] = createSignal<string | null>(null);

  /* ── GPU 视口（M3-W2）：握手 / 轮询 / 换照片 / 动作槽 ─────────────
   *
   * 工作区在这一块里的职责是「接线」，不是像素：
   *
   * | 谁 | 管什么 |
   * | --- | --- |
   * | 前端 | 何时起/停渲染线程、当前是哪张、把状态摊给视口与根节点 |
   * | Rust | 视口变换、解码、纹理、设备丢失与重启 |
   */
  const [rendererBound, setRendererBound] = createSignal(false);

  /** 当前照片的**绝对路径**（锚点那张；没有就是 `null`）。 */
  const currentPath = createMemo(() => current()?.path ?? null);
  let requestedDerivedKey = "";
  const [derivedReadRetry, setDerivedReadRetry] = createSignal(0);
  let derivedRetryAttempt = 0;
  let derivedRetryKey = "";
  createEffect(on(
    () => [
      props.store.renderState()?.derivedPath ?? null,
      props.store.renderState()?.derivedRevision ?? 0,
      currentPath(),
      expectedPhotoPath(),
      derivedReadRetry(),
    ] as const,
    () => {
      const path = currentPath();
      const editPath = expectedPhotoPath();
      const state = props.store.renderState();
      const revision = derivedRevisionForPhoto(state, editPath, path, path ?? "") ?? 0;
      if (path === null || editPath === null || revision <= 0) return;
      const key = `${revision}:${path}`;
      if (requestedDerivedKey === key) return;
      requestedDerivedKey = key;
      if (derivedRetryKey !== key) {
        derivedRetryKey = key;
        derivedRetryAttempt = 0;
      }
      let active = true;
      const scheduleRetry = (): void => {
        if (!active || derivedRetryAttempt >= DERIVED_READ_MAX_RETRIES) return;
        const delay = derivedReadRetryDelayMs(derivedRetryAttempt);
        derivedRetryAttempt += 1;
        requestedDerivedKey = "";
        window.setTimeout(() => {
          if (active) setDerivedReadRetry((value) => value + 1);
        }, delay);
      };
      void Promise.all([
        getEditorDerivedImage(editPath, revision, "overview"),
        getEditorDerivedImage(editPath, revision, "grid"),
      ]).then(([overview, grid]) => {
        if (!active) return;
        if (overview === null || grid === null) {
          scheduleRetry();
          return;
        }
        if (currentPath() !== path || currentDerivedRevision(path) !== revision) return;
        derivedRetryAttempt = 0;
        // 先删再插：重访旧照片也要把它移到最新，别被下一次写入误淘汰。
        derivedPairs.delete(path);
        derivedPairs.set(path, { revision, overview, grid });
        while (derivedPairs.size > DERIVED_PAIR_CACHE_LIMIT) {
          const oldest = derivedPairs.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          derivedPairs.delete(oldest);
        }
        // 同一 revision 一起失效；loader 从上面预取好的同一组字节出图。
        thumbs.refresh(path);
        overviewImages.refresh(path);
      }).catch((error: unknown) => {
        if (!active) return;
        console.error("[editor] 当前帧派生小图读取失败", error); // i18n-exempt: 控制台诊断
        scheduleRetry();
      });
      onCleanup(() => { active = false; });
    },
  ));
  createEffect(() => {
    const path = currentPath();
    if (path !== null) thumbs.request(path, true);
  });
  // 目标文件由 Rust 解析（RAW / SOOC）。状态轮询里旧照片的帧不能冒充它。
  const [expectedPhotoPath, setExpectedPhotoPath] = createSignal<string | null>(null);
  let sourcePrepareTail = Promise.resolve();
  const sourceToPrepare = createMemo(() => {
    const state = props.store.renderState();
    return state?.decode === "ready" && state.photoPath === expectedPhotoPath()
      ? currentPath() : null;
  });
  /**
   * 胶片带上当前照片的**前后各一张**（W2 §4.6 的邻图预热用）。
   *
   * 显示序里找一次下标（每次换照片一次，O(当前页)），缓住供下一次直接用；
   * 找不到（筛掉了 / 还没载入）就返回空 —— 预热是加分项，不为此多做工作。
   */
  let neighborAnchor: { id: string; index: number } | null = null;
  const neighborPaths = (): string[] => {
    const item = current();
    if (item === null) return [];
    const tiles = source();
    const total = tiles.count();
    const idAt = (position: number): string | null => tiles.itemAt(position)?.id ?? null;
    let index = neighborAnchor !== null && neighborAnchor.id === item.id
      ? neighborAnchor.index : -1;
    if (index < 0 || idAt(index) !== item.id) {
      index = -1;
      for (let i = 0; i < total; i += 1) {
        if (idAt(i) === item.id) { index = i; break; }
      }
      if (index < 0) return [];
      neighborAnchor = { id: item.id, index };
    }
    const paths: string[] = [];
    for (const offset of [-1, 1]) {
      const neighbor = tiles.itemAt(index + offset);
      if (neighbor !== null && !neighbor.missing) paths.push(neighbor.path);
    }
    return paths;
  };
  createEffect(() => {
    const path = sourceToPrepare();
    if (path === null) return;
    let active = true;
    // 连续扫过胶片带不排满解码队列；当前真帧就绪、停留 300ms 后串行补图。
    const timer = setTimeout(() => {
      sourcePrepareTail = sourcePrepareTail.then(async () => {
        if (!active || sourceToPrepare() !== path) return;
        await prepareIssueSources(path);
        if (active && currentPath() === path) setIssueThumbRevision((value) => value + 1);
        // 邻图预热：同一段空闲窗口，只把「编辑过且缺快照」的邻居排进后台队列
        if (active && sourceToPrepare() === path) await prefetchEditorNeighbors(neighborPaths());
      }).catch((error: unknown) => console.error("[editor] 原始源小图生成失败", error)); // i18n-exempt: 后台缓存诊断
    }, 300);
    onCleanup(() => { active = false; clearTimeout(timer); });
  });

  /**
   * 状态回写：渲染线程说「画出来了」才把洞口切成透明。
   *
   * 三条都要：
   * * `bound` —— 会话还在（线程走了就得退回 DOM，否则洞口会停在一张旧帧上）；
   * * `ready` —— 设备与 surface 都就绪；
   * * `paintedPath` —— **真的出过图**；没有它就没有「谁在画这块矩形」的保证。
   */
  /*
   * **错误一律走统一消息通道**（`components/ui/Toast.tsx`，崔总 2026-11-01）：
   * 面板里不再塞内联红字。`reportError` 带 3 秒去重 —— 拖动 / 轮询里同一个失败
   * 会反复触发，不去重就会把 toast 刷屏。
   */
  let lastReported = { message: "", at: 0 };
  const reportError = (message: string | null | undefined): void => {
    if (message === null || message === undefined || message === "") return;
    const now = Date.now();
    if (lastReported.message === message && now - lastReported.at < 3000) return;
    lastReported = { message, at: now };
    props.toast.show({ tone: "danger", message });
  };
  const [resetOpen, setResetOpen] = createSignal(false);
  let resetTarget: string | null = null;
  const [lutBusy, setLutBusy] = createSignal(false);
  const [issueLibrary, setIssueLibrary] = createSignal<IssueLibrary | null>(null);
  /** 非拖动的显影栈变化（切 SOOC/RAW/定稿、撤销重做）也要重新匹配定稿库。 */
  const [issueLibraryTick, setIssueLibraryTick] = createSignal(0);
  /*
   * 切定稿的**选中态先行**（崔总 2026-09-28）：面板的高亮不能等后端 ——
   * `issues.selection` 要走 60ms 防抖 + IPC + 重算才追上来，那一下看着像「点不动」。
   * 点击时立刻写入 override，`selection` 追平或换图时清掉。
   */
  const [issueSelectionOverride, setIssueSelectionOverride] = createSignal<IssueSelection | null>(null);
  /*
   * 同一次切换的**中央提示**（崔总 2026-09-28）：渲染超过短阈值才显示（不闪），
   * 「画完了」的判据用 `renderState` 里现成的 `appliedParamsRev >= paramsRev`
   * （那两个字段就是干这个的：我发的那次参数画上屏幕没有）。
   */
  const [issueSwitching, setIssueSwitching] = createSignal(false);
  let issueSwitchTimer: number | undefined;
  let issueSwitchPending = false;
  const sameSelection = (a: IssueSelection | null | undefined, b: IssueSelection | null): boolean => {
    if (a === undefined) return false;
    if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) return a.issue === b.issue;
    return a === b;
  };
  createEffect(() => {
    // 后端追平了先行值，或换了库/照片 —— 先行值功成身退
    if (sameSelection(issueLibrary()?.selection, issueSelectionOverride())) setIssueSelectionOverride(null);
  });
  createEffect(() => {
    void currentAssetId(); void store.repositoryId();
    setIssueSelectionOverride(null);
  });
  createEffect(() => {
    const state = props.store.renderState();
    if (state === null) return;
    if (issueSwitchPending && state.paramsRev > 0 && state.appliedParamsRev >= state.paramsRev) {
      issueSwitchPending = false;
      setIssueSwitching(false);
    }
  });
  const [issueFocusTick, setIssueFocusTick] = createSignal(0);
  const [finalizeOpen, setFinalizeOpen] = createSignal(false);
  const [finalizeName, setFinalizeName] = createSignal("");
  /*
   * 改名：与「保存为新定稿」同一个对话框形状（只换标题与按钮文案），
   * 差处只有一个 —— 名字的初始值是**这条定稿的名字**，已经填好。
   */
  const [renameTarget, setRenameTarget] = createSignal<Issue | null>(null);
  const [renameName, setRenameName] = createSignal("");
  const [renameBusy, setRenameBusy] = createSignal(false);
  const [renameError, setRenameError] = createSignal<string | null>(null);
  let renameRevision = 0;
  const [finalizeBusy, setFinalizeBusy] = createSignal(false);
  /*
   * 正在生成的定稿（2026-09-29 崔总）：确认后**立刻**在定稿页签现身（占位 + 预览位转圈），
   * 后端渲染/编码完成回填列表后由真实条目接替。换照片、成败、异常都清掉。
   */
  const [pendingIssue, setPendingIssue] = createSignal<{ name: string; sourceBase: "raw" | "sooc" } | null>(null);
  const issueDestroy = createEasyDestroy();

  const applyRenderState = (state: EditorRenderState | null): void => {
    const expected = untrack(expectedPhotoPath);
    const visibleState = editorVisibleRenderState(state, expected);
    const currentFrame = visibleState?.paintedPath != null;
    props.store.setRenderState(visibleState);
    /*
     * 覆盖层的实时变换也跟着这条 250ms 的轮询走：手势期间由 `lib/overlay-live.ts`
     * 的按需 rAF 链补到每帧一次（换图 / 切工具 / 面板尺寸变化这些没有手势的
     * 变化则靠这里——它们只需要对上，不需要“跟手”）。
     */
    publishOverlayLive(visibleState === null ? null : {
      transform: visibleState.overlayTransform,
      scale: visibleState.overlayScale,
      rotation: visibleState.overlayRotation,
      photoPath: visibleState.paintedPath ?? null,
    });
    props.store.setHoleActive(
      currentFrame && state !== null && state.bound && state.ready,
    );
    /*
     * 拍摄色温（K）由渲染线程从 RAW 元数据算出来 —— 它是**色温拉杆的基线**
     * （`AGENTS.md` §11.5：载入照片时标尺要挪到照片自己的色温上）。
     * 写进 store 之后，载荷里的 `asShotTemperature` 跟着变 ⇒ 参数自动重发一次。
     */
    props.store.setAsShotTemperature(
      state?.photoPath === expected ? (state?.asShotTemperature ?? null) : null,
    );
  };

  /** 发一条视口意图（缩放 / 平移 / 适配）——失败只记控制台，不带崩界面。 */
  const sendIntent = (intent: EditorViewportIntent): void => {
    void sendEditorViewportIntent(intent).catch((error: unknown) => {
      console.error("[editor] 视口意图失败", error); // i18n-exempt: 控制台诊断
    });
  };

  /**
   * 手动输入的目标缩放（`1.0` = 100%）：按当前值折成 `zoomBy` 的倍率。
   *
   * 为什么不新增一个 `zoomTo` 意图：视口的夹取与错点保持都在 Rust 的 `zoom_at` 里，
   * 一个倍率就够表达「到那个倍率」—— 少一条命令、少一处要同步的语义。
   */
  const zoomTo = (target: number): void => {
    const current = props.store.renderState()?.zoom ?? null;
    if (current === null || current <= 0 || !Number.isFinite(target) || target <= 0) return;
    sendIntent({ kind: "zoomBy", factor: target / current });
  };

  /** 起渲染线程（挂载时一次；「重试」也走它 —— Rust 侧对已死的线程会重新起一个）。 */
  const startRenderer = (): void => {
    void bindEditorRenderer()
      .then((state) => {
        applyRenderState(state);
        setRendererBound(true);
      })
      .catch((error: unknown) => {
        // 起不来不是致命的：视口退化成 DOM（水印 + 一句说明），编辑器其余部分照常可用
        console.error("[editor] 渲染线程起不来", error); // i18n-exempt: 控制台诊断
        setRendererBound(false);
      });
  };

  onMount(() => {
    if (!isTauriRuntime()) return;
    startRenderer();
    // 轮询：既是握手（ready / paintedPath），也是**上报通道**（重启次数 / 当前错误）
    const timer = window.setInterval(() => {
      void getEditorRenderState()
        .then((state) => applyRenderState(state))
        .catch(() => {
          // 读状态失败不弹错：下一轮再试（它的失败不能把编辑器搞成错误页）
        });
    }, 250);
    onCleanup(() => {
      window.clearInterval(timer);
      leavingEditor = true;
      const finalPath = currentPath();
      const finalAssetId = currentAssetId();
      const finalRepositoryId = store.repositoryId();
      const finalDirty = props.store.developDirty();
      void (async () => {
        let canRefresh = finalPath !== null;
        if (finalDirty && finalAssetId !== null && finalAssetId !== undefined && finalRepositoryId !== null) {
          const stack = currentDevelopStack();
          try {
            await persist(() => commitDevelopStack(finalRepositoryId, Number(finalAssetId), stack));
          } catch (error) {
            canRefresh = false;
            console.error("[editor] 退出前落库失败", error); // i18n-exempt: 控制台诊断
          }
        }
        const stopped = performance.now();
        try {
          await unbindEditorRenderer();
          const elapsed = Math.round(performance.now() - stopped);
          if (elapsed >= 100) console.debug(`[editor] 停渲染线程 ${elapsed}ms`); // i18n-exempt: 控制台诊断
        } catch (error) {
          console.error("[editor] 停渲染线程失败", error); // i18n-exempt: 控制台诊断
        }
        if (canRefresh && finalPath !== null) await refreshDevelopPreview(finalPath);
      })().catch((error: unknown) => {
        console.error("[editor] 退出前最终预览刷新失败", error); // i18n-exempt: 控制台诊断
      });
      applyRenderState(null);
      setRendererBound(false);
    });
  });

  /**
   * **参数 → 管线**：载荷一变就发（帧合并 + 尾样本必发，见 `createLatestCoalescer`）。
   *
   * 拖动中每帧一条完全没问题：Rust 侧按「最新者优先」丢弃过期任务，
   * 而且管线跑在**显影线程**上 —— 渲染线程永远只管画上一张，拖动与缩放不会卡。
   */
  const paramsSender = createLatestCoalescer<{payload:DevelopParamsPayload;assetId:string;repositoryId:string|null}>({
    // 调节响应率（设置页两档）：拖动期间两次发送至少隔这么久；
    // 松手那一次由 `confirmEdit()` 调 `flush()` 发出，不受限流影响。
    intervalMs: () => props.response.intervalMs(),
    isCurrent:({assetId,repositoryId})=>!leavingEditor && currentAssetId()===assetId && store.repositoryId()===repositoryId && developReadyAssetId()===assetId,
    send: ({payload,assetId,repositoryId}) => {
      // 镜头配置要后端读这张照片的拍摄参数 —— 载荷走的是**高频**那条路，
      // 所以这里只传两个标量（`null` = 还没有当前照片，后端就不解析镜头）
      void setEditorParams(
        repositoryId,
        Number(assetId),
        payload,
      ).catch((error: unknown) => {
        // 参数被拒（非法值 / 渲染线程没了）**不能只进控制台**：画面会停在最后一帧，
        // 用户看到的是「拉什么杆都没反应」。走面板那条错误通道，让原因留在界面上。
        console.error("[editor] 显影参数被拒", error); // i18n-exempt: 控制台诊断
        reportError(String(error));
      });
    },
  });
  onCleanup(() => {
    paramsSender.dispose();
  });

  createEffect(() => {
    const payload = props.store.developPayload();
    if (!rendererBound()) return;
    const assetId=currentAssetId();const repositoryId=store.repositoryId();
    if(assetId==null || developReadyAssetId()!==assetId)return;
    paramsSender.push({payload,assetId,repositoryId});
  });

  const rotationSender = createLatestCoalescer<number>({
    send: (degrees) => sendIntent({ kind: "setRotation", degrees }),
  });
  onCleanup(rotationSender.dispose);

  /** 工具草稿仅驻留在 Rust；前端发送选项和原始指针事实。 */
  createEffect(() => {
    if (!rendererBound()) return;
    const tool = props.store.tool();
    rotationSender.dispose();
    const initialRatio = untrack(() => {
      if (tool !== "crop") return null;
      const selected = props.store.cropRatio();
      const size = props.store.renderState()?.originalImage;
      return selected.id === "original" && size != null && size.height > 0
        ? size.width / size.height : selected.ratio;
    });
    sendIntent({ kind: "setTool", tool: tool === "compare" ? null : tool, initialRatio });
    if (tool === "rotate") props.store.setAngle(untrack(() => props.store.geometry()?.rotation ?? 0));
  });
  createEffect(() => {
    if (!rendererBound() || props.store.tool() !== "rotate") return;
    rotationSender.push(props.store.angle());
  });
  let seenToolRevision = 0;
  createEffect(() => {
    const state = props.store.renderState();
    if (state === null) return;
    const previousRevision = seenToolRevision;
    seenToolRevision = state.toolRevision;
    // 只认本次新增的拉直结果；退出期间也消费修订，旧快照不能覆盖刚进入的角度。
    if (state.toolRevision <= previousRevision || props.store.tool() !== "rotate") return;
    props.store.setAngle(state.rotation);
  });
  let lastCropKey = "";
  createEffect(() => {
    if (!rendererBound() || props.store.tool() !== "crop") { lastCropKey = ""; return; }
    const selected = props.store.cropRatio();
    const size = props.store.renderState()?.originalImage;
    const ratio = selected.id === "original" && size != null && size.height > 0
      ? size.width / size.height : selected.ratio;
    const key = `${selected.id}:${ratio ?? "free"}:${size?.width ?? 0}:${size?.height ?? 0}`;
    if (key === lastCropKey) return;
    lastCropKey = key;
    sendIntent({ kind: "setCropRatio", ratio });
  });

  createEffect(() => {
    if (props.store.editBase() !== "raw" && compareReference() === "raw") setCompareReference("sooc");
  });
  createEffect(() => {
    const bound = rendererBound();
    const tool = props.store.tool();
    const choice = compareReference();
    void compareReferenceRevision();
    const assetId = currentAssetId();
    const repositoryId = store.repositoryId();
    const path = expectedPhotoPath();
    const library = issueLibrary();
    if (!bound || tool !== "compare" || assetId == null || repositoryId === null || path === null) {
      lastCompareReferenceKey = "";
      return;
    }
    const issueId = choice.startsWith("issue:") ? Number(choice.slice(6)) : null;
    if (issueId !== null && (!Number.isSafeInteger(issueId) || !library?.issues.some((issue) => issue.id === issueId))) return;
    const key = `${repositoryId}:${assetId}:${path}:${choice}`;
    if (lastCompareReferenceKey === key) return;
    lastCompareReferenceKey = key;
    const sequence = ++compareReferenceSequence;
    if (issueId !== null) {
      void setEditorReferenceIssue(repositoryId, Number(assetId), issueId, path, sequence)
        .catch((error: unknown) => {
          if (sequence === compareReferenceSequence && expectedPhotoPath() === path) reportError(String(error));
        });
    } else if (choice === "sooc" || choice === "raw") {
      sendIntent({ kind: "setReferenceBase", base: choice, sequence });
    }
  });

  /** 三工具互斥由 store 管；渲染线程只接收对比开关并保存分线。 */
  createEffect(() => {
    if (!rendererBound()) return;
    const enabled = props.store.tool() === "compare";
    sendIntent({ kind: "setCompare", enabled });
  });

  /**
   * 对比参照的**实际来源**（§5.2）：菜单选中态看用户的选择，标签看后端真值
   * （`RenderState.referenceBase`）——降级时显示「用户的选择 → 实际来源」，
   * 例如「SOOC → RAW」（这张照片没有位图侧）。真值未就绪时先显示选择本身。
   */
  const compareReferenceLabel = (): string => {
    const choice = compareReference();
    const nameOf = (value: string): string => value.startsWith("issue:")
      ? (issueLibrary()?.issues.find((entry) => `issue:${entry.id}` === value)?.name ?? t("editor.issue.latest"))
      : t(value === "raw" ? "editor.base.raw" : "editor.base.sooc");
    const state = props.store.renderState();
    const truth = state?.referenceReady ? state.referenceBase : null;
    const chosen = nameOf(choice);
    if (truth === null || truth === choice) return chosen;
    return `${chosen} → ${nameOf(truth)}`;
  };

  /** 锚点一变就换纹理（渲染线程自己负责解码与两档切换）。 */
  createEffect(() => {
    if (!rendererBound()) return;
    const assetId = currentAssetId();
    const repositoryId = store.repositoryId();
    const editBase = props.store.editBase();
    sourceRevision();
    let active = true;
    onCleanup(() => {
      active = false;
    });
    setExpectedPhotoPath(null);
    setCompareReference("sooc");
    untrack(() => applyRenderState(props.store.renderState()));
    if (assetId === null || assetId === undefined || repositoryId === null) {
      void setEditorPhoto(null).catch(() => undefined);
      return;
    }
    if (developReadyAssetId() !== assetId) return;
    /*
     * **编辑落在哪个文件上**（人类 2026-09-24）：默认 RAW，总览图下的 SOOC / RAW 按钮
     * 可切（`store.editBase()` 是这个 effect 的依赖 —— 切一下就重新解析并重解这张图）。
     * 哪个文件、路径怎么拼由 Rust 侧解析（`develop_edit_target`）—— 前端不拼路径。
     * 解析失败就退回当前显示的路径（至少还能看/能编辑位图）。
     */
    void getDevelopEditTarget(repositoryId, Number(assetId), editBase)
      .then((target) => {
        if (!active) return null;
        // 两侧可用性给总览的切换按钮用：缺文件的那一侧禁用，不让用户白点
        props.store.setEditBaseAvailable({
          bitmap: target?.hasBitmap ?? false,
          raw: target?.hasRaw ?? false,
        });
        if (target?.actualBase && target.actualBase !== props.store.editBase()) {
          props.store.setEditBase(target.actualBase);
        }
        return target?.path ?? currentPath();
      })
      .catch(() => (active ? currentPath() : null))
      .then((path) => {
        if (!active) return;
        setExpectedPhotoPath(path);
        untrack(() => applyRenderState(props.store.renderState()));
        return setEditorPhoto(path);
      })
      .then(() => {
        if (!active) return;
        // 换图命令会作废上一张仍在解析的参数请求。照片入队后再补发
        // 当前参数，保证「空栈的新图」也不会短暂套着上一张的调整。
        paramsSender.push({payload:props.store.developPayload(),assetId,repositoryId});
        paramsSender.flush();
      })
      .catch((error: unknown) => {
        if (!active) return;
        console.error("[editor] 换照片失败", error); // i18n-exempt: 控制台诊断
      });
  });

  // IPC 调用的完成顺序可能与发起顺序不同；同一会话的编辑写入和 preview
  // 生成串行，避免一次旧的松手结果在较新的版本之后写回 latest 缓存。
  let persistTail: Promise<void> = Promise.resolve();
  const persist = <T,>(task: () => Promise<T>): Promise<T> => {
    const pending = persistTail.then(task, task);
    persistTail = pending.then(() => undefined, () => undefined);
    return pending;
  };

  /**
   * 拍摄色温未知时的落库提示只出现一次（同一个会话里）。
   * 这不是错误，是「这一次落库按跟随 as-shot 处理」的说明。
   */
  let wbBaselineNoticeShown = false;
  /** 应用预设时白平衡被跳过（拍摄色温未知）的提示也只出现一次。 */
  let wbApplySkipNoticeShown = false;
  /**
   * 当前编辑栈（落库 / 定稿 / 取样共用一份）。
   *
   * `excludeAreaId`：**种子取样**时要把「待落点」那一层去掉 —— 它还没落点
   * （种子是中性灰、容差是默认值），把它算进「该层输入」会污染取样结果。
   */
  const currentDevelopStack = (excludeAreaId: number | null = null): DevelopStack => {
    const payload = props.store.developPayload();
    const asShotK = payload.asShotTemperature ?? null;
    let values = payload.values;
    /*
     * 温度是**相对基线**的（`specs/editor-session-pipeline.md` §6.3）：拍摄色温未知
     * （切图瞬间 / 元数据读不到）时，显式值没法表达「相对谁」 —— 落库成绝对值会在
     * 重开时按另一条基线解释（现象 3 的数据侧）。按「跟随拍摄色温」处理：
     * 不写温度项，其余项照常。
     */
    if (asShotK === null && values.temperature !== undefined) {
      const { temperature: _followShot, ...rest } = values;
      values = rest;
      if (!wbBaselineNoticeShown) {
        wbBaselineNoticeShown = true;
        props.toast.show({ tone: "info", message: t("editor.wb.baselineUnknown") });
      }
    }
    return { color: payload.color ?? null, values, curves: payload.curves, asShotK,
      sourceBase: props.store.editBase(), lensProfile: payload.lensProfile,
      baseCurveProfile: props.store.baseCurveProfile(),
      baseCurvePoints: props.store.baseCurvePoints()?.map(([x,y]) => [x,y] as [number,number]) ?? null,
      autoAdjust: props.store.autoAdjustBaseline(),
      lutChain: props.store.lutChain().map((layer) => ({ ...layer })),
      lutEnabled: props.store.lutEnabledSetting(),
      lensEnabled: payload.lensEnabled, nrMethod: payload.nrMethod, geometry: payload.geometry,
      areas: excludeAreaId === null
        ? payload.areas
        : payload.areas.filter((area) => area.id !== excludeAreaId),
      defaultIndex: payload.defaultIndex === null
        ? null
        : Math.min(
          payload.defaultIndex,
          payload.areas.filter((area) => area.id !== excludeAreaId).length,
        ) };
  };

  const [profileEntries,setProfileEntries] = createSignal<ColorProfileEntry[]>([]);
  const refreshProfiles = (): void => { void getColorProfileLibrary().then(library=>setProfileEntries(library?.entries ?? []))
    .catch(error=>reportError(String(error))); };
  onMount(refreshProfiles);
  let proofRevision = 0;
  createEffect(() => {
    if (!rendererBound()) return;
    const target = props.store.proofEnabled() ? props.store.proofTarget() : null;
    const warning = props.store.proofWarning(); const revision = ++proofRevision;
    void setEditorProof(target,warning).catch(error=> {
      if (revision !== proofRevision) return;
      props.store.setProofEnabled(false); reportError(String(error));
    });
  });
  const applyColor = async (profileId: string|null): Promise<void> => {
    const path=expectedPhotoPath(); const assetId=currentAssetId();
    if (!enabled() || path === null || assetId == null) return;
    const color=await preparePhotoColor(path,profileId);
    if (!enabled() || expectedPhotoPath() !== path || currentAssetId() !== assetId) return;
    props.store.setColorState(color);
    confirmEdit();
  };
  const [colorBatchReview,setColorBatchReview]=createSignal<ColorBatchReview|null>(null);
  const reviewColorBatch=async (profileId:string|null):Promise<void>=> {
    const repositoryId=store.repositoryId();if(repositoryId===null)return;
    const ids=[...store.selection().ids].map(Number);
    const review=await reviewPhotoColors(repositoryId,ids,profileId);
    if(store.repositoryId()===repositoryId)setColorBatchReview(review);
  };

  /**
   * **confirm（确认）—— 用户一次编辑操作节点结束，唯一的快照建立入口。**
   *
   * 崔总 2026-10-09 定的结构（纪律抄在 `AGENTS.md` §2.21）：
   * **快照只在 confirm 时建立**，拖动过程中绝不落库；每加一个编辑功能，
   * 先问「它有哪些操作节点」，把每个节点接到 `onConfirm` 上。
   *
   * 拖动中每帧都写库会把单写者线程淹掉，而且没有意义 ——
   * 高频那条路是 `setEditorParams`（只发内存参数给渲染线程）。
   *
   * ## 现有 confirm 节点（逐面板核对，2026-10-09；变更点用「哪些方法会改 profile」反查得到）
   *
   * | 面板 / 控件 | 节点 |
   * | --- | --- |
   * | 参数拉杆 `SliderRow` | 松手（Zag `onValueChangeEnd`）；双击把手归位（`onReset`） |
   * | 降噪方式 `CompactChoice` | 选择即确认 |
   * | 镜头 `LensExtras` | 选配置文件；启用开关 |
   * | 曲线 `CurveEditor` | 拖动松手（`pointerup`/`cancel`）；双击删点；重置 |
   * | LUT `LutPanel` | 选中一条；应用开关 |
   * | 预设 `PresetPanel` | 应用预设（`onApplyPreset`） |
   * | 色彩输入 | 「应用 / 恢复自动 / 批量」按钮（选 profile 只是预览） |
   * | 工具栏 | 自动调整；重置修改 / 恢复自动；编辑源 SOOC↔RAW |
   * | 定稿 | **创建**定稿（先 confirm 再渲染）；**切定稿只是「看」，不写库**（2026-10-27） |
   * | 画布工具 | 裁切 / 旋转的「确认」（`confirmTool`） |
   * | 编辑区（area）面板 | 新建层；删除层；拖动排序松手；双击改名提交；启停开关 |
   * | 画布控制点 | **落点**（`Ctrl` 拖动圆片改采样位松手；拖 handle 改容差松手） |
   *
   * **不是** confirm 节点：旋转角度拉杆（工具草稿，落库在工具确认那一步）、
   * 载入/换照片时后端回填的实际基线（`setEditBase(target.actualBase)` —— 自动纠正不是用户操作）。
   */
  const confirmEdit = (): void => {
    if (leavingEditor) return;
    /*
     * **松手必然触发一次计算**（崔总 2026-10-09）：限流只压拖动期间，
     * 最后那一下不能被压住 —— 先把挂起的参数发出去，再走落库与预览刷新。
     */
    paramsSender.flush();
    const assetId = currentAssetId();
    const repositoryId = store.repositoryId();
    if (assetId === null || assetId === undefined || repositoryId === null) return;
    if (developReadyAssetId() !== assetId) return;
    if (!props.store.developDirty()) return;
    const rev = props.store.developRev();
    const path = currentPath();
    const stack = currentDevelopStack();
    void persist(async () => {
      const committed = await commitDevelopStack(repositoryId, Number(assetId), stack);
      store.noteDevelopCommit(committed);
    })
      .then(() => {
        if (currentAssetId() === assetId && props.store.developRev() === rev) {
          props.store.markCommitted(rev);
        }
        /*
         * 快照已建立：记一次 confirm（诊断计数）。
         * 真机上「快照少了/多了」时先看这个计数（见 `EditorStore.confirmTick` 的注释）；
         * DEV 下额外打一行摘要，能直接看见每次 confirm 带了什么。
         */
        props.store.noteConfirm(
          // i18n-exempt: confirm 诊断摘要（只进 console 与诊断计数，不进界面）
          `rev ${rev} · ${Object.keys(stack.values).length} 参数 · ${Object.keys(stack.curves).length} 曲线`,
        );
        /*
         * 诊断日志**不进 DEV 守卫**（崔总 2026-10-09 排查快照问题时要在真机上抓它）：
         * `console.debug` 是 verbose 级别，平时不打扰；排查时打开控制台就能对照
         * 「每一次 confirm 带了什么」—— 与 `confirmTick` 是同一份事实的两个形式。
         */
        console.debug("[editor] confirm", { // i18n-exempt: 控制台诊断
          rev,
          values: stack.values,
          curves: Object.keys(stack.curves),
          lutChain: stack.lutChain?.map((layer) => layer.id),
          lutEnabled: stack.lutEnabled,
          sourceBase: stack.sourceBase,
        });
        if (path !== null) {
          setIssueThumbRevision((value) => value + 1);
          /* 当前 overview / film thumb 等同一 derivedRevision，不再从 DB 各自重渲。 */
          // 1920 持久预览排队在后台；它不参与当前编辑小图的像素来源。
          void previews.push(path, persistTail, String(rev));
        }
      })
      .catch((error: unknown) => {
        // 落库失败不静默：画面还是对的，但下次换照片会丢 —— 必须让人知道
        console.error("[editor] 编辑栈落库失败", error); // i18n-exempt: 控制台诊断
        reportError(String(error));
      });
  };

  /**
   * **控制点落点**（画布单击）。
   *
   * 顺序：把点击位置换成归一化坐标（矩阵是 Rust 给的，这里只做逆变换）→
   * Rust 取样「该层输入」的特征向量 → **到这一刻才创建那一层** → confirm（一步撤销）。
   *
   * 为什么先取样后建层（崔总 2026-11-01）：以前是「点了按钮就建一层 0,0 的空点」，
   * 面板里凭空多一行、下面还挂一条虚线幽灵行；层在落点失败时会留在那儿。
   * 现在武装态不建层，落点这一下同时拿到种子与位置，一次提交。
   */
  const placeAreaPoint = (css: { x: number; y: number }): void => {
    const state = props.store.renderState();
    const matrix = state?.overlayTransform ?? null;
    const size = state?.image ?? null;
    if (matrix === null || size === null) return;
    const point = normalizeFromCss(matrix, size.width, size.height, css);
    if (point === null) return;
    // 点在图像外面（洞口的留白上）：不取样、不建层 —— 武装态保留，让他再点一下
    if (point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return;
    const repositoryId = store.repositoryId();
    const assetId = currentAssetId();
    if (repositoryId === null || assetId === null || assetId === undefined) return;
    if (!props.store.pointArmed()) return;
    // 取样只支持 RAW 基准；按钮禁用之外再挡一次命令面板 / 切换基准的竞态
    if (props.store.editBase() !== "raw") return;
    /*
     * 取样位置在**行序**里的下标：新层会追加到末尾，所以它还没进列表 ——
     * 它前面的层数就是它的下标（`compose_linear_upto` 只算它之前那些层）。
     */
    const layer = props.store.layerRows().length;
    const stack = currentDevelopStack();
    const base = props.store.editBase();
    void sampleAreaSeed(repositoryId, Number(assetId), point.x, point.y, stack, layer)
      .then((seed) => {
        if (seed === null) return;
        // 取样回来之前换了照片 / 换了编辑基准 / 取消了武装 ⇒ 结果已经不是这一次的
        if (!props.store.pointArmed()) return;
        if (currentAssetId() !== assetId || props.store.editBase() !== base) return;
        props.store.placePointArea({ x: seed.x, y: seed.y, seed: seed.seed });
        confirmEdit();
      })
      .catch((error: unknown) => {
        // 取样失败走**统一消息通道**（不再在面板里塞一行红字），并保持武装态：
        // 用户还能再点一次（`SOOC` 下按钮本来就禁用，这里只剩真正的偶发失败）
        console.error("[editor] 控制点取样失败", error); // i18n-exempt: 控制台诊断
        props.toast.show({ tone: "danger", message: t("editor.area.seedFailed") });
      });
  };

  /**
   * **采样位移动后的重新取样**（`Ctrl` 拖圆片松手，崔总 2026-11-01）。
   *
   * 以前拖圆片只改 `x/y`，种子永远停在第一次落点的那组数 —— 把点拖到别处画面不变，
   * 「移动采样点」等于白拖。现在松手后按**新位置**、按该层在行序里的下标重新取一次种子。
   *
   * 取样只算它**前面**的层（`compose_linear_upto`），所以栈里这一层自己的旧种子不影响结果；
   * 位置与种子在同一次 `confirmEdit` 里落库（一步撤销）。
   */
  const resampleAreaPoint = (id: number): void => {
    const repositoryId = store.repositoryId();
    const assetId = currentAssetId();
    if (repositoryId === null || assetId === null || assetId === undefined) return;
    // 与落点同口径：取样只支持 RAW 基准（SOOC 下控制点本来就不参与计算）
    if (props.store.editBase() !== "raw") return;
    const rows = props.store.layerRows();
    const layer = rows.findIndex((row) => row.kind === "area" && row.area.id === id);
    const row = rows[layer];
    if (row === undefined || row.kind !== "area" || row.area.type !== "point") return;
    const stack = currentDevelopStack();
    void sampleAreaSeed(repositoryId, Number(assetId), row.area.x, row.area.y, stack, layer)
      .then((seed) => {
        if (seed === null) return;
        // 取样回来之前换了照片：结果不是这一张的
        if (currentAssetId() !== assetId) return;
        props.store.adoptAreaSeed(id, seed.seed);
        confirmEdit();
      })
      .catch((error: unknown) => {
        console.error("[editor] 控制点重新取样失败", error); // i18n-exempt: 控制台诊断
        props.toast.show({ tone: "danger", message: t("editor.area.seedFailed") });
        // 位置已经改了：取样失败也得把它存下去（不能让画面与库对不上）
        confirmEdit();
      });
  };

  /**
   * 浏览 store 的错误也走消息通道（它以前显示在右栏底部那行红字里）。
   */
  createEffect(() => {
    const error = store.error();
    if (error !== null && error !== undefined && error !== "") reportError(error);
  });

  /**
   * 武装态在 flowbar 提示区说一句「在图片中选取采样点」（离开编辑器 / 取消即撤）。
   */
  createEffect(() => {
    const armed = props.store.pointArmed();
    if (armed) showFlowHint("editor.area.arm", t("editor.area.pickPoint"));
    else clearFlowHint("editor.area.arm");
  });
  onCleanup(() => {
    clearFlowHint("editor.area.arm");
    // 离开编辑器时把「武装态」收掉：下次进来不该还亮着一个等着点的按钮
    props.store.disarmPointArea();
  });

  const confirmTool = (): void => {
    rotationSender.flush();
    const cropSetting = props.store.tool() === "crop"
      ? { id: props.store.cropRatioId(), width: props.store.cropWidth(), height: props.store.cropHeight() }
      : null;
    void confirmEditorTool().then((geometry) => {
      if (geometry === null) return;
      const confirmed = {
        ...geometry,
        cropRatio: cropSetting ?? props.store.geometry()?.cropRatio ?? geometry.cropRatio ?? null,
      };
      batch(() => {
        props.store.closeTool();
        props.store.setGeometry(confirmed);
      });
      confirmEdit();
    }).catch((error: unknown) => reportError(String(error)));
  };

  const canReset = (): boolean => enabled() && !props.store.autoAdjusting() && props.store.resetStage() !== "none";
  const resetContext = (): string => `${store.repositoryId()}:${currentAssetId()}:${props.store.editBase()}`;
  const resetDevelop = (stage: "edits" | "automatic"): void => {
    if (!canReset() || props.store.resetStage() !== stage) return;
    props.store.resetDevelop(stage);
    confirmEdit();
  };
  const requestReset = (): void => {
    if (!canReset()) return;
    if (props.store.resetStage() === "automatic") { resetDevelop("automatic"); return; }
    resetTarget = resetContext();
    setResetOpen(true);
  };
  createEffect(() => {
    const context = resetContext();
    if (resetOpen() && resetTarget !== context) setResetOpen(false);
  });

  /**
   * 按**行序**重新取样一组控制点（遗留种子迁移与「修复旧取样」共用的唯一实现）。
   *
   * 每个点都取**当时的栈**：上一点刚换的种子会进入下一点的「该层输入」；
   * 在外面只建一次栈会让后面的点继续用旧种子（2026-11-01 评审修过一次）。
   */
  const resamplePoints = (
    repositoryId: string,
    assetId: number,
    shouldResample: (area: Extract<Area, { type: "point" }>) => boolean,
  ): void => {
    const targets = props.store
      .layerRows()
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => {
        if (row.kind !== "area" || row.area.type !== "point") return false;
        return shouldResample(row.area);
      });
    if (targets.length === 0) return;
    let chain: Promise<void> = Promise.resolve();
    for (const { row, index } of targets) {
      if (row.kind !== "area" || row.area.type !== "point") continue;
      const area = row.area;
      chain = chain.then(async () => {
        const stack = currentDevelopStack();
        const sampled = await sampleAreaSeed(
          repositoryId, assetId, area.x, area.y, stack, index,
        );
        if (sampled === null) return;
        if (currentAssetId() !== String(assetId)) return;
        props.store.adoptAreaSeed(area.id, sampled.seed);
      }).catch((error: unknown) => {
        console.error("[editor] 控制点重新取样失败", error); // i18n-exempt: 控制台诊断
      });
    }
    void chain.then(() => {
      if (currentAssetId() !== String(assetId)) return;
      confirmEdit();
    });
  };

  /**
   * **旧种子的重取样**（种子定义从「线性域」换到「感知域」，2026-11-01）。
   *
   * 种子是**冻结**的，但它的**定义**换过一次：`[luma, c1, c2]`（线性）→
   * `[Y′, Cb, Cr]`（感知域）。这两种向量之间**没有可逆换算**（编码是非线性的，
   * 而旧数据里没有存原始 RGB），所以只能在**同一个采样位**上重新取一次。
   *
   * 位置 / 容差 / 参数 / 层序都不动，只换 `seed` 与 `seedVersion`；
   * 每个点一次采样命令（Rust 侧解码 1024 线性图），取完统一 `confirmEdit` 落库。
   */
  const migrateLegacySeeds = (repositoryId: string, assetId: number): void => {
    // 旧种子只在 RAW 基准下有正确的线性输入；SOOC 下点虽被旁路，
    // 但按 SOOC 栈取样出来的种子切回 RAW 后会被重新解释 —— 等回到 RAW 再取。
    if (props.store.editBase() !== "raw") return;
    resamplePoints(
      repositoryId,
      assetId,
      (area) => (area.seedVersion ?? 0) !== SEED_VERSION,
    );
  };

  /**
   * **重新取样当前照片的全部控制点**（2026-11-02）。
   *
   * 修复 2026-11-02 之前「落点取样没有按文件头方向摆正」留下的旧种子：
   * 点天空采到墙、点墙采到天空。按行序逐点取，前面的点换新种子后会进入后面的层输入。
   */
  const resampleAllAreas = (): void => {
    const repositoryId = store.repositoryId();
    const assetId = currentAssetId();
    if (repositoryId === null || assetId === null || assetId === undefined) return;
    // 控制点只在 RAW 基准下参与计算；SOOC 下没有可取的线性输入
    if (props.store.editBase() !== "raw") return;
    resamplePoints(repositoryId, Number(assetId), () => true);
  };

  /**
   * **撤销 / 重做之后重读编辑栈**。
   *
   * 显影参数与曲线都进的是**同一个撤销栈**（`browse` 的标记操作与编辑共用一套历史），
   * 所以 Ctrl+Z 很可能改的就是编辑栈 —— 必须重新读回来，否则画面与库里会对不上。
   */
  createEffect(() => {
    const tick = store.undoTick();
    if (tick === 0) return; // 初次挂载不必重读（下面的换照片分支会读）
    const assetId = currentAssetId();
    const repositoryId = store.repositoryId();
    const path = currentPath();
    if (assetId === null || assetId === undefined || repositoryId === null) return;
    void getDevelopStack(repositoryId, Number(assetId))
      .then(async (stack) => {
        if (stack === null || currentAssetId() !== assetId) return;
        props.store.loadDevelop(stack.values, stack.curves, developSettingsOf(stack));
        setIssueLibraryTick((value) => value + 1);
        migrateLegacySeeds(repositoryId, Number(assetId));
        if (path !== null) {
          setIssueThumbRevision((value) => value + 1);
          const revision = String(props.store.developRev());
          void previews.push(path, undefined, revision);
        }
      })
      .catch((error: unknown) => {
        console.error("[editor] 撤销后重读编辑栈失败", error); // i18n-exempt: 控制台诊断
        reportError(String(error));
      });
  });

  /**
   * **换照片：先把库里那份编辑栈读回来**（`latest` 存储位）。
   *
   * 两条防线：
   *
   * 1. 读回来之前**记下 rev**，回来时 rev 变了（用户已经动过）就**不覆盖**用户的改动；
   * 2. 离开这张照片时（effect 的 cleanup）如果还有没落库的改动，**先存到上一张上** ——
   *    松手落库是主路径，这一条是兜底（拖动中途换照片、或松手事件被别的东西吃掉）。
   */
  /**
   * **preview 的刷新**（`.agents/memory/FUNCTION-IMAGING.md` §4）：编辑器**进 / 出**两个节点各一次。
   *
   * 这是**后台那一路** —— 不等它（高质量降噪下一张 1920 要十几秒），失败也只记日志：
   * 预览没备好最多让下次看图慢一点，不该影响编辑。
   */
  const refreshPreview = (path: string | null, identity?: string): void => {
    if (leavingEditor || path === null || path === "") return;
    void previews.push(path, undefined, identity);
  };

  const lensQuery = createLensQuery(getLensMatch);
  const [baseCurveLibrary, setBaseCurveLibrary] = createSignal<BaseCurveLibrary | null>(null);
  let autoAdjustRevision = 0;
  onCleanup(() => { autoAdjustRevision++; lensQuery.dispose(); });

  createEffect(() => {
    const assetId = currentAssetId();
    const repositoryId = store.repositoryId();
    const path = currentPath();
    let active = true;
    const previous =
      assetId === null || assetId === undefined || repositoryId === null
        ? null
        : { repositoryId, assetId: Number(assetId), path };
    onCleanup(() => {
      active = false;
      if (leavingEditor) return;
      // 换照片 / 卸载：① 还没落库的改动存到**上一张**上；② 把 preview 更新到最后状态
      if (previous === null) return;
      // 离开时的 rev 就是上一张照片的内容身份；同 rev 的退出补刷与 confirm 合并。
      const revision = String(untrack(() => props.store.developRev()));
      if (untrack(() => props.store.developDirty())) {
        const stack = untrack(currentDevelopStack);
        void persist(async () => {
          await commitDevelopStack(previous.repositoryId, previous.assetId, stack);
          // 落库之后才排队：preview 读的是库里的当前栈（队列内部也是这个顺序）
          if (previous.path !== null) void previews.push(previous.path, undefined, revision);
        })
          .catch((error: unknown) => {
            console.error("[editor] 切换照片前落库失败", error); // i18n-exempt: 控制台诊断
          });
      } else {
        // 没改动也刷一次：上一次落库已经把缓存作废了（「退出编辑」那个节点）
        refreshPreview(previous.path, revision);
      }
    });

    setDevelopReadyAssetId(null);
    autoAdjustRevision++;
    lensQuery.select(previous?.repositoryId ?? null, previous?.assetId ?? null);
    setBaseCurveLibrary(null);
    props.store.setAutoAdjusting(false);
    if (previous === null) return;
    const id = previous.assetId;
    void getBaseCurveProfiles(previous.repositoryId, id).then((library) => {
      if (active) setBaseCurveLibrary(library);
    }).catch((error: unknown) => {
      if (active) reportError(String(error));
    });
    // 旧图的参数不能在新图载入期间继续被送进显影线程。
    untrack(() => {
      props.store.loadDevelop({}, {}, {});
      props.store.setAsShotTemperature(null);
      reportError(null);
    });
    // 过渡帧会直接读现有 latest / SOOC / RAW 内嵌预览。此时不再并发生成
    // latest：它会争用 RAW worker 和显影内存；最后状态在离开照片时再刷新。
    // 只取一次快照，不能让 developRev 成为这个换图 effect 的依赖：
    // 否则每次拖拉杆都会重新读栈、刷新 preview、甚至把正在编辑的图换掉。
    const revAtRequest = untrack(() => props.store.developRev());
    void getDevelopStack(previous.repositoryId, id)
      .then((stack) => {
        if (!active) return;
        // 读的过程中用户已经动过：**不要**用库里那份盖掉他的改动
        if (stack !== null && props.store.developRev() === revAtRequest) {
          props.store.loadDevelop(stack.values, stack.curves, developSettingsOf(stack));
          migrateLegacySeeds(previous.repositoryId, Number(previous.assetId));
        }
        setDevelopReadyAssetId(previous.assetId.toString());
      })
      .catch((error: unknown) => {
        if (!active) return;
        console.error("[editor] 读编辑栈失败", error); // i18n-exempt: 控制台诊断
        reportError(String(error));
        setDevelopReadyAssetId(previous.assetId.toString());
      });

  });

  /**
   * 「拟合」能不能点（崔总 2026-11-05 明确）：**这张照片同时有 RAW 与 JPG，且基底是 RAW**。
   *
   * `editBaseAvailable()` 两侧都是**文件是否真的在**（`develop_edit_target` 的
   * `has_raw` / `has_bitmap`，`bitmap` 是真实的位图文件，不是 RAW 里的内嵌预览）——
   * 只有 RAW、只有 JPG、文件缺失时这里都是 false，按钮跟着禁用。
   * 另外还要求机型档案给了相机信息：没有相机就无法建立「RAW → 相机直出」的对照。
   */
  const canAutoAdjust = (): boolean => enabled() && props.store.editBase() === "raw"
    && props.store.editBaseAvailable().raw && props.store.editBaseAvailable().bitmap
    && baseCurveLibrary()?.cameraMake != null && baseCurveLibrary()?.cameraModel != null
    && !props.store.autoAdjusting();

  const selectBaseCurve = (id: string | null): void => {
    if (!enabled() || props.store.editBase() !== "raw" || baseCurveLibrary()?.cameraMake == null) return;
    const profile = baseCurveLibrary()?.profiles.find((entry) => entry.id === id);
    if (id !== "none" && profile === undefined) return;
    props.store.setBaseCurve(id, profile?.points ?? null);
    confirmEdit();
  };

  const renameBaseCurve = async (id: string, name: string): Promise<void> => {
    const assetId = currentAssetId();
    const repositoryId = store.repositoryId();
    if (!enabled() || assetId == null || repositoryId === null) throw new Error(t("editor.baseCurve.failed"));
    const profile = await renameBaseCurveProfile(repositoryId, Number(assetId), id, name);
    if (profile === null) throw new Error(t("editor.baseCurve.renameFailed"));
    if (currentAssetId() !== assetId || store.repositoryId() !== repositoryId) return;
    setBaseCurveLibrary((library) => library === null ? null : {
      ...library, profiles: library.profiles.map((entry) => entry.id === id ? profile : entry),
    });
  };

  const autoAdjust = async (): Promise<void> => {
    if (!canAutoAdjust()) return;
    const request = ++autoAdjustRevision;
    const photo = currentAssetId();
    const repository = store.repositoryId();
    const base = props.store.editBase();
    const rev = props.store.developRev();
    props.store.setAutoAdjusting(true);
    try {
      const result = await fitBaseCurveAndAutoAdjust(repository!, Number(photo));
      if (request !== autoAdjustRevision || photo !== currentAssetId() ||
          repository !== store.repositoryId() || base !== props.store.editBase() ||
          rev !== props.store.developRev()) return;
      if (result === null) throw new Error(t("editor.baseCurve.failed"));
      const lens = await lensQuery.refresh();
      if (request !== autoAdjustRevision || photo !== currentAssetId() ||
          repository !== store.repositoryId() || base !== props.store.editBase() ||
          rev !== props.store.developRev()) return;
      batch(() => {
        props.store.setBaseCurve(result.profile.id, result.profile.points);
        props.store.applyAutoAdjust({
          values: { exposure: result.exposure, contrast: result.contrast, saturation: result.saturation },
          lensProfile: lens?.detected?.key ?? null,
          lensEnabled: lens?.detected ? true : null,
          nrMethod: null,
        });
      });
      setBaseCurveLibrary((current) => current === null ? current : {
        ...current,
        profiles: [...current.profiles.filter((profile) => profile.id !== result.profile.id), result.profile],
      });
      reportError(null);
      confirmEdit();
    } catch (error) {
      if (request === autoAdjustRevision) reportError(String(error));
    } finally {
      if (request === autoAdjustRevision) props.store.setAutoAdjusting(false);
    }
  };

  /** 胶片带里的上一张 / 下一张（看图命令 `viewer.prev` / `viewer.next` 走这里）。 */
  const stepAnchor = (delta: -1 | 1): void => {
    const list = photos();
    const at = list.findIndex((photo) => photo.id === store.selection().anchor);
    if (at < 0) return;
    const next = list[at + delta];
    if (next === undefined) return;
    store.select(Number(next.id), "replace");
  };

  /*
   * 把「缩放 / 适配」注册给看图命令槽（`components/ui/viewer/actions.ts`）：
   * 命令只有一份（`viewer.zoomIn` / `fit` / `actual`，键 `=` `-` `0` `1`），
   * 谁挂载谁提供实现 —— 编辑器不另立一套命令 id。
   *
   * `close`（`Esc`）**故意是空动作**：在编辑器里 `Esc` 的语义是「退出当前工具」
   * （W1 已定），不是「退出编辑器」—— 顺手退出编辑会让人莫名其妙掉回浏览。
   */
  const viewerActionsImpl: ViewerActions = {
    zoomIn: () => sendIntent({ kind: "zoomBy", factor: EDITOR_ZOOM_STEP }),
    zoomOut: () => sendIntent({ kind: "zoomBy", factor: 1 / EDITOR_ZOOM_STEP }),
    toggleFit: () => sendIntent({ kind: "toggleFit" }),
    actual: () => sendIntent({ kind: "fit", mode: "oneToOne" }),
    next: () => stepAnchor(1),
    prev: () => stepAnchor(-1),
    close: () => {},
  };

  /** 工作区动作槽（`App.tsx` 的 `viewing()` / `filmVisible()` 读数靠它）。 */
  /**
   * `Space`：在「默认层」与「当前层」之间来回切（崔总 2026-11-05）。
   *
   * 记一个「刚才那一层」：从默认层按空格要回到**刚才在改的那一层**，
   * 而不是列表末尾那一层 —— 实际用法就是在「默认层 ↔ 控制点 A」之间反复横跳。
   * 只有默认层时什么都不做（不自动建层、不提示）。
   */
  const [lastAreaId, setLastAreaId] = createSignal<number | null>(null);
  createEffect(() => {
    const id = props.store.activeAreaId();
    if (id !== null) setLastAreaId(id);
  });
  const areaIds = (): number[] =>
    props.store.layerRows().flatMap((row) => (row.kind === "area" ? [row.area.id] : []));
  const canToggleAreaFocus = (): boolean => enabled() && areaIds().length > 0;
  const toggleAreaFocus = (): void => {
    if (!enabled()) return;
    // 判定只有一份（`lib/editor-area-focus.ts`，有单测）
    const next = nextAreaFocus(props.store.activeAreaId(), areaIds(), lastAreaId());
    if (next === undefined) return;
    props.store.selectArea(next);
  };

  const editorActionsImpl: EditorActions = {
    viewing: () => current() !== null && props.store.holeActive(),
    filmVisible: () => props.store.showsFilm(),
    comparing: () => props.store.tool() === "compare",
    cycleChrome: () => props.store.cycleTab(),
    resetChrome: () => props.store.resetChrome(),
    hasPhoto: () => current() !== null,
    resetDevelop: requestReset,
    canReset,
    resampleAreas: resampleAllAreas,
    canToggleAreaFocus,
    toggleAreaFocus,
    confirmEdit,
    restoreColor: ()=> { void applyColor(null).catch(error=>reportError(String(error))); },
    reviewColorBatch:()=> {void reviewColorBatch(null).catch(error=>reportError(String(error)));},
    setBase: (base) => {
      const assetId = currentAssetId(); const repositoryId = store.repositoryId();
      if (!enabled() || assetId == null || repositoryId === null || props.store.editBase() === base) return;
      const previousBase=props.store.editBase();
      void (async () => {
        let color=props.store.colorState();
        if (color !== null) {
          const target=await getDevelopEditTarget(repositoryId,Number(assetId),base);
          if (!target || target.path === null || target.actualBase !== base) return;
          color=await preparePhotoColor(target.path,null);
        }
        if (!enabled() || currentAssetId() !== assetId || props.store.editBase() !== previousBase) return;
        batch(()=> { props.store.setEditBase(base); if(color !== null)props.store.setColorState(color); });
        // 回 RAW 时把之前 SOOC 下跳过的旧种子补上（`migrateLegacySeeds` 的闸门）。
        if (base === "raw") {
          migrateLegacySeeds(repositoryId, Number(assetId));
        }
        confirmEdit();
      })().catch(error=>reportError(String(error)));
    },
    autoAdjust: () => void autoAdjust(),
    canAutoAdjust,
    canFinalize: () => enabled() && !finalizeBusy() && (issueLibrary()?.canFinalize ?? false),
    /*
     * 命令 / 左栏按钮**同一个入口**：先把建议名填进弹窗再开。
     * ❗别把它和下面的 `finalize()`（真正保存）接反 —— 左栏按钮曾经直接指向保存函数，
     * 而那时 `finalizeName()` 还是空的，于是 `finalize()` 第一句就 return，
     * 表现就是「定稿按钮按了没反应」（2026-10-27 修）。
     */
    finalize: () => openFinalizeDialog(),
    fullscreenTarget,
  };

  onMount(() => {
    registerViewerActions(viewerActionsImpl);
    registerEditorActions(editorActionsImpl);
    onCleanup(() => {
      registerViewerActions(null);
      registerEditorActions(null);
    });
  });

  /** 四态空态（`features/editor/source.ts` 的纯函数，顺序即优先级）。 */
  const empty = createMemo(() =>
    editorEmptyKind({
      loadingRepositories: false,
      repositoryId: store.repositoryId(),
      scopePath: store.scopePath(),
      photoCount: store.total(),
      hasSelection: current() !== null,
      loadingPhotos: store.loading(),
    }),
  );

  /** 右栏控件的可用性：有照片才动得了（空态一律禁用）。 */
  /**
   * 这张照片加了**二级锁**（不可编辑）吗。
   *
   * 锁的语义就是「不可编辑」（`AGENTS.md` §11.5 的标记体系），所以参数面板整列禁用 ——
   * 让拉杆能拖、拖完又被后端跳过，比禁用更糟。
   */
  const locked = (): boolean => {
    const id = currentAssetId();
    if (id === null || id === undefined) return false;
    return (store.itemById(Number(id))?.lockLevel ?? 0) >= 2;
  };

  const enabled = (): boolean =>
    current() !== null && developReadyAssetId() === currentAssetId() && !locked();


  let issueLibraryOwner = "";
  createEffect(on(
    () => [
      currentAssetId(),
      store.repositoryId(),
      developReadyAssetId(),
      props.store.confirmTick(),
      issueLibraryTick(),
      finalizeBusy(),
      locale(),
    ] as const,
    () => {
    const assetId = currentAssetId();
    const repositoryId = store.repositoryId();
    const ready = developReadyAssetId();
    const owner = JSON.stringify([repositoryId, assetId]);
    if (owner !== issueLibraryOwner) {
      issueLibraryOwner = owner;
      setIssueLibrary(null);
    }
    // 定稿期间旧的延时查询可能比 createIssue 更晚返回，覆盖刚生成的列表。
    // busy 结束后本 effect 会重新取当前照片的真实列表。
    if (finalizeBusy()) return;
    if (assetId === null || assetId === undefined || repositoryId === null || ready !== assetId) {
      setIssueLibrary(null);
      return;
    }
    const stack = currentDevelopStack();
    let active = true;
    const timer = window.setTimeout(() => {
      void getIssueLibrary(repositoryId, Number(assetId), locale() === "en-US", stack)
        .then((library) => {
          if (!active) return;
          setIssueLibrary(library);
          /*
           * **定稿图自愈**（W5 §7.3）：进 editor 时扫描该照片所有定稿的三档图，
           * 缺什么补什么（静默、幂等、低优先）。补过的条目刷新对应缩略图 ——
           * `IssueThumb` 旧图留守，所以刷新不闪。失败只记控制台，下一次进入再试。
           */
          if (library === null) return;
          void ensureIssueSnapshots(repositoryId, Number(assetId))
            .then((filled) => {
              if (!active || filled.length === 0) return;
              for (const entry of filled) {
                if (!entry.sizes.some((size) => size === "grid")) continue;
                const key = issueThumbKey(`issue:${entry.issueId}`);
                if (key !== "") issueThumbs.refresh(key);
              }
            })
            .catch((error: unknown) => console.error("[editor] 定稿图自愈失败", error)); // i18n-exempt: 后台缓存诊断
        })
        .catch((error: unknown) => { if (active) reportError(String(error)); });
    }, 60);
    onCleanup(() => { active = false; window.clearTimeout(timer); });
    },
  ));
  /*
   * 把一份 **查看用** 的编辑栈载进界面（切 SOOC / RAW / 历史定稿 / 回 latest 共用）。
   *
   * 两条铁律（崔总 2026-10-27 的问题就是这个）：
   *
   * 1. **不写库**：`develop_stacks`（latest）只在用户**编辑操作**（`confirmEdit`）时写。
   *    切定稿只是「看」——旧实现先 `applyDevelop` 再 `confirmEdit`，正好把目标栈
   *    存成了 latest，于是「编辑 → 点 SOOC → 点最近编辑」就再也回不来了。
   * 2. **载入后立刻标记已落库**：否则这次载入会被当成「未保存的编辑」，
   *    下一次任何 confirm 都会把它写进 latest（同样是覆盖用户的编辑）。
   */
  const applyViewedStack = (stack: DevelopStack): void => {
    props.store.applyDevelop(stack.values, stack.curves, developSettingsOf(stack));
    props.store.markCommitted(props.store.developRev());
    setIssueLibraryTick((value) => value + 1);
    issueSwitchPending = true;
    window.clearTimeout(issueSwitchTimer);
    issueSwitchTimer = window.setTimeout(() => {
      if (issueSwitchPending) setIssueSwitching(true);
    }, 300);
  };

  /** 切走前把**没落库**的编辑存成 latest —— 「没退出 editor 就不丢」只靠这一句保证。 */
  const persistPendingEdits = (): void => {
    if (props.store.developDirty()) confirmEdit();
  };

  const selectIssue = (stack: DevelopStack, selection: IssueSelection): void => {
    if (!enabled()) return;
    persistPendingEdits();
    applyViewedStack(stack);
    // 面板高亮立刻切过去（用户点的就是这一项）；渲染提示晚 300ms 才亮（快的时候不闪）
    setIssueSelectionOverride(selection);
  };

  /**
   * 切回「最近编辑」（latest）。
   *
   * latest 的唯一真相是库里的 `develop_stacks`（与换照片读的是同一份）。
   * 切到 SOOC / 定稿时**不写**它，所以这里读回来的就是用户最后那次编辑。
   */
  const selectLatest = async (): Promise<void> => {
    const repositoryId = store.repositoryId();
    const assetId = currentAssetId();
    if (!enabled() || repositoryId === null || assetId === null || assetId === undefined) return;
    const stillCurrent = (): boolean =>
      store.repositoryId() === repositoryId && currentAssetId() === assetId;
    const revAtClick = props.store.developRev();
    persistPendingEdits();
    /*
     * 先等挂起的落库跑完再读：否则可能读到**写入前**的那一份（用户刚 confirm 的编辑
     * 还在 `persistTail` 里），界面就会跳回旧版本 —— 看着像「又丢了」。
     */
    await persistTail;
    /*
     * 等待期间用户又切了别处（或又改了参数）：这次点击作废 ——
     * 否则晚到的 latest 会盖掉刚选中的目标。
     */
    if (!stillCurrent() || props.store.developRev() !== revAtClick) return;
    try {
      const stack = await getDevelopStack(repositoryId, Number(assetId));
      // 读盘期间又切了别处 / 又改了参数：不拿这份结果盖掉新的选择
      if (!stillCurrent() || props.store.developRev() !== revAtClick || stack === null) return;
      applyViewedStack(stack);
      const revAfterApply = props.store.developRev();
      /*
       * 高亮**由后端判**（这份栈算 latest，还是其实落回了 SOOC/RAW）——
       * 前端不重算 profile 指纹（那是 `store/issues.rs` 的唯一职责）。
       */
      const library = await getIssueLibrary(
        repositoryId, Number(assetId), locale() === "en-US", currentDevelopStack(),
      );
      // 回填也要再一次守卫：两个 await 之间用户可能已经点去别处
      if (!stillCurrent() || props.store.developRev() !== revAfterApply || library === null) return;
      setIssueLibrary(library);
      setIssueSelectionOverride(library.selection);
    } catch (error) {
      reportError(String(error));
    }
  };

  /** 打「定稿为新 Issue」弹窗（建议名由后端给）；真正的保存在 `finalize()`。 */
  const openFinalizeDialog = (): void => {
    if (!enabled() || !issueLibrary()?.canFinalize || finalizeBusy()) return;
    setFinalizeName(issueLibrary()?.suggestedName ?? "");
    setFinalizeOpen(true);
  };

  const finalize = async (): Promise<void> => {
    if (!enabled() || !issueLibrary()?.canFinalize || finalizeBusy()) return;
    const repositoryId = store.repositoryId();
    const assetId = currentAssetId();
    if (repositoryId === null || assetId === null || assetId === undefined) return;
    const name = finalizeName().trim();
    if (name === "") return;
    const finalizeStack = currentDevelopStack();
    /*
     * **先关窗再干活**（崔总 2026-09-28 的口径：UI 先行，重活在后台）。
     *
     * `issue_create` 里同步跑整套定稿渲染（管线 + AVIF 编码），旧实现把弹窗押在它上面：
     * 后端慢/卡时按钮一直「按下」、弹窗关不掉；手动关掉后回填也不会来 —— 真机踩过
     * 「保存其实成功了，列表却要等进出对比模式才出现」。现在：点了就关窗，`busy`
     * 只用来拦重复保存；完成后回填列表（换过照片就不回填，免得把别的照片的列表盖上来）；
     * **成败都再拉一次列表**，让列表反映真相，而不是停留在旧态。
     */
    setFinalizeOpen(false);
    setFinalizeBusy(true);
    setIssueFocusTick((value) => value + 1);
    /*
     * 占位（2026-09-29 崔总：「先生出条目，生成过程中预览图转圈，生成完显示出图」）——
     * 但**超过 300ms 才现身**（同切定稿提示的口径）：现在 `issue_create` 很快返回
     * （重活已移到后台），立刻插占位只是一闪（崔总 2026-10-10 报的闪之一）。
     * 真慢（库忙 / IPC 卡）时它照旧出现，列表不会没动静。
     */
    const placeholderTimer = window.setTimeout(() => {
      setPendingIssue({ name, sourceBase: finalizeStack.sourceBase ?? "raw" });
    }, 300);
    const stillCurrent = () =>
      store.repositoryId() === repositoryId && currentAssetId() === assetId;
    try {
      confirmEdit();
      await persistTail;
      const library = await createIssue(repositoryId, Number(assetId), name, locale() === "en-US");
      if (library !== null && stillCurrent()) {
        setIssueLibrary(library);
        setIssueFocusTick((value) => value + 1);
        if (library.snapshotError !== null) reportError(library.snapshotError);
      }
    } catch (error) {
      if (stillCurrent()) reportError(String(error));
    } finally {
      window.clearTimeout(placeholderTimer);
      setFinalizeBusy(false);
      // 占位退出：成功时真实条目已进列表；失败时也不能一直转圈
      if (stillCurrent()) setPendingIssue(null);
      // finalizeBusy 变化会驱动上方的 effect 重取列表；异常后也覆盖「写入成功但响应失败」。
    }
  };
  const requestDeleteIssue = (target: Issue, event: ShiftLikeEvent): void => {
    const repositoryId = store.repositoryId();
    const assetId = currentAssetId();
    if (repositoryId === null || assetId == null) return;
    issueDestroy.request(t("editor.issue.deleteConfirm").replace("{name}", target.name), async () => {
      const current = () => store.repositoryId() === repositoryId && currentAssetId() === assetId;
      if (current() && compareReference() === `issue:${target.id}`) setCompareReference("sooc");
      try {
        const library = await deleteIssue(repositoryId, Number(assetId), target.id, locale() === "en-US");
        if (current() && library !== null) setIssueLibrary(library);
      } catch (error) { if (current()) reportError(String(error)); }
    }, event, t("editor.issue.deleteTitle"));
  };
  const requestRenameIssue = (target: Issue): void => {
    renameRevision += 1;
    setRenameTarget(target);
    setRenameName(target.name);
    setRenameError(null);
    setRenameBusy(false);
  };
  const closeRenameIssue = (): void => {
    renameRevision += 1;
    setRenameTarget(null);
    setRenameName("");
    setRenameBusy(false);
    setRenameError(null);
  };
  /*
   * 改名：只动名字（Rust 侧也只改 `name` 一列），配置 / 基准 / 创建时间都不变。
   * 与删除同一条口径：**换过照片就不回填**，免得把别的照片的列表盖上来。
   */
  const submitRenameIssue = async (): Promise<void> => {
    const target = renameTarget();
    const repositoryId = store.repositoryId();
    const assetId = currentAssetId();
    const name = renameName().trim();
    if (target === null || renameBusy() || name === "" || repositoryId === null || assetId === null || assetId === undefined) return;
    // 名字没变：不当成一次改名（也免得白跑一趟后端）
    if (name === target.name) { closeRenameIssue(); return; }
    const revision = ++renameRevision;
    const stillCurrent = () => store.repositoryId() === repositoryId && currentAssetId() === assetId;
    setRenameBusy(true);
    setRenameError(null);
    try {
      const library = await renameIssue(repositoryId, Number(assetId), target.id, name, locale() === "en-US");
      if (revision === renameRevision) {
        if (library !== null && stillCurrent()) setIssueLibrary(library);
        closeRenameIssue();
      }
    } catch (error) {
      // 撞名 / 非法名由后端报人话，直接贴在输入框下面（不关窗、不改列表）
      if (revision === renameRevision) setRenameError(String(error));
    } finally {
      if (revision === renameRevision) setRenameBusy(false);
    }
  };
  createEffect(() => { store.repositoryId(); currentAssetId(); issueDestroy.cancel(); setPendingIssue(null); closeRenameIssue(); });
  onCleanup(issueDestroy.cancel);

  createEffect(() => {
    const item = store.anchorItem();
    props.selectedMetadata.select(currentPath(), item === null ? null : assetItemExif(item));
  });
  createEffect(() => {
    const path = currentPath();
    const lens = lensQuery.state().data?.lensName;
    if (path !== null && path === props.selectedMetadata.path() && lens?.trim()) {
      props.selectedMetadata.enrich({ lens });
    }
  });

  /**
   * 「信息」页签的字段（人类 2026-09-24 的口径）：
   * 展示拍摄时文件中的原始信息；色温只用拍摄基线，不混入当前调整值。
   * 格式化只走 `exif-strip` / `lib/datetime` 的现成实现。
   */
  const info = createMemo<EditorPhotoInfo | null>(() => {
    const item: AssetItem | null = store.anchorItem();
    if (item === null) return null;
    const exif = props.selectedMetadata.file();
    const baseline = props.store.asShotTemperature();
    const taken = exif?.takenAtMs ?? null;
    const offset = exif?.takenAtOffsetMin;
    return {
      fileName: item.fileName,
      relativePath: item.relPath,
      tags: exif?.tags ?? [],
      temperatureBaseline: baseline === null ? null : `${Math.round(baseline)} K`,
      exposureBias: formatExposureBias(exif?.exposureBiasEv ?? null) ?? null,
      iso: formatIso(exif?.iso ?? undefined) ?? null,
      shutter: formatShutter(exif?.exposureMs == null ? undefined : exif.exposureMs / 1000) ?? null,
      aperture: formatAperture(exif?.fNumber ?? undefined) ?? null,
      focal: formatFocalLength(exif?.focalMm ?? undefined) ?? null,
      cameraMake: exif?.cameraMake ?? null,
      cameraModel: exif?.cameraModel ?? null,
      lens: exif?.lens ?? lensQuery.state().data?.lensName ?? null,
      dimensions: formatDimensions(exif?.width ?? undefined, exif?.height ?? undefined) ?? null,
      orientation: exif?.orientation == null ? null : String(exif.orientation),
      takenAt: taken === null ? null : formatDateTime(taken, offset === null ? undefined : offset, locale()),
      datetimeRaw: exif?.datetimeRaw ?? null,
      software: exif?.software ?? null,
      gps: exif?.gpsLat == null || exif?.gpsLon == null ? null : `${exif.gpsLat.toFixed(5)}, ${exif.gpsLon.toFixed(5)}`,
      format: exif?.ext?.toUpperCase() ?? null,
      kind: exif?.kind ?? null,
    };
  });

  /**
   * 应用预设（左列预设面板的 `applyPreset`）。
   *
   * 每一步之间都重新核对「还是不是同一张照片」：取色状态与重读 LUT 库都是异步的，
   * 期间用户可能已经切走（审计 2026-10-04：丢失 LUT 保底曾经因此失效）。
   */
  const applyPresetFromPanel = async (snapshot: PresetSnapshot): Promise<void> => {
    const path = expectedPhotoPath();
    const assetId = currentAssetId();
    if (!enabled() || path === null || assetId == null) return;
    try {
      const choice = presetColorChoice(snapshot);
      const color = choice === undefined ? undefined : await preparePhotoColor(path, choice);
      if (!enabled() || expectedPhotoPath() !== path || currentAssetId() !== assetId) return;
      // LUT 的存在性以**此刻磁盘**为准：应用预设前重读一次 LUT 库，
      // 否则进入编辑器时的旧缓存会把已从磁盘删掉的 LUT 覆盖上去
      const lutLibrary = await getLutLibrary(pendingLegacyLutCategories());
      if (lutLibrary !== null) applyLutLibrary(lutLibrary);
      if (!enabled() || expectedPhotoPath() !== path || currentAssetId() !== assetId) return;
      batch(() => {
        const outcome = props.store.applyPresetSnapshot(snapshot);
        if (color !== undefined) props.store.setColorState(color);
        // 拍摄色温未知：白平衡项被跳过（其余项已应用）—— 提示一次
        if (outcome.wbSkipped && !wbApplySkipNoticeShown) {
          wbApplySkipNoticeShown = true;
          reportError(t("editor.preset.wbSkipped"));
        }
        // 预设的 LUT 是**追加**到链末尾的：超出 8 层时后面几层加不进来，必须让人知道
        if (outcome.lutDropped > 0) {
          reportError(t("editor.preset.lutDropped").replace("{count}", String(outcome.lutDropped)));
        }
      });
      confirmEdit();
    } catch (error) {
      reportError(String(error));
    }
  };

  /**
   * 直方图取数（注入给右栏组件 —— 组件那一层不碰 `api`，`components/ui` 不许 import `api`）。
   *
   * 这里直接用 `api/db.ts` 的取数口，与浏览右栏**同一个函数**（`HistogramPanel` 管缓存）。
   */
  const loadHistogram = (path: string, bins: number) => getHistogram(path, bins);

  /*
   * 进编辑 = 重新读一遍当前目录（`AGENTS.md` §2.13）：在别处导入/删掉的照片，
   * 切过来就该看到 —— 不是「等谁点刷新」。
   */
  onMount(() => {
    void store.refresh();
  });

  /*
   * `Esc`：退出当前工具，等价于控制块的「取消」（`.agents/prompts/editor.pd` 的三种退出方式之一）。
   *
   * 不进命令注册表：这是**工具会话内部键**（与弹窗的确认/取消同性质），
   * `design/editor.md` §5 的接入评估里已经写明这个判断。
   * 弹窗打开时让位给弹窗（否则按一下 Esc 会同时关弹窗与工具）。
   */
  onMount(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (props.store.tool() === null) return;
      if (document.querySelector('[role="dialog"]') !== null) return;
      event.preventDefault();
      props.store.closeTool();
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });

  return (
    <div
      class={["flex min-h-0 flex-1 flex-col", props.class ?? ""].filter(Boolean).join(" ")}
      data-editor-workspace
    >
      <div class="flex min-h-0 flex-1">
        {/*
          左列（2026-10-12 改版）：上面是 LUT / 定稿 面板（toolsbar left 切换），
          下面是**贴着底部**的总览 / 信息页签组；整列关掉时一起不占位置
          （`store.leftVisible()` 同时管着档位与两个开关）。
          左列**没有把手**（`.pd`：LUT 面板「不可调宽度」）。
        */}
        <aside
          class={[
            "flex min-h-0 shrink-0 flex-col bg-surface-main",
            props.store.leftVisible() ? "" : "hidden",
          ]
            .filter(Boolean)
            .join(" ")}
        >
          <EditorLeftPanel
            store={props.store}
            enabled={enabled()}
            current={current()}
            overviewImages={overviewImages}
            renderState={props.store.renderState}
            zoom={props.store.renderState()?.zoom ?? null}
            onZoomBy={(factor) => sendIntent({ kind: "zoomBy", factor })}
            onZoomTo={zoomTo}
            info={info()}
            issues={issueLibrary()}
            pendingIssue={pendingIssue()}
            /*
             * 当前栈与已有定稿指纹一致时不画「最近编辑」（崔总 2026-10-31）：
             * 那一刻 latest 与那条定稿是同一份画面，列出来只会让用户选到一个无法区分的项。
             */
            showLatest={showsLatestRow(issueLibrary())}
            issueFocusTick={issueFocusTick()}
            issueSelectionOverride={issueSelectionOverride()}
            onSelectIssue={selectIssue}
            onSelectLatest={selectLatest}
            onDeleteIssue={requestDeleteIssue}
            onRenameIssue={requestRenameIssue}
            issueThumbs={issueThumbs}
            issueThumbKey={issueThumbKey}
            canFinalize={() => enabled() && !finalizeBusy() && (issueLibrary()?.canFinalize ?? false)}
            onFinalize={openFinalizeDialog}
            onCreateCategory={createCategory}
            onImport={importDirectory}
            onToggleLut={confirmEdit}
            onChainChangeLut={() => { if (!enabled()) return; confirmEdit(); }}
            onAreaChange={() => { if (!enabled()) return; confirmEdit(); }}
            onResampleAreas={resampleAllAreas}
            onHideLut={hideLutEntry}
            onCreatePresetDirectory={createPresetDirectoryW}
            onCreatePreset={createPresetW}
            onRenamePresetDirectory={renamePresetDirectoryW}
            onDeletePreset={deletePresetW}
            onDeletePresetDirectory={deletePresetDirectoryW}
            onMovePresets={movePresetsW}
            onApplyPreset={applyPresetFromPanel}
          />
        </aside>

        {/*
          中列：视口 + 胶片带 + 照片状态栏。
          三块都在**同一列**里（`AGENTS.md` §11.1：没有跨列行，每列各自到底）。
        */}
        <main
          class={[
            "relative flex min-h-0 min-w-0 flex-1 flex-col",
            // 出图时整列透明（洞口之上一直到根节点都不能有底色，`bg-surface-bar` 会挡住 GPU）
            props.store.holeActive() ? "bg-transparent" : "bg-surface-bar",
          ].join(" ")}
          data-chrome={props.store.chromeName()}
          data-film={props.store.showsFilm() ? "on" : "off"}
        >
          <EditorViewport
            empty={empty()}
            hasPhoto={current() !== null}
            renderState={props.store.renderState}
            tool={props.store.tool}
            onOpenImport={props.onOpenImport}
            onRetry={startRenderer}
            overlay={() => (
              <AreaMarkers
                store={props.store}
                renderState={props.store.renderState}
                enabled={enabled()}
                inactive={props.store.editBase() === "sooc"}
                onCommit={confirmEdit}
                onResample={resampleAreaPoint}
              />
            )}
            placingPoint={() => props.store.pointArmed()}
            onPlacePoint={placeAreaPoint}
          />
          <Show when={props.store.proofEnabled() && current() !== null}>
            <div class="pointer-events-none absolute left-3 top-3 z-20 rounded-ui bg-surface-layer px-3 py-1 text-fs-0 font-medium text-brand" role="status" data-editor-proof-active>
              {t("editor.colorManagement.proofActive")}
            </div>
          </Show>

          {/*
            切定稿的中央提示（崔总 2026-09-28）：渲染超过短阈值才亮（不闪），
            画完（appliedParamsRev 追平 paramsRev）自动灭。样式同全屏看图的载入遮罩
            （毛玻璃小力一点，不铺满屏、不拦输入 —— 它只是说明，不是闸门）。
          */}
          <Show when={issueSwitching()}>
            <div class="pointer-events-none absolute inset-0 z-30 flex items-center justify-center backdrop-blur-[2px]"
              data-issue-switching="on" aria-live="polite">
              <div class="flex items-center gap-2 rounded-ui bg-surface-layer/70 px-4 py-2">
                <IconLoader2 size={16} class="animate-spin text-fg-2" aria-hidden="true" />
                <span class="text-fs-2 text-fg-1">{t("editor.issue.switching")}</span>
              </div>
            </div>
          </Show>

          {/* 胶片带（自带顶部三点缩放把手，全项目唯一那一份） */}
          <Show when={props.store.showsFilm()}>
            <FilmStrip
              viewer={strip}
              selectedIds={source().selection().ids}
              onSelect={(id, mode) => source().select(id, mode)}
              thumbs={thumbs}
              sizeStep={props.filmStripStep}
              onSizeStepChange={props.onFilmStripStepChange}
              class="shrink-0"
            />
          </Show>

          {/* 状态栏：与看图态**同一条**（`PhotoStatusBar`），只换内容 */}
          <PhotoStatusBar info={viewingInfoOf(current())}
            compare={props.store.tool() === "compare" ? {
              reference: compareReferenceLabel(),
              result: t("editor.compare.result"),
              choices: [
                { value: "sooc", label: t("editor.base.sooc"), selected: compareReference() === "sooc", disabled: !props.store.editBaseAvailable().bitmap },
                { value: "raw", label: t("editor.base.raw"), selected: compareReference() === "raw", disabled: props.store.editBase() !== "raw" },
                /*
                  右边正在显示的那个定稿不能跟自己比（崔总 2026-09-28）：按 **profileHash**
                  过滤而不是名字 —— 同名定稿可能是不同的图（不该误伤），同哈希才是「同一张」；
                  重新定稿出的同名同参数版本（新 id、同哈希）也会一起滤掉。
                */
                ...(issueLibrary()?.issues ?? []).filter((issue) => {
                  const library = issueLibrary();
                  const selection = library?.selection;
                  if (typeof selection !== "object" || selection === null) return true;
                  const displayed = library?.issues.find((entry) => entry.id === selection.issue);
                  return displayed === undefined || issue.profileHash !== displayed.profileHash;
                }).map((issue) => ({
                  value: `issue:${issue.id}`, label: `${issue.name} · ${issue.sourceBase.toUpperCase()}`,
                  selected: compareReference() === `issue:${issue.id}`,
                })),
              ],
              onReferenceChange: (value: string) => {
                if (!(value === "sooc" || value === "raw" || value.startsWith("issue:"))) return;
                if (value === compareReference()) {
                  // 同一项**再点一次 = 强制重发**（§5.2）——「点了没反应」的兜底：
                  // 信号值不变，单靠它不会重跑 effect，所以要抬一下修订号。
                  lastCompareReferenceKey = "";
                  setCompareReferenceRevision((current) => current + 1);
                  return;
                }
                setCompareReference(value);
              },
            } : undefined} />
        </main>

        {/* 右列：固定宽（`--panel-w-right`，所有工作流通用），三个页签组 */}
        <aside
          class={[
            "flex w-panel-w-right min-h-0 shrink-0 flex-col bg-surface-main",
            props.store.showsRight() ? "" : "hidden",
          ]
            .filter(Boolean)
            .join(" ")}
        >
          <EditorPanels
            store={props.store}
            enabled={enabled()}
            current={current()}
            lensQuery={lensQuery.state()}
            baseCurveLibrary={baseCurveLibrary()}
            onSelectBaseCurve={selectBaseCurve}
            onRenameBaseCurve={renameBaseCurve}
            onRefreshLens={() => { void lensQuery.refresh(); }}
            loadHistogram={loadHistogram}
            onConfirm={confirmEdit}
            onToolConfirm={confirmTool}
            onError={reportError}
            locked={locked()}
            onOpenColorProfiles={props.onOpenColorProfiles}
            profileEntries={profileEntries()}
            onRefreshProfiles={refreshProfiles}
            onApplyColor={applyColor}
            colorBatchCount={store.selection().ids.size}
            onReviewColorBatch={reviewColorBatch}
          />
        </aside>
      </div>
      <ColorBatchDialog review={colorBatchReview()} onClose={()=>setColorBatchReview(null)} onConfirm={commitPhotoColors} />
      <Dialog open={finalizeOpen()} onOpenChange={setFinalizeOpen} title={t("editor.issue.newTitle")}
        footer={<><Button variant="secondary" onClick={() => setFinalizeOpen(false)}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={finalizeBusy() || finalizeName().trim() === ""}
            onClick={() => void finalize()}>{t("editor.issue.save")}</Button></>}>
        <input class="w-full rounded-ui bg-surface-track px-2 py-2 text-fg-1" value={finalizeName()}
          maxlength={80} aria-label={t("editor.issue.name")} autofocus ref={selectAllOnMount}
          onInput={(event) => setFinalizeName(event.currentTarget.value)} />
      </Dialog>
      <Dialog open={renameTarget() !== null} onOpenChange={(open) => { if (!open) closeRenameIssue(); }}
        title={t("editor.issue.renameTitle")}
        footer={<><Button variant="secondary" onClick={closeRenameIssue}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={renameBusy() || renameName().trim() === ""}
            onClick={() => void submitRenameIssue()}>{t("common.save")}</Button></>}>
        <input type="text" value={renameName()} maxLength={80} autofocus ref={selectAllOnMount} disabled={renameBusy()}
          aria-label={t("editor.issue.name")}
          class="h-9 w-full rounded-ui bg-surface-track px-2 text-fs-1 text-fg-1 outline-none"
          onInput={(event) => setRenameName(event.currentTarget.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void submitRenameIssue(); } }} />
        <Show when={renameError()}>{(message) => <p role="alert" class="mt-2 text-fs-0 text-danger">{message()}</p>}</Show>
      </Dialog>
      <EasyDestroyHost open={issueDestroy.pending() !== null} title={issueDestroy.pending()?.title}
        message={issueDestroy.pending()?.message ?? ""} confirmLabel={t("editor.issue.delete")}
        onCancel={issueDestroy.cancel} onConfirm={issueDestroy.confirm} />
      <ConfirmDialog
        open={resetOpen()}
        title={t("editor.reset.title")}
        message={t("editor.reset.confirm")}
        description={<p class="mt-2 text-fg-2">{t("editor.reset.keepBaseCurve")}</p>}
        confirmLabel={t("editor.reset.action")}
        onCancel={() => setResetOpen(false)}
        onConfirm={() => { const valid = resetTarget === resetContext(); setResetOpen(false); if (valid) resetDevelop("edits"); }}
      />
    </div>
  );
}

/** 无障碍名（胶片带的把手等组件的默认文案来自语言包，这里只留一个锚点）。 */
export const EDITOR_WORKSPACE_LABEL = t("flow.edit");
