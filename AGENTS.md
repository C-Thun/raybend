# raybend — 项目指南（AGENTS.md）

> 本文件是 raybend 的**项目级 AGENTS.md**，只保留**每次会话都需要**的纪律、命令与索引；
> 细节记忆按主题放在 `.agents/memory/`（§10 有完整索引与记忆体规范），用到再读。
> 全局约定（包管理、URL 书写、称呼等）见 `~/.pi/agent/AGENTS.md`，本文件不重复。
>
> **需要人类做的事**（装工具链、授权、提供样本、目视确认、真机 E2E 等）**直接在对话里说**，
> 不维护「待办清单」文件；需要留痕的写进 `.agents/implementations/` 记录或相应文档，人类做完之后
> Agent 把结论记进同一处。Agent 的验收到**单元测试**为止：单元测试通过即认为功能完成，
> 可以报告给用户去做 E2E 与真实环境确认。
>
> 建立时间：2026-09-15 ｜ 最近重构：2026-11-15（adopt agent-framework v1：记忆迁 `.agents/memory/`、计划迁 `specs/PLAN.md`、`todos/` 退役）
>
> **记忆契约（三条；详规 `.agents/memory/README.md`）**
> ① `specs/PLAN.md` 记「要做什么」，`specs/<unit>.md` 一份工作单元，`.agents/memory/` 记「已知 / 已定 / 为什么」，`.agents/implementations/` 一次改动一条记录。
> ② **一个事实一个家**：细节住在拥有它的文件里，别处只写指针（`路径#章节`），不抄第二份；找东西先看 §10 的索引。
> ③ **先规格后改动**：实现前规格在 `specs/`，改完记录进 `.agents/implementations/`；**进度只认 todo 工具**，任何文档都不维护第二份进度表。
>
> 章节号固定不变（§8 / §9 已并入 `specs/PLAN.md` 与 `.agents/memory/FINISHED.md`，号位留空不重排，跨文件 `§N` 引用按号查）。

---

## 1. 项目定位

raybend（中文名**「光伴」**，产品名 `RayBend`）是一个**相片管理软件**，目标是成为 ON1 Photo RAW 这类商业软件的优秀开源替代。

**命名规则**：开源/技术侧一律小写 `raybend`（仓库名、路径、URL、存储键、包名）；
**对外产品宣称英文一律 `RayBend`**（界面文案、官网、安装包与窗口标题、分享卡片）；中文名「光伴」。
两层不互相渗透：官网页面上不出现小写 `raybend`（域名与仓库链接除外，那是 URL）。

- **主战场**：相片管理全流程——导入 → 浏览 → 评级/打标 → 筛选/搜索 → 集合整理 → 导出。
- **编辑已是第一阶段主线**（2026-09-21 重排）：M3 = GPU 显影工作台，同一界面对 RAW/JPG 做无损编辑，
  含常规调整、CUBE LUT、SOOC/issue；路线见 `specs/PLAN.md`，技术方向见 `.agents/memory/FUTURE.md` D 节。
- **平台**：Windows 优先（Win10/11）；macOS / Linux 属远期。
- **相机支持策略**：不追求最新机型即时适配，跟得上主流即可。
- **许可**：**AGPL-3.0-only**（见根下 `LICENSE`）。本项目主体是本地桌面应用，AGPL 的网络条款只在「对外提供网络服务」时咬合；它带来的好处是 rawler（LGPL-2.1-only）、darktable / RawTherapee（GPL-3.0）与 RapidRAW（AGPL-3.0）的代码都可合法复用。项目以开源方式发布，不计划闭源收费。
- **设计立场**：要有行业软件的质感，但不做 20 年前那种拥挤界面；主动吸收 Web 应用的易用性与高可视化特性。不做 Affinity 的克隆，也不是 Web 应用的桌面壳。

---

## 2. 硬约束（不可违反）

> **工作方式**：通过理解用户给出的需求提示，优先通过阅读代码了解事实，避免盲猜。
> 运行期行为、崩溃与现场证据这类代码之外的问题，见 §5.7 提供的工具。

1. **发布与推送必须由人类执行**：`git push`、打 tag、生成/上传发布物、上传到任何包注册表，全部由人操作。
2. **commit 可由 Agent 自行管理**：提交信息用中文，格式 `<type>: <subject>`。
3. **工具链只有 pnpm + cargo**：前端与脚本用 pnpm，Rust 用 cargo。禁止 npm / yarn / bun 或混用锁文件——仓库只允许 `pnpm-lock.yaml` 与 `Cargo.lock`。（`npm install -g` 仅限本机全局 CLI 工具。）
4. **前端不写图像算法**：像素、色彩空间、视口变换、渲染管线全部属于 Rust。前端只负责交互状态、矢量覆盖层与 UI。
5. **不引入 SolidStart**（桌面应用无 SSR 需求；Start v2 面向 Solid v1，与 Solid 2 不配套）。
6. **设计稿纪律（paintress）**：界面设计稿用 **paintress**（MCP 工具 / CLI）读写，存 `design/`，
   每个稿配**同名 `.md`**；**四份主稿已于 2026-11-15 转为 `.ptr`**；`.pen` 只作历史兼容（不再新增）；
   **不再使用 Pencil**（pen.dev 编辑器与 CLI 都已弃用）。
   工具用法、节点 schema 与坑见 `.agents/memory/PAINTRESS.md`，纪律见 §5.1。
7. **实施记录纪律**：每次编写/改动完成后在 `.agents/implementations/` 写一份记录（§5.2）。
8. **测试分工——Agent 验收到单元测试为止，E2E 归人类**：编译与单元测试通过即认为功能完成，可以报告给用户去做 E2E；GUI 交互与视觉正确性、多显示器与 DPI、真实照片库、性能体感、色彩正确性由人类在真实环境确认。报告必须区分「单元测试已验证」与「未经人类验证」。E2E 自动化须写成可重复执行的测试代码，不临时手跑。
9. 新增顶层框架或大型依赖前在会话中讨论，候选方案登记到 `.agents/memory/FUTURE.md`。
10. **单元测试必须齐备**（交付模块必须同时交付测试）：覆盖边界（空输入/单元素/上下限/非法值/Unicode 与中文/超长路径/大小写规范化/并发竞争/溢出截断），`cargo test` 与 `pnpm test` 保持秒级；重负载降为小规模合成数据或 `#[ignore]` 手动基准。
11. **遇到难题：反复尝试未能突破的可以跳过、记录、继续走**。这是防死胡同的出口，不是遇难即跳。能绕过就把「问题 + 绕法 + 风险」写进 `.agents/implementations/` 并在对话里说一声；绕不过去（继续会踩空或污染已完成部分）可以做其它能做的，攒到没有可开工任务时汇总请求协助。判据是「绕过之后剩下的事还成不成立」，不是「难不难」。**进度只能往前走。**
12. **复用优先**：同一能力只允许一套实现，「两种表达」本身就是 bug。动手前**研判有哪些可复用的子模块**，
    再到仓里找（**基础组件清单见 §12**、`lib/`、同类工作区那份）→ **读它的源码**（读，不是猜）；有 → 改它、一般化它，
    **绝不写第二份**；没有 → 才新建，并在 `.agents/implementations/` 写清「为什么现有的扩不了」+ **把新基础组件补进 §12**。
    ❗**用户指定参考哪个功能时，全部精力用于复用那份参考**，不许照着重做（2026-10-11 教训：让参考 export 的
    拖动，结果写了第二套 —— 尺寸/透明度/命中方式全不一样，用户看到「同一个手势两个效果」）。
    **画稿与既有实现冲突时以既有实现为准**（画稿定「要什么」，不定「另一套怎么写」）。重构是日常动作。
13. **本地应用实时性优先，丢掉 web 式缓存思维**：桌面程序外部的磁盘状态会变，「载入一遍不动」是错的；默认每次进入/展开/重读重新读盘（readdir 是微秒级）。要防的是「疯狂扫描」（同秒反复全盘扫描、无上限递归），不是多扫几遍。实时性与性能冲突时，把「多久算过期」写出来让人类拍板。
14. **一轮清单要连续做完**：人类给一批事项 = 一直做到没有可做的。停下的正当理由只有两个：
    真需要人类协助（直接说）、继续会踩空或污染已完成部分。中间只写 `.agents/implementations/`，不逐项请示（§5.5）。
15. **新功能必须评估命令体系接入**：用户可触发的功能登记进 `features/commands/catalog.ts` → 命令面板（`Ctrl+K`）/
    快捷键设置 / 菜单；❗**默认热键或明确留空（写明理由）在同一次改动里给出**，不做事后审计
    （选键过 `lib/commands.ts::detectConflicts` 与 `lib/key-chords.ts::RESERVED_CHORDS`，文案走 `keyLabel`/`formatChord`）。
    不接入的，实施记录要写理由。
