import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runRelease as runReleaseRaw } from '../release.mjs';
// Windows 侧 cargo-tauri 必须与前端 CLI 版本一致（release.mjs 的硬闸）：
// 这里读真实版本而不是写死，否则升级 @tauri-apps/cli 后所有 mock 都会假失败（2026-11-10 踩过）。
const CLI_VERSION = JSON.parse(readFileSync(new URL('../../node_modules/@tauri-apps/cli/package.json', import.meta.url), 'utf8')).version;
const TAURI_CLI = `tauri-cli ${CLI_VERSION}`;
// 测试必须 hermetic：默认不吃开发机环境（签名私钥、dav1d 路径等）。
// 前门同理默认注入一个「已通过」的桩 —— 真跑 clippy / cargo test 的用例各自显式覆盖。
const runRelease = options => runReleaseRaw({ env: {}, gate: () => ({ status: 'passed', reason: null, gates: [] }), ...options });
function fixture(){
 const base=mkdtempSync(join(tmpdir(),'raybend-release-'));
 const root=join(base,'repo'),mirror=join(base,'mirror'),target=join(base,'target');mkdirSync(root);
 mkdirSync(join(root,'src/api'),{recursive:true});writeFileSync(join(root,'src/api/dto-contract.json'),'{}');
 for(const name of ['rust-toolchain.toml','LICENSE','THIRD-PARTY-NOTICES.md'])writeFileSync(join(root,name),'fixture');
 mkdirSync(join(root,'public/legal'),{recursive:true});writeFileSync(join(root,'public/legal/third-party.json'),'{}');
 mkdirSync(join(root,'src-tauri'));mkdirSync(join(root,'crates/raybend/src/raw'),{recursive:true});mkdirSync(join(root,'crates/raybend-crashpad/src'),{recursive:true});
 const members=[['crates/raybend','raybend'],['src-tauri','raybend-desktop'],['crates/raybend-crashpad','raybend-crashpad']];
 for(const [dir,name] of members)writeFileSync(join(root,dir,'Cargo.toml'),`[package]\nname = "${name}"\nversion.workspace = true\n`);
 writeFileSync(join(root,'package.json'),JSON.stringify({version:'0.1.0',packageManager:'pnpm@12.3.4'}));
 writeFileSync(join(root,'Cargo.toml'),'[workspace]\nmembers = ["src-tauri", "crates/raybend", "crates/raybend-crashpad"]\n\n[workspace.package]\nversion = "0.1.0"\n');
 writeFileSync(join(root,'Cargo.lock'),members.map(([,name])=>`[[package]]\nname = "${name}"\nversion = "0.1.0"\n`).join('\n'));
 writeFileSync(join(root,'src-tauri/tauri.conf.json'),JSON.stringify({version:'../package.json'}));
 writeFileSync(join(root,'crates/raybend/src/raw/worker.rs'),'pub const PROTOCOL_TAG: &str = "fixture-v1";');
 const paths={hostBase:base,hostDrive:base,hostSource:mirror,hostTarget:target,windowsBase:'D:\\构建 目录',windowsSource:'D:\\构建 目录\\source',windowsTarget:'D:\\构建 目录\\target'};
 return {root,mirror,target,paths,dispose:()=>rmSync(base,{recursive:true,force:true})};
}
test('dry-run 完全不写入和构建；失败恢复三处版本且不覆盖其他字段',()=>{
 const f=fixture();try{
 const before=['package.json','Cargo.toml','Cargo.lock'].map(p=>readFileSync(join(f.root,p),'utf8'));
 const run=(cmd,args)=>{if(cmd==='git')return args[0]==='status'?'':'0123456789ab';throw new Error('build failed');};
 runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['minor','--dry-run'],run,log:()=>{}});
 for(const targets of [['--win-msi'],['--win-nsis'],['--win-msi','--win-nsis']]) {
  const plan=runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['patch',...targets,'--unsigned','--dry-run'],run,log:()=>{}});
  assert.equal(plan.windowsTargets.length,targets.length);
 }
 assert.equal(existsSync(f.mirror),false);
 assert.throws(()=>runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['minor'],run,log:()=>{}}),/已恢复/);
 ['package.json','Cargo.toml','Cargo.lock'].forEach((p,i)=>{assert.equal(readFileSync(join(f.root,p),'utf8'),before[i]);});
 }finally{f.dispose();}
});
test('自测产物独立、manifest 校验字节和协议；不改版本',()=>{
 const f=fixture();try{
 mkdirSync(join(f.root,'dist'));writeFileSync(join(f.root,'dist/index.html'),'existing production');
 const run=(cmd,args,opts)=>{if(cmd==='git')return args[0]==='status'?'M dirty':'abcdef012345';assert.equal(cmd,'pnpm');if(args[0]==='licenses:generate')return;assert.deepEqual(args,['build','--outDir','dist/test-build']);assert.equal(opts.env.RAYBEND_CHANNEL,'test');assert.equal(opts.env.RAYBEND_PHOTO_AI,'0');mkdirSync(join(f.root,'dist/test-build'));writeFileSync(join(f.root,'dist/test-build/index.html'),'test');};
 runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['test'],run,log:()=>{}});
 assert.equal(readFileSync(join(f.root,'dist/index.html'),'utf8'),'existing production');
 const manifest=JSON.parse(readFileSync(join(f.root,'dist/test-build/raybend-build.json'),'utf8'));
 assert.equal(manifest.workerProtocol,'fixture-v1');assert.equal(manifest.dirty,true);assert.equal(manifest.files[0].bytes,4);assert.match(manifest.files[0].sha256,/^[a-f0-9]{64}$/);assert.equal(existsSync(join(f.root,'.release')),false);
 assert.equal(JSON.parse(readFileSync(join(f.root,'package.json'),'utf8')).version,'0.1.0');
 }finally{f.dispose();}
});

