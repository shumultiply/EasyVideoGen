<template>
  <section class="audioMixerPanel" data-audio-mixer-panel aria-label="音频混音">
    <header class="mixerHeader">
      <span class="mixerTitle">混音</span>
      <el-tag size="small" effect="plain" :type="canEdit ? 'success' : 'info'" data-mixer-state>{{ canEdit ? "可编辑" : "只读" }}</el-tag>
    </header>

    <p class="mixerHint">音量、声像与限幅只影响声音，不改画面；主总线作用于最终混音。</p>

    <section class="mixerSection" data-mixer-buses>
      <div class="mixerSectionHead">
        <span class="mixerSectionTitle">音频总线</span>
        <el-button text size="small" :disabled="!canEdit" data-mixer-bus-add @click="onAddBus">新增总线</el-button>
      </div>
      <p class="mixerHint">总线把若干音频轨汇总后再进主总线，可单独调音量、限幅或静音。</p>
      <p class="mixerHint mixerWarnHint">删除总线会把原属轨道改回直接进主总线。</p>
      <p v-if="!buses.length" class="mixerEmpty" data-mixer-bus-empty>没有总线；新增后可在下方轨道里选择。</p>

      <div v-for="bus in buses" :key="bus.id" class="mixerTrack" :data-mixer-bus="bus.id">
        <div class="mixerTrackHead">
          <el-input
            class="mixerBusName"
            :model-value="bus.name ?? ''"
            size="small"
            placeholder="总线名称"
            :disabled="!canEdit"
            :aria-label="`${busLabel(bus)} 名称`"
            data-mixer-bus-name
            @change="value => onBusName(bus, value)" />
          <el-tag v-if="bus.muted" size="small" type="warning" effect="plain">静音</el-tag>
          <span class="mixerValue" data-mixer-bus-gain>{{ masterGainLabel(bus.volumeDb) }}</span>
          <el-popconfirm
            title="删除后，分配到此总线的轨道改为直接进入主总线。确定删除？"
            confirmButtonText="删除"
            cancelButtonText="取消"
            @confirm="onRemoveBus(bus)">
            <template #reference>
              <el-button text size="small" :disabled="!canEdit" data-mixer-bus-remove>删除</el-button>
            </template>
          </el-popconfirm>
        </div>

        <div class="mixerField">
          <span>总线音量（dB）</span>
          <div class="mixerSliderRow">
            <el-slider
              class="mixerSlider"
              :model-value="bus.volumeDb ?? 0"
              :min="masterVolumeBounds.min"
              :max="masterVolumeBounds.max"
              :step="0.5"
              :show-tooltip="false"
              :disabled="!canEdit"
              :aria-label="`${busLabel(bus)} 音量（dB）`"
              data-mixer-bus-volume
              @input="value => onBusVolume(bus, value)" />
            <el-input-number
              class="mixerNumber"
              :model-value="bus.volumeDb ?? 0"
              :min="masterVolumeBounds.min"
              :max="masterVolumeBounds.max"
              :step="0.5"
              :precision="1"
              :controls="false"
              size="small"
              :disabled="!canEdit"
              :aria-label="`${busLabel(bus)} 音量（dB）`"
              data-mixer-bus-volume-input
              @change="value => onBusVolume(bus, value)" />
          </div>
        </div>

        <div class="mixerLimiter" data-mixer-bus-limiter>
          <div class="mixerLimiterHead">
            <span>总线限幅器</span>
            <el-switch
              :model-value="hasLimiter(bus.limiter)"
              size="small"
              :disabled="!canEdit"
              :aria-label="`${busLabel(bus)} 限幅器`"
              data-mixer-bus-limiter-toggle
              @change="value => onBusLimiterToggle(bus, value)" />
          </div>
          <div v-if="hasLimiter(bus.limiter)" class="mixerGrid">
            <label class="mixerField">
              <span>峰值上限（dBFS）</span>
              <el-input-number
                :model-value="limiterDraft(bus.limiter).ceilingDbfs"
                :min="limiterCeilingBounds.min"
                :max="limiterCeilingBounds.max"
                :step="0.5"
                :precision="1"
                :controls="false"
                size="small"
                :disabled="!canEdit"
                data-mixer-bus-limiter-ceiling
                @change="value => onBusLimiterField(bus, 'ceilingDbfs', value)" />
            </label>
            <label class="mixerField">
              <span>释放（毫秒）</span>
              <el-input-number
                :model-value="limiterDraft(bus.limiter).releaseMs"
                :min="limiterReleaseBounds.min"
                :max="limiterReleaseBounds.max"
                :step="10"
                :precision="0"
                :controls="false"
                size="small"
                :disabled="!canEdit"
                data-mixer-bus-limiter-release
                @change="value => onBusLimiterField(bus, 'releaseMs', value)" />
            </label>
          </div>
        </div>

        <div class="mixerLimiterHead">
          <span>静音整条总线</span>
          <el-switch
            :model-value="bus.muted === true"
            size="small"
            :disabled="!canEdit"
            :aria-label="`${busLabel(bus)} 静音`"
            data-mixer-bus-muted
            @change="value => onBusMuted(bus, value)" />
        </div>
      </div>
    </section>

    <section class="mixerSection" data-mixer-master>
      <div class="mixerSectionHead">
        <span class="mixerSectionTitle">主总线</span>
        <span class="mixerValue" data-mixer-master-gain>{{ masterGainText }}</span>
      </div>

      <div class="mixerField">
        <span>主音量（dB）</span>
        <div class="mixerSliderRow">
          <el-slider
            class="mixerSlider"
            :model-value="masterVolumeDb"
            :min="masterVolumeBounds.min"
            :max="masterVolumeBounds.max"
            :step="0.5"
            :show-tooltip="false"
            :disabled="!canEdit"
            aria-label="主音量（dB）"
            data-mixer-master-volume-slider
            @input="onMasterVolume" />
          <el-input-number
            class="mixerNumber"
            :model-value="masterVolumeDb"
            :min="masterVolumeBounds.min"
            :max="masterVolumeBounds.max"
            :step="0.5"
            :precision="1"
            :controls="false"
            size="small"
            :disabled="!canEdit"
            aria-label="主音量（dB）"
            data-mixer-master-volume
            @change="onMasterVolume" />
        </div>
      </div>

      <div class="mixerLimiter" data-mixer-master-limiter>
        <div class="mixerLimiterHead">
          <span>主总线限幅器</span>
          <el-switch
            :model-value="hasLimiter(timeline.masterAudio?.limiter)"
            size="small"
            :disabled="!canEdit"
            aria-label="主总线限幅器"
            data-mixer-master-limiter-toggle
            @change="onMasterLimiterToggle" />
        </div>
        <div v-if="hasLimiter(timeline.masterAudio?.limiter)" class="mixerGrid">
          <label class="mixerField">
            <span>峰值上限（dBFS）</span>
            <el-input-number
              :model-value="masterLimiter.ceilingDbfs"
              :min="limiterCeilingBounds.min"
              :max="limiterCeilingBounds.max"
              :step="0.5"
              :precision="1"
              :controls="false"
              size="small"
              :disabled="!canEdit"
              data-mixer-master-limiter-ceiling
              @change="value => onMasterLimiterField('ceilingDbfs', value)" />
          </label>
          <label class="mixerField">
            <span>释放（毫秒）</span>
            <el-input-number
              :model-value="masterLimiter.releaseMs"
              :min="limiterReleaseBounds.min"
              :max="limiterReleaseBounds.max"
              :step="10"
              :precision="0"
              :controls="false"
              size="small"
              :disabled="!canEdit"
              data-mixer-master-limiter-release
              @change="value => onMasterLimiterField('releaseMs', value)" />
          </label>
        </div>
      </div>

      <div class="mixerField">
        <span>交付响度目标（LUFS）</span>
        <div class="mixerSliderRow">
          <el-input-number
            class="mixerNumber"
            :model-value="timeline.masterAudio?.loudnessTargetLufs"
            :min="loudnessBounds.min"
            :max="loudnessBounds.max"
            :step="0.5"
            :precision="1"
            :controls="false"
            size="small"
            :disabled="!canEdit"
            placeholder="不约束"
            aria-label="交付响度目标（LUFS）"
            data-mixer-master-loudness
            @change="onMasterLoudness" />
          <el-button
            text
            size="small"
            :disabled="!canEdit || timeline.masterAudio?.loudnessTargetLufs === undefined"
            data-mixer-master-loudness-clear
            @click="clearMasterLoudness">不约束</el-button>
        </div>
      </div>
    </section>

    <section class="mixerSection" data-mixer-tracks>
      <div class="mixerSectionHead">
        <span class="mixerSectionTitle">轨道</span>
        <span class="mixerValue">{{ tracks.length }} 条音频轨</span>
      </div>
      <p v-if="!tracks.length" class="mixerEmpty" data-mixer-empty>没有音频轨；添加音频轨后可在这里调音量、声像与限幅。</p>

      <div v-for="track in tracks" :key="track.id" class="mixerTrack" :data-mixer-track="track.id">
        <div class="mixerTrackHead">
          <span class="mixerTrackName">{{ trackLabel(track) }}</span>
          <el-tag v-if="track.muted" size="small" type="warning" effect="plain">静音</el-tag>
          <span class="mixerValue" data-mixer-track-volume-label>{{ trackVolumePercent(track.volume) }}%</span>
        </div>

        <div class="mixerField">
          <span>音量</span>
          <div class="mixerSliderRow">
            <el-slider
              class="mixerSlider"
              :model-value="track.volume ?? 1"
              :min="0"
              :max="2"
              :step="0.01"
              :show-tooltip="false"
              :disabled="!canEdit"
              :aria-label="`${trackLabel(track)} 音量`"
              data-mixer-track-volume
              @input="value => onTrackVolume(track, value)" />
            <el-input-number
              class="mixerNumber"
              :model-value="trackVolumePercent(track.volume)"
              :min="0"
              :max="200"
              :step="5"
              :precision="0"
              :controls="false"
              size="small"
              :disabled="!canEdit"
              :aria-label="`${trackLabel(track)} 音量百分比`"
              data-mixer-track-volume-input
              @change="value => onTrackVolumePercent(track, value)" />
          </div>
        </div>

        <div class="mixerField">
          <span>声像 <span class="mixerValue" data-mixer-track-pan-label>{{ panLabel(track.pan) }}</span></span>
          <el-slider
            class="mixerSlider"
            :model-value="trackPan(track)"
            :min="-1"
            :max="1"
            :step="0.01"
            :show-tooltip="false"
            :disabled="!canEdit"
            :aria-label="`${trackLabel(track)} 声像，-1 最左、1 最右`"
            data-mixer-track-pan
            @input="value => onTrackPan(track, value)" />
        </div>

        <div class="mixerField">
          <span>输出总线</span>
          <el-select
            :model-value="track.busId ?? ''"
            size="small"
            :disabled="!canEdit || !buses.length"
            :aria-label="`${trackLabel(track)} 输出总线`"
            data-mixer-track-bus
            @change="value => onTrackBus(track, value)">
            <el-option label="直接进主总线" value="" />
            <el-option v-for="bus in buses" :key="bus.id" :label="busLabel(bus)" :value="bus.id" />
          </el-select>
        </div>

        <div class="mixerLimiter" data-mixer-track-limiter>
          <div class="mixerLimiterHead">
            <span>限幅器</span>
            <el-switch
              :model-value="hasLimiter(track.limiter)"
              size="small"
              :disabled="!canEdit"
              :aria-label="`${trackLabel(track)} 限幅器`"
              data-mixer-track-limiter-toggle
              @change="value => onTrackLimiterToggle(track, value)" />
          </div>
          <div v-if="hasLimiter(track.limiter)" class="mixerGrid">
            <label class="mixerField">
              <span>峰值上限（dBFS）</span>
              <el-input-number
                :model-value="limiterDraft(track.limiter).ceilingDbfs"
                :min="limiterCeilingBounds.min"
                :max="limiterCeilingBounds.max"
                :step="0.5"
                :precision="1"
                :controls="false"
                size="small"
                :disabled="!canEdit"
                data-mixer-track-limiter-ceiling
                @change="value => onTrackLimiterField(track, 'ceilingDbfs', value)" />
            </label>
            <label class="mixerField">
              <span>释放（毫秒）</span>
              <el-input-number
                :model-value="limiterDraft(track.limiter).releaseMs"
                :min="limiterReleaseBounds.min"
                :max="limiterReleaseBounds.max"
                :step="10"
                :precision="0"
                :controls="false"
                size="small"
                :disabled="!canEdit"
                data-mixer-track-limiter-release
                @change="value => onTrackLimiterField(track, 'releaseMs', value)" />
            </label>
          </div>
        </div>

        <div class="mixerDucking" data-mixer-track-ducking>
          <div class="mixerLimiterHead">
            <span>自动闪避（ducking）</span>
            <el-switch
              :model-value="hasDucking(track.ducking)"
              size="small"
              :disabled="!canEdit || (!hasDucking(track.ducking) && !duckingCandidatesFor(track).length)"
              :aria-label="`${trackLabel(track)} 自动闪避`"
              data-mixer-track-ducking-toggle
              @change="value => onTrackDuckingToggle(track, value)" />
          </div>

          <p
            v-if="!hasDucking(track.ducking) && !duckingCandidatesFor(track).length"
            class="mixerHint"
            data-mixer-track-ducking-empty>
            没有可用的触发轨：需要另一条音频轨或带原声的视频轨。
          </p>

          <template v-else-if="hasDucking(track.ducking)">
            <p
              class="mixerHint"
              :class="{ mixerWarnHint: !duckingCoverageFor(track).active }"
              data-mixer-track-ducking-status>
              {{ duckingCoverageFor(track).label }}
            </p>
            <p class="mixerHint mixerWarnHint">预览为近似包络，导出为 sidechain 压缩；阈值与比率只影响导出。</p>

            <label class="mixerField">
              <span>触发轨</span>
              <el-select
                :model-value="track.ducking?.triggerTrackId ?? ''"
                size="small"
                :disabled="!canEdit"
                :aria-label="`${trackLabel(track)} 自动闪避触发轨`"
                data-mixer-track-ducking-trigger
                @change="value => onTrackDuckingTrigger(track, value)">
                <el-option
                  v-for="candidate in duckingCandidatesFor(track)"
                  :key="candidate.id"
                  :label="trackLabel(candidate)"
                  :value="candidate.id" />
              </el-select>
            </label>

            <div class="mixerGrid">
              <label class="mixerField">
                <span>压低声量（dB）</span>
                <el-input-number
                  :model-value="duckingAmount(track.ducking)"
                  :min="duckingBounds.amountDb.min"
                  :max="duckingBounds.amountDb.max"
                  :step="1"
                  :precision="0"
                  :controls="false"
                  size="small"
                  :disabled="!canEdit"
                  :aria-label="`${trackLabel(track)} 自动闪避压低声量（dB）`"
                  data-mixer-track-ducking-amount
                  @change="value => onTrackDuckingField(track, 'amountDb', value)" />
              </label>
              <label class="mixerField">
                <span>阈值（dBFS）</span>
                <el-input-number
                  :model-value="track.ducking?.thresholdDb"
                  :placeholder="duckingDefaultLabel('thresholdDb')"
                  :min="duckingBounds.thresholdDb.min"
                  :max="duckingBounds.thresholdDb.max"
                  :step="1"
                  :precision="0"
                  :controls="false"
                  size="small"
                  :disabled="!canEdit"
                  :aria-label="`${trackLabel(track)} 自动闪避阈值（dBFS）`"
                  data-mixer-track-ducking-threshold
                  @change="value => onTrackDuckingField(track, 'thresholdDb', value)" />
              </label>
              <label class="mixerField">
                <span>比率</span>
                <el-input-number
                  :model-value="track.ducking?.ratio"
                  :placeholder="duckingDefaultLabel('ratio')"
                  :min="duckingBounds.ratio.min"
                  :max="duckingBounds.ratio.max"
                  :step="0.5"
                  :precision="1"
                  :controls="false"
                  size="small"
                  :disabled="!canEdit"
                  :aria-label="`${trackLabel(track)} 自动闪避比率`"
                  data-mixer-track-ducking-ratio
                  @change="value => onTrackDuckingField(track, 'ratio', value)" />
              </label>
              <label class="mixerField">
                <span>触发时间（毫秒）</span>
                <el-input-number
                  :model-value="track.ducking?.attackMs"
                  :placeholder="duckingDefaultLabel('attackMs')"
                  :min="duckingBounds.attackMs.min"
                  :max="duckingBounds.attackMs.max"
                  :step="10"
                  :precision="0"
                  :controls="false"
                  size="small"
                  :disabled="!canEdit"
                  :aria-label="`${trackLabel(track)} 自动闪避触发时间（毫秒）`"
                  data-mixer-track-ducking-attack
                  @change="value => onTrackDuckingField(track, 'attackMs', value)" />
              </label>
              <label class="mixerField">
                <span>释放时间（毫秒）</span>
                <el-input-number
                  :model-value="track.ducking?.releaseMs"
                  :placeholder="duckingDefaultLabel('releaseMs')"
                  :min="duckingBounds.releaseMs.min"
                  :max="duckingBounds.releaseMs.max"
                  :step="10"
                  :precision="0"
                  :controls="false"
                  size="small"
                  :disabled="!canEdit"
                  :aria-label="`${trackLabel(track)} 自动闪避释放时间（毫秒）`"
                  data-mixer-track-ducking-release
                  @change="value => onTrackDuckingField(track, 'releaseMs', value)" />
              </label>
            </div>
          </template>
        </div>
      </div>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";
