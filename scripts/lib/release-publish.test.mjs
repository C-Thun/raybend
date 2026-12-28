import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { finalizeRelease } from '../finalize-release.mjs';
import { publishRelease, RELEASE_SOURCE_FILES } from './release-publish.mjs';
import { versionEdits, sha256 } from './release-files.mjs';

function fixture(licensePadding=0, { version = '1.2.3', channel = 'release' } = {}) {
  const tag = `v${version}`;
  const root = mkdtempSync(join(tmpdir(), 'raybend-publish-fixture-'));
  mkdirSync(join(root, 'public/legal'), { recursive: true });
  mkdirSync(join(root, 'bundle'));
  // 预演要查 crates.io 凭据（不查就等于没预演）；夹具自带一份假的。
  mkdirSync(join(root, 'home/.cargo'), { recursive: true });
  writeFileSync(join(root, 'home/.cargo/credentials.toml'), '[registry]\ntoken = "synthetic"\n');
  const members = [['crates/raybend','raybend'],['src-tauri','raybend-desktop'],['crates/raybend-crashpad','raybend-crashpad']];
  const original = {
    'package.json': '{"version":"1.2.2"}\n',
    'Cargo.toml': '[workspace]\nmembers = ["crates/raybend", "src-tauri", "crates/raybend-crashpad"]\n\n[workspace.package]\nversion = "1.2.2"\n',
    'Cargo.lock': members.map(([,name])=>`[[package]]\nname = "${name}"\nversion = "1.2.2"\n`).join('\n'),
  };
  for (const [dir, name] of members) {
    mkdirSync(join(root, dir), { recursive: true });
    original[`${dir}/Cargo.toml`] = `[package]\nname = "${name}"\nversion.workspace = true\n`;
  }
  for (const [path, text] of Object.entries(original)) { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); }
  for (const edit of versionEdits(root, version)) writeFileSync(edit.path, edit.after);
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'synthetic lock');
  writeFileSync(join(root, 'public/legal/third-party.json'), JSON.stringify({ fixturePadding: 'x'.repeat(licensePadding), locks: { cargo: sha256(readFileSync(join(root, 'Cargo.lock'))), pnpm: sha256(readFileSync(join(root, 'pnpm-lock.yaml'))) } }));
  const base = 'a'.repeat(40), releaseHead = 'b'.repeat(40);
  const manifest = { schema: 1, channel, version, builtAt: '2026-09-27T00:00:00Z', dirty: false, gitHash: base, sourceFiles: Object.fromEntries(RELEASE_SOURCE_FILES.map(p => [p, sha256(readFileSync(join(root, p)))])) };
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(root, `bundle/RayBend_${version}_x64-setup.exe`), 'synthetic bytes, not an installer');
  const out = join(root, 'out');
  finalizeRelease({ argv: [join(root, 'bundle'), '--manifest', join(root, 'manifest.json'), '--out', out, '--allow-unsigned'], log: () => {} });
  const state = { head: base, paths: [...RELEASE_SOURCE_FILES], staged: false, tag: null, tags: ['v1.2.2'], release: null, calls: [], crateCalls: [], partialOnce: false, siteFailed: false, previousSiteFailure:false, placeholderOnce:false, authFailed: false, indexText: '', crateChanges: undefined, createLag: 0, lag: 0, waits: 0 };
  const run = (cmd, args, options) => {
    state.calls.push([cmd, ...args]);
    if (cmd === 'git') {
      if (args[0] === 'rev-parse') {
        if (!args[1].includes('^')) return state.head;
        return args[1].startsWith('v') ? state.tag : base;
      }
      if (args[0] === 'symbolic-ref') return 'master';
      if (args[0] === 'remote') return 'git@github.com:C-Thun/raybend.git';
      if (args[0] === 'rev-list') return `${state.head} ${base}`;
      if (args[0] === 'show') {
        const [ref, path] = args[1].split(':');
        if(!ref && readFileSync(join(root,path)).length>(options.maxBuffer??1024*1024))throw new Error('synthetic exec maxBuffer exceeded');
        if (ref) return original[path];
        return options.encoding === null ? readFileSync(join(root, path)) : readFileSync(join(root, path), 'utf8');
      }
      if (args[0] === 'status') return state.paths.map(p => ` M ${p}\0`).join('');
      if (args[0] === 'diff') {
        if (args.includes('--cached')) return state.staged ? 'somebody-else.txt' : '';
        return state.crateChanges ?? 'crates/raybend/src/lib.rs';
      }
      if (args[0] === 'add') { assert.deepEqual(args.slice(2), RELEASE_SOURCE_FILES); return ''; }
      if (args[0] === 'commit') { state.head = releaseHead; state.paths = []; return ''; }
      // 上一版（v1.2.2）的 tag 在发版前就存在；预演要靠它判断「核心库自上次发布以来有没有改动」。
      if (args[0] === 'tag') { if (args[1] === '--list') return state.tags.includes(args[2]) ? args[2] : ''; state.tags.push(args[2]); state.tag = state.head; return ''; }
      if (args[0] === 'push') { assert.deepEqual(args, ['push', '--atomic', 'origin', 'HEAD:refs/heads/master', `refs/tags/${tag}:refs/tags/${tag}`]); return ''; }
    }
    if (cmd === 'gh') {
      if (args[0] === 'auth') { if(state.authFailed)throw new Error('auth failed'); return ''; }
      if (args[0] === 'workflow' && args[1] === 'list') return JSON.stringify([{ path: '.github/workflows/website.yml', state: 'active' }]);
      if (args[0] === 'api') {
        const path = String(args[1]);
        if (path.includes('/releases/assets/')) return ''; // 夹具的资产都带 digest，不会走到这里
        // 草稿刚创建时列表端点有秒级索引延迟：createLag 模拟「前 N 次读空」。
        if (path.startsWith('repos/C-Thun/raybend/releases')) { if (state.lag > 0) { state.lag--; return '[]'; } return JSON.stringify(state.release ? [state.release] : []); }
        const e = new Error('not found'); e.stderr = 'HTTP 404'; throw e;
      }
      if (args[0] === 'release' && args[1] === 'create') { state.lag = state.createLag; state.release = { tag_name: tag, prerelease: channel === 'beta', draft: true, assets: [], published_at: '2026-09-27T00:00:00Z' }; return ''; }
      if (args[0] === 'release' && args[1] === 'upload') {
        for (const path of args.slice(3, args.indexOf('--repo'))) {
          const bytes = readFileSync(path);
          assert.ok(!state.release.assets.some(a => a.name === relative(out, path)));
          if(state.placeholderOnce){state.placeholderOnce=false;state.release.assets.push({name:relative(out,path),size:0,state:'starter'});throw new Error('synthetic incomplete upload');}
          state.release.assets.push({ name: relative(out, path), size: bytes.length, digest: `sha256:${sha256(bytes)}` });
          if (state.partialOnce) { state.partialOnce = false; throw new Error('synthetic network interrupted'); }
        }
        return '';
      }
      if (args[0] === 'release' && args[1] === 'delete-asset') {assert.equal(state.release.draft,true);assert.equal(state.release.assets.find(a=>a.name===args[3]).state,'starter');state.release.assets=state.release.assets.filter(a=>a.name!==args[3]);return '';}
      if (args[0] === 'release' && args[1] === 'edit') { state.release.draft = false; return ''; }
      if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([{ databaseId: 42, headSha: state.head, createdAt: '2026-09-27T00:00:01Z',status:state.previousSiteFailure?'completed':'queued',conclusion:state.previousSiteFailure?'failure':null }]);
      if (args[0] === 'run' && args[1] === 'rerun') {state.previousSiteFailure=false;return '';}
      if (args[0] === 'run' && args[1] === 'watch') { if (state.siteFailed) {state.previousSiteFailure=true;throw new Error('Pages failed');} return ''; }
    }
    throw new Error(`unexpected synthetic command: ${cmd} ${args}`);
  };
  const crates = ({ version: published }) => { state.crateCalls.push(published); state.calls.push(['crates', 'publish', published]); return { action: 'published', checksum: 'c'.repeat(64), verified: true }; };
  const readIndexText = () => state.indexText;
  return { root, out, state, run, crates, call: (execute, extra = {}) => publishRelease({ root, directory: out, execute, run, log: () => {}, wait: () => { state.waits++; }, crates, readIndexText, env: {}, home: join(root, 'home'), ...extra }), dispose: () => rmSync(root, { recursive: true, force: true }) };
}
test('默认只读；显式执行顺序为精确提交/tag/原子推送/草稿完整上传/公开/等待官网', () => {
  const f = fixture();
  try {
    f.call(false);
    assert.ok(!f.state.calls.some(c => ['add', 'commit', 'tag', 'push'].includes(c[1]) || (c[0] === 'gh' && ['create', 'upload', 'edit', 'delete-asset'].includes(c[2])) || c[0] === 'crates'), '只读预演不得有任何外发动作');
    f.state.calls = [];
    f.call(true);
    assert.ok(!f.state.calls.some(c => c[0] === 'gh' && c[1] === 'api' && String(c[2]).includes('/releases/tags/')), 'draft 读取不得再用 tags 端点（对 draft 固定 404）');
    assert.equal(f.state.release.draft, false);
    assert.equal(f.state.release.assets.length, 4);
    assert.ok(f.state.calls.findIndex(c => c[1] === 'push') < f.state.calls.findIndex(c => c[2] === 'create'));
    assert.ok(f.state.calls.findIndex(c => c[2] === 'upload') < f.state.calls.findIndex(c => c[2] === 'edit'));
    assert.equal(f.state.calls.at(-1)[2], 'watch');
    f.state.calls = [];
    f.call(true);
    assert.ok(!f.state.calls.some(c => c[1] === 'commit' || c[2] === 'upload' || c[2] === 'edit'));
  } finally { f.dispose(); }
});
test('并行代码/暂存/来源变更与未登录均不产生发布副作用', () => {
  for (const mutation of [f => f.state.paths.push('src/parallel.ts'), f => { f.state.staged = true; }, f => writeFileSync(join(f.root, 'package.json'), '{"version":"2.0.0"}'), f => { f.state.authFailed = true; }]) {
    const f = fixture();
    try {
      mutation(f);
      assert.throws(() => f.call(true));
      assert.ok(!f.state.calls.some(c => ['add', 'commit', 'tag', 'push'].includes(c[1]) || c[2] === 'create'));
    } finally { f.dispose(); }
  }
});
test('草稿创建后的列表索引延迟不中断发布；一直读不到才报错要重跑（回退 2026-10-31 v0.1.4 事故）', () => {
  for (const lag of [1, 3, 9]) {
    const f = fixture();
    try {
      f.state.createLag = lag;
      f.call(true);
      assert.equal(f.state.release.draft, false, `延迟 ${lag} 次后必须照常发布`);
      assert.equal(f.state.release.assets.length, 4);
      assert.ok(f.state.waits >= lag, '必须轮询等待而不是一次读定生死');
      f.state.waits = 0;
      f.call(true);
      assert.equal(f.state.waits, 0, '草稿已可见时不得空等');
    } finally { f.dispose(); }
  }
  const f = fixture();
  try {
    f.state.createLag = 10;
    assert.throws(() => f.call(true), /创建后未找到 Release.*重跑同一指令/);
    assert.equal(f.state.release.draft, true, '读不到时不得假装成功');
    assert.equal(f.state.calls.filter(c => c[1] === 'release' && c[2] === 'create').length, 1, '不得重复创建草稿');
  } finally { f.dispose(); }
});

