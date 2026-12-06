<template>
  <nodeSkeleton v-bind="nodeProps" v-model:bottomVisible="node.selected" :topVisible="node.selected">
    <div class="content">
      <template v-if="selected">
        <div class="name">{{ selected.name }}</div>
        <div class="stylePreview">{{ styleText || "（风格描述为空，请点击编辑补全）" }}</div>
        <div v-if="selected.palette?.length" class="palette">
          <span v-for="color in selected.palette" :key="color" class="swatch" :style="{ backgroundColor: color }" :title="color" />
        </div>
      </template>
      <el-text v-else type="info" size="small">未选择风格预设</el-text>
    </div>
    <template #bottom>
      <div class="panel">
        <el-select v-model="styleId" placeholder="选择风格预设" size="small" @change="applySelected">
          <el-option v-for="item in styles" :key="item.id" :label="item.name" :value="item.id" />
        </el-select>
        <div class="row">
          <el-button size="small" @click="openCreate">新建预设</el-button>
          <el-button size="small" :disabled="!selected" @click="openEdit">编辑</el-button>
          <el-button size="small" type="danger" plain :disabled="!selected" @click="removeSelected">删除</el-button>
        </div>
        <div class="row">
          <el-button size="small" :disabled="!selected" @click="publishToLibrary">发布到全局库</el-button>
          <el-button size="small" @click="openImport">从全局库导入</el-button>
        </div>
      </div>
    </template>
  </nodeSkeleton>
  <el-dialog v-model="dialogVisible" :title="form.id ? '编辑风格预设' : '新建风格预设'" width="520px" appendToBody destroyOnClose>
    <div class="form">
      <div class="row">
        <span class="label">名称</span>
        <el-input v-model="form.name" placeholder="风格名称" size="small" class="grow" />
      </div>
      <div class="row">
        <span class="label">风格</span>
        <el-input v-model="form.prompt" type="textarea" :rows="3" class="grow" placeholder="风格描述，如：吉卜力水彩风，柔和光影，暖色调" />
      </div>
      <div class="row">
        <span class="label">调色板</span>
        <el-input v-model="form.paletteText" size="small" class="grow" placeholder="十六进制色值，逗号分隔，如 #F5E6C8, #7FB069" />
      </div>
      <div class="row">
        <span class="label">避免项</span>
        <el-input v-model="form.avoidText" type="textarea" :rows="2" class="grow" placeholder="不希望出现的元素，逗号分隔，如：写实皮肤纹理，照片质感" />
      </div>
      <div class="row">
        <span class="label">负面词</span>
        <el-input v-model="form.negativePrompt" type="textarea" :rows="2" class="grow" placeholder="追加的负面提示词（可选）" />
      </div>
    </div>
    <template #footer>
      <el-button size="small" @click="dialogVisible = false">取消</el-button>
      <el-button size="small" type="primary" :disabled="!form.name" @click="save">保存</el-button>
    </template>
  </el-dialog>
  <el-dialog v-model="importVisible" title="从全局库导入风格预设" width="480px" appendToBody destroyOnClose>
    <div class="form">
      <el-text size="small" type="info">导入为当前工程的独立副本，之后修改全局库不会影响已导入预设。</el-text>
      <el-select v-model="importId" placeholder="选择全局库风格预设" size="small" style="width: 100%">
        <el-option v-for="item in importItems" :key="item.id" :label="item.name" :value="item.id" />
      </el-select>
    </div>
    <template #footer>
      <el-button size="small" @click="importVisible = false">取消</el-button>
      <el-button size="small" type="primary" :loading="importBusy" :disabled="!importId" @click="confirmImport">导入</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, inject, onMounted, reactive, ref } from "vue";
import { nodeSkeleton, nodeTools, useNode, z, type NodeHandle } from "@easyvideogen/nodes-scaffold/runtime";
import { IconPalette } from "@tabler/icons-vue";
import { ElButton, ElDialog, ElInput, ElMessage, ElMessageBox, ElOption, ElSelect, ElText } from "element-plus";
import { isWorkspaceConflict, workspaceConflictMessage } from "@easyvideogen/node-shared/workspaceConflict";

