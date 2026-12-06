/// <reference path="./types.d.ts" />

import aliyun from "./src/language/aliyun";
import deepSeek from "./src/language/deepSeek";
import kimi from "./src/language/kimi";
import minimax from "./src/language/minimax";
import volcengine from "./src/language/volcengine";
import aliyunWan from "./src/media/aliyunWan";
import minimaxVideo from "./src/media/minimaxVideo";
import qianwenImage from "./src/media/qianwenImage";
import volcengineSeedance from "./src/media/volcengineSeedance";

export type Provider = ProviderDefinition;
export type ProviderPrice = NonNullable<Awaited<ReturnType<NonNullable<Provider["getPrice"]>>>>;
export type ProviderPriceRequest = Parameters<NonNullable<Provider["getPrice"]>>[0];
export type ProviderPriceReference = NonNullable<ProviderPriceRequest["images"]>[number];
export type ProviderBalance = Awaited<ReturnType<NonNullable<Provider["getBalance"]>>>;
export type ProviderTools = ProviderContext["tool"];
export type AudioConvertOptions = Parameters<ProviderTools["audio"]["convert"]>[1];
export type { FfmpegFactory, FfmpegCommand } from "@easyvideogen/ffmpeg/types";

export { supportsAliyunWanModel } from "./src/media/aliyunWan";
export { parseTextProvider, type TextProviderConfig, type TextProviderModel } from "./src/language/textProvider";

export const languageProviders: readonly ProviderDefinition<typeof deepSeek.rules>[] = [deepSeek, aliyun, volcengine, kimi, minimax];
export const mediaProviders = [minimaxVideo, volcengineSeedance, aliyunWan, qianwenImage] as const;
// ACT: 媒体偏好未指定时视频默认回落 MiniMax；仅视频范围，图片和音频仍需用户显式选择。
export const defaultMediaProvider = { video: { providerId: "minimaxVideo", modelId: "MiniMax-H3" } } as const;
