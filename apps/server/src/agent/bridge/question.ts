import { z } from "zod";
import type {
  AskUserCode, AskUserLevel, AskUserOption, AskUserResolution, AskUserTimeoutBehavior,
  QuestionAnswer, QuestionContext, QuestionRequest,
} from "@easyvideogen/tools-scaffold/runtime";
import type { AgentEvent } from "@/agent/runtime/types";
import { hasPendingAgentInput, isAutoAuthorizationCurrent, type AgentRunControl } from "@/agent/runtime/control";
import conf from "@/utils/conf";

type QuestionSend = (event: Extract<AgentEvent, { type: "question" | "notice" | "warning" }>) => void;

type PendingQuestion = {
  cwd: string;
  request: QuestionRequest;
  level: AskUserLevel;
  options: AskUserOption[];
  explicitRequestId?: string;
  acknowledge(): void;
  finish(result: QuestionAnswer | Error): void;
};

type QuestionRecord =
  | { status: "pending"; callId: string; fingerprint: string }
  | { status: "resolved"; callId: string; fingerprint: string; result: QuestionAnswer; resolution: AskUserResolution; autoRunId?: string; autoRevision?: number };

const pendingQuestions = new Map<string, PendingQuestion>();
// ACT: 去重只针对调用方显式提供 requestId 的场景，按「工作区 + 会话文件」隔离；
// 已解决记录有 TTL 与容量上限，避免跨会话复用授权回答或无限占用内存。
const questionRecords = new Map<string, { record: QuestionRecord; expiresAt: number }>();
const questionRecordTtlMs = 10 * 60 * 1000;
const questionRecordLimit = 500;
const defaultQuestionTimeoutMs = 10 * 60 * 1000;
const maxQuestionTimeoutMs = 30 * 60 * 1000;
// 前端在会话未激活时也会先代发 ack，这里只兜底前端彻底不在（页面关闭等）的场景，给重连留 5 分钟；回答等待仍由 answerTimeout 约束。
const questionAckTimeoutMs = 5 * 60 * 1000;

const levelTimeoutDefaults: Record<AskUserLevel, AskUserTimeoutBehavior> = {
  notice: "continue", choice: "default", confirm: "reject", blocking: "skip",
};

function normalizeOptions(options: QuestionRequest["options"]): AskUserOption[] {
  return (options ?? []).map(option => typeof option === "string" ? { value: option, label: option } : option);
}

// ACT: requestId 复用只能复合同一个问题；不同标题/选项/级别不能拿旧答案充当新授权。
function questionFingerprint(level: AskUserLevel, request: QuestionRequest, options: AskUserOption[]) {
  return JSON.stringify({
    title: request.title.trim(),
    question: request.question.trim(),
    level,
    options: options.map(option => ({ value: option.value, label: option.label, description: option.description ?? null })),
    fields: request.fields ?? null,
    defaultValue: request.defaultValue ?? null,
    // ACT: 授权语义也属于问题身份；impact/freeText/超时口径不同的 requestId 不能复用旧答案。
    impact: request.impact?.trim() ?? null,
    freeText: request.freeText ?? false,
    timeoutBehavior: request.timeoutBehavior ?? null,
    timeoutMs: request.timeoutMs ?? null,
    unattendedAllowed: request.unattendedAllowed ?? false,
  });
}

function questionMismatch(requestId: string) {
  return Object.assign(new Error(`requestId「${requestId}」已用于另一个不同的问题；请换一个 requestId 重新询问，不能复用旧答案`), { code: "ASK_USER_REQUEST_MISMATCH" });
}

function questionError(code: AskUserCode, message: string) {
  return Object.assign(new Error(message), { code });
}

