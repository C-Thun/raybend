/**
 * 浏览工作流的命令封装（M2-W1）。
 *
 * 与 `db.ts` / `import.ts` 同一套纪律：**命令名只出现在这一层**、浏览器里降级、
 * 错误照原样抛。`src/features/browse/` 的 store 依赖本模块的接口类型，
 * 测试里换成假实现即可（不需要 Tauri）。
 *
 * 参数形状见 `src-tauri/src/browse.rs`（serde 用 camelCase；标记动作靠 `kind` 标签区分）。
 */

import { isTauriRuntime } from "./tauri-env.ts";
import type {
  BrowseFacets,
  BrowseQuery,
  BrowseTimeline,
  BrowseWindow,
  EditableTextField,
  FlagsView,
  GeoPlace,
  MarkAction,
  MarkResult,
  MarkingItem,
  PurgeResult,
  RecycleResult,
  RecycleSummaryView,
  RestoreResult,
  Tag,
  TagStats,
  TextValueCount,
} from "./types.ts";

let coreModule: Promise<typeof import("@tauri-apps/api/core")> | undefined;

function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  coreModule ??= import("@tauri-apps/api/core");
  return coreModule.then((core) => core.invoke<T>(cmd, args));
}

/** 同属浏览业务的相片整理 API 复用此 IPC 入口。 */
export { call as invokeBrowseCommand };

/** 浏览器里没有后端 —— 返回空结果，界面自然显示空态（不抛错、不影响预览）。 */
const NO_BACKEND_WINDOW: BrowseWindow = { total: 0, offset: 0, items: [] };
const NO_BACKEND_TIMELINE: BrowseTimeline = { total: 0, entries: [] };
const NO_BACKEND_FACETS: BrowseFacets = {
  ratings: [],
  colors: [],
  likes: [],
  locks: [],
};
const NO_BACKEND_FLAGS: FlagsView = { total: 0, picks: [], rejects: [] };
const NO_BACKEND_MARK: MarkResult = {
  changed: 0,
  skippedLocked: [],
  undoLabel: null,
  redoLabel: null,
  canUndo: false,
  canRedo: false,
};
const NO_BACKEND_RECYCLE: RecycleResult = {
  moved: 0,
  blockedLocked: [],
  alreadyGone: 0,
  failed: [],
};
const NO_BACKEND_RESTORE: RestoreResult = { restored: 0, renamed: 0, failed: [] };
const NO_BACKEND_PURGE: PurgeResult = { purged: 0, failed: [] };
const NO_BACKEND_RECYCLE_SUMMARY: RecycleSummaryView = { count: 0, bytes: 0 };

/** 取一页照片（虚拟网格的可视窗口）。 */
export async function browsePage(
  query: BrowseQuery,
  offset: number,
  limit: number,
): Promise<BrowseWindow> {
  if (!isTauriRuntime()) return NO_BACKEND_WINDOW;
  return call<BrowseWindow>("browse_page", { query, offset, limit });
}

/** 取时间线（顺序 + 拍摄时间；分组与键盘导航要用）。 */
export async function browseTimeline(
  query: BrowseQuery,
  limit = 0,
): Promise<BrowseTimeline> {
  if (!isTauriRuntime()) return NO_BACKEND_TIMELINE;
  return call<BrowseTimeline>("browse_timeline", { query, limit });
}

/** 取各取值的分布（筛选面板）。 */
export async function browseFacets(query: BrowseQuery): Promise<BrowseFacets> {
  if (!isTauriRuntime()) return NO_BACKEND_FACETS;
  return call<BrowseFacets>("browse_facets", { query });
}

/** 读一组照片当前的标记（三态控件的输入）。 */
export async function browseMarkings(
  repositoryId: string,
  ids: readonly number[],
): Promise<MarkingItem[]> {
  if (!isTauriRuntime()) return [];
  return call<MarkingItem[]>("browse_markings", {
    repositoryId,
    ids: [...ids],
  });
}

/** 按坐标找最近的城市（离线，随应用发布的城市表）。`null` = 坐标非法/没有数据。 */
export async function geoReverse(
  lat: number,
  lon: number,
  locale: string,
): Promise<GeoPlace | null> {
  if (!isTauriRuntime()) return null;
  return call<GeoPlace | null>("geo_reverse", { lat, lon, locale });
}

