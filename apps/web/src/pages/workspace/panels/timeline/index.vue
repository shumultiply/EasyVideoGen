<template>
  <section
    ref="panelElement"
    class="timelinePanel"
    data-timeline-panel
    :aria-busy="loading"
    aria-label="时间轴面板"
    tabindex="0"
    @keydown="onKeydown"
    @pointerdown.capture="focusPanel">
    <div class="timelineDock" @dragover="onTimelineDragOver" @drop="onTimelineDrop">
      <header class="timelineHeader">
        <div class="timelineHeading">
          <icon-timeline :size="18" aria-hidden="true" />
          <span class="timelineName">{{ timeline.name || "时间轴" }}</span>
          <span v-if="canvasPath" class="timelineScope" :title="canvasPath">{{ canvasPath }}</span>
          <el-tag size="small" effect="plain" :type="statusType">{{ statusLabel }}</el-tag>
        </div>
        <div class="timelineActions">
          <span v-if="trackCount" class="timelineStats">{{ trackCount }} 轨 · {{ clipCount }} 片段 · {{ durationLabel }}</span>
          <span class="playheadReadout" data-playhead-readout>播放头 {{ playheadLabel }}</span>
          <el-button text size="small" :icon="IconArrowBackUp" :disabled="!canUndo" title="撤销时间轴（Ctrl/Cmd+Z）" @click="undo">撤销</el-button>
          <el-button text size="small" :icon="IconArrowForwardUp" :disabled="!canRedo" title="重做时间轴（Ctrl/Cmd+Shift+Z）" @click="redo">重做</el-button>
          <el-button text size="small" :icon="IconPlus" data-timeline-add title="新建片段（N）" @click="addClip">新建片段</el-button>
          <el-dropdown trigger="click" @command="addTrackCommand">
            <el-button text size="small" :icon="IconPlus" data-timeline-add-track title="添加指定类型的轨道">添加轨道</el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="video">视频轨（视频/图片）</el-dropdown-item>
                <el-dropdown-item command="audio">音频轨</el-dropdown-item>
                <el-dropdown-item command="text">文字轨</el-dropdown-item>
                <el-dropdown-item command="effect">效果轨（暂不支持导出）</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <el-dropdown trigger="click" @command="subtitleCommand">
            <el-button text size="small" :icon="IconFileText" data-timeline-subtitles title="导入或导出字幕">字幕</el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="import">导入 SRT / VTT</el-dropdown-item>
                <el-dropdown-item command="exportSrt">导出 SRT</el-dropdown-item>
                <el-dropdown-item command="exportVtt">导出 VTT</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <input ref="subtitleInput" type="file" accept=".srt,.vtt" hidden data-timeline-subtitle-file @change="onSubtitleFile" />
          <el-button text size="small" :icon="IconScissors" :disabled="!canSplit" data-timeline-split title="在播放头处切分所选片段（S）" @click="splitSelected">切分</el-button>
          <el-button text size="small" :icon="IconTrash" :disabled="!selectedClipId" data-timeline-delete title="删除所选片段（Delete）" @click="deleteSelected">删除</el-button>
          <el-button text size="small" :icon="IconRefresh" :loading="loading" @click="reloadFromDisk">重新载入</el-button>
          <el-button size="small" type="primary" :icon="IconDeviceFloppy" :loading="saving" :disabled="loading" @click="save">保存快照</el-button>
          <el-button size="small" type="primary" :icon="IconDownload" :loading="exporting" :disabled="loading || !clipCount" data-timeline-export title="导出成片" @click="requestExport">导出成片</el-button>
        </div>
      </header>

      <el-alert v-if="legacyTimeline" class="timelineNotice legacyNotice" :type="legacyOwnership === 'current' ? 'warning' : 'info'" :closable="false" showIcon data-timeline-legacy>
        <template #title>旧版项目级时间轴未自动归属</template>
        <p class="legacyText">原文件 <code>{{ timelineProjectPath }}</code> 保持不变；当前只读取画布独立时间轴，不会把旧片段自动混入本画布。</p>
        <p class="legacyText">{{ legacySummary }}</p>
        <ul v-if="legacySources.length" class="issueList">
          <li v-for="source in legacySources" :key="source.canvasPath">{{ source.canvasPath || "无法确认画布" }}：{{ source.clipCount }} 个片段</li>
        </ul>
        <p v-if="legacyTimeline.issues.length" class="legacyText">旧快照存在 {{ legacyTimeline.issues.length }} 个格式问题，只能作为只读恢复来源。</p>
        <el-button v-if="canRestoreLegacy" size="small" type="primary" plain data-timeline-legacy-restore @click="restoreLegacyTimeline">恢复到当前画布</el-button>
      </el-alert>
      <p v-if="unassignedCanvasEntries.length" class="archivedHint">另有 {{ unassignedCanvasEntries.length }} 条已删除/无法归属画布的时间轴保留在 {{ canvasTimelineDocumentPath }}，当前不会自动恢复。</p>

      <el-alert v-if="message" class="timelineNotice" :type="saveConflict || saveError ? 'warning' : 'info'" :closable="false" showIcon>
        <template #title>{{ message }}</template>
        <template v-if="saveConflict">
          <el-button size="small" type="primary" plain @click="saveTimelineConflictCopy">{{ workspaceConflictActions.saveCopy }}</el-button>
          <el-button size="small" @click="reloadFromDisk">{{ workspaceConflictActions.reload }}</el-button>
        </template>
        <el-button v-if="readOnly" size="small" type="primary" plain data-timeline-save-copy @click="saveTimelineCopy">另存副本</el-button>
      </el-alert>

      <div class="editorStage">
        <aside class="assetDock" data-timeline-assets>
          <div class="assetsHeader">
            <icon-library :size="14" aria-hidden="true" />
            <span class="assetsTitle">画布资产</span>
            <span class="assetsCount">{{ assets.length }}</span>
            <el-button text size="small" @click="assetLibraryVisible = true">素材库</el-button>
            <el-button text size="small" :icon="IconRefresh" :loading="assetsLoading" @click="loadAssets">刷新</el-button>
          </div>
          <div class="assetsScope" data-asset-scope>
            <el-switch v-model="allCanvasAssets" size="small" data-asset-scope-all @change="onAssetScopeChange" />
            <span>全部画布</span>
            <span class="assetsScopeHint">默认只显示当前画布</span>
          </div>
          <p class="assetsHint">点击预览，拖到轨道内指定落点；拖到空白处自动选择空闲的同类型轨道</p>
          <div v-if="assetsError" class="assetsError">{{ assetsError }}</div>
          <div v-else-if="!assets.length" class="assetsEmpty">当前画布没有媒体资产；在画布生成或导入素材后点“刷新”</div>
          <div v-else class="assetGroups">
            <section v-for="group in assetGroups" :key="group.kind" class="assetGroup" :data-asset-group="group.kind">
              <h3 class="assetGroupTitle">{{ group.label }}<span class="assetGroupCount">{{ group.items.length }}</span></h3>
              <div v-if="group.items.length" class="assetGroupList">
                <button
                  v-for="asset in group.items"
                  :key="assetKey(asset)"
                  type="button"
                  class="assetChip"
                  :class="[asset.kind, { selected: selectedAssetKey === assetKey(asset), foreign: isForeignAsset(asset) }]"
                  draggable="true"
                  :aria-pressed="selectedAssetKey === assetKey(asset)"
                  :data-timeline-asset-id="asset.assetId"
                  :data-asset-kind="asset.kind"
                  :title="assetTitle(asset)"
                  @click="selectAsset(asset)"
                  @dragstart="onAssetDragStart($event, asset)">
                  <component :is="assetIcon(asset.kind)" :size="14" aria-hidden="true" />
                  <span class="assetName">{{ asset.name }}</span>
                  <span v-if="isForeignAsset(asset)" class="assetForeign" data-asset-foreign>其他画布</span>
                </button>
              </div>
              <p v-else class="assetGroupEmpty">暂无{{ group.label }}资产</p>
            </section>
          </div>
          <details v-if="unassignedAssets.length" class="unassignedAssets" data-asset-unassigned>
            <summary>未归属素材<span class="assetGroupCount">{{ unassignedAssets.length }}</span></summary>
            <p class="assetsHint">这些文件没有当前画布节点或时间轴引用能证明归属，默认不计入当前画布；需要时再手动拖入。</p>
            <div class="assetGroupList">
              <button
                v-for="asset in unassignedAssets"
                :key="assetKey(asset)"
                type="button"
                class="assetChip"
                :class="[asset.kind, { selected: selectedAssetKey === assetKey(asset) }]"
                draggable="true"
                :aria-pressed="selectedAssetKey === assetKey(asset)"
                :data-timeline-asset-id="asset.assetId"
                :data-asset-kind="asset.kind"
                :title="assetTitle(asset)"
                @click="selectAsset(asset)"
                @dragstart="onAssetDragStart($event, asset)">
                <component :is="assetIcon(asset.kind)" :size="14" aria-hidden="true" />
                <span class="assetName">{{ asset.name }}</span>
              </button>
            </div>
          </details>
        </aside>

        <div ref="previewDockRef" class="previewDock" :class="{ fullscreen }" data-timeline-preview-dock>
          <div class="previewDockHeader">
            <span class="previewDockTitle">{{ selectedAsset ? `资产预览 · ${selectedAsset.name}` : "成片预览" }}</span>
            <el-button v-if="selectedAsset" text size="small" data-timeline-preview-back @click="clearSelectedAsset">返回成片</el-button>
            <el-button text size="small" :icon="fullscreen ? IconMinimize : IconMaximize" data-timeline-fullscreen @click="toggleFullscreen">{{ fullscreen ? "退出全屏" : "全屏" }}</el-button>
          </div>
          <assetPreview v-if="selectedAsset" :asset="selectedAsset" />
          <timelinePreview
            v-else
            v-model:playheadTicks="playheadTicks"
            v-model:playing="playing"
            :timeline="previewTimeline"
            :asset-states="lifecycleStates"
            :preferred-aspect="targetRatio" />
        </div>
      </div>

      <div v-if="lifecycleCounts.missing || lifecycleCounts.stale || lifecycleCounts.errors" class="lifecycleBar" data-timeline-lifecycle>
        <div class="lifecycleHead">
          <icon-alert-triangle :size="14" aria-hidden="true" />
          <span class="lifecycleTitle">资产状态</span>
          <el-tag v-if="lifecycleCounts.missing" size="small" type="danger" effect="plain" data-lifecycle-missing>缺失 {{ lifecycleCounts.missing }}</el-tag>
          <el-tag v-if="lifecycleCounts.stale" size="small" type="warning" effect="plain" data-lifecycle-stale>待更新 {{ lifecycleCounts.stale }}</el-tag>
          <el-tag v-if="lifecycleCounts.errors" size="small" type="danger" effect="plain" data-lifecycle-error>校验失败 {{ lifecycleCounts.errors }}</el-tag>
          <span v-if="lifecycleError" class="lifecycleError">{{ lifecycleError }}</span>
          <el-button text size="small" :icon="IconRefresh" :loading="lifecycleLoading" @click="refreshLifecycle">检查资产</el-button>
        </div>
        <div v-if="selectedClipState && selectedClipState.status !== 'ok'" class="lifecycleActions" data-timeline-lifecycle-actions>
          <span class="lifecycleClip">{{ selectedClipLabel }}：{{ selectedClipState.message }}</span>
          <template v-if="selectedClipState.status === 'missing'">
            <el-select
              v-if="relinkCandidates.length"
              v-model="relinkKey"
              class="relinkSelect"
              size="small"
              placeholder="选择新资产重新链接"
              data-timeline-relink-select>
              <el-option
                v-for="asset in relinkCandidates"
                :key="assetKey(asset)"
                :label="`${asset.name}（${assetKindLabel(asset.kind)}）`"
                :value="assetKey(asset)" />
            </el-select>
            <span v-else class="lifecycleHint">没有可用的同类资产，请先在画布生成或导入素材</span>
            <el-button size="small" type="primary" :disabled="!relinkKey" data-timeline-relink @click="relinkSelected">重新链接</el-button>
          </template>
          <template v-else-if="selectedClipState.reason !== 'new-version'">
            <el-button size="small" type="warning" plain data-timeline-adopt @click="adoptLatest">采用新版</el-button>
            <el-button size="small" text data-timeline-keep @click="keepOldReference">保留旧引用</el-button>
          </template>
        </div>
      </div>

      <div v-if="loading" v-loading="true" class="timelineLoading" element-loading-text="加载时间轴…" />
      <div v-else-if="!timeline.tracks.length" class="timelineEmpty" data-timeline-empty>
        <icon-timeline :size="30" class="emptyIcon" aria-hidden="true" />
        <h2>时间轴还没有轨道</h2>
        <p>把上方画布资产拖到空白处会自动选择或新建对应类型的轨道；也可以先创建一个空白快照再拖入素材。</p>
        <el-button size="small" type="primary" plain :loading="saving" @click="createEmptySnapshot">新建空白时间轴</el-button>
      </div>
      <div v-else class="timelineWorkspace" :style="{ minHeight: workspaceMinHeight }">
        <div class="timelineBody">
          <div class="timelineGrid">
            <div class="trackLabels">
              <div class="rulerSpacer" />
              <div v-for="(track, index) in layout.tracks" :key="track.track.id" class="trackLabel" :class="track.track.kind">
                <span class="trackDot" :class="track.track.kind" />
                <span class="trackText">
                  <span class="trackName" :title="track.track.name || `轨道 ${index + 1}`">{{ track.track.name || `轨道 ${index + 1}` }}</span>
                  <span class="trackKind">{{ track.kindLabel }}<template v-if="track.track.hidden"> · 隐藏</template><template v-if="track.track.muted"> · 静音</template></span>
                </span>
                <span class="trackToggles">
                  <el-button
                    text
                    size="small"
                    class="trackToggle"
                    :icon="track.track.hidden ? IconEyeOff : IconEye"
                    :title="trackHiddenTitle(track.track)"
                    :aria-label="trackHiddenTitle(track.track)"
                    :data-track-hidden="track.track.hidden ? 'true' : 'false'"
                    @click.stop="setTrackHidden(track.track, !track.track.hidden)" />
                  <el-button
                    v-if="track.track.kind === 'audio'"
                    text
                    size="small"
                    class="trackToggle"
                    :icon="track.track.muted ? IconVolumeOff : IconVolume"
                    :title="trackMutedTitle(track.track)"
                    :aria-label="trackMutedTitle(track.track)"
                    :data-track-muted="track.track.muted ? 'true' : 'false'"
                    @click.stop="setTrackMuted(track.track, !track.track.muted)" />
                </span>
              </div>
            </div>
            <div ref="trackCanvasRef" class="trackCanvas">
              <div class="timelineRuler" data-timeline-ruler @pointerdown.prevent="setPlayheadFromEvent">
                <span v-for="mark in layout.ruler" :key="mark.leftPercent" class="rulerMark" :style="{ left: `${mark.leftPercent}%` }">
                  <span class="rulerTick" />
                  <span class="rulerLabel">{{ mark.label }}</span>
                </span>
              </div>
              <div
                v-for="track in layout.tracks"
                :key="track.track.id"
                class="trackRow"
                :class="{ dropTarget: dragState?.mode === 'move' && dragState?.previewTrackId === track.track.id }"
                :data-track-id="track.track.id"
                :data-track-kind="track.track.kind"
                @dragover.stop="onRowDragOver"
                @drop.stop="onRowDrop($event, track.track)">
                <div class="trackLane" @pointerdown="setPlayheadFromEvent">
                  <div
                    v-for="item in track.clips"
                    :key="item.clip.id"
                    class="clip"
                    :class="[track.track.kind, {
                      disabled: item.clip.enabled === false,
                      hidden: track.track.hidden,
                      selected: selectedClipId === item.clip.id,
                      dragging: dragState?.clipId === item.clip.id,
                      invalid: dragState?.clipId === item.clip.id && !!(dragState.lastError || dragState.previewError),
                      missing: clipStatus(item.clip.id) === 'missing',
                      stale: clipStatus(item.clip.id) === 'stale',
                      foreign: isForeignClip(item.clip),
                    }]"
                    :style="clipStyle(item, track.track.id)"
                    :data-clip-id="item.clip.id"
                    :data-start-tick="item.clip.start.ticks"
                    :data-duration-tick="item.clip.duration.ticks"
                    :data-trim-in="item.clip.trimIn.ticks"
                    :data-trim-out="item.clip.trimOut.ticks"
                    :title="clipTitle(item)"
                    :aria-label="clipTitle(item)"
                    @pointerdown.stop.prevent="startMove($event, track.track.id, item.clip)">
                    <span class="clipName"><component v-if="item.clip.assetRef.kind === 'image'" :is="assetIcon(item.clip.assetRef.kind)" class="clipKindIcon" :size="12" aria-hidden="true" />{{ clipName(item.clip) }}</span>
                    <span class="clipTime">{{ item.startLabel }} · {{ item.durationLabel }}</span>
                    <span v-if="clipStatus(item.clip.id) === 'missing'" class="clipBadge missing" data-clip-badge="missing" title="资产缺失，可选中后重新链接">缺失</span>
                    <span v-else-if="clipStatus(item.clip.id) === 'stale'" class="clipBadge stale" data-clip-badge="stale" :title="lifecycleStates[item.clip.id]?.message || '资产内容已更新'">新版</span>
                    <span v-if="isForeignClip(item.clip)" class="clipBadge foreign" data-clip-badge="foreign" :title="`来源画布：${item.clip.assetRef.canvasPath}；默认不参与预览和导出`">其他画布</span>
                    <template v-if="selectedClipId === item.clip.id">
                      <span class="trimHandle left" data-trim="in" title="拖动调整入点" @pointerdown.stop.prevent="startTrim($event, track.track.id, item.clip, 'trimIn')" />
                      <span class="trimHandle right" data-trim="out" title="拖动调整出点" @pointerdown.stop.prevent="startTrim($event, track.track.id, item.clip, 'trimOut')" />
                    </template>
                  </div>
                  <div
                    v-if="dragGhost(track.track.id)"
                    class="clipGhost"
                    :class="{ invalid: !!dragState?.previewError }"
                    :style="dragGhostStyle()"
                    aria-hidden="true">
                    {{ dragGhostLabel() }}
                  </div>
                </div>
              </div>
              <div class="playhead" :style="{ left: `${playheadPercent}%` }" data-timeline-playhead aria-hidden="true">
                <span class="playheadHandle" />
              </div>
            </div>
          </div>
        </div>

        <aside v-if="selectedClip" class="clipInspector" data-timeline-inspector :data-clip-id="selectedClip?.id">
          <header class="inspectorHeader">
            <span class="inspectorTitle">片段检查器</span>
            <el-tag v-if="selectedClip" size="small" effect="plain" :type="inspectorStatusType" data-inspector-status>{{ inspectorStatusLabel }}</el-tag>
            <el-button v-if="selectedClip" text size="small" :icon="IconTrash" data-inspector-delete title="删除所选片段" @click="deleteSelected" />
            <el-button text size="small" :icon="IconX" data-inspector-close aria-label="关闭片段检查器" title="关闭片段检查器" @click="selectedClipId = ''" />
          </header>

          <div class="inspectorBody">
            <section class="inspectorSection">
              <h3>基本</h3>
              <label class="inspectorField wide">
                <span>名称</span>
                <el-input :model-value="selectedClip.name ?? ''" size="small" data-inspector-name placeholder="留空则使用资产 ID" @change="setClipName" />
              </label>
              <div class="inspectorField wide">
                <span>启用</span>
                <el-switch :model-value="selectedClip.enabled !== false" size="small" data-inspector-enabled @change="setClipEnabled" />
              </div>
            </section>

            <section class="inspectorSection">
              <h3>资产</h3>
              <dl class="assetFacts">
                <div><dt>assetRef</dt><dd :title="selectedClip.assetRef.assetId" data-inspector-asset-id>{{ selectedClip.assetRef.assetId }}</dd></div>
                <div><dt>类型</dt><dd>{{ assetKindLabel(selectedClip.assetRef.kind) }}</dd></div>
                <div v-if="selectedClip.assetRef.path"><dt>路径</dt><dd :title="selectedClip.assetRef.path" data-inspector-asset-path>{{ selectedClip.assetRef.path }}</dd></div>
                <div v-if="selectedClip.assetRef.canvasPath"><dt>画布</dt><dd :title="selectedClip.assetRef.canvasPath">{{ selectedClip.assetRef.canvasPath }}</dd></div>
                <div v-if="selectedClip && isForeignClip(selectedClip)" class="foreignFact"><dt>归属</dt><dd>其他画布，默认不参与预览和导出</dd></div>
                <div v-if="selectedClip.assetRef.nodeId"><dt>节点</dt><dd :title="selectedClip.assetRef.nodeId">{{ selectedClip.assetRef.nodeId }}</dd></div>
                <div v-if="selectedClip.assetRef.sourceDuration"><dt>源时长</dt><dd>{{ formatSeconds(selectedClip.assetRef.sourceDuration.ticks / timeline.timebase) }}</dd></div>
              </dl>
              <div class="assetStatus" :class="inspectorStatus" data-inspector-asset-status>
                <component :is="inspectorStatusIcon" :size="13" aria-hidden="true" />
                <span>{{ selectedClipState?.message || "资产可用" }}</span>
              </div>
            </section>

            <section class="inspectorSection">
              <h3>时间</h3>
              <div class="inspectorGrid">
                <label class="inspectorField">
                  <span>开始（秒）</span>
                  <el-input-number :model-value="seconds(selectedClip.start.ticks)" :min="0" :step="frameSeconds" :precision="3" :controls="false" size="small" data-inspector-start @change="setClipStart" />
                </label>
                <label class="inspectorField">
                  <span>入点（秒）</span>
                  <el-input-number :model-value="seconds(selectedClip.trimIn.ticks)" :min="0" :step="frameSeconds" :precision="3" :controls="false" size="small" data-inspector-trim-in @change="setClipTrimIn" />
                </label>
                <label class="inspectorField">
                  <span>出点（秒）</span>
                  <el-input-number :model-value="seconds(selectedClip.trimOut.ticks)" :min="frameSeconds" :step="frameSeconds" :precision="3" :controls="false" size="small" data-inspector-trim-out @change="setClipTrimOut" />
                </label>
                <div class="inspectorField readOnly">
                  <span>时长</span>
                  <strong data-inspector-duration>{{ selectedClip ? seconds(selectedClip.duration.ticks).toFixed(3) : "-" }}s</strong>
                </div>
                <div class="inspectorField readOnly">
                  <span>结束</span>
                  <strong data-inspector-end>{{ selectedClip ? (seconds(selectedClip.start.ticks) + seconds(selectedClip.duration.ticks)).toFixed(3) : "-" }}s</strong>
                </div>
                <div class="inspectorField readOnly">
                  <span>轨道</span>
                  <strong>{{ selectedTrack?.name || selectedTrack?.id }}</strong>
                </div>
              </div>
              <div class="trimOrigin" data-inspector-trim-origin>
                <span>{{ selectedTrimOriginLabel }}</span>
                <el-button v-if="selectedTrimOrigin === 'default'" size="small" plain data-inspector-restore-duration @click="restoreSelectedNaturalDuration">恢复完整片长</el-button>
              </div>
            </section>

            <section v-if="selectedClip.assetRef.kind !== 'audio'" class="inspectorSection">
              <h3>变换</h3>
              <div class="inspectorGrid">
                <label class="inspectorField">
                  <span>X</span>
                  <el-input-number :model-value="selectedClip.transform?.position?.x ?? 0.5" :step="0.01" :precision="3" :controls="false" size="small" data-inspector-pos-x @change="value => setTransformPoint('position', 'x', value)" />
                </label>
                <label class="inspectorField">
                  <span>Y</span>
                  <el-input-number :model-value="selectedClip.transform?.position?.y ?? 0.5" :step="0.01" :precision="3" :controls="false" size="small" data-inspector-pos-y @change="value => setTransformPoint('position', 'y', value)" />
                </label>
                <label class="inspectorField">
                  <span>缩放 X</span>
                  <el-input-number :model-value="selectedClip.transform?.scale?.x ?? 1" :min="0" :step="0.01" :precision="3" :controls="false" size="small" data-inspector-scale-x @change="value => setTransformPoint('scale', 'x', value)" />
                </label>
                <label class="inspectorField">
                  <span>缩放 Y</span>
                  <el-input-number :model-value="selectedClip.transform?.scale?.y ?? 1" :min="0" :step="0.01" :precision="3" :controls="false" size="small" data-inspector-scale-y @change="value => setTransformPoint('scale', 'y', value)" />
                </label>
                <label class="inspectorField">
                  <span>旋转</span>
                  <el-input-number :model-value="selectedClip.transform?.rotation ?? 0" :step="1" :precision="1" :controls="false" size="small" data-inspector-rotation @change="setTransformRotation" />
                </label>
                <label class="inspectorField">
                  <span>不透明度</span>
                  <el-input-number :model-value="selectedClip.transform?.opacity ?? 1" :min="0" :max="1" :step="0.01" :precision="2" :controls="false" size="small" data-inspector-opacity @change="setTransformOpacity" />
                </label>
              </div>
              <el-slider class="inspectorSlider" :model-value="selectedClip.transform?.opacity ?? 1" :min="0" :max="1" :step="0.01" :show-tooltip="false" data-inspector-opacity-slider @input="setTransformOpacity" />
            </section>

            <section class="inspectorSection">
              <h3>音频</h3>
              <div class="inspectorGrid">
                <label class="inspectorField">
                  <span>音量</span>
                  <el-input-number :model-value="selectedClip.volume ?? 1" :min="0" :max="2" :step="0.05" :precision="2" :controls="false" size="small" data-inspector-volume @change="setClipVolume" />
                </label>
              </div>
              <el-slider class="inspectorSlider" :model-value="selectedClip.volume ?? 1" :min="0" :max="2" :step="0.05" :show-tooltip="false" data-inspector-volume-slider @input="setClipVolume" />
              <el-alert v-if="selectedClipMayClip" title="音量超过 1，可能削波；导出会限制峰值。" type="warning" :closable="false" showIcon />
            </section>

            <section class="inspectorSection" data-timeline-subtitle-style>
              <h3>字幕样式</h3>
              <p class="inspectorHint">作用于全部文字片段；下边距为 0 时沿用各片段自身的画面位置。</p>
              <div class="inspectorGrid">
                <label class="inspectorField">
                  <span>字号</span>
                  <el-input-number :model-value="subtitleStyle.fontSizePx" :min="8" :max="200" :step="1" :controls="false" size="small" data-inspector-subtitle-font-size @change="$event => setSubtitleStyle('fontSizePx', $event)" />
                </label>
                <label class="inspectorField">
                  <span>下边距（px）</span>
                  <el-input-number :model-value="subtitleStyle.marginVPx" :min="0" :max="4096" :step="8" :controls="false" size="small" data-inspector-subtitle-margin @change="$event => setSubtitleStyle('marginVPx', $event)" />
                </label>
                <label class="inspectorField">
                  <span>描边（px）</span>
                  <el-input-number :model-value="subtitleStyle.outlinePx" :min="0" :max="8" :step="1" :controls="false" size="small" data-inspector-subtitle-outline @change="$event => setSubtitleStyle('outlinePx', $event)" />
                </label>
                <label class="inspectorField">
                  <span>对齐</span>
                  <el-select :model-value="subtitleStyle.alignment" size="small" data-inspector-subtitle-alignment @change="value => setSubtitleStyle('alignment', value)">
                    <el-option label="左" value="left" />
                    <el-option label="居中" value="center" />
                    <el-option label="右" value="right" />
                  </el-select>
                </label>
                <div class="inspectorField">
                  <span>加粗</span>
                  <el-switch :model-value="subtitleStyle.bold" size="small" data-inspector-subtitle-bold @change="value => setSubtitleStyle('bold', value === true)" />
                </div>
                <label class="inspectorField wide">
                  <span>双语副行</span>
                  <el-input :model-value="subtitleStyle.secondaryLine ?? ''" size="small" data-inspector-subtitle-secondary placeholder="留空则不显示" @change="value => setSubtitleStyle('secondaryLine', value.trim() ? value : '')" />
                </label>
              </div>
            </section>

            <section class="inspectorSection">
              <h3>转场</h3>
              <div class="inspectorGrid">
                <label class="inspectorField wide">
                  <span>类型</span>
                  <el-select :model-value="selectedClip.transition?.kind ?? ''" size="small" data-inspector-transition-kind @change="setTransitionKind">
                    <el-option label="无" value="" />
                    <el-option label="淡入淡出" value="fade" />
                    <el-option label="淡入黑场" value="dipToBlack" />
                  </el-select>
                </label>
                <label v-if="selectedClip.transition" class="inspectorField">
                  <span>时长（秒）</span>
                  <el-input-number :model-value="seconds(selectedClip.transition.duration.ticks)" :min="frameSeconds" :max="seconds(selectedClip.duration.ticks)" :step="frameSeconds" :precision="3" :controls="false" size="small" data-inspector-transition-duration @change="setTransitionDuration" />
                </label>
                <label v-if="selectedClip.transition" class="inspectorField">
                  <span>缓动</span>
                  <el-select :model-value="selectedClip.transition.easing ?? 'easeInOut'" size="small" data-inspector-transition-easing @change="setTransitionEasing">
                    <el-option label="线性" value="linear" />
                    <el-option label="缓入" value="easeIn" />
                    <el-option label="缓出" value="easeOut" />
                    <el-option label="缓入缓出" value="easeInOut" />
                    <el-option label="阶跃" value="step" />
                  </el-select>
                </label>
                <label v-if="selectedClip.transition && (selectedClip.transition.kind === 'slide' || selectedClip.transition.kind === 'wipe')" class="inspectorField">
                  <span>方向</span>
                  <el-select :model-value="selectedClip.transition.direction ?? 'left'" size="small" data-inspector-transition-direction @change="setTransitionDirection">
                    <el-option label="左" value="left" />
                    <el-option label="右" value="right" />
                    <el-option label="上" value="up" />
                    <el-option label="下" value="down" />
                  </el-select>
                </label>
              </div>
            </section>
          </div>
        </aside>
      </div>

      <footer class="timelineFooter">
        <span>{{ canvasTimelineDocumentPath }}<template v-if="canvasPath"> · {{ canvasPath }}</template></span>
        <span>timebase {{ timeline.timebase }} · {{ frameRateLabel }} fps · {{ durationLabel }}</span>
      </footer>
    </div>

    <el-dialog
      v-model="exportDialogVisible"
      class="timelineExportDialog"
      title="导出成片"
      width="min(520px, calc(100vw - 32px))"
      alignCenter
      appendToBody
      :closeOnClickModal="false"
      :closeOnPressEscape="false"
      :showClose="false"
      data-timeline-export-dialog>
      <div class="exportBody">
        <template v-if="exporting || (!exportDone && !exportError && !exportCancelled)">
          <el-progress :percentage="exportPercent" :stroke-width="10" data-timeline-export-progress />
          <p class="exportStatus" data-timeline-export-status>{{ exportStatus }}</p>
          <p class="exportHint">导出使用服务端 FFmpeg；可随时取消，临时文件会自动清理。</p>
        </template>
        <el-alert v-else-if="exportError" :title="exportErrorTitle" :type="exportErrorType" :closable="false" showIcon data-timeline-export-error>
          <p class="exportErrorHint">{{ exportErrorHint }}</p>
          <div class="exportErrorActions">
            <el-button size="small" type="primary" plain data-timeline-export-retry @click="retryExport">重试导出</el-button>
            <el-button size="small" data-timeline-export-check @click="checkExportAssets">检查资产</el-button>
          </div>
          <details v-if="exportErrorDetail" class="exportErrorDetails">
            <summary>诊断详情</summary>
            <pre>{{ exportErrorDetail }}</pre>
          </details>
        </el-alert>
        <el-alert v-else-if="exportCancelled" title="已取消导出，临时文件已清理" type="info" :closable="false" showIcon data-timeline-export-cancelled />
        <template v-else>
          <el-result
            icon="success"
            title="成片已导出"
            :sub-title="exportResult ? `${exportResult.durationSeconds.toFixed(1)} 秒 · ${exportResult.width}×${exportResult.height}` : ''" />
          <p v-if="exportResult" class="exportAspect" :class="{ review: exportAspectMismatch }" data-timeline-export-aspect>
            目标画幅 {{ exportTargetRatio || "未确认" }} · 实际 {{ aspectLabel(exportResult.width, exportResult.height) }}{{ exportAspectMismatch ? "（待复核）" : "" }}
          </p>
          <p v-if="exportResult" class="exportPath" data-timeline-export-path>{{ exportResult.outputPath }}</p>
          <p v-if="exportResult?.reviewPath" class="exportPath" data-timeline-export-review>审片对照页：{{ exportResult.reviewPath }}</p>
        </template>
        <el-alert v-if="exportWarnings.length" class="exportWarnings" type="warning" :closable="false" showIcon data-timeline-export-warnings>
          <template #title>导出提示（{{ exportWarnings.length }}）</template>
          <ul>
            <li v-for="(warning, index) in exportWarnings" :key="`${warning.code}:${index}`">{{ warning.message }}</li>
          </ul>
        </el-alert>
      </div>
      <template #footer>
        <el-button v-if="exporting" data-timeline-export-cancel @click="cancelExport">取消</el-button>
        <template v-else>
          <el-button v-if="exportResult?.assetPath" data-timeline-export-library @click="openExportAssetLibrary">在资产库中查看</el-button>
          <el-button type="primary" data-timeline-export-close @click="exportDialogVisible = false">关闭</el-button>
        </template>
      </template>
    </el-dialog>

    <assetLibraryDialog v-model="assetLibraryVisible" />
  </section>
