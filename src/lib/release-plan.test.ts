/**
 * 发版计划的单元测试。
 *
 * 这类逻辑出错是**不可原谅**的：版本号写错、正式包带上 `-beta`、把测试包当正式包发出去，
 * 任何一条都要靠测试钉死。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUMP_TYPES,
  bumpVersion,
  compareVersions,
  createReleasePlan,
  inBetaSeries,
  nextPrerelease,
  normalizeTargetVersion,
  parseReleaseArgs,
  parseVersion,
  PRERELEASE_LABEL,
  stableVersion,
  windowsVersion,
} from "./release-plan.ts";
import type { ReleaseRequest } from "./release-plan.ts";

const request = (over: Partial<ReleaseRequest> = {}): ReleaseRequest => ({
  bump: "test",
  explicitVersion: undefined,
  publish: false,
  noCrates: false,
  // 不传 channel 时实现里是显式的 undefined，断言要跟着写
  channel: undefined,
  dryRun: false,
  allowDirty: false,
  skipBuild: false,
  windowsTargets: [],
  windowsDir: undefined,
  unsigned: false,
  withUpdater: false,
  noUpdater: false,
  skipPreflight: undefined,
  ...over,
});

/* ─── 版本号解析与升迁 ─────────────────────────────────── */

test("parseVersion：稳定版与预发布版都能解析", () => {
  assert.deepEqual(parseVersion("0.1.0"), {
    major: 0,
    minor: 1,
    patch: 0,
    prerelease: undefined,
  });
  assert.deepEqual(parseVersion("1.2.3-beta.4"), {
    major: 1,
    minor: 2,
    patch: 3,
    prerelease: "beta.4",
  });
  assert.deepEqual(parseVersion("  2.0.1  "), {
    major: 2,
    minor: 0,
    patch: 1,
    prerelease: undefined,
  });
});

test("parseVersion：非法版本号抛错（宁可不发，也不要发出一个坏版本）", () => {
  for (const bad of [
    "1.2",
    "1.2.3.4",
    "v1.2.3",
    "",
    "abc",
    "1.2.x",
    "-1.0.0",
  ]) {
    assert.throws(() => parseVersion(bad), /版本号必须是/, `${bad} 应该被拒绝`);
  }
});

test("stableVersion：去掉预发布标识", () => {
  assert.equal(stableVersion("1.2.3-beta.4"), "1.2.3");
  assert.equal(stableVersion("1.2.3"), "1.2.3");
});

test("bumpVersion：patch / minor / major 各自进位", () => {
  assert.equal(bumpVersion("1.2.3", "patch"), "1.2.4");
  assert.equal(bumpVersion("1.2.3", "minor"), "1.3.0");
  assert.equal(bumpVersion("1.2.3", "major"), "2.0.0");
});

test("bumpVersion：test 不动版本号（同一个版本反复验证）", () => {
  assert.equal(bumpVersion("1.2.3", "test"), "1.2.3");
  assert.equal(bumpVersion("1.2.3-beta.2", "test"), "1.2.3-beta.2");
});

test("bumpVersion：从预发布升到稳定版是「定稿」，不是再跳一级", () => {
  assert.equal(bumpVersion("0.2.0-beta.3", "patch"), "0.2.0");
  assert.equal(bumpVersion("0.2.0-rc.1", "minor"), "0.2.0");
  assert.equal(bumpVersion("1.0.0-beta.1", "major"), "1.0.0");
});

test("nextPrerelease：同标签递增，换标签从 1 开始", () => {
  assert.equal(nextPrerelease("1.2.3", "beta"), "1.2.3-beta.1");
  assert.equal(
    nextPrerelease("1.2.3" + `-${PRERELEASE_LABEL}.1`),
    "1.2.3-beta.2",
    "默认标签就是 PRERELEASE_LABEL",
  );
  assert.equal(nextPrerelease("1.2.3-beta.9", "beta"), "1.2.3-beta.10");
  assert.equal(nextPrerelease("1.2.3-beta.9", "rc"), "1.2.3-rc.1");
  assert.equal(nextPrerelease("1.2.4", "beta"), "1.2.4-beta.1");
});

/* ─── 参数解析 ─────────────────────────────────────────── */

test("parseReleaseArgs：必填一个 bump 类型，另外三个开关可选", () => {
  assert.deepEqual(parseReleaseArgs(["patch"]), request({ bump: "patch" }));
  assert.deepEqual(
    parseReleaseArgs(["test", "--dry-run"]),
    request({ dryRun: true }),
  );
  assert.deepEqual(
    parseReleaseArgs(["minor", "--channel=beta"]),
    request({ bump: "minor", channel: "beta" }),
  );
  for (const bump of BUMP_TYPES) {
    assert.equal(parseReleaseArgs([bump]).bump, bump);
  }
});

