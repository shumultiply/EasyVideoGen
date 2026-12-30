import { describe, expect, test } from "bun:test";
import { requireActiveMediaVersion } from "./versions";

describe("requireActiveMediaVersion", () => {
  test("没有与产物一致的当前采用版本时拒绝报成功", () => {
    expect(() => requireActiveMediaVersion({}, "assets/video-1/shot02.mp4")).toThrow("当前画布没有与本次产物一致的采用版本");
  });

  test("当前采用版本指向本次产物时通过", () => {
    expect(requireActiveMediaVersion({
      versions: [{ version: 1, state: "active", media: { url: "assets/video-1/shot02.mp4", mimeType: "video/mp4" }, createdAt: "2026-12-30T02:40:00.000Z", source: "generate" }],
    }, "assets/video-1/shot02.mp4")).toEqual(expect.objectContaining({ version: 1, state: "active" }));
  });

  test("当前采用版本仍指向旧产物时拒绝报成功", () => {
    expect(() => requireActiveMediaVersion({
      versions: [{ version: 1, state: "active", media: { url: "assets/video-1/old.mp4", mimeType: "video/mp4" }, createdAt: "2026-12-30T01:00:00.000Z", source: "generate" }],
    }, "assets/video-1/shot02.mp4")).toThrow("当前画布没有与本次产物一致的采用版本");
  });
});
