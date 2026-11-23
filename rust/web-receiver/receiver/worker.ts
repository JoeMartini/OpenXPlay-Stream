// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// Created by riko chen on 2026-10-14

import { HARDWARE_PREFERENCE, videoDecoderConfig } from './video-config';
import { effectiveFrameRate } from './frame-rate';
import { BinaryKind, GAP, KEYFRAME, decodeBinary, encodeBinary, encodeTouch } from '../protocol/binary';
import { parseMessage, type Hello, type JsonMessage, type PlaybackMode, type VideoFormat, type Stats } from '../protocol/json';
import { clockSample, dropPolicy, latencyMs, nowUs, renderQueuePolicy, videoRect, pictureSource } from '../shared/math';
import { SmartDepth, paceDue, playbackMode, playbackParameters, type MediaTime } from '../shared/playback';
// [local PoC patch] 展示节流
import { Presenter } from '../shared/pacing';
import { emptyVideoHold, holdingVideo, sameVideoFormat, videoHold, type HoldEvent } from './video-hold';
import type { AudioDebug, AudioBufferDebug, PageCommand, WorkerNotice } from './messages';
import { audioCodecs, aacConfig, type AudioDecoderInstance } from '../shared/audio-codecs';
import { cornerCenters } from './corners';
// [local PoC patch — not upstream] 半开连接判活
import { isSocketStale } from './liveness';
import type { Rgb } from './corners';
import type { AudioFormat, MicFormat } from '../protocol/json';
const scope = self as DedicatedWorkerGlobalScope;
const SCREEN = 0;
let displaySettingsSupported = false, viewAreaSupported = false, hostUiSupported = false;
let sessionRendered = false;
let viewArea: import('../protocol/json').ViewArea | undefined;
let canvas: OffscreenCanvas, context: OffscreenCanvasRenderingContext2D | null;
let hello: Hello, url = '', socket: WebSocket | null = null, stopped = false, visible = true;
let restartSession: string | null = null;
let restartChangesFrameRate = true;
let playing = false, fit: 'fit' | 'fill' = 'fit';
let ready = false, active = false, retry = 0, reconnectTimer: ReturnType<typeof setTimeout> | undefined;
// [local PoC patch — not upstream] 半开连接看门狗状态（见 liveness.ts）
let lastPongAt = 0, hasPong = false;
// [local PoC patch — not upstream] 音频独立连接。
// 音频和视频共用一条 TCP 时，写一帧视频的时间里音频只能在队头等着（send_buffer 只把内核未发压在 16 KB，
// 挡不住"整帧写完才轮到下一个消息"），弱网下这就成了可听见的断口。所以音频走第二条 WebSocket：
// 独立拥塞控制、独立重传、互不阻塞。中继不认识 hello.media 时自动退回单连接（老行为）。
// [local PoC patch] 每条连接"最后一次收到消息"的时刻与累计条数，用于区分"链路停了"和"客户端不再处理"。
let mainMsgs = 0, audioMsgs = 0, mainLastMsgAt = 0, audioLastMsgAt = 0;
/** [local PoC patch] 主连接建立时刻：用来抓"socket 开着却永远收不到 welcome"这种死局。 */
let openedAt = 0;
let audioSocket: WebSocket | null = null;
let audioTimer: ReturnType<typeof setTimeout> | undefined;
let audioRetry = 0, audioHasPong = false, audioLastPongAt = 0, audioRoles = false;
function mainHello(): Hello { return audioRoles ? { ...hello, media: 'video' } : hello; }
function audioHello(): Hello {
  // 音频连接不上报解码器/显示，避免污染中继的视频能力聚合（它只关心 audio 列表）。
  return { ...hello, media: 'audio', decoders: [], displays: [], maxTouchContacts: 0, microphone: false };
}
function sendAudio(value: JsonMessage): void {
  if (audioSocket?.readyState === WebSocket.OPEN) audioSocket.send(JSON.stringify(value));
}
function closeAudioSocket(reason: string): void {
  const current = audioSocket;
  audioSocket = null;
  clearTimeout(audioTimer);
  if (current) { try { current.close(1000, reason); } catch { } }
}
let decoder: VideoDecoder | null = null, format: VideoFormat | null = null, config: VideoDecoderConfig | null = null;
let generation = 0, waiting = true, sessionId: string | null = null, sequence = 0;
/** [local PoC patch] 是否已经收到过任何视频帧：没收到过就谈不上"卡住"，不该去要关键帧。 */
let framesSeen = 0;
let frames: { frame: VideoFrame; relayUs: bigint }[] = [], renderPending = false, queueDepth = 1;
type RenderDropReason = 'renderSupersededFrames' | 'renderLateFrames' | 'renderResetFrames' | 'renderInactiveFrames';
let renderDrops: Record<RenderDropReason, number> = { renderSupersededFrames: 0, renderLateFrames: 0, renderResetFrames: 0, renderInactiveFrames: 0 };
let decoderRun: { reason: RenderDropReason } | null = null;
// Playback mode from the current hello; Smart adapts queueDepth once per second.
let mode: PlaybackMode = 'SMART', params = playbackParameters.SMART, smart = new SmartDepth();
interface Encoded { timestamp: number; key: boolean; data: Uint8Array; relayUs: bigint }
// Quality's jitter buffer: frames held encoded until the decoder pipeline has room.
let held: Encoded[] = [];
// Extra frames in flight for a decoder that withholds output until it has more input; learned per stall.
const DECODER_STALL_MS = 100;
let decoderLead = 0, progressAt = 0;
let presented: MediaTime | null = null, newestPtsUs: number | null = null;
let lastKeyRequest = -Infinity;
let offsetUs: bigint | null = null, rttUs: bigint | null = null, clockSampleAt = 0;
let dropped = 0, skipped = 0, rendered = 0, decodeMs: number | null = null, decodedLatencyMs: number | null = null, renderedLatencyMs: number | null = null;
let wsBytes = 0, videoReceived = 0, submitted = 0, output = 0, maxDecodeQueue = 0, decoderErrors = 0, decoderResets = 0;
let decodeSamples: number[] = [], renderSamples: number[] = [], statsAt = performance.now(), previousRendered = 0, previousDropped = 0;
let pageMetrics: Partial<Stats> = {}, receiverInfo: import('../protocol/json').ReceiverInfo | null = null;
function percentile(values: number[], fraction: number): number | undefined { return values.length ? values[Math.min(values.length - 1, Math.floor(values.length * fraction))] : undefined; }
const pending = new Map<number, { submittedUs: bigint; relayUs: bigint }[]>();
const pings = new Map<string, bigint>();
let audioPort: MessagePort | null = null, micPort: MessagePort | null = null;
let audioBufferedMs: number | null = null, audioUnderruns = 0, audioTrims = 0, audioTrimmedFrames = 0, audioCrossfades = 0;
interface AudioStream { format: AudioFormat; run: number; decoder?: AudioDecoderInstance }
const audioStreams = new Map<number, AudioStream>();
const endingAudio = new Set<AudioStream>();
let audioRun = 0, audioGeneration = 0;
let audioBuffers: AudioBufferDebug[] = [];
const audioDebug = new Map<number, AudioDebug & { arrivalAt?: number; outputAt?: number }>();
function audioCounter(stream: number): AudioDebug & { arrivalAt?: number; outputAt?: number } {
  let counters = audioDebug.get(stream);
  if (!counters) {
    counters = { stream, packets: 0, maxArrivalGapMs: 0, decoderOutputs: 0, maxDecoderOutputGapMs: 0 };
    audioDebug.set(stream, counters);
  }
  return counters;
}
let mic: { stream: number; request: MicFormat; token: number } | null = null, micToken = 0, micPts = 0n;
function stopMic(): void {
  mic = null; micPort?.close(); micPort = null;
  notice({ type: 'mic', stream: 0, request: null, token: ++micToken });
}
/**
 * [local PoC patch — not upstream] `isConfigSupported({codec:'opus'})` 在 iOS Safari 上返回 true，
 * 但真正 `configure()` 会抛错；那时解码器的 error 回调会把音频流整个拆掉，用户只会看到
 * 声音提示闪一下然后彻底静音。所以按"能不能真的 configure 成功"来判定，而不是信探测结果。
 * 同步执行（configure 是同步抛错的），失败就把探测解码器关掉。
 */
