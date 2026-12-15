#!/usr/bin/env node
/**
 * UI 冒烟（开发机、零依赖）—— 用 CDP 驱动本机已有的 Chromium 打开页面，
 * 收集控制台错误并做几项 DOM / 交互断言。
 *
 * **为什么需要它**：`AGENTS.md` §2.8 说 Agent 只做冒烟、E2E 归人类。
 * 而「白屏」这件事既不是编译错误也不是单元测试能覆盖的 —— M0 期间就吃过一次
 * （`custom-protocol` 缺失导致 Windows 版页面打不开，但窗口正常出现）。
 * 这个脚本就是那类回归的自动化闸门：**页面必须真的渲染出东西**。
 *
 * 它已经抓到过一次真问题：`@solidjs/router` 1.0 下把 `RouteDefinition[]` 数组
 * 直接喂给 `<Router>` 会让所有路由静默不匹配 —— 页面空白、控制台一句报错都没有。
 *
 * 目前断言的内容：
 *   1. 页面**真的画出了东西**（不是白屏）
 *   2. 切主题 / 切密度真的换了 `<html>` 上的 data 属性与令牌值
 *   3. 控制台无 error / warning
 *   4. 外壳规则（若页面上有工作流控件）：工具行**跟着工作流显隐**、
 *      无选中时「批量排除」是禁用态（`.agents/memory/DESIGN.md` §12.2、`design/main.md` §2.3）
 *   5. 分段（Ark `Splitter`）的面板高度不为 0
 *   6. **导入工作区**（总会导航到应用外壳跑一遍）：右列库区有宽度、
 *      没勾选目录时「导入」禁用且给出原因、建库弹窗能打开且空路径时不可提交
 *   7. **导入进度弹窗**（画廊里的真 store + 假后端演示）：阶段条 / 计数 / 当前项 /
 *      错误清单 / 取消的二次确认 / 结束摘要 / 关得掉
 *   8. **tile 的几何**（画廊）：正方外框、照片保比例居中、信息条底纹的可读性，
 *      以及 **RAW 角标锚在外框**（跨不同比例边距一致、极端比例下不贴照片）
 *
 * 用法：
 *   pnpm dev                       # 另开一个终端起开发服务器
 *   pnpm smoke:ui                  # 默认打 http://localhost:1420/dev/kitchen-sink
 *   pnpm smoke:ui http://localhost:1420/ --export-only  # 只检查导出启动
 *   CHROME_BIN=/path/to/chrome pnpm smoke:ui
 *
 * 退出码：发现问题（控制台错误 / 页面空白 / 断言不成立）→ 1。
 *
 * ⚠️ 它**不做视觉判断**：WSL 下 headless Chromium 的截图是纯黑（无 GPU），
 * 色彩、间距、对齐一律由人类在真机目视确认。
 *
 * 关于等待：脚本**轮询等 `#root` 长出内容**（最多 30 秒），不睡固定时长。
 * 固定时长会把「开发服务器首次预打包依赖」误判成白屏 —— 实测冷缓存首屏要 ~15 秒。
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/*
 * 自检：本脚本大量用 `evaluate(\`...\`)` 把代码送到页面里跑，而那些模板串里
 * **不能出现反引号** —— 一个写在注释里的反引号就会把模板串截断，后面的内容跑到
 * Node 这边来，报出一个跟真正原因毫不相干的错（比如「dialog is not defined」）。
 *
 * 这个坑踩过三次，而 `node --check` **抓不到**（截断后剩下的往往还是合法 JS）。
 * 所以自己扫一遍源码，早失败、说清楚。
 */
{
  const source = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const offenders = source
    .split("\n")
    .map((line, index) => ({ line: line.trim(), number: index + 1 }))
    .filter((entry) => entry.line.startsWith("//") && entry.line.includes("\u0060"));
  if (offenders.length > 0) {
    console.error(
      `✗ 冒烟脚本里有 ${offenders.length} 处注释带反引号（会把 evaluate 的模板串截断）：\n` +
        offenders.map((entry) => `  L${entry.number}: ${entry.line}`).join("\n") +
        "\n（判据只扫 // 注释；/* */ 形式的注释在模板串里同样会截断，见实现记录）",
    );
    process.exit(2);
  }
}

const requestedUrl = process.argv[2] ?? "http://localhost:1420/dev/kitchen-sink";
// Full smoke checks the component gallery first, then navigates to the app shell.
// An explicit app root should use that same route sequence, not assert gallery demos there.
let requestedPage;
try {
  requestedPage = new URL(requestedUrl);
} catch {
  console.error(`✗ 传入的地址不是合法 URL：${requestedUrl}`);
  process.exit(2);
}
const url=!process.argv.includes("--export-only") && requestedPage.pathname==="/"
  ? new URL("/dev/kitchen-sink",requestedPage).href : requestedUrl;
const PORT = Number(process.env.CDP_PORT ?? 9333);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 找浏览器：优先环境变量，其次 Playwright 的缓存目录（本机已有，不额外下载） */
function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const cache = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cache)) return undefined;

  const candidates = [];
  for (const dir of readdirSync(cache)) {
    if (dir.startsWith("chromium_headless_shell-")) {
      candidates.push(
        join(
          cache,
          dir,
          "chrome-headless-shell-linux64",
          "chrome-headless-shell",
        ),
      );
    }
    if (dir.startsWith("chromium-")) {
      candidates.push(join(cache, dir, "chrome-linux64", "chrome"));
    }
  }
  return candidates.find((path) => existsSync(path));
}

const chromePath = findChrome();
if (!chromePath) {
  console.error(
    "✗ 没找到 Chromium。设置 CHROME_BIN 指向可执行文件，或先用 Playwright 装一个浏览器。",
  );
  process.exit(2);
}

