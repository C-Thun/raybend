# 2026-11-17T17:41+08:00 — 相片整理健康审计：标签 / 相片桶 / AI 对账与修缺陷（含标签改名、合并）

本轮按 `specs/photo-organization-audit.md` 做了代码层对账（**真机未验**），并把对账查出的缝当场修掉；同时按崔总 2026-11-17 的批注补上标签**改名 / 合并**。

## 1. 四项普查（命令原文，可在仓根复跑）

- 有效标签消费者：`rg -n "effective_photo_tags|effective_photo_tag_ids|effective_names|effective_ids" crates/raybend/src src-tauri/src --glob '!**/migrations/**'` → 导航（`tags::assets_with_tag`）、筛选（`query.rs:256/265/527`）、导出（`src-tauri/src/export.rs:496`→`:548` 写文件元数据）、自动桶（`filter_for_group`→`query`）、XMP 写回（`xmp/collect.rs:49`）、看图信息（`browse.rs:1230`）全部走同一投影；`asset_tags` 的直读只剩标记差量与 legacy 迁移。
- `use_count` 写入点：`rg -n "apply_delta|set_use_count|use_count" crates/raybend/src src-tauri/src` → 手动标记（`browse.rs:1251`）、AI 提交/失效（`photo_ai.rs:389`）；**目录标签与 XMP 采纳原本不在其中**（本轮修）。
- 建标签路径：`rg -n "ensure_tag\(|ensure_names_capped" crates/raybend/src src-tauri/src` → 标签弹窗、目录标签、AI、sidecar 四条，全部受 `MAX_TAGS` 约束。
- 用户入口：`rg -n "organization\.(buckets|tags)|ai\.(recognize|recognizeAgain|tasks|models)" src/features/commands/catalog.ts` → 左栏三入口 Alt+1/2/3，AI 四条命令 `defaultKey` 留空（有注释说明）。

## 2. 对账表（状态：有据 / 有据但视觉待真机 / 薄 / 缺）

