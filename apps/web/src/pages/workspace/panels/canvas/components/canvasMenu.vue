<template>
  <panel class="canvasMenuPanel" position="top-left">
        <el-card class="canvasMenu" shadow="never" :bodyStyle="{ padding: '2px 10px 2px 8px' }">
      <div class="menuContent">
        <el-input v-model="projectNameDraft" class="workspaceNameInput" :style="{ '--workspaceName': JSON.stringify(projectNameDraft || ' ') }" size="small" :title="directory" :disabled="!workspaceStore.project" aria-label="项目名称"
          @keydown.stop @keydown.enter="saveProjectName" @keydown.esc.prevent="projectNameDraft = workspaceName" @blur="saveProjectName" />
        <el-divider direction="vertical" />
        <el-popover v-model:visible="canvasListVisible" trigger="click" placement="bottom-start" :width="320" :showArrow="false" :disabled="!directory">
          <template #reference>
            <el-button class="canvasTrigger" text :loading="busy" :disabled="busy || !directory" aria-label="切换画布" :aria-expanded="canvasListVisible">
              <span>{{ activeCanvasName }}</span><component :is="canvasListVisible ? IconChevronUp : IconChevronDown" :size="14" aria-hidden="true" />
            </el-button>
          </template>
          <div ref="canvasPicker" class="canvasPicker" @keydown.esc="canvasListVisible = false">
            <div class="pickerToolbar">
              <el-input v-model="searchQuery" :prefixIcon="IconSearch" placeholder="搜索画布" aria-label="搜索画布" clearable @keydown.esc.stop="searchQuery = ''" />
              <el-button class="iconButton" text :icon="IconFolderPlus" :disabled="pickerBusy || editingId !== null || folderDraft !== null" title="新建文件夹" aria-label="新建画布文件夹" @click="startFolder" />
              <el-button class="iconButton" text :icon="IconPlus" :disabled="pickerBusy || editingId !== null || folderDraft !== null" title="新增画布" aria-label="新增画布" @click="handleAddCanvas" />
              <el-button v-if="hasActiveAlternativeContext" class="iconButton" text :icon="IconListDetails" title="查看备选方案" aria-label="查看备选方案" @click="alternativesDialogVisible = true" />
            </div>
            <el-scrollbar v-loading="loadingTree" maxHeight="min(440px, calc(100dvh - 198px))">
              <!-- ACT: 当前会话清单里的分支画布在 .agent 内部，单独列出打开入口，不把整个 .agent 当普通目录暴露。 -->
              <div v-if="branchCanvases.length" class="branchCanvasSection" aria-label="当前会话的分支画布">
                <div class="branchCanvasTitle">{{ translate("当前会话的分支画布") }}</div>
                <el-button
                  v-for="branch in branchCanvases"
                  :key="branch.branchId"
                  text
                  class="branchCanvasEntry"
                  :class="{ branchCanvasActive: activeCanvasId === branch.canvasPath }"
                  :title="branch.canvasPath"
                  :disabled="pickerBusy"
                  @click="openBranchCanvas(branch)">
                  <icon-vector :size="16" aria-hidden="true" />
                  <span class="entryName">{{ branch.title }}</span>
                  <icon-check v-if="activeCanvasId === branch.canvasPath" class="selectedIcon" :size="16" aria-hidden="true" />
                </el-button>
                <el-button text class="branchCanvasDetails" @click="alternativesDialogVisible = true">{{ translate("方案详情、预览与改选") }}</el-button>
              </div>
              <el-tree v-if="canvasListVisible" ref="canvasTree" class="canvasTree" :data="treeEntries" nodeKey="path" :props="{ label: 'name', isLeaf: entry => entry.type === 'file' || entry.draft || entry.empty === true }" lazy :load="loadTreeNode" :defaultExpandedKeys="expandedFolders" :autoExpandParent="false" :icon="IconChevronRight" :currentNodeKey="activeCanvasId" :filterNodeMethod="filterEntry" highlightCurrent emptyText="" @nodeClick="selectEntry" @nodeExpand="expandFolder" @nodeCollapse="collapseFolder">
                <template #default="{ data, node }">
                  <div class="canvasEntry" :title="entryTitle(data)" @contextmenu="openItemMenu($event, data)">
                    <component v-if="data.type === 'directory'" :is="node.expanded && !node.isLeaf ? IconFolderOpen : IconFolder" class="folderIcon" :size="18" aria-hidden="true" />
                    <icon-alert-triangle v-else-if="damagedCanvas(data.path)" class="damagedIcon" :size="18" aria-hidden="true" />
                    <icon-vector v-else class="canvasIcon" :size="18" />
                    <el-input v-if="data.draft" ref="folderInput" v-model="folderDraft" class="nameEditor" size="small" aria-label="文件夹名称" :disabled="busy" :maxlength="120" @click.stop @keydown.stop @keydown.enter.prevent="saveFolder" @keydown.esc.prevent="cancelFolder" @blur="saveFolder" />
                    <el-input v-else-if="editingId === data.path" ref="nameInput" v-model="canvasName" class="nameEditor" size="small" :disabled="busy" :maxlength="120" :aria-label="newCanvasId === data.path ? '新画布名称' : '画布名称'" @click.stop @keydown.stop @keydown.enter="saveCanvas" @keydown.esc.prevent="finishEdit" @blur="saveCanvas" />
                    <span v-else class="entryName">{{ data.name }}</span>
                    <span v-if="damagedCanvas(data.path)" class="damagedTag">{{ translate("无法解析") }}</span>
                    <icon-check v-if="activeCanvasId === data.path" class="selectedIcon" :size="16" aria-hidden="true" />
                    <el-button v-if="!data.draft && editingId !== data.path && !damagedCanvas(data.path)" class="moreButton" text :icon="IconDots" :disabled="pickerBusy || editingId !== null || folderDraft !== null || isReadOnlyCanvas(data.path)" :aria-label="'更多 ' + data.name" title="更多" @click.stop="openItemMenu($event, data)" />
                  </div>
                </template>
              </el-tree>
            </el-scrollbar>
            <el-text v-if="renameError" type="warning" role="alert">{{ renameError }}</el-text>
          </div>
        </el-popover>
      </div>
    </el-card>
    <div class="menuExtension"><slot /></div>
  </panel>
  <el-dropdown ref="itemMenu" trigger="contextmenu" virtualTriggering :virtualRef="menuAnchor" placement="bottom-start" :showArrow="false" :hideOnClick="false" :appendTo="canvasPicker" popperClass="canvasActionMenu" @command="handleItemCommand" @visibleChange="(opened: boolean) => { if (!opened) moveVisible = false; }">
    <template #dropdown>
      <el-dropdown-menu v-if="menuEntry">
        <el-dropdown-item command="move" :disabled="pickerBusy">
          <el-popover v-model:visible="moveVisible" trigger="hover" placement="right-start" :width="220" :offset="0" :showArrow="false" :showAfter="0" :hideAfter="150" :appendTo="canvasPicker">
            <template #reference><span class="moveTrigger"><span class="moveLabel">移动到</span><icon-chevron-right :size="14" /></span></template>
            <div class="moveDestinations" role="menu" aria-label="移动到目录" @click.stop @keydown.stop>
              <el-button text :icon="IconFolderPlus" :disabled="pickerBusy" role="menuitem" @click="createMoveFolder">新建文件夹</el-button>
              <el-scrollbar maxHeight="260px">
                <el-button v-for="folder in moveFolders" :key="folder.path" text :icon="IconFolder" :disabled="pickerBusy || destinationDisabled(folder.path)" role="menuitem" :title="folder.label" @click="moveEntry(folder.path)">{{ folder.label }}</el-button>
              </el-scrollbar>
            </div>
          </el-popover>
        </el-dropdown-item>
        <el-dropdown-item command="rename" :disabled="pickerBusy">重命名</el-dropdown-item>
        <el-dropdown-item class="deleteAction" command="delete" :disabled="pickerBusy || (menuEntry.type === 'directory' && !menuEntry.empty)" :title="menuEntry.type === 'directory' && !menuEntry.empty ? '请先移出或删除文件夹内的内容' : undefined">删除</el-dropdown-item>
      </el-dropdown-menu>
    </template>
  </el-dropdown>
  <alternativesDialog v-model="alternativesDialogVisible" :directory="directory" />
