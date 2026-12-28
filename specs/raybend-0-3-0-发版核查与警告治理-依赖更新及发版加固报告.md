# SPEC: RayBend 0.3.0 发版核查结论落地——警告治理、clippy 分流、依赖更新与「先预演、后外发」

状态：**已实施（2026-12-27）**。崔总 2026-12-27 批准并给出 4 条批注（预演记录不进 release-index.json 可接受；前端门与 Rust 门共用 `--skip-preflight`；档 B 真机验收由崔总安排；色彩复核复用现有脚本，核心是「发版时编译出错就停」，不要求发版时全套 E2E）。M1–M7 已落地，实施记录见 `.agents/implementations/` 当日记录。

## Context

2026-12-26 的 0.3.0 发版**本身是正确且完整的**：MSI / `.sig` / `latest.json` / `SHA256SUMS` / `release-index.json` / `raybend-build.json` 六个资产的远端 digest 与本地 sha256 逐个一致，tag `v0.3.0` 指向版本提交 `dbd1e82`，crates.io 索引里 `raybend 0.3.0` 的 cksum（`a9f3e076…`）与本地打包结果一致，官网 Actions 成功。

但这次发版暴露了四类问题，每一类都会让「下一次发版」继续赌运气。

第一类：**我们自己的代码有 7 条 rustc warning**（`geo.rs` 3 条、`photo_ai.rs` 1 条、`editor.rs` 1 条、`work.rs` 2 条），构建照常通过。崔总的原话是「我不可能每次发版都抛一堆错啊，我怎么知道哪些错是应该抛的错、合理的错，哪些又是不应该的」。

第二类：**发布脚本完全不做质量门**。`scripts/release.mjs` 的链路是 `licenses:generate → vite build → 同步 Windows 镜像 → Windows cargo 构建/打包 → check:win → finalize → publish`，**没有** `pnpm typecheck` / `pnpm test` / `lint:*` / `cargo check` / `cargo clippy` / `cargo test`；仓库也只有 `website.yml` 一个 CI。`docs/release.md` §3.2 的「发布前自检」是人工三条命令，脚本不执行。

第三类：**crates.io 的校验是假绿**。`publishCrate` 只在 `target/package/raybend-<版本>.crate` 存在时才比对 checksum；发版结束后该路径并不存在（实际落在 `target/package/tmp-crate/`），而 `local === undefined` 时代码仍然打印「checksum 核对通过」并返回 `verified: true`——打印的还是远端 checksum，看起来像本地核过。这次内容恰好没错（我独立核过 `tmp-crate` 副本），但判据本身不可信。

第四类：**锁文件里有 7 个 yanked 版本**，其中 `lcms2 6.2.0` 是直接依赖（色彩管理核心）。每次 `cargo publish` 都刷 7 条 yanked 提示；现在能编过只是因为 lock 钉住了 yanked 版本。

崔总对本次改造的核心要求（2026-12-27，原话）：**「发版出错就停的关键就是把最终要发的那一步操作确保放在最后做，这样前面可能出错的地方都跑过没问题了，再跑到真正往外发的环节。」**

## Goal

发版链路上所有**可能失败**的检查都在**任何对外写入之前**跑完并全绿，真正往外发的动作（公开 GitHub Release + 上传 crates.io）永远是最后一步；我们自己的代码在编译期做到「已知警告逐条带理由框死、出现清单外的新警告直接编译失败」；发版脚本自带前门（前端门 + clippy 门 + Rust 测试门）与预演（只读全量校验），任一失败即停且不产生任何对外副作用；锁文件脱离 yanked，tauri 升到 2.13.x 并同步三处硬约束。改造完成后，崔总眼里的发版日志只剩「已知的、有理由的」条目，超出范围的任何新警告都会当场把构建或发版停掉。

## Scope

**本规格包含四块**（崔总 2026-12-27 定：四块全收）：

- ① 警告治理：清掉 13 条 rustc warning（去重后）+ 编译期 deny + `#[expect]` 框死机制。
- ② clippy 分流：156 条 clippy lint 按「便宜类直接修 / 风格类显式 allow + 写理由」分流，落地 `pnpm lint:rust`。
- ③ 依赖更新：档 A（`cargo update` 语义兼容更新，脱离 yanked）+ 档 B（tauri 2.13.1 三处硬约束）。
- ④ 发版加固：前门（前端门 + clippy 门 + `cargo test --workspace`）、预演 + 外发两段、crates.io 假绿修复、bundler 噪音、发布说明缺失提示、显式逃生开关。

**本规格不包含**（明确排除，避免范围膨胀）：