import {
  audioLimiterBounds,
  loudnessTargetLufsBounds,
  masterAudioVolumeDbBounds,
  type Timeline,
  type TimelineAudioBus,
  type TimelineAudioLimiter,
  type TimelineTrack,
} from "@easyvideogen/node-shared/timeline";
import {
  audioBusCommandBuses,
  audioMixerTracks,
  duckingAmount,
  duckingBounds,
  duckingCandidates,
  duckingCoverage,
  duckingDefaultLabel,
  duckingFieldPatch,
  duckingTogglePatch,
  hasDucking,
  hasLimiter,
  limiterDraft,
  limiterTogglePatch,
  masterGainLabel,
  nextAudioBus,
  panLabel,
  trackVolumePercent,
  type AudioMixerCommandName,
  type DuckingFieldName,
} from "./audioMixerPanelHelpers";

const props = defineProps<{
  timeline: Timeline;
  canEdit: boolean;
}>();

const emit = defineEmits<{
  command: [payload: { name: AudioMixerCommandName; args: Record<string, unknown>; coalesce?: boolean }];
}>();

const masterVolumeBounds = masterAudioVolumeDbBounds;
const loudnessBounds = loudnessTargetLufsBounds;
const limiterCeilingBounds = audioLimiterBounds.ceilingDbfs;
const limiterReleaseBounds = audioLimiterBounds.releaseMs;

