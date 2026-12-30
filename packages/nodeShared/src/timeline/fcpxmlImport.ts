// ACT: FCPXML 1.10（有限子集）→ 时间轴，与 fcpxml.ts 的导出互为往返。
// 只恢复主故事线与 lane 附属片段的基础字段；交换格式没有表达的能力逐项告警。
import {
  DEFAULT_TIMELINE_TIMEBASE,
  FRAME_RATE_30,
  TIMELINE_SCHEMA_VERSION,
  createFrameRate,
  createMediaTime,
  maxClipSpeed,
  minClipSpeed,
  type FrameRate,
  type Timeline,
  type TimelineAssetKind,
  type TimelineAssetRef,
  type TimelineClip,
  type TimelineTrack,
  type TimelineTrackKind,
} from "./types.ts";
import { validateTimeline } from "./validate.ts";

export interface FcpxmlImportOptions {
  /** 目标时间基，缺省读根 metadata.easyvideogen.timebase，再缺省为 DEFAULT_TIMELINE_TIMEBASE。 */
  timebase?: number;
  /** 目标帧率，缺省读 format 的 frameDuration，再缺省 30fps。 */
  fps?: FrameRate;
  /**
   * 该 FCPXML 文件自身的工作区相对路径；媒体相对引用以它所在目录为基准，与导出保持一致。
   * 缺省时按导出默认目录 assets/timeline 解析带 `..` 的引用，无 `..` 的引用按工作区相对路径直接使用。
   */
  fcpxmlFilePath?: string;
}

export interface FcpxmlImportResult {
  timeline: Timeline;
  warnings: string[];
  clipCount: number;
  trackCount: number;
}

/** 未指定 FCPXML 文件路径时假定的目录；与 fcpxml.ts 的导出默认目录一致。 */
const defaultFcpxmlDirectory = "assets/timeline";

const assetKindValues = ["video", "audio", "image", "text", "timeline"] as const;
const videoExtensions = new Set(["mp4", "mov", "mkv", "webm", "avi", "m4v", "mxf", "mts", "mpg", "mpeg", "ts"]);
const audioExtensions = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "aif", "aiff"]);
const imageExtensions = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff", "avif", "heic"]);
const compatibleAssets: Record<"video" | "audio", readonly TimelineAssetKind[]> = {
  video: ["video", "image", "timeline"],
  audio: ["audio", "video"],
};
/** 附属片段里不参与计时、也不产生告警的节点。 */
const ignoredChildTags = new Set([
  "timeMap", "timept", "media-rep", "metadata", "md", "note", "text", "text-style",
  "audio-channel-source", "audio-role-source", "video-role-source", "param", "source",
]);
/** 交换格式里没有对应表达的能力：逐项给中文结论，不静默丢弃。 */
const unsupportedTags: Record<string, string> = {
  transition: "转场（transition）暂不支持导入，已跳过",
  title: "标题/字幕片段（title）暂不支持导入，已跳过",
  "ref-clip": "复合片段（ref-clip）暂不支持导入，已跳过",
  "filter-video": "画面效果（filter-video）暂不支持导入，已忽略",
  "filter-audio": "音频效果（filter-audio）暂不支持导入，已忽略",
  marker: "标记（marker）暂不支持导入，已跳过",
  "chapter-marker": "章节标记（chapter-marker）暂不支持导入，已跳过",
  keyword: "关键词（keyword）暂不支持导入，已跳过",
  "adjust-volume": "音量调节（adjust-volume）暂不支持导入，已忽略",
  "adjust-transform": "变换（adjust-transform）暂不支持导入，已忽略",
};
const containerTags = new Set(["asset-clip", "gap", "sync-clip"]);

interface XmlElement {
  tag: string;
  attributes: Record<string, string>;
  children: XmlElement[];
}

interface ParseContext {
  timebase: number;
  fps: FrameRate;
  warnings: string[];
  fcpxmlFilePath?: string;
  assets: Map<string, ImportedAsset>;
  clipIds: Set<string>;
  placements: ParsedClipEntry[];
  missingMediaAssets: number;
}

interface ImportedAsset {
  id: string;
  name: string;
  path?: string;
  kind?: TimelineAssetKind;
  sourceDurationTicks?: number;
  /** 媒体引用无法对应工作区文件，使用它的片段整条跳过。 */
  skipped: boolean;
}

