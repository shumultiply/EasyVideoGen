import { describe, expect, test } from "bun:test";
import { storyboardShotIdFromIncomingEdges, videoVersionShotId, type ShotAttributionNode } from "./shotAttribution";

function lookup(nodes: ShotAttributionNode[]) {
  const map = new Map(nodes.flatMap(node => typeof node.id === "string" ? [[node.id, node] as const] : []));
  return (nodeId: string) => map.get(nodeId);
}

describe("videoVersionShotId", () => {
  test("参考图模式视频在版本和节点都没有 shotId 时，从唯一首帧来源继承镜头", () => {
    const firstFrame: ShotAttributionNode = {
      id: "frame-01",
      type: "remote-imageGenerationNode",
      data: { provenance: { shotId: "shot01" } },
    };
    const scene: ShotAttributionNode = {
      id: "scene-01",
      type: "remote-imageGenerationNode",
      data: {},
    };
    const video: ShotAttributionNode = {
      id: "video-01",
      type: "remote-videoGenerationNode",
      data: { mode: ["imageReference:9"] },
    };
    const version = {
      state: "active",
      media: { url: "assets/video-01/out.mp4" },
      params: { mode: ["imageReference:9"] },
      provenance: {
        inputs: [
          { nodeId: "frame-01", handle: "image", kind: "media", version: 1 },
          { nodeId: "scene-01", handle: "image", kind: "media", version: 1 },
        ],
      },
    };

    expect(videoVersionShotId(video, version, lookup([firstFrame, scene, video]))).toBe("shot01");
  });

  test("参考图来源指向不同镜头时不猜归属", () => {
    const first: ShotAttributionNode = { id: "frame-01", data: { provenance: { shotId: "shot01" } } };
    const second: ShotAttributionNode = { id: "frame-02", data: { provenance: { shotId: "shot02" } } };
    const video: ShotAttributionNode = { id: "video-02", type: "remote-videoGenerationNode", data: { mode: ["imageReference:9"] } };
    const version = {
      params: { mode: ["imageReference:9"] },
      provenance: { inputs: [{ nodeId: "frame-01" }, { nodeId: "frame-02" }] },
    };

    expect(videoVersionShotId(video, version, lookup([first, second, video]))).toBeUndefined();
  });

  test("来源都没有 shotId 时，可用唯一入边分镜补归属", () => {
    const scene: ShotAttributionNode = { id: "scene-01", data: {} };
    const video: ShotAttributionNode = { id: "video-01", type: "remote-videoGenerationNode", data: { mode: ["imageReference:9"] } };
    const version = {
      params: { mode: ["imageReference:9"] },
      provenance: { inputs: [{ nodeId: "scene-01" }] },
    };

    expect(videoVersionShotId(video, version, lookup([scene, video]), "shot01")).toBe("shot01");
  });

  test("入边分镜与来源镜头冲突时不猜归属", () => {
    const firstFrame: ShotAttributionNode = { id: "frame-01", data: { provenance: { shotId: "shot01" } } };
    const video: ShotAttributionNode = { id: "video-02", type: "remote-videoGenerationNode", data: { mode: ["imageReference:9"] } };
    const version = {
      params: { mode: ["imageReference:9"] },
      provenance: { inputs: [{ nodeId: "frame-01" }] },
    };

    expect(videoVersionShotId(video, version, lookup([firstFrame, video]), "shot02")).toBeUndefined();
  });

  test("版本上已有 shotId 时不被来源覆盖", () => {
    const firstFrame: ShotAttributionNode = { id: "frame-01", data: { provenance: { shotId: "shot01" } } };
    const video: ShotAttributionNode = { id: "video-02", type: "remote-videoGenerationNode", data: {} };
    const version = {
      provenance: { shotId: "shot02", inputs: [{ nodeId: "frame-01" }] },
      params: { mode: ["imageReference:9"] },
    };

    expect(videoVersionShotId(video, version, lookup([firstFrame, video]), "shot01")).toBe("shot02");
  });

  test("首尾帧模式仍可从帧来源继承镜头", () => {
    const firstFrame: ShotAttributionNode = { id: "frame-01", data: { provenance: { shotId: "shot01" } } };
    const video: ShotAttributionNode = { id: "video-01", type: "remote-videoGenerationNode", data: { mode: "singleImage" } };
    const version = { params: { mode: "singleImage" }, provenance: { inputs: [{ nodeId: "frame-01" }] } };

    expect(videoVersionShotId(video, version, lookup([firstFrame, video]))).toBe("shot01");
  });

  test("没有 provenance.inputs 时，参考图模式可从 referenceOrder 读取来源", () => {
    const firstFrame: ShotAttributionNode = { id: "frame-01", data: { lineage: { shotId: "shot01" } } };
    const video: ShotAttributionNode = {
      id: "video-01",
      type: "remote-videoGenerationNode",
      data: { mode: ["imageReference:9"] },
    };
    const version = {
      params: { mode: ["imageReference:9"] },
      referenceOrder: [`${encodeURIComponent(JSON.stringify(["frame-01", "image"]))}`],
    };

    expect(videoVersionShotId(video, version, lookup([firstFrame, video]))).toBe("shot01");
  });
});

describe("storyboardShotIdFromIncomingEdges", () => {
  test("唯一入边分镜可直接给出镜头", () => {
    const storyboard: ShotAttributionNode = {
      id: "board-01",
      type: "remote-textNode",
      data: { easyvideogenStoryboard: { shotId: "shot01" } },
    };
    expect(storyboardShotIdFromIncomingEdges(
      "video-01",
      [{ source: "board-01", target: "video-01" }],
      lookup([storyboard]),
    )).toBe("shot01");
  });

  test("分镜经提示词文本节点转入时仍能回溯到唯一镜头", () => {
    const storyboard: ShotAttributionNode = {
      id: "board-01",
      type: "remote-textNode",
      data: { easyvideogenStoryboard: { shotId: "shot01" } },
    };
    const prompt: ShotAttributionNode = { id: "prompt-01", type: "remote-textNode", data: {} };
    expect(storyboardShotIdFromIncomingEdges(
      "video-01",
      [
        { source: "board-01", target: "prompt-01" },
        { source: "prompt-01", target: "video-01" },
      ],
      lookup([storyboard, prompt]),
    )).toBe("shot01");
  });

  test("入边指向不同镜头时不猜归属", () => {
    const first: ShotAttributionNode = { id: "board-01", type: "remote-textNode", data: { easyvideogenStoryboard: { shotId: "shot01" } } };
    const second: ShotAttributionNode = { id: "board-02", type: "remote-textNode", data: { easyvideogenStoryboard: { shotId: "shot02" } } };
    expect(storyboardShotIdFromIncomingEdges(
      "video-01",
      [{ source: "board-01", target: "video-01" }, { source: "board-02", target: "video-01" }],
      lookup([first, second]),
    )).toBeUndefined();
  });
});