16. **数据库 schema 变化只走现有迁移框架**（`crates/raybend/src/store/migration.rs` + `store/migrations/*.sql`）：版本闸门、`VACUUM INTO` 迁移前快照、逐条事务、完整性检查。禁止启动时临时 `ALTER`、另造迁移通道、静默删库重建；localStorage 等设备级偏好用**版本化 key + 显式一次性迁移**。
17. **Solid 壳组件透传 children：`untrack` 写在插入点**——`{untrack(() => props.children)}`（就写在 JSX 那一行）；**禁止**提到组件 body 里提前求值。A/B 两面的完整教训、判据与回归脚本见 `.agents/memory/ARCHITECTURE.md` §9。
18. **禁止全盘搜索**：不许 `find /`、`grep -r /` 这类从根往下的扫描（会把 `/mnt` 一起卷进来）。查询从本仓开始；第三方源码走确定路径：cargo 依赖在 `~/.cargo/registry/src/index.crates.io-*/`、pnpm 依赖在仓内 `node_modules/`、参考实现在 `/home/andares/repos/refers/<name>/`；不确定路径时 `ls` 父目录一层。
19. **新增/改动功能必须同步评估 XMP 侧影响**（崔总 2026-09-30 定）：凡是改动会进 sidecar 的数据（编辑栈 / issue / 评级 / 色标 / 标签 / 文字 / 地点等）或其存储布局（目录、命名、`_RAW/` 规则），必须在**同一次改动**里判断并接好对 XMP sidecar 写出与读回的影响（规格：`specs/xmp-sidecar.md`），**不得延后欠账**——例：将来改地理位置功能的落地方式时，`photoshop:` / `Iptc4xmpCore:` 那一侧的映射要一起动。**新增无损编辑参数按 §13.1 的固定清单走**（参数表 → 渲染 → 版本 → XMP 归类 → 测试）。
20. **界面不加「不带变量的固定说明文字」**（崔总 2026-10-08）：判据是**这句话里有没有随数据变化的量**
    （名称/日期/数量/状态）。带变量的留（`RAW · 2026-10-08`、`已选择 3 张`、讲清「这一次」为什么不行）；
    对每次都一样的注解去掉（`固定不可编辑`、`工作副本 · 自动保存`），要解释概念就进 `docs/` 或 hover 提示。
    与「界面文案零硬编码」（§11.1）不冲突：那条管文字**怎么进**语言包，这条管**该不该出现**。
21. **编辑器的快照只在 confirm 时建立**（崔总 2026-10-09）：`EditorWorkspace.confirmEdit` 是**唯一**建立快照
    （撤销栈条目）的入口；拖动只发内存参数给渲染线程，**绝不落库**。每加一个编辑功能，列出它的「操作节点」
    （松手 / 归位 / 重置 / 选择 / 开关 / 应用 / 工具确认…），全部接到 `onConfirm` 并补进 `confirmEdit` 的节点清单
    —— 漏一个，撤销就会跳步。工具草稿类（如旋转角度）的 confirm 是工具的「确认」那一步；载入/换照片的自动纠正
    不算用户操作（这两类在清单里写明）。反查法：看 profile 结构里每一项（`values`/`curves`/`lutId`/`lensProfile`/
    `sourceBase`/`geometry`/`color`…），列出会改它的 store 方法，再找 UI 调用点 —— 这就是完备集合。
    抓手：`confirmTick`/`confirmNote` 与 `console.debug("[editor] confirm", …)`。
22. **长文本收尾一律渐隐，不用省略号**（崔总 2026-10-10）：宽度受限的文字超长时用**右缘渐隐截断**，
    不再用 `text-overflow: ellipsis`（Tailwind `truncate`）。工具在 `src/styles/fade.css`：
    `.fade-x-end`（20px）/ `.fade-x-end-sm`（8px 小元素）/ 盒子随内容收缩时**必须**配 `.fade-x-end-fit`。
    边界：元素自带底色时在内部包一层只放文字的 span（mask 上在带底色的元素上会把底色一起淡掉）；
    居中文本的溢出左端仍是硬裁（已知取舍）。存量改到哪儿顺手收敛到哪儿。

23. **改动前做足影响调研**（崔总 2026-10-11）：软件越完善，一个改动牵动的模块越多（做回收站就要同时动扫描、
    目录同步门禁、目录树、缓存、XMP 侧车、命令注册）。动手前列「会碰到哪些模块 / 调用方」，改完逐项核，
    结论写进 `.agents/implementations/`。

24. **库外（import）与库内是两套口径：import 一律 JPEG、不碰缓存、窗口优先**（崔总 2026-10-11 定）：
    动手前问「这段代码服务哪个场景」——import 面对的是**外部目录**（相机卡 / SD 卡 / 待入老库 / 临时盘），
    **导入完就不会再访问**；库内（浏览 / 编辑 / 导出）相反：有 catalog + 缩略图缓存，同一张图会被反复看几十次。
    * **小图格式**：库内 **384 小图 AVIF q80 / 4:4:4**（每库 15 万张 / 2 GiB 预算，2026-10-25 定）；
      **1920 预览与真身仍 AVIF q90**。**import（来源目录 / 未入库）一律 JPEG** —— 那里要的是「最快出现」，不追求画质与体积。
      给 import 做 AVIF 是纯负优化（实测单张编码 118 ms vs JPEG 3–5 ms，依据 `.agents/implementations/2026-10-11_import-tiles-diagnosis.md`）。
    * **禁止在来源目录上折腾缓存**：预热 / 持久化 / 失效策略 / 命中率 / GC 都不是 import 的课题 ——
      SD 卡导入完就清、临时目录不会回来、thumbcache 那套在 import 里没有有效期可言。
      用户看到的「越优化越慢」就是这么来的。
    * **库外的图只活在进程内存里**（2026-10-11 定）：`thumbnail::memory::SourceThumbs` 两档 ——
      缩略图（384）256 MB 字节上限、**真身**（该图自己的像素）10 张；键含**文件身份**（大小 + mtime），
      换卡 / 覆盖保存自动不命中。**库外一行都不许写库内 `thumbs.db`**（库内那份在
      `<库根>/cache/thumbs.db`，跟着库走；旧的全局 `_sources/thumbs.db` 升级时一次性删除）。
    * **import 没有 1920 这一档**：占位直接用 384 顶着，真身随后补（位图 = 原文件本身，RAW = 完整解码）。
      规格 `specs/thumbnail-tiers-and-import-memory.md`（全局缩图只剩 384 / 1920 两档，192 已取消）。
    * **import 只有一道题**：怎么最快把**窗口内那几屏 tiles** 显示出来。判据（拿不准按它拍）：
      ① **只读必要的**（tiles 要的就是 文件名 / 类型 / 小图 / 方向，其它点中再拿）；
      ② **只保证不显示错的信息**，画质可以让步（低质小图、内嵌预览都行）；点中了再读那张的真东西；
      ③ **窗口优先（viewport-first）**：取数与生成以**当前窗口**为第一优先，窗口外的请求必须能撤（滚出去就撤）；
      ④ **不许卡**：不允许界面无响应 —— 真要等就上过渡（占位 / 低质顶上、随后补真 / 转圈）。
    * **变化点清单法**（选中 / 进 view / 切图前列出）：把会变的界面元素逐条列出来
      （`flowinfo` 的 EXIF、尺寸 / 类型 / 规格标记、预览底图…）→ 每条写清「从哪取、要多久、会不会阻塞」→
      阻塞的必须在同一次改动里配过渡，**不许欠账**。
    * 做法上**做减法**：能删的工作删掉（不读、不编码、不做缓存），剩下的才谈调度（窗口优先、离开即撤）。
      加缓存 / 加预热 / 加队列不是本场景的答案 —— 回到「最早那一版为什么够快」（import 第一版小图就是 JPEG q82）再谈优化。

25. **看图没有「档位」**（崔总 2026-10-11 定案）：任何看图的地方（browse view / compare / 全屏 /
    editor 视口）**一律原图像素** —— 不存在「预览档 / 全尺寸档」「按需升档」「拖动时用小一号的图凑」
    「按缩放档位选凑合尺寸」这类机制；见到了就删，不要再商量。
    ❗**缩放 / 平移 / 适应窗口 / 100% 是纯视口变换，永远不重新出图、不弹载入提示**。
    代号曾是 `render/tier.rs`（已删除）、`specs/HANDOFF-2026-09-24-*` 的档位部分（已废弃）。
    要提速只能从管线、缓存、调度上想办法 —— **不许用「小一号的图」换时间**。
26. **每次看图只允许一次载入**（崔总 2026-10-11）：一次「载入」= 从打开/切到某张照片到它按原图
    画上屏。任何**可能触发第二次载入**的路径都禁止存在（缩放、窗口尺寸、DPR 变化、对比进入、
    全屏打开、参数调整…都只能复用已画好的图）。「正在载入…」提示只属于**换照片**这一件事。
    占位图（1920 / 384）只允许作为**载入期的过渡帧**：一次、被原图原地替换、绝不成为终态。

27. **编辑区（`area`）的边界 = 管线的阶段边界**（崔总 2026-10-31 定）：一张照片的编辑栈是一叠 `area`，
    层内**只允许逐像素操作**（影调 / 色彩 / 曲线）；镜头、降噪、锐化、局部色调（`dynamicContrast`）、
    基础曲线 / 机型档案、LUT、色彩管理、几何都是**全局阶段**，不进层。理由不是界面取舍而是渲染结构：
    层内全逐像素 ⇒ **合成不需要中间图**，一个像素里内循环走层即可，`map_rows` 的行并行与缓存签名都不用动；
    一旦给层塞进邻域算子，就要引入 N 份 RGBA16 中间缓冲（20MP 一张 160MB），架构立刻崩。
    规格 `specs/editor-area.md`。

28. **窗口还原只判断一次、三种操作、不循环**（崔总 2026-10-31 定）：关闭时把主窗口的
    **四角点位占所在屏工作区的比例** + 屏幕身份写入 `windows-state.json`；启动在 `show()` 前
    只做一次「记录在不在 + 四角比例是否 0–1 + 原屏是否可识别」判断，然后只执行
    **还原 / Shift+最大化回退 / 最大化** 之一。每个操作末尾做一次 titlebar 保底；
    最小尺寸单边保底后放不下就到此为止——**不许**再判一次、再换布局重试。
    最小化关闭 = 清除记录；最大化关闭 = 该屏最大化；崩溃保留上次正常关闭的文件。
    规格 `specs/window-restore.md`。另：产品禁止双开（单实例插件，dev 除外）。

