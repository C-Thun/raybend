# 编辑计算 GPU 化 —— 进程账本

> 崔总 2026-10-31 定：编辑里的像素计算应当走 **WGSL shader（wgpu）**，不是 CUDA。
> CUDA 绑死 NVIDIA，桌面产品不能这么绑；本仓的 GPU 后端本来就是 wgpu（DX12 / Vulkan / Metal 通吃）。
> 本文件只记**事实与进程**：哪一段已经在 GPU、哪一段还在 CPU、掉出 GPU 的判据是什么、下一步该搬谁。
> 规格类内容（怎么实现、为什么这样实现）写在 `.agents/implementations/` 与 `specs/` 里，本文件只留指针。
>
> 导出**可以留在 CPU**（崔总 2026-10-31 明确接受）；能 GPU 化更好，但不是阻塞项。
> 缩略图 / 预览缓存同理（后台批处理，不是交互手感问题）。

## 0. 一句话现状（2026-12-28）

编辑器的「全局影调 + 曲线 + 饱和度/自然饱和度 + **area 逐像素层链 + 创意 LUT +
动态反差 apply + 锐化 + 确认几何（裁切/旋转）+ 显示 ICC/软打样**」都在 GPU 上。
**镜头校正与 Fast 保边降噪**折进一次性 neutral 源；**降噪 High** 仍在 CPU。
普通调色不再因为裁切、旋转、LUT、area 或锐化掉回「CPU 全分辨率重渲一遍」。

## 1. 判据：什么时候掉出 GPU 快速路

`crates/raybend/src/render/working_preview.rs::WorkingPreview::render` 里那个 `fast` 布尔就是
**GPU 快速路的唯一开关**。它成立时：复用源纹理与影调/area 表，滑杆拖动**不重算整幅像素**；
只有变化层会重建并上传自己的表，未变化层连同大表一起用 Arc 复用。
它不成立时：走 `render_working_params` → CPU 全画幅重渲，再整张上传。

| 条件 | 当前快速路行为 |
| --- | --- |
| `nr_method == High` | ❌ CPU 高质量路；编辑器 High 完成后回到 `high_preview` 的 Fast GPU 帧 |
| **启用了 LUT** | ✅ GPU；最终链 Arc 按语义键复用，普通调色不重建图集 |
| **锐化** | ✅ GPU 离屏显影 + 两趟 compute；几何在锐化后的最终采样执行 |
| **动态反差** | ✅ 分析 CPU（按 chain key 缓存）/ apply GPU |
| **存在有效 area 层** | ✅ GPU；空/停用/恒等层不误关快速路 |
| **geometry 非恒等（裁切/旋转）** | ✅ **GPU 源像素显影后几何插值（2026-12-28）**，不再 CPU 全幅烘焙 |

镜头校正与降噪 Fast **不在判据里**：它们被折进一次性算好的「neutral 源」（`tier.neutral` 缓存），
所以调它们要重算一次源，但之后拖滑杆仍是 GPU。

## 2. 逐个阶段的现状