interface StylePreset {
  easyvideogenStyle?: boolean;
  id: string;
  name: string;
  prompt: string;
  negativePrompt?: string;
  avoid?: string[];
  palette?: string[];
  createdAt?: number;
  updatedAt?: number;
}

defineOptions({
  inheritAttrs: false,
  icon: IconPalette,
  handles: [{ id: "style", type: "source", dataType: "STRING", label: "风格" }] satisfies NodeHandle[],
});

const { node, nodeProps, outputs, files } = useNode({
  label: "风格预设",
  outputs: {
    style: { dataType: "STRING", value: "" },
  },
});

const data = computed(() => node.data as typeof node.data & { styleId?: string });
const styleId = computed({
  get: () => data.value.styleId ?? "",
  set: value => (data.value.styleId = value || undefined),
});

const styles = ref<{ id: string; name: string; preset: StylePreset }[]>([]);
const selected = computed(() => styles.value.find(item => item.id === styleId.value)?.preset ?? null);

const styleText = computed(() => {
  if (!selected.value) return "";
  return renderStyle(selected.value);
});

async function loadStyles() {
  const workspaceFiles = files.getWorkspaceFiles();
  const list: { id: string; name: string; preset: StylePreset }[] = [];
  try {
    const { entries } = await workspaceFiles.list("assets/styles");
    for (const entry of entries) {
      if (entry.type !== "file" || !entry.name.endsWith(".json")) continue;
      try {
        const preset = await workspaceFiles.readJson<StylePreset>(`assets/styles/${entry.name}`);
        list.push({ id: entry.name.replace(/\.json$/, ""), name: preset.name ?? entry.name, preset });
      } catch {
        // ACT：跳过损坏的预设文件，不影响其余预设加载。
      }
    }
  } catch {
    // ACT：目录尚不存在视为无预设。
  }
  list.sort((a, b) => a.name.localeCompare(b.name, "zh"));
  styles.value = list;
  if (list.length > 0 && !list.some(item => item.id === styleId.value)) {
    styleId.value = list[0]!.id;
  }
  applySelected();
}

function applySelected() {
  outputs.value.style.value = styleText.value;
}

function renderStyle(preset: StylePreset): string {
  const lines: string[] = [];
  if (preset.prompt) lines.push(preset.prompt);
  if (preset.palette?.length) lines.push(`色调：${preset.palette.join("、")}`);
  const avoid = [...(preset.avoid ?? [])];
  if (preset.negativePrompt) avoid.push(preset.negativePrompt);
  if (avoid.length > 0) lines.push(`避免：${avoid.join("、")}`);
  return lines.join("\n");
}

const dialogVisible = ref(false);
const emptyForm = () => ({ id: "", name: "", prompt: "", paletteText: "", avoidText: "", negativePrompt: "" });
const form = reactive(emptyForm());
const existingCreatedAt = ref<number | undefined>(undefined);

function openCreate() {
  Object.assign(form, emptyForm());
  form.id = crypto.randomUUID();
  existingCreatedAt.value = undefined;
  dialogVisible.value = true;
}

function openEdit() {
  if (!selected.value) return;
  const preset = selected.value;
  form.id = styleId.value;
  form.name = preset.name;
  form.prompt = preset.prompt;
  form.paletteText = (preset.palette ?? []).join(", ");
  form.avoidText = (preset.avoid ?? []).join(", ");
  form.negativePrompt = preset.negativePrompt ?? "";
  existingCreatedAt.value = preset.createdAt;
  dialogVisible.value = true;
}

async function ensureDirectories(path: string) {
  // ACT：宿主 mkdir 不递归且父目录必须存在，逐级创建并忽略已存在。
  const segments = path.split("/");
  for (let index = 0; index < segments.length; index++) {
    try {
      await files.getWorkspaceFiles().mkdir(segments.slice(0, index + 1).join("/"));
    } catch (error) {
      if ((error as { response?: { data?: { data?: { code?: string } } } }).response?.data?.data?.code !== "EEXIST") throw error;
    }
  }
}