/** 读某个文字字段在库里已有的取值（右栏建议输入的「库内已有值」）。
 *
 * 只服务作者与地理四项：描述长且几乎不重复，候选只来自最近输入（后端会拒绝 `description`）。
 * 地理字段逐级过滤：给「市」时带上国家/省，给「具体地点」时带上国家/省/市。
 */
export async function browseTextValues(
  repositoryId: string,
  field: EditableTextField,
  parents: { country?: string | null; provinceState?: string | null; city?: string | null } = {},
): Promise<TextValueCount[]> {
  if (!isTauriRuntime()) return [];
  return call<TextValueCount[]>("browse_text_values", {
    repositoryId,
    field,
    country: parents.country ?? null,
    provinceState: parents.provinceState ?? null,
    city: parents.city ?? null,
  });
}

/** 打标记 / 改标签（会进后端的撤销栈）。 */
export async function browseMark(
  repositoryId: string,
  ids: readonly number[],
  action: MarkAction,
): Promise<MarkResult> {
  if (!isTauriRuntime()) return NO_BACKEND_MARK;
  return call<MarkResult>("browse_mark", {
    repositoryId,
    ids: [...ids],
    action,
  });
}

/** 撤销一步。 */
/**
 * 搜索标签（全局词典，`app.db`）。
 *
 * `query` 空/缺省 → 按使用次数列出一批常用的（弹窗一打开就有东西可点）。
 */
export async function tagList(query = "", limit = 50): Promise<Tag[]> {
  if (!isTauriRuntime()) return [];
  return call<Tag[]>("tag_list", { query, limit });
}

/** 词典全量：只给「名字解析」用（避免低频标签因限额退化成 `#id`）。 */
export async function tagListAll(): Promise<Tag[]> {
  if (!isTauriRuntime()) return [];
  return call<Tag[]>("tag_list_all");
}

export async function tagStats(): Promise<TagStats | null> {
  if (!isTauriRuntime()) return null;
  return call<TagStats>("tag_stats");
}

/** 清掉未使用标签（use_count = 0），腾出 5000 名额。返回删除条数。 */
export async function tagPruneUnused(): Promise<number> {
  if (!isTauriRuntime()) return 0;
  return call<number>("tag_prune_unused");
}

/** 改名 / 合并的结果：同名先回冲突，确认后带 merge=true 重发才合并。 */
export type TagRenameOutcome =
  | { status: "conflicted"; id: number; name: string }
  | { status: "renamed"; name: string; merged: boolean; pending: string[] };

/**
 * 改标签名。
 *
 * 目标名已存在时后端不改任何东西，只回 `conflicted`；前端问过「是否合并」之后
 * 用 `merge=true` 再调一次，才是真的合并（崔总 2026-11-17 定的交互）。
 */
export async function tagRename(
  id: number,
  name: string,
  merge = false,
): Promise<TagRenameOutcome> {
  return call<TagRenameOutcome>("tag_rename", { id, name, merge });
}

/** 建标签（同名幂等：已有就返回已有的那条）。 */
export async function tagEnsure(name: string): Promise<Tag | null> {
  if (!isTauriRuntime()) return null;
  return call<Tag>("tag_ensure", { name });
}

/** 一批同类样本（计数 + 前几个样例）。 */
export interface UnloadedSample<T> { count: number; samples: T[] }

export interface RepositoryUnloaded {
  repositoryId: string;
  name: string;
  /** 照片上有效、但词典里没有的文字。 */
  unloadedTerms: UnloadedSample<string>;
  /** 有数字关联、`tag_terms` 没映射的 tag id。 */
  unnamedTagIds: UnloadedSample<number>;
}

export interface TagUnloaded {
  atLimit: boolean;
  total: number;
  limit: number;
  repositories: RepositoryUnloaded[];
}

/**
 * 「部分标签未载入」的只读快照。
 *
 * 只看**已经打开**的库（后端不挂载任何库），所以启动 / 挂载 / 卸载后都可以放心调。
 * 非空说明：有些标签在照片上有效却不在词典里（词典满额，或关联缺名字），
 * 这些照片的导出与 sidecar 写出可能被跳过。
 */