| 阶段 | 位置（权威实现） | 现在跑在哪 | 代码指针 | 备注 |
| --- | --- | --- | --- | --- |
| 白平衡 / 曝光 / 对比 / 高光 / 黑区 | `develop/pipeline.rs::chain_linear` + `Resolved` | **GPU**（折成影调表） | `spike.wgsl::tone_channel` + `render/tone.rs` | 表 8192×3 行，参数变化只重写 192 KiB |
| 曲线（基础曲线 + RGB + 单通道） | `develop/curve.rs`、`gpu_description()` | **GPU**（折进同一张表） | `develop/working.rs::gpu_description` | CPU 与 GPU 共用同一份 `curve_at` 定义 |
| 饱和度 / 自然饱和度（chroma） | `pipeline.rs::apply_chroma_unbounded` | **GPU** | `spike.wgsl::adjust_global` 尾部 | 在编码域做，和 CPU 同口径 |
| **area 层链（全图 / 控制点 / 默认层排序）** | `develop/pipeline.rs::LayerChain` + `render/area.rs` | **GPU**（2026-11-28；CPU 保留 f32 参照与慢路） | `spike.wgsl::adjust_area` + `render/area.rs` | group(2) 内最多 `MAX_AREAS + 1` 层；表用 RGBA32F + `textureLoad` 插值；按语义层复用 Arc，只重建/上传变化层 |
| 显示 ICC / 软打样 / EDR | `color/display*.rs`、`render/color_transform.rs` | **GPU** | `spike.wgsl::screen_color` | 三套：矩阵/TRC 快路、采样 CLUT、原生 mBA CLUT（手动三线性） |
| 降噪 Fast（wavelet） | `develop/denoise.rs` + `render/wavelet.rs` | **GPU**（headless compute，失败回落 CPU） | `render/wavelet.wgsl` | 分块 512、halo 30，与整图等价 |
| 降噪 Fast（保边） | `develop/denoise.rs::denoise_rgb` | **CPU** | — | **V2 默认**（`DenoiseBackend::Auto` 在 f32 路径 = 保边；legacy 仍保留 GPU 小波默认）。与上一行**不是同一个算法**（域内最大差 11.9/255）；两套可用调试面板切换对比（`dev/DenoiseDebugDialog`） |
| 降噪 High（BM3D） | `develop/bm3d.rs` | **CPU** | — | **界面入口已撤下**（2026-12-09：24MP 36.2 s、效果无明显优势）；代码与 `NrMethod::High` 保留，存量数据照旧渲染（签名不许变） |
| 镜头校正（畸变/TCA/暗角） | `develop/lens.rs::warp_rgb` | **CPU** | — | 一次重采样，折进 neutral 源；**下一个该搬的候选** |
| 锐化 | `develop/sharpen.rs::sharpen_display`（CPU 参照）+ `render/sharpen_gpu.rs`（GPU） | **GPU**（2026-12-03；CPU 保留为对照与降级） | `render/sharpen_gpu.rs` + `sharpen.wgsl` + `spike.wgsl::fs_develop` | 主窗口与离屏测试共用前导路径；`DevelopKey / SharpenKey` 两级复用：热态重绘零显影/零 compute，只改锐化只跑 compute。三张全幅纹理 20 B/像素，**关闭即释放**，失败按源图去重并降级 |
| 动态反差（局部色调） | `develop/local_tone.rs` + `render/local_tone.rs` | **分析 CPU / apply GPU**（2026-12-09） | `spike.wgsl::local_tone_ratio` + `render/local_tone.rs` | 分析仍按 `chain_key` 缓存在长边 1/4 图；五个平面打包一张五层 R32Float 数组，强度只写 uniform。全局与 area 默认层都走 GPU；High 保留 CPU 慢路 |
| 几何（裁切/旋转） | `develop/geometry.rs::apply_rgb`（CPU 参照/导出）+ `render/gpu.rs::write_uniform` | **交互 GPU / 离线 CPU**（2026-12-28） | `spike.wgsl::geometry_uv` + `developed_working` | 输出 quad 用 `output_size`，源纹理保持原图；四个源像素分别显影后再双线性，锐化仍在几何前。legacy/transition/CPU 烘焙帧标记 `sampling_geometry=None`，不双套 |
| 创意 LUT | `develop/lut.rs` | **GPU**（2026-10-31 起；CPU 仍是导出路） | `render/creative_lut.rs` + `spike.wgsl::apply_creative_lut` | 编码域三线性 + 超域残差，见 `.agents/implementations/2026-10-31_lut-on-gpu.md` |
| 直方图 | `render/working_preview.rs::histogram_rgb8` | CPU（256px 采样） | — | 只算一次「松手后」，采样 256px，**不建议搬** |
| 导出 / 定稿渲染 | `display/output.rs` | CPU | — | 崔总明确可以接受；真要做 GPU 化是独立项目 |
| 缩略图 / 1920 预览缓存 | `thumbnail/`、`display/output.rs` | CPU | — | 后台批处理，不是手感问题 |
| 视口变换 / 覆盖层 / 对比分屏 | `render/viewport.rs`、`render/overlay.rs` | **GPU** | `spike.wgsl`、`overlay.wgsl` | 三条红线：状态在 Rust、矩阵唯一 |

## 3. 已经踩过的坑（别再踩）