28. **硬性上限集中登记**（崔总 2026-10-31 定）：凡是**为性能 / 面板体积 / 侧车体积**设的硬上限
    （LUT 链 8 层、单张定稿 32、编辑区 32 层、标签 5000 …），必须在**同一次改动里**登记进
    `.agents/memory/LIMITS.md`，并写清「代码唯一真相在哪 / 到顶时的行为 / 为什么是这个数」。
    同一个上限**只许有一个常量**，别处引用它；改上限 = 改一处代码 + 改那一行表格。

29. **错误与提示只走统一消息通道**（崔总 2026-11-01）：操作失败 / 落库失败 / 取样失败 / 读库失败
    一律 `Toast`（`props.toast.show`，组装层建、往下传），**禁止**在工作区与面板里随手塞内联红字。
    唯一例外是**对话框内的表单校验**（错误属于那个字段，弹到背后的 toast 看不到）。
    自查：`grep -rn 'text-danger' src` 命中的应当是图标 / 危险按钮配色或对话框内联校验。
    口径与判据见 `.agents/memory/COMPONENTS.md` §3.4。

30. **执行任何指令前先估它的磁盘压力**（崔总 2026-11-05 定，真机事故）：开发机是 WSL，仓库与
    `target/` 都在虚拟盘上 —— **一条命令的代价能差几个数量级，判据在「遍历范围」，不在命令名字**。
    * 动手前先问三句：**它要碰多少个 inode？我是不是在遍历根本不需要的东西？能不能把范围缩到具体文件 / 目录？**
    * **禁止对着大目录做全量遍历**：`du -sh target`、`du -sh node_modules`、`du -sh /tmp`、
      `find` 整个仓、`grep -r` 整棵树 —— `target/` 十几万文件、`node_modules/` 十万级、
      `~/.cargo/registry/` 几十万，**一条就能把磁盘队列打满、整机卡死**（2026-11-05 就是 `du` 干的）。
      要看体积就 `du -sh <具体子目录>`；拿不准就先 `ls` 一层。
    * **查代码先缩范围**：给 `rg` 明确路径（`rg pattern src/features/browse`）、或先 `symbol_search` /
      直接读文件；不要「先全仓扫一遍再说」。与 §18 是一族：**那条管起点（不许从根往下），这条管范围**。
    * **重命令一次只跑一条**，别把几条 `bash` 并发丢出去（cargo / `node --test` 默认吃满全部核，
      并发时互相踩 I/O 与内存，表现是磁盘 100% 而 CPU 只有一成）。
    * 这条**不管验证本身**：该跑的 `pnpm test` / `cargo test --workspace` 照跑。管的是**无必要的、游走的**
      遍历 —— 区别在「已知必要的整批工作」与「为了看一眼而扫一整棵树」。
    * 旁证：`df` 看的是**容量**，与这件事无关；磁盘 100% 是**队列 / 换页**，只看遍历了多少东西。

31. **重载操作且回退成本高的，一律要给提示拦截，不能太轻易操作；同时优先选择是不做回退**（崔总 2026-12-23 定）。
    判据是**两个一起看**：这个动作会不会改写一批已有数据（跨库文字、规则、文件、关联），以及
    事后能不能便宜地撤回。两者都成立就是「重载」—— 必须先弹确认、写清后果（会动什么、能不能撤销）。
    * **优先不做回退**：撤销 / 回滚是另一套机制（撤销栈、快照、事务回滚），代价与风险都远高于
      一次确认。默认**不做**，要做得先单独讨论；确认弹窗里写明「不可撤销」比假装能撤销好。
    * 已有先例：标签**改名 / 合并**（`TagRenameDialog`，写文字迁移日志 + 改自动桶规则 + 重写 sidecar）；
      删除相片桶；清空回收站；真删。
    * 反例（不需要拦截）：单张打标、单张摘标签、开关某个偏好 —— 代价低或天然可逆。
    * 这条管的是**交互门槛**，与 §2.15（命令体系接入）、§2.29（错误走统一消息通道）不重叠：
      确认弹窗属于对话框内的流程，不是错误提示。

---

## 3. 版本基线

版本表（每层选型 + 版本 + 备注，含 `website/` 是另一套选型的提醒）在 **`.agents/memory/ARCHITECTURE.md` §5**。
数字的唯一来源是 `package.json`、`Cargo.toml`、`rust-toolchain.toml`；改版本时同步那一处。

---

## 4. 目录结构

```text
raybend/
├── AGENTS.md                  # 本文件：每次会话的纪律核心与索引
├── README.md / README.zh-CN.md # 对外说明（给用户/访客）
├── LICENSE                    # AGPL-3.0 原文（留在根下：GitHub/SPDX 识别）
├── THIRD-PARTY-NOTICES.md     # 第三方许可登记（根下）
├── .agents/                   # agent 专用材料（不进产品；入口 `.agents/README.md`）
├── .agents/memory/            # ★ 记忆库：文件主名全大写（索引见 §10，规则见其 README.md）
├── .agents/implementations/    # 实施记录：YYYY-MM-DD[_HHMM]_<简述>.md（首行带时间）
├── .agents/prompts/            # 功能口述原文（.pd，模块功能意图的原始输入）
├── .agents/uat/                # 验收账本 ledger.jsonl（只由工具 / 页面写）
├── specs/                     # 计划与规格：PLAN.md（路线 + 未完成项）+ <unit>.md（单工作单元）
├── design/                    # 设计稿：xxx.ptr + 同名 xxx.md 成对（另有 __preset.ptr / __components.ptr）
├── docs/                      # 给用户/开发者看的信息类文档（指南、手册、发布说明）
├── legal/                     # 协议原文与许可数据（第三方许可文本、overrides）
├── src/                       # 前端（Solid + Tailwind）
├── src-tauri/                # Tauri 外壳（package.name = "raybend-desktop"）
├── crates/raybend/            # 核心库（不依赖 tauri）
└── website/                   # 官网（独立技术栈，见 website/AGENTS.md）
```

**分层原则**：`src-tauri` 只做「窗口 + WebView + 命令转发」薄壳，业务逻辑全部在 `crates/` 内且**不依赖 tauri**（为 Tauri 3 迁移与 CLI/无头模式留路）。前端分层与依赖方向见 `.agents/memory/ARCHITECTURE.md` §0–§4。

### `website/` 是官网，不是应用本体

独立技术栈（SolidStart 2.0 + Solid 2.0 + Tailwind v4 + Lucide，纯静态站）、独立依赖、
GitHub Actions → Pages 发布，**不进** `pnpm release` 流程。细则见 `website/AGENTS.md`。

---

## 5. 纪律细则

### 5.1 设计纪律（`design/`）

- 命名：`design/<模块>-<视图>.ptr` 与同名 `.md` 成对（历史 `.pen` 已全部转换，仅 git 历史里存在）；`.md` 至少含视图用途、区域划分、控件、状态（默认/hover/激活/禁用/空态/加载态）、交互与快捷键、与其它视图的跳转关系。
- **工具只有 paintress**（2026-11-12 定）：`.ptr` / `.pen` 的读、写、校验、渲染、截图一律走 paintress（MCP 工具或 CLI），
  **不再使用 Pencil**。它直接读写磁盘、无需打开编辑器、Agent 可自行新建文件；用法与坑见 `.agents/memory/PAINTRESS.md`。
- **设计稿在前**：界面实现前出设计稿（`.ptr`），人类定案后才写代码；实现中要偏离设计，改设计稿之后再改代码。
- **改稿的固定收尾**：`validate` 通过 + 截图自检 + 实施记录写清帧名与节点 id；截图只是 Agent 自检，不等于人的真机验收。
- **纯尺寸差异不算偏离**：尺寸令牌以 `src/styles/tokens.css` 为准（`.agents/memory/DESIGN.md` §8.4）。

### 5.2 实施记录纪律（`.agents/implementations/`）

- 命名 `.agents/implementations/YYYY-MM-DD_<简短描述>.md`；内容开头必须写明确切完成时间（精确到秒）。
- 正文至少含：改动范围、涉及文件、关键决策与理由、遗留问题；验证方式属可选项——跑了什么命令、看到什么结果，或读了哪些代码、得出什么结论，有一样写清楚即可。
- 一天多次改动写多个文件，不堆叠进同一文件。

### 5.3 构建与质量门

```bash
# —— WSL 侧（日常开发）——
pnpm install
pnpm tauri dev            # Linux/webkit2gtk 窗口（WSLg 显示）
cargo check --workspace
pnpm test:rust            # = cargo test --workspace + 自动擦屁股；❗范围必须是 `--workspace`
pnpm lint:rust            # Rust clippy（--all-targets + AI feature）；我们的警告是 error（见下）

# —— 前端质量门（改完就跑）——
pnpm typecheck && pnpm test
pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n
pnpm build

# —— 运行时冒烟（需另一终端 pnpm dev）——
pnpm smoke:ui [url]

# —— Windows 侧（真实产品环境；日常用封装脚本）——
pnpm debug:win             # build + 跨编译 + check:win + 运行（含 dav1d 环境）
pnpm check:win             # 产物时间与内容核对（见下）
pnpm check:diagnostics     # 诊断层真机冒烟（日志/崩溃记录/导出报告，用法见 .agents/memory/DEBUGGING.md；需 debug:win 产物）
pnpm release [patch|minor|major] --win-msi ...   # 或 --win-nsis（可组合）；打包/publish 由人类执行
# ❗ release 只在**任务清单里真有发版任务**时才跑（崔总 2026-09-28 定）：
#    给崔总出测试产物用 pnpm debug:win（快）；release 一次 15 分钟起，还会顶版本号。
```

**关键红线**（完整排障手册、十条硬规矩与事故案例在 `.agents/memory/ARCHITECTURE.md` §8）：

- **构建 Windows 前必须完成 `pnpm build`，构建完必须 `pnpm check:win`**——`dist/` 是编译期嵌进 exe 的；
  「主程序新、worker 旧」也要防（`-p raybend-desktop -p raybend` 一起建，协议版本握手会报错）。
