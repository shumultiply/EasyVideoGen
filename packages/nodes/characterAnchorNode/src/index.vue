<template>
  <nodeSkeleton v-bind="nodeProps" v-model:bottomVisible="node.selected" :topVisible="node.selected">
    <div class="content">
      <template v-if="selected">
        <div class="name">{{ selected.name }}</div>
        <el-image
          v-if="viewImageUrl"
          class="viewImage nodrag nopan"
          :src="viewImageUrl"
          :previewSrcList="[viewImageUrl]"
          previewTeleported
          fit="contain"
          :alt="`${selected.name} ${viewLabel}视图`"
          @click.stop />
        <div v-else-if="previewFailed" class="viewImage viewImageFailed">图片预览失败</div>
        <div class="anchorPreview">{{ anchorText || "（身份锚点为空，请点击编辑补全）" }}</div>
        <div class="viewLine">视图：{{ viewLabel }}<template v-if="!viewImage">（未上传）</template></div>
      </template>
      <el-text v-else type="info" size="small">未选择角色</el-text>
    </div>
    <template #bottom>
      <div class="panel">
        <div class="row">
          <el-select v-model="characterId" placeholder="选择角色" size="small" class="grow" @change="applySelected">
            <el-option v-for="item in characters" :key="item.id" :label="item.name" :value="item.id" />
          </el-select>
          <el-select v-model="view" size="small" class="viewSelect" @change="applySelected">
            <el-option label="正面" value="front" />
            <el-option label="侧面" value="side" />
            <el-option label="背面" value="back" />
          </el-select>
        </div>
        <div class="row">
          <el-button size="small" @click="openCreate">新建角色</el-button>
          <el-button size="small" :disabled="!selected" @click="openEdit">编辑</el-button>
          <el-button size="small" type="warning" plain :disabled="!selected" @click="removeSelected">删除</el-button>
        </div>
        <div class="row">
          <el-button size="small" :disabled="!selected" @click="publishToLibrary">发布到全局库</el-button>
          <el-button size="small" @click="openImport">从全局库导入</el-button>
        </div>
      </div>
    </template>
  </nodeSkeleton>
  <el-dialog v-model="dialogVisible" :title="form.id ? '编辑角色' : '新建角色'" width="560px" appendToBody destroyOnClose>
    <div class="form">
      <div class="row">
        <span class="label">名称</span>
        <el-input v-model="form.name" placeholder="角色名称" size="small" class="grow" />
      </div>
      <div v-for="viewKey in viewKeys" :key="viewKey" class="row">
        <span class="label">{{ viewNames[viewKey] }}图</span>
        <el-upload :autoUpload="false" :showFileList="false" accept="image/*" :onChange="(file: UploadFile) => (uploads[viewKey] = file.raw ?? null)">
          <el-button size="small">选择图片</el-button>
        </el-upload>
        <el-text size="small" type="info" class="fileName">{{ uploadName(viewKey) }}</el-text>
      </div>
      <div class="row">
        <span class="label">脸型</span>
        <el-input v-model="form.anchor.faceShape" size="small" class="grow" placeholder="如：鹅蛋脸，下颌线柔和" />
      </div>
      <div class="row">
        <span class="label">五官</span>
        <el-input v-model="form.anchor.features" size="small" class="grow" placeholder="如：丹凤眼，高鼻梁，薄唇" />
      </div>
      <div class="row">
        <span class="label">疤痣</span>
        <el-input v-model="form.anchor.marks" size="small" class="grow" placeholder="如：左眉尾有一颗小痣" />
      </div>
      <div class="row">
        <span class="label">肤色</span>
        <el-input v-model="form.anchor.colorsText" size="small" class="grow" placeholder="十六进制色值，逗号分隔，如 #F2C9A4" />
      </div>
      <div class="row">
        <span class="label">肤质</span>
        <el-input v-model="form.anchor.skin" size="small" class="grow" placeholder="如：冷白皮，细腻哑光" />
      </div>
      <div class="row">
        <span class="label">发型</span>
        <el-input v-model="form.anchor.hair" size="small" class="grow" placeholder="如：黑色齐肩直发，空气刘海" />
      </div>
      <div class="row">
        <span class="label">描述</span>
        <el-input v-model="form.prompt" type="textarea" :rows="2" class="grow" placeholder="补充提示词（可选）" />
      </div>
      <div class="row">
        <span class="label">负面词</span>
        <el-input v-model="form.negativePrompt" type="textarea" :rows="2" class="grow" placeholder="不希望出现的特征（可选）" />
      </div>
    </div>
    <template #footer>
      <el-button size="small" @click="dialogVisible = false">取消</el-button>
      <el-button size="small" type="primary" :disabled="!form.name" @click="save">保存</el-button>
    </template>
  </el-dialog>
  <el-dialog v-model="importVisible" title="从全局库导入角色锚点" width="480px" appendToBody destroyOnClose>
    <div class="form">
      <el-text size="small" type="info">导入为当前工程的独立副本，之后修改全局库不会影响已导入角色。</el-text>
      <el-select v-model="importId" placeholder="选择全局库角色" size="small" style="width: 100%">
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
import { computed, inject, onMounted, reactive, ref, watch } from "vue";
import { nodeSkeleton, nodeTools, useNode, useNodeVersions, z, type NodeHandle, type NodeMediaValue } from "@easyvideogen/nodes-scaffold/runtime";
import { IconUser } from "@tabler/icons-vue";
import { ElButton, ElDialog, ElImage, ElInput, ElMessage, ElMessageBox, ElOption, ElSelect, ElText, ElUpload, type UploadFile } from "element-plus";
import { isWorkspaceConflict, workspaceConflictMessage } from "@easyvideogen/node-shared/workspaceConflict";
import { userFacingErrorMessage } from "@easyvideogen/node-shared/nodeErrorAdvice";

