export type LineageRole = "brief" | "segmentText" | "keyframe" | "segmentVideo" | "merge" | "logo" | "derivedVideo" | (string & {});

export type LineageSource = {
  nodeId: string;
  version?: number;
  handle?: string;
};

export type Lineage = {
  schema: 1;
  lineageId: string;
  shotId?: string;
  role: LineageRole;
  version: number;
  derivedFrom: LineageSource[];
  producedBy?: {
    kind: "agent" | "user" | "tool";
    tool?: string;
    model?: string;
    prompt?: string;
    at: string;
  };
  variant?: boolean;
};

export type Composition = {
  operation: "concat" | (string & {});
  sequence: Array<{ nodeId: string; version?: number }>;
};

export type ProvenanceInput = {
  nodeId: string;
  version?: number;
  url: string;
  /** 来源节点中被消费的输出端口；旧快照没有该字段。 */
  handle?: string;
  /** text 为上游注入文本，缺省按媒体资产处理。 */
  kind?: "media" | "text";
  /** 本次生成实际消费内容的 SHA256；旧快照没有该字段，回退到版本号/URL 比较。 */
  sha256?: string;
};

export type Provenance = {
  shotId?: string;
  inputs: ProvenanceInput[];
  /** 首帧直接取自上一段已采用视频的最后一帧时记录；普通参考图与生成关键帧不带此字段。 */
  continuation?: {
    fromShotId: string;
    fromVideoNodeId: string;
    fromVideoVersion: number;
    atSeconds: number;
    sha256: string;
  };
};

export function newLineageId() {
  return crypto.randomUUID();
}

export function mergeDerivedFrom(base: LineageSource[] = [], extra: LineageSource[] = []) {
  const merged = [...base];
  for (const source of extra) {
    const exists = merged.some(item => item.nodeId === source.nodeId && item.handle === source.handle);
    if (!exists) merged.push(source);
  }
  return merged;
}
