import u from "@/utils";
import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success, error } from "@/lib/responseFormat";
import { maxSystemPromptLength } from "@/agent/runtime/prompt";
import { t } from "@/lib/i18n";
import { providerSchema } from "@/utils/ai";
import { assertSecretEndpointBinding, redactSettings, restoreRedactedSettings } from "@/utils/settingsRedaction";

const router = Router();
let saveQueue = Promise.resolve();

/** ASR（Whisper）配置：路径为空表示回退到环境变量或 PATH；providerPriority 决定多提供方回退顺序。 */
export const asrSettingsSchema = z.object({
  whisperBin: z.string().max(4096).optional(),
  whisperModel: z.string().max(4096).optional(),
  providerPriority: z.array(z.string().max(128)).max(20).optional(),
});

export default router.put("/", validateFields({ revision: z.number().int().min(0), settings: z.record(z.string(), z.json()).and(z.object({
  agentSystemPrompt: z.string().max(maxSystemPromptLength, { error: () => t`系统提示词不能超过 ${maxSystemPromptLength} 个字符` }).optional(),
  maxParallel: z.number().int().min(1).max(32).optional(),
  customProviders: z.array(providerSchema.extend({ id: z.string().min(1), label: z.string() })).optional(),
  network: u.network.networkSchema.optional(),
  desktopAutoUpdate: z.boolean().optional(),
  desktopUpdateSource: z.enum(["official", "github", "custom"]).optional(),
  desktopUpdateCustomUrl: z.string().max(2048).refine(value => !value || u.desktop.isValidUpdateUrl(value),
    "自定义更新源必须是不含账号、查询参数或锚点的 HTTP(S) 地址").optional(),
  asr: asrSettingsSchema.optional(),
  mcp: z.object({
    enabled: z.boolean().optional(), token: z.string().optional(), port: z.number().int().min(1).max(65535).optional(),
    // ACT: 管理令牌由服务端生成；页面保存时原样回传脱敏哨兵，由 restoreRedactedSettings 恢复旧值。
    managementToken: z.string().optional(),
  }).optional(),
})).refine(value => value.desktopUpdateSource !== "custom" || !!value.desktopUpdateCustomUrl, {
  path: ["desktopUpdateCustomUrl"], message: "选择自定义更新源前，请先填写有效地址",
}) }), async (req, res) => {
  // ACT: 设置写属于管理操作：独立 Server 模式必须携带页面管理凭证，不能只靠常量自定义头。
  u.mcpControl.assertManagementRequest(req);
  const { settings, revision } = req.body;
  // ACT: 系统代理读取是异步的；串行保存完整快照，避免较早的请求覆盖较晚的配置。
  const saving = saveQueue.then(async () => {
    // ACT: 乐观锁防多客户端（多页面）完整覆盖保存互相吞改：
    // revision 先行校验，冲突即拒绝，由前端重新加载；宁可拒写也不静默覆盖；自增随设置一起落盘。
    const currentRevision = u.conf.get("settingsRevision", 0);
    if (revision !== currentRevision) return { conflict: true as const };
    u.removeLegacySettings(settings);
    u.cleanNodeMenuSettings(settings);
    const previousSettings = u.conf.get("settings", {});
    // ACT: 先校验“哨兵只能跟原端点一起保存”，再做恢复。否则改地址+保留哨兵会让旧 Key/密码
    // 被填进新端点，绕开测试接口的绑定校验（模型刷新与代理应用都发生在保存之后）。
    assertSecretEndpointBinding(settings, previousSettings);
    // ACT: GET 只返回脱敏哨兵；保存时用旧值恢复，界面未改动的密钥不会因完整覆盖写回哨兵。
    const restoredSettings = restoreRedactedSettings(settings, previousSettings) as Record<string, unknown>;
    // ACT: 管理令牌只由服务端生成，保存时保持当前值，避免旧页面/省略字段的保存把管理凭证轮换掉、
    // 使当前页面 cookie 立即失效。
    const previousMcp = previousSettings.mcp;
    const restoredMcp = restoredSettings.mcp;
    if (restoredMcp && typeof restoredMcp === "object" && !Array.isArray(restoredMcp)) {
      const currentManagementToken = (previousMcp as { managementToken?: unknown } | undefined)?.managementToken;
      if (typeof currentManagementToken === "string" && currentManagementToken.length >= 32)
        (restoredMcp as Record<string, unknown>).managementToken = currentManagementToken;
    } else if (previousMcp && typeof previousMcp === "object" && !Array.isArray(previousMcp)) {
      // ACT: 保存体完全不带 mcp 字段时保留旧连接配置与令牌；否则下一次签发会生成新令牌，当前管理 cookie 立即失效。
      restoredSettings.mcp = { ...(previousMcp as Record<string, unknown>) };
    }
    const network = restoredSettings.network !== undefined || previousSettings.network !== undefined
      ? await u.network.prepareNetwork(restoredSettings.network) : undefined;
    // ACT: revision 自增与设置写入放在一起；网络准备等前置步骤失败时 revision 不动，客户端用原 revision 重试不会被误判 409。
    const persist = () => { u.conf.set("settings", restoredSettings); u.bumpSettingsRevision(); };
    if (network) u.network.configureNetwork(network, undefined, persist);
    else persist();
    let refresh = { modelRefreshErrors: [] as string[], mediaModelsRefreshed: [] as string[] };
    try {
      refresh = await u.ai.refreshProviderModelsAfterSave(previousSettings, restoredSettings);
    } catch (error) {
      refresh.modelRefreshErrors.push(error instanceof Error ? error.message : String(error));
    }
    await u.mcpRuntime.reloadMcpRuntime();
    const customProviders = u.conf.get("settings.customProviders");
    return {
      conflict: false as const,
      data: {
        nodeMenu: u.conf.get("settings.general.nodeMenu") ?? null,
        customProviders: Array.isArray(customProviders) ? redactSettings(customProviders) : undefined,
        aiModels: u.ai.listAiModels(),
        modelRefreshErrors: refresh.modelRefreshErrors,
        mediaModelsRefreshed: refresh.mediaModelsRefreshed,
        // ACT: 模型刷新等保存内旁路写入也会自增版本，响应回读实际值，不按本次 +1 推算。
        revision: u.conf.get("settingsRevision", 0),
      },
    };
  });
  saveQueue = saving.then(() => {}, () => {});
  const outcome = await saving;
  if (outcome.conflict) {
    res.status(409).json(error("设置已在其他会话保存，请重新加载后再试", null, 409));
    return;
  }
  res.json(success(outcome.data, "设置已保存"));
});
