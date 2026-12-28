/**
 * **② 预演** —— 零外发的只读全量校验。
 *
 * # 为什么单独一段
 *
 * 崔总 2026-12-27：「发版出错就停的关键就是把最终要发的那一步操作确保放在最后做，
 * 这样前面可能出错的地方都跑过没问题了，再跑到真正往外发的环节。」
 *
 * 所以发布链拆成两段：**预演**（本模块，任何对外写入之前跑完所有可能失败的检查）与
 * **外发**（`release-publish.mjs`，只做写入）。预演里**不允许**出现
 * `git push` / `gh release create|upload|edit` / `cargo publish` —— 单测按这条断言。
 *
 * # 阻断项与告知项
 *
 * 阻断项（任一失败 → 抛错，不进入外发段）：
 * 工作树与来源、deny 是否生效、gh 登录、远端 Release 与已有资产、crates.io 凭据 / 索引 /
 * 版本占用 / 本地重打包预比对、官网 workflow 可达性。
 *
 * 告知项（只读验证不了或不必阻断）：github-pages 的 tag 放行规则、Actions 当前排队状态。
 *
 * # 报告
 *
 * 落 `.release/gates/v<版本>.json`（`.release/` 已 gitignore，不进工作树状态、不参与上传）；
 * `mode` 区分**发版时预演**（`--execute`）与**普通只读预演**（默认）。
 * 预演失败也会写报告 —— 排障时能看到「卡在哪一道」。
 *
 * # 逃生开关
 *
 * `--skip-rehearsal=<理由>` 跳过**远端 / 重型**检查（gh、远端 Release、crates.io、官网）。
 * 本地不变量（分支、来源快照、版本文件、许可锁、并行改动）**不能跳**：外发动作本身
 * 建立在它们之上，跳了等于把提交打在错的树上。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { assertDenyIsInForce } from "./release-gate.mjs";
import { githubReleasePlan } from "./release-upload.mjs";
import { RELEASE_SOURCE_FILES, sha256, versionEdits } from "./release-files.mjs";
import { parseJson } from "./json-text.mjs";
import { CRATE_NAME, crateChanged, crateEligibility, curlIndexText, indexUrl, latestPublishedVersion, parseIndex, readLocalCrateSha } from "./crates-release.mjs";

/** 读远端 Release（列表端点：`releases/tags/<tag>` 对 draft 固定 404）。 */
export function readRemoteRelease({ gh, tag }) {
  const raw = String(gh("api", "repos/C-Thun/raybend/releases?per_page=100"));
  let list;
  try {
    list = JSON.parse(raw);
  } catch (error) {
    throw new Error("gh api 未返回合法 JSON（Release 列表）", { cause: error });
  }
  if (!Array.isArray(list)) throw new Error("gh api 未返回 Release 列表");
  return list.find(item => item?.tag_name === tag) ?? null;
}

/**
 * 核对远端资产与本地是否一致；返回**还缺哪些本地文件**。
 *
 * `requireAll=false` 时只做「已有的必须对得上」（预演 / 补传前）；
 * `requireAll=true` 时缺一个都算失败 —— 这是「公开 Release」那道闸的判据（D2）。
 */
export function verifyRemoteAssets({ plan, remote, requireAll = false, command, readFile = readFileSync }) {
  const expectedAssets = new Map(plan.assets.map(path => [path.split(/[\\/]/).at(-1), path]));
  for (const asset of remote.assets ?? []) {
    const path = expectedAssets.get(asset.name);
    if (!path) throw new Error(`已有 Release 含未知资产，拒绝覆盖：${asset.name}`);
    if (remote.draft && asset.state === "starter" && asset.size === 0) continue; // GitHub 中断上传留下的零字节占位
    const local = readFile(path);
    let digest = asset.digest;
    if (!digest) {
      // 没有 digest 的老资产要下载**原始字节**核对；UTF-8 文本会把安装器里的非法序列换掉，
      // 算出来的哈希必然错（旧实现只在内部命令里指定 encoding:null，抽到本模块时丢了）。
      const bytes = command(
        "gh",
        ["api", `repos/C-Thun/raybend/releases/assets/${asset.id}`, "-H", "Accept: application/octet-stream"],
        { encoding: null, maxBuffer: local.length + 1024 * 1024 },
      );
      digest = `sha256:${sha256(bytes)}`;
    }
    if (asset.size !== local.length || digest !== `sha256:${sha256(local)}`) throw new Error(`已有远程资产与本地不符：${asset.name}`);
    expectedAssets.delete(asset.name);
  }
  if (requireAll && expectedAssets.size) throw new Error("上传尚未完整；Release 保持草稿，请重跑同一发布指令");
  return [...expectedAssets.values()];
}

