//! 标签：**全局词典**（`app.db`）+ **每库关联**（`catalog.db`）。
//!
//! 规格出处：`.agents/memory/FUNCTION-BROWSE.md` §7（标签体系）。设计要点：
//!
//! * **词典与关联分居两库**：标签名是跨库公用的（在 A 库建的词，在 B 库也该能选到），
//!   所以名字住 `app.db` 的 `tags`，而「哪张照片打了哪个标签」住各库的 `asset_tags`。
//! * **跨库引用故意不加外键**：`catalog.db` 必须能**单独搬走**（`.agents/memory/FUNCTION-REPOSITORY.md` §2）。
//!   由此可能出现「关联里的 tag_id 在词典里查不到」——这不是错误：库打开时用
//!   [`distinct_tag_ids`] + [`register_unnamed_tag`] 把缺的 id 按**占位名**补登记进词典，
//!   之后 `sync_legacy_terms` 就能建 `tag_terms` 映射；用户用「改名」把占位名改成真名。
//!   补不上的（撞名 / 满额）由 `tag_unloaded` 报给界面，不在处理照片时抛异常。
//! * **相等判据 = 折叠名**（NFC + 小写，与 `store::path_semantics` 同一套思路）：
//!   所以 `Trip` 与 `trip` 是同一个标签，不会并存两条。
//! * **所有写操作都假定跑在单写者上**（`AGENTS.md` §6.4 的单一写者 actor），
//!   因此「先查后写」不需要额外的事务竞争处理；本模块的函数只接 `&Connection`，
//!   调用方决定是单条还是放进批量事务里。
//!
//! `use_count`（使用次数）**不由本模块自动跨库维护** —— 它属于 `app.db`，而关联在
//! `catalog.db`。上层在打/去标签后调用 [`bump_use_count`]，或定期用 [`tag_usage`]
//! 重算，两条路都留了。

use rusqlite::{Connection, OptionalExtension, params};
use unicode_normalization::UnicodeNormalization;

use crate::error::{Error, Result};

/// 标签名长度上限（**字符数**，不是字节数）。
///
/// 64 已经远超实际需要（标签是人手输入的短词），但它挡住「粘贴一整段文字当标签」
/// 这种把 UI 撑爆的输入；超限返回 [`Error::Unsupported`]，由 UI 提示用户。
pub const MAX_TAG_NAME_CHARS: usize = 64;

/// 标签词典的**系统硬上限**（全局，跨库公用；崔总 2026-10-25 定）。
///
/// 5000 已经远超正常使用；到顶后只允许挂已有标签，不再新建。
/// 界面会显示 `n / 5000`，并提供「清理未使用标签」腾出名额。
pub const MAX_TAGS: i64 = 5_000;

/// 改名 / 合并日志最多保留多少条。
///
/// 日志是**幂等重放 + 每库位点**的灾备（`catalog_0024_tag_text_applied.sql`），不是用户可见的状态。
/// 2000 条约 200 KB；超过这个数的旧日志被删掉之后，长期离线的库重开时会少重放几条。
///
/// **决策（崔总 2026-12-23）：不为「失配」做可见提示** —— 2000 条已经足够大，
/// 正常用不到；真用到这个量级时，那几条的失配不值得为此加一个界面状态。
/// 别以后顺手给它加提示（AGENTS.md §2.31：重载操作优先不做回退，也不为低频灾备加可见状态）。
pub const MAX_TAG_TEXT_MIGRATIONS: i64 = 2_000;

/// 一个标签（词典侧）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tag {
    pub id: i64,
    /// 展示名：保留用户输入的大小写与写法（不还原成折叠形式）。
    pub name: String,
    /// NFC + 小写折叠；相等与唯一性判据。
    pub name_folded: String,
    /// 使用次数（在多少张照片上用过；由上层同步）。
    pub use_count: i64,
    pub created_at: i64,
}

/// 标签名的折叠形式：NFC 规范化 + 小写。
///
/// 与路径折叠同一套思路，但**不做路径那套处理**（去分隔符、合并斜杠等）——
/// 标签名里出现 `/` 是合法的，不该被改写。
#[must_use]
pub fn fold_name(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}

/// 规范化并校验用户输入的标签名：去首尾空白 → 空则报错 → 超长则报错。
///
/// 返回**清理后的展示名**（内部空白保留原样，不做压缩）。
pub fn clean_name(input: &str) -> Result<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(Error::Unsupported("标签名不能为空".into()));
    }
    let len = trimmed.chars().count();
    if len > MAX_TAG_NAME_CHARS {
        return Err(Error::Unsupported(format!(
            "标签名太长（{len} 个字符，上限 {MAX_TAG_NAME_CHARS}）"
        )));
    }
    Ok(trimmed.to_string())
}

// ══════════════════════════════════════════════════════════════════
// 词典侧（app.db）
// ══════════════════════════════════════════════════════════════════

const TAG_COLS: &str = "id, name, name_folded, use_count, created_at";

fn row_to_tag(row: &rusqlite::Row<'_>) -> rusqlite::Result<Tag> {
    Ok(Tag {
        id: row.get(0)?,
        name: row.get(1)?,
        name_folded: row.get(2)?,
        use_count: row.get(3)?,
        created_at: row.get(4)?,
    })
}

/// 按名字取标签（按折叠名比较）。
pub fn tag_by_name(conn: &Connection, name: &str) -> Result<Option<Tag>> {
    let folded = fold_name(name.trim());
    Ok(conn
        .query_row(
            &format!("SELECT {TAG_COLS} FROM tags WHERE name_folded = ?1"),
            [&folded],
            row_to_tag,
        )
        .optional()?)
}

/// 按 id 取标签。
pub fn tag_by_id(conn: &Connection, id: i64) -> Result<Option<Tag>> {
    Ok(conn
        .query_row(
            &format!("SELECT {TAG_COLS} FROM tags WHERE id = ?1"),
            [id],
            row_to_tag,
        )
        .optional()?)
}

/// 取一批 id 对应的标签；**返回的顺序与入参一致**，查不到的 id 直接跳过。
///
/// 词典对齐用：拿 `catalog.db` 里的 tag_id 来查名字。
pub fn tags_by_ids(conn: &Connection, ids: &[i64]) -> Result<Vec<Tag>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut by_id = std::collections::HashMap::with_capacity(ids.len());
    for t in list_all(conn)? {
        by_id.insert(t.id, t);
    }
    Ok(ids.iter().filter_map(|id| by_id.get(id).cloned()).collect())
}

/// 按名字**搜索**标签（标签弹窗里的「输入即搜」）。
///
/// * **折叠后做子串匹配**：`NFC + 小写` 之后再 `LIKE %…%`，所以书写差异（大小写、
///   Unicode 规范化形式）都能对上；
/// * **通配符要转义**（见 [`escape_like`]）：用户输入 `%` 时不该变成「匹配一切」；
/// * 空查询 = 按使用次数列出全部（弹窗一打开先给一批常用的，而不是一片空白）；
/// * 排序：`use_count` 降序 → 名字升序（用得多的在前，好选）；
/// * `limit` 为 0 → 空（调用方不该这么传，但也不该把整个词典倒出来）。
pub fn search_tags(conn: &Connection, query: &str, limit: usize) -> Result<Vec<Tag>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let folded = fold_name(query.trim());
    if folded.is_empty() {
        return list_tags(conn, limit);
    }
    let pattern = format!("%{}%", escape_like(&folded));
    let mut stmt = conn.prepare(&format!(
        "SELECT {TAG_COLS} FROM tags WHERE name_folded LIKE ?1 ESCAPE '\\' \
         ORDER BY use_count DESC, name COLLATE NOCASE ASC LIMIT ?2"
    ))?;
    let rows = stmt.query_map(
        params![pattern, i64::try_from(limit).unwrap_or(i64::MAX)],
        row_to_tag,
    )?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 把 `LIKE` 里的通配符变成普通字符。
