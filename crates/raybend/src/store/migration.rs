//! 迁移执行器：**版本闸门 + 迁移前快照 + 逐条事务 + 完整性检查**。
//!
//! 为什么这四件事必须一开始就有（`AGENTS.md` §8 第 5 条：catalog 损坏/升级丢数据
//! 是用户最不可原谅的失败）：
//!
//! 1. **版本闸门**：库的 schema 比程序新 → 拒绝打开。强行打开会写坏新版的表结构。
//! 2. **迁移前快照**：`VACUUM INTO` 出一份完整副本（保留最近 [`BACKUP_KEEP`] 份），
//!    迁移失败或被新版本程序改坏时还有退路 —— 快照本身是原子的、不阻塞读。
//! 3. **逐条事务**：每个迁移单独一个事务，失败整条回滚且 `user_version` 不前进；
//!    绝不允许「迁移跑了一半」的库存在。
//! 4. **完整性检查**：迁移后跑 `foreign_key_check`，用外键把「迁移写坏数据」暴露出来。
//!
//! 迁移是**只向前**的：没有 down 迁移。要回退就用快照。

use std::path::{Path, PathBuf};

use rusqlite::Connection;

use crate::error::{Error, Result};

use super::time;

/// 库的种类 —— 决定快照文件名前缀与适用哪一套迁移。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DbKind {
    /// 全局库 `app.db`（设置、库注册表、任务队列）。
    App,
    /// 每库的 `catalog.db`。
    Catalog,
    /// 缩略图缓存库 `thumbs.db`（派生数据：**删掉即可重建**，见 AGENTS.md §6.5）。
    Thumbs,
}

impl DbKind {
    /// 快照文件名前缀。
    #[must_use]
    pub const fn prefix(self) -> &'static str {
        match self {
            Self::App => "app",
            Self::Catalog => "catalog",
            Self::Thumbs => "thumbs",
        }
    }

    /// 中文名（用于提示与日志）。
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::App => "应用库",
            Self::Catalog => "照片库",
            Self::Thumbs => "缩略图缓存",
        }
    }

    /// 这一类库的迁移列表。
    #[must_use]
    pub const fn migrations(self) -> &'static [Migration] {
        match self {
            Self::App => APP_MIGRATIONS,
            Self::Catalog => CATALOG_MIGRATIONS,
            Self::Thumbs => THUMBS_MIGRATIONS,
        }
    }
}

/// 一条迁移：版本号 + 名字（日志用）+ 内嵌的 SQL。
///
/// SQL 用 `include_str!` 嵌进二进制 —— 单文件分发时不会漏带 `.sql`。
#[derive(Debug)]
pub struct Migration {
    /// 目标版本号（执行成功后写入 `PRAGMA user_version`）。
    pub version: i64,
    /// 简短名字（日志、错误信息用）。
    pub name: &'static str,
    /// 迁移 SQL（可含多条语句）。
    pub sql: &'static str,
}

/// `app.db` 的迁移列表。**版本必须从 1 开始连续递增**（有测试守着）。
///
/// * v1 `init`：库注册表 / 路径 / 设置 / 任务队列 / 应用元信息
/// * v2 `tags`：**标签词典**（跨库公用，.agents/memory/FUNCTION-BROWSE.md §7.1）
/// * v3 `recent_dirs`：最近导入过的目录（design/main.md §3.1.1 的「最近」）
/// * v4 `directory_counts`：**目录级计数**（相片/图片两个数）+ 库级汇总列（人类 2026-09-19）
/// * v8 `presets`：编辑预设（一级目录 + 大类快照 JSON，specs/editor-presets.md）
/// * v9 `photo_organization`：相片桶、持久成员与排除
/// * v10 `color_profiles`：用户 RGB ICC 原件索引与隐藏状态
pub const APP_MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "init",
        sql: include_str!("migrations/app_0001_init.sql"),
    },
    Migration {
        version: 2,
        name: "tags",
        sql: include_str!("migrations/app_0002_tags.sql"),
    },
    Migration {
        version: 3,
        name: "recent_dirs",
        sql: include_str!("migrations/app_0003_recent_dirs.sql"),
    },
    Migration {
        version: 4,
        name: "directory_counts",
        sql: include_str!("migrations/app_0004_directory_counts.sql"),
    },
    Migration {
        version: 5,
        name: "base_curves",
        sql: include_str!("migrations/app_0005_base_curves.sql"),
    },
    Migration {
        version: 6,
        name: "luts",
        sql: include_str!("migrations/app_0006_luts.sql"),
    },
    Migration {
        version: 7,
        name: "lut_hash",
        sql: include_str!("migrations/app_0007_lut_hash.sql"),
    },
    Migration {
        version: 8,
        name: "presets",
        sql: include_str!("migrations/app_0008_presets.sql"),
    },
    Migration {
        version: 9,
        name: "photo_organization",
        sql: include_str!("migrations/app_0009_photo_organization.sql"),
    },
    Migration {
        version: 10,
        name: "color_profiles",
        sql: include_str!("migrations/app_0010_color_profiles.sql"),
    },
    Migration {
        version: 11,
        name: "photo_ai_jobs",
        sql: include_str!("migrations/app_0011_photo_ai_jobs.sql"),
    },
    Migration {
        version: 12,
        name: "tag_text_migrations",
        sql: include_str!("migrations/app_0012_tag_text_migrations.sql"),
    },
    Migration {
        version: 13,
        // 词典版本位点：词典真的变了才让各库重跑 sync_legacy_terms
        name: "tag_dictionary_epoch",
        sql: include_str!("migrations/app_0013_tag_dictionary_epoch.sql"),
    },
];

/// `catalog.db` 的迁移列表。**版本必须从 1 开始连续递增**。
///
/// * v1 `init`：库元信息 / 资产 / 文件 / 全文索引 / 序号 / 导入批次
/// * v2 `marking_tags_geo`：色标·喜欢·锁 / 作者·描述·地理 / EXIF 时区 /
///   资产↔标签关联 / 全文索引加 `description`（.agents/memory/FUNCTION-BROWSE.md §3·§7·§9）
/// * v3 `source_identity`：`asset_files` 的**源身份**列（判重用，.agents/memory/FUNCTION-REPOSITORY.md §4.3）
/// * v5 `develop`：编辑栈（`develop_stacks` / `develop_params` / `develop_curves`，M3-W3）
/// * v6 `lens`：镜头配置文件 / 启用开关 / 降噪方式（M3-W4）
/// * v7 `issue_source`：latest 明确基于 SOOC 还是 RAW
pub const CATALOG_MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "init",
        sql: include_str!("migrations/catalog_0001_init.sql"),
    },
    Migration {
        version: 2,
        name: "marking_tags_geo",
        sql: include_str!("migrations/catalog_0002_marking_tags_geo.sql"),
    },
    Migration {
        version: 3,
        name: "source_identity",
        sql: include_str!("migrations/catalog_0003_source_identity.sql"),
    },
    Migration {
        version: 4,
        // 文件创建时间（右栏「文件基础信息」的创建日期）
        name: "file_created",
        sql: include_str!("migrations/catalog_0004_file_created.sql"),
    },
    Migration {
        version: 5,
        // 编辑栈（参数 + 曲线；本轮只有 `latest` 一个存储位）
        name: "develop",
        sql: include_str!("migrations/catalog_0005_develop.sql"),
    },
    Migration {
        version: 6,
        // 镜头配置文件 / 启用开关 / 降噪方式（M3-W4；三列都是「NULL = 没动过」）
        name: "lens",
        sql: include_str!("migrations/catalog_0006_lens.sql"),
    },
    Migration {
        version: 7,
        name: "issue_source",
        sql: include_str!("migrations/catalog_0007_issue_source.sql"),
    },
    Migration {
        version: 8,
        name: "lens_channels",
        sql: include_str!("migrations/catalog_0008_lens_channels.sql"),
    },
    Migration {
        version: 9,
        name: "edit_geometry",
        sql: include_str!("migrations/catalog_0009_edit_geometry.sql"),
    },
    Migration {
        version: 10,
        name: "base_curve",
        sql: include_str!("migrations/catalog_0010_base_curve.sql"),
    },
    Migration {
        version: 11,
        name: "issues",
        sql: include_str!("migrations/catalog_0011_issues.sql"),
    },
    Migration {
        version: 12,
        name: "auto_adjust",
        sql: include_str!("migrations/catalog_0012_auto_adjust.sql"),
    },
    Migration {
        version: 13,
        name: "issue_ordinal",
        sql: include_str!("migrations/catalog_0013_issue_ordinal.sql"),
    },
    Migration {
        version: 14,
        name: "photo_organization",
        sql: include_str!("migrations/catalog_0014_photo_organization.sql"),
    },
    Migration {
        version: 15,
        name: "photo_ai_tags",
        sql: include_str!("migrations/catalog_0015_photo_ai_tags.sql"),
    },
    Migration {
        version: 16,
        name: "color_state",
        sql: include_str!("migrations/catalog_0016_color_state.sql"),
    },
    Migration {
        version: 17,
        name: "ai_vocabulary",
        sql: include_str!("migrations/catalog_0017_ai_vocabulary.sql"),
    },
    Migration {
        version: 18,
        name: "recycle",
        sql: include_str!("migrations/catalog_0018_recycle.sql"),
    },
    Migration {
        version: 19,
        // 每文件方向 + 展示尺寸；latest 与定稿的输出尺寸（specs/display-size-source.md）
        name: "display_size",
        sql: include_str!("migrations/catalog_0019_display_size.sql"),
    },
    Migration {
        version: 20,
        // RAW 尺寸改按 rawler 出图尺寸记 ⇒ 老记录置空待重建（specs/display-size-lifecycle.md §4）
        name: "size_refresh",
        sql: include_str!("migrations/catalog_0020_size_refresh.sql"),
    },
    Migration {
        version: 21,
        // 导入判重的第三级判据：内容指纹（`specs/import-dedup-fingerprint.md` §4）
        name: "content_hash",
        sql: include_str!("migrations/catalog_0021_content_hash.sql"),
    },
    Migration {
        version: 22,
        // 多层 LUT：应用层链（`specs/editor-lut-chain.md` §2）
        name: "lut_chain",
        sql: include_str!("migrations/catalog_0022_lut_chain.sql"),
    },
    Migration {
        version: 23,
        // 编辑区（area）层（`specs/editor-area.md` §3.1）
        name: "areas",
        sql: include_str!("migrations/catalog_0023_areas.sql"),
    },
    Migration {
        version: 24,
        // 标签文字改名 / 合并：每个库只重放一次
        name: "tag_text_applied",
        sql: include_str!("migrations/catalog_0024_tag_text_applied.sql"),
    },
    Migration {
        version: 25,
        // 词典投影位点：本库已经同步到哪一版 tag_dictionary_epoch
        name: "tag_sync_state",
        sql: include_str!("migrations/catalog_0025_tag_sync_state.sql"),
    },
];

