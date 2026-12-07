<template>
  <nodeSkeleton v-bind="nodeProps" v-model:bottomVisible="node.selected" :topVisible="node.selected" :bottomWidth="360">
    <div class="content">
      <div class="preview">
        <img v-if="previewUrl" :src="previewUrl" alt="参考图预览" draggable="false" />
        <div v-else class="previewEmpty">
          <el-text type="info" size="small">{{ previewError || "未连接参考图，也未选择资产" }}</el-text>
        </div>
      </div>
      <div class="summary">{{ summary }}</div>
      <div class="sourceLine">参考：{{ referenceLabel }}</div>
    </div>
    <template #bottom>
      <div class="panel">
        <div class="row">
          <span class="label">参考图</span>
          <el-select
            v-model="assetPath"
            size="small"
            filterable
            clearable
            class="grow"
            :disabled="!!edgeSource || assetsLoading"
            :loading="assetsLoading"
            :placeholder="edgeSource ? '已使用连线参考图' : '选择工作区资产'"
            @change="applyNow">
            <el-option v-for="item in assets" :key="item.path" :label="item.label" :value="item.path" />
          </el-select>
          <el-button size="small" :loading="assetsLoading" @click="refreshAssets">刷新</el-button>
        </div>
        <div class="row">
          <span class="label">水平</span>
          <el-select v-model="angles.azimuthDeg" size="small" class="grow" @change="applyNow">
            <el-option v-for="item in AZIMUTH_OPTIONS" :key="item.value" :label="`${item.label}（${item.value}°）`" :value="item.value" />
          </el-select>
        </div>
        <div class="row">
          <span class="label">俯仰</span>
          <el-radio-group v-model="angles.elevationDeg" size="small" class="grow" @change="applyNow">
            <el-radio-button v-for="item in ELEVATION_OPTIONS" :key="item.value" :value="item.value">{{ item.label }}</el-radio-button>
          </el-radio-group>
        </div>
        <div class="row">
          <span class="label">距离</span>
          <el-radio-group v-model="angles.distance" size="small" class="grow" @change="applyNow">
            <el-radio-button v-for="item in DISTANCE_OPTIONS" :key="item.value" :value="item.value">{{ item.label }}</el-radio-button>
          </el-radio-group>
        </div>
        <el-text v-if="assetsError" type="danger" size="small">{{ assetsError }}</el-text>
        <el-text type="info" size="small">只输出指定角度视图提示词；身份一致性由角色锚点/三视图节点提供，两者可同连一个生图节点。</el-text>
      </div>
    </template>
  </nodeSkeleton>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import { getTargetValues, nodeSkeleton, nodeTools, useNode, useNodeInputs, z, type NodeHandle, type NodeMediaValue } from "@easyvideogen/nodes-scaffold/runtime";
import { IconCamera } from "@tabler/icons-vue";
import { ElButton, ElOption, ElRadioButton, ElRadioGroup, ElSelect, ElText } from "element-plus";
import {
  AZIMUTH_OPTIONS,
  DISTANCE_OPTIONS,
  ELEVATION_OPTIONS,
  azimuthOption,
  buildCameraDescriptor,
  distanceOption,
  elevationOption,
  normalizeAngles,
  renderCameraPrompt,
  type CameraAngles,
  type CameraDistance,
  type CameraReference,
} from "./angles";

interface StoredAngles extends CameraAngles {
  assetPath: string;
}

interface AssetOption {
  path: string;
  label: string;
}

const imageExtensions = /\.(png|jpe?g|webp|gif|bmp|avif|tiff?)$/i;

defineOptions({
  inheritAttrs: false,
  icon: IconCamera,
  handles: [
    { id: "reference", type: "target", dataType: "IMAGE", label: "参考图" },
    { id: "text", type: "source", dataType: "STRING", label: "角度提示词" },
    { id: "descriptor", type: "source", dataType: "STRING", label: "相机 JSON" },
  ] satisfies NodeHandle[],
});

const { id, node, nodeEvent, nodeProps, outputs, files } = useNode<{
  text: { dataType: "STRING"; value: string };
  descriptor: { dataType: "STRING"; value: string };
}>({
  label: "相机角度",
  outputs: {
    text: { dataType: "STRING", value: "" },
    descriptor: { dataType: "STRING", value: "" },
  },
});

const inputs = useNodeInputs();
const incoming = computed(() => inputs.getTargetValues(id, "reference"));
const nodeData = node.data as typeof node.data & { angles?: Partial<StoredAngles> };
const saved = nodeData.angles;
const angles = reactive<StoredAngles>({
  ...normalizeAngles(saved),
  assetPath: typeof saved?.assetPath === "string" ? saved.assetPath : "",
});

const assets = ref<AssetOption[]>([]);
const assetsLoading = ref(false);
const assetsError = ref("");
const previewError = ref("");

const edgeSource = computed<CameraReference | null>(() => {
  const item = incoming.value.find(value => value.dataType === "IMAGE");
  if (!item?.value || typeof item.value !== "object" || !("url" in item.value)) return null;
  const value = item.value as NodeMediaValue;
  return { source: "edge", path: value.url, mimeType: value.mimeType };
});

const assetSource = computed<CameraReference | null>(() => angles.assetPath
  ? { source: "asset", path: angles.assetPath, mimeType: mimeTypeOf(angles.assetPath) }
  : null);

const reference = computed(() => edgeSource.value ?? assetSource.value);
const source = computed<NodeMediaValue | undefined>(() => reference.value
  ? { url: reference.value.path, mimeType: reference.value.mimeType }
  : undefined);