1. **vec3 在 uniform 里要 16 字节对齐**：写成 `f32 + vec3` 会变成 96 字节，wgpu 绘制时才报
   「bound with size 80 where the shader expects 96」。统一用 `vec4`，Rust 侧手算偏移。
2. **绑定组与设备绑定**：设备丢失重建时，layout / buffer / texture 必须整套重建
   （`DeviceResources` + `replace_resources`）。手写重建漏一个就是**打死渲染线程**（图冻住）。
3. **参照帧（对比左侧）不能套创意 LUT/影调**：它是「没有编辑的同一张源」。
   所以主图与参照帧要绑**不同的绑定组**，不能靠全局状态。
4. **CPU 已烘焙的帧不能再在 GPU 套一次 LUT**：`gpu_lut=None` 表达「这张图的 LUT 已经在像素里了」。
5. **f16 纹理是传输格式，不是算错的原因**：GPU 里所有计算是 f32，只有存储是 half。
6. **`max_bind_groups` 默认就是 4**（0..3）。新阶段另开一个 `group(4)` → `create_shader_module`
   直接报「group index 4 that exceeds the max_bind_groups limit of 4」。抬上限等于赌驱动，
   本地桌面软件不赌 —— 把新阶段挂进已有的组里。创意 LUT 就是这么做的：挂进 **group 0**
   （图像绑定组，binding 4..7），顺带让「参照帧不套 LUT」变成结构事实而不是运行时开关。
7. **area 的显示编码域与全局 LUT 不同**：`apply_creative_lut` 收线性值、出线性值；
   `LayerChain::apply_display` 收/出显示编码值。area 内嵌 LUT 必须 `signed_decode → apply_creative_lut → signed_encode`，
   不能直接把显示编码值喂进去，也不能漏掉无 LUT 时的早退。area 表用 RGBA32F + `textureLoad`，
   因为默认 wgpu 特性不允许 RGBA32F 过滤采样；不要直接改成 `textureSampleLevel`。
8. **area 的曲线表是三通道表**：R/G/B 独立曲线与高光基线都必须把 channel 传进 `area_sample`，
   固定查 0 会把三条通道都变成 R 曲线；域内与 signed 扩展表都适用。离屏对照必须包含独立通道，
   只测 RGB 复合曲线抓不到这个错误。
9. **几何插值必须先显影、后插值**：不能先双线性采样 neutral 再套非线性曲线；两者不交换。
   `developed_working` 对四个源 texel 分别 `adjust_global`，再按 `geometry::apply_rgb` 同一权重混合。
   锐化前导 `fs_develop` 始终用恒等几何。
10. **只有 GPU 快速帧能做采样几何**：legacy、过渡帧、参照帧及 CPU 慢路已经把几何烘进像素，
    必须传 `sampling_geometry=None`；否则会出现双重裁切/旋转。

## 4. 下一步建议顺序（改之前先量）

1. **镜头校正**：重采样 + 两次插值，适合 compute；但它只影响 neutral 源（一次性），
   收益是「换镜头参数不用整图重算」。
2. **重空间阶段的真机 GPU 时间线**：锐化/动态反差已在 GPU，先用 Windows fence/present 数据判断
   是否还需要原分辨率可见块 + halo；不靠 1920 小图换时间。
3. **导出 GPU 化**：交互稳定后再谈，别先动。

## 5. 怎么量

- 交互帧：`RenderState.develop_ms` / `decode_ms`（`src-tauri/src/editor.rs`），以及
  `[editor] 真帧：… 解码 …ms 管线 …ms（整条 …ms）` 日志。
- 纯 GPU 绘制成本：`cargo run -p raybend --example color-draw-cost`（`OffscreenRenderer::measure_draws`）。
- 管线各阶段：`cargo run -p raybend --example develop-probe`（ms/MP 口径）。
- 像素正确性：`cargo run -p raybend --example lut-offscreen`（CPU vs GPU 逐点对照）；几何自动化对照走 `cargo test -p raybend gpu_geometry`。
- area 层链与几何：`cargo run -p raybend --example editor-offscreen`（1/3/32 层、空/停用层、RGB 与独立通道曲线、LUT、域外值、设备恢复，以及裁切/90°/任意角/旋转+裁切 × 有无锐化对照）。