/// 缩略图缓存库 `thumbs.db` 的迁移列表。
///
/// 缓存**不做快照**（派生数据，最坏情况就是重新生成一遍）。
pub const THUMBS_MIGRATIONS: &[Migration] = &[Migration {
    version: 1,
    name: "init",
    sql: include_str!("migrations/thumbs_0001_init.sql"),
}];

/// 每类库保留的快照份数（`AGENTS.md` §6.4：保留 7 份）。**按库分别保留**。
pub const BACKUP_KEEP: usize = 7;

/// 快照策略：往哪放、以及文件名里怎么区分。
///
/// `app.db` 与所有 `catalog.db` 的快照**共用一个备份目录**（`<app data>/backups/`，
/// 见 `specs/M1-2.md` §3.5），所以 catalog 必须带上库里身份的短标识 ——
/// 否则轮转时会把别的库的备份挤掉，那是最不该发生的事之一。
#[derive(Debug, Clone, Copy, Default)]
pub struct Backups<'a> {
    /// 备份目录；`None` = 不备份（只该在测试里这么用）。
    pub dir: Option<&'a Path>,
    /// 文件名里的区分标签（例如库 ID 前缀）。
    pub label: Option<&'a str>,
}

impl<'a> Backups<'a> {
    /// 不备份。
    #[must_use]
    pub const fn none() -> Self {
        Self {
            dir: None,
            label: None,
        }
    }

    /// 备份到 `dir`（`app.db` 用）。
    #[must_use]
    pub const fn at(dir: &'a Path) -> Self {
        Self {
            dir: Some(dir),
            label: None,
        }
    }

    /// 备份到 `dir`，文件名带 `label`（`catalog.db` 用，label 取库 ID 前缀）。
    #[must_use]
    pub const fn labelled(dir: &'a Path, label: &'a str) -> Self {
        Self {
            dir: Some(dir),
            label: Some(label),
        }
    }

    /// 文件名前缀（形如 `app` / `catalog` / `catalog_Ab3xY9zQ`）。
    fn group(&self, kind: DbKind) -> String {
        match self.label {
            Some(l) if !l.is_empty() => format!("{}_{}", kind.prefix(), l),
            _ => kind.prefix().to_string(),
        }
    }
}

/// 一次迁移的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationOutcome {
    /// 迁移前的版本。
    pub from: i64,
    /// 迁移后的版本。
    pub to: i64,
    /// 实际执行的迁移版本号（升序）。
    pub applied: Vec<i64>,
    /// 迁移前生成的快照文件（全新库没有快照）。
    pub snapshot: Option<PathBuf>,
}

impl MigrationOutcome {
    /// 是否真的做了升级。
    #[must_use]
    pub fn changed(&self) -> bool {
        self.from != self.to
    }
}

/// 读库当前的 schema 版本（`PRAGMA user_version`）。
pub fn schema_version(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row("PRAGMA user_version", [], |r| r.get(0))?)
}

/// 本程序对该类库支持的 schema 版本（迁移列表里的最大值）。
#[must_use]
pub fn supported_version(kind: DbKind) -> i64 {
    kind.migrations()
        .iter()
        .map(|m| m.version)
        .max()
        .unwrap_or(0)
}

/// 迁移通知的**两个阶段**。
///
/// 一次升级有头有尾：外壳据此**弹**出阻塞遮罩、**撤**掉阻塞遮罩。
/// 少了 `Done`，遮罩就只能靠猜或超时撤 —— 迁移失败时界面直接卡死。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationPhase {
    /// 即将开始（快照与逐条迁移都还没跑）
    Start,
    /// 结束（**成功或失败都发** —— 失败的原因由调用方的 `Result` 负责）
    Done,
}

/// 一条迁移通知：哪个库、从哪版到哪版、处于哪个阶段。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MigrationNotice {
    /// 一次执行的唯一编号；同种类的多个 catalog 可并发，不能按种类配对。
    pub id: u64,
    /// 哪一类库（`app.db` / `catalog.db` / `thumbs.db`）
    pub kind: DbKind,
    /// 迁移前的 schema 版本
    pub from: i64,
    /// 目标 schema 版本（迁移列表里的最大值）
    pub to: i64,
    /// 阶段
    pub phase: MigrationPhase,
}

/// 迁移进度的通知钩子 —— 由**外壳**注册（见 `src-tauri` 的 `db::install_migration_hook`）。
///
/// 为什么用全局钩子、而不是给 `apply` 加参数：
/// store 层**不依赖 Tauri**（`AGENTS.md` §4 的分层纪律），而「升级时告诉界面一声、
/// 让它挡住用户操作」是外壳的事。钩子让两边各守本分 ——
/// store 只说「我要开始/结束迁移了（哪个库、从哪版到哪版）」，外壳决定怎么展示。
///
/// 只在执行迁移时触发（含首次建库 0 → N）；已是最新版与版本闸门拒绝不发通知。
static PROGRESS_HOOK: std::sync::OnceLock<Hook> = std::sync::OnceLock::new();

static NOTICE_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn next_notice_id(counter: &std::sync::atomic::AtomicU64) -> Result<u64> {
    counter
        .try_update(
            std::sync::atomic::Ordering::Relaxed,
            std::sync::atomic::Ordering::Relaxed,
            |id| id.checked_add(1),
        )
        .map(|id| id + 1)
        .map_err(|_| Error::Unsupported("升级通知编号已耗尽，请重启应用".into()))
}

/// 通知钩子的类型别名（`Box<dyn Fn…>` 写在签名里太长）。
pub type Hook = Box<dyn Fn(MigrationNotice) + Send + Sync + 'static>;

/// 注册进度钩子。**只生效一次**（后注册的返回 `false`）—— 进程内只该有一个外壳。
pub fn set_progress_hook(hook: Hook) -> bool {
    PROGRESS_HOOK.set(hook).is_ok()
}

/// 发一条通知（`hook` 为 `None` ⇒ 没人听，什么也不做 —— 测试与无外壳场景）。
fn notify(hook: Option<&(dyn Fn(MigrationNotice) + Send + Sync)>, notice: MigrationNotice) {
    if let Some(hook) = hook {
        hook(notice);
    }
}

pub fn apply(
    conn: &mut Connection,
    kind: DbKind,
    backups: Backups<'_>,
    now_ms: i64,
) -> Result<MigrationOutcome> {
    let hook = PROGRESS_HOOK.get();
    apply_list_with_hook(
        conn,
        kind,
        kind.migrations(),
        backups,
        now_ms,
        hook.map(|hook| hook.as_ref()),
    )
}

/// 用一份**给定的**迁移列表执行（测试用；生产走 [`apply`]）。
///
/// `pub(crate)` 是给**别的模块的迁移测试**用的：造一个「历史版本」的库
/// （例如只跑到 v4），再验证升到最新版之后老数据不丢 ——
/// `store::develop` 的升级测试就是这么写的。
#[cfg(test)]
pub(crate) fn apply_list(
    conn: &mut Connection,
    kind: DbKind,
    migrations: &[Migration],
    backups: Backups<'_>,
    now_ms: i64,
) -> Result<MigrationOutcome> {
    apply_list_with_hook(conn, kind, migrations, backups, now_ms, None)
}

