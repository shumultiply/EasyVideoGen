/**
 * 编辑手势期间的定位请求：只保留最新一条，显示为可点击跳转，不自动滚动。
 * ACT: 拖动/改名/输入进行中打断视口会让手势失去参照；此时定位必须等用户主动点击。
 */
export type LocateRequest = { requestId: string; ticks: number; endTicks?: number; label?: string };

export type LocateDecision =
  | { apply: "now" }
  | { apply: "deferred"; request: LocateRequest; pendingCount: number };

export class LocateGestureQueue {
  private latest: LocateRequest | undefined;
  private pendingCount = 0;
  private gestureActive = false;

  beginGesture() {
    this.gestureActive = true;
  }

  endGesture() {
    this.gestureActive = false;
    return this.latest;
  }

  get isGestureActive() {
    return this.gestureActive;
  }

  /** 手势中只保留最新请求；手势外立即应用。 */
  request(next: LocateRequest): LocateDecision {
    if (!this.gestureActive) {
      this.latest = undefined;
      this.pendingCount = 0;
      return { apply: "now" };
    }
    this.latest = next;
    this.pendingCount += 1;
    return { apply: "deferred", request: { ...next }, pendingCount: this.pendingCount };
  }

  /** 用户点击“跳到最新定位”时取出；没有待处理时返回 undefined。 */
  takeLatest() {
    const request = this.latest;
    this.latest = undefined;
    this.pendingCount = 0;
    return request ? { ...request } : undefined;
  }

  get hasPending() {
    return this.latest !== undefined;
  }
}
