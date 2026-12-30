/**
 * 导演台与时间轴的术语：同屏三类对象必须各有独立名称，避免同一句“关键帧”指代不同东西。
 * ACT: 只改显示名，接口字段（anchors、cameraFrames、listKeyframes）保持兼容。
 */
export const directorTerminology = {
  /** 导演台里记录的一组相机取景（可在导出时渲染成图）。 */
  anchor: "取景点",
  /** 方案里的机位时间轴帧（按秒/帧号采样相机）。 */
  cameraFrame: "机位帧",
  /** 时间轴片段属性的关键帧（局部 tick 与值）。 */
  propertyKeyframe: "属性关键帧",
} as const;

export type DirectorTermKind = keyof typeof directorTerminology;

export function directorTerm(kind: DirectorTermKind) {
  return directorTerminology[kind];
}

export function directorTerminologyDistinct() {
  const labels = Object.values(directorTerminology);
  return labels.every((label, index) => labels.indexOf(label) === index);
}

/** 取景点 ID 必须是不透明字符串；机位帧的纯序号不能当取景点 ID 传来。 */
export function assertAnchorReferenceId(value: string) {
  const id = value.trim();
  if (!id) throw Object.assign(new Error("取景点 ID 不能为空"), { code: "DIRECTOR_ANCHOR_ID_INVALID", status: 400 });
  if (/^\d+$/.test(id)) throw Object.assign(new Error("机位帧序号不是取景点 ID；请先用 listAnchors 读取稳定 ID"), { code: "DIRECTOR_ANCHOR_ID_INVALID", status: 400 });
  if (id.length > 100) throw Object.assign(new Error("取景点 ID 过长"), { code: "DIRECTOR_ANCHOR_ID_INVALID", status: 400 });
  return id;
}

export function isCameraFrameOrdinal(value: string) {
  return /^\d+$/.test(value.trim());
}
