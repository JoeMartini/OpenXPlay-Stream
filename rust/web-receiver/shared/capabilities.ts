// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// Created by riko chen on 2026-10-14

import { bestEffort } from './best-effort';

export interface CodecProbe { codecString: string; width: number; height: number; supported: boolean; error?: string }
// The higher levels cover what the iPhone sends at 1080p 60 fps (4.2 and above); a relay treats a lower
// reported level as unable to decode the stream and transcodes it.
export const codecCandidates = [
  // [local PoC patch — not upstream] 补上 High 3.1/3.2（avc1.64001F 已有，缺 640020）：
  // 钉 60 fps 后 iPhone 实测选的是 **High 3.2 = avc1.640020**，原列表没有这一档，
  // 中继在“客户端能力未知”（日志 reason=sink-unknown）时才会选它，等于我们没告诉中继这一档可解。
  'avc1.42E01F', 'avc1.42E028', 'avc1.4D401F', 'avc1.4D4028', 'avc1.64001F', 'avc1.640020', 'avc1.640028',
  'avc1.64002A', 'avc1.640032', 'avc1.640033', 'avc1.640034',
  'hvc1.1.6.L123.B0', 'hvc1.1.6.L93.B0', 'hvc1.1.6.L120.B0', 'hvc1.1.6.L150.B0', 'hvc1.1.6.L153.B0',
];
export async function probeDecoders(): Promise<CodecProbe[]> {
  return Promise.all(codecCandidates.flatMap(codecString => [[1280, 720], [1920, 1080]].map(async ([width, height]) => {
    const support = await bestEffort(() => VideoDecoder.isConfigSupported({
      codec: codecString, codedWidth: width, codedHeight: height, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true,
    }));
    return { codecString, width, height, supported: support?.supported ?? false };
  })));
}
export function estimateRefreshHz(): Promise<number> {
  return new Promise(resolve => {
    const intervals: number[] = []; let previous = 0, done = false, handle = 0;
    const finish = () => {
      if (done) return; done = true; cancelAnimationFrame(handle); clearTimeout(timer);
      intervals.sort((a, b) => a - b);
      resolve(intervals.length ? Math.round(1000 / intervals[Math.floor(intervals.length / 2)] * 10) / 10 : 60);
    };
    const timer = setTimeout(finish, 1200);
    const tick = (time: number) => {
      if (done) return;
      if (previous && time > previous) intervals.push(time - previous);
      previous = time;
      if (intervals.length >= 24) finish(); else handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
  });
}

export function audioCapabilities(worklet: boolean, aac: boolean, getUserMedia: boolean, opus = false): { audio: import('../protocol/json').AudioCodec[]; microphone: boolean } {
  // [local PoC patch — 音频转码] opus 为真才声明 OPUS：中继据此决定是否把 LPCM 转 Opus。
  return { audio: worklet ? ['PCM_S16LE', ...(aac ? ['AAC_LC' as const] : []), ...(opus ? ['OPUS' as const] : [])] : [], microphone: worklet && getUserMedia };
}
