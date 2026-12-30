import { types } from "node:util";
import { Mp3Encoder } from "@breezystack/lamejs";
import { WaveFile } from "wavefile";
import type { AudioConvertOptions } from "@easyvideogen/providers";

const maxInputBytes = 100 * 1024 * 1024;
// ACT: 上限按 48kHz 立体声 30 分钟估算，防止畸形 WAV 头声称超长时长耗尽内存。
const maxSamplesPerChannel = 48000 * 60 * 30;
const mimeTypes = { wav: "audio/wav", mp3: "audio/mpeg" } as const;
const mp3BlockSize = 1152;

function invalid(message: string): never {
  throw new Error(message);
}

/**
 * 仅接受内存中的 WAV 字节并返回处理后的内存字节，不读写文件、不解析路径或 URL。
 * ACT: 只支持 WAV 输入（wavefile 无法解码 mp3/aac 等压缩格式），转码到 mp3 通过 lamejs 编码实现。
 */
export async function convertAudio(input: Uint8Array, options: AudioConvertOptions, signal?: AbortSignal): Promise<{ data: Uint8Array; mimeType: string }> {
  signal?.throwIfAborted();
  // 供应商代码运行在独立 VM realm，TypedArray 跨 realm 不满足 instanceof，须用 util.types 判断。
  if (!types.isUint8Array(input)) invalid("音频输入必须是 Uint8Array");
  if (input.byteLength === 0 || input.byteLength > maxInputBytes) invalid("音频输入大小无效");
  if (options.format !== "wav" && options.format !== "mp3") invalid("输出格式仅支持 wav 或 mp3");
  const { startSeconds, endSeconds, sampleRate: targetSampleRate, bitrateKbps } = options;
  if (startSeconds !== undefined && !(Number.isFinite(startSeconds) && startSeconds >= 0)) invalid("裁剪起点无效");
  if (endSeconds !== undefined && !(Number.isFinite(endSeconds) && endSeconds > 0)) invalid("裁剪终点无效");
  if (startSeconds !== undefined && endSeconds !== undefined && startSeconds >= endSeconds) invalid("裁剪区间无效");
  if (targetSampleRate !== undefined && !(Number.isInteger(targetSampleRate) && targetSampleRate >= 4000 && targetSampleRate <= 192000)) invalid("采样率无效");
  if (bitrateKbps !== undefined && !(Number.isInteger(bitrateKbps) && bitrateKbps >= 32 && bitrateKbps <= 320)) invalid("MP3 比特率无效");

  let wave: WaveFile;
  try { wave = new WaveFile(Uint8Array.from(input)); }
  catch { invalid("音频输入不是有效的 WAV 数据"); }

  const fmt = wave.fmt as { numChannels: number; sampleRate: number };
  const numChannels = fmt.numChannels;
  const sourceSampleRate = fmt.sampleRate;
  if (!Number.isInteger(numChannels) || numChannels < 1 || numChannels > 2) invalid("仅支持单声道或双声道音频");
  if (!Number.isInteger(sourceSampleRate) || sourceSampleRate <= 0) invalid("音频采样率无效");

  const raw = wave.getSamples(false, Int16Array) as unknown as Int16Array | Int16Array[];
  const channels = numChannels === 1 ? [raw as Int16Array] : raw as Int16Array[];
  const totalSamples = channels[0]?.length ?? 0;
  if (totalSamples === 0 || totalSamples > maxSamplesPerChannel) invalid("音频时长无效或超出限制");

  const startSample = startSeconds !== undefined ? Math.round(startSeconds * sourceSampleRate) : 0;
  const endSample = endSeconds !== undefined ? Math.round(endSeconds * sourceSampleRate) : totalSamples;
  if (startSample < 0 || endSample > totalSamples || startSample >= endSample) invalid("裁剪区间超出音频长度");
  const trimmed = channels.map(channel => channel.subarray(startSample, endSample));

  signal?.throwIfAborted();
  const output = new WaveFile();
  output.fromScratch(numChannels, sourceSampleRate, "16", numChannels === 1 ? trimmed[0] : trimmed);
  if (targetSampleRate !== undefined && targetSampleRate !== sourceSampleRate) output.toSampleRate(targetSampleRate);
  const finalSampleRate = targetSampleRate ?? sourceSampleRate;

  if (options.format === "wav") return { data: output.toBuffer(), mimeType: mimeTypes.wav };

  signal?.throwIfAborted();
  const pcm = output.getSamples(false, Int16Array) as unknown as Int16Array | Int16Array[];
  const pcmChannels = numChannels === 1 ? [pcm as Int16Array] : pcm as Int16Array[];
  const frames = pcmChannels[0]!.length;
  const encoder = new Mp3Encoder(numChannels, finalSampleRate, bitrateKbps ?? 128);
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < frames; i += mp3BlockSize) {
    const chunk = numChannels === 2
      ? encoder.encodeBuffer(pcmChannels[0]!.subarray(i, i + mp3BlockSize), pcmChannels[1]!.subarray(i, i + mp3BlockSize))
      : encoder.encodeBuffer(pcmChannels[0]!.subarray(i, i + mp3BlockSize));
    if (chunk.length) chunks.push(new Uint8Array(chunk));
  }
  const flushed = encoder.flush();
  if (flushed.length) chunks.push(new Uint8Array(flushed));
  const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  if (size === 0) invalid("MP3 编码失败");
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
  return { data, mimeType: mimeTypes.mp3 };
}

