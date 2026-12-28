/**
 * **发版前门** —— 任何版本写入 / 锁 / 产物之前，把所有可能失败的质量门跑完。
 *
 * # 为什么是「前门」
 *
 * 0.3.0 那次发版（2026-12-26）暴露的是：发布脚本**完全不做质量门** —— 既不跑类型检查、
 * 也不跑测试、也不跑 clippy，一路 build 到底。崔总的要求是「发版出错就停」，而
 * 「出错就停」的前提是**先有门**。这道门放在 `applyVersionEdits` 之前：它失败时
 * 版本文件、`dist/`、锁、镜像**一样都没动过**（零副作用），重跑代价是零。
 *
 * # 顺序与判据
 *
 * 1. **deny 自检**：`RUSTFLAGS` / `CARGO_BUILD_RUSTFLAGS` / `CARGO_ENCODED_RUSTFLAGS`
 *    会按 Cargo 的优先级**覆盖** `.cargo/config.toml` 的 `[build] rustflags`；被旁路时
 *    clippy/build 的 `-D warnings` 就不生效，
 *    「清单外的新警告直接失败」这条规矩会静默失效 —— 所以先查它。
 * 2. 前端门：`typecheck` → `test` → `lint:colors` → `lint:arch` → `lint:i18n`。
 * 3. Rust clippy 门：`pnpm lint:rust`（`--all-targets` + AI feature，与发版构建同配置）。
 * 4. Rust 测试门：`cargo test --workspace --locked`（不用 `pnpm test:rust` —— 那层带擦屁股逻辑）。
 *
 * 任一步失败即抛错，后面的不再跑。
 *
 * # 逃生开关
 *
 * `--skip-preflight=<理由>`：必须带理由（D10），跳过时把「被跳过的门清单 + 理由」
 * 记进返回值，由 `release.mjs` 写进 `raybend-build.json` 的 `gates.preflight`，
 * 再由 `release-artifacts.mjs` 复制到 `release-index.json` —— 发出去的包上带着
 * 「这道门被跳过了」的记录，不允许静默绕过。
 */
import { execFileSync } from "node:child_process";

/** 前门的固定顺序（对外可见的 id 会被写进构建清单，别随手改）。 */
export const PREFLIGHT_STEPS = Object.freeze([
  { id: "frontend-typecheck", command: "pnpm", args: ["typecheck"], title: "前端类型检查" },
  { id: "frontend-test", command: "pnpm", args: ["test"], title: "前端单元测试" },
  { id: "frontend-lint-colors", command: "pnpm", args: ["lint:colors"], title: "色值令牌检查" },
  { id: "frontend-lint-arch", command: "pnpm", args: ["lint:arch"], title: "前端分层检查" },
  { id: "frontend-lint-i18n", command: "pnpm", args: ["lint:i18n"], title: "文案硬编码检查" },
  { id: "rust-clippy", command: "pnpm", args: ["lint:rust"], title: "Rust clippy（--all-targets + AI feature）" },
  { id: "rust-test", command: "cargo", args: ["test", "--workspace", "--locked"], title: "Rust 单元测试（--workspace）" },
]);

/** `-D warnings` 的几种写法（`RUSTFLAGS` 里出现任意一种就算 deny 仍在）。 */
const DENY_FLAGS = /(^|\s)(?:-D\s+warnings|-Dwarnings|--deny[= ]warnings)(\s|$)/;

/**
 * 编译期 deny 是否仍然生效。
 *
 * 实测（cargo 1.99，2026-12-27）：`CARGO_ENCODED_RUSTFLAGS`（即使为空）> `RUSTFLAGS`
 * （即使为空）> 非空 `CARGO_BUILD_RUSTFLAGS` > `.cargo/config.toml`。所以这里判断的是
 * **实际生效的那一层**，不能看见某个变量里有 `-D warnings` 就放行，也不能把空的
 * `RUSTFLAGS` 当成「没设置」。
 *
 * @param {Record<string, string | undefined>} env
 */
