//! spike 的着色器（WGSL 属于 Rust 侧，前端不接触 —— `AGENTS.md` §6.1 红线 #3）。
//!
//! 一张图的四边形：顶点位置**直接用逻辑图像像素坐标**（0..w, 0..h），
//! 由 [`crate::render::viewport::Viewport::matrix`] 算出的矩阵搬到 NDC。
//! 这样视口变换只有**一处**（Rust 的 `Viewport`），着色器里没有第二套数学 ——
//! 覆盖层要复用同一套时，直接拿同一个矩阵就行。
//!
//! 顶点不用顶点缓冲：4 个角由 `vertex_index` 现场算（三角带顺序 TL/TR/BL/BR）。
//! 少一个缓冲就少一处能写错的地方。

struct Uniforms {
    /// 图像像素 → NDC（列主序，`Viewport::matrix()` 直接喂进来）
    transform: mat4x4<f32>,
    /*
     * `.x` = 整体不透明度，`.yzw` 未用。
     *
     * 刻意写成 `vec4` 而不是 `f32 + vec3`：**uniform 的 vec3 要 16 字节对齐**，
     * 于是那个写法实际占 96 字节（f32 在 64、vec3 被迫挪到 80）——
     * 而 Rust 侧按 80 分配，wgpu 在**绘制时**报「bound with size 80 where the shader expects 96」。
     * 这个错就是离屏冒烟抓到的。用 vec4 则 64 + 16 = 80，两边一眼对得上。
     */
    params: vec4<f32>,
    /*
     * `.xy` = **逻辑图像尺寸**（原图 / 解码尺寸，图像像素）。
     *
     * 顶点用它铺四边形，**不是** `textureDimensions(image)`：当前纹理可能只是预览档（长边 1920），
     * 逻辑尺寸却是 6000 —— 按纹理尺寸铺，「1:1」就变成「预览图的 1:1」（2026-09-24 修）。
     * 纹理只是当前清晰度，UV 仍是 0..1，拉伸与否由这个尺寸决定。
     */
    image_size: vec4<f32>,
    /// 原图纹理尺寸；几何采样与输出画幅分开，不能拿裁切后的尺寸当源尺寸。
    source_size: vec4<f32>,
    /// 旋转后水平裁切框 `(x, y, width, height)`，按原图宽高归一化。
    geometry_crop: vec4<f32>,
    /// `(sin, cos, enabled, 0)`；enabled=0 时保持既有采样路径逐位不变。
    geometry_params: vec4<f32>,
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var image: texture_2d<f32>;
@group(0) @binding(2) var image_sampler: sampler;
// Bound to each image separately: compare images may use different process versions.
@group(0) @binding(3) var<uniform> image_config: vec4<f32>;

struct DisplayTransform {
    row0: vec4<f32>, row1: vec4<f32>, row2: vec4<f32>, params: vec4<f32>,
};
@group(1) @binding(0) var<uniform> display: DisplayTransform;
@group(1) @binding(1) var display_trc: texture_2d<f32>;
@group(1) @binding(2) var display_clut: texture_3d<f32>;
@group(1) @binding(3) var display_sampler: sampler;

struct IccCurve { head:vec4<f32>, tail:vec4<f32>, };
struct IccNative { row0:vec4<f32>,row1:vec4<f32>,row2:vec4<f32>,curves:array<IccCurve,9>,params:vec4<f32>, };
@group(1) @binding(4) var<uniform> icc_native:IccNative;
@group(1) @binding(5) var icc_native_clut:texture_3d<f32>;

struct ToneConfig {
    gains: vec4<f32>, params: vec4<f32>, low: vec4<f32>, high: vec4<f32>,
};
@group(2) @binding(0) var<uniform> tone: ToneConfig;
@group(2) @binding(1) var tone_table: texture_2d<f32>;

struct AreaConfig {
    params: vec4<f32>,
    layers: array<vec4<f32>, 231>,
};
@group(2) @binding(2) var<uniform> area: AreaConfig;
@group(2) @binding(3) var area_linear: texture_2d_array<f32>;
@group(2) @binding(4) var area_display: texture_2d_array<f32>;
@group(2) @binding(5) var area_baseline: texture_2d_array<f32>;
@group(2) @binding(6) var area_extended_linear: texture_2d_array<f32>;
@group(2) @binding(7) var area_extended_display: texture_2d_array<f32>;

struct LocalToneConfig {
    first: vec4<f32>,
    second: vec4<f32>,
    third: vec4<f32>,
    reserved: vec4<f32>,
};
@group(2) @binding(8) var local_planes: texture_2d_array<f32>;
@group(2) @binding(9) var<uniform> local_tone: LocalToneConfig;

struct ProofConfig {
    forward0: vec4<f32>, forward1: vec4<f32>, forward2: vec4<f32>,
    backward0: vec4<f32>, backward1: vec4<f32>, backward2: vec4<f32>, params: vec4<f32>,
};
@group(3) @binding(0) var<uniform> proof: ProofConfig;

/*
 * 创意 LUT 链（`.cube` / Hald）：与 `crates/raybend/src/render/creative_lut.rs` **逐字段对应**。
 * 挂在 group 0 的 4..7 —— WebGPU 的 `max_bind_groups` 默认只有 4，开不了 `group(4)`；
 * 而「这张图有没有 LUT」本来就属于图像绑定组（参照帧自己有一套，不套 LUT）。
 *
 * 整条链只用**一张 3D 图集**（每层一段带边界复制的 Z）+ **一张 shaper 二维数组**，
 * 所以层数不受采样器/纹理绑定上限约束（上限 8 是数据层的决定）。
 * `.params`：x = 有链，y = 层数，z = 每层 slot 深度（片）。
 * `.layers`：每层 3 个 vec4 ——
 *   [0] `(domain_min.xyz, domain_max.x)`
 *   [1] `(domain_max.yz, n, strength)`
 *   [2] `(z_offset, shaper_len, has_cube, 0)`
 * 关闭时绑的是 1×1×1 占位 + 层数 0：着色器早退，一次采样都不做。
 */
struct CreativeLut {
    params: vec4<f32>,
    layers: array<vec4<f32>, 24>,
};
@group(0) @binding(4) var<uniform> lut: CreativeLut;
@group(0) @binding(5) var lut_cube: texture_3d<f32>;
@group(0) @binding(6) var lut_shaper: texture_2d_array<f32>;
@group(0) @binding(7) var lut_sampler: sampler;
/// 旋转/裁切始终需要双线性；不能沿用 1:1 原图的最近邻放大采样器。
@group(0) @binding(8) var geometry_sampler: sampler;

fn signed_encode(value: f32) -> f32 {
    let v = abs(value);
    if v <= 0.0031308 { return value * 12.92; }
    return sign(value) * (1.055 * pow(v, 1.0 / 2.4) - 0.055);
}
fn signed_decode(value: f32) -> f32 {
    let v = abs(value);
    if v <= 0.04045 { return value / 12.92; }
    return sign(value) * pow((v + 0.055) / 1.055, 2.4);
}
fn tone_lookup(position: f32, row: i32, channel: u32) -> f32 {
    let size=vec2<f32>(textureDimensions(tone_table));
    let uv=vec2<f32>((clamp(position,0.0,1.0)*(size.x-1.0)+0.5)/size.x,(f32(row)+0.5)/size.y);
    return textureSampleLevel(tone_table,image_sampler,uv,0.0)[channel];
}
fn tone_channel(value: f32, channel: u32) -> f32 {
    if value >= 0.0 && value <= 1.0 {
        var shaped = 0.5 * sqrt(2.0 * value);
        if value > 0.5 { shaped = 1.0 - 0.5 * sqrt(2.0 * (1.0 - value)); }
        return tone_lookup(shaped, 0, channel);
    }
    let encoded = signed_encode(value);
    if encoded < -4.0 { let result=encoded+tone.low[channel];if tone.params.w>0.5 {return signed_decode(result);}return result; }
    if encoded > 4.0 { let result=encoded+tone.high[channel];if tone.params.w>0.5 {return signed_decode(result);}return result; }
    return tone_lookup((encoded + 4.0) / 8.0, 1, channel);
}
fn decode_encoded(value:f32)->f32 {
    if abs(value)<=0.04045 {return value/12.92;}
    if abs(value)>4.0 {return signed_decode(value);}
    return tone_lookup((value+4.0)/8.0,2,0u);
}
fn adjust_global(working: vec3<f32>, tone_on: bool, uv: vec2<f32>) -> vec3<f32> {
    // `tone.params.x` = 影调资源存在（`GpuTone::set(Some)`），`tone_on` = **这一帧**该不该套影调
    // （参照帧的图像配置把它关掉）。两个都关且没有 LUT 时**原样返回**：
    // 不坐一次 from/to Rec2020 的往返（那会改动末位）。
    let tone_active = tone_on && tone.params.x > 0.5;
    let area_active = tone_on && area.params.x > 0.5;
    if !tone_active && !area_active && lut.params.x < 0.5 { return working; }
    var rgb = from_rec2020(working);
    if area_active {
        // area 链在默认层的位置内嵌 LUT；不能再在外层重复应用。
        rgb = adjust_area(rgb, uv);
        return to_rec2020(rgb);
    }
    if tone_active { rgb = adjust_srgb(rgb); }
    rgb = apply_creative_lut(rgb);
    return to_rec2020(rgb);
}

/// 全局影调 + 曲线 + 色度调整，**在 sRGB 线性域**进出。
///
/// 拆出来是为了让创意 LUT 落在与 CPU 完全相同的位置：
/// `WorkingTonePlan::display_reference` 出来的就是 sRGB 线性值，LUT 在它的编码域里求值，
/// 之后才转到 Rec.2020（`render_working_reference` 的最后一步）。
fn adjust_srgb(rgb_in: vec3<f32>) -> vec3<f32> {
    let input = rgb_in * tone.gains.xyz;
    var rgb = vec3<f32>(tone_channel(input.r, 0u), tone_channel(input.g, 1u), tone_channel(input.b, 2u));
    if tone.params.w>0.5 {return rgb;}
    let weights = vec3<f32>(0.2126, 0.7152, 0.0722);
    if abs(tone.params.y) > 0.000001 {
        let luma = dot(weights, rgb); rgb = vec3<f32>(luma) + (rgb - vec3<f32>(luma)) * max(0.0, 1.0 + tone.params.y);
    }
    if abs(tone.params.z) > 0.000001 {
        let luma = dot(weights, rgb); let high = max(max(rgb.r, rgb.g), rgb.b); let low = min(min(rgb.r, rgb.g), rgb.b);
        var current = 0.0;
        if high > 0.000001 { current = clamp((high - low) / high, 0.0, 1.0); }
        rgb = vec3<f32>(luma) + (rgb - vec3<f32>(luma)) * max(0.0, 1.0 + tone.params.z * (1.0 - current));
    }
    return vec3<f32>(decode_encoded(rgb.r), decode_encoded(rgb.g), decode_encoded(rgb.b));
}

/// 一层 LUT 的求值 —— 与 `develop/lut.rs` 的单层语义逐条对齐：
/// 1. 输入先夹到 `DOMAIN_MIN..DOMAIN_MAX`，**夹掉的那部分作为残差留在外面**（HDR 高光不被吞）；
/// 2. 归一化到 0..1，可选 1D shaper（逐通道），再查 3D 图集里这一层的 Z 段（硬件三线性 = CPU 的 8 点插值）；
/// 3. 表输出夹到 0..1，把残差加回去，最后按 `strength` 与原值混合。
fn lut_layer(
    input: vec3<f32>,
    domain_min: vec3<f32>,
    domain_max: vec3<f32>,
    n: f32, strength: f32,
    z_offset: f32, shaper_len: f32, has_cube: bool, layer_index: i32,
) -> vec3<f32> {
    let bounded = clamp(input, domain_min, domain_max);
    let span = max(domain_max - domain_min, vec3<f32>(0.000001));
    var xyz = clamp((bounded - domain_min) / span, vec3<f32>(0.0), vec3<f32>(1.0));
    if shaper_len > 0.5 {
        // 逐通道采样：同一个表，三个通道各用自己的输入位置。
        let tx = clamp(xyz.x, 0.0, 1.0) * (shaper_len - 1.0);
        let ty = clamp(xyz.y, 0.0, 1.0) * (shaper_len - 1.0);
        let tz = clamp(xyz.z, 0.0, 1.0) * (shaper_len - 1.0);
        let sx = vec2<f32>((tx + 0.5) / shaper_len, 0.5);
        let sy = vec2<f32>((ty + 0.5) / shaper_len, 0.5);
        let sz = vec2<f32>((tz + 0.5) / shaper_len, 0.5);
        xyz = clamp(vec3<f32>(
            textureSampleLevel(lut_shaper, lut_sampler, sx, layer_index, 0.0).r,
            textureSampleLevel(lut_shaper, lut_sampler, sy, layer_index, 0.0).g,
            textureSampleLevel(lut_shaper, lut_sampler, sz, layer_index, 0.0).b), vec3<f32>(0.0), vec3<f32>(1.0));
    }
    var mapped = xyz;
    if has_cube {
        // 图集：每层占 slot 片 Z，X/Y/Z 各留 1 texel 边界（CPU 上传时复制），
        // 所以按层自己的 n 插值也不会串到相邻层。
        let dims = vec3<f32>(textureDimensions(lut_cube));
        let tx = 1.0 + xyz.x * (n - 1.0);
        let ty = 1.0 + xyz.y * (n - 1.0);
        let tz = z_offset + 1.0 + xyz.z * (n - 1.0);
        let uv = vec3<f32>((tx + 0.5) / dims.x, (ty + 0.5) / dims.y, (tz + 0.5) / dims.z);
        mapped = textureSampleLevel(lut_cube, lut_sampler, uv, 0.0).rgb;
    }
    let extended = clamp(mapped, vec3<f32>(0.0), vec3<f32>(1.0)) + (input - bounded);
    return mix(input, extended, clamp(strength, 0.0, 1.0));
}

/// 整条链在**显示参考的编码域**里求值（CPU 也是 `transfer.encode` → 逐层 → `transfer.decode`）。
/// 自上而下逐层串联；单层且 `strength = 1` 时与改动前逐位等价。
fn apply_creative_lut(rgb: vec3<f32>) -> vec3<f32> {
    let count = i32(lut.params.y);
    if count <= 0 { return rgb; }
    var encoded = vec3<f32>(signed_encode(rgb.r), signed_encode(rgb.g), signed_encode(rgb.b));
    for (var i: i32 = 0; i < count; i = i + 1) {
        let base = i * 3;
        let a = lut.layers[base];
        let b = lut.layers[base + 1];
        let c = lut.layers[base + 2];
        encoded = lut_layer(
            encoded,
            vec3<f32>(a.x, a.y, a.z),
            vec3<f32>(a.w, b.x, b.y),
            b.z, b.w, c.x, c.y, c.z > 0.5, i,
        );
    }
    return vec3<f32>(signed_decode(encoded.r), signed_decode(encoded.g), signed_decode(encoded.b));
}

fn area_uv(value: f32, extended: bool) -> vec2<f32> {
    let size = vec2<f32>(textureDimensions(area_linear));
    if extended {
        let position = (clamp(value, -4.0, 4.0) + 4.0) / 8.0;
        return vec2<f32>((position * (size.x - 1.0) + 0.5) / size.x, 0.5);
    }
    let position = clamp(value, 0.0, 1.0);
    return vec2<f32>((position * (size.x - 1.0) + 0.5) / size.x, 0.5);
}
fn area_sample(
    tex: texture_2d_array<f32>,
    layer: i32,
    uv: vec2<f32>,
    channel: u32,
) -> f32 {
    let size = vec2<f32>(textureDimensions(tex));
    let x = uv.x * size.x - 0.5;
    let lo = clamp(i32(floor(x)), 0, i32(size.x) - 1);
    let hi = min(lo + 1, i32(size.x) - 1);
    let fraction = fract(x);
    let a = textureLoad(tex, vec2<i32>(lo, 0), layer, 0)[channel];
    let b = textureLoad(tex, vec2<i32>(hi, 0), layer, 0)[channel];
    return mix(a, b, fraction);
}
fn area_linear_value(layer: i32, value: f32, channel: u32) -> f32 {
    if value >= 0.0 && value <= 1.0 {
        return area_sample(area_linear, layer, area_uv(value, false), channel);
    }
    // 域外仍要过 chain_linear：增益可能把值拉回 0..1，那时反差/高光/黑区会生效，
    // 不能近似成 value * gain。±4 外的残差按域外斜率（增益）外推。
    let gain = area.layers[layer * 7 + 6][channel];
    let bounded = clamp(value, -4.0, 4.0);
    return area_sample(area_extended_linear, layer, area_uv(bounded, true), channel)
        + (value - bounded) * gain;
}
fn area_display_value(layer: i32, value: f32, extended: bool, channel: u32) -> f32 {
    if !extended || (value >= 0.0 && value <= 1.0) {
        return area_sample(area_display, layer, area_uv(value, false), channel);
    }
    let encoded = signed_encode(value);
    return area_sample(area_extended_display, layer, area_uv(encoded, true), channel)
        + encoded - clamp(encoded, -4.0, 4.0);
}
fn area_baseline_value(layer: i32, value: f32, extended: bool, channel: u32) -> f32 {
    if !extended || (value >= 0.0 && value <= 1.0) {
        return area_sample(area_baseline, layer, area_uv(value, false), channel);
    }
    let encoded = signed_encode(value);
    return area_sample(area_extended_display, layer, area_uv(encoded, true), channel)
        + encoded - clamp(encoded, -4.0, 4.0);
}
fn area_luma(rgb: vec3<f32>) -> f32 {
    return dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
}
fn area_chroma(rgb: vec3<f32>, saturation: f32, vibrance: f32) -> vec3<f32> {
    var out = rgb;
    if abs(saturation) > 0.000001 {
        let luma = area_luma(out);
        out = vec3<f32>(luma) + (out - vec3<f32>(luma)) * max(0.0, 1.0 + saturation);
    }
    if abs(vibrance) > 0.000001 {
        let luma = area_luma(out);
        let high = max(max(out.r, out.g), out.b);
        let low = min(min(out.r, out.g), out.b);
        var current = 0.0;
        if high > 0.000001 { current = clamp((high - low) / high, 0.0, 1.0); }
        out = vec3<f32>(luma) + (out - vec3<f32>(luma)) * max(0.0, 1.0 + vibrance * (1.0 - current));
    }
    return out;
}
fn area_neutralize(adjusted: vec3<f32>, baseline: vec3<f32>) -> vec3<f32> {
    if any(baseline >= vec3<f32>(1.0 - 0.00001)) { return baseline; }
    let delta = max(0.0, area_luma(adjusted) - area_luma(baseline));
    return clamp(baseline + vec3<f32>(delta), vec3<f32>(0.0), vec3<f32>(1.0));
}
fn area_band(value: f32, core: f32, end: f32) -> f32 {
    if value <= core { return 1.0; }
    if value >= end { return 0.0; }
    let span = end - core;
    if span <= 0.000001 { return 0.0; }
    let t = clamp((value - core) / span, 0.0, 1.0);
    return 1.0 - t * t * (3.0 - 2.0 * t);
}
fn area_weight(layer: i32, prev: vec3<f32>) -> f32 {
    let layer_meta = area.layers[layer * 7];
    if layer_meta.x < 0.5 { return 1.0; }
    let seed = area.layers[layer * 7 + 3].xyz;
    // z / w 是两个手柄的插值位置（CPU 算好）—— 着色器不再自己推容差位置。
    let positions = area.layers[layer * 7 + 2].zw;
    let luma_config = area.layers[layer * 7 + 4];
    let chroma_config = area.layers[layer * 7 + 5];
    let luma_core = mix(luma_config.x, luma_config.y, positions.x);
    let luma_end = mix(luma_config.z, luma_config.w, positions.y);
    let chroma_core = mix(chroma_config.x, chroma_config.y, positions.x);
    let chroma_end = mix(chroma_config.z, chroma_config.w, positions.y);
    let bounded = clamp(prev, vec3<f32>(0.0), vec3<f32>(1.0));
    let encoded = vec3<f32>(signed_encode(bounded.r), signed_encode(bounded.g), signed_encode(bounded.b));
    let luma = area_luma(encoded);
    let cb = clamp((encoded.b - luma) / 1.8556, -0.5, 0.5);
    let cr = clamp((encoded.r - luma) / 1.5748, -0.5, 0.5);
    let luma_weight = area_band(abs(clamp(luma, 0.0, 1.0) - seed.x), luma_core, luma_end);
    if luma_weight <= 0.0 { return 0.0; }
    let chroma_weight = area_band(length(vec2<f32>(cb - seed.y, cr - seed.z)), chroma_core, chroma_end);
    return luma_weight * chroma_weight;
}
struct AreaMapped {
    value: vec3<f32>,
    has: f32,
}
fn apply_display_area(layer: i32, linear: vec3<f32>) -> AreaMapped {
    let flags = area.layers[layer * 7 + 1];
    if flags.y < 0.5 {
        return AreaMapped(linear, 0.0);
    }
    let extended = area.layers[layer * 7].w > 0.5;
    var out = vec3<f32>(
        area_display_value(layer, linear.r, extended, 0u),
        area_display_value(layer, linear.g, extended, 1u),
        area_display_value(layer, linear.b, extended, 2u),
    );
    if flags.z > 0.5 {
        let baseline = vec3<f32>(
            area_baseline_value(layer, linear.r, extended, 0u),
            area_baseline_value(layer, linear.g, extended, 1u),
            area_baseline_value(layer, linear.b, extended, 2u),
        );
        out = area_neutralize(out, baseline);
    }
    if flags.w > 0.5 {
        let chroma = area.layers[layer * 7 + 2].xy;
        out = area_chroma(out, chroma.x, chroma.y);
    }
    if area.layers[layer * 7].z > 0.5 && lut.params.x > 0.5 {
        let source = vec3<f32>(signed_decode(out.r), signed_decode(out.g), signed_decode(out.b));
        let linear = apply_creative_lut(source);
        out = vec3<f32>(signed_encode(linear.r), signed_encode(linear.g), signed_encode(linear.b));
    }
    return AreaMapped(out, 1.0);
}
fn local_plane_sample(uv: vec2<f32>, layer: i32) -> f32 {
    let dimensions = textureDimensions(local_planes);
    let gx = max(uv.x * f32(dimensions.x) - 0.5, 0.0);
    let gy = max(uv.y * f32(dimensions.y) - 0.5, 0.0);
    let x0 = clamp(i32(floor(gx)), 0, i32(dimensions.x) - 1);
    let y0 = clamp(i32(floor(gy)), 0, i32(dimensions.y) - 1);
    let x1 = min(x0 + 1, i32(dimensions.x) - 1);
    let y1 = min(y0 + 1, i32(dimensions.y) - 1);
    let fx = clamp(gx - floor(gx), 0.0, 1.0);
    let fy = clamp(gy - floor(gy), 0.0, 1.0);
    let top = mix(
        textureLoad(local_planes, vec2<i32>(x0, y0), layer, 0).r,
        textureLoad(local_planes, vec2<i32>(x1, y0), layer, 0).r,
        fx,
    );
    let bottom = mix(
        textureLoad(local_planes, vec2<i32>(x0, y1), layer, 0).r,
        textureLoad(local_planes, vec2<i32>(x1, y1), layer, 0).r,
        fx,
    );
    return mix(top, bottom, fy);
}

fn local_soft_saturate(value: f32, limit: f32) -> f32 {
    let magnitude = abs(value);
    if magnitude <= limit { return value; }
    let excess = magnitude - limit;
    let capped = limit + excess / (1.0 + excess / limit);
    return select(capped, -capped, value < 0.0);
}

fn local_added_detail(detail: f32, gain: f32, limit: f32) -> f32 {
    if !(gain > 0.0) { return 0.0; }
    return local_soft_saturate(gain * detail, limit);
}

fn local_tone_ratio(rgb: vec3<f32>, uv: vec2<f32>) -> f32 {
    let luma = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
    let l = log2(max(luma, local_tone.third.x));
    let fine_a = local_plane_sample(uv, 0);
    let fine_b = local_plane_sample(uv, 1);
    let coarse_a = local_plane_sample(uv, 2);
    let coarse_b = local_plane_sample(uv, 3);
    let gate = local_plane_sample(uv, 4);
    let base_fine = fine_a * l + fine_b;
    let base_coarse = coarse_a * base_fine + coarse_b;
    let detail_fine = l - base_fine;
    let detail_coarse = base_fine - base_coarse;
    let delta = base_coarse - local_tone.first.x;
    let raw = local_tone.first.x + delta / (1.0 + local_tone.first.y * abs(delta));
    let compressed = base_coarse + local_soft_saturate(raw - base_coarse, local_tone.first.z);
    let mapped = compressed
        + detail_coarse
        + gate * local_added_detail(detail_coarse, local_tone.second.x, local_tone.second.z)
        + detail_fine
        + gate * local_added_detail(detail_fine, local_tone.first.w, local_tone.second.y);
    let ratio = clamp(exp2(mapped - l), local_tone.third.y, local_tone.third.z);
    if !(ratio >= 0.0) { return 1.0; }
    return ratio;
}

fn adjust_area(rgb_in: vec3<f32>, uv: vec2<f32>) -> vec3<f32> {
    var current = rgb_in;
    var display = vec3<f32>(0.0);
    var has_display = false;
    let count = i32(area.params.x);
    for (var i: i32 = 0; i < count; i = i + 1) {
        let prev = current;
        let alpha = area_weight(i, prev) * area.layers[i * 7].y;
        if alpha <= 0.000001 { continue; }
        var linear = prev;
        if area.layers[i * 7 + 1].x > 0.5 {
            linear = vec3<f32>(
                area_linear_value(i, prev.r, 0u),
                area_linear_value(i, prev.g, 1u),
                area_linear_value(i, prev.b, 2u),
            );
        }
        if area.layers[i * 7].z > 0.5
            && area.layers[i * 7 + 6].w > 0.5
            && local_tone.second.w > 0.5
        {
            linear = linear * local_tone_ratio(linear, uv);
        }
        let mapped = apply_display_area(i, linear);
        if mapped.has > 0.5 {
            let previous_display = select(
                vec3<f32>(signed_encode(prev.r), signed_encode(prev.g), signed_encode(prev.b)),
                display,
                has_display,
            );
            display = previous_display + (mapped.value - previous_display) * alpha;
            current = vec3<f32>(signed_decode(display.r), signed_decode(display.g), signed_decode(display.b));
            has_display = true;
        } else {
            current = prev + (linear - prev) * alpha;
            has_display = false;
        }
    }
    return current;
}

fn from_rec2020(rgb: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(dot(vec3<f32>(1.660491, -0.5876411, -0.07284986), rgb),
        dot(vec3<f32>(-0.1245505, 1.1328999, -0.00834942), rgb),
        dot(vec3<f32>(-0.01815076, -0.1005789, 1.1187297), rgb));
}

fn to_rec2020(rgb: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(dot(vec3<f32>(0.627404, 0.329282, 0.0433136), rgb),
        dot(vec3<f32>(0.069097, 0.91954, 0.0113612), rgb),
        dot(vec3<f32>(0.0163916, 0.0880132, 0.895595), rgb));
}

fn trc_channel(value: f32, channel: u32) -> f32 {
    let size=f32(textureDimensions(display_trc).x);
    let position=(sqrt(clamp(value,0.0,1.0))*(size-1.0)+0.5)/size;
    return textureSampleLevel(display_trc,display_sampler,vec2<f32>(position,0.5),0.0)[channel];
}

fn lab_f(v:f32) -> f32 {
    if v > 216.0/24389.0 { return pow(v,1.0/3.0); }
    return (24389.0/27.0*v+16.0)/116.0;
}
fn clut_color(xyz:vec3<f32>) -> vec3<f32> {
    var address = sqrt(clamp(xyz/(65535.0/32768.0),vec3<f32>(0.0),vec3<f32>(1.0)));
    if display.params.x > 2.5 {
        let f = vec3<f32>(lab_f(xyz.x/0.9642),lab_f(xyz.y),lab_f(xyz.z/0.8249));
        address = clamp(vec3<f32>((116.0*f.y-16.0)/100.0,(500.0*(f.x-f.y)+128.0)/255.0,(200.0*(f.y-f.z)+128.0)/255.0)/display.row0.w,vec3<f32>(0.0),vec3<f32>(1.0));
    }
    let size=f32(textureDimensions(display_clut).x);
    let code=textureSampleLevel(display_clut,display_sampler,(address*(size-1.0)+0.5)/size,0.0).rgb;
    return vec3<f32>(signed_decode(code.r),signed_decode(code.g),signed_decode(code.b));
}

fn icc_curve(index:u32,x:f32)->f32 {
    let p=icc_native.curves[index];let kind=p.head.x;let g=p.head.y;let a=p.head.z;let b=p.head.w;
    let c=p.tail.x;let d=p.tail.y;let e=p.tail.z;let f=p.tail.w;
    if kind<0.5 {if g==1.0 {return x;}return pow(max(x,0.0),g);}
    if kind<1.5 {if abs(a)<0.000000001 || x< -b/a {return 0.0;}return pow(max(a*x+b,0.0),g);}
    if kind<2.5 {if abs(a)<0.000000001 {return 0.0;}if x<max(-b/a,0.0) {return c;}if a*x+b<=0.0 {return 0.0;}return pow(a*x+b,g)+c;}
    if x>=d {let v=pow(max(a*x+b,0.0),g);if kind<3.5 {return v;}return v+e;}
    if kind<3.5 {return c*x;}return c*x+f;
}
fn native_clut(rgb:vec3<f32>)->vec3<f32> {
    let dims=vec3<i32>(textureDimensions(icc_native_clut));
    let position=clamp(rgb,vec3<f32>(0.0),vec3<f32>(1.0))*vec3<f32>(dims-1);
    let lo=vec3<i32>(floor(position));let hi=min(lo+1,dims-1);let f=position-vec3<f32>(lo);
    if icc_native.params.y>0.5 {
        var result=vec3<f32>(0.0);
        for(var z=0;z<2;z++) {for(var y=0;y<2;y++) {for(var x=0;x<2;x++) {
            let flag=vec3<i32>(x,y,z)>vec3<i32>(0);let at=select(lo,hi,flag);let w=select(vec3<f32>(1.0)-f,f,flag);
            result+=textureLoad(icc_native_clut,at,0).rgb*w.x*w.y*w.z;
        }}}
        return result;
    }
    var axes=vec3<u32>(0u,1u,2u);
    if f[axes.x]<f[axes.y] {let old=axes.x;axes.x=axes.y;axes.y=old;}
    if f[axes.y]<f[axes.z] {let old=axes.y;axes.y=axes.z;axes.z=old;}
    if f[axes.x]<f[axes.y] {let old=axes.x;axes.x=axes.y;axes.y=old;}
    // FXC cannot write a dynamically indexed vector component. The masks also
    // express the tetrahedron vertices directly without a mutable array lvalue.
    let components=vec3<u32>(0u,1u,2u);
    let one=select(lo,hi,components==vec3<u32>(axes.x));
    let two=select(one,hi,components==vec3<u32>(axes.y));
    return textureLoad(icc_native_clut,lo,0).rgb*(1.0-f[axes.x])+textureLoad(icc_native_clut,one,0).rgb*(f[axes.x]-f[axes.y])+textureLoad(icc_native_clut,two,0).rgb*(f[axes.y]-f[axes.z])+textureLoad(icc_native_clut,hi,0).rgb*f[axes.z];
}
fn native_icc(xyz:vec3<f32>)->vec3<f32> {
    var rgb=xyz/(65535.0/32768.0);
    if icc_native.params.y>0.5 {
        let f=vec3<f32>(lab_f(xyz.x/0.9642),lab_f(xyz.y),lab_f(xyz.z/0.8249));
        rgb=vec3<f32>((116.0*f.y-16.0)/100.0,(500.0*(f.x-f.y)+128.0)/255.0,(200.0*(f.y-f.z)+128.0)/255.0);
    }
    rgb=vec3<f32>(icc_curve(0u,rgb.x),icc_curve(1u,rgb.y),icc_curve(2u,rgb.z));
    rgb=vec3<f32>(dot(icc_native.row0.xyz,rgb)+icc_native.row0.w,dot(icc_native.row1.xyz,rgb)+icc_native.row1.w,dot(icc_native.row2.xyz,rgb)+icc_native.row2.w);
    rgb=vec3<f32>(icc_curve(3u,rgb.x),icc_curve(4u,rgb.y),icc_curve(5u,rgb.z));
    if icc_native.params.x>0.5 {rgb=native_clut(rgb);}
    rgb=clamp(vec3<f32>(icc_curve(6u,rgb.x),icc_curve(7u,rgb.y),icc_curve(8u,rgb.z)),vec3<f32>(0.0),vec3<f32>(1.0));
    return vec3<f32>(signed_decode(rgb.x),signed_decode(rgb.y),signed_decode(rgb.z));
}

fn screen_color(working: vec3<f32>) -> vec3<f32> {
    var shown = working;
    if proof.params.x > 0.5 {
        let device = vec3<f32>(dot(proof.forward0.xyz,working),dot(proof.forward1.xyz,working),dot(proof.forward2.xyz,working));
        let clipped = clamp(device,vec3<f32>(0.0),vec3<f32>(1.0));
        shown = vec3<f32>(dot(proof.backward0.xyz,clipped),dot(proof.backward1.xyz,clipped),dot(proof.backward2.xyz,clipped));
        if proof.params.y > 0.5 && (any(device < vec3<f32>(-0.00001)) || any(device > vec3<f32>(1.00001))) { shown = to_rec2020(vec3<f32>(1.0,0.0,1.0)); }
    }
    if display.params.y > 0.5 {
        let rgb=from_rec2020(shown);let luma=dot(rgb,vec3<f32>(0.2126,0.7152,0.0722));
        if luma<=0.0 {return vec3<f32>(0.0);}
        return rgb/max(luma,1.0)*display.params.z;
    }
    if display.params.x < 0.5 { return clamp(from_rec2020(shown), vec3<f32>(0.0), vec3<f32>(1.0)); }
    let linear = vec3<f32>(dot(display.row0.xyz, shown), dot(display.row1.xyz, shown), dot(display.row2.xyz, shown));
    if display.params.x>3.5 {return native_icc(linear);}
    if display.params.x>1.5 {return clut_color(linear);}
    if display.params.w>0.5 {return clamp(linear,vec3<f32>(0.0),vec3<f32>(1.0));}
    return vec3<f32>(trc_channel(linear.r, 0u), trc_channel(linear.g, 1u), trc_channel(linear.b, 2u));
}

fn geometry_uv(uv: vec2<f32>) -> vec2<f32> {
    if uniforms.geometry_params.z < 0.5 { return uv; }
    let source = uniforms.source_size.xy;
    let crop = uniforms.geometry_crop;
    // 与 develop/geometry.rs::apply_rgb 同一逆映射；uv 已位于输出像素中心。
    let frame = vec2<f32>(
        (crop.x + crop.z * uv.x - 0.5) * source.x,
        (crop.y + crop.w * uv.y - 0.5) * source.y,
    );
    let sine = uniforms.geometry_params.x;
    let cosine = uniforms.geometry_params.y;
    let center = vec2<f32>(
        frame.x * cosine + frame.y * sine + source.x * 0.5,
        -frame.x * sine + frame.y * cosine + source.y * 0.5,
    );
    let low = vec2<f32>(0.5) / source;
    let high = (source - vec2<f32>(0.5)) / source;
    return clamp(center / source, low, high);
}

fn sample_source(uv: vec2<f32>) -> vec4<f32> {
    if uniforms.geometry_params.z < 0.5 {
        return textureSample(image, image_sampler, uv);
    }
    return textureSample(image, geometry_sampler, geometry_uv(uv));
}

fn adjusted_source_texel(
    texel: vec2<i32>,
    tone_on: bool,
) -> vec3<f32> {
    let source = vec2<i32>(uniforms.source_size.xy);
    let bounded = clamp(texel, vec2<i32>(0), source - vec2<i32>(1));
    let uv = (vec2<f32>(bounded) + vec2<f32>(0.5)) / uniforms.source_size.xy;
    // 关键顺序：先在每个源像素上显影，再做几何双线性；非线性曲线与插值不交换。
    return adjust_global(textureLoad(image, bounded, 0).rgb, tone_on, uv);
}

fn developed_working(uv: vec2<f32>, tone_on: bool) -> vec3<f32> {
    if uniforms.geometry_params.z < 0.5 {
        return adjust_global(sample_source(uv).rgb, tone_on, uv);
    }
    let mapped = geometry_uv(uv);
    let source = uniforms.source_size.xy;
    let position = mapped * source - vec2<f32>(0.5);
    let base = vec2<i32>(floor(position));
    let fraction = fract(position);
    let top = mix(
        adjusted_source_texel(base, tone_on),
        adjusted_source_texel(base + vec2<i32>(1, 0), tone_on),
        fraction.x,
    );
    let bottom = mix(
        adjusted_source_texel(base + vec2<i32>(0, 1), tone_on),
        adjusted_source_texel(base + vec2<i32>(1, 1), tone_on),
        fraction.x,
    );
    return mix(top, bottom, fraction.y);
}

struct VsOut {
    @builtin(position) position: vec4<f32>,
    /// 图像内的归一化坐标（0..1）
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) index: u32) -> VsOut {
    // 三角带：0=左上 1=右上 2=左下 3=右下
    // 顶点位置是**逻辑图像像素坐标**（0..逻辑尺寸），由矩阵搬到 NDC
    let dims = uniforms.image_size.xy;
    let corner = vec2<f32>(f32(index & 1u), f32(index >> 1u));
    let pixel = corner * dims;

    var out: VsOut;
    out.position = uniforms.transform * vec4<f32>(pixel, 0.0, 1.0);
    out.uv = corner;
    return out;
}

