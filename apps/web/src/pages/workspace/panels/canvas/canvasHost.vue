<template>
  <div class="canvasHost">
    <canvasPanel
      v-for="entry in entries"
      v-model:selectedTool="selectedTool"
      :key="entry.key"
      :ref="value => setInstance(entry.key, value)"
      class="canvasRuntime"
      :class="{ backgroundCanvas: entry.key !== activeKey }"
      :aria-hidden="entry.key !== activeKey"
      :inert="entry.key !== activeKey"
      :runtimeKey="entry.key"
      :initialCanvasId="entry.fileName"
      :active="active && entry.key === activeKey"
      :settingsVisible="settingsVisible"
      :activateCanvas="activateCanvas"
      :resolveCanvasContext="resolveCanvasContext"
      :flushCanvases="flushSave" />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, provide, shallowReactive, shallowRef, ref, watch, type ComponentPublicInstance } from "vue";
import { ElMessage } from "element-plus";
import type { CanvasContext } from "@easyvideogen/tool-canvas/runtime";
import { waitForControlValue } from "@/lib/mcpControl";
import { rememberCanvasRename } from "@/lib/agentControl";
import canvasPanel from "./index.vue";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { useWorkspaceStore } from "@/stores/workspace";
import type { NodeDocumentState } from "@easyvideogen/nodes-scaffold/nodeDocument";
import { copyCanvasFiles, findRemainingCanvas, readCanvasFiles, type DocumentNode, type DocumentNodeOptions } from "./canvasFiles";
import { readCanvas } from "./canvasMigration";
import { archiveCanvasTimelineEntries, moveCanvasTimelineEntries } from "../timeline/timelineProject";

const props = withDefaults(defineProps<{ active?: boolean; settingsVisible?: boolean; flushTimeline?: () => Promise<void> }>(), { active: true, settingsVisible: false });
const selectedTool = defineModel<"move" | "hand">("selectedTool", { default: "move" });
type CanvasInstance = InstanceType<typeof canvasPanel>;
const workspaceStore = useWorkspaceStore();
const entries = shallowRef<{ key: string; fileName?: string }[]>([{ key: crypto.randomUUID() }]);
const activeKey = ref(entries.value[0]!.key);
const instances = shallowReactive(new Map<string, CanvasInstance>());
const activeInstance = computed(() => instances.get(activeKey.value));
const canvasId = computed(() => activeInstance.value?.canvasId ?? "");
const canvasReady = computed(() => activeInstance.value?.canvasReady ?? false);
const canvasListReady = computed(() => activeInstance.value?.canvasListReady ?? false);
const lifetime = new AbortController();
const canvases = shallowRef<{ id: string; name: string }[]>([]);
let fileActionBusy = false;
provide("canvasList", canvases);
provide("canvasFolders", shallowRef([]));
provide("canvasLoadedDirectories", shallowRef<string[]>([]));
provide("canvasAssetNodes", (id: string) => [...instances.values()].find(panel => panel.canvasId === id)?.getRetainedNodes() ?? []);
// ACT: 只记录真正处于前台的画布，后台面板（跨画布文档、文件操作）不覆盖“上次使用”。
watch([canvasId, () => workspaceStore.project?.directory], ([id, directory]) => {
  if (id && directory && canvases.value.some(canvas => canvas.id === id)) workspaceStore.rememberCanvas(directory, id);
});
watch(canvases, (current, previous) => {
  const removed = new Set(previous.filter(canvas => !current.includes(canvas)).map(canvas => canvas.id));
  if (!removed.size) return;
  entries.value = entries.value.filter(entry => {
    const panel = instances.get(entry.key);
    if (!removed.has(panel?.canvasId || entry.fileName || "")) return true;
    // 卸载会刷新待保存内容，删除文件后必须先取消，避免重新创建 JSON。
    panel?.cancelSave();
    return false;
  });
  if (!entries.value.some(entry => entry.key === activeKey.value)) activeKey.value = entries.value[0]?.key ?? "";
}, { flush: "sync" });
onScopeDispose(() => lifetime.abort(new Error("工作区已关闭")));

function setInstance(key: string, value: Element | ComponentPublicInstance | null) {
  if (value) instances.set(key, value as CanvasInstance);
  else instances.delete(key);
}

