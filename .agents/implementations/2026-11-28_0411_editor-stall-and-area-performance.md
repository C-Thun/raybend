# 2026-11-28T04:11+08:00 — 编辑退出阻塞、RAW 调度与 area GPU 性能收口

完成时间：2026-11-28 04:11:15 +08:00

本批按 `specs/editor-stall-and-area-performance.md` 的五个里程碑完成实现，未新增 UI 组件或设置项。

## 改动范围

1. **诊断与时间线**
   - RAW `DecodePermit` 记录 `priority/purpose/wait/held`，慢持有超过 5 秒告警。
   - `WorkQueue` 记录入队、开始、完成、scope 与队列状态，独立看门狗在 5s/15s 报告运行中任务。
   - 编辑 `session/job/rev` 贯通入队、显影、取消、丢弃和呈现终态，`editor-develop` 看门狗只报告阶段，不按耗时强杀合法工作。
   - `develop-probe` 新增 1/3/32 个额外 area 层的性能场景。

2. **RAW 许可与调度**
   - legacy 已编辑 RAW 的许可缩到 worker 解码块，显影和编码不再占住全进程唯一 RAW 管道。
   - `RenderOptions { format, decode_priority }` 贯通浏览 Normal、编辑 High、预热/批量 Low，编辑器过渡帧也为 High。
   - 真身缓存调用参数改为与统一出口一致的 JPEG q92 意图，并加格式回归测试。

3. **退出生命周期与派生缓存**
   - 新参数取消旧显影，Stop/清空照片/通道断开取消当前显影；退出渲染线程不再 join 可能不可抢占的显影线程。
   - CPU 管线在阶段边界和行块检查取消，取消结果不呈现、不写缓存、不作为用户错误提示。
   - `WorkScope::Editor(session_id)` 区分执行/等待兴趣：前台接管同 key 时保留执行，孤儿任务在检查点取消，scoped 等待者及时释放。
   - 卸载统一为「最后 persist → unbind/cancel scope → Global latest 一次刷新」，旧预览和预热不再绕过该流程。

4. **area f32 与 GPU**
   - V2 area 不再经过 16bit / 0..1 中转，镜头、降噪、层链和锐化保留 f32 工作域；负值与 >1 不再被层间夹掉。
   - 空、停用、恒等层不再误关快速路。
   - 新增 `render/area.rs`：只负责 area 表与 uniform 打包，复用现有 `GpuTone`/group(2)/`spike.wgsl`，没有第二条呈现管线。
   - GPU 支持最多 33 层、默认层任意位置、全图/控制点、曲线、色度、高光基线和默认层 LUT；参照帧不执行 area。
   - area 表用 RGBA32F + `textureLoad` 显式插值，避免默认 wgpu 不支持 RGBA32F 过滤采样，也避免多层 f16 累积误差。
   - 修正 area 内嵌 LUT 的输入/输出域：`signed_decode → apply_creative_lut → signed_encode`；无 LUT 时不做任何转换。
   - identical-job 的描述缓存复用 `GpuToneDescription`，Arc 未变时跳过重复上传。
   - f32 行为变化使缓存管线版本升为 **v21**，全部缓存签名同步。

## 验证证据

- `cargo check --workspace`：通过。
- `pnpm test:rust`：核心 **1669 passed / 11 ignored**；桌面 **204 passed / 3 ignored**；doctest、崩溃集成和 RAW worker 测试组均通过。
- WorkScope 8 项、核心行块取消、会话取消、RAW 许可顺序及真身 JPEG 测试均通过。
- `cargo run -p raybend --example editor-offscreen`：基础视口全部通过；area 的 1/3/32 层、默认层位置、空层、停用层、仅 LUT、仅曲线、曲线 + LUT、设备丢失恢复对照均为 **max ≤ 1/255**，32 层样例为逐通道一致。
- `cargo run -p raybend --example lut-offscreen`：原 LUT 对照继续通过。
- `pnpm typecheck && pnpm test`：**1433 passed / 0 failed**。
- `pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n && pnpm build`：全部通过。
- `pnpm debug:win && pnpm check:win`：Windows 主程序、前端资源与 `raybend-raw-worker.exe` 配套一致；产物 `/mnt/c/rb-target/raybend/debug/raybend-desktop.exe`。
- `git diff --check`：通过。

## 关键决策与理由

