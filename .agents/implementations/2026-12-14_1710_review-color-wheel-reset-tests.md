# 2026-12-14T17:10+08:00 — 审查修复：色轮整轮重置补齐共用动作与回归测试

第三方审查后的本轮内修复：

1. **补齐可重复执行的单测**：新增 `src/features/editor/wheel-reset.ts`，把「色相 + 饱和 + 电平一起归零、随后只 confirm 一次」从 `wheels-panel.tsx` 抽成四种色轮共用的动作；新增 `wheel-reset.test.ts`，直接驱动真实 `EditorStore`，覆盖四个前缀、默认层与非默认层、负电平、其它轮子不受影响、默认层不被污染、每轮恰好一次 confirm。此前只有临时 headless 浏览器验证，没有仓库内回归测试。
2. **修正面板头部残留**：`wheels-panel.tsx` 的 ASCII 示意里「高光」一项还残留旧数值 `0`，改为重置图标。
3. **补齐命令体系取舍**：在 `specs/editor-color-grade.md` 写明单轮重置不进全局命令面板、不占全局热键（目标由具体轮子决定，与参数拉杆双击复位 / 曲线通道复位同类）；盘内 Home/Delete 与双击轮心保留。
4. **pi-lens 核对**：最终主 LSP 对本相关 6 个文件均 clean、0 diagnostics。此前 STOP 中的 `valueText` 未读与 `editor.wheels.reset` 类型错误是编辑中间态的真实错误，随后已分别删除旧函数、加入中英文 key，不是当前误报；辅助分析器的 inconclusive 也不是代码错误。

验证：`node --test --conditions=browser src/features/editor/wheel-reset.test.ts` 2/2 通过；`pnpm test` 1454/1454 通过；`pnpm typecheck`、`lint:i18n`、`lint:arch`、`lint:colors`、`pnpm build` 全绿；`git diff --check` 通过。设计稿 `design/editor.ptr` 的两块色轮画板共有 7 枚 rotate-ccw 图标（常态禁用态 0.4 透明度），与实现一致。

范围说明：未改动本轮之外的右列滚动、其它编辑器功能；`paintress validate design/editor.ptr` 仍有「Inter 字体未登记」warning，属本轮前已有设计系统登记问题，按硬范围约束只记录不处理。