</template>

<script setup lang="ts">
import axios from "axios";
import { translate } from "@easyvideogen/i18n/vue";
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowRef, watch, type ShallowRef } from "vue";
import { Panel, useVueFlow, type FlowExportObject } from "@vue-flow/core";
import { ElMessage, ElMessageBox, type DropdownInstance, type FilterNodeMethodFunction, type InputInstance, type LoadFunction, type TreeInstance } from "element-plus";
import { IconVector, IconAlertTriangle, IconCheck, IconChevronDown, IconChevronUp, IconChevronRight, IconDots, IconFolder, IconFolderOpen, IconFolderPlus, IconListDetails, IconPlus, IconSearch } from "@tabler/icons-vue";
import { planPendingCanvas, useWorkspaceStore } from "@/stores/workspace";
import useWorkspaceFiles, { beginAlternativeCanvasOpen, endAlternativeCanvasOpen, getActiveAlternativeContext, isAlternativeCanvasDocument, isAlternativeCanvasOpening, refreshActiveAlternativeBranchCanvases, rememberAlternativeCanvasContext, useActiveAlternativeContext, useAlternativeBranchCanvases, type AlternativeBranchCanvasEntry, type WorkspaceWriteAuthority } from "@/lib/workspaceFiles";
import alternativesDialog from "@/components/agent/alternativesDialog.vue";
import { canvasCorruptReason, classifyCanvasFile, getCanvasAssetDirectories } from "@/pages/workspace/canvasFile";
import { dropLegacyVideoInputEdges, findRemainingCanvas } from "../canvasFiles";
import { canvasSchemaVersion, readCanvas } from "../canvasMigration";
import { knownCanvasRevision, migrateCanvasReadRevisions, noteCanvasDocumentRevision, noteCanvasReadRevision, rememberCanvasWriteRevision } from "../useCanvasTools";

const props = defineProps<{
  directory?: string;
  initialCanvasId?: string;
  activateCanvas?: (id: string, signal?: AbortSignal) => Promise<void>;
  flushSave: (action?: () => Promise<void>) => Promise<void>;
  setHydrating?: (value: boolean) => void;
}>();
const workspaceStore = useWorkspaceStore();
const workspaceName = computed(() => workspaceStore.project?.name || translate("未命名工作区"));
const projectNameDraft = ref("");
watch([() => workspaceStore.project?.directory, workspaceName], () => {
  projectNameDraft.value = workspaceName.value;
}, { immediate: true });

function saveProjectName(event: Event) {
  if (event instanceof KeyboardEvent && event.isComposing) return;
  const project = workspaceStore.project;
  if (project) workspaceStore.renameProject(project.directory, projectNameDraft.value);
  projectNameDraft.value = workspaceName.value;
}

type Canvas = {
  id: string;
  name: string;
  revision?: string;
  flow?: Pick<FlowExportObject, "nodes" | "edges" | "viewport">;
  readOnly?: boolean;
  /** ACT: JSON 无法解析的损坏画布；保留在列表里提示并允许另存备份，不当成“没有画布”。 */
  corrupt?: boolean;
  corruptReason?: string;
};
const canvases = inject<ShallowRef<Canvas[]>>("canvasList", shallowRef<Canvas[]>([]));
/** ACT: 当前活动会话已加载清单里的分支画布（.agent 内部记录），只在画布菜单额外列出，不走公开文件列表。 */
const alternativeBranchCanvases = useAlternativeBranchCanvases();
const branchCanvases = computed(() => alternativeBranchCanvases.value.filter(entry => entry.directory === props.directory));
const activeAlternativeContext = useActiveAlternativeContext();
const hasActiveAlternativeContext = computed(() => activeAlternativeContext.value?.directory === props.directory);
const alternativesDialogVisible = ref(false);
let branchRequest: AbortController | undefined;
/** ACT: 画布菜单/分支恢复按活跃工作区+会话+清单按需取分支成员；不自动读取清单详情或预览。 */
function loadBranchCanvases() {
  branchRequest?.abort();
  const controller = new AbortController();
  branchRequest = controller;
  const directory = props.directory;
  if (!directory) return Promise.resolve(undefined);
  return refreshActiveAlternativeBranchCanvases(directory, controller.signal)
    .catch(error => {
      if (!controller.signal.aborted) console.warn("[Canvas] 读取当前会话的分支画布失败", error);
      return undefined;
    })
    .finally(() => { if (branchRequest === controller) branchRequest = undefined; });
}
const getRetainedNodes = inject<(id: string) => { id: string; data?: unknown }[]>("canvasAssetNodes", () => []);
const performFileAction = inject<(directory: string, action: "copy" | "rename" | "move" | "delete", path: string, target?: string, entryType?: "canvas" | "directory", authority?: WorkspaceWriteAuthority) => Promise<void>>("performWorkspaceFileAction");
const boundCanvas = shallowRef<Canvas>();
const activeCanvasId = defineModel<string>("canvasId", { default: "" });
const readOnly = defineModel<boolean>("readOnly", { default: false });
watch(canvases, () => {
  if (boundCanvas.value) activeCanvasId.value = canvases.value.includes(boundCanvas.value) ? boundCanvas.value.id : "";
}, { flush: "sync" });
const canvasListVisible = ref(false);
/** 分支画布以清单里的方案标题展示，文件 basename 都是 canvas.json，直接用文件名会误导。 */
function branchCanvasTitle(path: string) {
  return alternativeBranchCanvases.value.find(entry => entry.directory === props.directory && entry.canvasPath === path)?.title;
}
function canvasDisplayName(canvas: Canvas) {
  return branchCanvasTitle(canvas.id) ?? canvas.name;
}
const activeCanvasName = computed(() => {
  const active = canvases.value.find(canvas => canvas.id === activeCanvasId.value);
  return active ? canvasDisplayName(active) : translate("选择画布");
});
const busy = ref(false);
const initialized = ref(false);
const loadError = ref("");
const editingId = ref<string | null>(null);
const newCanvasId = ref<string | null>(null);
const nameInput = ref<InputInstance>();
const canvasName = ref("");
const renameError = ref("");
const { toObject, setNodes, setEdges, setViewport } = useVueFlow();
type CanvasEntry = { path: string; name: string; type: "file" | "directory"; children?: CanvasEntry[]; empty?: boolean; draft?: boolean };
const folders = inject<ShallowRef<CanvasEntry[]>>("canvasFolders", shallowRef<CanvasEntry[]>([]));
const loadedDirectories = inject<ShallowRef<string[]>>("canvasLoadedDirectories", shallowRef<string[]>([]));
const expandedFolders = ref<string[]>([]);
const pendingDirectories = new Map<string, Promise<void>>();
let treeController = new AbortController();
const canvasTree = ref<TreeInstance>();
const canvasPicker = ref<HTMLElement>();
const searchQuery = ref("");
const loadingTree = ref(false);
const pickerBusy = computed(() => busy.value || loadingTree.value);
const folderDraft = ref<string | null>(null);
const folderInput = ref<InputInstance>();
const draftFolderPath = crypto.randomUUID();
const itemMenu = ref<DropdownInstance>();
const menuAnchor = shallowRef({ getBoundingClientRect: () => new DOMRect() });
const menuEntry = shallowRef<CanvasEntry>();
const moveVisible = ref(false);
let treeRequest = 0;
const treeEntries = computed(() => {
  const entries: CanvasEntry[] = [];
  const visibleCanvases = canvases.value.filter(canvas => !canvas.id.split("/").slice(0, -1).some(name => ["assets", ".agent"].includes(name.toLowerCase())));
  const directories = new Map<string, CanvasEntry & { children: CanvasEntry[] }>();
  for (const folder of folders.value) directories.set(folder.path, { ...folder, children: [] });
  for (const canvas of visibleCanvases) {
    const parts = canvas.id.split("/").slice(0, -1);
    parts.forEach((name, index) => {
      const path = parts.slice(0, index + 1).join("/");
      if (!directories.has(path)) directories.set(path, { path, name, type: "directory", children: [], empty: false });
    });
  }
  for (const entry of [...directories.values(), ...visibleCanvases.map(canvas => ({ path: canvas.id, name: canvas.name, type: "file" as const }))]
    .sort((left, right) => Number(left.type !== "directory") - Number(right.type !== "directory") || left.name.localeCompare(right.name, "zh-CN", { numeric: true }))) {
    (directories.get(parentPath(entry.path))?.children ?? entries).push(entry);
  }
  if (folderDraft.value !== null) entries.unshift({ path: draftFolderPath, name: folderDraft.value, type: "directory", draft: true });
  return entries;
});
const moveFolders = computed(() => [{ path: "", label: translate("画布根目录") }, ...folders.value.map(folder => ({ path: folder.path, label: folder.path }))]);

