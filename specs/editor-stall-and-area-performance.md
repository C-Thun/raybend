# SPEC: 编辑退出阻塞、浏览取图饥饿与 area 交互性能收口

## Context

崔总反馈：进入编辑、调参数并建立几个控制点后退出，很容易看到 Rust 进程长期高负载，浏览等外部工作流也随之取不出图；同时，拖动参数后经常要数秒才看到画面变化。本单元需要同时解决生命周期、资源调度和交互性能，并留下足以区分「死锁、慢任务、重复工作」的运行证据。

这不是第一次出现同族症状。`.agents/implementations/2026-10-27_view-exit-render-diagnostics.md` 已记录真机探针：`editor_unbind_renderer` 曾等待 5.5 秒，随后 `view_image` 最长 18.3 秒、`thumb_get` 最长 12.9 秒；当时只补了分段日志，根因没有收口。本次不重复一轮纯观察，而是以这些数字为回归基线。

代码检查确认了第一处直接原因：`crates/raybend/src/thumbnail/render.rs::render_raw_file` 的 legacy 已编辑 RAW 分支把 `DecodePermit` 放在整个分支的作用域里，许可不仅覆盖解码，还覆盖缩放、完整显影和编码。全进程只有一条 RAW 管道，所以后台一次带 area 的预览刷新，会让其他 RAW 的内嵌小图也等待到这些后续工作全部结束。

V2 的 `decode_working_source` 已在解码函数返回时释放许可，因此这一处特定的许可作用域问题主要影响 legacy；优先级未贯通、退出 join 和后台取消缺口则同时影响两条路径。

代码检查确认了第二处直接原因：后台调度优先级没有贯通到 RAW 解码。`develop_preview_refresh` 虽以 `Priority::Warm` 进入 `WorkQueue`，`render_file_with_profiles` 与 `render_raw_file` 却把解码优先级硬编码为 `Normal`；因此「后台低优先」只影响 WorkQueue 内部排队，不能兑现原规格中的「快照/批量 = Low」。

退出路径存在独立的等待源：`editor_unbind_renderer` 同步 join 渲染线程，渲染线程退出时又 join 显影线程；显影线程会完成当前任务，并可能再合并执行通道里剩余的一批任务。普通 area 显影没有取消检查点，所以一次退出可能等待多个全尺寸 CPU 帧。

现有取消也没有覆盖运行中的后台任务：`WorkQueue::cancel(key)` 只扫描尚未运行的队列，运行中任务的 token 不在其中；邻图预热又丢弃了返回的 token。`issue_sources_prepare` 和 latest 预览闭包没有有效的阶段取消，因此前端 `previews.dispose()` 只能丢弃 JS 等待者，不能停止 Rust 工作。

调节延迟有明确的快速路悬崖：`WorkingPreview::render` 一旦发现非退化 area 链，就从「复用源纹理 + 更新 GPU 影调表」退到 CPU 全画幅管线。V2 这条路还会把 f32 工作图转成 16bit、跑完整层链后再转回 f32；镜头、降噪等空间阶段也无法继续沿用快速路的 neutral 缓存。建立控制点后拖任何参数都变慢，正是这条路径的必然结果。

空层还有一个小型悬崖：`LayerStack::is_degenerate()` 目前只判断额外层数组是否为空，新建一个尚未调整或已经停用的层也会关闭 GPU 快速路，尽管 CPU 层链本身已有「无有效层则旁路」的逻辑。

现有日志能看取图总耗时、解码许可等待和显影总耗时，但缺少同一 job 的入队/开始/完成/呈现关联、RAW 许可实际持有时长、WorkQueue 运行中任务与取消结果、显影阶段进度。基于现有代码可以确认上述缺陷，但不能在缺少新现场证据时武断宣称「本次绝不存在死锁」。

最可能的主链是：松手触发派生预览 → 后台以 Normal 竞争唯一 RAW 许可（legacy 还把许可延长到 CPU 显影和编码）→ 浏览取图排队；退出又 join 不可取消的显影任务。area 让每一环都更慢，因此这一现象容易复现而非随机。

## Goal

