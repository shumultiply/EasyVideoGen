/**
 * 景别与运镜术语现在由 `@easyvideogen/node-shared/shot` 统一维护，
 * 这里只保留旧导入路径，避免故事板工具与生成节点各存一份枚举。
 */
export { shotTypeValues, cameraMoveValues } from "@easyvideogen/node-shared/shot";
export type { ShotType, CameraMove } from "@easyvideogen/node-shared/shot";