for(const targets of [['msi'],['nsis'],['nsis','msi']])test(`Windows ${targets.join('/')} 构建一次、镜像和自动收口；自测输出独立`,()=>{
 const f=fixture();try{
 let finalized;
 const calls=[];
 mkdirSync(join(f.target,'release/bundle'),{recursive:true});writeFileSync(join(f.target,'release/bundle/old.msi'),'old');
 const run=(cmd,args,opts)=>{
  calls.push([cmd,...args]);
  if(cmd==='git')return args[0]==='status'?'':'abcdef012345';
  if(cmd==='wslpath')throw new Error('unexpected wslpath');
  if(cmd==='cmd.exe'){
   if(args.at(-1).endsWith('.cmd')){
    assert.equal(opts.cwd,f.mirror);
    assert.equal(existsSync(join(f.target,'release/bundle/old.msi')),false);
    assert.equal(existsSync(`${f.mirror}.lock`),true);
    assert.equal(readFileSync(join(f.mirror,'src/api/dto-contract.json'),'utf8'),'{}');
    assert.equal(readFileSync(join(f.mirror,'dist/index.html'),'utf8'),'synthetic');
    const config=JSON.parse(readFileSync(join(f.mirror,'.release/tauri.release.json'),'utf8'));
    assert.deepEqual(config.bundle.targets,targets);assert.equal(config.build.frontendDist,'../dist');
    assert.equal(config.build.beforeBuildCommand,null);
    assert.match(opts.env.WSLENV,/CARGO_TARGET_DIR/);assert.equal(opts.env.RAYBEND_CHANNEL,'test');assert.equal(opts.env.RAYBEND_PHOTO_AI,'0');
   }
   return TAURI_CLI;
  }
  assert.equal(cmd,'pnpm');
  if(args[0]==='licenses:generate'||args[0]==='check:win'||args[0]==='ai:prepare')return;
  assert.deepEqual(args,['build','--outDir','dist/test-build']);
  mkdirSync(join(f.root,'dist/test-build'),{recursive:true});writeFileSync(join(f.root,'dist/test-build/index.html'),'synthetic');
 };
 runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['test',...targets.map(t=>`--win-${t}`),'--unsigned'],run,log:()=>{},finalize:opts=>{finalized=opts;}});
 assert.equal(calls.filter(c=>c[0]==='pnpm'&&c[1]==='build').length,1);
 assert.equal(calls.filter(c=>c[0]==='pnpm'&&c[1]==='ai:prepare').length,0);
 assert.deepEqual(JSON.parse(readFileSync(join(f.target,'release/raybend-ai-build.json'),'utf8')).ai,{enabled:false,reason:'source-missing'});
 assert.deepEqual(finalized.requiredTargets,targets);
 assert.equal(finalized.argv[0],join(f.target,'release/bundle'));
 assert.equal(existsSync(`${f.mirror}.lock`),false);
 assert.equal(finalized.selectVersion,'0.1.0');
 assert.ok(finalized.argv.includes('--allow-unsigned'));
 const manifest=JSON.parse(readFileSync(join(f.root,'dist/test-build/raybend-build.json'),'utf8'));
 assert.equal(Object.keys(manifest.sourceFiles).length,4);
 assert.match(manifest.sourceFiles['Cargo.lock'],/^[a-f0-9]{64}$/);
 }finally{f.dispose();}
});