完成同一组「调参数 + 建控制点 + 立即退出 + 浏览其他照片」操作后，退出不再等待完整显影或派生编码，旧任务会被取消或与前台正确共享，浏览取图不会被后台解码后的 CPU 工作堵住；最终编辑结果仍只保留一份低优先派生缓存任务。常规 V2 area 编辑回到原尺寸 GPU 快速路，日志能用同一身份还原一次请求从触发到呈现的完整时间线。

## Scope

本单元包含：
- 可重复的性能基准、端到端任务日志和轻量慢任务看门狗。
- RAW 许可作用域修正、调用方解码优先级贯通和许可持有计时。
- 编辑退出、显影任务和编辑派生后台任务的协作式取消与生命周期收口。
- 「浏览优先」的退出缓存策略：作废旧显影与预热，只保留最终 latest 的一份低优先 1920/384 派生任务。
- V2 `WorkingPreview` 的 area 逐像素链 GPU 化、空/停用层快速路修复、CPU 对照与设备恢复。
- 与上述改动对应的单元测试、离屏对照、Windows 真机测试清单和文档更新。

本单元明确不包含：
- 不新增交互预览分辨率档，不在拖动时换小图，不改变「任何看图一律原图像素、缩放平移不重新出图」的既有红线。
- 不把锐化、动态反差、几何、镜头或 High/BM3D 一并 GPU 化；这些阶段存在时仍走既有慢路，但必须可取消、可诊断。
- 不新增封闭控制点、蒙版、画笔或影响面可视化，不改控制点的种子、容差和层顺序语义。
- 不重做界面，不新增设置项或 UI 组件，不改变现有「调节响应率」偏好。
- 不改数据库 schema、编辑栈/XMP/preset 数据形状，不取消或延迟用户编辑落库。
- 不做通用卡死 minidump、自动上传或新的诊断服务；本单元只使用既有本地、脱敏、有界日志通道。
- 不承诺 RAW 首次冷解码、损坏文件、驱动无响应等外部等待为零；这些情况必须留下明确证据。

## Decisions

- D1：本次按崔总拍板做完整收口，低风险调度/生命周期修复与 area GPU 化在同一单元分阶段交付，不只再加一轮日志。
- D2：退出后的资源策略采用「浏览优先」。编辑落库必须完成；旧显影、邻图预热和原始源预热可取消；最终 latest 只保留一份低优先派生缓存任务。
- D3：RAW 许可只包住 worker 解码调用。解码完成后先释放许可，再做缩放、显影、几何和编码，任何调用方都不得扩大这个作用域。
- D4：解码优先级由调用场景显式传入，不能用线程局部变量或隐式全局状态猜测。编辑器当前照片 = High，浏览/看图 = Normal，预热/快照/批量 = Low。
- D5：退出编辑不得 join 一个可能还在 RAW worker、CPU 管线或驱动调用里的显影线程。渲染会话可以同步收掉自己的 GPU 资源，显影线程收到停止后在检查点退出，发送失败即自然收尾。
- D6：取消是正常控制流，不是错误，不弹 Toast、不写错误缓存。已被新参数取代的任务与退出会话的结果一律丢弃，不能覆盖新帧。
- D7：用户编辑的 DB commit/persist 链不属于可取消渲染任务；任何退出优化都不得丢编辑、撤销节点或改变 latest 的持久语义。
- D8：同一派生 key 若已被浏览等前台请求接管，退出编辑只解除编辑侧兴趣，不取消前台仍在等待的执行；没有其它兴趣者的编辑预热才可真正中止。
- D9：area GPU 化扩展现有 `GpuTone`/`spike.wgsl` 路径，继续使用四个 bind group，不新增第五组、不创建第二套图像管线和前端算法。
- D10：GPU 快速路只移除 area 这一项限制；High、锐化、动态反差和非恒等几何仍按原判据回退 CPU。回退原因必须可记录，不用降分辨率换时间。
- D11：CPU 层链继续作为正确性参照和回退。V2 area 的既有 16bit 中转及 0..1 裁剪违反 `specs/editor-area.md` 的层间不夹取契约，应借共享 f32 求值一并消除；因此产生的离线像素变化按既有纪律抬 `PIPELINE_VERSION`。
- D12：日志只走现有本地 writer，默认记录慢事件与状态变化，详细事件放在 DEBUG；不得每帧同步写盘、记录原始路径或绕开既有脱敏与容量上限。
- D13：真身缓存最终仍由统一编码出口强制 JPEG q92；`render_full_cached` 传入 AVIF 只是误导性的无效参数，不列为本次性能根因，顺手改成真实意图并加格式断言即可。