| # | 规格条目 | 实现落点 | 覆盖测试 | 用户入口 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 1 | 文字身份与折叠去重 | `store/tags.rs::fold_name`、`ensure_tag` | `store::tags` 33 项 | 标签弹窗 | 有据 |
| 2 | 词典 5000 上限与满额反馈 | `tags.rs::MAX_TAGS`、`TagDialog` 满额态 | `tag_limit_blocks_new_names…` | 标签弹窗 | 有据 |
| 3 | 照片标签两类来源（manual/ai） | `photo_tags::edits`、catalog_0014/0015 | `store::photo_tags` 12 项 | 标签弹窗来源区 | 有据 |
| 4 | 目录标签只描述目录、不传播 | `organization::set_directory_tag` | `catalog_uid_and_directory_tags_do_not_inherit…` | 目录行悬停图标 | 有据 |
| 5 | legacy 数字 ID 映射 | `organization::sync_legacy_terms` | `legacy_photo_tag_text…`、本轮 `stale_legacy_id…` | — | 有据（本轮修） |
| 6 | 屏蔽盖住所有来源、手动添加解除 | `photo_tags::mask`、`photo_manual_unmask` 触发器 | `sources_merge_masks…` | 标签弹窗 | 有据 |
| 7 | 有效标签唯一口径 | `effective_photo_tags(_ids)` 视图 | `photo_tags` 多项 | — | 有据 |
| 8 | 满额清理不误删在用的词 | `tags::prune_unused_except` + `organization::referenced_tag_keys` | 本轮 `prune_unused_keeps_words…` | 标签弹窗满额 | 有据（本轮修） |
| 9 | 标签改名 / 合并 | `tags::rename_with_journal`、`organization::apply_tag_text` | 本轮 5 项 | 标签行铅笔 | 新增 |
| 10 | 三入口三选一 | toolsbar + `catalog.ts` Alt+1/2/3 | 前端 store 测试 | toolsbar left | 有据 |
| 11 | 切面板不换当前来源 | `BrowseWorkspace` 的 `organizationSelection` | — | — | 有据（真机待验） |
| 12 | 标签树搜索 / 标签→目录两级 | `OrganizationPanel`、`tag-filter.ts` | `tag-filter.test` | 标签面板 | 有据 |
| 13 | 标签找照片只筛直接标注 | `query.rs` tag 分支 | `navigation_numeric_filter…` | 点标签 | 有据 |
| 14 | 筛选 AND/OR 与多标签 | `filter.ts` + `query.rs` | `filter.test` | 筛选栏 | 有据 |
| 15 | 手动桶成员 / 锁定 / 暂停 / 删除 / 排除 | `organization.rs` 成员族 | 4 项 | 桶卡片菜单 | 有据 |
| 16 | 跨库成员身份（repo + uid） | `PhotoRef` / `photo_refs` | `stale_member…`、`batched_photo_refs…` | — | 有据 |
| 17 | 排序与「当前挂载 / 全部」计数 | `list_buckets` + `bucket-counts.ts` | `bucket-counts.test` | 桶面板 | 有据（视觉待验） |
| 18 | 规则 OR-of-AND、库范围、组数/值上限 | `normalize_rules` | `rule_groups_are_or_and…` | 规则弹窗 | 有据 |
| 19 | 规则读有效标签、目录标签不参与 | `filter_for_group` + query | 本轮 `auto_buckets_see_ai_tags…` | — | 有据 |
| 20 | 筛选转规则不静默丢条件 | `organization-rules.ts` | `organization-rules.test` | 桶动作菜单 | 有据 |
| 21 | 补扫 / 事件重放 / revision / 暂停 | `reconcile_scan_batch`、`reconcile_events_batch` | `scan_and_event_replay…`、本轮 `paused_bucket…` | — | 有据 |
| 22 | 规则编辑器标签输入 | `BucketDialog.tsx` 自由文本 | — | 规则弹窗 | **薄**（与 §6.2「标签选择器只有一套」不符，见 REVIEW R7-05） |
| 23 | 模型状态 / 安装 / 卸载 / 损坏 | `photo_ai.rs`、`ai/pack.rs` | `ai::pack` 3 项 | 设置→AI 标签 | 有据（真机待验） |
| 24 | 三种识别范围与冻结 | `ai/range.rs` | `ai` 各项 | 识别弹窗 | 有据 |
| 25 | 任务状态机（暂停/恢复/取消/重开） | `ai/jobs.rs::pause/resume/cancel/recover_paused` | 6 项 | AI 任务弹窗 | 有据 |
| 26 | 提交守卫（UID/版本/token） | `ai/session.rs::commit`、`photo_tags::commit_ai` | `concurrent…` | — | 有据 |
| 27 | 纠错 / 保留为手动 / 屏蔽 | `TagDialog`、`tag-draft.ts` | `tag-draft.test` | 标签弹窗 | 有据 |
| 28 | 无 AI 构建降级 | `aiBuildEnabled` / `aiCapability` | — | 设置 / 工具条 | 有据（真机待验） |
| 29 | XMP 往返（关键词 + `rb:tagState`） | `xmp/collect.rs`、`adopt.rs` | `xmp` 79 项 | — | 有据 |
| 30 | XMP 写入开关 | `sidecar.rs::write_enabled` | 2 项 | 设置 | 有据 |
| 31 | 效果 / 安装器 / 干净系统 | — | — | — | **未验**（崔总真机，REVIEW R7-07） |

## 3. 本轮修掉的缝（每条都有「修前会红」的测试思路）

