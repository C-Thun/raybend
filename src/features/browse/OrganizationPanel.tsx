/** 浏览左栏的标签/相片桶面板；库目录仍由原 BrowseLeftColumn 渲染。 */

import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import { IconBan, IconDots, IconFolder, IconLock, IconPencil, IconPhoto, IconPlus, IconSearch, IconSparkles, IconTag } from "@tabler/icons-solidjs";

import type { RepositoryView, Tag } from "../../api/types.ts";
import type { PhotoBucket } from "../../api/organization.ts";
import { directoriesForTag, directoryTagCounts, listPhotoBuckets, pinPhotoBucket, deletePhotoBucket, pausePhotoBucket, prunePhotoBucketMembers, renamePhotoBucket, setDirectoryTag, syncPhotoTags } from "../../api/organization.ts";
import { BUCKET_DROP_ATTR, photoDrag } from "./photo-drag.ts";
import { mountedMemberCount } from "./bucket-counts.ts";
import { tagList, tagUnloaded, type TagUnloaded } from "../../api/browse.ts";
import { TreeNode } from "../../components/ui/TreeNode.tsx";
import { Menu } from "../../components/ui/Menu.tsx";
import { Button } from "../../components/ui/Button.tsx";
import { ConfirmDialog, Dialog } from "../../components/ui/Dialog.tsx";
import { Input } from "../../components/ui/Form.tsx";
import { t } from "../../i18n/index.ts";
import { TagRenameDialog } from "./TagRenameDialog.tsx";

export type OrganizationSelection =
  /** `key` 是折叠名（查询口径）；`name` 是给人看的显示名（tiles 控制条要显示当前来源）。 */
  | { kind: "tag"; key: string; name: string }
  | { kind: "bucket"; id: number }
  | { kind: "directory"; repositoryId: string; path: string }
  | null;

export interface OrganizationPanelProps {
  mode: "tags" | "buckets";
  refreshKey?: number;
  repositories: readonly RepositoryView[];
  selection: OrganizationSelection;
  onSelectTag: (tag: Tag) => void;
  onSelectBucket: (bucket: PhotoBucket) => void;
  onSelectDirectory: (repositoryId: string, path: string) => void;
  onNewBucket: () => void;
  onEditBucket: (bucket: PhotoBucket) => void;
  /** 删除成功后被删桶是当前选中项时触发（由工作区决定回退与提示）。 */
  onBucketDeleted?: (bucket: PhotoBucket) => void;
  /** 桶列表刷新后把**当前选中桶的新快照**交出去（空态文案读它，不能留旧计数）。 */
  onBucketSnapshot?: (bucket: PhotoBucket | null) => void;
  onError: (error: unknown) => void;
  /** 一次性提示（清理失效成员等结果）；文案由调用方给。 */
  onNotice?: (message: string) => void;
  onChanged?: () => void;
}

