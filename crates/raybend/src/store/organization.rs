//! 相片整理的数据契约。标签文字与目录绑定属于 catalog，桶与成员属于 app。
//!
//! 所有写函数由现有单写者调用；跨库查询只接收已挂载库的租约。

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use super::{query, tags};

pub const MAX_RULE_GROUPS: usize = 16;
pub const MAX_RULE_VALUES: usize = 64;
pub const MAX_BUCKET_NAME_CHARS: usize = 80;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RuleGroup {
    pub repository_ids: Vec<String>,
    #[serde(default)]
    pub min_rating: Option<u8>,
    #[serde(default)]
    pub colors: Vec<String>,
    #[serde(default)]
    pub likes: Vec<String>,
    #[serde(default)]
    pub locks: Vec<u8>,
    #[serde(default)]
    pub tag_keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RuleSet {
    pub groups: Vec<RuleGroup>,
}

fn unique_sorted<T: Ord>(items: &mut Vec<T>) {
    items.sort();
    items.dedup();
}

/// 规则保存前规范化。库范围总是独立的 AND 条件，零组表示普通桶。
pub fn normalize_rules(mut rules: RuleSet) -> Result<RuleSet> {
    if rules.groups.len() > MAX_RULE_GROUPS {
        return Err(Error::Unsupported(format!("条件链最多 {MAX_RULE_GROUPS} 组")));
    }
    for group in &mut rules.groups {
        group.repository_ids = group.repository_ids.iter().map(|id| id.trim().to_string()).collect();
        if group.repository_ids.iter().any(String::is_empty) || group.repository_ids.is_empty() {
            return Err(Error::Unsupported("每组必须明确选择库".into()));
        }
        unique_sorted(&mut group.repository_ids);
        if group.min_rating.is_some_and(|rating| rating > 5) {
            return Err(Error::Unsupported("星级必须在 0–5 之间".into()));
        }
        if group.colors.iter().any(|color| !matches!(color.as_str(), "red" | "yellow" | "green" | "cyan" | "blue" | "purple" | "none")) {
            return Err(Error::Unsupported("规则包含未知标色".into()));
        }
        if group.likes.iter().any(|like| !matches!(like.as_str(), "like" | "dislike" | "none")) {
            return Err(Error::Unsupported("规则包含未知喜欢状态".into()));
        }
        if group.locks.iter().any(|lock| *lock > 2) {
            return Err(Error::Unsupported("锁级别必须在 0–2 之间".into()));
        }
        unique_sorted(&mut group.colors);
        unique_sorted(&mut group.likes);
        unique_sorted(&mut group.locks);
        group.tag_keys = group.tag_keys.iter().map(|key| {
            tags::clean_name(key).map(|name| tags::fold_name(&name))
        }).collect::<Result<Vec<_>>>()?;
        unique_sorted(&mut group.tag_keys);
        if group.repository_ids.len() > MAX_RULE_VALUES || group.tag_keys.len() > MAX_RULE_VALUES {
            return Err(Error::Unsupported("每类规则值最多 64 个".into()));
        }
    }
    rules.groups.sort_by_key(|group| serde_json::to_string(group).unwrap_or_default());
    rules.groups.dedup();
    Ok(rules)
}

/// 共用既有筛选查询编译器；组内 AND，组间 OR 由调用方逐组并集。
pub fn filter_for_group(group: &RuleGroup) -> query::Filter {
    query::Filter {
        min_rating: group.min_rating,
        colors: group.colors.clone(),
        likes: group.likes.clone(),
        locks: group.locks.clone(),
        tag_keys: group.tag_keys.clone(),
        combinator: query::Combinator::And,
        ..query::Filter::default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoRef {
    pub repository_id: String,
    pub photo_uid: String,
    pub asset_id: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    pub id: i64,
    pub name: String,
    pub pinned: bool,
    pub paused: bool,
    pub rules: RuleSet,
    pub rule_revision: i64,
    pub member_count: i64,
    /// 成员按库分组（卡片显示「当前挂载 / 全部」，也是清理失效成员的依据）。
    #[serde(default)]
    pub member_counts_by_repository: BTreeMap<String, i64>,
}

/// 桶查询的列（`list_buckets` 与 `bucket_by_id` 共用一份，避免两处口径漂移）。
///
/// ⚠️ 末两列是**按成员总数线性扫**的相关子查询，只给用户可见的列表 / 卡片用；
/// 补扫与事件重放的热路径走 [`BUCKET_RULE_COLUMNS`]。
const BUCKET_COLUMNS: &str = "b.id, b.name, b.pinned, b.paused, b.rule_json, b.rule_revision, \
    (SELECT count(*) FROM photo_bucket_members m WHERE m.bucket_id = b.id), \
    COALESCE((SELECT json_group_object(repository_id, n) FROM (\
        SELECT repository_id, count(*) AS n FROM photo_bucket_members m\n         WHERE m.bucket_id = b.id GROUP BY repository_id)), '{}')";

/// 桶的**规则侧**快照 —— 不含成员计数。
///
/// 补扫 / 事件重放每批（256 张 / 256 个事件）都要读一次桶的规则与 revision，
/// 带上计数子查询就是**每批扫一遍全部成员**（十万级桶 → 千万级行扫）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BucketRules {
    pub id: i64,
    pub name: String,
    pub pinned: bool,
    pub paused: bool,
    pub rules: RuleSet,
    pub rule_revision: i64,
}

/// 轻量列：**没有**按成员数线性扫的子查询。
const BUCKET_RULE_COLUMNS: &str = "b.id, b.name, b.pinned, b.paused, b.rule_json, b.rule_revision";

fn bucket_rule_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BucketRules> {
    let json: Option<String> = row.get(4)?;
    Ok(BucketRules {
        id: row.get(0)?,
        name: row.get(1)?,
        pinned: row.get::<_, i64>(2)? != 0,
        paused: row.get::<_, i64>(3)? != 0,
        rules: json.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default(),
        rule_revision: row.get(5)?,
    })
}

/// 全部桶的规则侧快照（不带成员计数）。
pub fn list_bucket_rules(conn: &Connection) -> Result<Vec<BucketRules>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {BUCKET_RULE_COLUMNS} FROM photo_buckets b ORDER BY b.id"
    ))?;
    let rows = stmt.query_map([], bucket_rule_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 单个桶的规则侧快照（不带成员计数）。
pub fn bucket_rules_by_id(conn: &Connection, id: i64) -> Result<Option<BucketRules>> {
    Ok(conn.query_row(
        &format!("SELECT {BUCKET_RULE_COLUMNS} FROM photo_buckets b WHERE b.id = ?1"),
        [id], bucket_rule_row,
    ).optional()?)
}

fn bucket_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Bucket> {
    let json: Option<String> = row.get(4)?;
    let rules = json.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
    let counts: String = row.get(7)?;
    Ok(Bucket {
        id: row.get(0)?,
        name: row.get(1)?,
        pinned: row.get::<_, i64>(2)? != 0,
        paused: row.get::<_, i64>(3)? != 0,
        rules,
        rule_revision: row.get(5)?,
        member_count: row.get(6)?,
        member_counts_by_repository: serde_json::from_str(&counts).unwrap_or_default(),
    })
}

pub fn list_buckets(conn: &Connection) -> Result<Vec<Bucket>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {BUCKET_COLUMNS} FROM photo_buckets b\n         ORDER BY b.pinned DESC, (b.rule_json IS NOT NULL) DESC, b.name_folded, b.id"
    ))?;
    let rows = stmt.query_map([], bucket_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn bucket_by_id(conn: &Connection, id: i64) -> Result<Option<Bucket>> {
    Ok(conn.query_row(
        &format!("SELECT {BUCKET_COLUMNS} FROM photo_buckets b WHERE b.id = ?1"),
        [id], bucket_row,
    ).optional()?)
}

fn clean_bucket_name(input: &str) -> Result<String> {
    let name = input.trim();
    if name.is_empty() || name.chars().count() > MAX_BUCKET_NAME_CHARS {
        return Err(Error::Unsupported("相片桶名称不能为空且不得超过 80 个字符".into()));
    }
    Ok(name.into())
}

/// 在已有事务里插入桶本体与待补扫范围；组合操作（创建+加入）共用这一段。
fn insert_bucket_tx(transaction: &Connection, name: &str, rules: &RuleSet, now: i64) -> Result<i64> {
    let folded = tags::fold_name(name);
    let taken: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM photo_buckets WHERE name_folded = ?1)",
        [&folded],
        |row| row.get(0),
    )?;
    if taken {
        return Err(Error::Unsupported(format!("已存在同名相片桶：{name}")));
    }
    let text = (!rules.groups.is_empty()).then(|| serde_json::to_string(rules).expect("规则可序列化"));
    transaction.execute(
        "INSERT INTO photo_buckets(name, name_folded, rule_json, rule_revision, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        params![name, folded, text, i64::from(!rules.groups.is_empty()), now],
    )?;
    let id = transaction.last_insert_rowid();
    if !rules.groups.is_empty() {
        let repos: BTreeSet<&str> = rules.groups.iter().flat_map(|group| group.repository_ids.iter().map(String::as_str)).collect();
        for repo in repos {
            transaction.execute(
                "INSERT INTO photo_bucket_scans(bucket_id, repository_id, rule_revision) VALUES (?1, ?2, 1)",
                params![id, repo],
            )?;
        }
    }
    Ok(id)
}

/// 创建桶，规则与待补扫范围同时提交。
pub fn create_bucket(conn: &Connection, name: &str, rules: RuleSet, now: i64) -> Result<Bucket> {
    let name = clean_bucket_name(name)?;
    let rules = normalize_rules(rules)?;
    let transaction = conn.unchecked_transaction()?;
    let id = insert_bucket_tx(&transaction, &name, &rules, now)?;
    transaction.commit()?;
    bucket_by_id(conn, id)?.ok_or_else(|| Error::Unsupported("相片桶创建后无法读取".into()))
}