function opusUsable(): boolean {
  const ctor = audioCodecs.AudioDecoder;
  if (!ctor) return false;
  let probe: InstanceType<typeof ctor> | null = null;
  try {
    probe = new ctor({ output(chunk: AudioData) { try { chunk.close(); } catch { } }, error() { } });
    probe.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
    const ok = probe.state === 'configured';
    return ok;
  } catch { return false; }
  finally { try { probe?.close(); } catch { } }
}
let audioActive = false;
// The page offers "Tap for sound" only while a stream actually has audio to play.
function syncAudioActive(): void {
  const active = audioStreams.size > 0;
  if (active !== audioActive) { audioActive = active; notice({ type: 'audio-active', active }); }
}
function clearAudio(): void {
  audioGeneration++;
  for (const entry of [...audioStreams.values(), ...endingAudio]) {
    if (entry.decoder && entry.decoder.state !== 'closed') entry.decoder.close();
  }
  audioStreams.clear(); endingAudio.clear(); audioDebug.clear(); audioBuffers = []; audioTrims = 0; audioTrimmedFrames = 0; audioCrossfades = 0;
  audioPort?.postMessage({ type: 'clear' }); audioBufferedMs = null; audioUnderruns = 0; stopMic();
  syncAudioActive();
}
function pcm(stream: number, entry: AudioStream, rate: number, planes: Float32Array[]): void {
  // Transfer from the decoder callback immediately; video rendering has its own scheduled task.
  audioPort?.postMessage({ type: 'pcm', stream, run: entry.run, rate, planes }, planes.map(p => p.buffer));
}
function endAudio(stream: number, entry: AudioStream): void {
  audioStreams.delete(stream);
  syncAudioActive();
  audioPort?.postMessage({ type: 'ending', stream, run: entry.run });
  const fence = audioGeneration;
  const finish = () => {
    endingAudio.delete(entry);
    if (entry.decoder && entry.decoder.state !== 'closed') entry.decoder.close();
    if (fence === audioGeneration) audioPort?.postMessage({ type: 'end', stream, run: entry.run });
  };
  if (entry.decoder?.state === 'configured') {
    endingAudio.add(entry);
    // The marker must follow all accepted decoder outputs, without awaiting in the WebSocket handler.
    try { void entry.decoder.flush().then(finish, finish); } catch { finish(); }
  } else finish();
}
function audioFormat(stream: number, format: AudioFormat | null): void {
  const old = audioStreams.get(stream);
  if (old) endAudio(stream, old);
  if (!format || !hello.audio.includes(format.codec)) return;
  const counters = audioCounter(stream); counters.arrivalAt = undefined; counters.outputAt = undefined;
  const entry: AudioStream = { format, run: ++audioRun };
  const fence = audioGeneration;
  audioStreams.set(stream, entry);
  syncAudioActive();
  // Media is buffered by the phone (CarPlay asks for up to 1 s); speech and calls stay low-latency.
  audioPort?.postMessage({ type: 'format', stream, run: entry.run, rate: format.sampleRate, channels: format.channels,
    // 媒体上限必须 ≥ 中继允许的音频积压（部署端 OXP_AUDIO_QUEUE_US=4.5s），容量 = 上限 + 1.2s ≈ 5.7s。
    // 上限只是天花板：目标值仍从 250ms 起、按实测到达间隔/欠载自适应抬升，好链路下不会有额外延迟。
    maxTargetMs: format.role === 'MEDIA' ? 4500 : 300 });
  // [local PoC patch — not upstream] 媒体缓冲上限 1.0s → 1.4s → 3.6s（容量 target+1.2s ≈ 4.8s）。
  // 依据（2026-11-20 抖动实验室 logs/audio-jitter-lab-*.json）：链路 150±80ms 抖动时客户端就欠载，
  // 420±220ms+1% 丢包时出现 23 次裁剪；而中继侧允许音频积压 3s（OXP_AUDIO_QUEUE_US）。
  // 客户端的容量必须大于中继允许的积压，否则"链路一卡就断、一恢复就裁"。语音/通话保持 300ms 不变。
  if ((format.codec === 'AAC_LC' || format.codec === 'OPUS') && audioCodecs.AudioDecoder) {
    try {
      entry.decoder = new audioCodecs.AudioDecoder({
        output(data) {
          try {
            if (fence !== audioGeneration || (audioStreams.get(stream) !== entry && !endingAudio.has(entry))) return;
            const counters = audioCounter(stream), now = performance.now();
            counters.decoderOutputs++;
            if (counters.outputAt !== undefined) counters.maxDecoderOutputGapMs = Math.max(counters.maxDecoderOutputGapMs, now - counters.outputAt);
            counters.outputAt = now;
            const planes = Array.from({ length: data.numberOfChannels }, (_, planeIndex) => {
              const plane = new Float32Array(data.numberOfFrames); data.copyTo(plane, { planeIndex, format: 'f32-planar' }); return plane;
            });
            pcm(stream, entry, data.sampleRate, planes);
          } finally { data.close(); }
        },
        error() { if (audioStreams.get(stream) === entry) audioFormat(stream, null); },
      });
      if (format.codec === 'OPUS') {
        entry.decoder.configure({ codec: 'opus', sampleRate: format.sampleRate, numberOfChannels: format.channels });
      } else {
        entry.decoder.configure({ codec: 'mp4a.40.2', sampleRate: format.sampleRate, numberOfChannels: format.channels,
          description: format.config ? Uint8Array.from(atob(format.config), c => c.charCodeAt(0)) : aacConfig.description });
      }
    } catch { audioFormat(stream, null); }
  }
}
function audioPacket(stream: number, payload: Uint8Array, ptsUs: bigint): void {
  const entry = audioStreams.get(stream); if (!entry) return;
  const counters = audioCounter(stream), now = performance.now();
  counters.packets++;
  if (counters.arrivalAt !== undefined) counters.maxArrivalGapMs = Math.max(counters.maxArrivalGapMs, now - counters.arrivalAt);
  counters.arrivalAt = now;
  const f = entry.format;
  if (f.codec === 'PCM_S16LE') {
    if (payload.length % (f.channels * 2)) return;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const planes = Array.from({ length: f.channels }, (_, c) => Float32Array.from({ length: payload.length / (f.channels * 2) },
      (_, i) => view.getInt16((i * f.channels + c) * 2, true) / 32768));
    pcm(stream, entry, f.sampleRate, planes);
  // Phones deliver buffered audio in Wi-Fi batches of ~20 packets (0.4 s); a 12-packet cap dropped a third of the
  // music (2026-10-15 Pi test). 96 AAC packets are about 2 s, beyond the 1 s CarPlay latency allowance.
  } else if (entry.decoder?.state === 'configured' && entry.decoder.decodeQueueSize < 96 && Number.isSafeInteger(Number(ptsUs))) {
    try { entry.decoder.decode(new audioCodecs.EncodedAudioChunk({ type: 'key', timestamp: Number(ptsUs), data: payload })); }
    catch { audioFormat(stream, null); }
  }
}
function notice(value: WorkerNotice): void { scope.postMessage(value); }
function late(item: { relayUs: bigint }): boolean {
  return (latencyMs(nowUs(), item.relayUs, offsetUs) ?? 0) > params.lateBudgetMs;
}
function discardFrame(frame: VideoFrame, reason: RenderDropReason): void {
  if (mode === 'SMART' && reason === 'renderLateFrames') smart.lateFrame();
  frame.close(); skipped++; renderDrops[reason]++;
}
function discard(item: { frame: VideoFrame; relayUs: bigint }): void {
  discardFrame(item.frame, late(item) ? 'renderLateFrames' : 'renderSupersededFrames');
}
function setPlayback(next: PlaybackMode): void {
  if (next === mode) return;
  mode = next; params = playbackParameters[next]; presented = null;
  queueDepth = next === 'SMART' ? smart.depth : params.maxDepth;
  // Frames held for Quality go to the decoder at once in the other modes.
  if (!params.paced) while (held.length) if (!submit(held.shift()!)) { dropped += held.length; held = []; }
}
function send(value: JsonMessage): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
}
// [local PoC patch — not upstream] 关键帧请求节流从 250ms 提到 1000ms。原来解码队列一满就每 250ms
// 向 iPhone 要一次 IDR，IDR 本身是大帧又加剧拥塞，形成正反馈（实测 8 次点击触发 6 次请求）。
export const TAP_KEY_SUPPRESS_DEFAULT_MS = 1200;
let tapKeySuppressMs = TAP_KEY_SUPPRESS_DEFAULT_MS, tapKeysSuppressed = 0;
function keyframe(force = false): void {
  const now = performance.now();
  // [local PoC patch — option C] 点击后的 1.2s 内，除非解码器真的需要关键帧（waiting），否则不主动要 IDR：
  // 手机此时正在拉起 App、根本没在出帧，强制 IDR 只会让它花 100–300KB + 中位 440ms 去重编码，
  // 反而把"第一帧"推得更晚。实测 98% 的关键帧请求（170/174）落在触摸 ±2s 内。
  if (!force && !waiting && tapKeySuppressMs > 0 && now - lastFlushAt < tapKeySuppressMs) { tapKeysSuppressed++; return; }
  if (ready && visible && now - lastKeyRequest >= 1000) { lastKeyRequest = now; send({ type: 'keyframe', screen: SCREEN }); }
}
/** [local PoC patch] 只有真的卡住（超过 stallMs 没有渲染出新帧）才主动要关键帧。
 *  900ms 是为窄链路设的；健康 5G 上静止画面本来就不出帧，900ms 会把"没画面"误判成"卡住"，
 *  白白让手机花 ~440ms 重编码一次 IDR。部署可调：localStorage['oxp.stallMs']。 */
