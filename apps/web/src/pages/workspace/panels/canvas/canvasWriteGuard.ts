import type { WorkspaceWriteAuthority } from "../../../../lib/workspaceFiles";
import { canDispatchToTarget } from "../../../../lib/agentControl";

/** 写目标：工作区用于隔离同名画布，对象 ID 用于核对对象级人工接管。 */
export type CanvasWriteTarget = { directory?: string; objectIds?: readonly string[] };

/**
 * 与画布桥接受理端同一规则：从写请求参数中取本次会修改的对象 ID。
 * ACT: 写守卫据此同时检查画布与目标对象的暂停位，任一被人工暂停即拒绝落盘。
 */
export function canvasWriteTargetObjectIds(request: { name: string; args?: unknown }): string[] {
  const args = (request.args && typeof request.args === "object" && !Array.isArray(request.args) ? request.args : {}) as Record<string, unknown>;
  const ids = new Set<string>();
  const add = (value: unknown) => { if (typeof value === "string" && value) ids.add(value); };
  const addList = (value: unknown) => { if (Array.isArray(value)) for (const item of value) add(item); };
  switch (request.name) {
    case "nodeTools": add(args.nodeId); break;
    case "moveNodes": if (Array.isArray(args.moves)) for (const move of args.moves) add((move as { nodeId?: unknown } | undefined)?.nodeId); break;
    case "renameNodes": if (Array.isArray(args.renames)) for (const rename of args.renames) add((rename as { nodeId?: unknown } | undefined)?.nodeId); break;
    case "deleteNodes": addList(args.nodeIds); break;
    case "deleteEdges": addList(args.edgeIds); break;
    case "connectNodes": if (Array.isArray(args.connections)) for (const connection of args.connections) {
      add((connection as { source?: unknown } | undefined)?.source);
      add((connection as { target?: unknown } | undefined)?.target);
    } break;
    case "fitCanvas": addList(args.nodeIds); break;
  }
  return [...ids];
}

/**
 * 落盘前核对目标身份与人工接管暂停状态：返回拒绝原因时调用方必须零落盘，并按待核对上报。
 * ACT: 派发到落盘之间可能发生切换画布或人工接管，旧 authority 不能继续保存；目标对象任一暂停也拒绝。
 */
export function canvasWriteFlushRejection(bindingId: string, currentBindingId: string, authority?: WorkspaceWriteAuthority, target?: CanvasWriteTarget) {
  if (currentBindingId !== bindingId) return "画布已切换，本次画布修改没有落盘；已进入待核对，请核对画布后重试";
  if (!authority) return undefined;
  const canvasTarget = { ...(target?.directory ? { directory: target.directory } : {}), canvasPath: bindingId };
  if (!canDispatchToTarget(canvasTarget)) return "目标已被人工接管，本次画布修改没有落盘；已进入待核对，请核对画布后重试";
  for (const objectId of target?.objectIds ?? []) {
    if (objectId && !canDispatchToTarget({ ...canvasTarget, objectId })) return "目标已被人工接管，本次画布修改没有落盘；已进入待核对，请核对画布后重试";
  }
  return undefined;
}