const tracks = computed(() => audioMixerTracks(props.timeline));
const buses = computed(() => props.timeline.audioBuses ?? []);
const masterVolumeDb = computed(() => props.timeline.masterAudio?.volume ?? 0);
const masterGainText = computed(() => masterGainLabel(props.timeline.masterAudio?.volume));
const masterLimiter = computed(() => limiterDraft(props.timeline.masterAudio?.limiter));

function trackLabel(track: TimelineTrack): string {
  return track.name || track.id;
}

function busLabel(bus: TimelineAudioBus): string {
  return bus.name || bus.id;
}

function sliderNumber(value: number | number[] | undefined): number | undefined {
  const number = Array.isArray(value) ? value[0] : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

function trackPan(track: TimelineTrack): number {
  const pan = track.pan;
  return pan === undefined || !Number.isFinite(pan) ? 0 : Math.min(1, Math.max(-1, pan));
}

function emitTrackSettings(trackId: string, patch: Record<string, unknown>, coalesce = false) {
  emit("command", { name: "updateTrackSettings", args: { trackId, ...patch }, coalesce });
}

function emitMasterAudio(patch: Record<string, unknown>, coalesce = false) {
  emit("command", { name: "updateMasterAudio", args: patch, coalesce });
}

/** 总线列表整体替换：一次命令一次撤销，新增/改名/调音量/限幅/静音/删除都走这里。 */
function emitBuses(next: readonly TimelineAudioBus[], coalesce = false) {
  emitMasterAudio({ buses: audioBusCommandBuses(next) }, coalesce);
}

/** 复制一条总线并覆盖给定字段；null 表示清除该字段，不在拷贝里留 undefined 键。 */
function patchBus(
  bus: TimelineAudioBus,
  patch: { name?: string | null; volumeDb?: number; limiter?: TimelineAudioLimiter | null; muted?: boolean },
): TimelineAudioBus {
  const next: TimelineAudioBus = { ...bus };
  if (patch.name !== undefined) {
    if (patch.name === null) delete next.name;
    else next.name = patch.name;
  }
  if (patch.volumeDb !== undefined) next.volumeDb = patch.volumeDb;
  if (patch.muted !== undefined) next.muted = patch.muted;
  if (patch.limiter !== undefined) {
    if (patch.limiter === null) delete next.limiter;
    else next.limiter = patch.limiter;
  }
  return next;
}

function updateBus(
  bus: TimelineAudioBus,
  patch: { name?: string | null; volumeDb?: number; limiter?: TimelineAudioLimiter | null; muted?: boolean },
  coalesce = false,
) {
  emitBuses(buses.value.map(item => item.id === bus.id ? patchBus(item, patch) : item), coalesce);
}

function onAddBus() {
  emitBuses([...buses.value, nextAudioBus(props.timeline.audioBuses)]);
}

function onRemoveBus(bus: TimelineAudioBus) {
  emitBuses(buses.value.filter(item => item.id !== bus.id));
}

function onBusName(bus: TimelineAudioBus, value: string) {
  updateBus(bus, { name: value.trim() || null });
}

function onBusVolume(bus: TimelineAudioBus, value: number | number[] | undefined) {
  const volumeDb = sliderNumber(value);
  if (volumeDb === undefined) return;
  updateBus(bus, { volumeDb }, true);
}

function onBusLimiterToggle(bus: TimelineAudioBus, value: boolean | string | number) {
  updateBus(bus, { limiter: limiterTogglePatch(value === true) });
}

function onBusLimiterField(bus: TimelineAudioBus, key: "ceilingDbfs" | "releaseMs", value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) return;
  updateBus(bus, { limiter: { ...bus.limiter, [key]: value } });
}