1. **清理未使用标签会误删**：目录标签与 sidecar 采纳不增 `use_count`，而清理只看 `use_count = 0`。现在清理与计数都按各库「仍在引用的文字」过滤（照片来源 / 目录 / 禁止 / AI 词表），有库打不开就拒绝清理并说明。
2. **sidecar 采纳不记使用次数**：采纳后按有效集合差量补记（`projected_delta`），与手动标记同一套。
3. **词典清理后同名重建会「整词消失」**：catalog 里同名词的旧 `legacy_tag_id` 指向已删除的词典行；`sync_legacy_terms` 原来只在 NULL 时重指。现在无条件重指到当前词典 id，并补测试。
4. **改名 / 合并缺失**（崔总批注）：改名撞名时返回「冲突」，前端弹「是否合并」；取消不发第二次请求。合并会搬照片来源（保留 manual/ai 类型）、目录绑定、禁止、AI 词表、旧数字关联、AI 证据里的类别名，并把自动桶规则里的旧词改成新词（bump revision + 重扫）；受影响照片排 sidecar 重写。
5. **改名在半数库里只落一半**：app.db 记 `tag_text_migrations` 日志，能打开的库当场改，打不开的库在下次打开时重放；每个库用 `tag_text_applied` 记位点（避免旧日志改到后来重建的同名词）。

## 4. 取舍与限制（明确写出来，不藏）

- 「目录标签算已使用」实现为**永不被清理**，没有给 `use_count` 加一：那个计数只用于词典排序与满额清理，混入目录引用会让「用过几张照片」失真（REVIEW R7-01 有记）。
- 改名日志只保留最近 200 条；改名是低频动作，超出的旧记录按「幂等重放 + 位点」已不再需要。
- 大词改名会给每条关联产生组织事件（删旧行 + 插新行），随后由自动桶补扫消化；这是正确代价，但真机上会看到一段后台活动。
- 规则编辑器的标签输入仍是自由文本（R7-05）；修改控件超出本轮 D5「不改变界面结构」。新版弹窗没有出 `.ptr` 帧，`design/browse.md` §5.2.1 先写结构与文案，等崔总在真机认可后补帧。

## 5. 验证

- `pnpm test:rust`（= `cargo test --workspace`）：1664 passed / 0 failed（+ 各集成测试 200/4/2/…全绿）。
- 模块：`pnpm test:rust -p raybend organization` 16 passed、`... tags`、`... photo_tags` 12、`... xmp` 79。
- 前端：`pnpm typecheck`、`pnpm test` 1432 passed、`pnpm lint:colors` / `lint:arch` / `lint:i18n`、`pnpm build` 均通过。
- 新增测试：`stale_legacy_id_is_repointed…`、`tag_text_rename_moves_sources_and_rewrites_evidence`、`tag_text_merge_dedupes_sources…`、`bucket_rules_follow_a_renamed_tag…`、`auto_buckets_see_ai_tags_but_never_directory_tags`、`paused_bucket_waits_and_stale_scan_revisions_are_dropped`、`applied_marker_never_moves_backwards`、`prune_unused_keeps_words…`、`rename_with_journal_*`（2）。
- 文档同步：`docs/pre-release-acceptance.md` §5.2.1/5.2.2、`design/browse.md` §5.2.1、`.agents/memory/REVIEW.md` R7。
- **未做**：Windows 真机、真实图库、AI 效果、安装器（按 D7 与崔总批注，归真机验收）。

## 6. 复用、新增组件与命令位

- 复用：`Dialog`（唯一的 Ark 三件套实现）、`Button`、`Input`、`TreeNode.trailing`、`tagRename` 走既有 `call` 通道、结果提示走 `onNotice`（Toast）。没有另造弹窗几何、图标按钮或对话框外壳。
- **新增组件 1 个：`src/features/browse/TagRenameDialog.tsx`**。为什么不能复用：`TagDialog` 是「照片的标签草稿」（增删/来源/屏蔽），`BucketDialog` 是「桶规则编辑」，`ConfirmDialog` 只有一句确认 —— 都没有「输入新名字 + 撞名后切换成合并确认」这个两段式流程。它只是既有原语的组合，不含自己的几何。
- 命令位：改名 / 合并是**对当前标签对象的动作**（与「重命名相片桶」同类），入口在标签行，不占全局命令、不设默认热键；这与 `AGENTS.md` §2.15 的「用户可触发功能登记进命令体系」不冲突——低频、有明确对象、没有适用场景的全局语义，登记在实施记录里即为此项决定。