export function OrganizationPanel(props: OrganizationPanelProps) {
  /** 标签面板搜索的防抖（面板是一次全量查询，比标签弹窗的输入即搜轻，250ms 足够）。 */
  const TAG_PANEL_SEARCH_DEBOUNCE_MS = 250;
  const tagKey = (name: string) => name.normalize("NFC").toLowerCase();
  /** 拖动中的指针是不是悬在这张桶卡上（落点高亮与松手命中同一个判据）。 */
  const isBucketTarget = (id: number): boolean => {
    const target = photoDrag()?.target;
    return target?.kind === "bucket" && target.bucketId === id;
  };
  const [search, setSearch] = createSignal("");
  const [tags, setTags] = createSignal<readonly Tag[]>([]);
  const [buckets, setBuckets] = createSignal<readonly PhotoBucket[]>([]);
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set());
  const [children, setChildren] = createSignal<ReadonlyMap<string, readonly { repositoryId: string; path: string }[]>>(new Map());
  const [directoryCounts, setDirectoryCounts] = createSignal<ReadonlyMap<string, number>>(new Map());
  const [directoryCountsKnown, setDirectoryCountsKnown] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [deleteTarget, setDeleteTarget] = createSignal<PhotoBucket | null>(null);
  const [removeDirTag, setRemoveDirTag] = createSignal<{ repositoryId: string; path: string; name: string } | null>(null);
  /** 正在改名的标签（null = 弹窗关着）。 */
  const [renameTarget, setRenameTarget] = createSignal<Tag | null>(null);
  /** 正在改名的桶（null = 弹窗关着）。 */
  const [renameBucketTarget, setRenameBucketTarget] = createSignal<PhotoBucket | null>(null);
  const [renameBucketName, setRenameBucketName] = createSignal("");
  const [renameBucketError, setRenameBucketError] = createSignal<string | null>(null);
  /** 「部分标签未载入」的明细（只在标签面板里查；后端按挂载库逐库探测）。 */
  const [unloaded, setUnloaded] = createSignal<TagUnloaded | null>(null);
  let tagGeneration = 0;
  /** 桶列表容器（↑↓ 在选项之间移动焦点要用）。 */
  let bucketListEl: HTMLDivElement | undefined;

  const onlineRepositoryIds = () => new Set(props.repositories.filter((repo) => repo.online).map((repo) => repo.id));
  /** 桶卡片的成员数：当前挂载 / 全部；相等时只显示一个数（规格 §5.2）。 */
  function bucketSubtitle(bucket: PhotoBucket): string {
    const mounted = mountedMemberCount(bucket, onlineRepositoryIds());
    return mounted === bucket.memberCount
      ? `${bucket.memberCount} ${t("org.photos")}`
      : `${mounted} / ${bucket.memberCount} ${t("org.photos")}`;
  }
  const tagHasChildren = (key: string): boolean =>
    (children().get(key)?.length ?? 0) > 0 || (directoryCounts().get(key) ?? 0) > 0 || (!directoryCountsKnown() && !children().has(key));

  async function refreshTags(query: string): Promise<void> {
    const mine = ++tagGeneration;
    try {
      const result = await tagList(query, 500);
      if (mine === tagGeneration) setTags(result);
    } catch (error) {
      if (mine === tagGeneration) props.onError(error);
    }
  }
  async function refreshBuckets(): Promise<void> {
    try {
      const list = await listPhotoBuckets();
      setBuckets(list);
      const selection = props.selection;
      props.onBucketSnapshot?.(selection?.kind === "bucket"
        ? list.find((bucket) => bucket.id === selection.id) ?? null
        : null);
    }
    catch (error) { props.onError(error); }
  }

  createEffect(on(() => [props.mode, props.repositories.filter((repo) => repo.online).map((repo) => repo.id).join("|")] as const,
    ([mode, ids]) => {
      if (mode !== "tags") return;
      void Promise.allSettled(ids.split("|").filter(Boolean).map(syncPhotoTags)).then((results) => {
        for (const result of results) if (result.status === "rejected") props.onError(result.reason);
        void refreshTags(search());
      });
    }));
  /**
   * 打开 / 刷新：立即拉；**搜索词变了**才防抖（每敲一个字一次 IPC 既是浪费也会抖）。
   * `refreshKey` 变化时如果正有防抖在等，会被 cleanup 取消并立即重拉。
   */
  let lastTagQuery: string | null = null;
  createEffect(on(() => [props.mode, search(), props.refreshKey] as const, ([mode, query]) => {
    if (mode !== "tags") { void refreshBuckets(); return; }
    if (query === lastTagQuery) { void refreshTags(query); return; }
    lastTagQuery = query;
    const timer = setTimeout(() => void refreshTags(query), TAG_PANEL_SEARCH_DEBOUNCE_MS);
    onCleanup(() => clearTimeout(timer));
  }));
  // 「未载入」明细：只在标签面板里查一次（与根层的 Toast 同一份数据）。
  createEffect(on(() => [props.mode, props.refreshKey,
    props.repositories.filter((repo) => repo.online).map((repo) => repo.id).join("|")] as const,
  ([mode, , ids]) => {
    if (mode !== "tags") return;
    let current = true;
    void tagUnloaded(ids.split("|").filter(Boolean))
      .then((report) => { if (current) setUnloaded(report); })
      .catch(() => { if (current) setUnloaded(null); });
    onCleanup(() => { current = false; });
  }));
  createEffect(on(() => [props.mode, props.refreshKey,
    props.repositories.filter((repo) => repo.online).map((repo) => repo.id).join("|")] as const,
  ([mode, , ids]) => {
    if (mode !== "tags") return;
    let current = true;
    setDirectoryCountsKnown(false);
    void Promise.allSettled(ids.split("|").filter(Boolean).map(directoryTagCounts)).then((results) => {
      if (!current) return;
      const counts = new Map<string, number>();
      for (const result of results) {
        if (result.status === "rejected") { props.onError(result.reason); continue; }
        for (const [key, count] of Object.entries(result.value)) counts.set(key, (counts.get(key) ?? 0) + count);
      }
      setDirectoryCounts(counts);
      setDirectoryCountsKnown(results.every((result) => result.status === "fulfilled"));
    });
    onCleanup(() => { current = false; });
  }));

  async function loadChildren(key: string): Promise<void> {
    const mounted = props.repositories.filter((repo) => repo.online && repo.root !== null);
    const all = await Promise.all(mounted.map(async (repo) => {
      const directories: { repositoryId: string; path: string }[] = [];
      for (let offset = 0; ; offset += 500) {
        const page = await directoriesForTag(repo.id, key, offset, 500);
        directories.push(...page.map((path) => ({ repositoryId: repo.id, path })));
        if (page.length < 500) break;
      }
      return directories;
    }));
    setChildren((previous) => new Map(previous).set(key, all.flat()));
  }

  async function expandTag(tag: Tag): Promise<void> {
    const key = tagKey(tag.name);
    if (expanded().has(key)) {
      setExpanded((previous) => { const next = new Set(previous); next.delete(key); return next; });
      return;
    }
    try {
      await loadChildren(key);
      setExpanded((previous) => new Set(previous).add(key));
    } catch (error) { props.onError(error); }
  }

  // 目录标签可能在别处（目录树菜单）改过：refreshKey 变化时，已展开的标签要重拉子目录，
  // 不能等用户收起再展开。
  createEffect(on(() => [props.mode, props.refreshKey,
    props.repositories.filter((repo) => repo.online).map((repo) => repo.id).join("|")] as const,
  ([mode]) => {
    if (mode !== "tags") return;
    const keys = [...expanded()];
    if (keys.length === 0) return;
    void Promise.allSettled(keys.map(loadChildren)).then((results) => {
      for (const result of results) if (result.status === "rejected") props.onError(result.reason);
    });
  }));

  async function bucketAction(bucket: PhotoBucket, action: string): Promise<void> {
    if (action === "rules") { props.onEditBucket(bucket); return; }
    if (action === "delete") { setDeleteTarget(bucket); return; }
    if (action === "rename") { setRenameBucketTarget(bucket); setRenameBucketName(bucket.name); setRenameBucketError(null); return; }
    if (action === "prune") {
      setBusy(true);
      try {
        let removed = 0;
        for (const repositoryId of onlineRepositoryIds()) {
          removed += await prunePhotoBucketMembers(bucket.id, repositoryId);
        }
        await refreshBuckets();
        props.onChanged?.();
        props.onNotice?.(removed > 0
          ? t("org.prunedCount").replace("{n}", String(removed))
          : t("org.pruneNone"));
      } catch (error) { props.onError(error); }
      finally { setBusy(false); }
      return;
    }
    setBusy(true);
    try {
      if (action === "pin") await pinPhotoBucket(bucket.id, !bucket.pinned);
      if (action === "pause") await pausePhotoBucket(bucket.id, !bucket.paused);
      await refreshBuckets();
      props.onChanged?.();
    } catch (error) { props.onError(error); }
    finally { setBusy(false); }
  }

  async function confirmDelete(): Promise<void> {
    const target = deleteTarget();
    if (!target || busy()) return;
    setBusy(true);
    try {
      await deletePhotoBucket(target.id);
      setDeleteTarget(null);
      if (props.selection?.kind === "bucket" && props.selection.id === target.id) props.onBucketDeleted?.(target);
      await refreshBuckets();
      props.onChanged?.();
    } catch (error) { props.onError(error); }
    finally { setBusy(false); }
  }

  async function confirmRenameBucket(): Promise<void> {
    const target = renameBucketTarget();
    const name = renameBucketName().trim();
    if (!target || busy() || name === "" || name === target.name) return;
    setBusy(true);
    setRenameBucketError(null);
    try {
      await renamePhotoBucket(target.id, name);
      setRenameBucketTarget(null);
      await refreshBuckets();
      props.onChanged?.();
      props.onNotice?.(t("org.bucketRenamed").replace("{name}", name));
    } catch (error) {
      // 弹窗内联报错（与其它表单弹窗一致）：不要只丢给背后被遮住的网格错误态。
      setRenameBucketError(String(error));
    }
    finally { setBusy(false); }
  }

  async function confirmRemoveDirectoryTag(): Promise<void> {
    const target = removeDirTag();
    if (!target || busy()) return;
    setBusy(true);
    try {
      await setDirectoryTag(target.repositoryId, target.path, target.name, false);
      const key = tagKey(target.name);
      setChildren((previous) => new Map(previous).set(key,
        (previous.get(key) ?? []).filter((item) =>
          item.repositoryId !== target.repositoryId || item.path !== target.path)));
      setRemoveDirTag(null);
      props.onChanged?.();
    } catch (error) { props.onError(error); }
    finally { setBusy(false); }
  }

  return (
    <div class="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden bg-surface-main p-panel-pad">
      <ConfirmDialog open={deleteTarget() !== null} title={t("org.deleteBucket")}
        message={t("org.deleteBucketConfirm").replace("{name}", deleteTarget()?.name ?? "")}
        confirmLabel={t("org.deleteBucket")}
        onCancel={() => setDeleteTarget(null)} onConfirm={() => void confirmDelete()} />
      <Dialog open={renameBucketTarget() !== null}
        onOpenChange={(open) => { if (!open && !busy()) setRenameBucketTarget(null); }}
        title={t("org.renameBucket")}
        footer={<>
          <Button variant="secondary" disabled={busy()} onClick={() => setRenameBucketTarget(null)}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={busy() || renameBucketName().trim() === "" || renameBucketName().trim() === renameBucketTarget()?.name}
            onClick={() => void confirmRenameBucket()}>{t("common.save")}</Button>
        </>}>
        <label for="bucket-rename-name" class="flex flex-col gap-1 text-fs-1 text-fg-2">
          {t("org.bucketName")}
          <Input id="bucket-rename-name" value={renameBucketName()} maxLength={80} autofocus
            onInput={(event) => { setRenameBucketName(event.currentTarget.value); setRenameBucketError(null); }}
            onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); void confirmRenameBucket(); }
            }} />
        </label>
        <Show when={renameBucketError()}>{(message) => <p role="alert" class="mt-2 text-fs-1 text-danger">{message()}</p>}</Show>
      </Dialog>
      <TagRenameDialog
        open={renameTarget() !== null}
        tag={renameTarget()}
        onClose={() => setRenameTarget(null)}
        onRenamed={(result) => {
          const previous = renameTarget();
          const wasSelected = previous !== null
            && props.selection?.kind === "tag"
            && props.selection.key === tagKey(previous.name);
          void (async () => {
            await refreshTags(search());
            if (wasSelected) {
              const folded = result.name.normalize("NFC").toLowerCase();
              const next = tags().find((tag) => tagKey(tag.name) === folded);
              if (next) props.onSelectTag(next);
            }
            props.onChanged?.();
            props.onNotice?.(result.merged
              ? t("tagRename.merged").replace("{name}", result.name)
              : t("tagRename.done").replace("{name}", result.name));
            if (result.pending.length > 0) {
              props.onNotice?.(t("tagRename.pending").replace("{n}", String(result.pending.length)));
            }
          })();
        }}
      />
      <ConfirmDialog open={removeDirTag() !== null} title={t("org.removeDirectoryTag")}
        message={t("org.removeDirectoryTagConfirm")
          .replace("{path}", removeDirTag()?.path ?? "")
          .replace("{name}", removeDirTag()?.name ?? "")}
        confirmLabel={t("org.removeDirectoryTag")}
        onCancel={() => setRemoveDirTag(null)} onConfirm={() => void confirmRemoveDirectoryTag()} />
      <div class="flex h-8 shrink-0 items-center justify-between">
        <h2 class="text-fs-2 font-semibold text-fg-1">
          {props.mode === "tags" ? t("org.tags") : t("org.buckets")}
        </h2>
        <Show when={props.mode === "buckets"}>
          <Button variant="ghost" icon={<IconPlus size={16} />} aria-label={t("org.newBucket")} onClick={props.onNewBucket} />
        </Show>
      </div>
      <Show when={props.mode === "tags"} fallback={
        <div ref={bucketListEl} class="min-h-0 flex-1 overflow-y-auto" role="listbox" aria-label={t("org.buckets")}>
          <For each={buckets()} fallback={<p class="p-2 text-fs-1 text-fg-3">{t("org.emptyBuckets")}</p>}>
            {(bucket, index) => (
              <div class={[
                "mb-2 flex h-18 items-center gap-2 rounded-ui px-2 text-fg-2 hover:bg-state-hover",
                props.selection?.kind === "bucket" && props.selection.id === bucket.id ? "bg-state-selected text-fg-1" : "bg-surface-bar",
                // 拖动悬停在卡上：辅色描边（落点提示；松手动作由工作区执行，见 photo-drag.ts）
                isBucketTarget(bucket.id) ? "ring-2 ring-brand-2" : "",
              ].filter(Boolean).join(" ")}
                role="option" aria-selected={props.selection?.kind === "bucket" && props.selection.id === bucket.id}
                tabIndex={0} onClick={() => props.onSelectBucket(bucket)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") { props.onSelectBucket(bucket); return; }
                  // listbox 的键盘契约：↑↓ 在选项之间移动焦点（原来只有 Enter）
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                  event.preventDefault();
                  const options = bucketListEl ? [...bucketListEl.querySelectorAll<HTMLElement>('[role="option"]')] : [];
                  options[index() + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
                }}
                {...{ [BUCKET_DROP_ATTR]: String(bucket.id), "data-photo-drop-name": bucket.name }}
              >
                <span class="relative flex size-12 shrink-0 items-center justify-center" aria-hidden="true">
                  <span class="absolute left-2 top-0 size-9 rounded-ui bg-surface-layer" />
                  <span class="absolute bottom-0 left-0 flex size-9 items-center justify-center rounded-ui bg-surface-main text-fg-3">
                    <IconPhoto size={18} />
                  </span>
                </span>
                <span class="min-w-0 flex-1">
                  <span class="block overflow-hidden whitespace-nowrap fade-x-end text-fs-2 font-semibold text-fg-1">{bucket.name}</span>
                  <span class="block overflow-hidden whitespace-nowrap fade-x-end text-fs-0 text-fg-3">
                    {bucketSubtitle(bucket)}
                    {bucket.rules.groups.length > 0 ? ` · ${bucket.rules.groups.length} ${t("org.ruleGroups")}` : ""}
                  </span>
                </span>
                <span class="flex shrink-0 flex-col items-center gap-1 text-fg-3">
                  <Show when={bucket.pinned}><IconLock size={14} class="text-brand" /></Show>
                  <Show when={bucket.rules.groups.length > 0}><IconSparkles size={14} class="text-brand-2" /></Show>
                  <span role="presentation"
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}>
                  <Menu
                    label={t("org.bucketActions")}
                    items={[
                      { value: "rules", label: t("org.editRules") },
                      { value: "rename", label: t("org.renameBucket") },
                      { value: "pin", label: bucket.pinned ? t("org.unpin") : t("org.pin") },
                      ...(bucket.memberCount > 0 ? [{ value: "prune", label: t("org.pruneMembers") }] : []),
                      ...(bucket.rules.groups.length > 0 ? [{ value: "pause", label: bucket.paused ? t("org.resume") : t("org.pause") }] : []),
                      { value: "delete", label: t("org.deleteBucket"), disabled: bucket.pinned || busy(), separatorBefore: true },
                    ]}
                    onSelect={(value) => void bucketAction(bucket, value)}
                  >
                    {(trigger) => <button {...trigger} type="button" aria-label={t("org.bucketActions")}
                      class="rounded-ui p-0.5 hover:bg-state-hover">
                      <IconDots size={16} />
                    </button>}
                  </Menu>
                  </span>
                </span>
              </div>
            )}
          </For>
        </div>
      }>
        <label for="organization-tag-search" class="flex shrink-0 items-center gap-1 text-fg-3">
          <IconSearch size={15} />
          <Input id="organization-tag-search" class="min-w-0 flex-1"
            value={search()} onInput={(event) => setSearch(event.currentTarget.value)}
            placeholder={t("org.searchTags")} aria-label={t("org.searchTags")} />
        </label>
        <Show when={(unloaded()?.repositories.length ?? 0) > 0}>
          <details class="shrink-0 rounded-ui bg-surface-bar px-2 py-1 text-fs-0 text-fg-2">
            <summary class="cursor-pointer">
              {t("tags.unloadedPanel").replace("{n}", String((unloaded()?.repositories ?? []).reduce(
                (sum, repo) => sum + repo.unloadedTerms.count + repo.unnamedTagIds.count, 0)))}
            </summary>
            <ul class="mt-1 flex flex-col gap-0.5">
              <For each={unloaded()?.repositories ?? []}>
                {(repo) => <>
                  <Show when={repo.unloadedTerms.count > 0}>
                    <li>{t("tags.unloadedTerms")
                      .replace("{name}", repo.name)
                      .replace("{n}", String(repo.unloadedTerms.count))
                      .replace("{samples}", repo.unloadedTerms.samples.length > 0 ? ` (${repo.unloadedTerms.samples.join(", ")})` : "")}</li>
                  </Show>
                  <Show when={repo.unnamedTagIds.count > 0}>
                    <li>{t("tags.unloadedIds").replace("{name}", repo.name).replace("{n}", String(repo.unnamedTagIds.count))}</li>
                  </Show>
                </>}
              </For>
            </ul>
          </details>
        </Show>
        <div class="min-h-0 flex-1 overflow-y-auto" role="tree" aria-label={t("org.tags")}>
          <For each={tags()} fallback={<p class="p-2 text-fs-1 text-fg-3">{t("org.noTags")}</p>}>
            {(tag) => {
              const key = () => tagKey(tag.name);
              const dirs = () => children().get(key()) ?? [];
              return <>
                <TreeNode label={tag.name} depth={0} icon={<IconTag size={15} />}
                  selected={props.selection?.kind === "tag" && props.selection.key === key()}
                  hasChildren={tagHasChildren(key())}
                  expanded={expanded().has(key())}
                  trailing={<button type="button" aria-label={t("tagRename.rename")}
                    class="rounded-ui p-0.5 text-fg-3 opacity-0 hover:bg-state-hover hover:text-fg-1 focus-visible:opacity-100 group-hover/row:opacity-100"
                    onClick={(event) => {
                      event.stopPropagation();
                      setRenameTarget(tag);
                    }}><IconPencil size={14} /></button>}
                  onClick={() => {
                    props.onSelectTag(tag);
                    if (!expanded().has(key()) && tagHasChildren(key())) void expandTag(tag);
                  }}
                  onToggleExpand={() => void expandTag(tag)}
                />
                <Show when={expanded().has(key())}>
                  <For each={dirs()}>
                    {(directory) => {
                      const repo = () => props.repositories.find((item) => item.id === directory.repositoryId);
                      return <TreeNode
                        label={directory.path}
                        labelNode={<span class="min-w-0 overflow-hidden whitespace-nowrap fade-x-end fade-x-end-fit">{repo()?.name ?? directory.repositoryId} / {directory.path.split("/").pop()}</span>}
                        depth={1} icon={<IconFolder size={15} />}
                        selected={props.selection?.kind === "directory" &&
                          props.selection.repositoryId === directory.repositoryId &&
                          props.selection.path === directory.path}
                        trailing={<button type="button" aria-label={t("org.removeDirectoryTag")}
                          class="rounded-ui p-0.5 text-fg-3 hover:bg-state-hover hover:text-fg-1"
                          onClick={(event) => {
                            event.stopPropagation();
                            setRemoveDirTag({ repositoryId: directory.repositoryId, path: directory.path, name: tag.name });
                          }}><IconBan size={14} /></button>}
                        onClick={() => props.onSelectDirectory(directory.repositoryId, directory.path)}
                      />;
                    }}
                  </For>
                </Show>
              </>;
            }}
          </For>
          <Show when={tags().length >= 500}>
            <p class="p-2 text-fs-0 text-fg-3">{t("org.tagListLimit").replace("{n}", "500")}</p>
          </Show>
        </div>
      </Show>
    </div>
  );
}