function parentPath(path: string) { return path.slice(0, path.lastIndexOf("/") + 1).replace(/\/$/, ""); }
/** ACT: 损坏画布保留在列表里；这里取它的原因做提示，绝不能静默当成“不是画布”丢掉。 */
function damagedCanvas(path: string) {
  const canvas = canvases.value.find(item => item.id === path);
  return canvas?.corrupt ? canvas : undefined;
}
function entryTitle(entry: CanvasEntry) {
  const damaged = damagedCanvas(entry.path);
  return damaged ? `${entry.path}：${damaged.corruptReason ?? translate("无法解析")}` : entry.path;
}
function canvasBaseName(path: string) {
  return path.split("/").pop()?.replace(/\.json$/i, "") || path;
}
/** ACT: 打开损坏条目的唯一反馈是说明文件、原因与修复/备份入口，不切换画布、不新建画布。 */
async function showDamagedCanvas(path: string) {
  const damaged = damagedCanvas(path);
  if (!damaged) return;
  canvasListVisible.value = false;
  await ElMessageBox.alert(
    `文件：${damaged.id}；原因：${damaged.corruptReason ?? translate("无法解析")}。原文件未被修改，也不会被自动覆盖。可先“另存备份”保留现场，再到“文档”面板打开该文件修复 JSON；修好后刷新画布即可重新打开。`,
    translate("画布无法解析"),
    { confirmButtonText: translate("知道了"), showClose: false },
  ).catch(() => {});
}
/** ACT: 仅复制损坏文件做备份，绝不覆盖原文件，也不把备份写成新的画布文件。 */
async function backupDamagedCanvas(canvasId: string) {
  const directory = props.directory;
  if (!directory) return;
  const files = useWorkspaceFiles(directory);
  try {
    for (let index = 1; index <= 20; index++) {
      const target = `${canvasId}.bak${index === 1 ? "" : `-${index}`}`;
      try {
        await files.copy(canvasId, target);
        ElMessage.success(`已另存备份「${target}」，原损坏画布未被修改。`);
        return;
      } catch (error) {
        if (axios.isAxiosError(error) && error.response?.status === 409) continue;
        throw error;
      }
    }
    ElMessage.warning("同名备份文件过多，请先清理后再备份。");
  } catch (error) {
    ElMessage.warning(errorMessage(error, "另存备份失败"));
  }
}
/** ACT: 从画布菜单打开当前会话清单里的分支画布；先登记领域读取归属，再交给画布宿主前台打开。 */
async function openBranchCanvas(entry: AlternativeBranchCanvasEntry) {
  const directory = getCanvasDirectory();
  if (busy.value || !directory) return;
  if (!isAlternativeCanvasDocument(entry.canvasPath)) {
    ElMessage.warning("该分支画布路径不属于备选方案目录，已拒绝打开");
    return;
  }
  canvasListVisible.value = false;
  busy.value = true;
  try {
    rememberAlternativeCanvasContext(directory, entry.canvasPath, {
      ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
      ...(entry.manifestPath ? { manifestPath: entry.manifestPath } : {}),
    });
    if (props.activateCanvas) await props.activateCanvas(entry.canvasPath);
    else {
      if (!canvases.value.some(canvas => canvas.id === entry.canvasPath)) mergeCanvases([{ id: entry.canvasPath, name: entry.title }]);
      await applyCanvas(entry.canvasPath, directory);
    }
    checkCanvasDirectory(directory);
    // ACT: 分支画布已经从画布菜单成功打开后，通知会话清理“无法重新打开”的旧提示。
    window.dispatchEvent(new CustomEvent("easyvideogen:alternativeCanvasOpened", { detail: { directory, canvasPath: entry.canvasPath } }));
  } catch (error) {
    if (props.directory === directory) ElMessage.warning(errorMessage(error, "打开分支画布失败"));
  } finally {
    if (props.directory === directory) busy.value = false;
  }
}
const filterEntry: FilterNodeMethodFunction = (query: string, entry) => !!entry.draft || String(entry.path).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
watch([searchQuery, treeEntries], async () => { await nextTick(); canvasTree.value?.filter(searchQuery.value); });
watch(canvasListVisible, opened => {
  if (opened) { void loadBranchCanvases(); return; }
  treeRequest++; loadingTree.value = false; itemMenu.value?.handleClose(); cancelFolder();
});
watch(activeAlternativeContext, () => { if (canvasListVisible.value) void loadBranchCanvases(); });
onBeforeUnmount(() => { branchRequest?.abort(); treeController.abort(); });

function treeChildren(path: string): CanvasEntry[] {
  let entries = treeEntries.value;
  if (!path) return entries;
  let current = "";
  for (const name of path.split("/")) {
    current = current ? `${current}/${name}` : name;
    entries = entries.find(entry => entry.path === current)?.children ?? [];
  }
  return entries;
}

function mergeCanvases(loaded: Canvas[]) {
  const known = new Set(canvases.value.map(canvas => canvas.id));
  const added = loaded.filter(canvas => !known.has(canvas.id));
  if (added.length) canvases.value = [...canvases.value, ...added];
}

async function loadDirectory(path: string) {
  if (loadedDirectories.value.includes(path)) return;
  const pending = pendingDirectories.get(path);
  if (pending) return pending;
  const directory = props.directory;
  if (!directory) return;
  const signal = treeController.signal;
  const task = (async () => {
    const loaded = await listCanvases(directory, path, false, signal);
    checkCanvasDirectory(directory, signal);
    const names = new Set(loaded.folders.map(folder => folder.path));
    const removed = folders.value.filter(folder => parentPath(folder.path) === path && !names.has(folder.path)).map(folder => folder.path);
    loadedDirectories.value = [...loadedDirectories.value.filter(value => !removed.some(folder => value === folder || value.startsWith(`${folder}/`))), path];
    folders.value = [...folders.value.filter(folder => parentPath(folder.path) !== path && !removed.some(value => folder.path.startsWith(`${value}/`)))
      .map(folder => folder.path === path ? { ...folder, empty: loaded.empty } : folder), ...loaded.folders];
    mergeCanvases(loaded.canvases);
  })();
  pendingDirectories.set(path, task);
  try { await task; }
  finally { if (pendingDirectories.get(path) === task) pendingDirectories.delete(path); }
}

