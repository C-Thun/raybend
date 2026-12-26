# 2026-12-26T18:04+08:00 — 相片桶与标签系统收口：逻辑缺口、界面问题与性能陷阱

按已批准的 `specs/相片桶与标签系统排摸报告-逻辑缺口-界面与性能问题.md` 实施 M1–M8。

## 改了什么

**M1 批量标记的硬错误与上限。** `marking::read_markings` 把全部 id 拼进一条 `IN (?,?,…)`，全选超 32766 张（SQLite `SQLITE_MAX_VARIABLE_NUMBER`）就报 "too many SQL variables"，三态控件与批量打标全废。现在按 `ID_CHUNK = 500` 分块，顺带把末尾用 `Vec::position` 还原顺序的 O(n²) 换成 `HashMap`；读侧的 `effective_ids` 逐张点查改成 `effective_ids_batch`。写侧在 `browse_mark` 入口加 `MAX_MARK_BATCH = 5000`（崔总按建议拍板）—— 不设上限的话，分块修掉报错之后同一件事会变成「占住 catalog 单写者十几秒」，那比报错更糟。

**M2 桶的数据层缺口。** `set_bucket_rules` 在规则组清空时同事务清掉 `photo_bucket_exclusions`（否则自动 → 普通 → 自动 往返后历史排除会永久挡住照片）；`rulesFromBrowseFilter` 产出的 `tagKeys` 先折叠（原来给显示名，与 `TagPickerMenu` 的折叠键对不上，显示名 ≠ 折叠名的词在规则弹窗里不被标记已选、再点一次会重复添加）；改名日志上限 200 → `MAX_TAG_TEXT_MIGRATIONS = 2000`，注释里写明「不给失配提示」的决策与理由。

**M3 「部分标签未载入」三件套。** 库打开时（`acquire_session`）跑一趟词典对齐：catalog 用到、app.db 里查不到的 tag id 按占位名 `未命名标签 #<id>` 补登记（`register_unnamed_tag`，撞名 / 满额返回可判定的结果而不是报错）。`effective_names` 不再因未对齐而 `Err` —— 导出与 sidecar 写出改为「跳过这一张并提示」，不再整批失败。满额时 AI / sidecar / 手动打标签 / 目录标签的新词一律落成 catalog 文字标签（`xmp::adopt` 的 legacy 关键词路径以前只挂成功的 id，跳过的词直接丢），只有用户主动新建（`tag_ensure`）继续拒绝。新增只读命令 `tag_unloaded`（用 `CatalogSessions::with_current`，**不挂载任何库**），前端在在线库集合变化时查一次并给 Toast，标签面板顶部常驻明细。

**M4 桶与标签面板的界面缺口。** 桶卡片菜单加「重命名相片桶」（内联 Dialog + Input，不新建组件文件）；`BrowseLeftColumnProps` 加 `onChanged`，目录标签改动后通知标签面板（目录标签不产生组织事件，必须显式通知）；tiles 控制条显示当前标签的显示名 / 桶名（原来只显示「标签」/「相片桶」）；组织视图的「按时间」从写死的 `false` 改成独立信号 + `organization-source` 的 `slices()`（复用 `lib/time-group.ts`，不写第二套分组）；桶选择器加搜索。

**M5 标签输入组件。** 目录标签弹窗改用 `TagPickerMenu`（`design/browse.md` §2.0 明确要求）+ 禁行图标（原来是 `{name} ×`，违反 §11.3）+ 写入途中不可关窗；标签弹窗输入时不再清空候选、改显示加载态（原来每敲一个字闪 0.6 秒「没有匹配的标签」）；单张摘掉纯手动标签后该行保留并标「待移除」（`tag-draft.ts` 的 `removing`，原来当场消失、无法反悔）；`TagPickerMenu` 打开聚焦搜索框、关闭清查询；标签面板搜索加防抖；桶卡片补 ↑↓；裸 `<input>` 统一换 `Input` 原语；满额「创建」行补原因文字；规则弹窗删掉最后一组时提示「停止自动收片、已有成员保留」；标签改名弹窗的错误只留内联（原来同时弹 Toast）；文件头注释按现状改写。

