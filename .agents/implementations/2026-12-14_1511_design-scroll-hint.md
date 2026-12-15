# 2026-12-14T15:11+08:00 — 设计稿：二级滚动（hint）—— 无滚动条 + 边缘淡出 + 三角提示

按崔总 2026-12-09 的口径新建画稿 `design/scroll-hint.ptr`（board `1SZEJ`）+ 说明 `design/scroll-hint.md`，把「滚动条只有一级」定成可实现的规格：

- **判据**：滚动区的祖先链上还有滚动区 → 二级 → hint；同级并列（导入左列库列表/目录树、导出右列预设/设置、编辑左列上面板/底部信息）仍各保留细滚动条；弹窗内列表不动。
- **hint 三件套**：无滚动条（`.scrollbar-none`，不占槽）、上/下缘 10px `mask` 淡出（只在能滚的方向出现）、8×5 三角（`fg-3`，水平居中压在淡出带里，滚到头即消失）。
- **实现约定**：扩展现有 `ScrollBox`，新增 `bar="hint"`，默认 `auto` 行为不变；二级不再叠 `scroll-y-reserved`。
- **目前唯一落点**：浏览右栏拍摄信息块（`[data-browse-exif-scroll]`）。左列不参与本批（列宽可调）。

同步：`design/browse.md` §2.4 标注拍摄信息块为二级滚动；`design/editor.md` 把色盘页签的「268px 内容区」更新为 286px（右列 304 − 6 − 2 − 10，与「宽度 +10%、padding 不动」的定案一致）；`design/__preset.ptr` 注册 `Noto Sans SC` 字体（本机用 Droid Sans Fallback 代打），避免新稿文字靠默认字体兜底。

验证：`paintress validate design/scroll-hint.ptr` → errors 0 / warnings 0；单板截图 `--board 1SZEJ --scale 1`（1240×820）目检四态、几何、一级/二级对比均成立；画稿高亮已 `clear_changes`。

遗留：应用代码未动（按设计稿先行的纪律，等定案后实施：`--panel-w-right` 304/316、`ColorWheel` 去掉误用的 `fade-x-end-fit`、`ScrollBox bar="hint"`、导出滚动区补 `scroll-y-reserved`/`overflow-x-hidden`）。