function onBusMuted(bus: TimelineAudioBus, value: boolean | string | number) {
  updateBus(bus, { muted: value === true });
}

function onTrackVolume(track: TimelineTrack, value: number | number[] | undefined) {
  const volume = sliderNumber(value);
  if (volume === undefined) return;
  emitTrackSettings(track.id, { volume: Math.max(0, volume) }, true);
}

function onTrackVolumePercent(track: TimelineTrack, value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) return;
  emitTrackSettings(track.id, { volume: Math.max(0, value) / 100 });
}

function onTrackPan(track: TimelineTrack, value: number | number[] | undefined) {
  const pan = sliderNumber(value);
  if (pan === undefined) return;
  emitTrackSettings(track.id, { pan: Math.min(1, Math.max(-1, pan)) }, true);
}

function onTrackBus(track: TimelineTrack, value: string) {
  emitTrackSettings(track.id, { busId: value ? value : null });
}

function onTrackLimiterToggle(track: TimelineTrack, value: boolean | string | number) {
  emitTrackSettings(track.id, { limiter: limiterTogglePatch(value === true) });
}

function onTrackLimiterField(track: TimelineTrack, key: "ceilingDbfs" | "releaseMs", value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) return;
  emitTrackSettings(track.id, { limiter: { [key]: value } });
}

