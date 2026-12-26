-- 本库已经把词典投影（`sync_legacy_terms`）到哪一版（`app.db` 的 `tag_dictionary_epoch`）。
--
-- 词典没变就整趟跳过 —— 映射是纯投影，重跑一遍结果相同，只是白花时间。
-- 位点记在 catalog 里（跟着库走）：同一个 app.db 对不同库的投影进度互不相干。
--
-- 单行表：`id` 恒为 1；没有行 = 从没同步过（第一次一定跑）。

CREATE TABLE tag_sync_state (
    id               INTEGER PRIMARY KEY CHECK (id = 1),
    dictionary_epoch INTEGER NOT NULL
);