const loadTreeNode: LoadFunction = (node, resolve, reject) => {
  const path = node.level === 0 ? "" : String(node.data.path);
  if (node.level === 0) { resolve(treeChildren(path)); return; }
  if (!expandedFolders.value.includes(path)) expandedFolders.value.push(path);
  if (loadedDirectories.value.includes(path)) { resolve(treeChildren(path)); return; }
  void loadDirectory(path).then(() => resolve(treeChildren(path))).catch(error => {
    reject();
    expandedFolders.value = expandedFolders.value.filter(value => value !== path);
    if (!axios.isCancel(error) && !(error instanceof Error && error.name === "AbortError")) renameError.value = errorMessage(error, "读取文件夹失败");
  });
};

function collapseFolder(entry: CanvasEntry) {
  expandedFolders.value = expandedFolders.value.filter(path => path !== entry.path && !path.startsWith(`${entry.path}/`));
}

function expandFolder(entry: CanvasEntry) {
  if (!expandedFolders.value.includes(entry.path)) expandedFolders.value.push(entry.path);
}

watch(searchQuery, (query, _previous, onCleanup) => {
  if (!query.trim()) return;
  const controller = new AbortController();
  const timer = setTimeout(() => { void getCanvases(controller.signal).catch(error => {
    if (!controller.signal.aborted) renameError.value = errorMessage(error, "搜索画布失败");
  }); }, 250);
  onCleanup(() => { clearTimeout(timer); controller.abort(); });
});

watch(moveVisible, (visible, _previous, onCleanup) => {
  if (!visible || !props.directory) return;
  const directory = props.directory;
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  void listCanvasEntries(directory, "", true, controller.signal).then(loaded => {
    checkCanvasDirectory(directory, controller.signal);
    folders.value = loaded.folders;
  }).catch(error => { if (!controller.signal.aborted) renameError.value = errorMessage(error, "读取移动目录失败"); });
});

async function refreshTree() {
  const directory = props.directory;
  if (!directory) return;
  const request = ++treeRequest;
  loadingTree.value = true;
  try {
    treeController.abort();
    treeController = new AbortController();
    pendingDirectories.clear();
    loadedDirectories.value = [];
    await loadDirectory("");
  } catch (error) {
    if (request !== treeRequest || directory !== props.directory) return;
    throw error;
  } finally { if (request === treeRequest) loadingTree.value = false; }
}

function selectEntry(entry: CanvasEntry) {
  if (entry.type !== "file" || pickerBusy.value || editingId.value !== null || folderDraft.value !== null) return;
  // ACT: 损坏画布不可打开，但必须给出文件名/原因/修复指引，而不是静默无反应。
  if (damagedCanvas(entry.path)) { void showDamagedCanvas(entry.path); return; }
  void handleSwitchCanvas(entry.path);
}

watch(() => props.directory, async (directory, _previous, onCleanup) => {
  let cancelled = false;
  treeController.abort();
  treeController = new AbortController();
  const controller = treeController;
  onCleanup(() => { cancelled = true; controller.abort(); });
  pendingDirectories.clear();
  expandedFolders.value = [];
  initialized.value = false;
  busy.value = true;
  loadError.value = "";
  treeRequest++;
  if (props.initialCanvasId === undefined) { folders.value = []; loadedDirectories.value = []; }
  folderDraft.value = null;
  searchQuery.value = "";
  boundCanvas.value = undefined;
  activeCanvasId.value = "";
  try {
    if (props.initialCanvasId === undefined) canvases.value = [];
    newCanvasId.value = null;
    editingId.value = null;
    renameError.value = "";
    if (!directory) return;
    // 首页“发送”只消费一次画布准备方式，避免刷新后重复建画布；defer 由首页提交事务自行创建并确认本次画布。
    const pendingMode = workspaceStore.consumePendingCanvasMode();
    await loadDirectory("");
    // ACT: 根目录无画布时逐层查找，找到即停止；其余目录仍按需加载。
    // ACT: 损坏条目也算已列出，但不能因此停止找可打开的画布。
    for (let index = 0; !canvases.value.some(canvas => !canvas.corrupt) && index < folders.value.length; index++) {
      await loadDirectory(folders.value[index]!.path);
    }
    if (cancelled) return;
    const pendingPlan = planPendingCanvas(pendingMode, canvases.value.length > 0);
    if (pendingPlan.createDefaultCanvas) {
      try {
        const canvas = await createCanvasFile(directory, "画布1", controller.signal);
        checkCanvasDirectory(directory, controller.signal);
        mergeCanvases([canvas]);
      } catch (err) {
        if (!axios.isAxiosError<{ data?: { code?: string } }>(err) || err.response?.status !== 409 || err.response.data.data?.code !== "EEXIST") throw err;
        // 同时打开工作区时，读取另一请求刚创建的默认画布，不覆盖同名文件。
        loadedDirectories.value = loadedDirectories.value.filter(path => path !== "");
        await loadDirectory("");
        // 画布1.json 若被其他 JSON 占用，则使用下一个空闲名称，保留原文件。
        if (!canvases.value.length) {
          const canvas = await createCanvasFile(directory, undefined, controller.signal);
          checkCanvasDirectory(directory, controller.signal);
          mergeCanvases([canvas]);
        }
      }
    }
    if (cancelled) return;
    let initialCanvas: string | undefined;
    if (pendingPlan.createNewCanvas) {
      const canvas = await createCanvasFile(directory, undefined, controller.signal);
      checkCanvasDirectory(directory, controller.signal);
      mergeCanvases([canvas]);
      initialCanvas = canvas.id;
    } else {
      const openableCanvases = () => canvases.value.filter(canvas => !canvas.corrupt);
      const preferred = [props.initialCanvasId, workspaceStore.lastCanvasByProject[directory]]
        .filter((id): id is string => !!id);
      // 优先恢复上次使用的画布，其次显式指定的画布，最后回退到列表首项；损坏画布不参与恢复。
      initialCanvas = preferred.find(id => openableCanvases().some(canvas => canvas.id === id));
      // ACT: 分支画布在 .agent 内部，不在公开画布列表里；用会话/面板已登记的归属读入后再打开。
      if (!initialCanvas) {
        const branchCandidate = preferred.find(id => isAlternativeCanvasDocument(id) && !canvases.value.some(canvas => canvas.id === id));
        // ACT: 会话正在自动重开同一分支时让出本次装载，避免同一分支画布被挂出两个实例。
        if (branchCandidate && !isAlternativeCanvasOpening(directory, branchCandidate)) {
          beginAlternativeCanvasOpen(directory, branchCandidate);
          try {
            // ACT: 只按当前活跃会话的清单成员恢复分支；旧会话/同名清单的残留登记不能授权打开，也不静默回退主画布。
            let ownsBranch = false;
            const deadline = Date.now() + 2000;
            while (Date.now() < deadline) {
              const context = getActiveAlternativeContext(directory);
              if (context) {
                const entries = await refreshActiveAlternativeBranchCanvases(directory, controller.signal);
                if (!entries) {
                  // 归属在查询期间收敛（如控制视图补到 manifestPath）时重试一次。
                  await new Promise(resolve => setTimeout(resolve, 100));
                  checkCanvasDirectory(directory, controller.signal);
                  continue;
                }
                ownsBranch = !!entries?.some(entry => entry.canvasPath === branchCandidate);
                break;
              }
              await new Promise(resolve => setTimeout(resolve, 100));
              checkCanvasDirectory(directory, controller.signal);
            }
            if (!ownsBranch) throw new Error("当前会话或分支清单没有该分支的归属");
            mergeCanvases([{ id: branchCandidate, name: branchCanvasTitle(branchCandidate) ?? canvasBaseName(branchCandidate) }]);
            await applyCanvas(branchCandidate, directory, controller.signal);
            initialCanvas = branchCandidate;
            window.dispatchEvent(new CustomEvent("easyvideogen:alternativeCanvasOpened", { detail: { directory, canvasPath: branchCandidate } }));
          } catch (err) {
            if (cancelled) return;
            canvases.value = canvases.value.filter(canvas => canvas.id !== branchCandidate);
            // ACT: 没有归属时明确提示可操作的入口，不静默回落主画布且不报错。
            ElMessage.warning(`上次打开的分支画布「${branchCandidate}」无法打开：${errorMessage(err, "缺少归属上下文")}。请打开对应会话，在画布菜单的“备选方案”入口重新打开该分支画布`);
          } finally {
            endAlternativeCanvasOpen(directory, branchCandidate);
          }
        }
      }
      if (!initialCanvas) {
        const damaged = preferred.find(id => damagedCanvas(id));
        if (damaged) ElMessage.warning(`上次打开的画布「${damaged}」无法解析，原文件未被覆盖也不会被自动改写；可先另存备份，再到“文档”面板修复 JSON。`);
        initialCanvas = openableCanvases()[0]?.id;
      }
    }
    if (initialCanvas) await applyCanvas(initialCanvas, directory, controller.signal);
  } catch (err) {
    if (!cancelled) {
      loadError.value = errorMessage(err, "读取画布失败");
      if (props.initialCanvasId) ElMessage.warning(loadError.value);
      else console.warn("读取画布失败：", loadError.value);
    }
  } finally {
    if (!cancelled) { busy.value = false; initialized.value = true; }
  }
}, { immediate: true });