- 工具链 1.99.1 → 1.101.0 升级 → 登记 `.agents/memory/FUTURE.md` **after release** 档。
- 依赖档 C 大版本（wgpu 31 / rusqlite 0.44 / zip 9 / notify 9 / pollster 1.0 / sha2 0.11 / roxmltree 0.21 / base64 0.23 / ort rc.15 / windows-sys 0.101）→ 登记 **should** 档。
- 前门的 yanked 依赖门、GitHub Actions CI → 登记 **should** 档。
- `Priority::Interactive/Foreground` 与 `photo_ai.rs` 的 `organization` 两条死代码：按**收敛**处理（删），并把「以后是否重新拾起」登记 **should** 档；实施报告必须写明。
- 前端 solid-js 2 / `@solidjs/router` 2 大迁移。
- 4 条 WiX `LGHT1076`（ICE03/ICE40/ICE57/ICE61）：`docs/release.md` §8.1 已登记为 Tauri 官方模板的正常噪音，本轮不动。
- 任何前端界面 / 功能改动。

## Decisions

**D1 · 发版拆成「预演 + 外发」两段，外发顺序不变。** 预演是零外发的只读全量校验，全绿才进入外发段；外发段顺序保持现状（提交 → tag → 原子推送 → 建草稿 → 上传 → 公开 → crates.io → 等官网），**最后一步就是公开 Release + crates.io 上传**。依据：崔总 2026-12-27 选定此方案。

**D2 · 外发段内只保留一道闸：上传后的远端字节核对。** 它是「公开」这个动作的判据，不能省；失败时草稿保留、不公开、不发 crates.io，重跑同一指令只补缺项（沿用 `docs/release.md` §6.5 语义）。除此之外，外发段不再包含任何可提前做的检查。

**D3 · deny 走 `.cargo/config.toml`，不写进 `[workspace.lints.rust]`。** 实测：把 `warnings = "deny"` 写进 workspace lints 会被**内联进发到 crates.io 的 `Cargo.toml`**（`target/package/raybend-0.3.0/Cargo.toml` 里能看到内联后的 `[lints.clippy]` / `[lints.rust.unexpected_cfgs]`），下游编译 `raybend` 时会带上 `-D warnings`，未来 rustc 的新警告会**打断下游的构建**。`.cargo/config.toml` 的 `[build] rustflags` 不进包，且实测 registry 依赖的编译行带 `--cap-lints allow`，不会被连累。

**D4 · 已知警告用 `#[expect(lint, reason = "…")]`，不用 `#[allow]`。** 实测：`-D warnings` 下 `#[expect]` 能压住已知警告；警告消失后 `unfulfilled_lint_expectations` 会变成 **error**——allowlist 不会腐烂，改代码的人必须当场处理。`reason` 必填，评审时能看到为什么留。

**D5 · clippy 风格类在 `[workspace.lints.clippy]` 显式 `allow` + 注释写理由。** 实测：`-D warnings` 下具体的 `allow` 覆盖 group deny（`too_many_arguments` 放过、未 allow 的 `bool_comparison` 报 error）；普通 `cargo build` 不跑 clippy lint，不受影响。

**D6 · 两条死代码按收敛处理。** `Priority::Interactive` / `Foreground` 生产代码从不构造（只用 `Warm`/`Batch`，4 级队列 2 级永远空）→ 删变体、`LEVELS 4→2`、同步测试；`photo_ai.rs` 的 `organization` 未使用（AI 只写 `tags` / `photo_tags`，不碰相片桶）→ 删 import。两条都登记 FUTURE **should** 档，并在实施报告写明。

**D7 · 依赖只做档 A + 档 B。** 档 A = `cargo update`（200 个包语义兼容更新；重点脱离 yanked：`lcms2 6.2.0→6.3.0`、`lcms2-sys 4.0.7→4.2.0`、`serde`/`serde_core`/`serde_derive 1.0.229→1.0.230`、`pin-project-lite 0.2.17→0.2.19`、`simd_helpers 0.1.0→0.1.1`）。档 B = `tauri 2.12.5→2.13.1` + `tauri-plugin-dialog 2.8.4→2.9.0` + 前端 `@tauri-apps/api` / `@tauri-apps/cli` / `plugin-dialog` 同步 + `webview2-com =0.39.1` 与 `windows-core =0.62.2` 两个精确 pin 复核 + Windows 侧 `cargo tauri` 版本同步（`release.mjs` 会硬校验两者一致）。

**D8 · 前门 = 前端门 + clippy 门 + `cargo test --workspace --locked`。** 前端门 = `pnpm typecheck && pnpm test && pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n`；clippy 门 = `cargo clippy --workspace --all-targets --locked --features raybend-desktop/photo-ai-runtime`（实测 40 s；AI feature 必须带，否则 `photo_ai.rs` 的 cfg 警告漏检）。yanked 门与 GitHub Actions CI 本轮不做（should 档）。

