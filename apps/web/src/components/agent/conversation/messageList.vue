<template>
  <div class="messageViewport t-chat t-chat--normal">
    <div ref="messageList" class="messageList t-chat__list" role="region" aria-label="对话消息" tabindex="0" @scroll.passive="onScroll">
      <chat-item v-if="!messages.length && !disabled" role="assistant" variant="text">
        <template #content>
          <section class="welcomeMessage" aria-label="开始新对话">
            <p class="welcomeText">你好，我是 EasyVideoGen 助手，可以开始许愿了</p>
          </section>
        </template>
      </chat-item>
      <div
        v-for="item in displayedMessages"
        :key="item.id"
        :data-message-id="item.id"
        class="messageRow"
        :class="{ userMessage: item.role === 'user', editingMessage: editingId === item.id, compactedMessage: !!item.compacted }"
        :tabindex="messageMenuActions(item).length ? 0 : undefined"
        :aria-keyshortcuts="messageMenuActions(item).length ? 'Shift+F10' : undefined"
        @contextmenu="openMessageMenu(item, $event)"
        @keydown="handleMessageKeydown(item, $event)">
        <div v-if="item.recoveryNotice" class="recoveryNotice" :data-recovery-notice="item.recoveryNotice.kind" role="note">
          <div class="recoveryNoticeHead">
            <icon-alert-triangle :size="14" aria-hidden="true" />
            <span class="recoveryNoticeTitle">{{ item.recoveryNotice.title }}</span>
          </div>
          <p v-if="item.recoveryNotice.hint" class="recoveryNoticeHint">{{ item.recoveryNotice.hint }}</p>
          <details v-if="item.recoveryNotice.detail" class="recoveryNoticeDetail">
            <summary>技术详情</summary>
            <pre>{{ item.recoveryNotice.detail }}</pre>
          </details>
        </div>
        <template v-else>
        <chat-item :role="item.role" :variant="item.role === 'user' ? 'base' : 'text'" :textLoading="!!item.streaming && !compacting && !item.parts?.some(part => part.type === 'tool' || part.content)" animation="moving">
          <template #content>
            <div class="messageContent">
              <span v-if="item.compacted" class="compactedBadge" role="note" title="较早消息已压缩为摘要，本次模型输入不再包含该条原文；下方保留历史供查看">已压缩</span>
              <span v-if="item.role === 'user' && item.delivery?.mode === 'steer'" class="steeringLabel" title="当前任务的补充引导，已完成的操作不会撤销"><icon-corner-down-right :size="14" aria-hidden="true" />引导</span>
              <div v-if="item.report" class="reportHeader"><icon-users-group :size="14" />{{ item.report.name }} 上报</div>
              <div v-if="item.agentMessage" class="reportHeader"><icon-users-group :size="14" />来自 {{ item.agentMessage.fromName }} 的消息</div>
              <!-- ACT: 任务完成通知只呈现事实与产物路径；任务中心是独立业务入口，不在对话里放推进按钮。 -->
              <div v-if="item.taskNotice" class="taskNoticeHeader" role="note">
                <component :is="item.taskNotice.status === 'succeeded' ? IconListCheck : IconAlertTriangle" :size="14" aria-hidden="true" />
                <span class="taskNoticeTitle">{{ taskNoticeTitle(item.taskNotice) }}</span>
              </div>
              <div v-if="item.taskNotice?.resultPaths.length" class="taskNoticePaths">
                <span class="taskNoticePathsLabel">产物</span>
                <code v-for="path in item.taskNotice.resultPaths" :key="path" class="taskNoticePath" :title="path">{{ path }}</code>
              </div>
              <div v-if="item.id.startsWith('warning:')" class="warningHeader" role="note"><icon-alert-triangle :size="14" aria-hidden="true" />需要注意</div>
              <template v-for="part in messagePartRows.get(item.id) ?? []" :key="part.id">
                <chat-reasoning v-if="part.type === 'thinking' && part.content" class="messageReasoning" :collapsed="part.collapsed ?? true" expandIconPlacement="left" @update:collapsed="setPartCollapsed(part, $event)">
                    <template #expandIcon><component :is="(part.collapsed ?? true) ? IconChevronRight : IconChevronDown" :size="14" aria-hidden="true" /></template>
                <template #header>
                  <span class="reasoningHeader">
                    <icon-atom :size="14" />
                    <span>思考</span>
                    <span v-if="mergeCount(part) > 1" class="thinkingCount">×{{ mergeCount(part) }}</span>
                    <span v-if="part.duration !== undefined" class="thinkingDuration">{{ part.duration.toFixed(1) }} 秒</span>
                  </span>
                </template>
                <messageMarkdown v-if="!(part.collapsed ?? true)" :content="part.content" :streaming="!!item.streaming" :directory="directory" />
              </chat-reasoning>
              <toolMessage v-else-if="part.type === 'tool' && !isBrowserTool(part.tool)" v-model:collapsed="part.collapsed" :tool="part.tool" :count="mergeCount(part)" :attempts="partAttempts(part)" :active="isTurnActive(item)" :directory="directory" />
              <messageMarkdown v-else-if="part.type === 'text' && part.content" :content="part.content" :streaming="!!item.streaming" :directory="directory" />
              </template>
              <div v-if="item.attachments?.length" class="messageAttachments">
                <!-- ACT: 以服务端实际发送/回灌结果为准；压缩后重新回灌的附件仍 visible=true，不再只看 message.compacted 强制隐藏。 -->
                <attachmentList
                  :attachments="item.attachments"
                  :directory="directory"
                  :imageInput="imageInput"
                  :contextVisible="messageContextVisible(item)"
                  :contextVisibleFor="attachment => attachmentContextVisible(item, attachment)" />
                <span v-if="attachmentStateNote(item)" class="attachmentStateNote" :class="{ isCompacted: item.compacted || item.attachmentsCompacted }" role="note">{{ attachmentStateNote(item) }}</span>
              </div>
              <div v-if="item.role === 'user'" class="messageText"><mentionContent :content="item.content" :mentions="item.mentions" :directory="directory" /></div>
              <div v-if="item.error" class="messageIssue" :class="{ messageStopped: isStoppedError(item.error) }">
                <span role="status">{{ isStoppedError(item.error) ? "已停止" : "需要调整" }}</span>
                <p v-if="!isStoppedError(item.error)" class="messageIssueReason">{{ errorHint(item.error) }}</p>
                <details v-if="!isStoppedError(item.error)" class="messageIssueDetails">
                  <summary>技术详情</summary>
                  <pre>{{ item.error }}</pre>
                </details>
              </div>
            </div>
          </template>
        </chat-item>
        <browserPanel v-if="browserMessages.tools.has(item.id)" class="browserPreview" :tools="browserMessages.tools.get(item.id)!" :directory="directory" :active="active" :live="item.id === browserMessages.liveMessageId" :interactive="false" :embedded="true" />
        </template>
      </div>
    </div>
  </div>
  <teleport to="body">
    <div v-if="menu" class="messageMenuBackdrop" @pointerdown.self="closeMessageMenu(false)" @contextmenu.prevent>
      <div
        ref="menuElement"
        class="messageContextMenu"
        role="menu"
        aria-label="消息操作"
        :style="{ left: `${menu.x}px`, top: `${menu.y}px` }"
        @keydown="handleMenuKeydown"
        @contextmenu.prevent>
        <button v-if="menuActions.includes('copy')" type="button" class="messageMenuItem" role="menuitem" @click="runMenuAction('copy')">复制</button>
        <button v-if="menuActions.includes('edit')" type="button" class="messageMenuItem" role="menuitem" @click="runMenuAction('edit')">编辑</button>
        <button v-if="menuActions.includes('delete')" type="button" class="messageMenuItem isDanger" role="menuitem" @click="runMenuAction('delete')">删除</button>
      </div>
    </div>
  </teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from "vue";
