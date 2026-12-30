import { Router } from "express";
import { lstat, readFile } from "@easyvideogen/file";
import { createHash } from "node:crypto";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { absentFileRevision } from "@easyvideogen/node-shared/agentBridgeProtocol";
import { verifyBridgeApprovedWrite } from "@/agent/runtime/bridgeOps";
import { assertAlternativeCanvasWriteOwnership } from "@/routes/agent/alternatives/read";

const router = Router();

const identitySchema = {
  // ACT: Agent 发起的保存必须带上桥接操作身份；普通手写保存不带这些参数，保持原行为。
  opId: z.string().min(1).max(80).optional(),
  executorGeneration: z.string().regex(/^\d{1,10}$/).optional(),
  kind: z.enum(["canvas", "timeline"]).optional(),
  sessionFile: z.string().min(1).max(4096).optional(),
  // ACT: 人工保存分支画布时携带的清单归属；桥身份写不使用该字段。
  manifestPath: z.string().min(1).max(4096).optional(),
};

/** ACT: 内部记录只按“不暴露细节”的 403 拒绝，避免把 .agent 内布局当成普通文件能力暴露出去。 */
function internalRecordWriteError() {
  return Object.assign(new Error("工作区内部记录（.agent）只能由对应功能维护，不能通过文件接口修改"), { status: 403, code: "WORKSPACE_INTERNAL_RECORD" });
}

