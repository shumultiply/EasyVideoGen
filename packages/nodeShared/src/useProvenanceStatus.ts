import { computed, onScopeDispose, ref, watch } from "vue";
import { useNode, useVueFlow } from "@vue-flow/core";
import type { NodeData } from "@easyvideogen/nodes-scaffold/connection";
import type { ProvenanceInput } from "@easyvideogen/nodes-scaffold/lineage";
import { activeVersion } from "@easyvideogen/nodes-scaffold/versions";
import type { WorkspaceFiles } from "@easyvideogen/nodes-scaffold/workspaceFiles";
import { evaluateProvenance, sha256Text } from "@easyvideogen/nodes-scaffold/provenance";

export type StaleProvenanceInput = ProvenanceInput & {
  label: string;
  detail: string;
};

type CurrentSource = {
  exists: boolean;
  label?: string;
  version?: number;
  url?: string;
  text?: string;
  sha256?: string;
};

function outputUrl(nodeData: NodeData, handle: string | undefined) {
  const value = handle ? nodeData.outputs?.[handle]?.value : undefined;
  return value && typeof value === "object" && "url" in value && typeof value.url === "string" ? value.url : undefined;
}

function outputText(nodeData: NodeData, handle: string | undefined) {
  const output = handle ? nodeData.outputs?.[handle] : undefined;
  return output?.dataType === "STRING" && typeof output.value === "string" ? output.value : undefined;
}

// ACT: 新版本把输入哈希写进版本记录；旧画布没有版本哈希时退回 node.data.provenance 的版本号/URL 比较。
export function useProvenanceStatus(provider?: { getWorkspaceFiles(): WorkspaceFiles }) {
  const { node } = useNode<NodeData>();
  const { nodes } = useVueFlow();
  const staleInputs = ref<StaleProvenanceInput[]>([]);
  let revision = 0;

  const inputs = computed<ProvenanceInput[]>(() => {
    const active = activeVersion(node.data.versions);
    return active?.provenance?.inputs ?? node.data.provenance?.inputs ?? [];
  });

  const sourceSignature = computed(() => inputs.value.map(input => {
    const upstream = nodes.value.find(item => item.id === input.nodeId);
    if (!upstream) return [input.nodeId, input.sha256, "missing"];
    const data = upstream.data as NodeData;
    const active = activeVersion(data.versions);
    return [input.nodeId, input.handle, input.sha256, data.textReady, active?.version,
      active?.media.url, outputUrl(data, input.handle), outputText(data, input.handle)];
  }));

  async function refresh() {
    const token = ++revision;
    const snapshot = inputs.value;
    if (!snapshot.length) {
      staleInputs.value = [];
      return;
    }
    const current = snapshot.map(input => {
      const upstream = nodes.value.find(item => item.id === input.nodeId);
      if (!upstream) return { exists: false } as CurrentSource;
      const data = upstream.data as NodeData;
      const active = activeVersion(data.versions);
      // 文本节点重载期间输出是占位空串，不能据此判定过期。
      const text = data.textReady === false ? undefined : outputText(data, input.handle);
      return {
        exists: true,
        label: data.label,
        version: active?.version,
        url: outputUrl(data, input.handle) ?? active?.media.url,
        ...(text !== undefined ? { text } : {}),
      } as CurrentSource;
    });
    const mediaPaths = [...new Set(current.flatMap((item, index) => {
      const input = snapshot[index]!;
      return input.kind === "media" && input.sha256 && item.url && !/^[a-z][a-z\d+.-]*:/i.test(item.url) ? [item.url] : [];
    }))];
    let hashes: Record<string, string> = {};
    const files = provider?.getWorkspaceFiles();
    if (mediaPaths.length && files?.hash) {
      try { hashes = await files.hash(mediaPaths); }
      catch (error) { console.warn("参考资产哈希读取失败，回退到版本号比较：", error); }
    }
    const textHashes = await Promise.all(snapshot.map((input, index) => {
      const text = current[index]!.text;
      return input.kind === "text" && input.sha256 && typeof text === "string" ? sha256Text(text.trim()) : undefined;
    })).catch((error) => {
      console.warn("文本哈希计算失败，跳过文本过期判定：", error);
      return [] as Array<string | undefined>;
    });
    if (token !== revision) return;
    staleInputs.value = snapshot.flatMap((input, index) => {
      const source = current[index]!;
      if (source.url) source.sha256 = hashes[source.url] ?? source.sha256;
      const textHash = textHashes[index];
      if (textHash) source.sha256 = textHash;
      const stale = evaluateProvenance(input, source);
      return stale ? [{ ...input, ...stale }] : [];
    });
  }

  watch([inputs, sourceSignature], () => { void refresh(); }, { immediate: true, deep: true, flush: "sync" });

  if (typeof window !== "undefined") {
    // 外部工具直接改写磁盘时没有 Vue 响应；回到窗口时重新核对一次内容哈希。
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus", onFocus);
    onScopeDispose(() => window.removeEventListener("focus", onFocus));
  }

  const hasStaleInputs = computed(() => staleInputs.value.length > 0);
  return { staleInputs, hasStaleInputs };
}
