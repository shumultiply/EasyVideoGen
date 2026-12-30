import type { FfmpegFactory } from "@easyvideogen/ffmpeg";
import { readFile, rm } from "@easyvideogen/file";
import { clipText, mediaTimeToSeconds, type Timeline, type TimelineClip } from "@easyvideogen/node-shared/timeline";
import { t } from "@/lib/i18n";
import { listMediaTaskBriefs, type MediaTaskBrief } from "@/utils/media/tasks";
import type { TimelineAssetResolution } from "@/utils/media/timelineExport";
import { resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";

/**
 * 审片对照页：导出成功后生成一张自包含 HTML（静帧内联为 base64），
 * 列出每个分镜的静帧、提示词、参数与金额，供人工按 shotId 定位重做。
 *
 * ACT: 静帧用 FFmpeg 抽一帧缩略图，视频取 trimIn 后 0.1s，图片直接缩放；
 * 已知上限：单次最多抽 80 张，超出部分留空占位，避免大工程导出被审片页拖慢。
 */
const maxReviewFrames = 80;

type ReviewRow = {
  shotId: string;
  kind: string;
  still: string;
  prompt: string;
  params: string;
  amount: string;
};

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

function formatAmount(brief: MediaTaskBrief | undefined) {
  const price = brief?.quotedPrice ?? brief?.chargedPrice;
  if (price === undefined || price === null) return t`供应商未提供报价`;
  const currency = brief?.currency ?? "";
  return `${price.toFixed(2)}${currency ? ` ${currency}` : ""}`;
}

function formatParams(brief: MediaTaskBrief | undefined) {
  if (!brief) return "—";
  const parts = [
    brief.modelType,
    brief.ratio,
    brief.size ?? brief.resolution,
    brief.duration !== undefined ? `${brief.duration}s` : undefined,
  ].filter((item): item is string => !!item);
  return parts.length ? parts.join(" · ") : "—";
}

function shotKeyOf(clip: TimelineClip) {
  const metadataShotId = clip.metadata && typeof clip.metadata.shotId === "string" ? clip.metadata.shotId.trim() : "";
  return (clip.assetRef.shotId ?? metadataShotId) || clip.name?.trim() || clip.assetRef.assetId;
}

function stillOutputName(outputName: string, index: number) {
  return `assets/timeline/.timeline-review-${outputName}-${index}.jpg`;
}

async function captureStill(
  factory: FfmpegFactory,
  cwd: string,
  inputRelativePath: string,
  outputName: string,
  index: number,
  seekSeconds: number | undefined,
  signal: AbortSignal,
) {
  const input = await resolveWorkspacePath(cwd, inputRelativePath);
  const outputRelative = stillOutputName(outputName, index);
  const output = await resolveWorkspacePath(cwd, outputRelative, true);
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    let command = factory().input(input.path);
    if (seekSeconds !== undefined) command = command.inputOptions(["-ss", seekSeconds.toFixed(3)]);
    command = command.frames(1).outputOptions(["-vf", "scale=320:-2", "-q:v", "4"]).output(output.path);
    const abort = () => command.kill("SIGKILL");
    signal.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => command.kill("SIGKILL"), 10000);
    command
      .on("end", () => finish())
      .on("error", error => finish(signal.aborted ? signal.reason : error));
    command.run();
    if (signal.aborted) abort();
  });
  try {
    return `data:image/jpeg;base64,${Buffer.from(await readFile(output.path)).toString("base64")}`;
  } finally {
    await rm(output.path, { force: true }).catch(() => {});
  }
}