function validateQuestion(request: QuestionRequest, level: AskUserLevel, options: AskUserOption[]) {
  const behavior = request.timeoutBehavior;
  if (request.options !== undefined && !options.length) {
    throw questionError("ASK_USER_INVALID_CHOICE_OPTIONS", "options 一旦传入就必须包含非空选项");
  }
  if (level === "choice" && (!options.length || options.length < 2 || options.length > 8)) {
    throw questionError("ASK_USER_INVALID_CHOICE_OPTIONS", "choice 级提问必须提供 2–8 个非空选项");
  }
  if (level === "choice" && request.fields?.length) {
    throw questionError("ASK_USER_INVALID_CHOICE_OPTIONS", "choice 级提问不能改用 fields，请提供顶层 options");
  }
  if (level === "confirm" && (request.options !== undefined || request.fields?.length)) {
    throw questionError("ASK_USER_INVALID_CONFIRM_OPTIONS", "confirm 级使用卡片自带的确认/取消，不能提供 options 或 fields");
  }
  if (level === "blocking" && !request.fields?.length && !options.length && request.freeText !== true) {
    throw questionError("ASK_USER_INVALID_OPEN_TEXT", "开放式提问必须显式设置 freeText: true；可枚举问题请使用 choice 并提供 options");
  }
  if (request.defaultValue !== undefined && level !== "choice") {
    throw questionError("ASK_USER_INVALID_DEFAULT", "defaultValue 只用于 choice 的推荐与预选");
  }
  if (level === "confirm" && behavior !== undefined && behavior !== "reject") {
    throw questionError("ASK_USER_INVALID_CONFIRM_TIMEOUT", "confirm 级提问只允许在超时后按拒绝处理");
  }
  if ((level === "notice" || level === "blocking") && behavior === "default") {
    throw questionError("ASK_USER_INVALID_TIMEOUT_BEHAVIOR", "notice 与 blocking 级不允许使用 default 超时行为");
  }
  if (level === "notice" && (request.options !== undefined || request.defaultValue !== undefined || request.timeoutMs !== undefined
    || (behavior !== undefined && behavior !== "continue"))) {
    throw questionError("ASK_USER_INVALID_NOTICE", "notice 级只广播告知，不能要求回答或设置超时行为");
  }
  if (level === "blocking" && request.defaultValue !== undefined) {
    throw questionError("ASK_USER_INVALID_DEFAULT", "blocking 级提问不允许设置默认值");
  }
  if (level === "choice" && request.defaultValue !== undefined && !options.some(option => option.value === request.defaultValue)) {
    throw questionError("ASK_USER_INVALID_DEFAULT", "choice 级的默认值必须出现在选项里");
  }
}

function resolveTimeoutMs(request: QuestionRequest) {
  if (typeof request.timeoutMs === "number" && Number.isSafeInteger(request.timeoutMs) && request.timeoutMs > 0) {
    return Math.min(request.timeoutMs, maxQuestionTimeoutMs);
  }
  const configured = conf.get("settings", {}).askUserTimeoutMs;
  return typeof configured === "number" && Number.isSafeInteger(configured) && configured > 0
    ? configured
    : defaultQuestionTimeoutMs;
}

/** 超时与界面不可用的统一取值：均标记未回答；choice 的默认项只保留在 answer 里供展示，不得当作 by=user 的授权。 */
function unresolvedAnswer(level: AskUserLevel, behavior: AskUserTimeoutBehavior, request: QuestionRequest, by: "timeout" | "unavailable"): QuestionAnswer {
  if (level === "choice" && behavior === "default" && request.defaultValue !== undefined) {
    return {
      answer: request.defaultValue,
      skipped: true,
      reason: by,
      resolution: { answered: false, value: request.defaultValue, by, level },
    };
  }
  return {
    answer: by === "unavailable" ? "当前界面无法显示提问，请改用文字追问" : "用户未在时限内回答",
    skipped: true,
    reason: by,
    resolution: { answered: false, by, level },
  };
}

/** 会话内一行系统提示，文案见提问协议。 */
function resolutionHint(level: AskUserLevel, by: "timeout" | "unavailable", request: QuestionRequest, options: AskUserOption[]): string | undefined {
  const defaultLabel = request.defaultValue === undefined
    ? undefined
    : options.find(option => option.value === request.defaultValue)?.label ?? request.defaultValue;
  if (by === "timeout") {
    if (level === "confirm") return "未在时限内确认，已按取消处理";
    if (level === "choice") return defaultLabel ? `未在时限内选择，已跳过此问题；默认项「${defaultLabel}」仅作预选，不视为你的回答` : "未在时限内选择，已跳过此问题";
    return "未在时限内回答，已跳过此问题";
  }
  if (level === "confirm") return "界面不可用，无法显示确认提问，已按取消处理";
  if (level === "choice") return defaultLabel ? `界面不可用，无法显示提问，已跳过此问题；默认项「${defaultLabel}」仅作预选，不视为你的回答` : "界面不可用，无法显示提问，已跳过此问题";
  return "界面不可用，无法显示提问，已跳过此问题";
}

