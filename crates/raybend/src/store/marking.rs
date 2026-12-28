//! 标记写入与撤销：评分 / 色标 / 喜欢 / 锁 / 标签。
//!
//! 出处：`.agents/memory/FUNCTION-BROWSE.md` §3.2（标记系列）、§3.3（标签）、§3.4（锁）。
//!
//! # 三件容易做错的事，这里显式处理
//!
//! 1. **撤销要能精确还原**：所以每次改动都先读旧值，落成一组 [`Op`]
//!    （`before` / `after` 都在里面），撤销就是把这组操作**反过来**执行一遍。
//!    只记「改了哪些 id」是不够的 —— 批量打星时每张的旧值可能都不一样。
//! 2. **锁要真的挡住写**（`.agents/memory/FUNCTION-BROWSE.md` §3.4）：二级锁（不可编辑）挡住标记与标签；
//!    一级锁（不可删）只挡删除。**锁自己的修改不受锁限制** —— 否则锁上就解不开了。
//! 3. **批量里有一半被锁住时**不能整批失败：能改的改掉，被挡的如实报回来
//!    （返回值里有 `skipped_locked`，UI 才能提示「有 3 张被锁着没改」）。
//!
//! # 撤销栈为什么在 Rust 侧
//!
//! 它必须与「真的写进去了多少」一致：前端只发「标 3 星」，Rust 侧才知道哪几张因为
//! 锁被跳过了。栈放在 Rust 侧，UI 只调 `undo` / `redo` 两个命令，不需要自己维护补丁。
//! 栈是**内存态**（关软件即清）—— 与 `.agents/memory/FUNCTION-BROWSE.md` 对旗标的取舍一致。

use std::collections::{BTreeSet, HashMap};

use rusqlite::{Connection,OptionalExtension};

use crate::error::{Error, Result};
use crate::store::time::now_millis;

/// 一条 `IN (?,?,…)` 最多带多少个 id。
///
/// SQLite 的 `SQLITE_MAX_VARIABLE_NUMBER` 默认是 **32766**（3.32 起；更早是 999），
/// 一次塞进全部 id 会在大库里直接报 "too many SQL variables" —— 「全选 15 万张后读标记」
/// 就是这么炸的（2026-12-23 排摸发现）。500 远低于上限，又足够让单条语句的开销可忽略。
///
/// 凡是「把一批 asset id 拼进 `IN`」的地方都走这个常量，别各写各的。
pub const ID_CHUNK: usize = 500;

/// 一次批量标记（打星 / 标色 / 喜欢 / 锁 / 打标签）最多多少张。
///
/// 为什么需要它：`ID_CHUNK` 把「立刻报错」修掉之后，「全选 15 万张再打一个标签」
/// 会变成「占住 catalog 单写者十几秒、顺手把 WAL 撑大几百 MB」—— 那比报错更糟。
/// 5000 张约一万条语句、单事务一秒内；再高会明显占住写者，且随后的 sidecar 写出是串行的。
///
/// 到顶时 `browse_mark` **明确报错**（走统一消息通道的 Toast），不做部分写入。
/// 登记见 `.agents/memory/LIMITS.md`。
pub const MAX_MARK_BATCH: usize = 5_000;

/// 合法色标（与 `.agents/memory/DESIGN.md` §1.4 的六个色标令牌一一对应）。
///
/// 顺序**不重要**（校验只看集合）；界面的面板顺序由前端的 `lib/color-labels.ts` 决定，
/// 这里不重复一遍顺序，免得两处各自漂移。
pub const COLORS: [&str; 6] = ["red", "yellow", "green", "cyan", "blue", "purple"];
/// 合法的「喜欢」取值。
pub const LIKES: [&str; 2] = ["like", "dislike"];

/// 无锁。
pub const LOCK_NONE: u8 = 0;
/// 一级锁：**不能删**。
pub const LOCK_NO_DELETE: u8 = 1;
/// 二级锁：**不能编辑**（比一级更严，含标记与标签）。
pub const LOCK_NO_EDIT: u8 = 2;

/// 右栏里**可编辑的文字字段**（文件基础信息 / 地理信息那几项）。
///
/// 为什么要枚举而不是直接传列名：列名进 SQL 就是注入面，而且列名改了编译器不会报错。
/// **列名只在这里出现一次**（`column()`），外面只能传这个枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextField {
    /// 作者（EXIF Artist；将来支持「某库导入时自动填」）
    Author,
    Description,
    Country,
    ProvinceState,
    City,
    Sublocation,
}

impl TextField {
    /// 数据库列名（**唯一出现的地方**）。
    #[must_use]
    pub const fn column(self) -> &'static str {
        match self {
            Self::Author => "author",
            Self::Description => "description",
            Self::Country => "country",
            Self::ProvinceState => "province_state",
            Self::City => "city",
            Self::Sublocation => "sublocation",
        }
    }

    /// 中文名（撤销栈里显示「撤销：改作者」）。
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Author => "作者",
            Self::Description => "描述",
            Self::Country => "国家",
            Self::ProvinceState => "省/州",
            Self::City => "城市",
            Self::Sublocation => "具体地点",
        }
    }

    /// 从 IPC 传来的名字解析（只认这几个，其余一律拒绝）。
    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "author" => Some(Self::Author),
            "description" => Some(Self::Description),
            "country" => Some(Self::Country),
            "provinceState" | "province_state" => Some(Self::ProvinceState),
            "city" => Some(Self::City),
            "sublocation" => Some(Self::Sublocation),
            _ => None,
        }
    }

    /// 所有可选字段（界面按这个顺序渲染）。
    #[must_use]
    pub const fn all() -> [Self; 6] {
        [
            Self::Author,
            Self::Description,
            Self::Country,
            Self::ProvinceState,
            Self::City,
            Self::Sublocation,
        ]
    }
}

/// 文字字段的长度上限：够写一段描述，又不至于把界面/DB 撑爆。
pub const TEXT_FIELD_MAX_CHARS: usize = 2000;

/// 建议输入的候选条数上限（每个字段：最近输入 + 库内已有值都在这个额度里）。
///
/// 登记在 `.agents/memory/LIMITS.md`：这是**面板可读性**的闸门（下拉最多 8 行可见，
/// 再多就要翻很久才找得到想要的那个），不是性能限制。
/// 前端 `lib/text-history.ts::TEXT_SUGGEST_LIMIT` 必须与它同值。
pub const TEXT_SUGGEST_LIMIT: usize = 20;

/// 撤销栈的默认深度。100 步足够覆盖「刚发现打错了」这类场景，内存也几乎为零。
pub const DEFAULT_UNDO_DEPTH: usize = 100;

