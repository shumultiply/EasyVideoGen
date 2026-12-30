import type { CameraView } from "./scene";
import type { DirectorPlan } from "./sceneAnimation";
import { assertAnchorReferenceId } from "./directorTerms";

/**
 * 取景点（anchor）列表、按方案时刻采样与导出解析。
 * ACT: 取景点有稳定 UUID；机位帧只是方案时间轴，两者不能互相代用。缺失取景按 anchorMissing 报错，不改用第一帧。
 */
export type DirectorAnchor = { id: string; time?: number; view: CameraView; planId?: string };

export function listDirectorAnchors(anchors: readonly DirectorAnchor[], options: { planId?: string; cursor?: number; limit?: number } = {}) {
  const limit = Math.min(20, Math.max(1, options.limit ?? 10));
  const offset = options.cursor ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw Object.assign(new Error("分页游标无效，请重新读取"), { code: "anchorCursorInvalid", status: 400 });
  // ACT: 归属只按记录时写入的 planId 报告；旧记录未绑定就是未绑定，不按当前选择重标。
  const items = anchors.slice(offset, offset + limit).map(anchor => ({
    id: anchor.id,
    time: anchor.time ?? 0,
    ...(anchor.planId ? { planId: anchor.planId } : {}),
  }));
  const nextOffset = offset + items.length;
  return { anchors: items, total: anchors.length, ...(nextOffset < anchors.length ? { nextCursor: nextOffset } : {}) };
}

function interpolate(from: number, to: number, ratio: number) {
  return from + (to - from) * ratio;
}

/** 按秒在方案机位帧之间线性采样相机视图；超出时长取最后一帧，不足 0 取第一帧。 */
export function samplePlanCameraAt(plan: Pick<DirectorPlan, "duration" | "cameraFrames">, seconds: number): CameraView {
  const frames = plan.cameraFrames;
  if (!frames.length) throw Object.assign(new Error("方案没有机位帧，无法取样"), { code: "cameraFramesMissing", status: 409 });
  const first = frames[0]!;
  if (seconds <= first.time) return structuredClone(first.view);
  const last = frames.at(-1)!;
  if (seconds >= last.time) return structuredClone(last.view);
  for (let index = 1; index < frames.length; index += 1) {
    const to = frames[index]!;
    if (seconds > to.time) continue;
    const from = frames[index - 1]!;
    const span = to.time - from.time;
    const ratio = span <= 0 ? 0 : (seconds - from.time) / span;
    const position = {
      x: interpolate(from.view.camera.position.x, to.view.camera.position.x, ratio),
      y: interpolate(from.view.camera.position.y, to.view.camera.position.y, ratio),
      z: interpolate(from.view.camera.position.z, to.view.camera.position.z, ratio),
    };
    const target = {
      x: interpolate(from.view.controls.target.x, to.view.controls.target.x, ratio),
      y: interpolate(from.view.controls.target.y, to.view.controls.target.y, ratio),
      z: interpolate(from.view.controls.target.z, to.view.controls.target.z, ratio),
    };
    const fov = interpolate(from.view.camera.fov, to.view.camera.fov, ratio);
    return {
      camera: { position, fov, near: from.view.camera.near, far: from.view.camera.far },
      controls: { target },
    };
  }
  return structuredClone(last.view);
}

/** 在指定时刻记录一枚取景点（稳定 UUID）；上限 100，同一时刻不重复记录。 */
export function captureDirectorAnchor(input: {
  plan: Pick<DirectorPlan, "duration" | "cameraFrames">;
  time: number;
  planId?: string;
  existing: readonly DirectorAnchor[];
  maxAnchors?: number;
}) {
  const maxAnchors = input.maxAnchors ?? 100;
  if (!Number.isFinite(input.time) || input.time < 0 || input.time > input.plan.duration) {
    throw Object.assign(new Error("取景时间必须在方案时长内"), { code: "anchorTimeInvalid", status: 400 });
  }
  if (input.existing.length >= maxAnchors) throw Object.assign(new Error("取景点已达上限，不能继续记录"), { code: "anchorLimitReached", status: 409 });
  const duplicate = input.existing.find(anchor => Math.abs((anchor.time ?? 0) - input.time) < 1e-9 && (anchor.planId ?? input.planId ?? "") === (input.planId ?? ""));
  if (duplicate) return { anchor: duplicate, created: false } as const;
  const anchor: DirectorAnchor = {
    id: crypto.randomUUID(),
    time: input.time,
    view: samplePlanCameraAt(input.plan, input.time),
    ...(input.planId ? { planId: input.planId } : {}),
  };
  return { anchor, created: true } as const;
}

/** 导出前解析取景点：ID 必须仍存在；版本已经变化时返回可刷新状态，不悄悄改用其他帧。 */
export function resolveAnchorForExport(input: {
  anchors: readonly DirectorAnchor[];
  anchorId: string;
  version?: number;
  currentVersion?: number;
}) {
  const id = assertAnchorReferenceId(input.anchorId);
  if (input.version !== undefined && input.currentVersion !== undefined && input.version !== input.currentVersion) {
    throw Object.assign(new Error("取景点列表已变化，请重新读取后再导出"), { code: "anchorVersionChanged", status: 409 });
  }
  const anchor = input.anchors.find(item => item.id === id);
  if (!anchor) throw Object.assign(new Error("取景点已被移除，请重新读取 listAnchors 后再导出"), { code: "anchorMissing", status: 404 });
  return anchor;
}

/** 导出一枚取景点为 PNG；渲染由注入的渲染端完成，失败不返回半份结果。 */
export async function exportAnchorPng(input: { anchor: DirectorAnchor; render: (anchor: DirectorAnchor) => Promise<Uint8Array> }) {
  const bytes = await input.render(input.anchor);
  if (!bytes?.length) throw new Error("取景点渲染失败：帧内容为空");
  return { mimeType: "image/png" as const, bytes };
}
