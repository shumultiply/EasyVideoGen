import type { MediaGenerationRequest } from "@easyvideogen/tools-scaffold/runtime";

export type MismatchPolicy = "clamp" | "error";

export type CapabilityIssue = {
  code: string;
  message: string;
  field: string;
  limit?: number | string;
  actual?: number | string;
};

export type ParamAdjustment = {
  field: string;
  from: unknown;
  to: unknown;
  reason: "default" | "clamp" | "disabled";
  message: string;
};

export type CapabilityModel = {
  mode?: unknown;
  referenceLimits?: { image?: number; video?: number; audio?: number };
  ratios?: unknown;
  imageRatios?: unknown;
  imageSizes?: unknown;
  durationResolutionMap?: unknown;
  defaults?: unknown;
  disabledParams?: unknown;
  mismatchPolicy?: unknown;
};

type MediaType = "image" | "video";
type DurationMap = { durations: number[]; resolutions: string[] };
type CapabilityResult = {
  policy: MismatchPolicy;
  request: MediaGenerationRequest;
  issues: CapabilityIssue[];
  adjustments: ParamAdjustment[];
};

// ACT: 参考媒体与提示词等基础字段不是可收敛的能力参数，不允许通过 disabledParams 移除。
const protectedParams = new Set(["providerId", "modelId", "prompt", "outputDirectory", "images", "videos", "audios", "firstFrame", "lastFrame"]);

function stringList(value: unknown) {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string" && !!item.trim()).map(item => item.trim()))] : [];
}

function durationMap(value: unknown): DurationMap[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as { duration?: unknown; resolution?: unknown };
    const durations = Array.isArray(record.duration) ? [...new Set(record.duration.filter((item): item is number => typeof item === "number" && Number.isFinite(item) && item > 0))] : [];
    const resolutions = stringList(record.resolution);
    return durations.length && resolutions.length ? [{ durations, resolutions }] : [];
  });
}

function rangeText(values: number[]) {
  const sorted = [...new Set(values)].sort((left, right) => left - right);
  const ranges: string[] = [];
  for (let index = 0; index < sorted.length; index++) {
    const start = sorted[index]!;
    let end = start;
    while (sorted[index + 1] === end + 1) end = sorted[++index]!;
    ranges.push(start === end ? String(start) : `${start}-${end}`);
  }
  return `${ranges.join("、")} 秒`;
}

