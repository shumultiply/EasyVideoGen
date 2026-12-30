// ACT: MLT XML（有限子集）→ 时间轴，与 mlt.ts 的导出互为往返。
// 只恢复 playlist/tractor 里的片段位置、源窗口与 timewarp 变速；MLT 没有对应表达的能力逐项告警。
import {
  DEFAULT_TIMELINE_TIMEBASE,
  FRAME_RATE_30,
  TIMELINE_SCHEMA_VERSION,
  createFrameRate,
  createMediaTime,
  framesToMediaTime,
  maxClipSpeed,
  minClipSpeed,
  sourceWindowToTimelineTicks,
  timelineTicksToSourceTicks,
  type FrameRate,
  type Timeline,
  type TimelineAssetKind,
  type TimelineClip,
  type TimelineTrack,
} from "./types.ts";
import { validateTimeline } from "./validate.ts";

export interface MltImportOptions {
  /** 目标时间基，缺省 DEFAULT_TIMELINE_TIMEBASE。 */
  timebase?: number;
  /** 目标帧率，缺省读 profile 的 frame_rate_num/frame_rate_den，再缺省 30fps。 */
  fps?: FrameRate;
}

export interface MltImportResult {
  timeline: Timeline;
  warnings: string[];
  clipCount: number;
  trackCount: number;
}

const defaultFrameRate: FrameRate = { ...FRAME_RATE_30 };
const videoExtensions = new Set(["mp4", "mov", "mkv", "webm", "avi", "m4v", "mxf", "mts", "mpg", "mpeg", "ts"]);
const audioExtensions = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "aif", "aiff"]);
const imageExtensions = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff", "avif", "heic"]);
/** 与 validate.ts 的轨道/资产兼容表同口径；本模块只导入 video/audio 轨。 */
const compatibleAssets: Record<"video" | "audio", readonly TimelineAssetKind[]> = {
  video: ["video", "image", "timeline"],
  audio: ["audio", "video"],
};
/** 资源串里可直接剥掉的服务前缀；`speed:path` 由变速分支单独处理。 */
const knownServicePrefixes = new Set(["avformat", "avformat-novalidate", "qimage", "qimage2", "pixbuf", "timewarp"]);
/** 字幕/标题类生产器：MLT 子集没有对应轨道表达，整条跳过。 */
const textServices = new Set(["qtext", "kdenlivetitle", "pango", "dynamictext", "subtitle", "kdenlive:subtitle"]);
/** 导出自己写出的结构性服务：mix/composite 是轨道混音/叠化，不是用户转场，导入时忽略不告警。 */
const structuralServices = new Set(["mix", "composite", "frei0r.cairoblend", "qtblend"]);

interface XmlElement {
  tag: string;
  attributes: Record<string, string>;
  children: XmlElement[];
  text: string;
}

interface ParseContext {
  timebase: number;
  fps: FrameRate;
  warnings: string[];
  producers: Map<string, ImportedProducer>;
  playlists: Map<string, ImportedPlaylist>;
  tractors: Set<string>;
  clipIds: Set<string>;
  counters: ImportCounters;
}

interface ImportedProducer {
  id: string;
  path?: string;
  kind?: TimelineAssetKind;
  speed: number;
  /** 媒体路径无法对应工作区文件：使用它的片段整条跳过。 */
  skipped: boolean;
  /** producer 自身声明的源窗口（帧号）；tractor 直接引用 producer 时作为单片段轨道的范围。 */
  inFrames: number;
  outFrames: number;
}

type PlaylistItem =
  | { kind: "entry"; producerId: string; inFrames: number; outFrames: number }
  | { kind: "blank"; lengthFrames: number };

interface ImportedPlaylist {
  id: string;
  trackId?: string;
  name?: string;
  items: PlaylistItem[];
}

interface ImportCounters {
  filters: number;
  filterServices: Set<string>;
  chains: number;
  transitions: number;
  transitionServices: Set<string>;
  subtitleProducers: number;
  subtitleServices: Set<string>;
  privateProperties: number;
  nestedTractors: number;
  unknownTags: Map<string, number>;
  missingRefs: number;
  missingMediaClips: number;
  skippedClips: number;
  unreferencedPlaylists: number;
}

function createCounters(): ImportCounters {
  return {
    filters: 0,
    filterServices: new Set<string>(),
    chains: 0,
    transitions: 0,
    transitionServices: new Set<string>(),
    subtitleProducers: 0,
    subtitleServices: new Set<string>(),
    privateProperties: 0,
    nestedTractors: 0,
    unknownTags: new Map<string, number>(),
    missingRefs: 0,
    missingMediaClips: 0,
    skippedClips: 0,
    unreferencedPlaylists: 0,
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// ---------------------------------------------------------------------------
// 最小 XML 解析器：元素/属性/文本与注释；注释单独收集，用于还原导出写下的 UNSUPPORTED 说明。
// ---------------------------------------------------------------------------

function decodeXmlEntities(text: string) {
  return text.replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
    return named[entity] ?? match;
  });
}