- Windows 构建产物必须落在 Windows 本地盘（debug 默认 `C:\rb-target\...`；release 自动探测 `%LOCALAPPDATA%\raybend\build`，可用 `--win-dir` 覆盖）；跨 WSL 传环境变量用 `WSLENV`；
  `--features custom-protocol` 必须加（否则白屏）；启动 exe 直接用 `/mnt/c/...` 路径，不经 `cmd start`。
- dav1d 静态库环境变量已封进 `scripts/lib/dav1d-win.mjs`，别在别处再写一份。
- `pnpm clean:win` / `clean:wsl` 清理只进不出的 target 产物（cargo 从不回收旧单元）。
- **Rust 测试一律走 `pnpm test:rust`**（2026-11-05 定）：它就是 `cargo test --workspace` + 收尾两件事
  —— `prune-examples`（秒级，每次都跑）与 `clean-target --if-stale-days 7`（每周一次）。
  裸跑 `cargo test` 会让 `examples/` 无限累积：实测积到 **895 个条目 / 23.6 GiB**（单个二进制
  ~220 MB，旧 hash 版本 cargo **永不删除**）。`prune-examples` 只删带 `-<16位hash>` 的旧版本、
  保留规范名那一份，**不编译**；实测删后再 `cargo build --example` 只需 **2 秒**（复用产物，
  仅恢复硬链接）。`cargo test -p raybend xmp` 这类子集测试也走 `pnpm test:rust -p raybend xmp`。
- **`pnpm clean:wsl` 现在由 `debug:win` / `release` 自动带（7 天闸门）**（2026-11-05 定）：
  处理 `deps/` / `incremental/` 里的旧变体（实测同一份 `libtoml` 有 **21 个 rlib 变体**）。
  清单要跑两段 cargo（1–2 分钟），所以不适合每次编译都跑；手动深清用
  `pnpm clean:wsl --if-stale-days 0`。
- **自己代码的 warning 是 error（2026-12-27 定，`warnings = deny`）**：规矩写在仓库根 `.cargo/config.toml`
  的 `[build] rustflags = ["-D", "warnings"]`（`release` 镜像会自动同步它，所以 Windows 发版构建同效）。
  - 有意保留的警告写成 `#[expect(lint, reason = "…")]`，**不写 `#[allow]`** —— 警告消失后
    `unfulfilled_lint_expectations` 会变成 error，allowlist 不会腐烂。
  - ❗**不要**把 `warnings = "deny"` 写进 `[workspace.lints.rust]`：它会被内联进发到 crates.io 的
    `Cargo.toml`，下游构建会因未来 rustc 的新警告而失败（2026-12-27 实测）；`.cargo/config.toml` 不进包。
  - registry 依赖不受影响（cargo 给它们传 `--cap-lints allow`）。`RUSTFLAGS` / `CARGO_BUILD_RUSTFLAGS` /
    `CARGO_ENCODED_RUSTFLAGS` 会按 Cargo 优先级覆盖这份配置 —— 发版前门与预演会查实际生效的那一层有没有被旁路。
- **Rust 测试门只认 `pnpm test:rust`（底层 `cargo test --workspace`）**：`cargo check --workspace` **不编 `#[cfg(test)]` 目标**，
  `cargo test -p raybend` 只编主库 lib —— 新增的 crate / bin 的测试目标会整个漏掉。
  2026-10-12 事故：`crates/raybend-crashpad` 的测试从诞生（e0f61c4）起就编不过，
  直到另一个会话跑 workspace 全量才发现；当时实施记录里那条「passed」是**编造**的。
  报「cargo test 全绿」时必须写清范围与命令原文。
- 换图标后「看起来没换」多半是 Windows 图标缓存——用 exe 资源字节比对判定，别用眼睛。
- **构建 / 发布进行中禁止改动工作树**（2026-10-15 首发事故）：`pnpm release` 与 `release:publish`
  都按**构建时的文件快照**校验工作树（`raybend-build.json` 的 `sourceFiles` + 版本文件逐字节比对），
  期间**任何**工作树改动（哪怕只给 `package.json` 加一行脚本、哪怕已提交）都会让发布在校验处中断，
  而且失败回滚会与已提交内容冲突（聚合错误把真实原因吞掉）。判据：动仓库前先看 `.release/build.lock`
  与 Windows 镜像侧 `source.lock` 是否存在；存在就等它结束。
- **命令的磁盘代价先估再跑**（§2.30）：仓库与 `target/` 都在 WSL 虚拟盘上，`du` / `find` / `grep -r`
  扫大目录**一条就能把整机 I/O 打满**（表现是磁盘 100%、CPU 只有一成、所有进程卡住）；
  看体积用具体子目录，查代码用具体路径。

### 5.4 规划纪律

- **一次规划只覆盖一个工作单元**（最小颗粒度 = 一个波次）；`specs/PLAN.md` 只做路线级描述，
  具体方案开工前写入 `specs/<milestone>-<单元>.md`；不提前细化未开工单元。
- 完整规划原则见 `specs/PLAN.md` §0。specs 里的勾选项是**验收清单**：做完即勾、状态如实；
  工作进度的唯一事实来源是 `todo`（全局纪律）。历史文件中对 plannotator 的提及是当时流程的记录，不回改。
- 目录名沿革：`specs/` 原名 `plans/`（2026-09-26 改名）；`.agents/implementations/` 历史记录里的旧写法不改。

### 5.5 连续工作范围

- 规划任务列表用 pi 的 `todo` 工具（单份事实来源，纪律见 `~/.pi/agent/AGENTS.md`）。
- **进度要如实、要及时**（崔总 2026-10-12 强调）：完成一项就**当场**把它标成 `completed`，
  不要攒到最后一起标；没做完的（测试红、实现半截、卡在未解决的错误上）不许标完成 ——
  卡住了就新建一条记录阻塞项。开工一项就标 `in_progress`，让人随时能看到「现在在做什么」。
- **规划好后必须做到列表任务全部无法进行时再停下**；无法进行的判据：需人类介入（E2E、授权、设计意图缺失等），或同一任务尝试超 5 次仍难解。
- 此时**不是停止工作**：跳过卡住的部分，继续做清单里其它能做的，直到只剩需要人类协助的部分，再一次性汇总汇报。

### 5.6 评审纪律（`.agents/memory/REVIEW.md`）

`REVIEW.md` 记「每轮 review 的判断、取舍与去向」，只记结论与落点，**规格正文写回拥有它的那份文件**；
维护规则见该文件 §0。结论归人类拍板，Agent 不得把「待决」自行改成「已采纳」。

### 5.7 可选工具：真机直连与日志 / 崩溃记录

这两个工具补充代码与需求之外的事实，需要时按 `.agents/memory/DEBUGGING.md` 操作：

- **真机直连（CDP）**：在正在运行的 Windows 应用里看 DOM、拦 IPC、驱动界面；针对特定难题的深入排查，不是常态。
- **日志与崩溃记录**：日志的位置与判读、崩溃（panic / 硬崩溃）的辨认、错误报告导出。

两条边界：**不许自己搭隧道**，仓库里已有现成通道；**诊断只看不改**，拉起的实例会锁住 exe，收工时记得收。

---

## 6. 架构决定（正文：`.agents/memory/ARCHITECTURE.md` §6）

完整论证（6.1 渲染架构 / 6.2 Tauri 3.0 准备 / 6.3 RAW 解码层 / 6.4 存储架构 / 6.5 缩略图缓存 / 6.6 编辑器会话）在 **`.agents/memory/ARCHITECTURE.md` §6**，本节不再抄一份。

每次会话会用到、不能现场翻的只有两条：

- **原生视口三条红线**（§6.1）：视口状态由 Rust 独有、前端只发交互意图；覆盖层用 Rust 给的同一变换矩阵；WGSL 与 uniform 属 Rust crate。坐标系另见 §7.9。
- **解码在独立 worker 进程**（§6.3）：崩溃不带崩主进程，进解码前做大小/格式预检。

---

## 7. 调研挖出的关键真相

> 完整调研记录在 `.agents/memory/ARCHITECTURE.md` §7；这里只留一句话结论 + §7.9 坐标契约摘要。

- **7.1 SQLite**：够用（行业先例 Lightroom/darktable/digiKam），真风险在写并发——用单写者 actor 解决。
- **7.2 中文搜索**：FTS5 必须 `tokenize='trigram'`（unicode61 对中文无效）。
- **7.3 文件身份**：不用路径做主键（Windows `FileIdInfo`）；路径 NFC 存储 + 原始名 + 大小写折叠列。
- **7.4 嵌入式预览**：读内嵌 JPEG 比完整解码快 1–2 个数量级。
- **7.5 参考实现 RapidRAW**（https://github.com/CyberTimon/RapidRAW ）：Tauri 图像软件的实证（wgpu 直绘 20fps→120fps）；AGPL-3.0 与本项目兼容，找不到方案时参考它（注意其 rawler 是 LGPL fork）。
- **7.6 / 7.7 已决选型**：Ark UI（splitter/tree-view 只有它提供）+ Tabler 图标（描边/填充成对、MIT、6 千余枚）；实测数据见 `.agents/memory/FINISHED.md` 附录 A.10 与 `.agents/memory/ARCHITECTURE.md` §7.6/§7.7。
- **7.8 Tauri 分发**：桌面应用不发 npm；签名与更新通道属发布里程碑（R3-01 已拍板 unsigned 直下）。

### 7.9 原生视口的坐标契约（2026-09-19 真机血泪；完整报告 `docs/native-viewport-coordinate-guide.md`）

**四种量不能混用**：

| 量 | 来源 | 用途 |
| --- | --- |
| native scale | Tauri `scale_factor()` | 原生窗口逻辑尺寸、诊断 |
| **WebView DPR** | `window.devicePixelRatio` | **DOM CSS → surface 物理像素**（含显示 DPI × 文字缩放 × 页面缩放） |
| DOM viewport | `window.innerWidth/innerHeight` | WebView 实际 CSS 视口 |
| image zoom | Rust `Viewport.zoom` | 图像像素 → 物理像素（1:1 恒为 1.0） |