/// 一次改动里的**一步**。`before` / `after` 都在里面 —— 这是撤销能精确还原的前提。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Op {
    Rating {
        asset_id: i64,
        before: u8,
        after: u8,
    },
    Color {
        asset_id: i64,
        before: Option<String>,
        after: Option<String>,
    },
    Like {
        asset_id: i64,
        before: Option<String>,
        after: Option<String>,
    },
    Lock {
        asset_id: i64,
        before: u8,
        after: u8,
    },
    TagAttach {
        asset_id: i64,
        tag_id: i64,
    },
    TagDetach {
        asset_id: i64,
        tag_id: i64,
    },
    PhotoTag {
        asset_id:i64,
        name:String,
        before:super::photo_tags::ManualState,
        after:super::photo_tags::ManualState,
    },
    /// 改一个可编辑的文字字段（作者 / 描述 / 地理三项）。
    Text {
        asset_id: i64,
        field: TextField,
        before: Option<String>,
        after: Option<String>,
    },
    /// 改一个**显影参数**（编辑栈；M3-W3）。
    ///
    /// `before` / `after` 是 **f64 的位模式**（`Option<u64>`）：`Op` 要能 `Eq`
    /// （撤销栈与测试都靠它），而 f64 不是 `Eq`。位模式能**精确**还原原值 ——
    /// 连 `-0.0` 与 `0.0` 的区别都保得住（`==` 分不出来，位模式分得出来）。
    /// `None` = 这一项不在（回到基线）。
    ///
    /// `area_id`：`None` = **默认层**（旧历史全是 `None`，因此旧撤销栈照旧可解析）；
    /// `Some(id)` = 那个附加层（`specs/editor-area.md` §2）。
    DevelopParam {
        asset_id: i64,
        area_id: Option<u32>,
        param_id: String,
        before: Option<u64>,
        after: Option<u64>,
    },
    /// 改一条**曲线**（整条替换；`None` = 回到恒等）。
    ///
    /// 控制点存成 JSON 字符串：撤销要的是「原样还原」，字符串最不容易出错。
    /// `area_id` 同 [`Self::DevelopParam`]。
    DevelopCurve {
        asset_id: i64,
        area_id: Option<u32>,
        channel: String,
        before: Option<String>,
        after: Option<String>,
    },
    /// **新建一层**（`area` = 该层的 JSON；`index` = 插入的行号）。
    AreaAdd {
        asset_id: i64,
        index: u32,
        area: String,
    },
    /// **删除一层**（`index` = 它原来的行号，撤销时插回原位）。
    AreaRemove {
        asset_id: i64,
        index: u32,
        area: String,
    },
    /// **拖动排序**：把第 `from` 行移到第 `to` 行（行序含默认层）。
    AreaMove {
        asset_id: i64,
        from: u32,
        to: u32,
    },
    /// 改层名。
    AreaRename {
        asset_id: i64,
        id: u32,
        before: String,
        after: String,
    },
    /// 层启停。
    AreaToggle {
        asset_id: i64,
        id: u32,
        before: bool,
        after: bool,
    },
    /// 控制点的颜色槽位。
    AreaColor {
        asset_id: i64,
        id: u32,
        before: u8,
        after: u8,
    },
    /// 控制点的六个数 `[x, y, seed0, seed1, seed2, tolerance]`（**f32 位模式**，为了 `Eq`）。
    AreaPoint {
        asset_id: i64,
        id: u32,
        before: [u32; 7],
        after: [u32; 7],
    },
    /// 改一项**编辑栈设置**（镜头配置文件 / 启用开关 / 降噪方式；M3-W4）。
    ///
    /// 三项共用一个变体：它们都是「一个可空的值」，而 [`crate::store::develop::Setting`]
    /// 自带键名与校验 —— 与其加三个几乎一样的变体，不如把差异放进那个枚举。
    /// `before` / `after` 是**字符串形式**（`None` = 清掉这一项 = 回到默认）。
    DevelopSetting {
        asset_id: i64,
        key: String,
        before: Option<String>,
        after: Option<String>,
    },
}

impl Op {
    /// 这一步动的是哪张照片。
    #[must_use]
    pub const fn asset_id(&self) -> i64 {
        match self {
            Self::Rating { asset_id, .. }
            | Self::Color { asset_id, .. }
            | Self::Like { asset_id, .. }
            | Self::Lock { asset_id, .. }
            | Self::TagAttach { asset_id, .. }
            | Self::TagDetach { asset_id, .. }
            | Self::PhotoTag { asset_id, .. }
            | Self::Text { asset_id, .. }
            | Self::DevelopParam { asset_id, .. }
            | Self::DevelopCurve { asset_id, .. }
            | Self::DevelopSetting { asset_id, .. }
            | Self::AreaAdd { asset_id, .. }
            | Self::AreaRemove { asset_id, .. }
            | Self::AreaMove { asset_id, .. }
            | Self::AreaRename { asset_id, .. }
            | Self::AreaToggle { asset_id, .. }
            | Self::AreaColor { asset_id, .. }
            | Self::AreaPoint { asset_id, .. } => *asset_id,
        }
    }

    /// 这一步要不要受「二级锁」约束？
    ///
    /// **`Lock` 自己不受约束** —— 否则锁上之后就再也解不开（人会把自己关在门外）。
    #[must_use]
    pub const fn respects_edit_lock(&self) -> bool {
        !matches!(self, Self::Lock { .. })
    }

    /// 反过来执行的那一步。
    #[must_use]
    pub fn invert(&self) -> Self {
        match self {
            Self::Rating {
                asset_id,
                before,
                after,
            } => Self::Rating {
                asset_id: *asset_id,
                before: *after,
                after: *before,
            },
            Self::Color {
                asset_id,
                before,
                after,
            } => Self::Color {
                asset_id: *asset_id,
                before: after.clone(),
                after: before.clone(),
            },
            Self::Like {
                asset_id,
                before,
                after,
            } => Self::Like {
                asset_id: *asset_id,
                before: after.clone(),
                after: before.clone(),
            },
            Self::Lock {
                asset_id,
                before,
                after,
            } => Self::Lock {
                asset_id: *asset_id,
                before: *after,
                after: *before,
            },
            Self::TagAttach { asset_id, tag_id } => Self::TagDetach {
                asset_id: *asset_id,
                tag_id: *tag_id,
            },
            Self::TagDetach { asset_id, tag_id } => Self::TagAttach {
                asset_id: *asset_id,
                tag_id: *tag_id,
            },
            Self::PhotoTag {asset_id,name,before,after} => Self::PhotoTag {asset_id:*asset_id,name:name.clone(),before:*after,after:*before},
            Self::Text {
                asset_id,
                field,
                before,
                after,
            } => Self::Text {
                asset_id: *asset_id,
                field: *field,
                before: after.clone(),
                after: before.clone(),
            },
            Self::DevelopParam {
                asset_id,
                area_id,
                param_id,
                before,
                after,
            } => Self::DevelopParam {
                asset_id: *asset_id,
                area_id: *area_id,
                param_id: param_id.clone(),
                before: *after,
                after: *before,
            },
            Self::DevelopCurve {
                asset_id,
                area_id,
                channel,
                before,
                after,
            } => Self::DevelopCurve {
                asset_id: *asset_id,
                area_id: *area_id,
                channel: channel.clone(),
                before: after.clone(),
                after: before.clone(),
            },
            // 结构类：增删是一对，移动把 from / to 对调，其余交换 before / after。
            // 撤销时这些 op 是**逆序**执行的（`ChangeSet::invert`），所以连续多步
            // 排序也能原样还原。
            Self::AreaAdd {
                asset_id,
                index,
                area,
            } => Self::AreaRemove {
                asset_id: *asset_id,
                index: *index,
                area: area.clone(),
            },
            Self::AreaRemove {
                asset_id,
                index,
                area,
            } => Self::AreaAdd {
                asset_id: *asset_id,
                index: *index,
                area: area.clone(),
            },
            Self::AreaMove { asset_id, from, to } => Self::AreaMove {
                asset_id: *asset_id,
                from: *to,
                to: *from,
            },
            Self::AreaRename {
                asset_id,
                id,
                before,
                after,
            } => Self::AreaRename {
                asset_id: *asset_id,
                id: *id,
                before: after.clone(),
                after: before.clone(),
            },
            Self::AreaToggle {
                asset_id,
                id,
                before,
                after,
            } => Self::AreaToggle {
                asset_id: *asset_id,
                id: *id,
                before: *after,
                after: *before,
            },
            Self::AreaColor {
                asset_id,
                id,
                before,
                after,
            } => Self::AreaColor {
                asset_id: *asset_id,
                id: *id,
                before: *after,
                after: *before,
            },
            Self::AreaPoint {
                asset_id,
                id,
                before,
                after,
            } => Self::AreaPoint {
                asset_id: *asset_id,
                id: *id,
                before: *after,
                after: *before,
            },
            Self::DevelopSetting {
                asset_id,
                key,
                before,
                after,
            } => Self::DevelopSetting {
                asset_id: *asset_id,
                key: key.clone(),
                before: after.clone(),
                after: before.clone(),
            },
        }
    }
}

