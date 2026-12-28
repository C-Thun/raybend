//! 编辑视口的**离屏像素证据**（M3-W2）：不需要窗口，也能断言「照片真的按视口摆好了」。
//!
//! ```bash
//! cargo run -p raybend --example editor-offscreen -- /mnt/c/src/tmp/raybend-w2
//! ```
//!
//! 为什么需要它（不是「顺手写的 demo」）：编辑视口跑在 Windows 真机的窗口里，
//! 而本机 WSL 只有 lavapipe、开不了 Tauri 窗口 —— 「管线通不通、坐标对不对、底色是什么色」
//! 在交给人类之前**完全无法验证**。这个例子用同一条管线（同一个 `OffscreenRenderer`、
//! 同一份 shader 与矩阵）把一张**合成照片**画出来并回读像素。
//!
//! # 期望值全部是**外部给定**的（这是这个例子唯一的价值所在）
//!
//! `docs/native-viewport-coordinate-guide.md` §6 第 3 条点名过这件事：
//! 判据里必须含**外部给定的像素位置与颜色**，不能「让被测函数自己生成期望值」——
//! 后者只能证明自洽（往返误差 0 也证不了单位对）。
//!
//! 所以下面每个断言的**坐标与颜色都是手算好写在代码里的常量**：
//!
//! | 断言 | 外部给定的依据 |
//! | --- | --- |
//! | 四块颜色落在正确的象限 | 合成图是我们自己按 2×2 拼的，颜色是常量 |
//! | 照片之外是**洞口底色**且**不透明** | 「报 40/44/52 就该回读到 40/44/52」—— 这条钉住 wgpu 在 sRGB 目标上把清屏值当**线性值**（第一次跑就靠它发现少了 sRGB→线性那一步） |
//! | 1:1 下块边界正好落在图心 | 1:1 = 一个图像像素一个物理像素，偏移 1 像素就失去意义 |
//! | 洞口之外一个像素都不碰（scissor） | 洞口矩形是常量，断言点贴着它外面一格 |
//!
//! 落盘的 PNG 给人看（`AGENTS.md` §2.8：像素级的目视判断归人类）。

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use image::{Rgba, RgbaImage};
use raybend::color::icc::srgb_icc;
use raybend::color::working::WorkingImage;
use raybend::develop::denoise::NrMethod;
use raybend::develop::local_tone::LocalToneState;
use raybend::develop::lut::{Lut, LutChain};
use raybend::develop::working::{WorkingReferenceImage, WorkingTonePlan};
use raybend::develop::{
    AreaKind, AreaSpec, Curve, CurveChannel, CurveSet, DevelopParams, DevelopStages, LayerStack,
};
use raybend::develop::working::render_working_reference;
use raybend::render::working_preview::{PreparedWorkingFrame, WorkingPreview};
use raybend::render::color::Srgb8;
use raybend::render::viewport::{ClipRect, FitMode, Viewport};
use raybend::render::{OffscreenRenderer, RenderImage};

/// 合成照片：2×2 四块，颜色是**常量**（断言里直接写它们）。
///
/// 为什么不用真实照片：真实照片的期望值只能靠「上次跑出来是什么」——
/// 那就退回自洽了；合成图的每一点颜色都是我们自己放进去的。
const QUADRANTS: [[u8; 4]; 4] = [
    [200, 10, 10, 255],  // 左上：红
    [10, 200, 10, 255],  // 右上：绿
    [10, 10, 200, 255],  // 左下：蓝
    [240, 240, 10, 255], // 右下：黄
];

/// 每块 32×32（整张 64×64）—— 够大，重采样不会把块中心与边界搅在一起。
const BLOCK: u32 = 32;

/// 洞口底色（外部给定的 sRGB 值，就取深色主题的 `--surface-bar`）。
const BACKDROP: Srgb8 = Srgb8 {
    r: 40,
    g: 44,
    b: 52,
};

fn make_photo() -> RenderImage {
    let size = BLOCK * 2;
    let mut rgb = Vec::with_capacity((size * size * 3) as usize);
    for y in 0..size {
        for x in 0..size {
            let quadrant = usize::from(x >= BLOCK) + usize::from(y >= BLOCK) * 2;
            rgb.extend_from_slice(&expected(quadrant));
        }
    }
    RenderImage::from_rgb8(size, size, &rgb).expect("合成的照片长度必须对得上")
}

/// **缩到一半的纹理**（32×32，每块 16×16）—— 验「1:1 按逻辑尺寸算」时替掉全尺寸纹理。
fn make_half_photo() -> RenderImage {
    let size = BLOCK; // 32
    let half = BLOCK / 2; // 16
    let mut rgb = Vec::with_capacity((size * size * 3) as usize);
    for y in 0..size {
        for x in 0..size {
            let quadrant = usize::from(x >= half) + usize::from(y >= half) * 2;
            rgb.extend_from_slice(&expected(quadrant));
        }
    }
    RenderImage::from_rgb8(size, size, &rgb).expect("缩略纹理的长度必须对得上")
}

/// 第 `quadrant` 块的 RGB（外部给定的期望色，从 [`QUADRANTS`] 里取）。
fn expected(quadrant: usize) -> [u8; 3] {
    let [r, g, b, _] = QUADRANTS[quadrant];
    [r, g, b]
}

fn rgba(pixels: &[u8], width: u32, x: u32, y: u32) -> [u8; 4] {
    let index = ((y as usize) * (width as usize) + x as usize) * 4;
    [
        pixels[index],
        pixels[index + 1],
        pixels[index + 2],
        pixels[index + 3],
    ]
}

/// 颜色是否大致等于期望（容差留给重采样；alpha 必须不透明）。
fn near(actual: [u8; 4], expected: [u8; 3], tolerance: i32) -> bool {
    if actual[3] < 250 {
        return false;
    }
    (0..3).all(|i| (i32::from(actual[i]) - i32::from(expected[i])).abs() <= tolerance)
}

fn is_backdrop(actual: [u8; 4]) -> bool {
    near(actual, [BACKDROP.r, BACKDROP.g, BACKDROP.b], 2)
}

