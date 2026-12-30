import { computeTimelineDuration } from "./serialize.ts";
import type { Timeline } from "./types.ts";

/**
 * 节拍分析：从波形峰值序列提取起音点、估计 BPM，并把切点吸附到节拍、把节拍映射到时间轴 tick。
 *
 * peaks 与 waveform 接口同口径：等间隔取桶的归一化峰值；sampleRateHz 是每秒峰值个数（桶率）。
 * beatsSeconds 是检测到的起音点（漏拍处按周期补齐）；速度做过整倍频归位时，节拍密度仍按起音点给出。
 * ACT: 只用能量差分 + 自适应阈值找起音点，再用起音点间距与自相关联合估 tempo，不引入 FFT/模型依赖；
 * 速度精度受桶率限制（桶率 100 时相邻节拍的取整误差约 1%，换算成 BPM 约 ±1）。
 */

export interface BeatDetectionOptions {
  /** 每秒峰值个数（桶率），默认 50；必须与 peaks 的取样间隔一致。 */
  sampleRateHz?: number;
  /** 最慢节拍，默认 60。 */
  minBpm?: number;
  /** 最快节拍，默认 200。 */
  maxBpm?: number;
  /** 0..1，越大越容易把弱起音也算作 onset；默认 0.5。 */
  sensitivity?: number;
}

export interface BeatDetectionResult {
  /** 估算的 BPM；没有稳定节拍时为 0。 */
  bpm: number;
  /** 节拍时间（秒），按峰值起点计时；缺拍处按估算周期补齐。 */
  beatsSeconds: number[];
  /** 0..1；起音点少、间距不规则或自相关弱时明显下降。 */
  confidence: number;
}

export interface AlignCutsOptions {
  /** 吸附容差（秒），默认 0.08；超过容差的切点保留原值。 */
  toleranceSeconds?: number;
}

/** 桶率默认值：50 对应 20ms 一个峰值，是波形工具 2000 桶 / 40 秒素材的量级。 */
const defaultSampleRateHz = 50;
const defaultMinBpm = 60;
const defaultMaxBpm = 200;
const defaultSensitivity = 0.5;
const defaultAlignToleranceSeconds = 0.08;
/** 自相关最多叠加到 3 倍周期，用来区分“半拍/双拍”歧义。 */
const maxCombMultiple = 3;
/** 区间投票允许的候选周期倍数/分数；起音点落在细分音符或漏拍时仍能投给主节拍。 */
const intervalRatios = [1 / 4, 1 / 3, 1 / 2, 1, 2, 3, 4] as const;
/** 区间与候选周期的相对容差。 */
const intervalToleranceRatio = 0.2;
/** 补齐漏拍时相邻起音点的距离与整数倍周期的相对容差。 */
const fillToleranceRatio = 0.25;
/** 单个空隙最多补齐的拍数，避免把长静音误补成一大片节拍。 */
const maxFilledBeatsPerGap = 8;
/** 分析用的桶率上限：再高也不会让节拍更准，只会让自相关变慢。 */
const maxAnalysisFrameRate = 400;

function finitePositive(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeFrameRate(value: unknown) {
  return Math.min(10_000, finitePositive(value, defaultSampleRateHz));
}

function normalizeTempoRange(minBpm: unknown, maxBpm: unknown) {
  const min = Math.min(400, finitePositive(minBpm, defaultMinBpm));
  const max = Math.min(400, finitePositive(maxBpm, defaultMaxBpm));
  // 上下界写反或相等时退回默认范围，避免搜索区间为空。
  return min < max ? { minBpm: min, maxBpm: max } : { minBpm: defaultMinBpm, maxBpm: defaultMaxBpm };
}

function normalizeSensitivity(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) return defaultSensitivity;
  return Math.min(1, Math.max(0, value));
}

/** 负值、NaN、无穷按 0 处理：波形峰值不应出现这些值，但输入是外部数据，不能让它污染整段分析。 */
function sanitizePeaks(peaks: readonly number[]) {
  return peaks.map(value => (Number.isFinite(value) && value > 0 ? value : 0));
}

interface OnsetAnalysis {
  /** 起音强度包络，自相关用。 */
  strengths: number[];
  /** 起音点所在的峰值下标，升序。 */
  onsets: number[];
}

/**
 * 能量差分 + 自适应阈值提取起音点。
 * 平滑窗约 20ms，阈值取局部均值（约 1 秒窗）与全局强度下限的较大者，再按强度贪心去重，
 * 保证一次起音的多个上升沿只保留一个。
 */