import { IconAlertTriangle, IconAtom, IconChevronDown, IconChevronRight, IconCornerDownRight, IconListCheck, IconUsersGroup } from "@tabler/icons-vue";
import browserPanel from "@easyvideogen/tool-browser/panel";
import { isBrowserTool } from "@easyvideogen/tool-browser/client";
import type { AgentToolCall, AgentTaskNotice } from "@easyvideogen/server/agent/types";
import { writeClipboardText } from "@/lib/clipboard";
import chatItem from "@tdesign-vue-next/chat/es/chat-item";
import chatReasoning from "@tdesign-vue-next/chat/es/chat-reasoning";
import messageMarkdown from "@/components/messageMarkdown.vue";
import attachmentList from "../attachmentList.vue";
import mentionContent from "../mentionContent.vue";
import { mentionPlainText } from "../mentionText";
import toolMessage from "../toolMessage.vue";
import { toolSucceeded } from "../toolOutcome";
import { describeNodeError } from "@easyvideogen/node-shared/nodeErrorAdvice";
import type { AgentAttachment, AgentMessage, AgentMessagePart } from "../types";
import "tdesign-vue-next/es/style/index.css";
import "@tdesign-vue-next/chat/es/style/index.css";

const generationTools = new Set(["generateImage", "generateVideo", "generateMediaBatch"]);
const props = defineProps<{ messages: AgentMessage[]; directory?: string; active: boolean; disabled: boolean; locked: boolean; busy: boolean; remoteRunning: boolean; compacting: boolean; editingId?: string; imageInput?: "supported" | "unsupported" | "unknown" }>();
const emit = defineEmits<{ edit: [message: AgentMessage]; delete: [message: AgentMessage]; atLatestChange: [atLatest: boolean] }>();
// ACT: 附件可见性以服务端实际发送/卸载结果为准；每个附件单独判断，旧投影缺少 per-attachment 字段时才回退消息级。
function attachmentContextVisible(message: AgentMessage, attachment: AgentAttachment): boolean | null {
  // ACT: 附件已回灌/实际进入本轮模型输入（visible=true）优先于消息级 compacted：原文可被摘要，附件仍真实可见。
  if (attachment.visible === true) return true;
  if (message.compacted || message.attachmentsCompacted) return false;
  return typeof attachment.visible === "boolean" ? attachment.visible : message.attachmentsVisible ?? null;
}

// ACT: 旧 attachmentList 调用方只看消息级 contextVisible：所有附件都明确可见（如压缩后回灌）时展示为可见，否则仍按压缩不可见。
function messageContextVisible(message: AgentMessage): boolean | null {
  const attachments = message.attachments ?? [];
  if (attachments.length && attachments.every(attachment => attachment.visible === true)) return true;
  if (message.compacted || message.attachmentsCompacted) return false;
  return message.attachmentsVisible ?? null;
}

