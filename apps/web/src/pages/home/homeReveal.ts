type HomeRevealEntry = {
  isIntersecting: boolean;
  intersectionRatio: number;
  intersectionRect: { height: number };
  boundingClientRect: { height: number };
  rootBounds: { height: number } | null;
};

// ACT: 创作区含项目列表后会高于视口；intersectionRatio 按整段高度计算，铺满视口时仍可能低于 0.18，入场内容会一直透明。
export function homeSectionInView(entry: HomeRevealEntry) {
  if (!entry.isIntersecting) return false;
  const visibleHeight = entry.intersectionRect.height;
  const rootHeight = entry.rootBounds?.height || visibleHeight;
  const basis = Math.min(entry.boundingClientRect.height, rootHeight);
  return basis > 0 && visibleHeight / basis >= 0.18;
}
