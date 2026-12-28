import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CRATE_NAME, curlIndexText, publishCrate } from './crates-release.mjs';
import { sha256, RELEASE_SOURCE_FILES } from './release-files.mjs';
import { readRemoteRelease, rehearsePublish, verifyRemoteAssets } from './release-rehearsal.mjs';

export { RELEASE_SOURCE_FILES } from './release-files.mjs';

/**
 * 发布 = **② 预演（零外发）+ ③ 外发（只写入）**。
 *
 * 预演由 `release-rehearsal.mjs` 完成：所有可能失败的检查都在任何对外写入之前跑完并全绿，
 * 决策（要不要发 crate、远端有没有本版 Release）也在那里定下来；本文件的外发段**不再重新判定**，
 * 只做写入：提交 → tag → 原子推送 → 建草稿 → 上传 → **远端字节核对（公开的闸门）** →
 * 公开 Release → crates.io → 等官网。
 *
 * 发布副作用只在崔总显式 `--execute` 时执行；`run` / `rehearse` 注入用于完全离线的合成回归。
 */
export function publishRelease({
  root,
  directory,
  execute = false,
  noCrates = false,
  run = execFileSync,
  log = console.log,
  crates = publishCrate,
  wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000),
  readIndexText,
  env = process.env,
  home,
  rehearse = rehearsePublish,
  skipRehearsal = null,
} = {}) {
  // ② 预演：失败即抛，此时没有任何提交 / 推送 / 上传 / 公开 / 发 crate。
  const { plan, manifest, local, decisions, report } = rehearse({ root, directory, execute, noCrates, run, log, env, readIndexText, home, skip: skipRehearsal });
  const { crate } = decisions;
  log(`预演${report.skipped ? '（部分跳过）' : '全绿'}：${report.checks.filter(check => check.status === 'pass').length} 项通过 · 报告 .release/gates/v${plan.version}.json`);

  if (!execute) {
    log(`预览：${plan.tag}；将只提交版本/许可资源，创建精确 tag，原子推送 master + 该 tag，上传草稿并核对全部字节，再公开发布。\n官网由 release:published 事件自动构建并部署 Pages。没有执行 git 写入或任何对外发布；预演已完成只读联网核对。\ncrates.io（只在本指令实际执行时）：${crate.reason}`);
    return plan;
  }

  // ③ 外发（只写入）
  const command = (cmd, args, extra = {}) => run(cmd, args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...extra });
  const git = (...args) => String(command('git', args)).trim();
  const gh = (...args) => command('gh', args);
  const { base, changes, statusPaths } = local;
  const sourceFiles = manifest.sourceFiles;
  let head = local.head;
  let release = decisions.remote.release;

  const checkParallel = () => {
    const paths = statusPaths();
    if (paths.some(path => !RELEASE_SOURCE_FILES.includes(path))) throw new Error('工作树含并行改动/未跟踪文件；请先收口，发布脚本不会提交它们');
    return paths;
  };
  const readRemote = () => readRemoteRelease({ gh, tag: plan.tag });
  const verifyAssets = (remote, requireAll = false) => verifyRemoteAssets({ plan, remote, requireAll, command });

  if (head !== base && changes.length) throw new Error('发布提交之后又有变化，拒绝二次提交');
  if (changes.length) {
    command('git', ['add', '--', ...RELEASE_SOURCE_FILES]);
    checkParallel();
    for (const path of RELEASE_SOURCE_FILES) {
      if (sha256(readFileSync(join(root, path))) !== sourceFiles[path] || sha256(command('git', ['show', `:${path}`], { encoding: null })) !== sourceFiles[path]) {
        throw new Error(`暂存期间文件改变：${path}`);
      }
    }
    command('git', ['commit', '-m', `chore: 发布版本 ${plan.version}`]);
    head = git('rev-parse', 'HEAD');
  }
  if (statusPaths().length) throw new Error('发布提交后出现并行改动；保留现场，尚未推送');

  const tags = git('tag', '--list', plan.tag);
  if (tags) {
    if (git('rev-parse', `${plan.tag}^{commit}`) !== head) throw new Error('已有 tag 指向其它提交，不覆盖');
  } else command('git', ['tag', '-a', plan.tag, '-m', `RayBend ${plan.version}`]);
  command('git', ['push', '--atomic', 'origin', 'HEAD:refs/heads/master', `refs/tags/${plan.tag}:refs/tags/${plan.tag}`]);

  if (!release) {
    gh('release', 'create', plan.tag, '--repo', 'C-Thun/raybend', '--verify-tag', '--draft', '--title', `RayBend ${plan.version}`, '--notes-file', plan.notes, ...(plan.prerelease ? ['--prerelease'] : []));
    // 列表端点对**刚创建的草稿**有秒级索引延迟（2026-10-31 v0.1.4 实测 create 返回 0 后立刻列空）。
    for (let attempt = 0; attempt < 10 && !release; attempt++) {
      if (attempt) wait();
      release = readRemote();
    }
    if (!release) throw new Error('创建后未找到 Release（已轮询约 18s，草稿可能已建成）；请重跑同一指令');
  }
  if (release.draft) {
    const missing = verifyAssets(release);
    for (const asset of release.assets ?? []) {
      if (asset.state === 'starter' && asset.size === 0 && missing.some(path => path.split(/[\\/]/).at(-1) === asset.name)) {
        gh('release', 'delete-asset', plan.tag, asset.name, '--repo', 'C-Thun/raybend', '--yes');
      }
    }
    if (missing.length) gh('release', 'upload', plan.tag, ...missing, '--repo', 'C-Thun/raybend');
    release = readRemote();
    if (!release) throw new Error('上传后 Release 不可读');
    // D2：外发段唯一保留的闸 —— 远端字节对不上就不公开、不发 crate。
    verifyAssets(release, true);
    gh('release', 'edit', plan.tag, '--repo', 'C-Thun/raybend', '--draft=false', `--latest=${!plan.prerelease}`);
  }

  // crates.io：发不发、是不是已经发过，都由预演定下来；这里只执行上传。
  let crateResult;
  if (!crate.publish) log(`crates.io：${crate.reason}，未同步核心库`);
  else if (crate.alreadyPublished) log(`crates.io：${CRATE_NAME} ${plan.version} 已发布且与本地内容一致（预演已核对 sha256 ${crate.localSha.slice(0, 12)}…），跳过`);
  else crateResult = crates({ root, version: plan.version, run, log, wait, readIndexText: readIndexText ?? curlIndexText({ run }) });

  if (!plan.prerelease) {
    release = readRemote();
    let siteRun;
    for (let attempt = 0; attempt < 30; attempt++) {
      const runs = JSON.parse(String(gh('run', 'list', '--repo', 'C-Thun/raybend', '--workflow', 'website.yml', '--event', 'release', '--limit', '20', '--json', 'databaseId,createdAt,headSha,status,conclusion')), 'gh run list 输出');
      siteRun = runs.find(r => r.headSha === head && Date.parse(r.createdAt) >= Date.parse(release.published_at) - 5000);
      if (siteRun) break;
      wait();
    }
    if (!siteRun) throw new Error('GitHub Release 已公开，但尚未找到官网工作流；请检查 Actions 开关/令牌，重跑发布指令不会重传包');
    if (siteRun.status === 'completed' && siteRun.conclusion !== 'success') {
      gh('run', 'rerun', String(siteRun.databaseId), '--repo', 'C-Thun/raybend', '--failed');
      wait();
    }
    command('gh', ['run', 'watch', String(siteRun.databaseId), '--repo', 'C-Thun/raybend', '--exit-status'], { stdio: 'inherit' });
  }

  let crateLine;
  if (crate.publish) {
    if (crate.alreadyPublished) {
      crateLine = `crates.io：${CRATE_NAME} ${plan.version} 此前已发布（预演已核对内容与本地一致）`;
    } else {
      let suffix = '';
      if (crateResult?.warning === 'index-lag') suffix = '（索引尚未刷新，稍后自查）';
      else if (crateResult?.warning === 'checksum-mismatch') suffix = '（❗索引 checksum 与本地包不一致，请人工核对）';
      const action = crateResult?.action === 'already-published' ? '此前已发布（内容与本地一致）' : '已发布';
      crateLine = `crates.io：${CRATE_NAME} ${plan.version} ${action} · https://crates.io/crates/${CRATE_NAME}/${plan.version}${suffix}`;
    }
  } else {
    crateLine = `crates.io：未同步（${crate.reason}）`;
  }
  log(`已发布：https://github.com/C-Thun/raybend/releases/tag/${plan.tag}\n安装器：https://github.com/C-Thun/raybend/releases/download/${plan.tag}/${encodeURIComponent(plan.assets.find(p => p.toLowerCase().endsWith('.exe'))?.split(/[\\/]/).at(-1) ?? '')}\n${crateLine}\n${plan.prerelease ? '预览版不上官网；beta 更新 JSON 部署仍按 docs/release.md。' : '官网 Actions 构建/Pages 部署已通过：https://github.com/C-Thun/raybend/actions/workflows/website.yml\n下载区已由本版 Release 数据自动生成；仍需您打开官网确认访问结果。'}`);
  return plan;
}
