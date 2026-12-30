<template>
  <nodeSkeleton v-bind="nodeProps" style="width: 320px">
    <button v-loading="modelLoading" type="button" class="directorContent nopan" :disabled="modelLoading" :title="modelError || undefined" aria-label="打开导演台" @dblclick.stop @click.stop="openEditor">
      <img v-if="preview" class="scenePreview" :src="preview" alt="最后镜头" draggable="false" />
      <div v-else class="emptyPreview">
        <icon-cube3d-sphere :size="38" stroke="1.2" />
      </div>
    </button>
  </nodeSkeleton>
  <sceneEditor v-if="editing" v-model:anchors="anchors" v-model:prompt="prompt" v-model:model="model" v-model:lighting="lighting" v-model:sceneSettings="sceneSettings"
    :scene="scene" :result="selectedPlan" :models="models" :modelsLoading="modelsLoading" :addingMannequin="addingMannequin"
    :plans="plans" :selectedPlanId="data.selectedPlanId ?? ''" :tasks="tasks" :modelUnavailable="modelSelection.disabled"
    :draft="draftView"
    :exportingVideo="exportingVideo" :exportingImage="exportingImage" :exportProgress="exportProgress"
    @exportVideo="exportVideo" @exportImage="exportImage" @addMannequin="addMannequin"
    @selectPlan="data.selectedPlanId = $event" @loadModels="loadModels" @generate="generate" @editInstruction="setPrompt" @close="editing = false"
    @viewDraft="viewDraftAction" @takeOverDraft="takeOverDraftAction" @confirmDraft="confirmDraftAction" @discardDraft="discardDraftAction">
    <template #input>
      <referenceItem v-if="refList.length" v-model="refList" @preview="setReferencePreview" @remove="removeReference" />
      <promptInput v-model="promptModel" v-model:text="prompt" :references="referenceMentions" :materials="materialMentions" :selectMaterial="selectMaterialReference" :selectAsset="selectAssetReference" />
    </template>
  </sceneEditor>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useVueFlow } from "@vue-flow/core";
import { IconCube3dSphere } from "@tabler/icons-vue";
import { ElLoading, ElMessage } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, useNodeFiles, z, type NodeHandle, type NodeData, type NodeAiModel } from "@easyvideogen/nodes-scaffold/runtime";
import { useNodeReferences } from "@easyvideogen/node-shared/useNodeReferences";
import promptInput from "@easyvideogen/node-shared/promptInput";
import referenceItem from "@easyvideogen/node-shared/referenceItem";
import { userFacingErrorMessage } from "@easyvideogen/node-shared/nodeErrorAdvice";
import sceneEditor from "./sceneEditor.vue";
import { capturePreview, sceneSchema, createEmptyScene, createMannequinObject, createStage, disposeStage, getSceneLighting, type LightingSettings, type SceneDocument, type SceneSettings } from "./scene";
import { createDirectorDraft, directorDraftEditSchema } from "./agentTools";
import { DirectorDraftSessions, type DirectorDraftBase } from "./directorDraftSessions";
import { DirectorJobs } from "./directorJobs";
import { createDirectorReader } from "./directorRead";
import { combineDirectorSignals, guardDirectorTools } from "./directorGeneration";
import { commitDirectorScene } from "./directorSceneCommit";
import { assertAnchorReferenceId } from "./directorTerms";
import { directorModelLoadState } from "./modelLoadState";
import { resolveModelReference } from "./modelReference";
import { listDirectorPlans, selectDirectorPlan } from "./directorPlans";
import { captureDirectorAnchor, listDirectorAnchors, resolveAnchorForExport } from "./directorAnchors";
import { DirectorExportRuns, exportFrameDiscovery, exportStopSignal, parseExportAspect, publishExportResult } from "./directorExport";
import { samplePlanCameraAt } from "./directorAnchors";
import { migrateHistoricalPlans } from "./directorPlanMigration";
import { placeDirectorArtifact } from "./directorArtifactPlacement";
import { DirectorTaskRegistry, gateNodeDelete } from "./directorTaskLifecycle";
import { DirectorPreviewState } from "./directorPreviewState";
import { deriveModelSelection } from "./directorModelSelection";
import { directorFrameCount } from "./renderMedia";
import { DirectorShotCards } from "./directorShotCards";
import { jointPoseEditOperations } from "./directorPoseEdits";
import { assertGenerationReady } from "./directorGenerationPreflight";
import { draftEditOperationsFromGeneration, runDirectorGeneration } from "./directorGeneratePlan";
import { DirectorVideoJobs } from "./directorVideoJobs";
import { decideVideoExport, directorVideoFps, ffmpegToolsReady } from "./directorVideoExport";
import { DirectorSaveQueue } from "./directorSaveQueue";
import { DEFAULT_TIMELINE_TIMEBASE } from "@easyvideogen/node-shared/timeline/types";
import { recordDirectorTransaction, undoDirectorTransaction, type DirectorTransaction } from "./directorTransactions";
import { openDirectorJobCheckpointWriter, readDirectorJobCheckpoint, recoverDirectorJob, saveDirectorJobCheckpoint, type DirectorJobCheckpoint } from "./directorJobCheckpoints";
import { directorPrompt } from "./agentPrompt";
import { anchorSchema, prepareMotion, sampleMotion, type CameraAnchor } from "./motion";
import { directorPlanSchema, prepareSceneAnimation, type DirectorPlan, type DirectorGeneration } from "./sceneAnimation";
import { renderImage, renderVideo } from "./renderMedia";
import { isModelVersionPathForNode, isReadableModelPathForNode, readVerifiedModelVersion, recordPendingModelReference, writeModelVersion } from "./modelVersions";
import { bindSceneRefs } from "./planScenes";
import { sha256Hex } from "./modelVersions";

type PromptModel = NonNullable<InstanceType<typeof promptInput>["$props"]["modelValue"]>;
const modelDocumentSchema = z.strictObject({
  version: z.literal(1),
  scene: sceneSchema,
  plans: z.array(directorPlanSchema.safeExtend({
    id: z.string().min(1),
    instruction: z.string().optional(),
    // ACT: 历史方案引用不可变场景版本；旧方案迁移时补上，运行时输入仍只接受动画字段。
    sceneRef: z.strictObject({ path: z.string().min(1).max(4096), sha: z.string().regex(/^[0-9a-f]{64}$/) }).optional(),
  })),
});
type ModelDocument = z.infer<typeof modelDocumentSchema>;
defineOptions({
  inheritAttrs: false,
  icon: IconCube3dSphere,
  handles: [
    { id: "in", type: "target", dataType: ["STRING", "IMAGE", "VIDEO"], label: "文本、图片、视频输入" },
    { id: "image", type: "source", dataType: "IMAGE", label: "关键帧" },
    { id: "shot", type: "source", dataType: "STRING", label: "镜头卡" },
  ] satisfies NodeHandle[],
});
const { node, nodeProps, outputs, previewReady, ai, files, nodeEvent } = useNode({ label: "3D导演台" });
const vLoading = ElLoading.directive;
const { addNodes, findNode, getNodes, nodeTypes, removeNodes } = useVueFlow();
const mediaFiles = useNodeFiles();
const exportingVideo = ref(false);
const exportingImage = ref("");
const exportProgress = ref(0);
const exportController = new AbortController();
nodeEvent.on("delete", () => {
  if (exportingVideo.value || exportingImage.value) throw new Error("正在导出，请完成后再删除导演节点");
  // ACT: 删除与重载共用同一份运行状态；有生成任务在跑时必须先确认停止。
  const gate = gateNodeDelete({ runningTasks: generationTasks.runningCount, confirmedStop: false });
  if (!gate.allowed) throw new Error("导演节点正在生成方案，请先停止生成后再删除");
  for (const taskId of generationTasks.runningTaskIds()) generationTasks.requestStop(taskId, { reason: "删除导演节点" });
});
const data = computed(() => node.data as typeof node.data & {
  modelPath?: string;
  modelSnapshot?: ModelDocument;
  lighting?: LightingSettings;
  sceneSettings?: SceneSettings;
  prompt?: string;
  promptModel?: PromptModel;
  model?: string;
  anchors?: (CameraAnchor & { planId?: string })[];
  selectedPlanId?: string;
  /** 手工镜头卡覆盖：按方案 id 保存，显式重置才回到自动生成。 */
  shotOverrides?: Record<string, string>;
  /** 已存在但引用未切过去的模型版本：保留共享文件，等待人工核对引用。 */
  pendingModelReferences?: { path: string; modelHash: string }[];
  /** 落点失败但产物已结算的记录：保存真实散列，重试只重做落点。 */
  pendingPlacements?: PendingPlacement[];
  /** 已提交的导演台变更：记载前后模型引用与受权会话，供人工撤销入口消费。 */
  directorTransactions?: DirectorTransaction[];
});

type PendingPlacement = { artifactId: string; kind: "image" | "video"; targetType: string; label: string; aspect: number; artifact: { path: string; mimeType: string; sha256: string }; nodeId?: string };
const { refList, referenceMentions, materialMentions, selectMaterialReference, selectAssetReference, setReferencePreview, removeReference } = useNodeReferences();
const promptModel = computed({ get: () => data.value.promptModel ?? [], set: (value: PromptModel) => { data.value.promptModel = value; } });
type DirectorAnchor = CameraAnchor & { planId?: string };
const anchorWithPlanSchema = anchorSchema.extend({ planId: z.string().min(1).max(100).optional() });
const anchors = computed({ get: () => data.value.anchors ?? [], set: (value: DirectorAnchor[]) => { data.value.anchors = value; } });
const prompt = computed({ get: () => data.value.prompt ?? "", set: (value: string) => { data.value.prompt = value; } });
const model = computed({ get: () => data.value.model ?? "", set: (value: string) => { data.value.model = value; } });
// ACT: 场景和动画只在节点内部持有，画布数据仅保存文件引用，避免拖动时遍历大量关键帧。
const modelDocument = shallowRef<ModelDocument>({ version: 1, scene: createEmptyScene(), plans: [] });
const plans = computed(() => modelDocument.value.plans);
const selectedPlan = computed(() => plans.value.find(plan => plan.id === data.value.selectedPlanId));
const shotCards = new DirectorShotCards(data.value.shotOverrides);

function formatPoint(point: { x: number; y: number; z: number }) {
  return `(${point.x.toFixed(1)}, ${point.y.toFixed(1)}, ${point.z.toFixed(1)})`;
}

// ACT: 镜头卡使用确定性中文散文模板（名称/时长/机位与运动），不调用模型；按 200 字符硬截断，保证输出稳定且可被下游文本节点消费。
function buildShotCard(plan: DirectorPlan) {
  const first = plan.cameraFrames[0]!;
  const last = plan.cameraFrames.at(-1)!;
  const movement = plan.cameraFrames.length > 1
    ? `${plan.cameraFrames.length} 个机位，从 ${formatPoint(first.view.camera.position)} 移动到 ${formatPoint(last.view.camera.position)}，${[...new Set(plan.cameraFrames.map(frame => frame.easing))].join("、")}`
    : `固定机位 ${formatPoint(first.view.camera.position)}`;
  return `镜头「${plan.name}」，时长 ${plan.duration} 秒，机位与运动：${movement}；看向 ${formatPoint(first.view.controls.target)}，视角 ${first.view.camera.fov}°。`.slice(0, 200);
}

watch(selectedPlan, (plan) => {
  if (!plan) {
    delete outputs.value.shot;
    return;
  }
  // ACT: 手工卡按方案保留，切换方案显示各自文本；只有显式重置才回到自动生成。
  outputs.value.shot = { dataType: "STRING", value: shotCards.resolve(plan.id, buildShotCard(plan)) };
}, { immediate: true });

