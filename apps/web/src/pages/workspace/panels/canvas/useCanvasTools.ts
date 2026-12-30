import { nextTick, onMounted, onScopeDispose, watch, type Ref } from "vue";
import { useVueFlow, type XYPosition } from "@vue-flow/core";
import { useNodeEvent, useNodeToolsContext, validateConnection } from "@easyvideogen/nodes-scaffold/runtime";
import { canvasSchemas, type CanvasContext, type CanvasToolCall } from "@easyvideogen/tool-canvas/runtime";
import { normalizeCanvasPath } from "@easyvideogen/node-shared/timeline";
import { canvasActionTimeoutMs, isCanvasGenerationAction, isCanvasWriteOperation, isTrustedNodeToolRead } from "@easyvideogen/node-shared/agentBridgeProtocol";
import { asrRequestSchema } from "@easyvideogen/tools-scaffold/runtime";
import { isBrowserAudioAsrSupported, transcribeBrowserAudio } from "@easyvideogen/asr";
import * as agentControl from "@/lib/agentControl";
import useWorkspaceFiles, { type WorkspaceWriteAuthority } from "@/lib/workspaceFiles";
import { useWorkspaceStore } from "@/stores/workspace";
import { arrangeCanvas } from "./arrangeCanvas";
import { canvasEdgeSummary, canvasNodeSummary, createCanvasQueries, isCanvasRead } from "./canvasQueries";
import { canvasWriteFlushRejection, canvasWriteTargetObjectIds } from "./canvasWriteGuard";
import { buildNodeToolContext } from "./nodeToolContext";

/** 画布桥写事务：成功落盘前若被服务端明确拒绝，只回退本次操作造成的字段差异。 */
type CanvasFlowSnapshot = { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[]; viewport?: Record<string, unknown> };
/** ACT: 本次桥写意图：只撤回它可能改动的对象与字段，用户同时编辑的其他内容必须保留。 */
type CanvasNodeFieldScope = { top?: ReadonlySet<string>; data?: ReadonlySet<string> | true };
type CanvasWriteIntent = {
  nodeIds: Set<string>;
  nodeScopes: Map<string, CanvasNodeFieldScope>;
  edgeIds: Set<string>;
  viewport: boolean;
};
type CanvasWriteTransaction = { before: CanvasFlowSnapshot; after?: CanvasFlowSnapshot; intent?: CanvasWriteIntent };

function hasOwnKey(value: Record<string, unknown>, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sameJsonValue(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** 三方回退结果；无法安全拆分 before/after/current 时返回 ok:false，由调用方保留草稿并阻断整图写盘。 */
type RevertOutcome<T = unknown> = { ok: true; value: T } | { ok: false };
const unmergeableRevert: { ok: false } = { ok: false };
type RevertKeyResult = { kind: "set"; value: unknown } | { kind: "remove" } | { kind: "keep" };

function isCompositeValue(value: unknown) {
  return isPlainRecord(value) || Array.isArray(value);
}

function arrayItemIdentity(item: unknown) {
  if (!isPlainRecord(item)) return undefined;
  if (typeof item.id === "string" && item.id) return `id:${item.id}`;
  if (typeof item.version === "number" && Number.isFinite(item.version)) return `version:${item.version}`;
  if (typeof item.key === "string" && item.key) return `key:${item.key}`;
  return undefined;
}

/**
 * ACT: 数组按稳定标识做三方回退：写新增且用户未改的项撤销，写删除且用户未补的项恢复，用户并发增删改保留；
 * 写新增项被用户改过、标识重复或无法证明可安全拆分（如无标识数组长度变化）时整体放弃回退。
 */
function revertChangedArray(before: unknown[], after: unknown[], current: unknown[]): RevertOutcome {
  const beforeKeys = before.map(arrayItemIdentity);
  const afterKeys = after.map(arrayItemIdentity);
  const currentKeys = current.map(arrayItemIdentity);
  if ([...beforeKeys, ...afterKeys, ...currentKeys].every(key => key !== undefined)) {
    const beforeById = new Map(before.map((item, index) => [beforeKeys[index]!, item]));
    const afterById = new Map(after.map((item, index) => [afterKeys[index]!, item]));
    const currentById = new Map(current.map((item, index) => [currentKeys[index]!, item]));
    if (beforeById.size !== before.length || afterById.size !== after.length || currentById.size !== current.length) return unmergeableRevert;
    const result: unknown[] = [];
    for (const item of current) {
      const key = arrayItemIdentity(item)!;
      const prior = beforeById.get(key);
      const written = afterById.get(key);
      if (!written) {
        result.push(item);
        continue;
      }
      if (!prior) {
        // 本次写新增的项：当前仍等于写入值才整体撤销；用户也改过就无法安全拆出被拒内容，放弃回退。
        if (sameJsonValue(item, written)) continue;
        return unmergeableRevert;
      }
      const reverted = revertChangedJson(prior, written, item);
      if (!reverted.ok) return unmergeableRevert;
      result.push(reverted.value);
    }
    // 本次写删除、用户也没有补回的项按原相对位置恢复；用户已补回或改过的保持当前值。
    for (const key of beforeById.keys()) {
      if (afterById.has(key) || currentById.has(key)) continue;
      const beforeIndex = beforeKeys.indexOf(key);
      let insertAt = beforeIndex === 0 ? 0 : result.length;
      for (let index = beforeIndex - 1; index >= 0; index -= 1) {
        const position = result.findIndex(item => arrayItemIdentity(item) === beforeKeys[index]);
        if (position >= 0) { insertAt = position + 1; break; }
      }
      result.splice(insertAt, 0, beforeById.get(key));
    }
    return { ok: true, value: result };
  }
  // ACT: 无稳定标识的数组无法区分并发改序/增删；只有等长逐项可安全回退时才接受。
  if (before.length !== after.length || after.length !== current.length) return unmergeableRevert;
  const result: unknown[] = [];
  for (let index = 0; index < current.length; index += 1) {
    const reverted = revertChangedJson(before[index], after[index], current[index]);
    if (!reverted.ok) return unmergeableRevert;
    result.push(reverted.value);
  }
  return { ok: true, value: result };
}

/**
 * 三方回退：只撤销“本次桥写从 before 改到 after”的字段。
 * 当前值已经与 after 不同，说明用户同时改过同一字段，必须保留当前值；无法安全拆分的复合值不猜。
 */
function revertChangedJson(before: unknown, after: unknown, current: unknown): RevertOutcome {
  if (sameJsonValue(current, after)) return { ok: true, value: before };
  // 本次写没有改动的字段（before 与 after 相同）：当前值就是用户自己的并发修改，原样保留，无需拆分。
  if (sameJsonValue(before, after)) return { ok: true, value: current };
  if (Array.isArray(before) && Array.isArray(after) && Array.isArray(current)) return revertChangedArray(before, after, current);
  if (isPlainRecord(before) && isPlainRecord(after) && isPlainRecord(current)) {
    const merged: Record<string, unknown> = {};
    const keys = new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(current)]);
    for (const key of keys) {
      const inBefore = hasOwnKey(before, key);
      const inAfter = hasOwnKey(after, key);
      const inCurrent = hasOwnKey(current, key);
      if (!inCurrent) {
        // 操作删除了该字段且用户没有再加回来，恢复旧值；用户自己删掉的新增字段保持删除。
        if (inBefore && !inAfter) merged[key] = before[key];
        continue;
      }
      if (!inAfter) {
        // 操作删除了字段但用户又写回，保留用户的值。
        merged[key] = current[key];
        continue;
      }
      if (!inBefore) {
        // 操作新增的字段只在当前仍等于写入值时撤销；用户改过复合新字段时无法证明被拒内容已拆净，放弃回退。
        if (sameJsonValue(current[key], after[key])) continue;
        if (isCompositeValue(current[key])) return unmergeableRevert;
        merged[key] = current[key];
        continue;
      }
      const next = revertChangedJson(before[key], after[key], current[key]);
      if (!next.ok) return unmergeableRevert;
      merged[key] = next.value;
    }
    return { ok: true, value: merged };
  }
  // 写入与当前值都是复合值、但缺少可对照的 before 时无法安全拆分，不能保留可能含被拒内容的对象。
  if (isCompositeValue(after) && isCompositeValue(current)) return unmergeableRevert;
  return { ok: true, value: current };
}