let stallRequestMs = 1500;
const STALL_REQUEST_MS = 900;
function requestIfStalled(): void {
  const now = performance.now();
  // [local PoC patch — not upstream] 一帧都没收到过（会话还没起来 / 正在配对的沉默期）时，
  // `waiting` 初值就是 true，会让这个定时器每跳都向 iPhone 要一次 IDR —— 实测配对期间
  // 每秒一条 keyframe 日志，纯属无效请求。没有帧到达就根本没有"卡住"可言。
  if (framesSeen === 0) return;
  if (!waiting && !held.length && !pending.size) return;
  if (now - lastRenderAt >= stallRequestMs) keyframe();
}
let hold = emptyVideoHold, holdTimer: ReturnType<typeof setTimeout> | undefined;
function updateHold(event: HoldEvent): void {
  const now = performance.now(), hadDeadline = hold.deadline !== null;
  const result = videoHold(hold, event, now); hold = result.state;
  clearTimeout(holdTimer);
  if (result.clear && context) { context.fillStyle = '#000'; context.fillRect(0, 0, canvas.width, canvas.height); }
  if (event === 'end') notice({ type: 'ended' });
  else if (event !== 'frame' && (hadDeadline || hold.deadline !== null)) notice({ type: 'hold', active: holdingVideo(hold, now) });
  const deadline = [hold.deadline, hold.clearAt].filter((at): at is number => at !== null && at > now);
  if (deadline.length) holdTimer = setTimeout(() => updateHold('tick'), Math.min(...deadline) - now);
}
function clearDecoder(reason: RenderDropReason = 'renderResetFrames'): void {
  if (decoder) decoderResets++;
  playing = false;
  generation++;
  if (decoderRun) decoderRun.reason = reason;
  decoderRun = null;
  if (decoder && decoder.state !== 'closed') decoder.close();
  decoder = null; waiting = true;
  decodeMs = null; decodedLatencyMs = null; renderedLatencyMs = null;
  for (const values of pending.values()) dropped += values.length;
  pending.clear();
  for (const item of frames) discardFrame(item.frame, reason);
  frames = [];
  dropped += held.length; held = []; decoderLead = 0;
  presented = null; newestPtsUs = null; smart.restart();
}
function startDecoder(): void {
  if (!config || !visible || !active) return;
  const fence = generation;
  const run = { reason: 'renderResetFrames' as RenderDropReason }; decoderRun = run;
  try {
    decoder = new VideoDecoder({
      output(frame) {
        output++;
        if (fence !== generation) { discardFrame(frame, run.reason); return; }
        const values = pending.get(frame.timestamp), meta = values?.shift();
        if (values?.length === 0) pending.delete(frame.timestamp);
        if (!visible || !active) { discardFrame(frame, 'renderInactiveFrames'); return; }
        if (!meta) { discardFrame(frame, 'renderResetFrames'); return; }
        progressAt = performance.now();
        const now = nowUs();
        decodeMs = Number(now - meta.submittedUs) / 1000;
        decodeSamples.push(decodeMs);
        decodedLatencyMs = latencyMs(now, meta.relayUs, offsetUs);
        // [local PoC patch] 节流启用时要允许几帧同时排队（摊开成簇到达的帧），且不按 late 丢弃
        let next = presenter
          ? renderQueuePolicy(frames, { frame, relayUs: meta.relayUs }, Math.max(queueDepth, 6), () => false)
          : renderQueuePolicy(frames, { frame, relayUs: meta.relayUs }, queueDepth, late);
        next.skipped.forEach(discard);
        // [local PoC patch] 最新帧优先：新帧一到就把还没上屏的旧帧全丢掉，屏幕上永远只有最新状态
        if (latestOnly) {
          while (next.frames.length > 1) { discard(next.frames.shift()!); staleDropped++; }
        }
        frames = next.frames;
        if (params.paced) pump();
        scheduleRender();
      },
      error() { if (fence === generation) { decoderErrors++; recover(); } },
    });
    decoder.configure(config);
  } catch (e) {
    decoderErrors++;
    updateHold('interrupt'); clearDecoder(); notice({ type: 'status', text: `Decoder unavailable: ${String(e)}` }); keyframe();
  }
}
function recover(): void { updateHold('interrupt'); clearDecoder(); startDecoder(); keyframe(true); }
function backlogMs(): number {
  return newestPtsUs === null || !frames.length ? 0 : (newestPtsUs - frames[0].frame.timestamp) / 1000;
}
function render(): void {
  renderPending = false;
  // A render stall can make the queued frame late while it waits; show its successor instead.
  // [local PoC patch] 节流期间"排队等待"会被 late() 判成迟到 → 把等在网格上的帧全丢掉。
  // 节流启用时不做这层丢弃，交给 Presenter 的 catchUp 兜底。
  // [local PoC patch] 最新帧优先：出帧时若排着多帧，只用最新的那帧（老的直接丢，不再"按顺序慢慢演"）
  if (latestOnly && frames.length > 1) {
    while (frames.length > 1) { discard(frames.shift()!); staleDropped++; }
  }
  if (!presenter && frames.length > 1 && late(frames[0])) discard(frames.shift()!);
  const now = performance.now();
  // [local PoC patch] 展示节流优先于 QUALITY 的 paceDue：按 iPhone pts 网格把成簇到达的帧摊开
  if (presenter && frames.length) {
    const pts = frames[0].frame.timestamp;
    const target = presenter.target(now, pts);
    if (target - now > 2) { scheduleAt(target - now); return; }
  } else if (params.paced && frames.length && !paceDue(now, presented, frames[0].frame.timestamp, backlogMs())) { scheduleRender(); return; }
  const item = frames.shift();
  if (!item) return;
  try {
    if (!context || !visible || !active || !format) { skipped++; renderDrops.renderInactiveFrames++; return; }
    const crop = pictureSource(item.frame.displayWidth, item.frame.displayHeight, viewArea);
    const r = videoRect(canvas.width, canvas.height, crop.width, crop.height, fit);
    context.fillStyle = '#000'; context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(item.frame, crop.x, crop.y, crop.width, crop.height, r.x, r.y, r.width, r.height);
    fillCorners(r);   // [local PoC patch] CarPlay 自带的四角圆角：用内侧颜色补掉缺角
    presented = { at: now, ptsUs: item.frame.timestamp };
    if (lastFlushAt && tapLatency.firstDrawMs === null) tapLatency.firstDrawMs = Math.round(now - lastFlushAt);
    const resumed = hold.deadline !== null;
    updateHold('frame');
    if (restartSession === null && (!playing || resumed)) { playing = true; notice({ type: 'playing' }); }
    sessionRendered = true; rendered++; renderedLatencyMs = latencyMs(nowUs(), item.relayUs, offsetUs);
    lastRenderAt = now;   // [local PoC patch] 有画面真正上屏，卡住计时归零
    if (renderedLatencyMs !== null) renderSamples.push(renderedLatencyMs);
    // [local PoC patch] 实测延迟与出帧间隔：节流开关与否都记录，便于 A/B
    {
      const drawnPts = item.frame.timestamp;
      const arrivedAt = arrivalByPts.get(drawnPts);
      if (arrivedAt !== undefined) {
        presentLatencyMs.push(now - arrivedAt);
        if (presentLatencyMs.length > 300) presentLatencyMs.splice(0, 150);
        arrivalByPts.delete(drawnPts);
      }
      if (lastDrawAt) { drawGapsMs.push(Math.round(now - lastDrawAt)); if (drawGapsMs.length > 300) drawGapsMs.splice(0, 150); }
      lastDrawAt = now;
      presenter?.noteDraw(now, drawnPts);
    }
  } finally {
    item.frame.close();
    if (params.paced) pump();
    if (frames.length) scheduleRender();
  }
}
// [local PoC patch] 按需在指定毫秒后再次尝试出帧（节流用）
// [local PoC patch] 取缩略图并算差分比例（只在遮罩期间调用，成本可忽略）

