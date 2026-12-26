//! 标签命令：**全局词典**（`app.db`）侧的查询与创建。
//!
//! 标签分两处存（`AGENTS.md` §6.4）：
//!
//! * **词典**在 `app.db` 的 `tags` 表 —— 名字、折叠名、使用次数。**跨库共用**；
//! * **关联**（哪张照片身上有哪些标签）在各库的 `catalog.db` 的 `asset_tags` 里。
//!
//! 这个文件管词典侧的全部命令：列/搜（[`tag_list`] / [`tag_list_all`]）、建（[`tag_ensure`]）、
//! 计数与清理（[`tag_stats`] / [`tag_prune_unused`]）、改名与合并（[`tag_rename`]）。
//! 「给照片挂/摘标签」走 `browse_mark` 的 `attachTags` / `detachTags`
//! （它在写事务里改关联，并不会动词典 —— 新标签要先经 `tag_ensure` 建出来）。
//!
//! 使用次数（`use_count`）的同步在调用方那侧：词典是全局的、关联是分库的，
//! 单库重算必然算少，所以按「本次新增/摘掉」做加减（见 `browse.rs` 的 `sync_tag_counts`）。
//!
//! 清理与改名都要跨库：清理先向各库要「仍在引用的文字」，改名把文字迁移写进
//! `tag_text_migrations` 日志、各库按位点重放（见 `store::organization`）。

use raybend::store::db::AppDb;
use raybend::store::{organization, repository, tags};
use serde::Serialize;
use std::collections::BTreeSet;
use tauri::{AppHandle, Manager, Runtime};

use crate::browse::BrowseState;
use crate::db::DbState;
use crate::source::blocking;

/// 词典里的一条标签（前端画标签 chips 用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagDto {
    pub id: i64,
    /// 展示名（保留用户输入的大小写与写法）
    pub name: String,
    pub use_count: i64,
}

impl From<tags::Tag> for TagDto {
    fn from(tag: tags::Tag) -> Self {
        Self {
            id: tag.id,
            name: tag.name,
            use_count: tag.use_count,
        }
    }
}

/// 搜索标签（标签弹窗的「输入即搜」）。
///
/// * `query` 空/缺省 → 按使用次数列出一批常用的（弹窗一打开就有东西可点）；
/// * `limit` 缺省 50、夹在 1..=500（别让前端一次把词典倒出来）。
#[tauri::command]
pub async fn tag_list<R: Runtime>(
    app: AppHandle<R>,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<TagDto>, String> {
    let handle = app.clone();
    blocking(move || {
        let state = handle.state::<DbState>();
        let text = query.unwrap_or_default();
        let take = limit.unwrap_or(50).clamp(1, 500);
        state.with(&handle, |db: &AppDb| {
            db.read(|conn| tags::search_tags(conn, &text, take))
                .map(|list| list.into_iter().map(TagDto::from).collect())
                .map_err(|e| e.to_string())
        })
    })
    .await
}

/// 词典全量（给「名字解析」用，不做手输搜索列表）。
///
/// 标签弹窗与右栏需要把任意一个 tag id 还原成名字；分页/限额会让低频标签退化成 `#id`，
/// 所以名字解析走这一条（`store::tags::list_all` 本来就是全量查询）。
#[tauri::command]
pub async fn tag_list_all<R: Runtime>(app: AppHandle<R>) -> Result<Vec<TagDto>, String> {
    let handle = app.clone();
    blocking(move || {
        let state = handle.state::<DbState>();
        state.with(&handle, |db: &AppDb| {
            db.read(tags::list_all)
                .map(|list| list.into_iter().map(TagDto::from).collect())
                .map_err(|e| e.to_string())
        })
    })
    .await
}

/// 标签词典的计数/上限/未使用数（界面显示 `n / 5000` 与清理入口用）。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagStatsDto {
    pub total: i64,
    pub limit: i64,
    pub unused: i64,
}

