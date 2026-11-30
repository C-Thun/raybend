# 2026-11-28T20:15+08:00 — 复审收口编辑取消、area 曲线与派生缓存共享

本轮是对 `2026-11-28_0411_editor-stall-and-area-performance.md` 的二次第三方复审与修复，不是只做测试复述。上一轮七项修复重新核对后，继续处理以下确认问题：

1. **WorkScope 取消与入队存在竞态**：原实现只在锁外预检查 scope token，取消扫描与兴趣登记可能交错，导致旧会话任务漏取消。`spawn_scoped` / `run_scoped` 现在在 `inner` 锁内复查，与 cancel_scope 的「token 取消 → interests 扫描」线性化；新增 128 轮并发回归。
2. **area 的 R/G/B 独立曲线在 GPU 错用 R 通道**：`area_display_value` / `area_baseline_value` 原先固定采样 channel 0，域内表和 signed 扩展表都会受影响。现在显式传 channel；离屏新增「R/G/B 独立曲线 + 高光基线」，CPU/GPU max=1/255。
3. **只上传差分但仍重建所有层**：规格要求只重建变化层。GPU 描述改为 `Vec<Arc<GpuAreaLayer>>`，按默认层/额外层的语义身份及旧输入复用整层大表；全局参数只重建默认层，拖一个额外地只重建该层，移动默认层位置不重建表。CPU 与 GPU 共用 `layer_order`，上传端优先 Arc 身份比较；层数常量派生自 `MAX_AREAS + 1`。
4. **缓存写回取消检查未落在真正写入边界**：latest 1920、384、原始源预热均接入取消检查；1920/真身写回前复核源签名与 catalog 代际。无人等待的取消渲染不写缓存。
5. **浏览实际绕过 WorkQueue 的共享缺口**：`view_image` 直接在图像 singleflight 等待，单有 WorkScope 兴趣不能保护它。`FlightLeader::has_waiters` 现在把 singleflight 等待者也视为执行兴趣：编辑侧取消但已有浏览/新全局等待者时完成并共享同一次渲染；取消与接管交错时等待者重新认领 leader，避免继承旧取消错误。真实 ThumbsDb 并发测试证明共享不重复渲染，另一个测试证明孤儿取消不写缓存。
6. **诊断与入口清理**：cancel_scope 不再把无关任务计成「保留共享任务」；移除 latest 的无调用包装与未使用 import；GPU/排障记忆同步逐层复用、独立通道与 singleflight 接管规则。

验证证据：
- `pnpm test:rust`：核心 **1672 passed / 11 ignored**，桌面 **206 passed / 3 ignored**，其余集成测试组全绿。
- `pnpm typecheck && pnpm test`：前端 **1433 passed / 0 failed**。
- `pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n`、`pnpm build`、`git diff --check`：通过。
- `cargo run -p raybend --example editor-offscreen`：1/3/32 层、默认层位置、空/停用层、LUT、曲线、域外负增益、独立通道、高光基线、设备恢复均通过，max ≤1/255。
- `cargo run -p raybend --example lut-offscreen`：全部通过。
- `pnpm debug:win && pnpm check:win`：通过；主程序、dist 与 worker 配套，worker 协议 `raybend-worker-proto-v7`，产物 `/mnt/c/rb-target/raybend/debug/raybend-desktop.exe`。
- LSP 额外探测因主 language server 未应答及 editor.rs 超过工具行数上限而未确认，不把该结果写成零诊断；Rust 编译与全量测试是实际证据。

剩余边界：取消仍是协作式，不能抢占 RAW worker 或驱动内部调用；High 降噪、锐化、动态反差、几何仍是规格允许的 CPU 慢路。scope token 为拒绝迟到入队会保留会话 tombstone，单次很小但随编辑会话数累计，列为低优先维护项。真实 24MP RAW 的 gesture-to-present/unbind p95、真实色彩与多显示器仍需崔总 Windows 人工验收，本记录不宣称真机数字已达标。
