import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { readWaveform } from "@/utils/media/waveform";

const defaultBuckets = 2000;
const timeoutMs = 120_000;
const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  path: z.string().min(1).max(4096),
  buckets: z.number().int().min(64).max(20000).optional(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, path, buckets } = inputSchema.parse(req.body);
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 客户端断开或超时要能中止 FFmpeg 解码，不能把长任务留在后台白跑。
  const controller = new AbortController();
  const cancel = () => { if (!res.writableFinished) controller.abort(new Error("波形读取已取消")); };
  res.once("close", cancel);
  req.once("aborted", cancel);
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const waveform = await readWaveform(cwd, path, buckets ?? defaultBuckets, AbortSignal.any([controller.signal, timeout]));
    res.json(success(waveform));
  } catch (error) {
    if (controller.signal.aborted) return;
    if (timeout.aborted) throw Object.assign(new Error("生成波形超时，请稍后重试"), { status: 504 });
    throw error;
  } finally {
    res.off("close", cancel);
    req.off("aborted", cancel);
  }
});