**D9 · 前门在**任何**版本写入之前跑；预演在**任何**外发写入之前跑。** 前门失败 → 零副作用中止（版本文件都还没改）。预演失败 → 不回滚、不外发、保留 `release-out`，报错直接给出重跑命令（预演本身可重跑，不必重编 15 分钟）。

**D10 · 留显式逃生开关，默认全开。** `--skip-preflight`（跳前门）与 `--skip-rehearsal`（跳预演）；跳过时必须带理由，日志与落盘记录如实写明「哪几道门被跳过、为什么」。不允许静默绕过。

**D11 · crates.io 校验：找不到本地包就硬失败。** `verified` 只在真做过字节比对时为 `true`；本地包路径同时探测 `target/package/` 与 `target/package/tmp-crate/`；两者都没有 → 报错中止，不打印「核对通过」。

**D12 · 预演里做本地重打包用 `cargo package -p raybend --no-verify --allow-dirty`。** 预演时工作树恰好带着「发布脚本自己写的四个版本文件」（外发段会提交它们），`checkParallel` + `versionEdits` + `sourceFiles` 三道既有校验已证明除此之外没有别的改动，因此 `--allow-dirty` 打包的内容与提交后的树等价；任何其它脏文件都会让预演先失败。

## Approach

### 0. 三道闸的总览

```text
pnpm release …  --publish
  │
  ├─ ① 前门（零写入）        前端门 · clippy 门 · cargo test --workspace --locked · deny 自检
  │        └─ 任一失败 → 停，版本文件未动，无任何产物
  ├─ 版本写入 + 构建 + check:win + finalize   （现状逻辑，不变）
  │
  └─ publishRelease
       ├─ ② 预演（零外发）   工作树/来源 · gh 登录 · 远端 Release 与资产 · crates.io 凭据/索引/重打包预比对
       │        │             · 官网 workflow 可达性 · deny 自检
       │        └─ 任一失败 → 停，未提交/未推送/未上传/未公开/未发 crate
       └─ ③ 外发（只写入）   提交 → tag → 原子推送 → 建草稿 → 上传
                              → 远端字节核对（公开的闸）→ 公开 Release → crates.io 上传 → 等官网（监控）
                                                    └────── 最后一步 ──────┘
```

`pnpm release:publish <目录>` 的默认只读模式**就是**预演（把今天的只读预览升级成全量预演）；加 `--execute` 才进入外发段。这样「预演全绿才继续」在两条入口（一键 `--publish` 与两段式）上完全一致。

### 1. 警告治理（块 ①）

先清 13 条 rustc warning（去重后；7 条在 Windows 发版构建里出现过，另 6 条只在 Linux 或测试/示例目标出现，开 deny 后会挡路）：

| 位置 | 内容 | 处置 |
| --- | --- | --- |
| `crates/raybend/src/geo.rs:134` | `pub fn parse_cities` 返回模块私有 `City` | 降到 `pub(crate)`（只有本模块 `parse_dataset` 用） |
| `crates/raybend/src/geo.rs:169` | `pub fn parse_names` 返回私有 `Names` | 同上 |
| `crates/raybend/src/geo.rs:53` | `City.population` 从不读取 | 删字段 + 不再解析（数据列保留在 TSV 里） |
| `src-tauri/src/photo_ai.rs:8` | `organization` 未使用（仅 AI feature） | 删 import（D6） |
| `src-tauri/src/editor.rs:852` | `CachedSource.preview` 从不读取（全仓只有声明 + 一处 `preview: None`） | 删字段 + 改掉「含按档位缩好的预览副本」的过期注释（AGENTS §2.25 已废除档位） |
| `src-tauri/src/work.rs:33` | `Priority::Interactive` / `Foreground` 从不构造 | 删变体、`LEVELS 4→2`、同步测试（D6） |
| `src-tauri/src/work.rs:536` | `WorkQueue::stats()` 只被测试用 | `#[cfg(test)]`（注释里的「诊断」未接，若要接诊断另开） |
| `src-tauri/src/window_layout.rs:271` | `frame_metrics` 从不使用 | 删或 `#[expect(dead_code, reason=…)]` |
| `crates/raybend/src/thumbnail/memory.rs:397` | 函数 `key` 从不使用 | 删或 `#[expect(dead_code, reason=…)]` |
| `crates/raybend/src/render/viewport.rs:1241` | 未使用变量 `viewport` | 删变量或 `_viewport` |
| `crates/raybend/src/store/develop.rs:2701` | 多余 `mut` | 删 `mut` |
| `crates/raybend/examples/source-import-probe.rs:229 / 308` | 多余 `mut` ×2 | 删 `mut` |

