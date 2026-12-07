import { readFile } from "@easyvideogen/file";
import { join } from "node:path";
import { z } from "zod";
import u from "@/utils";
import { errorFromCause } from "@/lib/responseFormat";
import { runDirectory, runsDirectory } from "./store";

// ACT: 路由共用：工作台错误码直接映射到 HTTP 状态，前端按 code 区分冲突类型。

const statusOf: Record<string, number> = {
  DUPLICATE: 409, ESTALE: 409, BUSY: 409, NOT_PAUSED: 409, FINISHED: 409, NOT_FOUND: 404, CORRUPT: 422, INVALID: 400,
};

export function sendWorkbenchError(res: { status: (code: number) => { json: (body: unknown) => unknown } }, cause: unknown) {
  const code = (cause as { code?: string })?.code;
  const status = statusOf[code ?? ""] ?? (cause as { status?: number })?.status;
  if (code && status) return res.status(status).json(errorFromCause({ code, status, message: (cause as Error).message }));
  if (status && status >= 400 && status < 500) return res.status(status).json(errorFromCause(cause));
  return res.status(500).json(errorFromCause(cause));
}

/** 写接口统一闸门：应用内请求 + 工作区授权 */
export async function resolveDirectory(req: Parameters<typeof u.workspace.resolveWorkspace>[0], value: string) {
  u.mcpControl.assertAppRequest(req);
  return u.workspace.resolveWorkspace(req, value);
}

export async function readText(path: string) {
  return readFile(path, "utf8").catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  });
}

export async function readReport(directory: string, taskId: string, runId: string | null) {
  if (!runId) return undefined;
  return readText(join(runDirectory(directory, taskId, runId), "report.md"));
}

export async function readEvidenceFile(directory: string, taskId: string, runId: string | null) {
  if (!runId) return undefined;
  const text = await readText(join(runDirectory(directory, taskId, runId), "evidence.json"));
  return text === undefined ? undefined : JSON.parse(text) as unknown;
}

export interface RunFile {
  id: string;
  taskId: string;
  startedAt: string;
  finishedAt?: string;
  phase: string;
  lastResult?: string | null;
  coverage?: string;
  published?: boolean;
  error?: string;
  /** 任务被自动停用/结束的原因：连续失败满 3 次，或已到结束时间 */
  autoStopped?: string;
}

// ACT: run.json 可能被手工改坏或由旧版本写入，读取一律结构校验；id/taskId 允许缺省，由调用方补齐。
const runFileSchema = z.object({
  id: z.string().optional(),
  taskId: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  phase: z.string(),
  lastResult: z.string().nullable().optional(),
  coverage: z.string().optional(),
  published: z.boolean().optional(),
  error: z.string().optional(),
  autoStopped: z.string().optional(),
});

export async function readRunFile(directory: string, taskId: string, runId: string | null): Promise<RunFile | undefined> {
  if (!runId) return undefined;
  const text = await readText(join(runDirectory(directory, taskId, runId), "run.json"));
  if (text === undefined) return undefined;
  try {
    const parsed = runFileSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return undefined;
    return { ...parsed.data, id: parsed.data.id ?? runId, taskId: parsed.data.taskId ?? taskId };
  } catch { return undefined; }
}

/** 最近一轮：按 run.json 的 finishedAt 取最新；仍在跑的轮次由调用方优先使用 currentRunId */
export async function latestRunFile(directory: string, taskId: string): Promise<RunFile | undefined> {
  const { readdir } = await import("@easyvideogen/file");
  const root = runsDirectory(directory, taskId);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  let latest: RunFile | undefined;
  let latestAt = Number.NaN;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = await readRunFile(directory, taskId, entry.name);
    if (!file) continue;
    // ACT: 时间无法解析的记录不能参与排序，否则它会永久占住 latest，把之后所有合法轮次都挡掉。
    const time = Date.parse(file.finishedAt ?? file.startedAt);
    if (!Number.isFinite(time)) continue;
    if (!latest || time >= latestAt) {
      // run.json 不一定带 id，用目录名补齐
      latest = { ...file, id: entry.name };
      latestAt = time;
    }
  }
  return latest;
}