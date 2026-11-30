# SPEC: 控制点双柄——100% 范围与过渡差值分开控制

## Context

现在一个控制点只有**一个** `tolerance`（100..1000）：它同时决定「100% 满强度区间」和「从 100% 衰减到 0% 的过渡宽度」，两条轨迹由 `PointWeightConfig` 的 8 个端点按同一个插值参数给出。结果是想收紧渐变就必须连满强度区一起收，想扩大满强度区就必须连过渡一起扩——两件事被绑在同一根线上。

调试面板因此也只能调「容差 100 时 / 容差 1000 时」两套端点，操作者手上没有「过渡区该有多宽」这个旋钮。画布上那枚 9px 的 handle 在密集控制点里也不容易点中，且线与 handle 只有一种粗细，读不出「这一段是满强度、那一段是渐变」。

## Goal

控制点在画布上有两个手柄：靠近采样点的是 **100% 范围**，远的是 **过渡终点**，两者可以独立拖动；操作者能直接决定满强度区多大、渐变带多宽，而不必让两者同步缩放。旧照片打开后画面只有可解释的轻微变化，不会跳变。

## Scope

包含：控制点的数据形状（`core` + `delta`）、旧数据迁移、`PointWeightConfig` 的求值入口、GPU uniform 与着色器、画布标记（两个手柄、两段线、尺寸与拖拽规则）、调试面板的旋钮改造、对应单测与离屏对照、设计稿与文档同步。

不包含：取样逻辑本身（**7×7 小窗逐通道中位数保持不动**）、种子语义与「重新取样」入口、控制点的空间性（仍然没有空间项、仍然不画范围圆）、每轴独立手柄、权重公式（两段式 band × smoothstep 相乘）、XMP 字段增删、DB 表结构、预设捕获 area 的既有决定。

## Decisions

- D1：两个手柄的数值**沿用 `100..1000` 容差单位**；`core` = 100% 范围，`delta` = 过渡差值，`end = core + delta`（崔总 2026-11-28）。
- D2：`PointWeightConfig` 的 8 个端点**保留为物理映射**：`core` 走 `pos(core)`、`end` 走 `pos(end)`，两处各查各自的端点对；端点值仍在调试面板里可调。
- D3：亮度轴与色相轴**继续共用同一对数值**，界面上就是两个点（不做每轴独立）。
- D4：旧数据迁移**保住远点**：`end = 旧 tolerance`，`core = end − delta 初始值`；外边界不动，命中区略收窄（崔总 2026-11-28）。
- D5：`end` 永远 `≤ TOLERANCE_MAX (1000)`，`core ≥ TOLERANCE_MIN (100)`，`delta ≥ DELTA_MIN`；这三条由写入边界保证，不靠求值时兜底。
- D6：拖近点 = 只改 `core`，`delta` 不变（远点跟随）；拖远点 = 只改 `delta`，`core` 不动。
- D7：handle 直径 **9 → 13px**，两个手柄同尺寸；第一段线（圆片→近点）白线 **1.2 → 3.2px**、勾边 **2.6 → 4.6px**，第二段（近点→远点）保持原样（崔总 2026-11-28）。
- D8：读数只在拖动时出现，近点显示 `100%：<core>`，远点显示 `过渡：+<delta>（到 <end>）`；文案走语言包。
- D9：CPU 负责把 `core` / `end` 换算成两个插值位置并写进 uniform，WGSL 只做 `mix`，不再自己算 `(tolerance−100)/900`——映射只有一份。

## Approach

**数据形状**：`AreaKind::Point` 的 `tolerance` 拆成 `core` 与 `delta` 两个 `f32`，都在 `100..1000` 单位里。`end` 不落库，读的时候算 `core + delta`，避免三个数互相对不上。

**求值**：`PointWeightConfig::luma_band` / `chroma_band` 从「按一个位置插值 core 与 end」改成「按两个位置分别插值」，`Band` 结构不变。`point_weight_with` 的入参从 `tolerance` 换成 `(core, end)`，调用点只有 `pipeline.rs::AreaWeight` 与 GPU 描述生成。

**GPU**：每层 uniform 第 3 个 vec4 现在是「色度 x/y + 容差 z」，`w` 空着；改成 `z` = `core position`、`w` = `end position`，容差不再上 GPU。`area_weight` 直接 `mix` 这两组端点，不再自己算 `(tolerance−100)/900`。这条改动同时消除了一处早已存在的「CPU 与 GPU 各算一遍 position」的重复。