function duckingCandidatesFor(track: TimelineTrack): TimelineTrack[] {
  return duckingCandidates(props.timeline, track.id);
}

function duckingCoverageFor(track: TimelineTrack) {
  return duckingCoverage(props.timeline, track);
}

function onTrackDuckingToggle(track: TimelineTrack, value: boolean | string | number) {
  const enabled = value === true;
  const triggerTrackId = enabled ? duckingCandidatesFor(track)[0]?.id : undefined;
  emitTrackSettings(track.id, { ducking: duckingTogglePatch(enabled, triggerTrackId) });
}

function onTrackDuckingTrigger(track: TimelineTrack, triggerTrackId: string) {
  if (!track.ducking || !triggerTrackId || triggerTrackId === track.ducking.triggerTrackId) return;
  emitTrackSettings(track.id, { ducking: { ...track.ducking, triggerTrackId } });
}

// ACT: 数值字段连续修改合并成一次撤销，避免拖动数值框留下一串历史。
function onTrackDuckingField(track: TimelineTrack, field: DuckingFieldName, value: number | null | undefined) {
  if (!track.ducking) return;
  emitTrackSettings(track.id, { ducking: duckingFieldPatch(track.ducking, field, value) }, true);
}

function onMasterVolume(value: number | number[] | undefined) {
  const volume = sliderNumber(value);
  if (volume === undefined) return;
  emitMasterAudio({ volume }, true);
}