export function assertDenyIsInForce(env = process.env) {
  let override = null;
  if (typeof env.CARGO_ENCODED_RUSTFLAGS === "string") {
    override = { name: "CARGO_ENCODED_RUSTFLAGS", flags: env.CARGO_ENCODED_RUSTFLAGS.replaceAll("\u001f", " ") };
  } else if (typeof env.RUSTFLAGS === "string") {
    override = { name: "RUSTFLAGS", flags: env.RUSTFLAGS };
  } else if (typeof env.CARGO_BUILD_RUSTFLAGS === "string" && env.CARGO_BUILD_RUSTFLAGS !== "") {
    override = { name: "CARGO_BUILD_RUSTFLAGS", flags: env.CARGO_BUILD_RUSTFLAGS };
  }
  if (override === null || DENY_FLAGS.test(override.flags)) return;
  throw new Error(
    `${override.name}=${JSON.stringify(override.flags)} 覆盖了 .cargo/config.toml 的 [build] rustflags，编译期 deny 被旁路` +
      "（清单外的新警告不会让构建失败）；清掉这些 rustflags 覆盖变量，或让实际生效的那一层带上 -D warnings 再发版",
  );
}

/**
 * 跑前门。
 *
 * @param {object} options
 * @param {string} options.root 仓库根（子进程 cwd）
 * @param {Record<string, string | undefined>} [options.env]
 * @param {typeof execFileSync} [options.run] 注入用（单测）
 * @param {(...args: unknown[]) => void} [options.log]
 * @param {string | null} [options.skip] 逃生开关的理由；给了就一道门都不跑
 * @returns {{status: 'passed' | 'skipped', reason: string | null, gates: {id: string, status: 'passed' | 'skipped'}[]}}
 */
export function preflightGate({ root, env = process.env, run = execFileSync, log = console.log, skip = null } = {}) {
  if (skip !== null && skip !== undefined) {
    const reason = String(skip).trim();
    if (!reason) throw new Error("跳过前门必须写理由：--skip-preflight=<理由>");
    log(`⚠ 前门已跳过（--skip-preflight）：${reason}`);
    return {
      status: "skipped",
      reason,
      gates: PREFLIGHT_STEPS.map((step) => ({ id: step.id, status: "skipped" })),
    };
  }
  assertDenyIsInForce(env);
  const gates = [];
  for (const [index, step] of PREFLIGHT_STEPS.entries()) {
    log(`── 前门 ${index + 1}/${PREFLIGHT_STEPS.length}：${step.title}（${step.command} ${step.args.join(" ")}）`);
    run(step.command, step.args, { cwd: root, stdio: "inherit", env });
    gates.push({ id: step.id, status: "passed" });
  }
  log(`✓ 前门全绿（${gates.length} 道）`);
  return { status: "passed", reason: null, gates };
}

/** 校验落盘用的前门记录（构建清单 / 发布索引共用同一份判据）。 */
export function assertPreflightRecord(value) {
  if (value === undefined) return; // 老产物（0.3.0 及以前）没有这道字段
  const status = value?.status;
  if (status !== "passed" && status !== "skipped") throw new Error("非法的前门记录：status 必须是 passed / skipped");
  if (!Array.isArray(value.gates) || value.gates.some((gate) => typeof gate?.id !== "string" || !["passed", "skipped"].includes(gate?.status))) {
    throw new Error("非法的前门记录：gates 必须是 {id, status} 数组");
  }
  if (status === "skipped" && !(typeof value.reason === "string" && value.reason.trim())) {
    throw new Error("非法的前门记录：跳过前门必须带理由");
  }
  if (status === "passed" && value.gates.some((gate) => gate.status !== "passed")) {
    throw new Error("非法的前门记录：status=passed 时不能有被跳过的门");
  }
}