#[tauri::command]
pub async fn tag_stats<R: Runtime>(app: AppHandle<R>) -> Result<TagStatsDto, String> {
    let handle = app.clone();
    blocking(move || {
        let (total, limit, cheap_unused) = handle.state::<DbState>().with(&handle, |db: &AppDb| {
            db.read(|conn| {
                let total = tags::count_tags(conn)?;
                let unused = tags::count_unused_tags(conn)?;
                Ok((total, tags::MAX_TAGS, unused))
            })
            .map_err(|e| e.to_string())
        })?;
        // 未满额时没人会点清理，不必为几个数去开每一个库；到顶了才把引用集问全。
        let unused = if total >= limit {
            let keep = referenced_tag_keys(&handle)?;
            handle.state::<DbState>().with(&handle, |db: &AppDb| {
                db.read(|conn| tags::count_unused_except(conn, &keep))
                    .map_err(|e| e.to_string())
            })?
        } else {
            cheap_unused
        };
        Ok(TagStatsDto { total, limit, unused })
    })
    .await
}

/// 清掉未使用标签（`use_count = 0`），腾出 5000 名额。返回删除条数。
///
/// 删除不是只看计数：目录标签与 sidecar 采纳**不增 `use_count`**，所以先向各库
/// 要一份「仍在引用的文字」，引用了的一律不删（2026-11-17 崔总：目录标签肯定算已使用）。
#[tauri::command]
pub async fn tag_prune_unused<R: Runtime>(app: AppHandle<R>) -> Result<usize, String> {
    let handle = app.clone();
    blocking(move || {
        let keep = referenced_tag_keys(&handle)?;
        handle.state::<DbState>().with(&handle, |db: &AppDb| {
            db.write(move |conn| tags::prune_unused_except(conn, &keep))
                .map_err(|e| e.to_string())
        })
    })
    .await
}

/// 已登记的库（改名 / 清理都要先把它们全部走一遍）。
fn registered_ids<R: Runtime>(app: &AppHandle<R>) -> Result<Vec<String>, String> {
    app.state::<DbState>()
        .with(app, |db: &AppDb| {
            db.read(repository::list_repositories)
                .map_err(|e| e.to_string())
        })
        .map(|rows| rows.into_iter().map(|row| row.id).collect())
}

/// 各库仍在引用的标签文字（照片来源 / 目录标签 / 文字禁止 / AI 词表）。
///
/// 有库当前打不开就直接失败 —— 只看得到一半库就判断「这个词没人用」是不安全的。
fn referenced_tag_keys<R: Runtime>(app: &AppHandle<R>) -> Result<BTreeSet<String>, String> {
    let mut keys = BTreeSet::new();
    for id in registered_ids(app)? {
        let catalog = app
            .state::<BrowseState>()
            .lease(app, &id)
            .map_err(|e| format!("库「{id}」当前不可用（{e}），请先挂载后再清理"))?;
        let found = catalog
            .read(organization::referenced_tag_keys)
            .map_err(|e| e.to_string())?;
        keys.extend(found);
    }
    Ok(keys)
}

/// 改名 / 合并的结果。冲突单独一个状态，前端据此弹「同名是否合并」。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum TagRenameOutcome {
    /// 已经有同名标签；`merge=true` 重发才会合并。
    Conflicted { id: i64, name: String },
    /// `pending` = 本次没能改到的库（下次打开时按日志自动重放）。
    Renamed { name: String, merged: bool, pending: Vec<String> },
}

