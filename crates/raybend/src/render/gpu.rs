//! wgpu 上下文：把 surface 挂到窗口、上传测试图、画一帧、resize、设备丢失与恢复。
//!
//! 本模块**不依赖 Tauri**（`AGENTS.md` §4：业务 crate 不许依赖 tauri）——
//! 它只接受一对 `raw-window-handle` 的裸句柄（[`RawHandles`]），
//! 从 Tauri 窗口上取句柄统一由 `src-tauri/src/render_window.rs` 负责。
//!
//! # 为什么用裸句柄 + `unsafe`
//!
//! 安全路径（`Instance::create_surface(&window)`）要求 surface 的生存期**不长于**那个窗口对象，
//! 于是渲染器要么持着窗口（`Arc`）并把它和 surface 放进同一个自引用结构里，要么就得
//! 每次绘制都重新建 surface。裸句柄是 wgpu 官方给这种情况留的出口
//! （[`wgpu::SurfaceTargetUnsafe::RawHandle`]），代价是**我们自己要保证窗口活得比 surface 久** ——
//! 这一条由 editor/spike 会话的生命周期保证：窗口先建、后建上下文，关窗时先丢上下文再丢窗口。
//!
//! # A.2 里跟这里有关的几项
//!
//! - `raw-window-handle` 版本一致性：本 crate 用的 `wgpu 30` 与 `tauri 2` 都吃 rwh 0.6
//!   （`Cargo.lock` 里只有一份 `raw-window-handle 0.6.2`）—— 这是最容易翻车的地方，
//!   版本一旦分叉，`create_surface` 会在**运行时**失败而不是编译期。
//! - 透明挖洞：surface 的 `alpha_mode` 与 clear 色决定透出来的东西对不对，报告里会记下来。
//! - 平台呈现由 [`PresentationAdapter`] 选择；`WGPU_BACKEND` 显式诊断覆盖仍由 wgpu 读取。
//! - 设备丢失：`device.destroy()` 演练 + 恢复重建。

use std::sync::Arc;

/*
 * 句柄类型用 **wgpu 自己 re-export 的 rwh**（`wgpu::rwh`）而不是直接依赖 `raw-window-handle`：
 * A.2 把「rwh 版本不一致」列为最常见的集成失败点 —— 版本一旦分叉，
 * `create_surface` 是**运行时**失败而不是编译期。用 wgpu 的那一份就永远同版本。
 * （`tauri 2` 也吃 rwh 0.6，`Cargo.lock` 里只有一份 `raw-window-handle 0.6.2`。）
 */
use wgpu::rwh::{RawDisplayHandle, RawWindowHandle};

use super::image::RenderImage;
use super::presentation::PresentationAdapter;
use super::stats::AdapterInfo;
use super::viewport::{AlphaMode, CompareGesture, CompareGestureStep, Viewport};

/// 从窗口上取下来的一对裸句柄（rwh 0.6）。
#[derive(Debug, Clone, Copy)]
pub struct RawHandles {
    pub display: RawDisplayHandle,
    pub window: RawWindowHandle,
}

/// 上下文相关的失败。文案要能直接给用户看（spike 界面上会显示出来）。
#[derive(Debug, Clone)]
pub enum GpuError {
    /// 建 surface 失败（多半是窗口句柄类型不被后端支持）
    Surface(String),
    /// 找不到适配器（驱动缺失 / 软件渲染都没装）
    NoAdapter(String),
    /// 请求设备失败
    Device(String),
    /// 表面能力里没有可用的 alpha 模式
    NoAlphaMode,
}

impl std::fmt::Display for GpuError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Surface(msg) => write!(f, "创建 surface 失败：{msg}"),
            Self::NoAdapter(msg) => write!(f, "找不到可用的 GPU 适配器：{msg}"),
            Self::Device(msg) => write!(f, "请求设备失败：{msg}"),
            Self::NoAlphaMode => write!(f, "surface 没有可用的 alpha 模式"),
        }
    }
}

impl std::error::Error for GpuError {}

/// 一次绘制的结局（给上层决定要不要重配 surface / 恢复设备）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenderOutcome {
    /// 画完了
    Drawn,
    /// 没画（窗口尺寸为 0：最小化时是常态，**不是错误**）
    Skipped,
    /// surface 过期/丢失 → 已重配，下一帧继续
    Reconfigured(String),
}

/// 报告里要用的表面信息。
#[derive(Debug, Clone, Default)]
pub struct SurfaceDetails {
    pub format: String,
    pub alpha_mode: String,
    /// 实际呈现系统；DX12 要区分 HWND 与 DirectComposition visual。
    pub presentation: String,
    pub size: (u32, u32),
}

/// GPU 表面如何与**桌面**合成；与覆盖在它上面的 WebView 是否透明无关。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SurfaceComposition {
    /// 产品视口：照片与底色组成不透明底板，透明 WebView 只负责露出它。
    /// Windows 不能沿用透明 spike 的预乘 alpha，否则移窗时可能透出桌面。
    Opaque,
    /// 透明窗口实验：优先预乘 alpha，平台不支持时退回不透明。
    Transparent,
}

impl SurfaceComposition {
    fn alpha_mode(
        self,
        supported: &[wgpu::CompositeAlphaMode],
    ) -> Result<wgpu::CompositeAlphaMode, GpuError> {
        use wgpu::CompositeAlphaMode::{Auto, Inherit, Opaque, PostMultiplied, PreMultiplied};
        let candidates: &[wgpu::CompositeAlphaMode] = match self {
            // 明确要求不透明；不偷偷回到导致镂空的透明路径。
            Self::Opaque => &[Opaque],
            Self::Transparent => &[PreMultiplied, PostMultiplied, Auto, Inherit, Opaque],
        };
        candidates
            .iter()
            .copied()
            .find(|candidate| supported.contains(candidate))
            .ok_or(GpuError::NoAlphaMode)
    }
}

/// wgpu 上下文。
///
/// M3-W2 起它**同时服务两条路**：spike 调试窗口（合成测试图）与产品主窗口里的编辑视口
/// （真实照片）。差异只有一个 [`Self::set_image`]：换图 = 换纹理 + 重建绑定组，
/// 其余（surface / 设备 / 管线 / 视口矩阵 / 设备丢失恢复）**只有这一份**。
pub struct GpuContext {
    instance: wgpu::Instance,
    adapter: wgpu::Adapter,
    surface: wgpu::Surface<'static>,
    device: wgpu::Device,
    queue: wgpu::Queue,
    config: wgpu::SurfaceConfiguration,
    presentation: String,
    presentation_adapter:PresentationAdapter,
    system_managed:bool,
    white_nits:Option<f32>,
    /// 资源标签前缀（`spike` / `editor`）——wgpu 的报错会带上它，
    /// 本文件里两次「旧设备的那一件」事故全靠它认出来。
    label: String,
    /// 绑定组布局。**与设备绑定**：`recover()` 必须跟着重建（那次真机 panic 的根因）。
    layout: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
    /// **显影那一趟**的管线（`fs_develop`，目标 RGBA16Float）—— 锐化激活时用（第四轮排查 M7）。
    develop_pipeline: wgpu::RenderPipeline,
    bind_group: wgpu::BindGroup,
    uniform: wgpu::Buffer,
    /// 显影那一趟自己的 uniform（恒等视口：图像像素 → 目标像素）。
    develop_uniform: wgpu::Buffer,
    /// 锐化的两趟 compute 与三张离屏纹理。
    sharpen: super::sharpen_gpu::GpuSharpen,
    /// 参照自己的 uniform（与主图同布局、不同内容：矩阵与画布尺寸都不同）
    reference_uniform: wgpu::Buffer,
    texture: wgpu::Texture,
    sampler: wgpu::Sampler,
    /// **过渡帧**用的采样器：放大走线性（见 [`Self::set_soft_preview`]）。
    soft_sampler: wgpu::Sampler,
    /// 已确认几何由最终采样执行；CPU 已烘焙几何的帧必须为 None。
    sampling_geometry: Option<crate::develop::geometry::EditGeometry>,
    /// 当前这张图是不是**过渡帧**（1920 预览占位）：是就用线性放大采样。
    soft_preview: bool,
    screen_color: super::color_transform::GpuScreenTransform,
    tone: super::tone::GpuTone,
    /// 创意 LUT（`group(4)`）：只影响**主图**，参照帧绑它的 `disabled()`。
    creative_lut: super::creative_lut::GpuLut,
    proof: super::proof::GpuProof,
    image: Arc<RenderImage>,
    /// **画不画这个四边形**。`false` = 只有洞口底色（还没有照片 / 刚换掉）。
    ///
    /// 为什么不靠 `image_size == 0` 表达：「没有照片」不是「图像尺寸为 0」这种异常
    /// （`Viewport::sanity_problems` 会把它当问题报出来），两件事得分开。
    has_image: bool,
    upload_error: Option<String>,
    uploads: super::upload::ImageUploader,
    reference: Option<(u64, Arc<RenderImage>, wgpu::Texture)>,
    reference_bind_group: Option<wgpu::BindGroup>,
    /// **锐化计划**（第四轮排查 M7）。`Some` 且纹理分配成功时走离屏路线；
    /// 分配失败（显存不足）时置 `sharpen_error` 并**降级**（画面按不锐化出，调用方提示）。
    sharpen_plan: Option<crate::develop::sharpen::SharpenPlan>,
    sharpen_error: Option<String>,
    /// 锐化结果在视口那一趟用的绑定组（影调关掉、LUT 关掉）。
    sharpened_bind_group: Option<wgpu::BindGroup>,
    sharpen_cache: SharpenFrameCache,
    compare_fraction: Option<f32>,
    /// 对比态手势（拖分线 / 拖图；崔总 2026-10-08：对比态下也要能拖图）
    compare_gesture: CompareGesture,
    overlay: super::overlay::OverlayRenderer,
    overlay_palette: Option<super::overlay::OverlayPalette>,
    tool_overlay: Option<super::overlay::ToolOverlay>,
    /// 洞口底色（照片没盖住的部分画它）—— 由前端把 `getComputedStyle` 的颜色报上来。
    /// 产品默认不透明底色；spike 默认全透明，用于检验「洞口外透出桌面」。
    backdrop: wgpu::Color,
    viewport: Viewport,
    /// 设备丢失的记录（A.2 要）
    pub device_lost: Arc<std::sync::Mutex<Vec<String>>>,
    frames_drawn: u64,
    /// 上一帧发现 surface 「次优」（尺寸/DPI 刚变）→ **下一帧开头**重配。
    ///
    /// 为什么不能就地重配：wgpu 要求「`get_current_texture()` 拿到的那个 SurfaceOutput
    /// 必须先释放，才能 `configure()`」。而 `Suboptimal` 分支里那个帧**正活着** ——
    /// 在那里顺手 `configure` 会直接校验失败 panic（见 `render()` 里的详细记录）。
    reconfigure_pending: bool,
}

