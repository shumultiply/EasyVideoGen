import { setKeyframe, sampleKeyframe, type KeyframeTrack } from "./keyframeTrack.ts";

/**
 * 可预览效果栈：属性关键点/曲线送入栈中，关闭效果恢复基线像素。
 * ACT: 2 秒矩形横坐标 0/1 秒取 0/100 时，0.5 秒必须是 50；改单一属性不动其他轨。
 */
export type EffectLayer = { id: string; name: string; tracks: Record<string, KeyframeTrack>; enabled: boolean; baselineHash: string };

export type EffectStack = { layers: EffectLayer[] };

export function createEffectStack(baselineHash: string): EffectStack {
  return { layers: [{ id: "layer-1", name: "横向位移", tracks: {}, enabled: false, baselineHash }] };
}

/** 设置某层某属性的关键帧：只动该属性轨。 */
export function setEffectKeyframe(stack: EffectStack, input: { layerId: string; property: string; timeSeconds: number; value: number }): EffectStack {
  return {
    layers: stack.layers.map(layer => {
      if (layer.id !== input.layerId) return layer;
      const track = layer.tracks[input.property] ?? { property: input.property, frames: [] };
      return { ...layer, tracks: { ...layer.tracks, [input.property]: setKeyframe(track, { timeSeconds: input.timeSeconds, value: input.value }) } };
    }),
  };
}

/** 启用/关闭效果：关闭时像素回到基线。 */
export function setEffectEnabled(stack: EffectStack, input: { layerId: string; enabled: boolean }): EffectStack {
  return { layers: stack.layers.map(layer => (layer.id === input.layerId ? { ...layer, enabled: input.enabled } : layer)) };
}

/** 取样：某时刻所有启用层的属性值。 */
export function sampleEffectStack(stack: EffectStack, seconds: number) {
  const values: Record<string, number | null> = {};
  for (const layer of stack.layers) {
    if (!layer.enabled) continue;
    for (const [property, track] of Object.entries(layer.tracks)) values[property] = sampleKeyframe(track, seconds) ?? null;
  }
  return values;
}

/** 当前像素散列：关闭效果（或没有启用层）时等于基线。 */
export function effectPixelHash(stack: EffectStack, render: (values: Record<string, number | null>) => string) {
  const enabled = stack.layers.filter(layer => layer.enabled);
  if (!enabled.length) return stack.layers[0]?.baselineHash ?? "";
  return render(sampleEffectStack(stack, 0.5));
}

/** 效果栈预览：返回影响对象集合与取样点，供双栏检阅。 */
export function effectPreview(stack: EffectStack, seconds: number) {
  const enabledLayers = stack.layers.filter(layer => layer.enabled).map(layer => layer.id);
  return { values: sampleEffectStack(stack, seconds), enabledLayers, affectedLayerCount: enabledLayers.length };
}
