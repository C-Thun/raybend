# 2026-12-29T11:34+08:00 — 补齐 tauri-plugin@2.8.1 的 Apache-2.0 原文，解除许可证生成阻断

发版/构建在 `pnpm licenses:generate` 中断：`Error: 许可证原文缺失：tauri-plugin@2.8.1 (Apache-2.0 OR MIT)`。

## 根因

`2092080` 的 `cargo update` 把 `tauri-plugin` 从 2.7.2 升到 2.8.1（`tauri-plugin-dialog` 等插件的依赖）。该 crate 发布包内不带 LICENSE 文件；`legal/upstream-license-overrides.json` 的键含版本号，既有 `tauri-plugin@2.6.3` / `@2.7.2` 两条都不命中新版本；`scripts/generate-licenses.mjs` 的 `standardTexts` 兜底表只有 MIT 与 MPL-2.0，没有 Apache-2.0，于是抛错。

## 修法

按 `2026-11-17_0106_fix-license-overrides-blocking-release.md` 的既定做法，在 `legal/upstream-license-overrides.json` 补一条 `tauri-plugin@2.8.1` override（保持原键序，只在末尾插入 4 行）：

- 来源：`https://raw.githubusercontent.com/tauri-apps/tauri/e8a798648533627cda58889c09ec970a47e56dc8/LICENSE-APACHE-2.0`（commit 取自该 crate 的 `.cargo_vcs_info.json`）；
- 文本：同一 commit 下本地 cargo registry 里的 `tauri-2.13.1/LICENSE-APACHE-2.0`（`.cargo_vcs_info.json` 指向同一 commit `e8a79864…`）。与既有 `tauri-plugin@2.7.2` 的 override 文本逐字节一致（SHA-256 `0d542e0c8804…`，10174 字节）。

## 排查

照 `cargoLicenses` 的判定逻辑对当前 Windows 依赖（488 个）全量复查：仅 `tauri-plugin@2.8.1` 缺原文（`selectors@0.41.0`、`webview2-com@0.39.1`、`webview2-com-sys@0.39.1` 走 MIT/MPL 标准兜底，`libwebp-sys@0.9.6` 等走 override）。

## 验证

- `pnpm licenses:generate` → `许可清单：594 项；SPDX 原文补足：libwebp-sys@0.9.6, selectors@0.41.0, webview2-com-sys@0.39.1, webview2-com@0.39.1`；
- 连跑两次 `public/legal/third-party.json` SHA-256 一致（`f9eccd92…`）；
- `public/legal/third-party.json` 中 `tauri-plugin@2.8.1` 为 `upstream-license`；
- `pnpm build` 通过，重建 `dist/`（含新的 `third-party.json`）。

## 遗留

- 旧的 `tauri-plugin@2.6.3` / `@2.7.2`、`webview2-com@0.38.2` 等失效 override 保留未删（与上次记录一致，避免误伤回退场景）；`override` 按 `名@版本` 精确命中，每次依赖升版仍可能遇到同类问题，继续沿用「补 override」的做法。