test('部分上传失败留草稿；同一指令只补缺失文件，不覆盖资产', () => {
  const f = fixture();
  try {
    f.state.partialOnce = true;
    assert.throws(() => f.call(true), /interrupted/);
    assert.equal(f.state.release.draft, true);
    assert.equal(f.state.release.assets.length, 1);
    f.call(true);
    assert.equal(f.state.release.draft, false);
    assert.equal(f.state.release.assets.length, 4);
    assert.equal(f.state.calls.filter(c => c[1] === 'commit').length, 1);
    assert.ok(!f.state.calls.some(c => c.includes('--clobber') || c.includes('--force')));
  } finally { f.dispose(); }
});
test('网站失败如实报错，重试不重传；已有远程文件冲突不覆盖', () => {
  const f = fixture();
  try {
    f.state.siteFailed = true;
    assert.throws(() => f.call(true), /Pages failed/);
    assert.equal(f.state.release.draft, false);
    f.state.siteFailed = false;
    f.call(true);
    assert.equal(f.state.calls.filter(c=>c[1]==='run'&&c[2]==='rerun').length,1);
    f.state.release.assets[0].digest = `sha256:${'0'.repeat(64)}`;
    assert.throws(() => f.call(true), /远程资产/);
    assert.equal(f.state.calls.filter(c => c[2] === 'upload').length, 1);
  } finally { f.dispose(); }
});

