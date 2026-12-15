# 2026-12-14T23:13+08:00 — 评审修复总览编辑源选择与内嵌快路失效

第三方复核本轮「编辑总览缩图 + 浮层 z 阶梯」改动时发现并直接修复了四个轮内问题：

1. **自动 V2 色彩合成抢跑内嵌快路**：`render_file_impl` 原来在 RAW 分支之前调用 `effective_color_or_frozen`，RAW 能解析相机矩阵时会进入 `decode_working_source` 的全尺寸 f32 解码，`should_use_embedded_preview` 实际不会执行。新增 `should_resolve_working_color(size, edit)`：Overview 没有冻结色彩时不自动合成 V2，继续走 8bit 准线性快路；已冻结 V2 色彩的栈仍走完整 V2，避免 legacy 明确拒绝或错误解释相机矩阵。
2. **小内嵌图被强制当成果**：Overview 原来用 `DecodeSpec::embedded_preview`（`embedded_only = true`），`pick_embedded` 在该模式下不执行 75% 尺寸下限，160×120 内嵌图也会直接返回。新增 `embedded_fast_spec`：Overview 改用 `DecodeSpec::thumb`，有够大的内嵌图就用，不够大则 worker 真解码兜底；Grid 的强制内嵌口径不变。
3. **渲染源路径错误**：`render_overview` 原来直接把调用方的展示路径传给渲染器；JPG+RAW 资产在 RAW 编辑时会把 RAW 编辑栈套到 SOOC JPG 上。现在通过 `develop::source_path_of(app, asset, stack.source_base)` 选真实编辑源，并保留 `EditBase::of_file` 一致性检查。
4. **当前 issue 选择被忽略**：未编辑 SOOC 的栈默认 `source_base = Raw`，直接读它会选错边。扩展既有 `profile_target` 支持 Overview，复用 SOOC / RAW / Latest 的栈与基准解析，不另写一套规则。

补测试：

- `thumbnail::render` 新增 `overview_skips_automatic_v2_but_keeps_frozen_v2`，并在内嵌判据测试里钉住 Overview 的 `embedded_only = false` 与 Grid 的强制内嵌不变。
- `thumbs::tests` 新增 `overview_targets_follow_the_current_issue_choice`。
- 新增源码契约测试 `overview_dispatch_bypasses_caches_and_uses_the_edit_source`：断言 `view_image` 在通用 `cached_image` 前分派 Overview，`render_overview` 不出现 FullCache / library_thumbs / SourcesMemory / cached_image 调用，并把选出的 `source` 真的传给渲染器。这是对规格「零共享缓存读写要有断言」的补齐。

验证：

- `pnpm test:rust`：主库 1710 passed / 0 failed，desktop 212 passed / 0 failed，其余目标全绿。
- `pnpm typecheck` 通过；`pnpm test` 1454 passed / 0 failed。
- `node scripts/ui-smoke.mjs`：problems 为空（z 阶梯命中用例继续通过）。

剩余边界：已冻结 V2 色彩的总览为了正确性仍走完整 V2 解码，不承诺普通内嵌路径的 200ms 预算；Windows 真机 RAW 延迟仍需按 `[view] ← overview … Nms` 实测。