type ConflictWorkspaceFiles = ReturnType<typeof files.getWorkspaceFiles> & {
  hash(paths: string[]): Promise<Record<string, string>>;
  writeJsonSnapshot(path: string, data: unknown, expectedRevision: string): Promise<string>;
};

async function retryConflictingJson(workspaceFiles: ConflictWorkspaceFiles, path: string, data: unknown) {
  while (true) {
    try {
      await ElMessageBox.confirm(workspaceConflictMessage, workspaceConflictMessage, {
        confirmButtonText: "覆盖保存",
        cancelButtonText: "取消",
        type: "warning",
      });
    } catch {
      return false;
    }

    let revision: string;
    try {
      revision = (await workspaceFiles.hash([path]))[path]!;
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status !== 404) throw error;
      try {
        await workspaceFiles.writeJsonSnapshot(path, data, "");
        return true;
      } catch (retryError) {
        if (!isWorkspaceConflict(retryError)) throw retryError;
        continue;
      }
    }

    try {
      await workspaceFiles.writeJsonSnapshot(path, data, revision);
      return true;
    } catch (error) {
      if (!isWorkspaceConflict(error)) throw error;
    }
  }
}

async function save() {
  const now = Date.now();
  const preset: StylePreset = {
    easyvideogenStyle: true,
    id: form.id,
    name: form.name,
    prompt: form.prompt,
    negativePrompt: form.negativePrompt || undefined,
    avoid: form.avoidText ? form.avoidText.split(/[,，]/).map(item => item.trim()).filter(Boolean) : undefined,
    palette: form.paletteText ? form.paletteText.split(/[,，]/).map(item => item.trim()).filter(Boolean) : undefined,
    createdAt: existingCreatedAt.value ?? now,
    updatedAt: now,
  };
  try {
    const workspaceFiles = files.getWorkspaceFiles();
    await ensureDirectories("assets/styles");
    const presetPath = `assets/styles/${form.id}.json`;
    try {
      await workspaceFiles.writeJson(presetPath, preset);
    } catch (error) {
      if (!isWorkspaceConflict(error)) throw error;
      if (!await retryConflictingJson(workspaceFiles as ConflictWorkspaceFiles, presetPath, preset)) return;
    }
    dialogVisible.value = false;
    styleId.value = form.id;
    await loadStyles();
    ElMessage.success("风格预设已保存");
  } catch (error) {
    ElMessage.error((error as { response?: { data?: { message?: string } } }).response?.data?.message ?? "保存风格预设失败");
  }
}

async function removeSelected() {
  if (!selected.value) return;
  try {
    await ElMessageBox.confirm(`确定删除风格预设「${selected.value.name}」？`, "删除风格预设", { type: "warning" });
  } catch {
    return;
  }
  try {
    await files.getWorkspaceFiles().remove(`assets/styles/${styleId.value}.json`, false);
    styleId.value = "";
    await loadStyles();
    ElMessage.success("风格预设已删除");
  } catch (error) {
    ElMessage.error((error as { response?: { data?: { message?: string } } }).response?.data?.message ?? "删除风格预设失败");
  }
}

const getDirectory = inject<(() => string) | undefined>("workspaceDirectory", undefined);
type LibraryEntry = { id: string; name: string };
const importVisible = ref(false);
const importItems = ref<LibraryEntry[]>([]);
const importId = ref("");
const importBusy = ref(false);

