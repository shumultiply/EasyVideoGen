import type { Provenance } from "./lineage";
import type { NodeMediaValue } from "./values";

export type VersionEntry = {
  version: number;
  state: "active" | "candidate" | "archived";
  media: NodeMediaValue;
  createdAt: string;
  source: "generate" | "import" | "export" | "agent";
  prompt?: string;
  model?: string;
  params?: Record<string, unknown>;
  /** 该版本生成时实际提交的引用顺序；切回历史版本时与 Prompt、模型一起恢复。 */
  referenceOrder?: string[];
  /** 生成该版本时实际输入的稳定摘要（参考资产内容 + 注入文本）。 */
  inputsHash?: string;
  /** 生成该版本时的输入快照，切回历史版本时 stale 判定随版本一起生效。 */
  provenance?: Provenance;
};

export type VersionInput = Omit<VersionEntry, "version" | "createdAt"> & { createdAt?: string };

export function addVersion(entries: VersionEntry[] | undefined, input: VersionInput): VersionEntry[] {
  const version = (entries ?? []).reduce((max, entry) => Math.max(max, entry.version), 0) + 1;
  const entry: VersionEntry = { ...input, version, createdAt: input.createdAt ?? new Date().toISOString() };
  const rest = (entries ?? []).map(item => entry.state === "active" && item.state === "active" ? { ...item, state: "archived" as const } : item);
  return [...rest, entry];
}

export function activateVersion(entries: VersionEntry[], version: number): VersionEntry[] {
  return entries.map(item => item.version === version ? { ...item, state: "active" as const }
    : item.state === "active" ? { ...item, state: "archived" as const } : item);
}

export function archiveVersion(entries: VersionEntry[], version: number): VersionEntry[] {
  return entries.map(item => item.version === version && item.state === "candidate" ? { ...item, state: "archived" as const } : item);
}

export function activeVersion(entries: VersionEntry[] | undefined): VersionEntry | undefined {
  return entries?.find(item => item.state === "active");
}

function sameMediaPath(left: unknown, right: unknown) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const normalize = (path: string) => path.replaceAll("\\", "/").replace(/^\.?\//, "");
  return normalize(left) === normalize(right);
}

/** 生成成功必须以当前采用版本落到同一产物为准；只有 outputs 不能算写回完成。 */
export function requireActiveMediaVersion(data: { versions?: VersionEntry[] }, url: string) {
  const active = activeVersion(data.versions);
  if (!active || !sameMediaPath(active.media?.url, url)) {
    throw new Error("当前画布没有与本次产物一致的采用版本");
  }
  return active;
}

const archivedLimit = 10;

// ACT: 台账只保留最近 10 条 archived，更早版本的媒体文件仍留在磁盘，只是台账不再引用；需要更长历史时调大 archivedLimit。
export function trimArchivedVersions(entries: VersionEntry[]): VersionEntry[] {
  const archived = entries.filter(item => item.state === "archived");
  if (archived.length <= archivedLimit) return entries;
  const dropped = new Set(archived.slice(0, archived.length - archivedLimit).map(item => item.version));
  return entries.filter(item => !dropped.has(item.version));
}
