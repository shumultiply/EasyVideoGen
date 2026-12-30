import { describe, expect, mock, test } from "bun:test";
import { effectScope, ref } from "vue";
import type { NodeOutputs } from "./values";

const flowNode = {
  id: "video-1",
  type: "remote-videoGenerationNode",
  data: {} as Record<string, unknown>,
};

mock.module("@vue-flow/core", () => ({
  useNode: () => ({ id: flowNode.id, node: flowNode }),
  useNodeId: () => flowNode.id,
  useVueFlow: () => ({ id: "canvas-test" }),
}));

const { useNodeVersions } = await import("./useNodeVersions");

function mountVersions(initialData: Record<string, unknown>, outputs: NodeOutputs = {}) {
  flowNode.data = initialData;
  const scope = effectScope();
  const versions = scope.run(() => useNodeVersions(ref(outputs), "video", "VIDEO"));
  if (!versions) throw new Error("版本台账没有挂上");
  return { scope, versions };
}

describe("useNodeVersions", () => {
  test("节点 data 被换成新对象后，applyVersion 把采用版本写进当前 data", () => {
    const stale = { label: "镜02" };
    const { scope, versions } = mountVersions(stale);
    const live: { label: string; outputs: Record<string, never>; versions?: unknown } = { label: "镜02", outputs: {} };
    flowNode.data = live;

    versions.applyVersion({ url: "assets/video-1/shot02.mp4", mimeType: "video/mp4" }, "generate", "active");

    expect(live.versions).toEqual([
      expect.objectContaining({
        version: 1,
        state: "active",
        media: { url: "assets/video-1/shot02.mp4", mimeType: "video/mp4" },
      }),
    ]);
    expect(stale).not.toHaveProperty("versions");
    scope.stop();
  });

  test("节点 data 被换成新对象后，acceptVersion 按当前 data 的台账采用", () => {
    const stale = {
      versions: [{ version: 1, state: "active", media: { url: "assets/video-1/old.mp4", mimeType: "video/mp4" }, createdAt: "2026-12-30T01:00:00.000Z", source: "generate" }],
    };
    const { scope, versions } = mountVersions(stale);
    flowNode.data = { label: "镜02" };

    expect(() => versions.acceptVersion(1)).toThrow("版本 1 不存在");
    expect(flowNode.data).not.toHaveProperty("versions");
    scope.stop();
  });
});
