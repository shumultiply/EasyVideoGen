/**
 * 画布级写权威：同一份时间轴在多个窗口/标签打开时，同一时刻只允许一个窗口写。
 * 窗口用租约声明编辑权，其他窗口只读跟随；租约到期或显式接管后旧窗口必须让位。
 * ACT: 这里只管“哪个窗口能改时间轴草稿”，和 workspaceFiles 的窗口写身份（服务端桥接身份）是两层，互不替代。
 */

/** 写租约：ownerId 窗口在 expiresAt 前持有该画布的写权。 */
export interface TimelineWriteLease {
  ownerId: string;
  directory: string;
  canvasPath: string;
  acquiredAt: number;
  expiresAt: number;
  /** 接管代数：每次强制接管递增，旧代次窗口收到更高代次后立即让位。 */
  generation: number;
}

export type TimelineAuthorityMessageType = "claim" | "takeover" | "heartbeat" | "release" | "state";

/** 消息载荷：senderId 用于 presence/followers 计数，lease 为本次声明的租约（release 为 null）。 */
export interface TimelineAuthorityMessagePayload {
  senderId: string;
  directory: string;
  canvasPath: string;
  /** 发送方已知的最高代次；release 与“无主”状态不依赖它。 */
  generation: number;
  lease: TimelineWriteLease | null;
}

export interface TimelineAuthorityMessage {
  type: TimelineAuthorityMessageType;
  payload: TimelineAuthorityMessagePayload;
}

/** 纯逻辑状态：租约 + 最近出现过的窗口（followers 计数用）。 */
export interface TimelineAuthorityState {
  directory: string;
  canvasPath: string;
  lease?: TimelineWriteLease;
  /** senderId → 最后一次收到消息的时间；超过 peerTtlMs 视为窗口已关闭。 */
  peers: Record<string, number>;
}

export interface TimelineAuthoritySnapshot {
  isOwner: boolean;
  /** 当前有效租约的持有者；没有有效租约时为空串。 */
  ownerId: string;
  /** 除自己和租约持有者外，最近仍在交流的其他窗口数。 */
  followers: number;
  /** 当前有效租约的到期时间；没有有效租约时为 0。 */
  expiresAt: number;
}

export interface TimelineAuthorityTransport {
  /** false 表示当前环境没有可用的跨窗口通道；此时不启用写守卫，避免单窗口被误判成跟随。 */
  available?: boolean;
  send(message: TimelineAuthorityMessage): void;
  subscribe(handler: (raw: unknown) => void): () => void;
  close(): void;
}

export interface TimelineAuthoritySessionOptions {
  directory: string;
  canvasPath: string;
  ownerId?: string;
  /** 测试/嵌入可注入传输层；默认用 BroadcastChannel（不支持时回落 localStorage）。 */
  transport?: TimelineAuthorityTransport;
  heartbeatMs?: number;
  leaseTtlMs?: number;
  now?: () => number;
  onChange?: (snapshot: TimelineAuthoritySnapshot) => void;
}

export interface TimelineAuthoritySession {
  readonly ownerId: string;
  /** 当前环境是否有跨窗口通道；没有时只能单窗口使用，不提供多窗口写保护。 */
  readonly available: boolean;
  snapshot(): TimelineAuthoritySnapshot;
  /** 认领写权；已有合法他人租约时只会发出认领并保持跟随。 */
  claim(): TimelineAuthoritySnapshot;
  /** 强制接管：代次 +1，旧窗口收到后让位。 */
  takeover(): TimelineAuthoritySnapshot;
  /** 主动释放租约；其他窗口可立即认领，不必等租约过期。 */
  release(): void;
  /** 释放并停止心跳、取消订阅。 */
  dispose(): void;
}

/** 心跳间隔：窗口间靠它续约与 keep-alive。 */
export const timelineAuthorityHeartbeatMs = 2000;
/** 租约有效期：连续 6s 没有心跳即视为该窗口已失效，其他窗口可认领。 */
export const timelineAuthorityLeaseTtlMs = 6000;
/** 窗口 presence 的有效期；超过后不再计入 followers。 */
export const timelineAuthorityPeerTtlMs = 30000;

