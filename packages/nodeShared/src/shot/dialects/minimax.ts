import type { ShotIr } from "../shotIr.ts";
import type { DialectAdapter, DialectCapabilities, RenderOptions } from "./types.ts";
import {
  formatActionSequence,
  formatAnchors,
  formatAudio,
  formatCameraAngle,
  formatClock,
  formatColorGrade,
  formatDetails,
  formatEnvironment,
  formatLighting,
  formatOptics,
  formatPhysicalLines,
  formatPlanLines,
  formatSubjects,
} from "./shared.ts";

const v1Capabilities: DialectCapabilities = {
  negativePrompt: false,
  secondLevelTimestamps: false,
  closedCameraMoves: true,
  focalLength: false,
  referenceMarkers: "none",
  maxCameraMovesPerGroup: 3,
};

const h3BaseCapabilities: DialectCapabilities = {
  negativePrompt: false,
  secondLevelTimestamps: true,
  closedCameraMoves: false,
  focalLength: false,
  referenceMarkers: "role",
};

const h3ReferenceCapabilities: DialectCapabilities = {
  ...h3BaseCapabilities,
};

function v1CameraMoveInstruction(ir: ShotIr): string {
  const { move, direction, speed, description } = ir.cameraMove;
  const pointsLeft = direction?.includes("左") ?? false;
  const pointsRight = direction?.includes("右") ?? false;
  const pointsUp = direction?.includes("上") ?? false;
  const pointsDown = direction?.includes("下") ?? false;
  // ACT: 没有声明方向时不猜 left/right；speed 与环绕语义必须保留，不能静默降级成 Tracking shot。
  const instruction = move === "固定" ? "Static shot"
    : move === "推" ? "Push in"
    : move === "拉" ? "Pull out"
    : move === "摇" ? pointsLeft ? "Pan left" : pointsRight ? "Pan right" : "Pan"
    : move === "移" ? pointsLeft ? "Truck left" : pointsRight ? "Truck right" : "Truck"
    : move === "跟拍" ? "Tracking shot"
    : move === "升降" ? pointsDown ? "Pedestal down" : pointsUp ? "Pedestal up" : "Pedestal"
    : move === "环绕" ? "Orbit"
    : "Static shot";
  const speedLabel = speed === "slow" ? "Slow " : speed === "fast" ? "Fast " : "";
  const detail = description ? `（${description}）` : "";
  return `[${speedLabel}${instruction}]${detail}`;
}

// ACT: H3 官方指南要求把运镜写成镜头内的自然语言动作，不能沿用 V1 的方括号命令协议。
function h3CameraMoveSentence(ir: ShotIr): string {
  const { move, direction, speed, description } = ir.cameraMove;
  const type = move === "固定" ? "The camera holds a static shot"
    : move === "推" ? "The camera pushes in"
    : move === "拉" ? "The camera pulls out"
    : move === "摇" ? `The camera pans ${direction?.includes("左") ? "left" : direction?.includes("右") ? "right" : ""}`.trim()
    : move === "移" ? `The camera trucks ${direction?.includes("左") ? "left" : direction?.includes("右") ? "right" : ""}`.trim()
    : move === "跟拍" ? "The camera tracks the subject"
    : move === "升降" ? `The camera pedestals ${direction?.includes("下") ? "down" : "up"}`
    : move === "环绕" ? "The camera arcs around the subject"
    : "The camera holds a static shot";
  const speedLabel = speed === "slow" ? " at slow speed" : speed === "fast" ? " at fast speed" : "";
  return `${type}${speedLabel}${description ? `, ${description}` : ""}.`;
}

function speakerLabel(speakers: Map<string, number>, speaker: string) {
  const existing = speakers.get(speaker);
  const id = existing ?? speakers.size + 1;
  speakers.set(speaker, id);
  return `(S${id})`;
}

function h3Dialogue(ir: ShotIr, speakers: Map<string, number>, line: ShotIr["audio"]["dialogue"][number]) {
  // ACT: 位置参数由调用点固定；台词句不需要整份 IR，显式忽略以保留调用形状。
  void ir;
  const language = /[\u3400-\u9fff]/.test(line.text) ? "Chinese" : "English";
  return `${line.speaker} ${speakerLabel(speakers, line.speaker)} says: <d>[${language}] ${line.text}</d>`;
}

type H3Timeline = { lines: string[]; unplaced: string[] };