// ACT: 画布文件改名/移动后同步所有 Agent 会话的固定绑定；失败只告警，不回滚已完成的文件改名。
async function syncAgentCanvasRename(directory: string, previous: string, target: string) {
  try {
    const response = await fetch("/api/agent/canvasRename", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify({ directory, previous, target }),
      signal: AbortSignal.timeout(15000),
    });
    const result = await response.json().catch(() => null) as { code?: number; message?: string } | null;
    if (!response.ok || result?.code !== 200) throw new Error(result?.message || "会话画布绑定同步失败");
  } catch (error) {
    ElMessage.warning(`画布已重命名，但 Agent 会话绑定同步失败：${error instanceof Error ? error.message : String(error)}。请重新打开相关会话或恢复画布路径。`);
  }
}

function canonicalCanvasPath(path: string) {
  path = relativePath(path);
  if (!/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(workspaceStore.project?.directory ?? "")) return path;
  const paths = [...entries.value.map(entry => instances.get(entry.key)?.canvasId || entry.fileName), ...canvases.value.map(canvas => canvas.id)];
  return paths.find(candidate => candidate?.replaceAll("\\", "/").toLowerCase() === path.toLowerCase()) ?? path;
}

async function ensureCanvas(fileName: string, signal?: AbortSignal, activate = false) {
  const callSignal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(120000), ...(signal ? [signal] : [])]);
  callSignal.throwIfAborted();
  fileName = relativePath(fileName);
  if (!canvases.value.length && entries.value.some(entry => entry.fileName === undefined)) {
    await waitForControlValue(() => activeInstance.value?.canvasListReady || activeInstance.value?.loadError || undefined, callSignal);
  }
  fileName = canonicalCanvasPath(fileName);
  if (!canvases.value.some(canvas => canvas.id === fileName)) {
    const directory = workspaceStore.project?.directory;
    if (!directory) throw new Error("请先选择工作目录");
    const data = await useWorkspaceFiles(directory).readJson<unknown>(fileName);
    checkDirectory(directory);
    callSignal.throwIfAborted();
    readCanvas(data);
    fileName = canonicalCanvasPath(fileName);
    if (!canvases.value.some(canvas => canvas.id === fileName)) canvases.value = [...canvases.value, { id: fileName, name: canvasName(fileName) }];
  }
  const previousKey = activeKey.value;
  let entry = entries.value.find(item => instances.get(item.key)?.canvasId === fileName || (!instances.get(item.key)?.canvasId && item.fileName === fileName));
  if (!entry) {
    // ACT: 已打开的画布保留至退出工作区，避免卸载后台节点任务；大量画布时可按任务引用回收空闲实例。
    entry = { key: crypto.randomUUID(), fileName };
    entries.value = [...entries.value, entry];
  }
  if (activate) activeKey.value = entry.key;
  const key = entry.key;
  try {
    const panel = await waitForControlValue(() => {
      const instance = instances.get(key);
      return instance?.canvasReady || instance?.loadError ? instance : undefined;
    }, callSignal);
    if (panel.loadError) throw new Error(panel.loadError);
    return panel;
  } catch (error) {
    if (activate && activeKey.value === key) activeKey.value = previousKey;
    if (!instances.get(key)?.canvasId) entries.value = entries.value.filter(item => item.key !== key);
    throw error;
  }
}

async function activateCanvas(fileName: string, signal?: AbortSignal) {
  if (fileActionBusy) throw new Error("工作区文件正在操作，请稍后重试");
  // ACT: 时间轴保存失败时阻止画布切换，避免旧画布未保存修改被新画布替换。
  await props.flushTimeline?.();
  // ACT: 切换画布前等待旧面板完成 flush，避免防抖中的修改在切换后丢失或写到新路径。
  await activeInstance.value?.flushSave();
  await ensureCanvas(fileName, signal, true);
}

async function focusDocumentNode(directory: string, canvasPath: string, nodeId: string) {
  if (fileActionBusy) throw new Error("工作区文件正在操作，请稍后重试");
  checkDirectory(directory);
  const panel = await ensureCanvas(canvasPath, undefined, true);
  checkDirectory(directory);
  await nextTick();
  const node = panel.findMentionNode(nodeId);
  if (!node) throw new Error("节点已删除，请刷新文件树");
  if (node.hidden) throw new Error("节点已隐藏，无法在画布上聚焦");
  const context = panel.getCanvasContext();
  if (!context) throw new Error("画布尚未就绪");
  await context.call({ name: "selectNodes", args: { nodeIds: [nodeId] } }, lifetime.signal);
  const result = await context.call({ name: "fitCanvas", args: { nodeIds: [nodeId] } }, lifetime.signal) as { fitted: boolean };
  checkDirectory(directory);
  if (!result.fitted) throw new Error("节点尚未完成尺寸测量，请稍后重试");
}

