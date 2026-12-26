/**
 * 浏览工作区的左右两列（`.agents/memory/FUNCTION-BROWSE.md` §4 / §6、`design/browse.md` §2.2 / §2.4）。
 *
 * 左列 = **库目录选择器**：搜索条 + 紧缩库列表 + 库内目录树。
 * 右列 = **信息栏**：tiles 模式下显示 EXIF 与文件信息（看图模式另有预览+直方图，属 W2）。
 *
 * 两列放在同一个文件里，是因为它们共享同一份「当前库 / 当前范围」的读法，
 * 而各自的逻辑都很薄（都是「把状态摆出来 + 把点击转成回调」）。
 */

import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
  type JSX,
} from "solid-js";
import { IconChecks, IconExternalLink, IconFolderMinus, IconFolderPlus, IconMaximize, IconTag, IconTrash } from "@tabler/icons-solidjs";

import { dirCreate, dirDelete, dirDeleteCheck, listDirs, syncDirectoryCounts, onCatalogDirty } from "../../api/db.ts";
import { Button, IconButton } from "../../components/ui/Button.tsx";
import { EasyCopy } from "../../components/ui/EasyCopy.tsx";
import { SuggestInput } from "../../components/ui/SuggestInput.tsx";
import { ButtonTip } from "../../components/ui/Tooltip.tsx";
import type { ToastStore } from "../../components/ui/toast.ts";
import { MetadataRows, type MetadataRow } from "../../components/ui/MetadataRows.tsx";
import { ScrollBox } from "../../components/ui/ScrollBar.tsx";
import { RepositoryCard } from "../../components/ui/RepositoryCard.tsx";
import { ConfirmDialog, Dialog } from "../../components/ui/Dialog.tsx";
import { Input } from "../../components/ui/Form.tsx";
import { RemoveButton } from "../../components/ui/RemoveButton.tsx";
import { TagPickerMenu } from "./TagPickerMenu.tsx";
import { tagKey } from "./tag-draft.ts";
import type { AssetItem, DirDeleteCheckView, EditableTextField, FileExif, RepositoryView } from "../../api/types.ts";
import type { IssueLibrary } from "../../api/issues.ts";
import { openExternalUrl } from "../../api/external.ts";
import { geoReverse } from "../../api/browse.ts";
import { displaySizeOf, issueOf } from "../../lib/display-size.ts";
import { mergeSuggestions, type Suggestion } from "../../lib/suggest.ts";
import { recentTextValues, rememberTextValue, TEXT_FIELD_MAX_CHARS, TEXT_SUGGEST_LIMIT } from "../../lib/text-history.ts";
import { locale, t } from "../../i18n/index.ts";
import { setDirectoryTag, tagsForDirectory } from "../../api/organization.ts";

import type { ViewerStore } from "../../components/ui/viewer/index.ts";

import { createParentOf, dirDisplayName, nextDirScope, PHOTOS_DIR, RECYCLE_DIR, visibleChildDirs } from "./dirs.ts";
import { photoDrag } from "./photo-drag.ts";
import { clearPhotoCut, photoCut } from "./photo-cut.ts";
import { ViewerReadout } from "./ViewerReadout.tsx";
import {
  compactList,
  EXPANDED_IDLE_MS,
  listHeightStyle,
  TREE_MIN_HEIGHT_PX,
} from "./libs.ts";
import type { BrowseStore } from "./store.ts";

/* ══════════════════════════════════════════════════════════════
 * 左列：库目录选择器
 * ══════════════════════════════════════════════════════════════ */

/** 紧缩库列表最多显示几个（第 4 个只露半截，见 `.agents/memory/FUNCTION-BROWSE.md` §4.2）。 */
export const COMPACT_REPO_LIMIT = 3;

/** 拖动停在目录行上多久之后自动展开它（毫秒；崔总 2026-11-05）。 */
const AUTO_EXPAND_MS = 1000;

/* 目录树的显示口径（树的根 = `photos/` 之内、`_RAW` 不显示）在 `dirs.ts` ——
 * 那边是纯函数，有单测；这里只管拿它去读盘与渲染。 */

export interface BrowseLeftColumnProps {
  store: BrowseStore;
  /** 库列表（由工作区提供，因为导入工作区也要用同一份数据）。 */
  repositories: readonly RepositoryView[];
  /** 还在读库列表。**必须区分「还没读到」与「真的没有库」** —— 两者的空左列长得一样，
   *  而数照片数要对每个库开一次连接，慢盘上可能好几秒（2026-09-17 人类反馈的坑）。 */
  reposLoading?: boolean;
  /** 读库列表失败了。以前这里是静默吞掉、只显示空态，等于把故障伪装成「你没有库」。 */
  reposError?: string | null;
  /**
   * 库列表处于展开态（受控）。
   *
   * 为什么由外面管：**收起要由「用户在 browse mid 里点了一下」触发**（`.agents/memory/FUNCTION-BROWSE.md` §4.2），
   * 而那个点击发生在网格/看图那边 —— 状态住在这里就没法从外面收。
   */
  libsExpanded?: boolean;
  /** 点伪卡片（`查看所有库`）→ 展开。 */
  onExpandLibs?: () => void;
  /** 到点自动收（15 秒没再点库）。 */
  onCollapseLibs?: () => void;
  /**
   * 开这个库的设置（齿轮）。**与导入侧同一套**：卡片长一样、齿轮位置一样、
   * 点开的是同一个 `LibrarySettingsDialog`（由组装层持有）。
   */
  onOpenSettings?: (repositoryId: string) => void;
  /**
   * 目录树明确导航时通知照片来源适配层；切换左栏本身不改变照片来源。
   *
   * `path` 为 `null` = **回到库根**（再点一次选中的目录、或回收站里再点同一行）——
   * 组织视图那边要据此把「按目录筛选」清掉，否则它会一直指着一个已经不在范围里的目录。
   */
  onSelectDirectory?: (repositoryId: string, path: string | null) => void;
  /**
   * 目录标签改了（增 / 删）之后调一次。
   *
   * 目录标签**不产生组织事件**（规格 §6.3），所以自动桶补扫不会顺手刷新标签面板 ——
   * 必须显式通知，否则用户在这里给目录打了标签、切到「标签」面板却看不到那个目录。
   */
  onChanged?: () => void;
  /** 点离线图标：对登记过的路径重新找一遍（与导入侧同一套语义）。 */
  onRemount?: (repositoryId: string) => void;
  /** 照片刚被移动过（每次成功 +1）：目录的「能不能删」缓存要跟着作废。 */
  moveRevision?: number;
  isRemounting?: (id: string) => boolean;
  class?: string;
}

/** 树里的一行。 */
interface TreeRow {
  name: string;
  /** 库内相对路径（`photos/2026-08-15`）。 */
  relPath: string;
  depth: number;
  expanded: boolean;
  hasChildren: boolean;
}

