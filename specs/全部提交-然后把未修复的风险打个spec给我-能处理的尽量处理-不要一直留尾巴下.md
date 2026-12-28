# SPEC: 提交本轮改动并收口编辑实时性的剩余风险

## Context

2026-12-28 的编辑实时性改造已完成第一轮实现与复审：几何进入 GPU 采样、overview 与当前 film thumb 同源派生、LUT 链缓存、持久预览取消与预取重试均已落地并通过质量门。复审同时列出 6 项未修风险；崔总要求先把当前全部改动提交，再把这 6 项能处理的尽量处理，不要一直留尾巴。

spec 审阅模式禁止写入仓库，所以「全部提交」不能现在执行，作为批准后的第一条动作（M0）。当前工作树包含本轮全部代码改动、复审修复、`src/lib/editor-derived.ts` 与其测试、`specs/editor-realtime-derived-consistency.md`、实施记录和 `.agents/uat/ledger.jsonl`。

## Goal

当前工作树以一个完整提交落库；随后把复审列出的 6 项风险逐项变成自动化测试、确定的实现或明确写进 `IMPERFECT` 的取舍，不在代码里留下未解释的死路径与竞态。除 `FUTURE` 明确保留的 R5/R6 外，本轮不再留下新的「以后再说」条目。

## Scope

**范围内**：

- M0：提交当前工作树全部改动。
- 几何 GPU 对照从手工示例提升为 `cargo test` 可执行的自动化测试，并补齐组合用例。
- 派生小图编码支持取消检查点，残余不可抢占时间写清。
- 派生任务从「每个非交互帧新建 OS 线程」改为会话级单 worker + latest-only 合并。
- High NR 的派生与主帧使用同一有效源与阶段配置，避免结果跳变和重复算 BM3D。
- 删除后端已无调用方的通用 `ImagePurpose::Overview` / `render_overview` 死路径；保留 `SizeClass::Overview` 供派生 master 使用。
- 跨 scope latest 预览取消维持现有 scope 隔离，补齐论证与回归测试并登记 `IMPERFECT`。

**范围外**：

- `FUTURE.md` 里定档 should 的 R5（编辑后 RAW 384 网格真解码）与 R6（1920 AVIF 编码成本）。
- 跨 scope 取消语义改成强制抢占（会影响定稿快照等待者）。
- 新增用户可见界面、数据库 schema、XMP 字段、profile 形状、缓存格式或缩略图档位。
- 真机 Windows 手感与像素目视验收（仍归崔总）。

## Decisions

- D1：批准后的第一条动作是提交当前全部改动；提交信息用中文 `<type>: <subject>`，建议 `feat: 编辑几何 GPU 化与总览/胶片带同源派生`。本规格与后续剩余风险修复另起提交。
- D2：本规格只收口复审列出的 6 项风险；R5/R6 保留在 `FUTURE.md`，不借本轮顺手扩张。
- D3：删除 `ImagePurpose::Overview`、`view_image` 的 `overview` 分派与 `render_overview`；`SizeClass::Overview` 保留，仅服务 `developed_derivatives` 的 640 master。
- D4：latest 预览保持 scope 隔离；不跨 scope 取消正在被其它等待者等待的旧任务。把「旧任务只写旧 variant 缓存、资源浪费有界」写进 `IMPERFECT` 并补测试。
- D5：几何自动化测试放进 `crates/raybend/src/render/gpu.rs` 的测试模块，沿用现有「没有 wgpu 适配器就 `eprintln!` 跳过」惯例，不新增 `#[ignore]` 测试依赖。`editor-offscreen` 示例保留为人工视觉证据。
- D6：派生编码取消只加在阶段边界（master → JPEG overview → AVIF grid）；单次 384 AVIF 编码不可中断作为已知残余写进 `IMPERFECT`，不为此引入新的编码器。

## Approach

### 0. 提交当前工作树

在批准后立即 `git add -A` 并提交当前全部改动，确保提交前工作树没有额外未跟踪文件。提交后核对 `git status` 干净，再开始本规格的后续里程碑。

### 1. 几何 GPU 自动化测试

在 `crates/raybend/src/render/gpu.rs` 的测试模块增加一个共享的几何对照辅助函数：构造小尺寸合成源、跑 CPU 参照（`render_working_reference` + `geometry::apply_rgb`）、用 `OffscreenRenderer` 带 `sampling_geometry` 渲染并逐字节比较。没有可用 wgpu 适配器时输出 `跳过 ...：本环境没有可用的 wgpu 适配器` 并直接返回，与现有 GPU 冒烟测试一致。