function attachmentStateNote(message: AgentMessage) {
  const attachments = message.attachments ?? [];
  if (!attachments.length) return "";
  const states = attachments.map(attachment => ({
    visible: attachmentContextVisible(message, attachment) !== false,
    offloaded: attachment.offloaded === true || (attachment.offloaded === undefined && message.attachmentsVisible === false),
    // ACT: 计划发送/发送未确认与未卸载的未发送分开提示，不能把已上传的图说成“未进入模型输入”。
    pending: attachment.imagePlanned === true && attachment.imageSent !== true && attachment.offloaded !== true,
    unsent: attachment.imageSent === false && attachment.imagePlanned !== true && attachment.offloaded !== true,
  }));
  if (states.every(item => item.visible)) return "";
  if (message.compacted || message.attachmentsCompacted) {
    // ACT: 压缩后部分/全部附件重新回灌时以附件级 visible 为准；只有未回灌的才提示“不再包含”。
    return states.some(item => item.visible)
      ? "部分附件已压缩：本次模型输入不包含被压缩的附件"
      : "已压缩：本次模型输入不再包含这些附件";
  }
  if (states.some(item => item.pending)) {
    return states.every(item => item.pending)
      ? "附件发送尚未确认：在请求确认前不视为已进入本轮模型输入"
      : "部分附件发送尚未确认：未确认的附件不视为已进入本轮模型输入";
  }
  if (states.some(item => item.unsent)) {
    return states.every(item => item.unsent)
      ? "附件未发送：没有进入本轮模型输入"
      : "部分附件未发送：没有进入本轮模型输入";
  }
  if (states.some(item => item.visible)) {
    return states.some(item => !item.visible && item.offloaded)
      ? "部分附件已移出本轮：本次模型输入不包含被移出的附件"
      : "部分附件未进入本轮模型输入";
  }
  return states.some(item => item.offloaded)
    ? "已移出本轮：本次模型输入不包含这些附件"
    : "本次模型输入不包含这些附件";
}

const taskKindLabels: Record<AgentTaskNotice["taskKind"], string> = { image: "图片任务", video: "视频任务", audio: "音频任务", node: "节点任务" };
// ACT: 标题只给用户可辨认的类型与短 ID；完整编号在任务中心与可选择的原文里核对。
function taskNoticeTitle(notice: AgentTaskNotice) {
  const taskId = notice.taskId ? ` ${notice.taskId.slice(0, 8)}` : "";
  return `${notice.status === "succeeded" ? "任务完成" : "任务失败"}：${taskKindLabels[notice.taskKind]}${taskId}`;
}
const browserMessages = computed(() => {
  const groups = new Map<string, { id: string; tools: AgentToolCall[] }>();
  const taskIds = new Map<string, string>();
  let turnId: string | undefined;
  let liveMessageId: string | undefined;
  for (const message of props.messages) {
    if (message.role === "user") {
      const userId = message.entryId ?? message.id;
      const taskId = message.delivery?.taskMessageId ?? userId;
      taskIds.set(userId, taskId);
      if (taskId !== turnId) {
        turnId = taskId;
        liveMessageId = undefined;
      }
      continue;
    }
    const taskId = message.delivery?.taskMessageId ?? (message.replyTo ? taskIds.get(message.replyTo) ?? message.replyTo : undefined);
    if (taskId && taskId !== turnId) {
      turnId = taskId;
      liveMessageId = undefined;
    }
    const tools = message.parts?.flatMap(part => part.type === "tool" && isBrowserTool(part.tool) ? [part.tool] : []);
    if (!tools?.length) continue;
    const replyId = turnId ?? message.id;
    let group = groups.get(replyId);
    if (!group) { group = { id: message.id, tools: [] }; groups.set(replyId, group); }
    group.tools.push(...tools);
    liveMessageId = group.id;
  }
  return { tools: new Map([...groups.values()].map(group => [group.id, group.tools])), liveMessageId };
});
// 同轮浏览器调用共用该轮首条浏览器消息底部的画面，原始工具记录仍完整保留。
// ACT: 同一回合内相邻的工具尝试按「逻辑操作」归组；失败不删除，只把同一次操作的重试收进同一条记录。
type DisplayMessage = AgentMessage & { grouped?: boolean };
type DisplayPart = AgentMessagePart & { count?: number };
type ToolPart = Extract<DisplayPart, { type: "tool" }> & { attempts?: AgentToolCall[] };
type ToolGroup = { part: ToolPart; key: string; attempts: AgentToolCall[]; messageId: string };
type ThinkingPart = Extract<DisplayPart, { type: "thinking" }>;
const mergeableTool = (tool: AgentToolCall) => !isBrowserTool(tool) && tool.name !== "askUser" && tool.name !== "subAgent";
const mergeablePart = (part: AgentMessagePart) => part.type === "thinking"
  || (part.type === "tool" && mergeableTool(part.tool) && part.tool.status !== "error" && part.tool.status !== "interrupted");

// ACT: 轮次边界使用已有的 replyTo/taskMessageId，不再只靠用户消息出现与否。
const messageTurnKey = (message: AgentMessage) => message.delivery?.taskMessageId ?? message.replyTo ?? message.entryId ?? message.id;
// ACT: 只有仍在接收的回合才是「处理中」；历史回合里残留的 running 状态不能再显示为正在处理。
const runningTurnKey = computed(() => {
  const streaming = props.messages.findLast(message => message.role === "assistant" && message.streaming);
  if (streaming) return messageTurnKey(streaming);
  if (!props.busy && !props.remoteRunning) return undefined;
  const lastUser = props.messages.findLast(message => message.role === "user");
  return lastUser ? messageTurnKey(lastUser) : undefined;
});
const isTurnActive = (message: AgentMessage) => runningTurnKey.value !== undefined && messageTurnKey(message) === runningTurnKey.value;
const partAttempts = (part: DisplayPart) => part.type === "tool" ? (part as ToolPart).attempts : undefined;

// ACT: 历史快照里每次工具调用都是一条独立助手消息；同一轮内连续的「思考/工具」消息并成一条，避免重新打开对话后又刷屏。
function canJoinToolMessage(previous: DisplayMessage, next: AgentMessage) {
  const joinable = (message: AgentMessage) => message.role === "assistant"
    && !message.error && !message.report && !message.agentMessage && !message.attachments?.length
    && !!message.parts?.length && message.parts.every(mergeablePart) && message.parts.some(part => part.type === "tool");
  return joinable(previous) && joinable(next) && messageTurnKey(previous) === messageTurnKey(next);
}