export function BrowseLeftColumn(props: BrowseLeftColumnProps) {
  const store = props.store;
  const [search, setSearch] = createSignal("");
  /** 展开的目录（库内相对路径）。 */
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set<string>());
  /** 每个目录的子目录（懒加载：展开时才读那一级）。 */
  const [children, setChildren] = createSignal<ReadonlyMap<string, string[]>>(new Map());
  /**
   * 子目录**有没有下一层**（键 = 库内相对路径）—— 由 `listDirs` 多扫一层带回来。
   *
   * 人类 2026-09-19：目录下没子目录却画个展开箭头是误导。以前这里只能「没读过就当有」，
   * 现在没展开也能说准；真展开过之后以实际子目录为准（`children` 优先）。
   */
  const [childFlags, setChildFlags] = createSignal<ReadonlyMap<string, boolean>>(new Map());
  /** 本次会话里的库顺序（点库移顶）。 */
  const [order, setOrder] = createSignal<readonly string[]>([]);

  /* ══ 目录工具栏的两个动作（`.agents/memory/FUNCTION-BROWSE.md` §4.3）══ */

  /**
   * 每个目录的**浅**检查结果（能不能删）—— 选中变了就查一次，按钮跟着它 enable/disable。
   * 判定口径见 `crates/raybend/src/repo/dirs.rs`：只看这一层看得见的东西。
   */
  const [deleteInfo, setDeleteInfo] = createSignal<ReadonlyMap<string, DirDeleteCheckView>>(new Map());
  /** 正在查（按钮在这期间是禁用的，避免"看起来能点但没反应"） */
  const [checking, setChecking] = createSignal(false);
  /** 待确认删除的目录（null = 没弹） */
  const [confirmRel, setConfirmRel] = createSignal<string | null>(null);
  /** 正在建目录的**父**目录（null = 没弹；`photos` = 树根那一级） */
  const [createRel, setCreateRel] = createSignal<string | null>(null);
  const [newName, setNewName] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [formError, setFormError] = createSignal<string | null>(null);
  const [tagTarget, setTagTarget] = createSignal<{ repositoryId: string; path: string } | null>(null);
  const [directoryTags, setDirectoryTags] = createSignal<string[]>([]);
  const [directoryTagName, setDirectoryTagName] = createSignal("");

  const root = createMemo(
    () => props.repositories.find((r) => r.id === store.repositoryId())?.root ?? null,
  );

  /** 展开态（受控；没传就当缩起态 —— 这是常态）。
   *  名字别叫 `expanded`：那个名字已经被目录树的展开集合占了。 */
  const libsOpen = (): boolean => props.libsExpanded === true;

  /** 当前库的卡片（别的库不显示在紧缩视图里）。 */
  const ordered = createMemo(() => {
    const byId = new Map(props.repositories.map((r) => [r.id, r]));
    const seen = order().filter((id) => byId.has(id));
    const rest = props.repositories.map((r) => r.id).filter((id) => !seen.includes(id));
    return [...seen, ...rest].map((id) => byId.get(id)!);
  });

  const filtered = createMemo(() => {
    const needle = search().trim().toLowerCase();
    if (needle === "") return ordered();
    // 搜索条第一版**只搜库名与目录名**（`.agents/memory/FUNCTION-BROWSE.md` §4.1）
    return ordered().filter((repo) => repo.name.toLowerCase().includes(needle));
  });

  /** 目录名搜索命中的路径（用于目录树过滤）。 */
  const needle = () => search().trim().toLowerCase();

  /*
   * 缩起态的截断（`.agents/memory/FUNCTION-BROWSE.md` §4.2）：≤3 个库不显示「查看所有库」、留白也不要；
   * >3 个时第 4 位是伪卡片，容器钉成 3.5 张卡片高、被 `overflow: hidden` 切掉下半截。
   * 判定全在 `libs.ts`（有单测），这里只管摆。
   */
  const compact = () => compactList(filtered(), libsOpen());

  /*
   * 展开态的自动收起：**15 秒内没再点任何一个库**就收。
   * 另外两个触发条件（点 browse mid / 节切 flow）由外面叫：前者走 `onCollapseLibs`，
   * 后者——切走时整个工作区卸载，状态自然回到缩起态。
   */
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  function armIdleTimer(): void {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      props.onCollapseLibs?.();
    }, EXPANDED_IDLE_MS);
  }
  onCleanup(() => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
  });

  /** 把绝对路径换算成库内相对路径（统一用 `/`）。 */
  function toRelPath(abs: string): string {
    const base = root();
    if (base === null) return abs;
    const normalized = abs.replace(/\\/g, "/");
    const baseNorm = base.replace(/\\/g, "/").replace(/\/+$/, "");
    return normalized.startsWith(`${baseNorm}/`)
      ? normalized.slice(baseNorm.length + 1)
      : normalized;
  }

  /** 读某一级的子目录（懒加载，读到的存进 `children`）。
   *  `relPath` 是**库内相对路径**：树的根那一级传 `PHOTOS_DIR`（即 `photos`）。 */
  async function loadChildren(relPath: string, reconcile = true): Promise<void> {
    const base = root();
    if (base === null) return;
    const abs = relPath === "" ? base : `${base.replace(/\/+$/, "")}/${relPath}`;
    const repositoryId = store.repositoryId();
    if (repositoryId === null) return;
    try {
      const entries = await listDirs(abs);
      // 回收站不在 photos 的目录计数体系里：不给它跑 sync（那是 photos 专用的同步）
      const inRecycle = relPath === RECYCLE_DIR || relPath.startsWith(`${RECYCLE_DIR}/`);
      if (reconcile && !inRecycle) {
        await syncDirectoryCounts(repositoryId, store.scopePath() ?? relPath, [relPath]);
      }
      if (base !== root() || repositoryId !== store.repositoryId()) return;
      // 保留目录 `_RAW` 不进树（`.agents/memory/FUNCTION-REPOSITORY.md` §4.1），别的原样
      const visible = visibleChildDirs(entries);
      setChildren((prev) => {
        const next = new Map(prev);
        next.set(
          relPath,
          visible.map((e) => toRelPath(e.path)),
        );
        return next;
      });
      setChildFlags((prev) => {
        const next = new Map(prev);
        for (const entry of visible) {
          next.set(toRelPath(entry.path), entry.hasChildren);
        }
        return next;
      });
    } catch (error) {
      // 读失败保留上一次的树；权限错误不代表目录为空。
      if (base === root() && repositoryId === store.repositoryId()) store.reportError(error);
    }
  }

  onMount(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    const refreshTree = (): void => {
      void loadChildren(PHOTOS_DIR, false);
      for (const scope of expanded()) void loadChildren(scope, false);
    };
    void onCatalogDirty((change) => {
      if (change.repositoryId !== store.repositoryId()) return;
      refreshTree();
      // 外面动了盘（导入 / 别的程序）：能不能删的结论要重新问一次
      setDeleteInfo(new Map());
      void checkDelete(store.scopePath());
    }).then((unsubscribe) => { if (disposed) unsubscribe(); else off = unsubscribe; });
    const focus = (): void => {
      const repositoryId = store.repositoryId();
      if (repositoryId === null) return;
      /*
       * 回收站不参与目录同步（`specs/library-recycle-bin.md` §3.3）：
       * 它的路径不在 `photos` 子树内，扫描会对账不上（后端直接报「扫描范围必须是 photos 内的相对目录」）——
       * 而回收站的计数来自 `recycleSummary`，本来就不靠目录表。
       */
      const recycle = (path: string): boolean =>
        path === RECYCLE_DIR || path.startsWith(`${RECYCLE_DIR}/`);
      const active = store.scopePath() ?? PHOTOS_DIR;
      if (recycle(active)) {
        refreshTree();
        return;
      }
      const scopes = [PHOTOS_DIR, ...expanded()].filter((path) => !recycle(path)).slice(0, 66);
      void syncDirectoryCounts(repositoryId, active, scopes)
        .then(refreshTree).catch((error: unknown) => store.reportError(error));
    };
    window.addEventListener("focus", focus);
    onCleanup(() => { disposed = true; off?.(); window.removeEventListener("focus", focus); });
  });

  /**
   * 启动恢复到一个深层目录时，把它的祖先逐层读出并展开。
   * 只依赖 `scopePath`，所以无论恢复来自启动记忆还是将来别的入口，都走同一条路。
   */
  async function revealScope(relPath: string): Promise<void> {
    const normalized = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (normalized !== PHOTOS_DIR && !normalized.startsWith(`${PHOTOS_DIR}/`)) return;
    const segments = normalized.split("/");
    const ancestors: string[] = [];
    for (let length = 1; length < segments.length; length += 1) {
      ancestors.push(segments.slice(0, length).join("/"));
    }
    for (const parent of ancestors) await loadChildren(parent);
    setExpanded(new Set(ancestors.slice(1)));
  }

  // 换库：清空展开状态并从 **`photos/`** 读起（库根不算树的根，见 `PHOTOS_DIR`）
  createEffect(
    on(root, (base) => {
      // `on` 只订阅库根：正常点目录不能把整棵树清掉；scope 只在换库/启动恢复时读取一次。
      const scope = store.scopePath();
      setExpanded(new Set<string>());
      setChildren(new Map());
      setChildFlags(new Map());
      setDeleteInfo(new Map());
      if (base !== null) {
        void (async () => {
          await loadChildren(PHOTOS_DIR);
          if (scope !== null) await revealScope(scope);
        })();
      }
    }),
  );

  /*
   * 选中目录一变，就问一次「它现在能不能删」（崔总 2026-11-05：「根据点中的目录来算」）。
   *
   * 放在这里而不是放进点击回调：范围也可能被别处改（启动恢复、组织视图、换库），
   * 只有 `scopePath` 这一个来源才不会漏。
   */
  createEffect(on(() => store.scopePath(), (scope) => {
    void checkDelete(scope);
  }));
  /* 移动成功也会改变目录内容（`catalog://dirty` 到得更晚），所以单独有一个修订号。 */
  createEffect(on(() => props.moveRevision, () => {
    forgetDeleteInfo();
  }, { defer: true }));

  /** 这个路径属于回收站区吗（回收站行与它的子目录）。 */
  function isRecyclePath(relPath: string): boolean {
    return relPath === RECYCLE_DIR || relPath.startsWith(`${RECYCLE_DIR}/`);
  }

  /** 展开的树（前序遍历）。 */
  const treeRows = createMemo<TreeRow[]>(() => {
    const rows: TreeRow[] = [];
    const walk = (parent: string, depth: number): void => {
      const kids = children().get(parent) ?? [];
      for (const rel of kids) {
        const name = dirDisplayName(rel);
        const isExpanded = expanded().has(rel);
        const known = children().get(rel);
        rows.push({
          name,
          relPath: rel,
          depth,
          expanded: isExpanded,
          // 展开过就以实际子目录为准；没展开过用多扫一层带回来的标志（最后才乐观认为有）
          hasChildren:
            known !== undefined ? known.length > 0 : (childFlags().get(rel) ?? true),
        });
        if (isExpanded) walk(rel, depth + 1);
      }
    };
    /*
     * 回收站子树（**入口行单独渲染**在 `For` 之前；这里只把它的子目录按展开态铺出来）。
     *
     * - **depth 0**：回收站的一级目录与库内正式目录**同样左对齐**，只有子目录才缩进
     *   （崔总 2026-10-11）。
     * - 条件里必须带上「回收站还有内容或正看着它」：入口行不显示时**整块都不铺** ——
     *   否则还原掉最后一张后，入口行没了、它的子目录行还留在树上。
     */
    if ((store.recycleSummary().count > 0 || store.recycleMode()) && expanded().has(RECYCLE_DIR)) {
      walk(RECYCLE_DIR, 0);
    }
    walk(PHOTOS_DIR, 0);
    const filter = needle();
    if (filter === "") return rows;
    // 目录名过滤：命中即显示（父链在树里天然保留）
    return rows.filter((row) => row.name.toLowerCase().includes(filter));
  });

  /** 回收站区显示的行（一级目录与它展开的子目录）。 */
  const recycleRows = createMemo(() => treeRows().filter((row) => isRecyclePath(row.relPath)));
  /** 库内正式目录区显示的行。 */
  const photosRows = createMemo(() => treeRows().filter((row) => !isRecyclePath(row.relPath)));

  /**
   * 目录树的一行。回收站里的行走同一份（点击行为与行尾标签按钮在内部按路径区分）。
   *
   * 行上三件事（崔总 2026-11-05 把行尾 `⋯` 菜单拆开之后）：
   * * **箭头** = 展开 / 收起，**不改变选中**（`AGENTS.md` §11.1 的两个动作）；
   * * **名字** = 选中 / 再点一次回库根（`nextDirScope`）；
   * * **行尾标签按钮** = 只在指向（或键盘焦点进来）时出现，动作与原来菜单里的
   *   「目录标签」完全一样 —— 入口换了，功能没变。
   */
  function renderRow(row: TreeRow): JSX.Element {
    /** 拖动正压在这一行上（辅色底，与「选中」的主色底成对，一眼分得开）。
     *
     * 当前范围那行**不亮**：照片本来就是从这里拖出来的，“可以搬进去”对它是假的（崔总 2026-11-05）。
     */
    const dropHover = (): boolean => {
      const target = photoDrag()?.target;
      return (
        target?.kind === "dir" &&
        target.relPath === row.relPath &&
        row.relPath !== store.scopePath()
      );
    };
    return (
              <div
                data-dir-row={row.relPath}
                /*
                 * 拖动的落点属性**只挂在 photos 侧的行上**：回收站不是"移到目录"的去处
                 * （拖到回收站 = 删除，走的是工作区那块热区）。
                 */
                data-photo-drop-dir={row.relPath.startsWith(PHOTOS_DIR) ? row.relPath : undefined}
                class={[
                  "group/row flex items-center gap-1 rounded-(--radius) pr-1",
                  dropHover()
                    ? "bg-brand-2/30 text-fg-1"
                    : store.scopePath() === row.relPath
                      ? "bg-state-selected text-fg-1"
                      : "text-fg-2 hover:bg-state-hover",
                ].join(" ")}
                style={{ "padding-left": `${row.depth * 12 + 4}px` }}
              >
                {/* 点箭头 = 只展开 / 收起；**不选中**（全局口径，任何用到目录树的地方都一样） */}
                <button
                  type="button"
                  aria-label={row.expanded ? t("browse.collapse") : t("browse.expand")}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleExpand(row.relPath);
                  }}
                  class="w-4 shrink-0 text-center text-fs-0 text-fg-3 hover:text-fg-1"
                >
                  {row.hasChildren ? (row.expanded ? "▾" : "▸") : ""}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const repositoryId = store.repositoryId();
                    /*
                     * 回收站区里的行**保持在回收站里**（它只是换范围）：回收站的资产
                     * `deleted_at` 非空，而「不在回收站模式」的查询只看 Live —— 一旦退出，
                     * 这些目录点开就是空的（2026-10-11 真机 bug）。
                     * 再点**同一个**回收站目录 = 退出回收站并回到库根（崔总 2026-11-05）。
                     */
                    if (isRecyclePath(row.relPath)) {
                      if (store.recycleMode() && store.scopePath() === row.relPath) {
                        store.openPhotosScope(null);
                        if (repositoryId !== null) props.onSelectDirectory?.(repositoryId, null);
                        return;
                      }
                      if (!store.recycleMode()) store.enterRecycle();
                      store.setScope(row.relPath);
                      if (repositoryId !== null) props.onSelectDirectory?.(repositoryId, row.relPath);
                      return;
                    }
                    /*
                     * 库内目录：点一次选中、再点一次回库根。
                     * 在回收站里点它 = 退出回收站并切过去（同一个 2026-10-11 的道理）。
                     */
                    const inRecycle = store.recycleMode();
                    const next = inRecycle
                      ? row.relPath
                      : nextDirScope(store.scopePath(), row.relPath);
                    if (inRecycle) store.openPhotosScope(next);
                    else store.setScope(next);
                    if (repositoryId !== null) props.onSelectDirectory?.(repositoryId, next);
                  }}
                  class="min-w-0 flex-1 overflow-hidden whitespace-nowrap fade-x-end py-1 text-left text-fs-2"
                  title={row.relPath}
                >
                  {row.name}
                </button>

                {/*
                  行尾**目录标签**按钮（原来 `⋯` 菜单里的第三项）：只有 photo 侧的行有，
                  平时不占位置 —— 指向行、或键盘焦点进来时才浮出来（`group-hover/row`
                  + `group-focus-within/row`，与 LUT / 预设面板同一个做法）。
                */}
                <Show when={row.relPath.startsWith(PHOTOS_DIR)}>
                  <button
                    type="button"
                    aria-label={t("browse.dirTag")}
                    title={t("browse.dirTag")}
                    onClick={(event) => {
                      event.stopPropagation();
                      void openDirectoryTags(row.relPath);
                    }}
                    class="shrink-0 rounded-(--radius) px-1 text-fg-3 opacity-0 transition-opacity hover:bg-state-hover hover:text-fg-1 focus-visible:opacity-100 group-focus-within/row:opacity-100 group-hover/row:opacity-100"
                  >
                    <IconTag size={14} />
                  </button>
                </Show>
              </div>
    );
  }

  function toggleExpand(relPath: string): void {
    const isExpanded = expanded().has(relPath);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (isExpanded) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
    // 展开时读那一级（`.agents/memory/FUNCTION-BROWSE.md` §4.3：展开只跟用户操作相关）
    if (!isExpanded && children().get(relPath) === undefined) {
      void loadChildren(relPath);
    }
  }

  /*
   * 拖动停在目录行上 **1 秒**就自动展开它（崔总 2026-11-05）：
   * 搬照片到子目录时不必先把树展开、再重拖一次。
   *
   * * 只在「有子目录 **且** 还没展开」时计时；指针移开 / 松手 / 换行都清零；
   * * 到点前再确认一次指针还在同一行（计时期间可能已经走了）；
   * * 当前范围那一行也不计时（它是照片的出处，展开它没有意义）。
   *
   * 边缘自动上下滚动**没做**，已登记 `.agents/memory/FUTURE.md`。
   */
  let autoExpandTimer: number | undefined;
  let autoExpandTarget: string | null = null;
  const clearAutoExpand = (): void => {
    if (autoExpandTimer !== undefined) window.clearTimeout(autoExpandTimer);
    autoExpandTimer = undefined;
    autoExpandTarget = null;
  };
  createEffect(() => {
    const target = photoDrag()?.target;
    const rel = target?.kind === "dir" ? target.relPath : null;
    if (rel === autoExpandTarget) return; // 同一行不重开计时
    clearAutoExpand();
    if (rel === null || rel === store.scopePath()) return;
    // `untrack`：树的任何变化不该把计时重置（这里只是“看一眼这行存不存在”）
    const row = untrack(treeRows).find((candidate) => candidate.relPath === rel);
    if (row === undefined || row.expanded || !row.hasChildren) return;
    autoExpandTarget = rel;
    autoExpandTimer = window.setTimeout(() => {
      autoExpandTimer = undefined;
      const still = photoDrag()?.target;
      if (still?.kind !== "dir" || still.relPath !== rel) return;
      toggleExpand(rel);
    }, AUTO_EXPAND_MS);
  });
  onCleanup(clearAutoExpand);

  /** 换库 = 旧库的剪切会话作废（`cutIdsOf` 只管 tile，默认槽也要跟着清）。 */
  createEffect(on(() => store.repositoryId(), (id) => {
    const current = photoCut();
    if (current !== null && current.repositoryId !== id) clearPhotoCut();
  }));

  function selectRepository(id: string): void {
    // 移顶**只在展开态**发生（`.agents/memory/FUNCTION-BROWSE.md` §4.2）：缩起态在顶部三张之间来回切不该移位
    if (libsOpen()) {
      setOrder((prev) => [id, ...prev.filter((x) => x !== id)]);
    }
    store.setRepository(id);
    // 点库是「还在选库」的信号：把 15 秒的自动收起往后推（展开态才需要）
    if (libsOpen()) armIdleTimer();
  }

  const visibleRepos = () => compact().visible;
  const hasMore = () => compact().showAll;

  /* ══ 行尾 `⋯` 的实际动作 ══ */

  /**
   * 查一次「**选中的目录**现在能不能删」—— 选中一变就查，工具栏那颗按钮跟着它
   * enable / disable（崔总 2026-11-05：「要根据点中的目录来算」）。
   *
   * 判据是**浅检查**（`crates/raybend/src/repo/dirs.rs`）：只看这一层有没有可见子目录、
   * 有没有照片（本层 + `_RAW/`）。代价是两次 `read_dir`，所以随选中实时跑得起；
   * 结果按路径缓存，建 / 删 / 移动与外部改动时清空（`forgetDeleteInfo`）。
   *
   * 查不动（离线、权限、目录刚被别人删了）时按**不能删**处理：按钮禁用，
   * 总比让人点了再报错好。
   */
  async function checkDelete(relPath: string | null): Promise<void> {
    if (relPath === null || isRecyclePath(relPath)) return;
    const base = root();
    if (base === null) return;
    if (deleteInfo().has(relPath)) return;
    setChecking(true);
    try {
      const info = await dirDeleteCheck(base, relPath);
      if (base !== root()) return; // 换库了，这份结果作废
      setDeleteInfo((prev) => new Map(prev).set(relPath, info));
    } catch {
      setDeleteInfo((prev) =>
        new Map(prev).set(relPath, {
          deletable: false,
          photoCount: 0,
          visibleDirCount: 0,
          hasLink: true,
        }),
      );
    } finally {
      setChecking(false);
    }
  }

  /** 结构变了（建 / 删 / 移动 / 外部改动）：缓存全部作废，再查一次当前选中的那个。 */
  function forgetDeleteInfo(): void {
    setDeleteInfo(new Map());
    void checkDelete(store.scopePath());
  }

  /** 选中的目录（回收站里的路径**不算**：那两个按钮只对 photos 侧有意义）。 */
  const selectedRel = (): string | null => {
    const scope = store.scopePath();
    if (scope === null || isRecyclePath(scope)) return null;
    return scope;
  };

  /** 「删除目录」的 enable：选中了 photos 目录、查完了、确实可以删。 */
  const canDeleteSelected = (): boolean => {
    const rel = selectedRel();
    if (rel === null || checking()) return false;
    return deleteInfo().get(rel)?.deletable === true;
  };

  /** 「新建目录」的 enable：有库；选中回收站里的目录时不给建（那不是建目录的地方）。 */
  const canCreateDir = (): boolean => {
    const scope = store.scopePath();
    return root() !== null && !(scope !== null && isRecyclePath(scope));
  };

  /** 点「新建目录」：选中目录就在它下面建，库根状态就建在树根那一级（`photos/`）。 */
  function openCreate(): void {
    setNewName("");
    setFormError(null);
    setCreateRel(createParentOf(selectedRel()));
  }

  /** 父目录的库内相对路径（`photos/2026` → `photos`；根级 → `""`）。 */
  function parentOf(relPath: string): string {
    const cut = relPath.lastIndexOf("/");
    return cut === -1 ? "" : relPath.slice(0, cut);
  }

  /** 把这个目录（及其后代）从展开态与子目录缓存里清掉 —— 它已经不在磁盘上了。 */
  function forget(relPath: string): void {
    const gone = (key: string): boolean => key === relPath || key.startsWith(`${relPath}/`);
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const key of [...next]) if (gone(key)) next.delete(key);
      return next;
    });
    setChildren((prev) => {
      const next = new Map(prev);
      for (const key of [...next.keys()]) if (gone(key)) next.delete(key);
      return next;
    });
  }

  /** 删掉选中的目录（连同看不见的残留），然后把树与范围一起收拾干净。 */
  async function doDeleteDir(): Promise<void> {
    const relPath = confirmRel();
    const base = root();
    // 连点「确认」不能并发删两次；第二次直接当没发生
    if (relPath === null || base === null || busy()) return;
    setBusy(true);
    setFormError(null);
    try {
      await dirDelete(base, relPath);
      const parent = parentOf(relPath);
      forget(relPath);
      // 正在看的目录被删了 ⇒ 退回「整个库」，否则网格会停在一个不存在的范围上
      const scope = store.scopePath();
      if (scope !== null && (scope === relPath || scope.startsWith(`${relPath}/`))) {
        // 回到库根（不是"停在一个已经不存在的范围上"）
        store.setScope(null);
        const repositoryId = store.repositoryId();
        if (repositoryId !== null) props.onSelectDirectory?.(repositoryId, null);
      }
      forgetDeleteInfo();
      await loadChildren(parent);
      setConfirmRel(null);
    } catch (error) {
      setFormError(t("browse.deleteDirFailed", { message: String(error) }));
    } finally {
      setBusy(false);
    }
  }

  /** 建一个子目录：展开父目录、读出那一级、并选中新建的目录。 */
  async function doCreateSubdir(): Promise<void> {
    const parentRel = createRel();
    const base = root();
    if (parentRel === null || base === null) return;
    setBusy(true);
    setFormError(null);
    try {
      const created = await dirCreate(base, parentRel, newName().trim());
      if (parentRel !== "") setExpanded((prev) => new Set(prev).add(parentRel));
      await loadChildren(parentRel);
      store.setScope(created);
      const repositoryId = store.repositoryId();
      if (repositoryId !== null) props.onSelectDirectory?.(repositoryId, created);
      // 结构变了：父目录不再可删（它刚多了个子目录），新目录自己要查一次
      forgetDeleteInfo();
      setCreateRel(null);
      setNewName("");
    } catch (error) {
      setFormError(t("browse.createFailed", { message: String(error) }));
    } finally {
      setBusy(false);
    }
  }

  async function openDirectoryTags(path: string): Promise<void> {
    const repositoryId = store.repositoryId();
    if (repositoryId === null) return;
    setTagTarget({ repositoryId, path });
    setDirectoryTagName(""); setFormError(null);
    try { setDirectoryTags(await tagsForDirectory(repositoryId, path)); }
    catch (error) { setFormError(String(error)); }
    // 挑已有标签要词典；没读过就现读一次（store 自己有缓存，不会重复拉）。
    void store.loadTags();
  }

  /** 词典里的标签 → 选择器候选（键是折叠名，与 `TagPickerMenu` / 规则弹窗同一口径）。 */
  const directoryTagChoices = createMemo(() =>
    (store.tags() ?? []).map((tag) => ({ key: tagKey(tag.name), label: tag.name })));
  /** 这个目录当前挂着的标签（折叠名）。 */
  const directoryTagKeys = createMemo(() => directoryTags().map(tagKey));

  async function changeDirectoryTag(name: string, enabled: boolean): Promise<void> {
    const target = tagTarget();
    if (target === null || busy()) return;
    setBusy(true); setFormError(null);
    try {
      await setDirectoryTag(target.repositoryId, target.path, name, enabled);
      setDirectoryTags(await tagsForDirectory(target.repositoryId, target.path));
      setDirectoryTagName("");
      props.onChanged?.();
    } catch (error) { setFormError(String(error)); }
    finally { setBusy(false); }
  }

  return (
    <div class={["flex min-h-0 flex-col gap-2 p-2", props.class ?? ""].filter(Boolean).join(" ")}>
      {/* 搜索条 */}
      <input
        type="search"
        value={search()}
        onInput={(event) => setSearch(event.currentTarget.value)}
        placeholder={t("browse.searchPlaceholder")}
        class="h-7 shrink-0 rounded-(--radius) bg-surface-bar px-2 text-fs-2 text-fg-1 placeholder:text-fg-3"
      />

      {/*
        库列表（`.agents/memory/FUNCTION-BROWSE.md` §4.2 的紧缩 / 展开）：
        * 缩起态：≤3 张就只占它需要的高度；>3 张时第 4 位放伪卡片、容器钉成 3.5 张卡高（下半截被切掉）；
        * 展开态：占据剩余空间、自己滚，目录树缩到最小值。
      */}
      <div
        class={[
          libsOpen() ? "min-h-0 flex-1 overflow-y-auto" : "shrink-0 overflow-hidden",
        ].join(" ")}
        style={!libsOpen() && compact().clipped ? { height: listHeightStyle(true) } : undefined}
      >
        <Show when={props.reposLoading === true && props.repositories.length === 0}>
          <p class="px-1 py-2 text-fs-2 text-fg-3">{t("browse.reposLoading")}</p>
        </Show>
        <Show when={(props.reposError ?? "") !== ""}>
          <p class="px-1 py-2 text-fs-2 text-danger" title={props.reposError ?? ""}>
            {t("browse.reposError")}
          </p>
        </Show>
        <Show
          when={
            props.reposLoading !== true &&
            (props.reposError ?? "") === "" &&
            filtered().length === 0
          }
        >
          <p class="px-1 py-2 text-fs-2 text-fg-3">{t("browse.noRepository")}</p>
        </Show>
        <For each={visibleRepos().map((repo) => repo.id)}>
          {(id) => {
            const repo = () => props.repositories.find((item) => item.id === id)!;
            return (
            /*
             * 库卡片 = **全应用同一份**（`components/ui/RepositoryCard.tsx`）。
             * 人类 2026-09-19：「这种东西怎么可能出现 2 个组件？拿 import 里的替换掉」——
             * 原来这里是内联的第二份实现（圆点 + 另一套排版），已删。
             */
            <div class="mb-2">
              <RepositoryCard
                name={repo().name}
                displayPath={repo().displayPath}
                photosCount={repo().photosCount}
                online={repo().online}
                connection={repo().connection}
                remounting={props.isRemounting?.(repo().id) ?? false}
                selected={store.repositoryId() === repo().id}
                locale={locale()}
                onSelect={() => selectRepository(repo().id)}
                onOpenSettings={() => props.onOpenSettings?.(repo().id)}
                onRemount={() => props.onRemount?.(repo().id)}
              />
            </div>
          );
          }}
        </For>
        <Show when={hasMore()}>
          {/*
            第 4 位的**伪卡片**（`.agents/memory/FUNCTION-BROWSE.md` §4.2）：与真卡片同宽同高、同样的圆角与面，
            内容只有一行「查看所有库」并**靠卡片顶部** —— 下半截会被容器切掉，
            于是看起来是「上圆角、下直角」的半张卡。
          */}
          <button
            type="button"
            onClick={() => props.onExpandLibs?.()}
            class="mb-2 flex h-(--card-h) w-full items-start justify-center rounded-(--radius) bg-surface-bar px-2 pt-2 text-fs-2 text-fg-2 hover:bg-state-hover"
          >
            {t("browse.allRepositories")}
          </button>
        </Show>
      </div>

      {/*
        库内目录树。

        展开库列表时**不是把它藏掉，而是缩到最小值**（人类 2026-09-18 定）：
        不逼用户在「选目录」与「管库」之间二选一。
      */}
      <Show when={root() !== null}>
        {/*
          **目录区工具栏**（崔总 2026-11-05）：新建 / 删除目录。

          * 它是目录树的**兄弟**而不是子节点 —— 下面的树怎么滚，这一行都钉在原处；
          * 只有图标、没有文字（用户学一遍就会的东西不占可视面积，§2.20 的同一条精神）；
          * 两颗按钮的 enable **跟着"点中的目录"实时算**：删除要等浅检查回来才知道
            （`checkDelete` / `canDeleteSelected`），所以查的过程中它是暗的；
          * 删除仍然要确认一次 —— 能删的时候已经没什么危害了，但"点错了少个目录"
            找起来很恼火（崔总 2026-11-05）。
        */}
        <div class="flex shrink-0 items-center justify-end gap-1" data-dir-toolbar>
          <Button
            variant="ghost"
            tip={t("browse.newDir")}
            aria-label={t("browse.newDir")}
            icon={<IconFolderPlus size={14} />}
            disabled={!canCreateDir()}
            onClick={() => openCreate()}
          />
          <Button
            variant="ghost"
            tip={t("browse.deleteDir")}
            aria-label={t("browse.deleteDir")}
            icon={<IconFolderMinus size={14} />}
            disabled={!canDeleteSelected()}
            onClick={() => {
              setFormError(null);
              setConfirmRel(selectedRel());
            }}
          />
        </div>
        <div
          class={["overflow-y-auto", libsOpen() ? "shrink-0" : "min-h-0 flex-1"].join(" ")}
          style={libsOpen() ? { height: `${TREE_MIN_HEIGHT_PX}px` } : undefined}
        >


          <Show
            when={
              treeRows().length === 0 &&
              store.recycleSummary().count === 0 &&
              !store.recycleMode()
            }
          >
            <p class="px-1 py-2 text-fs-2 text-fg-3">{t("browse.emptyTree")}</p>
          </Show>

          {/*
            回收站区（`specs/library-recycle-bin.md` §4.1）：**不是一个目录、没有选中概念** ——
            这一行的作用就是展开/收起回收站里的一级目录（崔总 2026-10-11）。
            所以：贴左、无展开箭头、点整行切换；红色垃圾桶只是点缀。
          */}
          <Show when={store.recycleSummary().count > 0 || store.recycleMode()}>
            <button
              type="button"
              aria-expanded={expanded().has(RECYCLE_DIR)}
              onClick={() => toggleExpand(RECYCLE_DIR)}
              title={t("browse.recycle")}
              class="flex w-full items-center gap-1 rounded-(--radius) py-1 pr-1 text-left text-fs-2 text-fg-1 hover:bg-state-hover"
              style={{ "padding-left": "4px" }}
            >
              <IconTrash size={14} class="shrink-0 text-danger" aria-hidden="true" />
              <span class="min-w-0 flex-1 overflow-hidden whitespace-nowrap fade-x-end">
                {t("browse.recycle")}
              </span>
              <span class="shrink-0 pr-1 text-fs-0 text-fg-3 tabular-nums">
                {store.recycleSummary().count}
              </span>
            </button>
            {/* 回收站里的一级目录：与库内目录**同样左对齐不缩进**（子目录才缩进） */}
            <For each={recycleRows()}>{renderRow}</For>
            {/* 分隔回收站区与库内正式目录区（在回收站区**之下**） */}
            <div class="my-1 border-t border-line-2" />
          </Show>

          <For each={photosRows()}>{renderRow}</For>
        </div>
      </Show>

      {/*
        删除目录的确认。

        这里是**真的在磁盘上删目录**（不是「从集合里移除」），所以刻意**不做**
        `easy destroy` 的 Shift 快通道（`.agents/memory/DESIGN.md` §12.2 那条是为移除类操作定的）。
        能删的时候目录里已经没有照片、也没有子目录了（判据见 `repo::dirs`），
        但一旦删错就无法撤销，弹一次值得 —— 「莫名其妙少了个目录、还要找少了哪个」太恼火。
      */}
      <ConfirmDialog
        open={confirmRel() !== null}
        title={t("browse.deleteDirTitle")}
        message={[
          t("browse.deleteDirBody", { name: confirmRel() === null ? "" : dirDisplayName(confirmRel()!) }),
          // 删除失败（目录被别人占用 / 中途冒出了文件）时把话接在正文后面：
          // 这个弹窗没有单独的错误行，报错不能没地方去
          formError(),
        ]
          .filter((line): line is string => line !== null && line !== "")
          .join("\n\n")}
        confirmLabel={t("browse.deleteDir")}
        onConfirm={() => void doDeleteDir()}
        onCancel={() => {
          setConfirmRel(null);
          setFormError(null);
        }}
      />

      {/* 创建子目录（重名/非法名字的错误由 Rust 侧挡住，这里只把话说给用户） */}
      <Dialog
        open={createRel() !== null}
        onOpenChange={(open) => {
          if (!open) {
            setCreateRel(null);
            setFormError(null);
          }
        }}
        title={t("browse.newDirTitle")}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setCreateRel(null);
                setFormError(null);
              }}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={busy() || newName().trim() === ""}
              onClick={() => void doCreateSubdir()}
            >
              {t("browse.newDir")}
            </Button>
          </>
        }
      >
        <label class="flex flex-col gap-1">
          <span class="text-fs-0 text-fg-2">{t("browse.dirName")}</span>
          <Input
            value={newName()}
            placeholder={t("browse.dirNamePlaceholder")}
            onInput={(event) => setNewName(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && newName().trim() !== "") void doCreateSubdir();
            }}
          />
        </label>
        <Show when={createRel() !== null}>
          <p class="text-fs-0 text-fg-3">{createRel()}</p>
        </Show>
        <Show when={formError() !== null}>
          <p class="text-fs-0 text-fg-2">{formError()}</p>
        </Show>
      </Dialog>
      <Dialog open={tagTarget() !== null} onOpenChange={(open) => { if (!open && !busy()) setTagTarget(null); }}
        title={t("org.directoryTags")} description={tagTarget()?.path}>
        <div class="flex flex-wrap items-center gap-1">
          <For each={directoryTags()} fallback={<p class="text-fg-3">{t("org.noDirectoryTags")}</p>}>
            {(name) => <span class="flex items-center gap-1 rounded-ui bg-surface-bar pl-2 text-fg-1">
              {name}
              {/* 移除 = 禁行图标（AGENTS.md §11.3：不用叉号） */}
              <RemoveButton label={t("org.removeDirectoryTag")} disabled={busy()}
                onClick={() => void changeDirectoryTag(name, false)} />
            </span>}
          </For>
        </div>
        <div class="mt-3 flex gap-2">
          {/* 挑已有标签：与筛选 / 桶规则**同一个**选择器（design/browse.md §2.0） */}
          <TagPickerMenu
            label={t("org.pickDirectoryTag")}
            choices={directoryTagChoices()}
            selected={directoryTagKeys()}
            onToggle={(key) => {
              const found = directoryTagChoices().find((choice) => choice.key === key);
              if (found) void changeDirectoryTag(found.label, !directoryTagKeys().includes(key));
            }}
            trigger={(trigger) => (
              <Button {...trigger} variant="secondary" disabled={busy()}>{t("org.pickDirectoryTag")}</Button>
            )}
          />
        </div>
        <div class="mt-2 flex gap-2">
          <Input value={directoryTagName()} onInput={(event) => setDirectoryTagName(event.currentTarget.value)}
            placeholder={t("org.newDirectoryTag")} aria-label={t("org.newDirectoryTag")} class="min-w-0 flex-1"
            onKeyDown={(event) => { if (event.key === "Enter" && directoryTagName().trim()) void changeDirectoryTag(directoryTagName().trim(), true); }} />
          <Button variant="primary" disabled={busy() || !directoryTagName().trim()}
            onClick={() => void changeDirectoryTag(directoryTagName().trim(), true)}>{t("org.addDirectoryTag")}</Button>
        </div>
        <Show when={formError()}><p role="alert" class="mt-2 text-danger">{formError()}</p></Show>
      </Dialog>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
 * 右列：信息栏（tiles 模式）
 * ══════════════════════════════════════════════════════════════ */

