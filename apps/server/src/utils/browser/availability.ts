/**
 * 浏览器上下文可用性：只有桌面或开发环境才提供本机浏览器上下文。
 * ACT: 远程服务器没有用户桌面标签，未绑定设备时只能人工完成并附结果，服务端不开放远程调试端口。
 */
export type BrowserAvailability =
  | { available: true; binding: "localExtension"; remoteDebugPort: 0 }
  | { available: false; mode: "manualOnly"; reason: "noLocalDevice" | "remoteServer"; remoteDebugPort: 0; processLaunches: 0 };

export type BrowserPlatform = { desktop: boolean; development: boolean; browserSupported: boolean };

export type BrowserAccessInput = {
  platform: BrowserPlatform;
  /** 用户显式选择的模式；省略按真实标签模式判定。 */
  mode?: "activeTab" | "isolated";
  /** 扩展安装记录或环境变量里的扩展 ID：只说明安装过，不代表当前用户已配对。 */
  installedExtensionId?: string;
  /** 本机原生宿主登记的已授权会话。 */
  authorizedSessions?: readonly { extensionId?: string; tabId?: string }[];
};

export type BrowserAccess =
  | { ready: true; mode: "activeTab"; binding: "localExtension"; processLaunches: 0; remoteDebugPort: 0 }
  | { ready: true; mode: "isolated"; binding: "isolatedContext"; processLaunches: 0; remoteDebugPort: 0 }
  | { ready: false; mode: "manualOnly"; reason: "remoteServer" | "noLocalDevice" | "pairingRequired" | "isolatedNotChosen"; processLaunches: 0; remoteDebugPort: 0 };

/** 安装过扩展不等于与当前用户配对：必须存在来源一致且带有效标签的本机已授权会话。 */
export function resolveInstalledExtensionBinding(input: {
  installedExtensionId?: string;
  authorizedSessions?: readonly { extensionId?: string; tabId?: string }[];
}) {
  const expectedExtensionId = input.installedExtensionId?.trim();
  return (input.authorizedSessions ?? []).some(session => {
    const extensionId = session.extensionId?.trim();
    const tabId = session.tabId?.trim();
    // ACT: 缺安装 ID、缺标签或已指定安装 ID 时来源不一致，都不算完成配对。
    if (!extensionId || !tabId) return false;
    return expectedExtensionId ? extensionId === expectedExtensionId : true;
  });
}

/** 按请求模式返回可用性：真实标签需本机已授权会话，隔离需桌面显式选择，远端一律不可用。 */
export function resolveBrowserAccess(input: BrowserAccessInput): BrowserAccess {
  const { platform } = input;
  if (!platform.browserSupported) return { ready: false, mode: "manualOnly", reason: "remoteServer", processLaunches: 0, remoteDebugPort: 0 };
  if (input.mode === "isolated") return { ready: true, mode: "isolated", binding: "isolatedContext", processLaunches: 0, remoteDebugPort: 0 };
  const paired = resolveInstalledExtensionBinding({ installedExtensionId: input.installedExtensionId, authorizedSessions: input.authorizedSessions });
  if (!paired) {
    return {
      ready: false,
      mode: "manualOnly",
      // 装过扩展但没配对 → 待人工配对；完全没有本机扩展 → 人工完成。
      reason: input.installedExtensionId ? "pairingRequired" : "noLocalDevice",
      processLaunches: 0,
      remoteDebugPort: 0,
    };
  }
  return { ready: true, mode: "activeTab", binding: "localExtension", processLaunches: 0, remoteDebugPort: 0 };
}

export function resolveBrowserAvailability(input: { platform: BrowserPlatform; hasLocalExtensionBinding?: boolean }): BrowserAvailability {
  if (!input.platform.browserSupported) {
    return { available: false, mode: "manualOnly", reason: "remoteServer", remoteDebugPort: 0, processLaunches: 0 };
  }
  if (!input.hasLocalExtensionBinding) {
    // ACT: 未绑定本机扩展时退化为人工完成，不启动浏览器进程、不开调试端口。
    return { available: false, mode: "manualOnly", reason: "noLocalDevice", remoteDebugPort: 0, processLaunches: 0 };
  }
  return { available: true, binding: "localExtension", remoteDebugPort: 0 };
}
