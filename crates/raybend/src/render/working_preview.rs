//! V2 live preparation. Global adjustments update only small GPU data. Expensive
//! spatial recipes reuse the shared float reference path, never a per-frame ICC.
use super::RenderImage;
use crate::develop::working::{GpuToneDescription, WorkingReferenceImage, WorkingTonePlan};
use crate::develop::local_tone::{LocalToneOpts, LocalToneState};
use crate::develop::pipeline::Resolved;
use crate::develop::sample::RgbView;
use crate::develop::{CurveSet, DevelopParams, DevelopPlans, DevelopStages};
use crate::develop::{
    denoise::NrMethod,
    geometry::EditGeometry,
    lens::{LensCorrection, LensMap},
    lut::LutChain,
};
use std::sync::Arc;

pub struct PreparedWorkingFrame {
    pub image: Arc<RenderImage>,
    pub tone: Option<Arc<GpuToneDescription>>,
    /// **快速路里由着色器套的创意 LUT**。
    ///
    /// `None` = 这张图的像素里没有待套的 LUT：要么没选，要么慢速路已在 CPU 烘焙过。
    /// 渲染线程照着它 `set_creative_lut`，不要拿「当前选中的 LUT」代替 —— 帧与选择可能差一拍。
    pub gpu_lut: Option<Arc<LutChain>>,
    /// **交给渲染线程的锐化计划**（第四轮排查 M7）。
    ///
    /// `Some` = 锐化在 GPU 离屏那一趟做（`render::sharpen_gpu`），显影线程不烘；
    /// `None` = 不锐化。渲染线程显存不足时降级（按不锐化出）并提示。
    pub sharpen: Option<crate::develop::sharpen::SharpenPlan>,
    /// 动态反差的分析状态与强度；`Some` = 尚未烘焙，交给 GPU apply。
    pub local_tone: Option<(Arc<LocalToneState>, f32)>,
}

/// 交互管线的内部工作计数（只供测试与探针，不进产品状态 / IPC）。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct WorkingPreviewStats {
    pub tone_rebuilds: u64,
    pub local_analysis: u64,
    pub local_cpu_renders: u64,
    pub neutral_rebuilds: u64,
}

#[derive(Clone, PartialEq)]
struct ToneCacheKey {
    resolved: Resolved,
    curves: CurveSet,
    areas: Option<crate::develop::LayerStack>,
    has_lut: bool,
    local_tone_active: bool,
}

#[derive(Clone, PartialEq)]
struct NeutralCacheKey {
    lens: LensCorrection,
    denoise: crate::develop::denoise::DenoisePlan,
    method: NrMethod,
    backend: crate::develop::denoise::DenoiseBackend,
}

struct TierCache {
    source: Arc<WorkingReferenceImage>,
    neutral: Option<(NeutralCacheKey, Arc<WorkingReferenceImage>, Arc<RenderImage>)>,
    tone: Option<(ToneCacheKey, Arc<crate::develop::working::GpuToneDescription>)>,
    /// 动态反差的**分析图**（长边 1/4）—— 只依赖照片，参数变了不用重缩。
    analysis: Option<Arc<WorkingReferenceImage>>,
    /// 动态反差的**分析结果** + 它是用哪组线性链参数算出来的（`Resolved::chain_key`）。
    ///
    /// 分析与**强度无关**（`local_tone.rs` 的模块头就是这么写的），所以拖强度杆不该重算；
    /// 拖曝光 / 白平衡 / 反差才重算一次（第四轮排查 M4）。
    local_tone: Option<([f32; 6], Arc<LocalToneState>)>,
}
pub struct WorkingPreview {
    /// **快速档降噪用哪套实现**（第四轮排查；只有调试面板会改成 `Wavelet`）。
    denoise_backend: crate::develop::denoise::DenoiseBackend,
    stats: WorkingPreviewStats,
    full: TierCache,
    preview: Option<(u32, TierCache)>,
    reference: Option<(
        (u32, LensCorrection, Option<EditGeometry>),
        u64,
        Arc<RenderImage>,
    )>,
}

impl WorkingPreview {
    pub fn new(source: WorkingReferenceImage) -> Self {
        Self::from_shared(Arc::new(source))
    }
    pub fn from_shared(source: Arc<WorkingReferenceImage>) -> Self {
        Self {
            denoise_backend: crate::develop::denoise::DenoiseBackend::default(),
            stats: WorkingPreviewStats::default(),
            full: TierCache {
                source,
                neutral: None,
                tone: None,
                analysis: None,
                local_tone: None,
            },
            preview: None,
            reference: None,
        }
    }
    /// **切换快速档降噪的实现**（第四轮排查的对比开关）。
    ///
    /// neutral 源是「镜头 + 降噪」烘出来的，换了实现就得重算，所以两个档一起丢。
    /// 相同值调用是空操作（拖动时每帧都会调）。
    pub fn set_denoise_backend(&mut self, backend: crate::develop::denoise::DenoiseBackend) {
        if self.denoise_backend == backend {
            return;
        }
        self.denoise_backend = backend;
        self.full.neutral = None;
        if let Some((_, tier)) = self.preview.as_mut() {
            tier.neutral = None;
        }
    }

