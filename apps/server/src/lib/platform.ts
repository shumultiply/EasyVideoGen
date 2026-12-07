// ACT: 一个进程一个宿主，由启动入口声明；子进程默认是独立服务，不继承宿主权限。
let runtimeHost: "server" | "desktop" = "server";

export function setRuntimeHost(host: typeof runtimeHost) {
  runtimeHost = host;
}

// 宿主在启动过程中设置，每次调用读取，不在导入时缓存或初始化配置。
export function getRuntimePlatform() {
  const development = process.env.NODE_ENV === "dev";
  const desktop = runtimeHost === "desktop";
  const desktopSystem = process.platform === "win32" || process.platform === "darwin";
  const nativeDevelopment = desktopSystem && development;
  // local 表示本机任意工作目录能力，不代替请求授权。
  const local = desktopSystem && (development || desktop);

  return {
    os: process.platform, development, desktop, local,
    nativeDevelopment,
    browserSupported: desktop || development,
    // 此限制与 local 不等价：服务器部署仍限制 Host，但不开放任意工作目录。
    requiresLocalHost: desktop || nativeDevelopment,
  };
}
