//! **锐化上 GPU**（第四轮排查 M7）。
//!
//! 锐化必须在**显示编码域**做（`develop/sharpen.rs` 的模块头写明原因：人眼看到的是
//! 编码之后的差），而快速路里显示编码发生在片元着色器里。所以锐化激活时多走一趟离屏路线：
//!
//! 1. **离屏渲染**：完整 `adjust_global`（影调 + area + 创意 LUT）按**图像分辨率**
//!    写进 `source`（线性 Rec.2020，RGBA16F）—— 用 `spike.wgsl::fs_develop`，不做 `screen_color`。
//! 2. **compute 一趟**：编码 → 亮度的横向箱式模糊 → `blurred`（R32F，0..255 单位）。
//! 3. **compute 一趟**：纵向模糊 + 加回细节 + 软限幅 → 解码 → 写回 `output`（线性 Rec.2020）。
//! 4. **视口那一趟**：采样 `output`，影调关掉、`gpu_lut = None`（LUT 已经烘进像素），
//!    照旧做视口变换与 `screen_color`。
//!
//! 数学与 CPU 的 `sharpen_display` **同一套**（`added_detail` / `soft_saturate` 同一份公式，
//! 亮度同一组 Rec.709 权重，半径同样 `round().clamp(1, 8)`，边缘同样夹取后按实际像素数平均）。
//! 不激活锐化时**完全不走**这条路，逐位不变。
//!
//! **显存**：三张图像分辨率的纹理（source 8 + blurred 4 + output 8 = 20 字节/像素，
//! 24MP 约 480 MB），只在锐化激活时分配。分配失败由调用方降级为不锐化（D9），这里不 panic。

use crate::develop::sharpen::SharpenPlan;
use std::sync::Arc;
use wgpu::util::DeviceExt;

/// 着色器里的 `DETAIL_LIMIT`（与 `develop/sharpen.rs` 同一个数）。
const DETAIL_LIMIT: f32 = 16.0;
/// `GAIN_MAX`（与 `develop/sharpen.rs` 同一个数）。
const GAIN_MAX: f32 = 1.5;

const SHADER: &str = include_str!("sharpen.wgsl");

/// 一套与设备绑定的锐化资源（设备丢失时整体重建）。
pub struct GpuSharpen {
    /// 两趟各有一套 layout：同一个 `blurred` 纹理在一趟里是**写**、另一趟里是**读**，
    /// 同一个 dispatch 内不能既采样又写（wgpu 会报 conflicting usages）。
    horizontal_layout: wgpu::BindGroupLayout,
    finish_layout: wgpu::BindGroupLayout,
    horizontal: wgpu::ComputePipeline,
    finish: wgpu::ComputePipeline,
    uniform: wgpu::Buffer,
    /// 图像分辨率的中间结果（横向模糊后的亮度，0..255）。
    blurred: Option<wgpu::Texture>,
    /// 显影结果（线性 Rec.2020）与锐化结果（线性 Rec.2020）。
    source: Option<wgpu::Texture>,
    output: Option<wgpu::Texture>,
    horizontal_group: Option<wgpu::BindGroup>,
    finish_group: Option<wgpu::BindGroup>,
    size: (u32, u32),
}