/// 一次「用户动作」产生的全部改动（批量打星 = 很多个 [`Op`]）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangeSet {
    /// 给 UI 显示的名字（撤销菜单里写「撤销：标 3 星」）。
    pub label: String,
    pub ops: Vec<Op>,
}

impl ChangeSet {
    #[must_use]
    pub fn new(label: impl Into<String>, ops: Vec<Op>) -> Self {
        Self {
            label: label.into(),
            ops,
        }
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.ops.is_empty()
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.ops.len()
    }

    /// 反转后的补丁（撤销就是把它应用一遍）。
    ///
    /// **顺序要倒过来**：一步改动里的 op 是按先后执行的，逆操作必须反过来跑
    /// （`specs/editor-area.md`：层排序是多步 `AreaMove`，正着跑还原不了）。
    /// 对互不相关的 op（打星 / 标签）倒序没有区别。
    #[must_use]
    pub fn invert(&self) -> Self {
        Self {
            label: self.label.clone(),
            ops: self.ops.iter().rev().map(Op::invert).collect(),
        }
    }
}

/// 一次应用的结果。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Applied {
    /// 真的改了几张（**按照片计，不是按操作计**）。
    pub changed: usize,
    /// 因为二级锁被跳过的照片（升序、去重）。
    pub skipped_locked: Vec<i64>,
    /// 有效集合的真实增减；屏蔽、AI 与手动重叠时不能按 Op 猜。
    pub tag_delta: super::tags::TagDelta,
}

impl Applied {
    #[must_use]
    pub fn touched_anything(&self) -> bool {
        self.changed > 0
    }
}

/// 应用一组改动。
///
/// * 被二级锁挡住的操作**跳过而不是报错**（批量里夹着锁住的照片是常态）；
/// * 标签的重复挂/摘是**幂等**的：`attach_tag` 返回 false 时不算改动。
pub fn apply(conn: &Connection, change: &ChangeSet) -> Result<Applied> {
    let now = now_millis();
    let mut locked: BTreeSet<i64> = BTreeSet::new();
    {
        // 先把「哪些照片是二级锁」一次问清楚，避免每个 op 都查一遍
        let mut stmt = conn.prepare("SELECT id FROM assets WHERE lock_level >= ?1")?;
        let mut rows = stmt.query([i64::from(LOCK_NO_EDIT)])?;
        while let Some(row) = rows.next()? {
            locked.insert(row.get::<_, i64>(0)?);
        }
    }

    let tag_assets: Vec<i64> = change.ops.iter().filter(|op| matches!(op, Op::TagAttach {..} | Op::TagDetach {..} | Op::PhotoTag {..})).map(Op::asset_id).collect::<BTreeSet<_>>().into_iter().collect();
    // 前后差量各查一趟（都是分块的 `IN`，不是逐张点查）—— 批量打标签时这两趟是热点。
    let before_tags = super::photo_tags::effective_ids_batch(conn, &tag_assets)?;
    let mut changed: BTreeSet<i64> = BTreeSet::new();
    let mut skipped: BTreeSet<i64> = BTreeSet::new();

    for op in &change.ops {
        let asset_id = op.asset_id();
        if op.respects_edit_lock() && locked.contains(&asset_id) {
            skipped.insert(asset_id);
            continue;
        }
        match op {
            Op::Rating { after, .. } => {
                conn.execute(
                    "UPDATE assets SET rating = ?1, updated_at = ?2 WHERE id = ?3",
                    rusqlite::params![i64::from(*after), now, asset_id],
                )?;
                changed.insert(asset_id);
            }
            Op::Color { after, .. } => {
                conn.execute(
                    "UPDATE assets SET color_label = ?1, updated_at = ?2 WHERE id = ?3",
                    rusqlite::params![after, now, asset_id],
                )?;
                changed.insert(asset_id);
            }
            Op::Like { after, .. } => {
                conn.execute(
                    "UPDATE assets SET like_state = ?1, updated_at = ?2 WHERE id = ?3",
                    rusqlite::params![after, now, asset_id],
                )?;
                changed.insert(asset_id);
            }
            Op::Lock { after, .. } => {
                conn.execute(
                    "UPDATE assets SET lock_level = ?1, updated_at = ?2 WHERE id = ?3",
                    rusqlite::params![i64::from(*after), now, asset_id],
                )?;
                changed.insert(asset_id);
            }
            Op::PhotoTag {name,after,..} => {
                super::photo_tags::write_manual_state(conn,asset_id,name,*after,now)?;
                changed.insert(asset_id);
            }
            Op::TagAttach { tag_id, .. } => {
                let inserted = conn.execute(
                    "INSERT OR IGNORE INTO asset_tags (asset_id, tag_id, tagged_at)
                     VALUES (?1, ?2, ?3)",
                    rusqlite::params![asset_id, tag_id, now],
                )?;
                if inserted > 0 {
                    changed.insert(asset_id);
                }
            }
            Op::Text { field, after, .. } => {
                // 列名来自枚举（不是用户输入）⇒ 拼进来是安全的；这里也没别的插值口
                let sql = format!(
                    "UPDATE assets SET {} = ?1, updated_at = ?2 WHERE id = ?3",
                    field.column()
                );
                conn.execute(&sql, rusqlite::params![after, now, asset_id])?;
                changed.insert(asset_id);
            }
            Op::TagDetach { tag_id, .. } => {
                let removed = conn.execute(
                    "DELETE FROM asset_tags WHERE asset_id = ?1 AND tag_id = ?2",
                    rusqlite::params![asset_id, tag_id],
                )?;
                if removed > 0 {
                    changed.insert(asset_id);
                }
            }
            Op::DevelopParam {
                area_id,
                param_id,
                after,
                ..
            } => {
                // 位模式 → f64（见 `Op::DevelopParam` 的说明：为了 `Eq`）
                let value = after.map(f64::from_bits);
                crate::store::develop::set_area_param(
                    conn, asset_id, *area_id, param_id, value, now,
                )?;
                changed.insert(asset_id);
            }
            Op::DevelopCurve {
                area_id,
                channel,
                after,
                ..
            } => {
                let points: Option<Vec<[f32; 2]>> = match after {
                    Some(json) => Some(serde_json::from_str(json).map_err(|e| {
                        crate::error::Error::Unsupported(format!(
                            "撤销栈里的曲线数据坏了（{channel}）：{e}"
                        ))
                    })?),
                    None => None,
                };
                crate::store::develop::set_area_curve(
                    conn,
                    asset_id,
                    *area_id,
                    channel,
                    points.as_deref(),
                    now,
                )?;
                changed.insert(asset_id);
            }
            Op::AreaAdd { index, area, .. } => {
                crate::store::develop::add_area(
                    conn,
                    asset_id,
                    Some(*index as usize),
                    area,
                    now,
                )?;
                changed.insert(asset_id);
            }
            Op::AreaRemove { index, .. } => {
                crate::store::develop::remove_area(conn, asset_id, *index as usize, now)?;
                changed.insert(asset_id);
            }
            Op::AreaMove { from, to, .. } => {
                crate::store::develop::move_area(
                    conn,
                    asset_id,
                    *from as usize,
                    *to as usize,
                    now,
                )?;
                changed.insert(asset_id);
            }
            Op::AreaRename { id, after, .. } => {
                crate::store::develop::rename_area(conn, asset_id, *id, after, now)?;
                changed.insert(asset_id);
            }
            Op::AreaToggle { id, after, .. } => {
                crate::store::develop::toggle_area(conn, asset_id, *id, *after, now)?;
                changed.insert(asset_id);
            }
            Op::AreaColor { id, after, .. } => {
                crate::store::develop::set_area_color(conn, asset_id, *id, *after, now)?;
                changed.insert(asset_id);
            }
            Op::AreaPoint { id, after, .. } => {
                crate::store::develop::set_area_point(
                    conn,
                    asset_id,
                    *id,
                    crate::store::develop::point_from_bits(*after),
                    now,
                )?;
                changed.insert(asset_id);
            }
            Op::DevelopSetting { key, after, .. } => {
                let Some(setting) = crate::store::develop::Setting::parse(key) else {
                    return Err(crate::error::Error::Unsupported(format!(
                        "撤销栈里有未知的编辑设置：{key}"
                    )));
                };
                crate::store::develop::set_setting(conn, asset_id, setting, after.as_deref(), now)?;
                changed.insert(asset_id);
            }
        }
    }

    let mut tag_delta = super::tags::TagDelta::default();
    if !tag_assets.is_empty() {
        let after_tags = super::photo_tags::effective_ids_batch(conn, &tag_assets)?;
        let empty = BTreeSet::new();
        for id in &tag_assets {
            let before = before_tags.get(id).unwrap_or(&empty);
            let after = after_tags.get(id).unwrap_or(&empty);
            tag_delta.added.extend(after.difference(before).copied());
            tag_delta.removed.extend(before.difference(after).copied());
        }
    }
    Ok(Applied {
        changed: changed.len(),
        skipped_locked: skipped.into_iter().collect(),
        tag_delta,
    })
}

