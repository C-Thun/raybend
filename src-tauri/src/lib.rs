//! raybend（光伴）桌面外壳。
//!
//! 这一层**刻意保持很薄**：只做「窗口 + WebView + 命令转发」。
//! 业务逻辑全部在 `raybend` crate 内，且该 crate **不依赖 Tauri**
//! —— 这是为 Tauri 3.0 的运行时重构预留的迁移空间（见 `AGENTS.md` §6.2）。
//!
//! M0-2 的渲染可行性验证会在这里另开一个 `spike-viewport` 调试窗口，
//! 主窗口保持不透明、不受影响。

pub mod base_curve;
pub mod browse;
mod crashpad;
pub mod db;
mod desktop_behavior;
/// 编辑栈的落库命令（M3-W3：读 / 落库 / 重置）。
pub mod develop;
mod distribution;
/// 编辑视口：洞口契约（M3-W1）+ 渲染线程（M3-W2）。
pub mod editor;
pub mod export;
pub mod external_editor;
/// 全屏看图（另开无边框窗口，沉浸式无 UI）。
pub mod fullscreen;
mod import;
pub mod issues;
pub mod organization;
pub mod photo_ai;
pub mod lens;
pub mod lut;
mod migration;
/// 编辑预设 IPC（specs/editor-presets.md）。
pub mod presets;
/// 窗口 ↔ wgpu 的最小胶水（取裸句柄 / 读客户区尺寸）——spike 与编辑视口共用这一份。
mod render_window;
pub mod repo;
mod sidecar;
pub mod source;
mod splash;
pub mod system_preferences;
pub mod tags;
pub mod thumbs;
mod updates;
/// 窗口「工作区布局」（Shift+点击最大化键，`specs/window-work-area-layout.md`）。
mod window_layout;
mod open_url;
mod geo;
/// 窗口还原（记录四角点位比例 + 屏幕身份，启动只判断一次；`specs/window-restore.md`）。
mod window_state;
/// debug 构建自动开 WebView2 调试口（CDP，`.agents/memory/DEBUGGING.md` §1）。发布构建不生效。
mod webview_debug;
mod work;

/// IPC 契约测试（拉把 Rust 序列化出的键名与前端 ts 镜像对齐）。
#[cfg(test)]
mod contract;
mod color_system;
mod color_status;
mod color_profiles;
mod color_batch;
pub mod dirs;
/// 诊断目录命令（打开日志/崩溃记录所在目录；报告包与发送属 W3，未开工）。
mod diagnostics_cmd;
/// 渲染可行性 spike 的调试窗口（`specs/PLAN.md` A.2）。**按需建窗**，不影响主窗口。
pub mod spike_viewport;

/// 主窗口标签（与 `tauri.conf.json` 的窗口配置、`capabilities/default.json` 对应）。
pub const MAIN_WINDOW_LABEL: &str = "main";

/// 启动闪屏的窗口标签（同上）。
pub const SPLASH_WINDOW_LABEL: &str = "splash";

/// 闪屏的**最短停留时长**：就算主窗口已经就绪，也要等它露满这么久（人类 2026-09-17 定）。
///
/// 这条不是技术限制，是观感：闪屏一闪而过反而像「卡了一下」或「闪屏坏了」，
/// 等满 3 秒才像一次有意的开场。所以 `ui_ready` 只是「最快也要等到这时候」，不自成一条路径。
const SPLASH_MIN_VISIBLE: std::time::Duration = std::time::Duration::from_secs(3);

/// 等「界面就绪」的上限（硬兜底）。
///
/// app.db 已返回后，超时允许显示主窗口；仍在迁移则继续留在 splash。
/// 前端挂了（白屏、抛错、dev server 没起）时，这条路径就是「和以前一样，直接看到界面」。
///
/// **比最短停留多 1 秒是刻意的**：这样「是前端说好了、还是兜底放的行」从计时上就能分辨，
/// 也让前两者不会在同一瞬间互相盖过去。
/// （不写成 `SPLASH_MIN_VISIBLE + 1s`：常量里的 `Duration` 相加还不是稳定特性；
/// 两者的大小关系由 `splash_fallback_is_later_than_min_visible` 这个单测盯着。）
const SPLASH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);

/// 闪屏是什么时候露出来的（`setup()` 里 `show()` 之后记一次；dev 不显示闪屏 ⇒ 永远为空）。
///
/// 它是「至少显示 3 秒」这条规则的锚点：为空 ⇒ 剩余时间算 0 ⇒ dev 下主窗口立刻显示。
static SPLASH_SHOWN_AT: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// 闪屏还要再待多久（已经待够、或压根没显示过闪屏 ⇒ `ZERO`）。
fn splash_remaining() -> std::time::Duration {
    remaining_until_min_visible(SPLASH_SHOWN_AT.get().copied(), std::time::Instant::now())
}

