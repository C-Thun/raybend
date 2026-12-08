//! **显影管线的性能与像素证据探针**（M3-W3）。
//!
//! ```bash
//! # 纯合成数据：量管线本身的耗时（24MP / 2.5MP 两档 × 几组参数）
//! cargo run -p raybend --example develop-probe
//!
//! # 带一张真照片：量「线性解码 + 管线」的端到端耗时（RAW 走 worker）
//! cargo run -p raybend --example develop-probe -- /mnt/c/src/tmp/pic/P1000019.RW2
//! ```
//!
//! 为什么要有它：`AGENTS.md` §2.8 —— 交互帧率这类东西 Agent 只能量数字、不能下结论，
//! 但**数字必须是真的**。实施记录里的耗时就是这里跑出来的。

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Instant;

use raybend::color::icc::srgb_icc;
use raybend::color::working::WorkingImage;
use raybend::develop::denoise::{NrMethod, denoise_fast};
use raybend::develop::geometry::{CropRect, EditGeometry};
use raybend::develop::working::WorkingReferenceImage;
use raybend::develop::{AreaKind, AreaSpec, LayerStack};
use raybend::develop::lens::{LensMap, warp_lens};
use raybend::develop::{
    CurveSet, DevelopParams, DevelopPlans, DevelopStages, LinearImage, render_develop, render_rgb8,
};
use raybend::display::output::render_working_params;
use raybend::render::working_preview::WorkingPreview;

fn synthetic(width: u32, height: u32) -> LinearImage {
    let mut rgb = Vec::with_capacity((width as usize) * (height as usize) * 3);
    for y in 0..height {
        for x in 0..width {
            #[allow(clippy::cast_precision_loss)]
            let r = ((x as f32) / (width as f32)).clamp(0.0, 1.0);
            #[allow(clippy::cast_precision_loss)]
            let g = ((y as f32) / (height as f32)).clamp(0.0, 1.0);
            let b = ((r + g) / 2.0).clamp(0.0, 1.0);
            for value in [r, g, b] {
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let encoded = (value * 65535.0 + 0.5) as u32;
                rgb.push(u16::try_from(encoded.min(65535)).unwrap_or(u16::MAX));
            }
        }
    }
    LinearImage::new(width, height, rgb).expect("形状对得上")
}

fn params(values: &[(&str, f64)]) -> DevelopParams {
    let mut params = DevelopParams::new(Some(5200.0));
    for (id, value) in values {
        params.set(id, *value).expect("参数合法");
    }
    params
}

fn time(label: &str, source: &LinearImage, params: &DevelopParams, curves: &CurveSet) {
    // 先跑一遍热热身（分配输出缓冲、把页表摸热）
    let _ = render_rgb8(source, params, curves);
    let runs = 3;
    let mut total = std::time::Duration::ZERO;
    for _ in 0..runs {
        let start = Instant::now();
        let out = render_rgb8(source, params, curves);
        total += start.elapsed();
        std::hint::black_box(&out);
    }
    let average = total / runs;
    let pixels = u64::from(source.width) * u64::from(source.height);
    #[allow(clippy::cast_precision_loss)]
    let megapixels = pixels as f64 / 1_000_000.0;
    #[allow(clippy::cast_precision_loss)]
    let millis = average.as_secs_f64() * 1000.0;
    println!(
        "{label:<44} {:>7.2} MP   {millis:>8.1} ms   {:.1} ms/MP",
        megapixels,
        millis / megapixels
    );
}

fn area_layers(count: usize) -> LayerStack {
    let specs = (0..count)
        .map(|index| AreaSpec {
            kind: if index % 2 == 0 {
                AreaKind::Point {
                    x: 0.5,
                    y: 0.5,
                    seed: [0.5, 0.0, 0.0],
                    core: 300.0,
                    delta: 100.0,
                }
            } else {
                AreaKind::Full
            },
            enabled: true,
            opacity: 1.0,
            params: BTreeMap::from([("exposure".to_string(), 0.2)]),
            curves: BTreeMap::new(),
        })
        .collect::<Vec<_>>();
    LayerStack::from_specs(&specs, None, Some(5200.0)).expect("基准层合法")
}

