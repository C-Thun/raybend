# 2026-12-27T04:28+08:00 — 警告治理 + clippy 分流 + 依赖档 A/B + 发版「前门/预演/外发」三段加固（0.3.0 发版核查落地）

按已批准规格 `specs/raybend-0-3-0-发版核查与警告治理-依赖更新及发版加固报告.md` 实施 M1–M7。

## M1 警告清零 + 编译期 deny
- 清掉 13 条 rustc warning（去重后，含只在 Linux/测试目标出现的）：
  - `geo.rs`：`parse_cities`/`parse_names` 降为私有；删 `City.population` 字段（人口列仍在 TSV，行完整性仍校验）。
  - `photo_ai.rs`：删未使用的 `organization` import（D6 按收敛）。
  - `editor.rs`：删死字段 `CachedSource.preview` 与过期注释（AGENTS §2.25 已废档位）。
  - `work.rs`：删 `Priority::Interactive`/`Foreground`、`LEVELS 4→2`、`stats()` 改 `#[cfg(test)]`，两处测试改用 `Warm`/`Batch`（D6 按收敛）。
  - `window_layout.rs`：`frame_metrics` 的 `#[cfg(any(windows,test))]` → `#[cfg(windows)]`（Linux 测试目标里本就没窗口可用）。
  - `thumbnail/memory.rs`：删未使用的测试辅助 `key()`。
  - `render/viewport.rs`：`ndc_rect` 去掉未用参数 `viewport`（6 个调用点同步）。
  - `store/develop.rs`、`examples/source-import-probe.rs`：删多余 `mut`。
- 新增 `.cargo/config.toml`：`[build] rustflags = ["-D","warnings"]`（**不**写进 `[workspace.lints.rust]`，否则会被内联进 crates.io 包打坏下游）。`syncReleaseMirror` 会自动同步 `.cargo/`，Windows 发版构建同样生效。探针验证：临时加 `let unused = 1;` → `cargo check` 报 `-D unused-variables implied by -D warnings` 退出码 101（已还原）。

## M2 clippy 分流 + `pnpm lint:rust`
- 分流基线：`cargo clippy --workspace --all-targets --locked --features raybend-desktop/photo-ai-runtime` 0 error / 163 warning / 24 种。
- 直接修（用 `cargo clippy --fix` + 手工）：`chunks_exact_to_as_chunks`（改 `as_chunks::<N>()`）、`field_reassign_with_default`（结构体更新语法）、`cloned_ref_to_slice_refs`、`needless_borrow`、`doc_lazy_continuation`、`assertions_on_constants`（`const { assert!(..) }`）、`single_element_loop`、`bool_comparison`、`manual_range_contains`、`manual_is_multiple_of`、`items_after_test_module`（`jpeg_iptc` 移到 `mod tests` 前）、`inconsistent_digit_grouping`、`format_in_format_args`、`needless_borrows_for_generic_args`、`unnecessary_sort_by`、`empty_line_after_doc_comments`、`permissions_set_readonly_false`（Windows 仍 `set_readonly(false)`；Unix 改只补属主写位 `mode|0o200`）、`collapsible_if`（let-chain）、`neg_cmp_op_on_partial_ord`（改 `x.is_nan() || x <= 1e-6`，保留 NaN 语义）。
- 既有配置项 `undocumented_unsafe_blocks`：`src-tauri/src/crashpad.rs` 的 `make_crash_event` 补 SAFETY 注释（说明回调只做锁 + 管道请求、失败吞掉；明确不是 async-signal-safe 的取舍）。
- 显式 allow + 理由（`[workspace.lints.clippy]`）：`too_many_arguments`、`type_complexity`、`large_enum_variant`、`needless_range_loop`。
- 新增 `scripts/lint-rust.mjs` + `package.json` 的 `lint:rust`：`cargo clippy --workspace --all-targets --locked --features raybend-desktop/photo-ai-runtime`（`-D warnings` 只来自 `.cargo/config.toml`，命令不重复写）。
- 结果：该命令 0 error / 0 warning。

