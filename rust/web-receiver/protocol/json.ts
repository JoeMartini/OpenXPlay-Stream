// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// Created by riko chen on 2026-10-14

import { check, WireFormatError } from './binary';
export type I64 = string;
export type AudioCodec = 'AAC_LC' | 'OPUS' | 'PCM_S16LE';
export interface SessionState { id: I64; phase: 'CONNECTING' | 'ACTIVE' | 'RECONNECTING' | 'ENDED'; reason?: string }
export type FrameRatePreference = 'AUTO' | 'FPS_30' | 'FPS_35' | 'FPS_40' | 'FPS_45' | 'FPS_50' | 'FPS_55' | 'FPS_60';
export type VideoCodecPreference = 'AUTO' | 'H264';
export type PlaybackMode = 'SMART' | 'QUALITY' | 'SPEED';
export interface DisplayInfo {
  screen: number; width: number; height: number; dpr: number; refreshHz: number;
  frameRate?: FrameRatePreference; sustainedFps?: number;
  viewport?: { width: number; height: number }; fullscreen?: boolean; fullscreenPreferred?: boolean;
  safeArea: { top: number; right: number; bottom: number; left: number };
}
export interface Hello {
  type: 'hello'; version: 0; token: string; decoders: { codecString: string; hardware: boolean }[];
  playback?: PlaybackMode; videoCodec?: VideoCodecPreference; displays: DisplayInfo[]; maxTouchContacts: number; audio: AudioCodec[]; microphone: boolean;
  /** [local PoC patch — not upstream] 这条连接要哪一路媒体：音频走独立连接时用它把自己和视频连接分开。缺省 both。 */
  media?: 'both' | 'video' | 'audio';
}
export interface VideoFormat { codec: 'H264' | 'H265'; codecString: string; config: string; width: number; height: number; fpsHint?: number }
export interface AudioFormat { role: 'MEDIA' | 'ALERT' | 'VOICE' | 'TELEPHONY' | 'OTHER'; codec: AudioCodec; sampleRate: number; channels: number; config?: string }
export interface MicFormat { codec: AudioCodec; sampleRate: number; channels: number; frameMs: number }
export interface ReceiverInfo { type: 'receiver-info'; [key: string]: unknown }
export interface Stats {
  wsBytesPerSecond?: number; videoFramesPerSecond?: number; decoderSubmittedPerSecond?: number; decoderOutputPerSecond?: number;
  decodeLatencyP50Ms?: number; decodeLatencyP95Ms?: number; decodeLatencyMaxMs?: number; maxDecodeQueue?: number;
  decoderErrors?: number; decoderResets?: number; renderedFps?: number; droppedFrames?: number;
  /** Decoded frames discarded since the previous stats report, excluding encoded input drops. */
  renderSupersededFrames?: number; renderLateFrames?: number; renderResetFrames?: number; renderInactiveFrames?: number;
  renderLatencyP50Ms?: number; renderLatencyP95Ms?: number; eventLoopLagAvgMs?: number; eventLoopLagMaxMs?: number;
  longTaskCount?: number; longTaskTotalMs?: number; usedJSHeapSize?: number; renderDepth?: number;
  audioBufferedMs?: number | null; audioUnderruns?: number;
  /** [local PoC patch] 抖动缓冲的裁剪次数/被丢样本数/交叉淡化次数。 */
  audioTrims?: number; audioTrimmedFrames?: number; audioCrossfades?: number;
  session?: I64 | number; type: 'stats'; screen: number; decodeMs: number | null; decodeQueue: number; dropped: number; rendered: number;
  decodedLatencyMs: number | null; renderedLatencyMs: number | null; clockOffsetUs: I64 | null; rttUs: I64 | null;
}
export interface DisplaySettings { type: 'display-settings'; resolution: 'auto' | 'native' | '1080p' | '720p' | 'screen'; screenWidth: 125 | 200 | 250 | 300; videoCodec: 'auto' | 'h265' | 'h264'; frameRate?: FrameRatePreference }
export interface ViewArea { type: 'view-area'; x: number; y: number; width: number; height: number; canvasWidth: number; canvasHeight: number }
export interface FullscreenExit { type: 'fullscreen-exit'; hiddenMs: number | null; display: DisplayInfo; autoRestore?: 'restored' | 'denied' | 'off' }
export interface WelcomeDetails { features?: string[]; receiverBuild?: string; relay?: { name: string; version: string } }
export type JsonMessage = DisplaySettings | ViewArea | FullscreenExit | Hello | { type: 'restart' } | { type: 'host-ui' } |
  (WelcomeDetails & { type: 'welcome'; plugins?: { host: string }; version: 0; clientId: string; session: SessionState; sourceUrl: string; attribution: string; projectUrl: string }) |
  { type: 'session'; session: SessionState } |
  { type: 'video-format'; screen: number; format: VideoFormat | null } |
  { type: 'audio-format'; stream: number; format: AudioFormat | null } |
  { type: 'mic'; stream: number; request: MicFormat | null } |
  { type: 'keyframe'; screen: number } |
  { type: 'pause'; screen: number; paused: boolean } |
  { type: 'ping'; t0Us: I64 } |
  { type: 'pong'; t0Us: I64; t1Us: I64; t2Us: I64 } |
  ReceiverInfo | Stats | { type: 'error'; code: string; message: string };
