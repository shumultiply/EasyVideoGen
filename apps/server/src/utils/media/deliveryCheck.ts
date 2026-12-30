import { z } from "zod";
import type { TimelineExportPlan } from "./timelineExport";

const workspacePath = z.string().trim().min(1).max(4096);

/**
 * 可选响度交付规格（EBU R128）：由用户/合同显式给出才判定，缺省字段不推断。
 * ACT: 全部字段可选以兼容既有合同；目标与容差都缺省时不做响度判定，但“给了规格却测不到”不能算合格。
 */
export const deliveryLoudnessSchema = z.strictObject({
  targetLufs: z.number().finite().min(-70).max(0).optional().describe("integrated loudness 目标（LUFS），如 -14 或 -23"),
  toleranceLufs: z.number().finite().min(0).max(30).optional().describe("允许偏差（LU）；给 targetLufs 未给该项时按 ±1 LU 判定"),
  maxTruePeakDbfs: z.number().finite().min(-70).max(20).optional().describe("true peak 上限（dBFS），实测高于该值即超差"),
  maxLra: z.number().finite().min(0).max(60).optional().describe("loudness range 上限（LU）"),
});

export type DeliveryLoudnessSpec = z.infer<typeof deliveryLoudnessSchema>;

/**
 * 导出交付合同。由 Agent 在 exportTimeline 时显式提交，必须对最终导出计划核验。
 * sound 必须完整声明三路媒体路径；只有 paths 里的文件真正进入最终可听音频混音才算完成。
 */
export const deliveryContractSchema = z.strictObject({
  shots: z.array(z.strictObject({
    id: z.string().trim().min(1).max(128).describe("用户确认的镜头 id，与生成时的 shotId 一致"),
    label: z.string().trim().max(200).optional().describe("镜头名称，仅用于缺失提示"),
  })).max(200).describe("用户确认的镜头清单；允许空数组"),
  sound: z.strictObject({
    mode: z.enum(["native", "post", "none"]).describe("native=视频原生声音；post=后期配音/音效/音乐；none=用户明确不要声音"),
    voiceoverPaths: z.array(workspacePath).max(64).describe("后期配音媒体的工作区相对路径；没有则传空数组"),
    sfxPaths: z.array(workspacePath).max(64).describe("后期音效媒体的工作区相对路径；没有则传空数组"),
    musicPaths: z.array(workspacePath).max(64).describe("后期音乐媒体的工作区相对路径；没有则传空数组"),
    // ACT: 新增可选字段保持向后兼容；旧合同没有 loudness 时不做响度规格判定。
    loudness: deliveryLoudnessSchema.optional().describe("可选：成片响度交付规格（integrated LUFS / LRA / true peak）"),
  }),
  subtitles: z.boolean().describe("用户是否要求字幕；必须显式传布尔值"),
});

export type DeliveryContract = z.infer<typeof deliveryContractSchema>;

export type DeliveryIssue = {
  code: string;
  severity: "error" | "warning";
  message: string;
  shotId?: string;
  path?: string;
};

export type DeliveryValidation = {
  ok: boolean;
  issues: DeliveryIssue[];
};