const scene = computed(() => modelDocument.value.scene);
const lighting = computed({ get: () => ({ ...getSceneLighting(scene.value), ...data.value.lighting }), set: (value: LightingSettings) => { data.value.lighting = value; } });
const sceneSettings = computed({ get: () => ({ gridVisible: true, skyVisible: true, ...data.value.sceneSettings }), set: (value: SceneSettings) => { data.value.sceneSettings = value; } });
const editing = ref(false);
const tasks = ref<DirectorGeneration[]>([]);
const modelsLoading = ref(false);
const models = ref<NodeAiModel[]>([]);
const selectedModel = computed(() => models.value.find(item => JSON.stringify([item.providerId, item.modelId]) === model.value));
const preview = ref("");
const modelLoading = ref(true);
const modelError = ref("");
const addingMannequin = ref(false);
const saveQueue = new DirectorSaveQueue();
/** 本节点文档版本：每次成功写入版本文件后递增，作为草稿基线的一部分。 */
let modelRevision = 0;
/** 进行中的生成任务控制器：每个任务独立，节点卸载经 exportController 一并中止。 */
const generationControllers = new Map<string, AbortController>();
/** 导帧并发闸：按 opId 去重，不同请求返回忙并保留首项。 */
const exportRuns = new DirectorExportRuns();
/** 手工姿态编辑复用的草稿：区分会话，确认前不改当前模型。 */
const manualDraftIds = new Map<string, string>();
/** 视频导出作业账本：提交快速返回 jobId，终态按 seq 查询。 */
const videoJobs = new DirectorVideoJobs();
/** 生成任务运行状态：人工接管后迟到回复不再提交。 */
const generationTasks = new DirectorTaskRegistry();
/** 人工代次：手工编辑场景/方案时递增，迟到的生成结果代次不符就不提交。 */
const manualEpoch = ref(0);
// ACT: 产物入轨走工作区真实时间轴工具（由工作台 provide），不再维护节点私有片段计数。
const timelinePort = inject<(() => { call: (request: unknown, signal?: AbortSignal) => Promise<unknown> } | undefined) | undefined>("timeline", undefined);
const currentCanvasPath = inject<(() => string) | undefined>("currentCanvasPath", undefined);
// ACT: 项目画幅来自首页确认的视频设置；未提供、auto 或非法值一律按 16:9 冻结。
const projectVideoSettings = inject<(() => { ratio?: unknown } | undefined) | undefined>("videoSettings", undefined);
type PendingTimelineInsert = {
  previewId: string;
  previewHash: string;
  clipId: string;
  trackId: string;
  artifact: { path: string; mimeType: string; sha256: string; version?: string };
  canvasPath: string;
  planId: string;
  modelRevision: number;
  selectedPlanId: string;
  session: string;
  nodeId: string;
  epoch: number;
};
const pendingTimelineInserts = new Map<string, PendingTimelineInsert>();
/** 导出回执：记录真实帧数与帧率，入轨未显式给时长时据此换算到时间轴时基。 */
type DirectorExportReceipt = { path: string; sha256: string; frameCount: number; fps: number };
const directorExportReceipts = new Map<string, DirectorExportReceipt>();
function resolveProjectAspectRatio(value: unknown): { ratio: string; aspect: number } {
  if (typeof value === "string" && value && value !== "auto") {
    const [width, height] = value.split(":").map(Number);
    if (Number.isFinite(width) && Number.isFinite(height) && width! > 0 && height! > 0) return { ratio: value, aspect: width! / height! };
  }
  return { ratio: "16:9", aspect: 16 / 9 };
}
function exportReceiptFrameCount(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
function exportReceiptFps(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 120 ? value : directorVideoFps;
}
function recordDirectorExportReceipt(input: { path: string; sha256: string; frameCount: number; fps: number }) {
  if (!input.path || !input.sha256 || !Number.isSafeInteger(input.frameCount) || input.frameCount < 1 || !Number.isFinite(input.fps) || input.fps <= 0) return;
  directorExportReceipts.set(input.path, input);
}
function directorInsertDurationTicks(input: { path: string; sha256: string; plan: DirectorPlan; explicit?: number }) {
  if (input.explicit !== undefined) return input.explicit;
  const receipt = directorExportReceipts.get(input.path);
  if (receipt && receipt.sha256 === input.sha256) return Math.max(1, Math.round(receipt.frameCount * DEFAULT_TIMELINE_TIMEBASE / receipt.fps));
  // ACT: 没有导出回执时按已选定方案时长换算，绝不使用固定两秒兜底。
  return Math.max(1, Math.round(input.plan.duration * DEFAULT_TIMELINE_TIMEBASE));
}
let disposed = false;
onBeforeUnmount(() => { disposed = true; exportController.abort(new Error("导演节点已关闭，导出已停止")); for (const controller of generationControllers.values()) controller.abort(new Error("导演节点已关闭，生成已停止"));
  generationControllers.clear();
  draftSessions.releaseNode(node.id);
  directorJobs.releaseNode(node.id);
});

async function writeModel(workspaceFiles: ReturnType<typeof files.getWorkspaceFiles>, value: ModelDocument) {
  // ACT: 新写入落到按内容散列命名的不可变版本文件，旧 model.json 只读兼容，不再覆盖。
  const written = await writeModelVersion(workspaceFiles, node.id, JSON.stringify(value));
  modelRevision += 1;
  return { path: written.path, created: written.created };
}

async function loadModel() {
  modelLoading.value = true;
  modelError.value = "";
  try {
    const { modelPath, modelSnapshot } = data.value;
    if (!modelPath && modelSnapshot === undefined) return;
    const workspaceFiles = files.getWorkspaceFiles();
    // ACT: 跨节点旧路径只有在带快照的合法复制时才继续；复制只带快照，路径由本节点重新分配。
    const reference = resolveModelReference({
      nodeId: node.id,
      ...(modelPath ? { modelPath } : {}),
      ...(modelSnapshot !== undefined ? { modelSnapshot } : {}),
    });
    const readablePath = reference.path;
    if (!readablePath && !reference.useSnapshot) return;
    const readFromSnapshot = reference.useSnapshot && modelSnapshot !== undefined;
    let value = modelDocumentSchema.parse(readFromSnapshot ? modelSnapshot : (
      readablePath && isModelVersionPathForNode(readablePath, node.id)
        ? JSON.parse(await readVerifiedModelVersion(workspaceFiles, node.id, readablePath))
        : await workspaceFiles.readJson(readablePath!)
    ));
    if (disposed) return;
    // 复制、跨画布粘贴时只传递一次快照，写入新节点目录成功后才移除快照。
    if (modelSnapshot) {
      const written = await writeModel(workspaceFiles, value);
      if (disposed) return;
      data.value.modelPath = written.path;
      delete data.value.modelSnapshot;
    }
    // ACT: 旧方案没有场景引用时，绑定首次迁移前已保存的版本，再把迁移后的文档写成新版本。
    if (value.plans.some(plan => !plan.sceneRef)) {
      const currentPath = data.value.modelPath;
      const versionPath = currentPath && isModelVersionPathForNode(currentPath, node.id)
        ? currentPath
        : (await writeModelVersion(workspaceFiles, node.id, JSON.stringify(value))).path;
      const sha = versionPath.split("/").at(-1)!.replace(/\.json$/, "");
      value = { ...value, plans: bindSceneRefs(value.plans, { path: versionPath, sha }).plans };
      if (!disposed) {
        data.value.modelPath = (await writeModel(workspaceFiles, value)).path;
      }
    }
    modelDocument.value = value;
    if (!selectedPlan.value) data.value.selectedPlanId = value.plans[0]?.id;
  } catch (error) {
    modelError.value = userFacingErrorMessage(error, "模型文件读取失败");
    if (!disposed) ElMessage.warning(`导演台加载失败：${modelError.value}`);
  } finally {
    modelLoading.value = false;
  }
}

let modelReady = loadModel();
async function openEditor() {
  if (modelError.value) modelReady = loadModel();
  await modelReady;
  if (!disposed && !modelError.value) editing.value = true;
}

async function addMannequin() {
  manualEpoch.value += 1;
  if (modelLoading.value || modelError.value || addingMannequin.value || exportingVideo.value || exportingImage.value || tasks.value.some(task => !task.error)) return;
  addingMannequin.value = true;
  try {
    const workspaceFiles = files.getWorkspaceFiles();
    const saving = saveQueue.save(crypto.randomUUID(), async () => {
      if (disposed) return undefined;
      const current = scene.value;
      const object = createMannequinObject(crypto.randomUUID());
      const mannequins = current.objectList.filter(item => item.objType === "mannequin");
      object.position.x = mannequins.length ? Math.max(...mannequins.map(item => item.position.x)) + 1 : 0;
      const nextScene: SceneDocument = { ...current, objectList: [...current.objectList, object] };
      if (!current.objectList.length) {
        nextScene.sceneConfig = {
          ...current.sceneConfig,
          camera: { ...current.sceneConfig.camera, position: { x: 3, y: 2.2, z: 4 } },
          controls: { target: { x: 0, y: 0.9, z: 0 } },
        };
      }
      const value: ModelDocument = { ...modelDocument.value, scene: sceneSchema.parse(nextScene) };
      const written = await writeModel(workspaceFiles, value);
      if (disposed) return;
      modelDocument.value = value;
      data.value.modelPath = written.path;
    });
    const saved = await saving;
    if (!saved.ok) throw new Error(saved.receipt.error || "人偶添加保存失败，请重试");
  } catch (error) {
    if (!disposed) ElMessage.warning(userFacingErrorMessage(error, "人偶添加失败"));
  } finally {
    addingMannequin.value = false;
  }
}

nodeEvent.on("copy", async () => {
  await nodeEvent.emit("save");
  if (modelError.value) throw new Error(`导演台模型未加载，无法复制：${modelError.value}`);
  return { modelPath: undefined, modelSnapshot: modelDocument.value };
});

nodeEvent.on("save", async (reason) => {
  await modelReady;
  let pending: Promise<void>;
  do {
    pending = saveQueue.pending;
    await pending;
  } while (pending !== saveQueue.pending);
  if (reason === "reload" && (exportingVideo.value || exportingImage.value || tasks.value.some(task => !task.error))) {
    throw new Error("导演台正在生成或导出，请完成后再刷新节点");
  }
});

/** 在导演节点旁创建展示产物节点；同一产物重试放置只创建一次。 */
function createCanvasExportNode(kind: "image" | "video", aspect: number, label: string, id = crypto.randomUUID()) {
  const type = `remote-${kind}Node`;
  const width = 240 * aspect + 18;
  const x = node.computedPosition.x + (node.dimensions.width || 320) + 80;
  let y = node.computedPosition.y;
  for (const other of [...getNodes.value].sort((a, b) => a.computedPosition.y - b.computedPosition.y)) {
    const position = other.computedPosition;
    if (position.x < x + width && position.x + (other.dimensions.width || 320) > x && position.y < y + 320 && position.y + (other.dimensions.height || 300) > y) {
      y = position.y + (other.dimensions.height || 300) + 24;
    }
  }
  addNodes({ id, type, position: { x, y }, data: { label, outputs: {} } });
  return { id, exportNode: findNode<NodeData & { exportProgress?: number }>(id)! };
}

async function exportToCanvas(kind: "image" | "video", key: string, aspect: number, render: (signal: AbortSignal) => Promise<File>) {
  if (kind === "video" ? exportingVideo.value : exportingImage.value) return;
  const type = `remote-${kind}Node`;
  if (kind === "video") { exportingVideo.value = true; exportProgress.value = 0; }
  else exportingImage.value = key;
  const id = crypto.randomUUID();
  let exportNode: ReturnType<typeof findNode<NodeData & { exportProgress?: number }>>;
  let discarded = false;
  let committed = false;
  let stopWatching = () => {};
  let artifactPath = "";
  try {
    // ACT: 先结算产物（渲染 + 上传到本节点目录），落点单独判定；目标类型消失时只拒绝放置，产物可找回。
    if (kind === "video") {
      // ACT: 导出进度只在当前运行中使用，不能写入画布或复制到另一个节点。
      stopWatching = watch([() => findNode(id), exportProgress], ([current, progress]) => {
        if (exportNode && current !== exportNode) discarded = true;
        if (!discarded && exportNode) exportNode.data.exportProgress = progress;
      }, { flush: "sync" });
    }
    const file = await render(exportController.signal);
    exportController.signal.throwIfAborted();
    if (discarded) return;
    // ACT: 落点前计算真实内容散列，失败时保存产物引用，重试先核散列再只重做落点。
    const artifactHash = await sha256Hex(await file.arrayBuffer());
    const label = kind === "video" ? selectedPlan.value?.name ?? "视频" : file.name.replace(/\.[^.]+$/, "");
    artifactPath = await mediaFiles.uploadFile(node.id, file);
    exportController.signal.throwIfAborted();
    if (discarded) return;
    if (findNode(node.id) !== node) throw new Error("画布节点已变化，请重新导出");
    // ACT: 产物已结算后独立放置；目标类型不可用时只拒绝放置并保留产物。
    const placement = placeDirectorArtifact({
      artifact: { path: artifactPath, mimeType: file.type, sha256: artifactHash },
      targetType: type,
      availableTypes: Object.keys(nodeTypes?.value ?? {}),
    });
    if (!placement.ok) {
      const pending: PendingPlacement = { artifactId: `placement-${crypto.randomUUID()}`, kind, targetType: type, label, aspect, artifact: placement.artifact };
      data.value.pendingPlacements = [
        ...(data.value.pendingPlacements ?? []).filter(item => !(item.artifact.path === placement.artifact.path && item.artifact.sha256 === placement.artifact.sha256)),
        pending,
      ];
      throw Object.assign(new Error(`${placement.reason}（产物：${placement.artifact.path}）`), { code: "placementFailed", data: { ...placement, pendingPlacement: pending } });
    }
    exportNode = createCanvasExportNode(kind, aspect, label, id).exportNode;
    if (kind === "video") {
      Object.defineProperty(exportNode.data, "exportProgress", { value: exportProgress.value, writable: true, configurable: true });
    }
    const path = artifactPath;
    // 更新已有输出对象，让已挂载的视频节点及连接它的节点同步收到结果。
    (exportNode.data.outputs ??= {})[kind] = {
      dataType: kind === "image" ? "IMAGE" : "VIDEO", value: { url: path, mimeType: file.type },
    };
    committed = true;
    if (kind === "video") exportProgress.value = 100;
    ElMessage.success(`${kind === "image" ? "图片" : "视频"}已导出到画布`);
  } catch (error) {
    if (!disposed && !discarded) ElMessage.warning(userFacingErrorMessage(error, "导出失败，请重试"));
    if (exportNode && findNode(id) === exportNode) removeNodes(id);
  } finally {
    stopWatching();
    if (exportNode) delete exportNode.data.exportProgress;
    // ACT: 产物写在导演节点自己的目录，放置失败也保留可找回，删除临时节点时不清理素材。
    if (kind === "video") exportingVideo.value = false;
    else exportingImage.value = "";
  }
}

function exportVideo(aspect: number) {
  const plan = selectedPlan.value;
  if (!plan) return;
  return exportToCanvas("video", "video", aspect, signal => renderVideo(scene.value, plan, aspect, signal, value => { exportProgress.value = value; }, lighting.value, sceneSettings.value));
}

function exportImage(anchor: CameraAnchor, aspect: number, time: number) {
  const name = `关键帧${anchors.value.findIndex(item => item.id === anchor.id) + 1}`;
  return exportToCanvas("image", anchor.id, aspect, async signal => {
    const file = await renderImage(scene.value, anchor, aspect, time, signal, selectedPlan.value, lighting.value, sceneSettings.value);
    return new File([file], `${name}.png`, { type: file.type });
  });
}

/** 落点重试入口：先核对产物真实散列，只重做放置；同一产物已放置时不再新增节点。 */
nodeTools.register({
  name: "retryDirectorPlacement",
  description: "重试上次失败的画布落点：先核对已保存产物的真实 SHA-256，只重做放置，不重新渲染或上传；已放置的产物不会重复新增节点",
  parameters: z.strictObject({ artifactId: z.string().min(1).max(200).optional() }),
  async execute({ artifactId }, context) {
    context.signal?.throwIfAborted();
    const pendingList = data.value.pendingPlacements ?? [];
    if (!pendingList.length) throw Object.assign(new Error("没有待重试的落点产物"), { code: "placementMissing", status: 404 });
    const pending = [...pendingList].reverse().find(item => !artifactId || item.artifactId === artifactId);
    if (!pending) throw Object.assign(new Error("找不到对应的待重试落点产物"), { code: "placementMissing", status: 404 });
    const placedNode = pending.nodeId ? findNode(pending.nodeId) : undefined;
    if (placedNode) {
      // 同一产物只放一次：重试命中已放置节点，直接返回，不重复新增画布引用。
      return { ok: true, alreadyPlaced: true, artifactId: pending.artifactId, nodeId: pending.nodeId, artifact: pending.artifact };
    }
    const workspaceFiles = files.getWorkspaceFiles();
    let bytes: ArrayBuffer;
    try {
      bytes = await workspaceFiles.read(pending.artifact.path);
    } catch {
      throw Object.assign(new Error("产物文件已不可用，无法重试落点；请重新导出"), { code: "artifactMissing", status: 409 });
    }
    if (await sha256Hex(bytes) !== pending.artifact.sha256) {
      throw Object.assign(new Error("产物文件内容已变化，拒绝重试落点；请重新导出"), { code: "artifactChanged", status: 409 });
    }
    const placement = placeDirectorArtifact({ artifact: pending.artifact, targetType: pending.targetType, availableTypes: Object.keys(nodeTypes?.value ?? {}) });
    if (!placement.ok) {
      throw Object.assign(new Error(`${placement.reason}（产物：${placement.artifact.path}）`), { code: "placementFailed", data: placement });
    }
    const { id, exportNode } = createCanvasExportNode(pending.kind, pending.aspect, pending.label);
    (exportNode.data.outputs ??= {})[pending.kind] = {
      dataType: pending.kind === "image" ? "IMAGE" : "VIDEO", value: { url: pending.artifact.path, mimeType: pending.artifact.mimeType },
    };
    data.value.pendingPlacements = pendingList.map(item => item.artifactId === pending.artifactId ? { ...item, nodeId: id } : item);
    ElMessage.success(`${pending.kind === "image" ? "图片" : "视频"}已重试落点到画布`);
    return { ok: true, alreadyPlaced: false, artifactId: pending.artifactId, nodeId: id, artifact: pending.artifact };
  },
});

let modelsLoaded = false;
let modelsPromise: Promise<void> | undefined;
/** 共享在途模型清单加载：弹窗与 Agent 生成共用同一次请求，成功后不再重复拉取。 */
async function loadModels() {
  if (modelsPromise) return modelsPromise;
  if (modelsLoaded) return;
  modelsLoading.value = true;
  modelsPromise = (async () => {
    try {
      const available = await ai.getModels();
      if (disposed) return;
      models.value = available;
      modelsLoaded = true;
      const first = models.value[0];
      // ACT: 只给空配置选默认模型，保留暂时不可用的旧选择。
      if (!model.value) model.value = first ? JSON.stringify([first.providerId, first.modelId]) : "";
    } catch (error) {
      if (!disposed) ElMessage.warning(userFacingErrorMessage(error, "模型加载失败"));
    } finally {
      modelsLoading.value = false;
      modelsPromise = undefined;
    }
  })();
  return modelsPromise;
}

/** Agent 生成前等待实际模型清单；未打开导演弹窗时也能校验配置模型。 */
async function ensureModels() {
  if (modelsLoaded) return;
  await loadModels();
}

const referenceMediaPrefixes: Record<string, string> = { IMAGE: "image/", VIDEO: "video/" };

/** 引用素材只接受授权工作区内的相对路径；外部地址、绝对路径和越界路径一律拒绝。 */
function workspaceReferencePath(url: unknown) {
  if (typeof url !== "string" || !url || url.length > 4096) return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("/") || url.startsWith("\\")) return undefined;
  if (url.split("/").some(segment => segment === "" || segment === "." || segment === "..")) return undefined;
  return url;
}

type DirectorReadinessReference = { label: string; dataType?: string; value?: unknown };

/** 手工与 Agent 生成共用的引用解析：按工作区校验路径与媒体类型，并计算不可变内容散列。 */
async function resolveDirectorReferences(): Promise<
  | { ok: true; media: { dataType: string; value: unknown; sha256?: string }[]; readiness: DirectorReadinessReference[]; directory?: string }
  | { ok: false; code: "invalidReference" | "missingReference"; message: string; missingReferences: string[] }
