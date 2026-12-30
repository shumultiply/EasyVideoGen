<template>
  <el-button :icon="IconPlayerTrackNext" text :disabled="disabled || !player?.ready || player?.capturing || busy" title="以本镜头尾帧作为下一镜头首帧" @click.stop="open">
    尾帧接下一镜头
  </el-button>
  <el-dialog v-model="visible" title="尾帧作为下一镜头首帧" width="420px" append-to-body :close-on-click-modal="!busy" :close-on-press-escape="!busy" :show-close="!busy">
    <div class="continuationForm nodrag nopan nowheel" @pointerdown.stop @keydown.stop>
      <p>截取当前视频的尾帧，作为下一个镜头开始时的画面。</p>
      <label for="continuationTarget">下一镜头</label>
      <el-select id="continuationTarget" v-model="targetId" :disabled="busy" aria-label="选择下一镜头">
        <el-option v-for="target in targets" :key="target.id" :value="target.id" :label="target.data.label || '视频镜头'" />
        <el-option value="" label="新建下一镜头" />
      </el-select>
      <p v-if="replacesReferences" class="referenceNotice">将替换该镜头的参考媒体连线，保留已设置的尾帧、文本和提示词。原素材仍保留在画布中。</p>
      <p v-else class="hint">设置完成后，可编辑下一镜头的提示词并生成视频。</p>
    </div>
    <template #footer>
      <el-button :disabled="busy" @click="visible = false">取消</el-button>
      <el-button type="primary" :loading="busy" :disabled="disabled || !player?.ready" @click="apply">设置首帧</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onScopeDispose, ref } from "vue";
import { useNode, useVueFlow } from "@vue-flow/core";
import { ElButton, ElDialog, ElSelect, ElOption, ElMessage } from "element-plus";
import { IconPlayerTrackNext } from "@tabler/icons-vue";
import { useNodeToolsContext } from "@easyvideogen/nodes-scaffold/nodeTools";
import type videoPlayer from "./videoPlayer.vue";

const { player, disabled = false } = defineProps<{ player?: InstanceType<typeof videoPlayer>; disabled?: boolean }>();
const { node } = useNode();
const flow = useVueFlow();
const nodeTools = useNodeToolsContext();
const batchHistory = inject<((action: () => Promise<void>) => Promise<void>) | undefined>("batchCanvasHistory", undefined);
const visible = ref(false);
const busy = ref(false);
const targetId = ref("");
let disposed = false;
onScopeDispose(() => { disposed = true; });

const targets = computed(() => flow.getNodes.value
  .filter(item => item.id !== node.id && item.type === "remote-videoGenerationNode")
  .sort((a, b) => a.computedPosition.x - b.computedPosition.x || a.computedPosition.y - b.computedPosition.y));
const replacesReferences = computed(() => flow.getEdges.value.some(edge => edge.target === targetId.value && edge.targetHandle === "in"
  && edge.data?.kind !== "derived" && flow.findNode(edge.source)?.data.outputs?.[edge.sourceHandle ?? ""]?.dataType !== "STRING"));

function shotNumber(label: unknown) {
  const match = typeof label === "string" ? label.match(/(?:分镜|镜头)\s*0*(\d+)/) : undefined;
  return match ? Number(match[1]) : undefined;
}

function nodeShotId(item: { data?: Record<string, unknown> } | undefined) {
  const data = item?.data ?? {};
  const lineage = data.lineage as { shotId?: unknown } | undefined;
  if (typeof lineage?.shotId === "string" && lineage.shotId) return lineage.shotId;
  const provenance = data.provenance as { shotId?: unknown } | undefined;
  if (typeof provenance?.shotId === "string" && provenance.shotId) return provenance.shotId;
  const versions = Array.isArray(data.versions) ? data.versions as { state?: unknown; provenance?: { shotId?: unknown } }[] : [];
  const active = versions.find(version => version.state === "active");
  return typeof active?.provenance?.shotId === "string" ? active.provenance.shotId : undefined;
}

function storyboardShotNumber(shotId: string | undefined) {
  if (!shotId) return undefined;
  for (const item of flow.getNodes.value) {
    const payload = (item.data as { easyvideogenStoryboard?: { shotId?: unknown; shotNumber?: unknown } } | undefined)?.easyvideogenStoryboard;
    if (payload?.shotId === shotId && typeof payload.shotNumber === "number") return payload.shotNumber;
  }
  return undefined;
}

