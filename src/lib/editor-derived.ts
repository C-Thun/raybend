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

/**
 * 照片（队列键 = 浏览侧照片路径）当前可用的派生 revision。
 *
 * 渲染线程的 `derivedPath` 是**实际编辑目标**（默认基底 RAW → `_RAW/xxx.RW2`），
 * 而总览 / 胶片带队列的键是**资产的显示文件**（`xxx.JPG`）—— 同一张照片在多格式
 * 资产且以 RAW 为基底时两者不是同一个字符串。只有「当前这张照片」且 derivedPath
 * 对上编辑目标时派生才可用；其它照片一律走共享缓存（或保持等待）。
 */
export function derivedRevisionForPhoto(
  state: EditorDerivedState | null,
  editPath: string | null,
  photoPath: string | null,
  queueKey: string,
): number | null {
  if (editPath === null || photoPath === null || queueKey !== photoPath) return null;
  return editorDerivedRevision(state, editPath);
}