fn save_png(path: &PathBuf, pixels: &[u8], width: u32, height: u32) -> Result<(), String> {
    let mut image = RgbaImage::new(width, height);
    for y in 0..height {
        for x in 0..width {
            let [r, g, b, a] = rgba(pixels, width, x, y);
            image.put_pixel(x, y, Rgba([r, g, b, a]));
        }
    }
    image.save(path).map_err(|e| format!("写 PNG 失败：{e}"))
}

fn area_spec(index: usize) -> AreaSpec {
    AreaSpec {
        kind: if index.is_multiple_of(2) {
            AreaKind::Point {
                x: 0.5,
                y: 0.5,
                seed: [0.5, 0.0, 0.0],
                core: 400.0,
                delta: 150.0,
            }
        } else {
            AreaKind::Full
        },
        enabled: true,
        opacity: 1.0,
        params: BTreeMap::from([
            ("exposure".to_string(), 0.2),
            ("saturation".to_string(), 6.0),
        ]),
        curves: BTreeMap::new(),
    }
}

fn area_source() -> WorkingReferenceImage {
    let values = [
        [0.2, 0.4, 0.6], [0.8, 0.2, 0.1], [1.8, 0.5, -0.1], [0.1, 0.9, 0.3],
        [0.4, 0.3, 0.2], [0.6, 0.6, 0.6], [0.05, 0.2, 0.7], [0.9, 0.8, 0.7],
        [0.3, 0.7, 0.2], [0.7, 0.1, 0.4], [0.2, 0.5, 0.9], [0.5, 0.4, 0.3],
        [0.6, 0.2, 0.5], [0.1, 0.3, 0.8], [0.8, 0.6, 0.2], [0.4, 0.9, 0.4],
    ];
    WorkingReferenceImage::from_working(WorkingImage::new(4, 4, values.to_vec()).unwrap())
        .expect("area 合成源")
}

fn area_cpu(
    source: &WorkingReferenceImage,
    params: &DevelopParams,
    curves: &CurveSet,
    lut: Option<&Arc<LutChain>>,
    stack: &LayerStack,
) -> Vec<u8> {
    area_cpu_with_local(source, params, curves, lut, stack, None)
}

fn area_cpu_with_local(
    source: &WorkingReferenceImage,
    params: &DevelopParams,
    curves: &CurveSet,
    lut: Option<&Arc<LutChain>>,
    stack: &LayerStack,
    local_tone: Option<(&LocalToneState, f32)>,
) -> Vec<u8> {
    let image = render_working_reference(
        source,
        &WorkingTonePlan::new(params, curves),
        &DevelopStages {
            areas: Some(stack),
            local_tone,
            lut: lut.map(Arc::as_ref),
            ..Default::default()
        },
    )
    .expect("CPU area 参考");
    image
        .to_rgb16_flat(&srgb_icc().expect("sRGB ICC"))
        .expect("CPU 转 8bit")
        .into_iter()
        .map(|value| ((u32::from(value) + 128) / 257) as u8)
        .collect()
}

fn area_gpu(
    source: WorkingReferenceImage,
    params: &DevelopParams,
    curves: &CurveSet,
    lut: Option<&Arc<LutChain>>,
    stack: &LayerStack,
) -> Vec<u8> {
    area_gpu_impl(source, params, curves, lut, stack, false)
}

fn area_gpu_recovery(
    source: WorkingReferenceImage,
    params: &DevelopParams,
    curves: &CurveSet,
    lut: Option<&Arc<LutChain>>,
    stack: &LayerStack,
) -> Vec<u8> {
    area_gpu_impl(source, params, curves, lut, stack, true)
}

fn area_gpu_with_frame(
    source: WorkingReferenceImage,
    params: &DevelopParams,
    curves: &CurveSet,
    lut: Option<&Arc<LutChain>>,
    stack: &LayerStack,
    recover: bool,
) -> (Vec<u8>, PreparedWorkingFrame) {
    let mut preview = WorkingPreview::new(source);
    let frame = preview
        .render(0, params, curves, NrMethod::Fast, None, lut, None, Some(stack))
        .expect("GPU area 快速路");
    assert!(frame.tone.as_ref().is_some_and(|tone| tone.has_areas() == !stack.is_degenerate()));
    let mut renderer = OffscreenRenderer::with_image(
        None,
        RenderImage::clone(&frame.image),
        "area-offscreen",
    )
    .expect("area 离屏渲染器");
    renderer.set_global_tone(frame.tone.clone());
    renderer.set_creative_lut(frame.gpu_lut.clone());
    renderer.set_local_tone(frame.local_tone.clone()).expect("安装动态反差资源");
    if recover {
        renderer.simulate_device_loss();
        renderer.recover().expect("area 设备恢复");
    }
    let (width, height) = (frame.image.width, frame.image.height);
    let mut viewport = Viewport {
        image_size: (width, height),
        viewport_size: (width as f32, height as f32),
        fit_mode: FitMode::Fit,
        ..Default::default()
    };
    viewport.refit();
    let pixels = renderer
        .render(&viewport, (width, height))
        .chunks(4)
        .flat_map(|pixel| [pixel[0], pixel[1], pixel[2]])
        .collect();
    (pixels, frame)
}

fn area_gpu_impl(
    source: WorkingReferenceImage,
    params: &DevelopParams,
    curves: &CurveSet,
    lut: Option<&Arc<LutChain>>,
    stack: &LayerStack,
    recover: bool,
) -> Vec<u8> {
    area_gpu_with_frame(source, params, curves, lut, stack, recover).0
}

