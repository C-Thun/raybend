# SPEC: 编辑实时性、几何 GPU 化与 overview / film thumb 同源

## Context

崔总 2026-12-28 反馈：编辑区与 overview 显示不一致，20MP 照片调色轮需要数秒；松手后 overview 与胶片带小图反而先变，但颜色与主图不同。随后明确胶片带中的小图也是同一问题，并要求「按彻底解决问题的方向处理」。

代码与真机日志已经确认：

- `thumbnail::render` 的 Overview 快路把 RAW 内嵌、已机内显影的 JPEG 当作 8-bit sRGB 底，再套编辑栈；主视口从完整线性 RAW 显影，并且 Overview 没有冻结色彩时主动跳过 V2。
- overview 只按 path 从数据库重新取 Latest/SOOC/RAW，不知道前端正在查看的命名 issue。
- editor 下方 film 与其他胶片带共用 384 Grid thumb，但当前张 confirm 后通过独立 `thumb_get` 再取栈、解码、显影，和主视口不是同一 revision 的派生结果。
- `WorkingPreview` 一旦存在非恒等 crop/rotation 就关闭 GPU 快速路；之后普通调色也整幅 CPU 重显影并重采样。
- `editor_set_params` 每次新建 `Arc<LutChain>`，GPU 却按 Arc 身份复用，导致未变化的 LUT 图集重复构建与上传。
- 定稿库/快照自愈跟随每个 develop revision；旧 latest 派生任务不能在新 revision 到来时及时让路。
- 前端拖动合并、100ms 限流与松手尾值发送仍存在；缺的是稳定的全分辨率快速路和派生任务背压，不是再补一个 300ms 主图防抖。

本单元同时修正确性与交互架构，不用内嵌 JPEG、1920 小图或另一套色彩近似换取表面速度。

## Goal

1. 主视口、编辑器左下 overview、编辑器下方 film 的当前 thumb 使用同一当前栈、同一真源和同一派生 revision；命名 issue 与未落库帧也不例外。
2. 非恒等 crop/rotation 不再让普通 V2 调色掉出 GPU；原图纹理保持完整，几何只在采样坐标与输出画幅上生效。
3. LUT、tone、area、neutral 等未变化资源真正复用；过期任务不呈现、不覆盖新派生图。
4. 后台持久缓存仍可低优先生成，但不阻塞主帧，不让每个拖动 revision 都触发定稿扫描和一串过时工作。
5. 保留原图看口红线；若重空间阶段仍需 ROI，只能做原分辨率可见块 + halo，不能新增低分辨率看图档。

## Decisions

- D1：overview 的「有编辑也用内嵌 JPEG」与「无冻结色彩就跳过 V2」从产品契约中废除。384/640 只是输出尺寸，不是另一套像素来源。
- D2：editor 当前张的 overview 与 film thumb 由当前非交互显影任务派生。显影线程复用已解码源，在小图上执行同一 CPU 参照管线；主帧先投递，派生编码另行执行。两者由同一份已显影 RGB master 编码，不能再分别套栈。
- D3：派生结果使用单调递增的 `derivedRevision` 与 path 共同标识；新交互 job 取代旧 job 后，迟到派生结果丢弃。前端同一 revision 同时刷新 overview 与当前 film thumb，其它胶片带项目仍走共享缓存。
- D4：派生结果是编辑会话内即时显示数据，不冒充 browse 的持久 thumb。退出/空闲后的 latest preview 与 thumbs.db 仍由统一持久缓存路径生成。
- D5：crop/rotation 的交互几何移到现有 WGSL 图像采样。输出 quad 使用 `geometry.output_size`，源纹理保留原始尺寸；area/local-tone 使用几何前的源 UV。CPU 几何保留给导出、离线缓存与参照测试。
- D6：旋转/裁切采样与 `geometry::apply_rgb` 使用同一逆映射；锐化仍在几何前的完整源上执行，最终视口趟再做几何，不改变阶段顺序。
- D7：LUT 链按有序 enabled id + strength + LUT 文件 Arc 身份做语义缓存。链未变必须复用同一个 `Arc<LutChain>`；强度变化只更新必要数据，不把普通全局调色误判成 LUT 内容变化。
- D8：主图参数通道继续 latest-only；派生编码不得拖延主 `DevelopOutcome`。定稿自愈只在照片/定稿列表或 confirm 后运行，不跟随每个拖动 revision。持久 PreviewQueue 同内容单飞，新内容立即 replacement；旧等待者转交最新任务，旧 gate/late finally 不得重启或清除新任务。
- D9：本单元不引入新的 UI 组件、DB schema、XMP 字段、profile 形状或第二套缩略图持久缓存；RenderState 只增加可选派生身份，保持 camelCase 与旧数据兼容。