**M6 改名二次确认。** 流程抽到 `tag-rename-flow.ts`（`runRename`），界面只是薄壳：点「保存」先弹 `ConfirmDialog` 列清后果与「不可撤销」，取消 = 放弃本次改名；撞名仍走既有的合并确认。原则写进 `AGENTS.md` §2.31。

**M7 性能六项。** 规则预览改 `query::count_any`（一条 `SELECT count(*)`，原来逐组 `timeline(…, 0)` 把全部匹配行物化进内存只为算一个数）；`sync_legacy_terms` 的 6 个调用点收敛到带位点的 `sync_legacy_terms_if_stale`（`app_0013_tag_dictionary_epoch.sql` 的三个触发器 + `catalog_0025_tag_sync_state.sql`）；桶查询列拆出轻量版 `BucketRules` 给补扫 / 事件重放（原来每批都带按成员总数线性扫的计数子查询）；`valid_member_refs` 分块；新增 `organization_bucket_remove_many`（一次 IPC 一个事务，原来每张照片一次）；组织视图锚点同目录只定位不整库重载、跨目录加 250ms 防抖 + 代次取消。

## 与规格的偏离（已判断）

- 桶选择器搜索用 `Input` + 实时过滤，没有用规格里写的 `SuggestInput`：`SuggestInput` 的契约是「提交」（回车 / 失焦 / 选中候选才 `onCommit`），没有 `onInput`，当筛选框会在失焦时提交。理由记在 `.agents/memory/IMPERFECT.md` §4。
- 目录标签弹窗在 `TagPickerMenu` 之外**保留**了「新建标签」输入行：`TagPickerMenu` 只能挑已有词，而规格 §3.3 要求「从明确的设置标签动作创建则添加到该动作的目标」。

## 验证

- `pnpm test:rust`（= `cargo test --workspace`）：1721 + 212 + 7 + 4 + 2 + 2 + 1 passed / 0 failed。
- 模块增量：`... -p raybend marking` 33、`... organization` 19、`... tags` 61、`... photo_tags` 13、`... xmp` 79，全绿。
- 新增测试：`read_markings_chunks_past_the_sqlite_variable_limit`、`effective_ids_batch_matches_per_asset_queries`、`mark_batch_limit_is_a_real_cap`、`clearing_rules_drops_exclusions_so_a_later_auto_round_still_collects`、`text_migration_journal_keeps_only_the_latest_two_thousand`、`register_unnamed_tag_never_throws_on_collision_or_limit`、`unloaded_queries_report_terms_and_ids_missing_from_the_dictionary`、`legacy_missing_dictionary_is_reported_not_thrown_and_keyset_does_not_shift`、`count_any_matches_the_union_of_per_group_timelines`、`valid_member_refs_batches_across_chunk_boundaries`、`dictionary_sync_state_round_trips`、`dictionary_epoch_bumps_on_every_real_dictionary_change`；前端新增 `by-time slices follow the switch and fall back to flat order`、`a staged removal keeps its row so the user can see and undo it`、`rule tag keys are folded so the shared picker marks them selected`、以及 `tag-rename-flow.test.ts` 5 条。
- 前端：`pnpm typecheck`、`pnpm test` 1462 passed、`pnpm lint:colors` / `lint:arch` / `lint:i18n`、`pnpm build` 全过。
- **未做**：Windows 真机、真实图库、paintress 画稿帧（下一轮 review 补）。

## 文档

`AGENTS.md` §2.31 新增硬约束（重载操作且回退成本高的一律要提示拦截，优先不做回退）；`.agents/memory/LIMITS.md` 登记批量标记 5000、一条 `IN` 500 id、改名日志 2000；`.agents/memory/IMPERFECT.md` 新建（崔总要求，5 条）；`.agents/memory/REVIEW.md` §13 R8；`docs/pre-release-acceptance.md` §5.7–5.16。
