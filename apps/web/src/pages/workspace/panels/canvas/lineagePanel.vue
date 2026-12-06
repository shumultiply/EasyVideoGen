<template>
  <el-card class="lineagePanel" shadow="never" :bodyStyle="{ padding: '0' }" role="region" aria-label="来源链">
    <div class="panelHeader">
      <div class="panelTitle">
        <icon-timeline :size="16" aria-hidden="true" />
        <span>{{ translate("来源链") }}</span>
      </div>
      <el-button class="closeButton" text :icon="IconX" aria-label="关闭来源链面板" @click="emit('close')" />
    </div>
    <el-scrollbar class="panelScroll" maxHeight="calc(100dvh - 180px)">
      <div v-if="!groups.length" class="emptyState">
        <icon-timeline :size="26" aria-hidden="true" />
        <span>{{ translate("暂无来源记录") }}</span>
      </div>
      <div v-else class="groupList">
        <section v-for="group in groups" :key="group.lineageId" class="lineageGroup">
          <header class="groupHeader">
            <span class="groupTitle" :title="group.lineageId">{{ group.title }}</span>
            <span class="groupCount">{{ group.entries.length }} 个节点</span>
          </header>
          <div class="groupChain">
            <button
              v-for="entry in group.entries"
              :key="entry.id"
              class="lineageEntry"
              :class="{ active: entry.id === selectedNodeId }"
              type="button"
              @click="focusNode(entry.id)">
              <span class="entryLabel" :title="entry.label">{{ entry.label }}</span>
              <span class="entryMeta">
                <span class="roleBadge">{{ entry.role }}</span>
                <span v-if="entry.versionLabel" class="versionCount">{{ entry.versionLabel }}</span>
                <span v-if="entry.derivedFrom.length" class="versionCount" :title="entry.derivedFromLabel">来源 {{ entry.derivedFrom.length }}</span>
              </span>
            </button>
          </div>
        </section>
      </div>
    </el-scrollbar>
  </el-card>
</template>

<script setup lang="ts">
import { computed, nextTick } from "vue";
import { useVueFlow } from "@vue-flow/core";
import { IconTimeline, IconX } from "@tabler/icons-vue";
import { translate } from "@easyvideogen/i18n/vue";

const emit = defineEmits<{ close: [] }>();
const flow = useVueFlow();
const selectedNodeId = computed(() => flow.getSelectedNodes.value.length === 1 ? flow.getSelectedNodes.value[0].id : undefined);

// ACT: 角色排序是展示用的启发式，未知角色排在已知链路之后，同角色按版本与出现顺序稳定排序，避免新角色打乱现有分组。
const roleRanks: Record<string, number> = { brief: 0, segmentText: 1, keyframe: 2, segmentVideo: 2, logo: 2, merge: 3, derivedVideo: 4 };
const unknownRoleRank = 99;

type LineageEntry = {
  id: string;
  label: string;
  role: string;
  version: number;
  versionLabel: string;
  derivedFrom: string[];
  derivedFromLabel: string;
  firstIndex: number;
};

type LineageGroup = {
  lineageId: string;
  title: string;
  latestAt: number;
  firstIndex: number;
  entries: LineageEntry[];
};

function roleRank(role: string) {
  return roleRanks[role] ?? unknownRoleRank;
}

function timestamp(value: unknown) {
  if (typeof value !== "string") return Number.NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : Number.NaN;
}