function analyzeOnsets(envelope: readonly number[], frameRate: number, maxBpm: number, sensitivity: number): OnsetAnalysis {
  const count = envelope.length;
  if (count < 2) return { strengths: [], onsets: [] };
  const smoothWindow = Math.max(1, Math.round(frameRate * 0.02));
  const smoothed = new Array<number>(count).fill(0);
  let running = 0;
  for (let index = 0; index < count; index++) {
    running += envelope[index]!;
    if (index >= smoothWindow) running -= envelope[index - smoothWindow]!;
    smoothed[index] = running / Math.min(index + 1, smoothWindow);
  }
  const strengths = new Array<number>(count).fill(0);
  let maxStrength = smoothed[0]!;
  strengths[0] = maxStrength;
  for (let index = 1; index < count; index++) {
    const delta = smoothed[index]! - smoothed[index - 1]!;
    const value = delta > 0 ? delta : 0;
    strengths[index] = value;
    if (value > maxStrength) maxStrength = value;
  }
  if (maxStrength <= 0) return { strengths, onsets: [] };

  const halfWindow = Math.max(1, Math.round(frameRate * 0.5));
  const prefix = new Float64Array(count + 1);
  for (let index = 0; index < count; index++) prefix[index + 1] = prefix[index]! + strengths[index]!;
  // ACT: 灵敏度的口子只调阈值系数，不改平滑窗；越灵敏越容易把弱起音留下，也越容易被噪声带偏。
  const meanFactor = 1.5 - sensitivity;
  const strengthFloor = maxStrength * (0.04 + 0.06 * (1 - sensitivity));
  const minGap = Math.max(1, Math.round((frameRate * 60) / (2 * maxBpm)));

  const candidates: number[] = [];
  for (let index = 0; index < count; index++) {
    const value = strengths[index]!;
    if (value <= 0) continue;
    if (index > 0 && value < strengths[index - 1]!) continue;
    if (index + 1 < count && value <= strengths[index + 1]!) continue;
    const low = Math.max(0, index - halfWindow);
    const high = Math.min(count - 1, index + halfWindow);
    const localMean = (prefix[high + 1]! - prefix[low]!) / (high - low + 1);
    if (value < Math.max(localMean * meanFactor, strengthFloor)) continue;
    candidates.push(index);
  }

  candidates.sort((left, right) => strengths[right]! - strengths[left]! || left - right);
  const occupied = new Uint8Array(count);
  const accepted: number[] = [];
  for (const index of candidates) {
    const low = Math.max(0, index - minGap + 1);
    const high = Math.min(count - 1, index + minGap - 1);
    let blocked = false;
    for (let at = low; at <= high; at++) {
      if (occupied[at]) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    occupied[index] = 1;
    accepted.push(index);
  }
  accepted.sort((left, right) => left - right);
  return { strengths, onsets: accepted };
}

interface TempoEstimate {
  periodFrames: number;
  confidence: number;
}

/**
 * 起音点间距投票 + 起音强度包络自相关联合估 tempo。
 * 间距投票给周期候选“证据量”，自相关叠加 1..3 倍周期给“周期性”，两者都高才是稳定节拍；
 * 选出候选后再用落在整数倍周期附近的间距加权平均，把周期修到亚帧精度。
 */
function estimateTempo(strengths: readonly number[], onsets: readonly number[], frameRate: number, minBpm: number, maxBpm: number): TempoEstimate | undefined {
  const count = strengths.length;
  const minLag = Math.max(1, Math.floor((60 / maxBpm) * frameRate));
  // 搜索上界放宽到最慢节拍的 2 倍周期，让“起音点落在八分音符”这类材料也能投回主节拍。
  const maxLag = Math.min(Math.floor((120 / minBpm) * frameRate), Math.max(1, Math.floor(count / 2)));
  if (maxLag <= minLag) return undefined;
  let energy = 0;
  for (const value of strengths) energy += value * value;
  if (energy <= 0) return undefined;

  const maxAcLag = Math.min(count - 1, maxLag * maxCombMultiple);
  const autocorrelation = new Float64Array(maxAcLag + 1);
  for (let lag = 1; lag <= maxAcLag; lag++) {
    let sum = 0;
    const limit = count - lag;
    for (let index = 0; index < limit; index++) sum += strengths[index]! * strengths[index + lag]!;
    autocorrelation[lag] = sum / energy;
  }

  const gaps: number[] = [];
  for (let index = 1; index < onsets.length; index++) gaps.push(onsets[index]! - onsets[index - 1]!);

  // ACT: 桶率低时真实周期常常落在两帧之间（如 140BPM@50Hz 约 21.4 帧），整数自相关会因漂移掉一半；
  // 打分取 ±1 帧邻域峰值，相当于容忍这一点量化误差。
  const autocorrelationPeak = (lag: number) => {
    const center = Math.round(lag);
    let best = 0;
    for (let offset = -1; offset <= 1; offset++) {
      const at = center + offset;
      if (at < 1 || at > maxAcLag) continue;
      const value = autocorrelation[at]!;
      if (value > best) best = value;
    }
    return Math.max(0, best);
  };

  const combScore = (lag: number) => {
    let sum = 0;
    let weight = 0;
    for (let multiple = 1; multiple <= maxCombMultiple; multiple++) {
      if (Math.round(lag * multiple) < 1 || Math.round(lag * multiple) > maxAcLag) continue;
      sum += autocorrelationPeak(lag * multiple) / multiple;
      weight += 1 / multiple;
    }
    return weight > 0 ? sum / weight : 0;
  };

  const intervalSupport = (lag: number) => {
    if (!gaps.length) return 0;
    let support = 0;
    const tolerance = intervalToleranceRatio * lag;
    for (const gap of gaps) {
      let bestWeight = 0;
      for (const ratio of intervalRatios) {
        const expected = ratio * lag;
        if (Math.abs(gap - expected) > tolerance) continue;
        // 整数倍周期（漏拍）与细分音符（半拍/三连音）都是主节拍的旁证，越远权重越低。
        const weight = ratio >= 1 ? 1 / ratio : ratio;
        if (weight > bestWeight) bestWeight = weight;
      }
      support += bestWeight;
    }
    // ACT: 分母用起音点间隔总数而不是权重和，否则整段都只算“半拍证据”的候选也能拿到满分。
    return support / gaps.length;
  };

  let bestLag = minLag;
  let bestScore = -1;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const score = 0.55 * intervalSupport(lag) + 0.45 * combScore(lag);
    // 同分取更小周期（更快节拍），避免整体被估慢一倍。
    if (score > bestScore + 1e-9) {
      bestScore = score;
      bestLag = lag;
    }
  }

  // 用落在整数倍周期附近的间距做亚帧修正；修不出结果时保留整数帧周期。
  let period = bestLag;
  let periodWeight = 0;
  let periodSum = 0;
  for (const gap of gaps) {
    const multiple = Math.max(1, Math.round(gap / bestLag));
    if (Math.abs(gap - multiple * bestLag) > 0.3 * gap) continue;
    periodSum += gap / multiple;
    periodWeight += 1;
  }
  if (periodWeight > 0) period = periodSum / periodWeight;
  if (!(period > 0) || !Number.isFinite(period)) return undefined;

  const support = intervalSupport(bestLag);
  const comb = combScore(bestLag);
  const evidence = Math.min(1, (onsets.length - 1) / 6);
  const periodic = support * (0.5 + 0.5 * comb);
  const confidence = Math.min(1, Math.max(0, periodic * (0.4 + 0.6 * evidence)));
  return { periodFrames: period, confidence };
}

