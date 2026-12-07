import { getDocumentMimeType, getTextMimeType } from "../lib/documentFormats";
import { mediaKind } from "../lib/mediaKind";

export type MentionAsset = { path: string; name: string; type: "file" | "directory"; dataType?: string; preview?: string };
export type MentionQuery = { query?: string; cursor?: string; limit?: number; signal?: AbortSignal };

export function mentionAssetType(path: string) {
  const documentMimeType = getDocumentMimeType(path);
  if (documentMimeType) return { mimeType: documentMimeType, dataType: "FILE" };
  const textMimeType = getTextMimeType(path);
  if (textMimeType) return { mimeType: textMimeType, dataType: "STRING" };
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  const types: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif", apng: "image/apng", bmp: "image/bmp", svg: "image/svg+xml", ico: "image/x-icon",
    mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", avi: "video/x-msvideo", ogv: "video/ogg",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac",
  };
  const mimeType = types[extension] ?? "application/octet-stream";
  const kind = mediaKind({ mime: mimeType, filename: path });
  const dataType = !types[extension] ? "FILE" : kind === "image" ? "IMAGE" : kind === "video" ? "VIDEO" : kind === "audio" ? "AUDIO" : "FILE";
  return { mimeType, dataType };
}