function open() {
  const number = storyboardShotNumber(nodeShotId(node)) ?? shotNumber(node.data.label);
  const next = number === undefined ? undefined
    : targets.value.find(item => (storyboardShotNumber(nodeShotId(item)) ?? shotNumber(item.data.label)) === number + 1);
  targetId.value = (next ?? targets.value.find(item => item.computedPosition.x > node.computedPosition.x))?.id ?? "";
  visible.value = true;
}

async function apply() {
  if (busy.value || disabled || !player?.ready) return;
  const selectedId = targetId.value;
  if (selectedId && !targets.value.some(item => item.id === selectedId)) return void ElMessage.error("所选镜头已不存在，请重新选择");
  if (!selectedId && !flow.nodeTypes?.value?.["remote-videoGenerationNode"]) return void ElMessage.error("请先启用视频生成节点插件");
  const sourceData = node.data as { versions?: { version?: unknown; state?: unknown; media?: { url?: unknown } }[] };
  const sourceVersion = sourceData.versions?.find(version => version.state === "active");
  const fromShotId = nodeShotId(node);
  const target = selectedId ? flow.findNode(selectedId) : undefined;
  const targetShotId = nodeShotId(target);
  const continuation = selectedId && fromShotId && targetShotId && targetShotId !== fromShotId
    && typeof sourceVersion?.version === "number" && typeof sourceVersion.media?.url === "string"
    ? {
      shotId: targetShotId,
      fromShotId,
      fromVideoNodeId: node.id,
      fromVideoVersion: sourceVersion.version,
      fromVideoUrl: sourceVersion.media.url,
      atSeconds: Math.max(0, (player?.duration ?? 0) - 0.001),
    } : undefined;
  busy.value = true;
  const action = async () => {
    const capturedId = await player.captureFrame("last", async (imageNodeId, signal) => {
      signal.throwIfAborted();
      if (disposed) throw new Error("镜头已关闭，请重新设置");
      let destinationId = selectedId;
      try {
        if (!destinationId) {
          destinationId = crypto.randomUUID();
          const number = shotNumber(node.data.label);
          const data: Record<string, unknown> = { label: number === undefined ? "下一镜头" : `分镜${String(number + 1).padStart(2, "0")}` };
          for (const key of ["model", "duration", "resolution", "ratio", "generateAudio", "other"]) {
            if (node.data[key] !== undefined) data[key] = JSON.parse(JSON.stringify(node.data[key]));
          }
          const imageNode = flow.findNode(imageNodeId)!;
          let y = imageNode.position.y;
          const x = imageNode.position.x + 360;
          for (const other of targets.value) {
            if (other.computedPosition.x < x + 540 && other.computedPosition.x + other.dimensions.width > x
              && other.computedPosition.y < y + 360 && other.computedPosition.y + other.dimensions.height > y) {
              y = other.computedPosition.y + other.dimensions.height + 40;
            }
          }
          flow.addNodes({ id: destinationId, type: "remote-videoGenerationNode", position: { x, y }, data });
          await nextTick();
        }
        await nodeTools().call({ nodeId: destinationId, name: "node:setFirstFrame", args: { imageNodeId } }, signal);
      } catch (error) {
        if (!selectedId && destinationId) flow.removeNodes([destinationId]);
        throw error;
      }
    }, continuation);
    if (capturedId && !disposed) {
      visible.value = false;
      ElMessage.success("已将本镜头尾帧设置为下一镜头首帧");
    }
  };
  try {
    await (batchHistory ? batchHistory(action) : action());
  } catch (error) {
    if (!disposed) ElMessage.error(error instanceof Error ? error.message : "首帧设置失败");
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
.continuationForm { display: grid; gap: 12px; }
.continuationForm p { margin: 0; line-height: 1.6; }
.continuationForm label { font-weight: 500; }
.continuationForm .el-select { width: 100%; }
.hint { color: var(--el-text-color-secondary); }
.referenceNotice { color: var(--el-color-warning-dark-2); }
</style>
