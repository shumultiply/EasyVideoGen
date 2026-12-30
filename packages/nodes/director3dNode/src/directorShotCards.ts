/**
 * 镜头卡手工覆盖：按方案 id 保存独立文本，切换方案显示各自的卡；只有显式重置才回到自动生成。
 * ACT: 写卡只改输出文本，不改模型、轨道或机位。
 */
export type ShotCardSetReceipt = { changedFields: ["shot"]; sceneChanged: false; shot: string };

export class DirectorShotCards {
  private overrides: Record<string, string>;

  constructor(initial: Record<string, string> | undefined = undefined) {
    this.overrides = { ...(initial ?? {}) };
  }

  set(planId: string, text: string): ShotCardSetReceipt {
    this.overrides[planId] = text;
    return { changedFields: ["shot"], sceneChanged: false, shot: text };
  }

  resolve(planId: string, autoText: string) {
    return this.overrides[planId] ?? autoText;
  }

  has(planId: string) {
    return Object.hasOwn(this.overrides, planId);
  }

  reset(planId: string) {
    return delete this.overrides[planId];
  }

  snapshot(): Record<string, string> {
    return { ...this.overrides };
  }
}
