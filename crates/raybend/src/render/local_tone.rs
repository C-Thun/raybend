//! 动态反差（local tone）的 GPU 资源：CPU 只分析一次，拖动强度只更新 uniform。
//!
//! 五个低分辨率平面共用一张五层 R32Float 数组，避免片元阶段采样纹理绑定数超标。
//! 着色器用 `textureLoad` 手工双线性插值，不依赖 R32Float 可过滤特性。

use crate::develop::local_tone::LocalToneState;
use std::sync::Arc;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct GpuLocalToneStats {
    pub plane_uploads: u64,
    pub uniform_writes: u64,
    pub texture_rebuilds: u64,
}

pub(crate) struct GpuLocalTone {
    texture: wgpu::Texture,
    uniform: wgpu::Buffer,
    source: Option<(Arc<LocalToneState>, f32)>,
    size: (u32, u32),
    stats: GpuLocalToneStats,
}

impl GpuLocalTone {
    pub fn new(device: &wgpu::Device) -> Self {
        let texture = Self::allocate(device, 1, 1);
        let uniform = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("raybend-local-tone-uniform"),
            size: 64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        Self {
            texture,
            uniform,
            source: None,
            size: (1, 1),
            stats: GpuLocalToneStats::default(),
        }
    }

    fn allocate(device: &wgpu::Device, width: u32, height: u32) -> wgpu::Texture {
        device.create_texture(&wgpu::TextureDescriptor {
            label: Some("raybend-local-tone-planes"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 5,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R32Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        })
    }

    /// 更新分析状态 / 强度。返回 `true` 表示纹理尺寸变了，调用方要重建 group(2) 绑定组。
    pub fn set(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        source: Option<(Arc<LocalToneState>, f32)>,
    ) -> Result<bool, String> {
        let Some((state, strength)) = source else {
            if self.source.is_none() {
                return Ok(false);
            }
            self.source = None;
            self.write_uniform(queue, None);
            return Ok(false);
        };
        let strength = if strength.is_finite() { strength.clamp(0.0, 1.0) } else { 0.0 };
        if self.source.as_ref().is_some_and(|(old, old_strength)| {
            Arc::ptr_eq(old, &state) && old_strength.to_bits() == strength.to_bits()
        }) {
            return Ok(false);
        }
        let description = state.gpu_description(strength);
        let dimensions = description.planes.map(|plane| (plane.width, plane.height));
        let (width, height) = dimensions[0];
        if width == 0 || height == 0 || dimensions.iter().any(|size| *size != (width, height)) {
            return Err("动态反差分析平面的尺寸不一致".into());
        }
        let max = device.limits().max_texture_dimension_2d;
        if width > max || height > max {
            return Err(format!("动态反差分析图 {width}×{height} 超过设备上限 {max}"));
        }

        let same_state = self.source.as_ref().is_some_and(|(old, _)| Arc::ptr_eq(old, &state));
        let mut rebuilt = false;
        if !same_state {
            if self.size != (width, height) {
                self.texture = Self::allocate(device, width, height);
                self.size = (width, height);
                self.stats.texture_rebuilds += 1;
                rebuilt = true;
            }
            for (layer, plane) in description.planes.iter().enumerate() {
                let bytes: Vec<u8> = plane.values.iter().flat_map(|value| value.to_ne_bytes()).collect();
                queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &self.texture,
                        mip_level: 0,
                        origin: wgpu::Origin3d { x: 0, y: 0, z: layer as u32 },
                        aspect: wgpu::TextureAspect::All,
                    },
                    &bytes,
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(width * 4),
                        rows_per_image: Some(height),
                    },
                    wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
                );
            }
            self.stats.plane_uploads += 1;
        }
        self.write_uniform(queue, Some(&description.scalars));
        self.source = Some((state, strength));
        Ok(rebuilt)
    }

    fn write_uniform(
        &mut self,
        queue: &wgpu::Queue,
        scalars: Option<&crate::develop::local_tone::LocalToneGpuScalars>,
    ) {
        let mut data = [0.0_f32; 16];
        if let Some(values) = scalars {
            data[..16].copy_from_slice(&[
                values.mid, values.alpha, values.base_limit, values.fine_gain,
                values.coarse_gain, values.fine_limit, values.coarse_limit, 1.0,
                values.min_linear, values.min_ratio, values.max_ratio, 0.0,
                0.0, 0.0, 0.0, 0.0,
            ]);
        }
        let bytes: Vec<u8> = data.iter().flat_map(|value| value.to_ne_bytes()).collect();
        queue.write_buffer(&self.uniform, 0, &bytes);
        self.stats.uniform_writes += 1;
    }

    pub fn source(&self) -> Option<(Arc<LocalToneState>, f32)> {
        self.source.clone()
    }

    pub fn key(&self) -> (usize, u32) {
        self.source.as_ref().map_or((0, 0), |(state, strength)| {
            (Arc::as_ptr(state) as usize, strength.to_bits())
        })
    }

    pub fn texture_view(&self) -> wgpu::TextureView {
        self.texture.create_view(&wgpu::TextureViewDescriptor::default())
    }

    pub fn uniform(&self) -> &wgpu::Buffer {
        &self.uniform
    }

    pub fn take_stats(&mut self) -> GpuLocalToneStats {
        std::mem::take(&mut self.stats)
    }
}