interface CharacterAnchor {
  faceShape?: string;
  features?: string;
  marks?: string;
  colors?: string[];
  skin?: string;
  hair?: string;
}

interface Character {
  easyvideogenCharacter?: boolean;
  id: string;
  name: string;
  anchor?: CharacterAnchor;
  prompt?: string;
  negativePrompt?: string;
  references?: { front?: string; side?: string; back?: string };
  createdAt?: number;
  updatedAt?: number;
}

type ViewKey = "front" | "side" | "back";

defineOptions({
  inheritAttrs: false,
  icon: IconUser,
  handles: [
    { id: "image", type: "source", dataType: "IMAGE", label: "视图" },
    { id: "anchor", type: "source", dataType: "STRING", label: "锚点" },
  ] satisfies NodeHandle[],
});

const viewKeys: ViewKey[] = ["front", "side", "back"];
const viewNames: Record<ViewKey, string> = { front: "正面", side: "侧面", back: "背面" };

const { node, nodeProps, outputs, files } = useNode<{
  // ACT：无视图图时 image 输出缺省（undefined），下游按未就绪处理；空 url 哨兵通不过 isNodeOutput 校验，下游读取会抛错。
  image: { dataType: "IMAGE"; value: NodeMediaValue } | undefined;
  anchor: { dataType: "STRING"; value: string };
}>({
  label: "角色锚点",
  outputs: {
    image: undefined,
    anchor: { dataType: "STRING", value: "" },
  },
});

// ACT: 角色视图图登记为节点版本，关键帧与视频的 provenance 才能记录实际引用的资产版本；
// 版本按「图片路径 + 角色 updatedAt」复用，切换正/侧/背视图不重复堆积版本。
const { entries, activeEntry, applyVersion, acceptVersion } = useNodeVersions(outputs, "image", "IMAGE");

const data = computed(() => node.data as typeof node.data & { characterId?: string; view?: ViewKey });
const characterId = computed({
  get: () => data.value.characterId ?? "",
  set: value => (data.value.characterId = value || undefined),
});
const view = computed({
  get: () => data.value.view ?? "front",
  set: value => (data.value.view = value),
});