export interface AssetInfoProps {
  /**
   * 浏览 store：右栏要读**这张照片的标签**（id 在标记里、名字在标签词典里，
   * 两样都挂在 store 上）。
   */
  store: BrowseStore;
  /** 当前锚点那张（多选时是它，见 `.agents/memory/FUNCTION-BROWSE.md` §5.10）。 */
  item: AssetItem | null;
  /** 当前展示文件的绝对路径；只为选中项按需读完整 EXIF。 */
  fileExif?: FileExif | null;
  /** A retained snapshot is read-only until the new selection is ready. */
  pending?: boolean;
  /**
   * 看图态下把看图件的 store 传进来：右栏的**拍摄信息让位给预览 + 直方图**
   * （`.agents/memory/FUNCTION-BROWSE.md` §5.9）；tiles 模式下传 `null`，保持原来的 EXIF。
   */
  viewer?: ViewerStore | null;
  /**
   * 是否正在多图对比。对比时右栏不画「视野框」—— 好几个窗口，一个框描述不了
   * （见 `ViewerReadout` 的 `showVisibleBox`）。
   */
  comparing?: boolean;
  /**
   * 这张照片**所属库的名字**（右栏「文件基础信息 → 所属库」）。
   *
   * 库名住在工作区（它才拿着库列表），右栏不该为了一个名字自己去拉一次库列表 ——
   * 所以从上面传进来，拿不到就这一行不显示。
   */
  repositoryName?: string | null;
  displayedIssueChoice?: string;
  displayHistogram?: import("../../lib/histogram.ts").HistogramCounts;
  issueLibrary?: IssueLibrary | null;
  issueBusy?: boolean;
  issueError?: string | null;
  onSelectIssue?: (choice: string) => void;
  /** 统一消息通道（落库失败 / 批量应用成功都走它，`AGENTS.md` §2.29） */
  toast?: ToastStore;
  class?: string;
}

