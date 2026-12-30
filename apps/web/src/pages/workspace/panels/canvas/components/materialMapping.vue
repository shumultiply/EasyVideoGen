<template>
  <el-dialog :modelValue="true" class="materialMappingDialog" :title="translate('素材对应')" width="min(820px, 94vw)" appendToBody destroyOnClose @close="emit('close')">
    <div class="mappingIntro">
      <p>按剧本元素确认图片。分镜里已写入的引用作为主 Agent 推荐；没有可靠推荐的项目保持未绑定，不按上传顺序、文件名或数组下标猜图。</p>
      <el-alert v-if="storyboardErrors.length" class="autoAdoptedNotice" type="warning" :closable="false" showIcon title="分镜结构化数据无法读取" :description="storyboardErrors.join('；')" />
      <el-alert v-if="chatImageError" class="autoAdoptedNotice" type="warning" :closable="false" showIcon title="聊天附件读取失败" :description="chatImageError" />
      <el-alert v-if="missingAllReferences" class="autoAdoptedNotice" type="warning" :closable="false" showIcon title="分镜尚未写入素材引用" description="当前分镜没有任何 sceneRef、characterRefs 或 propRefs。无人值守模式下推荐/绑定尚未完成，不能据此宣称无人值守完成；请先用“生成推荐”写入真实引用，或人工按分镜绑定素材。" />
      <el-alert v-if="agentUnattended && rows.length && !unboundCount" class="autoAdoptedNotice" type="success" :closable="false" showIcon title="已自动采用推荐" description="无人值守模式：主 Agent 已把推荐图片写入分镜引用，生成会直接使用这些绑定；本面板只用于复核和人工调整。" />
      <el-alert v-if="agentUnattended && unboundCount" class="autoAdoptedNotice" type="warning" :closable="false" showIcon :title="`无人值守未完成：仍有 ${unboundCount} 个必需元素未绑定`" description="受影响镜头不会提交媒体生成；请补充图片后重新确认，不会按上传顺序或文件名自动猜图。" />
    </div>
    <div v-if="!rows.length" class="mappingEmpty">
      <p v-if="!hasImages">当前聊天和画布中还没有可用图片。</p>
      <p v-else-if="hasStoryboards">已有图片，但当前分镜还没有写入任何人物、场景或道具引用。</p>
      <p v-else>已有图片，但当前画布还没有可对应的分镜引用。</p>
      <el-button type="primary" :loading="requesting" @click="requestRecommendation">{{ translate("生成推荐") }}</el-button>
      <p class="mappingEmptyHint">{{ hasImages ? "先让主 Agent 生成分镜引用，或点击上方“生成推荐”；上传图片本身不会自动产生分镜引用。引用为空不是“已绑定”。" : "请先上传图片或把图片添加到画布，再让主 Agent 生成分镜引用；上传图片本身不会自动产生分镜引用。" }}</p>
    </div>
    <section v-for="group in groups" v-else :key="group.category" class="mappingGroup" :aria-label="group.label">
      <h3 class="groupTitle">{{ group.label }}<span class="groupCount">{{ group.rows.length }}</span></h3>
      <div v-for="row in group.rows" :key="row.key" class="mappingRow">
        <div class="mappingName">
          <span class="elementName" :title="row.name">{{ row.name }}</span>
          <el-tag v-if="!row.current" size="small" type="warning">{{ translate("未绑定") }}</el-tag>
          <el-tag v-else size="small" type="success">{{ translate("已绑定") }}</el-tag>
        </div>
        <div class="mappingThumb">
          <img v-if="selectedUrl(row)" :src="selectedUrl(row)" :alt="`${row.name} 当前图片`" @error="hideBrokenImage" />
          <icon-photo v-else :size="18" aria-hidden="true" />
        </div>
        <el-select
          v-model="selected[row.key]"
          class="mappingSelect"
          popperClass="materialMappingSelectPopper"
          placeholder="选择图片"
          filterable
          :disabled="!imageCandidates.length"
          :title="candidateOf(selected[row.key])?.label ?? ''">
          <el-option v-for="candidate in imageCandidates" :key="candidate.key" :label="candidate.label" :value="candidate.key">
            <div class="optionRow">
              <img v-if="previewOf(candidate.path)" class="optionThumb" :src="previewOf(candidate.path)" alt="" />
              <icon-photo v-else :size="14" aria-hidden="true" />
              <span class="optionLabel" :title="candidate.label">{{ candidate.label }}</span>
              <span v-if="candidate.source === 'chat'" class="optionSource">聊天附件</span>
            </div>
          </el-option>
        </el-select>
        <span class="mappingBinding" :title="row.current ? row.currentLabel : translate('当前：未绑定')">{{ row.current ? t`当前：${row.currentLabel}` : translate("当前：未绑定") }}</span>
      </div>
    </section>
    <template #footer>
      <div class="mappingFooter">
        <span class="mappingCount">{{ t`已选择 ${selectedCount} / ${rows.length} 项` }}</span>
        <div class="mappingActions">
          <el-button :disabled="!rows.length || applying" @click="adoptRecommendation">{{ translate("采用推荐") }}</el-button>
          <el-button type="primary" :loading="applying" :disabled="!rows.length" @click="confirmMapping">{{ translate("确认对应关系") }}</el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { ElMessage } from "element-plus";