</template>

<script setup lang="ts">
import { computed, inject, onActivated, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { storeToRefs } from "pinia";
import { ElMessage, ElMessageBox } from "element-plus";
import { t } from "@easyvideogen/i18n/vue";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowBackUp,
  IconArrowForwardUp,
  IconCircleCheck,
  IconDeviceFloppy,
  IconDownload,
  IconEye,
  IconEyeOff,
  IconFileText,
  IconLibrary,
  IconMaximize,
  IconMinimize,
  IconMusic,
  IconPhoto,
  IconPlus,
  IconRefresh,
  IconScissors,
  IconTimeline,
  IconTrash,
  IconVideo,
  IconVolume,
  IconVolumeOff,
  IconX,
} from "@tabler/icons-vue";
import {
  TimelineValidationError,
  createMediaTime,
  formatTimecode,
  type Easing,
  type Timeline,
  type TimelineAssetKind,
  type TimelineAssetRef,
  type TimelineClip,
  type TimelineIssue,
  type TimelineSubtitleStyle,
  type TimelineTrack,
  type TimelineTransform,
  type TimelineTransition,
  type TimelineTransitionKind,
  normalizeCanvasPath,
  resolveSubtitleStyle,
  serializeTimeline,
} from "@easyvideogen/node-shared/timeline";
import { mediaKind } from "@easyvideogen/server/mediaKind";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { useWorkspaceStore } from "@/stores/workspace";
import { useTimelineStore } from "@/stores/timeline";
import { generalSettings } from "@/stores/settings";
import { createCommandRegistry, timelineCommandDefinitions, type CommandContext } from "@/lib/commands";
import { readCanvasFiles } from "../canvas/canvasFiles";
import assetLibraryDialog from "@/pages/home/assetLibraryDialog.vue";
import timelinePreview from "./timelinePreview.vue";
import assetPreview from "./assetPreview.vue";
import {
  cancelExportTask,
  exportTimeline,
  getActiveExportTask,
  TimelineExportCancelledError,
  TimelineExportError,
  waitForExportTask,
  type TimelineExportResult,
  type TimelineExportWarning,
} from "./timelineExport";
import {
  canvasTimelineDocumentPath,
  createEmptyTimeline,
  ensureTimelineDirectory,
  readTimelineProject,
  timelineProjectDirectory,
  timelineProjectPath,
  type TimelineReadResult,
} from "./timelineProject";
import { workspaceConflictActions, workspaceConflictMessage } from "@/lib/workspaceConflict";
import { layoutTimeline, type TimelineClipLayout } from "./timelineLayout";
import {
  addTrack,
  applySourceDuration,
  classifyClipTrim,
  clipEnd,
  createPlaceholderClip,
  frameTicks,
  insertClip,
  isAssetCompatible,
  locateClip,
  moveClip,
  moveClipToFreeSpace,
  relinkClipAsset,
  removeClip,
  resolveClipDrop,
  resolveFreeMoveTarget,
  restoreNaturalClipDuration,
  roundTicksToFrame,
  splitClipAt,
  TimelineOverlapError,
  trackKindForAsset,
  updateClipSettings,
  updateClipTiming,
  updateClipTrim,
  updateSubtitleStyle,
  updateTrackSettings,
} from "./timelineOps";
import { countSubtitleCues, importSubtitleCues, parseSubtitleText, serializeSrt, serializeVtt } from "./timelineSubtitles";
import {
  inspectAssetLifecycle,
  resolveStaleReference,
  saveAssetLifecycle,
  type AssetLifecycleSnapshot,
  type ClipAssetState,
} from "./timelineAssetLifecycle";
import {
  inferAssetId,
  isTimelineAssetDrag,
  readTimelineAssetDrag,
  startTimelineAssetDrag,
  type TimelineAssetDragPayload,
} from "./timelineDrag";