/// 改一批照片的某个文字字段（右栏里那几项可编辑的内容）。
///
/// `value` 传 `None` / 空串 = **清空**该字段。**没变的不产生 op**（幂等），
/// 否则「点一下没改内容」也会占一步撤销。
pub fn set_text(
    conn: &Connection,
    ids: &[i64],
    field: TextField,
    value: Option<&str>,
) -> Result<ChangeSet> {
    let after = value
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(ToOwned::to_owned);
    let mut ops = Vec::new();
    for id in ids {
        let sql = format!("SELECT {} FROM assets WHERE id = ?1", field.column());
        let before: Option<String> = conn.query_row(&sql, [id], |r| r.get(0))?;
        if before == after {
            continue;
        }
        ops.push(Op::Text {
            asset_id: *id,
            field,
            before,
            after: after.clone(),
        });
    }
    Ok(ChangeSet::new(format!("改{}", field.label()), ops))
}

/// 按地点数据**填入地理三项**（国家 / 省州 / 城市）—— 右栏「按 GPS 填入地点」。
///
/// 两条口径（与「个人手写的值最贵」一致）：
///
/// 1. **只填空字段**：已经有值的列不碰（不覆盖人写过的）；
/// 2. **三项合成一个 `ChangeSet`**：这是一次用户动作，撤销按一次就该全部退回去，
///    而不是要按三次（每次退一项）。
///
/// `None` / 空白值视为「没有建议」，跳过。
pub fn fill_geo(
    conn: &Connection,
    ids: &[i64],
    country: Option<&str>,
    province_state: Option<&str>,
    city: Option<&str>,
) -> Result<ChangeSet> {
    let fields = [
        (TextField::Country, country),
        (TextField::ProvinceState, province_state),
        (TextField::City, city),
    ];
    let mut ops = Vec::new();
    for id in ids {
        for (field, incoming) in fields {
            let Some(after) = incoming
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(ToOwned::to_owned)
            else {
                continue;
            };
            let sql = format!("SELECT {} FROM assets WHERE id = ?1", field.column());
            let before: Option<String> = conn.query_row(&sql, [id], |r| r.get(0))?;
            // 空白串也算「没填」（历史数据/外部写入可能留下 `""`）；
            // 真正有人写过的非空值才保护不覆盖。
            if before.as_deref().is_some_and(|text| !text.trim().is_empty()) {
                continue;
            }
            ops.push(Op::Text {
                asset_id: *id,
                field,
                before,
                after: Some(after),
            });
        }
    }
    Ok(ChangeSet::new("按 GPS 填入地点", ops))
}

/// 一张照片当前的标记值（读旧值用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Marking {
    pub rating: u8,
    pub color_label: Option<String>,
    pub like_state: Option<String>,
    pub lock_level: u8,
}

/// 批量读标记（**保持入参顺序**，查不到的 id 直接跳过）。
///
/// 按 [`ID_CHUNK`] 分块：一条 `IN` 塞不下十万级 id（变量上限），而且旧实现末尾
/// 用 `Vec::position` 逐个找回顺序，是 O(n²) —— 15 万张就是 225 亿次比较。
/// 现在按块查进 `HashMap` 再按入参顺序取回，两处都消掉。
pub fn read_markings(conn: &Connection, ids: &[i64]) -> Result<Vec<(i64, Marking)>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut found: HashMap<i64, Marking> = HashMap::with_capacity(ids.len());
    for chunk in ids.chunks(ID_CHUNK) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!(
            "SELECT id, rating, color_label, like_state, lock_level FROM assets WHERE id IN ({placeholders})"
        );
        let params: Vec<rusqlite::types::Value> = chunk
            .iter()
            .map(|id| rusqlite::types::Value::Integer(*id))
            .collect();
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(rusqlite::params_from_iter(params.iter()))?;
        while let Some(row) = rows.next()? {
            found.insert(
                row.get(0)?,
                Marking {
                    rating: u8::try_from(row.get::<_, i64>(1)?).unwrap_or(0),
                    color_label: row.get(2)?,
                    like_state: row.get(3)?,
                    lock_level: u8::try_from(row.get::<_, i64>(4)?).unwrap_or(0),
                },
            );
        }
    }
    // 按入参顺序排（调用方按顺序显示「这些照片的当前状态」）
    Ok(ids
        .iter()
        .filter_map(|id| found.remove(id).map(|marking| (*id, marking)))
        .collect())
}

/// 校验评分（0–5）。
pub fn check_rating(rating: i64) -> Result<u8> {
    u8::try_from(rating)
        .ok()
        .filter(|r| *r <= 5)
        .ok_or_else(|| Error::Unsupported(format!("评分只能是 0–5，收到 {rating}")))
}

/// 校验色标（`None` = 无色；否则必须是 [`COLORS`] 之一）。
pub fn check_color(color: Option<&str>) -> Result<Option<String>> {
    match color {
        None | Some("") => Ok(None),
        Some(value) if COLORS.contains(&value) => Ok(Some(value.to_string())),
        Some(other) => Err(Error::Unsupported(format!(
            "不认识的颜色标记：{other}（只能是 {}）",
            COLORS.join(" / ")
        ))),
    }
}

/// 校验「喜欢」（`None` = 没表态）。
pub fn check_like(like: Option<&str>) -> Result<Option<String>> {
    match like {
        None | Some("") => Ok(None),
        Some(value) if LIKES.contains(&value) => Ok(Some(value.to_string())),
        Some(other) => Err(Error::Unsupported(format!(
            "不认识的喜欢状态：{other}（只能是 {}）",
            LIKES.join(" / ")
        ))),
    }
}

/// 校验锁级别（0–2）。
pub fn check_lock(level: i64) -> Result<u8> {
    u8::try_from(level)
        .ok()
        .filter(|l| *l <= LOCK_NO_EDIT)
        .ok_or_else(|| Error::Unsupported(format!("锁级别只能是 0–2，收到 {level}")))
}

// ─────────────────────────── 便捷入口（读旧值 → 生成补丁）───────────────────────────