/// M7：锐化走 GPU 离屏路线后，与「CPU 烘焙锐化」那条路逐点对照。
fn check_gpu_sharpen() {
    println!("\n⑥ 锐化（GPU 离屏路线 vs CPU 烘焙）：");
    let source = area_source();
    let params = DevelopParams::from_values(
        [("exposure".into(), 0.2), ("contrast".into(), 12.0)],
        Some(5200.0),
    )
    .unwrap();
    for (amount, radius) in [(60.0_f64, 0.0_f64), (100.0, 100.0), (35.0, 50.0)] {
        let mut sharpened = params.clone();
        sharpened.set("sharpenAmount", amount).unwrap();
        sharpened.set("sharpenRadius", radius).unwrap();
        let plan = raybend::develop::sharpen::SharpenPlan::from_sliders(amount, radius);

        // CPU：把锐化烘进像素（现状那条路）。
        let cpu_image = render_working_reference(
            &source,
            &WorkingTonePlan::new(&sharpened, &CurveSet::identity()),
            &DevelopStages {
                sharpen: Some(&plan),
                ..Default::default()
            },
        )
        .expect("CPU 锐化");
        let cpu: Vec<u8> = cpu_image
            .to_rgb16_flat(&srgb_icc().expect("sRGB ICC"))
            .expect("CPU 转 8bit")
            .into_iter()
            .map(|value| ((u32::from(value) + 128) / 257) as u8)
            .collect();

        // GPU：快速路出影调表，锐化交给离屏那一趟。
        let mut preview = WorkingPreview::new(source.clone());
        let frame = preview
            .render(0, &params, &CurveSet::identity(), NrMethod::Fast, None, None, None, None)
            .expect("GPU 快速路");
        let mut renderer = OffscreenRenderer::with_image(
            None,
            RenderImage::clone(&frame.image),
            "sharpen-offscreen",
        )
        .expect("离屏渲染器");
        renderer.set_global_tone(frame.tone.clone());
        renderer.set_creative_lut(frame.gpu_lut.clone());
        renderer.set_sharpen(Some(plan));
        let (width, height) = (frame.image.width, frame.image.height);
        let mut viewport = Viewport {
            image_size: (width, height),
            viewport_size: (width as f32, height as f32),
            fit_mode: FitMode::Fit,
            ..Default::default()
        };
        viewport.refit();
        let gpu: Vec<u8> = renderer
            .render(&viewport, (width, height))
            .chunks(4)
            .flat_map(|pixel| [pixel[0], pixel[1], pixel[2]])
            .collect();
        let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
            max.max((i32::from(*a) - i32::from(*b)).abs())
        });
        let witness = gpu.iter().zip(cpu.iter()).enumerate().find_map(|(index, (a, b))| {
            ((i32::from(*a) - i32::from(*b)).abs() == max).then_some((index, *a, *b))
        });
        println!("  锐化 {amount} / 半径滑杆 {radius} · max={max} · witness={witness:?}");
        assert!(max <= 2, "锐化 GPU/CPU 最大差 {max}");
        renderer.set_sharpen(None);
    }
}

fn check_gpu_local_tone() {
    println!("\n⑧ 动态反差（全局 GPU apply vs CPU 参照）：");
    let source = area_source();
    let mut curves = CurveSet::identity();
    curves.set_channel(
        CurveChannel::Rgb,
        Curve::from_points(vec![[0.0, 0.0], [0.5, 0.58], [1.0, 1.0]]).unwrap(),
    );
    let lut = Arc::new(LutChain::single(Arc::new(
        Lut::parse_cube("LUT_1D_SIZE 2\n0.05 0.05 0.05\n0.95 0.95 0.95\n").unwrap(),
    )));
    for (label, use_curves, use_lut) in [("正向高光 + 域外值", false, false), ("曲线 + LUT", true, true)] {
        let mut neutral = None;
        for strength in [0.0, 0.001, 0.25, 0.6, 1.0] {
            let params = DevelopParams::from_values(
                [("exposure".into(), 0.2), ("contrast".into(), 12.0), ("highlights".into(), 35.0), ("saturation".into(), 8.0)],
                Some(5200.0),
            )
            .unwrap();
            let mut adjusted = params.clone();
            adjusted.set("dynamicContrast", strength * 100.0).unwrap();
            let active_curves = if use_curves { &curves } else { &CurveSet::identity() };
            let active_lut = use_lut.then_some(&lut);
            let mut preview = WorkingPreview::new(source.clone());
            let frame = preview
                .render(0, &adjusted, active_curves, NrMethod::Fast, None, active_lut, None, None)
                .expect("动态反差 GPU 帧");
            let cpu_image = render_working_reference(
                &source,
                &WorkingTonePlan::new(&adjusted, active_curves),
                &DevelopStages {
                    local_tone: frame.local_tone.as_ref().map(|(state, value)| (state.as_ref(), *value)),
                    lut: active_lut.map(Arc::as_ref),
                    ..Default::default()
                },
            )
            .expect("动态反差 CPU 参照");
            let cpu: Vec<u8> = cpu_image
                .to_rgb16_flat(&srgb_icc().expect("sRGB ICC"))
                .expect("CPU 转 8bit")
                .into_iter()
                .map(|value| ((u32::from(value) + 128) / 257) as u8)
                .collect();

            let mut renderer = OffscreenRenderer::with_image(
                None,
                RenderImage::clone(&frame.image),
                "local-tone-offscreen",
            )
            .expect("动态反差离屏渲染器");
            renderer.set_global_tone(frame.tone.clone());
            renderer.set_creative_lut(frame.gpu_lut.clone());
            renderer.set_local_tone(frame.local_tone.clone()).expect("动态反差 GPU 资源");
            let (width, height) = (frame.image.width, frame.image.height);
            let mut viewport = Viewport {
                image_size: (width, height),
                viewport_size: (width as f32, height as f32),
                fit_mode: FitMode::Fit,
                ..Default::default()
            };
            viewport.refit();
            let gpu: Vec<u8> = renderer
                .render(&viewport, (width, height))
                .chunks(4)
                .flat_map(|pixel| [pixel[0], pixel[1], pixel[2]])
                .collect();
            let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
                max.max((i32::from(*a) - i32::from(*b)).abs())
            });
            let mean = gpu.iter().zip(cpu.iter()).map(|(a, b)| f64::from((i32::from(*a) - i32::from(*b)).abs())).sum::<f64>() / gpu.len().max(1) as f64;
            println!("  {label} · 强度 {strength:.3} · max={max} · mean={mean:.3}");
            if strength == 0.0 {
                let mut baseline = OffscreenRenderer::with_image(
                    None,
                    RenderImage::clone(&frame.image),
                    "local-tone-zero-baseline",
                )
                .expect("原始快路渲染器");
                baseline.set_global_tone(Some(Arc::new(
                    WorkingTonePlan::new(&adjusted, active_curves).gpu_description(),
                )));
                baseline.set_creative_lut(active_lut.cloned());
                baseline.set_local_tone(None).unwrap();
                let original: Vec<u8> = baseline
                    .render(&viewport, (width, height))
                    .chunks(4)
                    .flat_map(|pixel| [pixel[0], pixel[1], pixel[2]])
                    .collect();
                assert_eq!(gpu, original, "强度 0 必须逐位等于未启用动态反差的原始 GPU 快路");
                assert!(max <= 1, "强度 0 与 CPU 参照仍保持原有误差上限");
                neutral = Some(gpu.clone());
            } else {
                assert!(max <= 2, "动态反差 GPU/CPU 最大差 {max}（{label} / {strength}）");
                if strength == 1.0 {
                    assert_ne!(neutral.as_ref(), Some(&gpu), "动态反差不能退化成无操作（{label}）");
                }
            }
        }
    }

    // 同一个分析状态只改强度：平面不重传，只写一次 uniform。
    let mut params = DevelopParams::default();
    params.set("dynamicContrast", 40.0).unwrap();
    let mut preview = WorkingPreview::new(source);
    let frame = preview.render(0, &params, &CurveSet::identity(), NrMethod::Fast, None, None, None, None).unwrap();
    let (state, _) = frame.local_tone.clone().expect("分析状态");
    let mut renderer = OffscreenRenderer::with_image(None, RenderImage::clone(&frame.image), "local-tone-stats").unwrap();
    renderer.set_global_tone(frame.tone.clone());
    renderer.set_local_tone(frame.local_tone.clone()).unwrap();
    renderer.take_local_tone_stats();
    renderer.set_local_tone(Some((state.clone(), 0.8))).unwrap();
    let stats = renderer.take_local_tone_stats();
    println!("  只改强度：{stats:?}");
    assert_eq!((stats.plane_uploads, stats.uniform_writes), (0, 1));
    renderer.set_local_tone(Some((state, 0.8))).unwrap();
    assert_eq!(renderer.take_local_tone_stats().uniform_writes, 0);
}

