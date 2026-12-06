import type { ShotIr } from "../shotIr.ts";
import type { DialectAdapter, DialectCapabilities, RenderOptions } from "./types.ts";
import {
  formatActionSequence,
  formatAnchors,
  formatAudio,
  formatBeatPhysicalLines,
  formatCameraAngle,
  formatColorGrade,
  formatDetails,
  formatEnvironment,
  formatLighting,
  formatOptics,
  formatPhysicalLines,
  formatPlanLines,
  formatSubjects,
} from "./shared.ts";

const seedance20Capabilities: DialectCapabilities = {
  negativePrompt: true,
  // ACT: Seedance 2.0 的精确秒级时间戳不稳定，正文用镜头序号，不强制注入秒级时间块。
  secondLevelTimestamps: false,
  closedCameraMoves: false,
  focalLength: true,
  referenceMarkers: "numbered",
};

const seedance25Capabilities: DialectCapabilities = {
  negativePrompt: true,
  secondLevelTimestamps: true,
  closedCameraMoves: false,
  focalLength: true,
  referenceMarkers: "numbered",
};

function cameraMoveSentence(ir: ShotIr): string {
  const { move, direction, speed } = ir.cameraMove;
  const movement = move === "固定" ? "镜头固定" : `镜头${move}${direction ?? ""}`;
  const speedLabel = speed ? `，${speed === "slow" ? "缓慢" : speed === "fast" ? "快速" : "匀速"}` : "";
  const detail = ir.cameraMove.description ? `；${ir.cameraMove.description}` : "";
  return `${movement}${speedLabel}${detail}`;
}

function subjectLine(ir: ShotIr, firstFrame: boolean) {
  return formatSubjects(ir.subject, "numbered", { identityOnly: firstFrame }).join("；");
}

function objectiveLine(ir: ShotIr, firstFrame: boolean) {
  const place = ir.environment?.place?.trim();
  const core = ir.action[0]?.description?.trim()
    ?? ir.timeline.beats[0]?.description?.trim()
    ?? "完成一个连续动作";
  const subjects = subjectLine(ir, firstFrame) || "空场景";
  return `本段共 ${ir.timeline.durationSeconds} 秒：${subjects}${place ? `，${place}` : ""}完成「${core}」，以${ir.shotSize}与单一运镜呈现。`;
}

function referenceBinding(options?: RenderOptions): string[] {
  const references = (options?.references ?? []).filter(reference => reference.kind !== "text");
  if (!references.length) return [];
  return [
    "Reference binding:",
    ...references.map(reference => {
      const label = reference.kind === "image" ? "图片" : reference.kind === "video" ? "视频" : "音频";
      const name = reference.label?.trim() || reference.path?.split(/[\\/]/).pop();
      return `- {{ref ${reference.number}}}：${label}参考${name ? `（${name}）` : ""}，用于本段主体、场景或道具的真实外观。`;
    }),
  ];
}

function immutableLocks(ir: ShotIr, firstFrame: boolean): string[] {
  const locks = [subjectLine(ir, firstFrame)];
  if (!firstFrame) {
    locks.push(formatLighting(ir), formatColorGrade(ir));
    if (ir.environment?.place) locks.push(`场景：${ir.environment.place}`);
  }
  for (const anchor of ir.consistencyAnchors) locks.push(anchor.description);
  return locks.filter(Boolean);
}

function timelineLines(ir: ShotIr, preciseTimestamps: boolean): { lines: string[]; untimed: ShotIr["audio"]["dialogue"] } {
  const sequence = formatActionSequence(ir);
  const timelinePositions = sequence.flatMap((item, index) => item.kind === "timeline" ? [index] : []);
  const byBeat = new Map<number, number[]>();
  const placed = new Set<number>();
  ir.audio.dialogue.forEach((line, lineIndex) => {
    if (line.startSeconds === undefined) return;
    const position = timelinePositions.find(index => {
      const item = sequence[index];
      return item?.kind === "timeline" && line.startSeconds! >= item.startSeconds && line.startSeconds! < item.endSeconds;
    });
    if (position === undefined) return;
    byBeat.set(position, [...(byBeat.get(position) ?? []), lineIndex]);
    placed.add(lineIndex);
  });
  const lines: string[] = [];
  for (const [index, item] of sequence.entries()) {
    if (item.kind === "timeline") {
      const beat = ir.timeline.beats.find(value => value.startSeconds === item.startSeconds && value.endSeconds === item.endSeconds && value.description === item.description);
      const physical = beat ? formatBeatPhysicalLines(ir, beat) : [];
      const dialogue = (byBeat.get(index) ?? []).map(lineIndex => {
        const line = ir.audio.dialogue[lineIndex]!;
        return `${line.speaker}“${line.text}”`;
      });
      const parts = [
        ...(physical.length ? [`手部与接触：${physical.join("；")}`] : []),
        ...(dialogue.length ? [`对白：${dialogue.join("；")}`] : []),
      ];
      const startSecond = Math.round(item.startSeconds);
      const prefix = preciseTimestamps
        ? `【${startSecond}-${Math.max(startSecond + 1, Math.round(item.endSeconds))}秒】`
        : `镜头${item.sequence}：`;
      lines.push(`${prefix}${item.description}${parts.length ? ` ${parts.join("；")}。` : ""}`);
      continue;
    }
    const start = item.startSeconds !== undefined && preciseTimestamps ? `【${Math.round(item.startSeconds)} 秒起】` : "";
    lines.push(`${start}动作：${item.description}`);
  }
  if (!lines.length) {
    const physical = formatPhysicalLines(ir);
    if (physical.length) lines.push(...physical.map(line => `手部与接触：${line}`));
  }
  // ACT: 每条对白恰好出现一次：已分配的进节拍，越界的按自身 startSeconds 单独成行，未标时间的进声音段。
  const outside = ir.audio.dialogue.flatMap((line, index) =>
    line.startSeconds !== undefined && !placed.has(index) ? [`${preciseTimestamps ? `【${Math.round(line.startSeconds)} 秒起】` : ""}独立对白：${line.speaker}“${line.text}”`] : []);
  lines.push(...outside);
  const untimed = ir.audio.dialogue.filter((line, index) => line.startSeconds === undefined && !placed.has(index));
  return { lines, untimed };
}