function normalizedPath(path: string) {
  // ACT: 与 execute.ts 的 normalizePath 同口径，只统一分隔符并去掉开头一层 ./ 或 /；不做 resolve，不折叠 ..。
  return path.replaceAll("\\", "/").replace(/^\.?\//, "");
}

const genericTextName = /^(?:文字片段|文字|字幕|文本|text|subtitle|text\s*clip)(?:\s*[0-9一二三四五六七八九十]+)?$/i;

function isRealSubtitle(name: string | undefined) {
  const text = name?.trim() ?? "";
  return Boolean(text) && !genericTextName.test(text);
}

/**
 * 纯函数交付核验：只读实际导出计划里真正进入成片的输入，不重新扫描原始时间轴。
 * 被 allowMissing、allowTextUnavailable、源时长裁剪、禁用片段或其他规则排除的内容不参与完成判定。
 * 最终是否真有声轨由导出后的媒体探测确认，本函数不替它下结论。
 */
export function validateDeliveryPlan(plan: TimelineExportPlan, contract: DeliveryContract): DeliveryValidation {
  const issues: DeliveryIssue[] = [];

  const coveredShots = new Set(plan.visualShots.flatMap(item => item.shotId ? [item.shotId] : []));
  for (const shot of contract.shots) {
    if (!coveredShots.has(shot.id)) {
      issues.push({ code: "shot_missing", severity: "error", shotId: shot.id, message: `镜头 ${shot.id}${shot.label ? `（${shot.label}）` : ""} 没有进入最终导出的视觉输入` });
    }
  }

  const silent = contract.sound.mode === "none";
  const required = [
    ...contract.sound.voiceoverPaths.map(path => ({ role: "配音", path: normalizedPath(path) })),
    ...contract.sound.sfxPaths.map(path => ({ role: "音效", path: normalizedPath(path) })),
    ...contract.sound.musicPaths.map(path => ({ role: "音乐", path: normalizedPath(path) })),
  ];
  const audibleNative = plan.audioPaths.filter(item => item.volume > 0 && item.source === "native");
  const audiblePost = plan.audioPaths.filter(item => item.volume > 0 && item.source === "post");
  const audiblePostPaths = new Set(audiblePost.map(item => normalizedPath(item.path)));

  if (silent) {
    if (plan.soundMode !== "none" || !plan.silent || plan.audioPaths.length) {
      issues.push({ code: "sound_none_plan_has_audio", severity: "error", message: "sound.mode=none，但最终导出计划仍包含音频输入；请删除、静音或关闭这些片段后再导出" });
    }
    if (required.length) {
      issues.push({ code: "sound_none_media_declared", severity: "error", message: "sound.mode=none，但合同仍声明了配音/音效/音乐媒体路径；请清空三路路径或改为 post" });
    }
    if (contract.sound.loudness) {
      issues.push({ code: "sound_none_loudness_declared", severity: "error", message: "sound.mode=none，但合同仍声明了响度规格；无声成片无法满足响度交付，请清空 sound.loudness 或改为 native/post" });
    }
  } else if (contract.sound.mode === "post") {
    if (plan.soundMode !== "post" || plan.silent) {
      issues.push({ code: "sound_post_plan_silent", severity: "error", message: "sound.mode=post，但最终导出计划按静音生成；不能提交无声成片" });
    }
    if (!required.length) {
      issues.push({ code: "sound_post_contract_empty", severity: "error", message: "sound.mode=post，但合同没有声明任何配音、音效或音乐媒体路径；请列出实际要求的文件" });
    }
    if (!audiblePost.length) {
      issues.push({ code: "sound_post_audio_missing", severity: "error", message: "sound.mode=post，但最终导出计划没有可听的后期音频输入；文件存在或已入轨但被静音都不算完成" });
    }
    for (const item of required) {
      if (!audiblePostPaths.has(item.path)) {
        issues.push({ code: "sound_post_media_missing", severity: "error", path: item.path, message: `${item.role}媒体 ${item.path} 没有进入最终可听后期音频混音` });
      }
    }
    const declared = new Set(required.map(item => item.path));
    for (const path of audiblePostPaths) {
      if (!declared.has(path)) {
        issues.push({ code: "sound_post_role_unverified", severity: "warning", path, message: `可听后期音频 ${path} 未在合同中归入配音/音效/音乐，声音角色未核验` });
      }
    }
  } else {
    if (plan.soundMode !== "native" || plan.silent) {
      issues.push({ code: "sound_native_plan_silent", severity: "error", message: "sound.mode=native，但最终导出计划按静音生成；不能提交无声成片" });
    }
    if (required.length) {
      issues.push({ code: "sound_native_media_declared", severity: "error", message: "sound.mode=native，但合同声明了后期媒体路径；请改为 post 或清空三路路径" });
    }
    if (!audibleNative.length) {
      issues.push({ code: "sound_native_audio_missing", severity: "error", message: "sound.mode=native，但最终导出计划没有可听的原生声音输入；静音片段或没有音轨的视频不能作为原生声音交付" });
    }
    if (audiblePost.length) {
      const paths = [...audiblePostPaths].filter(Boolean);
      issues.push({ code: "sound_native_post_audio", severity: "error", message: `sound.mode=native，但最终导出计划包含可听的后期音频输入${paths.length ? `：${paths.join("、")}` : ""}；请删除独立音频轨或改为 post` });
    }
  }

  const renderedSubtitles = plan.renderedTexts.filter(item => isRealSubtitle(item.text));
  if (contract.subtitles) {
    if (plan.allowTextUnavailable) {
      issues.push({ code: "subtitles_text_removal_allowed", severity: "error", message: "用户要求字幕，但本次导出允许移除无法渲染的文字；字幕合同与 allowTextUnavailable 不能同时成立" });
    }
    if (!renderedSubtitles.length) {
      issues.push({ code: "subtitles_missing", severity: "error", message: "用户要求字幕，但最终导出计划没有实际渲染的真实字幕文字；占位名称或空文字片段不算完成" });
    }
  }

  return { ok: !issues.some(issue => issue.severity === "error"), issues };
}

/** 成片实测响度；任何字段缺失都按「测不到」处理，不能用缺省值冒充合格。 */
export interface MeasuredLoudness {
  integratedLufs?: number;
  truePeakDbfs?: number;
  lra?: number;
}

/**
 * 按合同响度规格核对成片实测值。
 *
 * ACT: 规格一旦声明就必须有实测结论：测不到或超差都算阻断（error），
 * 无规格时返回空数组，不影响旧导出。
 */
export function validateMeasuredLoudness(
  spec: DeliveryLoudnessSpec | undefined,
  measured: MeasuredLoudness | undefined,
): DeliveryIssue[] {
  if (!spec || Object.keys(spec).length === 0) return [];
  if (!measured) {
    return [{ code: "loudness_unmeasured", severity: "error", message: "合同声明了响度规格，但成片没有测到响度；请确认成片有音轨并重新导出后再验收" }];
  }
  const issues: DeliveryIssue[] = [];
  if (spec.targetLufs !== undefined) {
    const tolerance = spec.toleranceLufs ?? 1;
    if (measured.integratedLufs === undefined) {
      issues.push({ code: "loudness_unmeasured", severity: "error", message: "合同要求 integrated loudness，但成片没有测到该值" });
    } else if (Math.abs(measured.integratedLufs - spec.targetLufs) > tolerance + 1e-9) {
      issues.push({
        code: "loudness_out_of_tolerance",
        severity: "error",
        message: `成片 integrated loudness ${measured.integratedLufs.toFixed(1)} LUFS 超出目标 ${spec.targetLufs} ± ${tolerance} LU`,
      });
    }
  }
  if (spec.maxTruePeakDbfs !== undefined) {
    if (measured.truePeakDbfs === undefined) {
      issues.push({ code: "loudness_unmeasured", severity: "error", message: "合同要求 true peak 上限，但成片没有测到该值" });
    } else if (measured.truePeakDbfs > spec.maxTruePeakDbfs + 1e-9) {
      issues.push({
        code: "true_peak_exceeded",
        severity: "error",
        message: `成片 true peak ${measured.truePeakDbfs.toFixed(1)} dBFS 超过上限 ${spec.maxTruePeakDbfs} dBFS`,
      });
    }
  }
  if (spec.maxLra !== undefined) {
    if (measured.lra === undefined) {
      issues.push({ code: "loudness_unmeasured", severity: "error", message: "合同要求 LRA 上限，但成片没有测到该值" });
    } else if (measured.lra > spec.maxLra + 1e-9) {
      issues.push({
        code: "lra_exceeded",
        severity: "error",
        message: `成片 loudness range ${measured.lra.toFixed(1)} LU 超过上限 ${spec.maxLra} LU`,
      });
    }
  }
  return issues;
}

/** 定向复检的结果过滤：只保留指定 finding code；不给 code 时返回全部。 */
export function filterDeliveryIssues(issues: readonly DeliveryIssue[], code?: string): DeliveryIssue[] {
  return code ? issues.filter(issue => issue.code === code) : [...issues];
}
