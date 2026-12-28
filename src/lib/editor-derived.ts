export interface EditorDerivedState {
  derivedPath?: string | null;
  derivedRevision?: number;
}

/** 前端预取对数与后端会话缓存同预算；登记见 `.agents/memory/LIMITS.md`。 */
export const DERIVED_PAIR_CACHE_LIMIT = 8;
export const DERIVED_READ_MAX_RETRIES = 4;

/** 100 / 200 / 400 / 800ms；非法或越界输入收敛到同一有界范围。 */
export function derivedReadRetryDelayMs(attempt: number): number {
  const step = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  return 100 * (2 ** Math.min(step, DERIVED_READ_MAX_RETRIES - 1));
}

/** 当前照片可读取的派生 revision；旧后端、换照片与占位序号一律不可读。 */
export function editorDerivedRevision(
  state: EditorDerivedState | null,
  path: string,
): number | null {
  const revision = state?.derivedRevision;
  return state?.derivedPath === path && typeof revision === "number"
    && Number.isInteger(revision) && revision > 0
    ? revision
    : null;
}
