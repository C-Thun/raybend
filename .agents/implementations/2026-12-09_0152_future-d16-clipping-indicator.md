# 2026-12-09T01:52+08:00 — FUTURE 登记 D16：编辑器过曝 / 欠曝指示器开关

按崔总指示，把「编辑时显示画面中过曝 / 欠曝部分的指示器开关」登记为 `FUTURE §D16`，**定档 after release**（D16 为 D 线顺延空号，不改旧编号）。

登记内容不是一句话，而是把开工前必须先想清楚的判据钉住：

- **定位**：与 §11.5 的「眼睛（显示控制点）」同类 —— 纯视图偏好，进 `localStorage`，不进 profile / 缓存签名 / 撤销 / XMP；不是编辑参数，所以不走 `AGENTS.md` §13.1 的 XMP 归类清单。
- **红线**：§2.25 / §2.26（开关只改 uniform 或 shader 分支，不许重新出图、不许第二次载入、不许弹载入提示）、§2.27（显示域，不进 `area` 层）。
- **做法**：掩膜在像素管线里出，不用 DOM 覆盖层 —— 核查后确认 `src/features/editor/ViewportOverlay.tsx` 是矢量层，放不了逐像素掩膜；百分比统计复用现成实现（`crates/raybend/src/display/histogram.rs::histogram_of_rgb8`、`render/working_preview.rs::histogram_rgb8`），不新造第二套全图统计（§2.12）。
- **顺带定的四件事**：只做编辑视口、命令体系接入（核查 `features/commands/catalog.ts` 里 `J` / `Z` 当前均空闲，候选键 `J`，仍须过 `detectConflicts` / `RESERVED_CHORDS`）、画稿先行（`design/editor.ptr` + `.md` 三态）、与直方图面板共用统计而非替代。
- **落点与规格**：`render/` + `src-tauri/src/editor.rs` + `src/features/editor/`；开工前先落 `specs/editor-clipping-indicator.md`（尚未建立）。

同步两处索引：§0.2 档位索引的 after release 行、文末沿革表首行（2026-12-09）。

同轮另做但未改任何代码：项目磁盘占用盘点（`pnpm clean:report` + 定点 `du` / PowerShell），结论只报给崔总、由其本人操作，因此不产生实施记录。
