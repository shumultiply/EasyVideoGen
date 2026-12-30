<template>
  <section
    ref="panelElement"
    class="timelinePanel"
    data-timeline-panel
    :style="{ '--timeline-track-height': `${trackHeightPx}px`, '--timeline-panel-padding-top': `${panelPadding.top}px`, '--timeline-panel-padding-bottom': `${panelPadding.bottom}px`, '--timeline-label-width': `${panelLayout.labelWidth}px`, '--track-toggle-size': `${trackMetrics.hitBox}px`, '--track-toggle-gap': `${trackMetrics.gap}px`, '--track-label-font-size': `${trackMetrics.labelFontSize}px`, '--track-numeric-width': `${trackNumericInputWidth}px`, '--timeline-stage-height': `${editorStageHeight}px` }"
    :aria-busy="loading"
    aria-label="时间轴面板"
    tabindex="0"
    @keydown="onKeydown"
    @pointerdown.capture="focusPanel">
    <div class="timelineDock" @dragover="onTimelineDragOver" @drop="onTimelineDrop">
      <header class="timelineHeader">
        <div class="timelineHeading" data-timeline-status-row>
          <icon-timeline :size="18" aria-hidden="true" />
          <span class="timelineName">{{ timeline.name || "时间轴" }}</span>
          <span v-if="canvasPath" class="timelineScope" :title="canvasPath" data-timeline-canvas-name>{{ canvasShortName }}</span>
          <el-tag size="small" effect="plain" :type="statusType" data-timeline-status>{{ statusLabel }}</el-tag>
          <el-tag v-if="readOnly || followOnly" size="small" effect="plain" type="warning" data-timeline-readonly>{{ readOnly ? "只读" : "只读跟随" }}</el-tag>
          <span
            class="authorityInline"
            :class="{ follower: followOnly }"
            :data-timeline-authority="followOnly ? 'follower' : 'owner'"
            role="status"
            aria-live="polite">
            <span class="authorityDot" aria-hidden="true" />
            <span class="authorityText" data-timeline-authority-text>{{ authorityLabel }}</span>
            <el-button
              v-if="followOnly"
              size="small"
              type="warning"
              plain
              data-timeline-authority-takeover
              title="强制接管此画布的编辑权，另一个窗口会转为只读跟随"
              @click="takeOverEditing">接管编辑</el-button>
          </span>
          <details class="timelineDetails" data-timeline-details>
            <summary>详情</summary>
            <dl class="timelineDetailList">
              <div><dt>画布路径</dt><dd data-timeline-canvas-path :title="canvasPath">{{ canvasPath }}</dd></div>
              <div><dt>时间轴文件</dt><dd data-timeline-document-path :title="canvasTimelineDocumentPath">{{ canvasTimelineDocumentPath }}</dd></div>
              <div><dt>时间基</dt><dd data-timeline-timebase>timebase {{ timeline.timebase }} · {{ frameRateLabel }} fps · {{ durationLabel }}</dd></div>
            </dl>
          </details>
        </div>
        <div class="timelineActions">
          <!-- ACT: 六个高频剪辑动作在宽屏同排；容器过窄时换行，导出等按钮不得被裁出可视区。 -->
          <div ref="primaryActionsRef" class="timelinePrimaryActions" data-timeline-primary-actions :data-primary-row-aligned="primaryRowFit ? String(primaryRowFit.aligned) : 'unmeasured'" role="toolbar" aria-label="剪辑主操作">
            <el-button text size="small" :icon="IconArrowBackUp" :disabled="!canUndo || !canWrite" data-timeline-undo title="撤销时间轴（Ctrl/Cmd+Z）" @click="undo">撤销</el-button>
            <el-button text size="small" :icon="IconArrowForwardUp" :disabled="!canRedo || !canWrite" data-timeline-redo title="重做时间轴（Ctrl/Cmd+Shift+Z）" @click="redo">重做</el-button>
            <el-button text size="small" :icon="IconScissors" :disabled="!canSplit || !canWrite" data-timeline-split title="在播放头处切分所选片段（S）" @click="splitSelected">切分</el-button>
            <el-button text size="small" :icon="IconTrash" :disabled="!selectedClipIds.length || !canWrite" data-timeline-delete title="删除所选片段（Delete）" @click="deleteSelected">删除</el-button>
            <el-button size="small" :icon="IconDeviceFloppy" :loading="saving" :disabled="loading || !canWrite" data-timeline-save title="保存时间轴快照" @click="save">保存快照</el-button>
            <el-button size="small" type="primary" :icon="IconDownload" :loading="exporting" :disabled="loading || !clipCount" data-timeline-export title="导出成片" @click="requestExport">导出成片</el-button>
          </div>
          <span v-if="trackCount" class="timelineStats">{{ trackCount }} 轨 · {{ clipCount }} 片段 · {{ durationLabel }}</span>
          <span class="playheadReadout" :class="{ monoReadout: readoutModel.timecode.monospace }" data-playhead-readout>播放头 {{ playheadLabel }}</span>
          <span
            class="playbackSpeed"
            :class="{ active: playbackSpeedActive, monoReadout: readoutModel.speed.monospace }"
            role="status"
            :aria-label="`播放速度 ${playbackSpeedLabel}`"
            title="J 倒放 · K 暂停 · L 正向播放（连按加速，2× 以上为无声预览）"
            data-timeline-speed>{{ playbackSpeedLabel }}</span>
          <el-radio-group v-model="placementMode" size="small" data-timeline-placement-mode aria-label="拖放落位模式">
            <el-tooltip content="留空：占用区不移动其他片段" placement="bottom"><el-radio-button value="gap" data-timeline-placement-gap>留空</el-radio-button></el-tooltip>
            <el-tooltip content="后推：拖动到占用区时把目标轨后续片段向后推" placement="bottom"><el-radio-button value="push" data-timeline-placement-push>后推</el-radio-button></el-tooltip>
            <el-tooltip content="覆盖落位：松手时用拖入区间覆盖目标轨，压到头部/尾部裁掉、横跨的切成两段、完全盖住的删除" placement="bottom"><el-radio-button value="overwrite" data-timeline-placement-overwrite>覆盖</el-radio-button></el-tooltip>
          </el-radio-group>
          <el-tooltip content="拖动片段时吸附到播放头、0 点与片段边界；关闭后不吸附也不显示参考线" placement="bottom">
            <el-switch v-model="snapEnabled" size="small" inline-prompt active-text="吸附" inactive-text="自由" data-timeline-snap-toggle />
          </el-tooltip>
          <el-tooltip content="在导出范围的入/出点之间循环播放；范围未设置时循环整条时间轴" placement="bottom">
            <el-switch v-model="loopEnabled" size="small" inline-prompt active-text="循环" inactive-text="单次" data-timeline-loop-toggle />
          </el-tooltip>
          <el-button-group class="zoomControls" data-timeline-zoom>
            <el-button text size="small" data-timeline-zoom-out title="缩小时间轴" @click="zoomOut">−</el-button>
            <el-button text size="small" data-timeline-zoom-fit title="适配窗口" @click="zoomToFit">适配</el-button>
            <el-button text size="small" data-timeline-zoom-in title="放大时间轴" @click="zoomIn">+</el-button>
          </el-button-group>
          <el-dropdown trigger="click" @command="setTrackHeight">
            <el-button text size="small" data-timeline-track-height title="调整轨道显示高度">高度</el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item v-for="preset in trackHeightPresets" :key="preset.value" :command="preset.value" :class="{ 'is-active': trackHeightPx === preset.value }">{{ preset.label }}</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <span v-if="selectedClipIds.length > 1" class="selectionCount" data-timeline-selection-count>已选 {{ selectedClipIds.length }} 段</span>
          <span v-if="dragSummary" class="dragSummary" data-timeline-drag-summary>{{ dragSummary }}</span>
          <el-button text size="small" :icon="IconPlus" :disabled="!canWrite" data-timeline-add title="新建片段（N）" @click="addClip">新建片段</el-button>
          <el-dropdown trigger="click" :disabled="!canWrite" @command="addTrackCommand">
            <el-button text size="small" :icon="IconPlus" :disabled="!canWrite" data-timeline-add-track title="添加指定类型的轨道">添加轨道</el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="video">视频轨（视频/图片）</el-dropdown-item>
                <el-dropdown-item command="audio">音频轨</el-dropdown-item>
                <el-dropdown-item command="text">文字轨</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <el-dropdown trigger="click" @command="subtitleCommand">
            <el-button text size="small" :icon="IconFileText" data-timeline-subtitles title="导入或导出字幕">字幕</el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="import" :disabled="!canWrite">导入 SRT / VTT</el-dropdown-item>
                <el-dropdown-item command="exportSrt">导出 SRT</el-dropdown-item>
                <el-dropdown-item command="exportVtt">导出 VTT</el-dropdown-item>
                <el-dropdown-item command="asr" :disabled="!canWrite || !canGenerateSubtitles">{{ generatingSubtitles ? "正在转写…" : "从选中片段生成字幕（ASR）" }}</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <input ref="subtitleInput" type="file" accept=".srt,.vtt" hidden data-timeline-subtitle-file @change="onSubtitleFile" />
          <el-button text size="small" :icon="IconFlag" :disabled="!canWrite" data-timeline-add-marker title="在播放头处添加标记（点击标记定位，右键删除）" @click="addMarkerAtPlayhead">标记</el-button>
          <el-button text size="small" :icon="IconAdjustmentsHorizontal" data-timeline-mixer title="打开音频混音面板：轨道音量、声像、限幅与主总线" @click="assetDockTab = 'mixer'">混音</el-button>
          <el-button text size="small" :icon="IconSparkles" data-timeline-master-effects title="打开主效果总线：把画面效果叠加到最终合成画面（最多 4 个）" @click="assetDockTab = 'masterEffects'">主效果</el-button>
          <el-dropdown trigger="click" :disabled="!canWrite || !nestedCanvasCandidates.length" @command="insertNestedClip">
            <el-button
              text
              size="small"
              :icon="IconStack2"
              :disabled="!canWrite || !nestedCanvasCandidates.length"
              data-timeline-add-nested
              :title="nestedCanvasCandidates.length ? '在播放头插入嵌套序列；导出会展开为内部片段，预览显示占位' : '当前工作区还没有其他含片段的时间轴'">嵌套</el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item v-for="canvas in nestedCanvasCandidates" :key="canvas.canvasPath" :command="canvas.canvasPath" :data-nested-canvas="canvas.canvasPath">
                  {{ canvas.name }}（{{ canvas.clipCount }} 段）
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <el-button text size="small" :disabled="!selectedClipIds.length || !canWrite" data-timeline-ripple-delete title="删除并把同轨后续片段左移（Shift+Delete）" @click="rippleDeleteSelected">波纹删除</el-button>
          <el-popover
            v-if="multicamCreateAngles.angles.length >= 2"
            v-model:visible="multicamCreateOpen"
            placement="bottom-end"
            :width="270"
            trigger="click">
            <template #reference>
              <el-button text size="small" :icon="IconVideo" :disabled="!canWrite" data-timeline-multicam-create title="把选中的多条视频轨片段组成多机位组">创建多机位</el-button>
            </template>
            <div class="multicamCreatePanel">
              <label class="rangeField">
                <span>组名称</span>
                <el-input v-model="multicamCreateName" size="small" data-timeline-multicam-name placeholder="留空则自动命名" />
              </label>
              <p class="rangeHint">已选 {{ multicamCreateAngles.angles.length }} 个机位，按轨道顺序排列；创建后可在片段检查器里切换角度。</p>
              <el-button size="small" type="primary" data-timeline-multicam-create-confirm @click="createMulticamGroup">创建多机位</el-button>
            </div>
          </el-popover>
          <el-button text size="small" :icon="IconRefresh" :loading="loading" @click="reloadFromDisk">重新载入</el-button>
          <input ref="otioInput" type="file" accept=".otio,.json,application/json" hidden data-timeline-otio-file @change="onOtioFile" />
          <input ref="fcpxmlInput" type="file" accept=".fcpxml,.xml,application/xml,text/xml" hidden data-timeline-fcpxml-file @change="onFcpxmlFile" />
          <input ref="edlInput" type="file" accept=".edl,text/plain" hidden data-timeline-edl-file @change="onEdlFile" />
          <input ref="mltInput" type="file" accept=".mlt,.xml,application/xml,text/xml" hidden data-timeline-mlt-file @change="onMltFile" />
          <el-select v-model="exportRatioPreset" size="small" class="exportRatioPreset" data-timeline-export-ratio placeholder="画幅">
            <el-option label="跟随素材" value="" />
            <el-option label="16:9" value="16:9" />
            <el-option label="9:16" value="9:16" />
            <el-option label="1:1" value="1:1" />
            <el-option label="4:3" value="4:3" />
            <el-option label="21:9" value="21:9" />
          </el-select>
          <el-popover placement="bottom-end" :width="260" trigger="click">
            <template #reference>
              <el-button text size="small" :icon="IconCrop" data-timeline-export-range title="入出点范围导出">范围</el-button>
            </template>
            <div class="rangePanel">
              <div class="rangeRow">
                <span>仅导出范围</span>
                <el-switch v-model="exportRangeEnabled" size="small" data-timeline-export-range-enabled />
              </div>
              <template v-if="exportRangeEnabled">
                <label class="rangeField">
                  <span>入点（秒）</span>
                  <el-input-number v-model="exportRangeStart" :min="0" :max="exportRangeMax" :step="frameSeconds" :precision="3" :controls="false" size="small" data-timeline-export-range-start />
                </label>
                <label class="rangeField">
                  <span>出点（秒）</span>
                  <el-input-number v-model="exportRangeEnd" :min="0" :max="exportRangeMax" :step="frameSeconds" :precision="3" :controls="false" size="small" data-timeline-export-range-end />
                </label>
                <p class="rangeHint">整轴 {{ exportRangeMax.toFixed(2) }} 秒；范围导出会裁掉范围外内容并平移到 0 起点。</p>
              </template>
            </div>
          </el-popover>
          <div ref="deliveryMenuWrapRef" class="deliveryMenuWrap" data-timeline-delivery-wrap @focusout="onDeliveryMenuFocusOut">
            <el-button
              ref="deliveryTriggerRef"
              size="small"
              :icon="IconShieldCheck"
              data-timeline-delivery
              title="交付：打开交付验收、交换工程与交付编码"
              aria-haspopup="menu"
              :aria-expanded="deliveryMenuOpen ? 'true' : 'false'"
              @click="toggleDeliveryMenu"
              @keydown.enter.prevent="toggleDeliveryMenu"
              @keydown.space.prevent="toggleDeliveryMenu">交付</el-button>
            <div
              v-show="deliveryMenuOpen"
              ref="deliveryMenuRef"
              class="deliveryMenu"
              role="menu"
              aria-label="交付菜单"
              data-timeline-delivery-menu
              @keydown="onDeliveryMenuKeydown">
              <button type="button" class="deliveryMenuItem deliveryMenuPrimary" role="menuitem" data-timeline-delivery-panel @click="openDeliveryPanelFromMenu">
                <span>交付验收…</span>
              </button>
              <div class="deliveryMenuSection" data-timeline-exchange>
                <span class="deliveryMenuTitle">交换工程</span>
                <button
                  v-for="item in deliveryExchangeItems"
                  :key="item.key"
                  type="button"
                  class="deliveryMenuItem"
                  role="menuitem"
                  v-bind="item.attrs"
                  :disabled="item.kind === 'export' ? loading || !clipCount : loading || !canWrite"
                  @click="runExchangeFromMenu(item.command)">
                  <span>{{ item.label }}</span>
                </button>
              </div>
              <div class="deliveryMenuSection" data-timeline-encoding>
                <span class="deliveryMenuTitle">交付编码 · {{ encodingShortLabel }}</span>
                <div class="deliveryEncodingList" role="group" aria-label="交付编码预设">
                  <button
                    v-for="option in encodingPresetOptions"
                    :key="option.value"
                    type="button"
                    class="deliveryMenuItem deliveryEncodingItem"
                    :class="{ active: encodingSettings.preset === option.value }"
                    role="menuitemradio"
                    :aria-checked="encodingSettings.preset === option.value ? 'true' : 'false'"
                    :data-timeline-export-encoding-preset="option.value"
                    :title="option.detail"
                    @click="setEncodingPreset(option.value)">
                    <span>{{ option.label }}</span>
                    <span class="deliveryEncodingDetail">{{ option.detail }}</span>
                  </button>
                </div>
                <label class="deliveryMenuCheck">
                  <input type="checkbox" :checked="encodingSettings.hdr" data-timeline-export-encoding-hdr @change="onEncodingHdrChange" />
                  <span>HDR 元数据（BT.2020 / PQ）</span>
                </label>
                <p class="deliveryMenuHint" data-timeline-export-encoding-hint>{{ encodingHint }}</p>
              </div>
            </div>
          </div>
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

      <el-alert v-if="migrationNotice" class="timelineNotice" type="warning" :closable="true" showIcon data-timeline-migration @close="dismissMigrationNotice">
        <template #title>旧版时间轴已迁移到新格式</template>
        <p class="legacyText">原文备份：<code>{{ migrationNotice.backupPath || "首次保存时自动备份" }}</code>。</p>
        <p v-if="migrationNotice.lossy.length" class="legacyText">有 {{ migrationNotice.lossy.length }} 条正文超过 2000 字符，迁移只保留前 2000 字；原文仍保留在片段名称里，请核对后再编辑。</p>
      </el-alert>

      <el-alert v-if="message" class="timelineNotice" :type="saveConflict || reconcileRequired || saveError || readOnly ? 'warning' : 'info'" :closable="false" showIcon data-timeline-notice>
        <template #title>{{ message }}</template>
        <el-button v-if="saveError && !saveConflict && !reconcileRequired && !readOnly" size="small" type="primary" plain :loading="saving" data-timeline-save-retry @click="retryTimelineSave">重试保存</el-button>
        <template v-if="saveConflict">
          <el-button size="small" type="primary" plain @click="saveTimelineConflictCopy">{{ workspaceConflictActions.saveCopy }}</el-button>
          <el-button size="small" @click="reloadFromDisk">{{ workspaceConflictActions.reload }}</el-button>
        </template>
        <el-button v-if="reconcileRequired && !saveConflict" size="small" type="primary" plain data-timeline-reconcile-reload @click="reloadFromDisk">重新载入核对</el-button>
        <el-button v-if="readOnly" size="small" type="primary" plain data-timeline-save-copy @click="saveTimelineCopy">另存副本</el-button>
        <details v-if="saveError" class="timelineNoticeDetails" data-timeline-save-details>
          <summary>技术详情</summary>
          <pre>{{ saveError }}</pre>
        </details>
      </el-alert>

      <div v-if="pendingLocate" class="agentViewNotice" data-timeline-locate-pending role="status">
        <span class="agentViewDot" aria-hidden="true" />
        <span class="agentViewText">已定位到 {{ pendingLocate.ticks }} tick{{ pendingLocate.label ? `（${pendingLocate.label}）` : "" }}，手势结束后可跳转</span>
        <el-button text size="small" data-timeline-locate-jump @click="applyPendingLocate">跳转</el-button>
      </div>

      <div v-if="agentView" class="agentViewNotice" data-timeline-agent-view role="status">
        <span class="agentViewDot" aria-hidden="true" />
        <span class="agentViewText">{{ agentView.message || "Agent 正在查看时间轴（只读高亮，不代表已修改）" }}</span>
      </div>

      <suggestionReview
        :suggestions="pendingSuggestions"
        :can-accept="canWrite"
        @accept="acceptSuggestion"
        @locate="locateSuggestion"
        @reject="rejectSuggestion" />

      <section v-if="directorInsertPreviews.length" class="directorInsertReview" data-director-insert-review aria-label="导演产物入轨预览">
        <header class="directorInsertHeader">
          <span class="directorInsertTitle">导演产物入轨预览</span>
          <span class="directorInsertHint">只有真实人工点击或键盘确认才写入批准；取消、切画布或预览过期后本次入轨作废</span>
        </header>
        <ul class="directorInsertList">
          <li
            v-for="item in directorInsertPreviews"
            :key="item.previewId"
            class="directorInsertCard"
            :data-director-insert-preview="item.previewId"
            :data-director-insert-approved="item.approved ? 'true' : 'false'">
            <div class="directorInsertFacts">
              <span class="directorInsertFact" data-director-insert-track>目标轨：{{ item.trackLabel }}</span>
              <span class="directorInsertFact" data-director-insert-duration :data-duration-ticks="item.durationTicks">时长：{{ item.durationSeconds }} 秒（{{ item.durationLabel }}）</span>
              <span class="directorInsertFact directorInsertFile" data-director-insert-file :title="item.filePath">文件：{{ item.filePath }}</span>
            </div>
            <div class="directorInsertActions">
              <el-button
                v-if="!item.approved"
                size="small"
                type="primary"
                data-director-insert-approve
                title="批准本次导演入轨预览；仅真实人工点击或键盘确认生效，程序触发无效"
                @click="onDirectorInsertApproveClick(item.previewId, $event)"
                @keydown.stop="onDirectorInsertApproveKeydown(item.previewId, $event)">批准入轨</el-button>
              <el-tag v-else size="small" type="success" effect="plain" data-director-insert-approved-label>已批准，等待提交</el-tag>
              <el-button
                size="small"
                text
                data-director-insert-cancel
                title="取消本次预览并撤回人工批准；不会改动时间轴"
                @click="onDirectorInsertCancelClick(item.previewId, $event)">取消</el-button>
            </div>
          </li>
        </ul>
      </section>

      <div class="editorStage" :class="{ previewCollapsed }" :data-timeline-preview-collapsed="previewCollapsed ? 'true' : 'false'">
        <aside class="assetDock" data-timeline-assets>
          <div class="dockTabs" role="tablist" aria-label="左侧面板">
            <el-button
              text
              size="small"
              role="tab"
              :aria-selected="assetDockTab === 'assets'"
              :class="{ active: assetDockTab === 'assets' }"
              data-timeline-dock-tab="assets"
              @click="assetDockTab = 'assets'">资产</el-button>
            <el-button
              text
              size="small"
              role="tab"
              :aria-selected="assetDockTab === 'effects'"
              :class="{ active: assetDockTab === 'effects' }"
              data-timeline-dock-tab="effects"
              @click="assetDockTab = 'effects'">效果</el-button>
            <el-button
              text
              size="small"
              role="tab"
              :aria-selected="assetDockTab === 'mixer'"
              :class="{ active: assetDockTab === 'mixer' }"
              data-timeline-dock-tab="mixer"
              @click="assetDockTab = 'mixer'">混音</el-button>
            <el-button
              text
              size="small"
              role="tab"
              :aria-selected="assetDockTab === 'masterEffects'"
              :class="{ active: assetDockTab === 'masterEffects' }"
              data-timeline-dock-tab="masterEffects"
              @click="assetDockTab = 'masterEffects'">主效果</el-button>
          </div>
          <template v-if="assetDockTab === 'assets'">
            <div class="assetsFilterBar" data-asset-filter>
              <label class="assetsFilterField">
                <span>来源</span>
                <el-select :model-value="assetSource" size="small" data-asset-source @change="onAssetSourceChange">
                  <el-option label="画布资产" value="canvas" />
                  <el-option label="未归属素材" value="unassigned" />
                </el-select>
              </label>
              <label class="assetsFilterField">
                <span>范围</span>
                <el-select :model-value="assetScope" size="small" data-asset-scope @change="onAssetScopeChange">
                  <el-option label="当前画布" value="current" />
                  <el-option label="全部画布" value="all" />
                </el-select>
              </label>
              <span class="assetsCount" data-asset-count :title="`当前筛选 ${filteredAssets.length} 条素材`">{{ filteredAssets.length }}</span>
              <el-button text size="small" @click="assetLibraryVisible = true">素材库</el-button>
              <el-button text size="small" :icon="IconRefresh" :loading="assetsLoading" @click="loadAssets">刷新</el-button>
            </div>
            <div v-if="!assetLoadFailure && batchAssets.length" class="assetBatchBar">
              <el-checkbox
                :model-value="allCurrentAssetsPicked"
                :indeterminate="pickedCurrentAssetCount > 0 && !allCurrentAssetsPicked"
                :disabled="!currentCanvasAssetKeys.size"
                class="assetPick"
                @change="togglePickAllAssets">
                全选当前画布
              </el-checkbox>
              <span class="assetBatchCount">已选 {{ pickedAssetKeys.length }}</span>
              <el-button text size="small" :disabled="!pickedAssetKeys.length || batchUploading" @click="openCompositionSettings">编排设置</el-button>
              <el-button
                size="small"
                type="primary"
                :loading="batchUploading"
                :disabled="!pickedAssetKeys.length || batchUploading"
                @click="uploadPickedAssets">
                编排到时间轴（{{ pickedAssetKeys.length }}）
              </el-button>
              <el-button text size="small" :disabled="!pickedAssetKeys.length || batchUploading" @click="clearPickedAssets">清空</el-button>
            </div>
            <el-alert v-if="compositionOutcome" :title="compositionOutcome.message" :type="compositionOutcome.status === 'saved' ? 'success' : 'warning'"
              :closable="false" data-compose-save-result>
              <el-button v-if="compositionOutcome.status === 'failed'" size="small" :disabled="saving || saveConflict || readOnly || reconcileRequired"
                @click="retryCompositionSave">重试保存</el-button>
              <el-button v-if="compositionOutcome.status === 'unknown'" size="small" @click="reloadFromDisk">重新载入核对</el-button>
              <details v-if="compositionOutcome.skipped.length"><summary>查看跳过原因（{{ compositionOutcome.skipped.length }}）</summary>
                <p v-for="item in compositionOutcome.skipped" :key="item.asset.key">{{ item.asset.name }}：{{ item.reason }}</p>
              </details>
            </el-alert>
            <p class="assetsHint">{{ assetDropHint || "点击预览，拖到轨道内指定落点；拖到空白处自动选择空闲的同类型轨道" }}</p>
            <div v-if="assetLoadFailure" class="assetsError" data-asset-load-error role="alert">
              <div class="assetsErrorHead">
                <icon-alert-triangle :size="14" aria-hidden="true" />
                <span class="assetsErrorText" data-asset-load-error-text>{{ assetLoadFailure.message }}</span>
                <el-button size="small" type="warning" plain :loading="assetsLoading" data-asset-load-retry @click="retryLoadAssets">重试</el-button>
              </div>
              <details class="assetsErrorDetails" data-asset-load-details>
                <summary>技术详情</summary>
                <pre class="assetsErrorDetail" data-asset-load-detail>{{ assetLoadFailure.detail }}</pre>
              </details>
            </div>
            <div v-else-if="!filteredAssets.length" class="assetsEmpty">{{ assetSource === "unassigned" ? "没有未归属素材" : "当前筛选项下没有媒体资产；在画布生成或导入素材后点“刷新”" }}</div>
            <div v-else-if="filteredAssets.length" class="assetGroups">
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
                    @dragstart="onAssetDragStart($event, asset)"
                    @dragend="endAssetDrag">
                    <el-checkbox
                      :model-value="isAssetPicked(asset)"
                      class="assetPick"
                      @click.stop
                      @change="toggleAssetPicked(asset)" />
                    <component :is="assetIcon(asset.kind)" :size="14" aria-hidden="true" />
                    <span class="assetName">{{ asset.name }}</span>
                    <span v-if="asset.candidateShotNumber" class="assetForeign">候选镜头 {{ asset.candidateShotNumber }}</span>
                    <span v-if="isForeignAsset(asset)" class="assetForeign" data-asset-foreign>其他画布</span>
                  </button>
                </div>
                <p v-else class="assetGroupEmpty">暂无{{ group.label }}资产</p>
              </section>
            </div>
          </template>
          <effectsPanel
            v-else-if="assetDockTab === 'effects'"
            :timeline="timeline"
            :clip-id="selectedClipId"
            :can-edit="canWrite"
            :canvas-path="canvasPath"
            @command="applyEffectCommand"
            @effect-drag-start="startEffectDrag"
            @effect-drag-end="clearEffectDrag" />
          <audioMixerPanel
            v-else-if="assetDockTab === 'mixer'"
            :timeline="timeline"
            :can-edit="canWrite"
            @command="onMixerCommand" />
          <masterEffectsPanel
            v-else-if="assetDockTab === 'masterEffects'"
            :timeline="timeline"
            :can-edit="canWrite"
            @command="onMasterEffectCommand" />
        </aside>

        <div ref="previewDockRef" class="previewDock" :class="{ fullscreen }" data-timeline-preview-dock>
          <div class="previewDockHeader">
            <span class="previewDockTitle">{{ selectedAsset ? `资产预览 · ${selectedAsset.name}` : "成片预览" }}</span>
            <el-button v-if="selectedAsset" text size="small" data-timeline-preview-back @click="clearSelectedAsset">返回成片</el-button>
            <el-button
              text
              size="small"
              :icon="previewCollapsed ? IconMaximize : IconMinimize"
              data-timeline-preview-collapse
              :aria-expanded="previewCollapsed ? 'false' : 'true'"
              :title="previewCollapsed ? '展开预览区' : '收起预览区，让出高度给轨道'"
              @click="togglePreviewCollapsed">{{ previewCollapsed ? "展开预览" : "收起预览" }}</el-button>
            <el-button text size="small" :icon="fullscreen ? IconMinimize : IconMaximize" data-timeline-fullscreen @click="toggleFullscreen">{{ fullscreen ? "退出全屏" : "全屏" }}</el-button>
          </div>
          <template v-if="!previewCollapsed">
            <assetPreview v-if="selectedAsset" :asset="selectedAsset" />
            <timelinePreview
              v-else
              v-model:playheadTicks="playheadTicks"
              v-model:playing="playing"
              :timeline="previewTimeline"
              :asset-states="lifecycleStates"
              :preferred-aspect="targetRatio"
              :loop-range="previewLoopRange" />
          </template>
          <p v-else class="previewCollapsedHint" data-timeline-preview-collapsed-hint>预览已收起，轨道区已让出高度</p>
        </div>
      </div>

      <div v-if="lifecycleCounts.missing || lifecycleCounts.stale || lifecycleCounts.errors" class="lifecycleBar" data-timeline-lifecycle>
        <div class="lifecycleHead">
          <icon-alert-triangle :size="14" aria-hidden="true" />
          <span class="lifecycleTitle">资产状态</span>
          <el-tag v-if="lifecycleCounts.missing" size="small" type="warning" effect="plain" data-lifecycle-missing>缺失 {{ lifecycleCounts.missing }}</el-tag>
          <el-tag v-if="lifecycleCounts.stale" size="small" type="warning" effect="plain" data-lifecycle-stale>待更新 {{ lifecycleCounts.stale }}</el-tag>
          <el-tag v-if="lifecycleCounts.errors" size="small" type="warning" effect="plain" data-lifecycle-error>校验失败 {{ lifecycleCounts.errors }}</el-tag>
          <span v-if="lifecycleError" class="lifecycleError">{{ lifecycleError }}</span>
          <el-button text size="small" :icon="IconRefresh" :loading="lifecycleLoading" @click="refreshLifecycle(true)">检查资产</el-button>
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
      <div v-else class="timelineWorkspace" :style="{ minHeight: workspaceMinHeight }" :data-timeline-track-area-height="trackAreaHeight">
        <div ref="timelineBodyRef" class="timelineBody" @scroll="onTimelineScroll" @wheel="onTimelineWheel">
          <div class="timelineGrid">
            <div class="trackLabels">
              <div class="rulerSpacer" />
              <div v-for="(track, index) in layout.tracks" :key="track.track.id" class="trackLabel" :class="track.track.kind">
                <div class="trackHead">
                  <span class="trackDot" :class="track.track.kind" />
                  <span class="trackText">
                    <input
                      v-if="editingTrackId === track.track.id"
                      :ref="focusTrackNameInput"
                      v-model="trackNameDraft"
                      type="text"
                      class="trackNameInput"
                      maxlength="500"
                      data-track-name-input
                      :aria-label="`重命名${track.track.name || `轨道 ${index + 1}`}`"
                      @keydown.enter.prevent="commitTrackRename(track.track)"
                      @keydown.esc.stop.prevent="cancelTrackRename"
                      @blur="commitTrackRename(track.track)" />
                    <span
                      v-else
                      class="trackName"
                      role="button"
                      tabindex="0"
                      :title="`${track.track.name || `轨道 ${index + 1}`}（双击或 F2 重命名）`"
                      :aria-label="`轨道名 ${track.track.name || `轨道 ${index + 1}`}，按 F2 或回车重命名`"
                      data-track-name
                      :data-track-id="track.track.id"
                      @dblclick.stop="startTrackRename(track.track)"
                      @keydown.stop="onTrackNameKeydown($event, track.track)"
                      @focus="trackNameFocusId = track.track.id">{{ track.track.name || `轨道 ${index + 1}` }}</span>
                    <span class="trackKind">{{ track.kindLabel }}<template v-if="track.track.hidden"> · 隐藏</template><template v-if="track.track.muted"> · 静音</template><template v-if="track.track.locked"> · 锁定</template></span>
                  </span>
                  <span class="trackToggles">
                    <el-button
                      v-if="!trackOverflowMode"
                      text
                      size="small"
                      class="trackToggle"
                      :icon="track.track.hidden ? IconEyeOff : IconEye"
                      :disabled="!canWrite"
                      :title="trackToggleLabel(track.track, 'hidden', index)"
                      :aria-label="trackToggleLabel(track.track, 'hidden', index)"
                      :aria-pressed="track.track.hidden ? 'true' : 'false'"
                      :data-track-hidden="track.track.hidden ? 'true' : 'false'"
                      @click.stop="setTrackHidden(track.track, !track.track.hidden)"
                      @keydown.space.prevent.stop="setTrackHidden(track.track, !track.track.hidden)"
                      @keydown.enter.prevent.stop="setTrackHidden(track.track, !track.track.hidden)" />
                    <el-button
                      v-if="track.track.kind === 'audio'"
                      text
                      size="small"
                      class="trackToggle"
                      :icon="track.track.muted ? IconVolumeOff : IconVolume"
                      :disabled="!canWrite"
                      :title="trackToggleLabel(track.track, 'muted', index)"
                      :aria-label="trackToggleLabel(track.track, 'muted', index)"
                      :aria-pressed="track.track.muted ? 'true' : 'false'"
                      :data-track-muted="track.track.muted ? 'true' : 'false'"
                      @click.stop="setTrackMuted(track.track, !track.track.muted)"
                      @keydown.space.prevent.stop="setTrackMuted(track.track, !track.track.muted)"
                      @keydown.enter.prevent.stop="setTrackMuted(track.track, !track.track.muted)" />
                    <el-button
                      v-if="!trackOverflowMode && (track.track.kind === 'video' || track.track.kind === 'audio')"
                      text
                      size="small"
                      class="trackToggle"
                      :class="{ soloed: track.track.solo }"
                      :icon="IconHeadphones"
                      :disabled="!canWrite"
                      :title="trackToggleLabel(track.track, 'solo', index)"
                      :aria-label="trackToggleLabel(track.track, 'solo', index)"
                      :aria-pressed="track.track.solo ? 'true' : 'false'"
                      :data-track-solo="track.track.solo ? 'true' : 'false'"
                      @click.stop="setTrackSolo(track.track, !track.track.solo)"
                      @keydown.space.prevent.stop="setTrackSolo(track.track, !track.track.solo)"
                      @keydown.enter.prevent.stop="setTrackSolo(track.track, !track.track.solo)" />
                    <el-button
                      text
                      size="small"
                      class="trackToggle"
                      :icon="track.track.locked ? IconLock : IconLockOpen"
                      :disabled="!canWrite"
                      :title="trackToggleLabel(track.track, 'locked', index)"
                      :aria-label="trackToggleLabel(track.track, 'locked', index)"
                      :aria-pressed="track.track.locked ? 'true' : 'false'"
                      :data-track-locked="track.track.locked ? 'true' : 'false'"
                      @click.stop="setTrackLockedUI(track.track, !track.track.locked)"
                      @keydown.space.prevent.stop="setTrackLockedUI(track.track, !track.track.locked)"
                      @keydown.enter.prevent.stop="setTrackLockedUI(track.track, !track.track.locked)" />
                  </span>
                </div>
                <div class="trackControls">
                  <template v-if="trackNumericInlineMode">
                    <label class="trackControl" :style="{ paddingLeft: `${trackNumericEdgeInsetPx}px`, paddingRight: `${trackNumericEdgeInsetPx}px` }" data-track-volume :title="`轨道音量 ${trackVolumePercent(track.track)}%，100% 为原始音量`">
                      <icon-volume :size="12" aria-hidden="true" />
                      <el-input-number
                        :model-value="trackVolumePercent(track.track)"
                        :min="0"
                        :max="Math.max(200, trackVolumePercent(track.track))"
                        :step="5"
                        :precision="0"
                        :controls="false"
                        size="small"
                        :disabled="!canWrite"
                        :aria-label="`轨道音量 ${trackVolumePercent(track.track)}%`"
                        :style="{ width: `${trackNumericInputWidth}px` }"
                        data-track-value-input="volume"
                        @change="value => setTrackVolume(track.track, value)" />
                      <span class="trackPercent">%</span>
                    </label>
                    <label class="trackControl" :style="{ paddingLeft: `${trackNumericEdgeInsetPx}px`, paddingRight: `${trackNumericEdgeInsetPx}px` }" data-track-opacity :title="`轨道不透明度 ${trackOpacityPercent(track.track)}%`">
                      <icon-contrast :size="12" aria-hidden="true" />
                      <el-input-number
                        :model-value="trackOpacityPercent(track.track)"
                        :min="0"
                        :max="100"
                        :step="5"
                        :precision="0"
                        :controls="false"
                        size="small"
                        :disabled="!canWrite"
                        :aria-label="`轨道不透明度 ${trackOpacityPercent(track.track)}%`"
                        :style="{ width: `${trackNumericInputWidth}px` }"
                        data-track-value-input="opacity"
                        @change="value => setTrackOpacity(track.track, value)" />
                      <span class="trackPercent">%</span>
                    </label>
                  </template>
                  <el-button
                    text
                    size="small"
                    class="trackMore"
                    :icon="IconChevronDown"
                    :disabled="!canWrite"
                    :ref="(element: any) => setTrackMoreRef(track.track.id, element)"
                    title="更多轨道操作"
                    :aria-label="`更多轨道操作：${track.track.name || `轨道 ${index + 1}`}`"
                    aria-haspopup="menu"
                    :aria-expanded="trackMenuTrackId === track.track.id"
                    data-track-more
                    :data-track-more-id="track.track.id"
                    @click.stop="toggleTrackMenu(track.track.id)">更多</el-button>
                </div>
                <teleport to="body">
                  <div
                    v-if="trackMenuTrackId === track.track.id"
                    :ref="setTrackMenuElement"
                    class="trackMoreMenu"
                    role="menu"
                    :aria-label="`轨道更多操作：${track.track.name || `轨道 ${index + 1}`}`"
                    :style="{ left: `${trackMenuPosition.left}px`, top: `${trackMenuPosition.top}px` }"
                    data-track-more-menu
                    :data-track-more-for="track.track.id"
                    @pointerdown.stop
                    @click.stop
                    @keydown.esc.stop.prevent="closeTrackMenu(true)"
                    @focusout="onTrackMenuFocusOut">
                    <div class="trackMoreTitle">{{ track.track.name || `轨道 ${index + 1}` }}</div>
                    <el-button
                      v-if="trackOverflowMode"
                      text
                      size="small"
                      class="trackMenuAction"
                      :icon="track.track.hidden ? IconEyeOff : IconEye"
                      :disabled="!canWrite"
                      :aria-label="trackToggleLabel(track.track, 'hidden', index)"
                      :aria-pressed="track.track.hidden ? 'true' : 'false'"
                      :data-track-hidden="track.track.hidden ? 'true' : 'false'"
                      @click.stop="setTrackHidden(track.track, !track.track.hidden)"
                      @keydown.space.prevent.stop="setTrackHidden(track.track, !track.track.hidden)"
                      @keydown.enter.prevent.stop="setTrackHidden(track.track, !track.track.hidden)">{{ track.track.hidden ? "显示轨道" : "隐藏轨道" }}</el-button>
                    <el-button
                      v-if="trackOverflowMode && (track.track.kind === 'video' || track.track.kind === 'audio')"
                      text
                      size="small"
                      class="trackMenuAction"
                      :class="{ soloed: track.track.solo }"
                      :icon="IconHeadphones"
                      :disabled="!canWrite"
                      :aria-label="trackToggleLabel(track.track, 'solo', index)"
                      :aria-pressed="track.track.solo ? 'true' : 'false'"
                      :data-track-solo="track.track.solo ? 'true' : 'false'"
                      @click.stop="setTrackSolo(track.track, !track.track.solo)"
                      @keydown.space.prevent.stop="setTrackSolo(track.track, !track.track.solo)"
                      @keydown.enter.prevent.stop="setTrackSolo(track.track, !track.track.solo)">{{ track.track.solo ? "取消独奏" : "独奏轨道" }}</el-button>
                    <el-button
                      text
                      size="small"
                      class="trackMenuAction"
                      :icon="IconPencil"
                      :disabled="!canWrite"
                      data-track-rename
                      @click.stop="trackMenuRename(track.track)">重命名轨道</el-button>
                    <el-button
                      text
                      size="small"
                      class="trackMenuAction"
                      :icon="IconChevronUp"
                      :disabled="!canWrite || track.track.locked || index === 0"
                      data-track-move-up
                      @click.stop="trackMenuMove(track.track, -1)">上移轨道</el-button>
                    <el-button
                      text
                      size="small"
                      class="trackMenuAction"
                      :icon="IconChevronDown"
                      :disabled="!canWrite || track.track.locked || index === layout.tracks.length - 1"
                      data-track-move-down
                      @click.stop="trackMenuMove(track.track, 1)">下移轨道</el-button>
                    <el-button
                      text
                      size="small"
                      class="trackMenuAction"
                      :icon="IconTrash"
                      :disabled="!canWrite || track.track.locked"
                      data-track-remove
                      @click.stop="trackMenuRemove(track.track)">删除轨道</el-button>
                    <template v-if="trackOverflowMode">
                      <label class="trackMenuField" data-track-volume :title="`轨道音量 ${trackVolumePercent(track.track)}%，100% 为原始音量`">
                        <icon-volume :size="12" aria-hidden="true" />
                        <span>音量</span>
                        <el-input-number
                          :model-value="trackVolumePercent(track.track)"
                          :min="0"
                          :max="Math.max(200, trackVolumePercent(track.track))"
                          :step="5"
                          :precision="0"
                          :controls="false"
                          size="small"
                          :disabled="!canWrite"
                          :aria-label="`轨道音量 ${trackVolumePercent(track.track)}%`"
                          :style="{ width: `${trackNumericInputWidth}px` }"
                          data-track-value-input="volume"
                          @change="value => setTrackVolume(track.track, value)" />
                        <span class="trackPercent">%</span>
                      </label>
                      <label class="trackMenuField" data-track-opacity :title="`轨道不透明度 ${trackOpacityPercent(track.track)}%`">
                        <icon-contrast :size="12" aria-hidden="true" />
                        <span>不透明度</span>
                        <el-input-number
                          :model-value="trackOpacityPercent(track.track)"
                          :min="0"
                          :max="100"
                          :step="5"
                          :precision="0"
                          :controls="false"
                          size="small"
                          :disabled="!canWrite"
                          :aria-label="`轨道不透明度 ${trackOpacityPercent(track.track)}%`"
                          :style="{ width: `${trackNumericInputWidth}px` }"
                          data-track-value-input="opacity"
                          @change="value => setTrackOpacity(track.track, value)" />
                        <span class="trackPercent">%</span>
                      </label>
                    </template>
                  </div>
                </teleport>
              </div>
            </div>
            <div ref="trackCanvasRef" class="trackCanvas" :style="trackCanvasStyle">
              <div
                ref="rulerRef"
                class="timelineRuler"
                data-timeline-ruler
                @pointerdown.prevent="startPlayheadScrub"
                @pointermove="movePlayheadScrub"
                @pointerup="endPlayheadScrub"
                @pointercancel="endPlayheadScrub"
                @lostpointercapture="endPlayheadScrub">
                <span v-for="mark in layout.ruler" :key="mark.leftPx" class="rulerMark" :style="{ left: `${mark.leftPx}px` }" :data-ruler-text="mark.label">
                  <span class="rulerTick" />
                  <!-- ACT: 标签右边缘会超出标尺时只隐藏文字，保留刻度与播放头读数，避免末端半个时间码。 -->
                  <span
                    class="rulerLabel"
                    :class="{ rulerLabelHidden: hiddenRulerLabels.has(mark.leftPx) }"
                    :aria-hidden="hiddenRulerLabels.has(mark.leftPx) ? 'true' : undefined"
                    :data-ruler-label="mark.leftPx">{{ mark.label }}</span>
                </span>
                <span
                  v-for="marker in timeline.markers ?? []"
                  :key="marker.id"
                  class="rulerMarker"
                  :title="markerTitle(marker)"
                  :style="{ left: `${markerLeftPx(marker)}px`, ...(marker.color ? { '--marker-color': marker.color } : {}) }"
                  :data-timeline-marker="marker.id"
                  role="button"
                  tabindex="0"
                  :aria-label="markerTitle(marker)"
                  @pointerdown.stop
                  @click.stop="seekToMarker(marker)"
                  @keydown.enter.stop.prevent="seekToMarker(marker)"
                  @keydown.delete.stop.prevent="removeMarkerUI(marker)"
                  @keydown.backspace.stop.prevent="removeMarkerUI(marker)"
                  @contextmenu.stop.prevent="removeMarkerUI(marker)">
                  <span class="rulerMarkerPin" aria-hidden="true" />
                  <span v-if="marker.label" class="rulerMarkerLabel">{{ marker.label }}</span>
                </span>
              </div>
              <div
                v-for="track in layout.tracks"
                :key="track.track.id"
                class="trackRow"
                :class="{ dropTarget: (dragState?.mode === 'move' && dragState?.previewTrackId === track.track.id) || assetDropPreview?.trackId === track.track.id, agentHighlight: agentHighlightTrackIds.has(track.track.id) }"
                :data-track-id="track.track.id"
                :data-track-kind="track.track.kind"
                :data-agent-highlight="agentHighlightTrackIds.has(track.track.id) ? 'true' : undefined"
                @dragover.stop="onRowDragOver($event, track.track)"
                @drop.stop="onRowDrop($event, track.track)">
                <div
                  class="trackLane"
                  @pointerdown.prevent="startPlayheadScrub"
                  @pointermove="movePlayheadScrub"
                  @pointerup="endPlayheadScrub"
                  @pointercancel="endPlayheadScrub"
                  @lostpointercapture="endPlayheadScrub">
                  <div
                    v-for="item in track.clips"
                    :key="item.clip.id"
                    class="clip"
                    :class="[track.track.kind, effectDropClass(track.track.id, item.clip), {
                      disabled: item.clip.enabled === false,
                      hidden: track.track.hidden,
                      selected: selectedClipIds.includes(item.clip.id),
                      locked: track.track.locked,
                      dragging: dragState?.clipId === item.clip.id,
                      invalid: dragState?.clipId === item.clip.id && !!(dragState.lastError || dragState.previewError),
                      shifted: shiftedClipIds.has(item.clip.id),
                      agentHighlight: agentHighlightClipIds.has(item.clip.id),
                      missing: clipStatus(item.clip.id) === 'missing',
                      stale: clipStatus(item.clip.id) === 'stale',
                      foreign: isForeignClip(item.clip),
                    }]"
                    :style="clipStyle(item, track.track.id)"
                    :data-clip-id="item.clip.id"
                    :tabindex="clipTabIndex(item.clip.id)"
                    :data-clip-narrow="clipNarrow(item.clip) ? 'true' : undefined"
                    :data-start-tick="item.clip.start.ticks"
                    :data-duration-tick="item.clip.duration.ticks"
                    :data-trim-in="item.clip.trimIn.ticks"
                    :data-trim-out="item.clip.trimOut.ticks"
                    :title="clipTitle(item)"
                    :aria-label="clipTitle(item)"
                    @pointerdown.stop.prevent="onClipPointerDown($event, track.track.id, item.clip)"
                    @keydown.stop="onClipKeydown($event, item.clip)"
                    @focus="focusedClipId = item.clip.id"
                    @dblclick.stop.prevent="openClipInspector(item.clip.id)"
                    @contextmenu.stop.prevent="openClipMenu($event, item.clip.id)"
                    @dragover="onEffectDragOver($event, item.clip, track.track)"
                    @dragleave="onEffectDragLeave($event, item.clip)"
                    @drop="onEffectDrop($event, item.clip, track.track)">
                    <timelineWaveform
                      v-if="track.track.kind === 'audio' && item.clip.assetRef.path"
                      class="clipWaveform"
                      :directory="directory"
                      :path="item.clip.assetRef.path"
                      :duration-seconds="seconds(item.clip.duration.ticks)"
                      :px-per-second="pxPerSecond"
                      :trim-in-seconds="seconds(item.clip.trimIn.ticks)"
                      fit-width
                      color="audio" />
                    <span class="clipName"><component v-if="item.clip.assetRef.kind === 'image'" :is="assetIcon(item.clip.assetRef.kind)" class="clipKindIcon" :size="12" aria-hidden="true" />{{ clipName(item.clip) }}</span>
                    <span class="clipTime">{{ clipTimeLabel(item) }}</span>
                    <span
                      v-for="badge in clipBadges(item.clip).visible"
                      :key="badge.kind"
                      class="clipBadge"
                      :class="badge.kind"
                      :data-clip-badge="badge.kind"
                      :title="badge.label">{{ badge.short }}</span>
                    <!-- ACT: 后移/新版/无效各有独立图标与可访问名，不只靠描边颜色区分。 -->
                    <span
                      v-if="clipStateOf(item.clip.id)"
                      class="clipStateMark"
                      :data-state="clipStateOf(item.clip.id)!['data-state']"
                      :aria-label="clipStateOf(item.clip.id)!['aria-label']"
                      :title="clipStateOf(item.clip.id)!['aria-label']"
                      role="img">
                      <component :is="clipStateOf(item.clip.id)!.icon" :size="12" aria-hidden="true" />
                    </span>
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
                  <span
                    v-if="dragInsertAt(track.track.id) !== undefined"
                    class="insertLine"
                    :style="{ left: `${pxAt(dragInsertAt(track.track.id)!)}px` }"
                    aria-hidden="true" />
                  <div
                    v-if="assetDropPreview?.trackId === track.track.id"
                    class="clipGhost"
                    :class="{ invalid: !!assetDropPreview?.error }"
                    :style="assetDropGhostStyle()"
                    aria-hidden="true">
                    {{ assetDropPreview?.label }}
                  </div>
                </div>
              </div>
              <div v-if="assetDropPreview?.createsTrack" class="trackRow dropTarget newTrackPreview" data-drop-new-track aria-hidden="true">
                <div class="trackLane">
                  <div class="clipGhost" :style="assetDropGhostStyle()">{{ assetDropPreview?.label }}</div>
                </div>
              </div>
              <div v-if="dragState?.createTrackKind" class="trackRow dropTarget newTrackPreview" data-drop-new-track aria-hidden="true">
                <div class="trackLane">
                  <div class="clipGhost" :style="dragGhostStyle()">{{ dragGhostLabel() }}</div>
                </div>
              </div>
              <div
                v-if="agentViewRangeStyle"
                class="agentRangeHighlight"
                :style="agentViewRangeStyle"
                data-timeline-agent-range
                aria-hidden="true" />
              <div class="playhead" :style="{ left: `${playheadLeftPx}px` }" data-timeline-playhead aria-hidden="true">
                <span class="playheadHandle" />
              </div>
              <div v-if="snapGuideLeftPx !== undefined" class="snapGuide" :style="{ left: `${snapGuideLeftPx}px` }" data-timeline-snap-guide aria-hidden="true" />
            </div>
          </div>
        </div>

        <aside v-if="selectedClip && inspectorOpen" class="clipInspector" :class="{ inspectorDrawer: panelLayout.inspectorDrawer }" data-timeline-inspector :data-clip-id="selectedClip?.id">
          <header class="inspectorHeader">
            <span class="inspectorTitle">片段检查器</span>
            <el-tag v-if="selectedClip" size="small" effect="plain" :type="inspectorStatusType" data-inspector-status>{{ inspectorStatusLabel }}</el-tag>
            <el-button v-if="selectedClip" text size="small" :icon="IconTrash" :disabled="!canWrite" data-inspector-delete title="删除所选片段" @click="deleteSelected" />
            <el-button text size="small" :icon="IconX" data-inspector-close aria-label="关闭片段检查器" title="关闭片段检查器" @click="inspectorOpen = false" />
          </header>

          <div class="inspectorBody">
            <section class="inspectorSection">
              <h3>基本</h3>
              <label class="inspectorField wide">
                <span>名称</span>
                <el-input :model-value="selectedClip.name ?? ''" size="small" :disabled="!canWrite" data-inspector-name placeholder="留空则使用资产 ID" @change="setClipName" />
              </label>
              <div class="inspectorField wide">
                <span>启用</span>
                <el-switch :model-value="selectedClip.enabled !== false" size="small" :disabled="!canWrite" data-inspector-enabled @change="setClipEnabled" />
              </div>
            </section>

            <subtitlePanel
              v-if="selectedClip.assetRef.kind === 'text'"
              data-inspector-subtitle
              :timeline="timeline"
              :selected-clip-id="selectedClip.id"
              :playhead-ticks="playheadTicks"
              :can-edit="canWrite"
              @update-text="onSubtitleText"
              @split-at="onSubtitleSplit"
              @merge="onSubtitleMerge"
              @focus="onSubtitleFocus" />

            <section class="inspectorSection">
              <h3>资产</h3>
              <dl class="assetFacts">
                <div><dt>assetRef</dt><dd :title="selectedClip.assetRef.assetId" data-inspector-asset-id>{{ selectedClip.assetRef.assetId }}</dd></div>
                <div><dt>类型</dt><dd>{{ assetKindLabel(selectedClip.assetRef.kind) }}</dd></div>
                <div v-if="selectedClip.assetRef.kind === 'timeline'" data-inspector-nested><dt>嵌套序列</dt><dd :title="selectedClip.assetRef.canvasPath">{{ selectedClip.assetRef.timelineName || selectedClip.name || "未命名序列" }} / {{ selectedClip.assetRef.canvasPath }}</dd></div>
                <div v-if="selectedClip.assetRef.path"><dt>路径</dt><dd :title="selectedClip.assetRef.path" data-inspector-asset-path>{{ selectedClip.assetRef.path }}</dd></div>
                <div v-if="selectedClip.assetRef.canvasPath && selectedClip.assetRef.kind !== 'timeline'"><dt>画布</dt><dd :title="selectedClip.assetRef.canvasPath">{{ selectedClip.assetRef.canvasPath }}</dd></div>
                <div v-if="selectedClip && isForeignClip(selectedClip)" class="foreignFact"><dt>归属</dt><dd>其他画布，默认不参与预览和导出</dd></div>
                <div v-if="selectedClip.assetRef.nodeId"><dt>节点</dt><dd :title="selectedClip.assetRef.nodeId">{{ selectedClip.assetRef.nodeId }}</dd></div>
                <div v-if="selectedClip.assetRef.sourceDuration"><dt>源时长</dt><dd>{{ formatSeconds(selectedClip.assetRef.sourceDuration.ticks / timeline.timebase) }}</dd></div>
              </dl>
              <div class="assetStatus" :class="inspectorStatus" data-inspector-asset-status>
                <component :is="inspectorStatusIcon" :size="13" aria-hidden="true" />
                <span>{{ selectedClipState?.message || "资产可用" }}</span>
              </div>
              <p v-if="selectedClip.assetRef.kind === 'timeline'" class="inspectorHint" data-inspector-nested-hint>嵌套片段使用自身 trimIn/trimOut/speed/timeMap 映射；效果请进入内部添加。</p>
            </section>

            <section class="inspectorSection">
              <h3>时间</h3>
              <div class="inspectorGrid">
                <label class="inspectorField">
                  <span>开始（秒）</span>
                  <el-input-number :model-value="seconds(selectedClip.start.ticks)" :min="0" :step="frameSeconds" :precision="3" :controls="false" size="small" :disabled="!canWrite || selectedClipHasTimeMap" :title="selectedClipHasTimeMap ? '速度曲线片段不能改起点；请先清除速度曲线' : undefined" data-inspector-start @change="setClipStart" />
                </label>
                <label class="inspectorField">
                  <span>入点（秒）</span>
                  <el-input-number :model-value="seconds(selectedClip.trimIn.ticks)" :min="0" :step="frameSeconds" :precision="3" :controls="false" size="small" :disabled="!canWrite || selectedClipHasTimeMap" :title="selectedClipHasTimeMap ? '速度曲线片段不能改入点；请先清除速度曲线' : undefined" data-inspector-trim-in @change="setClipTrimIn" />
                </label>
                <label class="inspectorField">
                  <span>出点（秒）</span>
                  <el-input-number :model-value="seconds(selectedClip.trimOut.ticks)" :min="frameSeconds" :step="frameSeconds" :precision="3" :controls="false" size="small" :disabled="!canWrite || selectedClipHasTimeMap" :title="selectedClipHasTimeMap ? '速度曲线片段不能改出点；请先清除速度曲线' : undefined" data-inspector-trim-out @change="setClipTrimOut" />
                </label>
                <label v-if="selectedClip.assetRef.kind !== 'text'" class="inspectorField">
                  <span>速度（×）</span>
                  <el-input-number
                    :model-value="clipSpeedValue"
                    :min="minClipSpeed"
                    :max="maxClipSpeed"
                    :step="0.25"
                    :precision="2"
                    :controls="false"
                    size="small"
                    :disabled="!canWrite || selectedTrack?.locked || selectedClipHasTimeMap"
                    :title="selectedClipHasTimeMap ? '速度曲线片段不能改恒定速度；请先清除曲线' : selectedTrack?.locked ? '轨道已锁定，先解锁再修改速度' : '播放速度；文字/字幕片段不支持变速'"
                    data-inspector-speed
                    @change="setClipSpeed" />
                </label>
                <div v-if="selectedClip.assetRef.kind !== 'text'" class="inspectorField">
                  <span>倒放</span>
                  <el-switch
                    :model-value="selectedClip.reverse === true"
                    size="small"
                    :disabled="!canWrite || selectedClip.freeze === true || selectedClipHasTimeMap"
                    :title="selectedClipHasTimeMap ? '速度曲线片段不能倒放；请先清除曲线' : selectedClip.freeze === true ? '定格片段不能再倒放；先关闭定格' : '整段源窗口倒放播放'"
                    data-inspector-reverse
                    @change="value => setClipReverse(value === true)" />
                </div>
                <div v-if="selectedClip.assetRef.kind !== 'text' && selectedClip.assetRef.kind !== 'timeline'" class="inspectorField">
                  <span>定格</span>
                  <el-switch
                    :model-value="selectedClip.freeze === true"
                    size="small"
                    :disabled="!canWrite || selectedClip.reverse === true || clipSpeedValue !== 1 || selectedClipHasTimeMap"
                    :title="selectedClipHasTimeMap ? '速度曲线片段不能定格；请先清除曲线' : selectedClip.reverse === true ? '倒放片段不能定格；先关闭倒放' : clipSpeedValue !== 1 ? '定格只支持 1 倍速；先把速度改回 1' : '画面停在入点那一帧，声音按原窗口播放'"
                    data-inspector-freeze
                    @change="value => setClipFreeze(value === true)" />
                </div>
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
              <p v-if="selectedClipHasTimeMap" class="inspectorHint" data-inspector-timemap-lock>该片段使用速度曲线：开始、入出点、恒定速度、倒放与定格暂不可改，切分也会被拒绝；请先在「速度曲线」里清除曲线。</p>
              <div class="trimOrigin" data-inspector-trim-origin>
                <span>{{ selectedTrimOriginLabel }}</span>
                <el-button v-if="selectedTrimOrigin === 'default'" size="small" plain :disabled="!canWrite" data-inspector-restore-duration @click="restoreSelectedNaturalDuration">恢复完整片长</el-button>
              </div>
            </section>

            <details v-if="showTimeMapSection" class="inspectorDetails" data-inspector-timemap open>
              <summary>速度曲线</summary>
              <timeMapEditor :timeline="timeline" :clip-id="selectedClip.id" :can-edit="canWrite" @command="onTimeMapCommand" />
            </details>

            <section v-if="selectedClip.assetRef.kind !== 'audio' && selectedClip.assetRef.kind !== 'timeline'" class="inspectorSection">
              <h3>变换</h3>
              <div class="inspectorGrid">
                <label class="inspectorField">
                  <span>X</span>
                  <el-input-number :model-value="selectedClip.transform?.position?.x ?? 0.5" :step="0.01" :precision="3" :controls="false" size="small" :disabled="!canWrite" data-inspector-pos-x @change="value => setTransformPoint('position', 'x', value)" />
                </label>
                <label class="inspectorField">
                  <span>Y</span>
                  <el-input-number :model-value="selectedClip.transform?.position?.y ?? 0.5" :step="0.01" :precision="3" :controls="false" size="small" :disabled="!canWrite" data-inspector-pos-y @change="value => setTransformPoint('position', 'y', value)" />
                </label>
                <label class="inspectorField">
                  <span>缩放 X</span>
                  <el-input-number :model-value="selectedClip.transform?.scale?.x ?? 1" :min="0" :step="0.01" :precision="3" :controls="false" size="small" :disabled="!canWrite" data-inspector-scale-x @change="value => setTransformPoint('scale', 'x', value)" />
                </label>
                <label class="inspectorField">
                  <span>缩放 Y</span>
                  <el-input-number :model-value="selectedClip.transform?.scale?.y ?? 1" :min="0" :step="0.01" :precision="3" :controls="false" size="small" :disabled="!canWrite" data-inspector-scale-y @change="value => setTransformPoint('scale', 'y', value)" />
                </label>
                <label class="inspectorField">
                  <span>旋转</span>
                  <el-input-number :model-value="selectedClip.transform?.rotation ?? 0" :step="1" :precision="1" :controls="false" size="small" :disabled="!canWrite" data-inspector-rotation @change="setTransformRotation" />
                </label>
                <label class="inspectorField">
                  <span>不透明度</span>
                  <el-input-number :model-value="selectedClip.transform?.opacity ?? 1" :min="0" :max="1" :step="0.01" :precision="2" :controls="false" size="small" :disabled="!canWrite" data-inspector-opacity @change="setTransformOpacity" />
                </label>
              </div>
              <el-slider class="inspectorSlider" :model-value="selectedClip.transform?.opacity ?? 1" :min="0" :max="1" :step="0.01" :show-tooltip="false" :disabled="!canWrite" data-inspector-opacity-slider @input="setTransformOpacity" />
            </section>

            <section v-if="selectedClipSupportsEffects" class="inspectorSection" data-inspector-effects>
              <h3>效果</h3>
              <p v-if="!selectedClipEffectRows.length" class="inspectorHint" data-inspector-effects-empty>在左侧「效果」标签点击卡片，把效果应用到该片段。</p>
              <p v-if="selectedClipEffectRows.length && !effectEditable" class="inspectorHint" data-inspector-effects-readonly>{{ effectReadonlyReason }}</p>
              <ul v-if="selectedClipEffectRows.length" class="effectList">
                <li v-for="(row, rowIndex) in selectedClipEffectRows" :key="row.instance.id" class="effectRow" :data-effect-instance="row.instance.id">
                  <div class="effectRowHead">
                    <span class="effectRowName">{{ row.def?.name ?? row.instance.effectId }}</span>
                    <span v-if="row.def" class="effectRowMeta">{{ row.def.category }}</span>
                    <span v-else class="effectRowMeta">未知效果</span>
                    <span v-if="row.def?.previewNote" class="effectRowExportOnly" :title="row.def.previewNote" data-effect-export-only>导出生效</span>
                    <span class="effectRowSpacer" />
                    <el-button text size="small" :icon="IconChevronUp" :disabled="!effectEditable || rowIndex === 0" aria-label="上移效果" title="上移：更早应用" data-effect-move-up @click="moveEffect(row, rowIndex, -1)" />
                    <el-button text size="small" :icon="IconChevronDown" :disabled="!effectEditable || rowIndex === selectedClipEffectRows.length - 1" aria-label="下移效果" title="下移：更晚应用" data-effect-move-down @click="moveEffect(row, rowIndex, 1)" />
                    <el-switch :model-value="row.instance.enabled !== false" size="small" :disabled="!effectEditable" :aria-label="`启用 ${row.def?.name ?? '效果'}`" data-effect-enabled @change="value => setEffectEnabled(row, value)" />
                    <el-button text size="small" :icon="IconTrash" :disabled="!effectEditable" aria-label="删除该效果" title="删除该效果" data-effect-remove @click="removeEffect(row)" />
                  </div>
                  <div v-if="row.def?.params.length" class="inspectorGrid">
                    <label v-for="param in row.def.params" :key="param.key" class="inspectorField" :data-effect-param-row="param.key">
                      <span>{{ param.label }}</span>
                      <el-input-number
                        v-if="param.kind === 'number'"
                        :model-value="effectNumberValue(row, param)"
                        :min="param.min"
                        :max="param.max"
                        :step="param.step ?? 1"
                        :precision="effectParamPrecision(param)"
                        :controls="false"
                        size="small"
                        :disabled="!effectEditable"
                        :data-effect-param="param.key"
                        @change="value => setEffectParam(row, param, value)" />
                      <el-select
                        v-else-if="param.kind === 'select'"
                        :model-value="effectSelectValue(row, param)"
                        size="small"
                        :disabled="!effectEditable"
                        :data-effect-param="param.key"
                        @change="value => setEffectParam(row, param, value)">
                        <el-option v-for="option in param.options ?? []" :key="option.value" :label="option.label" :value="option.value" />
                      </el-select>
                      <el-input
                        v-else-if="isFileEffectParam(param)"
                        :model-value="effectFileInputValue(effectFileDrafts, row, param)"
                        size="small"
                        :disabled="!effectEditable"
                        :placeholder="effectFileParamPlaceholder"
                        :maxlength="param.maxLength"
                        :data-effect-param="param.key"
                        @change="value => onEffectFileInput(row, param, value)" />
                      <el-switch
                        v-else
                        :model-value="effectBooleanValue(row, param)"
                        size="small"
                        :disabled="!effectEditable"
                        :data-effect-param="param.key"
                        @change="value => setEffectParam(row, param, value)" />
                      <span
                        v-if="isFileEffectParam(param) && effectFileParamNoticeText(effectFileInputValue(effectFileDrafts, row, param))"
                        class="inspectorParamNotice"
                        :data-effect-param-warning="param.key">
                        {{ effectFileParamNoticeText(effectFileInputValue(effectFileDrafts, row, param)) }}
                      </span>
                    </label>
                  </div>
                </li>
              </ul>
            </section>

            <details v-if="selectedClip.assetRef.kind !== 'timeline'" class="inspectorDetails" data-inspector-keyframes open>
              <summary>关键帧 / 动画</summary>
              <keyframePanel
                :timeline="timeline"
                :clip-id="selectedClip.id"
                :playhead-ticks="playheadTicks"
                :can-edit="canWrite"
                @command="onKeyframeCommand"
                @seek="onKeyframeSeek" />
            </details>

            <section class="inspectorSection">
              <h3>音频</h3>
              <div class="inspectorGrid">
                <label class="inspectorField">
                  <span>音量</span>
                  <el-input-number :model-value="selectedClip.volume ?? 1" :min="0" :max="2" :step="0.05" :precision="2" :controls="false" size="small" :disabled="!canWrite" data-inspector-volume @change="setClipVolume" />
                </label>
              </div>
              <el-slider class="inspectorSlider" :model-value="selectedClip.volume ?? 1" :min="0" :max="2" :step="0.05" :show-tooltip="false" :disabled="!canWrite" data-inspector-volume-slider @input="setClipVolume" />
              <template v-if="selectedClipHasAudio">
                <div class="inspectorGrid">
                  <label class="inspectorField">
                    <span>淡入（秒）</span>
                    <el-input-number :model-value="audioFadeDisplay('in')" :min="0" :max="seconds(selectedClip.duration.ticks)" :step="frameSeconds" :precision="3" :controls="false" size="small" :disabled="!canWrite" data-inspector-audio-fade-in @change="value => setClipAudioFade('in', value)" />
                  </label>
                  <label class="inspectorField">
                    <span>淡出（秒）</span>
                    <el-input-number :model-value="audioFadeDisplay('out')" :min="0" :max="seconds(selectedClip.duration.ticks)" :step="frameSeconds" :precision="3" :controls="false" size="small" :disabled="!canWrite" data-inspector-audio-fade-out @change="value => setClipAudioFade('out', value)" />
                  </label>
                </div>
                <p class="inspectorHint">
                  未设置时沿用画面转场的淡入淡出；设为 0 可单独关闭音频淡变。
                  <el-button v-if="selectedClip.audioFade" link size="small" :disabled="!canWrite" data-inspector-audio-fade-reset @click="resetClipAudioFade">跟随转场</el-button>
                </p>
              </template>
              <el-alert v-if="selectedClipMayClip" title="音量超过 1，可能削波；导出会限制峰值。" type="warning" :closable="false" showIcon />
            </section>

            <section class="inspectorSection" data-timeline-subtitle-style>
              <h3>字幕默认样式</h3>
              <p class="inspectorHint">作用于没有逐条样式的文字片段；下边距为 0 时沿用各片段自身的画面位置。</p>
              <div class="inspectorGrid">
                <label class="inspectorField">
                  <span>字号</span>
                  <el-input-number :model-value="subtitleStyle.fontSizePx" :min="8" :max="200" :step="1" :controls="false" size="small" :disabled="!canWrite" data-inspector-subtitle-font-size @change="$event => setSubtitleStyle('fontSizePx', $event)" />
                </label>
                <label class="inspectorField">
                  <span>下边距（px）</span>
                  <el-input-number :model-value="subtitleStyle.marginVPx" :min="0" :max="4096" :step="8" :controls="false" size="small" :disabled="!canWrite" data-inspector-subtitle-margin @change="$event => setSubtitleStyle('marginVPx', $event)" />
                </label>
                <label class="inspectorField">
                  <span>描边（px）</span>
                  <el-input-number :model-value="subtitleStyle.outlinePx" :min="0" :max="8" :step="1" :controls="false" size="small" :disabled="!canWrite" data-inspector-subtitle-outline @change="$event => setSubtitleStyle('outlinePx', $event)" />
                </label>
                <label class="inspectorField">
                  <span>对齐</span>
                  <el-select :model-value="subtitleStyle.alignment" size="small" :disabled="!canWrite" data-inspector-subtitle-alignment @change="value => setSubtitleStyle('alignment', value)">
                    <el-option label="左" value="left" />
                    <el-option label="居中" value="center" />
                    <el-option label="右" value="right" />
                  </el-select>
                </label>
                <div class="inspectorField">
                  <span>加粗</span>
                  <el-switch :model-value="subtitleStyle.bold" size="small" :disabled="!canWrite" data-inspector-subtitle-bold @change="value => setSubtitleStyle('bold', value === true)" />
                </div>
                <label class="inspectorField wide">
                  <span>双语副行</span>
                  <el-input :model-value="subtitleStyle.secondaryLine ?? ''" size="small" :disabled="!canWrite" data-inspector-subtitle-secondary placeholder="留空则不显示" @change="value => setSubtitleStyle('secondaryLine', value.trim() ? value : '')" />
                </label>
              </div>
            </section>

            <section v-if="!selectedClipIsText && selectedClip.assetRef.kind !== 'timeline'" class="inspectorSection" data-inspector-seams>
              <h3>接缝转场</h3>
              <p v-if="!selectedSeamRows.length && !selectedSeamNext" class="inspectorHint">与下一段严格相邻时，可在这里添加 A/B 接缝转场；转场只影响接缝窗口内的合成，不改片段时长与位置。</p>
              <ul v-if="selectedSeamRows.length" class="effectList">
                <li v-for="seam in selectedSeamRows" :key="seam.id" class="effectRow" :data-seam-id="seam.id">
                  <div class="effectRowHead">
                    <span class="effectRowName">{{ seamKindLabel(seam.kind) }}</span>
                    <span class="effectRowMeta">{{ seamAlignmentLabel(seam.alignment) }} · {{ seconds(seam.duration.ticks).toFixed(2) }}s</span>
                    <span class="effectRowSpacer" />
                    <el-button text size="small" :icon="IconTrash" :disabled="!canWrite" aria-label="删除接缝转场" data-seam-remove @click="removeSeam(seam)" />
                  </div>
                  <div class="inspectorGrid">
                    <label class="inspectorField">
                      <span>类型</span>
                      <el-select :model-value="seam.kind" size="small" :disabled="!canWrite" data-seam-kind @change="value => setSeamField(seam, 'kind', value)">
                        <el-option label="交叉溶解" value="crossDissolve" />
                        <el-option label="擦除" value="wipe" />
                        <el-option label="滑动" value="slide" />
                      </el-select>
                    </label>
                    <label class="inspectorField">
                      <span>时长（秒）</span>
                      <el-input-number :model-value="seconds(seam.duration.ticks)" :min="0.05" :max="Math.max(0.05, seconds(Math.min(seamLeftDuration(seam), seamRightDuration(seam))))" :step="frameSeconds" :precision="2" :controls="false" size="small" :disabled="!canWrite" data-seam-duration @change="value => setSeamDuration(seam, value)" />
                    </label>
                    <label class="inspectorField">
                      <span>窗口</span>
                      <el-select :model-value="seam.alignment ?? 'center'" size="small" :disabled="!canWrite" data-seam-alignment @change="value => setSeamField(seam, 'alignment', value)">
                        <el-option label="居中" value="center" />
                        <el-option label="从接缝开始" value="start" />
                        <el-option label="到接缝结束" value="end" />
                      </el-select>
                    </label>
                    <label v-if="seam.kind !== 'crossDissolve'" class="inspectorField">
                      <span>方向</span>
                      <el-select :model-value="seam.direction ?? 'left'" size="small" :disabled="!canWrite" data-seam-direction @change="value => setSeamField(seam, 'direction', value)">
                        <el-option label="向左" value="left" />
                        <el-option label="向右" value="right" />
                        <el-option label="向上" value="up" />
                        <el-option label="向下" value="down" />
                      </el-select>
                    </label>
                    <div class="inspectorField wide">
                      <span>缓动</span>
                      <easingEditor
                        :model-value="seam.easing ?? defaultSeamEasing(seam.kind)"
                        :disabled="!canWrite"
                        :data-seam-easing="seam.id"
                        @change="value => setSeamEasing(seam, value)" />
                    </div>
                  </div>
                </li>
              </ul>
              <div v-if="selectedSeamNext" class="cardActions">
                <el-button size="small" :disabled="!canWrite" data-seam-add @click="addSeamWithNext">与下一段添加交叉溶解</el-button>
              </div>
            </section>

            <section v-if="selectedMulticamGroup" class="inspectorSection" data-inspector-multicam>
              <h3>多机位</h3>
              <multicamPanel
                :timeline="timeline"
                :group-id="selectedMulticamGroup.id"
                :playhead-ticks="playheadTicks"
                :can-edit="canWrite"
                @command="onMulticamCommand" />
            </section>

            <section v-if="selectedClipIsText" class="inspectorSection" data-clip-subtitle-style>
              <div class="inspectorSectionHead">
                <h3>本条字幕样式</h3>
                <el-button v-if="selectedClipTextStyle" link size="small" :disabled="!canWrite" data-clip-subtitle-style-reset @click="resetClipTextStyle">跟随默认</el-button>
              </div>
              <p class="inspectorHint">只覆盖本片段；未设置的字段继续跟随默认样式。</p>
              <div class="inspectorGrid">
                <label class="inspectorField">
                  <span>字号</span>
                  <el-input-number :model-value="selectedClipTextStyleResolved.fontSizePx" :min="8" :max="200" :step="1" :controls="false" size="small" :disabled="!canWrite" data-clip-subtitle-font-size @change="$event => setClipTextStyle('fontSizePx', $event)" />
                </label>
                <label class="inspectorField">
                  <span>下边距（px）</span>
                  <el-input-number :model-value="selectedClipTextStyleResolved.marginVPx" :min="0" :max="4096" :step="8" :controls="false" size="small" :disabled="!canWrite" data-clip-subtitle-margin @change="$event => setClipTextStyle('marginVPx', $event)" />
                </label>
                <label class="inspectorField">
                  <span>描边（px）</span>
                  <el-input-number :model-value="selectedClipTextStyleResolved.outlinePx" :min="0" :max="8" :step="1" :controls="false" size="small" :disabled="!canWrite" data-clip-subtitle-outline @change="$event => setClipTextStyle('outlinePx', $event)" />
                </label>
                <label class="inspectorField">
                  <span>对齐</span>
                  <el-select :model-value="selectedClipTextStyleResolved.alignment" size="small" :disabled="!canWrite" data-clip-subtitle-alignment @change="value => setClipTextStyle('alignment', value)">
                    <el-option label="左" value="left" />
                    <el-option label="居中" value="center" />
                    <el-option label="右" value="right" />
                  </el-select>
                </label>
                <div class="inspectorField">
                  <span>加粗</span>
                  <el-switch :model-value="selectedClipTextStyleResolved.bold" size="small" :disabled="!canWrite" data-clip-subtitle-bold @change="value => setClipTextStyle('bold', value === true)" />
                </div>
                <label class="inspectorField wide">
                  <span>本条副行</span>
                  <el-input :model-value="selectedClipTextStyleResolved.secondaryLine ?? ''" size="small" :disabled="!canWrite" data-clip-subtitle-secondary placeholder="留空则跟随默认" @change="value => setClipTextStyle('secondaryLine', value)" />
                </label>
              </div>
            </section>

            <section v-if="selectedClip.assetRef.kind !== 'timeline'" class="inspectorSection">
              <h3>转场</h3>
              <div class="inspectorGrid">
                <label class="inspectorField wide">
                  <span>类型</span>
                  <el-select :model-value="selectedClip.transition?.kind ?? ''" size="small" :disabled="!canWrite" data-inspector-transition-kind @change="setTransitionKind">
                    <el-option label="无" value="" />
                    <el-option label="淡入淡出" value="fade" />
                    <el-option label="淡入黑场" value="dipToBlack" />
                    <el-option label="与下层叠化" value="crossfade" />
                    <el-option label="滑入" value="slide" />
                    <el-option label="擦除" value="wipe" />
                  </el-select>
                </label>
                <label v-if="selectedClip.transition" class="inspectorField">
                  <span>时长（秒）</span>
                  <el-input-number :model-value="seconds(selectedClip.transition.duration.ticks)" :min="frameSeconds" :max="seconds(selectedClip.duration.ticks)" :step="frameSeconds" :precision="3" :controls="false" size="small" :disabled="!canWrite" data-inspector-transition-duration @change="setTransitionDuration" />
                </label>
                <div v-if="selectedClip.transition" class="inspectorField wide">
                  <span>缓动</span>
                  <easingEditor
                    :model-value="selectedClip.transition.easing ?? defaultTransitionEasing(selectedClip.transition.kind)"
                    :disabled="!canWrite"
                    data-inspector-transition-easing
                    @change="setTransitionEasing" />
                </div>
                <label v-if="selectedClip.transition && (selectedClip.transition.kind === 'slide' || selectedClip.transition.kind === 'wipe')" class="inspectorField">
                  <span>方向</span>
                  <el-select :model-value="selectedClip.transition.direction ?? 'left'" size="small" :disabled="!canWrite" data-inspector-transition-direction @change="setTransitionDirection">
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
        <el-alert v-else-if="exportError" :title="exportErrorTitle" type="warning" :closable="false" showIcon data-timeline-export-error>
          <p class="exportErrorHint">{{ exportErrorHint }}</p>
          <div class="exportErrorActions">
            <el-button size="small" type="primary" plain data-timeline-export-retry @click="retryExport">重试导出</el-button>
            <el-button size="small" data-timeline-export-check @click="checkExportAssets">检查资产</el-button>
            <el-button v-if="deliveryReceipt" size="small" data-timeline-export-delivery @click="deliveryPanelVisible = true">查看交付回执</el-button>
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
            目标画幅 {{ exportResult.targetRatio || exportTargetRatio || "未确认" }} · 实际 {{ aspectLabel(exportResult.width, exportResult.height) }}{{ exportAspectMismatch ? "（待复核）" : "" }}
          </p>
          <p v-if="exportResult?.rangeStartTicks !== undefined" class="exportAspect" data-timeline-export-range-result>导出范围 {{ seconds(exportResult.rangeStartTicks) }}s – {{ seconds(exportResult.rangeEndTicks ?? 0) }}s</p>
          <p v-if="exportResult?.decodeVerified" class="exportAspect" data-timeline-export-decode>全解码技术核验通过</p>
          <p v-if="exportResult?.timelineRevision" class="exportPath" data-timeline-export-revision>确认版本 {{ exportResult.timelineRevision.slice(0, 12) }}（时间轴快照 revision）</p>
          <p v-if="exportResult" class="exportPath" data-timeline-export-path :title="exportResult.outputPath">{{ exportResult.outputPath }}</p>
          <p v-if="exportResult?.reviewPath" class="exportPath" data-timeline-export-review :title="exportResult.reviewPath">审片对照页：{{ exportResult.reviewPath }}</p>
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
          <el-button v-if="exportResult" data-timeline-export-reveal @click="revealExportFile">打开所在文件夹</el-button>
          <el-button v-if="exportResult?.assetPath" data-timeline-export-library @click="openExportAssetLibrary">在资产库中查看</el-button>
          <el-button type="primary" data-timeline-export-close @click="exportDialogVisible = false">关闭</el-button>
        </template>
      </template>
    </el-dialog>

    <el-dialog
      v-model="edlImportDialogVisible"
      class="edlImportDialog"
      title="导入 EDL"
      width="min(460px, calc(100vw - 32px))"
      alignCenter
      appendToBody
      :closeOnClickModal="false"
      :closeOnPressEscape="!importingEdl"
      :showClose="!importingEdl"
      data-timeline-edl-import-dialog
      @closed="onEdlDialogClosed">
      <div class="edlImportBody">
        <p class="edlImportHint">EDL 不携带帧率，时间码按所选帧率换算。当前时间轴为 {{ frameRateLabel }} fps；导入会替换当前时间轴，可用撤销回退。</p>
        <el-radio-group v-model="edlChoiceId" class="edlImportChoices" aria-label="EDL 时间码帧率">
          <el-radio v-for="choice in edlFrameRateChoices" :key="choice.id" :value="choice.id">{{ choice.label }}</el-radio>
        </el-radio-group>
        <el-alert
          v-if="edlDropFrameWarning"
          class="edlImportNotice"
          type="warning"
          :closable="false"
          showIcon
          :title="edlDropFrameWarning"
          data-timeline-edl-dropframe-notice />
      </div>
      <template #footer>
        <el-button data-timeline-edl-import-cancel :disabled="importingEdl" @click="cancelEdlImport">取消</el-button>
        <el-button type="primary" :loading="importingEdl" data-timeline-edl-import-confirm @click="confirmEdlImport">导入并替换</el-button>
      </template>
    </el-dialog>

    <deliveryPanel
      v-model="deliveryPanelVisible"
      :settings="deliverySettings"
      :timeline="timeline"
      :receipt="deliveryPanelReceipt"
      :directory="directory"
      :canvasPath="canvasPath"
      @change="onDeliverySettingsChange"
      @locate="onDeliveryLocate"
      @update:receipt="deliveryReceipt = $event" />

    <div v-if="marqueeRect" class="selectionBox" :style="{ left: `${marqueeRect.left}px`, top: `${marqueeRect.top}px`, width: `${marqueeRect.width}px`, height: `${marqueeRect.height}px` }" data-timeline-selection-box aria-hidden="true" />
    <div
      v-if="clipMenu"
      ref="clipMenuRef"
      class="clipMenu"
      :class="{ positioned: clipMenuPositioned }"
      :style="{ left: `${clipMenuLeft}px`, top: `${clipMenuTop}px` }"
      role="menu"
      aria-label="片段操作菜单"
      data-timeline-clip-menu
      @keydown.stop="onClipMenuKeydown"
      @pointerdown.stop
      @contextmenu.prevent>
      <div class="clipMenuHeader">
        <span class="clipMenuTitle">{{ clipMenuTitle }}</span>
        <span v-if="clipMenuBlockHint" class="clipMenuBlockHint" data-timeline-menu-block>{{ clipMenuBlockHint }}</span>
      </div>
      <template v-for="(item, index) in clipMenuItems" :key="item.id">
        <div v-if="item.divided" class="clipMenuDivider" role="separator" />
        <button
          type="button"
          class="clipMenuItem"
          :class="{ active: index === clipMenuActiveIndex && item.enabled }"
          role="menuitem"
          tabindex="-1"
          :disabled="!item.enabled"
          :title="item.reason || item.label"
          :data-timeline-menu-item="item.id"
          @click="handleClipMenuAction(item.id)"
          @pointerenter="clipMenuActiveIndex = index">
          <span class="clipMenuItemLabel">{{ item.label }}</span>
          <span v-if="item.reason" class="clipMenuItemReason">{{ item.reason }}</span>
          <span v-else-if="item.shortcut" class="clipMenuItemShortcut">{{ item.shortcut }}</span>
        </button>
      </template>
      <div v-if="pluginMenuItems.length" class="clipMenuGroup" role="group" aria-label="插件动作" data-timeline-menu-plugin-group>
        <div class="clipMenuDivider" role="separator" />
        <span class="clipMenuGroupTitle" aria-hidden="true">插件动作</span>
        <button
          v-for="item in pluginMenuItems"
          :key="item.key"
          type="button"
          class="clipMenuItem"
          :class="{ active: isActivePluginMenuItem(item) && item.enabled }"
          role="menuitem"
          tabindex="-1"
          :disabled="!item.enabled"
          :title="item.reason || item.label"
          :aria-label="item.ariaLabel"
          :aria-busy="item.busy"
          :data-timeline-menu-plugin="item.key"
          @click="handlePluginMenuAction(item)"
          @pointerenter="clipMenuActiveIndex = clipMenuItemIndex(item)">
          <span class="clipMenuItemLabel">{{ item.label }}</span>
          <span v-if="item.reason" class="clipMenuItemReason">{{ item.reason }}</span>
        </button>
      </div>
    </div>
    <timelineComposeDialog :visible="compositionVisible" :stage="compositionStage" :assets="compositionAssets" :subtitles="compositionSubtitles"
      v-model:order="compositionOrder" v-model:default-seconds="defaultClipSeconds" v-model:music-seconds="compositionMusicSeconds"
      :preview="compositionPreview?.preview" :busy="compositionCommitting" :stale="compositionStale"
      @cancel="cancelComposition" @settings="backToCompositionSettings" @preview="generateCompositionPreview" @confirm="confirmComposition"
      @purpose="setCompositionPurpose" @subtitle="setCompositionSubtitle" @confirm-subtitle="confirmCompositionSubtitle" />
    <assetLibraryDialog v-model="assetLibraryVisible" />
  </section>
</template>

<script lang="ts">
import { headerPrimaryActions, measurePrimaryRow, primaryTimelineActions } from "./headerLayout";
import { resolveTimelinePanelLayout, trackControlsAccess, trackNumericFits, trackNumericInline, trackNumericInputWidth, type TimelinePanelLayout } from "./panelLayout";

/** 轨头数值行左右留白：百分号与输入框距边缘至少 2px。 */
export const trackNumericEdgeInsetPx = 4;

export type TrackNumericRowPresentation = {
  dockWidth: number;
  labelWidth: number;
  inline: boolean;
  inputWidth: number;
  edgeInsetPx: number;
  fits: ReturnType<typeof trackNumericFits>;
  completeVisible: boolean;
  solidActions: string[];
  uniqueSolidExportAction: boolean;
};

/** 1280/1440 等宽度下轨头数值行：三位数完整可见、百分号与输入框并排、边距 ≥2px，头部只有一个实心导出按钮。 */
export function trackNumericRowPresentation(input: { dockWidth: number; values: readonly number[] }): TrackNumericRowPresentation {
  const layout = resolveTimelinePanelLayout(input.dockWidth);
  const inline = !trackControlsAccess({ dockWidth: input.dockWidth }).overflowMenu && trackNumericInline(layout.labelWidth);
  const fits = trackNumericFits(input.values);
  const solidActions = headerPrimaryActions().map(action => action.key);
  return {
    dockWidth: input.dockWidth,
    labelWidth: layout.labelWidth,
    inline,
    inputWidth: trackNumericInputWidth,
    edgeInsetPx: trackNumericEdgeInsetPx,
    fits,
    completeVisible: inline && fits.every(item => item.fits),
    solidActions,
    uniqueSolidExportAction: solidActions.length === 1 && solidActions[0] === "export",
  };
}

/** 只读速度与时间码保持等宽纯文本，不渲染可交互控件。 */
export function timelineReadoutModel() {
  return {
    speed: { monospace: true, interactive: false },
    timecode: { monospace: true, interactive: false },
  } as const;
}

/** 播放头相对时间轴主体左缘的屏幕坐标（不含 body 自身 left）。 */
export function playheadScreenX(input: { labelWidth: number; headLeftPx: number; scrollLeft: number }) {
  return input.labelWidth + input.headLeftPx - input.scrollLeft;
}

/** 轨头宽变化后按新轨头宽补偿 scrollLeft，保持播放头屏幕坐标并限制在有效区间内。 */
export function anchoredScrollLeftAfterResize(input: {
  scrollLeft: number;
  previousLabelWidth: number;
  nextLabelWidth: number;
  maxScrollLeft: number;
}) {
  const next = input.scrollLeft + (input.nextLabelWidth - input.previousLabelWidth);
  return Math.min(Math.max(0, next), Math.max(0, input.maxScrollLeft));
}

/**
 * 断点/轨头宽切换器：ResizeObserver 在拖动中只记录待应用宽度，拖动结束才切布局；
 * 切换前记录播放头屏幕坐标，按新轨头宽补偿 scrollLeft 并限制到有效区间。
 */
export class TimelineLayoutSwitch {
  private currentWidth: number;
  private currentScrollLeft: number;
  private headLeftPx: number;
  private readonly maxScrollLeftFor: (dockWidth: number) => number;
  private pendingWidth: number | undefined;
  private dragging = false;
  private lastPreservedScreenX = 0;

  constructor(input: { dockWidth: number; scrollLeft: number; headLeftPx: number; maxScrollLeftFor: (dockWidth: number) => number }) {
    this.currentWidth = input.dockWidth;
    this.currentScrollLeft = input.scrollLeft;
    this.headLeftPx = input.headLeftPx;
    this.maxScrollLeftFor = input.maxScrollLeftFor;
  }

  get dockWidth() { return this.currentWidth; }
  get layout(): TimelinePanelLayout { return resolveTimelinePanelLayout(this.currentWidth); }
  get scrollLeft() { return this.currentScrollLeft; }
  get isDragging() { return this.dragging; }
  get pendingDockWidth() { return this.pendingWidth; }
  get preservedScreenX() { return this.lastPreservedScreenX; }

  /** 拖动前同步当前播放头/滚动位置，避免使用构造时缓存的旧基准。 */
  syncAnchor(input: { headLeftPx?: number; scrollLeft?: number }) {
    if (input.headLeftPx !== undefined) this.headLeftPx = Math.max(0, input.headLeftPx);
    if (input.scrollLeft !== undefined) this.currentScrollLeft = Math.max(0, input.scrollLeft);
  }

  beginDrag() { this.dragging = true; }

  /** 拖动中不切布局，只记录待应用宽度；非拖动状态立即应用。 */
  observe(dockWidth: number) {
    if (this.dragging) {
      this.pendingWidth = dockWidth;
      return this.result(false);
    }
    return this.apply(dockWidth);
  }

  /** 拖动结束才切布局：应用暂存宽度并补偿滚动位置。 */
  endDrag() {
    this.dragging = false;
    const next = this.pendingWidth;
    this.pendingWidth = undefined;
    if (next === undefined) return this.result(false);
    return this.apply(next);
  }

  private result(layoutChanged: boolean) {
    return {
      layoutChanged,
      dockWidth: this.currentWidth,
      labelWidth: this.layout.labelWidth,
      inspectorDrawer: this.layout.inspectorDrawer,
      scrollLeft: this.currentScrollLeft,
    };
  }

  private apply(dockWidth: number) {
    const before = resolveTimelinePanelLayout(this.currentWidth);
    const after = resolveTimelinePanelLayout(dockWidth);
    this.lastPreservedScreenX = playheadScreenX({ labelWidth: before.labelWidth, headLeftPx: this.headLeftPx, scrollLeft: this.currentScrollLeft });
    this.currentScrollLeft = anchoredScrollLeftAfterResize({
      scrollLeft: this.currentScrollLeft,
      previousLabelWidth: before.labelWidth,
      nextLabelWidth: after.labelWidth,
      maxScrollLeft: this.maxScrollLeftFor(dockWidth),
    });
    this.currentWidth = dockWidth;
    const layoutChanged = before.labelWidth !== after.labelWidth || before.inspectorDrawer !== after.inspectorDrawer;
    return this.result(layoutChanged);
  }
}
</script>

<script setup lang="ts">
import { computed, inject, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch } from "vue";
import { storeToRefs } from "pinia";
import { ElMessage, ElMessageBox } from "element-plus";
import { t } from "@easyvideogen/i18n/vue";
import {
  IconAdjustmentsHorizontal,
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowBackUp,
  IconArrowForwardUp,
  IconArrowRight,
  IconCircleCheck,
  IconChevronDown,
  IconClock,
  IconChevronUp,
  IconCrop,
  IconDeviceFloppy,
  IconDownload,
  IconEye,
  IconEyeOff,
  IconFileText,
  IconFlag,
  IconHeadphones,
  IconLock,
  IconLockOpen,
  IconMaximize,
  IconMinimize,
  IconMusic,
  IconPencil,
  IconPhoto,
  IconPlus,
  IconRefresh,
  IconScissors,
  IconShieldCheck,
  IconSparkles,
  IconStack2,
  IconTimeline,
  IconTrash,
  IconVideo,
  IconVolume,
  IconVolumeOff,
  IconX,
} from "@tabler/icons-vue";
import {
  TimelineValidationError,
  clipSpeed,
  computeTimelineDuration,
  createMediaTime,
  formatTimecode,
  maxClipSpeed,
  minClipSpeed,
  type Timeline,
  type TimelineAssetKind,
  type TimelineAssetRef,
  type TimelineClip,
  type TimelineEasing,
  type TimelineEffectParam,
  type TimelineTrackKind,
  type TimelineIssue,
  type TimelineMarker,
  type TimelineSeamTransition,
  type TimelineStagedPreview,
  type TimelineSubtitleStyle,
  type TimelineTrack,
  type TimelineTransform,
  type TimelineTransition,
  type TimelineTransitionKind,
  clipSupportsEffectScope,
  findTimelineEffect,
  isValidEasing,
  normalizeCanvasPath,
  resolveClipSubtitleStyle,
  resolveSubtitleStyle,
  serializeTimeline,
  defaultAssetPurpose,
  candidateShotNumber,
  resolvePlacementPlan,
  resolveTrimBounds,
  type PlacementPlan,
  type TrimBounds,
  type AssetPurpose,
  type AssetArrangeOrder,
  type ComposableAsset,
  type ComposeOptions,
  type SkippedAsset,
} from "@easyvideogen/node-shared/timeline";
import { mediaKind } from "@easyvideogen/server/mediaKind";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { useWorkspaceStore } from "@/stores/workspace";
import { useTimelineStore } from "@/stores/timeline";
import { generalSettings } from "@/stores/settings";
import { createCommandRegistry, isEditableTarget, timelineCommandDefinitions, type CommandContext } from "@/lib/commands";
import { readCanvasFiles } from "../canvas/canvasFiles";
import assetLibraryDialog from "@/pages/home/assetLibraryDialog.vue";
import timelinePreview from "./timelinePreview.vue";
import assetPreview from "./assetPreview.vue";
import timelineComposeDialog from "./timelineComposeDialog.vue";
import { buildCompositionState, compositionBasis, stableCompositionText, submitCompositionPreview, type CompositionPreviewState } from "./timelineComposition";
import suggestionReview from "./suggestionReview.vue";
import { decideSuggestionAcceptance, suggestionAcceptanceMessage, type SuggestionReceipt } from "./suggestionAcceptance";
import subtitlePanel from "./subtitlePanel.vue";
import keyframePanel from "./keyframePanel.vue";
import effectsPanel from "./effectsPanel.vue";
import audioMixerPanel from "./audioMixerPanel.vue";
import masterEffectsPanel from "./masterEffectsPanel.vue";
import easingEditor from "./easingEditor.vue";
import { defaultSeamEasing, defaultTransitionEasing, sameEasing } from "./easingEditorHelpers";
import type { AudioMixerCommandName } from "./audioMixerPanelHelpers";
import type { MasterEffectCommandName } from "./masterEffectsPanelHelpers";
import deliveryPanel from "./deliveryPanel.vue";
import timeMapEditor from "./timeMapEditor.vue";
import multicamPanel from "./multicamPanel.vue";
import { multicamAnglesFromSelection } from "./multicamPanelHelpers";
import { collectNestedCanvasCandidates, nestedClipAssetRef } from "./nestedSequence";
import {
  clipEffectRows,
  effectBooleanValue,
  effectFileInputValue,
  effectFileParamNoticeText,
  effectFileParamPlaceholder,
  effectNumberValue,
  effectParamPrecision,
  effectSelectValue,
  isFileEffectParam,
  mergeEffectParams,
  resolveEffectFileInput,
  supportsClipEffects,
  type EffectRow,
  type TimelineEffectCommandName,
} from "./effectsPanelHelpers";
import timelineWaveform from "./timelineWaveform.vue";
import {
  cancelExportTask,
  exportTimeline,
  exportTimelineEdlFile,
  exportTimelineFcpxmlFile,
  exportTimelineMltFile,
  exportTimelineOtioFile,
  getActiveExportTask,
  TimelineExportCancelledError,
  TimelineExportError,
  waitForExportTask,
  type TimelineExportResult,
  type TimelineExportWarning,
} from "./timelineExport";
import {
  buildDeliveryContract,
  loadDeliverySettings,
  saveDeliverySettings,
  type DeliveryIssue,
  type DeliveryReceipt,
  type DeliverySettings,
} from "./deliveryPanelHelpers";
import {
  buildEncodingFormat,
  encodingExportConfirm,
  encodingPresetHint,
  encodingPresetLabel,
  encodingPresetOptions,
  loadEncodingSettings,
  saveEncodingSettings,
  type TimelineEncodingPreset,
  type TimelineEncodingSettings,
} from "./timelineEncoding";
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
import { createTimelineImportTarget, staleImportReason, type TimelineImportTarget } from "./timelineImportTarget";
import { defaultPxPerSecond, layoutTimeline, type TimelineClipLayout } from "./timelineLayout";
import { buildPluginActionMenuItems, pluginActionContext, type PluginActionMenuItem } from "./pluginActionMenu";
import { loadActionCatalog } from "./actionCatalog";
import { copyFailureNotice } from "./copyFailure";
import { conflictCopyNotice, readableMessage } from "./failureNotice";
import { dispatchImport, ImportSession } from "./importSession";
import { collectExportDegradations, exportDegradationText } from "./exportDegradation";
import { buildEdlImportBody, edlDropFrameNotice, edlFrameRateChoices, resolveEdlImportOptions, type EdlFrameRateChoiceId } from "./edlImportOptions";
import {
  cancelAllPluginActions,
  executePluginAction,
  invalidatePluginActions,
  loadPluginTimelineActions,
  type PluginActionEntry,
} from "./pluginActions";
import { clampTimelinePxPerSecond, fitTimelinePxPerSecond, timelineMaxPxPerSecond, timelineMinPxPerSecond, timelinePxToTicks, timelineScrollLeftForZoomAnchor, timelineTicksToPx, timelineVisibleRange } from "./timelineViewport";
import { resolveAgentRevealRange, revealPxPerSecond, revealScrollLeft } from "./agentViewReveal";
import { SuggestionLocateSession, type SuggestionLocateItem } from "./suggestionLocate";
import { resumePendingDirectorInsertPreview } from "./useTimelineTools";
import { LocateGestureQueue } from "./locateGestureQueue";
import { TimelineEditorContextStore } from "./editorContext";
import { resolvePlacementMode, type PlacementMode } from "./placementMode";
import { exchangeMenuGroups, timelinePanelPadding, timelineStageHeight, timelineTrackAreaHeight, trackNameKeyIntent } from "./headerLayout";
import { trackControlMetrics } from "./panelLayout";
import { clipBadgeModel, clipKeyIntent, clipStateBadge, clipWidthModel, createClipFocusModel } from "./clipAccess";
import {
  addTrack,
  applySourceDuration,
  applyTimelineCommand,
  classifyClipTrim,
  clipEnd,
  createPlaceholderClip,
  duplicateClips,
  frameTicks,
  pasteClipSnapshots,
  insertClip,
  isAssetCompatible,
  cloneTimeline,
  locateClip,
  mergeTextClips,
  moveClip,
  moveClips,
  moveClipsInDraft,
  moveTrackBy,
  relinkClipAsset,
  removeClips,
  removeTrack,
  renameTrack,
  resolveClipTrim,
  restoreNaturalClipDuration,
  roundTicksToFrame,
  setTrackLocked,
  splitClipAt,
  splitTextClip,
  TimelineOverlapError,
  trackKindForAsset,
  updateClipSettings,
  updateClipSpeed,
  updateClipTiming,
  updateClipTrim,
  updateSubtitleStyle,
  updateTrackSettings,
} from "./timelineOps";
import { countSubtitleCues, describeSkippedSubtitleCues, importSubtitleCues, maxSubtitleCues, parseSubtitleText, serializeSrt, serializeVtt } from "./timelineSubtitles";
import {
  inspectAssetLifecycle,
  invalidateAssetScanCache,
  isAssetLifecycleConflict,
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
import { collectSnapTargets, resolveGroupSnap, resolveSnap, type SnapPrevious } from "./timelineSnapping";

type TimelineAsset = TimelineAssetDragPayload & { name: string; versionAt?: number; requestedRatio?: string; shotNumber?: number; candidateShotNumber?: number };

const defaultClipSeconds = ref(5);
const snapPixels = 8;
function readPlacementModeSetting(): PlacementMode {
  try {
    return resolvePlacementMode(localStorage.getItem("easyvideogen.timelinePlacementMode") ?? undefined, {
      ripple: localStorage.getItem("easyvideogen.timelineInsertPush") !== "false",
      overwrite: localStorage.getItem("easyvideogen.timelineOverwrite") === "true",
    });
  } catch {
    return "gap";
  }
}
function readSnapSetting(): boolean {
  try {
    return localStorage.getItem("easyvideogen.timelineSnap") !== "false";
  } catch {
    return true;
  }
}

// ACT: 落位是单值三选一；历史“后推+覆盖”两个布尔值双真时按覆盖迁移。
const placementMode = ref<PlacementMode>(readPlacementModeSetting());
const insertPush = computed(() => placementMode.value === "push");
const overwriteMode = computed(() => placementMode.value === "overwrite");
watch(placementMode, value => {
  try { window.localStorage.setItem("easyvideogen.timelinePlacementMode", value); } catch { /* 隐私模式只影响持久化 */ }
});
const dropMode = computed<"auto" | "fit" | "free" | "overwrite">(() => placementMode.value === "overwrite" ? "overwrite" : placementMode.value === "push" ? "auto" : "free");
// ACT: 吸附只影响拖动预览与参考线；关闭后落位仍按拖动前的帧对齐规则。
const snapEnabled = ref(readSnapSetting());
watch(snapEnabled, value => {
  try {
    localStorage.setItem("easyvideogen.timelineSnap", String(value));
  } catch {
    // 存储不可用时只影响下次默认值。
  }
  if (!value) snapGuideTicks.value = undefined;
});
const assetIcons = { video: IconVideo, audio: IconMusic, image: IconPhoto, text: IconFileText, timeline: IconTimeline } as const;
const assetKindLabels: Record<TimelineAssetKind, string> = { video: "视频", audio: "音频", image: "图片", text: "文字", timeline: "嵌套序列" };
const trackKindLabels: Record<TimelineTrack["kind"], string> = { video: "视频", audio: "音频", text: "文字", effect: "效果" };

const workspace = useWorkspaceStore();
const timelineStore = useTimelineStore();
const { timeline, status, issues, saving, saveError, saveConflict, reconcileRequired, readOnly, canvasEntries, history, historyIndex, migrationNotice, canEdit, followOnly, writeAuthority, agentView, pendingSuggestions, previewVersion } = storeToRefs(timelineStore);
// ACT: canWrite 在 canEdit 之上再拦“非本窗口写权威”，跟随窗口的所有编辑入口都走它。
const canWrite = computed(() => canEdit.value && !followOnly.value);
const authorityLabel = computed(() => {
  if (writeAuthority.value.isOwner) {
    return writeAuthority.value.followers
      ? `本窗口为写权威（另有 ${writeAuthority.value.followers} 个窗口只读跟随）`
      : "本窗口为写权威";
  }
  if (!followOnly.value) return "正在确认画布的写权限…";
  return writeAuthority.value.ownerId ? "另一个窗口正在编辑此画布，本窗口只读跟随" : "正在确认画布的写权限…";
});
const currentCanvasPath = inject<() => string>("currentCanvasPath", () => "");
const directory = computed(() => workspace.project?.directory ?? "");
const canvasPath = computed(() => directory.value ? currentCanvasPath() : "");
const canvasShortName = computed(() => {
  const path = canvasPath.value;
  if (!path) return "";
  return (path.split("/").pop() ?? path).replace(/\.json$/i, "");
});
const files = computed(() => directory.value ? useWorkspaceFiles(directory.value) : undefined);
const lifetime = new AbortController();
const panelElement = ref<HTMLElement>();
const primaryActionsRef = ref<HTMLElement>();
const primaryRowFit = ref<ReturnType<typeof measurePrimaryRow>>();
const readoutModel = timelineReadoutModel();
const trackCanvasRef = ref<HTMLElement>();
const rulerRef = ref<HTMLElement>();
const subtitleInput = ref<HTMLInputElement>();
const loading = ref(true);
// ACT: 当前画布节点输出、当前时间轴引用和未归属文件分开保存；assets 只合并前两类，避免磁盘文件被猜给当前画布。
const canvasAssets = shallowRef<TimelineAsset[]>([]);
const unassignedAssets = shallowRef<TimelineAsset[]>([]);
const assetSource = ref<"canvas" | "unassigned">("canvas");
const assetScope = ref<"current" | "all">("current");
const allCanvasAssets = computed(() => assetScope.value === "all");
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
        ...(ref.sourceDuration ? { sourceDurationSeconds: ref.sourceDuration.ticks / timeline.value.timebase } : {}),
        ...(ref.requestedDurationSeconds !== undefined ? { requestedDurationSeconds: ref.requestedDurationSeconds } : {}),
      });
    }
  }
  return result;
});
const assets = computed(() => mergeTimelineAssets([...canvasAssets.value, ...timelineAssets.value]));
/** 侧栏实际筛选结果：来源与范围共同决定列表和数量，批量编排仍可使用全部已选素材。 */
const filteredAssets = computed(() => assetSource.value === "unassigned" ? unassignedAssets.value : assets.value);
const pickedAssetKeys = ref<string[]>([]);
const batchAssets = computed<TimelineAsset[]>(() => mergeTimelineAssets([...assets.value, ...unassignedAssets.value]));
const batchUploading = ref(false);
const compositionVisible = ref(false);
const compositionStage = ref<"settings" | "probing" | "preview">("settings");
const compositionOrder = ref<AssetArrangeOrder>("shot");
const compositionMusicSeconds = ref(0);
const compositionPurposes = ref<Record<string, { purpose: AssetPurpose; order: number }>>({});
const compositionSubtitles = ref<Record<string, { text: string; confirmed: boolean }>>({});
const compositionProbes = ref<Record<string, { identity: string; seconds?: number }>>({});
const compositionPreview = shallowRef<CompositionPreviewState>();
const compositionCommitting = ref(false);
const compositionOutcome = shallowRef<{
  status: "saved" | "failed" | "unknown"; message: string; count: number; skipped: SkippedAsset[]; clipIds: string[];
}>();
const compositionDefaultMedia = new Map<string, string>();
let compositionRun = 0;
let compositionPurposeOrder = 0;
function compositionAssetIdentity(asset: TimelineAsset) {
  return stableCompositionText({ directory: directory.value, key: assetKey(asset), assetId: asset.assetId,
    path: asset.path, versionAt: asset.versionAt, source: asset.sourceDurationSeconds });
}
function compositionCurrentBasis(options = compositionOptions()) {
  return compositionBasis(directory.value, options, timelineStore.draftRevision);
}
function compositionOptions(probes = true): ComposeOptions {
  const byKey = new Map(batchAssets.value.map(asset => [assetKey(asset), asset]));
  const selected: ComposableAsset[] = pickedAssetKeys.value.flatMap(key => {
    const asset = byKey.get(key);
    if (!asset) return [];
    const known = typeof asset.sourceDurationSeconds === "number" && Number.isFinite(asset.sourceDurationSeconds) && asset.sourceDurationSeconds > 0;
    const probe = probes ? compositionProbes.value[key] : undefined;
    const validProbe = probe?.identity === compositionAssetIdentity(asset) ? probe : undefined;
    const setting = compositionPurposes.value[key];
    const media = asset.kind === "audio" || asset.kind === "video";
    return [{ ...asset, key, purpose: setting?.purpose ?? defaultAssetPurpose(asset.kind), purposeOrder: setting?.order,
      sourceDurationSeconds: media ? (known ? asset.sourceDurationSeconds : validProbe?.seconds) : undefined,
      durationSource: media && known ? "known" : validProbe?.seconds ? "probed" : "default",
      durationProbeFailed: media && !!validProbe && validProbe.seconds === undefined,
      subtitleText: compositionSubtitles.value[key]?.confirmed ? compositionSubtitles.value[key]!.text : undefined,
    } satisfies ComposableAsset];
  });
  return { assets: selected, timeline: timeline.value,
    canvasAssets: canvasAssets.value.filter(asset => sameCanvasPath(asset.canvasPath, canvasPath.value))
      .map(asset => ({ canvasPath: asset.canvasPath, nodeId: asset.nodeId, shotId: asset.shotId, shotNumber: asset.shotNumber })),
    canvasPath: canvasPath.value, order: compositionOrder.value, defaultClipSeconds: defaultClipSeconds.value,
    musicStartTicks: compositionMusicSeconds.value * timeline.value.timebase };
}
const compositionAssets = computed(() => compositionOptions().assets as ComposableAsset[]);
const compositionStale = computed(() => {
  if (!compositionPreview.value) return false;
  try { return compositionPreview.value.basis !== compositionCurrentBasis(); }
  catch { return true; }
});
const assetsLoading = ref(false);
type AssetLoadFailure = { message: string; detail: string };
const assetLoadFailure = ref<AssetLoadFailure>();
function setAssetLoadFailure(error: unknown) {
  // ACT: 资产加载异常只给一句可执行提示，原始异常与堆栈折叠进技术详情。
  assetLoadFailure.value = {
    message: "资产加载失败，请检查工作区文件后重试",
    detail: error instanceof TimelineValidationError
      ? friendlyTimelineError(error.issues)
      : error instanceof Error ? error.message : "未知错误",
  };
}
let assetLoadRun = 0;
let assetRefreshQueued = false;
let assetController: AbortController | undefined;
const canvasPaths = shallowRef<Set<string>>(new Set());
const lifecycleStates = shallowRef<Record<string, ClipAssetState>>({});
const lifecycleSnapshot = shallowRef<AssetLifecycleSnapshot>({ version: 2, entries: {} });
// ACT: 读取基线时的磁盘 revision；保存采用 CAS，避免另一个窗口的基线被旧快照覆盖。
const lifecycleRevision = ref("");
const lifecycleLoading = ref(false);
const lifecycleError = ref("");
const relinkKey = ref("");
const exportDialogVisible = ref(false);
const assetLibraryVisible = ref(false);
const assetDockTab = ref<"assets" | "effects" | "mixer" | "masterEffects">("assets");
const exporting = ref(false);
const exportRatioPreset = ref("");
const exportingOtio = ref(false);
const exportingEdl = ref(false);
const exportingMlt = ref(false);
const exportRangeEnabled = ref(false);
const exportRangeStart = ref(0);
const exportRangeEnd = ref(0);
/** 循环播放开关；范围来自导出范围入/出点，未设置时循环整条时间轴。 */
const loopEnabled = ref(false);
const previewLoopRange = computed(() => {
  if (!loopEnabled.value) return undefined;
  const total = Math.max(0, contentDurationTicks.value);
  // ACT: 只在导出范围开启时用入出点；关闭时循环整条时间轴，避免拿上一次残留的范围偷偷循环。
  const start = exportRangeEnabled.value ? Math.max(0, Math.min(total, secondsToTicks(exportRangeStart.value))) : 0;
  const end = exportRangeEnabled.value ? Math.max(0, Math.min(total, secondsToTicks(exportRangeEnd.value))) : total;
  return end - start >= 1 ? { startTicks: start, endTicks: end } : { startTicks: 0, endTicks: total };
});
const exportRangeMax = computed(() => Math.max(0, (timeline.value.duration?.ticks ?? layout.value.contentTicks) / timeline.value.timebase));
watch(exportRangeEnabled, enabled => {
  if (enabled && exportRangeEnd.value <= exportRangeStart.value) exportRangeEnd.value = Number(exportRangeMax.value.toFixed(3));
});
const exportDone = ref(false);
const exportCancelled = ref(false);
const exportPercent = ref(0);
const exportStatus = ref("");
const exportError = ref("");
const exportErrorCode = ref("");
const exportErrorDetail = ref("");
const exportErrorTitle = computed(() => {
  if (exportErrorCode.value === "TIMELINE_EXPORT_BUSY") return "导出结果未确认";
  if (exportErrorCode.value === "TIMELINE_EXPORT_MISSING") return "有素材缺失，导出未完成";
  if (exportErrorCode.value === "TIMELINE_TEXT_UNAVAILABLE") return "有文字暂时无法渲染";
  if (exportErrorCode.value === "DELIVERY_VALIDATION_FAILED") return "交付合同未通过核验";
  return "导出没有完成";
});
const exportErrorHint = computed(() => {
  if (exportErrorCode.value === "TIMELINE_EXPORT_BUSY") return "后台任务可能仍在运行，请稍后重新载入或到任务中心核对后再决定是否重试。";
  if (exportErrorCode.value === "TIMELINE_EXPORT_MISSING") return "先检查资产并补齐缺失文件，或按提示跳过缺失片段后重试。";
  if (exportErrorCode.value === "TIMELINE_TEXT_UNAVAILABLE") return "可以检查文字轨后重试，或按提示移除无法渲染的文字。";
  if (exportErrorCode.value === "DELIVERY_VALIDATION_FAILED") return "打开「交付」面板查看未通过项；修正时间轴或交付设置后重新导出。";
  return "可以先重试；如果反复失败，请检查资产或展开诊断详情。";
});
const exportWarnings = shallowRef<TimelineExportWarning[]>([]);
const exportResult = shallowRef<TimelineExportResult>();
const deliveryPanelVisible = ref(false);
const deliverySettings = ref<DeliverySettings>(loadDeliverySettings(undefined, { directory: directory.value, canvasPath: canvasPath.value }));
const deliveryReceipt = shallowRef<DeliveryReceipt>();
type DeliveryIssueTarget = DeliveryIssue & { clipId?: string };
function normalizeDeliveryPath(value: string) {
  return value.replaceAll("\\", "/").replace(/^\.?\//, "");
}
/** 交付问题只带 shotId 或媒体路径时，在父面板按当前时间轴解析成可定位片段。 */
function locateDeliveryIssueClip(issue: DeliveryIssueTarget) {
  if (issue.clipId) {
    const located = locateClip(timeline.value, issue.clipId);
    if (located) return located.clip;
  }
  if (issue.shotId) {
    for (const track of timeline.value.tracks) {
      const clip = track.clips.find(item => item.assetRef.shotId === issue.shotId);
      if (clip) return clip;
    }
  }
  if (issue.path) {
    const target = normalizeDeliveryPath(issue.path);
    for (const track of timeline.value.tracks) {
      const clip = track.clips.find(item => item.assetRef.path && normalizeDeliveryPath(item.assetRef.path) === target);
      if (clip) return clip;
    }
  }
  return undefined;
}
const deliveryPanelReceipt = computed<DeliveryReceipt | undefined>(() => {
  const receipt = deliveryReceipt.value;
  if (!receipt) return undefined;
  return {
    ...receipt,
    issues: receipt.issues.map(issue => {
      const clip = locateDeliveryIssueClip(issue as DeliveryIssueTarget);
      return clip ? ({ ...issue, clipId: clip.id } as DeliveryIssue) : issue;
    }),
  };
});
const deliveryContract = computed(() => buildDeliveryContract(deliverySettings.value));
/** 交付编码预设：默认 H.264 不传 format，选择与 HDR 开关写入 localStorage。 */
const encodingSettings = ref<TimelineEncodingSettings>(loadEncodingSettings());
const encodingShortLabel = computed(() => encodingPresetLabel(encodingSettings.value).replace("（默认）", ""));
const encodingHint = computed(() => encodingPresetHint(encodingSettings.value));
function setEncodingPreset(value: string | number | boolean | undefined) {
  const preset: TimelineEncodingPreset | undefined = encodingPresetOptions.find(option => option.value === value)?.value;
  if (!preset) return;
  encodingSettings.value = { ...encodingSettings.value, preset };
  saveEncodingSettings(encodingSettings.value);
}
function setEncodingHdr(value: string | number | boolean) {
  encodingSettings.value = { ...encodingSettings.value, hdr: value === true };
  saveEncodingSettings(encodingSettings.value);
}

/** 交付菜单：验收、交换工程与交付编码共用同一个菜单，避免交换和编码各占一组常驻按钮。 */
const deliveryMenuOpen = ref(false);
const deliveryMenuWrapRef = ref<HTMLElement>();
const deliveryMenuRef = ref<HTMLElement>();
const deliveryTriggerRef = ref<unknown>();
type DeliveryExchangeItem = { key: string; kind: "export" | "import"; label: string; command: string; attrs: Record<string, string> };
const deliveryExchangeItems: DeliveryExchangeItem[] = [
  ...exchangeMenuGroups.export.map(item => ({
    key: `export:${item.key}`,
    kind: "export" as const,
    label: `导出 ${item.label}`,
    command: `export${item.key[0]!.toUpperCase()}${item.key.slice(1)}`,
    attrs: { [item.dataAttr]: "" },
  })),
  ...exchangeMenuGroups.import.map(item => ({
    key: `import:${item.key}`,
    kind: "import" as const,
    label: item.label,
    command: `import${item.key[0]!.toUpperCase()}${item.key.slice(1)}`,
    attrs: { [item.dataAttr]: "" },
  })),
];
function deliveryTriggerElement() {
  const target = deliveryTriggerRef.value;
  if (target instanceof HTMLElement) return target;
  const host = (target as { $el?: unknown } | null | undefined)?.$el;
  return host instanceof HTMLElement ? host : undefined;
}
async function openDeliveryMenu() {
  deliveryMenuOpen.value = true;
  await nextTick();
  deliveryMenuRef.value?.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled)")?.focus();
}
function closeDeliveryMenu(returnFocus = false) {
  if (!deliveryMenuOpen.value) return;
  deliveryMenuOpen.value = false;
  if (returnFocus) void nextTick(() => deliveryTriggerElement()?.focus());
}
function toggleDeliveryMenu() {
  if (deliveryMenuOpen.value) {
    closeDeliveryMenu(true);
    return;
  }
  void openDeliveryMenu();
}
function deliveryMenuFocusableItems() {
  return [...(deliveryMenuRef.value?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)") ?? [])];
}
function onDeliveryMenuKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeDeliveryMenu(true);
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const items = deliveryMenuFocusableItems();
  if (!items.length) return;
  event.preventDefault();
  const current = items.indexOf(document.activeElement as HTMLElement);
  const nextIndex = event.key === "Home"
    ? 0
    : event.key === "End"
      ? items.length - 1
      : event.key === "ArrowDown"
        ? (current + 1) % items.length
        : (current - 1 + items.length) % items.length;
  items[nextIndex]?.focus();
}
function onDeliveryMenuFocusOut(event: FocusEvent) {
  if (!deliveryMenuOpen.value) return;
  const next = event.relatedTarget instanceof Node ? event.relatedTarget : undefined;
  // ACT: 面板在 pointerdown 捕获阶段抢焦点，菜单项因此收到指向面板的 focusout；
  // 这是鼠标按下的中间态，不能据此收起菜单，否则菜单项会在 mouseup 前消失、鼠标点不中。
  if (next === panelElement.value) return;
  if (next && deliveryMenuWrapRef.value?.contains(next)) return;
  closeDeliveryMenu();
}
function closeDeliveryMenuOnOutside(event: PointerEvent) {
  if (!deliveryMenuOpen.value) return;
  const target = event.target instanceof Node ? event.target : undefined;
  if (target && deliveryMenuWrapRef.value?.contains(target)) return;
  closeDeliveryMenu();
}
function openDeliveryPanelFromMenu() {
  closeDeliveryMenu();
  deliveryPanelVisible.value = true;
}
function runExchangeFromMenu(command: string) {
  closeDeliveryMenu();
  exchangeCommand(command);
}
function onEncodingHdrChange(event: Event) {
  setEncodingHdr((event.target as HTMLInputElement).checked);
}
let exportController: AbortController | undefined;
let exportRequestId = "";
let exportTaskId = "";
let exportGeneration = 0;
let restoringActiveExport = false;
let lifecycleRun = 0;
const selectedClipId = ref("");
/** 轨头“更多”菜单：键盘可开合，Esc 关闭并把焦点交还触发按钮；切画布或点到外部时收起。 */
const trackMenuTrackId = ref("");
const trackMenuRef = ref<HTMLElement>();
const trackMenuPosition = ref({ left: 0, top: 0 });
const trackMoreRefs = new Map<string, HTMLElement>();
function setTrackMoreRef(trackId: string, element: unknown) {
  // el-button 的 ref 是组件实例，取根 DOM 元素用于定位与焦点交还。
  const host = element instanceof HTMLElement ? element : (element as { $el?: unknown } | null)?.$el;
  if (host instanceof HTMLElement) trackMoreRefs.set(trackId, host);
  else trackMoreRefs.delete(trackId);
}
function setTrackMenuElement(element: unknown) {
  trackMenuRef.value = element instanceof HTMLElement ? element : undefined;
}
async function openTrackMenu(trackId: string) {
  const trigger = trackMoreRefs.get(trackId);
  if (!trigger || !trigger.isConnected) return;
  const rect = trigger.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - 248));
  trackMenuTrackId.value = trackId;
  trackMenuPosition.value = { left, top: rect.bottom + 4 };
  await nextTick();
  const menu = trackMenuRef.value;
  if (!menu) return;
  let top = rect.bottom + 4;
  if (top + menu.getBoundingClientRect().height > window.innerHeight - 8) {
    top = Math.max(8, rect.top - menu.getBoundingClientRect().height - 4);
  }
  trackMenuPosition.value = { left, top };
  menu.querySelector<HTMLElement>("button, input")?.focus();
}
function closeTrackMenu(returnFocus = false) {
  const trackId = trackMenuTrackId.value;
  if (!trackId) return;
  trackMenuTrackId.value = "";
  if (!returnFocus) return;
  void nextTick(() => {
    const trigger = trackMoreRefs.get(trackId);
    if (trigger?.isConnected) trigger.focus();
  });
}
function toggleTrackMenu(trackId: string) {
  if (trackMenuTrackId.value === trackId) closeTrackMenu(true);
  else void openTrackMenu(trackId);
}
function closeTrackMenuOnOutside(event: PointerEvent) {
  if (!trackMenuTrackId.value) return;
  const target = event.target instanceof Element ? event.target : undefined;
  if (target?.closest(".trackMore, .trackMoreMenu")) return;
  closeTrackMenu();
}
function onTrackMenuFocusOut(event: FocusEvent) {
  const trackId = trackMenuTrackId.value;
  if (!trackId) return;
  const nextTarget = event.relatedTarget instanceof Node ? event.relatedTarget : undefined;
  if (nextTarget && (trackMenuRef.value?.contains(nextTarget) || trackMoreRefs.get(trackId)?.contains(nextTarget))) return;
  closeTrackMenu();
}
function trackMenuRename(track: TimelineTrack) {
  closeTrackMenu();
  startTrackRename(track);
}
function trackMenuMove(track: TimelineTrack, delta: -1 | 1) {
  moveTrackUI(track, delta);
}
function trackMenuRemove(track: TimelineTrack) {
  closeTrackMenu();
  void removeTrackUI(track);
}
// ACT: 选中片段只显示裁剪手柄，检查器由双击或右键“属性/定位到检查器”显式打开，避免每次选中都挤压轨道宽度。
const inspectorOpen = ref(false);
const selectedClipIds = ref<string[]>([]);
interface ClipClipboard { anchorTicks: number; snapshots: { clip: TimelineClip; sourceTrackId: string }[]; }
const clipClipboard = shallowRef<ClipClipboard>();
interface MarqueeState { pointerId: number; startX: number; startY: number; element: HTMLElement; }
const marqueeState = shallowRef<MarqueeState>();
const marqueeRect = ref<{ left: number; top: number; width: number; height: number }>();
// ACT: 素材库选择与轨道片段检查器是两件事，独立状态避免点资产时出现片段检查器。
const selectedAsset = shallowRef<TimelineAsset>();
const previewDockRef = ref<HTMLElement>();
const fullscreen = ref(false);
const playheadTicks = ref(0);
const playing = ref(false);
const dragState = shallowRef<ClipGesture>();
// ACT: dragover 阶段浏览器不允许读 dataTransfer，资产拖拽的载荷先留在面板状态里，落点预览才拿得到。
let draggingAsset: TimelineAssetDragPayload | undefined;
const assetDropPreview = shallowRef<AssetDropPreview>();
const assetDropHint = computed(() => assetDropPreview.value?.hint ?? "");
// ACT: 标尺/轨道空白上的拖动用 pointer capture 跟手；只记录活动指针，不进渲染。
let playheadScrub: { pointerId: number; element: HTMLElement } | undefined;

// ACT: JKL 的倒放与加速正向由面板按帧推进播放头；预览引擎没有负 rate，只让它负责 1× 正向的媒体播放。
const forwardSpeeds = [1, 2, 4, 8] as const;
type ForwardSpeed = (typeof forwardSpeeds)[number];
const forwardSpeed = ref<ForwardSpeed>(1);
const framePlaybackDirection = ref<-1 | 0 | 1>(0);
let framePlaybackRaf = 0;
let framePlaybackBaseTicks = 0;
let framePlaybackBaseMs = 0;
/** 成片内容末尾（跳过隐藏轨与禁用片段），与预览引擎的播放终点保持一致。 */
const contentDurationTicks = computed(() => computeTimelineDuration(timeline.value).ticks);
const playbackSpeedLabel = computed(() => framePlaybackDirection.value < 0 ? "倒放" : `${forwardSpeed.value}×`);
const playbackSpeedActive = computed(() => framePlaybackDirection.value !== 0 || forwardSpeed.value !== 1);

interface ClipMenuState {
  clipId: string;
  /** 右键时的指针位置；菜单渲染后按视口夹取。 */
  x: number;
  y: number;
}
const clipMenu = shallowRef<ClipMenuState>();
const clipMenuRef = ref<HTMLElement>();
const clipMenuLeft = ref(0);
const clipMenuTop = ref(0);
const clipMenuPositioned = ref(false);
const clipMenuActiveIndex = ref(0);

interface ClipGesture {
  mode: "move" | "trimIn" | "trimOut";
  clipId: string;
  sourceTrackId: string;
  before: Timeline;
  /** ACT: 手势开始时的外部写入代数；手势期间 Agent/重载改过文档就不再以手势前快照覆盖。 */
  revision: number;
  originalClip: TimelineClip;
  pointerStartX: number;
  pointerStartY: number;
  /** 手势开始时的 px/s；拖动中缩放变化时仍按按下时的比例换算，避免位移跳变。 */
  pxPerSecond: number;
  moved: boolean;
  /** ACT: 移动手势只记录目标轨道与目标起点，松手才提交；拖动中不改正式时间轴。 */
  previewTrackId?: string;
  previewStartTicks?: number;
  /** 手势的原始请求起点；版本变化后用它在新时间轴上重算计划。 */
  requestedStartTicks?: number;
  /** 当前落位计划；预览位移、插入线与提交都读它。 */
  previewPlan?: PlacementPlan;
  /** 本次手势请求的落位模式；提交时按它重算，不按收拢后的起点猜。 */
  planMode?: "auto" | "fit" | "free" | "overwrite";
  /** 拖到所有轨道下方的空白区：松手新建该类型轨道并把片段移入。 */
  createTrackKind?: TimelineTrackKind;
  /** 裁剪手势与移动一致，只记录预览的入点/出点/起点，松手才提交一次。 */
  previewTrim?: { startTicks: number; trimInTicks: number; trimOutTicks: number; durationTicks: number };
  trimBounds?: TrimBounds;
  previewError?: string;
  lastError?: string;
  /** 多选整组移动：组内片段按同一时间位移预览，松手一次提交。 */
  groupClipIds?: string[];
  /** 组内每个片段在本手势中的预览起点（只含时间位移，换轨由被按住的片段决定）。 */
  groupPreviewStarts?: Record<string, number>;
  /** 上次重算整组计划的时间，用于把 pointermove 合并到约一帧一次。 */
  lastPlanAt?: number;
  /** 本次手势内上次吸附结果，用于迟滞回灌；未吸附或关闭吸附时清空。 */
  snapPrevious?: SnapPrevious;
}

/** 资产拖到时间轴的落点预览：目标轨、起点和提示文案都只读，松手后仍由 insertClip 分配。 */
interface AssetDropPreview {
  trackId?: string;
  startTicks: number;
  durationTicks: number;
  label: string;
  hint: string;
  error?: string;
  createsTrack: boolean;
}

const timelineBodyRef = ref<HTMLElement>();
const scrollLeft = ref(0);
const viewportWidth = ref(typeof window === "undefined" ? 960 : window.innerWidth);
/** 面板实宽（与 panelLayout 断点同一来源），用于轨头宽度与窄轨头更多菜单。 */
const dockWidth = ref(typeof window === "undefined" ? 1280 : window.innerWidth);
const panelLayout = computed(() => resolveTimelinePanelLayout(dockWidth.value));
const trackMetrics = trackControlMetrics();
/** 窄于默认轨头宽度时把低频动作收进更多菜单，保留静音与锁定。 */
const trackOverflowMode = computed(() => trackControlsAccess({ dockWidth: dockWidth.value }).overflowMenu || panelLayout.value.labelWidth < 260);
/** 轨头宽度不足时音量与不透明度整组转入“更多”菜单，避免数值框被压窄截断。 */
const trackNumericInlineMode = computed(() => !trackControlsAccess({ dockWidth: dockWidth.value }).overflowMenu && trackNumericInline(panelLayout.value.labelWidth));
const pxPerSecond = ref(defaultPxPerSecond);
const snapGuideTicks = ref<number>();
let resizeObserver: ResizeObserver | undefined;
let layoutSwitch: TimelineLayoutSwitch | undefined;
let scrollFrame = 0;
let dragAutoScrollFrame = 0;
let hasFittedTimeline = false;
let dragPointerX = 0;
let lastGesturePointer: { clientX: number; clientY: number } | undefined;

const visibleTickRange = computed(() => timelineVisibleRange(scrollLeft.value, viewportWidth.value, pxPerSecond.value, timeline.value.timebase));
const keepClipIds = computed(() => new Set([...selectedClipIds.value, ...(dragState.value?.clipId ? [dragState.value.clipId] : [])]));
const layout = computed(() => layoutTimeline(timeline.value, {
  pxPerSecond: pxPerSecond.value,
  viewportStartTicks: visibleTickRange.value.startTicks,
  viewportEndTicks: visibleTickRange.value.endTicks,
  keepClipIds: keepClipIds.value,
  // ACT: 内容至少铺满一屏多一点，空轴也能在右侧继续投放和拖动播放头；不额外强制 10 秒，短工程才能真适配。
  minContentSeconds: (viewportWidth.value / Math.max(pxPerSecond.value, 1)) * 1.1,
}));
// ACT: 范围上限依赖 layout；必须等 layout 初始化后再建 watch，否则空轴回退 layout.contentTicks 会在 setup 期间触发 TDZ。
watch(exportRangeMax, max => {
  if (exportRangeEnd.value > max) exportRangeEnd.value = Number(max.toFixed(3));
  if (exportRangeStart.value > max) exportRangeStart.value = 0;
});
const trackCanvasStyle = computed<Record<string, string>>(() => ({
  width: `${layout.value.contentWidthPx}px`,
  "--timeline-second-width": `${layout.value.pxPerSecond}px`,
}));
const playheadLeftPx = computed(() => timelineTicksToPx(playheadTicks.value, layout.value.pxPerSecond, timeline.value.timebase));
const snapGuideLeftPx = computed(() => snapGuideTicks.value === undefined
  ? undefined
  : timelineTicksToPx(snapGuideTicks.value, layout.value.pxPerSecond, timeline.value.timebase));
// ACT: Agent 视图只读渲染：高亮 id 与区间都来自 Store 瞬态，不参与选择、播放头或编辑校验。
const agentHighlightClipIds = computed(() => new Set(agentView.value?.highlightClipIds ?? []));
const agentHighlightTrackIds = computed(() => new Set(agentView.value?.highlightTrackIds ?? []));
const agentViewRangeStyle = computed<Record<string, string> | undefined>(() => {
  const range = agentView.value?.focusRange;
  if (!range) return undefined;
  const left = timelineTicksToPx(range.startTicks, layout.value.pxPerSecond, timeline.value.timebase);
  const right = timelineTicksToPx(range.endTicks, layout.value.pxPerSecond, timeline.value.timebase);
  return { left: `${left}px`, width: `${Math.max(2, right - left)}px` };
});
/**
 * Agent 要求定位时把视口滚到给定区间：只改缩放与滚动，不碰选择与播放头。
 * 没有 focusRange 时退回高亮片段的外包区间；用户一操作仍由 dismissAgentView 收回视图控制。
 */
function revealAgentViewRange(view: { focusRange?: { startTicks: number; endTicks: number }; highlightClipIds: readonly string[] }) {
  const range = resolveAgentRevealRange(view, timeline.value.tracks);
  if (!range) return;
  hasFittedTimeline = true;
  const body = timelineBodyRef.value;
  const canvas = trackCanvasRef.value;
  const bodyRect = body?.getBoundingClientRect();
  const canvasRect = canvas?.getBoundingClientRect();
  // ACT: 适配宽度要减掉左侧轨道标签列，否则区间会被推到标签列下面。
  const labelWidth = body && bodyRect && canvasRect ? canvasRect.left - bodyRect.left + body.scrollLeft : 0;
  const width = Math.max(1, (body?.clientWidth ?? viewportWidth.value) - labelWidth);
  const nextPxPerSecond = revealPxPerSecond(range, width, timeline.value.timebase, clampTimelinePxPerSecond);
  pxPerSecond.value = nextPxPerSecond;
  const target = range;
  void nextTick(() => {
    const scroll = revealScrollLeft(target, width, ticks => timelineTicksToPx(ticks, nextPxPerSecond, timeline.value.timebase));
    if (body) body.scrollLeft = Math.min(scroll, Math.max(0, body.scrollWidth - body.clientWidth));
    scrollLeft.value = body?.scrollLeft ?? scroll;
  });
}

function applyAgentViewPlayhead(view = agentView.value) {
  // ACT: 只有显式带 playheadTicks 的视图（如撤证证据定位）才移动播放头；普通 Agent 视图仍只读高亮，不碰播放头。
  const target = (view as { playheadTicks?: unknown } | undefined)?.playheadTicks;
  if (typeof target !== "number" || !Number.isFinite(target)) return;
  playheadTicks.value = Math.min(Math.max(0, Math.round(target)), layout.value.contentTicks);
}

watch(agentView, view => {
  if (!view) return;
  if (view.reveal) revealAgentViewRange(view);
  applyAgentViewPlayhead(view);
});

// ACT: 面板刚挂载/切回时先异步读盘，读盘结束会把播放头重置为 0；带播放头目标的 Agent 定位要在载入完成后补落一次，
// 否则“从工作台切到时间轴再定位”会被载入流程覆盖成 0。
watch(loading, (value, previous) => {
  if (!previous || value || !agentView.value) return;
  const applying = agentView.value;
  void nextTick(() => {
    if (agentView.value !== applying) return;
    if (applying.reveal) revealAgentViewRange(applying);
    applyAgentViewPlayhead(applying);
  });
});

const trackCount = computed(() => timeline.value.tracks.length);
// ACT: dock 高度随轨数增长（标尺 26px + 64px/轨），55vh 封顶；超出 dock 可视高度后由 dock 自身纵向滚动兜底（见 .timelineDock overflow-y），不再依赖 timelineBody 内部滚动；>3 轨时解除"只能 3 轨"的视觉瓶颈
// ACT: 轨道高度只是显示偏好，不改时间轴文档；按预设写入本地，换工程也保持同一观感。
const trackHeightPresets = [
  { value: 48, label: "紧凑" },
  { value: 64, label: "标准" },
  { value: 96, label: "宽松" },
] as const;
const trackHeightStorageKey = "easyvideogen.timeline.trackHeight";
function readTrackHeight(): number {
  try {
    const stored = Number(window.localStorage.getItem(trackHeightStorageKey));
    return trackHeightPresets.some(preset => preset.value === stored) ? stored : 64;
  } catch {
    return 64;
  }
}
const trackHeightPx = ref<number>(readTrackHeight());
function setTrackHeight(value: string | number | object) {
  const next = Number(value);
  if (!trackHeightPresets.some(preset => preset.value === next)) return;
  trackHeightPx.value = next;
  try { window.localStorage.setItem(trackHeightStorageKey, String(next)); } catch { /* 隐私模式下不持久化，保持本次会话生效 */ }
}
const workspaceMinHeight = computed(() => `min(${Math.max(170, 26 + trackHeightPx.value * trackCount.value)}px, 55vh)`);
/** 预览收起偏好按项目（工作区目录）保存，只进 localStorage，不改工程内容。 */
const previewCollapsedStoragePrefix = "easyvideogen.timelinePreviewCollapsed";
function previewCollapsedKey(projectDirectory: string) {
  return `${previewCollapsedStoragePrefix}:${projectDirectory}`;
}
function readPreviewCollapsed(projectDirectory: string) {
  if (!projectDirectory) return false;
  try { return window.localStorage.getItem(previewCollapsedKey(projectDirectory)) === "1"; } catch { return false; }
}
function writePreviewCollapsed(projectDirectory: string, collapsed: boolean) {
  if (!projectDirectory) return;
  try {
    if (collapsed) window.localStorage.setItem(previewCollapsedKey(projectDirectory), "1");
    else window.localStorage.removeItem(previewCollapsedKey(projectDirectory));
  } catch { /* 隐私模式下不持久化，本次会话仍生效 */ }
}
const previewCollapsed = ref(readPreviewCollapsed(directory.value));
function togglePreviewCollapsed() {
  previewCollapsed.value = !previewCollapsed.value;
  writePreviewCollapsed(directory.value, previewCollapsed.value);
}
watch(directory, (next, previous) => {
  if (next === previous) return;
  previewCollapsed.value = readPreviewCollapsed(next);
});
const clipCount = computed(() => timeline.value.tracks.reduce((count, track) => count + track.clips.length, 0));
const durationLabel = computed(() => formatSeconds(layout.value.durationSeconds));
const frameRateLabel = computed(() => Number((timeline.value.fps.numerator / timeline.value.fps.denominator).toFixed(3)));
const statusLabel = computed(() => ({
  loaded: "快照已加载",
  missing: "尚无快照",
  recovered: "已回退空轴",
})[status.value]);
const statusType = computed(() => status.value === "loaded" ? "success" : status.value === "recovered" ? "warning" : "info");
// ACT: 用户提示不展示原始请求异常：正文只给一句可操作的中文，原始文本折叠进“技术详情”。
function readableSaveFailure(error: string) {
  const raw = error.trim();
  if (!raw) return "自动保存失败，请稍后重试";
  const network = /Network Error|Failed to fetch|fetch failed|Load failed|timeout of \d+ms|ECONN[A-Z]+|ETIMEDOUT|ENOTFOUND|socket hang up/i.test(raw);
  if (network) return "自动保存失败，网络连接异常，本次修改尚未写入时间轴；请检查网络后重试";
  const readable = readableMessage(raw);
  if (/Request failed with status code/i.test(raw) || !/[\u4e00-\u9fff]/.test(readable)) {
    return "自动保存失败，本次修改尚未写入时间轴；请检查工作区后重试";
  }
  return `自动保存失败：${readable}`;
}
const saveFailureMessage = computed(() => saveError.value ? readableSaveFailure(saveError.value) : "");
const message = computed(() => {
  // ACT: 操作类错误只用一次性提示；顶部只保留保存冲突、保存失败和只读这类需要持续可见的状态。
  if (saveConflict.value) return workspaceConflictMessage;
  // ACT: 写结果不明的待核对状态优先于普通保存失败提示，避免用户误以为可以继续保存。
  if (reconcileRequired.value) return "时间轴保存结果不明，请重新载入核对后再编辑";
  if (saveError.value) return saveFailureMessage.value;
  if (readOnly.value) return `当前画布的时间轴条目版本与当前契约不兼容，已只读打开（${canvasTimelineDocumentPath} 保持原样、不会被覆盖）；面板中显示的是一份空时间轴，不会写回原文件。`;
  return "";
});
/** 保存失败后只重走同一条保存队列；失败原因继续由顶部提示显示，不再弹出原始异常。 */
async function retryTimelineSave() {
  if (saving.value || saveConflict.value || reconcileRequired.value || readOnly.value) return;
  try {
    await timelineStore.save();
  } catch {
    // 失败原因已落在 saveError；这里不重复提示。
  }
}
function setSelection(ids: readonly string[], primary?: string) {
  const unique = [...new Set(ids.filter(id => !!locateClip(timeline.value, id)))];
  selectedClipIds.value = unique;
  selectedClipId.value = primary && unique.includes(primary) ? primary : (unique[unique.length - 1] ?? "");
}

function toggleClipSelection(clipId: string) {
  if (selectedClipIds.value.includes(clipId)) setSelection(selectedClipIds.value.filter(id => id !== clipId));
  else setSelection([...selectedClipIds.value, clipId], clipId);
}

function clearSelection() {
  selectedClipIds.value = [];
  selectedClipId.value = "";
  inspectorOpen.value = false;
}

const selectedLocation = computed(() => selectedClipId.value ? locateClip(timeline.value, selectedClipId.value) : undefined);
const selectedClipState = computed(() => selectedClipId.value ? lifecycleStates.value[selectedClipId.value] : undefined);
const selectedClipLabel = computed(() => selectedLocation.value ? clipName(selectedLocation.value.clip) : "");
const selectedClip = computed(() => selectedLocation.value?.clip);
const selectedTrack = computed(() => selectedLocation.value?.track);
const selectedClipHasTimeMap = computed(() => selectedClip.value?.timeMap !== undefined);
// ACT: 速度曲线只对视频/音频片段开放，且与倒放、定格互斥；不满足时不显示编辑入口，避免提交必然失败。
const showTimeMapSection = computed(() => {
  const clip = selectedClip.value;
  if (!clip) return false;
  if (clip.assetRef.kind !== "video" && clip.assetRef.kind !== "audio") return false;
  return clip.reverse !== true && clip.freeze !== true;
});
const selectedMulticamGroup = computed(() => {
  const clipId = selectedClip.value?.id;
  if (!clipId) return undefined;
  return timeline.value.multicamGroups?.find(group => group.angles.some(angle => angle.clipId === clipId));
});
// ACT: 多机位从多选生成；选中项必须全是不同视频轨上的视频/图片片段，否则不显示创建入口。
const multicamCreateAngles = computed(() => multicamAnglesFromSelection(timeline.value, selectedClipIds.value));
const multicamCreateOpen = ref(false);
const multicamCreateName = ref("");
const subtitleStyle = computed(() => resolveSubtitleStyle(timeline.value.subtitleStyle));
const selectedTrimOrigin = computed(() => selectedClip.value ? classifyClipTrim(selectedClip.value, frameTicks(timeline.value)) : "unknown");
const selectedClipHasAudio = computed(() => {
  const location = selectedLocation.value;
  if (!location) return false;
  const kind = location.clip.assetRef.kind;
  if (location.track.kind === "effect") return false;
  return location.track.kind === "audio" || kind === "audio" || kind === "video";
});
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
const inspectorStatusType = computed(() => ({ ok: "success", missing: "warning", stale: "warning", error: "warning" }[inspectorStatus.value] as "success" | "warning"));
const inspectorStatusIcon = computed(() => ({ ok: IconCircleCheck, missing: IconAlertTriangle, stale: IconAlertCircle, error: IconAlertTriangle }[inspectorStatus.value]));
// ACT: 效果只对视频/图片片段开放；检查器区与效果面板共用同一份可编辑判断。
const selectedClipSupportsEffects = computed(() => {
  const location = selectedLocation.value;
  return !!location && supportsClipEffects(location.track.kind, location.clip.assetRef.kind);
});
const selectedClipEffectRows = computed(() => clipEffectRows(selectedClip.value));
const effectEditable = computed(() => canWrite.value && !selectedTrack.value?.locked);
const effectReadonlyReason = computed(() => {
  if (selectedTrack.value?.locked) return "轨道已锁定，效果修改已禁用；解锁后可继续编辑。";
  if (followOnly.value) return "另一个窗口正在编辑此画布，本窗口只读跟随；请先接管编辑。";
  return "当前时间轴只读，效果修改不会应用。";
});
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
  // ACT: 嵌套序列的 canvasPath 指向被嵌套的画布，但它属于当前画布：预览以占位层显示、导出会展开。
  if (clip.assetRef.kind === "timeline") return false;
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
  items: filteredAssets.value.filter(asset => asset.kind === kind),
})));
const selectedAssetKey = computed(() => selectedAsset.value ? assetKey(selectedAsset.value) : "");

function selectAsset(asset: TimelineAsset) {
  selectedAsset.value = asset;
  // ACT: 选中资产时停掉成片播放，避免预览声音与时间轴混音同时响。
  playing.value = false;
  resetPlaybackTransport();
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
    ElMessage.warning(error instanceof Error ? error.message : "无法切换全屏");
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
// ACT: 范围导出时“跟随素材”交给服务端按裁切后的片段推断，避免用整轴首片段比例套到另一段。
const effectiveTargetRatio = computed(() => exportRatioPreset.value || (exportRangeEnabled.value ? "" : targetRatio.value || ""));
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
const playheadLabel = computed(() => formatTimecode(createMediaTime(playheadTicks.value, timeline.value.timebase), timeline.value.fps));

/** 末端口径：标签右边缘超出标尺容器就隐藏该文字，刻度与播放头读数保持不变。 */
const hiddenRulerLabels = ref<Set<number>>(new Set());
const rulerLabelOffsetPx = 3;
const rulerLabelCharWidth = 6;
function measureRulerLabels() {
  const ruler = rulerRef.value;
  if (!ruler) return;
  const rulerRect = ruler.getBoundingClientRect();
  if (!Number.isFinite(rulerRect.width) || rulerRect.width <= 0) return;
  const hidden = new Set<number>();
  for (const label of ruler.querySelectorAll<HTMLElement>(".rulerLabel")) {
    const key = Number(label.dataset.rulerLabel);
    if (!Number.isFinite(key)) continue;
    const mark = label.closest<HTMLElement>(".rulerMark");
    const leftPx = Number.parseFloat(mark?.style.left || "0");
    const measured = label.getBoundingClientRect();
    // 真实布局可量到文字宽度；无排版环境按等宽时间码估算右边缘。
    const right = measured.width > 0
      ? measured.right
      : rulerRect.left + leftPx + rulerLabelOffsetPx + (mark?.dataset.rulerText ?? label.textContent ?? "").length * rulerLabelCharWidth;
    if (right > rulerRect.right + 0.5) hidden.add(key);
  }
  const current = hiddenRulerLabels.value;
  if (current.size === hidden.size && [...current].every(value => hidden.has(value))) return;
  hiddenRulerLabels.value = hidden;
}
watch([() => layout.value.ruler.length, () => layout.value.contentWidthPx, pxPerSecond], async () => {
  await nextTick();
  measureRulerLabels();
});

function formatSeconds(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const total = Math.round(seconds);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function measurePrimaryRowFit() {
  const root = primaryActionsRef.value;
  if (!root) {
    primaryRowFit.value = measurePrimaryRow([]);
    return;
  }
  const controls = [...root.children];
  primaryRowFit.value = measurePrimaryRow(primaryTimelineActions.map((_, index) => {
    const element = controls[index] as HTMLElement | undefined;
    return element ? element.getBoundingClientRect() : undefined;
  }));
}

function currentMaxScrollLeft() {
  const body = timelineBodyRef.value;
  return body ? Math.max(0, body.scrollWidth - body.clientWidth) : 0;
}

function applyTimelineLayoutResult(result: { layoutChanged: boolean; dockWidth: number; scrollLeft: number }) {
  if (result.dockWidth !== dockWidth.value) dockWidth.value = result.dockWidth;
  const body = timelineBodyRef.value;
  if (result.layoutChanged || (body && body.scrollLeft !== result.scrollLeft)) {
    if (body) body.scrollLeft = result.scrollLeft;
    scrollLeft.value = result.scrollLeft;
  }
  void nextTick(measurePrimaryRowFit);
}

function syncTimelineLayoutWidth(panelWidth: number) {
  if (!layoutSwitch) {
    const body = timelineBodyRef.value;
    layoutSwitch = new TimelineLayoutSwitch({ dockWidth: panelWidth, scrollLeft: body?.scrollLeft ?? scrollLeft.value, headLeftPx: playheadLeftPx.value, maxScrollLeftFor: currentMaxScrollLeft });
    if (dockWidth.value !== layoutSwitch.dockWidth) dockWidth.value = layoutSwitch.dockWidth;
    void nextTick(measurePrimaryRowFit);
    return;
  }
  applyTimelineLayoutResult(layoutSwitch.observe(panelWidth));
}

function syncTimelineLayoutAnchor() {
  const body = timelineBodyRef.value;
  layoutSwitch?.syncAnchor({
    headLeftPx: playheadLeftPx.value,
    scrollLeft: body?.scrollLeft ?? scrollLeft.value,
  });
}

function beginTimelineDragLayout() {
  syncTimelineLayoutAnchor();
  layoutSwitch?.beginDrag();
}

function endTimelineDragLayout() {
  const result = layoutSwitch?.endDrag();
  if (result) applyTimelineLayoutResult(result);
}

function measureTimelineViewport() {
  const body = timelineBodyRef.value;
  if (!body || body.clientWidth <= 0) return;
  viewportWidth.value = body.clientWidth;
  const panelWidth = panelElement.value?.clientWidth ?? 0;
  if (panelWidth > 0) syncTimelineLayoutWidth(panelWidth);
}

function onTimelineScroll() {
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    scrollLeft.value = timelineBodyRef.value?.scrollLeft ?? 0;
  });
}

function setPxPerSecondAtAnchor(nextPxPerSecond: number, anchorClientX?: number) {
  const body = timelineBodyRef.value;
  const canvas = trackCanvasRef.value;
  const next = clampTimelinePxPerSecond(nextPxPerSecond);
  if (!body || !canvas) {
    pxPerSecond.value = next;
    return;
  }
  const bodyRect = body.getBoundingClientRect();
  const canvasRect = canvas.getBoundingClientRect();
  // ACT: 画布内容原点在标签列右侧；锚点必须用 trackCanvas 的 rect 换算，不能用整个滚动容器的左边界。
  const labelWidth = canvasRect.left - bodyRect.left + body.scrollLeft;
  const viewportLeft = bodyRect.left + labelWidth;
  const anchorX = anchorClientX ?? viewportLeft + Math.min(Math.max(playheadLeftPx.value - body.scrollLeft, 0), Math.max(1, body.clientWidth - labelWidth));
  const anchorTick = timelinePxToTicks(anchorX - canvasRect.left, pxPerSecond.value, timeline.value.timebase);
  pxPerSecond.value = next;
  void nextTick(() => {
    const scroll = timelineScrollLeftForZoomAnchor({
      anchorTick,
      anchorClientX: anchorX,
      viewportLeft,
      pxPerSecond: next,
      timebase: timeline.value.timebase,
    });
    body.scrollLeft = Math.max(0, Math.min(scroll, body.scrollWidth - body.clientWidth));
    scrollLeft.value = body.scrollLeft;
  });
}

function zoomIn() {
  hasFittedTimeline = true;
  setPxPerSecondAtAnchor(pxPerSecond.value * 1.25);
}

function zoomOut() {
  hasFittedTimeline = true;
  setPxPerSecondAtAnchor(pxPerSecond.value / 1.25);
}

function zoomToFit() {
  hasFittedTimeline = true;
  const body = timelineBodyRef.value;
  const canvas = trackCanvasRef.value;
  const bodyRect = body?.getBoundingClientRect();
  const canvasRect = canvas?.getBoundingClientRect();
  // ACT: 适配宽度要减掉左侧轨道标签列，否则短工程会多出约 210px 的“空白”。
  const labelWidth = body && bodyRect && canvasRect ? canvasRect.left - bodyRect.left + body.scrollLeft : 0;
  const width = Math.max(1, (body?.clientWidth ?? viewportWidth.value) - labelWidth);
  pxPerSecond.value = fitTimelinePxPerSecond(width, layout.value.durationSeconds);
  void nextTick(() => {
    if (body) body.scrollLeft = 0;
    scrollLeft.value = 0;
  });
}

let pendingZoom: { factor: number; clientX: number } | undefined;
let zoomFrame = 0;

function onTimelineWheel(event: WheelEvent) {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  hasFittedTimeline = true;
  pendingZoom = {
    factor: (pendingZoom?.factor ?? 1) * Math.exp(-event.deltaY * 0.002),
    clientX: event.clientX,
  };
  if (zoomFrame) return;
  zoomFrame = requestAnimationFrame(() => {
    const pending = pendingZoom;
    pendingZoom = undefined;
    zoomFrame = 0;
    if (pending) setPxPerSecondAtAnchor(pxPerSecond.value * pending.factor, pending.clientX);
  });
}

function startDragAutoScroll(clientX: number) {
  dragPointerX = clientX;
  if (dragAutoScrollFrame) return;
  const step = () => {
    const body = timelineBodyRef.value;
    if (!body || !dragState.value) {
      dragAutoScrollFrame = 0;
      return;
    }
    const rect = body.getBoundingClientRect();
    const edge = 72;
    if (dragPointerX < rect.left + edge) body.scrollLeft -= 14;
    else if (dragPointerX > rect.right - edge) body.scrollLeft += 14;
    else {
      dragAutoScrollFrame = 0;
      return;
    }
    scrollLeft.value = body.scrollLeft;
    // ACT: 边缘滚动后指针下的 tick 变了，用最后一帧指针重算落位预览，避免鬼影与指针脱节。
    if (lastGesturePointer) {
      handleGestureMove({
        clientX: lastGesturePointer.clientX,
        clientY: lastGesturePointer.clientY,
        preventDefault() {},
      } as PointerEvent);
    }
    dragAutoScrollFrame = requestAnimationFrame(step);
  };
  dragAutoScrollFrame = requestAnimationFrame(step);
}

function stopDragAutoScroll() {
  if (!dragAutoScrollFrame) return;
  cancelAnimationFrame(dragAutoScrollFrame);
  dragAutoScrollFrame = 0;
}

function clipName(clip: TimelineClip) {
  return clip.name || clip.assetRef.assetId;
}

function clipStatus(clipId: string) {
  return lifecycleStates.value[clipId]?.status ?? "ok";
}

function trackDisplayName(track: TimelineTrack, index?: number) {
  return track.name || (index === undefined ? "未命名轨道" : `轨道 ${index + 1}`);
}

/** 轨头开关的可访问名：同时带轨道名与当前状态，键盘焦点可明确知道按下的真实值。 */
function trackToggleLabel(track: TimelineTrack, kind: "hidden" | "muted" | "solo" | "locked", index?: number) {
  const name = trackDisplayName(track, index);
  if (kind === "hidden") return `${name} · 隐藏（${track.hidden ? "已隐藏" : "未隐藏"}），按空格切换`;
  if (kind === "muted") return `${name} · 静音（${track.muted ? "已静音" : "未静音"}），按空格切换`;
  if (kind === "solo") return `${name} · 独听（${track.solo ? "已独听" : "未独听"}），按空格切换`;
  return `${name} · 锁定（${track.locked ? "已锁定" : "未锁定"}），按空格切换`;
}

function setTrackHidden(track: TimelineTrack, hidden: boolean) {
  const before = timeline.value;
  try {
    commitEdit(updateTrackSettings(before, track.id, { hidden }), before, { affectedTrackIds: [track.id] });
    issues.value = [];
  } catch (error) {
    failOperation(error);
  }
}

function setTrackMuted(track: TimelineTrack, muted: boolean) {
  const before = timeline.value;
  try {
    commitEdit(updateTrackSettings(before, track.id, { muted }), before, { affectedTrackIds: [track.id] });
    issues.value = [];
  } catch (error) {
    failOperation(error);
  }
}

function setTrackSolo(track: TimelineTrack, solo: boolean) {
  const before = timeline.value;
  try {
    commitEdit(updateTrackSettings(before, track.id, { solo }), before, { affectedTrackIds: [track.id] });
    issues.value = [];
  } catch (error) {
    failOperation(error);
  }
}

function setTrackLockedUI(track: TimelineTrack, locked: boolean) {
  const before = timeline.value;
  try {
    commitEdit(setTrackLocked(before, track.id, locked), before, { affectedTrackIds: [track.id] });
    if (locked) setSelection(selectedClipIds.value.filter(id => locateClip(timeline.value, id)?.track.id !== track.id), selectedClipId.value);
    issues.value = [];
  } catch (error) {
    failOperation(error);
  }
}

/** 轨道写操作统一入口：回执、历史与自动保存都沿用 commitEdit 的现有链。 */
function commitTrackEdit(next: Timeline, before: Timeline, trackId: string, coalesce = false) {
  commitEdit(next, before, { coalesce, affectedTrackIds: [trackId] });
  issues.value = [];
}

const editingTrackId = ref("");
const trackNameDraft = ref("");

const trackNameFocusId = ref("");
const focusedClipId = ref<string>();

/** 片段游走焦点：整条时间轴只保留一个 Tab 停靠点，方向键在各轨片段间移动。 */
const clipTrackIds = computed(() => layout.value.tracks.map(track => track.clips.map(item => item.clip.id)));
const clipOrderedIds = computed(() => clipTrackIds.value.flat());
const clipFocusModel = computed(() => createClipFocusModel(clipOrderedIds.value, focusedClipId.value));
function clipTabIndex(clipId: string) {
  return clipFocusModel.value.tabIndex(clipId);
}
function clipNarrow(clip: TimelineClip) {
  return clipWidthModel(timelineTicksToPx(clip.duration.ticks, pxPerSecond.value, timeline.value.timebase)).narrow;
}
function clipBadges(clip: TimelineClip) {
  return clipBadgeModel({
    missing: clipStatus(clip.id) === "missing",
    stale: clipStatus(clip.id) === "stale",
    foreign: isForeignClip(clip),
    narrow: clipNarrow(clip),
  });
}
function clipStateOf(clipId: string) {
  const gesture = dragState.value;
  if (gesture?.clipId === clipId && (gesture.lastError || gesture.previewError)) return withIcon(clipStateBadge("invalid"), IconAlertTriangle);
  if (shiftedClipIds.value.has(clipId)) return withIcon(clipStateBadge("shifted"), IconArrowRight);
  if (clipStatus(clipId) === "stale") return withIcon(clipStateBadge("stale"), IconClock);
  return undefined;
}
function withIcon(badge: { "data-state": string; "aria-label": string; icon: string }, icon: unknown) {
  return { ...badge, icon };
}
/** 片段键盘：方向键移动游走焦点，Enter 打开该片段检查器，Shift+F10 打开菜单。 */
function onClipKeydown(event: KeyboardEvent, clip: TimelineClip) {
  const intent = clipKeyIntent({
    key: event.key,
    shiftKey: event.shiftKey,
    clipId: clip.id,
    orderedClipIds: clipOrderedIds.value,
    trackClipIds: clipTrackIds.value,
  });
  if (intent.action === "none") return;
  event.preventDefault();
  if (intent.action === "focus") {
    focusedClipId.value = intent.clipId;
    void nextTick(() => {
      const element = panelElement.value?.querySelector<HTMLElement>(`[data-clip-id="${CSS.escape(intent.clipId)}"]`);
      element?.focus();
    });
    return;
  }
  if (intent.action === "openInspector") {
    openClipInspector(intent.clipId);
    return;
  }
  const element = panelElement.value?.querySelector<HTMLElement>(`[data-clip-id="${CSS.escape(intent.clipId)}"]`);
  const rect = element?.getBoundingClientRect();
  if (rect) openClipMenu({ preventDefault: () => {}, stopPropagation: () => {}, clientX: rect.left + 8, clientY: rect.bottom - 4 } as unknown as PointerEvent, intent.clipId);
}

function startTrackRename(track: TimelineTrack) {
  if (!canWrite.value) return;
  editingTrackId.value = track.id;
  trackNameDraft.value = track.name ?? "";
}

/** 轨名键盘入口：F2/Enter 进入编辑，Esc 保持名称不变并把焦点还给原轨。 */
function onTrackNameKeydown(event: KeyboardEvent, track: TimelineTrack) {
  const intent = trackNameKeyIntent(event.key);
  if (intent === "edit") {
    event.preventDefault();
    startTrackRename(track);
    return;
  }
  if (intent === "cancel") {
    event.preventDefault();
    cancelTrackRename();
    trackNameFocusId.value = track.id;
  }
}

function cancelTrackRename() {
  editingTrackId.value = "";
  trackNameDraft.value = "";
}

/** 行内改名：Enter 或失焦提交，Esc 取消；空名表示移除轨道名。 */
function commitTrackRename(track: TimelineTrack) {
  if (editingTrackId.value !== track.id) return;
  const name = trackNameDraft.value.trim();
  editingTrackId.value = "";
  trackNameDraft.value = "";
  const current = timeline.value.tracks.find(item => item.id === track.id);
  if (!current || name === (current.name ?? "")) return;
  const before = timeline.value;
  try {
    commitTrackEdit(renameTrack(before, track.id, name || null), before, track.id);
  } catch (error) {
    failOperation(error);
  }
}

function focusTrackNameInput(element: unknown) {
  if (!(element instanceof HTMLInputElement)) return;
  element.focus();
  element.select();
}

function moveTrackUI(track: TimelineTrack, delta: -1 | 1) {
  if (!canWrite.value) return;
  const before = timeline.value;
  try {
    commitTrackEdit(moveTrackBy(before, track.id, delta), before, track.id);
  } catch (error) {
    failOperation(error);
  }
}

async function removeTrackUI(track: TimelineTrack) {
  if (!canWrite.value) return;
  const label = track.name || "该轨道";
  const clipCount = track.clips.length;
  try {
    await ElMessageBox.confirm(
      clipCount
        ? `将删除“${label}”及其中 ${clipCount} 个片段；删除后仍可用撤销恢复。`
        : `将删除空轨道“${label}”；删除后仍可用撤销恢复。`,
      "删除轨道",
      { confirmButtonText: "删除轨道", cancelButtonText: "取消", type: "warning" },
    );
  } catch {
    return;
  }
  const before = timeline.value;
  try {
    const result = removeTrack(before, track.id);
    commitTrackEdit(result.timeline, before, track.id);
    setSelection(selectedClipIds.value.filter(id => !!locateClip(timeline.value, id)), selectedClipId.value);
    void refreshLifecycle();
    ElMessage.success("已删除轨道");
  } catch (error) {
    failOperation(error);
  }
}

function trackVolumePercent(track: TimelineTrack) {
  return Math.round((track.volume ?? 1) * 100);
}

function trackOpacityPercent(track: TimelineTrack) {
  return Math.round((track.opacity ?? 1) * 100);
}

function setTrackVolume(track: TimelineTrack, percent: number | undefined) {
  if (percent === undefined || !Number.isFinite(percent)) return;
  const before = timeline.value;
  try {
    commitTrackEdit(updateTrackSettings(before, track.id, { volume: Math.max(0, percent / 100) }), before, track.id, true);
  } catch (error) {
    failOperation(error);
  }
}

function setTrackOpacity(track: TimelineTrack, percent: number | undefined) {
  if (percent === undefined || !Number.isFinite(percent)) return;
  const before = timeline.value;
  try {
    commitTrackEdit(updateTrackSettings(before, track.id, { opacity: Math.min(1, Math.max(0, percent / 100)) }), before, track.id, true);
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

// ACT: 全选只覆盖能证明属于当前画布的资产；其他画布和未归属素材只能手动勾选。
// 手动勾选仍计入批量入轴，但不影响当前画布的全选/半选状态；取消全选时一并清空。
const currentCanvasAssetKeys = computed(() => new Set(assets.value
  .filter(asset => sameCanvasPath(asset.canvasPath, canvasPath.value))
  .map(asset => assetKey(asset))));
const pickedCurrentAssetCount = computed(() => pickedAssetKeys.value
  .filter(key => currentCanvasAssetKeys.value.has(key)).length);
const allCurrentAssetsPicked = computed(() => currentCanvasAssetKeys.value.size > 0
  && pickedCurrentAssetCount.value === currentCanvasAssetKeys.value.size);

function isAssetPicked(asset: TimelineAsset) {
  return pickedAssetKeys.value.includes(assetKey(asset));
}

function toggleAssetPicked(asset: TimelineAsset, checked?: unknown) {
  const key = assetKey(asset);
  const next = typeof checked === "boolean" ? checked : !pickedAssetKeys.value.includes(key);
  pickedAssetKeys.value = next
    ? [...new Set([...pickedAssetKeys.value, key])]
    : pickedAssetKeys.value.filter(item => item !== key);
}

function togglePickAllAssets(checked: unknown) {
  if (checked === true) {
    pickedAssetKeys.value = [...new Set([...pickedAssetKeys.value, ...currentCanvasAssetKeys.value])];
    return;
  }
  clearPickedAssets();
}

function clearPickedAssets() {
  pickedAssetKeys.value = [];
}

watch(batchAssets, list => {
  const available = new Set(list.map(asset => assetKey(asset)));
  // ACT: 切来源/范围重载期间以及编排弹窗打开时保留已选项与用途，不让瞬时空列表清掉编排状态。
  if (!assetsLoading.value && !compositionVisible.value) {
    pickedAssetKeys.value = pickedAssetKeys.value.filter(key => available.has(key));
  }
  let durationUpdated = false;
  for (const [clipId, key] of compositionDefaultMedia) {
    if (!locateClip(timeline.value, clipId)) { compositionDefaultMedia.delete(clipId); continue; }
    const seconds = list.find(asset => assetKey(asset) === key)?.sourceDurationSeconds;
    if (seconds !== undefined && Number.isFinite(seconds) && seconds > 0) {
      compositionDefaultMedia.delete(clipId);
      durationUpdated = true;
    }
  }
  // ACT: 后到的媒体时长只提醒重新编排，不能改变用户已确认的布局或撤销历史。
  if (durationUpdated) ElMessage.info("素材时长已更新，建议重新编排");
});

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
    case "invalid_multicam": return "多机位组不满足约束：请检查组内至少两个角度、切换点在组范围内且首点等于组起点";
    case "invalid_time_map": return "速度曲线控制点不合法：请保证首末点固定、时间与源时间都严格递增、每段倍率在 0.1–10 之间";
    case "invalid_nested": return "嵌套序列片段不合法：请检查嵌套画布归属、层级（最多 3 层）与是否误加效果";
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
  ElMessage.warning(text);
}

// ACT: 撤销历史统一放在 Store：面板切走（卸载）期间 Agent 的批量/单条写入仍会进入同一条历史，
// 重新挂载后撤销能回到批量编辑前；不再依赖 window CustomEvent + 面板局部 history 两套账。
function resetHistory(next: Timeline) {
  timelineStore.resetHistory(next);
}

function replaceCurrentHistory(next: Timeline) {
  timelineStore.replaceCurrentHistory(next);
}

function flushPendingHistory() {
  timelineStore.flushPendingHistory();
}

function applyHistory(index: number) {
  if (!timelineStore.applyHistory(index)) return;
  setSelection(selectedClipIds.value.filter(id => !!locateClip(timeline.value, id)), selectedClipId.value);
  playheadTicks.value = Math.min(playheadTicks.value, layout.value.contentTicks);
  if (!timeline.value.tracks.length) playing.value = false;
  issues.value = [];
  void refreshLifecycle();
}

// ACT: 手动编辑统一经 Store 事务入口：推进草稿版本、记一条历史；保存仍由自动保存链完成。
// 只读/保存冲突/待核对时直接拦在入口，并给琥珀提示，避免界面操作改内存后又被保存链拒绝。
function commitEdit(next: Timeline, before: Timeline, options?: { coalesce?: boolean; affectedClipIds?: readonly string[]; affectedTrackIds?: readonly string[] }) {
  if (followOnly.value) {
    ElMessage.warning("另一个窗口正在编辑此画布，本窗口只读跟随；请先接管编辑");
    return undefined;
  }
  if (readOnly.value || saveConflict.value || reconcileRequired.value) {
    ElMessage.warning(saveFailureMessage.value || "时间轴当前为只读、保存冲突或待核对状态，本次修改没有应用；请先重新载入核对或另存副本");
    return undefined;
  }
  return timelineStore.commitDraftEdit(next, before, options ?? {});
}

/** 用户一操作就撤掉 Agent 视图；只清瞬态提示，不动选择、播放头与草稿。 */
/** 编辑器上下文：按工作区+画布保存播放头、缩放、轨道滚动与复选片段。 */
const editorContexts = new TimelineEditorContextStore();
function timelineContextKey() {
  return { workspace: directory.value, canvasPath: canvasPath.value };
}
function saveEditorContext(key = timelineContextKey()) {
  if (!key.canvasPath) return;
  editorContexts.save(key.workspace, key.canvasPath, {
    clipIds: [...selectedClipIds.value],
    playheadTicks: playheadTicks.value,
    pxPerSecond: pxPerSecond.value,
    trackScrollTop: timelineBodyRef.value?.scrollTop ?? 0,
  });
}
/** 重新激活只恢复仍存在的片段；播放头夹到时间轴范围内。 */
function restoreEditorContext() {
  const key = timelineContextKey();
  if (!key.canvasPath) return;
  const clipIds = timeline.value.tracks.flatMap(track => track.clips.map(clip => clip.id));
  const restored = editorContexts.restore({
    workspace: key.workspace,
    canvasPath: key.canvasPath,
    existingClipIds: clipIds,
    durationTicks: timeline.value.tracks.reduce((max, track) => Math.max(max, ...track.clips.map(clip => clipEnd(clip).ticks), 0), 0),
    minPxPerSecond: timelineMinPxPerSecond,
    maxPxPerSecond: timelineMaxPxPerSecond,
  });
  if (!restored) return;
  selectedClipIds.value = restored.selection;
  selectedClipId.value = restored.selection.at(-1) ?? "";
  playheadTicks.value = restored.playheadTicks;
  pxPerSecond.value = restored.pxPerSecond;
  if (timelineBodyRef.value) timelineBodyRef.value.scrollTop = restored.trackScrollTop;
}

/** 手势期间只排队最新定位，不自动滚动；用户点击提示条才跳转。 */
const viewportHeight = ref(typeof window === "undefined" ? 900 : window.innerHeight);
function syncViewportHeight() { viewportHeight.value = window.innerHeight; }
// ACT: 留白随窗口高度收紧，1280×720 下轨道区域仍留出可见高度。
const panelPadding = computed(() => timelinePanelPadding(viewportHeight.value));
// ACT: 收起预览时舞台高度收紧，轨道区按同一模型获得完整四轨与标尺所需空间。
const editorStageHeight = computed(() => timelineStageHeight(viewportHeight.value, previewCollapsed.value));
const trackAreaHeight = computed(() => timelineTrackAreaHeight({ height: viewportHeight.value, previewCollapsed: previewCollapsed.value }));
const locateQueue = new LocateGestureQueue();
watch(dragState, value => { if (value) locateQueue.beginGesture(); else locateQueue.endGesture(); });
const pendingLocate = ref<{ ticks: number; label?: string } | undefined>(undefined);

function requestLocate(ticks: number, label?: string) {
  const decision = locateQueue.request({ requestId: crypto.randomUUID(), ticks, ...(label ? { label } : {}) });
  if (decision.apply === "now") {
    revealTicks(ticks);
    return;
  }
  // ACT: 拖动/改名/输入中只显示可点击的跳转提示，视口保持不动。
  pendingLocate.value = { ticks, ...(label ? { label } : {}) };
}

function applyPendingLocate() {
  const latest = locateQueue.takeLatest();
  pendingLocate.value = undefined;
  if (latest) revealTicks(latest.ticks);
}

function revealTicks(ticks: number) {
  revealAgentViewRange({ focusRange: { startTicks: ticks, endTicks: ticks + 90000 }, highlightClipIds: [] });
}

function dismissAgentView() {
  if (agentView.value) timelineStore.clearAgentView();
}

type DirectorInsertPreviewCard = {
  previewId: string;
  trackId: string;
  trackLabel: string;
  durationTicks: number;
  durationSeconds: string;
  durationLabel: string;
  filePath: string;
  approved: boolean;
};

/** 从暂存预览里识别导演产物入轨并提取目标轨、时长与文件，供人工批准前核对。 */
function directorInsertPreviewDetails(preview: TimelineStagedPreview) {
  for (const track of preview.next.tracks) {
    const clip = track.clips.find(item => item.metadata?.insertPreviewId === preview.id);
    if (!clip || typeof clip.metadata?.insertArtifactSha256 !== "string") continue;
    const timebase = preview.next.timebase;
    const durationTicks = clip.duration.ticks;
    const seconds = Math.round((durationTicks / timebase) * 1000) / 1000;
    const assetRef = clip.assetRef as { path?: unknown; assetId?: unknown };
    const filePath = typeof assetRef.path === "string" && assetRef.path
      ? assetRef.path
      : typeof assetRef.assetId === "string" ? assetRef.assetId : "";
    return {
      previewId: preview.id,
      trackId: track.id,
      trackLabel: track.name ? `${track.name}（${track.id}）` : `${trackKindLabels[track.kind] ?? track.kind}（${track.id}）`,
      durationTicks,
      durationSeconds: String(seconds),
      durationLabel: formatTimecode(createMediaTime(durationTicks, timebase), preview.next.fps),
      filePath,
    };
  }
  return undefined;
}

/** 面板顶部的导演入轨预览卡片：显示目标轨、时长与文件，批准状态直接读取 Store 记录。 */
const directorInsertPreviews = computed<DirectorInsertPreviewCard[]>(() => {
  previewVersion.value;
  if (!canvasPath.value) return [];
  return timelineStore.listStagedPreviews().flatMap(preview => {
    if (preview.canvasPath !== canvasPath.value) return [];
    const details = directorInsertPreviewDetails(preview);
    if (!details) return [];
    return [{ ...details, approved: !!timelineStore.stagedPreviewApproval(preview.id) }];
  });
});

/** ACT: 批准只认浏览器可信事件；程序触发、合成事件与键盘自动重复都不能签发批准票。 */
function onDirectorInsertApproveClick(previewId: string, event: MouseEvent) {
  if (event.isTrusted !== true) return;
  approveDirectorInsertPreview(previewId);
}

function onDirectorInsertApproveKeydown(previewId: string, event: KeyboardEvent) {
  if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar" && event.code !== "Space") return;
  event.preventDefault();
  if (event.repeat) return;
  if (event.isTrusted !== true) return;
  approveDirectorInsertPreview(previewId);
}

function approveDirectorInsertPreview(previewId: string) {
  const preview = timelineStore.listStagedPreviews().find(item => item.id === previewId);
  if (!preview || preview.canvasPath !== canvasPath.value) return;
  // 同一份预览只能有一张票；已批准后重复按键/点击不再写入。
  if (timelineStore.stagedPreviewApproval(previewId)) return;
  const result = timelineStore.approveStagedPreview(previewId, {
    ...(preview.candidateHash ? { candidateHash: preview.candidateHash } : {}),
    ...(preview.executor?.generation !== undefined ? { generation: preview.executor.generation } : {}),
  });
  if (!result.ok) {
    ElMessage.warning(result.message);
    return;
  }
  ElMessage.success("已批准本次导演入轨预览；提交仍由 Agent 在你确认后单独发起");
}

function onDirectorInsertCancelClick(previewId: string, event: MouseEvent) {
  if (event.isTrusted !== true) return;
  const preview = timelineStore.listStagedPreviews().find(item => item.id === previewId);
  if (!preview || preview.canvasPath !== canvasPath.value) return;
  if (timelineStore.discardStagedPreview(previewId)) ElMessage.info("已取消本次入轨预览并撤回人工批准");
}

/**
 * ACT: 接受建议只认它自己绑定的那份预览：预览失效、过期或命令不一致一律作废并让 Agent 重新生成，
 * 绝不把旧命令重放到当前草稿上——手动编辑永远优先。提交仍走面板既有 commitEdit（同一条历史、同一自动保存）。
 */
/** 建议逐项定位：只滚视口并临时高亮目标片段，不改选区、播放头或草稿版本；Esc 恢复原选区。 */
let suggestionLocateSession: SuggestionLocateSession | undefined;
function locateSuggestion(target: { suggestionId: string; item: SuggestionLocateItem }) {
  const item = target.item;
  suggestionLocateSession ??= new SuggestionLocateSession({
    selection: { clipIds: [...selectedClipIds.value], playheadTicks: playheadTicks.value },
    draftRevision: timelineStore.draftRevision,
  });
  suggestionLocateSession.locate(item);
  const range = { startTicks: item.ticks, endTicks: item.ticks + 90000 };
  revealAgentViewRange({ focusRange: range, highlightClipIds: item.trackId ? [] : [item.targetId] });
  timelineStore.stageAgentView({ highlightClipIds: [item.targetId], highlightTrackIds: item.trackId ? [item.trackId] : [], focusRange: range }, { ttlMs: 15000 });
}

function endSuggestionLocate() {
  suggestionLocateSession = undefined;
  timelineStore.clearAgentView();
}

function acceptSuggestion(suggestionId: string): SuggestionReceipt | undefined {
  const suggestion = pendingSuggestions.value.find(item => item.suggestionId === suggestionId);
  if (!suggestion) return undefined;
  if (!canWrite.value) {
    ElMessage.warning(followOnly.value
      ? "另一个窗口正在编辑此画布，本窗口只读跟随，建议没有应用；请先接管编辑"
      : "时间轴当前不可编辑，建议没有应用；请先处理只读、保存冲突或待核对状态");
    return undefined;
  }
  const decision = decideSuggestionAcceptance({
    previewId: suggestion.previewId,
    commands: suggestion.commands,
    takePreview: previewId => timelineStore.takeStagedPreview(previewId, canvasPath.value),
  });
  if (!decision.ok) {
    timelineStore.removeSuggestion(suggestionId);
    void discardServerSuggestion(suggestionId);
    ElMessage.warning(suggestionAcceptanceMessage(decision.reason));
    return { suggestionId, status: "rejected" };
  }
  const before = timeline.value;
  const receipt = commitEdit(decision.next, before, {
    affectedClipIds: decision.diff?.affectedClipIds,
    affectedTrackIds: decision.diff?.affectedTrackIds,
  });
  if (!receipt) return undefined;
  timelineStore.removeSuggestion(suggestionId);
  void consumeServerSuggestion(suggestionId);
  ElMessage.success("建议已应用到时间轴，可用撤销回退");
  return { suggestionId, status: "applied" };
}

function rejectSuggestion(suggestionId: string): SuggestionReceipt {
  timelineStore.removeSuggestion(suggestionId);
  void discardServerSuggestion(suggestionId);
  return { suggestionId, status: "rejected" };
}

/**
 * ACT: 接受成功后通知服务端消费建议，避免旧建议继续占用账本或被无界面入口再次提交。
 * 文档已落盘、预览已消耗，回执失败不回滚也不打扰用户；服务端建议会按有效期自行过期。
 */
async function consumeServerSuggestion(suggestionId: string) {
  try {
    const response = await fetch("/api/agent/timelineSuggestion/consume", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify({ suggestionId }),
    });
    if (!response.ok) console.warn("[timeline] 建议消费回执未确认：", response.status);
  } catch (error) {
    console.warn("[timeline] 建议消费回执失败，服务端建议会按有效期过期：", error);
  }
}

/** 拒绝后清理服务端进程内建议账本；失败只影响内存回收，用户已经做出的拒绝不回退。 */
async function discardServerSuggestion(suggestionId: string) {
  try {
    await fetch("/api/agent/timelineSuggestion/discard", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify({ suggestionId }),
    });
  } catch {
    // 服务端建议有有效期与容量上限，清理失败不需要打扰用户。
  }
}

function dismissMigrationNotice() {
  timelineStore.migrationNotice = undefined;
}

function undo() {
  flushPendingHistory();
  if (!canUndo.value) return;
  if (!canWrite.value) {
    ElMessage.warning("另一个窗口正在编辑此画布，本窗口只读跟随；请先接管编辑");
    return;
  }
  applyHistory(historyIndex.value - 1);
}

function redo() {
  flushPendingHistory();
  if (!canRedo.value) return;
  if (!canWrite.value) {
    ElMessage.warning("另一个窗口正在编辑此画布，本窗口只读跟随；请先接管编辑");
    return;
  }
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

/** JKL 与剪辑点跳转是离散命令；按住不放不重复触发，避免速度被连续按键叠加。 */
const transportCommands = [
  { id: "timeline.playForward", title: "正向播放（连按加速）", shortcut: "KeyL", run: () => playForward() },
  { id: "timeline.playReverse", title: "倒放", shortcut: "KeyJ", run: () => playReverse() },
  { id: "timeline.pausePlayback", title: "暂停播放", shortcut: "KeyK", run: () => pausePlayback() },
  { id: "timeline.prevEditPoint", title: "跳到上一个剪辑点", shortcut: "ArrowUp", run: () => jumpToEditPoint(-1) },
  { id: "timeline.nextEditPoint", title: "跳到下一个剪辑点", shortcut: "ArrowDown", run: () => jumpToEditPoint(1) },
] as const;
for (const command of transportCommands) {
  commandRegistry.register({
    id: command.id,
    title: command.title,
    shortcut: command.shortcut,
    when: whenTimelineCommand,
    run: context => {
      context.event.preventDefault();
      if (context.event.repeat) return;
      command.run();
    },
  });
}

function togglePlayback() {
  if (!timeline.value.tracks.length) return;
  if (playing.value || framePlaybackDirection.value) {
    pausePlayback();
    return;
  }
  forwardSpeed.value = 1;
  playing.value = true;
}

function stepFrame(direction: -1 | 1) {
  resetPlaybackTransport();
  playing.value = false;
  const frame = frameTicks(timeline.value);
  const max = Math.max(0, layout.value.contentTicks);
  playheadTicks.value = Math.min(max, Math.max(0, playheadTicks.value + direction * frame));
}

/** L：暂停时从 1× 正向起播；播放中连按在 1×→2×→4×→8× 间循环，回到 1× 时交还预览引擎。 */
function playForward() {
  const end = Math.max(0, contentDurationTicks.value);
  if (!timeline.value.tracks.length || end <= 0) return;
  if (playing.value) {
    if (playheadTicks.value >= end) playheadTicks.value = 0;
    forwardSpeed.value = 2;
    startFramePlayback(1);
    return;
  }
  if (framePlaybackDirection.value > 0) {
    const index = forwardSpeeds.indexOf(forwardSpeed.value);
    forwardSpeed.value = forwardSpeeds[(index + 1) % forwardSpeeds.length] ?? 1;
    if (forwardSpeed.value === 1) {
      stopFramePlayback();
      playing.value = true;
      return;
    }
    restartFramePlayback();
    return;
  }
  resetPlaybackTransport();
  if (playheadTicks.value >= end) playheadTicks.value = 0;
  playing.value = true;
}

/** J：从当前位置逐帧回退；已到 0 点或空轴时不启动。 */
function playReverse() {
  if (!timeline.value.tracks.length || contentDurationTicks.value <= 0) return;
  if (framePlaybackDirection.value < 0) return;
  forwardSpeed.value = 1;
  startFramePlayback(-1);
}

function pausePlayback() {
  resetPlaybackTransport();
  playing.value = false;
}

/** 逐帧推进的播放头只由面板计时；预览引擎的 1× 播放不经过这里。 */
function startFramePlayback(direction: 1 | -1) {
  stopFramePlayback();
  const end = Math.max(0, contentDurationTicks.value);
  if (end <= 0) return;
  if (direction > 0 && playheadTicks.value >= end) return;
  if (direction < 0 && playheadTicks.value <= 0) return;
  playing.value = false;
  framePlaybackDirection.value = direction;
  framePlaybackBaseTicks = playheadTicks.value;
  framePlaybackBaseMs = performance.now();
  framePlaybackRaf = requestAnimationFrame(advanceFramePlayback);
}

function restartFramePlayback() {
  const direction = framePlaybackDirection.value;
  if (direction) startFramePlayback(direction);
}

function advanceFramePlayback() {
  framePlaybackRaf = 0;
  const direction = framePlaybackDirection.value;
  if (!direction) return;
  const end = Math.max(0, contentDurationTicks.value);
  if (end <= 0) {
    resetPlaybackTransport();
    return;
  }
  const frame = frameTicks(timeline.value);
  const rate = direction > 0 ? forwardSpeed.value : 1;
  const elapsed = performance.now() - framePlaybackBaseMs;
  const delta = (elapsed / 1000) * timeline.value.timebase * rate * direction;
  const loop = loopEnabled.value ? previewLoopRange.value : undefined;
  const lowerBound = loop?.startTicks ?? 0;
  const upperBound = loop?.endTicks ?? end;
  let next = Math.min(upperBound, Math.max(lowerBound, roundTicksToFrame(framePlaybackBaseTicks + delta, frame)));
  if (loop) {
    // ACT: J/L 逐帧推进在循环窗口内绕回，和预览引擎的循环语义一致。
    if (direction > 0 && framePlaybackBaseTicks + delta >= upperBound) {
      next = lowerBound;
      framePlaybackBaseTicks = lowerBound;
      framePlaybackBaseMs = performance.now();
    } else if (direction < 0 && framePlaybackBaseTicks + delta <= lowerBound) {
      next = upperBound;
      framePlaybackBaseTicks = upperBound;
      framePlaybackBaseMs = performance.now();
    }
  }
  if (next !== playheadTicks.value) playheadTicks.value = next;
  if (!loop && ((direction > 0 && next >= end) || (direction < 0 && next <= 0))) {
    resetPlaybackTransport();
    return;
  }
  framePlaybackRaf = requestAnimationFrame(advanceFramePlayback);
}

function stopFramePlayback() {
  if (framePlaybackRaf) cancelAnimationFrame(framePlaybackRaf);
  framePlaybackRaf = 0;
  framePlaybackDirection.value = 0;
}

/** 速度状态与逐帧播放一起复位；切片段、切画布、卸载和步进时都走这里。 */
function resetPlaybackTransport() {
  stopFramePlayback();
  forwardSpeed.value = 1;
}

function visibleClipBoundaries() {
  const ticks = new Set<number>();
  for (const track of timeline.value.tracks) {
    if (track.hidden) continue;
    for (const clip of track.clips) {
      ticks.add(clip.start.ticks);
      ticks.add(clipEnd(clip).ticks);
    }
  }
  return [...ticks].sort((left, right) => left - right);
}

/** ↑/↓ 跳到最近剪辑点；没有更远的边界时停在 0 或内容末尾，且不改选择。 */
function jumpToEditPoint(direction: -1 | 1) {
  resetPlaybackTransport();
  const boundaries = visibleClipBoundaries();
  const end = Math.max(0, contentDurationTicks.value);
  if (direction > 0) {
    const next = boundaries.find(ticks => ticks > playheadTicks.value);
    playheadTicks.value = next ?? end;
    return;
  }
  const previous = [...boundaries].reverse().find(ticks => ticks < playheadTicks.value);
  playheadTicks.value = previous ?? 0;
}

/** 工具栏「嵌套」可选画布：只列其他有片段的时间轴，避免插入空序列后成片静默为空。 */
const nestedCanvasCandidates = computed(() => collectNestedCanvasCandidates(canvasEntries.value, canvasPath.value));

/** 在播放头插入嵌套序列；一次 insertClip + 一条历史，落位与普通片段一致。 */
function insertNestedClip(command: string | number | object) {
  if (!canWrite.value) return;
  const target = nestedCanvasCandidates.value.find(candidate => candidate.canvasPath === command);
  if (!target) return;
  const before = timeline.value;
  const timebase = before.timebase;
  const frame = frameTicks(before);
  const durationTicks = Math.max(frame, Math.round(defaultClipSeconds.value * timebase));
  try {
    const result = insertClip(before, {
      trackKind: "video",
      assetRef: nestedClipAssetRef(target.canvasPath, target.name),
      name: target.name,
      startTicks: roundTicksToFrame(playheadTicks.value, frame),
      durationTicks,
      mode: insertPush.value ? "auto" : "free",
      allowNewTrack: true,
    });
    if (!commitEdit(result.timeline, before, { affectedClipIds: [result.clipId] })) return;
    setSelection([result.clipId]);
    inspectorOpen.value = true;
    const inserted = locateClip(result.timeline, result.clipId);
    if (inserted) playheadTicks.value = inserted.clip.start.ticks;
    issues.value = [];
    void refreshLifecycle();
    ElMessage.success(`已在播放头插入嵌套序列「${target.name}」；预览显示占位，导出会展开为内部片段`);
  } catch (error) {
    if (error instanceof TimelineOverlapError) {
      issues.value = [];
      ElMessage.warning(error.message);
      return;
    }
    failOperation(error);
  }
}

function addClip() {
  const before = timeline.value;
  try {
    const result = createPlaceholderClip(before, playheadTicks.value);
    // ACT: 跟随窗口不能建片段；commitEdit 已给提示，这里不再继续改选择/播放头。
    if (!commitEdit(result.timeline, before, { affectedClipIds: [result.clipId] })) return;
    setSelection([result.clipId]);
    inspectorOpen.value = true;
    const inserted = locateClip(result.timeline, result.clipId);
    if (inserted) playheadTicks.value = inserted.clip.start.ticks;
    issues.value = [];
    void refreshLifecycle();
    ElMessage.success("已新建文字片段，可在检查器修改名称与时间");
  } catch (error) {
    failOperation(error);
  }
}

function addTrackCommand(command: string | number | object) {
  if (!canWrite.value) return;
  // ACT: 效果轨合成能力未完成，新建入口先关闭；旧工程里的效果轨仍按只读渲染并在导出前提示跳过。
  if (command !== "video" && command !== "audio" && command !== "text") return;
  const before = timeline.value;
  try {
    const result = addTrack(before, command);
    commitEdit(result.timeline, before, { affectedTrackIds: [result.trackId] });
    issues.value = [];
    ElMessage.success(`已添加${trackKindLabels[command]}轨`);
  } catch (error) {
    failOperation(error);
  }
}

function deleteSelected() {
  removeSelectedClips("lift");
}

function rippleDeleteSelected() {
  removeSelectedClips("ripple");
}

function copySelected() {
  const count = copyClips(selectedClipIds.value);
  if (count) ElMessage.success(`已复制 ${count} 段`);
}

function cutSelected() {
  if (!copyClips(selectedClipIds.value)) return;
  removeSelectedClips("lift", "剪切");
}

/** 复制只写剪贴板，不改时间轴；只读或锁轨时也能准备粘贴内容。 */
function copyClips(ids: readonly string[]): number {
  if (!ids.length) return 0;
  const locations = [...ids].flatMap(id => {
    const found = locateClip(timeline.value, id);
    return found ? [{ clip: structuredClone(found.clip), sourceTrackId: found.track.id }] : [];
  });
  if (!locations.length) return 0;
  // ACT: 保存片段内容而不是 id：源片段被删除、换轨或撤销后，剪贴板仍能粘贴出完整片段。
  clipClipboard.value = {
    anchorTicks: Math.min(...locations.map(item => item.clip.start.ticks)),
    snapshots: locations,
  };
  return locations.length;
}

function pasteClipboard() {
  const clipboard = clipClipboard.value;
  if (!clipboard?.snapshots.length) return;
  const before = timeline.value;
  try {
    const offset = Math.max(0, playheadTicks.value - clipboard.anchorTicks);
    const result = pasteClipSnapshots(before, clipboard.snapshots, offset);
    commitEdit(result.timeline, before, { affectedClipIds: result.clipIds, affectedTrackIds: result.affectedTrackIds });
    setSelection(result.clipIds);
    issues.value = [];
    void refreshLifecycle();
  } catch (error) {
    failOperation(error);
  }
}

function duplicateSelected() {
  const ids = [...selectedClipIds.value];
  if (!ids.length) return;
  const before = timeline.value;
  try {
    const result = duplicateClips(before, ids, frameTicks(timeline.value));
    commitEdit(result.timeline, before, { affectedClipIds: result.clipIds });
    setSelection(result.clipIds);
    issues.value = [];
    void refreshLifecycle();
  } catch (error) {
    failOperation(error);
  }
}

function selectAllClips() {
  const locked = timeline.value.tracks.filter(track => track.locked);
  setSelection(timeline.value.tracks.filter(track => !track.locked).flatMap(track => track.clips.map(clip => clip.id)));
  if (locked.length) ElMessage.warning(`已跳过 ${locked.length} 条锁定轨，避免整批操作被拒绝`);
}

function removeSelectedClips(mode: "lift" | "ripple", action: "删除" | "剪切" = "删除") {
  const ids = [...selectedClipIds.value];
  if (!ids.length) return;
  const before = timeline.value;
  try {
    const result = removeClips(before, ids, mode);
    if (!commitEdit(result.timeline, before, { affectedClipIds: result.removedClipIds, affectedTrackIds: result.affectedTrackIds })) return;
    clearSelection();
    issues.value = [];
    void refreshLifecycle();
    ElMessage.success(mode === "ripple" ? `已波纹删除 ${ids.length} 段` : `已${action} ${ids.length} 段`);
  } catch (error) {
    failOperation(error);
  }
}

interface ClipMenuItem {
  id: "split" | "copy" | "cut" | "paste" | "duplicate" | "remove" | "rippleRemove" | "reveal";
  label: string;
  shortcut?: string;
  enabled: boolean;
  reason?: string;
  divided?: boolean;
}

const clipMenuTrack = computed(() => clipMenu.value ? locateClip(timeline.value, clipMenu.value.clipId)?.track : undefined);
const clipMenuClip = computed(() => clipMenu.value ? locateClip(timeline.value, clipMenu.value.clipId)?.clip : undefined);
const clipMenuTitle = computed(() => clipMenuClip.value ? clipName(clipMenuClip.value) : "");

/** 写操作为什么不可用：只读、待核对、未载入、锁轨分别给短标签。 */
function editBlockedLabel(track: TimelineTrack | undefined) {
  if (readOnly.value) return "只读";
  if (saveConflict.value || reconcileRequired.value) return "待核对";
  if (followOnly.value) return "只读跟随";
  if (!canEdit.value) return "未载入";
  if (track?.locked) return "轨道锁定";
  return "";
}

const clipMenuBlockHint = computed(() => {
  if (readOnly.value) return "时间轴当前只读，写操作不可用";
  if (saveConflict.value || reconcileRequired.value) return "保存结果待核对，写操作不可用";
  if (followOnly.value) return "另一个窗口正在编辑此画布，本窗口只读跟随；请先接管编辑";
  if (!canEdit.value) return "时间轴尚未载入，写操作不可用";
  if (clipMenuTrack.value?.locked) return "轨道已锁定，写操作不可用";
  return "";
});

const clipMenuItems = computed<ClipMenuItem[]>(() => {
  const clip = clipMenuClip.value;
  if (!clip) return [];
  const blocked = editBlockedLabel(clipMenuTrack.value);
  const editable = !blocked;
  const frame = frameTicks(timeline.value);
  const splitReady = playheadTicks.value - clip.start.ticks >= frame && clipEnd(clip).ticks - playheadTicks.value >= frame;
  const items: ClipMenuItem[] = [
    { id: "split", label: "在播放头切分", shortcut: "S", enabled: editable && splitReady, reason: blocked || (splitReady ? undefined : "播放头不在片段内") },
    { id: "copy", label: "复制", shortcut: "Ctrl/Cmd+C", enabled: true },
    { id: "cut", label: "剪切", shortcut: "Ctrl/Cmd+X", enabled: editable, reason: blocked || undefined },
  ];
  if (clipClipboard.value?.snapshots.length) items.push({ id: "paste", label: "粘贴", shortcut: "Ctrl/Cmd+V", enabled: editable, reason: blocked || undefined });
  items.push(
    { id: "duplicate", label: "创建副本", shortcut: "Ctrl/Cmd+D", enabled: editable, reason: blocked || undefined, divided: true },
    { id: "remove", label: "删除", shortcut: "Delete", enabled: editable, reason: blocked || undefined, divided: true },
    { id: "rippleRemove", label: "波纹删除", shortcut: "Shift+Delete", enabled: editable, reason: blocked || undefined },
    { id: "reveal", label: "属性 / 定位到检查器", enabled: true, divided: true },
  );
  return items;
});

const pluginActions = shallowRef<PluginActionEntry[]>([]);
const pluginActionBusyKeys = ref<ReadonlySet<string>>(new Set());
let pluginActionCatalogRun = 0;
let pluginActionCatalogController: AbortController | undefined;
let pluginActionsLoadedAt = Number.NEGATIVE_INFINITY;
/** 菜单里的插件动作缓存保持很短：插件启停/卸载没有全局事件，重开菜单就能对齐。 */
const pluginActionsFreshMs = 5_000;

const pluginContext = computed(() => pluginActionContext(timeline.value, selectedClipIds.value, playheadTicks.value));

const emptyPluginMenuItems: PluginActionMenuItem[] = [];
const pluginMenuItems = computed<PluginActionMenuItem[]>(() => {
  if (!clipMenu.value) return emptyPluginMenuItems;
  return buildPluginActionMenuItems(pluginActions.value, pluginContext.value, {
    writeBlockedReason: clipMenuBlockHint.value,
    busyKeys: pluginActionBusyKeys.value,
  });
});

async function refreshPluginActions(options: { force?: boolean } = {}) {
  const run = ++pluginActionCatalogRun;
  pluginActionCatalogController?.abort();
  const controller = new AbortController();
  pluginActionCatalogController = controller;
  try {
    const catalog = await loadPluginTimelineActions({ force: options.force, signal: controller.signal });
    if (run !== pluginActionCatalogRun || controller.signal.aborted) return;
    // ACT: 同名命令只装载一项；插件与内置声明冲突时保留先到的一份并记冲突，不静默覆盖。
    const loaded = loadActionCatalog(catalog.actions.map(action => ({
      source: action.pluginName,
      commandId: action.key,
      label: action.label,
      focus: "clip" as const,
      ...(action.suggestionOnly ? { suggestionOnly: true } : {}),
    })));
    const conflictKeys = new Set(loaded.conflicts.map(conflict => conflict.commandId));
    pluginActions.value = catalog.actions.filter(action => {
      if (!conflictKeys.has(action.key)) return true;
      return loaded.entries.some(entry => entry.commandId === action.key && entry.label === action.label);
    });
    pluginActionsLoadedAt = performance.now();
  } catch (error) {
    // 读取失败不打断面板：保留已有列表，执行前还会强制复核一次。
    if (!controller.signal.aborted && run === pluginActionCatalogRun) console.warn("[timeline] 插件动作列表读取失败：", error);
  } finally {
    if (pluginActionCatalogController === controller) pluginActionCatalogController = undefined;
  }
}

/** 菜单打开时若缓存过期就后台刷新；插件被禁用/卸载后旧动作不会一直留在菜单里。 */
function refreshPluginActionsIfStale() {
  if (pluginActionCatalogController || performance.now() - pluginActionsLoadedAt < pluginActionsFreshMs) return;
  void refreshPluginActions({ force: true });
}

function onPluginActionsChanged() {
  invalidatePluginActions();
  void refreshPluginActions({ force: true });
}

function setPluginActionBusy(key: string, busy: boolean) {
  const next = new Set(pluginActionBusyKeys.value);
  if (busy) next.add(key);
  else next.delete(key);
  pluginActionBusyKeys.value = next;
}

async function runPluginAction(item: PluginActionMenuItem) {
  if (pluginActionBusyKeys.value.has(item.key)) return;
  const entry = pluginActions.value.find(action => action.key === item.key);
  if (!entry) {
    ElMessage.warning("插件动作已更新，请重新打开菜单再试");
    return;
  }
  setPluginActionBusy(item.key, true);
  try {
    const result = await executePluginAction(entry, pluginContext.value, { signal: lifetime.signal });
    // 面板关闭或插件变更会取消在途动作；执行服务已经保证零提交，这里不再打扰用户。
    if (result.code === "cancelled") return;
    // 动作在提交前被移除/停用：立刻重读一次清单，别让已失效的动作继续留在菜单里。
    if (result.code === "disabled") void refreshPluginActions({ force: true });
    if (result.tone === "warning") ElMessage.warning(result.message);
    else ElMessage.success(result.message);
    if (result.code === "applied") {
      issues.value = [];
      void refreshLifecycle();
    }
  } catch (error) {
    // 执行服务会把预期失败转成结果；这里只兜住未预期异常，不把内部细节抛给用户。
    console.warn("[timeline] 插件动作执行异常：", error);
    ElMessage.warning("插件动作没有执行，本次没有修改时间轴；请稍后重试");
  } finally {
    setPluginActionBusy(item.key, false);
  }
}

function handlePluginMenuAction(item: PluginActionMenuItem) {
  closeClipMenu(true);
  void runPluginAction(item);
}

function clipMenuItemIndex(item: PluginActionMenuItem) {
  return clipMenuItems.value.length + pluginMenuItems.value.indexOf(item);
}

function isActivePluginMenuItem(item: PluginActionMenuItem) {
  return clipMenuItemIndex(item) === clipMenuActiveIndex.value;
}

type ClipMenuEntry = { kind: "core"; item: ClipMenuItem } | { kind: "plugin"; item: PluginActionMenuItem };

const clipMenuEntries = computed<ClipMenuEntry[]>(() => [
  ...clipMenuItems.value.map(item => ({ kind: "core" as const, item })),
  ...pluginMenuItems.value.map(item => ({ kind: "plugin" as const, item })),
]);

function clipMenuButtons() {
  return [...(clipMenuRef.value?.querySelectorAll<HTMLButtonElement>("[role='menuitem']") ?? [])];
}

function firstEnabledClipMenuIndex() {
  const index = clipMenuEntries.value.findIndex(entry => entry.item.enabled);
  return index >= 0 ? index : 0;
}

function focusClipMenuItem(index: number) {
  clipMenuActiveIndex.value = index;
  const button = clipMenuButtons()[index];
  if (button && !button.disabled) button.focus({ preventScroll: true });
}

function nextEnabledClipMenuIndex(from: number, delta: 1 | -1) {
  const entries = clipMenuEntries.value;
  if (!entries.length) return from;
  let index = from;
  for (let step = 0; step < entries.length; step += 1) {
    index = (index + delta + entries.length) % entries.length;
    if (entries[index]?.item.enabled) return index;
  }
  return from;
}

/** 右键只切选择、不动播放头，也不进入拖拽手势；左键语义保持原样。 */
function openClipMenu(event: MouseEvent, clipId: string) {
  // 右键 pointerdown 已开菜单时，同一手势的 contextmenu 不再重开。
  if (clipMenu.value?.clipId === clipId && performance.now() - clipMenuOpenedAt < 300) return;
  if (!locateClip(timeline.value, clipId)) return;
  clipMenuOpenedAt = performance.now();
  if (selectedClipIds.value.includes(clipId)) setSelection(selectedClipIds.value, clipId);
  else setSelection([clipId]);
  closeClipMenu();
  clipMenu.value = { clipId, x: event.clientX, y: event.clientY };
  clipMenuLeft.value = event.clientX;
  clipMenuTop.value = event.clientY;
  clipMenuPositioned.value = false;
  clipMenuActiveIndex.value = firstEnabledClipMenuIndex();
  addClipMenuListeners();
  refreshPluginActionsIfStale();
  void nextTick(() => {
    clampClipMenuPosition();
    focusClipMenuItem(clipMenuActiveIndex.value);
  });
}

function clampClipMenuPosition() {
  const element = clipMenuRef.value;
  const state = clipMenu.value;
  if (!element || !state) return;
  const margin = 8;
  const rect = element.getBoundingClientRect();
  clipMenuLeft.value = Math.max(margin, Math.min(state.x, window.innerWidth - rect.width - margin));
  clipMenuTop.value = Math.max(margin, Math.min(state.y, window.innerHeight - rect.height - margin));
  clipMenuPositioned.value = true;
}

// 插件动作异步加载会让菜单变高；条目变化后重新夹取，避免分组超出视口。
watch(() => pluginMenuItems.value.length, () => {
  if (clipMenu.value) void nextTick(clampClipMenuPosition);
});

let clipMenuListenersAttached = false;
let clipMenuOpenedAt = 0;

function onClipMenuPointerDown(event: PointerEvent) {
  if (event.target instanceof Node && clipMenuRef.value?.contains(event.target)) return;
  closeClipMenu();
}

function closeClipMenuByViewportChange() {
  closeClipMenu();
}

function addClipMenuListeners() {
  if (clipMenuListenersAttached) return;
  clipMenuListenersAttached = true;
  document.addEventListener("pointerdown", onClipMenuPointerDown, true);
  window.addEventListener("scroll", closeClipMenuByViewportChange, true);
  window.addEventListener("resize", closeClipMenuByViewportChange);
  window.addEventListener("blur", closeClipMenuByViewportChange);
}

function removeClipMenuListeners() {
  if (!clipMenuListenersAttached) return;
  clipMenuListenersAttached = false;
  document.removeEventListener("pointerdown", onClipMenuPointerDown, true);
  window.removeEventListener("scroll", closeClipMenuByViewportChange, true);
  window.removeEventListener("resize", closeClipMenuByViewportChange);
  window.removeEventListener("blur", closeClipMenuByViewportChange);
}

function closeClipMenu(restoreFocus = false) {
  removeClipMenuListeners();
  if (!clipMenu.value) return;
  clipMenu.value = undefined;
  clipMenuPositioned.value = false;
  if (restoreFocus) void nextTick(() => panelElement.value?.focus({ preventScroll: true }));
}

function onClipMenuKeydown(event: KeyboardEvent) {
  if (!clipMenu.value) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeClipMenu(true);
    return;
  }
  if (event.key === "Tab") {
    event.preventDefault();
    closeClipMenu(true);
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    focusClipMenuItem(nextEnabledClipMenuIndex(clipMenuActiveIndex.value, event.key === "ArrowDown" ? 1 : -1));
    return;
  }
  if (event.key === "Home" || event.key === "End") {
    event.preventDefault();
    const entries = clipMenuEntries.value;
    const enabledIndexes = entries.flatMap((entry, index) => entry.item.enabled ? [index] : []);
    const target = event.key === "Home" ? enabledIndexes[0] : enabledIndexes[enabledIndexes.length - 1];
    focusClipMenuItem(target ?? 0);
    return;
  }
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    const entry = clipMenuEntries.value[clipMenuActiveIndex.value];
    if (!entry?.item.enabled) return;
    if (entry.kind === "core") handleClipMenuAction(entry.item.id);
    else handlePluginMenuAction(entry.item);
  }
}

function handleClipMenuAction(id: ClipMenuItem["id"]) {
  const state = clipMenu.value;
  if (!state) return;
  closeClipMenu(true);
  if (id === "split") splitClipAtPlayhead(state.clipId);
  else if (id === "copy") copySelected();
  else if (id === "cut") cutSelected();
  else if (id === "paste") pasteClipboard();
  else if (id === "duplicate") duplicateSelected();
  else if (id === "remove") deleteSelected();
  else if (id === "rippleRemove") rippleDeleteSelected();
  else if (id === "reveal") revealSelectedInInspector();
}

function openClipInspector(clipId: string) {
  if (!locateClip(timeline.value, clipId)) return;
  setSelection([clipId]);
  inspectorOpen.value = true;
  void nextTick(() => {
    panelElement.value?.querySelector<HTMLElement>("[data-timeline-inspector]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
}

function revealSelectedInInspector() {
  const clipId = selectedClipId.value;
  if (!clipId) return;
  inspectorOpen.value = true;
  void nextTick(() => {
    const root = panelElement.value;
    if (!root) return;
    root.querySelector<HTMLElement>(`.clip[data-clip-id="${CSS.escape(clipId)}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    root.querySelector<HTMLElement>("[data-timeline-inspector]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
}

function seconds(ticks: number) {
  return ticks / timeline.value.timebase;
}

function secondsToTicks(value: number) {
  return roundTicksToFrame(Math.round(value * timeline.value.timebase), frameTicks(timeline.value));
}

function commitInspector(next: Timeline, coalesce: boolean) {
  commitEdit(next, timeline.value, { coalesce });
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

function onSubtitleText(payload: { clipId: string; text: string }) {
  try {
    commitInspector(updateClipSettings(timeline.value, payload.clipId, { text: payload.text }), false);
  } catch (error) {
    inspectorError(error);
  }
}

function onSubtitleSplit(payload: { clipId: string; ticks: number }) {
  const before = timeline.value;
  try {
    const result = splitTextClip(before, payload.clipId, payload.ticks);
    if (!commitEdit(result.timeline, before, { affectedClipIds: [result.leftId, result.rightId] })) return;
    setSelection([result.leftId]);
    issues.value = [];
    void refreshLifecycle();
  } catch (error) {
    failOperation(error);
  }
}

function onSubtitleMerge(payload: { leftClipId: string; rightClipId: string }) {
  const before = timeline.value;
  try {
    const result = mergeTextClips(before, payload.leftClipId, payload.rightClipId);
    if (!commitEdit(result.timeline, before, { affectedClipIds: [result.clipId] })) return;
    if (result.warnings.length) ElMessage.warning(result.warnings.join("；"));
    setSelection([result.clipId]);
    issues.value = [];
    void refreshLifecycle();
  } catch (error) {
    failOperation(error);
  }
}

function onSubtitleFocus(payload: { clipId: string }) {
  setSelection([payload.clipId]);
}

// ACT: 关键帧面板只发命令名与参数，这里走与 Agent 相同的 applyTimelineCommand，再并入一次手动编辑历史。
function onKeyframeCommand(payload: { name: "insertKeyframe" | "updateKeyframe" | "removeKeyframe"; args: Record<string, unknown> }) {
  const clipId = typeof payload.args.clipId === "string" ? payload.args.clipId : "";
  if (!clipId) return;
  const before = timeline.value;
  try {
    const next = applyTimelineCommand(before, payload.name, payload.args, before.timebase);
    commitEdit(next.timeline, before, { affectedClipIds: [clipId] });
  } catch (error) {
    failOperation(error);
  }
}

function onKeyframeSeek(ticks: number) {
  playheadTicks.value = Math.min(Math.max(0, Math.round(ticks)), layout.value.contentTicks);
}

// ACT: 速度曲线面板只发命令名与参数，这里走与 Agent 相同的 applyTimelineCommand，再并入一次手动编辑历史。
function onTimeMapCommand(payload: { name: "updateClipTimeMap"; args: Record<string, unknown> }) {
  const clipId = typeof payload.args.clipId === "string" ? payload.args.clipId : "";
  if (!clipId) return;
  const before = timeline.value;
  try {
    const next = applyTimelineCommand(before, payload.name, payload.args, before.timebase);
    if (!commitEdit(next.timeline, before, { affectedClipIds: [clipId] })) return;
    issues.value = [];
  } catch (error) {
    inspectorError(error);
  }
}

// ACT: 多机位组命令同一条入口；删除组只移除组与切换点，角度片段由命令层保留。
function onMulticamCommand(payload: { name: "updateMulticamGroup" | "setMulticamSwitches" | "removeMulticamGroup"; args: Record<string, unknown> }) {
  const before = timeline.value;
  try {
    const next = applyTimelineCommand(before, payload.name, payload.args, before.timebase);
    if (!commitEdit(next.timeline, before)) return;
    issues.value = [];
    if (payload.name === "removeMulticamGroup") ElMessage.success("多机位组已删除，角度片段保留在时间轴上");
  } catch (error) {
    inspectorError(error);
  }
}

/** 从当前多选创建多机位组：角度顺序按轨道顺序，label 用片段名。 */
function createMulticamGroup() {
  if (!canWrite.value) return;
  const plan = multicamAnglesFromSelection(timeline.value, selectedClipIds.value);
  if (plan.angles.length < 2) {
    ElMessage.warning(plan.error || "至少选择 2 条不同视频轨上的视频或图片片段");
    return;
  }
  const before = timeline.value;
  const name = multicamCreateName.value.trim();
  try {
    const next = applyTimelineCommand(before, "addMulticamGroup", {
      ...(name ? { name } : {}),
      angles: plan.angles,
    }, before.timebase);
    if (!commitEdit(next.timeline, before)) return;
    multicamCreateName.value = "";
    multicamCreateOpen.value = false;
    issues.value = [];
    ElMessage.success("多机位组已创建，可在片段检查器里切换角度");
  } catch (error) {
    inspectorError(error);
  }
}

// ACT: 效果卡拖到片段直接用同一条 addClipEffect 命令，作用范围仍由命令层的 scope 判定兜底。
const effectDragId = ref<string>();
const effectDragOverClipId = ref<string>();
const effectDragOverTrackId = ref<string>();
function startEffectDrag(payload: { effectId: string }) {
  effectDragId.value = payload.effectId;
}
function clearEffectDrag() {
  effectDragId.value = undefined;
  effectDragOverClipId.value = undefined;
}
function draggedEffectScope() {
  return effectDragId.value ? findTimelineEffect(effectDragId.value)?.scope : undefined;
}
function effectDragSupported(clip: TimelineClip, track: TimelineTrack) {
  const scope = draggedEffectScope();
  if (!scope) return false;
  return clipSupportsEffectScope(track.kind, clip.assetRef.kind, scope);
}
/** 可放置的片段在拖动时高亮；类型不匹配的片段不高亮，交给命令层给下一步提示。 */
function effectDropClass(trackId: string, clip: TimelineClip) {
  if (!effectDragId.value) return "";
  const location = locateClip(timeline.value, clip.id);
  const supported = location ? effectDragSupported(clip, location.track) : false;
  if (!supported) return "";
  return effectDragOverClipId.value === clip.id && effectDragOverClipId.value !== "" && effectDragOverTrackId.value === trackId
    ? "effectDropTarget"
    : "effectDropReady";
}
/** 拖拽类型必须来自效果卡：系统文件/素材拖放的 drop 仍要冒泡给行级处理器。 */
function isEffectDragEvent(event: DragEvent) {
  return Array.from(event.dataTransfer?.types ?? []).includes("application/x-easyvideogen-effect");
}

function onEffectDragOver(event: DragEvent, clip: TimelineClip, track: TimelineTrack) {
  if (!isEffectDragEvent(event) && !effectDragId.value) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  effectDragOverClipId.value = clip.id;
  effectDragOverTrackId.value = track.id;
}
function onEffectDragLeave(_event: DragEvent, clip: TimelineClip) {
  if (effectDragOverClipId.value === clip.id) effectDragOverClipId.value = undefined;
}
function onEffectDrop(event: DragEvent, clip: TimelineClip, track: TimelineTrack) {
  const effectId = event.dataTransfer?.getData("application/x-easyvideogen-effect") || effectDragId.value || "";
  // 不是效果拖拽就完全不拦截，把 drop 交回行级素材落位处理。
  if (!effectId && !isEffectDragEvent(event)) return;
  event.preventDefault();
  event.stopPropagation();
  clearEffectDrag();
  if (!effectId) return;
  if (!effectDragSupported(clip, track)) {
    const def = findTimelineEffect(effectId);
    ElMessage.warning(def?.scope === "audio"
      ? `「${def.name}」只作用于片段声音：请拖到音频轨片段或带原声的视频片段`
      : `「${def?.name ?? "该效果"}」只作用于画面：请拖到视频或图片片段`);
    return;
  }
  applyEffectCommand({ name: "addClipEffect", args: { clipId: clip.id, effectId } });
}

// ACT: 效果面板与检查器只发命令名与参数，和关键帧一样走 applyTimelineCommand，再并入一次手动编辑历史。
function applyEffectCommand(payload: { name: TimelineEffectCommandName; args: Record<string, unknown>; coalesce?: boolean }) {
  const clipId = typeof payload.args.clipId === "string" ? payload.args.clipId : "";
  if (!clipId) return;
  const before = timeline.value;
  try {
    const next = applyTimelineCommand(before, payload.name, payload.args, before.timebase);
    commitEdit(next.timeline, before, { coalesce: payload.coalesce === true, affectedClipIds: [clipId] });
    issues.value = [];
  } catch (error) {
    failOperation(error);
  }
}

// ACT: 混音面板只发命令名与参数，和关键帧/效果一样走 applyTimelineCommand，再并入一次手动编辑历史。
function onMixerCommand(payload: { name: AudioMixerCommandName; args: Record<string, unknown>; coalesce?: boolean }) {
  const trackId = typeof payload.args.trackId === "string" ? payload.args.trackId : undefined;
  const before = timeline.value;
  try {
    const next = applyTimelineCommand(before, payload.name, payload.args, before.timebase);
    commitEdit(next.timeline, before, {
      coalesce: payload.coalesce === true,
      ...(trackId ? { affectedTrackIds: [trackId] } : {}),
    });
    issues.value = [];
  } catch (error) {
    inspectorError(error);
  }
}

// ACT: 主效果总线命令与片段效果同构，但作用于最终合成画面，与当前所选片段无关。
function onMasterEffectCommand(payload: { name: MasterEffectCommandName; args: Record<string, unknown>; coalesce?: boolean }) {
  const before = timeline.value;
  try {
    const next = applyTimelineCommand(before, payload.name, payload.args, before.timebase);
    if (!commitEdit(next.timeline, before, { coalesce: payload.coalesce === true })) return;
    issues.value = [];
  } catch (error) {
    inspectorError(error);
  }
}

function setEffectEnabled(row: EffectRow, value: string | number | boolean) {
  const clip = selectedClip.value;
  if (!clip || !effectEditable.value) return;
  applyEffectCommand({ name: "updateClipEffect", args: { clipId: clip.id, effectInstanceId: row.instance.id, enabled: value === true } });
}

// ACT: 非法文件路径会被归一化回落默认，先留在草稿里提示，不提交半截路径。
const effectFileDrafts = ref(new Map<string, string>());

function onEffectFileInput(row: EffectRow, param: TimelineEffectParam, value: string) {
  const resolved = resolveEffectFileInput(effectFileDrafts.value, row, param, value ?? "");
  effectFileDrafts.value = resolved.drafts;
  if (resolved.commit !== null) setEffectParam(row, param, resolved.commit);
}

function setEffectParam(row: EffectRow, param: TimelineEffectParam, value: unknown) {
  const clip = selectedClip.value;
  const def = row.def;
  if (!clip || !def || !effectEditable.value) return;
  if (param.kind === "number" && (typeof value !== "number" || !Number.isFinite(value))) return;
  if (param.kind === "select" && typeof value !== "string") return;
  if (param.kind === "boolean" && typeof value !== "boolean") return;
  if (isFileEffectParam(param) && typeof value !== "string") return;
  const params = mergeEffectParams(def, row.params, param.key, value as number | string | boolean);
  applyEffectCommand({
    name: "updateClipEffect",
    args: { clipId: clip.id, effectInstanceId: row.instance.id, params },
    coalesce: param.kind === "number",
  });
}

function moveEffect(row: EffectRow, rowIndex: number, delta: -1 | 1) {
  const clip = selectedClip.value;
  if (!clip || !effectEditable.value) return;
  const toIndex = rowIndex + delta;
  if (toIndex < 0 || toIndex >= selectedClipEffectRows.value.length) return;
  applyEffectCommand({ name: "moveClipEffect", args: { clipId: clip.id, effectInstanceId: row.instance.id, toIndex } });
}

function removeEffect(row: EffectRow) {
  const clip = selectedClip.value;
  if (!clip || !effectEditable.value) return;
  applyEffectCommand({ name: "removeClipEffect", args: { clipId: clip.id, effectInstanceId: row.instance.id } });
}

const selectedClipIsText = computed(() => selectedClip.value?.assetRef.kind === "text");
const selectedClipTextStyle = computed(() => selectedClip.value?.textStyle);
const selectedClipTextStyleResolved = computed(() => resolveClipSubtitleStyle(timeline.value.subtitleStyle, selectedClipTextStyle.value));

/** 逐条字幕样式：整体替换写入 clip.textStyle；清空字段用 null 删除，回落默认样式。 */
function setClipTextStyle(key: keyof TimelineSubtitleStyle, value: unknown) {
  const clip = selectedClip.value;
  if (!clip || !selectedClipIsText.value) return;
  if (key === "secondaryLine") {
    // ACT: 清空表示「这条不显示副行」；要回到跟随默认样式请点「跟随默认」。
    const next = typeof value === "string" ? value : "";
    const patch: TimelineSubtitleStyle = { ...clip.textStyle };
    if (next) patch.secondaryLine = next;
    else delete patch.secondaryLine;
    applyTimelineCommandSettings(clip.id, { textStyle: patch });
    return;
  }
  // ACT: 清空数字/开关控件会传 null；按「该字段回落默认」处理，而不是写入 null 让整条命令失败。
  const patch: TimelineSubtitleStyle = { ...clip.textStyle };
  if (value === null || value === undefined) delete patch[key];
  else patch[key] = value as never;
  applyTimelineCommandSettings(clip.id, { textStyle: patch });
}

function resetClipTextStyle() {
  const clip = selectedClip.value;
  if (!clip || !selectedClipIsText.value) return;
  applyTimelineCommandSettings(clip.id, { textStyle: null });
}

function applyTimelineCommandSettings(clipId: string, settings: Record<string, unknown>) {
  const before = timeline.value;
  try {
    const next = applyTimelineCommand(before, "updateClipSettings", { clipId, settings }, before.timebase);
    commitEdit(next.timeline, before, { affectedClipIds: [clipId] });
    issues.value = [];
  } catch (error) {
    failOperation(error);
  }
}

function setSubtitleStyle(key: keyof TimelineSubtitleStyle, value: unknown) {
  try {
    // ACT: 清空数字/开关控件会传 null；按「移除该字段」处理，交给 updateSubtitleStyle 回落默认。
    commitInspector(updateSubtitleStyle(timeline.value, { [key]: value === null ? undefined : value } as Partial<TimelineSubtitleStyle>), true);
  } catch (error) {
    inspectorError(error);
  }
}

function markerLeftPx(marker: TimelineMarker) {
  return timelineTicksToPx(marker.ticks.ticks, layout.value.pxPerSecond, timeline.value.timebase);
}

function markerTitle(marker: TimelineMarker) {
  const time = formatSeconds(marker.ticks.ticks / timeline.value.timebase);
  return `${marker.label ? `${marker.label} · ` : ""}${time} · 点击定位，右键删除`;
}

function seekToMarker(marker: TimelineMarker) {
  resetPlaybackTransport();
  playheadTicks.value = Math.min(marker.ticks.ticks, layout.value.contentTicks);
}

function addMarkerAtPlayhead() {
  const before = timeline.value;
  try {
    const result = applyTimelineCommand(before, "addMarker", { atTicks: playheadTicks.value }, before.timebase);
    if (!commitEdit(result.timeline, before)) return;
    issues.value = [];
  } catch (error) {
    failOperation(error);
  }
}

/** 标记删除是不改片段的轻量操作，但仍要二次确认，避免误点右键丢标注。 */
async function removeMarkerUI(marker: TimelineMarker) {
  if (!canWrite.value) return;
  try {
    await ElMessageBox.confirm(
      `删除标记「${marker.label || formatSeconds(marker.ticks.ticks / timeline.value.timebase)}」？不会改动任何片段。`,
      t`删除标记`,
      { confirmButtonText: t`删除`, cancelButtonText: t`取消`, type: "warning" },
    );
  } catch {
    return;
  }
  const before = timeline.value;
  try {
    const result = applyTimelineCommand(before, "removeMarker", { markerId: marker.id }, before.timebase);
    commitEdit(result.timeline, before);
    issues.value = [];
  } catch (error) {
    failOperation(error);
  }
}

function subtitleCommand(command: string) {
  if (command === "import") {
    if (!canWrite.value) return;
    subtitleInput.value?.click();
    return;
  }
  if (command === "asr") {
    void generateSubtitlesFromSelection();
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

const generatingSubtitles = ref(false);
/** 只有选中带声音的视频/音频片段才能转写；文字片段不需要也不能转写。 */
const canGenerateSubtitles = computed(() => {
  const clip = selectedClip.value;
  if (!clip) return false;
  return (clip.assetRef.kind === "video" || clip.assetRef.kind === "audio") && !!clip.assetRef.path;
});

/**
 * 选中片段 ASR 生成字幕：转写结果按 SRT 同一套 cue 导入逻辑一次性落盘，
 * 只产生一笔历史，撤销一次回到转写前。缺少 Whisper 时把服务端的下一步提示原样给用户。
 */
async function generateSubtitlesFromSelection() {
  const clip = selectedClip.value;
  if (!clip || !canvasPath.value || generatingSubtitles.value) return;
  if (!canGenerateSubtitles.value) {
    ElMessage.warning("先选中带声音的视频或音频片段，再生成字幕");
    return;
  }
  try {
    await ElMessageBox.confirm(
      "将用本机 Whisper 转写选中片段，可能需要几分钟并占用 CPU；生成结果会插入文字轨，可用一次撤销回退。",
      "生成字幕",
      { confirmButtonText: "开始转写", cancelButtonText: "取消", type: "warning" },
    );
  } catch {
    return;
  }
  generatingSubtitles.value = true;
  try {
    const response = await fetch("/api/timeline/transcribe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      // ACT: 指定 whisperCli 后不再回退到画布已有字幕，避免把旧字幕重复插一遍；不可用时直接拿 503 的下一步提示。
      body: JSON.stringify({ directory: directory.value, canvasPath: canvasPath.value, clipId: clip.id, providerId: "whisperCli" }),
    });
    const payload = await response.json() as {
      code?: number;
      data?: { providerId?: string; fallback?: boolean; segments?: { startSeconds: number; endSeconds: number; text: string }[] };
      message?: string;
    };
    if (!response.ok || payload.code !== 200) throw new Error(payload.message || "转写没有完成，请检查 Whisper 配置后重试");
    if (payload.data?.fallback === true || (payload.data?.providerId && payload.data.providerId !== "whisperCli")) {
      ElMessage.warning("没有用 Whisper 完成转写，本次没有插入字幕；请先在设置里配置 Whisper 后重试");
      return;
    }
    const segments = payload.data?.segments ?? [];
    if (!segments.length) {
      ElMessage.info(payload.message || "该片段窗口内没有识别到台词，本次没有插入字幕");
      return;
    }
    const cues = segments.map(segment => ({ startSeconds: segment.startSeconds, endSeconds: segment.endSeconds, text: segment.text }));
    const { timeline: next, created } = importSubtitleCues(timeline.value, cues);
    commitInspector(next, false);
    ElMessage.success(`已生成 ${created} 条字幕，可用撤销回退`);
  } catch (error) {
    failOperation(error);
  } finally {
    generatingSubtitles.value = false;
  }
}

async function onSubtitleFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    const parsed = parseSubtitleText(await file.text());
    if (!parsed.cues.length) {
      const detail = parsed.skipped.length ? `；${parsed.skipped.length} 个片段无法解析（${describeSkippedSubtitleCues(parsed.skipped)}）` : "";
      ElMessage.warning(`未解析到字幕条目${detail}`);
      return;
    }
    // ACT: 坏字幕整批不提交：部分导入会让用户误以为字幕完整；先修好文件再整批导入。
    if (parsed.skipped.length) {
      ElMessage.warning(`字幕文件有 ${parsed.skipped.length} 个片段无法解析（${describeSkippedSubtitleCues(parsed.skipped)}），本次整批未导入；请修正后重试`);
      return;
    }
    let cues = parsed.cues;
    // ACT: 超过上限先让用户确认只导入前 maxSubtitleCues 条，仍在整批校验通过后执行。
    if (parsed.truncated) {
      try {
        await ElMessageBox.confirm(
          `字幕文件共 ${parsed.cues.length} 条，超过单次导入上限 ${maxSubtitleCues} 条。是否只导入前 ${maxSubtitleCues} 条？其余条目不会写入时间轴。`,
          "字幕数量超过上限",
          { confirmButtonText: `只导入前 ${maxSubtitleCues} 条`, cancelButtonText: "取消", type: "warning" },
        );
      } catch {
        return;
      }
      cues = parsed.cues.slice(0, maxSubtitleCues);
    }
    const { timeline: next, created } = importSubtitleCues(timeline.value, cues);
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

function audioFadeDisplay(side: "in" | "out") {
  const clip = selectedClip.value;
  if (!clip) return 0;
  if (clip.audioFade) return seconds(side === "in" ? clip.audioFade.fadeIn?.ticks ?? 0 : clip.audioFade.fadeOut?.ticks ?? 0);
  // 字段缺省时导出回退画面转场 fade；检查器显示同一个有效值，避免“显示 0 实际有淡变”。
  if (clip.transition?.kind !== "fade" && clip.transition?.kind !== "dipToBlack") return 0;
  return Math.min(seconds(clip.transition.duration.ticks), seconds(clip.duration.ticks) / 2);
}

function setClipAudioFade(side: "in" | "out", value: number | undefined) {
  const clip = selectedClip.value;
  if (!clip) return;
  const ticks = value === undefined || !Number.isFinite(value) ? 0 : secondsToTicks(Math.max(0, value));
  try {
    // ACT: 首次编辑一侧时把另一侧当前有效值一起写进 audioFade，避免静默清掉画面转场回退的淡变；
    // 物化回退值时按剩余时长夹取，防止“1s+1s 的 2s 片段改成 2s+1s”这类和超时长被整笔拒绝。
    const materialize = !clip.audioFade;
    const otherTicks = materialize
      ? Math.max(0, Math.min(secondsToTicks(audioFadeDisplay(side === "in" ? "out" : "in")), clip.duration.ticks - ticks))
      : secondsToTicks(audioFadeDisplay(side === "in" ? "out" : "in"));
    const patch = clip.audioFade
      ? side === "in" ? { fadeInTicks: ticks } : { fadeOutTicks: ticks }
      : side === "in" ? { fadeInTicks: ticks, fadeOutTicks: otherTicks } : { fadeOutTicks: ticks, fadeInTicks: otherTicks };
    commitInspector(updateClipSettings(timeline.value, clip.id, { audioFade: patch }), true);
  } catch (error) {
    inspectorError(error);
  }
}

function resetClipAudioFade() {
  const clip = selectedClip.value;
  if (!clip) return;
  try {
    // 恢复“跟随画面转场”；显式 audioFade 全部移除。
    commitInspector(updateClipSettings(timeline.value, clip.id, { audioFade: null }), false);
  } catch (error) {
    inspectorError(error);
  }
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

const clipSpeedValue = computed(() => (selectedClip.value ? clipSpeed(selectedClip.value) : 1));

function setClipSpeed(value: number | undefined) {
  const clip = selectedClip.value;
  if (!clip || value === undefined || !Number.isFinite(Number(value))) return;
  try {
    // ACT: 变速会重算时长，连续调节合并成同一条撤销记录；文字/字幕片段由 ops 给出中文拒绝原因。
    commitInspector(updateClipSpeed(timeline.value, clip.id, Number(value)), true);
  } catch (error) {
    inspectorError(error);
  }
}

const selectedSeamRows = computed<TimelineSeamTransition[]>(() => {
  const clip = selectedClip.value;
  if (!clip) return [];
  return (timeline.value.seamTransitions ?? []).filter(seam => seam.leftClipId === clip.id || seam.rightClipId === clip.id);
});

/** 选中片段右侧严格相邻、且还没有接缝转场的下一段；用于「添加转场」入口。 */
const selectedSeamNext = computed<TimelineClip | undefined>(() => {
  const location = selectedLocation.value;
  const clip = selectedClip.value;
  if (!location || !clip || location.track.kind !== "video") return undefined;
  if (clip.assetRef.kind !== "video" && clip.assetRef.kind !== "image") return undefined;
  const endTicks = clip.start.ticks + clip.duration.ticks;
  const next = location.track.clips.find(item => item.start.ticks === endTicks);
  if (!next) return undefined;
  const exists = (timeline.value.seamTransitions ?? []).some(seam => seam.leftClipId === clip.id && seam.rightClipId === next.id);
  return exists ? undefined : next;
});

function seamClip(clipId: string) {
  return locateClip(timeline.value, clipId)?.clip;
}
function seamLeftDuration(seam: TimelineSeamTransition) {
  return seamClip(seam.leftClipId)?.duration.ticks ?? 0;
}
function seamRightDuration(seam: TimelineSeamTransition) {
  return seamClip(seam.rightClipId)?.duration.ticks ?? 0;
}
function seamKindLabel(kind: TimelineSeamTransition["kind"]) {
  return kind === "crossDissolve" ? "交叉溶解" : kind === "wipe" ? "擦除" : "滑动";
}
function seamAlignmentLabel(alignment: TimelineSeamTransition["alignment"] | undefined) {
  return alignment === "start" ? "从接缝开始" : alignment === "end" ? "到接缝结束" : "居中";
}
function runSeamCommand(name: "addSeamTransition" | "updateSeamTransition" | "removeSeamTransition", args: Record<string, unknown>) {
  const before = timeline.value;
  try {
    const next = applyTimelineCommand(before, name, args, before.timebase);
    commitEdit(next.timeline, before);
    issues.value = [];
  } catch (error) {
    inspectorError(error);
  }
}
function addSeamWithNext() {
  const clip = selectedClip.value;
  const next = selectedSeamNext.value;
  if (!clip || !next) return;
  const capTicks = Math.min(clip.duration.ticks, next.duration.ticks);
  const durationTicks = Math.max(frameTicks(timeline.value), Math.min(Math.round(timeline.value.timebase * 0.5), Math.floor(capTicks / 2)));
  runSeamCommand("addSeamTransition", { leftClipId: clip.id, rightClipId: next.id, kind: "crossDissolve", durationTicks });
}
function setSeamField(seam: TimelineSeamTransition, key: "kind" | "alignment" | "direction", value: unknown) {
  // ACT: wipe/slide 必须带 direction；从交叉溶解切过去时不能只提交 kind，否则命令层会拒绝。
  if (key === "kind" && value !== "crossDissolve" && !seam.direction) {
    runSeamCommand("updateSeamTransition", { seamTransitionId: seam.id, kind: value, direction: "left" });
    return;
  }
  runSeamCommand("updateSeamTransition", { seamTransitionId: seam.id, [key]: value });
}
function setSeamDuration(seam: TimelineSeamTransition, value: number | undefined) {
  if (value === undefined || !Number.isFinite(Number(value))) return;
  const durationTicks = Math.max(1, Math.round(Number(value) * timeline.value.timebase));
  runSeamCommand("updateSeamTransition", { seamTransitionId: seam.id, durationTicks });
}
function setSeamEasing(seam: TimelineSeamTransition, value: TimelineEasing) {
  if (!isValidEasing(value)) {
    ElMessage.warning("缓动取值不在允许范围内，请检查贝塞尔控制点");
    return;
  }
  if (sameEasing(seam.easing ?? defaultSeamEasing(seam.kind), value)) return;
  runSeamCommand("updateSeamTransition", { seamTransitionId: seam.id, easing: value });
}
function removeSeam(seam: TimelineSeamTransition) {
  runSeamCommand("removeSeamTransition", { seamTransitionId: seam.id });
}

function setClipReverse(value: boolean) {
  const clip = selectedClip.value;
  if (!clip) return;
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, { reverse: value }), true);
  } catch (error) {
    inspectorError(error);
  }
}

function setClipFreeze(value: boolean) {
  const clip = selectedClip.value;
  if (!clip) return;
  try {
    commitInspector(updateClipSettings(timeline.value, clip.id, { freeze: value }), true);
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

/** 命令层的转场入参只收 durationTicks；存储态的 duration 是 MediaTime，四个字段共用这一份换算。 */
function transitionCommandSettings(transition: TimelineTransition): Record<string, unknown> {
  return {
    kind: transition.kind,
    durationTicks: transition.duration.ticks,
    ...(transition.easing !== undefined ? { easing: transition.easing } : {}),
    ...(transition.direction !== undefined ? { direction: transition.direction } : {}),
  };
}

function commitTransitionSettings(clip: TimelineClip, transition: TimelineTransition, coalesce: boolean) {
  const before = timeline.value;
  try {
    const next = applyTimelineCommand(before, "updateClipSettings", {
      clipId: clip.id,
      settings: { transition: transitionCommandSettings(transition) },
    }, before.timebase);
    commitEdit(next.timeline, before, { coalesce, affectedClipIds: [clip.id] });
    issues.value = [];
  } catch (error) {
    inspectorError(error);
  }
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
    easing: current?.easing ?? defaultTransitionEasing(kind),
    ...(kind === "slide" || kind === "wipe" ? { direction: current?.direction ?? "left" } : {}),
  };
  commitTransitionSettings(clip, transition, false);
}

function setTransitionDuration(value: number | undefined) {
  const clip = selectedClip.value;
  if (!clip?.transition || value === undefined) return;
  const frame = frameTicks(timeline.value);
  const duration = Math.min(clip.duration.ticks, Math.max(frame, secondsToTicks(Number(value))));
  commitTransitionSettings(clip, { ...clip.transition, duration: createMediaTime(duration, timeline.value.timebase) }, true);
}

function setTransitionEasing(value: TimelineEasing) {
  const clip = selectedClip.value;
  if (!clip?.transition) return;
  if (!isValidEasing(value)) {
    ElMessage.warning("缓动取值不在允许范围内，请检查贝塞尔控制点");
    return;
  }
  if (sameEasing(clip.transition.easing ?? defaultTransitionEasing(clip.transition.kind), value)) return;
  commitTransitionSettings(clip, { ...clip.transition, easing: value }, false);
}

function setTransitionDirection(value: string) {
  const clip = selectedClip.value;
  if (!clip?.transition) return;
  commitTransitionSettings(clip, {
    ...clip.transition,
    direction: value as NonNullable<TimelineTransition["direction"]>,
  }, false);
}

function onKeydown(event: KeyboardEvent) {
  dismissAgentView();
  // 轨头更多菜单打开时先处理 Esc/Tab，避免同一次按键被片段快捷键或清空选择消费。
  if (trackMenuTrackId.value) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeTrackMenu(true);
      return;
    }
    if (event.key === "Tab") closeTrackMenu();
  }
  // ACT: 从建议定位进入时，Esc 先恢复原选区再退出定位视图。
  if (event.key === "Escape" && suggestionLocateSession) {
    event.preventDefault();
    suggestionLocateSession.escape();
    endSuggestionLocate();
    return;
  }
  // 菜单内的按键由菜单自己处理；焦点意外落在面板时也要先关闭菜单，避免同一次 Esc 顺带清空选择。
  if (clipMenu.value) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeClipMenu(true);
    } else if (!(event.target instanceof Node) || !clipMenuRef.value?.contains(event.target)) {
      closeClipMenu();
    }
    return;
  }
  const editable = isEditableTarget(event.target);
  if (!editable) {
    const meta = event.metaKey || event.ctrlKey;
    if (meta && event.key.toLowerCase() === "c") {
      event.preventDefault();
      copySelected();
      return;
    }
    if (meta && event.key.toLowerCase() === "v") {
      event.preventDefault();
      pasteClipboard();
      return;
    }
    if (meta && event.key.toLowerCase() === "d") {
      event.preventDefault();
      duplicateSelected();
      return;
    }
    if (meta && event.key.toLowerCase() === "a") {
      event.preventDefault();
      selectAllClips();
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      if (event.shiftKey) rippleDeleteSelected();
      else deleteSelected();
      return;
    }
  }
  // ACT: 拖动中按 Esc 必须取消本次手势（零提交）；此前只清选中，松手仍会提交。
  if (event.key === "Escape" && dragState.value) {
    event.preventDefault();
    event.stopPropagation();
    cancelGesture();
    return;
  }
  if (event.key === "Escape" && marqueeState.value) {
    event.preventDefault();
    cancelMarquee();
    return;
  }
  if (event.key === "Escape" && selectedClipIds.value.length) {
    clearSelection();
    event.preventDefault();
    return;
  }
  commandRegistry.dispatch(event);
}

function focusPanel(event: PointerEvent) {
  dismissAgentView();
  if (!(event.target instanceof Element) || event.target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
  panelElement.value?.focus({ preventScroll: true });
}

function tickFromClientX(clientX: number, element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0) return playheadTicks.value;
  // ACT: 元素就是内容宽度的轨道/画布；横向滚动时 rect.left 为负，换算自然包含 scrollLeft。
  return Math.max(0, timelinePxToTicks(clientX - rect.left, layout.value.pxPerSecond, timeline.value.timebase));
}

function seekPlayhead(event: PointerEvent) {
  const element = playheadScrub?.element;
  if (!element) return;
  const ticks = tickFromClientX(event.clientX, element);
  const max = Math.max(0, layout.value.contentTicks);
  playheadTicks.value = Math.min(max, Math.max(0, roundTicksToFrame(ticks, frameTicks(timeline.value))));
}

function startPlayheadScrub(event: PointerEvent) {
  if (event.button !== 0 || playheadScrub || marqueeState.value) return;
  const element = event.currentTarget as HTMLElement | null;
  if (!element) return;
  // ACT: Shift+拖动空白区画框多选；普通拖动仍是播放头 scrub。
  if (event.shiftKey) {
    marqueeState.value = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, element };
    element.setPointerCapture(event.pointerId);
    selectedAsset.value = undefined;
    playing.value = false;
    updateMarquee(event);
    return;
  }
  playheadScrub = { pointerId: event.pointerId, element };
  beginTimelineDragLayout();
  element.setPointerCapture(event.pointerId);
  // ACT: 点击轨道或标尺表示回到成片；否则资产预览会一直占着右侧画面。
  selectedAsset.value = undefined;
  clearSelection();
  // ACT: 拖动播放头先暂停，定位只写 playheadTicks，seek 交给预览组件的 watch。
  playing.value = false;
  seekPlayhead(event);
}

function movePlayheadScrub(event: PointerEvent) {
  if (marqueeState.value) {
    if (event.pointerId !== marqueeState.value.pointerId) return;
    updateMarquee(event);
    return;
  }
  if (event.pointerId !== playheadScrub?.pointerId) return;
  seekPlayhead(event);
}

function cancelMarquee() {
  const marquee = marqueeState.value;
  if (!marquee) return;
  marqueeState.value = undefined;
  marqueeRect.value = undefined;
  if (marquee.element.hasPointerCapture(marquee.pointerId)) marquee.element.releasePointerCapture(marquee.pointerId);
}

function endPlayheadScrub(event: PointerEvent) {
  const marquee = marqueeState.value;
  if (marquee) {
    if (event.pointerId !== marquee.pointerId) return;
    cancelMarquee();
    return;
  }
  const scrub = playheadScrub;
  if (!scrub || event.pointerId !== scrub.pointerId) return;
  playheadScrub = undefined;
  endTimelineDragLayout();
  if (scrub.element.hasPointerCapture(event.pointerId)) scrub.element.releasePointerCapture(event.pointerId);
}

function updateMarquee(event: PointerEvent) {
  const state = marqueeState.value;
  if (!state) return;
  const left = Math.min(state.startX, event.clientX);
  const top = Math.min(state.startY, event.clientY);
  const right = Math.max(state.startX, event.clientX);
  const bottom = Math.max(state.startY, event.clientY);
  marqueeRect.value = { left, top, width: right - left, height: bottom - top };
  const ids: string[] = [];
  for (const element of document.querySelectorAll<HTMLElement>(".timelinePanel .clip[data-clip-id]")) {
    const rect = element.getBoundingClientRect();
    if (rect.right >= left && rect.left <= right && rect.bottom >= top && rect.top <= bottom) {
      const id = element.dataset.clipId;
      if (id) ids.push(id);
    }
  }
  setSelection(ids, ids[ids.length - 1]);
}

// ACT: 面板卸载时指针可能仍被捕获，主动释放，避免捕获状态留在已销毁的元素上。
function releasePlayheadScrub() {
  cancelMarquee();
  const scrub = playheadScrub;
  if (!scrub) return;
  playheadScrub = undefined;
  endTimelineDragLayout();
  if (scrub.element.hasPointerCapture(scrub.pointerId)) scrub.element.releasePointerCapture(scrub.pointerId);
}

function onAssetDragStart(event: DragEvent, asset: TimelineAsset) {
  const payload: TimelineAssetDragPayload = {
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
  };
  draggingAsset = payload;
  assetDropPreview.value = undefined;
  startTimelineAssetDrag(event, payload);
}

function endAssetDrag() {
  draggingAsset = undefined;
  assetDropPreview.value = undefined;
}

function isDropSurface(target: EventTarget | null) {
  return target instanceof Element && !!target.closest(".timelineBody, .timelineEmpty");
}

// ACT: 落点预览复用 insertClip 的选轨顺序（同类型、未锁定、区间放得下），只算不写；真正分配仍由 insertClip 完成。
function previewAssetDrop(payload: TimelineAssetDragPayload, trackId: string | undefined, startTicks: number): AssetDropPreview {
  const timebase = timeline.value.timebase;
  const frame = frameTicks(timeline.value);
  const durationTicks = Math.max(frame, Math.round((payload.sourceDurationSeconds ?? defaultClipSeconds.value) * timebase));
  const start = Math.max(0, roundTicksToFrame(startTicks, frame));
  const kind = trackKindForAsset(payload.kind);
  const label = payload.name || assetKindLabel(payload.kind);
  const timeLabel = (ticks: number) => formatTimecode(createMediaTime(ticks, timebase), timeline.value.fps);
  const duplicateShot = !!payload.shotId
    && timeline.value.tracks.some(track => track.clips.some(clip => clip.assetRef.shotId === payload.shotId));
  // ACT: 复用合法，提示后照常插入；只说清现状，不拦落点。
  const duplicateHint = duplicateShot ? "；该镜头已在时间轴，可继续插入" : "";
  if (trackId) {
    const track = timeline.value.tracks.find(item => item.id === trackId);
    const error = !track ? "目标轨道不存在"
      : track.locked ? `轨道「${track.name || "未命名"}」已锁定`
        : !isAssetCompatible(track.kind, payload.kind) ? `${trackKindLabels[track.kind]}轨不接受${assetKindLabel(payload.kind)}资产`
          : undefined;
    const plan = track && !error
      ? resolvePlacementPlan(timeline.value, {
        trackId: track.id,
        startTicks: start,
        durationTicks,
        mode: dropMode.value,
        compatible: true,
      })
      : undefined;
    const dropError = error ?? plan?.invalid?.message;
    const dropStart = plan && !plan.invalid ? plan.startTicks : start;
    const trackLabel = track ? `「${track.name || track.id}」 · ` : "";
    const shiftHint = plan && plan.mode === "insert"
      ? `，后移 ${plan.shifts.length} 段`
      : plan && plan.mode === "overwrite"
        ? `，覆盖 ${plan.overwrites?.length ?? 0} 段`
        : "";
    return {
      trackId,
      startTicks: dropStart,
      durationTicks,
      label,
      createsTrack: false,
      ...(dropError ? { error: dropError } : {}),
      hint: `${dropError ?? `松手插入到${trackLabel}${timeLabel(dropStart)}${shiftHint}`}${duplicateHint}`,
    };
  }
  for (const track of timeline.value.tracks) {
    if (track.kind !== kind || track.locked || !isAssetCompatible(track.kind, payload.kind)) continue;
    const plan = resolvePlacementPlan(timeline.value, {
      trackId: track.id,
      startTicks: start,
      durationTicks,
      mode: insertPush.value ? "fit" : "free",
      compatible: true,
    });
    if (plan.invalid) continue;
    return {
      trackId: track.id,
      startTicks: plan.startTicks,
      durationTicks,
      label,
      createsTrack: false,
      hint: `松手插入到「${track.name || track.id}」 · ${timeLabel(plan.startTicks)}${duplicateHint}`,
    };
  }
  // ACT: 拖到时间轴空白区时，没有能放下的同类型轨就自动新建一条，和界面提示保持一致；行内落点仍要求具体轨道。
  return {
    startTicks: start,
    durationTicks,
    label,
    createsTrack: true,
    hint: `松手将新建一条${trackKindLabels[kind]}轨并插入「${label}」${duplicateHint}`,
  };
}

function assetDropGhostStyle() {
  const preview = assetDropPreview.value;
  if (!preview) return {};
  return {
    left: `${pxAt(preview.startTicks)}px`,
    width: `${Math.max(0, timelineTicksToPx(preview.durationTicks, layout.value.pxPerSecond, timeline.value.timebase))}px`,
  };
}

function onTimelineDragOver(event: DragEvent) {
  if (!isTimelineAssetDrag(event)) return;
  if (!isDropSurface(event.target)) {
    assetDropPreview.value = undefined;
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  const payload = draggingAsset;
  const canvas = trackCanvasRef.value;
  if (!payload || !canvas) return;
  assetDropPreview.value = previewAssetDrop(payload, undefined, tickFromClientX(event.clientX, canvas));
}

function onRowDragOver(event: DragEvent, track: TimelineTrack) {
  if (!isTimelineAssetDrag(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  const payload = draggingAsset;
  const lane = (event.currentTarget as HTMLElement).querySelector<HTMLElement>(".trackLane");
  if (!payload || !lane) return;
  assetDropPreview.value = previewAssetDrop(payload, track.id, tickFromClientX(event.clientX, lane));
}

function onRowDrop(event: DragEvent, track: TimelineTrack) {
  if (!isTimelineAssetDrag(event)) return;
  event.preventDefault();
  assetDropPreview.value = undefined;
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
  const startTicks = lane ? roundTicksToFrame(tickFromClientX(event.clientX, lane), frameTicks(timeline.value)) : playheadTicks.value;
  const preview = previewAssetDrop(payload, track.id, startTicks);
  assetDropPreview.value = preview;
  if (preview.error) {
    ElMessage.warning(preview.error);
    return;
  }
  void insertAsset(payload, track.id, startTicks);
}

function onTimelineDrop(event: DragEvent) {
  if (!isTimelineAssetDrag(event) || !isDropSurface(event.target)) return;
  event.preventDefault();
  assetDropPreview.value = undefined;
  const payload = readTimelineAssetDrag(event);
  if (!payload) {
    failOperation(new Error("无法识别拖入的时间轴资产"));
    return;
  }
  const canvas = trackCanvasRef.value;
  const startTicks = canvas ? roundTicksToFrame(tickFromClientX(event.clientX, canvas), frameTicks(timeline.value)) : playheadTicks.value;
  const preview = previewAssetDrop(payload, undefined, startTicks);
  assetDropPreview.value = preview;
  if (preview.error) {
    ElMessage.warning(preview.error);
    return;
  }
  void insertAsset(payload, undefined, startTicks, preview.createsTrack);
}

/** 编排占用或正在探测时，导入入口必须让路；取消或关闭后自动释放。 */
function compositionOccupies() {
  return compositionVisible.value || batchUploading.value;
}

function compositionBlockingImport() {
  if (!compositionOccupies()) return false;
  ElMessage.warning("编排弹窗正在使用，请先完成或取消编排后再导入");
  return true;
}

function openCompositionSettings() {
  if (batchUploading.value || !pickedAssetKeys.value.length) return;
  if (importSession.busy || edlImportDialogVisible.value) {
    ElMessage.warning("正在导入时间轴文件，请等导入完成后再编排");
    return;
  }
  if (loading.value || readOnly.value || saveConflict.value || reconcileRequired.value) {
    ElMessage.warning("当前时间轴不可编辑，请先完成载入或核对保存状态");
    return;
  }
  const available = new Set(batchAssets.value.map(assetKey));
  for (const state of [compositionPurposes.value, compositionSubtitles.value, compositionProbes.value]) {
    for (const key of Object.keys(state)) if (!available.has(key)) delete state[key];
  }
  compositionRun++;
  compositionPreview.value = undefined;
  compositionStage.value = "settings";
  compositionVisible.value = true;
}

function uploadPickedAssets() { openCompositionSettings(); }
function setCompositionPurpose(key: string, purpose: AssetPurpose) {
  compositionPurposes.value[key] = { purpose, order: ++compositionPurposeOrder };
}
function setCompositionSubtitle(key: string, text: string) {
  compositionSubtitles.value[key] = { text, confirmed: false };
}
function confirmCompositionSubtitle(key: string) {
  const subtitle = compositionSubtitles.value[key];
  if (subtitle?.text.trim()) subtitle.confirmed = true;
}
function cancelComposition() {
  compositionRun++;
  batchUploading.value = false;
  compositionVisible.value = false;
  compositionPreview.value = undefined;
}
function backToCompositionSettings() {
  compositionRun++;
  compositionPreview.value = undefined;
  compositionStage.value = "settings";
}

async function generateCompositionPreview() {
  const run = ++compositionRun;
  compositionStage.value = "probing";
  compositionPreview.value = undefined;
  batchUploading.value = true;
  try {
    const rawBasis = compositionCurrentBasis(compositionOptions(false));
    const options = compositionOptions();
    const pending = options.assets.filter(asset => asset.purpose !== "skip"
      && (asset.kind === "video" || asset.kind === "audio") && asset.sourceDurationSeconds === undefined);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (cursor < pending.length && run === compositionRun) {
        const asset = pending[cursor++]!;
        const identity = compositionAssetIdentity(asset as TimelineAsset);
        const seconds = await probeSourceSeconds(asset);
        if (run !== compositionRun) return;
        compositionProbes.value[asset.key] = { identity, seconds };
      }
    }));
    if (run !== compositionRun) return;
    if (rawBasis !== compositionCurrentBasis(compositionOptions(false))) {
      compositionStage.value = "settings";
      ElMessage.warning("编排依据已变化，请重新生成预览");
      return;
    }
    const effective = compositionOptions();
    compositionPreview.value = buildCompositionState(directory.value, effective, timelineStore.draftRevision);
    compositionStage.value = "preview";
  } catch (error) {
    if (run === compositionRun) { compositionStage.value = "settings"; failOperation(error); }
  } finally {
    if (run === compositionRun) batchUploading.value = false;
  }
}

async function saveCompositionResult(count: number, skipped: SkippedAsset[], clipIds: string[]) {
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  const outcome = await timelineStore.saveWithResult();
  if (directory.value !== targetDirectory || canvasPath.value !== targetCanvas) return;
  const suffix = skipped.length ? `；跳过 ${skipped.length} 项，可查看原因` : "";
  let message: string;
  if (outcome.status === "saved") {
    const intact = clipIds.every(id => locateClip(outcome.snapshot, id) && locateClip(timeline.value, id));
    message = intact ? `已编排并保存 ${count} 个素材${suffix}` : "当前时间轴已保存，编排结果已被后续编辑改变";
  } else if (outcome.status === "unknown") message = `已编排 ${count} 个素材，保存结果不明，请重新载入核对${suffix}；${outcome.reason}`;
  else message = `已编排 ${count} 个素材，但尚未保存${suffix}；${outcome.reason}`;
  compositionOutcome.value = { status: outcome.status, message, count, skipped, clipIds };
  if (outcome.status === "saved") ElMessage.success(message);
  else ElMessage.warning(message);
}

async function confirmComposition() {
  const state = compositionPreview.value;
  if (!state?.preview.placements.length || compositionCommitting.value) return;
  if (loading.value || readOnly.value || saveConflict.value || reconcileRequired.value || dragState.value) {
    ElMessage.warning("请先结束当前编辑，并核对时间轴保存状态");
    return;
  }
  compositionCommitting.value = true;
  batchUploading.value = true;
  try {
    const submitted = await submitCompositionPreview(state, compositionCurrentBasis(), async () => {
      // ACT: 先结束上一笔合并历史，再把整批落位作为一笔编辑提交；不能直接替换时间轴对象绕过历史与保存链。
      flushPendingHistory();
      const before = timeline.value;
      const { preview } = state;
      const clipIds = preview.placements.map(item => item.clipId!);
      const trackIds = [...new Set(preview.placements.map(item => item.trackId!))];
      const receipt = commitEdit(preview.candidateTimeline, before, { affectedClipIds: clipIds, affectedTrackIds: trackIds });
      if (!receipt) return false;
      for (const placement of preview.placements) {
        if (placement.asset.durationSource === "default" && ["video", "audio"].includes(placement.asset.kind)) {
          compositionDefaultMedia.set(placement.clipId!, placement.asset.key);
        }
      }
      compositionRun++;
      compositionVisible.value = false;
      compositionPreview.value = undefined;
      const last = preview.placements.at(-1);
      if (last) { selectedClipId.value = last.clipId!; playheadTicks.value = last.actualStartTicks!; }
      issues.value = [];
      void refreshLifecycle();
      await saveCompositionResult(preview.placements.length, preview.skipped, clipIds);
      return true;
    });
    if (submitted.status === "stale") {
      ElMessage.warning("编排依据已变化，已重新生成预览，请再次确认");
      compositionCommitting.value = false;
      batchUploading.value = false;
      await generateCompositionPreview();
    }
  } finally {
    compositionCommitting.value = false;
    batchUploading.value = false;
  }
}

async function retryCompositionSave() {
  const outcome = compositionOutcome.value;
  if (!outcome || compositionCommitting.value) return;
  compositionCommitting.value = true;
  try { await saveCompositionResult(outcome.count, outcome.skipped, outcome.clipIds); }
  finally { compositionCommitting.value = false; }
}

async function insertAsset(payload: TimelineAssetDragPayload, targetTrackId: string | undefined, startTicks: number, allowNewTrack = false) {
  const before = timeline.value;
  const timebase = before.timebase;
  // ACT: 请求时长只记录授权，不作为裁剪上限；源时长未知时先用编辑默认值，探测到真实时长后再回填完整片长。
  const seconds = payload.sourceDurationSeconds ?? defaultClipSeconds.value;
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
      mode: insertPush.value ? "auto" : "free",
      ...(!targetTrackId ? { allowNewTrack } : {}),
    });
    commitEdit(result.timeline, before, { affectedClipIds: [result.clipId] });
    setSelection([result.clipId]);
    const inserted = locateClip(result.timeline, result.clipId);
    if (inserted) playheadTicks.value = inserted.clip.start.ticks;
    issues.value = [];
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
    if (!readOnly.value && !saveConflict.value && !reconcileRequired.value) timelineStore.updateDraftWithoutHistory(next);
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
  if (event.button !== 0 || !canWrite.value) return;
  if (timeline.value.tracks.find(track => track.id === trackId)?.locked) return;
  // ACT: pointerdown 时选中就不再打开检查器，轨道宽度不会在拖动中变化；选中仍延迟到松手（或未移动的点击）。
  beginGesture(event, "move", trackId, clip);
}

/** 右键按下先开菜单；contextmenu 事件只兜底键盘/长按，二者由时间戳去重。 */
function onClipPointerDown(event: PointerEvent, trackId: string, clip: TimelineClip) {
  if (event.button === 2) {
    openClipMenu(event, clip.id);
    return;
  }
  startMove(event, trackId, clip);
}

function startTrim(event: PointerEvent, trackId: string, clip: TimelineClip, mode: "trimIn" | "trimOut") {
  if (event.button !== 0 || !canWrite.value) return;
  if (timeline.value.tracks.find(track => track.id === trackId)?.locked) return;
  beginGesture(event, mode, trackId, clip);
}

function beginGesture(event: PointerEvent, mode: ClipGesture["mode"], trackId: string, clip: TimelineClip) {
  const gesture: ClipGesture = {
    mode,
    clipId: clip.id,
    sourceTrackId: trackId,
    before: timeline.value,
    // ACT: 手势期间 Agent/重载可能替换同一份 timeline；重算/提交前先比对代数，绝不拿旧快照覆盖。
    revision: timelineStore.revision,
    originalClip: structuredClone(clip),
    pointerStartX: event.clientX,
    pointerStartY: event.clientY,
    pxPerSecond: layout.value.pxPerSecond,
    moved: false,
    ...(mode === "move" ? {} : { trimBounds: resolveTrimBounds(timeline.value, clip.id) }),
  };
  // ACT: 按住的片段在多选内时整组移动；组内相对位置不变，松手一次提交、一条撤销。
  if (mode === "move" && selectedClipIds.value.length > 1 && selectedClipIds.value.includes(clip.id)) {
    gesture.groupClipIds = [...selectedClipIds.value];
  }
  dragState.value = gesture;
  beginTimelineDragLayout();
  window.addEventListener("pointermove", handleGestureMove);
  window.addEventListener("pointerup", finishGesture);
  // ACT: 系统取消指针（来电、手势中断）必须回滚，不能走和 pointerup 相同的提交路径。
  window.addEventListener("pointercancel", cancelGesture);
  // ACT: 指针移出窗口后可能收不到 pointerup，窗口失焦时回滚，避免自动滚动一直跑。
  window.addEventListener("blur", cancelGesture);
}

function handleGestureMove(event: PointerEvent) {
  const gesture = dragState.value;
  if (!gesture) return;
  event.preventDefault();
  // ACT: 点选时 1px 抖动不应变成微移；超过 3px 才算拖动。
  if (!gesture.moved && Math.hypot(event.clientX - gesture.pointerStartX, event.clientY - gesture.pointerStartY) < 3) return;
  lastGesturePointer = { clientX: event.clientX, clientY: event.clientY };
  startDragAutoScroll(event.clientX);
  // ACT: 按手势开始时的 px/s 换算；拖动中缩放不改本次位移基准，避免片段跳动。
  const dx = timelinePxToTicks(event.clientX - gesture.pointerStartX, gesture.pxPerSecond, timeline.value.timebase);
  const frame = frameTicks(timeline.value);
  const original = gesture.originalClip;

  if (gesture.mode === "move") {
    const element = document.elementFromPoint(event.clientX, event.clientY);
    const row = element?.closest<HTMLElement>("[data-track-id]");
    const inPanel = !!element?.closest("[data-timeline-panel]");
    const hoveredTrackId = row?.dataset.trackId;
    const blankMode = !hoveredTrackId && inPanel;
    let desired = original.start.ticks + dx;
    if (blankMode && trackCanvasRef.value) {
      desired = tickFromClientX(event.clientX, trackCanvasRef.value);
    }
    const snapped = snapMoveTicks(desired, original, gesture, frame);
    desired = snapped.ticks;
    snapGuideTicks.value = snapped.guide;
    // ACT: 拖到所有轨道下方的空白区时松手新建同类型轨并放入片段；轨道内空白仍按原轨自由落位。
    const lastRowBottom = trackCanvasRef.value
      ? Math.max(0, ...[...trackCanvasRef.value.querySelectorAll(".trackRow")].map(row => row.getBoundingClientRect().bottom))
      : 0;
    const createTrackKind = blankMode && lastRowBottom > 0 && event.clientY > lastRowBottom + 4
      ? trackKindForAsset(original.assetRef.kind)
      : undefined;
    if (createTrackKind) {
      gesture.createTrackKind = createTrackKind;
      gesture.previewTrackId = undefined;
      gesture.previewStartTicks = desired;
      gesture.requestedStartTicks = desired;
      gesture.previewPlan = undefined;
      gesture.previewError = undefined;
      gesture.moved = true;
      gesture.lastError = undefined;
      dragState.value = { ...gesture };
      return;
    }
    gesture.createTrackKind = undefined;
    // ACT: 空白处不再静默换轨，留在原轨按“自由落位”夹到最近合法位。
    const targetTrackId = hoveredTrackId ?? gesture.sourceTrackId;
    const target = timeline.value.tracks.find(track => track.id === targetTrackId);
    gesture.requestedStartTicks = desired;
    gesture.previewTrackId = targetTrackId;
    if (gesture.groupClipIds?.length) {
      // ACT: 整组预览直接跑提交用的同一份 moveClipsInDraft，碰撞后推/换轨/负时间夹取的预览与提交一致。
      gesture.requestedStartTicks = desired;
      gesture.previewTrackId = targetTrackId;
      if (!inPanel || !target) {
        gesture.previewError = "请把片段拖到时间轴内";
        gesture.moved = true;
        dragState.value = { ...gesture };
        return;
      }
      if (!isAssetCompatible(target.kind, original.assetRef.kind)) {
        gesture.previewError = `${target.name || target.id}不接受这类素材`;
        gesture.moved = true;
        dragState.value = { ...gesture };
        return;
      }
      // 约一帧一次重算，避免高频 pointermove 反复克隆整轴；松手提交仍用当前时间轴重算。
      const now = performance.now();
      if (gesture.groupPreviewStarts && gesture.lastPlanAt !== undefined && now - gesture.lastPlanAt < 16) {
        gesture.previewStartTicks = gesture.groupPreviewStarts[gesture.clipId] ?? desired;
        gesture.previewError = undefined;
        gesture.moved = true;
        dragState.value = { ...gesture };
        return;
      }
      gesture.lastPlanAt = now;
      const planMode = dropMode.value;
      try {
        const draft = cloneTimeline(timeline.value);
        const beforeStarts = new Map<string, number>();
        for (const track of timeline.value.tracks) for (const clip of track.clips) beforeStarts.set(clip.id, clip.start.ticks);
        moveClipsInDraft(draft, gesture.groupClipIds, targetTrackId, gesture.clipId, desired, planMode);
        const starts: Record<string, number> = {};
        const shifts: { clipId: string; deltaTicks: number }[] = [];
        for (const track of draft.tracks) {
          for (const clip of track.clips) {
            const before = beforeStarts.get(clip.id);
            if (before === undefined) continue;
            const delta = clip.start.ticks - before;
            if (!delta) continue;
            if (gesture.groupClipIds.includes(clip.id)) starts[clip.id] = clip.start.ticks;
            else shifts.push({ clipId: clip.id, deltaTicks: delta });
          }
        }
        gesture.groupPreviewStarts = starts;
        gesture.previewStartTicks = starts[gesture.clipId] ?? desired;
        gesture.previewPlan = {
          kind: "move",
          trackId: targetTrackId,
          startTicks: desired,
          durationTicks: original.duration.ticks,
          mode: shifts.length ? "insert" : planMode === "overwrite" ? "overwrite" : planMode === "free" ? "free" : "fit",
          shifts,
          overwrites: [],
          affectedClipIds: gesture.groupClipIds,
        };
        gesture.previewError = undefined;
      } catch (error) {
        gesture.previewError = error instanceof Error ? error.message : "整组移动不可落位";
        gesture.previewPlan = undefined;
        gesture.groupPreviewStarts = undefined;
      }
      gesture.moved = true;
      gesture.lastError = undefined;
      dragState.value = { ...gesture };
      return;
    }
    if (!inPanel || !target) {
      gesture.previewStartTicks = desired;
      gesture.previewPlan = undefined;
      gesture.previewError = "请把片段拖到时间轴内";
    } else {
      const planMode = blankMode ? "free" : dropMode.value;
      const plan = resolvePlacementPlan(timeline.value, {
        trackId: target.id,
        startTicks: desired,
        durationTicks: original.duration.ticks,
        mode: planMode,
        movingClipId: gesture.clipId,
        compatible: isAssetCompatible(target.kind, original.assetRef.kind),
      });
      gesture.planMode = planMode;
      gesture.previewPlan = plan;
      gesture.previewStartTicks = plan.invalid ? desired : plan.startTicks;
      gesture.previewError = plan.invalid?.message;
    }
    gesture.moved = true;
    gesture.lastError = undefined;
    dragState.value = { ...gesture };
    return;
  }

  // ACT: 裁剪与移动一致，拖动中只更新预览，不改正式时间轴；松手才 updateClipTrim 提交一次，取消零提交。
  // ACT: 边缘在时间轴上移动 dx tick，源入出点要按片段速度换算成源 tick；1 倍速时与旧行为一致。
  const sourceDx = Math.round(dx * clipSpeed(original));
  if (gesture.mode === "trimIn") {
    const preview = resolveClipTrim(original, "trimIn", original.trimIn.ticks + sourceDx, frame, timeline.value.timebase, gesture.trimBounds);
    gesture.previewTrim = preview;
    gesture.moved = true;
    gesture.lastError = preview.clamp === "start"
      ? gesture.trimBounds?.previousClipId ? "入点已到可调边界（前一片段或源起点）" : "入点不能为负，或片段至少要保留一帧"
      : preview.clamp === "end" ? "入点不能越过出点，片段至少要保留一帧" : undefined;
    dragState.value = { ...gesture };
    return;
  }

  const preview = resolveClipTrim(original, "trimOut", original.trimOut.ticks + sourceDx, frame, timeline.value.timebase, gesture.trimBounds);
  gesture.previewTrim = preview;
  gesture.moved = true;
  gesture.lastError = preview.clamp === "end"
    ? gesture.trimBounds?.nextClipId
      ? "出点已贴到下一片段"
      : `出点不能超过资产时长${original.assetRef.sourceDuration ? `（${formatSeconds((preview.limitTicks ?? original.assetRef.sourceDuration.ticks) / timeline.value.timebase)}）` : ""}`
    : preview.clamp === "start" ? "片段至少要保留一帧" : undefined;
  dragState.value = { ...gesture };
}

function finishGesture(event?: PointerEvent) {
  const gesture = dragState.value;
  if (!gesture) return;
  cleanupGesture();
  commitGesture(gesture, true);
  // ACT: 选中在松手后生效，避免 pointerdown 即改变布局影响本次拖动；修饰键决定单选/加选/切换。
  // 整组移动保留原多选，否则松手后只剩被按住的片段，下一次拖动无法继续整组。
  if (gesture.moved) {
    if (!gesture.groupClipIds?.length) setSelection([gesture.clipId]);
  }
  else if (event && (event.metaKey || event.ctrlKey)) toggleClipSelection(gesture.clipId);
  else if (event?.shiftKey) setSelection([...selectedClipIds.value, gesture.clipId], gesture.clipId);
  else setSelection([gesture.clipId]);
  selectedAsset.value = undefined;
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
  window.removeEventListener("blur", cancelGesture);
  stopDragAutoScroll();
  lastGesturePointer = undefined;
  snapGuideTicks.value = undefined;
  dragState.value = undefined;
  endTimelineDragLayout();
}

function commitGesture(gesture: ClipGesture, commit: boolean) {
  // ACT: 取消（pointercancel）零提交：拖动只改预览，正式时间轴没有被改过；这里也不能把
  // gesture.before 写回去——那会覆盖手势期间 Agent 的写入并触发保存落盘。只清预览与提示。
  if (!commit) {
    issues.value = [];
    return;
  }
  if (gesture.mode === "move") {
    if (!gesture.moved) return;
    if (gesture.createTrackKind) {
      const base = timeline.value;
      const kind = gesture.createTrackKind;
      const startTicks = Math.max(0, Math.round(gesture.requestedStartTicks ?? gesture.previewStartTicks ?? 0));
      const mode = gesture.planMode ?? dropMode.value;
      try {
        const created = addTrack(base, kind);
        const ids = gesture.groupClipIds?.length ? gesture.groupClipIds : [gesture.clipId];
        const moved = moveClips(created.timeline, ids, created.trackId, gesture.clipId, startTicks, mode);
        commitEdit(moved.timeline, base, {
          affectedClipIds: moved.affectedClipIds,
          affectedTrackIds: [...moved.affectedTrackIds, created.trackId],
        });
        issues.value = [];
        void refreshLifecycle();
        ElMessage.success(`已新建${trackKindLabels[kind]}轨并移入片段`);
      } catch (error) {
        issues.value = [];
        failOperation(error);
      }
      return;
    }
    if (gesture.groupClipIds?.length) {
      if (gesture.previewError) {
        issues.value = [];
        ElMessage.warning(gesture.previewError);
        return;
      }
      if (!gesture.previewTrackId) return;
      const base = timeline.value;
      const groupMode = gesture.planMode ?? dropMode.value;
      try {
        const result = moveClips(base, gesture.groupClipIds, gesture.previewTrackId, gesture.clipId, gesture.requestedStartTicks ?? gesture.previewStartTicks ?? 0, groupMode);
        commitEdit(result.timeline, base, { affectedClipIds: result.affectedClipIds, affectedTrackIds: result.affectedTrackIds });
        issues.value = [];
        void refreshLifecycle();
      } catch (error) {
        issues.value = [];
        failOperation(error);
      }
      return;
    }
    if (gesture.previewError) {
      issues.value = [];
      ElMessage.warning(gesture.previewError);
      return;
    }
    if (gesture.previewStartTicks === undefined) return;
    // ACT: 手势期间文档被外部改过（Agent 写入/撤销/重载）时，用同一请求在新时间轴上重算一次；
    // 仍无效才放弃，不用旧计划覆盖新状态。
    const base = timeline.value;
    const mode = gesture.planMode ?? dropMode.value;
    let targetTrackId = gesture.previewTrackId;
    // ACT: 提交传“请求起点”而不是预览收拢后的起点，否则压片段左半会被重新解释成空隙起点。
    let startTicks = gesture.requestedStartTicks ?? gesture.previewStartTicks;
    if (timelineStore.revision !== gesture.revision) {
      const target = base.tracks.find(track => track.id === (targetTrackId ?? gesture.sourceTrackId));
      if (!target) {
        issues.value = [];
        ElMessage.warning("时间轴已在别处修改，本次拖动未应用");
        return;
      }
      const plan = resolvePlacementPlan(base, {
        trackId: target.id,
        startTicks: gesture.requestedStartTicks ?? startTicks,
        durationTicks: gesture.originalClip.duration.ticks,
        mode,
        movingClipId: gesture.clipId,
        compatible: isAssetCompatible(target.kind, gesture.originalClip.assetRef.kind),
      });
      if (plan.invalid) {
        issues.value = [];
        ElMessage.warning(plan.invalid.message);
        return;
      }
      targetTrackId = plan.trackId;
      startTicks = gesture.requestedStartTicks ?? plan.startTicks;
    }
    if (!targetTrackId) return;
    try {
      commitEdit(moveClip(base, gesture.clipId, targetTrackId, startTicks, mode), base, { affectedClipIds: [gesture.clipId], affectedTrackIds: [targetTrackId] });
      issues.value = [];
      void refreshLifecycle();
    } catch (error) {
      // ACT: 提交失败必须回到手势前的完整时间轴，不留拖到一半的数据。
      timeline.value = base;
      failOperation(error);
    }
    return;
  }
  // ACT: 裁剪松手一次提交：用预览值在「手势前」的时间轴上算最终结果，并把整段手势记成一条撤销。
  const preview = gesture.previewTrim;
  const original = gesture.originalClip;
  const changed = !!preview && (preview.startTicks !== original.start.ticks
    || preview.trimInTicks !== original.trimIn.ticks
    || preview.trimOutTicks !== original.trimOut.ticks);
  if (changed && preview) {
    if (timelineStore.revision !== gesture.revision) {
      issues.value = [];
      ElMessage.warning("时间轴已在别处修改，本次裁剪未应用");
      return;
    }
    const base = timeline.value;
    try {
      commitEdit(updateClipTrim(base, gesture.clipId, preview), base, { affectedClipIds: [gesture.clipId] });
      issues.value = [];
      void refreshLifecycle();
    } catch (error) {
      timeline.value = base;
      failOperation(error);
      return;
    }
  }
  if (gesture.lastError) ElMessage.warning(gesture.lastError);
  else issues.value = [];
}

// ACT: 吸附只服务预览位置；候选点来自未隐藏轨道的片段边界、播放头和 0，并返回参考线位置。
// 吸附关闭时只保留原有的帧对齐，不收集目标也不显示参考线。
function snapMoveTicks(desired: number, original: TimelineClip, gesture: ClipGesture, frame: number): { ticks: number; guide?: number } {
  if (!snapEnabled.value) {
    gesture.snapPrevious = undefined;
    return { ticks: Math.max(0, roundTicksToFrame(desired, frame)) };
  }
  const targets = collectSnapTargets(timeline.value, {
    excludeClipIds: gesture.groupClipIds?.length ? gesture.groupClipIds : [gesture.clipId],
    playheadTicks: playheadTicks.value,
    includeZero: true,
  });
  const common = {
    pixelTolerance: snapPixels,
    pxPerSecond: gesture.pxPerSecond,
    timebase: timeline.value.timebase,
    frameTicks: frame,
    targets,
    ...(gesture.snapPrevious ? { previous: gesture.snapPrevious } : {}),
  };
  if (gesture.groupClipIds?.length) {
    // ACT: 组内成员的起点与终点都参与候选，整组按同一 delta 平移，组内相对位置不变。
    const members = gesture.groupClipIds.flatMap(clipId => {
      const location = locateClip(timeline.value, clipId);
      if (!location) return [];
      return [{ startOffsetTicks: location.clip.start.ticks - original.start.ticks, durationTicks: location.clip.duration.ticks }];
    });
    if (!members.length) return { ticks: Math.max(0, roundTicksToFrame(desired, frame)) };
    const result = resolveGroupSnap({ ...common, desiredStartTicks: desired, members });
    const ticks = Math.max(0, roundTicksToFrame(desired + result.deltaTicks, frame));
    gesture.snapPrevious = result.guideTicks !== undefined ? { ticks, targetTicks: result.guideTicks } : undefined;
    return { ticks, ...(result.guideTicks !== undefined ? { guide: result.guideTicks } : {}) };
  }
  const result = resolveSnap({ ...common, desiredTicks: desired });
  const ticks = Math.max(0, roundTicksToFrame(result.ticks, frame));
  gesture.snapPrevious = result.guideTicks !== undefined ? { ticks, targetTicks: result.guideTicks } : undefined;
  return { ticks, ...(result.guideTicks !== undefined ? { guide: result.guideTicks } : {}) };
}

function pxAt(ticks: number) {
  return Math.max(0, timelineTicksToPx(ticks, layout.value.pxPerSecond, timeline.value.timebase));
}

const shiftedClipIds = computed(() => new Set(dragState.value?.previewPlan?.shifts.map(shift => shift.clipId) ?? []));

function shiftOf(clipId: string) {
  return dragState.value?.previewPlan?.shifts.find(shift => shift.clipId === clipId)?.deltaTicks ?? 0;
}

function dragInsertAt(trackId: string) {
  const gesture = dragState.value;
  return gesture?.mode === "move" && gesture.moved && gesture.previewPlan?.trackId === trackId
    ? gesture.previewPlan.insertAtTicks
    : undefined;
}

const dragSummary = computed(() => {
  const gesture = dragState.value;
  if (!gesture || gesture.mode !== "move" || !gesture.moved) return "";
  if (gesture.previewError) return gesture.previewError;
  if (gesture.groupClipIds?.length) return `整组移动 · ${gesture.groupClipIds.length} 段${overwriteMode.value ? " · 覆盖模式" : ""}`;
  const plan = gesture.previewPlan;
  if (!plan) return "";
  if (plan.mode === "insert") {
    const delta = plan.shifts[0]?.deltaTicks ?? 0;
    return `插入 · 后移 ${plan.shifts.length} 段 · +${(delta / timeline.value.timebase).toFixed(2)}s`;
  }
  if (plan.mode === "free") return "自由落位 · 夹到最近空位";
  if (plan.mode === "overwrite") return `覆盖落位 · 影响 ${plan.overwrites?.length ?? 0} 段`;
  return "放到空位";
});

function clipStyle(item: TimelineClipLayout, trackId: string) {
  const gesture = dragState.value;
  const widthPx = item.widthPx;
  // ACT: 整组移动时所有成员按预位移渲染；跨轨幽灵仍由 dragGhost 处理被按住的片段。
  const groupStart = gesture?.mode === "move" ? gesture.groupPreviewStarts?.[item.clip.id] : undefined;
  if (groupStart !== undefined) return { left: `${pxAt(groupStart)}px`, width: `${widthPx}px` };
  if (gesture?.clipId === item.clip.id) {
    if (gesture.mode === "move") {
      const left = gesture.previewStartTicks !== undefined && gesture.previewTrackId === trackId
        ? pxAt(gesture.previewStartTicks)
        : item.leftPx;
      return { left: `${left}px`, width: `${widthPx}px` };
    }
    // ACT: 裁剪手势只重排预览的起点/宽度，正式时间轴在松手时才换新对象。
    const trim = gesture.previewTrim;
    if (trim) {
      const start = pxAt(trim.startTicks);
      const end = pxAt(trim.startTicks + trim.durationTicks);
      return { left: `${start}px`, width: `${Math.max(0, end - start)}px` };
    }
  }
  const delta = shiftOf(item.clip.id);
  if (delta) {
    return { left: `${pxAt(item.clip.start.ticks + delta)}px`, width: `${widthPx}px` };
  }
  return { left: `${item.leftPx}px`, width: `${widthPx}px` };
}

// ACT: 裁剪预览期间标签跟随预览值，避免片段已变形但时长文字还是旧值。
function clipTimeLabel(item: TimelineClipLayout) {
  const gesture = dragState.value;
  const trim = gesture?.clipId === item.clip.id && gesture.mode !== "move" ? gesture.previewTrim : undefined;
  const shift = shiftOf(item.clip.id);
  if (!trim && shift) {
    const timebase = timeline.value.timebase;
    return `${formatTimecode(createMediaTime(item.clip.start.ticks + shift, timebase), timeline.value.fps)} · ${item.durationLabel}`;
  }
  if (!trim) return `${item.startLabel} · ${item.durationLabel}`;
  const timebase = timeline.value.timebase;
  return `${formatTimecode(createMediaTime(trim.startTicks, timebase), timeline.value.fps)} · ${formatTimecode(createMediaTime(trim.durationTicks, timebase), timeline.value.fps)}`;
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
    left: `${pxAt(gesture.previewStartTicks ?? 0)}px`,
    width: `${timelineTicksToPx(gesture.originalClip.duration.ticks, layout.value.pxPerSecond, timeline.value.timebase)}px`,
  };
}

function restoreSelectedNaturalDuration() {
  const location = selectedLocation.value;
  if (!location) return;
  const before = timeline.value;
  try {
    commitEdit(restoreNaturalClipDuration(before, location.clip.id), before, { affectedClipIds: [location.clip.id] });
    issues.value = [];
    void refreshLifecycle();
  } catch (error) {
    failOperation(error);
  }
}

function splitSelected() {
  const location = selectedLocation.value;
  if (!location) return;
  splitClipAtPlayhead(location.clip.id);
}

function splitClipAtPlayhead(clipId: string) {
  const before = timeline.value;
  try {
    const result = splitClipAt(before, clipId, playheadTicks.value);
    if (!commitEdit(result.timeline, before, { affectedClipIds: [result.leftId, result.rightId] })) return;
    setSelection([result.leftId]);
    issues.value = [];
    void refreshLifecycle();
    ElMessage.success("已在播放头处切分片段");
  } catch (error) {
    failOperation(error);
  }
}

let reloadRun = 0;
async function reload(force = false) {
  if (force) cancelComposition();
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  if (!targetDirectory || !targetCanvas) {
    loading.value = false;
    ElMessage.warning("请先打开画布");
    return;
  }
  const run = ++reloadRun;
  loading.value = true;
  issues.value = [];
  flushPendingHistory();
  let loaded = false;
  try {
    await timelineStore.open(targetDirectory, targetCanvas, lifetime.signal, force);
    if (lifetime.signal.aborted || run !== reloadRun || directory.value !== targetDirectory || canvasPath.value !== targetCanvas) return;
    clearSelection();
    playheadTicks.value = 0;
    playing.value = false;
    resetPlaybackTransport();
    closeClipMenu();
    // ACT: 撤销历史由 Store 在真正读盘/强制重载时重置；同一画布重复挂载（面板切走再回来）
    // 不能清空历史，否则面板未挂载期间 Agent 的编辑无法撤销。
    loaded = true;
    // ACT: 面板就绪后按原画布重新预览被保留的导演入轨请求；只重新预览，不自动批准或确认。
    void resumePendingDirectorInsertPreview(targetCanvas);
    if (force) {
      compositionOutcome.value = undefined;
      compositionDefaultMedia.clear();
    }
    if (issues.value.length) ElMessage.warning("时间轴快照格式无效，已回退为空时间轴");
  } catch (error) {
    if (lifetime.signal.aborted || run !== reloadRun) return;
    ElMessage.warning(report(error));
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
    commitEdit(source.timeline, timeline.value);
    clearSelection();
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

/**
 * 接管编辑：另一个窗口立即转为只读跟随，本窗口重新读取磁盘后再解除只读。
 * ACT: 先确认再接管，避免用户在半懂状态下覆盖另一个窗口尚未同步的修改。
 */
async function takeOverEditing() {
  try {
    await ElMessageBox.confirm(
      "接管后另一个窗口会立即转为只读跟随，本窗口将重新读取磁盘上的最新时间轴；另一个窗口未保存的修改会被丢弃。",
      "接管编辑",
      { type: "warning", confirmButtonText: "接管编辑", cancelButtonText: "取消" },
    );
  } catch {
    return;
  }
  if (!timelineStore.takeOverWriteAuthority()) {
    ElMessage.warning("接管编辑没有完成，请稍后再试");
    return;
  }
  await reload(true);
  ElMessage.success("已接管编辑，本窗口现在可以修改时间轴");
}

async function reloadFromDisk() {
  if (saveConflict.value || reconcileRequired.value) {
    // ACT: 待核对时重新载入会替换未确认的内存内容，先让用户明确确认；成功读取即解除阻断。
    const text = reconcileRequired.value && !saveConflict.value
      ? "将重新读取磁盘中的时间轴以核对上次保存结果，当前未确认的内容会被替换。是否继续？"
      : "将重新读取磁盘中的时间轴，替换当前内容。未保存的修改会丢失；如需保留，请先另存副本。";
    try {
      await ElMessageBox.confirm(text, reconcileRequired.value && !saveConflict.value ? "重新载入核对" : workspaceConflictActions.reload, {
        type: "warning",
        confirmButtonText: "重新加载",
        cancelButtonText: "取消",
      });
    } catch (error) {
      if (error !== "cancel" && error !== "close") ElMessage.warning(error instanceof Error ? error.message : "重新加载时间轴失败");
      return;
    }
  }
  await reload(true);
}

const exportingFcpxml = ref(false);
const importingOtio = ref(false);
const importingFcpxml = ref(false);
const importingEdl = ref(false);
const edlImportDialogVisible = ref(false);
/** 导入会话：四个按钮共享同一个忙碌判定，最多一个确认框。 */
const importSession = new ImportSession();
type ImportAttempt = Extract<ReturnType<typeof dispatchImport>, { accepted: true }>;
/** EDL 先选帧率再确认，令牌从选文件一直持有到取消或确认结束。 */
let edlImportAttempt: ImportAttempt | undefined;
const edlPendingText = ref("");
const edlPendingTarget = ref<TimelineImportTarget>();
const edlChoiceId = ref<EdlFrameRateChoiceId>("timeline");
const edlDropFrameWarning = computed(() => {
  if (!edlPendingText.value) return undefined;
  return edlDropFrameNotice(edlPendingText.value, resolveEdlImportOptions(edlChoiceId.value, timeline.value.fps).dropFrame);
});
const importingMlt = ref(false);
const otioInput = ref<HTMLInputElement>();
const fcpxmlInput = ref<HTMLInputElement>();
const edlInput = ref<HTMLInputElement>();
const mltInput = ref<HTMLInputElement>();

async function exportFcpxml() {
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  if (!targetDirectory || !targetCanvas || exportingFcpxml.value) return;
  try {
    await timelineStore.flushSave();
    exportingFcpxml.value = true;
    const result = await exportTimelineFcpxmlFile({
      directory: targetDirectory,
      canvasPath: targetCanvas,
      ...(timelineStore.documentRevision?.() ? { expectedTimelineRevision: timelineStore.documentRevision() } : {}),
    });
    ElMessage.success(result.warnings.length ? `FCPXML 已导出：${result.path}（${result.warnings.join("；")}）` : `FCPXML 已导出：${result.path}`);
  } catch (error) {
    ElMessage.warning(report(error));
  } finally {
    exportingFcpxml.value = false;
  }
}

async function exportOtio() {
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  if (!targetDirectory || !targetCanvas || exportingOtio.value) return;
  try {
    await timelineStore.flushSave();
    exportingOtio.value = true;
    const result = await exportTimelineOtioFile({
      directory: targetDirectory,
      canvasPath: targetCanvas,
      ...(timelineStore.documentRevision?.() ? { expectedTimelineRevision: timelineStore.documentRevision() } : {}),
    });
    ElMessage.success(result.warnings.length ? `OTIO 已导出：${result.path}（${result.warnings.join("；")}）` : `OTIO 已导出：${result.path}`);
  } catch (error) {
    ElMessage.warning(report(error));
  } finally {
    exportingOtio.value = false;
  }
}

async function exportEdl() {
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  if (!targetDirectory || !targetCanvas || exportingEdl.value) return;
  try {
    await timelineStore.flushSave();
    exportingEdl.value = true;
    const result = await exportTimelineEdlFile({
      directory: targetDirectory,
      canvasPath: targetCanvas,
      ...(timelineStore.documentRevision?.() ? { expectedTimelineRevision: timelineStore.documentRevision() } : {}),
    });
    ElMessage.success(result.warnings.length ? `EDL 已导出：${result.path}（${result.warnings.join("；")}）` : `EDL 已导出：${result.path}`);
  } catch (error) {
    ElMessage.warning(report(error));
  } finally {
    exportingEdl.value = false;
  }
}

async function exportMlt() {
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  if (!targetDirectory || !targetCanvas || exportingMlt.value) return;
  try {
    await timelineStore.flushSave();
    exportingMlt.value = true;
    const result = await exportTimelineMltFile({
      directory: targetDirectory,
      canvasPath: targetCanvas,
      ...(timelineStore.documentRevision?.() ? { expectedTimelineRevision: timelineStore.documentRevision() } : {}),
    });
    ElMessage.success(result.warnings.length ? `MLT 已导出：${result.path}（${result.warnings.join("；")}）` : `MLT 已导出：${result.path}`);
  } catch (error) {
    ElMessage.warning(report(error));
  } finally {
    exportingMlt.value = false;
  }
}

interface ImportedExchangeResult {
  timeline: Timeline;
  warnings: string[];
  clipCount: number;
  trackCount: number;
}

/** 当前导入目标上下文：解析/确认前后都用它复核冻结目标是否仍然有效。 */
function currentImportContext() {
  return {
    directory: directory.value,
    canvasPath: canvasPath.value,
    draftSessionId: timelineStore.draftSessionId,
    draftRevision: timelineStore.draftRevision,
  };
}

function staleImportNotice(stale: "canvas-switched" | "draft-changed") {
  return stale === "canvas-switched"
    ? "导入期间已切换画布，本次没有替换；请重新选择文件导入"
    : "导入期间时间轴已被修改，本次没有替换；请重新导入";
}

/** 导入结果替换时间轴：确认后一次性提交，可整笔撤销；返回是否已替换。 */
async function replaceTimelineFromImport(imported: ImportedExchangeResult, format: string, lostAbilities: string, target: TimelineImportTarget) {
  // ACT: 确认前后都复核冻结目标；切画布/时间轴已变动时不再弹确认，也不落盘。
  const beforeConfirm = staleImportReason(target, currentImportContext());
  if (beforeConfirm) {
    ElMessage.warning(staleImportNotice(beforeConfirm));
    return false;
  }
  const warningText = imported.warnings.length ? `；需要注意：${imported.warnings.join("；")}` : "";
  try {
    await ElMessageBox.confirm(
      `将用这份 ${format} 的 ${imported.trackCount} 条轨道、${imported.clipCount} 个片段替换当前时间轴。替换后可用撤销回退；${lostAbilities}${warningText}`,
      `导入 ${format}`,
      { type: "warning", confirmButtonText: "替换时间轴", cancelButtonText: "取消" },
    );
  } catch {
    return false;
  }
  const stale = staleImportReason(target, currentImportContext());
  if (stale) {
    ElMessage.warning(staleImportNotice(stale));
    return false;
  }
  const before = timeline.value;
  // ACT: 保留当前时间轴的 id/name 作为工程身份；内容（轨道、片段、timebase、fps）以导入结果为准。
  const next: Timeline = {
    ...imported.timeline,
    id: before.id,
    ...(before.name !== undefined ? { name: before.name } : {}),
  };
  if (!commitEdit(next, before)) return false;
  // 替换后旧选择/播放头可能指向已不存在的片段，按现时间轴收敛到合法范围。
  setSelection(selectedClipIds.value, selectedClipId.value);
  playheadTicks.value = Math.min(playheadTicks.value, layout.value.contentTicks);
  if (!timeline.value.tracks.length) playing.value = false;
  issues.value = [];
  return true;
}

/** 交换菜单统一分发：导入/导出各四项，行为等价于原按钮。 */
function exchangeCommand(command: string) {
  switch (command) {
    case "exportOtio": void exportOtio(); return;
    case "exportFcpxml": void exportFcpxml(); return;
    case "exportEdl": void exportEdl(); return;
    case "exportMlt": void exportMlt(); return;
    case "importOtio": chooseOtioFile(); return;
    case "importFcpxml": chooseFcpxmlFile(); return;
    case "importEdl": chooseEdlFile(); return;
    case "importMlt": chooseMltFile(); return;
    default: return;
  }
}

function chooseOtioFile() {
  if (importSession.busy || !canWrite.value || compositionBlockingImport()) return;
  otioInput.value?.click();
}

/** 导入 OTIO：读取、解析、请求和确认都在同一令牌区间内，成功或失败都由当前令牌释放。 */
async function onOtioFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  const importTarget = createTimelineImportTarget({
    directory: targetDirectory,
    canvasPath: targetCanvas,
    draftSessionId: timelineStore.draftSessionId,
    draftRevision: timelineStore.draftRevision,
  });
  if (!file || !targetDirectory || !targetCanvas) return;
  if (compositionBlockingImport()) return;
  // ACT: 同一时刻只接受一个导入；新导入或切画布会作废旧响应，避免确认框叠加。
  const attempt = dispatchImport(importSession, "otio");
  if (!attempt.accepted) {
    ElMessage.warning("正在导入另一个时间轴文件，请等它完成后再试");
    return;
  }
  try {
    let otioDocument: unknown;
    try {
      otioDocument = JSON.parse(await file.text());
    } catch {
      ElMessage.warning("选择的文件不是合法 JSON，请确认导出的是 OpenTimelineIO JSON 后重试");
      return;
    }
    if (!attempt.isCurrent()) return;
    importingOtio.value = true;
    try {
      const response = await fetch("/api/timeline/importOtio", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
        body: JSON.stringify({ directory: targetDirectory, canvasPath: targetCanvas, otio: otioDocument }),
      });
      const body = await response.json().catch(() => undefined) as { code?: number; data?: ImportedExchangeResult; message?: string } | undefined;
      if (!response.ok || body?.code !== 200 || !body.data) {
        ElMessage.warning(body?.message || "OTIO 导入解析失败，请确认文件格式后重试");
        return;
      }
      if (!attempt.isCurrent()) return;
      if (!(await replaceTimelineFromImport(body.data, "OTIO", "文字片段、标记、转场、效果与关键帧不会从 OTIO 恢复。", importTarget))) return;
      ElMessage.success("已按 OTIO 替换时间轴，可用撤销回退");
    } catch (error) {
      ElMessage.warning(report(error));
    } finally {
      importingOtio.value = false;
    }
  } finally {
    attempt.finish();
  }
}

function chooseFcpxmlFile() {
  if (importSession.busy || !canWrite.value || compositionBlockingImport()) return;
  fcpxmlInput.value?.click();
}

/** 导入 FCPXML：读取、解析、请求和确认都在同一令牌区间内，成功或失败都由当前令牌释放。 */
async function onFcpxmlFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  const importTarget = createTimelineImportTarget({
    directory: targetDirectory,
    canvasPath: targetCanvas,
    draftSessionId: timelineStore.draftSessionId,
    draftRevision: timelineStore.draftRevision,
  });
  if (!file || !targetDirectory || !targetCanvas) return;
  if (compositionBlockingImport()) return;
  // ACT: 同一时刻只接受一个导入；新导入或切画布会作废旧响应，避免确认框叠加。
  const attempt = dispatchImport(importSession, "fcpxml");
  if (!attempt.accepted) {
    ElMessage.warning("正在导入另一个时间轴文件，请等它完成后再试");
    return;
  }
  try {
    if (file.size > 32 * 1024 * 1024) {
      ElMessage.warning("FCPXML 文件超过 32MB，请拆分时间轴后再导入");
      return;
    }
    let xml = "";
    try {
      xml = await file.text();
    } catch {
      ElMessage.warning("读取 FCPXML 文件失败，请确认文件可访问后重试");
      return;
    }
    if (!xml.trim()) {
      ElMessage.warning("FCPXML 文件是空的，请选择有效的导出文件");
      return;
    }
    if (!attempt.isCurrent()) return;
    importingFcpxml.value = true;
    try {
      const response = await fetch("/api/timeline/importFcpxml", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
        body: JSON.stringify({ directory: targetDirectory, canvasPath: targetCanvas, xml }),
      });
      const body = await response.json().catch(() => undefined) as { code?: number; data?: ImportedExchangeResult; message?: string } | undefined;
      if (!response.ok || body?.code !== 200 || !body.data) {
        ElMessage.warning(body?.message || "FCPXML 导入解析失败，请确认文件格式后重试");
        return;
      }
      if (!attempt.isCurrent()) return;
      if (!(await replaceTimelineFromImport(body.data, "FCPXML", "标题/字幕、转场、效果、标记与关键帧不会从 FCPXML 恢复。", importTarget))) return;
      ElMessage.success("已按 FCPXML 替换时间轴，可用撤销回退");
    } catch (error) {
      ElMessage.warning(report(error));
    } finally {
      importingFcpxml.value = false;
    }
  } finally {
    attempt.finish();
  }
}

function chooseEdlFile() {
  if (importSession.busy || !canWrite.value || compositionBlockingImport()) return;
  edlInput.value?.click();
}

/** 导入 EDL：读取阶段就占用导入令牌，令牌持有到取消或确认结束；服务端只解析，提交由这里完成。 */
async function onEdlFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  const importTarget = createTimelineImportTarget({
    directory: targetDirectory,
    canvasPath: targetCanvas,
    draftSessionId: timelineStore.draftSessionId,
    draftRevision: timelineStore.draftRevision,
  });
  if (!file || !targetDirectory || !targetCanvas) return;
  if (compositionBlockingImport()) return;
  // ACT: 同一时刻只接受一个导入；EDL 等用户在对话框里选帧率期间也保持占用，避免叠加确认。
  const attempt = dispatchImport(importSession, "edl");
  if (!attempt.accepted) {
    ElMessage.warning("正在导入另一个时间轴文件，请等它完成后再试");
    return;
  }
  let handedOff = false;
  try {
    if (file.size > 32 * 1024 * 1024) {
      ElMessage.warning("EDL 文件超过 32MB，请拆分时间轴后再导入");
      return;
    }
    let text = "";
    try {
      text = await file.text();
    } catch {
      ElMessage.warning("读取 EDL 文件失败，请确认文件可访问后重试");
      return;
    }
    if (!text.trim()) {
      ElMessage.warning("EDL 文件是空的，请选择有效的剪辑表");
      return;
    }
    if (!attempt.isCurrent()) return;
    const stale = staleImportReason(importTarget, currentImportContext());
    if (stale) {
      ElMessage.warning(staleImportNotice(stale));
      return;
    }
    // ACT: EDL 不携带帧率，先让用户确认换算帧率；默认当前时间轴帧率。
    edlPendingText.value = text;
    edlPendingTarget.value = importTarget;
    edlChoiceId.value = "timeline";
    edlImportAttempt = attempt;
    edlImportDialogVisible.value = true;
    handedOff = true;
  } finally {
    if (!handedOff) attempt.finish();
  }
}

/** 释放 EDL 导入令牌；已作废的旧令牌由 ImportSession 忽略，不会清掉下一次导入。 */
function releaseEdlImport() {
  const attempt = edlImportAttempt;
  edlImportAttempt = undefined;
  attempt?.finish();
}

function cancelEdlImport() {
  edlImportDialogVisible.value = false;
  edlPendingText.value = "";
  edlPendingTarget.value = undefined;
  releaseEdlImport();
}

/** 对话框被 × 或 Esc 关闭时同样释放令牌，避免取消后无法重试。 */
function onEdlDialogClosed() {
  edlPendingText.value = "";
  edlPendingTarget.value = undefined;
  if (!importingEdl.value) releaseEdlImport();
}

async function confirmEdlImport() {
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  const text = edlPendingText.value;
  const importTarget = edlPendingTarget.value;
  if (!text || !targetDirectory || !targetCanvas || !importTarget || importingEdl.value) return;
  const attempt = edlImportAttempt;
  if (!attempt || !attempt.isCurrent()) {
    ElMessage.warning("本次导入已失效，请重新选择文件");
    return;
  }
  importingEdl.value = true;
  try {
    const response = await fetch("/api/timeline/importEdl", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify(buildEdlImportBody({
        directory: targetDirectory,
        canvasPath: targetCanvas,
        text,
        choiceId: edlChoiceId.value,
        currentFps: timeline.value.fps,
      })),
    });
    const body = await response.json().catch(() => undefined) as { code?: number; data?: ImportedExchangeResult; message?: string } | undefined;
    if (!response.ok || body?.code !== 200 || !body.data) {
      ElMessage.warning(body?.message || "EDL 导入解析失败，请确认文件格式后重试");
      cancelEdlImport();
      return;
    }
    if (!attempt.isCurrent()) return;
    edlImportDialogVisible.value = false;
    edlPendingText.value = "";
    edlPendingTarget.value = undefined;
    if (!(await replaceTimelineFromImport(body.data, "EDL", "文字/字幕、转场、效果、变速与关键帧不会从 EDL 恢复。", importTarget))) return;
    ElMessage.success("已按 EDL 替换时间轴，可用撤销回退");
  } catch (error) {
    ElMessage.warning(report(error));
    cancelEdlImport();
  } finally {
    importingEdl.value = false;
    if (edlImportAttempt === attempt) edlImportAttempt = undefined;
    attempt.finish();
  }
}

function chooseMltFile() {
  if (importSession.busy || !canWrite.value || compositionBlockingImport()) return;
  mltInput.value?.click();
}

/** 导入 MLT：读取、解析、请求和确认都在同一令牌区间内，成功或失败都由当前令牌释放。 */
async function onMltFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  const importTarget = createTimelineImportTarget({
    directory: targetDirectory,
    canvasPath: targetCanvas,
    draftSessionId: timelineStore.draftSessionId,
    draftRevision: timelineStore.draftRevision,
  });
  if (!file || !targetDirectory || !targetCanvas) return;
  if (compositionBlockingImport()) return;
  // ACT: 同一时刻只接受一个导入；新导入或切画布会作废旧响应，避免确认框叠加。
  const attempt = dispatchImport(importSession, "mlt");
  if (!attempt.accepted) {
    ElMessage.warning("正在导入另一个时间轴文件，请等它完成后再试");
    return;
  }
  try {
    if (file.size > 32 * 1024 * 1024) {
      ElMessage.warning("MLT 文件超过 32MB，请拆分时间轴后再导入");
      return;
    }
    let xml = "";
    try {
      xml = await file.text();
    } catch {
      ElMessage.warning("读取 MLT 文件失败，请确认文件可访问后重试");
      return;
    }
    if (!xml.trim()) {
      ElMessage.warning("MLT 文件是空的，请选择有效的工程文件");
      return;
    }
    if (!attempt.isCurrent()) return;
    importingMlt.value = true;
    try {
      const response = await fetch("/api/timeline/importMlt", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
        body: JSON.stringify({ directory: targetDirectory, canvasPath: targetCanvas, xml }),
      });
      const body = await response.json().catch(() => undefined) as { code?: number; data?: ImportedExchangeResult; message?: string } | undefined;
      if (!response.ok || body?.code !== 200 || !body.data) {
        ElMessage.warning(body?.message || "MLT 导入解析失败，请确认文件格式后重试");
        return;
      }
      if (!attempt.isCurrent()) return;
      if (!(await replaceTimelineFromImport(body.data, "MLT", "文字/字幕、转场、效果、关键帧与轨道音量不会从 MLT 恢复。", importTarget))) return;
      ElMessage.success("已按 MLT 替换时间轴，可用撤销回退");
    } catch (error) {
      ElMessage.warning(report(error));
    } finally {
      importingMlt.value = false;
    }
  } finally {
    attempt.finish();
  }
}

async function save() {
  if (!directory.value || !canvasPath.value || saving.value) return;
  try {
    await timelineStore.save();
    replaceCurrentHistory(timeline.value);
    ElMessage.success("时间轴快照已保存");
  } catch (error) {
    ElMessage.warning(report(error));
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
    // ACT: 正文固定一句话，原始路径与异常只进可折叠技术详情。
    const notice = copyFailureNotice(error);
    ElMessage.warning(notice.message);
    console.warn("[timeline] 另存副本失败：", notice.detail);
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
    // ACT: 冲突副本失败给一句可操作中文，原始 errno 与堆栈只进折叠技术详情。
    const notice = conflictCopyNotice(error);
    ElMessage.warning(notice.message);
    console.warn("[timeline] 冲突副本另存失败：", notice.detail);
  }
}

async function createEmptySnapshot() {
  commitEdit(createEmptyTimeline(), timeline.value);
  clearSelection();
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
    easyvideogenStoryboard?: { shotId?: unknown; shotNumber?: unknown };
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
    const shotNumberValue = node.data?.easyvideogenStoryboard?.shotNumber;
    const shotNumberParsed = typeof shotNumberValue === "number" || typeof shotNumberValue === "string"
      ? Number(shotNumberValue) : Number.NaN;
    const shotNumber = Number.isInteger(shotNumberParsed) && shotNumberParsed > 0 ? shotNumberParsed : undefined;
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
    // ACT: 比例取自产出该版本的请求，不能读节点当前参数，否则旧产物会被贴上新比例的标签并影响导出目标画幅。
    const versionRatio = (activeVersion?.params as { ratio?: unknown } | undefined)?.ratio;
    const requestedRatio = typeof versionRatio === "string" && versionRatio.trim() ? versionRatio.trim() : undefined;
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
          ...(shotNumber !== undefined ? { shotNumber } : {}),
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
        ...(shotNumber !== undefined ? { shotNumber } : {}),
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
      const candidate = candidateShotNumber(entry.name, kind);
      candidates.push({ assetId: inferAssetId(entry.path), kind, name: entry.name, path: entry.path,
        ...(candidate !== undefined ? { candidateShotNumber: candidate } : {}) });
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
  assetLoadFailure.value = undefined;
  canvasAssets.value = [];
  unassignedAssets.value = [];
  canvasPaths.value = new Set();
  lifecycleStates.value = {};
  lifecycleSnapshot.value = { version: 2, entries: {} };
  lifecycleRevision.value = "";
  lifecycleError.value = "";
}

function onAssetSourceChange(value: string | number | boolean) {
  assetSource.value = value === "unassigned" ? "unassigned" : "canvas";
}

function onAssetScopeChange(value: string | number | boolean) {
  const next = value === "all" ? "all" : "current";
  if (assetScope.value === next) return;
  assetScope.value = next;
  resetAssetScope();
  void loadAssets();
}

/** 重试只重新拉取资产，不重载时间轴和画布，也不改任何文档状态。 */
function retryLoadAssets() {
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
  assetLoadFailure.value = undefined;
  try {
    const loadedCanvasAssets: TimelineAsset[] = [];
    const owners = new Map<string, string>();
    let failure: unknown;
    try {
      // ACT: 默认只读当前画布文件；磁盘扫描只用于未归属素材，不把其他画布节点混进当前资产。
      const canvases = await readCanvasFiles(workspaceFiles, scanAll ? "" : targetCanvas, {
        signal,
        onError: (path, error) => {
          if (failure === undefined) failure = error;
          console.warn(`[时间轴] 跳过无法读取的画布 ${path}`, error);
        },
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
    // ACT: 当前画布读失败时即使磁盘上还有未归属文件，也要给出可重试的加载失败提示。
    if (failure && !loadedAssets.length) setAssetLoadFailure(failure);
    void refreshLifecycle();
    void remaining.then(assetFiles => {
      if (signal.aborted || directory.value !== targetDirectory || canvasPath.value !== targetCanvas || run !== assetLoadRun) return;
      applyFiles([...firstPage, ...assetFiles]);
    }, () => {});
  } catch (error) {
    if (!signal.aborted) setAssetLoadFailure(error);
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
  // ACT: 工作区资产可能被重新生成/替换，普通扫描的哈希缓存必须失效，下一次扫描才会实测到新内容。
  if (files.value) invalidateAssetScanCache(files.value);
  void loadAssets();
}

// ACT: force 只在显式「检查资产」、采用新版/保留旧引用与交付前使用：重新读取实际内容；
// 编辑后触发的普通扫描复用文件版本缓存，不再为每个片段重复读一遍媒体哈希。
// 返回本次扫描的状态，供采用/保留/导出在同一次实测结果上做判断（不再读旧的 currentHash）。
async function refreshLifecycle(force = false): Promise<Record<string, ClipAssetState> | undefined> {
  const workspaceFiles = files.value;
  const targetDirectory = directory.value;
  const targetCanvas = canvasPath.value;
  // 时间轴尚未载入完成时检查会拿空轨道覆盖已有基线，等 reload 结束后统一检查。
  if (!workspaceFiles || !targetCanvas || !targetDirectory || loading.value) return undefined;
  const run = ++lifecycleRun;
  lifecycleLoading.value = true;
  try {
    // ACT: 保存基线用读取时 revision 做 CAS；另一窗口先写入时按磁盘 revision 重读合并，只重试一次。
    for (let attempt = 0; ; attempt++) {
      const result = await inspectAssetLifecycle(workspaceFiles, {
        timeline: timeline.value,
        timelineKey: targetCanvas,
        assets: assets.value,
        canvasPaths: canvasPaths.value,
      }, lifetime.signal, { force });
      if (run !== lifecycleRun || lifetime.signal.aborted || canvasPath.value !== targetCanvas || directory.value !== targetDirectory) return undefined;
      if (result.loadError) {
        // ACT: 基线文件损坏/无权限/读取失败：保留原文件，只提示，禁止用空快照写回覆盖。
        lifecycleError.value = result.loadError;
        return undefined;
      }
      lifecycleStates.value = result.states;
      lifecycleSnapshot.value = result.snapshot;
      lifecycleRevision.value = result.revision ?? "";
      lifecycleError.value = "";
      if (!result.changed) return result.states;
      try {
        await saveAssetLifecycle(workspaceFiles, result.snapshot, result.revision);
        return result.states;
      } catch (error) {
        if (attempt === 0 && !lifetime.signal.aborted && isAssetLifecycleConflict(error)) continue;
        if (!lifetime.signal.aborted) lifecycleError.value = report(error);
        return result.states;
      }
    }
  } catch (error) {
    if (run === lifecycleRun && !lifetime.signal.aborted) lifecycleError.value = report(error);
    return undefined;
  } finally {
    if (run === lifecycleRun) lifecycleLoading.value = false;
  }
}

// ACT: 采用/保留前强制实测：用这一次读到的真实内容推进基线，不用上一次扫描缓存的 currentHash（点击前文件可能又变了）。
async function measureStaleClip(clipId: string): Promise<string | undefined> {
  const states = await refreshLifecycle(true);
  const state = states?.[clipId];
  if (!state?.currentHash) {
    ElMessage.warning("没有测到资产当前内容，请稍后重试");
    return undefined;
  }
  if (state.status !== "stale" || state.reason !== "hash-changed") {
    ElMessage.info("资产内容已是最新，无需处理");
    return undefined;
  }
  return state.currentHash;
}

async function adoptLatest() {
  const clipId = selectedClipId.value;
  const workspaceFiles = files.value;
  if (!workspaceFiles || !clipId) return;
  try {
    const currentHash = await measureStaleClip(clipId);
    if (!currentHash) return;
    const next = resolveStaleReference(lifecycleSnapshot.value, canvasPath.value, clipId, currentHash, "adopt");
    await saveAssetLifecycle(workspaceFiles, next, lifecycleRevision.value);
    lifecycleSnapshot.value = next;
    // 缓存里就是刚实测的哈希，普通扫描无需再读媒体。
    await refreshLifecycle();
    ElMessage.success("已采用新版资产");
  } catch (error) {
    if (isAssetLifecycleConflict(error)) {
      ElMessage.warning("资产基线已被其他窗口更新，已重新读取；请重试");
      await refreshLifecycle(true);
    } else failOperation(error);
  }
}

async function keepOldReference() {
  const clipId = selectedClipId.value;
  const workspaceFiles = files.value;
  if (!workspaceFiles || !clipId) return;
  try {
    const currentHash = await measureStaleClip(clipId);
    if (!currentHash) return;
    const next = resolveStaleReference(lifecycleSnapshot.value, canvasPath.value, clipId, currentHash, "keep");
    await saveAssetLifecycle(workspaceFiles, next, lifecycleRevision.value);
    lifecycleSnapshot.value = next;
    await refreshLifecycle();
    ElMessage.info("已保留旧引用；资产再次变化时会重新提示");
  } catch (error) {
    if (isAssetLifecycleConflict(error)) {
      ElMessage.warning("资产基线已被其他窗口更新，已重新读取；请重试");
      await refreshLifecycle(true);
    } else failOperation(error);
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
    commitEdit(relinkClipAsset(before, location.clip.id, assetRef), before, { affectedClipIds: [location.clip.id] });
    issues.value = [];
    relinkKey.value = "";
    ElMessage.success("已重新链接资产");
    // ACT: 重新链接即采用新引用，按实际内容重建基线，不复用旧文件的哈希缓存。
    await refreshLifecycle(true);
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
function unexportableExportAssets(states: Record<string, ClipAssetState> = lifecycleStates.value): ExportAssetIssue[] {
  return timeline.value.tracks
    .filter(track => !track.hidden)
    .flatMap(track => track.clips)
    .filter(clip => !isForeignClip(clip) && clip.enabled !== false && ["missing", "error"].includes(states[clip.id]?.status ?? "ok"))
    .map(clip => ({ clipId: clip.id, assetPath: clip.assetRef.path ?? "", status: states[clip.id]?.status ?? "ok" }));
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

/** 导出与预览的已知差异必须一次说清：用户点过一次确认后，不允许成片再静默变化。 */
async function confirmDegradedExport() {
  const items = collectExportDegradations(timeline.value);
  if (!items.length) return true;
  const detail = exportDegradationText(items);
  try {
    await ElMessageBox.confirm(
      detail.replace(/\n/g, "；"),
      t`导出与预览有差异`,
      { confirmButtonText: t`仍然导出`, cancelButtonText: t`返回修改`, type: "warning" },
    );
    return true;
  } catch {
    return false;
  }
}

/** 非默认编码必须先确认容器/体积/HDR 兼容性；默认 H.264 不打扰用户。 */
async function confirmEncodingExport() {
  const detail = encodingExportConfirm(encodingSettings.value);
  if (!detail) return true;
  try {
    await ElMessageBox.confirm(
      detail.replace(/\n/g, "；"),
      t`确认导出编码`,
      { confirmButtonText: t`仍然导出`, cancelButtonText: t`返回修改`, type: "warning" },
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
  if (!(await confirmDegradedExport())) return;
  if (!(await confirmEncodingExport())) return;
  // ACT: 交付前必须 await 一次强制实测，并用同一次结果判断缺失/失败；不能拿普通扫描的缓存状态直接放行或误挡。
  const freshStates = await refreshLifecycle(true) ?? lifecycleStates.value;
  const issues = unexportableExportAssets(freshStates);
  if (issues.length && !(await confirmMissingExport(issues))) return;
  if (!(await confirmForeignCanvasExport())) return;
  await runExport(issues.map(item => item.clipId), issues.length > 0);
}

function clearExportError() {
  exportError.value = "";
  exportErrorCode.value = "";
  exportErrorDetail.value = "";
}

function onDeliverySettingsChange(next: DeliverySettings) {
  deliverySettings.value = next;
  saveDeliverySettings(next, undefined, { directory: directory.value, canvasPath: canvasPath.value });
}

/** 交付证据行定位片段：选中片段并把播放头落进其区间，只滚动不打开检查器、不改文档。 */
function onDeliveryLocate(payload: { clipId: string; selection: string[] }) {
  const ids = payload.selection.length ? payload.selection : [payload.clipId];
  setSelection(ids, payload.clipId);
  const location = locateClip(timeline.value, payload.clipId);
  if (location) {
    const endTicks = clipEnd(location.clip).ticks;
    if (playheadTicks.value < location.clip.start.ticks || playheadTicks.value >= endTicks) {
      playheadTicks.value = location.clip.start.ticks;
    }
  }
  void nextTick(() => {
    panelElement.value?.querySelector<HTMLElement>(`.clip[data-clip-id="${CSS.escape(payload.clipId)}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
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
    console.error("时间轴保存失败：", error);
    ElMessage.warning("时间轴保存失败，请稍后重试。");
    return;
  }
  // ACT: 导出必须绑定保存后的这一份工程版本；预检读到的快照不同就拒绝，不再“读最新版悄悄导出”。
  const expectedRevision = timelineStore.documentRevision?.() ?? "";
  // ACT: 没有已保存版本就没有可确认的导出快照；不能省略版本前置去导出，否则会悄悄导出预检时读到的那份。
  if (!expectedRevision) {
    ElMessage.warning("时间轴还没有已保存的版本，无法确认本次导出的工程快照；请先保存时间轴后再导出");
    return;
  }
  let rangeStartTicks: number | undefined;
  let rangeEndTicks: number | undefined;
  if (exportRangeEnabled.value) {
    const totalTicks = timeline.value.duration?.ticks ?? layout.value.contentTicks;
    const start = Math.max(0, Math.min(secondsToTicks(exportRangeStart.value), totalTicks));
    const end = Math.max(0, Math.min(secondsToTicks(exportRangeEnd.value), totalTicks));
    if (end <= start) {
      exporting.value = false;
      ElMessage.warning("导出范围终点必须大于起点");
      return;
    }
    if (start !== secondsToTicks(exportRangeStart.value) || end !== secondsToTicks(exportRangeEnd.value)) {
      exportRangeStart.value = seconds(start);
      exportRangeEnd.value = seconds(end);
    }
    rangeStartTicks = start;
    rangeEndTicks = end;
  }
  const requestId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  const targetRatioSnapshot = effectiveTargetRatio.value;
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
  deliveryReceipt.value = undefined;
  // ACT: 导出回填必须同时属于发起时的项目与画布；同名画布/克隆项目不能把旧结果写进当前画布。
  const isCurrent = () => exportGeneration === generation && exportRequestId === requestId && exportTaskId === taskId && exportController === controller
    && directory.value === targetDirectory && canvasPath.value === targetCanvas;
  const exportFormat = buildEncodingFormat(encodingSettings.value);
  try {
    const result = await exportTimeline({
      directory: targetDirectory,
      canvasPath: targetCanvas,
      targetRatio: targetRatioSnapshot || undefined,
      requestId,
      exportTaskId: taskId,
      expectedTimelineRevision: expectedRevision,
      missingClipIds: missing,
      allowMissing,
      allowTextUnavailable,
      ...(rangeStartTicks !== undefined && rangeEndTicks !== undefined ? { rangeStartTicks, rangeEndTicks } : {}),
      ...(exportFormat ? { format: exportFormat } : {}),
      ...(deliveryContract.value ? { delivery: deliveryContract.value } : {}),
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
    deliveryReceipt.value = result.delivery;
    exportDone.value = true;
    exportPercent.value = 100;
    exportStatus.value = t`导出完成`;
    applyExportResultWarnings(result, result.targetRatio ?? targetRatioSnapshot);
    ElMessage.success("成片已导出");
    await loadAssets();
  } catch (error) {
    if (!isCurrent()) return;
    if (error instanceof TimelineExportError && error.code === "EXPORT_TIMELINE_CHANGED") {
      setExportError(error, error.code);
    } else if (error instanceof TimelineExportError && error.status === 409) {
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
    } else if (error instanceof TimelineExportError && error.code === "DELIVERY_VALIDATION_FAILED") {
      if (isCurrent()) {
        deliveryReceipt.value = error.delivery;
        setExportError(error, error.code);
      }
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

async function checkExportAssets() {
  exportDialogVisible.value = false;
  // ACT: 交付前重新核对实际文件内容，不复用普通扫描的哈希缓存；await 到实测完成再刷新资产库。
  await refreshLifecycle(true);
  await loadAssets();
}

async function resumeActiveExport() {
  const targetDirectory = directory.value;
  if (!targetDirectory || exporting.value || restoringActiveExport) return;
  restoringActiveExport = true;
  const restoreGeneration = exportGeneration;
  let generation: number | undefined;
  let controller: AbortController | undefined;
  const targetRatioSnapshot = effectiveTargetRatio.value;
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
    deliveryReceipt.value = undefined;
    const isCurrent = () => exportGeneration === generation && exportRequestId === requestId && exportTaskId === task.id && exportController === controller
      && directory.value === targetDirectory && sameCanvasPath(canvasPath.value, taskCanvas);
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
    deliveryReceipt.value = result.delivery;
    exportDone.value = true;
    exportPercent.value = 100;
    exportStatus.value = t`导出完成`;
    applyExportResultWarnings(result, result.targetRatio ?? targetRatioSnapshot);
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

/** ACT: 导出目录固定在 assets/timeline，用户拿到相对路径找不到文件，直接复用工作区已有的定位能力。 */
function revealExportFile() {
  const path = exportResult.value?.outputPath;
  const workspaceFiles = files.value;
  if (!path || !workspaceFiles) return;
  void workspaceFiles.reveal(path).catch(() => {
    ElMessage.warning("无法打开所在文件夹，请到资产库中查看");
  });
}

function openExportAssetLibrary() {
  assetLibraryVisible.value = true;
}

watch([selectedClipId, selectedClipIds], () => {
  dismissAgentView();
  flushPendingHistory();
  relinkKey.value = "";
  resetPlaybackTransport();
});

// ACT: Agent/外部写入可能删掉当前选中片段；按存在性清理，避免后续批量操作整批报“片段不存在”。
watch(timeline, () => {
  if (clipMenu.value && !locateClip(timeline.value, clipMenu.value.clipId)) closeClipMenu();
  if (!selectedClipIds.value.length) return;
  const alive = selectedClipIds.value.filter(id => !!locateClip(timeline.value, id));
  if (alive.length !== selectedClipIds.value.length) setSelection(alive, selectedClipId.value);
});

// ACT: 预览引擎接管 1× 正向播放时停掉逐帧推进，避免两个时钟抢播放头；引擎暂停不反过来干涉。
watch(playing, value => {
  if (value) dismissAgentView();
  if (!value) return;
  if (framePlaybackDirection.value) stopFramePlayback();
  forwardSpeed.value = 1;
});

// ACT: 内容变短时浏览器会静默 clamp scrollLeft；主动回读，避免 culling 用旧可视区漏渲染边缘片段。
watch(() => layout.value.contentWidthPx, () => void nextTick(() => {
  const body = timelineBodyRef.value;
  if (!body) return;
  const max = Math.max(0, body.scrollWidth - body.clientWidth);
  if (body.scrollLeft > max) body.scrollLeft = max;
  scrollLeft.value = body.scrollLeft;
}));

// ACT: 目录和画布身份都变化时重新绑定；reload 内部只使用这次取得的目录/画布快照，切换后不把旧数据写回新目标。
watch([directory, canvasPath], ([targetDirectory, targetCanvas], previousValues) => {
  const previousDirectory = previousValues?.[0];
  const previousCanvas = previousValues?.[1];
  // ACT: 切画布前先把原画布的选区、播放头与缩放存回它自己的身份，恢复时不会错记到新画布。
  if (typeof previousCanvas === "string" && previousCanvas && (previousDirectory !== targetDirectory || previousCanvas !== targetCanvas)) {
    saveEditorContext({ workspace: typeof previousDirectory === "string" ? previousDirectory : "", canvasPath: previousCanvas });
  }
  // ACT: 交付路径只属于当前项目+画布；切走时加载目标设置并清回执，旧路径不能带入新画布。
  deliverySettings.value = loadDeliverySettings(undefined, { directory: targetDirectory, canvasPath: targetCanvas });
  deliveryReceipt.value = undefined;
  deliveryPanelVisible.value = false;
  // ACT: 编排状态绑定当前画布；切走时释放弹窗、在途探测与待核对回执，旧结果不得回填到新画布。
  cancelComposition();
  compositionPurposes.value = {};
  compositionSubtitles.value = {};
  compositionProbes.value = {};
  compositionOutcome.value = undefined;
  compositionDefaultMedia.clear();
  // ACT: 切工作区/画布会作废在途导入：关闭 EDL 待确认、释放当前令牌；旧响应不得再弹确认或落盘。
  if (edlImportDialogVisible.value || edlImportAttempt) cancelEdlImport();
  importSession.cancelAll();
  closeTrackMenu();
  // ACT: 画布切换先同步清空旧画布的资产、选择和状态，再读新画布；
  // 否则新画布读取完成前会短暂显示上一张画布的资产库和预览。
  resetAssetScope();
  hasFittedTimeline = false;
  clearSelection();
  selectedAsset.value = undefined;
  relinkKey.value = "";
  playheadTicks.value = 0;
  playing.value = false;
  resetPlaybackTransport();
  closeClipMenu();
  flushPendingHistory();
  if (!targetDirectory || !targetCanvas) {
    loading.value = true;
    return;
  }
  void reload().then(() => {
    if (lifetime.signal.aborted || directory.value !== targetDirectory || canvasPath.value !== targetCanvas) return;
    restoreEditorContext();
  });
}, { immediate: true });

void resumeActiveExport();
window.addEventListener("easyvideogen:assets-updated", onAssetsUpdated);
function observeTimelineBody() {
  const body = timelineBodyRef.value;
  if (!body) return;
  resizeObserver?.disconnect();
  resizeObserver = new ResizeObserver(() => measureTimelineViewport());
  resizeObserver.observe(body);
  measureTimelineViewport();
  // ACT: 首次载入有内容的项目时适配窗口，之后保留用户缩放；空轨道不缩放到极端值。
  if (!hasFittedTimeline && timeline.value.tracks.some(track => track.clips.length > 0)) {
    hasFittedTimeline = true;
    void nextTick(zoomToFit);
  }
}

// ACT: 插件启停/配置保存没有统一事件，这里把已有的几类都当作动作清单变化信号；插件在途动作随之取消。
const pluginActionEvents = [
  "easyvideogen:plugin-installed",
  "easyvideogen:ext-updated",
  "easyvideogen:ext-config-updated",
  "easyvideogen:node-config-updated",
] as const;

// ACT: Agent 读取视图时现取面板状态：选择、播放头、可见范围与写权威都来自真实界面，不做缓存猜测。
let unregisterUiContext: (() => void) | undefined;
function currentWriteAuthority() {
  if (followOnly.value) return { writable: false, reason: "另一个窗口正在编辑此画布，本窗口只读跟随" };
  if (readOnly.value) return { writable: false, reason: "时间轴文件版本与当前契约不兼容，已只读打开" };
  if (saveConflict.value) return { writable: false, reason: saveError.value || "时间轴存在保存冲突，需先重新载入核对" };
  if (reconcileRequired.value) return { writable: false, reason: saveError.value || "时间轴保存结果不明，需重新载入核对" };
  if (!timelineStore.loaded) return { writable: false, reason: "时间轴尚未载入" };
  return { writable: true };
}
function timelineUiContext() {
  const trackIds = new Set<string>();
  for (const clipId of selectedClipIds.value) {
    const found = locateClip(timeline.value, clipId);
    if (found) trackIds.add(found.track.id);
  }
  const selected = selectedTrack.value;
  if (selected) trackIds.add(selected.id);
  const range = visibleTickRange.value;
  return {
    selectedClipIds: [...selectedClipIds.value],
    selectedTrackIds: [...trackIds],
    playheadTicks: playheadTicks.value,
    viewport: { startTicks: range.startTicks, endTicks: range.endTicks, pxPerSecond: pxPerSecond.value },
    writeAuthority: currentWriteAuthority(),
  };
}

onMounted(() => {
  timelineStore.panelVisible = true;
  // ACT: 面板刚打开且 Store 已载入时立即重放保留的导演入轨预览；未载入时由 reload 完成后再触发。
  void resumePendingDirectorInsertPreview(canvasPath.value);
  unregisterUiContext = timelineStore.registerUiContextProvider(timelineUiContext);
  // ACT: 拖拽状态必须有窗口级兜底：卡片 dragend 可能因窗口切换丢失，否则虚框会常驻且外部拖放会误判成效果。
  document.addEventListener("dragend", clearEffectDrag);
  document.addEventListener("drop", clearEffectDrag);
  document.addEventListener("fullscreenchange", syncFullscreen);
  document.addEventListener("pointerdown", closeTrackMenuOnOutside, true);
  document.addEventListener("pointerdown", closeDeliveryMenuOnOutside, true);
  for (const name of pluginActionEvents) window.addEventListener(name, onPluginActionsChanged);
  observeTimelineBody();
  void nextTick(measurePrimaryRowFit);
  // ACT: 载入完成后轨道区才挂载；此时补挂 ResizeObserver，轨头宽度与更多菜单才能按真实面板宽度更新。
  watch(timelineBodyRef, () => void nextTick(observeTimelineBody));
  syncViewportHeight();
  window.addEventListener("resize", syncViewportHeight);
  window.addEventListener("resize", measureRulerLabels);
  watch([() => timeline.value.tracks.length, () => clipCount.value], () => void nextTick(observeTimelineBody));
});
onActivated(() => {
  timelineStore.panelVisible = true;
  void resumePendingDirectorInsertPreview(canvasPath.value);
  void nextTick(() => restoreEditorContext());
  // ACT: KeepAlive 缓存期间注销视图读取器，避免 Agent 读到已离开面板的旧选择与播放头。
  unregisterUiContext = timelineStore.registerUiContextProvider(timelineUiContext);
  void loadAssets();
  void resumeActiveExport();
  void nextTick(measureTimelineViewport);
  refreshPluginActionsIfStale();
});
// ACT: 面板被 KeepAlive 缓存时不会卸载，逐帧推进的 rAF 必须在这里停掉，否则切走后仍在后台改播放头。
onDeactivated(() => {
  saveEditorContext();
  cancelComposition();
  timelineStore.panelVisible = false;
  unregisterUiContext?.();
  unregisterUiContext = undefined;
  resetPlaybackTransport();
  closeClipMenu();
});
onBeforeUnmount(() => {
  saveEditorContext();
  cancelComposition();
  timelineStore.panelVisible = false;
  // ACT: 面板真正卸载时释放写租约，另一个窗口不必等租约过期才能编辑。
  timelineStore.releaseWriteAuthority();
  unregisterUiContext?.();
  unregisterUiContext = undefined;
  document.removeEventListener("dragend", clearEffectDrag);
  document.removeEventListener("drop", clearEffectDrag);
  document.removeEventListener("pointerdown", closeTrackMenuOnOutside, true);
  document.removeEventListener("pointerdown", closeDeliveryMenuOnOutside, true);
  window.removeEventListener("easyvideogen:assets-updated", onAssetsUpdated);
  for (const name of pluginActionEvents) window.removeEventListener(name, onPluginActionsChanged);
  // 只取消尚未提交的插件动作，已经落地的事务不回滚。
  cancelAllPluginActions();
  pluginActionCatalogRun++;
  pluginActionCatalogController?.abort();
  pluginActionCatalogController = undefined;
  document.removeEventListener("fullscreenchange", syncFullscreen);
  window.removeEventListener("resize", syncViewportHeight);
  window.removeEventListener("resize", measureRulerLabels);
  resizeObserver?.disconnect();
  resizeObserver = undefined;
  layoutSwitch = undefined;
  if (scrollFrame) cancelAnimationFrame(scrollFrame);
  stopDragAutoScroll();
  exportGeneration++;
  if (exporting.value) {
    exportController?.abort();
    exportController = undefined;
  }
  assetController?.abort();
  assetController = undefined;
  lifetime.abort(new Error("时间轴面板已关闭"));
  // ACT: 挂起的一次性编辑先结清到 Store 历史（不丢），面板卸载后 Agent 写入仍记录在同一条历史里。
  flushPendingHistory();
  resetPlaybackTransport();
  closeClipMenu();
  cleanupGesture();
  releasePlayheadScrub();
});

// ACT: 工作区拖动对话面板宽度时冻结 959/960 断点布局，松手后再统一切换并补偿滚动。
defineExpose({ beginDockResize: beginTimelineDragLayout, endDockResize: endTimelineDragLayout });
</script>

<style scoped lang="scss">
.timelinePanel {
  --timeline-track-height: 64px;
  --timeline-ruler-height: 26px;
  --timeline-label-width: 260px;
  --timeline-clip-min-width: 18px;

  position: absolute;
  inset: 0;
  box-sizing: border-box;
  /* ACT: 工作区左上工具组与右上视图切换浮层固定在顶边；时间轴头部整体下移让出浮层高度，避免标题与按钮被压住。 */
  padding: calc(var(--timeline-panel-padding-top, 8px) + var(--timeline-overlay-inset-top, 56px)) 16px var(--timeline-panel-padding-bottom, 8px);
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
  /* ACT: 头部（剪辑栏）在 dock 内滚动时固定，轨道滚动不会把切分等操作带走；
     详情浮层挂在头部下沿，头部必须压住轨道区，否则浮层会被左侧轨头列盖住。 */
  position: sticky;
  top: 0;
  z-index: 8;
  background: color-mix(in srgb, var(--el-bg-color-overlay) 96%, transparent);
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
  row-gap: 4px;
}

.timelineHeading {
  flex: 1 1 auto;
  flex-wrap: nowrap;
  /* ACT: 标题行本身不裁剪，省略由各子项自己处理，避免详情浮层被 overflow 切掉。 */
  min-width: 0;
}

.timelineDetails {
  /* ACT: 浮层改挂到头部下沿：既躲开标题行裁剪，也不遮住主操作按钮的命中点。 */
  position: static;
  flex: 0 0 auto;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  white-space: nowrap;

  summary {
    cursor: pointer;
    list-style: none;

    &::-webkit-details-marker {
      display: none;
    }

    &::before {
      content: "▸";
      margin-right: 2px;
    }
  }

  &[open] summary::before {
    content: "▾";
  }

  &[open] .timelineDetailList {
    display: grid;
  }
}

.timelineDetailList {
  position: absolute;
  top: calc(100% + 6px);
  /* ACT: 贴头部右沿向左展开，浮层始终留在面板内，不被右侧对话盖住。 */
  right: 12px;
  left: auto;
  z-index: 15;
  display: none;
  gap: 4px;
  min-width: min(360px, 80vw);
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--el-border-color-light);
  border-radius: var(--ui-radius-medium, 8px);
  background: var(--el-bg-color-overlay);
  box-shadow: var(--el-box-shadow-light);
  font-size: 11px;

  > div {
    display: flex;
    gap: 8px;
    min-width: 0;
  }

  dt {
    flex: 0 0 auto;
    color: var(--el-text-color-secondary);
  }

  dd {
    margin: 0;
    min-width: 0;
    color: var(--el-text-color-regular);
    overflow-wrap: anywhere;
    user-select: text;
  }
}

/* ACT: 高频动作在宽屏保持同排，窄容器允许换行，保存/导出不得被裁出可视区。 */
.timelinePrimaryActions {
  display: flex;
  flex: 0 1 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.timelinePrimaryActions > * {
  flex: 0 0 auto;
}

.timelineName {
  flex: 0 1 auto;
  min-width: 0;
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

.deliveryMenuWrap {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
}

.deliveryMenu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 20;
  width: min(320px, calc(100vw - 24px));
  max-height: min(520px, calc(100vh - 80px));
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--el-border-color-light);
  border-radius: var(--ui-radius-large, 10px);
  background: var(--el-bg-color-overlay);
  box-shadow: var(--el-box-shadow-light);
  text-align: left;
}

.deliveryMenuSection {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-top: 4px;
  border-top: 1px solid var(--el-border-color-lighter);
}

.deliveryMenuTitle {
  padding: 0 6px 2px;
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.deliveryMenuItem {
  width: 100%;
  min-height: 28px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--el-text-color-regular);
  font-size: 12px;
  text-align: left;
  cursor: pointer;

  &:hover:not(:disabled),
  &:focus-visible {
    background: var(--el-fill-color-light);
    color: var(--el-text-color-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: -2px;
  }

  &:disabled {
    color: var(--el-text-color-placeholder);
    cursor: not-allowed;
  }

  &.active {
    color: var(--el-color-primary);
    font-weight: 600;
  }
}

.deliveryMenuPrimary {
  justify-content: center;
  background: color-mix(in srgb, var(--el-color-primary) 10%, var(--el-bg-color));
}

.deliveryEncodingList {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.deliveryEncodingItem {
  justify-content: space-between;
}

.deliveryEncodingDetail {
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.deliveryMenuCheck {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 0 6px;
  color: var(--el-text-color-regular);
  font-size: 12px;
  cursor: pointer;
}

.deliveryMenuHint {
  margin: 0;
  padding: 0 6px 2px;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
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

.dragSummary {
  padding: 0 6px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--el-color-warning) 12%, transparent);
  color: var(--el-color-warning);
  font-size: 11px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.playbackSpeed {
  padding: 0 6px;
  border-radius: 4px;
  background: var(--el-fill-color);
  color: var(--el-text-color-secondary);
  font-size: 11px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;

  &.active {
    background: color-mix(in srgb, var(--el-color-warning) 14%, transparent);
    color: var(--el-color-warning);
  }
}

.monoReadout {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-variant-numeric: tabular-nums;
}

.timelineNotice {
  margin: 8px 12px 0;
  width: auto;
  /* ACT: dock 是纵向 flex，提示条不能被弹性收缩压成一条线，否则正文与按钮会溢出并压到上方工具栏。 */
  flex: 0 0 auto;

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

  .timelineNoticeDetails {
    margin-top: 6px;
    color: var(--el-text-color-secondary);
    font-size: 12px;

    summary {
      cursor: pointer;
      user-select: none;
    }

    pre {
      margin: 4px 0 0;
      max-height: 120px;
      overflow: auto;
      font-size: 12px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      user-select: text;
    }
  }
}

// ACT: 写权限提示与画布短名同一行，用中性/琥珀色：自己可写不打扰，只读跟随时用琥珀色。
.authorityInline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 0 1 auto;
  padding: 2px 6px;
  border-radius: var(--ui-radius-small, 6px);
  background: var(--el-fill-color-lighter);
  color: var(--el-text-color-secondary);
  font-size: 11px;

  &.follower {
    background: color-mix(in srgb, var(--el-color-warning) 12%, transparent);
    color: var(--el-text-color-primary);
  }
}

.authorityDot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  background: var(--el-color-primary);

  .authorityInline.follower & {
    background: var(--el-color-warning);
  }
}

.authorityText {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.editorStage {
  display: grid;
  grid-template-columns: minmax(200px, 280px) minmax(0, 1fr);
  gap: 10px;
  height: var(--timeline-stage-height, clamp(240px, 40vh, 480px));
  min-height: 0;
  padding: 10px 12px 0;
  /* ACT: 轨道区会按内容拉伸，不能让 flex 压缩舞台高度，否则预览与轨道位置随加载状态漂移。 */
  flex: 0 0 auto;
}

.editorStage.previewCollapsed .previewDock {
  justify-content: flex-start;
}

.previewCollapsedHint {
  margin: 0;
  padding: 4px 2px;
  color: var(--el-text-color-secondary);
  font-size: 11px;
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

.dockTabs {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
  padding: 2px;
  border-radius: 6px;
  background: var(--el-fill-color-light);

  .el-button {
    flex: 1;
    margin: 0;
    padding: 0 8px;
    color: var(--el-text-color-secondary);
    font-size: 12px;

    &.active {
      background: var(--el-bg-color);
      color: var(--el-color-primary);
      box-shadow: var(--el-box-shadow-light);
    }
  }
}

.assetsFilterBar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.assetsFilterField {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  color: var(--el-text-color-secondary);

  :deep(.el-select) {
    width: 96px;
  }
}

.assetBatchBar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 6px;
  border: 1px solid var(--el-border-color-light);
  border-radius: var(--ui-radius-small, 6px);
  background: color-mix(in srgb, var(--el-fill-color) 45%, transparent);

  .el-button {
    max-width: 100%;
  }
}

.assetBatchCount {
  flex: 1 1 auto;
  min-width: 42px;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.assetPick {
  flex: 0 0 auto;
  margin-right: 0;

  &:deep(.el-checkbox__label) {
    padding-left: 4px;
    font-size: 11px;
  }
}

.assetsCount {
  min-width: 18px;
  padding: 0 5px;
  border-radius: 9px;
  background: var(--el-fill-color);
  text-align: center;
  font-variant-numeric: tabular-nums;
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
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid color-mix(in srgb, var(--el-color-warning) 45%, transparent);
  border-radius: var(--ui-radius-small, 6px);
  background: color-mix(in srgb, var(--el-color-warning) 8%, var(--el-bg-color));
  font-size: 12px;
  color: var(--el-text-color-primary);
}

.assetsErrorHead {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  color: var(--el-color-warning);
}

.assetsErrorText {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--el-text-color-primary);
  line-height: 1.5;
}

.assetsErrorDetails {
  color: var(--el-text-color-secondary);
  font-size: 11px;

  summary {
    cursor: pointer;
  }
}

.assetsErrorDetail {
  margin: 4px 0 0;
  padding: 6px;
  max-height: 140px;
  overflow: auto;
  border-radius: 4px;
  background: var(--el-fill-color-light);
  color: var(--el-text-color-secondary);
  font-size: 11px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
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
  color: var(--el-color-warning);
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
  /* ACT: 断点跟随 dock 实宽，右侧聊天挤压中间区域时也能降级。 */
  container-type: inline-size;
  container-name: timelineWorkspace;
  display: flex;
  position: relative;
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
  grid-template-columns: var(--timeline-label-width) max-content;
  width: max-content;
  min-width: 100%;
}

.trackLabels {
  position: sticky;
  left: 0;
  // ACT: 标签列必须压住横向滚动后的标尺与播放头，否则时间 0 的红线会画到轨道标题栏里。
  z-index: 7;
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
  flex-direction: column;
  gap: 2px;
  padding: 5px 8px;
  border-top: 1px solid color-mix(in srgb, var(--el-border-color-light) 70%, transparent);

  .rulerSpacer + & {
    border-top: 0;
  }

  .trackHead {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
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

  .trackNameInput {
    width: 100%;
    height: 20px;
    box-sizing: border-box;
    padding: 0 4px;
    border: 1px solid var(--el-color-warning);
    border-radius: 4px;
    background: var(--el-bg-color);
    color: var(--el-text-color-primary);
    font-size: 12px;
    outline: none;
  }

  .trackToggles {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    /* ACT: 命中盒与间距消费 panelLayout 的度量，避免 20px 小开关相邻误触。 */
    gap: var(--track-toggle-gap, 4px);
  }

  .trackToggle {
    width: var(--track-toggle-size, 28px);
    height: var(--track-toggle-size, 28px);
    margin: 0;
    padding: 0;
    color: var(--el-text-color-secondary);

    /* ACT: 只放大命中盒，图标维持原有 12px，不随按钮放大。 */
    :deep(.el-icon) {
      font-size: 12px;
    }

    &[data-track-hidden="true"],
    &[data-track-muted="true"],
    &[data-track-locked="true"] {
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
    cursor: text;
    font-size: 12px;
    color: var(--el-text-color-primary);
  }

  .trackKind {
    font-size: 11px;
    color: var(--el-text-color-secondary);
  }

  // ACT: 轨头键盘焦点必须可见，不被图标按钮的零内边距或滚动容器裁掉。
  .trackName:focus-visible,
  .trackToggle:focus-visible,
  .trackAction:focus-visible,
  .trackMore:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 1px;
    border-radius: 4px;
  }

  .trackControls {
    min-width: 0;
    display: flex;
    align-items: center;
    /* ACT: 命中盒 ≥28px、间距 ≥4px，避免锁轨/静音/移轨误触。 */
    gap: 4px;
    padding-left: 13px;
  }

  .trackAction {
    width: 28px;
    height: 28px;
    margin: 0;
    padding: 0;
    color: var(--el-text-color-secondary);
  }

  .trackMore {
    height: 28px;
    margin: 0;
    padding: 0 8px;
    color: var(--el-text-color-regular);
  }

  .trackControl {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 4px;
    color: var(--el-text-color-secondary);
    font-size: var(--track-label-font-size, 12px);

    :deep(.el-input-number) {
      width: var(--track-numeric-width, 56px);
    }

    /* ACT: 无控制按钮的数字框默认左右各 15px 内边距，会把三位数挤到溢出；收紧内边距后 100% 才完整可见。 */
    :deep(.el-input__wrapper) {
      padding-left: 2px;
      padding-right: 2px;
    }

    :deep(.el-input__inner) {
      padding: 0 2px;
      font-size: var(--track-label-font-size, 12px);
      font-variant-numeric: tabular-nums;
      text-align: center;
    }
  }

  .trackPercent {
    color: var(--el-text-color-secondary);
    font-size: var(--track-label-font-size, 12px);
  }
}

/* ACT: 轨头更多菜单挂到 body 并按触发按钮定位，避免被轨道滚动容器裁切。 */
.trackMoreMenu {
  position: fixed;
  z-index: 3000;
  width: 232px;
  max-height: min(420px, calc(100vh - 16px));
  overflow-y: auto;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 10px;
  background: var(--el-bg-color-overlay);
  box-shadow: var(--el-box-shadow-light);
}

.trackMoreTitle {
  padding: 2px 6px 4px;
  overflow: hidden;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.trackMenuAction {
  justify-content: flex-start;
  width: 100%;
  height: 28px;
  margin: 0;
  padding: 0 8px;
  color: var(--el-text-color-regular);

  &[data-track-hidden="true"],
  &[data-track-solo="true"] {
    color: var(--el-color-warning);
  }

  &:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: -2px;
  }
}

.trackMenuField {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 6px;
  color: var(--el-text-color-secondary);
  font-size: var(--track-label-font-size, 12px);

  :deep(.el-input-number) {
    width: var(--track-numeric-width, 56px);
    margin-left: auto;
  }

  :deep(.el-input__wrapper) {
    padding-left: 2px;
    padding-right: 2px;
  }

  :deep(.el-input__inner) {
    padding: 0 2px;
    font-size: var(--track-label-font-size, 12px);
    font-variant-numeric: tabular-nums;
    text-align: center;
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
  touch-action: none;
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

  .rulerMarker {
  position: absolute;
  top: 0;
  z-index: 8;
  height: 100%;
  display: flex;
  align-items: flex-start;
  gap: 2px;
  transform: translateX(-1px);
  cursor: pointer;

  &::before {
    content: "";
    position: absolute;
    inset: 0 -5px;
    z-index: -1;
  }

  &:hover .rulerMarkerPin {
    background: var(--marker-color, var(--el-color-warning));
    filter: brightness(1.15);
  }
}

.rulerMarkerPin {
  width: 2px;
  height: 100%;
  flex: none;
  background: var(--marker-color, color-mix(in srgb, var(--el-color-warning) 75%, transparent));

  &::before {
    content: "";
    display: block;
    width: 7px;
    height: 7px;
    margin-left: -2.5px;
    background: inherit;
    clip-path: polygon(0 0, 100% 0, 50% 100%);
  }
}

.rulerMarkerLabel {
  flex: none;
  max-width: 90px;
  padding: 0 3px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--marker-color, var(--el-color-warning)) 18%, var(--el-bg-color));
  color: var(--el-text-color-regular);
  font-size: 10px;
  line-height: 14px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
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

  .rulerLabelHidden {
    visibility: hidden;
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

.clip.effectDropReady {
  outline: 1px dashed color-mix(in srgb, var(--el-color-warning) 65%, transparent);
  outline-offset: -1px;
}

.clip.effectDropTarget {
  outline: 2px solid var(--el-color-warning);
  outline-offset: -2px;
  background-color: color-mix(in srgb, var(--el-color-warning) 12%, transparent);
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
    border-color: var(--el-color-warning);
    background: color-mix(in srgb, var(--el-color-warning) 14%, transparent);
    color: var(--el-color-warning);
  }
}

.insertLine {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  background: var(--el-color-primary);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--el-color-primary) 30%, transparent);
  pointer-events: none;
  z-index: 4;
}

.trackLane {
  position: relative;
  height: 100%;
  background-image: linear-gradient(to right, color-mix(in srgb, var(--el-border-color-light) 55%, transparent) 1px, transparent 1px);
  background-size: var(--timeline-second-width, 24px) 100%;
  cursor: default;
  touch-action: none;
}

.clip {
  --clipColor: #5b7cfa;
  position: absolute;
  &.locked {
    cursor: not-allowed;
  }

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

  /* ACT: 窄片去掉左右内边距，内容区优先保留；名称与时码走轨外浮层。 */
  &[data-clip-narrow="true"] {
    padding: 3px 0;
    align-items: center;
  }

  &:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 1px;
  }

  .clipStateMark {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--el-text-color-secondary);

    &[data-state="invalid"] { color: var(--el-color-warning); }
  }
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
    border-color: var(--el-color-warning);
    box-shadow: 0 0 0 1px var(--el-color-warning);
  }

  &.shifted {
    border-color: var(--el-color-warning);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--el-color-warning) 35%, transparent);
  }

  &.missing {
    border-style: dashed;
    border-color: var(--el-color-warning);
    background: repeating-linear-gradient(
      -45deg,
      color-mix(in srgb, var(--el-color-warning) 14%, var(--el-bg-color)),
      color-mix(in srgb, var(--el-color-warning) 14%, var(--el-bg-color)) 6px,
      color-mix(in srgb, var(--el-color-warning) 5%, var(--el-bg-color)) 6px,
      color-mix(in srgb, var(--el-color-warning) 5%, var(--el-bg-color)) 12px
    );
  }

  &.stale {
    border-color: var(--el-color-warning);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--el-color-warning) 45%, transparent);
  }

  &.foreign {
    border-style: dashed;
  }

  .clipWaveform {
    position: absolute;
    inset: 0;
    z-index: 0;
    pointer-events: none;

    // ACT: 波形只作片段背景参考，压暗画布后不压过片段文字与选中/异常状态；失败提示仍保持原亮度。
    :deep(canvas) {
      opacity: 0.5;
    }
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
      color: var(--el-color-warning);
      background: color-mix(in srgb, var(--el-color-warning) 16%, var(--el-bg-color));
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
    position: relative;
    z-index: 1;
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
  background: var(--brand-500);
  pointer-events: none;
  z-index: 6;
  box-shadow: 0 0 4px color-mix(in srgb, var(--brand-500) 45%, transparent);

  .playheadHandle {
    position: absolute;
    // ACT: 手柄放在标尺底部，避免遮住时间刻度文字；红色竖线仍从标尺顶端贯穿轨道。
    top: calc(var(--timeline-ruler-height) - 10px);
    left: -4px;
    width: 10px;
    height: 10px;
    border-radius: 2px;
    background: var(--brand-500);
    box-shadow: 0 1px 2px color-mix(in srgb, #000 30%, transparent);
  }
}

.selectionCount {
  color: var(--el-text-color-secondary);
  font-size: 11px;
  white-space: nowrap;
}

.selectionBox {
  position: fixed;
  z-index: 20;
  border: 1px solid var(--el-color-primary);
  background: color-mix(in srgb, var(--el-color-primary) 12%, transparent);
  pointer-events: none;
}

.clipMenu {
  position: fixed;
  z-index: 60;
  min-width: 216px;
  max-width: 280px;
  max-height: calc(100vh - 16px);
  overflow-y: auto;
  padding: 4px;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--el-border-color);
  border-radius: var(--ui-radius, 8px);
  background: var(--el-bg-color-overlay);
  box-shadow: var(--el-box-shadow-light);
  font-size: 12px;
  pointer-events: auto;
  visibility: hidden;

  &.positioned {
    visibility: visible;
  }
}

.clipMenuHeader {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 4px;
  padding: 6px 8px 4px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}

.clipMenuTitle {
  color: var(--el-text-color-primary);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.clipMenuBlockHint {
  color: var(--el-color-warning);
  font-size: 11px;
  line-height: 1.4;
}

.clipMenuDivider {
  height: 1px;
  margin: 4px 6px;
  background: var(--el-border-color-lighter);
}

.clipMenuGroup {
  display: flex;
  flex-direction: column;
}

.clipMenuGroupTitle {
  padding: 2px 8px 4px;
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.clipMenuItem {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--el-text-color-regular);
  font-size: 12px;
  text-align: left;
  cursor: pointer;

  &:hover:not(:disabled),
  &.active:not(:disabled) {
    background: var(--el-fill-color-light);
  }

  &:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: -2px;
  }

  &:disabled {
    color: var(--el-text-color-disabled);
    cursor: not-allowed;
  }
}

.clipMenuItemLabel {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.clipMenuItemShortcut,
.clipMenuItemReason {
  flex: 0 0 auto;
  color: var(--el-text-color-placeholder);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.clipMenuItemReason {
  max-width: 120px;
  overflow: hidden;
  color: var(--el-color-warning);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.snapGuide {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--el-color-warning);
  opacity: 0.9;
  pointer-events: none;
  z-index: 5;
}

.clipInspector {
  /* ACT: 检查器宽度按容器断点由布局计算；窄时收进抽屉。 */
  flex: 0 0 var(--timeline-inspector-width, 304px);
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

.inspectorDetails {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 8px;
  border-bottom: 1px dashed color-mix(in srgb, var(--el-border-color-light) 80%, transparent);

  summary {
    color: var(--el-text-color-secondary);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    cursor: pointer;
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

.inspectorParamNotice {
  display: block;
  color: var(--el-color-warning);
  font-size: 10px;
  line-height: 1.4;
}

.effectList {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.effectRow {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 8px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
  background: var(--el-fill-color-blank);
}

.effectRowHead {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.effectRowName {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-primary);
  font-size: 11px;
  font-weight: 600;
}

.trackToggle.soloed {
  color: var(--el-color-warning);
}

.inspectorSectionHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.effectRowExportOnly {
  flex: none;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid color-mix(in srgb, var(--el-color-warning) 45%, transparent);
  color: var(--el-color-warning);
  font-size: 11px;
  line-height: 16px;
}

.effectRowMeta {
  flex-shrink: 0;
  color: var(--el-text-color-secondary);
  font-size: 10px;
}

.effectRowSpacer {
  flex: 1;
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
  &.missing { color: var(--el-color-warning); background: color-mix(in srgb, var(--el-color-warning) 10%, var(--el-bg-color)); }
  &.error { color: var(--el-color-warning); background: color-mix(in srgb, var(--el-color-warning) 10%, var(--el-bg-color)); }
}

:global(html.dark) .clip {
  background: color-mix(in srgb, var(--clipColor) 30%, var(--el-bg-color));
  border-color: color-mix(in srgb, var(--clipColor) 62%, var(--el-border-color));
}

:global(html.dark) .assetChip {
  background: color-mix(in srgb, var(--assetColor) 22%, var(--el-bg-color));
}

@container timelineWorkspace (max-width: 1100px) {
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

  .clipInspector:not(.inspectorDrawer) {
    flex: 0 0 auto;
    max-height: 40vh;
    border-left: 0;
    border-top: 1px solid var(--el-border-color-light);
  }

  /* ACT: 窄屏也保持正文独立滚动，标题固定，不与外层争抢滚轮。 */
  .inspectorBody {
    overflow: auto;
    max-height: 40vh;
  }
}

.clipInspector.inspectorDrawer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 12;
  width: min(340px, 88%);
  max-width: 100%;
  max-height: none;
  border-top: 0;
  border-left: 1px solid var(--el-border-color-light);
  box-shadow: -6px 0 18px rgb(0 0 0 / 12%);
}

.clipInspector.inspectorDrawer .inspectorBody {
  flex: 1;
  max-height: none;
}

@media (max-width: 720px) {
  .timelinePanel {
    --timeline-label-width: 116px;
    padding: 62px 8px 70px;
  }

  .timelineGrid {
    min-width: 100%;
  }

  .inspectorGrid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  /* ACT: 窄屏不隐藏整排轨道操作，改为压缩进更多菜单，动作与数值输入仍可键盘到达。 */
  .trackLabel .trackControls {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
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
.exportRatioPreset {
  width: 104px;
}

:global(.edlImportDialog .edlImportBody) {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

:global(.edlImportDialog .edlImportHint) {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.6;
}

:global(.edlImportDialog .edlImportChoices) {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
}

:global(.edlImportDialog .edlImportChoices .el-radio) {
  margin-right: 0;
}

.rangePanel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.rangeRow,
.rangeField {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}

.rangeHint {
  margin: 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.multicamCreatePanel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.encodingPanel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.encodingSelect {
  width: 148px;
}

.encodingOptionDetail {
  margin-left: 8px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

// ACT: Agent 视图层只用琥珀/中性色提示“正在看什么”，不改变选择、播放头与编辑状态。
.agentViewNotice {
  margin: 0 12px 8px;
  padding: 6px 10px;
  display: flex;
  align-items: center;
  gap: 8px;
  border: 1px solid color-mix(in srgb, var(--el-color-warning) 45%, transparent);
  border-radius: var(--ui-radius-medium, 8px);
  background: color-mix(in srgb, var(--el-color-warning) 9%, transparent);
  color: var(--el-text-color-primary);
  font-size: 12px;
}

.agentViewDot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  background: var(--el-color-warning);
}

.agentViewText {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agentRangeHighlight {
  position: absolute;
  top: var(--timeline-ruler-height);
  bottom: 0;
  box-sizing: border-box;
  border-left: 1px solid color-mix(in srgb, var(--el-color-warning) 70%, transparent);
  border-right: 1px solid color-mix(in srgb, var(--el-color-warning) 70%, transparent);
  background: color-mix(in srgb, var(--el-color-warning) 12%, transparent);
  pointer-events: none;
  z-index: 1;
}

.clip.agentHighlight {
  outline: 2px dashed color-mix(in srgb, var(--el-color-warning) 85%, transparent);
  outline-offset: -2px;
}

.trackRow.agentHighlight .trackLane {
  background-color: color-mix(in srgb, var(--el-color-warning) 6%, transparent);
}

.directorInsertReview {
  margin: 0 12px 8px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border: 1px solid color-mix(in srgb, var(--el-color-warning) 40%, var(--el-border-color));
  border-radius: var(--ui-radius-medium, 8px);
  background: color-mix(in srgb, var(--el-color-warning) 7%, transparent);
}

.directorInsertHeader {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 6px 10px;
}

.directorInsertTitle {
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.directorInsertHint {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.directorInsertList {
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  list-style: none;
}

.directorInsertCard {
  flex: 1 1 340px;
  min-width: 0;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border: 1px solid var(--el-border-color-light);
  border-radius: var(--ui-radius-medium, 8px);
  background: var(--el-bg-color);
}

.directorInsertFacts {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  font-size: 12px;
  color: var(--el-text-color-regular);
}

.directorInsertFact {
  min-width: 0;
}

.directorInsertFile {
  word-break: break-all;
}

.directorInsertActions {
  display: flex;
  align-items: center;
  gap: 8px;
}
</style>
