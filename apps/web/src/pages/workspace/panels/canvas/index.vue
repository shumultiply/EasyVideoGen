<template>
  <div
    ref="canvasElement"
    class="canvas"
    :class="{ canvasUnselected: !canvasId, edgesHidden: !showEdges, handMode, multiSelectionMode: flow.multiSelectionActive.value, compositingEnabled: generalSettings.canvasCompositingEnabled }"
    :style="{ '--canvasEdgeColor': generalSettings.canvasEdgeColorMode === 'custom' ? generalSettings.canvasEdgeColor : 'var(--el-color-primary)' }"
    @dblclick="openNodeMenu"
    @wheel.capture="zoomCanvas"
    @gesturestart.capture="zoomCanvas"
    @gesturechange.capture="zoomCanvas"
    @gestureend.capture="zoomCanvas"
    @pointerdown.capture="updateCanvasSelection"
    @click.capture="updateCanvasSelection"
    @auxclick.capture="preventMiddleClick"
    @pointermove="pointerPosition = { x: $event.clientX, y: $event.clientY }; if (!$event.buttons) updateCanvasSelection($event)"
    @pointerleave="pointerPosition = undefined"
    @dragover="dragFilesOver"
    @drop="dropFiles">
    <vue-flow
      :id="runtimeKey"
      :onlyRenderVisibleElements="renderVisibleElements"
      :nodesDraggable="!canvasReadOnly"
      :node-types="nodeTypes"
      :snap-to-grid="snapEnabled"
      :snap-grid="[16, 16]"
      :min-zoom="0.2"
      :max-zoom="8"
      :nodesConnectable="!canvasReadOnly"
      :elementsSelectable="!canvasReadOnly"
      :connection-mode="ConnectionMode.Strict"
      :nodes-focusable="false"
      :edges-focusable="false"
      :edgesUpdatable="false"
      :elevate-nodes-on-select="true"
      :elevate-edges-on-select="false"
      :disable-keyboard-a11y="true"
      :selectNodesOnDrag="false"
      :auto-pan-on-node-drag="false"
      :auto-pan-on-connect="false"
      :zoom-on-double-click="false"
      :zoomOnScroll="false"
      :zoomOnPinch="active && !settingsVisible"
      :panOnScroll="active && !settingsVisible && !defaultWheelZoom"
      :panOnScrollSpeed="1"
      :panOnDrag="handMode ? true : defaultDragPan ? [0, 1] : [1]"
      :panOnScrollMode="PanOnScrollMode.Free"
      :delete-key-code="null"
      :selectionKeyCode="active && !settingsVisible && !handMode && selectionKeyPressed"
      :selectionMode="SelectionMode.Partial"
      :multi-selection-key-code="null"
      :zoomActivationKeyCode="zoomKeyPressed ? true : null"
      :pan-activation-key-code="null"
      v-model="flowData"
      @connect="addEdges"
      @edgeClick="showEdgeDisconnect"
      @paneClick="edgeDisconnect = undefined"
      @moveStart="edgeDisconnect = undefined"
      :default-edge-options="defaultEdgeOptions">
      <template v-for="type in remoteNodeTypes" :key="type" #[`node-${type}`]="nodeProps">
        <remoteNode
          v-bind="nodeProps"
          :component="nodeTypes[type]"
          :error="nodeErrors[type]"
          :loading="nodeLoads.has(type) || (nodeListLoading && !nodeTypes[type] && !nodeErrors[type])" />
      </template>
      <background v-if="canvasId" :gap="16" patternColor="var(--el-border-color)" />
      <div v-if="!project?.directory" class="canvasOverlay" role="status" @contextmenu.prevent @dragover.prevent @drop.prevent>
        <span>当前没有打开的项目，请先前往首页打开或新建项目。</span>
        <router-link class="canvasOverlayAction" to="/home">前往首页打开项目</router-link>
      </div>
      <div v-else-if="!canvasId" class="canvasOverlay" role="status" @contextmenu.prevent @dragover.prevent @drop.prevent>
        <!-- ACT: 没有可打开的画布时区分“损坏/加载失败”和真的没有画布，不能显示成空画布诱导新建顶替。 -->
        <template v-if="damagedCanvases.length">
          <span>项目里有 {{ damagedCanvases.length }} 个画布文件无法解析；原文件未被修改，也不会被自动覆盖：</span>
          <ul class="damagedCanvasList">
            <li v-for="canvas in damagedCanvases" :key="canvas.id">
              <strong>{{ canvas.id }}</strong><span>：{{ canvas.corruptReason || "JSON 无法解析" }}</span>
              <el-button text size="small" @click="backupDamagedCanvas(canvas.id)">另存备份</el-button>
            </li>
          </ul>
          <span>请先另存备份，再到“文档”面板打开原文件修复 JSON；也可以新建画布，损坏文件仍会保留在列表里。</span>
          <el-button type="primary" :loading="creatingEmptyCanvas" :disabled="creatingEmptyCanvas" @click="createCanvasFromEmptyState">新建画布</el-button>
        </template>
        <template v-else-if="canvasLoadError">
          <span>画布列表加载失败：{{ canvasLoadError }}</span>
          <el-button size="small" @click="reloadCanvasList">重试</el-button>
        </template>
        <template v-else>
          <span>当前项目还没有打开画布。可新建画布，或从左上角选择已有画布。</span>
          <el-button type="primary" :loading="creatingEmptyCanvas" :disabled="creatingEmptyCanvas" @click="createCanvasFromEmptyState">新建画布</el-button>
        </template>
      </div>
      <canvasEmpty
        v-if="active && !settingsVisible && !canvasReadOnly && project?.directory && canvasReady && !flow.getNodes.value.length"
        @addNode="addNodeAtPointer" />
      <canvasMenu ref="canvasMenuRef" v-model:canvasId="canvasId" v-model:readOnly="canvasReadOnly" :directory="project?.directory" :initialCanvasId="initialCanvasId" :activateCanvas="activateCanvas" :flushSave="flushCanvases ?? flushCanvasSave" :setHydrating="setCanvasHydrating">
        <assetLibrary ref="assetLibraryRef" v-model="assetsVisible" :directory="project?.directory" @sendToCanvas="sendAssetToCanvas" />
      </canvasMenu>
      <canvasControls
        v-if="canvasId"
        ref="canvasControlsRef"
        v-model:assetsVisible="assetsVisible"
        v-model:snapEnabled="snapEnabled"
        v-model:showEdges="showEdges"
        :canvasId="canvasId"
        :directory="project?.directory"
        :readOnly="canvasReadOnly"
        :zoomHint="zoomWheelHint"
        :batchHistory="canvasHistory.batch"
        @update:showEdges="edgeDisconnect = undefined" />
      <panel class="lineageDock" position="top-left" :style="lineageDockStyle" @dblclick.stop>
        <el-card class="lineageToggleCard" shadow="never" :bodyStyle="{ padding: '1px 4px' }">
          <el-button
            class="lineageToggle"
            text
            :type="lineageVisible ? 'primary' : 'default'"
            :aria-pressed="lineageVisible"
            :aria-label="translate('来源链')"
            @click="lineageVisible = !lineageVisible">
            <icon-timeline :size="14" aria-hidden="true" />
            <span class="lineageToggleText">{{ translate("来源链") }}</span>
          </el-button>
          <el-button
            class="lineageToggle"
            text
            :type="materialMappingVisible ? 'primary' : 'default'"
            :aria-pressed="materialMappingVisible"
            :aria-label="translate('素材对应')"
            @click="materialMappingVisible = !materialMappingVisible">
            <icon-users :size="14" aria-hidden="true" />
            <span class="lineageToggleText">{{ translate("素材对应") }}</span>
          </el-button>
        </el-card>
        <lineagePanel v-if="lineageVisible" @close="lineageVisible = false" />
      </panel>
      <nodeMenu
        :key="JSON.stringify(['nodeMenu', project?.directory, canvasId])"
        ref="nodeMenuRef"
        :remoteNodes="availableNodes"
        :disabled="!active || settingsVisible || canvasReadOnly || !project?.directory || !canvasReady"
        :pasteNode="pasteClipboardNode"
        :uploadFiles="canvasId && project?.directory && !canvasReadOnly ? selectFiles : undefined"
        :canUndo="canUndo"
        :canRedo="canRedo"
        :selectionBusy="selectionToolbarRef?.busy"
        :batchHistory="canvasHistory.batch"
        @duplicateSelection="selectionToolbarRef?.operate('duplicate')"
        @history="canvasHistory.commit"
        @undo="changeHistory('undo')"
        @redo="changeHistory('redo')" />
      <selectionToolbar
        :key="JSON.stringify(['selectionToolbar', project?.directory, canvasId])"
        ref="selectionToolbarRef"
        :batchHistory="canvasHistory.batch"
        :getSignal="() => canvasController.signal"
        :disabled="canvasReadOnly || !canvasId || !project?.directory"
        @delete="deleteSelectedNodes" />
      <nodeSearch ref="nodeSearchRef" :disabled="!active || settingsVisible || !canvasId || !project?.directory" />
    </vue-flow>
    <materialMapping
      v-if="materialMappingVisible && project?.directory"
      :nodes="flow.nodes.value"
      :directory="project.directory"
      :canvasId="canvasId"
      :apply="applyMaterialMapping"
      @close="materialMappingVisible = false" />
    <el-alert v-if="canvasReadOnly" class="canvasReadOnlyNotice" title="当前画布由更高版本创建，已只读打开；原文件不会被覆盖。请使用兼容版本编辑。" type="warning" :closable="false" showIcon />
    <!-- ACT: 仍有可打开画布时也要提示损坏文件，避免用户以为画布丢失。 -->
    <el-alert v-if="canvasId && damagedCanvases.length" class="canvasDamagedNotice" type="warning" :closable="false" showIcon>
      <template #title>{{ damagedCanvases.length }} 个画布文件无法解析，原文件未被修改，也不会被自动覆盖。</template>
      <div v-for="canvas in damagedCanvases" :key="canvas.id" class="damagedCanvasRow">
        <span class="damagedCanvasPath" :title="canvas.corruptReason">{{ canvas.id }}：{{ canvas.corruptReason || "JSON 无法解析" }}</span>
        <el-button text size="small" @click="backupDamagedCanvas(canvas.id)">另存备份</el-button>
      </div>
    </el-alert>
    <el-alert v-if="canvasConflictVisible" class="canvasConflictNotice" :title="canvasConflictMessage" type="warning" :closable="false" showIcon>
      <el-button text size="small" @click="reloadConflictingCanvas">{{ workspaceConflictActions.reload }}</el-button>
      <el-button text size="small" @click="saveConflictingCanvasCopy">{{ workspaceConflictActions.saveCopy }}</el-button>
    </el-alert>
    <el-alert v-if="canvasBridgeWriteBlocked && !canvasConflictVisible" class="canvasConflictNotice" :title="canvasBridgeWriteBlocked.message" type="warning" :closable="false" showIcon>
      <el-button text size="small" @click="reloadBlockedCanvas">重新载入画布</el-button>
    </el-alert>
    <el-dialog :modelValue="!!assetSelection" class="referenceAssetDialog" title="全局素材库" width="min(1200px, 88vw)" alignCenter appendToBody destroyOnClose @update:modelValue="finishAssetSelection()">
      <assetLibrary :modelValue="!!assetSelection" expanded :canSelect="canSelectAsset" :selecting="assetSelecting" @select="selectAsset" />
    </el-dialog>
    <teleport to="body">
      <el-button
        v-if="edgeDisconnect && findEdge(edgeDisconnect.id)"
        class="edgeDisconnect"
        type="warning"
        circle
        aria-label="断开连接"
        title="断开连接"
        :style="{ left: `${edgeDisconnect.x}px`, top: `${edgeDisconnect.y}px` }"
        @click.stop="
          removeEdges(edgeDisconnect.id);
          edgeDisconnect = undefined;
        "
        @mouseleave="edgeDisconnect = undefined">
        <icon-unlink :size="16" />
      </el-button>
    </teleport>
  </div>
</template>

