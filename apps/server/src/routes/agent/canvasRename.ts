import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  previous: z.string().min(1).max(4096),
  target: z.string().min(1).max(4096),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, previous, target } = req.body as z.infer<typeof inputSchema>;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  res.json(success(await u.agent.renameAgentCanvasBindings(cwd, previous, target)));
});