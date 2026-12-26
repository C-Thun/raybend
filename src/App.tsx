import { Button } from "./components/ui/Button.tsx";
import { createExternalEditorStore } from "./features/external-editor/store.ts";
import { ExternalEditorDialog } from "./features/external-editor/ExternalEditorDialog.tsx";
import { externalApplications,externalTask,onExternalTask } from "./api/external-editor.ts";
/**
 * 应用组装（`.agents/memory/ARCHITECTURE.md` §1 的最上层）。
 *
 * 结构就是设计稿的三行 + 工作区：
 *   titlebar   (bar)   —— 沉浸式，接管窗口拖动与三键
 *   flowbar    (main)  —— 工作流 + EXIF + 吸附
 *   toolsbar   (main)  —— 随工作流装配，**无内容时整行不存在**
 *   workspace          —— 导入工作区三列
 *
 * 状态都在这一层创建、往下传（`.agents/memory/ARCHITECTURE.md` §3 的状态归属）：
 *   - **外壳状态**（当前工作流、菜单可见性）→ `shell/store.ts`
 *   - **外观状态**（主题、密度）→ `lib/appearance.ts`（建店时就会落到 `<html>` 上）
 *   - **导入工作区的共享状态** → `workspaces/import/store.ts`
 *   - **照片网格**（选择 / 排除 / 照片清单）→ `features/photo-grid/store.ts`
 *
 * 为什么网格的 store 也在这里创建、而不是藏在工作区里：**照片选择横跨外壳与工作区** ——
 * 外壳 `toolsbar` 上的「批量排除」要用它，工作区里的网格要写它。
 * 放进任何一边都会让另一边去钻内部实现。
 */