## Approach

### 1. 先建立可关联的事实链

给每次编辑会话分配内存级 `session_id`，沿用现有 `job.id` 与 `params_rev`。从 `SetParams/SetPhoto` 接收、DevelopJob 入队、显影开始、阶段完成、结果丢弃、GPU 准备、最终呈现到 Stop，都带同一组 `session/job/rev`。

DevelopJob 增加内部创建时间与取消句柄，日志拆出 `queue_wait_ms`、`develop_ms`、`present_wait_ms`、`total_ms` 和终态。终态至少区分 `presented / superseded / cancelled / failed`，避免把「旧结果被正确丢弃」误报成渲染失败。

RAW 许可增加用途、优先级、等待时长和实际持有时长。看门狗只观察 `editor-develop` 与 WorkQueue 的当前阶段：持续 5 秒记 WARN，15 秒记 ERROR 和队列快照，之后按低频节流重复；它不按耗时强杀合法任务，也不自动生成 dump。

WorkQueue 记录 `enqueue/start/finish/cancel`、key、优先级、编辑 scope、排队/在飞数量和取消来源。相同 key 合并仍保留现有日志，但补充「执行被谁保留、等待者被谁解除」的终态。

### 2. 缩窄 RAW 许可并贯通优先级

把 `render_raw_file` 的两条已编辑 RAW 分支改成明确的解码块：在块内取得许可、锁 worker、拿回解码缓冲，离开块立即 drop；后续 `LinearImage` 转换、显影和编码都在块外。

为共享渲染入口增加显式渲染选项，至少携带 `EncodeFormat` 与 `DecodePriority`，取消检查作为执行上下文传入。`render_profile_cached`、`render_full_cached` 和 `render_file_with_profiles` 沿调用链传递，不在底层重新硬编码 Normal。

`develop_preview_refresh`、邻图预热、issue/批量快照传 Low；`view_image`、`thumb_get` 传 Normal；编辑器真帧与过渡帧传 High。WorkQueue 的 Warm/Batch 与 RAW Low 的映射只在调用边界做一次，避免两套优先级各自漂移。

补一个可注入执行顺序的测试缝，断言事件严格为 `acquire → decode → release → develop → encode`。这项测试直接守住本次最重要的回归，而不是只用真机秒数间接猜测。

### 3. 把退出改成可取消、无重 join 的生命周期

Session 持有当前显影任务的取消句柄。新 `SetPhoto/SetParams` 取代旧任务时先取消旧句柄；清空照片和 Stop 也取消当前句柄。`develop_loop` 仍保留现有合并逻辑，但在合并前、解码后、每个空间阶段后以及行块循环中检查取消。

核心 crate 提供取消感知的显影包装，现有导出/离屏入口以「永不取消」复用同一实现。行并行仍在既有 scoped threads 内完成，收到取消后各块尽早返回；不为每个像素加原子操作，只在行块或固定行距检查。

`run_session` 收到 Stop 后取消当前任务、关闭 develop sender，不再 join 显影线程。显影线程不得持有窗口、surface、GpuContext 或 DB 事务；晚到的 `commands.send` 在 receiver 销毁后失败并退出。渲染线程自身的 join 只等待命令循环与 GPU 上下文收尾。

RAW worker 进程调用和个别驱动调用不能假装可抢占。退出 UI 不等待它们，许可仍由 RAII 正确释放；看门狗记录它们何时开始、何时结束，重新进入编辑时的新解码仍遵守 High 优先级。

### 4. 收口 WorkQueue 与退出派生任务

扩展 WorkQueue 的在飞记录，使运行中 token 也能被取消，并引入轻量 `WorkScope::Editor(session_id)`。scope 记录执行兴趣与等待兴趣，取消编辑 scope 时先移除排队项，再取消没有其它兴趣者的运行任务；共享给前台的 key 继续执行。

给 `issue_sources_prepare`、邻图 latest 预热和编辑 latest 刷新接上 scope 与阶段检查。缓存写入前再次检查 scope、源签名和 catalog 代际；已取消任务不得把旧编辑结果写回缓存。

