import { Router } from "express";
import { z } from "zod";
import { readFile, stat } from "@easyvideogen/file";
import { parseFcpxmlTimeline } from "@easyvideogen/node-shared/timeline";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { assertPublicWorkspacePath, resolveWorkspacePath } from "@/utils/workspace/files";

/** FCPXML 是单个 XML 工程文件；超过上限时先明确拒绝，不把工作区里的大文件整个读进内存。 */
const maxFcpxmlFileBytes = 32 * 1024 * 1024;

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  canvasPath: z.string().min(1).max(4096),
  xml: z.string().optional().describe("直接提交的 FCPXML 文本；与 path 二选一"),
  path: z.string().min(1).max(4096).optional().describe("工作区相对的 .fcpxml 文件路径；与 xml 二选一"),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, canvasPath, xml, path } = inputSchema.parse(req.body);
  if ((xml === undefined) === (path === undefined)) {
    throw Object.assign(new Error("请提供 FCPXML 内容或工作区内的 .fcpxml 文件路径（二选一）"), { status: 400, code: "FCPXML_SOURCE_REQUIRED" });
  }
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 画布只作为替换目标做路径安全校验；导入只解析返回、不写盘，落盘由面板 commitEdit 或 Agent 显式提交，避免绕过 CAS。
  await resolveWorkspacePath(cwd, canvasPath, true);
  let document = xml;
  if (document !== undefined && Buffer.byteLength(document, "utf8") > maxFcpxmlFileBytes) {
    throw Object.assign(new Error("FCPXML 内容超过 32MB，请拆分时间轴后再导入"), { status: 413, code: "FCPXML_CONTENT_TOO_LARGE" });
  }
  if (path !== undefined) {
    const target = await resolveWorkspacePath(cwd, path);
    assertPublicWorkspacePath(cwd, target.path);
    const info = await stat(target.path);
    if (!info.isFile()) throw Object.assign(new Error("选择的 FCPXML 路径不是文件，请重新选择 .fcpxml 文件"), { status: 400, code: "FCPXML_NOT_FILE" });
    if (info.size > maxFcpxmlFileBytes) throw Object.assign(new Error("FCPXML 文件超过 32MB，请拆分时间轴后再导入"), { status: 413, code: "FCPXML_FILE_TOO_LARGE" });
    document = (await readFile(target.path)).toString("utf8");
  }
  // ACT: 解析失败都是提交内容的问题（格式/字段），按 400 带中文原因返回，不落到 500。
  let parsed: ReturnType<typeof parseFcpxmlTimeline>;
  try {
    parsed = parseFcpxmlTimeline(document!, path === undefined ? {} : { fcpxmlFilePath: path });
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    throw Object.assign(failure, { status: 400, code: "FCPXML_INVALID_DOCUMENT" });
  }
  res.json(success({
    timeline: parsed.timeline,
    warnings: parsed.warnings,
    clipCount: parsed.clipCount,
    trackCount: parsed.trackCount,
  }));
});