// ACT: sessionKey 允许传 getter：主接口在写响应头前后才拿到 sessionFile，不能提前固化。
function questionScope(cwd: string, sessionKey?: string | (() => string | undefined)) {
  const key = typeof sessionKey === "function" ? sessionKey() : sessionKey;
  return `${cwd}\u0000${key ?? ""}`;
}

function pruneQuestionRecords(now: number) {
  // ACT: TTL 与容量只淘汰已解决记录；等待中的提问可能超过 10 分钟（最长 30 分钟），
  // 不能被清掉后再次发卡或串用新答案。
  for (const [key, entry] of questionRecords) {
    if (entry.record.status === "resolved" && entry.expiresAt <= now) questionRecords.delete(key);
  }
  if (questionRecords.size <= questionRecordLimit) return;
  for (const [key, entry] of questionRecords) {
    if (entry.record.status !== "resolved") continue;
    questionRecords.delete(key);
    if (questionRecords.size <= questionRecordLimit) return;
  }
}

function readQuestionRecord(scope: string, requestId: string, control?: AgentRunControl) {
  const key = `${scope}\u0000${requestId}`;
  const entry = questionRecords.get(key);
  if (!entry) return undefined;
  if (entry.record.status === "resolved" && entry.expiresAt <= Date.now()) {
    questionRecords.delete(key);
    return undefined;
  }
  // ACT: auto 记录必须与产生它的 run 和控制代次一致；关闭后再开启、或普通 run 都不得复用旧自动授权。
  if (entry.record.status === "resolved" && entry.record.resolution.by === "auto"
    && !isAutoAuthorizationCurrent(control, { unattendedRunId: entry.record.autoRunId, unattendedControlRevision: entry.record.autoRevision })) {
    questionRecords.delete(key);
    return undefined;
  }
  return entry.record;
}

function recordQuestion(scope: string, requestId: string, record: QuestionRecord) {
  const now = Date.now();
  pruneQuestionRecords(now);
  const key = `${scope}\u0000${requestId}`;
  questionRecords.delete(key);
  questionRecords.set(key, { record, expiresAt: record.status === "pending" ? Number.POSITIVE_INFINITY : now + questionRecordTtlMs });
}

// ACT: 原提问结算只能落到仍属于同一个 callId 的 pending 记录上；新请求已接管同一 requestId 时不得覆盖。
function resolveQuestionRecord(scope: string, requestId: string, callId: string, resolved: QuestionRecord) {
  const current = questionRecords.get(`${scope}\u0000${requestId}`)?.record;
  if (current?.status !== "pending" || current.callId !== callId) return false;
  recordQuestion(scope, requestId, resolved);
  return true;
}

