import { directorPlanSchema, type DirectorPlan } from "./sceneAnimation";
import type { DirectorDraftEditOperation } from "./agentTools";

/**
 * 手工关节姿态编辑：按方案时刻写入 XYZ 弧度，同一时刻只更新现帧。
 * ACT: 与 Agent 走同一份草稿批处理；只替换 plan.tracks，不直接改磁盘或当前模型。
 */
export function jointPoseEditOperations(input: {
  plan: DirectorPlan;
  objectId: string;
  joint: string;
  time: number;
  rotation: { x: number; y: number; z: number };
}): DirectorDraftEditOperation[] {
  const frames = [...input.plan.tracks];
  const index = frames.findIndex(track => track.objectId === input.objectId && track.joint === input.joint);
  const frame = { time: input.time, rotation: input.rotation };
  if (index < 0) {
    // 新轨道至少两帧，首帧必须在 0。
    const end = Math.min(input.plan.duration, Math.max(frame.time, 0.1));
    const created = frame.time === 0 ? [frame, { ...frame, time: end }] : [{ ...frame, time: 0 }, frame];
    frames.push({ objectId: input.objectId, joint: input.joint as DirectorPlan["tracks"][number]["joint"], frames: created });
  } else {
    const track = frames[index]!;
    const existing = track.frames.findIndex(item => Math.abs(item.time - input.time) < 1e-9);
    const nextFrames = existing >= 0
      ? track.frames.map((item, frameIndex) => (frameIndex === existing ? { ...item, rotation: input.rotation } : item))
      : [...track.frames, frame].sort((left, right) => left.time - right.time);
    frames[index] = { ...track, frames: nextFrames };
  }
  // 走 schema 校验，非法时间/重复轨道在提交前就被拒绝。
  directorPlanSchema.parse({ ...input.plan, tracks: frames });
  return [{ section: "plan", path: ["tracks"], op: "replace", value: frames }];
}