// ACT: 逻辑操作键只用于同一回合内的相邻归组，不改变原始工具记录；拿不到业务标识时退回稳定参数，避免误合并。
function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  const record = recordValue(value);
  if (!record) return value;
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, stableValue(record[key])]));
}
function stableArgs(value: unknown) {
  try { return JSON.stringify(stableValue(value ?? {})); } catch { return String(value); }
}
function toolOperation(tool: AgentToolCall): { key: string; correctionOnly: boolean } {
  const args = recordValue(tool.args);
  if (tool.name === "askUser") {
    // ACT: 只认调用方显式传入的 requestId；运行时补在 question 事件里的 requestId 是每次随机生成的，拿它归组会拆散纠正链。
    const requestId = stringValue(args?.requestId);
    if (requestId) return { key: `askUser:request:${requestId}`, correctionOnly: false };
    // ACT: 没有 requestId 时只按相邻同标题的纠正链归组；同标题的两次成功询问仍是两次独立操作。
    return { key: `askUser:title:${stringValue(tool.question?.title) ?? stringValue(args?.title) ?? ""}`, correctionOnly: true };
  }
  if (tool.name === "nodeTools") {
    const nested = recordValue(args?.args);
    const nodeId = stringValue(args?.nodeId) ?? stringValue(nested?.nodeId);
    const functionName = stringValue(args?.name) ?? stringValue(nested?.name);
    if (nodeId || functionName) return { key: `nodeTools:${nodeId ?? ""}:${functionName ?? ""}`, correctionOnly: false };
    return { key: `nodeTools:args:${stableArgs(tool.args)}`, correctionOnly: false };
  }
  if (["generateImage", "generateVideo", "generateMediaBatch"].includes(tool.name)) {
    const shotId = stringValue(args?.shotId) ?? stringValue(recordValue(args?.shotPlan)?.shotId);
    const targetNodeId = stringValue(args?.targetNodeId);
    if (tool.name === "generateMediaBatch") {
      const requests = Array.isArray(args?.requests) ? args.requests : [];
      const shots = requests.map(request => {
        const item = recordValue(request);
        return stringValue(item?.shotId) ?? stringValue(recordValue(item?.shotPlan)?.shotId);
      });
      const mediaType = stringValue(args?.mediaType) ?? "";
      // ACT: 只有整批都带镜头 ID 时才按镜头归组；部分缺 ID 的批次退回稳定参数，避免把不同批次误并成一次。
      if (requests.length && shots.every((shotId): shotId is string => !!shotId)) {
        return { key: `generateMediaBatch:${mediaType}:shots:${[...new Set(shots)].sort().join("|")}:${requests.length}`, correctionOnly: false };
      }
      if (targetNodeId) return { key: `generateMediaBatch:${mediaType}:target:${targetNodeId}`, correctionOnly: false };
      return { key: `generateMediaBatch:${mediaType}:args:${stableArgs(tool.args)}`, correctionOnly: false };
    }
    if (shotId) return { key: `${tool.name}:shot:${shotId}`, correctionOnly: false };
    if (targetNodeId) return { key: `${tool.name}:target:${targetNodeId}`, correctionOnly: false };
  }
  return { key: `${tool.name}:args:${stableArgs(tool.args)}`, correctionOnly: false };
}

const groupedMessages = computed<DisplayMessage[]>(() => {
  const rows: DisplayMessage[] = [];
  for (const message of props.messages) {
    const previous = rows.at(-1);
    if (previous && canJoinToolMessage(previous, message)) {
      previous.parts = [...(previous.parts ?? []), ...(message.parts ?? [])];
      previous.streaming = previous.streaming || message.streaming;
      previous.grouped = true;
      continue;
    }
    rows.push({ ...message, parts: message.parts ? [...message.parts] : undefined });
  }
  return rows;
});

