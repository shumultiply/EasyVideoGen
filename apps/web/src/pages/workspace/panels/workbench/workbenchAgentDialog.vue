<template>
  <singleAgentDialog
    v-model="visible"
    v-model:model="conversationModel"
    :title="dialogTitle"
    :placeholder="dialogPlaceholder"
    showClear
    keepSession
    @close="emit('close')"
    @clear="onConversationCleared"
    @statusChange="turnStatus = $event"
    :tools="agentTools"
    :systemPrompt="agentPrompt">
    <template #empty>
      <div class="welcomeText">
        <p>我是工作台助手。发一个网址，我会在右侧浏览器里打开并读取页面内容。</p>
        <p>也可以说「监控 https://example.com/news，每 30 分钟检查一次」，我来整理成定时监控任务。</p>
      </div>
    </template>
    <template #tool="{ tool, sessionId }">
      <div v-if="tool.name === 'taskDraft'" class="submissionStatus" role="status">
        <el-text type="info">{{ submissionStatus(tool) }}</el-text>
      </div>
      <div v-else-if="isBrowserTool(tool)" class="browserActivity" role="status" :title="browserFailure(tool)">
        <icon-browser :size="15" aria-hidden="true" />
        <span>浏览器</span>
        <span class="activityState">{{ browserState(tool) }}</span>
        <span v-if="browserFailure(tool)" class="failureReason">{{ browserFailure(tool) }}</span>
      </div>
      <toolMessage v-else :tool="tool" :toolSessionId="sessionId || undefined" :active="turnActive" />
    </template>
    <template #aside="{ sessionId, tools: toolCalls, status, busy }">
      <el-tabs v-model="activePane" class="generationPreview">
        <el-tab-pane label="浏览器" name="browser">
          <div class="browserPreview">
            <template v-if="toolCalls.some(isBrowserTool)">
              <div class="previewNotice"><icon-info-circle :size="16" aria-hidden="true" /><span>{{ browserHint(toolCalls, status, busy) }}</span></div>
              <browserPanel :tools="toolCalls.filter(isBrowserTool)" :toolSessionId="sessionId || undefined" :active="visible && activePane === 'browser'" :live="true" :interactive="canOperateBrowser(toolCalls, status, busy)" />
            </template>
            <div v-else class="previewEmpty">
              <icon-browser :size="36" stroke="1.5" aria-hidden="true" />
              <p>发送网址，助手会在这里浏览网页。</p>
              <span>需要登录时，可暂停后手动操作。</span>
            </div>
          </div>
        </el-tab-pane>
        <el-tab-pane label="任务" name="task">
          <div class="taskPreview">
            <!-- 草案：助手刚整理出、还没创建的监控任务 -->
            <div v-if="lastDraft" class="taskCard">
              <div class="taskHeader">
                <strong>{{ lastDraft.title || "未命名任务" }}</strong>
                <el-tag v-if="draftReady(lastDraft)" type="success" size="small">可以创建</el-tag>
                <el-tag v-else type="info" size="small">信息不足</el-tag>
              </div>
              <el-text type="info" size="small">每 {{ lastDraft.intervalMinutes }} 分钟检查一次</el-text>
              <ul class="taskTargets">
                <li v-for="(target, index) in lastDraft.targets" :key="index">{{ target.url }}</li>
              </ul>
              <el-text v-if="lastDraft.unsupported" type="info" size="small">{{ lastDraft.unsupported }}</el-text>
              <el-text v-if="modelUnavailable" type="info" size="small">对话所用的模型已不可用，请重新选择模型后再创建。</el-text>
              <el-button class="createTaskButton" type="primary" :disabled="creating || !currentModel || !draftReady(lastDraft)" :loading="creating" @click="createFromDraft">创建监控任务</el-button>
            </div>

            <!-- 已有任务：选一个看报告 -->
            <div v-if="tasks.length" class="taskList">
              <button
                v-for="item in tasks"
                :key="item.id"
                type="button"
                class="taskListItem"
                :class="{ activeItem: item.id === selectedId }"
                :aria-pressed="item.id === selectedId"
                @click="selectTask(item.id)">
                <span class="taskName">{{ item.title }}</span>
                <el-tag :type="item.enabled ? 'success' : 'info'" size="small">{{ item.enabled ? "运行中" : "已暂停" }}</el-tag>
              </button>
            </div>

            <p v-if="loadError" class="taskNotice" role="status">{{ loadError }}</p>
            <!-- 自动停用也要说明原因，否则用户只看到任务突然变成「已暂停」。 -->
            <p v-else-if="stoppedNotice" class="taskNotice" role="status">{{ stoppedNotice }}</p>
            <!-- 失败原因与历史报告并存：本轮失败不该把上一次成功的报告藏起来。 -->
            <p v-else-if="runError" class="taskNotice" role="status">上一轮未完成：{{ runError }}</p>
            <template v-if="!loadError">
              <result v-if="selectedId" class="taskReport" :report="view?.report ?? ''" />
              <p v-else-if="!lastDraft" class="previewHint">告诉助手要监控的网址和周期，任务会出现在这里。</p>
            </template>
            <statusBar
              v-if="selectedId"
              :task="view?.task"
              :state="view?.state"
              :busy="busy"
              @run="() => command('run')"
              @pause="() => command('pause')"
              @resume="() => command('resume')"
              @remove="removeTask" />
          </div>
        </el-tab-pane>
        <el-tab-pane label="旁白" name="narration">
          <div class="narrationPreview">
            <p v-if="!selectedId" class="previewHint">先在「任务」里选一个监控任务，再从这里预览已核旁白。</p>
            <template v-else>
              <div v-if="narrationCandidates.length" class="narrationList" role="group" aria-label="已核旁白候选">
                <label
                  v-for="candidate in narrationCandidates"
                  :key="candidate.candidateId"
                  class="narrationItem"
                  :class="{ selectedItem: narrationSelected.includes(candidate.candidateId) }">
                  <input
                    type="checkbox"
                    class="narrationCheck"
                    :checked="narrationSelected.includes(candidate.candidateId)"
                    :aria-label="'选择旁白：' + candidate.text"
                    @change="toggleNarrationCandidate(candidate.candidateId)" />
                  <span class="narrationText">{{ candidate.text }}</span>
                  <span class="narrationSource">来源 {{ candidate.sourceId }} · 区间 {{ candidate.quoteRange.start }}–{{ candidate.quoteRange.end }}</span>
                </label>
              </div>
              <p v-else class="previewHint">当前任务没有已核旁白候选。失效或未核实的来源不会出现在这里。</p>

              <p class="narrationCount" role="status">已选 {{ narrationSelected.length }} / 2 句</p>

              <div class="narrationActions">
                <el-button class="narrationPreviewButton" size="small" :disabled="narrationWriting || narrationExporting || narrationSelected.length !== 2" @click="previewNarrationToCanvas">预览落画布</el-button>
                <el-button class="narrationConfirmButton" size="small" type="primary" :loading="narrationWriting" :disabled="!narrationPreview || narrationExporting" @click="confirmNarrationToCanvas">确认写入画布</el-button>
                <el-button class="narrationCancelButton" size="small" :disabled="narrationWriting || narrationExporting || (!narrationPreview && !narrationSelected.length)" @click="cancelNarration">取消</el-button>
              </div>

              <p v-if="narrationError" class="taskNotice" role="status">{{ narrationError }}</p>
              <p v-else-if="narrationNotice" class="taskNotice" role="status">{{ narrationNotice }}</p>

              <div v-if="narrationPreview" class="narrationCard" role="status">
                <strong>预览（尚未写入）</strong>
                <el-text type="info" size="small">目标画布：{{ narrationPreview.target.canvasPath }} · 版本 {{ narrationPreview.target.revision.slice(0, 12) }}…</el-text>
                <ul class="narrationPlan">
                  <li v-for="item in narrationPreview.items" :key="item.candidateId">
                    <span>{{ item.text }}</span>
                    <span class="narrationSource">来源 {{ item.sourceId }} · 区间 {{ item.quoteRange?.start }}–{{ item.quoteRange?.end }}</span>
                  </li>
                </ul>
              </div>

              <div v-if="narrationWritten.length" class="narrationCard" role="status">
                <strong>已写入并从画布文件读回 {{ narrationWritten.length }} 句</strong>
                <ul class="narrationPlan">
                  <li v-for="item in narrationWritten" :key="item.nodeId">
                    <span>{{ item.text }}</span>
                    <span class="narrationSource">来源 {{ item.sourceId }} · 区间 {{ item.quoteRange.start }}–{{ item.quoteRange.end }} · {{ item.candidateId }}</span>
                  </li>
                </ul>
              </div>

              <div class="newsExport">
                <el-button class="newsPreviewButton" size="small" :loading="narrationExporting" :disabled="narrationWriting || narrationSelected.length !== 2" @click="previewNewsFilm">预览成片</el-button>
                <el-text type="info" size="small">用选中的 2 句已核旁白和证据媒体生成本地 2 秒 30fps 成片，并写入真实导出回执。</el-text>
              </div>
              <p v-if="newsExportError" class="taskNotice" role="status">{{ newsExportError }}</p>
              <div v-if="newsReceipt" class="newsReceipt" role="status">
                <strong>预览成片回执</strong>
                <el-tag :type="newsReceiptValid ? 'success' : 'warning'" size="small" disable-transitions>{{ newsReceiptValid ? "来源仍有效" : "来源已变化，部分待核对" }}</el-tag>
                <dl>
                  <dt>成片 SHA-256</dt><dd class="hashValue">{{ newsReceipt.outputHash }}</dd>
                  <dt>回执</dt><dd>{{ newsReceipt.receiptPath }}</dd>
                  <dt>成片</dt><dd>{{ newsReceipt.outputPath }}</dd>
                  <dt>时长 / 帧数</dt><dd>{{ newsReceipt.durationSeconds }} 秒 / {{ newsReceipt.frameCount }} 帧</dd>
                </dl>
                <ul class="narrationPlan">
                  <li v-for="shot in newsReceipt.shots" :key="shot.shotId">
                    <span>{{ shot.shotId }} · {{ shot.text }}</span>
                    <span class="narrationSource">来源 {{ shot.sourceId }} · 散列 {{ shot.sourceHash }}</span>
                  </li>
                </ul>
                <div v-if="newsReconciliation?.references.length" class="newsEvidenceList">
                  <strong class="newsEvidenceTitle">
                    证据引用
                    <span v-if="!newsReceiptValid" class="newsEvidencePendingNote">待核对 {{ newsPendingReferences.length }} 条 · 本次发布 0 · 不自动重生成</span>
                  </strong>
                  <ul class="narrationPlan">
                    <li
                      v-for="reference in newsReconciliation.references"
                      :key="reference.clipId"
                      class="newsEvidenceItem"
                      :data-news-evidence-source="reference.sourceId"
                      :data-news-evidence-clip="reference.clipId"
                      :data-news-evidence-status="reference.status">
                      <span>{{ reference.shotId }} · 片段 {{ reference.clipId }} · {{ reference.startTicks }}–{{ reference.endTicks }} ticks</span>
                      <span class="narrationSource">来源 {{ reference.sourceId }} · 散列 {{ reference.sourceHash }}</span>
                      <el-tag :type="reference.status === 'ready' ? 'success' : 'warning'" size="small" disable-transitions>{{ reference.status === "ready" ? "仍有效" : "待核对" }}</el-tag>
                      <el-button v-if="reference.status === 'pendingCheck'" size="small" type="primary" plain data-news-evidence-locate @click="locateNewsEvidence(reference)">定位到镜头</el-button>
                    </li>
                  </ul>
                </div>
              </div>
            </template>
          </div>
        </el-tab-pane>
      </el-tabs>
    </template>
  </singleAgentDialog>