export function createQuestionContext(cwd: string, send: QuestionSend, sessionKey?: string | (() => string | undefined), options?: { control?: AgentRunControl }) {
  // ACT: sessionKey 可能是 getter，必须在每次去重时取值，不能在创建上下文时固化。
  const scope = () => questionScope(cwd, sessionKey);
  const activeQuestions = new Set<string>();
  let control = options?.control;
  let unattendedIncompleteReason: string | undefined;
  let autoScopeCleared = false;
  let disposed = false;
  // ACT: auto 选择记录挂在共享 control 上，父 Agent 自动选择后子 Agent 仍能识别，不会当成用户显式比例。
  const rememberAutoChoice = (...values: string[]) => {
    if (!control) return;
    control.autoChoiceValues ??= new Map();
    const revision = control.controlRevision;
    for (const raw of values) {
      const value = raw.trim();
      if (!value) continue;
      control.autoChoiceValues.set(value, revision);
      for (const match of value.matchAll(/\d{1,4}:\d{1,4}/g)) control.autoChoiceValues.set(match[0], revision);
    }
  };
  const context: QuestionContext = {
    // ACT: 每次读取实时控制状态；run 启动后由 run 绑定，之后用户可在运行中关闭无人值守。
    get unattended() { return control?.unattended === true; },
    // ACT: 与预算共用同一判定；user 回答不受 auto 撤销逻辑影响。
    isAutoAnswerCurrent(resolution) {
      return resolution.by !== "auto" || isAutoAuthorizationCurrent(control, resolution);
    },
    isAutoChoiceValue(value) {
      const revision = control?.autoChoiceValues?.get(value.trim());
      return revision !== undefined && control?.unattended === true && revision === control.controlRevision;
    },
    setRunControl(next) { control = next as AgentRunControl | undefined; },
    hasPendingInput() { return hasPendingAgentInput(control); },
    async ask(toolCallId, request, signal) {
      if (disposed) throw new Error("提问所属对话已结束");
      signal?.throwIfAborted();
      const level = request.level ?? "blocking";
      const options = normalizeOptions(request.options);
      validateQuestion(request, level, options);
      const explicitRequestId = typeof request.requestId === "string" && request.requestId.trim() ? request.requestId.trim() : undefined;
      const requestId = explicitRequestId ?? crypto.randomUUID();
      // ACT: 自动回答只属于产生它的那次 run；任何新上下文第一次提问前都清掉同会话旧 auto 记录，
// 普通 run 也不能复用上一次无人值守的自动授权。
      if (!autoScopeCleared) {
        autoScopeCleared = true;
        const prefix = `${scope()}\u0000`;
        for (const [key, entry] of questionRecords) {
          if (key.startsWith(prefix) && entry.record.status === "resolved" && entry.record.resolution.by === "auto") questionRecords.delete(key);
        }
      }
      // notice 仍走同一入口：只广播告知事件并立即返回，不生成提问卡、不占用回合。
      if (level === "notice") {
        try { send({ type: "notice", requestId, message: request.question }); }
        catch (error) { throw error instanceof Error ? error : new Error("发送通知失败"); }
        return { answer: "", skipped: false, resolution: { answered: false, by: "notice", level: "notice" } };
      }
      const fingerprint = questionFingerprint(level, request, options);
      if (explicitRequestId) {
        const record = readQuestionRecord(scope(), explicitRequestId, control);
        if (record && record.fingerprint !== fingerprint) throw questionMismatch(explicitRequestId);
        if (record?.status === "resolved") {
          if (record.resolution.by === "auto" && record.resolution.answered === false) unattendedIncompleteReason ??= record.result.answer;
          return { ...record.result, code: "ASK_USER_ALREADY_RESOLVED", resolution: record.resolution };
        }
        if (record?.status === "pending") {
          return { answer: "同一提问正在等待回答", skipped: true, code: "ASK_USER_ALREADY_PENDING" };
        }
      }
      if (control?.unattended === true) {
        // ACT: auto 只由服务端无人值守模式产生；choice 只认合法 defaultValue，confirm 只认服务端显式标记的常规确认。
        // 没有可靠答案时明确记为未完成，不取第一项、不解析文案、也不伪造用户回答。
        // 回答同时绑定 run 与控制代次，消费方用 isAutoAnswerCurrent 复核后才能用于合同或付费提交。
        const autoAuthorization = { unattendedRunId: control.runId, unattendedControlRevision: control.controlRevision };
        const choice = level === "choice" && request.defaultValue !== undefined
          ? options.find(option => option.value === request.defaultValue) : undefined;
        let result: QuestionAnswer;
        if (choice) {
          // ACT: 只记录实际选中的选项；未选中的选项说明不算 auto 选择，避免误伤同值显式比例。
          rememberAutoChoice(choice.value, choice.label);
          result = {
            answer: choice.label,
            resolution: { answered: true, value: choice.value, by: "auto", level: "choice", ...autoAuthorization },
          };
        } else if (level === "confirm" && request.unattendedAllowed === true) {
          result = {
            answer: "无人值守已自动确认",
            confirmed: true,
            resolution: { answered: true, value: "confirm", by: "auto", level: "confirm", ...autoAuthorization },
          };
        } else {
          unattendedIncompleteReason ??= level === "confirm"
            ? `无人值守未完成：需要用户确认「${request.title}」，该确认没有自动授权范围。`
            : `无人值守未完成：需要用户${request.freeText ? "补充信息" : "作出选择"}「${request.title}」，没有可靠的默认值。`;
          result = {
            answer: unattendedIncompleteReason,
            skipped: true,
            reason: "unattended",
            resolution: { answered: false, by: "auto", level, ...autoAuthorization },
          };
        }
        if (explicitRequestId && result.resolution) {
          recordQuestion(scope(), explicitRequestId, {
            status: "resolved", callId: crypto.randomUUID(), fingerprint, result, resolution: result.resolution,
            autoRunId: control.runId, autoRevision: control.controlRevision,
          });
        }
        // ACT: 自动成功由提问卡展示“自动选择/自动确认”；只有未完成需要单独的可读警告。
        if (result.skipped) {
          try { send({ type: "warning", message: result.answer, blockId: `unattended:${requestId}` }); }
          catch { /* 连接断开不影响本次结算 */ }
        }
        return result;
      }
      const callId = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        let ackTimeout: ReturnType<typeof setTimeout> | undefined;
        let answerTimeout: ReturnType<typeof setTimeout> | undefined;
        const finish = (result: QuestionAnswer | Error) => {
          if (!pendingQuestions.delete(callId)) return;
          clearTimeout(ackTimeout);
          clearTimeout(answerTimeout);
          activeQuestions.delete(callId);
          signal?.removeEventListener("abort", abort);
          if (explicitRequestId) {
            if (result instanceof Error) {
              const current = questionRecords.get(`${scope()}\u0000${explicitRequestId}`)?.record;
              if (current?.status === "pending" && current.callId === callId) questionRecords.delete(`${scope()}\u0000${explicitRequestId}`);
            } else {
              const current = questionRecords.get(`${scope()}\u0000${explicitRequestId}`)?.record;
              if (current?.status === "pending" && current.callId === callId) {
                resolveQuestionRecord(scope(), explicitRequestId, callId, {
                  status: "resolved", callId, fingerprint: current.fingerprint, result,
                  resolution: result.resolution ?? { answered: !result.skipped, by: "user", level },
                });
              }
            }
          }
          if (result instanceof Error) reject(result);
          else resolve(result);
        };
        const abort = () => finish(signal?.reason instanceof Error ? signal.reason : new Error("提问已取消"));
        const settleUnresolved = (by: "timeout" | "unavailable") => {
          const hint = resolutionHint(level, by, request, options);
          if (hint) {
            try { send({ type: "warning", message: hint, blockId: callId }); } catch { /* 连接断开不影响本次结算 */ }
          }
          finish(unresolvedAnswer(level, request.timeoutBehavior ?? levelTimeoutDefaults[level], request, by));
        };
        pendingQuestions.set(callId, {
          cwd, request, level, options, explicitRequestId, finish,
          acknowledge() { clearTimeout(ackTimeout); },
        });
        activeQuestions.add(callId);
        if (explicitRequestId) recordQuestion(scope(), explicitRequestId, { status: "pending", callId, fingerprint });
        signal?.addEventListener("abort", abort, { once: true });
        ackTimeout = setTimeout(() => settleUnresolved("unavailable"), questionAckTimeoutMs);
        const timeoutMs = resolveTimeoutMs(request);
        answerTimeout = setTimeout(() => settleUnresolved("timeout"), timeoutMs);
        try {
          send({
            ...request, type: "question", toolCallId, callId, level, requestId, options, timeoutMs,
            deadline: new Date(Date.now() + timeoutMs).toISOString(),
          });
        }
        catch (error) { finish(error instanceof Error ? error : new Error("发送提问失败")); }
      });
    },
  };
  return {
    context,
    unattendedIncomplete: () => unattendedIncompleteReason,
    dispose() {
      disposed = true;
      for (const callId of activeQuestions) pendingQuestions.get(callId)?.finish(new Error("提问所属对话已结束"));
    },
  };
}

