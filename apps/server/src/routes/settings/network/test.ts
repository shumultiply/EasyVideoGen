import u from "@/utils";
import { redactedSecret } from "@/utils/settingsRedaction";
import { Router } from "express";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const router = Router();

export default router.post("/", validateFields({ network: u.network.networkSchema }), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const network = req.body.network as { mode?: unknown; protocol?: unknown; host?: unknown; port?: unknown; username?: unknown; password?: unknown };
  let target = network;
  // ACT: 只有 custom 模式真正使用代理密码；切到 none/system 时保留哨兵不应被要求重填。
  if (network.mode === "custom" && network.password === redactedSecret) {
    const saved = u.conf.get("settings", {}).network as typeof network | undefined;
    // ACT: 真实密码只能连它被保存时对应的代理。请求体的端点与保存值不完全一致时直接拒绝，
    // 然后一律使用已保存配置测试；否则伪造 host/port 就能让服务端带着真实密码去连任意端点。
    const sameEndpoint = !!saved && saved.mode === network.mode && saved.protocol === network.protocol
      && saved.host === network.host && saved.port === network.port && saved.username === network.username;
    if (!sameEndpoint) throw Object.assign(new Error("代理配置已修改，已保存的密码不能发往新端点；请重新输入密码后再测试"), { status: 400 });
    target = saved;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once("close", abort);
  try { res.json(success(await u.network.testNetwork(target, controller.signal))); }
  finally { res.off("close", abort); }
});
