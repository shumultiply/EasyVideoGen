import { createMediaTime, type Timeline, type TimelineAssetRef, type TimelineTrackKind } from "@easyvideogen/node-shared/timeline";
import type { TimelineContext, TimelineToolCall } from "@easyvideogen/tools-scaffold/runtime";
import { useTimelineStore } from "@/stores/timeline";
import { useWorkspaceStore } from "@/stores/workspace";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { readCanvasTimelineProject, writeCanvasTimelineProject } from "./timelineProject";
import {
  addTrack,
  applySourceDuration,
  createPlaceholderClip,
  insertClip,
  locateClip,
  moveClip,
  relinkClipAsset,
  removeClip,
  splitClipAt,
  updateClipSettings,
  updateClipTiming,
  updateClipTrim,
  updateTrackSettings,
  type ClipSettingsPatch,
} from "./timelineOps";

interface AssetRefInput extends Omit<TimelineAssetRef, "sourceDuration"> {
  sourceDurationTicks?: number;
}

interface TransitionInput {
  kind: "fade" | "crossfade" | "slide" | "wipe" | "dipToBlack";
  durationTicks: number;
  easing?: "linear" | "easeIn" | "easeOut" | "easeInOut" | "step";
  direction?: "left" | "right" | "up" | "down";
}

interface ClipSettingsInput extends Omit<ClipSettingsPatch, "transition"> {
  transition?: TransitionInput | null;
}

function toAssetRef(input: AssetRefInput, timebase: number): TimelineAssetRef {
  const { sourceDurationTicks, ...rest } = input;
  return {
    ...rest,
    ...(sourceDurationTicks !== undefined ? { sourceDuration: createMediaTime(sourceDurationTicks, timebase) } : {}),
  };
}

function toSettings(input: ClipSettingsInput, timebase: number): ClipSettingsPatch {
  const { transition, ...rest } = input;
  if (transition === undefined) return rest;
  if (transition === null) return { ...rest, transition: null };
  const { durationTicks, ...settings } = transition;
  return { ...rest, transition: { ...settings, duration: createMediaTime(durationTicks, timebase) } };
}