impl GpuContext {
    /// 建上下文并上传一张图（`None` = 先不装图，只见洞口底色）。
    /// `size` 是窗口内容区的**物理**像素，`label` 是资源标签前缀。
    /// `composition` 只管表面透明度；`presentation` 只管平台呈现配置，不能靠标签猜用途。
    pub fn new(
        handles: RawHandles,
        size: (u32, u32),
        dpr: f32,
        image: Option<RenderImage>,
        composition: SurfaceComposition,
        presentation: PresentationAdapter,
        label: &str,
    ) -> Result<Self, GpuError> {
        let label = label.to_string();
        let has_image = image.is_some();
        // 没有照片时也得有一张**合法**的纹理（wgpu 不接受 0 尺寸）：
        // 「画不画」由 `has_image` 管，不由纹理尺寸管。
        let image = Arc::new(image.unwrap_or_else(RenderImage::transparent_1x1));
        let presentation_adapter=presentation;
        let descriptor = presentation.instance_descriptor();
        let dx12_presentation = descriptor.backend_options.dx12.presentation_system;
        let instance = wgpu::Instance::new(descriptor);
        // SAFETY: 句柄由调用方从**活着的**窗口上取（`RawHandles` 的契约），
        // 且本上下文保证在窗口之前销毁（spike 窗口的生命周期由 `src-tauri/src/spike_viewport.rs` 管）。
        // 这是 wgpu 官方给「surface 要活得比窗口对象的长」这种情形留的出口，
        // 安全路径要求 surface 生存期不长于窗口对象，会逼出自引用结构。
        let surface = unsafe {
            instance
                .create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
                    raw_display_handle: Some(handles.display),
                    raw_window_handle: handles.window,
                })
                .map_err(|e| GpuError::Surface(e.to_string()))?
        };

        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: Some(&surface),
            force_fallback_adapter: false,
            // 反指纹用的限制分桶：那条是给「把 wgpu 暴露给不可信内容」的场景（浏览器）用的，
            // 本地桌面应用要的是适配器真实的限制。
            apply_limit_buckets: false,
        }))
        .map_err(|e| GpuError::NoAdapter(e.to_string()))?;
        let presentation = if adapter.get_info().backend == wgpu::Backend::Dx12 {
            format!("{dx12_presentation:?}")
        } else {
            "RawHandle".to_string()
        };

        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("raybend-spike"),
            required_features: wgpu::Features::empty(),
            // 用默认上限即可：spike 只需要一张 6000×4000 的纹理与最简单的管线
            required_limits: wgpu::Limits::default(),
            memory_hints: wgpu::MemoryHints::Performance,
            ..Default::default()
        }))
        .map_err(|e| GpuError::Device(e.to_string()))?;

        let device_lost = Arc::new(std::sync::Mutex::new(Vec::new()));
        install_device_lost_logger(&device, device_lost.clone());

        let caps = surface.get_capabilities(&adapter);
        let alpha_mode = composition.alpha_mode(&caps.alpha_modes)?;
        let format = pick_format(&caps);

        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            width: size.0.max(1),
            height: size.1.max(1),
            present_mode: wgpu::PresentMode::Fifo, // 垂直同步：帧时间的下限就是屏幕刷新率
            alpha_mode,
            view_formats: vec![],
            desired_maximum_frame_latency: 2,
            color_space: wgpu::SurfaceColorSpace::Auto,
        };
        surface.configure(&device, &config);

        let resources = build_device_resources(&device, &queue, &image, config.format, &label);

        let mut viewport = Viewport {
            image_size: (image.width, image.height),
            viewport_size: (config.width as f32, config.height as f32),
            dpr,
            alpha_mode: match alpha_mode {
                wgpu::CompositeAlphaMode::PreMultiplied => AlphaMode::PreMultiplied,
                wgpu::CompositeAlphaMode::PostMultiplied => AlphaMode::PostMultiplied,
                _ => AlphaMode::Opaque,
            },
            ..Default::default()
        };
        viewport.refit();

        let overlay = resources.overlay;
        Ok(Self {
            instance,
            adapter,
            surface,
            device,
            queue,
            config,
            presentation,
            presentation_adapter,
            system_managed:false,
            white_nits:None,
            layout: resources.layout,
            pipeline: resources.pipeline,
            bind_group: resources.bind_group,
            develop_pipeline: resources.develop_pipeline,
            develop_uniform: resources.develop_uniform,
            sharpen: resources.sharpen,
            uniform: resources.uniform,
            reference_uniform: resources.reference_uniform,
            texture: resources.texture,
            sampler: resources.sampler,
            soft_sampler: resources.soft_sampler,
            sampling_geometry: None,
            soft_preview: false,
            screen_color: resources.screen_color,
            tone: resources.tone,
            creative_lut: resources.creative_lut,
            proof: resources.proof,
            image,
            has_image,
            reference: None,
            reference_bind_group: None,
            sharpen_plan: None,
            sharpen_error: None,
            sharpened_bind_group: None,
            sharpen_cache: SharpenFrameCache::default(),
            compare_fraction: None,
            compare_gesture: CompareGesture::default(),
            overlay,
            overlay_palette: None,
            tool_overlay: None,
            backdrop: match composition {
                SurfaceComposition::Opaque => super::Srgb8::DARK_SURFACE_BAR.to_clear_color(),
                SurfaceComposition::Transparent => wgpu::Color::TRANSPARENT,
            },
            viewport,
            upload_error: resources.upload_error,
            uploads: Default::default(),
            device_lost,
            frames_drawn: 0,
            reconfigure_pending: false,
            label,
        })
    }

    pub fn viewport(&self) -> &Viewport {
        &self.viewport
    }

    pub fn viewport_mut(&mut self) -> &mut Viewport {
        &mut self.viewport
    }

    pub fn image(&self) -> &RenderImage {
        &self.image
    }

    /// **逻辑图像尺寸**（**原图 / 解码尺寸**，图像像素）—— 视口与覆盖层的坐标系。
    ///
    /// 不是当前纹理的尺寸（那是「当前清晰度」）；没有图时是 `(1, 1)` ——
    /// 判断「有没有图」请用 [`Self::has_image`]。
    pub fn image_size(&self) -> (u32, u32) {
        self.viewport.image_size
    }

    /// 这一刻画不画图像四边形（`false` = 只有洞口底色）。
    pub fn has_image(&self) -> bool {
        self.has_image
    }

    /// 资源标签前缀（诊断）。
    pub fn label(&self) -> &str {
        &self.label
    }

    /// 设备允许的最大纹理边长（2D）。**上传照片前要用它夹一下**：
    /// 超过上限的图 `create_texture` 会直接报错（不是静默降级）。
    pub fn max_texture_dimension_2d(&self) -> u32 {
        self.device.limits().max_texture_dimension_2d
    }

    /// 洞口底色。
    pub fn backdrop(&self) -> wgpu::Color {
        self.backdrop
    }

    /// 设洞口底色（照片没盖住的部分画它）。
    pub fn set_proof(&mut self, source: Option<Arc<crate::color::proof::ProofTransform>>, warning: bool) {
        self.proof.set(&self.queue,source,warning);
    }

    pub fn set_global_tone(&mut self, tone: Option<Arc<crate::develop::working::GpuToneDescription>>) {
        self.tone.set(&self.device, &self.queue, tone);
    }

    /// **锐化计划**（第四轮排查 M7）。
    ///
    /// 纹理按当前图像尺寸分配；**分配失败（显存不足）不 panic**，记下原因并降级 ——
    /// 画面按「不锐化」出，调用方据此走统一消息通道提示（D9）。
    pub fn set_sharpen(&mut self, plan: Option<crate::develop::sharpen::SharpenPlan>) {
        self.sharpen_plan = plan.filter(super::sharpen_gpu::wants_gpu);
        self.prepare_sharpen();
    }

    /// 按当前图像尺寸（重新）准备锐化资源；失败就降级并记下原因，**不 panic**（D9）。
    fn prepare_sharpen(&mut self) {
        prepare_sharpen_resources(
            &mut self.sharpen_cache,
            &mut self.sharpen,
            &mut self.sharpen_plan,
            &mut self.sharpen_error,
            &mut self.sharpened_bind_group,
            &self.device,
            &self.image,
            |texture| {
                make_bind_group(
                    &self.device,
                    &self.layout,
                    texture,
                    &self.sampler,
                    &self.uniform,
                    "raybend-sharpened",
                    super::image::RenderEncoding::LinearRec2020Half,
                    false,
                    self.creative_lut.disabled_resources(),
                )
            },
        );
    }

    /// 锐化降级的原因（显存不足等）；`None` = 没降级。
    #[must_use]
    pub fn sharpen_error(&self) -> Option<&str> {
        self.sharpen_error.as_deref()
    }

    pub fn set_local_tone(
        &mut self,
        source: Option<(Arc<crate::develop::local_tone::LocalToneState>, f32)>,
    ) -> Result<(), String> {
        self.tone.set_local_tone(&self.device, &self.queue, source)
    }

    pub fn take_local_tone_stats(&mut self) -> super::local_tone::GpuLocalToneStats {
        self.tone.take_local_stats()
    }

    /// 换创意 LUT（`None` = 不套）。
    ///
    /// **只有「像素里还没有 LUT」的帧才能传 `Some`**：CPU 烘焙过 LUT 的帧传 `None`，
    /// 否则同一支 LUT 会被套两次。所以调用方拿的是**帧自带的** `gpu_lut`，不是当前选中项。
    pub fn set_creative_lut(&mut self, lut: Option<Arc<crate::develop::lut::LutChain>>) {
        if !self.creative_lut.set(&self.device, &self.queue, lut) {
            return;
        }
        // LUT 的资源就挂在图像绑定组里（group 0 binding 4..7），换了就得重绑。
        // 只有「选 LUT」这种低频动作会走到这里；拖滑杆时 `Arc` 相等，提前返回。
        self.rebuild_image_bind_group();
        // 参照帧固定用「不套 LUT」那一套，一并刷新保持一致。
        if let Some((_, image, texture)) = &self.reference {
            self.reference_bind_group = Some(make_bind_group(
                &self.device,
                &self.layout,
                texture,
                &self.sampler,
                &self.reference_uniform,
                &self.label,
                image.encoding,
                false,
                self.creative_lut.disabled_resources(),
            ));
        }
    }

    /// 用当前的纹理 / 影调 / LUT 重建主图绑定组（`upload_image`、选 LUT、设备恢复共用一份）。
    fn rebuild_image_bind_group(&mut self) {
        let sampler = if self.soft_preview {
            &self.soft_sampler
        } else {
            &self.sampler
        };
        self.bind_group = make_bind_group(
            &self.device,
            &self.layout,
            &self.texture,
            sampler,
            &self.uniform,
            &self.label,
            self.image.encoding,
            true,
            self.creative_lut.resources(),
        );
    }

    pub fn set_display_transform(&mut self, transform: Option<Arc<crate::color::display::ScreenTransform>>) {
        self.screen_color.set(&self.device, &self.queue, transform);
    }

    /// Called only between frames by the display adapter. Never runs while a
    /// SurfaceOutput is alive. A monitor change may rebuild the format pipeline;
    /// sliders and panning never enter this negotiation.
    pub fn configure_color_output(&mut self,managed:bool,white_nits:Option<f32>)->bool {
        self.system_managed=managed;self.white_nits=white_nits;
        let caps=self.surface.get_capabilities(&self.adapter);
        let output=super::output_space::negotiate(self.presentation_adapter,&caps,pick_format(&caps),managed,white_nits);
        if self.config.format!=output.format || self.config.color_space!=output.space {
            self.config.format=output.format;self.config.color_space=output.space;
            self.surface.configure(&self.device,&self.config);
            let resources=build_device_resources(&self.device,&self.queue,&self.image,output.format,&self.label);
            self.replace_resources(resources);
        }
        self.screen_color.set_output_scale(&self.device,&self.queue,output.sc_rgb_scale);
        output.sc_rgb_scale.is_some()
    }
    fn surface_backdrop(&self)->wgpu::Color {
        let scale=f64::from(self.screen_color.output_scale.unwrap_or(1.0));
        wgpu::Color {r:self.backdrop.r*scale,g:self.backdrop.g*scale,b:self.backdrop.b*scale,a:self.backdrop.a}
    }

    pub fn set_backdrop(&mut self, color: wgpu::Color) {
        self.backdrop = color;
    }

    /// **换图**：重建纹理与绑定组（设备、管线、视口矩阵都不动）。
    ///
    /// `source_size` = **原图**的逻辑尺寸（不是这一档纹理的尺寸）：视口按它摆图，
    /// 纹理只是「当前清晰度」。换档位（预览 ↔ 全尺寸）时逻辑尺寸不变 ⇒ **几何不变**，
    /// 只换清晰度（M3-W4 修「双击 1:1 变成预览图的 1:1」时定）。
    pub fn set_image(&mut self, image: RenderImage, source_size: (u32, u32)) {
        self.set_shared_image(Arc::new(image), source_size);
    }

    /// Parameter-only V2 updates keep the same source allocation and GPU texture.
    pub fn set_shared_image(&mut self, image: Arc<RenderImage>, source_size: (u32, u32)) {
        if Arc::ptr_eq(&self.image, &image) || self.image.shares_source(&image) {
            self.set_source_size(source_size);
            return;
        }
        self.image = image;
        self.set_source_size(source_size);
        self.upload_image(true);
        self.prepare_sharpen();
    }

    /// **过渡帧开关**：下一次换图（`set_shared_image`）用线性放大采样。
    ///
    /// 只影响**下一次上传**（绑定组在上传时重建）—— 调用顺序必须是
    /// 「先 `set_soft_preview` 再 `set_shared_image`」。真帧到达时置回 `false`。
    pub fn set_soft_preview(&mut self, soft: bool) {
        self.soft_preview = soft;
    }

    /// 设置由 GPU 最终采样执行的确认几何；None 表示像素里已经含几何或完全恒等。
    pub fn set_sampling_geometry(&mut self, geometry: Option<crate::develop::geometry::EditGeometry>) {
        self.sampling_geometry = geometry.filter(|geometry| !geometry.is_identity());
    }

    /// Prepare both sides of a frame without changing texture/tone/geometry.
    /// Caller polls while processing input, then commits its entire frame only
    /// after this returns true. Existing installed textures require no upload.
    pub fn prepare_frame_images(&mut self, images: &[Arc<RenderImage>]) -> Result<bool,String> {
        let mut needed:Vec<Arc<RenderImage>>=Vec::new();
        for image in images {
            if Arc::ptr_eq(image,&self.image) || image.shares_source(&self.image)
                || self.reference.as_ref().is_some_and(|(_,source,_)|Arc::ptr_eq(image,source)||image.shares_source(source))
                || needed.iter().any(|source|Arc::ptr_eq(image,source)||image.shares_source(source)) {continue;}
            needed.push(image.clone());
        }
        assert!(needed.len()<=2,"a frame has at most main and reference sources");
        if needed.is_empty() {self.uploads.cancel();return Ok(true);}
        let result=self.uploads.prepare(&self.device,&self.queue,needed);
        if let Err(error)=&result {self.upload_error=Some(error.clone());}
        result
    }
    pub fn cancel_prepared_images(&mut self) {self.uploads.cancel();}

    /// 对比数据侧第二张纹理；独立于当前结果，使用同一个视口几何。
    pub fn set_reference_image(&mut self, id: u64, image: RenderImage) {
        self.set_shared_reference_image(id, Arc::new(image));
    }

    pub fn set_shared_reference_image(&mut self, id: u64, image: Arc<RenderImage>) {
        if self.reference_id() == Some(id) { return; }
        let (texture,error) = if Arc::ptr_eq(&self.image, &image) || self.image.shares_source(&image) { (self.texture.clone(),None) } else if let Some(texture)=self.uploads.texture(&image) {(texture,None)} else { create_image_texture(&self.device, &self.queue, &image, &self.label) };
        if error.is_some() { self.upload_error=error;return; }
        // ⚠️ 用**参照自己的** uniform：主图按当前画面铺，参照帧按 cover 尺寸铺（两个矩阵）。
        // LUT 用「关闭」那一套：参照帧是「没有编辑的同一张源」。
        self.reference_bind_group = Some(make_bind_group(
            &self.device, &self.layout, &texture, &self.sampler, &self.reference_uniform, &self.label, image.encoding, false,
            self.creative_lut.disabled_resources(),
        ));
        self.reference = Some((id, image, texture));
    }

    /// `None` 关闭对比；位置由 Rust 视口换算后的 0..1 洞口比例表示。
    pub fn set_compare_fraction(&mut self, fraction: Option<f32>) {
        self.compare_fraction = fraction.filter(|value| value.is_finite()).map(|value| value.clamp(0.0, 1.0));
        self.compare_gesture = CompareGesture::default();
    }

    pub fn set_overlay_palette(&mut self, palette: super::overlay::OverlayPalette) {
        self.overlay_palette = Some(palette);
    }

    pub fn set_tool_overlay(&mut self, tool: Option<super::overlay::ToolOverlay>) {
        self.tool_overlay = tool;
    }

    pub fn compare_fraction(&self) -> Option<f32> { self.compare_fraction }

    /// 原始 CSS 窗口指针事实（对比态手势）。
    ///
    /// 起手**命中分线把手** ⇒ 这一手势拖分线（随后可夹到洞口两端）；
    /// 否则 ⇒ 这一手势**平移图像** —— 对比态下也要能拖着看图
    /// （崔总 2026-10-08：只靠滚轮定向缩放看细节很别扭，补上拖动）。
    /// 返回「这一帧变了没有」，让调用方决定要不要重画。
    pub fn compare_pointer(&mut self, phase: &str, css: (f32, f32)) -> bool {
        let Some(fraction) = self.compare_fraction else { return false; };
        let step = self.compare_gesture.step(&self.viewport, fraction, phase, css);
        match step {
            CompareGestureStep::Idle => false,
            CompareGestureStep::Handle(next) => {
                self.compare_fraction = Some(next);
                true
            }
            CompareGestureStep::Pan(delta) => {
                self.viewport.pan_by(delta);
                true
            }
        }
    }

    pub fn reference_id(&self) -> Option<u64> { self.reference.as_ref().map(|(id,_,_)| *id) }
    pub fn reference_image(&self,id:u64)->Option<Arc<RenderImage>> {self.reference.as_ref().filter(|(current,_,_)|*current==id).map(|(_,image,_)|image.clone())}

    /// W5 对分显示可绑定这张纹理；本轮仅提供数据与上传，不添加新的交互动作。
    pub fn reference_texture(&self) -> Option<&wgpu::Texture> { self.reference.as_ref().map(|(_,_,texture)| texture) }

    /// **清空照片**：换成 1×1 占位纹理，并且不再画那个四边形（只剩洞口底色）。
    pub fn clear_image(&mut self) {
        self.cancel_prepared_images();
        self.reference = None;
        self.reference_bind_group = None;
        self.soft_preview = false;
        self.sampling_geometry = None;
        self.image = Arc::new(RenderImage::transparent_1x1());
        self.set_source_size((1, 1));
        self.upload_image(false);
    }

    /// 换**逻辑图像尺寸**（原图 / 解码尺寸）。
    ///
    /// 与纹理尺寸分开：档位从预览换到全尺寸时**逻辑尺寸不变**，几何就不该动 ——
    /// 换纹理只换清晰度。尺寸真变了（换照片）才 `refit`，且只在非 `Free` 模式下
    /// （`Free` 是用户自己拖出来的视角，不该被重摆）。
    fn set_source_size(&mut self, size: (u32, u32)) {
        if self.viewport.image_size == size {
            return;
        }
        self.viewport.image_size = size;
        if self.viewport.fit_mode != super::viewport::FitMode::Free {
            self.viewport.refit();
        }
    }

    /// 把 `self.image` 传上设备（`has_image` 决定画不画）。
    fn upload_image(&mut self, has_image: bool) {
        let (texture,error) = if let Some((_, image, texture)) = &self.reference
            && (Arc::ptr_eq(image,&self.image) || image.shares_source(&self.image)) {
                (texture.clone(),None)
            } else if let Some(texture)=self.uploads.texture(&self.image) {(texture,None)} else {create_image_texture(&self.device, &self.queue, &self.image, &self.label)};
        self.upload_error=error;
        if self.upload_error.is_some() {return;}
        self.texture=texture;
        // 过渡帧用线性放大采样（`set_soft_preview`），真帧用最近邻（1:1 看像素）——
        // 采样器与 LUT 的绑定都在 `rebuild_image_bind_group` 里。
        self.rebuild_image_bind_group();
        self.has_image = has_image;
    }

    /// 取走设备丢失的记录（编辑器把它搬进自己的历史上报，spike 直接读 `device_lost`）。
    pub fn drain_device_lost(&self) -> Vec<String> {
        let mut log = match self.device_lost.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        std::mem::take(&mut *log)
    }

    pub fn frames_drawn(&self) -> u64 {
        self.frames_drawn
    }

    pub fn surface_details(&self) -> SurfaceDetails {
        SurfaceDetails {
            format: format!("{:?}", self.config.format),
            alpha_mode: format!("{:?}", self.config.alpha_mode),
            presentation: self.presentation.clone(),
            size: (self.config.width, self.config.height),
        }
    }

    pub fn adapter_info(&self) -> AdapterInfo {
        let info = self.adapter.get_info();
        AdapterInfo {
            backend: format!("{:?}", info.backend),
            name: info.name.clone(),
            device_type: format!("{:?}", info.device_type),
            driver: info.driver.clone(),
            driver_info: info.driver_info.clone(),
        }
    }

    /// 窗口尺寸变化（物理像素）。**最小化时宽高会是 0** —— 那种情况不重配 surface
    /// （wgpu 不允许 0 尺寸，而且最小化时也没必要画）。
    pub fn resize(&mut self, width: u32, height: u32, dpr: f32) {
        self.set_dpr(dpr);
        self.resize_surface(width, height);
    }

    /// 只换 DPR（WebView 的 `devicePixelRatio`：含显示器 DPI + 系统文字缩放 + 页面缩放）。
    ///
    /// ⚠️ **不是** Tauri 的 `scale_factor()`（§7.9 铁律 3）—— 洞口与指针的换算都用这个。
    pub fn set_dpr(&mut self, dpr: f32) {
        if dpr.is_finite() && dpr > 0.0 {
            self.viewport.dpr = dpr;
        }
    }

    /// 只换 surface 尺寸（物理像素）——编辑器的窗口事件走这条（DPR 由 DOM 上报）。
    pub fn resize_surface(&mut self, width: u32, height: u32) {
        self.viewport.viewport_size = (width as f32, height as f32);
        if width == 0 || height == 0 {
            return;
        }
        if (self.config.width, self.config.height) == (width, height) {
            return;
        }
        self.config.width = width;
        self.config.height = height;
        self.surface.configure(&self.device, &self.config);
        // 尺寸变了要按当前档位重新适配（`Viewport::refit` 会清 pan）
        let mode = self.viewport.fit_mode;
        if mode != super::viewport::FitMode::Free {
            self.viewport.refit();
        }
    }

    /// 画一帧：写 uniform → 开 render pass（scissor = 洞口）→ 呈现。
    pub fn render(&mut self) -> Result<RenderOutcome, GpuError> {
        if let Some(error)=&self.upload_error {return Err(GpuError::Device(error.clone()));}
        // config 保留最近一次合法的非零尺寸；最小化事实在 viewport 上。
        if self.viewport.viewport_size.0 <= 0.0 || self.viewport.viewport_size.1 <= 0.0 {
            return Ok(RenderOutcome::Skipped);
        }
        /*
         * 补做上一帧挂起的重配 —— **位置很关键：必须在 `get_current_texture()` 之前**。
         *
         * 2026-09-17 实测事故：把 spike 窗口拖到另一块屏（触发 DPI 变化）→ surface 返回
         * `Suboptimal` → 当时我在那个分支里就地 `configure`，而那一帧还活着 →
         * `Validation Error: The SurfaceOutput ... must be dropped before re-configuring`。
         * 更糟的是：解开 panic 时要释放那个帧，而 surface 已不再处于可呈现状态 →
         * **第二次 panic** → 双重 panic 直接 abort（人类看到的就是「卡几秒直接崩掉」）。
         *
         * 所以规矩就一句：**持帧期间绝不 `configure`** —— 挂个标记，下一帧开头（此时无帧在手）再配。
         */
        if self.reconfigure_pending {
            self.reconfigure_pending = false;
            self.surface.configure(&self.device, &self.config);
        }
        self.write_uniforms();
        self.overlay.prepare(&self.queue, &self.viewport, self.tool_overlay,
            self.compare_fraction.filter(|_| self.reference_bind_group.is_some()), self.overlay_palette,self.screen_color.output_scale.unwrap_or(1.0));

        let frame = match self.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(frame) => frame,
            // 次优（比如尺寸/DPI 刚变）：**这一帧仍然能画**，先画完呈现出去，
            // 重配推到下一帧开头（见上）。
            wgpu::CurrentSurfaceTexture::Suboptimal(frame) => {
                self.reconfigure_pending = true;
                frame
            }
            wgpu::CurrentSurfaceTexture::Outdated | wgpu::CurrentSurfaceTexture::Lost => {
                self.surface.configure(&self.device, &self.config);
                return Ok(RenderOutcome::Reconfigured("surface 过期/丢失 → 已重配".into()));
            }
            // 超时与「被遮住」（最小化/被完全覆盖）都不是错误：这一帧不画而已
            wgpu::CurrentSurfaceTexture::Timeout | wgpu::CurrentSurfaceTexture::Occluded => {
                return Ok(RenderOutcome::Skipped);
            }
            wgpu::CurrentSurfaceTexture::Validation => {
                return Err(GpuError::Surface("surface 校验失败（看 wgpu 的报错日志）".into()));
            }
        };

        let view = frame
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default());
            let mut encoder = self
                .device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some(&format!("{}-frame", self.label)),
                });
            let use_sharpen = self.sharpen_plan.is_some()
                && self.sharpen.is_ready()
                && self.sharpened_bind_group.is_some();
            if let Some(plan) = self.sharpen_plan.filter(|_| use_sharpen) {
                record_sharpen_develop(
                    &mut self.sharpen_cache,
                    &self.sharpen,
                    plan,
                    SharpenDevelopResources {
                        device: &self.device,
                        queue: &self.queue,
                        layout: &self.layout,
                        pipeline: &self.develop_pipeline,
                        develop_uniform: &self.develop_uniform,
                        texture: &self.texture,
                        sampler: &self.sampler,
                        image: &self.image,
                        tone: &self.tone,
                        screen_color: &self.screen_color.bind_group,
                        proof: &self.proof.bind_group,
                        lut: &self.creative_lut,
                    },
                    &mut encoder,
                );
            }
            let main_bind_group = if use_sharpen {
                self.sharpened_bind_group.as_ref().expect("sharpened bind group")
            } else {
                &self.bind_group
            };
            {
                let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some(&format!("{}-pass", self.label)),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &view,
                        resolve_target: None,
                        depth_slice: None,
                        ops: wgpu::Operations {
                            /*
                             * 清屏色 = **洞口底色**（产品不透明，spike 透明）：
                             *
                             * * spike 那条路是透明黑 —— 洞口之外不画东西，透出下面的桌面/窗口（这就是「挖洞」）；
                             * * 编辑器那条路把它设成界面底色（`set_backdrop`）—— 照片没盖住的部分
                             *   必须是**界面自己的颜色**，不能透出桌面（那是产品观感事故）。
                             *
                             * ⚠️ 清屏作用于**整张 surface**（不只是洞口）：`scissor` 只约束绘制。
                             * 洞口之外盖不到的地方全在 DOM 底下，所以颜色看不见 ——
                             * 但这也意味着**洞口底色不能是透明+依赖 DOM**，否则就是「透出桌面」。
                             */
                            load: wgpu::LoadOp::Clear(self.surface_backdrop()),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    // 不用 multiview（spike 用不到）
                    multiview_mask: None,
                });
                // 洞口：scissor 之外一个像素都不碰 —— 挖洞就靠它
                if self.has_image
                    && let Some((x, y, w, h)) = self.viewport.scissor()
                {
                    pass.set_pipeline(&self.pipeline);
                    pass.set_bind_group(1, &self.screen_color.bind_group, &[]);
                    pass.set_bind_group(2, &self.tone.resources.bind_group, &[]);
                    pass.set_bind_group(3, &self.proof.bind_group, &[]);
                    if let (Some(fraction), Some(reference)) = (self.compare_fraction, &self.reference_bind_group)
                        && let Some([left, right]) = self.viewport.compare_scissors(fraction)
                    {
                        /*
                         * 左侧参照：**以当前画面为准的窗口**（崔总 2026-10-08）。
                         * scissor 是「洞口左半 ∩ 当前画面矩形」—— cover 之后多出来的
                         * 部分不会溢到画面外的留白区；参照自己是等比放大的，不拉伸。
                         * 当前画面那一半照旧（它本来就不出画面）。
                         */
                        if let Some(clip) = self.viewport.reference_scissor(left) {
                            pass.set_scissor_rect(clip.0, clip.1, clip.2, clip.3);
                            // 参照帧 = 「没有编辑的同一张源」：它的绑定组里就是「不套 LUT」那一套。
                            pass.set_bind_group(0, reference, &[]);
                            pass.draw(0..4, 0..1);
                        }
                        if right.2 > 0 {
                            pass.set_scissor_rect(right.0, right.1, right.2, right.3);
                            pass.set_bind_group(0, main_bind_group, &[]);
                            pass.draw(0..4, 0..1);
                        }
                    } else {
                        pass.set_scissor_rect(x, y, w, h);
                        pass.set_bind_group(0, main_bind_group, &[]);
                        pass.draw(0..4, 0..1);
                    }
                    pass.set_scissor_rect(x, y, w, h);
                    self.overlay.draw(&mut pass);
                }
            }
        self.queue.submit(Some(encoder.finish()));
        // wgpu 30：呈现走 `queue.present`（不再是 `frame.present()`）
        self.queue.present(frame);
        self.frames_drawn += 1;
        Ok(RenderOutcome::Drawn)
    }

    fn write_uniforms(&self) {
        // 与离屏那条路共用同一份布局写法人（矩阵只有一处推导，见 `Viewport::matrix`）
        write_uniform(
            &self.queue,
            &self.uniform,
            &self.viewport.matrix(),
            (self.viewport.image_size.0 as f32, self.viewport.image_size.1 as f32),
            (self.image.width, self.image.height),
            self.image.encoding,
            self.sampling_geometry,
        );
        /*
         * 参照帧：**自己的** uniform。矩阵用 [`Viewport::matrix_for`] 推，画布尺寸
         * 是 [`Viewport::cover_size`] 的结果 —— 等比 cover 进当前画面（只裁不空、不拉伸）。
         * 每帧重写：缩放/平移一变，两个矩阵都要跟着变（参考图不能停在上一个视角）。
         */
        if let Some((_, reference, _)) = &self.reference {
            let cover = self.viewport.cover_size((reference.width, reference.height));
            write_uniform(
                &self.queue,
                &self.reference_uniform,
                &self.viewport.matrix_for(cover),
                cover,
                (reference.width, reference.height),
                reference.encoding,
                None,
            );
        }
    }

    /// 演练设备丢失：`device.destroy()`。
    ///
    /// 之后 `render()` 会失败/空转 —— 这正是真机上显卡驱动重启时的样子，
    /// 恢复走 [`Self::recover`]（A.2 要求把这条路走通）。
    pub fn simulate_device_loss(&mut self) {
        self.device.destroy();
        if let Ok(mut log) = self.device_lost.lock() {
            log.push("模拟：调用 device.destroy()".to_string());
        }
    }

    /// 设备丢失后重建：设备、surface 配置、管线、绑定组、纹理全部重来。
    ///
    /// **适配器可以复用**（`adapter` 在设备销毁后仍然有效），所以不必从头建 instance。
    pub fn recover(&mut self) -> Result<(), GpuError> {
        self.cancel_prepared_images();
        let (device, queue) = pollster::block_on(self.adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("raybend-spike-recovered"),
            required_features: wgpu::Features::empty(),
            required_limits: wgpu::Limits::default(),
            memory_hints: wgpu::MemoryHints::Performance,
            ..Default::default()
        }))
        .map_err(|e| GpuError::Device(e.to_string()))?;

        install_device_lost_logger(&device, self.device_lost.clone());
        self.device = device;
        self.queue = queue;
        let caps=self.surface.get_capabilities(&self.adapter);
        let output=super::output_space::negotiate(self.presentation_adapter,&caps,pick_format(&caps),self.system_managed,self.white_nits);
        self.config.format=output.format;self.config.color_space=output.space;
        self.surface.configure(&self.device, &self.config);

        // 纹理 / 采样器 / uniform / layout / 绑定组 / 管线**跟着设备走，必须整套重建**；
        // 图还在内存里，重新上传即可。
        //
        // ⚠️ 以前这里是手写的重建，而且漏项 —— 结果就是本段注释上面记的那类 panic。
        // 现在只有 `build_device_resources` 一个入口，改什么都在那里改。
        let resources = build_device_resources(
            &self.device,
            &self.queue,
            &self.image,
            self.config.format,
            &self.label,
        );
        self.replace_resources(resources);
        if let Some(error)=&self.upload_error {return Err(GpuError::Device(error.clone()));}
        self.screen_color.set_output_scale(&self.device,&self.queue,output.sc_rgb_scale);
        if let Ok(mut log) = self.device_lost.lock() {
            log.push("恢复：设备/管线/纹理已重建".to_string());
        }
        Ok(())
    }

    fn replace_resources(&mut self,resources:DeviceResources) {
        self.upload_error=resources.upload_error;
        self.overlay = resources.overlay;
        self.layout = resources.layout;
        self.pipeline = resources.pipeline;
        self.develop_pipeline = resources.develop_pipeline;
        self.develop_uniform = resources.develop_uniform;
        self.bind_group = resources.bind_group;
        self.uniform = resources.uniform;
        self.reference_uniform = resources.reference_uniform;
        self.texture = resources.texture;
        self.sampler = resources.sampler;
        self.soft_sampler = resources.soft_sampler;
        let output_scale=self.screen_color.output_scale;
        let source = self.screen_color.source.clone();
        let proof_source = self.proof.source.clone();
        let warning = self.proof.warning;
        self.proof = resources.proof;
        self.proof.set(&self.queue,proof_source,warning);
        self.screen_color = resources.screen_color;
        if source.is_some() { self.screen_color.set(&self.device, &self.queue, source); }
        self.screen_color.set_output_scale(&self.device,&self.queue,output_scale);
        self.sharpen = resources.sharpen;
        self.sharpened_bind_group = None;
        self.sharpen_cache.reset();
        let source = self.tone.source.clone();
        let local_source = self.tone.local_source();
        self.tone = resources.tone;
        if source.is_some() { self.tone.set(&self.device, &self.queue, source); }
        if let Some(local) = local_source
            && let Err(error) = self.tone.set_local_tone(&self.device, &self.queue, Some(local))
        {
            self.upload_error = Some(error);
        }
        let lut_source = self.creative_lut.source.clone();
        self.creative_lut = resources.creative_lut;
        if lut_source.is_some() {
            self.creative_lut.set(&self.device, &self.queue, lut_source);
            // 恢复到原来的 LUT 之后**必须重绑主图**：`resources.bind_group` 是「不套 LUT」那套。
            self.rebuild_image_bind_group();
        }
        if let Some((_, image, texture)) = &mut self.reference {
            let (new_texture,error)=if Arc::ptr_eq(image,&self.image) || image.shares_source(&self.image) {(self.texture.clone(),None)} else {create_image_texture(&self.device, &self.queue, image, &self.label)};
            if error.is_some() {self.upload_error=error;return;}
            *texture=new_texture;
            self.reference_bind_group = Some(make_bind_group(
                &self.device, &self.layout, texture, &self.sampler, &self.reference_uniform, &self.label, image.encoding, false,
                self.creative_lut.disabled_resources(),
            ));
        }
        // 设备 / 布局整套换过：锐化计划还在，就按新设备重备资源。
        // 不重备的话，`sharpen_plan` 留着而纹理是空的 —— 之后每一帧都静默走「不锐化」，
        // 直到用户再动一次滑杆才恢复。
        if self.sharpen_plan.is_some() {
            self.prepare_sharpen();
        }
    }

    /// 重建 instance 与 surface（窗口换了、或者 surface 彻底不可用时的退路）。
    pub fn recreate_surface(&mut self, handles: RawHandles) -> Result<(), GpuError> {
        // SAFETY: 同 `new()` —— 句柄来自活着的窗口，调用方保证窗口比 surface 活得久。
        let surface = unsafe {
            self.instance
                .create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
                    raw_display_handle: Some(handles.display),
                    raw_window_handle: handles.window,
                })
                .map_err(|e| GpuError::Surface(e.to_string()))?
        };
        self.surface = surface;
        self.configure_color_output(self.system_managed,self.white_nits);
        self.surface.configure(&self.device, &self.config);
        Ok(())
    }
}

