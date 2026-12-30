// 采集入口只在用户点击 action 时触发：先取当前标签身份并请求 bind，握手成功后才采集脱敏正文。
// ACT: 不申请全站 host_permissions，不读 cookies；点击只同意选择标签，正文与查询值不进首个业务包。

const hostName = "com.easyvideogen.browser";
const pendingBindings = new Map();
let boundGrant = null;
let grantExpiryTimer = null;
/** 每次点击扩展重新授权都前进代次；旧代次令牌不能跨导航/重连继续使用。 */
let grantSequence = 0;
/** 未使用的单次许可（截图/输入票据）；导航、关闭、撤权、断开立即清空。 */
const unusedPermissions = new Set();
const clearUnusedPermissions = () => { unusedPermissions.clear(); };
const issuePermission = id => { unusedPermissions.add(id); return id; };
const consumePermission = id => unusedPermissions.delete(id);
/** 等待宿主回答的验票请求；撤权/断开时全部按失败结算。 */
const pendingVerifications = new Map();
const verifyTimeoutMs = 8000;
const clearExpiryTimer = () => {
  if (grantExpiryTimer !== null) { clearTimeout(grantExpiryTimer); grantExpiryTimer = null; }
};
const failPendingVerifications = code => {
  for (const [requestId, pending] of pendingVerifications) {
    clearTimeout(pending.timer);
    pending.resolve({ ok: false, code });
    pendingVerifications.delete(requestId);
  }
};
/** 扩展自己报告的撤销/导航：通知宿主释放旧绑定；旧令牌立即作废。 */
const notifyHostRelease = (port, grant, reason) => {
  if (!grant || !grant.token) return;
  try { port.postMessage({ type: "release", requestId: "revoke-" + crypto.randomUUID(), token: grant.token, reason }); }
  catch { /* 端口已断开时忽略，崩溃恢复由宿主断开处理。 */ }
};
const invalidateGrant = (port, grant, reason) => {
  if (grant && boundGrant && boundGrant.requestId === grant.requestId) boundGrant = null;
  clearExpiryTimer();
  clearUnusedPermissions();
  failPendingVerifications("grantRequired");
  notifyHostRelease(port, grant, reason);
};
const readCurrentIdentity = async grant => {
  try {
    const [identityResult] = await chrome.scripting.executeScript({ target: { tabId: grant.tabId }, func: collectDocumentIdentity });
    const identity = identityResult && identityResult.result;
    return identity && typeof identity.origin === "string" && typeof identity.documentId === "string" ? identity : undefined;
  } catch { return undefined; }
};
const grantStillCurrent = async grant => {
  if (!grant || typeof grant.expiresAt !== "number" || grant.expiresAt <= Date.now()) return false;
  const identity = await readCurrentIdentity(grant);
  return Boolean(identity && identity.origin === grant.origin && identity.documentId === grant.documentId);
};
/**
 * 向宿主兑换单次授权/截图票据：本页/调用者自报的 authorizationId 不构成许可，
 * 必须由宿主（服务端租约签发方）确认并消费一次后才放行。
 */
const verifyWithHost = (grant, request) => new Promise(resolve => {
  if (!grant || !grant.port || !grant.token) { resolve({ ok: false, code: "grantRequired" }); return; }
  const requestId = "verify-" + crypto.randomUUID();
  const timer = setTimeout(() => {
    pendingVerifications.delete(requestId);
    resolve({ ok: false, code: "authorizationUnverified" });
  }, verifyTimeoutMs);
  pendingVerifications.set(requestId, { resolve, timer });
  try {
    grant.port.postMessage({
      type: "verifyAuthorization",
      requestId,
      kind: request.kind,
      ticketId: request.ticketId,
      token: grant.token,
      tabId: grant.tabId,
      origin: grant.origin,
      documentId: grant.documentId,
      generation: grant.generation,
      ...(request.commandRequestId ? { commandRequestId: request.commandRequestId } : {}),
      ...(request.action ? { action: request.action } : {}),
      ...(request.ref ? { ref: request.ref } : {}),
      ...(request.projectionId ? { projectionId: request.projectionId } : {}),
    });
  } catch {
    clearTimeout(timer);
    pendingVerifications.delete(requestId);
    resolve({ ok: false, code: "grantRequired" });
  }
});

