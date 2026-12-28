#!/usr/bin/env node
/** 由崔总在生成/签名安装器后执行；不上传、不创建 tag。 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './lib/release-files.mjs';
import { releaseMetadata, releaseNotesSummary } from './lib/release-artifacts.mjs';
import { toWindowsPath } from './lib/windows-paths.mjs';

export function finalizeRelease({ argv = process.argv.slice(2), run = execFileSync, log = console.log, selectVersion, requiredTargets = [] } = {}) {
  const [directory, ...args] = argv;
  const options = {};
  let allowUnsigned = false;
  if (!directory) throw new Error('用法：pnpm release:finalize <bundle目录> --manifest <raybend-build.json> --out <全新输出目录> [--base-url <HTTPS下载基址>] [--allow-unsigned]');
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--allow-unsigned') {
      if (allowUnsigned) throw new Error('重复参数');
      allowUnsigned = true;
      continue;
    }
    if (!['--manifest', '--out', '--base-url'].includes(arg) || !args[i + 1] || args[i + 1].startsWith('--') || options[arg]) throw new Error('非法/重复参数');
    options[arg] = args[++i];
  }
  if (!options['--manifest'] || !options['--out']) throw new Error('缺少 manifest/out');
  const out = resolve(options['--out']);
  if (existsSync(out)) throw new Error('输出目录已存在；请选全新目录，避免覆盖并行文件或混入旧包');
  const artifacts = [], contents = new Map();
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error('发布目录不允许符号链接');
      if (entry.isDirectory()) walk(path);
      else if (/\.(exe|msi)$/i.test(entry.name)) {
        if (selectVersion && !entry.name.startsWith(`RayBend_${selectVersion}_`)) continue;
        const target = entry.name.toLowerCase().endsWith('.msi') ? 'msi' : 'nsis';
        if (requiredTargets.length && !requiredTargets.includes(target)) continue;
        const bytes = readFileSync(path);
        let verified = false;
        if (!allowUnsigned) {
          const windowsPath = toWindowsPath(path, { run });
          run('signtool.exe', ['verify', '/pa', '/all', windowsPath], { stdio: 'inherit' });
          verified = true;
        }
        const signature = options['--base-url'] && existsSync(`${path}.sig`) ? readFileSync(`${path}.sig`, 'utf8') : undefined;
        const name = basename(path);
        artifacts.push({ name, sha256: sha256(bytes), bytes: bytes.length, verified, signature });
        contents.set(name, bytes);
      }
    }
  };
  walk(resolve(directory));
  for (const target of requiredTargets) {
    const matches=artifacts.filter(a=>target==='nsis'?a.name.toLowerCase().endsWith('-setup.exe'):a.name.toLowerCase().endsWith('.msi'));
    if(matches.length!==1)throw new Error(`本版本 ${target} 安装器应恰有一个，实际 ${matches.length}`);
  }
  artifacts.sort((a, b) => a.name.localeCompare(b.name));
  const manifest = JSON.parse(readFileSync(resolve(options['--manifest']), 'utf8'));
  const notesName = String(manifest.version).replace(/[^0-9A-Za-z._-]/g, '_');
  const notesPath = fileURLToPath(new URL(`../docs/release-notes/${notesName}.md`, import.meta.url));
  const changes = existsSync(notesPath) ? readFileSync(notesPath, 'utf8').trim() : '';
  // 0.3.0 就缺这份文件：`latest.json` 的 notes 是空串，已装用户的更新弹窗里没有「本版变更」。不阻断，但必须看得见。
  if (!changes) log(`⚠ 没有 docs/release-notes/${notesName}.md：「本版变更」只能放提交记录链接，更新弹窗里这一版是空的（不阻断）`);
  const changesSection = changes
    ? `## 本版变更\n\n${changes}\n\n`
    : `## 本版变更\n\n详见提交记录：https://github.com/C-Thun/raybend/commits/v${manifest.version}\n\n`;
  // 更新弹窗里的说明取自同一份 RELEASE-NOTES.md 的「本版变更」段：写入方与上传方共用提取逻辑，才能逐字节对上。
  const hasUpdater = !!options['--base-url'];
  const releaseNotes = `# RayBend ${manifest.version}\n\nWindows x64 · ${manifest.channel}\n\n导入、浏览评级筛选、非破坏性编辑与多定稿、WebP/AVIF/JPG/PNG 导出、RGB16 TIFF 单向外部编辑交接。\n\n${allowUnsigned ? '此包未使用 Windows 发布者签名；Windows 可能提示未知发布者或阻止运行。' : '最终安装器已通过本机 Authenticode 验证。'} 不保证 SmartScreen 信誉，勿关闭系统保护作为通用安装步骤。\n\n${hasUpdater ? '本发布包含签名更新清单；应用仅在主动检查时联网。' : '本发布未提供签名更新清单；请通过发布页手动更新。'}\n\n${changesSection}## 校验与文档\n\n下载 SHA256SUMS 并核对安装器的 SHA-256。对应源码：https://github.com/C-Thun/raybend/tree/v${manifest.version}\n使用说明：https://github.com/C-Thun/raybend/blob/v${manifest.version}/docs/user-guide.md\n`;
  const metadata = releaseMetadata({ manifest, artifacts, baseUrl: options['--base-url'], withUpdater: hasUpdater, unsigned: allowUnsigned, notes: releaseNotesSummary(releaseNotes) });
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out); // 独占创建，外部并行创建时直接失败。
  const write = (name, data) => writeFileSync(join(out, name), data, { flag: 'wx' });
  for (const file of artifacts) {
    write(file.name, contents.get(file.name));
    if (file.signature !== undefined) write(`${file.name}.sig`, file.signature);
  }
  write('raybend-build.json', `${JSON.stringify(manifest, null, 2)}\n`);
  write('SHA256SUMS', metadata.checksums);
  write('release-index.json', `${JSON.stringify(metadata.index, null, 2)}\n`);
  if (metadata.update) write(manifest.channel === 'beta' ? 'beta.json' : 'latest.json', `${JSON.stringify(metadata.update, null, 2)}\n`);
  write('RELEASE-NOTES.md', releaseNotes);
  log(`已准备 ${artifacts.length} 个安装器、签名/哈希/清单与说明到 ${out}；未上传。运行 pnpm release:publish ${out} 只读核对并预览人工上传命令。`);
  return metadata;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { finalizeRelease(); } catch (error) { console.error(`✗ ${error.message}`); process.exitCode = 1; }
}