function parseMltDocument(xml: string): { root: XmlElement; comments: string[] } {
  const source = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const comments: string[] = [];
  let index = 0;
  const invalid = (): never => {
    throw new Error("MLT 内容不是合法的 XML，请确认文件未损坏后重试");
  };
  const skipWhitespace = () => {
    while (index < source.length && /\s/.test(source[index]!)) index++;
  };
  const readComment = () => {
    const end = source.indexOf("-->", index);
    if (end < 0) invalid();
    comments.push(source.slice(index + 4, end).trim());
    index = end + 3;
  };
  // ACT: 跳过 XML 声明、DOCTYPE 与注释；DOCTYPE 的内部子集里可能有 >，按方括号配对忽略。
  const skipProlog = () => {
    for (;;) {
      skipWhitespace();
      if (source.startsWith("<?", index)) {
        const end = source.indexOf("?>", index);
        if (end < 0) invalid();
        index = end + 2;
        continue;
      }
      if (source.startsWith("<!--", index)) {
        readComment();
        continue;
      }
      if (source.startsWith("<!", index)) {
        let depth = 0;
        let end = -1;
        for (let cursor = index + 2; cursor < source.length; cursor++) {
          const character = source[cursor];
          if (character === "[") depth++;
          else if (character === "]") depth--;
          else if (character === ">" && depth <= 0) {
            end = cursor;
            break;
          }
        }
        if (end < 0) invalid();
        index = end + 1;
        continue;
      }
      return;
    }
  };
  const parseElement = (depth: number): XmlElement => {
    if (depth > 256) invalid();
    if (source[index] !== "<") invalid();
    index++;
    const tagMatch = /^[A-Za-z_][\w.:-]*/.exec(source.slice(index));
    if (!tagMatch) return invalid();
    const tag = tagMatch[0];
    index += tag.length;
    const attributes: Record<string, string> = {};
    const children: XmlElement[] = [];
    let text = "";
    for (;;) {
      skipWhitespace();
      if (source.startsWith("/>", index)) {
        index += 2;
        return { tag, attributes, children, text };
      }
      if (source[index] === ">") {
        index++;
        break;
      }
      const nameMatch = /^[A-Za-z_:][\w.:-]*/.exec(source.slice(index));
      if (!nameMatch) return invalid();
      const name = nameMatch[0];
      index += name.length;
      skipWhitespace();
      if (source[index] !== "=") invalid();
      index++;
      skipWhitespace();
      const quote = source[index];
      if (quote !== "\"" && quote !== "'") invalid();
      index++;
      let value = "";
      while (index < source.length && source[index] !== quote) {
        value += source[index]!;
        index++;
      }
      if (source[index] !== quote) invalid();
      index++;
      attributes[name] = decodeXmlEntities(value);
    }
    for (;;) {
      if (source.startsWith("</", index)) {
        index += 2;
        const closeMatch = /^[A-Za-z_][\w.:-]*/.exec(source.slice(index));
        if (closeMatch?.[0] !== tag) invalid();
        index += tag.length;
        skipWhitespace();
        if (source[index] !== ">") invalid();
        index++;
        return { tag, attributes, children, text };
      }
      if (source.startsWith("<!--", index)) {
        readComment();
        continue;
      }
      if (source.startsWith("<![CDATA[", index)) {
        const end = source.indexOf("]]>", index);
        if (end < 0) invalid();
        text += source.slice(index + 9, end);
        index = end + 3;
        continue;
      }
      if (source[index] === "<") {
        children.push(parseElement(depth + 1));
        continue;
      }
      const next = source.indexOf("<", index);
      if (next < 0) invalid();
      text += decodeXmlEntities(source.slice(index, next));
      index = next;
    }
  };
  skipProlog();
  const root = parseElement(1);
  skipProlog();
  if (index < source.length) invalid();
  return { root, comments };
}

function firstChild(node: XmlElement | undefined, tag: string): XmlElement | undefined {
  return node?.children.find(child => child.tag === tag);
}

function childElements(node: XmlElement, tag: string): XmlElement[] {
  return node.children.filter(child => child.tag === tag);
}

function propertiesOf(node: XmlElement): Map<string, string> {
  const result = new Map<string, string>();
  for (const child of node.children) {
    if (child.tag !== "property") continue;
    const name = nonEmptyString(child.attributes.name);
    if (!name) continue;
    result.set(name, child.text.trim());
  }
  return result;
}

// ---------------------------------------------------------------------------
// 帧率 / 时间基 / 媒体路径
// ---------------------------------------------------------------------------

function resolveTimebase(options: MltImportOptions): number {
  if (options.timebase === undefined) return DEFAULT_TIMELINE_TIMEBASE;
  if (!Number.isSafeInteger(options.timebase) || options.timebase <= 0) throw new RangeError("timebase 必须是正整数");
  return options.timebase;
}