// ---------------------------------------------------------------------------
// 单次截图：票据一次性消费、采集前后核对活动标签、按 48KiB 载荷顺序分片
// ---------------------------------------------------------------------------
const screenshotMaxBytes = 8 * 1024 * 1024;
const screenshotChunkPayloadBytes = 48 * 1024;
const consumedScreenshotTickets = new Set();
const bytesToBase64 = bytes => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
};
const base64ToBytes = value => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
};
const sha256HexBytes = async bytes => {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
};
const inspectScreenshotSensitivity = () => {
  const text = [document.title || "", location.href || ""].join(" ");
  if (/(login|signin|sign-in|checkout|payment|pay|bank|captcha|challenge|verify|登录|支付|付款|验证码|银行|人机验证)/i.test(text)) return true;
  if (document.querySelector('input[type="password"], [data-sensitive], input[autocomplete*="cc-"], input[autocomplete="one-time-code"]')) return true;
  return false;
};
/** 采集前/后都核对活动标签：切到后台标签、换文档或隐藏页面都不截图。 */
const screenshotTargetProblem = async grant => {
  try {
    if (chrome.tabs && typeof chrome.tabs.query === "function") {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const active = Array.isArray(tabs) ? tabs[0] : undefined;
      if (!active || active.id !== grant.tabId) return "inactiveTab";
    }
    const identity = await readCurrentIdentity(grant);
    if (!identity || identity.origin !== grant.origin || identity.documentId !== grant.documentId) return "documentChanged";
    const [visibility] = await chrome.scripting.executeScript({ target: { tabId: grant.tabId }, func: () => (typeof document !== "undefined" ? document.visibilityState : "visible") });
    if (!visibility || visibility.result !== "visible") return "inactiveTab";
    return undefined;
  } catch {
    return "documentChanged";
  }
};

const collectDocumentIdentity = () => {
  const scope = globalThis;
  if (!scope.__easyvideogenDocument || !scope.__easyvideogenDocument.documentId || !scope.__easyvideogenDocument.refs) {
    const random = scope.crypto && typeof scope.crypto.randomUUID === "function"
      ? scope.crypto.randomUUID()
      : "doc-" + Date.now() + "-" + Math.random().toString(36).slice(2);
    scope.__easyvideogenDocument = { documentId: random, refs: new Map() };
  }
  return { origin: location.origin, documentId: scope.__easyvideogenDocument.documentId };
};

// 只读投影：在当前文档的隔离世界保存每文档元素表，ref 只在本文档内有效。
// 注意：本函数经 chrome.scripting.executeScript 注入页面执行，只能在函数体内自带全部辅助逻辑，不引用 worker 作用域变量。
const readonlyProjection = () => {
  const scope = globalThis;
  if (!scope.__easyvideogenDocument || !scope.__easyvideogenDocument.refs) {
    const random = scope.crypto && typeof scope.crypto.randomUUID === "function"
      ? scope.crypto.randomUUID()
      : "doc-" + Date.now() + "-" + Math.random().toString(36).slice(2);
    scope.__easyvideogenDocument = { documentId: random, refs: new Map() };
  }
  const doc = scope.__easyvideogenDocument;
  const fieldSensitivity = element => {
    const type = (element.getAttribute("type") || "").toLowerCase();
    if (type === "password") return "password";
    if (element.getAttribute("data-sensitive") !== null) return "sensitive";
    const autocomplete = (element.getAttribute("autocomplete") || "").toLowerCase();
    if (/(one-time-code|otp)/.test(autocomplete)) return "otp";
    if (/cc-/.test(autocomplete)) return "card";
    const label = [element.getAttribute("aria-label") || "", element.getAttribute("name") || "", element.getAttribute("placeholder") || "", element.textContent || ""].join(" ");
    if (/(验证码|动态码|一次性|otp)/i.test(label)) return "otp";
    if (/(卡号|银行卡|信用卡|安全码|cvv|cvc)/i.test(label)) return "card";
    if (/(口令|密码|password)/i.test(label)) return "password";
    return null;
  };
  // 每轮投影生成新的 projectionId 并清空旧元素表；旧 ref 即使同号也不再指向当前元素。
  doc.projectionCounter = (doc.projectionCounter || 0) + 1;
  doc.projectionId = "proj-" + doc.projectionCounter;
  doc.refs = new Map();
  const refs = [];
  const controls = [];
  document.querySelectorAll("button, a[href], input, textarea, select, [role=button]").forEach(candidate => {
    const style = getComputedStyle(candidate);
    if (style.visibility === "hidden" || style.display === "none") return;
    const type = (candidate.getAttribute("type") || "").toLowerCase();
    if (type === "hidden") return;
    controls.push(candidate);
  });
  controls.forEach((element, position) => {
    const index = position + 1;
    const ref = "ref-" + index;
    doc.refs.set(ref, { element, index, projectionId: doc.projectionId });
    const sensitivity = fieldSensitivity(element);
    const name = (element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 80);
    // ACT: 敏感控件仍进入投影以便定位并拒绝输入，但不投影名称与值。
    refs.push({ ref, role: element.getAttribute("role") || element.tagName.toLowerCase(), name: sensitivity ? "" : name, ...(sensitivity ? { sensitive: true } : {}) });
  });
  return { documentId: doc.documentId, projectionId: doc.projectionId, controls: refs };
};