## Approach

### 1. GPU 采样几何

- 扩展唯一图像 uniform：输出尺寸、源纹理尺寸、crop 与旋转参数；恒等几何时保持原采样路径。
- WGSL 从输出 UV 求源 UV。几何激活时对四个源 texel **分别先显影、再双线性插值**，避免非线性曲线与插值交换顺序；恒等帧继续使用现有最近邻/过渡帧采样规则。
- `fs_develop` 保持恒等几何，确保锐化前导仍处理完整源；`fs_main` 对原图或锐化结果应用同一几何。
- `DevelopedImage` 显式区分「几何已经烘进 CPU 像素」与「由 GPU 采样」；legacy、过渡帧、参照帧不得意外套两次。
- `WorkingPreview` 的快速路不再把 geometry 作为关闭条件；只有确实需要 CPU 烘焙的路径才执行 CPU 几何。

### 2. 当前帧派生 overview / film thumb

- 非交互 V2/legacy 显影任务额外准备一个 latest-only 派生请求；输入来自会话缓存源与当前 job，不读磁盘、不查数据库。
- 在小尺寸源上运行同一参照管线，得到 sRGB master；由 master 一次派生 640 JPEG overview 与 384 AVIF Grid thumb。
- 主帧先发送；派生线程在取消检查点后发送独立 `Derived` 命令。渲染线程只接受当前 job，并写入有界会话缓存。
- 新 IPC `editor_derived_image(path, revision, size)` 只读该缓存。RenderState 发布 `derivedPath/derivedRevision`，不携带图像字节。
- EditorWorkspace 在两个尺寸都就绪后同时刷新两队列；当前张 loader 只读对应派生 revision，其它胶片带路径仍用 `thumb_get`。
- 移除 confirm/undo 后当前张的独立 overview/thumb 重渲触发。持久 latest 队列继续负责退出后的缓存完整性。

### 3. LUT 与后台任务收口

- 扩展编辑器 LUT cache，缓存完整链语义键和最终 Arc；只有真实链变化才重建。
- 定稿库查询保留界面需要的当前栈匹配，但快照自愈拆到低频动作；不在每个 develop revision 后调用。
- latest preview 同内容单飞，新内容立即 replacement；旧 Tauri 调用只在后台收尾，旧等待者转交最新任务。新后端任务以 `keep=new key` 通过 scope/token 取消同资产旧 key，不使用可能迟到的全前缀取消 IPC；无法抢占的底层调用完成后不得写旧缓存。
- 高频主图不增加 300ms debounce。后台派生持久缓存可等待操作稳定，主视口不能等待它。

### 4. 测量与后续空间 ROI

- 日志区分主显影、派生生成、丢弃与发布，使用同一 session/job/rev/derivedRevision。
- 普通调色验收覆盖无几何、裁切、旋转、LUT、area 与 undo/redo；重空间阶段单独测量。
- 若 GPU 几何与 latest-only 背压后锐化/动态反差仍不达帧级，再在同一渲染线程实现原分辨率可见块 + halo；不先新增预览分辨率档。

## Data & contracts

```text
DevelopJob(session, job, paramsRev, interactive=false)
  ├─ Developed(main frame) ───────────────────────→ 主视口
  └─ Derived(job, paramsRev, master derivatives) → 仅当前 job
                                                   ├─ overview 640 JPEG
                                                   └─ current film thumb 384 AVIF
                                                   derivedRevision += 1
```

- `derivedRevision` 是进程内单调序号，不是 DB revision、profile hash 或持久缓存版本。
- 派生缓存最多保留最近 8 组；path + derivedRevision 缺一不可。换照片时旧图可留守，但只有新 path 的派生发布后才替换。
- GPU 几何 uniform 是进程内渲染数据，不进编辑栈之外的存储；`EditGeometry` 仍是唯一业务事实。
- XMP、profile hash、issue schema、导出与定稿语义不变。

## Files