export type Direction = 'client-to-relay' | 'relay-to-client';
type Validator = (x: unknown) => boolean;
const str: Validator = x => typeof x === 'string';
const nonempty: Validator = x => str(x) && (x as string).length > 0;
const bool: Validator = x => typeof x === 'boolean';
const num: Validator = x => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const positive: Validator = x => num(x) && (x as number) > 0;
const int: Validator = x => num(x) && Number.isSafeInteger(x);
const range = (max: number): Validator => x => int(x) && (x as number) <= max;
const literal = (...v: unknown[]): Validator => x => v.includes(x);
const optional = (v: Validator): Validator => x => x === undefined || v(x);
const nullable = (v: Validator): Validator => x => x === null || v(x);
const array = (v: Validator): Validator => x => Array.isArray(x) && x.every(v);
const i64: Validator = x => {
  if (typeof x !== 'string' || !/^(0|-?[1-9][0-9]*)$/.test(x) || x.length > 20) return false;
  const n = BigInt(x); return n >= -(1n << 63n) && n < (1n << 63n);
};
const base64: Validator = x => typeof x === 'string' && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(x);
const url: Validator = x => {
  if (typeof x !== 'string') return false;
  try { const u = new URL(x); return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password; } catch { return false; }
};
function object(fields: Record<string, Validator>): Validator {
  return x => typeof x === 'object' && x !== null && !Array.isArray(x) &&
    Object.keys(x).every(k => Object.hasOwn(fields, k)) && Object.entries(fields).every(([k, v]) => v((x as Record<string, unknown>)[k]));
}
const frameRate = literal('AUTO', 'FPS_30', 'FPS_35', 'FPS_40', 'FPS_45', 'FPS_50', 'FPS_55', 'FPS_60');
const sessionProof: Validator = x => i64(x) || typeof x === 'number' && Number.isSafeInteger(x);
const audioCodec = literal('AAC_LC', 'OPUS', 'PCM_S16LE');
const session = object({ id: i64, phase: literal('CONNECTING', 'ACTIVE', 'RECONNECTING', 'ENDED'), reason: optional(str) });
const display = object({ screen: range(255), width: x => int(x) && positive(x), height: x => int(x) && positive(x), dpr: positive, refreshHz: positive,
  frameRate: optional(literal('AUTO', 'FPS_30', 'FPS_35', 'FPS_40', 'FPS_45', 'FPS_50', 'FPS_55', 'FPS_60')), sustainedFps: optional(positive),
  viewport: optional(object({ width: x => int(x) && positive(x), height: x => int(x) && positive(x) })),
  fullscreen: optional(bool), fullscreenPreferred: optional(bool),
  safeArea: object({ top: num, right: num, bottom: num, left: num }) });
const video = object({ codec: literal('H264', 'H265'), codecString: nonempty, config: x => nonempty(x) && base64(x),
  width: x => int(x) && positive(x), height: x => int(x) && positive(x), fpsHint: optional(positive) });
const audio = object({ role: literal('MEDIA', 'ALERT', 'VOICE', 'TELEPHONY', 'OTHER'), codec: audioCodec,
  sampleRate: x => int(x) && positive(x), channels: x => int(x) && positive(x), config: optional(base64) });