export async function tagUnloaded(repositoryIds: readonly string[]): Promise<TagUnloaded> {
  if (!isTauriRuntime()) return { atLimit: false, total: 0, limit: 5000, repositories: [] };
  return call<TagUnloaded>("tag_unloaded", { repositoryIds: [...repositoryIds] });
}

export async function browseUndo(repositoryId: string): Promise<MarkResult> {
  if (!isTauriRuntime()) return NO_BACKEND_MARK;
  return call<MarkResult>("browse_undo", { repositoryId });
}

/** 重做一步。 */
export async function browseRedo(repositoryId: string): Promise<MarkResult> {
  if (!isTauriRuntime()) return NO_BACKEND_MARK;
  return call<MarkResult>("browse_redo", { repositoryId });
}

/** 删除（移入库内回收站；`specs/library-recycle-bin.md`）。 */
export async function browseDelete(
  repositoryId: string,
  ids: readonly number[],
): Promise<RecycleResult> {
  if (!isTauriRuntime()) {
    // 诊断（生产也打）：非 Tauri 运行时（浏览器里开页面）后端调用全部返回空结果 ——
    // 「点了没反应」的一种成因就是它，日志把这种情形显式说出来。
    console.debug("[recycle] browse_delete skipped: not in Tauri runtime");
    return NO_BACKEND_RECYCLE;
  }
  console.debug("[recycle] invoke browse_delete", { repositoryId, ids: [...ids] });
  const result = await call<RecycleResult>("browse_delete", {
    repositoryId,
    ids: [...ids],
  });
  console.debug("[recycle] browse_delete ->", result);
  return result;
}

/** 还原回收站里选中的照片（回原位；同名自动加 `_01` 后缀）。 */
export async function browseRecycleRestore(
  repositoryId: string,
  ids: readonly number[],
): Promise<RestoreResult> {
  if (!isTauriRuntime()) return NO_BACKEND_RESTORE;
  return call<RestoreResult>("browse_recycle_restore", {
    repositoryId,
    ids: [...ids],
  });
}

/** 真删回收站里选中的照片（**永久**；界面上只有拖动一条路）。 */
export async function browseRecyclePurge(
  repositoryId: string,
  ids: readonly number[],
): Promise<PurgeResult> {
  if (!isTauriRuntime()) return NO_BACKEND_PURGE;
  return call<PurgeResult>("browse_recycle_purge", {
    repositoryId,
    ids: [...ids],
  });
}

/** 清空回收站（**永久**删除全部；强确认在界面侧）。 */
export async function browseRecycleEmpty(repositoryId: string): Promise<PurgeResult> {
  if (!isTauriRuntime()) return NO_BACKEND_PURGE;
  return call<PurgeResult>("browse_recycle_empty", { repositoryId });
}

/** 回收站概况（入口行「有内容才出现」+ 数量/占用）。 */
export async function browseRecycleSummary(repositoryId: string): Promise<RecycleSummaryView> {
  if (!isTauriRuntime()) return NO_BACKEND_RECYCLE_SUMMARY;
  return call<RecycleSummaryView>("browse_recycle_summary", { repositoryId });
}

/** 当前库的旗标快照。 */
export async function flagsGet(repositoryId: string): Promise<FlagsView> {
  if (!isTauriRuntime()) return NO_BACKEND_FLAGS;
  return call<FlagsView>("flags_get", { repositoryId });
}

/** 打 / 清旗标（`flag = null` = 清掉这些照片的旗标）。 */
export async function flagsSet(
  repositoryId: string,
  ids: readonly number[],
  flag: "pick" | "reject" | null,
): Promise<FlagsView> {
  if (!isTauriRuntime()) return NO_BACKEND_FLAGS;
  return call<FlagsView>("flags_set", {
    repositoryId,
    ids: [...ids],
    flag,
  });
}

/** 清空**所有**旗标（跨库；调用方要先确认）。 */
export async function flagsClear(repositoryId: string): Promise<FlagsView> {
  if (!isTauriRuntime()) return NO_BACKEND_FLAGS;
  return call<FlagsView>("flags_clear", { repositoryId });
}
