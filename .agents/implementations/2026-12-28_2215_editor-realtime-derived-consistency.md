# 2026-12-28T22:15+08:00 — 编辑几何 GPU 化与总览/胶片带同源派生

完成 2026-12-28 诊断后的彻底修复，规格见 `specs/editor-realtime-derived-consistency.md`。

## 改动范围

- 废除 Overview「RAW 内嵌机内 JPEG + 8bit 准线性再套栈」及跳过自动 V2 的近似快路；通用 Overview 兜底也回到真实源/V2。
- 当前非交互 V2/legacy 显影任务复用会话已解码源，主帧先投递，再在小图上走同一参照管线；同一 sRGB master 派生 640 JPEG overview 与 384 AVIF 当前 film thumb。
- 新增 `derivedPath/derivedRevision` 与 `editor_derived_image`；会话派生缓存有界 8 组，按 path+revision 隔离。EditorWorkspace 两种字节就绪后同版刷新，读取失败最多 4 次有界退避重试。命名 issue 不再回读 DB latest。
- crop/rotation 进入 GPU 最终采样：144B 图像 uniform 分离输出尺寸/源尺寸，WGSL 与 CPU `apply_rgb` 共用逆映射；四个源 texel 分别显影后再双线性，锐化前导保持恒等几何。legacy、transition、reference 与 CPU 烘焙帧不双套几何。
- `WorkingPreview` 不再因 geometry 关闭快速路；修复 Working 帧规范化时误清 local-tone。
- LUT 最终链按有序 LUT Arc 身份+strength bits 复用，普通调参不再重建图集。
- 默认高响应从固定 100ms 改为 rAF 帧级合并，低档仍 500ms；主图不加 300ms 防抖。
- 定稿库/自愈只随照片、confirm、finalize 状态等低频事件运行。持久 PreviewQueue 同内容单飞、新内容立即 replacement，旧等待者转交最新任务；旧 gate、late finally/onError 均隔离。新后端任务用 `keep=new key` 取消同资产旧 key，Global 共享兴趣保留。

## 独立复审与修复

第一轮复审发现：旧全前缀取消 IPC 可能误杀新 revision、共享/排队旧等待阻塞 replacement、被取代等待者提前 resolve、派生读取失败后不重试。已全部修复。第二轮复审补充发现旧 job 等待 after 后可能重启过期 run，已加 `active !== job` 闸门并补回归测试。复审最终确认几何、派生、LUT 与取消主体无阻断项。

## 验证证据

- `pnpm test:rust`：核心 **1725 passed / 0 failed / 17 ignored**；desktop **215 passed / 0 failed / 3 ignored**；raw worker 7、crash 集成 1、crashpad 4、desktop main 2、doctest 2 等全部通过。
- `pnpm typecheck && pnpm test`：最终 **1466 passed / 0 failed**。
- `cargo run -p raybend --example editor-offscreen`：偏移裁切、90°、23°、旋转+方形裁切 × 有无锐化共 8 组，CPU/GPU 最大差均 **1/255**；原有 area、LUT、动态反差、锐化复用、设备恢复对照全过。
- `pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n`、`pnpm lint:rust`、`pnpm build`、`git diff --check` 全过。
- Windows crates.io HTTP/2 多次 reset；仅对构建命令传 `CARGO_HTTP_MULTIPLEXING=false CARGO_NET_RETRY=10 CARGO_HTTP_TIMEOUT=600` 后成功，未改产品配置。
- 最终 `pnpm debug:win && pnpm check:win` 通过：主程序 `/mnt/c/rb-target/raybend/debug/raybend-desktop.exe`，内嵌 dist 全部命中，raw worker 配套且协议 v7。

## 影响与边界

- 未新增 UI 组件；新增的是 `src/lib/editor-derived.ts` 纯逻辑及测试。
- 未改 DB schema、DevelopStack/profile 形状、XMP、preset、导出与定稿语义；无需新迁移或管线缓存版本。
- 当前 film 派生图只服务编辑会话即时显示；browse 持久 384 与 1920 latest 仍走统一后台缓存链。
- 普通调色不再用降分辨率换速度。重空间阶段是否还需原分辨率可见块+halo，待 Windows GPU present/fence 真机数据决定。

## 待崔总真机验收

用 20MP/24MP 已裁切 RAW 连续拖色轮，观察主视口持续响应及 overview/当前 film thumb 同版颜色；覆盖命名 issue、SOOC/RAW/latest、undo/redo、LUT、area、旋转+锐化。另确认后台 latest 生成时浏览/退出不受阻，重空间阶段与多显示器/DPI 单独记录。以上真实手感、色彩与 GPU present/fence 未经人类验证。
