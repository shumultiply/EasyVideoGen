import type { DialectAdapter, DialectCapabilities, PromptDialect } from "./types.ts";
import { genericDialect } from "./generic.ts";
import { minimaxH3Base, minimaxH3Reference, minimaxV1 } from "./minimax.ts";
import { seedance20, seedance25 } from "./seedance.ts";
import { wan27T2v, wan30 } from "./wan.ts";

export type { DialectAdapter, DialectCapabilities, PromptDialect } from "./types.ts";
export { genericDialect, minimaxH3Base, minimaxH3Reference, minimaxV1, seedance20, seedance25, wan27T2v, wan30 };

export const dialectAdapters: Record<PromptDialect, DialectAdapter> = {
  seedance20,
  seedance25,
  minimaxV1,
  minimaxH3Base,
  minimaxH3Reference,
  wan30,
  wan27T2v,
  generic: genericDialect,
};

export const dialectCapabilities: Record<PromptDialect, DialectCapabilities> = {
  seedance20: seedance20.capabilities,
  seedance25: seedance25.capabilities,
  minimaxV1: minimaxV1.capabilities,
  minimaxH3Base: minimaxH3Base.capabilities,
  minimaxH3Reference: minimaxH3Reference.capabilities,
  wan30: wan30.capabilities,
  wan27T2v: wan27T2v.capabilities,
  generic: genericDialect.capabilities,
};