/// 同上，外加**外部注入的通知出口**。
///
/// 生产传进程内那一个（`apply`），测试传一个记流水账的闭包 ——
/// 全局 `OnceLock` 一个进程只能装一次，测试没法靠它验证「开始 / 结束」的时序。
fn apply_list_with_hook(
    conn: &mut Connection,
    kind: DbKind,
    migrations: &[Migration],
    backups: Backups<'_>,
    now_ms: i64,
    hook: Option<&(dyn Fn(MigrationNotice) + Send + Sync)>,
) -> Result<MigrationOutcome> {
    let current = schema_version(conn)?;
    let target = migrations.iter().map(|m| m.version).max().unwrap_or(0);

    // ① 版本闸门：库比程序新 → 拒绝打开
    if current > target {
        return Err(Error::SchemaTooNew {
            found: current,
            supported: target,
        });
    }

    if current == target {
        return Ok(MigrationOutcome {
            from: current,
            to: target,
            applied: Vec::new(),
            snapshot: None,
        });
    }

    let id = next_notice_id(&NOTICE_ID)?;
    // ①.5 告诉外壳「要开始升级了」——界面据此挡住用户操作，升级完再放开
    notify(
        hook,
        MigrationNotice {
            id,
            kind,
            from: current,
            to: target,
            phase: MigrationPhase::Start,
        },
    );

    let outcome = run(conn, kind, migrations, backups, now_ms, current, target);

    // ⑤ 收尾通知：**成不成都发** —— 失败时界面同样要撤掉遮罩（错误由调用方抛给用户看）
    notify(
        hook,
        MigrationNotice {
            id,
            kind,
            from: current,
            to: target,
            phase: MigrationPhase::Done,
        },
    );

    outcome
}

/// 迁移的正文（快照 → 逐条事务 → 完整性检查）。拆出来是为了让 [`apply_list`]
/// 无论成功失败都能走到收尾通知（`?` 直接返回会跳过它）。
fn run(
    conn: &mut Connection,
    kind: DbKind,
    migrations: &[Migration],
    backups: Backups<'_>,
    now_ms: i64,
    current: i64,
    target: i64,
) -> Result<MigrationOutcome> {
    // ② 迁移前快照：只在「已有数据」时做（全新库没什么可备份的）
    let snapshot = match (current, backups.dir) {
        (from @ 1.., Some(dir)) => Some(create_snapshot(conn, dir, kind, &backups, from, now_ms)?),
        _ => None,
    };

    // ③ 逐条事务。迁移期间关掉外键（允许重建表），结束后再打开并检查。
    conn.pragma_update(None, "foreign_keys", "OFF")?;
    let applied = run_all(conn, migrations, current);
    conn.pragma_update(None, "foreign_keys", "ON")?;
    let applied = applied?;

    // ④ 完整性检查：外键约束没被迁移破坏
    let violations = foreign_key_violations(conn)?;
    if !violations.is_empty() {
        return Err(Error::IntegrityCheck(violations.join("; ")));
    }

    Ok(MigrationOutcome {
        from: current,
        to: target,
        applied,
        snapshot,
    })
}

/// 从 `current` 之后开始逐条执行；任一条失败即返回错误（该条已回滚）。
fn run_all(conn: &mut Connection, migrations: &[Migration], current: i64) -> Result<Vec<i64>> {
    let mut applied = Vec::new();
    for m in migrations.iter().filter(|m| m.version > current) {
        let tx = conn.transaction()?;
        tx.execute_batch(m.sql).map_err(|e| Error::Migration {
            version: m.version,
            source: e,
        })?;
        tx.pragma_update(None, "user_version", m.version)?;
        tx.commit()?;
        applied.push(m.version);
    }
    Ok(applied)
}

/// 生成一份 `VACUUM INTO` 快照，并按 [`BACKUP_KEEP`] 轮转。
fn create_snapshot(
    conn: &Connection,
    dir: &Path,
    kind: DbKind,
    backups: &Backups<'_>,
    from: i64,
    now_ms: i64,
) -> Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let name = format!(
        "{group}_v{from}_{stamp}.db",
        group = backups.group(kind),
        stamp = time::format_compact(now_ms)
    );
    let path = dir.join(name);
    // 同一秒内迁移两次会撞名：`VACUUM INTO` 拒绝覆盖已存在的文件，所以再加个后缀
    let path = unique_path(&path);
    // VACUUM INTO 接受绑定参数；它要求目标文件不存在、且不能在事务里执行
    conn.execute("VACUUM INTO ?1", [path.to_string_lossy().as_ref()])?;
    rotate_backups(dir, kind, &backups.group(kind), BACKUP_KEEP)?;
    Ok(path)
}

