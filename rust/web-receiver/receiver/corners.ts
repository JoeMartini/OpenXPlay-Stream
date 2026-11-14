// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// [local PoC patch — not upstream]

/**
 * CarPlay 四角圆角补平的取色逻辑（纯函数，便于脱离 canvas 做多界面回归）。
 *
 * 这里每一条都是被实测打回过的教训，改之前先看 tests/corners.test.ts 里的场景：
 *  · 采样半径必须落在**缺口外侧**。补填区沿对角线延伸到 √2·square（约 1.6R），
 *    落进去就是读自己上一帧涂的颜色 → 自我反馈，颜色越漂越暗，四个角变成深灰块。
 *  · 不能"取最暗"：浅色壁纸下会选中阴影/图标边。
 *  · 单个样本不行：壁纸是渐变的，取远了颜色对不上。
 *  · 样本太少不行：右下角可能就是"设置"齿轮，3 个样本的中位数直接被图标定死。
 *    → 环上多方向取样 + 逐通道中位数（少数服从多数，最多能剔掉约 1/3 的异常值）。
 */

export type Rgb = [number, number, number];

/** 逐通道中位数。对"环上有图标/文字"这种少数异常值免疫。 */
export function medianColor(samples: Rgb[]): Rgb {
  if (samples.length === 0) return [0, 0, 0];
  const mid = (channel: 0 | 1 | 2): number => {
    const values = samples.map(sample => sample[channel]).sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  };
  return [mid(0), mid(1), mid(2)];
}

export interface CornerCenter {
  /** 圆角圆心（canvas 像素）。 */
  cx: number;
  cy: number;
  /** 朝画面内部的符号：左上 (1,1)、右上 (-1,1)、左下 (1,-1)、右下 (-1,-1)。 */
  sx: 1 | -1;
  sy: 1 | -1;
}

/** 四个角的圆心。圆角半径 R，圆心在距角落 (R,R) 处。 */
export function cornerCenters(rect: { x: number; y: number; width: number; height: number }, radius: number): CornerCenter[] {
  return [
    { cx: rect.x + radius, cy: rect.y + radius, sx: 1, sy: 1 },                                   // 左上
    { cx: rect.x + rect.width - radius, cy: rect.y + radius, sx: -1, sy: 1 },                     // 右上
    { cx: rect.x + radius, cy: rect.y + rect.height - radius, sx: 1, sy: -1 },                    // 左下
    { cx: rect.x + rect.width - radius, cy: rect.y + rect.height - radius, sx: -1, sy: -1 },      // 右下
  ];
}

/**
 * 取样点：贴着缺口外侧的一圈内容（半径 R+marginal），在几个方向各取一点。
 * 角度要避不开正好 0°/90°（那是画面边缘，可能压在黑边或边框上）。
 */
export function ringPoints(center: CornerCenter, radius: number, marginal = 5, angles: number[] = [10, 20, 30, 40, 50, 60, 70, 80]): { x: number; y: number }[] {
  const ring = radius + marginal;
  return angles.map(deg => {
    const t = (deg * Math.PI) / 180;
    return { x: center.cx + center.sx * ring * Math.cos(t), y: center.cy + center.sy * ring * Math.sin(t) };
  });
}

/** 一个角的补填色：环上各样本逐通道中位数。 */
export function pickCornerColor(samples: Rgb[]): Rgb {
  return medianColor(samples);
}

/**
 * 时间平滑：差异小于阈值就沿用上一帧的颜色，避免环上有个移动元素时四角闪光；
 * 差异大（切页/换壁纸）就立刻跟上，不能让用户看到上一屏的颜色。
 */
export function smoothColor(previous: Rgb | null, next: Rgb, threshold = 12): Rgb {
  if (!previous) return next;
  const delta = Math.max(...[0, 1, 2].map(channel => Math.abs(previous[channel] - next[channel])));
  return delta < threshold ? previous : next;
}
