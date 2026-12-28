# 2026-12-28T23:44+08:00 — 收口编辑实时性剩余风险

按批准规格 `specs/全部提交-然后把未修复的风险打个spec给我-能处理的尽量处理-不要一直留尾巴下.md` 收口复审列出的 6 项风险。

## M0 提交当前改动

- `5b42a68 feat: 编辑几何 GPU 化与总览/胶片带同源派生`：提交前一轮全部代码、复审修复、旧规格、实施记录与验收账本。
- `0898c5b docs: 记录编辑实时性剩余风险规格`：本规格单独提交。

## 风险收口

- **几何 GPU 自动化测试**：`crates/raybend/src/render/gpu.rs` 新增 `gpu_geometry_matches_cpu_reference_across_cases_and_stages` 与 `gpu_geometry_fit_and_one_to_one_share_the_same_sampling`。覆盖 identity/居中裁切/偏移裁切/90°/23°/-17°+方形裁切、竖图/方图、普通+锐化、LUT+area+动态反差+锐化组合与 Fit/1:1 视口；无 wgpu 适配器时打印原因跳过。本机实际执行（有适配器），最大像素差 **1**。
- **派生编码取消检查点**：`developed_derivatives` 接收取消回调，在 master 准备前、overview JPEG 前、grid AVIF 前检查；working/legacy 调用方接入；新增立即取消/第二/第三检查点取消与正常派生测试。单次 384 AVIF 不可抢占登记到 `IMPERFECT.md` §7。
- **会话级派生 worker**：`develop_loop` 持有单条 `editor-derived` worker 与通道，latest-only 排空合并；渲染前后检查 meta 取消，结果仍走 `RenderCommand::Derived` 的 job/path 闸门。新增 `derived_lane_coalesces_to_latest_and_skips_cancelled` 回归（1、3 处理，2 被取代，已取消的 4 不发布）。
- **High NR 派生同源**：新增 `derived_spatial_plan` 纯函数与 `DerivedRecipe.prepared_spatial`；Working High 命中时派生改用 `high_preview` 全尺寸源 + 清空 6 个空间键 + `lens=None` + `prepared_spatial=true`，High 等待/失败/普通路径回退 Fast；Legacy High 命中时派生改用 `high_image` + `prepared_spatial=true`。`working_derivatives` 复用 `render_working_neutral_with_local_tone` 跳过空间阶段；legacy 派生跳过镜头/降噪阶段。新增 recipe 选择、working prepared 与 legacy prepared 输出对照测试。
- **跨 scope latest 取消**：保持 scope 隔离，新增 `prefix_supersede_preserves_shared_scope_waiters` 与 `old_and_new_latest_stacks_have_distinct_variants`；`IMPERFECT.md` §6 登记资源浪费口径，`develop.rs` 注释同步。
- **删除通用 overview 死路**：删除 `ImagePurpose::Overview`、`view_image` 的 overview 分派、`render_overview`、`profile_target` 的 Overview 臂与仅为其存在的测试；前端 `ImagePurpose` 移除 `"overview"`，保留 `SizeClass::Overview` 供派生 640 master。`rg` 自查无残留。

## 验证

- `pnpm test:rust`：workspace 全绿（desktop 218 passed / 3 ignored；新增测试通过）。
- `cargo test -p raybend gpu_geometry -- --nocapture`：2 passed，本机最大差 1。
- `pnpm typecheck && pnpm test`：1466 passed。
- `pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n`、`pnpm lint:rust`、`pnpm build` 全过。
- `pnpm debug:win && pnpm check:win` 通过（exe 2026-12-28T15:44:02Z，dist/worker 配套）。
- `git diff --check` 干净。

## 影响与边界

无 DB schema、XMP、profile、缓存格式、缩略图档位或新增 IPC 命令；`view_image` 不再接受 `"overview"`。R5/R6 仍按范围外保留在 `FUTURE.md`。真机手感与视觉验收仍归崔总。