const characters = ref<{ id: string; name: string; character: Character }[]>([]);
const selected = computed(() => characters.value.find(item => item.id === characterId.value)?.character ?? null);
const viewLabel = computed(() => viewNames[view.value]);
const viewImage = computed(() => selected.value?.references?.[view.value]);
const previewImage = computed(() => {
  const path = viewImage.value;
  return path ? { url: path, mimeType: mimeTypeOf(path) } : undefined;
});
const previewFailed = ref(false);
watch(previewImage, () => { previewFailed.value = false; });
const viewImageUrl = files.useFileUrl(previewImage, () => { previewFailed.value = true; });

const anchorText = computed(() => {
  if (!selected.value) return "";
  return renderAnchor(selected.value);
});

type AppliedView = { version: number; created: boolean };

function applyViewVersion(character: Character, viewKey: ViewKey, path: string): AppliedView {
  const value = { url: path, mimeType: mimeTypeOf(path) };
  const updatedAt = character.updatedAt;
  // ACT: 同一角色图与同一资产更新时间复用既有版本；切换视图或在多个镜头间来回引用都不新增版本。
  const existing = [...entries.value].reverse().find(entry =>
    entry.media.url === path && (entry.params?.characterUpdatedAt as number | undefined) === updatedAt);
  if (existing) {
    if (activeEntry.value?.version !== existing.version) acceptVersion(existing.version);
    else {
      const image = outputs.value.image;
      if (image) image.value = value;
      else outputs.value.image = { dataType: "IMAGE", value };
    }
    return { version: existing.version, created: false };
  }
  // ACT: 新增版本只记录角色节点真实输出与资产更新时间；id/version 留在节点元数据，不进入供应商 Prompt。
  const entry = applyVersion(value, "import", "active", {
    params: { characterId: character.id, view: viewKey, characterUpdatedAt: updatedAt },
  });
  if (!entry) throw new Error("角色视图版本创建失败");
  return { version: entry.version, created: true };
}

let charactersLoadId = 0;
let charactersLoading: Promise<void> | undefined;

async function loadCharactersInner(keepSelection = true): Promise<void> {
  const loadId = ++charactersLoadId;
  const previous = new Map(characters.value.map(item => [item.id, item]));
  const workspaceFiles = files.getWorkspaceFiles();
  let entries: Awaited<ReturnType<typeof workspaceFiles.list>>["entries"];
  try {
    ({ entries } = await workspaceFiles.list("assets/characters"));
  } catch {
    // ACT：目录暂时不可读时保留已加载角色；不能把绑定误判为未选择并清空输出。
    return;
  }
  const list: { id: string; name: string; character: Character }[] = [];
  for (const entry of entries) {
    if (entry.type !== "directory") continue;
    try {
      const character = await workspaceFiles.readJson<Character>(`assets/characters/${entry.name}/character.json`);
      list.push({ id: entry.name, name: character.name ?? entry.name, character });
    } catch {
      // ACT：单个角色文件暂时不可读时保留上次已加载的内容，等文件恢复后绑定与输出仍然有效。
      const cached = previous.get(entry.name);
      if (cached) list.push(cached);
    }
  }
  if (loadId !== charactersLoadId) return;
  list.sort((a, b) => a.name.localeCompare(b.name, "zh"));
  characters.value = list;
  if (!keepSelection) characterId.value = "";
}

// ACT: 挂载/刷新角色列表只是读取，不自动选第一人，也不应用视图版本或改写节点输出。
function loadCharacters(keepSelection = true): Promise<void> {
  const task = loadCharactersInner(keepSelection);
  charactersLoading = task;
  const clear = () => { if (charactersLoading === task) charactersLoading = undefined; };
  void task.then(clear, clear);
  return task;
}

/** 等待正在读取的列表，必要时按角色 id 直接读取，支持列表返回前立即绑定指定角色。 */
async function findCharacter(targetId: string) {
  let target = characters.value.find(item => item.id === targetId);
  if (target) return target;
  if (charactersLoading) {
    await charactersLoading.catch(() => undefined);
    target = characters.value.find(item => item.id === targetId);
    if (target) return target;
  }
  try {
    const character = await files.getWorkspaceFiles().readJson<Character>(`assets/characters/${targetId}/character.json`);
    const list = [...characters.value.filter(item => item.id !== targetId), { id: targetId, name: character.name ?? targetId, character }];
    list.sort((a, b) => a.name.localeCompare(b.name, "zh"));
    characters.value = list;
    return list.find(item => item.id === targetId);
  } catch {
    return undefined;
  }
}