export function useTimelineTools(currentCanvasPath: () => string) {
  const timelineStore = useTimelineStore();
  const workspaceStore = useWorkspaceStore();
  return (): TimelineContext | undefined => {
    const directory = workspaceStore.project?.directory;
    if (!directory) return undefined;
    return {
      id: directory,
      canvasPath: currentCanvasPath(),
      async call(request, signal) {
        signal?.throwIfAborted();
        // ACT: 服务端下发调用时已绑定画布；用户中途切换画布仍要写回发起画布，不能改用当前面板画布。
        // 只有缺失画布身份的旧事件才回退到当前画布，并沿用切换校验。
        const requested = (request as TimelineToolCall & { canvasPath?: unknown }).canvasPath;
        const requestedCanvasPath = typeof requested === "string" ? requested : "";
        const canvasPath = requestedCanvasPath || currentCanvasPath();
        if (!canvasPath) throw new Error("请先打开画布");
        if (workspaceStore.project?.directory !== directory) throw new Error("工作区已切换，本次时间轴操作已停止");
        // ACT: 只有目标画布就是当前画布时才走全局 Store。后台对其它画布的编辑如果也切 Store，
        // 面板会显示 B 的身份却渲染 A 的时间轴，用户下一次手动编辑就落到错误的画布。
        const useStore = canvasPath === currentCanvasPath();
        let timeline: Timeline;
        let commit: (next: Timeline) => Promise<void>;
        if (useStore) {
          await timelineStore.open(directory, canvasPath, signal);
          signal?.throwIfAborted();
          timeline = timelineStore.timeline;
          commit = async next => { await timelineStore.apply(next); };
        } else {
          const files = useWorkspaceFiles(directory);
          const project = await readCanvasTimelineProject(files, canvasPath, signal);
          signal?.throwIfAborted();
          if (project.readOnly) throw new Error("目标画布的时间轴文件版本与当前契约不兼容，已只读打开，不能修改");
          timeline = project.timeline;
          commit = async next => { await writeCanvasTimelineProject(files, project.document, canvasPath, next, project.revision); };
        }
        const timebase = timeline.timebase;
        const args = request.args;
        let applied: Timeline | undefined;
        let outcome: unknown;

        switch (request.name) {
          case "insertClip": {
            const input = args as {
              targetTrackId?: string; trackKind: TimelineTrackKind; assetRef: AssetRefInput; name?: string;
              startTicks: number; durationTicks: number; trimInTicks?: number;
            };
            const result = insertClip(timeline, {
              ...(input.targetTrackId ? { targetTrackId: input.targetTrackId } : {}),
              trackKind: input.trackKind,
              assetRef: toAssetRef(input.assetRef, timebase),
              ...(input.name ? { name: input.name } : {}),
              startTicks: input.startTicks,
              durationTicks: input.durationTicks,
              ...(input.trimInTicks !== undefined ? { trimInTicks: input.trimInTicks } : {}),
            });
            applied = result.timeline;
            outcome = { trackId: result.trackId, clipId: result.clipId, durationTicks: result.timeline.duration?.ticks ?? 0 };
            break;
          }
          case "addTrack": {
            const result = addTrack(timeline, (args as { kind: TimelineTrackKind }).kind);
            applied = result.timeline;
            outcome = { trackId: result.trackId };
            break;
          }
          case "moveClip": {
            const input = args as { clipId: string; targetTrackId: string; startTicks: number };
            const next = moveClip(timeline, input.clipId, input.targetTrackId, input.startTicks);
            const moved = next.tracks.flatMap(track => track.clips).find(clip => clip.id === input.clipId);
            applied = next;
            // ACT: 返回移动后的真实起点；调用方传的是请求值，可能被轨道边界或收拢规则改写。
            outcome = { clipId: input.clipId, startTicks: moved?.start.ticks ?? input.startTicks, durationTicks: next.duration?.ticks ?? 0 };
            break;
          }
          case "updateClipTrim": {
            const input = args as { clipId: string; startTicks: number; trimInTicks: number; trimOutTicks: number };
            const next = updateClipTrim(timeline, input.clipId, input);
            applied = next;
            outcome = { clipId: input.clipId, durationTicks: next.duration?.ticks ?? 0 };
            break;
          }
          case "updateClipTiming": {
            const input = args as { clipId: string; startTicks?: number; trimInTicks?: number; trimOutTicks?: number };
            const next = updateClipTiming(timeline, input.clipId, {
              ...(input.startTicks !== undefined ? { startTicks: input.startTicks } : {}),
              ...(input.trimInTicks !== undefined ? { trimInTicks: input.trimInTicks } : {}),
              ...(input.trimOutTicks !== undefined ? { trimOutTicks: input.trimOutTicks } : {}),
            });
            applied = next;
            outcome = { clipId: input.clipId, durationTicks: next.duration?.ticks ?? 0 };
            break;
          }
          case "updateClipSettings": {
            const input = args as { clipId: string; settings: ClipSettingsInput };
            const next = updateClipSettings(timeline, input.clipId, toSettings(input.settings, timebase));
            applied = next;
            outcome = { clipId: input.clipId, durationTicks: next.duration?.ticks ?? 0 };
            break;
          }
          case "updateTrackSettings": {
            const input = args as { trackId: string; hidden?: boolean; muted?: boolean };
            const next = updateTrackSettings(timeline, input.trackId, {
              ...(input.hidden !== undefined ? { hidden: input.hidden } : {}),
              ...(input.muted !== undefined ? { muted: input.muted } : {}),
            });
            applied = next;
            outcome = { trackId: input.trackId, durationTicks: next.duration?.ticks ?? 0 };
            break;
          }
          case "removeClip": {
            const { clipId } = args as { clipId: string };
            const next = removeClip(timeline, clipId);
            applied = next;
            outcome = { clipId, removed: true, durationTicks: next.duration?.ticks ?? 0 };
            break;
          }
          case "splitClipAt": {
            const input = args as { clipId: string; atTicks: number };
            const result = splitClipAt(timeline, input.clipId, input.atTicks);
            applied = result.timeline;
            outcome = { leftId: result.leftId, rightId: result.rightId, durationTicks: result.timeline.duration?.ticks ?? 0 };
            break;
          }
          case "relinkClipAsset": {
            const input = args as { clipId: string; assetRef: AssetRefInput };
            const next = relinkClipAsset(timeline, input.clipId, toAssetRef(input.assetRef, timebase));
            applied = next;
            outcome = { clipId: input.clipId, durationTicks: next.duration?.ticks ?? 0 };
            break;
          }
          case "applySourceDuration": {
            const input = args as { clipId: string; sourceTicks: number; untrimmedTrimOutTicks?: number };
            const next = applySourceDuration(timeline, input.clipId, input.sourceTicks, input.untrimmedTrimOutTicks);
            applied = next;
            outcome = { clipId: input.clipId, sourceTicks: input.sourceTicks, durationTicks: next.duration?.ticks ?? 0 };
            break;
          }
          case "createPlaceholderClip": {
            const { startTicks } = args as { startTicks: number };
            const result = createPlaceholderClip(timeline, startTicks);
            applied = result.timeline;
            const location = locateClip(result.timeline, result.clipId);
            outcome = { trackId: result.trackId, clipId: result.clipId, startTicks: location?.clip.start.ticks ?? startTicks };
            break;
          }
          default:
            throw new Error(`未知时间轴操作：${request.name}`);
        }
        if (!applied) throw new Error(`时间轴操作没有产生变更：${request.name}`);
        signal?.throwIfAborted();
        // ACT: 走 Store 的调用一旦发现用户已经切画布，就不能再 apply——那会把 A 的时间轴写进 B 的 Store。
        if (useStore && currentCanvasPath() !== canvasPath) throw new Error("画布已切换，本次时间轴操作已停止");
        await commit(applied);
        return outcome;
      },
    };
  };
}