fn check_gpu_area_local_tone() {
    println!("\n⑨ 动态反差（area 默认层 GPU apply vs CPU 参照）：");
    let lut = Arc::new(LutChain::single(Arc::new(
        Lut::parse_cube("LUT_1D_SIZE 2\n0.05 0.05 0.05\n0.95 0.95 0.95\n").unwrap(),
    )));
    for (count, default_index, use_lut) in [(1, 0, false), (1, 1, false), (3, 2, true)] {
        let stack = LayerStack::from_specs(
            &(0..count).map(area_spec).collect::<Vec<_>>(),
            Some(default_index),
            Some(5200.0),
        )
        .unwrap();
        for strength in [0.0, 0.25, 0.75, 1.0] {
            let mut params = DevelopParams::from_values(
                [("exposure".into(), 0.2), ("contrast".into(), 12.0), ("highlights".into(), 35.0), ("saturation".into(), 8.0)],
                Some(5200.0),
            )
            .unwrap();
            params.set("dynamicContrast", strength * 100.0).unwrap();
            let active_lut = use_lut.then_some(&lut);
            let (gpu, frame) = area_gpu_with_frame(
                area_source(),
                &params,
                &CurveSet::identity(),
                active_lut,
                &stack,
                false,
            );
            let cpu = area_cpu_with_local(
                &area_source(),
                &params,
                &CurveSet::identity(),
                active_lut,
                &stack,
                frame.local_tone.as_ref().map(|(state, value)| (state.as_ref(), *value)),
            );
            let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
                max.max((i32::from(*a) - i32::from(*b)).abs())
            });
            let mean = gpu.iter().zip(cpu.iter()).map(|(a, b)| f64::from((i32::from(*a) - i32::from(*b)).abs())).sum::<f64>() / gpu.len().max(1) as f64;
            println!("  额外层 {count} · 默认层 {default_index} · LUT={use_lut} · 强度 {strength:.2} · max={max} · mean={mean:.3}");
            assert!(max <= 2, "area 动态反差 GPU/CPU 最大差 {max}（{count} / {default_index} / {strength}）");
            assert_eq!(frame.local_tone.is_some(), strength > 0.0);
        }
    }
}

fn check_sharpen_reuse() {
    println!("\n⑦ 锐化复用（主窗口共用路径的计数与像素）：");
    let mut preview = WorkingPreview::new(area_source());
    let params = DevelopParams::default();
    let frame = preview
        .render(0, &params, &CurveSet::identity(), NrMethod::Fast, None, None, None, None)
        .expect("锐化计数源帧");
    let mut renderer = OffscreenRenderer::with_image(
        None,
        RenderImage::clone(&frame.image),
        "sharpen-reuse",
    )
    .expect("锐化计数渲染器");
    renderer.set_global_tone(frame.tone.clone());
    renderer.set_sharpen(Some(raybend::develop::sharpen::SharpenPlan {
        amount: 0.6,
        radius: 2.0,
    }));
    let (width, height) = (frame.image.width, frame.image.height);
    let mut viewport = Viewport {
        image_size: (width, height),
        viewport_size: (width as f32, height as f32),
        fit_mode: FitMode::Fit,
        ..Default::default()
    };
    viewport.refit();

    let warm = renderer.render(&viewport, (width, height));
    renderer.take_sharpen_stats();
    let repeated = renderer.render(&viewport, (width, height));
    assert_eq!(warm, repeated, "相同帧复用必须逐位一致");
    renderer.render(&viewport, (width, height));
    let stats = renderer.take_sharpen_stats();
    println!("  热态同帧重绘两次：{stats:?}");
    assert_eq!((stats.develop_passes, stats.sharpen_runs), (0, 0));

    viewport.pan_by((1.0, 1.0));
    renderer.render(&viewport, (width, height));
    let stats = renderer.take_sharpen_stats();
    println!("  纯视口变化一次：{stats:?}");
    assert_eq!((stats.develop_passes, stats.sharpen_runs), (0, 0));

    renderer.set_sharpen(Some(raybend::develop::sharpen::SharpenPlan {
        amount: 0.8,
        radius: 2.0,
    }));
    renderer.render(&viewport, (width, height));
    let stats = renderer.take_sharpen_stats();
    println!("  仅锐化参数变化一次：{stats:?}");
    assert_eq!((stats.develop_passes, stats.sharpen_runs), (0, 1));

    renderer.set_global_tone(None);
    renderer.render(&viewport, (width, height));
    let stats = renderer.take_sharpen_stats();
    println!("  影调变化一次：{stats:?}");
    assert_eq!((stats.develop_passes, stats.sharpen_runs), (1, 1));
}