export default router.put("/", validateFields({
  directory: z.string().min(1).max(4096), path: z.string().max(4096), exclusive: z.enum(["true", "false"]).optional(),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(), encoding: z.enum(["utf-8", "utf-8-bom", "utf-16le", "utf-16be"]).optional(),
  ...identitySchema,
}, "query"), async (req, res) => {
  if (!req.is("application/octet-stream") || (req.body !== undefined && !Buffer.isBuffer(req.body))) {
    throw Object.assign(new Error("请发送文件原始内容"), { status: 400 });
  }
  const { directory: cwd, path } = await u.workspaceFile.resolveWorkspaceFile(req, req.query.directory as string, req.query.path as string, false, true);
  u.workspaceFile.protectWorkspaceRoot(cwd, path);
  const opId = req.query.opId as string | undefined;
  const generation = req.query.executorGeneration as string | undefined;
  // ACT: 公开写接口不能覆盖 .agent 内部记录；唯一例外是备选方案画布文档（.agent/alternatives/**/canvas.json），
  // 且必须带完整桥接身份，在文件锁内复核目标/代次/基线后才允许落盘。其他 .agent 路径仍一律 403。
  const internalRecord = u.workspaceFile.isInternalRecordPath(cwd, path);
  if (internalRecord) {
    if (opId || generation) {
      // 桥身份写保持原路径：必须是备选画布文档、画布 kind、账本批准且 expectedRevision 等于账本基线。
      if (!opId || !generation) throw internalRecordWriteError();
      if (!u.workspaceFile.isAlternativeCanvasDocumentPath(req.query.path as string)) throw internalRecordWriteError();
      // ACT: 内部记录只允许画布写；缺省 kind 不能当成普通写放行。
      if (req.query.kind !== "canvas") throw internalRecordWriteError();
    } else {
      // ACT: 用户从三方案打开分支画布后的普通保存（无桥身份）走受控人工授权：
      // 工作区 + 会话/清单归属 + 清单成员/自身目录精确匹配，通过后仍按普通 CAS 保存；不是给整个 .agent 开白名单。
      await assertAlternativeCanvasWriteOwnership(cwd, req.query.path as string, {
        ...(req.query.sessionFile ? { sessionFile: req.query.sessionFile as string } : {}),
        ...(req.query.manifestPath ? { manifestPath: req.query.manifestPath as string } : {}),
      });
    }
  }
  if (!!opId !== !!generation) throw Object.assign(new Error("桥接保存必须同时提供 opId 与 executorGeneration"), { status: 400, code: "AGENT_BRIDGE_IDENTITY_INCOMPLETE" });
  const release = u.workspaceFile.lockWorkspaceFiles([path]);
  let revision: string | undefined;
  try {
    // ACT: 身份校验与版本比对、写盘在同一把工作区文件锁内完成，避免接管/并发保存从中间插入。
    const approved = opId && generation
      ? await verifyBridgeApprovedWrite(cwd, req.query.path as string, {
        opId,
        executorGeneration: Number(generation),
        ...(req.query.kind ? { kind: req.query.kind as "canvas" | "timeline" } : {}),
        ...(req.query.sessionFile ? { sessionFile: req.query.sessionFile as string } : {}),
      })
      : undefined;
    const bridgeRevision = approved?.expectedRevision;
    // ACT: 桥接授权的写必须由客户端显式声明与账本一致的基线；缺 expectedRevision 不能跳过比对，
    // 否则服务端按重读基线放行后，执行端会用旧快照覆盖别的窗口刚写入的版本。非桥写保持原行为。
    if (approved) {
      if (bridgeRevision === absentFileRevision) {
        if (req.query.expectedRevision !== undefined) {
          throw Object.assign(new Error("保存基线与该桥接操作登记的版本不一致，本次写入未落盘"), { status: 409, code: "AGENT_BRIDGE_BASE_MISMATCH" });
        }
      } else if (req.query.expectedRevision !== bridgeRevision) {
        throw Object.assign(new Error("保存基线与该桥接操作登记的版本不一致，本次写入未落盘"), { status: 409, code: "AGENT_BRIDGE_BASE_MISMATCH" });
      }
    }
    const expectsAbsent = bridgeRevision === absentFileRevision;
    const expectedRevision = expectsAbsent ? undefined : bridgeRevision ?? req.query.expectedRevision as string | undefined;
    let bytes = req.body ?? Buffer.alloc(0);
    if (expectsAbsent) {
      // ACT: 下发时文件不存在：只剩并发新建冲突，不能覆盖任何已出现的同名文件。
      const exists = await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      // ACT: 新建目标已被占用属于并发新建冲突，保留 EEXIST 供“画布N 自动编号”换名重试；不能覆盖。
      if (exists) throw Object.assign(new Error("文件已被其他编辑器创建，本次写入未覆盖磁盘内容"), { status: 409, code: "EEXIST" });
    } else if (!expectedRevision && req.query.exclusive !== "true") {
      const exists = await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (exists) throw Object.assign(new Error("文件已存在，请提供预期版本后再保存"), { status: 400 });
    }
    if (expectedRevision) {
      const previous = await readFile(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw Object.assign(new Error("文件已被删除或移动，未覆盖磁盘内容"), { status: 409, code: "ESTALE" });
        throw error;
      });
      if (createHash("sha256").update(previous).digest("hex") !== expectedRevision) {
        throw Object.assign(new Error("文件已被其他编辑器修改，当前修改已保留，请重新载入磁盘版本或另存副本"), { status: 409, code: "ESTALE" });
      }
    }
    if (req.query.encoding && req.query.encoding !== "utf-8") {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (req.query.encoding === "utf-8-bom") bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
      else {
        const encoded = Buffer.from(text, "utf16le");
        if (req.query.encoding === "utf-16be") encoded.swap16();
        bytes = Buffer.concat([Buffer.from(req.query.encoding === "utf-16be" ? [0xfe, 0xff] : [0xff, 0xfe]), encoded]);
      }
    }
    await u.workspaceFile.writeWorkspaceFile(path, bytes, req.query.exclusive === "true").catch((error: NodeJS.ErrnoException) => {
      // ACT: 排他新建撞到已有文件属于并发冲突，不是服务端错误；保留 EEXIST 供新建画布等调用方识别，
      // 但状态码必须是 409，节点与画布才能进入现有冲突恢复入口，而不是静默覆盖。
      if (error.code === "EEXIST") throw Object.assign(new Error("文件已存在，排他新建未覆盖磁盘内容"), { status: 409, code: "EEXIST" });
      throw error;
    });
    revision = createHash("sha256").update(bytes).digest("hex");
  }
  finally { release(); }
  res.json(success(revision ? { revision } : undefined));
});