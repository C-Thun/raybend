# SPEC: 四路调色（色盘）与色调

> 画稿：`design/editor.ptr` 的 `cFdk6`（面板常态）、`cWheelStates`（拖动 / 越界 / 复位三态）、`scrWheel`（色轮零件）。
> 说明：`design/editor.md` §3.13。评审时对着这三帧看。

## Context

第 3 组「色盘」页签从 2026-11-05 起就是空面板占位，`FUTURE.md` D11 已把**四路色盘**定为发版前要做，连实现口径（每通道 1D、折进影调表）都写在 2026-11-02 的评估里。这一轮把它做出来。

同时补一个白平衡的缺口：现在只有**色温**，没有**色调**（绿/洋红）。专业用户第一眼看色彩面板就会找它，`crs:Tint` 的映射位也早留着。

DaVinci 那块面板的面积我们拿不到，但它有一个可改进的事实：绝大多数调整发生在圆心那一小圈，圆盘外圈基本没用。所以本轮的盘面不复刻它的量程，而是把**整个盘面**铺在“常用区间”上，强染色靠越界继续加（下面 D3）。

## Goal

编辑右栏「色盘」页签里出现 2×2 四个色轮（阴影 / 中间调 / 高光 / 偏移），拖动准星就能给**当前选中的层**染色；每个轮子下方一根电平条，双击轮心复位。拖动手感是相对式的：按下后鼠标隐去，位移按橡皮筋推准星。

色彩页签在色温下面多一根「色调」滑杆，与色温一起构成完整白平衡。

## Scope

**做**：四路色盘（12 个标量参数）、每轮电平条、拖动 / 单击跳点 / 双击复位 / Shift 精调 / 溢出计量、面板 2×2 布局、`tint` 参数与滑杆、预设的 `grade` 组、XMP 归类、DEV 手感调参面板。

**不做**：全局色相旋转（另议）、HSL / 颜色混合器、轴心、阴影/高光饱和度、亮度混合、`crs:ColorGrade*` 映射（要有 Lightroom 样本逐项对照才写）、色盘的跨图复制粘贴、全部复位按钮。

## Decisions

- **D1 逐通道 1D，不做亮度分段**：四轮解析成每通道的 lift / gamma / gain / offset 系数，折进现有影调表（默认层）与 `DisplayLuts`（area 层）。理由：这是唯一能同时保住 GPU 快速路、层性能与零着色器改动的做法；按 luma 分段加权（darktable / Lightroom 那一路）跨通道、进不了表。
- **D2 位置：显示域、曲线之后、色度之前**：接在 `specs/editor-area.md` §4.5 的 4b（曲线）之后——正向高光中性化与饱和度都作用在**染色后**的值上。色盘必须在饱和度之前（否则跨通道、进不了表），必须在曲线之后（曲线定亮度结构，染色作用于结构之上）。
- **D3 盘面 = 常用区间，越界续加**（崔总 2026-12-02 定）：盘内 0→满盘 = 饱和 0→17（约 DaVinci 的 1/6 半径），拖出盘外继续累积到 100。每一寸盘面都落在实用区间，强染色靠越界拿。
- **D4 12 个标量，不引入结构体**：每轮 `hue / sat / level` 三个数，`target: layered`。这样预设、`signature()`、撤销快照、`rb:profileJson` 全部自动跟随，不需要碰序列化形状。
- **D5 所有层都能用**：默认层、全图层、控制点层都开放（`FUTURE.md` 说的“等 area GPU 化”前置条件已满足）。控制点 + 色盘就是局部染色。
- **D6 三种手势**：拖动 = 相对橡皮筋；单击（位移 < 3px）= 准星跳到该点；双击轮心 = 复位色相与饱和。
- **D7 中心点 = 复位热区**：视觉 6px（比滑块把手 14px 小），命中区 22px。界面上因此没有复位按钮。
- **D8 面板留在右栏第 3 组页签**，不动现有结构；**不做自动滚动**（右栏不许自己跳，崔总 2026-09-28 定），要找它就滚一下。
- **D9 预设新开 `grade` 组**：快照版本**保持 3**（多一个可选大类，不改语义），旧预设照读。
- **D10 XMP：13 条全部 `NOT_MAPPED`**：`crs:` 里没有层概念，且 ColorGrade 的 Hue/Sat 是亮度分段语义、与我们的 lift/gamma/gain 不同；没有样本对照前不写近似值。
- **D11 全默认时逐位恒等**：13 条参数都在默认值时，渲染结果与今天逐字节一致 —— 因此**不抬 `PIPELINE_VERSION`**，旧缓存不失效。
- **D12 tint 放「色彩」页签色温右边**，不放色盘面板：色温与色调是一对，拆到两个页签等于让人找两次。
- **D13 不加「全部复位」，但每轮给一个重置按钮**（2026-12-14 崔总：右上角的电平数字跟盘面拖动无关、看着莫名其妙）：按钮与双击轮心都是**整轮归位**（偏色 = 色相 + 饱和，亮度 = 电平）；顶栏「重置修改」仍覆盖整张照片。
  单轮重置不进全局命令面板、不占全局热键：作用目标由具体轮子决定，与参数拉杆双击复位 / 曲线通道复位同类；盘内 `Home` / `Delete` 与双击轮心保留。