fn check_area_layers() {
    println!("\n⑤ area 层链（CPU / GPU 8bit 对照）：");
    let params = DevelopParams::from_values(
        [("exposure".into(), 0.2), ("contrast".into(), 12.0), ("saturation".into(), 8.0)],
        Some(5200.0),
    )
    .unwrap();
    for (count, default_index) in [(1, 0), (1, 1), (3, 0), (3, 2), (3, 3), (32, 0)] {
        let specs = (0..count).map(area_spec).collect::<Vec<_>>();
        let stack = LayerStack::from_specs(&specs, Some(default_index), Some(5200.0)).unwrap();
        let gpu = area_gpu(area_source(), &params, &CurveSet::identity(), None, &stack);
        let cpu = area_cpu(&area_source(), &params, &CurveSet::identity(), None, &stack);
        let mut max = 0_i32;
        let mut witness = None;
        for (index, (actual, expected)) in gpu.iter().zip(cpu.iter()).enumerate() {
            let diff = (i32::from(*actual) - i32::from(*expected)).abs();
            if diff > max {
                max = diff;
                witness = Some((index, *actual, *expected));
            }
        }
        println!("  额外层 {count:>2} · 默认层位置 {default_index} · max={max} · witness={witness:?}");
        assert!(max <= 2, "area CPU/GPU 最大差 {max}（{count} 层）");
    }

    let mut disabled_spec = AreaSpec::full();
    disabled_spec.enabled = false;
    disabled_spec.params.insert("exposure".into(), 1.0);
    let mut curves = CurveSet::identity();
    curves.set_channel(
        CurveChannel::Rgb,
        Curve::from_points(vec![[0.0, 0.0], [0.5, 0.65], [1.0, 1.0]]).unwrap(),
    );
    let lut = Arc::new(LutChain::single(Arc::new(
        Lut::parse_cube("LUT_1D_SIZE 2\n0.1 0.1 0.1\n0.9 0.9 0.9\n").unwrap(),
    )));
    let mut custom = (0..3).map(area_spec).collect::<Vec<_>>();
    custom[0].curves.insert(
        "rgb".into(),
        vec![[0.0, 0.0], [0.5, 0.65], [1.0, 1.0]],
    );
    for (label, specs, default_index, custom_curves, custom_lut) in [
        ("空层", vec![AreaSpec::full()], 0, false, false),
        ("停用层", vec![disabled_spec], 0, false, false),
        ("仅 LUT · 默认第 1 位", custom.clone(), 0, false, true),
        ("仅 LUT · 默认第 2 位", custom.clone(), 1, false, true),
        ("仅曲线", custom.clone(), 1, true, false),
        ("曲线 + LUT", custom, 1, true, true),
    ] {
        let stack = LayerStack::from_specs(&specs, Some(default_index), Some(5200.0)).unwrap();
        let lut_ref = custom_lut.then_some(&lut);
        let curve_ref = if custom_curves { &curves } else { &CurveSet::identity() };
        let gpu = area_gpu(area_source(), &params, curve_ref, lut_ref, &stack);
        let cpu = area_cpu(&area_source(), &params, curve_ref, lut_ref, &stack);
        let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
            max.max((i32::from(*a) - i32::from(*b)).abs())
        });
        let witness = gpu.iter().zip(cpu.iter()).enumerate().find_map(|(index, (a, b))| {
            ((i32::from(*a) - i32::from(*b)).abs() == max).then_some((index, *a, *b))
        });
        println!("  {label} · max={max} · witness={witness:?}");
        assert!(max <= 2, "{label} CPU/GPU 最大差 {max}");
    }

    let specs = (0..3).map(area_spec).collect::<Vec<_>>();
    let stack = LayerStack::from_specs(&specs, Some(1), Some(5200.0)).unwrap();
    let gpu = area_gpu_recovery(area_source(), &params, &curves, Some(&lut), &stack);
    let cpu = area_cpu(&area_source(), &params, &curves, Some(&lut), &stack);
    let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
        max.max((i32::from(*a) - i32::from(*b)).abs())
    });
    println!("  设备丢失恢复 · max={max}");
    assert!(max <= 2, "设备恢复后 CPU/GPU 最大差 {max}");

    // 默认层只有 LUT（无曲线 / 色度）：显示段仍应存在并在默认层位置套 LUT。
    let mut tone_only = AreaSpec::full();
    tone_only.params.insert("exposure".into(), 0.4);
    let stack = LayerStack::from_specs(&[tone_only], None, Some(5200.0)).unwrap();
    let tone_params = DevelopParams::from_values(
        [("exposure".into(), 0.2), ("contrast".into(), 12.0)],
        Some(5200.0),
    )
    .unwrap();
    let gpu = area_gpu(area_source(), &tone_params, &CurveSet::identity(), Some(&lut), &stack);
    let cpu = area_cpu(&area_source(), &tone_params, &CurveSet::identity(), Some(&lut), &stack);
    let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
        max.max((i32::from(*a) - i32::from(*b)).abs())
    });
    println!("  LUT · 默认层无曲线/色度 · max={max}");
    assert!(max <= 2, "LUT 默认层无显示段时 CPU/GPU 最大差 {max}");

    // 高光被 +2EV 推过 1，再被 -2EV 拉回 0..1：CPU 仍会过反差，GPU 不能用 value*gain 近似。
    let mut push = AreaSpec::full();
    push.params.insert("exposure".into(), 2.0);
    let mut pull = AreaSpec::full();
    pull.params.insert("exposure".into(), -2.0);
    let stack = LayerStack::from_specs(&[push, pull], Some(2), Some(5200.0)).unwrap();
    let gpu = area_gpu(area_source(), &params, &CurveSet::identity(), None, &stack);
    let cpu = area_cpu(&area_source(), &params, &CurveSet::identity(), None, &stack);
    let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
        max.max((i32::from(*a) - i32::from(*b)).abs())
    });
    println!("  域外值回落 0..1 的负增益层 · max={max}");
    assert!(max <= 2, "负增益层 CPU/GPU 最大差 {max}");

    // 两个手柄的三组工况：紧凑 / 默认 / 极宽（end = 1000）。
    for (label, core, delta) in [
        ("紧凑", 150.0_f32, 50.0_f32),
        ("默认", 300.0, 100.0),
        ("极宽", 500.0, 500.0),
        ("迁移极值", 900.0, 100.0),
    ] {
        let mut spec = AreaSpec::full();
        spec.kind = AreaKind::Point {
            x: 0.5,
            y: 0.5,
            seed: [0.5, 0.0, 0.0],
            core,
            delta,
        };
        spec.params.insert("exposure".into(), 0.25);
        let stack = LayerStack::from_specs(&[spec], None, Some(5200.0)).unwrap();
        let gpu = area_gpu(area_source(), &params, &CurveSet::identity(), None, &stack);
        let cpu = area_cpu(&area_source(), &params, &CurveSet::identity(), None, &stack);
        let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
            max.max((i32::from(*a) - i32::from(*b)).abs())
        });
        println!("  双柄 {label}（core {core} / delta {delta}）· max={max}");
        assert!(max <= 2, "双柄 {label} CPU/GPU 最大差 {max}");
    }

    // R/G/B 独立曲线必须各查自己的通道；同时带正向高光，覆盖 baseline 的通道选择。
    // 默认层走 0..1 表，额外层还会走 signed 扩展表，两种路径一起对照。
    let mut channel_curves = CurveSet::identity();
    for (channel, middle) in [
        (CurveChannel::Red, 0.20),
        (CurveChannel::Green, 0.80),
        (CurveChannel::Blue, 0.35),
    ] {
        channel_curves.set_channel(
            channel,
            Curve::from_points(vec![[0.0, 0.0], [0.5, middle], [1.0, 1.0]]).unwrap(),
        );
    }
    let mut channel_area = area_spec(1);
    channel_area.params.insert("highlights".into(), 35.0);
    for (channel, middle) in [("r", 0.75), ("g", 0.25), ("b", 0.65)] {
        channel_area.curves.insert(
            channel.into(),
            vec![[0.0, 0.0], [0.5, middle], [1.0, 1.0]],
        );
    }
    let channel_params = DevelopParams::from_values(
        [("exposure".into(), 0.2), ("highlights".into(), 25.0)],
        Some(5200.0),
    )
    .unwrap();
    let stack = LayerStack::from_specs(&[channel_area], Some(0), Some(5200.0)).unwrap();
    let gpu = area_gpu(area_source(), &channel_params, &channel_curves, None, &stack);
    let cpu = area_cpu(&area_source(), &channel_params, &channel_curves, None, &stack);
    let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
        max.max((i32::from(*a) - i32::from(*b)).abs())
    });
    println!("  R/G/B 独立曲线 + 高光基线 · max={max}");
    assert!(max <= 2, "独立通道曲线 CPU/GPU 最大差 {max}");

    // 四路调色（色盘）：每通道 1D，折进影调表 —— 默认层与额外层各一条（后者同时盯 needs_display）。
    let grade_params = DevelopParams::from_values(
        [
            ("gainHue".into(), 30.0),
            ("gainSat".into(), 42.0),
            ("liftLevel".into(), 18.0),
            ("offsetHue".into(), 210.0),
            ("offsetSat".into(), 12.0),
        ],
        Some(5200.0),
    )
    .unwrap();
    let stack = LayerStack::from_specs(&[AreaSpec::full()], Some(0), Some(5200.0)).unwrap();
    let gpu = area_gpu(area_source(), &grade_params, &CurveSet::identity(), None, &stack);
    let cpu = area_cpu(&area_source(), &grade_params, &CurveSet::identity(), None, &stack);
    let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
        max.max((i32::from(*a) - i32::from(*b)).abs())
    });
    println!("  色盘 · 默认层 · max={max}");
    assert!(max <= 2, "色盘默认层 CPU/GPU 最大差 {max}");

    let mut grade_area = AreaSpec::full();
    for (id, value) in [
        ("gammaHue", 120.0),
        ("gammaSat", 70.0),
        ("gammaLevel", -20.0),
    ] {
        grade_area.params.insert(id.into(), value);
    }
    let stack = LayerStack::from_specs(&[grade_area, AreaSpec::full()], Some(1), Some(5200.0)).unwrap();
    let gpu = area_gpu(area_source(), &params, &CurveSet::identity(), None, &stack);
    let cpu = area_cpu(&area_source(), &params, &CurveSet::identity(), None, &stack);
    let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
        max.max((i32::from(*a) - i32::from(*b)).abs())
    });
    println!("  色盘 · 额外层只有色盘（needs_display）· max={max}");
    assert!(max <= 2, "色盘额外层 CPU/GPU 最大差 {max}");
}