// 单次动作只接受本文档、当前投影里仍然在 DOM 里的 ref；登录、支付、发布只定位并暂停等本人操作。
// 同样经 executeScript 注入页面执行，辅助判断函数在函数体内自带。
const runSingleAction = input => {
  const scope = globalThis;
  const doc = scope.__easyvideogenDocument;
  if (!doc || !doc.refs || !doc.projectionId || !input || typeof input.ref !== "string") return { status: "missing" };
  // ACT: 旧 ref/projectionId 不可省略；缺任一身份字段都按未投影拒绝，不再保留旧面板直连的免投影路径。
  if (typeof input.documentId !== "string" || !input.documentId || typeof input.projectionId !== "string" || !input.projectionId) return { status: "projectionRequired" };
  if (input.documentId !== doc.documentId || input.projectionId !== doc.projectionId) return { status: "stale" };
  const fieldSensitivity = element => {
    const type = (element.getAttribute("type") || "").toLowerCase();
    if (type === "password") return "password";
    if (element.getAttribute("data-sensitive") !== null) return "sensitive";
    const autocomplete = (element.getAttribute("autocomplete") || "").toLowerCase();
    if (/(one-time-code|otp)/.test(autocomplete)) return "otp";
    if (/cc-/.test(autocomplete)) return "card";
    const label = [element.getAttribute("aria-label") || "", element.getAttribute("name") || "", element.getAttribute("placeholder") || "", element.textContent || ""].join(" ");
    if (/(验证码|动态码|一次性|otp)/i.test(label)) return "otp";
    if (/(卡号|银行卡|信用卡|安全码|cvv|cvc)/i.test(label)) return "card";
    if (/(口令|密码|password)/i.test(label)) return "password";
    return null;
  };
  const riskyFormPurpose = element => {
    const form = element.closest ? element.closest("form") : null;
    if (!form) return false;
    const purpose = [form.getAttribute("action") || "", form.getAttribute("id") || "", form.getAttribute("name") || "", form.getAttribute("aria-label") || "", form.getAttribute("data-purpose") || ""].join(" ");
    return /(login|signin|sign-in|register|signup|checkout|payment|pay|order|purchase|buy|logout)/i.test(purpose);
  };
  // 只允许普通可编辑文本控件：从实时 DOM 检查类型、autocomplete、disabled、readOnly、敏感标识与表单用途。
  const textInputBlockReason = element => {
    const tag = element.tagName.toLowerCase();
    if (tag !== "input" && tag !== "textarea") return "unsupportedControl";
    if (element.disabled) return "disabled";
    if (element.readOnly) return "readOnly";
    if (fieldSensitivity(element)) return "sensitiveControl";
    const type = (element.getAttribute("type") || "text").toLowerCase();
    if (tag === "input" && !["text", "search", "email", "url", "tel", "number"].includes(type)) return "unsupportedControl";
    if (riskyFormPurpose(element)) return "formPurpose";
    return null;
  };
  // 按 documentId + projectionId + ref 定位：必须命中当前投影，旧投影 ref 直接作废。
  const entry = doc.refs.get(input.ref);
  const element = entry && entry.element;
  if (!element || !element.isConnected) {
    doc.refs.delete(input.ref);
    return { status: "missing" };
  }
  // 前插控件、失去可见性或结构变化都要重查当前可见控件顺序；不沿用旧位置派发。
  const currentControls = [];
  document.querySelectorAll("button, a[href], input, textarea, select, [role=button]").forEach(candidate => {
    const style = getComputedStyle(candidate);
    if (style.visibility === "hidden" || style.display === "none") return;
    const type = (candidate.getAttribute("type") || "").toLowerCase();
    if (type === "hidden") return;
    currentControls.push(candidate);
  });
  const currentIndex = currentControls.indexOf(element);
  if (currentIndex < 0) {
    doc.refs.delete(input.ref);
    return { status: "missing" };
  }
  if (currentIndex + 1 !== entry.index) return { status: "stale" };

  // 页面内单次消费记录只防同一文档重复使用；授权是否真实存在由 worker 先向宿主兑换。
  const authorize = () => {
    const authorization = input.authorization;
    if (!authorization || authorization.singleUse !== true || typeof authorization.authorizationId !== "string" || !authorization.authorizationId) {
      return { ok: false, result: { status: "authorizationRequired" } };
    }
    if (!doc.consumedAuthorizations) doc.consumedAuthorizations = new Set();
    if (doc.consumedAuthorizations.has(authorization.authorizationId)) return { ok: false, result: { status: "authorizationUsed" } };
    return { ok: true, id: authorization.authorizationId };
  };
  const consume = id => { if (id && doc.consumedAuthorizations) doc.consumedAuthorizations.add(id); };
  const kind = typeof input.kind === "string" ? input.kind : "";

  if (kind === "textField") {
    if (typeof input.value !== "string") return { status: "unsupported" };
    // 不信任调用者自报的动作类别：从实时 DOM 判断是否普通可编辑文本控件。
    const blockedReason = textInputBlockReason(element);
    if (blockedReason) return { status: "blocked", reason: blockedReason };
    const label = (element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 80);
    // 输入前显示真实目标并由用户确认：无授权只返回真实目标（不含输入值），确认后凭单次授权写入一次。
    if (!input.authorization) {
      return {
        status: "confirmationRequired",
        target: {
          ref: input.ref,
          projectionId: doc.projectionId,
          documentId: doc.documentId,
          role: element.getAttribute("role") || element.tagName.toLowerCase(),
          name: label,
          type: (element.getAttribute("type") || "text").toLowerCase(),
        },
      };
    }
    const auth = authorize();
    if (!auth.ok) return auth.result;
    element.focus();
    element.value = input.value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    consume(auth.id);
    return { status: "applied", ref: input.ref, documentId: doc.documentId };
  }

  // 按实时 DOM 分类：只有普通/无副作用展开控件可派发一次 click；提交、登录、支付、发布、验证与未分类控件只滚动定位并暂停。
  const actionClass = element => {
    const tag = element.tagName.toLowerCase();
    const type = (element.getAttribute("type") || "").toLowerCase();
    const label = [element.getAttribute("aria-label") || "", element.textContent || ""].join(" ").trim().slice(0, 200);
    const autocomplete = (element.getAttribute("autocomplete") || "").toLowerCase();
    if (/(验证码|人机验证|滑块|安全验证|挑战|captcha|challenge|recaptcha|hcaptcha|turnstile)/i.test(label) || /one-time-code/.test(autocomplete)) return "challenge";
    if ((tag === "button" || tag === "input") && (type === "submit" || type === "image")) return "submit";
    const form = element.closest ? element.closest("form") : null;
    if (form) {
      const purpose = [form.getAttribute("action") || "", form.getAttribute("id") || "", form.getAttribute("name") || "", form.getAttribute("aria-label") || "", form.getAttribute("data-purpose") || ""].join(" ");
      if (/(login|signin|sign-in|register|signup|checkout|payment|pay|order|purchase|buy|logout)/i.test(purpose)) return "submit";
    }
    if (/(提交|保存|发布|登录|注册|支付|付款|购买|下单|结算|确认|发送|验证|登出|退出|删除|注销|授权|同意|继续|关注|订阅|点赞|收藏|分享)/i.test(label)) return "submit";
    if (tag === "summary" || element.getAttribute("aria-expanded") !== null || (/(详情|展开|更多|查看|显示全部|显示更多|details|expand|show more)/i.test(label) && (tag === "button" || element.getAttribute("role") === "button" || tag === "a"))) return "expand";
    if (tag === "button" || element.getAttribute("role") === "button" || tag === "a") return "plain";
    return "unknown";
  };
  const auth = authorize();
  if (!auth.ok) return auth.result;
  if (input.kind === "publish" || input.kind === "login" || input.kind === "payment") {
    element.scrollIntoView({ block: "center" });
    consume(auth.id);
    return { status: "paused", reason: "needsUserConfirmation" };
  }
  if (kind === "scroll") {
    element.scrollIntoView({ block: "center" });
    consume(auth.id);
    return { status: "located", ref: input.ref, documentId: doc.documentId };
  }
  if (kind === "expand" || kind === "click") {
    const classification = actionClass(element);
    if (classification === "challenge") {
      element.scrollIntoView({ block: "center" });
      consume(auth.id);
      return { status: "paused", reason: "challengeRequired" };
    }
    if (classification === "submit" || classification === "unknown") {
      element.scrollIntoView({ block: "center" });
      consume(auth.id);
      return { status: "paused", reason: "needsUserConfirmation" };
    }
    // 仅普通/展开控件派发一次原生 click；不模拟鼠标/指针轨迹事件。
    element.click();
    consume(auth.id);
    return { status: "applied", ref: input.ref, documentId: doc.documentId, action: kind, classification };
  }
  return { status: "unsupported" };
};

