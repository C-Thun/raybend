# 2026-12-26T18:51+08:00 — 相片整理收口评审修正：库对齐、批量移出与提示细节

作为第三方评审，只检查并修正本轮 `specs/相片桶与标签系统排摸报告-逻辑缺口-界面与性能问题.md` 的改动。

确认并修复：
1. `align_dictionary` 原来只在发现 app.db 缺失的 tag id 时才做投影；如果 id 已在词典、但搬来的 catalog 尚无 `tag_terms`，会提前返回。现在库打开时总会经过带位点的投影检查，词典未变仍只做轻量读取。
2. 批量移出桶的宽松引用解析原来吞掉所有错误并逐张重试，把库打不开误判成每张失效，且可能造成 N 次租库。新增 `organization::existing_photo_refs`，一次 catalog 租约内跳过真正不存在的资产；库级错误直接返回。
3. 根层未载入探测增加代次，迟到响应不能覆盖新挂载集合；无在线库时复位提示键。
4. 桶改名原名未变时禁用保存；补齐标签搜索与桶改名的 label 关联及键盘可聚焦标记。
5. 删除规则提示不再把 `**` 当正文显示；未载入样例标点改为语言包占位，英文界面不再出现中文顿号/冒号。
6. 清理本轮引入的未使用 API 与格式问题。

新增/扩展回归：`removing_many_members_is_one_idempotent_batch_and_excludes_each_auto_member`；`batched_photo_refs_keep_uid_identity_and_reject_missing_assets` 现在同时验证宽松解析只跳过失效资产。

验证：`cargo check --workspace`、`pnpm typecheck`、`pnpm test:rust`（1722 + 215 + 7 + 4 + 2 + 2 passed，0 failed）、`pnpm test`（1462 passed）、`pnpm lint:i18n`、`pnpm lint:colors`、`pnpm lint:arch`、`pnpm build`、`git diff --check` 全通过。未做 Windows 真机与真实大库性能验收。