import { IconPhoto } from "@tabler/icons-vue";
import { t, translate } from "@easyvideogen/i18n/vue";
import { agentUnattended, requestMaterialRecommendation } from "@/lib/agentControl";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { cleanResourceName, scriptElementLabel, uploadedResourceLabel } from "@easyvideogen/node-shared/resourceName";

type StoryboardPayload = { sceneRef?: unknown; characterRefs?: unknown; propRefs?: unknown };
type MappingNode = {
  id: string;
  type?: string;
  label?: unknown;
  data?: { label?: string; materialCategory?: unknown; easyvideogenStoryboard?: StoryboardPayload; textSnapshot?: unknown; outputs?: Record<string, { dataType?: string; value?: unknown }>; versions?: { state?: unknown; media?: { url?: unknown; mimeType?: unknown } }[] };
};
type Category = "character" | "scene" | "prop";
type ImageBinding = { path: string; mimeType: string; label: string };
type MappingRow = { key: string; elementNodeId: string; category: Category; name: string; variant?: string; current?: ImageBinding; currentLabel: string };
// ACT: path 始终是工作区相对路径，preview 只是加载后的展示地址；两者不能混用。
type ImageCandidate = { key: string; label: string; path: string; mimeType: string; source: "canvas" | "chat" };
export type MaterialMappingChange = {
  elementNodeId: string;
  category: Category;
  name: string;
  imagePath: string;
  mimeType: string;
  label: string;
};

const props = defineProps<{
  nodes: MappingNode[];
  directory: string;
  canvasId: string;
  apply: (changes: MaterialMappingChange[]) => Promise<void>;
}>();
const emit = defineEmits<{ close: [] }>();
const categoryLabels: Record<Category, string> = { character: "人物", scene: "场景", prop: "道具" };
const categoryPrefixes: Record<Category, "角色" | "场景" | "道具"> = { character: "角色", scene: "场景", prop: "道具" };
const selected = reactive<Record<string, string>>({});
const chatCandidates = ref<ImageCandidate[]>([]);
const chatImageError = ref("");
const applying = ref(false);
const requesting = ref(false);
// ACT: 预览地址按真实路径缓存，卸载时统一释放。
const previewUrls = reactive<Record<string, string>>({});
const previewHandles = new Map<string, { release: () => void }>();
const files = useWorkspaceFiles(props.directory);

function nodeLabel(node: MappingNode) {
  const label = node.data?.label ?? node.label;
  return typeof label === "string" && label.trim() ? label.trim() : node.id;
}