</template>

<script setup lang="ts">
import axios from "axios";
import { computed, inject, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { IconBrowser, IconInfoCircle } from "@tabler/icons-vue";
import type { WorkbenchState, WorkbenchTask } from "@easyvideogen/server/workbenchTypes";
import type { ToolCall } from "@easyvideogen/tools-scaffold/runtime";
import type { SingleAgentStatus } from "@easyvideogen/server/singleAgent/types";
import browserPanel from "@easyvideogen/tool-browser/panel";
import { isBrowserTool } from "@easyvideogen/tool-browser/client";
import singleAgentDialog, { type SingleAgentTool } from "@/components/singleAgentDialog.vue";
import toolMessage from "@/components/agent/toolMessage.vue";
import { draftReady, draftReceipt, normalizedDraft, taskDraftTool, workbenchSystemPrompt, type TaskDraft } from "./protocol";
import { approvedNewsNarration, newsReceiptReferences, newsReceiptStillValid, reconcileNewsReceiptReferences, type NewsEvidenceEntry, type NewsEvidenceReference, type NewsPreviewExportResult, type NewsReceiptReconciliation } from "./newsPreview";
import {
  NarrationToCanvasSession,
  commitNarrationAppend,
  previewNarrationAppend,
  readNarrationCanvasNodes,
  type NarrationCanvasPreview,
  type NarrationCanvasReadback,
  type NarrationSelectionItem,
} from "./narrationToCanvas";
import result from "./result.vue";
import statusBar from "./statusBar.vue";
import { modelChoices } from "@/stores/settings";
import { useWorkspaceStore } from "@/stores/workspace";
import useWorkspaceFiles from "@/lib/workspaceFiles";

const props = defineProps<{
  directory: string;
  /** 工作台宿主提供的当前目标画布与写入后重载回调；未提供时回退到最近画布。 */
  resolveTargetCanvas?: () => string;
  reloadCanvas?: () => Promise<void>;
  /** 被撤证据定位：由宿主把证据引用交给现有时间轴定位动作（高亮目标片段并落到 startTicks）。 */
  openRevokedEvidence?: (entries: readonly NewsEvidenceEntry[], sourceId: string, context?: { draft?: string; selectedSourceIds?: readonly string[] }) => unknown;
}>();
const visible = defineModel<boolean>({ default: false });
const emit = defineEmits<{ created: [taskId: string]; close: [] }>();

const activePane = ref("browser");
const lastDraft = shallowRef<TaskDraft>();
const creating = ref(false);
const agentTools = ref<SingleAgentTool[]>([]);

interface TaskSummary { id: string; title: string; enabled: boolean; corrupt: boolean; }
interface NarrationCandidateView {
  candidateId: string;
  sourceId: string;
  text: string;
  quoteRange: { start: number; end: number };
  capturedAt?: string;
  sourceHash?: string;
  status?: string;
}
interface View { task: WorkbenchTask; state: WorkbenchState; report: string; run: { error?: string; autoStopped?: string } | null; narrationCandidates?: NarrationCandidateView[]; }
const tasks = ref<TaskSummary[]>([]);
const selectedId = ref<string>();
const view = ref<View>();
const busy = ref(false);
const loadError = ref("");
let viewSeq = 0;
let tasksSeq = 0;
// 回合是否仍在进行：提问卡需要它来决定显示「完成/拒绝」还是结束态。
const turnStatus = ref<SingleAgentStatus>("idle");
const turnActive = computed(() => turnStatus.value === "running" || turnStatus.value === "pausing");
// 本轮失败原因来自 run.json；只显示报告里看不到的原因，避免和报告重复。
const runError = computed(() => view.value?.run?.error ?? "");
const stoppedNotice = computed(() => view.value?.run?.autoStopped ?? "");

const workspaceStore = useWorkspaceStore();
const workspaceFiles = useWorkspaceFiles(() => props.directory);
const injectedCurrentCanvasPath = inject<(() => string) | undefined>("currentCanvasPath", undefined);
const narrationSession = new NarrationToCanvasSession();
const narrationSelected = ref<string[]>([]);
const narrationPreview = shallowRef<NarrationCanvasPreview>();
const narrationWritten = ref<NarrationCanvasReadback[]>([]);
const narrationWriting = ref(false);
const narrationError = ref("");
const narrationNotice = ref("");
const narrationExporting = ref(false);
const newsExportError = ref("");
const newsReceipt = shallowRef<NewsPreviewExportResult>();
const narrationCandidates = computed(() => view.value?.narrationCandidates ?? []);
const selectedCandidates = computed(() => narrationCandidates.value.filter(candidate => narrationSelected.value.includes(candidate.candidateId)));
// ACT: 来源变化只把命中引用置为待核对，未命中的片段与散列保留；旧回执缺引用时退回整份校验。
const newsReconciliation = computed<NewsReceiptReconciliation | undefined>(() => {
  const receipt = newsReceipt.value;
  if (!receipt) return undefined;
  const references = newsReceiptReferences(receipt);
  if (!references.length) return undefined;
  return reconcileNewsReceiptReferences({ references, candidates: narrationCandidates.value });
});
const newsPendingReferences = computed(() => newsReconciliation.value?.references.filter(reference => reference.status === "pendingCheck") ?? []);
const newsReceiptValid = computed(() => newsReconciliation.value
  ? newsReconciliation.value.valid
  : !!newsReceipt.value && newsReceiptStillValid(newsReceipt.value, narrationCandidates.value));

/** 当前目标画布：优先当前活动画布，工作台独立挂载时回退到最近使用的画布。 */
function currentTargetCanvas() {
  return props.resolveTargetCanvas?.() || injectedCurrentCanvasPath?.() || workspaceStore.lastCanvasByProject[props.directory] || "";
}

function resetNarration() {
  narrationSession.cancel();
  narrationSelected.value = [];
  narrationPreview.value = undefined;
  narrationWritten.value = [];
  narrationError.value = "";
  narrationNotice.value = "";
  newsExportError.value = "";
  newsReceipt.value = undefined;
}

// ACT: 换任务或换项目后清空旁白选择/预览/回执，避免把上一个任务的来源写进当前画布。
watch([selectedId, () => props.directory], () => resetNarration(), { flush: "sync" });

// ACT: 候选列表随视图刷新变化时，剔除已失效候选并作废基于旧来源的预览；回执只按证据片段标待核对，不整份作废，也不自动重生成。
watch(narrationCandidates, candidates => {
  const valid = new Set(candidates.map(candidate => candidate.candidateId));
  narrationSelected.value = narrationSelected.value.filter(id => valid.has(id));
  if (narrationPreview.value && narrationPreview.value.items.some(item => !valid.has(item.candidateId))) {
    narrationSession.cancel();
    narrationPreview.value = undefined;
    narrationError.value = "已选旁白来源已变化，请重新选择并预览";
  }
});

function selectionItems(candidates: readonly NarrationCandidateView[]): NarrationSelectionItem[] {
  return candidates.map(candidate => ({
    candidateId: candidate.candidateId,
    sourceId: candidate.sourceId,
    text: candidate.text,
    quoteRange: { ...candidate.quoteRange },
    ...(candidate.sourceHash ? { sourceHash: candidate.sourceHash } : {}),
  }));
}

function toggleNarrationCandidate(candidateId: string) {
  narrationError.value = "";
  narrationNotice.value = "";
  narrationWritten.value = [];
  // ACT: 改选后旧预览作废，必须重新预览才能确认，避免把旧预览里的句子写进画布。
  if (narrationPreview.value) {
    narrationSession.cancel();
    narrationPreview.value = undefined;
    narrationNotice.value = "已更改选择，请重新预览";
  }
  narrationSelected.value = narrationSelected.value.includes(candidateId)
    ? narrationSelected.value.filter(id => id !== candidateId)
    : [...narrationSelected.value, candidateId];
}

async function previewNarrationToCanvas() {
  if (narrationWriting.value || narrationExporting.value) return;
  const candidates = selectedCandidates.value;
  if (candidates.length !== 2) {
    narrationError.value = "请只选择 2 句已核旁白";
    return;
  }
  narrationError.value = "";
  narrationNotice.value = "";
  narrationWritten.value = [];
  try {
    const targetCanvasPath = currentTargetCanvas();
    if (!targetCanvasPath) throw new Error("当前没有可写入的画布，请先在画布面板打开一张画布");
    const items = selectionItems(candidates);
    narrationSession.select(items);
    const preview = await previewNarrationAppend({ files: workspaceFiles, canvasPath: targetCanvasPath, items });
    narrationPreview.value = preview;
    narrationNotice.value = "预览已生成，尚未写入画布；确认后会追加 2 个文本节点。";
  } catch (error) {
    narrationSession.cancel();
    narrationPreview.value = undefined;
    narrationError.value = errorText(error, "预览没有生成，请稍后再试");
  }
}

async function confirmNarrationToCanvas() {
  const preview = narrationPreview.value;
  if (!preview || narrationWriting.value || narrationExporting.value) return;
  narrationWriting.value = true;
  narrationError.value = "";
  narrationNotice.value = "";
  let committed: Awaited<ReturnType<typeof commitNarrationAppend>>;
  try {
    // 先由会话结算本次人工确认（未预览/未授权会在这里拒绝），再走真实画布文件的 CAS 写入。
    const nodeIdByCandidate = new Map(preview.items.map((item, index) => [item.candidateId, preview.nodes[index]!.id]));
    narrationSession.confirm({ authorized: true, addTextNode: item => nodeIdByCandidate.get(item.candidateId) ?? "" });
    committed = await commitNarrationAppend({ files: workspaceFiles, preview, currentCanvasPath: currentTargetCanvas });
  } catch (error) {
    narrationSession.cancel();
    narrationPreview.value = undefined;
    narrationError.value = errorText(error, "写入没有完成，画布未修改");
    narrationWriting.value = false;
    return;
  }
  narrationPreview.value = undefined;
  narrationSelected.value = [];
  try {
    narrationWritten.value = (await readNarrationCanvasNodes(workspaceFiles, preview.target.canvasPath))
      .filter(node => committed.nodeIds.includes(node.nodeId));
  } catch {
    narrationWritten.value = [];
  }
  narrationNotice.value = `已写入画布 ${preview.target.canvasPath}（${committed.nodeIds.length} 句），来源区间已随节点保留。`;
  try { await props.reloadCanvas?.(); } catch { /* 重载失败不回滚已落盘的节点，用户可手动刷新画布。 */ }
  narrationWriting.value = false;
}

function cancelNarration() {
  if (narrationWriting.value || narrationExporting.value) return;
  narrationSession.cancel();
  narrationPreview.value = undefined;
  narrationSelected.value = [];
  narrationError.value = "";
  narrationWritten.value = [];
  narrationNotice.value = "已取消本次预览，未写入新节点";
}

/** 从撤证证据跳回新闻镜头：按来源取第一条待核对片段，交宿主现有时间轴定位动作；保留草稿与其它选中来源，不落盘。 */
function locateNewsEvidence(reference: NewsEvidenceReference) {
  const reconciliation = newsReconciliation.value;
  if (!reconciliation || !props.openRevokedEvidence || reference.status !== "pendingCheck") return;
  props.openRevokedEvidence(reconciliation.references, reference.sourceId, {
    selectedSourceIds: selectedCandidates.value.map(candidate => candidate.sourceId),
  });
}

async function previewNewsFilm() {
  const taskId = selectedId.value;
  const directory = props.directory;
  if (!taskId || narrationExporting.value || narrationWriting.value) return;
  const approved = (() => {
    try {
      return approvedNewsNarration({ candidates: narrationCandidates.value, selectedCandidateIds: narrationSelected.value });
    } catch (error) {
      newsExportError.value = errorText(error, "请只选择 2 句已核旁白");
      return undefined;
    }
  })();
  if (!approved) return;
  try {
    await ElMessageBox.confirm("使用这 2 句已核旁白和证据媒体生成本地 2 秒 30fps 预览成片，并写入真实导出回执？", "预览成片", {
      confirmButtonText: "生成预览成片", cancelButtonText: "取消", type: "warning", closeOnClickModal: false,
    });
  } catch { return; }
  if (selectedId.value !== taskId || props.directory !== directory) return;
  narrationExporting.value = true;
  newsExportError.value = "";
  // ACT: 新导出成功前保留上一份回执：来源变化导致的拒绝不能把已有证据与可定位目标一起抹掉。
  try {
    const { data } = await axios.post<{ data: NewsPreviewExportResult }>("/api/workbench/newsPreview", {
      directory,
      taskId,
      candidateIds: approved.map(item => item.candidateId),
    }, { headers });
    if (selectedId.value !== taskId || props.directory !== directory) return;
    newsReceipt.value = data.data;
    ElMessage.success("预览成片已生成");
  } catch (error) {
    if (selectedId.value !== taskId || props.directory !== directory) return;
    newsExportError.value = errorText(error, "预览成片没有生成");
    // ACT: 来源失效/撤权时刷新视图，让失效候选立即从列表消失；本次没有登记导出任务。
    if (axios.isAxiosError(error) && error.response?.status === 409) {
      ElMessage.warning("来源已失效，本次没有生成新成片");
      await refresh().catch(() => {});
    }
  } finally {
    narrationExporting.value = false;
  }
}

const dialogTitle = computed(() => "工作台助手");
const dialogPlaceholder = computed(() => "发网址或告诉我你要做什么，例如：监控 https://example.com/news，每 30 分钟检查一次");
const agentPrompt = computed(() => workbenchSystemPrompt);
// 对话里选的模型就是任务要用的模型，两者不能不一致。
const conversationModel = ref("");
// ACT: 不做静默回落——用户选的模型被删除或停用时，宁可禁用创建并提示，也不能用别的模型跑任务。
const currentModel = computed(() => {
  const choice = modelChoices.value.find(item => item.value === conversationModel.value);
  return choice ? { providerId: choice.providerId, modelId: choice.modelId } : undefined;
});
const modelUnavailable = computed(() => !!conversationModel.value && !currentModel.value);

// ACT: 草案只交给界面确认，模型不能直接建任务；创建动作走独立按钮。
// 新草案无效时清掉旧草案：留着旧草案会让用户以为助手刚提交的那份已经生效。
const draftTool: SingleAgentTool = {
  ...taskDraftTool,
  execute(_id, args) {
    const draft = normalizedDraft(args);
    lastDraft.value = draft;
    return draftReceipt(draft);
  },
};

// askUser 让助手在卡住时主动停下来请求人工协助，而不是反复失败刷屏。
agentTools.value = [draftTool, "browser", "askUser"];

function submissionStatus(tool: ToolCall) {
  return tool.status === "running" ? "正在整理草案…" : "草案已整理好，可在右侧确认";
}

function browserState(tool: ToolCall) {
  if (tool.status === "running") return "正在浏览…";
  if (tool.status === "success") return "操作完成";
  if (tool.status === "error") return "换个方式继续";
  return "已中断";
}

/** 取浏览器工具的真实失败原因：结果可能是纯文本，也可能是带 error 的 JSON。 */
function browserFailure(tool: ToolCall) {
  if (tool.status !== "error") return "";
  const raw = tool.result?.trim();
  if (!raw) return "";
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && "error" in value && typeof value.error === "string") return value.error;
  } catch { /* 普通文本错误直接显示。 */ }
  return raw.split("\n").find(line => line.trim())?.trim() ?? "";
}