test('草稿中断上传的 starter 零字节占位可移除重传，已完成资产不删除',()=>{
 const f=fixture();try{
 f.state.placeholderOnce=true;
 assert.throws(()=>f.call(true),/incomplete upload/);
 assert.equal(f.state.release.assets[0].state,'starter');
 f.call(true);
 assert.equal(f.state.release.draft,false);
 assert.equal(f.state.release.assets.length,4);
 assert.equal(f.state.calls.filter(c=>c[2]==='delete-asset').length,1);
 }finally{f.dispose();}
});

test('核心库自上次发布以来没改动：跳过 crates.io，等有改动的版本再发', () => {
  const f = fixture();
  try {
    f.state.indexText = `${JSON.stringify({ name: 'raybend', vers: '1.2.2', cksum: 'd'.repeat(64), deps: [], yanked: false })}\n`;
    f.state.crateChanges = '';
    f.call(true);
    assert.deepEqual(f.state.crateCalls, [], '无改动不得发布核心库');
    assert.ok(f.state.calls.some(c => c[0] === 'git' && c[1] === 'tag' && c[2] === '--list' && c[3] === 'v1.2.2'), '按上次发布版本查 tag');
    assert.ok(f.state.calls.some(c => c[0] === 'git' && c[1] === 'diff' && c[2] === '--name-only' && String(c[3]).startsWith('v1.2.2..')), '比对 crates/raybend');
    assert.equal(f.state.release.draft, false, 'Release 照常公开');
  } finally { f.dispose(); }
});