    /// 当前给 neutral 源用的降噪实现。
    #[must_use]
    pub fn denoise_backend(&self) -> crate::develop::denoise::DenoiseBackend {
        self.denoise_backend
    }

    #[must_use]
    pub fn stats(&self) -> WorkingPreviewStats {
        self.stats
    }

    pub fn reset_stats(&mut self) {
        self.stats = WorkingPreviewStats::default();
    }

    pub fn tier_source(&mut self, edge: u32) -> Arc<WorkingReferenceImage> {
        self.prepare_tier(edge);
        Arc::clone(if edge == 0 {
            &self.full.source
        } else {
            &self.preview.as_ref().expect("prepared").1.source
        })
    }
    fn prepare_tier(&mut self, edge: u32) {
        if edge > 0 && self.preview.as_ref().is_none_or(|(old, _)| *old != edge) {
            self.preview = Some((
                edge,
                TierCache {
                    source: Arc::new(self.full.source.downscaled_to(edge)),
                    neutral: None,
                    tone: None,
                    analysis: None,
                    local_tone: None,
                },
            ));
        }
    }
    pub fn dimensions(&self) -> (u32, u32) {
        (self.full.source.width, self.full.source.height)
    }

    pub fn render(
        &mut self,
        edge: u32,
        params: &DevelopParams,
        curves: &CurveSet,
        nr_method: NrMethod,
        lens: Option<&LensCorrection>,
        lut: Option<&Arc<LutChain>>,
        geometry: Option<EditGeometry>,
        areas: Option<&crate::develop::LayerStack>,
    ) -> crate::Result<PreparedWorkingFrame> {
        self.render_cancellable(
            edge, params, curves, nr_method, lens, lut, geometry, areas, None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_cancellable(
        &mut self,
        edge: u32,
        params: &DevelopParams,
        curves: &CurveSet,
        nr_method: NrMethod,
        lens: Option<&LensCorrection>,
        lut: Option<&Arc<LutChain>>,
        geometry: Option<EditGeometry>,
        areas: Option<&crate::develop::LayerStack>,
        cancel: Option<&(dyn Fn() -> bool + Sync)>,
    ) -> crate::Result<PreparedWorkingFrame> {
        if cancel.is_some_and(|cancel| cancel()) {
            return Err(crate::Error::Unsupported("显影已取消".into()));
        }
        if let Some(geometry) = geometry {
            geometry
                .validate(self.dimensions())
                .map_err(crate::Error::Unsupported)?;
        }
        self.prepare_tier(edge);
        let tier = if edge == 0 {
            &mut self.full
        } else {
            &mut self.preview.as_mut().expect("prepared").1
        };
        let plans = DevelopPlans::from_params(tier.source.width, tier.source.height, params);
        let mut correction = lens.cloned().unwrap_or_else(|| {
            LensCorrection::manual_only(tier.source.width, tier.source.height, plans.lens.manual)
        });
        correction.manual = plans.lens.manual;
        // 分析与强度无关：快速 GPU apply 与 CPU 慢路共用同一份状态。
        let local_tone = if plans.local_tone > 0.0 {
            let key = Resolved::new(params).chain_key();
            if tier.local_tone.as_ref().is_none_or(|(cached, _)| *cached != key) {
                if tier.analysis.is_none() {
                    let long = tier.source.width.max(tier.source.height);
                    tier.analysis = Some(Arc::new(tier.source.downscaled_to((long / 4).max(256))));
                }
                if let Some(analysis) = tier.analysis.as_ref() {
                    let chained = crate::develop::working::WorkingTonePlan::new(params, curves)
                        .chain_reference(analysis);
                    self.stats.local_analysis += 1;
                    let state = LocalToneState::analyze_rgb(
                        RgbView { rgb: &chained, ..analysis.view() },
                        &LocalToneOpts::default(),
                    );
                    tier.local_tone = Some((key, Arc::new(state)));
                }
            }
            tier.local_tone.as_ref().map(|(_, state)| Arc::clone(state))
        } else {
            None
        };
        let neutral_key = NeutralCacheKey {
            lens: correction.clone(),
            denoise: plans.denoise,
            method: nr_method,
            backend: self.denoise_backend,
        };
        if tier.neutral.as_ref().is_none_or(|(cached, _, _)| cached != &neutral_key) {
            tier.neutral = None;
            let map = LensMap::new(&correction);
            let source = if map.is_identity() && plans.denoise.is_identity() {
                Arc::clone(&tier.source)
            } else {
                let prepared = crate::develop::working::prepare_neutral_reference(
                    &tier.source,
                    &DevelopStages {
                        nr_method,
                        lens: Some(&map),
                        denoise: Some(&plans.denoise),
                        denoise_backend: self.denoise_backend,
                        cancel,
                        ..Default::default()
                    },
                );
                // 取消的 neutral 是一个空壳：先判取消，再把形状错误当真正的失败报出去，
                // 也不把它计入重建次数（否则计数会把没成功的尝试算成缓存命中前的成本）。
                if cancel.is_some_and(|cancel| cancel()) {
                    return Err(crate::Error::Unsupported("显影已取消".into()));
                }
                let prepared = prepared.map_err(|error| crate::Error::Unsupported(error.to_string()))?;
                self.stats.neutral_rebuilds += 1;
                Arc::new(prepared)
            };
            if cancel.is_some_and(|cancel| cancel()) {
                return Err(crate::Error::Unsupported("显影已取消".into()));
            }
            let render = RenderImage::from_shared_linear(Arc::clone(&source))
                .ok_or_else(|| crate::Error::Unsupported("工作图超出 GPU 浮点纹理范围".into()))?;
            tier.neutral = Some((neutral_key, source, Arc::new(render)));
        }
        // area 与全局影调共用同一条 GPU 快速路；CPU 只保留慢路与正确性参照。
        // 锐化不再让整幅掉出快速路（第四轮排查 M7）：它交给渲染线程的离屏那一趟。
        let fast = nr_method != NrMethod::High
            && geometry.is_none_or(|value| value.is_identity());
        // 创意 LUT 不再退出快速路（2026-10-31）：它在着色器里与全局影调同一趟完成，
        // 每帧代价是「一次 3D 纹理采样」而不是「一遍 CPU 全画幅重渲」。
        if fast {
            let has_lut = lut.is_some_and(|chain| !chain.is_empty());
            let key = ToneCacheKey {
                resolved: Resolved::new(params),
                curves: curves.clone(),
                areas: areas.cloned(),
                has_lut,
                local_tone_active: plans.local_tone > 0.0,
            };
            if cancel.is_some_and(|cancel| cancel()) {
                return Err(crate::Error::Unsupported("显影已取消".into()));
            }
            let description = match &tier.tone {
                Some((cached, cached_description)) if cached == &key => {
                    Arc::clone(cached_description)
                }
                _ => {
                    self.stats.tone_rebuilds += 1;
                    let previous = tier.tone.as_ref().and_then(|(old_key, old)| {
                        Some((
                            old.areas.as_deref()?,
                            &old_key.resolved,
                            &old_key.curves,
                            old_key.areas.as_ref()?,
                            old_key.has_lut,
                        ))
                    });
                    let mut description = WorkingTonePlan::new(params, curves).gpu_description();
                    description.areas = if plans.local_tone > 0.0 {
                        if let Some(stack) = areas.filter(|stack| !stack.is_degenerate()) {
                            Some(Arc::new(crate::develop::pipeline::gpu_area_layers_with_local_tone(
                                params,
                                curves,
                                stack,
                                crate::develop::PointWeightConfig::default(),
                                lut.map(Arc::as_ref),
                                true,
                                previous,
                            )))
                        } else {
                            Some(Arc::new(crate::develop::pipeline::gpu_global_local_tone_layer(
                                params,
                                curves,
                                lut.map(Arc::as_ref),
                            )))
                        }
                    } else {
                        areas
                            .filter(|stack| !stack.is_degenerate())
                            .map(|stack| {
                                Arc::new(crate::develop::pipeline::gpu_area_layers(
                                    params,
                                    curves,
                                    stack,
                                    crate::develop::PointWeightConfig::default(),
                                    lut.map(Arc::as_ref),
                                    previous,
                                ))
                            })
                    };
                    let description = Arc::new(description);
                    tier.tone = Some((key, Arc::clone(&description)));
                    description
                }
            };
            Ok(PreparedWorkingFrame {
                image: Arc::clone(&tier.neutral.as_ref().expect("prepared").2),
                tone: Some(description),
                gpu_lut: lut.cloned(),
                sharpen: Some(plans.sharpen).filter(|plan| !plan.is_identity()),
                local_tone: local_tone.map(|state| (state, plans.local_tone)),
            })
        } else {
            if local_tone.is_some() {
                self.stats.local_cpu_renders += 1;
            }
            let neutral = &tier.neutral.as_ref().expect("prepared neutral").1;
            let image = crate::display::output::render_working_neutral_with_local_tone(
                neutral,
                params,
                curves,
                lut.map(Arc::as_ref),
                geometry,
                0,
                areas,
                local_tone.as_deref(),
                cancel,
            )?;
            Ok(PreparedWorkingFrame {
                image: Arc::new(RenderImage::from_working(&image).ok_or_else(|| {
                    crate::Error::Unsupported("工作图超出 GPU 浮点纹理范围".into())
                })?),
                tone: None,
                // 慢速路已经把 LUT 烘进像素了，GPU 再套一次就是双重应用。
                gpu_lut: None,
                sharpen: None,
                local_tone: None,
            })
        }
    }

    /// Comparison preserves the same source interpretation and geometric correction,
    /// without tone, vignette, noise reduction or sharpening. Cached across slider changes.
    pub fn reference(
        &mut self,
        edge: u32,
        params: &DevelopParams,
        lens: Option<&LensCorrection>,
        geometry: Option<EditGeometry>,
    ) -> crate::Result<(u64, Arc<RenderImage>)> {
        let (width, height) = self.dimensions();
        let mut neutral = DevelopParams::default();
        neutral
            .set("distortion", params.value("distortion"))
            .map_err(crate::Error::Unsupported)?;
        let plans = DevelopPlans::from_params(width, height, &neutral);
        let mut correction = lens
            .cloned()
            .unwrap_or_else(|| LensCorrection::manual_only(width, height, plans.lens.manual));
        correction.manual = plans.lens.manual;
        correction.vignetting = None;
        let key = (edge, correction.clone(), geometry);
        if let Some((cached, id, image)) = &self.reference
            && *cached == key
        {
            return Ok((*id, Arc::clone(image)));
        }
        // Reference must not evict the edited lens/NR source. Prepare independently;
        // when geometry/noise are neutral, both frames share the same f32 allocation.
        self.reference = None;
        self.prepare_tier(edge);
        let tier = if edge == 0 { &self.full } else { &self.preview.as_ref().expect("prepared").1 };
        let image = if geometry.is_none_or(|g| g.is_identity()) && LensMap::new(&correction).is_identity() {
            if let Some((cached, _, image)) = &tier.neutral
                && cached.denoise.is_identity() && image.linear_source.is_some() { Arc::clone(image) }
            else { Arc::new(RenderImage::from_shared_linear(Arc::clone(&tier.source)).ok_or_else(|| crate::Error::Unsupported("工作图超出 GPU 浮点纹理范围".into()))?) }
        } else {
            let image = crate::display::output::render_working_params(&tier.source, &neutral, &CurveSet::identity(), NrMethod::Fast, Some(&correction), None, geometry, 0, None)?;
            Arc::new(RenderImage::from_working(&image).ok_or_else(|| crate::Error::Unsupported("工作图超出 GPU 浮点纹理范围".into()))?)
        };
        let id = crate::develop::reference::next_frame_id();
        self.reference = Some((key, id, Arc::clone(&image)));
        Ok((id, image))
    }

    /// Settled histogram is bounded to a 256px analysis sample and uses the same
    /// recipe and sRGB proxy convention as cache output, never the monitor ICC.
    pub fn histogram_rgb8(
        &self,
        params: &DevelopParams,
        curves: &CurveSet,
        nr_method: NrMethod,
        lens: Option<&LensCorrection>,
        lut: Option<&LutChain>,
        geometry: Option<EditGeometry>,
        areas: Option<&crate::develop::LayerStack>,
    ) -> crate::Result<Vec<u8>> {
        let sample = self.full.source.downscaled_to(256);
        let image = crate::display::output::render_working_params(
            &sample, params, curves, nr_method, lens, lut, geometry, 0, areas,
        )?;
        let srgb =
            crate::color::icc::srgb_icc().map_err(|e| crate::Error::Unsupported(e.to_string()))?;
        Ok(image
            .to_rgb16_flat(&srgb)
            .map_err(|e| crate::Error::Unsupported(e.to_string()))?
            .into_iter()
            .map(|v| ((u32::from(v) + 128) / 257) as u8)
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reference_does_not_evict_spatial_frame_and_neutral_source_has_no_half_copy() {
        let image=crate::color::working::WorkingImage::new(9,7,vec![[0.2,0.4,0.8];63]).unwrap();
        let mut preview=WorkingPreview::new(WorkingReferenceImage::from_working(image).unwrap());
        let mut params=DevelopParams::default();let curves=CurveSet::identity();
        let first=preview.render(0,&params,&curves,NrMethod::Fast,None,None,None,None).unwrap();
        assert!(first.image.pixels.is_empty());assert!(first.image.linear_source.is_some());assert!(first.image.is_consistent());
        let (_,reference)=preview.reference(0,&params,None,None).unwrap();assert!(Arc::ptr_eq(&first.image,&reference));
        params.set("lumaNr",35.0).unwrap();
        let denoised=preview.render(0,&params,&curves,NrMethod::Fast,None,None,None,None).unwrap();
        preview.reference(0,&params,None,None).unwrap();
        let second=preview.render(0,&params,&curves,NrMethod::Fast,None,None,None,None).unwrap();
        assert!(Arc::ptr_eq(&denoised.image,&second.image));
        let mut packed=super::super::image::HalfUpload::default();first.image.pack_rows(0,7,&mut packed);
        // Direct source packing must match shared reference math, including signed range.
        let expected=crate::develop::working::render_working_reference(&preview.full.source,&WorkingTonePlan::new(&DevelopParams::default(),&curves),&DevelopStages::default()).unwrap();
        assert_eq!(packed.bytes,RenderImage::from_working(&expected).unwrap().pixels);
    }

    /// B：切换快速档降噪实现必须丢掉按旧实现算出来的 neutral 源，否则「切了没变化」。
    #[test]
    fn switching_the_denoise_backend_drops_the_prepared_neutral_source() {
        let image = crate::color::working::WorkingImage::new(4, 3, vec![[0.3, 0.4, 0.5]; 12]).unwrap();
        let mut preview = WorkingPreview::new(WorkingReferenceImage::from_working(image).unwrap());
        let mut params = DevelopParams::default();
        params.set("lumaNr", 40.0).unwrap();
        let curves = CurveSet::identity();
        // 先明确选保边，跑出一份 neutral 源（降噪开着 ⇒ 会烘出来）。
        preview.set_denoise_backend(crate::develop::denoise::DenoiseBackend::Edge);
        preview
            .render(0, &params, &curves, NrMethod::Fast, None, None, None, None)
            .unwrap();
        assert!(preview.full.neutral.is_some(), "降噪开着应当有 neutral 源");
        let first = Arc::clone(&preview.full.neutral.as_ref().unwrap().2);

        // 同值调用：空操作，源不许被丢。
        preview.set_denoise_backend(crate::develop::denoise::DenoiseBackend::Edge);
        assert!(preview.full.neutral.is_some(), "同值调用不该丢缓存");

        // 换实现：源必须丢（下次渲染按新实现重烘）。
        preview.set_denoise_backend(crate::develop::denoise::DenoiseBackend::Wavelet);
        assert!(preview.full.neutral.is_none(), "换实现必须丢掉旧 neutral 源");
        assert_eq!(preview.denoise_backend(), crate::develop::denoise::DenoiseBackend::Wavelet);

        // 重跑一遍会重新烘出一份（内容可以相同，但必须是重新算过的）。
        preview
            .render(0, &params, &curves, NrMethod::Fast, None, None, None, None)
            .unwrap();
        assert!(preview.full.neutral.is_some(), "重跑后要重新有源");
        let _ = first;
    }

    #[test]
    fn area_local_tone_strength_reuses_analysis_and_layer_descriptions() {
        let image = crate::color::working::WorkingImage::new(9, 7, vec![[0.2, 0.4, 0.8]; 63]).unwrap();
        let mut preview = WorkingPreview::new(WorkingReferenceImage::from_working(image).unwrap());
        let mut spec = crate::develop::AreaSpec::full();
        spec.params.insert("exposure".into(), 0.2);
        let stack = crate::develop::LayerStack::from_specs(&[spec], Some(0), Some(5200.0)).unwrap();
        let curves = CurveSet::identity();
        let mut params = DevelopParams::default();
        params.set("dynamicContrast", 40.0).unwrap();
        let first = preview
            .render(0, &params, &curves, NrMethod::Fast, None, None, None, Some(&stack))
            .unwrap();
        assert!(first.tone.as_ref().is_some_and(|tone| tone.has_areas()));
        let first_tone = first.tone.unwrap();
        let first_state = first.local_tone.unwrap().0;
        preview.reset_stats();

        params.set("dynamicContrast", 80.0).unwrap();
        let second = preview
            .render(0, &params, &curves, NrMethod::Fast, None, None, None, Some(&stack))
            .unwrap();
        assert!(Arc::ptr_eq(&first_tone, &second.tone.unwrap()));
        assert!(Arc::ptr_eq(&first_state, &second.local_tone.unwrap().0));
        assert_eq!(preview.stats().local_analysis, 0);
        assert_eq!(preview.stats().tone_rebuilds, 0);
        assert_eq!(preview.stats().local_cpu_renders, 0);
    }

    /// M4：动态反差的分析只依赖「照片 + 线性链参数」，**与强度无关**。
    /// 拖强度杆不许重算；拖曝光（线性链变了）才重算一次。
    #[test]
    fn local_tone_analysis_is_reused_while_only_strength_changes() {
        let image = crate::color::working::WorkingImage::new(
            9,
            7,
            (0..63)
                .map(|i| [0.1 + (i % 9) as f32 * 0.05, 0.3, 0.6 - (i % 7) as f32 * 0.05])
                .collect(),
        )
        .unwrap();
        let mut preview = WorkingPreview::new(WorkingReferenceImage::from_working(image).unwrap());
        let curves = CurveSet::identity();
        let mut params = DevelopParams::default();
        params.set("dynamicContrast", 40.0).unwrap();
        preview
            .render(0, &params, &curves, NrMethod::Fast, None, None, None, None)
            .unwrap();
        let first = preview.full.local_tone.as_ref().expect("快速路也要分析").1.clone();
        let first_tone = preview.full.tone.as_ref().expect("影调描述").1.clone();
        preview.reset_stats();
        // ① 只改强度：分析结果与影调描述的 Arc 必须还是同一个（没重算）。
        params.set("dynamicContrast", 80.0).unwrap();
        let second_frame = preview
            .render(0, &params, &curves, NrMethod::Fast, None, None, None, None)
            .unwrap();
        let second = preview.full.local_tone.as_ref().expect("仍要有分析").1.clone();
        assert!(Arc::ptr_eq(&first, &second), "拖强度杆不该重算分析");
        assert!(Arc::ptr_eq(&first_tone, &second_frame.tone.unwrap()), "拖强度不该重建影调表");
        assert_eq!(preview.stats().local_analysis, 0);
        assert_eq!(preview.stats().tone_rebuilds, 0);
        assert_eq!(preview.stats().local_cpu_renders, 0);
        // ② 改线性链（曝光）：必须重算。
        params.set("exposure", 1.0).unwrap();
        preview
            .render(0, &params, &curves, NrMethod::Fast, None, None, None, None)
            .unwrap();
        let third = preview.full.local_tone.as_ref().expect("仍要有分析").1.clone();
        assert!(!Arc::ptr_eq(&second, &third), "线性链变了必须重算");
        // ③ 关掉动态反差：回到快速路，缓存留着不碍事。
        params.clear("dynamicContrast");
        let fast = preview
            .render(0, &params, &curves, NrMethod::Fast, None, None, None, None)
            .unwrap();
        assert!(fast.tone.is_some(), "关掉动态反差要回到 GPU 快速路");
    }

    /// 分析图是长边 1/4（极小图兜到 256），不是全幅。
    #[test]
    fn local_tone_analysis_uses_a_quarter_size_image() {
        let image = crate::color::working::WorkingImage::new(
            1200,
            800,
            (0..960_000)
                .map(|i| [0.1 + (i % 1200) as f32 / 2400.0, 0.3, 0.6])
                .collect(),
        )
        .unwrap();
        let mut preview = WorkingPreview::new(WorkingReferenceImage::from_working(image).unwrap());
        let mut params = DevelopParams::default();
        params.set("dynamicContrast", 30.0).unwrap();
        preview
            .render(0, &params, &CurveSet::identity(), NrMethod::Fast, None, None, None, None)
            .unwrap();
        let analysis = preview.full.analysis.as_ref().expect("要有分析图");
        assert_eq!(analysis.width, 300, "长边 1/4");
        assert_eq!(analysis.height, 200);
    }

    #[test]
    fn identical_parameter_jobs_reuse_the_tone_description() {
        let image = crate::color::working::WorkingImage::new(2, 2, vec![[0.2, 0.4, 0.8]; 4]).unwrap();
        let mut preview = WorkingPreview::new(WorkingReferenceImage::from_working(image).unwrap());
        let params = DevelopParams::default();
        let curves = CurveSet::identity();
        let first = preview.render(0, &params, &curves, NrMethod::Fast, None, None, None, None).unwrap();
        let second = preview.render(0, &params, &curves, NrMethod::Fast, None, None, None, None).unwrap();
        assert!(Arc::ptr_eq(&first.tone.unwrap(), &second.tone.unwrap()));
    }

    #[test]
    fn unrelated_spatial_and_sharpen_parameters_reuse_the_tone_description() {
        let image = crate::color::working::WorkingImage::new(2, 2, vec![[0.2, 0.4, 0.8]; 4]).unwrap();
        let mut preview = WorkingPreview::new(WorkingReferenceImage::from_working(image).unwrap());
        let curves = CurveSet::identity();
        let mut params = DevelopParams::default();
        let first = preview.render(0, &params, &curves, NrMethod::Fast, None, None, None, None).unwrap();
        let expected = first.tone.unwrap();
        for (id, value) in [("sharpenAmount", 40.0), ("sharpenRadius", 60.0), ("lumaNr", 20.0), ("distortion", 10.0)] {
            params.set(id, value).unwrap();
            let next = preview.render(0, &params, &curves, NrMethod::Fast, None, None, None, None).unwrap();
            assert!(Arc::ptr_eq(&expected, &next.tone.unwrap()), "{id} 不该重建影调表");
        }
        assert_eq!(preview.stats().tone_rebuilds, 1);

        params.set("exposure", 0.5).unwrap();
        let exposure = preview.render(0, &params, &curves, NrMethod::Fast, None, None, None, None).unwrap();
        assert!(!Arc::ptr_eq(&expected, &exposure.tone.unwrap()), "曝光必须换影调表");
        assert_eq!(preview.stats().tone_rebuilds, 2);
    }

    #[test]
    fn a_creative_lut_rides_on_the_fast_path_and_the_slow_path_bakes_it() {
        // 契约：快速路把 LUT 交给着色器（`gpu_lut = Some`）；
        // 一旦某个阶段把快速路关掉（这里是锐化），LUT 就在 CPU 烘进像素，帧里**不能**再带 ——
        // 否则渲染线程会套两次（一次在像素里、一次在着色器里）。
        let image = crate::color::working::WorkingImage::new(
            4,
            4,
            vec![[0.2, 0.4, 0.6]; 16],
        )
        .unwrap();
        let source = WorkingReferenceImage::from_working(image).unwrap();
        let mut preview = WorkingPreview::new(source);
        let chain = Arc::new(crate::develop::lut::LutChain::single(Arc::new(
            crate::develop::lut::Lut::parse_cube(
                "LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n",
            )
            .unwrap(),
        )));
        let curves = CurveSet::identity();
        let fast = preview
            .render(0, &DevelopParams::default(), &curves, NrMethod::Fast, None, Some(&chain), None, None)
            .unwrap();
        assert!(fast.tone.is_some(), "快速路要带影调表");
        assert!(
            fast.gpu_lut.as_ref().is_some_and(|bound| Arc::ptr_eq(bound, &chain)),
            "快速路的帧必须带上这条链要用的 LUT"
        );

        // 锐化自第四轮排查 M7 起**不再**掉出快速路：它交给渲染线程的离屏那一趟。
        let mut sharpened = DevelopParams::default();
        sharpened.set("sharpenAmount", 20.0).unwrap();
        sharpened.set("sharpenRadius", 30.0).unwrap();
        let with_sharpen = preview
            .render(0, &sharpened, &curves, NrMethod::Fast, None, Some(&chain), None, None)
            .unwrap();
        assert!(with_sharpen.tone.is_some(), "锐化要留在 GPU 快速路");
        assert!(with_sharpen.sharpen.is_some(), "帧要把锐化计划交给渲染线程");
        assert!(with_sharpen.gpu_lut.is_some(), "快速路的 LUT 仍由着色器套");

        // 无额外 area 的动态反差也留在快速路：分析状态交给 GPU apply，LUT 仍只套一次。
        let mut local = DevelopParams::default();
        local.set("dynamicContrast", 40.0).unwrap();
        let local_frame = preview
            .render(0, &local, &curves, NrMethod::Fast, None, Some(&chain), None, None)
            .unwrap();
        assert!(local_frame.tone.is_some(), "动态反差走 GPU 快速路");
        assert!(local_frame.local_tone.is_some(), "分析状态要交给 GPU");
        assert!(local_frame.gpu_lut.is_some(), "快速路的 LUT 仍由着色器套");
        assert!(local_frame.sharpen.is_none());
    }

    #[test]
    fn global_updates_reuse_source_pixels_and_spatial_changes_use_the_shared_recipe() {
        let image = crate::color::working::WorkingImage::from_linear_srgb(
            2,
            1,
            vec![[-0.1, 0.2, 1.5], [0.3, 0.5, 0.7]],
        )
        .unwrap();
        let mut preview = WorkingPreview::new(WorkingReferenceImage::from_working(image).unwrap());
        let mut params = DevelopParams::default();
        let first = preview
            .render(
                0,
                &params,
                &CurveSet::identity(),
                NrMethod::Fast,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        params.set("exposure", 1.0).unwrap();
        let adjusted = preview
            .render(
                0,
                &params,
                &CurveSet::identity(),
                NrMethod::Fast,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        assert!(Arc::ptr_eq(&first.image, &adjusted.image));
        assert_eq!(
            first.image.encoding,
            super::super::image::RenderEncoding::LinearRec2020Half
        );
        assert!(adjusted.tone.is_some());
        // 锐化留在快速路（M7）：源与影调表都复用，只多带一个锐化计划。
        params.set("sharpenAmount", 20.0).unwrap();
        params.set("sharpenRadius", 30.0).unwrap();
        let sharpened = preview
            .render(0, &params, &CurveSet::identity(), NrMethod::Fast, None, None, None, None)
            .unwrap();
        assert!(sharpened.tone.is_some(), "锐化不该让整幅掉出快速路");
        assert!(Arc::ptr_eq(&adjusted.image, &sharpened.image), "锐化不换源");
        assert!(sharpened.sharpen.is_some());
        // 无额外 area 的动态反差也复用 neutral，只把分析状态交给 GPU。
        params.clear("sharpenAmount");
        params.clear("sharpenRadius");
        params.set("dynamicContrast", 40.0).unwrap();
        let spatial = preview
            .render(
                0,
                &params,
                &CurveSet::identity(),
                NrMethod::Fast,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        assert!(spatial.tone.is_some());
        assert!(spatial.local_tone.is_some());
        assert!(Arc::ptr_eq(&adjusted.image, &spatial.image));
        assert_eq!(preview.stats().local_cpu_renders, 0);
        assert_eq!(
            preview
                .histogram_rgb8(
                    &params,
                    &CurveSet::identity(),
                    NrMethod::Fast,
                    None,
                    None,
                    None,
                    None
                )
                .unwrap()
                .len(),
            6
        );
    }
    #[test]
    fn geometry_slow_path_reuses_the_same_neutral_for_later_slider_changes() {
        let image = crate::color::working::WorkingImage::from_linear_srgb(9, 7, vec![[0.1, 0.4, 0.8]; 63]).unwrap();
        let mut preview = WorkingPreview::new(WorkingReferenceImage::from_working(image).unwrap());
        let curves = CurveSet::identity();
        let mut params = DevelopParams::default();
        params.set("lumaNr", 35.0).unwrap();
        params.set("distortion", 20.0).unwrap();
        let geometry = crate::develop::geometry::EditGeometry {
            rotation: 0.0,
            crop: Some(crate::develop::geometry::CropRect { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }),
            crop_ratio: None,
        };
        preview
            .render(0, &params, &curves, NrMethod::Fast, None, None, Some(geometry), None)
            .unwrap();
        preview.reset_stats();

        params.set("saturation", 25.0).unwrap();
        let changed = preview
            .render(0, &params, &curves, NrMethod::Fast, None, None, Some(geometry), None)
            .unwrap();
        assert_eq!(preview.stats().neutral_rebuilds, 0, "后续滑杆不得重跑镜头与降噪");

        let correction = crate::develop::lens::LensCorrection::manual_only(
            9,
            7,
            crate::develop::DevelopPlans::from_params(9, 7, &params).lens.manual,
        );
        let expected = crate::display::output::render_working_params_with_local_tone(
            &preview.full.source,
            &params,
            &curves,
            NrMethod::Fast,
            Some(&correction),
            None,
            Some(geometry),
            0,
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(*changed.image, RenderImage::from_working(&expected).unwrap());
    }

    #[test]
    fn a_cancelled_neutral_prepare_is_not_cached() {
        let image = crate::color::working::WorkingImage::new(9, 7, vec![[0.1, 0.4, 0.8]; 63]).unwrap();
        let mut preview = WorkingPreview::new(WorkingReferenceImage::from_working(image).unwrap());
        let mut params = DevelopParams::default();
        params.set("lumaNr", 35.0).unwrap();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let cancel = || {
            let current = calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            current > 3
        };
        assert!(
            preview
                .render_cancellable(
                    0,
                    &params,
                    &CurveSet::identity(),
                    NrMethod::Fast,
                    None,
                    None,
                    None,
                    None,
                    Some(&cancel),
                )
                .is_err()
        );
        assert!(preview.full.neutral.is_none(), "取消 / 不完整 neutral 不得进缓存");
    }

    #[test]
    fn tone_changes_with_noise_or_lens_reuse_the_prepared_spatial_source() {
        let image =
            crate::color::working::WorkingImage::from_linear_srgb(9, 7, vec![[0.1, 0.4, 0.8]; 63])
                .unwrap();
        let mut preview = WorkingPreview::new(WorkingReferenceImage::from_working(image).unwrap());
        let mut params = DevelopParams::default();
        params.set("lumaNr", 35.0).unwrap();
        params.set("distortion", 20.0).unwrap();
        let first = preview
            .render(
                0,
                &params,
                &CurveSet::identity(),
                NrMethod::Fast,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        params.set("exposure", 1.0).unwrap();
        let changed = preview
            .render(
                0,
                &params,
                &CurveSet::identity(),
                NrMethod::Fast,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        assert!(Arc::ptr_eq(&first.image, &changed.image));
        assert!(changed.tone.is_some());
        params.set("lumaNr", 50.0).unwrap();
        let different = preview
            .render(
                0,
                &params,
                &CurveSet::identity(),
                NrMethod::Fast,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        assert!(!Arc::ptr_eq(&changed.image, &different.image));
    }
}