const groups = computed<LineageGroup[]>(() => {
  const byLineage = new Map<string, LineageGroup>();
  flow.getNodes.value.forEach((node, index) => {
    const data = node.data as {
      label?: unknown;
      lineage?: { lineageId?: unknown; role?: unknown; version?: unknown; derivedFrom?: unknown; producedBy?: { at?: unknown; tool?: unknown } };
      versions?: unknown;
    } | undefined;
    const lineage = data?.lineage;
    if (!lineage || typeof lineage.lineageId !== "string" || !lineage.lineageId) return;
    const role = typeof lineage.role === "string" && lineage.role ? lineage.role : "unknown";
    const version = typeof lineage.version === "number" && Number.isFinite(lineage.version) ? lineage.version : 0;
    const versions = Array.isArray(data?.versions) ? data.versions : [];
    const versionLabel = [version ? `v${version}` : "", versions.length ? `${versions.length}版` : ""].filter(Boolean).join("·");
    // ACT: 来源链直接读取真实 derivedFrom，不新建第二份来源数据；节点定位用当前画布显示名。
    const derivedFrom = Array.isArray(lineage.derivedFrom)
      ? lineage.derivedFrom.flatMap(item => item && typeof item === "object" && typeof (item as { nodeId?: unknown }).nodeId === "string" ? [(item as { nodeId: string }).nodeId] : [])
      : [];
    const nodeLabels = new Map(flow.getNodes.value.map(item => [item.id, typeof item.data?.label === "string" && item.data.label ? item.data.label : item.id]));
    const derivedFromLabel = derivedFrom.map(id => nodeLabels.get(id) ?? id).join("、") || "无上游节点";
    const entry: LineageEntry = {
      id: node.id,
      label: typeof data?.label === "string" && data.label ? data.label : node.id,
      role,
      version,
      versionLabel,
      derivedFrom,
      derivedFromLabel,
      firstIndex: index,
    };
    const producedAt = timestamp(lineage.producedBy?.at);
    const existing = byLineage.get(lineage.lineageId);
    if (existing) {
      existing.entries.push(entry);
      if (!Number.isNaN(producedAt)) existing.latestAt = Number.isNaN(existing.latestAt) ? producedAt : Math.max(existing.latestAt, producedAt);
      return;
    }
    byLineage.set(lineage.lineageId, {
      lineageId: lineage.lineageId,
      title: entry.label,
      latestAt: producedAt,
      firstIndex: index,
      entries: [entry],
    });
  });

  const result = [...byLineage.values()];
  for (const group of result) {
    group.entries.sort((left, right) =>
      roleRank(left.role) - roleRank(right.role) ||
      left.version - right.version ||
      left.firstIndex - right.firstIndex ||
      left.label.localeCompare(right.label)
    );
    const brief = group.entries.find(entry => entry.role === "brief");
    group.title = brief?.label || group.entries[0]?.label || group.lineageId;
  }
  return result.sort((left, right) => {
    const leftTime = Number.isNaN(left.latestAt) ? -Infinity : left.latestAt;
    const rightTime = Number.isNaN(right.latestAt) ? -Infinity : right.latestAt;
    if (leftTime !== rightTime) return rightTime - leftTime;
    return left.firstIndex - right.firstIndex;
  });
});

async function focusNode(nodeId: string) {
  const node = flow.findNode(nodeId);
  if (!node) return;
  flow.removeSelectedElements();
  flow.addSelectedNodes([node]);
  flow.nodesSelectionActive.value = false;
  await nextTick();
  await flow.fitView({ nodes: [node.id], padding: 0.4, maxZoom: 1.4, duration: 200 });
}
</script>

<style lang="scss" scoped>
.lineagePanel {
  width: 300px;
  max-width: calc(100vw - 32px);
  box-sizing: border-box;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--el-border-radius-base);
  background: var(--el-bg-color-overlay);
  overflow: hidden;

  .panelHeader {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 8px 8px 12px;
    border-bottom: 1px solid var(--el-border-color-lighter);

    .panelTitle {
      display: flex;
      align-items: center;
      gap: 6px;
      color: var(--el-text-color-primary);
      font-size: 13px;
      font-weight: 600;
    }

    .closeButton {
      width: 28px;
      height: 28px;
      padding: 0;
    }
  }

  .panelScroll {
    .emptyState {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 48px 16px;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      text-align: center;
    }

    .groupList {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 8px;
    }

    .lineageGroup {
      border: 1px solid var(--el-border-color-lighter);
      border-radius: var(--el-border-radius-base);
      overflow: hidden;

      .groupHeader {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 7px 10px;
        background: var(--el-fill-color-light);
        border-bottom: 1px solid var(--el-border-color-lighter);

        .groupTitle {
          overflow: hidden;
          color: var(--el-text-color-primary);
          font-size: 12px;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .groupCount {
          flex-shrink: 0;
          color: var(--el-text-color-secondary);
          font-size: 11px;
          font-variant-numeric: tabular-nums;
        }
      }

      .groupChain {
        display: flex;
        flex-direction: column;

        .lineageEntry {
          display: flex;
          flex-direction: column;
          gap: 4px;
          width: 100%;
          padding: 8px 10px;
          border: 0;
          border-bottom: 1px solid var(--el-border-color-lighter);
          background: transparent;
          color: var(--el-text-color-primary);
          font: inherit;
          text-align: left;
          cursor: pointer;
          transition: background-color 0.15s;

          &:last-child {
            border-bottom: 0;
          }

          &:hover {
            background: var(--el-fill-color-light);
          }

          &.active {
            background: var(--el-color-primary-light-9);
          }

          .entryLabel {
            overflow: hidden;
            font-size: 12px;
            line-height: 1.4;
            text-overflow: ellipsis;
            white-space: nowrap;
          }

          .entryMeta {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 6px;

            .roleBadge {
              padding: 1px 6px;
              border: 1px solid var(--el-border-color-lighter);
              border-radius: var(--el-border-radius-small);
              background: var(--el-fill-color-lighter);
              color: var(--el-text-color-secondary);
              font-size: 10px;
              line-height: 1.5;
            }

            .versionCount {
              color: var(--el-text-color-secondary);
              font-size: 10px;
              font-variant-numeric: tabular-nums;
            }
          }
        }
      }
    }
  }
}
</style>