test('缺 Windows CLI 在任何版本写入/前端构建前报告，不污染已有工作树',()=>{
 const f=fixture();try{
 const before=readFileSync(join(f.root,'package.json'),'utf8');
 const run=(cmd,args)=>{if(cmd==='git')return args[0]==='status'?'':'abcdef012345';if(cmd==='cmd.exe')throw new Error('missing CLI');throw new Error('unexpected build');};
 assert.throws(()=>runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['patch','--win-msi','--unsigned'],run,log:()=>{}}),/cargo install tauri-cli/);
 assert.equal(readFileSync(join(f.root,'package.json'),'utf8'),before);
 }finally{f.dispose();}
});

test('Windows 构建/核查/收口失败时恢复版本并释放锁，不能收口失败产物',()=>{
 for(const failure of ['bundle','check','finalize']) {
  const f=fixture();try {
   const before=['package.json','Cargo.toml','Cargo.lock'].map(p=>readFileSync(join(f.root,p),'utf8'));
   let finalized=false;
   const run=(cmd,args)=>{
    if(cmd==='git')return args[0]==='status'?'':'abcdef012345';
    if(cmd==='wslpath')throw new Error('unexpected wslpath');
    if(cmd==='cmd.exe'){
     if(args.at(-1).endsWith('.cmd')&&failure==='bundle')throw new Error('bundle failed');
     return TAURI_CLI;
    }
    if(args[0]==='build'){mkdirSync(join(f.root,'dist'));writeFileSync(join(f.root,'dist/index.html'),'new');}
    if(args[0]==='check:win'&&failure==='check')throw new Error('check failed');
   };
   assert.throws(()=>runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['patch','--win-msi','--unsigned'],run,log:()=>{},finalize:()=>{finalized=true;throw new Error('finalize failed');}}),/已恢复/);
   assert.equal(finalized,failure==='finalize');
   before.forEach((value,i)=>{assert.equal(readFileSync(join(f.root,['package.json','Cargo.toml','Cargo.lock'][i]),'utf8'),value);});
   assert.equal(existsSync(`${f.mirror}.lock`),false);
  }finally{f.dispose();}
 }
});

test('Windows 锁竞争和已有输出在升版、前端构建前停止',()=>{
 const f=fixture();try{
  const original=readFileSync(join(f.root,'package.json'),'utf8');
  const run=(cmd,args)=>{
   if(cmd==='git')return args[0]==='status'?'':'abcdef012345';
   if(cmd==='cmd.exe')return TAURI_CLI;
   if(cmd==='wslpath')throw new Error('unexpected wslpath');
   throw new Error('should not build');
  };
  writeFileSync(`${f.mirror}.lock`,'other task');
  assert.throws(()=>runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['patch','--win-msi','--unsigned'],run,log:()=>{}}),/锁已存在/);
  assert.equal(readFileSync(`${f.mirror}.lock`,'utf8'),'other task');
  rmSync(`${f.mirror}.lock`);
  mkdirSync(join(f.root,'release-out/v0.1.1'),{recursive:true});
  assert.throws(()=>runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['patch','--win-msi','--unsigned'],run,log:()=>{}}),/release-out 已存在/);
  assert.equal(readFileSync(join(f.root,'package.json'),'utf8'),original);
 }finally{f.dispose();}
});

