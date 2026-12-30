import type { Node } from "@vue-flow/core";
import type { NodeData, NodeHandle } from "./connection";
import type { Provenance, ProvenanceInput } from "./lineage";
import { activeVersion } from "./versions";
import type { WorkspaceFiles } from "./workspaceFiles";

export type ProvenanceSource = { node: Node<NodeData>; handle: NodeHandle };

export type CapturedProvenance = {
  provenance: Provenance;
  /** 所有输入内容哈希的稳定摘要，随产物版本一起持久化。 */
  inputsHash: string;
};

export type ProvenanceCurrent = {
  exists: boolean;
  label?: string;
  kind?: ProvenanceInput["kind"];
  version?: number;
  url?: string;
  text?: string;
  sha256?: string;
};

export type StaleEvaluation = { nodeId: string; label: string; detail: string };

const encoder = new TextEncoder();

export async function sha256Text(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeUrl(url: string) {
  return url.replaceAll("\\", "/");
}

// ACT: 只哈希工作区内相对路径；HTTP、data: 等远程地址无法由服务端读取，保留 URL 比较作为回退。
function isWorkspacePath(path: string) {
  return !!path && !/^[a-z][a-z\d+.-]*:/i.test(path) && !path.startsWith("/") && !path.startsWith("\\");
}

function canonicalInputs(inputs: ProvenanceInput[]) {
  return [...inputs]
    .map(input => ({
      nodeId: input.nodeId,
      handle: input.handle,
      kind: input.kind,
      version: input.version,
      url: input.url,
      sha256: input.sha256,
    }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

export async function hashProvenance(inputs: ProvenanceInput[]) {
  return sha256Text(JSON.stringify(canonicalInputs(inputs)));
}

function readOutput(node: Node<NodeData>, handle: NodeHandle) {
  return node.data?.outputs?.[handle.id];
}

/**
 * 记录本次生成实际消费的上游内容。
 * ACT: 媒体内容由服务端按工作区文件字节计算 SHA256；文本按实际注入模型的 trim 后字符串计算，二者都绑定到产物版本。
 */
export async function captureProvenance(
  sources: ReadonlyArray<ProvenanceSource>,
  files?: Pick<WorkspaceFiles, "hash">,
): Promise<CapturedProvenance | undefined> {
  const inputs: ProvenanceInput[] = [];
  const mediaPaths = new Set<string>();
  const textInputs: Array<{ index: number; text: string }> = [];

  for (const { node, handle } of sources) {
    const output = readOutput(node, handle);
    if (!output) continue;
    const value = output.value;
    if (typeof value === "string") {
      const text = value.trim();
      // 生成节点会把空白文本视为未注入，空文本不参与哈希。
      if (!text) continue;
      const index = inputs.length;
      inputs.push({ nodeId: node.id, handle: handle.id, kind: "text", url: "", sha256: "" });
      textInputs.push({ index, text });
      continue;
    }
    if (!value || typeof value !== "object" || !("url" in value) || typeof value.url !== "string" || !value.url.trim()) continue;
    const url = value.url;
    // ACT: 同一路径可能因资产原地修订存在多个版本，必须取当前 active 版本；
    // 仅在没有台账时回退到最后一个同 URL 版本，不能取数组首个（旧版本）。
    const active = activeVersion(node.data?.versions);
    const matched = active && normalizeUrl(active.media.url) === normalizeUrl(url)
      ? active
      : [...(node.data?.versions ?? [])].reverse().find(entry => normalizeUrl(entry.media.url) === normalizeUrl(url));
    const version = matched?.version ?? activeVersion(node.data?.versions)?.version;
    inputs.push({ nodeId: node.id, handle: handle.id, kind: "media", ...(version !== undefined ? { version } : {}), url, sha256: "" });
    if (isWorkspacePath(url)) mediaPaths.add(url);
  }

  if (!inputs.length) return undefined;
  // ACT: 哈希失败不阻断已完成的生成；缺少 sha256 的输入在 UI 侧回退到版本号/URL 比较。
  const hashes = files?.hash && mediaPaths.size
    ? await files.hash([...mediaPaths]).catch((error) => {
      console.warn("参考资产哈希失败，回退到版本号比较：", error);
      return {} as Record<string, string>;
    })
    : {};
  await Promise.all(textInputs.map(async item => {
    try { inputs[item.index]!.sha256 = await sha256Text(item.text); }
    catch (error) { console.warn("注入文本哈希失败，回退到无文本校验：", error); }
  }));
  for (const input of inputs) if (input.kind === "media" && input.url) {
    const hash = hashes[input.url];
    if (hash) input.sha256 = hash;
  }
  return { provenance: { inputs }, inputsHash: await hashProvenance(inputs) };
}

export type ProvenanceSubmission<T> = {
  captured?: CapturedProvenance;
  result: T;
};

/**
 * 在发起供应商调用前同步固定本次实际消费的上游内容，并在提交前完成内容哈希，再执行提交。
 * 供应商返回后只能使用这里带出的快照写入产物版本；生成期间上游切换版本不会改变它。
 */
export async function submitWithProvenance<T>(
  sources: ReadonlyArray<ProvenanceSource>,
  files: Pick<WorkspaceFiles, "hash"> | undefined,
  submit: () => Promise<T>,
): Promise<ProvenanceSubmission<T>> {
  // ACT: captureProvenance 在首个 await 前同步读取源节点输出与版本；哈希也在提交前完成，不在返回后重读当前文件。
  const captured = await captureProvenance(sources, files).catch((error) => {
    console.warn("记录输入哈希失败：", error);
    return undefined;
  });
  return { captured, result: await submit() };
}

/** 纯函数判定单个输入是否过期；UI 只负责提供当前内容及其哈希。 */
export function evaluateProvenance(input: ProvenanceInput, current: ProvenanceCurrent): StaleEvaluation | undefined {
  const label = current.label?.trim() || input.nodeId;
  if (!current.exists) return { nodeId: input.nodeId, label, detail: "来源已删除" };
  const kind = input.kind ?? (typeof current.text === "string" ? "text" : "media");
  if (kind === "text") {
    if (typeof current.text !== "string") return undefined;
    // 没有历史哈希的旧画布不回填，避免把未知状态误判为过期。
    if (!input.sha256 || !current.sha256) return undefined;
    return input.sha256 === current.sha256 ? undefined : { nodeId: input.nodeId, label, detail: "文本已更新" };
  }
  if (!current.url) return input.url ? { nodeId: input.nodeId, label, detail: "内容已不可用" } : undefined;
  if (input.sha256 && current.sha256) {
    return input.sha256 === current.sha256 ? undefined : { nodeId: input.nodeId, label, detail: "内容已更新" };
  }
  if (input.version !== undefined && current.version !== undefined && input.version !== current.version) {
    return { nodeId: input.nodeId, label, detail: `v${input.version} → v${current.version}` };
  }
  return normalizeUrl(input.url) === normalizeUrl(current.url) ? undefined : { nodeId: input.nodeId, label, detail: "内容已更新" };
}
