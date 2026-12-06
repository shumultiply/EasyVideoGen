import { z } from "zod";

// ACT: 工作台契约的唯一来源。服务端从这里取 schema 校验，前端类型由 schema 推导，
// 不再手写第二份结构，避免「后端改了、前端没跟上」。

export const contractVersion = 1;

const targetSchema = z.strictObject({
  id: z.string().min(1).max(64),
  url: z.string().url().refine(value => /^https?:$/.test(new URL(value).protocol), "目标只接受 HTTP/HTTPS 链接"),
});

export const taskSchema = z.strictObject({
  id: z.uuid(),
  title: z.string().trim().min(1).max(200),
  createdAt: z.iso.datetime(),
  enabled: z.boolean(),
  targets: z.array(targetSchema).min(1).max(20).refine(targets => new Set(targets.map(target => target.id)).size === targets.length, "目标 ID 不能重复"),
  focus: z.strictObject({ mode: z.literal("content-change") }),
  schedule: z.strictObject({ intervalMinutes: z.number().int().min(5).max(1440), deadline: z.iso.datetime().nullable() }),
  model: z.strictObject({ providerId: z.string().min(1), modelId: z.string().min(1) }),
  contractVersion: z.literal(contractVersion),
}).refine(task => new Set(task.targets.map(target => target.url)).size === task.targets.length, "目标 URL 不能重复");

export const baselineSchema = z.strictObject({ url: z.string(), contentHash: z.string(), runId: z.uuid() });

export const stateSchema = z.strictObject({
  version: z.number().int().min(0),
  currentRunId: z.uuid().nullable(),
  phase: z.enum(["idle", "collecting", "reporting", "publishing"]),
  lastResult: z.enum(["success", "partial", "failed", "interrupted"]).nullable(),
  latestPublishedRunId: z.uuid().nullable(),
  lastSuccessAt: z.iso.datetime().nullable(),
  nextRunAt: z.iso.datetime(),
  runCount: z.number().int().min(0),
  consecutiveFailures: z.number().int().min(0),
  coverageQuality: z.enum(["verified", "partial", "failed", "none"]),
  baselines: z.record(z.string(), baselineSchema),
  corrupt: z.boolean(),
}).refine(state => state.phase === "idle" ? state.currentRunId === null : state.currentRunId !== null, "轮次阶段与 currentRunId 不一致");

export const indexEntrySchema = z.strictObject({ id: z.uuid(), title: z.string(), enabled: z.boolean(), createdAt: z.iso.datetime() });
export const indexSchema = z.strictObject({ version: z.number().int().min(1), tasks: z.array(indexEntrySchema) });