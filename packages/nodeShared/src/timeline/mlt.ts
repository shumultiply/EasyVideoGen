import { scopeTimelineToCanvas } from "./otio.ts";
import {
  clipSpeed,
  seamTransitionExchangeWarning,
  type FrameRate,
  type Timeline,
  type TimelineClip,
  type TimelineTrack,
} from "./types.ts";

/**
 * 时间轴 → MLT XML（有限子集，面向 Shotcut / Kdenlive / melt）。
 *
 * 结构：`<mlt>` + `<profile>` + 每条轨道一个 `<playlist>`（`<entry>` / `<blank>`）+ 每个片段一个
 * `<producer>` + 主 `<tractor>` 组合所有轨道，多视频轨补 `composite`、其余轨道补 `mix`。
 *
 * - 时间用整数帧（in/out 均为闭区间：`out = in + 时长 - 1`），帧率取 `timeline.fps` 的有理数，
 *   避免 29.97/23.976 的时间码累计误差。
 * - `speed ≠ 1` 用 `timewarp` 生产器（`warp_speed` / `warp_resource`）表达；倒放、定格、效果、
 *   转场、关键帧、变换、音量/淡入淡出都没有映射，写进 XML 注释与 warnings，不静默丢弃。
 * - 媒体 resource 直接使用 `assetRef.path`；图片用 `qimage`，音视频用 `avformat-novalidate`。
 * - 隐藏轨、禁用片段、文字/效果轨不导出并逐项告警；`muted` 轨写 `hide="audio"`。
 * - XML 文本与属性统一转义（& < > " '）并过滤 XML 1.0 非法字符；输出 UTF-8、以换行结尾。
 */

const defaultFrameRate: FrameRate = { numerator: 30, denominator: 1 };
const defaultWidth = 1920;
const defaultHeight = 1080;
const maxCommentLength = 500;

export interface MltExportOptions {
  /** 当前导出画布（工作区相对路径）；给出时只导出属于这张画布的片段。 */
  canvasPath?: string;
  /** 画布宽度；缺省 1920。 */
  width?: number;
  /** 画布高度；缺省 1080。 */
  height?: number;
}

export interface MltExportResult {
  xml: string;
  warnings: string[];
  clipCount: number;
}

/** 时间重映射字段按可选读取，兼容没有这些字段的旧数据。 */
type RemapFlags = { reverse?: boolean; freeze?: boolean };

interface FrameGrid {
  fps: FrameRate;
  timebase: number;
}

interface ProducerPlan {
  id: string;
  resource: string;
  service: "avformat-novalidate" | "qimage" | "timewarp";
  kind: TimelineClip["assetRef"]["kind"];
  inFrames: number;
  outFrames: number;
  lengthFrames: number;
  warpSpeed?: number;
}

type PlaylistItem =
  | { kind: "entry"; producerId: string; inFrames: number; outFrames: number; comments: string[] }
  | { kind: "blank"; lengthFrames: number };

interface PlaylistPlan {
  id: string;
  track: TimelineTrack;
  items: PlaylistItem[];
  endFrames: number;
  hideAudio: boolean;
}

interface MltCounters {
  hiddenTracks: number;
  hiddenTrackClips: number;
  textClips: number;
  effectClips: number;
  mutedTracks: number;
  disabledClips: number;
  missingPathClips: number;
  outOfRangeClips: number;
  offGridClips: number;
  retimedClips: number;
  unsupportedClips: number;
  audioTracks: number;
  trackVolumeTracks: number;
  trackOpacityTracks: number;
  trackMixerAttributes: string[];
}

function createCounters(): MltCounters {
  return {
    hiddenTracks: 0,
    hiddenTrackClips: 0,
    textClips: 0,
    effectClips: 0,
    mutedTracks: 0,
    disabledClips: 0,
    missingPathClips: 0,
    outOfRangeClips: 0,
    offGridClips: 0,
    retimedClips: 0,
    unsupportedClips: 0,
    audioTracks: 0,
    trackVolumeTracks: 0,
    trackOpacityTracks: 0,
    trackMixerAttributes: [],
  };
}

