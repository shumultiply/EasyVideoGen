import { createMannequinObject, type SceneDocument } from "./scene";
import { mannequinJoints } from "./mannequin";
import type { DirectorDraftEditOperation } from "./agentTools";

/**
 * 添加人偶：人工按钮与 Agent 草稿共用同一条新增逻辑。
 * ACT: 只把新增对象写进草稿，确认前不改当前模型；对象 id 由宿主生成，避免同名冲突。
 */
export function addMannequinOperation(scene: SceneDocument, objectId: string = crypto.randomUUID()) {
  if (scene.objectList.some(object => object.threeJsonId === objectId)) {
    throw Object.assign(new Error("人偶 id 已存在，未重复添加"), { code: "mannequinExists", status: 409 });
  }
  const object = createMannequinObject(objectId);
  const operation: DirectorDraftEditOperation = { section: "scene", path: ["objectList", scene.objectList.length], op: "add", value: object };
  return { object, operation, joints: [...mannequinJoints] };
}