// ── 总线级音频处理导出：增益/静音进入同一导出计划，保留原始采样与手动旁路 ──

export type AudioBusTrackInput = {
  id: string;
  /** 原始 WAV 字节；函数只读不写，处理过程不改动它。 */
  wav: Uint8Array;
  /** 增益（dB）；负值为衰减。 */
  gainDb?: number;
  /** 静音：输出采样全零。 */
  muted?: boolean;
  /** 手动旁路：忽略增益/静音，原采样直通。 */
  bypass?: boolean;
};

export type AudioBusTrackMeasurement = {
  id: string;
  channels: number;
  sampleRate: number;
  sampleCount: number;
  durationSeconds: number;
  rmsBefore: number;
  rmsAfter: number;
  gainDb: number;
  muted: boolean;
  bypassed: boolean;
  contentMeasurable: boolean;
};

export type AudioBusExportPlan = {
  tracks: AudioBusTrackMeasurement[];
  /** 混音成片（WAV 字节）。 */
  mix: Uint8Array;
  mimeType: "audio/wav";
  sampleRate: number;
  channels: number;
  durationSeconds: number;
  bypassedIds: string[];
  /** 原始输入字节是否保持未改动。 */
  originalBytesPreserved: boolean;
};

function rmsOf(channels: readonly Int16Array[]): number {
  let sum = 0;
  let count = 0;
  for (const channel of channels) {
    for (const sample of channel) {
      sum += sample * sample;
      count += 1;
    }
  }
  return count ? Math.sqrt(sum / count) : 0;
}

function decodeWav(bytes: Uint8Array, label: string) {
  let wave: WaveFile;
  try { wave = new WaveFile(Uint8Array.from(bytes)); }
  catch { invalid(`音频轨「${label}」不是有效的 WAV 数据`); }
  const fmt = wave.fmt as { numChannels: number; sampleRate: number };
  if (!Number.isInteger(fmt.numChannels) || fmt.numChannels < 1 || fmt.numChannels > 2) invalid(`音频轨「${label}」仅支持单声道或双声道`);
  if (!Number.isInteger(fmt.sampleRate) || fmt.sampleRate <= 0) invalid(`音频轨「${label}」采样率无效`);
  const raw = wave.getSamples(false, Int16Array) as unknown as Int16Array | Int16Array[];
  const channels = fmt.numChannels === 1 ? [raw as Int16Array] : raw as Int16Array[];
  if (!channels[0]?.length) invalid(`音频轨「${label}」没有采样`);
  return { channels, numChannels: fmt.numChannels, sampleRate: fmt.sampleRate, sampleCount: channels[0]!.length };
}

