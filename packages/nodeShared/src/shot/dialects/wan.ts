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
  formatSeconds,
  formatSubjects,
} from "./shared.ts";

const wan30Capabilities: DialectCapabilities = {
  negativePrompt: true,
  secondLevelTimestamps: true,
  closedCameraMoves: false,
  focalLength: true,
  referenceMarkers: "numbered",
};

const wan27Capabilities: DialectCapabilities = {
  ...wan30Capabilities,
};

function cameraMoveSentence(ir: ShotIr): string {
  const { move, direction, speed } = ir.cameraMove;
  const movement = move === "固定" ? "镜头固定" : `镜头${move}${direction ?? ""}`;
  const speedLabel = speed ? `，${speed === "slow" ? "缓慢" : speed === "fast" ? "快速" : "匀速"}` : "";
  const detail = ir.cameraMove.description ? `；${ir.cameraMove.description}` : "";
  return `${movement}${speedLabel}${detail}`;
}

function renderWan(ir: ShotIr, options: RenderOptions | undefined, variant: "30" | "27"): string {
  // ACT: 图生视频的首帧已提供外观、环境与光线；重复注入会和首帧打架。
  const firstFrame = options?.firstFrame === true;
  const sequence = formatActionSequence(ir);
  const physical = formatPhysicalLines(ir);
  // ACT: 分镜行继续绑定自己的序号和起止秒数；独有 action 按合并位置插入，不重排分镜编号。
  const lines = ir.timeline.beats.length
    ? sequence.flatMap(item => item.kind === "timeline"
      ? [`分镜${item.sequence}（${formatSeconds(item.startSeconds)}-${formatSeconds(item.endSeconds)}秒）：${item.description}`]
      : [`动作：${item.description}`])
    : sequence.length ? [`动作：${sequence.map(item => item.description).join("；")}`] : [];
  return [
    ...formatSubjects(ir.subject, wan30Capabilities.referenceMarkers, { identityOnly: firstFrame }),
    ...formatEnvironment(ir, firstFrame ? { continuation: true } : undefined),
    ...lines,
    ...(physical.length ? [`手部与接触：${physical.join("；")}`] : []),
    `镜头：${formatCameraAngle(ir)}`,
    cameraMoveSentence(ir),
    formatOptics(ir, wan30Capabilities),
    ...(firstFrame ? [] : [formatLighting(ir), formatColorGrade(ir)]),
    formatDetails(ir),
    ...formatPlanLines(ir, { includeHolders: !physical.length }),
    formatAnchors(ir),
    ...formatAudio(ir),
    // ACT: 2.7 的负面词必须同时进入独立请求字段；正文只保留不涉及默认静音的可见排除项。
    // 3.0 不凭空增加 2.7 的 negative_prompt，正文负面句只作为画面排除描述。
    variant === "27"
      ? "负面：不要字幕，不要水印，不要换脸，不要身份漂移"
      : ir.audio.music ? "负面：不要字幕，不要水印，不要换脸，不要身份漂移" : "负面：不要字幕，不要 BGM，不要水印，不要换脸，不要身份漂移",
  ].filter(Boolean).join("\n");
}

export const wan30: DialectAdapter = { capabilities: wan30Capabilities, render: (ir, options) => renderWan(ir, options, "30") };
export const wan27T2v: DialectAdapter = { capabilities: wan27Capabilities, render: (ir, options) => renderWan(ir, options, "27") };

/** 旧调用名保留指向 3.0；新代码按 adapter 选择协议版本。 */
export const capabilities = wan30Capabilities;
