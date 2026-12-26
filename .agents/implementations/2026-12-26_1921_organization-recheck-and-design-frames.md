# 2026-12-26T19:21+08:00 — 组织与标签收尾复查修复并补齐设计稿帧

对上一轮（相片桶 / 标签系统 M1–M8 与评审修复）做收尾复查，补掉遗漏与回归风险，并补齐本轮新增界面的 paintress 设计稿帧。

## 复查修复
- **`align_dictionary` 跑得过频**：`src-tauri/src/browse.rs::acquire_session` 原先每次 `lease` 都做全表投影检查。改为 acquire 前后比对字典代次，只有代次变化（即开了新会话 / 别的库改过词典）才调 `crate::tags::align_dictionary`。
- **`tag_unloaded` 探测不到未打开的库**：`src-tauri/src/tags.rs` 从 `sessions.with_current` 改为逐库走 `state.with_catalog`（会按需开会话并触发词典对齐）；离线 / 卸载的库跳过，不报错也不计入未载入。
- **桶重名报错**：`crates/raybend/src/store/organization.rs` 的 `insert_bucket_tx` 与 `rename_bucket` 增加 `name_folded` 唯一性检查，返回可读错误「已存在同名相片桶：{name}」（改回自己原名放行）。补测试 `bucket_names_stay_unique_and_report_a_readable_error`。
- **桶改名弹窗报错落在弹窗外**：`src/features/browse/OrganizationPanel.tsx` 新增 `renameBucketError`，catch 改写入弹窗内 `role="alert"` 危险色段落，输入时清空；不再把错误送进背后的网格 Toast。
- **i18n 批量标签提示过时**：`browse.tagsBatchHint`（zh/en）改为指向新交互「批量只能添加 —— 想移除请切回单张，点标签名字后选「移除手动来源」」。
- **补 XMP 侧两个边界测试**：`xmp::collect::tests::collect_skips_unnamed_numeric_tags_until_the_dictionary_aligns`、`xmp::adopt::tests::keywords_without_a_dictionary_entry_still_land_as_text`（满额词典时关键词按文字落库，不挂数字关联）。

## 设计稿帧（paintress 0.11.0 CLI；已备份后修改）
- `design/browse.ptr` 新增顶层帧：
  - `Components / 标签改名与确认`（`TgRename`）：改名输入 / 二次确认（列清后果 + 不可撤销）/ 撞名合并三列。
  - `Components / 相片桶改名`（`BucketRename`）：默认输入 + 撞名或失败内联报错两列。
  - `Components / 目录标签弹窗`（`DirTags`）：禁行图标移除 chips、从词典选择（同一个 `TagPickerMenu`）、新建输入行。
- 更新 `Components / 标签弹窗`（`o4M2cF`）：去掉 chip 上的叉号，改为来源文字；单张列新增「待移除」chip 与说明行；批量提示与满额态新建禁用原因文案同步。
- `Shell / Browse / 标签`（`VHLxI`）插入「有 N 个标签未载入词典」提示行（`TagUnloadedHint`）。
- 在 `design/__preset.ptr` 登记 `Inter` 字体（system / sans-serif，preview DejaVu Sans），`paintress validate` 与 `paintress audit` 均为 0 error / 0 warning / 0 finding。
- `design/browse.md` 同步帧清单与 §5.2 / §5.2.1 / 新增 §5.2.2。
- 注意：paintress 首次写 `design/browse.ptr` 重排了键序，产生较大格式 diff（语义不变）。

## 验证
- `pnpm test:rust`：1725 + 212 + 7 + 4 + 2 + 2 passed（全 workspace）。
- `pnpm test`：1462 passed；`pnpm typecheck`、`pnpm build`、`pnpm lint:i18n` / `lint:colors` / `lint:arch`、`git diff --check` 全过。
- `paintress validate` / `audit`：0 error / 0 warning / 0 findings；截图自检 `o4M2cF`、`TgRename`、`BucketRename`、`DirTags`、`VHLxI`。

## 遗留
- 命令级端到端测试（满额 / 库离线 / 部分失效 / 导出跳过）与 `tag_unloaded` 失败库区分仍按评审记录留待后续；真机与大库验收由崔总执行（`docs/pre-release-acceptance.md` §5.7–5.16）。
