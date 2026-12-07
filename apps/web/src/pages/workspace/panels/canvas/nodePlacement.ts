import type { GraphNode, XYPosition } from "@vue-flow/core";

// ACT: 新建节点与素材发送到画布共用同一落点；候选位置已被占用时按固定步长级联偏移，避免节点完全重叠。
const cascadeStep = 32;
const cascadeLimit = 32;

export function cascadeNodePosition(nodes: Pick<GraphNode, "position">[], position: XYPosition): XYPosition {
  const occupied = (candidate: XYPosition) => nodes.some(node =>
    Math.abs(node.position.x - candidate.x) < 1 && Math.abs(node.position.y - candidate.y) < 1);
  for (let index = 0; index <= cascadeLimit; index++) {
    const candidate = { x: position.x + index * cascadeStep, y: position.y + index * cascadeStep };
    if (!occupied(candidate)) return candidate;
  }
  return { x: position.x + (cascadeLimit + 1) * cascadeStep, y: position.y + (cascadeLimit + 1) * cascadeStep };
}