function canOperateBrowser(tools: ToolCall[], status: SingleAgentStatus, busy: boolean) {
  return !busy || status === "paused" || (tools.some(tool => tool.name === "askUser" && tool.status === "running" && tool.question?.callId) && !tools.some(tool => tool.name !== "askUser" && tool.status === "running"));
}

function browserHint(tools: ToolCall[], status: SingleAgentStatus, busy: boolean) {
  if (status === "paused") return "已暂停，可直接在画面里手动登录。操作完成后点击继续。";
  if (status === "pausing" && !canOperateBrowser(tools, status, busy)) return "正在等待当前操作结束，暂停后即可人工操作。";
  return canOperateBrowser(tools, status, busy) ? "可直接点击画面或放大操作，完成后在左侧继续对话。" : "助手正在浏览。需要登录或人工操作时，先点击暂停。";
}

const headers = { "x-easyvideogen-workspace": "1" };

// 每次打开弹窗或切换项目都重新拉任务列表，避免显示别的项目的任务。
watch([visible, () => props.directory], ([open]) => {
  if (!open) return;
  lastDraft.value = undefined;
  // ACT: refresh 自己会写 loadError，这里不能再吞掉，否则读取失败只显示成空列表。
  void refresh();
}, { immediate: true });

// ACT: 切换项目时立刻清掉上一个项目的任务和报告，避免残留数据被误当成新项目的内容。
watch(() => props.directory, () => {
  tasks.value = [];
  selectedId.value = undefined;
  view.value = undefined;
  loadError.value = "";
}, { flush: "sync" });

