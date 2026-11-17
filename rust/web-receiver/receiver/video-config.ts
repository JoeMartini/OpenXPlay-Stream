// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// Created by riko chen on 2026-10-16

import type { VideoFormat } from '../protocol/json';

/** Preserve the codec string and decoder record (avcC or hvcC) from Stream.
 *  'prefer-hardware' makes isConfigSupported() return false on hosts without a hardware
 *  H.264 decoder (GPU-less servers, software-only browsers), so a browser that could decode
 *  in software refuses the stream. 'no-preference' keeps hardware when present and still
 *  allows the software fallback. [local PoC patch — not upstream] */
export function videoDecoderConfig(
  format: VideoFormat,
  hardwareAcceleration: HardwareAcceleration = 'no-preference',
): VideoDecoderConfig {
  return { codec: format.codecString,
    description: Uint8Array.from(atob(format.config), c => c.charCodeAt(0)),
    codedWidth: format.width, codedHeight: format.height,
    hardwareAcceleration, optimizeForLatency: true };
}

/** [local PoC patch — not upstream] 解码器加速档位按"能用硬件就用硬件"的顺序探测。
 *  2026-11-14 为了兼容没有硬件解码器的宿主，把这里硬写成 no-preference；结果是**有**硬件解码
 *  能力的车机也被推进软件解码，748x540 上软解跟不上，解码器反复 waiting → 每秒向手机要一次 IDR。
 *  日志实证：一次请求后 124–137ms 就收到 IDR（26 KB），但 0 帧被渲染，随后又请求。 */
export const HARDWARE_PREFERENCE: readonly HardwareAcceleration[] = [
  'prefer-hardware', 'no-preference', 'prefer-software',
];