/**
 * [local PoC patch — not upstream] CarPlay 自己会把屏幕四角画成圆角，圆角外侧是一圈浅色的
 * 缺口/高光边；车机窗口还有一层自己的圆角、半径通常更大更钝，两层并存时特别难看。
 * 做法：把 CarPlay 那四个缺角用「圆角内侧的颜色」补平（就是用户要的效果），只留下外层窗口的圆角。
 *
 * 两处实测教训（都是踩过的坑，别再改回去）：
 *  1) 半径不能猜：弧上离角落最近的像素约 13.5px、沿两条边切到 31px ⇒ 真实半径 ≈ 32px
 *     = 画面短边的 4.2%。按 3.3% 猜会在弧线处留一圈亮边（"填了但不完整"）。
 *  2) 不要用"整块拉伸"去填：源块会取到附近的高光/亮部，补出来的角变成一道亮弧。
 */
let cornerRadiusPct = 4.2;   // 圆角半径 = 画面短边 4.2%（实测 R≈32px@762）

/** 四个角的补填色（用户口径：取圆角内侧像素的颜色，直接填）。 */
let cornerColors: Rgb[] | null = null;
let cornerColorsAt = 0;

/** 一小块的平均色。 */
function patchColor(ctx: OffscreenCanvasRenderingContext2D, x: number, y: number, size = 6): Rgb {
  const px = Math.min(Math.max(0, Math.round(x)), Math.max(0, ctx.canvas.width - size));
  const py = Math.min(Math.max(0, Math.round(y)), Math.max(0, ctx.canvas.height - size));
  const data = ctx.getImageData(px, py, size, size).data;
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < data.length; i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; }
  const n = data.length / 4;
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

/**
 * 四个角各取"圆角内侧"那一小块的颜色。
 * 取样点固定在弧的内侧一点（沿对角线 offset = R·0.414 + 6）——就是画面紧贴圆角处的颜色，
 * 不做中位数、不挑最暗最亮、不搞镜像。用户要的就是这件事。
 */
function cornerFillColors(ctx: OffscreenCanvasRenderingContext2D, rect: { x: number; y: number; width: number; height: number }, radius: number): Rgb[] {
  // 取样点是"离角落这么远"——不是"离圆心这么远"。弧上离角最近的距离是 R·0.414，
  // 再加 6px 就是紧贴圆角内侧的那一块（实测 R=32 时为 19px）。
  const inside = Math.round(radius * 0.414) + 6;
  const corners: { x: number; y: number; sx: 1 | -1; sy: 1 | -1 }[] = [
    { x: rect.x, y: rect.y, sx: 1, sy: 1 },                                              // 左上
    { x: rect.x + rect.width - 1, y: rect.y, sx: -1, sy: 1 },                            // 右上
    { x: rect.x, y: rect.y + rect.height - 1, sx: 1, sy: -1 },                           // 左下
    { x: rect.x + rect.width - 1, y: rect.y + rect.height - 1, sx: -1, sy: -1 },         // 右下
  ];
  return corners.map(corner => patchColor(ctx, corner.x + corner.sx * inside, corner.y + corner.sy * inside));
}

function fillCorners(rect: { x: number; y: number; width: number; height: number }): void {
  const ctx = context;
  if (!ctx || cornerRadiusPct <= 0) return;
  // 纯视觉修饰：任何异常都不许影响主渲染路径，出错就把功能整体关掉。
  try {
    const short = Math.min(rect.width, rect.height);
    const radius = Math.max(2, Math.round((short * cornerRadiusPct) / 100));
    if (radius * 2 >= short) return;
    const now = performance.now();
    if (!cornerColors || now - cornerColorsAt > 250) {
      cornerColors = cornerFillColors(ctx, rect, radius);
      cornerColorsAt = now;
    }
    // 曲边三角形：尖角 = 画面角（不向外加厚度），两条直边比圆角半径长一点（1.35R），
    // 曲边用一条二次贝塞尔，**控制点就是尖角**——这样曲边只会比原弧深入 ~2px
    // （原弧离角最近 0.414R≈13px，这条曲边中段 ≈15.5px），刚好把边缘那圈高光盖掉，
    // 又不会像"过两个腿端的圆弧"那样反过来盖不满。
    // 直边长度直接决定曲边深入多少：曲边中段离角 = 0.354 × legEnd。
    // 原弧（= CarPlay 那圈亮边）离角 0.414R≈13px，所以 legEnd 必须让曲边落在它外侧
    // 至少几像素，否则填充边界正好压在亮边上，留一条 1px 亮缝（实测 index 11 处亮度 79→109）。
    const legEnd = Math.round(radius * 1.7);
    const centers = cornerCenters(rect, radius);
    for (let index = 0; index < centers.length; index++) {
      const center = centers[index], color = cornerColors[index];
      const toCanvas = (u: number, v: number): [number, number] => [center.cx + center.sx * u, center.cy + center.sy * v];
      const tip = toCanvas(-radius, -radius);                 // 尖角 = 画面角
      const legA = toCanvas(legEnd - radius, -radius);        // 沿一条边伸出
      const legB = toCanvas(-radius, legEnd - radius);        // 沿另一条边伸出
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(tip[0], tip[1]);
      ctx.lineTo(legA[0], legA[1]);
      ctx.quadraticCurveTo(tip[0], tip[1], legB[0], legB[1]);
      ctx.closePath();
      ctx.fillStyle = `rgb(${color[0]},${color[1]},${color[2]})`;
      ctx.fill();
      ctx.restore();
    }
  } catch { cornerRadiusPct = 0; }
}
// [local PoC patch] 自动判定点击遮罩该盖多久：等到画面不再变化（或到上限）就通知主线程收起
function watchTapSettle(fromAt: number): void {
  if (settleTimer !== null) { clearInterval(settleTimer); settleTimer = null; }
  let holdNotified = false;
  settleTimer = setInterval(() => {
    const heldFor = performance.now() - (lastFlushAt ?? 0);
    if (!holdNotified && !sawTransition && heldFor >= 1200) { holdNotified = true; notice({ type: 'tapWaiting', ms: Math.round(heldFor) }); }
    const now = performance.now(), elapsed = now - fromAt;
    let done = false, settled = false;
    if (elapsed >= SETTLE_MAX_MS) { done = true; settled = false; }
    // ① 帧到达静默（目的界面完全静止）
    // 静默判定要求已收到 ≥3 帧：转场期间帧很稀疏（实测 7–16fps，间隔 p90 235ms），只看一两帧容易提前收起
    else if (tapLatency.frames >= 3 && elapsed >= SETTLE_MIN_MS && now - lastArrivalAt >= SETTLE_GAP_MS) { done = true; settled = true; }
    if (!done) return;
    if (settleTimer !== null) { clearInterval(settleTimer); settleTimer = null; }
    tapLatency.settleMs = Math.round(elapsed);
    tapLatency.transitionMs = sawTransition ? transitionAtMs : null;
    tapLatency.settleReason = elapsed >= SETTLE_MAX_MS ? 'cap'
      : (!sawTransition ? (elapsed >= TAP_NOOP_MS ? 'no-op' : 'hold-timeout')
      : 'arrival-quiet');
    notice({ type: 'tapSettled', ms: Math.round(elapsed), settled });
  }, 60);
}