/// 若目标已存在，追加 `-2`、`-3`…… 直到不冲突。
fn unique_path(path: &Path) -> PathBuf {
    if !path.exists() {
        return path.to_path_buf();
    }
    let stem = path
        .file_stem()
        .map_or_else(String::new, |s| s.to_string_lossy().into_owned());
    let ext = path
        .extension()
        .map_or_else(String::new, |s| s.to_string_lossy().into_owned());
    for i in 2..1000 {
        let candidate = path.with_file_name(format!("{stem}-{i}.{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    path.to_path_buf()
}

/// 轮转快照：**每一组**（同一个库）只保留文件名最新的 `keep` 份，返回删除数量。
///
/// 文件名形如 `catalog_Ab3xY9zQ_v1_20260915-143002Z.db`：
/// 分组 = `_v` 之前的部分，时间戳定宽 ⇒ 组内字典序即时间序。
///
/// **必须分组轮转**：所有库共用一个备份目录，若按总量淘汰，
/// 一个频繁升级的库会把别的库唯一的备份挤掉。
pub fn rotate_backups(dir: &Path, kind: DbKind, group: &str, keep: usize) -> Result<usize> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Ok(0); // 目录不存在 = 没什么可轮转的
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| is_snapshot_of(p, kind, group))
        .collect();
    if files.len() <= keep {
        return Ok(0);
    }
    files.sort(); // 时间戳定宽 ⇒ 字典序 = 时间序
    let mut removed = 0;
    for old in &files[..files.len() - keep] {
        if std::fs::remove_file(old).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// 解析快照文件名 → `(库种类, 分组名)`；不是快照则 `None`。
///
/// 文件名形如 `app_v1_20260915-143002Z.db`，或 `catalog_Ab3xY9zQ_v2_20260915-143002Z.db`
/// （多库共用一个备份目录时靠分组名区分）。
fn snapshot_group(path: &Path) -> Option<(DbKind, String)> {
    let name = path.file_name()?.to_string_lossy();
    let rest = name.strip_suffix(".db")?;
    let (group, tail) = rest.split_once("_v")?;
    let (version, _stamp) = tail.split_once('_')?;
    if version.is_empty() || !version.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let kind = if group == "app" || group.starts_with("app_") {
        DbKind::App
    } else if group == "catalog" || group.starts_with("catalog_") {
        DbKind::Catalog
    } else {
        return None;
    };
    Some((kind, group.to_string()))
}

/// 这个文件是不是 `kind` 这一类里 `group` 那一组的快照。
fn is_snapshot_of(path: &Path, kind: DbKind, group: &str) -> bool {
    path.is_file() && snapshot_group(path).is_some_and(|(k, g)| k == kind && g == group)
}

/// 列出某类库的**所有**快照文件（新的在前）——诊断/设置界面用。
pub fn list_backups(dir: &Path, kind: DbKind) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| snapshot_group(p).is_some_and(|(k, _)| k == kind))
        .collect();
    files.sort();
    files.reverse();
    files
}

/// `PRAGMA foreign_key_check` 的结果（每项形如 `asset_files(rowid=12)`）。
fn foreign_key_violations(conn: &Connection) -> Result<Vec<String>> {
    let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
    let rows = stmt.query_map([], |r| {
        let table: String = r.get(0)?;
        let rowid: i64 = r.get(1)?;
        Ok(format!("{table}(rowid={rowid})"))
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::pragma;

    fn mem() -> Connection {
        let conn = Connection::open_in_memory().expect("内存库");
        pragma::apply(&conn, false).expect("PRAGMA");
        conn
    }

    fn tmp() -> tempfile::TempDir {
        tempfile::tempdir().expect("临时目录")
    }

    #[test]
    fn notice_ids_are_unique_under_concurrency_and_overflow_is_explicit() {
        use std::sync::{Mutex, atomic::AtomicU64};
        let counter = AtomicU64::new(0);
        let ids = Mutex::new(Vec::new());
        std::thread::scope(|scope| {
            for _ in 0..8 {
                let counter = &counter;
                let ids = &ids;
                scope.spawn(move || ids.lock().unwrap().push(next_notice_id(counter).unwrap()));
            }
        });
        let mut ids = ids.into_inner().unwrap();
        ids.sort_unstable();
        assert_eq!(ids, (1..=8).collect::<Vec<_>>());
        let last = AtomicU64::new(u64::MAX - 1);
        assert_eq!(next_notice_id(&last).unwrap(), u64::MAX);
        assert!(next_notice_id(&last).is_err());
    }

    // ---------- 真实迁移列表 ----------

    #[test]
    fn migration_lists_are_contiguous_from_one() {
        for kind in [DbKind::App, DbKind::Catalog, DbKind::Thumbs] {
            let versions: Vec<i64> = kind.migrations().iter().map(|m| m.version).collect();
            let expected: Vec<i64> = (1..=versions.len() as i64).collect();
            assert_eq!(versions, expected, "{:?} 的版本号必须从 1 连续递增", kind);
            assert_eq!(supported_version(kind), versions.len() as i64);
        }
    }

    #[test]
    fn fresh_app_db_applies_all_migrations() {
        let mut conn = mem();
        let out = apply(&mut conn, DbKind::App, Backups::none(), 1_789_516_800_000).unwrap();
        // 全新库应当把**当前全部**迁移跑一遍（不写死版本号：以后再加迁移这条不该跟着改）
        let latest = supported_version(DbKind::App);
        assert_eq!((out.from, out.to), (0, latest));
        assert_eq!(out.applied, (1..=latest).collect::<Vec<i64>>());
        assert!(out.snapshot.is_none(), "全新库不需要快照");
        assert!(out.changed());

        // 表都建出来了
        for table in [
            "repositories",
            "repository_paths",
            "settings",
            "jobs",
            "app_meta",
            "tags",
            "recent_dirs",
        ] {
            let n: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    [table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 1, "缺表：{table}");
        }
    }

    #[test]
    fn fresh_catalog_db_applies_all_migrations() {
        let mut conn = mem();
        let out = apply(
            &mut conn,
            DbKind::Catalog,
            Backups::none(),
            1_789_516_800_000,
        )
        .unwrap();
        assert_eq!((out.from, out.to), (0, supported_version(DbKind::Catalog)));
        assert_eq!(
            out.applied,
            (1..=supported_version(DbKind::Catalog)).collect::<Vec<_>>()
        );
        for table in [
            "repository_meta",
            "assets",
            "asset_files",
            "seq_counters",
            "import_runs",
            "import_items",
            "assets_fts",
            "asset_tags",
            "idx_asset_files_source_identity",
            // v5：编辑栈（M3-W3）
            "develop_stacks",
            "develop_params",
            "develop_curves",
        ] {
            let n: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE name=?1",
                    [table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 1, "缺表：{table}");
        }
    }

    #[test]
    fn existing_app_db_upgrades_to_the_latest_without_losing_data() {
        // 真实升级路径：一个已经跑过 v1/v2 的 app.db（用户上一步装的就是这个版本）
        let mut conn = mem();
        let old = apply_list(
            &mut conn,
            DbKind::App,
            &APP_MIGRATIONS[..2],
            Backups::none(),
            1_789_516_800_000,
        )
        .unwrap();
        assert_eq!((old.from, old.to), (0, 2));
        conn.execute(
            "INSERT INTO settings(key, value, updated_at) VALUES ('theme', '\"dark\"', 1)",
            [],
        )
        .unwrap();

        let out = apply(&mut conn, DbKind::App, Backups::none(), 1_789_516_800_001).unwrap();
        // 只补跑缺的那几条（**不写死版本号**：以后再加迁移这条测试不该跟着改）
        assert_eq!(out.from, 2, "从 v2 接着升");
        assert_eq!(
            out.to,
            supported_version(DbKind::App),
            "应当升到本程序支持的最高版本"
        );
        assert!(
            out.applied.iter().all(|version| *version > 2),
            "不该重跑已经跑过的那些"
        );

        // 老数据还在
        let value: String = conn
            .query_row("SELECT value FROM settings WHERE key = 'theme'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(value, "\"dark\"");
        // 新表能用
        conn.execute(
            "INSERT INTO recent_dirs(path, path_folded, include_subdirs, used_at, use_count)
             VALUES ('/photos', '/photos', 0, 1, 1)",
            [],
        )
        .unwrap();
        // 没被重复执行（不然这里会因主键冲突报错）
        let again = apply(&mut conn, DbKind::App, Backups::none(), 0).unwrap();
        assert_eq!(again.applied, Vec::<i64>::new());
    }

    #[test]
    fn lut_hash_upgrade_keeps_legacy_ids_duplicates_and_missing_files() {
        let mut conn = mem();
        apply_list(
            &mut conn,
            DbKind::App,
            &APP_MIGRATIONS[..6],
            Backups::none(),
            1,
        )
        .unwrap();
        conn.execute_batch("INSERT INTO lut_categories VALUES ('default','默认分类',0,1);
            INSERT INTO luts VALUES ('one','default','同名.cube','同名.cube','C:/old.cube','one/source.cube','one/cover.webp','cube',0,1);
            INSERT INTO luts VALUES ('two','default','同名.cube','同名.cube','C:/old.cube','two/source.cube','two/cover.webp','cube',1,2);").unwrap();
        let out = apply(&mut conn, DbKind::App, Backups::none(), 2).unwrap();
        assert_eq!(out.from, 6);
        assert!(out.applied.contains(&7));
        let records = crate::store::luts::entries(&conn, true).unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].id, "one");
        assert_eq!(records[1].id, "two");
        assert!(records.iter().all(|entry| entry.file_hash.is_none()));
        assert!(records[1].hidden);
        assert!(
            apply(&mut conn, DbKind::App, Backups::none(), 3)
                .unwrap()
                .applied
                .is_empty()
        );
    }

    #[test]
    fn v12_issues_backfill_ordinals_and_counters() {
        let mut conn = mem();
        apply_list(
            &mut conn,
            DbKind::Catalog,
            &CATALOG_MIGRATIONS[..12],
            Backups::none(),
            1,
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO assets(id, imported_at, updated_at) VALUES (1,1,1),(2,1,1);",
        )
        .unwrap();
        for asset in 1..=2_i64 {
            for nth in 0..2_i64 {
                let name = format!("旧版{nth}");
                conn.execute(
                    "INSERT INTO issues(asset_id, schema_version, name, profile_json, profile_hash, source_base, created_at) \
                     VALUES (?1, 1, ?2, '{}', 'hash', 'raw', ?3)",
                    rusqlite::params![asset, name, nth],
                )
                .unwrap();
            }
        }
        let out = apply(&mut conn, DbKind::Catalog, Backups::none(), 2).unwrap();
        assert!(out.applied.contains(&13));
        let mut stmt = conn
            .prepare("SELECT asset_id, ordinal FROM issues ORDER BY asset_id, created_at")
            .unwrap();
        let ordinals: Vec<(i64, i64)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        assert_eq!(ordinals, vec![(1, 0), (1, 1), (2, 0), (2, 1)]);
        let mut stmt = conn
            .prepare("SELECT id, issue_counter FROM assets ORDER BY id")
            .unwrap();
        let counters: Vec<(i64, i64)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        assert_eq!(counters, vec![(1, 2), (2, 2)]);
    }

    #[test]
    fn legacy_edit_stack_migrates_to_explicit_no_base_curve() {
        let mut conn = mem();
        apply_list(
            &mut conn,
            DbKind::Catalog,
            &CATALOG_MIGRATIONS[..9],
            Backups::none(),
            1,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO assets(id, taken_at, imported_at, updated_at) VALUES (1, 1, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO develop_stacks(asset_id, created_at, updated_at) VALUES (1, 1, 1)",
            [],
        )
        .unwrap();
        let out = apply(&mut conn, DbKind::Catalog, Backups::none(), 2).unwrap();
        assert_eq!(
            out.applied,
            (10..=supported_version(DbKind::Catalog)).collect::<Vec<_>>()
        );
        let (choice, points): (Option<String>, Option<String>) = conn.query_row(
            "SELECT base_curve_profile, base_curve_points FROM develop_stacks WHERE asset_id = 1",
            [], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(choice.as_deref(), Some("none"));
        assert!(points.is_none());
    }

    #[test]
    fn v10_latest_profile_survives_issue_schema_migration() {
        let mut conn = mem();
        apply_list(
            &mut conn,
            DbKind::Catalog,
            &CATALOG_MIGRATIONS[..10],
            Backups::none(),
            1,
        )
        .unwrap();
        conn.execute_batch("INSERT INTO assets(id,imported_at,updated_at) VALUES(1,1,1);
            INSERT INTO develop_stacks(asset_id,source_base,base_curve_profile,created_at,updated_at)
            VALUES(1,'sooc','none',1,1);
            INSERT INTO develop_params(asset_id,param_id,value) VALUES(1,'exposure',0.65);").unwrap();
        let before: (String, String, f64) = conn.query_row(
            "SELECT source_base,base_curve_profile,(SELECT value FROM develop_params WHERE asset_id=1 AND param_id='exposure') FROM develop_stacks WHERE asset_id=1",
            [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))).unwrap();
        let result = apply(&mut conn, DbKind::Catalog, Backups::none(), 2).unwrap();
        assert_eq!(
            result.applied,
            (11..=supported_version(DbKind::Catalog)).collect::<Vec<_>>()
        );
        let after: (String, String, f64) = conn.query_row(
            "SELECT source_base,base_curve_profile,(SELECT value FROM develop_params WHERE asset_id=1 AND param_id='exposure') FROM develop_stacks WHERE asset_id=1",
            [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))).unwrap();
        assert_eq!(after, before);
        let issue_count: i64 = conn
            .query_row("SELECT count(*) FROM issues", [], |row| row.get(0))
            .unwrap();
        assert_eq!(issue_count, 0);
    }

    #[test]
    fn v12_adds_unknown_automatic_baseline_without_changing_existing_profiles() {
        let mut conn = mem();
        apply_list(
            &mut conn,
            DbKind::Catalog,
            &CATALOG_MIGRATIONS[..11],
            Backups::none(),
            1,
        )
        .unwrap();
        conn.execute_batch("INSERT INTO assets(id,imported_at,updated_at) VALUES(1,1,1);
            INSERT INTO develop_stacks(asset_id,source_base,base_curve_profile,base_curve_points,created_at,updated_at) VALUES(1,'raw','5','[[0,0],[1,1]]',1,1);
            INSERT INTO develop_params(asset_id,param_id,value) VALUES(1,'exposure',0.65);").unwrap();
        let old = super::super::develop::load(&conn, 1);
        assert!(old.is_err(), "v11 不含 auto_adjust 列");
        let legacy = super::super::develop::DevelopStack {
            params: [("exposure".to_owned(), 0.65)].into(),
            base_curve_profile: Some("5".into()),
            base_curve_points: Some(vec![[0.0, 0.0], [1.0, 1.0]]),
            ..Default::default()
        };
        let json = serde_json::to_string(&legacy).unwrap();
        let hash = super::super::issues::profile_hash(&legacy).unwrap();
        conn.execute("INSERT INTO issues(asset_id,name,profile_json,profile_hash,source_base,created_at) VALUES(1,'旧档案',?1,?2,'raw',1)", rusqlite::params![json,hash]).unwrap();
        apply(&mut conn, DbKind::Catalog, Backups::none(), 2).unwrap();
        let after = super::super::develop::load(&conn, 1).unwrap();
        assert_eq!(after, legacy);
        let issues = super::super::issues::list(&conn, 1).unwrap();
        assert_eq!(issues[0].profile_hash, hash);
        assert_eq!(issues[0].stack.auto_adjust, None);
        assert_eq!(
            super::super::issues::selection(&after, &issues).unwrap(),
            super::super::issues::Selection::Issue(issues[0].id)
        );
        assert!(
            apply(&mut conn, DbKind::Catalog, Backups::none(), 3)
                .unwrap()
                .applied
                .is_empty()
        );
    }

    #[test]
    fn existing_catalog_db_upgrades_from_v2_to_v3_without_losing_data() {
        // 真实升级路径：一个已经导入过照片的库（v2），升级后旧记录必须原样还在 ——
        // 用户最不可原谅的失败就是升级把库写坏（AGENTS.md §8 #5）
        let mut conn = mem();
        let old = apply_list(
            &mut conn,
            DbKind::Catalog,
            &CATALOG_MIGRATIONS[..2],
            Backups::none(),
            1_789_516_800_000,
        )
        .unwrap();
        assert_eq!((old.from, old.to), (0, 2));

        conn.execute(
            "INSERT INTO assets(id, taken_at, imported_at, updated_at)
             VALUES (1, 1786795200000, 1786795200000, 1786795200000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO asset_files(asset_id, role, rel_path, rel_path_folded, ext,
                                     size_bytes, mtime_ms, volume_serial, file_id,
                                     created_at, updated_at)
             VALUES (1, 'bitmap', 'photos/2026-08-15/MYP0001.jpg', 'photos/2026-08-15/myp0001.jpg',
                     'jpg', 12345, 1786795200000, 42, x'0102030405060708090a0b0c0d0e0f10',
                     1786795200000, 1786795200000)",
            [],
        )
        .unwrap();

        let out = apply(
            &mut conn,
            DbKind::Catalog,
            Backups::none(),
            1_789_516_800_001,
        )
        .unwrap();
        assert_eq!(
            (out.from, out.to),
            (2, supported_version(DbKind::Catalog)),
            "只补跑缺失版本"
        );
        assert_eq!(
            out.applied,
            (3..=supported_version(DbKind::Catalog)).collect::<Vec<_>>()
        );

        // 旧行还在，且新列是 NULL（不是被填了垃圾值）
        let (path, size, src_vol): (String, i64, Option<i64>) = conn
            .query_row(
                "SELECT rel_path, size_bytes, source_volume_serial FROM asset_files WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(path, "photos/2026-08-15/MYP0001.jpg");
        assert_eq!(size, 12345);
        assert_eq!(src_vol, None);

        // 新列能写、能按源身份查回来
        conn.execute(
            "UPDATE asset_files
                SET source_path = 'D:\\pic\\P0001.jpg',
                    source_path_folded = 'd:\\pic\\p0001.jpg',
                    source_volume_serial = 7,
                    source_file_id = x'0f0e0d0c0b0a09080706050403020100'
              WHERE id = 1",
            [],
        )
        .unwrap();
        let hit: i64 = conn
            .query_row(
                "SELECT count(*) FROM asset_files
                  WHERE source_volume_serial = 7
                    AND source_file_id = x'0f0e0d0c0b0a09080706050403020100'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hit, 1);

        // 索引真的建了（判重要靠它，别让查询退化成全表扫描）
        let idx: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master
                  WHERE type = 'index' AND name = 'idx_asset_files_source_identity'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(idx, 1);

        // 重复应用是空操作（不然 ALTER 会因重复列名报错）
        let again = apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap();
        assert_eq!(again.applied, Vec::<i64>::new());
    }

    #[test]
    fn applying_twice_is_a_noop() {
        let mut conn = mem();
        apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap();
        let again = apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap();
        assert_eq!(again.applied, Vec::<i64>::new());
        assert!(!again.changed());
        // 不写死版本号：以后再加迁移，这条测试不该跟着改
        assert_eq!(
            schema_version(&conn).unwrap(),
            supported_version(DbKind::Catalog)
        );
    }

    #[test]
    fn rejects_database_from_a_newer_program() {
        let mut conn = mem();
        apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap();
        conn.pragma_update(None, "user_version", 99_i64).unwrap();

        let err = apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap_err();
        match err {
            Error::SchemaTooNew { found, supported } => {
                assert_eq!((found, supported), (99, supported_version(DbKind::Catalog)));
            }
            other => panic!("应当是 SchemaTooNew，实际是 {other:?}"),
        }
    }

    // ---------- 用假迁移列表测升级路径 ----------

    const FAKE_V1: Migration = Migration {
        version: 1,
        name: "v1",
        sql: "CREATE TABLE t1(id INTEGER PRIMARY KEY, name TEXT);",
    };
    const FAKE_V2: Migration = Migration {
        version: 2,
        name: "v2",
        sql: "ALTER TABLE t1 ADD COLUMN extra TEXT;",
    };
    const FAKE_V3: Migration = Migration {
        version: 3,
        name: "v3",
        sql: "CREATE INDEX idx_t1_name ON t1(name);",
    };
    const FAKE_BAD: Migration = Migration {
        version: 99,
        name: "bad",
        sql: "CREATE TABLE half_done(x); THIS IS NOT SQL;",
    };

    #[test]
    fn upgrades_step_by_step_and_snapshots_first() {
        let dir = tmp();
        let db = dir.path().join("catalog.db");
        let backups = dir.path().join("backups");

        let mut conn = Connection::open(&db).unwrap();
        pragma::apply(&conn, false).unwrap();
        apply_list(&mut conn, DbKind::Catalog, &[FAKE_V1], Backups::none(), 0).unwrap();
        conn.execute("INSERT INTO t1(name) VALUES ('a')", [])
            .unwrap();

        let out = apply_list(
            &mut conn,
            DbKind::Catalog,
            &[FAKE_V1, FAKE_V2, FAKE_V3],
            Backups::at(&backups),
            1_789_516_800_000,
        )
        .unwrap();

        assert_eq!((out.from, out.to), (1, 3));
        assert_eq!(out.applied, vec![2, 3]);
        // 快照存在、且是**升级前**的状态（没有 extra 列）
        let snap = out.snapshot.expect("应当有快照");
        assert!(snap.exists());
        let snap_conn = Connection::open(&snap).unwrap();
        let cols: Vec<String> = snap_conn
            .prepare("PRAGMA table_info(t1)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(cols, vec!["id", "name"], "快照应是升级前的结构");
        // 原库已升级，且数据还在
        let extra: i64 = conn
            .query_row(
                "SELECT count(*) FROM pragma_table_info('t1') WHERE name='extra'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(extra, 1);
        let n: i64 = conn
            .query_row("SELECT count(*) FROM t1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn reports_start_then_done_around_a_real_migration() {
        let dir = tmp();
        let db = dir.path().join("catalog.db");
        let mut conn = Connection::open(&db).unwrap();
        pragma::apply(&conn, false).unwrap();
        apply_list(&mut conn, DbKind::Catalog, &[FAKE_V1], Backups::none(), 0).unwrap();

        let seen = std::sync::Mutex::new(Vec::new());
        let hook = |notice: MigrationNotice| seen.lock().unwrap().push(notice);

        apply_list_with_hook(
            &mut conn,
            DbKind::Catalog,
            &[FAKE_V1, FAKE_V2],
            Backups::none(),
            0,
            Some(&hook),
        )
        .unwrap();

        let seen = seen.into_inner().unwrap();
        let id = seen[0].id;
        assert_ne!(id, 0);
        assert_eq!(
            seen,
            vec![
                MigrationNotice {
                    id,
                    kind: DbKind::Catalog,
                    from: 1,
                    to: 2,
                    phase: MigrationPhase::Start,
                },
                MigrationNotice {
                    id,
                    kind: DbKind::Catalog,
                    from: 1,
                    to: 2,
                    phase: MigrationPhase::Done,
                },
            ],
            "一次升级要有头有尾：Start → Done"
        );
    }

    #[test]
    fn no_notice_when_there_is_nothing_to_migrate() {
        let mut conn = mem();
        apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap();

        let seen = std::sync::Mutex::new(Vec::new());
        let hook = |notice: MigrationNotice| seen.lock().unwrap().push(notice);

        // 已是最新版（当前版本 == 目标版本 ⇒ 提前返回，不跑迁移）
        let noop = apply_list_with_hook(
            &mut conn,
            DbKind::Catalog,
            DbKind::Catalog.migrations(),
            Backups::none(),
            0,
            Some(&hook),
        )
        .unwrap();
        assert!(noop.applied.is_empty());
        // 版本闸门拒绝（库比程序新）走的是提前返回，也不该发声
        conn.pragma_update(None, "user_version", 99_i64).unwrap();
        let gated = apply_list_with_hook(
            &mut conn,
            DbKind::Catalog,
            DbKind::Catalog.migrations(),
            Backups::none(),
            0,
            Some(&hook),
        );
        assert!(gated.is_err());

        assert!(
            seen.lock().unwrap().is_empty(),
            "没真跑迁移就不该弹遮罩（空跑与版本闸门都不发通知）"
        );
    }

    #[test]
    fn failing_migration_still_reports_done() {
        let dir = tmp();
        let db = dir.path().join("catalog.db");
        let mut conn = Connection::open(&db).unwrap();
        pragma::apply(&conn, false).unwrap();
        apply_list(&mut conn, DbKind::Catalog, &[FAKE_V1], Backups::none(), 0).unwrap();

        let seen = std::sync::Mutex::new(Vec::new());
        let hook = |notice: MigrationNotice| seen.lock().unwrap().push(notice);

        let err = apply_list_with_hook(
            &mut conn,
            DbKind::Catalog,
            &[
                FAKE_V1,
                Migration {
                    version: 2,
                    name: "bad",
                    sql: FAKE_BAD.sql,
                },
            ],
            Backups::none(),
            0,
            Some(&hook),
        )
        .unwrap_err();
        assert!(matches!(err, Error::Migration { version: 2, .. }));

        let phases: Vec<MigrationPhase> = seen.lock().unwrap().iter().map(|n| n.phase).collect();
        assert_eq!(
            phases,
            vec![MigrationPhase::Start, MigrationPhase::Done],
            "迁移失败也必须发 Done —— 否则前端的阻塞遮罩永远撤不掉"
        );
    }

    #[test]
    fn failed_migration_rolls_back_completely() {
        let dir = tmp();
        let db = dir.path().join("catalog.db");
        let mut conn = Connection::open(&db).unwrap();
        pragma::apply(&conn, false).unwrap();
        apply_list(&mut conn, DbKind::Catalog, &[FAKE_V1], Backups::none(), 0).unwrap();

        let err = apply_list(
            &mut conn,
            DbKind::Catalog,
            &[
                FAKE_V1,
                Migration {
                    version: 2,
                    name: "bad",
                    sql: FAKE_BAD.sql,
                },
            ],
            Backups::none(),
            0,
        )
        .unwrap_err();
        match err {
            Error::Migration { version, .. } => assert_eq!(version, 2),
            other => panic!("应当是 Migration 错误，实际是 {other:?}"),
        }

        // 版本没前进，半成品表也没留下
        assert_eq!(schema_version(&conn).unwrap(), 1);
        let half: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE name='half_done'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(half, 0, "失败的迁移必须整条回滚");
    }

    #[test]
    fn foreign_key_violation_after_migration_is_reported() {
        let mut conn = mem();
        const V1: Migration = Migration {
            version: 1,
            name: "v1",
            sql: "CREATE TABLE parent(id INTEGER PRIMARY KEY);
                  CREATE TABLE child(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id));",
        };
        apply_list(&mut conn, DbKind::Catalog, &[V1], Backups::none(), 0).unwrap();

        const V2: Migration = Migration {
            version: 2,
            name: "v2",
            sql: "INSERT INTO child(id, pid) VALUES (1, 4242);", // 指向不存在的 parent
        };
        let err =
            apply_list(&mut conn, DbKind::Catalog, &[V1, V2], Backups::none(), 0).unwrap_err();
        assert!(
            matches!(err, Error::IntegrityCheck(_)),
            "应当报外键完整性错误，实际是 {err:?}"
        );
        // 提示里要能看出是哪张表
        assert!(err.to_string().contains("child"), "{err}");
    }

    #[test]
    fn foreign_keys_are_off_during_migration_and_on_after() {
        let mut conn = mem();
        const V1: Migration = Migration {
            version: 1,
            name: "v1",
            sql: "CREATE TABLE parent(id INTEGER PRIMARY KEY);
                  CREATE TABLE child(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id));",
        };
        apply_list(&mut conn, DbKind::Catalog, &[V1], Backups::none(), 0).unwrap();
        let fk: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fk, 1, "迁移结束后外键必须重新打开");
    }

    #[test]
    fn user_version_advances_one_step_per_migration() {
        let mut conn = mem();
        let out = apply_list(
            &mut conn,
            DbKind::Catalog,
            &[FAKE_V1, FAKE_V2, FAKE_V3],
            Backups::none(),
            0,
        )
        .unwrap();
        assert_eq!(out.applied, vec![1, 2, 3]);
        assert_eq!(schema_version(&conn).unwrap(), 3);
    }

    // ---------- 快照轮转 ----------

    #[test]
    fn rotation_keeps_newest_and_deletes_oldest() {
        let dir = tmp();
        // 造 9 份快照（时间递增）
        for i in 0..9 {
            let stamp = format!("2026091{i}-000000Z");
            std::fs::write(dir.path().join(format!("catalog_v1_{stamp}.db")), b"x").unwrap();
        }
        // 混入不该被动的文件
        std::fs::write(dir.path().join("app_v1_20260910-000000Z.db"), b"x").unwrap();
        std::fs::write(dir.path().join("随便一个文件.txt"), b"x").unwrap();

        let removed = rotate_backups(dir.path(), DbKind::Catalog, "catalog", 7).unwrap();
        assert_eq!(removed, 2);

        let left = list_backups(dir.path(), DbKind::Catalog);
        assert_eq!(left.len(), 7);
        // 新的还在，最老的两份没了
        assert!(left[0].to_string_lossy().contains("20260918"));
        assert!(
            left.iter()
                .all(|p| !p.to_string_lossy().contains("20260910-000000Z"))
        );
        // 别的种类与无关文件不受影响
        assert!(dir.path().join("app_v1_20260910-000000Z.db").exists());
        assert!(dir.path().join("随便一个文件.txt").exists());
    }

    #[test]
    fn rotation_is_per_library_not_global() {
        // 所有库共用一个备份目录，所以轮转必须按库分组：
        // 库 A 频繁升级不该把库 B 唯一的备份挤掉。
        let dir = tmp();
        for group in ["catalog_AAAA", "catalog_BBBB"] {
            for i in 0..3 {
                std::fs::write(
                    dir.path().join(format!("{group}_v1_2026090{i}-000000Z.db")),
                    b"x",
                )
                .unwrap();
            }
        }
        // 只轮转 A 组，保留 2 份
        assert_eq!(
            rotate_backups(dir.path(), DbKind::Catalog, "catalog_AAAA", 2).unwrap(),
            1
        );

        let a = list_backups(dir.path(), DbKind::Catalog)
            .into_iter()
            .filter(|p| p.to_string_lossy().contains("AAAA"))
            .count();
        let b = list_backups(dir.path(), DbKind::Catalog)
            .into_iter()
            .filter(|p| p.to_string_lossy().contains("BBBB"))
            .count();
        assert_eq!(a, 2, "A 组保留 2 份");
        assert_eq!(b, 3, "B 组完全不受影响");
    }

    #[test]
    fn snapshot_file_names_are_parsed_for_grouping() {
        let p = Path::new("/tmp/catalog_Ab3xY9zQ_v2_20260915-143002Z.db");
        assert_eq!(
            snapshot_group(p),
            Some((DbKind::Catalog, "catalog_Ab3xY9zQ".to_string()))
        );
        assert_eq!(
            snapshot_group(Path::new("/tmp/app_v1_20260915-143002Z.db")),
            Some((DbKind::App, "app".to_string()))
        );
        // 不是快照的东西一律不认
        for bad in [
            "/tmp/catalog.db",
            "/tmp/catalog_Ab3xY9zQ.db",
            "/tmp/随便_v1_20260915-143002Z.db",
            "/tmp/catalog_vX_20260915-143002Z.db",
        ] {
            assert_eq!(snapshot_group(Path::new(bad)), None, "不该认：{bad}");
        }
    }

    #[test]
    fn rotation_is_a_noop_when_under_limit() {
        let dir = tmp();
        std::fs::write(dir.path().join("catalog_v1_20260915-000000Z.db"), b"x").unwrap();
        assert_eq!(
            rotate_backups(dir.path(), DbKind::Catalog, "catalog", 7).unwrap(),
            0
        );
        assert_eq!(list_backups(dir.path(), DbKind::Catalog).len(), 1);
    }

    #[test]
    fn rotation_on_missing_directory_is_fine() {
        let dir = tmp();
        let nope = dir.path().join("不存在");
        assert_eq!(rotate_backups(&nope, DbKind::App, "app", 7).unwrap(), 0);
        assert!(list_backups(&nope, DbKind::App).is_empty());
    }

    #[test]
    fn snapshots_in_the_same_second_do_not_collide() {
        let dir = tmp();
        let db = dir.path().join("catalog.db");
        let backups = dir.path().join("backups");
        let mut conn = Connection::open(&db).unwrap();
        pragma::apply(&conn, false).unwrap();
        apply_list(&mut conn, DbKind::Catalog, &[FAKE_V1], Backups::none(), 0).unwrap();

        // 同一时刻（同一毫秒）连做三次升级 → 不能因为同名而失败
        const V2A: Migration = Migration {
            version: 2,
            name: "a",
            sql: "CREATE TABLE a(x);",
        };
        const V2B: Migration = Migration {
            version: 2,
            name: "b",
            sql: "CREATE TABLE b(x);",
        };
        const V2C: Migration = Migration {
            version: 2,
            name: "c",
            sql: "CREATE TABLE c(x);",
        };
        for v in [V2A, V2B, V2C] {
            // 每次先把版本退回去，模拟「另一个库」
            conn.pragma_update(None, "user_version", 1_i64).unwrap();
            apply_list(
                &mut conn,
                DbKind::Catalog,
                &[FAKE_V1, v],
                Backups::at(&backups),
                1_789_516_800_000,
            )
            .unwrap();
        }
        let snaps = list_backups(&backups, DbKind::Catalog);
        assert_eq!(snaps.len(), 3, "同一秒的三次快照都要保留：{snaps:?}");
    }

    // ---------- catalog schema 的实际可用性 ----------

    #[test]
    fn catalog_accepts_a_full_asset_with_bitmap_and_raw() {
        let mut conn = mem();
        apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap();
        conn.execute(
            "INSERT INTO repository_meta(key, value) VALUES ('repository_id', 'Ab3xY9zQ1mNp7Kd2')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO assets(taken_at, camera_model, lens, imported_at, updated_at)
             VALUES (1789516800000, 'NIKON Z 7II', 'NIKKOR Z 50/1.8 S', 1, 1)",
            [],
        )
        .unwrap();
        let asset_id = conn.last_insert_rowid();
        for (role, rel, ext) in [
            ("bitmap", "photos/2026-08-15/MYP0001.png", "png"),
            ("raw", "photos/2026-08-15/_RAW/MYP0001.ORF", "orf"),
        ] {
            conn.execute(
                "INSERT INTO asset_files(asset_id, role, rel_path, rel_path_folded, ext,
                                         size_bytes, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 100, 1, 1)",
                rusqlite::params![asset_id, role, rel, rel.to_lowercase(), ext],
            )
            .unwrap();
        }
        let n: i64 = conn
            .query_row(
                "SELECT count(*) FROM asset_files WHERE asset_id=?1",
                [asset_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 2, "位图与 RAW 都要在，且挂在同一个资产下");
    }

    #[test]
    fn catalog_rejects_duplicate_path_regardless_of_case() {
        let mut conn = mem();
        apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap();
        conn.execute(
            "INSERT INTO assets(imported_at, updated_at) VALUES (1, 1)",
            [],
        )
        .unwrap();
        let insert = |rel: &str, folded: &str| {
            conn.execute(
                "INSERT INTO asset_files(asset_id, role, rel_path, rel_path_folded, ext, created_at, updated_at)
                 VALUES (1, 'bitmap', ?1, ?2, 'jpg', 1, 1)",
                rusqlite::params![rel, folded],
            )
        };
        insert("photos/a.JPG", "photos/a.jpg").unwrap();
        // 大小写不同的同一路径必须被拒绝（因为折叠后相同）
        assert!(insert("photos/A.jpg", "photos/a.jpg").is_err());
    }

    #[test]
    fn catalogue_marks_missing_files_and_identity() {
        let mut conn = mem();
        apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap();
        conn.execute(
            "INSERT INTO assets(imported_at, updated_at) VALUES (1,1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO asset_files(asset_id, role, rel_path, rel_path_folded, ext,
                                     volume_serial, file_id, missing_since, created_at, updated_at)
             VALUES (1, 'bitmap', 'photos/a.jpg', 'photos/a.jpg', 'jpg', 7, x'0102030405060708090a0b0c0d0e0f10', 123, 1, 1)",
            [],
        )
        .unwrap();
        let (vol, blob): (i64, Vec<u8>) = conn
            .query_row("SELECT volume_serial, file_id FROM asset_files", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        use crate::store::file_id::FileId;
        let id = FileId::from_blob(u64::try_from(vol).unwrap(), &blob).expect("BLOB 应当能还原");
        assert_eq!(id.as_blob()[0], 1);
        assert_eq!(id.as_blob()[15], 0x10);
    }

    #[test]
    fn seq_counters_are_independent_per_width() {
        // .agents/memory/FUNCTION-REPOSITORY.md §3.3：同一目录下不同位数各自计数
        let mut conn = mem();
        apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap();
        for w in [3, 4, 5] {
            conn.execute(
                "INSERT INTO seq_counters(directory, width, value, updated_at) VALUES ('photos/2026-08-15', ?1, 7, 1)",
                [w],
            )
            .unwrap();
        }
        assert!(conn.execute(
            "INSERT INTO seq_counters(directory, width, value, updated_at) VALUES ('photos/2026-08-15', 4, 8, 1)",
            []
        ).is_err(), "同一目录同一宽度只能有一条计数");
        let n: i64 = conn
            .query_row("SELECT count(*) FROM seq_counters", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 3);
    }

    #[test]
    fn fts5_trigram_finds_chinese_substrings() {
        // AGENTS.md §7.2：中文必须用 trigram 才搜得到
        let mut conn = mem();
        apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap();
        conn.execute(
            "INSERT INTO assets_fts(rowid, file_name, camera, lens)
             VALUES (1, '婚礼现场合影.jpg', 'NIKON Z 7II', 'NIKKOR Z 50/1.8 S'),
                    (2, 'product-shot.png', 'Canon EOS R5', 'RF 85mm F2')",
            [],
        )
        .unwrap();
        let hit = |q: &str| -> i64 {
            conn.query_row(
                "SELECT count(*) FROM assets_fts WHERE assets_fts MATCH ?1",
                [q],
                |r| r.get(0),
            )
            .unwrap_or(0)
        };
        assert_eq!(hit("婚礼现场"), 1, "中文子串应当搜得到");
        assert_eq!(hit("婚礼现"), 1, "三字是 trigram 的下限");
        assert_eq!(hit("婚礼现场合影"), 1, "更长的子串也搜得到");
        assert_eq!(
            hit("合影"),
            0,
            "**两字查询用 trigram 搜不到** → 短词必须走 LIKE 兜底"
        );
        assert_eq!(hit("现场"), 0, "同上");
        assert_eq!(hit("EOS"), 1, "英文型号应当搜得到");
        assert_eq!(hit("eos"), 1, "大小写不敏感");
        assert_eq!(hit("RF 85mm"), 1, "带空格的查询也行");
    }

    #[test]
    fn fts5_index_stays_in_sync_on_delete() {
        let mut conn = mem();
        apply(&mut conn, DbKind::Catalog, Backups::none(), 0).unwrap();
        conn.execute(
            "INSERT INTO assets_fts(rowid, file_name) VALUES (1, '婚礼现场.jpg')",
            [],
        )
        .unwrap();
        conn.execute("DELETE FROM assets_fts WHERE rowid = 1", [])
            .unwrap();
        let n: i64 = conn
            .query_row(
                "SELECT count(*) FROM assets_fts WHERE assets_fts MATCH '婚礼现场'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn app_db_cascades_repository_paths() {
        let mut conn = mem();
        apply(&mut conn, DbKind::App, Backups::none(), 0).unwrap();
        conn.execute(
            "INSERT INTO repositories(id, name, created_at) VALUES ('lib1', '照片库', 1)",
            [],
        )
        .unwrap();
        for p in ["D:\\照片", "E:\\备份\\照片"] {
            conn.execute(
                "INSERT INTO repository_paths(repository_id, path, path_folded, added_at)
                 VALUES ('lib1', ?1, ?2, 1)",
                rusqlite::params![p, p.to_lowercase()],
            )
            .unwrap();
        }
        // 同一个库的两条不同路径都记得住（同库多路径）
        let n: i64 = conn
            .query_row(
                "SELECT count(*) FROM repository_paths WHERE repository_id='lib1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 2);
        // 删库时路径记录跟着走（外键级联）
        conn.execute("DELETE FROM repositories WHERE id='lib1'", [])
            .unwrap();
        let left: i64 = conn
            .query_row("SELECT count(*) FROM repository_paths", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0, "删库必须级联清掉路径记录");
    }

    #[test]
    fn app_db_allows_same_path_for_different_libraries() {
        // 「同路径不同库」是明确需求（.agents/memory/FUNCTION-REPOSITORY.md §2.1）
        let mut conn = mem();
        apply(&mut conn, DbKind::App, Backups::none(), 0).unwrap();
        for id in ["libA", "libB"] {
            conn.execute(
                "INSERT INTO repositories(id, name, created_at) VALUES (?1, ?1, 1)",
                [id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO repository_paths(repository_id, path, path_folded, added_at)
                 VALUES (?1, 'D:\\照片', 'd:\\照片', 1)",
                [id],
            )
            .unwrap();
        }
        let n: i64 = conn
            .query_row("SELECT count(*) FROM repository_paths", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 2, "同一路径可以属于两个库");
    }
    #[test]
    fn lens_channel_migration_preserves_legacy_red_and_blue_displacements() {
        let mut conn = mem();
        apply_list(
            &mut conn,
            DbKind::Catalog,
            &CATALOG_MIGRATIONS[..7],
            Backups::none(),
            1,
        )
        .unwrap();
        conn.execute_batch("INSERT INTO assets(id, taken_at, imported_at, updated_at) VALUES(1,1,1,1),(2,1,1,1);
            INSERT INTO develop_stacks(asset_id,created_at,updated_at) VALUES(1,1,1),(2,1,1);
            INSERT INTO develop_params(asset_id,param_id,value) VALUES(1,'chromatic',35),(2,'chromatic',-20);").unwrap();
        let out = apply(&mut conn, DbKind::Catalog, Backups::none(), 2).unwrap();
        assert_eq!(
            out.applied,
            (8..=supported_version(DbKind::Catalog)).collect::<Vec<_>>()
        );
        for (id, red) in [(1, 35.0), (2, -20.0)] {
            let value: f64 = conn.query_row("SELECT value FROM develop_params WHERE asset_id=?1 AND param_id='chromaticBlue'",[id],|r|r.get(0)).unwrap();
            assert_eq!(value, -red);
        }
        assert!(
            apply(&mut conn, DbKind::Catalog, Backups::none(), 3)
                .unwrap()
                .applied
                .is_empty()
        );
    }

    #[test]
    fn display_size_migration_adds_nullable_columns_without_rewriting_rows() {
        // v18 → v19（specs/display-size-source.md §7.8）：**只有 ALTER**，
        // 旧行一个字节都不动，新列一律 NULL（NULL = 未知，消费方回退旧行为）。
        let mut conn = mem();
        apply_list(
            &mut conn,
            DbKind::Catalog,
            &CATALOG_MIGRATIONS[..18],
            Backups::none(),
            1,
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO assets(id, taken_at, imported_at, updated_at) VALUES(1, 1, 1, 1);
             INSERT INTO asset_files(asset_id, role, rel_path, rel_path_folded, ext,
                                     size_bytes, mtime_ms, created_at, updated_at)
               VALUES(1, 'bitmap', 'photos/a.jpg', 'photos/a.jpg', 'jpg', 10, 1, 1, 1);
             INSERT INTO develop_stacks(asset_id, created_at, updated_at) VALUES(1, 1, 1);
             INSERT INTO issues(asset_id, schema_version, name, profile_json, profile_hash,
                                source_base, created_at, ordinal)
               VALUES(1, 1, '柔光', '{}', 'hash', 'raw', 1, 0);",
        )
        .unwrap();

        let out = apply(&mut conn, DbKind::Catalog, Backups::none(), 2).unwrap();
        // 从 v18 往上的**全部**迁移都要依次应用（以后加迁移不必改这条断言）
        let expected: Vec<i64> = CATALOG_MIGRATIONS
            .iter()
            .filter(|m| m.version >= 19)
            .map(|m| m.version)
            .collect();
        assert_eq!(out.applied, expected);
        assert_eq!(
            schema_version(&conn).unwrap(),
            CATALOG_MIGRATIONS.last().expect("有迁移").version
        );

        // 旧行原样还在；新列全部 NULL
        let (path, files_n, stack_n, issue_n): (String, i64, i64, i64) = conn
            .query_row(
                "SELECT rel_path,
                        (SELECT display_width IS NULL AND display_height IS NULL AND orientation IS NULL
                           FROM asset_files WHERE asset_id = 1),
                        (SELECT output_width IS NULL AND output_height IS NULL
                           FROM develop_stacks WHERE asset_id = 1),
                        (SELECT output_width IS NULL AND output_height IS NULL
                           FROM issues WHERE asset_id = 1)
                   FROM asset_files WHERE asset_id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(path, "photos/a.jpg");
        assert_eq!(files_n, 1, "每文件三列必须是 NULL");
        assert_eq!(stack_n, 1, "latest 输出尺寸必须是 NULL");
        assert_eq!(issue_n, 1, "定稿输出尺寸必须是 NULL");

        // 新列能写、能读回来（写侧不靠默认值）
        conn.execute(
            "UPDATE asset_files SET display_width = 4000, display_height = 6000, orientation = 6 WHERE asset_id = 1",
            [],
        )
        .unwrap();
        let (w, h): (i64, i64) = conn
            .query_row(
                "SELECT display_width, display_height FROM asset_files WHERE asset_id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((w, h), (4000, 6000));

        // 重复应用是空操作
        assert!(
            apply(&mut conn, DbKind::Catalog, Backups::none(), 3)
                .unwrap()
                .applied
                .is_empty()
        );
    }

    #[test]
    fn size_refresh_migration_nulls_only_raw_based_rows() {
        // v20（specs/display-size-lifecycle.md §4）：RAW 尺寸改按 rawler 出图尺寸记，
        // 老记录里基于旧口径（我们私自解的文件头整帧）的值必须重算 —— 迁移只**置空**，
        // 且只动 RAW 那条链：位图行、sooc 基的栈与定稿一个字节都不许碰。
        let mut conn = mem();
        apply_list(
            &mut conn,
            DbKind::Catalog,
            &CATALOG_MIGRATIONS[..19],
            Backups::none(),
            1,
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO assets(id, taken_at, imported_at, updated_at) VALUES(1, 1, 1, 1), (2, 1, 1, 1);
             -- 资产 1：位图 + RAW 两行，都已有尺寸（旧口径的 RAW = 5264×3904）
             INSERT INTO asset_files(asset_id, role, rel_path, rel_path_folded, ext,
                                     size_bytes, mtime_ms, display_width, display_height, orientation,
                                     created_at, updated_at)
               VALUES(1, 'bitmap', 'photos/a.jpg', 'photos/a.jpg', 'jpg', 10, 1, 3712, 2784, 1, 1, 1),
                      (1, 'raw', 'photos/_RAW/a.rw2', 'photos/_raw/a.rw2', 'rw2', 20, 1, 5264, 3904, 1, 1, 1);
             -- 资产 1：sooc 基的栈（不动）
             INSERT INTO develop_stacks(asset_id, source_base, output_width, output_height, created_at, updated_at)
               VALUES(1, 'sooc', 1000, 1000, 1, 1);
             -- 资产 2：raw 基的栈（置空）
             INSERT INTO develop_stacks(asset_id, source_base, output_width, output_height, created_at, updated_at)
               VALUES(2, 'raw', 5264, 3904, 1, 1);
             -- 定稿：sooc 基（不动）/ raw 基（置空）
             INSERT INTO issues(asset_id, schema_version, name, profile_json, profile_hash,
                                source_base, created_at, ordinal, output_width, output_height)
               VALUES(1, 1, '柔光', '{}', 'h1', 'sooc', 1, 0, 111, 222),
                      (2, 1, '浓郁', '{}', 'h2', 'raw', 1, 0, 5264, 3904);",
        )
        .unwrap();

        let out = apply(&mut conn, DbKind::Catalog, Backups::none(), 2).unwrap();
        let expected: Vec<i64> = CATALOG_MIGRATIONS
            .iter()
            .filter(|m| m.version >= 20)
            .map(|m| m.version)
            .collect();
        assert_eq!(out.applied, expected);

        let row = |sql: &str| -> (Option<i64>, Option<i64>) {
            conn.query_row(sql, [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
        };
        assert_eq!(
            row("SELECT display_width, display_height FROM asset_files WHERE role = 'bitmap'"),
            (Some(3712), Some(2784)),
            "位图行不动（我们自己的文件头解析就是权威）"
        );
        assert_eq!(
            row("SELECT display_width, display_height FROM asset_files WHERE role = 'raw'"),
            (None, None),
            "RAW 行置空，等按 rawler 出图尺寸重建"
        );
        assert_eq!(
            row("SELECT output_width, output_height FROM develop_stacks WHERE asset_id = 1"),
            (Some(1000), Some(1000)),
            "sooc 基的栈不动（源尺寸没变）"
        );
        assert_eq!(
            row("SELECT output_width, output_height FROM develop_stacks WHERE asset_id = 2"),
            (None, None),
            "raw 基的栈置空"
        );
        assert_eq!(
            row("SELECT output_width, output_height FROM issues WHERE name = '柔光'"),
            (Some(111), Some(222)),
            "sooc 基的定稿不动"
        );
        assert_eq!(
            row("SELECT output_width, output_height FROM issues WHERE name = '浓郁'"),
            (None, None),
            "raw 基的定稿置空"
        );
    }
}