/// 「还要再等多久」的**纯计算**：把时钟当入参，单测才能不靠 `sleep` 也覆盖边界。
///
/// `shown_at` 为 `None` 表示这次启动压根没露过闪屏（dev）⇒ 不等。
/// 用 `saturating_sub`：闪屏已经露过头（慢机器、兜底已经放行）时返 `ZERO` 而不是 panic。
fn remaining_until_min_visible(
    shown_at: Option<std::time::Instant>,
    now: std::time::Instant,
) -> std::time::Duration {
    match shown_at {
        Some(shown_at) => {
            SPLASH_MIN_VISIBLE.saturating_sub(now.saturating_duration_since(shown_at))
        }
        None => std::time::Duration::ZERO,
    }
}

/// 命令行标记：带上它启动就顺手把 spike 窗口开出来。
///
/// 为什么需要它：spike 窗口原先只能在**开发页**（`src/dev/SpikeViewport.tsx` 的按钮）里打开，
/// 而打包版根本够不着开发页 —— 可「人类在真机上照 `specs/M2-W1-windows-gpu.md` 逐项验证 GPU」
/// 这条路必须能一键起窗口。`scripts/spike-win.mjs` 就靠它。
const SPIKE_ARG: &str = "--spike=1";

/// 同上，**环境变量**形态。两个都认：脚本是经 WSL→Windows 起进程的，
/// 环境变量能不能透传取决于互操作层，命令行参数则是硬的 —— 两个都给，哪个到了都行。
const SPIKE_ENV: &str = "RAYBEND_SPIKE";

/// 判定「这次启动要不要开 spike 窗口」的**纯函数**：`args` / `env` 当入参，
/// 单测才不用去改进程环境（改环境变量的测试会互相打架）。
///
/// 环境变量按「非空且不是 `0`」算真：脚本传 `RAYBEND_SPIKE=1`，
/// 但人手工写了空值或 `0` 时不该意外弹出一个调试窗口。
fn spike_requested_from(args: &[String], env: Option<&str>) -> bool {
    if args.iter().any(|arg| arg == SPIKE_ARG) {
        return true;
    }
    matches!(env, Some(value) if !value.is_empty() && value != "0")
}

/// [`spike_requested_from`] 的真实入参版本（读进程的 args 与 env）。
fn spike_requested() -> bool {
    let args: Vec<String> = std::env::args().collect();
    let env = std::env::var(SPIKE_ENV).ok();
    distribution::diagnostics_enabled() && spike_requested_from(&args, env.as_deref())
}

/// 前端是否已经报过「界面就绪」（`ui_ready`）。
///
/// 启动兜底线程用它决定**日志摸辞**：报过就绪之后，兜底只是保险，
/// 不该再印「前端仍未报就绪」—— 那句话会把排障的人引向错方向
/// （2026-09-17 我自己就被它误导过一轮：日志里同时出现「主窗口已就绪」与「仍未报就绪」）。
static UI_READY_REPORTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 成功/失败均算返回；首屏和超时都不能跳过仍在执行的 app.db 打开/迁移。
static APP_DB_INITIALIZED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn startup_can_reveal(
    db_finished: bool,
    ui_ready: bool,
    elapsed: Option<std::time::Duration>,
) -> bool {
    db_finished && (ui_ready || elapsed.is_none_or(|elapsed| elapsed >= SPLASH_TIMEOUT))
}

/// 收尾：显示主窗口（并把焦点交给它）+ 关掉闪屏。
///
/// **幂等**：`ui_ready`（前端首屏就绪）、兜底线程、以及「等满最短停留」的那条路径都会调它，先后不定，
/// 所以每一步都只关心「窗口还在不在」，调两次也不会出错。
/// 窗口不存在时静默跳过：Linux 开发配置会整体替掉 `app.windows`（见 `tauri.linux.conf.json`），
/// 那里本来就没有闪屏窗口。
fn reveal_main(app: &tauri::AppHandle) {
    if !APP_DB_INITIALIZED.load(std::sync::atomic::Ordering::Acquire) {
        return;
    }
    use tauri::Manager;
    if let Some(main) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        window_state::apply_pending_maximize(app, &main);
        let _ = main.show();
        let _ = main.set_focus();
        window_state::sync_restore_after_show(app, &main);
    }
    if let Some(splash) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
        let _ = splash.close();
    }
}

