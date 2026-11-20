// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// Created by riko chen on 2026-10-14

import type { Hello, PlaybackMode, VideoFormat, Stats } from '../protocol/json';
import type { TouchContact } from '../protocol/binary';
export interface AudioBufferDebug {
  stream: number; run: number; minBufferedMs: number; maxBufferedMs: number; targetMs: number;
}
export interface AudioDebug {
  stream: number; packets: number; maxArrivalGapMs: number; decoderOutputs: number; maxDecoderOutputGapMs: number;
}
export type PageCommand =
  import('../protocol/json').DisplaySettings | import('../protocol/json').FullscreenExit |
  { type: 'receiver-info'; info: import('../protocol/json').ReceiverInfo } |
  { type: 'page-metrics'; metrics: Partial<Stats> } |
  { type: 'init'; canvas: OffscreenCanvas; url: string; hello: Hello; queueDepth?: number;
    /** [local PoC patch — not upstream] 音频走独立连接（默认由页面按 deployFlag oxp.audioLink 下发）。 */
    audioLink?: boolean } |
  { type: 'resize'; width: number; height: number } |
  { type: 'hello'; hello: Hello } |
  { type: 'touch'; contacts: TouchContact[] } |
  { type: 'visibility'; visible: boolean } |
  { type: 'audio-port'; port: MessagePort } |
  { type: 'audio-probe' } |
  { type: 'mic-detach' } |
  { type: 'mic-port'; port: MessagePort; token: number } |
  { type: 'pair'; token: string } |
  { type: 'reconnect' } |
  { type: 'restart' } | { type: 'pacing'; enabled: boolean; delayMs?: number }
  // [local PoC patch] 最新帧优先 + 点击清空积压
  | { type: 'latestOnly'; enabled: boolean }
  | { type: 'tapKeySuppress'; ms: number } |
  { type: 'cornerFill'; percent: number }
  | { type: 'stallMs'; ms: number }
  | { type: 'audioFade'; ms: number }
  | { type: 'flush' } |
  { type: 'fit'; fit: 'fit' | 'fill' } |
  { type: 'stop' };
export type WorkerNotice =
  // [local PoC patch] 点击后画面是否已经"稳定"（用于自动收起遮罩）
  { type: 'tapSettled'; ms: number; settled: boolean } |
  { type: 'tapWaiting'; ms: number } |
  { type: 'host-ui' } |
  { type: 'display-disconnected' } |
  import('../protocol/json').DisplaySettings | import('../protocol/json').ViewArea |
  { type: 'retry'; delayMs: number; attempt: number } |
  { type: 'playing' } |
  { type: 'hold'; active: boolean } |
  { type: 'ended' } |
  { type: 'rejected'; token: string } |
  { type: 'audio-support'; aac: boolean; opus?: boolean } |
  { type: 'audio-active'; active: boolean } |
  { type: 'mic'; stream: number; request: import('../protocol/json').MicFormat | null; token: number } |
  { type: 'status'; text: string } |
  // [local PoC patch — not upstream] worker 每秒一次的心跳，供主线程判"worker 是否还活着"
  { type: 'worker-tick'; atMs: number; ready: boolean;
    /** [local PoC patch] 两条连接各自的心跳证据：累计条数 + 距最后一次收到消息的毫秒数（-1 = 从未收到）。 */
    mainMsgs?: number; audioMsgs?: number; mainSilentMs?: number; audioSilentMs?: number } |
  (import('../protocol/json').WelcomeDetails & { type: 'welcome'; plugins?: { host: string }; sourceUrl: string; token: string }) |
  { type: 'format'; format: VideoFormat | null } |
  // [local PoC patch — not upstream] frameGapsMs: 最近若干视频帧到达间隔（ms），诊断帧率节奏用
  { type: 'stats'; stats: Stats; skipped: number; renderQueue: number; queueDepth: number; playback: PlaybackMode; audio: AudioDebug[]; audioBuffers: AudioBufferDebug[]; frameGapsMs?: number[]; frameBytes?: number[]; arrivalLog?: { t: number; gap: number; bytes: number; pts?: number }[];
    // [local PoC patch] 展示节流诊断：实际延迟、出帧间隔、迟到比例
    latestOnly?: boolean;
    tapLatency?: { firstArrivalMs: number | null; firstDrawMs: number | null; frames: number; settleMs?: number; settleReason?: string; transitionMs?: number | null };
    staleDropped?: number;
    tapKeysSuppressed?: number;
    pacingDiagnostics?: { enabled: boolean; delayMs: number; lateRatio: number; presentLatencyP50Ms: number | null; presentLatencyP90Ms: number | null; drawGapP50Ms: number | null; drawGapsMs: number[]; presentLatencyMs: number[] } };