async function mountDocumentNode(directory: string, canvasPath: string, nodeId: string, target: HTMLElement) {
  if (fileActionBusy) throw new Error("工作区文件正在操作，请稍后重试");
  if (!directory || workspaceStore.project?.directory !== directory) throw new Error("工作目录已切换，请重新打开节点");
  const panel = await ensureCanvas(canvasPath);
  if (workspaceStore.project?.directory !== directory) throw new Error("工作目录已切换，请重新打开节点");
  return panel.mountDocumentNode(directory, panel.canvasId, nodeId, target);
}

async function observeDocumentNode(directory: string, canvasPath: string, nodeId: string, onState: (state: NodeDocumentState) => void) {
  if (fileActionBusy) throw new Error("工作区文件正在操作，请稍后重试");
  checkDirectory(directory);
  const panel = await ensureCanvas(canvasPath);
  checkDirectory(directory);
  return panel.observeDocumentNode(directory, panel.canvasId, nodeId, onState);
}

async function resolveDocumentNodeFile(directory: string, path: string) {
  checkDirectory(directory);
  path = relativePath(path);
  if (!/^assets\/[^/]+\/content\.md$/i.test(path)) return;
  const caseFold = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(directory);
  const identity = (value: string) => caseFold ? value.replaceAll("\\", "/").toLowerCase() : value.replaceAll("\\", "/");
  const matches: { canvasPath: string; nodeId: string; label: string }[] = [];
  const sources = await readDocumentCanvases(directory);
  for (const source of sources.values()) for (const node of source.nodes) {
    if (node.type !== "remote-textNode") continue;
    const textPath = node.data?.textPath ?? `assets/${node.id}/content.md`;
    if (typeof textPath === "string" && identity(textPath) === identity(path)) matches.push({ canvasPath: source.path, nodeId: node.id, label: node.data?.label || node.id });
  }
  if (matches.length > 1) throw new Error("多个画布共用此节点正文，请先创建独立画布副本，再从对应节点编辑");
  return matches[0];
}

async function readDocumentCanvases(directory: string, options: DocumentNodeOptions = {}) {
  checkDirectory(directory);
  const signal = AbortSignal.any([lifetime.signal, ...(options.signal ? [options.signal] : [])]);
  signal.throwIfAborted();
  const windowsPath = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(directory);
  const identity = (path: string) => windowsPath ? path.replaceAll("\\", "/").toLowerCase() : path.replaceAll("\\", "/");
  const path = options.canvasPath ? relativePath(options.canvasPath) : "";
  const live = [...instances.values()].filter(panel => panel.canvasId && (!path || identity(panel.canvasId) === identity(path)));
  // 已加载画布直接取实时节点；展开单个 JSON 不再扫描其余画布和素材目录。
  if (path && live.length) return new Map(live.map(panel => [identity(panel.canvasId), { path: panel.canvasId, nodes: panel.getMentionNodes() }]));
  const stored = await readCanvasFiles(useWorkspaceFiles(directory), path, { signal, onError: options.onError });
  checkDirectory(directory);
  signal.throwIfAborted();
  const sources = new Map(stored.map(canvas => [identity(canvas.id), { path: canvas.id, nodes: canvas.data.nodes }]));
  for (const panel of live) sources.set(identity(panel.canvasId), { path: panel.canvasId, nodes: panel.getMentionNodes() });
  return sources;
}

async function readDocumentNodes(directory: string, options: DocumentNodeOptions = {}): Promise<DocumentNode[]> {
  const sources = await readDocumentCanvases(directory, options);
  return [...sources.values()].flatMap(source => source.nodes.filter(node => options.includeGroups || node.type !== "canvasGroup").map(node => ({
    canvasPath: source.path, nodeId: node.id, nodeType: node.type, parentNode: node.parentNode,
    label: typeof node.data?.label === "string" && node.data.label.trim() ? node.data.label : node.id,
  })));
}

function resolveCanvasContext(fileName: string): CanvasContext | undefined {
  fileName = canonicalCanvasPath(fileName);
  // ACT: 节点列表和节点脚本未加载完成时不返回半就绪上下文；调用方用 ensureCanvas 等待。
  const instance = [...instances.values()].find(item => item.canvasId === fileName);
  return instance?.canvasReady ? instance.getCanvasContext() : undefined;
}

function getCanvasContext() {
  return activeInstance.value?.getCanvasContext();
}

