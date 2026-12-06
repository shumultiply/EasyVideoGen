// ACT: 客户端只在启动时读取运行模式，桌面宿主通过查询参数声明。
const parameters = new URLSearchParams(window.location.search);
const desktop = parameters.get("desktop") === "1";

export const actualPlatform = {
  isDesktop: desktop,
  isWindows: /Windows/i.test(navigator.userAgent),
  isMac: navigator.platform.includes("Mac"),
} as const;

export const isDesktop = actualPlatform.isDesktop;
export const isWindows = actualPlatform.isWindows;
export const isMac = actualPlatform.isMac;
