/**
 * ACT: A9 正文签名与提交侧共用的素材身份规范化。两边必须调用同一个函数，才能逐字节比较。
 * 首帧/尾帧、图片/视频/音频顺序、已知版本与 referenceOrder 任一变化都会得到不同的 identity。
 */
export type PromptMaterialReference = { path: string; mimeType?: string };

export type PromptMaterialOrderEntry =
  | { type: "image" | "video" | "audio"; index: number; subjectId?: string }
  | { type: "firstFrame" | "lastFrame" | "text" };

export type PromptMaterialIdentityInput = {
  hasStartFrame: boolean;
  hasLastFrame: boolean;
  firstFrame?: PromptMaterialReference | null;
  lastFrame?: PromptMaterialReference | null;
  images?: readonly PromptMaterialReference[];
  videos?: readonly PromptMaterialReference[];
  audios?: readonly PromptMaterialReference[];
  referenceOrder?: readonly PromptMaterialOrderEntry[];
  versions?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
};

function materialPathKey(path: string) {
  return path.replace(/^\/+/, "");
}

function materialVersionOf(versions: PromptMaterialIdentityInput["versions"], path: string) {
  if (!versions) return undefined;
  const key = materialPathKey(path);
  if (typeof (versions as ReadonlyMap<string, number>).has === "function") {
    const map = versions as ReadonlyMap<string, number>;
    if (map.has(key)) return { known: true, value: map.get(key) };
    for (const [entryKey, value] of map) if (materialPathKey(entryKey) === key) return { known: true, value };
    return { known: false };
  }
  const record = versions as Readonly<Record<string, number>>;
  if (Object.hasOwn(record, key)) return { known: true, value: record[key] };
  for (const [entryKey, value] of Object.entries(record)) if (materialPathKey(entryKey) === key) return { known: true, value };
  return { known: false };
}

export function promptMaterialIdentity(input: PromptMaterialIdentityInput) {
  const versions = input.versions;
  const describe = (kind: string, media: PromptMaterialReference | undefined | null, index?: number) => {
    if (!media) return null;
    const version = materialVersionOf(versions, media.path);
    return {
      kind,
      ...(index !== undefined ? { index } : {}),
      path: materialPathKey(media.path),
      mimeType: media.mimeType,
      ...(version?.known ? { version: version.value } : {}),
    };
  };
  return JSON.stringify({
    hasStartFrame: input.hasStartFrame,
    hasLastFrame: input.hasLastFrame,
    firstFrame: describe("firstFrame", input.firstFrame),
    lastFrame: describe("lastFrame", input.lastFrame),
    images: (input.images ?? []).map((image, index) => describe("image", image, index)),
    videos: (input.videos ?? []).map((video, index) => describe("video", video, index)),
    audios: (input.audios ?? []).map((audio, index) => describe("audio", audio, index)),
    referenceOrder: (input.referenceOrder ?? []).map(reference => reference.type === "image"
      ? { type: "image", index: reference.index, ...(reference.subjectId ? { subjectId: reference.subjectId } : {}) }
      : reference.type === "video" || reference.type === "audio"
        ? { type: reference.type, index: reference.index }
        : { type: reference.type }),
  });
}