function errorText(error: unknown, fallback: string) {
  return axios.isAxiosError(error) ? (error.response?.data?.message ?? error.message ?? fallback) : error instanceof Error ? error.message : fallback;
}

async function loadTasks() {
  if (!props.directory) return;
  // 轮询和手动操作会同时刷新，晚到的旧列表不能把选中项改回旧任务。
  const seq = ++tasksSeq;
  const { data } = await axios.get<{ data: { tasks: TaskSummary[]; busy: boolean } }>("/api/workbench/list", { params: { directory: props.directory }, headers });
  if (seq !== tasksSeq) return;
  tasks.value = data.data.tasks;
  busy.value = data.data.busy;
  if (!tasks.value.some(item => item.id === selectedId.value)) selectedId.value = tasks.value[0]?.id;
}

async function loadView() {
  if (!props.directory || !selectedId.value) { view.value = undefined; return; }
  // ACT: 用请求序号而不是任务 ID 判定归属——A→B→A 时两次 A 的请求任务 ID 相同，
  // 只比 ID 会让先发出的旧请求覆盖后发出的新结果。
  const seq = ++viewSeq;
  const taskId = selectedId.value;
  const { data } = await axios.get<{ data: View & { busy: boolean } }>("/api/workbench/view", { params: { directory: props.directory, taskId }, headers });
  if (seq !== viewSeq) return;
  view.value = data.data;
  busy.value = data.data.busy;
}