- `crates/raybend/src/render/{gpu.rs,spike.wgsl,working_preview.rs}`：GPU 几何、uniform、快速路与离屏对照。
- `crates/raybend/src/develop/geometry.rs`：共享逆映射所需数学与测试。
- `crates/raybend/src/thumbnail/render.rs`：从已显影 master 编码 overview/Grid，不再为 edited Overview 选择内嵌近似。
- `src-tauri/src/editor.rs`、`editor_working.rs`：派生任务、会话缓存、GPU 几何帧契约与 IPC。
- `src-tauri/src/lut.rs`：稳定链 Arc 缓存。
- `src/api/{editor.ts,types.ts,dto-contract.json}`：派生身份和取图命令类型。
- `src/workspaces/editor/EditorWorkspace.tsx`：双队列同 revision 刷新与低频自愈。
- `src/components/ui/thumb-queue.ts`：仅在有需要时扩展预载/替换能力，不另建队列。
- `crates/raybend/examples/editor-offscreen.rs`：crop/rotation/锐化/LUT/area CPU-GPU 对照。
- `.agents/memory/{EDIT-GPU,FUNCTION-IMAGING}.md`：实现后的唯一现状口径。

## Verification

- 几何：identity、中心/偏裁切、任意角度、90 度、旋转+裁切、1:1 与 fit、锐化前后顺序；CPU/GPU 常规 8-bit 最大差 ≤1/255（半精度既有容许差单列）。
- 快速路：非恒等 geometry 下普通调色仍复用同一 neutral/source Arc，不调用 CPU 全幅成片。
- LUT：相同链多次 IPC 返回同一 Arc；真实 id/顺序/开关/strength 变化才更新。
- 派生：命名 issue、未落库非交互帧、undo/redo、crop/LUT 均来自当前 job；旧 job 迟到结果被丢弃；overview 与 Grid 由同一 master 产生。
- 前端：当前 film thumb 与 overview 同 revision 刷新，其它路径仍走共享 thumb；旧 URL 在新图解码前留守。
- 后台：拖动 revision 不再触发自愈；过期 latest 任务不写缓存；confirm/persist/undo 语义不变。
- 质量门：`pnpm test:rust`、`pnpm typecheck && pnpm test`、三项 lint、`pnpm build`、`pnpm debug:win && pnpm check:win`。

## Acceptance

- 同一张 20MP RAW，裁切后调色轮连续拖动仍持续更新；普通调色不以 4–5 秒全幅 CPU 帧为正常路径。
- overview 与当前 film thumb 不再从内嵌 JPEG/独立 DB 栈提前给出另一套颜色；它们只显示当前主帧对应的派生 revision。
- 命名 issue 与 SOOC/RAW/latest 切换后三者一致；命名 issue 不被静默写回 latest。
- 后台 1920 AVIF 可以较慢，但不阻塞主图、浏览或退出；持久缓存最终完整。

## Implementation status（2026-12-28）

实现与自动质量门已完成。独立复审发现的旧取消 IPC 误伤新 key、replacement 等待者提前完成、
旧 gate 重启过期任务、派生读取不重试四类竞态均已修复并补测试。

- `pnpm test:rust`：核心 1725 passed；desktop 215 passed；worker/crashpad/doctest 等目标全绿。
- `pnpm typecheck && pnpm test`：1466 passed。
- `editor-offscreen`：8 组几何 × 有无锐化 CPU/GPU 最大差均为 1/255；原有 area/LUT/local-tone/设备恢复对照全过。
- 三项前端 lint、`pnpm lint:rust`、`pnpm build`、`git diff --check` 全过。
- Windows 依赖下载遇到 crates.io HTTP/2 reset，改用 `CARGO_HTTP_MULTIPLEXING=false` 后构建成功；
  `pnpm check:win` 确认主程序、内嵌 dist 与 raw worker 配套。
- 真机 exe：`/mnt/c/rb-target/raybend/debug/raybend-desktop.exe`。

仍归崔总人工验收：20MP/24MP 真实 RAW 的连续色轮手感、overview 与当前 film thumb 的同版颜色、
命名 issue/undo/crop/LUT 组合、Windows GPU present/fence、重空间阶段是否仍需原分辨率 ROI、多显示器/DPI。

## Open questions

无。真实 Windows GPU 帧时间、色彩观感和多 DPI 由崔总按既有分工验收；Agent 以单元/离屏测试与配套构建为完成边界。
