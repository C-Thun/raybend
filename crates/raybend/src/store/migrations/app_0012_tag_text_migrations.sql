-- 标签文字改名 / 合并的**迁移日志**（app.db 侧）。
--
-- 为什么需要它：词典在 app.db，关联在各库 catalog.db 的 `tag_terms.tag_key`（文字键）。
-- 改名或合并要同时改两边，而两边不在一个事务里，还可能有库当前打不开。
-- 所以先在 app.db 记一条待应用的迁移，再尽力立即应用到能打开的库；
-- 没应用到的库在下次打开时按这条日志重放（重放是幂等的：源键不存在就跳过）。
--
-- `from_key` / `to_key` 都是折叠名；`to_legacy_id` 是目标标签在 app.db 的 id
-- （改名 = 自己的 id，合并 = 目标标签的 id）。显示名单独存，用来改 `display_name`。
CREATE TABLE tag_text_migrations (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    from_key     TEXT    NOT NULL,
    from_display TEXT    NOT NULL,
    to_key       TEXT    NOT NULL,
    to_display   TEXT    NOT NULL,
    to_legacy_id INTEGER,
    created_at   INTEGER NOT NULL
);

-- 重放时按 id 顺序取，不会按 from_key 查；索引留给「还有没有待应用」的快速判空。
CREATE INDEX idx_tag_text_migrations_id ON tag_text_migrations(id);