function revertChangedCollection(before: Record<string, unknown>[], after: Record<string, unknown>[], current: Record<string, unknown>[]): RevertOutcome<Record<string, unknown>[]> {
  const beforeById = new Map(before.map(item => [item.id, item]));
  const afterById = new Map(after.map(item => [item.id, item]));
  const currentIds = new Set(current.map(item => item.id));
  const result: Record<string, unknown>[] = [];
  for (const item of current) {
    const id = item.id;
    if (typeof id !== "string" || !afterById.has(id)) {
      result.push(item);
      continue;
    }
    const prior = beforeById.get(id);
    // 本次操作新建的对象：用户未改时整体撤销；用户同时改过则无法拆分被拒对象的字段，放弃回退。
    if (!prior) {
      if (sameJsonValue(item, afterById.get(id))) continue;
      return unmergeableRevert;
    }
    const reverted = revertChangedJson(prior, afterById.get(id)!, item);
    if (!reverted.ok) return unmergeableRevert;
    result.push(reverted.value as Record<string, unknown>);
  }
  for (const item of before) {
    const id = item.id;
    if (typeof id !== "string" || afterById.has(id) || currentIds.has(id)) continue;
    result.push(item);
  }
  return { ok: true, value: result };
}

function revertCanvasFlowSnapshot(before: CanvasFlowSnapshot, after: CanvasFlowSnapshot, current: CanvasFlowSnapshot): RevertOutcome<CanvasFlowSnapshot> {
  const nodes = revertChangedCollection(before.nodes, after.nodes, current.nodes);
  if (!nodes.ok) return unmergeableRevert;
  const edges = revertChangedCollection(before.edges, after.edges, current.edges);
  if (!edges.ok) return unmergeableRevert;
  if (!current.viewport) return { ok: true, value: { nodes: nodes.value, edges: edges.value } };
  const viewport = revertChangedJson(before.viewport, after.viewport, current.viewport);
  if (!viewport.ok) return unmergeableRevert;
  return { ok: true, value: { nodes: nodes.value, edges: edges.value, viewport: viewport.value as Record<string, unknown> } };
}

function revertKeyValue(before: Record<string, unknown>, after: Record<string, unknown>, current: Record<string, unknown>, key: string): RevertOutcome<RevertKeyResult> {
  const inBefore = hasOwnKey(before, key);
  const inAfter = hasOwnKey(after, key);
  const inCurrent = hasOwnKey(current, key);
  if (!inCurrent) {
    if (inBefore && !inAfter) return { ok: true, value: { kind: "set", value: before[key] } };
    return { ok: true, value: { kind: "keep" } };
  }
  if (!inAfter) return { ok: true, value: { kind: "keep" } };
  if (!inBefore) {
    if (sameJsonValue(current[key], after[key])) return { ok: true, value: { kind: "remove" } };
    // 新字段被用户并发写成复合值时无法证明被拒内容已拆净，放弃整次回退。
    if (isCompositeValue(current[key])) return unmergeableRevert;
    return { ok: true, value: { kind: "keep" } };
  }
  const reverted = revertChangedJson(before[key], after[key], current[key]);
  if (!reverted.ok) return unmergeableRevert;
  return { ok: true, value: { kind: "set", value: reverted.value } };
}

function applyRevertKey(target: Record<string, unknown>, key: string, result: RevertKeyResult) {
  if (result.kind === "set") target[key] = result.value;
  else if (result.kind === "remove") delete target[key];
}

function revertScopedNode(prior: Record<string, unknown>, after: Record<string, unknown>, current: Record<string, unknown>, scope: CanvasNodeFieldScope): RevertOutcome<Record<string, unknown>> {
  const result = { ...current };
  if (scope.top) {
    for (const key of scope.top) {
      const reverted = revertKeyValue(prior, after, current, key);
      if (!reverted.ok) return unmergeableRevert;
      applyRevertKey(result, key, reverted.value);
    }
  }
  if (scope.data !== undefined) {
    const priorData = isPlainRecord(prior.data) ? prior.data : {};
    const afterData = isPlainRecord(after.data) ? after.data : {};
    const currentData = isPlainRecord(current.data) ? current.data : {};
    if (scope.data === true) {
      const reverted = revertChangedJson(priorData, afterData, currentData);
      if (!reverted.ok) return unmergeableRevert;
      result.data = reverted.value;
    } else {
      const nextData = { ...currentData };
      for (const key of scope.data) {
        const reverted = revertKeyValue(priorData, afterData, currentData, key);
        if (!reverted.ok) return unmergeableRevert;
        applyRevertKey(nextData, key, reverted.value);
      }
      result.data = nextData;
    }
  }
  return { ok: true, value: result };
}

/**
 * ACT: 按对象 ID 范围做三方回退；未列入范围的对象（用户同时新增或修改的节点/连线）保持当前值。
 * fieldScopes 只回退指定字段，同节点上用户改动的其他字段不被本次被拒写入带走。
 */
function revertScopedCollection(
  before: Record<string, unknown>[],
  after: Record<string, unknown>[],
  current: Record<string, unknown>[],
  ids: ReadonlySet<string>,
  scopes?: ReadonlyMap<string, CanvasNodeFieldScope>,
): RevertOutcome<Record<string, unknown>[]> {
  const beforeById = new Map(before.map(item => [item.id, item]));
  const afterById = new Map(after.map(item => [item.id, item]));
  const currentIds = new Set(current.map(item => item.id));
  const result: Record<string, unknown>[] = [];
  for (const item of current) {
    const id = item.id;
    if (typeof id !== "string" || !ids.has(id) || !afterById.has(id)) {
      result.push(item);
      continue;
    }
    const prior = beforeById.get(id);
    if (!prior) {
      // 本次写新建的对象：当前仍等于写入值才撤销；用户也改过就无法拆分被拒内容，放弃回退。
      if (sameJsonValue(item, afterById.get(id))) continue;
      return unmergeableRevert;
    }
    const scope = scopes?.get(id);
    const reverted = scope
      ? revertScopedNode(prior, afterById.get(id)!, item, scope)
      : revertChangedJson(prior, afterById.get(id)!, item);
    if (!reverted.ok) return unmergeableRevert;
    result.push(reverted.value as Record<string, unknown>);
  }
  for (const item of before) {
    const id = item.id;
    if (typeof id !== "string" || !ids.has(id) || afterById.has(id) || currentIds.has(id)) continue;
    result.push(item);
  }
  return { ok: true, value: result };
}

function revertCanvasFlowIntent(before: CanvasFlowSnapshot, after: CanvasFlowSnapshot, current: CanvasFlowSnapshot, intent: CanvasWriteIntent): RevertOutcome<CanvasFlowSnapshot> {
  const nodes = revertScopedCollection(before.nodes, after.nodes, current.nodes, intent.nodeIds, intent.nodeScopes);
  if (!nodes.ok) return unmergeableRevert;
  const edges = revertScopedCollection(before.edges, after.edges, current.edges, intent.edgeIds);
  if (!edges.ok) return unmergeableRevert;
  if (!(intent.viewport && current.viewport)) return { ok: true, value: { nodes: nodes.value, edges: edges.value } };
  const viewport = revertChangedJson(before.viewport, after.viewport, current.viewport);
  if (!viewport.ok) return unmergeableRevert;
  return { ok: true, value: { nodes: nodes.value, edges: edges.value, viewport: viewport.value as Record<string, unknown> } };
}

const versionRestoreFields = [
  "prompt", "promptModel", "model", "duration", "resolution", "ratio", "generateAudio", "mode", "other",
  "size", "voice", "speed", "volume", "pitch", "language", "format", "sampleRate",
  "referenceOrder", "outputs", "versions", "provenance", "configCollapsed",
];

/** 节点函数声明的写入字段；未登记的动作只回退目标节点的 data，保留它的位置等画布字段。 */
function nodeToolFieldScope(nodeType: string | undefined, action: string): CanvasNodeFieldScope {
  const base = (nodeType ?? "").replace(/^remote-/, "");
  const data = (fields: string[]): CanvasNodeFieldScope => ({ data: new Set(fields) });
  switch (action) {
    case "node:setConfig":
      if (base === "imageGenerationNode") return data(["model", "size", "ratio", "other"]);
      if (base === "videoGenerationNode") return data(["model", "duration", "resolution", "ratio", "mode", "generateAudio", "other", "configCollapsed"]);
      if (base === "characterAnchorNode") return data(["characterId", "view", "label", "outputs", "versions", "provenance"]);
      if (base === "anglesNode") return data(["angles", "outputs"]);
      if (base === "stylePresetNode") return data(["styleId", "outputs"]);
      return { data: true };
    case "node:setPrompt": return data(["prompt", "promptModel"]);
    case "node:setFramePlan": return data(["framePlan", "framePlanPending"]);
    case "node:setFirstFrame": return data(["model", "duration", "resolution", "ratio", "mode", "generateAudio", "other", "referenceOrder", "configCollapsed"]);
    case "node:applyResult": return data([...versionRestoreFields, "lineage", "framePlan", "framePlanPending"]);
    case "node:acceptVersion": return data(versionRestoreFields);
    case "node:rejectVersion": return data(["versions"]);
    case "node:adoptReference":
    case "node:createCharacter": return data(["characterId", "view", "label", "outputs", "versions", "provenance"]);
    case "node:generateImage":
    case "node:generateVideo":
    case "node:generateAudio":
      return data(["outputs", "versions", "provenance", "lineage", "model", "size", "ratio", "other", "duration",
        "resolution", "generateAudio", "mode", "generationError", "generationErrorTaskId", "framePlan", "framePlanPending"]);
    default: return { data: true };
  }
}

