# 2026-12-08T15:17+08:00 — 第三方审查修复：锐化绑定组复用、恢复重备与取消口径

本轮是对「编辑实时性定点精修 + 动态反差 GPU apply」（提交 `ffa6fab`–`3cfc84d`）的第三方审查与修复。

## 审查确认并已修复的问题

1. **锐化输出绑定组每帧重建**（`render/gpu.rs::prepare_sharpen_resources`）：`set_sharpen` 每帧都会调用，
   原实现无条件清空并重建绑定组，与本轮「绑定组随资源变化重建」的目标相反。
   现在只在输出纹理重分配、关闭锐化或分配失败时重建，其余复用同一个绑定组。
2. **设备 / 布局重建后锐化静默失效**（`GpuContext::replace_resources`、`OffscreenRenderer::recover`）：
   重建后 `sharpen_plan` 还在但纹理是空的，之后每一帧都走「不锐化」，直到用户再动一次滑杆。
   现在重建结尾按新设备重备锐化资源（失败仍按既有降级口径处理）。
3. **换到不开锐化的照片时显存空转**（`src-tauri/src/editor.rs`）：
   `set_shared_image` 会先按新尺寸为上一张的锐化计划分配三张全幅纹理，随后 `set_sharpen(None)` 又释放
   （24MP 约 480 MB 的无效往返）。现在新帧没有锐化计划时先释放再上传。
4. **取消的 neutral 被误报成形状错误**（`render/working_preview.rs`）：
   取消时 `prepare_neutral_reference` 返回空壳，错误被映射成「尺寸非法」，且 `neutral_rebuilds` 计入了一次没成功的尝试。
   现在先判取消再映射真实错误，只有成功的重建才计数。
5. **无效计数**：`WorkingPreviewStats::slow_spatial_renders` 已无任何递增点，却仍被探针打印、被测试断言。
   已删除该字段与断言，避免用不会变化的计数充当性能证据。

## 需求覆盖核对（只读结论）

规格 M1–M6 均有对应实现与测试：计数与基线、语义影调键、主窗口锐化接线与两级复用、动态反差全局 / area GPU apply、
快速与慢路共享 neutral。`PIPELINE_VERSION` 升 24 且缓存签名同步；DB / profile / XMP / DTO / 导出算法未改；
没有新增产品 UI。离屏 CPU/GPU 对照（锐化、全局与 area 动态反差）均为 max = 1/255。

## 未修（记录，不扩大改动）

- `set_local_tone` 失败时帧应用返回错误，而不是规格 §6 写的「回退 CPU 慢路」。
  该失败在当前链路上不可达（`decode_linear_source` 已把源夹到设备上限，1/4 分析图必然更小），
  真要做回退需要渲染器向显影线程传能力信号。
- 锐化失败去重键用 `Arc::as_ptr` 地址：理论上存在地址复用，同指针同尺寸意味着同一失败条件，设备恢复会清空记录，判断为可接受。
- 锐化降级时诊断 note 每帧重复写入（既有行为；分配重试本身已去重）。
- `develop-probe` 的「只拖动态反差强度 0.0ms」只量显影线程的帧准备，不含 GPU apply 本身；离屏示例没有给这一段计时。

## 验证

- `pnpm test:rust`：raybend **1705 passed / 17 ignored**；desktop **210 passed / 3 ignored**；其余目标全绿。
- 实跑 4 条 ignored GPU 测试（热态复用、失败去重、动态反差 + 锐化联合恢复、资源缺失降级）：全部通过。
- `cargo run -p raybend --example editor-offscreen`：全部断言通过，像素与计数与修复前一致。
- 前端未改动；`pnpm typecheck && pnpm test`（1452）、三条 lint 与 `pnpm build` 在本轮实现时已全绿。

## 遗留风险

仍无 Windows 真机 E2E；动态反差 `analyze`、几何、BM3D 与导出仍在 CPU。