用例矩阵覆盖：identity、居中裁切、偏移裁切、90° 旋转、任意角度（如 23° / -17°）、旋转+方形裁切、横/竖/方形源尺寸；每组至少跑普通调色与锐化两种，另加一组 `LutChain` + `area` 层 + `dynamicContrast`（local tone）组合。每个用例断言 `frame.tone.is_some()`、源图纹理尺寸等于源尺寸（未被 CPU 裁切），以及 CPU/GPU 最大像素差不超过现有对照口径（≤2，记录实际读数）。

视口侧增加 Fit 与 1:1 两个模式下的几何帧检查：同样使用 `geometry.output_size` 的逻辑尺寸，确认切换视口不改变采样几何、不重新触发 CPU 几何；1:1 下逐像素对照 CPU，Fit 下核对四边形与裁切结果的边界/中心采样符合 CPU 参照布局。

### 2. 派生编码取消检查点

把 `developed_derivatives` 扩展为接受可选取消回调（或新增同文件内部可调用变体，保留旧名包装），在 640 master 准备前、overview JPEG 编码前、grid AVIF 编码前各检查一次；working / legacy 调用方把当前 job 的取消回调传进去。取消返回统一的派生取消错误，不向界面报错（现有迟到/取消丢弃路径继续生效）。

补测试：取消立即为真时直接返回错误；取消回调在第二次检查点才变真时，不进入 grid AVIF 编码就返回错误；正常无取消仍产出合法 JPEG overview 与 AVIF grid。残余的单次 384 AVIF 编码不可抢占性写进 `IMPERFECT`。

### 3. 会话级派生 worker

把 `spawn_derived` 的「每帧 `std::thread::Builder::spawn`」改为显影线程持有的一条会话级派生 worker：`develop_loop` 内创建通道与 worker 线程，worker 收到请求后先 `try_recv` 排空队列只保留最新请求，再检查 `meta.cancelled()` 并渲染；渲染前后都做取消/迟到检查，结果仍通过现有 `RenderCommand::Derived` 的 job/path 闸门。`develop_loop` 退出时关闭通道，worker 在检查点后自行结束，不阻塞会话退出。

补测试：用可注入的假渲染闭包或纯队列辅助函数验证「连续入队 3 个请求只处理第一个与最后一个」「最新请求已取消时不发送结果」「worker 只创建一条线程/不并发多份派生」。生产路径保持 `DerivedStore` 8 组上限与主帧先投递顺序不变。

### 4. High NR 派生与主帧同源

抽取一个纯函数决定派生 recipe，避免在显影闭包里散落条件：

- Working：主帧实际用了 `high_preview`（High 缓存命中）时，派生源取 `source.high_preview` 的完整 `WorkingReferenceImage`（`tier_source(0)`），参数清空与主帧相同的 6 个空间键（`lumaNr` / `colorNr` / `distortion` / `vignette` / `vignetteRange` / `chromatic`），`lens=None`、`nr_method=Fast`，并标记 `prepared=true` 跳过镜头与降噪阶段；High 未命中/失败/降噪恒等时，派生回到 `source.preview` 完整源 + 解析后的 `params` + `job.lens` + `nr_method=Fast`，与主帧 Fast 回退一致。
- Legacy：主帧用了 `high_image` 时，派生源改为该 `high_image`，`prepared=true`（跳过镜头与降噪阶段，`nr_method=Fast`）；否则用 `entry.full` + 正常镜头/降噪计划 + `nr_method=Fast`（主帧 legacy 管线本来就是 Fast 阶段加 denoise 计划，不再给派生传 High）。

为此给 `working_derivatives` / `render_working_params_with_local_tone` 及 `render_legacy_derived` 加 prepared 路径，确保已去噪/去镜头的源不重复 `apply_spatial`。测试用合成小图比较 prepared 派生与 `reference` 管线的输出，断言不会二次套镜头/降噪；再补一个 recipe 选择纯函数测试，覆盖「High 命中 / High 等待中 / High 失败 / Fast」四条路径。

### 5. 跨 scope latest 预览取消

不改变生产取消语义。在 `src-tauri/src/work.rs` 补测试：Editor scope 取消同前缀旧 key 时，带 Global interest 的同 key 任务不被误取消；不同 asset 前缀不被波及；同时验证旧栈与当前栈的 `latest_variant` 不同，旧任务只写旧 variant 的 `cache/full` 路径，不会覆盖新栈缓存。