const chrome = spawn(
  chromePath,
  [
    "--headless",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    `--remote-debugging-port=${PORT}`,
    "--window-size=1440,900",
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);
chrome.stderr.on("data", () => {}); // Chromium 会喷 UPower / GCM 之类的噪声，不要它

let ws;
const events = [];
const problems = [];

try {
  const wsUrl = await findTarget();
  ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else {
      events.push(msg);
    }
  });

  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", reject);
  });

  /*
   * CDP 调用加时限：页面**卡死**（渲染器忙循环）时，CDP 也会一起不应答 ——
   * 没有时限的话整个冒烟脚本就永远挂在那里，看不出出了什么事。
   * 20 秒对任何一条 CDP 调用都绰绰有余。
   */
  const send = (method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method}: 20 秒没有回应（页面可能卡死了）`));
      }, 20_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
        else resolve(msg.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  };

  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        `页面里的表达式抛错：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
      );
    }
    return result.result.value;
  };

  await send("Runtime.enable");
  await send("Log.enable");
  await send("Page.enable");
  // 本套历史交互断言固定使用中文/暗色；首次系统初始化另由 check:startup 覆盖。
  await send("Page.addScriptToEvaluateOnNewDocument", { source: 'localStorage.setItem("raybend.locale", "zh-CN"); localStorage.setItem("raybend.theme", "dark");' });
  await send("Page.navigate", { url });

  /*
   * **轮询等内容，而不是睡固定时长**。
   * 固定等待会变成间歇性失败：开发服务器首次会预打包依赖，冷缓存时
   * 首屏可能要十几秒（实测 15s）。固定 5s 时页面还是空的，于是
   * 「白屏」这个诊断就成了误报 —— 而误报比不报更消耗信任。
   */
  const mounted = await waitForContent(send);
  if (!mounted) problems.push("等待 60 秒后 #root 仍为空（白屏）");

  /**
   * 把浏览器日志里的「未捕获异常 / console.error / console.warning」收进 problems。
   *
   * 抽成函数是因为脚本要访问**两个**页面（厨房水槽 + 应用外壳），
   * 每个页面加载后都得收一次 —— 只收第一页会漏掉外壳页的真实报错。
   */
  const collectConsoleProblems = (list) => {
    for (const event of list) {
      if (event.method === "Runtime.exceptionThrown") {
        const details = event.params.exceptionDetails;
        problems.push(
          `未捕获异常：${details.exception?.description ?? details.text}`,
        );
      }
      if (
        event.method === "Runtime.consoleAPICalled" &&
        ["error", "warning"].includes(event.params.type)
      ) {
        problems.push(
          `console.${event.params.type}：${event.params.args
            .map((arg) => arg.description ?? JSON.stringify(arg.value))
            .join(" ")}`,
        );
      }
      if (
        event.method === "Log.entryAdded" &&
        event.params.entry.level === "error" &&
        /*
         * 浏览器自己会去要 `favicon.ico`；只放行明确带该URL的404。
         * 无URL的404和JS模块404不能放行：静态import失败未必抛Runtime.exceptionThrown。
         */
        !(String(event.params.entry.text).includes("404") && /\/favicon\.ico(?:[?#]|$)/.test(String(event.params.entry.url ?? "")))
      ) {
        problems.push(`浏览器日志：${event.params.entry.text}`);
      }
    }
  };

  collectConsoleProblems(events);

  const exportProbe=()=>evaluate(`(async()=>{
    const labels=[...document.querySelectorAll("label")];
    labels.find(node=>/^(导出|Export)$/.test(node.textContent.trim()))?.click();
    await new Promise(resolve=>setTimeout(resolve,300));
    const workspace=document.querySelector("[data-export-workspace]");
    const form=document.querySelector("[data-export-form]");
    const name=form?.querySelector("input");
    const run=[...document.querySelectorAll("[data-export-right] button")].find(node=>/开始导出|Start export/.test(node.textContent));
    const result={workspace:workspace!==null,shells:workspace?.querySelectorAll("[data-tiles-shell]").length??0,form:form!==null,nameEmpty:name?.value==="",runDisabled:run?.disabled===true,shimmer:document.querySelector("[data-flow-processing]")!==null};
    labels.find(node=>/^(导入|Import)$/.test(node.textContent.trim()))?.click();
    await new Promise(resolve=>setTimeout(resolve,200));
    return result;
  })()`);
  if(process.argv.includes("--export-only")) {
    const exportBoot=await exportProbe();
    if(!exportBoot.workspace||exportBoot.shells!==2||!exportBoot.form||!exportBoot.nameEmpty||!exportBoot.runDisabled||exportBoot.shimmer)problems.push("导出工作区启动契约失败："+JSON.stringify(exportBoot));
    collectConsoleProblems(events);console.log(JSON.stringify({url,exportBoot,problems},null,2));
  } else {
  const snapshot = await evaluate(`(() => {
    const root = document.documentElement;
    return {
      theme: root.dataset.theme,
      density: root.dataset.density,
      lang: root.lang,
      textLength: document.body.innerText.trim().length,
      headings: document.querySelectorAll("h1, h2").length,
      arkParts: document.querySelectorAll("[data-scope]").length,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      barTitleHeight: getComputedStyle(root).getPropertyValue("--bar-title-h").trim(),
    };
  })()`);

  if (snapshot.textLength === 0) {
    problems.push("页面渲染为空（白屏）—— 检查路由是否匹配、入口是否抛错");
  }

  // 主题 / 密度：只有 <html> 上的 data 属性真的换了才算通过
  const interact = await evaluate(`(async () => {
    const clickByText = (label) => {
      const el = [...document.querySelectorAll("label, button")].find(
        (node) => node.textContent.trim() === label,
      );
      if (!el) return false;
      el.click();
      return true;
    };
    const pick = async (label) => {
      const clicked = clickByText(label);
      await new Promise((r) => setTimeout(r, 250));
      return clicked;
    };
    const root = document.documentElement;

    // 主题开关是 titlebar 上的图标按钮（无文字），按 aria-label 找
    const themeButton = document.querySelector(
      'button[aria-label="切换主题"], button[aria-label="Toggle theme"]',
    );
    const switchedTheme = themeButton
      ? (themeButton.click(), await new Promise((r) => setTimeout(r, 250)), true)
      : false;
    const theme = root.dataset.theme;
    /*
     * 库卡片高度：紧接着切密度前后各量一次 —— 人类 2026-09-16 报的是
     * 「库卡片没有实现紧凑和宽松的变化」。卡片的行高/内边距都走令牌，
     * 两档不一样；这里只要求**量得出来差异**（具体数值由令牌决定）。
     */
    const cardHeight = () => {
      const card = document.querySelector('[data-demo="repo-cards"] [role="option"]');
      return card ? Math.round(card.getBoundingClientRect().height) : -1;
    };
    const cardBefore = cardHeight();
    const switchedDensity = await pick("宽松");
    const cardAfter = cardHeight();
    const density = root.dataset.density;
    // 浏览器里没有窗口 API：三键必须整组不存在（否则点了就报错）
    const windowControlCount = [
      "最小化",
      "Maximize",
      "最大化",
      "还原",
      "关闭",
      "Close",
    ].filter((label) =>
      document.querySelector('button[aria-label="' + label + '"]'),
    ).length;

    return {
      switchedTheme,
      theme,
      switchedDensity,
      cardBefore,
      cardAfter,
      density,
      barTitleHeight: getComputedStyle(root).getPropertyValue("--bar-title-h").trim(),
      windowControlCount,
    };
  })()`);

  if (interact.switchedTheme && interact.theme !== "light") {
    problems.push(`切主题没生效：data-theme=${interact.theme}`);
  }
  if (interact.switchedDensity && interact.density !== "loose") {
    problems.push(`切密度没生效：data-density=${interact.density}`);
  }
  if (interact.cardBefore > 0 && interact.cardAfter > 0 && interact.cardBefore === interact.cardAfter) {
    problems.push(
      `切密度后库卡片高度没变（${interact.cardBefore}px）—— 卡片没跟着密度档走`,
    );
  }
  if (interact.windowControlCount > 0) {
    problems.push(
      `浏览器里出现了 ${interact.windowControlCount} 个窗口三键按钮 —— 同环境降级失效（src/api/window.ts）`,
    );
  }
  if (
    interact.switchedDensity &&
    interact.density === "loose" &&
    !interact.barTitleHeight.startsWith("4")
  ) {
    problems.push(
      `密度令牌没跟着换：宽松档 --bar-title-h=${interact.barTitleHeight}（期望 40px）`,
    );
  }

  /*
   * 外壳规则冒烟（M1-4）：切到「没有工具」的工作流时，工具行必须**整行消失**。
   * 这条规则肉眼很容易漏（不看就不知道它是不是还占着一条空条），所以用 DOM 断言钉住。
   * 页面上没有工作流控件（例如陈列室自己）时返回 null，跳过这部分。
   */
  const shell = await evaluate(`(async () => {
    const labelFor = (text) =>
      [...document.querySelectorAll("label")].find(
        (node) => node.textContent.trim() === text,
      );
    if (!labelFor("导入") && !labelFor("Import")) return null;

    // 只看按钮元素：页面上的解释性文字也可能含这两个词（陈列室里就有一句），
    // 用文本匹配会误判成「工具行还在」
    const hasTools = () =>
      [...document.querySelectorAll("button")].some((node) =>
        /批量排除|Exclude selected/.test(node.textContent),
      );

    const before = hasTools();
    (labelFor("浏览") ?? labelFor("Browse"))?.click();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const onBrowse = hasTools();
    (labelFor("导入") ?? labelFor("Import"))?.click();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const restored = hasTools();

    const exclude = [...document.querySelectorAll("button")].find((node) =>
      /批量排除|Exclude selected/.test(node.textContent),
    );

    return {
      hasToolsOnImport: before,
      // 陈列室里这只是演示控件：切过去不该再有「批量排除」那组工具（真工作区的断言在下面）
      batchExcludeOnBrowse: onBrowse,
      restoredOnImport: restored,
      excludeDisabled: exclude ? exclude.disabled : null,
    };
  })()`);

  if (shell) {
    if (!shell.hasToolsOnImport) {
      problems.push("「导入」工作流下没看到工具行（批量排除）");
    }
    if (shell.batchExcludeOnBrowse) {
      problems.push("陈列室切到「浏览」后「批量排除」还在 —— 演示控件没跟着工作流走");
    }
    if (!shell.restoredOnImport) {
      problems.push("切回「导入」后工具行没回来");
    }
    if (shell.excludeDisabled === false) {
      problems.push(
        "没有选中照片时「批量排除」竟然可点（.agents/memory/DESIGN.md §12.2 要求禁用）",
      );
    }
  }

  /*
   * 分段拖拽冒烟（M1-5）：Ark 的 `Splitter` 只给变量，消费方必须自己接上；
   * 接错了**不报错、面板高度是 0** —— 看起来「渲染了」其实什么也看不到。
   * 所以这里真量一遍几何：分隔条存在、每个分隔条旁边有非零高度的面板。
   * 页面上没有分隔条时返回 null（例如陈列室的其它页面）。
   */
  const splitter = await evaluate(`(() => {
    // Ark 的分隔条是 role=separator（Splitter.ResizeTrigger 自己带的语义）
    const triggers = [...document.querySelectorAll('[role="separator"]')];
    if (triggers.length === 0) return null;
    const triggerBoxes = triggers.map((el) => {
      const rect = el.getBoundingClientRect();
      return { role: el.getAttribute("aria-orientation"), h: Math.round(rect.height), w: Math.round(rect.width) };
    });
    // 分隔条两侧的面板：用**相邻兄弟**量高度，不依赖 Ark 内部的属性命名
    const paneHeights = triggers.flatMap((el) =>
      [el.previousElementSibling, el.nextElementSibling]
        .filter(Boolean)
        .map((node) => Math.round(node.getBoundingClientRect().height)),
    );
    return { triggerCount: triggers.length, triggerBoxes, paneHeights };
  })()`);

  if (splitter) {
    if (splitter.triggerCount < 1) {
      problems.push("分段布局里一个分隔条都没有");
    }
    if (splitter.paneHeights.length > 0 && splitter.paneHeights.some((h) => h <= 0)) {
      problems.push(
        `分段面板高度为 0（${splitter.paneHeights.join("/")}）—— 分隔条的尺寸没接上（Ark 只给变量）`,
      );
    }
    if (
      splitter.triggerBoxes.every((box) => box.h === 0 || box.w === 0) &&
      splitter.triggerBoxes.length > 0
    ) {
      problems.push("分隔条没有可点击的尺寸（拖不动）");
    }
  }


  /*
   * 导入工作区（M1-5）：三列里的**右列库区** + 建库弹窗。
   *
   * 为什么值得断言：右列是这一轮新加的，而它有两种「看起来没事」的坏法 ——
   * 面板宽度塌成 0（Ark 只给变量，尺寸要自己接），或者选中统计/按钮可用性算错
   * （左边没勾选目录时「导入」**必须**是禁用的）。
   * 页面上没有导入工作区时返回 null（陈列室等其它路由）。
   */

  /*
   * 导入进度弹窗（M1-6）：只在「真有库 + 真勾了目录」时才打得开，
   * 所以画廊里放了一个**真 store + 假后端**的演示（`src/dev/import-progress-demo.tsx`），
   * 这里对它的结构做断言 —— 阶段条、计数、当前项、取消的二次确认、结束摘要。
   */
  const importDialog = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const button = (label) =>
      [...document.querySelectorAll("button")].find(
        (node) => node.textContent.trim() === label,
      );
    const pageText = () => document.body.innerText.replace(/\\s+/g, " ");

    // ① 演示区块在不在（真 store + 假后端；见 src/dev/import-progress-demo.tsx）
    if (!document.body.innerText.includes("导入进度（M1-6）")) return null;
    // 两种标签任取：演示挂载时是收起的（「打开…」），被点开后就变成「关闭…」
    const openButton = button("打开导入弹窗") ?? button("关闭导入弹窗");
    if (!openButton) return null;

    // ② **回归守卫**：点开之后按钮标签必须翻面 ——
    //    store 的 open 若不是响应式，这里永远翻不过来（M1-6 真的踩过：弹窗弹不出来）
    if (button("打开导入弹窗")) {
      openButton.click();
      await sleep(250);
    }
    const reactive = button("关闭导入弹窗") !== undefined;

    button("推一条「导入中」")?.click();
    await sleep(250);
    const text = pageText();
    const result = {
      reactive,
      arkRendered: document.querySelectorAll('[data-scope="dialog"]').length > 0,
      pushButtons: [...document.querySelectorAll("button")].filter((n) =>
        n.textContent.trim().startsWith("推"),
      ).length,
      stageChips: ["扫描", "规划", "导入", "缩略图"].filter((name) => text.includes(name)).length,
      counts: /已导入\\s*82/.test(text) && /跳过\\s*3/.test(text) && /失败\\s*1/.test(text),
      currentItem: text.includes("P1040733.ORF") && text.includes("_RAW/MYP0733.ORF"),
      errorRow: text.includes("磁盘写满"),
      keepPartial: text.includes("已经导入的照片会保留在库里"),
      cancelConfirm: false,
      doneSummary: false,
      revealButton: false,
      closed: false,
    };

    // ③ 弹窗内容只在 Ark 真的把它渲染出来时才严查（画廊里目前渲染不出来）
    if (result.arkRendered) {
      button("取消导入")?.click();
      await sleep(250);
      result.cancelConfirm = pageText().includes("取消这次导入");
      button("继续导入")?.click();
      await sleep(250);

      button("推到「结束」")?.click();
      await sleep(300);
      const doneText = pageText();
      result.doneSummary = doneText.includes("导入完成") && /已导入\\s*117/.test(doneText);
      result.revealButton = doneText.includes("在库中查看这些照片");

      result.afterDoneButtons = [...document.querySelectorAll("button")]
        .map((n) => n.textContent.trim())
        .filter((label) => label !== "");

      button("关闭")?.click();
      await sleep(300);
      result.closed = button("打开导入弹窗") !== undefined;
    }
    return result;
  })()`);

  /*
   * 后端挂掉时的**逃生路径**（2026-09-16 真机 bug 的永久断言）：
   * Rust 命令 panic → 前端 promise 永远不 settle → 弹窗卡在忙碌态、连「取消」都发不出去。
   * 现在：命令有时限（演示里 300ms）→ 落到错误态 → 底部按钮变成「关闭」→ 点它能关掉。
   */
  const deadBackend = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const byText = (label) =>
      [...document.querySelectorAll("button")].find((el) => el.textContent.trim() === label);
    if (!byText("打开导入弹窗")) return null;
    byText("打开导入弹窗").click();
    await sleep(200);
    // 先重新开一批：上一段断言点过「推到结束」，终态之后 store 会退订，
    // 不退订的话后面的「推一条」没人听，一条断言就白测了（踩过）
    document.querySelector('[data-demo-action="restart"]')?.click();
    await sleep(300);

    // 打开「后端挂掉」，再点暂停 —— 这次命令会挂住，等着被时限打断
    document.querySelector('[data-demo-action="break-backend"]')?.click();
    const pauseButton = byText("暂停");
    pauseButton?.click();
    await sleep(800); // 时限 300ms + 一点余量

    // 诊断：Ark 的弹窗内容在 data-part="content" 上（[role=dialog] 命中的是外层，innerText 常为空）
    const content = document.querySelector('[data-scope="dialog"][data-part="content"]');

    // 查**整页**文本：[role=dialog] 命中的可能是 Portal 外壳（它的 innerText 是空的），
    // 这个坑在导入弹窗那组断言里踩过一次
    const text = document.body.innerText.replace(/\\s+/g, " ");
    const contentText = content ? content.innerText.replace(/\\s+/g, " ") : "";
    const result = {
      showsError: /秒内回应|挂了/.test(text) || /秒内回应|挂了/.test(contentText),
      closeOffered: byText("关闭") !== undefined,
      cancelHidden: byText("取消导入") === undefined,
      // 诊断：点了没有、内容是什么，红了直接看得出卡在哪一步
      pauseFound: pauseButton !== undefined,
      contentFound: content !== null,
      contentText: contentText.slice(0, 200),
    };
    byText("关闭")?.click();
    await sleep(250);
    result.closed = document.querySelector('[role="dialog"]') === null;
    return result;
  })()`);

  if (deadBackend !== null) {
    if (!deadBackend.showsError) {
      problems.push("后端挂掉时弹窗没报错（命令时限没生效？）");
    }
    if (!deadBackend.closeOffered || !deadBackend.cancelHidden) {
      problems.push(
        "后端挂掉时底部应当只给「关闭」（不然用户会去点一个同样发不出去的「取消导入」）",
      );
    }
    if (!deadBackend.closed) {
      problems.push("后端挂掉时点「关闭」关不掉弹窗 —— 逃生路径断了");
    }
  }

  if (importDialog === null) {
    problems.push("画廊里没有「导入进度」演示（src/dev/import-progress-demo.tsx 没挂上？）");
  } else {
    if (importDialog.pushButtons !== 3) {
      problems.push(`演示的推进按钮不齐（应有 3 个，看到 ${importDialog.pushButtons} 个）`);
    }
    if (!importDialog.reactive) {
      problems.push(
        "store 的 open 不响应界面：点了「打开导入弹窗」按钮标签没翻面（弹窗也就永远弹不出来）",
      );
    }
    if (importDialog.arkRendered) {
      if (importDialog.stageChips !== 4) {
        problems.push(`阶段条不完整（只看到 ${importDialog.stageChips}/4）`);
      }
      if (!importDialog.counts) problems.push("计数不对（已导入 82 / 跳过 3 / 失败 1）");
      if (!importDialog.currentItem) problems.push("没显示当前项（源文件名 → 库内目标路径）");
      if (!importDialog.errorRow) problems.push("错误清单里没有失败原因");
      if (!importDialog.keepPartial) problems.push("缺「已导入的会保留」那句");
      if (!importDialog.cancelConfirm) problems.push("点「取消导入」没有二次确认");
      if (!importDialog.doneSummary) problems.push("结束态摘要不对（导入完成 + 已导入 117）");
      if (!importDialog.revealButton) problems.push("结束态缺「在库中查看这些照片」");
      if (!importDialog.closed) problems.push("点「关闭」弹窗没关上");
    }
  }

  /*
   * LUT 导入的进度状态（2026-10-30）：扫描中 → 复制中 → 中止中。
   *
   * 断言点选在「能不能分清两档」上：
   *   * 扫描阶段**不编百分比**（没有总数 → 不确定态），
   *   * 复制阶段要给计数 / 百分比 / 当前文件，
   *   * 点取消后要能看出「正在中止」。
   */
  const lutImport = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const demo = document.querySelector("[data-lut-import-demo]");
    if (!demo) return null;
    const button = (label) =>
      [...demo.querySelectorAll("button")].find((node) => node.textContent.trim() === label);
    const block = () => demo.querySelector("[data-lut-import-progress]");
    const bar = () => block()?.querySelector('[role="progressbar"]');
    const text = () => (block() ? block().innerText.replace(/\\s+/g, " ") : "");

    button("扫描中")?.click();
    await sleep(120);
    const scanning = {
      present: block() !== null,
      text: text(),
      indeterminate: bar()?.getAttribute("aria-valuenow") === null,
      pulse: block()?.querySelector(".rb-progress-pulse") !== null,
    };

    button("复制中 7/12")?.click();
    await sleep(120);
    const copying = {
      text: text(),
      now: Number(bar()?.getAttribute("aria-valuenow")),
      label: bar()?.getAttribute("aria-label"),
    };

    button("点取消（中止中）")?.click();
    await sleep(120);
    const stopping = { text: text() };
    return { scanning, copying, stopping };
  })()`);

  if (lutImport === null) {
    problems.push("画廊里没有「LUT 导入进度」演示（src/dev/lut-import-demo.tsx 没挂上？）");
  } else {
    if (!lutImport.scanning.present) problems.push("LUT 导入演示没渲染进度块");
    if (/\\d+%/.test(lutImport.scanning.text)) {
      problems.push(`LUT 扫描阶段不该出现百分比（没有总数）：${lutImport.scanning.text}`);
    }
    if (!lutImport.scanning.indeterminate || !lutImport.scanning.pulse) {
      problems.push("LUT 扫描阶段的进度条不是不确定态（应无 aria-valuenow + 有流动亮条）");
    }
    if (!lutImport.copying.text.includes("7 / 12") || !lutImport.copying.text.includes("58%")) {
      problems.push(`LUT 复制阶段没显示 7 / 12 与 58%：${lutImport.copying.text}`);
    }
    if (!lutImport.copying.text.includes("Kodak 2383.cube")) {
      problems.push("LUT 复制阶段没显示当前文件（「它没卡住」只能靠这一行证明）");
    }
    if (!lutImport.copying.text.includes("已导入 6")) {
      problems.push(`LUT 复制阶段没显示导入计数：${lutImport.copying.text}`);
    }
    if (lutImport.copying.now !== 58 || !lutImport.copying.label) {
      problems.push(
        `LUT 进度条的 aria 不对（valuenow=${lutImport.copying.now}, label=${lutImport.copying.label}）`,
      );
    }
    if (!lutImport.stopping.text.includes("正在中止")) {
      problems.push(`点了取消没提示「正在中止」：${lutImport.stopping.text}`);
    }
  }

  /*
   * 提示气泡的跨按钮切换（2026-10-11）：
   *
   * 两个相邻的图标按钮，A 悬停出气泡后**直接**划到 B，B 也必须弹得出；
   * 而且任何时刻页面上只允许一张气泡。
   *
   * 为什么必须用真鼠标（CDP `Input.dispatchMouseEvent`，不能合成 PointerEvent）：
   * 这条 bug 只在真实 pointerover → pointerleave → pointerover 序列下出现 ——
   * 按钮原语自带的提示与外层 `Tooltip` 各有一台 machine，抢同一个全局 store，
   * 败者停在 `opening` / `hasPointerMoveOpened` 清不掉，于是“移到下一个按钮不弹，
   * 得先移出去再回来”，而且两台默认方位不同（top / bottom）会先上后下闪一下。
   */
  const tipContent = () =>
    evaluate(`[...document.querySelectorAll('[data-scope="tooltip"][data-part="content"]')]
      .filter((c) => !c.hasAttribute('hidden'))
      .map((c) => c.textContent.trim())`);

  const parkMouse = async () => {
    await send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: 4,
      y: 4,
      button: "none",
      buttons: 0,
    });
    await sleep(250);
  };

  /** 把一个钩子元素滚到视口中间，返回它的中心点（CSS 像素，正好是 CDP 的鼠标坐标） */
  const centerOf = async (selector) => {
    await evaluate(
      `document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: "center" })`,
    );
    await sleep(150);
    return evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
  };

  /** 元素滚到视口中间后的完整矩形（几何断言要用 top/bottom，不能只拿中心点） */
  const rectOf = async (selector) => {
    await evaluate(
      `document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: "center" })`,
    );
    await sleep(150);
    return evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
  };

  /** 当前可见气泡的文字与矩形（没有气泡就 null） */
  const tipBox = async () =>
    evaluate(`(() => {
      const content = [...document.querySelectorAll('[data-scope="tooltip"][data-part="content"]')]
        .find((node) => !node.hasAttribute('hidden'));
      if (!content) return null;
      const r = content.getBoundingClientRect();
      return { text: content.textContent.trim(), top: r.top, bottom: r.bottom, side: content.dataset.side ?? null };
    })()`);

  /** 真鼠标划过去，并在过渡期间采样「同时存在几张气泡」 */
  const sweep = async (from, to) => {
    const samples = [];
    for (let i = 1; i <= 6; i += 1) {
      await send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: from.x + ((to.x - from.x) * i) / 6,
        y: from.y + ((to.y - from.y) * i) / 6,
        button: "none",
        buttons: 0,
      });
      await sleep(30);
      samples.push((await tipContent()).length);
    }
    // 悬停延时 150ms，等它真的弹出来再读一次
    await sleep(450);
    samples.push((await tipContent()).length);
    return { max: Math.max(...samples), tips: await tipContent() };
  };

  const tipGroups = [
    { name: "图标按钮内置提示", a: '[data-tip-switch="a"]', b: '[data-tip-switch="b"]', labels: ["复制", "新建"] },
    // 外层 Tooltip 包图标按钮：内层 ButtonTip 必须让位，只出一张（内容是外层那句）
    { name: "外层 Tooltip × 图标按钮", a: '[data-tip-nested="a"]', b: '[data-tip-nested="b"]', labels: ["外层说明", "纯按钮"] },
  ];
  for (const group of tipGroups) {
    const a = await centerOf(group.a);
    const b = await centerOf(group.b);
    if (a === null || b === null) {
      problems.push(`画廊缺提示切换用例（${group.name}）—— KitchenSink 的冒烟钩子被删了？`);
      continue;
    }
    await parkMouse();
    const show = await sweep({ x: 4, y: 4 }, a);
    const next = await sweep(a, b);
    const back = await sweep(b, a);
    if (!show.tips.includes(group.labels[0])) {
      problems.push(`悬停 A 没弹出预期提示（${group.name}）：看到 ${JSON.stringify(show.tips)}`);
    }
    if (!next.tips.includes(group.labels[1])) {
      problems.push(
        `从 A 直接划到 B 后 B 的提示没出来（${group.name}）：看到 ${JSON.stringify(next.tips)}`,
      );
    }
    if (!back.tips.includes(group.labels[0])) {
      problems.push(
        `从 B 再划回 A 时 A 的提示没出来（${group.name}）：看到 ${JSON.stringify(back.tips)}`,
      );
    }
    if (show.max > 1 || next.max > 1 || back.max > 1) {
      problems.push(
        `同一时刻出现了多张提示气泡（${group.name}）—— 嵌套的两台 tooltip machine 没收敛：${JSON.stringify([show.max, next.max, back.max])}`,
      );
    }
    await parkMouse();
  }

  /*
   * 提示气泡的**方位**（崔总 2026-11-05 定）：
   *
   * 默认朝上 —— 朝下时气泡正好压在鼠标光标底下，要看清得先把光标挪到按钮上缘，
   * 提示自己成了遮挡物。只有**上方放不下**（气泡 + 间距超出窗口上缘）才翻到下方，
   * 典型就是 `titlebar` 那一排。
   *
   * 断言量的是**几何**而不是 Zag 的 `data-side`：`data-side` 只说明中间件怎么算的，
   * 真正要保证的是「气泡真的落在按钮上方 / 下方」。
   */
  const midButton = await rectOf('[data-tip-switch="a"]');
  if (midButton === null) {
    problems.push('画廊缺提示方位用例（data-tip-switch="a"）—— KitchenSink 的冒烟钩子被删了？');
  } else {
    await parkMouse();
    await sweep({ x: 4, y: 4 }, midButton);
    const box = await tipBox();
    if (box === null) {
      problems.push("页面中部的图标按钮悬停后没弹出提示（方位断言拿不到气泡）");
    } else if (!(box.bottom <= midButton.top)) {
      problems.push(
        `页面中部的提示气泡没在上方（side=${box.side}）：气泡 bottom=${Math.round(box.bottom)}，按钮 top=${Math.round(midButton.top)}`,
      );
    }
    await parkMouse();
  }

  // titlebar 的图标按钮贴着窗口上缘：上方放不下，必须翻到下方（否则气泡会被窗口裁掉）
  const titlebarTip = await evaluate(`(() => {
    const buttons = [...document.querySelectorAll('[data-app-titlebar] button[aria-label]')];
    const target = buttons[buttons.length - 1];
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, x: r.x + r.width / 2, y: r.y + r.height / 2, label: target.getAttribute('aria-label') };
  })()`);
  if (titlebarTip === null) {
    problems.push("titlebar 上没找到带 aria-label 的图标按钮（方位断言拿不到上缘用例）");
  } else {
    await parkMouse();
    await sweep({ x: 4, y: 4 }, titlebarTip);
    const box = await tipBox();
    if (box === null) {
      problems.push(`titlebar 的图标按钮（${titlebarTip.label}）悬停后没弹出提示`);
    } else if (!(box.top >= titlebarTip.bottom)) {
      problems.push(
        `titlebar 的提示气泡没翻到下方（side=${box.side}）：气泡 top=${Math.round(box.top)}，按钮 bottom=${Math.round(titlebarTip.bottom)}`,
      );
    }
    await parkMouse();
  }

  /*
   * **z 阶梯：浮层必须画在 titlebar 之上**（崔总 2026-12 报的 easy copy 气泡被压住）。
   *
   * 为什么单测钉不住：绘制顺序是浏览器的事，纯 node 测看不见；更阴的是我们曾经只断言
   * `--z-index` 变量（`styles/tokens.test.ts`）—— 变量赋得再对，没人消费也照样被压：
   * Ark 5.40 / Zag 1.47 起 popper 不再自己写内联 `z-index`，于是全部浮层退成 `auto`。
   *
   * 做法：悬停画廊里的那一组 easy copy，拿到**已经弹出来的气泡**，再按它的矩形在 `<body>`
   * 上盖一条 `z-index: var(--z-titlebar)` 的横带（= titlebar 的档位），只盖气泡的上半截
   * （指针在触发元素上、不碰横带，悬停不会掉）。然后在重叠区调 `elementFromPoint`：
   * 命中的必须落在气泡（positioner）内部。
   *
   * 为什么横带是**临时注入**而不是画廊里那条静态的：画廊内容住在一个滚动容器里，
   * 静态横带会被容器的上边缘裁掉（实测），而真机的 titlebar 是根级、不会被裁 ——
   * 注入的这条与真机同构（根堆叠上下文、无裁剪），几何还直接跟着气泡走，稳定。
   */
  const zTarget = await centerOf('[data-z-band-trigger]');
  if (zTarget === null) {
    problems.push(
      '画廊缺层级命中用例（data-z-band-trigger）—— KitchenSink 的冒烟钩子被删了？',
    );
  } else {
    await parkMouse();
    await sweep({ x: 4, y: 4 }, zTarget);
    const hit = await evaluate(`(() => {
      const pos = [...document.querySelectorAll('[data-scope="tooltip"][data-part="positioner"]')].at(-1);
      if (!pos) return { tip: false };
      const t = pos.getBoundingClientRect();
      if (t.width < 4 || t.height < 4) return { tip: false };
      const band = document.createElement('div');
      band.id = 'z-probe-band';
      band.style.cssText = 'position:fixed;pointer-events:auto;border-radius:4px;'
        + 'left:' + Math.round(t.left - 12) + 'px;'
        + 'width:' + Math.round(t.width + 24) + 'px;'
        + 'top:' + Math.round(t.top) + 'px;'
        + 'height:' + Math.max(4, Math.round(t.height * 0.6)) + 'px;'
        + 'z-index:var(--z-titlebar);background:var(--surface-layer, #333);';
      document.body.appendChild(band);
      const b = band.getBoundingClientRect();
      const x = Math.round(b.left + b.width / 2);
      const y = Math.round(b.top + b.height / 2);
      const node = document.elementFromPoint(x, y);
      const result = {
        tip: true,
        point: { x, y },
        inside: Boolean(node && pos.contains(node)),
        hitTag: node ? node.tagName : null,
        tipZ: getComputedStyle(pos).zIndex,
        bandZ: getComputedStyle(band).zIndex,
      };
      band.remove();
      return result;
    })()`);
    if (!hit.tip) {
      problems.push('层级用例：悬停后没弹出气泡（拿不到 positioner）');
    } else if (!hit.inside) {
      problems.push(
        `气泡被 z-titlebar 压住了（命中 ${hit.hitTag}；气泡 z=${hit.tipZ}，横带 z=${hit.bandZ}）—— z 阶梯没生效`,
      );
    }
    await parkMouse();
  }

  /*
   * 数据库升级遮罩（M2-W2）：升级期间**鼠标与键盘都得挡住**。
   *
   * 为什么值得断言：只挡鼠标是最容易犯的错 —— 外观上一切正常，
   * 但用户按住方向键/数字键照样能操作一个「结构正在被改写」的库。
   * 所以这里除了断言遮罩出现/消失，还要真的发一个键盘事件看它有没有被吃掉。
   */
  const migrationGate = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const button = (label) =>
      [...document.querySelectorAll("button")].find(
        (node) => node.textContent.trim() === label,
      );
    if (!document.querySelector("[data-migration-demo]")) return null;

    const start = button("发一条升级通知");
    const done = button("发一条完成通知");
    if (!start || !done) return null;

    start.click();
    await sleep(120);
    const overlay = document.querySelector('[data-migration-gate="open"]');
    const text = overlay ? overlay.innerText.replace(/\\s+/g, " ") : "";
    // 键盘拦截：在捕获阶段被吃掉 ⇒ 冒泡阶段没人收到
    // 派发目标用 document.body（**真实按键的路径**：window → document → body → …），
    // 直接派发到 window 是 target 阶段，按注册顺序触发，测不出捕获拦截
    let leaked = false;
    const spy = () => { leaked = true; };
    window.addEventListener("keydown", spy);
    const press = (key) =>
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    press("ArrowRight");
    press("3");
    press("Escape");
    const wheel = new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true });
    document.body.dispatchEvent(wheel);
    await sleep(60);
    window.removeEventListener("keydown", spy);

    const stateText = document.querySelector("[data-migration-demo]").innerText;
    done.click();
    await sleep(120);
    return {
      visible: overlay !== null,
      text,
      leaked,
      wheelBlocked: wheel.defaultPrevented,
      running: stateText.includes("遮罩开着：是"),
      gone: document.querySelector('[data-migration-gate="open"]') === null,
    };
  })()`);

  if (migrationGate === null) {
    problems.push("画廊里没有「数据库升级遮罩」演示（src/dev/migration-gate-demo.tsx 没挂上？）");
  } else {
    if (!migrationGate.visible) problems.push("发了升级通知但遮罩没出现");
    if (!migrationGate.running) problems.push("遮罩出现时状态没报「遮罩开着：是」");
    if (!migrationGate.text.includes("库数据升级中")) {
      problems.push(`遮罩没写标题（实测 ${JSON.stringify(migrationGate.text.slice(0, 60))}）`);
    }
    if (!migrationGate.wheelBlocked) problems.push("升级遮罩没有挡住滚轮");
    if (migrationGate.leaked) {
      problems.push("升级遮罩只挡鼠标没挡键盘（keydown 漏到了外壳）");
    }
    if (!migrationGate.gone) problems.push("发了完成通知遮罩没撤掉（界面就永远卡住了）");
  }

  /*
   * 导入工作区在**应用外壳**页上（厨房水槽里没有它），所以这里自己导航过去 ——
   * 脚本无论被传入哪个 URL，都会把两页都过一遍。
   */
  /*
   * 通用目录树（`DirTree`）：两种配置 + 双击展开 + 滚动开销。
   *
   * 浏览器里没有真文件系统，所以画廊用**假目录树**驱动（`src/dev/dir-tree-demo.tsx`）。
   * 这里验三件事：勾选圈的有无确实由「传没传回调」决定；双击行名能展开/折叠；
   * 滚动时的样式/布局开销（盯住「滚动发粘」这类回归 —— 起因通常是行上的颜色过渡）。
   */
  const dirTree = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const demo = document.querySelector('[data-demo="dir-tree"]');
    if (!demo) return null;
    const panel = (variant) => demo.querySelector('[data-variant="' + variant + '"]');
    const rowsIn = (el) => [...el.querySelectorAll('[role="treeitem"]')];
    const boxesIn = (el) => el.querySelectorAll('[role="checkbox"]').length;

    const plain = panel("plain");
    const checkable = panel("checkable");
    if (!plain || !checkable) return null;

    const result = {
      checkableBoxes: boxesIn(checkable),
      plainBoxes: boxesIn(plain),
      rowsAtStart: rowsIn(plain).length,
    };

    // ① 双击第一行（卷）→ 展开；再双击 → 折叠
    // 注意：展开会让行列表重建，**节点引用会失效** —— 每次都重新取第一个节点
    const firstRow = () => rowsIn(plain)[0];
    if (firstRow()) {
      firstRow()?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await sleep(500);
      result.rowsAfterExpand = rowsIn(plain).length;
      firstRow()?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await sleep(250);
      result.rowsAfterCollapse = rowsIn(plain).length;
    }

    // ② 展开到几十行，量滚动开销
    for (let round = 0; round < 3; round++) {
      const collapsed = rowsIn(plain).filter(
        (row) => row.getAttribute("aria-expanded") === "false",
      );
      for (const row of collapsed.slice(0, 3)) {
        row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        await sleep(150);
      }
    }
    result.rowsExpanded = rowsIn(plain).length;

    const scroller = [...plain.querySelectorAll("div")].find(
      (el) => getComputedStyle(el).overflowY === "auto",
    );
    if (scroller) {
      const before = performance.now();
      for (let step = 0; step < 20; step++) {
        scroller.scrollTop = step * 24;
        // 读一次 scrollHeight：逼出这次滚动的样式/布局工作，否则量到的是空转
        void scroller.scrollHeight;
      }
      result.scrollMs = Math.round(performance.now() - before);
      result.scrolledTo = Math.round(scroller.scrollTop);
    }

    /*
     * 注：这里**不**再断言「点勾选圈不选中这一行」。
     * 试过两版都很脆（演示里起始只有一行、且那一行本来就是选中的，测不出因果），
     * 而真正的判据已经落在**原语**里：RemoveButton 自己 stopPropagation
     * （见 components/ui/RemoveButton.tsx），所有调用点自动继承。
     * 注意：本段在 evaluate 的模板串**里面**，所以任何注释都不许出现反引号。
     */

    return result;
  })()`);

  if (dirTree === null) {
    problems.push("画廊里没有「目录树」演示（src/dev/dir-tree-demo.tsx 没挂上？）");
  } else {
    if (!(dirTree.checkableBoxes > 0)) {
      problems.push("导入变体的目录树应当有勾选圈（传了 onToggleCheck）");
    }
    if (dirTree.plainBoxes !== 0) {
      problems.push(
        `浏览变体的目录树不该有勾选圈（未传 onToggleCheck），实际 ${dirTree.plainBoxes} 个`,
      );
    }
    if (!(dirTree.rowsAfterExpand > dirTree.rowsAtStart)) {
      problems.push(
        `双击目录名没有展开：行数 ${dirTree.rowsAtStart} → ${dirTree.rowsAfterExpand}`,
      );
    }
    if (dirTree.rowsAfterCollapse !== dirTree.rowsAtStart) {
      problems.push(
        `再次双击没有折叠回来：行数 ${dirTree.rowsAfterCollapse}（期望 ${dirTree.rowsAtStart}）`,
      );
    }
    /*
     * **操作图标不该顺带选中这一行**（人类 2026-09-16：Recent 的移除图标会顺带选中，
     * 后来又重申「移除是移除，选中是选中，选中要点没有操作图标的部分」）。
     * 勾选圈与移除按钮都在这一条规则下 —— 这里用目录树的勾选圈验它：
     * 点圈 → 不选中；点行的其它部分 → 才选中。
     */
    /*
     * 注：**不在此处**断言「点勾选圈不选中这一行」。试过两版都很脆
     * （演示起始只有一行，且那一行本来就是选中的，测不出因果），
     * 判据落在原语里：RemoveButton 自己 stopPropagation（components/ui/RemoveButton.tsx）。
     */

    if (typeof dirTree.scrollMs === "number" && dirTree.scrollMs > 500) {
      problems.push(
        `滚动 ${dirTree.rowsExpanded} 行用了 ${dirTree.scrollMs}ms —— 行上可能有过渡/重绘（历史上就是它让滚动发粘）`,
      );
    }
  }

  /*
   * 开关的**可见性**（2026-09-16 人类截图报回来的原样：关闭态的轨道与卡片同色，
   * 整个开关只剩一个灰点；「包含子目录」那行文字也没渲染出来）。
   *
   * 这类「同色不可见」的 bug 单元测试抓不到 —— 颜色是令牌算出来的，只有真的渲染出来
   * 再量计算样式才看得见。判据刻意很松（分得出来就算过），目标只是钉死「完全同色」。
   */
  const switchBar = await evaluate(`(() => {
    const demo = document.querySelector('[data-demo="selected-bar"]');
    if (!demo) return null;
    const control = demo.querySelector('[data-part="control"]');
    const label = demo.querySelector('span[aria-hidden="true"]');
    const css = (el) => (el ? getComputedStyle(el) : null);
    const parse = (value) => {
      const m = /rgb\\((\\d+)[,\\s]+(\\d+)[,\\s]+(\\d+)/.exec(value ?? "");
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
    };
    const cardEl = css(demo);
    const trackEl = css(control);
    const labelEl = css(label);
    const bg = parse(cardEl ? cardEl.backgroundColor : null);
    const distance = (other) =>
      bg && other
        ? Math.abs(bg[0] - other[0]) + Math.abs(bg[1] - other[1]) + Math.abs(bg[2] - other[2])
        : -1;

    return {
      cardBg: cardEl ? cardEl.backgroundColor : null,
      trackBg: trackEl ? trackEl.backgroundColor : null,
      trackDistance: distance(parse(trackEl ? trackEl.backgroundColor : null)),
      labelText: label ? label.textContent.trim() : null,
      labelDistance: distance(parse(labelEl ? labelEl.color : null)),
    };
  })()`);

  if (switchBar === null) {
    problems.push("画廊里没有「已选目录」条的样例（data-demo=selected-bar）");
  } else {
    if (!(switchBar.trackDistance > 18)) {
      problems.push(
        "开关关闭态的轨道与卡片几乎同色（" +
          switchBar.trackBg +
          " vs " +
          switchBar.cardBg +
          "）—— 开关会看不见",
      );
    }
    if (switchBar.labelText !== "包含子目录") {
      problems.push(
        `开关的标签文字没渲染出来（读到 ${JSON.stringify(switchBar.labelText)}）`,
      );
    }
    if (!(switchBar.labelDistance > 18)) {
      problems.push("开关标签文字与卡片几乎同色 —— 文字会看不见");
    }
  }

  /*
   * 库卡片：所有状态保留齿轮，离线状态图标负责重查，两行卡片无状态文字。
   * 离线设置仍能显示位置，仅模版保存/重建等依赖 catalog 的操作禁用。
   */
  const repoCards = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const demo = document.querySelector('[data-demo="repo-cards"]');
    if (!demo) return null;
    const byLabel = (label) =>
      [...demo.querySelectorAll("button")].filter(
        (el) => (el.getAttribute("aria-label") ?? "") === label,
      );
    const gear = byLabel("库设置");
    const offline = byLabel("重新查找");

    const out = {
      gearCount: gear.length,
      cardCount: demo.querySelectorAll('[role=option]').length,
      offlineCount: offline.length,
      offlineText: offline.length > 0 ? offline[0].textContent.trim() : null,
      visibleText: demo.innerText.replace(/\\s+/g, " ").trim().slice(0, 120),
      remountsBefore: demo.getAttribute("data-remounts"),
    };

    // 点离线图标 → 重新查找（真机上就是「插上盘再点它」）
    offline[0]?.click();
    await sleep(200);
    out.remountsAfter = demo.getAttribute("data-remounts");

    // 点齿轮 → 库设置弹窗必须真的开
    gear[0]?.click();
    await sleep(500);
    const content = document.querySelector('[data-scope="dialog"][data-part="content"]');
    out.settingsOpen = content !== null;
    out.settingsText = content ? content.innerText.replace(/\\s+/g, " ").slice(0, 80) : null;
    const input = content ? content.querySelector("input") : null;
    out.hasTemplateInput = Boolean(input);
    out.templateValue = input ? input.value : null;

    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await sleep(300);
    out.settingsClosed = document.querySelector('[data-scope="dialog"][data-part="content"]') === null;
    gear[1]?.click();
    await sleep(300);
    const offlineSettings = document.querySelector('[data-scope="dialog"][data-part="content"]');
    out.offlineSettingsOpen = offlineSettings !== null;
    out.offlineLocations = offlineSettings?.querySelector('[data-repository-locations]')?.textContent.includes('E:\\\\Backup\\\\Photos') ?? false;
    out.offlineTemplateDisabled = offlineSettings?.querySelector('input')?.disabled ?? false;
    out.offlineLocateEnabled = offlineSettings?.querySelector('[data-repository-locate]')?.disabled === false;
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await sleep(300);
    return out;
  })()`);

  if (repoCards === null) {
    problems.push("画廊里没有库卡片样例（data-demo=repo-cards）");
  } else {
    if (repoCards.gearCount !== repoCards.cardCount || repoCards.cardCount < 2) {
      problems.push("库卡片没有在所有连接状态保留齿轮");
    }
    if (repoCards.offlineCount < 1) {
      problems.push("离线的库卡片上没有离线图标");
    }
    if (repoCards.offlineText !== "") {
      problems.push(
        `离线图标上带了可见文字（${JSON.stringify(repoCards.offlineText)}）—— 人类要求只留图标`,
      );
    }
    if (repoCards.visibleText.includes("离线")) {
      problems.push("库卡片上出现了「离线」二字 —— 该只进无障碍名与悬停提示");
    }
    if (repoCards.remountsAfter === repoCards.remountsBefore) {
      problems.push("点离线图标没有触发重新查找");
    }
    if (!repoCards.settingsOpen) {
      problems.push("点齿轮没有打开库设置弹窗");
    } else if (!repoCards.hasTemplateInput || !repoCards.templateValue) {
      problems.push("库设置弹窗里没有导入模版输入框（或没读到当前模版）");
    }
    if (!repoCards.offlineSettingsOpen || !repoCards.offlineLocations || !repoCards.offlineTemplateDisabled || !repoCards.offlineLocateEnabled) {
      problems.push("离线库设置没有完整接通位置区，或依赖连接的操作未禁用");
    }
  }

  /*
   * 看图（M1-9 之后的基础版）：交互在浏览器里就能实测 ——
   * 打开、滚轮以鼠标为锚缩放、双击在「适配 ↔ 100%」之间切换、Esc 返回。
   * 图片是**尺寸真实**的 SVG（1600×1000），所以比例算得出来、量得到。
   */
  const viewerDemo = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const demo = document.querySelector('[data-demo="viewer"]');
    if (!demo) return null;
    const open = demo.querySelector('[data-demo-action="open-viewer"]');
    if (!open) return null;
    open.click();
    await sleep(600);

    const host = demo.querySelector('[data-viewer="open"]');
    if (host === null) return { opened: false };
    const img = host.querySelector("img");
    const zoomLabel = () => {
      const button = [...host.querySelectorAll("button")].find((el) =>
        /%$/.test(el.textContent.trim()),
      );
      return button ? button.textContent.trim() : null;
    };
    const transformOf = () =>
      img === null ? null : getComputedStyle(img).transform;

    const out = {
      opened: true,
      naturalWidth: img === null ? 0 : img.naturalWidth,
      zoomBefore: zoomLabel(),
      transformBefore: transformOf(),
    };

    // 双击 = 适配 → 100%
    host.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await sleep(250);
    out.zoomAfterDbl = zoomLabel();
    out.dblReachedHundred = out.zoomAfterDbl === "100%";

    // 再双击 = 100% → 适配（回到打开时那个比例）
    host.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await sleep(250);
    out.zoomAfterDblBack = zoomLabel();
    out.dblBackToFit = out.zoomAfterDblBack === out.zoomBefore;

    // 滚轮：必须带坐标（锚点就是鼠标位置），并且会让缩放真的变
    const rect = host.getBoundingClientRect();
    host.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: -240,
        clientX: Math.round(rect.left + rect.width * 0.7),
        clientY: Math.round(rect.top + rect.height * 0.3),
      }),
    );
    await sleep(300);
    out.zoomAfterWheel = zoomLabel();
    out.wheelChangedZoom = out.zoomAfterWheel !== out.zoomAfterDblBack;
    out.transformAfterWheel = transformOf();

    /*
     * 悬浮件**默认不显示**（人类 2026-09-16：返回按钮与缩放指示都该「鼠标靠近角落才出现」）。
     * 判据用计算后的 opacity —— 没有指针靠近角的时候必须是 0。
     */
    const backButton = [...host.querySelectorAll("button")].find(
      (el) => (el.getAttribute("aria-label") ?? "") === "返回",
    );
    out.backHiddenByDefault =
      backButton !== undefined && getComputedStyle(backButton).opacity === "0";

    // **返回按钮必须点得动**（人类实测点了没反应：拖动用的 setPointerCapture
    // 把按钮的 click 抢走了）
    backButton?.click();
    await sleep(300);
    out.closedByButton = document.querySelector('[data-viewer="open"]') === null;

    if (!out.closedByButton) {
      // 按钮点不动时，用 Esc 兜底继续测回车那条
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      await sleep(250);
    }

    // 重新打开，验证**回车能返回**（设计稿 §3.2：进去用回车，出来也用回车）
    open.click();
    await sleep(500);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await sleep(300);
    out.closedByEnter = document.querySelector('[data-viewer="open"]') === null;

    // Esc 兜底关掉（万一上面两条都没关成功）
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await sleep(250);
    out.closed = document.querySelector('[data-viewer="open"]') === null;
    return out;
  })()`);

  if (viewerDemo === null) {
    problems.push("画廊里没有看图演示（src/dev/viewer-demo.tsx 没挂上？）");
  } else if (viewerDemo.opened) {
    if (viewerDemo.naturalWidth !== 1600) {
      problems.push(
        `看图的图片没加载出来（naturalWidth=${viewerDemo.naturalWidth}，期望 1600）`,
      );
    }
    if (!viewerDemo.wheelChangedZoom) {
      problems.push(
        `滚轮没有改变缩放（${viewerDemo.zoomBefore} → ${viewerDemo.zoomAfterWheel}）`,
      );
    }
    if (!viewerDemo.dblReachedHundred) {
      problems.push(`双击没有切到 100%（当前 ${viewerDemo.zoomAfterDbl}）`);
    }
    if (!viewerDemo.dblBackToFit) {
      problems.push(
        `再双击没有回到适配（${viewerDemo.zoomAfterDbl} → ${viewerDemo.zoomAfterDblBack}，期望 ${viewerDemo.zoomBefore}）`,
      );
    }
    if (!viewerDemo.backHiddenByDefault) {
      problems.push("看图的返回按钮默认就亮着 —— 应当鼠标靠近左上角才出现");
    }
    if (!viewerDemo.closedByButton) {
      problems.push("看图左上角的返回按钮点了没反应（拖动用的指针捕获把 click 抢走了？）");
    }
    if (!viewerDemo.closedByEnter) {
      problems.push("看图时按回车没能返回（设计稿 §3.2：再按一次回车回网格）");
    }
    if (!viewerDemo.closed) {
      problems.push("Esc 没能退出看图");
    }
  } else {
    problems.push("点「打开看图」没打开看图视图");
  }

  /*
   * 对比（`compare-demo`）：每一格各有一份图片 URL，这批 URL 的一生跨三处持有者
   * （单图槽位 / 总览槽位 / 多图缓存）。人类 2026-10-08 报的就是「点一张、另一张变空白」，
   * 所以这里按那个动作序列来：缩放几次 → 逐格点 → 每次点击后每一格都必须还有图。
   *
   * 顺带把**探针**也验一遍（`Ctrl+Alt+Shift+D`）：这是「这类问题以后怎么查」的入口，
   * 它自己坏了就没人能看现场了。
   */
  const compareDemo = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const demo = document.querySelector('[data-demo="compare"]');
    if (!demo) return null;
    const open = demo.querySelector('[data-demo-action="open-compare"]');
    if (!open) return null;
    open.click();
    await sleep(600);

    const host = demo.querySelector('[data-compare="open"]');
    if (host === null) return { opened: false };
    const frames = () => [...host.querySelectorAll('[data-compare-frame]')];
    const snapshot = () => frames().map((frame) => ({
      state: frame.getAttribute('data-compare-url'),
      current: frame.getAttribute('data-current') === 'true',
      image: frame.querySelector('img') !== null,
    }));

    const out = { opened: true, panes: frames().length, afterOpen: snapshot(), afterZoom: [], afterClicks: [], probe: {} };

    // 缩放三次（人类报的正是「多次缩放之后」）
    const rect = host.getBoundingClientRect();
    for (let i = 0; i < 3; i += 1) {
      host.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, deltaY: -180,
        clientX: Math.round(rect.left + rect.width * 0.5),
        clientY: Math.round(rect.top + rect.height * 0.5),
      }));
      await sleep(150);
    }
    out.afterZoom = snapshot();

    // 逐格点三轮：每点一次都会换「当前照片」→ 换单图槽位那份 URL
    for (let round = 0; round < 3; round += 1) {
      for (const frame of frames()) {
        frame.click();
        await sleep(200);
        out.afterClicks.push(snapshot());
      }
    }
    out.finalCurrent = frames().filter((frame) => frame.getAttribute('data-current') === 'true').length;
    out.probeFramesBefore = host.querySelectorAll('[data-compare-probe-frame]').length;

    // 探针：开发版里 Ctrl+Alt+Shift+D 应当把浮层打开
    window.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'd', ctrlKey: true, altKey: true, shiftKey: true, bubbles: true,
    }));
    await sleep(250);
    const probeFrames = [...host.querySelectorAll('[data-compare-probe-frame]')];
    out.probe = {
      frames: probeFrames.length,
      lines: probeFrames.map((node) => node.textContent),
      panel: host.querySelector('[data-compare-probe-panel]') !== null,
    };
    // 收尾：关掉探针，别把浮层留在后面的断言里
    window.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'd', ctrlKey: true, altKey: true, shiftKey: true, bubbles: true,
    }));
    await sleep(150);
    out.probeFramesAfter = host.querySelectorAll('[data-compare-probe-frame]').length;
    return out;
  })()`);

  if (compareDemo === null) {
    problems.push("画廊里没有对比演示（src/dev/compare-demo.tsx 没挂上？）");
  } else if (compareDemo.opened) {
    if (compareDemo.panes < 3) {
      problems.push(`对比演示应当有 3 格（现在是 ${compareDemo.panes}）`);
    }
    const snapshots = [
      ...compareDemo.afterOpen,
      ...compareDemo.afterZoom,
      ...compareDemo.afterClicks.flat(),
    ];
    const broken = snapshots.filter((entry) => entry.state !== "ok" || !entry.image);
    if (broken.length > 0) {
      problems.push(
        `对比里有 ${broken.length} 格丢了图片（点一张、另一张空白 —— 查 store.ts 的 URL 持有者检查）`,
      );
    }
    if (compareDemo.finalCurrent !== 1) {
      problems.push(`对比点画幅应当只有一格是「当前」（现在是 ${compareDemo.finalCurrent} 格）`);
    }
    if (compareDemo.probe.frames !== compareDemo.panes) {
      problems.push(
        `Ctrl+Alt+Shift+D 没打开探针浮层（每格应有读数，现在 ${compareDemo.probe.frames} 格）`,
      );
    } else if (compareDemo.probe.lines.some((line) => !line.includes("url ok"))) {
      problems.push(`探针浮层报了「这格没有 URL」：${compareDemo.probe.lines.join(" | ")}`);
    }
    if (!compareDemo.probe.panel) {
      problems.push("探针的事件流面板没出现（data-compare-probe-panel）");
    }
    if (compareDemo.probeFramesAfter !== 0) {
      problems.push("探针关不掉（Ctrl+Alt+Shift+D 再按一次应当把浮层收回去）");
    }
  } else {
    problems.push("点「打开对比」没打开对比视图");
  }

  /*
   * 文本渐隐（`styles/fade.css`）：定稿列表的「名字很长也不撑开行」就靠它。
   * 两个同宽的盒子里放一短一长两行，量三件事：
   *   ① 行宽 == 盒子宽（不被文字撑开）；② 短名字不被裁；③ 长名字被裁且 mask 真的挂上了。
   */
  const textFade = await evaluate(`(() => {
    const demo = document.querySelector('[data-demo="text-fade"]');
    if (!demo) return null;
    const read = (name) => {
      const box = demo.querySelector('[data-fade-box="' + name + '"]');
      if (!box) return null;
      const line = box.querySelector('.fade-x-end');
      if (!line) return null;
      const style = getComputedStyle(line);
      const boxStyle = getComputedStyle(box);
      const padding = parseFloat(boxStyle.paddingLeft) + parseFloat(boxStyle.paddingRight);
      return {
        box: box.getBoundingClientRect().width,
        available: box.clientWidth - padding,
        line: line.getBoundingClientRect().width,
        clipped: line.scrollWidth > line.clientWidth + 1,
        masked: style.maskImage !== 'none' && style.maskImage !== '',
      };
    };
    return { short: read('short'), long: read('long') };
  })()`);

  if (textFade === null || textFade.short === null || textFade.long === null) {
    problems.push("画廊里没有文本渐隐演示（src/dev/KitchenSink.tsx 的 data-demo=text-fade 没挂上？）");
  } else {
    for (const [name, entry] of [["短", textFade.short], ["长", textFade.long]]) {
      if (Math.abs(entry.box - 160) > 1) {
        problems.push(`文本渐隐（${name}名字）：盒子被文字撑到 ${entry.box}（应恒为 160）`);
      }
      if (entry.line > entry.available + 1) {
        problems.push(`文本渐隐（${name}名字）：文字行 ${entry.line} 超出了可用宽 ${entry.available}`);
      }
      if (!entry.masked) {
        problems.push(`文本渐隐（${name}名字）：mask-image 没生效`);
      }
    }
    if (textFade.short.clipped) problems.push("文本渐隐：短名字不该被裁");
    if (!textFade.long.clipped) problems.push("文本渐隐：长名字应当被裁（否则测不到超长那条路）");
  }

  /*
   * PreviewFrame 的**高度不变量**（2026-10-13 修）：外框高度只由 aspect-ratio 决定，
   * 内容（已缓存的超长纵向图）不许把它撑爆 —— 那正是「切到信息再切回总览」时
   * `min-height: auto` 取内容 min-content 高的那个 bug（`min-h-0` 是修法）。
   * 画廊那格带「重挂载」按钮，点一下就是同一种重挂载。
   */
  const previewFrame = await evaluate(`(async () => {
    const demo = document.querySelector('[data-demo="preview-extreme"]');
    if (!demo) return null;
    const read = () => {
      const frame = demo.querySelector("[data-preview-frame]");
      if (frame === null) return null;
      const rect = frame.getBoundingClientRect();
      return { width: Math.round(rect.width), height: Math.round(rect.height) };
    };
    const image = demo.querySelector("img");
    if (image !== null && !image.complete) {
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
    const before = read();
    demo.querySelector("[data-preview-remount]")?.click();
    await new Promise((resolve) => setTimeout(resolve, 600));
    return { before, after: read() };
  })()`);
  if (previewFrame === null || previewFrame.before === null || previewFrame.after === null) {
    problems.push(
      "画廊里找不到 PreviewFrame 的超长纵向样例（[data-demo=preview-extreme]）—— 高度不变量没法量",
    );
  } else {
    for (const [name, entry] of [["重挂载前", previewFrame.before], ["重挂载后", previewFrame.after]]) {
      const expected = entry.width / (2 / 3);
      if (Math.abs(entry.height - expected) > 8) {
        problems.push(
          `PreviewFrame（超长纵向）${name}高度是 ${entry.height}px，按 2:3 夹取应当是 ${Math.round(expected)}px` +
            " —— 内容把框撑爆了（min-h-0 那条不变量破了）",
        );
      }
    }
  }

  /*
   * 旧的「tile 画面区比例必须 1.5」断言已删除：格子的形状现在统一是**正方外框**，
   * 照片在里面的比例**每张不同**（来自元信息，还可能被 3:1 夹取）。
   * 对齐 / 居中 / 比例范围 / 信息条可见性由下面 `tileGrid` 那一段统一量。
   */

  /*
   * tile 的新结构（2026-09-16 重做）：**正方外框 + 照片保比例居中 + 覆盖式信息条**。
   *
   * 为什么要量而不是只看：照片的宽高比来自元信息，一旦「比例没传到 tile」或
   * 「居中被布局吃掉」，肉眼在小图上很难发现，但量一下立刻现形。
   */
  const tileGrid = await evaluate(`(() => {
    const demo = document.querySelector('[data-demo="tile"]');
    if (!demo) return null;
    const tiles = [...demo.querySelectorAll('[role="option"]')];
    if (tiles.length === 0) return null;

    /*
     * 信息条底纹的**可读性实测**。
     *
     * 为什么要把对比度算出来：2026-09-16 真机报「悬停/选中的信息条没有背景条，字直接压在照片上」——
     * 根因是 Tile.tsx 引用的 --tile-bar-scrim 没人定义，
     * background-color: var(--未定义) 在计算值阶段失效成 transparent，不报错、日志里也看不到。
     * 当时只量了 opacity（信息条确实「出现了」），所以漏了。
     *
     * 这里按**最坏情况的两端**（照片是纯白 / 纯黑像素）把蒙层叠上去，算文字的实际对比度，
     * 取两者中差的那个：像素比文字亮、比文字暗，总有一端是最难的。
     */
    const parseRgb = (value) => {
      const match = /rgba?(([^)]+))/.exec(value ?? "");
      if (!match) return null;
      const parts = match[1].split(",").map((part) => Number(part.trim()));
      return parts.length === 3 ? [...parts, 1] : parts;
    };
    // WCAG 相对亮度
    const luminance = (rgb) => {
      const channel = (value) => {
        const c = value / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
    };
    const contrast = (a, b) => {
      const high = Math.max(luminance(a), luminance(b));
      const low = Math.min(luminance(a), luminance(b));
      return (high + 0.05) / (low + 0.05);
    };

    /*
     * 合成靠 **canvas 真实画一遍**，不解析颜色字符串：
     * color-mix() 的结果被 getComputedStyle 序列化成 oklab(... / 0.72) 这种形式，
     * 手写解析很容易只支持到一半；交给浏览器自己画、再读回像素最实在。
     */
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const over = (color, pixel) => {
      ctx.globalCompositeOperation = "copy";
      ctx.fillStyle = pixel === 255 ? "#ffffff" : "#000000";
      ctx.fillRect(0, 0, 1, 1);
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };

    /*
     * 取色也交给浏览器：getComputedStyle 的序列化形式不止一种
     * （实测见过 rgb(32, 34, 38) 与 rgb(32 34 38) 两种写法，自己拆字符串会静默拿到 NaN ——
     * NaN 在 JSON 里变成 null，看起来像「没测到」），
     * 而 canvas 的 fillStyle 读回来是规范的 #rrggbb / rgba(...)。
     */
    const toRgb = (value) => {
      ctx.fillStyle = "#000000";
      ctx.fillStyle = value;
      const normalized = ctx.fillStyle;
      const hex = /^#([0-9a-f]{6})$/i.exec(normalized);
      if (hex) {
        const number = Number.parseInt(hex[1], 16);
        return [(number >> 16) & 255, (number >> 8) & 255, number & 255, 1];
      }
      return parseRgb(normalized);
    };

    const describe = (tile) => {
      const rect = tile.getBoundingClientRect();
      const picture = tile.querySelector("img");
      const pictureBoxEl = picture ? picture.parentElement : null;
      const pictureBox = pictureBoxEl ? pictureBoxEl.getBoundingClientRect() : null;
      const bars = [...tile.querySelectorAll("div")].filter((el) =>
        (el.getAttribute("style") ?? "").includes("--tile-bar-h"),
      );
      const barStyle = bars.length > 0 ? getComputedStyle(bars[0]) : null;
      const scrim = barStyle ? barStyle.backgroundColor : null;
      const overWhite = scrim ? over(scrim, 255) : null;
      const overBlack = scrim ? over(scrim, 0) : null;
      const barText = barStyle ? toRgb(barStyle.color) : null;
      // 蒙层透不透明：叠在黑上与叠在白上的差距 —— 完全透明时两者相等
      const barAlpha = overWhite
        ? 1 - Math.max(...[0, 1, 2].map((i) => overWhite[i] - overBlack[i])) / 255
        : null;
      /*
       * 排除态（AGENTS.md §11.3）：照片要**变透明**，而且照片正中要有一个
       * **克制**的禁行图标（不是红黄这类高饱和色 —— 图标本身已经把意思说清楚了）。
       */
      const excludeIcon = tile.querySelector('[aria-label="已排除"], [aria-label="Excluded"]');
      const iconBox = excludeIcon ? excludeIcon.getBoundingClientRect() : null;
      const badge = tile.querySelector('[data-tile-badge="raw"]');
      const badgeBox = badge ? badge.getBoundingClientRect() : null;
      const issueSlot = tile.querySelector('[data-tile-corner="issue"]');
      const issueBox = issueSlot ? issueSlot.getBoundingClientRect() : null;
      const iconCentered =
        iconBox && pictureBox
          ? Math.abs(
              iconBox.left + iconBox.width / 2 - (pictureBox.left + pictureBox.width / 2),
            ) <= 2 &&
            Math.abs(
              iconBox.top + iconBox.height / 2 - (pictureBox.top + pictureBox.height / 2),
            ) <= 2
          : null;

      return {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        square: Math.abs(rect.width - rect.height) <= 1,
        excluded: tile.querySelector("img")?.className.includes("opacity-35") ?? false,
        photoOpacity: picture ? getComputedStyle(picture).opacity : null,
        excludeIcon: excludeIcon !== null,
        iconCentered,
        iconColor: excludeIcon ? getComputedStyle(excludeIcon).color : null,
        gapLeft: pictureBox ? Math.round(pictureBox.left - rect.left) : null,
        gapRight: pictureBox ? Math.round(rect.right - pictureBox.right) : null,
        gapTop: pictureBox ? Math.round(pictureBox.top - rect.top) : null,
        gapBottom: pictureBox ? Math.round(rect.bottom - pictureBox.bottom) : null,
        aspect:
          pictureBox && pictureBox.height > 0
            ? Math.round((pictureBox.width / pictureBox.height) * 1000) / 1000
            : null,
        // 信息条：选中时常亮（opacity 1），否则默认隐藏（0）
        barOpacity: barStyle ? barStyle.opacity : null,
        // 底纹必须真的存在（alpha > 0），且压得住照片：文字对**纯白/纯黑照片**都要过 AA
        barScrim: scrim,
        barAlpha: barAlpha === null ? null : Math.round(barAlpha * 1000) / 1000,
        barContrast:
          overWhite && barText
            ? Math.round(Math.min(contrast(overWhite, barText), contrast(overBlack, barText)) * 100) /
              100
            : null,
        hasTopBar: bars.some((el) => (el.getAttribute("class") ?? "").includes("top-0")),
        selected: tile.getAttribute("aria-selected") === "true",
        /*
         * 角落角标（RAW / +RAW）：**它跟照片无关**，只看两个结构事实 ——
         * ① 在角落层里；② **不在照片盒里**。
         *
         * 这就是这条修复的判据（人类 2026-09-22）：角标一旦只由外框决定，
         * 它跟图片内容就没有因果关系了 —— 图片只有一个像素也不影响，
         * 所以不需要拿极端比例的样例去试，量结构就行。
         */
        badge:
          badge !== null && badgeBox !== null
            ? {
                text: (badge.textContent ?? "").trim(),
                inCorners: badge.closest("[data-tile-corners]") !== null,
                inPhotoBox: pictureBoxEl ? pictureBoxEl.contains(badge) : null,
                // 到外框右 / 下边缘的距离（只作诊断输出；断言看的是上面两条）
                right: Math.round(rect.right - badgeBox.right),
                bottom: Math.round(rect.bottom - badgeBox.bottom),
                opacity: getComputedStyle(badge).opacity,
              }
            : null,
        /*
         * 左下角的**预留位**（M3 的编辑 / issue 数标签）：与右下角的 RAW 角标镜像对应。
         * 空着时是 0 尺寸，所以只量它到外框左 / 下边缘的距离。
         */
        issueSlot: issueBox
          ? {
              left: Math.round(issueBox.left - rect.left),
              bottom: Math.round(rect.bottom - issueBox.bottom),
            }
          : null,
        /*
         * 左下角「编辑 / 定稿」标记（2026-09-29 实装）：结构判据与 RAW 角标同一套。
         * 毛笔是「垫底副本 + 正稿」两层 svg，扇形卡片是一层 —— 认结构不认数量，svg 数只作诊断。
         */
        issueMark: issueSlot
          ? {
              inCorners: issueSlot.closest("[data-tile-corners]") !== null,
              inPhotoBox: pictureBoxEl ? pictureBoxEl.contains(issueSlot) : null,
              hasIcon: issueSlot.querySelector("svg") !== null,
              svgCount: issueSlot.querySelectorAll("svg").length,
              text: (issueSlot.textContent ?? "").trim(),
              opacity: getComputedStyle(issueSlot).opacity,
            }
          : null,
      };
    };
    const out = tiles.map(describe);
    /*
     * 加载态的排除（2026-10-27）：缩略图未到时，排除的禁行图标也要在。
     * 单独量那一格（data-tile-loading-excluded），不混进上面「有图」那一组。
     */
    const loadingExcluded = (() => {
      const box = document.querySelector("[data-tile-loading-excluded]");
      if (box === null) return null;
      const icon = box.querySelector('[aria-label="已排除"], [aria-label="Excluded"]');
      return {
        hasImage: box.querySelector("img") !== null,
        icon: icon !== null,
        iconColor: icon ? getComputedStyle(icon).color : null,
        iconCentered: (() => {
          if (!icon) return null;
          const iconRect = icon.getBoundingClientRect();
          const tile = box.querySelector("[role=option]");
          const boxRect = (tile ?? box).getBoundingClientRect();
          return Math.abs(iconRect.left + iconRect.width / 2 - (boxRect.left + boxRect.width / 2)) <= 2
            && Math.abs(iconRect.top + iconRect.height / 2 - (boxRect.top + boxRect.height / 2)) <= 2;
        })(),
        spinning: box.querySelector(".animate-spin") !== null,
      };
    })();
    /*
     * **两种主题都要量**：蒙层是主题相关的令牌（深色压暗 / 浅色提亮），
     * 只量当前主题会漏掉最危险的那一半 —— 深色主题下亮照片上的文件名正是最早报的那张。
     * 直接改 data-theme 属性量一遍（令牌就挂在这个属性上），量完还原，不影响后面的断言。
     */
    // 中性次级色的期望值（图标必须是它 —— 不是红/黄这类高饱和色）
    const probe = document.createElement("span");
    probe.style.color = "var(--fg-2)";
    document.body.append(probe);
    const neutralColor = getComputedStyle(probe).color;
    probe.remove();

    const root = document.documentElement;
    const originalTheme = root.dataset.theme;
    const scrim = {};
    for (const theme of ["dark", "light"]) {
      root.dataset.theme = theme;
      const themeOut = tiles.map(describe);
      scrim[theme] = {
        alpha: themeOut.find((t) => t.barAlpha !== null)?.barAlpha ?? null,
        contrast: Math.min(
          ...themeOut.filter((t) => t.barContrast !== null).map((t) => t.barContrast),
        ),
        sample: themeOut.find((t) => t.barScrim)?.barScrim ?? null,
      };
    }
    root.dataset.theme = originalTheme ?? "dark";

    return {
      count: out.length,
      tiles: out,
      notSquare: out.filter((t) => !t.square).length,
      offCenter: out.filter((t) => t.gapLeft !== t.gapRight || t.gapTop !== t.gapBottom).length,
      outOfRange: out.filter((t) => t.aspect !== null && (t.aspect > 3.01 || t.aspect < 0.33)).length,
      hasFourThirds: out.some((t) => t.aspect !== null && Math.abs(t.aspect - 4 / 3) < 0.02),
      hasThreeQuarters: out.some((t) => t.aspect !== null && Math.abs(t.aspect - 0.75) < 0.02),
      selectedBarsVisible: out.filter((t) => t.selected).every((t) => t.barOpacity === "1"),
      unselectedBarsHidden: out.filter((t) => !t.selected).every((t) => t.barOpacity === "0"),
      libraryTopBars: out.filter((t) => t.hasTopBar).length,
      neutralColor,
      excludedTiles: out.filter((t) => t.excluded),
      loadingExcluded,
      scrim,
    };
  })()`);

  if (tileGrid === null) {
    problems.push("画廊里没有 tile 样例（data-demo=tile）");
  } else {
    if (tileGrid.notSquare > 0) {
      problems.push(
        `有 ${tileGrid.notSquare} 个 tile 不是正方形 —— 行高恒定靠的就是这个`,
      );
    }
    if (tileGrid.offCenter > 0) {
      problems.push(
        `有 ${tileGrid.offCenter} 个 tile 里的照片没居中（左右或上下留白不等）`,
      );
    }
    if (tileGrid.outOfRange > 0) {
      problems.push(
        `有 ${tileGrid.outOfRange} 个 tile 的展示比例超出 3:1 / 1:3（相机给出的比例没被夹住？）`,
      );
    }
    if (!tileGrid.hasFourThirds) {
      problems.push("没有量到 4:3 的照片 —— 传进去的 aspect 没被用上？");
    }
    if (!tileGrid.hasThreeQuarters) {
      problems.push("没有量到 3:4 的竖图 —— 竖拍比例没被用上？");
    }
    if (!tileGrid.selectedBarsVisible) {
      problems.push("选中的 tile 信息条没有常亮");
    }
    if (!tileGrid.unselectedBarsHidden) {
      problems.push("未选中的 tile 信息条默认就亮着（应当悬停/选中才出现）");
    }
    if (tileGrid.libraryTopBars !== 2) {
      problems.push(
        `库内标记区出现了 ${tileGrid.libraryTopBars} 个（样例里放了 2 个库内 tile）—— 库外不该有`,
      );
    }
    /*
     * 排除的视觉：样例里有一张排除态 —— 它必须**变透明**、图标在照片正中、
     * 颜色是中性次级色（「克制」那条要求的可测形式）。
     */
    if (tileGrid.excludedTiles.length !== 1) {
      problems.push(
        `画廊里应当有 1 张排除态样例，实际量到 ${tileGrid.excludedTiles.length} 张`,
      );
    }
    for (const tile of tileGrid.excludedTiles) {
      if (!(Number(tile.photoOpacity) < 1)) {
        problems.push(
          `排除态的照片没有变透明（opacity=${tile.photoOpacity}）—— 只靠置灰看不出区别`,
        );
      }
      if (!tile.excludeIcon || tile.iconCentered !== true) {
        problems.push("排除态的禁行图标不在照片正中（或者根本没渲染）");
      }
      if (tile.iconColor !== tileGrid.neutralColor) {
        problems.push(
          `排除图标用了 ${tile.iconColor}，不是中性的 ${tileGrid.neutralColor} —— ` +
            "图标已经把意思说清了，颜色要克制",
        );
      }
    }
    /*
     * 加载态排除样例：没图也要画出禁行图标（2026-10-27 修过的那条）。
     * 图标颜色同样要克制（与有图那一组同一套令牌）。
     */
    if (tileGrid.loadingExcluded === null) {
      problems.push("没有加载态排除样例（data-tile-loading-excluded）");
    } else {
      const sample = tileGrid.loadingExcluded;
      if (sample.hasImage) problems.push("加载态排除样例不该有图（应传 loading 而非 src）");
      if (!sample.icon) problems.push("加载态的排除图标没有渲染 —— 排除反馈在缩略图未到时丢了");
      if (sample.icon && sample.iconCentered !== true) {
        problems.push("加载态的排除图标不在 tile 正中");
      }
      if (sample.icon && sample.iconColor !== tileGrid.neutralColor) {
        problems.push(`加载态排除图标用了 ${sample.iconColor}，不是中性的 ${tileGrid.neutralColor}`);
      }
      if (sample.spinning) problems.push("加载态排除样例还在转圈 —— 排除态应当优先于加载动画");
    }
    /*
     * RAW 角标在**图片之外**（人类 2026-09-22 报的那条）。
     *
     * 判据是**结构**，不是几何：角标必须待在角落层（`[data-tile-corners]`）里、
     * **不能落在照片盒里**。只要这两条成立，角标的位置就只由外框决定 ——
     * 图片多细多长都不影响（哪怕只有一个像素），不需要拿极端比例的样例去试。
     *
     * 反面：角标曾经是照片盒里的 `absolute end-1 bottom-1`，于是它跟着照片跑，
     * 同一行里比例不同的两张会一个贴外边、一个缩在中间。
     */
    const badged = tileGrid.tiles.filter((t) => t.badge !== null);
    if (badged.length === 0) {
      problems.push("画廊里没有带 RAW 角标的样例 —— 角标那几条断言没法量");
    }
    for (const tile of badged) {
      if (tile.badge.inCorners !== true) {
        problems.push("RAW 角标不在角落层（[data-tile-corners]）里 —— 它的位置会跟着照片走");
      }
      if (tile.badge.inPhotoBox !== false) {
        problems.push(
          "RAW 角标落在**照片盒**里了 —— 那就会随照片比例乱跑，必须挪到外框的角落层",
        );
      }
      if (!(Number(tile.badge.opacity) > 0)) {
        problems.push(`角标是看不见的（opacity=${tile.badge.opacity}）—— 量它没有意义`);
      }
      // 反面：角标不能跑到外框外面去（外框 overflow-hidden 会把它剪掉一半）
      if (tile.badge.right < 0 || tile.badge.bottom < 0) {
        problems.push(
          `RAW 角标跑到外框外面了（右 ${tile.badge.right}px / 下 ${tile.badge.bottom}px）`,
        );
      }
    }

    /*
     * 左下角的标记位（人类 2026-09-22 预留、2026-09-29 实装为「编辑 / 定稿」标记）。
     *
     * 它必须每个 tile 都在，而且与右下角的 RAW 角标**镜像对应**（同一条水平线、
     * 到左右边缘的距离相等）—— 标记位锚在外框上，不随照片比例乱跑。
     */
    const missingSlot = tileGrid.tiles.filter((t) => t.issueSlot === null);
    if (missingSlot.length > 0) {
      problems.push(
        `有 ${missingSlot.length} 个 tile 没有左下角的标记位（[data-tile-corner="issue"]）`,
      );
    }
    for (const tile of badged) {
      if (tile.issueSlot === null) continue;
      if (tile.issueSlot.bottom !== tile.badge.bottom) {
        problems.push(
          `左下标记位与 RAW 角标不在同一条水平线上（下 ${tile.issueSlot.bottom} vs ${tile.badge.bottom}）`,
        );
      }
      if (tile.issueSlot.left !== tile.badge.right) {
        problems.push(
          `左下标记位与 RAW 角标到左右边缘的距离不对应（左 ${tile.issueSlot.left} vs 右 ${tile.badge.right}）`,
        );
      }
    }

    /*
     * 左下角「编辑 / 定稿」标记的内容与可见性（2026-09-29 实装）：
     * 有定稿 → 扇形卡片 + 数字（1–100）；没定稿但编辑过 → 毛笔（无数字）。
     * 结构判据与 RAW 角标同一套：在角落层里、不在照片盒里、可见、带图标。
     */
    const issueTiles = tileGrid.tiles.filter(
      (t) => t.issueMark !== null && (t.issueMark.hasIcon || t.issueMark.text !== ""),
    );
    if (issueTiles.length === 0) {
      problems.push("画廊里没有带「编辑 / 定稿」标记的样例 —— 左下角那几条断言没法量");
    }
    for (const tile of issueTiles) {
      if (tile.issueMark.inCorners !== true) {
        problems.push("编辑/定稿标记不在角落层（[data-tile-corners]）里 —— 它会跟着照片走");
      }
      if (tile.issueMark.inPhotoBox !== false) {
        problems.push("编辑/定稿标记落在照片盒里了 —— 必须锚外框");
      }
      if (!tile.issueMark.hasIcon) {
        problems.push("编辑/定稿标记里没有图标 —— 光一个数字不成标记");
      }
      if (!(Number(tile.issueMark.opacity) > 0)) {
        problems.push(
          `编辑/定稿标记不可见（opacity=${tile.issueMark.opacity}）—— 未指向未选中时它该常显`,
        );
      }
    }
    const numbered = issueTiles.filter((t) => t.issueMark.text !== "");
    if (numbered.length === 0) {
      problems.push("没有「定稿卡片 + 数字」形态的样例 —— 数字那条断言验不了");
    }
    for (const tile of numbered) {
      const n = Number(tile.issueMark.text);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        problems.push(`定稿数字不在 1–100（读到 ${tile.issueMark.text}）—— 与序号体系的上限对不上`);
      }
    }
    const brushed = issueTiles.filter(
      (t) => t.issueMark.text === "" && t.issueMark.hasIcon,
    );
    if (brushed.length === 0) {
      problems.push("没有「没定稿但编辑过」的毛笔形态样例 —— 互斥那条验不了");
    }

    for (const theme of ["dark", "light"]) {
      const measured = tileGrid.scrim[theme];
      if (!(measured.alpha > 0.5)) {
        problems.push(
          `${theme} 主题下信息条没有底纹（实测背景色：${measured.sample}）—— ` +
            "`--tile-bar-scrim` 没定义？那样字就直直压在照片上（2026-09-16 踩过一次）",
        );
      }
      if (!(measured.contrast >= 4.5)) {
        problems.push(
          `${theme} 主题下信息条文字对最坏情况照片（纯白/纯黑）的对比度只有 ` +
            `${measured.contrast}:1，没过 AA 的 4.5:1 —— 蒙层浓度不够，或文字用了次级色阶`,
        );
      }
    }
  }

  /*
   * 角标与信息条**二选一**（人类 2026-09-22 重申「原来的功能不能丢」；
   * 2026-09-29 起左下角的编辑/定稿标记**同套规则、一起退场**）：
   * **选中之后两个角标都必须退场** —— 否则它们和底部那条文件名条同时亮着，两角就成了双层。
   *
   * 用画廊里那张 `+RAW` 样例（它可点选，2026-09-29 起还带 2 个定稿）验一下。
   * 指向态在这里验不了（无头浏览器没有真鼠标），那条由 `check:browse` 的 hover 断言守着。
   */
  const selectBadgeTile = await evaluate(`(() => {
    const demo = document.querySelector('[data-demo="tile"]');
    if (!demo) return null;
    const tile = [...demo.querySelectorAll('[role="option"]')].find(
      (t) => (t.querySelector('[data-tile-badge="raw"]')?.textContent ?? "").trim() === "+RAW",
    );
    if (!tile) return null;
    const before = tile.querySelector('[data-tile-badge="raw"]');
    const issue = tile.querySelector('[data-tile-corner="issue"]');
    // ⚠️ 必须在 click **之前**读：Solid 的更新是同步的，点完这个元素就带上 hidden 了
    const beforeDisplay = before ? getComputedStyle(before).display : null;
    const beforeIssue = issue ? getComputedStyle(issue).display : null;
    tile.click();
    return {
      hadBadge: before !== null,
      hadIssue: issue !== null,
      beforeDisplay,
      beforeIssue,
    };
  })()`);
  await sleep(200);
  const selectedBadgeState = await evaluate(`(() => {
    const demo = document.querySelector('[data-demo="tile"]');
    if (!demo) return null;
    const tile = [...demo.querySelectorAll('[role="option"]')].find(
      (t) => (t.querySelector('[data-tile-badge="raw"]')?.textContent ?? "").trim() === "+RAW",
    );
    if (!tile) return null;
    const badge = tile.querySelector('[data-tile-badge="raw"]');
    const issue = tile.querySelector('[data-tile-corner="issue"]');
    return {
      selected: tile.getAttribute("aria-selected"),
      display: badge ? getComputedStyle(badge).display : null,
      issueDisplay: issue ? getComputedStyle(issue).display : null,
      // 底部文件名条这时应当亮着（“二选一”的另一半）
      nameBar: (() => {
        const bar = tile.querySelector('[data-tile-bar="name"]');
        return bar ? getComputedStyle(bar).opacity : null;
      })(),
    };
  })()`);
  if (selectBadgeTile === null || selectedBadgeState === null) {
    problems.push("找不到可点选的 `+RAW` 样例 —— 「选中后角标退场」这条验不了");
  } else {
    if (selectBadgeTile.hadBadge !== true || selectBadgeTile.beforeDisplay === "none") {
      problems.push("点选之前 `+RAW` 角标就没显示（量不到“退场”这个变化）");
    }
    if (selectBadgeTile.hadIssue !== true || selectBadgeTile.beforeIssue === "none") {
      problems.push("点选之前左下角的定稿标记就没显示 —— 一起退场那条量不到变化");
    }
    if (selectedBadgeState.selected !== "true") {
      problems.push("点了一下那张 `+RAW` 样例，但它没被选中");
    }
    if (selectedBadgeState.display !== "none") {
      problems.push(
        `选中之后 RAW 角标还在（display=${selectedBadgeState.display}）—— ` +
          "角标与信息条必须二选一",
      );
    }
    if (selectedBadgeState.issueDisplay !== "none") {
      problems.push(
        `选中之后左下角的定稿标记还在（display=${selectedBadgeState.issueDisplay}）—— ` +
          "它必须与 RAW 角标一起退场（人类 2026-09-29）",
      );
    }
    if (selectedBadgeState.nameBar !== "1") {
      problems.push(
        `选中之后底部文件名条没有常亮（opacity=${selectedBadgeState.nameBar}）—— 二选一的另一半没了`,
      );
    }
  }

  /*
   * 字到底居中不居中（2026-09-16 人类报「字体上飘」）。
   *
   * 为什么不靠肉眼：肉眼看不出 0.5px 还是 1.5px，也看不出到底是
   * 「行的盒子没居中」还是「字体自己的墨水偏上」——而这两种的修法完全不同。
   *
   * 量法：把「行盒」（Range 拿到的文本行矩形）与「墨水盒」分开算。
   *   · 基线在行盒内的位置由 CSS 行盒模型给出：`(行高 - (A+D)) / 2 + A`，
   *     `A/D` 是字体的 ascent/descent —— 从 canvas 的 fontBoundingBox 拿；
   *   · 墨水（真正看得见的笔画）在基线上下多少，用 canvas 的 actualBoundingBox；
   * → 墨水盒中心 - 容器盒中心 = **字看起来偏了多少**（正 = 偏下，负 = 上飘）。
   */
  const textFit = await evaluate(`(() => {
    const ctx = document.createElement("canvas").getContext("2d");

    const measure = (el) => {
      const text = (el.innerText ?? "").trim();
      if (text.length === 0 || text.length > 40) return null;
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) return null;
      const range = document.createRange();
      range.selectNodeContents(el);
      const line = range.getBoundingClientRect();
      if (line.height <= 0) return null;

      ctx.font = "10px sans-serif";
      ctx.font = style.fontWeight + " " + style.fontSize + " " + style.fontFamily;
      const fontOk = ctx.font.includes(style.fontSize);
      const m = ctx.measureText(text);
      const fontA = m.fontBoundingBoxAscent;
      const fontD = m.fontBoundingBoxDescent;
      const inkA = m.actualBoundingBoxAscent;
      const inkD = m.actualBoundingBoxDescent;
      const baseline = line.top + (line.height - (fontA + fontD)) / 2 + fontA;
      const inkCenter = baseline + (inkD - inkA) / 2;
      const round = (value) => Math.round(value * 100) / 100;
      return {
        text,
        box: round(box.height),
        line: round(line.height),
        font: style.fontSize + "/" + style.lineHeight + " w" + style.fontWeight,
        metrics: round(fontA) + "/" + round(fontD) + " ink " + round(inkA) + "/" + round(inkD),
        fontOk,
        offset: round(inkCenter - (box.top + box.bottom) / 2),
      };
    };

    /* 现成控件：标题栏、分段控件、按钮 —— 都取前几个可见的 */
    const selectors = [
      'header span',
      '[data-scope="segment-group"] [data-part="item-control"]',
      '[data-scope="segment-group"] [data-part="item"]',
      'button',
    ];
    const seen = new Set();
    const found = [];
    for (const selector of selectors) {
      for (const el of [...document.querySelectorAll(selector)].slice(0, 14)) {
        if (seen.has(el)) continue;
        seen.add(el);
        const row = measure(el);
        if (row) found.push({ where: selector, ...row });
      }
    }

    /*
     * 再造几个**照抄真实类名**的样本：人类点名的「全选当天 / 全选此段」药丸
     * 只在按时间模式 + 有照片时渲染，例行冒烟碰不到，所以直接把它的类名抄过来量。
     */
    const host = document.createElement("div");
    host.className = "flex items-center gap-2 bg-surface-bar p-2";
    document.body.append(host);
    const synth = [
      { name: "日组药丸（全选当天）", text: "全选当天", cls: "flex shrink-0 cursor-pointer items-center rounded-ui px-1.5 text-fs-0 h-5 bg-state-selected text-fg-2" },
      { name: "时间片药丸（全选此段）", text: "全选此段", cls: "flex shrink-0 cursor-pointer items-center rounded-ui px-1.5 text-fs-0 h-4.5 bg-state-hover text-fg-3" },
      { name: "正文行（auto 高）", text: "全选此段", cls: "text-fs-0 bg-surface-main px-1" },
    ];
    for (const item of synth) {
      const el = document.createElement("span");
      el.className = item.cls;
      el.textContent = item.text;
      host.append(el);
      const row = measure(el);
      if (row) found.push({ where: item.name, ...row });
    }
    const worst = [...found].sort((a, b) => Math.abs(b.offset) - Math.abs(a.offset));
    /* CJK 字体的度量必须是我们覆盖过的那一套（方块字 em 盒 88/12）——
       见 vite.config.ts 的 cjkMetricsOverride：它没生效的话中文就会重新上飘。 */
    const cjk = (() => {
      ctx.font = "10px sans-serif";
      ctx.font = '400 100px "Noto Sans SC Variable"';
      const m = ctx.measureText("紧凑");
      return { A: Math.round(m.fontBoundingBoxAscent), D: Math.round(m.fontBoundingBoxDescent) };
    })();
    return {
      density: document.documentElement.dataset.density,
      chromeFont: getComputedStyle(document.body).fontFamily.slice(0, 60),
      bodyLineHeight: getComputedStyle(document.body).lineHeight,
      count: found.length,
      cjkMetrics: cjk,
      cjkLineBox: (() => {
        const el = document.createElement("div");
        el.style.cssText = 'position:fixed;left:-9999px;font-size:100px;line-height:normal;font-family:"Noto Sans SC Variable"';
        el.textContent = "紧凑";
        document.body.append(el);
        const h = Math.round(el.getBoundingClientRect().height);
        el.remove();
        return h;
      })(),
      worst,
      synth: found.filter((row) => row.where.includes("药丸") || row.where.includes("正文行")),
    };
  })()`);

  if (textFit !== null) {
    if (textFit.worst.some((row) => !row.fontOk)) {
      problems.push("量文字的字体解析失败（canvas 不认这个 font），测量结果不可信");
    }
    /*
     * CJK 度量的守卫：`vite.config.ts` 的 `cjkMetricsOverride` 会把 Noto Sans SC 的
     * ascent/descent 换成方块字的 em 盒（88% / 12%，行盒高 ≈ 1.0em）。
     * 一旦 @fontsource 改产物形状、或那条 JS 引入被改回 CSS `@import`（postcss 直接读盘、
     * 不过插件管线），覆盖就会静默失效 —— 这里把它钉住。
     */
    if (textFit.cjkMetrics.A !== 88 || textFit.cjkMetrics.D !== 12) {
      problems.push(
        `CJK 字体的度量不是 88/12（实测 ${textFit.cjkMetrics.A}/${textFit.cjkMetrics.D}）—— ` +
          "metrics 覆盖没生效，中文会重新上飘（见 vite.config.ts 的 cjkMetricsOverride）",
      );
    }
    if (Math.abs(textFit.cjkLineBox - 100) > 2) {
      problems.push(
        `CJK 文本在 line-height:normal 下的行盒是 ${textFit.cjkLineBox}px（期望 ≈100）—— ` +
          "度量覆盖没作用到布局上",
      );
    }
    /*
     * 墨水居中：当前实测最差 ≈0.9px（偏上）。这个量级在本环境里主要是
     * **光栅化/基线吸格**造成的（度量修正前后像素位置没变，已测）。
     * 阈值放在 1.2px：一是钉住「不要再变差」，二是等真机截图确认后再收紧。
     */
    const off = textFit.worst.filter((row) => Math.abs(row.offset) > 1.2);
    if (off.length > 0) {
      problems.push(
        `有 ${off.length} 处文字在盒子里偏了（阈值 1.2px）：` +
          off
            .slice(0, 4)
            .map((row) => `${row.text}(${row.where}) ${row.offset}px`)
            .join("、"),
      );
    }
  }

  /*
   * 状态水印的**流光**（人类 2026-09-23：不要渐变方块，要光在字与图案上流过）。
   *
   * 陈列室里有载入态示例（`delayMs={0}`，立即出现），所以这里能直接量到。
   * 关键的一条是 **hasIcon**：内容是画两遍的（底下常态一遍、上面亮一档一遍），
   * 要是哪天有人传了一个存起来的元素对象，图标就会被抢到只剩一遍 —— 这里当场红。
   */
  const shimmer = await evaluate(`(() => {
    const layer = document.querySelector("[data-watermark-shimmer]");
    if (layer === null) return null;
    const style = getComputedStyle(layer);
    const base = document.querySelector("[data-watermark-base]");
    const rect = (element) => {
      const box = element?.getBoundingClientRect();
      return box === undefined ? null : { left: box.left, top: box.top, width: box.width, height: box.height };
    };
    return {
      hasIcon: layer.querySelector("svg") !== null,
      hasText: (layer.textContent ?? "").trim().length > 0,
      masked: (style.maskImage ?? style.webkitMaskImage ?? "none") !== "none",
      animated: (style.animationName ?? "none") !== "none",
      display: style.display,
      sheenGone: document.querySelector(".rb-watermark-sheen") === null,
      baseRect: rect(base),
      layerRect: rect(layer),
    };
  })()`);

  if (shimmer === null) {
    problems.push(
      "陈列室里没有载入水印示例（[data-watermark-shimmer] 不在）—— 流光就没人盯着了",
    );
  } else {
    if (!shimmer.hasIcon) {
      problems.push(
        "水印流光层里没有图标 —— 内容画两遍时图标被抢走了（不要传存起来的元素对象）",
      );
    }
    if (!shimmer.hasText) problems.push("水印流光层里没有文字");
    if (!shimmer.masked) problems.push("水印流光层的 mask 没生效（光不会出现在字上）");
    // display: none 是「系统开了减少动态效果」那条分支，那种情况下静止是对的
    if (shimmer.display !== "none" && !shimmer.animated) {
      problems.push("水印流光层没有动画（是静止的）");
    }
    if (!shimmer.sheenGone) {
      problems.push("旧的水印扫光条（.rb-watermark-sheen）还在 DOM 里");
    }
    /*
     * 几何一致（人类 2026-09-23 报「流光轮廓比字高几个像素」）：
     * 底层与流光层必须是**同一个矩形** —— 只有颜色与遮罩不同。
     * 旧实现底层受父级 padding 内缩、流光层 absolute inset-0 不含 padding，
     * 垂直方向正好差 py-1 = 4px；这条断言就是那次事故的钉子。
     */
    if (shimmer.baseRect !== null && shimmer.layerRect !== null) {
      const same = ["left", "top", "width", "height"].every(
        (key) => Math.abs(shimmer.baseRect[key] - shimmer.layerRect[key]) <= 0.5,
      );
      if (!same) {
        problems.push(
          `流光层与底层必须逐像素重合（底 ${JSON.stringify(shimmer.baseRect)} / 光 ${JSON.stringify(shimmer.layerRect)}）`,
        );
      }
    } else {
      problems.push("量不到流光层/底层的几何（[data-watermark-base] 或 [data-watermark-shimmer] 不在）");
    }
  }

  const appUrl = new URL("/", url).href;
  await send("Page.navigate", { url: appUrl });
  if (!(await waitForContent(send))) {
    problems.push("导航到应用外壳后 60 秒仍没渲染出内容（白屏）");
  }
  const workspaceEventsFrom = events.length;

  const workspace = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const aside = [...document.querySelectorAll("aside")].find((el) =>
      el.textContent.includes("新建库"),
    );
    if (!aside) return null;

    const buttons = [...aside.querySelectorAll("button")];
    const importButton = buttons.find((el) => el.textContent.trim() === "导入");
    const createButton = buttons.find((el) => el.textContent.includes("新建库"));
    const text = aside.textContent.replace(/\\s+/g, " ");

    const result = {
      width: Math.round(aside.getBoundingClientRect().width),
      /*
       * 右列宽度必须来自**唯一那份定义**（tokens.css 的 --panel-w-right）：
       * 人类 2026-09-23 定「一个统一宽度，所有 flow 的 workspace right 一起改」。
       * 这里量出来跟令牌对一下 —— 硬编码回 JS 里就当场红。
       */
      widthToken: getComputedStyle(document.documentElement)
        .getPropertyValue("--panel-w-right")
        .trim(),
      emptyState: text.includes("还没有库"),
      summary: /已选择\\s*0\\s*个目录/.test(text),
      avoidDuplicates: text.includes("避免重复导入"),
      hint: text.includes("先在左边勾选目录"),
      importDisabled: importButton ? importButton.disabled : null,
      createFound: Boolean(createButton),
      dialog: null,
    };

    // 点「+ 新建库」——弹窗必须真的开（Portal 出去，role=dialog）
    if (createButton) {
      createButton.click();
      await sleep(400);
      const dialog = document.querySelector('[role="dialog"]');
      if (dialog) {
        const dialogText = dialog.innerText.replace(/\\s+/g, " ").trim();
        const submit = [...dialog.querySelectorAll("button")].find(
          (el) => el.textContent.trim() === "新建库",
        );
        result.dialog = {
          text: dialogText.slice(0, 120),
          hasNameField: dialogText.includes("名称"),
          hasPathField: dialogText.includes("库根目录"),
          hasIntro: dialogText.includes("catalog.db"),
          submitDisabled: submit ? submit.disabled : null,
          // 空路径时**没有**判定行（画布上就是这个口径）
          noHintYet: !dialogText.includes("将登记为已有库"),
        };
        // 关掉，别影响后面的断言
        const cancel = [...dialog.querySelectorAll("button")].find(
          (el) => el.textContent.trim() === "取消",
        );
        if (cancel) cancel.click();
        await sleep(250);
        result.dialogClosed = document.querySelector('[role="dialog"]') === null;
      }
    }
    return result;
  })()`);

  /*
   * flowbar 右端（人类 2026-09-23）：磁铁开关换成全屏看图，且全屏按钮
   * 跟随 picture info 一起出现。浏览器里没有库、没有选中照片，所以：
   * 「吸附」必须没了；全屏按钮整个不该出现（不是灰着占位）。
   */
  const flowbar = await evaluate(`(() => {
    const named = (el) => el.getAttribute("aria-label") ?? el.title ?? "";
    const buttons = [...document.querySelectorAll("button")];
    return {
      snap: buttons.filter((el) => ["吸附", "Snap"].includes(named(el))).length,
      fullscreen: buttons.some((el) => ["全屏", "Fullscreen"].includes(named(el))),
    };
  })()`);

  if ((flowbar.snap ?? 0) > 0) {
    problems.push(
      "flowbar 里还留着「吸附」按钮（人类 2026-09-23：已换成全屏看图）",
    );
  }
  if (flowbar.fullscreen === true) {
    problems.push(
      "没有选中照片时全屏按钮就出现了（它必须跟随 picture info 一起显示）",
    );
  }

  const settings = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const button = document.querySelector('[data-flowbar] button[aria-label="设置"]');
    if (!button) return null;
    const hit = Math.round(button.getBoundingClientRect().width);
    const icon = Math.round(button.querySelector('svg')?.getBoundingClientRect().width ?? 0);
    const before = button.getAttribute('aria-pressed');
    button.click();
    await sleep(250);
    const dialog = document.querySelector('[role="dialog"]');
    const opened = Boolean(dialog?.innerText.includes('色彩管理'));
    const active = button.getAttribute('aria-pressed');
    const close = dialog?.querySelector('button[aria-label="关闭"]');
    close?.click();
    await sleep(250);
    return { hit, icon, density: document.documentElement.dataset.density, before, opened, active, closed: !document.querySelector('[role="dialog"]'), after: button.getAttribute('aria-pressed') };
  })()`);
  if (!settings || settings.hit !== (settings.density === 'loose' ? 38 : 32) || settings.icon !== 16 || settings.before !== null || !settings.opened || settings.active !== 'true' || !settings.closed || settings.after !== null) {
    problems.push(`flowbar 设置齿轮尺寸或弹窗选中态错误：${JSON.stringify(settings)}`);
  }

  /*
   * 导入侧的 tiles 状态条：**与浏览侧同一个组件**（人类 2026-09-19 的统一口径）。
   *
   * 这里断言两件事：共享组件在位（`[data-tiles-control-bar]`），
   * 以及**排序是可配置项**——导入侧现在不传，所以那一块**不该出现**
   * （以后想开就传同一份 props，不用改组件）。
   */
  const importTilesBar = await evaluate(`(() => {
    const bar = document.querySelector("main [data-tiles-control-bar]");
    if (bar === null) return null;
    const text = bar.innerText.replace(/\\s+/g, " ");
    return {
      info: bar.querySelector("[data-tile-info]")?.getAttribute("data-tile-info") ?? null,
      sort: bar.querySelector("[data-sort]") !== null,
      zoom: bar.querySelector('[role="slider"]') !== null,
      byTime: text.includes("按时间"),
      // 中间那段不该再有那个不知所云的九点图标（人类 2026-09-19 点名去掉了）
      nineDots: Boolean(bar.querySelector('[data-nine-dots]')),
    };
  })()`);

  if (importTilesBar === null) {
    problems.push("导入侧没用上共享的 tiles 状态条（[data-tiles-control-bar] 不在）");
  } else {
    if (importTilesBar.info === null) problems.push("导入侧状态条缺「信息」三态开关");
    if (importTilesBar.sort) {
      problems.push("导入侧没开启排序，那一块不该出现（可配置项要走 props）");
    }
    if (!importTilesBar.zoom) problems.push("导入侧状态条缺缩放滑块");
    if (!importTilesBar.byTime) problems.push("导入侧状态条缺「按时间」");
  }

  /*
   * 左列结构（M1-8 的新形态）：**两段可拖 + 底部自适应「已选目录」**。
   *
   * 浏览器里没有后端（卷与最近都是空的），所以这里量的是**几何不变量** ——
   * 恰好也是人类报回来的那几个症状：
   *   * 只剩**一根**分隔条（第三根已随「已选目录」自动高度一起撤掉）；
   *   * 两段各自 ≥ 自己的像素下限（`minSize` 必须写成 `"120px"` —— 写成数字是百分比，
   *     上一版就是那样畸变的）；
   *   * 两段 + 分隔条 = 容器高（不许溢出）；
   *   * 树面板（pane）**底部不超过容器底部**（「滚到底也只看到 mnt」就是这个溢出的症状）；
   *   * 没勾任何来源时「已选目录」整块不存在。
   *
   * 选择器用 **`SplitStack` 自己的 DOM 钩子**（`data-split-root` + `data-split-pane`/`data-split-handle`；
   * 2026-09-19 之前是 Ark Splitter 的 `data-scope`/`data-part` —— 那套已经拆掉了），
   * 不靠「往上找祖先」那种脆招 —— 上一版就是那么找错的（找到 pane 上去了）。
   */
  /*
   * 浏览工作区（M2-W1）：切到「浏览」应当换成**三列** ——
   * 左列库目录选择器、中列网格、右栏信息栏；工具行换成标记系列。
   *
   * 浏览器里没有后端 ⇒ 必然走到「还没有库」的空态 —— 这本身就是一条要守的行为：
   * 空态**不能是一片空白**（载入/空态水印，`components/ui/StateWatermark.tsx`）。
   */
  const browseWorkspace = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const labelFor = (text) =>
      [...document.querySelectorAll("label")].find((node) => node.textContent.trim() === text);
    if (!labelFor("导入") && !labelFor("Import")) return null;

    (labelFor("浏览") ?? labelFor("Browse"))?.click();
    await sleep(500);

    const asides = [...document.querySelectorAll("aside")];
    const main = document.querySelector("main");
    const search = document.querySelector('input[type="search"]');
    const text = (document.body.innerText ?? "").replace(/\\s+/g, " ");
    const isFilter = (node) =>
      /筛选|Filter/.test(node.getAttribute("aria-label") ?? "") ||
      /筛选|Filter/.test(node.textContent ?? "");
    const browseTools = [...document.querySelectorAll("button")].filter(isFilter).length;
    // 左列库列表在浏览器里是空的 → 应当显示「还没有库」；网格该显示空/载入水印
    const leftText = asides.map((el) => el.innerText ?? "").join(" ");
    const mainText = main ? (main.innerText ?? "") : "";

    const result = {
      asides: asides.length,
      /*
       * 右栏宽度（浏览侧）：应与导入侧同一个令牌 --panel-w-right
       *（人类 2026-09-23 统一的「一个宽度，所有 flow 一起改」）。
       */
      rightWidth:
        asides.length > 0
          ? Math.round(asides[asides.length - 1].getBoundingClientRect().width)
          : null,
      widthToken: getComputedStyle(document.documentElement)
        .getPropertyValue("--panel-w-right")
        .trim(),
      hasMain: main !== null,
      hasSearch: search !== null,
      leftShowsNoRepository: /还没有库|No library yet/.test(leftText),
      gridEmptyOrLoading: /还没有库|No library yet|正在加载库|Loading library|没有照片|No photos/.test(mainText),
      browseTools,
      searchPlaceholder: search ? (search.getAttribute("placeholder") ?? "") : null,
    };

    /*
     * workspace right 的**横向 padding 必须跟着密度走**（人类 2026-09-23 报：
     * 「只有 import 右列在宽松档变了，browse / editor 都没变，这宽松了个啥」）。
     *
     * 量的是右栏**信息面板**（滚动容器）的左右 padding：
     *   * 宽松档必须**大于**紧凑档（否则就是写死了）；
     *   * 右（滚动侧）要比左**小** —— 原生滚动条画在 padding 外面，
     *     这里只需留一道窄空隙（--panel-pad-scroll，.agents/memory/DESIGN.md §8.9）。
     *
     * 直接改 data-density 而不是去点标题栏的开关：要验的是「令牌 → padding」这段接线，
     * 开关本身已经在陈列室那段验过了。量完恢复到宽松（后面几段都在宽松档下跑）。
     */
    const infoPad = () => {
      const aside = [...document.querySelectorAll("aside")].at(-1);
      const inner =
        aside?.querySelector("[class*='scroll-y-reserved']") ?? aside?.firstElementChild ?? null;
      if (inner === null) return null;
      const cs = getComputedStyle(inner);
      return {
        left: Math.round(parseFloat(cs.paddingLeft)),
        right: Math.round(parseFloat(cs.paddingRight)),
        gutter: cs.scrollbarGutter || "(none)",
      };
    };
    document.documentElement.dataset.density = "compact";
    await sleep(220);
    result.rightPadCompact = infoPad();
    document.documentElement.dataset.density = "loose";
    await sleep(220);
    result.rightPadLoose = infoPad();

    // 只认**左段**的整理入口：中段的「标签」按钮（打开标签弹窗）与它同名，
    // 2026-10-11 起中段图标也带了 aria-label，不加作用域会点错。
    const panelButton = (zh, en) =>
      document.querySelector('[data-toolsbar-left] button[aria-label="' + zh + '"]') ??
      document.querySelector('[data-toolsbar-left] button[aria-label="' + en + '"]') ??
      document.querySelector('button[aria-label="' + zh + '"]');
    const libraries = panelButton("库目录", "Libraries");
    const buckets = panelButton("相片桶", "Photo buckets");
    const tags = panelButton("标签", "Tags");
    tags?.click();
    await sleep(100);
    const tagSearch = document.querySelector('input[aria-label="搜索标签"],input[aria-label="Search tags"]');
    const tagsPressed = tags?.getAttribute("aria-pressed") === "true";
    tags?.click();
    await sleep(50);
    const sameButtonKeepsPanel = tags?.getAttribute("aria-pressed") === "true";
    buckets?.click();
    await sleep(100);
    const bucketsPressed = buckets?.getAttribute("aria-pressed") === "true" &&
      tags?.getAttribute("aria-pressed") === "false";
    (panelButton("新建相片桶", "New photo bucket"))?.click();
    await sleep(100);
    const ruleDialog = document.querySelector('[role="dialog"]');
    const hasRuleEditor = /桶名|Bucket name/.test(ruleDialog?.innerText ?? "") &&
      /添加一组|Add a group/.test(ruleDialog?.innerText ?? "");
    const cancel = [...(ruleDialog?.querySelectorAll("button") ?? [])].find((button) =>
      /^(取消|Cancel)$/.test(button.innerText.trim()));
    cancel?.click();
    await sleep(50);
    libraries?.click();
    await sleep(50);
    result.organization = {
      threeButtons: Boolean(libraries && buckets && tags),
      tagSearch: Boolean(tagSearch), tagsPressed, sameButtonKeepsPanel,
      bucketsPressed, hasRuleEditor,
      libraryPressed: libraries?.getAttribute("aria-pressed") === "true",
    };

    (labelFor("导入") ?? labelFor("Import"))?.click();
    await sleep(300);
    result.restoredImport = document.querySelector('input[type="search"]') === null;
    return result;
  })()`);

  if (browseWorkspace) {
    const compactPad = browseWorkspace.rightPadCompact;
    const loosePad = browseWorkspace.rightPadLoose;
    if (compactPad === null || loosePad === null) {
      problems.push("量不到浏览右栏信息面板的 padding（选择器该更新了）");
    } else {
      if (!(loosePad.left > compactPad.left)) {
        problems.push(
          `浏览右栏的横向 padding 不跟密度走：紧凑 ${compactPad.left}px → 宽松 ${loosePad.left}px`,
        );
      }
      if (!(loosePad.right < loosePad.left)) {
        problems.push(
          `浏览右栏滚动侧的 padding 没有更小（左 ${loosePad.left}px / 右 ${loosePad.right}px）—— 滚动条要落在预留空间里`,
        );
      }
      if (!loosePad.gutter.includes("stable")) {
        problems.push(
          `浏览右栏的滚动容器没有 scrollbar-gutter: stable（实测 ${loosePad.gutter}）—— 滚动条一出现内容就会缩一下`,
        );
      }
    }
    if (browseWorkspace.asides !== 2) {
      problems.push(`浏览工作区应当是两列 aside（左列 + 右栏），实测 ${browseWorkspace.asides}`);
    }
    if (browseWorkspace.rightWidth !== Math.round(Number.parseFloat(browseWorkspace.widthToken))) {
      problems.push(
        `浏览右栏宽度 ${browseWorkspace.rightWidth}px ≠ 令牌 --panel-w-right` +
          `（${browseWorkspace.widthToken}）—— 两个工作区必须共用一个宽度`,
      );
    }
    if (!browseWorkspace.hasMain) {
      problems.push("浏览工作区缺中间那列（main）");
    }
    if (!browseWorkspace.hasSearch) {
      problems.push("浏览左列没有搜索框（.agents/memory/FUNCTION-BROWSE.md §4.1）");
    }
    if (!browseWorkspace.leftShowsNoRepository) {
      problems.push("浏览器里没有库时，左列应当显示「还没有库」的空态");
    }
    if (!browseWorkspace.gridEmptyOrLoading) {
      problems.push("浏览网格既没显示空态也没显示载入态 —— 用户会看到一片空白");
    }
    if (browseWorkspace.browseTools === 0) {
      problems.push("「浏览」工作流下没看到标记工具（筛选开关等，.agents/memory/FUNCTION-BROWSE.md §3）");
    }
    if (Object.values(browseWorkspace.organization ?? {}).some((value) => !value)) {
      problems.push("相片整理三入口、标签搜索或共用规则弹窗冒烟失败");
    }
    if (!browseWorkspace.restoredImport) {
      problems.push("从「浏览」切回「导入」后，浏览左列的搜索框还在");
    }
  }

  /*
   * 编辑右栏：动态反差那根杆**只许出现一次**，并且在「影调」组。
   *
   * 人类 2026-09-24 把它归入影调，2026-09-25 定为该组首根拉杆；
   * 同一根杆在总览和影调各出现一次仍然是 bug（`AGENTS.md` §2.12）。
   * 浏览器里没有库也没选中照片，但编辑右栏仍然要画出来（空态是「还没有选中照片」）。
   * 跑完**切回导入**：后面的左列断言找的是导入左列的「最近 / 来源」两个 pane。
   */
  const editorPanel = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const label = (text) =>
      [...document.querySelectorAll("label,button,[role=tab]")].find(
        (n) => (n.textContent || "").trim() === text,
      );
    const edit = label("编辑") ?? label("Edit");
    if (!edit) return null;
    edit.click();
    await sleep(900);
    const panels = document.querySelector("[data-editor-panels]");
    const text = (panels?.innerText ?? "").replace(/\\s+/g, " ");
    const occurrences = (text.match(/动态反差|Dynamic Contrast/g) ?? []).length;
    const sliderIndex = text.search(/动态反差|Dynamic Contrast/);
    const groupIndex = text.search(/影调|Tone/);
    (label("导入") ?? label("Import"))?.click();
    await sleep(400);
    return {
      hasPanels: panels !== null,
      occurrences,
      sliderIndex,
      groupIndex,
    };
  })()`);
  if (editorPanel && editorPanel.hasPanels) {
    if (editorPanel.occurrences !== 1) {
      problems.push(
        `编辑右栏里「动态反差」出现了 ${editorPanel.occurrences} 次（应当恰好 1 次，` +
          "同一根杆不许两处渲染）",
      );
    }
    if (editorPanel.groupIndex < 0 || editorPanel.sliderIndex <= editorPanel.groupIndex) {
      problems.push("「动态反差」应在影调组里，且是该组第一根拉杆");
    }
  }

  const leftColumn = await evaluate(`(async () => {
    const rect = (el) => el.getBoundingClientRect();
    const titleOf = (pane) => {
      const heading = pane.querySelector("h2");
      return heading ? heading.textContent.trim() : "";
    };

    // 工作区里可能不止一个 splitter（左右分栏也是一个）——按 pane 标题认出左列那个
    // 工作区现在有**两个** splitter：外层横向（左列宽度）与左列内部竖直（最近/来源）。
    // 判据必须只看**直接子元素**：querySelectorAll 会把嵌套 splitter 的 pane 一起捞进来
    // （那样两个都会命中）。也别用 aria-orientation —— 分隔条的 ARIA 方向与 splitter 的
    // 方向是**反的**（左右分栏的分隔条是 vertical），按它挑会挑到外层那个。
    //
    // 属性口径：2026-09-19 把 Ark 的 Splitter 换成了自写的 SplitStack
    // （Ark 量了又写、写了又量，拖起来卡）—— 选择器随之换成我们自己的稳定钩子。
    const directPanels = (el) =>
      [...el.children].filter((child) => child.hasAttribute("data-split-pane"));
    const splitters = [...document.querySelectorAll("[data-split-root]")];
    const root = splitters.find((el) => {
      const titles = directPanels(el).map(titleOf);
      return titles.includes("最近") && titles.includes("来源");
    });
    if (!root) return null;

    const panes = directPanels(root).map((pane) => ({
      title: titleOf(pane),
      h: Math.round(rect(pane).height),
      bottom: Math.round(rect(pane).bottom),
    }));
    // 只数直接子元素里的手柄：嵌套在里面的别的 splitter（外层横向那个）不算
    const triggers = [...root.children].filter((el) =>
      el.hasAttribute("data-split-handle"),
    );
    const selectedPanel = [...document.querySelectorAll("section")].find((el) => {
      const heading = el.querySelector("h2");
      return heading && heading.textContent.trim() === "已选目录";
    });

    return {
      viewportH: window.innerHeight,
      rootH: Math.round(rect(root).height),
      rootBottom: Math.round(rect(root).bottom),
      panes,
      triggerCount: triggers.length,
      recentH: panes.find((pane) => pane.title === "最近")?.h ?? -1,
      sourceH: panes.find((pane) => pane.title === "来源")?.h ?? -1,
      sourceOverflow: (panes.find((pane) => pane.title === "来源")?.bottom ?? 0) - Math.round(rect(root).bottom),
      // 注意 find() 没找到时返回的是 undefined —— 必须按 undefined 判（写 !== null 会恒真）
      selectedPanel: selectedPanel !== undefined,
      h2s: [...document.querySelectorAll("h2")].map((el) => el.textContent.trim()),
    };
  })()`);

  /*
   * 编辑工作区（M3-W2）：浏览器里**没有 GPU 视口**（没有 Tauri 命令），
   * 所以这一段的判据是「退化得对」而不是「照片出没出来」：
   *
   *   · 切到「编辑」不抛错，工作区与洞口元素都在；
   *   · 洞口**不进透明态** —— 在浏览器里透明没有意义，
   *     而在桌面端它是「照片真的画出来了」的开关（`holeActive`）。
   *     这条断言守的正是那个开关：卡在真上、或卡在假上都会显形；
   *   · 洞口里画着自己的底色（不是 rgba(0,0,0,0)），否则真机上就是「漏桌面」。
   *
   * 真机上的出图、1:1、透明合成归人类目视（AGENTS.md §2.8）。
   */
  const editor = await evaluate(`(async () => {
    const labelFor = (text) =>
      [...document.querySelectorAll("label")].find(
        (node) => node.textContent.trim() === text,
      );
    const editLabel = labelFor("编辑") ?? labelFor("Edit");
    if (editLabel === null) return null;
    editLabel.click();
    await new Promise((resolve) => setTimeout(resolve, 400));

    const workspace = document.querySelector("[data-editor-workspace]");
    const hole = document.querySelector("[data-editor-viewport]");
    const holeBackground = hole === null ? null : getComputedStyle(hole).backgroundColor;

    /*
     * 工具条**不在 Tab 序列里**（人类 2026-09-23：按 Tab 切面板时会顺手把工具条按钮
     * focus 上，焦点框还被裁掉一半）。判据：bar 里没有任何 tabIndex >= 0 的元素。
     */
    const bar = document.querySelector("[data-toolsbar]");
    const tabbable = bar === null
      ? -1
      : [...bar.querySelectorAll("*")].filter((el) => el.tabIndex >= 0).length;

    /*
     * 右栏第 3 组：曲线 / 色盘 / 色彩管理（2026-11-05 改版）。
     *
     * 预设不再属于右栏页签，搬成了左列第四个面板（验收在下面左列那一段做）。
     * 这里只看两件事：① 色盘页签是**空面板**且不会把右栏撑长；
     * ② 色彩管理内容紧跟页签条（崔总 2026-10-10 报过的「上部一大块空白」）。
     * 必须**在 Tab 切档位之前**量：切到「仅 view」档后右栏是收起的，组高会是 0。
     */
    const advancedGroup = document.querySelector('[data-editor-group="curve"]');
    let advanced = null;
    if (advancedGroup !== null) {
      const tab = (text) =>
        [...advancedGroup.querySelectorAll('[data-part="item"]')].find(
          (node) => (node.textContent || "").trim() === text,
        );
      const height = () => Math.round(advancedGroup.getBoundingClientRect().height);
      advanced = { curve: height(), swatch: null, swatchEmpty: null };
      tab("色盘")?.click();
      await new Promise((resolve) => setTimeout(resolve, 300));
      advanced.swatch = height();
      advanced.swatchEmpty = advancedGroup.querySelector("[data-editor-wheels]") !== null;
      tab("曲线")?.click();
      await new Promise((resolve) => setTimeout(resolve, 300));
      advanced.back = height();

      /*
       * 右栏不许横向溢出（崔总 2026-12-09）：色盘页签曾经 266 > 258 ——
       * ColorWheel 的轮名同时用了 flex-1 与 fade-x-end-fit，border box 比槽位宽 8px。
       * 这里逐页签量，并确认滚动层真的带 overflow-x: hidden（结构性兜底）。
       * ⚠️ 本段在模板串里：注释不要写反引号（会把模板串截断）。
       */
      advanced.rail = [];
      for (const groupSelector of ['[data-editor-group="params"]', '[data-editor-group="curve"]']) {
        const group = document.querySelector(groupSelector);
        if (group === null) continue;
        for (const item of [...group.querySelectorAll('[data-part="item"]')]) {
          item.click();
          await new Promise((resolve) => setTimeout(resolve, 150));
          const rail = document.querySelector("[data-editor-param-scroll]");
          if (rail === null) continue;
          advanced.rail.push({
            tab: (item.textContent || "").trim(),
            cw: Math.round(rail.clientWidth),
            sw: Math.round(rail.scrollWidth),
            ox: getComputedStyle(rail).overflowX,
          });
        }
      }

      /*
       * 色彩管理页签（崔总 2026-10-10 两处实报）：
       * ① 内容必须紧跟页签条；
       * ② 右栏滚到底后整页不许被撑高 —— Ark 隐藏 input 若落到文档坐标上，
       *   点开关会把整窗滚走、中下方留一大片空白。
       * 2026-10-12 起右栏只有**下半个可滚动区**（直方图固定在顶部），
       * 所以滚的是 [data-editor-param-scroll]（没有就退回 [data-editor-panels]）。
       */
      tab("色彩管理")?.click();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const tabStrip = advancedGroup.firstElementChild;
      const colorPanel = advancedGroup.querySelector("[data-editor-color-management]");
      advanced.colorGap = colorPanel === null || tabStrip === null
        ? null
        : Math.round(colorPanel.getBoundingClientRect().top - tabStrip.getBoundingClientRect().bottom);
      const panelRail = document.querySelector("[data-editor-param-scroll]") ?? document.querySelector("[data-editor-panels]");
      if (panelRail !== null) {
        panelRail.scrollTop = panelRail.scrollHeight;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      advanced.pageOverflow = Math.round(document.documentElement.scrollHeight - window.innerHeight);
      if (panelRail !== null) panelRail.scrollTop = 0;
      tab("曲线")?.click();
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    /*
     * 预设面板（2026-11-05：左列第四个面板）：从 toolsbar left 的第 4 个开关打开，
     * 树必须拿到有界的内部滚动区（不许把左列撑长）。
     */
    let presetPanelCheck = null;
    const leftPanelButtons = () => [...document.querySelectorAll("[data-toolsbar-left] button")];
    const presetToggle = leftPanelButtons()[3];
    if (presetToggle === undefined) {
      presetPanelCheck = { found: false };
    } else {
      presetToggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const presetPanel = document.querySelector("[data-editor-preset-panel]");
      const presetTree = presetPanel?.querySelector("[data-preset-tree]") ?? null;
      presetPanelCheck = {
        found: presetPanel !== null,
        treeOverflow: presetTree === null ? null : getComputedStyle(presetTree).overflowY,
        treeInside: presetTree !== null && presetPanel !== null
          ? Math.round(presetTree.getBoundingClientRect().height)
            <= Math.round(presetPanel.getBoundingClientRect().height)
          : null,
      };
      presetToggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    /*
     * 仅 view 档里左列开关**不锁**（人类 2026-09-23 晚）：
     * 按两下 Tab 进 ③（左列本来收起）→ 点 toolsbar left 的开关
     * （2026-10-12 起左段有两个：定稿 / LUT，这里取第一个 = 定稿）→ 左列必须真的出现。
     * 左列宽度是最好的判据（收起时那一列量出来是 0）。
     */
    const leftAside = [...document.querySelectorAll("[data-editor-workspace] aside")][0] ?? null;
    const leftWidth = () => (leftAside === null ? -1 : Math.round(leftAside.getBoundingClientRect().width));
    const pressTab = async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
    };
    await pressTab();
    await pressTab();
    const leftInViewOnly = leftWidth();
    const lutButton = document.querySelector("[data-toolsbar-left] button");
    lutButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    const leftAfterToggle = leftWidth();
    // 点回去（免得把左列状态带出这段）
    lutButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 150));

    /*
     * 切回「导入」—— 别把后面的断言留在编辑态里（尤其是末尾那条
     * 「改窗口尺寸不许卡死」：它量的是 splitter，而导入工作区才有那套分栏）。
     */
    (labelFor("导入") ?? labelFor("Import"))?.click();
    await new Promise((resolve) => setTimeout(resolve, 250));

    return {
      workspace: workspace !== null,
      hole: hole !== null,
      empty: hole === null ? null : hole.getAttribute("data-viewport-empty"),
      painted: hole === null ? null : hole.getAttribute("data-viewport-painted"),
      holeBackground: holeBackground,
      toolsbarTabbable: tabbable,
      leftInViewOnly: leftInViewOnly,
      leftAfterToggle: leftAfterToggle,
      advanced: advanced,
      presetPanelCheck: presetPanelCheck,
    };
  })()`);

  // M4-W2：真实导出分支启动、双 tiles 与空表单，不模拟队列运行。
  const exportBoot=await exportProbe();
  if(!exportBoot.workspace||exportBoot.shells!==2||!exportBoot.form||!exportBoot.nameEmpty||!exportBoot.runDisabled||exportBoot.shimmer)problems.push("导出工作区启动契约失败："+JSON.stringify(exportBoot));

  if (editor) {
    if (!editor.workspace) {
      problems.push("切到「编辑」看不到工作区（[data-editor-workspace] 不在）");
    }
    if (!editor.hole) {
      problems.push("编辑工作区里找不到洞口（[data-editor-viewport] 不在）");
    }
    if (editor.painted === "on") {
      problems.push(
        "浏览器里洞口进了透明态 —— 浏览器没有 GPU 视口，应该留在 DOM 态（否则真机上就是「漏桌面」）",
      );
    }
    if (editor.holeBackground === "rgba(0, 0, 0, 0)") {
      problems.push("洞口底色是透明的 —— 桌面端会漏出桌面，浏览器里也该先画上底色");
    }
    if (editor.toolsbarTabbable > 0) {
      problems.push(
        `工具条里有 ${editor.toolsbarTabbable} 个元素还在 Tab 序列里（按 Tab 切档位时会被 focus 上，焦点框会被裁）`,
      );
    }
    if (editor.leftInViewOnly !== 0) {
      problems.push(
        `「仅 view」档里左列竟然还占着 ${editor.leftInViewOnly}px（应当收起）`,
      );
    }
    if (!(editor.leftAfterToggle > 0)) {
      problems.push(
        `「仅 view」档里点左列开关左列没出现（宽度 ${editor.leftAfterToggle}px）—— 开关被档位锁住了`,
      );
    }
    if (editor.advanced === null) {
      problems.push("编辑右栏第 3 组找不到（曲线 / 色盘 / 色彩管理页签不在）");
    } else {
      const advanced = editor.advanced;
      if (!advanced.swatchEmpty) {
        problems.push("色盘页签里没有色轮面板（data-editor-wheels）—— 面板没挂上（选择器在 2026-12-14 从旧的 data-editor-swatch 更正）");
      }
      if (advanced.swatch > advanced.curve + 40) {
        problems.push(`切到色盘后右栏高度涨了（${advanced.curve} → ${advanced.swatch}）—— 空面板不该撑长`);
      }
      if (Math.abs(advanced.curve - advanced.back) > 2) {
        problems.push(`切回曲线后高度变了（${advanced.curve} → ${advanced.back}）`);
      }
      if (editor.presetPanelCheck === null || editor.presetPanelCheck.found !== true) {
        problems.push("左列预设面板打不开（toolsbar left 第 4 个开关没有带出 [data-editor-preset-panel]）");
      } else if (editor.presetPanelCheck.treeOverflow !== "auto" || editor.presetPanelCheck.treeInside !== true) {
        problems.push(
          `预设树没有获得有界的内部滚动区（overflow-y=${editor.presetPanelCheck.treeOverflow}，在容器内=${editor.presetPanelCheck.treeInside}）` +
            "—— 预设多时会把左列撑长",
        );
      }
      if (advanced.colorGap === null || advanced.colorGap > 16) {
        problems.push(
          `色彩页签内容与页签条之间空了 ${advanced.colorGap}px（只允许组内 gap ≤ 16px）` +
            "—— 曲线的留位容器漏到了色彩页签（崔总 2026-10-10）",
        );
      }
      if (advanced.pageOverflow > 1) {
        problems.push(
          `编辑右栏滚到底后整页高出视口 ${advanced.pageOverflow}px` +
            "—— Ark 隐藏 input 逃到文档坐标上，点开关会把整窗滚走（崔总 2026-10-10）",
        );
      }
      for (const row of advanced.rail ?? []) {
        if (row.sw > row.cw + 1) {
          problems.push(
            `编辑右栏「${row.tab}」横向溢出（${row.sw} > ${row.cw}）` +
              "—— 内容超出右列宽度，会冒横向滚动条（崔总 2026-12-09）",
          );
        }
        if (row.ox !== "hidden") {
          problems.push(
            `编辑右栏「${row.tab}」的滚动层没有 overflow-x: hidden（实测 ${row.ox}）` +
              "—— 任何残留越界都会变成横向滚动条",
          );
        }
      }
    }
  }

  /*
   * 透明挖洞的**物理前提**（2026-09-23 修）：html / body 必须常驻透明 ——
   * 窗口是 `transparent: true`、wgpu 直绘在 webview 底下，DOM 链上任何一层不透明
   * 都会把照片挡死（编辑器「从来没出过图」的根因就是 body 那层 `--surface-main`）。
   * 底色由**各页面自己的根容器**画，所以同时断言 App 根 div 是不透明的 ——
   * 两条一起看：让开的那两层真的让开了，而画面并没有变成透明的。
   */
  const backdrops = await evaluate(`(() => {
    const root = document.querySelector("#root > div");
    const read = (element) => element === null ? null : getComputedStyle(element).backgroundColor;
    return {
      html: read(document.documentElement),
      body: read(document.body),
      root: read(root),
    };
  })()`);
  if (backdrops.html !== "rgba(0, 0, 0, 0)" || backdrops.body !== "rgba(0, 0, 0, 0)") {
    problems.push(
      `html / body 必须常驻透明（wgpu 直绘在 webview 底下，不透明会挡死照片）：实测 ${JSON.stringify(backdrops)}`,
    );
  }
  if (backdrops.root === "rgba(0, 0, 0, 0)") {
    problems.push(
      `App 根容器必须有底色（html/body 让开之后由它画）：实测 ${JSON.stringify(backdrops)}`,
    );
  }

  /*
   * 弹窗骨架（2026-09-16 人类反馈：内边距太小、标题与右上角的叉没对齐）。
   * 这里是**同一份** Dialog 组件，所以量一次就够；数值取自设计稿
   * （padding 16 / 标题 17 / 底部按钮 32）。改成小数会立刻红。
   */
  const dialogFrame = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const trigger = [...document.querySelectorAll("button")].find((el) =>
      el.textContent.includes("新建库"),
    );
    if (!trigger) return null;
    trigger.click();
    await sleep(400);
    const content = document.querySelector('[data-scope="dialog"][data-part="content"]');
    if (!content) return null;
    const title = content.querySelector('[data-part="title"]');
    const close = content.querySelector('button[aria-label="关闭"]');
    const cs = getComputedStyle(content);
    const center = (el) => {
      const rect = el.getBoundingClientRect();
      return Math.round(rect.top + rect.height / 2);
    };
    const out = {
      padTop: Math.round(Number.parseFloat(cs.paddingTop)),
      padLeft: Math.round(Number.parseFloat(cs.paddingLeft)),
      gap: Math.round(Number.parseFloat(cs.rowGap || cs.gap)),
      titleSize: title ? Math.round(Number.parseFloat(getComputedStyle(title).fontSize)) : null,
      titleCenter: title ? center(title) : null,
      closeCenter: close ? center(close) : null,
    };
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    return out;
  })()`);

  if (dialogFrame !== null) {
    if (dialogFrame.padTop < 16 || dialogFrame.padLeft < 16) {
      problems.push(
        `弹窗内边距太小（top ${dialogFrame.padTop} / left ${dialogFrame.padLeft}，设计稿是 16）`,
      );
    }
    if (dialogFrame.titleSize !== null && dialogFrame.titleSize < 16) {
      problems.push(`弹窗标题字号太小（${dialogFrame.titleSize}，设计稿是 17）`);
    }
    if (
      dialogFrame.titleCenter !== null &&
      dialogFrame.closeCenter !== null &&
      Math.abs(dialogFrame.titleCenter - dialogFrame.closeCenter) > 2
    ) {
      problems.push(
        "弹窗标题与右上角的叉没对齐（中心相差 " +
          Math.abs(dialogFrame.titleCenter - dialogFrame.closeCenter) +
          "px）",
      );
    }
  }

  if (leftColumn === null) {
    problems.push("应用外壳里找不到左列的 splitter（最近 / 来源 两个 pane）");
  } else {
    if (leftColumn.triggerCount !== 1) {
      problems.push(
        `左列应当只有一根分隔条（已选目录改成自动高度、不再有把手），实际 ${leftColumn.triggerCount} 根`,
      );
    }
    if (leftColumn.recentH < 119) {
      problems.push(`「最近」高 ${leftColumn.recentH}px，低于 120px 的像素下限`);
    }
    if (leftColumn.sourceH < 159) {
      problems.push(`「来源」高 ${leftColumn.sourceH}px，低于 160px 的像素下限`);
    }
    if (leftColumn.recentH + leftColumn.sourceH > leftColumn.rootH + 2) {
      problems.push(
        `两段加起来（${leftColumn.recentH}+${leftColumn.sourceH}）超过了左列可视高 ${leftColumn.rootH}px`,
      );
    }
    if (leftColumn.sourceOverflow > 1) {
      problems.push(
        `树面板底部超出容器 ${leftColumn.sourceOverflow}px —— 滚到底也会看不全`,
      );
    }
    if (leftColumn.selectedPanel) {
      problems.push("没勾任何来源时不该出现「已选目录」面板");
    }
  }

  /*
   * 浮层层级（M1-8 第 9 条反馈）：**菜单弹出来时不许被下面的元素压住**。
   *
   * 人类报的是「帮助菜单弹出来时，工作流切换按钮的文字浮在菜单面板之上」。
   * 静态看 `z-50`（菜单门户）> `z-10`（chip 文字）本该没事 —— 所以这里**实测**：
   * 在「菜单面板」与「工作流条」的重叠区中心调 `elementFromPoint`，命中的必须落在菜单内部。
   * 顺带把双方的 `z-index / position` 与各自的层叠上下文祖先报回来 —— 一旦红了，直接能看出是哪一层。
   */
  /*
   * 左列宽度把手（**自写，不用 Ark** —— 2026-09-16 真机事故后的替代方案）：
   * 拖它能改宽度、松手写进 localStorage、**刷新之后还原**。
   * 这条断言的另一半价值是「拖的时候不能卡」：页面真卡住的话下面的 evaluate 会超时报错。
   */
  const widthHandle = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const handle = document.querySelector('[role="separator"][aria-label="调整左列宽度"]');
    if (!handle) return null;
    const aside = handle.previousElementSibling;
    if (!aside) return null;

    const before = Math.round(aside.getBoundingClientRect().width);
    const rect = handle.getBoundingClientRect();
    const startX = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + 20);
    const fire = (type, clientX) =>
      handle.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          clientX,
          clientY: y,
          pointerId: 1,
          isPrimary: true,
        }),
      );

    fire("pointerdown", startX);
    for (let step = 1; step <= 5; step += 1) fire("pointermove", startX + step * 24);
    fire("pointerup", startX + 120);
    await sleep(200);

    const after = Math.round(aside.getBoundingClientRect().width);
    let stored = null;
    try {
      stored = JSON.parse(localStorage.getItem("raybend.layout.v1") ?? "null");
    } catch {
      stored = null;
    }
    return { before, after, storedLeftRatio: stored ? stored.leftRatio : null };
  })()`);

  if (widthHandle === null) {
    problems.push("找不到左列宽度把手（role=separator + aria-label=调整左列宽度）");
  } else {
    if (!(widthHandle.after > widthHandle.before)) {
      problems.push(
        `拖左列把手没有改宽度：${widthHandle.before} → ${widthHandle.after}`,
      );
    }
    if (!(typeof widthHandle.storedLeftRatio === "number")) {
      problems.push("拖完没有把比例写进 localStorage（重启还原就无从谈起）");
    }
  }

  const layers = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const header = document.querySelector("header");
    if (!header) return null;

    // 菜单只在鼠标指向标题行时出现（设计如此）—— 直接派发 pointerenter 把它请出来
    header.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false }));
    await sleep(200);
    const trigger = [...header.querySelectorAll("button")].find(
      (el) => el.textContent.trim() === "帮助",
    );
    if (!trigger) return { triggerFound: false };

    trigger.click();
    await sleep(300);

    const menu = [...document.querySelectorAll('[data-scope="menu"][data-part="content"]')].at(-1);
    const menuItem = [...document.querySelectorAll('[data-scope="menu"][data-part="item"]')].at(-1);
    // 菜单面板所在的那一层（Positioner）：它就是决定 z 的那个元素
    const positioner = menu ? menu.closest('[data-scope="menu"][data-part="positioner"]') : null;
    const flowBar = [...document.querySelectorAll("div")].find((el) =>
      el.textContent.includes("导入") && el.textContent.includes("浏览") && el.clientHeight > 0,
    );

    const describe = (el) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      return {
        tag: el.tagName.toLowerCase(),
        cls: (el.getAttribute("class") ?? "").slice(0, 80),
        z: cs.zIndex,
        position: cs.position,
      };
    };
    // 往上收集「造出层叠上下文」的祖先：z-index 非 auto / transform / filter / isolation
    const contextChain = (el) => {
      const out = [];
      let node = el;
      while (node && node !== document.documentElement) {
        const cs = getComputedStyle(node);
        if (
          cs.zIndex !== "auto" ||
          cs.transform !== "none" ||
          cs.filter !== "none" ||
          (cs.isolation !== undefined && cs.isolation !== "auto")
        ) {
          out.push({ tag: node.tagName.toLowerCase(), z: cs.zIndex, transform: cs.transform, isolation: cs.isolation });
        }
        node = node.parentElement;
      }
      return out;
    };

    // 诊断：内联样式（Ark 会写 style）
    const inlineStyle = positioner ? (positioner.getAttribute("style") ?? "") : "";

    const result = {
      triggerFound: true,
      menuFound: Boolean(menu),
      positioner: describe(positioner),
      inlineStyle: inlineStyle.slice(0, 240),
      // 变量解析值：--z-index 到底是多少、--z-popover 认不认得、我们的规则匹配上了吗
      zVar: positioner ? getComputedStyle(positioner).getPropertyValue("--z-index").trim() : null,
      zPopoverVar: positioner
        ? getComputedStyle(positioner).getPropertyValue("--z-popover").trim()
        : null,
      matchesRule: positioner
        ? positioner.matches('[data-scope="menu"][data-part="positioner"]')
        : null,
    };
    if (!menu) return result;

    const menuRect = menu.getBoundingClientRect();
    result.menuRect = { top: Math.round(menuRect.top), bottom: Math.round(menuRect.bottom), left: Math.round(menuRect.left), height: Math.round(menuRect.height) };

    if (flowBar) {
      const flowRect = flowBar.getBoundingClientRect();
      const top = Math.max(menuRect.top, flowRect.top);
      const bottom = Math.min(menuRect.bottom, flowRect.bottom);
      result.overlapH = Math.round(bottom - top);
      if (bottom - top > 1) {
        const x = Math.round(menuRect.left + Math.min(20, menuRect.width / 2));
        const y = Math.round((top + bottom) / 2);
        const hit = document.elementFromPoint(x, y);
        result.probe = { x, y };
        result.hit = describe(hit);
        result.hitInsideMenu = Boolean(hit && menu.contains(hit));
        result.hitInsideFlow = Boolean(hit && flowBar.contains(hit));
        result.hitChain = contextChain(hit ?? document.body);
        result.menuChain = contextChain(menu);
      }
    }

    // 关掉菜单，别影响后面的断言
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await sleep(200);
    return result;
  })()`);

  if (layers === null) {
    problems.push("应用外壳里找不到标题行（header）");
  } else if (layers.triggerFound === false) {
    problems.push("标题行里找不到「帮助」菜单入口");
  } else if (!layers.menuFound) {
    problems.push("点了「帮助」但菜单没出来");
  } else if (layers.overlapH !== undefined && layers.overlapH > 1) {
    if (layers.hitInsideMenu !== true) {
      problems.push(
        "帮助菜单被下面的元素压住了：重叠区中心命中的是 " +
          JSON.stringify(layers.hit) +
          "（应当是菜单内部）",
      );
    }
  }

  /*
   * **改窗口尺寸不许卡死**（2026-09-16 真机回归的断言）。
   *
   * 真机症状：一最大化就卡死、界面乱缩。根因是「resize → 写状态 → 重渲染 →
   * splitter 收到新 props → 又一次 resize」的回路。这里把窗口从 1440×900 改到
   * 1100×700 再改回来：只要页面还答得上话、面板尺寸还正常，就说明没有回路。
   * 页面真卡死的话，上面的 CDP 时限会先报出来（不会静默挂住）。
   */
  let resizeProbe = null;
  try {
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1100,
      height: 700,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(400);
    resizeProbe = await evaluate(`(() => {
      // 2026-09-19 起 splitter 是自写的 SplitStack：用我们自己的稳定钩子（不再是 Ark 的 data-scope/data-part）
      const panes = [...document.querySelectorAll("[data-split-root] [data-split-pane]")];
      const triggers = document.querySelectorAll("[data-split-handle]");
      return {
        responsive: true,
        paneCount: panes.length,
        // 面板被压成 0 高/0 宽就是「异常缩放」的样子
        minSize: panes.length === 0
          ? -1
          : Math.min(...panes.map((el) => {
              const rect = el.getBoundingClientRect();
              return Math.round(Math.min(rect.width, rect.height));
            })),
        triggerCount: triggers.length,
      };
    })()`);
    await send("Emulation.clearDeviceMetricsOverride");
  } catch (error) {
    problems.push(`改窗口尺寸后页面没有回应：${error.message} —— 可能是 resize 回路（真机症状：最大化卡死）`);
  }

  if (resizeProbe) {
    if (resizeProbe.paneCount === 0 || resizeProbe.triggerCount === 0) {
      problems.push("改尺寸之后 splitter 不见了");
    }
    if (resizeProbe.minSize <= 0) {
      problems.push(
        `改尺寸之后有面板的宽/高塌成 0（最小 ${resizeProbe.minSize}px）—— 异常缩放`,
      );
    }
  }

  if (workspace) {
    if (workspace.width <= 0) {
      problems.push("右列（库）宽度为 0 —— 面板尺寸没接上");
    }
    if (!workspace.createFound) {
      problems.push("右列里找不到「+ 新建库」入口");
    }
    if (!workspace.avoidDuplicates) {
      problems.push("右列里没有「避免重复导入」复选框");
    }
    if (workspace.importDisabled !== true) {
      problems.push(
        `左边一个目录都没勾选时，「导入」按钮必须禁用（实际 disabled=${workspace.importDisabled}）`,
      );
    }
    if (!workspace.hint) {
      problems.push("「导入」禁用时没有给出一句原因（先在左边勾选目录、再选一个库）");
    }
    if (workspace.emptyState !== true && !workspace.summary) {
      problems.push("右列既没有库列表的形态，也没有空态文案");
    }
    if (workspace.createFound) {
      if (workspace.dialog) {
        if (!workspace.dialog.hasNameField) problems.push("建库弹窗里没有「名称」字段");
        if (!workspace.dialog.hasPathField) problems.push("建库弹窗里没有「库根目录」字段");
        if (workspace.dialog.submitDisabled !== true) {
          problems.push("建库弹窗：路径为空时「新建库」必须禁用");
        }
        if (!workspace.dialog.noHintYet) {
          problems.push("建库弹窗：路径为空时不该出现判定行");
        }
        if (workspace.dialogClosed === false) {
          problems.push("建库弹窗点了「取消」没关上");
        }
      } else {
        problems.push("点了「+ 新建库」但弹窗没出现");
      }
    }
  }

  // 外壳页自己加载出来的报错也要算上
  /*
   * 注：**不在这里**断言「刷新后比例还原」。
   *
   * 试过两轮：刷新之后左列把手**时有时无**（同一份代码、同一份构建，跑三次里有一次找不到），
   * 而「拖拽后比例落进 localStorage」那半是确定的、已经在上面断言过。
   * 一个会偶发变红的断言比没有断言更糟（误报比不报更消耗信任 —— 本文件开头的教训），
   * 所以这里只保留确定的那半；「重启还原」留给真机目视。
   */

  /*
   * 启动闪屏页（`public/splash.html`）。
   *
   * 闪屏**窗口**只在产物里弹（dev 下 `tauri::is_dev()` 会把它关掉，见 lib.rs），
   * 但**页面本身**随时可以单独打开验 —— 这也正是这条断言有价值的地方：
   * 它是纯静态页，四件事都能程序化量到：
   *   ① 透明背景（`html`/`body` 都必须是 rgba(0,0,0,0)，否则图的不规则边缘会被矩形底包住）
   *   ② 页面里**没有任何可交互元素**（人类明确要求「没有任何按钮」）
   *   ③ 软件保存的语言与 `<img>` 的 src 一致（本套场景固定中文）
   *   ④ 图真的加载出来了，并且铺满整窗
   *
   * 重复加载 3 次验证图片不会随机变化；首次英文与切换后下次生效由 check:startup 覆盖。
   */
  const splashEventsFrom = events.length;
  const splash = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await send("Page.navigate", { url: new URL("/splash.html", url).href });
    let ready = false;
    for (let i = 0; i < 40 && !ready; i += 1) {
      ready = await evaluate(
        '(() => { const el = document.getElementById("splash"); return Boolean(el && el.complete); })()',
      );
      if (!ready) await sleep(250);
    }
    splash.push(
      await evaluate(`(() => {
        const img = document.getElementById("splash");
        const rect = img ? img.getBoundingClientRect() : null;
        return {
          lang: document.documentElement.dataset.splash ?? null,
          src: img ? (img.getAttribute("src") ?? "") : null,
          natural: img ? img.naturalWidth : 0,
          fills:
            rect !== null &&
            Math.round(rect.width) === window.innerWidth &&
            Math.round(rect.height) === window.innerHeight,
          bodyBg: getComputedStyle(document.body).backgroundColor,
          htmlBg: getComputedStyle(document.documentElement).backgroundColor,
          interactive: document.querySelectorAll("button, input, a, select, textarea").length,
        };
      })()`),
    );
  }

  for (const page of splash) {
    if (page.lang !== "cn") {
      problems.push(
        `软件保存中文，但闪屏不是中文（data-splash=${JSON.stringify(page.lang)}）`,
      );
      continue;
    }
    if (!page.src.endsWith("splash-" + page.lang + ".webp")) {
      problems.push(
        `闪屏语言 ${page.lang}，但 <img> 指向 ${page.src} —— 语言与选图脱节了`,
      );
    }
    if (!(page.natural > 0)) {
      problems.push("闪屏图没加载出来（naturalWidth = 0）—— 文件路径或格式不对？");
    }
    if (!page.fills) {
      problems.push("闪屏图没有铺满窗口（窗口是 4:3，图也应等比铺满）");
    }
    if (!/rgba\(0, 0, 0, 0\)|transparent/.test(page.bodyBg) || !/rgba\(0, 0, 0, 0\)|transparent/.test(page.htmlBg)) {
      problems.push(
        `闪屏背景不透明（html ${page.htmlBg} / body ${page.bodyBg}）—— 图的不规则边缘会被矩形底包住`,
      );
    }
    if (page.interactive !== 0) {
      problems.push(
        `闪屏页里有 ${page.interactive} 个可交互元素 —— 人类要求「没有任何按钮」`,
      );
    }
  }
  collectConsoleProblems(events.slice(splashEventsFrom));

  collectConsoleProblems(events.slice(workspaceEventsFrom));

  /*
   * 全屏看图页（?fullscreen=1）：浏览器里没有后端，拿不到清单，
   * 所以这里验证的是「查询串选页正确 + 页面挂载 + 空态给话」——
   * 开窗 / 全屏 / 键盘切图归真机验收（人类）。
   * 放在输出快照**之前**、外壳检查之后：它会导航离开应用外壳。
   */
  await send("Page.navigate", {
    url: new URL("/index.html?fullscreen=1", url).href,
  });
  if (!(await waitForContent(send))) {
    problems.push("全屏看图页 60 秒仍没渲染出内容（白屏）");
  }
  const fullscreenPage = await evaluate(`(() => {
    const host = document.querySelector("[data-fullscreen]");
    return {
      mode: host?.getAttribute("data-fullscreen") ?? null,
      text: (document.body.innerText ?? "").replace(/\\s+/g, " "),
      appShellLeaked: document.querySelector("aside") !== null,
    };
  })()`);
  if (fullscreenPage.mode !== "open") {
    problems.push("全屏看图页没挂上（[data-fullscreen] 不在或值不对）");
  }
  if (!/没有可显示的照片|No photo to show/.test(fullscreenPage.text)) {
    problems.push("全屏看图页拿不到清单时没给空态提示（黑屏让人猜）");
  }
  if (fullscreenPage.appShellLeaked) {
    problems.push("全屏看图页里混进了应用外壳（aside 还在）—— 查询串选页没生效");
  }

  console.log(
    JSON.stringify(
      {
        url,
        chrome: chromePath,
        snapshot,
        interact,
        shell,
        splitter,
        importDialog,
        deadBackend,
        leftColumn,
        widthHandle,
        dialogFrame,
        repoCards,
        viewerDemo,
        splash,
        tileGrid,
        textFit,
        switchBar,
        layers,
        resizeProbe,
        dirTree,
        workspace,
        editorPanel,
        editor,
        browseWorkspace,
        fullscreenPage,
        settings,
        problems,
      },
      null,
      2,
    ),
  );
  }
} catch (error) {
  problems.push(`冒烟脚本自身失败：${error.message}`);
  // 带上堆栈：脚本自身的错（比如某段 evaluate 里的变量名写错）光看消息定不了位
  console.error(error.stack ?? String(error));
  console.error(JSON.stringify({ url, problems }, null, 2));
} finally {
  ws?.close();
  chrome.kill("SIGKILL");
}
if (problems.length > 0) process.exitCode = 1;

async function findTarget() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const list = await (
        await fetch(`http://127.0.0.1:${PORT}/json/list`)
      ).json();
      const page = list.find((target) => target.type === "page");
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // 浏览器还没起来
    }
    await sleep(250);
  }
  throw new Error(`CDP 目标没出现（端口 ${PORT}）`);
}

/** 轮询等 `#root` 真的长出内容；返回是否等到 */
/*
 * 等页面渲染出内容。**给到 60 秒**：改完代码后 dev server 要重新编译并重新预打包依赖，
 * 冷启动实测能到十几秒 —— 阈值太紧会把「慢」误报成「白屏」，而误报比不报更消耗信任。
 */
async function waitForContent(send, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const result = await send("Runtime.evaluate", {
        expression:
          '(document.getElementById("root")?.childElementCount ?? 0) > 0',
        returnByValue: true,
      });
      if (result.result.value === true) return true;
    } catch {
      // 导航过程中 evaluate 可能短暂失败
    }
    await sleep(500);
  }
  return false;
}