type TimelineAsset = TimelineAssetDragPayload & { name: string; versionAt?: number; requestedRatio?: string };

const defaultClipSeconds = 5;
const snapPixels = 8;
const assetIcons = { video: IconVideo, audio: IconMusic, image: IconPhoto, text: IconFileText } as const;
const assetKindLabels: Record<TimelineAssetKind, string> = { video: "视频", audio: "音频", image: "图片", text: "文字" };
const trackKindLabels: Record<TimelineTrack["kind"], string> = { video: "视频", audio: "音频", text: "文字", effect: "效果" };

const workspace = useWorkspaceStore();
const timelineStore = useTimelineStore();
const { timeline, status, issues, saving, saveError, saveConflict, readOnly, canvasEntries } = storeToRefs(timelineStore);
const currentCanvasPath = inject<() => string>("currentCanvasPath", () => "");
const directory = computed(() => workspace.project?.directory ?? "");
const canvasPath = computed(() => directory.value ? currentCanvasPath() : "");
const files = computed(() => directory.value ? useWorkspaceFiles(directory.value) : undefined);
const lifetime = new AbortController();
const panelElement = ref<HTMLElement>();
const trackCanvasRef = ref<HTMLElement>();
const subtitleInput = ref<HTMLInputElement>();
const loading = ref(true);
// ACT: 当前画布节点输出、当前时间轴引用和未归属文件分开保存；assets 只合并前两类，避免磁盘文件被猜给当前画布。
const canvasAssets = shallowRef<TimelineAsset[]>([]);
const unassignedAssets = shallowRef<TimelineAsset[]>([]);
const allCanvasAssets = ref(false);
const timelineAssets = computed<TimelineAsset[]>(() => {
  const target = canvasPath.value;
  const result: TimelineAsset[] = [];
  for (const track of timeline.value.tracks) {
    for (const clip of track.clips) {
      const ref = clip.assetRef;
      if (ref.canvasPath && !sameCanvasPath(ref.canvasPath, target)) {
        if (!allCanvasAssets.value) continue;
      }
      const owner = ref.canvasPath || target;
      // ACT: 旧片段可能只存路径；用当前画布节点输出补回同一 nodeId，让资产库按同一身份去重，而不是出现两条同名素材。
      const sameFile = !ref.nodeId && ref.path
        ? canvasAssets.value.find(asset => asset.kind === ref.kind && sameCanvasPath(asset.canvasPath, owner) && asset.path === ref.path)
        : undefined;
      const nodeId = ref.nodeId ?? sameFile?.nodeId;
      result.push({
        assetId: ref.assetId,
        kind: ref.kind,
        name: clip.name || ref.assetId,
        canvasPath: owner,
        ...(nodeId ? { nodeId } : {}),
        ...(ref.shotId ? { shotId: ref.shotId } : {}),
        ...(ref.path ? { path: ref.path } : {}),
        ...(ref.mimeType ? { mimeType: ref.mimeType } : {}),
        ...(ref.requestedDurationSeconds !== undefined ? { requestedDurationSeconds: ref.requestedDurationSeconds } : {}),
      });
    }
  }
  return result;
});
const assets = computed(() => mergeTimelineAssets([...canvasAssets.value, ...timelineAssets.value]));
const assetsLoading = ref(false);
const assetsError = ref("");
let assetLoadRun = 0;
let assetRefreshQueued = false;
let assetController: AbortController | undefined;
const canvasPaths = shallowRef<Set<string>>(new Set());
const lifecycleStates = shallowRef<Record<string, ClipAssetState>>({});
const lifecycleSnapshot = shallowRef<AssetLifecycleSnapshot>({ version: 1, entries: {} });
const lifecycleLoading = ref(false);
const lifecycleError = ref("");
const relinkKey = ref("");
const exportDialogVisible = ref(false);
const assetLibraryVisible = ref(false);
const exporting = ref(false);
const exportDone = ref(false);
const exportCancelled = ref(false);
const exportPercent = ref(0);
const exportStatus = ref("");
const exportError = ref("");
const exportErrorCode = ref("");
const exportErrorDetail = ref("");
const exportErrorRecoverable = computed(() => !exportErrorCode.value
  || exportErrorCode.value === "TIMELINE_EXPORT_MISSING"
  || exportErrorCode.value === "TIMELINE_TEXT_UNAVAILABLE"
  || exportErrorCode.value === "TIMELINE_EXPORT_BUSY");
const exportErrorTitle = computed(() => {
  if (exportErrorCode.value === "TIMELINE_EXPORT_BUSY") return "导出结果未确认";
  if (exportErrorCode.value === "TIMELINE_EXPORT_MISSING") return "有素材缺失，导出未完成";
  if (exportErrorCode.value === "TIMELINE_TEXT_UNAVAILABLE") return "有文字暂时无法渲染";
  return "导出没有完成";
});
const exportErrorType = computed<"warning" | "error">(() => exportErrorRecoverable.value ? "warning" : "error");
const exportErrorHint = computed(() => {
  if (exportErrorCode.value === "TIMELINE_EXPORT_BUSY") return "后台任务可能仍在运行，请稍后重新载入或到任务中心核对后再决定是否重试。";
  if (exportErrorCode.value === "TIMELINE_EXPORT_MISSING") return "先检查资产并补齐缺失文件，或按提示跳过缺失片段后重试。";
  if (exportErrorCode.value === "TIMELINE_TEXT_UNAVAILABLE") return "可以检查文字轨后重试，或按提示移除无法渲染的文字。";
  return "可以先重试；如果反复失败，请检查资产或展开诊断详情。";
});
const exportWarnings = shallowRef<TimelineExportWarning[]>([]);
const exportResult = shallowRef<TimelineExportResult>();
let exportController: AbortController | undefined;
let exportRequestId = "";
let exportTaskId = "";
let exportGeneration = 0;
let restoringActiveExport = false;
let lifecycleRun = 0;
const selectedClipId = ref("");
// ACT: 素材库选择与轨道片段检查器是两件事，独立状态避免点资产时出现片段检查器。
const selectedAsset = shallowRef<TimelineAsset>();
const previewDockRef = ref<HTMLElement>();
const fullscreen = ref(false);
const playheadTicks = ref(0);
const playing = ref(false);
const dragState = shallowRef<ClipGesture>();
const history = shallowRef<Timeline[]>([]);
const historyIndex = ref(0);

interface ClipGesture {
  mode: "move" | "trimIn" | "trimOut";
  clipId: string;
  sourceTrackId: string;
  before: Timeline;
  originalClip: TimelineClip;
  pointerStartX: number;
  spanTicks: number;
  laneWidth: number;
  moved: boolean;
  /** ACT: 移动手势只记录目标轨道与目标起点，松手才提交；拖动中不改正式时间轴。 */
  previewTrackId?: string;
  previewStartTicks?: number;
  previewError?: string;
  lastError?: string;
}

const layout = computed(() => layoutTimeline(timeline.value, dragState.value?.spanTicks));
const trackCount = computed(() => timeline.value.tracks.length);
// ACT: dock 高度随轨数增长（标尺 26px + 48px/轨），55vh 封顶；超出 dock 可视高度后由 dock 自身纵向滚动兜底（见 .timelineDock overflow-y），不再依赖 timelineBody 内部滚动；>3 轨时解除"只能 3 轨"的视觉瓶颈
const workspaceMinHeight = computed(() => `min(${Math.max(170, 26 + 48 * trackCount.value)}px, 55vh)`);
const clipCount = computed(() => timeline.value.tracks.reduce((count, track) => count + track.clips.length, 0));
const durationLabel = computed(() => formatSeconds(layout.value.durationSeconds));
const frameRateLabel = computed(() => Number((timeline.value.fps.numerator / timeline.value.fps.denominator).toFixed(3)));
const statusLabel = computed(() => ({
  loaded: "快照已加载",
  missing: "尚无快照",
  recovered: "已回退空轴",
})[status.value]);
const statusType = computed(() => status.value === "loaded" ? "success" : status.value === "recovered" ? "warning" : "info");
const message = computed(() => {
  // ACT: 操作类错误只用一次性提示；顶部只保留保存冲突、保存失败和只读这类需要持续可见的状态。
  if (saveConflict.value) return workspaceConflictMessage;
  if (saveError.value) return `自动保存失败：${saveError.value}`;
  if (readOnly.value) return `当前画布的时间轴条目版本与当前契约不兼容，已只读打开（${canvasTimelineDocumentPath} 保持原样、不会被覆盖）；面板中显示的是一份空时间轴，不会写回原文件。`;
  return "";
});
const selectedLocation = computed(() => selectedClipId.value ? locateClip(timeline.value, selectedClipId.value) : undefined);
const selectedClipState = computed(() => selectedClipId.value ? lifecycleStates.value[selectedClipId.value] : undefined);
const selectedClipLabel = computed(() => selectedLocation.value ? clipName(selectedLocation.value.clip) : "");
const selectedClip = computed(() => selectedLocation.value?.clip);
const selectedTrack = computed(() => selectedLocation.value?.track);
const subtitleStyle = computed(() => resolveSubtitleStyle(timeline.value.subtitleStyle));
const selectedTrimOrigin = computed(() => selectedClip.value ? classifyClipTrim(selectedClip.value, frameTicks(timeline.value)) : "unknown");
const selectedTrimOriginLabel = computed(() => ({
  full: "已覆盖完整源时长",
  default: "默认裁剪（生成时按请求时长截短）",
  manual: "用户主动裁剪",
  unknown: "无法判断裁剪来源",
}[selectedTrimOrigin.value]));
const selectedClipMayClip = computed(() => {
  const clip = selectedClip.value;
  if (!clip) return false;
  const volumeCurve = clip.animations?.find(item => item.property === "volume");
  const volumes = volumeCurve?.keyframes.map(keyframe => keyframe.value) ?? [clip.volume ?? 1];
  return volumes.some(volume => volume * (selectedTrack.value?.volume ?? 1) > 1);
});
const inspectorStatus = computed(() => selectedClipState.value?.status ?? "ok");
const inspectorStatusLabel = computed(() => ({ ok: "正常", missing: "资产缺失", stale: "待更新", error: "校验失败" }[inspectorStatus.value]));
const inspectorStatusType = computed(() => ({ ok: "success", missing: "danger", stale: "warning", error: "danger" }[inspectorStatus.value] as "success" | "danger" | "warning"));
const inspectorStatusIcon = computed(() => ({ ok: IconCircleCheck, missing: IconAlertTriangle, stale: IconAlertCircle, error: IconAlertTriangle }[inspectorStatus.value]));
const frameSeconds = computed(() => frameTicks(timeline.value) / timeline.value.timebase);
const lifecycleCounts = computed(() => {
  let missing = 0;
  let stale = 0;
  let errors = 0;
  for (const state of Object.values(lifecycleStates.value)) {
    if (state.status === "missing") missing++;
    else if (state.status === "stale") stale++;
    else if (state.status === "error") errors++;
  }
  return { missing, stale, errors };
});
const relinkCandidates = computed(() => {
  const location = selectedLocation.value;
  if (!location) return [] as TimelineAsset[];
  return assets.value.filter(asset => isAssetCompatible(location.track.kind, asset.kind) && !isForeignAsset(asset));
});

function sameCanvasPath(left: string | undefined, right: string | undefined) {
  // ACT: 画布路径精确比较；a.json 与 A.json 在大小写敏感磁盘上是两张画布。
  return !!left && !!right && normalizeCanvasPath(left) === normalizeCanvasPath(right);
}

function isForeignClip(clip: TimelineClip) {
  return !!clip.assetRef.canvasPath && !!canvasPath.value && !sameCanvasPath(clip.assetRef.canvasPath, canvasPath.value);
}

function isForeignAsset(asset: TimelineAsset) {
  return !!asset.canvasPath && !!canvasPath.value && !sameCanvasPath(asset.canvasPath, canvasPath.value);
}

// ACT: 分组顺序是需求固定的文本/图片/视频/音频；每组内部维持 loadAssets 的既有排序。
const assetGroupOrder: TimelineAssetKind[] = ["text", "image", "video", "audio"];
const assetGroups = computed(() => assetGroupOrder.map(kind => ({
  kind,
  label: assetKindLabels[kind],
  items: assets.value.filter(asset => asset.kind === kind),
})));
const selectedAssetKey = computed(() => selectedAsset.value ? assetKey(selectedAsset.value) : "");

function selectAsset(asset: TimelineAsset) {
  selectedAsset.value = asset;
  // ACT: 选中资产时停掉成片播放，避免预览声音与时间轴混音同时响。
  playing.value = false;
}

function clearSelectedAsset() {
  selectedAsset.value = undefined;
}

// ACT: 资产刷新后选中项可能已消失；继续播放旧地址会让预览与素材库不一致。
watch(assets, list => {
  if (!selectedAsset.value) return;
  const key = selectedAssetKey.value;
  if (!list.some(asset => assetKey(asset) === key)) selectedAsset.value = undefined;
});

async function toggleFullscreen() {
  const element = previewDockRef.value;
  if (!element) return;
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await element.requestFullscreen();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "无法切换全屏");
  }
}

function syncFullscreen() {
  fullscreen.value = document.fullscreenElement === previewDockRef.value;
}

const foreignClips = computed(() => timeline.value.tracks.flatMap(track => track.clips.filter(isForeignClip)));
const foreignClipCount = computed(() => foreignClips.value.length);
const previewTimeline = computed<Timeline>(() => {
  if (!foreignClipCount.value) return timeline.value;
  return {
    ...timeline.value,
    tracks: timeline.value.tracks.map(track => ({
      ...track,
      clips: track.clips.filter(clip => !isForeignClip(clip)),
    })),
  };
});
function assetForClip(clip: TimelineClip) {
  const ref = clip.assetRef;
  // ACT: 画布身份优先。同一路径可能同时命中旧节点资产，不能在一个 find 的 OR 里先命中路径。
  const byIdentity = ref.canvasPath && ref.nodeId
    ? assets.value.find(asset => sameCanvasPath(asset.canvasPath, ref.canvasPath) && asset.nodeId === ref.nodeId)
    : undefined;
  if (byIdentity) return byIdentity;
  if (ref.path) {
    const byPath = assets.value.find(asset => asset.path === ref.path);
    if (byPath) return byPath;
  }
  if (!ref.canvasPath && !ref.path) return assets.value.find(asset => asset.assetId === ref.assetId);
  return undefined;
}
const targetRatio = computed(() => {
  let ratio: string | undefined;
  let ratioKey: string | undefined;
  for (const track of timeline.value.tracks) {
    if (track.kind !== "video" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false || (clip.assetRef.kind !== "video" && clip.assetRef.kind !== "image") || isForeignClip(clip)) continue;
      // 缺失片段不能决定目标画幅；等生命周期确认后由下一个可用片段提供。
      if (lifecycleStates.value[clip.id]?.status === "missing") continue;
      const raw = assetForClip(clip)?.requestedRatio;
      const match = raw?.trim().match(/^(\d+)\s*[:/]\s*(\d+)$/);
      // adaptive 等能力标签和 0 边比例表示没有明确目标比例；继续找后续可靠片段。
      if (!raw || !match || Number(match[1]) <= 0 || Number(match[2]) <= 0) continue;
      const key = raw.replace(/\s+/g, "").replace("/", ":");
      // 多个可靠片段比例冲突时交给服务端按“无明确目标”记录警告，不悄悄任选第一个。
      if (ratioKey && key !== ratioKey) return undefined;
      ratio = raw;
      ratioKey = key;
    }
  }
  return ratio;
});

