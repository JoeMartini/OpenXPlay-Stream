// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// [local PoC patch — not upstream]

/**
 * 四角补平的几何回归。
 * 只覆盖生产代码真正用到的 cornerCenters（四个角的圆心与朝向）；
 * 取色 / 中位数 / 平滑 / 环上取样那些函数已随“回到最简纯色填充”删除，相关用例一并移除。
 */

import { describe, expect, it } from 'vitest';
import { cornerCenters } from '../receiver/corners';

describe('四角圆心几何', () => {
  const rect = { x: 100, y: 0, width: 748, height: 540 };
  const radius = Math.round((Math.min(rect.width, rect.height) * 4.2) / 100);

  it('四个圆心都在距各自角落 (R,R) 处', () => {
    const [tl, tr, bl, br] = cornerCenters(rect, radius);
    expect(tl).toEqual({ cx: rect.x + radius, cy: rect.y + radius, sx: 1, sy: 1 });
    expect(tr).toEqual({ cx: rect.x + rect.width - radius, cy: rect.y + radius, sx: -1, sy: 1 });
    expect(bl).toEqual({ cx: rect.x + radius, cy: rect.y + rect.height - radius, sx: 1, sy: -1 });
    expect(br).toEqual({ cx: rect.x + rect.width - radius, cy: rect.y + rect.height - radius, sx: -1, sy: -1 });
  });

  it('四个朝向都指向画面内部', () => {
    const [tl, tr, bl, br] = cornerCenters(rect, radius);
    expect([tl.sx, tl.sy, tr.sx, tr.sy, bl.sx, bl.sy, br.sx, br.sy]).toEqual([1, 1, -1, 1, 1, -1, -1, -1]);
  });

  it('圆心留在画面矩形内', () => {
    for (const center of cornerCenters(rect, radius)) {
      expect(center.cx).toBeGreaterThanOrEqual(rect.x);
      expect(center.cx).toBeLessThanOrEqual(rect.x + rect.width);
      expect(center.cy).toBeGreaterThanOrEqual(rect.y);
      expect(center.cy).toBeLessThanOrEqual(rect.y + rect.height);
    }
  });
});
