// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// [local PoC patch — not upstream]

/**
 * CarPlay 四角圆角补平的几何。
 *
 * 只保留生产代码真正用到的部分（四个角的圆心）。取色 / 中位数 / 平滑那几个函数在
 * "回到最简纯色填充"之后已无任何引用，作为弯路残骸删除（见 engineering/docs/local-patches.md）。
 */

export type Rgb = [number, number, number];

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