把 EditorWorkspace 的离开收尾集中到一个明确流程：先让未落库编辑进入既有 persist 链，再按「上一资产 + 最后 rev」安排一次最终 latest 刷新；其它预览 pending、邻图预热和原始源预热按 scope 取消，组件销毁后不再由多个 effect cleanup 重复补刷。

最终 latest 任务不随 `previews.dispose()` 或 Editor scope 取消被误删。离开前先把最后 rev 对应的一项提升为不属于已销毁会话的全局 Warm 派生任务，再取消 Editor scope 的其余工作；它使用最后提交后的 stack/key，以 RAW Low 运行。同 rev 的 confirm 刷新、退出刷新和浏览请求继续通过现有 key 单飞合并，不另建第二份缓存路径。

### 5. 将 area 逐像素链接入现有 GPU 快速路

从现有 `PreparedArea`、`LayerChain`、`WorkingTonePlan` 生成共享的 GPU 描述。每层包含线性/显示/高光基线表、曲线与色度参数、层类型、启停、透明度和控制点种子/容差；默认层位置与 LUT 位置直接沿用现有 LayerStack，不在 WGSL 另定顺序。

扩展 `GpuToneDescription` 表达默认层与额外层，`GpuTone` 在 group(2) 内增加 area uniform 与纹理数组绑定。`render/area.rs` 只负责表和 uniform 的打包，由现有 tone 资源管理器调用，不新建 render pass 或第二条呈现管线。

`spike.wgsl` 按既有列表顺序循环最多 33 层。控制点从本层输入 `prev` 计算 Y′CbCr 权重，复用同一传递函数表与 `PointWeightConfig`；权重近似零时跳过本层。默认层执行到其位置时仍只在那里应用 LUT，参照帧继续通过 image config 关闭 tone/area/LUT。

V2 CPU area 路直接复用 LayerChain 的 f32 求值，不再先量化成 u16 线性图。这样 CPU/GPU 都遵守层间不夹取，GPU 不需要复制一个「为了匹配旧中转误差」的不同算法。

WorkingPreview 保留现有 neutral 源缓存，并缓存最近一次各层的 GPU 描述。参数任务按内容比较，只重建和上传变化的层；未变化的控制点层、默认层之外的层不重复付表构建成本。空层、停用层和完全恒等层不再关闭快速路。

设备恢复时，area uniform、表纹理和绑定组随 `DeviceResources` 整套重建。资源准备失败走现有 CPU 回退或监督器错误通道并记原因，不能空白、冻结或悄悄换低分辨率。

### 6. 用同一组场景做前后对照

扩展 `develop-probe` 输出「MP / 层数 / 有效控制点数 / CPU ms」，扩展 `editor-offscreen` 做 CPU/GPU 像素对照。真实 Windows 场景使用同一张 24MP RAW、同一编辑栈和同一响应率设置，先记录基线再记录修改后结果，不把合成小图数据冒充真机手感。

真机报告分别给冷首帧、热源参数帧、退出、其他照片小图和最终派生缓存五组数字。冷首帧与热交互不混为一个平均数，High/锐化/动态反差等慢路也单独列，不用一个漂亮均值掩盖仍然存在的阶段。

## Data & contracts

编辑显影的内部状态机固定为：

```text
queued → developing → awaiting_present → presented
   │          │              │
   └──────────┴──────────────┴→ superseded | cancelled | failed
```

`superseded` 表示已有更新 job，`cancelled` 表示所属会话/scope 被撤销，二者都不进入用户错误通道。只有当前 session、当前 job 且未取消的结果可以更新 `applied_params_rev` 或缓存。

调用场景与解码优先级的唯一映射为：

| 场景 | WorkQueue | RAW DecodePriority |
| --- | --- | --- |
| 编辑器当前照片 / 过渡帧 | 不经过批量队列 | High |
| 浏览小图、view/full、用户直接等待的定稿 | Foreground 或现有直接 blocking 路 | Normal |
| 最终 latest、邻图预热 | Warm | Low |
| 原始源预热、批量快照 | Batch | Low |