type LegacyOwnership = "none" | "current" | "other" | "mixed";
const legacyTimeline = shallowRef<TimelineReadResult>();
const legacyOwnership = computed<LegacyOwnership>(() => {
  const clips = legacyTimeline.value?.timeline.tracks.flatMap(track => track.clips) ?? [];
  if (!clips.length) return "none";
  const sources = clips.map(clip => clip.assetRef.canvasPath);
  if (sources.some(source => !source)) return "mixed";
  // ACT: 画布路径精确去重；a.json 与 A.json 是两个归属，折叠会把 mixed 误判成单一来源。
  const unique = [...new Set(sources.map(source => normalizeCanvasPath(source!)))];
  if (unique.length !== 1) return "mixed";
  return sameCanvasPath(sources[0], canvasPath.value) ? "current" : "other";
});
const legacySources = computed(() => {
  const groups = new Map<string, number>();
  for (const clip of legacyTimeline.value?.timeline.tracks.flatMap(track => track.clips) ?? []) {
    const key = clip.assetRef.canvasPath || "";
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return [...groups.entries()].map(([sourceCanvasPath, clipCount]) => ({ canvasPath: sourceCanvasPath, clipCount }));
});
const legacySummary = computed(() => {
  const source = legacyTimeline.value;
  if (!source) return "";
  const tracks = source.timeline.tracks.length;
  const clips = source.timeline.tracks.reduce((count, track) => count + track.clips.length, 0);
  return `共 ${tracks} 轨、${clips} 个片段；只有全部片段都能证明属于当前画布时才允许恢复，其他情况仅保留为只读来源。`;
});
const canRestoreLegacy = computed(() => {
  const source = legacyTimeline.value;
  if (!source || source.readOnly || source.issues.length || legacyOwnership.value !== "current" || readOnly.value || saveConflict.value) return false;
  return timeline.value.tracks.every(track => track.clips.length === 0);
});
const unassignedCanvasEntries = computed(() => {
  if (!canvasPaths.value.size) return [];
  const known = new Set([...canvasPaths.value].map(path => normalizeCanvasPath(path)));
  // ACT: 默认只读取当前画布，不能把其他画布的条目误报成“已删除/无法归属”；只有显式查看全部画布时才做差集。
  return canvasEntries.value.filter(entry => {
    const key = normalizeCanvasPath(entry.canvasPath);
    return key.startsWith("archived/") || (allCanvasAssets.value && !known.has(key));
  });
});

function ratioValue(value: string | undefined) {
  const match = value?.trim().match(/^(\d+)\s*[:/]\s*(\d+)$/);
  if (!match) return undefined;
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  return numerator > 0 && denominator > 0 ? numerator / denominator : undefined;
}

function aspectLabel(width: number, height: number) {
  if (!width || !height) return "未知";
  const gcd = (left: number, right: number): number => right ? gcd(right, left % right) : left;
  const divisor = gcd(width, height);
  return `${width / divisor}:${height / divisor}`;
}

const exportTargetRatio = ref("");
const exportAspectMismatch = computed(() => {
  if (!exportResult.value) return false;
  const target = ratioValue(exportTargetRatio.value);
  if (!target) return false;
  const actual = exportResult.value.width / exportResult.value.height;
  return Math.abs(actual - target) / target > 0.01;
});

function aspectReviewWarning(result: TimelineExportResult, target: string): TimelineExportWarning | undefined {
  const targetValue = ratioValue(target);
  if (!targetValue || !result.width || !result.height) return undefined;
  const actual = result.width / result.height;
  if (Math.abs(actual - targetValue) / targetValue <= 0.01) return undefined;
  return {
    code: "timeline-aspect-mismatch",
    message: `成片实际画幅 ${aspectLabel(result.width, result.height)} 与目标 ${target} 不一致，请复核后再采用。`,
  };
}

function applyExportResultWarnings(result: TimelineExportResult, target: string) {
  const review = aspectReviewWarning(result, target);
  exportWarnings.value = review ? [...result.warnings, review] : result.warnings;
}
const canUndo = computed(() => historyIndex.value > 0 && !dragState.value);
const canRedo = computed(() => historyIndex.value < history.value.length - 1 && !dragState.value);
const canSplit = computed(() => {
  const location = selectedLocation.value;
  if (!location) return false;
  const frame = frameTicks(timeline.value);
  return playheadTicks.value - location.clip.start.ticks >= frame
    && clipEnd(location.clip).ticks - playheadTicks.value >= frame;
});
const playheadPercent = computed(() => toPercent(playheadTicks.value, layout.value.spanTicks));
const playheadLabel = computed(() => formatTimecode(createMediaTime(playheadTicks.value, timeline.value.timebase), timeline.value.fps));

function toPercent(value: number, total: number) {
  return Math.min(100, Math.max(0, total > 0 ? (value / total) * 100 : 0));
}

function formatSeconds(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const total = Math.round(seconds);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function clipName(clip: TimelineClip) {
  return clip.name || clip.assetRef.assetId;
}

function clipStatus(clipId: string) {
  return lifecycleStates.value[clipId]?.status ?? "ok";
}

function trackHiddenTitle(track: TimelineTrack) {
  return track.hidden ? t`显示轨道` : t`隐藏轨道`;
}

function trackMutedTitle(track: TimelineTrack) {
  return track.muted ? t`取消静音` : t`静音轨道`;
}

function setTrackHidden(track: TimelineTrack, hidden: boolean) {
  const before = timeline.value;
  try {
    timeline.value = updateTrackSettings(before, track.id, { hidden });
    flushPendingHistory();
    recordHistory(before);
    issues.value = [];
  } catch (error) {
    failOperation(error);
  }
}

function setTrackMuted(track: TimelineTrack, muted: boolean) {
  const before = timeline.value;
  try {
    timeline.value = updateTrackSettings(before, track.id, { muted });
    flushPendingHistory();
    recordHistory(before);
    issues.value = [];
  } catch (error) {
    failOperation(error);
  }
}

function clipTitle(item: TimelineClipLayout) {
  const state = lifecycleStates.value[item.clip.id];
  const suffix = state && state.status !== "ok" ? `｜${state.message}` : "";
  const foreign = isForeignClip(item.clip) ? `｜其他画布：${item.clip.assetRef.canvasPath}` : "";
  return `${clipName(item.clip)}｜${item.startLabel} – ${item.endLabel}（${item.durationLabel}）${suffix}${foreign}`;
}

function assetIcon(kind: TimelineAssetKind) {
  return assetIcons[kind];
}

function assetKindLabel(kind: TimelineAssetKind) {
  return assetKindLabels[kind];
}

function assetKey(asset: TimelineAsset) {
  // ACT: 同一媒体路径可能被不同画布、不同节点引用，画幅与归属配置必须按 canvasPath/nodeId 区分，不能只用 kind|path 去重。
  return `${asset.kind}|${asset.canvasPath ?? ""}|${asset.nodeId ?? ""}|${asset.path ?? asset.assetId}`;
}

function mergeTimelineAssets(list: TimelineAsset[]) {
  const seen = new Set<string>();
  return list.filter(asset => {
    const key = assetKey(asset);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((left, right) => left.kind.localeCompare(right.kind) || left.name.localeCompare(right.name, "zh-CN"));
}

function assetTitle(asset: TimelineAsset) {
  return `${asset.name}｜${assetKindLabel(asset.kind)}${asset.canvasPath ? `｜${asset.canvasPath}` : ""}${asset.path ? `｜${asset.path}` : ""}`;
}

function report(error: unknown) {
  if (error instanceof TimelineValidationError) {
    issues.value = [...error.issues];
    return friendlyTimelineError(error.issues);
  }
  return error instanceof Error ? error.message : "时间轴操作失败";
}

// ACT: 契约错误只用于内部定位；界面展示按用户下一步动作改写，不显示 JSON 路径和数组下标。
function friendlyIssue(issue: TimelineIssue) {
  switch (issue.code) {
    case "overlap": return "这个位置已有片段，请拖到空白位置或换一条同类型轨道";
    case "invalid_reference": return "片段引用的资产不可用，请重新链接";
    case "out_of_bounds": return "片段超出时间轴范围，请调整起点或时长";
    case "invalid_duration": return "片段时长无效，请至少保留一帧";
    case "duplicate_id": return "片段标识重复，请重新载入时间轴";
    case "invalid_json": return "时间轴文件无法读取，请重新载入";
    default: return "时间轴有一项设置不符合要求，请调整后重试";
  }
}

function friendlyTimelineError(list: readonly TimelineIssue[]) {
  const first = list[0];
  if (!first) return "时间轴操作未完成，请重试";
  const text = friendlyIssue(first);
  return list.length > 1 ? `${text}（共 ${list.length} 处需要调整）` : text;
}

function failOperation(error: unknown) {
  const text = report(error);
  ElMessage.error(text);
}

function resetHistory(next: Timeline) {
  history.value = [structuredClone(next)];
  historyIndex.value = 0;
}

function replaceCurrentHistory(next: Timeline) {
  if (!history.value.length) return;
  const entries = [...history.value];
  entries[historyIndex.value] = structuredClone(next);
  history.value = entries;
}

function recordHistory(before: Timeline) {
  const current = timeline.value;
  const base = history.value[historyIndex.value];
  if (base && JSON.stringify(base) === JSON.stringify(current)) return;
  if (JSON.stringify(before) === JSON.stringify(current)) return;
  const entries = history.value.slice(0, historyIndex.value + 1);
  entries.push(structuredClone(current));
  history.value = entries.slice(-51);
  historyIndex.value = history.value.length - 1;
}

let pendingHistoryBefore: Timeline | undefined;
let pendingHistoryTimer = 0;

function flushPendingHistory() {
  window.clearTimeout(pendingHistoryTimer);
  pendingHistoryTimer = 0;
  const before = pendingHistoryBefore;
  pendingHistoryBefore = undefined;
  if (before) recordHistory(before);
}

function queueHistory(before: Timeline) {
  if (!pendingHistoryBefore) pendingHistoryBefore = before;
  window.clearTimeout(pendingHistoryTimer);
  pendingHistoryTimer = window.setTimeout(flushPendingHistory, 600);
}

function applyHistory(index: number) {
  const entry = history.value[index];
  if (!entry) return;
  pendingHistoryBefore = undefined;
  window.clearTimeout(pendingHistoryTimer);
  pendingHistoryTimer = 0;
  timeline.value = structuredClone(entry);
  historyIndex.value = index;
  if (selectedClipId.value && !locateClip(timeline.value, selectedClipId.value)) selectedClipId.value = "";
  playheadTicks.value = Math.min(playheadTicks.value, layout.value.spanTicks);
  if (!timeline.value.tracks.length) playing.value = false;
  issues.value = [];
  void refreshLifecycle();
}

function undo() {
  if (pendingHistoryBefore) flushPendingHistory();
  if (!canUndo.value) return;
  applyHistory(historyIndex.value - 1);
}

function redo() {
  if (pendingHistoryBefore) flushPendingHistory();
  if (!canRedo.value) return;
  applyHistory(historyIndex.value + 1);
}

const commandRegistry = createCommandRegistry();
const whenTimelineFocused = (context: CommandContext) =>
  !context.composing && !!panelElement.value && context.target instanceof Node && panelElement.value.contains(context.target);
const whenTimelineCommand = (context: CommandContext) => whenTimelineFocused(context) && !context.editable;

for (const definition of timelineCommandDefinitions) {
  commandRegistry.register({
    id: definition.id,
    title: definition.title,
    shortcut: definition.shortcut,
    when: whenTimelineCommand,
    run: context => {
      context.event.preventDefault();
      const repeatable = definition.id === "timeline.prevFrame" || definition.id === "timeline.nextFrame";
      if (context.event.repeat && !repeatable) return;
      if (definition.id === "timeline.addClip") addClip();
      else if (definition.id === "timeline.deleteClip") deleteSelected();
      else if (definition.id === "timeline.splitClip") splitSelected();
      else if (definition.id === "timeline.togglePlayback") togglePlayback();
      else if (definition.id === "timeline.prevFrame") stepFrame(-1);
      else if (definition.id === "timeline.nextFrame") stepFrame(1);
      else if (definition.id === "timeline.export") void requestExport();
    },
  });
}

commandRegistry.register({
  id: "timeline.undo",
  title: "时间轴撤销",
  shortcut: () => generalSettings.value.canvasShortcuts.undo,
  when: whenTimelineCommand,
  run: context => {
    context.event.preventDefault();
    undo();
  },
});
commandRegistry.register({
  id: "timeline.redo",
  title: "时间轴重做",
  shortcut: () => generalSettings.value.canvasShortcuts.redo,
  when: whenTimelineCommand,
  run: context => {
    context.event.preventDefault();
    redo();
  },
});

function togglePlayback() {
  if (!timeline.value.tracks.length) return;
  playing.value = !playing.value;
}

function stepFrame(direction: -1 | 1) {
  playing.value = false;
  const frame = frameTicks(timeline.value);
  const max = Math.max(0, layout.value.spanTicks);
  playheadTicks.value = Math.min(max, Math.max(0, playheadTicks.value + direction * frame));
}

function addClip() {
  const before = timeline.value;
  try {
    const result = createPlaceholderClip(before, playheadTicks.value);
    timeline.value = result.timeline;
    selectedClipId.value = result.clipId;
    const inserted = locateClip(result.timeline, result.clipId);
    if (inserted) playheadTicks.value = inserted.clip.start.ticks;
    flushPendingHistory();
    recordHistory(before);
    issues.value = [];
    void refreshLifecycle();
    ElMessage.success("已新建文字片段，可在检查器修改名称与时间");
  } catch (error) {
    failOperation(error);
  }
}

function addTrackCommand(command: string | number | object) {
  if (command !== "video" && command !== "audio" && command !== "text" && command !== "effect") return;
  const before = timeline.value;
  try {
    const result = addTrack(before, command);
    timeline.value = result.timeline;
    flushPendingHistory();
    recordHistory(before);
    issues.value = [];
    ElMessage.success(`已添加${trackKindLabels[command]}轨`);
  } catch (error) {
    failOperation(error);
  }
}

function deleteSelected() {
  const location = selectedLocation.value;
  if (!location) return;
  const before = timeline.value;
  try {
    timeline.value = removeClip(before, location.clip.id);
    selectedClipId.value = "";
    flushPendingHistory();
    recordHistory(before);
    issues.value = [];
    void refreshLifecycle();
    ElMessage.success("片段已删除");
  } catch (error) {
    failOperation(error);
  }
}

function seconds(ticks: number) {
  return ticks / timeline.value.timebase;
}

function secondsToTicks(value: number) {
  return roundTicksToFrame(Math.round(value * timeline.value.timebase), frameTicks(timeline.value));
}

function commitInspector(next: Timeline, coalesce: boolean) {
  const before = timeline.value;
  timeline.value = next;
  if (coalesce) queueHistory(before);
  else {
    flushPendingHistory();
    recordHistory(before);
  }
  issues.value = [];
}

function inspectorError(error: unknown) {
  const text = report(error);
  ElMessage.warning(text);
}

function setClipName(value: string) {
  const clip = selectedClip.value;
  if (!clip) return;
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, { name: value.trim() ? value : null }), false);
  } catch (error) {
    inspectorError(error);
  }
}

function setSubtitleStyle(key: keyof TimelineSubtitleStyle, value: unknown) {
  try {
    commitInspector(updateSubtitleStyle(timeline.value, { [key]: value } as Partial<TimelineSubtitleStyle>), true);
  } catch (error) {
    inspectorError(error);
  }
}

function subtitleCommand(command: string) {
  if (command === "import") {
    subtitleInput.value?.click();
    return;
  }
  const format = command === "exportVtt" ? "vtt" : "srt";
  const count = countSubtitleCues(timeline.value);
  if (!count) {
    ElMessage.warning("时间轴上没有带正文的文字片段");
    return;
  }
  const content = format === "vtt" ? serializeVtt(timeline.value) : serializeSrt(timeline.value);
  const base = (timeline.value.name || "timeline").replace(/[\\/:*?"<>|]/g, "_");
  const url = URL.createObjectURL(new Blob([content], { type: format === "vtt" ? "text/vtt" : "application/x-subrip" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${base}.${format}`;
  anchor.click();
  URL.revokeObjectURL(url);
  ElMessage.success(`已导出 ${count} 条字幕`);
}

async function onSubtitleFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    const { timeline: next, created } = importSubtitleCues(timeline.value, parseSubtitleText(await file.text()));
    commitInspector(next, false);
    ElMessage.success(`已导入 ${created} 条字幕`);
  } catch (error) {
    inspectorError(error);
  }
}

function setClipEnabled(value: string | number | boolean) {
  const clip = selectedClip.value;
  if (!clip) return;
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, { enabled: value === true }), false);
  } catch (error) {
    inspectorError(error);
  }
}

function sliderNumber(value: number | number[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function setClipVolume(value: number | number[] | undefined) {
  const clip = selectedClip.value;
  const volume = sliderNumber(value);
  if (!clip || volume === undefined) return;
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, { volume: Math.max(0, Number(volume)) }), true);
  } catch (error) {
    inspectorError(error);
  }
}

function setClipStart(value: number | undefined) {
  const clip = selectedClip.value;
  if (!clip || value === undefined) return;
  try {
    commitInspector(updateClipTiming(timeline.value, clip.id, { startTicks: secondsToTicks(Math.max(0, Number(value))) }), true);
  } catch (error) {
    inspectorError(error);
  }
}

function setClipTrimIn(value: number | undefined) {
  const clip = selectedClip.value;
  if (!clip || value === undefined) return;
  const frame = frameTicks(timeline.value);
  const maximum = Math.max(0, clip.trimOut.ticks - frame);
  const trimIn = Math.min(maximum, Math.max(0, secondsToTicks(Number(value))));
  try {
    commitInspector(updateClipTiming(timeline.value, clip.id, { trimInTicks: trimIn }), true);
  } catch (error) {
    inspectorError(error);
  }
}

function setClipTrimOut(value: number | undefined) {
  const clip = selectedClip.value;
  if (!clip || value === undefined) return;
  const frame = frameTicks(timeline.value);
  const source = clip.assetRef.sourceDuration?.ticks ?? Number.POSITIVE_INFINITY;
  const minimum = clip.trimIn.ticks + frame;
  const trimOut = Math.min(source, Math.max(minimum, secondsToTicks(Number(value))));
  try {
    commitInspector(updateClipTiming(timeline.value, clip.id, { trimOutTicks: trimOut }), true);
  } catch (error) {
    inspectorError(error);
  }
}

function currentTransform(clip: TimelineClip): TimelineTransform {
  return structuredClone(clip.transform ?? {});
}

function setTransformPoint(group: "position" | "scale", axis: "x" | "y", value: number | undefined) {
  const clip = selectedClip.value;
  if (!clip || value === undefined) return;
  const transform = currentTransform(clip);
  const fallback = group === "position" ? 0.5 : 1;
  const point = {
    x: transform[group]?.x ?? fallback,
    y: transform[group]?.y ?? fallback,
  };
  point[axis] = Number(value);
  transform[group] = point;
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, { transform }), true);
  } catch (error) {
    inspectorError(error);
  }
}

function setTransformRotation(value: number | undefined) {
  const clip = selectedClip.value;
  if (!clip || value === undefined) return;
  const transform = currentTransform(clip);
  transform.rotation = Number(value);
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, { transform }), true);
  } catch (error) {
    inspectorError(error);
  }
}

function setTransformOpacity(value: number | number[] | undefined) {
  const clip = selectedClip.value;
  const opacity = sliderNumber(value);
  if (!clip || opacity === undefined) return;
  const transform = currentTransform(clip);
  transform.opacity = Math.min(1, Math.max(0, Number(opacity)));
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, { transform }), true);
  } catch (error) {
    inspectorError(error);
  }
}

function defaultTransition(clip: TimelineClip, kind: TimelineTransitionKind): TimelineTransition {
  const frame = frameTicks(timeline.value);
  const desired = Math.min(Math.round(timeline.value.timebase * 0.5), clip.duration.ticks);
  return {
    kind,
    duration: createMediaTime(Math.max(frame, desired), timeline.value.timebase),
    easing: "easeInOut",
    ...(kind === "slide" || kind === "wipe" ? { direction: "left" as const } : {}),
  };
}

function setTransitionKind(value: string) {
  const clip = selectedClip.value;
  if (!clip) return;
  if (!value) {
    try {
      commitInspector(updateClipSettings(timeline.value, clip.id, { transition: null }), false);
    } catch (error) {
      inspectorError(error);
    }
    return;
  }
  const kind = value as TimelineTransitionKind;
  const current = clip.transition;
  const transition: TimelineTransition = {
    kind,
    duration: current?.duration ?? defaultTransition(clip, kind).duration,
    easing: current?.easing ?? "easeInOut",
    ...(kind === "slide" || kind === "wipe" ? { direction: current?.direction ?? "left" } : {}),
  };
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, { transition }), false);
  } catch (error) {
    inspectorError(error);
  }
}

function setTransitionDuration(value: number | undefined) {
  const clip = selectedClip.value;
  if (!clip?.transition || value === undefined) return;
  const frame = frameTicks(timeline.value);
  const duration = Math.min(clip.duration.ticks, Math.max(frame, secondsToTicks(Number(value))));
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, {
      transition: { ...clip.transition, duration: createMediaTime(duration, timeline.value.timebase) },
    }), true);
  } catch (error) {
    inspectorError(error);
  }
}

function setTransitionEasing(value: string) {
  const clip = selectedClip.value;
  if (!clip?.transition) return;
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, {
      transition: { ...clip.transition, easing: value as Easing },
    }), false);
  } catch (error) {
    inspectorError(error);
  }
}

function setTransitionDirection(value: string) {
  const clip = selectedClip.value;
  if (!clip?.transition) return;
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, {
      transition: { ...clip.transition, direction: value as NonNullable<TimelineTransition["direction"]> },
    }), false);
  } catch (error) {
    inspectorError(error);
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && selectedClipId.value) {
    selectedClipId.value = "";
    event.preventDefault();
    return;
  }
  commandRegistry.dispatch(event);
}

function focusPanel(event: PointerEvent) {
  if (!(event.target instanceof Element) || event.target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
  panelElement.value?.focus({ preventScroll: true });
}

function tickFromClientX(clientX: number, element: HTMLElement, spanTicks: number) {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0) return playheadTicks.value;
  return Math.max(0, ((clientX - rect.left) / rect.width) * spanTicks);
}

function setPlayheadFromEvent(event: PointerEvent) {
  if (event.button !== 0) return;
  // ACT: 点击轨道或标尺表示回到成片；否则资产预览会一直占着右侧画面。
  selectedAsset.value = undefined;
  const element = event.currentTarget as HTMLElement | null;
  if (!element) return;
  const ticks = tickFromClientX(event.clientX, element, layout.value.spanTicks);
  playheadTicks.value = Math.max(0, roundTicksToFrame(ticks, frameTicks(timeline.value)));
}

function onAssetDragStart(event: DragEvent, asset: TimelineAsset) {
  startTimelineAssetDrag(event, {
    assetId: asset.assetId,
    kind: asset.kind,
    name: asset.name,
    ...(asset.canvasPath ? { canvasPath: asset.canvasPath } : {}),
    ...(asset.nodeId ? { nodeId: asset.nodeId } : {}),
    ...(asset.shotId ? { shotId: asset.shotId } : {}),
    ...(asset.path ? { path: asset.path } : {}),
    ...(asset.mimeType ? { mimeType: asset.mimeType } : {}),
    ...(asset.sourceDurationSeconds !== undefined ? { sourceDurationSeconds: asset.sourceDurationSeconds } : {}),
    ...(asset.requestedDurationSeconds !== undefined ? { requestedDurationSeconds: asset.requestedDurationSeconds } : {}),
  });
}

function isDropSurface(target: EventTarget | null) {
  return target instanceof Element && !!target.closest(".timelineBody, .timelineEmpty");
}

function onTimelineDragOver(event: DragEvent) {
  if (!isTimelineAssetDrag(event) || !isDropSurface(event.target)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
}

function onRowDragOver(event: DragEvent) {
  if (!isTimelineAssetDrag(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
}

function onRowDrop(event: DragEvent, track: TimelineTrack) {
  if (!isTimelineAssetDrag(event)) return;
  event.preventDefault();
  const payload = readTimelineAssetDrag(event);
  if (!payload) {
    failOperation(new Error("无法识别拖入的时间轴资产"));
    return;
  }
  if (!isAssetCompatible(track.kind, payload.kind)) {
    failOperation(new Error(`${trackKindLabels[track.kind]}轨不接受${assetKindLabel(payload.kind)}资产`));
    return;
  }
  const lane = (event.currentTarget as HTMLElement).querySelector<HTMLElement>(".trackLane");
  const startTicks = lane ? roundTicksToFrame(tickFromClientX(event.clientX, lane, layout.value.spanTicks), frameTicks(timeline.value)) : playheadTicks.value;
  void insertAsset(payload, track.id, startTicks);
}

function onTimelineDrop(event: DragEvent) {
  if (!isTimelineAssetDrag(event) || !isDropSurface(event.target)) return;
  event.preventDefault();
  const payload = readTimelineAssetDrag(event);
  if (!payload) {
    failOperation(new Error("无法识别拖入的时间轴资产"));
    return;
  }
  const canvas = trackCanvasRef.value;
  const startTicks = canvas ? roundTicksToFrame(tickFromClientX(event.clientX, canvas, layout.value.spanTicks), frameTicks(timeline.value)) : playheadTicks.value;
  void insertAsset(payload, undefined, startTicks);
}

async function insertAsset(payload: TimelineAssetDragPayload, targetTrackId: string | undefined, startTicks: number) {
  const before = timeline.value;
  const timebase = before.timebase;
  // ACT: 请求时长只记录授权，不作为裁剪上限；源时长未知时先用编辑默认值，探测到真实时长后再回填完整片长。
  const seconds = payload.sourceDurationSeconds ?? defaultClipSeconds;
  const durationTicks = Math.max(frameTicks(before), Math.round(seconds * timebase));
  const sourceTicks = payload.sourceDurationSeconds !== undefined
    ? Math.max(frameTicks(before), Math.round(payload.sourceDurationSeconds * timebase))
    : undefined;
  const assetRef: TimelineAssetRef = {
    assetId: payload.assetId,
    kind: payload.kind,
    ...(payload.canvasPath ? { canvasPath: payload.canvasPath } : {}),
    ...(payload.nodeId ? { nodeId: payload.nodeId } : {}),
    ...(payload.shotId ? { shotId: payload.shotId } : {}),
    ...(payload.path ? { path: payload.path } : {}),
    ...(payload.mimeType ? { mimeType: payload.mimeType } : {}),
    ...(sourceTicks !== undefined ? { sourceDuration: createMediaTime(sourceTicks, timebase) } : {}),
    ...(payload.requestedDurationSeconds !== undefined ? { requestedDurationSeconds: payload.requestedDurationSeconds } : {}),
  };
  try {
    const result = insertClip(before, {
      ...(targetTrackId ? { targetTrackId } : {}),
      trackKind: trackKindForAsset(payload.kind),
      assetRef,
      ...(payload.name ? { name: payload.name } : {}),
      startTicks: roundTicksToFrame(startTicks, frameTicks(before)),
      durationTicks,
    });
    timeline.value = result.timeline;
    selectedClipId.value = result.clipId;
    const inserted = locateClip(result.timeline, result.clipId);
    if (inserted) playheadTicks.value = inserted.clip.start.ticks;
    issues.value = [];
    flushPendingHistory();
    recordHistory(before);
    void refreshLifecycle();
    ElMessage.success(`${assetKindLabel(payload.kind)}片段已加入${trackKindLabels[trackKindForAsset(payload.kind)]}轨`);
    if ((payload.kind === "video" || payload.kind === "audio") && payload.sourceDurationSeconds === undefined) {
      void probeAndApplySourceDuration(result.clipId, payload, durationTicks);
    }
  } catch (error) {
    if (error instanceof TimelineOverlapError) {
      issues.value = [];
      ElMessage.warning(error.message);
      return;
    }
    failOperation(error);
  }
}

async function probeAndApplySourceDuration(clipId: string, payload: TimelineAssetDragPayload, insertedTrimOutTicks: number) {
  const seconds = await probeSourceSeconds(payload);
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return;
  const current = locateClip(timeline.value, clipId)?.clip;
  // ACT: 只在入点仍为 0、出点仍是拖入时的默认值时延长到完整源；用户已手动改过裁剪就不覆盖。
  const untrimmedTrimOutTicks = current && current.trimIn.ticks === 0 && current.trimOut.ticks === insertedTrimOutTicks
    ? insertedTrimOutTicks
    : undefined;
  try {
    const next = applySourceDuration(timeline.value, clipId, Math.round(seconds * timeline.value.timebase), untrimmedTrimOutTicks);
    timeline.value = next;
    replaceCurrentHistory(next);
  } catch {
    // 探测只用于修正 trim 边界；失败时保留拖入时的默认时长，不打断用户操作。
  }
}

function probeSourceSeconds(payload: TimelineAssetDragPayload): Promise<number | undefined> {
  const workspaceFiles = files.value;
  if (!workspaceFiles || !payload.path || (payload.kind !== "video" && payload.kind !== "audio")) return Promise.resolve(undefined);
  let url: string;
  try {
    url = workspaceFiles.mediaUrl(payload.path);
  } catch {
    return Promise.resolve(undefined);
  }
  return new Promise(resolve => {
    const element = document.createElement(payload.kind === "audio" ? "audio" : "video");
    let settled = false;
    const finish = (value: number | undefined) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      element.removeAttribute("src");
      element.load();
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(undefined), 3000);
    element.preload = "metadata";
    element.onloadedmetadata = () => finish(Number.isFinite(element.duration) && element.duration > 0 ? element.duration : undefined);
    element.onerror = () => finish(undefined);
    element.src = url;
  });
}

function startMove(event: PointerEvent, trackId: string, clip: TimelineClip) {
  if (event.button !== 0) return;
  selectedClipId.value = clip.id;
  selectedAsset.value = undefined;
  beginGesture(event, "move", trackId, clip);
}

function startTrim(event: PointerEvent, trackId: string, clip: TimelineClip, mode: "trimIn" | "trimOut") {
  if (event.button !== 0) return;
  selectedClipId.value = clip.id;
  selectedAsset.value = undefined;
  beginGesture(event, mode, trackId, clip);
}

function beginGesture(event: PointerEvent, mode: ClipGesture["mode"], trackId: string, clip: TimelineClip) {
  const row = (event.currentTarget as HTMLElement).closest<HTMLElement>(".trackRow");
  const lane = row?.querySelector<HTMLElement>(".trackLane");
  if (!lane) return;
  const rect = lane.getBoundingClientRect();
  if (rect.width <= 0) return;
  const gesture: ClipGesture = {
    mode,
    clipId: clip.id,
    sourceTrackId: trackId,
    before: timeline.value,
    originalClip: structuredClone(clip),
    pointerStartX: event.clientX,
    spanTicks: layout.value.spanTicks,
    laneWidth: rect.width,
    moved: false,
  };
  dragState.value = gesture;
  window.addEventListener("pointermove", handleGestureMove);
  window.addEventListener("pointerup", finishGesture);
  // ACT: 系统取消指针（来电、手势中断）必须回滚，不能走和 pointerup 相同的提交路径。
  window.addEventListener("pointercancel", cancelGesture);
}

function handleGestureMove(event: PointerEvent) {
  const gesture = dragState.value;
  if (!gesture) return;
  event.preventDefault();
  const dx = ((event.clientX - gesture.pointerStartX) / gesture.laneWidth) * gesture.spanTicks;
  const frame = frameTicks(timeline.value);
  const original = gesture.originalClip;

  if (gesture.mode === "move") {
    const element = document.elementFromPoint(event.clientX, event.clientY);
    const row = element?.closest<HTMLElement>("[data-track-id]");
    const inPanel = !!element?.closest("[data-timeline-panel]");
    const targetTrackId = row?.dataset.trackId;
    // ACT: 面板内但不在轨道行上 = 拖到空白，松手时按同类型空闲轨/新建轨落下；面板外才算无效。
    const blankMode = !targetTrackId && inPanel;
    let desired = original.start.ticks + dx;
    if (blankMode && trackCanvasRef.value) {
      desired = tickFromClientX(event.clientX, trackCanvasRef.value, layout.value.spanTicks);
    }
    desired = snapMoveTicks(desired, original, gesture, frame);
    if (targetTrackId) {
      const target = timeline.value.tracks.find(track => track.id === targetTrackId);
      const invalid = !target ? "请把片段拖到一条轨道上"
        : target.locked ? `轨道「${target.name || "未命名"}」已锁定`
          : !isAssetCompatible(target.kind, original.assetRef.kind) ? `${trackKindLabels[target.kind]}轨不接受这类素材` : undefined;
      const drop = target && !invalid ? resolveClipDrop(target, desired, original.duration.ticks, timeline.value.timebase, gesture.clipId) : undefined;
      gesture.previewTrackId = targetTrackId;
      gesture.previewStartTicks = drop && !drop.error ? drop.startTicks : desired;
      gesture.previewError = invalid ?? drop?.error;
    } else if (blankMode) {
      // ACT: 空白处松手也先回填能放下的同类型轨道空位，只有都放不下才在提交时新建轨道。
      const target = resolveFreeMoveTarget(timeline.value, gesture.clipId, desired);
      gesture.previewTrackId = target.trackId ?? "";
      gesture.previewStartTicks = target.startTicks;
      gesture.previewError = undefined;
    } else {
      gesture.previewTrackId = undefined;
      gesture.previewStartTicks = desired;
      gesture.previewError = "请把片段拖到时间轴内";
    }
    gesture.moved = true;
    gesture.lastError = undefined;
    dragState.value = { ...gesture };
    return;
  }

  if (gesture.mode === "trimIn") {
    const lower = Math.max(0, original.trimIn.ticks - original.start.ticks);
    const upper = original.trimOut.ticks - frame;
    const raw = original.trimIn.ticks + dx;
    const clamped = Math.min(Math.max(raw, Math.min(lower, upper)), Math.max(lower, upper));
    const trimIn = Math.min(Math.max(roundTicksToFrame(clamped, frame), Math.min(lower, upper)), Math.max(lower, upper));
    const start = original.start.ticks + (trimIn - original.trimIn.ticks);
    try {
      timeline.value = updateClipTrim(timeline.value, gesture.clipId, {
        startTicks: start,
        trimInTicks: trimIn,
        trimOutTicks: original.trimOut.ticks,
      });
      gesture.moved = true;
      gesture.lastError = raw < lower - 0.5 ? "入点不能为负，或片段至少要保留一帧"
        : raw > upper + 0.5 ? "入点不能越过出点，片段至少要保留一帧" : undefined;
    } catch (error) {
      gesture.lastError = report(error);
    }
    dragState.value = { ...gesture };
    return;
  }

  const sourceTicks = original.assetRef.sourceDuration?.ticks;
  const upper = sourceTicks ?? original.trimOut.ticks + timeline.value.timebase * 3600;
  const lower = original.trimIn.ticks + frame;
  const raw = original.trimOut.ticks + dx;
  const clamped = Math.min(Math.max(raw, Math.min(lower, upper)), Math.max(lower, upper));
  const trimOut = Math.min(Math.max(roundTicksToFrame(clamped, frame), Math.min(lower, upper)), Math.max(lower, upper));
  try {
    timeline.value = updateClipTrim(timeline.value, gesture.clipId, {
      startTicks: original.start.ticks,
      trimInTicks: original.trimIn.ticks,
      trimOutTicks: trimOut,
    });
    gesture.moved = true;
    gesture.lastError = raw > upper + 0.5
      ? `出点不能超过资产时长${sourceTicks ? `（${formatSeconds(sourceTicks / timeline.value.timebase)}）` : ""}`
      : raw < lower - 0.5 ? "片段至少要保留一帧" : undefined;
  } catch (error) {
    gesture.lastError = report(error);
  }
  dragState.value = { ...gesture };
}

function finishGesture() {
  const gesture = dragState.value;
  if (!gesture) return;
  cleanupGesture();
  commitGesture(gesture, true);
}

// ACT: 系统取消指针（来电、手势中断）走回滚路径：丢弃预览，恢复手势前的完整时间轴。
function cancelGesture() {
  const gesture = dragState.value;
  if (!gesture) return;
  cleanupGesture();
  commitGesture(gesture, false);
}

function cleanupGesture() {
  window.removeEventListener("pointermove", handleGestureMove);
  window.removeEventListener("pointerup", finishGesture);
  window.removeEventListener("pointercancel", cancelGesture);
  dragState.value = undefined;
}

function commitGesture(gesture: ClipGesture, commit: boolean) {
  if (!commit) {
    timeline.value = gesture.before;
    issues.value = [];
    return;
  }
  if (gesture.mode === "move" && gesture.moved) {
    if (gesture.previewError) {
      issues.value = [];
      ElMessage.warning(gesture.previewError);
      return;
    }
    if (gesture.previewStartTicks !== undefined) {
      try {
        timeline.value = gesture.previewTrackId === ""
          ? moveClipToFreeSpace(gesture.before, gesture.clipId, gesture.previewStartTicks)
          : gesture.previewTrackId
            ? moveClip(gesture.before, gesture.clipId, gesture.previewTrackId, gesture.previewStartTicks)
            : gesture.before;
        flushPendingHistory();
        recordHistory(gesture.before);
        issues.value = [];
        void refreshLifecycle();
      } catch (error) {
        // ACT: 提交失败必须回到手势前的完整时间轴，不留拖到一半的数据。
        timeline.value = gesture.before;
        failOperation(error);
      }
    }
    return;
  }
  if (gesture.moved) {
    flushPendingHistory();
    recordHistory(gesture.before);
  }
  if (gesture.lastError) {
    issues.value = [];
    ElMessage.warning(gesture.lastError);
  } else {
    issues.value = [];
  }
}

// ACT: 吸附只服务预览位置；候选点来自所有轨道片段边界、播放头和 0。
function snapMoveTicks(desired: number, original: TimelineClip, gesture: ClipGesture, frame: number) {
  const threshold = gesture.spanTicks * snapPixels / gesture.laneWidth;
  const candidates = [0, playheadTicks.value];
  for (const track of timeline.value.tracks) {
    for (const clip of track.clips) {
      if (clip.id === gesture.clipId) continue;
      candidates.push(clip.start.ticks, clipEnd(clip).ticks);
    }
  }
  let best = desired;
  let bestDistance = threshold;
  for (const candidate of candidates) {
    for (const anchor of [candidate, candidate - original.duration.ticks]) {
      const distance = Math.abs(desired - anchor);
      if (distance <= bestDistance) {
        best = anchor;
        bestDistance = distance;
      }
    }
  }
  return Math.max(0, roundTicksToFrame(best, frame));
}

function percentAt(ticks: number) {
  return Math.min(100, Math.max(0, (ticks / Math.max(layout.value.spanTicks, 1)) * 100));
}

function clipStyle(item: TimelineClipLayout, trackId: string) {
  const gesture = dragState.value;
  const previewing = gesture?.mode === "move" && gesture.clipId === item.clip.id && gesture.previewStartTicks !== undefined;
  const left = previewing && gesture.previewTrackId === trackId ? percentAt(gesture.previewStartTicks!) : item.leftPercent;
  return { left: `${left}%`, width: `${item.widthPercent}%` };
}

// ACT: 只有跨轨拖动才画幽灵；同轨时片段本身已经跟着指针预览。
function dragGhost(trackId: string) {
  const gesture = dragState.value;
  return gesture?.mode === "move" && gesture.moved && gesture.previewTrackId === trackId && gesture.previewTrackId !== gesture.sourceTrackId;
}

function dragGhostLabel() {
  const clip = dragState.value?.originalClip;
  return clip ? (clip.name || clipName(clip)) : "";
}

function dragGhostStyle() {
  const gesture = dragState.value;
  if (!gesture) return {};
  return {
    left: `${percentAt(gesture.previewStartTicks ?? 0)}%`,
    width: `${Math.min(100, (gesture.originalClip.duration.ticks / Math.max(layout.value.spanTicks, 1)) * 100)}%`,
  };
}

function restoreSelectedNaturalDuration() {
  const location = selectedLocation.value;
  if (!location) return;
  const before = timeline.value;
  try {
    timeline.value = restoreNaturalClipDuration(before, location.clip.id);
    issues.value = [];
    flushPendingHistory();
    recordHistory(before);
    void refreshLifecycle();
  } catch (error) {
    failOperation(error);
  }
}

function splitSelected() {
  const location = selectedLocation.value;
  if (!location) return;
  const before = timeline.value;
  try {
    const result = splitClipAt(before, location.clip.id, playheadTicks.value);
    timeline.value = result.timeline;
    selectedClipId.value = result.leftId;
    issues.value = [];
    flushPendingHistory();
    recordHistory(before);
    void refreshLifecycle();
    ElMessage.success("已在播放头处切分片段");
  } catch (error) {
    failOperation(error);
  }
}

let reloadRun = 0;
async function reload(force = false) {
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  if (!targetDirectory || !targetCanvas) {
    loading.value = false;
    ElMessage.error("请先打开画布");
    return;
  }
  const run = ++reloadRun;
  loading.value = true;
  issues.value = [];
  pendingHistoryBefore = undefined;
  window.clearTimeout(pendingHistoryTimer);
  pendingHistoryTimer = 0;
  let loaded = false;
  try {
    await timelineStore.open(targetDirectory, targetCanvas, lifetime.signal, force);
    if (lifetime.signal.aborted || run !== reloadRun || directory.value !== targetDirectory || canvasPath.value !== targetCanvas) return;
    selectedClipId.value = "";
    playheadTicks.value = 0;
    playing.value = false;
    resetHistory(timeline.value);
    loaded = true;
    if (issues.value.length) ElMessage.warning("时间轴快照格式无效，已回退为空时间轴");
  } catch (error) {
    if (lifetime.signal.aborted || run !== reloadRun) return;
    ElMessage.error(report(error));
    playing.value = false;
  } finally {
    if (!lifetime.signal.aborted && run === reloadRun) {
      loading.value = false;
      // 读取失败（非 404）时保留上次基线，不用空时间轴覆盖。
      if (loaded) {
        void loadLegacyTimeline();
        void loadAssets();
      }
    }
  }
}

async function loadLegacyTimeline() {
  const workspaceFiles = files.value;
  const targetDirectory = directory.value;
  if (!workspaceFiles) return;
  try {
    const result = await readTimelineProject(workspaceFiles, lifetime.signal);
    if (lifetime.signal.aborted || directory.value !== targetDirectory) return;
    const hasContent = result.timeline.tracks.length > 0 || result.issues.length > 0;
    legacyTimeline.value = result.status === "missing" || !hasContent ? undefined : result;
  } catch (error) {
    if (!lifetime.signal.aborted) console.warn("[时间轴] 读取旧版项目级快照失败，保留原文件不处理", error);
    legacyTimeline.value = undefined;
  }
}

async function restoreLegacyTimeline() {
  const source = legacyTimeline.value;
  if (!source || !canRestoreLegacy.value) return;
  try {
    await ElMessageBox.confirm(
      "将把旧版项目级时间轴复制到当前画布，旧文件 timeline/project.json 保持原样。之后当前画布会使用这份独立时间轴。",
      "恢复旧时间轴",
      { confirmButtonText: "恢复到当前画布", cancelButtonText: "取消", type: "warning" },
    );
  } catch {
    return;
  }
  const previous = timeline.value;
  try {
    timeline.value = source.timeline;
    selectedClipId.value = "";
    playheadTicks.value = 0;
    playing.value = false;
    resetHistory(timeline.value);
    await save();
    ElMessage.success("旧时间轴已恢复到当前画布，原文件保持不变");
  } catch (error) {
    timeline.value = previous;
    resetHistory(previous);
    failOperation(error);
  }
}

async function reloadFromDisk() {
  if (saveConflict.value) {
    try {
      await ElMessageBox.confirm("将重新读取磁盘中的时间轴，替换当前内容。未保存的修改会丢失；如需保留，请先另存副本。", workspaceConflictActions.reload, {
        type: "warning",
        confirmButtonText: "重新加载",
        cancelButtonText: "取消",
      });
    } catch (error) {
      if (error !== "cancel" && error !== "close") ElMessage.error(error instanceof Error ? error.message : "重新加载时间轴失败");
      return;
    }
  }
  await reload(true);
}

async function save() {
  if (!directory.value || !canvasPath.value || saving.value) return;
  try {
    await timelineStore.save();
    replaceCurrentHistory(timeline.value);
    ElMessage.success("时间轴快照已保存");
  } catch (error) {
    ElMessage.error(report(error));
  }
}

async function saveTimelineCopy() {
  const targetDirectory = directory.value;
  if (!targetDirectory) { ElMessage.warning("请先打开工作区"); return; }
  const target = `${timelineProjectDirectory}/canvases.recovered-${Date.now()}.json`;
  try {
    await useWorkspaceFiles(targetDirectory).copy(canvasTimelineDocumentPath, target);
    ElMessage.success(`已另存为 ${target}`);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "另存副本失败");
  }
}

async function saveTimelineConflictCopy() {
  const targetDirectory = directory.value;
  if (!targetDirectory) { ElMessage.warning("请先打开工作区"); return; }
  const target = `${timelineProjectDirectory}/canvas.conflict-${Date.now()}.json`;
  try {
    const workspaceFiles = useWorkspaceFiles(targetDirectory);
    await ensureTimelineDirectory(workspaceFiles);
    await workspaceFiles.write(target, serializeTimeline(timeline.value), true);
    ElMessage.success(`本地时间轴已另存为 ${target}；原时间轴仍有冲突，请重新加载后继续编辑。`);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "另存副本失败");
  }
}

async function createEmptySnapshot() {
  timeline.value = createEmptyTimeline();
  selectedClipId.value = "";
  selectedAsset.value = undefined;
  playheadTicks.value = 0;
  playing.value = false;
  resetHistory(timeline.value);
  await save();
}

type CanvasNodeLike = {
  id: string;
  data?: {
    label?: string;
    textPath?: string;
    outputs?: Record<string, unknown>;
    easyvideogenStoryboard?: { shotId?: unknown };
    provenance?: { shotId?: unknown };
    lineage?: { shotId?: unknown };
    versions?: {
      state?: string;
      createdAt?: string;
      params?: { requestedDurationSeconds?: unknown; sourceDurationSeconds?: unknown };
    }[];
    ratio?: unknown;
    resolution?: unknown;
  };
};

function canvasNodeAssets(canvasPath: string, nodes: CanvasNodeLike[]): TimelineAsset[] {
  const result: TimelineAsset[] = [];
  for (const node of nodes) {
    const outputs = node.data?.outputs ?? {};
    const shotValue = node.data?.provenance?.shotId ?? node.data?.lineage?.shotId ?? node.data?.easyvideogenStoryboard?.shotId;
    const shotId = typeof shotValue === "string" && shotValue.trim() ? shotValue.trim() : undefined;
    const activeVersion = node.data?.versions?.find(version => version.state === "active");
    const activeVersionAt = activeVersion?.createdAt;
    const versionAt = activeVersionAt ? Date.parse(activeVersionAt) : undefined;
    const versionTime = versionAt !== undefined && Number.isFinite(versionAt) ? versionAt : undefined;
    const requestedDurationSeconds = typeof activeVersion?.params?.requestedDurationSeconds === "number"
      && Number.isFinite(activeVersion.params.requestedDurationSeconds) && activeVersion.params.requestedDurationSeconds > 0
      ? activeVersion.params.requestedDurationSeconds : undefined;
    const sourceDurationSeconds = typeof activeVersion?.params?.sourceDurationSeconds === "number"
      && Number.isFinite(activeVersion.params.sourceDurationSeconds) && activeVersion.params.sourceDurationSeconds > 0
      ? activeVersion.params.sourceDurationSeconds : undefined;
    const requestedRatio = typeof node.data?.ratio === "string" && node.data.ratio.trim() ? node.data.ratio.trim() : undefined;
    for (const output of Object.values(outputs)) {
      if (!output || typeof output !== "object") continue;
      const item = output as { dataType?: unknown; value?: unknown };
      if (item.dataType === "STRING") {
        if (typeof item.value !== "string" || !item.value.trim()) continue;
        const textPath = node.data?.textPath;
        result.push({
          assetId: textPath ? inferAssetId(textPath) : node.id,
          kind: "text",
          name: node.data?.label || node.id,
          canvasPath,
          nodeId: node.id,
          ...(shotId ? { shotId } : {}),
          ...(versionTime !== undefined ? { versionAt: versionTime } : {}),
          ...(requestedRatio ? { requestedRatio } : {}),
          ...(textPath ? { path: textPath } : {}),
        });
        continue;
      }
      const kind = item.dataType === "IMAGE" ? "image" : item.dataType === "VIDEO" ? "video" : item.dataType === "AUDIO" ? "audio" : undefined;
      if (!kind || !item.value || typeof item.value !== "object") continue;
      const media = item.value as { url?: unknown; mimeType?: unknown };
      if (typeof media.url !== "string" || !media.url) continue;
      result.push({
        assetId: media.url.replaceAll("\\", "/").startsWith("assets/") ? inferAssetId(media.url) : node.id,
        kind,
        name: node.data?.label || node.id,
        canvasPath,
        nodeId: node.id,
        ...(shotId ? { shotId } : {}),
        ...(versionTime !== undefined ? { versionAt: versionTime } : {}),
        ...(requestedRatio ? { requestedRatio } : {}),
        path: media.url,
        ...(typeof media.mimeType === "string" ? { mimeType: media.mimeType } : {}),
        ...(requestedDurationSeconds !== undefined ? { requestedDurationSeconds } : {}),
        ...(sourceDurationSeconds !== undefined ? { sourceDurationSeconds } : {}),
      });
    }
  }
  return result;
}

async function workspaceAssetFiles(workspaceFiles: ReturnType<typeof useWorkspaceFiles> | undefined, signal: AbortSignal) {
  if (!workspaceFiles) return { firstPage: [] as TimelineAsset[], remaining: Promise.resolve([] as TimelineAsset[]) };
  let root;
  try {
    root = await workspaceFiles.list("assets", signal);
  } catch {
    return { firstPage: [] as TimelineAsset[], remaining: Promise.resolve([] as TimelineAsset[]) };
  }
  const workerCount = Math.min(4, root.entries.length);
  if (!workerCount) return { firstPage: [] as TimelineAsset[], remaining: Promise.resolve([] as TimelineAsset[]) };
  const candidates: TimelineAsset[] = [];
  const addAsset = (entry: { name: string; path: string }) => {
    const kind = mediaKind({ filename: entry.name });
    if (kind === "image" || kind === "video" || kind === "audio" || kind === "text") {
      candidates.push({ assetId: inferAssetId(entry.path), kind, name: entry.name, path: entry.path });
    }
  };
  let resolveFirstPage!: (assets: TimelineAsset[]) => void;
  let resolveRemaining!: (assets: TimelineAsset[]) => void;
  let firstPageResolved = false;
  const firstPage = new Promise<TimelineAsset[]>(resolve => { resolveFirstPage = resolve; });
  const remaining = new Promise<TimelineAsset[]>(resolve => { resolveRemaining = resolve; });
  let nextEntry = 0;
  const worker = async () => {
    while (nextEntry < root.entries.length) {
      const entry = root.entries[nextEntry++];
      if (!entry) continue;
      if (entry.type === "file") addAsset(entry);
      else {
        try {
          const children = await workspaceFiles.list(entry.path, signal);
          for (const child of children.entries) if (child.type === "file") addAsset(child);
        } catch {
          // 单个目录不可读不影响其他素材。
        }
      }
      if (!firstPageResolved && candidates.length >= 200) {
        firstPageResolved = true;
        resolveFirstPage(candidates.slice(0, 200));
      }
    }
  };
  // ACT: 最多并发枚举 4 个根条目，先交付 200 项首屏；余项后台补齐，避免全量扫描阻塞面板。
  const scan = Promise.all(Array.from({ length: workerCount }, worker)).then(() => {
    if (!firstPageResolved) resolveFirstPage(candidates);
    resolveRemaining(candidates.slice(firstPageResolved ? 200 : candidates.length));
  });
  return { firstPage: await Promise.race([firstPage, scan.then(() => firstPage)]), remaining };
}

function assetOwnerMap(canvases: { id: string; data: { nodes: CanvasNodeLike[] } }[]) {
  const owners = new Map<string, string>();
  for (const canvas of canvases) for (const node of canvas.data.nodes) owners.set(node.id, canvas.id);
  return owners;
}

/**
 * 把工作区磁盘文件分成“当前画布可证明归属”和“未归属”两组。
 * 只有文件路径位于当前画布节点自己的 `assets/<nodeId>/` 目录时才算明确归属；
 * 其余文件没有画布身份，不能猜给当前画布，统一进未归属折叠区。
 */
function splitWorkspaceAssets(assetFiles: TimelineAsset[], owners: Map<string, string>, ownedPaths: Set<string>) {
  const current: TimelineAsset[] = [];
  const unassigned: TimelineAsset[] = [];
  for (const asset of assetFiles) {
    const path = asset.path ? normalizeCanvasPath(asset.path) : "";
    if (path && ownedPaths.has(`${asset.kind}|${path}`)) continue;
    const owner = /^assets\/([^/]+)\//.exec(path)?.[1];
    const canvasPath = owner ? owners.get(owner) : undefined;
    if (owner && canvasPath) {
      current.push({ ...asset, canvasPath, nodeId: owner });
      continue;
    }
    unassigned.push(asset);
  }
  return { current, unassigned };
}

function resetAssetScope() {
  assetLoadRun++;
  assetController?.abort();
  assetController = undefined;
  assetRefreshQueued = false;
  assetsLoading.value = false;
  assetsError.value = "";
  canvasAssets.value = [];
  unassignedAssets.value = [];
  canvasPaths.value = new Set();
  lifecycleStates.value = {};
  lifecycleSnapshot.value = { version: 1, entries: {} };
  lifecycleError.value = "";
}

function onAssetScopeChange() {
  resetAssetScope();
  void loadAssets();
}

async function loadAssets() {
  const workspaceFiles = files.value;
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  if (!workspaceFiles || !targetCanvas) return;
  if (assetsLoading.value) {
    assetRefreshQueued = true;
    return;
  }
  assetController?.abort();
  const controller = new AbortController();
  assetController = controller;
  const signal = AbortSignal.any([lifetime.signal, controller.signal]);
  const run = ++assetLoadRun;
  const scanAll = allCanvasAssets.value;
  assetsLoading.value = true;
  assetsError.value = "";
  try {
    const loadedCanvasAssets: TimelineAsset[] = [];
    const owners = new Map<string, string>();
    let failure: unknown;
    try {
      // ACT: 默认只读当前画布文件；磁盘扫描只用于未归属素材，不把其他画布节点混进当前资产。
      const canvases = await readCanvasFiles(workspaceFiles, scanAll ? "" : targetCanvas, {
        signal,
        onError: (path, error) => console.warn(`[时间轴] 跳过无法读取的画布 ${path}`, error),
      });
      if (signal.aborted || directory.value !== targetDirectory || canvasPath.value !== targetCanvas) return;
      canvasPaths.value = new Set(canvases.map(canvas => canvas.id));
      for (const canvas of canvases) loadedCanvasAssets.push(...canvasNodeAssets(canvas.id, canvas.data.nodes as CanvasNodeLike[]));
      for (const [nodeId, canvasPath] of assetOwnerMap(canvases)) owners.set(nodeId, canvasPath);
    } catch (error) {
      if (signal.aborted) return;
      failure = error;
    }
    const loadedAssets = mergeTimelineAssets(loadedCanvasAssets);
    const ownedPaths = new Set(loadedAssets.flatMap(asset => asset.path ? [`${asset.kind}|${normalizeCanvasPath(asset.path)}`] : []));
    canvasAssets.value = loadedAssets;
    const { firstPage, remaining } = await workspaceAssetFiles(workspaceFiles, signal);
    if (signal.aborted || directory.value !== targetDirectory || canvasPath.value !== targetCanvas) return;
    const applyFiles = (assetFiles: TimelineAsset[]) => {
      const split = splitWorkspaceAssets(assetFiles, owners, ownedPaths);
      canvasAssets.value = mergeTimelineAssets([...loadedAssets, ...split.current]);
      unassignedAssets.value = mergeTimelineAssets(split.unassigned);
    };
    applyFiles(firstPage);
    if (failure && !loadedAssets.length && !unassignedAssets.value.length) assetsError.value = report(failure);
    void refreshLifecycle();
    void remaining.then(assetFiles => {
      if (signal.aborted || directory.value !== targetDirectory || canvasPath.value !== targetCanvas || run !== assetLoadRun) return;
      applyFiles([...firstPage, ...assetFiles]);
    }, () => {});
  } catch (error) {
    if (!signal.aborted) assetsError.value = report(error);
  } finally {
    if (!lifetime.signal.aborted && !controller.signal.aborted && run === assetLoadRun) {
      assetsLoading.value = false;
      if (assetController === controller) assetController = undefined;
      if (assetRefreshQueued) {
        assetRefreshQueued = false;
        void loadAssets();
      }
    }
  }
}

function onAssetsUpdated() {
  void loadAssets();
}

async function refreshLifecycle() {
  const workspaceFiles = files.value;
  const targetCanvas = canvasPath.value;
  // 时间轴尚未载入完成时检查会拿空轨道覆盖已有基线，等 reload 结束后统一检查。
  if (!workspaceFiles || !targetCanvas || loading.value) return;
  const run = ++lifecycleRun;
  lifecycleLoading.value = true;
  try {
    const result = await inspectAssetLifecycle(workspaceFiles, {
      timeline: timeline.value,
      assets: assets.value,
      canvasPaths: canvasPaths.value,
    }, lifetime.signal);
    if (run !== lifecycleRun || lifetime.signal.aborted || canvasPath.value !== targetCanvas) return;
    lifecycleStates.value = result.states;
    lifecycleSnapshot.value = result.snapshot;
    lifecycleError.value = "";
    if (result.changed) {
      try {
        await saveAssetLifecycle(workspaceFiles, result.snapshot);
      } catch (error) {
        if (!lifetime.signal.aborted) lifecycleError.value = report(error);
      }
    }
  } catch (error) {
    if (run === lifecycleRun && !lifetime.signal.aborted) lifecycleError.value = report(error);
  } finally {
    if (run === lifecycleRun) lifecycleLoading.value = false;
  }
}

async function adoptLatest() {
  const clipId = selectedClipId.value;
  const state = lifecycleStates.value[clipId];
  const workspaceFiles = files.value;
  if (!workspaceFiles || !state?.currentHash) return;
  const next = resolveStaleReference(lifecycleSnapshot.value, clipId, state.currentHash, "adopt");
  try {
    await saveAssetLifecycle(workspaceFiles, next);
    lifecycleSnapshot.value = next;
    await refreshLifecycle();
    ElMessage.success("已采用新版资产");
  } catch (error) {
    failOperation(error);
  }
}

async function keepOldReference() {
  const clipId = selectedClipId.value;
  const state = lifecycleStates.value[clipId];
  const workspaceFiles = files.value;
  if (!workspaceFiles || !state?.currentHash) return;
  const next = resolveStaleReference(lifecycleSnapshot.value, clipId, state.currentHash, "keep");
  try {
    await saveAssetLifecycle(workspaceFiles, next);
    lifecycleSnapshot.value = next;
    await refreshLifecycle();
    ElMessage.info("已保留旧引用；资产再次变化时会重新提示");
  } catch (error) {
    failOperation(error);
  }
}

async function relinkSelected() {
  const location = selectedLocation.value;
  const asset = assets.value.find(item => assetKey(item) === relinkKey.value);
  if (!files.value || !location || !asset || !canvasPath.value) return;
  const timebase = timeline.value.timebase;
  const seconds = asset.sourceDurationSeconds;
  const assetRef: TimelineAssetRef = {
    assetId: asset.assetId,
    kind: asset.kind,
    ...(asset.canvasPath ? { canvasPath: asset.canvasPath } : {}),
    ...(asset.nodeId ? { nodeId: asset.nodeId } : {}),
    ...(asset.shotId ? { shotId: asset.shotId } : {}),
    ...(asset.path ? { path: asset.path } : {}),
    ...(asset.mimeType ? { mimeType: asset.mimeType } : {}),
    ...(seconds !== undefined ? { sourceDuration: createMediaTime(Math.round(seconds * timebase), timebase) } : {}),
    ...(asset.requestedDurationSeconds !== undefined ? { requestedDurationSeconds: asset.requestedDurationSeconds } : {}),
  };
  const before = timeline.value;
  try {
    timeline.value = relinkClipAsset(before, location.clip.id, assetRef);
    flushPendingHistory();
    recordHistory(before);
    issues.value = [];
    relinkKey.value = "";
    ElMessage.success("已重新链接资产");
    await refreshLifecycle();
  } catch (error) {
    failOperation(error);
  }
}

interface ExportAssetIssue {
  clipId: string;
  assetPath: string;
  status?: ClipAssetState["status"];
}

/** 隐藏/禁用片段不参与合成，也不进入导出预检。 */
function unexportableExportAssets(): ExportAssetIssue[] {
  return timeline.value.tracks
    .filter(track => !track.hidden)
    .flatMap(track => track.clips)
    .filter(clip => !isForeignClip(clip) && clip.enabled !== false && ["missing", "error"].includes(clipStatus(clip.id)))
    .map(clip => ({ clipId: clip.id, assetPath: clip.assetRef.path ?? "", status: clipStatus(clip.id) }));
}

async function confirmForeignCanvasExport() {
  if (!foreignClipCount.value) return true;
  try {
    await ElMessageBox.confirm(
      t`检测到 ${foreignClipCount.value} 个片段来自其他画布，默认不参与当前画布预览和导出。继续导出会跳过这些片段。`,
      t`其他画布片段`,
      { confirmButtonText: t`跳过并导出`, cancelButtonText: t`取消`, type: "warning" },
    );
    return true;
  } catch {
    return false;
  }
}

async function confirmMissingExport(issues: readonly ExportAssetIssue[]) {
  const preview = issues.slice(0, 6).map(item => item.assetPath ? `${item.clipId}（${item.assetPath}）` : item.clipId).join("、");
  const suffix = issues.length > 6 ? ` 等 ${issues.length} 个` : "";
  try {
    await ElMessageBox.confirm(
      t`检测到 ${issues.length} 个片段的资产缺失或校验失败：${preview}${suffix}。默认不导出；继续导出会在这些位置保留黑场/静音。`,
      t`资产不可用`,
      { confirmButtonText: t`继续导出（占位）`, cancelButtonText: t`取消`, type: "warning" },
    );
    return true;
  } catch {
    return false;
  }
}

function unsupportedEffectTracks() {
  return timeline.value.tracks.flatMap((track, index) => track.kind === "effect"
    ? [track.name || `轨道 ${index + 1}`]
    : []);
}

function animatedClipNames() {
  return timeline.value.tracks.flatMap(track => track.clips
    .filter(clip => clip.animations?.length)
    .map(clip => clip.name || clip.id));
}

async function confirmTextUnavailableExport(message: string) {
  try {
    await ElMessageBox.confirm(
      t`${message}。确认移除这些文字片段并继续导出？`,
      t`文字无法渲染`,
      { confirmButtonText: t`移除文字并导出`, cancelButtonText: t`取消`, type: "warning" },
    );
    return true;
  } catch {
    return false;
  }
}

async function confirmDegradedExport(trackNames: readonly string[], clipNames: readonly string[]) {
  const parts: string[] = [];
  if (trackNames.length) {
    parts.push(t`以下效果轨在导出时会被跳过：${trackNames.map(name => `「${name}」`).join("、")}。`);
  }
  if (clipNames.length) {
    parts.push(t`${clipNames.length} 个片段含关键帧动画，导出会按首帧静态合成，成片不包含动画过程。`);
  }
  try {
    await ElMessageBox.confirm(
      `${parts.join(" ")}${t`确认继续导出？`}`,
      t`导出降级确认`,
      { confirmButtonText: t`继续导出`, cancelButtonText: t`取消`, type: "warning" },
    );
    return true;
  } catch {
    return false;
  }
}

async function requestExport() {
  if (!files.value || !canvasPath.value || exporting.value) return;
  if (!clipCount.value) {
    ElMessage.info(t`时间轴没有片段，无法导出成片`);
    return;
  }
  if (clipCount.value - foreignClipCount.value <= 0) {
    ElMessage.info(t`当前画布没有可导出的片段；其他画布片段默认不参与导出`);
    return;
  }
  const effectTracks = unsupportedEffectTracks();
  const animatedClips = animatedClipNames();
  if ((effectTracks.length || animatedClips.length) && !(await confirmDegradedExport(effectTracks, animatedClips))) return;
  const issues = unexportableExportAssets();
  if (issues.length && !(await confirmMissingExport(issues))) return;
  if (!(await confirmForeignCanvasExport())) return;
  await runExport(issues.map(item => item.clipId), issues.length > 0);
}

function clearExportError() {
  exportError.value = "";
  exportErrorCode.value = "";
  exportErrorDetail.value = "";
}

function setExportError(error: unknown, code = "") {
  const detail = error instanceof Error ? error.message : typeof error === "string" ? error : t`导出成片失败`;
  exportError.value = detail;
  exportErrorCode.value = code;
  exportErrorDetail.value = detail;
}

async function runExport(missing: string[], allowMissing: boolean, allowTextUnavailable = false) {
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  if (!files.value || !targetDirectory || !targetCanvas) return;
  try {
    await timelineStore.flushSave();
  } catch (error) {
    ElMessage.error(t`保存失败：时间轴：${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const requestId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  const targetRatioSnapshot = targetRatio.value ?? "";
  exportTargetRatio.value = targetRatioSnapshot;
  const controller = new AbortController();
  const generation = ++exportGeneration;
  exportRequestId = requestId;
  exportTaskId = taskId;
  exportController = controller;
  exporting.value = true;
  exportDone.value = false;
  exportCancelled.value = false;
  exportDialogVisible.value = true;
  exportPercent.value = 0;
  exportStatus.value = t`正在准备导出…`;
  clearExportError();
  exportWarnings.value = [];
  exportResult.value = undefined;
  const isCurrent = () => exportGeneration === generation && exportRequestId === requestId && exportTaskId === taskId && exportController === controller;
  try {
    const result = await exportTimeline({
      directory: targetDirectory,
      canvasPath: targetCanvas,
      targetRatio: targetRatioSnapshot || undefined,
      requestId,
      exportTaskId: taskId,
      missingClipIds: missing,
      allowMissing,
      allowTextUnavailable,
      signal: controller.signal,
      onStart: start => {
        if (!isCurrent()) return;
        exportStatus.value = t`正在合成成片…`;
        exportWarnings.value = start.warnings;
      },
      onProgress: percent => {
        if (isCurrent()) exportPercent.value = Math.round(percent);
      },
    });
    if (!isCurrent()) return;
    exportResult.value = result;
    exportDone.value = true;
    exportPercent.value = 100;
    exportStatus.value = t`导出完成`;
    applyExportResultWarnings(result, targetRatioSnapshot);
    ElMessage.success("成片已导出");
    await loadAssets();
  } catch (error) {
    if (!isCurrent()) return;
    if (error instanceof TimelineExportError && error.status === 409) {
      const originalError = error.message;
      const restoreGeneration = ++exportGeneration;
      exporting.value = false;
      exportController = undefined;
      clearExportError();
      exportCancelled.value = false;
      await resumeActiveExport();
      if (exportGeneration === restoreGeneration) setExportError(originalError, "TIMELINE_EXPORT_BUSY");
    } else if (controller.signal.aborted || error instanceof TimelineExportCancelledError) {
      exportCancelled.value = true;
      exportStatus.value = t`已取消`;
    } else if (error instanceof TimelineExportError && error.code === "TIMELINE_EXPORT_MISSING" && !allowMissing) {
      const issues = error.missing?.length ? error.missing : unexportableExportAssets();
      if (await confirmMissingExport(issues)) {
        if (!isCurrent()) return;
        await runExport(issues.map(item => item.clipId), true, allowTextUnavailable);
        return;
      }
      if (isCurrent()) setExportError(error, error.code);
    } else if (error instanceof TimelineExportError && error.code === "TIMELINE_TEXT_UNAVAILABLE" && !allowTextUnavailable) {
      if (await confirmTextUnavailableExport(error.message)) {
        if (!isCurrent()) return;
        await runExport(missing, allowMissing, true);
        return;
      }
      if (isCurrent()) setExportError(error, error.code);
    } else {
      setExportError(error);
    }
  } finally {
    if (isCurrent()) {
      exporting.value = false;
      exportController = undefined;
    }
  }
}

async function cancelExport() {
  if (!exporting.value) {
    exportDialogVisible.value = false;
    return;
  }
  const taskId = exportTaskId;
  const controller = exportController;
  const generation = ++exportGeneration;
  exporting.value = false;
  exportController = undefined;
  exportStatus.value = t`正在取消`;
  controller?.abort();
  const targetDirectory = directory.value;
  if (!targetDirectory || !taskId) {
    exportCancelled.value = true;
    exportStatus.value = t`已取消`;
    return;
  }
  try {
    await cancelExportTask(targetDirectory, taskId);
    if (exportGeneration !== generation || exportTaskId !== taskId) return;
    exportCancelled.value = true;
    exportStatus.value = t`已取消`;
  } catch (error) {
    if (exportGeneration !== generation || exportTaskId !== taskId) return;
    exportStatus.value = t`取消失败，后台任务可能仍在运行`;
    setExportError(error);
  }
}

function retryExport() {
  exportDialogVisible.value = false;
  void requestExport();
}

function checkExportAssets() {
  exportDialogVisible.value = false;
  void refreshLifecycle();
  void loadAssets();
}

async function resumeActiveExport() {
  const targetDirectory = directory.value;
  if (!targetDirectory || exporting.value || restoringActiveExport) return;
  restoringActiveExport = true;
  const restoreGeneration = exportGeneration;
  let generation: number | undefined;
  let controller: AbortController | undefined;
  const targetRatioSnapshot = targetRatio.value ?? "";
  try {
    const task = await getActiveExportTask(targetDirectory);
    if (restoreGeneration !== exportGeneration || !task || exporting.value) return;
    // ACT: 导出任务按工作区持久化；切换画布后不能把另一个画布的进度和成片当成当前画布恢复。
    // ACT: 准备/探测阶段还没有 start 快照，但合同在准备前就写了 canvasPath；只认 start 会让刷新后的后台任务接不回来。
    const taskCanvas = task.result?.start?.canvasPath ?? task.result?.contract?.canvasPath;
    if (!taskCanvas || !sameCanvasPath(taskCanvas, canvasPath.value)) return;
    const requestId = crypto.randomUUID();
    controller = new AbortController();
    generation = ++exportGeneration;
    exportRequestId = requestId;
    exportTaskId = task.id;
    exportController = controller;
    exporting.value = true;
    exportDone.value = false;
    exportCancelled.value = false;
    exportDialogVisible.value = true;
    exportPercent.value = Math.round(task.progress);
    exportStatus.value = task.result?.start ? t`正在合成成片…` : t`正在准备导出…`;
    exportTargetRatio.value = targetRatioSnapshot;
    clearExportError();
    exportWarnings.value = task.result?.start?.warnings ?? [];
    exportResult.value = undefined;
    const isCurrent = () => exportGeneration === generation && exportRequestId === requestId && exportTaskId === task.id && exportController === controller;
    const result = await waitForExportTask({
      directory: targetDirectory,
      exportTaskId: task.id,
      signal: controller.signal,
      onStart: start => {
        if (!isCurrent()) return;
        exportStatus.value = t`正在合成成片…`;
        exportWarnings.value = start.warnings;
      },
      onProgress: percent => {
        if (isCurrent()) exportPercent.value = Math.round(percent);
      },
    });
    if (!isCurrent()) return;
    exportResult.value = result;
    exportDone.value = true;
    exportPercent.value = 100;
    exportStatus.value = t`导出完成`;
    applyExportResultWarnings(result, targetRatioSnapshot);
    ElMessage.success("成片已导出");
    await loadAssets();
  } catch (error) {
    if (restoreGeneration !== exportGeneration && generation === undefined) return;
    if (generation !== undefined && exportGeneration !== generation) return;
    if (error instanceof TimelineExportCancelledError) {
      exportCancelled.value = true;
      exportStatus.value = t`已取消`;
      clearExportError();
      return;
    }
    if (generation === undefined) return;
    setExportError(error);
  } finally {
    restoringActiveExport = false;
    if (generation !== undefined && exportGeneration === generation) {
      exporting.value = false;
      exportController = undefined;
    }
  }
}

function openExportAssetLibrary() {
  assetLibraryVisible.value = true;
}

watch(selectedClipId, () => {
  flushPendingHistory();
  relinkKey.value = "";
});

// ACT: 目录和画布身份都变化时重新绑定；reload 内部只使用这次取得的目录/画布快照，切换后不把旧数据写回新目标。
watch([directory, canvasPath], ([targetDirectory, targetCanvas]) => {
  // ACT: 画布切换先同步清空旧画布的资产、选择和状态，再读新画布；
  // 否则新画布读取完成前会短暂显示上一张画布的资产库和预览。
  resetAssetScope();
  selectedClipId.value = "";
  selectedAsset.value = undefined;
  relinkKey.value = "";
  playheadTicks.value = 0;
  playing.value = false;
  pendingHistoryBefore = undefined;
  window.clearTimeout(pendingHistoryTimer);
  pendingHistoryTimer = 0;
  if (!targetDirectory || !targetCanvas) {
    loading.value = true;
    return;
  }
  void reload();
}, { immediate: true });

void resumeActiveExport();
window.addEventListener("easyvideogen:assets-updated", onAssetsUpdated);
onMounted(() => {
  document.addEventListener("fullscreenchange", syncFullscreen);
});
onActivated(() => {
  void loadAssets();
  void resumeActiveExport();
});
onBeforeUnmount(() => {
  window.removeEventListener("easyvideogen:assets-updated", onAssetsUpdated);
  document.removeEventListener("fullscreenchange", syncFullscreen);
  exportGeneration++;
  if (exporting.value) {
    exportController?.abort();
    exportController = undefined;
  }
  assetController?.abort();
  assetController = undefined;
  lifetime.abort(new Error("时间轴面板已关闭"));
  window.clearTimeout(pendingHistoryTimer);
  pendingHistoryBefore = undefined;
  cleanupGesture();
});
</script>

<style scoped lang="scss">
.timelinePanel {
  --timeline-track-height: 48px;
  --timeline-ruler-height: 26px;
  --timeline-label-width: 210px;
  --timeline-clip-min-width: 18px;

  position: absolute;
  inset: 0;
  box-sizing: border-box;
  padding: 64px 16px 76px;
  display: flex;
  align-items: stretch;
  pointer-events: none;
  outline: none;

  &:focus-visible .timelineDock {
    border-color: var(--el-color-primary);
    box-shadow: 0 0 0 1px var(--el-color-primary), var(--el-box-shadow-light);
  }
}

.timelineDock {
  width: 100%;
  max-height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  pointer-events: auto;
  background: color-mix(in srgb, var(--el-bg-color-overlay) 92%, transparent);
  border: 1px solid var(--el-border-color);
  border-radius: var(--ui-radius-large, 10px);
  box-shadow: var(--el-box-shadow-light);
  overflow-x: hidden;
  overflow-y: auto;
}

.timelineHeader {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-start;
  gap: 8px 12px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--el-border-color-light);
}

.timelineHeading,
.timelineActions {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.timelineActions {
  margin-left: auto;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.timelineName {
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.timelineScope {
  max-width: min(260px, 30vw);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.timelineStats,
.playheadReadout {
  color: var(--el-text-color-secondary);
  font-size: 12px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.playheadReadout {
  padding: 0 6px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--el-color-primary) 9%, transparent);
  color: var(--el-text-color-regular);
}

.timelineNotice {
  margin: 8px 12px 0;
  width: auto;

  .issueList {
    margin: 4px 0 0;
    padding-left: 18px;
    font-size: 12px;
    line-height: 1.6;
  }

  .legacyText {
    margin: 4px 0 0;
    font-size: 12px;
    line-height: 1.6;
  }

  code {
    overflow-wrap: anywhere;
  }
}

.editorStage {
  display: grid;
  grid-template-columns: minmax(200px, 280px) minmax(0, 1fr);
  gap: 10px;
  height: clamp(240px, 40vh, 480px);
  min-height: 0;
  padding: 10px 12px 0;
  /* ACT: 轨道区会按内容拉伸，不能让 flex 压缩舞台高度，否则预览与轨道位置随加载状态漂移。 */
  flex: 0 0 auto;
}

.assetDock {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
  padding: 8px;
  overflow-y: auto;
  border: 1px solid var(--el-border-color-light);
  border-radius: var(--ui-radius-large, 10px);
  background: color-mix(in srgb, var(--el-bg-color-overlay) 70%, transparent);
}

.assetsHeader {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.assetsTitle {
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.assetsCount {
  min-width: 18px;
  padding: 0 5px;
  border-radius: 9px;
  background: var(--el-fill-color);
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.assetsScope {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.assetsScopeHint {
  color: var(--el-text-color-placeholder);
}

.assetsHint {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.unassignedAssets {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--el-border-color);

  summary {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    cursor: pointer;
  }
}

.assetsError {
  font-size: 12px;
  color: var(--el-color-danger);
}

.assetsEmpty {
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}

.assetGroups {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.assetGroup {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.assetGroupTitle {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--el-text-color-primary);
  font-size: 12px;
  font-weight: 600;
}

.assetGroupCount {
  min-width: 16px;
  padding: 0 4px;
  border-radius: 8px;
  background: var(--el-fill-color);
  color: var(--el-text-color-secondary);
  font-size: 10px;
  font-weight: 400;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.assetGroupList {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.assetGroupEmpty {
  margin: 0;
  color: var(--el-text-color-placeholder);
  font-size: 11px;
}

.assetChip {
  --assetColor: #5b7cfa;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  min-width: 0;
  padding: 3px 8px;
  border: 1px solid color-mix(in srgb, var(--assetColor) 55%, var(--el-border-color));
  border-radius: 999px;
  background: color-mix(in srgb, var(--assetColor) 12%, var(--el-bg-color));
  color: var(--el-text-color-primary);
  font: inherit;
  font-size: 12px;
  cursor: grab;
  user-select: none;

  &.video { --assetColor: #5b7cfa; }
  &.audio { --assetColor: #2fbf8f; }
  &.image { --assetColor: #e0a02f; }
  &.text { --assetColor: #a86be0; }

  &.selected {
    border-color: var(--el-color-primary);
    box-shadow: 0 0 0 1px var(--el-color-primary);
  }

  &:active {
    cursor: grabbing;
  }

  .assetName {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .assetForeign {
    flex-shrink: 0;
    padding: 0 4px;
    border-radius: 3px;
    background: var(--el-fill-color);
    color: var(--el-text-color-secondary);
    font-size: 10px;
    line-height: 14px;
  }

  &.foreign {
    border-style: dashed;
  }
}

.previewDock {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  min-height: 0;
  padding: 8px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--ui-radius-large, 10px);
  background: color-mix(in srgb, var(--el-bg-color-overlay) 88%, transparent);

  :deep(.previewCard) {
    flex: 1;
    width: 100%;
    height: 100%;
    min-height: 0;
    padding: 0;
    border: 0;
    background: transparent;
  }

  :deep(.previewStage) {
    flex: 1;
    width: 100%;
    height: auto;
    min-height: 0;
    aspect-ratio: auto;
  }

  &.fullscreen {
    width: 100vw;
    height: 100vh;
    padding: 12px;
    border: 0;
    border-radius: 0;
    background: #000;

    .previewDockHeader { color: #d8d8d8; }
    .previewDockTitle { color: #f3f3f3; }

    :deep(.previewCard) { gap: 8px; }
    :deep(.previewHeader),
    :deep(.previewTransport) { color: #cfcfcf; }
    :deep(.previewStage) { border-radius: 0; }
    :deep(.el-button.is-text) { color: #d8d8d8; }
  }
}

.previewDockHeader {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;

  .previewDockTitle {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
    color: var(--el-text-color-primary);
  }

  .el-button:last-child {
    margin-left: auto;
  }
}

@media (max-width: 900px) {
  .editorStage {
    grid-template-columns: minmax(0, 1fr);
    height: auto;
  }

  .assetDock {
    max-height: 200px;
  }

  .previewDock {
    min-height: 260px;
  }
}

.lifecycleBar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 8px 12px 0;
  padding: 6px 10px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 6px;
  background: color-mix(in srgb, var(--el-color-warning) 6%, var(--el-bg-color));
  font-size: 12px;
}

.lifecycleHead,
.lifecycleActions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
  color: var(--el-text-color-secondary);
}

.lifecycleTitle {
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.lifecycleError {
  color: var(--el-color-danger);
}

.lifecycleClip {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-regular);
}

.lifecycleHint {
  color: var(--el-text-color-placeholder);
}

.relinkSelect {
  width: 220px;
}

.timelineLoading {
  height: 220px;
}

.timelineEmpty {
  min-height: 220px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  border: 1px dashed transparent;
  margin: 8px 12px;
  border-radius: 8px;

  .emptyIcon {
    color: var(--el-text-color-placeholder);
  }

  h2 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--el-text-color-primary);
  }

  p {
    max-width: 440px;
    margin: 0;
    font-size: 12px;
    line-height: 1.7;
    color: var(--el-text-color-secondary);
  }
}

.timelineWorkspace {
  display: flex;
  flex: 1 1 auto;
  min-height: 170px;
  overflow: hidden;
}

.timelineBody {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  scrollbar-gutter: stable;
  overscroll-behavior: contain;
}

.timelineGrid {
  display: grid;
  grid-template-columns: var(--timeline-label-width) minmax(0, 1fr);
  min-width: 640px;
}

.trackLabels {
  position: sticky;
  left: 0;
  z-index: 3;
  border-right: 1px solid var(--el-border-color-light);
  background: color-mix(in srgb, var(--el-fill-color-light) 82%, var(--el-bg-color));
  box-shadow: 1px 0 0 color-mix(in srgb, var(--el-border-color-light) 60%, transparent);
}

.rulerSpacer {
  position: sticky;
  top: 0;
  z-index: 6;
  height: var(--timeline-ruler-height);
  box-sizing: border-box;
  border-bottom: 1px solid var(--el-border-color-light);
  background: color-mix(in srgb, var(--el-fill-color-light) 82%, var(--el-bg-color));
}

.trackLabel {
  height: var(--timeline-track-height);
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px;
  border-top: 1px solid color-mix(in srgb, var(--el-border-color-light) 70%, transparent);

  .rulerSpacer + & {
    border-top: 0;
  }

  .trackDot {
    width: 7px;
    height: 7px;
    flex-shrink: 0;
    border-radius: 50%;

    &.video { background: #5b7cfa; }
    &.audio { background: #2fbf8f; }
    &.text { background: #e0a02f; }
    &.effect { background: #a86be0; }
  }

  .trackText {
    min-width: 0;
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .trackToggles {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 2px;
  }

  .trackToggle {
    width: 20px;
    height: 20px;
    margin: 0;
    padding: 0;
    color: var(--el-text-color-secondary);

    &[data-track-hidden="true"],
    &[data-track-muted="true"] {
      color: var(--el-color-warning);
    }
  }

  .trackName,
  .trackKind {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .trackName {
    font-size: 12px;
    color: var(--el-text-color-primary);
  }

  .trackKind {
    font-size: 11px;
    color: var(--el-text-color-secondary);
  }
}

.trackCanvas {
  position: relative;
  min-width: 0;
}

.timelineRuler {
  container-type: inline-size;
  container-name: ruler;
  position: sticky;
  top: 0;
  z-index: 5;
  height: var(--timeline-ruler-height);
  border-bottom: 1px solid var(--el-border-color-light);
  background: color-mix(in srgb, var(--el-fill-color-light) 82%, var(--el-bg-color));
  cursor: col-resize;
  user-select: none;

  .rulerMark {
    position: absolute;
    top: 0;
    bottom: 0;
    transform: translateX(-1px);
  }

  .rulerTick {
    display: block;
    width: 1px;
    height: 7px;
    margin-top: calc(var(--timeline-ruler-height) - 8px);
    background: var(--el-border-color);
  }

  .rulerLabel {
    position: absolute;
    top: 2px;
    left: 3px;
    font-size: 10px;
    font-variant-numeric: tabular-nums;
    color: var(--el-text-color-secondary);
    white-space: nowrap;
  }

  .rulerMark:last-child .rulerLabel {
    left: auto;
    right: 2px;
  }
}

@container ruler (max-width: 900px) {
  .rulerMark:nth-child(even) .rulerLabel {
    display: none;
  }
}

.trackRow {
  height: var(--timeline-track-height);
  box-sizing: border-box;
  border-top: 1px solid color-mix(in srgb, var(--el-border-color-light) 70%, transparent);

  &:nth-child(2) {
    border-top: 0;
  }
}

.trackRow.dropTarget .trackLane {
  background-color: color-mix(in srgb, var(--el-color-primary) 8%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--el-color-primary) 45%, transparent);
}

.clipGhost {
  position: absolute;
  top: 3px;
  bottom: 3px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  padding: 0 8px;
  overflow: hidden;
  border: 1px dashed var(--el-color-primary);
  border-radius: 5px;
  background: color-mix(in srgb, var(--el-color-primary) 16%, transparent);
  color: var(--el-text-color-primary);
  font-size: 11px;
  white-space: nowrap;
  pointer-events: none;
  z-index: 3;

  &.invalid {
    border-color: var(--el-color-danger);
    background: color-mix(in srgb, var(--el-color-danger) 14%, transparent);
    color: var(--el-color-danger);
  }
}

.trackLane {
  position: relative;
  height: 100%;
  background-image: linear-gradient(to right, color-mix(in srgb, var(--el-border-color-light) 55%, transparent) 1px, transparent 1px);
  background-size: 10% 100%;
  cursor: default;
  touch-action: none;
}

.clip {
  --clipColor: #5b7cfa;
  position: absolute;
  top: 3px;
  bottom: 3px;
  box-sizing: border-box;
  min-width: var(--timeline-clip-min-width);
  padding: 3px 8px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 1px;
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--clipColor) 70%, var(--el-border-color));
  border-radius: 5px;
  background: color-mix(in srgb, var(--clipColor) 22%, var(--el-bg-color));
  color: var(--el-text-color-primary);
  cursor: grab;
  user-select: none;
  touch-action: none;
  container-type: inline-size;
  container-name: clip;
  transition: box-shadow 0.12s ease, border-color 0.12s ease;

  &.video { --clipColor: #5b7cfa; }
  &.audio { --clipColor: #2fbf8f; }
  &.text { --clipColor: #e0a02f; }
  &.effect { --clipColor: #a86be0; }

  &.disabled {
    opacity: 0.5;
  }

  &.hidden {
    border-style: dashed;
  }

  &.selected {
    border-color: var(--el-color-primary);
    box-shadow: 0 0 0 1px var(--el-color-primary);
    z-index: 2;
  }

  &.dragging {
    cursor: grabbing;
    opacity: 0.86;
  }

  &.invalid {
    border-color: var(--el-color-danger);
    box-shadow: 0 0 0 1px var(--el-color-danger);
  }

  &.missing {
    border-style: dashed;
    border-color: var(--el-color-danger);
    background: repeating-linear-gradient(
      -45deg,
      color-mix(in srgb, var(--el-color-danger) 14%, var(--el-bg-color)),
      color-mix(in srgb, var(--el-color-danger) 14%, var(--el-bg-color)) 6px,
      color-mix(in srgb, var(--el-color-danger) 5%, var(--el-bg-color)) 6px,
      color-mix(in srgb, var(--el-color-danger) 5%, var(--el-bg-color)) 12px
    );
  }

  &.stale {
    border-color: var(--el-color-warning);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--el-color-warning) 45%, transparent);
  }

  &.foreign {
    border-style: dashed;
  }

  .clipBadge {
    position: absolute;
    top: 2px;
    right: 4px;
    padding: 0 3px;
    border-radius: 3px;
    font-size: 9px;
    line-height: 14px;
    pointer-events: none;

    &.missing {
      color: var(--el-color-danger);
      background: color-mix(in srgb, var(--el-color-danger) 16%, var(--el-bg-color));
    }

    &.stale {
      color: var(--el-color-warning-dark-2, #b88230);
      background: color-mix(in srgb, var(--el-color-warning) 18%, var(--el-bg-color));
    }

    &.foreign {
      top: 18px;
      color: var(--el-text-color-secondary);
      background: var(--el-fill-color);
    }
  }

  .clipName,
  .clipTime {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .clipName {
    font-size: 12px;
    font-weight: 500;

    .clipKindIcon {
      margin-right: 3px;
      vertical-align: -2px;
    }
  }

  .clipTime {
    font-size: 10px;
    font-variant-numeric: tabular-nums;
    color: var(--el-text-color-secondary);
  }

  @container clip (max-width: 110px) {
    padding-inline: 4px;

    .clipTime {
      display: none;
    }

    .clipBadge {
      top: auto;
      right: 2px;
      bottom: 1px;
      padding: 0 2px;
      line-height: 11px;
    }
  }

  @container clip (max-width: 42px) {
    .clipName {
      display: none;
    }
  }

  .trimHandle {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 7px;
    cursor: ew-resize;
    background: color-mix(in srgb, var(--el-color-primary) 22%, transparent);

    &.left { left: 0; }
    &.right { right: 0; }

    &:hover {
      background: color-mix(in srgb, var(--el-color-primary) 50%, transparent);
    }
  }
}

.playhead {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  background: var(--el-color-danger);
  pointer-events: none;
  z-index: 4;
  box-shadow: 0 0 4px color-mix(in srgb, var(--el-color-danger) 45%, transparent);

  .playheadHandle {
    position: absolute;
    top: 0;
    left: -4px;
    width: 10px;
    height: 10px;
    border-radius: 2px 2px 3px 3px;
    background: var(--el-color-danger);
    box-shadow: 0 1px 2px color-mix(in srgb, #000 30%, transparent);
  }
}

.clipInspector {
  flex: 0 0 304px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border-left: 1px solid var(--el-border-color-light);
  background: color-mix(in srgb, var(--el-fill-color-light) 36%, var(--el-bg-color));
}

.inspectorHeader {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--el-border-color-light);
}

.inspectorTitle {
  font-size: 12px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.inspectorHeader .el-tag {
  margin-left: auto;
}

.inspectorBody {
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 8px 10px 12px;
  overscroll-behavior: contain;
}

.inspectorSection {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 8px;
  border-bottom: 1px dashed color-mix(in srgb, var(--el-border-color-light) 80%, transparent);

  &:last-child {
    padding-bottom: 0;
    border-bottom: 0;
  }

  h3 {
    margin: 0;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--el-text-color-secondary);
  }
}

.inspectorGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 8px;
}

.trimOrigin {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 24px;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.inspectorField {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  color: var(--el-text-color-secondary);
  font-size: 11px;

  &.wide {
    grid-column: 1 / -1;
  }

  &.readOnly strong {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--el-text-color-primary);
    font-size: 11px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }

  :deep(.el-input-number),
  :deep(.el-select),
  :deep(.el-input) {
    width: 100%;
  }

  :deep(.el-input__inner) {
    font-variant-numeric: tabular-nums;
  }
}

.inspectorSlider {
  margin: 0 2px;
  --el-slider-height: 4px;
}

.inspectorHint {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.4;
}

.assetFacts {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;

  div {
    display: flex;
    gap: 6px;
    min-width: 0;
  }

  dt {
    flex: 0 0 52px;
    color: var(--el-text-color-secondary);
  }

  dd {
    margin: 0;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--el-text-color-regular);
    font-variant-numeric: tabular-nums;
  }
}

.assetStatus {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 6px;
  border-radius: 4px;
  background: var(--el-fill-color-light);
  color: var(--el-text-color-secondary);
  font-size: 11px;

  span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &.ok { color: var(--el-color-success); background: color-mix(in srgb, var(--el-color-success) 10%, var(--el-bg-color)); }
  &.stale { color: var(--el-color-warning-dark-2, #b88230); background: color-mix(in srgb, var(--el-color-warning) 12%, var(--el-bg-color)); }
  &.missing { color: var(--el-color-danger); background: color-mix(in srgb, var(--el-color-danger) 10%, var(--el-bg-color)); }
  &.error { color: var(--el-color-danger); background: color-mix(in srgb, var(--el-color-danger) 10%, var(--el-bg-color)); }
}

:global(html.dark) .clip {
  background: color-mix(in srgb, var(--clipColor) 30%, var(--el-bg-color));
  border-color: color-mix(in srgb, var(--clipColor) 62%, var(--el-border-color));
}

:global(html.dark) .assetChip {
  background: color-mix(in srgb, var(--assetColor) 22%, var(--el-bg-color));
}

@media (max-width: 1100px) {
  .clipInspector {
    flex-basis: 280px;
  }
}

@media (max-width: 900px) {
  .timelineWorkspace {
    flex-direction: column;
    overflow: auto;
  }

  .timelineBody {
    flex: 1 1 52%;
    min-height: 170px;
  }

  .clipInspector {
    flex: 0 0 auto;
    max-height: 40vh;
    border-left: 0;
    border-top: 1px solid var(--el-border-color-light);
  }

  .inspectorBody {
    overflow: visible;
  }
}

@media (max-width: 720px) {
  .timelinePanel {
    --timeline-label-width: 116px;
    padding: 54px 8px 70px;
  }

  .timelineGrid {
    min-width: 560px;
  }

  .inspectorGrid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.foreignNote {
  color: var(--el-color-warning-dark-2);
}

.archivedHint {
  margin: 8px 12px 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.exportAspect {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;

  &.review {
    color: var(--el-color-warning-dark-2);
  }
}

.timelineFooter {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 5px 12px;
  border-top: 1px solid var(--el-border-color-light);
  font-size: 11px;
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

:global(.timelineExportDialog .exportBody) {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

:global(.timelineExportDialog .exportStatus) {
  margin: 0;
  color: var(--el-text-color-primary);
  font-size: 13px;
}

:global(.timelineExportDialog .exportHint),
:global(.timelineExportDialog .exportPath) {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  word-break: break-all;
}

:global(.timelineExportDialog .exportWarnings ul) {
  margin: 4px 0 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.6;
}

:global(.timelineExportDialog .exportErrorHint) {
  margin: 0;
  color: var(--el-text-color-regular);
  font-size: 12px;
  line-height: 1.6;
}

:global(.timelineExportDialog .exportErrorActions) {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

:global(.timelineExportDialog .exportErrorDetails) {
  margin-top: 8px;
  color: var(--el-text-color-secondary);
  font-size: 12px;

  summary { cursor: pointer; }

  pre {
    max-height: 18vh;
    margin: 4px 0 0;
    padding: 6px;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    background: var(--el-fill-color-light);
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--ui-radius);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
}
</style>
