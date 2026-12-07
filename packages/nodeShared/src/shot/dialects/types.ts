import type { ShotIr } from "../shotIr.ts";

/** 版本化正文方言；同一供应商不同协议版本不得共用同一套外壳。 */
export type PromptDialect =
  | "seedance20"
  | "seedance25"
  | "minimaxV1"
  | "minimaxH3Base"
  | "minimaxH3Reference"
  | "wan30"
  | "wan27T2v"
  | "generic";

/** 方言能力表：编译层只读这张表，不在调用点写供应商分支。 */
export type DialectCapabilities = {
  negativePrompt: boolean;
  secondLevelTimestamps: boolean;
  closedCameraMoves: boolean;
  focalLength: boolean;
  referenceMarkers: "numbered" | "role" | "none";
  /** 单组运镜上限；minimax 的方括号组要求每组 ≤3。 */
  maxCameraMovesPerGroup?: number;
};

/** 渲染上下文：图生视频的首帧已经提供静态外观，方言应跳过与之重复的静态段落。 */
export type RenderOptions = {
  firstFrame?: boolean;
  /** 本次实际提交的参考素材；number 是 referenceOrder 的全局位置（文本占号），没有真实参考时方言不得编造引用标记。 */
  references?: {
    number: number;
    kind: "text" | "image" | "video" | "audio";
    path?: string;
    label?: string;
    /** 普通参考图的供应商图片槽位（1 基）；首尾帧没有该槽位，Picture N 必须使用它而不是全局 number。 */
    slot?: number;
    /** 图片的提交角色；首尾帧有独立字段，不能被声明成普通参考图。 */
    role?: "firstFrame" | "lastFrame";
  }[];
  /** MiniMax 的 <Subject N> 使用图片槽位编号；没有真实图片时整组为空。 */
  imageSlotNumbers?: number[];
};

export type DialectAdapter = {
  capabilities: DialectCapabilities;
  render: (ir: ShotIr, options?: RenderOptions) => string;
};