/**
 * 把各轨的增益与静音送入同一份导出计划：逐轨计算处理采样与 RMS 测量，同时输出混音；
 * 手动旁路的轨保持原采样直通；原始输入字节不被修改。静音轨输出 RMS 为 0（无可测内容）。
 */
export function renderAudioBus(input: { tracks: readonly AudioBusTrackInput[]; channels?: 1 | 2 }): AudioBusExportPlan {
  if (!input.tracks.length) invalid("导出计划至少需要一条音频轨");
  const snapshots = input.tracks.map(track => new Uint8Array(track.wav));
  const decoded = input.tracks.map(track => ({ track, ...decodeWav(track.wav, track.id) }));
  const sampleRate = decoded[0]!.sampleRate;
  const channels = input.channels ?? (decoded[0]!.numChannels === 2 ? 2 : 1);
  for (const item of decoded) {
    if (item.sampleRate !== sampleRate) invalid(`音频轨「${item.track.id}」采样率不一致，无法进入同一导出计划`);
    if (item.numChannels !== channels) invalid(`音频轨「${item.track.id}」声道数与导出计划不一致`);
  }
  const frameCount = Math.max(...decoded.map(item => item.sampleCount));
  const mix = Array.from({ length: channels }, () => new Int16Array(frameCount));
  const measurements: AudioBusTrackMeasurement[] = [];
  const bypassedIds: string[] = [];

  for (const item of decoded) {
    const { track } = item;
    const bypassed = track.bypass === true;
    const muted = track.muted === true;
    const gainDb = Number.isFinite(track.gainDb) ? track.gainDb! : 0;
    const rmsBefore = rmsOf(item.channels);
    const gain = bypassed ? 1 : muted ? 0 : 10 ** (gainDb / 20);
    const processed = item.channels.map(channel => {
      const output = new Int16Array(channel.length);
      for (let index = 0; index < channel.length; index += 1) {
        const value = Math.round(channel[index]! * gain);
        output[index] = Math.max(-32768, Math.min(32767, value));
      }
      return output;
    });
    const rmsAfter = bypassed ? rmsBefore : rmsOf(processed);
    if (bypassed) bypassedIds.push(track.id);
    for (let channelIndex = 0; channelIndex < channels; channelIndex += 1) {
      const source = processed[channelIndex]!;
      const target = mix[channelIndex]!;
      for (let index = 0; index < source.length; index += 1) {
        target[index] = Math.max(-32768, Math.min(32767, target[index]! + source[index]!));
      }
    }
    measurements.push({
      id: track.id,
      channels: item.numChannels,
      sampleRate: item.sampleRate,
      sampleCount: item.sampleCount,
      durationSeconds: item.sampleCount / item.sampleRate,
      rmsBefore,
      rmsAfter,
      gainDb,
      muted: muted && !bypassed,
      bypassed,
      contentMeasurable: rmsAfter > 0,
    });
  }

  const output = new WaveFile();
  output.fromScratch(channels, sampleRate, "16", channels === 1 ? mix[0]! : mix);
  const originalBytesPreserved = input.tracks.every((track, index) => track.wav.length === snapshots[index]!.length && track.wav.every((byte, byteIndex) => byte === snapshots[index]![byteIndex]));
  return {
    tracks: measurements,
    mix: output.toBuffer() as unknown as Uint8Array,
    mimeType: "audio/wav",
    sampleRate,
    channels,
    durationSeconds: frameCount / sampleRate,
    bypassedIds,
    originalBytesPreserved,
  };
}
