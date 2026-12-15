# 修以下几个 bug：编辑总览缩图延迟 · 浮层被 titlebar 盖住

> 崔总 2026-12 口述（原话）：
> 「editor 左下角的 overview 缩图略更新时间延迟非常严重，刚才测了有好几秒，编辑区别大图都改了
> 那个缩图还没改，之前更是遇到了延迟几十秒的情况，这里有什么技术困难吗？缩图不需要那么精确吧，
> 而且我认为这是编辑时缩图，不需要直接引用提供给 browse 用的那几个真缩图」
> 「flowbar 右边信息栏的鼠标指向点击复制的那个按钮被 titlebar 挡住了，现在开始出现修了 a 坏了 b
> 的情况了，这块单元测试能钉死吗？」
>
> 状态：待实施。两个 bug 根因均已定位（bug 2 已用 CDP 实测确认），下面写的是**可执行规格**。

---

## 0. 一句话结论

| # | 症状 | 根因（一句话） |
| --- | --- | --- |
| A | 编辑区大图已更新，左下总览缩图要等几秒～几十秒 | 总览读的是 **browse 用的 1920 预览**，而那张图每次落库都要**重新真解码 + AVIF 编码**（实测冷渲染 6.7 s），且刷新**串在那次渲染之后** |
| B | flowbar 右侧 `easy copy` 气泡被 titlebar 盖住 | Ark 5.40 / Zag 1.47 起 popper **不再写内联 `z-index`**，我们的 z 阶梯只给 `--z-index` 变量 —— 变量的消费者没了，positioner 的计算值是 `auto`（实测），于是被 titlebar 的 `z-70` 压住 |

两条都**不是**算法难题，都是「接错了一条本来为别的场景设计的管道」和「依赖了第三方的一个内部约定」。

---

## 1. Bug A：编辑总览缩图延迟

### 1.1 现在的链路（逐段，含实测数）

```text
拉杆松手 / 任何 confirm（AGENTS.md §2.21 的节点）
  │
  ├─ thumbs.refresh(path)                      → 384 网格档（edited RAW 也要真解码，1.3 s 起）
  ├─ setIssueThumbRevision(+1)                 → 定稿卡片
  └─ previews.push(path, persistTail, rev)     → 后台：develop_preview_refresh
                                                   ├─ render_latest_cached   = 1920 AVIF（输入边 3840）
                                                   └─ render_profile_thumb   = 384 AVIF（又一遍）
          └─ .then(() => overviewImages.refresh(path))   ← ★ 总览被吊在这里
                    └─ view_image(path,"screen") → 1920 AVIF 字节 → WebView 解码 → 上屏
```

实测成本（`.agents/implementations/2026-10-27_view-request-single-flight.md` §结论）：

| 段 | 1920 冷渲染 | 说明 |
| --- | --- | --- |
| 解码 | ≈ 2.0 s | RAW 线性解码，20MP 实测 1267–1432 ms |
| 显影 | ≈ 71 ms | 管线本身很便宜 |
| **AVIF 编码** | **≈ 4.65 s** | 1920 档 q90 4:4:4 —— **最大头** |
| 合计 | **≈ 6.75 s** | 每次落库都要重来（栈指纹变了 ⇒ 缓存自然失配） |

开高质量降噪时更糟：`geometry_input_edge(Screen) = 1920 × RAW_OVERSAMPLE(2) = 3840`，
BM3D 在 3840 输入边上实测 **16.02 s/趟**（`.agents/implementations/2026-10-10_finalize-chain-and-preset-dblclick.md`）。
（手动入口 2026-11-05 已撤，但**自动调整仍可能写入 `nrMethod: "high"`**，见 `src/features/editor/store.ts:1485`
—— 所以「延迟几十秒」至今仍可复现。）

### 1.2 技术困难是什么（回答崔总的问题）

**没有算法困难。** 真正的困难是三条结构性事实：

1. **RAW 的代价跟图多小无关。** `rawler_backend.rs` 永远做全分辨率去马赛克，`max_edge` 只影响最后那次缩放
   （`finish(img, req.max_edge, …)`）。所以「要一张小图」也得付 1300–1400 ms 的真解码，
   只有走**相机内嵌预览**（`pick_embedded`，实测 50–80 ms）才能绕开。
