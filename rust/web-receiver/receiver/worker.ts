// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// Created by riko chen on 2026-10-14

import { videoDecoderConfig } from './video-config';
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
let audioBufferedMs: number | null = null, audioUnderruns = 0;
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
  audioStreams.clear(); endingAudio.clear(); audioDebug.clear(); audioBuffers = [];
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
    maxTargetMs: format.role === 'MEDIA' ? 1400 : 300 });   // [local PoC patch] 媒体缓冲上限 1.0→1.4s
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
    if (lastFlushAt && now - lastFlushAt <= TAP_HOLD_MAX_MS) sampleDiff(item.frame);   // 只在遮罩期间做差分（且默认关）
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
let cornerColors: Rgb[][] | null = null;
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
function cornerFillColors(ctx: OffscreenCanvasRenderingContext2D, rect: { x: number; y: number; width: number; height: number }, radius: number): Rgb[][] {
  // 取样点是"离角落这么远"——不是"离圆心这么远"。弧上离角最近的距离是 R·0.414，
  // 再加 6px 就是紧贴圆角内侧的那一块（实测 R=32 时为 19px）。
  const inside = Math.round(radius * 0.414) + 6;      // 紧贴圆角内侧
  const deeper = inside + Math.round(radius * 0.7);   // 再往画面里一档（跟壁纸渐变）
  const corners: { x: number; y: number; sx: 1 | -1; sy: 1 | -1 }[] = [
    { x: rect.x, y: rect.y, sx: 1, sy: 1 },                                              // 左上
    { x: rect.x + rect.width - 1, y: rect.y, sx: -1, sy: 1 },                            // 右上
    { x: rect.x, y: rect.y + rect.height - 1, sx: 1, sy: -1 },                           // 左下
    { x: rect.x + rect.width - 1, y: rect.y + rect.height - 1, sx: -1, sy: -1 },         // 右下
  ];
  return corners.map(corner => [
    patchColor(ctx, corner.x + corner.sx * inside, corner.y + corner.sy * inside),
    patchColor(ctx, corner.x + corner.sx * deeper, corner.y + corner.sy * deeper),
  ]);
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
    // 覆盖带：方框向外多盖 8px、"不填的圆"向内收 10px。
    // 圆角边缘自带一圈高光，它的切点（沿两条边、距角约 R 处）最容易残留成亮点，
    // 只有把覆盖带放宽才盖得住——实测 +4/-6 时左边仍能看到两点缝隙。
    const square = radius + 10;
    const inner = Math.max(1, Math.round(radius * 0.7));
    const centers = cornerCenters(rect, radius);
    for (let index = 0; index < centers.length; index++) {
      const center = centers[index], pair = cornerColors[index];
      const x = center.sx > 0 ? center.cx - radius : center.cx + radius - square;
      const y = center.sy > 0 ? center.cy - radius : center.cy + radius - square;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, square, square);
      ctx.arc(center.cx, center.cy, inner, 0, Math.PI * 2);   // 方形减一个圆 = 缺角
      ctx.clip('evenodd');
      // 两个取样点之间做线性渐变：壁纸是渐变的，单色会在弧线处留一条色差细线（"缝隙"）。
      const nearX = x + (center.sx > 0 ? 0 : square), nearY = y + (center.sy > 0 ? 0 : square);
      const farX = x + (center.sx > 0 ? square : 0), farY = y + (center.sy > 0 ? square : 0);
      const gradient = ctx.createLinearGradient(nearX, nearY, farX, farY);
      gradient.addColorStop(0, `rgb(${pair[0][0]},${pair[0][1]},${pair[0][2]})`);
      gradient.addColorStop(1, `rgb(${pair[1][0]},${pair[1][1]},${pair[1][2]})`);
      ctx.fillStyle = gradient;
      ctx.fillRect(x, y, square, square);
      ctx.restore();
    }
  } catch { cornerRadiusPct = 0; }
}
let tapDiffEnabled = false;   // 默认关：每帧 getImageData 会强制 GPU→CPU 同步，弱车机上足以拖慢触摸上报
let lastDiffSampleAt = 0;
function sampleDiff(frame: VideoFrame): void {
  if (!tapDiffEnabled) return;
  const t = performance.now();
  if (t - lastDiffSampleAt < 40) return;   // 限频：每帧 getImageData 会强制 GPU→CPU 同步，车机 WebView 上很贵
  lastDiffSampleAt = t;
  try {
    diffCanvas ??= new OffscreenCanvas(DIFF_W, DIFF_H);
    diffCtx ??= diffCanvas.getContext('2d', { willReadFrequently: true });
    if (!diffCtx) return;
    diffCtx.drawImage(frame, 0, 0, DIFF_W, DIFF_H);
    const now = diffCtx.getImageData(0, 0, DIFF_W, DIFF_H).data;
    const ratio = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
      let changed = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > DIFF_PIXEL) changed++;
      }
      return changed / (DIFF_W * DIFF_H);
    };
    baselineThumb ??= new Uint8ClampedArray(now);          // 点击后的第一帧作为基线
    // 转场开始 = 相对"点击时刻的画面"整屏变了（App 拉起多是渐变，逐帧比会低估）
    if (!sawTransition && ratio(baselineThumb, now) >= TRANSITION_DIFF) {
      sawTransition = true;
      transitionAtMs = lastFlushAt ? Math.round(performance.now() - lastFlushAt) : 0;
      baselineThumb = new Uint8ClampedArray(now);          // 转场期间重新取基线，避免把整段动画算成"还在变"
    }
    if (prevThumb) {
      lastDiffRatio = ratio(prevThumb, now);               // 逐帧差分 → 判断画面是否还在动
      staticRun = lastDiffRatio < DIFF_STATIC_RATIO ? staticRun + 1 : 0;
    }
    prevThumb = now;
  } catch { /* 诊断用途 */ }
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
    // ② 内容差分变小并连续两帧（目的界面自己在动，但转场已经结束）
    else if (tapLatency.frames >= 2 && elapsed >= SETTLE_MIN_MS && staticRun >= 2) { done = true; settled = true; }
    if (!done) return;
    if (settleTimer !== null) { clearInterval(settleTimer); settleTimer = null; }
    tapLatency.settleMs = Math.round(elapsed);
    tapLatency.transitionMs = sawTransition ? transitionAtMs : null;
    tapLatency.settleReason = elapsed >= SETTLE_MAX_MS ? 'cap'
      : (!sawTransition ? (elapsed >= TAP_NOOP_MS ? 'no-op' : 'hold-timeout')
      : (staticRun >= 2 ? 'content-static' : 'arrival-quiet'));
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
    const candidate = videoDecoderConfig(next);
    const result = await VideoDecoder.isConfigSupported(candidate);
    if (fence !== generation) return;
    if (!result.supported) throw new Error(`Unsupported codec ${next.codecString}`);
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
const TRANSITION_DIFF = 0.14;      // 相对点击时刻画面变化比例，超过即视为转场开始
const NO_TRANSITION_MS = 1200;     // 到点还没有任何大幅变化 → 认定这次点击没有引发画面变化
// [local PoC patch] 内容差分：遮罩期间对每帧取 64×36 缩略图做像素差分，
// 用"画面变化幅度"判断转场有没有结束 —— 光看"帧到没到"在目的界面自己在动时会误判。
const DIFF_W = 64, DIFF_H = 36, DIFF_PIXEL = 24, DIFF_STATIC_RATIO = 0.12;
let diffCanvas: OffscreenCanvas | null = null, diffCtx: OffscreenCanvasRenderingContext2D | null = null;
let prevThumb: Uint8ClampedArray | null = null;
let baselineThumb: Uint8ClampedArray | null = null;   // 点击时刻的画面，用来判断"整屏换了没有"
let staticRun = 0, lastDiffRatio: number | null = null;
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
function connect(): void {
  if (stopped) return;
  sessionRendered = false; hostUiSupported = false;
  if (active) updateHold('interrupt');
  active = false; clearDecoder();
  ready = false; viewArea = undefined; displaySettingsSupported = false; viewAreaSupported = false; notice({ type: 'display-disconnected' });
  notice({ type: 'status', text: 'Connecting…' });
  const current = new WebSocket(url); socket = current; current.binaryType = 'arraybuffer';
  current.onopen = () => {
    if (socket === current) { sentHelloToken = hello.token; send(hello); send({ type: 'pause', screen: SCREEN, paused: !visible }); }
  };
  current.onmessage = event => {
    if (socket !== current) return;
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
    // oxp-web reserves 4401 for pairing rejection. Generic 1008 policy closes retry, as on Kotlin.
    if (event?.code === 4401) {
      stopped = true; clearTimeout(holdTimer); hold = { ...hold, deadline: null, clearAt: null };
      notice({ type: 'rejected', token: sentHelloToken }); return;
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
      audioPort.onmessage = ({ data }) => { if (data.type === 'audio-stats') { audioBufferedMs = data.bufferedMs; audioUnderruns = data.underruns; audioBuffers = data.streams; } }; break;
    // [local PoC patch] 最新帧优先开关
    case 'audioFade':
      audioPort?.postMessage({ type: 'fade', ms: Number(message.ms) || 0 });
      break;
    case 'cornerFill': cornerRadiusPct = Math.min(12, Math.max(0, Number(message.percent) || 0)); break;
    case 'tapDiff':
      tapDiffEnabled = !!message.enabled;
      break;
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
      prevThumb = null; baselineThumb = null; staticRun = 0; lastDiffRatio = null; sawTransition = false; transitionAtMs = 0;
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
      smart = new SmartDepth(message.queueDepth); queueDepth = smart.depth; setPlayback(playbackMode(hello.playback));
      connect(); break;
    case 'hello':
      restartChangesFrameRate = effectiveFrameRate(hello.displays[0]) !== effectiveFrameRate(message.hello.displays[0]);
      hello = message.hello; setPlayback(playbackMode(hello.playback)); if (ready) send(hello); break;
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
        lastKeyRequest = -Infinity;
        if (!config && format) void configureFormat(format); else { startDecoder(); keyframe(); }
      } break;
    case 'stop': updateHold('end'); clearAudio(); stopped = true; touch([]); clearTimeout(reconnectTimer); clearInterval(statsTimer); clearDecoder('renderInactiveFrames'); socket?.close(); break;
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
    audioBufferedMs, audioUnderruns, type: 'stats', screen: SCREEN, decodeMs, decodeQueue: decoder?.decodeQueueSize ?? 0,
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
    pacingDiagnostics: pacingDiagnostics(), latestOnly, tapLatency, staleDropped, lastDiffRatio, tapKeysSuppressed });
}, 1000);
