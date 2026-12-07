# 2026-12-08T02:43+08:00 — 撤下降噪高质量档入口；快速档两套算法加调试对比开关；GPU 兜底只降级不崩

`src/features/editor/panels.tsx`：删掉「降噪方式（快速 / 高质量）」选择器、`nrPending` 加载条与三条提示文案；
`zh-CN` / `en-US` 各删 7 条随之孤立的 i18n 键。理由（崔总 2026-12-09）：BM3D 实测 24MP **36.2 s**、
效果无明显优势，「放出来只会让用户感觉不方便」。

**代码与数据都没动**：`develop/bm3d.rs`、`NrMethod::High`、后台任务、测试全部保留。
关键原因：`DevelopStack::signature()` 把 `nr_method` 写进签名（`store/develop.rs:876`），
删掉 `High` 变体会让库里存了 `high` 的照片哈希变化、旧定稿被判「配置版本不一致」。
存量 `high` 数据照旧按 `high` 渲染 —— 零迁移风险。

## B：快速档两套实现的调试对比开关

快速档内部其实是**两套不同算法**：`Edge`（低分辨率分析平面 + 保边收缩，纯 CPU，产品默认）与
`Wavelet`（四尺度 B3-spline + firm threshold，GPU 优先）。域内带噪图最大差 **11.9/255**、平均 2.3/255，
所以第四轮 M3 没敢直接切换 —— 现在改成让崔总用眼睛定案。

- Rust：`develop::denoise::DenoiseBackend`（`Edge` 默认 / `Wavelet`）；
  `DevelopStages.denoise_backend` 贯通到 `working.rs` 与 `pipeline.rs` 的 f32 降噪；
  `WorkingPreview::set_denoise_backend` 换实现时丢掉按旧实现烘的 neutral 源（否则「切了没变化」）。
- IPC：`DevelopParamsDto.denoise_debug`（`"edge"` / `"wavelet"`），与 `mask_debug` 同一道
  `cfg!(debug_assertions)` 门禁；生产构建里即使伪造载荷也无效。
- 前端：`lib/denoise-debug.ts`（`DEV_BUILD` 门禁 + localStorage）、
  `dev/DenoiseDebugDialog.tsx`、titlebar 第三个调试按钮（`IconWand`）、载荷 `denoiseDebug`。
  切换会经 `developPayload` 的响应式依赖触发重算。

## C：GPU 跑不通时只降级、不崩

- **降级不再伪装成错误**：锐化分配失败原先写了 `state.last_error`，而 `lastError !== null` 会让洞口
  显示「渲染出错」并盖掉载入状态机（`features/editor/source.ts::editorViewportNotice`）——
  画面其实是好的。改成只进诊断历史（`state.note`）。
- **防 wgpu 校验 panic**：`GpuSharpen::resize` 现在比对 `device.limits().max_texture_dimension_2d`，
  超限返回 `Err` 让调用方降级，而不是让 `create_texture` 触发校验 panic。
- 既有兜底确认：无适配器 → `GpuContext::new` 失败 → `SessionExit::Failed` → 监督器退避重启，
  达上限后「界面退回 DOM 显示」；设备丢失 → `recover()`；GPU 小波失败 → 回 CPU。

## 验证

- `pnpm test:rust`：raybend lib **1700 passed / 14 ignored**，desktop **208 passed / 3 ignored**，其余全绿。
- `pnpm typecheck`、`pnpm test`（1452）、`pnpm lint:colors` / `lint:arch` / `lint:i18n`、`pnpm build` 全绿。
- 新增单测：
  * `denoise_backend_switches_between_the_two_fast_implementations`：默认必须是 `Edge`、IPC 字面量解析、
    小图（<64×64）两套回退成逐位相同、恒等计划原样返回。
  * `switching_the_denoise_backend_drops_the_prepared_neutral_source`：同值调用不丢缓存、换实现必丢、重跑重建。
  * `a_missing_sharpen_target_degrades_instead_of_crashing`（ignored，llvmpipe 实跑通过）：
    纹理被丢掉后仍能出图、不 panic，重新设回即恢复。
- `crates/raybend/src/render/sharpen_gpu.rs` 的 `gpu_sharpen_matches_the_cpu_operator` 与
  `editor-offscreen` 的锐化对照仍为 max=1/255（改动未影响像素）。

## 遗留

- **A**：存量 `high` 照片仍会跑 36 s 且界面已无任何提示（选择器与 pending 条都删了）。
  若要彻底消掉，需要在读栈时把 `high` 归一成 `fast` —— 但那会改 `signature()`，必须先做定稿哈希迁移，本轮按崔总「只删入口」未做。
- **B**：产品落地哪一套待崔总真机对比后拍板；拍板后改 `DenoiseBackend` 默认值并抬 `PIPELINE_VERSION`（观感变了）。
- **C**：都是 WSL 离屏口径，显存不足的真机表现（大图 + 多显示器）仍需崔总确认。
