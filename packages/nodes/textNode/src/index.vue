<template>
  <nodeSkeleton
    v-bind="nodeProps"
    v-model:bottomVisible="node.selected"
    :topVisible="node.selected"
    topWidth="max-content"
    :downloadUrl="downloadUrl"
    :downloadName="`${nodeProps.label || '文本'}.md`"
    :bottomWidth="660"
    @fullscreen="fullscreen = true; editing = true">
    <div class="textContent" :class="{ empty: !outputs.text.value.trim(), resized }">
      <el-alert v-if="documentState.error" :title="documentState.error" type="warning" :closable="false" showIcon>
        <el-button text size="small" :disabled="generating || textReloading" @click="editing = true">查看并复制当前正文</el-button>
        <el-button text size="small" :disabled="generating" :loading="textReloading" @click="reloadText">重新读取磁盘</el-button>
      </el-alert>
      <div v-if="outputs.text.value.trim() && previewReady" class="textPreview nopan nowheel" aria-label="文本内容">
        <markdownPreview :modelValue="outputs.text.value" :files="textReady ? textFiles : undefined" :path="textPath" :active="previewReady" />
      </div>
      <el-button class="editButton nodrag nopan" :icon="IconEdit" :disabled="generating || !textReady" text @dblclick.stop @click.stop="editing = true">编辑</el-button>
    </div>
    <template #bottom>
      <el-card class="promptCard" shadow="never" :bodyStyle="{ padding: '14px 16px 12px' }">
        <div class="promptHeader" v-if="refList.length">
          <referenceItem
            v-model="refList"
            @preview="setReferencePreview"
            @remove="removeReference" />
        </div>
        <promptInput v-model="promptModel" v-model:text="prompt" :references="referenceMentions" />
        <div class="promptFooter">
          <el-select v-model="model" class="modelSelect" filterable :loading="modelsLoading" :disabled="generating" placeholder="选择模型" aria-label="生成模型" noDataText="请先在设置中添加模型" placement="top-start" @visible-change="visible => visible && loadModels()">
            <template #prefix><icon-sparkles :size="17" /></template>
            <el-option-group v-for="provider in modelGroups" :key="provider.id" :label="provider.label">
              <el-option v-for="item in provider.models" :key="item.modelId" :label="item.label" :value="JSON.stringify([item.providerId, item.modelId])" />
            </el-option-group>
          </el-select>
          <div class="promptActions">
            <el-button class="sendButton" :icon="IconArrowUp" :loading="generating" :disabled="!prompt.trim() || !selectedModel || generating || !textReady" title="生成" aria-label="生成" @click="generateText" />
          </div>
        </div>
      </el-card>
    </template>
  </nodeSkeleton>
  <el-dialog v-model="editing" title="编辑文本" width="min(860px, calc(100vw - 32px))" :fullscreen="fullscreen" alignCenter appendToBody @closed="fullscreen = false">
    <div class="textEditor" :class="{ fullscreen }">
      <markdownEditor v-model="outputs.text.value" :files="textReady ? textFiles : undefined" :path="textPath" :active="editing" :disabled="generating || textReloading" :readonly="!!documentState.error" ariaLabel="编辑文本内容" />
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from "vue";
import { ElAlert, ElButton, ElCard, ElSelect, ElDialog, ElOption, ElOptionGroup, ElMessage, ElMessageBox } from "element-plus";
import { IconEdit, IconFileText, IconSparkles, IconArrowUp } from "@tabler/icons-vue";
import { nodeSkeleton, nodeTools, useNode, z, type NodeAiModel, type NodeHandle } from "@easyvideogen/nodes-scaffold/runtime";
import { groupNodeModels } from "@easyvideogen/node-shared/groupNodeModels";
import { useNodeReferences } from "@easyvideogen/node-shared/useNodeReferences";
import { userFacingErrorMessage } from "@easyvideogen/node-shared/nodeErrorAdvice";
import {
  cameraMoveValues, compileShotPrompt, dialectOfModel, finalPromptMarker, hashShotPlan, hashShotPrompt, promptMaterialIdentity,
  shotIrSchema, shotPromptSourceVersion, shotTypeValues,
} from "@easyvideogen/node-shared/shot";
import markdownEditor from "./markdownEditor.vue";
import markdownPreview from "./markdownPreview.vue";
import referenceItem from "@easyvideogen/node-shared/referenceItem";
import promptInput from "@easyvideogen/node-shared/promptInput";
import { useNodeDocumentState, type NodeDocumentContext } from "@easyvideogen/nodes-scaffold/nodeDocument";