## Approach

### 参数与数学

每轮三个参数解析成四个通道系数（`G/L/Γ/O` 是相对中性的偏移量）：

```text
y = x·(1 + G) + L·(1 − x)        // 黑点 = L，白点 = 1 + G
y = signed_pow(y, 1 / (1 + Γ))   // 中间调幂
y = y + O                        // 整体平移
```

每个轮子的色相/饱和先转成一个**三通道方向向量** `dir`（和为 0、最大分量为 1），再按系数摊到三个通道上：`L = LIFT_LEVEL·level + LIFT_SAT·sat·dir`，其余三轮同理。系数常量：

| 轮 | level 系数 | sat 系数 | 中性 |
| --- | --- | --- | --- |
| lift（阴影） | 0.25 | 0.25 | L = 0 |
| gamma（中间调） | 0.50 | 0.40 | Γ = 0 |
| gain（高光） | 0.60 | 0.60 | G = 0 |
| offset（偏移） | 0.12 | 0.15 | O = 0 |

解析后夹取：`L ∈ [−0.5, 0.8]`、`G ∈ [−0.8, 1.5]`、`Γ ∈ [−0.7, 1.2]`、`O ∈ [−0.5, 0.5]`；`signed_pow` 的指数夹在 `[0.2, 5]`。饱和 100 是“极端染色”（单通道 gain 约 ±0.6），因此**盘内的 0–17 才是日常区间**。

`signed_pow(y, k) = sign(y)·|y|^k`，负值与超过 1 的值原样保留符号，层间不夹取。

### 折叠点（零着色器改动）

- CPU 快路：`pipeline.rs::encode_and_curve` 末尾接色盘，`ChannelLuts::build`（默认层）与 `DisplayLuts::build`（area 层）自动带上；域外的 `encode_and_curve_extended` 同样接。
- 交互 CPU：`working.rs::display_reference` 的曲线表之后接；`gpu_description` 的两行表与 `low_offsets` / `high_offsets` 一起带上。
- GPU：`render/tone.rs` 的表与 `render/spike.wgsl` 的 `area_display` 表都由上面这些构造函数产出，**WGSL 一行不改**。
- `PreparedArea::prepare` 的 `needs_display` 要加 `grade.is_active()` 一项，否则“只有色盘的层”会留在纯线性域里、色盘静默失效。

### 手感（橡皮筋）

按下时记下起点、隐藏鼠标（`cursor: none`），此后只看位移：

```text
p = 起点向量 + 指针位移              // 盘内单位：像素
r = |p|
r ≤ TRAVEL  →  sat = SAT_SOFT · r / TRAVEL
r > TRAVEL  →  sat = SAT_SOFT + (r − TRAVEL) · OVERFLOW_RATE
hue = 从正上方顺时针的角度(p)
```

`TRAVEL = 30px`（盘内准星行程）、`SAT_SOFT = 17`、`OVERFLOW_RATE = 0.28 单位/px`（约再拖 300px 到 100）。盘内速率约 0.57 单位/px，越界降到约一半 —— 这就是“拉得越远，同样的改动要多拖一截”。按住 `Shift` 起手，整个手势按 1/4 速率走（不中途切换，避免跳变）。

松手时鼠标在**当前物理位置**重新出现 —— 浏览器层无法把系统光标摄回按下点（Resolve / LR 会摄回）。这是与参考实现的已知差异，不做补偿。

### 组件

