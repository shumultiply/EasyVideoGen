import { resolveSubtitleStyle, type SubtitleAlignment, type TimelineSubtitleStyle } from "@easyvideogen/node-shared/timeline";

// ACT: 导出侧的字号、描边与安全区都按 1080 成片高度标定；预览舞台按实际高度等比换算，
// 换算只做线性缩放，不改导出已确定的默认值与上限。
export const previewSubtitleDesignHeightPx = 1080;

/** 导出侧安全区最多占画幅 30%（见 timelineExport 的 marginV 夹取），预览沿用同一上限。 */
const previewSubtitleMaxMarginRatio = 0.3;

export interface PreviewSubtitleRender {
  /** 设计稿像素 → 预览像素的比例；舞台高度尚未测量时为 0。 */
  scale: number;
  fontSizePx: number;
  lineHeight: number;
  fontWeight: number;
  /** 描边宽度（预览像素）；0 表示不描边。 */
  outlinePx: number;
  textAlign: SubtitleAlignment;
  /** 底部安全区（预览像素）；缺省表示沿用片段 transform 定位（旧工程行为）。 */
  marginBottomPx?: number;
  /** 时间轴级副行，导出时接在正文下一行。 */
  secondaryLine?: string;
}

function roundPreviewPx(value: number): number {
  return Math.round(value * 100) / 100;
}

export function previewSubtitleScale(stageHeightPx: number): number {
  if (!Number.isFinite(stageHeightPx) || stageHeightPx <= 0) return 0;
  return stageHeightPx / previewSubtitleDesignHeightPx;
}

/** 把时间轴字幕样式换成预览可直接写入 CSS 的像素值；未设置样式的旧工程回落到导出默认值。 */
export function resolvePreviewSubtitle(
  style: TimelineSubtitleStyle | undefined,
  stageHeightPx: number,
): PreviewSubtitleRender {
  const resolved = resolveSubtitleStyle(style);
  const scale = previewSubtitleScale(stageHeightPx);
  const marginVPx = resolved.marginVPx > 0
    ? Math.min(resolved.marginVPx, previewSubtitleDesignHeightPx * previewSubtitleMaxMarginRatio)
    : 0;
  return {
    scale,
    fontSizePx: roundPreviewPx(resolved.fontSizePx * scale),
    lineHeight: resolved.lineHeight,
    fontWeight: resolved.bold ? 700 : 400,
    outlinePx: roundPreviewPx(resolved.outlinePx * scale),
    textAlign: resolved.alignment,
    ...(marginVPx > 0 ? { marginBottomPx: roundPreviewPx(marginVPx * scale) } : {}),
    ...(resolved.secondaryLine !== undefined ? { secondaryLine: resolved.secondaryLine } : {}),
  };
}

/** 正文与时间轴级副行拼成烧录文本；空副行不追加第二行，与导出烧录的文本一致。 */
export function previewSubtitleText(text: string, secondaryLine?: string): string {
  return secondaryLine ? `${text}\n${secondaryLine}` : text;
}