/**
 * 跑预演。
 *
 * @returns {{plan: object, manifest: object, local: {base: string, head: string, changes: string[], statusPaths: () => string[]}, decisions: {crate: object, remote: {release: object|null}}, report: object}}
 */
export function rehearsePublish({
  root,
  directory,
  execute = false,
  noCrates = false,
  run = execFileSync,
  log = console.log,
  env = process.env,
  readIndexText,
  home = homedir(),
  skip = null,
} = {}) {
  const checks = [];
  const record = (name, status, detail) => checks.push({ name, status, detail });
  const report = () => ({
    version: plan?.version ?? null,
    gitHash: plan?.gitHash ?? null,
    ranAt: new Date().toISOString(),
    mode: execute ? "execute" : "preview",
    skipped: skip === null || skip === undefined ? null : { reason: String(skip).trim() },
    checks,
  });
  let plan = null;
  const writeReport = () => {
    if (!plan) return;
    const dir = join(root, ".release", "gates");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `v${plan.version}.json`), JSON.stringify(report(), null, 2) + "\n");
  };
  /** 阻断项失败：记一条 fail、写报告、再抛。 */
  const fail = (name, error) => {
    record(name, "fail", String(error?.message ?? error));
    writeReport();
    throw error;
  };

  try {
    // ── 本地不变量（外发动作自身的前提，任何模式都跑） ──────────────────────────
    plan = githubReleasePlan(directory);
    const manifest = parseJson(readFileSync(join(directory, "raybend-build.json"), "utf8"), "构建清单 raybend-build.json");
    const command = (cmd, args, extra = {}) => run(cmd, args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], ...extra });
    const git = (...args) => String(command("git", args)).trim();
    const gh = (...args) => command("gh", args);

    const base = git("rev-parse", `${plan.gitHash}^{commit}`);
    const head = git("rev-parse", "HEAD");
    const branch = git("symbolic-ref", "--short", "HEAD");
    if (branch !== "master") throw new Error("当前发行流程要求 master 分支；不自动切换或合并分支");
    if (!/^(git@github\.com:C-Thun\/raybend(?:\.git)?|https:\/\/github\.com\/C-Thun\/raybend(?:\.git)?)$/i.test(git("remote", "get-url", "origin"))) {
      throw new Error("origin 必须是 C-Thun/raybend，避免推送到错误仓库");
    }
    if (head !== base && git("rev-list", "--parents", "-n", "1", "HEAD") !== `${head} ${base}`) {
      throw new Error("HEAD 已离开构建来源；请重新构建，不能发布并行提交");
    }
    const sourceFiles = manifest.sourceFiles;
    for (const path of RELEASE_SOURCE_FILES) {
      if (!sourceFiles || !/^[a-f0-9]{64}$/.test(sourceFiles[path] ?? "") || sha256(readFileSync(join(root, path))) !== sourceFiles[path]) {
        throw new Error(`源码已改变或缺构建快照：${path}`);
      }
    }
    const expected = versionEdits(root, plan.version, path => String(command("git", ["show", `${base}:${relative(root, path).replaceAll("\\", "/")}`])));
    for (const edit of expected) {
      if (readFileSync(edit.path, "utf8") !== edit.after) throw new Error(`版本文件含升版以外的改动：${relative(root, edit.path)}`);
    }
    const license = parseJson(readFileSync(join(root, "public/legal/third-party.json"), "utf8"), "public/legal/third-party.json");
    if (license.locks?.cargo !== sha256(readFileSync(join(root, "Cargo.lock"))) || license.locks?.pnpm !== sha256(readFileSync(join(root, "pnpm-lock.yaml")))) {
      throw new Error("许可清单锁摘要不匹配");
    }
    const statusPaths = () => String(command("git", ["status", "--porcelain=v1", "-z"])).split("\0").filter(Boolean).map(entry => {
      if (!/^[ MARC?!]{2} /.test(entry) || entry.startsWith("R") || entry[1] === "R") throw new Error("发行期间存在重命名或未知状态");
      return entry.slice(3);
    });
    const changes = statusPaths();
    if (changes.some(path => !RELEASE_SOURCE_FILES.includes(path))) {
      throw new Error("工作树含并行改动/未跟踪文件；请先收口，发布脚本不会提交它们");
    }
    if (git("diff", "--cached", "--name-only")) throw new Error("暂存区非空；请先人工处理，避免混入发布提交");
    record("working-tree", "pass", `分支 ${branch} · 来源 ${base.slice(0, 12)} · 待提交 ${changes.length} 个版本文件`);

    try {
      assertDenyIsInForce(env);
      record("deny-in-force", "pass", ".cargo/config.toml 的 -D warnings 未被 rustflags 环境变量旁路");
    } catch (error) {
      fail("deny-in-force", error);
    }

    const crate = { publish: false, reason: "", alreadyPublished: false, localSha: null };
    const remote = { release: null };

    // ── 远端 / 重型检查（逃生开关只跳这一段） ────────────────────────────────
    if (skip !== null && skip !== undefined) {
      const reason = String(skip).trim();
      if (!reason) throw new Error("跳过预演必须写理由：--skip-rehearsal=<理由>");
      log(`⚠ 预演已跳过（--skip-rehearsal）：${reason}；本地不变量仍然照常核对`);
      for (const name of ["gh-auth", "remote-release", "crates.io", "website-workflow", "pages-environment", "actions-queue"]) {
        record(name, "informational", `已跳过（${reason}）`);
      }
      crate.publish = false;
      crate.reason = `预演被跳过（${reason}）：本次不自动同步 crates.io`;
      writeReport();
      return { plan, manifest, local: { base, head, changes, statusPaths }, decisions: { crate, remote }, report: report() };
    }

    try {
      gh("auth", "status");
      record("gh-auth", "pass", "gh 已登录");
    } catch {
      fail("gh-auth", new Error("需在 WSL 安装并登录 GitHub CLI gh（https://cli.github.com/），尚未改写 git 或上传"));
    }

    try {
      const release = readRemoteRelease({ gh, tag: plan.tag });
      if (release && (release.tag_name !== plan.tag || release.prerelease !== plan.prerelease)) {
        throw new Error("已有 Release 通道/tag 不匹配；不覆盖");
      }
      if (release) verifyRemoteAssets({ plan, remote: release, requireAll: !release.draft, command });
      remote.release = release;
      record("remote-release", "pass", release ? `已有 ${release.draft ? "草稿" : "公开"} Release，资产逐字节对得上` : "远端还没有本版 Release");
    } catch (error) {
      fail("remote-release", error);
    }

    // crates.io：凭据 → 索引 → 是否要发 → 版本占用与本地重打包预比对
    try {
      const eligibility = crateEligibility({ version: plan.version, prerelease: plan.prerelease, noCrates });
      crate.publish = eligibility.publish;
      crate.reason = eligibility.reason;
      if (!eligibility.publish) {
        record("crates.io", "informational", eligibility.reason);
      } else {
        const credentialFile = join(home, ".cargo", "credentials.toml");
        if (!env.CARGO_REGISTRY_TOKEN && !existsSync(credentialFile)) {
          throw new Error("本机未登录 crates.io：先**不带参数**执行 cargo login（token 从 stdin 读）或设置 CARGO_REGISTRY_TOKEN");
        }
        const read = readIndexText ?? curlIndexText({ run });
        const latest = latestPublishedVersion({ readIndexText: read });
        if (!latest.ok) throw new Error(`crates.io 索引暂不可读（${latest.reason}）`);
        const change = crateChanged({ root, base, lastVersion: latest.version, run });
        if (!change.changed) {
          crate.publish = false;
          crate.reason = change.reason;
          record("crates.io", "informational", `${change.reason} —— 本版跳过，等下个核心库有改动的版本再发`);
        } else {
          const entries = parseIndex(read(indexUrl(CRATE_NAME)));
          const existing = entries.find(entry => entry.version === plan.version);
          if (existing?.yanked) throw new Error(`crates.io 上 ${CRATE_NAME} ${plan.version} 已被 yank：版本号不可复用，请升版后再发`);
          if (existing) {
            // 预演里就重打包比对：真比对过，外发段才不用再判一次。
            run("cargo", ["package", "-p", CRATE_NAME, "--no-verify", "--allow-dirty"], { cwd: root, encoding: "utf8" });
            const local = readLocalCrateSha(root, plan.version);
            if (local.sha256 !== existing.checksum) {
              throw new Error(`crates.io 上已有 ${CRATE_NAME} ${plan.version}，且内容与本地重打包不一致（远端 ${existing.checksum.slice(0, 12)}… ≠ 本地 ${local.sha256.slice(0, 12)}…）：版本号不可覆盖，请升版后再发`);
            }
            crate.alreadyPublished = true;
            crate.localSha = local.sha256;
            record("crates.io", "pass", `已发布且与本地重打包一致（sha256 ${local.sha256.slice(0, 12)}…），外发段不再上传`);
          } else {
            record("crates.io", "pass", `${change.reason}；版本尚未发布，外发段上传后与索引 cksum 核对`);
          }
        }
      }
    } catch (error) {
      fail("crates.io", error);
    }

    try {
      const workflows = JSON.parse(String(gh("workflow", "list", "--repo", "C-Thun/raybend", "--json", "path,state", "--limit", "100")));
      if (!Array.isArray(workflows)) throw new Error("gh workflow list 未返回数组");
      const site = workflows.find(item => String(item?.path ?? "").endsWith("website.yml"));
      if (!site) throw new Error("远端没有 website.yml 工作流；Release 公开后官网不会更新");
      if (site.state !== "active") throw new Error(`website.yml 当前是 ${site.state}（不是 active）；Release 公开后官网不会更新`);
      record("website-workflow", "pass", "website.yml 存在且 active");
    } catch (error) {
      fail("website-workflow", error);
    }

    // 告知项：读不到不算失败，只记下来。
    try {
      const policies = JSON.parse(String(gh("api", "repos/C-Thun/raybend/environments/github-pages/deployment-branch-policies")));
      const allowsTag = (policies?.branch_policies ?? []).some(policy => policy?.name === "v*");
      record("pages-environment", "informational", allowsTag ? "github-pages 允许 v* tag 部署" : "⚠ github-pages 未看到 v* tag 规则；公开后官网可能不更新（2026-10-15 v0.1.2 踩过）");
    } catch (error) {
      record("pages-environment", "informational", `未能预检（${String(error?.message ?? error).slice(0, 80)}）`);
    }
    try {
      const runs = JSON.parse(String(gh("run", "list", "--repo", "C-Thun/raybend", "--workflow", "website.yml", "--limit", "1", "--json", "status,conclusion,createdAt")));
      const last = Array.isArray(runs) ? runs[0] : null;
      record("actions-queue", "informational", last ? `上一次官网构建：${last.status}${last.conclusion ? `/${last.conclusion}` : ""}` : "官网工作流暂无运行记录");
    } catch (error) {
      record("actions-queue", "informational", `未能预检（${String(error?.message ?? error).slice(0, 80)}）`);
    }

    writeReport();
    return { plan, manifest, local: { base, head, changes, statusPaths }, decisions: { crate, remote }, report: report() };
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    // 给两个 CLI 入口一个可靠标记：这类失败发生在任何提交 / 推送 / 上传 / 公开 / 发 crate 之前，
    // 不能套用「已完成的提交/tag/上传保留」这种让人以为已经发了一半的旧提示。
    failure.rehearsalFailed = true;
    if (!checks.some(check => check.status === "fail")) record("rehearsal", "fail", String(failure.message));
    writeReport();
    throw failure;
  }
}