> {
  const workspaceFiles = files.getWorkspaceFiles();
  const readiness: DirectorReadinessReference[] = [];
  const media: { dataType: string; value: unknown; sha256?: string }[] = [];
  let hasMedia = false;
  for (const [index, item] of refList.value.entries()) {
    const label = `引用 ${index + 1}`;
    const dataType = Array.isArray(item.dataType) ? item.dataType[0] : item.dataType;
    if (dataType !== "STRING" && dataType !== "IMAGE" && dataType !== "VIDEO") continue;
    readiness.push({ label, dataType, value: item.value });
    if (item.value === undefined) continue;
    if (dataType === "STRING") {
      if (typeof item.value !== "string") return { ok: false, code: "invalidReference", message: `引用素材格式不正确：${label}`, missingReferences: [] };
      media.push({ dataType, value: item.value });
      continue;
    }
    hasMedia = true;
    const value = item.value as { url?: unknown; mimeType?: unknown };
    const path = workspaceReferencePath(value?.url);
    const mimeType = typeof value?.mimeType === "string" ? value.mimeType : "";
    const prefix = referenceMediaPrefixes[dataType]!;
    if (!path || !mimeType.startsWith(prefix) || mimeType.length <= prefix.length) {
      return { ok: false, code: "invalidReference", message: `引用素材路径或类型不允许：${label}`, missingReferences: [] };
    }
    let bytes: ArrayBuffer;
    try {
      bytes = await workspaceFiles.read(path);
    } catch {
      return { ok: false, code: "missingReference", message: `引用素材已不可用：${label}`, missingReferences: [label] };
    }
    if (!bytes || bytes.byteLength === 0) return { ok: false, code: "missingReference", message: `引用素材内容为空：${label}`, missingReferences: [label] };
    media.push({ dataType, value: { url: path, mimeType }, sha256: await sha256Hex(bytes) });
  }
  const directory = hasMedia ? (await workspaceFiles.list()).directory : undefined;
  return { ok: true, media, readiness, ...(directory ? { directory } : {}) };
}

async function renderPreview(scene: SceneDocument, plan: DirectorPlan | undefined, lighting: LightingSettings, settings: SceneSettings) {
  const runtime = await createStage(document.createElement("canvas"), scene, undefined, undefined, lighting, settings);
  let player: ReturnType<typeof prepareSceneAnimation> | undefined;
  try {
    if (plan) {
      player = prepareSceneAnimation(runtime, plan);
      player.setTime(plan.duration);
      sampleMotion(runtime.camera, prepareMotion(plan.cameraFrames), plan.duration);
    }
    return capturePreview(runtime);
  } finally {
    player?.dispose();
    disposeStage(runtime);
  }
}

const planPreviews = new WeakMap<DirectorPlan, { scene: SceneDocument; lighting: LightingSettings; settings: SceneSettings; image: string }>();
// ACT: 切换方案时保留上一张缩略图并标加载中，只有匹配当前版本的结果才替换，避免连续切换闪空。
const modelSelection = computed(() => deriveModelSelection({ configuredModel: model.value, models: models.value }));
const previewState = new DirectorPreviewState(state => { preview.value = state.src; });
watch([scene, selectedPlan, lighting, sceneSettings, modelLoading, previewReady], async ([value, plan, light, settings, loading, ready]) => {
  const version = previewState.begin();
  if (!ready || loading || modelError.value) {
    previewState.reject(version);
    return;
  }
  try {
    const cached = plan && planPreviews.get(plan);
    const image = cached?.scene === value && JSON.stringify(cached.lighting) === JSON.stringify(light) && JSON.stringify(cached.settings) === JSON.stringify(settings) ? cached.image : await renderPreview(value, plan, light, settings);
    if (plan) planPreviews.set(plan, { scene: value, lighting: light, settings, image });
    if (disposed) return;
    previewState.resolve(version, image);
  } catch (error) {
    if (disposed) return;
    previewState.reject(version);
    ElMessage.warning(userFacingErrorMessage(error, "预览生成失败"));
  }
}, { immediate: true });

function setPrompt(value: string) {
  prompt.value = value;
  promptModel.value = value ? value.split("\n").map(text => [{ type: "Write", text }]) : [];
}

async function generate() {
  if (modelLoading.value || modelError.value || addingMannequin.value) return;
  const requirement = prompt.value.trim();
  if (!requirement) return;
  // 首次创建基础模型期间只接收一个请求，后续动画可并行生成。
  if (!scene.value.objectList.length && tasks.value.some(task => !task.error)) return;
  // ACT: 先按真实 getModels 返回派生模型；失效配置禁用发送并保留重选入口。
  if (modelSelection.value.disabled) {
    ElMessage.warning("所选生成模型已下架，请打开模型列表重新选择后再试");
    return;
  }
  // ACT: 再核对引用素材（路径、类型与内容）；失败保留输入并零请求。
  const resolved = await resolveDirectorReferences();
  if (!resolved.ok) {
    ElMessage.warning(resolved.code === "missingReference" ? `${resolved.message}，请重新连接或补充素材` : `${resolved.message}，请重新选择素材`);
    return;
  }
  const readiness = assertGenerationReady({ configuredModel: model.value, models: models.value, references: resolved.readiness });
  if (!readiness.ok) {
    ElMessage.warning(readiness.code === "modelUnavailable"
      ? "所选生成模型已下架，请重新选择后再试"
      : `引用节点还没有输出：${readiness.missingReferences.join("、")}，请先补充引用内容`);
    return;
  }
  const choice = readiness.choice!;
  const baseScene = scene.value;
  const basePlanId = data.value.selectedPlanId ?? "";
  const task = { id: crypto.randomUUID(), instruction: requirement };
  const taskController = new AbortController();
  generationControllers.set(task.id, taskController);
  // ACT: 人工代次在提交时定格；期间人工编辑或接管导致代次变化时，迟到回复不提交。
  const epochAtStart = manualEpoch.value;
  generationTasks.begin(task.id, epochAtStart);
  const taskSignal = combineDirectorSignals(taskController.signal, exportController.signal, generationTasks.stopSignal(task.id));
  tasks.value = [...tasks.value, task];
  setPrompt("");
  try {
    const workspaceFiles = files.getWorkspaceFiles();
    const references = anchors.value.map((value, index) => {
      const { camera, controls } = anchorWithPlanSchema.parse(value);
      return { order: index + 1, camera, controls };
    });
    const basePlan = selectedPlan.value;
    const draft = createDirectorDraft(
      JSON.parse(JSON.stringify(baseScene)),
      basePlan ? directorPlanSchema.parse({ name: basePlan.name, duration: basePlan.duration, tracks: basePlan.tracks, cameraFrames: basePlan.cameraFrames }) : undefined,
      JSON.parse(JSON.stringify(plans.value)),
    );
    if (disposed) return;
    taskSignal.throwIfAborted();
    await ai.generate({
      references: resolved.media as unknown as Parameters<typeof ai.generate>[0]["references"],
      providerId: choice.providerId,
      modelId: choice.modelId,
      systemPrompt: directorPrompt,
      prompt: JSON.stringify({ instruction: requirement, references, selectedPlanId: basePlanId, document: draft.summary() }),
      ...(resolved.directory ? { directory: resolved.directory } : {}),
      signal: taskSignal,
      // ACT: 每轮工具执行前后都检查合并信号；取消后后续工具不再编辑草稿，已消费的回复不写回。
      tools: guardDirectorTools(draft.tools, taskSignal),
    });
    // 取消发生在回复返回后：丢弃这一次回复，不落盘也不替换方案。
    taskSignal.throwIfAborted();
    if (disposed) return;
    if (!draft.edited) throw new Error("Agent 未修改方案，原方案未修改，请重试。");
    const result = draft.read();
    const nextScene = draft.sceneChanged ? result.scene : baseScene;
    const plan = { ...result.plan, id: task.id, instruction: requirement };
    // 工具仅编辑草稿；完成后验证实际渲染，成功落盘才替换当前方案。
    const previewLighting = { ...getSceneLighting(nextScene), ...data.value.lighting };
    const previewSettings = sceneSettings.value;
    const image = await renderPreview(nextScene, plan, previewLighting, previewSettings);
    if (disposed) return;
    // 动画请求可以并行生成，同一模型文件顺序保存，写入成功后才替换当前场景。
    const saving = saveQueue.save(task.id, async () => {
      if (disposed) return undefined;
      // ACT: 提交前复核人工代次与任务状态：接管或手工编辑后的迟到结果不再写入。
      if (!generationTasks.canCommit(task.id, manualEpoch.value) || manualEpoch.value !== epochAtStart) {
        throw new Error("方案已被人工修改，本次生成结果没有提交");
      }
      if (scene.value !== baseScene) throw new Error("基础模型已被另一条指令更新，请基于当前模型重试。");
      // ACT: 历史方案按自己不可变的 sceneRef 回放，新场景删物体不丢旧轨道。
      const nextSceneRef = data.value.modelPath && isModelVersionPathForNode(data.value.modelPath, node.id)
        ? { path: data.value.modelPath, sha: data.value.modelPath.split("/").at(-1)!.replace(/\.json$/, "") }
        : { path: "", sha: await sha256Hex(JSON.stringify(nextScene)) };
      const previousPlans = draft.sceneChanged
        ? migrateHistoricalPlans(plans.value, { nextSceneRef, nextSceneObjectIds: nextScene.objectList.map(object => object.threeJsonId) })
        : plans.value;
      const value: ModelDocument = { version: 1, scene: nextScene, plans: [...previousPlans, plan] };
      const written = await writeModel(workspaceFiles, value);
      if (disposed) return;
      planPreviews.set(plan, { scene: nextScene, lighting: previewLighting, settings: previewSettings, image });
      modelDocument.value = value;
      data.value.modelPath = written.path;
      if ((data.value.selectedPlanId ?? "") === basePlanId) data.value.selectedPlanId = plan.id;
    });
    const saved = await saving;
    if (!saved.ok) throw new Error(saved.receipt.error || "生成结果保存失败，请重试");
    tasks.value = tasks.value.filter(item => item.id !== task.id);
  } catch (error) {
    if (!disposed) tasks.value = tasks.value.map(item => item.id === task.id ? { ...item, error: userFacingErrorMessage(error, "生成失败，请重试") } : item);
  } finally {
    generationTasks.finish(task.id);
    generationControllers.delete(task.id);
  }
}

const draftSessions = new DirectorDraftSessions();
const directorJobs = new DirectorJobs();
const directorBaseSchema = z.strictObject({
  canvasRevision: z.string().max(4096),
  modelHash: z.string().min(1).max(128),
  draftRevision: z.number().int().nonnegative(),
});

type DirectorDraftView = {
  draftId: string;
  draftVersion?: number;
  planId?: string;
  previewId?: string;
  previewHash?: string;
  changedPaths?: string[];
  previewStale?: boolean;
  takenOver?: boolean;
};

type DirectorCallContext = {
  sessionFile?: string;
  runId?: string;
  opId?: string;
  /** 宿主首次工具调用的逻辑请求身份：重派不变，换意图才换号。 */
  requestId?: string;
  jobId?: string;
  credential?: string;
  credentialExpiresAt?: string;
  expectedRevision?: string | number;
  ownerEpoch?: number;
  signal?: AbortSignal;
};

function draftSessionOf(context: { sessionFile?: string; runId?: string }) {
  return context.sessionFile ?? context.runId ?? "local";
}

/** 宿主画布版本以调用上下文为准；没有宿主版本时用空串，不再拿节点文档序号冒充。 */
function hostCanvasRevision(context: DirectorCallContext = {}) {
  return context.expectedRevision !== undefined ? String(context.expectedRevision) : "";
}

/** 空模型用 absent 作为散列；有模型时取当前文档真实内容散列。 */
function hasDirectorModel() {
  return Boolean(data.value.modelPath) || modelDocument.value.plans.length > 0 || modelDocument.value.scene.objectList.length > 0;
}

/** 草稿三元组：宿主画布版本 + 实际模型散列 + 节点文档修订。 */
async function currentDraftBase(context: DirectorCallContext = {}): Promise<DirectorDraftBase> {
  return {
    canvasRevision: hostCanvasRevision(context),
    modelHash: hasDirectorModel() ? await sha256Hex(JSON.stringify(modelDocument.value)) : "absent",
    draftRevision: modelRevision,
  };
}

function sameDraftBase(left: DirectorDraftBase, right: DirectorDraftBase) {
  return left.canvasRevision === right.canvasRevision && left.modelHash === right.modelHash && left.draftRevision === right.draftRevision;
}

/** 当前人工代次：宿主给了 ownerEpoch 就以宿主为准，否则用本窗口接管计数。 */
function draftEpoch(context: { ownerEpoch?: number } = {}) {
  return typeof context.ownerEpoch === "number" ? context.ownerEpoch : manualEpoch.value;
}

/** 入轨主体冻结用的人工代次：宿主代次与本窗口接管计数取高者，任一前进都使旧票失效。 */
function directorInsertEpoch(context: DirectorCallContext = {}) {
  return Math.max(typeof context.ownerEpoch === "number" ? context.ownerEpoch : 0, manualEpoch.value);
}

function initialPlanId() {
  return `plan-${node.id}-initial`.slice(0, 100);
}

/** 空节点只存在于草稿的初始方案：稳定 ID，提交前不写模型。 */
function initialDraftPlan(): { planId: string; plan: { name: string; duration: number; tracks: DirectorPlan["tracks"]; cameraFrames: DirectorPlan["cameraFrames"] } } {
  const anchor = anchorWithPlanSchema.parse(anchors.value[0] ?? { id: crypto.randomUUID(), camera: { position: { x: 5, y: 3, z: 5 }, fov: 45, near: 0.1, far: 2000 }, controls: { target: { x: 0, y: 1, z: 0 } } });
  return {
    planId: initialPlanId(),
    plan: { name: "镜头", duration: 2, tracks: [], cameraFrames: [{ time: 0, easing: "linear" as const, view: { camera: anchor.camera, controls: anchor.controls } }] },
  };
}

const draftView = ref<DirectorDraftView | undefined>(undefined);
const draftApproval = ref<{ draftId: string; draftVersion: number; previewId: string } | undefined>(undefined);
const takenOverDraftIds = new Set<string>();

/** 面板投影：当前节点最近的有效草稿及其预览；批准被消费、版本变化或丢弃后立即撤销显示。 */
function refreshDraftView() {
  const active = draftSessions.activeDraft(node.id);
  const takenOver = active ? takenOverDraftIds.has(active.draftId) : false;
  draftView.value = active
    ? {
        draftId: active.draftId,
        draftVersion: active.draftVersion,
        ...(active.planId ? { planId: active.planId } : {}),
        ...(active.previewId ? { previewId: active.previewId, previewHash: active.previewHash } : {}),
        changedPaths: active.changedPaths,
        previewStale: active.previewStale || takenOver,
        takenOver,
      }
    : undefined;
  if (draftApproval.value && (!active || active.draftId !== draftApproval.value.draftId || active.draftVersion !== draftApproval.value.draftVersion || active.previewId !== draftApproval.value.previewId)) {
    draftApproval.value = undefined;
  }
}

/** 查看草稿：生成或刷新差异摘要（只预览，不写模型）；新查看解除接管标记，可重新确认。 */
async function viewDraftAction() {
  const active = draftSessions.activeDraft(node.id);
  if (!active) {
    refreshDraftView();
    return;
  }
  takenOverDraftIds.delete(active.draftId);
  if (!active.previewId) {
    try {
      await draftSessions.preview({ draftId: active.draftId, session: active.session });
    } catch (error) {
      ElMessage.warning(userFacingErrorMessage(error, "草稿预览失败，请重新生成草稿"));
    }
  }
  refreshDraftView();
}

/** 确认草稿：只由人工面板签发一次性批准，绑定会话、节点、目标方案、版本、代次与候选散列。 */
function confirmDraftAction() {
  const active = draftSessions.activeDraft(node.id);
  if (!active?.previewId || !active.previewHash) {
    ElMessage.warning("当前草稿还没有可确认的预览，请先查看草稿");
    return;
  }
  try {
    const approval = draftSessions.approveForNode({
      nodeId: node.id,
      draftId: active.draftId,
      previewId: active.previewId,
      previewHash: active.previewHash,
      draftVersion: active.draftVersion,
      epoch: manualEpoch.value,
    });
    draftApproval.value = { draftId: active.draftId, draftVersion: active.draftVersion, previewId: active.previewId };
    refreshDraftView();
    return approval;
  } catch (error) {
    ElMessage.warning(userFacingErrorMessage(error, "确认草稿失败，请重新查看预览后再试"));
  }
}

