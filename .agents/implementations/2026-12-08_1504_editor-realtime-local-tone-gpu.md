# 2026-12-08T15:04+08:00 — 编辑实时性精修：主窗口锐化、定点缓存与动态反差 GPU apply

本轮按批准规格完成 M1–M6：主窗口锐化接线、语义影调缓存、锐化两级复用、动态反差全局与 area GPU apply、快速 / 慢路 neutral 复用。

## 改动范围与关键决策

1. **P0 正确性修复**：此前主窗口只分配锐化资源，没有执行离屏显影 / compute，也没有使用锐化输出。
   现在 `GpuContext` 与 `OffscreenRenderer` 共用同一前导路径，主图真正使用锐化结果；对比参照与 overlay 不变。
   设备恢复时补齐 `develop_pipeline / develop_uniform` 重建。
2. **语义缓存而非通用节点缓存**：影调身份改为 `Resolved + curves + areas + has_lut + local_tone_active`，
   锐化 / 镜头 / 降噪不再误触影调表重建。
3. **锐化两级复用**：`DevelopKey`（含 local-tone 状态）与 `SharpenKey`。
   热态同帧和纯视口变化为 0 develop / 0 compute；只改锐化为 0 develop / 1 compute。
   关闭锐化释放三张全幅纹理，失败按源图去重，绑定组只在资源变化时重建。
4. **动态反差分析留 CPU、apply 上 GPU**：新增 `render/local_tone.rs`，五个分析平面打包为五层 R32Float 数组。
   强度只写 uniform；全局与 area 默认层共用 `spike.wgsl::local_tone_ratio`，area 的层序、LUT、域外与高光基线语义保持不变。
5. **共享 neutral**：镜头 + 降噪只有一份准备实现；快速 / 慢路共享线性 sRGB `WorkingReferenceImage`，
   `RenderImage` 也共享同一浮点源。几何慢路只改后续参数不再重跑空间阶段，取消结果不缓存。
6. **版本与合同**：`PIPELINE_VERSION = 24`，缓存签名字符串同步 v24。
   DB、profile hash / schema、XMP、DTO、导出算法均未改变；没有新增产品 UI。

主要文件：`render/{gpu,working_preview,local_tone,sharpen_gpu,area,tone,spike.wgsl}`、
`develop/{working,pipeline,local_tone}.rs`、`display/output.rs`、`src-tauri/src/{editor,editor_working}.rs`、
`thumbnail/render.rs`、两个探针 example，以及 `EDIT-GPU.md` / `FUTURE.md` / `LIMITS.md`。

## 验证证据

- `pnpm test:rust`：raybend **1705 passed / 17 ignored**；desktop **210 passed / 3 ignored**；其它目标全绿。
- `pnpm typecheck && pnpm test`：前端 **1452 passed**。
- `pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n && pnpm build`：全绿。
- `cargo run -p raybend --example editor-offscreen`：全部断言通过；锐化、全局动态反差、area 动态反差 CPU/GPU 对照均 **max = 1/255**。
- ignored GPU 实跑通过：热态复用、失败去重、设备恢复、动态反差 + 锐化联合恢复。
- `cargo run -p raybend --example develop-probe`（24MP，WSL debug）：
  * 只拖动态反差强度：输出为 0.0ms（已低于探针显示精度），计数 `analysis / tone rebuild / CPU apply / neutral rebuild` 全 0；
  * 动态反差 + 镜头 + 降噪下拖饱和度：约 **2.8ms**，neutral 重建 0；
  * 开着锐化拖曝光的显影准备：约 **1.9ms**。
- 首次动态反差分析仍是 CPU 全幅工作（本次完整 V2 分析场景约 2788.8ms）；本轮优化的是后续交互，不宣称首次分析已实时。

## 提交

`ffa6fab` 计数与基线；`245880a` 语义影调键；`bc205af` 主窗口锐化与两级复用；
`6e98dc5` 全局动态反差 GPU；`99cb0e1` area 动态反差 GPU；`9fbf590` 共享 neutral；
`20ff408` v24 签名、联合恢复测试与记忆文档。

## 遗留与人工验收边界

动态 `analyze`、几何、BM3D 与导出仍保留 CPU；ROI / 小图拖动预览 / 通用逐节点缓存未做。
未运行 Windows 真机 E2E：需要崔总确认主窗口锐化确实可见，以及拖动态反差强度、锐化、area 层链、平移 / 缩放 / 换照片 / 裁切时的手感与画面一致性。
