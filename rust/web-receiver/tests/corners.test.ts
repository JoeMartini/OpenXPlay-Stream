// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// [local PoC patch — not upstream]

/**
 * 四角补平的取色回归：**按不同界面分别验**，不能只顾着一个界面。
 * 这里用合成样本覆盖实测遇到过的几类画面（深色页、浅色壁纸、渐变、黑边、角落被图标占满），
 * 断言"选出来的颜色应该像背景，而不是像图标/文字"。
 */

import { describe, expect, it } from 'vitest';
import { cornerCenters, medianColor, pickCornerColor, ringPoints, smoothColor, type Rgb } from '../receiver/corners';

const distance = (a: Rgb, b: Rgb) => Math.max(...[0, 1, 2].map(channel => Math.abs(a[channel] - b[channel])));

describe('四角取色（多界面）', () => {
  it('深色 Podcast 页：环上压到白色标题字，仍取深色背景', () => {
    const background: Rgb = [76, 78, 5];
    const samples: Rgb[] = [background, background, [227, 228, 158], background, background, background, [190, 190, 120], background];
    const picked = pickCornerColor(samples);
    expect(distance(picked, background)).toBeLessThanOrEqual(6);
  });

  it('浅色壁纸 + 右下角"设置"齿轮图标：仍取壁纸色（这是被打回过的场景）', () => {
    const wallpaper: Rgb = [191, 197, 220];
    const gear: Rgb = [63, 64, 72];
    const samples: Rgb[] = [wallpaper, wallpaper, gear, wallpaper, wallpaper, gear, wallpaper, wallpaper];
    const picked = pickCornerColor(samples);
    expect(distance(picked, wallpaper)).toBeLessThanOrEqual(8);
    expect(distance(picked, gear)).toBeGreaterThan(60);
  });

  it('渐变壁纸：取到渐变中段，不会跳到某一端', () => {
    const samples: Rgb[] = [[100, 120, 160], [120, 140, 175], [140, 160, 190], [160, 180, 205], [170, 190, 210], [180, 200, 215], [190, 210, 225], [240, 245, 250]];
    const picked = pickCornerColor(samples);
    expect(distance(picked, [160, 180, 205])).toBeLessThanOrEqual(20);
    expect(distance(picked, [240, 245, 250])).toBeGreaterThan(60);
  });

  it('黑边（letterbox）：全黑就是全黑，不许自作聪明提亮', () => {
    expect(distance(pickCornerColor([[0, 0, 0], [1, 1, 1], [0, 0, 0], [2, 2, 2]]), [0, 0, 0])).toBeLessThanOrEqual(2);
  });

  it('角落整块被图标占满：如实反映那一块的颜色（不做补偿）', () => {
    const icon: Rgb = [50, 52, 60];
    const picked = pickCornerColor([icon, icon, icon, icon, [52, 54, 62], icon, icon, icon]);
    expect(distance(picked, icon)).toBeLessThanOrEqual(4);
  });

  it('空样本不抛异常', () => {
    expect(medianColor([])).toEqual([0, 0, 0]);
  });
});

describe('时间平滑', () => {
  it('小差异沿用上一帧，避免环上移动元素导致四角闪光', () => {
    expect(smoothColor([100, 100, 100], [106, 100, 100])).toEqual([100, 100, 100]);
  });

  it('切页/换壁纸立刻跟上，不许残留上一屏的颜色', () => {
    expect(smoothColor([76, 78, 5], [148, 200, 238])).toEqual([148, 200, 238]);
  });

  it('第一次没有上一帧时直接用当前值', () => {
    expect(smoothColor(null, [12, 34, 56])).toEqual([12, 34, 56]);
  });
});

describe('取样几何（四个角都要成立）', () => {
  const rect = { x: 100, y: 0, width: 748, height: 540 };
  const radius = Math.round((Math.min(rect.width, rect.height) * 4.2) / 100);

  it('取样点都在缺口外侧（不会读到自己刚补过的那一圈）', () => {
    for (const center of cornerCenters(rect, radius)) {
      for (const point of ringPoints(center, radius)) {
        const distanceFromCenter = Math.hypot(point.x - center.cx, point.y - center.cy);
        expect(distanceFromCenter).toBeGreaterThanOrEqual(radius + 5 - 0.001);
      }
    }
  });

  it('取样点都落在画面矩形内（不会采到画面外的黑边）', () => {
    for (const center of cornerCenters(rect, radius)) {
      for (const point of ringPoints(center, radius)) {
        expect(point.x).toBeGreaterThanOrEqual(rect.x);
        expect(point.x).toBeLessThanOrEqual(rect.x + rect.width);
        expect(point.y).toBeGreaterThanOrEqual(rect.y);
        expect(point.y).toBeLessThanOrEqual(rect.y + rect.height);
      }
    }
  });

  it('四个角的圆心各自朝画面内部展开', () => {
    const [tl, tr, bl, br] = cornerCenters(rect, radius);
    expect([tl.sx, tl.sy, tr.sx, tr.sy, bl.sx, bl.sy, br.sx, br.sy]).toEqual([1, 1, -1, 1, 1, -1, -1, -1]);
    expect(ringPoints(tl, radius)[0].x).toBeGreaterThan(tl.cx);
    expect(ringPoints(tr, radius)[0].x).toBeLessThan(tr.cx);
    expect(ringPoints(bl, radius)[0].y).toBeLessThan(bl.cy);
    expect(ringPoints(br, radius)[0].y).toBeLessThan(br.cy);
  });
});