test('crates.io 同步：正式版默认发一次，位置在 Release 公开之后、官网等待之前', () => {
  const f = fixture();
  try {
    f.call(false);
    assert.deepEqual(f.state.crateCalls, [], '预览不得触发 crates.io');
    f.call(true);
    assert.deepEqual(f.state.crateCalls, ['1.2.3']);
    const order = f.state.calls.map(call => call.join(' '));
    const crateAt = order.findIndex(line => line.startsWith('crates publish'));
    assert.ok(crateAt > order.findIndex(line => line.startsWith('gh release edit')), 'crate 必须在 Release 公开之后');
    assert.ok(crateAt < order.findIndex(line => line.startsWith('gh run watch')), 'crate 在官网等待之前');
    f.call(true, { noCrates: true });
    assert.deepEqual(f.state.crateCalls, ['1.2.3'], '--no-crates 不应重发');
  } finally { f.dispose(); }
});

test('crates.io 同步：预发布版（beta）不发，Release 照常公开', () => {
  const f = fixture(0, { version: '1.2.3-beta.1', channel: 'beta' });
  try {
    f.call(true);
    assert.deepEqual(f.state.crateCalls, [], 'beta 不得同步核心库');
    assert.equal(f.state.release.draft, false);
    assert.equal(f.state.release.tag_name, 'v1.2.3-beta.1');
  } finally { f.dispose(); }
});

test('真实清单量级超过 exec 默认 1MiB 时仍能核对并发布，不截断许可',()=>{
 const f=fixture(1_100_000);try{f.call(true);assert.equal(f.state.release.draft,false);}finally{f.dispose();}
});

test('预演阶段零外发：阻断项失败时没有提交/推送/上传/公开/发 crate，报告记下失败的那一道', () => {
  const f = fixture();
  try {
    f.state.authFailed = true;
    let failure;
    try { f.call(true); } catch (error) { failure = error; }
    assert.match(failure?.message ?? '', /gh/);
    assert.equal(failure?.rehearsalFailed, true, '预演失败要带给 CLI 的标记，不能冒充「已经发了一半」');
    assert.ok(!f.state.calls.some(c => ['add', 'commit', 'tag', 'push'].includes(c[1]) || (c[0] === 'gh' && ['create', 'upload', 'edit', 'delete-asset'].includes(c[2])) || c[0] === 'crates'));
    const report = JSON.parse(readFileSync(join(f.root, '.release/gates/v1.2.3.json'), 'utf8'));
    assert.equal(report.mode, 'execute');
    assert.ok(report.checks.some(check => check.name === 'gh-auth' && check.status === 'fail'), '报告要写明卡在哪一道');
  } finally { f.dispose(); }
});

test('预演报告落盘，并区分发版时预演（execute）与普通只读预演（preview）', () => {
  const f = fixture();
  try {
    f.call(false);
    const preview = JSON.parse(readFileSync(join(f.root, '.release/gates/v1.2.3.json'), 'utf8'));
    assert.equal(preview.mode, 'preview');
    assert.equal(preview.skipped, null);
    assert.ok(preview.checks.every(check => ['pass', 'informational'].includes(check.status)), '只读预演不该有失败项');
    f.call(true);
    const execute = JSON.parse(readFileSync(join(f.root, '.release/gates/v1.2.3.json'), 'utf8'));
    assert.equal(execute.mode, 'execute');
  } finally { f.dispose(); }
});

test('逃生开关：跳过预演必须写理由；跳过时本地不变量照常核对，且不自动发 crate', () => {
  const f = fixture();
  try {
    assert.throws(() => f.call(true, { skipRehearsal: '' }), /必须写理由/);
    f.call(true, { skipRehearsal: '演练：网络不可用' });
    const report = JSON.parse(readFileSync(join(f.root, '.release/gates/v1.2.3.json'), 'utf8'));
    assert.equal(report.skipped.reason, '演练：网络不可用');
    assert.deepEqual(f.state.crateCalls, [], '跳过预演时不得自动发 crate');
    assert.equal(f.state.release.draft, false, 'Release 照常公开');
  } finally { f.dispose(); }
});