impl GpuSharpen {
    #[must_use]
    pub fn new(device: &wgpu::Device) -> Self {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("raybend-sharpen"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let uniform_entry = wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        };
        let sampled = |binding: u32| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: false },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        };
        let storage = |binding: u32, format: wgpu::TextureFormat| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::StorageTexture {
                access: wgpu::StorageTextureAccess::WriteOnly,
                format,
                view_dimension: wgpu::TextureViewDimension::D2,
            },
            count: None,
        };
        // ① 横向：读 source，写 blurred。
        let horizontal_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("raybend-sharpen-horizontal-layout"),
            entries: &[
                uniform_entry,
                sampled(1),
                storage(3, wgpu::TextureFormat::R32Float),
            ],
        });
        // ② 纵向 + 加回细节：读 source 与 blurred，写 output。
        let finish_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("raybend-sharpen-finish-layout"),
            entries: &[
                uniform_entry,
                sampled(1),
                sampled(2),
                storage(4, wgpu::TextureFormat::Rgba16Float),
            ],
        });
        let make = |entry: &str, layout: &wgpu::BindGroupLayout| {
            let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("raybend-sharpen-pipeline-layout"),
                bind_group_layouts: &[Some(layout)],
                immediate_size: 0,
            });
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(entry),
                layout: Some(&pipeline_layout),
                module: &module,
                entry_point: Some(entry),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                cache: None,
            })
        };
        Self {
            horizontal: make("horizontal", &horizontal_layout),
            finish: make("finish", &finish_layout),
            horizontal_layout,
            finish_layout,
            uniform: device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("raybend-sharpen-uniform"),
                contents: &[0_u8; 16],
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            }),
            blurred: None,
            source: None,
            output: None,
            horizontal_group: None,
            finish_group: None,
            size: (0, 0),
        }
    }

    /// 按图像尺寸（重新）分配三张纹理。**分配失败返回 `Err`，调用方降级为不锐化。**
    /// 返回 `true` 表示纹理与绑定组真的重建过，调用方必须作废旧像素缓存。
    ///
    /// # Errors
    /// 尺寸为零 / 超过设备上限 / 显存不足。
    pub fn resize(&mut self, device: &wgpu::Device, width: u32, height: u32) -> Result<bool, String> {
        if width == 0 || height == 0 {
            return Err("锐化目标尺寸为零".into());
        }
        // 超过设备上限时 wgpu 的 `create_texture` 会直接触发校验 panic ——
        // 这里是「显存/设备受限」的兜底口，必须返回 `Err` 让调用方降级（崔总 2026-12-09）。
        let max = device.limits().max_texture_dimension_2d;
        if width > max || height > max {
            return Err(format!("图像尺寸 {width}×{height} 超过设备上限 {max}"));
        }
        if self.size == (width, height) && self.source.is_some() {
            return Ok(false);
        }
        let extent = wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        };
        let texture = |label: &str, format: wgpu::TextureFormat, extra: wgpu::TextureUsages| {
            device.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: extent,
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::STORAGE_BINDING
                    | extra,
                view_formats: &[],
            })
        };
        self.source = Some(texture(
            "raybend-sharpen-source",
            wgpu::TextureFormat::Rgba16Float,
            // COPY_DST 只给测试填数据用；生产路径由离屏渲染写它。
            wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_DST,
        ));
        self.blurred = Some(texture(
            "raybend-sharpen-blurred",
            wgpu::TextureFormat::R32Float,
            wgpu::TextureUsages::empty(),
        ));
        self.output = Some(texture(
            "raybend-sharpen-output",
            wgpu::TextureFormat::Rgba16Float,
            // COPY_SRC 只给测试读回用。
            wgpu::TextureUsages::COPY_SRC,
        ));
        self.size = (width, height);
        self.rebuild_bind_groups(device);
        Ok(true)
    }

    /// 三张纹理与两趟 compute 的绑定组都就位。
    #[must_use]
    pub fn is_ready(&self) -> bool {
        self.source.is_some()
            && self.blurred.is_some()
            && self.output.is_some()
            && self.horizontal_group.is_some()
            && self.finish_group.is_some()
    }

    /// 显影那一趟的渲染目标（`fs_develop` 写它）。
    #[must_use]
    pub fn source_view(&self) -> Option<wgpu::TextureView> {
        self.source
            .as_ref()
            .map(|texture| texture.create_view(&wgpu::TextureViewDescriptor::default()))
    }

    /// 锐化结果（视口那一趟采样它）。
    #[must_use]
    pub fn output_texture(&self) -> Option<&wgpu::Texture> {
        self.output.as_ref()
    }

    /// 纹理变化时重建一次绑定组；`run` 只更新 uniform，不再创建 texture view / bind group。
    fn rebuild_bind_groups(&mut self, device: &wgpu::Device) {
        let (Some(source), Some(blurred), Some(output)) = (&self.source, &self.blurred, &self.output)
        else {
            self.horizontal_group = None;
            self.finish_group = None;
            return;
        };
        let source_view = source.create_view(&wgpu::TextureViewDescriptor::default());
        let blurred_view = blurred.create_view(&wgpu::TextureViewDescriptor::default());
        let output_view = output.create_view(&wgpu::TextureViewDescriptor::default());
        self.horizontal_group = Some(device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("raybend-sharpen-horizontal-bind-group"),
            layout: &self.horizontal_layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: self.uniform.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&source_view) },
                wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(&blurred_view) },
            ],
        }));
        self.finish_group = Some(device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("raybend-sharpen-finish-bind-group"),
            layout: &self.finish_layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: self.uniform.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&source_view) },
                wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(&blurred_view) },
                wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::TextureView(&output_view) },
            ],
        }));
    }

    /// 两趟 compute：横向模糊 → 纵向模糊 + 加回细节。
    pub fn run(
        &self,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        plan: &SharpenPlan,
    ) {
        if !self.is_ready() {
            return;
        }
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let radius = plan.radius.round().clamp(1.0, 8.0) as u32;
        let gain = plan.amount.clamp(0.0, 1.0) * GAIN_MAX;
        let mut data = [0_u8; 16];
        data[..4].copy_from_slice(&(self.size.0 as f32).to_ne_bytes());
        data[4..8].copy_from_slice(&(self.size.1 as f32).to_ne_bytes());
        data[8..12].copy_from_slice(&radius.to_le_bytes());
        data[12..16].copy_from_slice(&gain.to_ne_bytes());
        queue.write_buffer(&self.uniform, 0, &data);
        let _ = DETAIL_LIMIT; // 常量在着色器里；这里留一份给读代码的人对账。

        let horizontal_group = self.horizontal_group.as_ref().expect("ready horizontal group");
        let finish_group = self.finish_group.as_ref().expect("ready finish group");
        let (groups_x, groups_y) = (self.size.0.div_ceil(8), self.size.1.div_ceil(8));
        let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("raybend-sharpen"),
            timestamp_writes: None,
        });
        pass.set_bind_group(0, horizontal_group, &[]);
        pass.set_pipeline(&self.horizontal);
        pass.dispatch_workgroups(groups_x, groups_y, 1);
        pass.set_bind_group(0, finish_group, &[]);
        pass.set_pipeline(&self.finish);
        pass.dispatch_workgroups(groups_x, groups_y, 1);
    }

    /// 设备丢失时把纹理清掉（`GpuSharpen::new` 会重建一整套）。
    pub fn reset(&mut self) {
        self.source = None;
        self.blurred = None;
        self.output = None;
        self.horizontal_group = None;
        self.finish_group = None;
        self.size = (0, 0);
    }
}

