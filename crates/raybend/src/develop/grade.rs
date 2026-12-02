//! **四路调色（色盘）**：阴影 / 中间调 / 高光 / 偏移的每通道 lift / gamma / gain / offset。
//!
//! # 为什么是「每通道 1D」而不是「按亮度分段加权」
//!
//! 见 `specs/editor-color-grade.md` §D1。要点：每通道一条 1D 曲线才能折进现有影调表
//! （默认层的 `ChannelLuts` / area 层的 `DisplayLuts`），GPU 快速路、层性能与着色器都不用动；
//! 按 luma 三段加权（darktable / Lightroom 那一路）是跨通道的逐像素运算，进不了表。
//!
//! 代价：色轮的「阴影」不是“只作用于暗部”，而是**抬黑点**（白点不动），整张图都会轻微变化
//! —— 与 DaVinci 的语义一致。
//!
//! # 数学
//!
//! ```text
//! y = x·(1 + G) + L·(1 − x)        // 黑点 = L，白点 = 1 + G
//! y = signed_pow(y, 1 / (1 + Γ))   // 中间调幂
//! y = y + O                        // 整体平移
//! ```
//!
//! `G / L / Γ / O` 是**相对中性的偏移量**（全 0 = 恒等）。每个轮子把 `hue` 转成一个三通道
//! 方向向量（和为 0、最大分量为 1），再乘 `sat` 摊到三个通道上；`level` 是等量加在三个通道上的
//! 主电平。于是「饱和 0 + 电平 0」= 恒等，逐位不变（`PIPELINE_VERSION` 因此不用抬）。
//!
//! 作用域是**显示域**（sRGB 编码值），位置在曲线之后、饱和度之前。

use super::params::DevelopParams;

/// lift（阴影）的电平系数：电平 ±100 → 黑点 ±0.25。
const K_LIFT_LEVEL: f32 = 0.25;
/// lift 的饱和系数：饱和 100 → 方向向量上 ±0.25。
const K_LIFT_SAT: f32 = 0.25;
/// gamma（中间调）的电平系数：±100 → 指数 ±0.5（即 `1/(1+Γ)` ∈ [0.67, 2]）。
const K_GAMMA_LEVEL: f32 = 0.5;
/// gamma 的饱和系数。
const K_GAMMA_SAT: f32 = 0.4;
/// gain（高光）的电平系数：±100 → 白点 ×0.4..1.6。
const K_GAIN_LEVEL: f32 = 0.6;
/// gain 的饱和系数。
const K_GAIN_SAT: f32 = 0.6;
/// offset（偏移）的电平系数：±100 → 整体 ±0.12。
const K_OFFSET_LEVEL: f32 = 0.12;
/// offset 的饱和系数。
const K_OFFSET_SAT: f32 = 0.15;

/// 解析后的夹取范围（§Approach 的表）。夹取发生在**系数**上，参数本身由参数表管。
const L_CLAMP: (f32, f32) = (-0.5, 0.8);
const G_CLAMP: (f32, f32) = (-0.8, 1.5);
const T_CLAMP: (f32, f32) = (-0.7, 1.2);
const O_CLAMP: (f32, f32) = (-0.5, 0.5);
/// 幂运算的指数范围（`1/(1+Γ)`）。
const POW_CLAMP: (f32, f32) = (0.2, 5.0);

/// 四个轮子的解析结果：每通道一个偏移量。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Grade {
    lift: [f32; 3],
    gain: [f32; 3],
    gamma: [f32; 3],
    offset: [f32; 3],
}

impl Default for Grade {
    fn default() -> Self {
        Self {
            lift: [0.0; 3],
            gain: [0.0; 3],
            gamma: [0.0; 3],
            offset: [0.0; 3],
        }
    }
}

impl Grade {
    /// 从参数集解析（**只读这四个轮子的 12 个参数**）。
    #[must_use]
    pub fn from_params(params: &DevelopParams) -> Self {
        let mut grade = Self::default();
        for (index, wheel) in ["lift", "gamma", "gain", "offset"].iter().enumerate() {
            let hue = params.value(&format!("{wheel}Hue"));
            let sat = params.value(&format!("{wheel}Sat"));
            let level = params.value(&format!("{wheel}Level"));
            #[allow(clippy::cast_possible_truncation)]
            let (level, sat) = ((level / 100.0) as f32, (sat / 100.0) as f32);
            #[allow(clippy::cast_possible_truncation)]
            let direction = chroma_direction(hue as f32);
            let (k_level, k_sat) = match index {
                0 => (K_LIFT_LEVEL, K_LIFT_SAT),
                1 => (K_GAMMA_LEVEL, K_GAMMA_SAT),
                2 => (K_GAIN_LEVEL, K_GAIN_SAT),
                _ => (K_OFFSET_LEVEL, K_OFFSET_SAT),
            };
            let coefficients = std::array::from_fn(|channel| {
                let value = level * k_level + sat * k_sat * direction[channel];
                match index {
                    0 => value.clamp(L_CLAMP.0, L_CLAMP.1),
                    1 => value.clamp(T_CLAMP.0, T_CLAMP.1),
                    2 => value.clamp(G_CLAMP.0, G_CLAMP.1),
                    _ => value.clamp(O_CLAMP.0, O_CLAMP.1),
                }
            });
            match index {
                0 => grade.lift = coefficients,
                1 => grade.gamma = coefficients,
                2 => grade.gain = coefficients,
                _ => grade.offset = coefficients,
            }
        }
        grade
    }