function resolveFrameRate(profile: XmlElement | undefined, options: MltImportOptions, warnings: string[]): FrameRate {
  if (options.fps !== undefined) {
    const { numerator, denominator } = options.fps;
    if (!Number.isSafeInteger(numerator) || numerator <= 0 || !Number.isSafeInteger(denominator) || denominator <= 0) {
      throw new RangeError("帧率必须是正有理数");
    }
    return createFrameRate(numerator, denominator);
  }
  const numerator = Number(profile?.attributes.frame_rate_num);
  const denominator = Number(profile?.attributes.frame_rate_den);
  if (Number.isSafeInteger(numerator) && numerator > 0 && Number.isSafeInteger(denominator) && denominator > 0) {
    return createFrameRate(numerator, denominator);
  }
  warnings.push("MLT 没有可识别的帧率信息，已按 30fps 导入；需要精确帧率时请在参数里显式指定");
  return { ...defaultFrameRate };
}

function toPosixPath(path: string) {
  return path.replaceAll("\\", "/");
}

function posixSegments(path: string) {
  return toPosixPath(path).split("/").filter(segment => segment.length > 0 && segment !== ".");
}

function isLocalAbsolutePath(path: string) {
  return path.startsWith("/") || /^[a-zA-Z]:\//.test(path);
}

function isUrlPath(path: string) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) && !isLocalAbsolutePath(path);
}

/** 工作区相对路径 → 规范化 posix 路径；URL、本地绝对路径与越界路径返回跳过原因。 */
function resolveMediaPath(raw: string, label: string, warnings: string[]): { path?: string; skipped: boolean } {
  // ACT: 只对合法的 %XX 转义解码，避免文件名里的字面 % 被误判成编码错误而丢片段。
  let decoded: string;
  try {
    decoded = toPosixPath(/%[0-9A-Fa-f]{2}/.test(raw) ? decodeURIComponent(raw) : raw);
  } catch {
    // ACT: 解码失败按原文处理，文件名里的字面 % 不能导致整片段丢失。
    decoded = toPosixPath(raw);
    warnings.push(`${label}的媒体路径包含无法解析的百分号编码，已按原文路径处理`);
  }
  const trimmed = decoded.trim();
  if (!trimmed) return { skipped: false };
  const normalized = trimmed.startsWith("file://") ? trimmed.slice("file://".length) : trimmed;
  if (isUrlPath(normalized)) {
    warnings.push(`${label}的媒体路径是 URL（${normalized}），无法对应工作区文件，已跳过该片段`);
    return { skipped: true };
  }
  if (isLocalAbsolutePath(normalized)) {
    warnings.push(`${label}的媒体路径是本地绝对路径（${normalized}），无法对应工作区文件，已跳过该片段`);
    return { skipped: true };
  }
  const segments = posixSegments(normalized);
  if (segments.includes("..")) {
    warnings.push(`${label}的媒体路径超出工作区（${normalized}），已跳过该片段`);
    return { skipped: true };
  }
  if (!segments.length) return { skipped: false };
  return { path: segments.join("/"), skipped: false };
}

function inferAssetKindFromPath(path: string | undefined): TimelineAssetKind | undefined {
  if (!path) return undefined;
  const segments = posixSegments(path);
  const fileName = segments[segments.length - 1] ?? "";
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0 || dot === fileName.length - 1) return undefined;
  const extension = fileName.slice(dot + 1).toLowerCase();
  if (videoExtensions.has(extension)) return "video";
  if (audioExtensions.has(extension)) return "audio";
  if (imageExtensions.has(extension)) return "image";
  return undefined;
}

/** assetId 约定是 assets/<assetId>/ 的首段；无法判定时回落到文件名（去扩展名）。 */
function inferAssetIdFromPath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const segments = posixSegments(path);
  if (segments[0] === "assets" && segments.length >= 3 && segments[1]) return segments[1];
  const fileName = segments[segments.length - 1];
  if (!fileName) return undefined;
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

// ---------------------------------------------------------------------------
// producer：resource / mlt_service / warp_speed → 素材路径、类型与速度
// ---------------------------------------------------------------------------

interface ResourceParts {
  service?: string;
  resource: string;
  speed?: number;
}

/** 拆 `avformat:path` / `qimage:path` 与 `2:path`，`scheme://` 不当作服务前缀。 */
function splitResource(raw: string): ResourceParts {
  const prefixed = /^([A-Za-z][A-Za-z0-9_-]*):(?!\/\/)([\s\S]*)$/.exec(raw);
  if (prefixed) {
    const service = prefixed[1]!.toLowerCase();
    return knownServicePrefixes.has(service) ? { service, resource: prefixed[2]! } : { resource: raw };
  }
  const speedPrefixed = /^(\d+(?:\.\d+)?|\.\d+):([\s\S]+)$/.exec(raw);
  if (speedPrefixed) return { resource: speedPrefixed[2]!, speed: Number(speedPrefixed[1]) };
  return { resource: raw };
}

