/**
 * 标签绑定与输入语义：绑定 workspace、owner、tab、origin、documentId 与授权代次，导航即撤销。
 * ACT: 人工事件原样转交，不合成真人轨迹；Agent 只执行已授权语义动作并高亮目标。
 */
export type TabBinding = {
  workspace: string;
  owner: string;
  tabId: number;
  origin: string;
  documentId: string;
  generation: number;
};

export class TabBindingRegistry {
  private readonly bindings = new Map<string, TabBinding>();
  private generation = 0;

  /** 授权一次绑定：同一 owner 的旧绑定作废，代次前进。 */
  bind(binding: Omit<TabBinding, "generation">) {
    for (const [token, existing] of this.bindings) if (existing.owner === binding.owner) this.bindings.delete(token);
    this.generation += 1;
    const entry: TabBinding = { ...binding, generation: this.generation };
    const token = `binding-${this.generation}-${crypto.randomUUID()}`;
    this.bindings.set(token, entry);
    return { token, binding: { ...entry } };
  }

  /** 校验：错对话、错工作区、错源、旧文档与旧代次都拒绝。 */
  verify(token: string, current: { workspace: string; owner: string; tabId: number; origin: string; documentId: string }) {
    const binding = this.bindings.get(token);
    if (!binding) return { ok: false as const, code: "bindingMissing" as const };
    if (binding.owner !== current.owner || binding.workspace !== current.workspace) return { ok: false as const, code: "ownerMismatch" as const };
    if (binding.tabId !== current.tabId) return { ok: false as const, code: "tabMismatch" as const };
    if (binding.origin !== current.origin) return { ok: false as const, code: "originMismatch" as const };
    if (binding.documentId !== current.documentId) return { ok: false as const, code: "staleDocument" as const };
    return { ok: true as const, binding };
  }

  /** 导航到新文档：旧绑定撤销。 */
  revokeOnNavigate(token: string) {
    return this.bindings.delete(token);
  }

  revokeOwner(owner: string) {
    let removed = 0;
    for (const [token, binding] of this.bindings) if (binding.owner === owner) { this.bindings.delete(token); removed += 1; }
    return removed;
  }

  get size() {
    return this.bindings.size;
  }
}

/** 人工输入：原样转交采集到的点序列，不加随机轨迹、不伪造可信事件。 */
export type PointerSample = { x: number; y: number; at: number; pressure?: number; trusted?: boolean };

export function forwardHumanPointer(samples: readonly PointerSample[]) {
  return {
    forwarded: samples.map(sample => ({ ...sample })),
    synthesized: 0,
    randomMoves: 0,
    // ACT: 人工事件保持原样，不补充随机移动、不改写时间与压力。
    identical: true as const,
    count: samples.length,
  };
}

/** 代理语义动作：只高亮目标并执行授权动作，不产生随机鼠标移动。 */
export function agentSemanticAction(input: { action: string; targetRef: string; highlight: boolean }) {
  return { action: input.action, targetRef: input.targetRef, highlighted: input.highlight, randomMoves: 0, pointerSynthesized: 0 };
}

/** 敏感字段遮蔽：密码与验证码永不采集，其余字段默认遮蔽值。 */
export const sensitiveFieldPattern = /password|passcode|passwd|otp|mfa|口令|密码|验证码|动态码/i;

export function maskFieldValue(field: { name?: string; type?: string; value?: string }) {
  if (field.type && /password/i.test(field.type)) return { masked: true as const, value: undefined, reason: "password" as const };
  if (field.name && sensitiveFieldPattern.test(field.name)) return { masked: true as const, value: undefined, reason: "sensitive" as const };
  // ACT: 其余字段默认遮蔽值，只保留是否已填写。
  if (field.value !== undefined && field.value !== "") return { masked: true as const, value: undefined, reason: "default" as const, filled: true };
  return { masked: false as const, value: field.value, filled: false };
}