每条慢任务日志至少带 `session_id`、`job_id`、`rev` 或 `work_key`、`stage`、`elapsed_ms`、`outcome`；RAW 另带 `priority/wait_ms/held_ms`，WorkQueue 另带 `queue_depth/inflight/scope`。路径只通过现有 redact/logger 输出，不新增文件身份采集。

GPU 描述是进程内派生数据，不进 DB、preset 或 XMP。area 上限继续引用现有 `MAX_AREAS = 32`，GPU 数组长度由它派生，不登记第二个层数常量。

本单元不改 IPC 的持久数据契约；若为诊断给 `RenderState` 增加可选字段，必须保持 camelCase、向后兼容且不在界面新增固定说明文字。

## Files

- `crates/raybend/src/thumbnail/render.rs`：缩窄 RAW 许可、传递显式优先级、增加阶段取消；若 f32 area 修复改变离线像素，同处抬管线版本与签名字面量。
- `crates/raybend/src/raw/worker.rs`：许可用途、wait/held 计时与慢事件；不改 worker 协议版本。
- `src-tauri/src/thumbs.rs`：按浏览/预热场景传优先级，接 scope，保持唯一取图与缓存实现。
- `src-tauri/src/develop.rs`：latest 刷新使用 Warm + Low、最终 rev 单飞和缓存写前取消检查。
- `src-tauri/src/work.rs`：运行中取消、Editor scope、共享 key 兴趣管理、状态快照和慢任务日志。
- `src-tauri/src/editor.rs`：job 时间线、协作取消、Stop 不再 join 显影重活、会话/邻图清理。
- `src-tauri/src/editor_working.rs`：V2 取消检查、area GPU 描述接入、快速路/回退原因日志。
- `src/workspaces/editor/EditorWorkspace.tsx`：收敛退出收尾，只安排一次最终 latest，不重复补刷、不等待派生渲染。
- `src/lib/preview-queue.ts` 与 `src/lib/preview-queue.test.ts`：明确 dispose、最终保留任务和共享等待者语义。
- `crates/raybend/src/develop/{areas,pipeline,working}.rs`：有效层判据、共享层描述、f32 CPU 对照和行块取消。
- `crates/raybend/src/render/working_preview.rs`：保留 neutral 缓存、按层复用描述、调整 fast gate。
- `crates/raybend/src/render/area.rs`（新增）：只负责 area 表/uniform 打包；现有类型不提供 33 层纹理数组的 GPU 布局，且本模块不形成第二套渲染流程。
- `crates/raybend/src/render/{tone,gpu,upload}.rs` 与 `crates/raybend/src/render/spike.wgsl`：group(2) 资源、层循环、按需上传和设备恢复。
- `crates/raybend/examples/{develop-probe,editor-offscreen}.rs`：扩展现有探针，不新增平行基准程序。
- `.agents/memory/{EDIT-GPU,DEBUGGING}.md`、`specs/editor-area.md`：更新 GPU 账本、日志判读和实现后的性能/精度说明。
- `.agents/implementations/`：每个完成阶段写实际验证与真机待验项，不把目标数字写成已达结果。

## Milestones

### M1 — 可复现基准与任务时间线

完成 job/session/work key 关联、RAW wait/held、WorkQueue 状态与慢任务看门狗，扩展基准探针并记录同机基线。

验收：一次参数拖动能从日志还原入队到呈现的各段耗时；一次退出能区分渲染 join、显影、RAW 许可和派生队列；日志不泄原始路径、不按帧刷屏。

### M2 — RAW 许可与调度优先级

完成许可作用域修正、渲染选项贯通、High/Normal/Low 映射和真身格式断言。

验收：顺序单测证明 develop/encode 发生在许可释放之后；后台预览使用 Low，浏览使用 Normal，编辑使用 High；既有取图像素与缓存键除预期版本变化外不变。

### M3 — 退出生命周期与派生缓存

完成显影行块取消、Stop 无重 join、WorkScope、共享 key 前台保留和单一路径的最终 latest 刷新。

验收：阻塞中的 CPU 显影能被新参数和 Stop 提前终止；退出不等待非抢占调用；同 rev 只保留一个最终派生任务；浏览接管同 key 后不被编辑退出误取消；persist/undo 测试全部保持原语义。

### M4 — area f32 对照与 GPU 快速路

