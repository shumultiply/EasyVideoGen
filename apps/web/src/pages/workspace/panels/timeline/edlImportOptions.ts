import {
  FRAME_RATE_23_976,
  FRAME_RATE_24,
  FRAME_RATE_25,
  FRAME_RATE_29_97,
  FRAME_RATE_30,
  type FrameRate,
} from "@easyvideogen/node-shared/timeline";

/** EDL 不携带帧率，导入前由用户选择时间码换算帧率。 */
export type EdlFrameRateChoiceId = "timeline" | "30" | "25" | "24" | "23.976" | "29.97df" | "29.97ndf";

export interface EdlFrameRateChoice {
  id: EdlFrameRateChoiceId;
  label: string;
  /** 显式帧率；timeline 选项取当前时间轴 fps。 */
  fps?: FrameRate;
  dropFrame: boolean;
}

export const edlFrameRateChoices: readonly EdlFrameRateChoice[] = [
  { id: "timeline", label: "使用当前时间轴帧率（推荐）", dropFrame: false },
  { id: "30", label: "30", fps: { ...FRAME_RATE_30 }, dropFrame: false },
  { id: "25", label: "25", fps: { ...FRAME_RATE_25 }, dropFrame: false },
  { id: "24", label: "24", fps: { ...FRAME_RATE_24 }, dropFrame: false },
  { id: "23.976", label: "23.976", fps: { ...FRAME_RATE_23_976 }, dropFrame: false },
  { id: "29.97df", label: "29.97 丢帧", fps: { ...FRAME_RATE_29_97 }, dropFrame: true },
  { id: "29.97ndf", label: "29.97 非丢帧", fps: { ...FRAME_RATE_29_97 }, dropFrame: false },
];

/** 选择项 → 实际传给接口的帧率与丢帧标记；未知选项回落到当前时间轴帧率。 */
export function resolveEdlImportOptions(choiceId: EdlFrameRateChoiceId, currentFps: FrameRate): { fps: FrameRate; dropFrame: boolean } {
  const choice = edlFrameRateChoices.find(item => item.id === choiceId) ?? edlFrameRateChoices[0]!;
  return { fps: { ...(choice.fps ?? currentFps) }, dropFrame: choice.dropFrame };
}

export interface EdlImportRequestBody {
  directory: string;
  canvasPath: string;
  text: string;
  fps: FrameRate;
  dropFrame: boolean;
}

/** 构造导入接口的请求体；纯函数，便于与面板解耦校验参数。 */
export function buildEdlImportBody(input: {
  directory: string;
  canvasPath: string;
  text: string;
  choiceId: EdlFrameRateChoiceId;
  currentFps: FrameRate;
}): EdlImportRequestBody {
  const { fps, dropFrame } = resolveEdlImportOptions(input.choiceId, input.currentFps);
  return { directory: input.directory, canvasPath: input.canvasPath, text: input.text, fps, dropFrame };
}

/** 读 EDL 的 FCM 行；没有 FCM 或值无法识别时返回 undefined。 */
export function readEdlDropFrameFlag(text: string): boolean | undefined {
  const match = /^\s*FCM\s*:\s*(.+)$/im.exec(text);
  if (!match) return undefined;
  const value = match[1]!;
  if (/NON[-\s]?DROP/i.test(value)) return false;
  return /DROP/i.test(value) ? true : undefined;
}

/** FCM 与本次选择不一致时给琥珀提示；按用户选择执行。 */
export function edlDropFrameNotice(text: string, dropFrame: boolean): string | undefined {
  const fcm = readEdlDropFrameFlag(text);
  if (fcm === undefined || fcm === dropFrame) return undefined;
  return fcm
    ? "这份 EDL 标记为丢帧时间码（FCM: DROP FRAME），当前选择按非丢帧解析，时间点可能偏移；如原工程是 29.97 丢帧，请改选「29.97 丢帧」。"
    : "这份 EDL 标记为非丢帧时间码（FCM: NON-DROP FRAME），当前选择按丢帧解析，时间点可能偏移；请确认后再导入。";
}