/** 生产器的原生媒体类型：服务名、audio/video 索引、扩展名依次判断。 */
function producerKindOf(input: {
  service?: string;
  path?: string;
  element: XmlElement;
  properties: Map<string, string>;
  warnings: string[];
  label: string;
}): TimelineAssetKind | undefined {
  const { service, path, element, properties, warnings, label } = input;
  if (service && (service === "qimage" || service === "qimage2" || service === "pixbuf")) return "image";
  const hasVideoAttribute = element.attributes.hasVideo;
  const hasAudioAttribute = element.attributes.hasAudio;
  if (hasVideoAttribute === "0" && hasAudioAttribute === "1") return "audio";
  if (hasVideoAttribute === "1" && hasAudioAttribute === "0") return "video";
  const audioIndex = properties.get("audio_index");
  const videoIndex = properties.get("video_index");
  if (videoIndex === "-1" && audioIndex !== undefined && audioIndex !== "-1") return "audio";
  if (audioIndex === "-1" && videoIndex !== undefined && videoIndex !== "-1") return "video";
  const fromPath = inferAssetKindFromPath(path);
  if (fromPath) return fromPath;
  if (path) warnings.push(`${label}的素材类型无法从扩展名判断，已按轨道类型导入`);
  return undefined;
}

function importProducers(root: XmlElement, context: ParseContext) {
  for (const element of childElements(root, "producer")) {
    const id = nonEmptyString(element.attributes.id);
    if (!id) {
      context.warnings.push("MLT 中有一个 producer 缺少 id，已跳过");
      continue;
    }
    const label = `producer「${id}」`;
    const properties = propertiesOf(element);
    // ACT: 标准 MLT 用 property 写 resource/mlt_service；少数简化导出写同名属性，这里一并接受。
    const rawResource = (properties.get("resource") ?? element.attributes.resource ?? "").trim();
    const parts = splitResource(rawResource);
    const declaredService = (properties.get("mlt_service") ?? element.attributes.mlt_service ?? "").trim().toLowerCase();
    const service = declaredService || parts.service;
    const warpSpeedRaw = properties.get("warp_speed");
    const speedFromPrefix = parts.speed;
    const timewarp = service === "timewarp" || warpSpeedRaw !== undefined || speedFromPrefix !== undefined;
    if (service && textServices.has(service)) {
      context.counters.subtitleProducers++;
      context.counters.subtitleServices.add(service);
      continue;
    }
    let speed = 1;
    let resource = parts.service ? parts.resource : rawResource;
    if (timewarp) {
      const declaredSpeed = warpSpeedRaw !== undefined ? Number(warpSpeedRaw) : undefined;
      const candidate = Number.isFinite(declaredSpeed) ? declaredSpeed : speedFromPrefix;
      if (candidate === undefined || !Number.isFinite(candidate)) {
        context.warnings.push(`${label}声明了 timewarp 但没有可用的 warp_speed，已按 1× 导入`);
      } else if (candidate < minClipSpeed || candidate > maxClipSpeed) {
        context.warnings.push(`${label}的变速 ${candidate} 超出 ${minClipSpeed}–${maxClipSpeed} 范围，已按 1× 导入`);
      } else {
        speed = candidate;
      }
      // ACT: timewarp 的 resource 是 `速度:路径`，真正的素材路径在 warp_resource 或 `速度:` 之后的第二段。
      resource = properties.get("warp_resource")?.trim() || parts.resource;
    }
    for (const name of properties.keys()) {
      if (name.startsWith("kdenlive:") && name !== "kdenlive:playlistid") context.counters.privateProperties++;
    }
    let path: string | undefined;
    let skipped = false;
    if (!resource) {
      context.warnings.push(`${label}缺少 resource，已保留为无素材片段`);
    } else {
      const resolved = resolveMediaPath(resource, label, context.warnings);
      path = resolved.path;
      skipped = resolved.skipped;
    }
    const inFrames = Number(element.attributes.in);
    const outFrames = Number(element.attributes.out);
    const declaredLength = Number(properties.get("length"));
    const safeIn = Number.isSafeInteger(inFrames) && inFrames >= 0 ? inFrames : 0;
    const safeOut = Number.isSafeInteger(outFrames) && outFrames >= safeIn
      ? outFrames
      : Number.isSafeInteger(declaredLength) && declaredLength > 0
        ? safeIn + declaredLength - 1
        : safeIn;
    const kind = producerKindOf({ service, path, element, properties, warnings: context.warnings, label });
    context.producers.set(id, {
      id,
      ...(path !== undefined ? { path } : {}),
      ...(kind !== undefined ? { kind } : {}),
      speed,
      skipped,
      inFrames: safeIn,
      outFrames: safeOut,
    });
  }
}

// ---------------------------------------------------------------------------
// playlist：entry / blank 的顺序决定片段起点
// ---------------------------------------------------------------------------