/// **显影那一趟**（第四轮排查 M7）：只做 `adjust_global`（影调 + area + 创意 LUT），
/// **不做 `screen_color`** —— 屏幕色彩 / 软打样属于视口那一趟。
///
/// 锐化必须在**显示编码域**做（`develop/sharpen.rs` 的模块头写明原因），而快速路里
/// 显示编码发生在片元着色器里；所以锐化激活时先把「显影结果」按图像分辨率写进一张
/// 离屏目标，再由 compute 做编码 → 模糊 → 加回细节 → 解码，最后视口那一趟照旧。
@fragment
fn fs_develop(in: VsOut) -> @location(0) vec4<f32> {
    let texel = sample_source(in.uv);
    return vec4<f32>(adjust_global(texel.rgb, image_config.y > 0.5, geometry_uv(in.uv)), texel.a);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    if image_config.x > 0.5 {
        // V2：源像素显影在几何插值之前；锐化帧的 adjust_global 已由绑定组关闭。
        let working = developed_working(in.uv, image_config.y > 0.5);
        return vec4<f32>(screen_color(working), 1.0) * uniforms.params.x;
    }
    // 纹理是 sRGB 格式：采样时硬件自动转成线性，写回 surface 时再转回去
    let texel = sample_source(in.uv);
    if display.params.x > 0.5 || display.params.y > 0.5 || proof.params.x > 0.5 { return vec4<f32>(screen_color(to_rec2020(texel.rgb)), texel.a) * uniforms.params.x; }
    return vec4<f32>(texel.rgb, texel.a) * uniforms.params.x;
}