type PromptModel = NonNullable<InstanceType<typeof promptInput>["$props"]["modelValue"]>;

defineOptions({
  inheritAttrs: false,
  icon: IconFileText,
  handles: [
    { id: "in", type: "target", dataType: ["VIDEO", "IMAGE", "STRING", "FILE"], label: "视频、图片、文本、文件输入" },
    { id: "text", type: "source", dataType: "STRING", label: "文本输出" },
  ] satisfies NodeHandle[],
});
const { node, nodeProps, outputs, ai, files, nodeEvent, previewReady } = useNode({
  label: "文本",
  outputs: { text: { dataType: "STRING", value: "" } },
});
const { refList, referenceMentions, setReferencePreview, removeReference } = useNodeReferences();
const editing = ref(false);
const fullscreen = ref(false);
const downloadUrl = ref("");
const documentContext = inject<NodeDocumentContext | undefined>("nodeDocument", undefined);
const resized = computed(() => !documentContext?.targets.has(node.id) && typeof node.style === "object" && !!node.style.height);
watch([() => outputs.value.text.value, () => node.selected || !!documentContext?.targets.has(node.id)], ([text, visible], _previous, onCleanup) => {
  downloadUrl.value = "";
  if (!visible || !text.trim()) return;
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  downloadUrl.value = url;
  onCleanup(() => URL.revokeObjectURL(url));
}, { immediate: true });
const data = computed(() => node.data as typeof node.data & {
  prompt?: string; promptModel?: PromptModel; model?: string; textPath?: string; textSnapshot?: string; textReady?: boolean;
  sourceVersion?: number; shotPlanHash?: string; promptHash?: string;
  promptMode?: string; promptProviderId?: string; promptModelId?: string; promptHasStartFrame?: boolean;
  promptHasLastFrame?: boolean; promptMaterialIdentity?: string;
  promptAdapter?: string; promptAdapterRevision?: number;
  promptSubjectImageSlots?: number[]; promptSubjectSlots?: { subjectId: string; slot: number }[];
});
const prompt = computed({ get: () => data.value.prompt ?? "", set: (value: string) => { data.value.prompt = value; } });
const model = computed({ get: () => data.value.model ?? "", set: (value: string) => { data.value.model = value; } });
const models = ref<NodeAiModel[]>([]);
const modelsLoading = ref(false);
const generating = ref(false);
const selectedModel = computed(() => models.value.find(item => JSON.stringify([item.providerId, item.modelId]) === model.value));
const modelGroups = computed(() => groupNodeModels(models.value));
const textReady = ref(false);
// ACT: 挂载即发布未就绪，下游在有边时据此有界等待，而不是把初始空串当正文。
data.value.textReady = false;
const textReloading = ref(false);
const textPath = `assets/${node.id}/content.md`;
let textFiles: ReturnType<typeof files.getWorkspaceFiles>;
let textLoading: Promise<void> | undefined;
let textSaving = Promise.resolve();
let textSnapshot: Awaited<ReturnType<typeof textFiles.readTextSnapshot>> | undefined;
let textRevision = 0;
const documentState = useNodeDocumentState();
function saveText(value: string) {
  const revision = ++textRevision;
  documentState.dirty = true;
  textSaving = textSaving.catch(() => {}).then(async () => {
    if (!textSnapshot) throw new Error("文本尚未加载，无法保存");
    textSnapshot.revision = await textFiles.writeTextSnapshot(textPath, value, textSnapshot);
    textSnapshot.text = value;
    if (revision === textRevision && outputs.value.text.value === value) {
      documentState.dirty = false;
      documentState.error = "";
    }
  }).catch(error => {
    documentState.error = userFacingErrorMessage(error, "文本保存失败");
    throw error;
  });
  return textSaving;
}
nodeEvent.on("save", async (reason) => {
  await textLoading;
  // ACT: 未加载完成时没有任何"待保存的编辑"，静默跳过即可；只有用户显式刷新节点（reload）才需要报错。
  if (!textReady.value) {
    if (reason === "reload") throw new Error("文本尚未加载，无法保存");
    return;
  }
  if (reason === "reload" && generating.value) throw new Error("文本正在生成，请完成后再刷新节点");
  // 普通编辑已由 watcher 入队；生成中补存当前片段，不因画布保存重复写未改动的文本。
  if (generating.value) saveText(outputs.value.text.value);
  let pending: Promise<void>;
  do {
    pending = textSaving;
    try { await pending; }
    catch { await saveText(outputs.value.text.value); }
  } while (pending !== textSaving);
  if (reason === "reload" && generating.value) throw new Error("文本正在生成，请完成后再刷新节点");
});
onMounted(() => { textLoading = loadText(); });
async function loadText(fromDisk = false) {
  textReloading.value = true;
  textReady.value = false;
  data.value.textReady = false;
  try {
    if (!node.id || /[\\/]/.test(node.id) || node.id === "." || node.id === "..") throw new Error("节点 ID 不能作为文件夹名称");
    if (data.value.textPath !== undefined && data.value.textPath !== textPath) throw new Error("文本文件路径无效");
    textFiles = files.getWorkspaceFiles();
    if (data.value.textPath || fromDisk) textSnapshot = await textFiles.readTextSnapshot(textPath);
    const value = fromDisk ? textSnapshot!.text : data.value.textSnapshot !== undefined ? data.value.textSnapshot : textSnapshot?.text ?? outputs.value.text.value;
    if (typeof value !== "string") throw new Error("文本内容无效");
    if (!data.value.textPath && !fromDisk) {
      for (const directory of ["assets", `assets/${node.id}`]) {
        await textFiles.mkdir(directory).catch((error: { response?: { data?: { data?: { code?: string } } } }) => {
          if (error.response?.data?.data?.code !== "EEXIST") throw error;
        });
      }
      await textFiles.write(textPath, value, true).catch((error: { response?: { data?: { data?: { code?: string } } } }) => {
        if (error.response?.data?.data?.code !== "EEXIST") throw error;
      });
      textSnapshot = await textFiles.readTextSnapshot(textPath);
      if (textSnapshot.text !== value) throw new Error("文本文件已被其他编辑器修改，请重新加载节点");
    } else if (textSnapshot && textSnapshot.text !== value) {
      textSnapshot.revision = await textFiles.writeTextSnapshot(textPath, value, textSnapshot);
      textSnapshot.text = value;
    }
    outputs.value.text.value = value;
    data.value.textPath = textPath;
    delete data.value.textSnapshot;
    // ACT: 成功落盘后才排除内联正文；迁移失败时画布仍保留原内容。
    if (!Object.hasOwn(outputs.value, "toJSON")) Object.defineProperty(outputs.value, "toJSON", { value: () => ({}) });
    textSaving = Promise.resolve();
    textReady.value = true;
    data.value.textReady = true;
    documentState.dirty = false;
    documentState.error = "";
  } catch (error) {
    documentState.error = userFacingErrorMessage(error, "文本加载失败");
    ElMessage.warning(documentState.error);
  } finally { textReloading.value = false; }
}

