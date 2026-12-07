# 2026-12-08T02:09+08:00 — 编辑核心第四轮排查与优化：V2 成为默认渲染路径，动态反差 / 几何 / 锐化不再整幅掉回 CPU

按 `specs/最近对于这个程序的编辑核心逻辑已经做了好几轮优化了-帮忙再做一轮排查-看下这个系.md` 的 M1–M8 逐个落地。

**M1 测量基线**（`develop-probe` 新增 V2 vs legacy 五个场景，24MP / 22 线程 / 合成渐变源）：

| 场景 | 耗时 |
| --- | --- |
| legacy · 曝光+反差 | 170.5 ms |
| V2 · 曝光+反差 | 179.7 ms |
| V2 · 降噪 | 298.6 ms |
| V2 · 动态反差 60 | 2711.6 ms |
| V2 · 裁切 80% | 803.4 ms |
| V2 · 锐化 | 1125.6 ms |

同参数同图 legacy vs V2 逐点差 max=1/255、平均 0.00/255（合成域内渐变源；真机宽色域照片可能更大）。

**M2 V2 成为默认**（D2/D3/D8/D10/D11/D12）：新增 `color::input::effective_color` —— 栈里冻结的色彩状态逐字优先，
没有就按设备默认规则 `prepare_source` 合成一份进程内冻结状态，按 `路径 + source_signature` 缓存（只缓存成功）。
编辑器、缩略图、latest、定稿、导出、外部编辑器全部改按**生效**色彩状态分支。**不落库、不写侧车、不改
`profile_hash` 与 `profile_schema_version`**。`PIPELINE_VERSION` 22→23，旧 legacy 渲染缓存作废、自然迁移（不做全库重算）。
合成失败（未标记位图要求指定输入 / 含透明通道 / RAW 拿不到相机矩阵）→ 回 legacy，不把照片变成不可编辑。
色彩面板那句「旧版 sRGB · 兼容模式」直接删掉（D8）；批量色彩预检改报「已记录 / 自动解析」两个数（D12）。

**M3 降噪（部分）**：小波着色器像素缓冲从打包 u16 统一为 `vec4f`，u16 与 V2 无界 f32 共用同一份着色器与同一个分块循环；
新增 `try_denoise_f32` / `denoise_rgb_f32`。**但没有接上 V2** —— 见下面「与 spec 的偏离」。

**M4 动态反差分析缓存**：`WorkingPreview::TierCache` 补 `analysis`（长边 1/4）与 `local_tone`（键 = `Resolved::chain_key()`，
与强度无关）；慢速路把分析结果交给新的 `render_working_params_with_local_tone`。实测 24MP 只拖强度 **3046.7 ms → 741.0 ms**。

**M5 几何并行**：`geometry::apply_rgb` 改按行切块 `thread::scope`，与单线程逐位相同。24MP 裁切 **803.4 ms → 366.8 ms**。

**M6**：`GpuTone::set` 不再每帧重建绑定组（那些纹理只在 `new()` 建、设备丢失才整体换）；参照帧改成
「用户开过对比 / 存在参照 issue」才算（`SetCompare` 打开时补一条非交互显影）。

**M7 锐化上 GPU**：新增 `render/sharpen_gpu.rs` + `sharpen.wgsl`，`spike.wgsl` 加 `fs_develop`。
快速路判据去掉 `sharpen.is_identity()`；锐化激活时渲染器走「离屏显影（RGBA16F）→ 两趟 compute
（编码 → 亮度横向箱式模糊 → 纵向模糊 + 加回细节 + 软限幅 → 解码）→ 视口采样锐化结果」。
显存不足时渲染器降级并把原因落进统一消息通道（D9），不 panic。实测 24MP 开着锐化拖曝光在显影线程上
**813.0 ms → 1.8 ms**。

**M8**：按闸门先清点调用方 —— **结论是现在删不得**（见下面）。

## 与 spec 的偏离（两处，都要崔总拍板）

1. **M3 的用户可见目标没交付。** 实测发现 GPU 小波（`render/wavelet`，四尺度 B3-spline à trous + firm threshold）
   与 CPU 保边降噪（`develop/denoise::denoise_rgb`，低分辨率分析平面 + 保边收缩）**不是同一个算法**：
   域内带噪图最大差 **11.9/255**、平均 2.3/255。把 V2 切过去等于**换观感**，不是提速，所以本轮没接。
   f32 入口与逐点对照测试都已就位，拍板后改 `working.rs` / `pipeline.rs` 那一行即可。
2. **M8 的退役没做。** legacy 仍是必须的降级：合成失败的照片、库外 import 小图（§2.24 要的是「最快出现」）、
   SOOC 预览都还走它。要退役得先给「合成失败」另一条出路，那是产品决定。

## 验证

- `pnpm test:rust`（`cargo test --workspace`）：raybend lib **1698 passed / 13 ignored**，desktop **208 passed / 3 ignored**，其余目标全绿。
- `pnpm typecheck`、`pnpm test`（1452 passed）、`pnpm lint:colors` / `lint:arch` / `lint:i18n`、`pnpm build`：全绿。
- `cargo run -p raybend --example editor-offscreen`：全部断言通过，含**设备丢失恢复**与新增的
  「锐化 GPU 离屏路线 vs CPU 烘焙」三组（max=1/255）。
- `cargo run -p raybend --example lut-offscreen`：全部通过（容差 3/255）。
- 忽略测试（需 wgpu 适配器，llvmpipe 上跑通）：`f32_gpu_matches_cpu_and_keeps_out_of_range_values`
  （域内 11.9/255、域外负值与 >1 存活）、`gpu_matches_scalar_and_tile_interiors`（u16 路径未回归）、
  `gpu_sharpen_matches_the_cpu_operator`（0.13–0.16/255）。
- 新增单测：合成色彩状态在「有/无冻结状态」「合成失败」「文件被删」「无默认规则」四种情况下的行为、
  合成不改编辑栈与哈希、动态反差分析「只改强度不重算 / 改曝光重算 / 分析图是 1/4」、
  几何并行与单线程逐位相同（含 1×N、N×1、奇数尺寸）、不开对比不算参照帧、锐化零尺寸与恒等计划。

## 遗留 / 待崔总真机验收

- 本轮**没有**真机数字：所有耗时都是 WSL 上的离屏 / 探针口径，交互帧率与 24MP RAW 的实际手感待 Windows 真机确认。
- 锐化离屏路线要重点看：显存不足时的降级提示、多显示器 / DPR 变化、裁切 + 锐化同时开。
- M2 之后未固化色彩的照片走 V2，画面与之前 legacy 缓存出来的会不一样（已按 D3 接受），需要真机确认差异可接受。
- 降噪算法口径（上面第 1 条）待拍板。
