# 2026-12-08T03:04+08:00 — 第三方审查修复：让降噪调试切换在两条显影路径真正生效且保持原默认

本轮为对「撤下降噪高质量档入口 + 快速档调试切换 + GPU 兜底」的第三方审查与修复。

## 确认并修复的问题

1. **调试开关在 V2 路径不生效**：`DevelopParamsDto.denoise_debug` → `SessionParams` → `DevelopJob` 都已接通，
   但 `src-tauri/src/editor_working.rs` 从未调用 `WorkingPreview::set_denoise_backend`，因此照片仍按旧实现显示。
   现在在每趟显影前设置 backend；换实现会丢弃按旧实现烘出的 neutral 源。
   新增 `denoise_backend_reaches_v2_and_rebuilds_the_neutral_source`，同时断言 backend 状态和 Arc 不复用。

2. **调试开关在 legacy 路径也不生效**：`render_develop16` 仍固定调用 `denoise_fast`，完全没读 `DevelopStages::denoise_backend`。
   新增 `denoise_fast_with_backend` 并接入管线，新增 `legacy_denoise_honours_the_backend_switch` 验证 Edge / Wavelet 的路由。

3. **第一轮修复会改变 legacy 的默认算法**：把默认统一为 Edge 会让 legacy 从原 GPU 小波变成 CPU 保边，
   违背「先对比、后拍板、暂不迁移」。
   现在 `DenoiseBackend` 改为三态：`Auto`（默认，f32 = 保边、u16 = 原 GPU 小波优先）、`Edge`、`Wavelet`。
   前端载荷仍只有 edge / wavelet 两种显式覆盖，缺省或生产构建都回到 Auto。
   测试分别钉住 V2 默认保边和 legacy 默认小波。

4. **GPU 兜底测试与文档不够准确**：`GpuSharpen::resize` 的超限分支原先没有回归测试；
   现在覆盖 `max_texture_dimension_2d + 1` 返回 `Err`。
   资源缺失测试从「有不透明像素」加强为「逐位等于普通不锐化帧」。
   两处「降级回 CPU 锐化」的注释改为实际的「降级为不锐化」。

5. 整理了本轮在 `editor.rs` 插入字段时的缩进；同步 `EDIT-GPU.md` / `FUTURE.md` 的 Auto 默认口径。

## 验证

- `pnpm test:rust`：raybend lib **1701 passed / 14 ignored**；desktop **209 passed / 3 ignored**；其余目标全绿。
- `pnpm typecheck`、`pnpm test`（1452）、`pnpm lint:colors` / `lint:arch` / `lint:i18n`、`pnpm build` 全绿。
- `cargo run -p raybend --example editor-offscreen`：全部断言通过，锐化 CPU/GPU 对照仍 max=1/255。
- 单独实跑 ignored GPU 测试 `a_missing_sharpen_target_degrades_instead_of_crashing` 通过。
- `git diff --check` 通过。

## 未修 / 记录项

- 存量或预设中 `nr_method = high` 的照片仍会执行 BM3D，且入口撤下后没有 pending 提示；这是保留签名兼容的既定取舍。
- 无 GPU 适配器时编辑器仍只能由监督器报出「界面退回 DOM 显示」，并没有新增完整的 CPU 编辑器；属于本轮之前的既有行为。
- 持续显存不足时，`set_sharpen` 会在后续帧重试分配并重复记录诊断，来自上一轮 M7 的实现，建议另加失败键去重，不在本轮扩大修改。
