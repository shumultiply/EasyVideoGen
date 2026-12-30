import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * 本机原生宿主双向挑战握手：HMAC-SHA256 绑定两侧随机数、角色、扩展 ID 与会话；
 * 挑战一次性使用，常量时间比较，控制帧上限 64 KiB。密钥只在服务端与原生宿主间共享。
 */
export const maxControlFrameBytes = 64 * 1024;
export type NativeHandshakeRole = "server" | "nativeHost";

export type NativeHandshakeInput = {
  secret: string;
  serverNonce: string;
  hostNonce: string;
  role: NativeHandshakeRole;
  extensionId: string;
  sessionId: string;
};

export type NativeHandshakeBinding = {
  sessionId: string;
  extensionId: string;
  role: NativeHandshakeRole;
  generation: number;
  boundAt: number;
};

export type NativeHandshakeRejectCode =
  | "frameTooLarge"
  | "challengeUnknown"
  | "challengeReused"
  | "roleMismatch"
  | "extensionMismatch"
  | "sessionMismatch"
  | "nonceReused"
  | "proofMismatch";

export type NativeHandshakeResult =
  | { ok: true; binding: NativeHandshakeBinding; welcomeProof: string }
  | { ok: false; code: NativeHandshakeRejectCode };

function proofBytes(input: NativeHandshakeInput) {
  return createHmac("sha256", input.secret)
    .update(JSON.stringify([input.serverNonce, input.hostNonce, input.role, input.extensionId, input.sessionId]))
    .digest();
}

/** 计算握手证明：绑定两侧随机数、角色、扩展 ID 与会话。 */
export function createHandshakeProof(input: NativeHandshakeInput): string {
  return proofBytes(input).toString("hex");
}

/** 常量时间校验握手证明；长度或内容不符均返回 false。 */
export function verifyHandshakeProof(expectedInput: NativeHandshakeInput, proof: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(proof)) return false;
  const expected = proofBytes(expectedInput);
  const actual = Buffer.from(proof, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** 原生宿主侧回应服务端挑战：生成本侧随机数并给出证明。 */
export function createHostHandshakeResponse(input: { secret: string; challenge: string; extensionId: string; sessionId: string }) {
  const nonce = randomBytes(24).toString("hex");
  const role: NativeHandshakeRole = "nativeHost";
  return {
    nonce,
    role,
    extensionId: input.extensionId,
    sessionId: input.sessionId,
    proof: createHandshakeProof({
      secret: input.secret,
      serverNonce: input.challenge,
      hostNonce: nonce,
      role,
      extensionId: input.extensionId,
      sessionId: input.sessionId,
    }),
  };
}

/** 服务端对宿主挑战的回应证明：角色为 server，绑定同一对随机数，供宿主反向验证服务端。 */
export function createServerHandshakeProof(input: { secret: string; serverNonce: string; hostNonce: string; extensionId: string; sessionId: string }) {
  return createHandshakeProof({
    secret: input.secret,
    serverNonce: input.serverNonce,
    hostNonce: input.hostNonce,
    role: "server",
    extensionId: input.extensionId,
    sessionId: input.sessionId,
  });
}

/** 服务端握手校验：挑战一次性、角色/扩展/会话匹配、证明正确后才增加一条绑定。 */
export class NativeHandshakeServer {
  readonly bindings: NativeHandshakeBinding[] = [];
  private readonly secret: string;
  private readonly extensionId: string;
  private readonly sessionId: string;
  private readonly now: () => number;
  private readonly pending = new Map<string, true>();
  private readonly usedChallenges = new Set<string>();
  private readonly usedNonces = new Set<string>();
  private generation = 0;

  constructor(input: { secret: string; extensionId: string; sessionId: string; now?: () => number }) {
    if (!input.secret || !input.extensionId || !input.sessionId) throw new Error("握手配置不完整");
    this.secret = input.secret;
    this.extensionId = input.extensionId;
    this.sessionId = input.sessionId;
    this.now = input.now ?? Date.now;
  }

  openChallenge(): { challenge: string } {
    const challenge = randomBytes(24).toString("hex");
    this.pending.set(challenge, true);
    return { challenge };
  }

  accept(input: {
    challenge: string;
    nonce: string;
    role: string;
    extensionId: string;
    sessionId: string;
    proof: string;
    frameBytes?: number;
  }): NativeHandshakeResult {
    if (input.frameBytes !== undefined && (!Number.isFinite(input.frameBytes) || input.frameBytes < 0 || input.frameBytes > maxControlFrameBytes)) {
      return { ok: false, code: "frameTooLarge" };
    }
    if (this.usedChallenges.has(input.challenge)) return { ok: false, code: "challengeReused" };
    if (!this.pending.has(input.challenge)) return { ok: false, code: "challengeUnknown" };
    if (input.role !== "nativeHost") return { ok: false, code: "roleMismatch" };
    if (input.extensionId !== this.extensionId) return { ok: false, code: "extensionMismatch" };
    if (input.sessionId !== this.sessionId) return { ok: false, code: "sessionMismatch" };
    if (!input.nonce || this.usedNonces.has(input.nonce)) return { ok: false, code: "nonceReused" };
    const valid = verifyHandshakeProof({
      secret: this.secret,
      serverNonce: input.challenge,
      hostNonce: input.nonce,
      role: "nativeHost",
      extensionId: this.extensionId,
      sessionId: this.sessionId,
    }, input.proof);
    if (!valid) return { ok: false, code: "proofMismatch" };
    this.pending.delete(input.challenge);
    this.usedChallenges.add(input.challenge);
    this.usedNonces.add(input.nonce);
    this.generation += 1;
    const binding: NativeHandshakeBinding = {
      sessionId: this.sessionId,
      extensionId: this.extensionId,
      role: "nativeHost",
      generation: this.generation,
      boundAt: this.now(),
    };
    this.bindings.push(binding);
    // ACT: 宿主必须反向验证本证明，单向挑战不构成双向认证。
    const welcomeProof = createServerHandshakeProof({
      secret: this.secret,
      serverNonce: input.challenge,
      hostNonce: input.nonce,
      extensionId: this.extensionId,
      sessionId: this.sessionId,
    });
    return { ok: true, binding: { ...binding }, welcomeProof };
  }
}