export function isLeaseValid(lease: TimelineWriteLease | undefined, now: number): boolean {
  return !!lease && lease.expiresAt > now;
}

export function createAuthorityState(directory: string, canvasPath: string): TimelineAuthorityState {
  return { directory, canvasPath, peers: {} };
}

/** 同代次租约的比较：取得更早的一方赢；同一毫秒内按窗口 id 收敛，保证各窗口算出同一个赢家。 */
function prefersLease(candidate: TimelineWriteLease, current: TimelineWriteLease): boolean {
  if (candidate.generation !== current.generation) return candidate.generation > current.generation;
  if (candidate.acquiredAt !== current.acquiredAt) return candidate.acquiredAt < current.acquiredAt;
  return candidate.ownerId < current.ownerId;
}

/** 保留已知最高代次，避免过期重认领把别人的接管代数冲回去。 */
function withGeneration(lease: TimelineWriteLease, generation: number): TimelineWriteLease {
  return lease.generation >= generation ? lease : { ...lease, generation };
}

/** 同一持有者续约：保留取得时间，只延长到期时间。 */
function renewLease(current: TimelineWriteLease, incoming: TimelineWriteLease): TimelineWriteLease {
  return { ...current, expiresAt: Math.max(current.expiresAt, incoming.expiresAt) };
}

function prunePeers(peers: Record<string, number>, now: number) {
  for (const [id, seenAt] of Object.entries(peers)) {
    if (now - seenAt > timelineAuthorityPeerTtlMs) delete peers[id];
  }
}

/**
 * 单条消息驱动的状态归约：所有窗口按同一规则处理同一组消息，最终收敛到同一个写权威。
 * ACT: 画布/工作区不匹配的消息整条忽略，也不记录 presence，避免串到别的画布。
 */
export function reduceAuthority(state: TimelineAuthorityState, message: TimelineAuthorityMessage, now: number): TimelineAuthorityState {
  const payload = message.payload;
  if (payload.directory !== state.directory || payload.canvasPath !== state.canvasPath) return state;
  // ACT: 载荷声明与租约本身身份不一致时视为坏消息，不能让它把别的画布的租约带进来。
  if (payload.lease && (payload.lease.directory !== state.directory || payload.lease.canvasPath !== state.canvasPath)) return state;
  const peers = { ...state.peers, [payload.senderId]: now };
  prunePeers(peers, now);
  const lease = payload.lease;
  const current = state.lease;
  let nextLease = current;
  switch (message.type) {
    case "claim": {
      if (!lease) break;
      if (!current) {
        nextLease = lease;
        break;
      }
      if (current.ownerId === lease.ownerId) {
        // ACT: 自己的租约过期后重新认领会换新取得时间，不能拿旧时间压过期间已接管的窗口。
        nextLease = isLeaseValid(current, now)
          ? renewLease(current, lease)
          : withGeneration(lease, current.generation);
        break;
      }
      if (!isLeaseValid(current, now)) {
        nextLease = withGeneration(lease, current.generation);
        break;
      }
      if (prefersLease(lease, current)) nextLease = withGeneration(lease, current.generation);
      break;
    }
    case "takeover": {
      if (!lease) break;
      if (!current || lease.generation > current.generation) {
        nextLease = lease;
        break;
      }
      // 同一代次的并发接管按取得时间收敛，不能两边都当自己接管成功。
      if (prefersLease(lease, current)) nextLease = lease;
      break;
    }
    case "heartbeat": {
      if (!lease) break;
      if (!current || current.ownerId === lease.ownerId) {
        nextLease = current ? renewLease(current, lease) : withGeneration(lease, payload.generation);
        break;
      }
      if (lease.generation > current.generation) {
        nextLease = withGeneration(lease, payload.generation);
        break;
      }
      // ACT: 别的窗口的心跳不能顶掉仍有效的租约；只有当前租约已过期才采纳。
      if (!isLeaseValid(current, now) && isLeaseValid(lease, now)) nextLease = withGeneration(lease, payload.generation);
      break;
    }
    case "state": {
      if (!lease) {
        // 无主状态只在新代次下清除，避免旧窗口迟到的快照推翻刚完成的接管。
        if (current && payload.generation > current.generation) nextLease = undefined;
        break;
      }
      if (!current) {
        nextLease = withGeneration(lease, payload.generation);
        break;
      }
      if (current.ownerId === lease.ownerId) {
        nextLease = renewLease(current, lease);
        break;
      }
      if (lease.generation > current.generation) {
        nextLease = withGeneration(lease, payload.generation);
        break;
      }
      if (!isLeaseValid(current, now) && isLeaseValid(lease, now)) {
        nextLease = withGeneration(lease, payload.generation);
        break;
      }
      // 并发认领/接管后各窗口状态可能不同，按同一比较规则收敛。
      if (prefersLease(lease, current)) nextLease = withGeneration(lease, payload.generation);
      break;
    }
    case "release": {
      delete peers[payload.senderId];
      if (current && current.ownerId === payload.senderId && payload.generation >= current.generation) nextLease = undefined;
      break;
    }
  }
  return { ...state, lease: nextLease, peers };
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readLease(raw: unknown): TimelineWriteLease | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const ownerId = typeof record.ownerId === "string" ? record.ownerId : "";
  const directory = typeof record.directory === "string" ? record.directory : "";
  const canvasPath = typeof record.canvasPath === "string" ? record.canvasPath : "";
  const acquiredAt = readNumber(record.acquiredAt);
  const expiresAt = readNumber(record.expiresAt);
  const generation = readNumber(record.generation);
  if (!ownerId || !directory || !canvasPath || acquiredAt === undefined || expiresAt === undefined || generation === undefined) return undefined;
  return { ownerId, directory, canvasPath, acquiredAt, expiresAt, generation };
}