pub fn rename_bucket(conn: &Connection, id: i64, name: &str, now: i64) -> Result<bool> {
    let name = clean_bucket_name(name)?;
    let folded = tags::fold_name(&name);
    let owner: Option<i64> = conn
        .query_row("SELECT id FROM photo_buckets WHERE name_folded = ?1", [&folded], |row| row.get(0))
        .optional()?;
    if owner.is_some_and(|other| other != id) {
        // 撞名时给一句人话，而不是把 SQLite 的 UNIQUE 约束错误原样抛给界面。
        return Err(Error::Unsupported(format!("已存在同名相片桶：{name}")));
    }
    Ok(conn.execute(
        "UPDATE photo_buckets SET name = ?1, name_folded = ?2, updated_at = ?3 WHERE id = ?4",
        params![name, folded, now, id],
    )? > 0)
}

pub fn set_bucket_pinned(conn: &Connection, id: i64, pinned: bool, now: i64) -> Result<bool> {
    Ok(conn.execute("UPDATE photo_buckets SET pinned = ?1, updated_at = ?2 WHERE id = ?3", params![pinned, now, id])? > 0)
}

pub fn set_bucket_paused(conn: &Connection, id: i64, paused: bool, now: i64) -> Result<bool> {
    let transaction = conn.unchecked_transaction()?;
    let changed = transaction.execute(
        "UPDATE photo_buckets SET paused = ?1, updated_at = ?2 WHERE id = ?3",
        params![paused, now, id],
    )? > 0;
    if changed && !paused
        && let Some(bucket) = bucket_rules_by_id(&transaction, id)? {
            let repos: BTreeSet<&str> = bucket.rules.groups.iter()
                .flat_map(|group| group.repository_ids.iter().map(String::as_str)).collect();
            for repo in repos {
                transaction.execute(
                    "INSERT INTO photo_bucket_scans(bucket_id, repository_id, rule_revision, after_asset_id)
                     VALUES (?1, ?2, ?3, 0)
                     ON CONFLICT(bucket_id, repository_id) DO UPDATE SET
                     rule_revision = excluded.rule_revision, after_asset_id = 0",
                    params![id, repo, bucket.rule_revision],
                )?;
            }
        }
    transaction.commit()?;
    Ok(changed)
}

pub fn delete_bucket(conn: &Connection, id: i64) -> Result<bool> {
    Ok(conn.execute("DELETE FROM photo_buckets WHERE id = ?1 AND pinned = 0", [id])? > 0)
}

pub fn set_bucket_rules(conn: &Connection, id: i64, name: &str, rules: RuleSet, now: i64) -> Result<Option<Bucket>> {
    let name = clean_bucket_name(name)?;
    let rules = normalize_rules(rules)?;
    let text = (!rules.groups.is_empty()).then(|| serde_json::to_string(&rules).expect("规则可序列化"));
    let transaction = conn.unchecked_transaction()?;
    let changed = transaction.execute(
        "UPDATE photo_buckets SET name = ?1, name_folded = ?2, rule_json = ?3,
         rule_revision = rule_revision + 1, updated_at = ?4 WHERE id = ?5",
        params![name, tags::fold_name(&name), text, now, id],
    )?;
    if changed == 0 { return Ok(None); }
    transaction.execute("DELETE FROM photo_bucket_scans WHERE bucket_id = ?1", [id])?;
    if rules.groups.is_empty() {
        /*
         * 自动桶改回普通桶：桶级排除必须一起清掉。
         *
         * 排除只在「有规则」时才写（`remove_member` 里的 `rule_json IS NOT NULL` 判据），
         * 规格 §5.1 也要求「普通桶移出不预造排除，后续升级自动桶时按新规则正常补收」。
         * 不清的话，自动 → 普通 → 自动 往返之后，历史排除会把一批照片永久挡在桶外，
         * 而用户看到的只是「规则明明匹配却不收」。
         */
        transaction.execute("DELETE FROM photo_bucket_exclusions WHERE bucket_id = ?1", [id])?;
    }
    let revision: i64 = transaction.query_row("SELECT rule_revision FROM photo_buckets WHERE id = ?1", [id], |r| r.get(0))?;
    let repos: BTreeSet<&str> = rules.groups.iter().flat_map(|group| group.repository_ids.iter().map(String::as_str)).collect();
    for repo in repos {
        transaction.execute(
            "INSERT INTO photo_bucket_scans(bucket_id, repository_id, rule_revision) VALUES (?1, ?2, ?3)",
            params![id, repo, revision],
        )?;
    }
    transaction.commit()?;
    bucket_by_id(conn, id)
}

fn validate_refs(photos: &[PhotoRef]) -> Result<()> {
    if photos.iter().any(|p| p.repository_id.is_empty() || p.photo_uid.is_empty() || p.asset_id <= 0) {
        return Err(Error::Unsupported("相片引用无效".into()));
    }
    Ok(())
}

/// 在已有事务里加成员；手动加入自动桶会清除此前的排除。返回新增条数。
fn add_members_tx(transaction: &Connection, bucket_id: i64, photos: &[PhotoRef], now: i64) -> Result<usize> {
    let mut added = 0;
    for photo in photos {
        transaction.execute(
            "DELETE FROM photo_bucket_exclusions WHERE bucket_id = ?1 AND repository_id = ?2 AND photo_uid = ?3",
            params![bucket_id, photo.repository_id, photo.photo_uid],
        )?;
        added += transaction.execute(
            "INSERT OR IGNORE INTO photo_bucket_members(bucket_id, repository_id, photo_uid, asset_id, added_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![bucket_id, photo.repository_id, photo.photo_uid, photo.asset_id, now],
        )?;
    }
    Ok(added)
}

/// 手动加入自动桶会清除此前的排除；重复加入是幂等的。
pub fn add_members(conn: &Connection, bucket_id: i64, photos: &[PhotoRef], now: i64) -> Result<usize> {
    validate_refs(photos)?;
    let transaction = conn.unchecked_transaction()?;
    let added = add_members_tx(&transaction, bucket_id, photos, now)?;
    transaction.commit()?;
    Ok(added)
}

/// 「新建桶并加入」：桶与首批成员在**同一个事务**里提交，失败不留空桶。
/// 返回新桶与实际新增的成员数（重复身份被主键幂等掉的不计）。
pub fn create_bucket_with_members(
    conn: &Connection,
    name: &str,
    rules: RuleSet,
    photos: &[PhotoRef],
    now: i64,
) -> Result<(Bucket, usize)> {
    let name = clean_bucket_name(name)?;
    let rules = normalize_rules(rules)?;
    validate_refs(photos)?;
    let transaction = conn.unchecked_transaction()?;
    let id = insert_bucket_tx(&transaction, &name, &rules, now)?;
    let added = add_members_tx(&transaction, id, photos, now)?;
    transaction.commit()?;
    let bucket = bucket_by_id(conn, id)?.ok_or_else(|| Error::Unsupported("相片桶创建后无法读取".into()))?;
    Ok((bucket, added))
}

/// 自动加入先查 revision 与排除，再在同一事务里提交，旧规则结果不能越过新规则。
pub fn add_auto_member(conn: &Connection, bucket_id: i64, revision: i64, photo: &PhotoRef, now: i64) -> Result<bool> {
    validate_refs(std::slice::from_ref(photo))?;
    Ok(conn.execute(
        "INSERT OR IGNORE INTO photo_bucket_members(bucket_id, repository_id, photo_uid, asset_id, added_at)
         SELECT id, ?3, ?4, ?5, ?6 FROM photo_buckets
         WHERE id = ?1 AND rule_revision = ?2 AND paused = 0 AND rule_json IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM photo_bucket_exclusions e
                           WHERE e.bucket_id = ?1 AND e.repository_id = ?3 AND e.photo_uid = ?4)",
        params![bucket_id, revision, photo.repository_id, photo.photo_uid, photo.asset_id, now],
    )? > 0)
}

/// 批量移出：逐张「删成员 +（自动桶）写排除」在**同一个事务**里。返回真的移出了几张。
///
/// 界面以前是**每张照片一次 IPC**（加入是批量的，移出不是）；这里把整批放进一个事务，
/// 外壳层一次调用就够。
pub fn remove_members(conn: &Connection, bucket_id: i64, photos: &[PhotoRef], now: i64) -> Result<usize> {
    validate_refs(photos)?;
    let transaction = conn.unchecked_transaction()?;
    let mut removed = 0usize;
    for photo in photos {
        let gone = transaction.execute(
            "DELETE FROM photo_bucket_members WHERE bucket_id = ?1 AND repository_id = ?2 AND photo_uid = ?3",
            params![bucket_id, photo.repository_id, photo.photo_uid],
        )? > 0;
        if gone {
            removed += 1;
            transaction.execute(
                "INSERT OR IGNORE INTO photo_bucket_exclusions(bucket_id, repository_id, photo_uid, excluded_at)
                 SELECT id, ?2, ?3, ?4 FROM photo_buckets WHERE id = ?1 AND rule_json IS NOT NULL",
                params![bucket_id, photo.repository_id, photo.photo_uid, now],
            )?;
        }
    }
    transaction.commit()?;
    Ok(removed)
}

pub fn remove_member(conn: &Connection, bucket_id: i64, photo: &PhotoRef, now: i64) -> Result<bool> {
    Ok(remove_members(conn, bucket_id, std::slice::from_ref(photo), now)? > 0)
}

