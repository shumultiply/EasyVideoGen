/** 设置响应中替代密钥的哨兵；前端原样回传时由保存接口用旧值恢复。 */
export const redactedSecret = "__EASYVIDEOGEN_REDACTED__";

// ACT: 设置对象里既有 apiKey，也有供应商自定义密钥、MCP token、代理密码和搜索 Key；
// 这里按字段名统一识别，避免给每个供应商维护一份白名单。maxTokens 等非密钥数值不匹配。
function isSecretField(key: string) {
  return /^(?:apiKey|tavilyApiKey|accessKey|secretKey|privateKey|clientSecret|secret|token|accessToken|refreshToken|password|credentials?)$/i.test(key)
    || /(?:ApiKey|Secret|Token|Password)$/.test(key);
}

function secretRedacted(value: unknown) {
  return typeof value === "string" && value.length > 0 ? redactedSecret : value;
}

/** 返回脱敏副本；空字符串保留，让界面仍能区分“未配置”和“已配置”。 */
export function redactSettings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSettings);
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(source)) {
      result[key] = isSecretField(key) ? secretRedacted(item) : redactSettings(item);
    }
    return result;
  }
  return value;
}

function previousArrayItem(item: unknown, previous: unknown[]) {
  if (!item || typeof item !== "object") return undefined;
  const id = (item as { id?: unknown }).id;
  if (typeof id === "string" && id) {
    const matched = previous.find(candidate => candidate && typeof candidate === "object" && (candidate as { id?: unknown }).id === id);
    if (matched) return matched;
  }
  return undefined;
}

function restoreSecret(value: unknown, previous: unknown) {
  if (value !== redactedSecret) return value;
  return previous;
}

/** 保存前恢复被脱敏的密钥；只处理哨兵值，用户新填写的值保持不变。 */
export function restoreRedactedSettings(value: unknown, previous: unknown): unknown {
  if (Array.isArray(value)) {
    const previousArray = Array.isArray(previous) ? previous : [];
    return value.map((item, index) => restoreRedactedSettings(item, previousArrayItem(item, previousArray) ?? previousArray[index]));
  }
  if (value && typeof value === "object") {
    const previousRecord = previous && typeof previous === "object" && !Array.isArray(previous) ? previous as Record<string, unknown> : {};
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretField(key)) {
        const restored = restoreSecret(item, previousRecord[key]);
        if (restored !== undefined) result[key] = restored;
        continue;
      }
      result[key] = restoreRedactedSettings(item, previousRecord[key]);
    }
    return result;
  }
  return value;
}

function settingRecord(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * 保存前校验：脱敏哨兵只能与它被保存时的端点一起提交。
 * ACT: restoreRedactedSettings 会把旧密钥填回新配置；如果这条链不拦，改一个 apiUrl 再保存，
 * 旧 Key 就会被 providerRefresh 发往新端点，绕过 /api/providers/models 的端点校验。
 */
export function assertSecretEndpointBinding(value: unknown, previous: unknown) {
  const next = settingRecord(value);
  const previousRecord = settingRecord(previous);
  if (!next) return;
  const text = (input: unknown) => typeof input === "string" ? input.trim() : "";
  const nextProviders = Array.isArray(next.customProviders) ? next.customProviders : [];
  const previousProviders = Array.isArray(previousRecord?.customProviders) ? previousRecord.customProviders : [];
  for (const item of nextProviders) {
    const provider = settingRecord(item);
    if (!provider || provider.apiKey !== redactedSecret) continue;
    const saved = previousProviders.map(settingRecord).find(candidate => candidate && candidate.id === provider.id);
    if (!saved) throw Object.assign(new Error("新增供应商不能提交脱敏占位符，请重新填写 API Key"), { status: 400 });
    if (text(saved.apiUrl) !== text(provider.apiUrl) || text(saved.protocol) !== text(provider.protocol)) {
      const label = typeof provider.label === "string" && provider.label.trim() ? provider.label.trim() : String(provider.id ?? "");
      throw Object.assign(new Error(`供应商「${label}」的地址或协议已修改，已保存的 API Key 不能发往新端点；请重新填写 API Key`), { status: 400 });
    }
  }
  const nextNetwork = settingRecord(next.network);
  // ACT: 只有 custom 模式真正使用代理密码；切到 none/system 时不能因为保留哨兵而误要求重填。
  if (nextNetwork?.mode === "custom" && nextNetwork.password === redactedSecret) {
    const savedNetwork = settingRecord(previousRecord?.network);
    // ACT: port 是数字；text() 只处理字符串，必须显式归一化，否则只改端口会绕过绑定校验。
    const scalar = (input: unknown) => typeof input === "number" ? String(input) : text(input);
    const endpoint = (network: Record<string, unknown> | undefined) => network
      ? [network.mode, network.protocol, network.host, network.port, network.username].map(scalar).join("\u0000")
      : "";
    if (endpoint(savedNetwork) !== endpoint(nextNetwork)) {
      throw Object.assign(new Error("代理配置已修改，已保存的密码不能发往新端点；请重新输入密码后再保存"), { status: 400 });
    }
  }
}