/** 接管草稿：人工代次前进，停止在途生成，旧批准与旧预览一律失效。 */
function takeOverDraftAction() {
  manualEpoch.value += 1;
  const active = draftSessions.activeDraft(node.id);
  if (active) takenOverDraftIds.add(active.draftId);
  for (const taskId of generationTasks.runningTaskIds()) generationTasks.requestStop(taskId, { reason: "人工接管" });
  refreshDraftView();
}

/** 丢弃草稿：只释放内存与待用批准，模型散列保持不变。 */
function discardDraftAction() {
  const active = draftSessions.activeDraft(node.id);
  if (!active) {
    refreshDraftView();
    return;
  }
  try {
    draftSessions.discardForNode({ nodeId: node.id, draftId: active.draftId });
    takenOverDraftIds.delete(active.draftId);
    draftApproval.value = undefined;
    for (const [session, draftId] of manualDraftIds) if (draftId === active.draftId) manualDraftIds.delete(session);
    refreshDraftView();
  } catch (error) {
    ElMessage.warning(userFacingErrorMessage(error, "丢弃草稿失败，请重试"));
  }
}

/** 草稿入口：begin/read/edit/preview/discard 共用同一份宿主会话，提交写盘留给 commitDraft。 */
nodeTools.register({
  name: "beginDraft",
  description: "在给定基线上开启独立导演草稿；返回 draftId 与 draftVersion=0，后续编辑只改草稿，不影响当前节点文档",
  parameters: z.strictObject({ base: directorBaseSchema, planId: z.string().min(1).max(100).optional() }),
  async execute({ base, planId }, context) {
    context.signal?.throwIfAborted();
    await modelReady;
    context.signal?.throwIfAborted();
    if (modelError.value) throw new Error(`导演台模型未加载，无法开启草稿：${modelError.value}`);
    // ACT: 目标方案在开启时冻结：显式 planId 优先，否则当前选中方案；空节点只在草稿内生成稳定 ID 的初始方案。
    const explicit = planId ? modelDocument.value.plans.find(item => item.id === planId) : selectedPlan.value;
    if (planId && !explicit) throw new Error(`找不到方案：${planId}`);
    const initial = explicit ? undefined : initialDraftPlan();
    const plan = explicit ?? initial!.plan;
    const targetPlanId = explicit?.id ?? initial!.planId;
    const basePlan = { name: plan.name, duration: plan.duration, tracks: plan.tracks, cameraFrames: plan.cameraFrames };
    const begun = draftSessions.begin({
      nodeId: node.id,
      session: draftSessionOf(context),
      scene: modelDocument.value.scene,
      plan: basePlan,
      planId: targetPlanId,
      base,
      current: await currentDraftBase(context),
    });
    refreshDraftView();
    return begun;
  },
});

nodeTools.register({
  name: "editDraft",
  description: "在草稿上原子批量修改 scene / plan：任一项非法整批不生效，成功后 draftVersion 只加一",
  parameters: z.strictObject({
    draftId: z.string().min(1).max(100),
    draftVersion: z.number().int().nonnegative(),
    base: directorBaseSchema,
    operations: directorDraftEditSchema.shape.operations,
  }),
  execute({ draftId, draftVersion, base, operations }, context) {
    context.signal?.throwIfAborted();
    // ACT: 每次编辑前复核人工代次：接管后迟到的编辑请求不能继续改草稿。
    if (draftEpoch(context) < manualEpoch.value) {
      throw Object.assign(new Error("人工接管后旧草稿不能再编辑；请重新读取并开启草稿"), { code: "DIRECTOR_DRAFT_EPOCH_STALE", status: 409 });
    }
    const result = draftSessions.edit({ draftId, session: draftSessionOf(context), baseDraftVersion: draftVersion, operations, base });
    refreshDraftView();
    return { draftVersion: result.draftVersion, changedPaths: result.changedPaths, validation: result.validation };
  },
});

nodeTools.register({
  name: "previewDraft",
  description: "为当前草稿生成一次性预览票据；草稿再被修改后旧票据失效",
  parameters: z.strictObject({ draftId: z.string().min(1).max(100), base: directorBaseSchema }),
  async execute({ draftId, base }, context) {
    context.signal?.throwIfAborted();
    const preview = await draftSessions.preview({ draftId, session: draftSessionOf(context), base });
    refreshDraftView();
    return preview;
  },
});

nodeTools.register({
  name: "discardDraft",
  description: "丢弃本人会话草稿，只释放内存，不改当前节点文档；需要提供开启草稿时的基线",
  parameters: z.strictObject({ draftId: z.string().min(1).max(100), base: directorBaseSchema }),
  execute({ draftId, base }, context) {
    const discarded = draftSessions.discard({ draftId, session: draftSessionOf(context), base });
    takenOverDraftIds.delete(draftId);
    refreshDraftView();
    return { discarded };
  },
});

nodeTools.register({
  name: "commitDraft",
  description: "用一次性预览批准把草稿写成不可变模型版本，并在画布保存链里切换当前节点引用；同一批准只能提交一次",
  parameters: z.strictObject({
    draftId: z.string().min(1).max(100),
    draftVersion: z.number().int().nonnegative(),
    previewId: z.string().min(1).max(200),
    previewHash: z.string().min(1).max(128),
    base: directorBaseSchema,
  }),
  async execute({ draftId, draftVersion, previewId, previewHash, base }, context) {
    context.signal?.throwIfAborted();
    await modelReady;
    context.signal?.throwIfAborted();
    if (modelError.value) throw new Error(`导演台模型未加载，无法提交：${modelError.value}`);
    // ACT: 接管后旧批准失效；人工界面签发批准时的代次必须仍与当前代次一致。
    const epoch = draftEpoch(context);
    if (epoch < manualEpoch.value) {
      throw Object.assign(new Error("人工接管后旧确认已失效，本次提交没有写入；请重新查看预览并确认"), { code: "DIRECTOR_DRAFT_APPROVAL_STALE", status: 409 });
    }
    const session = draftSessionOf(context);
    // 读取只用于确认目标方案与归属；批准仍由 commit 原子校验并消费。
    const record = draftSessions.read({ draftId, session });
    const planId = record.planId ?? "";
    const targetExists = planId ? modelDocument.value.plans.some(item => item.id === planId) : false;
    const selected = data.value.selectedPlanId ?? "";
    // ACT: 方案在开启草稿时冻结：提交前核对当前方案仍是目标方案，不允许把 A 的起草重定向到 B。
    if (planId && (targetExists ? selected !== planId : Boolean(selected) && selected !== planId)) {
      throw Object.assign(new Error("目标方案已变化，本次提交没有写入；请重新在目标方案上起草"), { code: "DIRECTOR_DRAFT_TARGET_CHANGED", status: 409 });
    }
    // ACT: 提交前统一复核宿主画布版本、模型散列与文档修订三元组，旧版一律 0 写。
    const currentBase = await currentDraftBase(context);
    if (!sameDraftBase(base, currentBase)) {
      throw Object.assign(new Error("画布或模型版本已变化，本次提交没有写入；请重新读取后再试"), { code: "DIRECTOR_DRAFT_BASE_STALE", status: 409 });
    }
    const workspaceFiles = files.getWorkspaceFiles();
    const beforeReference = {
      ...(data.value.modelPath ? { modelPath: data.value.modelPath } : {}),
      modelHash: currentBase.modelHash,
      ...(data.value.selectedPlanId ? { selectedPlanId: data.value.selectedPlanId } : {}),
    };
    const committed = await draftSessions.commit({
      draftId,
      session,
      draftVersion,
      previewId,
      previewHash,
      epoch,
      base,
      async write(document) {
        const current = modelDocument.value;
        // 提交只接受完整方案；未补齐的草稿在这里被拒绝，不会写入半个方案。
        const completePlan = directorPlanSchema.parse(document.plan);
        const plans = current.plans.map(item => item.id === planId
          ? { ...completePlan, id: item.id, ...(item.instruction ? { instruction: item.instruction } : {}), ...(item.sceneRef ? { sceneRef: item.sceneRef } : {}) }
          : item);
        const next: ModelDocument = { version: 1, scene: document.scene, plans: plans.length ? plans : [{ ...completePlan, id: planId }] };
        // ACT: 清理失败与补偿登记失败都不能吞：保留可能仍被引用的版本，向上传待核对并禁止自动重试切指针。
        let pendingFailure: { reference: { path: string; modelHash: string }; kind: "cleanup" | "record" } | undefined;
        const rememberPendingModelReference = (reference: { path: string; modelHash: string }) => {
          const existing = data.value.pendingModelReferences ?? [];
          if (!existing.some(item => item.path === reference.path && item.modelHash === reference.modelHash)) {
            data.value.pendingModelReferences = [...existing, reference];
          }
        };
        let saved: Awaited<ReturnType<typeof commitDirectorScene>>;
        try {
          // ACT: 不可变版本先写，画布 CAS 确认后才切换引用；两个窗口同基线时只有一个能提交。
          saved = await commitDirectorScene({
            current: { modelHash: currentBase.modelHash, canvasRevision: currentBase.canvasRevision },
            base,
            writeVersion: async () => {
              const written = await writeModel(workspaceFiles, next);
              return { path: written.path, modelHash: await sha256Hex(JSON.stringify(next)), created: written.created };
            },
            saveCanvas: async version => {
              if (disposed) throw new Error("导演节点已关闭，本次提交没有切换引用");
              const previousPath = data.value.modelPath;
              const previousPlanId = data.value.selectedPlanId;
              data.value.modelPath = version.path;
              data.value.selectedPlanId = planId;
              try {
                await nodeEvent.emit("save");
              } catch (error) {
                // 画布引用提交失败：保留旧引用，未引用的版本由 discardVersion 清理。
                data.value.modelPath = previousPath;
                data.value.selectedPlanId = previousPlanId;
                throw error;
              }
              modelDocument.value = next;
            },
            discardVersion: async path => {
              try {
                await workspaceFiles.remove(path);
              } catch (error) {
                // ACT: 版本已写但引用没切、清理也失败：保留文件并登记待核对，不能静默留下孤儿版本。
                const reference = { path, modelHash: path.split("/").at(-1)!.replace(/\.json$/, "") };
                pendingFailure = { reference, kind: "cleanup" };
                rememberPendingModelReference(reference);
                try {
                  await recordPendingModelReference(workspaceFiles, node.id, reference);
                } catch (recordError) {
                  pendingFailure = { reference, kind: "record" };
                  throw recordError;
                }
                throw error;
              }
            },
            onPendingReference: async reference => {
              rememberPendingModelReference(reference);
              try {
                await recordPendingModelReference(workspaceFiles, node.id, reference);
              } catch (error) {
                // ACT: 补偿清单落盘失败必须向上传播；保留两版并停在待核对，不自动重试切换指针。
                pendingFailure = { reference, kind: "record" };
                throw error;
              }
            },
          });
        } catch (error) {
          if (!pendingFailure) throw error;
          const message = pendingFailure.kind === "record"
            ? "画布引用没有切换成功，待核对引用也未能落盘；旧引用保持不变，新版本已保留，请人工核对后再提交"
            : "画布引用没有切换成功，未引用版本也未能清理；旧引用保持不变，两个版本均已保留，请人工核对后再提交";
          throw Object.assign(new Error(message), {
            code: "DIRECTOR_MODEL_RECONCILE_REQUIRED",
            status: 409,
            state: "reconcileRequired",
            reconcileRequired: true,
            pendingReference: pendingFailure.reference,
            cause: error,
          });
        }
        // ACT: 落盘成功后记载前后模型引用与受权会话；撤销只恢复引用，不删除任何媒体或版本文件。
        const transaction = recordDirectorTransaction({
          transactionId: saved.transactionId,
          nodeId: node.id,
          before: beforeReference,
          after: { modelPath: saved.path, modelHash: saved.modelHash, selectedPlanId: planId },
          targetGeneration: manualEpoch.value,
          authorizedSession: session,
        });
        data.value.directorTransactions = [...(data.value.directorTransactions ?? []), transaction];
        return { revision: String(modelRevision), modelHash: saved.modelHash, transactionId: saved.transactionId, planId };
      },
    });
    // 提交完成即释放草稿内存与待用批准，面板不再显示已提交草稿。
    try { draftSessions.discardForNode({ nodeId: node.id, draftId }); } catch { /* 已被丢弃或到期 */ }
    takenOverDraftIds.delete(draftId);
    draftApproval.value = undefined;
    for (const [owner, currentDraftId] of manualDraftIds) if (currentDraftId === draftId) manualDraftIds.delete(owner);
    refreshDraftView();
    return committed;
  },
});

nodeTools.register({
  name: "undoDirectorTransaction",
  description: "人工撤销最近一次已提交的导演台变更：先核对当前模型仍等于该事务结果，再恢复提交前的模型引用与方案选择；不删除任何媒体或版本文件",
  parameters: z.strictObject({ transactionId: z.string().min(1).max(200).optional() }),
  async execute({ transactionId }, context) {
    context.signal?.throwIfAborted();
    await modelReady;
    context.signal?.throwIfAborted();
    const session = draftSessionOf(context);
    const transactions = data.value.directorTransactions ?? [];
    const transaction = transactionId
      ? transactions.find(item => item.transactionId === transactionId)
      : [...transactions].reverse().find(item => item.authorizedSession === session);
    if (!transaction || transaction.nodeId !== node.id) {
      throw Object.assign(new Error("找不到可撤销的导演台变更"), { code: "DIRECTOR_TRANSACTION_NOT_FOUND", status: 404 });
    }
    // 只有受权提交该变更的会话能消费撤销；其他会话按无权撤销拒绝。
    if (transaction.authorizedSession !== session) {
      throw Object.assign(new Error("只有提交该变更的会话可以撤销，本次没有恢复"), { code: "DIRECTOR_TRANSACTION_FOREIGN_SESSION", status: 403 });
    }
    const currentHash = await sha256Hex(JSON.stringify(modelDocument.value));
    const verdict = undoDirectorTransaction(transaction, {
      modelHash: currentHash,
      ...(data.value.selectedPlanId ? { selectedPlanId: data.value.selectedPlanId } : {}),
      generation: manualEpoch.value,
    });
    if (!verdict.ok) {
      throw Object.assign(
        new Error(verdict.reason === "generation-mismatch" ? "人工接管后旧事务不能自动撤销，当前模型保持不变" : "当前模型已变化，撤销旧事务会覆盖后续编辑；已拒绝，当前模型保持不变"),
        { code: verdict.reason === "generation-mismatch" ? "DIRECTOR_TRANSACTION_GENERATION_MISMATCH" : "DIRECTOR_TRANSACTION_STALE", status: 409 },
      );
    }
    const restore = verdict.restore;
    const workspaceFiles = files.getWorkspaceFiles();
    let restoredDocument: ModelDocument;
    try {
      restoredDocument = restore.modelPath
        ? modelDocumentSchema.parse(JSON.parse(await readVerifiedModelVersion(workspaceFiles, node.id, restore.modelPath)))
        : { version: 1, scene: createEmptyScene(), plans: [] };
    } catch {
      throw Object.assign(new Error("提交前的模型版本已不可用，无法撤销；当前模型保持不变"), { code: "DIRECTOR_TRANSACTION_RESTORE_UNAVAILABLE", status: 409 });
    }
    const previousPath = data.value.modelPath;
    const previousPlanId = data.value.selectedPlanId;
    data.value.modelPath = restore.modelPath;
    data.value.selectedPlanId = restore.selectedPlanId;
    try {
      await nodeEvent.emit("save");
    } catch (error) {
      data.value.modelPath = previousPath;
      data.value.selectedPlanId = previousPlanId;
      throw error;
    }
    modelDocument.value = restoredDocument;
    modelRevision += 1;
    data.value.directorTransactions = transactions.filter(item => item.transactionId !== transaction.transactionId);
    refreshDraftView();
    return { undone: true, transactionId: transaction.transactionId, restore, artifactsToKeep: verdict.artifactsToKeep };
  },
});

type DirectorExportMode = "frames" | "realtime";
type DirectorExportRecordStatus = "running" | "ready" | "failed" | "reconcileRequired";
type DirectorExportRecordArtifact = { path: string; sha256?: string; frameCount?: number; fps?: number };
type DirectorExportJobRecord = {
  version: 1;
  jobId: string;
  nodeId: string;
  session: string;
  mode: DirectorExportMode;
  status: DirectorExportRecordStatus;
  artifact?: DirectorExportRecordArtifact;
  updatedAt: string;
};
type DirectorExportRecordRead =
  | { status: "ok"; record: DirectorExportJobRecord }
  | { status: "missing" }
  | { status: "corrupt" };