/// 清掉一批**已失效**成员（照片已从库里真删 / UID 已不在 catalog）。
///
/// 与 [`remove_member`] 的区别：这里**不写排除** —— 照片本身已经不存在，
/// 排除项没有意义，也会在下次导入同 UID 时造成困惑。
pub fn prune_members(conn: &Connection, bucket_id: i64, refs: &[PhotoRef]) -> Result<usize> {
    if refs.is_empty() {
        return Ok(0);
    }
    let transaction = conn.unchecked_transaction()?;
    let mut removed = 0usize;
    for photo in refs {
        removed += transaction.execute(
            "DELETE FROM photo_bucket_members
              WHERE bucket_id = ?1 AND repository_id = ?2 AND photo_uid = ?3",
            params![bucket_id, photo.repository_id, photo.photo_uid],
        )?;
    }
    transaction.commit()?;
    Ok(removed)
}

pub fn member_refs(conn: &Connection, bucket_id: i64, repository_id: &str) -> Result<Vec<PhotoRef>> {
    let mut stmt = conn.prepare(
        "SELECT repository_id, photo_uid, asset_id FROM photo_bucket_members
         WHERE bucket_id = ?1 AND repository_id = ?2 ORDER BY asset_id"
    )?;
    let rows = stmt.query_map(params![bucket_id, repository_id], |row| Ok(PhotoRef {
        repository_id: row.get(0)?, photo_uid: row.get(1)?, asset_id: row.get(2)?,
    }))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// catalog 中仍然指向同一 UID 的成员才能出现在 tiles；离线/删除不清 app 记录。
///
/// 按 [`super::marking::ID_CHUNK`] 分块一次取一批（`IN`），不再逐成员点查 ——
/// 五万成员的桶就是五万次往返。
pub fn valid_member_refs(catalog: &Connection, refs: Vec<PhotoRef>) -> Result<Vec<PhotoRef>> {
    if refs.is_empty() {
        return Ok(Vec::new());
    }
    let mut valid = Vec::with_capacity(refs.len());
    for chunk in refs.chunks(super::marking::ID_CHUNK) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!("SELECT id, organization_uid FROM assets WHERE id IN ({placeholders})");
        let params: Vec<rusqlite::types::Value> = chunk
            .iter()
            .map(|reference| rusqlite::types::Value::Integer(reference.asset_id))
            .collect();
        let mut stmt = catalog.prepare(&sql)?;
        let mut uids: std::collections::HashMap<i64, Option<String>> =
            std::collections::HashMap::with_capacity(chunk.len());
        let mut rows = stmt.query(rusqlite::params_from_iter(params.iter()))?;
        while let Some(row) = rows.next()? {
            uids.insert(row.get(0)?, row.get(1)?);
        }
        for reference in chunk {
            let current = uids.get(&reference.asset_id).and_then(|uid| uid.as_deref());
            if current == Some(reference.photo_uid.as_str()) {
                valid.push(reference.clone());
            }
        }
    }
    Ok(valid)
}

/// 本库已经把词典投影（[`sync_legacy_terms`]）到哪一版；`None` = 从没同步过。
pub fn synced_dictionary_epoch(conn: &Connection) -> Result<Option<i64>> {
    Ok(conn
        .query_row("SELECT dictionary_epoch FROM tag_sync_state WHERE id = 1", [], |r| r.get(0))
        .optional()?)
}

/// 记下「本库的词典投影已经追到这一版」。
pub fn mark_dictionary_synced(conn: &Connection, epoch: i64) -> Result<()> {
    conn.execute(
        "INSERT INTO tag_sync_state(id, dictionary_epoch) VALUES (1, ?1)
         ON CONFLICT(id) DO UPDATE SET dictionary_epoch = excluded.dictionary_epoch",
        params![epoch],
    )?;
    Ok(())
}

/// 旧数字标签词典映射进 catalog，保留无法命名的旧关联等待之后补齐。
pub fn sync_legacy_terms(conn: &Connection, dictionary: &[tags::Tag]) -> Result<usize> {
    let transaction = conn.unchecked_transaction()?;
    let mut synced = 0;
    for tag in dictionary {
        synced += transaction.execute(
            "INSERT OR IGNORE INTO tag_terms(tag_key, display_name, legacy_tag_id) VALUES (?1, ?2, ?3)",
            params![tag.name_folded, tag.name, tag.id],
        )?;
        // 同名的词可能先由目录标签建出来（legacy 为空），也可能指向一个**已经不在词典里**的旧 id
        // （词典清理后再建同名标签）。两种都要重新指到当前 id，否则新挂的标签没有文字投影，
        // 会在筛选与导出里整个消失。
        transaction.execute(
            "UPDATE tag_terms SET legacy_tag_id = ?2 WHERE tag_key = ?1 AND (legacy_tag_id IS NULL OR legacy_tag_id <> ?2)",
            params![tag.name_folded, tag.id],
        )?;
    }
    transaction.execute(
        "INSERT OR IGNORE INTO asset_tag_sources(asset_id, tag_key, source, tagged_at)
         SELECT a.asset_id, t.tag_key, 'manual', a.tagged_at
         FROM asset_tags a JOIN tag_terms t ON t.legacy_tag_id = a.tag_id", [],
    )?;
    transaction.commit()?;
    Ok(synced)
}

pub fn ensure_term(conn: &Connection, name: &str, legacy_tag_id: Option<i64>) -> Result<String> {
    let name = tags::clean_name(name)?;
    let key = tags::fold_name(&name);
    conn.execute(
        "INSERT OR IGNORE INTO tag_terms(tag_key, display_name, legacy_tag_id) VALUES (?1, ?2, ?3)",
        params![key, name, legacy_tag_id],
    )?;
    Ok(key)
}

pub fn set_directory_tag(conn: &Connection, directory_key: &str, name: &str, enabled: bool, now: i64) -> Result<bool> {
    if !directory_key.starts_with("photos/")
        || directory_key.split('/').any(|part| part.is_empty() || part == "." || part == "..")
        || directory_key.contains('\\')
    {
        return Err(Error::Unsupported("目录必须是库内 photos 下的路径".into()));
    }
    let key = ensure_term(conn, name, None)?;
    if enabled {
        Ok(conn.execute(
            "INSERT OR IGNORE INTO directory_tags(directory_key, tag_key, tagged_at) VALUES (?1, ?2, ?3)",
            params![directory_key, key, now],
        )? > 0)
    } else {
        Ok(conn.execute("DELETE FROM directory_tags WHERE directory_key = ?1 AND tag_key = ?2", params![directory_key, key])? > 0)
    }
}

pub fn directories_for_tag(conn: &Connection, tag_key: &str, limit: usize, offset: usize) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT directory_key FROM directory_tags WHERE tag_key = ?1
         ORDER BY directory_key LIMIT ?2 OFFSET ?3"
    )?;
    let rows = stmt.query_map(params![tags::fold_name(tag_key), limit as i64, offset as i64], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn directory_tag_counts(conn: &Connection) -> Result<std::collections::BTreeMap<String, i64>> {
    let mut stmt = conn.prepare("SELECT tag_key, count(*) FROM directory_tags GROUP BY tag_key")?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<std::collections::BTreeMap<_, _>>>()?)
}

