import { createHash } from "node:crypto";
import {
  exportTimelineToEdl,
  exportTimelineToFcpxml,
  exportTimelineToMlt,
  exportTimelineToOtio,
  parseEdlTimeline,
  parseFcpxmlTimeline,
  parseMltTimeline,
  parseOtioTimeline,
  type Timeline,
  type TimelineClip,
} from "@easyvideogen/node-shared/timeline";
import { stableStringify } from "@/utils/media/modelOverrides";

/**
 * 可编辑交换格式往返证明：逐个调用 FCPXML / MLT / OTIO / EDL 的既有导出与导入，
 * 按稳定素材身份映射回原片段，输出每格式的帧偏差、损失项与原始工程散列。
 * ACT: 格式表达不了的字幕必须进入损失项，不能静默丢弃；往返函数不得改写原工程。
 */
export const exchangeProofFormats = ["fcpxml", "mlt", "otio", "edl"] as const;
export type ExchangeProofFormat = (typeof exchangeProofFormats)[number];

export type ExchangeProofLoss = {
  clipId: string;
  kind: string;
  /** 字幕片段在格式里无对应对象时单列 subtitle，便于按可编辑字幕核对。 */
  field: "subtitle" | "clip";
  reason: "formatCannotExpress";
  warnings: string[];
};

export type ExchangeProofClipMapping = {
  originalId: string;
  /** 导入后分配的片段 id；稳定映射仍以原始片段 id 输出。 */
  importedId?: string;
  kind: string;
  startDeltaTicks?: number;
  durationDeltaTicks?: number;
  errorFrames?: number;
  matchedBy?: "path" | "assetId" | "kind" | "text";
};

export type ExchangeProofFormatResult = {
  format: ExchangeProofFormat;
  exported: boolean;
  clipCount: number;
  mappings: ExchangeProofClipMapping[];
  losses: ExchangeProofLoss[];
  mainTrackDurationErrorFrames: number;
  maxClipErrorFrames: number;
  withinOneFrame: boolean;
  warnings: string[];
  error?: string;
};

export type ExchangeProofResult = {
  timebase: number;
  fps: { numerator: number; denominator: number };
  frameTicks: number;
  originalHash: string;
  afterHash: string;
  originalHashUnchanged: boolean;
  withinOneFrame: boolean;
  formats: ExchangeProofFormatResult[];
  losses: (ExchangeProofLoss & { format: ExchangeProofFormat })[];
  warnings: string[];
};

