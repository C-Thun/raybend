# 2026-12-28T23:55+08:00 — 复审修复派生 worker 的取消合并与异常续跑

第三方复审仅针对 `636fe7a` 的风险收口改动。确认并修复 `src-tauri/src/editor.rs::derived_lane` 两个本轮缺陷：

1. latest-only 合并原先无条件采用队尾请求，若队尾已取消，会把前一个仍有效的请求一并丢弃。现改为只让未取消的新请求取代旧请求，并新增 `derived_lane_keeps_the_latest_live_request_when_the_tail_is_cancelled`。
2. 会话级单 worker 原先未隔离单次渲染 panic；任一请求异常会永久终止该会话后续派生。现用 `catch_unwind` 将 panic 转为该请求错误并记录日志，worker 继续处理后续请求；新增 `derived_lane_survives_a_render_panic_and_processes_the_next_request`，用线程闸门确保先发生 panic 再处理下一请求。

## 验证

- `cargo test -p raybend-desktop derived_lane -- --nocapture`：3 passed（含原有 coalescing 测试与两条新增回归）。
- `pnpm test:rust`：核心 1728 passed / 17 ignored；desktop 220 passed / 3 ignored；其余 workspace 与 doctest 全绿。
- `pnpm lint:rust` 通过。
- `pnpm debug:win && pnpm check:win` 通过；exe 时间 2026-12-28T15:54:22.570Z，内嵌 dist 与 raw worker 配套。
- `git diff --check` 通过。

本轮未改其它生产文件，未扩大复审范围。