test('自定义构建目录优先级和 Windows 子进程的私钥/dav1d/target 路径统一转换',()=>{
 const f=fixture();try{
  const key=join(f.root,'key.txt');writeFileSync(key,'synthetic private key file');
  let discovered,delivered;
  const run=(cmd,args,opts)=>{
   if(cmd==='git')return args[0]==='status'?'':'abcdef012345';
   if(cmd==='wslpath'){
    if(args[0]==='-u'){assert.equal(args[1],'E:\\key.txt');return key;}
    if(args[1]===key)return 'E:\\key.txt';
    assert.equal(args[1],'/custom-mount/f/deps/dav1d');return 'F:\\deps\\dav1d';
   }
   if(cmd==='cmd.exe'){
    if(args.at(-1).endsWith('.cmd'))delivered=opts.env;
    return TAURI_CLI;
   }
   if(args[0]==='build'){mkdirSync(join(f.root,'dist/test-build'),{recursive:true});writeFileSync(join(f.root,'dist/test-build/index.html'),'frontend');}
  };
  const env={RAYBEND_WIN_BUILD_DIR:'E:\\env-build',RAYBEND_DAV1D_WIN_DIR:'/custom-mount/f/deps/dav1d',TAURI_SIGNING_PRIVATE_KEY:'E:\\key.txt',RAYBEND_UPDATER_PUBLIC_KEY:'synthetic public key',WSLENV:'CARGO_TARGET_DIR/p:TAURI_SIGNING_PRIVATE_KEY/p'};
  const discover=options=>{discovered=options.directory;return f.paths;};
  runRelease({root:f.root,checkAssets:()=>{},argv:['test','--win-msi','--unsigned','--with-updater','--win-dir','/custom-mount/d/build'],env,discover,run,log:()=>{},finalize:()=>{}});
  assert.equal(discovered,'/custom-mount/d/build');
  assert.equal(delivered.TAURI_SIGNING_PRIVATE_KEY,'E:\\key.txt');
  assert.equal(delivered.SYSTEM_DEPS_DAV1D_INCLUDE,'F:\\deps\\dav1d\\include');
  assert.equal(delivered.CARGO_TARGET_DIR,f.paths.windowsTarget);
  assert.ok(!delivered.WSLENV.includes('/p'));
  runRelease({root:f.root,checkAssets:()=>{},argv:['test','--win-msi','--unsigned','--dry-run'],env,discover,run,log:()=>{}});
  assert.equal(discovered,'E:\\env-build');
 }finally{f.dispose();}
});

test('required AI failure precedes version edits and frontend, releases locks; dry-run never materializes',()=>{
 const f=fixture();try{
  const original=readFileSync(join(f.root,'package.json'),'utf8'),seen=[];
  const run=(cmd,args)=>{if(cmd==='git')return args[0]==='status'?'':'abcdef012345';if(cmd==='cmd.exe')return TAURI_CLI;throw new Error('must not build');};
  const aiResolver=opts=>{seen.push(opts);if(opts.mode==='required')throw new Error('AI missing');return {enabled:false,features:['custom-protocol'],resources:{}};};
  assert.throws(()=>runRelease({root:f.root,discover:()=>f.paths,argv:['patch','--win-msi','--unsigned','--ai=required'],run,log:()=>{},aiResolver}),/AI missing/);
  assert.equal(readFileSync(join(f.root,'package.json'),'utf8'),original);assert.equal(existsSync(`${f.mirror}.lock`),false);
  runRelease({root:f.root,discover:()=>f.paths,argv:['patch','--win-msi','--unsigned','--ai=auto','--dry-run'],run,log:()=>{},aiResolver});assert.equal(seen.at(-1).materialize,false);assert.equal(existsSync(f.mirror),false);
 }finally{f.dispose();}
});

test('一键发版：--publish 在收口后执行发布；构建失败时不发布',()=>{
 const f=fixture();try{
  const published=[];let finalized=false,failBundle=false;
  const run=(cmd,args)=>{
   if(cmd==='git')return args[0]==='status'?'':'abcdef012345';
   if(cmd==='wslpath')throw new Error('unexpected wslpath');
   if(cmd==='cmd.exe'){if(args.at(-1).endsWith('.cmd')){if(failBundle)throw new Error('bundle failed');return '';}return TAURI_CLI;}
   assert.equal(cmd,'pnpm');if(args[0]==='licenses:generate'||args[0]==='check:win')return;
   assert.equal(args[0],'build');mkdirSync(join(f.root,'dist'),{recursive:true});writeFileSync(join(f.root,'dist/index.html'),'synthetic');
  };
  runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['patch','--win-msi','--unsigned','--publish'],run,log:()=>{},finalize:()=>{finalized=true;},publish:opts=>published.push(opts)});
  assert.equal(finalized,true);
  assert.equal(published.length,1);
  assert.equal(published[0].execute,true);
  assert.equal(published[0].noCrates,false);
  assert.equal(published[0].run,run,'发布步骤复用同一个子进程注入');
  assert.equal(published[0].directory,join(f.root,'release-out/v0.1.1'));
  published.length=0;failBundle=true;
  assert.throws(()=>runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['minor','--win-msi','--unsigned','--publish','--no-crates'],run,log:()=>{},finalize:()=>{throw new Error('unreachable');},publish:opts=>published.push(opts)}),/已恢复/);
  assert.equal(published.length,0,'构建失败时不能发布');
 }finally{f.dispose();}
});