// [local PoC patch] 节流诊断快照（percentile 用上游已有的实现，先排序再取）
function pacingPercentile(values: number[], fraction: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return percentile(sorted, fraction) ?? null;
}
function pacingDiagnostics() {
  return {
    enabled: presenter !== null,
    delayMs: presenter?.delayMs ?? 0,
    lateRatio: presenter?.lateRatio ?? 0,
    presentLatencyP50Ms: pacingPercentile(presentLatencyMs, 0.5),
    presentLatencyP90Ms: pacingPercentile(presentLatencyMs, 0.9),
    drawGapP50Ms: pacingPercentile(drawGapsMs, 0.5),
    drawGapsMs: drawGapsMs.slice(-60),
    presentLatencyMs: presentLatencyMs.slice(-60),
  };
}
function scheduleAt(ms: number): void {
  if (renderPending) return;
  renderPending = true;
  setTimeout(render, Math.max(1, Math.min(120, Math.round(ms))));
}
function scheduleRender(): void {
  if (renderPending) return;
  renderPending = true;
  if (typeof scope.requestAnimationFrame === 'function') scope.requestAnimationFrame(render);
  // Timer fallback approximates a refresh when worker animation callbacks are unavailable.
  else setTimeout(render, 1000 / (hello.displays[0]?.refreshHz || 60));
}
async function applyFormat(next: VideoFormat | null): Promise<void> {
  if (sameVideoFormat(format, next)) return;
  updateHold('replace');
  clearDecoder(); config = null; format = next;
  notice({ type: 'format', format });
  if (!next) return;
  await configureFormat(next);
}
async function configureFormat(next: VideoFormat): Promise<void> {
  const fence = generation;
  try {
    if (typeof VideoDecoder === 'undefined') throw new Error('WebCodecs is unavailable');
    // [local PoC patch — not upstream] 先要硬件解码；宿主真的没有硬件解码器时才退到软件。
    // 这里在 Worker 里，拿不到 localStorage，所以固定走探测顺序（主线程不需要传参）。
    let candidate: VideoDecoderConfig | null = null, result: VideoDecoderSupport | null = null;
    for (const acceleration of HARDWARE_PREFERENCE) {
      const attempt = videoDecoderConfig(next, acceleration);
      const support = await VideoDecoder.isConfigSupported(attempt);
      if (fence !== generation) return;
      if (support.supported) { candidate = attempt; result = support; break; }
    }
    if (!candidate || !result) throw new Error(`Unsupported codec ${next.codecString}`);
    notice({ type: 'status', text: `decoder ${candidate.hardwareAcceleration} ${next.codecString} ${next.width}x${next.height}` });
    config = result.config ?? candidate; startDecoder(); keyframe();
  } catch (e) { if (fence === generation) notice({ type: 'status', text: String(e) }); }
}
function touch(contacts: Parameters<typeof encodeTouch>[0]): void {
  if (!ready || socket?.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > 65536) { socket.close(1013, 'Input backpressure'); return; }
  const bytes = encodeBinary({ kind: BinaryKind.Touch, stream: SCREEN, flags: 0, sequence, ptsUs: 0n, senderClockUs: nowUs() }, encodeTouch(contacts));
  sequence = (sequence + 1) >>> 0;
  socket.send(bytes.buffer as ArrayBuffer);
}
function session(next: import('../protocol/json').SessionState): void {
  if (restartSession !== null && (next.id !== restartSession || next.phase !== 'ACTIVE')) restartSession = null;
  const changed = sessionId !== null && sessionId !== next.id;
  if (changed || next.phase === 'ENDED') sessionRendered = false;
  active = next.phase === 'ACTIVE'; sessionId = next.id;
  if (changed || next.phase === 'ENDED') clearAudio();
  if (next.phase === 'ENDED') updateHold('end');
  else if (changed || !active) updateHold(changed ? 'replace' : 'interrupt');
  if (changed || !active) {
    touch([]); clearDecoder(active ? 'renderResetFrames' : 'renderInactiveFrames');
    if (changed || next.phase === 'ENDED') { config = null; format = null; notice({ type: 'format', format: null }); }
  }
  if (active && !decoder && format) {
    if (config) { startDecoder(); keyframe(); }
    else void configureFormat(format);
  }
  notice({ type: 'status', text: next.phase === 'CONNECTING' && next.reason?.startsWith('startup/') ? next.reason : next.phase });
}
function control(message: JsonMessage): void {
  switch (message.type) {
    case 'host-ui': if (ready && hostUiSupported) notice(message); break;
    case 'display-settings': if (ready && displaySettingsSupported) notice(message); break;
    case 'view-area': if (ready && viewAreaSupported) { viewArea = message; notice(message); } break;
    case 'welcome':
      hostUiSupported = message.features?.includes('host-ui') === true;
      viewArea = undefined; displaySettingsSupported = message.features?.includes('display-settings') === true; viewAreaSupported = message.features?.includes('view-area') === true;
      ready = true; retry = 0; resetMetrics(); if (receiverInfo) send(receiverInfo);
      notice({ features: message.features, receiverBuild: message.receiverBuild, relay: message.relay, type: 'welcome', sourceUrl: message.sourceUrl, token: sentHelloToken, ...(message.plugins ? { plugins: message.plugins } : {}) });
      session(message.session); break;
    case 'session': session(message.session); break;
    case 'audio-format': if (ready) audioFormat(message.stream, message.format); break;
    case 'mic':
      if (!message.request && mic?.stream !== message.stream) break;
      stopMic();
      if (ready && message.request && hello.microphone) {
        mic = { stream: message.stream, request: message.request, token: ++micToken }; micPts = nowUs();
        notice({ type: 'mic', ...mic });
      }
      break;
    case 'video-format': if (ready && message.screen === SCREEN) void applyFormat(message.format); break;
    case 'ping': {
      const t1 = nowUs(); send({ type: 'pong', t0Us: message.t0Us, t1Us: t1.toString(), t2Us: nowUs().toString() }); break;
    }
    case 'pong': {
      lastPongAt = performance.now(); hasPong = true;   // [local PoC patch] 活体证据
      const sent = pings.get(message.t0Us); if (sent === undefined) break;
      pings.delete(message.t0Us);
      const sample = clockSample(sent, BigInt(message.t1Us), BigInt(message.t2Us), nowUs());
      if (sample && (rttUs === null || sample.rttUs <= rttUs || performance.now() - clockSampleAt > 30000)) {
        offsetUs = sample.offsetUs; rttUs = sample.rttUs; clockSampleAt = performance.now();
      }
      break;
    }
    case 'error': notice({ type: 'status', text: `${message.code}: ${message.message}` }); break;
  }
}
function pendingCount(): number {
  let count = 0;
  for (const values of pending.values()) count += values.length;
  return count;
}
function decodePressure(): number { return (decoder?.decodeQueueSize ?? 0) + held.length; }
// [local PoC patch — not upstream] 最近一次真正渲染出画面的时刻，供"真卡住"判定使用
let lastRenderAt = performance.now();
/** Returns false when the frame was dropped instead; the decoder then waits for a key frame. */
function submit(item: Encoded): boolean {
  if (!decoder || decoder.state !== 'configured') { dropped++; return false; }
  // At most eight small metadata entries; no video payload or pixel copies here.
  // Bound metadata independently of decodeQueueSize, which excludes decoder-internal frames.
  // [local PoC patch — not upstream] 拥塞时只丢帧并置 waiting，不再每次都要关键帧；
  // 由 requestIfStalled() 在真的卡住时才发一次请求。
  if (pendingCount() >= 8) { dropped++; waiting = true; return false; }
  if (!pending.size) progressAt = performance.now();
  const values = pending.get(item.timestamp) ?? [];
  values.push({ submittedUs: nowUs(), relayUs: item.relayUs }); pending.set(item.timestamp, values);
  try {
    decoder.decode(new EncodedVideoChunk({ type: item.key ? 'key' : 'delta', timestamp: item.timestamp, data: item.data }));
    submitted++; maxDecodeQueue = Math.max(maxDecodeQueue, decoder.decodeQueueSize);
    const pressure = dropPolicy(waiting, false, decodePressure(), false, false, params.maxDecodeQueue);
    waiting = pressure.waiting;
    if (pressure.requestKeyframe) keyframe();
    return true;
  }
  catch { decoderErrors++; recover(); return false; }
}
/** Quality feeds the decoder only while few decoded frames are outstanding, so held frames stay encoded. */
function pump(): void {
  const now = performance.now();
  if (held.length && !frames.length && pending.size && decoderLead < 4 && now - progressAt > DECODER_STALL_MS) { decoderLead++; progressAt = now; }
  while (held.length && pendingCount() + frames.length <= params.maxDepth + decoderLead) {
    if (!submit(held.shift()!)) { dropped += held.length; held = []; }
  }
}
// [local PoC patch — not upstream] 诊断：视频帧到达间隔环形缓冲。
// "动画像幻灯片"要先分清是"帧数不够"还是"节奏忽快忽慢"——1 秒平均 fps 分不出来，间隔能分出来。
const arrivalGapsMs: number[] = [];
const arrivalBytes: number[] = [];
// [local PoC patch] 带时间戳的到达日志：便于按"点击时刻"切出动画窗口做精确统计
const arrivalLog: { t: number; gap: number; bytes: number; pts: number }[] = [];
// [local PoC patch] 展示节流：到达时刻按 pts 索引，用于量"到达→上屏"的实际延迟
let presenter: Presenter | null = null;
// [local PoC patch] 最新帧优先：点击/转场时优先保证"到动作完成的总时长"，丢掉中间过时帧
let latestOnly = false;
let staleDropped = 0;
// [local PoC patch] 点击→首帧到达/上屏 的实测延迟（flush 命令即"点击"时刻，同一进程时钟）
let lastFlushAt = 0;
// [local PoC patch] 自动判定遮罩时长：点击后画面停止变化（连续 SETTLE_GAP_MS 无新帧）即视为转场结束
let settleTimer: ReturnType<typeof setInterval> | null = null;
const SETTLE_GAP_MS = 300, SETTLE_MIN_MS = 500, SETTLE_MAX_MS = 4000;
// [local PoC patch] 点击后手机"沉默"不等于"没切换"：拉起 App 往往先静默数秒才发第一帧转场帧。
// 所以沉默期一律继续等（上限 TAP_HOLD_MAX_MS），只有"帧在到但画面没变"才认定为空点击。
const TAP_HOLD_MAX_MS = 6000;
const TAP_NOOP_MS = 700;
// [local PoC patch] 关键修正：点击后手机常常先"沉默"一段（正在拉起 App），真正的转场帧之后才来。
// 所以必须先"看到转场真的开始了"（画面出现大幅变化）才允许收起遮罩，否则遮罩会盖在空气上。
// 阈值取低一些：误判成"有转场"只会让遮罩多盖一会儿（有 settle+上限兜底），
// 漏判会让遮罩盖在空气上——用户实测抱怨的正是后者，所以宁可敏感。
const NO_TRANSITION_MS = 1200;     // 到点还没有任何大幅变化 → 认定这次点击没有引发画面变化
// [local PoC patch] 内容差分：遮罩期间对每帧取 64×36 缩略图做像素差分，
// 用"画面变化幅度"判断转场有没有结束 —— 光看"帧到没到"在目的界面自己在动时会误判。
let sawTransition = false, transitionAtMs = 0;
let tapLatency: { firstArrivalMs: number | null; firstDrawMs: number | null; frames: number; settleMs?: number; settleReason?: string; transitionMs?: number | null } = { firstArrivalMs: null, firstDrawMs: null, frames: 0 };
const arrivalByPts = new Map<number, number>();
const presentLatencyMs: number[] = [];
const drawGapsMs: number[] = [];
let lastDrawAt = 0;
let lastArrivalAt = 0;
function media(data: ArrayBuffer): void {
  const { header, payload } = decodeBinary(new Uint8Array(data));
  if (ready && header.kind === BinaryKind.Audio) { audioPacket(header.stream, payload, header.ptsUs); return; }
  if (!ready || header.kind !== BinaryKind.Video || header.stream !== SCREEN) return;
  videoReceived++;
  framesSeen++;
  const arrivedAt = performance.now();
  const gapSinceLast = lastArrivalAt ? arrivedAt - lastArrivalAt : 0;
  if (lastArrivalAt) { arrivalGapsMs.push(Math.round(gapSinceLast)); if (arrivalGapsMs.length > 240) arrivalGapsMs.splice(0, 120); }
  lastArrivalAt = arrivedAt;
  // 差分关闭时的转场判据：点击后先静默 ≥300ms、随后帧重新出现 ⇒ 视为转场已经开始
  if (lastFlushAt && !sawTransition && tapLatency.frames > 0 && gapSinceLast >= SETTLE_GAP_MS) {
    sawTransition = true;
    transitionAtMs = Math.round(arrivedAt - lastFlushAt);
  }
  arrivalBytes.push(payload.length); if (arrivalBytes.length > 240) arrivalBytes.splice(0, 120);
  // pts = iPhone 打在屏流头里的帧时间（µs）。它的差分告诉我们"手机到底跳了哪些帧"。
  if (lastFlushAt && tapLatency.frames === 0) tapLatency.firstArrivalMs = Math.round(arrivedAt - lastFlushAt);
  tapLatency.frames++;
  const ptsNum = Number(header.ptsUs);
  arrivalLog.push({ t: Math.round(arrivedAt), gap: arrivalGapsMs.length ? arrivalGapsMs[arrivalGapsMs.length - 1] : 0, bytes: payload.length, pts: ptsNum });
  if (Number.isSafeInteger(ptsNum) && ptsNum > 0) {
    arrivalByPts.set(ptsNum, arrivedAt);
    if (arrivalByPts.size > 600) { const first = arrivalByPts.keys().next(); if (!first.done) arrivalByPts.delete(first.value); }
  }
  if (arrivalLog.length > 400) arrivalLog.splice(0, 200);
  if (!active || !visible) { dropped++; return; }
  const timestamp = Number(header.ptsUs);
  if (mode === 'SMART' && Number.isSafeInteger(timestamp)) smart.arrival(performance.now(), timestamp);
  if (!decoder || decoder.state !== 'configured') { dropped++; return; }
  const key = !!(header.flags & KEYFRAME), recovering = waiting;
  const decision = dropPolicy(waiting, key, decodePressure(), !!(header.flags & GAP), false, params.maxDecodeQueue);
  waiting = decision.waiting;
  if (decision.requestKeyframe) keyframe();
  if (!decision.decode) { dropped++; return; }
  if (!Number.isSafeInteger(timestamp)) { dropped++; waiting = true; keyframe(); return; }
  newestPtsUs = timestamp;
  const item: Encoded = { timestamp, key, data: payload, relayUs: header.senderClockUs };
  if (!params.paced) { submit(item); return; }
  // The key frame that ends a drop makes older held frames stale.
  if (recovering) { dropped += held.length; held = []; }
  held.push(item); pump();
}
let sentHelloToken = '';
/**
 * [local PoC patch — not upstream] 弃掉一条已经死掉的连接并立刻重连。
 * 不依赖 onclose：半开连接上浏览器根本不会触发 onclose，这正是"失去点击响应只能靠刷新"的成因。
 */