/// 「界面好了」—— 由前端在首屏（含字体）就绪后调一次，见 `src/App.tsx`。
///
/// 为什么不让 Rust 自己判断：只有前端知道自己的第一帧什么时候画完
/// （`on_page_load` 在脚本跑完前就发了，那时界面还是空的）。
///
/// **注意它不等于「立刻显示主窗口」**：闪屏至少要露满 `SPLASH_MIN_VISIBLE`
/// （人类 2026-09-17 要求「准备好了也等 3 秒」），这条命令只是把「最早可以显示的时刻」
/// 报上来，真正的收尾由 [`reveal_main_after_splash_min`] 对齐。
#[tauri::command]
fn ui_ready(app: tauri::AppHandle) {
    UI_READY_REPORTED.store(true, std::sync::atomic::Ordering::Relaxed);
    reveal_main_after_splash_min(&app);
}

/// 「界面就绪」的收尾，但**不早于闪屏露满 `SPLASH_MIN_VISIBLE`**。
///
/// 已经等够了（慢机器、或 dev 下压根没闪屏）就直接收尾；否则睡剩下的那点时间再收尾。
/// 多花一个线程是划算的：它把「等够 3 秒」这件事从命令处理里摘出来，前端不必为此阻塞。
fn reveal_main_after_splash_min(app: &tauri::AppHandle) {
    let remaining = splash_remaining();
    if remaining.is_zero() {
        reveal_main(app);
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(remaining);
        eprintln!(
            "[raybend] 主窗口已就绪，等闪屏露满 {} 秒后显示",
            SPLASH_MIN_VISIBLE.as_secs()
        );
        reveal_main(&handle);
    });
}