2. **我们给总览接的是为另一件事设计的产物。** 1920 预览的定位是「看图载入期的过渡帧」（`FUNCTION-IMAGING.md` §3），
   它的尺寸、编码（AVIF q90）、刷新时机（进/出编辑 + 定稿）都是为了**大图**。总览只需要 ~250 CSS px。
3. **全进程只有一条 RAW 管道**（`raw/worker.rs` 的 `PriorityGate`，`busy` 单槽 + 三级优先）。
   1920 那趟是 `DecodePriority::Low`，但它一旦开跑就会占住槽位；总览自己的请求排在后面。

所以「缩图慢」= 1.3–2 s 解码 + 4.65 s 编码 + 排队，而大图快是因为**编辑会话已经解码过了**
（`editor_working.rs`：`edge = 0` 直接用缓存的工作图，不重解码、不重编码）—— 两者根本不是一条路。

### 1.3 方案（已按崔总拍板：只用内存 / 内嵌预览优先 / 落库后更新）

新增一个**编辑器专用的小图用途**，与大图、与 browse 的 384/1920 完全解耦。

| 项 | 决定 | 理由 |
| --- | --- | --- |
| 尺寸档 | 新增 `SizeClass::Overview`，**长边 640** | 总览盒最宽 ≈ 252 CSS px（`EDITOR_LEFT_WIDTH 280 − 2×panel-pad − 2×8`）；DPR 2.5 才需要 630 px。640 一次到位，比 384 稳，比 1920 省一个数量级 |
| 像素来源 | **内嵌预览优先**（够大就用），没有才真解码 | 50–80 ms vs 1300–1400 ms。8bit 准线性，对导航缩图足够（与 tiles 现口径同源） |
| 编码 | **JPEG q85**（`EncodeFormat::Jpeg`） | 一次性过渡图，不进库缓存；AVIF 的 4.65 s 一分钱都不该花在这里 |
| 缓存 | **只在内存**：Rust 侧不留盘，前端 `ThumbQueue` 的 blob URL 就是缓存 | 崔总：不与 browse 的真缩图共用。这样也不会每次落库往 `cache/full` 写一个新文件再触发回收 |
| 刷新时机 | **confirm 落库之后一次**（松手 / 归位 / 应用 / 开关…，即 §2.21 的节点） | 崔总选「松手后更新」；拖动过程中不动 |
| 解码优先级 | `DecodePriority::High`（编辑器当前照片档） | 它只持有极短（内嵌预览路径 ~50 ms），且服务的正是当前这张 |

**落点（按现有结构复用，不新造管线）：**

- `crates/raybend/src/thumbnail/render.rs`
  - `SizeClass` 加 `Overview`：`long_edge() = 640`、`as_str() = "overview"`、
    `clamps_display_aspect() = false`（同 `Screen`：总览要整张，极端横幅不裁）、
    `render_sig()` 给一个**不写盘也不撞名**的串（`jpeg-q85-overview-v24`）。
    注意：`all()` 现在是 `[Self; 3]`，要改成 4 元数组（编译器会把漏改的 `match` 一起揪出来）。
  - **新增谓词** `prefers_embedded()`（只有 `Overview` 为真），不要把内嵌快路挂在
    `clamps_display_aspect()` 上（那是 3:1 截取语义，与“用不用内嵌预览”是两件事）。
  - `render_raw_file` 的内嵌预览分支：现在条件是 `size.clamps_display_aspect() && edit.is_empty()`；
    改成 `(size.prefers_embedded()) || (size.clamps_display_aspect() && edit.is_empty())`，
    并把 `edit` 传给 `encode_with_format`（`prepare_pixels → apply_develop` 这条 8bit 准线性路径
    **已经存在**，不需要新写数学）。内嵌图不够大（`pick_embedded` 的 75% 口径）时自然落到真解码 —— 无需额外分支。
- `crates/raybend/src/display/mod.rs`：`ImagePurpose` 加 `Overview`（`size_class()` → `SizeClass::Overview`）。
- `src-tauri/src/thumbs.rs`：`view_image` 里 `Overview` 走**独立函数** `render_overview(...)`：
  由 `issue_of` 取当前栈 → `render_file_with_profiles(…, SizeClass::Overview, …,
  RenderOptions::new(EncodeFormat::Jpeg, DecodePriority::High), …)` → 直接返回字节，
  **不碰** `FullCache` / `thumbs.db` / `SourcesMemory`（三个缓存的读写都要绕开）。