async function reloadText() {
  if (generating.value || textReloading.value) return;
  const confirmed = await ElMessageBox.confirm("重新读取将用磁盘内容替换当前正文。未保存的修改会被放弃，请先复制需要保留的内容。", "重新读取文本", {
    confirmButtonText: "重新读取", cancelButtonText: "取消", type: "warning", closeOnClickModal: false,
  }).then(() => true, () => false);
  if (!confirmed || generating.value || textReloading.value) return;
  const fromDisk = textReady.value || !!textSnapshot || !!data.value.textPath;
  textReloading.value = true;
  textReady.value = false;
  await textSaving.catch(() => {});
  textLoading = loadText(fromDisk);
  await textLoading;
}

watch(() => outputs.value.text.value, async (value) => {
  if (!textReady.value) return;
  documentState.dirty = true;
  if (generating.value) return;
  try { await saveText(value); }
  catch (error) { ElMessage.warning(userFacingErrorMessage(error, "文本保存失败")); }
}, { flush: "sync" });
nodeEvent.on("copy", () => {
  if (!textReady.value) throw new Error("文本尚未加载");
  return { textPath: undefined, textSnapshot: outputs.value.text.value };
});

onMounted(loadModels);

async function loadModels() {
  if (modelsLoading.value) return;
  modelsLoading.value = true;
  try {
    models.value = await ai.getModels();
    if (!model.value) {
      const first = models.value[0];
      model.value = first ? JSON.stringify([first.providerId, first.modelId]) : "";
    }
  } catch (error) {
    if (error instanceof Error && error.name !== "AbortError") ElMessage.warning(userFacingErrorMessage(error, "模型读取失败"));
  } finally {
    modelsLoading.value = false;
  }
}