**拖拽**：像素↔数值仍用现有比例 `(1000−100)/(lineMax−lineMin)`，所以两个手柄在同一把尺子上，间距像素 = `delta` 的像素，1:1 跟手不变。拖近点时把 `core` 夹在 `[CORE_MIN, min(CORE_MAX, 1000 − delta)]`，于是 `end` 不会越界、`delta` 不变；拖远点时 `delta = value(指针) − core`，夹在 `[DELTA_MIN, min(DELTA_MAX, 1000 − core)]`。

**绘制**：一条水平线，仍是「左半点向右、右半点向左」。圆片→近点用加粗那一段，近点→远点用细段，两段共享端点所以看起来是一条线由粗变细。名字仍贴在圆片端、线之上（不变）。

**命中**：手柄视觉直径 13px，**抓取区 20px**（不可见的外扩，专治「点不中」）；两者中心距离小于 8px 时按「离指针中心更近」判定，不按绘制顺序。视觉上再把近点位置夹到 `farPx − 10` 以内，保证永不重叠到点不中。

**调试面板**：行从「4 组端点 + 线长」变成「`core` 最小/最大/初始、`delta` 最小/最大/初始、线长」，端点 8 个值保留在下方作物理映射。`delta` 的实际上限按 `min(DELTA_MAX, 1000 − core)` 夹取，面板显示夹取后的值，避免配出一个存不进去的组合。`maskDebug` 载荷新增 6 个数，缺省时 Rust 用自己的默认值，生产构建仍完全接触不到。

## Data & contracts

```text
AreaKind::Point { x, y, seed, core, delta }        // end = core + delta，不落库
CORE_MIN = 100, CORE_MAX = 600, CORE_DEFAULT = 300
DELTA_MIN = 50, DELTA_MAX = 500, DELTA_DEFAULT = 100
约束：core ∈ [CORE_MIN, CORE_MAX]，delta ∈ [DELTA_MIN, DELTA_MAX]，core + delta ≤ 1000
```

**旧数据迁移（读时折算，不改库）**：读到只有 `tolerance` 的层时，`end = tolerance`，`core = max(CORE_MIN, end − DELTA_DEFAULT)`，`delta = end − core`；若 `delta < DELTA_MIN`（即 `tolerance` 贴近 100），则 `delta = DELTA_MIN`、`core = CORE_MIN`、`end = 150`。规则只在 `to_spec` 一处实现，DB、定稿、侧车读到的旧形状都走它。

**指纹与版本**：`DevelopStack::signature()` 对**旧形状的层**继续输出 `pt{x},{y},{tolerance}`，对新形状输出 `pt{x},{y},{core}+{delta}`；`profile_schema_version()` 在栈里出现新形状时返回 4、否则仍是 3。这样已存在的定稿（自带旧形状快照）版本与指纹都不变，不会在 `issues::load` 被「配置指纹不一致」拒掉。

**XMP**：`rb:profileJson` 原样携带新字段，`crs:` 侧不新增也不删除映射（`tolerance` 从来没有映射过去）；`specs/xmp-sidecar.md` §5.1 补一句「area 的 `core`/`delta` 只在 `rb:` 里」，不改 `packet.rs`。

**DTO**：`src/api/editor.ts` 的 point 分支把 `tolerance` 换成 `core` / `delta`；`src/api/dto-contract.json` 与 `dto-contract.test.ts` 同步；前端 store 的 `setAreaPoint` 接受 `{core?, delta?}` 并在 store 内夹取。

## Files