/// 改标签名；目标名已存在时返回 `Conflicted`，由用户确认后再以 `merge=true` 调用。
///
/// 合并 = 把这个词的所有来源、目录绑定、禁止、AI 词表与旧数字关联搬到目标词上，
/// 然后删掉源词。改名与合共用同一条实现（同名即合并）。
#[tauri::command]
pub async fn tag_rename<R: Runtime>(
    app: AppHandle<R>,
    id: i64,
    name: String,
    merge: bool,
) -> Result<TagRenameOutcome, String> {
    let handle = app.clone();
    blocking(move || {
        let clean = tags::clean_name(&name).map_err(|e| e.to_string())?;
        let folded = tags::fold_name(&clean);
        let (source, found) = handle.state::<DbState>().with(&handle, |db: &AppDb| {
            db.read(|conn| Ok((tags::tag_by_id(conn, id)?, tags::tag_by_name(conn, &clean)?)))
                .map_err(|e| e.to_string())
        })?;
        let Some(source) = source else {
            return Err("标签已不存在".to_string());
        };
        let target = found.filter(|tag| tag.id != source.id);
        if let Some(target) = &target
            && !merge
        {
            return Ok(TagRenameOutcome::Conflicted {
                id: target.id,
                name: target.name.clone(),
            });
        }
        // 能打开的库当场改；打不开的记进日志，等那个库下次打开时重放（幂等）。
        let mut catalogs = Vec::new();
        let mut pending = Vec::new();
        for repo in registered_ids(&handle)? {
            match handle.state::<BrowseState>().lease(&handle, &repo) {
                Ok(catalog) => catalogs.push((repo, catalog)),
                Err(error) => {
                    log::warn!("[tags] 库 {repo} 当前打不开，改名留给下次打开时重放：{error}");
                    pending.push(repo);
                }
            }
        }
        let merged = target.is_some();
        let to_legacy = target.as_ref().map_or(source.id, |tag| tag.id);
        let now = raybend::store::time::now_millis();
        let from_key = source.name_folded.clone();
        let from_display = source.name.clone();
        let source_id = source.id;
        let target_id = target.map(|tag| tag.id);
        let to_key = folded.clone();
        let to_display = clean.clone();
        let migration_id = handle
            .state::<DbState>()
            .with(&handle, |db: &AppDb| {
                db.write(move |conn| {
                    tags::rename_with_journal(conn, source_id, target_id, &to_display, now)
                })
                .map_err(|e| e.to_string())
            })?;
        let migration = organization::TagTextMigration {
            from_key: from_key.clone(),
            from_display,
            to_key,
            to_display: clean.clone(),
            to_legacy_id: Some(to_legacy),
        };
        for (repo, catalog) in catalogs {
            let task = migration.clone();
            match catalog.write(move |conn| {
                organization::apply_tag_text_marked(conn, &task, migration_id, now)
            }) {
                Ok(outcome) => {
                    if !outcome.assets.is_empty() {
                        crate::sidecar::queue_sync(handle.clone(), &repo, outcome.assets);
                    }
                }
                Err(error) => {
                    log::warn!("[tags] 改名未落到库 {repo}，下次打开时重放：{error}");
                    pending.push(repo);
                }
            }
        }
        Ok(TagRenameOutcome::Renamed {
            name: clean,
            merged,
            pending,
        })
    })
    .await
}

/// 库打开时重放还没落地的改名 / 合并（幂等；失败留给下次）。
///
/// 日志在 app.db，写在 `tag_rename` 的同一事务里 —— 所以「词典改了、库没改」
/// 只会出现在库当时打不开的那一次，不会丢。
pub(crate) fn apply_pending_tag_text<R: Runtime>(
    app: &AppHandle<R>,
    catalog: &std::sync::Arc<raybend::store::db::CatalogDb>,
) {
    let floor = match catalog.read(organization::last_applied_tag_text) {
        Ok(value) => value,
        Err(error) => {
            log::warn!("[tags] 读取改名重放位点失败：{error}");
            return;
        }
    };
    let rows = match app.state::<DbState>().with(app, |db: &AppDb| {
        db.read(|conn| tags::pending_text_migrations(conn, floor))
            .map_err(|e| e.to_string())
    }) {
        Ok(rows) => rows,
        Err(error) => {
            log::warn!("[tags] 读取改名日志失败：{error}");
            return;
        }
    };
    let now = raybend::store::time::now_millis();
    for (migration_id, migration) in rows {
        let task = migration.clone();
        if let Err(error) = catalog.write(move |conn| {
            organization::apply_tag_text_marked(conn, &task, migration_id, now)
        }) {
            // 顺序有意义（后来的改名可能以前一次的结果为源键），失败就停在这里。
            log::warn!(
                "[tags] 重放改名 {} → {} 失败：{error}",
                migration.from_key, migration.to_key
            );
            return;
        }
    }
}

