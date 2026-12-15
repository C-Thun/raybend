/**
 * 导入工作区：三列（`design/main.md` §3）。
 *
 * ```text
 * ┌────────────┬──────────────────────────────┬──────────────┐
 * │ 左列 320   │ 中列（弹性，surface-bar）     │ 右列 300     │
 * │ 最近       │ 照片网格 + 底部控制条         │ 库列表       │
 * │ 来源树     │                              │ + 新建库     │
 * │ 已选目录   │                              │ 导入按钮     │
 * └────────────┴──────────────────────────────┴──────────────┘
 * ```
 *
 * 这是**组装层**：把 feature 与工作区共享状态接起来（`.agents/memory/ARCHITECTURE.md` §2），
 * 自己不做业务判断。初始数据（最近目录 / 驱动器 / 库列表）在这里拉一次 ——
 * 属于工作区自己的生命周期，跟着它挂载与卸载。
 *
 * 三列的宽度用 `$surface-main`（左右）与 `$surface-bar`（中）拉出层次：
 * 两种主题下中央都形成聚焦（`design/main.md` §3）。
 */

import {
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from "solid-js";
import * as importCommands from "../../api/import.ts";
import { importPrecheck, onImportProgress, type ImportSource } from "../../api/import.ts";
import { locale, t } from "../../i18n/index.ts";
import { fileNameOf } from "../../lib/format.ts";
import {
  createPhotoViewingController,
  importSource,
  PhotoViewingStage,
  type PhotoGridStore,
} from "../../features/photo-grid/index.ts";
import { StateWatermark } from "../../components/ui/StateWatermark.tsx";
import { registerImportActions } from "../../features/import/actions.ts";
import { IconAlertTriangle, IconFolderOpen, IconPhoto, IconPhotoOff } from "@tabler/icons-solidjs";
import type { TilesViewingInfo } from "../../components/ui/tiles/index.ts";
import { createViewerStore, photosFromSource } from "../../components/ui/viewer/index.ts";
import { buildFullscreenTarget } from "../../lib/fullscreen-target.ts";
import { getThumbBytes, getViewImage } from "../../api/db.ts";
import {
  createImportStore,
  ImportProgressDialog,
} from "../../features/import/index.ts";
import {
  CreateRepositoryDialog,
  RepositoryFooter,
  RepositoryList,
} from "../../features/repositories/index.ts";
import type { ImportStore } from "./store.ts";
import { SplitHandle } from "../../components/ui/SplitHandle.tsx";
import { withTimeout } from "../../lib/timeout.ts";
import { timeoutMessage } from "../../i18n/index.ts";
import { LeftColumn } from "./LeftColumn.tsx";
import { ImportConfirmDialog } from "./ImportConfirmDialog.tsx";
import type { ToastStore } from "../../components/ui/toast.ts";
import { importInfoMode, toggleImportTileInfo } from "../../components/ui/tile-info.ts";

export interface ImportWorkspaceProps {
  store: ImportStore;
  /** 照片网格的状态（在组装层创建，因为外壳的 `toolsbar` 也要读它的选择） */
  grid: PhotoGridStore;
  /**
   * 「在库中查看这些照片」—— 切到浏览工作流。
   *
   * 由组装层给（工作流是外壳的状态，工作区不该自己去动它）；
   * 不给就不显示这个按钮（M1-6 之前的那版就是这样）。
   */
  onRevealInLibrary?: () => void;
  /** 左列宽度比例（0–1；来自 `lib/layout-prefs.ts`，只在首次渲染生效） */
  leftRatio?: number;
  /** 左列拖拽结束 —— 交给布局偏好店落盘 */
  onLeftRatioChange?: (ratio: number) => void;
  /** 左列里「最近」段的高度比例（0–1） */
  recentRatio?: number;
  onRecentRatioChange?: (ratio: number) => void;
  /** import 自己的胶片带尺寸档位；与 browse 分开存进 app.db。 */
  filmStripStep: number;
  onFilmStripStepChange: (step: number) => void;
  /** 与浏览工作区共用的根层提示队列。 */
  toast?: ToastStore;
  /**
   * 「新建库」的请求计数（命令面板 / 菜单里的 `file.newRepository`）。
   *
   * 为什么是个**数字**：弹窗状态住在本工作区（它还要把「已创建」回写给库列表），
   * 而命令住在组装层 —— 用「变了就开弹窗」这种计数式请求，
   * 比把 `setCreating` 本身搬出去少一层搬运（也供得住连续点两次）。
   */
  openCreateRequest?: number;
  onOpenLibrarySettings?: (id: string) => void;
}

/** 空间预检的时限：与导入命令同量级（15 秒只可能是「后端挂了」）。 */
const PRECHECK_TIMEOUT_MS = 15_000;

/** 字节数 → 「1.2 GB」这种人话（预检提示用）。 */
function formatGiB(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function ImportWorkspace(props: ImportWorkspaceProps) {
  const store = props.store;
  const grid = props.grid;
  const [creating, setCreating] = createSignal(false);
  /** 导入前的确认弹窗开着吗（`startImport` 之前的那一道闸） */
  const [confirmingImport, setConfirmingImport] = createSignal(false);

  /* 命令面板 / 菜单里的「新建库…」：计数一变就开弹窗（首次挂载时不响应 —— 那时计数是 0） */
  createEffect(
    on(
      () => props.openCreateRequest ?? 0,
      (request) => {
        if (request > 0) setCreating(true);
      },
    ),
  );
  const groupingLocale = () => (locale() === "en-US" ? "en-US" : "zh-CN");

  // 导入：进度弹窗的状态机（api 从 `src/api/` 注入，浏览器里自动降级）
  const importStore = createImportStore({
    api: {
      start: importCommands.importStart,
      pause: importCommands.importPause,
      resume: importCommands.importResume,
      cancel: importCommands.importCancel,
      status: importCommands.importStatus,
      exportErrors: importCommands.importErrorsExport,
      subscribe: onImportProgress,
    },
  });
  // 空间预检的结论：偏紧就先问一句再开工（`specs/M1-6.md` §3.3）
  const [spaceWarning, setSpaceWarning] = createSignal<string | null>(null);

  /** 已勾选目录 → 每个目录带自己的「包含子目录」开关。 */
  const sources = (): ImportSource[] =>
    store.checkedDirs().map((dir) => ({
      path: dir.path,
      includeSubdirs: dir.includeSubdirs,
    }));

  /**
   * 点「导入」：**先确认再开工**（2026-09-28 崔总要求）。
   *
   * 两个入口（右列按钮、以后可能有的命令）都走这里，不要直接调 `startImport` ——
   * 跳过确认的那条路只剩「空间不够但用户已经确认继续」那个例外。
   */
  function requestImport(): void {
    if (store.selectedRepository() === null || sources().length === 0) return;
    setConfirmingImport(true);
  }

  /** 真正开始导入（`avoidDuplicates` 用右列那个复选框的状态）。 */
  async function startImport(): Promise<void> {
    const repository = store.selectedRepository();
    if (repository === null || sources().length === 0) return;
    try {
      // 预检也限时：后端要是挂了，这一句同样会永远不回来（按钮就一直转）
      const precheck = await withTimeout(
        importPrecheck(repository.id, sources()),
        PRECHECK_TIMEOUT_MS,
        timeoutMessage("import.timeout.precheck", PRECHECK_TIMEOUT_MS),
      );
      if (precheck.tight) {
        setSpaceWarning(
          t("import.space_warning", {
            needed: formatGiB(precheck.neededBytes),
            free: formatGiB(precheck.freeBytes ?? 0),
          }),
        );
        return;
      }
    } catch {
      // 预检失败不该拦住导入（例如网络盘读不到可用空间）
    }
    await beginImport(repository.id);
  }

  async function beginImport(repositoryId: string): Promise<void> {
    setSpaceWarning(null);
    await importStore.begin({
      repositoryId,
      sources: sources(),
      avoidDuplicates: store.avoidDuplicates(),
      // 导入时按旁的 `.xmp` 复原编辑配置（只在整组完整导入时生效）
      importXmp: store.importXmp(),
      // 排除清单只带**落在已勾选目录里**的那些：用户排过、随后又把那个目录取消勾选的，
      // 不该再跟着这批走（排除本身还留在内存里，再勾回来就还在）
      excluded: store.excludedForImport(),
    });
  }

  onMount(() => {
    // 三个列表各拉一次；互不依赖，失败各自记状态（不阻塞其它面板）
    void store.reloadRecent();
    void store.reloadVolumes();
    void store.reloadRepositories();
    // 网格的偏好（档位 / 按时间 / 时间片阈值）从设置里读回
    void grid.hydrate();
    // 导入偏好（避免重复导入）从设置里读回
    void store.hydratePreferences();
  });

  /*
   * 导入结束后刷新右列：库卡片的照片数变了。
   * （中列网格列的是**来源**目录，导入不改它，所以不用动。）
   */
  createEffect(() => {
    if (importStore.finished()) void store.reloadRepositories();
  });

  // 左列选中哪个目录，中列就跟着换（选中是**一个**状态，跨面板同步）
  createEffect(() => grid.setSourceDir(store.selectedDir()));
  createEffect(on(store.sourceRevision, () => {
    const path = store.selectedDir();
    if (path !== null) grid.refreshSource(!store.isUnavailable(path));
  }, { defer: true }));

  /*
   * ── 左列宽度：**自己写的把手**，不用 Ark 的 Splitter ──────────────────────
   *
   * 为什么不用 Ark（2026-09-16 真机事故的结论）：外层横向 splitter 套内层竖向 splitter
   * （左列内部那几段）时，拖外层会让内层不断收到 ResizeObserver 回调 ——
   * 内层量到的是**过渡中的尺寸**（症状：「目录树很矮、下面还空着一块」），
   * 极端情况下两边互相触发就是**卡死**（症状：「一拖就死」）。
   *
   * 这里的把手只做一件事：pointermove → 改一个百分比。没有 observer、没有嵌套，
   * 行为完全可预期；可访问性靠 `role="separator"` + 左右方向键自己补。
   */
  const [leftRatio, setLeftRatio] = createSignal(props.leftRatio ?? 0.22);
  /** 拖动起点：比例 + 容器宽度（拖动期间窗口尺寸不会变，起点量一次就够） */
  let leftDragStart = 0;
  let leftDragWidth = 0;
  /** 量容器宽度用（把手与它同一行） */
  let rowEl: HTMLDivElement | undefined;

  /*
   * ── 看图（tiles / film / view 四态）────────────────────────────────────
   *
   * 人类 2026-09-19：import 与 browse 的**中列**要能用同一套东西 ——
   * 同一份 `chrome.ts`（四态循环）、同一个 `Viewer` / `FilmStrip` / `CompareView`。
   * tiles 仍是默认态，且**排版口径一点没动**（还是 `PhotoGrid` + `lib/tile-flow.ts`）。
   */
  /*
   * import 的看图**只有两段**（崔总 2026-10-11）：384 小图占位 → 真身。
   * 1920 那一档在 import 里不存在（不生成、不请求；`specs/thumbnail-tiers-and-import-memory.md`）——
   * 所以这里**不给 `loadScreen`**。真身对位图就是原文件本身（秒出），对 RAW 是完整解码。
   */
  const viewer = createViewerStore({
    loadFull: (path) => getViewImage(path, "full"),
    loadThumb: (path) => getThumbBytes(path, "grid"),
  });
  const viewingInfo = (): TilesViewingInfo => ({
    fileName: viewer.current()?.fileName ?? null,
    lockLevel: 0,
    rating: 0,
    colorLabel: null,
    flag: null,
    like: null,
  });
  const viewing = createPhotoViewingController({
    viewer,
    /* import 是**三档**（人类 2026-09-23 改口径）：中间那档 = 胶片带 + view */
    chromeMode: () => "import",
    selection: grid.selection,
    setAnchor: grid.setAnchor,
    naturalOf: grid.naturalOf,
    ensureNatural: grid.ensureNatural,
  });

  /*
   * 键盘与「主要操作」统一交给**命令注册表**（`specs/M2-W3.md` §2.5）：
   * 这里只把自己那份动作注册进 `features/import/actions.ts`，命令通过它取用 ——
   * 与浏览侧同一套（同一个键位表、同一份命令清单，改键才真的生效）。
   */
  onMount(() => {
    registerImportActions({
      viewing: () => viewer.state().active,
      comparing: viewing.comparing,
      filmVisible: viewing.filmVisible,
      cycleChrome: viewing.cycleChrome,
      resetChrome: viewing.resetChrome,
      openViewer: viewing.requestOpen,
      selectAll: () => grid.selectAll(),
      excludeSelected: () => store.toggleExcluded([...grid.selectedIds()]),
      toggleCompareStrip: viewing.toggleCompareStrip,
      fullscreenTarget,
    });
    onCleanup(() => registerImportActions(null));
  });

  /** 左列宽度的上下限（比例）：与 `lib/layout-prefs.ts` 的范围一致，再加一道像素下限 */
  const clampLeftRatio = (ratio: number): number =>
    Math.min(0.5, Math.max(0.12, ratio));

  /*
   * 拖动只做一件事：pointermove（已按帧节流）→ 换一个比例。
   * 指针捕获、`touch-action`、拖动期禁选、rAF 节流都在 `SplitHandle` 里 ——
   * 全项目只有它一个把手实现（2026-09-19 统一：以前这里、浏览列宽、Ark 的 Splitter 是三套）。
   */
  function beginLeftDrag(): void {
    leftDragWidth = rowEl?.getBoundingClientRect().width ?? 0;
    leftDragStart = leftRatio();
  }

  /** 键盘调整：左右方向键各 2%，立刻落盘（一次按键就是一次「结束」） */
  function nudgeLeftRatio(delta: number): void {
    const next = clampLeftRatio(leftRatio() + delta);
    setLeftRatio(next);
    props.onLeftRatioChange?.(next);
  }

  /** 网格数据源（适配器：把导入 store 包成网格契约） */
  const gridSource = createMemo(() =>
    importSource(grid, { isExcluded: store.isExcluded, infoMode: importInfoMode }),
  );

  /**
   * 全屏看图要的清单（flowbar 的全屏按钮 + `viewer.fullscreen` 命令）。
   *
   * 与浏览侧同一个做法：显示序 = 网格那一份（`photosFromSource(gridSource())`）。
   */
  const fullscreenTarget = createMemo(() =>
    buildFullscreenTarget(photosFromSource(gridSource()), grid.selection().anchor),
  );

  /** 空态 / 加载 / 错误的水印（文案是导入侧的，所以由工作区给） */
  function gridWatermark(): JSX.Element | null {
    if (grid.dir() === null) {
      return (
        <StateWatermark
          icon={<IconFolderOpen size={64} stroke-width={1} />}
          text={t("grid.pick_dir")}
        />
      );
    }
    if (grid.status() === "error") {
      return (
        <StateWatermark
          tone="error"
          icon={<IconAlertTriangle size={64} stroke-width={1} />}
          text={t("grid.load_error", { message: grid.error() ?? "" })}
          action={{ label: t("common.retry"), run: grid.reload }}
        />
      );
    }
    if (grid.status() === "idle" || grid.status() === "loading") {
      return (
        <StateWatermark
          animate
          icon={<IconPhoto size={64} stroke-width={1} />}
          text={t("grid.loading_dir")}
        />
      );
    }
    if (grid.displayItems().length === 0) {
      return (
        <StateWatermark
          icon={<IconPhotoOff size={64} stroke-width={1} />}
          text={t("grid.empty_dir")}
        />
      );
    }
    return null;
  }

  return (
    /*
     * 工作区 = 普通 flex 行 + **自写的宽度把手**（原则见 .agents/memory/DESIGN.md §8.6：只给左边）。
     * 右列宽度固定（`--panel-w-right`），不参与拖拽。
     */
    <div ref={rowEl} class="flex min-h-0 flex-1">
      <aside
        class={[
          "min-h-0 shrink-0 flex-col bg-surface-main p-panel-pad",
          viewing.showsLeft() ? "flex" : "hidden",
        ].join(" ")}
        // 用百分比而不是像素：窗口大小变了之后比例仍然对（与持久化的口径一致）
        style={{ "flex-basis": `${leftRatio() * 100}%`, "min-width": "220px" }}
      >
        <LeftColumn
          store={store}
          {...(props.recentRatio === undefined
            ? {}
            : { recentRatio: props.recentRatio })}
          {...(props.onRecentRatioChange === undefined
            ? {}
            : { onRecentRatioChange: props.onRecentRatioChange })}
        />
      </aside>

      {/* 三点把手：拖它只改左列宽度比例（全项目唯一的把手组件） */}
      <Show when={viewing.showsLeft()}>
        <SplitHandle
          orientation="vertical"
          aria-label={t("common.resize_left")}
          aria-valuenow={Math.round(leftRatio() * 100)}
          aria-valuemin={12}
          aria-valuemax={50}
          tabindex="0"
          onDragStart={beginLeftDrag}
          onDrag={(dx) => {
            if (leftDragWidth <= 0) return;
            setLeftRatio(clampLeftRatio(leftDragStart + dx / leftDragWidth));
          }}
          onDragEnd={() => props.onLeftRatioChange?.(leftRatio())}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              nudgeLeftRatio(-0.02);
            } else if (event.key === "ArrowRight") {
              event.preventDefault();
              nudgeLeftRatio(0.02);
            }
          }}
        />
      </Show>

      {/* 中列 + 右列：右列宽度固定，不参与拖拽 */}
      <div class="flex min-h-0 min-w-0 flex-1">
              {/* ── 中列：照片网格 ─────────────────────────────── */}
              <main
                class="relative flex min-w-0 flex-1 flex-col bg-surface-bar"
                data-chrome={viewing.chrome()}
                data-film={viewing.filmVisible() ? "on" : "off"}
              >
                <PhotoViewingStage
                  source={gridSource()}
                  controller={viewing}
                  thumbs={grid.thumbQueue}
                  filmStripStep={props.filmStripStep}
                  onFilmStripStepChange={props.onFilmStripStepChange}
                  tilesBar={{
                    count: grid.items().length,
                    selectedCount: grid.selectedCount(),
                    dir: grid.dir(),
                    fileName: fileNameOf(grid.selection().anchor ?? ""),
                    byTime: grid.byTime(),
                    onByTimeChange: grid.setByTime,
                    infoMode: importInfoMode(),
                    onInfoToggle: toggleImportTileInfo,
                    tileStep: grid.tileStep(),
                    onTileStepChange: grid.setTileStep,
                    onTileStepCommit: grid.commitTileStep,
                    locale: groupingLocale(),
                    loadingTimes: grid.loadingTimes(),
                  }}
                  viewingInfo={viewingInfo()}
                  watermark={() => gridWatermark()}
                />
              </main>

              {/* ── 右列：库（固定宽，不可拖）─────────────────── */}
              {/*
                横向 padding **归子块**（2026-12-14）：滚动区用 `pl-panel-pad / pr-panel-pad-scroll`、
                固定块用 `px-panel-pad` —— 内容宽与其它右列一致（304 − 6 − 2 − 10 = 286）。
              */}
              <aside
                class={[
                  "w-panel-w-right shrink-0 flex-col gap-2 bg-surface-main py-panel-pad",
                  viewing.showsRight() ? "flex" : "hidden",
                ].join(" ")}
              >
        <p class="px-panel-pad text-fs-1 tracking-wide text-fg-2 uppercase">
          {/* 面板标题说清是「导入到哪个库」—— 单说「库」太模糊 */}
          {t("import.dest_library")}
        </p>

        <RepositoryList
          repositories={store.repositories()}
          status={store.repositoriesStatus()}
          error={store.repositoriesError()}
          selectedId={store.selectedRepositoryId()}
          remountingId={store.remountingId()}
          isRemounting={store.isRemounting}
          {...(props.onOpenLibrarySettings ? { onOpenSettings: props.onOpenLibrarySettings } : {})}
          remountErrors={store.remountErrors()}
          onSelect={store.selectRepository}
          onRemount={(id) => void store.remount(id)}
          onCreate={() => setCreating(true)}
          onRetry={() => void store.reloadRepositories()}
          onTemplateSaved={store.applyRepositoryTemplate}
          onRepositoryStale={store.markRepositoryOffline}
          locale={groupingLocale()}
          class="min-h-0 flex-1 pl-panel-pad pr-panel-pad-scroll"
          {...(props.toast === undefined ? {} : { toast: props.toast })}
        />

        <RepositoryFooter
          checkedDirs={store.checkedDirs()}
          photoCount={store.checkedPhotoCount()}
          excludedCount={store.excludedInChecked()}
          hasRepository={store.selectedRepository() !== null}
          repositoryOnline={store.selectedRepository()?.online ?? false}
          avoidDuplicates={store.avoidDuplicates()}
          onAvoidDuplicatesChange={store.setAvoidDuplicates}
          importXmp={store.importXmp()}
          onImportXmpChange={store.setImportXmp}
          onImport={requestImport}
          locale={groupingLocale()}
          class="px-panel-pad"
        />

        {/* 空间偏紧：问一句再开工（不做成弹窗套弹窗，就一行） */}
        <Show when={spaceWarning()}>
          {(message) => (
            <div class="mx-panel-pad flex flex-col gap-1 rounded-ui bg-surface-track p-2">
              <p class="text-fs-1 text-danger">{message()}</p>
              <div class="flex justify-end gap-2">
                <button
                  type="button"
                  class="cursor-pointer text-fs-1 text-fg-2 underline"
                  onClick={() => setSpaceWarning(null)}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  class="cursor-pointer text-fs-1 text-brand"
                  onClick={() => {
                    const repository = store.selectedRepository();
                    if (repository !== null) void beginImport(repository.id);
                  }}
                >
                  {t("import.space_continue")}
                </button>
              </div>
            </div>
          )}
        </Show>

        <ImportProgressDialog
          store={importStore}
          {...(props.onRevealInLibrary === undefined
            ? {}
            : { onRevealInLibrary: props.onRevealInLibrary })}
        />

        {/*
          确认弹窗（崔总 2026-09-28）：上面是选了哪些目录，中间一个宽扁的向下箭头，
          下面是选中的库卡片 —— 确认后关自己，接上上面那个「导入中」进度窗。
        */}
        <ImportConfirmDialog
          open={confirmingImport()}
          dirs={store.checkedDirs()}
          repository={store.selectedRepository()}
          onCancel={() => setConfirmingImport(false)}
          onConfirm={() => {
            setConfirmingImport(false);
            void startImport();
          }}
          locale={groupingLocale()}
        />

        <CreateRepositoryDialog
          open={creating()}
          onOpenChange={setCreating}
          onCreated={(view) => {
            store.upsertRepository(view);
            store.selectRepository(view.id);
          }}
                />
      </aside>
      </div>
    </div>
  );
}