test("parseReleaseArgs：缺参数 / 多参数 / 未知类型都抛错并给出用法", () => {
  assert.throws(() => parseReleaseArgs([]), /用法：pnpm release/);
  assert.throws(
    () => parseReleaseArgs(["patch", "minor"]),
    /用法：pnpm release/,
  );
  assert.throws(() => parseReleaseArgs(["nightly"]), /未知的版本升迁类型/);
});

test("parseReleaseArgs：--skip-preflight 必须带理由，重复给报错", () => {
  assert.equal(
    parseReleaseArgs(["patch", "--skip-preflight=紧急安全修复"]).skipPreflight,
    "紧急安全修复",
  );
  assert.throws(() => parseReleaseArgs(["patch", "--skip-preflight"]), /必须写理由/);
  assert.throws(() => parseReleaseArgs(["patch", "--skip-preflight="]), /必须写理由/);
  assert.throws(
    () => parseReleaseArgs(["patch", "--skip-preflight=a", "--skip-preflight=b"]),
    /重复的 --skip-preflight/,
  );
});

/* ─── 计划 ─────────────────────────────────────────────── */

test("测试包：版本不变、通道 test、产物落在独立目录", () => {
  const plan = createReleasePlan({
    version: "0.1.0",
    request: request({ bump: "test" }),
    dirty: true,
    gitHash: "abc1234",
  });
  assert.equal(plan.targetVersion, "0.1.0");
  assert.equal(plan.changesVersion, false);
  assert.equal(plan.channel, "test");
  assert.equal(plan.outputDir, "dist/test-build");
  assert.deepEqual(plan.warnings, [], "测试包本来就该能带着未提交改动打");
});

test("正式包：升版 + 通道 release + 产物在 dist", () => {
  const plan = createReleasePlan({
    version: "0.1.0",
    request: request({ bump: "minor" }),
    dirty: false,
    gitHash: "abc1234",
  });
  assert.equal(plan.targetVersion, "0.2.0");
  assert.equal(plan.channel, "release");
  assert.equal(plan.changesVersion, true);
  assert.equal(plan.outputDir, "dist");
  assert.deepEqual(plan.warnings, []);
});

test("正式包在脏树上：给出警告；显式 --allow-dirty 才放行", () => {
  const dirty = createReleasePlan({
    version: "0.1.0",
    request: request({ bump: "patch" }),
    dirty: true,
    gitHash: "abc1234",
  });
  assert.equal(dirty.warnings.length, 1);
  assert.match(dirty.warnings[0], /工作树是脏的/);

  const allowed = createReleasePlan({
    version: "0.1.0",
    request: request({ bump: "patch", allowDirty: true }),
    dirty: true,
    gitHash: "abc1234",
  });
  assert.deepEqual(allowed.warnings, []);
});

test("拿不到 git hash：警告包装好后无法回溯来源", () => {
  const plan = createReleasePlan({
    version: "0.1.0",
    request: request({ bump: "test" }),
    dirty: false,
  });
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0], /git/);
});

test("beta 通道：已在 beta 线上就继续递增，不重复出版本号", () => {
  const continuing = createReleasePlan({
    version: "0.1.0-beta.2",
    request: request({ bump: "minor", channel: "beta" }),
    dirty: false,
    gitHash: "abc1234",
  });
  assert.equal(continuing.targetVersion, "0.1.0-beta.3");
  assert.equal(continuing.channel, "beta");

  // 同一目标版本上的第二个 beta：不能又是 0.2.0-beta.1（那是重复发行）
  const another = createReleasePlan({
    version: "0.2.0-beta.1",
    request: request({ bump: "patch", channel: "beta" }),
    dirty: false,
    gitHash: "abc1234",
  });
  assert.equal(another.targetVersion, "0.2.0-beta.2");
});

test("beta 通道：从稳定版出发则先升版再开 beta 线", () => {
  const plan = createReleasePlan({
    version: "0.1.0",
    request: request({ bump: "minor", channel: "beta" }),
    dirty: false,
    gitHash: "abc1234",
  });
  assert.equal(plan.targetVersion, "0.2.0-beta.1");
});

test("inBetaSeries：只认 beta.N 形式", () => {
  assert.equal(inBetaSeries("0.2.0-beta.1"), true);
  assert.equal(inBetaSeries("0.2.0"), false);
  assert.equal(inBetaSeries("0.2.0-rc.1"), false, "别的预发布标签不算同一条线");
  assert.equal(
    inBetaSeries("0.2.0-betamax"),
    false,
    "前缀相同但标签不同也不算",
  );
});

test("test 禁止被改作正式发行通道", () => {
  assert.throws(() => createReleasePlan({version:"0.1.0-beta.2",request:request({bump:"test",channel:"release"}),dirty:false,gitHash:"abc"}), /test/);
});

