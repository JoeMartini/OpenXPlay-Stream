// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// Created by riko chen on 2026-10-14

/** Streaming conversion with integer phase tracking and a causal low-pass filter for downsampling. */
export class Resampler {
  private readonly samples: Float32Array;
  private readonly kernels: Float32Array;
  private readonly taps: number;
  private readonly phases: number;
  private head = 0;
  private started = false;
  // Next source position relative to the newest sample, in target-rate units.
  private position: number;
  constructor(private readonly sourceRate: number, private readonly targetRate: number, alignDuration = false) {
    // Capture accounts for complete input durations; playback keeps its existing first-sample phase.
    this.position = alignDuration ? sourceRate : targetRate;
    const half = sourceRate > targetRate ? Math.ceil(24 * sourceRate / targetRate) : 0;
    this.taps = half ? 2 * half + 1 : 0;
    this.samples = new Float32Array(Math.max(2, this.taps + 1));
    let a = sourceRate, b = targetRate;
    while (b) { const remainder = a % b; a = b; b = remainder; }
    this.phases = Math.min(1024, targetRate / a);
    this.kernels = new Float32Array(this.taps * (this.phases + 1));
    // Cutoff is 90% of target Nyquist. Blackman gives a generous stopband;
    // scaling the length with the rate ratio keeps the transition width useful.
    const cutoff = 0.45 * targetRate / sourceRate;
    for (let phase = 0; half && phase <= this.phases; phase++) {
      let sum = 0;
      for (let k = 0; k < this.taps; k++) {
        const distance = k + phase / this.phases - half;
        const sinc = distance === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * distance) / (Math.PI * distance);
        const window = 0.42 - 0.5 * Math.cos(2 * Math.PI * k / (this.taps - 1))
          + 0.08 * Math.cos(4 * Math.PI * k / (this.taps - 1));
        const value = sinc * window;
        this.kernels[phase * this.taps + k] = value; sum += value;
      }
      for (let k = 0; k < this.taps; k++) this.kernels[phase * this.taps + k] /= sum;
    }
  }
  push(input: Float32Array): Float32Array {
    if (!input.length) return new Float32Array(0);
    const count = Math.max(0, Math.floor((input.length * this.targetRate - this.position) / this.sourceRate) + 1);
    const output = new Float32Array(count);
    let written = 0;
    for (let n = 0; n < input.length; n++) {
      // Extend the first sample backwards to avoid a DC startup transient.
      if (!this.started) { this.samples.fill(input[n]); this.started = true; }
      this.samples[this.head] = input[n];
      this.position -= this.targetRate;
      while (this.position <= 0) {
        const offset = Math.floor(this.position / this.targetRate);
        const remainder = this.position - offset * this.targetRate;
        const fraction = remainder / this.targetRate;
        let index = (this.head + offset + this.samples.length) % this.samples.length;
        let value = 0;
        if (this.taps) {
          const phase = remainder * this.phases / this.targetRate, lower = Math.floor(phase), blend = phase - lower;
          const base = lower * this.taps;
          for (let k = 0; k < this.taps; k++) {
            const coefficient = this.kernels[base + k];
            value += this.samples[index] * (blend === 0 ? coefficient
              : coefficient + blend * (this.kernels[base + this.taps + k] - coefficient));
            if (--index < 0) index = this.samples.length - 1;
          }
        } else {
          value = fraction === 0 ? this.samples[index] : this.samples[index] * (1 - fraction)
            + this.samples[(index + 1) % this.samples.length] * fraction;
        }
        output[written++] = value;
        this.position += this.sourceRate;
      }
      if (++this.head === this.samples.length) this.head = 0;
    }
    return output;
  }
}