function storyboardTextOf(node: MappingNode) {
  if (typeof node.data?.textSnapshot === "string") return node.data.textSnapshot;
  for (const output of Object.values(node.data?.outputs ?? {})) {
    if (output?.dataType === "STRING" && typeof output.value === "string") return output.value;
  }
  return undefined;
}

// ACT: 新分镜以 data.easyvideogenStoryboard 为准；旧分镜只有正文结构化 JSON，读取时兼容恢复，JSON 损坏则明确报错。
function storyboardOf(node: MappingNode): { payload?: StoryboardPayload; error?: string } {
  const stored = node.data?.easyvideogenStoryboard;
  if (stored) return { payload: stored };
  const text = storyboardTextOf(node);
  if (text === undefined) return {};
  const json = text.match(/###\s*结构化数据\s*```json\s*([\s\S]*?)```/i)?.[1];
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: `节点「${nodeLabel(node)}」的分镜结构化 JSON 不是对象；无法读取素材引用` };
    }
    return { payload: parsed as StoryboardPayload };
  } catch {
    return { error: `节点「${nodeLabel(node)}」的分镜结构化 JSON 损坏；请用分镜工具重新写入后再对应素材` };
  }
}

const storyboardState = computed(() => {
  const entries: { nodeId: string; payload: StoryboardPayload }[] = [];
  const errors: string[] = [];
  for (const node of props.nodes) {
    const { payload, error } = storyboardOf(node);
    if (error) errors.push(error);
    if (payload) entries.push({ nodeId: node.id, payload });
  }
  return { entries, errors };
});
const storyboardErrors = computed(() => storyboardState.value.errors);
const hasStoryboards = computed(() => storyboardState.value.entries.length > 0);
const missingAllReferences = computed(() => agentUnattended.value && hasStoryboards.value && !rows.value.length);

// ACT: 候选只能是图片；mimeType 缺失时按扩展名判定，不能只看 URL 是否存在，否则视频成片会混进图片下拉。
const imageMimeTypes: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml", ico: "image/x-icon" };
function imageMimeTypeOf(path: string, mimeType: unknown): string | undefined {
  if (typeof mimeType === "string" && mimeType) return /^image\//i.test(mimeType) ? mimeType : undefined;
  // ACT: 回退的 MIME 会用于 Blob 预览和绑定写入，必须按扩展名给出真实类型，不能一律当 PNG。
  return imageMimeTypes[path.split(".").pop()?.toLowerCase() ?? ""];
}

function imageOf(node: MappingNode | undefined): ImageBinding | undefined {
  if (!node) return undefined;
  // ACT: active 版本才是后续生成会读取的真实素材；outputs 可能尚未同步。
  const active = node.data?.versions?.find(version => version.state === "active");
  const activeUrl = active?.media?.url;
  if (typeof activeUrl === "string" && activeUrl) {
    const mimeType = imageMimeTypeOf(activeUrl, active?.media?.mimeType);
    return mimeType ? { path: activeUrl, mimeType, label: nodeLabel(node) } : undefined;
  }
  for (const output of Object.values(node.data?.outputs ?? {})) {
    const value = output?.value as { url?: unknown; mimeType?: unknown } | undefined;
    if (output?.dataType !== "IMAGE" || typeof value?.url !== "string" || !value.url) continue;
    const mimeType = imageMimeTypeOf(value.url, value.mimeType);
    if (mimeType) return { path: value.url, mimeType, label: nodeLabel(node) };
  }
  return undefined;
}