function importPlaylists(root: XmlElement, context: ParseContext) {
  for (const element of childElements(root, "playlist")) {
    const id = nonEmptyString(element.attributes.id);
    if (!id) {
      context.warnings.push("MLT 中有一个 playlist 缺少 id，已跳过");
      continue;
    }
    const label = `playlist「${id}」`;
    const properties = propertiesOf(element);
    for (const name of properties.keys()) {
      if (name.startsWith("kdenlive:") && name !== "kdenlive:playlistid") context.counters.privateProperties++;
    }
    const items: PlaylistItem[] = [];
    for (const child of element.children) {
      if (child.tag === "property") continue;
      if (child.tag === "blank") {
        const length = Number(child.attributes.length);
        if (!Number.isSafeInteger(length) || length <= 0) {
          context.warnings.push(`${label}里有一个 blank 的 length 不是正整数，已跳过该空白`);
          continue;
        }
        items.push({ kind: "blank", lengthFrames: length });
        continue;
      }
      if (child.tag === "entry") {
        const producerId = nonEmptyString(child.attributes.producer);
        const inFrames = Number(child.attributes.in);
        const outFrames = Number(child.attributes.out);
        if (!producerId || !Number.isSafeInteger(inFrames) || inFrames < 0
          || !Number.isSafeInteger(outFrames) || outFrames < inFrames) {
          context.warnings.push(`${label}里有一个 entry 缺少可用的 producer/in/out，已跳过该条目`);
          continue;
        }
        items.push({ kind: "entry", producerId, inFrames, outFrames });
        continue;
      }
    }
    context.playlists.set(id, {
      id,
      ...(nonEmptyString(properties.get("kdenlive:playlistid")) !== undefined
        ? { trackId: nonEmptyString(properties.get("kdenlive:playlistid"))! }
        : {}),
      ...(nonEmptyString(properties.get("shotcut:name")) !== undefined
        ? { name: nonEmptyString(properties.get("shotcut:name"))! }
        : {}),
      items,
    });
  }
}

function countUnknownTag(context: ParseContext, tag: string) {
  if (tag.startsWith("kdenlive:")) {
    context.counters.privateProperties++;
    return;
  }
  context.counters.unknownTags.set(tag, (context.counters.unknownTags.get(tag) ?? 0) + 1);
}

// ---------------------------------------------------------------------------
// playlist / producer → 轨道与片段
// ---------------------------------------------------------------------------

function fallbackTrackKind(label: string | undefined): "video" | "audio" {
  if (label && /(?:^|[^a-z])a\d+\b|audio|sound|music|音频|人声|音乐/i.test(label)) return "audio";
  return "video";
}

function uniqueId(candidate: string | undefined, fallback: string, used: Set<string>) {
  let id = candidate && !used.has(candidate) ? candidate : fallback;
  let suffix = 2;
  while (used.has(id)) id = `${fallback}-${suffix++}`;
  used.add(id);
  return id;
}

function trackLabel(playlist: ImportedPlaylist) {
  return playlist.name ?? playlist.trackId ?? playlist.id;
}

/** 轨道类型按 playlist 里第一个有类型的 producer 判断，判不出时用轨道名兜底。 */
function trackKindOfPlaylist(playlist: ImportedPlaylist, context: ParseContext): "video" | "audio" {
  let hasAudio = false;
  for (const item of playlist.items) {
    if (item.kind !== "entry") continue;
    const producer = context.producers.get(item.producerId);
    const kind = producer?.kind;
    if (kind === "video" || kind === "image") return "video";
    if (kind === "audio") hasAudio = true;
  }
  if (hasAudio) return "audio";
  return fallbackTrackKind(trackLabel(playlist));
}

interface ClipBuildInput {
  producer: ImportedProducer;
  item: { inFrames: number; outFrames: number };
  startFrames: number;
  trackKind: "video" | "audio";
  context: ParseContext;
}

