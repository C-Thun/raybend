//! Prepared area resources sharing the tone bind group. No second render pass.
use crate::develop::PointWeightConfig;
use crate::develop::pipeline::{GpuAreaDescription, GpuAreaLayer};
use std::sync::Arc;
use wgpu::util::DeviceExt;

pub(crate) const MAX_AREA_LAYERS: usize = crate::develop::areas::MAX_AREAS + 1;
const TABLE_LEN: u32 = 4097;
const VECTORS_PER_LAYER: usize = 7;
const UNIFORM_BYTES: usize = 16 + MAX_AREA_LAYERS * VECTORS_PER_LAYER * 16;

pub(crate) struct AreaResources {
    uniform: wgpu::Buffer,
    linear: wgpu::Texture,
    display: wgpu::Texture,
    baseline: wgpu::Texture,
    extended_linear: wgpu::Texture,
    extended_display: wgpu::Texture,
    source: Option<Arc<GpuAreaDescription>>,
}

impl AreaResources {
    pub fn new(device: &wgpu::Device) -> Self {
        let uniform = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("raybend-area-uniform"),
            contents: &vec![0; UNIFORM_BYTES],
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        });
        Self {
            uniform,
            linear: table_texture(device, "raybend-area-linear"),
            display: table_texture(device, "raybend-area-display"),
            baseline: table_texture(device, "raybend-area-baseline"),
            extended_linear: table_texture(device, "raybend-area-linear-extended"),
            extended_display: table_texture(device, "raybend-area-display-extended"),
            source: None,
        }
    }

    pub fn set(
        &mut self,
        queue: &wgpu::Queue,
        source: Option<Arc<GpuAreaDescription>>,
    ) {
        if match (&self.source, &source) {
            (None, None) => true,
            (Some(old), Some(new)) => Arc::ptr_eq(old, new),
            _ => false,
        } {
            return;
        }
        let mut bytes = vec![0_u8; UNIFORM_BYTES];
        if let Some(description) = source.as_deref() {
            put_f32(&mut bytes, 0, description.layers.len() as f32);
            put_f32(&mut bytes, 4, description.default_index as f32);
            // 只重写内容变了的层：拖动一个滑杆时绝大多数控制点层完全没变，
            // 每帧重传全部层 = 十余 MB 的无用上传。未写过的切片不会被采样（标志位为 0）。
            for (index, layer) in description.layers.iter().enumerate() {
                let unchanged = self
                    .source
                    .as_deref()
                    .and_then(|old| old.layers.get(index))
                    .is_some_and(|old| Arc::ptr_eq(old, layer) || old == layer);
                if !unchanged {
                    write_layer(queue, self, index, layer);
                }
                write_uniform(&mut bytes, index, layer);
            }
        }
        queue.write_buffer(&self.uniform, 0, &bytes);
        self.source = source;
    }

    pub fn bind_group(
        &self,
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        tone: &super::color_transform::TransformResources,
        local: &super::local_tone::GpuLocalTone,
    ) -> wgpu::BindGroup {
        let linear = self.linear.create_view(&Default::default());
        let display = self.display.create_view(&Default::default());
        let baseline = self.baseline.create_view(&Default::default());
        let extended_linear = self.extended_linear.create_view(&Default::default());
        let extended_display = self.extended_display.create_view(&Default::default());
        let local_planes = local.texture_view();
        let tone_texture = tone.texture.create_view(&Default::default());
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("raybend-tone-area-bind-group"),
            layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: tone.uniform.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&tone_texture) },
                wgpu::BindGroupEntry { binding: 2, resource: self.uniform.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(&linear) },
                wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::TextureView(&display) },
                wgpu::BindGroupEntry { binding: 5, resource: wgpu::BindingResource::TextureView(&baseline) },
                wgpu::BindGroupEntry { binding: 6, resource: wgpu::BindingResource::TextureView(&extended_linear) },
                wgpu::BindGroupEntry { binding: 7, resource: wgpu::BindingResource::TextureView(&extended_display) },
                wgpu::BindGroupEntry { binding: 8, resource: wgpu::BindingResource::TextureView(&local_planes) },
                wgpu::BindGroupEntry { binding: 9, resource: local.uniform().as_entire_binding() },
            ],
        })
    }
}

pub(crate) fn layout(device: &wgpu::Device) -> wgpu::BindGroupLayout {
    let mut entries = vec![
        wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: 1,
            visibility: wgpu::ShaderStages::FRAGMENT,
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
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        },
    ];
    for binding in 3..=7 {
        entries.push(wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: false },
                view_dimension: wgpu::TextureViewDimension::D2Array,
                multisampled: false,
            },
            count: None,
        });
    }
    entries.push(wgpu::BindGroupLayoutEntry {
        binding: 8,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable: false },
            view_dimension: wgpu::TextureViewDimension::D2Array,
            multisampled: false,
        },
        count: None,
    });
    entries.push(wgpu::BindGroupLayoutEntry {
        binding: 9,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Uniform,
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    });
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("raybend-tone-area-layout"),
        entries: &entries,
    })
}