///
/// 不转义的话：搜 `50%` 会命中所有标签（`%` 匹配任意串）、`a_b` 会命中 `axb`。
/// 反斜杠自己也要转义，否则「以反斜杠结尾」会把 `ESCAPE` 的语义撑破。
#[must_use]
pub fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// 按差量同步使用次数（`app.db` 侧；`catalog.db` 那边写完关联之后调）。
///
/// 为什么用「加减」而不是「重算」：标签是**全局词典**，而关联分布在各个 catalog 里 ——
/// 单库重算必然算少。`+1/-1` 只依赖本次动作的事实；下限夹在 0（`bump_use_count` 里），
/// 所以漂移只会偏大、不会变负。
pub fn apply_delta(conn: &Connection, delta: &TagDelta) -> Result<()> {
    /*
     * 直接 UPDATE，**不走 `bump_use_count`**：
     * 那个函数会回读一次 use_count，词典里没有这个 id 时就报错 ——
     * 而关联侧残留一个「已从词典删掉」的 tag_id 是**正常可能**的：
     * 标签是全局词典、关联在各库的 catalog 里，删词典条目不会回头清每个库。
     * 碰到不认识的 id 就影响 0 行、静默跳过。
     */
    let mut stmt = conn.prepare("UPDATE tags SET use_count = max(0, use_count + ?1) WHERE id = ?2")?;
    for id in &delta.added {
        stmt.execute(params![1, id])?;
    }
    for id in &delta.removed {
        stmt.execute(params![-1, id])?;
    }
    Ok(())
}

/// 词典全量（按使用次数倒序、同次数按名字）。
pub fn list_all(conn: &Connection) -> Result<Vec<Tag>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {TAG_COLS} FROM tags ORDER BY use_count DESC, name COLLATE NOCASE ASC"
    ))?;
    let rows = stmt.query_map([], row_to_tag)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 常用标签（给「标签输入框」的提示列表）。
pub fn list_tags(conn: &Connection, limit: usize) -> Result<Vec<Tag>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(&format!(
        "SELECT {TAG_COLS} FROM tags ORDER BY use_count DESC, name COLLATE NOCASE ASC LIMIT ?1"
    ))?;
    let rows = stmt.query_map([limit as i64], row_to_tag)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 词典里有多少个标签。
pub fn count_tags(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row("SELECT count(*) FROM tags", [], |r| r.get(0))?)
}

/// **取或建**：按折叠名找，找不到就建一个。返回 tag id。
///
/// 名字会先经 [`clean_name`]（去空白、查空、查长度）。
pub fn ensure_tag(conn: &Connection, name: &str, now_ms: i64) -> Result<i64> {
    let name = clean_name(name)?;
    let folded = fold_name(&name);
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM tags WHERE name_folded = ?1",
            [&folded],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
    {
        return Ok(id);
    }
    let total: i64 = count_tags(conn)?;
    if total >= MAX_TAGS {
        return Err(Error::TagLimit { limit: MAX_TAGS });
    }
    conn.execute(
        "INSERT INTO tags (name, name_folded, use_count, created_at) VALUES (?1, ?2, 0, ?3)",
        params![name, folded, now_ms],
    )?;
    Ok(conn.last_insert_rowid())
}

/// 批量 [`ensure_tag`]；返回与入参**一一对应**的 id 列表（含重复项）。
pub fn ensure_tags(conn: &Connection, names: &[String], now_ms: i64) -> Result<Vec<i64>> {
    names.iter().map(|n| ensure_tag(conn, n, now_ms)).collect()
}

/// 批量取或建，但**达到上限后跳过新名字**（AI 识别 / XMP 导入这类后台路径用）。
///
/// 返回（成功拿到 id 的标签，跳过的名字数）。已有标签即使满额也会返回；
/// 只有真正要新建的名字才会被跳过 —— 后台任务不该因为满额整批失败。
pub fn ensure_names_capped(
    conn: &Connection,
    names: &[String],
    now_ms: i64,
) -> Result<(Vec<Tag>, usize)> {
    let mut out = Vec::new();
    let mut skipped = 0usize;
    for name in names {
        match ensure_tag(conn, name, now_ms) {
            Ok(id) => out.push(
                tag_by_id(conn, id)?
                    .ok_or_else(|| Error::Unsupported("标签词典同步失败".into()))?,
            ),
            Err(Error::TagLimit { .. }) => skipped += 1,
            Err(error) => return Err(error),
        }
    }
    Ok((out, skipped))
}

/// 词典里有多少个**未使用**标签（`use_count = 0`）。
///
/// 注意这只看词典侧计数：目录标签与 sidecar 采纳不增加 `use_count`，
/// 所以「可安全清理」的集合必须再扣掉各库仍在引用的文字 —— 见 [`count_unused_except`]。
pub fn count_unused_tags(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row("SELECT count(*) FROM tags WHERE use_count = 0", [], |r| r.get(0))?)
}

/// 词典里 `use_count = 0`、且折叠名**不在 `keep`** 里的条目数（可安全清理）。
///
/// `keep` 由外壳层按各库仍在引用的文字汇总（照片来源 / 目录标签 / 禁止 / AI 词表）。
pub fn count_unused_except(conn: &Connection, keep: &std::collections::BTreeSet<String>) -> Result<i64> {
    let mut stmt = conn.prepare("SELECT name_folded FROM tags WHERE use_count = 0")?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
    let mut count = 0;
    for folded in rows {
        if !keep.contains(&folded?) {
            count += 1;
        }
    }
    Ok(count)
}

/// 清掉未使用标签，腾出名额。返回删除条数。
///
/// **只删 `use_count = 0`**：已用标签的关联在各库 `asset_tags` 里，跨库清理/合并
/// 是另一个功能，不在这里做（删了会让照片显示成 `#id`）。
///
/// 外壳层不要直接用它 —— 走 [`prune_unused_except`] 并传入各库仍在引用的文字，
/// 否则「只在目录上用过」或「sidecar 采纳进来的」词会被误删。
pub fn prune_unused_tags(conn: &Connection) -> Result<usize> {
    prune_unused_except(conn, &std::collections::BTreeSet::new())
}

/// 清掉 `use_count = 0` 的标签，但**保留 `keep` 里的折叠名**（各库仍在引用）。
pub fn prune_unused_except(
    conn: &Connection,
    keep: &std::collections::BTreeSet<String>,
) -> Result<usize> {
    let transaction = conn.unchecked_transaction()?;
    let candidates: Vec<(i64, String)> = {
        let mut stmt = transaction.prepare("SELECT id, name_folded FROM tags WHERE use_count = 0")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut removed = 0usize;
    for (id, folded) in candidates {
        if keep.contains(&folded) {
            continue;
        }
        removed += transaction.execute("DELETE FROM tags WHERE id = ?1", [id])?;
    }
    transaction.commit()?;
    Ok(removed)
}

/// 改词典并写一条**文字迁移日志**（同一个 app.db 事务）。
///
/// `target_id` 非空 = 合并（使用次数相加、源条目删除）；否则是改名。
/// 各库 catalog 的文字键不在这个事务里，外壳层按日志逐个应用，失败的留给下次打开重放。
/// 自动桶规则里引用旧文字的组也在同一事务里改掉（改规则要 bump revision 并重扫）。
pub fn rename_with_journal(
    conn: &Connection,
    source_id: i64,
    target_id: Option<i64>,
    new_name: &str,
    now_ms: i64,
) -> Result<i64> {
    let source = tag_by_id(conn, source_id)?
        .ok_or_else(|| Error::Unsupported("标签已不存在".into()))?;
    if target_id == Some(source_id) {
        return Ok(0);
    }
    let clean = clean_name(new_name)?;
    let folded = fold_name(&clean);
    let transaction = conn.unchecked_transaction()?;
    transaction.execute(
        "INSERT INTO tag_text_migrations(from_key, from_display, to_key, to_display, to_legacy_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            source.name_folded,
            source.name,
            folded,
            clean,
            target_id.unwrap_or(source_id),
            now_ms
        ],
    )?;
    let migration_id = transaction.last_insert_rowid();
    // 重放是幂等的，旧日志只是灾备；不无限增长（上限与决策见 `MAX_TAG_TEXT_MIGRATIONS`）。
    transaction.execute(
        "DELETE FROM tag_text_migrations WHERE id <= (SELECT coalesce(max(id), 0) FROM tag_text_migrations) - ?1",
        [MAX_TAG_TEXT_MIGRATIONS],
    )?;
    match target_id {
        Some(target) => {
            transaction.execute(
                "UPDATE tags SET use_count = use_count + (SELECT use_count FROM tags WHERE id = ?1) WHERE id = ?2",
                params![source_id, target],
            )?;
            transaction.execute("DELETE FROM tags WHERE id = ?1", [source_id])?;
        }
        None if folded != source.name_folded => {
            transaction.execute(
                "UPDATE tags SET name = ?1, name_folded = ?2 WHERE id = ?3",
                params![clean, folded, source_id],
            )?;
        }
        None => {
            transaction.execute(
                "UPDATE tags SET name = ?1 WHERE id = ?2",
                params![clean, source_id],
            )?;
        }
    }
    super::organization::rewrite_bucket_tag_rules(
        &transaction,
        &source.name_folded,
        &folded,
        now_ms,
    )?;
    transaction.commit()?;
    Ok(migration_id)
}

