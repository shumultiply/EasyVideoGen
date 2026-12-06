import { Router } from "express";
import { zip } from "fflate";
import { basename } from "node:path";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import {
  collectProjectFiles,
  PROJECT_MANIFEST_FILE,
  PROJECT_SCHEMA_VERSION,
  validateProjectFiles,
  type ProjectManifest,
} from "@/utils/workspace/projectArchive";

const inputSchema = z.strictObject({
  directory: z.string().min(1).max(4096),
});

function attachmentName(name: string) {
  const safe = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "").slice(0, 80);
  return safe || "EasyVideoGen";
}

export default Router().get("/", validateFields(inputSchema.shape, "query"), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const input = inputSchema.parse(req.query);
  const directory = await u.workspace.resolveWorkspace(req, input.directory);
  const { files, fileCount, totalBytes } = await collectProjectFiles(directory);
  const { canvases } = validateProjectFiles(files, { requireCanvas: false });
  const name = basename(directory);
  const manifest: ProjectManifest = {
    format: "easyvideogen-project",
    schemaVersion: PROJECT_SCHEMA_VERSION,
    easyvideogenVersion: typeof req.app.locals.appVersion === "string" ? req.app.locals.appVersion : undefined,
    exportedAt: new Date().toISOString(),
    name,
    canvasFiles: canvases.map(canvas => canvas.path),
    fileCount,
    totalBytes,
  };
  files.set(PROJECT_MANIFEST_FILE, new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
  validateProjectFiles(files, { requireCanvas: false });
  const archive: Record<string, Uint8Array> = Object.create(null);
  for (const [path, content] of files) archive[path] = content;
  const bytes = await new Promise<Uint8Array>((resolve, reject) => {
    zip(archive, { level: 1 }, (error, data) => error ? reject(error) : resolve(data));
  });
  res.set("Cache-Control", "no-store").attachment(`${attachmentName(name)}.easyvideogen.zip`).send(Buffer.from(bytes));
});