在 `.agents/memory/IMPERFECT.md` 新增一条：现在怎么做（scope 隔离，旧任务保留共享兴趣）、代价（被取代的旧任务可能在后台完成一次旧 variant 渲染）、为什么现在够用（variant 含栈指纹，缓存不串；等待定稿快照的调用方不被中途取消）、什么时候值得重做（真机出现后台旧任务抢占资源或旧 variant 缓存堆积成问题时）。`develop.rs` 注释同步指向该条。

### 6. 删除通用 overview 死路径

移除 `crates/raybend/src/display/mod.rs` 的 `ImagePurpose::Overview` 变体、`parse("overview")` 与 `size_class` 分支及相应测试；`SizeClass::Overview` 完整保留在 `thumbnail/render.rs`，因为派生 master 仍用 640 长边与 3:1 不截取口径。

移除 `src-tauri/src/thumbs.rs` 的 `render_overview`、`view_image` 的 `purpose == ImagePurpose::Overview` 分派、`profile_target` 的 Overview 匹配臂及只为它存在的源码契约测试；保留并改写通用的「`view_image` 对未知 purpose 报错」测试。同步 `src/api/db.ts` 的 `ImagePurpose` 联合类型（移除 `"overview"`）与注释；`editor_derived_image` 的 `"overview" | "grid"` 参数保持不变。

用 `rg` 自查除编辑器派生尺寸外不再存在 `ImagePurpose::Overview` / `render_overview` / `purpose.*overview` 调用；更新 `.agents/memory/FUNCTION-IMAGING.md` 如仍有「通用兜底」表述。

## Data & contracts

- `view_image` 的 `purpose` 不再接受 `"overview"`；其余 `grid` / `screen` / `original` / `full` 不变。`editor_derived_image` 仍只接受 `"overview"` / `"grid"`。
- `developed_derivatives` 若改变签名，属于 crate 内部 Rust API，调用方只有 `src-tauri/src/editor.rs` 与同文件测试；不改变前端或持久化契约。
- 不新增 DB schema、XMP 字段、profile 形状、缩略图档位、缓存格式或 IPC 命令；`DerivedStore` 仍为 8 组上限，`RenderState.derivedRevision/derivedPath` 形状不变。

## Files

- `crates/raybend/src/render/gpu.rs`：新增几何 CPU/GPU 自动化对照测试与适配器跳过逻辑。
- `crates/raybend/src/thumbnail/render.rs`：`developed_derivatives` 取消检查点、prepared 派生路径与测试。
- `crates/raybend/src/display/output.rs`：为 prepared working 派生暴露跳过空间阶段的内部入口（如需要）。
- `crates/raybend/src/display/mod.rs`：删除 `ImagePurpose::Overview` 及测试。
- `src-tauri/src/editor.rs`：会话级派生 worker、`DerivedRecipe` prepared 标记、legacy 派生源选择与测试。
- `src-tauri/src/editor_working.rs`：working 派生 effective source/参数选择与测试辅助。
- `src-tauri/src/work.rs`：跨 scope 取消与 variant 隔离回归测试。
- `src-tauri/src/develop.rs`：注释指向 `IMPERFECT` 的 scope 隔离口径。
- `src-tauri/src/thumbs.rs`：删除 `ImagePurpose::Overview` 分派与 `render_overview`，更新测试。
- `src/api/db.ts`：移除 `ImagePurpose` 的 `"overview"`。
- `.agents/memory/IMPERFECT.md`：登记跨 scope 取消与 AVIF 编码边界两条已知取舍。
- `.agents/memory/EDIT-GPU.md`、`.agents/memory/FUNCTION-IMAGING.md`：同步测试与 overview 清理后的现状。
- `.agents/implementations/2026-12-28_*`：新增本规格实施记录。

## Milestones

### M0 — 提交当前全部改动

在批准后立即提交当前工作树全部改动（含复审修复、实施记录、旧规格与验收账本），提交信息为 `feat: 编辑几何 GPU 化与总览/胶片带同源派生`。

验收：`git status --short` 干净；`git show --stat HEAD` 覆盖工作树所有改动；后续里程碑从干净基线开始。

### M1 — 删除通用 overview 死路径

执行「删除 universal overview」方案，保留 `SizeClass::Overview` 给派生 master；更新前端 `ImagePurpose` 类型与测试。