/** 通道消息来自其他窗口，一律按不可信输入解析；结构不合法直接丢弃。 */
export function readTimelineAuthorityMessage(raw: unknown): TimelineAuthorityMessage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const type = record.type;
  if (type !== "claim" && type !== "takeover" && type !== "heartbeat" && type !== "release" && type !== "state") return undefined;
  const rawPayload = record.payload;
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) return undefined;
  const payload = rawPayload as Record<string, unknown>;
  const senderId = typeof payload.senderId === "string" ? payload.senderId : "";
  const directory = typeof payload.directory === "string" ? payload.directory : "";
  const canvasPath = typeof payload.canvasPath === "string" ? payload.canvasPath : "";
  const generation = readNumber(payload.generation);
  if (!senderId || !directory || !canvasPath || generation === undefined) return undefined;
  const lease = payload.lease === null || payload.lease === undefined ? null : readLease(payload.lease) ?? null;
  if (lease && (lease.directory !== directory || lease.canvasPath !== canvasPath)) return undefined;
  return { type, payload: { senderId, directory, canvasPath, generation, lease } };
}

/** 通道名带工作区与画布身份：不同画布/不同工作区的窗口不会互相收到消息。 */
export function timelineAuthorityChannelName(directory: string, canvasPath: string) {
  const normalize = (value: string) => value.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  return `easyvideogen:timelineAuthority:${encodeURIComponent(normalize(directory))}:${encodeURIComponent(normalize(canvasPath))}`;
}

/**
 * 宿主传输层：优先 BroadcastChannel；不支持时用 localStorage 逐条消息键 + storage 事件，事件丢失时靠轮询兜底。
 * ACT: localStorage 兜底不用单个覆盖写键，避免两个窗口同时发送时后写覆盖先写；每条消息一个带时间戳的键。
 */