清完之后落 `.cargo/config.toml`（D3）：

```toml
# 我们自己的三个 crate 不允许带警告出门；registry 依赖由 cargo 的 --cap-lints allow 兜住。
# ❗不要把 warnings = "deny" 写进 [workspace.lints.rust]：它会被内联进发到 crates.io 的
#    Cargo.toml，下游构建会因未来 rustc 的新警告而失败（2026-12-27 实测确认）。
[build]
rustflags = ["-D", "warnings"]
```

`scripts/lib/release-mirror.mjs` 的 `syncReleaseMirror` 在 `.cargo` 存在时会把它同步进 Windows 镜像，所以 **Windows 发版构建自动带上 deny**，这正好补上「WSL 侧看不到 `cfg(windows)` 代码」的盲区（WSL 没有 MSVC 工具链，`--target x86_64-pc-windows-msvc` 会在 `-sys` crate 上卡住，实测不可行）。

需要留的警告一律写成 `#[expect]`（D4），例如：

```rust
#[expect(dead_code, reason = "保留给将来按人口排序；2026-12-27 决定不删数据列")]
population: u64,
```

### 2. clippy 分流（块 ②）

实测基线（`cargo clippy --workspace --all-targets --locked`，WSL，35 s）：**0 error / 172 warning**（16 条 rustc 级 + 156 条 clippy，27 种）；加 `--features raybend-desktop/photo-ai-runtime`（= 发版配置，40 s）：**182 warning / 29 种**。

分流口径（D5）：

- **直接修**（便宜、无语义风险）：`chunks_exact_to_as_chunks`(16)、`field_reassign_with_default`(13)、`cloned_ref_to_slice_refs`(8)、`needless_borrow`(4)、`doc_lazy_continuation`(6)、`assertions_on_constants`(3)、`single_element_loop`(2)、`bool_comparison`(1)、`manual_range_contains`(1)、`manual_is_multiple_of`(1)、`items_after_test_module`(1)、`inconsistent_digit_grouping`(2)、`format_in_format_args`(2)、`needless_borrows_for_generic_args`(2)、`unnecessary_sort_by`(2)、`empty_line_after_doc_comments`(2)、`permissions_set_readonly_false`(2)、`collapsible_if`(2) 等。
- **显式 allow + 写理由**（风格/结构类，改动面大且图像管线参数多是有意的）：`too_many_arguments`(40)、`type_complexity`(30)、`large_enum_variant`(4)、`needless_range_loop`(6)。
- **必须修的既有配置项**：`undocumented_unsafe_blocks`（workspace 早就配了 `warn`，`src-tauri/src/crashpad.rs` 有 2 处违反）——这条说明现有 lint 配置是「愿望」而非「门」，本轮补上安全注释。
- 分流结果逐条记进 `.agents/implementations/`，`pnpm lint:rust` 落地后验收标准是 `cargo clippy --workspace --all-targets --locked --features raybend-desktop/photo-ai-runtime` **0 warning**。

`pnpm lint:rust` 的实现是一条命令（`cargo clippy --workspace --all-targets --locked --features raybend-desktop/photo-ai-runtime`）；deny 来自 `.cargo/config.toml`，不在命令里重复写 `-D warnings`（两个来源会漂）。

### 3. 发版加固（块 ④）

**前门**（D8、D9）：新增 `scripts/lib/release-gate.mjs`，在 `runRelease` 里 `applyVersionEdits` **之前**调用，顺序为 deny 自检 → 前端门 → clippy 门 → `cargo test --workspace --locked`（不用 `pnpm test:rust`，那层带擦屁股逻辑）。`runRelease` 现有可注入参数（`run` / `log` / `finalize` / `discover` / `aiResolver` / `publish`）保持 hermetic，前门也必须可注入。

deny 自检：`RUSTFLAGS` / `CARGO_BUILD_RUSTFLAGS` / `CARGO_ENCODED_RUSTFLAGS` 会按 Cargo 优先级**覆盖** `.cargo/config.toml` 的 `build.rustflags`。前门与预演检查**实际生效的那一层**：未设置覆盖变量时配置生效；一旦覆盖（含空 RUSTFLAGS / 空 encoded）就必须带 `-D warnings`，否则报错说明「deny 被环境变量旁路」。

**预演**（D1、D9、D12）：新增 `scripts/lib/release-rehearsal.mjs`，在 `publishRelease` 的**任何 git 写入之前**运行，产出报告并落盘。

阻断项（任一失败即停）：