function validFrameRate(fps: FrameRate | undefined): fps is FrameRate {
  return !!fps
    && Number.isSafeInteger(fps.numerator) && fps.numerator > 0
    && Number.isSafeInteger(fps.denominator) && fps.denominator > 0;
}

function resolveFrameRate(fps: FrameRate, warnings: string[]): FrameRate {
  if (validFrameRate(fps)) return { ...fps };
  warnings.push("时间轴帧率无效，已按 30fps 导出");
  return { ...defaultFrameRate };
}

function resolveSize(options: MltExportOptions, warnings: string[]): { width: number; height: number } {
  const width = Number.isSafeInteger(options.width) && options.width! > 0 ? options.width! : defaultWidth;
  const height = Number.isSafeInteger(options.height) && options.height! > 0 ? options.height! : defaultHeight;
  if (options.width !== undefined && width !== options.width) warnings.push(`画布宽度 ${options.width} 无效，已按 ${defaultWidth} 导出`);
  if (options.height !== undefined && height !== options.height) warnings.push(`画布高度 ${options.height} 无效，已按 ${defaultHeight} 导出`);
  return { width, height };
}

function framesAt(grid: FrameGrid, ticks: number) {
  return Math.round((ticks * grid.fps.numerator) / (grid.timebase * grid.fps.denominator));
}

function isFrameAligned(grid: FrameGrid, ticks: number) {
  const exact = (ticks * grid.fps.numerator) / (grid.timebase * grid.fps.denominator);
  return Math.abs(exact - Math.round(exact)) < 1e-6;
}

function greatestCommonDivisor(left: number, right: number) {
  let a = Math.abs(left);
  let b = Math.abs(right);
  while (b !== 0) [a, b] = [b, a % b];
  return a === 0 ? 1 : a;
}

function frameRateLabel(fps: FrameRate) {
  const value = fps.numerator / fps.denominator;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function singleLine(value: string) {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
}

function limited(value: string, max = maxCommentLength) {
  const normalized = singleLine(value);
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

/** XML 1.0 非法字符过滤：丢掉控制符、孤立代理项与 U+FFFE/U+FFFF。 */
function sanitizeXmlText(value: string) {
  let result = "";
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
    if (code === 0xfffe || code === 0xffff) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[index]! + value[index + 1]!;
        index++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    result += value[index]!;
  }
  return result;
}

/** 所有用户内容（标题、名称、路径、注释）统一走这里再拼进 XML。 */
function escapeXml(value: string) {
  return sanitizeXmlText(value).replace(/[&<>"']/g, character => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&apos;";
    }
  });
}

/** XML 注释不允许含 `--`，也不允许以 `-` 结尾，这里统一改写并过滤控制符。 */
function xmlComment(value: string) {
  let text = sanitizeXmlText(singleLine(value)).replace(/--+/g, "- -");
  if (text.endsWith("-")) text = `${text} `;
  return `<!-- ${text} -->`;
}

function attribute(name: string, value: string | number) {
  return ` ${name}="${escapeXml(String(value))}"`;
}

function clipLabel(clip: TimelineClip) {
  const name = clip.name?.trim();
  return name && name.length > 0 ? name : clip.assetRef.assetId;
}