/** 导出的本地运行记录：重挂后据此区分实时录制与逐帧渲染，不把实时上传当可续帧作业。 */
function directorExportRecordPath(nodeId: string, jobId: string) {
  return `assets/${nodeId}/exports/${jobId}.json`;
}

function isMissingWorkspaceFile(error: unknown) {
  const typed = error as { code?: unknown; response?: { status?: unknown; data?: { data?: { code?: unknown } } } } | undefined;
  if (typed?.code === "ENOENT" || typed?.response?.status === 404 || typed?.response?.data?.data?.code === "ENOENT") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /不存在|not found|no such file|ENOENT/i.test(message);
}

function parseDirectorExportRecord(text: string, nodeId: string, jobId: string): DirectorExportJobRecord | undefined {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return undefined; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Partial<DirectorExportJobRecord>;
  if (value.version !== 1 || value.nodeId !== nodeId || value.jobId !== jobId) return undefined;
  if (value.mode !== "frames" && value.mode !== "realtime") return undefined;
  if (value.status !== "running" && value.status !== "ready" && value.status !== "failed" && value.status !== "reconcileRequired") return undefined;
  if (typeof value.session !== "string" || !value.session) return undefined;
  const rawArtifact = value.artifact && typeof value.artifact === "object" && !Array.isArray(value.artifact)
    ? value.artifact as Partial<DirectorExportRecordArtifact> : undefined;
  if (rawArtifact && (typeof rawArtifact.path !== "string" || !rawArtifact.path)) return undefined;
  if (rawArtifact?.sha256 !== undefined && (typeof rawArtifact.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(rawArtifact.sha256))) return undefined;
  return {
    version: 1,
    jobId,
    nodeId,
    session: value.session,
    mode: value.mode,
    status: value.status,
    ...(rawArtifact?.path ? {
      artifact: {
        path: rawArtifact.path,
        ...(rawArtifact.sha256 ? { sha256: rawArtifact.sha256 } : {}),
        ...(typeof rawArtifact.frameCount === "number" && Number.isSafeInteger(rawArtifact.frameCount) && rawArtifact.frameCount > 0 ? { frameCount: rawArtifact.frameCount } : {}),
        ...(typeof rawArtifact.fps === "number" && Number.isFinite(rawArtifact.fps) && rawArtifact.fps > 0 ? { fps: rawArtifact.fps } : {}),
      },
    } : {}),
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date(0).toISOString(),
  };
}

async function readDirectorExportRecord(workspaceFiles: ReturnType<typeof files.getWorkspaceFiles>, nodeId: string, jobId: string): Promise<DirectorExportRecordRead> {
  let text: string;
  try {
    text = await workspaceFiles.readText(directorExportRecordPath(nodeId, jobId));
  } catch (error) {
    return isMissingWorkspaceFile(error) ? { status: "missing" } : { status: "corrupt" };
  }
  const record = parseDirectorExportRecord(text, nodeId, jobId);
  return record ? { status: "ok", record } : { status: "corrupt" };
}

async function writeDirectorExportRecord(workspaceFiles: ReturnType<typeof files.getWorkspaceFiles>, record: DirectorExportJobRecord) {
  await ensureWorkspaceDirectories(workspaceFiles, ["assets", `assets/${record.nodeId}`, `assets/${record.nodeId}/exports`]);
  await workspaceFiles.write(directorExportRecordPath(record.nodeId, record.jobId), JSON.stringify(record), false);
}

/**
 * 实时录制重挂/重派只核对原产物：上传没有可恢复的帧序列，绝不改走逐帧重渲染。
 * ACT: 只有记录里同时有可信成片散列且原产物字节仍匹配才结算完成；上传后断开或证据缺失一律待核对。
 */
async function recoverRealtimeDirectorExport(
  workspaceFiles: ReturnType<typeof files.getWorkspaceFiles>,
  jobId: string,
  record: DirectorExportJobRecord,
): Promise<{ ok: true; artifact: RecoveredDirectorArtifact; frameCount: number } | { ok: false; message: string }> {
  const artifact = record.artifact;
  if (record.status === "ready" && artifact?.path && artifact.sha256) {
    try {
      const bytes = await workspaceFiles.read(artifact.path);
      const sha256 = await sha256Hex(bytes);
      if (sha256 === artifact.sha256) {
        return { ok: true, artifact: { path: artifact.path, sha256 }, frameCount: artifact.frameCount ?? 1 };
      }
    } catch { /* 原产物不可读按待核对 */ }
    return { ok: false, message: "实时导出记录为已完成，但原产物不可读或散列不符，已停在待核对；不会自动重录或改走逐帧" };
  }
  if (artifact?.path) {
    // ACT: 上传后连接中断：只核对原产物是否可读，未确认的上传结果不能当成完成证据。
    try {
      const bytes = await workspaceFiles.read(artifact.path);
      if (bytes.byteLength > 0) {
        return { ok: false, message: "实时上传后连接中断，没有可恢复的帧序列；原产物虽可读但缺少可信完成证据，已停在待核对，不会自动重录或改走逐帧" };
      }
    } catch { /* 原产物不可读同样待核对 */ }
  }
  return { ok: false, message: "实时录制中断且没有可恢复的帧序列，只核对了原产物；未取得可信完成证据，已停在待核对，不会自动重录或改走逐帧" };
}

/**
 * 重挂后的只读投影：实时作业只核对原产物，逐帧作业按检查点水位恢复可读状态。
 * ACT: 只查不渲染，不因重挂新增逐帧任务，也不把未取得可信散列的结果说成完成。
 */
async function readPersistedDirectorJob(jobId: string, session: string) {
  const workspaceFiles = files.getWorkspaceFiles();
  const recordRead = await readDirectorExportRecord(workspaceFiles, node.id, jobId);
  if (recordRead.status === "corrupt") return { status: "reconcileRequired" as const, jobId };
  const record = recordRead.status === "ok" ? recordRead.record : undefined;
  if (record && record.session !== session) return undefined;
  if (record?.mode === "realtime") {
    if (record.status === "ready" && record.artifact?.path && record.artifact.sha256) {
      try {
        const bytes = await workspaceFiles.read(record.artifact.path);
        const sha256 = await sha256Hex(bytes);
        if (sha256 === record.artifact.sha256) {
          recordDirectorExportReceipt({ path: record.artifact.path, sha256, frameCount: record.artifact.frameCount ?? 1, fps: record.artifact.fps ?? directorVideoFps });
          return { status: "ready", seq: 1, progress: 100, result: { videoPath: record.artifact.path, sha256 } };
        }
      } catch { /* 原产物不可读按待核对 */ }
    }
    return { status: "reconcileRequired" as const, jobId };
  }
  const checkpointRead = await readDirectorJobCheckpoint(workspaceFiles, node.id, jobId);
  if (checkpointRead.status === "ok") {
    const checkpoint = checkpointRead.checkpoint;
    if (checkpoint.status === "ready") {
      const verified = await verifyRecoveredDirectorArtifact(workspaceFiles, `assets/${node.id}/renders/${jobId}/result.mp4`, checkpoint, "ready");
      if (verified.ok) {
        recordDirectorExportReceipt({ path: verified.artifact.path, sha256: verified.artifact.sha256, frameCount: checkpoint.frameCount, fps: directorVideoFps });
        return { status: "ready", seq: checkpoint.seq, progress: 100, result: { videoPath: verified.artifact.path, sha256: verified.artifact.sha256 } };
      }
      return { status: "reconcileRequired" as const, jobId };
    }
    if (checkpoint.status === "failed") {
      return { status: "failed", seq: checkpoint.seq, progress: Math.min(99, Math.max(0, Math.floor(((checkpoint.lastFrame + 1) / checkpoint.frameCount) * 100))) };
    }
    const progress = Math.min(99, Math.max(0, Math.floor(((checkpoint.lastFrame + 1) / checkpoint.frameCount) * 100)));
    return { status: "running", seq: checkpoint.seq, progress };
  }
  if (checkpointRead.status !== "missing") return { status: "reconcileRequired" as const, jobId };
  if (record?.mode === "frames") {
    if (record.status === "failed") return { status: "failed", seq: 1, progress: 0 };
    if (record.status === "reconcileRequired" || record.status === "ready") return { status: "reconcileRequired" as const, jobId };
    return { status: "running", seq: 1, progress: 0 };
  }
  return undefined;
}

nodeTools.register({
  name: "getDirectorJob",
  description: "查询本人会话在本节点的导演作业进度与去敏结果；跨会话、跨节点或未知作业返回 reconcileRequired，不泄露结果",
  parameters: z.strictObject({ jobId: z.string().min(1).max(100) }),
  async execute({ jobId }, context) {
    const session = draftSessionOf(context);
    // 视频导出与生成作业共用同一查询入口，身份只取可信当前会话与本节点。
    const video = videoJobs.queryFor(jobId, { session, nodeId: node.id });
    if (video) return video;
    const director = directorJobs.get(jobId, session);
    if (director && director.nodeId === node.id) return director;
    // ACT: 重挂后内存账本清空，按持久记录只读恢复：实时作业只查原产物，逐帧作业按检查点水位投影，不触发渲染。
    const persisted = await readPersistedDirectorJob(jobId, session);
    if (persisted) return persisted;
    return { status: "reconcileRequired", jobId };
  },
});

nodeTools.register({
  name: "cancelDirectorJob",
  description: "停止本人会话在本节点的导演作业；重复停止只触发一次中止，跨会话或跨节点按不存在拒绝",
  parameters: z.strictObject({ jobId: z.string().min(1).max(100) }),
  execute({ jobId }, context) {
    const session = draftSessionOf(context);
    const video = videoJobs.queryFor(jobId, { session, nodeId: node.id });
    if (video) {
      const job = videoJobs.cancel(jobId, { session, nodeId: node.id });
      return { jobId: job.jobId, status: job.status, seq: job.seq, abortIssued: job.abortIssued };
    }
    const director = directorJobs.get(jobId, session);
    if (director && director.nodeId === node.id) {
      const job = directorJobs.cancel(jobId, { session });
      return { jobId: job.jobId, status: job.status, seq: job.seq, abortIssued: job.abortIssued };
    }
    throw Object.assign(new Error("作业不存在或不属于当前会话"), { code: "DIRECTOR_JOB_NOT_FOUND", status: 404 });
  },
});

/** 取景点与方案：发现、分页读取、切换与按方案时刻记录，参数仍走 getNodeTools 的实参描述。 */
function directorAnchorList() {
  // ACT: 取景按创建时记录的真实方案归属上报；旧记录没有归属就是未绑定，不跟随当前选择。
  return anchors.value.map(anchor => ({
    id: anchor.id,
    time: anchor.time ?? 0,
    view: { camera: anchor.camera, controls: anchor.controls },
    ...(anchor.planId ? { planId: anchor.planId } : {}),
  }));
}

nodeTools.register({
  name: "editJointPose",
  description: "在当前方案草稿里写入选中关节在指定秒的 XYZ 弧度（同一时刻只更新现帧）；返回 draftId 与 draftVersion，确认前不改原模型",
  parameters: z.strictObject({
    objectId: z.string().min(1).max(100),
    joint: z.string().min(1).max(40),
    time: z.number().min(0).max(300),
    rotation: z.strictObject({ x: z.number().finite(), y: z.number().finite(), z: z.number().finite() }),
  }),
  async execute({ objectId, joint, time, rotation }, context) {
    context.signal?.throwIfAborted();
    await modelReady;
    context.signal?.throwIfAborted();
    if (draftEpoch(context) < manualEpoch.value) {
      throw Object.assign(new Error("人工接管后旧草稿不能再编辑；请重新发起姿态编辑"), { code: "DIRECTOR_DRAFT_EPOCH_STALE", status: 409 });
    }
    const plan = selectedPlan.value;
    if (!plan) throw Object.assign(new Error("当前没有选中方案，姿态编辑没有执行"), { code: "planNotFound", status: 404 });
    const session = draftSessionOf(context);
    const targetPlanId = plan.id;
    const basePlan = { name: plan.name, duration: plan.duration, tracks: plan.tracks, cameraFrames: plan.cameraFrames };
    const operations = jointPoseEditOperations({ plan: basePlan, objectId, joint, time, rotation });
    let draftId = manualDraftIds.get(session);
    if (draftId) {
      try {
        const record = draftSessions.read({ draftId, session });
        if ((record.planId ?? "") === targetPlanId) {
          const edited = draftSessions.edit({ draftId, session, baseDraftVersion: record.draftVersion, operations });
          refreshDraftView();
          return { draftId, draftVersion: edited.draftVersion, changedPaths: edited.changedPaths, planId: targetPlanId };
        }
        // 选中方案已经变化：旧姿态草稿不能重定向到新方案，重新在目标方案上开启。
        draftSessions.discardForNode({ nodeId: node.id, draftId });
        manualDraftIds.delete(session);
        draftId = undefined;
      } catch {
        // 草稿已失效（丢弃/到期）：重新开启一份，再写入本次姿态。
        manualDraftIds.delete(session);
        draftId = undefined;
      }
    }
    // ACT: 姿态草稿与显式起草共用宿主基线捕获与方案冻结，提交时按同一三元组校验。
    const base = await currentDraftBase(context);
    const begun = draftSessions.begin({
      nodeId: node.id,
      session,
      scene: modelDocument.value.scene,
      plan: basePlan,
      planId: targetPlanId,
      base,
      current: await currentDraftBase(context),
    });
    manualDraftIds.set(session, begun.draftId);
    const edited = draftSessions.edit({ draftId: begun.draftId, session, baseDraftVersion: begun.draftVersion, operations: operations as unknown as Parameters<typeof draftSessions.edit>[0]["operations"] });
    refreshDraftView();
    return { draftId: begun.draftId, draftVersion: edited.draftVersion, changedPaths: edited.changedPaths, planId: targetPlanId };
  },
});