铁律：**前端只上报原始事实**（rect、clientX/Y、DPR），物理换算全在 Rust；**DPR 必须读运行时值**
（本机 125% × 文字 110% = 1.375，写死必错）；别用 `screenX/Y × dpr` 猜容器偏移。
诊断红旗与验证顺序见 `.agents/memory/ARCHITECTURE.md` §7.9。

---

## 10. 文档索引与记忆体规范

**根下只放四份**：`README.md`（对外）、`AGENTS.md`（本文件）、`THIRD-PARTY-NOTICES.md`（许可登记）、`LICENSE`（协议原文，留给工具链识别）。

**位置与职责**（详规 `.agents/memory/README.md`）：`specs/PLAN.md` = 要做什么（路线 + 未完成项）；`specs/<unit>.md` = 一份工作单元的规格；`.agents/memory/` = 已知 / 已定 / 为什么（主名全大写，模块功能一律 `FUNCTION-<模块>.md`，现有 BROWSE / IMAGING / REPOSITORY）；`.agents/implementations/` = 一次改动一条记录；`.agents/prompts/` = 口述原文。`legal/` 是协议存放处，`.agents/uat/` 是验收账本（**只由工具 / 页面写**）。

**需求入口**：新需求先写 `specs/<unit>.md`（正文引用崔总原话）。**`todos/` 已退役**（2026-11-15）：原 7 份需求逐字并入各自规格，去向见 `.agents/framework/reports/coverage-2026-11-15T04-21-15-08-00.md`。

| 文件 / 目录 | 内容 |
| --- | --- |
| `AGENTS.md` | 本文件：定位、硬约束、目录、纪律核心、术语、索引 |
| `specs/PLAN.md` | 路线总览、待人类事项、未开工单元、问题清单（只放未完成；决策记录在 ARCHITECTURE §11） |
| `specs/<unit>.md` | 单工作单元规格（`<milestone>-<单元>.md`，文件名小写）：开工前写、结项时更新状态行 |
| `.agents/README.md` | `.agents/` 导航层：四个子目录各管什么 |
| `.agents/memory/README.md` | **记忆契约**：位置、写规则、预算、压缩配方、审计代码 |
| `.agents/memory/FINISHED.md` | 已完成部分摘要 + 证据指针 + 历史路线附录 |
| `.agents/memory/FUTURE.md` | 远期方向登记册：**按 before release / after release / should / distant 四档组织**（框架迁移、RAW 后端、渲染演进、AI、平台扩展），开头是划分规范与流转规则 |
| `.agents/memory/ARCHITECTURE.md` | 架构与工程基线：前端分层、版本基线（§5）、架构决定（§6）、调研存档、构建排障、untrack 纪律、决策记录（§11） |
| `.agents/memory/DEBUGGING.md` | 排查工具（可选）：真机直连（CDP）与日志 / 崩溃记录的操作与排障 |
| `.agents/memory/LIMITS.md` | **硬性上限登记册**：业务上限 / 容量预算 / 技术性上限的唯一索引（§2.28） |
| `.agents/memory/IMPERFECT.md` | **已知的不完美处理方式**：知道它不完美、但当前这样处理（代价 / 为什么够用 / 什么时候值得重做）；不是待办也不是 bug 清单 |
| `.agents/memory/COMPONENTS.md` | **组件库方案**：复用五步流程、分层、原语/范式件/成套件的用法与扩展方式、图标纪律、已合并的重复实现（§12 的完整版） |
| `.agents/memory/DESIGN.md` | 视觉与配色体系（唯一事实来源） |
| `.agents/memory/PAINTRESS.md` | **设计稿工具操作手册**：paintress 的工具/CLI 对照、节点 schema、截图自检、人机短号、纪律与坑 |
| `.agents/memory/REVIEW.md` | 定期评审与方向修正（结论账本，维护规则见其 §0） |
| `.agents/memory/FUNCTION-BROWSE.md` | 浏览模式规格：三列结构、toolsbar、选择逻辑、看图/对比、胶片带、标签、浮层、术语细则 |
| `.agents/memory/FUNCTION-IMAGING.md` | 图像格式与显示规格（唯一事实源）：格式范围 + 三种图规格 + issue/latest 切换语义 |
| `.agents/memory/FUNCTION-REPOSITORY.md` | 库与导入规格：库身份、导入模版、序号、重名、RAW 分流、目录透传 |
| `.agents/memory/EDIT-GPU.md` | 编辑计算 GPU 化账本：哪一段在 GPU / 还在 CPU、掉出快速路的判据、下一步该搬谁 |
| `specs/` | 单工作单元的详细方案与需求规格（`<milestone>-<单元>.md`，文件名小写） |
| `design/*.ptr` + `.md`（另有 `__preset.ptr` / `__components.ptr`） | 设计稿（paintress 读写）与说明（成对） |
| `.agents/implementations/*.md` | 实施记录（文件名带日期，内容首行带时间；新增走 `record_change`） |
| `.agents/prompts/*.pd` | 功能口述原文（口述输入，不成文的不入记忆） |
| `.agents/uat/ledger.jsonl` | 验收账本（追加写、进 git；**不要手改**） |
| `docs/` | 给人看的信息文档（用户指南、隐私、发布手册、坐标契约报告等） |
| `legal/` | 协议原文与许可数据（说明见 `legal/README.md`） |
| `website/AGENTS.md` | 官网专属指南（独立技术栈） |
| `docs/native-viewport-coordinate-guide.md` | 原生视口坐标契约完整报告（动原生视口前必读） |
| `docs/pre-release-acceptance.md` | **对外推广前的功能核验清单**（崔总执行，逐项带权威正文指针；与 `docs/release.md` 的分工：那个管出包/发，这个管功能对不对） |
| `docs/wsl-disk-maintenance.md` | **WSL 磁盘维护手册**（Windows 侧操作）：ext4.vhdx / docker_data.vhdx 的 diskpart 收缩、Temp 里的 swap 残留清理、日常防回涨 |

---

## 11. 术语约定（词汇表）

> 代码、设计稿、文档、提交信息一律用本表叫法；详细视觉规则见 `.agents/memory/DESIGN.md`，
> 界面结构细则见 `.agents/memory/FUNCTION-BROWSE.md`。

### 11.1 界面区域

| 术语 | 含义 | 对应节点 |
| --- | --- | --- |
| **`titlebar`** | 最上一条：应用图标/名、菜单、拖拽区、主题/密度开关、窗口三键 | `TitleBar` |
| **`flowbar`** | 第二条：工作流切换（导入/浏览/编辑/导出）+ 图片信息区 + 开关组 | `FlowBar` |
| **flowbar 五段**（从左到右，崔总 2026-11-02 定名） | `flow`（工作流切换）· `settings`（设置按钮）· `hint`（提示带）· `info`（图片信息 + 全屏入口前的信息区）· `fullscreen`（全屏按钮）。说「把某某放 hint 里」指的就是这条带子，不再用「中间那块」这类模糊说法 | `FlowBar` |
| **`toolsbar`** | 第三条：工具按钮，**内容居中**、随工作流变、无内容整行隐藏 | `ToolsBar` |
| **`workspace`** | 三条下面的工作区，完全跟着工作流走 | `Workspace` |
| **工作流**（flow） | 导入 / 浏览 / 编辑 / 导出，**有序流水线** | `FlowChip` |
| **`statusbar`** | 中列最底部的状态/控制位置；**位置术语**，不保证对应同一组件 | `…StatusBar` |
| **`area panel`**（编辑区面板） | 编辑栈的**层列表**：类型 / 名字 / 启停 / 删除 / 拖动排序 +「新建控制点」；与定稿、LUT 面板同一套开关逻辑（toolsbar left 三选一，底部固定 `总览/信息`） | `AreaPanel` |

**toolsbar 三段式**（left / center / right，人类 2026-09-23 定）：mid 按整窗居中占满整条；
left / right 叠在 mid 之上各自贴边（分别装 workspace 左列 / 右列相关的**面板开关**），
不参与 mid 宽度计算；挤压时 left/right 不透明底遮住 mid、内侧 20px 渐隐；无内容整行隐藏。
一组互斥开关：按一个关其它，再按同一个整组关掉；任何档位都允许鼠标开回来。
细则与画稿见 `.agents/memory/FUNCTION-BROWSE.md` §13.1 与 `design/editor.md`。

**statusbar 命名规则**：说 `statusbar` 必须带当前 mid 内容前缀（`tiles statusbar` / `view statusbar` /
`film statusbar`）——它**跟 mid 组件走，不跟 flow 走**；同一套 tiles 在 import / browse 都叫
`tiles statusbar`。view 与 film statusbar 服务单张照片，视为同一个东西。

**workspace 结构红线**（人类 2026-09-20，不可违反）：workspace 下**只有纵向分列，没有跨列行**，
每条列自己到底；一切「底部信息条」住在它所属的那一列里。
（三处同源记述：本节 + `.agents/memory/DESIGN.md` §8.7 + `.agents/memory/FUNCTION-BROWSE.md` §5.8。）

### 11.2 勾选（check）vs 选中（select）——必须分清

| 术语 | 含义 | 表现 | 范围 |
| --- | --- | --- | --- |
| **勾选** | 「已加入待处理集合」 | 左侧圆形主色勾选框 | 可多选，互不影响 |
| **选中** | 「当前正在看/正在操作的对象」 | 整行/整片主色底 | **同一时间全局只有一个** |

两者互相独立；勾选要显式点圈，选中是「点行本身」的结果；跨面板的选中状态是同一个状态，必须同步。
❗ 不要因为某目录被选中而强制展开树（`.agents/memory/DESIGN.md` §12.4.1）。