async function libraryRequest<T>(endpoint: string, method: "GET" | "POST" | "DELETE", body?: unknown): Promise<T> {
  const response = await fetch(`/api/library/${endpoint}`, {
    method,
    headers: { "content-type": "application/json", "x-easyvideogen-workspace": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null) as { data?: T; message?: string } | null;
  if (!response.ok) throw new Error(payload?.message ?? "全局库请求失败");
  return payload?.data as T;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "操作失败";
}

async function publishToLibrary() {
  const preset = selected.value;
  if (!preset) return;
  let name: string;
  try {
    const result = await ElMessageBox.prompt(`将风格预设「${preset.name}」复制发布到全局库`, "发布到全局库", {
      inputValue: preset.name,
      inputValidator: (value: string) => Boolean(value?.trim()) || "请输入名称",
      confirmButtonText: "发布",
      cancelButtonText: "取消",
    });
    name = result.value.trim();
  } catch {
    return;
  }
  try {
    await libraryRequest("publishFromNode", "POST", {
      kind: "stylePreset",
      name,
      payload: {
        name: preset.name,
        prompt: preset.prompt,
        negativePrompt: preset.negativePrompt,
        avoid: preset.avoid,
        palette: preset.palette,
      },
    });
    ElMessage.success("已发布到全局库");
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function openImport() {
  try {
    importItems.value = await libraryRequest<LibraryEntry[]>("list?kind=stylePreset", "GET");
    if (importItems.value.length === 0) {
      ElMessage.info("全局库还没有风格预设");
      return;
    }
    importId.value = importItems.value[0]!.id;
    importVisible.value = true;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function confirmImport() {
  const directory = getDirectory?.();
  if (!directory || !importId.value) return;
  importBusy.value = true;
  try {
    const imported = await libraryRequest<{ id: string; name: string }>("importToWorkspace", "POST", { id: importId.value, directory });
    importVisible.value = false;
    styleId.value = imported.id;
    await loadStyles();
    ElMessage.success(`已导入风格预设「${imported.name}」`);
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    importBusy.value = false;
  }
}

function getConfig() {
  const preset = selected.value;
  return {
    styleId: styleId.value,
    name: preset?.name ?? "",
    prompt: preset?.prompt ?? "",
    palette: preset?.palette ?? [],
    avoid: preset?.avoid ?? [],
    negativePrompt: preset?.negativePrompt ?? "",
    styles: styles.value.map(item => ({ id: item.id, name: item.name })),
  };
}

nodeTools.register({
  name: "getConfig",
  description: "读取此风格预设节点当前选择的预设、名称、风格描述、调色板、避免项与负面词，以及工作区可选预设列表",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    return getConfig();
  },
});

nodeTools.register({
  name: "setConfig",
  description: "修改此风格预设节点的预设选择，或所选预设的名称、风格描述、调色板、避免项与负面词；仅传需要修改的字段，预设内容同步保存到工作区",
  parameters: z.strictObject({
    styleId: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    prompt: z.string().optional(),
    palette: z.array(z.string().min(1)).optional(),
    avoid: z.array(z.string().min(1)).optional(),
    negativePrompt: z.string().optional(),
  }),
  async execute(args, { signal }) {
    signal?.throwIfAborted();
    const targetId = args.styleId ?? styleId.value;
    const target = styles.value.find(item => item.id === targetId);
    if (!target) throw new Error(args.styleId ? `找不到风格预设：${args.styleId}` : "请先选择风格预设");
    const changed = args.name !== undefined || args.prompt !== undefined || args.palette !== undefined || args.avoid !== undefined || args.negativePrompt !== undefined;
    if (changed) {
      if (dialogVisible.value) throw new Error("预设编辑窗口已打开，请先关闭后再修改");
      const next: StylePreset = {
        ...target.preset,
        name: args.name ?? target.preset.name,
        prompt: args.prompt ?? target.preset.prompt,
        palette: args.palette === undefined ? target.preset.palette : args.palette.length ? args.palette : undefined,
        avoid: args.avoid === undefined ? target.preset.avoid : args.avoid.length ? args.avoid : undefined,
        negativePrompt: args.negativePrompt === undefined ? target.preset.negativePrompt : args.negativePrompt || undefined,
        updatedAt: Date.now(),
      };
      await files.getWorkspaceFiles().writeJson(`assets/styles/${targetId}.json`, next);
    }
    if (args.styleId !== undefined) styleId.value = args.styleId;
    if (changed) await loadStyles();
    else applySelected();
    return getConfig();
  },
});

onMounted(() => loadStyles());
</script>

<style scoped>
.content {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 200px;
  max-width: 280px;
}
.name {
  font-weight: 600;
  font-size: 13px;
}
.stylePreview {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 96px;
  overflow: hidden;
}
.palette {
  display: flex;
  gap: 4px;
}
.swatch {
  width: 14px;
  height: 14px;
  border-radius: 3px;
  border: 1px solid var(--el-border-color);
}
.panel,
.form {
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
  width: 48px;
  flex-shrink: 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
</style>