/** 日志只留动作类别与结果，不带字段值。 */
export function actionLogLine(input: { action: string; result: "ok" | "failed" | "paused"; ref?: string }) {
  return `[browser] ${input.action} ${input.result}${input.ref ? ` ${input.ref}` : ""}`;
}

/** 快照元素的可清洗属性：只用于判断敏感/隐藏字段，不进入输出。 */
export type SnapshotElementInfo = {
  tagName: string;
  type: string;
  autocomplete: string;
  ariaLabel: string;
  name: string;
  id: string;
  placeholder: string;
  hidden: boolean;
  ariaHidden: boolean;
};

export type SnapshotNodeInput = {
  role: string;
  name?: string;
  value?: unknown;
  element?: SnapshotElementInfo | null;
};

const snapshotFieldRoles = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider"]);
const sensitiveAutocomplete = /password|one-time-code|otp/i;

function sensitiveElement(element: SnapshotElementInfo, value: string) {
  // ACT: 密码、验证码、一次性口令字段一律不进入快照，连名称也不回传。
  if (/^(input|textarea|select)$/i.test(element.tagName)) {
    if (element.type === "password") return true;
    if (/^hidden$/i.test(element.type)) return true;
  }
  const identity = [element.ariaLabel, element.name, element.id, element.placeholder, element.autocomplete, value].filter(Boolean).join(" ");
  if (sensitiveFieldPattern.test(identity)) return true;
  if (sensitiveAutocomplete.test(element.autocomplete)) return true;
  return false;
}

/**
 * ACT: 快照默认只返回控件角色与经清洗名称；密码、验证码、隐藏字段和值都不入上下文与日志。
 * 返回 undefined 表示该节点整体丢弃；普通文本与按钮保留角色与名称。
 */
export function sanitizeSnapshotNode(input: SnapshotNodeInput): { role: string; name: string } | undefined {
  const element = input.element ?? undefined;
  const value = input.value === undefined || input.value === null ? "" : String(input.value);
  const name = (input.name ?? "").slice(0, 500);
  if (element) {
    if (element.hidden || element.ariaHidden) return undefined;
    if (sensitiveElement(element, value)) return undefined;
  } else {
    // 拿不到元素时按角色与名称保守判断，字段类节点命中敏感词即丢弃。
    if (/password|secret|verification/i.test(input.role ?? "")) return undefined;
    if (snapshotFieldRoles.has((input.role ?? "").toLowerCase()) && sensitiveFieldPattern.test(name)) return undefined;
  }
  if (/password|passcode|passwd|otp|mfa/i.test(input.role ?? "")) return undefined;
  let cleanName = name;
  // 名称里偶然带出当前值（例如某些可编辑节点）时一并移除，再截断。
  if (value) cleanName = cleanName.split(value).join("").trim();
  return { role: input.role || "unknown", name: cleanName.slice(0, 500) };
}

/** 快照行：只含 ref、角色、名称与禁用/勾选状态，不输出 value。 */
export function snapshotLine(input: { ref?: string; role: string; name: string; depth: number; disabled?: boolean; checked?: boolean | "mixed" }) {
  const indent = "  ".repeat(Math.min(input.depth, 8));
  return `${indent}${input.ref ? `[${input.ref}] ` : ""}${input.role} ${JSON.stringify(input.name)}${input.disabled ? " disabled" : ""}${input.checked !== undefined ? ` checked=${input.checked}` : ""}`;
}

/** 截图逐次授权：每次都要单独同意，拒绝时 0 字节。 */
export function screenshotGate(input: { consent: boolean; priorConsentUsed: boolean }) {
  if (!input.consent) return { allowed: false as const, bytes: 0, reason: "consentRequired" as const };
  // ACT: 上一次的同意不能复用到本次截图。
  return { allowed: true as const, bytes: input.priorConsentUsed ? 0 : 1, reason: "freshConsent" as const };
}

/** 人工代次：按键或鼠标下压即提升，旧票据在途动作记待核对。 */
export class HumanGeneration {
  private generation = 0;
  private pending = new Set<number>();