export class JitterBuffer {
  private readonly planes: Float32Array[];
  private readonly capacity: number;
  private head = 0;
  private frames = 0;
  private playing = false;
  underruns = 0;
  targetMs = 80;
  private ended = false;
  private accepting = true;
  private elapsedMs = 0;
  private quietSinceMs = 0;
  // 淡入淡出只用于"从静音开始播放"（流重建/欠载恢复），这才是它该用的地方。
  private fadeRemaining = 0;
  private readonly fadeFrames: number;
  // [local PoC patch — not upstream] 丢掉一段缓冲时用等功率交叉淡化，而不是把增益压到 0。
  // 旧实现（我 11-14 加的）在每次裁剪时 fadeRemaining = fadeFrames，等于反复把音频拉成
  // 静音再拉起来：硬切没消失，反而变成周期性调幅 —— 听感就是持续的电流/爆破音。
  private cross?: { oldHead: number; total: number; left: number };
  private readonly xfadeFrames: number;
  /** 诊断计数：裁剪次数、被丢掉的样本数、交叉淡化次数（随 stats 上报）。 */
  trims = 0;
  trimmedFrames = 0;
  crossfades = 0;
  // Longest recent gap between arrivals on the playback clock (media only); shrinks with each quiet period.
  private pushedAtMs: number | null = null;
  private peakGapMs = 0;
  /** [local PoC patch] 上次"接住积压"的时刻，用来在同一段卡顿里只接一次。 */
  private adoptedAtMs = -Infinity;
  /**
   * [maxTargetMs] bounds the adaptive target. Speech keeps the low-latency 20 ms creep up to 300 ms; a
   * larger bound (buffered media) also covers the observed arrival gap at once.
   */
  constructor(readonly rate: number, readonly channels: number, readonly maxTargetMs = 300, fadeMs = 0) {
    // [local PoC patch — not upstream] 媒体流（maxTargetMs > 300）直接从 250ms 起步，
    // 不用靠"先欠载再爬升"去摸到足够的缓冲；欠载时一次加 100ms，安静期每秒退得慢一些。
    if (maxTargetMs > 300) this.targetMs = 250;
    // Media also holds one more batch above the target (see trim), so its storage covers target + 1.2 s.
    this.capacity = Math.ceil(rate * (maxTargetMs > 300 ? (maxTargetMs + 1200) / 1000 : 0.5));
    this.planes = Array.from({ length: channels }, () => new Float32Array(this.capacity));
    this.fadeFrames = Math.max(0, Math.round(rate * fadeMs / 1000));
    // 媒体流才做交叉淡化：语音通路（maxTargetMs <= 300）保持上游"直接丢最旧"的语义。
    this.xfadeFrames = maxTargetMs > 300 ? Math.round(rate * 0.008) : 0;
  }
  get bufferedMs(): number { return this.frames / this.rate * 1000; }
  // Suppress terminal starvation while a decoder flush can still deliver its final samples.
  beginEnd(): void { this.ended = true; }
  end(): void { this.ended = true; this.accepting = false; }
  get drained(): boolean { return !this.accepting && this.frames === 0; }
  /** [local PoC patch] 裁剪门限（ms）：媒体流放宽到 target + 200 + max(400, 2×peakGap) + 抖动余量。 */
  private trimThresholdMs(): number {
    const slackMs = this.maxTargetMs > 300 ? Math.max(400, this.peakGapMs * 2) : 0;
    return this.targetMs + 200 + slackMs + this.gapCover(1);
  }
  private trim(): void {
    // A Wi-Fi batch lands on top of the target; trimming it at target + 200 ms discarded music every batch.
    // [local PoC patch — not upstream] 两条纪律：
    // ①门限放宽（target + 200 + max(400, 2×peakGap) + 抖动余量），整批到达不再被当"超时音频"；
    // ②裁的时候要**滞回**：一口气裁到 target + 100，而不是"削平到门限"。
    //   削平到门限会让缓冲永远贴在门限上，于是之后每一次 push（20ms）都再超一点点、再裁一刀
    //   —— 实测一次重连后 5 秒内出现 176 次裁剪/丢 3.5 s，听感就是连续的"断一下 + 丢一小段"。
    const threshold = this.trimThresholdMs();
    if (this.bufferedMs <= threshold) return;
    const settleMs = this.maxTargetMs > 300 ? this.targetMs + 100 : threshold;
    const keep = Math.floor(this.rate * Math.min(threshold, settleMs) / 1000);
    const excess = Math.max(0, this.frames - keep);
    if (excess > 0) this.drop(excess);
  }
  /**
   * [local PoC patch — not upstream] 丢一段缓冲，但用等功率交叉淡化把断口掩过去：
   * 旧位置最后 8ms 与新位置开头 8ms 按 cos/sin 权重叠加，能量连续、没有从 0 起的调幅。
   */
  private drop(count: number): void {
    const n = Math.min(count, this.frames);
    if (n <= 0) return;
    const xfade = Math.min(n, this.xfadeFrames);
    if (xfade > 1) { this.cross = { oldHead: this.head, total: xfade, left: xfade }; this.crossfades++; }
    this.head = (this.head + n) % this.capacity;
    this.frames -= n;
    this.trims++;
    this.trimmedFrames += n;
  }
  push(planes: Float32Array[]): void {
    if (!this.accepting) return;
    if (!planes.length || !planes[0].length || !this.capacity) return;
    // Gaps beyond 2 s are pauses, not jitter.
    const gapMs = this.pushedAtMs === null ? 0 : this.elapsedMs - this.pushedAtMs;
    if (gapMs <= 2000) this.peakGapMs = Math.max(this.peakGapMs, gapMs);
    // [local PoC patch — not upstream] 观测到更大的到达间隔就立刻抬高目标，而不是等一次欠载再补：
    // 欠载本身已经是可听见的断口，提前跟上抖动才能不出声。
    if (this.maxTargetMs > 300) this.targetMs = Math.min(this.maxTargetMs, Math.max(this.targetMs, this.peakGapMs * 1.3));
    this.pushedAtMs = this.elapsedMs;
    const count = Math.min(planes[0].length, this.capacity), start = planes[0].length - count;
    const excess = Math.max(0, this.frames + count - this.capacity);
    if (excess > 0) this.drop(excess);
    let tail = (this.head + this.frames) % this.capacity;
    for (let i = start; i < planes[0].length; i++) {
      for (let c = 0; c < this.channels; c++) this.planes[c][tail] = planes[c][i];
      if (++tail === this.capacity) tail = 0;
    }
    this.frames += count;
    // [local PoC patch — not upstream] 中继一次把 4.5 s 积压灌过来时，"到达间隔"很小、peakGap 学不到东西，
    // target 还停在低位，整批就会被 trim() 当超时音频裁掉（实测恢复期 7 次）。
    // 判据就是"缓冲已越过门限"本身：天花板以内先接住（抬 target），只有超过 maxTargetMs 才丢。
    // 节流：同一段卡顿里只"接住"一次（5 秒内不重复）。否则每来一批就把目标抬到当前缓冲，
    // 缓冲会永远顶在天花板上、之后每批都被裁 —— 那才是"削平"病理；接住的幅度本身不设限，
    // 代价只是延迟（播客场景可接受），丢内容才是不可逆的。
    if (this.maxTargetMs > 300 && this.bufferedMs > this.trimThresholdMs() && this.elapsedMs - this.adoptedAtMs >= 5000) {
      this.adoptedAtMs = this.elapsedMs;
      this.targetMs = Math.min(this.maxTargetMs, Math.max(this.targetMs, this.bufferedMs));
    }
    this.trim();
  }
  private gapCover(margin: number): number { return this.maxTargetMs > 300 ? this.peakGapMs * margin : 0; }
  mix(output: Float32Array[]): void {
    this.elapsedMs += output[0].length / this.rate * 1000;
    if (!this.ended && this.elapsedMs - this.quietSinceMs >= 10000) {
      this.peakGapMs *= 0.75;
      // [local PoC patch — not upstream] 媒体安静期按比例回退（25%/10s），否则一次地库把目标抬到 3.6s 之后
      // 要几十分钟才降回来；语音保持上游每 10s 退 10ms。
      const floorMs = this.maxTargetMs > 300 ? 250 : 80;
      const backoff = this.maxTargetMs > 300 ? Math.max(20, Math.round((this.targetMs - floorMs) * 0.25)) : 10;
      let nextTarget = Math.max(floorMs, this.targetMs - backoff, Math.min(this.maxTargetMs, this.gapCover(1.1)));
      // [local PoC patch — not upstream] 目标不能退到实际缓冲之下：播放只能 1 倍速排空，
      // 目标退得比排空快，就会把还在缓冲里的音频判成"超时"裁掉（抖动实验室里"恢复"阶段 15 次裁剪就是这么来的）。
      if (this.maxTargetMs > 300) nextTarget = Math.max(floorMs, Math.min(nextTarget, Math.max(floorMs, this.bufferedMs)));
      this.targetMs = Math.min(this.maxTargetMs, nextTarget);
      this.quietSinceMs = this.elapsedMs; this.trim();
    }
    if (!this.playing && (this.bufferedMs >= this.targetMs || (this.ended && this.frames > 0))) { this.playing = true; if (this.fadeFrames) this.fadeRemaining = this.fadeFrames; }
    if (!this.playing) return;
    for (let i = 0; i < output[0].length; i++) {
      if (!this.frames) {
        this.playing = false;
        if (!this.ended) {
          // Bursty Wi-Fi delivers in batches; cover the observed gap at once instead of creeping up.
          // [local PoC patch — not upstream] 媒体一次欠载涨 250ms（原来 100ms）：链路恶化是台阶式的，
          // 一次抖动事件就该把缓冲抬到位，而不是连欠几次。
          this.underruns++; this.targetMs = Math.min(this.maxTargetMs, Math.max(this.targetMs + (this.maxTargetMs > 300 ? 250 : 20), this.gapCover(1.25)));
          this.quietSinceMs = this.elapsedMs;
        }
        return;
      }
      const plane = (c: number) => this.planes[Math.min(c, this.channels - 1)];
      if (this.cross) {
        // 等功率交叉淡化：旧位置被丢掉的那 8ms 与新位置的开头叠加，能量连续 ⇒ 没有硬切、也没有从 0 起的调幅。
        const k = this.cross.total - this.cross.left;
        const t = (k + 0.5) / this.cross.total;
        const wNew = Math.sin(t * Math.PI / 2), wOld = Math.cos(t * Math.PI / 2);
        const old = (this.cross.oldHead + k) % this.capacity;
        for (let c = 0; c < output.length; c++) output[c][i] += plane(c)[old] * wOld + plane(c)[this.head] * wNew;
        if (--this.cross.left <= 0) this.cross = undefined;
      } else {
        // 只用于"从静音开始播放"（首次/重建/欠载恢复）。
        const gain = this.fadeRemaining > 0 ? 1 - this.fadeRemaining / this.fadeFrames : 1;
        for (let c = 0; c < output.length; c++) output[c][i] += plane(c)[this.head] * gain;
        if (this.fadeRemaining > 0) this.fadeRemaining--;
      }
      if (++this.head === this.capacity) this.head = 0;
      this.frames--;
    }
  }
}

export class PcmFramer {
  private readonly resampler: Resampler;
  private readonly pending: Float32Array;
  private head = 0;
  private size = 0;
  constructor(sourceRate: number, readonly rate: number, readonly channels: number) {
    this.resampler = new Resampler(sourceRate, rate, true);
    this.pending = new Float32Array(rate / 50);
  }
  push(input: Float32Array): ArrayBuffer[] {
    const samples = this.resampler.push(input), frames: ArrayBuffer[] = [], count = this.pending.length;
    for (let n = 0; n < samples.length; n++) {
      this.pending[(this.head + this.size) % count] = samples[n]; this.size++;
      if (this.size < count) continue;
      const buffer = new ArrayBuffer(count * this.channels * 2), view = new DataView(buffer);
      for (let i = 0; i < count; i++) {
        const value = Math.max(-1, Math.min(1, this.pending[this.head]));
        for (let c = 0; c < this.channels; c++) view.setInt16((i * this.channels + c) * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
        if (++this.head === count) this.head = 0;
      }
      this.size = 0; frames.push(buffer);
    }
    return frames;
  }
}