<script setup lang="ts">
import { t, translate } from "@easyvideogen/i18n/vue";
import { computed, inject, markRaw, nextTick, onBeforeUnmount, onMounted, onScopeDispose, provide, ref, shallowReactive, shallowRef, watch, type ShallowRef } from "vue";
import axios from "axios";
import { debounce } from "lodash-es";
import { ElMessage, ElMessageBox } from "element-plus";
import { actualPlatform } from "@/lib/platform";
import { storeToRefs } from "pinia";
import { IconTimeline, IconUnlink, IconUsers } from "@tabler/icons-vue";
import * as vueRuntime from "vue";
import * as vueFlowRuntime from "@vue-flow/core";
import * as elementPlusRuntime from "element-plus";
import * as threeRuntime from "three";
import { runAgentLoop } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import "element-plus/dist/index.css";
import {
  VueFlow,
  Panel,
  PanOnScrollMode,
  ConnectionMode,
  SelectionMode,
  useVueFlow,
  isNode,
  type Node,
  type Edge,
  type GraphEdge,
  type GraphNode,
  type EdgeMouseEvent,
  type NodeTypesObject,
  type XYPosition,
} from "@vue-flow/core";
import { Background } from "@vue-flow/background";
import { rememberCanvasWriteRevision, useCanvasTools } from "./useCanvasTools";
import type { CanvasContext } from "@easyvideogen/tool-canvas/runtime";
import { loadNodeComponent } from "./loadNodeComponent";
import { useCanvasHistory, historyDataKey } from "./useCanvasHistory";
import { copyNodeToClipboard, copyNodesToClipboard, nodeClipboardCommand, readClipboardNodes } from "./nodeClipboard";
import { remapNodeReferences } from "./canvasFiles";
import { readClipboardFiles, readClipboardText, writeClipboardImage, writeClipboardText } from "@/lib/clipboard";
import saveFile from "@/lib/saveFile";
import { dropLegacyVideoInputEdges } from "./canvasFiles";
import { canvasSchemaVersion, readCanvas } from "./canvasMigration";
import { cascadeNodePosition } from "./nodePlacement";
import { isWorkspaceConflict, workspaceBaselineMissingMessage, workspaceConflictActions, workspaceConflictCode, workspaceConflictMessage } from "@/lib/workspaceConflict";
import nodeMenu from "./components/nodeMenu.vue";
import remoteNode from "./components/remoteNode.vue";
import canvasMenu from "./components/canvasMenu.vue";
import canvasControls from "./components/canvasControls.vue";
import canvasEmpty from "./components/canvasEmpty.vue";
import assetLibrary from "./components/assetLibrary.vue";
import groupNode from "./components/groupNode.vue";
import selectionToolbar from "./components/selectionToolbar.vue";
import nodeSearch from "./components/nodeSearch.vue";
import lineagePanel from "./lineagePanel.vue";
import materialMapping, { type MaterialMappingChange } from "./components/materialMapping.vue";
import { finishGroupDrag, getSelectionTree } from "./selectionNodes";
import type { NodeOutput } from "@easyvideogen/nodes-scaffold/values";
import { validateConnection, type NodeConnectionFeedback, type NodeHandle } from "@easyvideogen/nodes-scaffold/connection";
import { useNodeEvent } from "@easyvideogen/nodes-scaffold/nodeEvent";
import type { NodeDocumentContext, NodeDocumentState } from "@easyvideogen/nodes-scaffold/nodeDocument";
import { useNodeToolsContext } from "@easyvideogen/nodes-scaffold/nodeTools";
import { useWorkspaceStore } from "@/stores/workspace";
import { generalSettings } from "@/stores/settings";
import { getShortcutBindings, shortcutLabel, shortcutPressed, wheelZoomHint } from "@/lib/canvasShortcuts";
import { canvasCommandDefinitions, createCommandRegistry, type CommandContext } from "@/lib/commands";
import useWorkspaceFiles, { type WorkspaceWriteAuthority } from "@/lib/workspaceFiles";
import { dropCanvasFiles, getCanvasFileType, getClipboardMediaFiles, importCanvasFiles, isCanvasFileDrag } from "./canvasDrop";
import "@vue-flow/core/dist/style.css";
import "@vue-flow/core/dist/theme-default.css";
import "@vue-flow/minimap/dist/style.css";

const props = withDefaults(defineProps<{
  active?: boolean;
  settingsVisible?: boolean;
  runtimeKey?: string;
  initialCanvasId?: string;
  activateCanvas?: (canvasId: string, signal?: AbortSignal) => Promise<void>;
  resolveCanvasContext?: (canvasId: string) => CanvasContext | undefined;
  flushCanvases?: (action?: () => Promise<void>) => Promise<void>;
}>(), { active: true, settingsVisible: false });
const { project } = storeToRefs(useWorkspaceStore());

const canvasElement = ref<HTMLElement>();
const flowData = ref<(Node | Edge)[]>([]);
const canvasId = ref("");
const canvasReadOnly = ref(false);
const nodeMenuRef = ref<InstanceType<typeof nodeMenu>>();
const canvasMenuRef = ref<InstanceType<typeof canvasMenu>>();
/** ACT: 画布列表由画布宿主共享；损坏画布必须在这里可见并提示，不能只留在菜单内部。 */
type CanvasListEntry = { id: string; name: string; corrupt?: boolean; corruptReason?: string };
const canvasList = inject<ShallowRef<CanvasListEntry[]>>("canvasList", shallowRef<CanvasListEntry[]>([]));
const damagedCanvases = computed(() => canvasList.value.filter(canvas => canvas.corrupt));
const canvasLoadError = computed(() => canvasMenuRef.value?.loadError || "");
/** ACT: 损坏时只有明确的“另存备份”操作；绝不写回原损坏文件。 */
async function backupDamagedCanvas(canvasId: string) {
  try {
    await canvasMenuRef.value?.backupDamagedCanvas(canvasId);
  } catch (error) {
    ElMessage.warning(error instanceof Error ? error.message : "另存备份失败");
  }
}
/** ACT: 加载失败重试复用既有进入工作区的刷新路径，不另造画布状态修复逻辑。 */
function reloadCanvasList() {
  window.location.reload();
}
const creatingEmptyCanvas = ref(false);
const canvasControlsRef = ref<InstanceType<typeof canvasControls>>();
const selectionToolbarRef = ref<InstanceType<typeof selectionToolbar>>();
const nodeSearchRef = ref<InstanceType<typeof nodeSearch>>();
const nodeTypes = shallowRef<NodeTypesObject>({ canvasGroup: markRaw(groupNode) });
const nodeConfigs = shallowRef<Record<string, Record<string, unknown>>>({});
const nodeOptions = ref<{ type: string; label: string }[]>([]);
const nodeLoads = shallowReactive(new Map<string, Promise<void>>());
const nodeReloads = new Set<string>();
const nodeErrors = ref<Record<string, string>>({});
// ACT: 节点脚本首次加载失败必须让用户看到具体节点与原因；按“节点名 + 本次错误”去重，避免每次渲染刷屏。
const nodeLoadAlerts = new Set<string>();
const availableNodes = computed(() => nodeOptions.value.filter(node => nodeTypes.value[node.type] && !nodeErrors.value[node.type]));
const nodeListLoading = ref(true);
const remoteNodeTypes = computed(() => [
  ...new Set((flowData.value as { type?: string }[]).map((item) => item.type).filter((type): type is string => !!type?.startsWith("remote-"))),
]);
let loadRequest = 0;
const snapEnabled = ref(false);
const zoomKeyPressed = ref(false);
const panKeyPressed = ref(false);
const selectionKeyPressed = ref(false);
const defaultWheelZoom = computed(() => getShortcutBindings(generalSettings.value.canvasShortcuts.zoom).includes("None"));
// ACT: 缩放提示跟随当前缩放修饰键，手工改键后随设置即时刷新。
const zoomWheelHint = computed(() => wheelZoomHint(generalSettings.value.canvasShortcuts.zoom));
const defaultDragPan = computed(() => getShortcutBindings(generalSettings.value.canvasShortcuts.pan).includes("None"));
const selectedTool = defineModel<"move" | "hand">("selectedTool", { default: "move" });
const handMode = computed(() => props.active && !props.settingsVisible && (selectedTool.value === "hand" || panKeyPressed.value));
let pointerPosition: XYPosition | undefined;
const pressedCodes = new Set<string>();
let gestureScale: number | undefined;
let copyingNodes = false;
const showEdges = ref(true);
const assetsVisible = ref(false);
const lineageVisible = ref(false);
const materialMappingVisible = ref(false);
const assetLibraryRef = ref<InstanceType<typeof assetLibrary>>();
const lineageDockOffset = ref<number>();
const lineageDockStyle = computed(() => lineageDockOffset.value === undefined ? {} : { marginTop: `${lineageDockOffset.value}px` });
let lineageDockResizeObserver: ResizeObserver | undefined;
/** 素材库卡片是条件渲染的根节点，组件实例的 $el 可能仍是占位注释，只能按 DOM 取真实卡片。 */
function libraryCard() {
  return canvasElement.value?.querySelector<HTMLElement>(".assetLibrary");
}
function refreshLineageDockOffset() {
  const root = canvasElement.value;
  const library = libraryCard();
  if (!assetsVisible.value || !root || !library || !library.getBoundingClientRect().height) {
    lineageDockOffset.value = undefined;
    return;
  }
  const rootRect = root.getBoundingClientRect();
  const libraryRect = library.getBoundingClientRect();
  if (!libraryRect.height) return;
  // ACT: 素材库超过画布高度时实际底边已在视口外，偏移按画布下沿收敛，入口按钮仍可见。
  lineageDockOffset.value = Math.max(60, Math.min(Math.ceil(libraryRect.bottom - rootRect.top + 8), Math.max(60, rootRect.height - 44)));
}
watch(assetsVisible, async visible => {
  await nextTick();
  lineageDockResizeObserver?.disconnect();
  lineageDockResizeObserver = undefined;
  const library = libraryCard();
  if (visible && library && typeof ResizeObserver !== "undefined") {
    lineageDockResizeObserver = new ResizeObserver(refreshLineageDockOffset);
    lineageDockResizeObserver.observe(library);
  }
  refreshLineageDockOffset();
}, { flush: "post", immediate: true });
const edgeDisconnect = ref<{ id: string; x: number; y: number }>();
const flow = useVueFlow(props.runtimeKey);
const renderVisibleElements = computed(() => flow.nodes.value.length > 300);
const nodeDocument: NodeDocumentContext = { targets: shallowReactive(new Map()), mounts: new Map(), states: shallowReactive(new Map()) };
const canvasDirty = ref(false);
const canvasSaveError = ref("");
/** ACT: 最近一次成功落盘/装载的画布内容（不含 viewport）；用于判断回退后是否还需普通保存。 */
let lastSavedContentKey = "";
function currentCanvasContentKey() {
  const snapshot = toObject();
  return JSON.stringify({ nodes: snapshot.nodes, edges: snapshot.edges });
}
function canvasContentMatchesSaved() {
  return !!lastSavedContentKey && currentCanvasContentKey() === lastSavedContentKey;
}
const documentObservers = new Set<() => void>();
onScopeDispose(() => { for (const release of documentObservers) release(); });
provide("nodeDocument", nodeDocument);
let dragCopy: ReturnType<InstanceType<typeof selectionToolbar>["startDragCopy"]>;
flow.onNodeDragStart(({ event, nodes }) => {
  dragCopy = undefined;
  if (!props.active || props.settingsVisible) return;
  const shortcuts = generalSettings.value.canvasShortcuts;
  const withEdges = shortcutPressed(event, shortcuts.duplicateOnDrag, pressedCodes);
  if (withEdges || shortcutPressed(event, shortcuts.copyOnDrag, pressedCodes)) {
    dragCopy = selectionToolbarRef.value?.startDragCopy(nodes, withEdges);
  }
});
flow.onNodeDrag(() => dragCopy?.update());
flow.onNodeDragStop(({ nodes }) => {
  const copy = dragCopy;
  dragCopy = undefined;
  if (copy) copy.finish();
  else finishGroupDrag(flow.getNodes.value, nodes);
});
const canvasHistory = useCanvasHistory(flow, () =>
  project.value?.directory && canvasId.value ? JSON.stringify([project.value.directory, canvasId.value]) : ""
);
const { canUndo, canRedo } = canvasHistory;
provide("batchCanvasHistory", canvasHistory.batch);
const getNodeTools = useNodeToolsContext();
const { addNodes, addEdges, removeEdges, findEdge, findNode, setNodes, setEdges, setViewport, toObject, viewport, screenToFlowCoordinate } = flow;
function nodeImageUrl(node: Node) {
  // ACT: active 版本才是后续生成读取的真实素材；输出可能尚未同步，不能只看 outputs。
  const versions = (node.data as { versions?: { state?: unknown; media?: { url?: unknown } }[] } | undefined)?.versions;
  const active = versions?.find(version => version.state === "active");
  if (typeof active?.media?.url === "string" && active.media.url) return active.media.url;
  const outputs = node.data?.outputs as Record<string, { dataType?: string; value?: { url?: unknown } }> | undefined;
  for (const output of Object.values(outputs ?? {})) {
    if (output?.dataType === "IMAGE" && typeof output.value?.url === "string" && output.value.url) return output.value.url;
  }
  return "";
}

async function applyMaterialMapping(changes: MaterialMappingChange[]) {
  const controller = new AbortController();
  // ACT: 只改真实元素节点上的 active 图片与显示名；分镜引用不变，后续生成直接读取这些节点。
  // 不新建旁路图片节点、不加无人消费的装饰连线，失败原样抛给素材面板，由它决定是否关闭。
  for (const change of changes) {
    controller.signal.throwIfAborted();
    const target = findNode(change.elementNodeId);
    if (!target) throw new Error("素材对应的目标节点已不存在，请重新打开素材对应");
    const type = target.type ?? "";
    const isCharacterAnchor = type.endsWith("characterAnchorNode");
    // ACT: 人物身份每次确认都必须可证明；即使选择的还是同一张图、只改显示名，也不能跳过 characterId 校验。
    if (isCharacterAnchor) {
      const characterId = (target.data as { characterId?: unknown }).characterId;
      if (typeof characterId !== "string" || !characterId.trim()) {
        throw new Error(`人物节点「${String(target.data.label ?? target.id)}」没有 characterId，无法证明人物身份；请先创建或选择角色`);
      }
    }
    // ACT: 场景/道具类别写入持久化字段，改名或重新绑定图片都不会改变身份；旧节点没有该字段时不猜。
    if ((change.category === "scene" || change.category === "prop")
      && (type.endsWith("imageNode") || type.endsWith("imageGenerationNode"))) {
      (target.data as Record<string, unknown>).materialCategory = change.category;
    }
    if (nodeImageUrl(target) !== change.imagePath) {
      if (isCharacterAnchor) {
        await getNodeTools().call({ nodeId: target.id, name: "node:adoptReference", args: { path: change.imagePath } }, controller.signal);
      } else if (type.endsWith("imageNode")) {
        await getNodeTools().call({ nodeId: target.id, name: "node:setImage", args: { path: change.imagePath, mimeType: change.mimeType } }, controller.signal);
      } else {
        throw new Error(`节点「${String(target.data.label ?? target.id)}」不是图片节点或角色锚点，无法绑定素材；请让 Agent 把图片绑定到分镜引用的图片节点`);
      }
    }
    // ACT: 只改显示名时保持原绑定；label 与引用/文件路径相互独立。
    target.data.label = change.label;
  }
}

