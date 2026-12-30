import axios from "axios";
import { ElMessage } from "element-plus";
import type { useVueFlow } from "@vue-flow/core";
import { uploadNodeFile } from "@easyvideogen/nodes-scaffold/workspaceFiles";
import type { NodeOutput } from "@easyvideogen/nodes-scaffold/values";
import { decodeTextFile } from "@easyvideogen/server/documentFormats";
import { mediaKind as classifyMediaKind } from "@easyvideogen/server/mediaKind";
import { uploadedResourceLabel } from "@easyvideogen/node-shared/resourceName";
import useWorkspaceFiles from "@/lib/workspaceFiles";

const assetDragType = "application/easyvideogen-asset";
const fileMimeTypes: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
  avif: "image/avif", apng: "image/apng", bmp: "image/bmp", svg: "image/svg+xml", ico: "image/x-icon",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", avi: "video/x-msvideo",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac",
  txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv", log: "text/plain",
  json: "application/json", xml: "application/xml", html: "text/html", css: "text/css", js: "text/javascript", ndjson: "application/x-ndjson",
};

const mediaExtensions: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif",
  "image/apng": "apng", "image/bmp": "bmp", "image/svg+xml": "svg", "image/x-icon": "ico",
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/aac": "aac", "audio/flac": "flac",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/x-matroska": "mkv", "video/x-msvideo": "avi",
};

function inferredMediaType(file: File) {
  const type = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (/^(image|audio|video)\//.test(type)) return type;
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  return fileMimeTypes[extension] ?? "";
}

export function getCanvasFileType(file: Pick<File, "name" | "type">) {
  const fileType = file.type.split(";")[0]!.trim().toLowerCase();
  const extension = file.name.split(".").pop()!.toLowerCase();
  const mimeType = !fileType || fileType === "application/octet-stream" ? fileMimeTypes[extension] ?? fileType : fileType;
  const kind = mimeType.startsWith("image/") ? "image" : mimeType.startsWith("audio/") ? "audio" : mimeType.startsWith("video/") ? "video"
    : mimeType.startsWith("text/") || /^application\/(json|xml|javascript|x-ndjson)$/.test(mimeType) ? "text" : undefined;
  return { mimeType, kind, type: kind ? `remote-${kind}Node` : undefined };
}

function clipboardMediaName(type: string, index: number) {
  const extension = mediaExtensions[type] ?? (type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "bin");
  return "pasted-media-" + Date.now() + "-" + (index + 1) + "." + extension;
}

export function createClipboardMediaFile(blob: Blob, index = 0) {
  const file = blob instanceof File ? blob : undefined;
  const type = (file && inferredMediaType(file)) || (/^(image|audio|video)\//.test(blob.type) ? blob.type : "application/octet-stream");
  return new File([blob], clipboardMediaName(type, index), { type });
}

export function getClipboardMediaFiles(event: ClipboardEvent) {
  const transfer = event.clipboardData;
  if (!transfer) return [];
  const files: File[] = [];
  for (const item of transfer.items) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file && inferredMediaType(file)) files.push(file);
  }
  if (!files.length) files.push(...Array.from(transfer.files).filter(file => !!inferredMediaType(file)));
  return files.map((file, index) => createClipboardMediaFile(file, index));
}

export function startAssetDrag(event: DragEvent, entry: { type: string; path: string }) {
  if (entry.type !== "file" || !event.dataTransfer) return;
  event.dataTransfer.effectAllowed = "copy";
  event.dataTransfer.setData(assetDragType, entry.path);
}

export function isCanvasFileDrag(event: DragEvent) {
  return event.dataTransfer?.types.some(type => type === assetDragType || type === "Files") ?? false;
}

type CanvasFileContext = {
  directory: string;
  availableNodes: { type: string }[];
  signal: AbortSignal;
  flow: Pick<ReturnType<typeof useVueFlow>, "addNodes" | "screenToFlowCoordinate">;
};

