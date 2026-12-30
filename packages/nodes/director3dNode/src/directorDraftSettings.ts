import type { LightingSettings, SceneSettings } from "./scene";

/**
 * 灯光与场景开关的草稿白名单：只允许已声明键，先预览、提交后可撤销。
 * ACT: 设置不属于模型文档，提交由调用方应用到节点数据；撤销恢复上一份已提交值。
 */
export const draftBooleanSettings = ["gridVisible", "skyVisible", "globalEnabled", "sunEnabled"] as const;
export const draftNumberSettings = ["globalIntensity", "azimuth", "elevation", "intensity"] as const;
export const draftColorSettings = ["color"] as const;

export type DirectorDraftSettingKey = (typeof draftBooleanSettings)[number] | (typeof draftNumberSettings)[number] | (typeof draftColorSettings)[number];

export type DirectorSceneSettingsState = { lighting: LightingSettings; settings: SceneSettings };

function kindOf(key: string) {
  if ((draftBooleanSettings as readonly string[]).includes(key)) return "boolean";
  if ((draftNumberSettings as readonly string[]).includes(key)) return "number";
  if ((draftColorSettings as readonly string[]).includes(key)) return "string";
  return undefined;
}

export class DirectorSceneSettingsDraft {
  private state: DirectorSceneSettingsState;
  private pending: Partial<Record<DirectorDraftSettingKey, unknown>> = {};
  private readonly history: DirectorSceneSettingsState[] = [];

  constructor(initial: DirectorSceneSettingsState) {
    this.state = { lighting: { ...initial.lighting }, settings: { ...initial.settings } };
  }

  /** 预览 = 已提交值叠加待提交值；调用渲染端重绘，不改节点数据。 */
  preview(): DirectorSceneSettingsState {
    return {
      lighting: { ...this.state.lighting, ...(this.pending as Partial<LightingSettings>) },
      settings: { ...this.state.settings, ...(this.pending as Partial<SceneSettings>) },
    };
  }

  set(key: DirectorDraftSettingKey, value: unknown) {
    const kind = kindOf(key);
    if (!kind) throw Object.assign(new Error(`不支持的场景设置：${key}`), { code: "settingNotAllowed", status: 400 });
    if (typeof value !== kind) throw Object.assign(new Error(`设置 ${key} 需要 ${kind} 类型`), { code: "settingTypeInvalid", status: 400 });
    this.pending = { ...this.pending, [key]: value };
    return this.preview();
  }

  get dirty() {
    return Object.keys(this.pending).length > 0;
  }

  /** 提交：把待提交值写入已提交状态，保留撤销快照。 */
  commit() {
    if (!this.dirty) return this.state;
    this.history.push(structuredClone(this.state));
    this.state = {
      lighting: { ...this.state.lighting, ...(this.pending as Partial<LightingSettings>) },
      settings: { ...this.state.settings, ...(this.pending as Partial<SceneSettings>) },
    };
    this.pending = {};
    return this.state;
  }

  /** 撤销最近一次提交，恢复到上一个已提交状态。 */
  undo() {
    const previous = this.history.pop();
    if (!previous) return this.state;
    this.state = previous;
    return this.state;
  }

  discard() {
    this.pending = {};
    return this.state;
  }

  get current() {
    return this.state;
  }
}