function errorMessage(err: unknown, fallback: string) {
  return axios.isAxiosError<{ message?: string }>(err) ? err.response?.data.message || fallback : err instanceof Error ? err.message : fallback;
}

function peekCanvases() {
  return canvases.value.map(({ id, name }) => ({ id, name }));
}

async function getCanvases(signal?: AbortSignal) {
  const directory = getCanvasDirectory(signal);
  const callSignal = AbortSignal.any([treeController.signal, ...(signal ? [signal] : [])]);
  const loaded = await listCanvases(directory, "", true, callSignal);
  checkCanvasDirectory(directory, callSignal);
  loadedDirectories.value = ["", ...loaded.folders.map(folder => folder.path)];
  folders.value = loaded.folders;
  mergeCanvases(loaded.canvases);
  return loaded.canvases.map(({ id, name }) => ({ id, name }));
}

function getCanvasDirectory(signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!props.directory) throw new Error("请先选择工作目录");
  if (busy.value || editingId.value !== null) throw new Error("画布正在加载或编辑，请稍后重试");
  return props.directory;
}

function checkCanvasDirectory(directory: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (props.directory !== directory) throw new Error("工作目录已切换，本次画布操作已停止");
}

async function applyCanvas(canvasId: string, directory: string, signal?: AbortSignal) {
  checkCanvasDirectory(directory, signal);
  const nextCanvas = canvases.value.find(canvas => canvas.id === canvasId);
  const currentCanvas = canvases.value.find(canvas => canvas.id === activeCanvasId.value);
  if (!nextCanvas) throw new Error("画布不存在，请重新获取画布列表");
  // ACT: 损坏画布不能装载成空画布；提示文件与原因，原文件保持不动。
  if (nextCanvas.corrupt) throw new Error(`画布「${nextCanvas.name}」无法解析：${nextCanvas.corruptReason ?? "JSON 格式错误"}。原文件未被修改，请修复或另存备份后再打开`);
  if (nextCanvas === currentCanvas) return;
  if (currentCanvas && props.activateCanvas) {
    await props.activateCanvas(canvasId, signal);
    checkCanvasDirectory(directory, signal);
    return;
  }
  if (!nextCanvas.flow || !nextCanvas.revision) {
    // ACT: 读取快照同时取回 revision，保存画布时作为条件写入版本，不额外增加第二次读取。
    const snapshot = await useWorkspaceFiles(directory).readTextSnapshot(nextCanvas.id);
    checkCanvasDirectory(directory, signal);
    nextCanvas.revision = snapshot.revision;
    // ACT: 登记文档快照 revision，读调用回执据此回报同一份字节的版本，不再重读整份文件。
    noteCanvasReadRevision(nextCanvas.id, snapshot.revision);
    if (!nextCanvas.flow) {
      let data: ReturnType<typeof readCanvas>["data"];
      let futureVersion = false;
      try {
        const parsed = JSON.parse(snapshot.text);
        ({ data, readOnly: futureVersion } = readCanvas(parsed));
      } catch (error) {
        // ACT: 列表阶段按首字段识别出的画布仍可能被截断/改坏；打开时失败要就地标成损坏，
        // 保留文件名与原因，不能只报一句读取失败把用户留在空白画布上。
        if (error instanceof SyntaxError) {
          nextCanvas.corrupt = true;
          nextCanvas.corruptReason = canvasCorruptReason(error);
          canvases.value = [...canvases.value];
          throw new Error(`画布「${nextCanvas.name}」无法解析：${nextCanvas.corruptReason}。原文件未被修改，请修复或另存备份后再打开`);
        }
        throw error;
      }
      nextCanvas.readOnly = futureVersion;
      // 旧画布可能保存了临时导出进度，重新打开时任务已不存在。
      for (const node of data.nodes) if (node.type === "remote-videoNode" && node.data) delete node.data.exportProgress;
      nextCanvas.flow = { nodes: data.nodes, edges: dropLegacyVideoInputEdges(data.nodes, data.edges, directory, nextCanvas.id), viewport: data.viewport };
    }
  }
  await props.flushSave();
  checkCanvasDirectory(directory, signal);
  props.setHydrating?.(true);
  try {
    if (currentCanvas) currentCanvas.flow = toObject();
    readOnly.value = nextCanvas.readOnly === true;
    // ACT: 迁移只在内存中进行；整个装载期抑制自动保存，用户后续编辑才写当前 schema。
    activeCanvasId.value = "";
    setNodes(nextCanvas.flow.nodes);
    // 命中宽度由画布统一配置，不使用旧文件中的覆盖值。
    setEdges(nextCanvas.flow.edges.map(({ interactionWidth, ...edge }) => edge));
    await setViewport(nextCanvas.flow.viewport);
    await nextTick();
    checkCanvasDirectory(directory);
    boundCanvas.value = nextCanvas;
    activeCanvasId.value = nextCanvas.id;
    await nextTick();
    signal?.throwIfAborted();
  } finally {
    props.setHydrating?.(false);
  }
}

async function switchCanvas(canvasId: string, signal?: AbortSignal) {
  const directory = getCanvasDirectory(signal);
  canvasListVisible.value = false;
  busy.value = true;
  try {
    if (props.activateCanvas) await props.activateCanvas(canvasId, signal);
    else await applyCanvas(canvasId, directory, signal);
    checkCanvasDirectory(directory, signal);
  } finally {
    if (props.directory === directory) busy.value = false;
  }
}

async function handleSwitchCanvas(canvasId: string) {
  const directory = props.directory;
  try {
    await switchCanvas(canvasId);
  } catch (err) {
    if (props.directory === directory) ElMessage.warning(errorMessage(err, "切换画布失败"));
  }
}