验收：`rg -n "ImagePurpose::Overview|render_overview|purpose.*overview" src-tauri crates/raybend src/api` 无残留调用（`editor_derived_image` 的 `"overview"` 尺寸参数除外）；`pnpm typecheck && cargo test -p raybend` 通过；`view_image` 未知 purpose 报错测试通过。

### M2 — 几何 GPU 自动化测试

在 `gpu.rs` 增加 CPU/GPU 几何对照矩阵、Fit/1:1 检查与无适配器跳过；`editor-offscreen` 保留。

验收：`cargo test -p raybend gpu_geometry`（或实际测试名）通过；在有适配器环境 8+ 组合全绿且记录最大像素差，无适配器环境明确打印跳过原因而非静默变绿；`pnpm lint:rust` 通过。

### M3 — 派生编码取消检查点

给 `developed_derivatives` 加入取消回调与 3 个检查点，working/legacy 调用方接入；新增取消测试。

验收：取消立即为真与第二检查点取消均在 grid AVIF 前返回取消错误；正常派生测试仍通过；`cargo test -p raybend` 通过。

### M4 — 会话级派生 worker

以单 worker + latest-only 队列替换每帧新线程；保留主帧先投递与 `Derived` 闸门。

验收：新增 worker 合并/取消测试通过；连续发送多个非交互请求时只处理最新未取消请求；`pnpm test:rust -p raybend-desktop editor` 通过。

### M5 — High NR 派生同源

实现 working/legacy prepared 源选择与 `prepared` 跳过空间阶段；补 recipe 选择与输出对照测试。

验收：High 命中时派生源与主帧同为 high source、不再重复镜头/降噪；High 等待/失败时派生与主帧 Fast 回退一致；`pnpm test:rust` 全 workspace 通过。

### M6 — 跨 scope 论证、测试与文档收尾

补充 `work.rs` 回归测试，写入 `IMPERFECT.md` 两条（scope 隔离与 AVIF 编码边界），同步 `develop.rs`/`EDIT-GPU.md`/`FUNCTION-IMAGING.md` 与实施记录。

验收：文档与代码现状一致；`git diff --check` 干净；本规格的剩余风险全部已处理或已登记为明确取舍。

## Verification

- Rust：`pnpm test:rust`（workspace 全量）；定向 `cargo test -p raybend gpu_geometry`、`cargo test -p raybend` 派生/几何测试、`pnpm test:rust -p raybend-desktop editor`。
- 前端：`pnpm typecheck && pnpm test`。
- 质量门：`pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n`、`pnpm lint:rust`、`pnpm build`。
- 产物门：若 M1–M5 触及 Rust/前端生产代码，执行 `pnpm debug:win && pnpm check:win`（按既有 HTTP/1.1 网络方案）。
- 自查：`rg -n "ImagePurpose::Overview|render_overview|purpose.*overview" src-tauri crates/raybend src/api` 无残留；`git status --short` 干净（除新实施记录与规格文件按流程提交外）。
- 人工验收仍归崔总：真机 20MP RAW 手感、overview/film 同版颜色、Windows GPU 帧时间与多 DPI。

## Risks

- **无 GPU 适配器环境测试跳过**：自动化测试沿用现有 `try_device` 跳过惯例，可能在 CI 无适配器时静默跳过；测试必须打印跳过原因，并在实施记录里写明本机是否真正执行了 GPU 断言。
- **High NR 存量数据路径**：High 入口已撤下但代码与旧栈仍在；prepared 源跳过空间阶段若漏传标志，会重复降噪导致派生偏软/偏锐；用 recipe 纯函数测试和输出对照测试兜底。
- **跨 scope 旧任务资源浪费**：保留 scope 隔离意味着旧 Global 任务仍可能完成一次旧 variant 渲染；已用 variant 指纹论证不会污染新缓存，但后台 CPU 浪费有界仍需真机观察；若成为瓶颈按 `IMPERFECT` 触发条件重做。
- **删除 overview 旧接口的兼容性**：前端正常编辑流程已不调用，但旧 IPC 名称可能出现在手工调试或旧脚本中；删除后返回未知 purpose 错误，属于预期行为，需在实施记录中说明。

## Open questions

无。崔总已确认：现在先提交当前全部改动；只收口本轮复审 6 项；直接删除通用 overview 死路；latest 预览保持 scope 隔离并补论证/测试。