## 6. 变更日志

- **2026-12-28**：确认几何上 GPU（`spike.wgsl::geometry_uv/developed_working` + 144B 图像 uniform），
  `WorkingPreview` 不再因 crop/rotation 关闭快速路；8 组几何 × 有无锐化 CPU/GPU 对照最大差 **1/255**。
  后续收口：几何 CPU/GPU 对照已进入 `cargo test -p raybend gpu_geometry`（identity/居中/偏移/90°/任意角/旋转+裁切、
  竖/方源、LUT+area+动态反差+锐化组合，无适配器时打印原因跳过；本机实测最大差 **1**），
  派生小图改为会话级单 worker（latest-only 合并且阶段边界可取消），High NR 派生复用主帧实际 prepared 源/参数。
  同批修复 LUT 最终链 Arc 语义复用、Working 帧 local-tone 被规范化清空的问题；规格与证据
  `specs/editor-realtime-derived-consistency.md` / `.agents/implementations/2026-12-28_2215_editor-realtime-derived-consistency.md`。
- **2026-10-31**：创意 LUT 上 GPU（`render/creative_lut.rs` + `spike.wgsl` + `gpu.rs`）；
  快速路判据去掉 `lut.is_none()`。此前只要启用 LUT，拖任何滑杆都是 CPU 全画幅重渲。
  离屏对照：CPU vs GPU 最大差 1/255（带 shaper 的样例 3/255），`examples/lut-offscreen.rs`。
  详见 `.agents/implementations/2026-10-31_lut-on-gpu.md`。
- **2026-11-28**：area 逐像素层链上 GPU（`render/area.rs` + group(2) 的 `spike.wgsl::adjust_area`）；
  V2 CPU 对照也改为 f32 工作域，不再经过 16bit / 0..1 中转，缓存管线版本升为 **v21**。
  同批完成 RAW 许可缩域、High/Normal/Low 优先级贯通、编辑取消与 WorkScope 生命周期收口。
  规格 `specs/editor-stall-and-area-performance.md`；实施证据见
  `.agents/implementations/2026-11-28_0411_editor-stall-and-area-performance.md`。
  复审补齐逐层 Arc 复用、R/G/B 独立曲线查表与缓存/singleflight 取消交接。
- **2026-12-03（第四轮排查）**：
  * **锐化上 GPU**（`render/sharpen_gpu.rs` + `sharpen.wgsl`）：快速路判据去掉 `sharpen.is_identity()`，
    锐化激活时走「离屏显影（`spike.wgsl::fs_develop`，RGBA16F）→ 两趟 compute（编码 → 亮度横向箱式模糊 →
    纵向模糊 + 加回细节 + 软限幅 → 解码）→ 视口采样锐化结果」。离屏对照与 CPU 最大差 **1/255**；
    实测 24MP「开着锐化拖曝光」在显影线程上 **813 ms → 1.8 ms**。
  * **动态反差分析缓存**：`WorkingPreview` 的 `TierCache` 按 `Resolved::chain_key()` 缓存分析结果、
    并在长边 1/4 的分析图上算；只拖强度时 24MP **3047 ms → 741 ms**。
  * **几何并行**：`geometry::apply_rgb` 按行切块，与单线程逐位相同；24MP 裁切 **803 ms → 367 ms**。
  * **绑定组不每帧重建**（`GpuTone::set`）与**参照帧按需计算**（`job.want_reference`）。
  * **小波着色器像素缓冲统一为 `vec4f`**（u16 与 V2 无界 f32 共用一份）；新增 `try_denoise_f32`。
    ⚠️ 实测 GPU 小波与 CPU 保边降噪**不是同一个算法**（域内最大差 11.9/255、平均 2.3/255），
    所以 V2 的降噪**没有**改走 GPU 小波 —— 那等于换观感，要拍板并抬 `PIPELINE_VERSION`。
- **2026-11-28（双柄）**：控制点拆成 `core`（100% 范围）+ `delta`（过渡差值）两个手柄；
  uniform 第 3 个 vec4 的 `z` / `w` 改存两个**插值位置**，`area_weight` 只做 `mix`，
  着色器不再自己算 `(tolerance−100)/900`。管线版本 v22（权重口径变了）。