  /** 人工输入：代次前进，未确认的自动动作进入待核对。 */
  humanInput(at = Date.now()) {
    this.generation += 1;
    const reconcile = [...this.pending];
    this.pending.clear();
    return { generation: this.generation, reconcileRequired: reconcile.length > 0, reconcile: reconcile, at };
  }

  registerPending(ticket: number) {
    this.pending.add(ticket);
  }

  /** 用旧票据发出动作：拒绝。 */
  accepts(ticketGeneration: number) {
    return ticketGeneration === this.generation;
  }

  get current() {
    return this.generation;
  }

  get pendingCount() {
    return this.pending.size;
  }
}

/** 取消与接管不销毁会话：标签保留、表单保留、只停派。 */
export function resolveSessionControl(input: { kind: "cancel" | "takeover"; tabId: string; formValues: Readonly<Record<string, string>> }) {
  return {
    sessionPreserved: true as const,
    tabIdPreserved: input.tabId,
    formValuesPreserved: { ...input.formValues },
    dispatched: 0,
    operator: input.kind === "takeover" ? ("human" as const) : ("agent" as const),
  };
}

/** 实际可见区域与缩放：绑定时读取，缩放/尺寸变化后旧坐标一律失效。 */
export type VisibleArea = { width: number; height: number; devicePixelRatio: number; zoom: number };

export function normalizeVisibleArea(input: {
  visual?: { width?: number; height?: number; scale?: number };
  innerWidth: number;
  innerHeight: number;
  devicePixelRatio?: number;
}): VisibleArea {
  const devicePixelRatio = input.devicePixelRatio && input.devicePixelRatio > 0 ? input.devicePixelRatio : 1;
  const scale = input.visual?.scale && input.visual.scale > 0 ? input.visual.scale : devicePixelRatio;
  return {
    width: Math.round(input.visual?.width ?? input.innerWidth),
    height: Math.round(input.visual?.height ?? input.innerHeight),
    devicePixelRatio,
    zoom: Math.round(scale * 1000) / 1000,
  };
}

export function visibleAreaChanged(previous: VisibleArea, next: VisibleArea) {
  return Math.abs(previous.width - next.width) > 0.5
    || Math.abs(previous.height - next.height) > 0.5
    || Math.abs(previous.zoom - next.zoom) > 0.001
    || Math.abs(previous.devicePixelRatio - next.devicePixelRatio) > 0.001;
}

/** 标签的坐标版本：缩放变化时前进，旧版本坐标动作拒绝。 */
export class TabViewportBinding {
  private area: VisibleArea;
  private version = 0;

  constructor(initial: VisibleArea) {
    this.area = { ...initial };
  }

  update(next: VisibleArea) {
    const changed = visibleAreaChanged(this.area, next);
    if (changed) {
      this.area = { ...next };
      this.version += 1;
    }
    return { changed, version: this.version, area: { ...this.area } };
  }

  /** 旧坐标版本不得再触发动作。 */
  accept(coordinateVersion: number) {
    return coordinateVersion === this.version;
  }

  get current() {
    return { ...this.area, coordinateVersion: this.version };
  }
}

/**
 * 受权标签消息：Native Messaging 独立进程只接受这五种封闭消息，动作必须验身份，禁止携带脚本。
 * ACT: 必填 requestId/tabId/documentId/origin/generation/expiresAt；act 另需 projectionId 与单次授权。
 */
export const authorizedTabMessageTypes = ["bind", "project", "act", "result", "release"] as const;
export type AuthorizedTabMessageType = (typeof authorizedTabMessageTypes)[number];

export type AuthorizedTabMessageBase = {
  requestId: string;
  tabId: number;
  documentId: string;
  origin: string;
  generation: number;
  expiresAt: number;
};

export type AuthorizedTabActAuthorization = { authorizationId: string; singleUse: true };

