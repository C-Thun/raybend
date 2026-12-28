#!/usr/bin/env node
/**
 * **Rust lint 门** —— 一条命令跑完 workspace 全部目标的 clippy。
 *
 *   pnpm lint:rust                       # 发版前门与日常都用这一条
 *   pnpm lint:rust -p raybend            # 额外参数原样透传给 cargo
 *
 * # 为什么这里不写 `-D warnings`
 *
 * 「我们的警告一律是错误」这条规矩只有**一个**来源：仓库根的 `.cargo/config.toml`
 * 里的 `[build] rustflags = ["-D", "warnings"]`。命令里再写一遍就有两个来源，
 * 迟早漂（而且写在 `[workspace.lints.rust]` 里会被内联进发到 crates.io 的
 * `Cargo.toml`，让下游构建因未来 rustc 的新警告而失败 —— 2026-12-27 实测）。
 *
 * # 为什么带 `--features raybend-desktop/photo-ai-runtime`
 *
 * 发版构建带 AI feature，`src-tauri/src/photo_ai.rs` 那一整块只在它打开时编译；
 * 不带就会漏掉那里的 cfg 警告（2026-12-26 的 0.3.0 发版就是这么漏的）。
 * `--all-targets` 覆盖测试与 examples —— `cargo test --workspace` 会编它们。
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2).filter((arg) => arg !== "--");

const result = spawnSync(
  "cargo",
  [
    "clippy",
    "--workspace",
    "--all-targets",
    "--locked",
    "--features",
    "raybend-desktop/photo-ai-runtime",
    ...args,
  ],
  { stdio: "inherit", cwd: ROOT },
);

process.exit(result.status ?? 1);