// 绑定成功后只采正文：URL 去掉查询串与哈希，表单控件值不参与。
const captureSanitizedDocument = input => {
  const scope = globalThis;
  const doc = scope.__easyvideogenDocument;
  // ACT: 每次重新点扩展配对都清空旧文档的单次许可与元素表，断网/导航恢复不会自动沿用旧票据。
  if (doc) {
    doc.consumedAuthorizations = new Set();
    doc.refs = new Map();
    doc.projectionId = "";
  }
  const url = location.origin + location.pathname;
  if (!doc || !doc.documentId || (input && input.documentId && input.documentId !== doc.documentId)) {
    return { documentId: "", url, title: document.title.slice(0, 200), text: "" };
  }
  let text = "";
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest("script,style,textarea,select,option,noscript")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  while (walker.nextNode()) {
    text += " " + (walker.currentNode.nodeValue || "");
    if (text.length > 200000) break;
  }
  return { documentId: doc.documentId, url, title: document.title.slice(0, 200), text: text.replace(/\s+/g, " ").trim().slice(0, 200000) };
};

const safeWarn = error => {
  try { console.warn("[easyvideogen] 采集当前标签失败", error); }
  catch { /* 扩展日志不可用时忽略。 */ }
};

const handleHostResult = async (message, port) => {
  if (!message || message.type !== "result" || typeof message.requestId !== "string") return;
  const entry = pendingBindings.get(message.requestId);
  // 错号回执不建立绑定：只接受本端口、本请求号的确认；首次确认后不重复绑定。
  if (!entry || entry.port !== port || entry.bound) return;
  if (message.ok !== true) {
    pendingBindings.delete(entry.requestId);
    return;
  }
  const token = typeof message.token === "string" ? message.token : "";
  const expiresAt = typeof message.expiresAt === "number" && Number.isFinite(message.expiresAt) ? message.expiresAt : Date.now() + 10 * 60 * 1000;
  // ACT: 宿主必须回执真实令牌与未来期限；缺失或已过期不建立绑定。
  if (!token || expiresAt <= Date.now()) {
    pendingBindings.delete(entry.requestId);
    return;
  }
  entry.bound = true;
  clearUnusedPermissions();
  clearExpiryTimer();
  failPendingVerifications("grantReplaced");
  consumedScreenshotTickets.clear();
  boundGrant = {
    requestId: entry.requestId,
    token,
    tabId: entry.tabId,
    origin: entry.origin,
    documentId: entry.documentId,
    port: entry.port,
    generation: typeof message.generation === "number" && Number.isSafeInteger(message.generation) && message.generation >= 1 ? message.generation : entry.generation,
    expiresAt,
  };
  // ACT: 本地 grant 到期自动撤权并通知宿主释放，不再只依赖命令里的 expiresAt。
  grantExpiryTimer = setTimeout(() => {
    const current = boundGrant;
    if (current && current.requestId === entry.requestId && Date.now() >= current.expiresAt) invalidateGrant(current.port, current, "expired");
  }, Math.max(0, expiresAt - Date.now()) + 5);
  try {
    // 只有绑定成功后才采集；采到的正文不含查询值、表单值与敏感字段。
    const [captured] = await chrome.scripting.executeScript({ target: { tabId: entry.tabId }, func: captureSanitizedDocument, args: [{ documentId: entry.documentId }] });
    const result = captured && captured.result;
    if (!result || result.documentId !== entry.documentId) return;
    port.postMessage({
      type: "capture",
      requestId: entry.requestId,
      tabId: entry.tabId,
      origin: entry.origin,
      documentId: entry.documentId,
      url: result.url,
      title: result.title,
      text: result.text,
    });
  } catch (error) { safeWarn(error); }
};