function visualDirection(ir: ShotIr, firstFrame: boolean): string[] {
  const lines = [
    `镜头：${formatCameraAngle(ir)}`,
    cameraMoveSentence(ir),
    formatOptics(ir, seedance25Capabilities),
  ];
  if (!firstFrame) lines.push(formatLighting(ir), formatColorGrade(ir), formatDetails(ir));
  lines.push(...formatEnvironment(ir, firstFrame ? { continuation: true } : undefined));
  lines.push(...formatPlanLines(ir, { includeHolders: !formatPhysicalLines(ir).length }));
  return lines.filter(Boolean);
}

function audioDirection(ir: ShotIr, untimed: ShotIr["audio"]["dialogue"]): string[] {
  const lines = formatAudio(ir, { includeDialogue: false });
  if (untimed.length) lines.push(`未标时间对白：${untimed.map(line => `${line.speaker}“${line.text}”`).join("；")}`);
  if (!ir.audio.music) lines.push("配乐：无背景音乐，仅保留真实同期声与环境音。");
  return lines;
}

function render(ir: ShotIr, options: RenderOptions | undefined, preciseTimestamps: boolean): string {
  const firstFrame = options?.firstFrame === true;
  const preserve = [formatAnchors(ir), ir.microDetail.length ? `微细节：${ir.microDetail.join("，")}` : ""].filter(Boolean);
  const avoid = [
    "主体站定像摆拍 → 每拍写明重心变化、手部接触和动作过程。",
    "单镜叠加推拉、环绕、快摇 → 本镜只保留一种运镜，或明确固定机位。",
    "段尾自行补戏 → 写清落幅：镜头停在何处、画面最后看见什么。",
    "画面出现字幕、水印或额外屏幕文字 → 只保留场景内真实存在的实体文字。",
    ...(ir.audio.music ? [] : ["自行添加背景音乐 → 只保留真实同期声与环境音。"]),
  ];
  const timeline = timelineLines(ir, preciseTimestamps);
  const timeLine = preciseTimestamps ? `Target duration: ${Math.round(ir.timeline.durationSeconds)} seconds` : `Target duration: ${Math.round(ir.timeline.durationSeconds)} seconds (written with shot numbers, not forced second-level time blocks)`;
  return [
    "",
    "Objective:",
    objectiveLine(ir, firstFrame),
    "",
    ...(referenceBinding(options).length ? [...referenceBinding(options), ""] : []),
    "Immutable locks:",
    ...immutableLocks(ir, firstFrame).map(line => `- ${line}`),
    "",
    timeLine,
    "",
    "Timeline:",
    ...timeline.lines,
    "",
    "Visual direction:",
    visualDirection(ir, firstFrame).join("\n"),
    "",
    "Audio direction:",
    ...audioDirection(ir, timeline.untimed).map(line => `- ${line}`),
    "",
    "Preserve:",
    ...(preserve.length ? preserve.map(line => `- ${line}`) : ["- 首帧既定的人物身份、服装、场景空间与主光方向。"]),
    "",
    "Avoid:",
    ...avoid.map(line => `- ${line}`),
  ].filter(line => line !== undefined).join("\n").trim();
}

export const seedance20: DialectAdapter = { capabilities: seedance20Capabilities, render: (ir, options) => render(ir, options, false) };
export const seedance25: DialectAdapter = { capabilities: seedance25Capabilities, render: (ir, options) => render(ir, options, true) };

/** 旧调用名保留指向 2.5；新代码按 adapter 选择具体版本。 */
export const capabilities = seedance25Capabilities;