- 工作树与来源：分支 `master`、`origin` 是 `C-Thun/raybend`、HEAD 与构建来源的关系、四个版本文件逐字节、许可锁摘要、无并行改动、暂存区为空（把 `publishRelease` 现有只读校验搬过来）。
- `gh auth status`（登录）。
- 远端 Release 状态：列表端点读本版 tag；已存在时核对资产字节与「未知资产」冲突（只读版 `verifyAssets`）。
- crates.io：凭据存在（`~/.cargo/credentials.toml` 或 `CARGO_REGISTRY_TOKEN`）、索引可读、版本占用与 yanked 判定、`crateChanged` 判定、本地重打包（`cargo package -p raybend --no-verify --allow-dirty`）与索引 cksum 预比对。
- 官网 workflow 可达性：`gh workflow list` 确认 `website.yml` 存在且 active。
- 资产可上传性：`githubReleasePlan` 的既有校验（安装器哈希、`SHA256SUMS`、更新清单与说明逐字节一致）。

告知项（只读无法验证，**记录但不阻断**）：github-pages environment 的 tag 放行规则（`v*`）、Actions 当前排队状态。尝试 `gh api …/environments/github-pages/deployment-branch-policies`，读不到就记「未能预检」。

预演失败的处理（D9）：**不回滚**版本写入、**不外发**、保留 `release-out`；报错原文给出「尚未发生任何外发；修好后重跑 `pnpm release:publish <目录>`（默认只读 = 再预演一次；确认后加 `--execute`）」。若要放弃本次发版，报错里给出 `git restore -- package.json Cargo.toml Cargo.lock public/legal/third-party.json`。

**外发段**（D1、D2）：现有顺序与幂等语义不变，只做三件事——把只读校验挪进预演、把决策（是否发 crate、是否已有 Release）固定为预演结果、外发段不再重新判定。

**crates.io 假绿修复**（D11）：`publishCrate` 探测两个本地包路径；`verified` 只在真比对时为 `true`；两条路径都没有 → 抛错中止。`already-published` 幂等分支用同一套探测。

**噪音与内容提示**：

- `scripts/lib/release-windows.mjs` 的 `cargo tauri bundle -vv` → `-v`（当前 `-vv` 会刷约 60 行 handlebars `Debug`）。
- `finalizeRelease` 在缺 `docs/release-notes/<版本>.md` 时打印醒目提示（本次 0.3.0 就缺，导致 `latest.json` 的 `notes` 为空、已装用户更新弹窗没有「本版变更」）；不阻断，但必须看得见。

**逃生开关**（D10）：`pnpm release --skip-preflight`（可带 `=理由`）、`pnpm release:publish --skip-rehearsal`（可带 `=理由`）。前门结果写进 `raybend-build.json` 的 `gates.preflight`，`release-index.json` 从 manifest 复制并在 `githubReleasePlan` 里做一致性校验；预演结果**不写**这两个文件（会破坏重跑时的远端字节比对），改写 `.release/gates/v<版本>.json` + 日志。`.release/` 与 `release-out/` 都已 gitignore，不会触发 `checkParallel`。

### 4. 依赖更新（块 ③）

**档 A**：`cargo update`（实测 200 个包可更新，`Cargo.lock` 目前 708 个包）。验收重点是脱离 yanked 与色彩链路复核：

- `lcms2 6.2.0 → 6.3.0` + `lcms2-sys 4.0.7 → 4.2.0`：色彩管理核心，必须跑 `pnpm check:color-win` 与 `pnpm check:color-status` 复核。
- `serde` / `serde_core` / `serde_derive 1.0.229 → 1.0.230`、`pin-project-lite 0.2.17 → 0.2.19`、`simd_helpers 0.1.0 → 0.1.1`：补丁级，风险低。
- 顺带的直接依赖：`thiserror 2.0.21→2.0.24`、`tokio 1.54.1→1.55.0`、`getrandom 0.4.3→0.4.4`、`libc 0.2.191→0.2.192`、`rustls 0.23.46→0.23.49`、`minisign-verify 0.3.0→0.3.2`、`trash 5.3.0→5.4.2`、`serde_json 1.0.154→1.0.157`。

**档 B**：tauri 2.13.1 的三处硬约束必须**同一次改动**做完：

1. `src-tauri/Cargo.toml` 的 `webview2-com = "=0.39.1"`、`windows-core = "=0.62.2"` 精确 pin 复核（源码注释明写「必须跟着 tauri 版本一起改；改慢了会同时存在两份 webview2-com，COM 接口类型对不上，编译/运行期直接失败」）。
2. 前端 `@tauri-apps/cli`（2.12.4→2.13.1）、`@tauri-apps/api`（2.12.4→2.13.0）、`@tauri-apps/plugin-dialog`（2.8.4→2.9.0）与 `tauri-plugin-dialog`（2.8.4→2.9.0）同步。
3. Windows 侧 `cargo install tauri-cli --version <前端 CLI 版本> --locked`（`release.mjs` 会硬校验两者一致，不一致直接中止）。