/** 一行「字段名 + 值」。 */
function Field(props: { label: string; value: string | null }) {
  return (
    <Show when={props.value !== null && props.value !== ""}>
      <div class="flex items-baseline gap-2">
        <span class="w-16 shrink-0 text-fs-0 text-fg-3">{props.label}</span>
        <span class="min-w-0 flex-1 break-all text-fs-2 text-fg-1">{props.value}</span>
      </div>
    </Show>
  );
}

/**
 * 一行**可编辑**的字段（人类 2026-09-19 的右栏规格：作者 / 描述 / 地理三行政区划）。
 *
 * 交互（崔总 2026-11-03 定）：点值 → 变输入框 + **建议列表**（最近输入 + 库内已有值）
 * → 回车提交 / `Esc` 先关列表再取消 / 失焦提交。提交走 `store.setText()`
 * （后端是 `marking::set_text`，**进撤销栈**，且只改**锚点那张**）。
 *
 * 三条纪律：
 * 1. **没变就不发请求**（点开又点走不该产生一次落库与一步撤销）；
 * 2. 空串 = **清空该字段**（后端把空串当 `NULL`）—— 这是「删掉写错的作者」的正路，
 *    不是「取消编辑」；取消是 `Esc`；
 * 3. 多选时这一行旁边多一颗「应用到所选 N 张」——采用到全部选中项是**显式动作**，
 *    不是编辑字段的副作用。
 */