/** entry 为闭区间帧号：out-in+1 既是时间轴时长也是源窗口；timewarp 时帧号是变速后的输出帧。 */
function buildClip(input: ClipBuildInput): TimelineClip | undefined {
  const { producer, item, startFrames, trackKind, context } = input;
  const label = `片段（producer「${producer.id}」）`;
  const durationFrames = item.outFrames - item.inFrames + 1;
  if (durationFrames <= 0) return undefined;
  const kind = producer.kind ?? (trackKind === "audio" ? "audio" : "video");
  if (!compatibleAssets[trackKind].includes(kind)) {
    context.warnings.push(`${label}的素材类型 ${kind} 与 ${trackKind} 轨道不匹配，已跳过`);
    context.counters.skippedClips++;
    return undefined;
  }
  const { fps, timebase } = context;
  const start = framesToMediaTime(startFrames, fps, timebase);
  const entryDurationTicks = framesToMediaTime(durationFrames, fps, timebase).ticks;
  let trimIn: TimelineClip["trimIn"];
  let trimOut: TimelineClip["trimOut"];
  let duration: TimelineClip["duration"];
  if (kind === "image") {
    // ACT: 图片没有源时长，导出也按时间轴时长铺满；源窗口取 [0, 时长)，保证时长不变量成立。
    trimIn = createMediaTime(0, timebase);
    trimOut = createMediaTime(entryDurationTicks, timebase);
    duration = createMediaTime(entryDurationTicks, timebase);
  } else if (producer.speed !== 1) {
    const sourceInFrames = Math.round(item.inFrames * producer.speed);
    const trimInTicks = framesToMediaTime(sourceInFrames, fps, timebase).ticks;
    const sourceWindowTicks = timelineTicksToSourceTicks(entryDurationTicks, producer.speed);
    const trimOutTicks = trimInTicks + Math.max(1, sourceWindowTicks);
    trimIn = createMediaTime(trimInTicks, timebase);
    trimOut = createMediaTime(trimOutTicks, timebase);
    duration = createMediaTime(sourceWindowToTimelineTicks(trimOutTicks - trimInTicks, producer.speed), timebase);
  } else {
    const trimInTicks = framesToMediaTime(item.inFrames, fps, timebase).ticks;
    const trimOutTicks = framesToMediaTime(item.outFrames + 1, fps, timebase).ticks;
    trimIn = createMediaTime(trimInTicks, timebase);
    trimOut = createMediaTime(trimOutTicks, timebase);
    duration = createMediaTime(sourceWindowToTimelineTicks(trimOutTicks - trimInTicks, 1), timebase);
  }
  if (duration.ticks <= 0 || trimOut.ticks <= trimIn.ticks) {
    context.warnings.push(`${label}没有正时长，已跳过`);
    context.counters.skippedClips++;
    return undefined;
  }
  const assetId = inferAssetIdFromPath(producer.path) ?? producer.id;
  const clipId = uniqueId(undefined, `clip-${context.clipIds.size + 1}`, context.clipIds);
  return {
    id: clipId,
    assetRef: {
      assetId,
      kind,
      ...(producer.path !== undefined ? { path: producer.path } : {}),
    },
    start,
    duration,
    trimIn,
    trimOut,
    ...(producer.speed !== 1 ? { speed: producer.speed } : {}),
  };
}

function clipsOfPlaylist(playlist: ImportedPlaylist, trackKind: "video" | "audio", context: ParseContext): TimelineClip[] {
  const clips: TimelineClip[] = [];
  let cursorFrames = 0;
  for (const item of playlist.items) {
    if (item.kind === "blank") {
      cursorFrames += item.lengthFrames;
      continue;
    }
    const startFrames = cursorFrames;
    const durationFrames = item.outFrames - item.inFrames + 1;
    // ACT: 跳过的条目也推进游标，后续片段的时间轴位置不能因为前一条丢失而整体前移。
    cursorFrames += Math.max(0, durationFrames);
    const producer = context.producers.get(item.producerId);
    if (!producer) {
      context.counters.missingRefs++;
      continue;
    }
    if (producer.skipped) continue;
    if (producer.path === undefined) context.counters.missingMediaClips++;
    const clip = buildClip({ producer, item, startFrames, trackKind, context });
    if (clip) clips.push(clip);
  }
  return clips;
}

function clipsOfProducer(producer: ImportedProducer, trackKind: "video" | "audio", context: ParseContext): TimelineClip[] {
  if (producer.skipped) return [];
  if (producer.path === undefined) context.counters.missingMediaClips++;
  const clip = buildClip({
    producer,
    item: { inFrames: producer.inFrames, outFrames: Math.max(producer.inFrames, producer.outFrames) },
    startFrames: 0,
    trackKind,
    context,
  });
  return clip ? [clip] : [];
}

// ---------------------------------------------------------------------------
// tractor：track 引用 playlist/producer 组合成轨道
// ---------------------------------------------------------------------------

function locateTractor(root: XmlElement, context: ParseContext): XmlElement | undefined {
  const tractors = childElements(root, "tractor");
  for (const tractor of tractors) {
    const id = nonEmptyString(tractor.attributes.id);
    if (id) context.tractors.add(id);
  }
  const project = tractors.find(tractor => propertiesOf(tractor).get("kdenlive:projectTractor") === "1");
  if (project) return project;
  return tractors[0];
}

function hideFlags(track: XmlElement, context: ParseContext) {
  const hide = track.attributes.hide?.trim().toLowerCase();
  if (!hide) return { muted: false, hidden: false };
  if (hide === "both") return { muted: true, hidden: true };
  if (hide.includes("audio")) return { muted: true, hidden: false };
  if (hide.includes("video")) {
    context.warnings.push("有一条轨道的视频输出被隐藏（hide=\"video\"），暂不支持映射，已按可见轨道导入");
    return { muted: false, hidden: false };
  }
  return { muted: false, hidden: false };
}