function onMasterLimiterToggle(value: boolean | string | number) {
  emitMasterAudio({ limiter: limiterTogglePatch(value === true) });
}

function onMasterLimiterField(key: "ceilingDbfs" | "releaseMs", value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) return;
  emitMasterAudio({ limiter: { [key]: value } });
}

function onMasterLoudness(value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) return;
  emitMasterAudio({ loudnessTargetLufs: value });
}

function clearMasterLoudness() {
  emitMasterAudio({ loudnessTargetLufs: null });
}
</script>

<style scoped lang="scss">
.audioMixerPanel {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  overflow-y: auto;
}

.mixerHeader {
  display: flex;
  align-items: center;
  gap: 6px;
}

.mixerTitle {
  font-size: 12px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.mixerHeader .el-tag {
  margin-left: auto;
}

.mixerHint {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.mixerWarnHint {
  color: var(--el-color-warning);
}

.mixerSection {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.mixerSectionHead {
  display: flex;
  align-items: center;
  gap: 6px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  padding-bottom: 3px;
}

.mixerSectionTitle {
  font-size: 12px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.mixerValue {
  margin-left: auto;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.mixerField {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;

  :deep(.el-input-number) {
    width: 100%;
  }

  :deep(.el-input__inner) {
    font-variant-numeric: tabular-nums;
  }
}

.mixerSliderRow {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.mixerSlider {
  flex: 1;
  min-width: 0;
}

.mixerNumber {
  width: 76px;
  flex: 0 0 76px;
}

.mixerGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 6px;
}

.mixerLimiter {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.mixerLimiterHead {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.mixerLimiterHead .el-switch {
  margin-left: auto;
}

.mixerDucking {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 6px;
  border-top: 1px dashed var(--el-border-color-lighter);
}

.mixerEmpty {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.mixerTrack {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
  background: var(--el-fill-color-blank);
}

.mixerTrackHead {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.mixerTrackName {
  min-width: 0;
  overflow: hidden;
  color: var(--el-text-color-primary);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mixerBusName {
  flex: 1;
  min-width: 0;
}

.mixerField :deep(.el-select) {
  width: 100%;
}
</style>