// 同一个 connectNative 端口既收绑定回执（result/authorizationResult）也收宿主下发的受权命令；
// 命令必须带齐绑定身份与期限，伪造来源、未配对、过期或已断开一律不执行。
const isAuthorizedCommand = (message, grant, port) => {
  if (!grant || grant.port !== port) return false;
  if (typeof message.requestId !== "string" || !message.requestId) return false;
  if (String(message.tabId) !== String(grant.tabId)) return false;
  if (typeof message.origin !== "string" || message.origin !== grant.origin) return false;
  if (typeof message.documentId !== "string" || message.documentId !== grant.documentId) return false;
  if (typeof message.generation !== "number" || message.generation !== grant.generation) return false;
  if (typeof grant.expiresAt !== "number" || grant.expiresAt <= Date.now()) return false;
  // ACT: 命令自带期限必须落在本地 grant 期限内，不能靠调用者把 expiresAt 写远来延长授权。
  if (typeof message.expiresAt !== "number" || message.expiresAt <= Date.now() || message.expiresAt > grant.expiresAt) return false;
  if (typeof message.token === "string" && message.token !== grant.token) return false;
  return true;
};

/** 宿主命令 action 映射到扩展内部动作；旧直连类型仍兼容，但身份与验票要求一致。 */
const normalizeCommand = message => {
  if (message.type !== "command") return message;
  const action = typeof message.action === "string" ? message.action : "";
  if (action === "project") return { ...message, type: "project" };
  if (action === "act") return { ...message, type: "act" };
  if (action === "release") return { ...message, type: "release" };
  if (action === "screenshot") return { ...message, type: "screenshot" };
  if (action === "focus") return { ...message, type: "focus" };
  return { ...message, type: "__unknown_command__" };
};

const authorizationFailureStatus = code => code === "authorizationUsed" ? "authorizationUsed"
  : code === "authorizationExpired" ? "authorizationExpired"
  : code === "authorizationMismatch" ? "authorizationMismatch"
  : "authorizationRequired";

/**
 * 动作执行前的统一校验：projectionId 必填；写动作的 authorization 必须是宿主签发并兑换成功的单次票。
 * textField 无授权时只允许返回真实目标预览，页面不写入任何值。
 */
const prepareActInput = async (grant, input, commandRequestId) => {
  if (typeof input.projectionId !== "string" || !input.projectionId) return { ok: false, result: { status: "projectionRequired" } };
  const authorization = input.authorization;
  const wellFormed = Boolean(authorization && typeof authorization === "object" && typeof authorization.authorizationId === "string" && authorization.authorizationId && authorization.singleUse === true);
  if (!wellFormed) {
    if (input.kind === "textField") return { ok: true };
    return { ok: false, result: { status: "authorizationRequired" } };
  }
  const verified = await verifyWithHost(grant, {
    kind: "act",
    ticketId: authorization.authorizationId,
    action: input.kind,
    ...(typeof input.ref === "string" ? { ref: input.ref } : {}),
    projectionId: input.projectionId,
    ...(commandRequestId ? { commandRequestId } : {}),
  });
  if (verified.ok) return { ok: true };
  return { ok: false, result: { status: authorizationFailureStatus(verified.code) } };
};