fn check_gpu_geometry() {
    use raybend::develop::geometry::{CropRect, EditGeometry, largest_centered_rect};

    println!("\n⑩ 确认几何（源像素显影 → GPU 几何 vs CPU 参照）：");
    let (width, height) = (16, 12);
    let mut pixels = Vec::new();
    for y in 0..height {
        for x in 0..width {
            pixels.push([
                x as f32 / (width - 1) as f32,
                y as f32 / (height - 1) as f32,
                ((x + y) as f32 / (width + height - 2) as f32),
            ]);
        }
    }
    let source = WorkingReferenceImage::from_working(
        WorkingImage::from_linear_srgb(width, height, pixels).expect("几何工作源"),
    )
    .expect("几何参考源");
    let cases = [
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
        for sharpen in [false, true] {
            let mut params = DevelopParams::from_values(
                [("exposure".into(), 0.2), ("contrast".into(), 12.0), ("saturation".into(), 8.0)],
                Some(5200.0),
            )
            .unwrap();
            if sharpen {
                params.set("sharpenAmount", 45.0).unwrap();
                params.set("sharpenRadius", 35.0).unwrap();
            }
            let mut preview = WorkingPreview::new(source.clone());
            let frame = preview
                .render(0, &params, &CurveSet::identity(), NrMethod::Fast, None, None, Some(geometry), None)
                .expect("几何 GPU 帧");
            assert!(frame.tone.is_some(), "{label} 不得掉出快速路");
            let developed = render_working_reference(
                &source,
                &WorkingTonePlan::new(&params, &CurveSet::identity()),
                &DevelopStages {
                    sharpen: frame.sharpen.as_ref(),
                    ..Default::default()
                },
            )
            .expect("几何前 CPU 显影");
            let (out_w, out_h, flat) = raybend::develop::geometry::apply_rgb(
                (width, height),
                developed.as_view().rgb,
                geometry,
            )
            .expect("CPU 几何");
            let cpu_image = WorkingImage::from_flat(out_w, out_h, flat).expect("CPU 几何工作图");
            let cpu: Vec<u8> = cpu_image
                .to_rgb16_flat(&srgb_icc().expect("sRGB ICC"))
                .expect("CPU 转 8bit")
                .into_iter()
                .map(|value| ((u32::from(value) + 128) / 257) as u8)
                .collect();

            let mut renderer = OffscreenRenderer::with_image(
                None,
                RenderImage::clone(&frame.image),
                "geometry-offscreen",
            )
            .expect("几何离屏渲染器");
            renderer.set_global_tone(frame.tone.clone());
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
            let max = gpu.iter().zip(cpu.iter()).fold(0_i32, |max, (a, b)| {
                max.max((i32::from(*a) - i32::from(*b)).abs())
            });
            println!("  {label} · 锐化={sharpen} · {out_w}×{out_h} · max={max}");
            assert!(max <= 2, "{label} / 锐化={sharpen} CPU/GPU 最大差 {max}");
        }
    }
}