nodeTools.register({
  name: "generatePlan",
  description: "按指令生成一版方案草稿并停在草稿（返回 draftId、draftVersion、changedPaths）；确认前不改模型也不切换方案",
  parameters: z.strictObject({ instruction: z.string().min(1).max(2000) }),
  async execute({ instruction }, context) {
    context.signal?.throwIfAborted();
    await modelReady;
    context.signal?.throwIfAborted();
    // ACT: 模型清单未因弹窗打开而预载时，这里等待共享加载；失效模型在供应商调用前拒绝。
    await ensureModels();
    context.signal?.throwIfAborted();
    const localEpochAtStart = manualEpoch.value;
    const epochAtStart = draftEpoch(context);
    if (epochAtStart < localEpochAtStart) {
      throw Object.assign(new Error("人工接管后不能再生成方案；请重新发起"), { code: "DIRECTOR_GENERATION_EPOCH_STALE", status: 409 });
    }
    const session = draftSessionOf(context);
    // ACT: Agent 生成复用与手工生成相同的引用解析：路径/类型校验、缺素材零请求、引用带内容散列。
    const resolved = await resolveDirectorReferences();
    if (!resolved.ok) throw Object.assign(new Error(resolved.code === "missingReference" ? `${resolved.message}，请重新连接或补充素材` : `${resolved.message}，请重新选择素材`), { code: resolved.code, status: 409 });
    const readiness = assertGenerationReady({ configuredModel: model.value, models: models.value, references: resolved.readiness });
    if (!readiness.ok) {
      throw Object.assign(new Error(readiness.code === "modelUnavailable" ? "所选生成模型已下架，请重新选择后再试" : `引用节点还没有输出：${readiness.missingReferences.join("、")}，请补充引用内容`), { code: readiness.code, status: 400 });
    }
    const plan = selectedPlan.value;
    // ACT: 方案在开始生成时冻结；空节点只在草稿内使用稳定 ID 的初始方案。
    const freeze = plan ? { planId: plan.id, plan: { name: plan.name, duration: plan.duration, tracks: plan.tracks, cameraFrames: plan.cameraFrames } } : initialDraftPlan();
    const sceneAtStart = modelDocument.value.scene;
    const base = await currentDraftBase(context);
    const begun = draftSessions.begin({
      nodeId: node.id,
      session,
      scene: sceneAtStart,
      plan: freeze.plan,
      planId: freeze.planId,
      base,
      current: await currentDraftBase(context),
    });
    refreshDraftView();
    const taskId = crypto.randomUUID();
    const taskController = new AbortController();
    generationControllers.set(taskId, taskController);
    generationTasks.begin(taskId, localEpochAtStart);
    const taskSignal = combineDirectorSignals(taskController.signal, exportController.signal, context.signal, generationTasks.stopSignal(taskId));
    try {
      const generated = await runDirectorGeneration({
        ai: ai as unknown as Parameters<typeof runDirectorGeneration>[0]["ai"],
        scene: sceneAtStart,
        plan: freeze.plan,
        plans: modelDocument.value.plans,
        references: resolved.media,
        ...(resolved.directory ? { directory: resolved.directory } : {}),
        instruction,
        systemPrompt: directorPrompt,
        choice: readiness.choice,
        signal: taskSignal,
      });
      taskSignal.throwIfAborted();
      if (disposed) throw new Error("导演节点已关闭，本次生成没有写入草稿");
      // ACT: 收到响应后、编辑前复核代次与基线：人工接管、超时取消或模型变化时结果不写草稿。
      if (manualEpoch.value !== localEpochAtStart || draftEpoch(context) !== epochAtStart || !generationTasks.canCommit(taskId, manualEpoch.value)) {
        throw new Error("人工接管或任务已取消，本次生成结果没有写入草稿；请重新发起生成");
      }
      if (!sameDraftBase(base, await currentDraftBase(context))) {
        throw new Error("模型或画布版本在生成期间已变化，本次结果没有写入草稿；请重新发起生成");
      }
      if (!generated.edited) throw new Error("Agent 未修改方案草稿，原方案未修改，请重试");
      const record = draftSessions.read({ draftId: begun.draftId, session });
      if ((record.planId ?? "") !== freeze.planId) throw new Error("目标方案已变化，本次结果没有写入草稿；请重新在目标方案上生成");
      const operations = draftEditOperationsFromGeneration({
        base: { scene: sceneAtStart, plan: freeze.plan },
        next: { scene: generated.scene, plan: generated.plan },
      });
      const edited = draftSessions.edit({ draftId: begun.draftId, session, baseDraftVersion: record.draftVersion, operations: operations as unknown as Parameters<typeof draftSessions.edit>[0]["operations"] });
      refreshDraftView();
      return { draftId: begun.draftId, draftVersion: edited.draftVersion, changedPaths: edited.changedPaths, committed: false, planId: freeze.planId };
    } catch (error) {
      // 没有写入草稿的失败不留下空草稿，避免面板展示无效草稿。
      try { draftSessions.discardForNode({ nodeId: node.id, draftId: begun.draftId }); } catch { /* 已被接管或丢弃 */ }
      takenOverDraftIds.delete(begun.draftId);
      refreshDraftView();
      throw error;
    } finally {
      generationTasks.finish(taskId);
      generationControllers.delete(taskId);
    }
  },
});

nodeTools.register({
  name: "listPlans",
  description: "分页列出此导演节点的全部方案摘要（id、名称、时长、轨道数、机位帧数）；只读",
  parameters: z.strictObject({ cursor: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(20).optional() }),
  async execute({ cursor, limit }, context) {
    context.signal?.throwIfAborted();
    await modelReady;
    context.signal?.throwIfAborted();
    return listDirectorPlans(modelDocument.value.plans, { ...(cursor !== undefined ? { cursor } : {}), ...(limit !== undefined ? { limit } : {}) });
  },
});

nodeTools.register({
  name: "selectPlan",
  description: "切换当前方案；expectedRevision 必须是最近一次读到的文档修订，不符则拒绝切换",
  parameters: z.strictObject({ planId: z.string().min(1).max(100), expectedRevision: z.number().int().nonnegative() }),
  async execute({ planId, expectedRevision }) {
    await modelReady;
    const result = selectDirectorPlan({
      plans: modelDocument.value.plans,
      planId,
      expectedRevision,
      currentRevision: modelRevision,
      ...(data.value.selectedPlanId ? { selectedPlanId: data.value.selectedPlanId } : {}),
    });
    // ACT: 选择成功后文档修订只推进一次并写回；失败不推进，响应读取实际值。
    data.value.selectedPlanId = result.selectedPlanId;
    modelRevision = result.revision;
    return { selectedPlanId: result.selectedPlanId, revision: modelRevision };
  },
});