async function generateText() {
  const choice = selectedModel.value;
  if (!textReady.value || generating.value || !choice || !prompt.value.trim()) return;
  generating.value = true;
  let text = "";
  try {
    if (refList.value.some(item => item.value === undefined)) throw new Error("引用节点暂无内容，请先补充引用内容");
    const references = refList.value
      .filter(item => item.value !== undefined && (item.dataType === "STRING" || item.dataType === "IMAGE" || item.dataType === "VIDEO" || item.dataType === "FILE"))
      .map(item => item.dataType === "STRING" ? { dataType: item.dataType, value: item.value } : { dataType: item.dataType, value: { ...item.value } });
    const input = { providerId: choice.providerId, modelId: choice.modelId, prompt: prompt.value.trim(), references };
    const directory = references.some(item => item.dataType !== "STRING") ? (await textFiles.list()).directory : undefined;
    const result = await ai.generate({
      ...input,
      directory,
      onEvent(event) {
        if (event.type === "text") outputs.value.text.value = text += event.delta;
      },
    });
    outputs.value.text.value = result.text;
  } catch (error) {
    if (error instanceof Error && error.name !== "AbortError") ElMessage.warning(userFacingErrorMessage(error, "文本生成失败"));
  } finally {
    // 卸载会取消请求并停止 watcher，生成收尾必须自行保存已收到的正文。
    try { await saveText(outputs.value.text.value); }
    catch (error) { ElMessage.warning(userFacingErrorMessage(error, "文本保存失败")); }
    generating.value = false;
  }
}
const promptModel = computed({ get: () => data.value.promptModel ?? [], set: (value: PromptModel) => { data.value.promptModel = value; } });

// ACT: setStoryboard 会直接写入 data.easyvideogenStoryboard；该路径绕开画布 addNode 白名单，
// 因此按分镜 payload 结构校验，而不是放行任意 JSON。looseObject 保留将来新增字段，避免工具加字段后这里误拒。
const storyboardPayloadSchema = z.looseObject({
  schema: z.literal(1),
  shotId: z.string().trim().min(1).max(128).optional(),
  shotNumber: z.number().int().positive().max(9999),
  title: z.string().trim().min(1).max(200).optional(),
  sceneRef: z.string().trim().min(1).max(256).optional(),
  characterRefs: z.array(z.string().trim().min(1).max(256)).max(32),
  propRefs: z.array(z.string().trim().min(1).max(256)).max(32),
  shotType: z.enum(shotTypeValues),
  cameraMove: z.enum(cameraMoveValues),
  environment: z.string().trim().min(1).max(2000),
  lighting: z.looseObject({
    timeOfDay: z.string().trim().min(1).max(32),
    source: z.string().trim().min(1).max(200),
    tone: z.enum(["冷", "暖", "冷暖对比", "中性"]),
    colorAnchors: z.array(z.string().trim().min(1).max(40)).min(3).max(5),
  }),
  action: z.string().trim().min(1).max(2000),
  spaceRelation: z.string().trim().max(1200).optional(),
  appearance: z.string().trim().max(1200).optional(),
  microExpression: z.string().trim().max(800).optional(),
  ambientMotion: z.string().trim().max(800).optional(),
  endingFrame: z.string().trim().max(800).optional(),
  dialogue: z.string().trim().max(4000).optional(),
  narration: z.string().trim().max(4000).optional(),
  durationHint: z.number().finite().positive().max(3600).optional(),
});

