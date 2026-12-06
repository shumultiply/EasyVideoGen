import { join } from "node:path";
import { lstat, readFile, readdir } from "@easyvideogen/file";
import { z } from "zod";
import { lockWorkspaceFiles, protectWorkspaceRoot, resolveWorkspacePath } from "@/utils/workspace/files";

const stylesDirectory = "assets/styles";
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export const styleSchema = z.object({
  easyvideogenStyle: z.literal(true),
  id: z.string().regex(idPattern),
  name: z.string(),
  prompt: z.string(),
  negativePrompt: z.string().optional(),
  avoid: z.array(z.string()).optional(),
  palette: z.array(z.string()).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type Style = z.infer<typeof styleSchema>;

export async function listStyles(root: string) {
  const resolved = await resolveWorkspacePath(root, stylesDirectory, true);
  protectWorkspaceRoot(resolved.directory, resolved.path);
  const release = lockWorkspaceFiles([resolved.path]);
  try {
    const stat = await lstat(resolved.path).catch(() => null);
    if (!stat?.isDirectory()) return [];
    const entries = await readdir(resolved.path);
    const items: { id: string; name: string; updatedAt: number }[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json") || !idPattern.test(entry.slice(0, -5))) continue;
      const content = await readFile(join(resolved.path, entry)).catch(() => null);
      if (content == null) continue;
      const json = (() => {
        try {
          return JSON.parse(String(content));
        } catch {
          return null;
        }
      })();
      if (json == null) continue;
      const parsed = styleSchema.safeParse(json);
      if (parsed.success) items.push({ id: entry.slice(0, -5), name: parsed.data.name, updatedAt: parsed.data.updatedAt });
    }
    return items;
  } finally {
    release();
  }
}