/// 离屏渲染器建的那套资源（与 `OffscreenRenderer::new` 里手写的部分对应）。
///
/// **一套与设备绑定的资源**。三处（`GpuContext::new` / `GpuContext::recover` / `OffscreenRenderer::new`）
/// 都必须走 [`build_device_resources`]，不要再手抄。
///
/// 为什么把这件事写成规矩（2026-09-19 真机连续两次 panic，都在 `create_bind_group`）：
/// wgpu 的 layout / buffer / sampler / texture **都记着自己属于哪个设备**，
/// 拿旧设备的任何一件去新设备上建绑定组都会报
/// 「Device with 'raybend-spike' label of X doesn't match Device with 'raybend-spike-recovered'」，
/// 而这个 panic **会打死渲染线程**（主线程照旧响应、图永远冻住）。
/// 第一次漏的是 bind group layout，补上之后第二次漏的是 uniform buffer —— 都是「手写重建」惹的。
/// 所以现在只剩一个入口：资源集合是设备局部的，**换个设备就整套重建**。
struct DeviceResources {
    upload_error: Option<String>,
    layout: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
    /// **显影那一趟**的管线（`fs_develop`，目标 RGBA16Float）—— 锐化激活时用（第四轮排查 M7）。
    develop_pipeline: wgpu::RenderPipeline,
    bind_group: wgpu::BindGroup,
    uniform: wgpu::Buffer,
    /// 显影那一趟自己的 uniform（恒等视口：图像像素 → 目标像素）。
    develop_uniform: wgpu::Buffer,
    /// 锐化的两趟 compute 与三张离屏纹理。
    sharpen: super::sharpen_gpu::GpuSharpen,
    /// 对比参照自己的 uniform（矩阵 + 画布尺寸与主图不同）：
    /// 主图照当前画面铺，参照帧按 [`Viewport::cover_size`] 等比 cover 铺。
    reference_uniform: wgpu::Buffer,
    texture: wgpu::Texture,
    sampler: wgpu::Sampler,
    /// 过渡帧的线性放大采样器（与 `sampler` 同寿命，`recover()` 一起重建）。
    soft_sampler: wgpu::Sampler,
    screen_color: super::color_transform::GpuScreenTransform,
    tone: super::tone::GpuTone,
    /// 创意 LUT（`group(4)`）；没有选中时绑的是「关闭」占位组。
    creative_lut: super::creative_lut::GpuLut,
    proof: super::proof::GpuProof,
    overlay: super::overlay::OverlayRenderer,
}

