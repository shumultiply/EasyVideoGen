/**
 * 镜头重排：按 shotId 稳定身份带回角色引用与配音关系，不按数组下标重绑。
 * ACT: 二次执行幂等，不产生重复节点；缺失 shotId 的镜头不参与重排。
 */
export type StoryboardShot = {
  shotId?: string;
  nodeId?: string;
  order: number;
  characterRefs?: readonly string[];
  voiceTrackId?: string;
};

export type ReorderedShot = {
  shotId: string;
  nodeId?: string;
  order: number;
  characterRefs: string[];
  voiceTrackId?: string;
};

/** 按给定 shotId 顺序重排；引用关系随 shotId 一起移动。 */
export function reorderShotsByShotId(shots: readonly StoryboardShot[], order: readonly string[]): ReorderedShot[] {
  const byId = new Map<string, StoryboardShot>();
  for (const shot of shots) if (shot.shotId) byId.set(shot.shotId, shot);
  return order.flatMap((shotId, index) => {
    const shot = byId.get(shotId);
    if (!shot || !shot.shotId) return [];
    return [{
      shotId: shot.shotId,
      ...(shot.nodeId ? { nodeId: shot.nodeId } : {}),
      order: index,
      characterRefs: [...(shot.characterRefs ?? [])],
      ...(shot.voiceTrackId ? { voiceTrackId: shot.voiceTrackId } : {}),
    }];
  });
}

/** 幂等应用：已有节点按 shotId 复用，缺失才新建；二次执行不新增节点。 */
export function applyShotOrder(input: {
  shots: readonly StoryboardShot[];
  order: readonly string[];
  createNode: (shotId: string) => string;
}) {
  const existing = new Map<string, string>();
  for (const shot of input.shots) if (shot.shotId && shot.nodeId) existing.set(shot.shotId, shot.nodeId);
  const reordered = reorderShotsByShotId(input.shots, input.order);
  let created = 0;
  const shots = reordered.map(shot => {
    const nodeId = existing.get(shot.shotId) ?? (() => { created += 1; const id = input.createNode(shot.shotId); existing.set(shot.shotId, id); return id; })();
    return { ...shot, nodeId };
  });
  return { shots, created, reused: shots.length - created };
}

/** 校验：角色与声轨仍分别指向各自 shotId，未被下标错绑。 */
export function assertShotBindings(shots: readonly ReorderedShot[], expected: Readonly<Record<string, { characterRefs: readonly string[]; voiceTrackId?: string }>>) {
  for (const shot of shots) {
    const want = expected[shot.shotId];
    if (!want) continue;
    if (JSON.stringify(shot.characterRefs) !== JSON.stringify([...want.characterRefs])) {
      throw Object.assign(new Error(`镜头 ${shot.shotId} 的角色引用被错绑`), { code: "shotBindingMismatch", shotId: shot.shotId });
    }
    if ((shot.voiceTrackId ?? "") !== (want.voiceTrackId ?? "")) {
      throw Object.assign(new Error(`镜头 ${shot.shotId} 的配音关系被错绑`), { code: "shotBindingMismatch", shotId: shot.shotId });
    }
  }
  return { ok: true };
}