function applySelected(): AppliedView | undefined {
  // ACT: 已绑定角色但暂时不可读时保持原绑定与输出，不能按“未选择”清空。
  if (characterId.value && !selected.value) return undefined;
  const anchor = outputs.value.anchor;
  if (anchor) anchor.value = anchorText.value;
  // ACT: 仅在标题仍是默认“角色锚点”时同步角色名；用户自定义 label 不覆盖。
  const currentLabel = typeof node.data.label === "string" ? node.data.label.trim() : "";
  const characterName = selected.value?.name?.trim();
  if (characterName && (!currentLabel || currentLabel === "角色锚点" || currentLabel === "角色")) node.data.label = characterName;
  const path = viewImage.value;
  if (!path) {
    outputs.value.image = undefined;
    return undefined;
  }
  const character = selected.value;
  return character ? applyViewVersion(character, view.value, path) : undefined;
}

function renderAnchor(character: Character): string {
  const anchor = character.anchor ?? {};
  const parts: string[] = [];
  if (anchor.faceShape) parts.push(`脸型：${anchor.faceShape}`);
  if (anchor.features) parts.push(`五官：${anchor.features}`);
  if (anchor.marks) parts.push(`疤痣：${anchor.marks}`);
  if (anchor.colors?.length) parts.push(`肤色色值：${anchor.colors.join("、")}`);
  if (anchor.skin) parts.push(`肤质：${anchor.skin}`);
  if (anchor.hair) parts.push(`发型：${anchor.hair}`);
  const lines: string[] = [];
  if (parts.length > 0) {
    lines.push(`角色「${character.name}」身份锚点：${parts.join("；")}。`);
    lines.push("以上特征必须保持完全一致；不要描述服装、饰品等易变外观，服装由场景与分镜决定。");
  }
  if (character.prompt) lines.push(character.prompt);
  if (character.negativePrompt) lines.push(`避免：${character.negativePrompt}`);
  return lines.join("\n");
}

function mimeTypeOf(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
  return map[ext] ?? "image/png";
}

const dialogVisible = ref(false);
const emptyForm = () => ({
  id: "",
  name: "",
  anchor: { faceShape: "", features: "", marks: "", colorsText: "", skin: "", hair: "" },
  prompt: "",
  negativePrompt: "",
});
const form = reactive(emptyForm());
const uploads = reactive<Record<ViewKey, File | null>>({ front: null, side: null, back: null });
const existingReferences = ref<Character["references"]>({});
const existingCreatedAt = ref<number | undefined>(undefined);

function uploadName(viewKey: ViewKey): string {
  const pending = uploads[viewKey];
  if (pending) return pending.name;
  const existing = existingReferences.value?.[viewKey];
  return existing ? existing.split("/").pop() ?? existing : "未上传";
}

function resetUploads() {
  uploads.front = null;
  uploads.side = null;
  uploads.back = null;
}

function openCreate() {
  Object.assign(form, emptyForm());
  form.id = crypto.randomUUID();
  existingReferences.value = {};
  existingCreatedAt.value = undefined;
  resetUploads();
  dialogVisible.value = true;
}