/// 在一台设备上建齐所有与设备绑定的资源。
///
/// `label_prefix` 只影响调试标签（`spike` / `editor`）——wgpu 的报错会带上它，
/// 真机排错时很有用（本文件里两次事故的全靠标签认出来是「旧设备的那一件」）。
fn build_device_resources(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    image: &RenderImage,
    format: wgpu::TextureFormat,
    label_prefix: &str,
) -> DeviceResources {
    let (texture,upload_error) = create_image_texture(device, queue, image, label_prefix);
    let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
        label: Some(&format!("{label_prefix}-sampler")),
        // 放大用最近邻：1:1 档位要能看出「一个图像像素就是一个屏幕像素」
        mag_filter: wgpu::FilterMode::Nearest,
        min_filter: wgpu::FilterMode::Linear,
        ..Default::default()
    });
    // 过渡帧专用：放大走线性 —— 1920 预览在高分屏上被放大时，最近邻会变成马赛克
    // （崔总 2026-10-10；配合 `DisplayPixels::soften` 的有意软化）
    let soft_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
        label: Some(&format!("{label_prefix}-soft-sampler")),
        mag_filter: wgpu::FilterMode::Linear,
        min_filter: wgpu::FilterMode::Linear,
        ..Default::default()
    });
    let uniform = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some(&format!("{label_prefix}-uniforms")),
        // 144 = mat4 + params + 输出尺寸 + 源尺寸 + crop + 旋转参数。
        size: 144,
        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    // 参照的 uniform 与主图同布局、不同内容（同一个设备生命周期：必须一起重建）
    let reference_uniform = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some(&format!("{label_prefix}-reference-uniforms")),
        size: 144,
        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let layout = create_bind_group_layout(device);
    // LUT 资源要先于绑定组建好：它的句柄是 group 0 的 binding 4..7。
    let creative_lut = super::creative_lut::GpuLut::new(device, queue);
    let bind_group = make_bind_group(device, &layout, &texture, &sampler, &uniform, label_prefix, image.encoding, true, creative_lut.resources());
    let screen_color = super::color_transform::GpuScreenTransform::new(device, queue);
    let tone = super::tone::GpuTone::new(device, queue);
    let proof = super::proof::GpuProof::new(device, queue);
    let pipeline = create_pipeline(device, &layout, &screen_color.layout, &tone.layout, &proof.layout, format, label_prefix, "fs_main");
    // 显影那一趟：同一份着色器、同一个布局，只换片元入口与目标格式（RGBA16Float）。
    let develop_pipeline = create_pipeline(device, &layout, &screen_color.layout, &tone.layout, &proof.layout, wgpu::TextureFormat::Rgba16Float, label_prefix, "fs_develop");
    let develop_uniform = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some(&format!("{label_prefix}-develop-uniforms")),
        size: 144,
        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let sharpen = super::sharpen_gpu::GpuSharpen::new(device);
    DeviceResources {
        develop_pipeline,
        develop_uniform,
        sharpen,
        upload_error,
        overlay: super::overlay::OverlayRenderer::new(device, format),
        layout,
        pipeline,
        bind_group,
        uniform,
        reference_uniform,
        texture,
        sampler,
        soft_sampler,
        screen_color,
        tone,
        creative_lut,
        proof,
    }
}

/// 绑定组布局。
///
/// **抽成函数是为了 `recover()`**：layout 与设备绑定（跨设备复用会校验失败），
/// 设备重建时必须跟着重建，不能从旧管线里取 —— 见 `recover()` 里记的那次真机 panic。
fn create_bind_group_layout(device: &wgpu::Device) -> wgpu::BindGroupLayout {
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        // 布局与设备绑定，但**标签不必带前缀**：它只进 wgpu 的调试信息，不参与资源匹配
        label: Some("raybend-bind-layout"),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 1,
                // ⚠️ 必须包含 **VERTEX**：顶点着色器要用 `textureDimensions(image, 0)`
                // 算出四个角的图像像素坐标（整块的「四角由 vertex_index 现算」就是靠它）。
                // 只给 FRAGMENT 的话，wgpu 会在**建管线时**报
                // 「binding 1 is not available in the pipeline layout」——
                // 这个错是离屏冒烟抓到的，否则会在 Windows 上当着人的面炸。
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 2,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 3,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
            /*
             * 创意 LUT 挂在 **group 0**（4..7）：WebGPU 的 `max_bind_groups` 默认只有 4，
             * 再开一个 `group(4)` 会在建着色器时直接报错（离屏第一次跑就撞上了）。
             * 挂在图像绑定组反而更对：「这张图有没有 LUT」本来就是这张图的事实，
             * 参照帧有自己的绑定组，于是「参照帧不套 LUT」不需要运行时开关。
             */
            wgpu::BindGroupLayoutEntry {
                binding: 4,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 5,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D3,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 6,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    // 整条链的 shaper 共用一张数组纹理（layer = 层序号）
                    view_dimension: wgpu::TextureViewDimension::D2Array,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 7,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 8,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                count: None,
            },
        ],
    })
}

/// 设备丢失回调：把原因记下来（A.2 的报告要它）。
fn install_device_lost_logger(device: &wgpu::Device, sink: Arc<std::sync::Mutex<Vec<String>>>) {
    device.set_device_lost_callback(move |reason, message| {
        if let Ok(mut log) = sink.lock() {
            log.push(format!("{reason:?}: {message}"));
        }
    });
}

fn create_image_texture(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    image: &RenderImage,
    label_prefix: &str,
) -> (wgpu::Texture, Option<String>) {
    create_image_texture_cancellable(device,queue,image,label_prefix,&||false)
}

pub(super) fn create_image_texture_cancellable(
    device:&wgpu::Device, queue:&wgpu::Queue, image:&RenderImage,
    label_prefix:&str, cancelled:&dyn Fn()->bool,
) -> (wgpu::Texture,Option<String>) {
    let size = wgpu::Extent3d {
        width: image.width,
        height: image.height,
        depth_or_array_layers: 1,
    };
    let bytes_per_row = image.width * image.encoding.bytes_per_pixel();
    let texture = device.create_texture(&wgpu::TextureDescriptor {
        label: Some(&format!("{label_prefix}-image")),
        size,
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        // 图是 sRGB 数据：采样时硬件转线性，写回 surface 时再转回去
        // （色彩管理整体是后期里程碑，第一阶段只要「不二次转换」）
        format: image.encoding.texture_format(),
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    });
    // Keep staging bounded. Queue writes retain staging until submission completes;
    // submitting/polling each 8 MiB tile prevents a hidden full-image staging copy.
    const UPLOAD_BYTES: u32 = 8 * 1024 * 1024;
    let rows_per_tile = (UPLOAD_BYTES / bytes_per_row).max(1);
    let mut packed = super::image::HalfUpload::default();
    for first in (0..image.height).step_by(rows_per_tile as usize) {
        if cancelled() {return (texture,Some("GPU source upload cancelled".into()));}
        let rows = rows_per_tile.min(image.height-first);
        let pixels = if image.linear_source.is_some() {
            image.pack_rows(first,rows,&mut packed);
            packed.bytes.as_slice()
        } else {
            let start = first as usize*bytes_per_row as usize;
            &image.pixels[start..start+rows as usize*bytes_per_row as usize]
        };
        queue.write_texture(wgpu::TexelCopyTextureInfo {texture:&texture,mip_level:0,origin:wgpu::Origin3d {x:0,y:first,z:0},aspect:wgpu::TextureAspect::All},
            pixels,wgpu::TexelCopyBufferLayout {offset:0,bytes_per_row:Some(bytes_per_row),rows_per_image:Some(rows)},
            wgpu::Extent3d {width:image.width,height:rows,depth_or_array_layers:1});
        let submitted = queue.submit([]);
        if image.height > rows_per_tile
            && let Err(error)=device.poll(wgpu::PollType::Wait { submission_index:Some(submitted),timeout:Some(std::time::Duration::from_secs(5)) }) {
                return (texture,Some(format!("GPU source upload failed: {error}")));
            }
    }
    if cancelled() {return (texture,Some("GPU source upload cancelled".into()));}
    (texture,None)
}

fn make_bind_group(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    texture: &wgpu::Texture,
    sampler: &wgpu::Sampler,
    uniform: &wgpu::Buffer,
    label_prefix: &str,
    encoding: super::image::RenderEncoding,
    apply_tone: bool,
    lut: &super::creative_lut::LutResources,
) -> wgpu::BindGroup {
    let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
    let image_config = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("raybend-image-color-encoding"), size: 16,
        usage: wgpu::BufferUsages::UNIFORM, mapped_at_creation: true,
    });
    let flag = if encoding == super::image::RenderEncoding::LinearRec2020Half { 1.0_f32 } else { 0.0 };
    {
        let mut data = [0_u8; 16];
        data[..4].copy_from_slice(&flag.to_ne_bytes());
        data[4..8].copy_from_slice(&(if apply_tone { 1.0_f32 } else { 0.0 }).to_ne_bytes());
        image_config.slice(..).get_mapped_range_mut().expect("new mapped buffer").copy_from_slice(&data);
    }
    image_config.unmap();
    device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some(&format!("{label_prefix}-bind-group")),
        layout,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: uniform.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: wgpu::BindingResource::TextureView(&view),
            },
            wgpu::BindGroupEntry {
                binding: 2,
                resource: wgpu::BindingResource::Sampler(sampler),
            },
            wgpu::BindGroupEntry { binding: 3, resource: image_config.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 4, resource: lut.uniform.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 5, resource: wgpu::BindingResource::TextureView(&lut.cube_view) },
            wgpu::BindGroupEntry { binding: 6, resource: wgpu::BindingResource::TextureView(&lut.shaper_view) },
            wgpu::BindGroupEntry { binding: 7, resource: wgpu::BindingResource::Sampler(&lut.sampler) },
            // LUT 与几何都需要 Clamp+Linear；复用同一采样器对象，配置不随链内容变化。
            wgpu::BindGroupEntry { binding: 8, resource: wgpu::BindingResource::Sampler(&lut.sampler) },
        ],
    })
}

fn create_pipeline(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    color_layout: &wgpu::BindGroupLayout,
    tone_layout: &wgpu::BindGroupLayout,
    proof_layout: &wgpu::BindGroupLayout,
    format: wgpu::TextureFormat,
    label_prefix: &str,
    fragment_entry: &str,
) -> wgpu::RenderPipeline {
    let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("raybend-shader"),
        source: wgpu::ShaderSource::Wgsl(include_str!("spike.wgsl").into()),
    });
    let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some(&format!("{label_prefix}-pipeline-layout")),
        bind_group_layouts: &[Some(layout), Some(color_layout), Some(tone_layout), Some(proof_layout)],
        // 不用 immediate / push constant 数据
        immediate_size: 0,
    });
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some(&format!("{label_prefix}-pipeline")),
        layout: Some(&pipeline_layout),
        vertex: wgpu::VertexState {
            module: &shader,
            entry_point: Some("vs_main"),
            compilation_options: Default::default(),
            buffers: &[],
        },
        fragment: Some(wgpu::FragmentState {
            module: &shader,
            entry_point: Some(fragment_entry),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState {
                format,
                // 源色不透明（alpha=1）：pre/post 两种预乘约定下结果一致，
                // 这样「透明挖洞」是否成立只取决于窗口与合成器，不取决于我们的混合公式
                blend: Some(wgpu::BlendState::REPLACE),
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        primitive: wgpu::PrimitiveState {
            topology: wgpu::PrimitiveTopology::TriangleStrip,
            ..Default::default()
        },
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        multiview_mask: None,
        cache: None,
    })
}

/// 优先 sRGB 表面格式（否则画出来偏亮/偏暗）。
fn pick_format(caps: &wgpu::SurfaceCapabilities) -> wgpu::TextureFormat {
    caps.formats
        .iter()
        .copied()
        .find(|f| f.is_srgb())
        .unwrap_or(caps.formats[0])
}

/* ══════════════════════════════════════════════════════════════
 * 离屏渲染（不需要窗口/表面）
 * ══════════════════════════════════════════════════════════════ */