// ACT: 合成块按首条调用的 part 对象复用，组内更新时只替换最新状态，展开状态和列表高度都保持不变；WeakMap 随消息释放。
const mergedToolParts = new WeakMap<AgentMessagePart, ToolPart>();
const mergedThinkingParts = new WeakMap<AgentMessagePart, ThinkingPart>();
// ACT: 合并次数放在非响应式 WeakMap 里，computed 只做统计、不写任何响应式状态；
// 模板通过 mergeCount(part) 读取。这样 computed 求值期间没有任何写操作，不会触发渲染。
const mergeCounts = new WeakMap<DisplayPart, number>();
const mergeCount = (part: DisplayPart) => mergeCounts.get(part) ?? (part.type === "tool" ? part.count ?? 1 : 1);
// ACT: 分组只在一个轮次内发生（相邻关系在轮次边界重置），因此可以按轮次缓存：
// 稳定轮次直接复用 rows，只重算当前变化轮次；不再每次流式增量都扫描全部历史消息。
let partRowCache = new Map<string, Map<string, DisplayPart[]>>();
function partSignature(part: AgentMessagePart) {
  if (part.type === "tool") {
    // ACT: 已结束工具的 args 不会再变；只把运行中的 args 纳入签名，避免长会话每次流式更新都序列化大参数。
    const args = part.tool.status === "running" && part.tool.args ? JSON.stringify(part.tool.args) : "";
    return `tool:${part.id}:${part.tool.status}:${part.tool.result?.length ?? 0}:${args}:${part.tool.question?.callId ?? ""}`;
  }
  return part.type === "text"
    ? `text:${part.id}:${part.content.length}`
    : `thinking:${part.id}:${part.content.length}:${part.collapsed ? 1 : 0}:${part.duration ?? ""}`;
}
function turnSignature(turn: DisplayMessage[]) {
  return `${messageTurnKey(turn[0])}|${turn.map(message => `${message.id}:${message.role}:${message.error ?? ""}:${message.report?.file ?? ""}:${message.agentMessage?.fromFile ?? ""}:${message.attachments?.length ?? 0}:${(message.parts ?? []).map(partSignature).join(",")}`).join(";")}`;
}
function computeTurnRows(turn: DisplayMessage[]) {
  const rows = new Map<string, DisplayPart[]>();
  // ACT: 同一逻辑操作的重试可以跨越中间的其他调用；按 key 找回未成功的组，避免中途失败留下独立错误卡片。
  const toolGroups: ToolGroup[] = [];
  const toolGroupsByKey = new Map<string, ToolGroup>();
  const thinkingGroups: { part: ThinkingPart; parts: AgentMessagePart[] }[] = [];
  let currentTool: ToolGroup | undefined;
  let thinking: { part: ThinkingPart; parts: AgentMessagePart[] } | undefined;
  const flushThinking = () => {
    if (!thinking) return;
    thinkingGroups.push(thinking);
    thinking = undefined;
  };
  const breakAdjacency = () => {
    currentTool = undefined;
    flushThinking();
  };
  // ACT: 与工具卡片共用同一套真实产物标准；部分生成/等待确认/取消/状态不明都不能被旧成功封口。
  const groupSucceeded = (group: ToolGroup) => {
    const latest = group.attempts.at(-1);
    return !!latest && toolSucceeded(latest);
  };
  for (const message of turn) {
    // 消息级错误、上报、队友消息和附件都在工具内容之外形成可见分隔。
    if (message.error || message.report || message.agentMessage || message.attachments?.length) breakAdjacency();
    const next: DisplayPart[] = [];
    if (message.role !== "assistant") {
      breakAdjacency();
      next.push(...(message.parts ?? []));
      rows.set(message.id, next);
      continue;
    }
    for (const part of message.parts ?? []) {
      if (part.type === "thinking" && part.content) {
        // 思考不是一次业务操作：保留思考展示，但不切断前后相邻的工具尝试，否则纠正链会被拆成多条。
        if (!thinking) {
          let merged = mergedThinkingParts.get(part);
          if (!merged) {
            merged = reactive<ThinkingPart>({ id: `thinkingGroup:${part.id}`, type: "thinking", content: "", collapsed: true });
            mergedThinkingParts.set(part, merged);
          }
          thinking = { part: merged, parts: [] };
          next.push(merged);
        }
        thinking.parts.push(part);
        continue;
      }
      if (part.type === "tool" && isBrowserTool(part.tool)) {
        // 浏览器工具共用首个消息底部的共享面板，不参与普通工具次数合并；面板本身就是可见分隔。
        breakAdjacency();
        continue;
      }
      if (part.type === "tool" && part.tool.name === "subAgent") {
        breakAdjacency();
        next.push(part);
        continue;
      }
      if (part.type === "tool") {
        flushThinking();
        const operation = toolOperation(part.tool);
        const previous = toolGroupsByKey.get(operation.key);
        const adjacent = !!previous && previous === currentTool;
        const succeeded = !!previous && groupSucceeded(previous);
        // ACT: 生成类操作一旦完整成功就封口；成功后的再次生成是新的业务操作，不能并进旧组被旧成功掩盖。
        const sealed = !!previous && ((generationTools.has(part.tool.name) && succeeded)
          || (operation.correctionOnly && succeeded)
          || (!adjacent && succeeded));
        if (previous && !sealed) {
          // 同一逻辑操作的重试：只更新组的真实状态，不新增可见行；原始尝试保留在 attempts 里供技术详情展开。
          if (!adjacent) {
            const previousRow = previous.messageId === message.id ? next : rows.get(previous.messageId);
            const index = previousRow?.indexOf(previous.part) ?? -1;
            if (index >= 0) previousRow!.splice(index, 1);
            previous.messageId = message.id;
            next.push(previous.part);
          }
          previous.attempts.push(part.tool);
          previous.part.tool = part.tool;
          currentTool = previous;
          continue;
        }
        let merged = mergedToolParts.get(part);
        if (!merged) {
          merged = reactive<ToolPart>({ id: `toolGroup:${part.id}`, type: "tool", tool: part.tool, count: 1, attempts: [] });
          mergedToolParts.set(part, merged);
        } else {
          merged.tool = part.tool;
        }
        const group = { part: merged, key: operation.key, attempts: [part.tool], messageId: message.id };
        currentTool = group;
        toolGroups.push(group);
        toolGroupsByKey.set(operation.key, group);
        next.push(merged);
        continue;
      }
      breakAdjacency();
      next.push(part);
    }
    rows.set(message.id, next);
  }
  flushThinking();
  for (const group of toolGroups) {
    // 组内展示最新一次的真实状态；次数与全部原始尝试交给 toolMessage 判断「已完成 / 处理中 / 需要调整 / 已停止」。
    group.part.tool = group.attempts.at(-1)!;
    group.part.attempts = group.attempts;
    mergeCounts.set(group.part, group.attempts.length);
  }
  for (const group of thinkingGroups) {
    // ACT: 内容与时长都按本组 parts 重新生成，写前比较，重复求值不会叠加重复文本。
    const content = group.parts.map(item => item.type === "thinking" ? item.content : "").filter(Boolean).join("\n\n");
    const durations = group.parts.map(item => item.type === "thinking" ? item.duration : undefined).filter((value): value is number => value !== undefined);
    const duration = durations.length ? Math.round(durations.reduce((sum, value) => sum + value, 0) * 10) / 10 : undefined;
    if (group.part.content !== content) group.part.content = content;
    if (group.part.duration !== duration) group.part.duration = duration;
    mergeCounts.set(group.part, group.parts.length);
  }
  return rows;
}
const messagePartRows = computed(() => {
  const rows = new Map<string, DisplayPart[]>();
  const turns: DisplayMessage[][] = [];
  let currentTurn: string | undefined;
  for (const message of groupedMessages.value) {
    const turn = messageTurnKey(message);
    if (turn !== currentTurn) {
      turns.push([]);
      currentTurn = turn;
    }
    turns.at(-1)!.push(message);
  }
  const nextCache = new Map<string, Map<string, DisplayPart[]>>();
  for (const turn of turns) {
    const key = turnSignature(turn);
    const cached = partRowCache.get(key);
    if (cached) {
      for (const [id, parts] of cached) rows.set(id, parts);
      nextCache.set(key, cached);
      continue;
    }
    const computedRows = computeTurnRows(turn);
    for (const [id, parts] of computedRows) rows.set(id, parts);
    nextCache.set(key, computedRows);
  }
  partRowCache = nextCache;
  return rows;
});