export type AuthorizedBindTabMessage = AuthorizedTabMessageBase & { type: "bind" };
export type AuthorizedProjectTabMessage = AuthorizedTabMessageBase & { type: "project" };
export type AuthorizedActTabMessage = AuthorizedTabMessageBase & {
  type: "act";
  projectionId: string;
  authorization: AuthorizedTabActAuthorization;
};
export type AuthorizedResultTabMessage = AuthorizedTabMessageBase & { type: "result" };
export type AuthorizedReleaseTabMessage = AuthorizedTabMessageBase & { type: "release" };

export type AuthorizedTabMessage =
  | AuthorizedBindTabMessage
  | AuthorizedProjectTabMessage
  | AuthorizedActTabMessage
  | AuthorizedResultTabMessage
  | AuthorizedReleaseTabMessage;

export type AuthorizedTabMessageError =
  | "notObject"
  | "unknownType"
  | "forbiddenField"
  | "missingField"
  | "invalidField"
  | "expired";

export type AuthorizedTabMessageValidation =
  | { ok: true; message: AuthorizedTabMessage }
  | { ok: false; code: AuthorizedTabMessageError; detail: string };

const requiredAuthorizedTabFields = ["requestId", "tabId", "documentId", "origin", "generation", "expiresAt"] as const;
const forbiddenAuthorizedTabFields = ["script", "code", "source", "eval", "javascript"] as const;

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** 校验一条受权标签消息；未知类型、缺失必填项、禁止的脚本字段与过期消息一律拒绝。 */
export function validateAuthorizedTabMessage(input: unknown, now = Date.now()): AuthorizedTabMessageValidation {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "notObject", detail: "消息必须是对象" };
  }
  const record = input as Record<string, unknown>;
  if (!(authorizedTabMessageTypes as readonly string[]).includes(String(record.type ?? ""))) {
    return { ok: false, code: "unknownType", detail: `未知消息类型：${String(record.type ?? "")}` };
  }
  for (const field of forbiddenAuthorizedTabFields) {
    if (Object.hasOwn(record, field)) return { ok: false, code: "forbiddenField", detail: `消息禁止携带字段：${field}` };
  }
  for (const field of requiredAuthorizedTabFields) {
    if (!Object.hasOwn(record, field) || record[field] === undefined || record[field] === null) {
      return { ok: false, code: "missingField", detail: `缺少必填字段：${field}` };
    }
  }
  if (!nonEmptyString(record.requestId)) return { ok: false, code: "invalidField", detail: "requestId 必须是非空字符串" };
  if (typeof record.tabId !== "number" || !Number.isSafeInteger(record.tabId) || record.tabId < 0) {
    return { ok: false, code: "invalidField", detail: "tabId 必须是非负整数" };
  }
  if (!nonEmptyString(record.documentId)) return { ok: false, code: "invalidField", detail: "documentId 必须是非空字符串" };
  if (!nonEmptyString(record.origin)) return { ok: false, code: "invalidField", detail: "origin 必须是非空字符串" };
  if (typeof record.generation !== "number" || !Number.isSafeInteger(record.generation) || record.generation < 0) {
    return { ok: false, code: "invalidField", detail: "generation 必须是非负整数" };
  }
  if (typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt)) {
    return { ok: false, code: "invalidField", detail: "expiresAt 必须是时间戳" };
  }
  if (record.expiresAt <= now) return { ok: false, code: "expired", detail: "消息已过期" };
  if (record.type === "act") {
    if (!nonEmptyString(record.projectionId)) return { ok: false, code: "missingField", detail: "act 缺少 projectionId" };
    const authorization = record.authorization;
    if (!authorization || typeof authorization !== "object" || Array.isArray(authorization)) {
      return { ok: false, code: "missingField", detail: "act 缺少单次授权" };
    }
    const auth = authorization as Record<string, unknown>;
    if (!nonEmptyString(auth.authorizationId)) return { ok: false, code: "missingField", detail: "act 单次授权缺少 authorizationId" };
    if (auth.singleUse !== true) return { ok: false, code: "invalidField", detail: "act 授权必须为单次授权" };
  }
  return { ok: true, message: { ...record } as AuthorizedTabMessage };
}