interface ParsedClipEntry {
  lane: number;
  label: string;
  clip: TimelineClip;
}

interface SecondsFraction {
  numerator: bigint;
  denominator: bigint;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isAssetKind(value: string | undefined): value is TimelineAssetKind {
  return typeof value === "string" && (assetKindValues as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// 最小 XML 解析器：只读结构（元素/属性），文本内容忽略。
// ---------------------------------------------------------------------------

function decodeXmlEntities(text: string) {
  return text.replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
    return named[entity] ?? match;
  });
}

function parseXmlDocument(xml: string): XmlElement {
  const source = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  let index = 0;
  const invalid = (): never => {
    throw new Error("FCPXML 内容不是合法的 XML，请确认文件未损坏后重试");
  };
  const skipWhitespace = () => {
    while (index < source.length && /\s/.test(source[index]!)) index++;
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
        const end = source.indexOf("-->", index);
        if (end < 0) invalid();
        index = end + 3;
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
    for (;;) {
      skipWhitespace();
      if (source.startsWith("/>", index)) {
        index += 2;
        return { tag, attributes, children };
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
        return { tag, attributes, children };
      }
      if (source.startsWith("<!--", index)) {
        const end = source.indexOf("-->", index);
        if (end < 0) invalid();
        index = end + 3;
        continue;
      }
      if (source.startsWith("<![CDATA[", index)) {
        const end = source.indexOf("]]>", index);
        if (end < 0) invalid();
        index = end + 3;
        continue;
      }
      if (source[index] === "<") {
        children.push(parseElement(depth + 1));
        continue;
      }
      const next = source.indexOf("<", index);
      if (next < 0) invalid();
      index = next;
    }
  };
  skipProlog();
  const root = parseElement(1);
  skipProlog();
  if (index < source.length) invalid();
  return root;
}

function firstChild(node: XmlElement | undefined, tag: string): XmlElement | undefined {
  return node?.children.find(child => child.tag === tag);
}

function findDescendant(node: XmlElement, tag: string): XmlElement | undefined {
  for (const child of node.children) {
    if (child.tag === tag) return child;
    const found = findDescendant(child, tag);
    if (found) return found;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 时间值：FCPXML 用秒的有理数（如 3600/24s、1s、0s），少数导出会写时间码。
// ---------------------------------------------------------------------------

function decimalFraction(text: string): SecondsFraction {
  const dot = text.indexOf(".");
  if (dot < 0) return { numerator: BigInt(text), denominator: 1n };
  const digits = `${text.slice(0, dot)}${text.slice(dot + 1)}`;
  return { numerator: BigInt(digits), denominator: 10n ** BigInt(text.length - dot - 1) };
}

function parseSeconds(value: string | undefined, fps: FrameRate): SecondsFraction | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  const rational = /^(-?\d+)\/(\d+)s$/.exec(text);
  if (rational) {
    const denominator = BigInt(rational[2]!);
    if (denominator <= 0n) return undefined;
    return { numerator: BigInt(rational[1]!), denominator };
  }
  const decimal = /^-?\d+(?:\.\d+)?s$/.exec(text);
  if (decimal) return decimalFraction(text.slice(0, -1));
  const timecode = /^(-)?(\d+):(\d{2}):(\d{2})[:;](\d{2,3})$/.exec(text);
  if (timecode) {
    const sign = timecode[1] ? -1n : 1n;
    const wholeSeconds = (BigInt(timecode[2]!) * 60n + BigInt(timecode[3]!)) * 60n + BigInt(timecode[4]!);
    const frames = BigInt(timecode[5]!);
    const numerator = (wholeSeconds * BigInt(fps.numerator) + frames * BigInt(fps.denominator)) * sign;
    return { numerator, denominator: BigInt(fps.numerator) };
  }
  return undefined;
}

/** 秒的有理数 → tick：四舍五入（远离零方向），超出安全整数范围返回 undefined。 */
function fractionToTicks(value: SecondsFraction, timebase: number): number | undefined {
  const scaled = value.numerator * BigInt(timebase);
  const denominator = value.denominator;
  const negative = scaled < 0n;
  const absolute = negative ? -scaled : scaled;
  let ticks = (absolute * 2n + denominator) / (denominator * 2n);
  if (negative) ticks = -ticks;
  if (ticks < BigInt(Number.MIN_SAFE_INTEGER) || ticks > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(ticks);
}

function timeToTicks(value: string | undefined, label: string, context: ParseContext): number | undefined {
  if (value === undefined) return undefined;
  const seconds = parseSeconds(value, context.fps);
  const ticks = seconds ? fractionToTicks(seconds, context.timebase) : undefined;
  if (ticks === undefined) {
    context.warnings.push(`${label}的时间值「${value}」无法识别，已忽略该时间值`);
    return undefined;
  }
  return ticks;
}

// ---------------------------------------------------------------------------
// 元数据：优先读 `<metadata><md key="easyvideogen.*" value="..."/></metadata>`；
// 导出当前不写元数据，缺失时按标准字段推断。
// ---------------------------------------------------------------------------

const metadataPrefix = "easyvideogen.";

function easyvideogenMetadata(node: XmlElement | undefined): Record<string, string> {
  if (!node) return {};
  const result: Record<string, string> = {};
  for (const metadata of node.children) {
    if (metadata.tag !== "metadata") continue;
    for (const entry of metadata.children) {
      if (entry.tag !== "md") continue;
      const key = entry.attributes.key;
      const value = entry.attributes.value;
      if (!key || value === undefined || !key.startsWith(metadataPrefix)) continue;
      result[key.slice(metadataPrefix.length)] = value;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// 媒体路径：与 fcpxml.ts 的导出对称，按 FCPXML 文件目录换算工作区相对路径。
// ---------------------------------------------------------------------------

function toPosixPath(path: string) {
  return path.replaceAll("\\", "/");
}

function posixSegments(path: string) {
  return toPosixPath(path).split("/").filter(segment => segment.length > 0 && segment !== ".");
}

function posixDirname(path: string) {
  const normalized = toPosixPath(path).replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? "" : normalized.slice(0, index);
}

function isLocalAbsolutePath(path: string) {
  return path.startsWith("/") || /^[a-zA-Z]:\//.test(path);
}

function isUrlPath(path: string) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) && !isLocalAbsolutePath(path);
}

function isWorkspaceRelative(path: string) {
  return !isLocalAbsolutePath(path) && !isUrlPath(path) && !posixSegments(path).includes("..");
}

/** 以工作区根为基准拼接 posix 相对路径；越出根目录时返回 undefined。 */
function posixJoin(base: string, relative: string) {
  const segments = posixSegments(base);
  for (const segment of posixSegments(relative)) {
    if (segment === "..") {
      if (!segments.length) return undefined;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

interface ResolvedMediaPath {
  path?: string;
  skipped: boolean;
}

/** media-rep@src / asset@src → 工作区相对路径；URL 与本地绝对路径无法可靠换算，跳过使用该素材的片段。 */
function resolveMediaPath(src: string, name: string, context: ParseContext): ResolvedMediaPath {
  const warning = (reason: string) => {
    context.warnings.push(`素材「${name}」的媒体引用${reason}，无法对应工作区文件，已跳过使用该素材的片段`);
    return { skipped: true };
  };
  let decoded: string;
  try {
    decoded = toPosixPath(decodeURIComponent(src.trim()));
  } catch {
    return warning("包含无法解析的百分号编码");
  }
  if (!decoded.trim()) return { skipped: false };
  const normalized = decoded.startsWith("file://") ? decoded.slice("file://".length) : decoded;
  if (isUrlPath(normalized)) return warning(`是 URL（${normalized}）`);
  if (isLocalAbsolutePath(normalized)) return warning(`是本地绝对路径（${normalized}）`);
  if (context.fcpxmlFilePath) {
    const joined = posixJoin(posixDirname(context.fcpxmlFilePath), normalized);
    if (joined && isWorkspaceRelative(joined)) return { path: joined, skipped: false };
    return warning(`超出工作区（${normalized}）`);
  }
  // ACT: 没有 FCPXML 文件路径时只能按导出默认目录推断一层 ../ 的引用；无 ../ 的引用按工作区相对路径直用。
  const relativeSegments = posixSegments(normalized);
  if (!relativeSegments.includes("..")) {
    return isWorkspaceRelative(normalized) ? { path: relativeSegments.join("/"), skipped: false } : { skipped: false };
  }
  const parentCount = relativeSegments.findIndex(segment => segment !== "..");
  if (parentCount > 1) {
    return warning(`是 ${parentCount} 层相对路径（${normalized}），未提供 FCPXML 文件路径时无法可靠换算`);
  }
  const joined = posixJoin(defaultFcpxmlDirectory, normalized);
  if (joined && isWorkspaceRelative(joined)) {
    context.warnings.push(`未提供 FCPXML 文件路径，媒体引用按 ${defaultFcpxmlDirectory} 目录解析相对路径`);
    return { path: joined, skipped: false };
  }
  return warning(`超出工作区（${normalized}）`);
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

/** assetId 约定是 assets/<assetId>/ 的首段；无法判定时回落到文件名的去扩展名部分。 */
function inferAssetIdFromPath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const segments = posixSegments(path);
  if (segments[0] === "assets" && segments.length >= 3 && segments[1]) return segments[1];
  const fileName = segments[segments.length - 1];
  if (!fileName) return undefined;
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

function assetKindFromAttributes(asset: XmlElement): TimelineAssetKind | undefined {
  const hasVideo = asset.attributes.hasVideo === "1";
  const hasAudio = asset.attributes.hasAudio === "1";
  if (hasAudio && !hasVideo) return "audio";
  if (hasVideo && !hasAudio) return "video";
  return undefined;
}

/** 1.10 用 media-rep；旧版写 asset@src。优先 original-media。 */
function mediaSourceOf(asset: XmlElement): string | undefined {
  const reps = asset.children.filter(child => child.tag === "media-rep" && child.attributes.src);
  const original = reps.find(rep => rep.attributes.kind === "original-media");
  return (original ?? reps[0])?.attributes.src ?? asset.attributes.src;
}

function parseAssets(root: XmlElement, context: ParseContext) {
  const resources = firstChild(root, "resources");
  if (!resources) {
    context.warnings.push("FCPXML 缺少 resources，素材引用无法解析");
    return;
  }
  for (const resource of resources.children) {
    if (resource.tag !== "asset") continue;
    const id = nonEmptyString(resource.attributes.id);
    if (!id) continue;
    const name = nonEmptyString(resource.attributes.name) ?? id;
    const metadata = easyvideogenMetadata(resource);
    const src = mediaSourceOf(resource);
    const durationTicks = timeToTicks(resource.attributes.duration, `素材「${name}」`, context);
    let path: string | undefined;
    let skipped = false;
    if (src !== undefined) {
      const resolved = resolveMediaPath(src, name, context);
      path = resolved.path;
      skipped = resolved.skipped;
    } else {
      context.missingMediaAssets++;
    }
    const metadataKind = isAssetKind(metadata.kind) ? metadata.kind : undefined;
    const kind = metadataKind ?? inferAssetKindFromPath(path) ?? assetKindFromAttributes(resource);
    context.assets.set(id, {
      id,
      name,
      ...(path !== undefined ? { path } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(durationTicks !== undefined && durationTicks > 0 ? { sourceDurationTicks: durationTicks } : {}),
      skipped,
    });
  }
}

// ---------------------------------------------------------------------------
// 帧率 / 时间基 / 元数据
// ---------------------------------------------------------------------------

function frameRateFromText(text: string | undefined): FrameRate | undefined {
  if (!text) return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(text.trim());
  if (!match) return undefined;
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  if (!Number.isSafeInteger(numerator) || numerator <= 0 || !Number.isSafeInteger(denominator) || denominator <= 0) return undefined;
  return createFrameRate(numerator, denominator);
}

function resolveFrameRate(root: XmlElement, sequence: XmlElement, options: FcpxmlImportOptions, metadata: Record<string, string>, warnings: string[]): FrameRate {
  if (options.fps !== undefined) return createFrameRate(options.fps.numerator, options.fps.denominator);
  const fromMetadata = frameRateFromText(metadata.fps);
  if (fromMetadata) return fromMetadata;
  const formatId = sequence.attributes.format;
  const formats = (firstChild(root, "resources")?.children ?? []).filter(child => child.tag === "format");
  const format = formats.find(item => formatId !== undefined && item.attributes.id === formatId) ?? formats[0];
  const frameDuration = format ? parseSeconds(format.attributes.frameDuration, FRAME_RATE_30) : undefined;
  if (frameDuration && frameDuration.numerator > 0n) {
    const numerator = frameDuration.denominator;
    const denominator = frameDuration.numerator;
    if (numerator <= BigInt(Number.MAX_SAFE_INTEGER) && denominator <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return createFrameRate(Number(numerator), Number(denominator));
    }
  }
  warnings.push("FCPXML 没有可识别的帧率信息，已按 30fps 导入；需要精确帧率时请在参数里显式指定");
  return { ...FRAME_RATE_30 };
}

function resolveTimebase(options: FcpxmlImportOptions, metadata: Record<string, string>): number {
  if (options.timebase !== undefined) {
    if (!Number.isSafeInteger(options.timebase) || options.timebase <= 0) throw new RangeError("timebase 必须是正整数");
    return options.timebase;
  }
  const fromMetadata = Number(metadata.timebase);
  if (Number.isSafeInteger(fromMetadata) && fromMetadata > 0) return fromMetadata;
  return DEFAULT_TIMELINE_TIMEBASE;
}

interface LocatedSequence {
  sequence: XmlElement;
  project?: XmlElement;
  event?: XmlElement;
}

function locateSequence(root: XmlElement): LocatedSequence | undefined {
  const library = firstChild(root, "library");
  const event = firstChild(library, "event");
  const project = firstChild(event, "project");
  const sequence = firstChild(project, "sequence");
  if (sequence) return { sequence, ...(project ? { project } : {}), ...(event ? { event } : {}) };
  // ACT: 兼容 library/event/project 层级缺失的文件，退化为文档顺序里的第一个 sequence。
  const fallback = findDescendant(root, "sequence");
  return fallback ? { sequence: fallback } : undefined;
}

// ---------------------------------------------------------------------------
// 片段解析
// ---------------------------------------------------------------------------

function uniqueId(candidate: string | undefined, fallback: string, used: Set<string>) {
  let id = candidate && !used.has(candidate) ? candidate : fallback;
  let suffix = 2;
  while (used.has(id)) id = `${fallback}-${suffix++}`;
  used.add(id);
  return id;
}

function trackKindOfLane(lane: number): "video" | "audio" {
  return lane < 0 ? "audio" : "video";
}

function elementLabel(element: XmlElement) {
  const name = nonEmptyString(element.attributes.name);
  return name ? `片段「${name}」` : `片段（${element.tag}）`;
}

function parseTimeMap(element: XmlElement, context: ParseContext, label: string): { windowTicks: number } | undefined {
  const map = element.children.find(child => child.tag === "timeMap");
  if (!map) return undefined;
  const points = map.children.filter(child => child.tag === "timept");
  if (points.length < 2) {
    context.warnings.push(`片段「${label}」的变速信息缺少端点，已按 1× 导入`);
    return undefined;
  }
  if (points.length > 2) context.warnings.push(`片段「${label}」的速度曲线只按首末点恢复为恒定速度`);
  const first = timeToTicks(points[0]!.attributes.value, label, context);
  const last = timeToTicks(points[points.length - 1]!.attributes.value, label, context);
  if (first === undefined || last === undefined || last <= first) {
    context.warnings.push(`片段「${label}」的变速信息无法还原，已按 1× 导入`);
    return undefined;
  }
  return { windowTicks: last - first };
}

function addClip(element: XmlElement, context: ParseContext, startTicks: number, lane: number) {
  const metadata = easyvideogenMetadata(element);
  const name = nonEmptyString(element.attributes.name);
  const label = name ?? `片段 ${context.placements.length + 1}`;
  const ref = nonEmptyString(element.attributes.ref);
  const asset = ref ? context.assets.get(ref) : undefined;
  if (!asset) {
    context.warnings.push(`片段「${label}」引用的素材${ref ? ` ${ref}` : ""}不存在，已跳过`);
    return;
  }
  if (asset.skipped) return;
  const durationTicks = timeToTicks(element.attributes.duration, `片段「${label}」`, context);
  if (durationTicks === undefined || durationTicks <= 0) {
    context.warnings.push(`片段「${label}」缺少可用时长，已跳过`);
    return;
  }
  const sourceStartTicks = timeToTicks(element.attributes.start, `片段「${label}」`, context) ?? 0;
  const timeMap = parseTimeMap(element, context, label);
  let trimOutTicks = sourceStartTicks + durationTicks;
  let speed: number | undefined;
  if (timeMap) {
    const ratio = timeMap.windowTicks / durationTicks;
    if (Number.isFinite(ratio) && ratio >= minClipSpeed && ratio <= maxClipSpeed) {
      speed = ratio;
      trimOutTicks = sourceStartTicks + timeMap.windowTicks;
    } else {
      context.warnings.push(`片段「${label}」的变速信息无法还原，已按 1× 导入`);
    }
  }
  const trackKind = trackKindOfLane(lane);
  const kind = asset.kind ?? trackKind;
  if (kind === "timeline") {
    context.warnings.push(`片段「${label}」是嵌套序列/复合片段，暂不支持导入，已跳过`);
    return;
  }
  if (kind === "text") {
    context.warnings.push(`片段「${label}」是文字素材，暂不支持导入，已跳过`);
    return;
  }
  if (!compatibleAssets[trackKind].includes(kind)) {
    context.warnings.push(`片段「${label}」的素材类型 ${kind} 与 ${trackKind} 轨道不匹配，已跳过`);
    return;
  }
  let sourceDurationTicks = asset.sourceDurationTicks;
  if (sourceDurationTicks !== undefined && sourceDurationTicks < trimOutTicks) {
    context.warnings.push(`片段「${label}」的源出点超出素材声明时长，已忽略素材时长字段`);
    sourceDurationTicks = undefined;
  }
  const nodeId = nonEmptyString(metadata.nodeId);
  const shotIdRaw = metadata.shotId;
  const shotId = typeof shotIdRaw === "string" && shotIdRaw.length >= 1 && shotIdRaw.length <= 128 ? shotIdRaw : undefined;
  const assetId = nonEmptyString(metadata.assetId) ?? inferAssetIdFromPath(asset.path) ?? asset.id;
  const assetRef: TimelineAssetRef = {
    assetId,
    kind,
    ...(asset.path !== undefined ? { path: asset.path } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(shotId !== undefined ? { shotId } : {}),
    ...(sourceDurationTicks !== undefined ? { sourceDuration: createMediaTime(sourceDurationTicks, context.timebase) } : {}),
  };
  const clipId = uniqueId(nonEmptyString(metadata.clipId), `clip-${context.clipIds.size + 1}`, context.clipIds);
  context.placements.push({
    lane,
    label,
    clip: {
      id: clipId,
      assetRef,
      start: createMediaTime(startTicks, context.timebase),
      duration: createMediaTime(durationTicks, context.timebase),
      trimIn: createMediaTime(sourceStartTicks, context.timebase),
      trimOut: createMediaTime(trimOutTicks, context.timebase),
      ...(speed !== undefined && speed !== 1 ? { speed } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(metadata.text !== undefined ? { text: metadata.text } : {}),
      ...(element.attributes.enabled === "0" ? { enabled: false } : {}),
    },
  });
}

/** 附属片段的 offset 是父元素局部时间（相对父元素的源入点），换算回时间轴绝对位置。 */
function childStartTicks(parentStartTicks: number, parentSourceStartTicks: number, offsetTicks: number) {
  return parentStartTicks + offsetTicks - parentSourceStartTicks;
}

function walkTimedChildren(element: XmlElement, context: ParseContext, startTicks: number, sourceStartTicks: number) {
  const parentLabel = elementLabel(element);
  for (const child of element.children) {
    if (ignoredChildTags.has(child.tag)) continue;
    if (child.tag === "sync-item") {
      const offsetTicks = timeToTicks(child.attributes.offset, parentLabel, context) ?? 0;
      const itemStart = childStartTicks(startTicks, sourceStartTicks, offsetTicks);
      const itemSourceStart = timeToTicks(child.attributes.start, parentLabel, context) ?? 0;
      walkTimedChildren(child, context, itemStart, itemSourceStart);
      continue;
    }
    const unsupported = unsupportedTags[child.tag];
    if (unsupported) {
      context.warnings.push(`${parentLabel}中的${unsupported}`);
      continue;
    }
    if (!containerTags.has(child.tag)) {
      context.warnings.push(`${parentLabel}中的 <${child.tag}> 节点暂不支持导入，已忽略`);
      continue;
    }
    const lane = Number(child.attributes.lane);
    if (!Number.isSafeInteger(lane) || lane === 0) {
      context.warnings.push(`${parentLabel}的附属片段缺少有效 lane，已跳过`);
      continue;
    }
    const offsetTicks = timeToTicks(child.attributes.offset, parentLabel, context) ?? 0;
    parseTimedNode(child, context, childStartTicks(startTicks, sourceStartTicks, offsetTicks), lane);
  }
}

function parseTimedNode(element: XmlElement, context: ParseContext, startTicks: number, lane: number): number {
  const label = elementLabel(element);
  const durationTicks = timeToTicks(element.attributes.duration, label, context) ?? 0;
  const sourceStartTicks = timeToTicks(element.attributes.start, label, context) ?? 0;
  if (element.tag === "asset-clip") addClip(element, context, startTicks, lane);
  // ACT: sync-clip 的同步关系交换格式里没有对应表达；其子片段仍按各自 lane 落轨。
  if (element.tag === "sync-clip") context.warnings.push("同步片段（sync-clip）的分组关系暂不支持恢复，已按普通多轨导入");
  walkTimedChildren(element, context, startTicks, sourceStartTicks);
  return durationTicks;
}

function walkSpine(spine: XmlElement, context: ParseContext) {
  let cursor = 0;
  for (const item of spine.children) {
    const label = elementLabel(item);
    if (item.tag === "transition") {
      context.warnings.push("时间线上的转场（transition）暂不支持导入，已跳过");
      continue;
    }
    if (item.tag === "title" || item.tag === "ref-clip") {
      const offsetTicks = timeToTicks(item.attributes.offset, label, context);
      const durationTicks = timeToTicks(item.attributes.duration, label, context) ?? 0;
      context.warnings.push(unsupportedTags[item.tag]!);
      cursor = (offsetTicks ?? cursor) + Math.max(0, durationTicks);
      continue;
    }
    if (!containerTags.has(item.tag)) {
      context.warnings.push(`时间线上的 <${item.tag}> 节点暂不支持导入，已跳过`);
      continue;
    }
    const offsetTicks = timeToTicks(item.attributes.offset, label, context);
    const startTicks = offsetTicks ?? cursor;
    const durationTicks = parseTimedNode(item, context, startTicks, 0);
    cursor = startTicks + Math.max(0, durationTicks);
  }
}

/** 按 lane 复原轨道：lane 0 主故事线，正 lane 依次向下，负 lane 依次向上（导出按此顺序分配 lane）。 */
function buildTracks(context: ParseContext): TimelineTrack[] {
  const byLane = new Map<number, ParsedClipEntry[]>();
  for (const entry of context.placements) {
    const entries = byLane.get(entry.lane) ?? [];
    entries.push(entry);
    byLane.set(entry.lane, entries);
  }
  // ACT: 轨道顺序按 lane 复原（0 → 正 lane 升序 → 负 lane 降序），与导出分配顺序互逆；
  // 第三方文件若音频先于视频，顺序会被重排，逐项告警留待后续（不影响时间与素材）。
  const lanes = [...byLane.keys()];
  const ordered = [
    ...lanes.filter(lane => lane === 0),
    ...lanes.filter(lane => lane > 0).sort((left, right) => left - right),
    ...lanes.filter(lane => lane < 0).sort((left, right) => right - left),
  ];
  const tracks: TimelineTrack[] = [];
  const trackIds = new Set<string>();
  for (const lane of ordered) {
    const entries = (byLane.get(lane) ?? []).sort((left, right) =>
      left.clip.start.ticks - right.clip.start.ticks || (left.clip.id < right.clip.id ? -1 : left.clip.id > right.clip.id ? 1 : 0));
    const clips: TimelineClip[] = [];
    let previousEnd: number | undefined;
    for (const entry of entries) {
      if (previousEnd !== undefined && entry.clip.start.ticks < previousEnd) {
        context.warnings.push(`片段「${entry.label}」与同轨已有片段重叠，已跳过`);
        continue;
      }
      clips.push(entry.clip);
      previousEnd = entry.clip.start.ticks + entry.clip.duration.ticks;
    }
    if (!clips.length) continue;
    const kind: TimelineTrackKind = trackKindOfLane(lane);
    const trackId = uniqueId(undefined, `track-${tracks.length + 1}`, trackIds);
    tracks.push({ id: trackId, kind, clips });
  }
  return tracks;
}

/**
 * FCPXML 1.10 → 时间轴。
 *
 * - 支持 `library/event/project/sequence/spine` 主故事线的 `asset-clip`/`gap`/`sync-clip`，
 *   以及挂在片段下、按 lane 分组的附属 `asset-clip`；
 * - `offset` 是时间轴绝对位置（附属片段是父元素局部时间），`start` 是源入点，`duration` 是时间轴时长；
 *   有 `timeMap` 时按首末点还原恒定变速；
 * - `media-rep@src` 必须是工作区相对路径（或相对 FCPXML 文件目录可换算），URL/本地绝对路径告警跳过；
 * - 输出统一过 `validateTimeline`；校验失败抛带 issue 摘要的中文错误，不返回半成品。
 */
export function parseFcpxmlTimeline(xml: string, options: FcpxmlImportOptions = {}): FcpxmlImportResult {
  if (typeof xml !== "string" || !xml.trim()) throw new Error("FCPXML 内容为空，请提供 Final Cut Pro 导出的 .fcpxml 文件内容");
  const root = parseXmlDocument(xml);
  if (root.tag !== "fcpxml") {
    throw new Error(`FCPXML 根元素是 <${root.tag}>，请选择 Final Cut Pro 导出的 FCPXML 文件`);
  }
  const located = locateSequence(root);
  if (!located) throw new Error("FCPXML 缺少 sequence 时间轴，请确认文件是完整的导出");
  const spine = firstChild(located.sequence, "spine");
  if (!spine) throw new Error("FCPXML 的 sequence 缺少 spine，无法导入");
  // ACT: 时间轴级元数据优先从 sequence 读，再回落到根节点；导出当前不写，缺失时按标准字段推断。
  const metadata = {
    ...easyvideogenMetadata(root),
    ...easyvideogenMetadata(located.event),
    ...easyvideogenMetadata(located.project),
    ...easyvideogenMetadata(located.sequence),
  };
  const warnings: string[] = [];
  // ACT: marker 可以挂在 sequence 上（clip 内的 marker 已在解析时逐项告警）。
  const sequenceMarkers = located.sequence.children.filter(child => child.tag === "marker" || child.tag === "chapter-marker");
  if (sequenceMarkers.length) warnings.push(`${sequenceMarkers.length} 个时间轴 marker 暂不支持导入，已跳过`);
  const fps = resolveFrameRate(root, located.sequence, options, metadata, warnings);
  const timebase = resolveTimebase(options, metadata);
  const context: ParseContext = {
    timebase,
    fps,
    warnings,
    ...(options.fcpxmlFilePath ? { fcpxmlFilePath: options.fcpxmlFilePath } : {}),
    assets: new Map<string, ImportedAsset>(),
    clipIds: new Set<string>(),
    placements: [],
    missingMediaAssets: 0,
  };
  parseAssets(root, context);
  walkSpine(spine, context);
  const tracks = buildTracks(context);
  const name = nonEmptyString(located.project?.attributes.name) ?? nonEmptyString(located.event?.attributes.name);
  const timeline: Timeline = {
    version: TIMELINE_SCHEMA_VERSION,
    id: nonEmptyString(metadata.timelineId) ?? "timeline",
    ...(name !== undefined ? { name } : {}),
    timebase,
    fps,
    tracks,
  };
  const validated = validateTimeline(timeline);
  if (!validated.ok || !validated.timeline) {
    // ACT: 错误文案只给可读原因，不暴露 $.tracks[...] 这类内部 JSON Path。
    const summary = validated.issues.slice(0, 3).map(issue => issue.message).join("；");
    const suffix = validated.issues.length > 3 ? `；另有 ${validated.issues.length - 3} 项` : "";
    throw Object.assign(new Error(`导入的 FCPXML 时间轴不合法：${summary}${suffix}`), { issues: validated.issues });
  }
  if (context.missingMediaAssets) warnings.push(`${context.missingMediaAssets} 个素材缺少媒体路径，已保留为无素材片段`);
  const clipCount = tracks.reduce((count, track) => count + track.clips.length, 0);
  return { timeline: validated.timeline, warnings, clipCount, trackCount: tracks.length };
}