async function flushSave(action?: () => Promise<void>) {
  const panels = entries.value.map(entry => instances.get(entry.key)).filter((panel): panel is CanvasInstance => !!panel);
  if (!action) {
    await Promise.all(panels.map(panel => panel.flushSave()));
    return;
  }
  // 重命名文件期间暂停所有实例自动保存，目标实例同步新路径后再恢复。
  const run = (index: number): Promise<void> => index < panels.length ? panels[index]!.flushSave(() => run(index + 1)) : action();
  await run(0);
}

function relativePath(path: string) {
  const parts = path.replaceAll("\\", "/").split("/").filter(part => part && part !== ".");
  if (!parts.length || path.startsWith("/") || path.startsWith("\\") || /^[a-z][a-z\d+.-]*:/i.test(path) || parts.includes("..")) throw new Error("请选择工作区内的文件或目录");
  return parts.join("/");
}

function containsPath(parent: string, path: string) { return path === parent || path.startsWith(`${parent}/`); }
function canvasName(path: string) { return path.split("/").at(-1)!.replace(/\.json$/i, ""); }
function checkDirectory(directory: string) {
  lifetime.signal.throwIfAborted();
  if (!directory || workspaceStore.project?.directory !== directory) throw new Error("工作目录已切换，本次文件操作已停止");
}

function checkNodeResources(path: string) {
  const requested = path.toLowerCase();
  for (const panel of instances.values()) {
    for (const node of panel.getRetainedNodes()) {
      const data = node.data as { textPath?: unknown; outputs?: Record<string, { value?: unknown } | undefined> } | undefined;
      const references: unknown[] = [`assets/${node.id}`, data?.textPath];
      for (const output of Object.values(data?.outputs ?? {})) {
        if (output?.value && typeof output.value === "object" && "url" in output.value) references.push(output.value.url);
      }
      for (const reference of references) {
        if (typeof reference !== "string" || !reference || /^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(reference)) continue;
        const resource = reference.replaceAll("\\", "/").split("/").filter(part => part && part !== ".").join("/").toLowerCase();
        // ACT: 包含撤销历史，并保守合并大小写；节点资源仍被运行时持有时拒绝移动，避免后台生成写回旧路径。
        if (containsPath(requested, resource) || containsPath(resource, requested)) throw new Error(`“${path}”仍被画布“${panel.canvasId}”中的节点使用，无法重命名或移动`);
      }
    }
  }
}

