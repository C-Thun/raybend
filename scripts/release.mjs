#!/usr/bin/env node
/** 准备发布；--win-msi / --win-nsis 仅供崔总执行。无 tag/push/上传。 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync, rmSync, copyFileSync } from "node:fs";
import { dirname, join, resolve, relative, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReleaseArgs, createReleasePlan } from "../src/lib/release-plan.ts";
import { versionEdits, applyVersionEdits, sha256, RELEASE_SOURCE_FILES } from "./lib/release-files.mjs";
import { parseJson } from "./lib/json-text.mjs";
import { windowsReleaseConfig, windowsReleaseCommands } from "./lib/release-windows.mjs";
import { discoverWindowsReleasePaths, toHostPath, toWindowsPath, runWindowsReleaseBatch } from "./lib/windows-paths.mjs";
import { acquireReleaseLock, syncReleaseMirror } from "./lib/release-mirror.mjs";
import { finalizeRelease } from "./finalize-release.mjs";
import { publishRelease } from "./lib/release-publish.mjs";
import { updaterPublicKey } from "./lib/release-config.mjs";
import {parseAiArgs,resolveAiBuild,aiBuildEnv,aiBuildMetadata,ensureBuildRuntime,syncAiOutput} from "./lib/ai-build.mjs";
import { windowsBuildEnv } from "./lib/dav1d-win.mjs";
import { preflightGate } from "./lib/release-gate.mjs";
export function runRelease({root=resolve(dirname(fileURLToPath(import.meta.url)),".."),argv=process.argv.slice(2),env=process.env,run=execFileSync,log=console.log,finalize=finalizeRelease,discover=discoverWindowsReleasePaths,aiResolver=resolveAiBuild,publish=publishRelease,gate=preflightGate}={}) {
  const aiArgs=parseAiArgs(argv);
  const request=parseReleaseArgs(aiArgs.args),pkg=parseJson(readFileSync(join(root,"package.json"),"utf8"),"package.json");
  const windows=request.windowsTargets.length>0;
  let dirty=true,gitHash,gitAvailable=false;
  try {
    dirty=String(run("git",["status","--porcelain"],{cwd:root,encoding:"utf8"})).trim().length>0;
    gitHash=String(run("git",["rev-parse","--short=12","HEAD"],{cwd:root,encoding:"utf8"})).trim();gitAvailable=true;
  } catch { /* 正式计划阻断；test 记录来源未知。 */ }
  const plan=createReleasePlan({version:pkg.version,request,dirty,gitHash,gitAvailable});
  const edits=versionEdits(root,plan.targetVersion);
  const config=parseJson(readFileSync(join(root,"src-tauri/tauri.conf.json"),"utf8"),"src-tauri/tauri.conf.json");
  if(config.version!=="../package.json")throw new Error("Tauri 必须从 ../package.json 读取产品版本");
  const builtAt=env.RAYBEND_BUILD_TIME || new Date().toISOString();
  if(!Number.isFinite(Date.parse(builtAt)))throw new Error("非法 RAYBEND_BUILD_TIME");
  const configuredUpdaterKey=updaterPublicKey(root,env);
  const publicKey=request.withUpdater ? configuredUpdaterKey : "";
  const buildEnv={...env,RAYBEND_VERSION:plan.targetVersion,RAYBEND_CHANNEL:plan.channel,RAYBEND_BUILD_TIME:builtAt,RAYBEND_GIT_HASH:gitHash??"",RAYBEND_DIRTY:dirty?"1":"0",RAYBEND_UPDATER_PUBLIC_KEY:publicKey,RAYBEND_DISTRIBUTION:"direct"};
  const winConfig=windows ? windowsReleaseConfig(plan,{unsigned:request.unsigned,withUpdater:request.withUpdater,frontendDist:"../dist",certThumbprint:env.RAYBEND_SIGN_CERT_SHA1,updaterPublicKey:publicKey,updaterPrivateKey:env.TAURI_SIGNING_PRIVATE_KEY,timestamp:env.RAYBEND_SIGN_TIMESTAMP}):undefined;
  const releaseOut=join(root,"release-out",plan.channel==="test"?`test-${builtAt.replaceAll(":","-")}`:`v${plan.targetVersion}`);
  log(`发布计划：${plan.currentVersion} → ${plan.targetVersion} · ${plan.channel}\n前端：${plan.outputDir}\nWindows：${windows ? winConfig.bundle.targets.join(" / ") : "未生成；使用 --win-msi 或 --win-nsis"}\n版本同步：${edits.map(e=>relative(root,e.path)).join(" / ")||"无需改动"}`);
  log(plan.channel==="release" ? "crates.io：release:publish 会同步发布 raybend 核心库（不可撤回；--no-crates 跳过）" : "crates.io：本通道不同步（只有正式版发核心库）");
  const paths=windows ? discover({directory:request.windowsDir ?? env.RAYBEND_WIN_BUILD_DIR,run,cwd:root}) : undefined;
  if(windows)log(`Windows 构建目录：${paths.windowsBase}\nWSL 挂载目录：${paths.hostBase}\n本地源码：${paths.windowsSource}\n编译缓存：${paths.windowsTarget}\n最终安装器：${releaseOut}`);
  for(const warning of plan.warnings)log(`⚠ ${warning}`);
  for(const blocker of plan.blockers)log(`⛔ ${blocker}`);
  // 正式版断链防护：仓里配了更新公钥（= 项目对外发的是带自动更新的安装包）却没带更新产物，
  // 新版一公开 `releases/latest/download/latest.json` 就 404，已装用户的自动更新全部失效
  //（2026-10-31 v0.1.4 实测：0.1.3 用户报「更新失败：Could not fetch a valid release JSON from the remote」）。
  const updaterGap=plan.channel==="release"&&windows&&!request.withUpdater&&!request.noUpdater&&configuredUpdaterKey!=="";
  if(updaterGap)log("⚠ 本次正式版没有 --with-updater：不生成 .sig 与 latest.json，已装用户的自动更新会失效（确认要这样发请显式加 --no-updater）");
  if(request.dryRun){aiResolver({root,mode:aiArgs.mode,materialize:false,log});log("dry-run：没有改文件、构建、签名或发布");return plan;}
  if(plan.blockers.length)throw new Error(plan.blockers.join("；"));
  if(updaterGap)throw new Error("正式版缺 --with-updater：新版公开后 releases/latest/download/latest.json 会 404，已装用户的自动更新全部失效（带更新发版请加 --with-updater，需要 TAURI_SIGNING_PRIVATE_KEY；确认这次就是不带更新产物才加 --no-updater）");
  if(windows && existsSync(releaseOut))throw new Error("本版本 release-out 已存在；保留已有产物，请先核对，不能重复覆盖");
  const windowsRoot=paths?.hostSource,windowsTarget=paths?.hostTarget;
  if(windows){
    const cliVersion=parseJson(readFileSync(new URL("../node_modules/@tauri-apps/cli/package.json",import.meta.url),"utf8"),"node_modules/@tauri-apps/cli/package.json").version;
    let windowsCli;
    try {windowsCli=String(run("cmd.exe",["/d","/c","cargo tauri --version"],{cwd:paths.hostDrive,encoding:"utf8"}));}
    catch {throw new Error(`Windows cargo-tauri 尚未就绪；先由崔总执行一次：cmd.exe /d /c "cargo install tauri-cli --version ${cliVersion} --locked"`);}
    if(/tauri-cli\s+(\S+)/.exec(windowsCli)?.[1]!==cliVersion)throw new Error(`Windows cargo-tauri 须与前端 CLI ${cliVersion} 一致；请先升级，未改版本或构建`);
  }
  /*
   * ① 前门（2026-12-27）：所有可能失败的质量门都在**任何**版本写入 / 锁 / 产物之前跑完。
   *    失败即停 —— 此时版本文件、dist、锁、镜像一样都没动过（零副作用）。
   *    `--skip-preflight=<理由>` 是唯一的逃生通道；跳过记录随构建清单与发布索引一起发出去。
   */
  const preflight=gate({root,env,run,log,skip:request.skipPreflight??null});
  let aiPlan;
  const unlocks=[];
  let rollback=()=>{};
  let handedToPublish=false; // 一旦交给发布步骤，提交/tag/推送就可能已发生：此后不得回滚版本写入
  try {
    if(windows){
      unlocks.push(acquireReleaseLock(join(root,".release","build.lock")));
      unlocks.push(acquireReleaseLock(`${windowsRoot}.lock`));
    }
    aiPlan=aiResolver({root,mode:aiArgs.mode,materialize:!request.skipBuild,fetchRuntime:ensureBuildRuntime,log});
    Object.assign(buildEnv,aiBuildEnv(aiPlan,buildEnv));
    if(windows)winConfig.bundle.resources={"../LICENSE":"licenses/LICENSE","../THIRD-PARTY-NOTICES.md":"licenses/THIRD-PARTY-NOTICES.md",...(aiPlan.enabled?{"../.ai-bundle/ai-model/*":"ai-model/","../.ai-bundle/ai-runtime/*":"ai-runtime/"}:{})};
    rollback=applyVersionEdits(edits);
    if(!request.skipBuild){
      run("pnpm",["licenses:generate"],{cwd:root,stdio:"inherit",env:buildEnv});
      run("pnpm",["build","--outDir",plan.outputDir],{cwd:root,stdio:"inherit",env:buildEnv});
      const frontendRoot=join(root,plan.outputDir),files=[];
      const walk=dir=>{for(const entry of readdirSync(dir,{withFileTypes:true})){const path=join(dir,entry.name);if(entry.isSymbolicLink())throw new Error("发布前端不允许符号链接");if(entry.isDirectory())walk(path);else if(entry.name!=="raybend-build.json")files.push({path:relative(frontendRoot,path).replaceAll("\\","/"),sha256:sha256(readFileSync(path)),bytes:statSync(path).size});}};
      walk(frontendRoot);files.sort((a,b)=>a.path.localeCompare(b.path));
      const protocol=/pub const PROTOCOL_TAG: &str = "([^"]+)"/.exec(readFileSync(join(root,"crates/raybend/src/raw/worker.rs"),"utf8"))?.[1];
      if(!protocol)throw new Error("找不到 RAW worker 协议标签");
      const manifest={schema:1,ai:aiBuildMetadata(aiPlan),version:plan.targetVersion,channel:plan.channel,builtAt,gitHash:gitHash??null,dirty,distribution:"direct",workerMode:"self",workerProtocol:protocol,gates:{preflight},files,sourceFiles:Object.fromEntries(RELEASE_SOURCE_FILES.map(path=>[path,sha256(readFileSync(join(root,path)))]))};
      writeFileSync(join(frontendRoot,"raybend-build.json"),`${JSON.stringify(manifest,null,2)}\n`);
      if(windows){
        const synced=syncReleaseMirror({root,frontendRoot,destination:windowsRoot,windowsDestination:paths.windowsSource,aiSnapshot:aiPlan.snapshot});
        log(`Windows 镜像已同步：${synced.files} 个文件，更新 ${synced.copied} 个`);
        const stage=join(windowsRoot,".release");mkdirSync(stage,{recursive:true});
        const cfg=join(stage,"tauri.release.json"),script=join(stage,"build.cmd");
        // frontendDist 按镜像内 src-tauri 解析；源码、资源和前端全部在本地盘。
        writeFileSync(cfg,`${JSON.stringify(winConfig,null,2)}\n`);
        const cfgWin=win32.join(paths.windowsSource,".release","tauri.release.json");
        writeFileSync(script,windowsReleaseCommands(paths.windowsSource,cfgWin,{signed:winConfig.bundle.windows.signCommand!==null,features:aiPlan.features}));
        /*
         * 更新私钥只服务 updater 产物（`createUpdaterArtifacts`）。unsigned / 无更新的
         * 构建不该因为环境里躺着一个过期的 `TAURI_SIGNING_PRIVATE_KEY` 去做 wslpath
         * 转换（那会让一个与本次构建无关的路径把构建拦下来，2026-10-25 评审）。
         */
        const keyNames=request.withUpdater?["TAURI_SIGNING_PRIVATE_KEY","TAURI_SIGNING_PRIVATE_KEY_PASSWORD"]:[];
        const names=["RAYBEND_VERSION","RAYBEND_CHANNEL","RAYBEND_BUILD_TIME","RAYBEND_GIT_HASH","RAYBEND_DIRTY","RAYBEND_UPDATER_PUBLIC_KEY","RAYBEND_DISTRIBUTION","RAYBEND_PHOTO_AI",...keyNames];
        const dav1dEnv=env.RAYBEND_DAV1D_WIN_DIR ? {RAYBEND_DAV1D_WIN_DIR:toWindowsPath(env.RAYBEND_DAV1D_WIN_DIR,{run,cwd:root})} : {};
        const windowsBaseEnv={...buildEnv,...dav1dEnv};
        if(!request.withUpdater){delete windowsBaseEnv.TAURI_SIGNING_PRIVATE_KEY;delete windowsBaseEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;}
        const windowsEnv=windowsBuildEnv({...Object.fromEntries(names.map(name=>[name,buildEnv[name]])),CARGO_TARGET_DIR:paths.windowsTarget},names,windowsBaseEnv);
        const privateKeyFile=request.withUpdater?env.TAURI_SIGNING_PRIVATE_KEY:undefined;
        if(privateKeyFile){
          const hostKey=toHostPath(privateKeyFile,{run,cwd:root});
          if(existsSync(hostKey) && statSync(hostKey).isFile())windowsEnv.TAURI_SIGNING_PRIVATE_KEY=toWindowsPath(hostKey,{run,cwd:root});
        }
        // bundle 是本轮暂存，先清除旧包/旧 .sig（包括同版本 test）；release-out 保留。
        const bundle=join(windowsTarget,"release","bundle");
        rmSync(bundle,{recursive:true,force:true});
        runWindowsReleaseBatch(windowsRoot,{run,env:windowsEnv});
        syncAiOutput(root,aiPlan,join(windowsTarget,"release"));
        run("pnpm",["check:win"],{cwd:root,stdio:"inherit",env:{...buildEnv,WIN_DIST:frontendRoot,WIN_EXE:join(windowsTarget,"release","raybend-desktop.exe"),WIN_WORKER_MODE:"self"}});
        // 符号：PDB 不进安装包（体积/构建路径），按版本归档到 release-out/symbols/（不上传）。
        // 崩溃报告带 version/gitHash/buildTime + dump.dmp，用这份 PDB 离线定位到函数。
        // ❗test 通道单独一个目录：它们的版本号往往等于当前版本，混进 v<版本> 会让
        //   正式包的符号对不上二进制（2026-10-25 评审）。
        const releaseDir=join(windowsTarget,"release");
        const pdbs=existsSync(releaseDir)?readdirSync(releaseDir).filter(name=>name.toLowerCase().endsWith(".pdb")):[];
        if(pdbs.length>0){
          const symbolSlot=plan.channel==="test"?`test-${builtAt.replaceAll(":","-")}`:`v${plan.targetVersion}`;
          const symbols=join(root,"release-out","symbols",symbolSlot);
          mkdirSync(symbols,{recursive:true});
          for(const name of pdbs)copyFileSync(join(releaseDir,name),join(symbols,name));
          log(`符号已归档：${relative(root,symbols)}（不上传）`);
        }else log("⚠ 未找到 PDB；本版崩溃报告无法精确符号化");
        finalize({argv:[bundle,"--manifest",join(frontendRoot,"raybend-build.json"),"--out",releaseOut,...(request.unsigned?["--allow-unsigned"]:[]),...(request.withUpdater?["--base-url",`https://github.com/C-Thun/raybend/releases/download/v${plan.targetVersion}/`]:[])],run,log,selectVersion:plan.targetVersion,requiredTargets:winConfig.bundle.targets});
        if(request.publish){
          // ❗发布放在回滚保护之外：一旦发布提交/tag/推送发生，再把版本文件恢复成旧版本，
          //   工作树就比 HEAD 落后这三个文件，重跑发布指令的升版校验必然失败
          //   （2026-10-31 v0.1.4 首次发布踩到）。锁仍持到发布结束，防止期间有人改工作树。
          handedToPublish=true;
          try{
            log(`一键发版：构建与收口完成，继续执行发布（--publish）——提交版本文件、原子推送、上传 Release、公开。`);
            publish({root,directory:releaseOut,execute:true,noCrates:request.noCrates??false,run,log});
          }catch(error){
            // 预演失败发生在外发之前，不能沿用「已完成的提交/tag/上传保留」的口径；
            // 一旦进入外发段，产物与版本提交都已落地，绝不回收版本写入（docs/release.md §6.5）。
            const summary=error?.rehearsalFailed
              ? "预演失败（尚未提交/推送/上传/公开，也未发 crates.io；构建产物与版本写入保留）"
              : "发布未完成（构建产物与版本提交保留，不回收工作树）";
            throw new Error(`${summary}：${error.message}\n排障后由崔总重跑：pnpm release:publish ${relative(root,releaseOut)} --execute`,{cause:error});
          }
        }else log(`本地准备完成；由崔总真机验收后执行：pnpm release:publish ${relative(root,releaseOut)} --execute`);
      }
    }
  } catch(error) {
    if(handedToPublish)throw error; // 发布失败已带重跑指令，不改写、不回滚
    try {rollback();} catch(conflict){throw new AggregateError([error,conflict],"构建失败；保留外部修改，需核对");}
    throw new Error(`构建失败，已恢复本次版本写入；重试前重建前端：${error.message}`,{cause:error});
  } finally {
    for(const unlock of [...unlocks].reverse())unlock();
  }
  if(request.skipBuild)log("版本准备完成；未构建，不是可发布产物");
  if(!windows)for(const command of plan.humanCommands)log(`由崔总执行：${command}`);
  /*
   * 收尾：擦 WSL 侧的构建垃圾（崔总 2026-11-05 定：「我常跑的只有 debug:win 和 release，
   * 这两个执行完就该自动处理」）。只清 WSL `./target`，**不动发版目录和日常 debug 目录**
   * （它们下次还要用）。失败只提示，不影响已完成的发布。
   */
  if(!request.skipBuild){
    try{
      run("node",["scripts/prune-examples.mjs"],{cwd:root,stdio:"inherit"});
      run("node",["scripts/clean-target.mjs","--target-dir","./target","--if-stale-days","7"],{cwd:root,stdio:"inherit"});
    }catch(error){
      log(`⚠ 收尾清理未完成（不影响已完成的发布）：${error.message}`);
    }
  }
  return plan;
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try {runRelease();} catch(error){console.error(`✗ ${error.message}`);process.exitCode=1;}
}
