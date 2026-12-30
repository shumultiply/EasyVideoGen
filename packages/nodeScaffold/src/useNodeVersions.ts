import { computed, type Ref } from "vue";
import { useNode } from "@vue-flow/core";
import type { NodeData } from "./connection";
import { isNodeOutput, type NodeMediaValue, type NodeOutputs } from "./values";
import { activateVersion, addVersion, archiveVersion, trimArchivedVersions, type VersionEntry } from "./versions";
import { nodeTools, z } from "./nodeTools";

export type VersionMediaType = "IMAGE" | "VIDEO" | "AUDIO";

// ACT: 版本台账记录的是真实生成配置；采用历史版本时，Prompt、模型与规格必须一起恢复，
// 否则下一次重生成会落回当前节点的首项模型或另一档规格。缺字段的老版本只保留当前值，不写 undefined。
// ACT: acceptVersion 运行在媒体节点，只能恢复媒体节点真实消费的配置。sourceVersion、promptMode、
// promptSubject* 等字段属于上游文本节点的同源校验，写回媒体节点不会影响下一次校验；
// 它们继续保留在 VersionEntry.params 中作为版本血缘审计，但不在这里恢复。
const versionConfigKeys = [
  "duration", "resolution", "ratio", "generateAudio", "mode", "other",
  "size", "voice", "speed", "volume", "pitch", "language", "format", "sampleRate",
];

function restoreVersionConfig(data: Record<string, unknown>, entry: VersionEntry) {
  // ACT: referenceOrder 是媒体节点真实消费的引用顺序；显式空数组表示该版本没有引用，
  // 只有老版本完全缺字段时才保留当前值。
  if (entry.referenceOrder !== undefined) {
    const current = data.referenceOrder && typeof data.referenceOrder === "object" && !Array.isArray(data.referenceOrder)
      ? data.referenceOrder as Record<string, unknown> : {};
    data.referenceOrder = { ...current, in: [...entry.referenceOrder] };
  }
  if (typeof entry.prompt === "string") {
    data.prompt = entry.prompt;
    data.promptModel = entry.prompt.split("\n").map(text => [{ type: "Write", text }]);
  }
  const model = normalizeModelValue(entry.model, entry.params);
  if (model) data.model = model;
  const params = entry.params;
  if (!params) return;
  for (const key of versionConfigKeys) {
    if (!Object.hasOwn(params, key) || params[key] === undefined) continue;
    const value = params[key];
    data[key] = key === "mode" && typeof value !== "string"
      ? JSON.stringify(value)
      : key === "other" && value && typeof value === "object" && !Array.isArray(value)
        ? { ...(value as Record<string, unknown>) }
        : value;
  }
}

function sameVersionMediaPath(left: unknown, right: unknown) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const normalize = (path: string) => path.replaceAll("\\", "/").replace(/^\.?\//, "");
  return normalize(left) === normalize(right);
}

// ACT: 版本台账的 model 历史上有三种形态：节点 JSON 数组字符串、provider/model 字符串、无法识别的旧值。
// 只恢复前两种；无法识别时返回 undefined，保留当前节点配置，不把坏值写回 data.model。
export function normalizeModelValue(entryModel: string | undefined, params?: VersionEntry["params"]) {
  if (params && typeof params.providerId === "string" && typeof params.modelId === "string") {
    return JSON.stringify([params.providerId, params.modelId]);
  }
  if (typeof entryModel !== "string" || !entryModel.trim()) return undefined;
  const value = entryModel.trim();
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed) && parsed.length === 2 && parsed.every(item => typeof item === "string" && item.trim())) return value;
  } catch { /* 不是 JSON 数组，继续按 provider/model 解析 */ }
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return undefined;
  const providerId = value.slice(0, slash).trim();
  const modelId = value.slice(slash + 1).trim();
  return providerId && modelId ? JSON.stringify([providerId, modelId]) : undefined;
}

/** 采用一个已有版本并恢复它自己的配置与来源；来源只认版本记录，缺失时清空节点当前来源。 */
export function acceptNodeVersion(data: NodeData, version: number) {
  if (!Array.isArray(data.versions) || !data.versions.some(item => item.version === version)) throw new Error(`版本 ${version} 不存在`);
  data.versions = activateVersion(data.versions, version);
  const active = data.versions.find(item => item.state === "active");
  if (active) {
    // ACT: 旧版本没有 provenance 时按无来源处理，不能沿用切换前版本的来源给历史产物背书。
    if (active.provenance) data.provenance = active.provenance;
    else delete data.provenance;
    restoreVersionConfig(data as unknown as Record<string, unknown>, active);
  }
  return active;
}