/** 相邻起音点跨了多个周期（中间漏拍）时按整数倍补齐节拍，其余位置只保留检测到的起音点。 */
function fillMissingBeats(onsets: readonly number[], periodFrames: number) {
  if (onsets.length < 2 || !(periodFrames > 0)) return [...onsets];
  const beats: number[] = [onsets[0]!];
  for (let index = 1; index < onsets.length; index++) {
    const previous = onsets[index - 1]!;
    const current = onsets[index]!;
    const multiple = Math.round((current - previous) / periodFrames);
    if (multiple >= 2 && multiple <= maxFilledBeatsPerGap && Math.abs(current - previous - multiple * periodFrames) <= fillToleranceRatio * periodFrames) {
      for (let step = 1; step < multiple; step++) beats.push(previous + step * periodFrames);
    }
    beats.push(current);
  }
  return beats;
}

/**
 * 从等间隔峰值序列检测节拍。
 *
 * @param peaks 归一化峰值序列（waveform 接口输出），NaN/负值按 0 处理。
 * @param options sampleRateHz 为每秒峰值个数；minBpm/maxBpm 为节拍搜索范围；sensitivity 为起音灵敏度。
 * @returns BPM、节拍秒数与置信度；少于 2 个起音点时返回空结果。
 */
export function detectBeatsFromPeaks(peaks: readonly number[], options: BeatDetectionOptions = {}): BeatDetectionResult {
  const frameRate = normalizeFrameRate(options.sampleRateHz);
  const { minBpm, maxBpm } = normalizeTempoRange(options.minBpm, options.maxBpm);
  const sensitivity = normalizeSensitivity(options.sensitivity);
  let envelope = sanitizePeaks(peaks);
  let analysisFrameRate = frameRate;
  // ACT: 桶率远高于起音变化速度时先按最大值合并到 400Hz 以内，节拍精度不受影响，自相关计算量可控。
  if (analysisFrameRate > maxAnalysisFrameRate) {
    const factor = Math.ceil(analysisFrameRate / maxAnalysisFrameRate);
    const resized = new Array<number>(Math.ceil(envelope.length / factor)).fill(0);
    for (let index = 0; index < envelope.length; index++) {
      const bucket = Math.floor(index / factor);
      if (envelope[index]! > resized[bucket]!) resized[bucket] = envelope[index]!;
    }
    envelope = resized;
    analysisFrameRate = analysisFrameRate / factor;
  }
  const { strengths, onsets } = analyzeOnsets(envelope, analysisFrameRate, maxBpm, sensitivity);
  if (onsets.length < 2) return { bpm: 0, beatsSeconds: [], confidence: 0 };
  const estimate = estimateTempo(strengths, onsets, analysisFrameRate, minBpm, maxBpm);
  if (!estimate) return { bpm: 0, beatsSeconds: [], confidence: 0 };

  let bpm = (60 * analysisFrameRate) / estimate.periodFrames;
  // ACT: 搜索区间外只做一次整倍频归位（半拍/双拍）；找不到落在区间内的倍频时保持实测值，
  // 不硬夹到边界，避免把真实速度改成相邻的整数拍。
  if (bpm > maxBpm && bpm / 2 >= minBpm) bpm /= 2;
  else if (bpm < minBpm && bpm * 2 <= maxBpm) bpm *= 2;
  if (!Number.isFinite(bpm) || bpm <= 0) return { bpm: 0, beatsSeconds: [], confidence: 0 };
  const periodFrames = (60 * analysisFrameRate) / bpm;
  const beatsFrames = fillMissingBeats(onsets, periodFrames);
  return {
    bpm: Math.round(bpm * 100) / 100,
    // 秒数取到毫秒：既保留桶率允许的精度，也避免返回值里出现 0.30000000000000004 这类浮点尾巴。
    beatsSeconds: beatsFrames.map(frame => Math.round((frame / analysisFrameRate) * 1000) / 1000),
    confidence: Math.round(estimate.confidence * 1000) / 1000,
  };
}