/// 还没确认落到各库的改名 / 合并日志（按发生顺序）。
pub fn pending_text_migrations(
    conn: &Connection,
    after_id: i64,
) -> Result<Vec<(i64, super::organization::TagTextMigration)>> {
    let mut stmt = conn.prepare(
        "SELECT id, from_key, from_display, to_key, to_display, to_legacy_id
         FROM tag_text_migrations WHERE id > ?1 ORDER BY id",
    )?;
    let rows = stmt.query_map([after_id], |r| {
        Ok((
            r.get(0)?,
            super::organization::TagTextMigration {
                from_key: r.get(1)?,
                from_display: r.get(2)?,
                to_key: r.get(3)?,
                to_display: r.get(4)?,
                to_legacy_id: r.get(5)?,
            },
        ))
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 把 `from_id` 合并进 `to_id`：使用次数相加，然后删掉源条目。
///
/// 只动词典；各库的文字键由 [`super::organization::apply_tag_text`] 改写。
pub fn merge_into(conn: &Connection, from_id: i64, to_id: i64) -> Result<()> {
    if from_id == to_id {
        return Ok(());
    }
    let transaction = conn.unchecked_transaction()?;
    transaction.execute(
        "UPDATE tags SET use_count = use_count + (SELECT use_count FROM tags WHERE id = ?1) WHERE id = ?2",
        params![from_id, to_id],
    )?;
    transaction.execute("DELETE FROM tags WHERE id = ?1", [from_id])?;
    transaction.commit()?;
    Ok(())
}

/// 按 id **补登记**词典条目（已知名字时用）。
///
/// 词典对齐用：`catalog.db` 里用到的 tag_id 若在 `app.db` 缺失，就按此补上。
/// 返回是否真的插入了。
pub fn register_tag_with_id(conn: &Connection, id: i64, name: &str, now_ms: i64) -> Result<bool> {
    let name = clean_name(name)?;
    let folded = fold_name(&name);
    let existing: Option<i64> = conn
        .query_row("SELECT id FROM tags WHERE id = ?1", [id], |r| r.get(0))
        .optional()?;
    if existing.is_some() {
        return Ok(false);
    }
    conn.execute(
        "INSERT INTO tags (id, name, name_folded, use_count, created_at) VALUES (?1, ?2, ?3, 0, ?4)",
        params![id, name, folded, now_ms],
    )?;
    Ok(true)
}

/// 未命名数字关联的**占位名**（崔总 2026-12-23 定）。
///
/// 它会出现在标签面板、筛选菜单与导出元数据里，所以要一眼看出「这不是真名」；
/// 用户用「改名」把它改成真名（改名会走文字迁移把 catalog 的文字键一起搬走）。
#[must_use]
pub fn unnamed_tag_name(id: i64) -> String {
    format!("未命名标签 #{id}")
}

/// [`register_unnamed_tag`] 的结果 —— 每一种都是**可判定的**，不是错误。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnnamedRegistration {
    /// 补登记成功。
    Registered,
    /// 词典里已经有这个 id，不需要补。
    AlreadyThere,
    /// 占位名撞了词典里另一个条目的折叠名 —— 不改名，只记为未载入。
    NameTaken,
    /// 词典已满（[`MAX_TAGS`]）—— 只记为未载入。
    AtLimit,
}

/// 把一个**词典里没有名字**的 tag id 按占位名补登记进去。
///
/// 补登记是「部分标签未载入」的恢复路径（规格 `specs/相片桶与标签系统排摸报告-…md` §C）：
/// 撞名 / 满额时**不抛异常**，只返回可判定的结果，由调用方计入「未载入」并提示用户。
pub fn register_unnamed_tag(conn: &Connection, id: i64, now_ms: i64) -> Result<UnnamedRegistration> {
    let exists = conn
        .query_row("SELECT 1 FROM tags WHERE id = ?1", [id], |_| Ok(()))
        .optional()?
        .is_some();
    if exists {
        return Ok(UnnamedRegistration::AlreadyThere);
    }
    let name = unnamed_tag_name(id);
    let folded = fold_name(&name);
    let taken = conn
        .query_row("SELECT 1 FROM tags WHERE name_folded = ?1", [&folded], |_| Ok(()))
        .optional()?
        .is_some();
    if taken {
        return Ok(UnnamedRegistration::NameTaken);
    }
    if count_tags(conn)? >= MAX_TAGS {
        return Ok(UnnamedRegistration::AtLimit);
    }
    conn.execute(
        "INSERT INTO tags (id, name, name_folded, use_count, created_at) VALUES (?1, ?2, ?3, 0, ?4)",
        params![id, name, folded, now_ms],
    )?;
    Ok(UnnamedRegistration::Registered)
}

/// 改名。目标折叠名已被**别的**标签占用 → [`Error::Unsupported`]。
pub fn rename_tag(conn: &Connection, id: i64, new_name: &str) -> Result<()> {
    let name = clean_name(new_name)?;
    let folded = fold_name(&name);
    let owner: Option<i64> = conn
        .query_row(
            "SELECT id FROM tags WHERE name_folded = ?1",
            [&folded],
            |r| r.get(0),
        )
        .optional()?;
    match owner {
        Some(other) if other != id => Err(Error::Unsupported(format!(
            "已存在同名标签（大小写不敏感）：{name}"
        ))),
        _ => {
            conn.execute(
                "UPDATE tags SET name = ?1, name_folded = ?2 WHERE id = ?3",
                params![name, folded, id],
            )?;
            Ok(())
        }
    }
}

/// 删除词典条目。返回是否删掉了（不存在则 `false`）。
///
/// **注意**：各库的 `asset_tags` 关联不会被连带删除（跨库）；上层应在删词典前
/// 先问清楚，或删完把残留关联当孤儿处理。
pub fn delete_tag(conn: &Connection, id: i64) -> Result<bool> {
    Ok(conn.execute("DELETE FROM tags WHERE id = ?1", [id])? > 0)
}

/// 使用次数增减（**下限 0**，不会变负）。返回新值。
pub fn bump_use_count(conn: &Connection, id: i64, delta: i64) -> Result<i64> {
    conn.execute(
        "UPDATE tags SET use_count = max(0, use_count + ?1) WHERE id = ?2",
        params![delta, id],
    )?;
    Ok(
        conn.query_row("SELECT use_count FROM tags WHERE id = ?1", [id], |r| {
            r.get(0)
        })?,
    )
}

/// 直接设定使用次数（重算用，比 `+1/-1` 更不容易漂移）。
pub fn set_use_count(conn: &Connection, id: i64, value: i64) -> Result<()> {
    conn.execute(
        "UPDATE tags SET use_count = ?1 WHERE id = ?2",
        params![value.max(0), id],
    )?;
    Ok(())
}

// ══════════════════════════════════════════════════════════════════
// 关联侧（catalog.db）
// ══════════════════════════════════════════════════════════════════

/// 一次 `set_tags` 的差量：新增了哪些、去掉了哪些（都给调用方去同步 `use_count`）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TagDelta {
    /// 本次**新挂上**的 tag id（此前没有的）。
    pub added: Vec<i64>,
    /// 本次**摘掉**的 tag id。
    pub removed: Vec<i64>,
}

impl TagDelta {
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.removed.is_empty()
    }
}

/// 规范化的有效投影差量；一个 ID 最多计一次。
pub fn projected_delta(before:&[i64],after:&[i64])->TagDelta {
    let before=before.iter().copied().collect::<std::collections::BTreeSet<_>>();let after=after.iter().copied().collect::<std::collections::BTreeSet<_>>();
    TagDelta{added:after.difference(&before).copied().collect(),removed:before.difference(&after).copied().collect()}
}
pub fn ensure_names(conn:&Connection,names:&[String],now:i64)->Result<Vec<Tag>> {
    if names.len()>4096 {return Err(Error::Unsupported("标签词典同步超过上限".into()));}
    let mut out=Vec::new();for name in names {let id=ensure_tag(conn,name,now)?;out.push(tag_by_id(conn,id)?.ok_or_else(||Error::Unsupported("标签词典同步失败".into()))?);}Ok(out)
}