provide("copyNodeToClipboard", async (node: Parameters<typeof copyNodeToClipboard>[0]) => {
  const directory = project.value?.directory;
  if (!directory) throw new Error("请先选择工作目录");
  if (await copyImageNodeToClipboard(directory, node)) return;
  await copyNodeToClipboard(node, directory);
});
provide("copyLabel", writeClipboardText);
provide("retainNodeFiles", true);
provide("selectionConnection", shallowRef<NodeConnectionFeedback>());
provide("saveNodeToAssets", (label: string, outputs: { label: string; output: NodeOutput }[]) => assetLibraryRef.value?.openSave(label, outputs));
let canvasController = new AbortController();
let workspaceController = new AbortController();
type AssetReference = { source: string; sourceHandle: string };
type AssetSelection = { target: GraphNode; targetHandleId: string; directory: string; sourceId: string; controller: AbortController; signal: AbortSignal; resolve: (reference?: AssetReference) => void };
const assetSelection = shallowRef<AssetSelection>();
const assetSelecting = ref(false);
provide("selectNodeAsset", (targetId: string, targetHandleId: string) => {
  finishAssetSelection();
  const target = findNode(targetId);
  const directory = project.value?.directory;
  if (!target || !directory || !props.active || canvasReadOnly.value || !canvasId.value) return Promise.resolve(undefined);
  return new Promise<AssetReference | undefined>(resolve => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, canvasController.signal, workspaceController.signal]);
    assetSelection.value = { target, targetHandleId, directory, sourceId: crypto.randomUUID(), controller, signal, resolve };
    signal.addEventListener("abort", () => {
      if (assetSelection.value?.signal === signal) finishAssetSelection();
    }, { once: true });
  });
});
function finishAssetSelection(reference?: AssetReference) {
  const selection = assetSelection.value;
  assetSelection.value = undefined;
  assetSelecting.value = false;
  selection?.controller.abort();
  selection?.resolve(reference);
}
watch(() => assetSelection.value && (!props.active || props.settingsVisible || assetSelection.value.directory !== project.value?.directory
  || findNode(assetSelection.value.target.id) !== assetSelection.value.target), invalid => {
  if (invalid) finishAssetSelection();
});
onScopeDispose(() => finishAssetSelection());

function assetConnection(type: string, selection: AssetSelection, source?: GraphNode) {
  const target = selection.target;
  if (selection.signal.aborted || findNode(target.id) !== target || !flow.nodesConnectable.value || target.connectable === false) return;
  const sourceNode = source ?? { ...target, id: selection.sourceId, type, data: { handles: (nodeTypes.value[type] as { handles?: NodeHandle[] })?.handles }, connectable: true };
  const nodes = source ? flow.getNodes.value : [...flow.getNodes.value, sourceNode];
  return (sourceNode.data.handles as NodeHandle[] | undefined)?.filter(handle => handle.type === "source")
    .map(handle => ({ source: sourceNode.id, sourceHandle: handle.id, target: target.id, targetHandle: selection.targetHandleId }))
    .find(connection => sourceNode.connectable !== false && validateConnection(connection, { sourceNode, targetNode: target, nodes, edges: flow.getEdges.value }));
}

function canSelectAsset(entry: { name: string; type: string }) {
  const selection = assetSelection.value;
  const { type } = getCanvasFileType({ name: entry.name, type: "" });
  return !!selection && entry.type === "file" && !!type && availableNodes.value.some(node => node.type === type) && !!assetConnection(type, selection);
}

async function selectAsset(entry: { name: string; path: string; type: string }) {
  const selection = assetSelection.value;
  if (canvasReadOnly.value || !selection || assetSelecting.value || !canSelectAsset(entry)) return;
  assetSelecting.value = true;
  try {
    const { data } = await axios.get<Blob>("/api/assets/read", { params: { path: entry.path }, responseType: "blob", signal: selection.signal });
    selection.signal.throwIfAborted();
    await canvasHistory.batch(async () => {
      let importedId: string | undefined;
      let created: GraphNode | undefined;
      let connected = false;
      const target = selection.target;
      const position = { x: target.computedPosition.x - 440, y: target.computedPosition.y };
      try {
        [importedId] = await importCanvasFiles([new File([data], entry.name, { type: data.type })], position, {
          directory: selection.directory, availableNodes: availableNodes.value, signal: selection.signal, flow,
        });
        if (!importedId) return;
        created = findNode(importedId);
        await nextTick();
        if (!created || findNode(importedId) !== created) throw new Error("素材节点已移除，请重新选择");
        await useNodeEvent(importedId, flow).emit("save");
        selection.signal.throwIfAborted();
        const connection = assetConnection(created.type ?? "", selection, created);
        if (!connection) throw new Error("当前节点无法引用该素材");
        const width = created.dimensions.width || 360;
        created.position.x = target.computedPosition.x - width - 80;
        addEdges(connection);
        connected = true;
        finishAssetSelection({ source: importedId, sourceHandle: connection.sourceHandle });
      } finally {
        if (importedId && !connected) {
          if (created && findNode(importedId) === created) flow.removeNodes(importedId, true);
          await useWorkspaceFiles(selection.directory).remove(`assets/${importedId}`, true).catch(cleanupError => {
            if (cleanupError?.response?.data?.data?.code !== "ENOENT") ElMessage.warning(cleanupError?.response?.data?.message || cleanupError.message);
          });
        }
      }
    });
  } catch (error) {
    if (!selection.signal.aborted) ElMessage.warning(axios.isAxiosError<{ message: string }>(error) ? error.response?.data.message || error.message : (error as Error).message);
  } finally {
    if (assetSelection.value === selection) assetSelecting.value = false;
  }
}
const canvasReady = computed(() => !!canvasId.value && !nodeListLoading.value && nodeLoads.size === 0);
const createCanvasContext = useCanvasTools({
  availableNodes,
  flushSave: authority => flushCanvasSave(undefined, authority),
  // ACT: 桥接写操作执行期间暂停无身份自动保存，身份保存失败时由调用方抛回服务端。
  beginWrite: beginCanvasBridgeWrite,
  endWrite: endCanvasBridgeWrite,
  isReadOnly: () => canvasReadOnly.value,
  menu() {
    if (!canvasMenuRef.value) throw new Error("画布菜单尚未就绪");
    return canvasMenuRef.value;
  },
  getCanvasBinding: () => ({ id: canvasId.value, signal: canvasController.signal }),
  isReady: () => canvasReady.value && !canvasMenuRef.value?.loadError,
  resolveCanvasContext: id => props.resolveCanvasContext?.(id),
  writeBlockedKind: () => canvasBridgeWriteBlocked.value?.kind ?? null,
  // ACT: 被拒写已回退内存（仅 rejected；结果不明仍须重新载入核对）后恢复普通自动保存，不让一次参数错误长期阻断用户编辑。
  writeRolledBack: () => {
    if (canvasBridgeWriteBlocked.value?.kind !== "rejected") return;
    canvasBridgeWriteBlocked.value = null;
    canvasSaveError.value = "";
    saveError = undefined;
    // ACT: 回退后内容与已落盘版本一致时不再触发普通保存；用户并发编辑仍在时继续保存它们。
    if (canvasContentMatchesSaved()) {
      canvasDirty.value = false;
      return;
    }
    scheduleCanvasSave();
  },
  writeUnconfirmed: () => {
    if (canvasBridgeWriteBlocked.value?.kind === "unconfirmed") return;
    const message = "画布写入结果待核对，请重新载入画布后再编辑";
    canvasBridgeWriteBlocked.value = { kind: "unconfirmed", message };
    canvasSaveError.value = message;
  },
  refreshCanvasFromDisk: async (expectedRevision, signal) => {
    const directory = project.value?.directory;
    const fileName = canvasId.value;
    if (!directory || !fileName || canvasConflict || reloadingCanvas || bridgeWriteCount > 0 || savePaused) return;
    const localRevision = canvasMenuRef.value?.getCanvasRevision(fileName) ?? "";
    if (localRevision === expectedRevision) return;
    // ACT: 本地有未保存内容时不能按磁盘覆盖；保留用户修改，待保存/重载流程处理冲突。
    if (!canvasContentMatchesSaved()) return;
    signal.throwIfAborted();
    await reloadCanvasFromDisk(directory, fileName);
  },
});
function getCanvasContext() {
  return canvasId.value || canvasMenuRef.value?.initialized ? createCanvasContext(canvasId.value, canvasController.signal, workspaceController.signal) : undefined;
}
provide("canvas", getCanvasContext);
defineExpose({ canvasId, canvasReady, getCanvasContext, addNodeAtPointer, readDocumentNode, saveDocumentNode, mountDocumentNode, observeDocumentNode, prepareCanvasDelete, flushSave: flushCanvasSave, cancelSave: cancelCanvasSave,
  getRecoveryRevision: () => canvasMenuRef.value?.getCanvasRevision(canvasId.value) ?? "",
  openNodeSearch: () => nodeSearchRef.value?.open(),
  exportCanvasWorkflow,
  syncCanvasPath: (previous: string, target: string) => canvasMenuRef.value?.syncCanvasPath(previous, target),
  getMentionNodes: () => flow.nodes.value, findMentionNode: flow.findNode,
  getRetainedNodes: canvasHistory.getRetainedNodes,
  get canvasListReady() { return canvasMenuRef.value?.initialized ?? false; },
  get readOnly() { return canvasReadOnly.value; }, get saveBusy() { return savePaused; }, get loadError() { return canvasMenuRef.value?.loadError ?? ""; },
  get writeBlocked() { return canvasBridgeWriteBlocked.value; },
  reloadBlockedFromDisk,
});