const nodeMap = computed(() => new Map(props.nodes.map(node => [node.id, node])));
const rows = computed<MappingRow[]>(() => {
  const result: MappingRow[] = [];
  const seen = new Set<string>();
  const add = (category: Category, nodeId: unknown) => {
    if (typeof nodeId !== "string") return;
    const node = nodeMap.value.get(nodeId);
    if (!node) return;
    const key = `${category}:${nodeId}`;
    if (seen.has(key)) return;
    seen.add(key);
    const label = nodeLabel(node);
    const parts = label.replace(/^(角色|人物|场景|道具)｜/, "").split("｜").map(part => part.trim()).filter(Boolean);
    result.push({
      key,
      elementNodeId: node.id,
      category,
      name: parts[0] || label,
      ...(parts[1] ? { variant: parts[1] } : {}),
      current: imageOf(node),
      currentLabel: label,
    });
  };
  for (const { payload: storyboard } of storyboardState.value.entries) {
    add("scene", storyboard.sceneRef);
    for (const id of Array.isArray(storyboard.characterRefs) ? storyboard.characterRefs : []) add("character", id);
    for (const id of Array.isArray(storyboard.propRefs) ? storyboard.propRefs : []) add("prop", id);
  }
  // ACT: 只列出分镜真实引用的人物/场景/道具；不在分镜里的前缀节点不提供确认入口，
  // 避免界面改完却不影响后续生成。没有引用时由“生成推荐”让主 Agent 写入现有结构。
  return result;
});

const groups = computed(() => (Object.keys(categoryLabels) as Category[]).map(category => ({
  category,
  label: categoryLabels[category],
  rows: rows.value.filter(row => row.category === category),
})));

const canvasCandidates = computed<ImageCandidate[]>(() => props.nodes.flatMap(node => {
  const image = imageOf(node);
  return image ? [{ key: `node:${node.id}`, label: image.label, path: image.path, mimeType: image.mimeType, source: "canvas" as const }] : [];
}));

const imageCandidates = computed(() => {
  const result = [...canvasCandidates.value, ...chatCandidates.value];
  for (const row of rows.value) {
    if (!row.current) continue;
    if (result.some(candidate => candidate.path === row.current!.path)) continue;
    result.push({ key: `current:${row.current.path}`, label: `${row.current.label}（当前）`, path: row.current.path, mimeType: row.current.mimeType, source: "canvas" });
  }
  return result;
});
// ACT: 空状态先区分“没有图片”和“有图片但没有分镜引用”，不把空引用显示成已绑定。
const hasImages = computed(() => imageCandidates.value.length > 0);

function candidateOf(key: string | undefined) {
  return key ? imageCandidates.value.find(candidate => candidate.key === key) : undefined;
}

function previewOf(path: string | undefined) {
  return path ? previewUrls[path] ?? "" : "";
}

async function ensurePreview(path: string, mimeType: string) {
  // ACT: 图片预览统一走带鉴权的 blob 读取；mediaUrl 的 /read URL 不能当作后续 imagePath，也不能保证媒体元素可鉴权。
  if (!path || previewUrls[path] || previewHandles.has(path)) return;
  const handle = files.acquireUrl(path, mimeType);
  previewHandles.set(path, handle);
  try {
    previewUrls[path] = await handle.url;
  } catch {
    previewHandles.delete(path);
    handle.release();
  }
}

function selectedUrl(row: MappingRow) {
  const candidate = candidateOf(selected[row.key]);
  return candidate ? previewOf(candidate.path) : previewOf(row.current?.path);
}

function hideBrokenImage(event: Event) {
  if (event.target instanceof HTMLImageElement) event.target.style.display = "none";
}

function recommendationKey(row: MappingRow) {
  if (!row.current) return "";
  return imageCandidates.value.find(candidate => candidate.path === row.current!.path)?.key ?? "";
}

function adoptRecommendation() {
  for (const row of rows.value) selected[row.key] = recommendationKey(row);
}

const selectedCount = computed(() => rows.value.filter(row => candidateOf(selected[row.key])).length);
const unboundCount = computed(() => rows.value.filter(row => !candidateOf(selected[row.key])).length);

function declaredCategory(nodeId: string) {
  const value = nodeMap.value.get(nodeId)?.data?.materialCategory;
  return value === "scene" || value === "prop" ? value : undefined;
}