/// 给一张照片挂一个标签。返回是否**新挂上**（重复挂返回 `false`）。
pub fn attach_tag(conn: &Connection, asset_id: i64, tag_id: i64, now_ms: i64) -> Result<bool> {
    let n = conn.execute(
        "INSERT OR IGNORE INTO asset_tags (asset_id, tag_id, tagged_at) VALUES (?1, ?2, ?3)",
        params![asset_id, tag_id, now_ms],
    )?;
    Ok(n > 0)
}

/// 批量挂标签；返回**新挂上**的那些 id（用于同步 `use_count`）。
pub fn attach_tags(
    conn: &Connection,
    asset_id: i64,
    tag_ids: &[i64],
    now_ms: i64,
) -> Result<Vec<i64>> {
    let mut added = Vec::new();
    for &tag_id in tag_ids {
        if attach_tag(conn, asset_id, tag_id, now_ms)? {
            added.push(tag_id);
        }
    }
    Ok(added)
}

/// 摘掉一个标签；返回是否**真的摘掉**（本来就没挂则 `false`）。
pub fn detach_tag(conn: &Connection, asset_id: i64, tag_id: i64) -> Result<bool> {
    Ok(conn.execute(
        "DELETE FROM asset_tags WHERE asset_id = ?1 AND tag_id = ?2",
        params![asset_id, tag_id],
    )? > 0)
}

/// 批量摘标签；返回**真的摘掉**的那些 id。
pub fn detach_tags(conn: &Connection, asset_id: i64, tag_ids: &[i64]) -> Result<Vec<i64>> {
    let mut removed = Vec::new();
    for &tag_id in tag_ids {
        if detach_tag(conn, asset_id, tag_id)? {
            removed.push(tag_id);
        }
    }
    Ok(removed)
}

/// 把一张照片的标签**设成给定集合**（UI 里「编辑标签」的语义）。
///
/// 入参里的重复 id 会去重；返回差量。
pub fn set_tags(
    conn: &Connection,
    asset_id: i64,
    tag_ids: &[i64],
    now_ms: i64,
) -> Result<TagDelta> {
    let mut wanted: Vec<i64> = tag_ids.to_vec();
    wanted.sort_unstable();
    wanted.dedup();

    let current = tags_of_asset(conn, asset_id)?;
    let added: Vec<i64> = wanted
        .iter()
        .copied()
        .filter(|id| !current.contains(id))
        .collect();
    let removed: Vec<i64> = current
        .iter()
        .copied()
        .filter(|id| !wanted.contains(id))
        .collect();

    for &id in &added {
        attach_tag(conn, asset_id, id, now_ms)?;
    }
    for &id in &removed {
        detach_tag(conn, asset_id, id)?;
    }
    Ok(TagDelta { added, removed })
}