function openEdit() {
  if (!selected.value) return;
  const character = selected.value;
  form.id = characterId.value;
  form.name = character.name;
  form.anchor.faceShape = character.anchor?.faceShape ?? "";
  form.anchor.features = character.anchor?.features ?? "";
  form.anchor.marks = character.anchor?.marks ?? "";
  form.anchor.colorsText = (character.anchor?.colors ?? []).join(", ");
  form.anchor.skin = character.anchor?.skin ?? "";
  form.anchor.hair = character.anchor?.hair ?? "";
  form.prompt = character.prompt ?? "";
  form.negativePrompt = character.negativePrompt ?? "";
  existingReferences.value = character.references ?? {};
  existingCreatedAt.value = character.createdAt;
  resetUploads();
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

async function writeCharacterJson(character: Character) {
  const workspaceFiles = files.getWorkspaceFiles() as ConflictWorkspaceFiles;
  const characterPath = `assets/characters/${character.id}/character.json`;
  try {
    await workspaceFiles.writeJson(characterPath, character);
  } catch (error) {
    if (!isWorkspaceConflict(error)) throw error;
    if (!await retryConflictingJson(workspaceFiles, characterPath, character)) throw new Error("已取消覆盖角色文件");
  }
}

async function save() {
  const workspaceFiles = files.getWorkspaceFiles();
  const id = form.id;
  const base = `assets/characters/${id}`;
  const writtenPaths: string[] = [];
  const previousReferences = { ...existingReferences.value };
  let committed = false;
  try {
    await ensureDirectories(base);
    const references: NonNullable<Character["references"]> = { ...previousReferences };
    for (const viewKey of viewKeys) {
      const pending = uploads[viewKey];
      if (!pending) continue;
      const ext = pending.name.split(".").pop()?.toLowerCase() ?? "png";
      // ACT: 新图先写版本化路径，不覆盖正式锚点；全部视图和 character.json 提交后才清理旧图。
      const path = `${base}/${viewKey}-${crypto.randomUUID()}.${ext}`;
      await workspaceFiles.write(path, pending, false);
      writtenPaths.push(path);
      references[viewKey] = path;
    }
    const now = Date.now();
    const character: Character = {
      easyvideogenCharacter: true,
      id,
      name: form.name,
      anchor: {
        faceShape: form.anchor.faceShape || undefined,
        features: form.anchor.features || undefined,
        marks: form.anchor.marks || undefined,
        colors: form.anchor.colorsText ? form.anchor.colorsText.split(/[,，]/).map(item => item.trim()).filter(Boolean) : undefined,
        skin: form.anchor.skin || undefined,
        hair: form.anchor.hair || undefined,
      },
      prompt: form.prompt || undefined,
      negativePrompt: form.negativePrompt || undefined,
      references,
      createdAt: existingCreatedAt.value ?? now,
      updatedAt: now,
    };
    await writeCharacterJson(character);
    committed = true;
    const activePaths = new Set(Object.values(references).filter((path): path is string => Boolean(path)));
    for (const previous of Object.values(previousReferences)) {
      if (!previous || activePaths.has(previous)) continue;
      try { await workspaceFiles.remove(previous); }
      catch (error) { console.warn("[characterAnchor] 清理被替换的角色视图失败", previous, error); }
    }
    dialogVisible.value = false;
    characterId.value = id;
    await loadCharacters();
    applySelected();
    ElMessage.success("角色已保存");
  } catch (error) {
    if (!committed) {
      for (const path of writtenPaths) {
        try { await workspaceFiles.remove(path); }
        catch { /* ACT: 未提交的新文件清理失败不影响旧锚点与元数据保持原样。 */ }
      }
    }
    ElMessage.warning(userFacingErrorMessage(error, "保存角色失败"));
  }
}

async function removeSelected() {
  if (!selected.value) return;
  try {
    await ElMessageBox.confirm(`确定删除角色「${selected.value.name}」？其参考图会一并删除。`, "删除角色", { type: "warning" });
  } catch {
    return;
  }
  try {
    await files.getWorkspaceFiles().remove(`assets/characters/${characterId.value}`, true);
    characterId.value = "";
    await loadCharacters();
    applySelected();
    ElMessage.success("角色已删除");
  } catch (error) {
    ElMessage.warning(userFacingErrorMessage(error, "删除角色失败"));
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
  return userFacingErrorMessage(error, "操作失败");
}

async function publishToLibrary() {
  const character = selected.value;
  if (!character) return;
  let name: string;
  try {
    const result = await ElMessageBox.prompt(`将角色「${character.name}」复制发布到全局库`, "发布到全局库", {
      inputValue: character.name,
      inputValidator: (value: string) => Boolean(value?.trim()) || "请输入名称",
      confirmButtonText: "发布",
      cancelButtonText: "取消",
    });
    name = result.value.trim();
  } catch {
    return;
  }
  const directory = getDirectory?.();
  if (!directory) {
    ElMessage.warning("请先选择工作目录");
    return;
  }
  try {
    await libraryRequest("publishFromNode", "POST", {
      kind: "characterAnchor",
      name,
      directory,
      payload: {
        name: character.name,
        anchor: character.anchor ?? {},
        prompt: character.prompt,
        negativePrompt: character.negativePrompt,
        references: character.references,
      },
    });
    ElMessage.success("已发布到全局库");
  } catch (error) {
    ElMessage.warning(errorMessage(error));
  }
}

async function openImport() {
  try {
    importItems.value = await libraryRequest<LibraryEntry[]>("list?kind=characterAnchor", "GET");
    if (importItems.value.length === 0) {
      ElMessage.info("全局库还没有角色锚点");
      return;
    }
    importId.value = importItems.value[0]!.id;
    importVisible.value = true;
  } catch (error) {
    ElMessage.warning(errorMessage(error));
  }
}

async function confirmImport() {
  const directory = getDirectory?.();
  if (!directory || !importId.value) return;
  importBusy.value = true;
  try {
    const imported = await libraryRequest<{ id: string; name: string }>("importToWorkspace", "POST", { id: importId.value, directory });
    importVisible.value = false;
    characterId.value = imported.id;
    await loadCharacters();
    applySelected();
    ElMessage.success(`已导入角色「${imported.name}」`);
  } catch (error) {
    ElMessage.warning(errorMessage(error));
  } finally {
    importBusy.value = false;
  }
}

function getConfig() {
  const character = selected.value;
  return {
    characterId: characterId.value,
    view: view.value,
    name: character?.name ?? "",
    anchor: {
      faceShape: character?.anchor?.faceShape ?? "",
      features: character?.anchor?.features ?? "",
      marks: character?.anchor?.marks ?? "",
      colors: character?.anchor?.colors ?? [],
      skin: character?.anchor?.skin ?? "",
      hair: character?.anchor?.hair ?? "",
    },
    prompt: character?.prompt ?? "",
    negativePrompt: character?.negativePrompt ?? "",
    characters: characters.value.map(item => ({ id: item.id, name: item.name })),
  };
}

function mergeText(value: string | undefined, fallback?: string) {
  return value === undefined ? fallback : value || undefined;
}

nodeTools.register({
  name: "getConfig",
  description: "读取此角色锚点节点当前选择的角色与视图、角色的名称、身份锚点字段、提示词和负面词，以及工作区可选角色列表",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    return getConfig();
  },
});

nodeTools.register({
  name: "setConfig",
  description: "修改此角色锚点节点的角色选择、视图，或所选角色的名称、身份锚点字段、提示词与负面词；仅传需要修改的字段，角色内容同步保存到工作区",
  parameters: z.strictObject({
    characterId: z.string().min(1).optional(),
    view: z.enum(["front", "side", "back"]).optional(),
    name: z.string().min(1).optional(),
    anchor: z.strictObject({
      faceShape: z.string().optional(),
      features: z.string().optional(),
      marks: z.string().optional(),
      colors: z.array(z.string().min(1)).optional(),
      skin: z.string().optional(),
      hair: z.string().optional(),
    }).optional(),
    prompt: z.string().optional(),
    negativePrompt: z.string().optional(),
  }),
  async execute(args, { signal }) {
    signal?.throwIfAborted();
    const targetId = args.characterId ?? characterId.value;
    if (!targetId) throw new Error("请先选择角色");
    const target = await findCharacter(targetId);
    if (!target) throw new Error(args.characterId ? `找不到角色：${args.characterId}` : "请先选择角色");
    const changed = args.name !== undefined || args.anchor !== undefined || args.prompt !== undefined || args.negativePrompt !== undefined;
    if (changed) {
      if (dialogVisible.value) throw new Error("角色编辑窗口已打开，请先关闭后再修改");
      const character = target.character;
      const anchor = args.anchor ? {
        faceShape: mergeText(args.anchor.faceShape, character.anchor?.faceShape),
        features: mergeText(args.anchor.features, character.anchor?.features),
        marks: mergeText(args.anchor.marks, character.anchor?.marks),
        colors: args.anchor.colors ?? character.anchor?.colors,
        skin: mergeText(args.anchor.skin, character.anchor?.skin),
        hair: mergeText(args.anchor.hair, character.anchor?.hair),
      } : character.anchor;
      const next: Character = {
        ...character,
        name: args.name ?? character.name,
        anchor,
        prompt: mergeText(args.prompt, character.prompt),
        negativePrompt: mergeText(args.negativePrompt, character.negativePrompt),
        updatedAt: Date.now(),
      };
      await writeCharacterJson(next);
    }
    if (args.characterId !== undefined) characterId.value = args.characterId;
    if (args.view !== undefined) view.value = args.view;
    if (changed) await loadCharacters();
    applySelected();
    return getConfig();
  },
});

const characterAnchorInput = z.strictObject({
  faceShape: z.string().optional(),
  features: z.string().optional(),
  marks: z.string().optional(),
  colors: z.array(z.string().min(1)).optional(),
  skin: z.string().optional(),
  hair: z.string().optional(),
});

nodeTools.register({
  name: "createCharacter",
  description: "新建一个角色并写入工作区角色库，复用面板新建/保存的同一份角色文件逻辑；创建后立即选中该角色。空项目先用它建立第一名角色，再用 generateImage purpose=characterMaster 生成母版；不要在 Agent 里手写角色 JSON",
  parameters: z.strictObject({
    name: z.string().trim().min(1).max(120),
    anchor: characterAnchorInput.optional(),
    prompt: z.string().optional(),
    negativePrompt: z.string().optional(),
  }),
  async execute(args, { signal }) {
    signal?.throwIfAborted();
    if (dialogVisible.value) throw new Error("角色编辑窗口已打开，请先关闭后再新建");
    const now = Date.now();
    const character: Character = {
      easyvideogenCharacter: true,
      id: crypto.randomUUID(),
      name: args.name,
      ...(args.anchor ? { anchor: { ...args.anchor } } : {}),
      ...(args.prompt ? { prompt: args.prompt } : {}),
      ...(args.negativePrompt ? { negativePrompt: args.negativePrompt } : {}),
      references: {},
      createdAt: now,
      updatedAt: now,
    };
    await ensureDirectories(`assets/characters/${character.id}`);
    await writeCharacterJson(character);
    characterId.value = character.id;
    await loadCharacters();
    applySelected();
    return { ...getConfig(), characterId: character.id };
  },
});

nodeTools.register({
  name: "adoptReference",
  description: "把一个工作区已有图片采用为当前角色的指定视图参考，并立即生成/切换到该视图的 active 锚点版本；只应在用户明确采用生成结果后调用，不复制或重写图片文件",
  parameters: z.strictObject({
    path: z.string().min(1).max(4096),
    view: z.enum(["front", "side", "back"]).optional(),
  }),
  async execute(args, { signal }) {
    signal?.throwIfAborted();
    const character = selected.value;
    if (!character) throw new Error("请先创建或选择角色");
    const content = await files.getWorkspaceFiles().read(args.path);
    if (!content.byteLength) throw new Error("参考图文件为空");
    const viewKey = args.view ?? view.value;
    const next: Character = {
      ...character,
      references: { ...character.references, [viewKey]: args.path },
      updatedAt: Date.now(),
    };
    await writeCharacterJson(next);
    view.value = viewKey;
    characterId.value = character.id;
    // ACT: 不能只写 character.json 后回读旧 active；必须复用版本链真正切到该视图的新版本。
    await loadCharacters();
    const applied = applySelected();
    if (!applied) throw new Error("角色参考已保存，但没有生成可用的视图 active 版本");
    return { ...getConfig(), activeVersion: applied.version, versionCreated: applied.created };
  },
});

onMounted(() => { void loadCharacters(); });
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
.anchorPreview {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 96px;
  overflow: hidden;
}
.viewLine {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.viewImage {
  display: block;
  width: 100%;
  height: 140px;
  overflow: hidden;
  border-radius: var(--el-border-radius-base, 8px);
  background: var(--el-fill-color-light);
  cursor: zoom-in;
}
.viewImageFailed {
  display: grid;
  place-items: center;
  height: 140px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  cursor: default;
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
.viewSelect {
  width: 84px;
}
.label {
  width: 48px;
  flex-shrink: 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.fileName {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 240px;
}
</style>