/** 列表 + 详情一起刷新；失败要让用户看见，不能把服务端错误显示成「还没有任务」。 */
async function refresh() {
  try {
    await loadTasks();
    await loadView();
    loadError.value = "";
  } catch (error) {
    loadError.value = errorText(error, "读取任务失败");
  }
}

// ACT: 任务在跑的时候轮询详情，用户才能看到 采集中→报告生成的进展和本轮失败原因；
// 有任务在跑就用 1.5 秒的短间隔，否则停止轮询，不白白占请求。
let pollTimer: ReturnType<typeof setTimeout> | undefined;

function schedulePoll() {
  clearTimeout(pollTimer);
  if (!visible.value || !selectedId.value) return;
  const running = !!view.value && view.value.state.phase !== "idle";
  if (!running) return;
  pollTimer = setTimeout(() => {
    // 连续失败就停下，避免网络异常时无限重试。
    // ACT: refresh 不会抛（失败写进 loadError），不能用 then 判失败——否则一次读取失败会立刻重启轮询。
    void refresh().then(() => { if (visible.value && !loadError.value) schedulePoll(); });
  }, 1500);
}

watch([() => view.value?.state.phase, selectedId, visible], schedulePoll);

onBeforeUnmount(() => clearTimeout(pollTimer));

/** 清空对话时把助手侧的临时状态一起清掉，避免旧草案或旧任务残留在「任务」页。 */
function onConversationCleared() {
  lastDraft.value = undefined;
  activePane.value = "browser";
}

