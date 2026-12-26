/**
 * 标签改名的**流程**（不含界面）—— 抽出来是为了能在没有 DOM 的 `node --test` 里验
 * 「重载操作必须先过确认」这条硬约束（`AGENTS.md` §2.31）。
 *
 * 界面（`TagRenameDialog.tsx`）只负责把用户动作翻译成这里的一次调用。
 */
import type { TagRenameOutcome } from "../../api/browse.ts";

export interface RenameFlowDeps {
  rename: (id: number, name: string, merge: boolean) => Promise<TagRenameOutcome>;
  onRenamed: (result: { name: string; merged: boolean; pending: string[] }) => void;
  onClose: () => void;
}

/** 一次提交走到哪一步了 —— 界面据此决定显示什么。 */
export type RenameStep =
  /** 名字是空的，什么都不做。 */
  | { kind: "empty" }
  /** 普通改名还没确认过：界面弹确认，**不发请求**。 */
  | { kind: "confirm"; name: string }
  /** 撞名：后端什么都没改，界面换成「是否合并」。 */
  | { kind: "conflicted"; name: string }
  /** 改名 / 合并成功。 */
  | { kind: "done" }
  /** 失败：只在弹窗内联显示（不重复弹 Toast）。 */
  | { kind: "failed"; message: string };

/**
 * 走一步改名流程。
 *
 * `merge` 与 `confirmed` 是**两件事**：`merge` = 这次是合并（撞名后的确认，已经自带后果说明）；
 * `confirmed` = 普通改名已经过了二次确认。**没确认的普通改名一个请求都不发** ——
 * 改名会跨库改写文字、改自动桶规则并重扫、重写 sidecar，而且不可撤销。
 */
export async function runRename(
  deps: RenameFlowDeps,
  tagId: number,
  rawName: string,
  merge: boolean,
  confirmed: boolean,
): Promise<RenameStep> {
  const name = rawName.trim();
  if (name === "") return { kind: "empty" };
  if (!merge && !confirmed) return { kind: "confirm", name };
  try {
    const outcome = await deps.rename(tagId, name, merge);
    if (outcome.status === "conflicted") return { kind: "conflicted", name: outcome.name };
    deps.onRenamed(outcome);
    deps.onClose();
    return { kind: "done" };
  } catch (reason) {
    return { kind: "failed", message: String(reason) };
  }
}
