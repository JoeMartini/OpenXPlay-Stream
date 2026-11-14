// [local PoC patch — not upstream] 展示节流（presentation pacing）。
//
// 问题：iPhone 的屏流头里有自己的帧时间戳（`header.ptsUs`），实测过渡动画期间这些时间戳落在
// 1/60 s 网格上（差分 17 ms），但帧是成簇到达的（间隔 0–2 ms，中间空 40–100 ms）。
// 立即出帧会把一簇帧挤在同一瞬间画完，然后空一大段 —— 观感就是"幻灯片"。
//
// 做法（参照 DiPlay `docs/SMOOTH_WIRELESS.md` §3 的思路，实现更简单）：
//   1. 用第一帧建立锚点，把 iPhone 的 pts 映射到本地时钟；
//   2. 每帧的目标上屏时间 = 锚点映射 + 自适应延迟 delayMs；
//   3. delayMs 自适应：常迟到就加、常等太久就减（30–200 ms 之间）；
//   4. 落后超过 catchUpMs 就重锚并立即出帧，避免越拖越远（静止画面/长间隔也走这条）。
//
// 代价：整体多出 delayMs 的延迟。调用方需要自己量"到达→上屏"的实际延迟。

export interface PresenterOptions {
  /** 初始展示延迟（ms）。60 fps 下 DiPlay 用「三个帧间隔 + 40 ms」。 */
  delayMs?: number;
  /** 落后超过该值就重锚并立即出帧（ms）。 */
  catchUpMs?: number;
  /** 自适应下限 / 上限（ms）。 */
  minDelayMs?: number;
  maxDelayMs?: number;
  /** 每积累多少样本调一次 delay。 */
  tuneSampleCount?: number;
}

export class Presenter {
  private anchorLocal = 0;
  private anchorPtsUs = 0;
  private anchored = false;
  private delay: number;
  private lateness: number[] = [];
  private draws = 0;
  private lateDraws = 0;
  private readonly catchUpMs: number;
  private readonly minDelay: number;
  private readonly maxDelay: number;
  private readonly tuneCount: number;

  constructor(opts: PresenterOptions = {}) {
    this.delay = opts.delayMs ?? 90;
    this.catchUpMs = opts.catchUpMs ?? 150;
    this.minDelay = opts.minDelayMs ?? 30;
    this.maxDelay = opts.maxDelayMs ?? 200;
    this.tuneCount = opts.tuneSampleCount ?? 60;
  }

  get delayMs(): number {
    return this.delay;
  }

  get drawCount(): number {
    return this.draws;
  }

  get lateRatio(): number {
    return this.draws === 0 ? 0 : this.lateDraws / this.draws;
  }

  reset(): void {
    this.anchored = false;
    this.lateness = [];
    this.draws = 0;
    this.lateDraws = 0;
  }

  /**
   * 该帧应当上屏的本地时间。
   * 返回 <= now 表示应当立刻出帧；大于 now 表示还需等待。
   */
  target(nowLocal: number, ptsUs: number): number {
    if (!Number.isFinite(ptsUs) || ptsUs <= 0) return nowLocal;
    if (!this.anchored) {
      this.anchorLocal = nowLocal;
      this.anchorPtsUs = ptsUs;
      this.anchored = true;
      return nowLocal;
    }
    const nominal = this.anchorLocal + (ptsUs - this.anchorPtsUs) / 1000;
    const target = nominal + this.delay;
    if (nowLocal - target > this.catchUpMs) {
      // 落后太多（长间隔 / 静止后恢复 / 卡顿）：重锚，立刻出帧
      this.anchorLocal = nowLocal;
      this.anchorPtsUs = ptsUs;
      return nowLocal;
    }
    return target;
  }

  /** 记录一次实际上屏（now 为出帧时刻，pts 为该帧的 iPhone 时间戳）。 */
  noteDraw(nowLocal: number, ptsUs: number, wasLate = false): void {
    this.draws++;
    if (wasLate) this.lateDraws++;
    if (!this.anchored || !Number.isFinite(ptsUs) || ptsUs <= 0) return;
    const nominal = this.anchorLocal + (ptsUs - this.anchorPtsUs) / 1000;
    // 实际比"目标时间"晚多少（正数=迟到，负数=提前等了太久）
    this.lateness.push(nowLocal - nominal - this.delay);
    if (this.lateness.length > this.tuneCount * 2) this.lateness.shift();
    if (this.lateness.length >= this.tuneCount) this.tune();
  }

  private tune(): void {
    const sorted = [...this.lateness].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length * 0.5)];
    if (p50 > 8) this.delay = Math.min(this.maxDelay, this.delay + 6);
    else if (p50 < -12) this.delay = Math.max(this.minDelay, this.delay - 4);
    this.lateness.length = 0;
  }
}
