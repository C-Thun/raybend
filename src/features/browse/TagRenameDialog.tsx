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
 * 点「保存」**不会直接发请求**：先弹一次确认，列清后果（跨库改写文字、自动桶规则跟着改并重扫、
 * 受影响照片的 sidecar 重写、**不可撤销**）。取消 = 放弃本次改名。
 * 理由：`AGENTS.md` §2.31 —— 重载操作且回退成本高的，一律要给提示拦截；
 * 而回退（撤销）优先不做，所以确认弹窗必须把「不可撤销」说清楚。
 *
 * 目标名已经存在时，后端不改任何东西、只回「冲突」；这个弹窗当场换成一句
 * 「已有同名标签「远行」，是否合并？」——**取消 = 放弃本次改名**，合并才真的动数据
 * （崔总 2026-11-17 定的交互）。所以合并不是另一个动作，是改名撞名后的确认。
 */

import { createEffect, createSignal, Show, type JSX } from "solid-js";

import { tagRename } from "../../api/browse.ts";
import type { Tag } from "../../api/types.ts";
import { Button } from "../../components/ui/Button.tsx";
import { ConfirmDialog, Dialog } from "../../components/ui/Dialog.tsx";
import { Input } from "../../components/ui/Form.tsx";
import { t } from "../../i18n/index.ts";
import { runRename, type RenameFlowDeps } from "./tag-rename-flow.ts";

export interface TagRenameDialogProps {
  open: boolean;
  tag: Tag | null;
  onClose: () => void;
  /** 改名/合并成功：把新标签与新名字交出去（调用方负责刷新与提示）。 */
  onRenamed: (result: { name: string; merged: boolean; pending: string[] }) => void;
}

export function TagRenameDialog(props: TagRenameDialogProps): JSX.Element {
  const [name, setName] = createSignal("");
  const [conflict, setConflict] = createSignal<string | null>(null);
  const [confirming, setConfirming] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  createEffect(() => {
    if (!props.open) return;
    setName(props.tag?.name ?? "");
    setConflict(null);
    setConfirming(false);
    setError(null);
    setBusy(false);
  });

  /** 流程层要用的三个出口（`runRename` 负责「未确认不发请求」这条硬约束）。 */
  const flow: RenameFlowDeps = {
    rename: (id, value, merge) => tagRename(id, value, merge),
    onRenamed: (result) => props.onRenamed(result),
    onClose: () => props.onClose(),
  };

  async function submit(merge: boolean, confirmed = false): Promise<void> {
    const tag = props.tag;
    if (!tag || busy()) return;
    setBusy(true);
    setError(null);
    try {
      const step = await runRename(flow, tag.id, name(), merge, confirmed);
      if (step.kind === "confirm") { setConfirming(true); return; }
      if (step.kind === "conflicted") { setConflict(step.name); return; }
      if (step.kind === "failed") { setError(step.message); return; }
      if (step.kind === "empty") { setError(t("tagRename.empty")); return; }
    } finally {
      setBusy(false);
    }
  }

  const title = () => (conflict() === null ? t("tagRename.title") : t("tagRename.mergeTitle"));

  return (
    <>
      <ConfirmDialog
        open={confirming()}
        title={t("tagRename.confirmTitle")}
        message={t("tagRename.confirmBody").replace("{name}", name().trim())}
        confirmLabel={t("tagRename.confirm")}
        onCancel={() => {
          // 取消 = 放弃本次改名（不是「回到输入框再想想」）
          setConfirming(false);
          props.onClose();
        }}
        onConfirm={() => {
          setConfirming(false);
          void submit(false, true);
        }}
      />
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
              <label for="tag-rename-name" class="flex flex-col gap-1 text-fs-1 text-fg-2">
                {t("tagRename.label")}
                <Input
                  id="tag-rename-name"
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
    </>
  );
}