function collectChanges() {
  const changes: MaterialMappingChange[] = [];
  for (const row of rows.value) {
    const candidate = candidateOf(selected[row.key]);
    if (!candidate) continue;
    const label = scriptElementLabel(categoryPrefixes[row.category], row.name, row.variant);
    // ACT: 路径、显示名与稳定类别都未变化时才不写入；旧节点缺 materialCategory 时，即使不改图也必须重新确认落盘。
    const categoryMatches = row.category === "character" || declaredCategory(row.elementNodeId) === row.category;
    if (row.current?.path === candidate.path && row.currentLabel === label && categoryMatches) continue;
    changes.push({
      elementNodeId: row.elementNodeId,
      category: row.category,
      name: row.name,
      imagePath: candidate.path,
      mimeType: candidate.mimeType,
      label,
    });
  }
  return changes;
}

async function confirmMapping() {
  if (applying.value) return;
  const changes = collectChanges();
  if (!changes.length) {
    ElMessage.info("没有需要保存的修改");
    return;
  }
  applying.value = true;
  try {
    // ACT: 等真实写入完成再关闭；失败时保持弹窗并显示错误，不能先关闭再让调用方以为成功。
    await props.apply(changes);
    ElMessage.success("素材对应已更新");
    emit("close");
  } catch (error) {
    ElMessage.warning(error instanceof Error ? error.message : "素材对应更新失败");
  } finally {
    applying.value = false;
  }
}

async function requestRecommendation() {
  requesting.value = true;
  try {
    await requestMaterialRecommendation(props.canvasId);
    ElMessage.success("已请求主 Agent 生成素材推荐；完成后重新打开本面板查看绑定结果");
    emit("close");
  } catch (error) {
    ElMessage.warning(error instanceof Error ? error.message : "生成推荐失败");
  } finally {
    requesting.value = false;
  }
}

async function loadChatImages() {
  const missingDirectory = (error: unknown) => {
    const failure = error as { response?: { status?: number; data?: { data?: { code?: string }; code?: string } } } | null;
    return failure?.response?.status === 404
      || ["ENOENT", "ENOTDIR"].includes(failure?.response?.data?.data?.code ?? failure?.response?.data?.code ?? "");
  };
  try {
    const { entries } = await files.list("assets/chat");
    chatImageError.value = "";
    const images = entries.filter(entry => entry.type === "file" && /\.(?:png|jpe?g|webp|gif|avif|bmp)$/i.test(entry.name));
    chatCandidates.value = images.map(entry => ({
      key: `chat:${entry.path}`,
      label: cleanResourceName(entry.name, uploadedResourceLabel(entry.name, "图片", entry.path)),
      path: entry.path,
      mimeType: entry.name.toLowerCase().endsWith(".jpg") || entry.name.toLowerCase().endsWith(".jpeg") ? "image/jpeg" : `image/${entry.name.split(".").pop()?.toLowerCase() ?? "png"}`,
      source: "chat" as const,
    }));
  } catch (error) {
    // ACT: 只有明确不存在聊天附件目录才当成正常空列表；403/500/网络/解析错误必须保留并展示具体原因，
    // 画布已有图片仍照常显示。
    chatCandidates.value = [];
    if (missingDirectory(error)) {
      chatImageError.value = "";
      return;
    }
    const failure = error as { response?: { status?: number; data?: { message?: string } } } | null;
    const detail = failure?.response?.data?.message || (error instanceof Error ? error.message : String(error));
    const status = failure?.response?.status;
    chatImageError.value = `${status ? `HTTP ${status}：` : ""}${detail || "未知错误"}。画布图片仍可使用；聊天附件需要修复读取问题后再试。`;
  }
}

async function preloadPreviews() {
  await Promise.all(imageCandidates.value.map(candidate => ensurePreview(candidate.path, candidate.mimeType)));
  for (const row of rows.value) if (row.current) await ensurePreview(row.current.path, row.current.mimeType);
}

onMounted(async () => {
  await loadChatImages();
  // ACT: 打开弹窗只读取并展示最新绑定，不执行任何自动写操作；无人值守的推荐已在 Agent 工具链完成。
  for (const row of rows.value) selected[row.key] ??= recommendationKey(row);
  await preloadPreviews();
});