- `src/api/db.ts`：`ImagePurpose` 联合类型加 `"overview"`。
- `src/workspaces/editor/EditorWorkspace.tsx`
  - `overviewImages.load`：`getViewImage(path, "overview")`。
  - `confirmEdit` 的 `.then()`：**新增** `overviewImages.refresh(path)`（落库已落地，栈是新的）；
    **删除** `previews.push(...).then(...)` 里那句 `overviewImages.refresh(path)` —— 刷新不再吊在 1920 上。
  - 撤销/重做那条 effect（`EditorWorkspace.tsx:1379` 附近）同样处理：`overviewImages.refresh` 挂落库，
    不挂 `previews.push`。
- `src/features/editor/left-panel.tsx`：`overviewThumb` 的注释改成「走 Overview 档（长边 640，内存）」，
  逻辑（`request` + `get().url`）不变 —— `ThumbQueue` 已经保证**旧图留守、新图就绪后原子换 URL**（无闪白）。

**不许做的事（红线）：**

- 不许让 `Overview` 读或写 `<库根>/cache/full/`、`cache/thumbs.db`（崔总：不引用 browse 的真缩图）。
- 不许把总览改回 `screen`/`grid`。
- 不许为总览在 `develop/` 里写第二套像素数学（复用 `prepare_pixels → apply_develop` 与 `render_file_with_profiles`）。

### 1.4 与 §2.25「没有档位」的关系（写下来免得以后被误判违规）

§2.25 管的是**看图**（browse view / compare / 全屏 / editor 视口）——那些地方永远原图像素。
总览是**导航缩图**，不是「看图」，它今天用的也是被缩过的 1920。这条不新增档位矛盾：
`Overview` 只服务「编辑器左下的那一块 250px 的导航框」，不进任何看图路径。

### 1.5 预算

| 场景 | 目标 | 依据 |
| --- | --- | --- |
| 有 ≥ 1280 px 内嵌预览的 RAW | **≤ 200 ms** p50（松手 → 缩图上屏） | 内嵌解码 50–80 ms + 1280 边管线 + 640 JPEG 编码 |
| 无可用内嵌预览 | ≤ 2 s（真解码兜底） | 已知的真解码下限；**不为此再优化**，记日志即可 |
| 位图（JPG/TIFF…） | ≤ 150 ms | 直接解码 + 管线 |
| 内嵌预览路径失败 | 退真解码；真解码也失败 | 报 `Toast`（§2.29），不留空白 |

实测数字必须写进实施记录（真机 Windows，含一张 45MP RAW）。若内嵌路径实测 > 500 ms，
再评估「从编辑会话已解码的图上离屏出图」（更彻底，但要动渲染线程，单独立项，不在本规格内）。

---

## 2. Bug B：`easy copy` 气泡被 titlebar 盖住

### 2.1 实测（不是推断）

用 CDP 打开 `/dev/kitchen-sink`（vite dev server），悬停一个带提示的图标按钮，读 tooltip positioner：

```text
inline : position: absolute; isolation: isolate; …（没有 z-index）
computedZ : auto
varZ      : 88          ← 我们的 --z-index 赋值还在，但没人读它
```

再往 `<body>` 注入一条 `position:fixed; z-index:70`（= titlebar 的档位）的横带盖住气泡后，
`document.elementFromPoint(气泡中心)` 从「命中气泡」变成**命中横带** —— 气泡确实被压在下面。

### 2.2 根因

`src/index.css` 的 z 阶梯给 popper 只赋了变量（`--z-index: var(--z-popover) !important`），
依赖 Zag 自己写 `z-index: var(--z-index)`。**现在这套（Ark 5.40.0 / Zag 1.47.0，2026-11-10 升上来的）
已经不是这套机制了**（怀疑是那次升级引入，未逐版本核对）：

- `getPositionerProps()` 的 style 来自 `popperStyles.floating`，其中
  `zIndex: applyStyles === false ? "var(--z-index)" : undefined` —— 我们没传 `applyStyles: false`，所以**不写**；
- 改成 `syncZIndex(floating, content)`：只有当**内容元素**的**计算** `z-index` 不是 `auto` 时才回填。
  我们的 Content 没有 z-index ⇒ 永远不回填。