function selectTask(id: string) {
  selectedId.value = id;
  void loadView().catch(error => ElMessage.warning(errorText(error, "报告暂时读不到，稍后会自动重试")));
}

/** 任务的运行控制：立即刷新、暂停、恢复。 */
async function command(path: "run" | "pause" | "resume") {
  if (!selectedId.value) return;
  try {
    await axios.post(`/api/workbench/${path}`, { directory: props.directory, taskId: selectedId.value }, { headers });
    await refresh();
  } catch (error) {
    ElMessage.warning(errorText(error, "这一步没完成，可以再试一次"));
  }
}

async function removeTask() {
  const task = view.value?.task;
  if (!task) return;
  try { await ElMessageBox.confirm(`删除监控任务「${task.title}」？报告与采集记录会一起删除。`, "删除任务", { type: "warning" }); }
  catch { return; }
  try {
    await axios.post("/api/workbench/remove", { directory: props.directory, taskId: task.id }, { headers });
    selectedId.value = undefined;
    view.value = undefined;
    await refresh();
  } catch (error) {
    ElMessage.warning(errorText(error, "删除没完成"));
  }
}

async function createFromDraft() {
  const draft = lastDraft.value;
  if (!draft || !draftReady(draft) || creating.value) return;
  creating.value = true;
  try {
    const { data } = await axios.post<{ data: { id: string } }>("/api/workbench/create", {
      directory: props.directory,
      task: {
        id: crypto.randomUUID(),
        title: draft.title,
        createdAt: new Date().toISOString(),
        enabled: true,
        targets: draft.targets.map((item, index) => ({ id: `t${index + 1}`, url: item.url })),
        focus: { mode: "content-change" },
        schedule: { intervalMinutes: draft.intervalMinutes, deadline: null },
        model: currentModel.value,
        contractVersion: 1,
      },
    }, { headers: { "x-easyvideogen-workspace": "1" } });
    // 创建成功后直接切到新任务的报告，用户能立刻看到任务确实建出来了。
    lastDraft.value = undefined;
    activePane.value = "task";
    selectedId.value = data.data.id;
    await refresh();
    ElMessage.success("监控任务已创建");
    emit("created", data.data.id);
  } catch (cause) {
    ElMessage.warning(errorText(cause, "任务暂时没建好"));
  } finally {
    creating.value = false;
  }
}
</script>