- `crates/raybend/src/develop/areas.rs`：`AreaSpec` / `AreaLayer` 的字段、`PointWeightConfig` 两位置求值、`point_weight*`、`TOLERANCE_*` 与新增 `CORE_*` / `DELTA_*` 常量。
- `crates/raybend/src/develop/pipeline.rs`：`AreaWeight::Point` 携带 `(core, end)`；GPU 描述写两个位置；`gpu_area_layers` 的复用键改用新字段。
- `crates/raybend/src/render/spike.wgsl`：`area_weight` 直接用两个位置做 `mix`，删掉 `(tolerance−100)/900`。
- `crates/raybend/src/store/develop.rs`：`AreaKind::Point` 字段、`to_spec` 迁移、`validate` 的三条约束、`signature` 与 `profile_schema_version` 分支、既有测试更新。
- `src-tauri/src/editor.rs`：`PointWeightDto` 增 6 个范围值，转成 `PointWeightConfig`。
- `src-tauri/src/develop.rs`：取样路径构造 `LayerStack` 时跟着新字段走（取样算法不动）。
- `src/api/editor.ts` / `src/api/dto-contract.json` / `src/api/dto-contract.test.ts`：DTO 形状。
- `src/features/editor/store.ts`：`placePointArea` 的初始值、`setAreaPoint` 的夹取、旧 `0..1` 容差折算到 `(core, delta)`。
- `src/features/editor/area-markers.tsx`：两个手柄、两段线、13px、拖拽规则、读数、命中判定。
- `src/features/editor/params.ts` 与 `src/lib/mask-debug.ts` / `src/dev/MaskDebugDialog.tsx` / i18n：范围旋钮与文案。
- `design/editor.ptr` + `design/editor.md`（`xjwv9` 帧）：两个手柄、两段线的新画法（**先改稿再改码**）。
- `specs/editor-area.md` §3.3 / §5.3 / §5.4、`specs/xmp-sidecar.md` §5.1：口径同步。

## Milestones

**M1 — 数据与迁移**：`core` / `delta` 落库、读时迁移、三条约束、指纹与 schema 版本分支、既有单测改写。
验收：旧形状的栈指纹与版本逐字节不变；新形状 `end>1000` 被拒；`tolerance=100` 的极端旧数据迁移后 `core=100,delta=50,end=150`。

**M2 — 求值与 GPU**：`PointWeightConfig` 双位置、`AreaWeight` 新入参、uniform 两个位置、WGSL 简化、描述复用键。
验收：`core` 固定时 `end` 单增权重不增、`delta` 固定时 `core` 单增满强度区不缩；离屏 CPU/GPU 三组组合 ≤1/255（含 `end=1000` 的极宽过渡）。

**M3 — 标记与交互**：13px 双柄、两段线、拖拽两条规则、读数、命中与最小间距。
验收：拖近点 `delta` 与远点像素距离不变；拖远点 `core` 不变；两点永不重叠到点不中；一次拖动只落一步撤销。

**M4 — 面板、画稿与质量门**：调试面板旋钮、设计稿更新、文档同步、全量质量门。
验收：面板能改 6 个范围值并立刻重出帧；`pnpm test:rust`、`pnpm typecheck && pnpm test`、三条 lint、`pnpm build`、`pnpm debug:win && pnpm check:win` 全绿。

## Verification

单测至少覆盖：迁移公式（含 `tolerance` 贴下限）、三条约束的拒绝路径、`signature` 新旧分支、`profile_schema_version` 切换、`Band` 在两位置下的单调性、拖拽不变量（`delta` 跟随 / `core` 不动）、像素↔数值换算的 1:1。

离屏对照用 `cargo run -p raybend --example editor-offscreen` 增加「紧凑 / 默认 / 极宽」三组 `(core, delta)`，其余既有场景（1/3/32 层、LUT、独立通道曲线、设备恢复）必须继续通过。

前端用 `pnpm test` 覆盖 store 夹取与标记几何；`pnpm lint:i18n` 保证读数文案进语言包。

Windows 真机由崔总验收：24MP RAW 建 3 个控制点，分别拖两个手柄看满强度区与渐变带是否独立；打开一张旧照片确认迁移后的画面变化可接受。

## Risks

1. **已存在的定稿被指纹/版本拒绝**：缓解是「旧形状输出旧指纹、旧版本」，并用一张旧快照做回归；新形状才升 v4。
2. **CPU 与 GPU 的映射再次漂移**：缓解是把 position 的计算收敛到 CPU 一处，着色器只 `mix`，离屏矩阵覆盖极端值。
3. **两个手柄重叠导致点不中**：缓解是最近中心命中 + 视觉最小间距 10px；`DELTA_MIN=50` 在默认线长下已经留出约 16px。
4. **用户把远点误解成空间半径**：读数文案用「100% / 过渡」而不是半径词，且继续不画范围圆（既有决定）。

## Open questions

无。数值单位、迁移方向、手柄与线宽尺寸、双轴共用四点已由崔总 2026-11-28 拍板；默认值（`CORE_DEFAULT=300`、`DELTA_DEFAULT=100`）在面板里可调，若真机手感不同只改常量。