/// 离屏渲染器：把一张图按给定视口画进一张纹理并**回读像素**。
///
/// 存在的理由有三条，都不是「顺手加的」：
///
/// 1. **没有真窗口的环境里也能验证管线**（本机 WSL 只有 lavapipe，开不了 Tauri 窗口）——
///    `GpuContext` 必须挂在一个真窗口上，而这一条不需要；
/// 2. **产出可核对的像素证据**：报告里的「画没画出来」不再只能靠人眼；
/// 3. 将来**导出/生成缩略图**本来就要走离屏路径（`.agents/memory/FUTURE.md` C 段），
///    现在写好过以后从 `GpuContext` 里拆。
///
/// M3-W2 起它多了一个身份：**编辑视口的像素证据入口** ——
/// 真实照片（`display::pixels` 出来的那张）可以塞进来，按同一套 shader/矩阵画完回读，
/// 于是在没有窗口的环境里也能断言「1:1 对齐、洞口裁切、底色清屏」这几件事
/// （`examples/editor-offscreen.rs`）。
/// 离屏锐化路径的执行计数（只供测试与探针）。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SharpenDrawStats {
    pub develop_passes: u64,
    pub sharpen_runs: u64,
    pub resize_attempts: u64,
}

#[derive(Debug, Clone, PartialEq)]
struct DevelopKey {
    image: usize,
    tone: usize,
    lut: usize,
    local: (usize, u32),
    width: u32,
    height: u32,
}

#[derive(Debug, Clone, PartialEq)]
struct SharpenKey {
    develop: DevelopKey,
    plan: crate::develop::sharpen::SharpenPlan,
}

#[derive(Default)]
struct SharpenFrameCache {
    develop_key: Option<DevelopKey>,
    sharpen_key: Option<SharpenKey>,
    develop_group_key: Option<(usize, usize)>,
    develop_group: Option<wgpu::BindGroup>,
    failure: Option<(usize, (u32, u32), String)>,
    stats: std::cell::Cell<SharpenDrawStats>,
}

impl SharpenFrameCache {
    fn invalidate(&mut self) {
        self.develop_key = None;
        self.sharpen_key = None;
        self.develop_group_key = None;
        self.develop_group = None;
    }

    fn reset(&mut self) {
        self.invalidate();
        self.failure = None;
    }
}

/// 两个渲染器共用的锐化资源准备：失败去重、尺寸重建失效、关闭立即释放。
fn prepare_sharpen_resources(
    cache: &mut SharpenFrameCache,
    sharpen: &mut super::sharpen_gpu::GpuSharpen,
    plan: &mut Option<crate::develop::sharpen::SharpenPlan>,
    error: &mut Option<String>,
    output_group: &mut Option<wgpu::BindGroup>,
    device: &wgpu::Device,
    image: &Arc<RenderImage>,
    make_output_group: impl FnOnce(&wgpu::Texture) -> wgpu::BindGroup,
) {
    let Some(_) = plan else {
        // 关闭锐化：立即释放三张全幅纹理，并作废像素缓存。
        *output_group = None;
        sharpen.reset();
        cache.reset();
        *error = None;
        return;
    };
    let identity = (Arc::as_ptr(image) as usize, (image.width, image.height));
    if let Some((_, _, reason)) = cache.failure.as_ref().filter(|(source, size, _)| {
        *source == identity.0 && *size == identity.1
    }) {
        *output_group = None;
        *plan = None;
        *error = Some(reason.clone());
        return;
    }
    let (width, height) = (image.width, image.height);
    let mut stats = cache.stats.get();
    stats.resize_attempts += 1;
    cache.stats.set(stats);
    match sharpen.resize(device, width, height) {
        Ok(reallocated) => {
            if reallocated {
                cache.invalidate();
                // 输出纹理换了一张：旧绑定组引用的纹理已经不存在，必须重建。
                *output_group = None;
            }
            cache.failure = None;
            *error = None;
            // `set_sharpen` 每帧都会被调用：纹理没换就**复用同一个绑定组**
            // （它只依赖设备 / 布局 / 输出纹理 / 采样器 / uniform，拖滑杆时全都不变）。
            if output_group.is_none() {
                *output_group = sharpen.output_texture().map(make_output_group);
            }
        }
        Err(reason) => {
            *output_group = None;
            sharpen.reset();
            cache.invalidate();
            *plan = None;
            *error = Some(reason.clone());
            cache.failure = Some((identity.0, identity.1, reason));
        }
    }
}

struct SharpenDevelopResources<'a> {
    device: &'a wgpu::Device,
    queue: &'a wgpu::Queue,
    layout: &'a wgpu::BindGroupLayout,
    pipeline: &'a wgpu::RenderPipeline,
    develop_uniform: &'a wgpu::Buffer,
    texture: &'a wgpu::Texture,
    sampler: &'a wgpu::Sampler,
    image: &'a Arc<RenderImage>,
    tone: &'a super::tone::GpuTone,
    screen_color: &'a wgpu::BindGroup,
    proof: &'a wgpu::BindGroup,
    lut: &'a super::creative_lut::GpuLut,
}

/// 主窗口与离屏测试共用的锐化前导路径：只记录真正失效的那一段。
fn record_sharpen_develop(
    cache: &mut SharpenFrameCache,
    sharpen: &super::sharpen_gpu::GpuSharpen,
    plan: crate::develop::sharpen::SharpenPlan,
    resources: SharpenDevelopResources<'_>,
    encoder: &mut wgpu::CommandEncoder,
) {
    let develop = DevelopKey {
        image: Arc::as_ptr(resources.image) as usize,
        tone: resources.tone.source.as_ref().map_or(0, |value| Arc::as_ptr(value) as usize),
        lut: resources.lut.source.as_ref().map_or(0, |value| Arc::as_ptr(value) as usize),
        local: resources.tone.local_key(),
        width: resources.image.width,
        height: resources.image.height,
    };
    let key = SharpenKey { develop: develop.clone(), plan };
    if cache.sharpen_key.as_ref() == Some(&key) {
        return;
    }

    if cache.develop_key.as_ref() != Some(&develop) {
        let (width, height) = (develop.width, develop.height);
        let mut identity = Viewport {
            image_size: (width, height),
            viewport_size: (width as f32, height as f32),
            fit_mode: super::viewport::FitMode::OneToOne,
            ..Default::default()
        };
        identity.refit();
        write_uniform(resources.queue, resources.develop_uniform, &identity.matrix(), (width as f32, height as f32), (width, height), resources.image.encoding, None);
        let group_key = (develop.image, develop.lut);
        if cache.develop_group_key != Some(group_key) || cache.develop_group.is_none() {
            cache.develop_group = Some(make_bind_group(
                resources.device,
                resources.layout,
                resources.texture,
                resources.sampler,
                resources.develop_uniform,
                "raybend-develop",
                resources.image.encoding,
                true,
                resources.lut.resources(),
            ));
            cache.develop_group_key = Some(group_key);
        }
        let source_view = sharpen.source_view().expect("caller checked sharpen resources");
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("develop-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &source_view,
                resolve_target: None,
                depth_slice: None,
                ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store },
            })],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        pass.set_pipeline(resources.pipeline);
        pass.set_bind_group(1, resources.screen_color, &[]);
        pass.set_bind_group(2, &resources.tone.resources.bind_group, &[]);
        pass.set_bind_group(3, resources.proof, &[]);
        pass.set_bind_group(0, cache.develop_group.as_ref().expect("develop group"), &[]);
        pass.draw(0..4, 0..1);
        drop(pass);
        let mut stats = cache.stats.get();
        stats.develop_passes += 1;
        cache.stats.set(stats);
        cache.develop_key = Some(develop);
    }

    sharpen.run(resources.queue, encoder, &plan);
    let mut stats = cache.stats.get();
    stats.sharpen_runs += 1;
    cache.stats.set(stats);
    cache.sharpen_key = Some(key);
}

pub struct OffscreenRenderer {
    device: wgpu::Device,
    queue: wgpu::Queue,
    layout: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
    /// **显影那一趟**的管线（`fs_develop`，目标 RGBA16Float）—— 锐化激活时用（第四轮排查 M7）。
    develop_pipeline: wgpu::RenderPipeline,
    bind_group: wgpu::BindGroup,
    uniform: wgpu::Buffer,
    /// 显影那一趟自己的 uniform（恒等视口：图像像素 → 目标像素）。
    develop_uniform: wgpu::Buffer,
    /// 锐化的两趟 compute 与三张离屏纹理。
    sharpen: super::sharpen_gpu::GpuSharpen,
    sampler: wgpu::Sampler,
    screen_color: super::color_transform::GpuScreenTransform,
    tone: super::tone::GpuTone,
    creative_lut: super::creative_lut::GpuLut,
    proof: super::proof::GpuProof,
    texture: wgpu::Texture,
    image: Arc<RenderImage>,
    uploads: super::upload::ImageUploader,
    output_format:wgpu::TextureFormat,
    /// 离屏像素对照使用与主窗口相同的几何采样契约。
    sampling_geometry: Option<crate::develop::geometry::EditGeometry>,
    /// **锐化计划**（第四轮排查 M7）；分配失败时降级并把原因记在 `sharpen_error`。
    sharpen_plan: Option<crate::develop::sharpen::SharpenPlan>,
    sharpen_error: Option<String>,
    /// 锐化结果在视口那一趟用的绑定组（影调关掉、LUT 关掉）。
    sharpened_bind_group: Option<wgpu::BindGroup>,
    sharpen_cache: SharpenFrameCache,
    /// 清屏色（默认透明；编辑器那条路设成洞口底色）。
    backdrop: wgpu::Color,
    /// 设备重建要用（`GpuContext::recover` 同一套：**适配器可以复用**，不必从头建 instance）
    adapter: wgpu::Adapter,
    /// 回读用的缓冲区尺寸（跟随上一次渲染尺寸）
    readback: Option<(u32, u32, wgpu::Buffer)>,
}

impl OffscreenRenderer {
    /// Exercise exactly the native scRGB shader/attachment pair without a window.
    pub fn set_sc_rgb_reference(&mut self,scale:Option<f32>) {
        self.output_format=if scale.is_some() {wgpu::TextureFormat::Rgba16Float}else{wgpu::TextureFormat::Rgba8UnormSrgb};
        self.pipeline=create_pipeline(&self.device,&self.layout,&self.screen_color.layout,&self.tone.layout,&self.proof.layout,self.output_format,"offscreen-output","fs_main");
        self.screen_color.set_output_scale(&self.device,&self.queue,scale);
    }
    /// 取走并清零锐化执行计数；测试 / 探针专用。
    pub fn take_sharpen_stats(&self) -> SharpenDrawStats {
        self.sharpen_cache.stats.take()
    }

    /// Reuses one render target. Each duration includes command submission and
    /// GPU completion, excluding photo upload, ICC preparation and readback.
    pub fn measure_draws(&mut self,viewport:&Viewport,size:(u32,u32),samples:usize)->Result<Vec<std::time::Duration>,GpuError> {
        let size=wgpu::Extent3d {width:size.0.max(1),height:size.1.max(1),depth_or_array_layers:1};
        let target=self.device.create_texture(&wgpu::TextureDescriptor {label:Some("color-cost-target"),size,mip_level_count:1,sample_count:1,dimension:wgpu::TextureDimension::D2,format:self.output_format,usage:wgpu::TextureUsages::RENDER_ATTACHMENT,view_formats:&[]});
        let view=target.create_view(&Default::default());let mut times=Vec::with_capacity(samples);
        for i in 0..samples+5 {
            let start=std::time::Instant::now();write_uniform(&self.queue,&self.uniform,&viewport.matrix(),(viewport.image_size.0 as f32, viewport.image_size.1 as f32),(self.image.width,self.image.height),self.image.encoding,self.sampling_geometry);
            let mut encoder=self.device.create_command_encoder(&Default::default());self.draw_into(&mut encoder,&view,viewport);
            let submission=self.queue.submit(Some(encoder.finish()));
            self.device.poll(wgpu::PollType::Wait {submission_index:Some(submission),timeout:Some(std::time::Duration::from_secs(10))}).map_err(|e|GpuError::Device(e.to_string()))?;
            if i>=5 {times.push(start.elapsed());}
        }
        Ok(times)
    }
    /// 建离屏渲染器（默认把合成测试图放进纹理；`WGPU_BACKEND` 同样生效）。
    pub fn new(handles_hint: Option<RawHandles>) -> Result<Self, GpuError> {
        Self::with_image(
            handles_hint,
            super::scene::make_test_image(6000, 4000),
            "spike-offscreen",
        )
    }

