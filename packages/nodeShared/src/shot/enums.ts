/**
 * 景别与运镜术语取自 packages/skills/workflow/references/shotCraft.md，
 * 并覆盖 packages/skills/workflow/SKILL.md A7.3 的 全景/中景/近景/特写/大特写。
 *
 * 放在 nodeShared 里作为唯一来源：故事板工具、生成节点与编译层都从这里取，
 * 不再各自复制一份枚举。
 */
export const shotTypeValues = ["大远景", "远景", "全景", "中景", "近景", "特写", "大特写", "过肩镜"] as const;
export const cameraMoveValues = ["固定", "推", "拉", "摇", "移", "跟拍", "升降", "环绕"] as const;

export type ShotType = (typeof shotTypeValues)[number];
export type CameraMove = (typeof cameraMoveValues)[number];

/** 方位 8 档（0°–315°，每 45° 一档），与 anglesNode 的 0–7 编号一一对应。 */
export const cameraAzimuthValues = [0, 45, 90, 135, 180, 225, 270, 315] as const;
/** 俯仰 3 档：-30° 仰拍、0° 平视、30° 俯拍。 */
export const cameraPitchValues = [-30, 0, 30] as const;
/** 机位高度独立于俯仰：同一俯角可由不同机位高度实现。 */
export const cameraHeightValues = ["ground", "low", "eyeLevel", "high", "overhead"] as const;
/** 焦段枚举，覆盖广角到长焦。 */
export const focalLengthValues = [14, 24, 35, 50, 85, 135] as const;