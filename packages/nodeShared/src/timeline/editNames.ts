// ACT: Agent 时间轴批量编辑的跨端上限。服务端 applyTimelineEdits 的 zod 校验与 Web 执行器必须引用同一常量，
// 否则两端各写一份数值会漂移（曾出现服务端 60、Web 100，Web 放行的批次被服务端整批拒绝）。
export const timelineEditBatchLimit = 60;

/**
 * ACT: 纯时间轴编辑批量的跨端白名单唯一来源。
 * 服务端 applyTimelineEdits 的参数校验与 Web 批量执行器都必须引用本清单；
 * 新增/删除命令只改这里，避免一端放行、另一端整批拒绝。
 */
export const timelinePureEditNames = [
  "insertClip",
  "addTrack",
  "moveClip",
  "updateClipTrim",
  "updateClipTiming",
  "updateClipSettings",
  "updateTrackSettings",
  "updateMasterAudio",
  "removeClip",
  "splitClipAt",
  "relinkClipAsset",
  "applySourceDuration",
  "createPlaceholderClip",
  "renameTrack",
  "removeTrack",
  "moveTrack",
  "insertKeyframe",
  "updateKeyframe",
  "removeKeyframe",
  "splitTextClip",
  "mergeTextClips",
  "updateClipSpeed",
  "addClipEffect",
  "updateClipEffect",
  "moveClipEffect",
  "removeClipEffect",
  "addMasterEffect",
  "updateMasterEffect",
  "removeMasterEffect",
  "addMarker",
  "updateMarker",
  "removeMarker",
  "addSeamTransition",
  "updateSeamTransition",
  "removeSeamTransition",
  "updateClipTimeMap",
  "addMulticamGroup",
  "updateMulticamGroup",
  "removeMulticamGroup",
  "setMulticamSwitches",
] as const;
export type TimelinePureEditName = (typeof timelinePureEditNames)[number];