type GenerationOutcomeEvidence = { taskId?: string; path?: string; version?: number };

/** 画布 flush 失败前，节点生成已把新版本写进内存；在回退前固定任务身份与产物，供真实回执单独报告画布状态。 */
function generationOutcomeEvidence(transaction: CanvasWriteTransaction, request: CanvasToolCall): GenerationOutcomeEvidence | undefined {
  if (request.name !== "nodeTools" || !transaction.after) return undefined;
  const args = request.args && typeof request.args === "object" && !Array.isArray(request.args)
    ? request.args as { nodeId?: unknown } : undefined;
  if (typeof args?.nodeId !== "string" || !args.nodeId) return undefined;
  const versionsOf = (snapshot: CanvasFlowSnapshot | undefined) => {
    const node = snapshot?.nodes.find(item => item.id === args.nodeId) as { data?: { versions?: unknown } } | undefined;
    return Array.isArray(node?.data?.versions) ? node.data.versions.filter(item => item && typeof item === "object").map(item => item as Record<string, unknown>) : [];
  };
  const beforeVersions = versionsOf(transaction.before);
  const beforeKeys = new Set(beforeVersions.map(item => String(item.version)));
  const added = versionsOf(transaction.after).filter(item => !beforeKeys.has(String(item.version)));
  const latest = added[added.length - 1];
  if (!latest) return undefined;
  const params = latest.params && typeof latest.params === "object" && !Array.isArray(latest.params)
    ? latest.params as Record<string, unknown> : undefined;
  const media = latest.media && typeof latest.media === "object" && !Array.isArray(latest.media)
    ? latest.media as { url?: unknown } : undefined;
  const taskId = typeof params?.taskId === "string" && params.taskId.trim() ? params.taskId.trim()
    : typeof params?.recoveryTaskId === "string" && params.recoveryTaskId.trim() ? params.recoveryTaskId.trim() : undefined;
  const path = typeof media?.url === "string" && media.url ? media.url : undefined;
  const version = typeof latest.version === "number" && Number.isSafeInteger(latest.version) ? latest.version : undefined;
  return taskId || path ? { ...(taskId ? { taskId } : {}), ...(path ? { path } : {}), ...(version !== undefined ? { version } : {}) } : undefined;
}

function generationFailureError(error: unknown, evidence: GenerationOutcomeEvidence) {
  const reason = error instanceof Error && error.message ? error.message : String(error ?? "");
  const text = [
    "供应商任务已创建",
    evidence.taskId ? `（任务 ${evidence.taskId}）` : "",
    evidence.path ? `，产物 ${evidence.path}` : "",
    evidence.version !== undefined ? `（节点版本 v${evidence.version}）` : "",
    "已生成并保存；但画布保存未完成",
    reason ? `：${reason}` : "",
    "。画布状态待核对，请勿重新生成或重新提交供应商；原任务与产物仍保留，重新读取画布核对实际写回状态。",
  ].join("");
  return Object.assign(new Error(text), {
    code: "CANVAS_WRITE_UNKNOWN",
    ...(evidence.taskId ? { generationTaskId: evidence.taskId } : {}),
    ...(evidence.path ? { generationPath: evidence.path } : {}),
    ...(evidence.version !== undefined ? { generationVersion: evidence.version } : {}),
  });
}

const canvasBridgeWriteRejectionCodes = new Set([
  "AGENT_BRIDGE_BASE_MISMATCH", "AGENT_BRIDGE_OP_UNKNOWN", "AGENT_BRIDGE_OP_NOT_DISPATCHED",
  "AGENT_BRIDGE_OP_STALE_GENERATION", "AGENT_BRIDGE_KIND_MISMATCH", "AGENT_BRIDGE_SESSION_MISMATCH",
  "AGENT_BRIDGE_TARGET_MISMATCH", "AGENT_BRIDGE_OP_IDENTITY_CONFLICT", "AGENT_BRIDGE_OP_IDENTITY_INVALID",
  "AGENT_BRIDGE_IDENTITY_INCOMPLETE", "WORKSPACE_INTERNAL_RECORD", "ESTALE", "EEXIST",
  "BRIDGE_WRITE_REJECTED", "BRIDGE_IDENTITY_MISSING", "CANVAS_READ_ONLY", "CANVAS_WRITE_UNKNOWN",
]);

/** 明确证明本次写未落盘的失败；网络/5xx 等结果不明时不回退内存，留给重载核对。 */
function writeDefinitelyNotApplied(error: unknown) {
  const record = error as { code?: unknown; isAxiosError?: unknown; response?: { status?: unknown } } | undefined;
  const code = typeof record?.code === "string" ? record.code : undefined;
  if (code && (canvasBridgeWriteRejectionCodes.has(code) || code.startsWith("AGENT_BRIDGE_") || code.startsWith("BRIDGE_"))) return true;
  if (record?.isAxiosError) {
    return typeof record.response?.status === "number" && record.response.status < 500;
  }
  if (record?.response && typeof record.response.status === "number") return record.response.status < 500;
  return true;
}

/** ACT: 本次写接口返回的 revision；回执必须用它，禁止保存后重新读取整份画布哈希。 */
const canvasWriteRevisions = new Map<string, string>();

export function rememberCanvasWriteRevision(opId: string | undefined, revision: string | undefined) {
  if (!opId || !revision) return;
  if (canvasWriteRevisions.size >= 200) {
    const oldest = canvasWriteRevisions.keys().next().value;
    if (oldest !== undefined) canvasWriteRevisions.delete(oldest);
  }
  canvasWriteRevisions.set(opId, revision);
}

/** 取出并消费本次落盘 revision；同一 opId 的回执只读取一次本进程内的写结果。 */
export function takeCanvasWriteRevision(opId: string | undefined): string | undefined {
  if (!opId) return undefined;
  const revision = canvasWriteRevisions.get(opId);
  if (revision !== undefined) canvasWriteRevisions.delete(opId);
  return revision;
}

/**
 * ACT: 画布文档“当前已知”的字节 revision（保存成功/新建/改名落定后更新）。
 * 读回执优先取最近一次真实读取（见 canvasLastReadRevisions），取不到才退回这里。
 */
const canvasReadRevisions = new Map<string, string>();
/** ACT: 最近一次真实读取（readTextSnapshot）拿到的文档字节 revision；保存成功会作废旧读取值。 */
const canvasLastReadRevisions = new Map<string, string>();