档 A 与档 B 都在 deny 打开**之后**做：更新引入的任何新警告会当场把构建打红，而不是混进下一次发版。

### 5. 记账（不写代码，但必须做）

`.agents/memory/FUTURE.md` 按四档规范登记（新增条目用 `R` 前缀或顺延字母，不重排旧编号）：

- **after release**：工具链 1.99.1 → 1.101.0（stable 已是 1.101.0 / 2026-12-22；`rust-version = "1.99"` 是 MSRV；升级会引入新 lint，与 deny 相互作用，必须单独一轮重新基线）。
- **should**：依赖档 C 大版本；前门的 yanked 门；GitHub Actions CI（Rust + 前端）；`Priority::Interactive/Foreground` 与 `photo_ai.rs` 的 `organization` 两条死代码「以后是否重新拾起」。

实施记录（`.agents/implementations/`，文件名带分钟）必须写明：13 条 warning 的逐条处置、clippy 分流的逐条去向、两条死代码按收敛处理（D6）、档 A/B 的实测结果。

## Data & contracts

**`.cargo/config.toml`（新增，仓库根）** —— `[build] rustflags = ["-D", "warnings"]`，内容见 §1；不进包、不进 gitignore。

**lint 配置契约**：`[workspace.lints.rust]` **不新增** `warnings`；`[workspace.lints.clippy]` 只允许「显式 allow + 注释写理由」的条目；单条例外用 `#[expect(lint, reason = "…")]`，不用 `#[allow]`。

**命令行契约**：

| 命令 | 语义 |
| --- | --- |
| `pnpm lint:rust` | `cargo clippy --workspace --all-targets --locked --features raybend-desktop/photo-ai-runtime`；deny 来自 `.cargo/config.toml` |
| `pnpm release … [--skip-preflight[=理由]]` | 默认跑前门；跳过需显式参数 + 理由 |
| `pnpm release:publish <目录> [--execute] [--no-crates] [--skip-rehearsal[=理由]]` | 默认只读 = 预演；`--execute` = 预演全绿后外发 |

**前门结果契约**：`raybend-build.json` 新增 `gates.preflight`，取值 `passed` 或 `skipped`（含理由与被跳过的门清单）；`release-index.json` 从 manifest 复制同名字段，`githubReleasePlan` 校验两者一致。

**预演报告契约**：落 `.release/gates/v<版本>.json`，字段含 `version`、`gitHash`、`ranAt`、`skipped`（含理由）、`checks[]`（每项 `name` / `status: pass|fail|informational` / `detail`）。报告不参与上传，也不放进 `release-out/v<版本>/`（`githubReleasePlan` 会拒绝目录里的未知文件）。

**crates.io 本地包路径契约**：候选路径 `target/package/raybend-<版本>.crate` 与 `target/package/tmp-crate/raybend-<版本>.crate`；两者都缺 → 硬失败。

**记账契约**：FUTURE 条目按 §5 的档位登记，一条只出现在一档；实施记录逐条写明处置。

## Files