- `components/ui/ColorWheel.tsx`（**新增**）：一个色轮 = 环 + 盘 + 十字 + 中心点 + 准星 + 溢出计 + 12 颗溢出珠 + 电平条。受控组件，只发 `onChange / onCommit / onReset`。
- `components/ui/SliderTrack.tsx`（**从 `SliderRow` 抽出来**）：轨道 + 填充 + 把手这一块目前只活在 `SliderRow` 里；色轮的电平条是同一件事的紧凑形态，抽成共用件后两边都用它，不写第二份。
- `features/editor/wheels-panel.tsx`（**新增**）：2×2 网格 + 每格的名字 / 重置按钮 / 色轮 / 电平条；重置按钮把该轮**偏色与亮度一起**归零。
- `features/editor/wheel-reset.ts` + `.test.ts`（**新增**）：四种色轮共用的整轮归位动作；单测覆盖默认层 / 非默认层、其它轮子不受影响、每次操作只确认一次。
- `lib/wheel-feel.ts`（**新增**）：上面的手势数学做成纯函数（指针位移 → hue/sat），单测覆盖；四个常量集中在这一个文件，DEV 面板可覆盖。

色环不是图片：`tokens.css` 里定义 `--wheel-ring`（`conic-gradient`，红在 0deg）与 `--wheel-ring-mask`（`radial-gradient` 挖出环带），组件只引用令牌 —— `lint:colors` 不许组件里出现色值字面量。

### 键盘与无障碍

色轮是 `role="slider"` 的可聚焦元素：`aria-valuenow` = 饱和、`aria-valuetext` = “色相 212 度，饱和 8.4”、`aria-label` = 轮名。方向键 ←/→ 改色相 ±1°、↑/↓ 改饱和 ±0.5，按住 `Shift` 步长 ×10，`Home` 或 `Delete` 复位。电平条本身是 Ark Slider，键盘能力现成。

### 撤销节点（§2.21）

色轮松手、双击复位、电平条松手、tint 松手 —— 四处都接 `onConfirm`。拖动过程只发内存参数，不落库；切层与换照片不算用户操作。

## Data & contracts

`crates/raybend/assets/develop-params.json` 增 13 条（`params.rs` 镜像 + 断言测试）：

| id | 范围 | 步长 | 默认 | origin | target | 组 |
| --- | --- | --- | --- | --- | --- | --- |
| `liftHue` / `gammaHue` / `gainHue` / `offsetHue` | 0..360 | 1 | 0 | center | layered | grade |
| `liftSat` / `gammaSat` / `gainSat` / `offsetSat` | 0..100 | 0.1 | 0 | start | layered | grade |
| `liftLevel` / `gammaLevel` / `gainLevel` / `offsetLevel` | −100..100 | 1 | 0 | center | layered | grade |
| `tint` | −100..100 | 1 | 0 | center | layered | color |

`tint` 按 `[1 + 0.10t, 1 − 0.20t, 1 + 0.10t]` 乘进 `Resolved::gains`（t = tint/100），与色温的增益比**相乘**、不另开字段。

`sat` 的小数位是 1（盘内只有 17 个单位，整数步太粗）；`hue`、`level`、`tint` 都是整数。

预设：`PRESET_GROUPS` 加 `grade`，`snapshotFromStack` / `sanitizePresetSnapshot` / `applyPreset` / 预设面板的 chips 各接一处；快照 `version` 仍是 3。

XMP：13 条进 `NOT_MAPPED` 并写理由（色盘无层概念、ColorGrade 语义不同；tint 与色温同为 as-shot 基线口径）。

## Files

**Rust**

| 文件 | 职责 |
| --- | --- |
| `crates/raybend/assets/develop-params.json` | 13 条参数契约 |
| `crates/raybend/src/develop/params.rs` | 镜像表（测试逐条比对） |
| `crates/raybend/src/develop/grade.rs` | **新**：参数 → 通道系数、`dir` 映射、夹取、单测 |
| `crates/raybend/src/develop/mod.rs` | 导出 `grade`，并在 `Resolved` 旁接上 |
| `crates/raybend/src/develop/color.rs` | `tint_gain` 与色温增益并列 |
| `crates/raybend/src/develop/pipeline.rs` | `Resolved`、`encode_and_curve(_extended)`、`needs_display`、`DisplayLuts::build`、`gpu_area_layer`、参考实现 |
| `crates/raybend/src/develop/working.rs` | `display_reference` 早退条件、`gpu_description` 表与端点偏移 |
| `crates/raybend/src/xmp/mapping.rs` | 13 条 `NOT_MAPPED` |

**前端**

