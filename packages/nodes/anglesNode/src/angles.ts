export type CameraDistance = "closeup" | "medium" | "wide";
export type ReferenceSource = "edge" | "asset";

export interface CameraAngles {
  azimuthDeg: number;
  elevationDeg: number;
  distance: CameraDistance;
}

export interface CameraReference {
  source: ReferenceSource;
  path: string;
  mimeType: string;
}

export interface CameraDescriptor {
  schema: "easyvideogen.cameraAngles/v1";
  azimuthDeg: number;
  elevationDeg: number;
  distance: CameraDistance;
  zoom: number;
  labels: {
    azimuth: string;
    elevation: string;
    distance: string;
  };
  reference: CameraReference | null;
}

export const AZIMUTH_OPTIONS = [
  { value: 0, label: "正面", camera: "相机位于主体正前方", avoid: "侧脸、背影" },
  { value: 45, label: "右前四分之三", camera: "相机位于主体右前方", avoid: "正视平拍、左侧脸、背影" },
  { value: 90, label: "右侧面", camera: "相机位于主体右侧", avoid: "正脸、背面" },
  { value: 135, label: "右后四分之三", camera: "相机位于主体右后方", avoid: "正脸、纯右侧脸、纯背面" },
  { value: 180, label: "背面", camera: "相机位于主体正后方", avoid: "正脸、侧脸" },
  { value: 225, label: "左后四分之三", camera: "相机位于主体左后方", avoid: "正脸、纯左侧脸、纯背面" },
  { value: 270, label: "左侧面", camera: "相机位于主体左侧", avoid: "正脸、背面" },
  { value: 315, label: "左前四分之三", camera: "相机位于主体左前方", avoid: "正视平拍、右侧脸、背影" },
] as const;

export const ELEVATION_OPTIONS = [
  { value: -30, label: "仰视", camera: "低机位，从下向上仰拍" },
  { value: 0, label: "平视", camera: "相机与主体视线齐平" },
  { value: 30, label: "俯视", camera: "高机位，从上向下俯拍" },
] as const;

export const DISTANCE_OPTIONS = [
  { value: "closeup", label: "近景", camera: "相机靠近主体，缩短拍摄距离", framing: "近景取景，从头部到肩部", zoom: 2 },
  { value: "medium", label: "中景", camera: "相机保持标准拍摄距离", framing: "中景取景，从头部到腰部", zoom: 1 },
  { value: "wide", label: "全景", camera: "相机后退，拉远拍摄距离", framing: "全景取景，保留完整全身与必要环境", zoom: 0.6 },
] as const;

export function normalizeAngles(input?: Partial<CameraAngles> | null): CameraAngles {
  const azimuthDeg = AZIMUTH_OPTIONS.find(option => option.value === input?.azimuthDeg)?.value ?? 0;
  const elevationDeg = ELEVATION_OPTIONS.find(option => option.value === input?.elevationDeg)?.value ?? 0;
  const distance = DISTANCE_OPTIONS.find(option => option.value === input?.distance)?.value ?? "medium";
  return { azimuthDeg, elevationDeg, distance };
}

export function azimuthOption(value: number) {
  return AZIMUTH_OPTIONS.find(option => option.value === value) ?? AZIMUTH_OPTIONS[0];
}

export function elevationOption(value: number) {
  return ELEVATION_OPTIONS.find(option => option.value === value) ?? ELEVATION_OPTIONS[1];
}

export function distanceOption(value: CameraDistance) {
  return DISTANCE_OPTIONS.find(option => option.value === value) ?? DISTANCE_OPTIONS[1];
}

export function renderCameraPrompt(input: CameraAngles): string {
  const angles = normalizeAngles(input);
  const azimuth = azimuthOption(angles.azimuthDeg);
  const elevation = elevationOption(angles.elevationDeg);
  const distance = distanceOption(angles.distance);
  return [
    `指定角度视图：${azimuth.label}，${elevation.label}，${distance.label}。`,
    `机位：以主体正面为 0°，从上方看顺时针旋转 ${azimuth.value}°；${azimuth.camera}；${elevation.camera}；${distance.camera}。`,
    `构图：${distance.framing}，主体居中，透视自然，不夸张变形，不裁切头顶。`,
    "一致性：沿用参考图的主体特征与角色身份锚点，保持脸型、五官、疤痣、肤色色值、肤质、发型完全一致；只改变观察角度，不改变年龄、体型、服装与配色。",
    `避免：${azimuth.avoid}、镜像翻转、面部身份漂移、透视畸变、多人替换。`,
  ].join("\n");
}

export function buildCameraDescriptor(input: CameraAngles, reference: CameraReference | null = null): CameraDescriptor {
  const angles = normalizeAngles(input);
  const azimuth = azimuthOption(angles.azimuthDeg);
  const elevation = elevationOption(angles.elevationDeg);
  const distance = distanceOption(angles.distance);
  return {
    schema: "easyvideogen.cameraAngles/v1",
    azimuthDeg: angles.azimuthDeg,
    elevationDeg: angles.elevationDeg,
    distance: angles.distance,
    zoom: distance.zoom,
    labels: {
      azimuth: azimuth.label,
      elevation: elevation.label,
      distance: distance.label,
    },
    reference,
  };
}

export function renderCameraDescriptorJson(input: CameraAngles, reference: CameraReference | null = null): string {
  return `${JSON.stringify(buildCameraDescriptor(input, reference), null, 2)}\n`;
}