async function removeCanvas(canvas: Canvas) {
  if (canvas.readOnly) { ElMessage.warning("高版本画布已只读打开，不能删除"); return; }
  // ACT: 损坏画布先保留现场，避免用户误删唯一可修复的原始文件。
  if (canvas.corrupt) { ElMessage.warning("损坏画布不能从画布菜单删除；请先另存备份，再到“文档”面板处理原文件"); return; }
  if (busy.value || editingId.value !== null || !props.directory) return;
  const directory = props.directory;
  const id = canvas.id;
  busy.value = true;
  canvasListVisible.value = false;
  try {
    const files = useWorkspaceFiles(directory);
    const nextCanvas = await findRemainingCanvas(files, id, treeController.signal);
    checkCanvasDirectory(directory, treeController.signal);
    if (!nextCanvas) {
      ElMessage.warning("项目里需要保留至少一个画布。你可以先新建一个，再删除这个画布。");
      return;
    }
    mergeCanvases([nextCanvas]);
    const confirmed = await ElMessageBox.confirm(`确定删除画布“${canvas.name}”吗？对应的“${id}”文件及仅由这个画布使用的素材也会删除，其他画布共用的素材会保留。删除后无法恢复。`, "删除画布", {
      type: "warning", confirmButtonText: "删除", cancelButtonText: "取消", closeOnClickModal: false,
    }).then(() => true, () => false);
    if (!confirmed) return;
    checkCanvasDirectory(directory);
    if (activeCanvasId.value === id) await applyCanvas(nextCanvas.id, directory);
    const readNodes = async (canvasId: string) => {
      const { data, readOnly: futureVersion } = readCanvas(await files.readJson<unknown>(canvasId));
      if (futureVersion || data.nodes.some(node => !node || typeof node.id !== "string")) {
        throw new Error(`无法确认画布“${canvasId}”的素材引用，已停止后续删除操作。`);
      }
      return [...data.nodes, ...getRetainedNodes(canvasId)];
    };
    let removedNodes: { id: string; data?: unknown }[] = [];
    await props.flushSave(async () => {
      checkCanvasDirectory(directory);
      if (canvas.id !== id || !canvases.value.includes(canvas)) throw new Error("画布已变更，请重新选择");
      removedNodes = await readNodes(id);
      if (!performFileAction) {
        await files.remove(id);
        checkCanvasDirectory(directory);
        canvases.value = canvases.value.filter(item => item !== canvas);
        await nextTick();
      }
    });
    // coordinator 自己进入保存临界区，必须在上一次 flush 完成后调用，避免重入保存队列。
    if (performFileAction) await performFileAction(directory, "delete", id);
    await props.flushSave(async () => {
      checkCanvasDirectory(directory);
      const retainedNodes = (await Promise.all((await listCanvases(directory, "", true)).canvases.map(canvas => readNodes(canvas.id)))).flat();
      const assetDirectories = getCanvasAssetDirectories(removedNodes, retainedNodes);
      checkCanvasDirectory(directory);
      const results = await Promise.allSettled(assetDirectories.map(path => files.remove(path, true).catch(error => {
        if (!axios.isAxiosError<{ data?: { code?: string } }>(error) || error.response?.data.data?.code !== "ENOENT") throw error;
      })));
      const failed = results.flatMap((result, index) => result.status === "rejected" ? [assetDirectories[index]] : []);
      if (failed.length) throw new Error(`画布已删除，但 ${failed.length} 个素材目录清理失败：${failed.join("、")}`);
    });
    if (props.directory === directory) ElMessage.success("画布已删除");
  } catch (err) {
    if (props.directory === directory) ElMessage.warning(errorMessage(err, "删除画布失败"));
  } finally {
    if (props.directory === directory) busy.value = false;
  }
}

async function createCanvasFile(directory: string, name?: string, signal?: AbortSignal, folder?: string, authority?: WorkspaceWriteAuthority) {
  if (name !== undefined) name = normalizeCanvasName(name);
  const files = useWorkspaceFiles(directory);
  const flow = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
  // ACT: Agent 新建画布落在发起操作的那张画布所在目录；未指定时保持根目录。
  const prefix = folder ? `${folder.replace(/\/+$/, "")}/` : "";
  for (let number = 1; ; number++) {
    checkCanvasDirectory(directory, signal);
    const canvasName = name ?? `画布${number}`;
    const id = `${prefix}${canvasName}.json`;
    try {
      // ACT: 新建画布走能返回 revision 的快照写；空基线即排他新建，回执直接用本次写接口的版本。
      const revision = await files.writeJsonSnapshot(id, { easyvideogenCanvas: true, schemaVersion: canvasSchemaVersion, ...flow }, "", authority);
      noteCanvasDocumentRevision(id, revision);
      rememberCanvasWriteRevision(authority?.opId, revision);
      return { id, name: canvasName, flow, revision };
    } catch (err) {
      if (name !== undefined || !axios.isAxiosError<{ data?: { code?: string } }>(err) || err.response?.status !== 409 || err.response.data.data?.code !== "EEXIST") throw err;
    }
  }
}

async function listCanvasEntries(directory: string, path = "", recursive = false, signal?: AbortSignal) {
  const files = useWorkspaceFiles(directory);
  const { entries, empty } = await files.list(path, signal);
  const folders: CanvasEntry[] = [];
  // ACT: 每次只读当前一层；完整查询仅由搜索、Agent 列举及文件操作显式触发。
  for (let index = 0; index < entries.length; index++) {
    checkCanvasDirectory(directory, signal);
    const entry = entries[index]!;
    if (entry.type !== "directory" || ["assets", ".agent"].includes(entry.name.toLowerCase())) continue;
    const folder: CanvasEntry = { ...entry };
    folders.push(folder);
    if (recursive) {
      const children = await files.list(entry.path, signal);
      folder.empty = children.empty;
      entries.push(...children.entries);
    }
  }
  return { entries, empty, folders: folders.sort((left, right) => left.path.localeCompare(right.path, "zh-CN", { numeric: true })) };
}

async function listCanvases(directory: string, path = "", recursive = false, signal?: AbortSignal) {
  const files = useWorkspaceFiles(directory);
  const { entries, folders, empty } = await listCanvasEntries(directory, path, recursive, signal);
  // ACT: 无法解析的 JSON 作为“损坏画布”保留在列表里（文件名+原因），不能静默过滤成“项目里没有画布”。
  const loaded = await Promise.all(entries.filter(entry => entry.type === "file" && /\.json$/i.test(entry.name)).map(async entry => {
    const classification = await classifyCanvasFile(files, entry.path, signal);
    if (classification.kind !== "canvas" && classification.kind !== "corrupt") return null;
    const name = entry.name.slice(0, -5);
    return classification.kind === "corrupt"
      ? { id: entry.path, name, corrupt: true, corruptReason: classification.reason }
      : { id: entry.path, name };
  }));
  return {
    canvases: loaded.filter(canvas => canvas !== null).sort((left, right) => left.name.localeCompare(right.name, "zh-CN", { numeric: true })),
    folders,
    empty,
  };
}

async function addCanvas(name?: string, signal?: AbortSignal, folder?: string, authority?: WorkspaceWriteAuthority): Promise<string> {
  const directory = getCanvasDirectory(signal);
  busy.value = true;
  try {
    const canvas = await createCanvasFile(directory, name, signal, folder, authority);
    checkCanvasDirectory(directory);
    canvases.value = [...canvases.value, canvas];
    signal?.throwIfAborted();
    await applyCanvas(canvas.id, directory, signal);
    canvasListVisible.value = false;
    return canvas.id;
  } finally {
    if (props.directory === directory) busy.value = false;
  }
}

async function handleAddCanvas() {
  if (pickerBusy.value || editingId.value !== null || folderDraft.value !== null || !props.directory) return;
  const directory = props.directory;
  busy.value = true;
  try {
    const canvas = await createCanvasFile(directory);
    checkCanvasDirectory(directory);
    canvases.value = [...canvases.value, canvas];
    searchQuery.value = "";
    newCanvasId.value = canvas.id;
    busy.value = false;
    await editCanvas(canvas);
  } catch (err) {
    if (props.directory === directory) ElMessage.warning(errorMessage(err, "新增画布失败"));
  } finally {
    if (props.directory === directory) busy.value = false;
  }
}

async function editCanvas(canvas: { id: string; name: string }) {
  if (busy.value || editingId.value !== null) return;
  editingId.value = canvas.id;
  canvasName.value = canvas.name;
  renameError.value = "";
  await nextTick();
  nameInput.value?.focus();
  nameInput.value?.select();
}

async function startFolder() {
  if (pickerBusy.value || editingId.value !== null || folderDraft.value !== null) return;
  searchQuery.value = "";
  renameError.value = "";
  folderDraft.value = "新建文件夹";
  await nextTick();
  folderInput.value?.focus();
  folderInput.value?.select();
}