| 文件 | 动作 | 职责 |
| --- | --- | --- |
| `.cargo/config.toml` | 新增 | 编译期 deny（`[build] rustflags = ["-D","warnings"]`），Windows 镜像自动同步 |
| `Cargo.toml` | 改 | `[workspace.lints.clippy]` 风格类 allow + 理由；**不**加 `warnings = "deny"` |
| `crates/raybend/src/geo.rs` | 改 | 两条 `private_interfaces` + `population` 死字段 |
| `crates/raybend/src/thumbnail/memory.rs` | 改 | 未使用函数 `key` |
| `crates/raybend/src/render/viewport.rs` | 改 | 未使用变量 `viewport` |
| `crates/raybend/src/store/develop.rs` | 改 | 多余 `mut` |
| `crates/raybend/examples/source-import-probe.rs` | 改 | 两处多余 `mut` |
| `src-tauri/src/photo_ai.rs` | 改 | 删未使用 import `organization` |
| `src-tauri/src/editor.rs` | 改 | 删死字段 `preview` + 过期注释 |
| `src-tauri/src/work.rs` | 改 | 删 `Priority` 两个变体、`LEVELS 4→2`、`stats()` 改 `#[cfg(test)]` |
| `src-tauri/src/window_layout.rs` | 改 | 未使用函数 `frame_metrics` |
| `src-tauri/src/crashpad.rs` | 改 | 2 处 `undocumented_unsafe_blocks` 补安全注释 |
| 其余 clippy 命中点 | 改 | 按 §2 分流逐条修（便宜类） |
| `scripts/lint-rust.mjs` | 新增 | `pnpm lint:rust` 入口 |
| `scripts/lib/release-gate.mjs` | 新增 | 前门：deny 自检 + 前端门 + clippy 门 + `cargo test --workspace --locked` |
| `scripts/lib/release-rehearsal.mjs` | 新增 | 预演：只读全量校验 + 报告落盘 |
| `scripts/release.mjs` | 改 | 前门在版本写入之前；`--skip-preflight`；前门结果写进 manifest |
| `scripts/lib/release-publish.mjs` | 改 | 拆成预演段 + 外发段；决策固定为预演结果；`--skip-rehearsal` |
| `scripts/lib/crates-release.mjs` | 改 | 本地包双路径探测 + 硬失败 + `verified` 语义 |
| `scripts/lib/release-windows.mjs` | 改 | `cargo tauri bundle -vv` → `-v` |
| `scripts/finalize-release.mjs` / `scripts/lib/release-artifacts.mjs` | 改 | 复制 `gates` 字段；缺 release-notes 时醒目提示 |
| `scripts/lib/release-upload.mjs` | 改 | 校验 `release-index.json` 与 manifest 的 `gates` 一致 |
| `scripts/lib/release-run.test.mjs` / `release-publish.test.mjs` / `crates-release.test.mjs` | 改 | 前门/预演/外发的顺序与「零外发」断言；假绿回归 |
| `package.json` | 改 | `lint:rust` 脚本；（档 B）`@tauri-apps/*` 版本 |
| `src-tauri/Cargo.toml` | 改 | （档 B）`webview2-com` / `windows-core` pin 复核 |
| `Cargo.lock` / `pnpm-lock.yaml` | 改 | 档 A / 档 B 的锁更新 |
| `docs/release.md` | 改 | 前门 / 预演 / 逃生开关 / 重跑语义 |
| `AGENTS.md` | 改 | §5.3 加 `pnpm lint:rust`；发版纪律补「前门与预演」 |
| `.agents/memory/FUTURE.md` | 改 | after release（工具链）/ should（档 C、yanked 门、CI、两条死代码） |
| `.agents/implementations/<日期_时间>_<简述>.md` | 新增 | 实施记录（含 D6 写明） |

## Milestones

**M1 · 警告清零 + 编译期 deny**
清 13 条 rustc warning，落 `.cargo/config.toml`。验收：`cargo build --workspace`、`cargo test --workspace --locked` 全绿；`cargo build` 故意留一条警告时必须失败（探针验证）；`Cargo.lock` 不变。**注意**：M1 之后 `cargo clippy` 会红（156 条），直到 M2 完成——这是预期。

**M2 · clippy 分流 + `pnpm lint:rust`**
按 §2 修便宜类、允许风格类、补 `undocumented_unsafe_blocks` 安全注释，落地 `pnpm lint:rust`。验收：`cargo clippy --workspace --all-targets --locked --features raybend-desktop/photo-ai-runtime` **0 warning**；`[workspace.lints.clippy]` 每个 allow 都有注释理由；分流逐条记进实施记录。

**M3 · 前门**
`scripts/lib/release-gate.mjs` + `runRelease` 接入 + `--skip-preflight` + 结果写进 manifest。验收：前门任一项失败时，版本文件与工作树**零改动**、无 `dist/` 变化、无锁残留；`RUSTFLAGS` 被旁路时前门报错；跳过时 manifest 与日志如实记录；`pnpm test:release` 全绿。

**M4 · 预演 + 外发两段 + crates.io 假绿修复 + 噪音**
`scripts/lib/release-rehearsal.mjs` + `publishRelease` 拆分 + `publishCrate` 双路径与硬失败 + `-vv`→`-v` + release-notes 提示 + `--skip-rehearsal`。验收：单测断言「预演阶段没有任何 push / release create / upload / publish 调用」；预演任一阻断项失败 → 未提交、未推送、未上传、未公开、未发 crate；`cargo package` 缺失时 `publishCrate` 抛错且不打印「核对通过」；现有顺序断言（`crates.io 同步：…位置在 Release 公开之后、官网等待之前`）同步更新；`pnpm release:publish <目录>` 默认只读仍零外发。

**M5 · 依赖档 A**
`cargo update` + 脱离 yanked + 色彩复核。验收：`cargo update --dry-run` 的 yanked 提示清零；`pnpm test:rust`、`pnpm lint:rust`、`pnpm typecheck && pnpm test` 全绿；`pnpm check:color-win` / `pnpm check:color-status` 通过；`cargo publish --dry-run` 不再刷 yanked 警告。