test('发布步骤失败不回滚版本写入（工作树留在发布提交上）；报错指向重跑 release:publish',()=>{
 const f=fixture();try{
  const run=(cmd,args)=>{
   if(cmd==='git')return args[0]==='status'?'':'abcdef012345';
   if(cmd==='wslpath')throw new Error('unexpected wslpath');
   if(cmd==='cmd.exe')return args.at(-1).endsWith('.cmd')?'':TAURI_CLI;
   assert.equal(cmd,'pnpm');if(args[0]==='licenses:generate'||args[0]==='check:win')return;
   assert.equal(args[0],'build');mkdirSync(join(f.root,'dist'),{recursive:true});writeFileSync(join(f.root,'dist/index.html'),'synthetic');
  };
  let error;
  try {
   runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['patch','--win-msi','--unsigned','--publish'],run,log:()=>{},finalize:()=>{},publish:()=>{throw new Error('创建后未找到 Release');}});
  } catch(caught){error=caught;}
  assert.match(error.message,/发布未完成/,'发布失败不得冒充构建失败');
  assert.doesNotMatch(error.message,/已恢复本次版本写入/);
  assert.match(error.message,/release-out\/v0\.1\.1/);
  assert.match(error.message,/release:publish .*--execute/,'必须直接给出可重跑的发布指令');
  assert.equal(JSON.parse(readFileSync(join(f.root,'package.json'),'utf8')).version,'0.1.1','发布已推送后仍把版本改回去会让工作树落后 HEAD');
  assert.match(readFileSync(join(f.root,'Cargo.toml'),'utf8'),/version = "0\.1\.1"/);
  assert.match(readFileSync(join(f.root,'Cargo.lock'),'utf8'),/version = "0\.1\.1"/);
  assert.equal(existsSync(`${f.mirror}.lock`),false,'锁必须释放');
 }finally{f.dispose();}
});

test('正式版配了更新公钥却没有 --with-updater 时构建前就拦住；--no-updater 显式放行',()=>{
 const f=fixture();try{
  writeFileSync(join(f.root,'release.config.json'),JSON.stringify({schema:1,updaterPublicKey:'synthetic-public-key'}));
  const before=['package.json','Cargo.toml','Cargo.lock'].map(p=>readFileSync(join(f.root,p),'utf8'));
  const run=(cmd,args)=>{if(cmd==='git')return args[0]==='status'?'':'abcdef012345';throw new Error('不应走到构建');};
  assert.throws(()=>runRelease({root:f.root,discover:()=>f.paths,argv:['patch','--win-msi','--unsigned'],run,log:()=>{}}),/latest\.json 会 404/,'2026-10-31 v0.1.4 就是这么断链的');
  before.forEach((value,i)=>{assert.equal(readFileSync(join(f.root,['package.json','Cargo.toml','Cargo.lock'][i]),'utf8'),value);},'拦截发生在升版之前');
  const run2=(cmd,args)=>{if(cmd==='git')return args[0]==='status'?'':'abcdef012345';throw new Error('reached build');};
  const error=(()=>{try{runRelease({root:f.root,discover:()=>f.paths,argv:['patch','--win-msi','--unsigned','--no-updater'],run:run2,log:()=>{}});return null;}catch(caught){return caught;}})();
  assert.ok(error,'必须真的往下走（在构建处失败）');
  assert.doesNotMatch(error.message,/latest\.json 会 404/,'--no-updater 是显式放行');
  const plan=runRelease({root:f.root,discover:()=>f.paths,argv:['patch','--win-msi','--unsigned','--dry-run'],run,log:()=>{},aiResolver:()=>({enabled:false,features:[],resources:{}})});
  assert.equal(plan.windowsTargets.length,1,'dry-run 只警告不阻断');
 }finally{f.dispose();}
});