function EditableField(props: {
  label: string;
  value: string | null;
  placeholder: string;
  disabled?: boolean;
  suggestions?: readonly Suggestion[];
  /** 后端上限（2000）；想让用户提前知道打满了 */
  maxLength?: number;
  /** 多选时才有；`run` 收到的是**锚点当前显示的值** */
  applyToSelected?: { count: number; run: (value: string) => void } | null;
  onCommit: (value: string) => void;
}): JSX.Element {
  const [editing, setEditing] = createSignal(false);
  createEffect(() => {
    if (props.disabled) setEditing(false);
  });

  const commit = (next: string): void => {
    setEditing(false);
    if (next.trim() === (props.value ?? "")) return;
    props.onCommit(next);
  };

  return (
    <div class="group flex items-baseline gap-2" data-editable-field={props.label}>
      <span class="w-16 shrink-0 text-fs-0 text-fg-3">{props.label}</span>
      <Show
        when={editing()}
        fallback={
          <>
            <button
              type="button"
              disabled={props.disabled}
              class="min-w-0 flex-1 cursor-text overflow-hidden whitespace-nowrap fade-x-end text-left text-fs-2 text-fg-1 hover:text-brand"
              title={props.value ?? props.placeholder}
              onClick={() => setEditing(true)}
            >
              {props.value !== null && props.value !== "" ? (
                props.value
              ) : (
                <span class="text-fg-3">{props.placeholder}</span>
              )}
            </button>
            <Show when={props.applyToSelected}>
              {(batch) => (
                <Show when={(props.value ?? "") !== ""}>
                  <ButtonTip
                    content={t("browse.applyToSelected").replace("{n}", String(batch().count))}
                  >
                    {(tip) => (
                      <IconButton
                        {...tip}
                        label={t("browse.applyToSelected").replace("{n}", String(batch().count))}
                        disabled={props.disabled}
                        class="shrink-0 text-fg-3 hover:text-fg-1"
                        onClick={() => batch().run(props.value ?? "")}
                      >
                        <IconChecks size={13} aria-hidden="true" />
                      </IconButton>
                    )}
                  </ButtonTip>
                </Show>
              )}
            </Show>
          </>
        }
      >
        <SuggestInput
          value={props.value ?? ""}
          label={props.label}
          placeholder={props.placeholder}
          suggestions={props.suggestions ?? []}
          maxLength={props.maxLength}
          disabled={props.disabled}
          onCommit={commit}
          onCancel={() => setEditing(false)}
        />
      </Show>
    </div>
  );
}