const previewUrl = files.useFileUrl(source, error => {
  previewError.value = readError(error, "参考图读取失败");
});

const assetPath = computed({
  get: () => angles.assetPath,
  set: value => (angles.assetPath = value ?? ""),
});

const azimuth = computed(() => azimuthOption(angles.azimuthDeg));
const elevation = computed(() => elevationOption(angles.elevationDeg));
const distance = computed(() => distanceOption(angles.distance));
const summary = computed(() => `${azimuth.value.label} · ${elevation.value.label} · ${distance.value.label}`);
const referenceLabel = computed(() => {
  if (edgeSource.value) return "连线输入";
  if (assetSource.value) return assetSource.value.path;
  return "未选择";
});

function persist() {
  nodeData.angles = { ...angles };
}

function syncOutputs() {
  const current = normalizeAngles(angles);
  outputs.value.text.value = renderCameraPrompt(current);
  outputs.value.descriptor.value = `${JSON.stringify(buildCameraDescriptor(current, reference.value), null, 2)}\n`;
}

function applyNow() {
  persist();
  syncOutputs();
}

watch(angles, () => applyNow(), { deep: true, immediate: true });
watch(source, () => applyNow(), { deep: true });

// ACT：参考图只接受一张，避免多张图片同时连入时输入含义不确定。
nodeEvent.on("canConnect", (connection, context) => {
  const edges = context.edges.filter(edge =>
    edge.source !== connection.source || edge.sourceHandle !== connection.sourceHandle
    || edge.target !== connection.target || edge.targetHandle !== connection.targetHandle);
  return getTargetValues(id, "reference", context.nodes, [...edges, connection]).length <= 1;
});

function readError(error: unknown, fallback: string) {
  const message = (error as { response?: { data?: { message?: string } } })?.response?.data?.message;
  return message || (error instanceof Error ? error.message : fallback);
}

function mimeTypeOf(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp", avif: "image/avif", tif: "image/tiff", tiff: "image/tiff" };
  return map[ext] ?? "image/png";
}

async function refreshAssets() {
  if (assetsLoading.value) return;
  assetsLoading.value = true;
  assetsError.value = "";
  try {
    const workspace = files.getWorkspaceFiles();
    const collected: AssetOption[] = [];
    const walk = async (path: string, depth: number): Promise<void> => {
      // ACT：资产树可能包含大量生成结果，限制深度与数量，避免一次性拖慢节点。
      if (depth > 3 || collected.length >= 500) return;
      let entries;
      try {
        ({ entries } = await workspace.list(path));
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.type === "directory") await walk(entry.path, depth + 1);
        else if (imageExtensions.test(entry.name)) collected.push({ path: entry.path, label: entry.path });
      }
    };
    await walk("assets", 0);
    collected.sort((left, right) => left.path.localeCompare(right.path, "zh-CN", { numeric: true }));
    assets.value = collected;
  } catch (error) {
    assetsError.value = readError(error, "资产列表读取失败");
  } finally {
    assetsLoading.value = false;
  }
}

function getConfig() {
  const current = normalizeAngles(angles);
  return {
    azimuthDeg: current.azimuthDeg,
    elevationDeg: current.elevationDeg,
    distance: current.distance,
    assetPath: angles.assetPath,
    labels: {
      azimuth: azimuthOption(current.azimuthDeg).label,
      elevation: elevationOption(current.elevationDeg).label,
      distance: distanceOption(current.distance).label,
    },
    connected: !!edgeSource.value,
    reference: reference.value,
    prompt: outputs.value.text.value,
    descriptor: outputs.value.descriptor.value,
    assets: assets.value.map(item => item.path),
  };
}

nodeTools.register({
  name: "getConfig",
  description: "读取相机角度节点的水平旋转、俯仰、距离档位、参考图来源，以及渲染出的角度提示词与结构化相机 JSON",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    return getConfig();
  },
});

nodeTools.register({
  name: "setConfig",
  description: "修改相机角度节点的水平旋转（45° 八档）、俯仰（-30/0/30）与距离档位，或指定工作区参考图资产路径；只传需要修改的字段",
  parameters: z.strictObject({
    azimuthDeg: z.number().int().min(0).max(315).multipleOf(45).optional(),
    elevationDeg: z.union([z.literal(-30), z.literal(0), z.literal(30)]).optional(),
    distance: z.enum(["closeup", "medium", "wide"]).optional(),
    assetPath: z.string().max(4096).optional(),
  }),
  async execute(args, { signal }) {
    signal?.throwIfAborted();
    if (args.azimuthDeg !== undefined) angles.azimuthDeg = args.azimuthDeg;
    if (args.elevationDeg !== undefined) angles.elevationDeg = args.elevationDeg;
    if (args.distance !== undefined) angles.distance = args.distance as CameraDistance;
    if (args.assetPath !== undefined) angles.assetPath = args.assetPath;
    applyNow();
    return getConfig();
  },
});

onMounted(() => {
  void refreshAssets();
});
</script>

<style scoped>
.content {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 200px;
  max-width: 280px;
}
.preview {
  width: 100%;
  height: 120px;
  border: 1px solid var(--el-border-color);
  border-radius: 6px;
  overflow: hidden;
  background: var(--el-fill-color-lighter);
}
.preview img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}
.previewEmpty {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 8px;
  box-sizing: border-box;
  text-align: center;
}
.summary {
  font-size: 13px;
  font-weight: 600;
}
.sourceLine {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.grow {
  flex: 1;
}
.label {
  width: 42px;
  flex-shrink: 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
</style>