<style lang="scss" scoped>
.welcomeText {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 24px;
  color: var(--el-text-color-secondary);
  font-size: 13px;
  line-height: 1.7;
  text-align: center;

  p { margin: 0; }
}

.submissionStatus {
  margin-bottom: 12px;
  overflow-wrap: anywhere;
}

.browserActivity {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;

  .failureReason {
    color: var(--el-text-color-secondary);
    overflow-wrap: anywhere;
  }
}

.generationPreview {
  display: flex;
  height: 100%;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;

  :deep(.el-tabs__header) { flex-shrink: 0; }
  :deep(.el-tabs__content) { flex: 1; min-height: 0; overflow: auto; }
  :deep(.el-tab-pane) { height: 100%; }

  .previewEmpty {
    display: flex;
    height: 100%;
    min-height: 240px;
    align-items: center;
    justify-content: center;
    flex-direction: column;
    padding: 24px;
    color: var(--el-text-color-placeholder);
    text-align: center;
    line-height: 1.7;

    > svg { margin-bottom: 16px; }

    p {
      max-width: 280px;
      margin: 8px 0;
      color: var(--el-text-color-secondary);
      font-size: 13px;
    }

    > span { font-size: 12px; }
  }

  .browserPreview {
    display: flex;
    height: 100%;
    min-height: 0;
    flex-direction: column;
    gap: 12px;

    .previewNotice {
      display: flex;
      flex-shrink: 0;
      align-items: flex-start;
      gap: 8px;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      line-height: 1.7;

      > svg { flex-shrink: 0; margin-top: 2px; }
    }

    :deep(.browserPanel) { width: 100%; flex-shrink: 0; }
    :deep(.browserPanelScreen:not(.expandedScreen)) { max-height: none; }
  }

  .taskPreview {
    display: flex;
    height: 100%;
    min-height: 0;
    flex-direction: column;
    gap: 12px;

    .taskList {
      display: flex;
      flex-shrink: 0;
      flex-direction: column;
      gap: 4px;

      .taskListItem {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 10px;
        border: 1px solid transparent;
        border-radius: var(--el-border-radius-base);
        background: var(--el-fill-color-light);
        color: var(--el-text-color-regular);
        font-size: 13px;
        text-align: left;
        cursor: pointer;

        .taskName { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

        &:hover { border-color: var(--el-border-color); }
        &.activeItem {
          border-color: var(--el-color-primary);
          color: var(--el-color-primary);
        }
        &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 1px; }
      }
    }

    .taskReport {
      flex: 1;
      min-height: 0;
      overflow: auto;
    }

    .previewHint {
      margin: 0;
      color: var(--el-text-color-secondary);
      font-size: 12px;
    }

    .taskNotice {
      flex-shrink: 0;
      margin: 0;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      overflow-wrap: anywhere;
    }

    .taskCard {
      display: flex;
      flex-direction: column;
      gap: 10px;

      .taskHeader {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
      }

      .taskTargets {
        margin: 0;
        padding-left: 18px;
        font-size: 12px;
        color: var(--el-text-color-secondary);
        overflow-wrap: anywhere;
      }

      .createTaskButton { align-self: flex-start; }
    }
  }
}