test('unsigned 且无 --with-updater 时忽略环境里的更新私钥（不调 wslpath）',()=>{
 const f=fixture();try{
  let sawWslpath=false;
  const run=(cmd,args)=>{
   if(cmd==='git')return args[0]==='status'?'':'abcdef012345';
   if(cmd==='wslpath'){sawWslpath=true;throw new Error('unexpected wslpath');}
   if(cmd==='cmd.exe')return TAURI_CLI;
   if(cmd==='pnpm'){
    if(args[0]==='licenses:generate'||args[0]==='ai:prepare'||args[0]==='check:win')return;
    if(args[0]==='build'){mkdirSync(join(f.root,'dist/test-build'),{recursive:true});writeFileSync(join(f.root,'dist/test-build/index.html'),'synthetic');}
   }
  };
  runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['test','--win-msi','--unsigned'],env:{TAURI_SIGNING_PRIVATE_KEY:'/stale/updater.key'},run,log:()=>{},finalize:()=>{}});
  assert.equal(sawWslpath,false,'unsigned 构建不该为更新私钥做路径转换');
 }finally{f.dispose();}
});

test('前门失败即停：版本文件、dist、锁、镜像一样都没动过（零副作用）',()=>{
 const f=fixture();try{
  const before=['package.json','Cargo.toml','Cargo.lock'].map(p=>readFileSync(join(f.root,p),'utf8'));
  const calls=[];
  const run=(cmd,args)=>{
   calls.push([cmd,...args]);
   if(cmd==='git')return args[0]==='status'?'':'abcdef012345';
   if(cmd==='cmd.exe')return TAURI_CLI;
   throw new Error('前门之后不该再有任何命令');
  };
  assert.throws(()=>runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['minor','--win-msi','--unsigned'],run,log:()=>{},gate:()=>{throw new Error('前门第 3 道失败');}}),/前门第 3 道失败/);
  ['package.json','Cargo.toml','Cargo.lock'].forEach((p,i)=>{assert.equal(readFileSync(join(f.root,p),'utf8'),before[i]);});
  assert.equal(existsSync(join(f.root,'dist')),false,'前门失败时不该有前端产物');
  assert.equal(existsSync(join(f.root,'.release')),false,'前门失败时不该留下锁目录');
  assert.equal(existsSync(f.mirror),false,'前门失败时不该同步镜像');
  assert.equal(calls.some(([cmd])=>cmd==='pnpm'||cmd==='node'),false,'前门失败后不该启动构建或收尾');
 }finally{f.dispose();}
});

test('前门结果写进构建清单：通过记 passed，逃生开关把理由与被跳过的门一起记下',()=>{
 const f=fixture();try{
  const run=(cmd,args)=>{
   if(cmd==='git')return args[0]==='status'?'M dirty':'abcdef012345';
   if(cmd==='node')return '';
   assert.equal(cmd,'pnpm');
   if(args[0]==='licenses:generate')return;
   assert.deepEqual(args,['build','--outDir','dist/test-build']);
   mkdirSync(join(f.root,'dist/test-build'),{recursive:true});writeFileSync(join(f.root,'dist/test-build/index.html'),'test');
  };
  const seen=[];
  runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['test'],run,log:()=>{},gate:options=>{seen.push(options.skip);return {status:'passed',reason:null,gates:[{id:'rust-clippy',status:'passed'}]};}});
  assert.deepEqual(seen,[null],'默认不跳过');
  const manifest=JSON.parse(readFileSync(join(f.root,'dist/test-build/raybend-build.json'),'utf8'));
  assert.equal(manifest.gates.preflight.status,'passed');
  assert.deepEqual(manifest.gates.preflight.gates,[{id:'rust-clippy',status:'passed'}]);

  runRelease({root:f.root,checkAssets:()=>{},discover:()=>f.paths,argv:['test','--skip-preflight=紧急安全修复'],run,log:()=>{},gate:options=>{seen.push(options.skip);return {status:'skipped',reason:options.skip,gates:[{id:'rust-clippy',status:'skipped'}]};}});
  assert.deepEqual(seen,[null,'紧急安全修复'],'理由原样传给前门');
  const after=JSON.parse(readFileSync(join(f.root,'dist/test-build/raybend-build.json'),'utf8'));
  assert.equal(after.gates.preflight.status,'skipped');
  assert.equal(after.gates.preflight.reason,'紧急安全修复');
  assert.deepEqual(after.gates.preflight.gates,[{id:'rust-clippy',status:'skipped'}]);
 }finally{f.dispose();}
});
