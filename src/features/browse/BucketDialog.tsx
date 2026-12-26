/** 普通/自动桶共用草稿弹窗。保存前不写库；规则编辑也走同一组件。 */

import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { IconPlus, IconTrash, IconX } from "@tabler/icons-solidjs";

import type { RepositoryView, Tag } from "../../api/types.ts";
import { tagListAll } from "../../api/browse.ts";
import type { PhotoBucket, RuleGroup, RuleSet, RulesPreview } from "../../api/organization.ts";
import { previewBucketRules } from "../../api/organization.ts";
import { Button } from "../../components/ui/Button.tsx";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { Input } from "../../components/ui/Form.tsx";
import { t } from "../../i18n/index.ts";
import { COLOR_VALUES, LOCK_LEVELS } from "../../lib/marking-state.ts";
import { emptyRuleDraft, ruleTagChips } from "./organization-rules.ts";
import { tagKey } from "./tag-draft.ts";
import { TagPickerMenu } from "./TagPickerMenu.tsx";

export interface BucketDialogProps {
  open: boolean;
  bucket?: PhotoBucket | null;
  seed?: RuleSet | null;
  /** 由筛选等入口生成草稿时的一句说明（告诉用户导航范围不会带入）。 */
  note?: string | null;
  repositories: readonly RepositoryView[];
  onClose: () => void;
  onSave: (name: string, rules: RuleSet) => Promise<void>;
}

const COLORS = COLOR_VALUES.map((value) => value ?? "none");
const LIKES = ["like", "dislike", "none"] as const;
const LOCKS = [LOCK_LEVELS.none, LOCK_LEVELS.noDelete, LOCK_LEVELS.noEdit] as const;