/**
 * 描述那一行：**行内简版 + 展开弹窗**（崔总 2026-11-03 定）。
 *
 * 为什么不能只有行内单行输入框：`dc:description` 允许换行（sidecar A4 用例就带换行），
 * 而单行 `<input>` 会把换行吃掉 —— 打开一条带换行的描述再回车，等于把格式抹平写回去。
 * 所以行内只用于短改，长文/多行走弹窗里的 `textarea`。
 */
function DescriptionField(props: {
  label: string;
  value: string | null;
  placeholder: string;
  disabled?: boolean;
  suggestions?: readonly Suggestion[];
  maxLength: number;
  applyToSelected?: { count: number; run: (value: string) => void } | null;
  onCommit: (value: string) => void;
}): JSX.Element {
  const [editing, setEditing] = createSignal(false);
  const [expanded, setExpanded] = createSignal(false);
  /** 多行值不进行内输入框（单行 `<input>` 会把换行吃掉），直接开弹窗。 */
  const multiline = (): boolean => (props.value ?? "").includes("\n");
  createEffect(() => {
    if (props.disabled) {
      setEditing(false);
      setExpanded(false);
    }
  });

  const commitInline = (next: string): void => {
    setEditing(false);
    if (next.trim() === (props.value ?? "")) return;
    props.onCommit(next);
  };

  return (
    <div class="group flex items-baseline gap-2" data-editable-field={props.label}>
      <span class="w-16 shrink-0 text-fs-0 text-fg-3">{props.label}</span>
      <Show
        when={editing()}
        fallback={
          <>
            <button
              type="button"
              disabled={props.disabled}
              class="min-w-0 flex-1 cursor-text overflow-hidden whitespace-nowrap fade-x-end text-left text-fs-2 text-fg-1 hover:text-brand"
              title={props.value ?? props.placeholder}
              onClick={() => (multiline() ? setExpanded(true) : setEditing(true))}
            >
              {props.value !== null && props.value !== "" ? (
                // 行内只给一行：多行值把换行折成空格显示（真编辑在弹窗里）
                props.value.replace(/\s*\n\s*/g, " ")
              ) : (
                <span class="text-fg-3">{props.placeholder}</span>
              )}
            </button>
            <ButtonTip content={t("browse.descriptionExpand")}>
              {(tip) => (
                <IconButton
                  {...tip}
                  label={t("browse.descriptionExpand")}
                  disabled={props.disabled}
                  class="shrink-0 text-fg-3 hover:text-fg-1"
                  onClick={() => setExpanded(true)}
                >
                  <IconMaximize size={12} aria-hidden="true" />
                </IconButton>
              )}
            </ButtonTip>
            <Show when={props.applyToSelected}>
              {(batch) => (
                <Show when={(props.value ?? "") !== ""}>
                  <ButtonTip
                    content={t("browse.applyToSelected").replace("{n}", String(batch().count))}
                  >
                    {(tip) => (
                      <IconButton
                        {...tip}
                        label={t("browse.applyToSelected").replace("{n}", String(batch().count))}
                        disabled={props.disabled}
                        class="shrink-0 text-fg-3 hover:text-fg-1"
                        onClick={() => batch().run(props.value ?? "")}
                      >
                        <IconChecks size={13} aria-hidden="true" />
                      </IconButton>
                    )}
                  </ButtonTip>
                </Show>
              )}
            </Show>
          </>
        }
      >
        <SuggestInput
          value={props.value ?? ""}
          label={props.label}
          placeholder={props.placeholder}
          suggestions={props.suggestions ?? []}
          maxLength={props.maxLength}
          disabled={props.disabled}
          onCommit={commitInline}
          onCancel={() => setEditing(false)}
        />
      </Show>
      <DescriptionEditor
        open={expanded()}
        value={props.value}
        maxLength={props.maxLength}
        disabled={props.disabled}
        onClose={() => setExpanded(false)}
        onCommit={(value) => props.onCommit(value)}
      />
    </div>
  );
}

/** 描述弹窗：多行 + 保换行；回车=换行，确认按钮提交。 */
function DescriptionEditor(props: {
  open: boolean;
  value: string | null;
  maxLength: number;
  disabled?: boolean;
  onClose: () => void;
  onCommit: (value: string) => void;
}): JSX.Element {
  const [draft, setDraft] = createSignal(props.value ?? "");
  let areaEl: HTMLTextAreaElement | undefined;

  // 只在「打开」这一刻取初值：编辑期间库里的值若被别的操作更新，不能把用户草稿冲掉。
  createEffect(on(() => props.open, (open) => {
    if (!open) return;
    setDraft(props.value ?? "");
    queueMicrotask(() => {
      areaEl?.focus();
      const end = areaEl?.value.length ?? 0;
      areaEl?.setSelectionRange(end, end);
    });
  }));

  const confirm = (): void => {
    props.onClose();
    if (draft().trim() === (props.value ?? "")) return;
    props.onCommit(draft());
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
      title={t("browse.descriptionTitle")}
      initialFocusEl={() => areaEl ?? null}
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={props.onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" size="sm" disabled={props.disabled} onClick={confirm}>
            {t("common.confirm")}
          </Button>
        </>
      }
    >
      <textarea
        ref={areaEl}
        class="h-40 w-full resize-none rounded-ui bg-surface-track px-2 py-1.5 text-fs-2 text-fg-1 outline-none"
        aria-label={t("browse.descriptionTitle")}
        maxLength={props.maxLength}
        disabled={props.disabled}
        value={draft()}
        onInput={(event) => setDraft(event.currentTarget.value)}
      />
    </Dialog>
  );
}

/**
 * GPS 一行：只读的十进制坐标 + 可复制 + 地图入口。
 *
 * **没有坐标就整行不渲染**（崔总 2026-11-04）：GPS 只从文件 EXIF 来、产品不提供手填，
 * 所以不能复用可编辑字段那句「未填写（点这里编辑）」—— 点下去什么都不会发生。
 * 也不留「未填写」这类空态占位：没坐标是常态（相机无 GPS / 导入没读到），不占一行更干净。
 * 国家/省/市那几项是人写的，照旧可编辑。
 */
function GpsField(props: {
  label: string;
  lat: number | null;
  lon: number | null;
}): JSX.Element {
  const valid = (): boolean =>
    props.lat !== null &&
    props.lon !== null &&
    Number.isFinite(props.lat) &&
    Number.isFinite(props.lon) &&
    props.lat >= -90 &&
    props.lat <= 90 &&
    props.lon >= -180 &&
    props.lon <= 180;
  const text = (): string | null =>
    !valid() ? null : `${props.lat!.toFixed(6)}, ${props.lon!.toFixed(6)}`;
  const mapUrl = (): string | null =>
    !valid()
      ? null
      : `https://www.openstreetmap.org/?mlat=${props.lat!.toFixed(6)}&mlon=${props.lon!.toFixed(6)}#map=15/${props.lat!.toFixed(6)}/${props.lon!.toFixed(6)}`;
  return (
    <Show when={text()}>
      {(value) => (
        <div class="flex items-baseline gap-2" data-gps-field>
          <span class="w-16 shrink-0 text-fs-0 text-fg-3">{props.label}</span>
          <div class="flex min-w-0 flex-1 items-center gap-1">
            <EasyCopy value={value()} class="min-w-0">
              <span class="tnum min-w-0 overflow-hidden whitespace-nowrap fade-x-end text-fs-2 text-fg-1">
                {value()}
              </span>
            </EasyCopy>
            <Show when={mapUrl()}>
              {(url) => (
                <ButtonTip content={t("browse.gpsOpenMap")}>
                  {(tip) => (
                    <IconButton
                      {...tip}
                      label={t("browse.gpsOpenMap")}
                      class="shrink-0 text-fg-3 hover:text-fg-1"
                      onClick={() => {
                        void openExternalUrl(url()).catch(() => {
                          /* 打不开浏览器不影响看图；不弹错误 */
                        });
                      }}
                    >
                      <IconExternalLink size={13} aria-hidden="true" />
                    </IconButton>
                  )}
                </ButtonTip>
              )}
            </Show>
          </div>
        </div>
      )}
    </Show>
  );
}