fn main() -> Result<(), String> {
    let out_dir: PathBuf = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "/tmp/raybend-editor-offscreen".to_string())
        .into();
    std::fs::create_dir_all(&out_dir).map_err(|e| format!("建输出目录失败：{e}"))?;

    let photo = make_photo();
    let mut renderer = OffscreenRenderer::with_image(None, photo, "editor-offscreen")
        .map_err(|e| format!("建离屏渲染器失败（本环境有适配器吗）：{e}"))?;
    let (image_w, image_h) = (renderer.image().width, renderer.image().height);
    println!("合成照片：{image_w}×{image_h}（四块 32×32），洞口底色 = {BACKDROP:?}");

    let mut failures: Vec<String> = Vec::new();
    let mut check = |what: &str, ok: bool, detail: String| {
        if ok {
            println!("  ✓ {what}");
            return;
        }
        println!("  ✗ {what} —— {detail}");
        failures.push(format!("{what}：{detail}"));
    };

    renderer.set_backdrop(BACKDROP.to_clear_color());

    /* ── ① 适合窗口（Fit）：照片居中、两侧留出洞口底色 ─────────────
     *
     * 窗口 128×96、照片 64×64 ⇒ Fit 倍率 = min(128/64, 96/64) = 1.5
     * ⇒ 照片占 x ∈ [16,112]、y ∈ [0,96]；四块的屏幕中心手算如下。
     */
    let size = (128u32, 96u32);
    let mut viewport = Viewport {
        image_size: (image_w, image_h),
        viewport_size: (size.0 as f32, size.1 as f32),
        fit_mode: FitMode::Fit,
        ..Default::default()
    };
    viewport.refit();
    let framed = renderer.render(&viewport, size);
    println!("\n① Fit（窗口 128×96，照片放大 1.5 倍居中）：");
    check(
        "倍率是 1.5（照片宽 96）",
        (viewport.zoom - 1.5).abs() < 1e-4,
        format!("zoom = {}", viewport.zoom),
    );
    check(
        "左上块（屏幕 40,24）是红",
        near(rgba(&framed, size.0, 40, 24), expected(0), 12),
        format!("{:?}", rgba(&framed, size.0, 40, 24)),
    );
    check(
        "右上块（屏幕 88,24）是绿",
        near(rgba(&framed, size.0, 88, 24), expected(1), 12),
        format!("{:?}", rgba(&framed, size.0, 88, 24)),
    );
    check(
        "左下块（屏幕 40,72）是蓝",
        near(rgba(&framed, size.0, 40, 72), expected(2), 12),
        format!("{:?}", rgba(&framed, size.0, 40, 72)),
    );
    check(
        "右下块（屏幕 88,72）是黄",
        near(rgba(&framed, size.0, 88, 72), expected(3), 12),
        format!("{:?}", rgba(&framed, size.0, 88, 72)),
    );
    for x in [8u32, 120] {
        check(
            &format!("左/右留白（屏幕 {x},48）是洞口底色，且不透明"),
            is_backdrop(rgba(&framed, size.0, x, 48)),
            format!(
                "{:?}（期望 {:?}）",
                rgba(&framed, size.0, x, 48),
                [BACKDROP.r, BACKDROP.g, BACKDROP.b, 255]
            ),
        );
    }
    save_png(&out_dir.join("01-fit.png"), &framed, size.0, size.1)?;

    /* ── ② 洞口裁切：洞口之内照画、洞口之外一个像素都不碰 ─────────────
     *
     * 洞口取左上 64×64；`Fill` 倍率 = max(128/64, 96/64) = 2 ⇒ 照片 128×128 居中，
     * 横向溢出：洞口里看到的是照片左上那一片（红块占据 0..64 × 0..64 的一部分）。
     */
    let mut holed = Viewport {
        image_size: (image_w, image_h),
        viewport_size: (size.0 as f32, size.1 as f32),
        clip_rect: Some(ClipRect {
            x: 0.0,
            y: 0.0,
            width: 64.0,
            height: 64.0,
        }),
        fit_mode: FitMode::Fill,
        ..Default::default()
    };
    holed.refit();
    let clipped = renderer.render(&holed, size);
    println!("\n② 洞口（左上 64×64，照片放大 2 倍溢出）：");
    check(
        "洞口里画着照片（16,16 是红块）",
        near(rgba(&clipped, size.0, 16, 16), expected(0), 12),
        format!("{:?}", rgba(&clipped, size.0, 16, 16)),
    );
    check(
        "洞口右边界外一格（68,16）是底色",
        is_backdrop(rgba(&clipped, size.0, 68, 16)),
        format!("{:?}", rgba(&clipped, size.0, 68, 16)),
    );
    check(
        "洞口下边界外一格（16,68）是底色",
        is_backdrop(rgba(&clipped, size.0, 16, 68)),
        format!("{:?}", rgba(&clipped, size.0, 16, 68)),
    );
    save_png(&out_dir.join("02-hole.png"), &clipped, size.0, size.1)?;

    /* ── ③ 1:1：一个图像像素就是一个物理像素 ──────────────────────
     *
     * 窗口 128×96、照片 64×64、倍率 1 ⇒ 照片占 x ∈ [32,96]、y ∈ [16,80]。
     * 图心 = (64,48)，块边界正好在图心（水平 64、垂直 48）——
     * 紧挨着图心的四个像素各自属于四个不同的块，这一条同时验了
     * 「1:1 对齐」与「象限没搞反（上下、左右都不镜像）」。
     */
    let mut one_to_one = Viewport {
        image_size: (image_w, image_h),
        viewport_size: (size.0 as f32, size.1 as f32),
        fit_mode: FitMode::OneToOne,
        ..Default::default()
    };
    one_to_one.refit();
    let actual = renderer.render(&one_to_one, size);
    println!("\n③ 1:1（照片 64×64 居中，图心 = 64,48）：");
    for (x, y, quadrant, name) in [
        (63u32, 47u32, 0usize, "图心左上"),
        (65, 47, 1, "图心右上"),
        (63, 49, 2, "图心左下"),
        (65, 49, 3, "图心右下"),
    ] {
        check(
            &format!("{name}（{x},{y}）· {:?}", expected(quadrant)),
            near(rgba(&actual, size.0, x, y), expected(quadrant), 12),
            format!("{:?}", rgba(&actual, size.0, x, y)),
        );
    }
    check(
        "照片上方（64,8）是底色",
        is_backdrop(rgba(&actual, size.0, 64, 8)),
        format!("{:?}", rgba(&actual, size.0, 64, 8)),
    );
    check(
        "照片下方（64,88）是底色",
        is_backdrop(rgba(&actual, size.0, 64, 88)),
        format!("{:?}", rgba(&actual, size.0, 64, 88)),
    );
    save_png(&out_dir.join("03-one-to-one.png"), &actual, size.0, size.1)?;

    /* ── ④ 逻辑尺寸 ≠ 纹理尺寸：1:1 按**原图**算，不按当前档位 ───────────
     *
     * 这是 M3-W4 修的那条：预览档的纹理是缩小的（长边 1920），而「1:1」
     * 必须是**原图**的一个像素对一个物理像素。这里把纹理换成 32×32
     * （每块 16×16），逻辑尺寸仍是 64×64：
     * ⇒ 1:1 时照片必须占 64×64 物理像素（x ∈ [32,96]、y ∈ [16,80]），
     *   而不是纹理的 32×32（x ∈ [48,80]、y ∈ [32,64]）。
     * 四个块中心仍应是四色（最近邻放大 2 倍，块边界正好落在 32 的倍数上）。
     */
    renderer.set_image(make_half_photo());
    let mut logical = Viewport {
        image_size: (image_w, image_h), // 逻辑尺寸 = 原图 64×64
        viewport_size: (size.0 as f32, size.1 as f32),
        fit_mode: FitMode::OneToOne,
        ..Default::default()
    };
    logical.refit();
    let downscaled = renderer.render(&logical, size);
    println!("\n④ 逻辑尺寸 ≠ 纹理尺寸（纹理 32×32、逻辑 64×64）：");
    check(
        "照片边界按逻辑尺寸：左边界外一格（30,40）是底色",
        is_backdrop(rgba(&downscaled, size.0, 30, 40)),
        format!("{:?}", rgba(&downscaled, size.0, 30, 40)),
    );
    check(
        "照片边界按逻辑尺寸：右边界外一格（97,40）是底色",
        is_backdrop(rgba(&downscaled, size.0, 97, 40)),
        format!("{:?}", rgba(&downscaled, size.0, 97, 40)),
    );
    for (x, y, quadrant, name) in [
        (40u32, 24u32, 0usize, "左上块中心"),
        (88, 24, 1, "右上块中心"),
        (40, 72, 2, "左下块中心"),
        (88, 72, 3, "右下块中心"),
    ] {
        check(
            &format!("{name}（{x},{y}）· {:?}", expected(quadrant)),
            near(rgba(&downscaled, size.0, x, y), expected(quadrant), 12),
            format!("{:?}", rgba(&downscaled, size.0, x, y)),
        );
    }
    save_png(&out_dir.join("04-logical-size.png"), &downscaled, size.0, size.1)?;
    renderer.set_image(make_photo()); // 还原，别把状态留给后来的人
    check_gpu_geometry();
    check_area_layers();
    check_gpu_sharpen();
    check_sharpen_reuse();
    check_gpu_local_tone();
    check_gpu_area_local_tone();

    println!("\nPNG 已写入 {}", out_dir.display());
    if failures.is_empty() {
        println!("全部断言通过。");
        return Ok(());
    }
    Err(format!(
        "{} 条断言没过：\n- {}",
        failures.len(),
        failures.join("\n- ")
    ))
}