export function useNodeVersions<T extends NodeOutputs>(outputs: Ref<T>, handle: keyof T & string, dataType: VersionMediaType) {
  const { node } = useNode<NodeData>();
  // ACT: Vue Flow 的 setNodes 会复用节点对象并替换 data；版本台账必须每次读取当前 node.data，不能缓存挂载时的对象。
  const currentData = () => node.data as NodeData & { versions?: VersionEntry[] };

  const initial = outputs.value[handle];
  const mounted = currentData();
  if (!Array.isArray(mounted.versions) && initial && isNodeOutput(initial)) {
    // ACT: 旧画布没有版本台账，按 v1 现役版本补登，来源无从考证记为 import。
    mounted.versions = [{ version: 1, state: "active", media: { ...initial.value as NodeMediaValue }, createdAt: new Date().toISOString(), source: "import" }];
  }

  const versionEntries = () => {
    const versions = currentData().versions;
    return Array.isArray(versions) ? versions : [];
  };
  const entries = computed<VersionEntry[]>(() => versionEntries());
  const activeEntry = computed(() => entries.value.find(item => item.state === "active"));
  const candidateEntry = computed(() => entries.value.find(item => item.state === "candidate"));

  function findDuplicateVersion(media: NodeMediaValue, params?: Record<string, unknown>) {
    // ACT: 角色锚点版本按「图片路径 + 角色更新时间」自行复用；同一角色图被换到另一视图时
    // 仍需由锚点面板新建版本，不能按通用的同路径去重把这次换版吞掉。
    if (params && Object.hasOwn(params, "characterUpdatedAt")) return undefined;
    const incomingTaskId = typeof params?.taskId === "string" && params.taskId.trim() ? params.taskId.trim() : undefined;
    return versionEntries().find(entry => {
      const samePath = sameVersionMediaPath(entry.media.url, media.url);
      const savedTaskId = typeof entry.params?.taskId === "string" ? entry.params.taskId
        : typeof entry.params?.recoveryTaskId === "string" ? entry.params.recoveryTaskId : undefined;
      // ACT: 同任务只有同产物才算重复；同路径也只在旧版本没有任务身份时才按历史数据命中。
      if (!samePath) return false;
      if (!incomingTaskId) return true;
      return !savedTaskId || savedTaskId === incomingTaskId;
    });
  }

  function applyVersion(media: NodeMediaValue, source: VersionEntry["source"], mode: "active" | "candidate" = "active", extra?: Pick<VersionEntry, "prompt" | "model" | "params" | "inputsHash" | "provenance" | "referenceOrder">) {
    // ACT: 同任务同产物或同路径的迟到/重复回执只确认既有版本，绝不重新激活或覆盖之后修改的配置。
    const duplicate = findDuplicateVersion(media, extra?.params);
    if (duplicate) return { ...duplicate, duplicate: true };
    const data = currentData();
    const provenance = data.lineage?.shotId
      ? { ...(extra?.provenance ?? { inputs: [] }), shotId: data.lineage.shotId }
      : extra?.provenance;
    data.versions = trimArchivedVersions(addVersion(data.versions, {
      state: mode,
      media: { ...media },
      source,
      ...extra,
      ...(provenance ? { provenance } : {}),
    }));
    if (mode === "active") {
      outputs.value[handle] = { dataType, value: { ...media } } as T[typeof handle];
      data.provenance = provenance;
    }
    const taskId = typeof extra?.params?.taskId === "string" ? extra.params.taskId.trim() : "";
    if (taskId && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("easyvideogen:mediaTaskApplied", { detail: { taskId } }));
    }
    return { ...data.versions[data.versions.length - 1], duplicate: false };
  }

  function acceptVersion(version: number) {
    const active = acceptNodeVersion(currentData(), version);
    if (active) outputs.value[handle] = { dataType, value: { ...active.media } } as T[typeof handle];
    return { version, state: "active" as const };
  }

  function rejectVersion(version: number) {
    const data = currentData();
    if (!versionEntries().some(item => item.version === version && item.state === "candidate")) throw new Error(`候选版本 ${version} 不存在`);
    data.versions = archiveVersion(data.versions ?? [], version);
    return { version, state: "archived" as const };
  }

  nodeTools.register({
    name: "acceptVersion",
    description: "采用一个已存在的媒体版本为当前输出；先读取节点 data.versions 核对版本号、内容和状态",
    parameters: z.strictObject({ version: z.number().int().positive() }),
    execute: ({ version }) => acceptVersion(version),
  });
  nodeTools.register({
    name: "rejectVersion",
    description: "归档一个候选媒体版本，不改变当前采用的输出",
    parameters: z.strictObject({ version: z.number().int().positive() }),
    execute: ({ version }) => rejectVersion(version),
  });

  return { entries, activeEntry, candidateEntry, findDuplicateVersion, applyVersion, acceptVersion, rejectVersion };
}