function trimCanvasRevisionMap(map: Map<string, string>) {
  if (map.size < 200) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

/** 登记一次真实文档读取拿到的 revision；读调用回执优先回报这次读到的字节版本。 */
export function noteCanvasReadRevision(path: string | undefined, revision: string | undefined) {
  if (!path || !revision) return;
  const key = normalizeCanvasPath(path);
  if (!key) return;
  trimCanvasRevisionMap(canvasReadRevisions);
  canvasReadRevisions.set(key, revision);
  trimCanvasRevisionMap(canvasLastReadRevisions);
  canvasLastReadRevisions.set(key, revision);
}

/** 登记保存成功/新建/改名落定后的文档版本；同时作废旧读取值，避免读回执回报写前版本。 */
export function noteCanvasDocumentRevision(path: string | undefined, revision: string | undefined) {
  if (!path || !revision) return;
  const key = normalizeCanvasPath(path);
  if (!key) return;
  trimCanvasRevisionMap(canvasReadRevisions);
  canvasReadRevisions.set(key, revision);
  canvasLastReadRevisions.delete(key);
}

/** 改名/移动后迁移路径键（目录改名按前缀迁移整棵子树），避免读回执按新路径取不到版本。 */
export function migrateCanvasReadRevisions(previous: string | undefined, target: string | undefined) {
  const from = previous ? normalizeCanvasPath(previous) : "";
  const to = target ? normalizeCanvasPath(target) : "";
  if (!from || !to || from === to) return;
  for (const map of [canvasReadRevisions, canvasLastReadRevisions]) {
    for (const [key, value] of [...map]) {
      if (key === from) {
        map.delete(key);
        map.set(to, value);
      } else if (key.startsWith(`${from}/`)) {
        map.delete(key);
        map.set(`${to}${key.slice(from.length)}`, value);
      }
    }
  }
}

export function takeCanvasReadRevision(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const key = normalizeCanvasPath(path);
  // ACT: 优先本次真实读取到的字节版本，其次才是保存/改名落定的已知版本。
  return canvasLastReadRevisions.get(key) ?? canvasReadRevisions.get(key);
}

/**
 * ACT: 当前已知的文档字节版本，作保存的条件写基线。
 * 会话内至少读取过一次就有值；缺基线时不能退回排他新建，否则已存在的画布会被判成并发新建冲突。
 */
export function knownCanvasRevision(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const key = normalizeCanvasPath(path);
  return canvasReadRevisions.get(key) ?? canvasLastReadRevisions.get(key);
}

/** ACT: 画布写操作的桥接身份；缺字段（旧事件）返回 undefined，走普通保存链。 */
function canvasWriteAuthority(request: CanvasToolCall & { sessionFile?: unknown; expectedRevision?: unknown }): WorkspaceWriteAuthority | undefined {
  const opId = typeof request.opId === "string" ? request.opId : typeof request.callId === "string" ? request.callId : "";
  const executorGeneration = typeof request.executorGeneration === "number" ? request.executorGeneration : undefined;
  // ACT: 读取/选择调用也会带 opId 与 generation=0；0 代次不是有效写执行权，不能触发写暂停与身份落盘。
  if (!opId || executorGeneration === undefined || executorGeneration < 1) return undefined;
  return {
    opId, executorGeneration, kind: "canvas",
    ...(typeof request.sessionFile === "string" && request.sessionFile ? { sessionFile: request.sessionFile } : {}),
    ...(typeof request.expectedRevision === "string" && request.expectedRevision ? { expectedRevision: request.expectedRevision } : {}),
  };
}

const addNodeDataKeys = new Set([
  "label", "referenceOrder", "mode", "prompt", "promptModel", "model", "duration", "resolution", "ratio",
  "generateAudio", "other", "size",
  "outputDirectory", "textSnapshot", "textPath", "alwaysIncludeUpstream", "configCollapsed", "composition",
  // ACT: 场景/道具图片节点的稳定类别必须能随 Agent 新建节点一起写入；显示名不承担类别语义。
  "materialCategory",
]);

// ---------------------------------------------------------------------------
// 画布执行器生命周期：实际节点挂载/切图/销毁才登记就绪，连接流在线不算挂载
// ---------------------------------------------------------------------------

/** 与 apps/server/src/agent/bridge/canvas.ts 保持一致的受信桥生命周期标记。 */
const canvasExecutorLifecycleMarker = "easyvideogenCanvasExecutorLifecycle";
/** 生命周期回执专用 argsHash（sha256("easyvideogen:canvas-executor-lifecycle:v1")）；模型参数无法产生该标记。 */
const canvasExecutorLifecycleHash = "8e423d0895442a029fce60c7ad9c6679b92a6342273f4c4cb526f1f7c00ef243";

let canvasExecutorMountSequence = 0;

function allocateCanvasExecutorGeneration() {
  canvasExecutorMountSequence = (canvasExecutorMountSequence + 1) % 1000;
  // ACT: 挂载代次按时间戳+进程内序号单调递增，跨窗口/跨标签页不易撞号；旧代次释放不会命中新代次。
  return Date.now() * 1000 + canvasExecutorMountSequence;
}

export type CanvasExecutorLifecycleEvent =
  | { event: "mounted"; directory: string; sessionFile: string; canvasPath: string; executorGeneration: number }
  | { event: "released"; directory: string; sessionFile: string; canvasPath: string; executorGeneration: number };

export type CanvasExecutorLifecycleTransport = (event: CanvasExecutorLifecycleEvent) => Promise<void>;

export type CanvasExecutorLifecycleSource = {
  /** 受信工作目录；不取模型参数。 */
  directory: () => string | undefined;
  /** 受信会话文件；不取模型参数。 */
  sessionFile: () => string | undefined;
  /** 当前绑定的画布路径；不取模型参数。 */
  canvasPath: () => string | undefined;
  ready?: () => boolean;
};

export type CanvasExecutorLifecycleController = {
  /** 按当前受信绑定对齐：目标变化时先释放旧画布，再登记新画布。 */
  sync(): Promise<void>;
  /** 销毁/卸载：释放当前画布租约。 */
  dispose(): Promise<void>;
  active(): { directory: string; sessionFile: string; canvasPath: string; executorGeneration: number } | undefined;
};

/** 默认受信桥传输：复用现有 canvasResult 通道，带专用生命周期标记，不占画布操作账本。 */
async function postCanvasExecutorLifecycle(event: CanvasExecutorLifecycleEvent): Promise<void> {
  const callId = crypto.randomUUID();
  const response = await fetch("/api/agent/canvasResult", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
    body: JSON.stringify({
      directory: event.directory,
      callId,
      opId: callId,
      canvasPath: event.canvasPath,
      executorGeneration: event.executorGeneration,
      executed: false,
      disposition: "notExecuted",
      sessionFile: event.sessionFile,
      windowId: agentControl.agentWindowId,
      args: { [canvasExecutorLifecycleMarker]: event.event },
      argsHash: canvasExecutorLifecycleHash,
    }),
  });
  if (!response.ok) throw new Error("画布执行器就绪状态未上报成功");
  if (event.event === "mounted") window.dispatchEvent(new CustomEvent("easyvideogen:executorReady", {
    detail: { directory: event.directory, sessionFile: event.sessionFile, canvasId: event.canvasPath },
  }));
}

/**
 * 执行端生命周期控制器：身份只取受信绑定 getter，模型参数无法触发或改写登记。
 * ACT: 同一时刻只保留当前画布租约；切图先释放旧画布再登记新画布，旧代次迟到的释放不会移除新记录。
 */
export function createCanvasExecutorLifecycleController(
  source: CanvasExecutorLifecycleSource,
  transport: CanvasExecutorLifecycleTransport = postCanvasExecutorLifecycle,
): CanvasExecutorLifecycleController {
  let active: { directory: string; sessionFile: string; canvasPath: string; executorGeneration: number } | undefined;
  let queue = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };
  const syncInner = async () => {
    const directory = source.directory()?.trim();
    const sessionFile = source.sessionFile()?.trim();
    const canvasPath = normalizeCanvasPath(source.canvasPath() ?? "");
    const valid = !!directory && !!sessionFile && !!canvasPath;
    if (active && (!valid || active.directory !== directory || active.sessionFile !== sessionFile || active.canvasPath !== canvasPath)) {
      const previous = active;
      active = undefined;
      await transport({ event: "released", ...previous });
    }
    if (!valid) return;
    if (!active && source.ready?.() !== false) {
      const next = {
        directory: directory!,
        sessionFile: sessionFile!,
        canvasPath,
        executorGeneration: allocateCanvasExecutorGeneration(),
      };
      active = next;
      try {
        await transport({ event: "mounted", ...next });
      } catch (error) {
        if (active === next) active = undefined;
        throw error;
      }
    }
  };
  const disposeInner = async () => {
    if (!active) return;
    const previous = active;
    active = undefined;
    await transport({ event: "released", ...previous });
  };
  return {
    sync: () => enqueue(syncInner),
    dispose: () => enqueue(disposeInner),
    active: () => active ? { ...active } : undefined,
  };
}