/// 批量设评分，返回可以进撤销栈的补丁。
pub fn set_rating(conn: &Connection, ids: &[i64], rating: u8, label: &str) -> Result<ChangeSet> {
    let mut ops = Vec::new();
    for (id, marking) in read_markings(conn, ids)? {
        if marking.rating != rating {
            ops.push(Op::Rating {
                asset_id: id,
                before: marking.rating,
                after: rating,
            });
        }
    }
    Ok(ChangeSet::new(label, ops))
}

/// 批量设色标。
pub fn set_color(
    conn: &Connection,
    ids: &[i64],
    color: Option<String>,
    label: &str,
) -> Result<ChangeSet> {
    let mut ops = Vec::new();
    for (id, marking) in read_markings(conn, ids)? {
        if marking.color_label != color {
            ops.push(Op::Color {
                asset_id: id,
                before: marking.color_label,
                after: color.clone(),
            });
        }
    }
    Ok(ChangeSet::new(label, ops))
}

/// 批量设「喜欢」。
pub fn set_like(
    conn: &Connection,
    ids: &[i64],
    like: Option<String>,
    label: &str,
) -> Result<ChangeSet> {
    let mut ops = Vec::new();
    for (id, marking) in read_markings(conn, ids)? {
        if marking.like_state != like {
            ops.push(Op::Like {
                asset_id: id,
                before: marking.like_state,
                after: like.clone(),
            });
        }
    }
    Ok(ChangeSet::new(label, ops))
}

/// 批量设锁（**不受锁限制** —— 否则解不开）。
pub fn set_lock(conn: &Connection, ids: &[i64], level: u8, label: &str) -> Result<ChangeSet> {
    let mut ops = Vec::new();
    for (id, marking) in read_markings(conn, ids)? {
        if marking.lock_level != level {
            ops.push(Op::Lock {
                asset_id: id,
                before: marking.lock_level,
                after: level,
            });
        }
    }
    Ok(ChangeSet::new(label, ops))
}

/// 批量挂标签（批量只能加，`.agents/memory/FUNCTION-BROWSE.md` §3.3）。
pub fn attach_tags(
    conn: &Connection,
    ids: &[i64],
    tag_ids: &[i64],
    label: &str,
) -> Result<ChangeSet> {
    let mut ops = Vec::new();
    for id in ids {
        for tag_id in tag_ids {
            let name:Option<String>=conn.query_row("SELECT display_name FROM tag_terms WHERE legacy_tag_id=?1",[tag_id],|r|r.get(0)).optional()?;
            if let Some(name)=name {
                ops.extend(super::photo_tags::edits(conn,&[*id],&[super::photo_tags::Edit{name,manual:Some(true),masked:None}],label)?.ops);
                continue;
            }
            // 已经挂上的不再产生 op（幂等）
            let exists: i64 = conn.query_row(
                "SELECT count(*) FROM asset_tags WHERE asset_id = ?1 AND tag_id = ?2",
                rusqlite::params![id, tag_id],
                |r| r.get(0),
            )?;
            if exists == 0 {
                ops.push(Op::TagAttach {
                    asset_id: *id,
                    tag_id: *tag_id,
                });
            }
        }
    }
    Ok(ChangeSet::new(label, ops))
}

/// 批量摘标签（单张编辑标签弹窗里用）。
pub fn detach_tags(
    conn: &Connection,
    ids: &[i64],
    tag_ids: &[i64],
    label: &str,
) -> Result<ChangeSet> {
    let mut ops = Vec::new();
    for id in ids {
        for tag_id in tag_ids {
            let exists: i64 = conn.query_row(
                "SELECT count(*) FROM asset_tags WHERE asset_id = ?1 AND tag_id = ?2",
                rusqlite::params![id, tag_id],
                |r| r.get(0),
            )?;
            if exists > 0 {
                ops.push(Op::TagDetach {
                    asset_id: *id,
                    tag_id: *tag_id,
                });
            }
        }
    }
    Ok(ChangeSet::new(label, ops))
}

// ─────────────────────────── 撤销栈 ───────────────────────────

/// 撤销 / 重做栈（内存态，每库一份）。
#[derive(Debug)]
pub struct UndoStack {
    done: Vec<ChangeSet>,
    undone: Vec<ChangeSet>,
    capacity: usize,
}

impl Default for UndoStack {
    fn default() -> Self {
        Self::new(DEFAULT_UNDO_DEPTH)
    }
}

impl UndoStack {
    #[must_use]
    pub fn new(capacity: usize) -> Self {
        Self {
            done: Vec::new(),
            undone: Vec::new(),
            capacity: capacity.max(1),
        }
    }

    /// 记一步（**会清空重做栈** —— 新动作之后「重做」就没有意义了）。
    pub fn push(&mut self, change: ChangeSet) {
        if change.is_empty() {
            return; // 空动作不进栈（否则用户会按到一个「什么都没干」的撤销）
        }
        self.undone.clear();
        self.done.push(change);
        while self.done.len() > self.capacity {
            self.done.remove(0);
        }
    }

    #[must_use]
    pub fn can_undo(&self) -> bool {
        !self.done.is_empty()
    }

    #[must_use]
    pub fn can_redo(&self) -> bool {
        !self.undone.is_empty()
    }

    /// 下一次撤销会撤掉什么（UI 显示「撤销：标 3 星」）。
    #[must_use]
    pub fn undo_label(&self) -> Option<&str> {
        self.done.last().map(|c| c.label.as_str())
    }

    #[must_use]
    pub fn redo_label(&self) -> Option<&str> {
        self.undone.last().map(|c| c.label.as_str())
    }

    /*
     * 分成「取出 → 执行 → 归位」三步，是为了让**外壳侧**能在数据库写事务里执行：
     * 写事务要求闭包 `Send + 'static`，闭包里不能借用栈；所以先把要执行的补丁
     * 取出来（拥有一份），执行完再把记录归位。
     *
     * 中途失败（数据库写不进去）要把记录**放回原位** —— 否则用户会看到
     * 「撤销栈空了一步、照片却没变」这种对不上的状态。
     */

    /// 取出「下次撤销要执行的反向补丁」以及原记录（还没执行）。
    pub fn take_undo(&mut self) -> Option<(ChangeSet, ChangeSet)> {
        let change = self.done.pop()?;
        let patch = change.invert();
        Some((patch, change))
    }

    /// 撤销执行成功：把原记录移进重做栈。
    pub fn commit_undo(&mut self, change: ChangeSet) {
        self.undone.push(change);
    }

    /// 撤销执行失败：把记录放回撤销栈。
    pub fn give_back_undo(&mut self, change: ChangeSet) {
        self.done.push(change);
    }

    /// 取出「下次重做要执行的补丁」以及原记录。
    pub fn take_redo(&mut self) -> Option<(ChangeSet, ChangeSet)> {
        let change = self.undone.pop()?;
        let patch = change.clone();
        Some((patch, change))
    }

    /// 重做成功：把记录移回撤销栈。
    pub fn commit_redo(&mut self, change: ChangeSet) {
        self.done.push(change);
    }

    /// 重做失败：放回重做栈。
    pub fn give_back_redo(&mut self, change: ChangeSet) {
        self.undone.push(change);
    }

    /// 撤销一步（**自带连接**的便捷入口：单测与批处理用）。
    ///
    /// 外壳侧走 `take_undo` / `commit_undo` —— 那里要在写事务里执行。
    pub fn undo(&mut self, conn: &Connection) -> Result<Option<String>> {
        let Some((patch, change)) = self.take_undo() else {
            return Ok(None);
        };
        match apply(conn, &patch) {
            Ok(_) => {
                let label = change.label.clone();
                self.commit_undo(change);
                Ok(Some(label))
            }
            Err(e) => {
                self.give_back_undo(change);
                Err(e)
            }
        }
    }