const displayedMessages = computed<DisplayMessage[]>(() => groupedMessages.value.filter(message => {
  if (browserMessages.value.tools.has(message.id) || message.role === "user" || message.error || message.report || message.agentMessage || message.attachments?.length) return true;
  // 空消息要保留，流式回复在首个片段到达前还没有 parts；只有「原本有 part 但都被合并掉」才隐藏整条消息。
  if (!message.parts?.length) return true;
  return (messagePartRows.value.get(message.id)?.length ?? 0) > 0;
}));
// ACT: chat-reasoning 的 collapsed 默认 false 且按受控处理，必须回写父状态：
// 不回写就会「点开被同步回合、内容永远不渲染」；写前比较，避免无变化时触发父渲染。
function setPartCollapsed(part: DisplayPart, collapsed: boolean) {
  if (part.type !== "thinking") return;
  if ((part.collapsed ?? true) !== collapsed) part.collapsed = collapsed;
}

// ACT: 历史助手快照可能只带 text parts 而 content 为空；复制入口从 parts 重建正文，不因缺 content 消失。
function messageCopyText(message: AgentMessage) {
  if (message.content?.trim()) return message.role === "user" ? mentionPlainText(message.content, message.mentions) : message.content;
  return (message.parts ?? []).flatMap(part => part.type === "text" && part.content ? [part.content] : []).join("\n\n");
}

// 用户停止与任务取消不是软件错误，消息级提示也不再使用红色告警样式。
function isStoppedError(message: string) {
  return /已停止|已取消|stopped|cancelled|canceled/i.test(message);
}

/** ACT: 主视图只给一句可操作的原因，原始异常留在技术详情里。 */
function errorHint(message: string) {
  return describeNodeError(message).hint;
}

type MessageMenuAction = "copy" | "edit" | "delete";
const menu = ref<{ item: DisplayMessage; x: number; y: number }>();
const menuElement = ref<HTMLElement>();
const menuActions = computed<MessageMenuAction[]>(() => menu.value ? messageMenuActions(menu.value.item) : []);

// ACT: 聊天正文不挂常驻或悬停操作条；编辑与删除只通过用户主动的右键/键盘上下文菜单进入。
function messageMenuActions(item: DisplayMessage): MessageMenuAction[] {
  if (item.recoveryNotice || item.role === "system" || item.id === props.editingId) return [];
  const actions: MessageMenuAction[] = [];
  if (messageCopyText(item)) actions.push("copy");
  if (item.role === "user" && !item.streaming && !item.grouped && props.editingId === undefined && !props.locked && !props.remoteRunning) actions.push("edit");
  if (!item.streaming && !item.grouped && !item.report && !item.agentMessage && !props.locked && !props.remoteRunning) actions.push("delete");
  return actions;
}

function menuPosition(x: number, y: number, count: number) {
  const width = 164;
  const height = count * 34 + 16;
  const maxX = typeof window === "undefined" ? x : window.innerWidth - width - 8;
  const maxY = typeof window === "undefined" ? y : window.innerHeight - height - 8;
  return { x: Math.max(8, Math.min(x, maxX)), y: Math.max(8, Math.min(y, maxY)) };
}

function focusMenuItem(index: number) {
  const items = menuElement.value?.querySelectorAll<HTMLElement>('[role="menuitem"]');
  if (!items?.length) return;
  items[(index + items.length) % items.length]!.focus();
}

function openMessageMenu(item: DisplayMessage, event: MouseEvent) {
  // ACT: 输入框、文本域等自带右键菜单的控件保持浏览器原生行为，不用消息菜单覆盖。
  if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable='true'], [role='textbox'], [role='combobox']")) return;
  // ACT: 已选中消息文字时保留浏览器原生右键复制，不清掉用户的选择。
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && selection.toString().trim()
    && event.currentTarget instanceof Node && event.currentTarget.contains(selection.anchorNode)) return;
  const actions = messageMenuActions(item);
  if (!actions.length) return;
  event.preventDefault();
  event.stopPropagation();
  menu.value = { item, ...menuPosition(event.clientX, event.clientY, actions.length) };
  void nextTick(() => focusMenuItem(0));
}

function handleMessageKeydown(item: DisplayMessage, event: KeyboardEvent) {
  if (event.target !== event.currentTarget) return;
  if (!(event.shiftKey && event.key === "F10") && event.key !== "ContextMenu") return;
  const actions = messageMenuActions(item);
  if (!actions.length) return;
  event.preventDefault();
  event.stopPropagation();
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  menu.value = { item, ...menuPosition(rect.left + 16, rect.top + 16, actions.length) };
  void nextTick(() => focusMenuItem(0));
}

function handleMenuKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeMessageMenu(true);
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const items = [...(menuElement.value?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    focusMenuItem(items.indexOf(document.activeElement as HTMLElement) + (event.key === "ArrowDown" ? 1 : -1));
    return;
  }
  if (event.key === "Tab") {
    event.preventDefault();
    closeMessageMenu(true);
  }
}

function closeMessageMenu(restoreFocus: boolean) {
  const item = menu.value?.item;
  menu.value = undefined;
  if (!restoreFocus || !item) return;
  void nextTick(() => document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(item.id)}"]`)?.focus());
}

async function runMenuAction(action: MessageMenuAction) {
  const item = menu.value?.item;
  // ACT: 复制后回到原消息；编辑/删除由输入框或确认框接管焦点，不在关闭菜单时抢回。
  closeMessageMenu(action === "copy");
  if (!item) return;
  if (action === "copy") {
    // ACT: 原生写入已发出但响应丢失时结果未知，只在诊断日志保留异常，不冒充成功或失败。
    try { await writeClipboardText(messageCopyText(item)); } catch (error) { console.warn("[复制] 明确失败", error); }
  } else if (action === "edit") emit("edit", item);
  else emit("delete", item);
}

const messageList = ref<HTMLDivElement>();
const atLatestMessage = ref(true);
let messageListInitialized = false;
// ACT: 普通流式列表。虚拟列表（10-21 引入）+ 每帧测量 + onChange 回写响应式状态，
// 与 tdesign 折叠的 emit 往返叠在一起形成「渲染 ↔ 测量 ↔ 再渲染」的强耦合，
// 长对话/流式时直接撞上 Vue 的递归更新上限。这里整层撤掉：只保留一次滚动跟随，
// 不再在渲染周期里读布局、不再由测量回写状态。长对话如需再优化，另起独立方案。

// ACT: 是否停在底部只由滚动事件决定（写前比较），不参与渲染期间的任何计算。
function onScroll(event: Event) {
  const element = event.currentTarget as HTMLDivElement;
  const atEnd = element.scrollHeight - element.scrollTop - element.clientHeight <= 48;
  if (atEnd !== atLatestMessage.value) atLatestMessage.value = atEnd;
}

function scrollToLatest() {
  const element = messageList.value;
  if (!element) return;
  element.scrollTop = element.scrollHeight;
  if (!atLatestMessage.value) atLatestMessage.value = true;
}
watch(atLatestMessage, value => emit("atLatestChange", value));
watch(menuActions, actions => { if (menu.value && !actions.length) closeMessageMenu(false); });
defineExpose({ scrollToLatest });

// ACT: 末条消息的正文、工具结果、提问状态变化都可能改变可视高度；用签名覆盖这些变化，
// 同时仍由 atLatestMessage 保证用户上翻后不强制回底。
const lastMessageLayoutKey = computed(() => {
  const message = props.messages.at(-1);
  if (!message) return "";
  return [
    message.content?.length ?? 0,
    message.streaming ? 1 : 0,
    ...(message.parts ?? []).map(part => part.type === "tool"
      ? `tool:${part.tool.id}:${part.tool.status}:${part.tool.result?.length ?? 0}:${part.tool.question?.callId ?? ""}:${part.tool.question?.deadline ?? ""}`
      : part.type === "text"
        ? `text:${part.content.length}`
        : `thinking:${part.content.length}:${part.collapsed ? 1 : 0}`),
  ].join("|");
});
// 流式内容增长时跟随到底部；每次改动只改一次 scrollTop，不触发测量。
watch(
  [() => props.messages.length, () => lastMessageLayoutKey.value],
  async () => {
    if (!props.active || !atLatestMessage.value) return;
    await nextTick();
    if (props.active && atLatestMessage.value) scrollToLatest();
  },
  { flush: "post" },
);

watch([() => props.active, messageList], async ([active, element]) => {
  if (!active || !element) return;
  await nextTick();
  if (!props.active) return;
  if (!messageListInitialized || atLatestMessage.value) element.scrollTop = element.scrollHeight;
  messageListInitialized = true;
}, { immediate: true, flush: "post" });
</script>