.narrationPreview {
  display: flex;
  flex-direction: column;
  gap: 10px;

  .narrationList {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .narrationItem {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 4px 8px;
    padding: 8px 10px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--el-border-radius-base);
    background: var(--el-fill-color-light);
    cursor: pointer;

    &.selectedItem { border-color: var(--el-color-primary); }
    &:focus-within { outline: 2px solid var(--el-color-primary); outline-offset: 1px; }
  }

  .narrationCheck { margin-top: 3px; }

  .narrationText {
    color: var(--el-text-color-regular);
    font-size: 13px;
    line-height: 1.6;
    overflow-wrap: anywhere;
  }

  .narrationSource {
    grid-column: 2;
    color: var(--el-text-color-secondary);
    font-size: 11px;
    overflow-wrap: anywhere;
  }

  .narrationCount {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .narrationActions,
  .newsExport {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }

  .narrationCard,
  .newsEvidenceList {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--el-border-color-lighter);
}

.newsEvidenceTitle {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--el-text-color-primary);
}

.newsEvidencePendingNote {
  color: var(--el-color-warning-dark-2);
  font-weight: 400;
}

.newsEvidenceItem {
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.newsReceipt {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--el-border-radius-base);
    background: var(--el-bg-color);
    font-size: 12px;
  }

  .narrationPlan {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding-left: 18px;

    li {
      display: flex;
      flex-direction: column;
      gap: 2px;
      color: var(--el-text-color-regular);
      font-size: 12px;
      overflow-wrap: anywhere;
    }

    .narrationSource { grid-column: auto; }
  }

  .newsReceipt {
    :deep(.el-tag) { align-self: flex-start; }

    dl {
      display: grid;
      grid-template-columns: max-content minmax(0, 1fr);
      gap: 4px 10px;
      margin: 0;
    }

    dt { color: var(--el-text-color-secondary); }

    dd {
      margin: 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      overflow-wrap: anywhere;
    }

    .hashValue { word-break: break-all; }
  }

  .taskNotice,
  .previewHint {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    overflow-wrap: anywhere;
  }
}
</style>