function buildTracks(root: XmlElement, context: ParseContext): TimelineTrack[] {
  const tractor = locateTractor(root, context);
  const tracks: TimelineTrack[] = [];
  const trackIds = new Set<string>();
  const referencedPlaylists = new Set<string>();
  for (const tractorElement of childElements(root, "tractor")) {
    for (const directTrack of childElements(tractorElement, "track")) {
      const producerId = nonEmptyString(directTrack.attributes.producer);
      if (producerId && context.playlists.has(producerId)) referencedPlaylists.add(producerId);
    }
  }
  const plan: { playlist?: ImportedPlaylist; producer?: ImportedProducer; muted: boolean; hidden: boolean }[] = [];
  if (tractor) {
    for (const track of childElements(tractor, "track")) {
      const producerId = nonEmptyString(track.attributes.producer);
      if (!producerId) {
        context.warnings.push("tractor 里有一条 track 缺少 producer 引用，已跳过");
        continue;
      }
      const flags = hideFlags(track, context);
      const playlist = context.playlists.get(producerId);
      if (playlist) {
        plan.push({ playlist, ...flags });
        continue;
      }
      const producer = context.producers.get(producerId);
      if (producer) {
        plan.push({ producer, ...flags });
        continue;
      }
      if (context.tractors.has(producerId)) {
        context.counters.nestedTractors++;
        continue;
      }
      context.counters.missingRefs++;
    }
    const unreferenced = [...context.playlists.values()].filter(playlist => !referencedPlaylists.has(playlist.id));
    context.counters.unreferencedPlaylists += unreferenced.length;
  } else if (context.playlists.size > 0) {
    context.warnings.push("MLT 缺少 tractor，已按 playlist 顺序直接还原轨道");
    for (const playlist of context.playlists.values()) plan.push({ playlist, muted: false, hidden: false });
  }
  for (const entry of plan) {
    if (entry.playlist) {
      const playlist = entry.playlist;
      const trackKind = trackKindOfPlaylist(playlist, context);
      const clips = clipsOfPlaylist(playlist, trackKind, context);
      if (!clips.length) continue;
      tracks.push({
        id: uniqueId(playlist.trackId, `track-${tracks.length + 1}`, trackIds),
        kind: trackKind,
        ...(playlist.name !== undefined ? { name: playlist.name } : {}),
        ...(entry.muted ? { muted: true } : {}),
        ...(entry.hidden ? { hidden: true } : {}),
        clips,
      });
      continue;
    }
    const producer = entry.producer!;
    const kind = producer.kind;
    const trackKind: "video" | "audio" = kind === "audio" ? "audio" : kind === "video" || kind === "image" ? "video" : fallbackTrackKind(producer.id);
    const clips = clipsOfProducer(producer, trackKind, context);
    if (!clips.length) continue;
    tracks.push({
      id: uniqueId(undefined, `track-${tracks.length + 1}`, trackIds),
      kind: trackKind,
      ...(entry.muted ? { muted: true } : {}),
      ...(entry.hidden ? { hidden: true } : {}),
      clips,
    });
  }
  return tracks;
}

// ---------------------------------------------------------------------------
// 不支持项汇总
// ---------------------------------------------------------------------------

/** 统计导入子集之外的节点与服务；未知标签按容器白名单判定，避免把 entry/property 误报成未知节点。 */
function scanUnsupported(root: XmlElement, context: ParseContext) {
  const visit = (node: XmlElement) => {
    for (const child of node.children) {
      if (child.tag === "filter") {
        context.counters.filters++;
        const service = propertiesOf(child).get("mlt_service");
        if (service) context.counters.filterServices.add(service);
        continue;
      }
      if (child.tag === "chain") {
        context.counters.chains++;
        visit(child);
        continue;
      }
      if (child.tag === "transition") {
        const service = propertiesOf(child).get("mlt_service");
        if (!service || !structuralServices.has(service)) {
          context.counters.transitions++;
          if (service) context.counters.transitionServices.add(service);
        }
        continue;
      }
      visit(child);
    }
  };
  visit(root);
  const checkUnknown = (node: XmlElement, allowed: Set<string>) => {
    for (const child of node.children) {
      if (!allowed.has(child.tag)) countUnknownTag(context, child.tag);
    }
  };
  const allowedIn = (tags: string[]) => new Set(tags);
  checkUnknown(root, allowedIn(["profile", "producer", "playlist", "tractor", "filter", "transition", "chain"]));
  for (const element of childElements(root, "producer")) checkUnknown(element, allowedIn(["property", "filter"]));
  for (const element of childElements(root, "playlist")) checkUnknown(element, allowedIn(["property", "entry", "blank"]));
  for (const element of childElements(root, "tractor")) checkUnknown(element, allowedIn(["property", "track", "filter", "transition"]));
}

