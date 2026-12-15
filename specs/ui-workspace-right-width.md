# workspace 右列：加宽 10% + 一级/二级滚动

> 崔总 2026-12-09 口述（原话要点）：
> 「把 4 个模块下的 right 都统一加宽 10%，同时修改其内部构造，要确保不会超出 right 的指定宽度……
> 不该出现滚动条的时候就绝对不能出现滚动条……索性就定义 right 或是 left 可以有多个滚动条，
> 但滚动条只有一级，如果滚动条内有滚动条，那么次级滚动条……设计成为无滚动条样式，
> 但是如果上下哪个方向只要有内容能滚，就在内容区域加一个纵向的 fade out 渐变，大约 10 像素左右，
> 然后在这个区域的中间，加一个向上或向下的小三角箭头……滚到头后消失。」
>
> 设计稿：`design/scroll-hint.ptr`（board `1SZEJ`）+ `design/scroll-hint.md`。
> 状态：实施中（本批只做右列；左列可调、不动）。

## 1. 宽度（四个 flow 共用一份令牌）

| 档位 | 现在 | 改为 | 内容宽 |
| --- | --- | --- | --- |
| 紧凑 | 276 | **304** | 258 → **286** |
| 宽松 | 288 | **316**（= 紧凑 + 12） | 258 → **286** |

- 取整到 304；宽松档维持「紧凑 + 12」，两档内容宽必须相等（这条不变式不能破）。
- `--panel-pad` / `--panel-pad-scroll` **不动**（维持现有的两边切进尺寸），+28px 全进内容。
- 两档内容宽推出：`304 − 6 − 2 − 10 = 286`、`316 − 12 − 8 − 10 = 286`（10 = thin 滚动条实测槽宽）。

## 2. 横向滚动条根因（editor 色盘页签）

`ColorWheel` 轮名 span 同时用了 `flex-1`（盒子由外层给足）和 `fade-x-end-fit`
（那是给「内容宽度盒子」的补偿：`padding-right:20px` + `margin-right:-20px`）。
结果 border box 比槽位宽 8px，越出行右缘 → 纵向滚动容器 `scrollWidth 266 > clientWidth 258`
→ 出现横向滚动条。**修法**：去掉该 span 的 `fade-x-end-fit`（已验证 266 → 258）。

叠加一道结构性兜底：**所有列内纵向滚动容器禁止横向滚动**（`overflow-x: hidden`，
`scroll-y-reserved` 统一加），任何残留的 1–8px 都不再变成横向滚动条。

## 3. 一级 / 二级滚动

**规则**：滚动区的祖先链上还有滚动区 → 二级；同级并列都算一级。

- 一级：现有细滚动条 + `scrollbar-gutter: stable` 槽位 + 滚动侧 `--panel-pad-scroll`。
- 二级（hint）：无滚动条、不占槽；能滚的方向 10px `mask` 淡出；8×5 三角（`fg-accent`）居中压在淡出带里；
  滚到顶/底对应一侧消失。规格见 `design/scroll-hint.md`。
- 实现：`components/ui/ScrollBar.tsx::ScrollBox` 新增 `bar="hint"`（默认 `auto` 行为不变）。
- 落点：浏览右栏拍摄信息块（`[data-browse-exif-scroll]`，嵌在 `[data-browse-info]` 里）。
- 同级并列保持现状：导入左列库列表/目录树、导出右列预设/设置、编辑左列上面板/底部信息。

## 4. 滚动占宽统一（右列）

| 位置 | 现状 | 改成 |
| --- | --- | --- |
| 浏览右（信息面板） | stable + 滚动侧 padding | 不变（已是标准） |
| 编辑右（参数区） | stable + 滚动侧 padding | 不变 |
| 导入右（库列表） | `ScrollBox`（stable），aside 6/6 | aside 横向 padding 归位到子块：滚动区 `pl-panel-pad / pr-panel-pad-scroll`，固定块 `px-panel-pad` |
| 导出右（预设 / 设置） | `overflow-auto`，无 stable、无滚动侧 padding | 同上；两处滚动区改 `scroll-y-reserved` + `overflow-x-hidden` |

目的：四个 flow 右列内容宽一致（286），滚动条出现/消失不引起内容跳动。

## 5. 验收

- 单元/类型：`pnpm typecheck && pnpm test`；`pnpm lint:colors`、`lint:arch`、`lint:i18n`。
- 冒烟：四个 flow 右列 `scrollWidth === clientWidth`；编辑右栏逐页签；hint 提示随滚动位置出现/消失。
- 真机 / 视觉 / Windows 滚动条宽度由崔总确认。
