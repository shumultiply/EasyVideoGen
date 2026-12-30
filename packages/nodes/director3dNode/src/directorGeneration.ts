/**
 * 生成草稿的取消边界：每次生成有独立控制器，节点卸载与主会话取消各自中止，不互相顶替。
 * ACT: 每轮工具执行前后都检查合并信号；取消后不再执行后续工具，也不把已消费的回复写回草稿。
 */
export type DirectorToolLike = {
  name: string;
  execute(args: never, signal?: AbortSignal): unknown;
};

export function combineDirectorSignals(...signals: (AbortSignal | undefined)[]) {
  const valid = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (!valid.length) return new AbortController().signal;
  if (valid.length === 1) return valid[0]!;
  return AbortSignal.any(valid);
}

/** 工具执行前后检查合并信号：取消后第一轮之后的所有编辑都是 0 次。 */
export function guardDirectorTools<T extends DirectorToolLike>(tools: readonly T[], signal: AbortSignal): T[] {
  return tools.map(tool => ({
    ...tool,
    async execute(args: never, callSignal?: AbortSignal) {
      signal.throwIfAborted();
      const inner = callSignal ? combineDirectorSignals(signal, callSignal) : signal;
      const result = await tool.execute(args, inner);
      signal.throwIfAborted();
      return result;
    },
  }));
}
