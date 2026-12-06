/** 资源显示名规则：只改 label，不改节点 ID、文件路径或资源身份。 */

export type ResourceKind = "图片" | "视频" | "音频" | "文件";

/** 清理原始文件名：去目录、去扩展名、去控制字符，保留可读名称。 */
export function cleanResourceName(name: string, fallback = ""): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const withoutExtension = base.replace(/\.[^.]+$/, "");
  const cleaned = withoutExtension
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
  return cleaned || fallback;
}

export function unnamedResource(kind: ResourceKind, id: string): string {
  const shortId = id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "资源";
  return `未命名${kind}·${shortId}`;
}

/** 用户上传的媒体：优先清理后的原始文件名，不可用时用「未命名图片·短ID」。 */
export function uploadedResourceLabel(name: string, kind: ResourceKind, id: string): string {
  return cleanResourceName(name, unnamedResource(kind, id));
}

/** 素材对应后的剧本元素名：角色｜林宁、场景｜老宅客厅｜夜晚。 */
export function scriptElementLabel(kind: "角色" | "场景" | "道具", name: string, variant?: string): string {
  const base = `${kind}｜${cleanResourceName(name, name.trim() || kind)}`;
  return variant ? `${base}｜${cleanResourceName(variant, variant)}` : base;
}

/** 下载文件名：安全 label + 原扩展名，不改变实际存储路径。 */
export function resourceDownloadName(label: string, path: string, version?: number): string {
  const extension = path.match(/\.[a-zA-Z0-9]{1,10}$/)?.[0]?.toLowerCase() ?? "";
  const base = cleanResourceName(label, "资源").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80).trim() || "资源";
  return `${base}${version ? ` v${version}` : ""}${extension}`;
}