    /// 重做一步（同上）。
    pub fn redo(&mut self, conn: &Connection) -> Result<Option<String>> {
        let Some((patch, change)) = self.take_redo() else {
            return Ok(None);
        };
        match apply(conn, &patch) {
            Ok(_) => {
                let label = change.label.clone();
                self.commit_redo(change);
                Ok(Some(label))
            }
            Err(e) => {
                self.give_back_redo(change);
                Err(e)
            }
        }
    }

    pub fn clear(&mut self) {
        self.done.clear();
        self.undone.clear();
    }

    #[must_use]
    pub fn depth(&self) -> usize {
        self.done.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::migration::{self, DbKind};
    use crate::store::pragma;

    const T0: i64 = 1_789_516_800_000;

    fn catalog() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        pragma::apply(&conn, false).unwrap();
        migration::apply(&mut conn, DbKind::Catalog, migration::Backups::none(), T0).unwrap();
        conn
    }

    fn asset(conn: &Connection) -> i64 {
        conn.execute(
            "INSERT INTO assets (imported_at, updated_at) VALUES (?1, ?1)",
            [T0],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    fn value<T: rusqlite::types::FromSql>(conn: &Connection, id: i64, column: &str) -> T {
        conn.query_row(
            &format!("SELECT {column} FROM assets WHERE id = ?1"),
            [id],
            |r| r.get(0),
        )
        .unwrap()
    }

    // ---------- 编辑栈（M3-W3）----------

    /// 显影参数的撤销：**位模式进、原值出**（含 `-0.0` 这种 `==` 分不出的情况）。
    #[test]
    fn develop_param_op_inverts_exactly() {
        let conn = catalog();
        let id = asset(&conn);
        let op = Op::DevelopParam {
            asset_id: id,
            area_id: None,
            param_id: "exposure".to_string(),
            before: None,
            after: Some(0.5f64.to_bits()),
        };
        let applied = apply(&conn, &ChangeSet::new("调整曝光", vec![op.clone()])).unwrap();
        assert_eq!(applied.changed, 1);
        assert_eq!(
            crate::store::develop::load(&conn, id).unwrap().params.get("exposure"),
            Some(&0.5)
        );

        // 撤销：回到「没有这一项」
        let undo = ChangeSet::new("调整曝光", vec![op.invert()]);
        apply(&conn, &undo).unwrap();
        assert!(crate::store::develop::load(&conn, id).unwrap().params.is_empty());
        assert!(!crate::store::develop::has_edits(&conn, id).unwrap());

        // `-0.0` 的位模式能精确还原（`==` 会把 -0.0 与 0.0 看成相等）
        let zero = Op::DevelopParam {
            asset_id: id,
            area_id: None,
            param_id: "blacks".to_string(),
            before: Some((-0.0f64).to_bits()),
            after: Some(0.0f64.to_bits()),
        };
        let inverted = zero.invert();
        assert_eq!(
            match inverted {
                Op::DevelopParam { after, .. } => after,
                _ => panic!("invert 之后还是 DevelopParam"),
            },
            Some((-0.0f64).to_bits())
        );
    }

    #[test]
    fn develop_curve_op_inverts_and_respects_the_lock() {
        let conn = catalog();
        let id = asset(&conn);
        let points = vec![[0.0f32, 0.0], [0.5, 0.7], [1.0, 1.0]];
        let json = serde_json::to_string(&points).unwrap();
        let op = Op::DevelopCurve {
            asset_id: id,
            area_id: None,
            channel: "rgb".to_string(),
            before: None,
            after: Some(json.clone()),
        };
        apply(&conn, &ChangeSet::new("曲线", vec![op.clone()])).unwrap();
        assert_eq!(
            crate::store::develop::load(&conn, id).unwrap().curves.get("rgb"),
            Some(&points)
        );
        apply(&conn, &ChangeSet::new("曲线", vec![op.invert()])).unwrap();
        assert!(crate::store::develop::load(&conn, id).unwrap().curves.is_empty());

        // 二级锁的照片：显影参数也要被跳过（锁的语义就是「不可编辑」）
        conn.execute("UPDATE assets SET lock_level = 2 WHERE id = ?1", [id])
            .unwrap();
        let locked = apply(
            &conn,
            &ChangeSet::new("调整", vec![op]),
        )
        .unwrap();
        assert_eq!(locked.changed, 0);
        assert_eq!(locked.skipped_locked, vec![id]);
        assert!(!crate::store::develop::has_edits(&conn, id).unwrap());
    }

    // ---------- 基本写入 ----------

    #[test]
    fn set_rating_writes_and_reports_the_old_value() {
        let conn = catalog();
        let id = asset(&conn);
        conn.execute("UPDATE assets SET rating = 2 WHERE id = ?1", [id])
            .unwrap();

        let change = set_rating(&conn, &[id], 4, "标 4 星").unwrap();
        assert_eq!(change.ops.len(), 1);
        assert_eq!(
            change.ops[0],
            Op::Rating {
                asset_id: id,
                before: 2,
                after: 4
            }
        );
        let applied = apply(&conn, &change).unwrap();
        assert_eq!(applied.changed, 1);
        assert_eq!(value::<i64>(&conn, id, "rating"), 4);
    }

    #[test]
    fn setting_the_same_value_produces_no_ops() {
        let conn = catalog();
        let id = asset(&conn);
        let change = set_rating(&conn, &[id], 0, "标 0 星").unwrap();
        assert!(
            change.is_empty(),
            "值没变就不该产生补丁（否则撤销栈里全是空动作）"
        );
        assert!(!apply(&conn, &change).unwrap().touched_anything());
    }

    #[test]
    fn color_can_be_cleared_back_to_none() {
        let conn = catalog();
        let id = asset(&conn);
        let red = set_color(&conn, &[id], Some("red".to_string()), "标红").unwrap();
        apply(&conn, &red).unwrap();
        assert_eq!(
            value::<Option<String>>(&conn, id, "color_label").as_deref(),
            Some("red")
        );

        let none = set_color(&conn, &[id], None, "去掉颜色").unwrap();
        assert_eq!(none.ops.len(), 1);
        apply(&conn, &none).unwrap();
        assert_eq!(value::<Option<String>>(&conn, id, "color_label"), None);
    }

    #[test]
    fn like_has_three_states() {
        let conn = catalog();
        let id = asset(&conn);
        apply(
            &conn,
            &set_like(&conn, &[id], Some("like".into()), "喜欢").unwrap(),
        )
        .unwrap();
        assert_eq!(
            value::<Option<String>>(&conn, id, "like_state").as_deref(),
            Some("like")
        );
        apply(
            &conn,
            &set_like(&conn, &[id], Some("dislike".into()), "不喜欢").unwrap(),
        )
        .unwrap();
        assert_eq!(
            value::<Option<String>>(&conn, id, "like_state").as_deref(),
            Some("dislike")
        );
        apply(&conn, &set_like(&conn, &[id], None, "取消").unwrap()).unwrap();
        assert_eq!(value::<Option<String>>(&conn, id, "like_state"), None);
    }

    #[test]
    fn batch_sets_every_photo_and_keeps_per_photo_old_values() {
        let conn = catalog();
        let a = asset(&conn);
        let b = asset(&conn);
        conn.execute("UPDATE assets SET rating = 1 WHERE id = ?1", [a])
            .unwrap();
        conn.execute("UPDATE assets SET rating = 5 WHERE id = ?1", [b])
            .unwrap();

        let change = set_rating(&conn, &[a, b], 3, "标 3 星").unwrap();
        assert_eq!(change.ops.len(), 2);
        apply(&conn, &change).unwrap();
        assert_eq!(value::<i64>(&conn, a, "rating"), 3);
        assert_eq!(value::<i64>(&conn, b, "rating"), 3);

        // 撤销要分别还原成 1 和 5（不是都还原成某个统一值）
        apply(&conn, &change.invert()).unwrap();
        assert_eq!(value::<i64>(&conn, a, "rating"), 1);
        assert_eq!(value::<i64>(&conn, b, "rating"), 5);
    }

    // ---------- 锁 ----------

    #[test]
    fn a_no_edit_lock_blocks_marking() {
        let conn = catalog();
        let id = asset(&conn);
        conn.execute("UPDATE assets SET lock_level = 2 WHERE id = ?1", [id])
            .unwrap();

        let change = set_rating(&conn, &[id], 5, "标 5 星").unwrap();
        assert_eq!(change.ops.len(), 1, "补丁照常生成");
        let applied = apply(&conn, &change).unwrap();
        assert_eq!(applied.changed, 0);
        assert_eq!(applied.skipped_locked, vec![id]);
        assert_eq!(value::<i64>(&conn, id, "rating"), 0, "锁住的没被改");
    }

    #[test]
    fn a_no_delete_lock_does_not_block_marking() {
        let conn = catalog();
        let id = asset(&conn);
        conn.execute("UPDATE assets SET lock_level = 1 WHERE id = ?1", [id])
            .unwrap();
        let change = set_rating(&conn, &[id], 4, "标 4 星").unwrap();
        assert_eq!(apply(&conn, &change).unwrap().changed, 1, "一级锁只挡删除");
    }

    #[test]
    fn the_lock_itself_can_always_be_changed() {
        let conn = catalog();
        let id = asset(&conn);
        conn.execute("UPDATE assets SET lock_level = 2 WHERE id = ?1", [id])
            .unwrap();
        let change = set_lock(&conn, &[id], 0, "解锁").unwrap();
        assert_eq!(apply(&conn, &change).unwrap().changed, 1);
        assert_eq!(value::<i64>(&conn, id, "lock_level"), 0);
    }

    #[test]
    fn a_partly_locked_batch_changes_what_it_can() {
        let conn = catalog();
        let free = asset(&conn);
        let locked = asset(&conn);
        conn.execute("UPDATE assets SET lock_level = 2 WHERE id = ?1", [locked])
            .unwrap();

        let change = set_rating(&conn, &[free, locked], 5, "标 5 星").unwrap();
        let applied = apply(&conn, &change).unwrap();
        assert_eq!(applied.changed, 1);
        assert_eq!(applied.skipped_locked, vec![locked]);
        assert_eq!(value::<i64>(&conn, free, "rating"), 5);
    }

    // ---------- 标签 ----------

    #[test]
    fn attaching_tags_is_idempotent() {
        let conn = catalog();
        let id = asset(&conn);
        let change = attach_tags(&conn, &[id], &[7, 8], "加标签").unwrap();
        assert_eq!(change.ops.len(), 2);
        apply(&conn, &change).unwrap();
        assert_eq!(
            super::super::tags::tags_of_asset(&conn, id).unwrap(),
            vec![7, 8]
        );

        // 再挂一次：不产生 op
        let again = attach_tags(&conn, &[id], &[7], "加标签").unwrap();
        assert!(again.is_empty());
    }

    #[test]
    fn detaching_only_reports_tags_that_were_there() {
        let conn = catalog();
        let id = asset(&conn);
        apply(&conn, &attach_tags(&conn, &[id], &[7], "加").unwrap()).unwrap();
        let detach = detach_tags(&conn, &[id], &[7, 9], "摘").unwrap();
        assert_eq!(detach.ops.len(), 1, "没挂过的标签不该产生 op");
        apply(&conn, &detach).unwrap();
        assert!(
            super::super::tags::tags_of_asset(&conn, id)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn tag_ops_invert_to_the_opposite_operation() {
        let attach = Op::TagAttach {
            asset_id: 1,
            tag_id: 2,
        };
        assert_eq!(
            attach.invert(),
            Op::TagDetach {
                asset_id: 1,
                tag_id: 2
            }
        );
    }

    // ---------- 校验 ----------

    #[test]
    fn rating_bounds_are_checked() {
        assert_eq!(check_rating(0).unwrap(), 0);
        assert_eq!(check_rating(5).unwrap(), 5);
        assert!(check_rating(6).is_err());
        assert!(check_rating(-1).is_err());
    }

    #[test]
    fn color_and_like_reject_unknown_values() {
        assert_eq!(check_color(Some("red")).unwrap().as_deref(), Some("red"));
        assert_eq!(check_color(None).unwrap(), None);
        assert_eq!(check_color(Some("")).unwrap(), None, "空串当没设");
        assert!(check_color(Some("reddish")).is_err());
        assert_eq!(check_like(Some("like")).unwrap().as_deref(), Some("like"));
        assert!(check_like(Some("love")).is_err());
    }

    #[test]
    fn lock_bounds_are_checked() {
        for level in 0..=2 {
            assert_eq!(check_lock(level).unwrap(), u8::try_from(level).unwrap());
        }
        assert!(check_lock(3).is_err());
        assert!(check_lock(-1).is_err());
    }

    #[test]
    fn validating_an_empty_id_list_is_fine() {
        let conn = catalog();
        assert!(read_markings(&conn, &[]).unwrap().is_empty());
        assert!(set_rating(&conn, &[], 3, "空").unwrap().is_empty());
    }

    // ---------- 撤销栈 ----------

    #[test]
    fn undo_restores_and_redo_reapplies() {
        let conn = catalog();
        let id = asset(&conn);
        let mut stack = UndoStack::default();

        let change = set_rating(&conn, &[id], 3, "标 3 星").unwrap();
        apply(&conn, &change).unwrap();
        stack.push(change);
        assert_eq!(value::<i64>(&conn, id, "rating"), 3);

        assert_eq!(stack.undo(&conn).unwrap().as_deref(), Some("标 3 星"));
        assert_eq!(value::<i64>(&conn, id, "rating"), 0);
        assert!(stack.can_redo());

        assert_eq!(stack.redo(&conn).unwrap().as_deref(), Some("标 3 星"));
        assert_eq!(value::<i64>(&conn, id, "rating"), 3);
        assert!(!stack.can_redo());
    }

    #[test]
    fn undo_on_an_empty_stack_is_none_not_an_error() {
        let conn = catalog();
        let mut stack = UndoStack::default();
        assert_eq!(stack.undo(&conn).unwrap(), None);
        assert_eq!(stack.redo(&conn).unwrap(), None);
    }

    #[test]
    fn pushing_after_undo_drops_the_redo_branch() {
        let conn = catalog();
        let id = asset(&conn);
        let mut stack = UndoStack::default();
        let first = set_rating(&conn, &[id], 1, "一星").unwrap();
        apply(&conn, &first).unwrap();
        stack.push(first);
        stack.undo(&conn).unwrap();
        assert!(stack.can_redo());

        let second = set_rating(&conn, &[id], 5, "五星").unwrap();
        apply(&conn, &second).unwrap();
        stack.push(second);
        assert!(!stack.can_redo(), "新动作之后「重做」不该还能用");
    }

    #[test]
    fn empty_changes_do_not_enter_the_stack() {
        let mut stack = UndoStack::default();
        stack.push(ChangeSet::new("什么都没干", Vec::new()));
        assert!(!stack.can_undo());
    }

    #[test]
    fn the_stack_keeps_only_the_last_n_steps() {
        let conn = catalog();
        let id = asset(&conn);
        let mut stack = UndoStack::new(3);
        for rating in 1..=5u8 {
            let change = set_rating(&conn, &[id], rating, &format!("标 {rating} 星")).unwrap();
            apply(&conn, &change).unwrap();
            stack.push(change);
        }
        assert_eq!(stack.depth(), 3, "只留最后 3 步");
        assert_eq!(stack.undo_label(), Some("标 5 星"));
    }

    #[test]
    fn labels_describe_the_next_undo_and_redo() {
        let conn = catalog();
        let id = asset(&conn);
        let mut stack = UndoStack::default();
        assert_eq!(stack.undo_label(), None);
        let change = set_color(&conn, &[id], Some("blue".into()), "标蓝").unwrap();
        apply(&conn, &change).unwrap();
        stack.push(change);
        assert_eq!(stack.undo_label(), Some("标蓝"));
        assert_eq!(stack.redo_label(), None);
        stack.undo(&conn).unwrap();
        assert_eq!(stack.undo_label(), None);
        assert_eq!(stack.redo_label(), Some("标蓝"));
    }

    #[test]
    fn undoing_a_tag_change_removes_the_tag_again() {
        let conn = catalog();
        let id = asset(&conn);
        let mut stack = UndoStack::default();
        let change = attach_tags(&conn, &[id], &[5], "加标签").unwrap();
        apply(&conn, &change).unwrap();
        stack.push(change);
        assert_eq!(
            super::super::tags::tags_of_asset(&conn, id).unwrap(),
            vec![5]
        );
        stack.undo(&conn).unwrap();
        assert!(
            super::super::tags::tags_of_asset(&conn, id)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn clear_empties_both_stacks() {
        let conn = catalog();
        let id = asset(&conn);
        let mut stack = UndoStack::default();
        let change = set_rating(&conn, &[id], 2, "二星").unwrap();
        apply(&conn, &change).unwrap();
        stack.push(change);
        stack.undo(&conn).unwrap();
        stack.clear();
        assert!(!stack.can_undo() && !stack.can_redo());
    }

    #[test]
    fn set_text_is_idempotent_and_normalizes_blanks() {
        let conn = catalog();
        let id = asset(&conn);
        let change = set_text(&conn, &[id], TextField::Author, Some("  崔总  ")).unwrap();
        assert_eq!(change.len(), 1);
        apply(&conn, &change).unwrap();
        assert_eq!(value::<Option<String>>(&conn, id, "author").as_deref(), Some("崔总"));
        // 同一个值再写一次：不产生 op（不占一步撤销）
        assert!(set_text(&conn, &[id], TextField::Author, Some("崔总  ")).unwrap().is_empty());
        // 空白 = 清空
        let clear = set_text(&conn, &[id], TextField::Author, Some("   ")).unwrap();
        apply(&conn, &clear).unwrap();
        assert_eq!(value::<Option<String>>(&conn, id, "author"), None);
    }

    #[test]
    fn fill_geo_only_fills_empty_fields_as_one_undo_step() {
        let conn = catalog();
        let empty = asset(&conn);
        let kept = asset(&conn);
        conn.execute("UPDATE assets SET country = '中国' WHERE id = ?1", [kept])
            .unwrap();

        let change = fill_geo(
            &conn,
            &[empty, kept],
            Some("中国"),
            Some("浙江省"),
            Some("杭州"),
        )
        .unwrap();
        // empty：三项都填；kept：国家已有值，只填省 + 市
        assert_eq!(change.len(), 5);
        assert_eq!(change.label, "按 GPS 填入地点");
        apply(&conn, &change).unwrap();
        assert_eq!(
            value::<Option<String>>(&conn, empty, "country").as_deref(),
            Some("中国")
        );
        assert_eq!(
            value::<Option<String>>(&conn, empty, "province_state").as_deref(),
            Some("浙江省")
        );
        assert_eq!(
            value::<Option<String>>(&conn, empty, "city").as_deref(),
            Some("杭州")
        );
        assert_eq!(
            value::<Option<String>>(&conn, kept, "province_state").as_deref(),
            Some("浙江省")
        );

        // 一次撤销把三项全部退回（不是三次）
        let undo = change.invert();
        apply(&conn, &undo).unwrap();
        assert_eq!(value::<Option<String>>(&conn, empty, "country"), None);
        assert_eq!(value::<Option<String>>(&conn, empty, "city"), None);
        // 三项都已经有值的资产：再填就是空补丁（不产生多余的撤销步）
        let full = asset(&conn);
        conn.execute(
            "UPDATE assets SET country = '中国', province_state = '浙江省', city = '杭州' WHERE id = ?1",
            [full],
        )
        .unwrap();
        assert!(
            fill_geo(&conn, &[full], Some("中国"), Some("江苏省"), Some("苏州"))
                .unwrap()
                .is_empty()
        );
        // 还有空字段的资产：会真的产生改动（不是恒空）
        assert!(
            fill_geo(&conn, &[kept], Some("中国"), Some("江苏省"), Some("苏州"))
                .unwrap()
                .len()
                == 2,
            "kept 只缺省与市"
        );
    }

    #[test]
    fn fill_geo_treats_blank_existing_values_as_empty_and_preserves_them_on_undo() {
        let conn = catalog();
        let id = asset(&conn);
        conn.execute("UPDATE assets SET country = '  ' WHERE id = ?1", [id])
            .unwrap();
        let change = fill_geo(&conn, &[id], Some("中国"), None, None).unwrap();
        assert_eq!(change.len(), 1, "空白国家应视为空字段");
        apply(&conn, &change).unwrap();
        assert_eq!(
            value::<Option<String>>(&conn, id, "country").as_deref(),
            Some("中国")
        );
        apply(&conn, &change.invert()).unwrap();
        assert_eq!(
            value::<Option<String>>(&conn, id, "country").as_deref(),
            Some("  "),
            "撤销要恢复原来的空白值，而不是变成 NULL"
        );
    }

    #[test]
    fn ops_report_which_asset_they_touch() {
        let op = Op::Rating {
            asset_id: 42,
            before: 0,
            after: 1,
        };
        assert_eq!(op.asset_id(), 42);
        assert!(op.respects_edit_lock());
        assert!(
            !Op::Lock {
                asset_id: 42,
                before: 0,
                after: 2
            }
            .respects_edit_lock(),
            "锁自己要能改"
        );
    }

    /// 十万级「全选」的读标记：一条 `IN` 塞不下（SQLite 变量上限 32766），
    /// 而且旧实现末尾用 `Vec::position` 逐个找回顺序，是 O(n²)。
    #[test]
    fn read_markings_chunks_past_the_sqlite_variable_limit() {
        let conn = catalog();
        let total = 40_000usize;
        let tx = conn.unchecked_transaction().unwrap();
        for _ in 0..total {
            tx.execute(
                "INSERT INTO assets (imported_at, updated_at, rating) VALUES (?1, ?1, 2)",
                [T0],
            )
            .unwrap();
        }
        tx.commit().unwrap();
        let ids: Vec<i64> = (1..=total as i64).collect();
        let found = read_markings(&conn, &ids).unwrap();
        assert_eq!(found.len(), total, "分块不能丢行");
        assert!(found.iter().all(|(id, m)| (1..=total as i64).contains(id) && m.rating == 2));

        // 入参顺序保持；查不到的 id 直接跳过
        let mut reversed = ids.clone();
        reversed.reverse();
        reversed.push(999_999);
        let found = read_markings(&conn, &reversed).unwrap();
        assert_eq!(found.len(), total);
        assert_eq!(found.first().unwrap().0, total as i64);
        assert_eq!(found.last().unwrap().0, 1);

        // 走 `read_markings` 的批量打标同样不再报错
        assert!(!set_rating(&conn, &ids, 3, "标 3 星").unwrap().ops.is_empty());
    }

    /// 批量上限是给外壳层用的常量；这里只钉住它确实存在且没被改成「不设限」。
    #[test]
    fn mark_batch_limit_is_a_real_cap() {
        const { assert!(MAX_MARK_BATCH > ID_CHUNK, "上限至少要能容纳一个分块") };
        const { assert!(MAX_MARK_BATCH <= 50_000, "再高就会占住 catalog 单写者") };
    }
}