pub fn tags_for_directory(conn: &Connection, directory_key: &str) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT t.display_name FROM directory_tags d JOIN tag_terms t ON t.tag_key = d.tag_key
         WHERE d.directory_key = ?1 ORDER BY t.display_name"
    )?;
    let rows = stmt.query_map([directory_key], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn photo_tags(conn: &Connection, asset_id: i64) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT tag_key FROM effective_photo_tags WHERE asset_id = ?1 ORDER BY tag_key"
    )?;
    let rows = stmt.query_map([asset_id], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 本库还在引用的全部标签文字（照片来源 / 目录标签 / 文字禁止 / AI 词表）。
///
/// 目录标签与 sidecar 采纳不增 `use_count`，所以「某词能不能从词典里清掉」
/// 必须看这张表，而不是只看词典的计数。
pub fn referenced_tag_keys(conn: &Connection) -> Result<BTreeSet<String>> {
    let mut stmt = conn.prepare(
        "SELECT tag_key FROM asset_tag_sources
         UNION SELECT tag_key FROM directory_tags
         UNION SELECT tag_key FROM asset_tag_masks
         UNION SELECT tag_key FROM photo_ai_vocabulary",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<rusqlite::Result<BTreeSet<_>>>()?)
}

/// 词典改名 / 合并时落到**一个 catalog** 上的文字迁移。
///
/// 来源、目录、禁止、AI 词表、数字旧 id、AI 证据一起搬。调用方保证在一个写事务里；
/// 源键不存在时返回空结果（未用过这个词的库、或已经被重放过一次）—— 幂等。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TagTextMigration {
    pub from_key: String,
    pub from_display: String,
    pub to_key: String,
    pub to_display: String,
    /// 目标标签在 app.db 的 id（改名 = 自己的 id，合并 = 目标标签的 id）。
    pub to_legacy_id: Option<i64>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct TagTextOutcome {
    pub sources: usize,
    pub directories: usize,
    pub masks: usize,
    /// 文字变了的照片（sidecar 要重写）。
    pub assets: Vec<i64>,
}

/// AI 证据里的类别名跟着文字改；不改 concept、不改分数。
fn rewrite_evidence(conn: &Connection, asset_id: i64, from_key: &str, to_display: &str) -> Result<bool> {
    let json: Option<String> = conn
        .query_row("SELECT result_json FROM photo_ai_results WHERE asset_id = ?1", [asset_id], |r| r.get(0))
        .optional()?;
    let Some(json) = json else { return Ok(false); };
    let mut result: super::photo_tags::AiResult = serde_json::from_str(&json)?;
    let mut changed = false;
    for item in &mut result.evidence {
        if tags::fold_name(item.tag_name.trim()) == from_key {
            item.tag_name = to_display.to_string();
            changed = true;
        }
    }
    if changed {
        conn.execute(
            "UPDATE photo_ai_results SET result_json = ?1 WHERE asset_id = ?2",
            params![serde_json::to_string(&result)?, asset_id],
        )?;
    }
    Ok(changed)
}

pub fn apply_tag_text(conn: &Connection, m: &TagTextMigration) -> Result<TagTextOutcome> {
    apply_tag_text_inner(conn, m, None)
}

/// 同上，并在**同一个事务**里记下「本库已重放到这条日志」。
pub fn apply_tag_text_marked(
    conn: &Connection,
    m: &TagTextMigration,
    migration_id: i64,
    now: i64,
) -> Result<TagTextOutcome> {
    apply_tag_text_inner(conn, m, Some((migration_id, now)))
}

fn apply_tag_text_inner(
    conn: &Connection,
    m: &TagTextMigration,
    applied: Option<(i64, i64)>,
) -> Result<TagTextOutcome> {
    let transaction = conn.unchecked_transaction()?;
    let from_term: Option<Option<i64>> = transaction
        .query_row("SELECT legacy_tag_id FROM tag_terms WHERE tag_key = ?1", [&m.from_key], |r| r.get(0))
        .optional()?;
    let from_legacy = from_term.flatten();

    // 受影响照片要在搬动前取：来源与禁止都可能触发 sidecar 重写。
    let mut assets: BTreeSet<i64> = {
        let mut stmt = transaction.prepare(
            "SELECT asset_id FROM asset_tag_sources WHERE tag_key = ?1
             UNION SELECT asset_id FROM asset_tag_masks WHERE tag_key = ?1",
        )?;
        let rows = stmt.query_map([&m.from_key], |r| r.get::<_, i64>(0))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    {
        let mut stmt = transaction.prepare(
            "SELECT asset_id FROM photo_ai_results WHERE instr(result_json, ?1) > 0",
        )?;
        let rows = stmt.query_map([&m.from_display], |r| r.get::<_, i64>(0))?;
        for id in rows {
            assets.insert(id?);
        }
    }

    // 数字旧 id：同名重建或合并时要随目标走，否则照片的旧关联没有文字投影。
    if let (Some(from_id), Some(to_id)) = (from_legacy, m.to_legacy_id)
        && from_id != to_id {
        transaction.execute(
            "INSERT OR IGNORE INTO asset_tags(asset_id, tag_id, tagged_at)
             SELECT asset_id, ?2, tagged_at FROM asset_tags WHERE tag_id = ?1",
            params![from_id, to_id],
        )?;
        transaction.execute("DELETE FROM asset_tags WHERE tag_id = ?1", [from_id])?;
    }

    let mut outcome = TagTextOutcome { assets: assets.into_iter().collect(), ..TagTextOutcome::default() };
    if m.from_key == m.to_key {
        transaction.execute(
            "UPDATE tag_terms SET display_name = ?2 WHERE tag_key = ?1",
            params![m.from_key, m.to_display],
        )?;
    } else if from_term.is_some() {
        // 先腾出源条目的唯一 legacy id，再把目标条目建出来。
        transaction.execute("UPDATE tag_terms SET legacy_tag_id = NULL WHERE tag_key = ?1", [&m.from_key])?;
        transaction.execute(
            "INSERT INTO tag_terms(tag_key, display_name, legacy_tag_id) VALUES (?1, ?2, NULL)
             ON CONFLICT(tag_key) DO UPDATE SET display_name = excluded.display_name",
            params![m.to_key, m.to_display],
        )?;
        outcome.sources = transaction.execute(
            "INSERT OR IGNORE INTO asset_tag_sources(asset_id, tag_key, source, tagged_at)
             SELECT asset_id, ?2, source, tagged_at FROM asset_tag_sources WHERE tag_key = ?1",
            params![m.from_key, m.to_key],
        )?;
        outcome.directories = transaction.execute(
            "INSERT OR IGNORE INTO directory_tags(directory_key, tag_key, tagged_at)
             SELECT directory_key, ?2, tagged_at FROM directory_tags WHERE tag_key = ?1",
            params![m.from_key, m.to_key],
        )?;
        outcome.masks = transaction.execute(
            "INSERT OR IGNORE INTO asset_tag_masks(asset_id, tag_key, masked_at)
             SELECT asset_id, ?2, masked_at FROM asset_tag_masks WHERE tag_key = ?1",
            params![m.from_key, m.to_key],
        )?;
        transaction.execute(
            "UPDATE photo_ai_vocabulary SET tag_key = ?2 WHERE tag_key = ?1",
            params![m.from_key, m.to_key],
        )?;
        transaction.execute("DELETE FROM asset_tag_sources WHERE tag_key = ?1", [&m.from_key])?;
        transaction.execute("DELETE FROM directory_tags WHERE tag_key = ?1", [&m.from_key])?;
        transaction.execute("DELETE FROM asset_tag_masks WHERE tag_key = ?1", [&m.from_key])?;
        if let Some(to_id) = m.to_legacy_id {
            transaction.execute(
                "UPDATE tag_terms SET legacy_tag_id = ?2 WHERE tag_key = ?1",
                params![m.to_key, to_id],
            )?;
            // 旧库里可能只有数字关联、没有对应的来源行（词典曾经被清掉过）。补一次投影，
            // 否则这些照片在有效集合里会整词消失。
            transaction.execute(
                "INSERT OR IGNORE INTO asset_tag_sources(asset_id, tag_key, source, tagged_at)
                 SELECT a.asset_id, ?1, 'manual', a.tagged_at FROM asset_tags a WHERE a.tag_id = ?2",
                params![m.to_key, to_id],
            )?;
        }
        transaction.execute("DELETE FROM tag_terms WHERE tag_key = ?1", [&m.from_key])?;
    }

    for id in &outcome.assets {
        rewrite_evidence(&transaction, *id, &m.from_key, &m.to_display)?;
    }
    if let Some((migration_id, now)) = applied {
        transaction.execute(
            "INSERT OR IGNORE INTO tag_text_applied(migration_id, applied_at) VALUES (?1, ?2)",
            params![migration_id, now],
        )?;
    }
    transaction.commit()?;
    Ok(outcome)
}

/// 本库已经重放到哪一条改名日志（0 = 一条都没重放过）。
pub fn last_applied_tag_text(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT coalesce(max(migration_id), 0) FROM tag_text_applied",
        [],
        |r| r.get(0),
    )?)
}

/// 记下「这条日志本库已经重放完」——**每个库只做一次**，避免旧日志改到后来重建的同名词。
pub fn mark_tag_text_applied(conn: &Connection, migration_id: i64, now: i64) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO tag_text_applied(migration_id, applied_at) VALUES (?1, ?2)",
        params![migration_id, now],
    )?;
    Ok(())
}

