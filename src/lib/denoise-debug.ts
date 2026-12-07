/**
 * **快速档降噪实现的对比开关**（只在 DEV / `pnpm debug:win` 里有入口）。
 *
 * 快速档内部有**两套算法**，产品默认只走第一套：
 *
 * | 取值 | 实现 | 位置 |
 * | --- | --- | --- |
 * | `edge`（默认） | 低分辨率分析平面 + 保边收缩（CPU） | `develop/denoise.rs::denoise_rgb` |
 * | `wavelet` | 四尺度 B3-spline à trous + firm threshold（GPU 优先） | `render/wavelet.rs` |
 *
 * 两者**不是同一个算法**：域内带噪图最大差 11.9/255、平均 2.3/255。这个开关的唯一用途
 * 是让崔总在同一张照片上用眼睛对比，再决定产品落地哪一套。
 *
 * 两条纪律（与 `lib/mask-debug.ts` / `wheel-debug.ts` 同款）：
 * 1. **只在开发期读取 / 写入**：生产构建里 `DEV_BUILD` 为假，永远返回默认、永远不碰
 *    `localStorage`，载荷里的 `denoiseDebug` 永远是 `undefined`，Rust 用产品默认；
 * 2. 它是**设备级偏好**，不进 profile / 哈希 / 撤销 / XMP。
 */

import { createSignal } from "solid-js";

import { DEV_BUILD } from "./dev-build.ts";

/** 与 Rust `develop::denoise::DenoiseBackend` 的字面量逐字对应。 */
export type DenoiseBackend = "edge" | "wavelet";

const STORAGE_KEY = "raybend.denoise-backend.v1";

const DEFAULT: DenoiseBackend = "edge";

function load(): DenoiseBackend {
  if (!DEV_BUILD) return DEFAULT;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === "wavelet" || raw === "edge" ? raw : DEFAULT;
  } catch {
    // 读不到 localStorage：当没有覆盖，不影响主流程。
    return DEFAULT;
  }
}

const [backend, setBackendSignal] = createSignal<DenoiseBackend>(load());

/** 当前选中的快速档降噪实现（读它会把 `developPayload` 一起拉进响应式依赖）。 */
export function denoiseBackend(): DenoiseBackend {
  return backend();
}

/** 切换（`null` / 未知值 = 回到产品默认）。 */
export function setDenoiseBackend(next: DenoiseBackend | null): void {
  if (!DEV_BUILD) return;
  const value: DenoiseBackend = next === "wavelet" ? "wavelet" : DEFAULT;
  setBackendSignal(value);
  try {
    localStorage.setItem(STORAGE_KEY, value);
  } catch {
    // 存不进去只影响下次启动的默认值，不影响本次对比。
  }
}

/** 送给 Rust 的覆盖：只有选中非默认值时才发（与 `maskDebug` 同一口径）。 */
export function denoiseDebugPayload(): DenoiseBackend | null {
  if (!DEV_BUILD) return null;
  const value = backend();
  return value === DEFAULT ? null : value;
}
