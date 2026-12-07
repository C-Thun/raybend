/**
 * **快速档降噪实现的对比面板**（只有 DEV / `pnpm debug:win` 里存在这个入口）。
 *
 * 快速档内部有两套算法，产品默认只走「保边」。这套面板让崔总在同一张照片上切换，
 * 用眼睛决定产品落地哪一套 —— 单测能证明的是「两者相差多少」，证明不了「哪个更好看」。
 *
 * 边界（与 `MaskDebugDialog` / `WheelDebugDialog` 同一套规矩）：
 * * 只在调试构建里挂载（`TitleBar` 的 DEV 分支 + 惰性加载）；
 * * 生产构建里整条分支被摇掉，`lib/denoise-debug.ts` 的读写也都被 `DEV_BUILD` 挡住；
 * * 不是用户功能：不进命令面板、不给快捷键。
 */

import { For, type JSX } from "solid-js";

import { Button } from "../components/ui/Button.tsx";
import { Dialog } from "../components/ui/Dialog.tsx";
import { t } from "../i18n/index.ts";
import type { MessageKey } from "../i18n/index.ts";
import { denoiseBackend, setDenoiseBackend, type DenoiseBackend } from "../lib/denoise-debug.ts";

const OPTIONS: readonly { value: DenoiseBackend; labelKey: MessageKey; hintKey: MessageKey }[] = [
  { value: "edge", labelKey: "debug.denoise.edge", hintKey: "debug.denoise.edgeHint" },
  { value: "wavelet", labelKey: "debug.denoise.wavelet", hintKey: "debug.denoise.waveletHint" },
];

export interface DenoiseDebugDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function DenoiseDebugDialog(props: DenoiseDebugDialogProps): JSX.Element {
  const current = (): DenoiseBackend => denoiseBackend();
  return (
    <Dialog
      open={props.open}
      title={t("debug.denoise.title")}
      onOpenChange={props.onOpenChange}
      footer={
        <>
          <Button variant="secondary" onClick={() => setDenoiseBackend(null)}>
            {t("debug.denoise.reset")}
          </Button>
          <Button variant="primary" onClick={() => props.onOpenChange(false)}>
            {t("common.close")}
          </Button>
        </>
      }
    >
      <div class="flex flex-col gap-3 text-fs-1">
        <p class="leading-relaxed text-fg-2">{t("debug.denoise.intro")}</p>
        <For each={OPTIONS}>
          {(option) => (
            <button
              type="button"
              class="flex flex-col gap-1 rounded-ui border px-3 py-2 text-left"
              classList={{
                "border-brand bg-surface-layer": current() === option.value,
                "border-line bg-surface-bar": current() !== option.value,
              }}
              aria-pressed={current() === option.value}
              onClick={() => setDenoiseBackend(option.value)}
            >
              <span class="font-semibold text-fg-1">{t(option.labelKey)}</span>
              <span class="text-fs-0 leading-snug text-fg-3">{t(option.hintKey)}</span>
            </button>
          )}
        </For>
        {/* 切换只影响下一次显影：这一句有变量（当前选中的那一套），不是静态说明。 */}
        <p class="text-fs-0 text-fg-3" role="status">
          {t("debug.denoise.current", { backend: t(`debug.denoise.${current()}` as MessageKey) })}
        </p>
      </div>
    </Dialog>
  );
}

export default DenoiseDebugDialog;