    /// 这一组色盘会不会改变像素（全中性 ⇒ `false`）。
    ///
    /// 这个判断是**快路径的一部分**：为 `false` 时表构建与逐像素求值都不该发生，
    /// 也是「默认值逐位恒等」的来源。
    #[must_use]
    pub fn is_active(&self) -> bool {
        let any = |values: &[f32; 3]| values.iter().any(|v| v.abs() > 1e-6);
        any(&self.lift) || any(&self.gain) || any(&self.gamma) || any(&self.offset)
    }

    /// 某一通道的显示域求值（`value` 是 sRGB 编码值，可带符号）。
    #[must_use]
    pub fn apply(&self, channel: usize, value: f32) -> f32 {
        if !self.is_active() {
            return value;
        }
        let channel = channel.min(2);
        let lift = self.lift[channel];
        let gain = self.gain[channel];
        let gamma = self.gamma[channel];
        let offset = self.offset[channel];
        let mut y = value * (1.0 + gain) + lift * (1.0 - value);
        if gamma.abs() > 1e-6 {
            let exponent = (1.0 / (1.0 + gamma)).clamp(POW_CLAMP.0, POW_CLAMP.1);
            y = signed_pow(y, exponent);
        }
        y + offset
    }

    /// 每通道系数（测试与诊断用）。
    #[must_use]
    pub fn channels(&self) -> ([f32; 3], [f32; 3], [f32; 3], [f32; 3]) {
        (self.lift, self.gain, self.gamma, self.offset)
    }
}

/// `sign(y)·|y|^k`：负值与域外值保留符号（层间不夹取）。
#[must_use]
pub fn signed_pow(value: f32, exponent: f32) -> f32 {
    if value == 0.0 {
        return 0.0;
    }
    value.signum() * value.abs().powf(exponent)
}

