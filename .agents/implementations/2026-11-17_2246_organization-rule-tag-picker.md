# 2026-11-17T22:46+08:00 — 自动桶规则改用共享标签选择器（R7-05 收口，R7-04/06 判定不做）

崔总 2026-11-17 让「R7 部分自己判断，该做就做」。判断与落地如下。

## 判断

- **R7-05 该做 → 已落地。** 自动桶规则里的照片标签原来是自由文本输入，与 `specs/photo-organization.md` §6.2「标签选择器只有一套」不符，而且拼错一个词就等于规则永远不命中、还看不出来。
- **R7-04 不做。** 词典级删除会同时抹掉各库关联与 XMP 关键词，是破坏性动作；改名/合并已覆盖重命名与去重，「清理未使用标签」覆盖误建的词。要做也得先有撤销与确认设计。
- **R7-06 不做。** 标签面板的排序真相在 `app.db`（`use_count`），目录引用在 catalog；把目录引用混进同一个计数会毁掉「用过几张照片」的语义（与 R7-01 同一理由）。面板已有「最多显示 500 个标签；输入搜索可找更多」，搜索可直达。根治需要面板虚拟化 + 换排序口径，成本大于症状。

## 改动

- 抽出 `TagPickerMenu.tsx`：**全项目唯一**的「挑标签」界面（搜索框 + 已选置顶 + 一屏上限 + 多选不关菜单），触发器由调用方给。筛选与规则弹窗从此共用一份。
- `TagFilterMenu` 改为它的适配器（键 = tag id），自身只剩「接到筛选状态上」。
- `BucketDialog` 的「照片标签」换成 chip + 添加按钮：chip 显示词典里的写法（`ruleTagChips` 把折叠名还原成词典名，词典里没有的原样显示且可删），键仍是折叠名（与 `normalize_rules` 存储口径一致）。
- `tag-filter.ts` 新增通用 `filterChoices`，`filterTagMenu` 变成它的适配器（规则不变、原测试照旧）。
- i18n：新增 `org.addRuleTag` / `org.removeRuleTag`，删掉不再使用的 `org.tagsPlaceholder`。
- `design/browse.md` §2 规则弹窗那行补上「用与筛选同一个标签选择菜单」；`REVIEW.md` 更新 R7-04/05/06 的状态与理由。

## pi-lens 误报核对（崔总点名）

本轮与上一轮各出现一次**同类误报**：`TagRenameDialog` / `BucketDialog` 报「`tagRename.*` / `org.addRuleTag` 不在 MessageKey 联合里」。两次的实际情况都是：i18n 键写在同一轮稍后的 `zh-CN.ts` 改动里，`tsc --noEmit` 全绿，而 pi-lens 的**跨文件类型诊断没有随依赖文件失效**。用 `lens_diagnostics source=lsp scope=paths` 重新探测这两个文件后都是 0 diagnostics（confirmed clean）。结论：这两批报错是**陈旧缓存**，不是真错；以后遇到「只在 i18n 键上报错、tsc 却通过」先重探一次。
其余 pi-lens 提示（knip「TagPickerMenu 未使用」）也在文件接入后消失。

## 验证

- `pnpm typecheck` 通过；`pnpm test` 1433 passed（新增 `rule tag chips restore…` 1 条）；`pnpm lint:i18n` / `lint:colors` / `lint:arch` / `pnpm build` 全过。
- 本轮不含 Rust 改动，未重跑 `cargo test`（上一轮收口时全绿：1664 + 200 + …）。
- 未验：真机里 Ark 菜单嵌在 Dialog 内的浮层与点击（已写进 hint 让人点一次）。