async function exportCanvasWorkflow() {
  if (!canvasId.value) throw new Error("当前没有可导出的画布");
  await flushCanvasSave();
  const snapshot = toObject();
  const base = canvasId.value.split("/").pop()?.replace(/\.json$/i, "") || "canvas";
  await saveFile(new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" }), `${base}.json`);
}

async function prepareCanvasDelete() {
  if (canvasReadOnly.value) throw new Error("高版本画布已只读打开，不能删除");
  const directory = project.value?.directory;
  const fileName = canvasId.value;
  const nodes = [...flow.getNodes.value];
  const signal = AbortSignal.any([workspaceController.signal, canvasController.signal]);
  function checkCanvas() {
    signal.throwIfAborted();
    if (!directory || directory !== project.value?.directory || !fileName || fileName !== canvasId.value) {
      throw new Error("工作区或画布已切换，请重新删除");
    }
  }
  checkCanvas();
  await nextTick();
  checkCanvas();
  // 宿主已暂停画布保存；这里只执行节点生命周期，文件删除成功后由宿主取消保存并卸载。
  for (const node of nodes) {
    if (flow.findNode(node.id) !== node) throw new Error("画布节点已变化，请重新删除");
    await useNodeEvent(node.id, flow).emit("delete");
    checkCanvas();
    if (flow.findNode(node.id) !== node) throw new Error("画布节点已变化，请重新删除");
  }
  if (flow.getNodes.value.length !== nodes.length || nodes.some(node => flow.findNode(node.id) !== node)) {
    throw new Error("画布节点已变化，请重新删除");
  }
}

type DocumentNodeData = { label?: string; handles?: NodeHandle[]; outputs?: Record<string, NodeOutput | undefined>; textPath?: string };

function checkDocumentDirectory(directory: string) {
  if (!directory || directory !== project.value?.directory) throw new Error("工作目录已切换，请重新打开节点");
}

function observeDocumentNode(directory: string, canvasPath: string, nodeId: string, onState: (state: NodeDocumentState) => void) {
  checkDocumentDirectory(directory);
  if (canvasId.value !== canvasPath || !findNode(nodeId)) throw new Error("节点不存在，请刷新文件树");
  const stop = watch((): NodeDocumentState => {
    const node = findNode(nodeId);
    const state = nodeDocument.states.get(nodeId);
    return { dirty: !!node && (canvasDirty.value || !!state?.dirty),
      error: state?.error || canvasSaveError.value || (node && nodeErrors.value[node.type]) || "", deleted: !node };
  }, onState, { immediate: true, flush: "sync" });
  const release = () => { stop(); documentObservers.delete(dispose); };
  const dispose = () => { onState({ dirty: false, error: "", deleted: true }); release(); };
  documentObservers.add(dispose);
  return {
    release,
    async flushSave() {
      checkDocumentDirectory(directory);
      if (!findNode(nodeId)) throw new Error("节点已删除，请刷新文件树");
      await flushCanvasSave();
    },
  };
}

async function mountDocumentNode(directory: string, canvasPath: string, nodeId: string, target: HTMLElement) {
  checkDocumentDirectory(directory);
  if (canvasId.value !== canvasPath) throw new Error("画布已切换，请重新打开节点");
  await nextTick();
  checkDocumentDirectory(directory);
  const node = findNode(nodeId);
  if (!node) throw new Error("节点已删除，请刷新文件树");
  if (nodeErrors.value[node.type]) throw new Error(nodeErrors.value[node.type]);
  const mount = nodeDocument.mounts.get(nodeId);
  if (!mount) throw new Error("当前节点未提供文档视图，请确认节点正常加载并更新节点插件");
  const release = mount(target);
  try {
    await nextTick();
    checkDocumentDirectory(directory);
    if (!target.isConnected || !target.querySelector(".documentNode")) throw new Error("节点文档视图加载失败，请重新打开节点");
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function documentHandles(node: Node<DocumentNodeData>) {
  const handles = node.data?.handles;
  if (Array.isArray(handles) && handles.length) {
    return handles.filter(
      (handle) =>
        handle &&
        typeof handle.id === "string" &&
        handle.type === "source" &&
        (Array.isArray(handle.dataType) ? handle.dataType.includes("STRING") : handle.dataType === "STRING")
    );
  }
  return Object.entries(node.data?.outputs ?? {}).flatMap(([id, output]) => (output?.dataType === "STRING" ? [{ id, label: id }] : []));
}

async function readDocumentCanvas(directory: string, canvasPath: string, nodeId: string) {
  checkDocumentDirectory(directory);
  const files = useWorkspaceFiles(directory);
  const source = await files.readJson<unknown>(canvasPath);
  checkDocumentDirectory(directory);
  const { data: canvas, readOnly } = readCanvas(source);
  const node = canvas.nodes.find((item) => item && item.id === nodeId);
  if (!node) throw new Error("节点已删除，请刷新文件树");
  if (node.data !== undefined && (!node.data || typeof node.data !== "object" || Array.isArray(node.data))) throw new Error("节点数据无效");
  const liveNode = canvasId.value === canvasPath ? findNode(nodeId) : undefined;
  if (canvasId.value === canvasPath && !liveNode) throw new Error("节点已删除，请刷新文件树");
  const textPath = node.data?.textPath;
  if (
    textPath !== undefined &&
    (typeof textPath !== "string" ||
      !textPath.trim() ||
      /^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(textPath) ||
      textPath.includes("\0") ||
      textPath.split(/[\\/]/).includes(".."))
  )
    throw new Error("文本文件路径必须位于工作区内");
  return { files, canvas, node, liveNode, textPath, readOnly };
}

async function readDocumentNode(directory: string, canvasPath: string, nodeId: string) {
  checkDocumentDirectory(directory);
  await flushCanvasSave();
  const { files, node, liveNode, textPath } = await readDocumentCanvas(directory, canvasPath, nodeId);
  const source = liveNode ?? node;
  const handles = documentHandles(source);
  const storedText = textPath === undefined ? undefined : await files.readText(textPath);
  checkDocumentDirectory(directory);
  return {
    label: typeof source.data?.label === "string" ? source.data.label : nodeId,
    outputs: handles.map((handle) => {
      const output = source.data?.outputs?.[handle.id];
      return {
        id: handle.id,
        label: handle.label || handle.id,
        text: output?.dataType === "STRING" && typeof output.value === "string" ? output.value : storedText ?? "",
      };
    }),
  };
}

async function saveDocumentNode(directory: string, canvasPath: string, nodeId: string, handleId: string, text: string, expectedText?: string) {
  checkDocumentDirectory(directory);
  await flushCanvasSave(async () => {
    const { files, canvas, node, liveNode, textPath, readOnly } = await readDocumentCanvas(directory, canvasPath, nodeId);
    if (readOnly) throw new Error("高版本画布已只读打开，不能保存节点文档");
    if (!documentHandles(liveNode ?? node).some((handle) => handle.id === handleId)) throw new Error("文本输出已删除，请重新打开节点");
    if (expectedText !== undefined) {
      const output = (liveNode ?? node).data?.outputs?.[handleId];
      const currentText = output?.dataType === "STRING" && typeof output.value === "string" ? output.value : textPath === undefined ? "" : await files.readText(textPath);
      if (currentText !== expectedText) throw new Error("文档内容已变化，请重新读取后编辑");
    }
    if (liveNode?.type === "remote-textNode") {
      await getNodeTools().call({ nodeId, name: "node:setText", args: { text } }, canvasController.signal);
      checkDocumentDirectory(directory);
      // 节点工具已同步输出并排队保存；等待期间用户可能继续编辑，不能再写入旧文本快照。
      return;
    }
    if (liveNode && canvasId.value === canvasPath && findNode(nodeId) === liveNode) {
      const output = liveNode.data.outputs?.[handleId];
      if (output?.dataType === "STRING") output.value = text;
      else if (textPath === undefined) (liveNode.data.outputs ??= {})[handleId] = { dataType: "STRING", value: text };
    }
    canvasMenuRef.value?.syncDocumentNode(canvasPath, nodeId, handleId, text, textPath === undefined);
    if (textPath !== undefined) {
      await files.write(textPath, text);
    } else {
      const data = (node.data ??= {});
      const output = data.outputs?.[handleId];
      if (output?.dataType === "STRING") output.value = text;
      else (data.outputs ??= {})[handleId] = { dataType: "STRING", value: text };
      const nextRevision = await files.writeJsonSnapshot(canvasPath, { ...canvas, schemaVersion: canvasSchemaVersion }, canvasMenuRef.value?.getCanvasRevision(canvasPath) ?? "");
      if (nextRevision) canvasMenuRef.value?.setCanvasRevision(nextRevision, canvasPath);
    }
    checkDocumentDirectory(directory);
  });
}

function showEdgeDisconnect({ event, edge }: EdgeMouseEvent) {
  if (!(event instanceof MouseEvent)) return;
  event.stopPropagation();
  edgeDisconnect.value = { id: edge.id, x: event.clientX, y: event.clientY };
}

function canvasFileDropReason(target: EventTarget | null) {
  if (!project.value?.directory) return "文件未导入：当前没有打开的项目，请先打开或新建项目，再将文件拖到画布空白处。";
  if (!canvasId.value) return "文件未导入：当前没有打开的画布，请先新建或打开画布，再将文件拖到画布空白处。";
  if (props.settingsVisible) return "文件未导入：当前设置面板不接受文件，请关闭设置面板后拖到画布空白处。";
  if (canvasReadOnly.value) return "文件未导入：当前画布为只读，请在可编辑的画布空白处重试。";
  if (!(target instanceof Element) || !target.closest(".vue-flow__pane")) return "文件未导入：这里不能放置文件，请拖到画布空白处重试。";
  return "";
}

function dragFilesOver(event: DragEvent) {
  if (!props.active || !isCanvasFileDrag(event)) return;
  event.preventDefault();
  event.dataTransfer!.dropEffect = "copy";
}

async function dropFiles(event: DragEvent) {
  if (!props.active || !isCanvasFileDrag(event)) return;
  event.preventDefault();
  const reason = canvasFileDropReason(event.target);
  if (reason) {
    ElMessage.warning(reason);
    return;
  }
  const directory = project.value?.directory;
  if (!directory) return;
  try {
    await canvasHistory.batch(() => dropCanvasFiles(event, { directory, availableNodes: availableNodes.value, signal: canvasController.signal, flow }));
  } catch (error) {
    ElMessage.warning(error instanceof Error ? error.message : "文件导入失败");
  }
}

function handleSettingsFileDrop(event: DragEvent) {
  if (!props.settingsVisible || !isCanvasFileDrag(event) || event.defaultPrevented) return;
  event.preventDefault();
  event.dataTransfer!.dropEffect = "copy";
  if (event.type === "drop") ElMessage.warning(canvasFileDropReason(event.target));
}

function setSettingsFileDropGuard(visible: boolean) {
  if (visible) {
    window.addEventListener("dragover", handleSettingsFileDrop);
    window.addEventListener("drop", handleSettingsFileDrop);
  } else {
    window.removeEventListener("dragover", handleSettingsFileDrop);
    window.removeEventListener("drop", handleSettingsFileDrop);
  }
}
watch(() => props.settingsVisible, setSettingsFileDropGuard, { immediate: true });
onScopeDispose(() => setSettingsFileDropGuard(false));

function selectFiles(position: { x: number; y: number }) {
  const directory = project.value?.directory;
  if (!props.active || props.settingsVisible || canvasReadOnly.value || !canvasId.value || !directory) return;
  const context = { directory, availableNodes: availableNodes.value, signal: canvasController.signal, flow };
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.onchange = async () => {
    const files = Array.from(input.files ?? []);
    if (!files.length || context.signal.aborted) return;
    try {
      await canvasHistory.batch(async () => { await importCanvasFiles(files, position, context); });
    } catch (error) {
      ElMessage.warning(error instanceof Error ? error.message : "文件导入失败");
    }
  };
  input.click();
}

async function sendAssetToCanvas(entry: { name: string; path: string; type: string }) {
  const directory = project.value?.directory;
  if (!props.active || props.settingsVisible || canvasReadOnly.value || !canvasId.value || !directory || entry.type !== "file") return;
  const rect = canvasElement.value?.getBoundingClientRect();
  const position = cascadeNodePosition(flow.getNodes.value, rect ? screenToFlowCoordinate({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }) : { x: 40, y: 40 });
  try {
    const { data } = await axios.get<Blob>("/api/assets/read", { params: { path: entry.path }, responseType: "blob", signal: canvasController.signal });
    const file = new File([data], entry.name, { type: data.type });
    await canvasHistory.batch(async () => { await importCanvasFiles([file], position, { directory, availableNodes: availableNodes.value, signal: canvasController.signal, flow }); });
  } catch (error) {
    if (!canvasController.signal.aborted) {
      ElMessage.warning(axios.isAxiosError<{ message: string }>(error) ? error.response?.data.message || error.message : error instanceof Error ? error.message : "文件导入失败");
    }
  }
}

function openNodeMenu(event: MouseEvent) {
  if (event.target instanceof Element && event.target.classList.contains("vue-flow__pane")) nodeMenuRef.value?.openMenu(event, true);
}

async function createCanvasFromEmptyState() {
  const menu = canvasMenuRef.value;
  if (!menu || creatingEmptyCanvas.value) return;
  creatingEmptyCanvas.value = true;
  try {
    await menu.addCanvas();
  } catch (error) {
    ElMessage.warning(error instanceof Error ? error.message : "新建画布失败");
  } finally {
    creatingEmptyCanvas.value = false;
  }
}

function addNodeAtPointer() {
  if (!props.active || props.settingsVisible || canvasReadOnly.value || !project.value?.directory || !canvasReady.value) return;
  const rect = canvasElement.value?.getBoundingClientRect();
  if (!rect) return;
  const position = pointerPosition ?? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  void nodeMenuRef.value?.openMenu(new MouseEvent("contextmenu", { clientX: position.x, clientY: position.y }), true);
}

async function changeHistory(direction: "undo" | "redo") {
  try {
    await canvasHistory[direction]();
    edgeDisconnect.value = undefined;
  } catch (error) {
    ElMessage.warning(
      axios.isAxiosError<{ message?: string }>(error)
        ? error.response?.data.message || "恢复画布失败"
        : error instanceof Error
        ? error.message
        : "恢复画布失败"
    );
  }
}

let saving = Promise.resolve();
let flushing = Promise.resolve();
let saveError: unknown;
let savePaused = false;
let saveCancelled = false;
let changedWhilePaused = false;
let saveRevision = 0;
let saveGeneration = 0;
let canvasConflict = false;
// ACT: Agent 桥接写操作执行期间暂停自动/去抖保存；计数支持并行生成调用。
let bridgeWriteCount = 0;
const canvasConflictVisible = ref(false);
// ACT: EEXIST（本次没有基线）与 ESTALE（文件真被别人改过）要分开说，前者重载即可继续，后者才需要取舍。
const canvasConflictMessage = ref(workspaceConflictMessage);
// ACT: 桥接写失败后阻断普通自动保存，避免把“服务端判未执行/结果不明”的内容无身份写盘；明确重新载入后解除。
const canvasBridgeWriteBlocked = ref<{ kind: "rejected" | "unconfirmed"; message: string } | null>(null);
const conflictingCanvas = shallowRef<{ directory: string; fileName: string }>();
let reloadingCanvas = false;
const saveCanvas = debounce((directory: string, fileName: string) => {
  const flow = toObject();
  const revision = saveRevision;
  const generation = saveGeneration;
  // ACT: 同页保存按顺序完成，防止慢请求覆盖后续修改；跨窗口并发由 revision 条件写入校验。
  saving = saving.then(async () => {
    // ACT: 桥写进行中或被拒绝/结果不明时禁止无身份自动保存，避免把磁盘基线推进到身份写登记的版本之后。
    if (canvasConflict || canvasBridgeWriteBlocked.value || bridgeWriteCount > 0 || generation !== saveGeneration) return;
    try {
      // 在实际写入前读取上一笔保存产生的新 revision，避免同窗口连续保存自我冲突。
      const expectedRevision = canvasMenuRef.value?.getCanvasRevision(fileName) ?? "";
      const nextRevision = await useWorkspaceFiles(directory).writeJsonSnapshot(fileName, { easyvideogenCanvas: true, schemaVersion: canvasSchemaVersion, nodes: flow.nodes, edges: flow.edges, viewport: flow.viewport }, expectedRevision);
      if (nextRevision) canvasMenuRef.value?.setCanvasRevision(nextRevision, fileName);
      lastSavedContentKey = JSON.stringify({ nodes: flow.nodes, edges: flow.edges });
      saveError = undefined;
      canvasSaveError.value = "";
      if (revision === saveRevision) canvasDirty.value = false;
    } catch (err) {
      if (isCanvasConflict(err)) {
        canvasConflict = true;
        saveGeneration++;
        saveError = err;
        conflictingCanvas.value = { directory, fileName };
        showCanvasConflict(err);
        canvasSaveError.value = canvasConflictMessage.value;
        return;
      }
      saveError = err;
      canvasSaveError.value = axios.isAxiosError<{ message?: string }>(err) ? err.response?.data.message || err.message : err instanceof Error ? err.message : "画布保存失败";
      ElMessage.warning(
        axios.isAxiosError<{ message?: string }>(err)
          ? err.response?.data.message || "画布保存失败"
          : err instanceof Error
          ? err.message
          : "画布保存失败"
      );
    }
  });
}, 500);

function isCanvasConflict(error: unknown) {
  return isWorkspaceConflict(error);
}

function showCanvasConflict(error: unknown) {
  canvasConflictMessage.value = workspaceConflictCode(error) === "EEXIST" ? workspaceBaselineMissingMessage : workspaceConflictMessage;
  canvasConflictVisible.value = true;
}

/**
 * ACT: 工作区写入口在真正落盘前拒绝的桥接错误码（基线、身份、代次、目标不符与并发新建冲突）。
 * 这些失败不是用户保存冲突：Agent 重新读取画布后即可用新基线重试，不能进入冲突弹窗/重载流程。
 */
const bridgeWriteRejectionCodes = new Set([
  "AGENT_BRIDGE_BASE_MISMATCH", "AGENT_BRIDGE_OP_UNKNOWN", "AGENT_BRIDGE_OP_NOT_DISPATCHED",
  "AGENT_BRIDGE_OP_STALE_GENERATION", "AGENT_BRIDGE_KIND_MISMATCH", "AGENT_BRIDGE_SESSION_MISMATCH",
  "AGENT_BRIDGE_TARGET_MISMATCH", "AGENT_BRIDGE_OP_IDENTITY_CONFLICT", "AGENT_BRIDGE_OP_IDENTITY_INVALID",
  "AGENT_BRIDGE_IDENTITY_INCOMPLETE", "WORKSPACE_INTERNAL_RECORD", "ESTALE", "EEXIST",
]);

/** 服务端 4xx 业务码在响应体 data.code；本地错误没有响应体时返回 undefined。 */
function workspaceResponseCode(error: unknown) {
  const code = (error as { response?: { data?: { data?: { code?: unknown } } } } | undefined)?.response?.data?.data?.code;
  return typeof code === "string" && code ? code : undefined;
}

function bridgeWriteRejection(error: unknown) {
  const code = workspaceResponseCode(error) ?? (typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : undefined);
  return code && bridgeWriteRejectionCodes.has(code) ? code : undefined;
}

function workspaceErrorMessage(error: unknown, fallback: string) {
  return axios.isAxiosError<{ message?: string }>(error) ? error.response?.data.message || error.message : error instanceof Error ? error.message : fallback;
}

/** ACT: 桥写失败分类：结果不明与写前拒绝都必须阻断后续无身份保存，等待重新载入核对。 */
function classifyBridgeWriteFailure(error: unknown): "rejected" | "unconfirmed" {
  const code = (error as { code?: string } | undefined)?.code;
  if (code === "BRIDGE_WRITE_UNKNOWN") return "unconfirmed";
  if (typeof code === "string" && (code.startsWith("AGENT_BRIDGE_") || code === "BRIDGE_WRITE_REJECTED" || code === "BRIDGE_IDENTITY_MISSING")) return "rejected";
  if (axios.isAxiosError(error)) return !error.response || error.response.status >= 500 ? "unconfirmed" : "rejected";
  // 本地执行前校验/参数错误没有副作用。
  return "rejected";
}

function setCanvasHydrating(value: boolean) {
  reloadingCanvas = value;
  // ACT: 一次完整装载（读取快照并换入画布）结束即视为重新载入核对，解除桥写阻断。
  if (!value) {
    canvasBridgeWriteBlocked.value = null;
    lastSavedContentKey = currentCanvasContentKey();
  }
}

// ACT: 读取磁盘快照并换入画布；保存冲突与桥写阻断都复用这条既有重载路径，成功后一并解除。
async function reloadCanvasFromDisk(directory: string, fileName: string) {
  saveCanvas.cancel();
  saveGeneration++;
  await saving;
  const snapshot = await useWorkspaceFiles(directory).readTextSnapshot(fileName);
  const { data, readOnly } = readCanvas(JSON.parse(snapshot.text));
  if (directory !== project.value?.directory || fileName !== canvasId.value) return;
  reloadingCanvas = true;
  try {
    canvasReadOnly.value = readOnly;
    setNodes(data.nodes);
    setEdges(dropLegacyVideoInputEdges(data.nodes, data.edges, directory, fileName).map(({ interactionWidth, ...edge }) => edge));
    await setViewport(data.viewport);
    await nextTick();
    // 磁盘版本成为新的撤销基线，避免撤销把冲突前的旧内容再写回。
    canvasHistory.reset();
    canvasMenuRef.value?.setCanvasRevision(snapshot.revision, fileName);
    lastSavedContentKey = currentCanvasContentKey();
    saveError = undefined;
    canvasSaveError.value = "";
    canvasDirty.value = false;
    canvasConflict = false;
    canvasConflictVisible.value = false;
    conflictingCanvas.value = undefined;
    // ACT: 明确重新载入并成功换入磁盘内容后，解除桥写阻断，恢复可写。
    canvasBridgeWriteBlocked.value = null;
  } finally {
    reloadingCanvas = false;
  }
}

async function reloadConflictingCanvas() {
  const conflict = conflictingCanvas.value;
  if (!conflict) return;
  try {
    await reloadCanvasFromDisk(conflict.directory, conflict.fileName);
  } catch (reloadError) {
    ElMessage.warning(reloadError instanceof Error ? reloadError.message : "重新加载画布失败");
  }
}

async function reloadBlockedCanvas() {
  const directory = project.value?.directory;
  const fileName = canvasId.value;
  if (!directory || !fileName) return;
  try {
    await reloadCanvasFromDisk(directory, fileName);
  } catch (reloadError) {
    ElMessage.warning(reloadError instanceof Error ? reloadError.message : "重新加载画布失败");
  }
}

/** 宿主文件操作前的一键重载：读取磁盘快照并换入，解除桥写阻断；失败时保持阻断并返回 false。 */
async function reloadBlockedFromDisk() {
  const directory = project.value?.directory;
  const fileName = canvasId.value;
  if (!directory || !fileName) return false;
  await reloadCanvasFromDisk(directory, fileName);
  return !canvasBridgeWriteBlocked.value;
}

async function saveConflictingCanvasCopy() {
  const conflict = conflictingCanvas.value;
  if (!conflict) return;
  const dot = conflict.fileName.lastIndexOf(".");
  const suggested = dot > conflict.fileName.lastIndexOf("/")
    ? `${conflict.fileName.slice(0, dot)} 副本${conflict.fileName.slice(dot)}`
    : `${conflict.fileName} 副本`;
  try {
    const { value } = await ElMessageBox.prompt("请输入工作区内的相对路径；不会覆盖已有文件。", "另存副本", {
      inputValue: suggested,
      inputValidator: value => !!value?.trim() || "请输入文件路径",
      confirmButtonText: "保存",
      cancelButtonText: "取消",
    });
    const flow = toObject();
    await useWorkspaceFiles(conflict.directory).writeJson(value.trim(), {
      easyvideogenCanvas: true,
      schemaVersion: canvasSchemaVersion,
      nodes: flow.nodes,
      edges: flow.edges,
      viewport: flow.viewport,
    }, true);
    ElMessage.success("本地画布已另存为副本；原画布仍有冲突，请重新加载后继续编辑。");
  } catch (error) {
    if (error !== "cancel" && error !== "close") ElMessage.warning(error instanceof Error ? error.message : "另存副本失败");
  }
}

function scheduleCanvasSave() {
  if (saveCancelled || reloadingCanvas || canvasReadOnly.value) return;
  canvasDirty.value = true;
  if (canvasConflict) return;
  saveRevision++;
  if (savePaused) {
    changedWhilePaused = true;
    return;
  }
  // ACT: 桥写被拒绝/结果不明时只更新内存与脏标记，不再排无身份落盘；重新载入核对后解除。
  if (canvasBridgeWriteBlocked.value) return;
  // ACT: 桥接写操作执行期间不落无身份保存；结束回调按 dirty 再安排一次普通保存。
  if (bridgeWriteCount > 0) return;
  const directory = project.value?.directory;
  if (directory && canvasId.value) saveCanvas(directory, canvasId.value);
}

function scheduleCanvasChange() {
  scheduleCanvasSave();
  canvasHistory.record();
}

const elementSaveWatchers = new Map<Node | Edge, () => void>();
const nodeRuntimeFields = new Set([
  "data",
  "computedPosition",
  "handleBounds",
  "selected",
  "dimensions",
  "isParent",
  "resizing",
  "dragging",
  "events",
]);
const edgeRuntimeFields = new Set(["data", "selected", "sourceNode", "targetNode", "sourceX", "sourceY", "targetX", "targetY", "events"]);
// ACT: 仅增删、替换元素时扫描列表；位移与 data 各自监听，单个节点变化不遍历其余节点。
watch(
  () => [...flow.nodes.value, ...flow.edges.value],
  (elements) => {
    const current = new Set<Node | Edge>(elements);
    for (const [element, stop] of elementSaveWatchers) {
      if (!current.has(element)) {
        stop();
        elementSaveWatchers.delete(element);
      }
    }
    for (const element of elements) {
      if (elementSaveWatchers.has(element)) continue;
      // 与 toObject 排除的运行态字段保持一致，其他自定义持久字段仍参与自动保存。
      const runtimeFields = isNode(element) ? nodeRuntimeFields : edgeRuntimeFields;
      const stopFields = watch(
        () =>
          Object.keys(element)
            .filter((key) => !runtimeFields.has(key))
            .map((key) => Reflect.get(element, key)),
        scheduleCanvasChange,
        { deep: true, flush: "post" }
      );
      // ACT: data 变化既可能是历史字段（label/outputs/versions/referenceOrder），也可能是运行态（进度、textReady 等）或仅需保存的配置字段。
      // 只有历史字段真正变化才 record，避免每次输入/进度更新都全量序列化画布；scheduleCanvasSave 仍覆盖所有 data 变化。
      let historyKey = isNode(element) ? historyDataKey(element.data) : "";
      const stopData = watch(() => element.data, () => {
        scheduleCanvasSave();
        if (!isNode(element)) return;
        const nextHistoryKey = historyDataKey(element.data);
        if (nextHistoryKey === historyKey) return;
        historyKey = nextHistoryKey;
        canvasHistory.record();
      }, { deep: true, flush: "post" });
      elementSaveWatchers.set(element, () => {
        stopFields();
        stopData();
      });
    }
    scheduleCanvasChange();
  },
  { immediate: true, flush: "post" }
);
onScopeDispose(() => elementSaveWatchers.forEach((stop) => stop()));
watch(() => [viewport.value.x, viewport.value.y, viewport.value.zoom], scheduleCanvasSave, { flush: "post" });

watch(
  [() => project.value?.directory, canvasId],
  ([directory, fileName], [previousDirectory, previousFileName]) => {
    if (directory !== previousDirectory) {
      workspaceController.abort(new Error("工作区已切换，本轮画布操作已停止"));
      workspaceController = new AbortController();
    }
    edgeDisconnect.value = undefined;
    dragCopy = undefined;
    pointerPosition = undefined;
    resetCanvasKeys();
    if (directory !== previousDirectory || fileName !== previousFileName) canvasConflict = false;
    // ACT: 切换工作区/画布视为离开原文档，清掉桥写阻断；新画布的成功装载会按需重新登记可写状态。
    if (directory !== previousDirectory || fileName !== previousFileName) canvasBridgeWriteBlocked.value = null;
    // 同一实例只在重新装载画布时失效；重命名仅更新保存路径。
    if (directory !== previousDirectory || !fileName || !previousFileName) {
      canvasController.abort(new Error("画布已重新加载，本次画布调用已停止"));
      canvasController = new AbortController();
    }
    if (!savePaused) saveCanvas.flush();
  },
  { flush: "sync" }
);

// ACT: 切换显示面板不会卸载画布；仅清理交互，不中断本轮工具调用。
watch(() => props.active, (active) => {
  if (!active) assetsVisible.value = false;
  edgeDisconnect.value = undefined;
  dragCopy = undefined;
  pointerPosition = undefined;
  resetCanvasKeys();
}, { flush: "sync" });

function flushCanvasSave(action?: () => Promise<void>, authority?: WorkspaceWriteAuthority): Promise<void> {
  // ACT: 桥写被拒绝/结果不明时，无身份的普通 flush 直接让位，避免把未确认内容写盘；带文件动作的显式流程在 saveCanvasState 里明确失败。
  if (canvasBridgeWriteBlocked.value && !authority && !action) return Promise.resolve();
  // ACT: 完整保存及其文件操作串行执行，重命名暂停期间的显式保存也必须等待。
  // ACT: Agent 发起的保存带桥接身份，写入口在同一文件锁内复核账本/代次/基线；失败零落盘。
  // ACT: 身份不再挂到共享变量上，而是在串行链内直接整份直写，任意 saveCanvas.flush() 都无法抢先消费或残留身份。
  const next = flushing.then(async () => {
    if (authority) await writeCanvasWithAuthority(authority);
    if (action) await saveCanvasState(action);
  }).then(() => { if (!canvasConflict && !canvasBridgeWriteBlocked.value) canvasSaveError.value = ""; }, error => {
    canvasSaveError.value = axios.isAxiosError<{ message?: string }>(error) ? error.response?.data.message || error.message : error instanceof Error ? error.message : "画布保存失败";
    throw error;
  });
  flushing = next.catch(() => {});
  return next;
}

function beginCanvasBridgeWrite() {
  bridgeWriteCount++;
  // 已排队的去抖保存可能带着 Agent 执行中的中间态，先取消；结束时按 dirty 重新安排。
  saveCanvas.cancel();
  // ACT: 作废已进入 saving 队列、但尚未通过 generation 检查的无身份保存，避免它在身份写前把磁盘基线推走。
  saveGeneration++;
}

function endCanvasBridgeWrite() {
  if (bridgeWriteCount > 0) bridgeWriteCount--;
  if (bridgeWriteCount) return;
  if (savePaused) {
    // 正在进行的显式保存动作结束时会自行补一次保存。
    changedWhilePaused = true;
    return;
  }
  // ACT: 桥写被拒绝/结果不明时不能补无身份自动保存；等用户重新载入核对后解除。
  if (canvasBridgeWriteBlocked.value) return;
  if (!canvasDirty.value || saveCancelled || canvasConflict || reloadingCanvas || canvasReadOnly.value) return;
  const directory = project.value?.directory;
  if (directory && canvasId.value) saveCanvas(directory, canvasId.value);
}

// ACT: 带桥接身份的保存不经过共享去抖变量：先取消排队并等在途保存，再用当前整份快照与
// 画布菜单 revision 作条件写入；409/其他失败原样抛出，Agent 调用以失败结束而不是误判成功。
async function writeCanvasWithAuthority(authority: WorkspaceWriteAuthority) {
  saveCanvas.cancel();
  await saving;
  if (saveCancelled) throw new Error("画布保存已取消");
  if (canvasConflict) throw new Error("画布存在未解决的保存冲突，请重新打开画布后再试");
  // ACT: 只读画布不能被身份写入覆盖；按“未执行”上报，服务端可重新授予执行权。
  if (canvasReadOnly.value) throw Object.assign(new Error("高版本画布已只读打开，不能保存"), { code: "CANVAS_READ_ONLY" });
  const directory = project.value?.directory;
  const fileName = canvasId.value;
  if (!directory || !fileName) throw new Error("画布尚未就绪，无法保存");
  await Promise.all(flow.getNodes.value.map((node) => useNodeEvent(node.id, flow).emit("save")));
  await nextTick();
  if (saveCancelled) throw new Error("画布保存已取消");
  const revision = saveRevision;
  const snapshot = toObject();
  try {
    // ACT: 优先用下发冻结基线；本地 menu revision 可能已被无身份保存推进，拿去当 CAS 会与账本基线不一致。
    // ACT: “(absent)” 表示下发时文件不存在，不能和本地空串/已有哈希做误判比对，交给写入口排他新建或 409。
    const frozenRevision = authority.expectedRevision;
    const localRevision = canvasMenuRef.value?.getCanvasRevision(fileName) ?? "";
    const absentBaseline = frozenRevision === "(absent)";
    if (frozenRevision && !absentBaseline && localRevision && frozenRevision !== localRevision) {
      // ACT: 磁盘/本地版本已在下发后变化，本次身份写按未执行失败，让 Agent 重读后用新基线重试；不粘黄条。
      throw Object.assign(new Error("文件基线在下发后已变化，本次写入未落盘；请重新读取后再保存"), { code: "AGENT_BRIDGE_BASE_MISMATCH" });
    }
    const expectedRevision = absentBaseline ? "" : (frozenRevision ?? localRevision);
    const nextRevision = await useWorkspaceFiles(directory).writeJsonSnapshot(fileName, { easyvideogenCanvas: true, schemaVersion: canvasSchemaVersion, nodes: snapshot.nodes, edges: snapshot.edges, viewport: snapshot.viewport }, expectedRevision, authority);
    if (nextRevision) {
      canvasMenuRef.value?.setCanvasRevision(nextRevision, fileName);
      // ACT: 回执使用本次写接口返回的 revision，不再保存后重读整份文件哈希。
      rememberCanvasWriteRevision(authority.opId, nextRevision);
    }
    lastSavedContentKey = JSON.stringify({ nodes: snapshot.nodes, edges: snapshot.edges });
    // ACT: 本次身份写已确认落盘，解除之前的桥写阻断。
    canvasBridgeWriteBlocked.value = null;
    saveError = undefined;
    canvasSaveError.value = "";
    if (revision === saveRevision) canvasDirty.value = false;
  } catch (error) {
    // ACT: 桥接写前的基线/身份/并发拒绝不是用户保存冲突：不设置 canvasConflict、不弹冲突，
    // 保留错误码供回执按 notExecuted 上报；Agent 重新读取画布后可用新基线重试。
    const rejectionCode = authority ? bridgeWriteRejection(error) : undefined;
    if (rejectionCode) {
      saveError = error;
      canvasSaveError.value = workspaceErrorMessage(error, "画布保存被拒绝");
      // ACT: 任何已下发但被拒绝的桥写都必须阻断无身份自动保存；否则内存里已改的节点会在同一次
      // endCanvasBridgeWrite 后立刻被普通保存写盘，绕过这次拒绝。新的显式桥写仍可重新校验基线后恢复。
      canvasBridgeWriteBlocked.value = { kind: "rejected", message: "画布保存被服务端拒绝，请重新载入画布核对后再编辑" };
      throw Object.assign(new Error(canvasSaveError.value), { code: rejectionCode });
    }
    if (isCanvasConflict(error)) {
      // ACT: 保存冲突优先于桥写阻断；冲突有独立的重新加载/另存副本流程。
      canvasBridgeWriteBlocked.value = null;
      canvasConflict = true;
      saveGeneration++;
      conflictingCanvas.value = { directory, fileName };
      showCanvasConflict(error);
      canvasSaveError.value = canvasConflictMessage.value;
    } else if (!axios.isAxiosError(error) && typeof (error as { code?: unknown } | null)?.code !== "string") {
      // ACT: 本地序列化/参数这类确认未发出的错误只返回给当前调用，不封锁后续独立自动保存。
      saveError = error;
      canvasSaveError.value = workspaceErrorMessage(error, "画布保存失败");
    } else {
      saveError = error;
      // ACT: 桥写被拒绝或结果不明时，阻断后续无身份自动保存，提示用户先重新载入核对。
      const kind = classifyBridgeWriteFailure(error);
      const message = kind === "unconfirmed" ? "画布保存结果不明，请重新载入画布核对后再编辑" : "画布保存被拒绝，请重新载入画布核对后再编辑";
      canvasBridgeWriteBlocked.value = { kind, message };
      canvasSaveError.value = message;
    }
    throw error;
  }
}

async function saveCanvasState(action?: () => Promise<void>) {
  if (saveCancelled) throw new Error("画布保存已取消");
  // ACT: 桥写被拒绝/结果不明时禁止无身份写画布：普通 flush 直接让位，带文件动作的显式流程明确失败。
  if (canvasBridgeWriteBlocked.value) {
    if (action) throw new Error(canvasBridgeWriteBlocked.value.message);
    return;
  }
  // ACT: Agent 身份写进行中不允许无身份保存推进磁盘版本；无 action 的普通 flush 直接让位，
  // 等 endCanvasBridgeWrite/身份写结束后再落盘（带 action 的链式文件操作仍按其自身顺序执行）。
  if (bridgeWriteCount > 0 && !action) return;
  // ACT: 只读画布只跳过写回与节点落盘，链式文件动作仍要执行（各动作内部自带只读校验），
  // 否则打开高版本画布后工作区的重命名/移动/删除会被这里静默吞掉。
  if (canvasReadOnly.value) {
    await action?.();
    return;
  }
  await Promise.all(flow.getNodes.value.map((node) => useNodeEvent(node.id, flow).emit("save")));
  await nextTick();
  if (saveCancelled) throw new Error("画布保存已取消");
  if (canvasConflict) {
    // ACT: 冲突时仍让节点完成自身落盘，只跳过画布 JSON 写入；依赖画布保存结果的操作明确失败。
    if (action) throw new Error("画布存在未解决的保存冲突，请重新打开画布后再试");
    return;
  }
  if (saveError && !bridgeWriteCount && project.value?.directory && canvasId.value) saveCanvas(project.value.directory, canvasId.value);
  if (action) savePaused = true;
  try {
    let revision: number;
    do {
      if (saveCancelled) throw new Error("画布保存已取消");
      revision = saveRevision;
      // ACT: 桥接写操作执行期间不落无身份保存，避免把 Agent 执行中的中间态写盘并推进版本。
      if (changedWhilePaused && !bridgeWriteCount && project.value?.directory && canvasId.value) {
        saveCanvas(project.value.directory, canvasId.value);
        changedWhilePaused = false;
      }
      saveCanvas.flush();
      await saving;
      if (saveError) throw saveError;
      // 画布写入期间节点可能完成生成，等新增落盘后重新保存变化。
      await Promise.all(flow.getNodes.value.map((node) => useNodeEvent(node.id, flow).emit("save")));
      await nextTick();
    } while (revision !== saveRevision);
    if (saveCancelled) throw new Error("画布保存已取消");
    await action?.();
  } finally {
    if (action && !saveCancelled) {
      savePaused = false;
      // ACT: 桥接写操作仍在执行时先不落盘，由 endCanvasBridgeWrite 在结束后补一次普通保存。
      if (changedWhilePaused && !bridgeWriteCount && project.value?.directory && canvasId.value) saveCanvas(project.value.directory, canvasId.value);
      changedWhilePaused = false;
    }
  }
}

function cancelCanvasSave() {
  saveCancelled = true;
  savePaused = true;
  changedWhilePaused = false;
  saveCanvas.cancel();
}
function canUseCanvasClipboard(event: Event) {
  const target = event.target;
  return props.active && !event.defaultPrevented && !props.settingsVisible && !!canvasId.value && !!project.value?.directory
    && target instanceof Element
    && !target.closest("input, textarea, select, button, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='slider'], [role='dialog'], #agentPanel")
    && (target === document.body || target === document.documentElement || canvasElement.value?.contains(target));
}

function beforeClipboard(event: Event) {
  if (!canUseCanvasClipboard(event)) return;
  if (event.type === "beforecopy" && (!flow.getSelectedNodes.value.length || window.getSelection()?.toString())) return;
  // ACT: WKWebView 通过 beforecopy/beforepaste 判定非输入区能否使用原生编辑菜单。
  event.preventDefault();
}

function copyNode(event: ClipboardEvent) {
  if (!canUseCanvasClipboard(event) || !flow.getSelectedNodes.value.length || window.getSelection()?.toString()) return;
  event.preventDefault();
  void copySelectedNodes();
}

function imageOutput(data: { outputs?: Record<string, NodeOutput | undefined> } | undefined) {
  for (const output of Object.values(data?.outputs ?? {})) {
    if (output?.dataType !== "IMAGE" || !output.value || typeof output.value !== "object") continue;
    if (typeof output.value.url === "string" && output.value.url) return output.value;
  }
}

async function copyImageNodeToClipboard(directory: string, node: Parameters<typeof copyNodeToClipboard>[0]) {
  const output = imageOutput(node.data);
  if (!output) return false;
  const content = await useWorkspaceFiles(directory).read(output.url);
  await writeClipboardImage(new Blob([content], { type: output.mimeType || "image/png" }));
  return true;
}

async function copySelectedNodes() {
  if (copyingNodes || !project.value?.directory) return;
  const nodes = getSelectionTree(flow.getSelectedNodes.value, flow.getNodes.value);
  if (!nodes.length) return;
  const directory = project.value.directory;
  const signal = canvasController.signal;
  copyingNodes = true;
  try {
    if (nodes.length === 1 && await copyImageNodeToClipboard(directory, { data: nodes[0]!.data ?? {} })) {
      ElMessage.success("已复制图片");
      return;
    }
    const ids = new Set(nodes.map(node => node.id));
    const snapshot = toObject();
    const savedNodes = new Map(snapshot.nodes.map(node => [node.id, node]));
    const copies = await Promise.all(nodes.map(async node => {
      const patch = await useNodeEvent(node.id, flow).emit("copy");
      const saved = savedNodes.get(node.id)!;
      const parentNode = ids.has(saved.parentNode ?? "") ? saved.parentNode : undefined;
      return { ...saved, data: { ...saved.data, ...patch }, parentNode,
        ...(saved.parentNode && !parentNode ? { extent: undefined, expandParent: false } : {}),
        position: parentNode ? { ...saved.position } : { x: node.computedPosition.x, y: node.computedPosition.y } };
    }));
    signal.throwIfAborted();
    if (nodes.some(node => findNode(node.id) !== node)) throw new Error("节点已变化，请重新复制");
    const edges = snapshot.edges.filter(edge => ids.has(edge.source) && ids.has(edge.target));
    await copyNodesToClipboard(copies, edges, directory);
  } catch (error) {
    if (!signal.aborted) ElMessage.warning(error instanceof Error ? error.message : "节点复制失败");
  } finally {
    copyingNodes = false;
  }
}

async function pasteNode(event: ClipboardEvent) {
  if (!canUseCanvasClipboard(event)) return;
  const text = event.clipboardData?.getData("text/plain") ?? "";
  if (nodeClipboardCommand.test(text)) {
    event.preventDefault();
    await pasteNodeAtCenter(text);
    return;
  }
  const canvasSignal = canvasController.signal;
  let files = getClipboardMediaFiles(event);
  if (files.length || text.trim()) event.preventDefault();
  // ACT: 部分 WebView 不向 paste 事件暴露剪贴板文件，桌面端回退到原生剪贴板读取。
  if (!files.length && actualPlatform.isDesktop) files = await readClipboardFiles().catch(() => []);
  if (canvasSignal.aborted) return;
  if (!files.length && text.trim()) files = [new File([text], "粘贴文本.txt", { type: "text/plain" })];
  if (!files.length) return;
  event.preventDefault();
  const position = pastePosition();
  if (position) await importCanvasContent(files, position);
}

function pastePosition() {
  const rect = canvasElement.value?.getBoundingClientRect();
  if (!rect) return;
  const point = pointerPosition && pointerPosition.x >= rect.left && pointerPosition.x <= rect.right && pointerPosition.y >= rect.top && pointerPosition.y <= rect.bottom
    ? pointerPosition
    : { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  return screenToFlowCoordinate(point);
}

async function pasteNodeAtCenter(command?: string) {
  const position = pastePosition();
  if (position) await pasteClipboardNode(position, command);
}

async function importCanvasContent(files: File[], position: { x: number; y: number }) {
  const directory = project.value?.directory;
  if (!directory || canvasReadOnly.value) return false;
  const canvasSignal = canvasController.signal;
  try {
    await canvasHistory.batch(async () => { await importCanvasFiles(files, position, { directory, availableNodes: availableNodes.value, signal: canvasSignal, flow }); });
    return true;
  } catch (error) {
    if (!canvasSignal.aborted) ElMessage.warning(error instanceof Error ? error.message : "剪贴板内容导入失败");
    return false;
  }
}

async function pasteClipboardNode(position: { x: number; y: number }, command?: string) {
  if (!props.active || canvasReadOnly.value || !canvasId.value || !project.value?.directory) return false;
  const canvasSignal = canvasController.signal;
  try {
    const directory = project.value.directory;
    const text = command ?? (await readClipboardText());
    const snapshot = await readClipboardNodes(text, directory);
    if (canvasSignal.aborted) return false;
    if (snapshot) {
      if (snapshot.nodes.some(node => node.type !== "canvasGroup" && !availableNodes.value.some(item => item.type === node.type))) {
        throw new Error("请先安装并启用对应的节点插件");
      }
      const ids = new Map(snapshot.nodes.map(node => [node.id, crypto.randomUUID()]));
      for (const node of snapshot.nodes) remapNodeReferences(node, ids);
      const roots = snapshot.nodes.filter(node => !node.parentNode);
      const left = Math.min(...roots.map(node => node.position.x));
      const top = Math.min(...roots.map(node => node.position.y));
      await canvasHistory.batch(async () => {
        flow.removeSelectedElements();
        addNodes(snapshot.nodes.map(node => ({ ...node, id: ids.get(node.id)!, parentNode: ids.get(node.parentNode ?? ""), selected: true,
          position: node.parentNode ? node.position : { x: position.x + node.position.x - left, y: position.y + node.position.y - top } })));
        await nextTick();
        if (canvasSignal.aborted) return;
        addEdges(snapshot.edges.map(edge => ({ ...edge, id: crypto.randomUUID(), source: ids.get(edge.source)!, target: ids.get(edge.target)! })));
      });
      return true;
    }
    const files = await readClipboardFiles().catch((error): File[] => {
      if (text.trim()) return [];
      throw error;
    });
    if (canvasSignal.aborted) return false;
    if (!files.length && text.trim()) files.push(new File([text], "粘贴文本.txt", { type: "text/plain" }));
    if (!files.length) throw new Error("剪贴板中没有可粘贴的节点、文本、图片、视频或音频");
    return await importCanvasContent(files, position);
  } catch (error) {
    const pasteShortcut = generalSettings.value.canvasShortcuts.paste;
    const clipboardMessage = getShortcutBindings(pasteShortcut).some(binding => /^(Ctrl|Meta)\+KeyV$/.test(binding))
      ? t`无法读取剪贴板，请在画布上按 ${shortcutLabel(pasteShortcut)} 粘贴`
      : translate("无法读取剪贴板，请允许浏览器访问剪贴板");
    if (!canvasSignal.aborted)
      ElMessage.warning(
        error instanceof DOMException && error.name === "NotAllowedError" ? clipboardMessage : error instanceof Error ? error.message : "剪贴板内容粘贴失败"
      );
    return false;
  }
}
function zoomCanvas(event: WheelEvent | (Event & { scale: number })) {
  if (event.type === "gestureend") gestureScale = undefined;
  if (!props.active || props.settingsVisible || document.fullscreenElement || flow.userSelectionActive.value) return;
  if (!(event.target instanceof Element) || !event.target.closest(".vue-flow__pane, .vue-flow__node, .vue-flow__edge, .vue-flow__nodesselection")) return;
  let factor: number;
  let point = pointerPosition;
  if ("scale" in event) {
    if (!Number.isFinite(event.scale) || event.scale <= 0) return;
    factor = event.type === "gesturechange" && gestureScale !== undefined ? event.scale / gestureScale : 1;
    gestureScale = event.type === "gestureend" ? undefined : event.scale;
  } else {
    // ACT: Chromium 捏合发送 Ctrl+wheel，但不发送 Control 按键；WebKit 使用上方原生 gesture 事件。
    const pinching = event.ctrlKey && !pressedCodes.has("ControlLeft") && !pressedCodes.has("ControlRight");
    // 无需按键的滚轮缩放让节点控件保留自己的滚动；显式缩放快捷键及捏合仍沿用原行为。
    if (defaultWheelZoom.value && !pinching && !zoomKeyPressed.value
      && event.target.closest(".nowheel, input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='slider']")) return;
    if (!pinching && !shortcutPressed(event, generalSettings.value.canvasShortcuts.zoom, pressedCodes)) {
      if (!event.ctrlKey) return;
      // 实体 Ctrl 未绑定缩放时，阻止 Vue Flow 和节点骨架将它误判为捏合。
      factor = 1;
    } else if (pinching && gestureScale !== undefined) {
      factor = 1;
    } else if (pinching) {
      factor = 2 ** (-event.deltaY * 0.02);
    } else {
      // ACT: 捏合已单独处理；实体滚轮只按 deltaMode 换算，避免 Vue Flow 基于 UA 的额外倍率。
      const delta = -event.deltaY * (event.deltaMode === 1 ? 0.05 : event.deltaMode ? 1 : 0.002);
      factor = 2 ** delta;
    }
    point = { x: event.clientX, y: event.clientY };
  }
  const zoom = flow.d3Zoom.value;
  const selection = flow.d3Selection.value;
  if (!zoom || !selection) return;
  event.preventDefault();
  event.stopPropagation();
  if (factor === 1) return;
  const bounds = selection.node()?.getBoundingClientRect();
  if (!bounds) return;
  point ??= { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
  selection.call<[number, [number, number], Event]>(zoom.scaleBy, factor, [point.x - bounds.left, point.y - bounds.top], event);
}

function preventMiddleClick(event: MouseEvent) {
  if (event.button === 1) event.preventDefault();
}

function updateCanvasSelection(event: MouseEvent | KeyboardEvent) {
  // 失焦期间可能漏掉修饰键；不能在按下到抬起之间改变已命中的选区，避免 click 落到画布清空选择。
  if (event.type === "pointerdown" && event.target instanceof Element && event.target.closest(".vue-flow__nodesselection-rect")) return;
  flow.multiSelectionActive.value = props.active && !props.settingsVisible && !handMode.value
    && shortcutPressed(event, generalSettings.value.canvasShortcuts.multiSelection, pressedCodes);
}

function isCanvasTarget(target: Element | null) {
  return !!target && !target.closest("[role='dialog'], #agentPanel")
    && (target === document.body || target === document.documentElement || !!canvasElement.value?.contains(target));
}

function deleteSelectedNodes() {
  const nodes = [...flow.getSelectedNodes.value];
  const menu = nodeMenuRef.value;
  if (!menu || !nodes.some(node => node.deletable !== false)) return;
  void canvasHistory.batch(() => menu.deleteSelection(nodes)).catch(() => {
    ElMessage.warning("节点删除没有完成，请稍后重试");
  });
}

const canvasCommands = createCommandRegistry();
const whenCanvasCommand = (context: CommandContext) =>
  props.active && !props.settingsVisible && !canvasReadOnly.value && !context.composing && !context.editable
  && isCanvasTarget(context.target) && !!canvasId.value && !!project.value?.directory;

const canvasCommandRuns: Partial<Record<(typeof canvasCommandDefinitions)[number]["action"], () => void>> = {
  group: () => void selectionToolbarRef.value?.operate("group"),
  mergeGroup: () => void selectionToolbarRef.value?.operate("mergeGroup"),
  ungroup: () => void selectionToolbarRef.value?.operate("ungroup"),
  addNode: addNodeAtPointer,
  moveTool: () => { selectedTool.value = "move"; },
  handTool: () => { selectedTool.value = "hand"; },
  arrange: () => void canvasControlsRef.value?.arrangeNodes(),
  search: () => nodeSearchRef.value?.open(),
  delete: deleteSelectedNodes,
  copy: () => void copySelectedNodes(),
  paste: () => void pasteNodeAtCenter(),
  undo: () => void changeHistory("undo"),
  redo: () => void changeHistory("redo"),
  zoomIn: () => void flow.zoomIn(),
  zoomOut: () => void flow.zoomOut(),
  fitView: () => void flow.fitView(),
};

for (const definition of canvasCommandDefinitions) {
  const { action } = definition;
  canvasCommands.register({
    id: definition.id,
    title: definition.title,
    shortcut: () => generalSettings.value.canvasShortcuts[action],
    when: context => whenCanvasCommand(context)
      && (action !== "copy" || (!!flow.getSelectedNodes.value.length && !window.getSelection()?.toString()))
      && (action !== "paste" || actualPlatform.isDesktop || !(context.event.code === "KeyV"
        && (context.event.ctrlKey || context.event.metaKey) && !context.event.altKey && !context.event.shiftKey)),
    run: context => {
      context.event.preventDefault();
      if (context.event.repeat) return;
      canvasCommandRuns[action]?.();
    },
  });
}

function updateCanvasKeys(event: KeyboardEvent) {
  if (event.type === "keydown") {
    pressedCodes.add(event.code);
  } else pressedCodes.delete(event.code);
  if (!props.active || props.settingsVisible) return resetCanvasKeys();
  const target = event.target;
  const shortcuts = generalSettings.value.canvasShortcuts;
  const inCanvas =
    target instanceof Element &&
    !target.closest("[role='dialog'], #agentPanel") &&
    (target === document.body || target === document.documentElement || canvasElement.value?.contains(target));
  // None 只配置默认鼠标手势，不能触发会禁用节点交互的临时抓手或节点内部缩放。
  zoomKeyPressed.value = !event.isComposing && shortcutPressed(event, getShortcutBindings(shortcuts.zoom).filter(binding => binding !== "None").join(" / "), pressedCodes);
  selectionKeyPressed.value = !event.isComposing && shortcutPressed(event, shortcuts.selection, pressedCodes);
  if (!selectionKeyPressed.value && !flow.userSelectionActive.value) flow.userSelectionRect.value = null;
  const editing =
    !(target instanceof Element) ||
    !!target.closest("input, textarea, select, button, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='slider']");
  panKeyPressed.value = !!inCanvas && !editing && !event.isComposing
    && shortcutPressed(event, getShortcutBindings(shortcuts.pan).filter(binding => binding !== "None").join(" / "), pressedCodes);
  updateCanvasSelection(event);
  if (event.type === "keyup" || event.defaultPrevented || event.isComposing || !inCanvas || editing) return;
  if (!canvasCommands.match(event)) {
    const nativeClipboardKey = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
      && (event.code === "KeyV" || event.code === "KeyC" && flow.getSelectedNodes.value.length && !window.getSelection()?.toString());
    if (panKeyPressed.value || nativeClipboardKey) event.preventDefault();
    return;
  }
  canvasCommands.dispatch(event);
}

function resetCanvasKeys() {
  pressedCodes.clear();
  gestureScale = undefined;
  zoomKeyPressed.value = false;
  panKeyPressed.value = false;
  selectionKeyPressed.value = getShortcutBindings(generalSettings.value.canvasShortcuts.selection).includes("None");
  flow.multiSelectionActive.value = false;
  if (!flow.userSelectionActive.value) flow.userSelectionRect.value = null;
}

watch([() => props.active, () => props.settingsVisible, () => generalSettings.value.canvasShortcuts], resetCanvasKeys, { deep: true, flush: "sync", immediate: true });

function refreshInstalled(event: WindowEventMap["easyvideogen:plugin-installed"]) {
  if (event.detail.type === "node") void loadRemoteNodes(event.detail.name);
}

const refreshNodeConfig = () => { void loadRemoteNodes(); };

function flushCanvasBeforeUnload() {
  if (!saveCancelled) saveCanvas.flush();
}

onMounted(() => {
  // 在捕获阶段同步修饰键，避免节点编辑器截断 keydown/keyup 后缩放状态丢失或卡住。
  window.addEventListener("keydown", updateCanvasKeys, true);
  window.addEventListener("keyup", updateCanvasKeys, true);
  window.addEventListener("blur", resetCanvasKeys);
  window.addEventListener("easyvideogen:plugin-installed", refreshInstalled);
  window.addEventListener("easyvideogen:node-config-updated", refreshNodeConfig);
  window.addEventListener("beforeunload", flushCanvasBeforeUnload);
  window.addEventListener("pagehide", flushCanvasBeforeUnload);
  document.addEventListener("paste", pasteNode);
  document.addEventListener("copy", copyNode);
  document.addEventListener("beforecopy", beforeClipboard);
  document.addEventListener("beforepaste", beforeClipboard);
  void loadRemoteNodes();
});
onBeforeUnmount(() => {
  lineageDockResizeObserver?.disconnect();
  lineageDockResizeObserver = undefined;
  window.removeEventListener("keydown", updateCanvasKeys, true);
  window.removeEventListener("keyup", updateCanvasKeys, true);
  window.removeEventListener("blur", resetCanvasKeys);
  window.removeEventListener("easyvideogen:plugin-installed", refreshInstalled);
  window.removeEventListener("easyvideogen:node-config-updated", refreshNodeConfig);
  window.removeEventListener("beforeunload", flushCanvasBeforeUnload);
  window.removeEventListener("pagehide", flushCanvasBeforeUnload);
  document.removeEventListener("paste", pasteNode);
  document.removeEventListener("copy", copyNode);
  document.removeEventListener("beforecopy", beforeClipboard);
  document.removeEventListener("beforepaste", beforeClipboard);
  workspaceController.abort(new Error("工作区已关闭"));
  canvasController.abort(new Error("画布已关闭"));
  saveCanvas.flush();
  loadRequest++;
});

const nodeWindow = window as typeof window & {
  easyvideogenNodeHost?: { vue: typeof vueRuntime; vueFlow: typeof vueFlowRuntime; elementPlus: typeof elementPlusRuntime; three: typeof threeRuntime; ai: { runAgentLoop: typeof runAgentLoop; createAssistantMessageEventStream: typeof createAssistantMessageEventStream } };
  easyvideogenNodes?: NodeTypesObject;
};
nodeWindow.easyvideogenNodeHost = { vue: vueRuntime, vueFlow: vueFlowRuntime, elementPlus: elementPlusRuntime, three: threeRuntime, ai: { runAgentLoop, createAssistantMessageEventStream } };
provide("nodeConfig", (nodeType: string) => nodeConfigs.value[nodeType] ?? {});
provide("workspaceFiles", () => {
  const directory = project.value?.directory;
  if (!directory) throw new Error("请先选择工作目录");
  return useWorkspaceFiles(directory);
});
provide("workspaceDirectory", () => {
  const directory = project.value?.directory;
  if (!directory) throw new Error("请先选择工作目录");
  return directory;
});
provide("reloadRemoteNode", (type: string) => {
  const name = type.replace(/^remote-/, "");
  if (!type.startsWith("remote-") || !/^[a-z][a-zA-Z0-9]*$/.test(name)) throw new Error("节点类型无效");
  return loadNode(name, `/api/nodes/files?name=${name}`, true);
});

async function loadNode(name: string, url: string, force = false): Promise<void> {
  const nodeType = `remote-${name}`;
  const signal = canvasController.signal;
  const pending = nodeLoads.get(nodeType);
  if (pending) {
    if (!force) return pending;
    await pending.catch(() => {});
  }
  if (!force && nodeTypes.value[nodeType] && !nodeErrors.value[nodeType]) return;
  if (force) {
    signal.throwIfAborted();
    // ACT: 复用画布修订号收敛等待期间的编辑；持续修改画布时延后刷新，不额外维护节点修订状态。
    let revision: number;
    do {
      revision = saveRevision;
      await Promise.all(flow.getNodes.value.filter(node => node.type === nodeType).map(node => useNodeEvent(node.id, flow).emit("save", "reload")));
      await nextTick();
      signal.throwIfAborted();
    } while (revision !== saveRevision);
    const loading = nodeLoads.get(nodeType);
    if (loading) return loading;
  }
  delete nodeErrors.value[nodeType];
  const nodeLoad = loadNodeComponent(name, url, force)
    .then((remoteNode) => {
      // 同类型节点共享组件，运行错误由每个节点自己的边界显示。
      nodeTypes.value = { ...nodeTypes.value, [nodeType]: markRaw(remoteNode) };
    })
    .catch((error) => {
      nodeErrors.value[nodeType] = error instanceof Error ? error.message : String(error);
      throw error;
    })
    .finally(() => nodeLoads.delete(nodeType));
  nodeLoads.set(nodeType, nodeLoad);
  return nodeLoad;
}

async function loadRemoteNodes(reloadName?: string) {
  if (reloadName) nodeReloads.add(reloadName);
  const requestId = ++loadRequest;
  const signal = canvasController.signal;
  nodeListLoading.value = true;
  try {
    const { data } = await axios.get<{ code: number; data: { name: string; displayName: string; url: string; enabled?: boolean; config?: Record<string, unknown> }[] }>(
      "/api/nodes/get",
      { headers: { "Cache-Control": "no-cache", "x-easyvideogen-workspace": "1" } }
    );
    if (requestId !== loadRequest) return;
    if (data.code !== 200 || !Array.isArray(data.data)) throw new Error("节点列表格式错误");
    const nodes = data.data.filter(node => {
      if (!node || typeof node.name !== "string" || !/^[a-z][a-zA-Z0-9]*$/.test(node.name) || node.url !== `/api/nodes/files?name=${node.name}`) {
        console.error("节点地址无效", node);
        return false;
      }
      return true;
    });
    nodeConfigs.value = Object.fromEntries(nodes.map(node => [`remote-${node.name}`, node.config ?? {}]));
    const enabledNodes = nodes.filter(node => node.enabled !== false);
    // 节点各自加载完成后即可出现在菜单中，不等待其他节点的脚本。
    nodeOptions.value = enabledNodes.map(node => ({ type: `remote-${node.name}`, label: node.displayName }))
      .sort((left, right) => left.type.localeCompare(right.type));
    // ACT: 安装事件合并到最新列表请求，避免连续更新不同节点时丢失较早的刷新名称。
    const reloadNames = new Set(nodeReloads);
    nodeReloads.clear();
    await Promise.all(
      enabledNodes.map(async (node) => {
        const nodeType = `remote-${node.name}`;
        try {
          if (nodeTypes.value[nodeType] && !nodeErrors.value[nodeType] && !reloadNames.has(node.name)) return;
          await loadNode(node.name, node.url, reloadNames.has(node.name));
          for (const key of nodeLoadAlerts) if (key.startsWith(`${node.name}\u0000`)) nodeLoadAlerts.delete(key);
        } catch (error) {
          console.error("加载远端节点失败", node, error);
          const reason = error instanceof Error ? error.message : String(error);
          const alertKey = `${node.name}\u0000${reason}`;
          if (!nodeLoadAlerts.has(alertKey)) {
            nodeLoadAlerts.add(alertKey);
            ElMessage.warning({
              message: `节点插件加载失败：${node.displayName}（${node.name}）：${reason}。该节点不会出现在节点菜单中；修复插件后刷新画布。`,
              grouping: true,
              duration: 8000,
            });
          }
          // 保存拒绝时旧组件仍可用，不从节点菜单中移除；脚本加载错误仍排除。
          if (nodeTypes.value[nodeType] && !nodeErrors.value[nodeType]) {
            if (reloadNames.has(node.name) && !signal.aborted) ElMessage.warning({
              message: `${node.displayName}已安装，但当前节点无法刷新。请等待任务结束后，点击节点右上角的刷新按钮。`,
              grouping: true,
            });
          }
        }
      })
    );
  } catch (error) {
    if (requestId === loadRequest) console.error("获取远端节点列表失败", error);
  } finally {
    if (requestId === loadRequest) nodeListLoading.value = false;
  }
}

const defaultEdgeOptions = markRaw({
  type: "simplebezier",
  animated: false,
  class: ({ data, sourceNode, targetNode }: GraphEdge) => {
    const active = sourceNode.selected || sourceNode.dragging || targetNode.selected || targetNode.dragging;
    return [
      data?.kind === "derived" && "edgeDerived",
      active && "edgeNodeActive",
      active && generalSettings.value.canvasEdgeColorMode !== "none" && "edgeActive",
      active && generalSettings.value.canvasEdgeAnimationEnabled && "animated",
    ].filter(Boolean).join(" ");
  },
  focusable: false,
  selectable: false,
  updatable: false,
  interactionWidth: 40,
});
</script>

<style lang="scss" scoped>
:global(.referenceAssetDialog) {
  display: flex;
  flex-direction: column;
  height: 80dvh;
  max-height: calc(100dvh - 32px);
  overflow: hidden;
}

:global(.referenceAssetDialog .el-dialog__body) {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.canvas {
  width: 100%;
  height: 100%;
  /* ACT: 拖拽连线或框选时浏览器会把节点文字一起选成品牌红选区，画布内容统一禁止文本选择；输入与可编辑区保留可选。 */
  -webkit-user-select: none;
  user-select: none;

  :deep(input),
  :deep(textarea),
  :deep(select),
  :deep([contenteditable]:not([contenteditable="false"])) {
    -webkit-user-select: text;
    user-select: text;
  }

  .canvasConflictNotice {
    position: absolute;
    top: 12px;
    left: 50%;
    z-index: 5;
    width: min(560px, calc(100% - 24px));
    transform: translateX(-50%);
  }

  .canvasReadOnlyNotice {
    position: absolute;
    top: 60px;
    left: 50%;
    z-index: 5;
    width: min(640px, calc(100% - 24px));
    transform: translateX(-50%);
  }

  .canvasDamagedNotice {
    position: absolute;
    top: 104px;
    left: 50%;
    z-index: 5;
    width: min(640px, calc(100% - 24px));
    transform: translateX(-50%);

    .damagedCanvasRow {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .damagedCanvasPath {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }

  &.canvasUnselected :deep(.vue-flow__viewport) {
    visibility: hidden;
    pointer-events: none;
  }

  .canvasOverlay {
    position: absolute;
    inset: 0;
    z-index: 4;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 16px;
    padding: 24px;
    background: var(--el-bg-color);
    color: var(--el-text-color-secondary);
    font-size: 14px;
    line-height: 1.6;
    text-align: center;
    cursor: default;

    .damagedCanvasList {
      display: flex;
      flex-direction: column;
      gap: 6px;
      max-width: min(680px, 100%);
      margin: 0;
      padding: 0;
      list-style: none;
      text-align: left;

      li {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 4px;
        min-width: 0;
      }
      strong { color: var(--el-color-warning); }
    }

    .canvasOverlayAction {
      padding: 8px 16px;
      border-radius: var(--el-border-radius-base);
      background: var(--el-color-primary);
      color: var(--el-color-white);
      font-weight: 600;
      text-decoration: none;

      &:hover { background: var(--el-color-primary-light-3); }
      &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 3px; }
    }
  }

  &.compositingEnabled :deep(.vue-flow__transformationpane) {
    will-change: transform;
  }

  &.handMode :deep(.vue-flow__transformationpane),
  &.handMode :deep(.vue-flow__transformationpane *) {
    pointer-events: none !important;
  }

  &.handMode :deep(.vue-flow__pane) {
    cursor: grab;
  }

  &.edgesHidden :deep(.vue-flow__edges:not(:has(.edgeNodeActive))) {
    display: none;
  }
  &.edgesHidden :deep(.vue-flow__handle:not(.connectedNodeActive)) {
    // Vue Flow 仍会测量隐藏端口，必须保留布局以免零尺寸污染连线坐标。
    visibility: hidden !important;
  }

  :deep(.vue-flow__edge.edgeActive .vue-flow__edge-path) {
    stroke: var(--canvasEdgeColor);
  }

  :deep(.vue-flow__edge.edgeDerived .vue-flow__edge-path) {
    stroke-dasharray: 6 4;
  }

  &:has(.selectionConnection) :deep(.vue-flow__node:not(.selected) .nodeHandle.target .handleIcon) {
    opacity: 1;
  }

  :deep(.vue-flow__nodesselection-rect) {
    box-sizing: content-box;
    padding: 8px;
    margin: -8px;
    border-radius: 4px;
  }

  &.multiSelectionMode :deep(.vue-flow__nodesselection-rect) {
    pointer-events: none;
  }
}
.edgeDisconnect {
  position: fixed;
  z-index: 1000;
  width: 32px;
  height: 32px;
  padding: 0;
  transform: translate(-50%, -50%);
}
.lineageDock {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  margin-top: 60px;
  margin-left: 20px;
  pointer-events: none;

  > * {
    pointer-events: auto;
  }

  .lineageToggleCard {
    border: 1px solid var(--el-border-color-lighter);
    border-radius: 14px;
    box-shadow: 0 10px 28px rgba(52, 18, 24, 0.1);

    :deep(.el-card__body) {
      display: flex;
      align-items: center;
      gap: 4px;
    }
  }

  .lineageToggle {
    height: 26px;
    padding: 0 8px;
    font-size: 12px;
    font-weight: 600;

    .lineageToggleText {
      margin-left: 4px;
      font-size: 12px;
      font-weight: 600;
    }
  }
}
</style>
