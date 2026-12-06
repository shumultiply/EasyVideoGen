import axios from "axios";
import { actualPlatform } from "./platform";

const headers = { "x-easyvideogen-desktop": "1" };

export async function readClipboardText(): Promise<string> {
  if (!actualPlatform.isDesktop) return navigator.clipboard.readText();
  const { data } = await axios.post<{ code: number; data: { text: string }; message: string }>("/api/desktop/clipboard/read", {}, { headers });
  if (data.code !== 200) throw new Error(data.message || "读取剪贴板失败");
  return data.data.text;
}

export async function readClipboardImage(): Promise<Blob | null> {
  if (actualPlatform.isDesktop) {
    const { data } = await axios.post<{ code: number; data: { image: string | null }; message: string }>("/api/desktop/clipboard/read", { format: "image" }, { headers });
    if (data.code !== 200) throw new Error(data.message || "读取剪贴板图片失败");
    if (!data.data.image) return null;
    const binary = atob(data.data.image);
    return new Blob([Uint8Array.from(binary, (char) => char.charCodeAt(0))], { type: "image/png" });
  }
  if (!navigator.clipboard?.read) throw new Error("当前环境不支持读取剪贴板图片");
  for (const item of await navigator.clipboard.read()) {
    const imageType = item.types.find((type) => type.startsWith("image/"));
    if (imageType) return item.getType(imageType);
  }
  return null;
}

function clipboardFile(type: string, base64: string, name: string) {
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new File([bytes], name, { type });
}

export async function readClipboardFiles(): Promise<File[]> {
  if (actualPlatform.isDesktop) {
    const { data } = await axios.post<{ code: number; data: { files: { name: string; mimeType: string; data: string }[] }; message: string }>(
      "/api/desktop/clipboard/read",
      { format: "files" },
      { headers }
    );
    if (data.code !== 200) throw new Error(data.message || "读取剪贴板文件失败");
    return data.data.files.map(file => clipboardFile(file.mimeType, file.data, file.name));
  }
  if (!navigator.clipboard?.read) throw new Error("当前环境不支持读取剪贴板文件");
  const files: File[] = [];
  for (const item of await navigator.clipboard.read()) {
    for (const type of item.types.filter(type => /^(image|audio|video)\//.test(type))) {
      const extension = type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "bin";
      files.push(new File([await item.getType(type)], "pasted-media-" + (files.length + 1) + "." + extension, { type }));
    }
  }
  return files;
}

function blobBase64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error ?? new Error("图片读取失败"));
    reader.readAsDataURL(blob);
  });
}

async function imagePngBlob(image: Blob) {
  if (image.type === "image/png") return image;
  const bitmap = await createImageBitmap(image);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("当前环境无法处理图片");
    context.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("图片转换失败")), "image/png"));
  } finally {
    bitmap.close();
  }
}
export async function writeClipboardImage(image: Blob): Promise<void> {
  if (actualPlatform.isDesktop) {
    const { data } = await axios.post<{ code: number; message: string }>("/api/desktop/clipboard/write", {
      format: "image",
      image: await blobBase64(image),
    }, { headers });
    if (data.code !== 200) throw new Error(data.message || "写入剪贴板图片失败");
    return;
  }
  if (!navigator.clipboard?.write) throw new Error("当前环境不支持写入剪贴板图片");
  await navigator.clipboard.write([new ClipboardItem({ "image/png": await imagePngBlob(image) })]);
}
/**
 * 写入剪贴板并返回可区分的结果：
 * - confirmed：原生写入已确认成功；
 * - unknown：请求可能已送达但响应丢失，不能当成失败，也不能再弹提示；
 * - 抛错：明确失败（不支持剪贴板、服务端返回非 200 等）。
 */
export type ClipboardWriteOutcome = "confirmed" | "unknown";

export async function writeClipboardText(text: string): Promise<ClipboardWriteOutcome> {
  if (!actualPlatform.isDesktop) {
    if (!navigator.clipboard?.writeText) throw new Error("当前环境不支持写入剪贴板");
    await navigator.clipboard.writeText(text);
    return "confirmed";
  }
  try {
    const { data } = await axios.post<{ code: number; message: string }>("/api/desktop/clipboard/write", { text }, { headers });
    if (data.code !== 200) throw new Error(data.message || "写入剪贴板失败");
    return "confirmed";
  } catch (error) {
    // ACT: 请求已发出但没有响应（超时、连接中断）时原生写入可能已经完成；这不是明确失败，只记录诊断。
    if (axios.isAxiosError(error) && !error.response) {
      console.warn("[剪贴板] 原生写入结果未确认，按可能成功处理", error.message);
      return "unknown";
    }
    throw error;
  }
}