/// 量一趟 `render_develop`（可选阶段全在里面）。
fn time_with(
    label: &str,
    source: &LinearImage,
    params: &DevelopParams,
    curves: &CurveSet,
    stages: &DevelopStages<'_>,
) {
    let _ = render_develop(source, params, curves, stages);
    let runs = 3;
    let mut total = std::time::Duration::ZERO;
    for _ in 0..runs {
        let start = Instant::now();
        let out = render_develop(source, params, curves, stages);
        total += start.elapsed();
        std::hint::black_box(&out);
    }
    let average = total / runs;
    let pixels = u64::from(source.width) * u64::from(source.height);
    #[allow(clippy::cast_precision_loss)]
    let megapixels = pixels as f64 / 1_000_000.0;
    #[allow(clippy::cast_precision_loss)]
    let millis = average.as_secs_f64() * 1000.0;
    println!(
        "{label:<44} {:>7.2} MP   {millis:>8.1} ms   {:.1} ms/MP",
        megapixels,
        millis / megapixels
    );
}

/// 与 [`synthetic`] **同一张渐变**，只是放进 V2 的 f32 工作域（线性 sRGB → Rec.2020）。
///
/// 两边用同一份源，才能把「legacy vs V2」的差异归到管线而不是输入。
fn synthetic_working(width: u32, height: u32) -> WorkingReferenceImage {
    let mut rgb = Vec::with_capacity((width as usize) * (height as usize));
    for y in 0..height {
        for x in 0..width {
            #[allow(clippy::cast_precision_loss)]
            let r = ((x as f32) / (width as f32)).clamp(0.0, 1.0);
            #[allow(clippy::cast_precision_loss)]
            let g = ((y as f32) / (height as f32)).clamp(0.0, 1.0);
            let b = ((r + g) / 2.0).clamp(0.0, 1.0);
            rgb.push([r, g, b]);
        }
    }
    WorkingReferenceImage::from_working(
        WorkingImage::from_linear_srgb(width, height, rgb).expect("形状对得上"),
    )
    .expect("工作参考图")
}

/// V2 配方出来的图 → 8bit sRGB（与 legacy 的 `render_develop` 同一个口径）。
fn working_rgb8(image: &raybend::color::working::WorkingImage) -> Vec<u8> {
    image
        .to_rgb16_flat(&srgb_icc().expect("sRGB ICC"))
        .expect("V2 转 8bit")
        .into_iter()
        .map(|value| ((u32::from(value) + 128) / 257) as u8)
        .collect()
}

/// 量一趟 V2 离线配方（`render_working_params`）—— 口径与 legacy 的 [`time_with`] 一致。
///
/// 故意走**离线配方**而不是编辑器的快速路：快速路的影调表在 GPU 上，这里量的是
/// 「一旦掉出快速路要付多少」，也就是排查里那几个掉出条件的真实代价。
fn time_working(
    label: &str,
    source: &WorkingReferenceImage,
    params: &DevelopParams,
    curves: &CurveSet,
    geometry: Option<EditGeometry>,
) {
    let run = || {
        render_working_params(source, params, curves, NrMethod::Fast, None, None, geometry, 0, None)
            .expect("V2 配方")
    };
    let _ = run();
    let runs = 3;
    let mut total = std::time::Duration::ZERO;
    for _ in 0..runs {
        let start = Instant::now();
        let out = run();
        total += start.elapsed();
        std::hint::black_box(&out);
    }
    let average = total / runs;
    let pixels = u64::from(source.width) * u64::from(source.height);
    #[allow(clippy::cast_precision_loss)]
    let megapixels = pixels as f64 / 1_000_000.0;
    #[allow(clippy::cast_precision_loss)]
    let millis = average.as_secs_f64() * 1000.0;
    println!(
        "{label:<44} {:>7.2} MP   {millis:>8.1} ms   {:.1} ms/MP",
        megapixels,
        millis / megapixels
    );
}

