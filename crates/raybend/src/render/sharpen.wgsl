// 锐化的两趟 compute（第四轮排查 M7）。
//
// 与 CPU 的 `develop/sharpen.rs` 同一套数学：
//   * 亮度用 Rec.709 权重，单位 0..255（显示编码值）；
//   * 横向 / 纵向都是**箱式模糊**，边缘夹取后按**实际像素数**平均；
//   * `delta = soft_saturate(gain * detail, 16)`，然后每个通道加 `delta / 255`。
//
// 输入是「显影结果」（线性 Rec.2020），所以两趟各自负责编码 / 解码的往返 ——
// 着色器里**不夹取**，V2 工作域的负值与 >1 照旧活着。

struct Params { width: f32, height: f32, radius: u32, gain: f32 }
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var blurred_in: texture_2d<f32>;
@group(0) @binding(3) var blurred_out: texture_storage_2d<r32float, write>;
@group(0) @binding(4) var output: texture_storage_2d<rgba16float, write>;

const LUMA: vec3f = vec3f(0.2126, 0.7152, 0.0722);
const DETAIL_LIMIT: f32 = 16.0;

// 逐通道的 sRGB 编码 / 解码（带符号扩展，与 `develop/working.rs` 同一套）。
fn signed_encode3(c: vec3f) -> vec3f {
    let v = abs(c);
    let lo = c * 12.92;
    let hi = sign(c) * (1.055 * pow(v, vec3f(1.0 / 2.4)) - vec3f(0.055));
    return select(lo, hi, v > vec3f(0.0031308));
}
fn signed_decode3(c: vec3f) -> vec3f {
    let v = abs(c);
    let lo = c / 12.92;
    let hi = sign(c) * pow((v + vec3f(0.055)) / 1.055, vec3f(2.4));
    return select(lo, hi, v > vec3f(0.04045));
}
// ⚠️ 与 `spike.wgsl::from_rec2020` / `to_rec2020` **同一组常量、同一写法**（行向量点乘）。
// 改一处必须改两处；`editor-offscreen` 的「锐化 GPU vs CPU」对照会抓住漂移。
fn from_rec2020(rgb: vec3f) -> vec3f {
    return vec3f(dot(vec3f(1.660491, -0.5876411, -0.07284986), rgb),
        dot(vec3f(-0.1245505, 1.1328999, -0.00834942), rgb),
        dot(vec3f(-0.01815076, -0.1005789, 1.1187297), rgb));
}
fn to_rec2020(rgb: vec3f) -> vec3f {
    return vec3f(dot(vec3f(0.627404, 0.329282, 0.0433136), rgb),
        dot(vec3f(0.069097, 0.91954, 0.0113612), rgb),
        dot(vec3f(0.0163916, 0.0880132, 0.895595), rgb));
}
fn at(q: vec2i) -> vec2i {
    return clamp(q, vec2i(0), vec2i(i32(p.width) - 1, i32(p.height) - 1));
}
/// 显示编码域的亮度（0..255）。
fn luma255(texel: vec4f) -> f32 {
    let encoded = signed_encode3(from_rec2020(texel.rgb));
    return dot(encoded, LUMA) * 255.0;
}

/// ① 横向箱式模糊：亮度的 (2r+1) 平均，边缘夹取后按实际像素数平均。
@compute @workgroup_size(8, 8) fn horizontal(@builtin(global_invocation_id) q: vec3u) {
    if q.x >= u32(p.width) || q.y >= u32(p.height) { return; }
    let center = vec2i(i32(q.x), i32(q.y));
    let r = i32(p.radius);
    let lo = max(center.x - r, 0);
    let hi = min(center.x + r, i32(p.width) - 1);
    var sum = 0.0;
    for (var x = lo; x <= hi; x = x + 1) {
        sum += luma255(textureLoad(source, vec2i(x, center.y), 0));
    }
    textureStore(blurred_out, center, vec4f(sum / f32(hi - lo + 1), 0.0, 0.0, 1.0));
}

/// ② 纵向模糊 + 加回细节 + 软限幅，解码后写回线性 Rec.2020。
@compute @workgroup_size(8, 8) fn finish(@builtin(global_invocation_id) q: vec3u) {
    if q.x >= u32(p.width) || q.y >= u32(p.height) { return; }
    let center = vec2i(i32(q.x), i32(q.y));
    let r = i32(p.radius);
    let lo = max(center.y - r, 0);
    let hi = min(center.y + r, i32(p.height) - 1);
    var sum = 0.0;
    for (var y = lo; y <= hi; y = y + 1) {
        sum += textureLoad(blurred_in, vec2i(center.x, y), 0).x;
    }
    let blur = sum / f32(hi - lo + 1);
    let texel = textureLoad(source, center, 0);
    let original = luma255(texel);
    let detail = original - blur;
    // soft_saturate(gain * detail, DETAIL_LIMIT) —— 与 filters.rs 同一份公式。
    var scaled = p.gain * detail;
    let magnitude = abs(scaled);
    if magnitude > DETAIL_LIMIT {
        let excess = magnitude - DETAIL_LIMIT;
        let capped = DETAIL_LIMIT + excess / (1.0 + excess / DETAIL_LIMIT);
        scaled = sign(scaled) * capped;
    }
    let encoded = signed_encode3(from_rec2020(texel.rgb)) + vec3f(scaled / 255.0);
    textureStore(output, center, vec4f(to_rec2020(signed_decode3(encoded)), texel.a));
}