于是所有 popper（tooltip / menu / select / combobox / date-picker）的计算 z 都是 `auto`，
在根堆叠上下文里被 `titlebar`（`relative z-(--z-titlebar)` = 70）压住。
dialog 不受影响 —— 它早在 2026-09-20 就改成了**直接写 `z-index`**（`index.css` 里那段注释就是当时的记录）。

### 2.3 修法

- `src/index.css`：popper 位置器那三条规则**直接写 `z-index`**（不再只赋变量）：

  ```css
  [data-scope="menu"][data-part="positioner"],
  [data-scope="tooltip"][data-part="positioner"],
  [data-scope="select"][data-part="positioner"],
  [data-scope="combobox"][data-part="positioner"],
  [data-scope="date-picker"][data-part="positioner"] { z-index: var(--z-popover) !important; }

  [data-scope="tooltip"][data-part="positioner"][data-easy-copy-tip] { z-index: var(--z-easy-copy-tip) !important; }
  ```

  保留 `--z-index` 那两句也可（对旧版本无害），但**必须**有直写的那句 —— 并在注释里写明
  「Zag 1.47 起不再回填内联 z-index，别再只赋变量」。
- 不改任何组件代码（`Tooltip` / `Menu` 的 `data-*` 已经在了）。

### 2.4 「单元测试能钉死吗？」——能钉住一半，另一半必须靠冒烟

诚实结论分三层：

| 层 | 能钉住什么 | 现状 |
| --- | --- | --- |
| **CSS 契约单测**（`src/styles/tokens.test.ts`，纯 node） | 「popper 位置器必须**直写** `z-index`」+ 阶梯顺序 `toast > easy-copy-tip > popover > modal > titlebar > scrim` | 现有那条**断言的正是 `--z-index`**（`assert.match(base, /\[data-easy-copy-tip\][^{}]*\{[^{}]*--z-index: …/)`）—— 它全程通过、症状却真实存在。**这就是「修了 a 坏了 b」的机制：测试钉的是变量，不是效果。**要改成断言 `z-index:` |
| **冒烟命中测试**（`scripts/ui-smoke.mjs` + `KitchenSink`） | 真实的绘制顺序：一条 `z-index: var(--z-titlebar)` 的假横带压在气泡上时，`elementFromPoint(气泡中心)` 必须仍落在气泡内 | 目前只有「菜单 vs flowbar（无 z）」一条，**压不住今天这个 bug**。新增这一条（与 M1-8 的菜单断言同形） |
| 真机目视 | 观感 / 动画 / 具体像素 | 归崔总 |

**为什么必须有第 2 层**：绘制顺序是浏览器行为，纯 node 单测看不见。第 1 层只能保证「我们写了正确的声明」，
保证不了「第三方仍然按我们以为的方式消费它」—— 今天坏的就是后一半。冒烟里那条 `elementFromPoint`
是唯一能同时覆盖两半的守门人（而且它不依赖真机、不依赖 Windows，`pnpm smoke:ui` 就跑）。

顺带：`tokens.test.ts` 里「变量被引用但没定义」那条已有检查，保持不动。

---

## 3. 影响面清单（AGENTS.md §2.23）

| 面 | 会不会被这次改动碰到 | 处理 |
| --- | --- | --- |
| 数据库 schema | 否 | — |
| XMP 侧车 | 否（不新增/不改编辑参数，不写 sidecar） | — |
| 缩略图缓存口径（§2.24 / §6.5） | **是**：新增一个**不落盘**的用途 | 只读源码、不写 `cache/full` 与 `thumbs.db`；`render_sig` 只用于内存键，不参与 `drop_other_pipeline_versions` 的清理 |
| `FUNCTION-IMAGING.md` §3/§4 表格 | **是**：那里写着「总览（右上角）在合适的时间基于 preview 展示」 | 同一次改动里改口径为「编辑器总览走 Overview 档，内存 JPEG；1920 preview 不再服务总览」 |
| `.agents/memory/LIMITS.md` | **是**（一笔） | Overview 长边 **640** 要登记（新硬上限）。内存侧沿用 `overviewImages` 现有的 `maxEntries: 24`（`ThumbQueue` 前端缓存），不动 |
| 命令体系（§2.15） | 否 | 不是用户可触发的功能 |
| 撤销节点（§2.21） | 否 | 不新增操作节点；只是把既有节点后的刷新改成走新用途 |
| z 轴阶梯（`DESIGN.md` §8.5 + tokens.test） | **是** | 阶梯值不变，只改「怎么落地」；单测断言换成 `z-index` |
| 冒烟脚本 | **是** | 新增一条命中测试用例 + KitchenSink 一个钩子（`data-z-band`） |
| Rust ⇄ worker 协议 | 否 | 不新增协议字段 |
| 窗口 / 单实例 | 否 | — |

