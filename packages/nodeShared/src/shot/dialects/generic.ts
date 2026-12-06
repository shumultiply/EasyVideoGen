import type { ShotIr } from "../shotIr.ts";
import type { DialectAdapter, DialectCapabilities, RenderOptions } from "./types.ts";
import {
  formatActionSequence,
  formatAnchors,
  formatAudio,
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

export const capabilities: DialectCapabilities = {
  negativePrompt: false,
  secondLevelTimestamps: false,
  closedCameraMoves: false,
  focalLength: false,
  referenceMarkers: "none",
};

function cameraMoveSentence(ir: ShotIr): string {
  const { move, direction, speed } = ir.cameraMove;
  const movement = move === "固定" ? "镜头固定" : `镜头${move}${direction ?? ""}`;
  const speedLabel = speed ? `，${speed === "slow" ? "缓慢" : speed === "fast" ? "快速" : "匀速"}` : "";
  const detail = ir.cameraMove.description ? `；${ir.cameraMove.description}` : "";
  return `${movement}${speedLabel}${detail}`;
}

export function render(ir: ShotIr, options?: RenderOptions): string {
  // ACT: 图生视频的首帧已提供外观、环境与光线；重复注入会和首帧打架。
  const firstFrame = options?.firstFrame === true;
  // ACT: timeline 与未覆盖的 action 按 action.beat 合并成一条时间顺序，action 不再统一追加到末尾。
  const sequence = formatActionSequence(ir);
  const physical = formatPhysicalLines(ir);
  const descriptions = sequence.map(item => item.description);
  const progression = descriptions.length
    ? `${ir.timeline.beats.length ? "时间推进" : "动作"}：${descriptions.join("，随后")}`
    : "";
  return [
    ...formatSubjects(ir.subject, capabilities.referenceMarkers, { identityOnly: firstFrame }),
    ...formatEnvironment(ir, firstFrame ? { continuation: true } : undefined),
    progression,
    ...(physical.length ? [`手部与接触：${physical.join("；")}`] : []),
    `镜头：${formatCameraAngle(ir)}`,
    cameraMoveSentence(ir),
    formatOptics(ir, capabilities),
    ...(firstFrame ? [] : [formatLighting(ir), formatColorGrade(ir)]),
    formatDetails(ir),
    ...formatPlanLines(ir, { includeHolders: !physical.length }),
    formatAnchors(ir),
    ...formatAudio(ir),
    "画面干净、身份保持一致",
  ].filter(Boolean).join("\n");
}

export const genericDialect: DialectAdapter = { capabilities, render };
