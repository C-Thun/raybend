# 2026-12-14T16:30+08:00 — 色轮右上角数值槽改为整轮重置按钮

崔总 2026-12-14 两点合并处理：色轮右上角的数字（电平值；拖动盘面时不变，只在电平条被碰过时跳 +2 之类）看起来莫名其妙，且色轮没有可发现的重置入口。方案：**删掉数值槽，换成整轮重置按钮**（DaVinci 同位置），点它把偏色（色相 + 饱和）与亮度（电平）一起归零。

**组件（`components/ui/ColorWheel.tsx`）**
- 上行由「轮名 + 数值槽」改为「轮名 + `IconButton`（`IconRefresh` 14px）」；行高 16 → 24（与 `--btn-h-sm` 的命中区一致）。
- 删除 `levelText` / `valueText` 与「拖动中改显 H/S」那套读数；H/S 仍由盘面准星与 `aria-valuetext` 表达。
- 新增 `dirty()`：饱和 ≠ 0 或电平 ≠ 0 才让按钮可点（色相在饱和为 0 时不影响画面，不单独算）；`props.disabled` 时也禁用。
- 按钮 → `onReset()`；双击轮心、键盘 Home/Delete 走的还是同一个入口（现在是整轮归位）；双击电平条把手仍是「只回亮度」（`onResetLevel`）。

**接线（`features/editor/wheels-panel.tsx`）**：`onReset` 由「色相 + 饱和」扩为「色相 + 饱和 + `resetParam(Level)`」，一次 `onConfirm`。

**文案**：`editor.wheels.reset` = 「重置这个色盘」/「Reset wheel」；删除已无用的 `editor.wheels.readout`（中英同步）。

**设计稿**：`design/editor.ptr` 的 `cFdk6`（四轮）+ `cWheelStates`（三态）—— 数值文本换成 `rotate-ccw` 图标（常态那个用 40% 透明度示意禁用），交互注记改写；`design/editor.md` §色盘的布局/交互段同步（含「命中 24×24、图标 14，画稿按 16 示意」）。

**验证**（headless + 假后端，先把 develop 栈设成 `liftSat 8 / liftLevel 12` 并选中照片）：
- 四个轮子各有一个 `aria-label="重置这个色盘"` 的按钮，行高 24，名称行里不再有数值；
- 阴影轮（sat 8 / level 12）按钮**可点**、中间调（中性）**禁用**；
- 点阴影轮的重置：`develop_commit` 调用 1 次，之后盘面 `aria-valuenow` 0、电平条把手 `aria-valuenow` 0、按钮变回禁用；
- 浅色主题截图确认启用态（深灰）与禁用态（淡）区分清楚。
- 闸门：`pnpm typecheck`、`pnpm test`（1452 通过）、`lint:colors/arch/i18n`、`pnpm build` 全绿。

**遗留**：真机手感（按钮大小/位置、悬停提示）由崔总目视；色盘整体观感与 DaVinci 的对照属人类判断。
