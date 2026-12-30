import { z } from "zod";
import type { CanvasContext, ToolDefinition, ToolPlugin } from "@easyvideogen/tools-scaffold/runtime";
import {
  renderStoryboard,
  storyboardPayload,
  storyboardUpsertSchema,
  type StoryboardNodeInfo,
  type StoryboardShot,
  type StoryboardUpsertRequest,
} from "./runtime";

type CanvasNode = {
  id?: unknown;
  label?: unknown;
  type?: unknown;
  data?: { easyvideogenStoryboard?: { shotId?: unknown }; textSnapshot?: unknown; materialCategory?: unknown };
  outputs?: Record<string, { dataType?: string; value?: unknown }>;
  truncated?: { path?: string[]; reason?: string; nextOffset?: number }[];
};
type CanvasNodesResult = { nodes?: CanvasNode[]; hasMore?: boolean; nextCursor?: string | null };
type CanvasOverview = { viewport?: { x?: unknown; y?: unknown } };
type AddedNode = { node?: { id?: unknown } };
type RefField = "sceneRef" | "characterRefs" | "propRefs";

function finite(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function normalizeNode(node: CanvasNode | undefined): StoryboardNodeInfo | undefined {
  if (typeof node?.id !== "string" || !node.id) return undefined;
  const outputText = Object.values(node.outputs ?? {}).find(output => typeof output?.value === "string")?.value;
  const text = typeof node.data?.textSnapshot === "string" ? node.data.textSnapshot : outputText;
  let textShotId: unknown;
  if (typeof text === "string") {
    const json = text.match(/### 结构化数据\s*```json\s*([\s\S]*?)```/i)?.[1];
    if (json) {
      try { textShotId = (JSON.parse(json) as { shotId?: unknown }).shotId; }
      catch { /* legacy text or hand-edited JSON */ }
    }
  }
  const shotId = node.data?.easyvideogenStoryboard?.shotId ?? textShotId;
  const materialCategory = node.data?.materialCategory === "scene" || node.data?.materialCategory === "prop" ? node.data.materialCategory : undefined;
  return {
    id: node.id,
    label: typeof node.label === "string" && node.label.trim() ? node.label : node.id,
    type: typeof node.type === "string" ? node.type : "",
    ...(typeof shotId === "string" && shotId.trim()
      ? { shotId: shotId.trim() }
      : {}),
    ...(materialCategory ? { materialCategory } : {}),
  };
}

function isMissingNodeError(error: unknown) {
  return error instanceof Error && /节点不存在|未找到.*节点/.test(error.message);
}

function shotIdFromText(text: string | undefined) {
  if (typeof text !== "string") return undefined;
  const json = text.match(/### 结构化数据\s*```json\s*([\s\S]*?)```/i)?.[1];
  if (!json) return undefined;
  try {
    const value = (JSON.parse(json) as { shotId?: unknown }).shotId;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 旧分镜节点只在正文末尾写结构化 JSON，且 textSnapshot 在首次落盘后被删除；
 * getCanvasNodes 默认 textLimit 1000 会把末尾 JSON 截断，必须按 outputs.text.value 分页读完整正文，
 * 否则旧节点首次更新会误判没有 shotId 并重新生成，击穿单镜条数上限。
 */
async function readNodeShotId(canvas: CanvasContext, nodeId: string, signal?: AbortSignal) {
  const result = await canvas.call({
    name: "getCanvasNodes",
    args: { nodeIds: [nodeId], fields: ["data", "outputs"], dataKeys: ["textSnapshot", "easyvideogenStoryboard"], textLimit: 4000 },
  }, signal) as { nodes?: CanvasNode[] };
  const node = result.nodes?.[0];
  if (!node) return undefined;
  const stored = node.data?.easyvideogenStoryboard?.shotId;
  if (typeof stored === "string" && stored.trim()) return stored.trim();
  const outputs = node.outputs ?? {};
  const key = Object.keys(outputs).find(name => outputs[name]?.dataType === "STRING")
    ?? (Object.hasOwn(outputs, "text") ? "text" : undefined);
  if (!key) return shotIdFromText(typeof node.data?.textSnapshot === "string" ? node.data.textSnapshot : undefined);
  const output = outputs[key];
  let text = typeof output?.value === "string" ? output.value : "";
  const path = ["outputs", key, "value"];
  let next = node.truncated?.find(item => item.reason === "text" && item.path?.join(".") === path.join("."))?.nextOffset;
  while (next !== undefined) {
    const page = await canvas.call({
      name: "getCanvasNodes",
      args: { nodeIds: [nodeId], path, textOffset: next, textLimit: 4000 },
    }, signal) as { nodes?: { value?: unknown; truncated?: { reason?: string; nextOffset?: number }[] }[] };
    const chunk = page.nodes?.[0]?.value;
    if (typeof chunk !== "string") throw new Error(`分镜节点 ${nodeId} 的正文无法完整读取`);
    text += chunk;
    next = page.nodes?.[0]?.truncated?.find(item => item.reason === "text")?.nextOffset;
  }
  return shotIdFromText(text) ?? shotIdFromText(typeof node.data?.textSnapshot === "string" ? node.data.textSnapshot : undefined);
}

/**
 * 批量读取节点；只要有一个 ID 不存在，getCanvasNodes 会整批报错，
 * 因此失败时逐项复核，才能一次列出全部缺失 ID。
 */
async function loadNodes(canvas: CanvasContext, ids: string[], signal?: AbortSignal, fields: string[] = ["label", "type"], dataKeys?: string[]) {
  const unique = [...new Set(ids)];
  const nodes = new Map<string, StoryboardNodeInfo>();
  const missing: string[] = [];
  for (let offset = 0; offset < unique.length; offset += 20) {
    const chunk = unique.slice(offset, offset + 20);
    try {
      const found = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await canvas.call({
          name: "getCanvasNodes",
          args: { nodeIds: chunk, fields, ...(dataKeys ? { dataKeys } : {}), ...(cursor ? { cursor } : {}) },
        }, signal) as CanvasNodesResult;
        for (const node of page.nodes ?? []) {
          const normalized = normalizeNode(node);
          if (!normalized) continue;
          nodes.set(normalized.id, normalized);
          found.add(normalized.id);
        }
        cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
      } while (cursor);
      for (const id of chunk) if (!found.has(id)) missing.push(id);
    } catch (error) {
      if (!isMissingNodeError(error)) throw error;
      for (const id of chunk) {
        try {
          const page = await canvas.call({
            name: "getCanvasNodes",
            args: { nodeIds: [id], fields, ...(dataKeys ? { dataKeys } : {}) },
          }, signal) as CanvasNodesResult;
          const normalized = normalizeNode(page.nodes?.[0]);
          if (normalized) nodes.set(normalized.id, normalized);
          else missing.push(id);
        } catch (singleError) {
          if (!isMissingNodeError(singleError)) throw singleError;
          missing.push(id);
        }
      }
    }
  }
  return { nodes, missing };
}

function collectReferences(request: StoryboardUpsertRequest) {
  const uses = new Map<string, { shotNumber: number; field: RefField }[]>();
  function add(id: string, shotNumber: number, field: RefField) {
    const list = uses.get(id);
    if (list) list.push({ shotNumber, field });
    else uses.set(id, [{ shotNumber, field }]);
  }
  request.shots.forEach((shot, index) => {
    const shotNumber = shot.shotNumber ?? index + 1;
    if (shot.sceneRef) add(shot.sceneRef, shotNumber, "sceneRef");
    for (const id of shot.characterRefs) add(id, shotNumber, "characterRefs");
    for (const id of shot.propRefs) add(id, shotNumber, "propRefs");
  });
  return uses;
}

const plugin: ToolPlugin = {
  validateConfig(config) {
    const parsed = z.strictObject({}).parse(config);
    return parsed;
  },
  createTools({ canvas }) {
    if (!canvas) return [];
    const tool: ToolDefinition = {
      name: "storyboardUpsert",
      label: "写入结构化分镜",
      description: "按镜头数组创建或更新分镜文本节点。每镜返回稳定 shotId；同镜重生成时复用该 shotId，并传给媒体生成工具以贯穿节点血缘和时间轴。先校验 sceneRef、characterRefs、propRefs 指向的画布节点真实存在，并按字段校验节点类型与类别（characterRefs 必须是角色锚点，sceneRef/propRefs 必须是写入了 materialCategory 的图片素材节点）；缺失或不合法时整批拒绝并列出镜号、字段与原因。每个镜头写入一个文本节点：可读分镜正文 + ```json 结构化数据。传入 nodeId 更新已有分镜文本节点，省略则新建。景别/运镜必须使用枚举术语。每个镜头必须填写 environment（场景描述）、lighting（光线）、action（主体动作）；多人、多道具或对话场面还应补 spaceRelation（画面左右/前后遮挡/进出画方向）、appearance（服装材质与配饰位置）、microExpression（2-4 个可观察点）、ambientMotion（环境动态）、endingFrame（落幅）。这些字段会写入正文，下游图像/视频节点注入时按正文使用。返回创建的节点 ID 列表。",
      promptSnippet: "把 Agent 规划好的镜头写成分镜文本节点，先核对场景、角色、道具节点 ID；每镜必须写场景描述、光线、动作。",
      promptGuidelines: [
        "调用前先用 getCanvasNodes 或 findCanvasNodes 确认 sceneRef、characterRefs、propRefs 是画布上真实存在且类型/类别正确的节点 ID；工具会再校验一次，缺失或类型类别不符时不会写入任何节点。",
        "复用或重生成同一镜头时沿用 storyboardUpsert 返回的 shotId；媒体生成工具也传入该 shotId。",
        "景别只能使用：大远景、远景、全景、中景、近景、特写、大特写、过肩镜。运镜只能使用：固定、推、拉、摇、移、跟拍、升降、环绕，每镜只选一种。",
        "environment 写具体名词清单和陈设相对位置，不写概括词；lighting 填时段、光源光质、冷暖倾向和 3-5 个主色锚点，不要色温数值；action 按节拍写可见动作，情绪转成肢体语言，不写抽象情绪词。",
        "多人、多道具、对话或走位场面必须写 spaceRelation（画面左右、前后遮挡、相对距离、进出画方向）；人物外观与装饰写 appearance（服装材质、配饰位置、随身物）；表演写 microExpression（2-4 个可观察点并写触发原因）；环境动态写 ambientMotion（至少一个主动元素且幅度小于主体）；段尾写 endingFrame（主体与道具落位、镜头停点）。",
        "同一分镜需要更新时传入该文本节点 nodeId；没有 nodeId 会新建节点。不要用纯文本或直接修改画布 JSON 代替本工具。",
      ],
      parameters: z.toJSONSchema(storyboardUpsertSchema, { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      async execute(_id, params, signal) {
        signal?.throwIfAborted();
        const request = storyboardUpsertSchema.parse(params);

        const referenceUses = collectReferences(request);
        const { nodes: referenceNodes, missing } = await loadNodes(canvas, [...referenceUses.keys()], signal, ["label", "type", "data"], ["materialCategory"]);
        if (missing.length) {
          const details = missing.map(id => {
            const uses = referenceUses.get(id) ?? [];
            const where = uses.map(use => `第 ${use.shotNumber} 镜 ${use.field}`).join("、");
            return where ? `${id}（${where}）` : id;
          });
          throw new Error(`分镜引用的画布节点不存在：${details.join("；")}。请先创建或修正这些节点 ID，本次未写入任何分镜。`);
        }

        // ACT: 引用必须在写入前就通过类型与类别校验；存在但类型错误的节点不能等到付费生成时才被拒绝。
        const referenceProblems: string[] = [];
        for (const [nodeId, uses] of referenceUses) {
          const node = referenceNodes.get(nodeId)!;
          const label = node.label || nodeId;
          const type = node.type || "未知";
          for (const use of uses) {
            const field = use.field;
            const prefix = `第 ${use.shotNumber} 镜 ${field}`;
            const isCharacterNode = type.replace(/^remote-/, "").endsWith("characterAnchorNode");
            if (field === "characterRefs") {
              if (!isCharacterNode) referenceProblems.push(`${prefix} 引用的「${label}」（${nodeId}）是 ${type}，不是角色锚点（characterAnchorNode）；人物身份只能绑定角色锚点`);
              continue;
            }
            if (isCharacterNode) {
              referenceProblems.push(`${prefix} 引用的「${label}」（${nodeId}）是角色锚点，不能当作${field === "sceneRef" ? "场景" : "道具"}素材`);
              continue;
            }
            const isImageNode = type.replace(/^remote-/, "").endsWith("imageNode") || type.replace(/^remote-/, "").endsWith("imageGenerationNode");
            if (!isImageNode) {
              referenceProblems.push(`${prefix} 引用的「${label}」（${nodeId}）是 ${type}，不是图片素材节点`);
              continue;
            }
            const expected = field === "sceneRef" ? "scene" : "prop";
            if (!node.materialCategory) {
              referenceProblems.push(`${prefix} 引用的「${label}」（${nodeId}）没有 materialCategory，无法证明是${field === "sceneRef" ? "场景" : "道具"}素材；请先在素材对应面板确认类别`);
            } else if (node.materialCategory !== expected) {
              referenceProblems.push(`${prefix} 引用的「${label}」（${nodeId}）类别是 ${node.materialCategory}，不能当作${field === "sceneRef" ? "场景" : "道具"}素材`);
            }
          }
        }
        if (referenceProblems.length) {
          throw new Error(`分镜引用不合法：${referenceProblems.join("；")}。本次未写入任何分镜，未创建任何媒体任务。`);
        }

        const updateIds = request.shots.flatMap(shot => shot.nodeId ? [shot.nodeId] : []);
        const { nodes: updateNodes, missing: missingUpdates } = await loadNodes(canvas, updateIds, signal, ["label", "type", "data", "outputs"]);
        if (missingUpdates.length) {
          throw new Error(`待更新的分镜文本节点不存在：${missingUpdates.join("、")}。请先查询画布或省略 nodeId 改为新建。`);
        }
        for (const shot of request.shots) {
          if (!shot.nodeId) continue;
          const node = updateNodes.get(shot.nodeId);
          if (node && node.type !== "remote-textNode") {
            throw new Error(`节点 ${shot.nodeId} 的类型是 ${node.type || "未知"}，不是分镜文本节点（remote-textNode），本次未写入任何分镜。`);
          }
        }

        const creationCount = request.shots.filter(shot => !shot.nodeId).length;
        let start = { x: 120, y: 120 };
        if (creationCount) {
          const overview = await canvas.call({ name: "getCanvas", args: {} }, signal) as CanvasOverview;
          start = {
            x: finite(overview.viewport?.x, 0) + 120,
            y: finite(overview.viewport?.y, 0) + 120,
          };
        }

        const results: { nodeId: string; shotNumber: number; shotId: string; action: "created" | "updated"; referenceCount: number }[] = [];
        let createdIndex = 0;
        for (const [index, shot] of request.shots.entries()) {
          signal?.throwIfAborted();
          const shotNumber = shot.shotNumber ?? index + 1;
          const previousShotId = shot.nodeId && !shot.shotId
            ? (await readNodeShotId(canvas, shot.nodeId, signal)) ?? updateNodes.get(shot.nodeId)?.shotId
            : undefined;
          const shotWithId = { ...shot, shotId: shot.shotId ?? previousShotId ?? crypto.randomUUID() };
          const text = renderStoryboard(shotWithId as StoryboardShot, index, referenceNodes);
          const payload = storyboardPayload(shotWithId as StoryboardShot, index);
          const referenceCount = (payload.sceneRef ? 1 : 0) + payload.characterRefs.length + payload.propRefs.length;
          if (shot.nodeId) {
            await canvas.call({
              name: "nodeTools",
              args: { nodeId: shot.nodeId, name: "node:setText", args: { text } },
            }, signal);
            // ACT: 更新也要回写结构化数据；否则旧节点正文落盘后 textSnapshot 被删，下次更新只能重新生成 shotId。
            await canvas.call({
              name: "nodeTools",
              args: { nodeId: shot.nodeId, name: "node:setStoryboard", args: { storyboard: payload } },
            }, signal);
            results.push({ nodeId: shot.nodeId, shotNumber, shotId: shotWithId.shotId, action: "updated", referenceCount });
            continue;
          }

          const column = createdIndex % 3;
          const row = Math.floor(createdIndex / 3);
          createdIndex++;
          const label = shot.title ? `分镜 ${shotNumber}｜${shot.title}` : `分镜 ${shotNumber}`;
          const added = await canvas.call({
            name: "addNode",
            args: {
              type: "remote-textNode",
              position: { x: start.x + column * 760, y: start.y + row * 540 },
              label,
              data: {
                // ACT: addNode 只允许 textSnapshot；正文由文本节点挂载时落盘。
                textSnapshot: text,
              },
            },
          }, signal) as AddedNode;
          const nodeId = typeof added?.node?.id === "string" ? added.node.id : "";
          if (!nodeId) throw new Error(`第 ${shotNumber} 个分镜节点创建失败，画布未返回节点 ID`);
          // ACT: easyvideogenStoryboard 不在 addNode 白名单内，必须在拿到真实 nodeId 后通过节点函数写入；
          // 只有结构化引用写成功，这个镜头才能算创建完成。
          await canvas.call({
            name: "nodeTools",
            args: { nodeId, name: "node:setStoryboard", args: { storyboard: payload } },
          }, signal);
          results.push({ nodeId, shotNumber, shotId: shotWithId.shotId, action: "created", referenceCount });
        }

        // ACT: canvas.id 可能停留在创建或切换前的目标；写回与返回路径以桥接已确认目标为准，并保留 canvasId 旧字段。
        const confirmedCanvasPath = canvas.getConfirmedCanvasPath?.() ?? canvas.id;
        const result = {
          canvasId: confirmedCanvasPath,
          canvasPath: confirmedCanvasPath,
          nodeIds: results.map(item => item.nodeId),
          referenceCount: results.reduce((total, item) => total + item.referenceCount, 0),
          shots: results,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      },
    };
    return [tool];
  },
};

export default plugin;