export function useCanvasTools(options: {
  availableNodes: Ref<{ type: string; label: string }[]>;
  /** Agent 写操作落盘时携带桥接身份；普通手写保存不传，保持原行为。 */
  flushSave(authority?: WorkspaceWriteAuthority): Promise<void>;
  /** ACT: 桥接写操作执行期间暂停自动/去抖保存，避免无身份写入推进磁盘版本后让身份保存被基线校验拒绝。 */
  beginWrite?(): void;
  endWrite?(): void;
  isReadOnly(): boolean;
  menu(): {
    getCanvases(signal?: AbortSignal): Promise<{ id: string; name: string }[]>;
    peekCanvases(): { id: string; name: string }[];
    addCanvas(name?: string, signal?: AbortSignal, folder?: string, authority?: WorkspaceWriteAuthority): Promise<string>;
    switchCanvas(canvasId: string, signal?: AbortSignal): Promise<void>;
    /** ACT: Agent 发起的改名带桥接身份；用户手动改名不传。 */
    renameCanvas(canvasId: string, name: string, signal?: AbortSignal, authority?: WorkspaceWriteAuthority): Promise<void>;
    /** 当前已知文档 revision，用于在修改画布前发现过期基线。 */
    getCanvasRevision?(id?: string): string;
  };
  getCanvasBinding(): { id: string; signal: AbortSignal };
  isReady?(): boolean;
  resolveCanvasContext?(id: string): CanvasContext | undefined;
  /** 注入当前桥写阻断类型：结果不明时新写必须重新载入核对，被拒写已回退内存后才可重试。 */
  writeBlockedKind?(): "rejected" | "unconfirmed" | null;
  /** ACT: 被拒写已把本次改动回退回滚到内存后回调；调用方据此解除仅因被拒值而设的自动保存阻断。 */
  writeRolledBack?(): void;
  /** ACT: 写操作已开始执行但被停止/接管/超时中断，结果无法确认；必须阻断后续普通自动保存。 */
  writeUnconfirmed?(): void;
  /** ACT: 桥读到达时，服务端读到的磁盘版本与本地不同；仅本地无未保存内容时按磁盘刷新。 */
  refreshCanvasFromDisk?(expectedRevision: string, signal: AbortSignal): Promise<void>;
}) {
  const flow = useVueFlow();
  /** toObject 已经是新生成的纯 JSON 快照（内部已深拷贝）；直接作为桥写事务的 before/after。 */
  const captureCanvasSnapshot = () => flow.toObject() as unknown as CanvasFlowSnapshot;
  const nodeToolIsRead = (request: CanvasToolCall) => {
    if (request.name !== "nodeTools" || !request.args || typeof request.args !== "object" || Array.isArray(request.args)) return false;
    const args = request.args as { nodeId?: unknown; name?: unknown };
    if (typeof args.nodeId !== "string" || typeof args.name !== "string") return false;
    const node = flow.findNode(args.nodeId);
    return isTrustedNodeToolRead(node?.type ? String(node.type) : undefined, args.name);
  };
  const readOnlyRequest = (request: CanvasToolCall) => isCanvasRead(request.name) || nodeToolIsRead(request);
  const workspaceStore = useWorkspaceStore();
  const getNodeTools = useNodeToolsContext();
  // ACT: 画布节点实际挂载/切图/卸载时经受信桥上报执行端租约；事件流连接在线本身不登记就绪。
  const canvasExecutorLifecycle = createCanvasExecutorLifecycleController({
    directory: () => workspaceStore.project?.directory,
    // ACT: 通过命名空间读取活动会话；部分测试夹具只 mock 了 agentControl 的部分导出，缺失时视为未选中会话。
    sessionFile: () => agentControl.activeAgentSession?.value,
    canvasPath: () => options.getCanvasBinding().id,
    ready: options.isReady,
  });
  const reportCanvasExecutorLifecycle = (task: Promise<void>) => {
    void task.catch(error => console.warn("[画布] 执行器就绪状态上报失败：", error));
  };
  onMounted(() => { reportCanvasExecutorLifecycle(canvasExecutorLifecycle.sync()); });
  watch(
    [() => workspaceStore.project?.directory, () => agentControl.activeAgentSession?.value, () => options.getCanvasBinding().id, () => options.isReady?.()],
    () => { reportCanvasExecutorLifecycle(canvasExecutorLifecycle.sync()); },
  );
  onScopeDispose(() => { reportCanvasExecutorLifecycle(canvasExecutorLifecycle.dispose()); });
  let nodeRevision = 0;
  let edgeRevision = 0;
  // 只跟踪列表结构，不深读节点 data；批量更新合并到同一 tick。
  watch(flow.nodes, () => nodeRevision++, { deep: 1 });
  watch(flow.edges, () => edgeRevision++, { deep: 1 });
  const readCanvas = createCanvasQueries({
    nodes: () => flow.nodes.value,
    edges: () => flow.edges.value,
    findNode: flow.findNode,
    viewport: () => flow.viewport.value,
    selectedCount: () => flow.getSelectedNodes.value.length,
    nodeRevision: () => nodeRevision,
    edgeRevision: () => edgeRevision,
    canvases: signal => options.menu().getCanvases(signal),
    nodeTypes: () => options.availableNodes.value,
    nodeTools: getNodeTools,
  });

  function findNode(nodeId: string) {
    const node = flow.findNode(nodeId);
    if (!node) throw new Error(`节点不存在：${nodeId}`);
    return node;
  }

  function nodeInfo(nodeId: string) {
    const node = findNode(nodeId);
    return { node: { ...canvasNodeSummary(node), position: { x: node.position.x, y: node.position.y } } };
  }

  function nodePosition(position: XYPosition) {
    if (!flow.snapToGrid.value) return position;
    const [x, y] = flow.snapGrid.value;
    return { x: Math.round(position.x / x) * x, y: Math.round(position.y / y) * y };
  }

  function emptyWriteIntent(): CanvasWriteIntent {
    return { nodeIds: new Set(), nodeScopes: new Map(), edgeIds: new Set(), viewport: false };
  }

  function collectIncidentEdgeIds(intent: CanvasWriteIntent, before: CanvasFlowSnapshot, after: CanvasFlowSnapshot, nodeId: string) {
    const beforeById = new Map(before.edges.map(item => [item.id, item]));
    const afterById = new Map(after.edges.map(item => [item.id, item]));
    for (const id of new Set([...beforeById.keys(), ...afterById.keys()])) {
      if (typeof id !== "string") continue;
      const prior = beforeById.get(id);
      const next = afterById.get(id);
      const edge = (next ?? prior) as { source?: unknown; target?: unknown } | undefined;
      if (!edge || (edge.source !== nodeId && edge.target !== nodeId)) continue;
      if (prior && next && sameJsonValue(prior, next)) continue;
      intent.edgeIds.add(id);
    }
  }

  /** ACT: 从请求参数确定本次写意图的对象与字段；结果里才出现的新 ID（新增节点/连线/排列）在 execute 后补入。 */
  function createCanvasWriteIntent(request: CanvasToolCall, before: CanvasFlowSnapshot): CanvasWriteIntent | undefined {
    const args = (request.args && typeof request.args === "object" && !Array.isArray(request.args) ? request.args : {}) as Record<string, unknown>;
    const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item) : [];
    const intent = emptyWriteIntent();
    switch (request.name) {
      case "deleteNodes": {
        const nodeIds = strings(args.nodeIds);
        for (const id of nodeIds) intent.nodeIds.add(id);
        for (const edge of before.edges) {
          const source = typeof edge.source === "string" ? edge.source : "";
          const target = typeof edge.target === "string" ? edge.target : "";
          if (typeof edge.id === "string" && (nodeIds.includes(source) || nodeIds.includes(target))) intent.edgeIds.add(edge.id);
        }
        return intent;
      }
      case "moveNodes":
        if (Array.isArray(args.moves)) {
          for (const move of args.moves) {
            const id = (move as { nodeId?: unknown } | undefined)?.nodeId;
            if (typeof id !== "string" || !id) continue;
            intent.nodeIds.add(id);
            intent.nodeScopes.set(id, { top: new Set(["position"]) });
          }
        }
        return intent;
      case "renameNodes":
        if (Array.isArray(args.renames)) {
          for (const rename of args.renames) {
            const id = (rename as { nodeId?: unknown } | undefined)?.nodeId;
            if (typeof id !== "string" || !id) continue;
            intent.nodeIds.add(id);
            intent.nodeScopes.set(id, { data: new Set(["label"]), top: new Set(["label"]) });
          }
        }
        return intent;
      case "deleteEdges":
        for (const id of strings(args.edgeIds)) intent.edgeIds.add(id);
        return intent;
      case "connectNodes":
      case "addNode":
        return intent;
      case "arrangeCanvas":
        intent.viewport = true;
        return intent;
      case "fitCanvas":
        intent.viewport = true;
        return intent;
      case "nodeTools": {
        const nodeId = typeof args.nodeId === "string" ? args.nodeId : "";
        if (!nodeId) return undefined;
        intent.nodeIds.add(nodeId);
        intent.nodeScopes.set(nodeId, nodeToolFieldScope(flow.findNode(nodeId)?.type ? String(flow.findNode(nodeId)!.type) : undefined, typeof args.name === "string" ? args.name : ""));
        return intent;
      }
      default: return undefined;
    }
  }

  function augmentCanvasWriteIntent(intent: CanvasWriteIntent, request: CanvasToolCall, result: unknown) {
    const value = result && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : undefined;
    if (!value) return;
    if (request.name === "addNode") {
      const node = value.node as { id?: unknown } | undefined;
      if (typeof node?.id === "string" && node.id) intent.nodeIds.add(node.id);
    } else if (request.name === "connectNodes") {
      if (Array.isArray(value.edges)) {
        for (const edge of value.edges) {
          const id = (edge as { id?: unknown } | undefined)?.id;
          if (typeof id === "string" && id) intent.edgeIds.add(id);
        }
      }
    } else if (request.name === "arrangeCanvas") {
      if (Array.isArray(value.arrangedNodeIds)) {
        for (const id of value.arrangedNodeIds) {
          if (typeof id !== "string" || !id) continue;
          intent.nodeIds.add(id);
          intent.nodeScopes.set(id, { top: new Set(["position"]) });
        }
      }
    }
  }

  return (id: string, canvasSignal: AbortSignal, workspaceSignal: AbortSignal): CanvasContext => {
    let redirected: CanvasContext | undefined;
    return {
      get id() { return redirected?.id ?? options.getCanvasBinding().id; },
      // 函数定义通过 getNodeTools 按需发现，初始化消息不携带节点清单。
      tools: [],
      getNodeLabel(nodeId) {
        if (redirected) return redirected.getNodeLabel?.(nodeId);
        const node = flow.findNode(nodeId);
        const label = node?.data.label ?? node?.label;
        return typeof label === "string" && label.trim() ? label : undefined;
      },
      async call(request, signal) {
        if (redirected) return redirected.call(request, signal);
        if (options.isReadOnly() && !readOnlyRequest(request) && !["selectNodes", "addCanvas", "switchCanvas"].includes(request.name)) {
          // ACT: 只读拒绝发生在任何画布副作用之前；回执按“未执行”上报，服务端可重新授予执行权。
          throw Object.assign(new Error("高版本画布已只读打开，不能执行修改操作"), { code: "CANVAS_READ_ONLY" });
        }
        // ACT: 只有新建/切换/改名当前执行画布才改变绑定；后台改名不改变 panel 当前画布，不能按“已切换”收尾。
        const renameTarget = request.name === "renameCanvas" ? (request.args as { canvasId?: unknown }).canvasId : undefined;
        const renamesBoundCanvas = request.name === "renameCanvas"
          && (typeof renameTarget !== "string" || !renameTarget || normalizeCanvasPath(renameTarget) === normalizeCanvasPath(id));
        const changesCanvas = request.name === "addCanvas" || request.name === "switchCanvas" || renamesBoundCanvas;
        // ACT: 转写按音频时长运行，复用 ASR 的停滞与收尾超时，不套用画布操作的总时限。
        // ACT: 生成（图/视频/音频）的时限来自共享协议；其余画布调用按普通上限判定失联。
        const generationName = request.name === "nodeTools" ? String((request.args as { name?: unknown }).name ?? "") : "";
        const generation = isCanvasGenerationAction(generationName);
        const callSignal = AbortSignal.any([workspaceSignal, ...(changesCanvas ? [] : [canvasSignal]), ...(request.name === "transcribeAudio" ? [] : [AbortSignal.timeout(canvasActionTimeoutMs(generationName))]), ...(signal ? [signal] : [])]);
        // ACT: Agent 桥接写操作在整个执行与身份保存期间暂停无身份自动保存；普通/读取调用不暂停。
        const authority = nodeToolIsRead(request) ? undefined : canvasWriteAuthority(request);
        if (authority && options.writeBlockedKind?.() === "unconfirmed") {
          // ACT: 上次写结果不明时，内存与磁盘都可能不一致；必须先重新载入核对，不能把当前整图再保存一次。
          throw Object.assign(new Error("上一次画布写入结果尚待核对，本次写入未执行；请重新载入画布核对后再试"), { code: "BRIDGE_WRITE_REJECTED" });
        }
        if (authority) options.beginWrite?.();
        // ACT: 写操作已进入 execute（执行/写盘）后被中断时结果不明，不能与“尚未开始执行”混为一类上报。
        const write = isCanvasWriteOperation(request.name) && !nodeToolIsRead(request);
        let started = false;
        let persisted = false;
        let transaction: CanvasWriteTransaction | undefined;
        const transactionalWrite = authority && write && request.name !== "addCanvas" && request.name !== "switchCanvas" && request.name !== "renameCanvas" && request.name !== "selectNodes" && request.name !== "transcribeAudio";
        let cancel = () => {};
        try {
          canvasSignal.throwIfAborted();
          id = options.getCanvasBinding().id;
          callSignal.throwIfAborted();
          // ACT: 桥读代表读取真实画布。本地版本已落后时先按磁盘刷新（有未保存内容时宿主会拒绝），
          // 否则读回执会把旧版本继续当作基线，后续写入无法从跨窗口冲突恢复。
          if (isCanvasRead(request.name) && request.name !== "getNodeTools" && request.name !== "readNodeTool") {
            const expectedRevision = (request as CanvasToolCall & { expectedRevision?: unknown }).expectedRevision;
            if (typeof expectedRevision === "string" && expectedRevision && expectedRevision !== "(absent)") {
              await options.refreshCanvasFromDisk?.(expectedRevision, callSignal);
              callSignal.throwIfAborted();
            }
          }
          if (authority && !readOnlyRequest(request) && request.name !== "selectNodes" && request.name !== "transcribeAudio") {
            // ACT: 拦截必须在 execute 之前；不能等生成/写执行完才发现目标已被人工暂停。
            const earlyRejection = canvasWriteFlushRejection(id, options.getCanvasBinding().id, authority, {
              ...(workspaceStore.project?.directory ? { directory: workspaceStore.project.directory } : {}),
              objectIds: canvasWriteTargetObjectIds(request),
            });
            if (earlyRejection) throw Object.assign(new Error(earlyRejection), { code: "BRIDGE_WRITE_REJECTED" });
            // ACT: 下发时冻结的基线已经落后于本地已知版本时必须先拒绝，不能让 execute 先改内存再在保存阶段失败。
            const frozenRevision = authority.expectedRevision;
            let localRevision = "";
            try { localRevision = options.menu().getCanvasRevision?.(id) ?? ""; } catch { localRevision = ""; }
            if (frozenRevision && frozenRevision !== "(absent)" && localRevision && frozenRevision !== localRevision) {
              throw Object.assign(new Error("文件基线在下发后已变化，本次写入未执行；请重新读取画布后再保存"), { code: "AGENT_BRIDGE_BASE_MISMATCH" });
            }
          }
          return await Promise.race([
            Promise.resolve().then(async () => {
              canvasSignal.throwIfAborted();
              started = true;
              if (transactionalWrite) {
                const before = captureCanvasSnapshot();
                transaction = { before, intent: createCanvasWriteIntent(request, before) };
              }
              let result = await execute(request, callSignal, id);
              callSignal.throwIfAborted();
              if (transaction) {
                transaction.after = captureCanvasSnapshot();
                if (transaction.intent) augmentCanvasWriteIntent(transaction.intent, request, result);
              }
              if (changesCanvas) {
                // ACT: addCanvas/switchCanvas/renameCanvas 会切换绑定，先等旧画布落盘再跳转，避免提前 return 跳过 flush。
                // ACT: 这次 flush 是旧画布/用户未保存内容，不属于本次 Agent 写，不能挂桥接身份。
                await options.flushSave();
                callSignal.throwIfAborted();
                // ACT: 改名已返回实际新路径；宿主换绑可能晚一拍，不能因此把已成功的改名报成“已再次切换”。
                if (request.name === "renameCanvas") return result;
                const nextContext = options.resolveCanvasContext?.(String(result));
                if (nextContext) {
                  redirected = nextContext;
                  return nextContext.call({ name: "getCanvas", args: {} }, callSignal);
                }
                const binding = options.getCanvasBinding();
                if (binding.id !== result) throw Object.assign(new Error("画布已再次切换，请重新发送消息"), { code: "CANVAS_UNAVAILABLE" });
                id = binding.id;
                canvasSignal = binding.signal;
                canvasSignal.throwIfAborted();
                result = await execute({ name: "getCanvas", args: {} }, callSignal, id);
              }
              if (!readOnlyRequest(request) && request.name !== "selectNodes" && request.name !== "transcribeAudio") {
                // ACT: 写前同时核对画布与本次请求会改到的对象，任一人为暂停即不落盘。
                const flushRejection = canvasWriteFlushRejection(id, options.getCanvasBinding().id, authority, {
                  ...(workspaceStore.project?.directory ? { directory: workspaceStore.project.directory } : {}),
                  objectIds: canvasWriteTargetObjectIds(request),
                });
                if (flushRejection) throw Object.assign(new Error(flushRejection), { code: "CANVAS_WRITE_UNKNOWN" });
                await options.flushSave(authority);
                persisted = true;
              }
              callSignal.throwIfAborted();
              canvasSignal.throwIfAborted();
              return result;
            }),
            new Promise<never>((_resolve, reject) => {
              cancel = () => reject(callSignal.reason);
              callSignal.addEventListener("abort", cancel, { once: true });
            }),
          ]);
        } catch (error) {
          const interrupted = !!(signal?.aborted || canvasSignal.aborted || workspaceSignal.aborted || callSignal.aborted);
          const generationEvidence = generation && transaction && !persisted
            ? generationOutcomeEvidence(transaction, request) : undefined;
          if (transaction && !persisted && !interrupted && writeDefinitelyNotApplied(error)) {
            // ACT: 服务端明确拒绝后，内存里的本次修改必须一起回退；否则下一次显式桥写会把被拒值写进整图。
            // 只回退本次写改动的字段，不拿旧整图覆盖用户同时进行的编辑。
            try {
              const current = captureCanvasSnapshot();
              const after = transaction.after ?? current;
              if (transaction.intent && request.name === "nodeTools" && transaction.intent.nodeIds.size === 1) {
                // ACT: 节点函数可能增删本节点连线；只把该节点相关的连线变化纳入本次回退。
                collectIncidentEdgeIds(transaction.intent, transaction.before, after, [...transaction.intent.nodeIds][0]!);
              }
              const reverted = transaction.intent
                ? revertCanvasFlowIntent(transaction.before, after, current, transaction.intent)
                : revertCanvasFlowSnapshot(transaction.before, after, current);
              if (reverted.ok) {
                flow.setNodes(reverted.value.nodes as never);
                flow.setEdges(reverted.value.edges as never);
                if (reverted.value.viewport) flow.setViewport(reverted.value.viewport as never);
                await nextTick();
                // ACT: 回退成功后内存已不含被拒值；解除为防被拒值偷写而设的阻断，后续自动保存可正常落盘用户自己的编辑。
                options.writeRolledBack?.();
              } else {
                // ACT: 数组并发增删改或新字段被同时改写时无法安全拆出被拒值；保留用户内存草稿但拒绝后续自动保存/桥写/整图落盘，
                // 重新载入核对后再编辑。既不让被拒内容随下次保存混入，也不把用户并发修改回滚掉。
                options.writeUnconfirmed?.();
              }
            } catch (rollbackError) {
              // ACT: 回退本身异常同样不能放开保存；保留草稿并阻断整图写盘，等待重新载入核对。
              console.warn("[画布] 桥写被拒后回退内存修改失败：", rollbackError);
              options.writeUnconfirmed?.();
            }
          }
          if (write && started && (signal?.aborted || canvasSignal.aborted || workspaceSignal.aborted || callSignal.aborted)) {
            // ACT: 写操作已开始执行/写盘后被停止、接管或超时中断，无法确认是否已落盘；交给服务端待核对，禁止按未执行重放。
            if (transaction && !persisted) options.writeUnconfirmed?.();
            if (generationEvidence) throw generationFailureError(error, generationEvidence);
            throw Object.assign(new Error("画布写操作已开始执行但被中断，无法确认是否落盘；已进入待核对，请重新读取画布核对，不要自动重放"), { code: "CANVAS_WRITE_UNKNOWN" });
          }
          if (signal?.aborted) throw signal.reason;
          if (canvasSignal.aborted || workspaceSignal.aborted || callSignal.aborted) {
            throw Object.assign(new Error(error instanceof Error ? error.message : "画布已不可用，请重新发送消息"), { code: "CANVAS_UNAVAILABLE" });
          }
          if (generationEvidence) throw generationFailureError(error, generationEvidence);
          throw error;
        } finally {
          callSignal.removeEventListener("abort", cancel);
          // ACT: 提前 return、取消、冲突等所有分支都在这里恢复暂停，不会漏恢复或死锁。
          if (authority) options.endWrite?.();
        }
      },
      };
  };

  async function execute(request: CanvasToolCall, signal: AbortSignal, canvasId: string): Promise<unknown> {
    signal.throwIfAborted();
    if (!canvasId && !["getCanvas", "addCanvas", "switchCanvas"].includes(request.name)) throw new Error("请先选择画布");
    if (isCanvasRead(request.name)) {
      await nextTick();
      signal.throwIfAborted();
      return readCanvas(request, canvasId, signal);
    }
    switch (request.name) {
      case "transcribeAudio": {
        const { path, lang } = asrRequestSchema.parse(request.args);
        if (!isBrowserAudioAsrSupported()) throw new Error("当前浏览器或 WebView 不支持音频文件语音识别");
        const directory = workspaceStore.project?.directory;
        if (!directory) throw new Error("请先选择工作目录");
        const content = await useWorkspaceFiles(directory).read(path);
        signal.throwIfAborted();
        if (!content.byteLength || content.byteLength > 100 * 1024 * 1024) throw new Error("音频不能为空且不能超过 100 MB");
        const url = URL.createObjectURL(new Blob([content]));
        try {
          return await transcribeBrowserAudio(url, { lang, signal });
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      case "addCanvas": {
        const { name } = canvasSchemas.addCanvas.parse(request.args);
        // ACT: 新建落点跟随发起操作的画布目录（事件里的 canvasPath 是执行实例）；空工作区首次建画布时留在根目录。
        const sourcePath = typeof (request as { canvasPath?: unknown }).canvasPath === "string" ? (request as { canvasPath: string }).canvasPath : "";
        const folder = sourcePath.includes("/") ? sourcePath.slice(0, sourcePath.lastIndexOf("/")) : undefined;
        // ACT: 新建画布也带桥接身份（opId + 执行代次），服务端在同一文件锁内核对冻结目标与来源目录后才落盘。
        return options.menu().addCanvas(name, signal, folder, canvasWriteAuthority(request));
      }
      case "switchCanvas": {
        const { canvasId: targetId } = canvasSchemas.switchCanvas.parse(request.args);
        await options.menu().switchCanvas(targetId, signal);
        // ACT: 返回宿主实际切到的画布，而不是请求的目标。宿主可能因为列表过期或并发切换停在别的画布上，
        // 把请求值当结果返回会让 Agent 在错的画布上加节点，随后报「节点不存在」。
        const actualId = options.getCanvasBinding().id;
        // ACT: 切换必须按规范化后的完整路径匹配请求目的；同名 basename 不能证明切换成功（不同目录会出现同名的 canvas.json）。
        if (normalizeCanvasPath(actualId) !== normalizeCanvasPath(targetId)) {
          throw Object.assign(new Error(`切换画布后当前画布是“${actualId}”，不是“${targetId}”，已停止后续操作，请确认目标画布后重新发送消息`), { code: "CANVAS_UNAVAILABLE", actualCanvasPath: actualId });
        }
        return actualId;
      }
      case "renameCanvas": {
        const { canvasId: targetId = canvasId, name } = canvasSchemas.renameCanvas.parse(request.args);
        const nextName = name.trim();
        // ACT: 返回改名后的实际新路径（冻结目的）；执行仍需在已存在的 source 实例上进行，改名不是目标“已打开”。
        const renamedId = `${targetId.slice(0, targetId.lastIndexOf("/") + 1)}${nextName}.json`;
        // ACT: 把本次桥接操作身份（opId + 执行代次）随改名下发，服务端在同一文件锁内复核后才落盘。
        await options.menu().renameCanvas(targetId, nextName, signal, canvasWriteAuthority(request));
        return renamedId;
      }
      case "addNode": {
        const args = canvasSchemas.addNode.parse(request.args);
        const type = options.availableNodes.value.find(node => node.type === args.type);
        if (!type) throw new Error("节点类型未启用或尚未加载，请先查询 getCanvas");
        const localNodeId = (request as CanvasToolCall & { localNodeId?: string }).localNodeId;
        const id = localNodeId && !request.callId && !request.opId && /^[a-f0-9-]{36}$/i.test(localNodeId) ? localNodeId : crypto.randomUUID();
        const existing = flow.findNode(id);
        if (existing) {
          if (existing.type !== type.type) throw new Error("附件节点身份已被其他节点使用");
          return nodeInfo(id);
        }
        const rejectedKeys = Object.keys(args.data ?? {}).filter(key => !addNodeDataKeys.has(key));
        if (rejectedKeys.length) console.warn(`[画布] addNode 忽略未允许的 data 字段：${rejectedKeys.join(", ")}`);
        const data = Object.fromEntries(Object.entries(args.data ?? {}).filter(([key]) => addNodeDataKeys.has(key)));
        // ACT: 类别只认稳定枚举；未知值不落盘，避免把显示名/任意值当成场景或道具身份。
        if (data.materialCategory !== undefined && data.materialCategory !== "scene" && data.materialCategory !== "prop") {
          console.warn(`[画布] addNode 忽略非法 materialCategory：${String(data.materialCategory)}`);
          delete data.materialCategory;
        }
        const dataLabel = typeof args.data?.label === "string" && args.data.label.trim() ? args.data.label : undefined;
        flow.addNodes({ id, type: type.type, position: nodePosition(args.position), data: { ...data, label: args.label ?? dataLabel ?? type.label } });
        await nextTick();
        signal.throwIfAborted();
        return nodeInfo(id);
      }
      case "deleteNodes": {
        const { nodeIds } = canvasSchemas.deleteNodes.parse(request.args);
        const idSet = new Set(nodeIds);
        const nodes = nodeIds.map(findNode);
        nodes.forEach(node => {
          if (node.deletable === false) throw new Error(`节点不允许删除：${node.id}`);
          if (flow.getNodes.value.some(item => item.parentNode === node.id && !idSet.has(item.id))) {
            throw new Error(`请先删除此节点的子节点：${node.id}`);
          }
          if (flow.getConnectedEdges(node.id).some(edge => edge.deletable === false)) throw new Error(`节点存在不可删除的连接：${node.id}`);
        });
        for (const node of nodes) {
          await useNodeEvent(node.id, flow).emit("delete");
          signal.throwIfAborted();
          if (flow.findNode(node.id) !== node) throw new Error("节点已被替换，请重新查询画布");
        }
        const edgeIds = flow.getEdges.value.filter(edge => idSet.has(edge.source) || idSet.has(edge.target)).map(edge => edge.id);
        flow.removeNodes(nodeIds, true);
        await nextTick();
        return {
          nodeIds,
          removedEdgeIds: edgeIds.slice(0, 100),
          removedEdgeCount: edgeIds.length,
          truncated: edgeIds.length > 100,
          notice: "相关生成已请求取消",
        };
      }
      case "moveNodes": {
        const { moves } = canvasSchemas.moveNodes.parse(request.args);
        moves.forEach(move => { if (findNode(move.nodeId).draggable === false) throw new Error(`节点不允许移动：${move.nodeId}`); });
        moves.forEach(move => flow.updateNode(move.nodeId, { position: nodePosition(move.position) }));
        await nextTick();
        return { nodes: moves.map(move => nodeInfo(move.nodeId)) };
      }
      case "renameNodes": {
        const { renames } = canvasSchemas.renameNodes.parse(request.args);
        renames.forEach(rename => findNode(rename.nodeId));
        renames.forEach(rename => flow.updateNodeData(rename.nodeId, { label: rename.label }));
        await nextTick();
        return { nodes: renames.map(rename => nodeInfo(rename.nodeId)) };
      }
      case "connectNodes": {
        const { connections } = canvasSchemas.connectNodes.parse(request.args);
        const edges = [...flow.getEdges.value];
        const entries = connections.map(connection => {
          const sourceNode = findNode(connection.source);
          const targetNode = findNode(connection.target);
          if (!flow.nodesConnectable.value || sourceNode.connectable === false || targetNode.connectable === false) {
            throw new Error(`节点不允许连接：${connection.source} -> ${connection.target}`);
          }
          const existing = edges.find(edge => edge.source === connection.source && edge.target === connection.target
            && edge.sourceHandle === connection.sourceHandle && edge.targetHandle === connection.targetHandle
            && (edge.data?.kind ?? "flow") === (connection.kind ?? "flow"));
          if (existing) return { id: existing.id, connection, isNew: false };
          if (!validateConnection(connection, { sourceNode, targetNode, nodes: flow.getNodes.value, edges })) {
            throw new Error(`连接无效：${connection.source} -> ${connection.target}，请检查端口方向、数据类型以及目标节点的连接规则`);
          }
          const id = crypto.randomUUID();
          // ACT: 候选边只参与本批校验，全部通过后再一次提交画布；kind 落在 data 上，缺省视为 flow。
          edges.push({
            ...connection, id, type: "default", selected: false, data: { kind: connection.kind ?? "flow" }, events: {}, sourceNode, targetNode,
            sourceX: sourceNode.computedPosition.x, sourceY: sourceNode.computedPosition.y,
            targetX: targetNode.computedPosition.x, targetY: targetNode.computedPosition.y,
          });
          return { id, connection, isNew: true };
        });
        flow.addEdges(entries.filter(entry => entry.isNew).map(entry => ({
          id: entry.id,
          source: entry.connection.source,
          sourceHandle: entry.connection.sourceHandle,
          target: entry.connection.target,
          targetHandle: entry.connection.targetHandle,
          data: { kind: entry.connection.kind ?? "flow" },
        })));
        await nextTick();
        return { edges: entries.map(entry => canvasEdgeSummary(flow.findEdge(entry.id)!)) };
      }
      case "deleteEdges": {
        const { edgeIds } = canvasSchemas.deleteEdges.parse(request.args);
        edgeIds.forEach(edgeId => {
          const edge = flow.findEdge(edgeId);
          if (!edge) throw new Error(`连线不存在：${edgeId}`);
          if (edge.deletable === false) throw new Error(`连线不允许删除：${edgeId}`);
        });
        const nodeIds = [...new Set(edgeIds.flatMap(id => {
          const edge = flow.findEdge(id)!;
          return [edge.source, edge.target];
        }))];
        flow.removeEdges(edgeIds);
        await nextTick();
        return { edgeIds, nodes: nodeIds.map(id => nodeInfo(id)) };
      }
      case "selectNodes": {
        const { nodeIds } = canvasSchemas.selectNodes.parse(request.args);
        const nodes = nodeIds.map(findNode);
        if (nodes.some(node => node.selectable === false)) throw new Error("节点不允许选择");
        flow.removeSelectedElements();
        flow.addSelectedNodes(nodes);
        await nextTick();
        const selected = flow.getSelectedNodes.value;
        return { selectedNodeIds: selected.slice(0, 100).map(node => node.id), selectedCount: selected.length, truncated: selected.length > 100 };
      }
      case "arrangeCanvas": {
        canvasSchemas.arrangeCanvas.parse(request.args);
        const { arrangedNodeIds, viewport } = await arrangeCanvas(flow, signal);
        return { arrangedNodeIds: arrangedNodeIds.slice(0, 100), arrangedCount: arrangedNodeIds.length, truncated: arrangedNodeIds.length > 100, viewport };
      }
      case "fitCanvas": {
        const { nodeIds } = canvasSchemas.fitCanvas.parse(request.args);
        nodeIds?.forEach(findNode);
        await nextTick();
        signal.throwIfAborted();
        flow.updateNodeInternals(nodeIds ?? flow.getNodes.value.map(node => node.id));
        const fitted = await flow.fitView({ nodes: nodeIds, padding: 0.2, duration: 0 });
        signal.throwIfAborted();
        return { fitted, nodeIds: nodeIds?.slice(0, 100), nodeCount: nodeIds?.length ?? flow.nodes.value.length, truncated: (nodeIds?.length ?? 0) > 100, viewport: { ...flow.viewport.value } };
      }
      case "nodeTools": {
        const args = canvasSchemas.nodeTools.parse(request.args);
        // ACT: Agent 画布桥事件带有 run 归属与操作见证；只由宿主构造上下文，节点参数不能自带授权字段。
        return getNodeTools().call(args, signal, {
          ...buildNodeToolContext(request as Parameters<typeof buildNodeToolContext>[0]),
          ...(nodeToolIsRead(request) ? { readOnly: true } : {}),
        });
      }
      default: throw new Error(`未知画布操作：${request.name}`);
    }
  }
}
