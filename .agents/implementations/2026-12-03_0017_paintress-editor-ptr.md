# 2026-12-03T00:17+08:00 — 色环改用 paintress 真环画法 + editor.ptr 画板排成紧凑矩阵

### 色环画法（paintress 0.11.0）

0.11 起 `ellipse` 支持 `innerRadius` / `startAngle` / `sweepAngle`，`fill` 支持 `{ type: "gradient", gradientType: "linear"|"radial"|"angular", rotation, colors }`；渲染器对「圆环 + 渐变」走的是 *div 背景放渐变 + CSS mask 挖洞*，不再是 SVG 路径（旧路径只吃纯色，会退化成实心盘）。

- `design/editor.ptr` 的 `wrChrome`：删掉 24 颗 `HueDot*`，换成**一颗 `wcRing`**：`innerRadius: 0.78` + `gradientType: "angular"`、`rotation: 90`（⇒ 红在 12 点、顺时针），13 个色标与实现里 `--wheel-ring` 的 `hsl(h 72% 52%)` 对齐。
- 四个 ref 实例（面板 2×2 + 三态稿）自动跟着变，不用逐个改。
- `design/editor.md` §3.13 与 `scrWheel` 的注记同步改写（写明「一颗 ellipse 画的色环」）。

### 画板排布

`design/editor.ptr` 从散落的 37 块板（画布 17380×6940）改成 **4 列紧凑矩阵**：按语义顺序做「最短列优先」堆叠，列距/行距 48，画布缩到 **7471×5554**，无重叠。`design/editor.md` 的帧表坐标同步更新（23 行）。

### 记忆

`.agents/memory/PAINTRESS.md` §4 补了「渐变」「圆环 / 弧 / 饼」两行字段，并新增 **§4.1 色环 / 圆弧只有一种画法**：给出现成 JSON、`rotation` 与 CSS `from …deg` 的换算、`innerRadius` 与 mask 的同一口径、以及仍会退化的三种写法（path 上放渐变、圆角 polygon 放渐变、圆环描边）。

## 结论：实现侧本来就是对的

`src/styles/tokens.css` 的 `--wheel-ring`（`conic-gradient(from 0deg, …)`）+ `--wheel-ring-mask`（`radial-gradient(closest-side, transparent 78%, …)`）与 paintress 现在生成的构造**是同一件事**（conic 从 12 点顺时针 + 78% 挖洞），`ColorWheel.tsx` 只是把这两个令牌套在 96px 的圆上。所以这轮**没有改任何产品代码**，只改了画稿、画稿说明与工具记忆。

## 验证

- `paintress_validate design/editor.ptr`：0 error（只剩既有的「Inter 未登记」warning）。
- 截图自检：`cFdk6`（面板）、`cWheelStates`（三态）、`scrWheel`（零件）、整张画布 —— 环是连续的、红在 12 点顺时针，矩阵无重叠。
- 代码侧未动：`pnpm typecheck` / `pnpm test` 与上一轮一致，无需重跑（本轮无 src 变更）。