fn table_texture(device: &wgpu::Device, label: &str) -> wgpu::Texture {
    device.create_texture(&wgpu::TextureDescriptor {
        label: Some(label),
        size: wgpu::Extent3d {
            width: TABLE_LEN,
            height: 1,
            depth_or_array_layers: MAX_AREA_LAYERS as u32,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba32Float,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    })
}

fn write_layer(queue: &wgpu::Queue, resources: &AreaResources, index: usize, layer: &GpuAreaLayer) {
    write_table(queue, &resources.linear, index, layer.linear.as_ref());
    write_table(queue, &resources.display, index, layer.display.as_ref());
    write_table(queue, &resources.baseline, index, layer.baseline.as_ref());
    write_table(queue, &resources.extended_linear, index, layer.extended_linear.as_ref());
    write_table(queue, &resources.extended_display, index, layer.extended_display_table.as_ref());
}

fn write_table(
    queue: &wgpu::Queue,
    texture: &wgpu::Texture,
    layer: usize,
    table: Option<&[Vec<f32>; 3]>,
) {
    let Some(table) = table else {
        // 这一层没有这类表：着色器按标志位早退，切片内容永远不会被采样。
        return;
    };
    let mut bytes = Vec::with_capacity((TABLE_LEN * 16) as usize);
    for x in 0..TABLE_LEN as usize {
        let rgb = [table[0][x], table[1][x], table[2][x]];
        for value in [rgb[0], rgb[1], rgb[2], 1.0] {
            bytes.extend_from_slice(&value.to_ne_bytes());
        }
    }
    queue.write_texture(
        wgpu::TexelCopyTextureInfo {
            texture,
            mip_level: 0,
            origin: wgpu::Origin3d { x: 0, y: 0, z: layer as u32 },
            aspect: wgpu::TextureAspect::All,
        },
        &bytes,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(TABLE_LEN * 16),
            rows_per_image: Some(1),
        },
        wgpu::Extent3d { width: TABLE_LEN, height: 1, depth_or_array_layers: 1 },
    );
}

fn write_uniform(bytes: &mut [u8], index: usize, layer: &GpuAreaLayer) {
    let base = 16 + index * VECTORS_PER_LAYER * 16;
    let (kind, seed) = layer
        .seed
        .map_or((0.0, [0.0; 3]), |seed| (1.0, seed));
    for (offset, value) in [
        kind,
        layer.opacity,
        flag(layer.is_default),
        flag(layer.extended_display),
    ].into_iter().enumerate() {
        put_f32(bytes, base + offset * 4, value);
    }
    for (offset, value) in [
        flag(layer.linear.is_some()),
        flag(layer.display.is_some()),
        flag(layer.baseline.is_some()),
        flag(layer.chroma.is_some()),
    ].into_iter().enumerate() {
        put_f32(bytes, base + 16 + offset * 4, value);
    }
    let (saturation, vibrance) = layer.chroma.unwrap_or((0.0, 0.0));
    put_f32(bytes, base + 32, saturation);
    put_f32(bytes, base + 36, vibrance);
    // z / w = 两个插值位置（CPU 算好）；着色器不再自己推容差位置。
    put_f32(bytes, base + 40, layer.core_position);
    put_f32(bytes, base + 44, layer.end_position);
    for (offset, value) in seed.into_iter().enumerate() {
        put_f32(bytes, base + 48 + offset * 4, value);
    }
    write_weight(bytes, base + 64, &layer.weight);
    for (channel, gain) in layer.gains.into_iter().enumerate() {
        put_f32(bytes, base + 96 + channel * 4, gain);
    }
    put_f32(bytes, base + 108, flag(layer.local_tone));
}

fn write_weight(bytes: &mut [u8], offset: usize, config: &PointWeightConfig) {
    for (index, value) in [
        config.luma_core[0], config.luma_core[1], config.luma_end[0], config.luma_end[1],
        config.chroma_core[0], config.chroma_core[1], config.chroma_end[0], config.chroma_end[1],
    ].into_iter().enumerate() {
        put_f32(bytes, offset + index * 4, value);
    }
}

fn flag(value: bool) -> f32 {
    if value { 1.0 } else { 0.0 }
}

fn put_f32(bytes: &mut [u8], offset: usize, value: f32) {
    bytes[offset..offset + 4].copy_from_slice(&value.to_ne_bytes());
}