/// 测试用：把一张线性 Rec.2020 的图写进 `source`（生产路径由离屏渲染写）。
pub fn fill_source_for_test(
    sharpen: &GpuSharpen,
    queue: &wgpu::Queue,
    width: u32,
    height: u32,
    rgb: &[f32],
) {
    let Some(source) = &sharpen.source else { return };
    let mut bytes = Vec::with_capacity((width * height * 16) as usize);
    for pixel in rgb.as_chunks::<3>().0 {
        for value in [pixel[0], pixel[1], pixel[2], 1.0] {
            bytes.extend_from_slice(&half::f16::from_f32(value).to_bits().to_le_bytes());
        }
    }
    queue.write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: source,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &bytes,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(width * 8),
            rows_per_image: Some(height),
        },
        wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
    );
}

/// 测试用：把 `output` 读回 f32（线性 Rec.2020）。
pub fn read_output_for_test(
    sharpen: &GpuSharpen,
    device: &wgpu::Device,
    queue: &wgpu::Queue,
) -> Option<Vec<f32>> {
    let output = sharpen.output.as_ref()?;
    let (width, height) = sharpen.size;
    // 回读的行跨距必须对齐到 256 字节。
    let unpadded = u64::from(width) * 8;
    let padded = unpadded.div_ceil(256) * 256;
    let buffer = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("sharpen-readback"),
        size: padded * u64::from(height),
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let mut encoder = device.create_command_encoder(&Default::default());
    encoder.copy_texture_to_buffer(
        output.as_image_copy(),
        wgpu::TexelCopyBufferInfo {
            buffer: &buffer,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(u32::try_from(padded).ok()?),
                rows_per_image: Some(height),
            },
        },
        wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
    );
    let submission = queue.submit(Some(encoder.finish()));
    let slice = buffer.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |result| { let _ = tx.send(result); });
    device.poll(wgpu::PollType::Wait { submission_index: Some(submission), timeout: Some(std::time::Duration::from_secs(10)) }).ok()?;
    rx.recv_timeout(std::time::Duration::from_secs(2)).ok()?.ok()?;
    let mapped = slice.get_mapped_range().ok()?;
    let mut rgb = Vec::with_capacity((width * height * 3) as usize);
    for y in 0..height as usize {
        for x in 0..width as usize {
            let base = y * padded as usize + x * 8;
            for channel in 0..3 {
                let at = base + channel * 2;
                rgb.push(half::f16::from_bits(u16::from_le_bytes([mapped[at], mapped[at + 1]])).to_f32());
            }
        }
    }
    drop(mapped);
    buffer.unmap();
    Some(rgb)
}

