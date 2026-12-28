#!/usr/bin/env node
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishRelease } from './lib/release-publish.mjs';
const directoryHint = process.argv[2] ?? '<目录>';
try {
  const [directory, ...flags] = process.argv.slice(2);
  const allowed = ['--execute', '--dry-run', '--no-crates'];
  const skipFlags = flags.filter(flag => flag === '--skip-rehearsal' || flag.startsWith('--skip-rehearsal='));
  const usage = '用法：pnpm release:publish <release-out/v版本> [--execute|--dry-run] [--no-crates] [--skip-rehearsal=<理由>]；默认只读预演（零外发），实际发布由崔总执行 --execute；--no-crates 跳过 crates.io 同步；--skip-rehearsal 跳过远端/重型预演检查（必须写理由，本地不变量照常核对）';
  if (!directory || new Set(flags).size !== flags.length || skipFlags.length > 1 || flags.some(flag => !allowed.includes(flag) && !skipFlags.includes(flag))) throw new Error(usage);
  // 逃生开关必须带理由：裸 --skip-rehearsal 传空串，由预演模块当场报错。
  const skipRehearsal = skipFlags.length === 0 ? null : (skipFlags[0] === '--skip-rehearsal' ? '' : skipFlags[0].slice('--skip-rehearsal='.length));
  publishRelease({ root: resolve(dirname(fileURLToPath(import.meta.url)), '..'), directory: resolve(directory), execute: flags.includes('--execute'), noCrates: flags.includes('--no-crates'), skipRehearsal });
} catch (error) {
  if (error?.rehearsalFailed) {
    console.error(`✗ 预演失败：${error.message}\n尚未提交、推送、上传、公开或发布 crates.io。排障后重跑 pnpm release:publish ${directoryHint}（默认只读 = 再预演一次；确认后加 --execute），不必重新构建。\n若要放弃本次发版：git restore -- package.json Cargo.toml Cargo.lock public/legal/third-party.json`);
  } else {
    console.error(`✗ ${error.message}\n已完成的提交/tag/上传保留。排障后重跑同一发布指令；不要删除 tag 或覆盖资产。`);
  }
  process.exitCode = 1;
}
