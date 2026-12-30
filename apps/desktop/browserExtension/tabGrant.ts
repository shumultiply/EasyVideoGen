/**
 * 用户手势绑定标签：只有 action 点击才记录 tabId、origin、documentId 与授权时刻。
 * ACT: 未点击不授权；关闭标签、导航到新文档或用户取消都撤销令牌，禁止后台主动选标签。
 */
export type TabGrant = { token: string; tabId: number; origin: string; documentId: string; grantedAt: number };

export class TabGrantStore {
  private readonly grants = new Map<string, TabGrant>();
  private readonly now: () => number;
  private sequence = 0;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** 只接受用户点击带来的绑定；同一 tabId 只保留一个有效令牌。 */
  grant(input: { tabId: number; url: string; documentId: string }): TabGrant | undefined {
    const origin = httpOrigin(input.url);
    if (!origin) return undefined;
    for (const [token, grant] of this.grants) if (grant.tabId === input.tabId) this.grants.delete(token);
    this.sequence += 1;
    const grant: TabGrant = {
      token: `tab-grant-${this.sequence}-${crypto.randomUUID()}`,
      tabId: input.tabId,
      origin,
      documentId: input.documentId,
      grantedAt: this.now(),
    };
    this.grants.set(grant.token, grant);
    return { ...grant };
  }

  /** 校验令牌：文档或标签变化后旧令牌无效。 */
  verify(token: string, current: { tabId: number; url: string; documentId: string }) {
    const grant = this.grants.get(token);
    if (!grant) return false;
    if (grant.tabId !== current.tabId) return false;
    if (grant.documentId !== current.documentId) return false;
    return grant.origin === httpOrigin(current.url);
  }

  revoke(token: string) {
    return this.grants.delete(token);
  }

  revokeTab(tabId: number) {
    let removed = 0;
    for (const [token, grant] of this.grants) if (grant.tabId === tabId) { this.grants.delete(token); removed += 1; }
    return removed;
  }

  get size() {
    return this.grants.size;
  }
}

/** 只绑定 http/https 的当前标签；其他协议返回 undefined。 */
export function httpOrigin(url: string | undefined) {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/** 每文档元素表：ref 只在绑定的标签与文档里有效，导航、脱离 DOM 或撤权即作废。 */
export type ElementRefEntry = { ref: string; role: string; name: string };

export class DocumentElementTable {
  private readonly documents = new Map<string, { tabId: number; refs: Map<string, ElementRefEntry> }>();

  /** 登记一次投影：同一标签换文档时旧文档整表作废。 */
  register(input: { tabId: number; documentId: string; elements: readonly ElementRefEntry[] }) {
    for (const [documentId, doc] of this.documents) {
      if (doc.tabId === input.tabId && documentId !== input.documentId) this.documents.delete(documentId);
    }
    this.documents.set(input.documentId, { tabId: input.tabId, refs: new Map(input.elements.map(entry => [entry.ref, { ...entry }])) });
    return { documentId: input.documentId, elements: input.elements.map(entry => ({ ...entry })) };
  }

  /** 只有当前标签与当前文档里的 ref 才能命中。 */
  resolve(input: { tabId: number; documentId: string; ref: string }) {
    const doc = this.documents.get(input.documentId);
    if (!doc || doc.tabId !== input.tabId) return undefined;
    return doc.refs.get(input.ref);
  }

  /** 元素脱离 DOM：删除该 ref，后续动作不得再写。 */
  detach(input: { tabId: number; documentId: string; ref: string }) {
    const doc = this.documents.get(input.documentId);
    if (!doc || doc.tabId !== input.tabId) return false;
    return doc.refs.delete(input.ref);
  }

  revokeDocument(tabId: number, documentId: string) {
    const doc = this.documents.get(documentId);
    if (!doc || doc.tabId !== tabId) return false;
    this.documents.delete(documentId);
    return true;
  }

  revokeTab(tabId: number) {
    let removed = 0;
    for (const [documentId, doc] of this.documents) {
      if (doc.tabId === tabId) { this.documents.delete(documentId); removed += 1; }
    }
    return removed;
  }

  get documentCount() {
    return this.documents.size;
  }

  get refCount() {
    let total = 0;
    for (const doc of this.documents.values()) total += doc.refs.size;
    return total;
  }
}