const seenCurrent = new Map<string, string>();
watch(() => rows.value.map(row => `${row.key}\u0000${row.current?.path ?? ""}`).join("\n"), async () => {
  // ACT: Agent 在弹窗打开期间写入推荐后，只刷新展示与选择，不自动提交；当前绑定变化时跟随最新绑定。
  for (const row of rows.value) {
    const currentPath = row.current?.path ?? "";
    if (seenCurrent.get(row.key) !== currentPath) {
      seenCurrent.set(row.key, currentPath);
      selected[row.key] = recommendationKey(row);
    } else if (!candidateOf(selected[row.key])) {
      selected[row.key] = recommendationKey(row);
    }
  }
  await preloadPreviews();
});

onBeforeUnmount(() => {
  for (const handle of previewHandles.values()) handle.release();
  previewHandles.clear();
});
</script>

<style scoped lang="scss">
.materialMappingDialog {
  .mappingIntro {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-bottom: 12px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    line-height: 1.6;

    p { margin: 0; }
  }

  .autoAdoptedNotice { margin: 0; }

  .mappingEmpty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    padding: 24px 8px;
    color: var(--el-text-color-secondary);
    text-align: center;

    p { margin: 0; }
  }

  .mappingEmptyHint {
    max-width: 520px;
    font-size: 12px;
    line-height: 1.6;
  }

  .mappingGroup {
    margin-bottom: 16px;
  }

  .groupTitle {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0 0 8px;
    font-size: 13px;
    font-weight: 600;
  }

  .groupCount {
    color: var(--el-text-color-secondary);
    font-weight: 400;
  }

  .mappingRow {
    display: grid;
    grid-template-columns: minmax(120px, 1fr) 40px minmax(190px, 1.4fr) auto;
    min-width: 0;
    align-items: center;
    gap: 10px;
    padding: 6px 0;
    border-top: 1px solid var(--el-border-color-lighter);
  }

  .mappingName {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .elementName {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .mappingThumb {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 38px;
    height: 38px;
    overflow: hidden;
    border: 1px solid var(--el-border-color);
    border-radius: 8px;
    color: var(--el-text-color-secondary);

    img {
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
  }

  .mappingSelect { width: 100%; }

  .mappingBinding {
    min-width: 0;
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--el-text-color-secondary);
    font-size: 11px;
    white-space: nowrap;
  }

  .mappingFooter {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .mappingCount {
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .mappingActions {
    display: flex;
    gap: 8px;
  }

  @media (max-width: 640px) {
    .mappingRow {
      grid-template-columns: 38px minmax(0, 1fr);
      align-items: start;
    }

    .mappingName,
    .mappingBinding {
      grid-column: 1 / -1;
      max-width: 100%;
    }

    .mappingSelect {
      min-width: 0;
    }

    .mappingFooter {
      flex-wrap: wrap;
      gap: 8px;
    }

    .mappingCount {
      flex: 1 1 100%;
      min-width: 0;
    }

    .mappingActions {
      flex-wrap: wrap;
      width: 100%;

      .el-button {
        flex: 1 1 auto;
        margin: 0;
      }
    }
  }
}

// ACT: 下拉弹层 Teleport 到 body，不在弹窗 DOM 祖先链下；规则必须完整写进 :global()，
// 用 :global() 包裹嵌套后代规则时 Vue scoped 会丢掉后代选择器，样式落到容器本身。
:global(.materialMappingSelectPopper .el-select-dropdown__item) {
  overflow: hidden;
}

:global(.materialMappingSelectPopper .optionRow) {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

:global(.materialMappingSelectPopper .optionThumb) {
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  border-radius: 4px;
  object-fit: cover;
}

:global(.materialMappingSelectPopper .optionLabel) {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

:global(.materialMappingSelectPopper .optionSource) {
  flex-shrink: 0;
  margin-left: auto;
  color: var(--el-text-color-secondary);
  font-size: 11px;
}
</style>