### 11.3 移除 / 排除 / 删除 / 还原（四者不同，统一用禁行图标，不用叉号）

| 术语 | 含义 | 弹窗 |
| --- | --- | --- |
| **移除**（remove） | 从**当前集合**里拿掉 | 默认要，`Shift` 跳过（`easy destroy`） |
| **排除**（exclude） | 本次导入不带这张（不动库、不动磁盘） | 同上 |
| **删除**（delete） | **移入库内回收站** `recycle/`（可还原；移动文件成功后才改记录，失败不动 DB） | 按钮 / `Delete` 键：要；**拖动：不要**（明确手势） |
| **还原**（restore） | 从回收站移回原位（同名自动加 `_01` 后缀） | 不要 |
| **真删**（purge） | 永久删除回收站里选中的（**只有拖动一条路**：无按钮、无快捷键） | 不要 |
| **清空**（empty） | 永久删除回收站全部 | **要**（强确认） |

### 11.4 组件 × 工作流的组合表达

四个工作流 `import` / `browse` / `edit` / `export`（顺序即流水线）。
❗**`import` 与另外三个不是同一套口径**（外部目录 vs 库内：小图格式、缓存、取数优先级都不同）——见 §2.24。

workspace 中列组件：

| 词 | 指什么 |
| --- | --- |
| **`tiles`** | 图片列表组件（网格/列表，一次多张） |
| **`view`** | 单张图片查看 |
| **`film`** | 上看图 + 下横向胶片带 |
| **`editor`** | Rust 原生 GPU 驱动的编辑界面 |

位置组合：`import left` / `browse mid` / `export right`（位置级）；更常说 `browse tiles` / `browse view` / `browse film`。
这套词只描述位置与职责，不指定实现文件。

**结构红线**（详见 `.agents/memory/FUNCTION-BROWSE.md` §5.1/§5.8/§13.2）：
import 与 browse 的照片区必须经同一个 `PhotoViewingStage` / `PhotoViewingController`；
`PhotoGrid` 进 view / film / compare **只能隐藏，不能卸载**；胶片带选择只调 `TilesSource.select / setAnchor`；
胶片带尺寸组件只有一份、偏好按工作流分开持久化；`TilesControlBar` 只能由 `TilesShell` 装配
（受控滑杆不得重建它的 DOM——untrack 纪律见 §2.17 / `.agents/memory/ARCHITECTURE.md` §9）。

### 11.5 其他常用术语

| 术语 | 含义 |
| --- | --- |
| **库**（repository） | 用户选择的相片仓根目录；**没有库就无法导入** |
| **资产**（asset） | 一张照片 = 一条记录 + 它的**文件组**：位图 + 同名的 `_RAW/` 下 RAW + `.xmp` 侧车。库里一律按资产说话（评级/标签/编辑栈都挂在资产上）。规格 `.agents/memory/FUNCTION-REPOSITORY.md` |
| **`_RAW/`** | 库内的**保留目录**：同名的相机原片放在位图旁边的 `_RAW/` 里。它不是“另一个目录”，不进目录树、不算范围、对侧车折算回上级目录（`store::assets` 的折算规则是唯一实现） |
| **来源**（source） | 待导入的目录（磁盘 / NAS / 云） |
| **缩略图两档** | `thumb`（缩略图，最长边 **384** —— 网格 tiles 与**所有**胶片带、定稿卡片共用，**AVIF q80**）/ `preview`（1920 AVIF q90 4:4:4）。~~`film` 192~~ 2026-10-11 取消（`specs/thumbnail-tiers-and-import-memory.md`）。规格与生成节点见 `.agents/memory/FUNCTION-IMAGING.md`（唯一事实源）；**缓存跟着库走**：`<库根>/cache/thumbs.db`（384）与 `cache/full/`（1920/真身），见 `.agents/memory/ARCHITECTURE.md` §6.5。**来源目录（import）的图是 JPEG 且只在进程内存里**（§2.24） |
| **`latest`** | 当前编辑栈的输出（还没定稿）；与 `issue` 并列的两种「看图用的东西」，切换语义见 `.agents/memory/FUNCTION-IMAGING.md` |
| **最近**（Recent） | 自动记录的最近 50 个导入目录 |
| **已选目录** | 已勾选、准备导入的目录集合（横条列表） |
| **`shortpath`** | 路径缩写：盘符 + 中间各级首字母 + 末级全名（`.agents/memory/DESIGN.md` §12.3） |
| **`flowhint`**（提示区）= flowbar 的 `hint` 段 | **设置按钮右边、`info` 左边**那条弹性带子：一句功能提示（如「按住 Ctrl 键可拖动」），**辅色**文字、超出右缘渐隐、离 info 留 100px。状态在 `lib/flow-hint.ts`（含**开关**：默认开，设置页关掉后 `showFlowHint` 直接丢弃 —— 调用点不判断设置），用法见 `.agents/memory/COMPONENTS.md` §3.2 |
| **`flowinfo`** | flowbar 右侧图片信息区；**跟随当前工作流**，没选中就清空 |
| **`easy copy`** | 指向信息组 → 细边框 +「点击复制」气泡；点击后变「已复制」 |
| **`easy destroy`** | 移除类快速通道：默认弹确认，`Shift` 跳过 |
| **反转**（inversion） | 单击 ↔ `Ctrl`+单击可对调的**固有能力**（开关挂在数据源上，按工作流/面适配）；判定唯一处 `lib/selection.ts::clickMode`。口径 `.agents/memory/FUNCTION-BROWSE.md` §5.2.4 |
| **回退**（fallback） | `Shift`+`Ctrl`+单击**不是操作**（设定上不存在）；该组合被捕获并回退到当前场景的单击（标准=replace，反转=toggle）。**没有自己的语义，不要为它设计行为** |
| **`issue`（定稿）** | 一张图的一个非破坏性定稿版本，可多个、各有独立预览；`SOOC` 是写死的特殊 issue（相机直出 JPG）。见 `.agents/memory/FUNCTION-IMAGING.md` 与 `specs/issue-xmp-contract.md` |
| **取消 / 确认按钮顺序** | 全系统统一：**取消在左，确认（往前进类）在右** |
| **中性面**（neutral surface） | 四级灰面：`surface-track` < `surface-main` < `surface-bar` < `surface-layer` |
| **主色底 / 辅色底** | 全局反馈：**指向=辅色底，点击后=主色底** |
| **紧凑 / 宽松** | 全局两档密度；只影响间距，不影响字号与图标大小 |
| **按时间分组 / 时间片** | 同一拍摄日内相邻间隔 > 1 小时断为新片（`.agents/memory/DESIGN.md` §12.7） |
| **内嵌预览**（embedded preview） | 相机写在 RAW 里的 JPEG 预览，提取快 1–2 个数量级 |
| **编辑栈**（develop stack） | 全部非破坏性编辑操作的序列；定稿落成 issue |
| **`fullscreen`** | 无 UI 沉浸式单图浏览（独立无边框窗口，`F11`）；与主窗口看图态是两回事 |
| **`fitWorkArea`（调整到工作区）** | 最大化键的 **Shift+点击**：窗口调整成所在屏工作区内按比例留白的矩形（左右上 2.5%、下 5%；幂等，不做 toggle）。几何全在 Rust（命令 `window_fit_work_area`）；2026-10-31 起目标尺寸**单边不低于最小窗口尺寸**（高算 700 → 800，宽算 1300 → 1300），保底后放不下就到此为止。规格 `specs/window-work-area-layout.md` |
| **窗口还原**（window restore） | 启动时恢复上次关闭的四角点位：`src-tauri/src/window_state.rs` + `windows-state.json`；启动只判断一次，三种操作（还原 / Shift+最大化回退 / 最大化），不循环；最小化关闭清记录，最大化关闭该屏最大化。规格 `specs/window-restore.md` |
| **`shortcut`（快捷键）** | 命令注册表里的默认键位（`CommandSpec.defaultKey`）；新功能必选项（§2.15） |
| **场景（scene）** | 命令体系的一层（崔总 2026-10-09 定）：**入口唯一，逻辑按场景转换** —— 撤销/重做对用户是一套操作，在浏览与编辑背后是两套内部逻辑。落地见 `CommandDeps.history` 与 `App.tsx` 的 `historyScene()`；`scope` 只管静态归属与冲突检测 |
| **弱菜单** | 菜单是**逃生通道**不是功能索引：界面里已有入口的动作/开关不进菜单（仍留在命令面板与快捷键里）。见 `CommandSpec.menu` 注释与 `.agents/implementations/2026-10-09_menu-weak-menu-cleanup.md` |
| **动态反差**（Dynamic Contrast） | 一根拉杆的局部色调映射（`dynamicContrast`，0–100 单极）；与全局 `contrast` 不是一回事 |
| **显示尺寸**（display size） | 「这张照片**现在显示多大**」的唯一口径：与方向一样**记在库**里（每文件 `asset_files.display_*`、latest `develop_stacks.output_*`、每条定稿 `issues.output_*`），按**显示变体**解析（`store::sizes::display_size` / 前端 `lib/display-size.ts`）。view 按该尺寸布局，flow info 与 tiles 比例也读它；规格 `specs/display-size-source.md` |
| **展示尺寸 / 输出尺寸** | 展示尺寸 = `oriented_size(原始轴, 方向)`（屏上宽×高）；输出尺寸 = `EditGeometry::output_size(源展示尺寸)`（已含裁切/旋转，latest 与定稿用） |
| **`area`（编辑区）** | 编辑栈里的一「层」：带名字（≤30 字）、上下顺序、启停的逐像素调整集合。**列表自上而下 = 计算顺序，新增的层追加在末尾**（与 LUT 链同一口径）。三种类型：`默认`（**恰好一个、不可删**，全图效果 + 全局功能的宿主）/ `全图`（用户建的全幅调整层）/ `控制点`；层内只装逐像素参数与曲线，全局阶段（镜头 / 清晰度 / 局部色调 / 色彩管理 / LUT / 基础曲线）只挂在 `默认` 上（§2.27）。规格 `specs/editor-area.md` |
| **`control point`（控制点）** | `area` 的一种：一个**冻结种子** + 一个**范围** + 平滑权重，把调整铺开到「色/亮相近」的像素上，不用画蒙版。名字固定写英文 `control point`（崔总 2026-10-31 指定）。**不做**影响面可视化 |
| **眼睛（`显示控制点`）** | toolsbar right 的开关，**只管**控制点的圆点 / 引线 / 名字是否显示；纯视图偏好（`localStorage`，不进 profile / 哈希 / 撤销 / XMP）。未来的蒙版显示是另一套（半透明红区），与它无关 |