function tokenEqual(left: string, right: string) {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function magnitude(value: string) {
  const trimmed = value.trim().toLowerCase();
  const number = Number.parseFloat(trimmed);
  if (!Number.isFinite(number) || number <= 0) return undefined;
  return trimmed.endsWith("k") ? number * 1000 : number;
}

function nearestNumber(value: number, candidates: number[]) {
  return [...candidates].sort((left, right) => Math.abs(left - value) - Math.abs(right - value) || left - right)[0]!;
}

function nearestLabel(value: string, candidates: string[]) {
  const target = magnitude(value);
  if (target !== undefined) {
    const ranked = candidates
      .map(candidate => ({ candidate, size: magnitude(candidate) }))
      .filter((entry): entry is { candidate: string; size: number } => entry.size !== undefined)
      .sort((left, right) => Math.abs(left.size - target) - Math.abs(right.size - target) || left.size - right.size);
    if (ranked.length) return ranked[0]!.candidate;
  }
  return candidates[0]!;
}

function ratioValue(value: string) {
  const matched = /^([1-9]\d{0,3}):([1-9]\d{0,3})$/.exec(value.trim());
  return matched ? Number(matched[1]) / Number(matched[2]) : undefined;
}

function nearestRatio(value: string, candidates: string[]) {
  const target = ratioValue(value);
  if (target !== undefined) {
    const ranked = candidates
      .map(candidate => ({ candidate, value: ratioValue(candidate) }))
      .filter((entry): entry is { candidate: string; value: number } => entry.value !== undefined)
      .sort((left, right) => Math.abs(Math.log(left.value / target)) - Math.abs(Math.log(right.value / target)) || left.value - right.value);
    if (ranked.length) return ranked[0]!.candidate;
  }
  return candidates[0]!;
}

function modelDefaults(value: unknown) {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const duration = typeof record.duration === "number" && Number.isFinite(record.duration) && record.duration > 0 ? record.duration : undefined;
  const resolution = typeof record.resolution === "string" && record.resolution.trim() ? record.resolution.trim() : undefined;
  const ratio = typeof record.ratio === "string" && record.ratio.trim() ? record.ratio.trim() : undefined;
  return { duration, resolution, ratio };
}

function disabledParams(value: unknown) {
  return new Set(stringList(value).filter(name => !protectedParams.has(name)));
}

/**
 * 按模型描述符归一化媒体请求：补默认值、处理禁用参数，并按 mismatchPolicy 收敛或拒绝超能力参数。
 * 返回的 request 可用于任务提交；issues 非空时应按 400 返回；adjustments 记录所有实际改动。
 */
export function resolveCapabilityPolicy(model: CapabilityModel, mediaType: MediaType, request: MediaGenerationRequest): CapabilityResult {
  const policy: MismatchPolicy = model.mismatchPolicy === "clamp" ? "clamp" : "error";
  const next = { ...request } as MediaGenerationRequest & Record<string, unknown>;
  const issues: CapabilityIssue[] = [];
  const adjustments: ParamAdjustment[] = [];
  const disabled = disabledParams(model.disabledParams);
  const defaults = modelDefaults(model.defaults);

  const adjust = (field: string, from: unknown, to: unknown, reason: ParamAdjustment["reason"], message: string) => {
    adjustments.push({ field, from, to, reason, message });
  };

  for (const field of disabled) {
    const value = next[field];
    if (value === undefined || value === null) continue;
    if (policy === "error") {
      issues.push({ code: "PARAM_DISABLED", field, actual: String(value), message: `目标模型不支持参数 ${field}，请移除后重试` });
      continue;
    }
    delete next[field];
    adjust(field, value, null, "disabled", `目标模型不支持参数 ${field}，已忽略该参数`);
  }

  const ratioValues = mediaType === "image"
    ? (stringList(model.ratios).length ? stringList(model.ratios) : stringList(model.imageRatios))
    : stringList(model.ratios);
  const map = durationMap(model.durationResolutionMap);
  const allDurations = [...new Set(map.flatMap(entry => entry.durations))];
  const allResolutions = [...new Set(map.flatMap(entry => entry.resolutions))];

  if (!disabled.has("duration") && next.duration === undefined && mediaType === "video" && defaults.duration !== undefined
    && (!allDurations.length || allDurations.includes(defaults.duration))) {
    next.duration = defaults.duration;
    adjust("duration", null, defaults.duration, "default", `未指定时长，已使用模型默认值 ${defaults.duration} 秒`);
  }
  if (!disabled.has("resolution") && next.resolution === undefined && mediaType === "video" && defaults.resolution !== undefined
    && (!allResolutions.length || allResolutions.some(value => tokenEqual(value, defaults.resolution!)))) {
    next.resolution = defaults.resolution;
    adjust("resolution", null, defaults.resolution, "default", `未指定分辨率，已使用模型默认值 ${defaults.resolution}`);
  }
  if (!disabled.has("ratio") && next.ratio === undefined && defaults.ratio !== undefined
    && (!ratioValues.length || ratioValues.some(value => tokenEqual(value, defaults.ratio!)))) {
    next.ratio = defaults.ratio;
    adjust("ratio", null, defaults.ratio, "default", `未指定画面比例，已使用模型默认值 ${defaults.ratio}`);
  }

  if (next.ratio && ratioValues.length && !ratioValues.some(value => tokenEqual(value, next.ratio!))) {
    if (policy === "clamp") {
      const to = nearestRatio(next.ratio, ratioValues);
      adjust("ratio", next.ratio, to, "clamp", `目标模型不支持画面比例 ${next.ratio}，已收敛为 ${to}`);
      next.ratio = to;
    } else {
      issues.push({
        code: "UNSUPPORTED_RATIO", field: "ratio", limit: ratioValues.join("、"), actual: next.ratio,
        message: `目标模型不支持画面比例 ${next.ratio}，可选：${ratioValues.join("、")}`,
      });
    }
  }

  if (mediaType === "video" && map.length) {
    if (next.duration !== undefined && !allDurations.includes(next.duration)) {
      if (policy === "clamp") {
        const to = nearestNumber(next.duration, allDurations);
        adjust("duration", next.duration, to, "clamp", `目标模型不支持 ${next.duration} 秒时长，已收敛为 ${to} 秒`);
        next.duration = to;
      } else {
        issues.push({
          code: "UNSUPPORTED_DURATION", field: "duration", limit: rangeText(allDurations), actual: next.duration,
          message: `目标模型不支持 ${next.duration} 秒时长，可选：${rangeText(allDurations)}`,
        });
      }
    }

    const resolutionCandidates = next.duration !== undefined
      ? [...new Set(map.filter(entry => entry.durations.includes(next.duration!)).flatMap(entry => entry.resolutions))]
      : allResolutions;
    const candidates = resolutionCandidates.length ? resolutionCandidates : allResolutions;
    if (next.resolution !== undefined && candidates.length && !candidates.some(value => tokenEqual(value, next.resolution!))) {
      if (policy === "clamp") {
        const to = nearestLabel(next.resolution, candidates);
        adjust("resolution", next.resolution, to, "clamp", `目标模型不支持分辨率 ${next.resolution}，已收敛为 ${to}`);
        next.resolution = to;
      } else {
        issues.push({
          code: "UNSUPPORTED_RESOLUTION", field: "resolution", limit: allResolutions.join("、"), actual: next.resolution,
          message: `目标模型不支持分辨率 ${next.resolution}，可选：${allResolutions.join("、")}`,
        });
      }
    }

    if (policy === "error" && next.duration !== undefined && next.resolution !== undefined
      && allDurations.includes(next.duration) && allResolutions.some(value => tokenEqual(value, next.resolution!))) {
      const pair = map.find(entry => entry.durations.includes(next.duration!) && entry.resolutions.some(value => tokenEqual(value, next.resolution!)));
      if (!pair) {
        const available = [...new Set(map.filter(entry => entry.durations.includes(next.duration!)).flatMap(entry => entry.resolutions))];
        issues.push({
          code: "UNSUPPORTED_DURATION_RESOLUTION", field: "resolution", limit: available.join("、"), actual: `${next.duration} 秒 / ${next.resolution}`,
          message: `目标模型在 ${next.duration} 秒时只支持分辨率 ${available.join("、")}，请调整分辨率或时长`,
        });
      }
    }
  }

  if (mediaType === "image") {
    const sizes = stringList(model.imageSizes);
    const size = typeof next.size === "string" ? next.size.trim() : undefined;
    if (size && sizes.length && !sizes.some(value => tokenEqual(value, size)) && !/^\d+\s*[xX*×]\s*\d+$/.test(size)) {
      if (policy === "clamp") {
        const to = nearestLabel(size, sizes);
        adjust("size", size, to, "clamp", `目标模型不支持尺寸 ${size}，已收敛为 ${to}`);
        next.size = to;
      } else {
        issues.push({
          code: "UNSUPPORTED_IMAGE_SIZE", field: "size", limit: sizes.join("、"), actual: size,
          message: `目标模型不支持尺寸 ${size}，可选：${sizes.join("、")}（也支持 1024x1024 这类像素尺寸）`,
        });
      }
    }
  }

  return { policy, request: next, issues, adjustments };
}