const handlePortCommand = async (message, port) => {
  if (!message || typeof message !== "object" || typeof message.type !== "string") return false;
  if (message.type === "result") {
    await handleHostResult(message, port);
    return true;
  }
  if (message.type === "authorizationResult") return true;
  const command = normalizeCommand(message);
  if (command.type !== "project" && command.type !== "act" && command.type !== "release" && command.type !== "screenshot" && command.type !== "focus") return false;
  const requestId = typeof command.requestId === "string" ? command.requestId : "";
  const grant = boundGrant;
  if (!isAuthorizedCommand(command, grant, port)) {
    if (requestId) port.postMessage({ type: "result", requestId, ok: false, code: "unauthorized" });
    return true;
  }
  try {
    if (command.type === "release") {
      // 宿主主动释放：只本地清理，不再回发 release 造成回环。
      if (grant && boundGrant && boundGrant.requestId === grant.requestId) boundGrant = null;
      clearExpiryTimer();
      clearUnusedPermissions();
      failPendingVerifications("grantRequired");
      port.postMessage({ type: "result", requestId, ok: true, result: { released: true } });
      return true;
    }
    if (command.type === "focus") {
      // 人工接管时把焦点交还原标签；只激活原标签与窗口，不触碰页面内容。
      if (chrome.tabs && typeof chrome.tabs.update === "function") {
        let updated;
        try { updated = await chrome.tabs.update(grant.tabId, { active: true }); } catch { updated = undefined; }
        if (updated && typeof updated.windowId === "number" && chrome.windows && typeof chrome.windows.update === "function") {
          try { await chrome.windows.update(updated.windowId, { focused: true }); } catch { /* 窗口聚焦失败不影响标签激活结果。 */ }
        }
        port.postMessage({ type: "result", requestId, ok: true, result: { focused: true, tabId: grant.tabId } });
      } else {
        port.postMessage({ type: "result", requestId, ok: true, result: { focused: false, reason: "unsupported" } });
      }
      return true;
    }
    if (command.type === "project" || command.type === "act") {
      // ACT: 每次读写前核对文档身份；导航后立即撤权并释放宿主租约，不继续操作旧引用。
      if (!(await grantStillCurrent(grant))) {
        invalidateGrant(port, grant, "documentChanged");
        port.postMessage({ type: "result", requestId, ok: false, code: "unauthorized" });
        return true;
      }
    }
    if (command.type === "screenshot") {
      const payload = command.payload && typeof command.payload === "object" ? command.payload : {};
      const ticket = command.ticket && typeof command.ticket === "object" ? command.ticket
        : payload.ticket && typeof payload.ticket === "object" ? payload.ticket : undefined;
      const ticketId = ticket && typeof ticket.ticketId === "string" ? ticket.ticketId : "";
      if (!ticketId || ticket.singleUse !== true) {
        port.postMessage({ type: "result", requestId, ok: false, code: "ticketRequired" });
        return true;
      }
      if (consumedScreenshotTickets.has(ticketId)) {
        port.postMessage({ type: "result", requestId, ok: false, code: "ticketUsed" });
        return true;
      }
      // 采集前核对活动标签/文档/可见性；不满足时 0 帧，不消费票据。
      const before = await screenshotTargetProblem(grant);
      if (before) {
        if (before === "documentChanged") invalidateGrant(port, grant, "documentChanged");
        port.postMessage({ type: "result", requestId, ok: false, code: before === "documentChanged" ? "unauthorized" : before });
        return true;
      }
      // 敏感页（登录/支付/验证码/口令控件）只定位不截图。
      const [sensitive] = await chrome.scripting.executeScript({ target: { tabId: grant.tabId }, func: inspectScreenshotSensitivity });
      if (sensitive && sensitive.result === true) {
        port.postMessage({ type: "result", requestId, ok: false, code: "sensitivePage" });
        return true;
      }
      // 采集前向宿主兑换一次性截图票据；自报编号或重复票据一律 0 帧。
      const verified = await verifyWithHost(grant, { kind: "screenshot", ticketId, commandRequestId: requestId });
      if (!verified.ok) {
        port.postMessage({ type: "result", requestId, ok: false, code: verified.code === "authorizationUsed" ? "ticketUsed" : "ticketRequired" });
        return true;
      }
      consumedScreenshotTickets.add(ticketId);
      consumePermission(ticketId);
      if (!chrome.tabs || typeof chrome.tabs.captureVisibleTab !== "function") {
        port.postMessage({ type: "result", requestId, ok: false, code: "captureUnsupported" });
        return true;
      }
      let dataUrl;
      try {
        dataUrl = await chrome.tabs.captureVisibleTab(undefined, { format: "jpeg", quality: 80 });
      } catch {
        port.postMessage({ type: "result", requestId, ok: false, code: "captureFailed" });
        return true;
      }
      // 采集后再次核对活动标签：期间切页/关闭/换文档则丢弃成片，不发送任何分片。
      const after = await screenshotTargetProblem(grant);
      if (after) {
        if (after === "documentChanged") invalidateGrant(port, grant, "documentChanged");
        port.postMessage({ type: "result", requestId, ok: false, code: after === "documentChanged" ? "unauthorized" : after });
        return true;
      }
      if (typeof dataUrl !== "string" || !/^data:image\/[a-z0-9.+-]+;base64,/i.test(dataUrl)) {
        port.postMessage({ type: "result", requestId, ok: false, code: "captureFailed" });
        return true;
      }
      const comma = dataUrl.indexOf(",");
      const mimeType = dataUrl.slice(5, dataUrl.indexOf(";"));
      const bytes = base64ToBytes(dataUrl.slice(comma + 1));
      if (bytes.length <= 0 || bytes.length > screenshotMaxBytes) {
        port.postMessage({ type: "result", requestId, ok: false, code: "captureTooLarge" });
        return true;
      }
      const sha256 = await sha256HexBytes(bytes);
      const chunkCount = Math.ceil(bytes.length / screenshotChunkPayloadBytes);
      // ACT: 分片带绑定令牌，服务端据此把同一请求号归到对应租约并重组图像。
      const token = grant.token;
      port.postMessage({ type: "screenshotStart", requestId, token, ticketId, mimeType, totalBytes: bytes.length, chunkCount, sha256 });
      for (let index = 0; index < chunkCount; index += 1) {
        const slice = bytes.subarray(index * screenshotChunkPayloadBytes, (index + 1) * screenshotChunkPayloadBytes);
        port.postMessage({ type: "screenshotChunk", requestId, token, ticketId, index, total: chunkCount, data: bytesToBase64(slice) });
      }
      port.postMessage({ type: "screenshotEnd", requestId, token, ticketId, totalBytes: bytes.length, chunkCount, sha256 });
      // 分片之后必须给出最终回执，服务端才会把重组图像与成功状态一起返回。
      port.postMessage({
        type: "result",
        requestId,
        ok: true,
        result: { screenshot: { granted: true, bytes: bytes.length, mimeType, sha256, chunkCount }, maskedRegions: 0 },
      });
      return true;
    }
    if (command.type === "project") {
      const [projected] = await chrome.scripting.executeScript({ target: { tabId: grant.tabId }, func: readonlyProjection });
      const result = projected ? projected.result : undefined;
      if (result && result.documentId !== grant.documentId) {
        invalidateGrant(port, grant, "documentChanged");
        port.postMessage({ type: "result", requestId, ok: false, code: "unauthorized" });
        return true;
      }
      port.postMessage({ type: "result", requestId, ok: true, result });
      return true;
    }
    const payload = command.payload && typeof command.payload === "object" ? command.payload
      : command.input && typeof command.input === "object" ? command.input : {};
    const input = { ...payload };
    if (command.documentId !== undefined) input.documentId = command.documentId;
    if (command.projectionId !== undefined) input.projectionId = command.projectionId;
    if (command.authorization !== undefined) input.authorization = command.authorization;
    if (command.ticket !== undefined) input.ticket = command.ticket;
    const prepared = await prepareActInput(grant, input, requestId);
    if (!prepared.ok) {
      port.postMessage({ type: "result", requestId, ok: true, result: prepared.result });
      return true;
    }
    const [acted] = await chrome.scripting.executeScript({ target: { tabId: grant.tabId }, func: runSingleAction, args: [input] });
    const result = acted ? acted.result : undefined;
    // ACT: 换页后旧 ref/旧 projection 只按 stale/missing 拒绝且 0 写；恢复写权限须重新点扩展绑定新文档。
    port.postMessage({ type: "result", requestId, ok: true, result });
    return true;
  } catch (error) {
    safeWarn(error);
    // ACT: 标签关闭或脚本无法注入时撤销绑定；旧令牌立即失效，恢复须重新点扩展配对。
    if (grant) invalidateGrant(port, grant, "tabClosed");
    port.postMessage({ type: "result", requestId, ok: false, code: "unauthorized" });
    return true;
  }
};

