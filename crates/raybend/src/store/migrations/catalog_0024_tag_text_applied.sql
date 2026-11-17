-- 本库已经重放到哪一条「标签文字改名 / 合并」日志（app.db 的 tag_text_migrations）。
--
-- 为什么记在 catalog 里：重放必须**每个库只做一次**。只按「源键不存在就跳过」判断不够 ——
-- 用户完全可能在改名之后又新建一个同名词，那条旧日志会把新标签再次搬走。
CREATE TABLE tag_text_applied (
    migration_id INTEGER PRIMARY KEY,
    applied_at   INTEGER NOT NULL
);