/// 一张照片身上的 tag id（**升序**，便于比较与测试）。
pub fn tags_of_asset(conn: &Connection, asset_id: i64) -> Result<Vec<i64>> {
    let mut stmt =
        conn.prepare("SELECT tag_id FROM asset_tags WHERE asset_id = ?1 ORDER BY tag_id")?;
    let rows = stmt.query_map([asset_id], |r| r.get::<_, i64>(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 一个标签下的 asset id（分页）。`limit` 为 0 表示不限。
pub fn assets_with_tag(
    conn: &Connection,
    tag_id: i64,
    limit: usize,
    offset: usize,
) -> Result<Vec<i64>> {
    let sql =
        "SELECT asset_id FROM effective_photo_tag_ids WHERE tag_id = ?1 ORDER BY asset_id LIMIT ?2 OFFSET ?3";
    let limit = if limit == 0 { -1 } else { limit as i64 };
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params![tag_id, limit, offset as i64], |r| {
        r.get::<_, i64>(0)
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 词典的**版本位点**（`app.db` 的 `app_meta.tag_dictionary_epoch`）。
///
/// 由 `tags` 表上的三个触发器维护（`app_0013_tag_dictionary_epoch.sql`）——
/// 词典真的变了（增 / 改名 / 删）才 bump。各库的 `sync_legacy_terms` 靠它判断
/// 「要不要重跑一遍投影」，位点没变就整趟跳过。
///
/// **改词典必须走 `tags` 表**（`ensure_tag` / `prune_unused_except` / `rename_with_journal`
/// / `register_unnamed_tag` 都是）；绕过它直接写别的表会让映射静默不更新。
pub fn dictionary_epoch(conn: &Connection) -> Result<i64> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_meta WHERE key = 'tag_dictionary_epoch'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw.and_then(|value| value.parse().ok()).unwrap_or(0))
}

/// 本库**用到了哪些** tag id（升序）。词典对齐用。
pub fn distinct_tag_ids(conn: &Connection) -> Result<Vec<i64>> {
    let mut stmt = conn.prepare("SELECT DISTINCT tag_id FROM asset_tags ORDER BY tag_id")?;
    let rows = stmt.query_map([], |r| r.get::<_, i64>(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 本库**有效**照片标签用到的文字键（升序）—— `tag_unloaded` 用它与词典比对。
///
/// 判据与 `effective_photo_tags` 视图一致（屏蔽盖住所有来源、AI 结果失效则不算），
/// 只是不 join `tag_terms`，所以拿的是键而不是显示名。
pub fn effective_tag_keys(conn: &Connection) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT tag_key FROM effective_photo_tags ORDER BY tag_key",
    )?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 本库**未命名**的数字关联（`asset_tags` 里有、`tag_terms` 没有对应 `legacy_tag_id`）。
///
/// 补登记之后这个集合应该为空；不为空说明补登记被拒（撞名 / 满额），
/// 这些照片的导出与 sidecar 写出会被跳过并提示用户。
pub fn unnamed_tag_ids(conn: &Connection) -> Result<Vec<i64>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT a.tag_id FROM asset_tags a
         WHERE NOT EXISTS (SELECT 1 FROM tag_terms t WHERE t.legacy_tag_id = a.tag_id)
         ORDER BY a.tag_id",
    )?;
    let rows = stmt.query_map([], |r| r.get::<_, i64>(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 本库每个标签的**实际用量**（tag_id, 张数），升序。
///
/// 这是 `use_count` 的**真相源**（关联在本地表，一次 GROUP BY 就全出来）；
/// 拿它去 `app.db` 用 [`set_use_count`] 重算，比上下增减更不容易漂移。
pub fn tag_usage(conn: &Connection) -> Result<Vec<(i64, i64)>> {
    let mut stmt =
        conn.prepare("SELECT tag_id, count(*) FROM effective_photo_tag_ids GROUP BY tag_id ORDER BY tag_id")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 摘掉本库里**指定 tag ids 之外**的关联（词典里删了词之后清残留）。
///
/// 返回清掉的关联条数。`keep` 为空 = 清掉全部关联（谨慎使用）。
pub fn prune_tags_except(conn: &Connection, keep: &[i64]) -> Result<usize> {
    if keep.is_empty() {
        return Ok(conn.execute("DELETE FROM asset_tags", [])?);
    }
    // SQLite 的参数个数有上限，分批删：按「不在白名单里」筛。
    let mut removed = 0usize;
    let mut stmt = conn.prepare("SELECT DISTINCT tag_id FROM asset_tags")?;
    let used: Vec<i64> = stmt
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    for id in used {
        if !keep.contains(&id) {
            removed += conn.execute("DELETE FROM asset_tags WHERE tag_id = ?1", [id])?;
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::migration::{self, DbKind};
    use crate::store::pragma;

    const T0: i64 = 1_789_516_800_000; // 2026-09-15 前后，固定值便于断言

    fn app() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        pragma::apply(&conn, false).unwrap();
        migration::apply(&mut conn, DbKind::App, migration::Backups::none(), T0).unwrap();
        conn
    }

    fn catalog() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        pragma::apply(&conn, false).unwrap();
        migration::apply(&mut conn, DbKind::Catalog, migration::Backups::none(), T0).unwrap();
        conn
    }

    /// 造一张最小资产（`assets` 只有 imported_at / updated_at 是必填）。
    fn asset(conn: &Connection) -> i64 {
        conn.execute(
            "INSERT INTO assets (imported_at, updated_at) VALUES (?1, ?1)",
            [T0],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    // ---------- 搜索（输入即搜） ----------

    #[test]
    fn search_matches_substring_case_insensitively() {
        let conn = app();
        ensure_tag(&conn, "Travel", T0).unwrap();
        ensure_tag(&conn, "TRavel 2026", T0).unwrap();
        ensure_tag(&conn, "家庭", T0).unwrap();

        let hits = search_tags(&conn, "trav", 10).unwrap();
        let names: Vec<&str> = hits.iter().map(|t| t.name.as_str()).collect();
        assert!(names.contains(&"Travel"));
        assert!(names.contains(&"TRavel 2026"), "子串命中，且大小写无关");
        assert!(!names.contains(&"家庭"));

        // 中文子串
        let cn = search_tags(&conn, "庭", 10).unwrap();
        assert_eq!(cn.len(), 1);
        assert_eq!(cn[0].name, "家庭");
    }

    #[test]
    fn search_with_empty_query_lists_most_used_first() {
        let conn = app();
        let a = ensure_tag(&conn, "旅行", T0).unwrap();
        let b = ensure_tag(&conn, "旅行拍立得", T0).unwrap();
        let _ = b;
        bump_use_count(&conn, a, 5).unwrap();

        let all = search_tags(&conn, "   ", 10).unwrap();
        assert_eq!(all.len(), 2, "空查询 = 列出全部");
        assert_eq!(all[0].name, "旅行", "用得多的在前");
    }

    #[test]
    fn search_escapes_like_wildcards() {
        let conn = app();
        ensure_tag(&conn, "50% off", T0).unwrap();
        ensure_tag(&conn, "50x off", T0).unwrap();
        ensure_tag(&conn, "a_b", T0).unwrap();
        ensure_tag(&conn, "axb", T0).unwrap();

        let percent = search_tags(&conn, "50%", 10).unwrap();
        assert_eq!(percent.len(), 1, "% 不该被当成通配符");
        assert_eq!(percent[0].name, "50% off");

        let underscore = search_tags(&conn, "a_b", 10).unwrap();
        assert_eq!(underscore.len(), 1, "_ 不该被当成单字符通配");
        assert_eq!(underscore[0].name, "a_b");

        // 末尾单个反斜杠：转义没做对的话这里会把 ESCAPE 的语义撑破
        ensure_tag(&conn, "back\\", T0).unwrap();
        let back = search_tags(&conn, "back\\", 10).unwrap();
        assert_eq!(back.len(), 1);
    }

    #[test]
    fn search_respects_limit_and_zero() {
        let conn = app();
        for i in 0..5 {
            ensure_tag(&conn, &format!("tag-{i}"), T0).unwrap();
        }
        assert_eq!(search_tags(&conn, "tag", 2).unwrap().len(), 2);
        assert!(search_tags(&conn, "tag", 0).unwrap().is_empty(), "limit=0 不倒整个词典");
        assert!(search_tags(&conn, "没有这个", 10).unwrap().is_empty());
    }

    #[test]
    fn escape_like_only_touches_wildcards() {
        assert_eq!(escape_like("plain"), "plain");
        assert_eq!(escape_like("a%b"), "a\\%b");
        assert_eq!(escape_like("a_b"), "a\\_b");
        assert_eq!(escape_like("a\\b"), "a\\\\b");
        assert_eq!(escape_like("旅行%"), "旅行\\%");
    }

    // ---------- 使用次数同步 ----------

    #[test]
    fn apply_delta_bumps_up_and_down_and_never_goes_negative() {
        let conn = app();
        let id = ensure_tag(&conn, "旅行", T0).unwrap();

        apply_delta(
            &conn,
            &TagDelta {
                added: vec![id, id],
                removed: vec![],
            },
        )
        .unwrap();
        assert_eq!(tag_by_id(&conn, id).unwrap().unwrap().use_count, 2);

        apply_delta(
            &conn,
            &TagDelta {
                added: vec![],
                removed: vec![id],
            },
        )
        .unwrap();
        assert_eq!(tag_by_id(&conn, id).unwrap().unwrap().use_count, 1);

        // 减多了也不能变负（下限 0）
        apply_delta(
            &conn,
            &TagDelta {
                added: vec![],
                removed: vec![id, id, id],
            },
        )
        .unwrap();
        assert_eq!(tag_by_id(&conn, id).unwrap().unwrap().use_count, 0);
    }

    #[test]
    fn apply_delta_ignores_unknown_ids() {
        let conn = app();
        // 关联侧说有 999 号标签，但词典里没有（跨库/被删的痕迹）——不该 panic
        apply_delta(
            &conn,
            &TagDelta {
                added: vec![999],
                removed: vec![1000],
            },
        )
        .unwrap();
    }

    // ---------- 折叠与命名 ----------

    #[test]
    fn fold_is_nfc_and_lowercase() {
        assert_eq!(fold_name("Trip"), "trip");
        assert_eq!(fold_name("  TRIP "), "  trip ");
        // NFC：组合字符与预组合字符折叠后相等（macOS 上可能给 NFD）
        assert_eq!(fold_name("cafe\u{301}"), fold_name("café"));
        // 中文不受影响
        assert_eq!(fold_name("旅行"), "旅行");
    }

    #[test]
    fn clean_name_rejects_empty_and_too_long() {
        assert!(clean_name("").is_err());
        assert!(clean_name("   ").is_err());
        assert!(clean_name("\t\n").is_err());
        assert_eq!(clean_name("  trip  ").unwrap(), "trip");
        assert_eq!(clean_name("旅行").unwrap(), "旅行");

        let ok = "字".repeat(MAX_TAG_NAME_CHARS);
        assert!(clean_name(&ok).is_ok(), "刚好到上限应当接受");
        let too_long = "字".repeat(MAX_TAG_NAME_CHARS + 1);
        assert!(clean_name(&too_long).is_err(), "超一个字符就该拒绝");
        // 长度按**字符**算，不是字节：63 个汉字 = 189 字节，仍然合法
        assert!(clean_name(&"汉".repeat(63)).is_ok());
    }

    // ---------- 词典 ----------

    #[test]
    fn ensure_tag_is_idempotent_and_case_insensitive() {
        let conn = app();
        let a = ensure_tag(&conn, "Travel", T0).unwrap();
        let b = ensure_tag(&conn, "travel", T0 + 1).unwrap();
        let c = ensure_tag(&conn, "TRAVEL", T0 + 2).unwrap();
        assert_eq!((a, b, c), (a, a, a), "大小写不同不应新建");
        assert_eq!(count_tags(&conn).unwrap(), 1);

        // 展示名保留**第一次**输入的写法
        let t = tag_by_id(&conn, a).unwrap().unwrap();
        assert_eq!(t.name, "Travel");
        assert_eq!(t.use_count, 0);
        assert_eq!(t.created_at, T0);
    }

    #[test]
    fn ensure_tag_dedupes_nfc_variants() {
        let conn = app();
        let composed = ensure_tag(&conn, "café", T0).unwrap(); // é 预组合
        let decomposed = ensure_tag(&conn, "cafe\u{301}", T0).unwrap(); // e + 组合重音
        assert_eq!(composed, decomposed);
        assert_eq!(count_tags(&conn).unwrap(), 1, "NFC 变体应归一");
    }

    #[test]
    fn ensure_tag_trims_but_keeps_inner_spaces() {
        let conn = app();
        let id = ensure_tag(&conn, "  golden hour  ", T0).unwrap();
        assert_eq!(tag_by_id(&conn, id).unwrap().unwrap().name, "golden hour");
        // 再输入带不同首尾空白的形式 → 同一个
        assert_eq!(ensure_tag(&conn, "golden hour", T0).unwrap(), id);
    }

    #[test]
    fn ensure_tag_rejects_bad_names() {
        let conn = app();
        assert!(ensure_tag(&conn, "   ", T0).is_err());
        assert!(ensure_tag(&conn, &"x".repeat(65), T0).is_err());
        assert_eq!(count_tags(&conn).unwrap(), 0, "被拒绝的输入不该留下记录");
    }

    #[test]
    fn list_orders_by_use_count_then_name() {
        let conn = app();
        let a = ensure_tag(&conn, "beta", T0).unwrap();
        let b = ensure_tag(&conn, "Alpha", T0).unwrap();
        let c = ensure_tag(&conn, "zeta", T0).unwrap();
        bump_use_count(&conn, b, 3).unwrap();
        bump_use_count(&conn, c, 3).unwrap();
        bump_use_count(&conn, a, 1).unwrap();

        let all: Vec<String> = list_all(&conn)
            .unwrap()
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert_eq!(all, vec!["Alpha", "zeta", "beta"], "先按次数，再按名字");
        assert_eq!(list_tags(&conn, 2).unwrap().len(), 2);
        assert!(
            list_tags(&conn, 0).unwrap().is_empty(),
            "limit=0 返回空而不是全部"
        );
    }

    #[test]
    fn rename_moves_name_and_rejects_collision() {
        let conn = app();
        let a = ensure_tag(&conn, "trip", T0).unwrap();
        let b = ensure_tag(&conn, "vacation", T0).unwrap();

        rename_tag(&conn, a, "  JOURNEY ").unwrap();
        let t = tag_by_id(&conn, a).unwrap().unwrap();
        assert_eq!(
            (t.name.as_str(), t.name_folded.as_str()),
            ("JOURNEY", "journey")
        );

        // 与别的标签撞折叠名 → 拒绝
        let err = rename_tag(&conn, a, "Vacation").unwrap_err();
        assert!(matches!(err, Error::Unsupported(_)), "应报冲突：{err:?}");
        assert_eq!(tag_by_id(&conn, a).unwrap().unwrap().name, "JOURNEY");

        // 改成自己（不同大小写）是允许的
        rename_tag(&conn, a, "journey").unwrap();
        assert_eq!(tag_by_id(&conn, a).unwrap().unwrap().name, "journey");
        assert!(tag_by_id(&conn, b).unwrap().is_some());
    }

    #[test]
    fn bump_use_count_never_goes_negative() {
        let conn = app();
        let id = ensure_tag(&conn, "x", T0).unwrap();
        assert_eq!(bump_use_count(&conn, id, 2).unwrap(), 2);
        assert_eq!(bump_use_count(&conn, id, -1).unwrap(), 1);
        assert_eq!(bump_use_count(&conn, id, -5).unwrap(), 0, "下限是 0");
        set_use_count(&conn, id, -3).unwrap();
        assert_eq!(tag_by_id(&conn, id).unwrap().unwrap().use_count, 0);
        set_use_count(&conn, id, 7).unwrap();
        assert_eq!(tag_by_id(&conn, id).unwrap().unwrap().use_count, 7);
    }

    #[test]
    fn prune_unused_keeps_words_a_catalog_still_references() {
        let conn = app();
        let directory_word = ensure_tag(&conn, "目录词", T0).unwrap();
        let unused = ensure_tag(&conn, "无用词", T0).unwrap();
        let kept: std::collections::BTreeSet<String> =
            ["目录词".to_string()].into_iter().collect();
        assert_eq!(count_unused_except(&conn, &kept).unwrap(), 1);
        assert_eq!(prune_unused_except(&conn, &kept).unwrap(), 1);
        assert!(tag_by_id(&conn, directory_word).unwrap().is_some());
        assert!(tag_by_id(&conn, unused).unwrap().is_none());
    }

    #[test]
    fn rename_with_journal_merges_counts_and_records_the_migration() {
        let conn = app();
        let from = ensure_tag(&conn, "旅行", T0).unwrap();
        let to = ensure_tag(&conn, "远行", T0).unwrap();
        set_use_count(&conn, from, 2).unwrap();
        set_use_count(&conn, to, 3).unwrap();
        rename_with_journal(&conn, from, Some(to), "远行", T0).unwrap();
        assert!(tag_by_id(&conn, from).unwrap().is_none());
        assert_eq!(tag_by_id(&conn, to).unwrap().unwrap().use_count, 5);
        let pending = pending_text_migrations(&conn, 0).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].1.from_key, "旅行");
        assert_eq!(pending[0].1.to_key, "远行");
        assert_eq!(pending[0].1.to_legacy_id, Some(to));
    }

    #[test]
    fn rename_with_journal_keeps_the_id_and_only_changes_the_display_name() {
        let conn = app();
        let id = ensure_tag(&conn, "Travel", T0).unwrap();
        rename_with_journal(&conn, id, None, "旅行", T0).unwrap();
        let renamed = tag_by_id(&conn, id).unwrap().unwrap();
        assert_eq!(renamed.name, "旅行");
        assert_eq!(renamed.name_folded, "旅行");
        let pending = pending_text_migrations(&conn, 0).unwrap();
        assert_eq!(pending[0].1.to_legacy_id, Some(id));
    }

    #[test]
    fn delete_tag_reports_whether_it_existed() {
        let conn = app();
        let id = ensure_tag(&conn, "temp", T0).unwrap();
        assert!(delete_tag(&conn, id).unwrap());
        assert!(!delete_tag(&conn, id).unwrap(), "再删就没有了");
        assert!(tag_by_id(&conn, id).unwrap().is_none());
    }

    #[test]
    fn tags_by_ids_keeps_order_and_skips_missing() {
        let conn = app();
        let a = ensure_tag(&conn, "a", T0).unwrap();
        let b = ensure_tag(&conn, "b", T0).unwrap();
        let got = tags_by_ids(&conn, &[b, 9999, a]).unwrap();
        assert_eq!(
            got.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
            vec!["b", "a"],
            "顺序跟随入参，缺失的跳过"
        );
        assert!(tags_by_ids(&conn, &[]).unwrap().is_empty());
    }

    #[test]
    fn ensure_tags_maps_one_to_one() {
        let conn = app();
        let ids = ensure_tags(
            &conn,
            &["a".to_string(), "A".to_string(), "b".to_string()],
            T0,
        )
        .unwrap();
        assert_eq!(ids.len(), 3);
        assert_eq!(ids[0], ids[1], "折叠相同的两个输入给同一个 id");
        assert_ne!(ids[0], ids[2]);
        assert_eq!(count_tags(&conn).unwrap(), 2);
    }

    // ---------- 关联 ----------

    #[test]
    fn attach_is_idempotent_and_reports_new() {
        let conn = catalog();
        let a = asset(&conn);
        assert!(attach_tag(&conn, a, 7, T0).unwrap(), "第一次是真挂上");
        assert!(!attach_tag(&conn, a, 7, T0 + 9).unwrap(), "重复挂不算新增");
        assert_eq!(tags_of_asset(&conn, a).unwrap(), vec![7]);

        // 时间戳保留第一次的（不因重复挂而刷新）
        let at: i64 = conn
            .query_row(
                "SELECT tagged_at FROM asset_tags WHERE asset_id = ?1 AND tag_id = 7",
                [a],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(at, T0);

        let added = attach_tags(&conn, a, &[7, 8, 8, 9], T0).unwrap();
        assert_eq!(added, vec![8, 9], "只报新挂上的");
        assert_eq!(tags_of_asset(&conn, a).unwrap(), vec![7, 8, 9]);
    }

    #[test]
    fn detach_reports_removed() {
        let conn = catalog();
        let a = asset(&conn);
        attach_tags(&conn, a, &[1, 2, 3], T0).unwrap();
        assert!(detach_tag(&conn, a, 2).unwrap());
        assert!(!detach_tag(&conn, a, 2).unwrap(), "再摘就没有了");
        assert!(!detach_tag(&conn, a, 42).unwrap(), "本来就没挂");
        assert_eq!(detach_tags(&conn, a, &[1, 42]).unwrap(), vec![1]);
        assert_eq!(tags_of_asset(&conn, a).unwrap(), vec![3]);
    }

    #[test]
    fn set_tags_computes_delta() {
        let conn = catalog();
        let a = asset(&conn);
        attach_tags(&conn, a, &[1, 2, 3], T0).unwrap();

        // 1,2,3 → 2,3,4：新增 4，去掉 1
        let d = set_tags(&conn, a, &[2, 3, 4], T0 + 1).unwrap();
        assert_eq!(d.added, vec![4]);
        assert_eq!(d.removed, vec![1]);
        assert!(!d.is_empty());
        assert_eq!(tags_of_asset(&conn, a).unwrap(), vec![2, 3, 4]);

        // 入参去重：4 写两遍只算一次；2、3 不在目标集合里，要摘掉
        let d2 = set_tags(&conn, a, &[4, 4], T0 + 2).unwrap();
        assert!(d2.added.is_empty(), "4 已在身上，不该算新增：{d2:?}");
        assert_eq!(d2.removed, vec![2, 3]);
        assert_eq!(tags_of_asset(&conn, a).unwrap(), vec![4]);

        // 幂等：同一个集合再设一次，应当完全无变化
        let again = set_tags(&conn, a, &[4], T0 + 3).unwrap();
        assert!(again.is_empty(), "重复设置同一集合应无差量：{again:?}");

        // 清空
        let d3 = set_tags(&conn, a, &[], T0 + 4).unwrap();
        assert_eq!(d3.removed, vec![4]);
        assert!(tags_of_asset(&conn, a).unwrap().is_empty());

        // 空 → 空：无事发生
        assert!(set_tags(&conn, a, &[], T0 + 5).unwrap().is_empty());
    }

    #[test]
    fn tags_are_per_asset() {
        let conn = catalog();
        let a = asset(&conn);
        let b = asset(&conn);
        attach_tags(&conn, a, &[1, 2], T0).unwrap();
        attach_tags(&conn, b, &[2, 3], T0).unwrap();
        assert_eq!(tags_of_asset(&conn, a).unwrap(), vec![1, 2]);
        assert_eq!(tags_of_asset(&conn, b).unwrap(), vec![2, 3]);
        assert_eq!(assets_with_tag(&conn, 2, 0, 0).unwrap(), vec![a, b]);
        assert_eq!(assets_with_tag(&conn, 1, 0, 0).unwrap(), vec![a]);
        assert!(assets_with_tag(&conn, 99, 0, 0).unwrap().is_empty());
    }

    #[test]
    fn assets_with_tag_pages() {
        let conn = catalog();
        let ids: Vec<i64> = (0..5).map(|_| asset(&conn)).collect();
        for id in &ids {
            attach_tag(&conn, *id, 5, T0).unwrap();
        }
        assert_eq!(
            assets_with_tag(&conn, 5, 2, 0).unwrap(),
            vec![ids[0], ids[1]]
        );
        assert_eq!(
            assets_with_tag(&conn, 5, 2, 2).unwrap(),
            vec![ids[2], ids[3]]
        );
        assert_eq!(assets_with_tag(&conn, 5, 2, 4).unwrap(), vec![ids[4]]);
        assert!(assets_with_tag(&conn, 5, 2, 9).unwrap().is_empty());
        assert_eq!(
            assets_with_tag(&conn, 5, 0, 0).unwrap().len(),
            5,
            "limit=0 不限"
        );
    }

    #[test]
    fn deleting_asset_cascades_associations() {
        let conn = catalog();
        let a = asset(&conn);
        let b = asset(&conn);
        attach_tags(&conn, a, &[1, 2], T0).unwrap();
        attach_tags(&conn, b, &[2], T0).unwrap();

        conn.execute("DELETE FROM assets WHERE id = ?1", [a])
            .unwrap();
        assert!(
            tags_of_asset(&conn, a).unwrap().is_empty(),
            "关联应随资产级联删除"
        );
        assert_eq!(assets_with_tag(&conn, 2, 0, 0).unwrap(), vec![b]);
    }

    #[test]
    fn usage_and_distinct_ids() {
        let conn = catalog();
        let a = asset(&conn);
        let b = asset(&conn);
        attach_tags(&conn, a, &[10, 20], T0).unwrap();
        attach_tags(&conn, b, &[20], T0).unwrap();
        assert_eq!(distinct_tag_ids(&conn).unwrap(), vec![10, 20]);
        assert_eq!(tag_usage(&conn).unwrap(), vec![(10, 1), (20, 2)]);
    }

    #[test]
    fn prune_keeps_only_whitelisted_tags() {
        let conn = catalog();
        let a = asset(&conn);
        attach_tags(&conn, a, &[1, 2, 3], T0).unwrap();

        assert_eq!(
            prune_tags_except(&conn, &[2, 3]).unwrap(),
            1,
            "清掉 1 一处关联"
        );
        assert_eq!(tags_of_asset(&conn, a).unwrap(), vec![2, 3]);

        assert_eq!(
            prune_tags_except(&conn, &[2, 3]).unwrap(),
            0,
            "已干净则是 0"
        );
        assert_eq!(prune_tags_except(&conn, &[]).unwrap(), 2, "空白名单 = 全清");
        assert!(tags_of_asset(&conn, a).unwrap().is_empty());
    }

    // ---------- 跨库：词典对齐 ----------

    #[test]
    fn dictionary_alignment_flow() {
        // 库里有 7 / 8 两个关联，但 app.db 词典是空的（catalog 被单独搬过来的情形）
        let cat = catalog();
        let a = asset(&cat);
        attach_tags(&cat, a, &[7, 8], T0).unwrap();

        let app_conn = app();
        assert!(tag_by_id(&app_conn, 7).unwrap().is_none(), "本来查不到");

        // 对齐：按 id 补登记
        let used = distinct_tag_ids(&cat).unwrap();
        assert_eq!(used, vec![7, 8]);
        for id in &used {
            register_tag_with_id(&app_conn, *id, &format!("tag-{id}"), T0).unwrap();
        }
        assert_eq!(tag_by_id(&app_conn, 7).unwrap().unwrap().name, "tag-7");
        // 重复对齐是幂等的
        assert!(!register_tag_with_id(&app_conn, 7, "别的名字", T0).unwrap());
        assert_eq!(tag_by_id(&app_conn, 7).unwrap().unwrap().name, "tag-7");

        // 用本库用量重算 use_count
        for (id, n) in tag_usage(&cat).unwrap() {
            set_use_count(&app_conn, id, n).unwrap();
        }
        let all = list_all(&app_conn).unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|t| t.use_count == 1));
    }

    #[test]
    fn missing_dictionary_entry_is_not_an_error() {
        // 词典里删过词、库里还留着关联：这是**允许**的状态，不该报错
        let cat = catalog();
        let a = asset(&cat);
        attach_tag(&cat, a, 4242, T0).unwrap();
        let app_conn = app();
        assert!(tags_by_ids(&app_conn, &[4242]).unwrap().is_empty());
        assert_eq!(tags_of_asset(&cat, a).unwrap(), vec![4242]);
    }

    // ---------- 与 assets 的其它字段共存 ----------

    #[test]
    fn v2_marking_columns_have_sane_defaults() {
        let conn = catalog();
        let a = asset(&conn);
        let (label, like_state, lock): (Option<String>, Option<String>, i64) = conn
            .query_row(
                "SELECT color_label, like_state, lock_level FROM assets WHERE id = ?1",
                [a],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!(label.is_none(), "色标默认未设");
        assert!(like_state.is_none(), "喜欢默认未设");
        assert_eq!(lock, 0, "锁默认是 0（无锁）");

        // 写进去再读回来（含中文与非法范围值之外的合法值）
        conn.execute(
            "UPDATE assets SET color_label = 'purple', like_state = 'like', lock_level = 2,
             author = '张三', description = '海边的清晨', gps_lat = 22.3, gps_lon = 114.2,
             country = '中国', province_state = '香港', city = '西贡', sublocation = '码头',
             taken_at_offset_min = 480 WHERE id = ?1",
            [a],
        )
        .unwrap();
        let (author, desc, off): (String, String, i64) = conn
            .query_row(
                "SELECT author, description, taken_at_offset_min FROM assets WHERE id = ?1",
                [a],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            (author.as_str(), desc.as_str(), off),
            ("张三", "海边的清晨", 480)
        );
    }

    #[test]
    fn v2_fts_indexes_description_but_not_tags() {
        let conn = catalog();
        let a = asset(&conn);
        conn.execute(
            "INSERT INTO assets_fts(rowid, file_name, camera, lens, description)
             VALUES (?1, 'MYP0001.jpg', 'Panasonic DC-S5', 'Lumix 20-60', ?2)",
            params![a, "海边清晨的码头"],
        )
        .unwrap();

        // 中文 ≥3 字能搜到（trigram 的分词下限）
        let n: i64 = conn
            .query_row(
                "SELECT count(*) FROM assets_fts WHERE assets_fts MATCH '清晨的'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 1, "description 应当进得了索引");

        // 短词（<3 字符）搜不到 —— 这是 trigram 的已知限制，搜索实现时要 LIKE 兜底
        let short: i64 = conn
            .query_row(
                "SELECT count(*) FROM assets_fts WHERE assets_fts MATCH '海边'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(short, 0, "已记录的限制：2 字查询搜不到");

        // v1 的老列（file_name / camera / lens）照旧可用
        let f: i64 = conn
            .query_row(
                "SELECT count(*) FROM assets_fts WHERE assets_fts MATCH 'MYP0001'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(f, 1);
    }

    #[test]
    fn v2_migration_carries_old_fts_rows_over() {
        // 模拟「已经是 v1 且有数据」的库升级到 v2：FTS 重建后旧行要还在
        let mut conn = Connection::open_in_memory().unwrap();
        pragma::apply(&conn, false).unwrap();

        // 只跑 v1
        let v1 = &crate::store::migration::CATALOG_MIGRATIONS[..1];
        conn.execute_batch(v1[0].sql).unwrap();
        conn.execute(
            "INSERT INTO assets (imported_at, updated_at) VALUES (?1, ?1)",
            [T0],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO assets_fts(rowid, file_name, camera, lens) VALUES (?1, 'OLD0001.jpg', 'Nikon Z6', '50mm')",
            [id],
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 1_i64).unwrap();

        // 再走正常迁移路径升级（**不写死到哪一版**：以后再加迁移这条测试不该跟着改）
        let out =
            migration::apply(&mut conn, DbKind::Catalog, migration::Backups::none(), T0).unwrap();
        assert!(
            out.applied.contains(&2),
            "v2 必须跑过，实际跑了 {:?}",
            out.applied
        );

        let n: i64 = conn
            .query_row(
                "SELECT count(*) FROM assets_fts WHERE assets_fts MATCH 'OLD0001'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 1, "v1 的全文索引内容应被搬到 v2 的表里");
        // 新列可写
        conn.execute(
            "UPDATE assets_fts SET description = '补写的描述' WHERE rowid = ?1",
            [id],
        )
        .unwrap();
    }

    #[test]
    fn tag_limit_blocks_new_names_but_allows_existing_and_reports_skips() {
        let conn = app();
        {
            let tx = conn.unchecked_transaction().unwrap();
            for i in 0..MAX_TAGS {
                tx.execute(
                    "INSERT INTO tags (name, name_folded, use_count, created_at)
                     VALUES (?1, ?1, 0, ?2)",
                    params![format!("tag-{i}"), T0],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        assert_eq!(count_tags(&conn).unwrap(), MAX_TAGS);

        // 满额：新名字被拒，已有名字（折叠后相等）仍能拿到 id
        assert!(matches!(
            ensure_tag(&conn, "one-more", T0),
            Err(Error::TagLimit { limit }) if limit == MAX_TAGS
        ));
        assert!(ensure_tag(&conn, "TAG-0", T0).unwrap() > 0);

        // 后台路径：已有标签照常返回，新名字跳过并计数
        let names = vec![
            "tag-1".to_string(),
            "new-one".to_string(),
            "new-two".to_string(),
        ];
        let (tags, skipped) = ensure_names_capped(&conn, &names, T0).unwrap();
        assert_eq!(tags.len(), 1, "只返回已有的那条");
        assert_eq!(skipped, 2, "两个新名字被跳过");

        // 未使用标签可清理；已用的保留
        conn.execute(
            "UPDATE tags SET use_count = 1 WHERE name_folded = 'tag-0'",
            [],
        )
        .unwrap();
        assert_eq!(count_unused_tags(&conn).unwrap(), MAX_TAGS - 1);
        assert_eq!(prune_unused_tags(&conn).unwrap(), (MAX_TAGS - 1) as usize);
        assert_eq!(count_tags(&conn).unwrap(), 1);
        assert!(ensure_tag(&conn, "new-one", T0).is_ok(), "腾出名额后可以新建");
    }

    /// 改名日志保留最近 `MAX_TAG_TEXT_MIGRATIONS` 条（崔总 2026-12-23 定 2000，不给失配提示）。
    #[test]
    fn text_migration_journal_keeps_only_the_latest_two_thousand() {
        let conn = app();
        let id = ensure_tag(&conn, "旅行", T0).unwrap();
        // 先把日志塞到上限以上，再改一次名触发裁剪
        let tx = conn.unchecked_transaction().unwrap();
        for i in 0..MAX_TAG_TEXT_MIGRATIONS + 5 {
            tx.execute(
                "INSERT INTO tag_text_migrations(from_key, from_display, to_key, to_display, to_legacy_id, created_at)
                 VALUES (?1, ?1, ?1, ?1, NULL, 0)",
                [format!("旧{i}")],
            )
            .unwrap();
        }
        tx.commit().unwrap();
        assert!(count_journal(&conn) > MAX_TAG_TEXT_MIGRATIONS);

        rename_with_journal(&conn, id, None, "远行", T0).unwrap();
        assert_eq!(count_journal(&conn), MAX_TAG_TEXT_MIGRATIONS);
        let newest: String = conn
            .query_row(
                "SELECT to_display FROM tag_text_migrations ORDER BY id DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(newest, "远行", "最新那条必须留着");
    }

    fn count_journal(conn: &Connection) -> i64 {
        conn.query_row("SELECT count(*) FROM tag_text_migrations", [], |r| r.get(0))
            .unwrap()
    }

    /// 补登记：缺的 id 按占位名建进词典；撞名 / 满额都是**可判定的结果**，不是错误。
    #[test]
    fn register_unnamed_tag_never_throws_on_collision_or_limit() {
        let conn = app();
        assert_eq!(
            register_unnamed_tag(&conn, 888, T0).unwrap(),
            UnnamedRegistration::Registered
        );
        assert_eq!(tag_by_id(&conn, 888).unwrap().unwrap().name, "未命名标签 #888");
        assert_eq!(
            register_unnamed_tag(&conn, 888, T0).unwrap(),
            UnnamedRegistration::AlreadyThere
        );

        // 另一个 id 的占位名撞上用户已有的同名标签：不改名，只记为未载入。
        conn.execute(
            "INSERT INTO tags (id, name, name_folded, use_count, created_at) VALUES (999, ?1, ?2, 0, 0)",
            params![unnamed_tag_name(777), fold_name(&unnamed_tag_name(777))],
        )
        .unwrap();
        assert_eq!(
            register_unnamed_tag(&conn, 777, T0).unwrap(),
            UnnamedRegistration::NameTaken
        );
        assert!(tag_by_id(&conn, 777).unwrap().is_none());

        // 满额：同样不抛。
        conn.execute("UPDATE tags SET use_count = 0", []).unwrap();
        let filler = MAX_TAGS - count_tags(&conn).unwrap();
        for i in 0..filler {
            conn.execute(
                "INSERT INTO tags (name, name_folded, use_count, created_at) VALUES (?1, ?1, 0, 0)",
                [format!("填充{i}")],
            )
            .unwrap();
        }
        assert_eq!(count_tags(&conn).unwrap(), MAX_TAGS);
        assert_eq!(
            register_unnamed_tag(&conn, 555, T0).unwrap(),
            UnnamedRegistration::AtLimit
        );
    }

    /// catalog 侧的两个「未载入」查询。
    #[test]
    fn unloaded_queries_report_terms_and_ids_missing_from_the_dictionary() {
        let conn = catalog();
        let id = asset(&conn);
        conn.execute_batch(
            "INSERT INTO tag_terms(tag_key,display_name,legacy_tag_id) VALUES('鸟','鸟',7),('海','海',NULL);",
        )
        .unwrap();
        for (key, tag_id) in [("鸟", 7i64), ("海", 888i64)] {
            conn.execute(
                "INSERT INTO asset_tag_sources(asset_id,tag_key,source,tagged_at) VALUES(?1,?2,'manual',1)",
                params![id, key],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO asset_tags(asset_id,tag_id,tagged_at) VALUES(?1,?2,1)",
                params![id, tag_id],
            )
            .unwrap();
        }
        assert_eq!(effective_tag_keys(&conn).unwrap(), ["海", "鸟"]);
        assert_eq!(unnamed_tag_ids(&conn).unwrap(), [888]);
        assert_eq!(distinct_tag_ids(&conn).unwrap(), [7, 888]);
    }

    /// 词典位点：`ensure_tag` / 改名 / 清理都会 bump（触发器），改 `use_count` 不会。
    #[test]
    fn dictionary_epoch_bumps_on_every_real_dictionary_change() {
        let conn = app();
        let start = dictionary_epoch(&conn).unwrap();
        let id = ensure_tag(&conn, "旅行", T0).unwrap();
        let after_create = dictionary_epoch(&conn).unwrap();
        assert!(after_create > start, "新建要 bump");

        // use_count 不影响 tag_terms 映射，不该 bump
        bump_use_count(&conn, id, 3).unwrap();
        assert_eq!(dictionary_epoch(&conn).unwrap(), after_create, "改 use_count 不 bump");

        // 已有同名：幂等，不 bump
        assert_eq!(ensure_tag(&conn, "旅行", T0).unwrap(), id);
        assert_eq!(dictionary_epoch(&conn).unwrap(), after_create, "幂等不 bump");

        rename_with_journal(&conn, id, None, "远行", T0).unwrap();
        let after_rename = dictionary_epoch(&conn).unwrap();
        assert!(after_rename > after_create, "改名要 bump");

        // 清理只删 `use_count = 0` 的；先把它清回 0，删掉之后才应该有 bump。
        conn.execute("UPDATE tags SET use_count = 0", []).unwrap();
        assert_eq!(dictionary_epoch(&conn).unwrap(), after_rename, "只改 use_count 不 bump");
        assert_eq!(prune_unused_except(&conn, &std::collections::BTreeSet::new()).unwrap(), 1);
        assert!(dictionary_epoch(&conn).unwrap() > after_rename, "清理要 bump");
    }
}
