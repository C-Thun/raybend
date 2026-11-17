/**
 * 标签改名 / 合并弹窗（`specs/photo-organization-audit.md` M6）。
 *
 * ```text
 * ┌ 重命名标签 ───────────────────┐
 * │ 标签名  [ 旅行              ] │
 * │                               │
 * │              [取消] [保存]    │
 * └───────────────────────────────┘
 * ```
 *
 * 目标名已经存在时，后端不改任何东西、只回「冲突」；这个弹窗当场换成一句
 * 「已有同名标签「远行」，是否合并？」——**取消 = 放弃本次改名**，合并才真的动数据
 * （崔总 2026-11-17 定的交互）。所以合并不是另一个动作，是改名撞名后的确认。
 */

import { createEffect, createSignal, Show, type JSX } from "solid-js";

import { tagRename, type TagRenameOutcome } from "../../api/browse.ts";
import type { Tag } from "../../api/types.ts";
import { Button } from "../../components/ui/Button.tsx";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { Input } from "../../components/ui/Form.tsx";
import { t } from "../../i18n/index.ts";

export interface TagRenameDialogProps {
  open: boolean;
  tag: Tag | null;
  onClose: () => void;
  /** 改名/合并成功：把新标签与新名字交出去（调用方负责刷新与提示）。 */
  onRenamed: (result: { name: string; merged: boolean; pending: string[] }) => void;
  onError: (error: unknown) => void;
}

export function TagRenameDialog(props: TagRenameDialogProps): JSX.Element {
  const [name, setName] = createSignal("");
  const [conflict, setConflict] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  createEffect(() => {
    if (!props.open) return;
    setName(props.tag?.name ?? "");
    setConflict(null);
    setError(null);
    setBusy(false);
  });

  async function submit(merge: boolean): Promise<void> {
    const tag = props.tag;
    if (!tag || busy()) return;
    const value = name().trim();
    if (value === "") {
      setError(t("tagRename.empty"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const outcome: TagRenameOutcome = await tagRename(tag.id, value, merge);
      if (outcome.status === "conflicted") {
        setConflict(outcome.name);
        return;
      }
      props.onRenamed(outcome);
      props.onClose();
    } catch (reason) {
      props.onError(reason);
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  const title = () => (conflict() === null ? t("tagRename.title") : t("tagRename.mergeTitle"));

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && !busy()) props.onClose();
      }}
      title={title()}
      footer={
        <div class="flex justify-end gap-2">
          <Button variant="secondary" disabled={busy()} onClick={props.onClose}>
            {t(conflict() === null ? "common.cancel" : "tagRename.abort")}
          </Button>
          <Show
            when={conflict() !== null}
            fallback={
              <Button disabled={busy()} onClick={() => void submit(false)}>
                {t("common.save")}
              </Button>
            }
          >
            <Button disabled={busy()} onClick={() => void submit(true)}>
              {t("tagRename.merge")}
            </Button>
          </Show>
        </div>
      }
    >
      <div class="space-y-3">
        <Show
          when={conflict() !== null}
          fallback={
            <label class="flex flex-col gap-1 text-fs-1 text-fg-2">
              {t("tagRename.label")}
              <Input
                value={name()}
                autofocus
                onInput={(event) => setName(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void submit(false);
                  }
                }}
              />
            </label>
          }
        >
          <p class="text-fs-1 text-fg-1">
            {t("tagRename.mergeBody").replace("{name}", conflict() ?? "")}
          </p>
        </Show>
        <Show when={error()}>{(message) => <p class="text-fs-1 text-danger">{message()}</p>}</Show>
      </div>
    </Dialog>
  );
}