function cancelFolder() { if (!busy.value) folderDraft.value = null; }

function normalizeFolderName(name: string) {
  name = normalizeCanvasName(name, "文件夹");
  if (name.toLowerCase() === "assets") throw new Error("“assets”是保留的节点素材目录名称，请使用其他文件夹名称。");
  if (name.toLowerCase() === ".agent") throw new Error("“.agent”是保留的 Agent 数据目录名称，请使用其他文件夹名称。");
  return name;
}

async function saveFolder(event?: Event) {
  if (event instanceof KeyboardEvent && event.isComposing) return;
  if (folderDraft.value === null || busy.value || !props.directory) return;
  if (!folderDraft.value.trim()) { cancelFolder(); return; }
  const directory = props.directory;
  busy.value = true;
  renameError.value = "";
  try {
    const name = normalizeFolderName(folderDraft.value);
    await useWorkspaceFiles(directory).mkdir(name);
    checkCanvasDirectory(directory);
    folderDraft.value = null;
    await refreshTree();
  } catch (error) {
    if (directory === props.directory) renameError.value = errorMessage(error, "创建文件夹失败");
  } finally { if (directory === props.directory) busy.value = false; }
}

function openItemMenu(event: MouseEvent, entry: CanvasEntry) {
  event.preventDefault();
  if (pickerBusy.value || editingId.value !== null || folderDraft.value !== null || entry.draft || damagedCanvas(entry.path)) return;
  itemMenu.value?.handleClose();
  menuEntry.value = entry;
  moveVisible.value = false;
  const target = event.currentTarget as HTMLElement;
  const rect = event.type === "contextmenu" ? new DOMRect(event.clientX, event.clientY, 0, 0) : target.getBoundingClientRect();
  menuAnchor.value = { getBoundingClientRect: () => rect };
  void nextTick(() => itemMenu.value?.handleOpen());
}

function destinationDisabled(path: string) {
  const entry = menuEntry.value;
  return !entry || path === parentPath(entry.path) || (entry.type === "directory" && (path === entry.path || path.startsWith(`${entry.path}/`)));
}

async function relocateEntry(entry: CanvasEntry, target: string, directory: string) {
  checkCanvasDirectory(directory);
  if (!performFileAction) throw new Error("工作区文件管理尚未就绪");
  await performFileAction(directory, "move", entry.path, target, entry.type === "directory" ? "directory" : "canvas");
  checkCanvasDirectory(directory);
  await refreshTree();
}

async function moveEntry(path: string, createFolder = false) {
  const entry = menuEntry.value;
  const directory = props.directory;
  if (!entry || !directory || pickerBusy.value || destinationDisabled(path)) return;
  itemMenu.value?.handleClose();
  busy.value = true;
  renameError.value = "";
  try {
    if (createFolder) {
      await useWorkspaceFiles(directory).mkdir(path);
      checkCanvasDirectory(directory);
    }
    await relocateEntry(entry, `${path ? `${path}/` : ""}${entry.path.split("/").at(-1)}`, directory);
  } catch (error) {
    if (directory === props.directory) renameError.value = errorMessage(error, "移动失败");
  } finally { if (directory === props.directory) busy.value = false; }
}

async function createMoveFolder() {
  const directory = props.directory;
  itemMenu.value?.handleClose();
  try {
    const { value } = await ElMessageBox.prompt("新文件夹将创建在画布根目录", "新建文件夹", {
      inputValue: "新建文件夹", confirmButtonText: "创建并移动", cancelButtonText: "取消",
      inputValidator: name => { try { normalizeFolderName(name); return true; } catch (error) { return (error as Error).message; } },
    });
    if (directory !== props.directory) return;
    await moveEntry(normalizeFolderName(value), true);
  } catch (error) { if (error !== "cancel" && error !== "close") ElMessage.warning(errorMessage(error, "创建文件夹失败")); }
}

async function handleItemCommand(command: string) {
  const entry = menuEntry.value;
  const directory = props.directory;
  if (!entry || !directory || pickerBusy.value) return;
  if (command === "move") { moveVisible.value = true; return; }
  itemMenu.value?.handleClose();
  if (entry.type === "file") {
    const canvas = canvases.value.find(canvas => canvas.id === entry.path);
    if (canvas) {
      if (command === "rename") await editCanvas(canvas);
      else if (command === "delete") await removeCanvas(canvas);
    }
    return;
  }
  busy.value = true;
  renameError.value = "";
  try {
    if (command === "rename") {
      const { value } = await ElMessageBox.prompt("文件夹名称", "重命名", {
        inputValue: entry.name, confirmButtonText: "保存", cancelButtonText: "取消",
        inputValidator: name => { try { normalizeFolderName(name); return true; } catch (error) { return (error as Error).message; } },
      });
      const name = normalizeFolderName(value);
      if (name !== entry.name) await relocateEntry(entry, `${parentPath(entry.path) ? `${parentPath(entry.path)}/` : ""}${name}`, directory);
    } else if (command === "delete") {
      await ElMessageBox.confirm(`确定删除文件夹“${entry.name}”？`, "删除文件夹", { type: "warning", confirmButtonText: "删除", cancelButtonText: "取消" });
      checkCanvasDirectory(directory);
      // 只删除真实空目录；隐藏文件和普通文档也应阻止删除，不能依据过滤后的画布树递归删除。
      await useWorkspaceFiles(directory).remove(entry.path);
      checkCanvasDirectory(directory);
      await refreshTree();
    }
  } catch (error) {
    if (directory === props.directory && error !== "cancel" && error !== "close") renameError.value = errorMessage(error, "文件夹操作失败");
  } finally { if (directory === props.directory) busy.value = false; }
}

async function finishEdit() {
  if (busy.value) return;
  editingId.value = null;
  renameError.value = "";
  const createdId = newCanvasId.value;
  newCanvasId.value = null;
  if (createdId) await handleSwitchCanvas(createdId);
}

function normalizeCanvasName(name: string, label = "画布") {
  name = name.trim();
  if (!name || name.length > 120 || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw new Error(label === "文件夹" ? "文件夹名称不是有效文件名" : "画布名称不是有效文件名");
  }
  return name;
}

async function renameCanvasFile(id: string, name: string, directory: string, signal?: AbortSignal, authority?: WorkspaceWriteAuthority) {
  checkCanvasDirectory(directory, signal);
  const canvas = canvases.value.find(item => item.id === id);
  if (!canvas) throw new Error("画布不存在，请重新获取画布列表");
  if (canvas.readOnly) throw new Error("高版本画布已只读打开，不能重命名");
  if (canvas.corrupt) throw new Error("损坏画布不能重命名；请先另存备份，再修复或新建画布");
  name = normalizeCanvasName(name);
  if (name === canvas.name) return;
  const target = `${id.slice(0, id.lastIndexOf("/") + 1)}${name}.json`;
  // ACT: Agent 改名统一走受控文件编排（预检/时间轴迁移/会话绑定同步/回滚），身份只透给真正的 rename。
  if (performFileAction) {
    await performFileAction(directory, "rename", id, target, "canvas", authority);
    checkCanvasDirectory(directory, signal);
    return;
  }
  // ACT: 无编排器的独立使用兜底路径；产品内 Agent 改名必须走 performFileAction 的预检/时间轴迁移/绑定同步/回滚。
  // ACT: 兜底路径仍用 rename 响应的 revised 登记本次写版本，不绕过编排新增任何路径。
  await props.flushSave(async () => {
    checkCanvasDirectory(directory, signal);
    const revised = await useWorkspaceFiles(directory).renameSnapshot(id, target, authority);
    checkCanvasDirectory(directory);
    migrateCanvasReadRevisions(id, target);
    if (revised) {
      noteCanvasDocumentRevision(target, revised);
      rememberCanvasWriteRevision(authority?.opId, revised);
    }
    // 文件已改名时先更新保存路径，再响应取消，避免自动保存重新创建旧文件。
    if (activeCanvasId.value === id) activeCanvasId.value = target;
    if (newCanvasId.value === id) newCanvasId.value = target;
    if (editingId.value === id) editingId.value = target;
    Object.assign(canvas, { id: target, name, ...(revised ? { revision: revised } : {}) });
    canvases.value = [...canvases.value];
    signal?.throwIfAborted();
  });
  checkCanvasDirectory(directory, signal);
}