function sortedClips(clips: TimelineClip[]) {
  return [...clips].sort((left, right) => left.start.ticks - right.start.ticks
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

function remapFlagsOf(clip: TimelineClip): RemapFlags {
  return clip as TimelineClip & RemapFlags;
}

interface ClipPlan {
  retimed: boolean;
  unsupported: boolean;
  comments: string[];
}

/** 判断片段的时间重映射能力并生成注释；speed 非法、倒放、定格按 1× 导出。 */
function planTimeRemap(clip: TimelineClip): ClipPlan {
  const label = clipLabel(clip);
  const remap = remapFlagsOf(clip);
  const rawSpeed = clipSpeed(clip);
  const validSpeed = Number.isFinite(rawSpeed) && rawSpeed > 0;
  const freeze = remap.freeze === true;
  const reverse = remap.reverse === true;
  const retimed = validSpeed && rawSpeed !== 1 && !freeze && !reverse;
  const comments: string[] = [];
  let unsupported = false;
  if (retimed) {
    comments.push(`NOTE: 片段「${label}」按 timewarp 表达变速 ${rawSpeed}x，读写端需同时识别 warp_speed 与 warp_resource`);
  }
  if (reverse) {
    unsupported = true;
    comments.push(`UNSUPPORTED: 片段「${label}」倒放未映射，已按 1× 导出`);
  }
  if (freeze) {
    unsupported = true;
    comments.push(`UNSUPPORTED: 片段「${label}」定格未映射，已按 1× 导出`);
  }
  if (!validSpeed) {
    unsupported = true;
    comments.push(`UNSUPPORTED: 片段「${label}」的速度值 ${rawSpeed} 无法表达，已按 1× 导出`);
  }
  if (clip.transition) {
    unsupported = true;
    comments.push(`UNSUPPORTED: 片段「${label}」的转场 ${clip.transition.kind} 未映射`);
  }
  const effects = clip.effects?.filter(effect => effect.enabled !== false) ?? [];
  if (effects.length > 0) {
    unsupported = true;
    comments.push(`UNSUPPORTED: 片段「${label}」的 ${effects.length} 个效果未映射`);
  }
  if (clip.animations?.length) {
    unsupported = true;
    comments.push(`UNSUPPORTED: 片段「${label}」的关键帧动画未映射`);
  }
  if (clip.transform) {
    unsupported = true;
    comments.push(`UNSUPPORTED: 片段「${label}」的变换（位置/缩放/旋转/不透明度）未映射`);
  }
  if ((clip.volume !== undefined && clip.volume !== 1) || clip.audioFade) {
    unsupported = true;
    comments.push(`UNSUPPORTED: 片段「${label}」的音量或淡入淡出未映射`);
  }
  return { retimed, unsupported, comments };
}

interface ProducerInput {
  id: string;
  clip: TimelineClip;
  grid: FrameGrid;
  durationFrames: number;
  sourceInFrames: number;
  sourceOutFrames: number;
  retimed: boolean;
  speed: number;
  counters: MltCounters;
}

/** 片段 → 生产器 + 播放列表条目的帧范围（out 为闭区间）。 */
function planProducer(input: ProducerInput) {
  const { id, clip, grid, durationFrames, retimed, speed } = input;
  const path = clip.assetRef.path!;
  if (clip.assetRef.kind === "image") {
    // ACT: 图片没有源时长，直接用时间轴时长铺满，避免 qimage 在源入点越界时报错。
    const lengthFrames = durationFrames;
    return {
      producer: {
        id,
        resource: path,
        service: "qimage" as const,
        kind: clip.assetRef.kind,
        inFrames: 0,
        outFrames: lengthFrames - 1,
        lengthFrames,
      } satisfies ProducerPlan,
      inFrames: 0,
      outFrames: lengthFrames - 1,
    };
  }
  const sourceDurationFrames = clip.assetRef.sourceDuration
    ? Math.max(1, framesAt(grid, clip.assetRef.sourceDuration.ticks))
    : undefined;
  if (retimed) {
    const producerIn = Math.max(0, Math.round(input.sourceInFrames / speed));
    const producerOut = producerIn + durationFrames - 1;
    return {
      producer: {
        id,
        resource: path,
        service: "timewarp" as const,
        kind: clip.assetRef.kind,
        inFrames: producerIn,
        outFrames: producerOut,
        lengthFrames: Math.max(producerOut + 1, producerIn + 1),
        warpSpeed: speed,
      } satisfies ProducerPlan,
      inFrames: producerIn,
      outFrames: producerOut,
    };
  }
  const maxEntryOut = sourceDurationFrames !== undefined ? sourceDurationFrames - 1 : undefined;
  let entryOut = input.sourceInFrames + durationFrames - 1;
  if (maxEntryOut !== undefined && entryOut > maxEntryOut) {
    input.counters.outOfRangeClips++;
    entryOut = maxEntryOut;
  }
  if (entryOut <= input.sourceInFrames) {
    input.counters.outOfRangeClips++;
    return undefined;
  }
  const producerOut = Math.max(entryOut, input.sourceOutFrames - 1, input.sourceInFrames);
  return {
    producer: {
      id,
      resource: path,
      service: "avformat-novalidate" as const,
      kind: clip.assetRef.kind,
      inFrames: 0,
      outFrames: producerOut,
      lengthFrames: producerOut + 1,
    } satisfies ProducerPlan,
    inFrames: input.sourceInFrames,
    outFrames: entryOut,
  };
}

function buildPlaylists(timeline: Timeline, grid: FrameGrid, warnings: string[], counters: MltCounters) {
  const producers: ProducerPlan[] = [];
  const playlists: PlaylistPlan[] = [];
  const activeTracks = timeline.tracks.filter(track => {
    if (!track.hidden) return true;
    counters.hiddenTracks++;
    counters.hiddenTrackClips += track.clips.length;
    return false;
  });
  for (const track of activeTracks) {
    if (track.kind === "text") {
      counters.textClips += track.clips.length;
      continue;
    }
    if (track.kind === "effect") {
      counters.effectClips += track.clips.length;
    }
  }
  const videoTracks = activeTracks.filter(track => track.kind === "video");
  const audioTracks = activeTracks.filter(track => track.kind === "audio");
  for (const track of [...videoTracks, ...audioTracks]) {
    const items: PlaylistItem[] = [];
    let cursor = 0;
    for (const clip of sortedClips(track.clips)) {
      if (clip.enabled === false) {
        counters.disabledClips++;
        continue;
      }
      if (clip.assetRef.kind === "text") {
        counters.textClips++;
        continue;
      }
      if (!clip.assetRef.path) {
        counters.missingPathClips++;
        continue;
      }
      if (!isFrameAligned(grid, clip.start.ticks) || !isFrameAligned(grid, clip.duration.ticks)
        || !isFrameAligned(grid, clip.trimIn.ticks) || !isFrameAligned(grid, clip.trimOut.ticks)) {
        counters.offGridClips++;
      }
      const startFrames = Math.max(0, framesAt(grid, clip.start.ticks));
      const durationFrames = Math.max(1, framesAt(grid, clip.duration.ticks));
      const remap = planTimeRemap(clip);
      const retimed = remap.retimed || remapFlagsOf(clip).reverse === true || remapFlagsOf(clip).freeze === true || !Number.isFinite(clipSpeed(clip)) || clipSpeed(clip) <= 0;
      if (retimed) counters.retimedClips++;
      if (remap.unsupported) counters.unsupportedClips++;
      const planned = planProducer({
        id: `producer${producers.length}`,
        clip,
        grid,
        durationFrames,
        sourceInFrames: Math.max(0, framesAt(grid, clip.trimIn.ticks)),
        sourceOutFrames: Math.max(1, framesAt(grid, clip.trimOut.ticks)),
        retimed: remap.retimed,
        speed: remap.retimed ? clipSpeed(clip) : 1,
        counters,
      });
      if (!planned) continue;
      if (startFrames > cursor) items.push({ kind: "blank", lengthFrames: startFrames - cursor });
      producers.push(planned.producer);
      items.push({ kind: "entry", producerId: planned.producer.id, inFrames: planned.inFrames, outFrames: planned.outFrames, comments: remap.comments });
      cursor = startFrames + durationFrames;
    }
    if (!items.some(item => item.kind === "entry")) continue;
    if (track.kind === "audio") counters.audioTracks++;
    if (track.muted) counters.mutedTracks++;
    if (track.volume !== undefined && track.volume !== 1) counters.trackVolumeTracks++;
    if (track.opacity !== undefined && track.opacity !== 1) counters.trackOpacityTracks++;
    // ACT: 轨道级音频属性 MLT 子集不映射，必须留 warning，不能静默丢弃。
    if (track.pan !== undefined && track.pan !== 0) counters.trackMixerAttributes.push("轨道声像");
    if (track.limiter !== undefined) counters.trackMixerAttributes.push("轨道限幅");
    if (track.solo === true) counters.trackMixerAttributes.push("轨道独奏");
    if (track.busId !== undefined) counters.trackMixerAttributes.push("音频总线");
    if (track.ducking !== undefined) counters.trackMixerAttributes.push("自动闪避");
    playlists.push({
      id: `playlist${playlists.length}`,
      track,
      items,
      endFrames: cursor,
      hideAudio: track.muted === true,
    });
  }
  if (playlists.length === 0) warnings.push("时间轴没有可导出的片段，已输出空 MLT 工程");
  return { producers, playlists };
}

function renderProducer(producer: ProducerPlan) {
  // ACT: timewarp 以 resource 的 `[speed:]resource` 形式描述变速，warp_* 是 MLT 写出的兼容属性。
  const resource = producer.service === "timewarp" ? `${producer.warpSpeed}:${producer.resource}` : producer.resource;
  const lines: string[] = [];
  lines.push(`  <producer${attribute("id", producer.id)}${attribute("in", producer.inFrames)}${attribute("out", producer.outFrames)}>`);
  lines.push(`    <property name="length">${producer.lengthFrames}</property>`);
  lines.push(`    <property name="eof">pause</property>`);
  lines.push(`    <property name="resource">${escapeXml(resource)}</property>`);
  lines.push(`    <property name="mlt_service">${producer.service}</property>`);
  if (producer.service === "timewarp") {
    lines.push(`    <property name="warp_resource">${escapeXml(producer.resource)}</property>`);
    lines.push(`    <property name="warp_speed">${producer.warpSpeed}</property>`);
  }
  if (producer.kind === "audio") {
    lines.push('    <property name="audio_index">1</property>');
    lines.push('    <property name="video_index">-1</property>');
  }
  lines.push("  </producer>");
  return lines;
}

function renderPlaylist(playlist: PlaylistPlan) {
  const lines: string[] = [];
  lines.push(`  <playlist${attribute("id", playlist.id)}>`);
  lines.push(`    <property name="kdenlive:playlistid">${escapeXml(playlist.track.id)}</property>`);
  lines.push(`    <property name="shotcut:name">${escapeXml(playlist.track.name?.trim() || playlist.track.id)}</property>`);
  for (const item of playlist.items) {
    if (item.kind === "blank") {
      lines.push(`    <blank${attribute("length", item.lengthFrames)}/>`);
      continue;
    }
    for (const comment of item.comments) lines.push(`    ${xmlComment(comment)}`);
    lines.push(`    <entry${attribute("producer", item.producerId)}${attribute("in", item.inFrames)}${attribute("out", item.outFrames)}/>`);
  }
  lines.push("  </playlist>");
  return lines;
}

function renderTransition(id: string, service: "mix" | "composite", aTrack: number, bTrack: number) {
  const lines = [
    `    <transition${attribute("id", id)}>`,
    `      <property name="a_track">${aTrack}</property>`,
    `      <property name="b_track">${bTrack}</property>`,
    `      <property name="mlt_service">${service}</property>`,
    "      <property name=\"always_active\">1</property>",
  ];
  if (service === "mix") {
    lines.push('      <property name="sum">1</property>');
    lines.push('      <property name="accepts_blanks">1</property>');
  }
  lines.push("    </transition>");
  return lines;
}

function renderTractor(playlists: PlaylistPlan[]) {
  const totalFrames = playlists.reduce((total, playlist) => Math.max(total, playlist.endFrames), 0);
  const lines: string[] = [];
  lines.push(`  <tractor${attribute("id", "tractor0")}${attribute("in", 0)}${attribute("out", Math.max(0, totalFrames - 1))}>`);
  lines.push('    <property name="kdenlive:projectTractor">1</property>');
  for (const playlist of playlists) {
    lines.push(`    <track${attribute("producer", playlist.id)}${playlist.hideAudio ? attribute("hide", "audio") : ""}/>`);
  }
  let transitionIndex = 0;
  for (const [index, playlist] of playlists.entries()) {
    if (index === 0) continue;
    lines.push(...renderTransition(`transition${transitionIndex++}`, "mix", 0, index));
    if (playlist.track.kind === "video") {
      lines.push(...renderTransition(`transition${transitionIndex++}`, "composite", 0, index));
    }
  }
  lines.push("  </tractor>");
  return lines;
}

function globalComments(playlists: PlaylistPlan[], counters: MltCounters) {
  const comments: string[] = [];
  if (counters.hiddenTracks > 0) comments.push(`UNSUPPORTED: ${counters.hiddenTracks} 条隐藏轨道（共 ${counters.hiddenTrackClips} 个片段）未导出`);
  if (counters.textClips > 0) comments.push(`UNSUPPORTED: ${counters.textClips} 条文字/字幕片段未导出，MLT 子集不含字幕轨`);
  if (counters.effectClips > 0) comments.push(`UNSUPPORTED: ${counters.effectClips} 条效果轨片段未导出`);
  if (counters.disabledClips > 0) comments.push(`UNSUPPORTED: ${counters.disabledClips} 个已禁用片段未导出`);
  if (counters.missingPathClips > 0) comments.push(`UNSUPPORTED: ${counters.missingPathClips} 个片段缺少源文件路径，未导出`);
  if (counters.outOfRangeClips > 0) comments.push(`UNSUPPORTED: ${counters.outOfRangeClips} 个片段的源窗口超出素材时长，已按素材时长裁剪或跳过`);
  if (counters.mutedTracks > 0) comments.push(`NOTE: ${counters.mutedTracks} 条静音轨道已写 hide="audio"`);
  if (counters.trackVolumeTracks > 0) comments.push(`UNSUPPORTED: ${counters.trackVolumeTracks} 条轨道的音量未映射`);
  if (counters.trackOpacityTracks > 0) comments.push(`UNSUPPORTED: ${counters.trackOpacityTracks} 条轨道的不透明度未映射`);
  if (counters.trackMixerAttributes.length) {
    const unique = [...new Set(counters.trackMixerAttributes)];
    comments.push(`UNSUPPORTED: 轨道音频属性未映射（${unique.join("、")}）`);
  }
  if (counters.offGridClips > 0) comments.push(`NOTE: ${counters.offGridClips} 个片段时间不在帧边界上，已按最近帧取整`);
  if (playlists.length === 0) comments.push("NOTE: 时间轴没有可导出的片段");
  return comments;
}

function appendWarnings(warnings: string[], counters: MltCounters) {
  if (counters.hiddenTracks > 0) warnings.push(`${counters.hiddenTracks} 条隐藏轨道未导出（共 ${counters.hiddenTrackClips} 个片段）`);
  if (counters.textClips > 0) warnings.push(`${counters.textClips} 条文字/字幕片段未导出（MLT 子集不含字幕轨）`);
  if (counters.effectClips > 0) warnings.push(`${counters.effectClips} 条效果轨片段未导出`);
  if (counters.disabledClips > 0) warnings.push(`${counters.disabledClips} 个已禁用片段未导出`);
  if (counters.missingPathClips > 0) warnings.push(`${counters.missingPathClips} 个片段缺少源文件路径，未导出`);
  if (counters.outOfRangeClips > 0) warnings.push(`${counters.outOfRangeClips} 个片段的源窗口超出素材时长，已按素材时长裁剪或跳过`);
  if (counters.mutedTracks > 0) warnings.push(`${counters.mutedTracks} 条静音轨道以 hide="audio" 导出`);
  if (counters.trackVolumeTracks > 0) warnings.push(`${counters.trackVolumeTracks} 条轨道的音量未导出`);
  if (counters.trackOpacityTracks > 0) warnings.push(`${counters.trackOpacityTracks} 条轨道的不透明度未导出`);
  if (counters.trackMixerAttributes.length) {
    const unique = [...new Set(counters.trackMixerAttributes)];
    warnings.push(`${unique.join("、")}在 MLT 导出中没有对应表达，未导出`);
  }
  if (counters.offGridClips > 0) warnings.push(`${counters.offGridClips} 个片段时间不在帧边界上，已按最近帧取整`);
  if (counters.retimedClips > 0) warnings.push(`${counters.retimedClips} 个片段带变速/倒放/定格，变速用 timewarp 表达，倒放与定格已在注释中标明`);
  if (counters.unsupportedClips > 0) warnings.push(`${counters.unsupportedClips} 个片段含转场/效果/关键帧/变换/音量变化，已在注释中标明未映射`);
  if (counters.audioTracks > 0) warnings.push(`${counters.audioTracks} 条音频轨已写入播放列表`);
}

function renderDocument(input: {
  title: string;
  fps: FrameRate;
  width: number;
  height: number;
  comments: string[];
  producers: ProducerPlan[];
  playlists: PlaylistPlan[];
}) {
  const { fps, width, height } = input;
  const aspect = greatestCommonDivisor(width, height);
  const description = `${width}x${height} ${frameRateLabel(fps)} fps`;
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<mlt${attribute("LC_NUMERIC", "C")}${attribute("version", "7.0")}${attribute("title", limited(input.title, 200))}>`,
    `  <profile${attribute("description", description)}${attribute("width", width)}${attribute("height", height)}${attribute("progressive", 1)}${attribute("sample_aspect_num", 1)}${attribute("sample_aspect_den", 1)}${attribute("display_aspect_num", width / aspect)}${attribute("display_aspect_den", height / aspect)}${attribute("frame_rate_num", fps.numerator)}${attribute("frame_rate_den", fps.denominator)}${attribute("colorspace", "709")}/>`,
    "",
  ];
  for (const comment of input.comments) lines.push(`  ${xmlComment(comment)}`);
  if (input.comments.length > 0) lines.push("");
  for (const producer of input.producers) lines.push(...renderProducer(producer));
  if (input.producers.length > 0) lines.push("");
  for (const playlist of input.playlists) lines.push(...renderPlaylist(playlist));
  if (input.playlists.length > 0) lines.push("");
  lines.push(...renderTractor(input.playlists));
  lines.push("</mlt>");
  const xml = lines.join("\n");
  return xml.endsWith("\n") ? xml : `${xml}\n`;
}

export function exportTimelineToMlt(timeline: Timeline, options: MltExportOptions = {}): MltExportResult {
  const warnings: string[] = [];
  const scoped = scopeTimelineToCanvas(timeline, options.canvasPath);
  // ACT: 速度曲线与多机位是时间轴本地语义，交换格式没有对应表达；显式告警而不是静默按 1×/多轨处理。
  const timeMapClipCount = scoped.timeline.tracks.reduce((count, track) => count + track.clips.filter(clip => clip.timeMap !== undefined).length, 0);
  const multicamGroupCount = scoped.timeline.multicamGroups?.length ?? 0;
  if (timeMapClipCount > 0) warnings.push(`${timeMapClipCount} 个速度曲线片段在交换格式中没有对应表达，已按 1× 写入`);
  if (multicamGroupCount > 0) warnings.push(`${multicamGroupCount} 个多机位组在交换格式中没有对应表达，已按普通多轨写入`);
  if (scoped.skippedClipIds.length > 0) warnings.push(`${scoped.skippedClipIds.length} 个片段属于其他画布，未导出`);
  const seamWarning = seamTransitionExchangeWarning(scoped.timeline);
  if (seamWarning) warnings.push(seamWarning);
  const fps = resolveFrameRate(scoped.timeline.fps, warnings);
  const { width, height } = resolveSize(options, warnings);
  const grid: FrameGrid = { fps, timebase: scoped.timeline.timebase };
  const counters = createCounters();
  const built = buildPlaylists(scoped.timeline, grid, warnings, counters);
  appendWarnings(warnings, counters);
  const title = limited(scoped.timeline.name ?? scoped.timeline.id, 200) || "timeline";
  const xml = renderDocument({
    title,
    fps,
    width,
    height,
    comments: globalComments(built.playlists, counters),
    producers: built.producers,
    playlists: built.playlists,
  });
  const clipCount = built.producers.length;
  return { xml, warnings, clipCount };
}

export function serializeMlt(timeline: Timeline, options: MltExportOptions = {}): string {
  return exportTimelineToMlt(timeline, options).xml;
}