export async function writeTimelineReviewSheet(options: {
  cwd: string;
  timeline: Timeline;
  assets: readonly TimelineAssetResolution[];
  factory: FfmpegFactory;
  outputName: string;
  outputRelative: string;
  signal: AbortSignal;
}): Promise<string> {
  const { cwd, timeline, assets, factory, outputName, outputRelative, signal } = options;
  const briefs = listMediaTaskBriefs(cwd);
  const briefByShot = new Map<string, MediaTaskBrief>();
  for (const brief of briefs) {
    if (!brief.shotId || briefByShot.has(brief.shotId)) continue;
    briefByShot.set(brief.shotId, brief);
  }
  const assetById = new Map(assets.map(item => [item.assetId, item]));
  const rows: ReviewRow[] = [];
  let captured = 0;
  let knownTotal = 0;
  let priced = 0;

  for (const track of timeline.tracks) {
    if (track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      const shotId = shotKeyOf(clip);
      const brief = briefByShot.get(shotId);
      const amount = formatAmount(brief);
      const price = brief?.quotedPrice ?? brief?.chargedPrice;
      if (typeof price === "number") {
        knownTotal += price;
        priced += 1;
      }
      if (track.kind === "text") {
        rows.push({
          shotId,
          kind: t`文字`,
          still: "",
          prompt: clipText(clip).trim() || t`（无正文）`,
          params: `${mediaTimeToSeconds(clip.duration).toFixed(1)}s`,
          amount,
        });
        continue;
      }
      if (track.kind !== "video") continue;
      const asset = assetById.get(clip.assetRef.assetId);
      const assetPath = clip.assetRef.path ?? asset?.path;
      let still = "";
      if (assetPath && captured < maxReviewFrames) {
        try {
          const seek = clip.assetRef.kind === "video"
            ? mediaTimeToSeconds(clip.trimIn) + Math.min(0.1, mediaTimeToSeconds(clip.duration) / 2)
            : undefined;
          still = await captureStill(factory, cwd, assetPath, outputName, captured, seek, signal);
          captured += 1;
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          console.warn("[审片对照页] 静帧抽取失败，已留空：", error instanceof Error ? error.message : String(error));
        }
      }
      rows.push({
        shotId,
        kind: clip.assetRef.kind === "image" ? t`静态图` : t`视频`,
        still,
        prompt: brief?.prompt || "—",
        params: formatParams(brief),
        amount,
      });
    }
  }

  const total = priced ? `${knownTotal.toFixed(2)}（${priced} 项有报价）` : t`供应商未提供报价`;
  const body = rows.map((row, index) => `
      <tr>
        <td class="index">${index + 1}</td>
        <td class="shotId">${escapeHtml(row.shotId)}</td>
        <td class="still">${row.still ? `<img src="${row.still}" alt="">` : `<span class="empty">${escapeHtml(t`无静帧`)}</span>`}</td>
        <td class="prompt">${escapeHtml(row.prompt)}</td>
        <td>${escapeHtml(row.params)}</td>
        <td class="amount">${escapeHtml(row.amount)}</td>
      </tr>`).join("");

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${escapeHtml(t`审片对照页`)} · ${escapeHtml(outputName)}</title>
<style>
  body { margin: 24px; font: 14px/1.5 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; color: #1f2328; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  .meta { margin: 0 0 16px; color: #57606a; font-size: 12px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border: 1px solid #d0d7de; padding: 6px 8px; vertical-align: top; text-align: left; }
  th { background: #f6f8fa; font-weight: 600; font-size: 12px; }
  .index { width: 32px; color: #57606a; }
  .shotId { width: 120px; word-break: break-all; font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
  .still { width: 180px; }
  .still img { display: block; width: 160px; height: auto; border-radius: 4px; }
  .prompt { min-width: 220px; }
  .amount { width: 130px; white-space: nowrap; }
  .empty { color: #8c959f; font-size: 12px; }
  @media print { body { margin: 8mm; } .still img { break-inside: avoid; } }
</style>
</head>
<body>
<h1>${escapeHtml(t`审片对照页`)}</h1>
<p class="meta">${escapeHtml(t`成片`)}：${escapeHtml(outputRelative)} · ${escapeHtml(t`共 ${rows.length} 条`)} · ${escapeHtml(t`合计金额`)}：${escapeHtml(total)}</p>
<table>
  <thead>
    <tr>
      <th class="index">#</th>
      <th>${escapeHtml(t`分镜`)}</th>
      <th>${escapeHtml(t`静帧`)}</th>
      <th>${escapeHtml(t`提示词`)}</th>
      <th>${escapeHtml(t`参数`)}</th>
      <th>${escapeHtml(t`金额`)}</th>
    </tr>
  </thead>
  <tbody>${body}
  </tbody>
</table>
</body>
</html>
`;

  const relativePath = `assets/timeline/${outputName}.review.html`;
  const absolute = await resolveWorkspacePath(cwd, relativePath, true);
  await writeWorkspaceFile(absolute.path, html);
  return relativePath;
}