export function acknowledgeQuestion(cwd: string, callId: string) {
  const pending = pendingQuestions.get(callId);
  if (!pending || pending.cwd !== cwd) throw Object.assign(new Error("提问不存在或已结束"), { status: 404 });
  pending.acknowledge();
}

// ACT: 续流回放前确认提问仍在等待回答；已结束的提问重放会重复显示已失效的卡片。
export function isPendingQuestion(callId: string) {
  return pendingQuestions.has(callId);
}

export function answerQuestion(cwd: string, callId: string, response: { answer?: string; values?: unknown; cancelled?: boolean; skipped?: boolean; confirmed?: boolean; supplement?: string }) {
  const pending = pendingQuestions.get(callId);
  if (!pending || pending.cwd !== cwd) throw Object.assign(new Error("提问不存在或已结束"), { status: 404 });
  const supplement = typeof response.supplement === "string" ? response.supplement.trim() : "";
  if (supplement) {
    // ACT: 补充修改意见只用于开启了 freeText 的 confirm 卡（当前为最终 Prompt 确认），且不得与任何回答字段混用。
    if (pending.level !== "confirm" || pending.request.freeText !== true) throw Object.assign(new Error("当前提问不支持补充修改意见"), { status: 400 });
    if (response.confirmed !== undefined || response.cancelled || response.skipped
      || response.answer !== undefined || response.values !== undefined) {
      throw Object.assign(new Error("补充修改意见需要单独提交，不能和确认、取消、回答或表单值同时提交"), { status: 400 });
    }
    // ACT: 补充不是授权：confirmed=false、skipped=true；模型必须修改后再重新发起确认。
    const result: QuestionAnswer = {
      answer: `用户要求先按以下意见修改最终 Prompt，再重新确认；本次不会按旧 Prompt 生成：\n${supplement}`,
      supplement,
      confirmed: false,
      skipped: true,
      resolution: { answered: false, value: "supplement", by: "user", level: "confirm" },
    };
    pending.finish(result);
    return result;
  }
  if (response.cancelled) {
    // ACT: 主动取消只结束当前提问并返回「未回答」，让模型继续整轮；整轮停止只由 /api/agent/stop 显式触发。
    const result: QuestionAnswer = {
      answer: "用户取消了本次提问", skipped: true, reason: "cancelled",
      ...(pending.level === "confirm" ? { confirmed: false } : {}),
      resolution: { answered: false, by: "user", level: pending.level },
    };
    pending.finish(result);
    return result;
  }
  if (response.skipped) {
    const result: QuestionAnswer = {
      answer: "用户跳过了本次提问", skipped: true,
      ...(pending.level === "confirm" ? { confirmed: false } : {}),
      resolution: { answered: false, by: "user", level: pending.level },
    };
    pending.finish(result);
    return result;
  }
  if (pending.level === "confirm") {
    if (typeof response.confirmed !== "boolean") throw Object.assign(new Error("请选择确认或取消"), { status: 400 });
    // ACT: 授权只认结构化 confirmed；取消仍算用户看过并作出选择，但 answered=false，不能放行。
    const result: QuestionAnswer = response.confirmed
      ? { answer: "确认", confirmed: true, resolution: { answered: true, value: "confirm", by: "user", level: "confirm" } }
      : { answer: "取消", confirmed: false, skipped: true, resolution: { answered: false, value: "cancel", by: "user", level: "confirm" } };
    pending.finish(result);
    return result;
  }
  const fields = pending.request.fields;
  let result: QuestionAnswer;
  if (fields?.length) {
    const shape = Object.fromEntries(fields.map(field => {
      let schema: z.ZodType = z.string().trim().max(8000);
      if (field.type === "inputNumber") schema = z.number();
      else if (field.type === "switch") schema = z.boolean();
      else if (["radio", "select"].includes(field.type)) schema = z.enum(field.options!);
      else if (field.type === "checkbox") schema = z.array(z.enum(field.options!)).max(field.options!.length)
        .refine(value => new Set(value).size === value.length, "选项不能重复");
      if (field.required) schema = schema.refine(value => value !== "" && (!Array.isArray(value) || value.length > 0), `${field.title}不能为空`);
      else schema = z.preprocess(value => value === "" || value === null ? undefined : value, schema.optional());
      return [field.field, schema];
    }));
    const parsed = z.strictObject(shape).safeParse(response.values);
    if (!parsed.success) throw Object.assign(new Error("请按要求填写表单"), { status: 400 });
    const values = parsed.data as NonNullable<QuestionAnswer["values"]>;
    const answer = fields.filter(field => values[field.field] !== undefined).map(field => {
      const value = values[field.field];
      return `${field.title}：${Array.isArray(value) ? value.join("、") : typeof value === "boolean" ? value ? "是" : "否" : value}`;
    }).join("\n");
    result = { answer: answer || "未填写可选项", values, resolution: { answered: true, by: "user", level: pending.level } };
  } else {
    const parsed = z.string().trim().min(1).max(8000).safeParse(response.answer);
    if (!parsed.success) throw Object.assign(new Error("请输入回答"), { status: 400 });
    result = { answer: parsed.data, resolution: { answered: true, value: parsed.data, by: "user", level: pending.level } };
  }
  pending.finish(result);
  return result;
}