nodeTools.register({
  name: "setStoryboard",
  description: "写入或更新此节点的分镜结构化数据，不改变正文",
  parameters: z.strictObject({ storyboard: storyboardPayloadSchema }),
  async execute({ storyboard }) {
    (data.value as Record<string, unknown>).easyvideogenStoryboard = storyboard;
    return { shotId: typeof storyboard.shotId === "string" ? storyboard.shotId : undefined };
  },
});

nodeTools.register({
  name: "setText",
  description: "修改此节点的文本输出",
  parameters: z.strictObject({ text: z.string() }),
  async execute({ text }) {
    if (!textReady.value) throw new Error("文本尚未加载");
    if (generating.value) throw new Error("文本生成中，请稍后修改");
    if (outputs.value.text.value === text) await saveText(text);
    else { outputs.value.text.value = text; await textSaving; }
    data.value.textReady = true;
    return { text };
  },
});

// ACT: A9 正文只从 ShotIR 编译，正文与哈希一次写入；手工改正文或换 ShotIR 后旧哈希不再匹配，提交入口会拒绝。
const promptMaterialReferenceSchema = z.strictObject({
  path: z.string().trim().min(1).max(2048),
  mimeType: z.string().trim().min(1).max(128).optional(),
});
const promptMaterialOrderSchema = z.union([
  z.strictObject({ type: z.enum(["image", "video", "audio"]), index: z.number().int().min(0).max(63), subjectId: z.string().trim().min(1).max(128).optional() }),
  z.strictObject({ type: z.enum(["firstFrame", "lastFrame", "text"]) }),
]);
const promptMaterialsSchema = z.strictObject({
  firstFrame: promptMaterialReferenceSchema.optional(),
  lastFrame: promptMaterialReferenceSchema.optional(),
  images: z.array(promptMaterialReferenceSchema).max(64).optional(),
  videos: z.array(promptMaterialReferenceSchema).max(64).optional(),
  audios: z.array(promptMaterialReferenceSchema).max(64).optional(),
  referenceOrder: z.array(promptMaterialOrderSchema).max(256).optional(),
  versions: z.record(z.string(), z.number()).optional(),
});
nodeTools.register({
  name: "compileShotPrompt",
  description: "按 ShotIR 编译正式 A9 正文并写入当前节点，保存 sourceVersion=2、shotPlanHash、promptHash、mode/providerId/modelId、adapter.prompt/revision、首帧/尾帧条件、角色图片槽位与真实素材身份签名。编译结果不是用户确认：最终 Prompt（含本次引用绑定）会在生成确认卡中完整展示，用户明确批准后才计费。修改 ShotIR、模型、mode、adapter、首帧/尾帧条件、角色槽位或真实素材（首尾帧/图片/视频/音频路径、顺序、版本、referenceOrder）后旧正文签名失效，不能手改正文冒充同源。未传 hasLastFrame 或完整 materials 时，尾帧条件与素材身份签名不完整，该正文不会被当作可复用同源正文（生成时会重新编译）",
  parameters: z.strictObject({
    shotPlan: shotIrSchema,
    providerId: z.string().trim().min(1).max(96).optional(),
    modelId: z.string().trim().min(1).max(256).optional(),
    // ACT: 图生视频的首帧已经提供外观/环境/光线，按 text 编译会把整套静态描述塞进正文；
    // 必须传入目标视频节点的真实模式，A9 正文才和实际提交走同一套编译口径。
    mode: z.union([
      z.string().trim().min(1).max(64),
      z.array(z.string().trim().min(1).max(64)).min(1).max(3),
    ]).optional().describe("目标视频节点的实际生成模式（如 startFrameOptional、startEndRequired、endFrameOptional 或 text）；图生视频必须传带首帧的模式，省略按 text"),
    hasStartFrame: z.boolean().optional().describe("目标视频节点本次是否真实挂载了首帧。只有 true 才允许删减人物外观、场景与光色；startFrameOptional 只有一张尾帧时不能传 true"),
    subjectImageSlots: z.array(z.number().int().positive()).max(64).optional().describe("角色 subject 顺序对应的真实 reference_image 槽位（1 基）；只有角色参考图可以占用，场景/产品/首尾帧不得占位"),
    hasLastFrame: z.boolean().optional().describe("目标视频节点本次是否真实挂载了尾帧；省略按没有尾帧写入签名，实际有尾帧时旧正文不会被当作同源复用"),
    materials: promptMaterialsSchema.optional().describe("编译时实际会提交的素材快照：firstFrame/lastFrame 路径与 mimeType、images/videos/audios 顺序、referenceOrder、versions（路径→版本号）。与 mediaGeneration 共用同一规范化函数计算 promptMaterialIdentity；省略时不写入该字段，最终正文不会被当作可复用同源正文"),
  }).refine(value => (value.providerId === undefined) === (value.modelId === undefined), "providerId 与 modelId 必须同时提供"),
  async execute({ shotPlan, providerId, modelId, mode, hasStartFrame, subjectImageSlots, hasLastFrame, materials }) {
    if (!textReady.value) throw new Error("文本尚未加载");
    if (generating.value) throw new Error("文本生成中，请稍后编译");
    const mediaModels = await ai.getMediaModels().catch(() => []);
    const adapter = mediaModels.find(item => item.providerId === providerId && item.modelId === modelId)?.adapter;
    if (providerId && modelId && !adapter) throw new Error(`模型 ${providerId}/${modelId} 未登记版本化 adapter，不能编译正式正文；请更新供应商适配文件`);
    // ACT: 没有指定模型时保留 generic 兼容编译；指定了模型就必须有已登记 adapter，不能用 generic 猜测。
    const dialect = dialectOfModel(providerId, modelId, mode, adapter) ?? (!providerId && !modelId ? "generic" : undefined);
    if (!dialect) throw new Error(`模型 ${providerId ?? "未指定"}/${modelId ?? "未指定"} 没有可用正文方言，不能写入正式正文`);
    const compiled = compileShotPrompt({
      prompt: "",
      refs: [],
      mode: mode ?? "text",
      hasStartFrame,
      dialect,
      ir: shotPlan,
      ...(subjectImageSlots ? { subjectImageSlots } : {}),
    });
    const body = compiled.prompt.trim();
    if (!body) throw new Error("ShotIR 编译结果为空，无法写入正式提示词");
    const slots = subjectImageSlots ?? [];
    const subjectSlots = slots.flatMap((slot, index) => {
      const subject = shotPlan.subject[index];
      return subject ? [{ subjectId: subject.id, slot }] : [];
    });
    const materialIdentity = materials ? promptMaterialIdentity({
      hasStartFrame: hasStartFrame === true,
      hasLastFrame: hasLastFrame === true,
      ...(materials.firstFrame ? { firstFrame: materials.firstFrame } : {}),
      ...(materials.lastFrame ? { lastFrame: materials.lastFrame } : {}),
      ...(materials.images ? { images: materials.images } : {}),
      ...(materials.videos ? { videos: materials.videos } : {}),
      ...(materials.audios ? { audios: materials.audios } : {}),
      ...(materials.referenceOrder ? { referenceOrder: materials.referenceOrder } : {}),
      versions: new Map(Object.entries(materials.versions ?? {})),
    }) : undefined;
    const text = `${body}\n\n${finalPromptMarker}`;
    if (outputs.value.text.value === text) await saveText(text);
    else { outputs.value.text.value = text; await textSaving; }
    data.value.sourceVersion = shotPromptSourceVersion;
    data.value.shotPlanHash = await hashShotPlan(shotPlan);
    data.value.promptHash = await hashShotPrompt(body);
    // ACT: 同源元数据必须绑定实际 mode/providerId/modelId、首帧条件、adapter 与角色图片槽位；任一变化都会让旧正文失效。
    data.value.promptMode = JSON.stringify(mode ?? "text");
    data.value.promptProviderId = providerId;
    data.value.promptModelId = modelId;
    data.value.promptHasStartFrame = hasStartFrame === true;
    data.value.promptHasLastFrame = hasLastFrame === true;
    if (materialIdentity !== undefined) data.value.promptMaterialIdentity = materialIdentity;
    else delete data.value.promptMaterialIdentity;
    data.value.promptAdapter = adapter?.prompt;
    data.value.promptAdapterRevision = adapter?.revision;
    data.value.promptSubjectImageSlots = slots;
    data.value.promptSubjectSlots = subjectSlots;
    data.value.textReady = true;
    return {
      prompt: body,
      text,
      sourceVersion: data.value.sourceVersion,
      shotPlanHash: data.value.shotPlanHash,
      promptHash: data.value.promptHash,
      promptMode: data.value.promptMode,
      promptProviderId: data.value.promptProviderId,
      promptModelId: data.value.promptModelId,
      promptHasStartFrame: data.value.promptHasStartFrame,
      promptHasLastFrame: data.value.promptHasLastFrame,
      ...(materialIdentity !== undefined ? { promptMaterialIdentity: materialIdentity } : {}),
      promptAdapter: data.value.promptAdapter,
      promptAdapterRevision: data.value.promptAdapterRevision,
      promptSubjectImageSlots: data.value.promptSubjectImageSlots,
      promptSubjectSlots: data.value.promptSubjectSlots,
      notices: compiled.warnings,
    };
  },
});
</script>

