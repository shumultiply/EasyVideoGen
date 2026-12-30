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
import { ElMessage, ElMessageBox } from "element-plus";
import type { CanvasContext } from "@easyvideogen/tool-canvas/runtime";
import { waitForControlValue } from "@/lib/mcpControl";
import { rememberCanvasRename } from "@/lib/agentControl";
import canvasPanel from "./index.vue";
import useWorkspaceFiles, { type WorkspaceWriteAuthority } from "@/lib/workspaceFiles";
import { migrateCanvasReadRevisions, noteCanvasDocumentRevision, noteCanvasReadRevision, rememberCanvasWriteRevision, takeCanvasWriteRevision } from "./useCanvasTools";
import { useWorkspaceStore } from "@/stores/workspace";
import type { NodeDocumentState } from "@easyvideogen/nodes-scaffold/nodeDocument";
import { copyCanvasFiles, findRemainingCanvas, readCanvasFiles, type DocumentNode, type DocumentNodeOptions } from "./canvasFiles";
import { readCanvas } from "./canvasMigration";
import { archiveCanvasTimelineEntries, moveCanvasTimelineEntries } from "../timeline/timelineProject";
import type { MediaTaskRecoveryNodeState } from "@/lib/mediaTaskRecovery";

const props = withDefaults(defineProps<{ active?: boolean; settingsVisible?: boolean; flushTimeline?: () => Promise<void> }>(), { active: true, settingsVisible: false });
const selectedTool = defineModel<"move" | "hand">("selectedTool", { default: "move" });
type CanvasInstance = InstanceType<typeof canvasPanel>;
const workspaceStore = useWorkspaceStore();
const entries = shallowRef<{ key: string; fileName?: string }[]>([{ key: crypto.randomUUID() }]);
const activeKey = ref(entries.value[0]!.key);
const instances = shallowReactive(new Map<string, CanvasInstance>());
const recoveryStateCache = new Map<string, { signature: string; state: { taskIds: string[]; nodes: MediaTaskRecoveryNodeState[] } }>();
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

type CanvasPathMapping = { from: string; to: string };

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