完成有效层判据、V2 f32 CPU 层链、GPU 描述、WGSL 层循环、按层复用和设备恢复；按实际像素变化决定是否抬 `PIPELINE_VERSION`，若变则必须同批完成。

验收：1/3/32 层、默认层在第 1/中间/最后位置、全图层/控制点、曲线/色度/高光、负值与 >1、启停/空层均有对照；常规 8bit 输出 CPU/GPU 最大差 ≤1/255；参照帧不套 area/LUT，设备恢复后仍能出正确帧。

### M5 — 全质量门与 Windows 前后对照

跑完整 Rust/前端质量门、Windows debug 构建和探针，形成同机前后报告，再交崔总做真实照片与交互验收。

验收：所有自动测试通过；Windows 产物与 worker 配套；报告区分单元/离屏已验证和未经人类验证，不以 Agent 截图代替性能与色彩验收。

## Verification

自动测试至少新增：
- RAW 许可在显影/编码前释放，priority 从各调用场景正确到底层。
- 新参数取消旧任务、Stop 取消当前任务、取消不弹错且不投递旧帧。
- WorkQueue 运行中取消、排队取消、scope 取消、共享 key 前台接管、同 key 单飞不回归。
- 退出只保留最终 latest 一次，dirty persist 失败时不拿旧栈生成新缓存。
- 空/停用/恒等层保持快速路；未变化层复用描述和上传资源。
- area CPU/GPU 离屏矩阵、控制点权重边界、默认层/LUT 次序、参照隔离和设备恢复。
- 全尺寸缓存输出仍真实为 JPEG q92，避免调用参数与出口行为再次漂移。

质量门命令：

```bash
pnpm test:rust
pnpm typecheck && pnpm test
pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n
pnpm build
pnpm debug:win
pnpm check:win
```

Windows 真机采用同一 24MP RAW 的热源场景，至少覆盖「仅默认层 / 3 个控制点 / 32 层压力」三组。仅默认层与 3 个控制点、且没有 High/锐化/动态反差/几何时，目标为连续拖动的 gesture-to-present p95 ≤150ms；32 层只先记录实测，不用未经验证的承诺凑指标。

退出目标为：在可取消 CPU area 任务运行时，unbind 不再出现秒级 join，同机 p95 ≤300ms；RAW worker 或驱动内部的非抢占等待单独报告，但不得通过 join 卡住工作流切换。

后台最终 latest 运行时，浏览另一张 RAW 的内嵌小图不得再等待前一张的显影/编码。用 RAW `held_ms` 和顺序测试证明许可只覆盖解码，再用真机前后数字确认资源竞争确实下降。

崔总的人工验收场景：
- V2 RAW：三个控制点后分别拖全局参数、当前层参数和容差，立即退出并浏览其他 RAW/JPEG。
- legacy RAW：重复上述流程，确认调度与退出改善，记录仍属 CPU 慢路的交互差异。
- High 降噪与镜头/锐化/动态反差各开一项，确认退出可返回、慢路原因有日志、最终缓存不丢。
- 最终 latest 正在生成时立即打开同一张 browse view/full，确认共享而非取消或重复渲染。
- 多显示器/DPI 与设备恢复后，确认 area 像素、参照帧、覆盖层和色彩没有回归。

## Risks

1. **GPU 与 CPU 在层间域外值、控制点边界和 LUT 位置出现差异。** 缓解：先恢复共享 f32 CPU 参照，再做 1/3/32 层离屏矩阵；离线像素变化同批抬管线版本，失败时保留 CPU 回退，绝不靠夹取或降档掩盖。
2. **取消共享 key 误伤浏览，或退出收尾漏存/重复生成。** 缓解：WorkScope 分离执行兴趣与等待兴趣，前台接管即保留；persist 独立于渲染取消；用 rev/key 和前端队列测试钉住「只留最终一份」。
3. **显影线程分离后延长资源生命周期，或日志自身造成热路径开销。** 缓解：显影线程不持窗口/GPU surface/DB 事务，receiver 断开即收尾并记录延迟退出；检查点有界，日志走既有有界 writer、慢事件优先且 DEBUG 可关。

## Open questions

无。交付范围与退出缓存策略已由崔总拍板；真实性能数字和视觉/色彩正确性按既有分工留待 Windows 人工验收，不作为规格歧义。