chrome.action.onClicked.addListener(async tab => {
  if (!tab || !tab.id) return;
  try {
    const [identityResult] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: collectDocumentIdentity });
    const identity = identityResult && identityResult.result;
    if (!identity || typeof identity.origin !== "string" || typeof identity.documentId !== "string") throw new Error("无法确认当前标签来源与文档");
    const requestId = crypto.randomUUID();
    const generation = grantSequence + 1;
    grantSequence = generation;
    clearExpiryTimer();
    clearUnusedPermissions();
    failPendingVerifications("grantReplaced");
    const port = chrome.runtime.connectNative(hostName);
    pendingBindings.set(requestId, { requestId, tabId: tab.id, origin: identity.origin, documentId: identity.documentId, port, bound: false, generation });
    port.onMessage.addListener(message => {
      // 验票回执与绑定回执共用一个端口，按消息类型分流。
      if (message && message.type === "authorizationResult" && typeof message.requestId === "string") {
        const pending = pendingVerifications.get(message.requestId);
        if (!pending) return;
        pendingVerifications.delete(message.requestId);
        clearTimeout(pending.timer);
        pending.resolve(message.ok === true ? { ok: true } : { ok: false, code: typeof message.code === "string" ? message.code : "authorizationInvalid" });
        return;
      }
      return handlePortCommand(message, port);
    });
    if (port.onDisconnect && typeof port.onDisconnect.addListener === "function") {
      port.onDisconnect.addListener(() => {
        pendingBindings.delete(requestId);
        clearExpiryTimer();
        clearUnusedPermissions();
        failPendingVerifications("disconnected");
        if (boundGrant && boundGrant.requestId === requestId) boundGrant = null;
      });
    }
    // 首个业务包仅为 bind：只带 requestId/tabId/origin/documentId，不带正文、查询串与任何输入值；代次由宿主回执确认。
    port.postMessage({ type: "bind", requestId, tabId: tab.id, origin: identity.origin, documentId: identity.documentId });
  } catch (error) { safeWarn(error); }
});