/// 启动应用。
///
/// # Panics
///
/// Tauri 运行时初始化失败时 panic —— 此时进程已无法提供任何功能。
pub fn run() {
    /*
     * **必须在 `tauri::Builder` 之前**：窗口（连同 WebView2 环境）是按 `tauri.conf.json`
     * 在 builder 里就建好的，setup 跑起来时环境已经创建完，再设环境变量就晚了。
     * 发布构建里这个函数直接返回 `None`，什么都不做。
     */
    webview_debug::install();
    let builder = tauri::Builder::default()
        .append_invoke_initialization_script(splash::initialization_script());
    // 单实例必须第一个注册：第二个实例要在其余插件/窗口初始化之前就被拦下。
    // dev 下跳过，避免 `pnpm tauri dev` 与已安装正式版互相踢；`debug:win` 带 custom-protocol，
    // `is_dev()` 为假，仍然生效。
    let builder = if tauri::is_dev() {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            use tauri::Manager;
            if let Some(main) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                let _ = main.unminimize();
                let _ = main.set_focus();
            }
        }))
    };
    builder
        .plugin(desktop_behavior::init())
        // 目录选择器（建库弹窗的「浏览…」）。官方插件：Windows 走原生对话框。
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::UpdateState::default())
        .manage(db::DbState::default())
        .manage(color_batch::ColorBatchState::default())
        .manage(photo_ai::PhotoAiState::default())
        .manage(thumbs::SourcesMemory::default())
        // 后台重活的优先级队列（编辑会话管道 W2：一条有优先级、去重的重活入口）
        .manage(work::WorkQueue::default())
        // 浏览过的目录的元信息缓存（会话级内存，不落盘 —— 见 specs/photo-meta-and-tile-display.md）
        .manage(source::SourcesMetaCache::default())
        // ⚠️ **导入批次表必须注册**：漏了它，`app.state::<ImportBatches>()` 一调用就 panic
        // （`state() called before manage()`），而且**编译期不报**。真机踩过：
        // 导入点下去没反应、弹窗空着、连「取消导入」都卡住（命令 panic 后 JS 的 promise
        // 永远不 settle）。下面 `every_state_type_is_managed` 那个测试就是用来防复发的。
        .manage(import::ImportBatches::default())
        // 浏览会话态：撤销栈（每库一份）+ 旗标（跨库，内存）+ 当前打开的库缓存
        .manage(browse::BrowseState::default())
        .manage(migration::MigrationState::default())
        .manage(export::ExportState::default())
        .manage(external_editor::ExternalState::default())
        // 编辑视口的洞口事实（M3-W1）：前端报原始值，这里存着并算物理像素版本
        .manage(editor::EditorState::default())
        // LUT 导入的取消开关（进度弹窗的「取消」是真中止，不是关窗了事）
        .manage(lut::LutImportCancel::default())
        // 全屏看图的清单与当前下标（flowbar 的全屏按钮）
        .manage(fullscreen::FullscreenState::default())
        // 窗口还原的进程内记忆（四角/正常态/待最大化；落盘在 windows-state.json）
        .manage(window_state::WindowStateStore::default())
        .invoke_handler(tauri::generate_handler![
            // ── 数据底座的诊断与设置（M1-2）──
            updates::updates_status,
            updates::updates_check,
            updates::updates_begin,
            updates::updates_skip,
            updates::updates_mark_install_prompted,
            updates::updates_install,
            // ── 诊断（W1/W2：日志与崩溃记录所在目录；W3-α：崩溃报告导出）──
            diagnostics_cmd::diagnostics_open_folder,
            diagnostics_cmd::diagnostics_pending_crash,
            diagnostics_cmd::diagnostics_dismiss_crash,
            diagnostics_cmd::diagnostics_export_bundle,
            // 仅开发构建：故意崩一次，验「panic → 记录 + dump」整条链（发布构建里调用会被拒）
            diagnostics_cmd::diagnostics_self_test_crash,
            db::app_paths,
            system_preferences::system_preferences,
            color_system::color_display_snapshot,
            color_system::color_open_system_settings,
            color_profiles::color_profile_library,
            color_profiles::color_prepare_photo,
            color_batch::color_batch_review,
            color_batch::color_batch_commit,
            editor::editor_set_proof,
            color_profiles::color_profile_import_files,
            color_profiles::color_profile_hide,
            color_profiles::color_get_defaults,
            color_profiles::color_set_defaults,
            db::db_status,
            migration::migration_snapshot,
            db::setting_get,
            db::setting_set,
            // ── 来源：最近目录 / 驱动器 / 目录树 / 照片清单 ──
            source::recent_dirs_list,
            source::recent_dir_remember,
            source::recent_dir_forget,
            source::volumes_list,
            source::dir_list,
            source::source_scan,
            source::source_count,
            source::source_paths_status,
            source::dir_meta_ensure,
            source::dir_meta_forget,
            source::file_exif,
            // ── 缩略图（未入库的源文件也要能出图）──
            thumbs::thumb_get,
            thumbs::issue_sources_prepare,
            thumbs::thumb_cache_stats,
            thumbs::thumb_cache_clear,
            // ── 统一取图口（view 与缩略图共用的总入口，M2-W2）──
            thumbs::view_image,
            thumbs::image_histogram,
            tags::tag_list,
            tags::tag_list_all,
            tags::tag_stats,
            tags::tag_prune_unused,
            tags::tag_ensure,
            tags::tag_rename,
            tags::tag_unloaded,
            photo_ai::photo_ai_model_status,
            photo_ai::photo_ai_model_install,
            photo_ai::photo_ai_model_uninstall,
            photo_ai::photo_ai_start,
            photo_ai::photo_ai_foreground,
            photo_ai::photo_ai_tasks,
            photo_ai::photo_ai_task_action,
            organization::organization_buckets,
            organization::organization_photo_tag_state,
            organization::organization_bucket_create,
            organization::organization_bucket_rename,
            organization::organization_bucket_rules,
            organization::organization_bucket_pin,
            organization::organization_bucket_pause,
            organization::organization_bucket_delete,
            organization::organization_bucket_add,
            organization::organization_bucket_remove,
            organization::organization_bucket_remove_many,
            organization::organization_bucket_members,
            organization::organization_bucket_prune,
            organization::organization_tag_sync,
            organization::organization_directory_tag,
            organization::organization_tag_directories,
            organization::organization_tag_directory_counts,
            organization::organization_directory_tags,
            organization::organization_tag_timeline,
            organization::organization_bucket_timeline,
            organization::organization_assets,
            organization::organization_reconcile,
            organization::organization_rules_preview,
            // ── 库（相片仓）──
            repo::repositories_list,
            repo::repository_probe,
            repo::repository_create,
            repo::repository_remount,
            repo::repository_release,
            repo::repository_use_location,
            repo::repository_add_location,
            repo::repository_remove_location,
            repo::repository_counts,
            repo::repository_sync_dir,
            repo::repository_rebuild,
            repo::repository_settings,
            repo::repository_set_template,
            repo::repository_template_preview,
            import::import_precheck,
            import::import_start,
            import::import_pause,
            import::import_resume,
            import::import_cancel,
            import::import_status,
            import::import_errors_export,
            import::import_interrupted,
            // ── 浏览（M2-W1：查询 / 标记 / 撤销 / 旗标 / 删除）──
            browse::browse_page,
            browse::browse_timeline,
            browse::browse_facets,
            browse::browse_markings,
            browse::browse_text_values,
            browse::browse_mark,
            browse::browse_undo,
            browse::browse_redo,
            browse::browse_delete,
            browse::browse_move,
            browse::browse_recycle_restore,
            browse::browse_recycle_purge,
            browse::browse_recycle_empty,
            browse::browse_recycle_summary,
            browse::flags_get,
            browse::flags_set,
            browse::flags_clear,
            // ── 编辑视口（M3-W1：洞口事实的上报与回读）──
            editor::editor_set_viewport,
            editor::editor_viewport_state,
            editor::editor_bind_renderer,
            editor::editor_unbind_renderer,
            editor::editor_set_photo,
            editor::editor_set_params,
            lens::lens_match,
            base_curve::base_curve_profiles,
            base_curve::base_curve_rename,
            base_curve::base_curve_auto_adjust,
            editor::editor_viewport_intent,
            editor::editor_set_reference_issue,
            editor::editor_prefetch_neighbors,
            editor::editor_confirm_tool,
            editor::editor_render_state,
            editor::editor_derived_image,
            editor::editor_overlay_state,
            editor::editor_mask_defaults,
            // ── 编辑栈落库（M3-W3：松手才写库）──
            export::export_variants,
            export::export_snapshots,
            export::export_preset_validate,
            export::export_variant_image,
            export::export_variant_details,
            export::export_tiff16,
            export::export_queue,
            external_editor::external_applications,
            external_editor::external_task,
            export::export_preview,
            export::export_presets_file,
            issues::issue_library,
            issues::issue_create,
            issues::issue_rename,
            issues::issue_delete,
            issues::issue_thumb_get,
            issues::issue_snapshots_ensure,
            lut::lut_library,
            lut::lut_create_category,
            lut::lut_import_directory,
            lut::lut_import_cancel,
            lut::lut_cover,
            lut::lut_hide,
            // ── 编辑预设（specs/editor-presets.md）──
            presets::preset_library,
            presets::preset_create_directory,
            presets::preset_delete_directory,
            presets::preset_rename_directory,
            presets::preset_create,
            presets::preset_delete,
            presets::preset_move,
            develop::develop_get,
            develop::develop_commit,
            develop::develop_edit_target,
            develop::develop_preview_refresh,
            develop::develop_area_seed,
            // ── 窗口布局（Shift+点击最大化键：调整到工作区内的留白矩形）──
            window_layout::window_fit_work_area,
            open_url::open_external_url,
            geo::geo_reverse,
            // 最大化 / 还原：反最大化前修正系统 restore 矩形并做最小尺寸保底
            window_state::window_toggle_maximize,
            // ── 全屏看图 ──
            fullscreen::fullscreen_open,
            fullscreen::fullscreen_payload,
            fullscreen::fullscreen_close,
            // ── 库内目录树的菜单（新建子目录 / 删除空目录，.agents/memory/FUNCTION-BROWSE.md §4.3）──
            dirs::dir_delete_check,
            dirs::dir_delete,
            dirs::dir_create,
            // ── 渲染 spike（M2-W1：透明挖洞 + wgpu 直绘的可行性验证）──
            spike_viewport::spike_open,
            spike_viewport::spike_close,
            spike_viewport::spike_command,
            spike_viewport::spike_snapshot,
            spike_viewport::spike_hit_test,
            spike_viewport::spike_write_report,
            // ── 启动流程 ──
            ui_ready,
        ])
        .manage(spike_viewport::SpikeState::default())
        .setup(|app| {
            /*
             * **诊断层（运行日志 + 崩溃记录）要最早起来**（`specs/logging-and-crash-report.md`）：
             * 后面的任何一步初始化崩了、或运行期崩了，都得有东西可查。
             * 根目录用 Tauri path API 解析（`AGENTS.md` §6.2），核心库只接收路径。
             *
             * 日志与崩溃记录在（Windows）：
             *   `%LOCALAPPDATA%\com.cthun.raybend\logs\raybend.log`
             *   `%LOCALAPPDATA%\com.cthun.raybend\crashes\RB-<日期>-<短码>\`
             */
            if let Ok(data_dir) = crate::db::data_dir(app.handle()) {
                let diagnostics = raybend::diagnostics::init(&data_dir);
                log::info!(
                    target: "app",
                    "应用启动 session={} previous_unclean={} diagnostics_root={}",
                    diagnostics.session_id(),
                    diagnostics.previous_unclean(),
                    diagnostics.root().display(),
                );
                // 调试口是环境变量在 builder 之前设的（那时日志层还没起），这里补一行落盘记录
                if let Some(port) = webview_debug::enabled_port() {
                    log::info!(
                        target: "app",
                        "debug 构建：WebView2 调试口 127.0.0.1:{port}（RAYBEND_CDP=0 可关）"
                    );
                }
                // 崩溃助手（W4）：起不来只是少一份 dump，日志与 panic 记录照旧
                let _ = crashpad::attach(
                    diagnostics.recorder(),
                    &raybend::diagnostics::paths::crashes_dir(diagnostics.root()),
                );
            } else {
                eprintln!("[diagnostics] 应用数据目录解析失败 —— 本次没有落盘日志");
            }
            // 旧全局小图缓存（`cache/_sources/thumbs.db`）已无读者：一次性删掉，各库按需重建。
            match crate::thumbs::cleanup_legacy_sources_cache(app.handle()) {
                Ok(freed) if freed > 0 => {
                    log::info!(target: "thumbs", "已清理旧全局小图缓存：{freed} 字节");
                }
                Ok(_) => {}
                Err(error) => log::warn!(target: "thumbs", "旧全局小图缓存清理失败：{error}"),
            }
            color_system::install(app.handle());
            use tauri::Manager;
            /*
             * 迁移通知的钩子要**赶在第一次开库之前**装上：
             * 后台 `db::warm_up` 可能触发 `app.db` 升级；快照必须先可用。
             */
            migration::install(app.handle());
            /*
             * 窗口还原：在**任何 show() 之前**套用上次关闭时的四角点位。
             * 状态文件独立于 app.db，所以 setup 就能读；主窗口此刻还是 hidden，
             * 应用几何不会让用户看到跳变。只执行一次，失败只记日志、不重试。
             */
            if let Some(main) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                window_state::install(app.handle(), &main);
            }
            /*
             * 启动闪屏（见 `tauri.conf.json` 的 `splash` 窗口与 `public/splash.html`）。
             *
             * 两个窗口都是 `visible: false` 声明的：主窗口藏到「界面就绪」是刻意的
             * —— 否则闪屏期间能看到它在下面一行一行地渲染。
             *
             * 时序：闪屏至少露 `SPLASH_MIN_VISIBLE`；前端更早就绪也等满它；
             * 前端一直不就绪则走 `SPLASH_TIMEOUT` 兜底（人类 2026-09-17 要求最短 3 秒）。
             *
             * 开发模式下（`pnpm tauri dev`，定义就是 `!cfg!(feature = "custom-protocol")`）：
             * **不弹闪屏，并且立刻显示主窗口** —— 否则每次起 dev 都要白等 3 秒兜底，
             * 而且 `pnpm smoke:ui` 会在 CDP 目标列表里多看到一个窗口。
             */
            if tauri::is_dev() {
                if let Some(splash) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
                    let _ = splash.close();
                }
                if let Some(main) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                    window_state::apply_pending_maximize(app.handle(), &main);
                    let _ = main.show();
                    window_state::sync_restore_after_show(app.handle(), &main);
                }
            } else {
                if let Some(splash) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
                    let _ = splash.show();
                    // 「至少露满 3 秒」从**这一刻**算起（不是从 setup 进来说起）。
                    let _ = SPLASH_SHOWN_AT.set(std::time::Instant::now());
                }
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(SPLASH_TIMEOUT);
                    // 只在**真的**没等到前端就绪时才这样印：报过就绪之后这里只是保险
                    // （app.db 若还在迁移，reveal_main 会保留 splash）。
                    if !APP_DB_INITIALIZED.load(std::sync::atomic::Ordering::Acquire) {
                        eprintln!("[raybend] 应用数据仍在打开/升级，继续显示闪屏");
                    } else if !UI_READY_REPORTED.load(std::sync::atomic::Ordering::Relaxed) {
                        eprintln!(
                            "[raybend] 闪屏已露满 {} 秒但前端仍未报就绪，按兜底显示主窗口",
                            SPLASH_TIMEOUT.as_secs()
                        );
                    }
                    reveal_main(&handle);
                });
            }
            // setup 先返回让 splash 有机会绘制；数据库打开不占窗口事件线程。
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                db::warm_up(&handle, &handle.state::<db::DbState>());
                APP_DB_INITIALIZED.store(true, std::sync::atomic::Ordering::Release);
                let elapsed = SPLASH_SHOWN_AT.get().map(std::time::Instant::elapsed);
                if startup_can_reveal(
                    true,
                    UI_READY_REPORTED.load(std::sync::atomic::Ordering::Relaxed),
                    elapsed,
                ) {
                    reveal_main_after_splash_min(&handle);
                }
            });
            lens::warm_up();
            // 渲染 spike 的调试窗口（`specs/M2-W1-windows-gpu.md` 那张清单要用它）。
            // 位置放在闪屏逻辑**之后**：它是调试设施，正常启动路径不该受它影响。
            //
            // **成功也记一行**：这张日志是「窗口到底开没开」的**唯一外部证据** ——
            // `tasklist /v` 只显示进程的**主窗口**标题，看不见第二个窗口（我最初就是靠它
            // 误判成「没开」的）。开不起来也只记日志，不能让主程序起不来。
            if spike_requested() {
                match spike_viewport::open_window(app.handle()) {
                    Ok(_) => eprintln!("[raybend] spike 调试窗口已打开"),
                    Err(error) => eprintln!("[raybend] spike 窗口没能开起来：{error}"),
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("启动 Tauri 应用失败").run(|app,event| {
            if matches!(event,tauri::RunEvent::Exit) {
                // 正常退出的兜底（CloseRequested 没走到时再用内存快照写一次；崩溃不会到这里）
                window_state::save_on_exit(app);
                photo_ai::shutdown(app);
                // 正常退出：flush 日志 + 删 session.lock（不删的话下次启动会被判成「未正常退出」）
                if let Some(diagnostics) = raybend::diagnostics::current() {
                    log::info!(target: "app", "正常退出");
                    diagnostics.shutdown();
                }
                // 助手靠「client 断开」自行退出，这里再 kill 兜底（避免孤儿进程）
                if let Some(crashpad) = crashpad::current() {
                    crashpad.shutdown();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use crate::spike_requested_from;
    use std::collections::HashSet;

    /// 启动标记的判定：命令行参数与环境变量两路都要认，
    /// 而且**不能**把空值 / `0` / 形近参数误判成「要开 spike 窗口」。
    ///
    /// 漏接这根线的后果实测过（2026-09-17）：人类跑了 `pnpm spike:win`，
    /// 起起来的却是**正常主界面**、中间没有镂空 GPU 区，那张 GPU 清单一步都走不下去 ——
    /// 而脚本还在那儿印「已经开了」。
    #[test]
    fn spike_window_opens_only_on_an_explicit_marker() {
        fn args(list: &[&str]) -> Vec<String> {
            list.iter().map(|item| item.to_string()).collect()
        }

        // 两路各自都能单独触发
        assert!(spike_requested_from(
            &args(&["raybend-desktop.exe", "--spike=1"]),
            None
        ));
        assert!(spike_requested_from(
            &args(&["raybend-desktop.exe"]),
            Some("1")
        ));
        assert!(spike_requested_from(
            &args(&["raybend-desktop.exe"]),
            Some("true")
        ));

        // 不给标记就不开
        assert!(!spike_requested_from(&args(&["raybend-desktop.exe"]), None));
        assert!(!spike_requested_from(
            &args(&["raybend-desktop.exe"]),
            Some("")
        ));
        assert!(!spike_requested_from(
            &args(&["raybend-desktop.exe"]),
            Some("0")
        ));

        // 形近参数不能误判（与 worker 标记那条测试同一个教训）
        assert!(!spike_requested_from(
            &args(&["raybend-desktop.exe", "--spike"]),
            None
        ));
        assert!(!spike_requested_from(
            &args(&["raybend-desktop.exe", "--spike=0"]),
            None
        ));
        assert!(!spike_requested_from(
            &args(&["raybend-desktop.exe", "--raybend-raw-worker"]),
            None
        ));
    }

    /// 本 crate 里所有可能提到状态类型的源文件（新增文件时补进来）。
    const SOURCES: &[(&str, &str)] = &[
        ("lib.rs", include_str!("lib.rs")),
        ("db.rs", include_str!("db.rs")),
        ("import.rs", include_str!("import.rs")),
        ("updates/mod.rs", include_str!("updates/mod.rs")),
        ("migration.rs", include_str!("migration.rs")),
        ("repo.rs", include_str!("repo.rs")),
        ("source.rs", include_str!("source.rs")),
        ("thumbs.rs", include_str!("thumbs.rs")),
        ("window_state.rs", include_str!("window_state.rs")),
    ];

    /// 把 `...::Foo::default()` / `...::Foo` 收敛成**类型名** `Foo`。
    ///
    /// 关键是要把方法调用那一段（`default()`）丢掉 —— 它长得像类型但其实是调用。
    fn type_name(path: &str) -> String {
        let parts: Vec<&str> = path
            .split("::")
            .map(str::trim)
            .filter(|part| !part.is_empty() && !part.contains('('))
            .collect();
        parts.last().copied().unwrap_or_default().to_string()
    }

    /// 取出 `prefix` 之后**括号配平**的那一段（够用即可，不做完整解析）。
    ///
    /// 必须配平：`.manage(db::DbState::default())` 里第一个 `)` 是 `default()` 的，
    /// 按「找第一个右括号」切会把类型名切成 `db::DbState::default(`（第一版就是这么错的）。
    fn balanced_after<'a>(text: &'a str, prefix: &str, open: char, close: char) -> Vec<&'a str> {
        let mut out = Vec::new();
        let mut rest = text;
        while let Some(index) = rest.find(prefix) {
            let tail = &rest[index + prefix.len()..];
            let mut depth = 1usize; // prefix 自带一个 open
            let mut end = None;
            for (offset, ch) in tail.char_indices() {
                if ch == open {
                    depth += 1;
                } else if ch == close {
                    depth -= 1;
                    if depth == 0 {
                        end = Some(offset);
                        break;
                    }
                }
            }
            match end {
                Some(offset) => {
                    out.push(&tail[..offset]);
                    rest = &tail[offset..];
                }
                None => break,
            }
        }
        out
    }

    /// 闪屏「至少露满 3 秒」的边界：没露过 / 刚露 / 露了一半 / 正好够 / 超了很久。
    ///
    /// 纯计算（时钟当入参），所以不靠 `sleep` 也不会有 3 秒的测试耗时。
    #[test]
    fn splash_min_visible_boundaries() {
        use std::time::{Duration, Instant};

        let shown = Instant::now();
        let remaining = super::remaining_until_min_visible;

        // 没显示过闪屏（dev）⇒ 一点都不等，主窗口立刻显示
        assert_eq!(remaining(None, shown), Duration::ZERO);
        // 刚露出来 ⇒ 还得等满最短停留
        assert_eq!(remaining(Some(shown), shown), super::SPLASH_MIN_VISIBLE);
        // 露了 1 秒 ⇒ 还差 2 秒
        assert_eq!(
            remaining(Some(shown), shown + Duration::from_secs(1)),
            Duration::from_secs(2)
        );
        // 正好够 ⇒ 0（不是负数，也不 panic）
        assert_eq!(
            remaining(Some(shown), shown + super::SPLASH_MIN_VISIBLE),
            Duration::ZERO
        );
        // 超了很久（慢机器 / 兜底已经放行）⇒ 0
        assert_eq!(
            remaining(Some(shown), shown + Duration::from_secs(86_400)),
            Duration::ZERO
        );
    }

    #[test]
    fn startup_waits_for_app_db_even_after_ui_ready_or_timeout() {
        use std::time::Duration;
        let reveal = super::startup_can_reveal;
        assert!(!reveal(false, true, Some(Duration::from_secs(30))));
        assert!(!reveal(false, false, Some(super::SPLASH_TIMEOUT)));
        assert!(!reveal(false, true, None));
        assert!(!reveal(true, false, Some(Duration::ZERO)));
        assert!(!reveal(
            true,
            false,
            Some(super::SPLASH_TIMEOUT - Duration::from_nanos(1))
        ));
        assert!(reveal(true, false, Some(super::SPLASH_TIMEOUT)));
        assert!(reveal(true, true, Some(Duration::ZERO)));
        assert!(reveal(true, false, None));
        // db_finished 表示成功或失败都已返回；不能把错误当永久 pending。
        assert!(reveal(true, false, Some(Duration::from_secs(30))));
    }

    /// 兜底必须**晚于**最短停留：否则它会抢在「等满 3 秒」前面把闪屏关掉，
    /// 那条人类要求就成了摆设。
    #[test]
    fn splash_fallback_is_later_than_min_visible() {
        assert!(super::SPLASH_TIMEOUT > super::SPLASH_MIN_VISIBLE);
    }

    /// 每条命令用 `app.state::<T>()` 取的状态，**都必须在 builder 里 manage 过**。
    ///
    /// 这一条看着像废话，但漏注册的后果是「运行期 panic + 前端卡死」而不是编译错误，
    /// 且只在真机点那条命令时才炸（2026-09-16：`ImportBatches` 漏了，整个导入挂掉）。
    #[test]
    fn every_state_type_is_managed() {
        let mut managed: HashSet<String> = HashSet::new();
        let mut used: Vec<(String, String)> = Vec::new();

        for (file, text) in SOURCES {
            for path in balanced_after(text, ".manage(", '(', ')') {
                managed.insert(type_name(path));
            }
            for path in balanced_after(text, "state::<", '<', '>') {
                used.push(((*file).to_string(), type_name(path)));
            }
        }

        // `state::<T>()` 里的 T 也可能是泛型参数（`app.state::<Self>()` 之类）——
        // 这里只要求「要么 manage 过，要么是明显的非状态类型（全大写或含泛型）」
        let missing: Vec<String> = used
            .iter()
            // 单字母是泛型占位符（`state::<T>`），不是状态类型
            .filter(|(_, name)| name.len() > 1 && !managed.contains(name))
            .map(|(file, name)| format!("{file}: {name}"))
            .collect();

        assert!(
            missing.is_empty(),
            "这些类型被 app.state::<T>() 取用，但没在 builder 里 .manage() 注册：\n{}",
            missing.join("\n")
        );
    }
}