function h3Timeline(ir: ShotIr, speakers: Map<string, number>, options: { shotNumbers: boolean }): H3Timeline {
  const beats = [...ir.timeline.beats].sort((left, right) => left.startSeconds - right.startSeconds);
  const firstBeatStart = beats[0]?.startSeconds;
  const placed = new Set<number>();
  const lines: string[] = [];
  const sequence = formatActionSequence(ir);
  let shotIndex = 0;
  for (const item of sequence) {
    if (item.kind === "timeline") {
      shotIndex++;
      const dialogue = ir.audio.dialogue.flatMap((line, index) => {
        const belongs = line.startSeconds !== undefined
          ? line.startSeconds >= item.startSeconds && line.startSeconds < item.endSeconds
          : item.startSeconds === firstBeatStart;
        if (!belongs) return [];
        placed.add(index);
        return [h3Dialogue(ir, speakers, line)];
      });
      const prefix = shotIndex === 1 ? "[Shot 1]" : options.shotNumbers ? `[Shot ${shotIndex}] At ${formatClock(item.startSeconds)},` : `[Shot ${shotIndex}]`;
      lines.push(`${prefix} ${item.description}${dialogue.length ? ` ${dialogue.join(" ")}` : ""}`);
      continue;
    }
    const start = item.startSeconds !== undefined ? `At ${formatClock(item.startSeconds)}, ` : "";
    lines.push(`${start}${item.description}`);
  }
  // ACT: 节拍间隙或越界对白必须按自身时间单独出现一次，不能静默丢失，也不能靠 firstBeatStart 硬塞回第一拍。
  const unplaced = ir.audio.dialogue.flatMap((line, index) => {
    if (placed.has(index)) return [];
    return [line.startSeconds !== undefined
      ? `At ${formatClock(line.startSeconds)}, ${h3Dialogue(ir, speakers, line)}`
      : h3Dialogue(ir, speakers, line)];
  });
  return { lines, unplaced };
}

function h3CoreBody(ir: ShotIr, options: RenderOptions | undefined, speakers: Map<string, number>) {
  const firstFrame = options?.firstFrame === true;
  const timeline = h3Timeline(ir, speakers, { shotNumbers: true });
  const subjects = formatSubjects(ir.subject, "role", { identityOnly: firstFrame, imageSlotNumbers: options?.imageSlotNumbers });
  const environment = formatEnvironment(ir, firstFrame ? { continuation: true } : undefined);
  const physical = formatPhysicalLines(ir);
  const camera = h3CameraMoveSentence(ir);
  return [
    ...subjects,
    ...environment,
    ...timeline.lines,
    ...(physical.length ? [`手部与接触：${physical.join("；")}`] : []),
    `镜头：${formatCameraAngle(ir)}。${camera}`,
    formatOptics(ir, h3BaseCapabilities),
    ...(firstFrame ? [] : [formatLighting(ir), formatColorGrade(ir)]),
    formatDetails(ir),
    ...formatPlanLines(ir, { includeHolders: !physical.length }),
    formatAnchors(ir),
    ...timeline.unplaced,
  ].filter(Boolean);
}

function h3Soundscape(ir: ShotIr) {
  const ambient = [...(ir.audio.ambience ? [ir.audio.ambience] : []), ...(ir.audio.ambient ?? [])];
  const foley = ir.audio.foley ?? [];
  if (!ambient.length && !foley.length) return "N/A";
  return [ambient.join("，"), foley.length ? `拟音：${foley.join("、")}` : ""].filter(Boolean).join("；");
}

function h3Music(ir: ShotIr) {
  return ir.audio.music?.trim() || "N/A";
}

function renderH3Base(ir: ShotIr, options?: RenderOptions): string {
  const speakers = new Map<string, number>();
  // ACT: H3 的首帧独立提交在 content 最前，固定是 Picture 1；不能借用普通参考图的槽位编号。
  const firstFrameInstruction = options?.firstFrame
    ? "For the target video, at 0.00 seconds into the target video, <Picture 1> is fully referenced.\n\n"
    : "";
  const body = h3CoreBody(ir, options, speakers).join(" ");
  return `${firstFrameInstruction}integrated_multimodal_description: ${body.startsWith("[Shot") ? body : `[Shot 1] ${body}`}\n\noverall_soundscape: ${h3Soundscape(ir)}\n\nnon_diegetic_music: ${h3Music(ir)}`;
}

