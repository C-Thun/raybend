/** 跨库标签/桶的 tiles 数据适配；照片身份始终带库 ID。 */
import { createSignal } from "solid-js";
import { organizationAssets, timelineForBucket, timelineForTag } from "../../api/organization.ts";
import { flagsGet } from "../../api/browse.ts";
import type { AssetItem, BrowseFilter, RepositoryView } from "../../api/types.ts";
import type { TilesSource, GridItem } from "../../components/ui/tiles/source.ts";
import type { RowSlice } from "../../components/ui/tiles/rows.ts";
import type { ThumbEntry } from "../../components/ui/thumb-queue.ts";
import { clampDisplayAspect } from "../../lib/tile-flow.ts";
import { displaySizeOf } from "../../lib/display-size.ts";
import { joinPath } from "../../lib/paths.ts";
import { groupByTime, type TimeGrouping } from "../../lib/time-group.ts";
import { DEFAULT_GAP_MINUTES } from "./grid-source.ts";
import { applySelection, clearSelection, EMPTY_SELECTION, focusSelection, pruneSelection, selectAll, toggleGroupSelection, type SelectionState } from "../../lib/selection.ts";
import type { TileInfoMode } from "../../lib/display-prefs.ts";
import type { OrganizationSelection } from "./OrganizationPanel.tsx";

export interface OrganizationEntry {
  repositoryId: string;
  assetId: number;
  takenAt: number | null;
  relPath: string | null;
}

/** 显示序：平铺时就是数据序；「按时间」时是分组后的顺序 + 片。 */
interface DisplayOrder {
  ids: readonly string[];
  dataIndexOf: ReadonlyMap<string, number>;
  slices: readonly RowSlice[] | undefined;
}

export const organizationPhotoId = (repo: string, assetId: number): string => JSON.stringify([repo, assetId]);