export function BucketDialog(props: BucketDialogProps) {
  const [name, setName] = createSignal("");
  const [rules, setRules] = createSignal<RuleSet>({ groups: [] });
  const [preview, setPreview] = createSignal<RulesPreview | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [tags, setTags] = createSignal<readonly Tag[]>([]);
  /** 规则里挑标签的候选：键用折叠名（与 `normalize_rules` 的存储口径一致）。 */
  const tagChoices = createMemo(() =>
    tags().map((tag) => ({ key: tagKey(tag.name), label: tag.name })),
  );
  let previewGeneration = 0;

  createEffect(() => {
    if (!props.open) return;
    setName(props.bucket?.name ?? "");
    setRules(structuredClone(props.bucket?.rules ?? props.seed ?? { groups: [] }));
    setError(null);
    setPreview(null);
    let active = true;
    void tagListAll()
      .then((list) => { if (active) setTags(list); })
      .catch((reason: unknown) => { if (active) setError(String(reason)); });
    onCleanup(() => { active = false; });
  });

  function updateGroup(index: number, patch: Partial<RuleGroup>): void {
    setRules((current) => ({
      groups: current.groups.map((group, at) => at === index ? { ...group, ...patch } : group),
    }));
  }

  function toggle<T>(values: readonly T[] | undefined, value: T): T[] {
    const current = values ?? [];
    return current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
  }

  createEffect(() => {
    if (!props.open) return;
    const draft = rules();
    const mine = ++previewGeneration;
    if (draft.groups.length === 0 || draft.groups.some((group) => group.repositoryIds.length === 0)) {
      setPreview(null);
      return;
    }
    const timer = setTimeout(() => {
      void previewBucketRules(draft).then((result) => {
        if (mine === previewGeneration) setPreview(result);
      }).catch((cause: unknown) => {
        if (mine === previewGeneration) setError(String(cause));
      });
    }, 300);
    onCleanup(() => clearTimeout(timer));
  });

  async function save(): Promise<void> {
    if (saving()) return;
    if (name().trim() === "") { setError(t("org.nameRequired")); return; }
    if (rules().groups.some((group) => group.repositoryIds.length === 0)) {
      setError(t("org.repositoryRequired")); return;
    }
    setSaving(true);
    setError(null);
    try { await props.onSave(name(), rules()); props.onClose(); }
    catch (cause) { setError(String(cause)); }
    finally { setSaving(false); }
  }

  return <Dialog open={props.open} onOpenChange={(open) => { if (!open) props.onClose(); }}
    title={props.bucket ? t("org.editBucket") : t("org.newBucket")}
    description={t("org.rulesDescription")} size="wide"
    footer={<>
      <Button variant="secondary" onClick={props.onClose}>{t("common.cancel")}</Button>
      <Button variant="primary" disabled={saving()} onClick={() => void save()}>
        {props.bucket ? t("common.save") : t("org.createBucket")}
      </Button>
    </>}
  >
    <div class="flex max-h-[70vh] flex-col gap-3 overflow-y-auto">
      <Show when={props.note}>{(note) => <p class="text-fs-1 text-fg-3">{note()}</p>}</Show>
      <label for="bucket-dialog-name" class="flex flex-col gap-1 text-fs-1 text-fg-2">
        {t("org.bucketName")}
        <Input id="bucket-dialog-name" value={name()} onInput={(event) => setName(event.currentTarget.value)} maxLength={80} />
      </label>
      <For each={rules().groups}>
        {(group, index) => <div class="flex flex-col gap-2 rounded-ui bg-surface-bar p-3">
          <div class="flex items-center justify-between text-fs-2 font-semibold text-fg-1">
            <span>{t("org.ruleGroup").replace("{n}", String(index() + 1))}</span>
            <Button variant="ghost" icon={<IconTrash size={14} />} aria-label={t("org.removeRuleGroup")}
              onClick={() => setRules((current) => ({
                groups: current.groups.filter((_, at) => at !== index()),
              }))} />
          </div>
          <fieldset class="flex flex-wrap gap-2">
            <legend class="mb-1 text-fs-1 text-fg-2">{t("org.repositoryScope")}</legend>
            <For each={props.repositories}>
              {(repo) => <label class="flex items-center gap-1 text-fs-1 text-fg-1">
                <input type="checkbox" checked={group.repositoryIds.includes(repo.id)}
                  onChange={() => updateGroup(index(), {
                    repositoryIds: toggle(group.repositoryIds, repo.id),
                  })} />
                {repo.name}
              </label>}
            </For>
          </fieldset>
          <div class="grid grid-cols-2 gap-2">
            <label class="flex flex-col gap-1 text-fs-1 text-fg-2">
              {t("org.minRating")}
              <select class="h-8 rounded-ui bg-surface-layer px-2 text-fg-1"
                value={group.minRating ?? ""} onChange={(event) => updateGroup(index(), {
                  minRating: event.currentTarget.value === "" ? null : Number(event.currentTarget.value),
                })}>
                <option value="">{t("org.any")}</option>
                <For each={[1, 2, 3, 4, 5]}>{(value) =>
                  <option value={value}>{value}★ {t("org.andAbove")}</option>}</For>
              </select>
            </label>
            <div class="col-span-2 flex flex-col gap-1 text-fs-1 text-fg-2">
              {t("org.photoTags")}
              <div class="flex min-h-8 flex-wrap items-center gap-1 rounded-ui bg-surface-layer px-2 py-1">
                <For each={ruleTagChips(group.tagKeys, tags())}>{(chip) =>
                  <span class="flex items-center gap-1 rounded-ui bg-surface-bar px-1.5 py-0.5 text-fs-1 text-fg-1">
                    {chip.label}
                    <button type="button"
                      aria-label={t("org.removeRuleTag").replace("{name}", chip.label)}
                      class="text-fg-3 hover:text-fg-1"
                      onClick={() => updateGroup(index(), {
                        tagKeys: (group.tagKeys ?? []).filter((key) => key !== chip.key),
                      })}><IconX size={12} /></button>
                  </span>}</For>
                <TagPickerMenu
                  label={t("org.addRuleTag")}
                  choices={tagChoices()}
                  selected={group.tagKeys ?? []}
                  onToggle={(key) => updateGroup(index(), { tagKeys: toggle(group.tagKeys ?? [], key) })}
                  trigger={(trigger) => (
                    <button {...trigger} type="button" aria-label={t("org.addRuleTag")}
                      class="flex items-center gap-0.5 rounded-ui px-1 py-0.5 text-fs-1 text-fg-3 hover:bg-state-hover hover:text-fg-1">
                      <IconPlus size={12} />{t("org.addRuleTag")}
                    </button>
                  )} />
              </div>
            </div>
          </div>
          <fieldset class="flex flex-wrap gap-2">
            <legend class="mb-1 text-fs-1 text-fg-2">{t("org.colors")}</legend>
            <For each={COLORS}>{(value) =>
              <label class="flex items-center gap-1 text-fs-1 text-fg-1">
                <input type="checkbox" checked={(group.colors ?? []).includes(value)}
                  onChange={() => updateGroup(index(), { colors: toggle(group.colors, value) })} />
                {t(`org.color.${value}` as "org.color.red")}
              </label>}</For>
          </fieldset>
          <fieldset class="flex flex-wrap gap-2">
            <legend class="mb-1 text-fs-1 text-fg-2">{t("org.likes")}</legend>
            <For each={LIKES}>{(value) =>
              <label class="flex items-center gap-1 text-fs-1 text-fg-1">
                <input type="checkbox" checked={(group.likes ?? []).includes(value)}
                  onChange={() => updateGroup(index(), { likes: toggle(group.likes, value) })} />
                {t(`org.like.${value}` as "org.like.like")}
              </label>}</For>
          </fieldset>
          <fieldset class="flex flex-wrap gap-2">
            <legend class="mb-1 text-fs-1 text-fg-2">{t("org.locks")}</legend>
            <For each={LOCKS}>{(value) =>
              <label class="flex items-center gap-1 text-fs-1 text-fg-1">
                <input type="checkbox" checked={(group.locks ?? []).includes(value)}
                  onChange={() => updateGroup(index(), { locks: toggle(group.locks, value) })} />
                {t(`org.lock.${value}` as "org.lock.0")}
              </label>}</For>
          </fieldset>
          <Show when={group.repositoryIds.length > 0 &&
            group.minRating == null && !group.colors?.length && !group.likes?.length &&
            !group.locks?.length && !group.tagKeys?.length}>
            <p class="text-fs-1 text-fg-3">{t("org.allPhotosInScope")}</p>
          </Show>
        </div>}
      </For>
      <Button variant="ghost" icon={<IconPlus size={15} />} disabled={rules().groups.length >= 16}
        onClick={() => setRules((current) => ({
          groups: [...current.groups, ...emptyRuleDraft().groups],
        }))}>{t("org.addRuleGroup")}</Button>
      {/*
        删掉最后一组 = 停止自动收片、**保留已有成员**（规格 §5.1 要求「明确表现」）。
        后端行为是对的（`rule_json` 变 NULL，成员不动），但界面必须说清楚，
        否则用户会以为「规则清空了 = 桶也空了」。
      */}
      <Show when={rules().groups.length === 0 && (props.bucket?.rules.groups.length ?? 0) > 0}>
        <p class="text-fs-1 text-fg-2" role="status">{t("org.rulesClearedHint")}</p>
      </Show>
      <Show when={preview()}>{(result) =>
        <div class="space-y-1">
          <p class="text-fs-1 text-fg-3">{t("org.previewCount").replace("{n}", String(result().matches))}</p>
          <Show when={result().failedRepositories.length > 0}>
            <p class="text-fs-1 text-fg-2" role="status">
              {t("org.previewPartial").replace("{n}", String(result().failedRepositories.length))}
            </p>
          </Show>
        </div>}
      </Show>
      <Show when={error()}>{(message) => <p role="alert" class="text-fs-1 text-danger">{message()}</p>}</Show>
    </div>
  </Dialog>;
}