    /// 用一张指定的图建离屏渲染器（编辑器像素证据走这条）。
    pub fn with_image(
        handles_hint: Option<RawHandles>,
        image: RenderImage,
        label: &str,
    ) -> Result<Self, GpuError> {
        let _ = handles_hint;
        let instance =
            wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: None,
            force_fallback_adapter: false,
            apply_limit_buckets: false,
        }))
        .map_err(|e| GpuError::NoAdapter(e.to_string()))?;
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("raybend-offscreen"),
            required_features: wgpu::Features::empty(),
            required_limits: wgpu::Limits::default(),
            memory_hints: wgpu::MemoryHints::Performance,
            ..Default::default()
        }))
        .map_err(|e| GpuError::Device(e.to_string()))?;

        // 与真窗口那条路共用同一份资源建法（见 `build_device_resources` 的说明）
        let resources = build_device_resources(
            &device,
            &queue,
            &image,
            wgpu::TextureFormat::Rgba8UnormSrgb,
            label,
        );
        if let Some(error)=resources.upload_error {return Err(GpuError::Device(error));}
        Ok(Self {
            device,
            queue,
            layout: resources.layout,
            pipeline: resources.pipeline,
            bind_group: resources.bind_group,
            develop_pipeline: resources.develop_pipeline,
            develop_uniform: resources.develop_uniform,
            sharpen: resources.sharpen,
            uniform: resources.uniform,
            sampler: resources.sampler,
            screen_color: resources.screen_color,
            tone: resources.tone,
            creative_lut: resources.creative_lut,
            proof: resources.proof,
            texture: resources.texture,
            image:Arc::new(image),
            sharpen_plan: None,
            sharpen_error: None,
            sharpened_bind_group: None,
            sharpen_cache: SharpenFrameCache::default(),
            uploads:Default::default(),
            output_format:wgpu::TextureFormat::Rgba8UnormSrgb,
            sampling_geometry: None,
            backdrop: wgpu::Color::TRANSPARENT,
            adapter,
            readback: None,
        })
    }

    pub fn image(&self) -> &RenderImage {
        &self.image
    }

    pub fn set_sampling_geometry(&mut self, geometry: Option<crate::develop::geometry::EditGeometry>) {
        self.sampling_geometry = geometry.filter(|geometry| !geometry.is_identity());
    }

    /// 换图（像素证据要多组图对比时用）。
    pub fn set_image(&mut self, image: RenderImage) {
        self.uploads.cancel();
        self.image = Arc::new(image);
        let (texture,error) = create_image_texture(&self.device, &self.queue, &self.image, "offscreen");
        assert!(error.is_none(),"offscreen source upload failed: {error:?}");
        self.bind_group = make_bind_group(
            &self.device,
            &self.layout,
            &texture,
            &self.sampler,
            &self.uniform,
            "offscreen",
            self.image.encoding,
            true,
            self.creative_lut.resources(),
        );
        // 旧纹理由这个字段持有、新纹理接上（不靠绑定组隐式提寿 —— 显式持有最不容易误判）
        self.texture = texture;
    }

    /// Same background uploader as the window path; diagnostics keep drawing
    /// the old complete frame until explicitly committing the prepared source.
    pub fn prepare_shared_image(&mut self,image:Arc<RenderImage>)->Result<bool,GpuError> {
        self.uploads.prepare(&self.device,&self.queue,vec![image]).map_err(GpuError::Device)
    }
    pub fn cancel_prepared_image(&mut self) {self.uploads.cancel();}
    pub fn commit_prepared_image(&mut self,image:Arc<RenderImage>)->Result<(),GpuError> {
        let texture=self.uploads.texture(&image).ok_or_else(||GpuError::Device("source upload is not complete".into()))?;
        self.bind_group=make_bind_group(&self.device,&self.layout,&texture,&self.sampler,&self.uniform,"offscreen",image.encoding,true,self.creative_lut.resources());
        self.image=image;self.texture=texture;Ok(())
    }

    /// 设清屏色（「洞口底色」那条断言靠它：底色必须原样出现在照片之外）。
    pub fn set_proof(&mut self, source: Option<Arc<crate::color::proof::ProofTransform>>, warning: bool) {
        self.proof.set(&self.queue,source,warning);
    }

    pub fn set_global_tone(&mut self, tone: Option<Arc<crate::develop::working::GpuToneDescription>>) {
        self.tone.set(&self.device, &self.queue, tone);
    }

    /// **锐化计划**（第四轮排查 M7）。
    ///
    /// 纹理按当前图像尺寸分配；**分配失败（显存不足）不 panic**，记下原因并降级 ——
    /// 画面按「不锐化」出，调用方据此走统一消息通道提示（D9）。
    pub fn set_sharpen(&mut self, plan: Option<crate::develop::sharpen::SharpenPlan>) {
        self.sharpen_plan = plan.filter(super::sharpen_gpu::wants_gpu);
        self.prepare_sharpen();
    }

    /// 按当前图像尺寸（重新）准备锐化资源；失败就降级并记下原因，**不 panic**（D9）。
    fn prepare_sharpen(&mut self) {
        prepare_sharpen_resources(
            &mut self.sharpen_cache,
            &mut self.sharpen,
            &mut self.sharpen_plan,
            &mut self.sharpen_error,
            &mut self.sharpened_bind_group,
            &self.device,
            &self.image,
            |texture| {
                make_bind_group(
                    &self.device,
                    &self.layout,
                    texture,
                    &self.sampler,
                    &self.uniform,
                    "raybend-sharpened",
                    super::image::RenderEncoding::LinearRec2020Half,
                    false,
                    self.creative_lut.disabled_resources(),
                )
            },
        );
    }

    /// 锐化降级的原因（显存不足等）；`None` = 没降级。
    #[must_use]
    pub fn sharpen_error(&self) -> Option<&str> {
        self.sharpen_error.as_deref()
    }

    pub fn set_local_tone(
        &mut self,
        source: Option<(Arc<crate::develop::local_tone::LocalToneState>, f32)>,
    ) -> Result<(), String> {
        self.tone.set_local_tone(&self.device, &self.queue, source)
    }

    pub fn take_local_tone_stats(&mut self) -> super::local_tone::GpuLocalToneStats {
        self.tone.take_local_stats()
    }

    /// 与 `GpuContext::set_creative_lut` 同一口径：`None` = 这张图的像素里本来就没 LUT。
    pub fn set_creative_lut(&mut self, lut: Option<Arc<crate::develop::lut::LutChain>>) {
        if !self.creative_lut.set(&self.device, &self.queue, lut) {
            return;
        }
        self.bind_group = make_bind_group(
            &self.device,
            &self.layout,
            &self.texture,
            &self.sampler,
            &self.uniform,
            "offscreen",
            self.image.encoding,
            true,
            self.creative_lut.resources(),
        );
    }

    pub fn set_display_transform(&mut self, transform: Option<Arc<crate::color::display::ScreenTransform>>) {
        self.screen_color.set(&self.device, &self.queue, transform);
    }

    pub fn set_backdrop(&mut self, color: wgpu::Color) {
        self.backdrop = color;
    }

    /// 演练设备丢失（`device.destroy()`）。之后的 `render` 会失败/空转 ——
    /// 这正是真机上显卡驱动重启时的样子（`GpuContext` 那条路的对应物）。
    pub fn simulate_device_loss(&mut self) {
        self.device.destroy();
    }

    /// 设备丢失后重建：设备、管线、绑定组、纹理**整套重来**。
    ///
    /// 与 `GpuContext::recover` 同一条纪律：layout / buffer / texture 都记着自己属于哪个设备，
    /// 跨设备复用会在 `create_bind_group` 抛校验错（本文件记着那次真机 panic）。
    /// 所以重建只走 `build_device_resources` 一个入口。
    ///
    /// # Errors
    /// 请求新设备失败时返回错误（调用方交给监督器重建整套）。
    pub fn recover(&mut self) -> Result<(), GpuError> {
        self.uploads.cancel();
        let (device, queue) = pollster::block_on(self.adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("raybend-offscreen-recovered"),
            required_features: wgpu::Features::empty(),
            required_limits: wgpu::Limits::default(),
            memory_hints: wgpu::MemoryHints::Performance,
            ..Default::default()
        }))
        .map_err(|e| GpuError::Device(e.to_string()))?;
        self.device = device;
        self.queue = queue;
        let resources = build_device_resources(
            &self.device,
            &self.queue,
            &self.image,
            self.output_format,
            "offscreen",
        );
        if let Some(error)=resources.upload_error {return Err(GpuError::Device(error));}
        self.layout = resources.layout;
        self.pipeline = resources.pipeline;
        self.develop_pipeline = resources.develop_pipeline;
        self.develop_uniform = resources.develop_uniform;
        self.bind_group = resources.bind_group;
        self.uniform = resources.uniform;
        self.texture = resources.texture;
        self.sampler = resources.sampler;
        let output_scale=self.screen_color.output_scale;
        let source = self.screen_color.source.clone();
        let proof_source = self.proof.source.clone();
        let warning = self.proof.warning;
        self.proof = resources.proof;
        self.proof.set(&self.queue,proof_source,warning);
        self.screen_color = resources.screen_color;
        if source.is_some() { self.screen_color.set(&self.device, &self.queue, source); }
        self.screen_color.set_output_scale(&self.device,&self.queue,output_scale);
        self.sharpen = resources.sharpen;
        self.sharpened_bind_group = None;
        self.sharpen_cache.reset();
        let source = self.tone.source.clone();
        let local_source = self.tone.local_source();
        self.tone = resources.tone;
        if source.is_some() { self.tone.set(&self.device, &self.queue, source); }
        if let Some(local) = local_source {
            self.tone.set_local_tone(&self.device, &self.queue, Some(local)).map_err(GpuError::Device)?;
        }
        let lut_source = self.creative_lut.source.clone();
        self.creative_lut = resources.creative_lut;
        if lut_source.is_some() {
            self.creative_lut.set(&self.device, &self.queue, lut_source);
            self.bind_group = make_bind_group(
                &self.device,
                &self.layout,
                &self.texture,
                &self.sampler,
                &self.uniform,
                "offscreen",
                self.image.encoding,
                true,
                self.creative_lut.resources(),
            );
        }
        // 与主窗口同一条纪律：设备重建后锐化计划还在就重备资源，否则会静默失去锐化。
        if self.sharpen_plan.is_some() {
            self.prepare_sharpen();
        }
        Ok(())
    }

    /// 适配器信息（报告里要）。
    pub fn adapter_info(&self) -> AdapterInfo {
        let info = self.adapter.get_info();
        AdapterInfo {
            backend: format!("{:?}", info.backend),
            name: info.name.clone(),
            device_type: format!("{:?}", info.device_type),
            driver: info.driver.clone(),
            driver_info: info.driver_info.clone(),
        }
    }

    fn draw_into(&mut self,encoder:&mut wgpu::CommandEncoder,view:&wgpu::TextureView,viewport:&Viewport) {
        let use_sharpen = self.sharpen_plan.is_some()
            && self.sharpen.is_ready()
            && self.sharpened_bind_group.is_some();
        if let Some(plan) = self.sharpen_plan.filter(|_| use_sharpen) {
            record_sharpen_develop(
                &mut self.sharpen_cache,
                &self.sharpen,
                plan,
                SharpenDevelopResources {
                    device: &self.device,
                    queue: &self.queue,
                    layout: &self.layout,
                    pipeline: &self.develop_pipeline,
                    develop_uniform: &self.develop_uniform,
                    texture: &self.texture,
                    sampler: &self.sampler,
                    image: &self.image,
                    tone: &self.tone,
                    screen_color: &self.screen_color.bind_group,
                    proof: &self.proof.bind_group,
                    lut: &self.creative_lut,
                },
                encoder,
            );
        }
        if use_sharpen {
            let group = self.sharpened_bind_group.as_ref().expect("sharpened bind group");
            // 视口那一趟：采样锐化结果（影调与 LUT 都已经在像素里）。
            {
                let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("sharpened-pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view,
                        resolve_target: None,
                        depth_slice: None,
                        ops: wgpu::Operations { load: wgpu::LoadOp::Clear(self.backdrop), store: wgpu::StoreOp::Store },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                if let Some((x, y, w, h)) = viewport.scissor() {
                    pass.set_scissor_rect(x, y, w, h);
                    pass.set_pipeline(&self.pipeline);
                    pass.set_bind_group(1, &self.screen_color.bind_group, &[]);
                    pass.set_bind_group(2, &self.tone.resources.bind_group, &[]);
                    pass.set_bind_group(3, &self.proof.bind_group, &[]);
                    pass.set_bind_group(0, group, &[]);
                    pass.draw(0..4, 0..1);
                }
            }
            return;
        }
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("offscreen-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        // 与真窗口那条路同一套语义：清屏 = 洞口底色（默认透明）
                        load: wgpu::LoadOp::Clear(self.backdrop),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if let Some((x, y, w, h)) = viewport.scissor() {
                pass.set_scissor_rect(x, y, w, h);
                pass.set_pipeline(&self.pipeline);
                    pass.set_bind_group(1, &self.screen_color.bind_group, &[]);
                    pass.set_bind_group(2, &self.tone.resources.bind_group, &[]);
                    pass.set_bind_group(3, &self.proof.bind_group, &[]);
                pass.set_bind_group(0, &self.bind_group, &[]);
                pass.draw(0..4, 0..1);
            }
        }

    }

    /// 按给定视口渲染一帧，回读 RGBA8 像素（行主序，尺寸 = `size`）。
    ///
    /// 注意**回读的是 sRGB 编码后的字节**（纹理是 `Rgba8UnormSrgb`），
    /// 也就是「人眼看到的那个值」—— 断言里比对颜色时按这个口径。
    pub fn render(&mut self, viewport: &Viewport, size: (u32, u32)) -> Vec<u8> {
        let (width, height) = (size.0.max(1), size.1.max(1));
        let format = self.output_format;
        let target = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("spike-offscreen-target"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = target.create_view(&wgpu::TextureViewDescriptor::default());

        write_uniform(&self.queue, &self.uniform, &viewport.matrix(), (viewport.image_size.0 as f32, viewport.image_size.1 as f32), (self.image.width, self.image.height), self.image.encoding, self.sampling_geometry);

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("offscreen-frame"),
            });
        self.draw_into(&mut encoder,&view,viewport);

        // 回读：每行必须按 256 字节对齐（wgpu 的 COPY_BYTES_PER_ROW_ALIGNMENT）
        let unpadded = width * if self.output_format==wgpu::TextureFormat::Rgba16Float {8} else {4};
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded = unpadded.div_ceil(align) * align;
        let buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("spike-offscreen-readback"),
            size: (padded as u64) * (height as u64),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &target,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit(Some(encoder.finish()));

        let slice = buffer.slice(..);
        let (sender, receiver) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |result| {
            let _ = sender.send(result);
        });
        // wgpu 30：`Wait` 是结构体变体（可指定 submission 与超时；都不给＝等最近一次提交）
        let _ = self.device.poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: None,
        });
        match receiver.recv() {
            Ok(Ok(())) => {}
            _ => return Vec::new(),
        }
        // wgpu 30：`get_mapped_range` 返回 Result（映射失败要给出去，不能 unwrap）
        let mapped = match slice.get_mapped_range() {
            Ok(mapped) => mapped,
            Err(_) => return Vec::new(),
        };
        let mut pixels = Vec::with_capacity((unpadded as usize) * (height as usize));
        for row in 0..height as usize {
            let start = row * padded as usize;
            pixels.extend_from_slice(&mapped[start..start + unpadded as usize]);
        }
        drop(mapped);
        buffer.unmap();
        self.readback = Some((width, height, buffer));
        pixels
    }
}