export async function dropCanvasFiles(event: DragEvent, context: CanvasFileContext) {
  const transfer = event.dataTransfer;
  if (!transfer) return;
  const path = transfer.getData(assetDragType);
  let droppedFiles = Array.from(transfer.files);
  const { signal, flow } = context;
  const position = flow.screenToFlowCoordinate({ x: event.clientX, y: event.clientY });
  try {
    signal.throwIfAborted();
    if (path) {
      const { data } = await axios.get<Blob>("/api/assets/read", { params: { path }, responseType: "blob", signal });
      const file = new File([data], path.split("/").pop()!, { type: data.type });
      Object.defineProperty(file, "easyvideogenSourcePath", { value: path });
      droppedFiles = [file];
    }
    await importCanvasFiles(droppedFiles, position, context);
  } catch (error) {
    if (!signal.aborted) showError(error);
  }
}

export async function importCanvasFiles(droppedFiles: File[], position: { x: number; y: number }, context: CanvasFileContext) {
  const { signal, flow, availableNodes } = context;
  const files = useWorkspaceFiles(context.directory);
  const importedIds: string[] = [];
  for (const [index, file] of droppedFiles.entries()) {
    if (signal.aborted) break;
    const id = crypto.randomUUID();
    let copiedPath: string | undefined;
    try {
      const fileType = file.type.split(";")[0]!.trim().toLowerCase();
      const extension = file.name.split(".").pop()!.toLowerCase();
      const mimeType = !fileType || fileType === "application/octet-stream" ? fileMimeTypes[extension] ?? fileType : fileType;
      const kind = classifyMediaKind({ mime: mimeType, filename: file.name });
      const nodeKind = kind === "json" ? "text" : kind;
      if (nodeKind !== "image" && nodeKind !== "audio" && nodeKind !== "video" && nodeKind !== "text") throw new Error(`${file.name}：该文件类型暂不支持导入画布`);
      const type = `remote-${nodeKind}Node`;
      if (!availableNodes.some(node => node.type === type)) throw new Error(`${file.name}：请先安装并启用对应的基础节点`);
      const sourcePath = (file as File & { easyvideogenSourcePath?: unknown }).easyvideogenSourcePath;
      let output: NodeOutput | undefined;
      let textSnapshot: string | undefined;
      let textSource: { name: string; path?: string; size: number; sha256: string } | undefined;
      if (nodeKind === "text") {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        try {
          textSnapshot = decodeTextFile(bytes);
        } catch {
          throw new Error(`${file.name}：无法读取文本，仅支持 UTF-8 或带 BOM 的 UTF-16 编码；未导入画布，请转换编码后重试`);
        }
        if (!textSnapshot.trim()) throw new Error(`${file.name}：文件内容为空，未导入画布`);
        const digest = await crypto.subtle.digest("SHA-256", buffer);
        textSource = {
          name: file.name,
          ...(typeof sourcePath === "string" && sourcePath ? { path: sourcePath } : {}),
          size: buffer.byteLength,
          sha256: [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join(""),
        };
      } else {
        copiedPath = await uploadNodeFile(files, id, file);
        output = { dataType: nodeKind === "image" ? "IMAGE" : nodeKind === "audio" ? "AUDIO" : "VIDEO", value: { url: copiedPath, mimeType } };
      }
      signal.throwIfAborted();
      const label = nodeKind === "text" ? file.name : uploadedResourceLabel(file.name, nodeKind === "image" ? "图片" : nodeKind === "audio" ? "音频" : "视频", id);
      flow.addNodes({ id, type, position: { x: position.x + index * 32, y: position.y + index * 32 },
        data: nodeKind === "text" ? { label, textSnapshot, sourceFile: textSource } : { label, outputs: { [nodeKind]: output } } });
      importedIds.push(id);
    } catch (error) {
      if (copiedPath) await files.remove(copiedPath).catch(showError);
      if (!signal.aborted) showError(error);
    }
  }
  if (importedIds.length) window.dispatchEvent(new Event("easyvideogen:assets-updated"));
  return importedIds;
}

function showError(error: unknown) {
  ElMessage.warning(axios.isAxiosError<{ message: string }>(error) ? error.response?.data.message || error.message : error instanceof Error ? error.message : "文件导入失败");
}
