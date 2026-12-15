# 2026-12-14T15:57+08:00 — 右列 +10% 与一级/二级滚动（hint）落地

按 `specs/ui-workspace-right-width.md` 落地（崔总 2026-12-09 定案，画稿 `design/scroll-hint.ptr` board `1SZEJ`）。

**宽度**：`--panel-w-right` 276/288 → **304/316**（宽松仍 = 紧凑 + 12）；`--panel-pad` / `--panel-pad-scroll` 一个不动，+28px 全进内容 —— 两档内容宽都从 258 → **286**（`304 − 6 − 2 − 10`）。

**editor 横向滚动条根因**：`ColorWheel` 轮名 span 同时用了 `flex-1` 与 `fade-x-end-fit`；后者是给「内容宽度盒子」的补偿（`padding-right:20px` + `margin-right:-20px`），叠在 `flex-1` 上让 border box 比槽位宽 8.22px，被右栏纵向滚动容器算进 `scrollWidth`（色盘页签 266 > 258）。去掉 `-fit` 后 266 → 258；另给 `.scroll-y-reserved` 统一加 `overflow-x: hidden` 作结构性兜底（`ScrollBox axis="both"` 拆到新的 `.scroll-both`）。

**一级/二级滚动**：`ScrollBox` 新增 `bar="hint"`（默认 `auto` 行为不变）—— 无条、不占槽、`scrollbar-width: none`；能滚的方向 10px `mask` 淡出（淡内容不盖底色）；8×5 三角用 `fg-accent`（辅色；深色 #F0B033 / 浅色 #8F5C00），居中压在淡出带里，滚到顶/底对应一侧消失。`data-scroll-edge` 挂在包装层，三角是滚动层的兄弟（不会被 mask 吃掉）；scroll / ResizeObserver / MutationObserver 三路合并到一帧。落点：浏览右栏拍摄信息块（`[data-browse-exif-scroll]`）。

**占宽统一**：导入 / 导出右列把横向 padding 从 aside 归到子块（滚动区 `pl-panel-pad / pr-panel-pad-scroll`，固定块 `px-panel-pad`），导出的两处 `overflow-auto` 改 `scroll-y-reserved + overflow-x-hidden` —— 四个 flow 右列内容宽现在都是 286，滚动条出现/消失不抽动。

**验证**（headless Chromium + 假后端，`pnpm dev`）：import/browse/editor/export 右列均 304、无横向溢出；浏览信息面板 cw 294 → 内容 286；导入库列表 ScrollBox clientWidth 286；编辑右栏七个页签逐个量 `[data-editor-param-scroll]` 都是 **286/286**（色盘从 266 修回）；hint 块滚到顶/中/底时 `data-scroll-edge` 依次 `bottom → both → top`，三角 opacity `0/1 → 1/1 → 1/0`，`scrollbar-width: none`。闸门：`pnpm typecheck`、`pnpm test`（1452 通过）、`pnpm lint:colors`、`lint:arch`、`lint:i18n`、`pnpm build` 全绿；`pnpm smoke:ui` problems 为空（新增「编辑右栏逐页签不许横向溢出 + 必须 overflow-x: hidden」断言；顺手把冒烟里过时的 `data-editor-swatch` 选择器更正为 `data-editor-wheels`，该断言自四路调色落地后一直红）。

**文档**：`design/scroll-hint.md`（规格）、`design/browse.md` §2.4、`design/editor.md`（286px）、`DESIGN.md` 新增 §8.9.1 与沿革、`AGENTS.md` §12 / `COMPONENTS.md` 的 ScrollBox 条目、`specs/ui-workspace-right-width.md`、`layout-prefs.ts` / `panels.tsx` / `tokens.css` / `fade.css` 的过时注释。

**遗留**：真机视觉、Windows/WebView2 的 thin 滚动条实宽、以及 hint 三角的实际观感由崔总确认（单元/冒烟只到 DOM 与几何）。
