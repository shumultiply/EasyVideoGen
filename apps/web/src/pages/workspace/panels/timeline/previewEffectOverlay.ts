import {
  findTimelineEffect,
  normalizeTimelineEffectParams,
  type TimelineClipEffect,
  type TimelineEffectParams,
} from "@easyvideogen/node-shared/timeline";

// ACT: 效果参数里的像素值（暗角无像素参数、扫描线行距）按 1080 成片高度标定，
// 预览舞台按实际高度等比缩放，使同一行距在成片与预览里的观感一致。
export const previewOverlayDesignHeightPx = 1080;

/** 已能在预览里用 CSS 叠层还原的效果；其余效果由「导出生效」徽标说明。 */
export const previewOverlayEffectIds = ["vignette", "scanlines"] as const;

export type PreviewOverlayKind = typeof previewOverlayEffectIds[number];

export interface PreviewEffectOverlay {
  kind: PreviewOverlayKind;
  /** 直接写入叠层元素的 CSS background。 */
  background: string;
}

function cssNumber(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

function numberParam(params: TimelineEffectParams, key: string): number {
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function previewOverlayScale(stageHeightPx: number): number {
  if (!Number.isFinite(stageHeightPx) || stageHeightPx <= 0) return 0;
  return stageHeightPx / previewOverlayDesignHeightPx;
}

/** 暗角：强度 0..1 直接映射叠层不透明度，导出侧同参数区间是 vignette 角度 0.2..1.4。 */
export function vignetteBackground(strength: number): string {
  const alpha = Math.min(1, Math.max(0, strength));
  return `radial-gradient(ellipse at center, rgba(0, 0, 0, 0) 38%, rgba(0, 0, 0, ${cssNumber(alpha)}) 100%)`;
}

/**
 * 扫描线：与导出 drawgrid 的 1px 黑线 @0.35 同形状，行距按舞台缩放。
 * 舞台很小时行距会小于 1px，行厚同步缩小并保底，避免整片糊成灰色。
 */
export function scanlinesBackground(spacingPx: number, stageHeightPx: number): string {
  const scale = previewOverlayScale(stageHeightPx);
  const spacing = Math.max(1.5, spacingPx * scale);
  const thickness = Math.max(0.5, Math.min(spacing / 2, scale));
  const line = `rgba(0, 0, 0, 0.35) 0, rgba(0, 0, 0, 0.35) ${cssNumber(thickness)}px`;
  const gap = `rgba(0, 0, 0, 0) ${cssNumber(thickness)}px, rgba(0, 0, 0, 0) ${cssNumber(spacing)}px`;
  return `repeating-linear-gradient(to bottom, ${line}, ${gap})`;
}

/** 片段上可在预览还原的叠层；跳过 `enabled: false` 与非视频效果，舞台未测量时返回空。 */
export function previewEffectOverlays(
  effects: readonly TimelineClipEffect[] | undefined,
  stageHeightPx: number,
): PreviewEffectOverlay[] {
  const scale = previewOverlayScale(stageHeightPx);
  if (scale <= 0) return [];
  const overlays: PreviewEffectOverlay[] = [];
  for (const instance of effects ?? []) {
    if (instance.enabled === false) continue;
    const def = findTimelineEffect(instance.effectId);
    if (!def || def.scope !== "video") continue;
    const params = normalizeTimelineEffectParams(def, instance.params);
    if (def.id === "vignette") {
      const strength = numberParam(params, "amount");
      if (strength <= 0) continue;
      overlays.push({ kind: "vignette", background: vignetteBackground(strength) });
      continue;
    }
    if (def.id === "scanlines") {
      overlays.push({ kind: "scanlines", background: scanlinesBackground(numberParam(params, "spacing"), stageHeightPx) });
    }
  }
  return overlays;
}
