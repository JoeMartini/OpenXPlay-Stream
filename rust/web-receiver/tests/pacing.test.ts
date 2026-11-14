import { describe, expect, it } from 'vitest';
import { Presenter } from '../shared/pacing';

describe('Presenter (presentation pacing)', () => {
  it('draws the first frame immediately and spreads a burst onto the pts grid', () => {
    const p = new Presenter({ delayMs: 50 });
    const t0 = 1000;
    // 第一帧：锚点，立刻出帧
    expect(p.target(t0, 500_000)).toBe(t0);
    p.noteDraw(t0, 500_000);
    // 一簇帧在同一瞬间到达：目标时间应按 pts 网格递增
    const burst = [516_700, 533_400, 550_100];
    const targets = burst.map((pts) => p.target(t0 + 1, pts));
    expect(targets[0]).toBeCloseTo(t0 + 50 + 16.7, 1);
    expect(targets[1]).toBeCloseTo(t0 + 50 + 33.4, 1);
    expect(targets[2]).toBeCloseTo(t0 + 50 + 50.1, 1);
    expect(targets[0]).toBeLessThan(targets[1]);
    expect(targets[1]).toBeLessThan(targets[2]);
  });

  it('re-anchors and draws at once when far behind (static screen or a stall)', () => {
    const p = new Presenter({ delayMs: 90, catchUpMs: 150 });
    expect(p.target(1000, 1_000_000)).toBe(1000);
    p.noteDraw(1000, 1_000_000);
    // 间隔 2 s 但 pts 只前进 100 ms（静止画面/卡顿后的旧帧）：远超延迟，应立刻出帧并重锚
    const now = 3000;
    expect(p.target(now, 1_100_000)).toBe(now);
  });

  it('raises the delay when frames are consistently late, and lowers it when they wait too long', () => {
    const raise = new Presenter({ delayMs: 60, tuneSampleCount: 10, maxDelayMs: 200 });
    raise.target(0, 1_000_000);
    // 每帧都比"目标时间"晚 30 ms 上屏（nominal + delay + 30）
    for (let i = 1; i <= 10; i++) raise.noteDraw(i * 16.7 + 60 + 30, 1_000_000 + i * 16_700);
    expect(raise.delayMs).toBeGreaterThan(60);

    const lower = new Presenter({ delayMs: 120, tuneSampleCount: 10, minDelayMs: 30 });
    lower.target(0, 1_000_000);
    // 每帧都比目标早 40 ms 上屏（等了太久）
    for (let i = 1; i <= 10; i++) lower.noteDraw(i * 16.7 + 120 - 40, 1_000_000 + i * 16_700);
    expect(lower.delayMs).toBeLessThan(120);
  });

  it('ignores frames without a usable pts', () => {
    const p = new Presenter();
    expect(p.target(50, 0)).toBe(50);
    expect(p.target(60, Number.NaN)).toBe(60);
  });
});
