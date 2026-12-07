import { join } from "node:path";
import { lstat, readFile, readdir } from "@easyvideogen/file";
import { z } from "zod";
import { lockWorkspaceFiles, protectWorkspaceRoot, resolveWorkspacePath } from "@/utils/workspace/files";

const charactersDirectory = "assets/characters";
const characterFile = "character.json";
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export const characterAnchorSchema = z.object({
  faceShape: z.string().optional(),
  features: z.string().optional(),
  marks: z.string().optional(),
  colors: z.array(z.string()).optional(),
  skin: z.string().optional(),
  hair: z.string().optional(),
});

export const characterSchema = z.object({
  easyvideogenCharacter: z.literal(true),
  id: z.string().regex(idPattern),
  name: z.string(),
  anchor: characterAnchorSchema,
  prompt: z.string().optional(),
  negativePrompt: z.string().optional(),
  references: z.object({
    front: z.string().optional(),
    side: z.string().optional(),
    back: z.string().optional(),
  }),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type Character = z.infer<typeof characterSchema>;

export async function listCharacters(root: string) {
  const resolved = await resolveWorkspacePath(root, charactersDirectory, true);
  protectWorkspaceRoot(resolved.directory, resolved.path);
  const release = lockWorkspaceFiles([resolved.path]);
  try {
    const stat = await lstat(resolved.path).catch(() => null);
    if (!stat?.isDirectory()) return [];
    const entries = await readdir(resolved.path);
    const items: { id: string; name: string; updatedAt: number }[] = [];
    for (const entry of entries) {
      if (!idPattern.test(entry)) continue;
      const content = await readFile(join(resolved.path, entry, characterFile)).catch(() => null);
      if (content == null) continue;
      const json = (() => {
        try {
          return JSON.parse(String(content));
        } catch {
          return null;
        }
      })();
      if (json == null) continue;
      const parsed = characterSchema.safeParse(json);
      if (parsed.success) items.push({ id: entry, name: parsed.data.name, updatedAt: parsed.data.updatedAt });
    }
    return items;
  } finally {
    release();
  }
}