function nearestBeat(sortedBeats: readonly number[], target: number) {
  let low = 0;
  let high = sortedBeats.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sortedBeats[middle]! < target) low = middle + 1;
    else high = middle;
  }
  if (low === 0) return sortedBeats[0]!;
  if (low >= sortedBeats.length) return sortedBeats[sortedBeats.length - 1]!;
  const upper = sortedBeats[low]!;
  const lower = sortedBeats[low - 1]!;
  return target - lower <= upper - target ? lower : upper;
}

/**
 * 把切点吸附到最近的节拍。
 *
 * clipStartSeconds 是切点所在片段在时间轴上的起点，cutsSeconds 是片段内相对时间，beatsSeconds 是
 * 时间轴时间；容差内的切点吸附到节拍，超出容差的保留原值。结果保持输入顺序，吸附后不会与上一个
 * 切点重合（同一节拍只允许一个切点吸附过去）。
 */
export function alignCutsToBeats(
  clipStartSeconds: number,
  cutsSeconds: readonly number[],
  beatsSeconds: readonly number[],
  options: AlignCutsOptions = {},
): number[] {
  const clipStart = Number.isFinite(clipStartSeconds) ? clipStartSeconds : 0;
  const tolerance = finitePositive(options.toleranceSeconds, defaultAlignToleranceSeconds);
  const beats = [...new Set(beatsSeconds.filter(value => Number.isFinite(value)))].sort((left, right) => left - right);
  if (!beats.length) return [...cutsSeconds];
  let last = -Infinity;
  return cutsSeconds.map(cut => {
    if (!Number.isFinite(cut)) return cut;
    const nearest = nearestBeat(beats, clipStart + cut);
    const snapped = nearest - clipStart;
    // ACT: 吸附后必须严格排在已有切点之后，否则宁可不吸附，避免两个切点落到同一节拍。
    const aligned = Math.abs(nearest - (clipStart + cut)) <= tolerance && snapped > last ? snapped : cut;
    last = aligned;
    return aligned;
  });
}

/**
 * 把节拍映射到时间轴 tick，按 timebase 四舍五入，越界节拍夹到 [0, 总时长] 并去重。
 * 时间轴为空（总时长为 0）时返回空网格。
 */
export function buildBeatGrid(timeline: Timeline, beatsSeconds: readonly number[]): number[] {
  const durationTicks = Math.max(0, timeline.duration?.ticks ?? computeTimelineDuration(timeline).ticks);
  if (durationTicks <= 0) return [];
  const ticks = new Set<number>();
  for (const seconds of beatsSeconds) {
    if (!Number.isFinite(seconds)) continue;
    const tick = Math.round(seconds * timeline.timebase);
    ticks.add(Math.min(durationTicks, Math.max(0, tick)));
  }
  return [...ticks].sort((left, right) => left - right);
}
