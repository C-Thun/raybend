# 二级滚动（hint）

> 画稿：`design/scroll-hint.ptr`（board `1SZEJ`）。本文是它的说明与**实现契约**。
> 规则由崔总 2026-12-09 定：**滚动条只有一级**；嵌在滚动区里的滚动区不再画条。

## 1. 它解决什么

右列里「滚动区套滚动区」时，两条滚动条会挤在同一条边上，而且内层那条在列中间截断，
看起来像界面坏了。二级滚动改用**无条演化**：不画滚动条，改用边缘淡出 + 一枚三角提示，
告诉用户「这一块还能滚」，但不占宽、不抢视觉。

## 2. 判据：什么时候用 hint

| 情形 | 处理 |
| --- | --- |
| 滚动区的**祖先链上还有滚动区** | **二级 → hint**（本稿） |
| 同级并列（彼此不是祖先） | 都算一级，各保留细滚动条 |
| 弹窗内的列表 | 不在左/右列里，保持现状 |

- 目前唯一落点：浏览右栏的**拍摄信息块**（`[data-browse-exif-scroll]`，嵌在信息面板
  `[data-browse-info]` 里）。
- 同级并列的既有例子（**不动**）：导入左列的库列表 / 目录树、导出右列的预设列表 / 设置表单、
  编辑左列的上面板 / 底部信息。
- 左列不参与本批改造（列宽可调，崔总 2026-12-09）。

## 3. 三个组成部分

| 部分 | 规格 |
| --- | --- |
| **无滚动条** | `scrollbar-width: none` + `::-webkit-scrollbar { display: none }`（复用 `.scrollbar-none`）；不预留槽位，内容满宽 |
| **边缘淡出** | 视口上/下缘各 **10px**，用 `mask-image` 纵向渐变淡**内容本身**（不是盖一层底色 —— 换面板底色仍成立）；只在能滚的那一侧出现 |
| **三角提示** | **8×5** 实心等腰三角，颜色 `fg-accent`（辅色；深色 `#F0B033` / 浅色 `#8F5C00`，两种主题都够醒目），水平居中、压在淡出带里；顶部指上（▲）、底部指下（▼）；`pointer-events: none`、`aria-hidden` |

## 4. 四态

`data-scroll-edge` = `none` / `top` / `bottom` / `both`，阈值 **1px**：

- `scrollTop <= 0` → 顶部淡出与 ▲ 消失；
- `scrollTop + clientHeight >= scrollHeight - 1` → 底部淡出与 ▼ 消失；
- 内容不够滚（`scrollHeight <= clientHeight`）→ `none`。

画稿四张卡片对应这四态：`sh-card-1`（none）/ `sh-card-2`（top）/ `sh-card-3`（bottom）/ `sh-card-4`（both）。

## 5. 交互

- 滚动方式不变：滚轮、双指划动、触屏拖拽、键盘 Tab 到内部可聚焦元素。
- 三角与淡出**不接受点击**，只表达「这个方向还有内容」。
- 更新时机：`scroll`（passive）+ `ResizeObserver`（容器与内容），无轮询。
- 出现/消失用 150ms 透明度过渡；淡出带本身直接切换（10px 太小，做动画反而闪）。

## 6. 令牌与尺寸

| 名字 | 值 | 说明 |
| --- | --- | --- |
| `--scroll-hint-fade` | `10px` | 新增，放基础 `:root`（不随密度变） |
| 三角 | 8×5 | 内联 SVG 三角形，`fill: currentColor` + `text-fg-accent`（辅色；浅色主题自动压暗） |
| 滚动条占位 | **0** | 二级不预留槽位（一级才用 `scrollbar-gutter: stable` + `--panel-pad-scroll`） |

## 7. 实现约定

- 扩展现有的 `components/ui/ScrollBar.tsx::ScrollBox`，不新建第二套滚动原语：

  ```tsx
  <ScrollBox bar="hint" class="max-h-96">…</ScrollBox>
  ```

  默认 `bar="auto"` 行为与现在完全一致（一级：细滚动条 + 槽位预留 + `overflow-x-hidden`）。

- `bar="hint"` 分支内部结构：relative 包装层 + 滚动层（`overflow-y-auto` + `.scrollbar-none`）
  + 两枚绝对定位提示层；调用方的 `class` 仍落在滚动层（`max-h-96` / `flex-1` 语义不变）。
- **不要**给 hint 滚动区再叠 `scroll-y-reserved` —— 那是给有滚动条的一级留槽用的。
- 样式集中在 `src/styles/scrollbar.css` 的 `.scroll-hint` 段（mask 四态 + 三角层），
  颜色只走令牌（`lint:colors` 管得到）。

## 8. 与画稿对照

| 帧 | 节点 | 内容 |
| --- | --- | --- |
| `Components / Scroll / 二级滚动（hint）` | `1SZEJ` | 整块画板 |
| ① 无溢出 · 无提示 | `sh-card-1` | 内容不满一屏，任何提示都不出现 |
| ② 顶部还有内容 · ▲ | `sh-card-2` | 顶部 10px 淡出 + ▲（内容已上滚 10px） |
| ③ 底部还有内容 · ▼ | `sh-card-3` | 底部 10px 淡出 + ▼ |
| ④ 两端都有 · ▲▼ | `sh-card-4` | 两端同时 |
| 几何与令牌 | `sh-geo` | 10px 淡出带、8×5 三角、无条满宽 |
| 一级 / 二级的关系 | `sh-cmp` | 左：细滚动条 + 槽位；右：hint |

自检截图：`paintress shot design/scroll-hint.ptr /tmp/scroll-hint.png --board 1SZEJ --scale 1`。
截图是 Agent 自检，真机观感仍由崔总确认。