// ACT: 预检只读；绑定同步写会话文件。二者都必须成功后才能更新本地缓存，失败由调用方整体回滚。
// ACT: sessionFile 让预检和绑定同步都只排除调用方自己；Agent 正在改自己绑定的画布时仍持有会话锁。
async function requestCanvasRename(directory: string, previous: string, target: string, precheck: boolean, authority?: WorkspaceWriteAuthority, rollback = false) {
  const response = await fetch(`/api/agent/${precheck ? "canvasRenamePrecheck" : "canvasRename"}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
    body: JSON.stringify({ directory, previous, target, ...(authority?.sessionFile ? { sessionFile: authority.sessionFile, opId: authority.opId, executorGeneration: authority.executorGeneration, ...(rollback ? { rollback } : {}) } : {}) }),
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json().catch(() => null) as { code?: number; message?: string } | null;
  if (!response.ok || result?.code !== 200) throw Object.assign(new Error(result?.message || (precheck ? "画布改名预检未通过" : "会话画布绑定同步失败")), { status: response.status });
}

// ACT: 文件改名后任一步失败都恢复原状：文件改回原名、时间轴条目迁回、已同步的会话绑定反向迁回；本地缓存与别名不动。
async function rollbackCanvasRename(files: ReturnType<typeof useWorkspaceFiles>, directory: string, path: string, target: string, mappings: CanvasPathMapping[], timelineMoved: boolean, synced: CanvasPathMapping[], authority?: WorkspaceWriteAuthority) {
  try {
    await files.rename(target, path);
  } catch (error) {
    console.error(`画布改名回滚失败（${path} → ${target}）：${errorMessage(error)}`);
    ElMessage.warning(`画布已改名为「${target}」，但自动回滚失败；已保留现场，请刷新工作区后重试。`);
    return false;
  }
  // ACT: 回滚把磁盘路径迁回后，读版本登记键同步迁回；补偿写仍不带桥接身份。
  for (const mapping of mappings) migrateCanvasReadRevisions(mapping.to, mapping.from);
  if (timelineMoved) {
    try { await moveCanvasTimelineEntries(files, mappings.map(mapping => ({ from: mapping.to, to: mapping.from }))); }
    catch (error) { ElMessage.warning(`时间轴归属未能随回滚迁回：${errorMessage(error)}`); }
  }
  for (const mapping of synced) {
    try { await requestCanvasRename(directory, mapping.to, mapping.from, false, authority, true); }
    catch (error) { ElMessage.warning(`Agent 会话画布绑定未能随回滚迁回：${errorMessage(error)}`); }
  }
  return true;
}

// ACT: 服务端确认绑定已迁移后才更新本地画布、条目、别名和面板保存路径，避免 UI 先于持久绑定变化。
function applyCanvasRename(path: string, target: string, affected: { id: string; name: string }[]) {
  for (const canvas of affected) {
    const previous = canvas.id;
    const id = `${target}${previous.slice(path.length)}`;
    Object.assign(canvas, { id, name: canvasName(id) });
    rememberCanvasRename(previous, id, workspaceStore.project?.directory);
    for (const panel of instances.values()) panel.syncCanvasPath(previous, id);
  }
  for (const entry of entries.value) {
    if (entry.fileName && containsPath(path, entry.fileName)) entry.fileName = `${target}${entry.fileName.slice(path.length)}`;
  }
  canvases.value = [...canvases.value];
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
    // ACT: 读取快照同时取回字节 revision 并登记文档快照，读调用回执不再另读一次文件。
    const snapshot = await useWorkspaceFiles(directory).readTextSnapshot(fileName);
    checkDirectory(directory);
    callSignal.throwIfAborted();
    const data = JSON.parse(snapshot.text);
    noteCanvasReadRevision(fileName, snapshot.revision);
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

/** 画布列表真实 revision 与已加载面板版本共同构成恢复状态缓存键；只有变化时才重读画布。 */
function recoveryStateSignature() {
  const listed = [...canvases.value].map(canvas => `${canvas.id}\u0000${(canvas as { revision?: string }).revision ?? ""}`).sort().join("\u0001");
  const live = [...instances.values()].map(panel => `${panel.canvasId ?? ""}\u0000${panel.getRecoveryRevision?.() ?? ""}`).sort().join("\u0001");
  return `${listed}\u0002${live}`;
}

/** 读取所有画布真实节点版本里的任务身份与节点类型，按画布+版本缓存，轮询时复用上次结果。 */
async function readAppliedMediaTaskState(directory: string): Promise<{ taskIds: string[]; nodes: MediaTaskRecoveryNodeState[] }> {
  const signature = `${directory}\u0000${recoveryStateSignature()}`;
  const cached = recoveryStateCache.get(directory);
  if (cached && cached.signature === signature) return cached.state;
  const sources = await readDocumentCanvases(directory);
  const ids = new Set<string>();
  const nodes: MediaTaskRecoveryNodeState[] = [];
  for (const source of sources.values()) {
    for (const node of source.nodes) {
      const data = (node as { data?: { versions?: unknown; outputs?: Record<string, { value?: { url?: unknown } }> } }).data;
      const versions = data?.versions;
      const paths: string[] = [];
      const taskIds = new Set<string>();
      let maxVersion = 0;
      let activePath: string | undefined;
      if (Array.isArray(versions)) {
        for (const version of versions) {
          if (!version || typeof version !== "object") continue;
          const saved = version as { version?: unknown; state?: unknown; params?: Record<string, unknown>; media?: { url?: unknown } };
          if (typeof saved.version === "number" && Number.isSafeInteger(saved.version)) maxVersion = Math.max(maxVersion, saved.version);
          if (typeof saved.media?.url === "string" && saved.media.url) paths.push(saved.media.url);
          if (saved.state === "active" && typeof saved.media?.url === "string" && saved.media.url) activePath = saved.media.url;
          for (const key of ["taskId", "recoveryTaskId"] as const) {
            if (typeof saved.params?.[key] === "string" && saved.params[key]) {
              ids.add(saved.params[key] as string);
              taskIds.add(saved.params[key] as string);
            }
          }
        }
      }
      if (!activePath) {
        activePath = Object.values(data?.outputs ?? {}).map(output => output?.value?.url).find((value): value is string => typeof value === "string" && Boolean(value));
      }
      if (typeof node.id === "string" && typeof node.type === "string") {
        nodes.push({
          nodeId: node.id, nodeType: node.type, canvasPath: source.path, paths,
          taskIds: [...taskIds], maxVersion,
          ...(activePath ? { outputPath: activePath } : {}),
        });
      }
    }
  }
  const state = { taskIds: [...ids], nodes };
  recoveryStateCache.set(directory, { signature, state });
  return state;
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
  // ACT: 桥写被拒绝/结果不明时，删除/改名/移动等文件动作先提示并受控重载被阻断画布；用户确认前不覆盖未核对内容。
  const blocked = panels.filter(panel => panel.writeBlocked);
  if (blocked.length) {
    let confirmed = false;
    try {
      await ElMessageBox.confirm(
        "有画布保存被服务端拒绝或结果不明，需要先重新载入核对；未核对的内存修改会被丢弃，重新载入后将继续本次文件操作。",
        "先重新载入画布",
        { type: "warning", confirmButtonText: "重新载入并继续", cancelButtonText: "取消", closeOnClickModal: false },
      );
      confirmed = true;
    } catch {
      confirmed = false;
    }
    if (!confirmed) throw new Error("画布保存被服务端拒绝，已取消本次文件操作；请先重新载入画布核对后再试");
    for (const panel of blocked) {
      let reloaded = false;
      try {
        reloaded = await panel.reloadBlockedFromDisk();
      } catch (error) {
        console.warn("[画布] 文件操作前重新载入被阻断画布失败", error);
      }
      if (!reloaded) throw new Error("画布重新载入核对未完成，本次文件操作已取消；请重新载入画布后再试");
    }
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

async function performFileAction(directory: string, action: "copy" | "rename" | "move" | "mkdir" | "delete", path: string, target?: string, nodeId?: string, authority?: WorkspaceWriteAuthority) {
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
        // ACT: canvases 只含已加载画布；目录改名时必须从磁盘补全被移动目录下的全部画布，时间轴与绑定才不会漏同步。
        // 无法解析的画布文件不算有效画布，跳过并告警，不能因此阻止整目录改名。
        const stored = await readCanvasFiles(files, path, {
          signal: lifetime.signal,
          onError: (canvasPath, error) => console.warn(`[画布] 改名预检跳过无法读取的画布 ${canvasPath}`, error),
        });
        checkDirectory(directory);
        const mappings = [...new Set([...affected.map(canvas => canvas.id), ...stored.map(canvas => canvas.id)])]
          .map(id => ({ from: id, to: `${target}${id.slice(path.length)}` }));
        // ACT: 改文件前先只读预检（目标位置可用、无运行中会话占用绑定）；任一失败立即中止，磁盘与本地都不动。
        // 目录改名时逐个 previous 查各自的绑定会话，target 传目录目标根路径，目标存在性只需校验这一次。
        for (const mapping of mappings) {
          try {
            // ACT: Agent 改名时把调用方自己的会话文件带给预检，服务端据此排除“自己占用自己”的误拒绝。
            await requestCanvasRename(directory, mapping.from, target!, true, authority);
          } catch (error) {
            ElMessage.warning(errorMessage(error));
            throw error;
          }
        }
        let renamed = false;
        let timelineMoved = false;
        const synced: CanvasPathMapping[] = [];
        try {
          // ACT: 桥接身份只透给真正的文件改名；预检/时间轴迁移/绑定同步/回滚都是领域编排或补偿动作，不带身份。
          const revised = await files.renameSnapshot(path, target!, authority);
          renamed = true;
          // ACT: 路径键随改名迁移，读回执按新路径仍能取到同一份字节版本。
          for (const mapping of mappings) migrateCanvasReadRevisions(mapping.from, mapping.to);
          // ACT: 改名响应里的 revised 是本次写落点文件的版本；单文件改名时登记为文档版本供回执使用。
          if (typeof revised === "string" && revised) {
            rememberCanvasWriteRevision(authority?.opId, revised);
            if (mappings.length === 1) noteCanvasDocumentRevision(mappings[0]!.to, revised);
          }
          checkDirectory(directory);
          timelineMoved = await moveCanvasTimelineEntries(files, mappings);
          for (const mapping of mappings) {
            try {
              await requestCanvasRename(directory, mapping.from, mapping.to, false, authority);
              synced.push(mapping);
            } catch (error) {
              const status = (error as { status?: number })?.status;
              if (!status || status >= 500) synced.push(mapping);
              throw error;
            }
          }
        } catch (error) {
          if (renamed) {
            const rolledBack = await rollbackCanvasRename(files, directory, path, target!, mappings, timelineMoved, synced, authority);
            if (rolledBack) {
              // ACT: 改名已回滚，丢弃本次写 revision，回执不能据此宣称已执行。
              takeCanvasWriteRevision(authority?.opId);
              const message = `改名未完成，已回滚，请稍后重试（${errorMessage(error)}）`;
              ElMessage.warning("改名未完成，已回滚，请稍后重试。");
              throw new Error(message);
            }
            // ACT: 回滚失败时磁盘已是新路径，本地缓存必须跟着切到新路径，否则自动保存会在旧路径重新写出第二份画布。
            applyCanvasRename(path, target!, affected);
            console.error(`画布改名同步失败且无法回滚（${target}）：${errorMessage(error)}`);
            ElMessage.warning(`画布已改名为「${target}」，但后续同步未完成且无法自动回滚；已保留现场，请刷新工作区后重试。`);
          }
          throw error;
        }
        applyCanvasRename(path, target!, affected);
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

defineExpose({ canvasId, canvasReady, canvasListReady, getCanvasContext, resolveCanvasContext, ensureCanvas, readDocumentNode, readDocumentNodes, readAppliedMediaTaskState, focusDocumentNode, saveDocumentNode, mountDocumentNode, observeDocumentNode, resolveDocumentNodeFile, performFileAction, flushSave, cancelSave,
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
