# 2026-12-27T05:14+08:00 — 第三方复查收口：补齐 deny 环境旁路与预演/远端资产核对边界

对本轮发版加固做第三方复查，并只修本轮改动中已确认的问题。

## 两条重点的核实结论

1. `scripts/ai/prepare_siglip_reference.py` 的 `torch` / `transformers` Pyright 缺包诊断是**既有且独立环境问题**：文件未改；发版镜像 `INPUTS` 不含 `scripts/`，`cargo package --list` 不含 Python/脚本，`pnpm build` 已成功。它不会进入 pnpm/cargo/Tauri 打包链路。本轮不安装依赖、不改该脚本，避免处理过头。
2. deny 自检原来有漏洞：实测 cargo 1.99 下，空 `RUSTFLAGS`、非空 `CARGO_BUILD_RUSTFLAGS`、`CARGO_ENCODED_RUSTFLAGS`（含空值）都可能覆盖 `.cargo/config.toml`；原检查把空 RUSTFLAGS 当安全。已修。

## 本轮修复

- `scripts/lib/release-gate.mjs`：按实测优先级检查实际生效的 rustflags 覆盖层：encoded（含空）> RUSTFLAGS（含空）> 非空 CARGO_BUILD_RUSTFLAGS > 配置；覆盖层必须含 `-D warnings`。空 `CARGO_BUILD_RUSTFLAGS` 实测不覆盖，不误拦。更新 `.cargo/config.toml`、`AGENTS.md`、`docs/release.md` 与规格说明。
- `scripts/lib/release-rehearsal.mjs` / `release-publish.mjs`：远端资产缺 digest 时，下载安装器必须 `encoding:null` 并按原始字节算 sha256；避免 UTF-8 解码破坏字节。新增 `release-rehearsal.test.mjs` 覆盖非法 UTF-8 字节与不一致资产。
- 预演失败带 `rehearsalFailed` 标记；`scripts/release-publish.mjs` 与 `scripts/release.mjs` 明确输出「尚未提交/推送/上传/公开/发 crate」与重跑命令，不再套用「已经完成一半」的旧提示。只读预演日志不再谎称「没有联网」，改为「只读联网核对」。
- `scripts/lib/crates-release.mjs`：两个候选路径同时存在时按 mtime 选本轮最新 `.crate`，避免拿旧包误报或假绿；补双向时间顺序测试。
- 修复/补充对应单测；`pnpm test:release` 130 通过 / 0 失败。

## 验证

- 完整真实 `preflightGate`（非 mock）：前端 typecheck/test/3 个 lint、`pnpm lint:rust`、`cargo test --workspace --locked` 共 7 道全绿，退出码 0。
- `pnpm release test --win-msi --unsigned --dry-run`：成功，未构建、未发布。
- 真实入口 `RUSTFLAGS="" pnpm release test --skip-build`：按预期在版本写入/构建前失败，明确指出 deny 被旁路。
- `pnpm release:publish release-out/v0.3.0`（只读）：因当前源码不同于 0.3.0 构建快照而按预期失败，输出明确「尚未外发」及重跑命令；无任何 push/upload/publish。
- 新脚本 `node --check` 与 `git diff --check` 通过。

## 剩余风险/人类动作

- Windows 侧 `cargo tauri --version` 实测仍为 2.12.4，前端 CLI 已为 2.13.1；下一次正式发版会被既有的版本一致性硬闸主动拦下。需崔总先执行 `cargo install tauri-cli --version 2.13.1 --locked`，再做真机构建验收。这是已知的同步动作，不是上述两条导致的编译错误。
- 本复查未执行真实 Windows/MSI 重构建与安装；按既定分工，Agent 验收到单元测试与脚本门为止。