/// 把自动桶规则里的旧文字换成新文字（改规则要 bump revision 并重扫）。
pub fn rewrite_bucket_tag_rules(conn: &Connection, from_key: &str, to_key: &str, now: i64) -> Result<usize> {
    if from_key == to_key {
        return Ok(0);
    }
    let rows: Vec<(i64, String)> = {
        let mut stmt = conn.prepare("SELECT id, rule_json FROM photo_buckets WHERE rule_json IS NOT NULL")?;
        let found = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        found.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut changed = 0;
    for (id, json) in rows {
        let mut rules: RuleSet = serde_json::from_str(&json)?;
        let mut dirty = false;
        for group in &mut rules.groups {
            for key in &mut group.tag_keys {
                if key == from_key {
                    *key = to_key.to_string();
                    dirty = true;
                }
            }
        }
        if !dirty { continue; }
        let rules = normalize_rules(rules)?;
        let text = (!rules.groups.is_empty()).then(|| serde_json::to_string(&rules).expect("规则可序列化"));
        let transaction = conn.unchecked_transaction()?;
        transaction.execute(
            "UPDATE photo_buckets SET rule_json = ?1, rule_revision = rule_revision + 1, updated_at = ?2 WHERE id = ?3",
            params![text, now, id],
        )?;
        transaction.execute("DELETE FROM photo_bucket_scans WHERE bucket_id = ?1", [id])?;
        let revision: i64 = transaction.query_row("SELECT rule_revision FROM photo_buckets WHERE id = ?1", [id], |r| r.get(0))?;
        for repo in rules.groups.iter().flat_map(|group| group.repository_ids.iter()).collect::<BTreeSet<_>>() {
            transaction.execute(
                "INSERT INTO photo_bucket_scans(bucket_id, repository_id, rule_revision) VALUES (?1, ?2, ?3)",
                params![id, repo, revision],
            )?;
        }
        transaction.commit()?;
        changed += 1;
    }
    Ok(changed)
}

pub fn photo_ref(conn: &Connection, repository_id: &str, asset_id: i64) -> Result<Option<PhotoRef>> {
    Ok(conn.query_row(
        "SELECT organization_uid FROM assets WHERE id = ?1",
        [asset_id],
        |row| row.get::<_, Option<String>>(0),
    ).optional()?.flatten().map(|photo_uid| PhotoRef {
        repository_id: repository_id.into(), photo_uid, asset_id,
    }))
}

/// 批量操作只租用每个 catalog 一次，并复用同一条已预编译的 UID 查询。
pub fn photo_refs(conn: &Connection, repository_id: &str, asset_ids: &[i64]) -> Result<Vec<PhotoRef>> {
    let mut stmt = conn.prepare("SELECT organization_uid FROM assets WHERE id = ?1")?;
    let mut refs = Vec::with_capacity(asset_ids.len());
    for &asset_id in asset_ids {
        if asset_id <= 0 { return Err(Error::Unsupported("相片引用无效".into())); }
        let uid: Option<String> = stmt.query_row([asset_id], |row| row.get(0)).optional()?.flatten();
        let Some(photo_uid) = uid else {
            return Err(Error::Unsupported(format!("照片已不在库中：{repository_id}/{asset_id}")));
        };
        refs.push(PhotoRef { repository_id: repository_id.into(), photo_uid, asset_id });
    }
    Ok(refs)
}

/// 与 [`photo_refs`] 同口径，但**跳过已经不在库里的照片**，让其余照片继续处理。
///
/// 批量移出桶用：选中之后可能有照片被别处删掉，不能让其中一张拖垮整批。
/// catalog 本身打不开时仍然返回错误 —— 那是库级故障，不是「每张照片都失效」。
pub fn existing_photo_refs(conn: &Connection, repository_id: &str, asset_ids: &[i64]) -> Result<Vec<PhotoRef>> {
    let mut stmt = conn.prepare("SELECT organization_uid FROM assets WHERE id = ?1")?;
    let mut refs = Vec::with_capacity(asset_ids.len());
    for &asset_id in asset_ids {
        if asset_id <= 0 { continue; }
        let uid: Option<String> = stmt.query_row([asset_id], |row| row.get(0)).optional()?.flatten();
        if let Some(photo_uid) = uid {
            refs.push(PhotoRef { repository_id: repository_id.into(), photo_uid, asset_id });
        }
    }
    Ok(refs)
}

const RECONCILE_BATCH: usize = 256;

fn matching_ids(conn: &Connection, bucket: &BucketRules, repository_id: &str, candidates: &[i64]) -> Result<BTreeSet<i64>> {
    let mut found = BTreeSet::new();
    if candidates.is_empty() { return Ok(found); }
    for group in &bucket.rules.groups {
        if !group.repository_ids.iter().any(|id| id == repository_id) { continue; }
        let query = query::Query {
            scope: query::Scope::AssetIds { ids: candidates.to_vec() },
            filter: filter_for_group(group),
            sort: query::Sort::default(),
            // 别会话（回收站）给 Query 加了 visibility；此处按默认（Live）补齐
            visibility: query::Visibility::default(),
        };
        for row in query::timeline(conn, &query, 0)? {
            found.insert(row.id);
        }
    }
    Ok(found)
}

/// 一个库的一小批待处理资产。可重复调用直到返回 false；游标与成员同事务提交。
/// 即使崩溃重放，成员主键与排除规则也保持幂等。
pub fn reconcile_scan_batch(app: &Connection, catalog: &Connection, repository_id: &str, now: i64) -> Result<bool> {
    let pending: Option<(i64, i64, i64)> = app.query_row(
        "SELECT s.bucket_id, s.rule_revision, s.after_asset_id
         FROM photo_bucket_scans s JOIN photo_buckets b ON b.id = s.bucket_id
         WHERE s.repository_id = ?1 AND b.paused = 0
         ORDER BY s.bucket_id LIMIT 1",
        [repository_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional()?;
    let Some((bucket_id, revision, after)) = pending else { return Ok(false); };
    // 轻量列：补扫每批都要读一次桶，带计数子查询就是每批扫一遍全部成员。
    let Some(bucket) = bucket_rules_by_id(app, bucket_id)? else { return Ok(false); };
    if bucket.rule_revision != revision {
        app.execute(
            "DELETE FROM photo_bucket_scans WHERE bucket_id = ?1 AND repository_id = ?2 AND rule_revision = ?3",
            params![bucket_id, repository_id, revision],
        )?;
        return Ok(true);
    }
    let mut stmt = catalog.prepare("SELECT id FROM assets WHERE id > ?1 ORDER BY id LIMIT ?2")?;
    let ids = stmt.query_map(params![after, RECONCILE_BATCH as i64], |row| row.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let matched = matching_ids(catalog, &bucket, repository_id, &ids)?;
    let refs = matched.into_iter().map(|id| photo_ref(catalog, repository_id, id)).collect::<Result<Vec<_>>>()?;
    let transaction = app.unchecked_transaction()?;
    for photo in refs.into_iter().flatten() {
        add_auto_member(&transaction, bucket_id, revision, &photo, now)?;
    }
    if ids.len() < RECONCILE_BATCH {
        transaction.execute(
            "DELETE FROM photo_bucket_scans WHERE bucket_id = ?1 AND repository_id = ?2 AND rule_revision = ?3",
            params![bucket_id, repository_id, revision],
        )?;
    } else if let Some(last) = ids.last() {
        transaction.execute(
            "UPDATE photo_bucket_scans SET after_asset_id = ?1
             WHERE bucket_id = ?2 AND repository_id = ?3 AND rule_revision = ?4",
            params![last, bucket_id, repository_id, revision],
        )?;
    }
    transaction.commit()?;
    Ok(true)
}

/// 写入日志之后从 app.db 的 checkpoint 重放。目录标签变化没有照片事件。
pub fn reconcile_events_batch(app: &Connection, catalog: &Connection, repository_id: &str, now: i64) -> Result<bool> {
    let after: i64 = app.query_row(
        "SELECT event_id FROM photo_organization_cursors WHERE repository_id = ?1",
        [repository_id], |row| row.get(0),
    ).optional()?.unwrap_or(0);
    let mut stmt = catalog.prepare(
        "SELECT id, asset_id FROM photo_organization_events WHERE id > ?1 ORDER BY id LIMIT ?2"
    )?;
    let events = stmt.query_map(params![after, RECONCILE_BATCH as i64], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if events.is_empty() { return Ok(false); }
    let ids: Vec<i64> = events.iter().map(|(_, id)| *id).collect::<BTreeSet<_>>().into_iter().collect();
    let buckets = list_bucket_rules(app)?;
    let mut additions = Vec::new();
    for bucket in buckets.iter().filter(|bucket| !bucket.paused && !bucket.rules.groups.is_empty()) {
        for id in matching_ids(catalog, bucket, repository_id, &ids)? {
            if let Some(photo) = photo_ref(catalog, repository_id, id)? {
                additions.push((bucket.id, bucket.rule_revision, photo));
            }
        }
    }
    let transaction = app.unchecked_transaction()?;
    for (bucket_id, revision, photo) in additions {
        add_auto_member(&transaction, bucket_id, revision, &photo, now)?;
    }
    let last = events.last().map(|(event_id, _)| *event_id).unwrap_or(after);
    transaction.execute(
        "INSERT INTO photo_organization_cursors(repository_id, event_id) VALUES (?1, ?2)
         ON CONFLICT(repository_id) DO UPDATE SET event_id = excluded.event_id",
        params![repository_id, last],
    )?;
    transaction.commit()?;
    Ok(true)
}

/// app.db 游标已提交后才能清理 catalog 日志；重复清理或崩溃重试都安全。
pub fn event_cursor(app: &Connection, repository_id: &str) -> Result<i64> {
    Ok(app.query_row(
        "SELECT event_id FROM photo_organization_cursors WHERE repository_id = ?1",
        [repository_id], |row| row.get(0),
    ).optional()?.unwrap_or(0))
}

pub fn prune_events(catalog: &Connection, committed_cursor: i64) -> Result<usize> {
    if committed_cursor <= 0 { return Ok(0); }
    Ok(catalog.execute(
        "DELETE FROM photo_organization_events WHERE id IN (
           SELECT id FROM photo_organization_events WHERE id <= ?1 ORDER BY id LIMIT 1024
         )",
        [committed_cursor],
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{migration::{self, Backups, DbKind}, pragma};

    fn db(kind: DbKind) -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        pragma::apply(&conn, false).unwrap();
        migration::apply(&mut conn, kind, Backups::none(), 1).unwrap();
        conn
    }

    fn asset(conn: &Connection) -> i64 {
        conn.execute("INSERT INTO assets(imported_at, updated_at) VALUES (1, 1)", []).unwrap();
        conn.last_insert_rowid()
    }

    fn group(repos: &[&str]) -> RuleGroup {
        RuleGroup {
            repository_ids: repos.iter().map(|s| (*s).into()).collect(),
            min_rating: Some(4),
            ..RuleGroup::default()
        }
    }

    #[test]
    fn rule_groups_are_or_and_each_group_is_and_with_explicit_repos() {
        let first = group(&["B", "A", "A"]);
        let second = RuleGroup { repository_ids: vec!["C".into()], tag_keys: vec!["  旅行 ".into()], ..RuleGroup::default() };
        let rules = normalize_rules(RuleSet { groups: vec![first.clone(), second.clone(), first] }).unwrap();
        assert_eq!(rules.groups.len(), 2);
        assert_eq!(rules.groups.iter().find(|g| g.min_rating.is_some()).unwrap().repository_ids, ["A", "B"]);
        assert_eq!(rules.groups.iter().find(|g| !g.tag_keys.is_empty()).unwrap().tag_keys, ["旅行"]);
        assert_eq!(filter_for_group(&rules.groups[0]).combinator, query::Combinator::And);
        assert!(normalize_rules(RuleSet { groups: vec![group(&[])] }).is_err());
        assert!(normalize_rules(RuleSet { groups: vec![RuleGroup { min_rating: Some(6), ..group(&["A"]) }] }).is_err());
        assert!(normalize_rules(RuleSet { groups: vec![group(&["A"]); 17] }).is_err());
        assert!(normalize_rules(RuleSet { groups: vec![RuleGroup {
            tag_keys: (0..65).map(|i| format!("标签{i}")).collect(), ..group(&["A"])
        }] }).is_err());
    }

    #[test]
    fn catalog_uid_and_directory_tags_do_not_inherit_to_photo() {
        let cat = db(DbKind::Catalog);
        let id = asset(&cat);
        let photo = photo_ref(&cat, "repo", id).unwrap().unwrap();
        assert_eq!(photo.photo_uid.len(), 32);
        set_directory_tag(&cat, "photos/云南", "  旅行 ", true, 2).unwrap();
        assert_eq!(directories_for_tag(&cat, "旅行", 20, 0).unwrap(), ["photos/云南"]);
        assert_eq!(directory_tag_counts(&cat).unwrap().get("旅行"), Some(&1));
        assert!(photo_tags(&cat, id).unwrap().is_empty());
        assert!(!set_directory_tag(&cat, "photos/云南", "旅行", true, 3).unwrap());
        assert!(set_directory_tag(&cat, "photos/云南", "旅行", false, 4).unwrap());
        assert!(directories_for_tag(&cat, "旅行", 20, 0).unwrap().is_empty());
        assert!(set_directory_tag(&cat, "../escape", "旅行", true, 2).is_err());
    }

    #[test]
    fn legacy_photo_tag_text_is_mirrored_and_kept_separate_from_directory() {
        let app = db(DbKind::App);
        let cat = db(DbKind::Catalog);
        let id = asset(&cat);
        let tag_id = tags::ensure_tag(&app, "旅行", 1).unwrap();
        cat.execute("INSERT INTO asset_tags(asset_id, tag_id, tagged_at) VALUES (?1, ?2, 3)", params![id, tag_id]).unwrap();
        assert!(photo_tags(&cat, id).unwrap().is_empty());
        sync_legacy_terms(&cat, &tags::list_all(&app).unwrap()).unwrap();
        assert_eq!(photo_tags(&cat, id).unwrap(), ["旅行"]);
        set_directory_tag(&cat, "photos/云南", "旅行", true, 4).unwrap();
        cat.execute("DELETE FROM asset_tags WHERE asset_id = ?1 AND tag_id = ?2", params![id, tag_id]).unwrap();
        assert!(photo_tags(&cat, id).unwrap().is_empty());
        assert_eq!(directories_for_tag(&cat, "旅行", 20, 0).unwrap(), ["photos/云南"]);
    }

    fn ai_result_json(tag: &str) -> String {
        let result = crate::store::photo_tags::AiResult {
            source_key: "original-v1".into(),
            model_sha256: "a".repeat(64),
            pipeline_sha256: "b".repeat(64),
            generated_at: 2,
            origin: crate::store::photo_tags::AiOrigin::Local,
            valid: true,
            evidence: vec![crate::store::photo_tags::AiEvidence {
                concept_key: "person".into(),
                tag_name: tag.into(),
                score: 0.4,
                accepted: true,
            }],
        };
        serde_json::to_string(&result).unwrap()
    }

    #[test]
    fn stale_legacy_id_is_repointed_when_the_same_name_is_created_again() {
        // 词典条目被清理后同名重建：catalog 里的旧 legacy id 指不到任何词典行。
        // 不重新指过去的话，新挂的标签没有文字投影，筛选与导出里会整个消失。
        let cat = db(DbKind::Catalog);
        let id = asset(&cat);
        cat.execute(
            "INSERT INTO tag_terms(tag_key,display_name,legacy_tag_id) VALUES('旅行','旅行',9)",
            [],
        )
        .unwrap();
        let fresh = tags::Tag {
            id: 10,
            name: "旅行".into(),
            name_folded: "旅行".into(),
            use_count: 0,
            created_at: 1,
        };
        sync_legacy_terms(&cat, &[fresh]).unwrap();
        cat.execute("INSERT INTO asset_tags(asset_id,tag_id,tagged_at) VALUES(?1,10,5)", [id])
            .unwrap();
        assert_eq!(photo_tags(&cat, id).unwrap(), ["旅行"]);
    }

    #[test]
    fn tag_text_rename_moves_sources_and_rewrites_evidence() {
        let cat = db(DbKind::Catalog);
        let id = asset(&cat);
        cat.execute(
            "INSERT INTO tag_terms(tag_key,display_name,legacy_tag_id) VALUES('旅行','旅行',7)",
            [],
        )
        .unwrap();
        cat.execute("INSERT INTO asset_tags(asset_id,tag_id,tagged_at) VALUES(?1,7,1)", [id])
            .unwrap();
        // 手动来源由 asset_tags 的触发器写；这里只补来源类型为 ai 的那一条。
        cat.execute(
            "INSERT INTO asset_tag_sources(asset_id,tag_key,source,tagged_at) VALUES(?1,'旅行','ai',1)",
            [id],
        )
        .unwrap();
        cat.execute(
            "INSERT INTO directory_tags(directory_key,tag_key,tagged_at) VALUES('photos/a','旅行',1)",
            [],
        )
        .unwrap();
        cat.execute(
            "INSERT INTO asset_tag_masks(asset_id,tag_key,masked_at) VALUES(?1,'旅行',1)",
            [id],
        )
        .unwrap();
        cat.execute(
            "INSERT INTO photo_ai_vocabulary(concept_key,tag_key) VALUES('person','旅行')",
            [],
        )
        .unwrap();
        cat.execute(
            "INSERT INTO photo_ai_results(asset_id,source_key,result_json,valid) VALUES(?1,'x',?2,1)",
            params![id, ai_result_json("旅行")],
        )
        .unwrap();

        let migration = TagTextMigration {
            from_key: "旅行".into(),
            from_display: "旅行".into(),
            to_key: "远行".into(),
            to_display: "远行".into(),
            to_legacy_id: Some(7),
        };
        let outcome = apply_tag_text(&cat, &migration).unwrap();
        assert_eq!(outcome.assets, [id]);
        assert_eq!(outcome.sources, 2);
        assert_eq!(outcome.masks, 1);
        assert_eq!(directories_for_tag(&cat, "远行", 20, 0).unwrap(), ["photos/a"]);
        assert_eq!(
            cat.query_row("SELECT count(*) FROM tag_terms", [], |r| r.get::<_, i64>(0)).unwrap(),
            1
        );
        assert_eq!(
            cat.query_row("SELECT legacy_tag_id FROM tag_terms WHERE tag_key='远行'", [], |r| r
                .get::<_, Option<i64>>(0))
                .unwrap(),
            Some(7)
        );
        assert_eq!(
            cat.query_row("SELECT tag_key FROM photo_ai_vocabulary WHERE concept_key='person'", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "远行"
        );
        let json: String = cat
            .query_row("SELECT result_json FROM photo_ai_results WHERE asset_id=?1", [id], |r| r.get(0))
            .unwrap();
        let parsed: crate::store::photo_tags::AiResult = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.evidence[0].tag_name, "远行");
        // 屏蔽跟着文字走：有效集合里仍然没有它。
        assert!(photo_tags(&cat, id).unwrap().is_empty());
        cat.execute("DELETE FROM asset_tag_masks WHERE tag_key='远行'", []).unwrap();
        assert_eq!(photo_tags(&cat, id).unwrap(), ["远行"]);
        // 重放同一份迁移是空操作。
        assert_eq!(apply_tag_text(&cat, &migration).unwrap().assets.len(), 0);
    }

    #[test]
    fn tag_text_merge_dedupes_sources_and_keeps_legacy_ids_consistent() {
        let cat = db(DbKind::Catalog);
        let id = asset(&cat);
        cat.execute_batch(
            "INSERT INTO tag_terms(tag_key,display_name,legacy_tag_id) VALUES('旅行','旅行',1);
             INSERT INTO tag_terms(tag_key,display_name,legacy_tag_id) VALUES('远行','远行',2);",
        )
        .unwrap();
        cat.execute("INSERT INTO asset_tags(asset_id,tag_id,tagged_at) VALUES(?1,1,1)", [id])
            .unwrap();
        cat.execute("INSERT INTO asset_tags(asset_id,tag_id,tagged_at) VALUES(?1,2,1)", [id])
            .unwrap();
        // 两条手动来源由 asset_tags 触发器写；这里只补 ai 来源。
        cat.execute(
            "INSERT INTO asset_tag_sources(asset_id,tag_key,source,tagged_at) VALUES(?1,'远行','ai',1)",
            [id],
        )
        .unwrap();
        cat.execute(
            "INSERT INTO photo_ai_results(asset_id,source_key,result_json,valid) VALUES(?1,'x',?2,1)",
            params![id, ai_result_json("旅行")],
        )
        .unwrap();
        let migration = TagTextMigration {
            from_key: "旅行".into(),
            from_display: "旅行".into(),
            to_key: "远行".into(),
            to_display: "远行".into(),
            to_legacy_id: Some(2),
        };
        apply_tag_text(&cat, &migration).unwrap();
        assert_eq!(
            cat.query_row("SELECT count(*) FROM tag_terms", [], |r| r.get::<_, i64>(0)).unwrap(),
            1
        );
        assert_eq!(photo_tags(&cat, id).unwrap(), ["远行"]);
        assert_eq!(
            cat.query_row("SELECT count(*) FROM asset_tags", [], |r| r.get::<_, i64>(0)).unwrap(),
            1
        );
        assert_eq!(
            cat.query_row("SELECT tag_id FROM asset_tags WHERE asset_id=?1", [id], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        assert_eq!(
            cat.query_row("SELECT count(*) FROM asset_tag_sources", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            2
        );
    }

    #[test]
    fn bucket_rules_follow_a_renamed_tag_and_bump_the_revision() {
        let app = db(DbKind::App);
        let rules = RuleSet {
            groups: vec![RuleGroup {
                repository_ids: vec!["A".into()],
                tag_keys: vec!["旅行".into()],
                ..RuleGroup::default()
            }],
        };
        let bucket = create_bucket(&app, "出行", rules, 1).unwrap();
        assert_eq!(rewrite_bucket_tag_rules(&app, "旅行", "远行", 2).unwrap(), 1);
        let after = bucket_by_id(&app, bucket.id).unwrap().unwrap();
        assert_eq!(after.rules.groups[0].tag_keys, ["远行"]);
        assert!(after.rule_revision > bucket.rule_revision);
        let scans: i64 = app
            .query_row("SELECT count(*) FROM photo_bucket_scans WHERE bucket_id=?1", [bucket.id], |r| r.get(0))
            .unwrap();
        assert_eq!(scans, 1);
    }

    #[test]
    fn bucket_members_are_cross_repo_idempotent_and_exclusion_wins() {
        let app = db(DbKind::App);
        let rules = RuleSet { groups: vec![group(&["A", "B"])] };
        let bucket = create_bucket(&app, "飞鸟", rules, 1).unwrap();
        let a = PhotoRef { repository_id: "A".into(), photo_uid: "same".into(), asset_id: 1 };
        let b = PhotoRef { repository_id: "B".into(), photo_uid: "same".into(), asset_id: 1 };
        assert!(add_auto_member(&app, bucket.id, bucket.rule_revision, &a, 2).unwrap());
        assert!(!add_auto_member(&app, bucket.id, bucket.rule_revision, &a, 2).unwrap());
        assert!(add_auto_member(&app, bucket.id, bucket.rule_revision, &b, 2).unwrap());
        assert_eq!(bucket_by_id(&app, bucket.id).unwrap().unwrap().member_count, 2);
        assert!(remove_member(&app, bucket.id, &a, 3).unwrap());
        assert!(!add_auto_member(&app, bucket.id, bucket.rule_revision, &a, 4).unwrap());
        assert_eq!(add_members(&app, bucket.id, std::slice::from_ref(&a), 5).unwrap(), 1);
        assert_eq!(member_refs(&app, bucket.id, "A").unwrap(), [a]);
        let edited = set_bucket_rules(&app, bucket.id, "飞鸟与海", RuleSet { groups: vec![group(&["B"])] }, 6).unwrap().unwrap();
        assert!(!add_auto_member(&app, bucket.id, bucket.rule_revision, &b, 7).unwrap());
        assert!(edited.rule_revision > bucket.rule_revision);
        set_bucket_paused(&app, bucket.id, true, 8).unwrap();
        assert!(!add_auto_member(&app, bucket.id, edited.rule_revision, &b, 9).unwrap());
        set_bucket_pinned(&app, bucket.id, true, 10).unwrap();
        assert!(!delete_bucket(&app, bucket.id).unwrap());
        set_bucket_pinned(&app, bucket.id, false, 11).unwrap();
        assert!(delete_bucket(&app, bucket.id).unwrap());
    }

    #[test]
    fn bucket_names_stay_unique_and_report_a_readable_error() {
        let app = db(DbKind::App);
        let first = create_bucket(&app, "海边", RuleSet::default(), 1).unwrap();
        let second = create_bucket(&app, "山野", RuleSet::default(), 2).unwrap();

        assert!(rename_bucket(&app, second.id, "山间", 3).unwrap());
        let err = rename_bucket(&app, second.id, "海边", 4).unwrap_err();
        assert!(err.to_string().contains("已存在同名相片桶"), "{err}");
        assert_eq!(bucket_by_id(&app, second.id).unwrap().unwrap().name, "山间", "撞名不改动原值");
        // 自己改回自己的名字不算撞名
        assert!(rename_bucket(&app, first.id, "海边", 5).unwrap());
        // 新建撞名同样给人话
        let err = create_bucket(&app, "海边", RuleSet::default(), 6).unwrap_err();
        assert!(err.to_string().contains("已存在同名相片桶"), "{err}");
    }

    #[test]
    fn removing_many_members_is_one_idempotent_batch_and_excludes_each_auto_member() {
        let app = db(DbKind::App);
        let bucket = create_bucket(&app, "批量", RuleSet { groups: vec![group(&["A"])] }, 1).unwrap();
        let a = PhotoRef { repository_id: "A".into(), photo_uid: "u1".into(), asset_id: 1 };
        let b = PhotoRef { repository_id: "A".into(), photo_uid: "u2".into(), asset_id: 2 };
        assert_eq!(add_members(&app, bucket.id, &[a.clone(), b.clone()], 2).unwrap(), 2);

        assert_eq!(remove_members(&app, bucket.id, &[a.clone(), b.clone()], 3).unwrap(), 2);
        assert_eq!(bucket_by_id(&app, bucket.id).unwrap().unwrap().member_count, 0);
        for photo in [&a, &b] {
            assert!(!add_auto_member(&app, bucket.id, bucket.rule_revision, photo, 4).unwrap());
        }
        // 重放同一批不再计为移出，也不会重复写排除。
        assert_eq!(remove_members(&app, bucket.id, &[a, b], 5).unwrap(), 0);
        let exclusions: i64 = app.query_row(
            "SELECT count(*) FROM photo_bucket_exclusions WHERE bucket_id = ?1",
            [bucket.id],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(exclusions, 2);
    }

    #[test]
    fn member_counts_follow_repository_and_prune_drops_dead_rows() {
        let app = db(DbKind::App);
        let a = PhotoRef { repository_id: "A".into(), photo_uid: "u1".into(), asset_id: 1 };
        let b = PhotoRef { repository_id: "B".into(), photo_uid: "u2".into(), asset_id: 2 };
        let (bucket, added) = create_bucket_with_members(
            &app, "跨库", RuleSet::default(), &[a.clone(), b.clone()], 1,
        ).unwrap();
        assert_eq!(added, 2);
        let loaded = bucket_by_id(&app, bucket.id).unwrap().unwrap();
        assert_eq!(loaded.member_count, 2);
        assert_eq!(loaded.member_counts_by_repository.get("A"), Some(&1));
        assert_eq!(loaded.member_counts_by_repository.get("B"), Some(&1));

        assert_eq!(prune_members(&app, bucket.id, std::slice::from_ref(&a)).unwrap(), 1);
        let after = bucket_by_id(&app, bucket.id).unwrap().unwrap();
        assert_eq!(after.member_count, 1);
        assert_eq!(after.member_counts_by_repository.get("A"), None);
        assert_eq!(after.member_counts_by_repository.get("B"), Some(&1));
        assert_eq!(member_refs(&app, bucket.id, "B").unwrap(), [b]);
    }

    #[test]
    fn stale_member_cannot_point_at_a_reused_asset_number() {
        let cat = db(DbKind::Catalog);
        let id = asset(&cat);
        let original = photo_ref(&cat, "A", id).unwrap().unwrap();
        assert_eq!(valid_member_refs(&cat, vec![original.clone()]).unwrap(), std::slice::from_ref(&original));
        cat.execute("DELETE FROM assets WHERE id = ?1", [id]).unwrap();
        cat.execute("INSERT INTO assets(id, imported_at, updated_at) VALUES (?1, 2, 2)", [id]).unwrap();
        assert_ne!(photo_ref(&cat, "A", id).unwrap().unwrap().photo_uid, original.photo_uid);
        assert!(valid_member_refs(&cat, vec![original]).unwrap().is_empty());
    }

    #[test]
    fn batched_photo_refs_keep_uid_identity_and_reject_missing_assets() {
        let cat = db(DbKind::Catalog);
        let first = asset(&cat);
        let second = asset(&cat);
        let refs = photo_refs(&cat, "库 A", &[first, second, first]).unwrap();
        assert_eq!(refs.len(), 3);
        assert_eq!(refs[0], refs[2]);
        assert_ne!(refs[0].photo_uid, refs[1].photo_uid);
        assert!(photo_refs(&cat, "库 A", &[first, second + 1]).is_err());
        assert!(photo_refs(&cat, "库 A", &[0]).is_err());

        let existing = existing_photo_refs(&cat, "库 A", &[first, second + 1, 0, second]).unwrap();
        assert_eq!(existing.iter().map(|photo| photo.asset_id).collect::<Vec<_>>(), [first, second]);
        assert_eq!(existing[0].photo_uid, refs[0].photo_uid);
        assert_eq!(existing[1].photo_uid, refs[1].photo_uid);
    }

    #[test]
    fn create_with_members_is_atomic_and_idempotent() {
        let app = db(DbKind::App);
        let photos = [
            PhotoRef { repository_id: "A".into(), photo_uid: "u1".into(), asset_id: 1 },
            PhotoRef { repository_id: "A".into(), photo_uid: "u2".into(), asset_id: 2 },
        ];
        let (bucket, added) = create_bucket_with_members(&app, "海边", RuleSet::default(), &photos, 1).unwrap();
        assert_eq!(added, 2);
        assert_eq!(bucket.member_count, 2);
        assert_eq!(member_refs(&app, bucket.id, "A").unwrap().len(), 2);
        // 无效引用整单失败：桶与成员都不留
        let bad = [PhotoRef { repository_id: "".into(), photo_uid: "u3".into(), asset_id: 3 }];
        assert!(create_bucket_with_members(&app, "应回滚", RuleSet::default(), &bad, 2).is_err());
        assert!(list_buckets(&app).unwrap().iter().all(|b| b.name != "应回滚"));
        // 重名（折叠后相同）同样整单回滚
        assert!(create_bucket_with_members(&app, " 海边 ", RuleSet::default(), &photos, 3).is_err());
        assert_eq!(list_buckets(&app).unwrap().len(), 1);
    }

    #[test]
    fn scan_and_event_replay_add_once_without_readding_excluded_photo() {
        let app = db(DbKind::App);
        let cat = db(DbKind::Catalog);
        let first = asset(&cat);
        cat.execute("UPDATE assets SET rating = 5 WHERE id = ?1", [first]).unwrap();
        let rules = RuleSet { groups: vec![
            group(&["A"]),
            RuleGroup { repository_ids: vec!["A".into()], likes: vec!["like".into()], ..RuleGroup::default() },
        ] };
        let bucket = create_bucket(&app, "自动", rules, 1).unwrap();
        assert!(reconcile_scan_batch(&app, &cat, "A", 2).unwrap());
        assert!(!reconcile_scan_batch(&app, &cat, "A", 2).unwrap());
        assert_eq!(bucket_by_id(&app, bucket.id).unwrap().unwrap().member_count, 1);
        assert!(reconcile_events_batch(&app, &cat, "A", 3).unwrap());
        let committed = event_cursor(&app, "A").unwrap();
        assert!(prune_events(&cat, committed).unwrap() > 0);
        assert_eq!(prune_events(&cat, committed).unwrap(), 0);
        assert!(!reconcile_events_batch(&app, &cat, "A", 3).unwrap());
        assert_eq!(bucket_by_id(&app, bucket.id).unwrap().unwrap().member_count, 1);
        let photo = photo_ref(&cat, "A", first).unwrap().unwrap();
        remove_member(&app, bucket.id, &photo, 4).unwrap();
        cat.execute("UPDATE assets SET rating = 4 WHERE id = ?1", [first]).unwrap();
        reconcile_events_batch(&app, &cat, "A", 5).unwrap();
        assert_eq!(bucket_by_id(&app, bucket.id).unwrap().unwrap().member_count, 0);
        let second = asset(&cat);
        cat.execute("UPDATE assets SET like_state = 'like' WHERE id = ?1", [second]).unwrap();
        reconcile_events_batch(&app, &cat, "A", 6).unwrap();
        assert_eq!(bucket_by_id(&app, bucket.id).unwrap().unwrap().member_count, 1);
    }
    #[test]
    fn applied_marker_never_moves_backwards() {
        let cat = db(DbKind::Catalog);
        assert_eq!(last_applied_tag_text(&cat).unwrap(), 0);
        mark_tag_text_applied(&cat, 7, 1).unwrap();
        mark_tag_text_applied(&cat, 3, 2).unwrap();
        assert_eq!(last_applied_tag_text(&cat).unwrap(), 7);
    }

    #[test]
    fn auto_buckets_see_ai_tags_but_never_directory_tags() {
        let app = db(DbKind::App);
        let cat = db(DbKind::Catalog);
        let id = asset(&cat);
        cat.execute(
            "INSERT INTO tag_terms(tag_key,display_name,legacy_tag_id) VALUES('鸟','鸟',NULL)",
            [],
        )
        .unwrap();
        cat.execute(
            "INSERT INTO asset_tag_sources(asset_id,tag_key,source,tagged_at) VALUES(?1,'鸟','ai',1)",
            [id],
        )
        .unwrap();
        cat.execute(
            "INSERT INTO photo_ai_results(asset_id,source_key,result_json,valid) VALUES(?1,'x',?2,1)",
            params![id, ai_result_json("鸟")],
        )
        .unwrap();
        set_directory_tag(&cat, "photos/云南", "旅行", true, 2).unwrap();
        let birds = create_bucket(&app, "鸟", RuleSet {
            groups: vec![RuleGroup { repository_ids: vec!["A".into()], tag_keys: vec!["鸟".into()], ..RuleGroup::default() }],
        }, 3).unwrap();
        let travel = create_bucket(&app, "旅行桶", RuleSet {
            groups: vec![RuleGroup { repository_ids: vec!["A".into()], tag_keys: vec!["旅行".into()], ..RuleGroup::default() }],
        }, 4).unwrap();
        assert!(reconcile_scan_batch(&app, &cat, "A", 5).unwrap());
        assert!(reconcile_scan_batch(&app, &cat, "A", 6).unwrap());
        assert!(!reconcile_scan_batch(&app, &cat, "A", 7).unwrap());
        assert_eq!(bucket_by_id(&app, birds.id).unwrap().unwrap().member_count, 1);
        assert_eq!(bucket_by_id(&app, travel.id).unwrap().unwrap().member_count, 0);
    }

    #[test]
    fn paused_bucket_waits_and_stale_scan_revisions_are_dropped() {
        let app = db(DbKind::App);
        let cat = db(DbKind::Catalog);
        let id = asset(&cat);
        cat.execute("UPDATE assets SET rating = 5 WHERE id = ?1", [id]).unwrap();
        let bucket = create_bucket(&app, "高分", RuleSet { groups: vec![group(&["A"])] }, 1).unwrap();
        // 暂停期间不领取任何补扫。
        set_bucket_paused(&app, bucket.id, true, 2).unwrap();
        assert!(!reconcile_scan_batch(&app, &cat, "A", 3).unwrap());
        assert_eq!(bucket_by_id(&app, bucket.id).unwrap().unwrap().member_count, 0);
        // 恢复后补扫一次就收进来。
        set_bucket_paused(&app, bucket.id, false, 4).unwrap();
        assert!(reconcile_scan_batch(&app, &cat, "A", 5).unwrap());
        assert_eq!(bucket_by_id(&app, bucket.id).unwrap().unwrap().member_count, 1);
        // 改规则会 bump revision；旧 revision 的扫描行应当被丢弃，不能继续按旧规则收照片。
        let rules = RuleSet { groups: vec![RuleGroup { min_rating: Some(5), ..group(&["A"]) }] };
        let updated = set_bucket_rules(&app, bucket.id, "高分", rules, 6).unwrap().unwrap();
        app.execute(
            "UPDATE photo_bucket_scans SET rule_revision = ?1 WHERE bucket_id = ?2",
            params![bucket.rule_revision, bucket.id],
        )
        .unwrap();
        assert!(updated.rule_revision > bucket.rule_revision);
        assert!(reconcile_scan_batch(&app, &cat, "A", 7).unwrap());
        let left: i64 = app
            .query_row("SELECT count(*) FROM photo_bucket_scans WHERE bucket_id = ?1", [bucket.id], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0);
    }

    /// 自动 → 普通 → 自动 往返：清空规则时必须把桶级排除一起清掉。
    ///
    /// 排除只在「有规则」时写（`remove_member` 的 `rule_json IS NOT NULL` 判据），
    /// 规格 §5.1 要求普通桶移出不预造排除、升级自动桶时按新规则正常补收。
    /// 不清的话，往返之后历史排除会把一批照片永久挡在桶外。
    #[test]
    fn clearing_rules_drops_exclusions_so_a_later_auto_round_still_collects() {
        let app = db(DbKind::App);
        let cat = db(DbKind::Catalog);
        let id = asset(&cat);
        let photo = photo_ref(&cat, "repo", id).unwrap().unwrap();
        let all_in_repo = RuleSet { groups: vec![RuleGroup { repository_ids: vec!["repo".into()], ..RuleGroup::default() }] };
        let exclusions = |conn: &Connection| -> i64 {
            conn.query_row(
                "SELECT count(*) FROM photo_bucket_exclusions WHERE bucket_id = ?1",
                [bucket_id_of(conn)],
                |r| r.get(0),
            )
            .unwrap()
        };
        fn bucket_id_of(conn: &Connection) -> i64 {
            conn.query_row("SELECT id FROM photo_buckets LIMIT 1", [], |r| r.get(0)).unwrap()
        }

        let bucket = create_bucket(&app, "自动", all_in_repo.clone(), 1).unwrap();
        add_members(&app, bucket.id, std::slice::from_ref(&photo), 2).unwrap();
        assert!(remove_member(&app, bucket.id, &photo, 3).unwrap());
        assert_eq!(exclusions(&app), 1, "自动桶移出要写排除");

        // 自动 → 普通：排除一起清
        set_bucket_rules(&app, bucket.id, "自动", RuleSet { groups: vec![] }, 4).unwrap();
        assert_eq!(exclusions(&app), 0, "改回普通桶必须清掉排除");

        // 普通 → 自动：同一张照片重新命中规则并入桶，不被历史排除挡住
        set_bucket_rules(&app, bucket.id, "自动", all_in_repo, 5).unwrap();
        while reconcile_scan_batch(&app, &cat, "repo", 6).unwrap() {}
        assert!(
            member_refs(&app, bucket.id, "repo").unwrap().iter().any(|p| p.photo_uid == photo.photo_uid),
            "往返之后规则匹配的照片要能重新入桶"
        );
    }

    /// 分块批量校验与逐条点查同口径，且跨分块边界不丢行。
    #[test]
    fn valid_member_refs_batches_across_chunk_boundaries() {
        let cat = db(DbKind::Catalog);
        let chunk = super::super::marking::ID_CHUNK as i64;
        let total = chunk * 2 + 7;
        let mut refs = Vec::new();
        for _ in 0..total {
            let id = asset(&cat);
            refs.push(photo_ref(&cat, "repo", id).unwrap().unwrap());
        }
        // 掐掉一个分块边界上的成员，再塞一张不存在的 id
        let dropped = refs[chunk as usize].clone();
        refs.remove(chunk as usize);
        refs.push(PhotoRef { repository_id: "repo".into(), photo_uid: "nope".into(), asset_id: 999_999 });

        let valid = valid_member_refs(&cat, refs.clone()).unwrap();
        assert_eq!(valid.len(), refs.len() - 1, "只丢掉那张不存在的");
        assert!(!valid.iter().any(|reference| reference.asset_id == 999_999));
        assert!(!valid.iter().any(|reference| reference.photo_uid == dropped.photo_uid));

        // 逐条口径对照
        for reference in &valid {
            let current: Option<String> = cat
                .query_row("SELECT organization_uid FROM assets WHERE id = ?1", [reference.asset_id], |r| r.get(0))
                .unwrap();
            assert_eq!(current.as_deref(), Some(reference.photo_uid.as_str()));
        }
        assert!(valid_member_refs(&cat, Vec::new()).unwrap().is_empty());
    }

    /// 词典投影位点：没同步过 = `None`；记下之后读得回来。
    #[test]
    fn dictionary_sync_state_round_trips() {
        let cat = db(DbKind::Catalog);
        assert_eq!(synced_dictionary_epoch(&cat).unwrap(), None);
        mark_dictionary_synced(&cat, 7).unwrap();
        assert_eq!(synced_dictionary_epoch(&cat).unwrap(), Some(7));
        mark_dictionary_synced(&cat, 9).unwrap();
        assert_eq!(synced_dictionary_epoch(&cat).unwrap(), Some(9), "单行表：覆盖而不是追加");
    }
}