**M6 · 依赖档 B**
tauri 2.13.1 三处硬约束同一次做完。验收：`pnpm test:release` 全绿；`cargo metadata --locked` 通过；`webview2-com` / `windows-core` 各只有一份（`cargo tree -d` 查重）；Windows 侧 `cargo tauri --version` 与前端 `@tauri-apps/cli` 一致；`pnpm debug:win` 产物可用。

**M7 · 文档与记账**
`docs/release.md`、`AGENTS.md`、`.agents/memory/FUTURE.md`（after release / should）、`.agents/implementations/` 记录。验收：文档里的重跑语义与实现一致；FUTURE 条目按档位登记且一条只在一档；实施记录写明 D6 两条死代码按收敛处理。

## Verification

- **自动化**：`pnpm typecheck && pnpm test`、`pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n`、`pnpm lint:rust`、`pnpm test:rust`（= `cargo test --workspace`）、`pnpm test:release`（发布脚本单测）、`pnpm build`。
- **门与预演的「零副作用」证明**：单测用注入的 `run` 记录全部调用，断言前门/预演阶段没有 `git push` / `gh release create|upload|edit` / `cargo publish`；前门失败后断言四个版本文件逐字节未变。
- **deny 生效证明**：一条临时探针（未使用变量）必须让 `cargo build` 失败；`#[expect]` 的 `unfulfilled_lint_expectations` 在警告消失后必须失败。
- **发版链路**：`pnpm release test --win-msi --unsigned --dry-run`（计划与路径映射，不构建）；M4 之后用 `pnpm release:publish <目录>`（默认只读预演）验证预演报告。
- **依赖**：`cargo update --dry-run` 无 yanked；`cargo tree -d` 查 `webview2-com` / `windows-core` 重复；`pnpm check:color-win`、`pnpm check:color-status`、`pnpm check:diagnostics-win`。
- **必须由人类在真机确认（Agent 验收到单元测试为止）**：Windows 安装与启动、更新弹窗、色彩正确性、tauri 2.13 升级后的 WebView 行为。

## Risks

**R1 · deny 打开后，日常 debug 构建与发版构建都会因任何新警告而红。** 工具链升级（1.99.1 → 1.101.0）与档 C 大版本都会引入新 lint；M5/M6 在 deny 之后做，能当场暴露。缓解：工具链升级已推迟到 FUTURE after release 并要求单独一轮重新基线；编译层 deny **不设逃生开关**（要改代码或改配置），逃生开关只在前门与预演层面。

**R2 · 预演的「零外发」被破坏。** 预演段如果误调了有副作用的命令（`gh release create`、`git push`、`cargo publish`），就违背了整条设计。缓解：预演只允许白名单命令（git 只读子集、`gh api` 只读、`gh workflow list`、`cargo package --no-verify --allow-dirty`、`curl` 读索引）；单测断言预演阶段零外发调用。

**R3 · crates.io 本地包路径随 cargo 版本漂移。** 实测当前 cargo 把包落在 `target/package/tmp-crate/`，而脚本只认 `target/package/`；未来版本可能再变。缓解：双路径探测 + 都缺就硬失败 + 单测覆盖「本地包缺失必须失败」；失败信息里打印实际找到的路径。

**R4 · 前门与预演拉长发版时长并新增失败面。** 前门（clippy 40 s + `cargo test --workspace` 分钟级）与预演（重打包 + 远端读）会让「发版」多出几分钟；网络类检查可能偶发失败。缓解：告知项不阻断；逃生开关带理由可跳过；预演失败不浪费 15 分钟构建（重跑 `pnpm release:publish` 即可）。

## Open questions

1. **预演结果不写进 `release-index.json`**（会破坏重跑时的远端字节比对，且 `githubReleasePlan` 拒绝版本目录里的未知文件），改写 `.release/gates/v<版本>.json` + 日志——这与「跳过时在日志与 release-index.json 里如实记录」有出入，请崔总确认是否接受（Q：崔总）。
2. **前端门是否与 Rust 门共用同一个 `--skip-preflight`**，跳过时逐条记录被跳过的门（当前设计：是）。确认人：崔总。
3. **档 B（tauri 2.13.1）需要真机验收窗口**：涉及 WebView2、updater 与安装器行为，Agent 只能到单元测试为止。确认人：崔总（安排验收）。
4. **档 A 的 `lcms2 6.3.0` 色彩复核**用现有 `pnpm check:color-win` / `pnpm check:color-status` 是否足够，还是需要额外的真机样张比对？确认人：崔总。
