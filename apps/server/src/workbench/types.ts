import type { z } from "zod";
import type { baselineSchema, indexEntrySchema, indexSchema, stateSchema, taskSchema } from "./contract";

// ACT: 纯类型入口，供前端与桌面端引用；结构全部由 contract.ts 的 Zod schema 推导。
// 本文件只做类型推导，不 import 任何运行时模块，也不使用 @/ 别名。

export type WorkbenchPhase = z.infer<typeof stateSchema>["phase"];
export type WorkbenchResult = z.infer<typeof stateSchema>["lastResult"];
export type WorkbenchCoverage = z.infer<typeof stateSchema>["coverageQuality"];
export type WorkbenchTarget = z.infer<typeof taskSchema>["targets"][number];
export type WorkbenchTask = z.infer<typeof taskSchema>;
export type WorkbenchBaseline = z.infer<typeof baselineSchema>;
export type WorkbenchState = z.infer<typeof stateSchema>;
export type WorkbenchIndexEntry = z.infer<typeof indexEntrySchema>;
export type WorkbenchIndex = z.infer<typeof indexSchema>;

export interface TaskSummary {
  id: string;
  title: string;
  enabled: boolean;
  createdAt: string;
  corrupt: boolean;
}