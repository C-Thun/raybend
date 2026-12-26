-- 标签词典的**版本位点**（`app.db` 侧）。
--
-- 为什么需要它：`sync_legacy_terms` 要把词典投影到每个库的 `tag_terms`，
-- 而它以前在**每次标记后的 sidecar 同步、每次打开标签弹窗、每次切标签面板**都跑一遍
-- 全词典（每词两条语句 + 一条 INSERT…SELECT）—— 十万级库上这是热路径上的线性开销。
--
-- 现在由 `tags` 表上的三个触发器维护一个自增计数：词典**真的变了**才让各库重跑一次。
-- 触发器而不是手工 bump，是因为「改词典必须走这张表」这条纪律靠人记不住；
-- 三个触发器覆盖 INSERT / UPDATE OF name, name_folded / DELETE（`use_count` 不影响映射，不 bump）。
--
-- 存 `app_meta`（已有的 KV 表）而不是新表：它就是放应用级元信息的地方。

INSERT INTO app_meta(key, value) VALUES('tag_dictionary_epoch', '1')
  ON CONFLICT(key) DO NOTHING;

CREATE TRIGGER tags_epoch_insert AFTER INSERT ON tags BEGIN
    INSERT INTO app_meta(key, value) VALUES('tag_dictionary_epoch', '1')
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
END;

CREATE TRIGGER tags_epoch_update AFTER UPDATE OF name, name_folded ON tags BEGIN
    INSERT INTO app_meta(key, value) VALUES('tag_dictionary_epoch', '1')
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
END;

CREATE TRIGGER tags_epoch_delete AFTER DELETE ON tags BEGIN
    INSERT INTO app_meta(key, value) VALUES('tag_dictionary_epoch', '1')
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
END;