// 面板请求只读投影或单次动作：都在当前获授权文档里执行固定函数，禁止脚本字符串。
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || (message.type !== "projection" && message.type !== "action")) return false;
  // 拒绝未授权扩展消息：显式携带外部扩展 id 的发送方一律不处理；无 id 的既有面板通道继续按绑定校验。
  const extensionId = chrome.runtime && typeof chrome.runtime.id === "string" ? chrome.runtime.id : undefined;
  if (sender && typeof sender.id === "string" && extensionId && sender.id !== extensionId) {
    sendResponse({ ok: false, code: "unauthorized" });
    return true;
  }
  const tabId = message.tabId ?? (sender && sender.tab ? sender.tab.id : undefined);
  if (!tabId) return false;
  // 撤权、断开或未绑定时不执行任何页面动作。
  const grant = boundGrant;
  if (!grant || grant.tabId !== tabId) {
    sendResponse({ ok: false, code: "grantRequired" });
    return true;
  }
  const run = async () => {
    if (message.type === "projection") {
      if (!(await grantStillCurrent(grant))) {
        invalidateGrant(grant.port, grant, "documentChanged");
        return { ok: false, code: "unauthorized" };
      }
      const injected = await chrome.scripting.executeScript({ target: { tabId }, func: readonlyProjection });
      const executed = injected && injected[0] ? injected[0].result : undefined;
      if (executed && executed.documentId !== grant.documentId) {
        invalidateGrant(grant.port, grant, "documentChanged");
        return { ok: false, code: "unauthorized" };
      }
      return { ok: true, result: executed };
    }
    const input = message.input && typeof message.input === "object" ? message.input : {};
    if (typeof input.documentId === "string" && input.documentId !== grant.documentId) return { ok: false, code: "staleDocument" };
    // 面板直连动作与宿主命令走同一套投影/验票校验，调用者自报的授权不能放行写入。
    const prepared = await prepareActInput(grant, input, "");
    if (!prepared.ok) return { ok: true, result: prepared.result };
    const injected = await chrome.scripting.executeScript({ target: { tabId }, func: runSingleAction, args: [input] });
    return { ok: true, result: injected && injected[0] ? injected[0].result : undefined };
  };
  run().then(value => sendResponse(value)).catch(error => {
    const current = boundGrant;
    if (current) invalidateGrant(current.port, current, "tabClosed");
    sendResponse({ ok: false, code: "unauthorized", message: String(error && error.message ? error.message : error) });
  });
  return true;
});

// ---------------------------------------------------------------------------
// 导航、关闭与授权到期即时撤权：不等待下一次命令才核对文档身份。
// ---------------------------------------------------------------------------
const revokeOnNavigation = (tabId, changeInfo) => {
  const grant = boundGrant;
  if (!grant || grant.tabId !== tabId) return;
  if (changeInfo && (typeof changeInfo.url === "string" || changeInfo.status === "loading")) invalidateGrant(grant.port, grant, "navigated");
};
if (chrome.tabs && chrome.tabs.onUpdated && typeof chrome.tabs.onUpdated.addListener === "function") {
  chrome.tabs.onUpdated.addListener(revokeOnNavigation);
}
if (chrome.tabs && chrome.tabs.onRemoved && typeof chrome.tabs.onRemoved.addListener === "function") {
  chrome.tabs.onRemoved.addListener(tabId => {
    const grant = boundGrant;
    if (grant && grant.tabId === tabId) invalidateGrant(grant.port, grant, "tabClosed");
  });
}
// ACT: webNavigation 权限不在清单内，仅在浏览器暴露该 API 时作为补充监听，不作为唯一依赖。
if (chrome.webNavigation && chrome.webNavigation.onCommitted && typeof chrome.webNavigation.onCommitted.addListener === "function") {
  chrome.webNavigation.onCommitted.addListener(details => {
    if (details && details.frameId === 0) revokeOnNavigation(details.tabId, { status: "loading", url: details.url });
  });
}