async function performFileAction(directory: string, action: "copy" | "rename" | "move" | "mkdir" | "delete", path: string, target?: string, nodeId?: string) {
  checkDirectory(directory);
  if (fileActionBusy) throw new Error("工作区文件正在操作，请稍后重试");
  path = relativePath(path);
  if (!["copy", "rename", "move", "mkdir", "delete"].includes(action)) throw new Error("不支持的文件操作");
  if (nodeId && action !== "delete") throw new Error("此操作不支持画布节点");
  if (action !== "delete" && action !== "mkdir") {
    if (!target) throw new Error("请提供目标文件名");
    target = relativePath(target);
    if (target === path) return;
  }
  if (target) target = relativePath(target);
  fileActionBusy = true;
  try {
    if (nodeId) {
      const panel = await ensureCanvas(path);
      checkDirectory(directory);
      if (panel.readOnly) throw new Error("高版本画布已只读打开，不能删除节点");
      const context = panel.getCanvasContext();
      if (!context) throw new Error("画布尚未就绪");
      await context.call({ name: "deleteNodes", args: { nodeIds: [nodeId] } }, lifetime.signal);
      checkDirectory(directory);
      return;
    }
    if (action === "rename" || action === "move") checkNodeResources(path);
    const files = useWorkspaceFiles(directory);
    const deletingPanels = new Set<CanvasInstance>();
    if (action === "delete") {
      const stored = await readCanvasFiles(files, path);
      checkDirectory(directory);
      if (stored.some(canvas => canvas.readOnly)) throw new Error("高版本画布已只读打开，不能删除");
      if (stored.length) {
        const replacement = await findRemainingCanvas(files, path, lifetime.signal);
        checkDirectory(directory);
        if (!replacement) throw new Error("项目里需要保留至少一个画布。你可以先新建一个，再删除这个画布。");
        if (!canvases.value.some(canvas => canvas.id === replacement.id)) canvases.value = [...canvases.value, replacement];
      }
      for (const canvas of stored) {
        deletingPanels.add(await ensureCanvas(canvas.id));
        checkDirectory(directory);
      }
      for (const panel of instances.values()) if (panel.canvasId && containsPath(path, panel.canvasId)) deletingPanels.add(panel);
    }
    const removed = action === "delete" ? canvases.value.filter(canvas => containsPath(path, canvas.id)) : [];
    if (removed.length) {
      const replacement = canvases.value.find(canvas => !removed.includes(canvas));
      if (replacement && !entries.value.some(entry => {
        const id = instances.get(entry.key)?.canvasId;
        return id && !containsPath(path, id);
      })) await ensureCanvas(replacement.id);
    }
    await flushSave(async () => {
      checkDirectory(directory);
      if (action === "rename" || action === "move") checkNodeResources(path);
      const affected = canvases.value.filter(canvas => containsPath(path, canvas.id));
      if (action === "mkdir") {
        await files.mkdir(path);
      } else if (action === "copy") {
        const copies = await copyCanvasFiles(files, path, target!);
        checkDirectory(directory);
        if (copies.length) canvases.value = [...canvases.value, ...copies];
      } else if (action === "rename" || action === "move") {
        await files.rename(path, target!);
        checkDirectory(directory);
        try {
          await moveCanvasTimelineEntries(files, affected.map(canvas => ({
            from: canvas.id,
            to: `${target}${canvas.id.slice(path.length)}`,
          })));
        } catch (error) {
          console.warn("[画布] 时间轴归属同步失败，旧条目保持未归属", error);
          ElMessage.warning("画布已重命名，但时间轴归属同步失败；旧时间轴仍保留在 timeline/canvases.json，当前不会自动恢复，请先保留工作区文件。");
        }
        for (const canvas of affected) {
          const previous = canvas.id;
          const id = `${target}${previous.slice(path.length)}`;
          Object.assign(canvas, { id, name: canvasName(id) });
          rememberCanvasRename(previous, id);
          await syncAgentCanvasRename(directory, previous, id);
          for (const panel of instances.values()) panel.syncCanvasPath(previous, id);
        }
        for (const entry of entries.value) {
          if (entry.fileName && containsPath(path, entry.fileName)) entry.fileName = `${target}${entry.fileName.slice(path.length)}`;
        }
        canvases.value = [...canvases.value];
      } else {
        for (const panel of deletingPanels) {
          await panel.prepareCanvasDelete();
          checkDirectory(directory);
        }
        await files.remove(path, true);
        checkDirectory(directory);
        try {
          await archiveCanvasTimelineEntries(files, affected.map(canvas => canvas.id));
        } catch (error) {
          console.warn("[画布] 时间轴归档失败，旧条目保持未归属", error);
          ElMessage.warning("画布已删除，但时间轴归档失败；旧时间轴仍保留在 timeline/canvases.json，当前不会自动恢复，请先保留工作区文件。");
        }
        // 共享列表移除会同步取消匹配实例的保存；只删除所选路径，不连带清理画布的素材。
        canvases.value = canvases.value.filter(canvas => !affected.includes(canvas));
        await nextTick();
      }
    });
  } finally { fileActionBusy = false; }
}

async function readDocumentNode(...args: Parameters<CanvasInstance["readDocumentNode"]>) {
  if (fileActionBusy) throw new Error("工作区文件正在操作，请稍后重试");
  checkDirectory(args[0]);
  const instance = await ensureCanvas(args[1]);
  checkDirectory(args[0]);
  args[1] = instance.canvasId;
  return instance.readDocumentNode(...args);
}

async function saveDocumentNode(...args: Parameters<CanvasInstance["saveDocumentNode"]>) {
  if (fileActionBusy) throw new Error("工作区文件正在操作，请稍后重试");
  checkDirectory(args[0]);
  const instance = await ensureCanvas(args[1]);
  checkDirectory(args[0]);
  args[1] = instance.canvasId;
  return instance.saveDocumentNode(...args);
}

function cancelSave() {
  for (const panel of instances.values()) panel.cancelSave();
}

defineExpose({ canvasId, canvasReady, canvasListReady, getCanvasContext, resolveCanvasContext, ensureCanvas, readDocumentNode, readDocumentNodes, focusDocumentNode, saveDocumentNode, mountDocumentNode, observeDocumentNode, resolveDocumentNodeFile, performFileAction, flushSave, cancelSave,
  addNodeAtPointer: () => activeInstance.value?.addNodeAtPointer(),
  openNodeSearch: () => activeInstance.value?.openNodeSearch(),
  exportCanvasWorkflow: () => activeInstance.value?.exportCanvasWorkflow(),
  get saveBusy() { return fileActionBusy || [...instances.values()].some(panel => panel.saveBusy); },
});
</script>

<style scoped lang="scss">
.canvasHost {
  position: relative;
  width: 100%;
  height: 100%;

  .canvasRuntime {
    position: absolute;
    inset: 0;

    &.backgroundCanvas {
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
    }
  }
}
</style>