## M3 发版前门
- 新增 `scripts/lib/release-gate.mjs`：`preflightGate({root,env,run,log,skip})` = deny 自检（`RUSTFLAGS` 旁路检查）→ `typecheck`/`test`/`lint:colors`/`lint:arch`/`lint:i18n` → `pnpm lint:rust` → `cargo test --workspace --locked`。
- `runRelease` 在 `applyVersionEdits` **之前**调用前门；失败即停、版本文件/dist/锁/镜像零改动。`--skip-preflight=<理由>` 必须带理由，结果写进 `raybend-build.json` 的 `gates.preflight`，`release-artifacts.mjs` 复制到 `release-index.json`，`release-upload.mjs` 校验两边一致；`assertPreflightRecord` 拒绝自相矛盾记录（passed 含 skipped 门等）。
- `runRelease` 增加可注入 `gate` 参数（测试用）；`src/lib/release-plan.ts` 增加 `skipPreflight` 字段与解析；顺带把 `bumpVersion` 的嵌套三元改成 if/else。

## M4 预演 + 外发两段 + crates.io 假绿 + 噪音
- 新增 `scripts/lib/release-rehearsal.mjs`：`rehearsePublish` 做本地不变量（分支 master、origin、HEAD 与来源、四文件逐字节、许可锁、无并行改动、暂存区、deny 未旁路）+ 远端/重型检查（`gh auth`、远端 Release 与已有资产逐字节、crates.io 凭据/索引/版本占用/已发布则本地重打包预比对、官网 `website.yml` 存在且 active）；告知项（`github-pages` 的 `v*` 规则、Actions 上一条运行）不阻断。报告落 `.release/gates/v<版本>.json`（`mode: preview|execute`、`checks[]`），**不进** `release-out`（会破坏重跑时的字节比对）。预演失败也写报告。
- `publishRelease` 改为「① 预演（零外发）→ ② 外发（只写入）」；预演定下 `crate.publish/alreadyPublished` 与远端 Release 状态，外发段不再重新判定；外发段保留「上传后远端字节核对」作为公开前的闸（D2）。`scripts/release-publish.mjs` 支持 `--skip-rehearsal=<理由>`（跳预演只跳远端段，本地不变量不能跳，且不自动发 crate）。
- crates.io 假绿修复：`localCratePaths`/`findLocalCrate`/`readLocalCrateSha` 双路径（`target/package/` 与 `target/package/tmp-crate/`）；找不到本地包硬失败；`verified` 只在真比对时为 true；「核对通过」打印本地算出的 sha256。
- 噪音：`release-windows.mjs` 的 `cargo tauri bundle -vv` → `-v`；`finalize-release.mjs` 缺 `docs/release-notes/<版本>.md` 时打印醒目提示。
- 新增/更新单测：`release-gate.test.mjs`（5 条）、`release-run.test.mjs`（前门零副作用、前门记录写进清单）、`release-publish.test.mjs`（零外发、报告 preview/execute、逃生开关；夹具加 credential/workflow/tag），`crates-release.test.mjs`（本地包缺失必须失败、tmp-crate 路径），`release-upload.test.mjs`（gates 一致性），`release-plan.test.ts`（skipPreflight 解析）。**`pnpm test:release`：126 通过 / 0 失败。**

## M5 依赖档 A
- `cargo update`：200 个包语义兼容更新。关键：`lcms2 6.2.0→6.3.0`、`lcms2-sys 4.0.7→4.2.0`、`serde/serde_core/serde_derive 1.0.229→1.0.230`、`pin-project-lite 0.2.17→0.2.19`、`simd_helpers 0.1.0→0.1.1`、`tauri 2.12.5→2.13.1`、`tauri-plugin-dialog 2.8.4→2.9.0`、`wgpu 30.0.1→30.0.2`、`tokio 1.54.1→1.55.0`、`thiserror 2.0.21→2.0.24` 等。
- 验收：`cargo update --dry-run` yanked 提示 0 条；`cargo publish --dry-run --allow-dirty --no-verify` 不再刷 yanked；`cargo metadata --locked` 通过。
- 新警告（被 deny 当场拦下）：rustls 0.23.48 起把 `ring::default_provider` 标 deprecated → 在 `src-tauri/src/updates/download.rs` 写 `#[expect(deprecated, reason = "保持与 tauri-plugin-updater 相同的 ring TLS 后端；换 provider 另立议题")]`。