import { UpdateDialog } from "./shell/UpdateDialog.tsx";
import { UpdateCenter } from "./shell/update-center.tsx";
import { WelcomeDialog } from "./shell/WelcomeDialog.tsx";
import { shouldWelcome, welcomeAcknowledged, acknowledgeWelcome } from "./lib/welcome.ts";
import { EXPORT_TOP_SIZE_BOUNDS } from "./lib/export-prefs.ts";
import { createExportStore } from "./workspaces/export/store.ts";
import { ExportWorkspace } from "./workspaces/export/ExportWorkspace.tsx";
import { ExportToolbar, ExportScopeTool, ExportStopTool } from "./workspaces/export/Toolbar.tsx";
import { exportActions } from "./workspaces/export/actions.ts";
import { getExportVariants, exportQueue, onExportState, getExportSnapshots, validateExportPreset } from "./api/export.ts";
import { Show, createEffect, createRenderEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import { uiReady, tauriWindowHandle } from "./api/window.ts";
import { openFullscreen } from "./api/fullscreen.ts";
import { openDiagnosticsFolder } from "./api/diagnostics.ts";
import * as diagnosticsApi from "./api/diagnostics.ts";
import type { CrashSummary } from "./api/diagnostics.ts";
import { pickSaveFile } from "./api/dialog.ts";
import { isTauriRuntime } from "./api/tauri-env.ts";
import type { AssetItem, BrowseSort, DevelopEditBase, MarkResult, MarkingItem, Volume } from "./api/types.ts";
import { t, timeoutMessage } from "./i18n/index.ts";
import * as db from "./api/db.ts";
import { createSelectedFileMetadata } from "./features/exif-strip/index.ts";
import { createPhotoGridStore } from "./features/photo-grid/index.ts";
import { createAppearanceStore, type AppearanceStore } from "./lib/appearance.ts";
import { createEditorResponseStore } from "./lib/editor-response.ts";
import { createCatalogRefresh } from "./lib/catalog-refresh.ts";
import { createLayoutStore } from "./lib/layout-prefs.ts";
import { FlowBar } from "./shell/FlowBar.tsx";
import { GlobalSettingsDialog, type SettingsPage } from "./shell/GlobalSettingsDialog.tsx";
import { createShellStore } from "./shell/store.ts";
import { TitleBar } from "./shell/TitleBar.tsx";
import { ToolsBar } from "./shell/ToolsBar.tsx";
import { createImportStore, ImportWorkspace } from "./workspaces/import/index.ts";
import { createToastStore, ToastHost, toastDisposer } from "./components/ui/Toast.tsx";
import { aiBuildEnabled, aiCapability } from "./lib/ai-capability.ts";
import { aiModelStatus, aiForeground } from "./api/photo-ai.ts";
import { AiDialog } from "./features/browse/AiDialog.tsx";
import { BrowseToolbar, BucketDialog, BucketPickerDialog, createBrowseStore, TagDialog, type BrowseStore } from "./features/browse/index.ts";
import { createPhotoBucket, reconcileOrganization, removePhotosFromBucket, savePhotoBucketRules, type AssetIdentity, type PhotoBucket, type RuleSet } from "./api/organization.ts";
import { rulesFromBrowseFilter } from "./features/browse/organization-rules.ts";
import { createOrganizationWorker } from "./lib/organization-worker.ts";
import { ToggleBlock } from "./components/ui/ToggleBlock.tsx";
import { ConfirmDialog, Dialog } from "./components/ui/Dialog.tsx";
import { Checkbox } from "./components/ui/Form.tsx";
import { browseActions } from "./features/browse/actions.ts";
import { RECYCLE_DIR } from "./features/browse/dirs.ts";
import { applyMarkIntent } from "./features/browse/mark-actions.ts";
import { importActions } from "./features/import/actions.ts";
import { editorActions } from "./features/editor/actions.ts";
import { viewerActions } from "./components/ui/viewer/actions.ts";
import {
  CommandPalette,
  createCommandDispatcher,
  createCommandRegistry,
  type CommandDeps,
} from "./features/commands/index.ts";
import { chordOf, type CommandSpec } from "./lib/commands.ts";
import { rememberCommand, shortcutOverrides } from "./lib/shortcuts.ts";
import {
  browseDisplayByTime,
  browseDisplayInfoMode,
  browseDisplayTileStep,
  commitBrowseDisplayTileStep,
  commitImportDisplayTileStep,
  importDisplayByTime,
  importDisplayInfoMode,
  importDisplayTileStep,
  setBrowseDisplayByTime,
  setBrowseDisplayTileStep,
  setImportDisplayByTime,
  setImportDisplayTileStep,
} from "./lib/display-prefs.ts";
import {
  cycleBrowseTileInfo,
  toggleImportTileInfo,
} from "./components/ui/tile-info.ts";
import { locale, nextLocale, setLocale } from "./i18n/index.ts";
import { createRepositoryMonitor } from "./features/repositories/monitor.ts";
import { createRepositoryState } from "./features/repositories/state.ts";
import { LibrarySettingsDialog } from "./features/repositories/index.ts";
import { browseDelete, browseFacets, browseMark, browseMarkings, browsePage, browseRecycleEmpty, browseRecyclePurge, browseRecycleRestore, browseRecycleSummary, browseRedo, browseTextValues, browseTimeline, browseUndo, flagsClear, flagsGet, flagsSet, tagList, tagListAll, tagUnloaded } from "./api/browse.ts";
import { BrowseWorkspace } from "./workspaces/browse/index.ts";
import { EditorWorkspace } from "./workspaces/editor/EditorWorkspace.tsx";
import {
  createEditorStore,
  EditorPanelToggles,
  EditorToolbar,
} from "./features/editor/index.ts";
import {
  createMigrationMonitor,
  MigrationGate,
  NO_MIGRATIONS,
  type MigrationMap,
} from "./features/migration/index.ts";
import { readBrowseSession, writeBrowseSession } from "./lib/browse-session.ts";
import { withTimeout } from "./lib/timeout.ts";
import { createFilmStripPreferenceStore } from "./lib/film-strip-prefs.ts";
import { IconAlbum, IconExternalLink, IconFolder, IconRestore, IconTag, IconTrashX } from "@tabler/icons-solidjs";
import { ToolsSeparator } from "./components/ui/ToolsSeparator.tsx";

const STARTUP_REPOSITORIES_TIMEOUT_MS = 15_000;

/**
 * 全屏窗的**画布底色**（给 Rust 设窗口背景色用，防首帧白闪）。
 *
 * 与全屏页自己的 `bg-surface-track` **同源**（都是那个令牌），所以不会两边不一致；
 * 主题切了也不必通知 —— 每次点全屏都重新读一次当前值。
 */
function canvasBackground(): string {
  if (typeof window === "undefined") return "";
  return getComputedStyle(document.documentElement)
    .getPropertyValue("--surface-track")
    .trim();
}

export default function App(props: { appearance?: AppearanceStore } = {}) {
  const shell = createShellStore();
  const exportStore=createExportStore({repositoryAvailable:id=>repositories.byId(id)?.online===true,
    repositoryRoot:id=>repositories.byId(id)?.root ?? repositories.lastVerifiedRoot(id),
    getSetting:db.getSetting,setSetting:db.setSetting,variants:getExportVariants,snapshots:getExportSnapshots,validate:validateExportPreset,runtime:exportQueue,subscribe:onExportState});
  onCleanup(()=>exportStore.dispose());
  const externalEditor=createExternalEditorStore({getSetting:db.getSetting,setSetting:db.setSetting,applications:externalApplications,task:externalTask,subscribe:onExternalTask,
    snapshot:async target=>{const [captured]=await getExportSnapshots(target.repositoryId,[target.reference]);if(!captured)throw new Error(t("export.error.incomplete"));return captured;}});
  onCleanup(externalEditor.dispose);
  /*
   * 编辑工作区的界面状态（档位 / LUT 面板 / 三个工具 / 参数草稿）。
   *
   * 为什么建在组装层而不是工作区里：**toolsbar 也要用**（左段的 LUT 开关与中段的三个工具
   * 都是它的一部分），而 toolsbar 在外壳上 —— 两边必须读同一个 store
   * （`.agents/memory/ARCHITECTURE.md` §3 的状态归属：跨外壳与工作区的状态住这里）。
   */
  const editorStore = createEditorStore();
  const setEditorBase = (base: DevelopEditBase): void => {
    if (editorStore.editBase() === base) return;
    editorActions()?.setBase(base);
  };
  /** 编辑里有没有可编辑的照片（工具与右栏控件的可用性都看它） */
  const editorEnabled = (): boolean => {
    const item = browseStore.anchorItem();
    const repo = browseStore.repositoryId();
    if (!item || !repo || repositories.byId(repo)?.online !== true) return false;
    const organizationPhoto = organizationPhotoView() ? organizationAnchor() : null;
    return !organizationPhoto || (organizationPhoto.repositoryId === repo && organizationPhoto.assetId === item.id);
  };
  const appearance = props.appearance ?? createAppearanceStore();
  /** 编辑调节响应率（设备级偏好）：设置页写、编辑器读，所以住在组装层 */
  const editorResponse = createEditorResponseStore();
  // 布局偏好（设备级）：左列宽度与左列内部的比例，拖拽结束落盘、下次启动还原
  const layout = createLayoutStore();
  const filmStripPrefs = createFilmStripPreferenceStore({
    getSetting: db.getSetting,
    setSetting: db.setSetting,
    keys: {
      import: db.SETTING_KEYS.importFilmStripStep,
      browse: db.SETTING_KEYS.browseFilmStripStep,
      // 编辑是**第三份**尺寸偏好：胶片带组件同一份，档位各存各的（2026-09-23）
      editor: db.SETTING_KEYS.editorFilmStripStep,
    },
    onError: (error, scope, operation) => {
      console.error(`[filmstrip] ${scope} ${operation} failed`, error); // i18n-exempt: 控制台诊断
    },
  });
  const filmStripPrefsReady = filmStripPrefs.load();
  onCleanup(() => filmStripPrefs.dispose());
  /*
   * ⚠️ 比例**只在启动时读一次**（故意不放在 JSX 里，避开响应式跟踪）：
   * 如果让 `layout.prefs()` 参与渲染，就会形成回路 ——
   *   拖动/窗口缩放 → `onResizeEnd` 写 store → App 重渲染 → splitter 收到新的 `defaultSize`
   *   → Ark 重新布局 → 又一次 resize …… 真机症状就是「启动卡几秒、一最大化直接卡死」。
   * 比例本来就是**初始值**（Ark 只在首次渲染用它），所以读一次就够。
   */
  const initialLayout = layout.prefs();
  const repositories = createRepositoryState({ api: db });
  onCleanup(repositories.dispose);
  const volumeObservers = new Set<(rows: Volume[]) => void>();
  const importStore = createImportStore({ api: { ...db, listVolumes: () => repositoryMonitor.listVolumes() }, repositories,
    observeVolumes: handler => { volumeObservers.add(handler); return () => volumeObservers.delete(handler); },
  });
  const grid = createPhotoGridStore({ api: db });
  /*
   * 浏览工作区的状态（`features/browse/store.ts`）。
   *
   * 与网格 store 一样在组装层创建：**当前工作流要决定渲染谁**，
   * 而 store 的生命周期不该跟着工作流开关走（切回来时滚动位置与选择还在）。
   * 但「数据还是新的吗」**不跟着 store 跨工作流** —— 每次进浏览都要重读一遍，
   * 见 `BrowseWorkspace` 的 `onMount`。
   */
  const browseStore = createBrowseStore({
    canWrite: id => repositories.byId(id)?.online ?? false,
    /*
     * 补读元信息的口子：老库里 `assets.width/height` 可能是 NULL（2026-09-18 之前的导入
     * 不写 EXIF），那批照片的 tile 比例与对比尺寸都靠它兜底。
     */
    metaEnsure: db.dirMetaEnsure,
    api: {
      syncScope: (q) => db.syncDirectoryCounts(q.repositoryId, q.scopePath ?? null),
      page: browsePage,
      timeline: browseTimeline,
      facets: browseFacets,
      markings: browseMarkings,
      textValues: (repositoryId, field, parents) => browseTextValues(repositoryId, field, parents),
      tagList,
      tagListAll,
      mark: browseMark,
      undo: browseUndo,
      redo: browseRedo,
      remove: browseDelete,
      moveAssets: (repositoryId, ids, target) =>
        db.moveAssets(repositoryId, ids.map(String), target),
      recycleRestore: browseRecycleRestore,
      recyclePurge: browseRecyclePurge,
      recycleEmpty: browseRecycleEmpty,
      recycleSummary: browseRecycleSummary,
      flagsGet,
      flagsSet,
      flagsClear,
    },
  });

  // 只有一处消费原生文件事件；后台执行期间的新事件合并成下一次有界重扫。
  let liveDisposed = false;
  const liveRefresh = createCatalogRefresh(async (repositoryId, scopes) => {
    if (repositoryId !== browseStore.repositoryId() || liveDisposed) return;
    try {
      const scope = browseStore.scopePath();
      // 回收站不参与目录同步（同上）：它不是 `photos` 子树，扫描会对不上账
      const recycle = scope === RECYCLE_DIR || (scope?.startsWith(`${RECYCLE_DIR}/`) ?? false);
      if (scope !== null && !recycle) await db.syncDirectoryCounts(repositoryId, scope, scopes);
      if (repositoryId === browseStore.repositoryId() && !liveDisposed) await browseStore.refresh();
    } catch (error) { if (repositoryId === browseStore.repositoryId() && !liveDisposed) browseStore.reportError(error); }
  });
  onMount(() => {
    let off: (() => void) | undefined;
    void db.onCatalogDirty(({ repositoryId, scopes }) => {
      void liveRefresh.request(repositoryId, scopes);
    }).then((unsubscribe) => { if (liveDisposed) unsubscribe(); else off = unsubscribe; });
    const focus = (): void => {
      const repositoryId = browseStore.repositoryId();
      if (repositoryId !== null && shell.workflow() !== "import") void liveRefresh.request(repositoryId);
    };
    window.addEventListener("focus", focus);
    onCleanup(() => { liveDisposed = true; off?.(); window.removeEventListener("focus", focus); liveRefresh.dispose(); });
  });

  const repositoryMonitor = createRepositoryMonitor({ repositories, listVolumes: db.listVolumes, subscribe: db.onRepositoryConnection,
    onVolumes: rows => { for (const handler of volumeObservers) handler(rows); void exportQueue("wake").catch(() => {}); },
    onRecovery: id => { if (id === browseStore.repositoryId()) void liveRefresh.request(id); },
  });
  const repositoriesReady = repositoryMonitor.start();
  onCleanup(repositoryMonitor.dispose);
  /*
   * 换库才探（崔总 2026-10-11）：
   * 启动时 `repositoryMonitor.start()` 已经把登记过的库各探过一次，这里只负责
   * 「用户换了另一个库」这一种情况 —— 同一个库不重复探（卡片上的「重新查找」与
   * 命令面板的「重新连接」是用户手上的重试入口，它们直接走 `repositories.remount`）。
   * 盯住上一轮探过的 id，就不用因为「切工作流」这种与库无关的动作又探一遍。
   */
  let probedLibrary: string | null = null;
  createEffect(() => {
    const id = shell.workflow() === "import" ? importStore.selectedRepositoryId() : browseStore.repositoryId();
    if (id === null || id === probedLibrary) return;
    probedLibrary = id;
    repositoryMonitor.request([id]);
  });

  /*
   * 启动落点（人类 2026-09-20）：只要登记过库就进 browse；完全没有库才进 import。
   * 选库优先级 = 上次会话明确记录 → `lastOpenedAt` 最新 → 列表第一项；目录只在库也匹配时恢复。
   *
   * 这是设备级导航记忆，不进 catalog：catalog 跟着库移动，而「这台电脑上次看到哪里」属于 app。
   * 本地存储若损坏/路径过期，`readBrowseSession` 会丢掉非法值，browse 仍能落在库选择器上。
   */
  const [welcomeOpen, setWelcomeOpen] = createSignal(false);
  const closeWelcome = () => { acknowledgeWelcome(); setWelcomeOpen(false); };
  const [startupResolved, setStartupResolved] = createSignal(false);
  const startupReady = withTimeout(
    repositoriesReady.then(() => repositories.list()),
    STARTUP_REPOSITORIES_TIMEOUT_MS,
    timeoutMessage("startup.timeout.repositories", STARTUP_REPOSITORIES_TIMEOUT_MS),
  )
    .then((repositories) => {
      setWelcomeOpen(shouldWelcome(isTauriRuntime(), repositories.length, welcomeAcknowledged()));
      if (repositories.length === 0) {
        shell.setWorkflow("import");
        return;
      }

      shell.setWorkflow("browse");
      const saved = readBrowseSession();
      const preferred =
        repositories.find((repository) => repository.id === saved.repositoryId) ??
        [...repositories].sort(
          (a, b) => (b.lastOpenedAt ?? Number.MIN_SAFE_INTEGER) - (a.lastOpenedAt ?? Number.MIN_SAFE_INTEGER),
        )[0];
      browseStore.setRepository(preferred.id);
      if (saved.repositoryId === preferred.id && saved.scopePath !== null) {
        browseStore.setScope(saved.scopePath);
      }
    })
    .catch((error: unknown) => {
      // 启动读库失败不能被误判为「没有库」；保留默认 import，让界面可用，同时留诊断证据。
      console.error("[startup] 读取库注册表失败", error); // i18n-exempt: 控制台诊断
    })
    .finally(() => setStartupResolved(true));

  createEffect(() => {
    if (!startupResolved()) return;
    writeBrowseSession({
      repositoryId: browseStore.repositoryId(),
      scopePath: browseStore.scopePath(),
    });
  });

  /*
   * 启动闪屏的收尾（见 `src-tauri/src/lib.rs` 的 `ui_ready`）。
   *
   * 时机：**首屏挂载之后，并且等字体就绪**（限时 400ms）——
   * 主窗口是藏着的，所以在这之前把字换掉，用户看到的第一眼就是成品；
   * 但字体加载慢（或拿不到字体）也不能把闪屏拖住，所以给一个上限。
   * `requestAnimationFrame` 再推一帧：确保这一次 DOM 改动已经画出来了。
   *
   * 浏览器里（`pnpm dev`）`uiReady()` 直接返回，什么也不做。
   */
  /*
   * 数据库升级的阻塞遮罩（人类 2026-09-19）：外壳只做**订阅**这件事，
   * 「哪些库正在升级、显示哪一条」是 `features/migration/notice.ts` 的纯逻辑。
   *
   * app.db 先在 splash 等待；catalog 自动重连/打开时迁移。先订阅后查询活动快照，
   * 启动期间或前端重载都不能漏掉正在执行的升级。
   * 遮罩要盖住**整个窗口**，所以它属于最外层，不属于某个工作区。
   */
  const [migrations, setMigrations] = createSignal<MigrationMap>(NO_MIGRATIONS);
  const migrationMonitor = createMigrationMonitor({
    subscribe: db.onMigrationNotice,
    snapshot: db.migrationSnapshot,
    onChange: setMigrations,
    onSubscriptionError: (error) => console.error("[migration] Events unavailable; querying native state", error),
  });
  void migrationMonitor.start().catch((error) => console.error("[migration] State observation failed", error));
  onCleanup(migrationMonitor.dispose);

  onMount(() => {
    const fontsReady =
      typeof document !== "undefined" && "fonts" in document
        ? document.fonts.ready.catch(() => undefined)
        : Promise.resolve();
    void Promise.all([
      startupReady,
      filmStripPrefsReady,
      Promise.race([
        fontsReady,
        new Promise((resolve) => setTimeout(resolve, 400)),
      ]),
    ]).then(() => {
      requestAnimationFrame(() => void uiReady());
    });
  });

  /** 单一选中文件信息源：工作区只负责告诉它当前文件路径，FlowBar 与两处右栏同读这一份。 */
  const selectedMetadata = createSelectedFileMetadata(db.readFileExif);
  createEffect(() => {
    const flow = shell.workflow();
    if (flow !== "import") {
      selectedMetadata.select(null);
      return;
    }
    const selected = grid.selectedIds();
    selectedMetadata.select(selected.size === 1 ? selected.values().next().value as string : null);
  });

  /**
   * 标签弹窗开着没有（`.agents/memory/FUNCTION-BROWSE.md` §3.3）。
   *
   * 状态住在**组装层**而不是工具条里：工具条在 `ToolsBar` 的插槽里，弹窗要挂在
   * 更外层（模态不该被条带的层叠上下文困住），而且它要读 browse store 的选择状态 ——
   * 两边都在这里汇合（`.agents/memory/ARCHITECTURE.md` §2 的组合层职责）。
   */
  const [tagsOpen, setTagsOpen] = createSignal(false);
  /*
   * 上次崩溃的报告：启动后**问一次**「要不要存下来发给我们」。
   * 同一条崩溃记录只问一次 —— 用户选「不报告」（或存成功）后都会被标记，
   * 下次启动不再弹；只有**新的**崩溃记录才会再问（`diagnostics/dismissCrash`）。
   */
  const [crashPrompt, setCrashPrompt] = createSignal<CrashSummary | null>(null);
  const [crashIncludeDump, setCrashIncludeDump] = createSignal(false);
  const [aiAvailable, setAiAvailable] = createSignal(false);
  onMount(() => { void aiModelStatus().then(status => setAiAvailable(aiCapability(aiBuildEnabled(), status.compiled))).catch(() => setAiAvailable(false)); });
  const [aiDialog, setAiDialog] = createSignal<{ mode: "recognize" | "tasks"; rerun: boolean } | null>(null);
  const [organizationPanel, setOrganizationPanel] = createSignal<"library" | "buckets" | "tags">("library");
  createEffect(() => {
    const busy = shell.workflow() === "edit" || shell.workflow() === "import" || exportStore.processing();
    void aiForeground(busy).catch((error: unknown) => console.error("[photo-ai] foreground update", error)); // i18n-exempt: 控制台诊断
  });
  const [organizationRevision, setOrganizationRevision] = createSignal(0);
  const onlineOrganizationRepositories = () => repositories.list().filter((repo) => repo.online).map((repo) => repo.id);
  const organizationWorker = createOrganizationWorker({
    repositories: onlineOrganizationRepositories,
    reconcile: reconcileOrganization,
    onChanged: () => setOrganizationRevision((value) => value + 1),
    onError: (error) => {
      console.error("[organization] reconciliation failed", error); // i18n-exempt: 控制台诊断
      toast.show({ tone: "danger", message: t("org.reconcileFailed") });
    },
    onPartialFailure: (repositoryIds) => toast.show({ tone: "danger",
      message: t("org.reconcilePartial").replace("{n}", String(repositoryIds.length)) }),
  });
  createEffect(() => { onlineOrganizationRepositories().join("|"); organizationWorker.wake(); });
  /*
   * 「部分标签未载入」：启动 / 挂载 / 卸载后查一次，非零就提示一次。
   *
   * 启动时就可能撞上（`db.rs` 启动会 `recover_paused` 恢复 AI 任务，导入线程会跑
   * sidecar 采纳，两者都能把词典顶到 5000）；后端只读已打开的会话，不挂载任何库。
   * 明细在标签面板顶部常驻。
   */
  let lastTagUnloadedKey = "";
  let tagUnloadedGeneration = 0;
  createEffect(() => {
    const mine = ++tagUnloadedGeneration;
    const ids = onlineOrganizationRepositories();
    if (ids.length === 0) {
      // 下次重新挂载同一批库时仍要允许提示；同时让旧响应失效。
      lastTagUnloadedKey = "";
      return;
    }
    void tagUnloaded(ids).then((report) => {
      if (mine !== tagUnloadedGeneration) return;
      const key = JSON.stringify([
        report.atLimit,
        report.repositories.map((repo) => [repo.repositoryId, repo.unloadedTerms.count, repo.unnamedTagIds.count]),
      ]);
      if (key === lastTagUnloadedKey) return;
      lastTagUnloadedKey = key;
      const total = report.repositories.reduce(
        (sum, repo) => sum + repo.unloadedTerms.count + repo.unnamedTagIds.count, 0,
      );
      if (total === 0) return;
      toast.show({ tone: "info", message: t("tags.unloaded").replace("{n}", String(total)) });
    }).catch((error: unknown) => console.error("[tags] unloaded probe failed", error)); // i18n-exempt: 控制台诊断
  });
  onMount(() => {
    let disposed = false;
    let offDirty: (() => void) | undefined;
    let offChanged: (() => void) | undefined;
    void db.onCatalogDirty(() => organizationWorker.wake()).then((off) => {
      if (disposed) off(); else offDirty = off;
    });
    void db.onCatalogChanged(() => organizationWorker.wake()).then((off) => {
      if (disposed) off(); else offChanged = off;
    });
    const timer = window.setInterval(() => organizationWorker.wake(), 30_000);
    const focus = () => organizationWorker.wake();
    window.addEventListener("focus", focus);
    onCleanup(() => {
      disposed = true; organizationWorker.dispose(); offDirty?.(); offChanged?.();
      window.clearInterval(timer); window.removeEventListener("focus", focus);
    });
  });
  const [bucketDialog, setBucketDialog] = createSignal<{ bucket: PhotoBucket | null; seed: RuleSet | null; note: string | null } | null>(null);
  const [bucketPicker, setBucketPicker] = createSignal<AssetIdentity[] | null>(null);
  const [organizationSelected, setOrganizationSelected] = createSignal<AssetIdentity[]>([]);
  const [organizationSelectedItems, setOrganizationSelectedItems] = createSignal<AssetItem[]>([]);
  const [organizationPhotoView, setOrganizationPhotoView] = createSignal(false);
  const [organizationAnchor, setOrganizationAnchor] = createSignal<AssetIdentity | null>(null);
  createRenderEffect(on(shell.workflow, (flow) => {
    if (flow === "export") exportStore.setOrganizationHandoff(organizationPhotoView() ? organizationSelected() : []);
  }));
  let organizationAnchorGeneration = 0;
  let lastOrganizationAnchorSync = "";
  let anchorAlignTimer: ReturnType<typeof setTimeout> | null = null;
  function receiveOrganizationAnchor(photo: AssetIdentity | null, item: AssetItem | null): void {
    setOrganizationAnchor(photo);
    const syncKey = photo && item ? JSON.stringify([photo.repositoryId, photo.assetId, item.relPath]) : "";
    if (syncKey === lastOrganizationAnchorSync) return;
    lastOrganizationAnchorSync = syncKey;
    const mine = ++organizationAnchorGeneration;
    if (!photo || !item) return;
    const scope = item.relPath.slice(0, item.relPath.lastIndexOf("/"));
    /*
     * 已经在同一个目录里：只定位，**不整库重载**（`reload` 会清空网格、跑一次目录同步、
     * 再拉全量时间线与分面 —— 十万级库上每点一张照片就跑一遍）。
     */
    if (browseStore.repositoryId() === photo.repositoryId && browseStore.scopePath() === scope) {
      const index = browseStore.timeline().findIndex((row) => row.id === photo.assetId);
      if (index >= 0) {
        void (async () => {
          await browseStore.ensureRange(index, index + 1);
          if (mine === organizationAnchorGeneration) browseStore.select(photo.assetId, "replace");
        })().catch((reason: unknown) => browseStore.reportError(reason));
        return;
      }
    }
    // 跨目录才对齐；防抖 + 代次取消：快速翻片只跑最后一次。
    // Persist across the BrowseWorkspace unmount when the user immediately enters Edit/Export.
    if (anchorAlignTimer !== null) clearTimeout(anchorAlignTimer);
    anchorAlignTimer = setTimeout(() => {
      anchorAlignTimer = null;
      if (mine !== organizationAnchorGeneration) return;
      void (async () => {
        browseStore.setRepository(photo.repositoryId);
        browseStore.setScope(scope);
        await browseStore.reload();
        if (mine !== organizationAnchorGeneration) return;
        const index = browseStore.timeline().findIndex((row) => row.id === photo.assetId);
        if (index < 0) return;
        await browseStore.ensureRange(index, index + 1);
        if (mine === organizationAnchorGeneration) browseStore.select(photo.assetId, "replace");
      })().catch((reason: unknown) => browseStore.reportError(reason));
    }, 250);
  }
  const [organizationSingleMarkings, setOrganizationSingleMarkings] = createSignal<ReadonlyMap<number, MarkingItem>>(new Map());
  let organizationMarkingGeneration = 0;
  function receiveOrganizationSelection(photos: AssetIdentity[]): void {
    setOrganizationSelected(photos);
    const mine = ++organizationMarkingGeneration;
    if (photos.length !== 1) { setOrganizationSingleMarkings(new Map()); return; }
    const photo = photos[0];
    void browseMarkings(photo.repositoryId, [photo.assetId]).then((items) => {
      if (mine === organizationMarkingGeneration) setOrganizationSingleMarkings(new Map(items.map((item) => [item.id, item])));
    }).catch(() => { if (mine === organizationMarkingGeneration) setOrganizationSingleMarkings(new Map()); });
  }
  let organizationActions: { selectAll: () => void; clearSelection: () => void } | null = null;
  const [organizationBucketId, setOrganizationBucketId] = createSignal<number | null>(null);
  const [pendingBucketRemoval, setPendingBucketRemoval] = createSignal(false);
  let lastOrganizationMarkRepositories: string[] = [];
  const organizationMarkStore: BrowseStore = {
    ...browseStore,
    repositoryId: () => organizationSelected().length === 1 ? organizationSelected()[0]!.repositoryId : browseStore.repositoryId(),
    canWrite: () => organizationSelected().length > 0 &&
      organizationSelectedItems().length === organizationSelected().length &&
      organizationSelected().every((photo) => repositories.byId(photo.repositoryId)?.online === true),
    selectedCount: () => organizationSelected().length,
    selectedIds: () => organizationSelected().map((photo) => photo.assetId),
    selectedItems: organizationSelectedItems,
    anchorItem: () => organizationSelectedItems()[0] ?? null,
    markings: organizationSingleMarkings,
    mark: async (action) => {
      if (!organizationMarkStore.canWrite()) return null;
      const groups = new Map<string, number[]>();
      for (const photo of organizationSelected()) groups.set(photo.repositoryId,
        [...(groups.get(photo.repositoryId) ?? []), photo.assetId]);
      const successes: Array<{ repositoryId: string; result: MarkResult }> = [];
      let failures = 0;
      for (const [repositoryId, ids] of groups) {
        try { successes.push({ repositoryId, result: await browseMark(repositoryId, ids, action) }); }
        catch { failures += 1; }
      }
      if (failures > 0) toast.show({ tone: "danger", message: t("org.markFailed").replace("{n}", String(failures)) });
      if (successes.length === 0) return null;
      lastOrganizationMarkRepositories = successes.map((entry) => entry.repositoryId);
      setOrganizationRevision((value) => value + 1);
      return {
        changed: successes.reduce((sum, entry) => sum + entry.result.changed, 0),
        skippedLocked: successes.flatMap((entry) => entry.result.skippedLocked),
        canUndo: successes.every((entry) => entry.result.canUndo),
        canRedo: false,
        undoLabel: successes[0].result.undoLabel,
        redoLabel: null,
      };
    },
    undo: async () => {
      let result: MarkResult | null = null;
      for (const repositoryId of [...lastOrganizationMarkRepositories].reverse()) {
        try { result = await browseUndo(repositoryId); }
        catch (error) { toast.show({ tone: "danger", message: String(error) }); }
      }
      lastOrganizationMarkRepositories = [];
      setOrganizationRevision((value) => value + 1);
      return result;
    },
  };
  async function removeFromCurrentBucket(): Promise<void> {
    const bucketId = organizationBucketId();
    if (bucketId === null) return;
    const photos = organizationSelected();
    setPendingBucketRemoval(false);
    try {
      // 一次 IPC、一个 app.db 事务（以前是每张照片一次调用）
      const outcome = await removePhotosFromBucket(bucketId, photos);
      setOrganizationRevision((value) => value + 1);
      if (outcome.removed > 0) toast.show({ tone: "success", message: t("org.removedCount").replace("{n}", String(outcome.removed)) });
      if (outcome.failed > 0) toast.show({ tone: "danger", message: t("org.removeFailed").replace("{n}", String(outcome.failed)) });
    } catch (error) {
      console.error("[organization] remove from bucket failed", error); // i18n-exempt: 控制台诊断
      toast.show({ tone: "danger", message: t("org.removeFailed").replace("{n}", String(photos.length)) });
    }
  }
  function openBucketPicker(kind: "selected" | "flags"): void {
    if (kind === "selected" && organizationPhotoView()) {
      if (organizationSelected().length > 0) setBucketPicker(organizationSelected());
      return;
    }
    const repositoryId = browseStore.repositoryId();
    if (repositoryId === null) return;
    const ids = kind === "selected" ? browseStore.selectedIds() : [...browseStore.picks()];
    if (ids.length === 0) return;
    setBucketPicker(ids.map((assetId) => ({ repositoryId, assetId })));
  }
  async function openAutoBucket(): Promise<void> {
    await browseStore.loadTags();
    const repositoryId = browseStore.repositoryId();
    const draft = rulesFromBrowseFilter(
      browseStore.filter(),
      browseStore.tags(),
      repositoryId ? [repositoryId] : [],
    );
    if (!draft.ok) {
      toast.show({ tone: "danger", message: t("org.unsupportedFilter").replace("{fields}", draft.unsupported.join(", ")) });
      return;
    }
    setBucketDialog({ bucket: null, seed: draft.rules, note: t("org.fromFilterNote") });
  }
  /**
   * 所有工作流的齿轮与库命令都进入这一份根层库设置弹窗。
   * 位置、连接与模版变更回到 repositories 中央状态，卡片与面板随之同步。
   */
  const [librarySettingsId, setLibrarySettingsId] = createSignal<string | null>(null);
  const [locateRequest, setLocateRequest] = createSignal(0);
  const [releaseRequest, setReleaseRequest] = createSignal(0);
  const activeRepositoryId = () => shell.workflow() === "import" ? importStore.selectedRepositoryId() : browseStore.repositoryId();
  /**
   * 提示通道（`components/ui/Toast.tsx`）：挂在**根层** —— 模态/条带都有自己的层叠上下文，
   * 提示要永远在最上面（`--z-toast`），所以由组装层建、往下传。
   */
  const toast = createToastStore();
  onCleanup(toastDisposer(toast));

  /* ── 命令体系（`features/commands/`）的组装（`specs/M2-W3.md` §2.1）── */

  const [paletteOpen, setPaletteOpen] = createSignal(false);
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [settingsPage, setSettingsPage] = createSignal<SettingsPage>("color");
  const [aboutOpen, setAboutOpen] = createSignal(false);
  const [updatesOpen,setUpdatesOpen]=createSignal(false);
  /*
   * 启动流程（检查 / 续传 / 重试一次 / 问安装）全部在 `UpdateCenter` 里（崔总 2026-10-15 定）：
   * 这里只留「更新对话框开不开」这一件事。
   */
  const [aboutPage,setAboutPage]=createSignal<"about"|"help"|"licenses">("about");
  /** 「新建库」的请求计数：导入工作区看到它变就开弹窗（弹窗状态住在那个工作区） */
  const [newRepositoryRequest, setNewRepositoryRequest] = createSignal(0);

  /** 找一份窗口句柄（浏览器里是 `null`：那三条命令静默不做） */
  type BrowseSortKey = NonNullable<BrowseSort["key"]>;
  const withWindow = async (act: (handle: {
    minimize: () => Promise<void>;
    toggleMaximize: () => Promise<void>;
    fitWorkArea: () => Promise<void>;
    close: () => Promise<void>;
  }) => Promise<void>): Promise<void> => {
    const handle = await tauriWindowHandle();
    if (handle !== null) await act(handle);
  };

  /**
   * 当前挂载的工作区的动作槽（同一时刻只有一个）。
   *
   * 编辑工作区也在里面：它的 `viewing()` 为真时，`viewer.zoomIn` / `fit` / `actual`
   * 这些命令才在编辑里生效 —— 命令调用的是**当前挂载的那个视图**注册进来的实现
   * （编辑视口那份在 `workspaces/editor/EditorWorkspace.tsx` 里注册）。
   */
  const activeWorkspaceActions = () => browseActions() ?? importActions() ?? editorActions() ?? exportActions();
  const viewing = (): boolean => activeWorkspaceActions()?.viewing() ?? false;
  const filmVisible = (): boolean => activeWorkspaceActions()?.filmVisible() ?? false;
  const exportFlow=()=>shell.workflow()==="export";
  const importFlow = (): boolean => shell.workflow() === "import";

  /**
   * 全屏看图（沉浸式，另开一扇窗）。
   *
   * 清单由**当前工作区**给（它知道显示序与锚点）；这里只做两件事：
   * 没有清单就不给动作（按钮不出现、命令不生效），有清单就把它交给 `api/fullscreen.ts`。
   * 关窗与切图不在这里 —— 全屏页自己的 `Esc` / ←/→ 走 `api/fullscreen.ts`。
   */
  const fullscreen = (): (() => void) | undefined => {
    const target = activeWorkspaceActions()?.fullscreenTarget() ?? null;
    if (target === null) return undefined;
    return () => {
      void openFullscreen(target.items, target.index, canvasBackground()).catch(
        (error: unknown) => {
          toast.show({ tone: "danger", message: String(error) });
        },
      );
    };
  };

  /*
   * ── 撤销 / 重做的**场景转换**（崔总 2026-10-09）──────────────────────
   *
   * 命令入口唯一（`edit.undo` / `edit.redo`，键 `Mod+Z` / `Mod+Y`），背后按**场景**接：
   *
   *   * `tiles`（浏览网格 / 看图 / 组织视图）→ 网格、标记动作的撤销；
   *   * `editor`（编辑工作区看着一张照片）→ 同一个后端撤销栈（每库一份，显影步骤与
   *     标记步骤都在里面），差别在副作用：编辑器靠 `undoTick()` 收到通知后重读编辑栈
   *     并刷新预览（`EditorWorkspace` 监听那一处）。
   *
   * 两个场景现在**共用 `browseStore` 这一份实现** —— 后端就一个栈，前端没必要造两份状态；
   * 场景层保证的是「入口唯一 + 判定与副作用按场景」。将来任一侧要分化（比如编辑器撤销后
   * 还要额外落库或重算），只改这一处。
   */
  const historyScene = (): "editor" | "tiles" =>
    shell.workflow() === "edit" && editorEnabled() ? "editor" : "tiles";

  /** 撤销/重做的实际句柄（命令与编辑工具栏共用这一份：同一能力不许两套入口） */
  const historyActions = {
    state: browseStore.undoState,
    undo: () => void browseStore.undo(),
    redo: () => void browseStore.redo(),
  };

  const commandDeps: CommandDeps = {
    flow: shell.workflow,
    setFlow: shell.setWorkflow,
    theme: appearance.theme,
    toggleTheme: appearance.toggleTheme,
    density: appearance.density,
    setDensity: appearance.setDensity,
    toggleLocale: () => setLocale(nextLocale(locale())),
    window: {
      available: isTauriRuntime,
      minimize: () => void withWindow((handle) => handle.minimize()),
      toggleMaximize: () => void withWindow((handle) => handle.toggleMaximize()),
      fitWorkArea: () => void withWindow((handle) => handle.fitWorkArea()),
      close: () => void withWindow((handle) => handle.close()),
    },
    history: {
      applies: () => {
        if (historyScene() === "editor") return editorEnabled();
        return shell.workflow() === "browse" && browseStore.repositoryId() !== null;
      },
      canUndo: () => browseStore.canWrite() && browseStore.undoState().canUndo,
      canRedo: () => browseStore.canWrite() && browseStore.undoState().canRedo,
      undo: historyActions.undo,
      redo: historyActions.redo,
    },
    openPalette: () => setPaletteOpen(true),
    openShortcuts: () => { setSettingsPage("shortcuts"); setSettingsOpen(true); },
    openSettings: () => setSettingsOpen(true),
    openAbout: () => {setAboutPage("about");setAboutOpen(true);},
    // 诊断目录（日志 + 崩溃记录）：成功时把路径写进提示（带变量的句子），失败原样报原因
    openDiagnosticsFolder: () => {
      void openDiagnosticsFolder()
        .then((path) => toast.show({ tone: "success", message: t("diagnostics.opened").replace("{path}", path) }))
        .catch((error: unknown) => toast.show({ tone: "danger", message: String(error) }));
    },
    openHelp: () => {setAboutPage("help");setAboutOpen(true);},
    openLicenses: () => {setAboutPage("licenses");setAboutOpen(true);},
    openWelcome: () => setWelcomeOpen(true),
    openUpdates: () => setUpdatesOpen(true),
    openTags: () => setTagsOpen(true),
    openLibrarySettings: () => {
      const id = activeRepositoryId();
      if (id !== null) setLibrarySettingsId(id);
    },
    repository: {
      canRelease: () => { const id=activeRepositoryId(); return id !== null && !["released","releasing"].includes(repositories.byId(id)?.connection?.state ?? ""); },
      release: () => { const id=activeRepositoryId(); if (id !== null) { setLibrarySettingsId(id); setReleaseRequest(value=>value+1); } },
      canSettings: () => activeRepositoryId() !== null,
      canLocate: () => { const id = activeRepositoryId(); return id !== null && !repositories.isChangingLocation(id); },
      locate: () => { const id = activeRepositoryId(); if (id !== null) { setLibrarySettingsId(id); setLocateRequest(value => value + 1); } },
      canReconnect: () => { const id = shell.workflow() === "import" ? importStore.selectedRepositoryId() : browseStore.repositoryId(); return id !== null && repositories.byId(id)?.online !== true && !repositories.isRemounting(id); },
      reconnect: () => { const id = shell.workflow() === "import" ? importStore.selectedRepositoryId() : browseStore.repositoryId(); if (id !== null) void repositories.remount(id); },
    },
    openNewRepository: () => setNewRepositoryRequest((count) => count + 1),
    display: {
      sizeBounds: () => exportFlow() && exportStore.activeArea()==="gallery" ? EXPORT_TOP_SIZE_BOUNDS : undefined,
      byTime: () => exportFlow()?exportStore.preferences.value().grouped:(importFlow() ? importDisplayByTime() : browseDisplayByTime()),
      setByTime: (value) =>
        exportFlow()?exportStore.preferences.update({grouped:value}):importFlow() ? setImportDisplayByTime(value) : setBrowseDisplayByTime(value),
      infoMode: () => exportFlow()?exportStore.preferences.value().info:(importFlow() ? importDisplayInfoMode() : browseDisplayInfoMode()),
      cycleInfo: () => exportFlow()?exportStore.preferences.update({info:exportStore.preferences.value().info==="off"?"marks":exportStore.preferences.value().info==="marks"?"marks-name":"off"}):(importFlow() ? toggleImportTileInfo() : cycleBrowseTileInfo()),
      tileStep: () => exportFlow()?(exportStore.activeArea()==="gallery" ? exportStore.preferences.value().topStep : exportStore.preferences.value().queueStep):(importFlow() ? importDisplayTileStep() : browseDisplayTileStep()),
      setTileStep: (value) =>
        exportFlow()?exportStore.preferences.update(exportStore.activeArea()==="gallery" ? {topStep:value} : {queueStep:value},false):importFlow() ? setImportDisplayTileStep(value) : setBrowseDisplayTileStep(value),
      commitTileStep: () =>
        exportFlow()?exportStore.preferences.commit():importFlow() ? commitImportDisplayTileStep() : commitBrowseDisplayTileStep(),
    },
    viewer: {
      viewing,
      comparing: () =>
        shell.workflow() === "import"
          ? (importActions()?.comparing() ?? false)
          : (browseActions()?.comparing() ?? false),
      filmVisible,
      actions: viewerActions,
      fullscreen,
    },
    browse: {
      ai: {
        available: aiAvailable,
        recognize: (rerun) => { if (aiAvailable()) setAiDialog({ mode: "recognize", rerun }); },
        tasks: () => setAiDialog({ mode: "tasks", rerun: false }),
        models: () => { setSettingsPage("ai"); setSettingsOpen(true); },
      },
      organization: {
        panel: setOrganizationPanel,
        addSelected: () => openBucketPicker("selected"),
        addFlags: () => openBucketPicker("flags"),
        newAuto: () => void openAutoBucket(),
        hasFlags: () => browseStore.picks().size > 0,
        hasOrganizationSelection: () => organizationPhotoView() && organizationSelected().length > 0,
        canRemoveSelected: () => organizationBucketId() !== null && organizationSelected().length > 0,
        removeSelected: () => setPendingBucketRemoval(true),
      },
      canExternalEditor:()=>!organizationPhotoView() && (browseActions()?.canExternalEditor() ?? false),
      externalEditor:()=>browseActions()?.externalEditor(),
      repositoryId: browseStore.repositoryId,
      undo: () => void (!organizationPhotoView() ? browseStore.undo() : organizationMarkStore.undo()),
      redo: () => { if (!organizationPhotoView()) void browseStore.redo(); },
      canUndo: () => !organizationPhotoView() ? browseStore.canWrite() && browseStore.undoState().canUndo : lastOrganizationMarkRepositories.length > 0,
      canRedo: () => !organizationPhotoView() && browseStore.canWrite() && browseStore.undoState().canRedo,
      hasSelection: () => !organizationPhotoView() ? browseStore.canWrite() && browseStore.selectedCount() > 0 : organizationMarkStore.canWrite(),
      selectedCount: () => !organizationPhotoView() ? browseStore.selectedCount() : organizationSelected().length,
      selectAll: () => !organizationPhotoView() ? browseStore.selectAll() : organizationActions?.selectAll(),
      clearSelection: () => !organizationPhotoView() ? browseStore.clearSelection() : organizationActions?.clearSelection(),
      // **与工具条同一份实现**（`features/browse/mark-actions.ts`）：筛选态改条件、标记态打标。
      // **导出场景恒筛选**（导出只有筛选模式）：同一条命令在两处按场景转换（§11.5）。
      mark: (action) => void applyMarkIntent(!organizationPhotoView() ? browseStore : organizationMarkStore, action, toast, { forceFilter: shell.workflow() === "export" }),
      setFlag: (value) => {
        if (!organizationPhotoView()) { void browseStore.setFlag(browseStore.selectedIds(), value); return; }
        const groups = new Map<string, number[]>();
        for (const photo of organizationSelected()) groups.set(photo.repositoryId, [...(groups.get(photo.repositoryId) ?? []), photo.assetId]);
        void Promise.allSettled([...groups].map(([repositoryId, ids]) => flagsSet(repositoryId, ids, value)))
          .then((results) => {
            const failures = results.filter((result) => result.status === "rejected").length;
            if (failures > 0) toast.show({ tone: "danger", message: t("org.flagFailed").replace("{n}", String(failures)) });
            setOrganizationRevision((revision) => revision + 1);
          });
      },
      filterMode: browseStore.filterMode,
      toggleFilter: () => browseStore.setFilterMode(!browseStore.filterMode()),
      clearFilter: () => browseStore.setFilterMode(false),
      sortKey: () => browseStore.sort().key ?? "takenAt",
      setSortKey: (key) =>
        browseStore.setSort({ ...browseStore.sort(), key: key as BrowseSortKey }),
      toggleSortDirection: () =>
        browseStore.setSort({ ...browseStore.sort(), desc: !browseStore.sort().desc }),
      requestDelete: () => browseActions()?.requestDelete(),
      cut: () => browseActions()?.cut(),
      canCut: () => browseActions()?.canCut() ?? false,
      paste: () => browseActions()?.paste(),
      canPaste: () => browseActions()?.canPaste() ?? false,
      refresh: () => browseActions()?.refresh(),
      recycle: () => browseStore.recycleMode(),
      restoreRecycle: () => browseActions()?.requestRestoreRecycle(),
      emptyRecycle: () => browseActions()?.requestEmptyRecycle(),
      moveFocus: (delta) => browseActions()?.moveFocus(delta),
      openViewer: () => browseActions()?.openViewer(),
      cycleChrome: () => browseActions()?.cycleChrome(),
      toggleCompareStrip: () => browseActions()?.toggleCompareStrip(),
    },
    import: {
      hasSelection: () => grid.hasSelection(),
      selectedCount: () => grid.selectedIds().size,
      selectAll: () => grid.selectAll(),
      excludeSelected: () => importStore.toggleExcluded([...grid.selectedIds()]),
      openViewer: () => importActions()?.openViewer(),
      cycleChrome: () => importActions()?.cycleChrome(),
      toggleCompareStrip: () => importActions()?.toggleCompareStrip(),
    },
    export: {hasSelection:()=>exportStore.activeSelection().ids.size>0 || exportStore.organizationHandoff().length>0,canEnqueue:exportStore.canEnqueue,canRemove:exportStore.canRemove,remove:exportStore.removeSelected,enqueue:()=>exportActions()?.enqueue(),clearSelection:exportStore.clear,selectAll:()=>exportActions()?.selectAll(),reset:()=>exportActions()?.requestReset(),canReset:()=>[...exportStore.queues().values()].some(q=>q.length>0),stopAll:exportStore.stopAll,canStop:()=>exportStore.enabled().size>0,cycleScope:exportStore.cycleScope,toggleRun:exportStore.toggleRun,canRun:exportStore.canRun,canSave:exportStore.canSave,save:()=>void exportStore.save()},
    editor: {
      active: () => shell.workflow() === "edit",
      hasPhoto: editorEnabled,
      cycleChrome: () => editorStore.cycleTab(),
      toggleLut: () => editorStore.toggleLeft("lut"),
      toggleIssues: () => editorStore.toggleLeft("issues"),
      toggleAreas: () => editorStore.toggleLeft("areas"),
      areaNewPoint: () => {
        // 用 `setLeftPanel` 而不是 `toggleLeft`：命令的语义是「打开面板并新建」，
        // 面板已经开着时不该被它关掉（toggle 会让这一次操作看起来像什么都没发生）。
        editorStore.setLeftPanel("areas");
        // **不建层、不落库**：只是把「新建控制点」武装起来，等用户在画面上点一下
        // （落点那一步才创建层）；中途退出编辑器不该在库里留下一个空控制点层。
        editorStore.armPointArea();
      },
      areaNewFull: () => {
        editorStore.setLeftPanel("areas");
        editorStore.createArea();
        editorActions()?.confirmEdit();
      },
      removeArea: () => {
        const id = editorStore.activeAreaId();
        if (id === null) return;
        editorStore.removeArea(id);
        editorActions()?.confirmEdit();
      },
      canRemoveArea: () => editorStore.activeAreaId() !== null,
      moveArea: (delta) => {
        const rows = editorStore.layerRows();
        const active = editorStore.activeAreaId();
        const from = rows.findIndex((row) =>
          active === null ? row.kind === "default" : row.kind === "area" && row.area.id === active);
        if (from < 0) return;
        const to = from + delta;
        if (to < 0 || to >= rows.length) return;
        editorStore.moveAreaRow(from, to);
        editorActions()?.confirmEdit();
      },
      toggleShowPoints: () => editorStore.setShowPoints(!editorStore.showPoints()),
      showPoints: () => editorStore.showPoints(),
      setBase: setEditorBase,
      toggleTool: (tool) => editorStore.toggleTool(tool),
      isToolActive: (tool) => editorStore.tool() === tool,
      // 重置全部调整要**同时清库**，所以走工作区注册的那一份实现（不是 store 单独能干的）
      resetDevelop: () => editorActions()?.resetDevelop(),
      canReset: () => editorActions()?.canReset() ?? false,
      resampleAreas: () => editorActions()?.resampleAreas(),
      canToggleAreaFocus: () => editorActions()?.canToggleAreaFocus() ?? false,
      toggleAreaFocus: () => editorActions()?.toggleAreaFocus(),
      canFinalize: () => editorActions()?.canFinalize() ?? false,
      finalize: () => editorActions()?.finalize(),
      autoAdjust: () => editorActions()?.autoAdjust(),
      canAutoAdjust: () => editorActions()?.canAutoAdjust() ?? false,
      color: {open:()=>{editorStore.resetChrome();editorStore.setAdvancedTab("color");},proof:()=>editorStore.setProofEnabled(!editorStore.proofEnabled()),warning:()=>editorStore.setProofWarning(!editorStore.proofWarning()),restore:()=>editorActions()?.restoreColor(),batch:()=>editorActions()?.reviewColorBatch()},
    },
  };

  const commands = createCommandRegistry(commandDeps);

  /** 跑一条命令（**唯一入口**：菜单、命令面板、以后可能的别处都走它） */
  const runCommand = (command: CommandSpec): void => {
    rememberCommand(command.id);
    void command.run();
  };

  const dispatcher = createCommandDispatcher({
    commands: () => commands,
    overrides: shortcutOverrides,
    blocked: () =>
      paletteOpen() ||
      settingsOpen() ||
      aboutOpen() ||
      document.querySelector('[role="dialog"]') !== null,
    allowedWhileBlocked: (command) => document.querySelector("[data-export-all-issues]") !== null &&
      !paletteOpen() && !settingsOpen() && !aboutOpen() &&
      ["edit.selectAll", "export.remove", "export.enqueue"].includes(command.id),
    onRun: (command) => {
      // 「打开面板」这类命令会把面板开开关关，别让分发器的日志把它们写成递归
      if (command.id !== "help.palette") setPaletteOpen(false);
    },
  });
  onMount(() => {
    dispatcher.attach();
    onCleanup(() => dispatcher.dispose());
  });

  /*
   * 上一次跑崩了吗？界面起来之后再问（不跟闪屏抢），问完就结束。
   * 失败静默：诊断层不可用时不允许影响启动（`AGENTS.md` §5.8）。
   */
  onMount(() => {
    void diagnosticsApi
      .pendingCrash()
      .then((pending) => {
        if (!pending) return;
        setCrashIncludeDump(false);
        setCrashPrompt(pending);
      })
      .catch(() => {});
  });

  /** 「不报告」：标记已问过，别反复打扰（崔总 2026-10-12）。 */
  const dismissCrashPrompt = () => {
    const pending = crashPrompt();
    setCrashPrompt(null);
    if (pending) void diagnosticsApi.dismissCrash(pending.dir).catch(() => {});
  };

  /** 崩溃时间（记录里存的是 UTC，界面按本地时间显示）。 */
  const crashPromptTime = () => {
    const raw = crashPrompt()?.createdAt ?? "";
    const at = new Date(raw);
    return Number.isNaN(at.getTime()) ? raw : at.toLocaleString();
  };

  /** 「保存报告」：系统另存为 → 写 zip + 提交指南（同目录）。 */
  const saveCrashReport = async () => {
    const pending = crashPrompt();
    if (!pending) return;
    const target = await pickSaveFile({
      title: t("diagnostics.crashPrompt.saveTitle"),
      defaultName: `${t("diagnostics.crashPrompt.fileName").replace("{id}", pending.reportId)}.zip`,
      filters: [{ name: "Zip", extensions: ["zip"] }],
    });
    // 在系统另存为里取消：收弹窗但**不标记** —— 用户本想存东西，下次启动再问一次
    if (!target) {
      setCrashPrompt(null);
      return;
    }
    try {
      const outcome = await diagnosticsApi.exportBundle(pending.dir, target, crashIncludeDump());
      setCrashPrompt(null);
      toast.show({ tone: "success", message: t("diagnostics.crashPrompt.saved").replace("{path}", outcome.zipPath) });
    } catch (error) {
      toast.show({ tone: "danger", message: t("diagnostics.crashPrompt.saveFailed").replace("{error}", String(error)) });
    }
  };

  /** 菜单项的键位提示（菜单与面板读同一份覆盖表） */
  const menuShortcut = (command: CommandSpec): string | undefined =>
    chordOf(command, shortcutOverrides()) ?? undefined;
  void menuShortcut;

  return (
    <div
      class={[
        "flex h-full w-full flex-col text-fg-1",
        /*
         * 根节点在**编辑视口出图时**必须透明。
         *
         * 为什么（这是透明挖洞的物理约束，不是口味）：DOM 在 GPU 的**上面** ——
         * 洞口之上只要任何一层画了底色，wgpu 那张照片就一个像素也漏不出来。
         * 洞口里的底色由 wgpu 自己画（主题色由前端当「事实」报给它），
         * 所以让开链子不会把桌面漏出来。其余工作流照旧不透明，外观与以前完全一样。
         */
        shell.workflow() === "edit" && editorStore.holeActive()
          ? "bg-transparent"
          : "bg-surface-main",
      ].join(" ")}
    >
      <UpdateCenter toast={toast} />
      <UpdateDialog open={updatesOpen()} onOpenChange={setUpdatesOpen} canInstall={()=>!editorStore.developDirty() && migrations().size===0 && !exportStore.processing() && !externalEditor.running()}/>
      <WelcomeDialog open={welcomeOpen()} onClose={closeWelcome}
        onLibrary={() => {closeWelcome();shell.setWorkflow("import");runCommand(commands.find(c=>c.id==="file.newRepository")!);}}
        onHelp={() => {closeWelcome();runCommand(commands.find(c=>c.id==="help.docs")!);}} />
      <TitleBar
        store={shell}
        appearance={appearance}
        commands={commands}
        onRun={runCommand}
        aboutPage={aboutPage()}
        aboutOpen={aboutOpen()}
        onAboutOpenChange={setAboutOpen}
        onOpenUpdates={() => setUpdatesOpen(true)}
      />
      <FlowBar exportProcessing={exportStore.processing()} store={shell} exif={selectedMetadata.data()} onFullscreen={fullscreen()}
        settingsOpen={settingsOpen()} onSettings={() => { const command = commands.find((item) => item.id === "settings.open"); if (command) runCommand(command); }} />

      {/*
        批量排除（`.agents/memory/DESIGN.md` §12.2 的**反转**语义）：没有选中项时禁用。
        选择状态来自照片网格 —— 外壳不认识照片，只认「有没有选」。
      */}
      <ToolsBar
        store={shell}
        hasSelection={shell.workflow() === "browse" ? (organizationPhotoView() ? organizationSelected().length > 0 : browseStore.selectedCount() > 0) : grid.hasSelection()}
        // 批量排除是**反转**语义（.agents/memory/DESIGN.md §12.2）：排除集合住在导入工作区，
        // 选中的照片清单来自网格 —— 外壳只负责把两边接起来
        onBatchExclude={() => importStore.toggleExcluded([...grid.selectedIds()])}
        /*
         * 看图态（view / film / 对比）不渲染网格，排除也就没有可见反馈 ——
         * 那里把按钮禁用，而不是让它「点了没反应」。判定来自导入工作区注册的动作槽
         * （`viewing` / `comparing` 都是响应式读取）。
         */
        excludeDisabled={shell.workflow() === "import" &&
          (importActions()?.viewing() === true || importActions()?.comparing() === true)}
        // 插槽里到底有没有东西，由这里明说（理由见 ToolsBar 的 hasExtraTools）
        hasExtraTools={shell.workflow() === "browse" || shell.workflow() === "edit" || exportFlow()}
        /* left/right 盖在全宽 mid 上；mid 按整条 toolsbar 的中心对齐。 */
        hasLeftTools={shell.workflow() === "browse" || shell.workflow() === "edit" || exportFlow()}
        left={<Show when={shell.workflow() === "browse"} fallback={<Show when={exportFlow()} fallback={<EditorPanelToggles store={editorStore} enabled={editorEnabled()} />}><ExportScopeTool store={exportStore}/></Show>}>
          <ToggleBlock pressed={organizationPanel() === "library"} icon={<IconFolder size={16} />} label={t("org.library")}
            onPressedChange={() => setOrganizationPanel("library")} />
          <ToggleBlock pressed={organizationPanel() === "buckets"} icon={<IconAlbum size={16} />} label={t("org.buckets")}
            onDragEnter={() => setOrganizationPanel("buckets")}
            onPressedChange={() => setOrganizationPanel("buckets")} />
          <ToggleBlock pressed={organizationPanel() === "tags"} icon={<IconTag size={16} />} label={t("org.tags")}
            onPressedChange={() => setOrganizationPanel("tags")} />
        </Show>}
        hasRightTools={shell.workflow() === "browse" || shell.workflow() === "edit" || exportFlow()}
        right={<Show when={shell.workflow()==="browse"} fallback={<Show when={exportFlow()}><ExportStopTool store={exportStore}/></Show>}><Button data-browse-external-editor variant="ghost" icon={<IconExternalLink size={14} />} aria-label={t("external.title")} disabled={organizationPhotoView() || !(browseActions()?.canExternalEditor()??false)} onClick={()=>browseActions()?.externalEditor()}/></Show>}
      >
        {/* 浏览模式的工具（标记系列 / 筛选开关 / 锁）由那个模块自己给 —— 见 ToolsBar 的说明 */}
        <Show when={shell.workflow() === "browse" && !organizationPhotoView()}>
          {/*
            回收站视图的工具条**只有两件能做的事**（`specs/library-recycle-bin.md` §4.2）：
            还原选中 / 清空。真删不在这里 —— 它只有「拖到粉碎卡」一条路（崔总 2026-10-10 定）。
          */}
          <Show when={browseStore.recycleMode()} fallback={
            <BrowseToolbar
              store={browseStore}
              toast={toast}
              onOpenAi={aiAvailable() ? () => setAiDialog({ mode: "recognize", rerun: false }) : undefined}
              onOpenTags={() => setTagsOpen(true)}
              onAddSelectedToBucket={() => openBucketPicker("selected")}
              onAddFlagsToBucket={() => openBucketPicker("flags")}
              onNewAutoBucket={() => void openAutoBucket()}
              onDelete={() => browseActions()?.requestDelete()}
            />
          }>
            <Button variant="ghost" icon={<IconRestore size={14} />}
              disabled={browseStore.selectedCount() === 0}
              onClick={() => browseActions()?.requestRestoreRecycle()}>
              {t("browse.recycleRestore")}
            </Button>
            <ToolsSeparator />
            <Button variant="ghost" class="text-danger" icon={<IconTrashX size={14} />}
              onClick={() => browseActions()?.requestEmptyRecycle()}>
              {t("browse.recycleEmpty")}
            </Button>
          </Show>
        </Show>
        <Show when={shell.workflow() === "browse" && organizationPhotoView()}>
          <BrowseToolbar store={organizationMarkStore} collectionMode toast={toast}
            onOpenAi={aiAvailable() ? () => setAiDialog({ mode: "recognize", rerun: false }) : undefined}
            onOpenTags={() => setTagsOpen(true)}
            onAddSelectedToBucket={() => openBucketPicker("selected")}
            onNewAutoBucket={() => void openAutoBucket()} />
          <Show when={organizationBucketId() !== null}>
            <Button variant="ghost" disabled={organizationSelected().length === 0}
              onClick={(event) => { if (event.shiftKey) void removeFromCurrentBucket(); else setPendingBucketRemoval(true); }}>
              {t("org.removeSelected")}
            </Button>
          </Show>
        </Show>
        {/* 编辑模式的 mid：画布工具、编辑源、历史动作在同一行整体居中。 */}
        <Show when={shell.workflow() === "edit"}>
          <EditorToolbar store={editorStore} enabled={editorEnabled()}
            canAutoAdjust={() => editorActions()?.canAutoAdjust() ?? false}
            onAutoAdjust={() => editorActions()?.autoAdjust()}
            onRequestReset={() => editorActions()?.resetDevelop()}
            canReset={() => editorActions()?.canReset() ?? false}
            onBaseChange={setEditorBase}
            history={historyActions} />
        </Show>
        <Show when={exportFlow()}><ExportToolbar store={exportStore} browse={browseStore}/></Show>
      </ToolsBar>

      {/*
        工作区跟着工作流走（`AGENTS.md` §11.1）：导入 → 三列导入工作区；
        浏览 → 三列浏览工作区（库目录选择器 / 网格 / 信息栏）。
        编辑与导出分别挂载自己的工作区；导出队列由根层持有。
      */}
      {/*
        标签弹窗（`.agents/memory/FUNCTION-BROWSE.md` §3.3）：挂在**根层**，不推进 `ToolsBar` 的插槽 ——
        模态有自己的遮罩与层叠（`--z-modal`），放进条带里会被那一层的上下文困住。
      */}
      <AiDialog open={aiDialog() !== null} mode={aiDialog()?.mode ?? "recognize"} rerun={aiDialog()?.rerun ?? false}
        photos={organizationPhotoView() ? organizationSelected() : browseStore.selectedIds().map((assetId) => ({ repositoryId: browseStore.repositoryId() ?? "", assetId }))}
        repositoryId={browseStore.repositoryId()} directory={browseStore.scopePath()} repositories={repositories.list()}
        onClose={() => setAiDialog(null)} onStarted={() => setAiDialog({ mode: "tasks", rerun: false })}
        onModels={() => { setAiDialog(null); setSettingsPage("ai"); setSettingsOpen(true); }} />
      <TagDialog
        open={tagsOpen()}
        store={!organizationPhotoView() ? browseStore : organizationMarkStore}
        onClose={() => setTagsOpen(false)}
        onDone={(result) => {
          // 标签改动也是「会进撤销栈」的动作：给一条带撤销的提示（与打标同一套口径）
          if (result === null || result.changed === 0) return;
          toast.show({
            tone: "success",
            message: t("browse.tagsSaved").replace("{n}", String(result.changed)),
            action: result.canUndo
              ? { label: t("browse.undo"), onAction: () => void (!organizationPhotoView() ? browseStore.undo() : organizationMarkStore.undo()) }
              : undefined,
          });
        }}
      />
      <BucketDialog
        open={bucketDialog() !== null}
        bucket={bucketDialog()?.bucket}
        seed={bucketDialog()?.seed}
        note={bucketDialog()?.note}
        repositories={repositories.list()}
        onClose={() => setBucketDialog(null)}
        onSave={async (name, rules) => {
          const current = bucketDialog()?.bucket;
          if (current) await savePhotoBucketRules(current.id, name, rules);
          else await createPhotoBucket(name, rules);
          setOrganizationRevision((value) => value + 1);
          organizationWorker.wake();
        }}
      />
      <BucketPickerDialog open={bucketPicker() !== null} photos={bucketPicker() ?? []}
        onClose={() => setBucketPicker(null)}
        onDone={(count) => {
          setOrganizationRevision((value) => value + 1);
          toast.show({ tone: "success", message: t("org.addedCount").replace("{n}", String(count)) });
        }} />
      <ConfirmDialog open={pendingBucketRemoval()} title={t("org.removeSelected")}
        message={t("org.removeConfirm").replace("{n}", String(organizationSelected().length))}
        confirmLabel={t("org.removeSelected")}
        onCancel={() => setPendingBucketRemoval(false)} onConfirm={() => void removeFromCurrentBucket()} />

      {/* 上次崩溃的报告：问一次要不要存下来发给我们（内容已脱敏；不报告就直接结束） */}
      <Dialog
        open={crashPrompt() !== null}
        onOpenChange={(open) => { if (!open) dismissCrashPrompt(); }}
        title={t("diagnostics.crashPrompt.title")}
        description={t("diagnostics.crashPrompt.message").replace("{time}", crashPromptTime())}
        footer={
          <>
            <Button variant="secondary" onClick={dismissCrashPrompt}>{t("diagnostics.crashPrompt.dismiss")}</Button>
            <Button variant="primary" onClick={() => void saveCrashReport()}>{t("diagnostics.crashPrompt.save")}</Button>
          </>
        }
      >
        <Show when={crashPrompt()?.hasDump}>
          <Checkbox
            checked={crashIncludeDump()}
            onCheckedChange={setCrashIncludeDump}
            label={t("diagnostics.crashPrompt.includeDump")}
          />
        </Show>
      </Dialog>

      {/*
        库设置（齿轮）：浏览侧的那条路。弹窗自带「两个计数 + 重建数据」，
        关掉之后浏览工作区下次进目录时会重新同步计数。
      */}
      <LibrarySettingsDialog
        open={librarySettingsId() !== null}
        repositoryId={librarySettingsId()}
        repository={repositories.byId(librarySettingsId() ?? "")}
        repositories={repositories}
        locateRequest={locateRequest()}
        releaseRequest={releaseRequest()}
        onStale={id => void repositories.remount(id, true)}
        toast={toast}
        onOpenChange={(open) => {
          if (!open) setLibrarySettingsId(null);
        }}
        onSaved={(template) => {
          const id = librarySettingsId();
          if (id !== null) repositories.patch(id, { importTemplate: template });
          // 改了模版：库列表那份缓存也要跟着刷新（它显示的是模版与计数）
          void browseStore.reload();
        }}
      />

      {/* 提示（右上角、不阻塞、约 5 秒；带「撤销」的动作把撤销放在自己身上） */}
      <ToastHost store={toast} />

      {/*
        命令面板与快捷键设置（`specs/M2-W3.md`）：都挂在**根层** ——
        它们自己带遮罩与层叠，不能困在条带或工作区的上下文里。
        面板的 `onRun` 走 `runCommand`（与菜单、分发器同一个入口）。
      */}
      <CommandPalette
        open={paletteOpen()}
        onOpenChange={setPaletteOpen}
        commands={commands}
        onRun={(command) => {
          setPaletteOpen(false);
          runCommand(command);
        }}
      />
      <ExternalEditorDialog store={externalEditor}/>
      <GlobalSettingsDialog
        open={settingsOpen()}
        onOpenChange={setSettingsOpen}
        page={settingsPage()}
        onPageChange={setSettingsPage}
        commands={commands}
        repositoryId={browseStore.repositoryId()}
        onShortcutsSaved={() => toast.show({ tone: "success", message: t("shortcuts.saved") })}
        response={editorResponse}
      />

      {/* 数据库升级：全窗口阻塞遮罩（不给出口 —— 升级是原子操作，只能等） */}
      <MigrationGate notices={migrations()} />

      <Show when={shell.workflow() === "browse"} fallback={
        <Show when={shell.workflow() === "edit"} fallback={
        <Show when={exportFlow()} fallback={<ImportWorkspace
          store={importStore}
          grid={grid}
          toast={toast}
          onOpenLibrarySettings={id => setLibrarySettingsId(id)}
          onRevealInLibrary={() => shell.setWorkflow("browse")}
          leftRatio={initialLayout.leftRatio}
          onLeftRatioChange={layout.setLeftRatio}
          recentRatio={initialLayout.recentRatio}
          onRecentRatioChange={layout.setRecentRatio}
          filmStripStep={filmStripPrefs.step("import")}
          onFilmStripStepChange={(step) => filmStripPrefs.setStep("import", step)}
          /* 命令面板里的「新建库…」靠它打开导入侧的弹窗（状态住在那个工作区） */
          openCreateRequest={newRepositoryRequest()}
        />}><ExportWorkspace repositories={repositories} store={exportStore} browse={browseStore} selectedMetadata={selectedMetadata} leftWidth={layout.prefs().browseLeftWidth} onLeftWidthChange={width=>layout.setBrowseLeftWidth(width)} onOpenLibrarySettings={id=>setLibrarySettingsId(id)}/></Show>
        }>
          {/*
            编辑工作区（M3-W1）：中列的视口在 W2 才会出图；
            它读浏览侧的库 / 目录 / 清单 / 选择 —— 「当前在编哪张」只有一个真相（锚点）。
          */}
          <EditorWorkspace
            store={editorStore}
            browse={browseStore}
            selectedMetadata={selectedMetadata}
            filmStripStep={filmStripPrefs.step("editor")}
            onFilmStripStepChange={(step) => filmStripPrefs.setStep("editor", step)}
            onOpenImport={() => shell.setWorkflow("import")}
            onOpenColorProfiles={() => { setSettingsPage("profiles"); const command = commands.find((item) => item.id === "settings.open"); if (command) runCommand(command); }}
            response={editorResponse}
            toast={toast}
          />
        </Show>
      }>
        <BrowseWorkspace
          organizationPanel={organizationPanel()}
          organizationRevision={organizationRevision()}
          onNewBucket={() => setBucketDialog({ bucket: null, seed: null, note: null })}
          onEditBucket={(bucket) => setBucketDialog({ bucket, seed: null, note: null })}
          onOrganizationChanged={() => { setOrganizationRevision((value) => value + 1); organizationWorker.wake(); }}
          onOrganizationSelection={receiveOrganizationSelection}
          onOrganizationViewChange={setOrganizationPhotoView}
          onOrganizationAnchor={receiveOrganizationAnchor}
          onOrganizationItems={setOrganizationSelectedItems}
          onOrganizationActions={(actions) => { organizationActions = actions; }}
          onOrganizationBucketSelection={setOrganizationBucketId}
          onExternalEditor={target=>void externalEditor.show(target)}
          store={browseStore}
          repositories={repositories}
          selectedMetadata={selectedMetadata}
          onOpenLibrarySettings={(id) => setLibrarySettingsId(id)}
          toast={toast}
          leftWidth={layout.prefs().browseLeftWidth}
          onLeftWidthChange={(width) => layout.setBrowseLeftWidth(width)}
          filmStripStep={filmStripPrefs.step("browse")}
          onFilmStripStepChange={(step) => filmStripPrefs.setStep("browse", step)}
        />
      </Show>
    </div>
  );
}