<style lang="scss">
.agentConversation {
  .messageViewport {
    flex: 1;
    min-height: 0;

    .messageList {
      overflow-anchor: none;
      scrollbar-gutter: stable;
    }

    .welcomeMessage {
      padding: 28px 16px 16px;
      color: var(--el-text-color-primary);

      .welcomeText { margin: 0; font-size: 15px; line-height: 1.7; }
    }

    .messageRow {
      width: 100%;
      box-sizing: border-box;
      padding: 0 12px 12px;
      border-radius: var(--ui-radius);
      outline: none;
      user-select: text;

      &:focus-visible {
        outline: 2px solid var(--el-color-primary);
        outline-offset: -2px;
      }

      .browserPreview { margin-top: 6px; }

      &.compactedMessage.userMessage .compactedBadge { align-self: flex-end; }

      &.editingMessage .t-chat__inner.user .t-chat__content .t-chat__detail {
        width: 100%;
        max-width: 100%;
        padding: 0;
        background: transparent;
      }
    }

    // ACT: 恢复阻断/等待/跟随只在消息流内出现一次，不占顶部、不固定悬浮；原因折叠进技术详情。
    .recoveryNotice {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin: 0 12px 12px;
      padding: 8px 10px;
      border: 1px solid var(--el-color-warning-light-5);
      border-radius: 10px;
      background: var(--el-color-warning-light-9);
      color: var(--el-text-color-primary);
      font-size: 12px;
      line-height: 18px;

      .recoveryNoticeHead {
        display: flex;
        align-items: flex-start;
        gap: 6px;
        color: var(--el-color-warning-dark-2);
        font-weight: 600;
      }

      .recoveryNoticeTitle { flex: 1; min-width: 0; }
      .recoveryNoticeHint { margin: 0; color: var(--el-text-color-regular); }

      .recoveryNoticeDetail {
        summary { cursor: pointer; color: var(--el-text-color-secondary); }

        pre {
          max-height: 180px;
          margin: 4px 0 0;
          padding: 6px 8px;
          overflow: auto;
          border: 1px solid var(--el-border-color-lighter);
          border-radius: var(--ui-radius);
          background: var(--el-bg-color);
          color: var(--el-text-color-regular);
          font: inherit;
          font-size: 12px;
          white-space: pre-wrap;
          overflow-wrap: anywhere;
        }
      }

    }

    .t-chat__inner {
      margin-bottom: 0;

      .t-chat__content {
        min-width: 0;
        padding-top: 0;

        .t-chat__detail {
          width: 100%;
          max-width: 100%;
          padding: 0;
        }
      }

      &.user .t-chat__content .t-chat__detail {
        width: auto;
        max-width: 80%;
        padding: 6px 10px;
        border-radius: calc(var(--ui-radius) * 1.25);
        background: color-mix(in srgb, var(--el-text-color-secondary) 12%, var(--el-bg-color));
      }

      &.system .messageContent {
        color: var(--td-text-color-disabled);
      }
    }

    .messageContent {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
      overflow-wrap: anywhere;
      color: var(--el-text-color-primary);

      .steeringLabel {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        align-self: flex-start;
        color: var(--el-text-color-secondary);
        font-size: 12px;
        line-height: 18px;
      }

      .messageReasoning {
        padding-top: 0;

        .t-collapse-panel__wrapper {
          background: transparent;

          .t-collapse-panel__header {
            padding: 2px 0;
            font-size: 13px;
            line-height: 20px;
          }

          .t-collapse-panel__icon {
            width: 16px;
            height: 20px;
            margin-right: 6px;
            color: var(--el-text-color-secondary);
          }

          .t-collapse-panel__body {
            background: transparent;

            .t-collapse-panel__content {
              padding: 4px 0 4px 22px;
              background: transparent;
              color: var(--el-text-color-secondary);
            }
          }
        }
      }

      .reasoningHeader {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        color: var(--el-text-color-secondary);

        .thinkingDuration {
          font-variant-numeric: tabular-nums;
        }

        .thinkingCount {
          font-variant-numeric: tabular-nums;
          color: var(--el-text-color-placeholder);
        }
      }

      .messageText {
        white-space: pre-wrap;
        font-size: 13px;
        line-height: 1.6;
      }

      .compactedBadge {
        align-self: flex-start;
        padding: 0 6px;
        border: 1px solid var(--el-border-color-lighter);
        border-radius: 999px;
        background: var(--el-fill-color-lighter);
        color: var(--el-text-color-secondary);
        font-size: 11px;
        line-height: 18px;
      }

      .messageAttachments {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }

      .attachmentStateNote {
        align-self: flex-start;
        color: var(--el-color-warning-dark-2);
        font-size: 11px;
        line-height: 16px;
      }

      .attachmentStateNote.isCompacted { color: var(--el-text-color-secondary); }

      .messageIssue {
        color: var(--el-text-color-secondary);
        font-size: 12px;

        .messageIssueReason {
          margin: 4px 0 0;
          color: var(--el-text-color-regular);
          line-height: 1.6;
        }

        summary { cursor: pointer; }

        pre {
          max-height: 160px;
          margin: 4px 0 0;
          padding: 8px;
          overflow: auto;
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          color: var(--el-text-color-regular);
          background: var(--el-fill-color-light);
          border: 1px solid var(--el-border-color-lighter);
          border-radius: var(--ui-radius);
        }
      }

      .messageStopped {
        color: var(--el-text-color-secondary);
      }

      .reportHeader {
        display: flex;
        align-items: center;
        gap: 6px;
        color: var(--el-text-color-secondary);
        font-size: 12px;
      }

      .warningHeader {
        display: flex;
        align-items: center;
        gap: 6px;
        color: var(--el-color-warning-dark-2);
        font-size: 12px;
      }

      .taskNoticeHeader {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        color: var(--el-text-color-secondary);
        font-size: 12px;

        .taskNoticeTitle { color: var(--el-text-color-primary); }
      }

      .taskNoticePaths {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        color: var(--el-text-color-secondary);
        font-size: 12px;

        .taskNoticePathsLabel { flex-shrink: 0; }

        .taskNoticePath {
          max-width: 100%;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          color: var(--el-text-color-regular);
        }
      }

      .messageMarkdown {
        display: block;
        min-width: 0;
        max-width: 100%;
        font-size: 13px;
        line-height: 1.6;
      }
    }
  }
}

.messageMenuBackdrop {
  position: fixed;
  inset: 0;
  z-index: 3000;
}

.messageContextMenu {
  position: fixed;
  display: flex;
  flex-direction: column;
  min-width: 148px;
  padding: 6px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 10px;
  background: var(--el-bg-color-overlay);
  box-shadow: var(--el-box-shadow-light);

  .messageMenuItem {
    display: flex;
    align-items: center;
    width: 100%;
    height: 32px;
    padding: 0 10px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--el-text-color-primary);
    font: inherit;
    font-size: 13px;
    text-align: left;
    cursor: pointer;

    &:hover,
    &:focus-visible {
      background: var(--el-fill-color-light);
      outline: none;
    }

    &.isDanger { color: var(--el-color-warning-dark-2); }
  }
}
</style>