test("人要做的事被明确列出来（脚本只准备，不推送）", () => {
  const plan = createReleasePlan({
    version: "0.1.0",
    request: request({ bump: "patch" }),
    dirty: false,
    gitHash: "abc1234",
  });
  assert.equal(plan.humanCommands.length, 3);
  assert.ok(plan.humanCommands.some((cmd) => cmd.startsWith("git tag")));
  assert.ok(plan.humanCommands.some((cmd) => cmd.includes("git push")));
  assert.ok(
    plan.humanCommands.every((cmd) => !cmd.includes("--force")),
    "发版命令里不该出现 force",
  );
});

test("compareVersions：语义化比较（含预发布规则）", () => {
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareVersions("1.2.3", "1.2.4"), -1);
  assert.equal(compareVersions("1.10.0", "1.9.0"), 1, "按数值比，不按字符串");
  assert.equal(compareVersions("2.0.0", "1.99.99"), 1);
  assert.equal(compareVersions("1.2.3", "1.2.3-beta.1"), 1, "稳定版大于同号预发布");
  assert.equal(compareVersions("1.2.3-beta.2", "1.2.3-beta.10"), -1, "预发布计数按数值");
  assert.equal(compareVersions("1.2.3-beta.1", "1.2.3-rc.1"), -1, "字母段按字典序");
  assert.equal(compareVersions("1.2.3-1", "1.2.3-alpha"), -1, "数字段小于字母段");
});

test("normalizeTargetVersion：接受前导 v，非法版本号拒绝", () => {
  assert.equal(normalizeTargetVersion("v1.4.0"), "1.4.0");
  assert.equal(normalizeTargetVersion(" V1.4.0-beta.1 "), "1.4.0-beta.1");
  for (const bad of ["1.4", "version", "v", ""]) {
    assert.throws(() => normalizeTargetVersion(bad), /版本号必须是/);
  }
});

test("指定版本号：位置参数与 --version 两种写法", () => {
  assert.deepEqual(
    parseReleaseArgs(["1.4.0", "--win-msi"]),
    request({ bump: undefined, explicitVersion: "1.4.0", windowsTargets: ["msi"] }),
  );
  assert.deepEqual(
    parseReleaseArgs(["--version", "v1.4.0"]).explicitVersion,
    "1.4.0",
    "带 v 的 tag 形式可以直接粘贴",
  );
  assert.equal(parseReleaseArgs(["--version=1.4.0-beta.1"]).explicitVersion, "1.4.0-beta.1");
  for (const args of [["1.4.0", "patch"], ["1.4.0", "--version", "1.5.0"], ["--version"], ["--version="], ["--version", "1.4"], ["1.2"]]) {
    assert.throws(() => parseReleaseArgs(args), /./, `${args.join(" ")} 应被拒绝`);
  }
});

test("指定版本号：必须大于当前版本；beta 要带预发布标签", () => {
  const plan = (version: string, args: string[]) =>
    createReleasePlan({ version, request: parseReleaseArgs(args), dirty: false, gitHash: "abc1234" });
  assert.equal(plan("0.1.1", ["0.2.0"]).targetVersion, "0.2.0");
  assert.equal(plan("0.1.1", ["--version", "1.0.0"]).changesVersion, true);
  assert.equal(plan("0.1.1-beta.2", ["0.1.1"]).targetVersion, "0.1.1", "beta 定稿到同号稳定版是合法的");
  assert.throws(() => plan("0.1.1", ["0.1.1"]), /必须大于当前版本/);
  assert.throws(() => plan("0.1.1", ["0.0.9"]), /必须大于当前版本/);
  assert.throws(() => plan("0.2.0", ["0.1.0"]), /必须大于当前版本/);
  assert.equal(plan("0.1.1", ["--channel", "beta", "--version", "0.2.0-beta.1"]).targetVersion, "0.2.0-beta.1");
  assert.throws(() => plan("0.1.1", ["--channel", "beta", "0.2.0"]), /beta 通道/);
  assert.throws(() => plan("0.1.1", ["1.0.0", "--channel", "test"]), /test 通道不升版/);
});

test("--publish 入口：要求有安装器、不与预览/跳过构建同用", () => {
  assert.equal(parseReleaseArgs(["patch", "--win-msi", "--publish"]).publish, true);
  assert.equal(parseReleaseArgs(["1.2.0", "--win-nsis", "--publish", "--no-crates"]).noCrates, true);
  assert.throws(() => parseReleaseArgs(["patch", "--publish", "--win-msi", "--dry-run"]), /冲突/);
  assert.throws(() => parseReleaseArgs(["patch", "--publish", "--win-msi", "--skip-build"]), /不能跳过构建/);
  assert.throws(() => parseReleaseArgs(["patch", "--publish"]), /需要安装器/);
  assert.throws(() => parseReleaseArgs(["patch", "--win-msi", "--no-crates"]), /只在 --publish/);
  assert.throws(() => parseReleaseArgs(["test", "--win-msi", "--publish"]), /不能用于 test 通道/);
});