export function createHostTimelineAuthorityTransport(directory: string, canvasPath: string): TimelineAuthorityTransport {
  const channelName = timelineAuthorityChannelName(directory, canvasPath);
  if (typeof BroadcastChannel === "function") {
    const channel = new BroadcastChannel(channelName);
    const listeners = new Set<(raw: unknown) => void>();
    channel.onmessage = (event: MessageEvent) => {
      for (const listener of [...listeners]) listener(event.data);
    };
    return {
      send(message) {
        try {
          channel.postMessage(message);
        } catch {
          // 通道已关闭时发送失败不影响本窗口状态。
        }
      },
      subscribe(handler) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      close() {
        listeners.clear();
        channel.close();
      },
    };
  }
  if (typeof window === "undefined" || !window.localStorage) {
    return { available: false, send() {}, subscribe() { return () => {}; }, close() {} };
  }
  const storage = window.localStorage;
  const keyPrefix = `${channelName}:`;
  const messageTtlMs = 10000;
  const listeners = new Set<(raw: unknown) => void>();
  const seen = new Set<string>();
  function remember(key: string) {
    seen.add(key);
    while (seen.size > 200) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }
  function dispatch(key: string, text: string | null) {
    if (!text || seen.has(key)) return;
    remember(key);
    try {
      const entry = JSON.parse(text) as { at?: unknown; message?: unknown };
      if (typeof entry.at === "number" && Date.now() - entry.at > messageTtlMs) return;
      for (const listener of [...listeners]) listener(entry.message);
    } catch {
      // 其它应用写坏同名键时忽略。
    }
  }
  function scan() {
    let keys: string[] = [];
    try {
      keys = Object.keys(storage).filter(key => key.startsWith(keyPrefix));
    } catch {
      return;
    }
    const expired: string[] = [];
    for (const key of keys) {
      let text: string | null = null;
      try {
        text = storage.getItem(key);
      } catch {
        continue;
      }
      if (!text) continue;
      try {
        const at = (JSON.parse(text) as { at?: unknown }).at;
        if (typeof at === "number" && Date.now() - at > messageTtlMs * 2) expired.push(key);
      } catch {
        expired.push(key);
      }
      dispatch(key, text);
    }
    for (const key of expired) {
      try {
        storage.removeItem(key);
      } catch {
        // 清理失败只影响临时键回收。
      }
    }
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key && event.key.startsWith(keyPrefix)) dispatch(event.key, event.newValue);
  };
  window.addEventListener("storage", onStorage);
  const pollTimer = setInterval(scan, 300);
  scan();
  return {
    send(message) {
      const key = `${keyPrefix}${crypto.randomUUID()}`;
      remember(key);
      try {
        storage.setItem(key, JSON.stringify({ at: Date.now(), message }));
      } catch {
        // 存储配额/隐私模式不可用时降级为仅本窗口状态。
      }
    },
    subscribe(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    close() {
      clearInterval(pollTimer);
      window.removeEventListener("storage", onStorage);
      listeners.clear();
    },
  };
}

/**
 * 创建窗口级写权威会话：claim 认领、heartbeat 续约、takeover 强制接管、release 释放。
 * ACT: onChange 每次快照变化都会回调，Store 据此把 isOwner/followers 直接映射到界面与写守卫。
 */