**顺序术语（2026-10-31 定，为了无歧义）**：编辑栈 / LUT 链的**列表位置**一律说「第 N 层」（第 1 层在最上面），
**计算先后**一律说「先 / 后」，**禁止**用「上层 / 下层」指计算顺序 —— 面板上的「上」是**先**算、
「下」是**后**算，跟手感相反，用「上下」必然歧义。第 1 层有个专名叫**基底**。中文文案、规格、代码注释统一这套。

---

## 12. 基础组件清单（要用就从这里挑）

> **纪律（崔总 2026-10-11 定）**：写界面前在下面这份清单里找 —— 找到就**用它**（不够就改它、一般化它），
> **不要再写第二个**（§2.12）；清单里确实没有才新建，并且**同一次改动里补进这份表**。
>
> ❗**完整方案在 `.agents/memory/COMPONENTS.md`（先读那份）**：本表只是索引（谁在哪、管什么），
> 那份写的是**怎么用 / 怎么扩展 / 哪些重复实现已经合并、禁止写回来**（五步复用流程、
> 图标纪律、新建组件检查表、已合并案例）。两处一起维护：新建组件 → 两份都补。
>
> **视觉规格**（状态、密度、主题、尺寸令牌）在 `.agents/memory/DESIGN.md` §10.1，
> 画稿在 `design/*.ptr` + 同名 `.md`。想「看一眼」全部组件：dev 下开 `/dev/kitchen-sink`（`src/dev/KitchenSink.tsx` 画廊）。
>
> 分层规则（`lint:arch` 强制）：`components/ui/` **不许 import `features/` 或 `api/`**（取图、文案这类外部事实由调用方传入）；
> 组件里**不许硬编码色值**（走令牌）与**中文文案**（走 i18n）。

### 12.1 原语（无业务含义，`src/components/ui/*.tsx`）

| 组件 | 文件 | 管什么 |
| --- | --- | --- |
| `Button` / `IconButton` | `Button.tsx` | 按钮族：`primary/accent/secondary/ghost` × `sm/md`；纯图标按钮（方/圆）+ 角标 |
| `Checkbox` / `RadioCircle` / `Switch` / `Input` | `Form.tsx` | 表单四件：方形勾选（树/列表）、**圆形主色勾选**（勾选 ≠ 选中，§11.2）、开关、文本框（唯一保留描边的控件之一） |
| `SegmentedControl` | `SegmentedControl.tsx` | 凹槽 + 移动色块的分段控件（工作流切换、密度开关都用它） |
| `CompactChoice` | `CompactChoice.tsx` | 紧凑单选（直方图/曲线通道、面板内二选一） |
| `Slider` | `Slider.tsx` | 连续 / 定档滑块（网格缩放档、编辑参数）；键盘与 aria 由 Ark UI 承载 |
| `Tooltip` / `ButtonTip` | `Tooltip.tsx` | 提示气泡；`easy copy` 的「点击复制 / 已复制」复用它 |
| `Menu` | `Menu.tsx` | 下拉菜单（标题栏菜单、右键菜单） |
| `SuggestInput` | `SuggestInput.tsx` | **带建议列表的行内输入框**（focus 出列表、前缀筛选、↑↓、Enter 采用、Esc 先关列表）；候选合并/筛选在 `lib/suggest.ts` |
| `Dialog` / `ConfirmDialog` / `DialogFrame` | `Dialog.tsx` | 模态弹窗（建库、`easy destroy` 确认）；**取消在左、确认在右**。`DialogFrame` 是唯一 Ark 三件套（Root/Backdrop/Positioner/Content）实现，命令面板也复用它；遮罩由弹窗栈自动只画最底层，弹窗面固定 0.5px `--dialog-ring` 内描边 |
| `ToggleBlock` | `ToggleBlock.tsx` | 可按下按钮（吸附、按时间这类模式开关） |
| `Badge` / `CountBadge` | `Badge.tsx` | 计数 / 状态小标签 |
| `PathText` | `PathText.tsx` | `shortpath` 路径缩写（§11.5、`.agents/memory/DESIGN.md` §12.3） |
| `TreeNode` | `TreeNode.tsx` | 树形行（展开箭头 + 图标 + 名称 + 勾选框）；目录树用它 |
| `Panel` | `Panel.tsx` | 面板容器（标题行、可折叠，可进 `SplitStack` 参与拖拽分段） |
| `SplitHandle` / `SplitHandleDots` / `SplitStack` | `SplitHandle.tsx` / `SplitStack.tsx` | **全项目唯一**的拖拽分隔条（`...` 三点）与 N 段可拖布局；尺寸数学在 `lib/stack-resize.ts`（有单测） |
| `RowDragSort`（`createRowDragSort`） | `RowDragSort.tsx` | **全项目唯一**的整行拖动排序：手势 + 让位 + 占位洞 + 跟随光标的整行幽灵；几何在 `lib/row-drag-sort.ts`。LUT 链与编辑区层共用 |
| `ShimmerText` | `ShimmerText.tsx` | **一遍流光**（`.rb-shimmer-mask`）：`once` = 一次性强调（切层时层名走一遍），默认 = 循环状态指示（导出 / 工作流「处理中」）；`dimBase` 控制底层是否压暗 |
| `ScrollBox` / `SubtleScrollbar` | `ScrollBar.tsx` / `SubtleScrollbar.tsx` | 可滚动内容区（统一滚动条样式）/ 2px 无感横向进度指示。`ScrollBox` 的 `bar="hint"` = **二级滚动**：无条 + 边缘 10px 淡出 + 三角（`design/scroll-hint.md`） |
| `VirtualGrid` | `VirtualGrid.tsx` | 行式虚拟滚动容器（照片网格骨架） |
| `StateWatermark` | `StateWatermark.tsx` | 内容区的载入 / 空 / 错误 / 提示水印 |
| `Toast` / `ToastHost` | `Toast.tsx`（状态机 `toast.ts`） | 轻提示（成功 / 危险 / 信息） |
| `MetadataRows` | `MetadataRows.tsx` | 「名称 : 值」两列信息行（右栏与编辑器共用一份排版） |
| `SectionTitle` | `SectionTitle.tsx` | **段标题**：左侧 3px 主色竖条 + 加粗标题（导出右栏的「预设列表 / 当前预设」；2026-11-05 起各面板标题都该用它，别再手写同款） |
| `ToolsSeparator` | `ToolsSeparator.tsx` | toolsbar 的组分隔符 |
| `Histogram` / `HistogramPanel` | `Histogram.tsx` / `HistogramPanel.tsx` | RGB 直方图（三通道曲线 + 通道选择）/ 直方图那一块（标题 + 取数与缓存） |
| `Progress` | `Progress.tsx` | 进度条（**全项目唯一一份**）：确定态按百分比；`value=null` = 不确定态（没有总数就不编百分比）。照片导入与 LUT 导入共用（2026-10-30） |
| `DisplayColorStatus` | `DisplayColorStatus.tsx` | 显示色彩状态（编辑器与设备设置共用同一种呈现） |
| `Tile` | `Tile.tsx` | 网格基本单元（图标 tile / 图片 tile 的公共骨架） |
| `PhotoMarks` | `PhotoMarks.tsx` | 一张照片的标记簇（星标 / 色标 / 赞踩 / 旗标），只读 |
| `readTokenPx`（令牌读值，函数不是组件） | `tokens.ts` | 把 CSS 令牌读成数字（虚拟化算行高要用）—— 样式本身在 `src/styles/tokens.css`，**改色 / 间距看那里**，别在组件里写死（`lint:colors`） |

### 12.2 范式组件（「这件事全项目只有一种做法」的封装）

| 组件 | 文件 | 管什么 |
| --- | --- | --- |
| `EasyCopy` | `EasyCopy.tsx` | `easy copy`：指向即知可复制 → 点击变「已复制」 |
| `EasyDestroyButton` / `EasyDestroyHost` | `EasyDestroy.tsx`（判定在 `lib/easy-destroy.ts`） | `easy destroy`：移除类快速通道，默认弹确认、`Shift` 跳过 |
| `RemoveButton` / `RemoveGlyph` | `RemoveButton.tsx` | 移除 / 排除按钮：**禁行图标**，不用叉号（§11.3） |
| `DragPreview` | `DragPreview.tsx` | 拖动预览（整叠卡片 + 数量角标）——**全局唯一一份** |
| `PreviewFrame` | `PreviewFrame.tsx` | 全图总览（高度随照片比例、夹在 3:2～2:3 + 视野框）；浏览右栏与**编辑左列底部**共用一份 |
| `ProfileSelect` | `ProfileSelect.tsx` | 预设 / 配置文件选择（输入与导出共用同一套可用性规则） |
| `RepositoryCard` | `RepositoryCard.tsx` | 库卡片（全项目唯一一份） |

### 12.3 成套共享件（跨工作区的组合，住在 `components/ui/` 或 `features/`）