function renderH3Reference(ir: ShotIr, options?: RenderOptions): string {
  const speakers = new Map<string, number>();
  const subjectSlots = ir.subject.map((subject, index) => ({ subject, slot: options?.imageSlotNumbers?.[index] }));
  const boundSubjects = subjectSlots.filter((item): item is { subject: ShotIr["subject"][number]; slot: number } => item.slot !== undefined);
  const definitions = [
    ...boundSubjects.map(({ subject, slot }) => `<Subject ${slot}> is ${subject.name}${subject.attributes.length ? ` (${subject.attributes.map(attribute => `${attribute.key}=${attribute.value}`).join(", ")})` : ""} from <Picture ${slot}>.`),
    // ACT: <Picture N> 是 request.images 的真实 1 基槽位，不是 {{ref N}} 的全局位置；
    // 已被 <Subject N> 引用的同一槽位不重复声明；首尾帧有独立提交字段，不能被声明成普通参考图。
    ...(options?.references ?? []).flatMap(reference => reference.kind === "image" && reference.role === undefined && reference.slot !== undefined
      && !boundSubjects.some(item => item.slot === reference.slot)
      ? [`<Picture ${reference.slot}> is a reference image submitted for this target video.`]
      : []),
  ];
  const retention = boundSubjects.map(({ subject, slot }) =>
    `<Subject ${slot}> (appears in [Shot 1]): fully_preserved - ${subject.name}'s identity follows the referenced image; clothing, pose and scene are re-staged for this shot.`);
  return [
    "subject_definitions:",
    ...(definitions.length ? definitions : ["No reusable subject is bound to a reference image."]),
    "",
    "summary:",
    `[reference generation] A ${ir.timeline.durationSeconds}-second shot with ${ir.subject.length} subject(s), referencing the submitted images.`,
    "",
    "retention_analysis:",
    ...(retention.length ? retention : ["No <Subject N> reference is claimed."]),
    "",
    "detailed_description:",
    h3CoreBody(ir, options, speakers).join(" "),
    "",
    `overall_soundscape: ${h3Soundscape(ir)}`,
    "",
    `non_diegetic_music: ${h3Music(ir)}`,
  ].join("\n");
}

export function renderV1(ir: ShotIr, options?: RenderOptions): string {
  // ACT: 图生视频的首帧已提供外观、环境与光线；只有真实首帧存在时才跳过静态段落。
  const firstFrame = options?.firstFrame === true;
  // ACT: MiniMax 必须保留时间块，不能把所有动作压成一条长句；
  // 同一描述已经由 timeline 节拍承载时，不再作为 action 重复一次。
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ").replace(/[。；;，,、]+$/u, "");
  const beatDescriptions = new Set(ir.timeline.beats.map(beat => normalize(beat.description)));
  const seenActions = new Set<string>();
  const sequence = formatActionSequence(ir).filter(item => {
    if (item.kind === "timeline") return true;
    const key = normalize(item.description);
    if (beatDescriptions.has(key) || seenActions.has(key)) return false;
    seenActions.add(key);
    return true;
  });
  const actions = sequence.map(item => {
    if (item.kind === "timeline") return `【${formatClock(item.startSeconds)}-${formatClock(item.endSeconds)}】${item.description}`;
    const start = item.startSeconds !== undefined ? formatClock(item.startSeconds) : undefined;
    const end = item.endSeconds !== undefined ? formatClock(item.endSeconds) : undefined;
    const range = start && end ? `${start}-${end}` : start ? `${start} 起` : end ? `至 ${end}` : "";
    return `${range ? `【${range}】` : ""}动作：${item.description}`;
  }).join("\n");
  const physical = formatPhysicalLines(ir);
  return [
    ...formatSubjects(ir.subject, v1Capabilities.referenceMarkers, { identityOnly: firstFrame, imageSlotNumbers: options?.imageSlotNumbers }),
    ...formatEnvironment(ir, firstFrame ? { continuation: true } : undefined),
    actions,
    ...(physical.length ? [`手部与接触：${physical.join("；")}`] : []),
    `镜头：${formatCameraAngle(ir)}`,
    v1CameraMoveInstruction(ir),
    formatOptics(ir, v1Capabilities),
    ...(firstFrame ? [] : [formatLighting(ir), formatColorGrade(ir)]),
    formatDetails(ir),
    ...formatPlanLines(ir, { includeHolders: !physical.length }),
    formatAnchors(ir),
    ...formatAudio(ir),
  ].filter(Boolean).join("\n");
}

export const minimaxV1: DialectAdapter = { capabilities: v1Capabilities, render: renderV1 };
export const minimaxH3Base: DialectAdapter = { capabilities: h3BaseCapabilities, render: renderH3Base };
export const minimaxH3Reference: DialectAdapter = { capabilities: h3ReferenceCapabilities, render: renderH3Reference };

/** 旧调用名保留指向 V1；新代码按版本化 profile 选择。 */
export const capabilities = v1Capabilities;
