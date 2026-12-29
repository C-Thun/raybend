# 2026-12-29T16:48+08:00 — 修复进入编辑即卡死（总览读取自激 error 重试）+ 派生路径身份按编辑目标匹配

2026-12-29 15:45 崔总报正式版 0.3.1 从浏览切编辑直接卡死。现场取证：`raybend-desktop` 主进程空闲（Rust 侧无进展，日志停在渲染器就绪），WebView2 renderer 主线程单核 100% 空转；用 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 给安装版开 CDP 复现后，Debugger.pause 抓到调用栈在 Solid 响应式更新里反复进入 `PreviewFrame` 的 `<Show when={props.src}>` getter。

**根因 1（卡死）**：`left-panel.tsx::overviewThumb` 在响应式读取里同时调用 `overviewImages.request()` 与 `get(path).url`。派生 revision 未就绪时 `loadDerived` 返回 `null` → `ThumbQueue` 记 `error`，而队列对 `error` 允许重试；`error` 发布触发该 getter 重跑 → 再次 `request()` → 再次 `error`，形成持续占用微任务队列的死循环（主线程被饿死，连 CDP 命令都收不到）。显示状态停在「No photo selected / Loading」。

**根因 2（修完卡死后验证发现）**：渲染线程的 `derivedPath` 是实际编辑目标（默认基底 RAW → `_RAW/xxx.RW2`），而总览/胶片带队列的键是资产的显示文件（`xxx.JPG`）。派生预取 effect 用 `currentPath()`（JPG）去比 `state.derivedPath`（RW2），永远不匹配 → 总览一直 Loading；`editor_derived_image` 也必须传编辑目标路径而非队列键。

**改动**：
- `src/features/editor/source.ts` 新增 `overviewImageUrl`：只读 `queue.get(path).url`，绝不在响应式读取里发请求；`left-panel.tsx::overviewThumb` 改用它。总览加载改由 `EditorWorkspace` 的同源派生 effect 在 overview/grid 两字节齐备后 `overviewImages.refresh(path)` 单点触发。
- `src/lib/editor-derived.ts` 新增 `derivedRevisionForPhoto(state, editPath, photoPath, queueKey)`：队列键按当前照片显示路径匹配，派生身份按编辑目标路径匹配。`EditorWorkspace` 的派生预取与 `loadDerived` 用编辑目标路径调 IPC、用浏览路径做队列键/缓存键，并让预取 effect 依赖 `expectedPhotoPath()`。

**回归测试（先验证会抓旧实现）**：
- `src/features/editor/model.test.ts`：「总览只读不请求」用真实 `createThumbQueue` + Solid `createRoot/createEffect` 模拟 `PreviewFrame` 的响应式读取：load 未就绪（null）时读取不得发起加载（若把 `request` 放回读取路径，loader 会被调 2 次并断言失败——已临时注入旧实现确认测试变红），派生就绪后 `refresh` 触发唯一一次加载并拿到 URL。
- `src/lib/editor-derived.test.ts`：钉住 JPG 显示文件 + RAW 编辑目标时的派生 revision 匹配、非当前照片/目标未解析/路径未追平一律返回 null。

**验证**：
- `pnpm typecheck`、`pnpm test`（1468 passed）、`pnpm lint:colors && pnpm lint:arch && pnpm lint:i18n`、`pnpm build` 全过。
- `pnpm debug:win` 后用 CDP 驱动同一路径（浏览选 JPG+RAW 照片 → 切编辑）：主线程全程可响应，无冻结；渲染器就绪发布派生后左下总览出现 blob 图（t+20s），胶片带 139 张正常。真机人工验收仍按分工由崔总做。

**备注**：调查时用系统 `comsvcs MiniDump` 生成的 635 MB 转储 `C:\Users\andar\AppData\Local\Temp\raybend-renderer-45108.dmp` 因 ACL 属 SYSTEM/Administrators 删不掉，可忽略或管理员清理。