/// 色相 → **中性保持**的三通道方向向量（和为 0、最大分量为 1）。
///
/// 红在 12 点、顺时针增加（与色环画法一致）：0° 红、120° 绿、240° 蓝。
/// 减去均值的目的是“只改色相不改亮度”，归一化让饱和 100 的幅度可预期。
#[must_use]
pub fn chroma_direction(hue: f32) -> [f32; 3] {
    if !hue.is_finite() {
        return [0.0; 3];
    }
    let h = hue.rem_euclid(360.0) / 60.0;
    let x = 1.0 - (h % 2.0 - 1.0).abs();
    let rgb = match h as u32 {
        0 => [1.0, x, 0.0],
        1 => [x, 1.0, 0.0],
        2 => [0.0, 1.0, x],
        3 => [0.0, x, 1.0],
        4 => [x, 0.0, 1.0],
        _ => [1.0, 0.0, x],
    };
    let mean = (rgb[0] + rgb[1] + rgb[2]) / 3.0;
    let centered = rgb.map(|v| v - mean);
    let peak = centered.iter().fold(0.0f32, |acc, v| acc.max(v.abs()));
    if peak < 1e-6 {
        return [0.0; 3];
    }
    centered.map(|v| v / peak)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(values: &[(&str, f64)]) -> DevelopParams {
        DevelopParams::from_values(
            values.iter().map(|(id, value)| ((*id).to_string(), *value)),
            None,
        )
        .expect("测试参数必须合法")
    }

    #[test]
    fn default_grade_is_bit_identical() {
        let grade = Grade::from_params(&DevelopParams::new(None));
        assert!(!grade.is_active());
        for value in [-0.5, 0.0, 0.1, 0.5, 0.999, 1.0, 2.0] {
            for channel in 0..3 {
                assert_eq!(grade.apply(channel, value), value, "默认必须是恒等");
            }
        }
    }

    #[test]
    fn direction_vectors_are_neutral_preserving_and_normalized() {
        for (hue, expect) in [(0.0, 0usize), (120.0, 1), (240.0, 2)] {
            let direction = chroma_direction(hue);
            let sum: f32 = direction.iter().sum();
            assert!(sum.abs() < 1e-6, "方向和必须为 0：{hue} → {direction:?}");
            let peak = direction.iter().fold(0.0f32, |acc, v| acc.max(v.abs()));
            assert!((peak - 1.0).abs() < 1e-5, "最大分量必须归一：{direction:?}");
            assert!(
                direction[expect] > 0.9,
                "色相 {hue} 应该主要推第 {expect} 通道：{direction:?}"
            );
        }
        assert_eq!(chroma_direction(360.0), chroma_direction(0.0));
        assert_eq!(chroma_direction(f32::NAN), [0.0; 3]);
    }

    #[test]
    fn hue_wheel_pushes_only_its_own_channels() {
        // 红轮（色相 0、饱和 100、电平 0）：lift 的 R 升、G/B 降，三者之和为 0。
        let grade = Grade::from_params(&params(&[
            ("liftHue", 0.0),
            ("liftSat", 100.0),
            ("liftLevel", 0.0),
        ]));
        let (lift, _, _, _) = grade.channels();
        assert!(lift[0] > 0.0 && lift[1] < 0.0 && lift[2] < 0.0, "{lift:?}");
        assert!((lift.iter().sum::<f32>()).abs() < 1e-6);
        // 显示域里推红：中间调的 R 变亮、G/B 变暗。
        let mid = 0.5;
        assert!(grade.apply(0, mid) > mid);
        assert!(grade.apply(1, mid) < mid);
    }

    #[test]
    fn levels_move_black_mid_and_white_in_the_expected_direction() {
        let lift = Grade::from_params(&params(&[("liftLevel", 100.0)]));
        assert!(lift.apply(0, 0.0) > 0.05, "抬黑点");
        assert!((lift.apply(0, 1.0) - 1.0).abs() < 1e-6, "白点不动");

        let gain = Grade::from_params(&params(&[("gainLevel", 100.0)]));
        assert!(gain.apply(0, 1.0) > 1.0, "白点变亮");
        assert!(gain.apply(0, 0.0) < 1e-6, "黑点不动");

        let gamma = Grade::from_params(&params(&[("gammaLevel", 100.0)]));
        let mid = gamma.apply(0, 0.5);
        assert!(mid > 0.5, "中间调幂：电平正 → 提中间调");
        assert!((gamma.apply(0, 0.25) - 0.25f32.powf(1.0 / 1.5)).abs() < 1e-5);

        let offset = Grade::from_params(&params(&[("offsetLevel", 100.0)]));
        assert!((offset.apply(0, 0.2) - 0.32).abs() < 1e-5, "整体平移 0.12");
    }

    #[test]
    fn coefficients_are_clamped_and_stay_monotone() {
        // 拉满一切：系数被夹在范围内，映射仍然单调不减、不出现 NaN。
        let grade = Grade::from_params(&params(&[
            ("liftHue", 20.0),
            ("liftSat", 100.0),
            ("liftLevel", 100.0),
            ("gammaHue", 200.0),
            ("gammaSat", 100.0),
            ("gammaLevel", 100.0),
            ("gainHue", 300.0),
            ("gainSat", 100.0),
            ("gainLevel", 100.0),
            ("offsetHue", 90.0),
            ("offsetSat", 100.0),
            ("offsetLevel", -100.0),
        ]));
        let (lift, gain, gamma, offset) = grade.channels();
        for values in [lift, gain, gamma, offset] {
            assert!(values.iter().all(|v| v.is_finite()));
        }
        for channel in 0..3 {
            let mut previous = f32::NEG_INFINITY;
            for step in 0..=100 {
                #[allow(clippy::cast_precision_loss)]
                let x = step as f32 / 100.0;
                let y = grade.apply(channel, x);
                assert!(y.is_finite(), "通道 {channel} 在 {x} 上出现非有限值");
                assert!(y >= previous - 1e-4, "通道 {channel} 在 {x} 上不再单调");
                previous = y;
            }
        }
    }

    #[test]
    fn signed_pow_keeps_the_sign() {
        assert!((signed_pow(-0.5, 2.0) + 0.25).abs() < 1e-6);
        assert_eq!(signed_pow(0.0, 0.5), 0.0);
        assert!((signed_pow(2.0, 0.5) - std::f32::consts::SQRT_2).abs() < 1e-6);
    }

    #[test]
    fn grade_is_layer_agnostic_and_reads_the_same_params_in_a_layer() {
        // 同一组参数在默认层与 area 层里解析出同一个 Grade（层只是宿主）。
        let global = params(&[("gainHue", 210.0), ("gainSat", 12.0), ("gainLevel", 5.0)]);
        let mut area = DevelopParams::new(None);
        for (id, value) in global.dirty() {
            area.set(id, *value).expect("逐项复制");
        }
        assert_eq!(Grade::from_params(&global), Grade::from_params(&area));
    }
}
