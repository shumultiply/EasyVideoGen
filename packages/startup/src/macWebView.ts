import { dlopen } from "bun:ffi";
import { join } from "node:path";

// ACT: 与启动画面共用同一原生库；库内注册了 Objective-C 类，句柄保留到进程退出。
let nativeLibrary: ReturnType<typeof loadNativeLibrary> | undefined;

function loadNativeLibrary(assetDir: string) {
  const target = process.arch === "arm64" ? "macArm64" : "macX64";
  return dlopen(join(assetDir, target, "nativeSplash.dylib"), {
    keepWebViewsActive: { args: [], returns: "i32" },
  });
}

// 返回已关闭挂起的 WKWebView 数量；系统低于 macOS 14 时返回 -1。
export function keepMacWebViewsActive(assetDir: string) {
  return (nativeLibrary ??= loadNativeLibrary(assetDir)).symbols.keepWebViewsActive();
}