nodeTools.register({
  name: "listAnchors",
  description: "分页读取已记录的取景点（稳定 id、时间、所属方案 id）；导出前用它取 id，不要用机位帧序号",
  parameters: z.strictObject({ cursor: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(20).optional() }),
  async execute({ cursor, limit }, context) {
    context.signal?.throwIfAborted();
    await modelReady;
    context.signal?.throwIfAborted();
    return listDirectorAnchors(directorAnchorList(), {
      ...(cursor !== undefined ? { cursor } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  },
});

nodeTools.register({
  name: "captureAnchor",
  description: "按方案时刻（秒）采样机位并记录一枚取景点，返回稳定 id；同一时刻不重复记录",
  parameters: z.strictObject({ time: z.number().min(0).max(300).optional() }),
  async execute({ time }, context) {
    context.signal?.throwIfAborted();
    await modelReady;
    context.signal?.throwIfAborted();
    const plan = selectedPlan.value;
    if (!plan) throw Object.assign(new Error("当前没有选中方案，无法记录取景点"), { code: "planNotFound", status: 404 });
    const captured = captureDirectorAnchor({
      plan: { duration: plan.duration, cameraFrames: plan.cameraFrames },
      time: time ?? 0,
      ...(data.value.selectedPlanId ? { planId: data.value.selectedPlanId } : {}),
      existing: directorAnchorList(),
    });
    if (captured.created) {
      anchors.value = [...anchors.value, {
        id: captured.anchor.id,
        time: captured.anchor.time,
        camera: captured.anchor.view.camera,
        controls: captured.anchor.view.controls,
        ...(captured.anchor.planId ? { planId: captured.anchor.planId } : {}),
      }];
    }
    return { anchor: { id: captured.anchor.id, time: captured.anchor.time ?? 0 }, created: captured.created };
  },
});

nodeTools.register({
  name: "readDirector",
  description: "按段只读导演文档：scene 物体、plan 当前方案轨道、history 历史方案；返回 total 与 nextCursor，不写模型",
  parameters: z.strictObject({
    section: z.enum(["scene", "plan", "history"]),
    planId: z.string().min(1).max(100).optional(),
    cursor: z.union([z.string().min(1).max(4096), z.number().int().nonnegative()]).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }),
  async execute({ section, planId, cursor, limit }, context) {
    context.signal?.throwIfAborted();
    await modelReady;
    context.signal?.throwIfAborted();
    // ACT: scene / plan / history 统一按 planId 解析目标方案与它的不可变场景快照，不回退当前对象。
    const targetPlan = planId ? modelDocument.value.plans.find(item => item.id === planId) : selectedPlan.value;
    if (planId && !targetPlan) throw Object.assign(new Error("方案不存在，请从 listPlans 选择有效 planId"), { code: "directorPlanMissing", status: 404 });
    let targetScene = modelDocument.value.scene;
    if (targetPlan?.sceneRef) {
      targetScene = await resolveFrozenScene(files.getWorkspaceFiles(), targetPlan);
    } else if (planId && targetPlan && targetPlan.id !== data.value.selectedPlanId) {
      throw Object.assign(new Error("该方案缺少可用的场景版本引用，无法读取；请重新保存模型后再试"), { code: "sceneRefMissing", status: 409 });
    }
    const base = await currentDraftBase(context);
    const version = `${base.canvasRevision}|${base.modelHash}|${base.draftRevision}`;
    const planScenes = new Map<string, SceneDocument>();
    if (targetPlan && targetScene) planScenes.set(targetPlan.id, targetScene);
    const reader = createDirectorReader({
      scene: targetScene,
      plan: targetPlan ?? {},
      plans: modelDocument.value.plans,
      planScenes,
    });
    const page = await reader.read({
      section,
      ...(planId ? { planId } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(limit !== undefined ? { limit } : {}),
      version,
    });
    // ACT: 只读响应带齐宿主画布版本、实际模型散列与文档修订三元组，客户端不需要猜版本。
    return { ...page, ...base };
  },
});

nodeTools.register({
  name: "getShotPlan",
  description: "读取此导演节点当前选中方案的摘要（名称、时长、取景点数、机位帧数）与镜头卡文本；只读",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    await modelReady;
    signal?.throwIfAborted();
    // ACT: 加载失败单独报错；空节点返回 empty，不用空摘要冒充损坏模型。
    const loadState = directorModelLoadState({
      ...(data.value.modelPath ? { modelPath: data.value.modelPath } : {}),
      ...(data.value.modelSnapshot !== undefined ? { modelSnapshot: data.value.modelSnapshot } : {}),
      ...(modelError.value ? { loadError: modelError.value } : {}),
      loading: modelLoading.value,
    });
    if (loadState.state === "modelUnavailable") throw Object.assign(new Error(`导演台模型不可用：${loadState.message}`), { code: loadState.code });
    if (loadState.state === "empty") return { empty: true, name: "", duration: 0, anchorCount: 0, cameraFrameCount: 0, shotCard: "" };
    const plan = selectedPlan.value;
    const shot = outputs.value.shot;
    return {
      name: plan?.name ?? "",
      duration: plan?.duration ?? 0,
      anchorCount: anchors.value.length,
      cameraFrameCount: plan?.cameraFrames.length ?? 0,
      shotCard: shot?.dataType === "STRING" ? shot.value : plan ? buildShotCard(plan) : "",
      // ACT: 发现结果随摘要回传可用比例与取景动作，Agent 不需要猜参数枚举。
      export: exportFrameDiscovery(),
    };
  },
});

nodeTools.register({
  name: "insertToTimeline",
  description: "把导演产物交给真实时间轴：先预览并返回 previewId（片段数不变、0 写盘），带 previewId 人工确认后才消费一次插入事务；布尔 confirm 不再作为授权；时间轴面板未打开时只提示人工打开目标时间轴，面板就绪后按原画布重新预览，不自动确认",
  parameters: z.strictObject({
    path: z.string().min(1).max(4096),
    mimeType: z.string().min(1).max(100),
    sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    previewId: z.string().min(1).max(200).optional(),
    previewHash: z.string().min(1).max(128).optional(),
    planId: z.string().min(1).max(100).optional(),
    trackId: z.string().min(1).max(200).optional(),
    startTicks: z.number().int().min(0).optional(),
    durationTicks: z.number().int().positive().optional(),
    confirm: z.boolean().default(false),
  }),
  async execute({ path, mimeType, sha256, previewId, previewHash, planId, trackId, startTicks, durationTicks, confirm }, context) {
    context.signal?.throwIfAborted();
    const canvasPath = currentCanvasPath?.() || (typeof (context as { canvasPath?: unknown }).canvasPath === "string" ? (context as { canvasPath: string }).canvasPath : "");
    const port = timelinePort?.();
    if (!port) {
      // ACT: 缺端口时保留原画布与参数，只开放人工打开目标时间轴；不自动重试、不自动确认。
      return {
        previewed: false,
        manualOpenRequired: true,
        action: "openTargetTimeline",
        ...(canvasPath ? { canvasPath } : {}),
        message: "时间轴接口不可用，本次没有入轨；请人工打开目标时间轴，面板就绪后会按原画布重新预览，不会自动确认",
      };
    }
    if (!canvasPath) throw Object.assign(new Error("缺少目标画布，本次没有入轨；请先打开画布与时间轴面板"), { code: "DIRECTOR_INSERT_CANVAS_UNAVAILABLE", status: 409 });
    // 布尔 confirm 不再自授权：必须持有预览签发的 previewId。
    if (!previewId) {
      if (confirm) throw Object.assign(new Error("入轨需要先预览并取得 previewId，再由人工确认提交；直接 confirm 不再生效"), { code: "DIRECTOR_INSERT_PREVIEW_REQUIRED", status: 403 });
    }
    // ACT: 显式或当前选中的方案必须先存在；未知方案 0 预览，不能落入固定时长兜底。
    const previewPlan = previewId ? undefined : planId !== undefined ? modelDocument.value.plans.find(item => item.id === planId) : selectedPlan.value;
    if (!previewId && !previewPlan) {
      throw Object.assign(new Error(planId !== undefined ? `方案不存在：${planId}，未生成入轨预览` : "当前没有选中方案，未生成入轨预览"), { code: "planNotFound", status: 404 });
    }
    const trustedSession = draftSessionOf(context) || "local";
    const trustedEpoch = directorInsertEpoch(context);
    const workspaceFiles = files.getWorkspaceFiles();
    const relativePath = workspaceReferencePath(path);
    if (!relativePath || !relativePath.startsWith(`assets/${node.id}/`) || !mimeType.startsWith("video/")) {
      throw Object.assign(new Error("产物路径或类型不允许入轨：只接受当前导演节点目录下的视频产物"), { code: "DIRECTOR_ARTIFACT_INVALID", status: 409 });
    }
    let bytes: ArrayBuffer;
    try {
      bytes = await workspaceFiles.read(relativePath);
    } catch {
      throw Object.assign(new Error("产物文件不可用，本次没有入轨；请重新导出后再试"), { code: "DIRECTOR_ARTIFACT_INVALID", status: 409 });
    }
    const actualSha = await sha256Hex(bytes);
    if (sha256 && sha256 !== actualSha) {
      throw Object.assign(new Error("产物散列与工作区文件不一致，本次没有入轨；请重新导出后再试"), { code: "DIRECTOR_ARTIFACT_INVALID", status: 409 });
    }
    // ACT: 产物带不可变版本（渲染作业号；无作业号时用内容散列），时间轴可复用同版探测结果，真实入轨不再每次整读。
    const renderJobId = /^assets\/[^/]+\/renders\/([^/]+)\/result\.mp4$/.exec(relativePath)?.[1];
    const artifact = { path: relativePath, mimeType, sha256: actualSha, version: renderJobId ?? `sha256:${actualSha}` };

    if (!previewId) {
      // 预览：读取真实产物并把目标画布、轨道与时长交给时间轴预览；只暂存，0 写盘。
      const targetPlan = previewPlan!;
      const targetPlanId = targetPlan.id;
      const ticks = directorInsertDurationTicks({ path: relativePath, sha256: actualSha, plan: targetPlan, ...(durationTicks !== undefined ? { explicit: durationTicks } : {}) });
      const expectedRevision = modelRevision;
      const expectedSelectedPlanId = data.value.selectedPlanId ?? "";
      let preview: { previewId: string; previewHash: string; clipId: string; trackId: string; clipCount: number };
      try {
        preview = (await port.call({
          name: "previewDirectorArtifactInsert",
          canvasPath,
          sessionFile: trustedSession,
          nodeId: node.id,
          ownerEpoch: trustedEpoch,
          args: {
            artifact,
            durationTicks: ticks,
            ...(trackId ? { trackId } : {}),
            ...(startTicks !== undefined ? { startTicks } : {}),
          },
        }, context.signal)) as typeof preview;
      } catch (error) {
        // ACT: 面板未就绪时参数已由时间轴端口保留，这里只回传人工打开操作；不自动重试或确认。
        if ((error as { code?: unknown } | undefined)?.code !== "DIRECTOR_INSERT_UNAVAILABLE") throw error;
        return {
          previewed: false,
          manualOpenRequired: true,
          action: "openTargetTimeline",
          canvasPath,
          artifact,
          durationTicks: ticks,
          message: "时间轴面板尚未打开，本次没有入轨；请人工打开目标时间轴，面板就绪后会按原画布重新预览，不会自动确认",
        };
      }
      pendingTimelineInserts.set(preview.previewId, {
        previewId: preview.previewId,
        previewHash: preview.previewHash,
        clipId: preview.clipId,
        trackId: preview.trackId,
        artifact,
        canvasPath,
        planId: targetPlanId,
        modelRevision: expectedRevision,
        selectedPlanId: expectedSelectedPlanId,
        session: trustedSession,
        nodeId: node.id,
        epoch: trustedEpoch,
      });
      return { previewed: true, previewId: preview.previewId, previewHash: preview.previewHash, clipId: preview.clipId, trackId: preview.trackId, clipCount: preview.clipCount, durationTicks: ticks, artifact, canvasPath };
    }

    // 确认：只消费已批准的 previewId；有本地预览记录时核对产物、画布与文档版本，重放交由时间轴按 previewId 幂等处理。
    const pending = pendingTimelineInserts.get(previewId);
    if (pending) {
      if (pending.canvasPath !== canvasPath) throw Object.assign(new Error("目标画布已变化，本次入轨没有执行；请重新预览"), { code: "DIRECTOR_INSERT_VERSION_STALE", status: 409 });
      if (pending.session !== trustedSession || pending.nodeId !== node.id || pending.epoch !== trustedEpoch) {
        throw Object.assign(new Error("预览绑定的会话、节点或接管代次已变化，本次入轨没有执行；请重新预览"), { code: "DIRECTOR_INSERT_VERSION_STALE", status: 409 });
      }
      if (pending.artifact.path !== artifact.path || pending.artifact.sha256 !== artifact.sha256 || pending.artifact.mimeType !== artifact.mimeType) {
        throw Object.assign(new Error("产物文件在预览后已变化，本次入轨没有执行；请重新预览"), { code: "DIRECTOR_ARTIFACT_CHANGED", status: 409 });
      }
      if (previewHash && previewHash !== pending.previewHash) {
        throw Object.assign(new Error("预览散列不匹配，本次入轨没有执行；请重新预览"), { code: "DIRECTOR_INSERT_VERSION_STALE", status: 409 });
      }
      if (modelRevision !== pending.modelRevision || (data.value.selectedPlanId ?? "") !== pending.selectedPlanId) {
        throw Object.assign(new Error("模型或方案版本在预览后已变化，本次入轨没有执行；请重新预览"), { code: "DIRECTOR_INSERT_VERSION_STALE", status: 409 });
      }
    } else if (previewHash && sha256 === undefined) {
      // 重开后的重放必须带产物散列，避免把被替换的文件送进时间轴。
      throw Object.assign(new Error("重放入轨需要携带产物散列与预览标识，本次没有执行"), { code: "DIRECTOR_ARTIFACT_INVALID", status: 409 });
    }
    const committed = (await port.call({
      name: "commitDirectorArtifactInsert",
      canvasPath,
      sessionFile: trustedSession,
      nodeId: node.id,
      ownerEpoch: trustedEpoch,
      args: {
        previewId,
        ...(previewHash ? { previewHash } : pending?.previewHash ? { previewHash: pending.previewHash } : {}),
        artifact,
      },
    }, context.signal)) as { inserted: boolean; replayed?: boolean; previewId?: string; clipId: string; trackId: string; transactionId?: string; revision: string; clipCount: number };
    return {
      inserted: committed.inserted,
      ...(committed.replayed ? { replayed: true } : {}),
      previewId: committed.previewId ?? previewId,
      clipId: committed.clipId,
      trackId: committed.trackId,
      ...(committed.transactionId ? { transactionId: committed.transactionId } : {}),
      revision: committed.revision,
      clipCount: committed.clipCount,
      artifact,
    };
  },
});

nodeTools.register({
  name: "undoInsertToTimeline",
  description: "撤销一次已入轨的导演产物：只从时间轴移除该次入轨片段，原产物与生成帧保留；传入 insertToTimeline 返回的 previewId/transactionId/clipId，重开工程后历史已清时按片段记录移除",
  parameters: z.strictObject({
    previewId: z.string().min(1).max(200).optional(),
    transactionId: z.string().min(1).max(200).optional(),
    clipId: z.string().min(1).max(200).optional(),
  }),
  async execute({ previewId, transactionId, clipId }, context) {
    context.signal?.throwIfAborted();
    const canvasPath = currentCanvasPath?.() || (typeof (context as { canvasPath?: unknown }).canvasPath === "string" ? (context as { canvasPath: string }).canvasPath : "");
    const port = timelinePort?.();
    if (!port) {
      throw Object.assign(new Error("时间轴接口不可用，本次没有撤销入轨；请人工打开目标时间轴后再试"), { code: "DIRECTOR_UNDO_UNAVAILABLE", status: 409 });
    }
    if (!canvasPath) {
      throw Object.assign(new Error("缺少目标画布，本次没有撤销入轨；请先打开画布与时间轴面板"), { code: "DIRECTOR_UNDO_CANVAS_UNAVAILABLE", status: 409 });
    }
    if (!previewId && !transactionId && !clipId) {
      throw Object.assign(new Error("撤销入轨需要 previewId、transactionId 或 clipId"), { code: "DIRECTOR_UNDO_ID_REQUIRED", status: 400 });
    }
    const trustedSession = draftSessionOf(context) || "local";
    const trustedEpoch = directorInsertEpoch(context);
    const undone = await port.call({
      name: "undoDirectorArtifactInsert",
      canvasPath,
      sessionFile: trustedSession,
      nodeId: node.id,
      ownerEpoch: trustedEpoch,
      args: {
        ...(previewId ? { previewId } : {}),
        ...(transactionId ? { transactionId } : {}),
        ...(clipId ? { clipId } : {}),
      },
    }, context.signal) as { undone?: boolean; transactionId?: string; revision?: string; clipCount?: number };
    if (undone.undone && previewId) pendingTimelineInserts.delete(previewId);
    return { undone: undone.undone === true, ...(undone.transactionId ? { transactionId: undone.transactionId } : {}), revision: undone.revision ?? "", clipCount: undone.clipCount ?? 0, canvasPath };
  },
});

/** 宿主 FFmpeg/ffprobe 实际探测；请求失败或返回未知都按不可用处理。 */
async function probeFfmpegStatus(): Promise<unknown> {
  try {
    const response = await fetch("/api/ffmpeg/status", { headers: { "x-easyvideogen-workspace": "1" } });
    if (!response.ok) return undefined;
    const payload = (await response.json().catch(() => undefined)) as { data?: unknown } | undefined;
    return payload && typeof payload === "object" && "data" in payload ? payload.data : payload;
  } catch {
    return undefined;
  }
}

function isDirectoryExistsError(error: unknown) {
  const code = error as { code?: string; response?: { data?: { data?: { code?: string } } } } | undefined;
  return code?.code === "EEXIST" || code?.response?.data?.data?.code === "EEXIST";
}

/** 逐级建目录，只忽略已存在的目录；父目录缺失时继续向上建，不把末级目录单独交给宿主。 */
async function ensureWorkspaceDirectories(workspaceFiles: ReturnType<typeof files.getWorkspaceFiles>, directories: readonly string[]) {
  for (const directory of directories) {
    try {
      await workspaceFiles.mkdir(directory);
    } catch (error) {
      if (!isDirectoryExistsError(error)) throw error;
    }
  }
}

/** 解析指定方案的不可变场景引用：优先 plan.sceneRef，旧/新方案回退到当前模型版本引用；缺引用或版本不可读时阻断导出。 */
async function resolveFrozenScene(workspaceFiles: ReturnType<typeof files.getWorkspaceFiles>, plan: ModelDocument["plans"][number]): Promise<SceneDocument> {
  const modelPath = data.value.modelPath;
  const sceneRef = plan.sceneRef ?? (modelPath && isModelVersionPathForNode(modelPath, node.id)
    ? { path: modelPath, sha: modelPath.split("/").at(-1)!.replace(/\.json$/, "") }
    : undefined);
  if (!sceneRef || !isModelVersionPathForNode(sceneRef.path, node.id)) {
    throw Object.assign(new Error("方案缺少可用的场景版本引用，未提交视频导出；请重新保存模型后再试"), { code: "sceneRefMissing", status: 409 });
  }
  try {
    const frozen = modelDocumentSchema.parse(JSON.parse(await readVerifiedModelVersion(workspaceFiles, node.id, sceneRef.path)));
    return frozen.scene;
  } catch {
    throw Object.assign(new Error("方案场景版本不可用，未提交视频导出；请重新保存模型后再试"), { code: "sceneRefUnavailable", status: 409 });
  }
}

type RecoveredDirectorArtifact = { path: string; sha256: string };

/** 恢复时回读同号作业目录的成片：ready 必须与记录散列一致；encoding 先查已有结果，未明不自动重发编码。 */
async function verifyRecoveredDirectorArtifact(
  workspaceFiles: ReturnType<typeof files.getWorkspaceFiles>,
  artifactPath: string,
  checkpoint: DirectorJobCheckpoint,
  mode: "ready" | "encoding",
): Promise<{ ok: true; artifact: RecoveredDirectorArtifact } | { ok: false; message: string }> {
  let bytes: ArrayBuffer;
  try {
    bytes = await workspaceFiles.read(artifactPath);
  } catch {
    return {
      ok: false,
      message: mode === "ready"
        ? "检查点标记已完成，但同号作业目录里没有可回读的成片，已停在待核对；不会自动重新编码"
        : "编码阶段中断且没有可回读的成片，已停在待核对；不会自动重新编码",
    };
  }
  const sha256 = await sha256Hex(bytes);
  if (checkpoint.artifactHash && checkpoint.artifactHash === sha256) return { ok: true, artifact: { path: artifactPath, sha256 } };
  return {
    ok: false,
    message: mode === "ready"
      ? "检查点标记已完成，但成片散列与记录不符，已停在待核对；不会覆盖原成片或自动重新编码"
      : (checkpoint.artifactHash
        ? "编码阶段已有成片与记录散列不符，已停在待核对；不会自动重新编码"
        : "编码阶段没有可核对的成片散列，已停在待核对；不会自动重新编码"),
  };
}

nodeTools.register({
  name: "exportVideo",
  description: "提交视频导出作业并立即返回 jobId；默认 30fps 逐帧模式，mode=realtime 才用原生录制；用 getDirectorJob 查询终态",
  parameters: z.strictObject({
    planId: z.string().min(1).max(100),
    mode: z.enum(["frames", "realtime"]).default("frames"),
  }),
  async execute({ planId, mode }, context) {
    context.signal?.throwIfAborted();
    await modelReady;
    context.signal?.throwIfAborted();
    const plan = modelDocument.value.plans.find(item => item.id === planId);
    if (!plan) throw Object.assign(new Error("方案不存在，未提交视频导出"), { code: "planNotFound", status: 404 });
    const workspaceFiles = files.getWorkspaceFiles();
    // ACT: 提交时固定方案场景、灯光与网格版本；导出中途切换方案或改灯光不影响本次产物，缺场景引用直接阻断。
    const frozenScene = await resolveFrozenScene(workspaceFiles, plan);
    const frozenPlan = structuredClone(plan);
    const frozenLighting = { ...getSceneLighting(frozenScene), ...data.value.lighting };
    const frozenSettings = { ...sceneSettings.value };
    // ACT: 导出开始时冻结已确认的项目画幅，之后改设置不影响本次产物与快照散列。
    const frozenAspect = resolveProjectAspectRatio(projectVideoSettings?.()?.ratio);
    // ACT: 受理回执与逐帧检查点共用同一份模型散列；实时与逐帧都在提交前冻结。
    const snapshotHash = await sha256Hex(JSON.stringify({ scene: frozenScene, plan: frozenPlan, lighting: frozenLighting, settings: frozenSettings, aspectRatio: frozenAspect.aspect }));
    const session = draftSessionOf(context);
    const opId = typeof context.opId === "string" && context.opId ? context.opId : crypto.randomUUID();
    // ACT: 作业标识与短时凭据只来自宿主桥接上下文；缺失时在写帧/编码前拒绝，不接受 args 自报。
    const hostContext = context as DirectorCallContext & { jobId?: unknown; credential?: unknown; credentialExpiresAt?: unknown };
    const hostJobId = typeof hostContext.jobId === "string" && hostContext.jobId ? hostContext.jobId : undefined;
    const credential = typeof hostContext.credential === "string" ? hostContext.credential : "";
    if (!hostJobId || !credential) {
      throw Object.assign(new Error("缺少宿主签发的导出作业标识或凭据，本次导出没有开始；请从主 Agent 重新发起导出"), { code: "DIRECTOR_JOB_CREDENTIAL_MISSING", status: 403 });
    }
    if (typeof hostContext.credentialExpiresAt === "string" && hostContext.credentialExpiresAt) {
      const expiresAt = Date.parse(hostContext.credentialExpiresAt);
      if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
        throw Object.assign(new Error("导出作业凭据已过期，本次导出没有开始；请重新发起导出"), { code: "DIRECTOR_JOB_CREDENTIAL_EXPIRED", status: 403 });
      }
    }
    // ACT: 重挂/重派先读同号导出的运行记录：实时上传没有可恢复帧序列，绝不再按当前环境降级成逐帧重渲染。
    const persistedRecordRead = await readDirectorExportRecord(workspaceFiles, node.id, hostJobId);
    const persistedRecord = persistedRecordRead.status === "ok" ? persistedRecordRead.record : undefined;
    const reattachingRealtime = persistedRecord?.mode === "realtime";
    let exportMode: DirectorExportMode;
    let frameCount: number;
    if (reattachingRealtime || persistedRecordRead.status === "corrupt") {
      exportMode = reattachingRealtime ? "realtime" : mode === "realtime" ? "realtime" : "frames";
      frameCount = Math.max(1, Math.ceil(plan.duration * directorVideoFps));
    } else {
      // ACT: 提交前按宿主实际探测判定编码路径：FFmpeg/ffprobe 缺失或未知时禁逐帧，只有人工明确选择才用实时录制。
      const ffmpegAvailable = ffmpegToolsReady(await probeFfmpegStatus());
      const recorderMp4Supported = typeof MediaRecorder !== "undefined" && ["video/mp4;codecs=avc1.420028", "video/mp4"].some(type => MediaRecorder.isTypeSupported(type));
      const decision = decideVideoExport({
        planId,
        duration: plan.duration,
        requestedMode: mode,
        recorderMp4Supported,
        ffmpegAvailable,
        documentHidden: typeof document !== "undefined" && document.hidden,
        // ACT: 浏览器不能原生录制 MP4 时返回 needsModeApproval，只有人工重新指定 frames 才生成新请求。
        requireModeApproval: true,
      });
      if (!decision.ok) {
        const message = decision.code === "visibilityLost"
          ? "窗口隐藏时不能继续录制，请保持窗口可见，或改用逐帧导出"
          : decision.code === "needsModeApproval"
          ? "当前浏览器不支持原生 MP4 实时录制；请确认改用逐帧导出（人工重新指定 mode=frames）后重新提交，本次没有提交导出"
          : decision.code === "encoderUnavailable"
          ? "未检测到可用的 FFmpeg 与 ffprobe，逐帧导出已停用；请安装并确认工具可用后重试，或明确选择实时录制模式"
          : decision.code === "durationExceeded"
          ? "方案超过 300 秒，不能一次导出"
          : "导出前需要显式选择方案";
        throw Object.assign(new Error(message), { code: decision.code, status: 409 });
      }
      exportMode = decision.mode;
      frameCount = decision.frameCount;
    }
    const hostRequestId = typeof context.requestId === "string" && context.requestId ? context.requestId : undefined;
    // ACT: 稳定请求身份与授权意图分开：同一请求重派沿用首作业，凭据或人工代次变化不能冒领旧作业。
    const authorization = JSON.stringify([credential, typeof context.ownerEpoch === "number" ? context.ownerEpoch : null]);
    const submitted = await videoJobs.submit({
      nodeId: node.id, session, opId, planId, mode: exportMode, jobId: hostJobId,
      ...(hostRequestId ? { requestId: hostRequestId } : {}),
      authorization,
    });
    // ACT: 受理回执携带冻结的预期总帧、模型散列与画幅；桥据此写导出账本，模型参数不能设置或改写。
    const receipt = { ...submitted, expectedFrames: frameCount, modelHash: snapshotHash, aspect: frozenAspect.ratio };
    // ACT: 同一逻辑请求同载荷的重复/更新派发只复用作业与状态，不再次启动渲染循环。
    if (!submitted.created) return receipt;
    if (persistedRecordRead.status === "corrupt") {
      videoJobs.markReconcileRequired(submitted.jobId, "同号导出的运行记录无法读取，无法区分实时与逐帧，已停在待核对；不会自动改走逐帧或重新录制");
      return receipt;
    }
    if (reattachingRealtime && persistedRecord) {
      const recovered = await recoverRealtimeDirectorExport(workspaceFiles, submitted.jobId, persistedRecord);
      if (recovered.ok) {
        recordDirectorExportReceipt({ path: recovered.artifact.path, sha256: recovered.artifact.sha256, frameCount: recovered.frameCount, fps: directorVideoFps });
        videoJobs.complete(submitted.jobId, { videoPath: recovered.artifact.path, sha256: recovered.artifact.sha256 });
      } else {
        videoJobs.markReconcileRequired(submitted.jobId, recovered.message);
      }
      return receipt;
    }
    if (persistedRecordRead.status === "missing") {
      await writeDirectorExportRecord(workspaceFiles, {
        version: 1, jobId: submitted.jobId, nodeId: node.id, session, mode: exportMode, status: "running", updatedAt: new Date().toISOString(),
      });
    }
    const jobController = new AbortController();
    videoJobs.bindAbort(submitted.jobId, () => jobController.abort(new Error("导出作业已取消")));
    const jobSignal = combineDirectorSignals(exportController.signal, jobController.signal, context.signal);
    // ACT: 作业在后台渲染，工具立即返回；取消后不再写新帧、不再发布，已发出的上传/编码进入待核对。
    // ACT: 冻结帧单随受理回执返回宿主结算；编码路由在帧单登记前会等待，不会抢跑编码或发布。
    void (async () => {
      let sideEffectStarted = false;
      try {
        let artifact: { path: string; sha256: string; frameCount: number; fps: number };
        if (exportMode === "realtime") {
          // ACT: 录制回执按 0–99 投影真实进度；只有上传完成并读回成片散列后才在 complete 里写 100。
          videoJobs.start(submitted.jobId);
          const file = await renderVideo(frozenScene, frozenPlan, frozenAspect.aspect, jobSignal, percent => {
            videoJobs.progress(submitted.jobId, percent);
          }, frozenLighting, frozenSettings);
          jobSignal.throwIfAborted();
          sideEffectStarted = true;
          const uploadedPath = await mediaFiles.uploadFile(node.id, file);
          const realtimeFrameCount = Math.max(1, frameCount);
          // ACT: 上传完成先记原产物路径；读回散列前不算可信完成证据，重挂只核对原产物并停在待核对。
          await writeDirectorExportRecord(workspaceFiles, {
            version: 1, jobId: submitted.jobId, nodeId: node.id, session, mode: "realtime", status: "running",
            artifact: { path: uploadedPath, frameCount: realtimeFrameCount, fps: directorVideoFps }, updatedAt: new Date().toISOString(),
          });
          artifact = { path: uploadedPath, sha256: "", frameCount: realtimeFrameCount, fps: directorVideoFps };
          artifact.sha256 = await sha256Hex(await workspaceFiles.read(artifact.path));
        } else {
          const frameDirectory = `assets/${node.id}/renders/${submitted.jobId}`;
          await ensureWorkspaceDirectories(workspaceFiles, ["assets", `assets/${node.id}`, `assets/${node.id}/renders`, frameDirectory]);
          const framePath = (index: number) => `${frameDirectory}/${String(index).padStart(6, "0")}.png`;
          // ACT: 恢复先判分类与状态：只有明确缺失才初始化；损坏、权限失败、版本错配一律 0 新帧 0 编码转待核对。
          const recovery = await recoverDirectorJob({ files: workspaceFiles, nodeId: node.id, jobId: submitted.jobId, frameCount, modelHash: snapshotHash });
          if (recovery.action === "reconcile") {
            videoJobs.markReconcileRequired(submitted.jobId, recovery.message);
            return;
          }
          if (recovery.action === "complete" || recovery.action === "encoding") {
            // ACT: ready 按同号目录成片与记录散列回读；encoding 先查已有结果，未明不自动重发编码。
            const recovered = await verifyRecoveredDirectorArtifact(workspaceFiles, `${frameDirectory}/result.mp4`, recovery.checkpoint, recovery.action === "complete" ? "ready" : "encoding");
            if (!recovered.ok) {
              videoJobs.markReconcileRequired(submitted.jobId, recovered.message);
              return;
            }
            if (recovery.action === "encoding") {
              // ACT: encoding 已有可核对且散列相符的成片，按 ready 收口，避免重开后又回到待核对。
              await saveDirectorJobCheckpoint(workspaceFiles, {
                ...recovery.checkpoint,
                status: "ready",
                seq: Math.max(recovery.checkpoint.seq, frameCount),
                artifactHash: recovered.artifact.sha256,
                updatedAt: new Date().toISOString(),
              });
            }
            recordDirectorExportReceipt({ path: recovered.artifact.path, sha256: recovered.artifact.sha256, frameCount: recovery.checkpoint.frameCount, fps: directorVideoFps });
            videoJobs.complete(submitted.jobId, { videoPath: recovered.artifact.path, sha256: recovered.artifact.sha256 });
            return;
          }
          if (recovery.action === "resume") {
            // ACT: 已承诺帧缺失或被篡改沿用失败终态并保留原帧；未记录的多余帧已在恢复决策里转待核对。
            for (let index = 0; index <= recovery.checkpoint.lastFrame && index < frameCount; index += 1) {
              let bytes: ArrayBuffer;
              try {
                bytes = await workspaceFiles.read(framePath(index));
              } catch {
                throw new Error(`第 ${index + 1} 帧已缺失，无法安全续帧；请重新提交导出`);
              }
              if (recovery.hashes.get(index) !== await sha256Hex(bytes)) {
                throw new Error(`第 ${index + 1} 帧内容与检查点不符，已阻断续帧且不覆盖原帧；请重新提交导出`);
              }
            }
          }
          // ACT: 写帧后只把本帧散列和水位交页写入器，不再展开历史全表；重启由恢复决策先校验所有承诺页。
          const writer = await openDirectorJobCheckpointWriter(workspaceFiles, {
            nodeId: node.id,
            jobId: submitted.jobId,
            frameCount,
            modelHash: snapshotHash,
            ...(recovery.action === "resume" ? { existing: recovery.checkpoint, hashes: recovery.hashes } : {}),
          });
          const startFrame = recovery.action === "resume" ? recovery.nextFrame : 0;
          for (let index = startFrame; index < frameCount; index += 1) {
            jobSignal.throwIfAborted();
            const time = index / 30;
            const view = samplePlanCameraAt(frozenPlan, time);
            const anchor = { id: `frame-${index}`, camera: view.camera, controls: view.controls };
            const file = await renderImage(frozenScene, anchor, frozenAspect.aspect, time, jobSignal, frozenPlan, frozenLighting, frozenSettings);
            jobSignal.throwIfAborted();
            const bytes = await file.arrayBuffer();
            // 独占写入：同名帧已存在时不覆盖，防止续帧覆盖被篡改或人工替换的帧。
            await workspaceFiles.write(framePath(index), bytes, true);
            await writer.appendFrame(index, await sha256Hex(bytes));
            // ACT: 每落盘一帧才切 running 并推进进度；内部按分数递增，seq 每帧前进，对外投影为 0–99 百分比。
            videoJobs.progress(submitted.jobId, ((index + 1) / frameCount) * 100);
            jobSignal.throwIfAborted();
          }
          await writer.commit({ status: "encoding" });
          const directory = (await workspaceFiles.list()).directory;
          jobSignal.throwIfAborted();
          sideEffectStarted = true;
          const response = await fetch("/api/timeline/directorFrames", {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
            body: JSON.stringify({ directory, nodeId: node.id, jobId: submitted.jobId, sessionFile: session, credential, frameCount }),
            // ACT: 取消即中止在途编码上传；HTTP 中止只说明结果未知，不能等编码结束才响应取消。
            signal: jobSignal,
          });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok || payload?.success === false) throw new Error(payload?.message || "帧序列编码失败");
          jobSignal.throwIfAborted();
          // ACT: 编码回执给出真实帧数与帧率，入轨未显式给时长时按它换算到时间轴时基。
          const receiptData = (payload?.data ?? {}) as { path?: unknown; frameCount?: unknown; fps?: unknown };
          const videoPath = receiptData.path as string;
          const sha256 = await sha256Hex(await workspaceFiles.read(videoPath));
          jobSignal.throwIfAborted();
          await writer.commit({ status: "ready", artifactHash: sha256 });
          artifact = { path: videoPath, sha256, frameCount: exportReceiptFrameCount(receiptData.frameCount, frameCount), fps: exportReceiptFps(receiptData.fps) };
        }
        jobSignal.throwIfAborted();
        // ACT: 成片散列读回后才把同号运行记录标为 ready；这是重挂时唯一可信的完成证据。
        await writeDirectorExportRecord(workspaceFiles, {
          version: 1, jobId: submitted.jobId, nodeId: node.id, session, mode: exportMode, status: "ready",
          artifact: { path: artifact.path, sha256: artifact.sha256, frameCount: artifact.frameCount, fps: artifact.fps }, updatedAt: new Date().toISOString(),
        });
        recordDirectorExportReceipt(artifact);
        videoJobs.complete(submitted.jobId, { videoPath: artifact.path, sha256: artifact.sha256 });
      } catch (error) {
        // ACT: 中断或失败只把运行记录推进到对应终态，保留已上传原产物路径供核对，不抹掉证据。
        try {
          const current = await readDirectorExportRecord(workspaceFiles, node.id, submitted.jobId);
          const previous = current.status === "ok" ? current.record : undefined;
          // ACT: 已发出编码/上传后的任何失败（含取消与断网）都不能证明编码器已停，运行记录与内存作业统一进入待核对。
          const status: DirectorExportRecordStatus = sideEffectStarted ? "reconcileRequired" : "failed";
          await writeDirectorExportRecord(workspaceFiles, {
            version: 1, jobId: submitted.jobId, nodeId: node.id, session, mode: exportMode, status,
            ...(previous?.artifact ? { artifact: previous.artifact } : {}), updatedAt: new Date().toISOString(),
          });
        } catch { /* 记录失败不改变内存作业的真实失败状态 */ }
        if (sideEffectStarted) {
          videoJobs.markReconcileRequired(submitted.jobId, jobSignal.aborted ? "导出已取消，已发出的编码或上传结果待核对" : "编码或上传连接中断，结果待核对");
        } else if (jobSignal.aborted) {
          videoJobs.markCancelled(submitted.jobId, "导出已取消");
        } else {
          videoJobs.fail(submitted.jobId, error instanceof Error ? error.message : String(error));
        }
      }
    })();
    return receipt;
  },
});

nodeTools.register({
  name: "exportFrame",
  description: "把导演节点的一个取景点渲染为 PNG 并写入此节点的图片输出；aspect 可选 16:9、9:16、1:1，默认 16:9；需要先在导演台中记录取景点",
  parameters: z.strictObject({
    anchorId: z.string().min(1),
    aspect: z.enum(["16:9", "9:16", "1:1"]).optional(),
  }),
  async execute({ anchorId, aspect }, context) {
    const externalSignal = context.signal;
    externalSignal?.throwIfAborted();
    await modelReady;
    externalSignal?.throwIfAborted();
    if (modelError.value) throw new Error(`导演台模型未加载，无法导出：${modelError.value}`);
    // ACT: 比例仍是严格枚举；发现结果已回传三种可用比例，不支持的输入在渲染前拒绝。
    const { aspect: exportAspect, width, height } = parseExportAspect(aspect);
    // ACT: 机位帧序号不是取景点 ID；先用 listAnchors 读取稳定 ID，不能把序号当 ID 猜。
    const anchorReference = assertAnchorReferenceId(anchorId);
    resolveAnchorForExport({ anchors: directorAnchorList(), anchorId: anchorReference });
    const anchor = anchors.value.find(item => item.id === anchorReference);
    if (!anchor) throw Object.assign(new Error(`取景点已被移除，请重新读取 listAnchors 后再导出`), { code: "anchorMissing", status: 404 });
    // ACT: 同一 opId 只上传一次；不同 opId 立即返回忙并保留首项，不覆盖进行中的导出。
    const opId = typeof context.opId === "string" && context.opId ? context.opId : crypto.randomUUID();
    const started = exportRuns.begin(opId);
    if (!started.started) {
      throw Object.assign(new Error(started.duplicate ? "这次导出仍在进行中，不会重复上传" : "已有另一次导出在进行，请等它完成后再试"), {
        code: started.duplicate ? "exportDuplicate" : "exportBusy",
        status: 409,
        activeOpId: started.activeOpId,
      });
    }
    const revisionAtStart = modelRevision;
    // ACT: 导出绑定源方案与模型散列；期间切换方案时结果隔离，不写进新方案的输出。
    const sourcePlanId = data.value.selectedPlanId ?? "";
    const sourceModelHash = await sha256Hex(JSON.stringify(modelDocument.value));
    const stopSignal = exportStopSignal(externalSignal, exportController.signal);
    // ACT: 取景按自己记录的方案归属渲染；旧记录未绑定时才使用当前选中方案。
    const ownerPlan = anchor.planId ? modelDocument.value.plans.find(item => item.id === anchor.planId) : selectedPlan.value;
    if (!ownerPlan) throw Object.assign(new Error("取景所属方案已不存在，无法导出；请重新读取 listAnchors"), { code: "anchorPlanMissing", status: 404 });
    exportingImage.value = opId;
    try {
      // ACT: renderImage 每次自建离屏 canvas 渲染，不需要导演台弹框保持打开；沿用现有渲染器。
      const file = await renderImage(scene.value, anchor, width / height, anchor.time ?? 0, stopSignal, ownerPlan, lighting.value, sceneSettings.value);
      stopSignal.throwIfAborted();
      exportRuns.update(opId, "uploading");
      // 导出同时写输出与磁盘；上传也服从同一停止信号。
      stopSignal.throwIfAborted();
      const path = await mediaFiles.uploadFile(node.id, file);
      const publish = publishExportResult({
        opId,
        signal: stopSignal,
        disposed,
        nodeId: node.id,
        leaseNodeId: node.id,
        revision: modelRevision,
        expectedRevision: revisionAtStart,
        sourcePlanId,
        currentPlanId: data.value.selectedPlanId ?? "",
        sourceModelHash,
        currentModelHash: await sha256Hex(JSON.stringify(modelDocument.value)),
        uploaded: { path, mimeType: file.type },
      });
      if (!publish.published) {
        // ACT: 已上传产物列入待核对，原图片输出保持不变，不自动重放。
        throw Object.assign(new Error(`导出结果未确认，已进入待核对：${publish.receipt.reason}`), {
          code: "exportReconcileRequired",
          status: 409,
          data: publish.receipt,
        });
      }
      outputs.value.image = { dataType: "IMAGE", value: { url: publish.artifact.path, mimeType: publish.artifact.mimeType } };
      return { path: publish.artifact.path, mimeType: publish.artifact.mimeType, aspect: exportAspect };
    } finally {
      exportRuns.finish(opId);
      if (exportingImage.value === opId) exportingImage.value = "";
    }
  },
});

nodeTools.register({
  name: "setShotCard",
  description: "覆盖当前方案的手工镜头卡文本（1 到 200 字符），按方案保存；不修改模型、轨道或机位，也不触发生成",
  parameters: z.strictObject({ text: z.string().min(1).max(200) }),
  execute({ text }) {
    const planId = data.value.selectedPlanId;
    if (!planId) throw Object.assign(new Error("当前没有选中方案，镜头卡没有写入"), { code: "planNotFound", status: 404 });
    const receipt = shotCards.set(planId, text);
    data.value.shotOverrides = shotCards.snapshot();
    outputs.value.shot = { dataType: "STRING", value: text };
    return { ...receipt, planId };
  },
});

nodeTools.register({
  name: "resetShotCard",
  description: "清除当前方案的手工镜头卡，恢复自动生成文本",
  parameters: z.strictObject({}),
  execute() {
    const planId = data.value.selectedPlanId;
    if (!planId) throw Object.assign(new Error("当前没有选中方案"), { code: "planNotFound", status: 404 });
    shotCards.reset(planId);
    data.value.shotOverrides = shotCards.snapshot();
    const plan = selectedPlan.value;
    if (plan) outputs.value.shot = { dataType: "STRING", value: buildShotCard(plan) };
    return { reset: true, planId };
  },
});
</script>

<style scoped lang="scss">
.directorContent {
  display: block;
  width: 100%;
  padding: 0;
  border: 0;
  cursor: pointer;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  color: var(--el-text-color-regular);
  background: var(--el-fill-color-light);
  border-radius: var(--el-border-radius-base);
  &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }

  .nodeSkeleton.resized & {
    height: 100%;
    aspect-ratio: auto;
  }

  .scenePreview {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }

  .emptyPreview {
    display: flex;
    height: 100%;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    color: var(--el-text-color-placeholder);
  }

}
</style>
