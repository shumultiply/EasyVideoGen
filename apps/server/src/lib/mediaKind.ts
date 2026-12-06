// 前后端共用资产分类：优先使用 MIME，缺失或不具辨识度时回退到扩展名。
// 与 documentFormats 的文本/文档识别保持同一来源，避免各处重复维护扩展名清单。
import { getTextMimeType } from "./documentFormats";

export type MediaKind = "image" | "video" | "audio" | "text" | "json" | "other";

export type MediaKindInput = { mime?: string | null; filename?: string | null };

const imageExtensions = new Set([
  "avif", "apng", "bmp", "gif", "heic", "heif", "ico", "jfif", "jpe", "jpeg", "jpg",
  "png", "svg", "tif", "tiff", "webp",
]);

const videoExtensions = new Set([
  "3gp", "avi", "m4v", "mkv", "mov", "mp4", "mpeg", "mpg", "ogv", "webm",
]);

const audioExtensions = new Set([
  "aac", "flac", "m4a", "mp3", "oga", "ogg", "opus", "pcm", "wav", "weba",
]);

const jsonMime = /^(?:application|text)\/(?:[\w.+-]+\+)?json(?:5|c|l)?$|^application\/x-ndjson$/;

function extensionOf(filename: string) {
  return filename.split(/[\\/]/).pop()?.match(/\.([^.]+)$/)?.[1]?.toLowerCase() ?? "";
}

export function mediaKind(input: MediaKindInput): MediaKind {
  const mime = input.mime?.split(";")[0]?.trim().toLowerCase() ?? "";
  const filename = input.filename ?? "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (jsonMime.test(mime)) return "json";
  const textMime = getTextMimeType(filename, mime);
  if (textMime) return jsonMime.test(textMime) ? "json" : "text";
  const extension = extensionOf(filename);
  if (imageExtensions.has(extension)) return "image";
  if (videoExtensions.has(extension)) return "video";
  if (audioExtensions.has(extension)) return "audio";
  return "other";
}
