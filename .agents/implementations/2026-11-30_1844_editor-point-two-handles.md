# 2026-11-30T18:44+08:00 — 控制点拆成两个手柄（100% 范围 + 过渡差值）

按 `specs/editor-point-two-handles.md`（已批准 v1）实现控制点双柄。

## 做了什么

**数据形状（M1）**：`AreaKind::Point` 从单个 `tolerance` 拆成 `core`（100% 范围）+ `delta`（过渡差值），过渡终点 `end = core + delta` 不落库。旧字段 `tolerance` 保留并同步成 `core + delta`：**已存在的定稿把序列化字节当指纹**（`profile_hash` 是 JSON 的 FNV），多两个键就会让所有旧定稿「指纹不一致」，所以旧形状（只有 `tolerance`）序列化时必须逐字节不变。`profile_schema_version` 按内容选：旧形状仍 v3、双柄 v4（`PROFILE_SCHEMA_VERSION` 抬到 4）；`signature()` 同样分新旧两种文本。

**迁移**：`develop::areas::legacy_point_range` 是唯一实现 —— 保住远点（`end = 旧 tolerance`），`core = end − 初始差值`，贴下限时退到 `core=100, delta=50, end=150`；旧的 `0..1` 分数先折到 `100..1000` 再走同一条。出站 DTO 会把旧控制点补齐两个手柄值，前端只认 `core`/`delta`。

**求值（M2）**：`PointWeightConfig` 新增 `luma_band_at` / `chroma_band_at`（直接吃插值位置），`point_weight_at` 供渲染侧使用；`core` 与 `end` **各查各的位置**，不再共用一个插值参数。GPU uniform 第 3 个 vec4 的 `z`/`w` 改存两个位置，`spike.wgsl::area_weight` 只做 `mix`，删掉着色器里的 `(tolerance−100)/900`。

**画布（M3）**：两个手柄同尺寸（视觉 13px、抓取区 20px），重叠时按「离指针更近」判定；线分两段 —— 圆片→近手柄加粗（白线 3.2 / 勾边 4.6），近→远保持细线（1.2 / 2.6）。拖近手柄只改 `core`（`delta` 不变，远手柄跟随）；拖远手柄只改 `delta`（`core` 不动）。读数：近 `100% N`、远 `过渡 +N（到 M）`。夹取规则收敛到 `store::clampPointRange` 一处。

**调试面板（M4）**：`maskDebug` 增加 6 个范围旋钮（`core`/`delta` 的 min/max/初始），旧 localStorage 状态按字段补默认，不丢已调好的权重；生产构建仍完全接触不到。面板还保留 8 个端点值（物理映射）。

**顺手修掉一个真 bug**：`AreaWeight` 存的是插值位置，最初又传进按数值域解释的 `luma_band`，等于做了两次 `position()`，两个手柄被压到端点最左（0.05/0.12），近点之外的像素全成 0。新增 `*_band_at` 入口后 CPU/GPU 共用位置语义，测试（离屏 + 单测）把它钉住。

**管线版本**：`PIPELINE_VERSION` 21 → 22（权重口径变了），全部缓存签名同步。

## 验证

- `pnpm test:rust`：核心 **1675 passed / 11 ignored**、桌面 **206 passed / 3 ignored**，其余组全绿。
- `pnpm typecheck && pnpm test`：**1433 passed / 0 failed**。
- `pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n`、`pnpm build`、`git diff --check`：通过。
- `cargo run -p raybend --example editor-offscreen`：新增「紧凑 150+50 / 默认 300+100 / 极宽 500+500」三组 CPU/GPU 对照，均 **max=1/255**；既有 1/3/32 层、LUT、独立通道曲线、设备恢复继续通过。
- 新增单测：`core_and_end_are_independent_knobs`（两柄独立）、`point_weight_grows_with_end_and_ignores_position`、`legacy_point_json_shape_is_stable`（旧 JSON 逐字节稳定）、`profile_version_splits_legacy_and_two_handle_points`、`larger_transition_affects_more_pixels`（管线级）。
- `pnpm debug:win && pnpm check:win`：主程序 / dist / worker 配套，产物 `/mnt/c/rb-target/raybend/debug/raybend-desktop.exe`。

## 遗留

- `design/editor.ptr` 的 `xjwv9` 帧**没有重画**（只更新了 `design/editor.md` 的决策 10a）：双柄与两段线目前只有文字规格与代码，画稿待补。
- `tolerance` 作为兼容字段与新值并存（`= core + delta`），是**故意**的：旧定稿的指纹靠它保持逐字节稳定；等旧数据都重新保存后可以再评估移除。
- 真机手感（13px 手柄、20px 抓取区、最近命中、两段线粗细对比）需要崔总在 Windows 上确认；离屏只证明像素一致。
- 取样（7×7 中位数）、种子语义、控制点空间性（不画范围圆）均未改动。