- 不用降低分辨率或新增预览档换性能；任何看图仍是原图像素，缩放/平移不重出图。
- 取消是正常控制流，不是错误；用户编辑 persist/undo 与渲染取消严格分开。
- 最终 latest 保留一份 Global Warm + RAW Low 派生任务；编辑退出不会把它误删，浏览共享同 key 时不会被误取消。
- High、锐化、动态反差、非恒等几何仍按既有 CPU 慢路处理，只补取消与诊断，没有在本批强行 GPU 化。
- 未改数据库 schema、XMP/preset 数据形状或 worker 协议版本；没有自动上传、遥测或新增崩溃 dump。

## 遗留 / 待崔总真机验收

- 本批已验证到单元测试与 lavapipe 离屏对照，**没有**把目标 p95 毫秒数写成实测结果。
- 请在 Windows 真机用 24MP RAW 建 3 个控制点，分别拖全局参数、当前层参数和容差，立即退出并浏览其他 RAW/JPEG；确认不再出现秒级退出等待和整片取图阻塞。
- 请同时覆盖 legacy RAW、High 降噪、锐化/动态反差各一项，以及最终 latest 正在生成时打开 browse view/full 的共享场景。
- 真实色彩正确性、DPI/多显示器、CPU 慢路体感与 gesture-to-present p95 仍需人工验收。

## 第三方评审修复（2026-11-28 评审轮）

评审范围限本轮 33 个改动文件；下面 7 项都在范围内，已直接修掉并补了回归测试。

1. **默认层只有 LUT 时 GPU 丢掉 LUT**（`gpu_area_layers` 给默认层传 `None`）。
   影响：默认层只挂 LUT（无曲线/色度）时 GPU 与 CPU 差到 max 30。
   修：`gpu_area_layers` 增 `lut: Option<&LutChain>`，按 `!is_empty()` 过滤后传给 `PreparedArea::prepare`；
   `tier.tone` 缓存键补 `has_lut`。离屏加「仅 LUT · 默认层无曲线/色度」→ max=1。
2. **域外线性值用 `value * gain` 近似**（`spike.wgsl::area_linear_value`）。
   影响：负增益层把高光拉回 0..1 时结果错。
   修：在夹取后的值上采样 `area_extended_linear`，再用 `(value - bounded) * gain` 外推。加「负增益层」→ max=1。
3. **每帧重传所有层的表**（规格要求「只上传变化的层」）。
   修：`GpuAreaLayer` 派生 `PartialEq`，`write_layer` 逐层比对 `self.source`，只写变化层；
   `write_table` 在表为 `None` 时直接返回（原先写零）。无表层的着色器按标志位早退，不会采样旧表。
4. **解码成功后被取消就丢弃缓存，导致重解**（本轮新取消逻辑引入）。
   影响：打开大图时拖滑杆 → 每次取消都丢掉刚解好的 RAW，下一次参数任务重新解码。
   修：`editor.rs` / `editor_working.rs` 都改为**先入缓存、再查取消**；取消只放弃本次显影。
5. **被取消的在飞任务会吞掉同 key 的新请求**（本轮 WorkScope 引入）。
   影响：退出编辑后立刻补最终 latest 时，若旧任务还在收尾，新请求搭上一份注定 cancelled 的结果 → 最终预览静默失败。
   修：`CancelToken::same`（Arc 身份）+ `Inner::drop_cancelled`（释放旧等待者并腾位）+ worker 收尾/出队按 token 身份判断归属，
   不会误删同 key 新条目。回归测试 `a_new_request_replaces_a_cancelled_inflight_job`。
6. **定稿快照被降成 Low 优先级**（规格表：用户直接等待的定稿 = Normal）。
   修：`ensure_snapshots` 增 `priority` 参数 —— 创建定稿时的后台快照 Low，按需/自愈路径 Normal。
7. **快速路取消后才建 33 层表**。
   修：`render_cancellable` 在拼描述前再查一次取消。

复跑证据：`pnpm test:rust`（核心 1669 / 桌面 **205**）、`pnpm typecheck && pnpm test`（1433）、三条 lint、`pnpm build`、
`editor-offscreen`（含新增两例）、`lut-offscreen`、`pnpm debug:win && pnpm check:win` 全部通过。

评审不改的已知项：`DevelopWatch` 从任务创建计时（含排队，属「用户等待」口径）；取消在 CPU 慢路以 `InvalidShape` 形式浮出（调用方按 token 丢弃，用户不可见）；
单次参数变化仍会重建全部层的表（只有上传做了差分，CPU 成本有界，列为后续候选）；`prepare_source_images` 内部的 `render_captured` 没有优先级参数（本轮未改其签名）。