function normalizeAssetPath(path: string | undefined) {
  if (!path) return undefined;
  return path.replaceAll("\\", "/").replace(/^\.?\//, "");
}

function timelineHash(timeline: Timeline) {
  return createHash("sha256").update(stableStringify(timeline)).digest("hex");
}

type ImportedSection = { trackKind: string; clip: TimelineClip };

function importedSections(timeline: Timeline): ImportedSection[] {
  return timeline.tracks.flatMap(track => track.clips.map(clip => ({ trackKind: track.kind, clip })));
}

function matchImported(input: TimelineClip, inputTrackKind: string, pool: ImportedSection[], used: Set<TimelineClip>): { section: ImportedSection; matchedBy: NonNullable<ExchangeProofClipMapping["matchedBy"]> } | undefined {
  const inputPath = normalizeAssetPath(input.assetRef.path);
  const available = pool.filter(section => !used.has(section.clip));
  const byPath = inputPath ? available.find(section => normalizeAssetPath(section.clip.assetRef.path) === inputPath) : undefined;
  if (byPath) return { section: byPath, matchedBy: "path" };
  const byAsset = available.find(section => section.clip.assetRef.assetId === input.assetRef.assetId);
  if (byAsset) return { section: byAsset, matchedBy: "assetId" };
  if (input.assetRef.kind === "text") {
    const byText = available.find(section => section.clip.assetRef.kind === "text" && (section.clip.text ?? section.clip.name ?? "") === (input.text ?? input.name ?? ""));
    if (byText) return { section: byText, matchedBy: "text" };
    return undefined;
  }
  const byKind = available.find(section => section.clip.assetRef.kind === input.assetRef.kind && (section.trackKind === inputTrackKind || section.clip.assetRef.kind === "video"));
  if (byKind) return { section: byKind, matchedBy: "kind" };
  return undefined;
}

function roundTrip(format: ExchangeProofFormat, timeline: Timeline) {
  switch (format) {
    case "fcpxml": {
      const exported = exportTimelineToFcpxml(timeline, { fcpxmlPath: "assets/timeline/proof.fcpxml" });
      const imported = parseFcpxmlTimeline(exported.xml, { fcpxmlFilePath: "assets/timeline/proof.fcpxml" });
      return { warnings: [...exported.warnings, ...imported.warnings], imported: imported.timeline, exported: true };
    }
    case "mlt": {
      const exported = exportTimelineToMlt(timeline);
      const imported = parseMltTimeline(exported.xml);
      return { warnings: [...exported.warnings, ...imported.warnings], imported: imported.timeline, exported: true };
    }
    case "otio": {
      const exported = exportTimelineToOtio(timeline, { otioFilePath: "assets/timeline/proof.otio" });
      const imported = parseOtioTimeline(exported.otio, { otioFilePath: "assets/timeline/proof.otio" });
      return { warnings: [...exported.warnings, ...imported.warnings], imported: imported.timeline, exported: true };
    }
    case "edl": {
      const exported = exportTimelineToEdl(timeline);
      const imported = parseEdlTimeline(exported.edl);
      return { warnings: [...exported.warnings, ...imported.warnings], imported: imported.timeline, exported: true };
    }
  }
}

/** 对单个格式做真实导出+导入并生成按稳定ID映射的帧偏差与损失项。 */
export function proveExchangeFormat(timeline: Timeline, format: ExchangeProofFormat): ExchangeProofFormatResult {
  const fps = timeline.fps.numerator / timeline.fps.denominator;
  const frameTicks = timeline.timebase / fps;
  const inputSections: { trackKind: string; clip: TimelineClip }[] = timeline.tracks.flatMap(track => track.clips.map(clip => ({ trackKind: track.kind, clip })));
  try {
    const { warnings, imported } = roundTrip(format, timeline);
    const pool = importedSections(imported);
    const used = new Set<TimelineClip>();
    const mappings: ExchangeProofClipMapping[] = [];
    const losses: ExchangeProofLoss[] = [];
    for (const { trackKind, clip } of inputSections) {
      const matched = matchImported(clip, trackKind, pool, used);
      if (!matched) {
        const isSubtitle = clip.assetRef.kind === "text";
        losses.push({ clipId: clip.id, kind: clip.assetRef.kind, field: isSubtitle ? "subtitle" : "clip", reason: "formatCannotExpress", warnings: [...warnings] });
        mappings.push({ originalId: clip.id, kind: clip.assetRef.kind });
        continue;
      }
      used.add(matched.section.clip);
      const startDeltaTicks = matched.section.clip.start.ticks - clip.start.ticks;
      const durationDeltaTicks = matched.section.clip.duration.ticks - clip.duration.ticks;
      const errorFrames = Math.max(Math.abs(startDeltaTicks), Math.abs(durationDeltaTicks)) / frameTicks;
      mappings.push({
        originalId: clip.id,
        importedId: matched.section.clip.id,
        kind: clip.assetRef.kind,
        startDeltaTicks,
        durationDeltaTicks,
        errorFrames,
        matchedBy: matched.matchedBy,
      });
    }
    const videoMappings = mappings.filter(mapping => mapping.kind === "video" && mapping.durationDeltaTicks !== undefined);
    const mainTrackDurationErrorFrames = videoMappings.length
      ? Math.max(...videoMappings.map(mapping => Math.abs(mapping.durationDeltaTicks!) / frameTicks))
      : Number.POSITIVE_INFINITY;
    const maxClipErrorFrames = mappings.reduce((max, mapping) => Math.max(max, mapping.errorFrames ?? 0), 0);
    return {
      format,
      exported: true,
      clipCount: imported.tracks.reduce((sum, track) => sum + track.clips.length, 0),
      mappings,
      losses,
      mainTrackDurationErrorFrames,
      maxClipErrorFrames,
      withinOneFrame: mainTrackDurationErrorFrames <= 1,
      warnings,
    };
  } catch (error) {
    return {
      format,
      exported: false,
      clipCount: 0,
      mappings: [],
      losses: [],
      mainTrackDurationErrorFrames: Number.POSITIVE_INFINITY,
      maxClipErrorFrames: Number.POSITIVE_INFINITY,
      withinOneFrame: false,
      warnings: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 一次证明四种可编辑交换格式：主轨帧偏差、字幕等损失项、原工程散列是否保持不变。 */
export function proveExchangeRoundTrip(timeline: Timeline): ExchangeProofResult {
  const originalHash = timelineHash(timeline);
  const formats = exchangeProofFormats.map(format => proveExchangeFormat(timeline, format));
  const afterHash = timelineHash(timeline);
  const fps = timeline.fps.numerator / timeline.fps.denominator;
  return {
    timebase: timeline.timebase,
    fps: { ...timeline.fps },
    frameTicks: timeline.timebase / fps,
    originalHash,
    afterHash,
    originalHashUnchanged: originalHash === afterHash,
    withinOneFrame: formats.every(format => format.withinOneFrame),
    formats,
    losses: formats.flatMap(format => format.losses.map(loss => ({ ...loss, format: format.format }))),
    warnings: formats.flatMap(format => format.warnings),
  };
}