/// 写 uniform（矩阵 + 不透明度 + 逻辑图像尺寸）—— 与 `GpuContext::write_uniforms` 同一份布局。
///
/// 布局：`mat4`（0..64）+ `params`（64..80）+ 输出尺寸（80..96）+
/// 源尺寸（96..112）+ crop（112..128）+ 旋转参数（128..144）。
/// 差一个字段 wgpu 会在绘制时报「expects N bytes」（不报错、直接不出图的那种）。
fn write_uniform(
    queue: &wgpu::Queue,
    uniform: &wgpu::Buffer,
    matrix: &[[f32; 4]; 4],
    image_size: (f32, f32),
    source_size: (u32, u32),
    encoding: super::image::RenderEncoding,
    geometry: Option<crate::develop::geometry::EditGeometry>,
) {
    let mut bytes = [0u8; 144];
    for (column, values) in matrix.iter().enumerate() {
        for (row, value) in values.iter().enumerate() {
            let offset = (column * 4 + row) * 4;
            bytes[offset..offset + 4].copy_from_slice(&value.to_ne_bytes());
        }
    }
    let mut vector = |offset: usize, values: [f32; 4]| {
        for (index, value) in values.into_iter().enumerate() {
            let at = offset + index * 4;
            bytes[at..at + 4].copy_from_slice(&value.to_ne_bytes());
        }
    };
    vector(64, [
        1.0,
        if encoding == super::image::RenderEncoding::LinearRec2020Half { 1.0 } else { 0.0 },
        0.0,
        0.0,
    ]);
    vector(80, [image_size.0, image_size.1, 0.0, 0.0]);
    vector(96, [source_size.0 as f32, source_size.1 as f32, 0.0, 0.0]);
    let geometry = geometry.filter(|geometry| !geometry.is_identity());
    let crop = geometry.map_or_else(
        crate::develop::geometry::CropRect::full,
        |geometry| geometry.output_rect(source_size),
    );
    let (sin, cos) = geometry.map_or((0.0, 1.0), |geometry| {
        crate::develop::geometry::sin_cos_degrees(geometry.rotation)
    });
    vector(112, [crop.x, crop.y, crop.width, crop.height]);
    vector(128, [sin, cos, if geometry.is_some() { 1.0 } else { 0.0 }, 0.0]);
    queue.write_buffer(uniform, 0, &bytes);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "GPU upload/cancellation/recovery integration smoke"]
    fn asynchronous_upload_commits_only_latest_complete_frame_and_cancels_on_recovery() {
        let mut renderer=OffscreenRenderer::with_image(None,RenderImage::solid(16,16,[7,17,27,255]),"async-upload").unwrap();
        let mut viewport=Viewport {image_size:(16,16),viewport_size:(16.0,16.0),..Default::default()};viewport.refit();
        let original=renderer.render(&viewport,(16,16));
        let first=Arc::new(RenderImage::solid(2048,2048,[220,10,30,255]));
        let latest=Arc::new(RenderImage::solid(2048,2048,[20,230,40,255]));
        assert!(!renderer.prepare_shared_image(first.clone()).unwrap());
        assert!(!renderer.prepare_shared_image(latest.clone()).unwrap());
        let deadline=std::time::Instant::now()+std::time::Duration::from_secs(10);
        while !renderer.prepare_shared_image(latest.clone()).unwrap() {
            assert_eq!(renderer.render(&viewport,(16,16)),original);
            assert!(std::time::Instant::now()<deadline);
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(renderer.commit_prepared_image(first.clone()).is_err());
        renderer.commit_prepared_image(latest.clone()).unwrap();
        assert_eq!(&renderer.render(&viewport,(16,16))[..4],&[20,230,40,255]);
        renderer.cancel_prepared_image();
        assert!(renderer.commit_prepared_image(latest.clone()).is_err());
        assert!(!renderer.prepare_shared_image(first.clone()).unwrap());
        renderer.recover().unwrap();
        assert!(renderer.commit_prepared_image(first.clone()).is_err(),"old-device result became installable");
        assert_eq!(&renderer.render(&viewport,(16,16))[..4],&[20,230,40,255]);
        let deadline=std::time::Instant::now()+std::time::Duration::from_secs(10);
        while !renderer.prepare_shared_image(first.clone()).unwrap() {
            assert!(std::time::Instant::now()<deadline);
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        renderer.commit_prepared_image(first).unwrap();
        assert_eq!(&renderer.render(&viewport,(16,16))[..4],&[220,10,30,255]);
    }
    #[test]
    #[ignore = "GPU integration smoke; needs a wgpu adapter"]
    fn sharpen_cache_skips_unchanged_work_and_recovers_with_the_device() {
        let mut renderer = OffscreenRenderer::with_image(
            None,
            RenderImage::from_rgb8(8, 6, &[120, 40, 200].repeat(48)).unwrap(),
            "sharpen-cache",
        )
        .unwrap();
        let mut viewport = Viewport {
            image_size: (8, 6),
            viewport_size: (8.0, 6.0),
            ..Default::default()
        };
        viewport.refit();
        let plan = crate::develop::sharpen::SharpenPlan { amount: 0.7, radius: 2.0 };
        renderer.set_sharpen(Some(plan));
        let first = renderer.render(&viewport, (8, 6));
        assert_eq!(renderer.take_sharpen_stats().develop_passes, 1);

        renderer.take_sharpen_stats();
        assert_eq!(renderer.render(&viewport, (8, 6)), first);
        let cached = renderer.take_sharpen_stats();
        assert_eq!((cached.develop_passes, cached.sharpen_runs), (0, 0));

        renderer.set_sharpen(Some(crate::develop::sharpen::SharpenPlan { amount: 0.9, ..plan }));
        renderer.render(&viewport, (8, 6));
        let changed = renderer.take_sharpen_stats();
        assert_eq!((changed.develop_passes, changed.sharpen_runs), (0, 1));

        renderer.set_sharpen(None);
        assert!(!renderer.sharpen.is_ready(), "关闭锐化必须释放全幅纹理");
        renderer.set_sharpen(Some(plan));
        let before_recovery = renderer.render(&viewport, (8, 6));
        renderer.take_sharpen_stats();
        renderer.simulate_device_loss();
        renderer.recover().unwrap();
        renderer.set_sharpen(Some(plan));
        assert_eq!(renderer.render(&viewport, (8, 6)), before_recovery);
        let recovered = renderer.take_sharpen_stats();
        assert_eq!((recovered.develop_passes, recovered.sharpen_runs), (1, 1));
    }

    #[test]
    #[ignore = "GPU integration smoke; needs a wgpu adapter"]
    fn a_failed_sharpen_allocation_is_not_retried_for_the_same_source() {
        let mut renderer = OffscreenRenderer::with_image(
            None,
            RenderImage::from_rgb8(8, 6, &[120, 40, 200].repeat(48)).unwrap(),
            "sharpen-failure-cache",
        )
        .unwrap();
        let max = renderer.device.limits().max_texture_dimension_2d;
        let mut oversized = RenderImage::solid(8, 6, [120, 40, 200, 255]);
        oversized.width = max.saturating_add(1);
        renderer.image = Arc::new(oversized);
        let plan = crate::develop::sharpen::SharpenPlan { amount: 0.7, radius: 2.0 };

        renderer.set_sharpen(Some(plan));
        assert!(renderer.sharpen_error().is_some());
        assert_eq!(renderer.take_sharpen_stats().resize_attempts, 1);
        renderer.set_sharpen(Some(plan));
        assert_eq!(renderer.take_sharpen_stats().resize_attempts, 0, "同一源图不得反复分配");

        renderer.set_sharpen(None);
        renderer.set_sharpen(Some(plan));
        assert_eq!(renderer.take_sharpen_stats().resize_attempts, 1, "关闭重开后允许重试");
    }

    #[test]
    #[ignore = "GPU integration smoke; needs a wgpu adapter"]
    fn local_tone_invalidates_sharpen_develop_and_is_restored_on_recovery() {
        let image = crate::color::working::WorkingImage::new(4, 4, vec![[0.2, 0.4, 0.8]; 16]).unwrap();
        let source = crate::develop::working::WorkingReferenceImage::from_working(image).unwrap();
        let mut preview = crate::render::working_preview::WorkingPreview::new(source);
        let mut params = crate::develop::DevelopParams::default();
        params.set("dynamicContrast", 40.0).unwrap();
        let frame = preview
            .render(0, &params, &crate::develop::CurveSet::identity(), crate::develop::denoise::NrMethod::Fast, None, None, None, None)
            .unwrap();
        let (state, _) = frame.local_tone.clone().unwrap();
        let mut renderer = OffscreenRenderer::with_image(None, RenderImage::clone(&frame.image), "local-tone-recovery").unwrap();
        renderer.set_global_tone(frame.tone.clone());
        renderer.set_local_tone(frame.local_tone.clone()).unwrap();
        let plan = crate::develop::sharpen::SharpenPlan { amount: 0.6, radius: 2.0 };
        renderer.set_sharpen(Some(plan));
        let mut viewport = Viewport { image_size: (4, 4), viewport_size: (4.0, 4.0), ..Default::default() };
        viewport.refit();
        renderer.render(&viewport, (4, 4));
        renderer.take_sharpen_stats();

        renderer.set_local_tone(Some((state.clone(), 0.8))).unwrap();
        renderer.render(&viewport, (4, 4));
        let changed = renderer.take_sharpen_stats();
        assert_eq!((changed.develop_passes, changed.sharpen_runs), (1, 1), "强度变了要重算锐化前帧");
        renderer.set_sharpen(Some(crate::develop::sharpen::SharpenPlan { amount: 0.9, ..plan }));
        let before_recovery = renderer.render(&viewport, (4, 4));
        let changed = renderer.take_sharpen_stats();
        assert_eq!((changed.develop_passes, changed.sharpen_runs), (0, 1), "只改锐化不重算动态反差");

        renderer.take_local_tone_stats();
        renderer.simulate_device_loss();
        renderer.recover().unwrap();
        renderer.set_sharpen(Some(crate::develop::sharpen::SharpenPlan { amount: 0.9, ..plan }));
        assert_eq!(renderer.render(&viewport, (4, 4)), before_recovery);
        let restored = renderer.take_local_tone_stats();
        assert_eq!(restored.plane_uploads, 1, "设备恢复要重传局部分析平面");
        assert_eq!(restored.texture_rebuilds, 1);
    }

    use crate::render::viewport::FitMode;

    /// **C 的兜底口径**（崔总 2026-12-09）：锐化要求了、但离屏纹理不在（显存不足 / 设备丢失后
    /// 还没来得及重备），`draw_into` 必须**退回普通快速路**——画面照出，只是没锐化，**不许 panic**。
    #[test]
    #[ignore = "GPU integration smoke; needs a wgpu adapter"]
    fn a_missing_sharpen_target_degrades_instead_of_crashing() {
        let mut renderer = OffscreenRenderer::with_image(
            None,
            RenderImage::from_rgb8(8, 6, &[120, 40, 200].repeat(48)).unwrap(),
            "sharpen-degrade",
        )
        .unwrap();
        let mut viewport = Viewport {
            image_size: (8, 6),
            viewport_size: (8.0, 6.0),
            ..Default::default()
        };
        viewport.refit();
        let plain = renderer.render(&viewport, (8, 6));

        // 要求锐化（正常分配），然后**把纹理丢掉**但不重备 —— 模拟「资源不在了」。
        renderer.set_sharpen(Some(crate::develop::sharpen::SharpenPlan {
            amount: 1.0,
            radius: 2.0,
        }));
        assert!(renderer.sharpen_error().is_none(), "正常分配不该报降级");
        renderer.sharpen.reset();

        // 不 panic，而且必须**逐位等于不锐化**（降级 = 少一步，不是坏像素）。
        let degraded = renderer.render(&viewport, (8, 6));
        assert_eq!(degraded, plain, "资源缺失时必须退回普通快速路");

        // 重新设一次（重备资源）必须恢复正常。
        renderer.set_sharpen(None);
        assert!(renderer.sharpen_error().is_none());
        assert_eq!(renderer.render(&viewport, (8, 6)), plain);
    }

    #[test]
    fn surface_composition_product_requires_opaque_for_every_capability_order() {
        use wgpu::CompositeAlphaMode::{Auto, Inherit, Opaque, PostMultiplied, PreMultiplied};
        let modes = [PreMultiplied, PostMultiplied, Auto, Inherit, Opaque];
        // 各种子集与相反的驱动枚举顺序：不能因为 PreMultiplied 排第一就选它。
        for mask in 0..(1 << modes.len()) {
            let mut supported: Vec<_> = modes.iter().enumerate()
                .filter(|(index, _)| mask & (1 << index) != 0)
                .map(|(_, mode)| *mode)
                .collect();
            for _ in 0..2 {
                let picked = SurfaceComposition::Opaque.alpha_mode(&supported);
                if supported.contains(&Opaque) {
                    assert_eq!(picked.unwrap(), Opaque);
                } else {
                    assert!(matches!(picked, Err(GpuError::NoAlphaMode)));
                }
                supported.reverse();
            }
        }
    }

    #[test]
    fn surface_composition_spike_preserves_transparency_and_handles_opaque_only() {
        use wgpu::CompositeAlphaMode::{Auto, Inherit, Opaque, PostMultiplied, PreMultiplied};
        let cases: &[(&[_], _)] = &[
            (&[Opaque, Inherit, Auto, PostMultiplied, PreMultiplied], PreMultiplied),
            (&[Opaque, PostMultiplied], PostMultiplied),
            (&[Opaque, Auto], Auto),
            (&[Opaque, Inherit], Inherit),
            (&[Opaque], Opaque), // DX12 HWND surface 的真实能力；旧代码漏了这项。
        ];
        for (supported, expected) in cases {
            assert_eq!(
                SurfaceComposition::Transparent.alpha_mode(supported).unwrap(),
                *expected,
            );
        }
        assert!(matches!(
            SurfaceComposition::Transparent.alpha_mode(&[]),
            Err(GpuError::NoAlphaMode),
        ));
    }

    /// 拿一台可用的设备。没有适配器的环境（纯容器 / 无 GPU 的 CI）返回 `None` ——
    /// 那种情况**跳过**，但会说明原因，不给「不明不白的绿」。
    fn try_device(label: &str) -> Option<(wgpu::Device, wgpu::Queue)> {
        let instance =
            wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: None,
            force_fallback_adapter: false,
            apply_limit_buckets: false,
        }))
        .ok()?;
        pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some(label),
            required_features: wgpu::Features::empty(),
            required_limits: wgpu::Limits::default(),
            memory_hints: wgpu::MemoryHints::Performance,
            ..Default::default()
        }))
        .ok()
    }

    /// 合成小图：实际走覆盖层 shader、顶点布局与混合，移动后的线不得留在旧位置。
    #[test]
    fn tool_overlay_draws_and_moves_without_dom_or_pixel_readback_in_production() {
        use super::super::overlay::{OverlayPalette, OverlayRenderer};
        let Some((device, queue)) = try_device("test-tool-overlay") else {
            eprintln!("跳过 tool_overlay_draws：本环境没有可用的 wgpu 适配器");
            return;
        };
        let mut overlay = OverlayRenderer::new(&device, wgpu::TextureFormat::Rgba8UnormSrgb);
        let viewport = Viewport { viewport_size: (64.0, 64.0),
            clip_rect: Some(super::super::ClipRect {x:0.0,y:0.0,width:64.0,height:64.0}),
            ..Default::default() };
        let palette = OverlayPalette {
            line: super::super::Srgb8 { r:255,g:255,b:255 },
            halo: super::super::Srgb8 { r:0,g:0,b:0 },
            crop: super::super::Srgb8 { r:0,g:255,b:0 },
            rotate: super::super::Srgb8 { r:255,g:0,b:0 },
        };
        let target = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("overlay-test-target"),
            size: wgpu::Extent3d {width:64,height:64,depth_or_array_layers:1},
            mip_level_count:1, sample_count:1, dimension:wgpu::TextureDimension::D2,
            format:wgpu::TextureFormat::Rgba8UnormSrgb,
            usage:wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC, view_formats:&[],
        });
        let readback = device.create_buffer(&wgpu::BufferDescriptor {
            label:Some("overlay-test-readback"),size:256*64,
            usage:wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,mapped_at_creation:false,
        });
        for (fraction, x) in [(0.5,32),(0.75,48)] {
            overlay.prepare(&queue,&viewport,None,Some(fraction),Some(palette),1.0);
            let view=target.create_view(&Default::default());
            let mut encoder=device.create_command_encoder(&Default::default());
            {
                let mut pass=encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label:Some("overlay-test-pass"),
                    color_attachments:&[Some(wgpu::RenderPassColorAttachment {
                        view:&view,resolve_target:None,depth_slice:None,
                        ops:wgpu::Operations {load:wgpu::LoadOp::Clear(wgpu::Color::BLACK),store:wgpu::StoreOp::Store},
                    })],depth_stencil_attachment:None,timestamp_writes:None,occlusion_query_set:None,multiview_mask:None,
                });
                overlay.draw(&mut pass);
            }
            encoder.copy_texture_to_buffer(target.as_image_copy(), wgpu::TexelCopyBufferInfo {
                buffer:&readback,layout:wgpu::TexelCopyBufferLayout {offset:0,bytes_per_row:Some(256),rows_per_image:Some(64)},
            },wgpu::Extent3d {width:64,height:64,depth_or_array_layers:1});
            queue.submit(Some(encoder.finish()));
            let slice=readback.slice(..);
            let (tx,rx)=std::sync::mpsc::channel();
            slice.map_async(wgpu::MapMode::Read,move |result| {let _=tx.send(result);});
            device.poll(wgpu::PollType::Wait {submission_index:None,timeout:Some(std::time::Duration::from_secs(5))}).unwrap();
            rx.recv().unwrap().unwrap();
            let bytes=slice.get_mapped_range().unwrap();
            let pixel=|x:usize| &bytes[8*256+x*4..8*256+x*4+4];
            assert_eq!(pixel(x),[255,255,255,255],"新位置必须已绘制");
            if x==48 {assert_eq!(pixel(32),[0,0,0,255],"旧线必须被清除");}
            drop(bytes);
            readback.unmap();
        }
    }

    /// 回归（2026-09-19 真机**连续两次** panic）：整套设备资源必须能在任意设备上重建。
    ///
    /// 故障现象是 `create_bind_group` 报
    /// 「Device with 'raybend-spike' label of X doesn't match Device with 'raybend-spike-recovered'」
    /// 然后 **panic 打死渲染线程**（界面照旧响应、图永远冻住）：
    /// 第一次漏的是 bind group layout，补上之后第二次漏的是 uniform buffer。
    ///
    /// 这里守住的不变量是「**资源集合是设备局部的**」：
    /// 以后谁把某项做成 `static`/`OnceLock`、或图省事复用旧设备的那一份，
    /// 就会在第二台设备上当场炸出来。
    #[test]
    fn device_resources_rebuild_on_a_second_device() {
        let Some((device_a, queue_a)) = try_device("test-device-a") else {
            eprintln!("跳过 device_resources_rebuild_on_a_second_device：本环境没有可用的 wgpu 适配器");
            return;
        };
        // 小图即可：验的是资源归属，不是图像内容（6000×4000 光上传就要 1 秒，没必要）
        let image = crate::render::scene::make_test_image(32, 32);
        drop(build_device_resources(
            &device_a,
            &queue_a,
            &image,
            wgpu::TextureFormat::Rgba8UnormSrgb,
            "test",
        ));

        // 旧设备销毁（真机上就是驱动重启，或人点「演练丢失」），换一台设备整套重来
        device_a.destroy();
        let Some((device_b, queue_b)) = try_device("test-device-b") else {
            eprintln!("跳过：本环境只能给出一台适配器");
            return;
        };
        let rebuilt = build_device_resources(
            &device_b,
            &queue_b,
            &image,
            wgpu::TextureFormat::Rgba8UnormSrgb,
            "test",
        );
        // 能走到这里就说明 layout / uniform / sampler / texture / bind group / pipeline
        // **全是新设备的**（否则 wgpu 在 `create_bind_group` 就抛了）。
        assert_eq!(rebuilt.uniform.size(), 144);
        assert_eq!(rebuilt.reference_uniform.size(), 144);
        assert_eq!(rebuilt.develop_uniform.size(), 144);
    }

    /// 设备丢失 → `recover()` → **还能再出图**（编辑器渲染线程靠这条路活着）。
    ///
    /// 两条断言分开看：
    /// * 重建**不 panic** —— `build_device_resources` 一个入口的纪律（上面那条测试的同族）；
    /// * 重建之后**像素还是对的** —— 只重建不验证等于没重建。
    #[test]
    fn device_loss_recovery_still_draws_the_right_pixels() {
        // 2×2、四个角四种颜色：重建之后一眼看出有没有串色/反图
        let mut image = RenderImage::solid(2, 2, [0, 0, 0, 255]);
        let put = |image: &mut RenderImage, x: usize, y: usize, rgba: [u8; 4]| {
            let index = (y * image.width as usize + x) * 4;
            image.pixels[index..index + 4].copy_from_slice(&rgba);
        };
        put(&mut image, 0, 0, [200, 10, 10, 255]);
        put(&mut image, 1, 0, [10, 200, 10, 255]);
        put(&mut image, 0, 1, [10, 10, 200, 255]);
        put(&mut image, 1, 1, [240, 240, 10, 255]);

        let Ok(mut renderer) = OffscreenRenderer::with_image(None, image, "recovery-test") else {
            eprintln!("跳过 device_loss_recovery_still_draws_the_right_pixels：本环境没有可用的 wgpu 适配器");
            return;
        };
        let size = (16u32, 16u32);
        let mut viewport = Viewport {
            image_size: (2, 2),
            viewport_size: (size.0 as f32, size.1 as f32),
            fit_mode: FitMode::Fit,
            ..Default::default()
        };
        viewport.refit(); // Fit 2×2 到 16×16（每块 8×8）
        let before = renderer.render(&viewport, size);
        assert_eq!(before.len(), (size.0 * size.1 * 4) as usize, "先能出图");
        // 图心（8,8）应当落在左上块的中心附近（Fit 居中、每块 8×8）
        let center = rgba(&before, size.0, 4, 4);
        assert!(near(center, [200, 10, 10], 12), "Fit 之后左上块在左上：{center:?}");

        // 演练丢失 → 重建 → 再出图（真机上这就是「驱动重启之后画面自己回来了」）
        renderer.simulate_device_loss();
        renderer.recover().expect("设备重建不该失败");
        let after = renderer.render(&viewport, size);
        assert_eq!(after.len(), before.len(), "重建之后仍然出得了图");
        assert_eq!(after, before, "同样的输入重建之后像素必须一模一样");
    }

    fn geometry_source(width: u32, height: u32) -> crate::develop::working::WorkingReferenceImage {
        let mut pixels = Vec::with_capacity((width * height) as usize);
        for y in 0..height {
            for x in 0..width {
                pixels.push([
                    x as f32 / (width - 1).max(1) as f32,
                    y as f32 / (height - 1).max(1) as f32,
                    (x + y) as f32 / (width + height - 2).max(1) as f32,
                ]);
            }
        }
        crate::develop::working::WorkingReferenceImage::from_working(
            crate::color::working::WorkingImage::from_linear_srgb(width, height, pixels)
                .expect("几何合成源"),
        )
        .expect("几何参考源")
    }

    fn compare_geometry_frame(
        label: &str,
        source: &crate::develop::working::WorkingReferenceImage,
        dimensions: (u32, u32),
        params: &crate::develop::DevelopParams,
        curves: &crate::develop::CurveSet,
        lut: Option<&Arc<crate::develop::lut::LutChain>>,
        areas: Option<&crate::develop::LayerStack>,
        geometry: crate::develop::geometry::EditGeometry,
    ) -> i32 {
        let mut preview = crate::render::working_preview::WorkingPreview::new(source.clone());
        let frame = preview
            .render(0, params, curves, crate::develop::denoise::NrMethod::Fast, None, lut, Some(geometry), areas)
            .expect("几何 GPU 帧");
        assert!(frame.tone.is_some(), "{label} 不得掉出快速路");
        assert_eq!(
            (frame.image.width, frame.image.height),
            dimensions,
            "{label} 源图纹理必须保持源尺寸（几何在最终采样执行）"
        );
        let developed = crate::develop::working::render_working_reference(
            source,
            &crate::develop::working::WorkingTonePlan::new(params, curves),
            &crate::develop::DevelopStages {
                sharpen: frame.sharpen.as_ref(),
                local_tone: frame.local_tone.as_ref().map(|(state, strength)| (state.as_ref(), *strength)),
                lut: lut.map(Arc::as_ref),
                areas,
                ..Default::default()
            },
        )
        .expect("几何前 CPU 显影");
        let (out_w, out_h, flat) =
            crate::develop::geometry::apply_rgb(dimensions, developed.as_view().rgb, geometry)
                .expect("CPU 几何");
        let cpu_image = crate::color::working::WorkingImage::from_flat(out_w, out_h, flat)
            .expect("CPU 几何工作图");
        let cpu: Vec<u8> = cpu_image
            .to_rgb16_flat(&crate::color::icc::srgb_icc().expect("sRGB ICC"))
            .expect("CPU 转 8bit")
            .into_iter()
            .map(|value| ((u32::from(value) + 128) / 257) as u8)
            .collect();

        let mut renderer = OffscreenRenderer::with_image(
            None,
            RenderImage::clone(&frame.image),
            "geometry-test",
        )
        .expect("几何离屏渲染器");
        renderer.set_global_tone(frame.tone.clone());
        renderer.set_creative_lut(frame.gpu_lut.clone());
        if frame.local_tone.is_some() {
            renderer.set_local_tone(frame.local_tone.clone()).expect("几何动态反差资源");
        }
        renderer.set_sharpen(frame.sharpen);
        renderer.set_sampling_geometry(Some(geometry));
        let mut viewport = Viewport {
            image_size: (out_w, out_h),
            viewport_size: (out_w as f32, out_h as f32),
            fit_mode: FitMode::OneToOne,
            ..Default::default()
        };
        viewport.refit();
        let gpu: Vec<u8> = renderer
            .render(&viewport, (out_w, out_h))
            .chunks(4)
            .flat_map(|pixel| [pixel[0], pixel[1], pixel[2]])
            .collect();
        assert_eq!(gpu.len(), cpu.len(), "{label} 输出尺寸与 CPU 不一致");
        let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
            max.max((i32::from(*a) - i32::from(*b)).abs())
        });
        assert!(max <= 2, "{label} CPU/GPU 最大差 {max}");
        max
    }

    #[test]
    fn gpu_geometry_matches_cpu_reference_across_cases_and_stages() {
        use crate::develop::geometry::{CropRect, EditGeometry, largest_centered_rect};
        use crate::develop::{AreaSpec, CurveSet, DevelopParams, LayerStack};
        use crate::develop::lut::{Lut, LutChain};
        if OffscreenRenderer::with_image(
            None,
            RenderImage::solid(1, 1, [0, 0, 0, 255]),
            "geometry-probe",
        )
        .is_err()
        {
            eprintln!("跳过 gpu_geometry_matches_cpu_reference_across_cases_and_stages：本环境没有可用的 wgpu 适配器");
            return;
        }
        let base = DevelopParams::from_values(
            [
                ("exposure".into(), 0.2),
                ("contrast".into(), 12.0),
                ("saturation".into(), 8.0),
            ],
            Some(5200.0),
        )
        .unwrap();
        let mut sharp = base.clone();
        sharp.set("sharpenAmount", 45.0).unwrap();
        sharp.set("sharpenRadius", 35.0).unwrap();
        let curves = CurveSet::identity();
        let mut worst = 0_i32;
        let (width, height) = (16, 12);
        let source = geometry_source(width, height);
        let cases = [
            ("identity", EditGeometry::default()),
            ("居中裁切", EditGeometry {
                rotation: 0.0,
                crop: Some(CropRect { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }),
                crop_ratio: None,
            }),
            ("偏移裁切", EditGeometry {
                rotation: 0.0,
                crop: Some(CropRect { x: 0.2, y: 0.15, width: 0.6, height: 0.7 }),
                crop_ratio: None,
            }),
            ("旋转 90°", EditGeometry { rotation: 90.0, crop: None, crop_ratio: None }),
            ("任意旋转 23°", EditGeometry { rotation: 23.0, crop: None, crop_ratio: None }),
            ("旋转 + 方形裁切", EditGeometry {
                rotation: -17.0,
                crop: Some(largest_centered_rect((width, height), -17.0, 1.0)),
                crop_ratio: None,
            }),
        ];
        for (label, geometry) in cases {
            geometry.validate((width, height)).expect("几何夹具合法");
            for (stage, params) in [("普通", &base), ("锐化", &sharp)] {
                let max = compare_geometry_frame(
                    &format!("{label}/{stage}"),
                    &source,
                    (width, height),
                    params,
                    &curves,
                    None,
                    None,
                    geometry,
                );
                worst = worst.max(max);
            }
        }
        // 竖图与方图：至少覆盖偏移裁切 + 旋转裁切，守住 source_size 不是源宽高比假设。
        for (size, label) in [((12, 16), "竖图"), ((12, 12), "方图")] {
            let geometry_source = geometry_source(size.0, size.1);
            let geometry = EditGeometry {
                rotation: 19.0,
                crop: Some(CropRect { x: 0.15, y: 0.2, width: 0.7, height: 0.6 }),
                crop_ratio: None,
            };
            // 上面 crop 可能超出 19° 旋转后的内接区，按最大内接框兜底。
            let geometry = EditGeometry {
                crop: Some(largest_centered_rect(size, geometry.rotation, 0.9)),
                ..geometry
            };
            geometry.validate(size).expect("竖/方几何夹具合法");
            let max = compare_geometry_frame(
                label,
                &geometry_source,
                size,
                &base,
                &curves,
                None,
                None,
                geometry,
            );
            worst = worst.max(max);
        }
        // 组合：几何 + LUT + area + 动态反差 + 锐化。
        let lut = Arc::new(LutChain::single(Arc::new(
            Lut::parse_cube("LUT_1D_SIZE 2
0.05 0.05 0.05
0.95 0.95 0.95
").unwrap(),
        )));
        let mut area = AreaSpec::full();
        area.params.insert("exposure".into(), 0.25);
        let stack = LayerStack::from_specs(&[area], None, Some(5200.0)).unwrap();
        let mut combined = base.clone();
        combined.set("dynamicContrast", 45.0).unwrap();
        combined.set("sharpenAmount", 35.0).unwrap();
        combined.set("sharpenRadius", 35.0).unwrap();
        let geometry = EditGeometry {
            rotation: -17.0,
            crop: Some(largest_centered_rect((width, height), -17.0, 1.0)),
            crop_ratio: None,
        };
        geometry.validate((width, height)).expect("组合几何夹具合法");
        let max = compare_geometry_frame(
            "组合 LUT+area+local-tone+sharpen",
            &source,
            (width, height),
            &combined,
            &curves,
            Some(&lut),
            Some(&stack),
            geometry,
        );
        worst = worst.max(max);
        eprintln!("几何 CPU/GPU 对照最大像素差：{worst}");
    }

    #[test]
    fn gpu_geometry_fit_and_one_to_one_share_the_same_sampling() {
        use crate::develop::geometry::{CropRect, EditGeometry};
        use crate::develop::{CurveSet, DevelopParams};
        if OffscreenRenderer::with_image(
            None,
            RenderImage::solid(1, 1, [0, 0, 0, 255]),
            "geometry-viewport-probe",
        )
        .is_err()
        {
            eprintln!("跳过 gpu_geometry_fit_and_one_to_one_share_the_same_sampling：本环境没有可用的 wgpu 适配器");
            return;
        }
        let (width, height) = (16, 12);
        let source = geometry_source(width, height);
        let params = DevelopParams::from_values(
            [("exposure".into(), 0.2), ("contrast".into(), 12.0)],
            Some(5200.0),
        )
        .unwrap();
        let curves = CurveSet::identity();
        let geometry = EditGeometry {
            rotation: 0.0,
            crop: Some(CropRect { x: 0.2, y: 0.15, width: 0.6, height: 0.7 }),
            crop_ratio: None,
        };
        let mut preview = crate::render::working_preview::WorkingPreview::new(source.clone());
        let frame = preview
            .render(0, &params, &curves, crate::develop::denoise::NrMethod::Fast, None, None, Some(geometry), None)
            .expect("视口几何帧");
        let (out_w, out_h) = geometry.output_size((width, height));
        assert_eq!((frame.image.width, frame.image.height), (width, height));
        let mut renderer = OffscreenRenderer::with_image(None, RenderImage::clone(&frame.image), "geometry-viewport")
            .expect("视口几何离屏渲染器");
        renderer.set_global_tone(frame.tone.clone());
        renderer.set_sampling_geometry(Some(geometry));
        let mut one = Viewport {
            image_size: (out_w, out_h),
            viewport_size: (out_w as f32, out_h as f32),
            fit_mode: FitMode::OneToOne,
            ..Default::default()
        };
        one.refit();
        let first = renderer.render(&one, (out_w, out_h));
        // Fit 放大两倍：中心点应仍是同一个几何裁切结果（不是未裁切的源图中心）。
        let mut fit = Viewport {
            image_size: (out_w, out_h),
            viewport_size: ((out_w * 2) as f32, (out_h * 2) as f32),
            fit_mode: FitMode::Fit,
            ..Default::default()
        };
        fit.refit();
        let scaled = renderer.render(&fit, (out_w * 2, out_h * 2));
        let center_scaled = rgba(&scaled, out_w * 2, out_w, out_h);
        let center_one = rgba(&first, out_w, out_w / 2, out_h / 2);
        for (channel, (a, b)) in center_one.iter().zip(center_scaled.iter()).enumerate() {
            assert!(
                (*a as i16 - *b as i16).abs() <= 16,
                "Fit 与 1:1 中心几何不一致（channel {channel}）：{a} vs {b}"
            );
        }
        assert_eq!(renderer.render(&one, (out_w, out_h)), first, "切回 1:1 不得改变采样结果");
    }

    /// 取一个像素的 RGBA。
    fn rgba(pixels: &[u8], width: u32, x: u32, y: u32) -> [u8; 4] {
        let index = ((y as usize) * (width as usize) + x as usize) * 4;
        [
            pixels[index],
            pixels[index + 1],
            pixels[index + 2],
            pixels[index + 3],
        ]
    }

    /// 颜色大致相等（容差给重采样留余地）。
    fn near(actual: [u8; 4], expected: [u8; 3], tolerance: u8) -> bool {
        actual[3] > 200
            && (0..3).all(|i| actual[i].abs_diff(expected[i]) <= tolerance)
    }
}