test("参数的两个 channel 写法、非法值、未知与重复参数",()=>{
  assert.equal(parseReleaseArgs(["minor","--channel","beta"]).channel,"beta");
  for(const args of [["patch","--channel"],["patch","--channel=bad"],["patch","--unknown"],["patch","--dry-run","--dry-run"],["patch","--channel=beta","--channel=release"],["test","--channel=beta"],["minor","--channel=test"],["patch","--unsigned"],["patch","--with-updater"],["patch","--no-updater"],["patch","--win-msi","--with-updater","--no-updater"],["test","--win-msi","--skip-build"],["test","--win-nsis","--skip-build"],["test","--win-msi","--win-msi"]]) assert.throws(()=>parseReleaseArgs(args));
});
test("Windows 目标独立选择、组合顺序固定；旧参数给出迁移提示",()=>{
  assert.deepEqual(parseReleaseArgs(["test","--win-msi","--unsigned"]),request({windowsTargets:["msi"],unsigned:true}));
  assert.deepEqual(parseReleaseArgs(["test","--win-nsis"]).windowsTargets,["nsis"]);
  assert.deepEqual(parseReleaseArgs(["patch","--win-msi","--win-nsis","--with-updater"]).windowsTargets,["nsis","msi"]);
  assert.deepEqual(parseReleaseArgs(["patch","--win-msi","--unsigned","--no-updater"]),request({bump:"patch",windowsTargets:["msi"],unsigned:true,noUpdater:true}));
  assert.throws(()=>parseReleaseArgs(["patch","--win-msi","--with-updater","--no-updater"]),/冲突/);
  assert.throws(()=>parseReleaseArgs(["patch","--windows"]),/--win-msi \/ --win-nsis/);
});
test("Windows 构建目录接受两种参数写法，不吞后续开关，拒绝空值/重复/无目标",()=>{
  assert.equal(parseReleaseArgs(["test","--win-msi","--win-dir","/windows/d/中文 构建"]).windowsDir,"/windows/d/中文 构建");
  assert.equal(parseReleaseArgs(["test","--win-msi","--win-dir=E:\\build"]).windowsDir,"E:\\build");
  for(const args of [["test","--win-msi","--win-dir"],["test","--win-msi","--win-dir="],["test","--win-msi","--win-dir","--unsigned"],["test","--win-msi","--win-dir=a","--win-dir=b"],["test","--win-dir=a"]])assert.throws(()=>parseReleaseArgs(args));
});
test("MSI 仅支持稳定数值版本，预发布 test 不绕过限制；NSIS beta 仍支持",()=>{
  const plan=(version:string,args:string[])=>createReleasePlan({version,request:parseReleaseArgs(args),dirty:false,gitHash:"abc"});
  assert.deepEqual(plan("1.2.3",["test","--win-msi"]).windowsTargets,["msi"]);
  assert.equal(plan("1.2.3-beta.1",["patch","--win-msi"]).targetVersion,"1.2.3");
  assert.throws(()=>plan("1.2.3",["patch","--channel=beta","--win-msi"]),/MSI 不支持预发布/);
  assert.throws(()=>plan("1.2.3-beta.1",["test","--win-msi"]),/MSI 不支持预发布/);
  assert.equal(plan("1.2.3",["patch","--channel=beta","--win-nsis"]).channel,"beta");
  assert.equal(windowsVersion("255.255.65535"),"255.255.65535");
  for(const version of ["256.0.0","0.256.0","0.0.65536"])assert.throws(()=>windowsVersion(version),/MSI 限制/);
});
test("版本规范、计数和进位溢出",()=>{
  for(const version of ["01.2.3","1.2.3-beta..1","1.2.3-beta.01","9007199254740992.0.0"])assert.throws(()=>parseVersion(version));
  assert.throws(()=>bumpVersion("9007199254740991.0.0","major"));
  assert.throws(()=>nextPrerelease("1.2.3-beta.9007199254740991"));
  assert.throws(()=>nextPrerelease("1.2.3","beta.xxx"));
  assert.equal(inBetaSeries("1.2.3-beta.cat"),false);
});
test("test 不给 tag/push 提示，正式 git 不可用阻断",()=>{
  assert.deepEqual(createReleasePlan({version:"0.1.0",request:request(),dirty:true}).humanCommands,[]);
  assert.ok(createReleasePlan({version:"0.1.0",request:request({bump:"patch"}),dirty:false,gitAvailable:false}).blockers.length>0);
});