/// 把词典投影进这个库的 `tag_terms` —— **词典没变就整趟跳过**。
///
/// 投影是纯的（重跑一遍结果相同），但它按词典全量跑（每词两条语句 + 一条 `INSERT…SELECT`），
/// 而以前**每次标记后的 sidecar 同步、每次打开标签弹窗、每次切标签面板、每次导出准备**
/// 都会跑一遍。位点（`app.db` 的 `tag_dictionary_epoch` + catalog 的 `tag_sync_state`）
/// 让它只在词典真的变了（增 / 改名 / 删）时跑。
///
/// 返回「这次真的跑了没有」。**所有** `sync_legacy_terms` 调用点都走这里（`AGENTS.md` §2.12）。
pub(crate) fn sync_legacy_terms_if_stale<R: Runtime>(
    app: &AppHandle<R>,
    catalog: &raybend::store::db::CatalogDb,
) -> Result<bool, String> {
    let epoch = app
        .state::<DbState>()
        .with(app, |db: &AppDb| db.read(tags::dictionary_epoch).map_err(|e| e.to_string()))?;
    let synced = catalog
        .read(organization::synced_dictionary_epoch)
        .map_err(|e| e.to_string())?;
    if synced == Some(epoch) {
        return Ok(false);
    }
    let dictionary = app
        .state::<DbState>()
        .with(app, |db: &AppDb| db.read(tags::list_all).map_err(|e| e.to_string()))?;
    catalog
        .write(move |conn| {
            organization::sync_legacy_terms(conn, &dictionary)?;
            organization::mark_dictionary_synced(conn, epoch)
        })
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// 库打开时的**词典对齐**：本库用到、但 `app.db` 里查不到的 tag id 按占位名补登记。
///
/// 没有这一步的话，那些照片的 `effective_names` 会一直停在「未对齐」，导出与 sidecar
/// 写出只能跳过；补登记之后 `sync_legacy_terms` 就能建 `tag_terms` 映射。
///
/// 补不上的（占位名撞名 / 词典满额）**不抛异常** —— 库打开不能因为词典缺一个名字就失败；
/// 数量由 [`tag_unloaded`] 报给界面。
pub(crate) fn align_dictionary<R: Runtime>(
    app: &AppHandle<R>,
    catalog: &std::sync::Arc<raybend::store::db::CatalogDb>,
) {
    // 不只在「补登记了新 id」时投影：库里可能全是**词典已知**的旧数字关联，
    // 但这个 catalog 还没有 tag_terms（例如库从另一台机器搬来）。这种情形也必须
    // 在打开库时对齐；位点没变时下面这趟只是两次轻量读取，不会全量重写。
    let sync_projection = || {
        if let Err(error) = sync_legacy_terms_if_stale(app, catalog.as_ref()) {
            log::warn!("[tags] 词典投影失败：{error}");
        }
    };
    let used = match catalog.read(tags::distinct_tag_ids) {
        Ok(value) => value,
        Err(error) => {
            log::warn!("[tags] 读取本库用到的 tag id 失败：{error}");
            return;
        }
    };
    if used.is_empty() {
        sync_projection();
        return;
    }
    let known: std::collections::BTreeSet<i64> = match app
        .state::<DbState>()
        .with(app, |db: &AppDb| db.read(tags::list_all).map_err(|e| e.to_string()))
    {
        Ok(list) => list.into_iter().map(|tag| tag.id).collect(),
        Err(error) => {
            log::warn!("[tags] 读取词典失败：{error}");
            return;
        }
    };
    let missing: Vec<i64> = used.into_iter().filter(|id| !known.contains(id)).collect();
    if missing.is_empty() {
        sync_projection();
        return;
    }
    let now = raybend::store::time::now_millis();
    let outcome = app.state::<DbState>().with(app, |db: &AppDb| {
        db.write(move |conn| {
            let mut registered = 0usize;
            let mut refused = 0usize;
            for id in &missing {
                match tags::register_unnamed_tag(conn, *id, now)? {
                    tags::UnnamedRegistration::Registered => registered += 1,
                    tags::UnnamedRegistration::AlreadyThere => {}
                    tags::UnnamedRegistration::NameTaken | tags::UnnamedRegistration::AtLimit => {
                        refused += 1
                    }
                }
            }
            Ok((registered, refused))
        })
        .map_err(|e| e.to_string())
    });
    match outcome {
        Ok((0, 0)) => {}
        Ok((registered, refused)) => {
            log::warn!(
                "[tags] 词典对齐：补登记 {registered} 个未命名标签，{refused} 个补不上（撞名或已满额）"
            );
        }
        Err(error) => log::warn!("[tags] 词典对齐失败：{error}"),
    }
    sync_projection();
}

/// 一批同类样本（计数 + 前几个样例）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnloadedSample<T> {
    pub count: usize,
    pub samples: Vec<T>,
}

impl<T> UnloadedSample<T> {
    fn of(mut all: Vec<T>) -> Self {
        let count = all.len();
        all.truncate(UNLOADED_SAMPLE_LIMIT);
        Self { count, samples: all }
    }
}