| 组件 | 位置 | 管什么 |
| --- | --- | --- |
| `TilesShell` / `TilesControlBar` / `PhotoStatusBar` | `components/ui/tiles/` | tiles 一族的外框与控制条（`TilesControlBar` **只能由 `TilesShell` 装配**，§11.4 红线） |
| `Viewer` / `ViewerControls` | `components/ui/viewer/` | 单张看图（缩放 / 平移 / 适配 / 100%）；**取图由调用方注入**（`components/ui` 不许 import `api`） |
| `FilmStrip` / `CompareView` / `photosFromSource` | `components/ui/viewer/` | 胶片带与对比的画幅；`photosFromSource` 是 tiles → 看图件的**唯一**转换 |
| `PhotoGrid` / `PhotoViewingStage` / `viewing.ts` | `features/photo-grid/` | 照片区控制器：**import 与 browse 必须走同一份**（§11.4 红线） |
| `DirTree` | `features/dir-tree/` | 目录树（导入左列；行渲染走 `TreeNode`，行模型在 `rows.ts`） |
| `ExifStrip` + `createSelectedFileMetadata` | `features/exif-strip/` | flowbar 的 `flowinfo`（相机 / 镜头 / 曝光 / 尺寸 / MP / 类型）；尺寸与类型随显示变体 |
| `CommandPalette` / `ShortcutSettingsDialog` | `features/commands/` | 命令面板（`Ctrl+K`）与快捷键设置；命令注册表是 `catalog.ts`（§2.15） |

**不在这份清单里**：`src/shell/`（外壳 chrome：`TitleBar` / `FlowBar` / `ToolsBar` 与几个窗口级对话框 —— 各只有一份，但它们是窗口结构，不是可复用原语）、
`src/features/<模块>/` 下的工作区专用件（跟着那个工作区走）、`src/lib/`（纯逻辑，不放组件）。

---

## 13. 项目图景与改动影响索引（改功能前先看这张图）

> 目的：一个功能不只改一个文件。下表把「功能 → 代码落点 → 会写什么 → 还必须同步什么」钉在一起；
> 新增功能或改数据形状时，先按行找到落点，再把最后一列逐项核一遍。与 §2.19（XMP 侧影响）配合使用。

| 功能面 | 主要落点 | 会写 / 会改的东西 | 改它时必须同步 |
| --- | --- | --- | --- |
| 导入 | `crates/raybend/src/import/`、`src-tauri/src/import.rs`、`src/features/import/` | `catalog.assets/asset_files`、缩略图缓存、XMP 读回 | 判重/冲突、`_RAW/` 规则、XMP 采纳、导入模板、缩略图两档 |
| 浏览 / 评级 / 标签 / 桶 | `store/{assets,tags,photo_tags,organization}.rs`、`src-tauri/{browse,organization}.rs`、`src/features/browse/` | `catalog` 标记、`app.db` 桶/成员/词典 | XMP 元数据层、撤销/重做、命令注册（§2.15）、i18n、筛选查询 |
| **右栏元数据字段 / 地理**（2026-11-03） | `src/features/browse/{BrowsePanels,text-edit,store}.ts`、`crates/raybend/src/{geo.rs,store/{query,marking}.rs}`、`assets/geo/` | 文字字段（作者/描述/地点）与 GPS 展示；建议输入（最近 20 ∪ 库内值）；「按 GPS 填入地点」 | 新增/改字段 → `marking::TextField` 三处同步（枚举/SQL 列/TS 联合）→ `.agents/memory/LIMITS.md`；城市数据重建 → `scripts/build-geo-data.mjs` + CC BY 署名 + `THIRD-PARTY-NOTICES.md`；XMP 侧车地点写出见 `specs/xmp-sidecar.md` §5.1 |
| **编辑（无损参数）** | `develop/params.rs` + `assets/develop-params.json`、`develop/pipeline.rs`、`store/develop.rs`、`store/issues.rs`、`src/features/editor/` | 编辑栈 `DevelopStack`、`latest` / issue 快照、preset | **XMP（见 §13.1）**、profile schema 版本、preset 兼容、撤销节点（§2.21）、渲染缓存签名 |
| 导出 | `export/`、`src-tauri/src/export.rs`、`src/features/export/` | 输出文件、元数据、ICC | issue/尺寸契约、外部编辑器 TIFF、队列 |
| 色彩 | `color/`、`display/`、`src-tauri/src/color_profiles.rs` | 输入/工作/输出 ICC、显示状态 | 缓存代理、XMP 色彩身份、导出标记 |
| 回收站 / 存储 | `store/delete.rs`、`store/repository.rs`、`src-tauri/src/repo.rs` | 文件移动、catalog 标记、缓存清理 | XMP 随照片移动、还原同名后缀、离线降级 |
| XMP | `crates/raybend/src/xmp/`、`src-tauri/src/sidecar.rs` | `<主体名>.xmp` | `specs/xmp-sidecar.md`、`specs/issue-xmp-contract.md`、写出开关、巡检工具 |
| **编辑区（area / 层）** | `store/develop.rs::DevelopStack`、`develop/pipeline.rs`、`src/features/editor/area-panel.tsx` | 层的参数与曲线、层序、层名、冻结种子、范围 | **撤销键加 `area_id` + 结构 op**、定稿哈希与 schema 版本（v3 按内容分支）、XMP（`crs` 无层概念 → 层只进 `rb:`）、预设作用域过滤、缓存签名、缩略图渲染路径、坐标契约 |
| **窗口还原 / 单实例** | `src-tauri/src/window_state.rs`、`window_layout.rs`、`lib.rs` | 主窗口四角点位比例、屏幕身份、最大化/最小化关闭语义；`windows-state.json` | 单实例插件、`tauri.conf.json` 的 `minWidth/minHeight`、启动 show 时序、`fitWorkArea` 共用几何；XMP / DB schema 无影响 |

### 13.1 新增「无损编辑参数」的固定清单

> 这是最容易漏 XMP 的一类改动。按顺序做，缺一项都算没完成：

1. **参数表**：`crates/raybend/src/develop/params.rs` 的 `PARAMS` + `crates/raybend/assets/develop-params.json`（前端契约，同序）——两处必须一致，单测盯着。
2. **渲染**：接进 `develop/pipeline.rs`（以及需要时的 GPU/预览路径），补最小单测。
3. **存储/版本**：确认 `DevelopStack` 的序列化形状；若新增的是 profile 的结构字段（不是 `params` 里的标量），同步 `store/issues.rs` 的 `PROFILE_SCHEMA_VERSION` 与旧数据读取。
4. **XMP 归类（强制）**：在 `crates/raybend/src/xmp/mapping.rs` 里二选一：
   - 有 Lightroom 对应项 → 加进 `SCALARS`（并补 `crs:` 换算测试）；
   - 没有对应项 → 加进 `NOT_MAPPED` 并写一句理由。
   `every_develop_param_is_classified_for_crs` 会遍历 `PARAMS`，漏归类直接红。
5. **rb 域**：`rb:profileJson` 存完整 `DevelopStack`，新参数**自动**跟着走；只要上面的结构没变，不需要改 `packet.rs`。
6. **preset / 旧数据**：预设交换与旧 profile 读取是否仍成立；需要时补兼容测试。
7. **文档**：`specs/xmp-sidecar.md` §5.1 的映射表、`specs/issue-xmp-contract.md`（若 rb 形状变了）、`.agents/memory/FUNCTION-IMAGING.md`（若影响显示）。
8. **测试门**：`pnpm test:rust -p raybend xmp`、`pnpm test:rust`、`pnpm typecheck && pnpm test`。

> 判据：**新参数只要进了 `PARAMS`，XMP 侧就不可能被忘掉** —— 要么映射，要么显式声明不映射，测试会拦住。

### 13.2 其它跨面改动的固定检查

- **数据库 schema**：只走 `store/migration.rs` + `store/migrations/*.sql`（§2.16），不临时 `ALTER`。
- **用户可触发动作**：登记 `features/commands/catalog.ts` + 默认键或留空理由（§2.15）。
- **写 sidecar 的数据**（编辑栈 / issue / 评级 / 色标 / 标签 / 文字 / 地点 / 目录命名）：同一次改动里核 XMP（§2.19）。
- **缓存口径**：小图两档 / 真身 / 库外内存（§2.24 与 `.agents/memory/ARCHITECTURE.md` §6.5）；**新签名必须带 `-v<PIPELINE_VERSION>` 片段**，
  否则自动维护（`thumbnail/cache.rs::drop_other_pipeline_versions`）既不会收它、也无法判断新旧。

<!-- ask-init:begin workflow v1 -->
## Ask workflow

This project uses the `@andares/pi-toolkits` ask workflow. The steps run in this order:

| step | entry | what it does |
| --- | --- | --- |
| discuss | `/ask` | read-only consult; `scratchpad` is the only write channel |
| spec | `/ask-spec <topic>` | research, ask questions, write `specs/<slug>.md`, review it block by block in the browser, implement only after approval |
| record | `record_change` | after the work: write the change record and one user-visible behaviour sentence |
| review | `/ask-review` | optional third-party model cross-check (check + fix); it leaves no state behind |
| accept | `/ask-uat` | cluster pending change records into acceptance items, verify them on the page, tick them off |

Rules that are easy to break:

- Change records live in `.agents/implementations/`; new ones carry the minute in the name (`YYYY-MM-DD_HHMM_slug.md`) and repeat it in the first line (`# YYYY-MM-DDTHH:MM±HH:MM — title`).
- The acceptance ledger is `.agents/uat/ledger.jsonl`, append-only, committed to git, and belongs to the main checkout. Never edit it by hand: the tools and the page write it.
- Acceptance items are created by clustering on the UAT side, never by an implementation session.
- Specs go in `specs`, memory in `.agents/memory/`, evidence in `.agents/implementations/`.

<!-- ask-init:end workflow -->