## M6 依赖档 B
- `tauri 2.13.1` 的依赖要求与 2.12.5 相同（`webview2-com ^0.39` / `windows ^0.62`）→ `webview2-com =0.39.1` / `windows-core =0.62.2` 两个 pin 不变；`cargo tree -d` 无 webview2-com / windows-core 重复。
- 前端同步：`@tauri-apps/api 2.12.4→2.13.0`、`@tauri-apps/cli 2.12.4→2.13.1`、`@tauri-apps/plugin-dialog 2.8.4→2.9.0`（`pnpm-lock.yaml` 同步）。
- **待人类**：Windows 侧需重装 `cargo install tauri-cli --version 2.13.1 --locked`（`release.mjs` 硬校验前后端 CLI 一致）。

## M7 文档与记账
- `docs/release.md`：§3.2 前门说明、§6.1 `--skip-preflight`、§6.2 默认只读=预演、§6.3 参数表、§6.4 前门/预演/外发描述、§6.5 预演与前门失败语义、§7.4 禁止 `RUSTFLAGS` 旁路、§8 新增 5 条 0.3.0 教训行。
- `AGENTS.md` §5.3：加 `pnpm lint:rust`；加「自己代码的 warning 是 error」纪律（`.cargo/config.toml`、`#[expect]`、不要写 `[workspace.lints.rust]`）。
- `.agents/memory/FUTURE.md`：after release 加 **R7 工具链 1.99.1→1.101.0**；should 加 **R8 依赖档 C 大版本、R9 前门 yanked 门、R10 GitHub Actions CI、R11 两条按收敛处理的死代码是否重拾**（含 D6 说明）；档位索引同步。
- `.agents/memory/ARCHITECTURE.md` §5 tauri 版本行与 §6.6 队列描述同步为两级优先级的现状（并指向 R11）。
- 规格状态行改为已实施。

## 验证（命令与读数）
- `cargo check --workspace --all-targets --locked`：0 error / 0 warning（deny 打开前）；打开后 `cargo check` 同样 0/0。
- `pnpm lint:rust`（deny + clippy + AI feature）：0 error / 0 warning，退出码 0。
- `pnpm test:rust`（= `cargo test --workspace`）：1725 + 212 + 7 + 4 + 2 + 2 + 1 + doctests 全过，0 失败（依赖更新前后各跑一次）。
- `pnpm typecheck` 0；`pnpm test` 1463 通过 / 0 失败；`pnpm lint:colors|arch|i18n` 全过；`pnpm build` 成功；`pnpm test:release` 126 通过 / 0 失败。
- 一条已存在但**与本轮无关**的 Pyright 报错：`scripts/ai/prepare_siglip_reference.py` 的 `import torch` / `import transformers` 解析不到 —— 该文件未改动，按 `docs/ai/2026-10-04/README.md` 它本来就跑在独立实验 Python 环境（项目环境未装这两个包）。

## 待人类/真机确认
- Windows 侧 `cargo install tauri-cli --version 2.13.1 --locked` 后跑一次 `pnpm debug:win`，确认 tauri 2.13.1 下 WebView2 / 更新链路 / 安装器行为（Agent 验收到单元测试为止）。
- 色彩链路复核（档 A 的 lcms2 6.3.0）：`pnpm check:color-win` / `pnpm check:color-status` 由崔总按现有脚本复跑。
- `docs/release-notes/0.3.0.md` 缺失（导致 0.3.0 的 `latest.json.notes` 为空）——本轮只加提示，未补写历史说明。