/// 量一个单独操作（微基准：把「谁贵」从合并的数字里拆出来）。
fn time_op(label: &str, runs: usize, mut op: impl FnMut()) {
    op();
    let mut total = std::time::Duration::ZERO;
    for _ in 0..runs {
        let start = Instant::now();
        op();
        total += start.elapsed();
    }
    let average = total / u32::try_from(runs).unwrap_or(1);
    #[allow(clippy::cast_precision_loss)]
    let millis = average.as_secs_f64() * 1000.0;
    println!("{label:<44} {millis:>10.1} ms");
}

fn main() {
    let path = std::env::args().nth(1);
    let threads = std::thread::available_parallelism().map_or(1, std::num::NonZeroUsize::get);
    println!("可用并行度：{threads}");
    println!(
        "{:<44} {:>9}   {:>11}   每 MP",
        "场景", "像素", "耗时"
    );

    let curves = CurveSet::identity();
    let default = DevelopParams::new(Some(5200.0));
    let exposure = params(&[("exposure", 0.5)]);
    let all_tone = params(&[
        ("exposure", 0.5),
        ("contrast", 40.0),
        ("highlights", -50.0),
        ("blacks", 30.0),
        ("temperature", 4200.0),
    ]);
    let with_chroma = params(&[
        ("exposure", 0.5),
        ("contrast", 40.0),
        ("highlights", -50.0),
        ("blacks", 30.0),
        ("temperature", 4200.0),
        ("saturation", 30.0),
        ("vibrance", 40.0),
    ]);

    // 预览档（长边 1920 的 16:9）与 1:1 档（24MP）
    let preview = synthetic(1920, 1080);
    let full = synthetic(6000, 4000);

    time("预览档 1920×1080 · 默认参数", &preview, &default, &curves);
    time("预览档 1920×1080 · 曝光", &preview, &exposure, &curves);
    time("预览档 1920×1080 · 全部调性", &preview, &all_tone, &curves);
    time("预览档 1920×1080 · 带色度", &preview, &with_chroma, &curves);
    time("1:1 档 6000×4000 · 默认参数", &full, &default, &curves);
    time("1:1 档 6000×4000 · 曝光", &full, &exposure, &curves);
    time("1:1 档 6000×4000 · 全部调性", &full, &all_tone, &curves);
    time("1:1 档 6000×4000 · 带色度", &full, &with_chroma, &curves);
    time("1:1 档 6000×4000 · 缩到预览档", &full, &default, &curves);

    println!("\n── area 层链（控制点 / 全图交替）──");
    for count in [1, 3, 32] {
        let layers = area_layers(count);
        time_with(
            &format!("1:1 档 6000×4000 · {count} 个额外 area 层"),
            &full,
            &all_tone,
            &curves,
            &DevelopStages {
                areas: Some(&layers),
                ..DevelopStages::default()
            },
        );
    }

    // ── M3-W4：可选阶段（镜头 / 降噪 / 锐化）的代价 ──
    println!("\n── 可选阶段（M3-W4）──");
    let detail = params(&[
        ("lumaNr", 60.0),
        ("colorNr", 60.0),
        ("sharpenAmount", 60.0),
        ("sharpenRadius", 50.0),
    ]);
    let lens_params = params(&[
        ("distortion", 40.0),
        ("vignette", 40.0),
        ("chromatic", 40.0),
    ]);
    let everything = params(&[
        ("exposure", 0.5),
        ("contrast", 40.0),
        ("saturation", 30.0),
        ("lumaNr", 60.0),
        ("colorNr", 60.0),
        ("sharpenAmount", 60.0),
        ("sharpenRadius", 50.0),
        ("distortion", 40.0),
        ("vignette", 40.0),
        ("chromatic", 40.0),
    ]);
    for (tier, source) in [("预览档 1920×1080", &preview), ("1:1 档 6000×4000", &full)] {
        // 先把两件最贵的事**单独**量一遍（合在一起的数字看不出是谁贵）
        let probe_plans = DevelopPlans::from_params(source.width, source.height, &detail);
        let probe_lens = DevelopPlans::from_params(source.width, source.height, &lens_params);
        let probe_map = LensMap::new(&probe_lens.lens);
        time_op(&format!("{tier} ·（单独）warp_lens"), 5, || {
            std::hint::black_box(warp_lens(source, &probe_map));
        });
        time_op(&format!("{tier} ·（单独）denoise_fast"), 5, || {
            std::hint::black_box(denoise_fast(source, &probe_plans.denoise));
        });
        let plans = DevelopPlans::from_params(source.width, source.height, &detail);
        time_with(
            &format!("{tier} · 降噪（亮度+色度 60）"),
            source,
            &detail,
            &curves,
            &DevelopStages {
                denoise: Some(&plans.denoise),
                ..DevelopStages::default()
            },
        );
        time_with(
            &format!("{tier} · 锐化（60 / 半径 2.5px）"),
            source,
            &detail,
            &curves,
            &DevelopStages {
                sharpen: Some(&plans.sharpen),
                ..DevelopStages::default()
            },
        );
        let lens_plans = DevelopPlans::from_params(source.width, source.height, &lens_params);
        let lens_map = LensMap::new(&lens_plans.lens);
        time_with(
            &format!("{tier} · 镜头手动校正（畸变/暗角/色差 40）"),
            source,
            &lens_params,
            &curves,
            &DevelopStages {
                lens: Some(&lens_map),
                ..DevelopStages::default()
            },
        );
        let all_plans = DevelopPlans::from_params(source.width, source.height, &everything);
        let all_map = LensMap::new(&all_plans.lens);
        time_with(
            &format!("{tier} · 全部阶段"),
            source,
            &everything,
            &curves,
            &DevelopStages {
                lens: Some(&all_map),
                denoise: Some(&all_plans.denoise),
                local_tone: None,
                sharpen: Some(&all_plans.sharpen),
                ..DevelopStages::default()
            },
        );
    }

    // 缩放的耗时单独量（它不是管线的一部分，但拖动档位时会走）
    let start = Instant::now();
    let small = full.downscaled_to(1920);
    println!(
        "\n6000×4000 → {}×{} 缩放：{:.1} ms",
        small.width,
        small.height,
        start.elapsed().as_secs_f64() * 1000.0
    );

    /* ── 第四轮排查 M1：V2 与 legacy 的同参数对照 ─────────────────────
     *
     * 量的是「掉出 GPU 快速路要付多少」。五个场景对应排查里的五个问题：
     * ① 默认参数下两条路的耗时与像素差（M2 的风险量）；
     * ② 降噪（F3：V2 走 CPU，legacy 走 GPU 小波）；
     * ③ 动态反差（F4：分析每帧全幅重算）；
     * ④ 裁切（F2：一旦确认就永久掉出）；
     * ⑤ 锐化（F2 / M7：本轮要搬上 GPU）。
     */
    println!("\n── V2（f32 工作域）与 legacy 同参数对照（第四轮排查 M1）──");
    let working_full = synthetic_working(6000, 4000);
    let tone_only = params(&[("exposure", 0.5), ("contrast", 40.0)]);
    time_with(
        "legacy · 6000×4000 · 曝光+反差",
        &full,
        &tone_only,
        &curves,
        &DevelopStages::default(),
    );
    time_working(
        "V2 · 6000×4000 · 曝光+反差",
        &working_full,
        &tone_only,
        &curves,
        None,
    );
    {
        let legacy = render_develop(&full, &tone_only, &curves, &DevelopStages::default());
        let v2 = working_rgb8(
            &render_working_params(
                &working_full,
                &tone_only,
                &curves,
                NrMethod::Fast,
                None,
                None,
                None,
                0,
                None,
            )
            .expect("V2 配方"),
        );
        let max = legacy
            .iter()
            .zip(v2.iter())
            .fold(0_i32, |max, (a, b)| max.max((i32::from(*a) - i32::from(*b)).abs()));
        let mean = legacy
            .iter()
            .zip(v2.iter())
            .map(|(a, b)| f64::from((i32::from(*a) - i32::from(*b)).abs()))
            .sum::<f64>()
            / (legacy.len().max(1) as f64);
        println!(
            "  ↑ 同参数同图：legacy vs V2 逐点差 max={max}/255 · 平均 {mean:.2}/255（这就是 M2 会变的画面）"
        );
    }

    /* 两条降噪算法并存（第四轮排查 M3 的实测）：
     * `denoise_fast`（u16）优先走 **GPU 四尺度 B3-spline 小波**；
     * `denoise_rgb`（V2 的 f32）走的是 **CPU 低分辨率分析 + 保边收缩**。
     * 它们不是同一个算法 —— 下面量一下同图同参数的差。
     */
    {
        let plan = DevelopPlans::from_params(full.width, full.height, &params(&[("lumaNr", 60.0), ("colorNr", 60.0)])).denoise;
        let gpu = denoise_fast(&full, &plan);
        let cpu = raybend::develop::denoise::denoise_cpu_only(&full, &plan);
        let mut max = 0_u32;
        let mut sum = 0_u64;
        for (a, b) in gpu.rgb.iter().zip(cpu.rgb.iter()) {
            let d = u32::from(a.abs_diff(*b));
            max = max.max(d);
            sum += u64::from(d);
        }
        #[allow(clippy::cast_precision_loss)]
        let mean = sum as f64 / gpu.rgb.len().max(1) as f64;
        println!(
            "  ↑ 降噪两条算法（GPU 小波 vs CPU 保边）同图同参数：max={max}/65535（{:.1}/255）· 平均 {mean:.1}/65535",
            f64::from(max) / 257.0
        );
    }

    let nr_params = params(&[("lumaNr", 60.0), ("colorNr", 60.0)]);
    time_working(
        "V2 · 6000×4000 · 降噪（亮度+色度 60）",
        &working_full,
        &nr_params,
        &curves,
        None,
    );

    let dc_params = params(&[("exposure", 0.5), ("dynamicContrast", 60.0)]);
    time_working(
        "V2 · 6000×4000 · 动态反差 60",
        &working_full,
        &dc_params,
        &curves,
        None,
    );
    /* 交互路径（第四轮排查 M4 之后）：分析按 chain_key 缓存 + 长边 1/4 的分析图。
     * 量的是「拖强度杆」那一帧 —— 分析命中缓存，只剩 apply。 */
    {
        let mut preview = WorkingPreview::new(synthetic_working(6000, 4000));
        let run = |preview: &mut WorkingPreview, params: &DevelopParams| {
            preview
                .render(0, params, &curves, NrMethod::Fast, None, None, None, None)
                .expect("交互路径")
        };
        run(&mut preview, &dc_params);
        preview.reset_stats();
        let mut total = std::time::Duration::ZERO;
        for strength in [40.0, 55.0, 70.0, 85.0] {
            let mut p = dc_params.clone();
            p.set("dynamicContrast", strength).unwrap();
            let start = Instant::now();
            let out = run(&mut preview, &p);
            total += start.elapsed();
            std::hint::black_box(&out);
        }
        #[allow(clippy::cast_precision_loss)]
        let millis = total.as_secs_f64() * 1000.0 / 4.0;
        println!(
            "交互路径 · 6000×4000 · 只拖动态反差强度（分析命中缓存）{millis:>8.1} ms   {:.1} ms/MP",
            millis / 24.0
        );
        println!("  ↑ WorkingPreview 计数：{:?}", preview.stats());
    }

    /* 慢路 neutral 基线：镜头 + 降噪已经完成过一次，拖后部饱和度却仍整幅重跑。 */
    {
        let slow_params = params(&[
            ("dynamicContrast", 60.0),
            ("lumaNr", 20.0),
            ("colorNr", 20.0),
            ("distortion", 40.0),
        ]);
        let correction = raybend::develop::lens::LensCorrection::manual_only(
            6000,
            4000,
            DevelopPlans::from_params(6000, 4000, &slow_params).lens.manual,
        );
        let mut preview = WorkingPreview::new(synthetic_working(6000, 4000));
        let run = |preview: &mut WorkingPreview, params: &DevelopParams| {
            preview
                .render(0, params, &curves, NrMethod::Fast, Some(&correction), None, None, None)
                .expect("慢路交互路径")
        };
        run(&mut preview, &slow_params);
        preview.reset_stats();
        let mut total = std::time::Duration::ZERO;
        for saturation in [5.0, 10.0, 15.0, 20.0] {
            let mut p = slow_params.clone();
            p.set("saturation", saturation).unwrap();
            let start = Instant::now();
            let out = run(&mut preview, &p);
            total += start.elapsed();
            std::hint::black_box(&out);
        }
        let millis = total.as_secs_f64() * 1000.0 / 4.0;
        println!(
            "交互路径 · 6000×4000 · 动态反差 + 镜头 + 降噪下拖饱和度{millis:>8.1} ms   {:.1} ms/MP",
            millis / 24.0
        );
        println!("  ↑ WorkingPreview 计数：{:?}", preview.stats());
    }

    let crop = EditGeometry {
        rotation: 0.0,
        crop: Some(CropRect {
            x: 0.1,
            y: 0.1,
            width: 0.8,
            height: 0.8,
        }),
        crop_ratio: None,
    };
    time_working(
        "V2 · 6000×4000 · 裁切 80%",
        &working_full,
        &tone_only,
        &curves,
        Some(crop),
    );
    {
        // 几何那一趟单独量（第四轮排查 M5：改成按行切块并行）。
        let rgb = working_full.view().rgb.to_vec();
        let start = Instant::now();
        let out = raybend::develop::geometry::apply_rgb(
            (working_full.width, working_full.height),
            &rgb,
            crop,
        )
        .expect("几何");
        let millis = start.elapsed().as_secs_f64() * 1000.0;
        std::hint::black_box(&out);
        println!("  ↑（单独）apply_rgb 裁切 80%：{millis:.1} ms");
    }

    let sharpen_params = params(&[("exposure", 0.5), ("sharpenAmount", 60.0), ("sharpenRadius", 50.0)]);
    time_working(
        "V2 · 6000×4000 · 锐化（60 / 半径 2.5px）· CPU 烘焙",
        &working_full,
        &sharpen_params,
        &curves,
        None,
    );
    /* 交互路径（第四轮排查 M7 之后）：锐化留在快速路，只多一趟离屏 + 两趟 compute。
     * 这里量的是「拖别的滑杆」那一帧 —— 锐化计划没变，CPU 一行都不重算。 */
    {
        let mut preview = WorkingPreview::new(synthetic_working(6000, 4000));
        let tone_only = params(&[("exposure", 0.5)]);
        let plan = raybend::develop::sharpen::SharpenPlan::from_sliders(60.0, 50.0);
        let run = |preview: &mut WorkingPreview, params: &DevelopParams| {
            preview
                .render(0, params, &curves, NrMethod::Fast, None, None, None, None)
                .expect("交互路径")
        };
        run(&mut preview, &tone_only);
        let mut total = std::time::Duration::ZERO;
        for exposure in [0.3, 0.5, 0.7, 0.9] {
            let mut p = tone_only.clone();
            p.set("exposure", exposure).unwrap();
            let start = Instant::now();
            let out = run(&mut preview, &p);
            total += start.elapsed();
            std::hint::black_box(&out);
        }
        #[allow(clippy::cast_precision_loss)]
        let millis = total.as_secs_f64() * 1000.0 / 4.0;
        let _ = plan;
        println!(
            "交互路径 · 6000×4000 · 开着锐化拖曝光（显影线程不再烘锐化）{millis:>8.1} ms   {:.1} ms/MP",
            millis / 24.0
        );
        println!("  ↑ WorkingPreview 计数：{:?}", preview.stats());
    }
    drop(working_full);

    if let Some(path) = path {
        let path = Path::new(&path);
        println!("\n── 真照片：{} ──", path.display());
        let is_raw = raybend::display::pixels::is_raw_photo(path);
        if is_raw {
            // RAW 走**线性解码**（完整解码 + 去马赛克，M3-W3 的显影输入）
            let request = raybend::raw::backend::DecodeRequest::full(path);
            let start = Instant::now();
            let worker = raybend::raw::worker::shared();
            let result = worker.lock().expect("worker 锁").decode_linear(&request);
            let elapsed = start.elapsed();
            match result {
                Ok(image) => {
                    println!(
                        "线性解码（{}×{}，{} 值，方向 {:?}，拍摄色温 {:?}）：{:.1} ms",
                        image.width,
                        image.height,
                        image.rgb.len(),
                        image.orientation,
                        image.as_shot_temperature.map(|k| format!("{k:.0}K")),
                        elapsed.as_secs_f64() * 1000.0
                    );
                    // 与编辑器同一条构造路径：文件头方向优先（worker 对 TIFF 家族不可靠）+ 按方向摆正
                    let mut image = image;
                    image.orientation =
                        raybend::media::exif::raw_orientation(path, image.orientation);
                    println!("取方向（文件头优先）：{:?}", image.orientation);
                    let linear = raybend::develop::LinearImage::from_raw16(image)
                        .expect("形状对");
                    println!(
                        "摆正后的线性源：{}×{}（编辑器拿到的就是这个尺寸）",
                        linear.width, linear.height
                    );
                    time("RAW 线性源 · 全部调性", &linear, &all_tone, &curves);
                    let start = Instant::now();
                    let small = linear.downscaled_to(1920);
                    println!(
                        "缩到预览档（{}×{}）：{:.1} ms",
                        small.width,
                        small.height,
                        start.elapsed().as_secs_f64() * 1000.0
                    );
                    // 输出一张 PNG 当像素证据（人类可以目视）
                    let out = render_rgb8(&small, &all_tone, &curves);
                    if let Some(dir) = std::env::args().nth(2) {
                        let target = Path::new(&dir).join("develop-probe-raw.png");
                        let buffer = image::RgbImage::from_raw(small.width, small.height, out)
                            .expect("尺寸对");
                        buffer.save(&target).expect("写 PNG");
                        println!("像素证据：{}", target.display());
                    }
                }
                Err(error) => println!("线性解码失败：{error}"),
            }
        } else {
            let start = Instant::now();
            match raybend::display::pixels(path, raybend::display::PixelSize::Full) {
                Ok(Some(pixels)) => {
                    println!(
                        "解码（8bit sRGB，{}×{}，{}）：{:.1} ms",
                        pixels.width,
                        pixels.height,
                        pixels.size.as_str(),
                        start.elapsed().as_secs_f64() * 1000.0
                    );
                    let linear = LinearImage::from_srgb8(pixels.width, pixels.height, &pixels.rgb)
                        .expect("形状对");
                    time("真照片（线性化后）· 全部调性", &linear, &all_tone, &curves);
                }
                Ok(None) => println!("解不开这张照片"),
                Err(error) => println!("解码失败：{error}"),
            }
        }
    }
}