function appendWarnings(warnings: string[], counters: ImportCounters) {
  if (counters.filters > 0) {
    const services = counters.filterServices.size ? `（${[...counters.filterServices].join("、")}）` : "";
    warnings.push(`${counters.filters} 个滤镜（filter）${services}暂不支持导入，已忽略`);
  }
  if (counters.transitions > 0) {
    const services = counters.transitionServices.size ? `（${[...counters.transitionServices].join("、")}）` : "";
    warnings.push(`${counters.transitions} 个转场（transition）${services}暂不支持导入，已忽略`);
  }
  if (counters.chains > 0) warnings.push(`${counters.chains} 个链（chain）暂不支持导入，已忽略`);
  if (counters.subtitleProducers > 0) {
    const services = counters.subtitleServices.size ? `（${[...counters.subtitleServices].join("、")}）` : "";
    warnings.push(`${counters.subtitleProducers} 个字幕/标题生产器${services}暂不支持导入，已跳过`);
  }
  if (counters.privateProperties > 0) warnings.push(`${counters.privateProperties} 个 kdenlive 私有属性未映射，已忽略`);
  for (const [tag, count] of counters.unknownTags) warnings.push(`${count} 个 <${tag}> 节点暂不支持导入，已忽略`);
  if (counters.nestedTractors > 0) warnings.push(`${counters.nestedTractors} 条轨道引用了嵌套 tractor（复合片段），暂不支持导入，已跳过`);
  if (counters.missingRefs > 0) warnings.push(`${counters.missingRefs} 个 playlist 条目引用了不存在的 producer，已跳过`);
  if (counters.unreferencedPlaylists > 0) warnings.push(`${counters.unreferencedPlaylists} 个 playlist 未被 tractor 引用，已忽略`);
  if (counters.missingMediaClips > 0) warnings.push(`${counters.missingMediaClips} 个片段缺少素材路径，已保留为无素材片段，导入后需重新链接素材`);
  if (counters.skippedClips > 0) warnings.push(`${counters.skippedClips} 个片段因素材类型或时长问题被跳过`);
}

/**
 * MLT XML（Shotcut / Kdenlive / melt 导出子集）→ 时间轴。
 *
 * - 解析 `<mlt>/<profile>`、`<producer>`（`avformat:`/`qimage:`/`speed:path` resource、`warp_speed`）、
 *   `<playlist>`（`<entry producer in out>` 闭区间帧号、`<blank length>` 推进时间）与
 *   `<tractor>/<track producer>` 的轨道组合；
 * - entry 的 in/out 是闭区间帧号：`out-in+1` 是时间轴时长；非 timewarp 时 in/out 也是源帧号，
 *   timewarp 时按 `warp_speed` 折算回源帧；
 * - 轨道类型由 producer 的服务名 / audio_index、video_index / 扩展名推断，判不出时按轨道名兜底；
 * - 媒体路径必须是工作区相对路径，URL / 本地绝对路径 / 越界路径告警跳过；滤镜、非结构性转场、链、
 *   字幕生产器、kdenlive 私有属性与未知节点逐项写中文 warning；导出注释里的 UNSUPPORTED 说明也转成 warning；
 * - 输出统一过 `validateTimeline`，校验失败抛带 issue 摘要的中文错误，不返回半成品。
 */
export function parseMltTimeline(xml: string, options: MltImportOptions = {}): MltImportResult {
  if (typeof xml !== "string" || !xml.trim()) throw new Error("MLT 内容为空，请提供 Shotcut/Kdenlive 导出的 .mlt 文件内容");
  const { root, comments } = parseMltDocument(xml);
  if (root.tag !== "mlt") {
    throw new Error(`MLT 根元素是 <${root.tag}>，请选择 Shotcut/Kdenlive 导出的 MLT 工程文件`);
  }
  const warnings: string[] = [];
  // ACT: 导出把丢不掉的能力写成 UNSUPPORTED 注释；导入时原样转成 warning，保证往返的损失可见。
  for (const comment of comments) {
    if (/^UNSUPPORTED\b/i.test(comment)) {
      const message = comment.replace(/^UNSUPPORTED\s*:?\s*/i, "").trim();
      if (message) warnings.push(message);
    }
  }
  const profile = firstChild(root, "profile");
  const fps = resolveFrameRate(profile, options, warnings);
  const timebase = resolveTimebase(options);
  const context: ParseContext = {
    timebase,
    fps,
    warnings,
    producers: new Map<string, ImportedProducer>(),
    playlists: new Map<string, ImportedPlaylist>(),
    tractors: new Set<string>(),
    clipIds: new Set<string>(),
    counters: createCounters(),
  };
  scanUnsupported(root, context);
  importProducers(root, context);
  importPlaylists(root, context);
  const tracks = buildTracks(root, context);
  appendWarnings(warnings, context.counters);
  const name = nonEmptyString(root.attributes.title);
  const timeline: Timeline = {
    version: TIMELINE_SCHEMA_VERSION,
    id: "timeline",
    ...(name !== undefined ? { name } : {}),
    timebase,
    fps,
    tracks,
  };
  const validated = validateTimeline(timeline);
  if (!validated.ok || !validated.timeline) {
    const summary = validated.issues.slice(0, 3).map(issue => issue.message).join("；");
    const suffix = validated.issues.length > 3 ? `；另有 ${validated.issues.length - 3} 项` : "";
    throw Object.assign(new Error(`导入的 MLT 时间轴不合法：${summary}${suffix}`), { issues: validated.issues });
  }
  const clipCount = tracks.reduce((count, track) => count + track.clips.length, 0);
  if (clipCount === 0) warnings.push("MLT 没有可导入的片段，已返回空时间轴");
  return { timeline: validated.timeline, warnings, clipCount, trackCount: tracks.length };
}
