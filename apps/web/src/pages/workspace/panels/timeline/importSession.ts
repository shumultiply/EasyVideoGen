/**
 * 导入会话：同一时刻只接受一个导入，新的导入作废旧响应，避免确认框叠加。
 * ACT: 旧响应返回时直接丢弃，不弹第二次确认、不替换时间轴。
 */
export class ImportSession {
  private token = 0;
  private active: string | undefined;

  /** 开始一次导入；返回的 isCurrent 用于判定响应是否属于当前会话。 */
  begin(format: string) {
    this.token += 1;
    this.active = format;
    const current = this.token;
    return {
      format,
      token: current,
      isCurrent: () => this.token === current,
    };
  }

  /** 当前是否有导入进行中；有则拒绝新的点击。 */
  get busy() {
    return this.active !== undefined;
  }

  get activeFormat() {
    return this.active;
  }

  finish(token: number) {
    if (token === this.token) this.active = undefined;
  }

  cancelAll() {
    this.token += 1;
    this.active = undefined;
  }
}

export type ImportDispatch =
  | { accepted: false; reason: "busy"; activeFormat?: string }
  | { accepted: true; isCurrent: () => boolean; finish: () => void };

/** 提交入口：忙碌时拒绝第二次导入，最多只出现一个确认框。 */
export function dispatchImport(session: ImportSession, format: string): ImportDispatch {
  if (session.busy) return { accepted: false, reason: "busy", ...(session.activeFormat ? { activeFormat: session.activeFormat } : {}) };
  const attempt = session.begin(format);
  return { accepted: true, isCurrent: attempt.isCurrent, finish: () => session.finish(attempt.token) };
}
