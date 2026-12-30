import { moveTrackBy, moveTrackTo, removeTrack, renameTrack } from "./trackManagement.ts";
import { mergeTextClips, splitTextClip } from "./subtitles.ts";
import { insertKeyframe, removeKeyframe, updateKeyframe } from "./keyframes.ts";
import { registerTrackOps, registerSubtitleOps, registerKeyframeOps } from "./ops.ts";

/**
 * 编辑操作装配点：把轨道、字幕、关键帧三族处理函数注册给 ops。
 * ACT: ops 只保留纯编辑原语与分派骨架，不再静态导入这三族模块，避免循环引用。
 */
export const trackOps = { renameTrack, removeTrack, moveTrackTo, moveTrackBy };
export const subtitleOps = { splitTextClip, mergeTextClips };
export const keyframeOps = { insertKeyframe, updateKeyframe, removeKeyframe };

registerTrackOps(trackOps);
registerSubtitleOps(subtitleOps);
registerKeyframeOps(keyframeOps);

export function registerTimelineEditFamilies() {
  registerTrackOps(trackOps);
  registerSubtitleOps(subtitleOps);
  registerKeyframeOps(keyframeOps);
  return { track: Object.keys(trackOps).length, subtitle: Object.keys(subtitleOps).length, keyframe: Object.keys(keyframeOps).length };
}
