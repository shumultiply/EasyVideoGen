import { describe, expect, test } from "bun:test";
import { homeSectionInView } from "./homeReveal";

function entry(partial: {
  isIntersecting: boolean;
  intersectionRatio: number;
  visibleHeight: number;
  sectionHeight: number;
  rootHeight: number;
}) {
  return {
    isIntersecting: partial.isIntersecting,
    intersectionRatio: partial.intersectionRatio,
    intersectionRect: { height: partial.visibleHeight },
    boundingClientRect: { height: partial.sectionHeight },
    rootBounds: { height: partial.rootHeight },
  };
}

describe("homeSectionInView", () => {
  test("创作区高于视口且铺满视口时仍显示入场内容", () => {
    expect(homeSectionInView(entry({
      isIntersecting: true,
      intersectionRatio: 490 / 3000,
      visibleHeight: 490,
      sectionHeight: 3000,
      rootHeight: 490,
    }))).toBe(true);
  });

  test("创作区尚未进入视口时保持隐藏", () => {
    expect(homeSectionInView(entry({
      isIntersecting: false,
      intersectionRatio: 0,
      visibleHeight: 0,
      sectionHeight: 3000,
      rootHeight: 490,
    }))).toBe(false);
  });
});