export function createOrganizationSource(deps: {
  repositories: () => readonly RepositoryView[];
  thumbs: { get(path: string): ThumbEntry; request(path: string): void };
  tileStep: () => number;
  setTileStep: (step: number) => void;
  commitTileStep: () => void;
  infoMode: () => TileInfoMode;
  /** 「按时间」开关（组织视图自己的那一份，与浏览目录的偏好分开）。 */
  grouped: () => boolean;
  filter: () => BrowseFilter;
  onPartialFailure?: (repositoryIds: string[]) => void;
  api?: {
    tagTimeline: typeof timelineForTag;
    bucketTimeline: typeof timelineForBucket;
    assets: typeof organizationAssets;
    flags: typeof flagsGet;
  };
}) {
  const api = deps.api ?? { tagTimeline: timelineForTag, bucketTimeline: timelineForBucket,
    assets: organizationAssets, flags: flagsGet };
  const [entries, setEntries] = createSignal<readonly OrganizationEntry[]>([]);
  const [entriesById, setEntriesById] = createSignal<ReadonlyMap<string, OrganizationEntry>>(new Map());
  const [items, setItems] = createSignal<ReadonlyMap<string, AssetItem>>(new Map());
  const [selection, setSelection] = createSignal<SelectionState>(EMPTY_SELECTION);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [scope, setScope] = createSignal("");
  let selectionScope = "";
  let generation = 0;
  let lastFailedRepositories = "";
  const reportedHydrationFailures = new Set<string>();
  const inFlight = new Set<string>();
  let pending = new Map<string, Set<number>>();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  function entryById(id: string): OrganizationEntry | undefined {
    return entriesById().get(id);
  }
  function itemById(id: string): AssetItem | null { return items().get(id) ?? null; }
  function absolute(entry: OrganizationEntry, item: AssetItem): string | null {
    const root = deps.repositories().find((repo) => repo.id === entry.repositoryId && repo.online)?.root;
    return root ? joinPath(root, item.relPath) : null;
  }
  function gridItem(id: string): GridItem | null {
    const entry = entryById(id), item = itemById(id);
    if (!entry || !item) return null;
    const path = absolute(entry, item);
    if (!path) return null;
    const stored = displaySizeOf(item, undefined, undefined);
    return {
      id, path, fileName: item.fileName, ext: item.ext,
      aspect: clampDisplayAspect(stored?.width ?? 0, stored?.height ?? 0),
      isRaw: item.isRaw, hasRaw: item.hasRaw, issueCount: item.issueCount,
      edited: item.edited, missing: item.missing,
      marks: { rating: item.rating, colorLabel: item.colorLabel, likeState: item.likeState,
        flag: null, locked: item.lockLevel > 0 },
    };
  }

  async function load(target: OrganizationSelection): Promise<void> {
    const mine = ++generation;
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = null; pending = new Map(); inFlight.clear();
    reportedHydrationFailures.clear();
    const online = deps.repositories().filter((repo) => repo.online && repo.root !== null);
    const filter = deps.filter();
    const nextScope = JSON.stringify([target, online.map((repo) => [repo.id, repo.connection?.generation])]);
    if (selectionScope !== nextScope) setSelection(EMPTY_SELECTION);
    selectionScope = nextScope;
    setScope(nextScope);
    setEntries([]); setEntriesById(new Map()); setItems(new Map()); setError(null);
    if (target?.kind !== "tag" && target?.kind !== "bucket") return;
    setLoading(true);
    try {
      const settled = await Promise.allSettled(online.map(async (repo): Promise<OrganizationEntry[]> => {
        const localFilter: BrowseFilter = filter.flag ? { ...filter, flag: { ...filter.flag, ids: [] } } : filter;
        if (filter.flag) {
          const flags = await api.flags(repo.id);
          localFilter.flag = { mode: filter.flag.mode, ids: filter.flag.mode === "pick" ? flags.picks :
            filter.flag.mode === "reject" ? flags.rejects : [...flags.picks, ...flags.rejects] };
        }
        if (target.kind === "tag") {
          const timeline = await api.tagTimeline(repo.id, target.key, localFilter);
          return timeline.entries.map((entry) => ({ repositoryId: repo.id, assetId: entry.id,
            takenAt: entry.takenAt, relPath: entry.relPath }));
        }
        const timeline = await api.bucketTimeline(target.id, repo.id, localFilter);
        return timeline.entries.map((entry) => ({ repositoryId: repo.id, assetId: entry.id,
          takenAt: entry.takenAt, relPath: entry.relPath }));
      }));
      if (mine !== generation) return;
      const failed = settled.flatMap((result, index) => result.status === "rejected" ? [online[index].id] : []);
      const failureKey = [...failed].sort().join("\u0000");
      if (failureKey !== lastFailedRepositories) {
        lastFailedRepositories = failureKey;
        if (failed.length > 0) deps.onPartialFailure?.(failed);
      }
      const chunks = settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      if (chunks.length === 0 && failed.length > 0) {
        const reason = settled.find((result) => result.status === "rejected");
        setError(reason?.status === "rejected" ? String(reason.reason) : "");
        return;
      }
      const ordered = chunks.flat().sort((a, b) => (b.takenAt ?? 0) - (a.takenAt ?? 0) ||
        a.repositoryId.localeCompare(b.repositoryId) || a.assetId - b.assetId);
      setEntries(ordered);
      const ids = ordered.map((entry) => organizationPhotoId(entry.repositoryId, entry.assetId));
      setEntriesById(new Map(ordered.map((entry, index) => [ids[index], entry])));
      setSelection((before) => pruneSelection(before, ids));
    } catch (reason) { if (mine === generation) setError(String(reason)); }
    finally { if (mine === generation) setLoading(false); }
  }

  async function flushPending(): Promise<void> {
    flushTimer = null;
    const mine = generation;
    const byRepo = pending;
    pending = new Map();
    for (const [repositoryId, ids] of byRepo) {
      const all = [...ids];
      for (let index = 0; index < all.length; index += 500) {
        const batch = all.slice(index, index + 500);
        try {
          const loaded = await api.assets(repositoryId, batch);
          if (mine !== generation) return;
          setItems((before) => {
            const next = new Map(before);
            for (const item of loaded) next.set(organizationPhotoId(repositoryId, item.id), item);
            return next;
          });
          if (loaded.length > 0) setError(null);
        } catch (reason) {
          if (mine === generation) {
            if (!reportedHydrationFailures.has(repositoryId)) {
              reportedHydrationFailures.add(repositoryId);
              deps.onPartialFailure?.([repositoryId]);
            }
            if (items().size === 0) setError(String(reason));
          }
        }
        finally { if (mine === generation) for (const id of batch) inFlight.delete(organizationPhotoId(repositoryId, id)); }
      }
    }
  }

  function ensureRange(start: number, end: number): void {
    const ids = order().ids;
    for (let index = Math.max(0, start); index < Math.min(end, ids.length); index += 1) {
      const entry = entryById(ids[index]);
      if (!entry) continue;
      const key = organizationPhotoId(entry.repositoryId, entry.assetId);
      if (items().has(key) || inFlight.has(key)) continue;
      inFlight.add(key);
      const pendingIds = pending.get(entry.repositoryId) ?? new Set<number>();
      pendingIds.add(entry.assetId);
      pending.set(entry.repositoryId, pendingIds);
    }
    if (pending.size > 0 && flushTimer === null) flushTimer = setTimeout(() => { void flushPending(); }, 0);
  }

  function ensureSelected(): void {
    for (const id of selection().ids) {
      const entry = entryById(id);
      if (!entry || items().has(id) || inFlight.has(id)) continue;
      inFlight.add(id);
      const ids = pending.get(entry.repositoryId) ?? new Set<number>();
      ids.add(entry.assetId);
      pending.set(entry.repositoryId, ids);
    }
    if (pending.size > 0 && flushTimer === null) flushTimer = setTimeout(() => { void flushPending(); }, 0);
  }

  /**
   * 显示序：平铺时就是数据序；「按时间」时是 `groupByTime` 分组后的顺序 + 片。
   *
   * 按**数组身份 + 开关**缓存（与浏览侧 `grid-source.ts` 同一套理由）：网格每帧都读它，
   * 重算很廉价但必须稳定；开关不进缓存键的话「按了没反应」。
   */
  let cachedFor: readonly OrganizationEntry[] | null = null;
  let cachedByTime: boolean | null = null;
  let cached: DisplayOrder = { ids: [], dataIndexOf: new Map(), slices: undefined };

  function order(): DisplayOrder {
    const list = entries();
    const byTime = deps.grouped();
    if (list === cachedFor && byTime === cachedByTime) return cached;

    const dataIndexOf = new Map<string, number>();
    list.forEach((entry, index) => dataIndexOf.set(organizationPhotoId(entry.repositoryId, entry.assetId), index));

    const grouping: TimeGrouping | undefined = byTime
      ? groupByTime(
          list.map((entry) => ({
            id: organizationPhotoId(entry.repositoryId, entry.assetId),
            takenAtMs: entry.takenAt,
            // 组织视图的条目没带时区偏移（`AssetItem` 补齐后才有）—— `undefined` 让
            // `groupByTime` 退回本机时区，与浏览侧「还没取回来」的口径一致。
            offsetMinutes: itemById(organizationPhotoId(entry.repositoryId, entry.assetId))?.takenAtOffsetMin,
            name: entry.relPath ?? undefined,
          })),
          { gapMinutes: DEFAULT_GAP_MINUTES },
        )
      : undefined;

    if (grouping === undefined) {
      cachedFor = list;
      cachedByTime = byTime;
      cached = { ids: list.map((entry) => organizationPhotoId(entry.repositoryId, entry.assetId)), dataIndexOf, slices: undefined };
      return cached;
    }

    const ids: string[] = [];
    const slices: RowSlice[] = [];
    for (const day of grouping.days) {
      const dayStart = ids.length;
      const dayCount = day.slices.reduce((total, slice) => total + slice.photoIds.length, 0);
      for (const [index, slice] of day.slices.entries()) {
        if (slice.photoIds.length === 0) continue;
        slices.push({
          start: ids.length,
          count: slice.photoIds.length,
          dayId: day.id,
          dayStart,
          dayCount,
          startMs: slice.startMs,
          endMs: slice.endMs,
          offsetMinutes: slice.offsetMinutes,
          unknown: false,
          id: `${day.id}#${index}`,
        });
        ids.push(...slice.photoIds);
      }
    }
    if (grouping.unknown !== null && grouping.unknown.photoIds.length > 0) {
      const start = ids.length;
      slices.push({
        start,
        count: grouping.unknown.photoIds.length,
        dayId: "unknown",
        dayStart: start,
        dayCount: grouping.unknown.photoIds.length,
        startMs: null,
        endMs: null,
        offsetMinutes: null,
        unknown: true,
        id: "unknown",
      });
      ids.push(...grouping.unknown.photoIds);
    }
    // 兜底：分组理论上覆盖全部，真漏了也别让格子消失。
    if (ids.length < list.length) {
      const seen = new Set(ids);
      for (const entry of list) {
        const id = organizationPhotoId(entry.repositoryId, entry.assetId);
        if (!seen.has(id)) ids.push(id);
      }
    }

    cachedFor = list;
    cachedByTime = byTime;
    cached = { ids, dataIndexOf, slices };
    return cached;
  }

  const source: TilesSource = {
    count: () => order().ids.length,
    idAt: (index) => order().ids[index] ?? null,
    itemAt: (index) => { const id = order().ids[index]; return id ? gridItem(id) : null; },
    itemById: gridItem,
    ensureRange,
    aspectOf: (id) => { const item = itemById(id); const stored = item === null ? null : displaySizeOf(item, undefined, undefined); return clampDisplayAspect(stored?.width ?? 0, stored?.height ?? 0); },
    naturalOf: (id) => { const item = itemById(id); return item === null ? null : displaySizeOf(item, undefined, undefined); },
    ensureNatural: () => {},
    slices: () => order().slices,
    status: () => error() ? "error" : loading() ? "loading" : "ready",
    error,
    reload: () => {},
    scopeKey: scope,
    selection: () => selection(),
    select: (id, mode) => setSelection((before) => applySelection(before, order().ids, id, mode)),
    setAnchor: (id) => setSelection((before) => focusSelection(before, id)),
    selectGroupRange: (start, count) => setSelection((before) => toggleGroupSelection(before, order().ids.slice(start, start + count))),
    clearSelection: () => setSelection(clearSelection()),
    infoMode: deps.infoMode,
    tileStep: deps.tileStep,
    setTileStep: deps.setTileStep,
    commitTileStep: deps.commitTileStep,
    thumb: deps.thumbs.get,
    requestThumb: deps.thumbs.request,
  };
  return { source, load, selection, entryById, itemById, entries, error, ensureSelected,
    selectAll: () => setSelection(selectAll(order().ids)),
    clearSelection: () => setSelection(clearSelection()),
  };
}
