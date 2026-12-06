import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { redactedSecret } from "@/utils/settingsRedaction";

const router = Router();

export default router.post("/", validateFields({
  apiUrl: z.url().refine(value => {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  }, "请填写不含查询参数的 HTTP API 基础地址"),
  protocol: z.enum(["openai-completions", "openai-responses", "anthropic-messages"]),
  apiKey: z.string().max(8192),
  // ACT: 设置接口返回的是脱敏哨兵；带 id 才能回查真实 Key，不能把哨兵当凭据发给供应商。
  id: z.string().max(256).optional(),
}), async (req, res) => {
  const { apiKey, id } = req.body as { apiUrl: string; protocol: string; apiKey: string; id?: string };
  let { apiUrl, protocol } = req.body as { apiUrl: string; protocol: "openai-completions" | "openai-responses" | "anthropic-messages" };
  let resolvedKey = apiKey;
  if (apiKey === redactedSecret) {
    const providers = u.conf.get("settings", {}).customProviders;
    const saved = Array.isArray(providers) && id
      ? providers.find(item => item && typeof item === "object" && (item as { id?: unknown }).id === id)
      : undefined;
    const savedKey = typeof (saved as { apiKey?: unknown } | undefined)?.apiKey === "string" ? (saved as { apiKey: string }).apiKey : "";
    if (!savedKey) throw Object.assign(new Error("已保存的 API Key 不可用，请重新填写后再获取模型"), { status: 400 });
    // ACT: 真实密钥只能发往它被保存时对应的端点。请求体的 apiUrl/protocol 与保存值必须完全一致，
    // 然后一律使用保存值发请求；否则拿到 id 就能把已保存密钥发到任意伪造地址。
    const savedApiUrl = (saved as { apiUrl?: unknown }).apiUrl;
    const savedProtocol = (saved as { protocol?: unknown }).protocol;
    if (savedApiUrl !== apiUrl || savedProtocol !== protocol) {
      throw Object.assign(new Error("供应商地址或协议已变更，已保存的 API Key 不能发往新端点；请重新填写 API Key 后再获取模型"), { status: 400 });
    }
    resolvedKey = savedKey;
    apiUrl = savedApiUrl as string;
    protocol = savedProtocol as typeof protocol;
  }
  res.json(success(await u.ai.fetchProviderModels({ apiUrl, protocol, apiKey: resolvedKey })));
});