| 文件 | 职责 |
| --- | --- |
| `src/components/ui/ColorWheel.tsx` | **新**：色轮 + 溢出计 + 紧凑电平条 |
| `src/components/ui/SliderTrack.tsx` | **新**（从 `SliderRow` 抽出）：轨道 / 填充 / 把手 |
| `src/features/editor/SliderRow.tsx` | 改用 `SliderTrack`，外观不许变 |
| `src/features/editor/wheels-panel.tsx` | **新**：2×2 网格、名字与重置按钮（整轮归位） |
| `src/features/editor/panels.tsx` | 用 `WheelsPanel` 取代 `SwatchPanel` |
| `src/features/editor/params.ts` | 13 条装饰 + `grade` 组 + tint 行 |
| `src/lib/wheel-feel.ts` + `.test.ts` | **新**：手势数学与四个常量 |
| `src/lib/presets.ts` / `preset-panel.tsx` | `grade` 组 |
| `src/dev/WheelDebugDialog.tsx` | **新**（仅 DEV）：手感常数实时覆盖，仿 `MaskDebugDialog` |
| `src/styles/tokens.css` | `--wheel-ring` / `--wheel-ring-mask` |
| `src/i18n/zh-CN.ts` / `en-US.ts` | 四个轮名、`tint`、复位提示；`editor.swatch.empty` 删除 |

**文档**：`specs/editor-area.md` §3.2 / §4.5、`specs/xmp-sidecar.md` §5.1、`design/editor.md` §3.13（本轮已改）、`.agents/implementations/` 一条记录。

## Milestones

**M1 参数与管线**（不碰界面）

契约 + `params.rs` 镜像 + `grade.rs` + `tint` 增益 + 三处折叠点 + 参考实现。验收：`pnpm test:rust -p raybend grade` 与 `pnpm test:rust` 全绿；全默认时 `map_pixel_exact_with` 与今天逐位相等；带色盘时每通道方向符合预期（红轮推 → R 升、G/B 降）。

**M2 色轮组件与面板**

`SliderTrack` 抽取 + `ColorWheel` + `wheels-panel` + 手感 + 键盘/aria + 令牌。验收：`pnpm typecheck && pnpm test` 与三条 lint 绿；`wheel-feel` 单测覆盖边界（0 位移、正好 TRAVEL、越界、反向、NaN）；真机上看拖动、单击跳点、双击复位、溢出珠、切层。

**M3 面板周边**

tint 滑杆进色彩页签 + `grade` 预设组 + DEV 手感面板。验收：存一个只含 `grade` 的预设并复用；旧预设照读；DEV 面板改常数即时生效且不影响生产构建。

**M4 收口**

离屏 CPU/GPU 对照加一条色盘用例、三份文档改完、实施记录。验收：`cargo run -p raybend --example editor-offscreen` 差 ≤ 1/255。

## Verification

- `pnpm test:rust -p raybend grade`、`pnpm test:rust`（§5.3 的唯一 Rust 门）。
- `pnpm typecheck && pnpm test`、`pnpm lint:colors`、`pnpm lint:arch`、`pnpm lint:i18n`、`pnpm build`。
- 单元测试覆盖：中性恒等、方向向量三原色、夹取边界、指数夹取、越界段坐标映射、`tint` 两向对称、`needs_display` 门槛（只有色盘的层必须跨域）、预设组往返、XMP 归类（既有测试自动覆盖）。
- **真机（崔总）**：拖动跟手程度、越界手感、双击复位、控制点层里染色、两档密度下的单元格宽度、`cursor: none` 是否有残影。单元测试通过 ≠ 手感通过。

## Risks

1. **手感只能真机定**：`SAT_SOFT` / `TRAVEL` / `OVERFLOW_RATE` 三个数决定成败，单测证明不了。缓解：集中在一个文件 + DEV 面板可实时改，UAT 定完再固化。
2. **逐通道极端值越界**：gain 拉满时单通道可到 2.5 倍，会硬裁。缓解：系数夹取 + 单调性与中性保持测试；极端只影响该通道，不会污染其他通道。
3. **`needs_display` 漏判**：漏了就是“area 层里色盘不生效”且毫无提示。缓解：补一条“只有色盘的层”测试，并对照 `identity_area_layer_is_bit_identical…` 的写法。
4. **`cursor: none` 在 WebView2 的残影**：拖动中系统光标可能不立刻消失。缓解：先按标准做法做，真机不行就自绘一个小圆环顶替；这是纯外观改动，不动机手。
5. **宽度两套口径**：画稿内容区 239、真机 268，单元格 112 vs 127。缓解：色轮固定 108 居中、电平条 `fill_container`，两套宽度只是留白差异（§5.1「纯尺寸差异不算偏离」）。

## Open questions

（无。手感常数属 UAT 调参，不改本规格的结构。）