/// 样例只给前几个：提示里要的是「有多少、叫什么」，不是整张清单。
const UNLOADED_SAMPLE_LIMIT: usize = 20;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryUnloaded {
    pub repository_id: String,
    pub name: String,
    /// 照片上**有效**、但词典里没有的文字（AI / sidecar / 满额时的手动标签会落在这里）。
    pub unloaded_terms: UnloadedSample<String>,
    /// 有数字关联、`tag_terms` 没映射的 tag id（补登记被拒时剩下）。
    pub unnamed_tag_ids: UnloadedSample<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagUnloaded {
    pub at_limit: bool,
    pub total: i64,
    pub limit: i64,
    pub repositories: Vec<RepositoryUnloaded>,
}

/// 「部分标签未载入」的只读快照。覆盖**已挂载（online，且未被主动卸载）的库**：
/// 逐个经过 `with_catalog`（必要时会开一次会话，与自动桶补扫同一路径，
/// 并触发该库的词典对齐）；离线库 / 已卸载库开不起来就跳过，不报错。
///
/// 不能用 `CatalogSessions::with_current` 只查已打开的会话 —— 启动时库可能
/// 还没打开，探测会整批落空，用户看不到提示。
#[tauri::command]
pub async fn tag_unloaded<R: Runtime>(
    app: AppHandle<R>,
    repository_ids: Vec<String>,
) -> Result<TagUnloaded, String> {
    let handle = app.clone();
    blocking(move || {
        let (total, limit, dictionary) = handle.state::<DbState>().with(&handle, |db: &AppDb| {
            db.read(|conn| {
                Ok((
                    tags::count_tags(conn)?,
                    tags::MAX_TAGS,
                    tags::list_all(conn)?.into_iter().map(|tag| tag.name_folded).collect::<BTreeSet<_>>(),
                ))
            })
            .map_err(|e| e.to_string())
        })?;
        let state = handle.state::<BrowseState>();
        let names: std::collections::BTreeMap<String, String> = handle
            .state::<DbState>()
            .with(&handle, |db: &AppDb| db.read(repository::list_repositories).map_err(|e| e.to_string()))?
            .into_iter()
            .map(|row| (row.id, row.name))
            .collect();
        let mut repositories = Vec::new();
        for id in repository_ids {
            let found = state.with_catalog(&handle, &id, |db| {
                db.read(|conn| Ok((tags::effective_tag_keys(conn)?, tags::unnamed_tag_ids(conn)?)))
                    .map_err(|e| e.to_string())
            });
            let Ok((terms, unnamed)) = found else { continue };
            let unloaded: Vec<String> = terms.into_iter().filter(|key| !dictionary.contains(key)).collect();
            if unloaded.is_empty() && unnamed.is_empty() {
                continue;
            }
            let name = names.get(&id).cloned().unwrap_or_else(|| id.clone());
            repositories.push(RepositoryUnloaded {
                repository_id: id,
                name,
                unloaded_terms: UnloadedSample::of(unloaded),
                unnamed_tag_ids: UnloadedSample::of(unnamed),
            });
        }
        Ok(TagUnloaded {
            at_limit: total >= limit,
            total,
            limit,
            repositories,
        })
    })
    .await
}

/// 建标签（已有同名就返回已有的那条 —— 幂等）。
///
/// 名字的规范化与校验在 `store::tags::clean_name` 里（去首尾空白、空名与超长报错），
/// 去重用**折叠名**（NFC + 小写）。
#[tauri::command]
pub async fn tag_ensure<R: Runtime>(app: AppHandle<R>, name: String) -> Result<TagDto, String> {
    let handle = app.clone();
    blocking(move || {
        let state = handle.state::<DbState>();
        state.with(&handle, |db: &AppDb| {
            // 先校验（空名/超长在这里就挡掉，不必进写事务）
            let clean = tags::clean_name(&name).map_err(|e| e.to_string())?;
            db.write(move |conn| {
                let id = tags::ensure_tag(conn, &clean, raybend::store::time::now_millis())?;
                // 建完立刻回读：返回给前端的必须是**库里那条**（名字可能被去重命中）
                tags::tag_by_id(conn, id)?
                    .ok_or_else(|| raybend::Error::Unsupported("标签刚建好却查不到".into()))
            })
            .map(TagDto::from)
            .map_err(|e| e.to_string())
        })
    })
    .await
}