function abandonStaleSocket(): void {
  const stale = socket;
  socket = null;
  hasPong = false; lastPongAt = performance.now();   // 同一条连接只触发一次
  try { stale?.close(4000, 'stale'); } catch { }
  notice({ type: 'status', text: 'Connection stale; reconnecting…' });
  notice({ type: 'retry', delayMs: 300, attempt: retry + 1 });
  updateHold('interrupt');
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, 300);
}
/** [local PoC patch — not upstream] 建立/重建音频专用连接。 */
function connectAudio(): void {
  if (stopped || !audioRoles || audioSocket) return;
  const current = new WebSocket(url);
  audioSocket = current;
  current.binaryType = 'arraybuffer';
  current.onopen = () => {
    if (audioSocket !== current) return;
    audioRetry = 0; audioHasPong = false; audioLastPongAt = performance.now();
    current.send(JSON.stringify(audioHello()));
  };
  current.onmessage = event => {
    if (audioSocket !== current) return;
    audioMsgs++; audioLastMsgAt = performance.now();
    // 音频连接的字节同样计入吞吐统计，否则 wsBytesPerSecond 只反映视频那条连接。
    wsBytes += typeof event.data === 'string' ? new TextEncoder().encode(event.data).length : event.data.byteLength ?? 0;
    try {
      if (typeof event.data === 'string') {
        const message = parseMessage(event.data, 'relay-to-client');
        // 只处理音频需要的控制消息，其余（welcome/session/display…）一概忽略，
        // 免得第二条连接扰动主连接的状态机。
        if (message.type === 'audio-format') control(message);
        else if (message.type === 'ping') current.send(JSON.stringify({ type: 'pong', t0Us: message.t0Us, t1Us: nowUs().toString(), t2Us: nowUs().toString() }));
        else if (message.type === 'pong') { audioLastPongAt = performance.now(); audioHasPong = true; }
      } else if (event.data instanceof ArrayBuffer) media(event.data);
    } catch { }
  };
  current.onerror = () => { };
  current.onclose = event => {
    if (audioSocket !== current) return;
    audioSocket = null;
    clearAudio();
    // 1008/4401：中继不接受 hello.media（老版本或策略拒绝）⇒ 退回单连接，音频回到主连接。
    if (event?.code === 1002 || event?.code === 1008 || event?.code === 4401) {
      if (event?.code === 4401) return;   // 配对问题走主连接处理，别在这里退化成单连接
      audioRoles = false;
      notice({ type: 'status', text: 'Audio link rejected; using one connection' });
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(hello));
      return;
    }
    if (stopped || !audioRoles) return;
    const delay = Math.min(30000, 500 * 2 ** Math.min(audioRetry++, 6)) * (0.8 + Math.random() * 0.4);
    notice({ type: 'status', text: `Audio link lost; reconnecting…` });
    audioTimer = setTimeout(connectAudio, delay);
  };
}
function connect(): void {
  if (stopped) return;
  sessionRendered = false; hostUiSupported = false;
  if (active) updateHold('interrupt');
  active = false; clearDecoder();
  ready = false; viewArea = undefined; displaySettingsSupported = false; viewAreaSupported = false; notice({ type: 'display-disconnected' });
  notice({ type: 'status', text: 'Connecting…' });
  const current = new WebSocket(url); socket = current; current.binaryType = 'arraybuffer';
  current.onopen = () => {
    if (socket === current) {
      lastPongAt = performance.now(); hasPong = false;
      openedAt = performance.now();
      sentHelloToken = hello.token; send(mainHello()); send({ type: 'pause', screen: SCREEN, paused: !visible });
      connectAudio();
    }
  };
  current.onmessage = event => {
    if (socket !== current) return;
    mainMsgs++; mainLastMsgAt = performance.now();
    wsBytes += typeof event.data === 'string' ? new TextEncoder().encode(event.data).length : event.data.byteLength ?? 0;
    try {
      if (typeof event.data === 'string') control(parseMessage(event.data, 'relay-to-client'));
      else if (event.data instanceof ArrayBuffer) media(event.data);
    } catch (e) { updateHold('interrupt'); notice({ type: 'status', text: `Protocol error: ${String(e)}` }); current.close(1002, 'Invalid OXP-Web message'); }
  };
  current.onerror = () => { updateHold('interrupt'); notice({ type: 'status', text: 'Connection failed' }); };
  current.onclose = event => {
    if (socket !== current) return;
    sessionRendered = false; hostUiSupported = false;
    ready = false; viewArea = undefined; displaySettingsSupported = false; viewAreaSupported = false; notice({ type: 'display-disconnected' }); active = false; updateHold('interrupt'); clearAudio(); clearDecoder('renderInactiveFrames');
    offsetUs = null; rttUs = null; pings.clear(); lastKeyRequest = -Infinity;
    closeAudioSocket('main disconnected');
    // oxp-web reserves 4401 for pairing rejection. Generic 1008 policy closes retry, as on Kotlin.
    if (event?.code === 4401) {
      stopped = true; clearTimeout(holdTimer); hold = { ...hold, deadline: null, clearAt: null };
      notice({ type: 'rejected', token: sentHelloToken }); return;
    }
    // [local PoC patch] 老中继的 hello 校验不认 media 字段会用 1002 关闭：关掉独立音频后重连，
    // 避免新页面撞上旧中继时整条连接都建立不起来。
    if (audioRoles && event?.code === 1002) {
      audioRoles = false;
      notice({ type: 'status', text: 'Relay does not support a separate audio link; using one connection' });
    }
    notice({ type: 'status', text: 'Disconnected; reconnecting…' });
    if (!stopped) {
      const delay = Math.min(30000, 500 * 2 ** Math.min(retry++, 6)) * (0.8 + Math.random() * 0.4);
      notice({ type: 'retry', delayMs: delay, attempt: retry });
      reconnectTimer = setTimeout(connect, delay);
    }
  };
}
scope.onmessage = (event: MessageEvent<PageCommand>) => {
  const message = event.data;
  switch (message.type) {
    case 'display-settings': if (ready && displaySettingsSupported) send(message); break;
    case 'fullscreen-exit': if (ready) send(message); break;
    case 'audio-probe':
      void (async () => {
        let aac = false, opus = false;
        try { aac = !!(await audioCodecs.AudioDecoder?.isConfigSupported(aacConfig))?.supported; } catch { }
        // [local PoC patch — 音频转码] 中继可以把 LPCM 转成 Opus（1657 kbps → ~96 kbps）；
        // 先问浏览器支不支持，支持才在 hello 里声明 OPUS，否则保持 PCM 直通。
        // 注意：`isConfigSupported` 会撒谎（iOS Safari 对 opus 返回 true，但真 configure 时抛错），
        // 所以这里再做一次"真的建得起来吗"的探测，避免声明了 OPUS 之后解码器立刻错误、
        // 音频流被拆掉，用户只看到提示一闪而过然后彻底没声。
        try { opus = !!(await audioCodecs.AudioDecoder?.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 }))?.supported; } catch { }
        if (opus) opus = opusUsable();
        notice({ type: 'audio-support', aac, opus });
      })(); break;
    case 'audio-port':
      audioPort = message.port;
      audioPort.onmessage = ({ data }) => { if (data.type === 'audio-stats') { audioBufferedMs = data.bufferedMs; audioUnderruns = data.underruns; audioBuffers = data.streams;
        audioTrims = data.trims ?? 0; audioTrimmedFrames = data.trimmedFrames ?? 0; audioCrossfades = data.crossfades ?? 0; } }; break;
    // [local PoC patch] 最新帧优先开关
    case 'audioFade':
      audioPort?.postMessage({ type: 'fade', ms: Number(message.ms) || 0 });
      break;
    case 'cornerFill': cornerRadiusPct = Math.min(12, Math.max(0, Number(message.percent) || 0)); break;
    case 'latestOnly':
      latestOnly = !!message.enabled;
      break;
    // [local PoC patch] 点击瞬间清空积压，让下一帧立刻上屏
    case 'stallMs':
      stallRequestMs = Math.max(300, message.ms ?? 1500);
      break;
    case 'tapKeySuppress':
      tapKeySuppressMs = Math.max(0, message.ms ?? TAP_KEY_SUPPRESS_DEFAULT_MS);
      break;
    case 'flush':
      if (frames.length > 1) { while (frames.length > 1) { discard(frames.shift()!); staleDropped++; } }
      presenter?.reset();
      lastFlushAt = performance.now();
      tapLatency = { firstArrivalMs: null, firstDrawMs: null, frames: 0 };
      sawTransition = false; transitionAtMs = 0;
      watchTapSettle(lastFlushAt);
      break;
    // [local PoC patch] 展示节流开关（默认由主线程按 deployFlag 下发）
    case 'pacing':
      if (message.enabled) { presenter = new Presenter({ delayMs: message.delayMs ?? 90 }); }
      else presenter = null;
      presentLatencyMs.length = 0; drawGapsMs.length = 0; lastDrawAt = 0; arrivalByPts.clear();
      break;
    case 'mic-detach': micPort?.close(); micPort = null; break;
    case 'mic-port': {
      if (!mic || message.token !== mic.token) { message.port.close(); break; }
      micPort?.close(); micPort = message.port;
      micPort.onmessage = ({ data }) => {
        if (micPort !== message.port || !mic || data.token !== mic.token || message.token !== mic.token || !ready || socket?.readyState !== WebSocket.OPEN) return;
        const now = nowUs();
        if (now - micPts > 100000n || micPts - now > 100000n) micPts = now;
        const ptsUs = micPts; micPts += 20000n;
        if (socket.bufferedAmount > 65536) return;
        const payload = new Uint8Array(data.data);
        socket.send(encodeBinary({ kind: BinaryKind.Microphone, stream: mic.stream, flags: 0, sequence: sequence++ >>> 0,
          ptsUs, senderClockUs: now }, payload).buffer as ArrayBuffer);
      }; break;
    }
    case 'init':
      canvas = message.canvas; context = canvas.getContext('2d', { alpha: false });
      hello = message.hello; url = message.url;
      // [local PoC patch] 音频独立连接由页面开关控制（默认按 deployFlag oxp.audioLink 打开）
      audioRoles = message.audioLink === true;
      smart = new SmartDepth(message.queueDepth); queueDepth = smart.depth; setPlayback(playbackMode(hello.playback));
      connect(); break;
    case 'hello':
      restartChangesFrameRate = effectiveFrameRate(hello.displays[0]) !== effectiveFrameRate(message.hello.displays[0]);
      hello = message.hello; setPlayback(playbackMode(hello.playback));
      // [local PoC patch] 两条连接各自收到适合自己的 hello（音频连接不上报解码器/显示）
      if (ready) { send(mainHello()); sendAudio(audioHello()); }
      break;
    case 'restart': if (ready) { restartSession = restartChangesFrameRate ? sessionId ?? '0' : null; playing = false; send({ type: 'restart' }); } break;
    case 'fit': fit = message.fit; break;
    case 'pair': hello = { ...hello, token: message.token }; stopped = false; clearTimeout(reconnectTimer); connect(); break;
    case 'receiver-info': receiverInfo = message.info; if (ready) send(receiverInfo); break;
    case 'page-metrics': pageMetrics = message.metrics; break;
    case 'reconnect': {
      stopped = false; clearTimeout(reconnectTimer);
      const previous = socket; socket = null; previous?.close();
      updateHold('interrupt'); clearAudio(); clearDecoder();
      connect(); break;
    }
    case 'resize':
      if (canvas && (canvas.width !== message.width || canvas.height !== message.height)) {
        const saved = hold.frame && context ? new OffscreenCanvas(canvas.width, canvas.height) : null;
        saved?.getContext('2d')?.drawImage(canvas, 0, 0);
        canvas.width = message.width; canvas.height = message.height;
        if (saved) context?.drawImage(saved, 0, 0, canvas.width, canvas.height);
      } break;
    case 'touch': touch(message.contacts); break;
    case 'visibility':
      visible = message.visible;
      send({ type: 'pause', screen: SCREEN, paused: !visible });
      touch([]); clearDecoder(visible ? 'renderResetFrames' : 'renderInactiveFrames');
      if (visible) {
        // [local PoC patch] 判活基线重置：隐藏期间 ping/pong 会被浏览器节流，恢复可见时
        // lastPongAt 可能是几分钟前 → 下一次检查就会把两条连接一起判死（实测 20:22:30、20:29:59 各一次）。
        // 要求"可见之后重新收到过一次 pong"才有资格判死，宁可晚 15 秒发现真半开，也不误杀。
        lastPongAt = performance.now(); hasPong = false;
        audioLastPongAt = performance.now(); audioHasPong = false;
        lastKeyRequest = -Infinity;
        if (!config && format) void configureFormat(format); else { startDecoder(); keyframe(); }
      } break;
    case 'stop': updateHold('end'); clearAudio(); stopped = true; touch([]); clearTimeout(reconnectTimer); clearInterval(statsTimer); clearDecoder('renderInactiveFrames'); socket?.close(); closeAudioSocket('stop'); break;
  }
};
function resetMetrics(): void {
  statsAt = performance.now(); wsBytes = 0; videoReceived = 0; submitted = 0; output = 0;
  maxDecodeQueue = decoder?.decodeQueueSize ?? 0; decoderErrors = 0; decoderResets = 0;
  decodeSamples = []; renderSamples = []; previousRendered = rendered; previousDropped = dropped + skipped;
}
// [local PoC patch — not upstream] 每秒检查一次是否真的卡住，卡住才要关键帧（替代原来"一拥塞就要"）
setInterval(requestIfStalled, 500);
const statsTimer = setInterval(() => {
  // [local PoC patch — not upstream] 心跳：不管 ready 与否都发，主线程据此判断 worker 是否还活着
  notice({ type: 'worker-tick', atMs: performance.now(), ready,
    mainMsgs, audioMsgs, mainSilentMs: mainLastMsgAt ? Math.round(performance.now() - mainLastMsgAt) : -1,
    audioSilentMs: audioLastMsgAt ? Math.round(performance.now() - audioLastMsgAt) : -1 });
  // 上面四个数就是"两条连接各自还在不在被处理"的直接量：视频停摆但音频在进时，这两个数会立刻分开。
  // [local PoC patch — not upstream] 半开连接看门狗：反代/NAT 吞掉 FIN 时浏览器不会触发 onclose，
  // 页面会一直显示最后一帧、点按全部落空。用 ping/pong 判活，判死就主动弃连接重连，不必等人刷新。
  if (!stopped && socket && isSocketStale({ nowMs: performance.now(), lastPongMs: lastPongAt, hasPong,
    open: socket.readyState === WebSocket.OPEN, ready, visible })) abandonStaleSocket();
  // [local PoC patch] "开着却永远不 ready"：中继没会话时 WebSocket 能握上手（101）但永远不推 welcome，
  // 于是页面一直显示"无法连接"，既不触发 onclose 也没有 pong（ping 只在 ready 后发）—— 死局。
  // 实测 11-21 就这样卡了整晚，只能手动刷新。这里改成 30 秒收不到 welcome 就主动重连。
  if (!stopped && socket && socket.readyState === WebSocket.OPEN && !ready && openedAt > 0
    && performance.now() - openedAt > 30000) abandonStaleSocket();
  // [local PoC patch] 音频连接同样要判活：它半开时视频还在动，只有声音没了，最难自查。
  const audioOpen = audioSocket?.readyState === WebSocket.OPEN;
  if (audioOpen) sendAudio({ type: 'ping', t0Us: nowUs().toString() });
  if (!stopped && audioOpen && isSocketStale({ nowMs: performance.now(), lastPongMs: audioLastPongAt, hasPong: audioHasPong,
    open: true, ready, visible })) {
    const stale = audioSocket; audioSocket = null;
    try { stale?.close(4000, 'stale'); } catch { }
    clearAudio();
    notice({ type: 'status', text: 'Audio link stale; reconnecting…' });
    audioTimer = setTimeout(connectAudio, 300);
  }
  if (!ready) { resetMetrics(); return; }
  const t0 = nowUs();
  for (const [key, value] of pings) if (t0 - value > 10000000n) pings.delete(key);
  pings.set(t0.toString(), t0); send({ type: 'ping', t0Us: t0.toString() });
  if (mode === 'SMART') queueDepth = smart.evaluate();
  const now = performance.now(), seconds = Math.max(0.001, (now - statsAt) / 1000); statsAt = now;
  decodeSamples.sort((a, b) => a - b); renderSamples.sort((a, b) => a - b);
  const stats: Stats = { ...pageMetrics, ...renderDrops, wsBytesPerSecond: wsBytes / seconds, videoFramesPerSecond: videoReceived / seconds,
    decoderSubmittedPerSecond: submitted / seconds, decoderOutputPerSecond: output / seconds,
    decodeLatencyP50Ms: percentile(decodeSamples, 0.5), decodeLatencyP95Ms: percentile(decodeSamples, 0.95), decodeLatencyMaxMs: percentile(decodeSamples, 1),
    maxDecodeQueue, decoderErrors, decoderResets, renderedFps: (rendered - previousRendered) / seconds, droppedFrames: dropped + skipped - previousDropped,
    renderLatencyP50Ms: percentile(renderSamples, 0.5), renderLatencyP95Ms: percentile(renderSamples, 0.95), renderDepth: queueDepth,
    audioBufferedMs, audioUnderruns, audioTrims, audioTrimmedFrames, audioCrossfades, type: 'stats', screen: SCREEN, decodeMs, decodeQueue: decoder?.decodeQueueSize ?? 0,
    dropped, rendered, decodedLatencyMs, renderedLatencyMs, clockOffsetUs: offsetUs?.toString() ?? null, rttUs: rttUs?.toString() ?? null };
  const audio = [...audioDebug.values()].map(({ stream, packets, maxArrivalGapMs, decoderOutputs, maxDecoderOutputGapMs }) =>
    ({ stream, packets, maxArrivalGapMs, decoderOutputs, maxDecoderOutputGapMs }));
  for (const counters of audioDebug.values()) {
    counters.packets = 0; counters.maxArrivalGapMs = 0; counters.decoderOutputs = 0; counters.maxDecoderOutputGapMs = 0;
  }
  renderDrops = { renderSupersededFrames: 0, renderLateFrames: 0, renderResetFrames: 0, renderInactiveFrames: 0 };
  resetMetrics(); pageMetrics = {};
  if (active && sessionId !== null && sessionRendered) stats.session = sessionId; else delete stats.session;
  // [local PoC patch] 附带最近 60 个帧到达间隔（ms），供诊断帧率节奏
  send(stats); notice({ type: 'stats', stats, skipped, renderQueue: Math.max(0, frames.length - 1), queueDepth, playback: mode, audio, audioBuffers,
    frameGapsMs: arrivalGapsMs.slice(-60), frameBytes: arrivalBytes.slice(-60), arrivalLog: arrivalLog.slice(-240),
    pacingDiagnostics: pacingDiagnostics(), latestOnly, tapLatency, staleDropped, tapKeysSuppressed });
}, 1000);