/// `SharpenPlan` 是否值得为它分配那三张纹理（恒等 / NaN 一律不算）。
#[must_use]
pub fn wants_gpu(plan: &SharpenPlan) -> bool {
    !plan.is_identity() && plan.radius.is_finite()
}

/// 锐化计划在两处都要用，包一层免得 `Arc` 满天飞。
pub type SharedPlan = Arc<SharpenPlan>;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::develop::sharpen::sharpen_display;

    fn device() -> (wgpu::Device, wgpu::Queue) {
        let instance =
            wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: None,
            force_fallback_adapter: true,
            apply_limit_buckets: false,
        }))
        .expect("wgpu adapter");
        pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("sharpen-test"),
            required_features: wgpu::Features::empty(),
            required_limits: wgpu::Limits::default(),
            memory_hints: wgpu::MemoryHints::Performance,
            ..Default::default()
        }))
        .expect("device")
    }

    /// 显影那一趟的逆运算：线性 Rec.2020 → 显示编码值（测试里当输入用）。
    fn to_encoded(c: [f32; 3]) -> [f32; 3] {
        let from_rec2020 = |v: [f32; 3]| {
            [
                1.660491 * v[0] - 0.5876411 * v[1] - 0.07284986 * v[2],
                -0.1245505 * v[0] + 1.1328999 * v[1] - 0.00834942 * v[2],
                -0.01815076 * v[0] - 0.1005789 * v[1] + 1.1187297 * v[2],
            ]
        };
        let encode = |value: f32| {
            let v = value.abs();
            if v <= 0.0031308 { value * 12.92 } else { value.signum() * (1.055 * v.powf(1.0 / 2.4) - 0.055) }
        };
        from_rec2020(c).map(encode)
    }

    /// 显示编码值 → 线性 Rec.2020（CPU 侧与 GPU 侧的公共中间口径）。
    fn to_working(c: [f32; 3]) -> [f32; 3] {
        let decode = |value: f32| {
            let v = value.abs();
            if v <= 0.04045 { value / 12.92 } else { value.signum() * ((v + 0.055) / 1.055).powf(2.4) }
        };
        let l = c.map(decode);
        [
            0.627404 * l[0] + 0.329282 * l[1] + 0.0433136 * l[2],
            0.069097 * l[0] + 0.91954 * l[1] + 0.0113612 * l[2],
            0.0163916 * l[0] + 0.0880132 * l[1] + 0.895595 * l[2],
        ]
    }

    #[test]
    fn identity_and_non_finite_plans_never_want_the_gpu() {
        assert!(!wants_gpu(&SharpenPlan { amount: 0.0, radius: 1.0 }));
        assert!(!wants_gpu(&SharpenPlan { amount: f32::NAN, radius: 1.0 }));
        assert!(!wants_gpu(&SharpenPlan { amount: 0.5, radius: f32::NAN }));
        assert!(wants_gpu(&SharpenPlan { amount: 0.5, radius: 2.0 }));
    }

    #[test]
    fn resize_rejects_zero_and_is_idempotent() {
        let (device, _queue) = device();
        let mut sharpen = GpuSharpen::new(&device);
        assert!(sharpen.resize(&device, 0, 4).is_err(), "零尺寸要报错而不是 panic");
        let max = device.limits().max_texture_dimension_2d;
        assert!(
            sharpen.resize(&device, max.saturating_add(1), 4).is_err(),
            "超过设备上限要返回 Err 让调用方降级，不能交给 wgpu 校验 panic"
        );
        sharpen.resize(&device, 8, 6).expect("分配");
        let first = sharpen.source.is_some();
        sharpen.resize(&device, 8, 6).expect("同尺寸不重分配");
        assert!(first && sharpen.source.is_some(), "同尺寸保留已分配的纹理");
        sharpen.reset();
        assert!(sharpen.source.is_none(), "设备丢失后要整体丢弃");
    }

    /// M7 的核心验收：GPU 两趟 compute 与 CPU 的 `sharpen_display` **逐点对照**。
    #[test]
    #[ignore = "explicit headless GPU shader/transfer smoke; needs a wgpu adapter"]
    fn gpu_sharpen_matches_the_cpu_operator() {
        let (device, queue) = device();
        let mut sharpen = GpuSharpen::new(&device);
        let (w, h) = (61_u32, 47_u32);
        sharpen.resize(&device, w, h).expect("分配");
        // 一张有纹理的显示编码图（平滑渐变 + 棋盘格细节，锐化才有东西可放大）。
        let mut encoded = Vec::with_capacity((w * h * 3) as usize);
        for y in 0..h {
            for x in 0..w {
                let base = 0.2 + (x as f32 / w as f32) * 0.5;
                let checker = if (x / 3 + y / 3) % 2 == 0 { 0.12 } else { -0.12 };
                for channel in 0..3 {
                    encoded.push((base + checker + channel as f32 * 0.05).clamp(0.0, 1.0));
                }
            }
        }
        let mut cpu = encoded.clone();
        for (amount, radius) in [(0.6_f32, 1.0_f32), (1.0, 4.0), (0.3, 2.5)] {
            let plan = SharpenPlan { amount, radius };
            let mut expected = encoded.clone();
            sharpen_display(&mut expected, w, h, &plan);
            let _ = &mut cpu;
            let working: Vec<f32> = encoded
                .as_chunks::<3>()
                .0
                .iter()
                .flat_map(|pixel| to_working([pixel[0], pixel[1], pixel[2]]))
                .collect();
            fill_source_for_test(&sharpen, &queue, w, h, &working);
            let mut encoder = device.create_command_encoder(&Default::default());
            sharpen.run(&queue, &mut encoder, &plan);
            queue.submit(Some(encoder.finish()));
            let actual_working = read_output_for_test(&sharpen, &device, &queue).expect("读回");
            let actual: Vec<f32> = actual_working
                .as_chunks::<3>()
                .0
                .iter()
                .flat_map(|pixel| to_encoded([pixel[0], pixel[1], pixel[2]]))
                .collect();
            let max = actual
                .iter()
                .zip(expected.iter())
                .map(|(a, b)| (a - b).abs())
                .fold(0.0_f32, f32::max);
            eprintln!("amount={amount} radius={radius}：CPU/GPU 最大差 {max}（{:.2}/255）", f64::from(max) * 255.0);
            assert!(max <= 1.0 / 255.0, "锐化 CPU/GPU 最大差 {max}（amount={amount} radius={radius}）");
        }
    }
}