export function createTimelineAuthoritySession(options: TimelineAuthoritySessionOptions): TimelineAuthoritySession {
  const ownerId = options.ownerId ?? crypto.randomUUID();
  const heartbeatMs = options.heartbeatMs ?? timelineAuthorityHeartbeatMs;
  const leaseTtlMs = options.leaseTtlMs ?? timelineAuthorityLeaseTtlMs;
  const clock = options.now ?? (() => Date.now());
  let state = createAuthorityState(options.directory, options.canvasPath);
  let lastSnapshot = "";
  // ACT: 只有曾经是自己持租约、且没有被别的窗口接管过的会话，才会在租约意外过期后自动重认领；
  // 被接管过的跟随窗口必须等用户显式接管，避免悄悄拿旧草稿继续写。
  let ownedBefore = false;
  let takenOverByPeer = false;
  let closed = false;
  const transport = options.transport ?? createHostTimelineAuthorityTransport(options.directory, options.canvasPath);
  const unsubscribe = transport.subscribe(raw => receive(raw));

  function emit() {
    const snapshot = buildSnapshot();
    if (snapshot.isOwner) {
      ownedBefore = true;
      takenOverByPeer = false;
    } else if (ownedBefore && snapshot.ownerId && snapshot.ownerId !== ownerId) {
      takenOverByPeer = true;
    }
    const signature = `${snapshot.isOwner}|${snapshot.ownerId}|${snapshot.followers}|${snapshot.expiresAt}`;
    if (signature === lastSnapshot) return;
    lastSnapshot = signature;
    options.onChange?.(snapshot);
  }

  function buildSnapshot(): TimelineAuthoritySnapshot {
    const at = clock();
    const lease = isLeaseValid(state.lease, at) ? state.lease : undefined;
    const ownerIdOfLease = lease?.ownerId ?? "";
    let followers = 0;
    for (const [id, seenAt] of Object.entries(state.peers)) {
      if (id === ownerId || id === ownerIdOfLease) continue;
      if (at - seenAt > timelineAuthorityPeerTtlMs) continue;
      followers += 1;
    }
    return { isOwner: ownerIdOfLease === ownerId, ownerId: ownerIdOfLease, followers, expiresAt: lease?.expiresAt ?? 0 };
  }

  function send(message: TimelineAuthorityMessage) {
    try {
      transport.send(message);
    } catch {
      // 广播失败不影响本窗口状态，租约仍按本地规则过期。
    }
  }

  function publish(type: TimelineAuthorityMessageType, lease: TimelineWriteLease | null) {
    const message: TimelineAuthorityMessage = {
      type,
      payload: { senderId: ownerId, directory: options.directory, canvasPath: options.canvasPath, generation: lease?.generation ?? state.lease?.generation ?? 0, lease },
    };
    state = reduceAuthority(state, message, clock());
    send(message);
    emit();
    return message;
  }

  function newLease(at: number, generation: number): TimelineWriteLease {
    return { ownerId, directory: options.directory, canvasPath: options.canvasPath, acquiredAt: at, expiresAt: at + leaseTtlMs, generation };
  }

  function ownLeaseValid(at: number) {
    return state.lease?.ownerId === ownerId && isLeaseValid(state.lease, at);
  }

  function claim(): TimelineAuthoritySnapshot {
    if (closed) return buildSnapshot();
    const at = clock();
    if (ownLeaseValid(at)) publish("heartbeat", { ...state.lease!, expiresAt: at + leaseTtlMs });
    else publish("claim", newLease(at, state.lease?.generation ?? 0));
    return buildSnapshot();
  }

  function takeover(): TimelineAuthoritySnapshot {
    if (closed) return buildSnapshot();
    publish("takeover", newLease(clock(), (state.lease?.generation ?? 0) + 1));
    return buildSnapshot();
  }

  function release() {
    if (closed) return;
    publish("release", null);
  }

  function tick() {
    if (closed) return;
    const at = clock();
    if (ownLeaseValid(at)) publish("heartbeat", { ...state.lease!, expiresAt: at + leaseTtlMs });
    else if (state.lease && isLeaseValid(state.lease, at)) publish("state", state.lease);
    // ACT: 自己的租约因页面隐藏等原因意外过期且没有别的窗口接管时自动重认领；被接管过就要等用户显式接管。
    else if (ownedBefore && !takenOverByPeer) publish("claim", newLease(at, state.lease?.generation ?? 0));
    emit();
  }

  function receive(raw: unknown) {
    if (closed) return;
    const message = readTimelineAuthorityMessage(raw);
    if (!message) return;
    const before = state;
    state = reduceAuthority(state, message, clock());
    // ACT: 响应他人的认领/接管，让新窗口立刻知道当前写权威，不必等下一次心跳或过期。
    if (message.type === "claim" || message.type === "takeover") {
      const lease = state.lease;
      if (lease && lease.ownerId !== message.payload.senderId && isLeaseValid(lease, clock())) {
        send({ type: "state", payload: { senderId: ownerId, directory: options.directory, canvasPath: options.canvasPath, generation: lease.generation, lease } });
      }
    }
    if (state !== before) emit();
  }

  const timer = setInterval(tick, heartbeatMs);
  const onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") tick();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
  emit();

  return {
    ownerId,
    available: transport.available !== false,
    snapshot: buildSnapshot,
    claim,
    takeover,
    release,
    dispose() {
      if (closed) return;
      const lease = state.lease;
      publish("release", null);
      closed = true;
      clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
      unsubscribe();
      transport.close();
      // ACT: 最后再清一次本地租约并通知订阅者，Store 卸载时看到的状态与广播一致。
      if (lease) {
        state = { ...state, lease: undefined };
        emit();
      }
    },
  };
}