/** 把毫秒按给定时区偏移渲染成人能读的串。 */
function localDateTime(ms: number, offsetMinutes: number | null): string {
  const date = new Date(ms + (offsetMinutes ?? 0) * 60_000);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
  );
}

/** 曝光时间：1/250 这种写法比 0.004s 直观。 */
function exposureText(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)} s`;
  return `1/${Math.round(1000 / ms)} s`;
}

/** 机身：厂商 + 型号拼一条（两个都空就不显示这行） */
function cameraText(item: AssetItem): string | null {
  const text = [item.cameraMake, item.cameraModel].filter(Boolean).join(" ").trim();
  return text === "" ? null : text;
}

/**
 * 拍摄信息（EXIF 那一段）。
 *
 * 抽成独立组件是为了让 `AssetInfo` 能在**看图态把它换成预览 + 直方图**
 * （`.agents/memory/FUNCTION-BROWSE.md` §5.9）。tiles 态展示选中文件的完整 EXIF，内容过长时只滚动本区。
 */
function ExifSection(props: { item: AssetItem; file: FileExif | null }): JSX.Element {
  const rows = (): MetadataRow[] => {
    const item = props.item;
    const file = props.file;
    return [
      { label: t("browse.fieldCamera"), value: cameraText(item) },
      { label: t("browse.fieldLens"), value: file?.lens ?? item.lens },
      { label: t("browse.fieldFocal"), value: item.focalMm === null ? null : `${item.focalMm} mm` },
      { label: t("browse.fieldAperture"), value: item.fNumber === null ? null : `f/${item.fNumber}` },
      { label: t("browse.fieldExposure"), value: exposureText(item.exposureMs) },
      { label: t("browse.fieldIso"), value: item.iso === null ? null : `ISO ${item.iso}` },
      /*
       * 尺寸与 GPS **不在这里**（崔总 2026-11-03）：
       *   * 尺寸是「文件现在多大」，属于「文件基础信息」（与 flowinfo 同一个口径）；
       *   * GPS 只留「地理信息」一处 —— 以前这里读 `fileExif`、那里读 `assets`，
       *     同一件事两种来源，换显示变体时可能出现两行不一致。
       */
      { label: t("browse.exif.software"), value: file?.software ?? null },
      { label: t("browse.exif.datetimeRaw"), value: file?.datetimeRaw ?? null },
      { label: t("browse.exif.exposureBias"), value: file?.exposureBiasEv == null ? null : `${file.exposureBiasEv} EV` },
      { label: t("browse.exif.orientation"), value: file?.orientation == null ? null : String(file.orientation) },
    ];
  };
  return <section class="mb-5" data-browse-exif>
    <h3 class="mb-1.5 text-fs-3 font-semibold text-fg-2">{t("browse.exif")}</h3>
    {/*
      **二级滚动**（崔总 2026-12-09）：这一块嵌在右栏信息面板里，再画一条滚动条会把
      两条条挤在同一边、而且内层那条在列中间截断。换成 `bar="hint"`：
      无条、不占宽，能滚的方向 10px 淡出 + 8×5 三角（`fg-accent`），滚到头消失。
      规格见 `design/scroll-hint.md`。
    */}
    <ScrollBox bar="hint" class="max-h-96" data-browse-exif-scroll>
      <MetadataRows rows={rows()} labelWidth="compact" />
      <Show when={(props.file?.tags.length ?? 0) > 0}>
        <h4 class="mt-2 mb-1 text-fs-0 font-semibold text-fg-2">{t("browse.exif.allTags")}</h4>
        <MetadataRows rows={(props.file?.tags ?? []).map((tag) => ({label: tag.ifd + " · " + tag.tag, value: tag.value}))} />
      </Show>
    </ScrollBox>
  </section>;
}

/** 一张照片的标签行（右栏用）。 */
function AssetTags(props: { store: BrowseStore; item: AssetItem }): JSX.Element {
  const store = props.store;
  // 词典按需拉一次（幂等）
  createEffect(() => {
    void store.loadTags();
  });
  const tagIds = () => store.markings().get(props.item.id)?.tagIds ?? [];
  const nameOf = (id: number): string =>
    store.tags().find((tag) => tag.id === id)?.name ?? `#${id}`;

  return (
    <Show when={tagIds().length > 0}>
      <section class="mb-5" data-asset-tags="open">
        <h3 class="mb-1.5 text-fs-3 font-semibold text-fg-2">{t("browse.tagsSection")}</h3>
        <div class="flex flex-wrap gap-1">
          <For each={tagIds()}>
            {(id) => (
              <span class="rounded-ui bg-surface-track px-1.5 py-0.5 text-fs-1 text-fg-1">
                {nameOf(id)}
              </span>
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}

export function AssetInfo(props: AssetInfoProps) {
  const item = () => props.item;
  const readOnly = () => props.pending === true || !props.store.canWrite();
  const selectedIssueChoice = () => props.displayedIssueChoice ?? "latest";
  /**
   * 「文件基础信息」里的尺寸与 flowinfo 同源：**当前显示变体**的尺寸
   * （`lib/display-size.ts` 是唯一读口 —— 同一事实不允许两种表达）。
   */
  const displaySize = () => {
    const current = item();
    if (current === null) return null;
    const choice = selectedIssueChoice();
    return displaySizeOf(current, choice, issueOf(props.issueLibrary ?? null, choice));
  };

  /**
   * 创建日期：**文件在磁盘上被创建的时刻**（不是拍摄时间 —— 那个在「拍摄信息」里）。
   * 后端在文件系统不给出生时间时会退回 mtime（`asset_files.file_created_ms` 的 COALESCE）。
   */
  const createdText = (): string | null => {
    const ms = item()?.createdMs ?? null;
    return ms === null ? null : localDateTime(ms, null);
  };

  /**
   * 建议输入的候选 = **最近输入**（跟着人走，`lib/text-history.ts`）
   * ∪ **库内已有值**（跟着库走，`store.textValues`）。
   *
   * 一个字段一个 memo：上游是信号（历史、库内缓存 tick），改完文字后两边都会重算。
   */
  const authorSuggestions = createMemo(() =>
    mergeSuggestions(recentTextValues("author"), props.store.textValues("author"), TEXT_SUGGEST_LIMIT),
  );
  const descriptionSuggestions = createMemo(() =>
    // 描述不做库内统计（长且几乎不重复，后端也拒绝），只给最近输入
    mergeSuggestions(recentTextValues("description"), [], TEXT_SUGGEST_LIMIT),
  );
  const countrySuggestions = createMemo(() =>
    mergeSuggestions(recentTextValues("country"), props.store.textValues("country"), TEXT_SUGGEST_LIMIT),
  );
  const provinceSuggestions = createMemo(() =>
    mergeSuggestions(
      recentTextValues("provinceState"),
      props.store.textValues("provinceState", { country: item()?.country }),
      TEXT_SUGGEST_LIMIT,
    ),
  );
  const citySuggestions = createMemo(() =>
    mergeSuggestions(
      recentTextValues("city"),
      props.store.textValues("city", {
        country: item()?.country,
        provinceState: item()?.provinceState,
      }),
      TEXT_SUGGEST_LIMIT,
    ),
  );
  const sublocationSuggestions = createMemo(() =>
    mergeSuggestions(
      recentTextValues("sublocation"),
      props.store.textValues("sublocation", {
        country: item()?.country,
        provinceState: item()?.provinceState,
        city: item()?.city,
      }),
      TEXT_SUGGEST_LIMIT,
    ),
  );

  /*
   * 库内已有值按需拉一次（store 内部按「字段 + 上级地理维度」缓存）。
   * 地理字段的上级取**当前锚点已提交的值**：改了国家，省的候选下次就会按新国家收窄。
   */
  createEffect(() => {
    const it = item();
    if (it === null) return;
    void props.store.ensureTextValues("author");
    void props.store.ensureTextValues("country");
    void props.store.ensureTextValues("provinceState", { country: it.country });
    void props.store.ensureTextValues("city", {
      country: it.country,
      provinceState: it.provinceState,
    });
    void props.store.ensureTextValues("sublocation", {
      country: it.country,
      provinceState: it.provinceState,
      city: it.city,
    });
  });

  /**
   * 写一个文字字段：默认只改**锚点那张**；`batchCount` 有值 = 写到所选全部。
   *
   * 失败走 Toast（`AGENTS.md` §2.29）、右栏保持旧值（条目没被回填）；
   * 成功则右栏立即显示新值（`store.writeText` 就地回填，不等任何后台链路）。
   */
  const writeText = async (
    field: EditableTextField,
    value: string,
    batchCount?: number,
  ): Promise<void> => {
    try {
      const result = batchCount === undefined
        ? await props.store.setText(field, value)
        : await props.store.setTextForSelected(field, value);
      if (result === null) return;
      rememberTextValue(field, value);
      if (batchCount !== undefined) {
        props.toast?.show({
          tone: "success",
          message: t("browse.appliedToSelected").replace("{n}", String(batchCount)),
        });
      }
    } catch (error) {
      props.toast?.show({
        tone: "danger",
        message: t("browse.textSaveFailed").replace(
          "{message}",
          error instanceof Error ? error.message : String(error),
        ),
      });
    }
  };

  /** 多选时给字段一颗「应用到所选 N 张」；单选不给（应用=改它自己，无意义）。 */
  const batchApplier = (
    field: EditableTextField,
  ): { count: number; run: (value: string) => void } | null => {
    const count = props.store.selection().ids.size;
    if (count <= 1) return null;
    return { count, run: (value) => void writeText(field, value, count) };
  };

  /** 「按 GPS 填入地点」：只有在有坐标、且三项里有空的时候才给入口。 */
  const [geoBusy, setGeoBusy] = createSignal(false);
  const geoFillable = (): boolean => {
    const it = item();
    const blank = (value: string | null): boolean => value === null || value.trim() === "";
    return (
      it !== null &&
      it.gpsLat !== null &&
      it.gpsLon !== null &&
      (blank(it.country) || blank(it.provinceState) || blank(it.city))
    );
  };
  const fillGeoFromGps = async (): Promise<void> => {
    const it = item();
    if (it === null || it.gpsLat === null || it.gpsLon === null || geoBusy()) return;
    setGeoBusy(true);
    try {
      const place = await geoReverse(it.gpsLat, it.gpsLon, locale());
      if (place === null) {
        props.toast?.show({ tone: "info", message: t("browse.geoFillMiss") });
        return;
      }
      // 查表是异步的：期间用户可能已经切到另一张照片，或这张的 GPS 已变。
      // 不能把旧坐标查到的地名写进新照片（`applyGeo` 默认作用在当前锚点）。
      const current = item();
      if (
        current?.id !== it.id ||
        current.gpsLat !== it.gpsLat ||
        current.gpsLon !== it.gpsLon
      ) {
        return;
      }
      const result = await props.store.applyGeo({
        country: place.country,
        provinceState: place.province,
        city: place.city,
      });
      if (result === null) return;
      for (const [field, value] of [
        ["country", place.country],
        ["provinceState", place.province],
        ["city", place.city],
      ] as const) {
        if (value !== null) rememberTextValue(field, value);
      }
      props.toast?.show({
        tone: "success",
        message: t("browse.geoFilled").replace(
          "{place}",
          [place.province, place.city, place.country].filter(Boolean).join(" · "),
        ),
      });
    } catch (error) {
      props.toast?.show({
        tone: "danger",
        message: t("browse.textSaveFailed").replace(
          "{message}",
          error instanceof Error ? error.message : String(error),
        ),
      });
    } finally {
      setGeoBusy(false);
    }
  };

  return (
    /*
     * 右栏信息面板的**滚动容器**：
     *   * `scroll-y-reserved` → 滚动条落在预留空间里（`.agents/memory/DESIGN.md` §8.9）；
     *   * 横向 padding 走**密度令牌**（人类 2026-09-23：宽松档下 browse 右列
     *     以前写死 `p-2`、两档一个样 —— 「这宽松了个啥」）；
     *   * 滚动侧（右）用 `--panel-pad-scroll`，比左侧小 4px：滚动条自己占的是
     *     padding **外面**那一层，所以这里只需留一道窄空隙。
     */
    <div
      aria-busy={props.pending === true}
      data-browse-info
      class={[
        "scroll-y-reserved min-h-0 flex-1 pl-panel-pad pr-panel-pad-scroll py-panel-pad",
        props.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <Show
        when={item() !== null}
        fallback={<p class="p-2 text-fs-2 text-fg-3">{t("browse.noSelection")}</p>}
      >
        {/*
          看图态：拍摄信息**让位**给预览 + 直方图（`.agents/memory/FUNCTION-BROWSE.md` §5.9）——
          看片时关心的是「这块亮不亮」而不是「光圈多少」；退出看图就换回来。
          文件信息两块都不动（它下面还在）。
        */}
        <Show when={props.issueLibrary}>
          {(library) => <section class="mb-5" data-browse-issue-choice>
            <h3 class="mb-1.5 text-fs-3 font-semibold text-fg-2">{t("browse.issueDisplay")}</h3>
            <select class="h-row-h w-full rounded-ui bg-surface-track px-2 text-fs-2 text-fg-1"
              aria-label={t("browse.issueDisplay")} disabled={props.issueBusy === true || props.pending === true}
              value={selectedIssueChoice()}
              onChange={(event) => props.onSelectIssue?.(event.currentTarget.value)}>
              <option value="latest">{t("editor.issue.latest")}</option>
              <Show when={!item()!.isRaw}><option value="sooc">{t("editor.issue.sooc")}</option></Show>
              <Show when={item()!.isRaw || item()!.hasRaw}><option value="raw">{t("editor.base.raw")}</option></Show>
              <For each={library().issues}>{(issue) =>
                <option value={`issue:${issue.id}`}>{issue.name} · {issue.sourceBase.toUpperCase()}</option>
              }</For>
            </select>
            <Show when={props.issueError}><p class="mt-1 text-fs-0 text-danger">{props.issueError}</p></Show>
          </section>}
        </Show>
        <Show when={props.viewer} fallback={<ExifSection item={item()!} file={props.fileExif ?? null} />}>
          {(store) => (
            <ViewerReadout store={store()} showVisibleBox={props.comparing !== true} histogram={props.displayHistogram} />
          )}
        </Show>

        {/*
          标签（人类 2026-09-19：右栏原先完全没展示标签）。
          名字来自 store 的词典（`tags()`），id 来自这张照片的标记（`markings()`）——
          词典没拉到就退回 `#id`，不装作没有标签。
        */}


        <AssetTags store={props.store} item={item()!} />

        {/*
          文件基础信息（人类 2026-09-19 的右栏规格，顺序照抄）：
          文件名 / 创建日期 / 所在路径 / 所属库 / 作者（可编辑）/ Description（可编辑）。
        */}
        <section class="mb-5" data-asset-file-info="open">
          <h3 class="mb-1.5 text-fs-3 font-semibold text-fg-2">{t("browse.fileBasicInfo")}</h3>
          <div class="flex flex-col gap-1.5">
            <Field label={t("browse.fieldFileName")} value={item()!.fileName} />
            <Field label={t("browse.fieldCreatedAt")} value={createdText()} />
            <Field label={t("browse.fieldPath")} value={item()!.relPath} />
            {/* 回收站里的照片：告诉用户它原来在哪（`specs/library-recycle-bin.md` §4.3） */}
            <Show when={item()!.recycledFrom !== null}>
              <Field label={t("browse.recycleOriginalPath")} value={item()!.recycledFrom} />
            </Show>
            <Field label={t("browse.fieldRepository")} value={props.repositoryName ?? null} />
            {/*
              尺寸归位（崔总 2026-11-03）：它是「文件现在多大」，属于「文件基础信息」，
              与 flowinfo 同一个口径（`lib/display-size.ts` = 当前显示变体的尺寸）。
            */}
            <Field
              label={t("browse.fieldSize")}
              value={displaySize() === null ? null : `${displaySize()!.width} × ${displaySize()!.height}`}
            />
            <EditableField
              disabled={readOnly()}
              label={t("browse.fieldAuthor")}
              value={item()!.author}
              placeholder={t("browse.fieldEmpty")}
              suggestions={authorSuggestions()}
              maxLength={TEXT_FIELD_MAX_CHARS}
              applyToSelected={batchApplier("author")}
              onCommit={(value) => void writeText("author", value)}
            />
            <DescriptionField
              disabled={readOnly()}
              label={t("browse.fieldDescription")}
              value={item()!.description}
              placeholder={t("browse.fieldEmpty")}
              suggestions={descriptionSuggestions()}
              maxLength={TEXT_FIELD_MAX_CHARS}
              applyToSelected={batchApplier("description")}
              onCommit={(value) => void writeText("description", value)}
            />
            <Show when={item()!.missing}>
              <p class="text-fs-2 text-danger">{t("browse.missingFile")}</p>
            </Show>
          </div>
        </section>

        {/*
          地理信息：**GPS 是从文件读的**（EXIF，导入时写库，不可编辑；只读展示 + 复制 + 地图）；
          下面四项是人写的（可编辑，建议值来自最近输入与库内已有值，逐级收窄）。
        */}
        <section class="mb-5" data-asset-geo="open">
          <h3 class="mb-1.5 text-fs-3 font-semibold text-fg-2">{t("browse.geoInfo")}</h3>
          <div class="flex flex-col gap-1.5">
            <GpsField label={t("browse.fieldGps")} lat={item()!.gpsLat} lon={item()!.gpsLon} />
            <Show when={geoFillable()}>
              <div class="flex justify-end">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={readOnly() || geoBusy()}
                  onClick={() => void fillGeoFromGps()}
                >
                  {geoBusy() ? t("browse.geoFillBusy") : t("browse.geoFill")}
                </Button>
              </div>
            </Show>
            <EditableField
              disabled={readOnly()}
              label={t("browse.fieldCountry")}
              value={item()!.country}
              placeholder={t("browse.fieldEmpty")}
              suggestions={countrySuggestions()}
              maxLength={TEXT_FIELD_MAX_CHARS}
              applyToSelected={batchApplier("country")}
              onCommit={(value) => void writeText("country", value)}
            />
            <EditableField
              disabled={readOnly()}
              label={t("browse.fieldProvince")}
              value={item()!.provinceState}
              placeholder={t("browse.fieldEmpty")}
              suggestions={provinceSuggestions()}
              maxLength={TEXT_FIELD_MAX_CHARS}
              applyToSelected={batchApplier("provinceState")}
              onCommit={(value) => void writeText("provinceState", value)}
            />
            <EditableField
              disabled={readOnly()}
              label={t("browse.fieldCity")}
              value={item()!.city}
              placeholder={t("browse.fieldEmpty")}
              suggestions={citySuggestions()}
              maxLength={TEXT_FIELD_MAX_CHARS}
              applyToSelected={batchApplier("city")}
              onCommit={(value) => void writeText("city", value)}
            />
            <EditableField
              disabled={readOnly()}
              label={t("browse.fieldSublocation")}
              value={item()!.sublocation}
              placeholder={t("browse.fieldEmpty")}
              suggestions={sublocationSuggestions()}
              maxLength={TEXT_FIELD_MAX_CHARS}
              applyToSelected={batchApplier("sublocation")}
              onCommit={(value) => void writeText("sublocation", value)}
            />
          </div>
        </section>
      </Show>
    </div>
  );
}