function syncCanvasPath(previous: string, target: string) {
  if (activeCanvasId.value === previous) activeCanvasId.value = target;
  if (newCanvasId.value === previous) newCanvasId.value = target;
  if (editingId.value === previous) editingId.value = target;
}

function getCanvasRevision(id?: string) {
  const canvas = id ? canvases.value.find(item => item.id === id) : boundCanvas.value;
  // ACT: 列表条目可能还没回填 revision（Agent 新建、冷启动直开）；退回会话内已知的读取版本，仍走条件写。
  return canvas?.revision || knownCanvasRevision(canvas?.id ?? id) || "";
}

function isReadOnlyCanvas(id: string) {
  return canvases.value.find(canvas => canvas.id === id)?.readOnly === true;
}

function setCanvasRevision(revision: string, id?: string) {
  const canvas = id ? canvases.value.find(item => item.id === id) : boundCanvas.value;
  if (canvas) canvas.revision = revision;
  // ACT: 成功保存/重新加载登记当前落定版本，并作废保存前的读取值，读回执不会回报旧字节。
  noteCanvasDocumentRevision(canvas?.id ?? id, revision);
}

async function renameCanvas(canvasId: string, name: string, signal?: AbortSignal, authority?: WorkspaceWriteAuthority) {
  const directory = getCanvasDirectory(signal);
  busy.value = true;
  try {
    await renameCanvasFile(canvasId, name, directory, signal, authority);
  } finally {
    if (props.directory === directory) busy.value = false;
  }
}

async function saveCanvas(event?: Event) {
  if (event instanceof KeyboardEvent && event.isComposing) return;
  const id = editingId.value;
  if (busy.value || !props.directory || id === null) return;
  const directory = props.directory;
  const canvas = canvases.value.find(item => item.id === id);
  if (!canvasName.value.trim() || canvasName.value.trim() === canvas?.name) {
    await finishEdit();
    return;
  }
  busy.value = true;
  renameError.value = "";
  try {
    await renameCanvasFile(id, canvasName.value, directory);
    busy.value = false;
    await finishEdit();
  } catch (err) {
    if (props.directory === directory) {
      renameError.value = errorMessage(err, "重命名画布失败");
      canvasListVisible.value = true;
    }
  } finally {
    if (props.directory === directory) busy.value = false;
  }
}

function syncDocumentNode(canvasId: string, nodeId: string, handleId: string, text: string, inline: boolean) {
  const node = canvases.value.find(canvas => canvas.id === canvasId)?.flow?.nodes.find(node => node.id === nodeId);
  if (!node) return;
  const data = node.data ??= {};
  const output = data.outputs?.[handleId];
  if (output?.dataType === "STRING") output.value = text;
  else if (inline) (data.outputs ??= {})[handleId] = { dataType: "STRING", value: text };
}

defineExpose({ getCanvases, peekCanvases, initialized, addCanvas, switchCanvas, renameCanvas, syncCanvasPath, syncDocumentNode, getCanvasRevision, setCanvasRevision, loadError, backupDamagedCanvas });
</script>

<style lang="scss" scoped>
.canvasMenuPanel.vue-flow__panel {
  left: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  width: max-content;
  max-width: calc(100% - 200px);
  margin-top: 20px;
  margin-left: 156px;
}



.canvasPicker {
  .iconButton { width: 28px; height: 28px; padding: 0; margin: 0; }

  .pickerToolbar {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-bottom: 8px;
    .el-input { flex: 1; min-width: 0; }
    .iconButton { flex-shrink: 0; }
  }

  .canvasTree {
    background: transparent;
    :deep(.el-tree-node__content) { height: 36px; border-radius: var(--el-border-radius-base); }
    :deep(.el-tree-node__expand-icon) { padding: 6px; }

    .canvasEntry {
      display: flex;
      align-items: center;
      gap: 8px;
      flex: 1;
      min-width: 0;
      height: 100%;
      padding-right: 4px;

      .folderIcon, .canvasIcon { flex-shrink: 0; color: var(--el-text-color-secondary); }
      .damagedIcon { flex-shrink: 0; color: var(--el-color-warning); }
      .damagedTag { flex-shrink: 0; color: var(--el-color-warning); font-size: 11px; }
      .entryName { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
      .nameEditor { flex: 1; min-width: 0; }
      .selectedIcon { flex-shrink: 0; color: var(--el-color-primary); }
      .moreButton { width: 24px; height: 24px; padding: 0; margin: 0; flex-shrink: 0; opacity: 0; }

      &:hover, &:focus-within { .moreButton { opacity: 1; } }
      @media (hover: none) { .moreButton { opacity: 1; } }
    }
  }

  .branchCanvasSection {
    margin-bottom: 6px;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--el-border-color-lighter);

    .branchCanvasTitle { color: var(--el-text-color-secondary); font-size: 12px; padding: 2px 4px 4px; }
    .branchCanvasEntry {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      gap: 8px;
      width: 100%;
      margin: 0;
      padding: 4px 8px;
      font-weight: normal;
      :deep(> span) { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; }
      .entryName { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; text-align: left; }
      .selectedIcon { flex-shrink: 0; color: var(--el-color-primary); }
    }
    .branchCanvasActive { color: var(--el-color-primary); }
    .branchCanvasDetails { margin: 2px 0 0; padding-left: 8px; font-size: 12px; }
  }
}

.moveTrigger {
  display: flex;
  align-items: center;
  width: 100%;
  .moveLabel { flex: 1; min-width: 132px; }
}

:global(.canvasActionMenu .deleteAction) { color: var(--el-color-warning); }

.moveDestinations {
  .el-button {
    display: flex;
    justify-content: flex-start;
    width: 100%;
    margin: 0;
    padding: 8px;
    font-weight: normal;
    :deep(> span) {
      display: block;
      text-align: left;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }
}

.menuExtension {
  position: absolute;
  top: calc(100% + 8px);
  left: 0;
}

.canvasMenu {
  margin-left: 0;
  min-width: 0;
  border-radius: 18px;
  border: 1px solid var(--line, var(--el-border-color-lighter));
  background: var(--surface, var(--el-bg-color));
  box-shadow: 0 10px 28px rgba(52, 18, 24, 0.1), 0 2px 6px rgba(52, 18, 24, 0.05);

  .menuContent {
    display: flex;
    align-items: center;
    gap: 4px;

    .el-divider { margin: 0 4px; }

    .workspaceNameInput {
      width: auto;
      height: 26px;
      min-width: 3em;
      max-width: 160px;
      font-size: 13px;
      font-weight: 600;

      &::after {
        content: var(--workspaceName);
        padding: 0 7px;
        white-space: pre;
        visibility: hidden;
      }

      :deep(.el-input__wrapper) {
        position: absolute;
        inset: 0;
        box-shadow: none;
        background: transparent;
      }

      :deep(.el-input__inner) {
        font-family: inherit;
        font-weight: inherit;
        letter-spacing: inherit;
      }
    }

    .canvasTrigger {
      min-width: 0;
      height: 26px;
      padding: 0 2px;
      font-size: 13px;
      font-weight: 600;
      :deep(> span) { display: flex; align-items: center; gap: 6px; min-width: 0; }
      span { min-width: 0; max-width: 160px; overflow: hidden; text-overflow: ellipsis; }
    }

  }
}

</style>