---

## 4. 测试与验收

### 4.1 单元测试（必做，`pnpm test` / `pnpm test:rust`）

1. `SizeClass::Overview`：`long_edge() == 640`、`as_str() == "overview"`、`parse("overview")` 往返、
   `all()` 含它、`clamps_display_aspect()` 为 false、`prefers_embedded()` 为 true、
   `render_sig(Overview)` 与 Grid/Screen/Full 互不相同。
2. `render_raw_file` 的内嵌预览分支：**带编辑栈**时 `Overview` 也走内嵌（用一个合成小图 + 假 `DecodedSource` 断言
   `PixelOrigin::RawEmbeddedPreview`），而 `Screen` 仍要求真解码（回归钉子）。
3. `ImagePurpose::Overview`：`size_class()` 映射、`parse("overview")`。
4. `view_image` 分派：`Overview` **不调** `FullCache` / `library_thumbs`（可用注入的假缓存断言零调用，
   或对 `render_overview` 做单测，把「不写盘」写成显式断言）。
5. `tokens.test.ts` 改断言：popper 位置器规则里必须出现 `z-index: var(--z-popover) !important`
   与 `z-index: var(--z-easy-copy-tip) !important`；阶梯顺序不变。
6. 既有 `preview-queue` / `thumb-queue` 测试全绿（总览刷新不再依赖 preview 队列，队列本身不改）。

### 4.2 冒烟（`pnpm smoke:ui`）

1. **新增**：KitchenSink 放一条 `z-index: var(--z-titlebar)` 的假横带 + 一个 `EasyCopy`，
   悬停后断言气泡中心 `elementFromPoint` 命中气泡内部（今天这条会**失败**，修完通过）。
2. 既有「菜单不被 flowbar 压住」「标题栏提示翻到下方」两条保持通过。

### 4.3 真机（崔总）

- 编辑一张 RAW，连拉三根拉杆，每次松手看总览：应在一瞬间（≤200 ms 量级）跟上；日志里
  `[view] ← overview … Nms` 应有实测数字。
- flowbar 右侧信息区悬停：`点击复制` 气泡完整可见、可读，不被 titlebar 切掉；点一下变 `已复制`。
- 顺带目视：标题栏菜单、右栏下拉在打开弹窗时仍在最上面（z 阶梯整体复活）。

---

## 5. 不在本次范围

- 编辑会话 → 离屏小图直出（彻底不等解码）。若 §1.5 的实测打脸再立项。
- 384 网格档（`thumbs.refresh`）在 edited RAW 上同样要真解码 1.3 s 的问题 —— 同源但属于
  browse tiles / 胶片带的画质口径，另开一单。
- 1920 AVIF 编码 4.65 s 本身的优化（编码器参数 / 并行）—— 独立性能课题，不在本次。

---

## 6. 验收清单

- [ ] `SizeClass::Overview`（640 / 内嵌优先 / JPEG）落地，单测齐备
- [ ] `ImagePurpose::Overview` + `view_image` 分派，**零磁盘缓存读写**有断言
- [ ] `overviewImages` 改走 `overview`；`confirmEdit` 与撤销 effect **不再**把总览挂在 `previews.push` 上
- [ ] 总览刷新在落库后立即触发（prev 图留守、新图就绪后原子替换）
- [ ] `index.css` popper 直写 `z-index`；`tokens.test.ts` 断言改为 `z-index`
- [ ] `smoke:ui` 新增 z-band 命中用例，且**先在未修的树上验证它确实失败**（反向验证）
- [ ] `FUNCTION-IMAGING.md` §4 的「总览基于 preview」口径更新
- [ ] `pnpm typecheck && pnpm test && pnpm test:rust`、`lint:colors / lint:arch / lint:i18n` 全绿
- [ ] 实施记录写清实测延迟（RAW 内嵌路径 / 真解码兜底各一条）