<style lang="scss" scoped>
.textEditor {
  height: min(560px, calc(100dvh - 144px));
  min-height: 0;

  &.fullscreen {
    height: calc(100dvh - 112px);
  }
}

.textContent {
  min-height: 110px;

  &.resized {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;

    .textPreview {
      flex: 1;
      min-height: 0;
      max-height: none;
    }

    .editButton { flex-shrink: 0; }
  }

  &.empty {
    display: flex;
    align-items: center;
    justify-content: center;

    .editButton {
      margin: 0;
    }
  }

  .textPreview {
    min-height: 110px;
    max-height: 240px;
    overflow: auto;
    overflow-wrap: anywhere;
    user-select: none;
  }

  .editButton {
    display: flex;
    margin-left: auto;
  }
}

.promptCard {
  .promptHeader {
    display: flex;
    align-items: flex-start;
    gap: 12px;
  }

  .promptFooter {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;

    .modelSelect {
      width: 190px;
      min-width: 0;

      &:deep(.el-select__wrapper) {
        gap: 6px;
        padding: 0;
        box-shadow: none;
        background: transparent;
      }
    }

    .promptActions {
      display: flex;
      align-items: center;
      gap: 12px;

      .toolButton {
        width: 28px;
        height: 28px;
        padding: 0;
      }

      .generationCount {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        color: var(--el-text-color-secondary);
        font-size: 12px;
      }

      .sendButton {
        width: 32px;
        height: 32px;
        margin: 0;
        padding: 0;
        --el-button-bg-color: var(--el-text-color-primary);
        --el-button-border-color: transparent;
        --el-button-text-color: var(--el-bg-color);
        --el-button-hover-bg-color: var(--el-text-color-regular);
        --el-button-hover-border-color: transparent;
        --el-button-hover-text-color: var(--el-bg-color);
      }
    }
  }
}
</style>
