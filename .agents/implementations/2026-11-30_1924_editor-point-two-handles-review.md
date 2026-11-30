# 2026-11-30T19:24+08:00 — 双柄复审：修复多点命中、范围迁移与调试配置贯通

本轮是对 `specs/editor-point-two-handles.md` 已交付实现的第三方复审及修复，范围仅限双柄功能与画稿。

## 确认并修复的问题

1. **多控制点命中串点**：`area-markers.tsx` 的两个手柄 ref 原来放在组件级，后渲染的控制点会覆盖前面的引用，重叠命中可能选到别人的 core/delta。现在每个控制点持有自己的 handles 对象，重叠时按 `nearestHandleKind` 选择离指针中心最近者。
2. **迁移/调试宽值被默认上限破坏**：`AreaLayer::from_spec` 原来把 core 夹到默认 `CORE_MAX=600`，导致旧 tolerance=1000 迁移得到的 core=900 被改写，且越界/NaN 输入可能产生非法 delta。现在渲染侧只守结构约束：core 100..950、delta ≥50、core+delta ≤1000；先用夹后的 core 限制 delta。新增 Rust 单测与离屏「迁移极值 core=900/delta=100」。
3. **移动采样位或拖动一个手柄会顺带改另一个值**：前端原来每次 setAreaPoint 都整体夹取。现在只改 x/y 时保留原范围；近手柄用 `clampCoreValue`（delta 原样保留，到边界停 core），远手柄用 `clampDeltaValue`（core 原样保留，到边界停 delta）。迁移宽 core 不会被一次采样位移动或远手柄编辑夹回 600。
4. **调试面板六个范围值没有生效**：原实现虽然能编辑/保存，但创建与拖拽仍读死常量，IPC 也只有四个权重对。现在 `maskPointRange()` 接入落点初值与拖拽夹取；`MaskRuntimeConfig` 携带六个范围值到 `PointWeightDto` / `PointWeightConfig`；旧 DTO 缺六项回退 Rust 默认。`editor_mask_defaults` 返回完整默认值，旧后端缺字段时前端逐项回退。`deltaMax` 随 `core+delta≤1000` 收窄且不低于 deltaMin，面板显示同样夹取。
5. **规格要求的标记几何/1:1 拖拽测试缺失**：新增纯逻辑 `point-handle.ts` 统一几何、最近命中和单手柄夹取，配 4 组 node:test；store 增加迁移宽 core 回归。Rust 增加迁移范围与 DTO 六项默认值/覆盖测试。

## 验证证据

- `pnpm test:rust`：核心 **1676 passed / 11 ignored**；桌面 **207 passed / 3 ignored**；其它集成组全绿。
- `pnpm typecheck && pnpm test`：前端 **1438 passed / 0 failed**。
- `pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n`、`pnpm build`、`git diff --check`：通过。
- `cargo run -p raybend --example editor-offscreen`：新增迁移极值在内全部通过，最大差 **1/255**。
- `pnpm debug:win && pnpm check:win`：主程序、dist 与 worker 配套，worker 协议 v7；产物 `/mnt/c/rb-target/raybend/debug/raybend-desktop.exe`。

## pi-lens 报错核实

会话缓存中 MaskDebugDialog 的 12 条 TS 报错均是开发中间态：文案键当时未加、`updateRange` 类型当时未收敛。当前语言包键存在且 `pnpm typecheck` 实测 exit 0，因此是**过期报错，不是当前代码错误**。主动 LSP 探测仍返回 inconclusive（push-only server 不确认 clean，editor.rs 又超过 5000 行工具上限），报告不把它写成 LSP 零诊断，而以 tsc/cargo/test 的真实退出码为准。

## 剩余风险

多控制点真实指针命中、20px 抓取区手感、两段线视觉辨识度和旧照片迁移观感仍需 Windows 真机确认；纯逻辑测试与离屏对照不能替代实际 GUI E2E。未改数据库表结构、XMP 映射或取样算法。