const mic = object({ codec: audioCodec, sampleRate: x => int(x) && positive(x), channels: x => int(x) && positive(x), frameMs: positive });
const extensible = (schema: Validator): Validator => x => {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const base = ['session', 'type', 'screen', 'decodeMs', 'decodeQueue', 'dropped', 'rendered', 'decodedLatencyMs', 'renderedLatencyMs', 'clockOffsetUs', 'rttUs', 'audioBufferedMs', 'audioUnderruns'];
  const known = Object.fromEntries(Object.entries(x).filter(([key]) => base.includes(key)));
  return schema(known) && diagnosticFields.every(key => !(key in x) || optional(num)((x as Record<string, unknown>)[key]));
};
const diagnosticFields = [
  'wsBytesPerSecond', 'videoFramesPerSecond', 'decoderSubmittedPerSecond', 'decoderOutputPerSecond',
  'decodeLatencyP50Ms', 'decodeLatencyP95Ms', 'decodeLatencyMaxMs', 'maxDecodeQueue',
  'decoderErrors', 'decoderResets', 'renderedFps', 'droppedFrames',
  'renderSupersededFrames', 'renderLateFrames', 'renderResetFrames', 'renderInactiveFrames',
  'renderLatencyP50Ms', 'renderLatencyP95Ms', 'eventLoopLagAvgMs', 'eventLoopLagMaxMs',
  'longTaskCount', 'longTaskTotalMs', 'usedJSHeapSize', 'renderDepth',
  // [local PoC patch — not upstream] 音频裁剪/交叉淡化计数（验证爆音是否由裁剪造成）
  'audioTrims', 'audioTrimmedFrames', 'audioCrossfades',
];
const boundedText: Validator = x => nonempty(x) && (x as string).length <= 128 && !/[\x00-\x1f\x7f]/.test(x as string);
const areaShape = object({ type: literal('view-area'), x: int, y: int, width: x => int(x) && positive(x), height: x => int(x) && positive(x), canvasWidth: x => int(x) && positive(x), canvasHeight: x => int(x) && positive(x) });
const schemas: Record<string, Validator> = {
  'display-settings': object({ type: literal('display-settings'), resolution: literal('auto', 'native', '1080p', '720p', 'screen'), screenWidth: literal(125, 200, 250, 300), videoCodec: optional(literal('auto', 'h265', 'h264')), frameRate: optional(frameRate) }),
  'view-area': x => areaShape(x) && (() => { const a = x as ViewArea; return a.x + a.width <= a.canvasWidth && a.y + a.height <= a.canvasHeight; })(),
  'fullscreen-exit': object({ type: literal('fullscreen-exit'), hiddenMs: nullable(num), display, autoRestore: optional(literal('restored', 'denied', 'off')) }),
  'host-ui': object({ type: literal('host-ui') }),
  restart: object({ type: literal('restart') }),
  hello: object({ videoCodec: optional(literal('AUTO', 'H264')), playback: optional(literal('SMART', 'QUALITY', 'SPEED')), type: literal('hello'), version: literal(0), token: str,
    decoders: array(object({ codecString: nonempty, hardware: bool })), displays: array(display), maxTouchContacts: range(10), audio: array(audioCodec), microphone: bool }),
  welcome: object({ features: optional(array(nonempty)), receiverBuild: optional(boundedText), relay: optional(object({ name: boundedText, version: boundedText })), plugins: optional(object({ host: literal('/plugins/host/index.html') })), type: literal('welcome'), version: literal(0), clientId: nonempty, session, sourceUrl: url, attribution: nonempty, projectUrl: url }),
  session: object({ type: literal('session'), session }),
  'video-format': object({ type: literal('video-format'), screen: range(255), format: nullable(video) }),
  'audio-format': object({ type: literal('audio-format'), stream: range(255), format: nullable(audio) }),
  mic: object({ type: literal('mic'), stream: range(255), request: nullable(mic) }),
  pause: object({ type: literal('pause'), screen: range(255), paused: bool }),
  keyframe: object({ type: literal('keyframe'), screen: range(255) }),
  ping: object({ type: literal('ping'), t0Us: i64 }),
  pong: object({ type: literal('pong'), t0Us: i64, t1Us: i64, t2Us: i64 }),
  'receiver-info': x => typeof x === 'object' && x !== null && !Array.isArray(x) && new TextEncoder().encode(JSON.stringify(x)).length <= 65536,
  stats: extensible(object({ session: optional(sessionProof), audioBufferedMs: optional(nullable(num)), audioUnderruns: optional(int), type: literal('stats'), screen: range(255), decodeMs: nullable(num), decodeQueue: int, dropped: int, rendered: int,
    decodedLatencyMs: nullable(num), renderedLatencyMs: nullable(num), clockOffsetUs: nullable(i64), rttUs: nullable(i64) })),
  error: object({ type: literal('error'), code: nonempty, message: str }),
};
const clientTypes = ['display-settings', 'fullscreen-exit', 'hello', 'restart', 'keyframe', 'pause', 'ping', 'pong', 'stats', 'receiver-info'];
const relayTypes = ['host-ui', 'display-settings', 'view-area', 'welcome', 'session', 'video-format', 'audio-format', 'mic', 'ping', 'pong', 'error'];
export function parseMessage(input: string | unknown, direction?: Direction): JsonMessage {
  let x: unknown = input;
  if (typeof input === 'string') {
    try { x = JSON.parse(input); } catch { throw new WireFormatError('Invalid JSON'); }
  }
  check(typeof x === 'object' && x !== null, 'Expected JSON object');
  const type = (x as { type?: unknown }).type;
  check(typeof type === 'string' && Object.hasOwn(schemas, type) && schemas[type](x), 'Invalid JSON message');
  if (type === 'display-settings' && direction === 'relay-to-client') check(literal('auto', 'h265', 'h264')((x as DisplaySettings).videoCodec), 'Missing video codec');
  if (direction) check((direction === 'client-to-relay' ? clientTypes : relayTypes).includes(type), 'Wrong message direction');
  return x as JsonMessage;
}
