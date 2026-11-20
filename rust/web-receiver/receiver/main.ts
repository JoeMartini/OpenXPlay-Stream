// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// Created by riko chen on 2026-10-14

import { collectReceiverInfo, codecPowerEfficient } from '../shared/receiver-info';
import { codecCandidates, probeDecoders, estimateRefreshHz, audioCapabilities } from '../shared/capabilities';
import { mapTouch, renderQueueDepth, videoRect, canvasTouch } from '../shared/math';
import type { Hello, DisplayInfo, DisplaySettings, ViewArea, PlaybackMode } from '../protocol/json';
import type { TouchContact } from '../protocol/binary';
import type { PageCommand, WorkerNotice } from './messages';
import workletUrl from './audio-worklet.ts?worker&url';
import type { MicFormat } from '../protocol/json';
import { Pairing, ReceiverPreferences, playbackHint, selectLanguage, strings, statusCard, soundPrompt, type StatusState, type TextKey } from './ui';
import { bindDrawer, syncChoices } from './drawer';
import { fallbackSettings, settingsAnchor } from './drawer-core';
import { PluginSlot } from './plugin-slot';
import { microphoneStatus, applyReducedMotion } from './ui';
import { CaptureLifecycle } from './capture-lifecycle';
import { playbackUi, type PlaybackUi, type PlaybackEvent } from './video-hold';
import { version, shouldReload } from './version';
import { StableScreen, DisplayDebounce, DisplaySettingsGate, pictureSize } from './display';
import { FullscreenIntent, FullscreenExitHistory, autoRestoreFullscreen } from './fullscreen';
import { frameRatePreference, RestartGate, FrameRateSync } from './frame-rate';
import { playbackMode, withPlayback } from '../shared/playback';
import './style.css';
const canvas = document.querySelector<HTMLCanvasElement>('#video')!;
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const source = element<HTMLAnchorElement>('source');
const debug = element('debug');
const fragment = new URLSearchParams(location.hash.slice(1));
const storage = new ReceiverPreferences(() => localStorage);
const stableScreen = new StableScreen(() => localStorage);
stableScreen.measure(screen.width, screen.height, devicePixelRatio || 1);
const preferences = storage.load(fragment);
// Capture is controlled by CarPlay requests rather than a saved UI switch.
preferences.microphone = true;
// [local PoC patch — not upstream] 部署级开关，读 localStorage，缺失时取本部署的默认值：
//  - oxp.fixedGeometry  : 上报固定车机几何（默认 true）。设为 'false' 可回到上游"按客户端真实窗口上报"。
//  （原 oxp.wirePlayback 已不存在：SMART 现在直接在 shared/playback.ts 里就是线上默认档，
//    不要再在注释里留不存在的开关。）
const deployFlag = (key: string, fallback: boolean): boolean => {
  try { const value = localStorage.getItem(key); return value === null ? fallback : value !== 'false'; } catch { return fallback; }
};
// 几何锁定：钉死车机几何（避免中途改几何导致 0 帧黑屏）。真实窗口尺寸靠下面的几何信标读出来。
const FIXED_GEOMETRY = deployFlag('oxp.fixedGeometry', true);
// [local PoC patch — not upstream] 展示节流：按 iPhone 帧时间戳把成簇到达的帧摊开（默认开）。
// 设为 'false' 即回到"解码出来立刻上屏"的上游行为。
// 实测：默认开会让交互变卡（见 review §11 的坑（三））；默认关，需要时用 localStorage 显式打开
const PRESENT_PACING = deployFlag('oxp.presentPacing', false);
// [local PoC patch] 最新帧优先：点击/转场优先保证"点到动作完成"的总时长，丢掉中间过时帧
const LATEST_ONLY = deployFlag('oxp.latestOnly', true);
// [local PoC patch] 点击音效反馈（WebAudio 合成短促"嗒"，不需要音频文件）
const TAP_SOUND = deployFlag('oxp.tapSound', true);
// 遮罩期内容差分（像素比对）默认关：每帧 getImageData 会强制 GPU→CPU 同步，弱车机上足以拖慢触摸上报
// [local PoC patch — option C] 点击后抑制关键帧请求（毫秒）。0 = 关，回到旧行为。
// [local PoC patch] 静止画面不该被当成"卡住"：stall 阈值默认从 900ms 提到 1500ms
const STALL_MS = (() => { try { const n = Number(localStorage['oxp.stallMs']); return Number.isFinite(n) && n >= 300 && n <= 10000 ? n : 1500; } catch { return 1500; } })();
// [local PoC patch] CarPlay 画面自带的四角圆角要补掉的半径（占画面短边百分比，0=关）
// 默认 4.2%：实测 CarPlay 748×540 下圆角半径约等于画面短边的 4.2%（≈32px@762）；3.3% 会留下一圈亮弧
// [local PoC patch] 四角圆角补平：取圆角内侧像素颜色填掉 CarPlay 的四个缺角。
//  半径 = 画面短边 4.2%（实测 R≈32px@762）；0 关闭，夹取 0~12。
const CORNER_FILL = (() => { try { const n = Number(localStorage['oxp.cornerRadius']); return Number.isFinite(n) && n >= 0 && n <= 12 ? n : 4.2; } catch { return 4.2; } })();
const TAP_KEY_SUPPRESS = (() => { try { const n = Number(localStorage['oxp.tapKeySuppress']); return Number.isFinite(n) && n >= 0 && n <= 10000 ? n : 1200; } catch { return 1200; } })();
// 音频拼接处的淡入淡出（ms）：PCM 断点会造成"噼啪/爆破音"，2ms 淡入基本可消掉
// [local PoC patch — not upstream] 音频走独立 WebSocket（与视频分开拥塞控制/重传），弱网不再被视频帧拖住。
// ?alink=0 可临时关掉（现场 A/B 用），默认跟随 deployFlag。
const AUDIO_LINK = deployFlag('oxp.audioLink', true) && new URLSearchParams(location.search).get('alink') !== '0';
const AUDIO_FADE_MS = (() => { try { const n = Number(localStorage['oxp.audioFade']); return Number.isFinite(n) && n >= 0 && n <= 20 ? n : 2; } catch { return 2; } })();
// [local PoC patch] 点击后全屏遮罩 + 转菊花，遮住转场卡顿（时长可调，默认 1500ms）
const TAP_MASK = deployFlag('oxp.tapMask', true);
// 遮罩时长改为**自动判定**：worker 检测到画面稳定（连续无新帧）就收起；
// TAP_MASK_MS 只是上限兜底，TAP_MASK_MIN_MS 是最短停留（避免一闪而过看不见）。
const TAP_MASK_MS = (() => {
  try { const raw = localStorage.getItem('oxp.tapMaskMs'); const n = raw === null ? NaN : Number(raw); return Number.isFinite(n) && n >= 0 && n <= 15000 ? n : 6000; } catch { return 6000; }
})();
const TAP_MASK_MIN_MS = (() => {
  try { const raw = localStorage.getItem('oxp.tapMaskMinMs'); const n = raw === null ? NaN : Number(raw); return Number.isFinite(n) && n >= 0 && n <= 2000 ? n : 500; } catch { return 500; }
})();
// 节流初始展示延迟（ms），可写 localStorage 的 oxp.presentPacing.delay 覆盖。
// 默认 40：实测延迟 111–132ms 而节奏已接近最优；90 更均匀但延迟 164–199ms。
const PRESENT_PACING_DELAY = (() => {
  try { const raw = localStorage.getItem('oxp.presentPacing.delay'); const n = raw === null ? NaN : Number(raw); return Number.isFinite(n) && n >= 0 && n <= 200 ? n : 40; } catch { return 40; }
})();
// [local PoC patch — not upstream] 曾经把 SMART 在线上报成 QUALITY，只为拿到中继更大的发送队列；
// 但 relay 的 hello 回显会带着 playback 回来，worker 因此把本地渲染切到 QUALITY（paced、
// depth 3、lateBudget 1000ms），实测显示延迟 220~590ms、切换应用像幻灯片。
// 正确做法：线上保持 SMART，改在中继侧把默认队列预算放到 800ms（见 oxp-web/src/lib.rs）。
const pairing = new Pairing(storage, fragment);
const language = selectLanguage(navigator.languages);
const text = strings[language];
document.documentElement.lang = language;
for (const node of document.querySelectorAll<HTMLElement>('[data-text]')) node.textContent = text[node.dataset.text as TextKey];
for (const node of document.querySelectorAll<HTMLElement>('[data-label]')) node.setAttribute('aria-label', text[node.dataset.label as TextKey]);
element('card-settings').setAttribute('aria-label', text.settings);
element('drawer-back').setAttribute('aria-label', text.back);
canvas.setAttribute('aria-label', text.projection);
const gear = element<HTMLButtonElement>('gear'); gear.setAttribute('aria-label', text.settings);
const settings = element<HTMLDialogElement>('settings');
let viewArea: ViewArea | undefined;
let fallbackGear = true;
const restartGate = new RestartGate(), frameRateSync = new FrameRateSync(preferences.frameRate, restartGate);
const displayGate = new DisplaySettingsGate(), displayDebounce = new DisplayDebounce();
let currentDisplaySettings: DisplaySettings = { type: 'display-settings', resolution: 'auto', screenWidth: 200, videoCodec: 'auto' };
function updateDisplaySettings(): void {
  element('display-settings').hidden = !displayGate.supported;
  element<HTMLInputElement>('resolution').value = currentDisplaySettings.resolution;
  element<HTMLInputElement>('screen-width').value = String(currentDisplaySettings.screenWidth);
  element<HTMLInputElement>('relay-video-codec').value = currentDisplaySettings.videoCodec;
  syncChoices(settings); updatePictureValue();
}
let uiState: StatusState = 'connecting';
const pluginSlot = new PluginSlot(() => {
  const box = canvas.getBoundingClientRect(), g = gear.getBoundingClientRect();
  const style = getComputedStyle(element('controls')), gap = parseFloat(getComputedStyle(document.documentElement).fontSize) * .5;
  const r = videoRect(box.width, box.height, viewArea?.width ?? videoWidth, viewArea?.height ?? videoHeight, preferences.fit);
  return { locale: language, developer: preferences.developer, theme: 'dark', reducedMotion: reducedMotion(), viewport: { w: innerWidth, h: innerHeight },
    video: { x: box.x + r.x, y: box.y + r.y, w: r.width, h: r.height },
    gear: gear.hidden ? settingsAnchor(innerWidth, parseFloat(style.right), parseFloat(style.top), gap) : { gap, x: g.x, y: g.y, w: g.width, h: g.height, faded: gear.classList.contains('faded'), side: 'right' }, channel: '/plugins/channel' };
}, (code, detail) => { console.warn(code, detail ?? ''); }, wakeGear, syncGear);
const pluginSwitch = element<HTMLInputElement>('plugins-enabled');
pluginSwitch.checked = pluginSlot.preference;
function updatePlugins(): void {
  element('plugins-value').textContent = text[pluginSwitch.checked ? 'enabled' : 'off'];
  element('reset-plugin-positions').hidden = !pluginSwitch.checked;
}
pluginSwitch.onchange = () => { pluginSlot.enable(pluginSwitch.checked); updatePlugins(); };
updatePlugins();

let protocolState = 'Not connected';
let playback: PlaybackUi = { state: 'connecting', protocol: protocolState, holding: false };
function updatePlayback(event: PlaybackEvent): void {
  playback = playbackUi(playback, event); setState(playback.state);
}
let micState: TextKey = 'idle';
let requestedMic: { request: MicFormat | null; token: number } | null = null;
let initialized = false, starting = false;
const soundHint = element('sound-hint');
let audioContext: AudioContext | null = null, player: AudioWorkletNode | null = null, gain: GainNode | null = null;
let audioActive = false;
/** [local PoC patch] 声音诊断的一行文字，显示在状态栏上供远程自查。 */
let audioDiag = '';
/** [local PoC patch] 两条连接各自的活性摘要（主/音频 socket 静默毫秒 + 累计条数），写在设置→声音页底部。 */
let linkDiag = '';
function syncSound(): void {
  const prompt = soundPrompt(uiState === 'playing', preferences.sound, audioContext?.state, audioActive);
  soundHint.hidden = prompt !== 'pill';
  element('card-sound').hidden = prompt !== 'card';
  element('controls').classList.toggle('playing', uiState === 'playing');
  pluginSlot.refresh();
}
const reducedMotion = () => document.documentElement.classList.contains('reduced-motion') || matchMedia('(prefers-reduced-motion: reduce)').matches;
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const syncMotion = () => {
  applyReducedMotion(document.documentElement, motion.matches);
  if (motion.matches) { document.getAnimations().forEach(animation => animation.cancel()); element('headline').textContent = text[statusCard(uiState).headline]; }
};
motion.addEventListener('change', syncMotion); syncMotion();
element('version').textContent = version; element('about-value').textContent = version;
element('close-settings').setAttribute('aria-label', text.close);
let cardTimer: ReturnType<typeof setTimeout>;
let countdown: ReturnType<typeof setInterval> | undefined;
const codeInput = element<HTMLInputElement>('code');
function renderCode(): void {
  codeInput.value = codeInput.value.replace(/\D/g, '').slice(0, 8);
  [...element('digits').children].forEach((digit, index) => {
    digit.textContent = codeInput.value[index] ?? '';
    digit.classList.toggle('next', index === Math.min(7, codeInput.value.length));
  });
}
codeInput.oninput = renderCode; renderCode();
function setState(state: StatusState): void {
  if (state === uiState && element('card').dataset.state === state) return;
  uiState = state;
  pluginSlot.receiverState(state === 'playing' ? 'playing' : state === 'error' ? 'error' : 'waiting');
  syncSound();
  element('protocol-state').textContent = `Protocol: ${protocolState}`;
  clearInterval(countdown); clearTimeout(cardTimer);
  const card = statusCard(state), panel = element('card');
  panel.dataset.state = state;
  panel.classList.toggle('leaving', card.hidden);
  if (card.hidden && !reducedMotion()) cardTimer = setTimeout(() => { panel.hidden = true; }, 200);
  else panel.hidden = card.hidden;
  const headline = element('headline');
  if (headline.textContent !== text[card.headline]) {
    if (!reducedMotion()) {
      const fade = headline.animate?.([{ opacity: 1 }, { opacity: 0 }], { duration: 100 });
      if (fade) fade.onfinish = () => { if (state !== uiState) return; headline.textContent = text[card.headline]; headline.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 100 }); };
      else headline.textContent = text[card.headline];
    } else headline.textContent = text[card.headline];
  }
  element('subline').textContent = text[card.subline];
  element('pairing').hidden = state !== 'code' && state !== 'incorrect';
  element('retry').hidden = state !== 'error';
  if (state !== 'playing') setGearFaded(false);
}
let fadeTimer: ReturnType<typeof setTimeout>;
function setGearFaded(faded: boolean): void {
  if (gear.classList.contains('faded') === faded) return;
  gear.classList.toggle('faded', faded); pluginSlot.refresh();
}
function wakeGear(): void {
  clearTimeout(fadeTimer); if (gear.hidden) return;
  setGearFaded(false);
  if (fallbackGear) fadeTimer = setTimeout(() => { if (uiState === 'playing' && !settings.open) setGearFaded(true); }, 3000);
}
function syncGear(): void {
  gear.hidden = !fallbackGear && pluginSlot.cover === 'none'; wakeGear(); pluginSlot.refresh();
}
function showMic(state: TextKey): void {
  micState = state; const status = microphoneStatus(state);
  element('mic-state').textContent = text[status.label];
  element('sound-value').textContent = text[status.label];
  element('mic-hint').textContent = text[status.hint];
  element('mic-retry').hidden = !status.retry || !requestedMic?.request;
}
/** The relay decides the codec; show the active format alongside its preference. */
function showCodecInUse(codec: 'H264' | 'H265' | undefined): void {
  const line = element('video-codec-current');
  line.hidden = !codec;
  line.textContent = codec ? text[codec === 'H265' ? 'codecInUseH265' : 'codecInUseH264'] : '';
}
function updateSettings(): void {
  for (const key of ['sound', 'developer'] as const) element<HTMLInputElement>(key).checked = preferences[key];
  debug.hidden = !preferences.developer;
  element<HTMLInputElement>('frame-rate').value = preferences.frameRate;
  element<HTMLInputElement>('playback').value = preferences.playback;
  element('playback-hint').textContent = text[playbackHint(preferences.playback)];
  element('fit').setAttribute('aria-pressed', String(preferences.fit === 'fit'));
  element('fill').setAttribute('aria-pressed', String(preferences.fit === 'fill'));
  element('quick-fill').setAttribute('aria-pressed', String(preferences.fit === 'fill'));
  element('quick-sound').setAttribute('aria-pressed', String(preferences.sound));
  element('fit-segments').style.setProperty('--index', preferences.fit === 'fill' ? '1' : '0');
  syncChoices(settings); updatePictureValue();
}
function updatePictureValue(): void {
  element('picture-value').textContent = element(displayGate.supported ? 'resolution-value' : 'frame-rate-value').textContent;
}
function updatePictureSize(): void {
  const box = canvas.getBoundingClientRect(), dpr = devicePixelRatio || 1;
  element('picture-size').textContent = `${text.picture} ${pictureSize(videoWidth, videoHeight)} · ${text.windowSize} ${pictureSize(Math.round(box.width * dpr), Math.round(box.height * dpr))}`;
}
const drawer = bindDrawer(settings, reducedMotion, open => {
  if (open) releaseAll(); pluginSlot.visibility(!open); wakeGear();
}, () => { pluginSlot.collapse(); });
element('reset-plugin-positions').onclick = () => pluginSlot.resetPositions();
gear.onclick = () => { if (pluginSlot.collapse()) { wakeGear(); return; } drawer.open(); };
element('card-settings').onclick = () => drawer.open();
for (const id of ['sound', 'fullscreen']) element(`quick-${id}`).onclick = () => element(id).click();
element('quick-fill').onclick = () => element(preferences.fit === 'fill' ? 'fit' : 'fill').click();
document.addEventListener('pointerdown', event => { if (event.target !== canvas) wakeGear(); }, { passive: true });
const fullscreen = new FullscreenIntent(!!document.fullscreenEnabled, () => localStorage);
const fullscreenHistory = new FullscreenExitHistory();
let pendingFullscreenExit = false;
const restoreSwitch = element<HTMLInputElement>('fullscreen-restore');
restoreSwitch.checked = fullscreen.restore;
restoreSwitch.onchange = () => { fullscreen.setRestore(restoreSwitch.checked); fullscreenState(); };
function fullscreenState(): void {
  document.querySelectorAll<SVGElement>('[data-fullscreen]').forEach(icon => icon.toggleAttribute('hidden', (icon.dataset.fullscreen === 'on') !== fullscreen.intent));
  element('fullscreen').setAttribute('aria-pressed', String(fullscreen.intent));
  element('fullscreen-hint').hidden = !fullscreen.pending;
  element('fullscreen-state').textContent = fullscreen.state === 'fullscreenUnavailable' ? text.fullscreenUnavailable : '';
  for (const id of ['fullscreen', 'quick-fullscreen']) {
    element<HTMLButtonElement>(id).disabled = !document.fullscreenEnabled;
    element(id).setAttribute('aria-pressed', String(fullscreen.intent));
  }
}
async function requestFullscreen(): Promise<void> {
  try {
    if (!document.documentElement.requestFullscreen) throw new Error('Fullscreen unavailable');
    await document.documentElement.requestFullscreen();
  } catch { fullscreen.denied(); fullscreenState(); }
}
async function reportFullscreenExit(): Promise<void> {
  if (!pendingFullscreenExit || document.hidden || !hello) return;
  pendingFullscreenExit = false;
  const hiddenMs = fullscreenHistory.take(performance.now()), display = measuredDisplay();
  // Automatic requests may lack user activation; denial leaves the restore gesture pending.
  const autoRestore = await autoRestoreFullscreen({ enabled: () => fullscreen.restore && fullscreen.intent,
    restored: () => !!document.fullscreenElement, hidden: () => document.hidden,
    visible: () => new Promise<void>(resolve => { const visible = () => { if (!document.hidden) { document.removeEventListener('visibilitychange', visible); resolve(); } }; document.addEventListener('visibilitychange', visible); visible(); }),
    request: () => document.documentElement.requestFullscreen(), delay: ms => new Promise(resolve => setTimeout(resolve, ms)) });
  post({ type: 'fullscreen-exit', hiddenMs, display, autoRestore });
}
document.addEventListener('pointerdown', event => {
  if (settings.open || (event.target instanceof Node && element('fullscreen').contains(event.target))) return;
  const decision = fullscreen.pointerDown(event);
  if (decision.swallow) { event.preventDefault(); event.stopImmediatePropagation(); }
  if (decision.request) void requestFullscreen();
}, { capture: true });
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, event => {
  const pointer = event as PointerEvent;
  const decision = fullscreen.pointerUp(pointer.pointerId, type === 'pointercancel');
  if (decision.swallow) { event.preventDefault(); event.stopImmediatePropagation(); }
  if (decision.request) void requestFullscreen();
}, { capture: true });
document.addEventListener('fullscreenchange', () => {
  setTimeout(reportRealGeometry, 400);   // [local PoC patch] 全屏切换后再打一次几何信标
  if (fullscreen.changed(!!document.fullscreenElement, hello ? measuredDisplay() : undefined)) {
    releaseAll(); pendingFullscreenExit = true; requestAnimationFrame(reportFullscreenExit);
  }
  fullscreenState(); resize();
});
fullscreenState();
element('fullscreen').onclick = () => {
  fullscreen.toggle(() => { void requestFullscreen(); }, () => { void document.exitFullscreen().catch(() => {}); });
  fullscreenState(); reportDisplay();
};
for (const key of ['sound', 'developer'] as const) {
  element<HTMLInputElement>(key).onchange = event => {
    preferences[key] = (event.target as HTMLInputElement).checked; storage.save(preferences); updateSettings();
    if (key === 'developer') pluginSlot.refresh();
    if (key === 'sound') {
      if (audioContext && gain) gain.gain.setValueAtTime(preferences.sound ? 1 : 0, audioContext.currentTime);
      if (preferences.sound) void audioContext?.resume().catch(() => {});
      syncSound();
    }

  };
}
for (const fit of ['fit', 'fill'] as const) element(fit).onclick = () => {
  releaseAll(); preferences.fit = fit; storage.save(preferences); updateSettings(); post({ type: 'fit', fit });
};
let frameRateTimer: ReturnType<typeof setTimeout> | undefined;
function applying(value: boolean): void {
  for (const id of ['frame-rate-status', 'frame-rate-choice-status']) element(id).hidden = !value;
}
function unlockFrameRate(): void {
  clearTimeout(frameRateTimer); element<HTMLInputElement>('frame-rate').disabled = false;
  applying(false); syncChoices(settings);
}
function lockFrameRate(): void {
  clearTimeout(frameRateTimer); element<HTMLInputElement>('frame-rate').disabled = true; syncChoices(settings);
  frameRateTimer = setTimeout(unlockFrameRate, 10_000);
}
for (const id of ['resolution', 'screen-width', 'relay-video-codec']) element<HTMLInputElement>(id).onchange = () => {
  if (initialized && displayGate.supported && restartGate.allow(performance.now())) {
    const message = displayGate.message(element<HTMLInputElement>('resolution').value as DisplaySettings['resolution'], Number(element<HTMLInputElement>('screen-width').value) as DisplaySettings['screenWidth'], element<HTMLInputElement>('relay-video-codec').value as DisplaySettings['videoCodec'], currentDisplaySettings.frameRate);
    if (message) post(message);
  }
  updateDisplaySettings();
};
element<HTMLInputElement>('frame-rate').onchange = event => {
  const choice = event.target as HTMLInputElement;
  if (choice.disabled) { updateSettings(); return; }
  const change = frameRateSync.change(frameRatePreference(choice.value), hello, initialized, displayGate.supported, performance.now());
  preferences.frameRate = frameRateSync.preference; storage.save(preferences); updateSettings();
  if (change.displaySettings) post(change.displaySettings);
  if (change.hello) { hello = change.hello; post({ type: 'hello', hello }); }
  if (change.restart) post({ type: 'restart' });
  if (change.displaySettings || change.restart) { applying(true); lockFrameRate(); }
};
// The mode applies without a restart: the receiver and the relay's queue for this client follow the repeated hello.
element<HTMLInputElement>('playback').onchange = event => {
  const mode = playbackMode((event.target as HTMLInputElement).value);
  if (mode === preferences.playback) return;
  preferences.playback = mode; storage.save(preferences); updateSettings();
  if (!initialized) return;
  hello = withPlayback(hello, mode); post({ type: 'hello', hello });
};
element('mic-retry').onclick = () => { if (requestedMic?.request) void microphone(requestedMic.request, requestedMic.token); };
for (const id of ['sound-hint', 'card-sound']) element(id).onclick = () => { void audioContext?.resume().then(syncSound).catch(() => {}); };
element<HTMLFormElement>('pairing').onsubmit = event => {
  event.preventDefault(); if (!pairing.submit(codeInput.value)) return;
  element('paired').hidden = true; setState('connecting');
  if (initialized) { hello = { ...hello, token: pairing.token! }; post({ type: 'pair', token: pairing.token! }); }
  else void start().catch(() => setState('error'));
};
element('retry').onclick = () => { if (initialized) post({ type: 'reconnect' }); else void start().catch(() => setState('error')); setState('connecting'); };
function statistics(message: Extract<WorkerNotice, { type: 'stats' }>): void {
  // [local PoC patch] 便于 CDP 侧取证：把最新一帧统计（含帧到达间隔）挂到 window 上
  try { (window as unknown as Record<string, unknown>).__oxpStats = message; } catch { }
  // [local PoC patch — not upstream] 声音出不来时必须能自查：把"音频上下文状态 / 已注册音频流数 /
  // 已收包数 / 声音开关"直接写在状态栏上（画面在播时替换那行提示文字）。
  // 车机/手机浏览器上没法接调试器，这一行是唯一可靠的自证途径。
  try {
    const ctx = audioContext?.state ?? 'none';
    const streams = message.audio.length;
    const packets = message.audio.reduce((n, a) => n + a.packets, 0);
    audioDiag = `声音诊断 ctx=${ctx} 流=${streams} 包=${packets} 开关=${preferences.sound ? '开' : '关'} · ${linkDiag}`;
    // 注意：不能写进状态卡的 subline —— 画面在播时那张卡是 hidden 的，写进去等于没写（
    // 之前就是这么写的，所以"从来没有见过那行字"）。要写到用户真会打开的地方：设置→声音 页。
    element('audio-diag').textContent = audioDiag;
  } catch { }
  if (debug.hidden) return;
  const rows: [string, unknown][] = [['声音诊断', audioDiag], ['Protocol', protocolState], ['Video', `${videoWidth} × ${videoHeight}`],
    ['Rendered / dropped / skipped', `${message.stats.rendered} / ${message.stats.dropped} / ${message.skipped}`],
    ['Decoded / shown (fps)', `${message.stats.decoderOutputPerSecond?.toFixed(1) ?? '—'} / ${message.stats.renderedFps?.toFixed(1) ?? '—'}`],
    ['Decoded drops: superseded / late / reset / inactive', `${message.stats.renderSupersededFrames ?? 0} / ${message.stats.renderLateFrames ?? 0} / ${message.stats.renderResetFrames ?? 0} / ${message.stats.renderInactiveFrames ?? 0}`],
    ['Decode / display latency (ms)', `${message.stats.decodeMs?.toFixed(1) ?? '—'} / ${message.stats.renderedLatencyMs?.toFixed(1) ?? '—'}`],
    ['Decode / render queue', `${message.stats.decodeQueue} / ${message.renderQueue} (depth ${message.queueDepth}, ${message.playback})`],
    ['Audio buffered (ms) / underruns', `${message.stats.audioBufferedMs?.toFixed(1) ?? '—'} / ${message.stats.audioUnderruns ?? 0}`],
    ['Microphone', micState], ['Clock offset / RTT (µs)', `${message.stats.clockOffsetUs ?? '—'} / ${message.stats.rttUs ?? '—'}`]];
  for (const a of message.audio) rows.push([`Audio ${a.stream}: packets / decoder outputs`, `${a.packets} / ${a.decoderOutputs}`],
    [`Audio ${a.stream}: max arrival / decode gap (ms)`, `${a.maxArrivalGapMs.toFixed(1)} / ${a.maxDecoderOutputGapMs.toFixed(1)}`]);
  for (const a of message.audioBuffers) rows.push([`Buffer ${a.stream}/${a.run}: min / max / target (ms)`, `${a.minBufferedMs.toFixed(1)} / ${a.maxBufferedMs.toFixed(1)} / ${a.targetMs}`]);
  const list = document.createElement('dl');
  for (const [label, value] of rows) { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = label; dd.textContent = String(value); list.append(dt, dd); }
  element('statistics').replaceChildren(list);
}
syncGear();
setState(uiState); updateSettings(); showMic('idle');
// Read permission state without prompting or starting a microphone stream.
void navigator.permissions?.query({ name: 'microphone' as PermissionName }).then(permission => {
  const update = () => {
    if (permission.state === 'denied') showMic('denied');
    else if (micState === 'denied') showMic('idle');
  };
  permission.addEventListener('change', update); update();
}).catch(() => {});
// [local PoC patch — not upstream] Desktop browsers report navigator.maxTouchPoints = 0, which
// made contactLimit 0 and silently dropped every pointer→touch forward (`contacts.size >= contactLimit`
// is always true), so a mouse/trackpad could not drive the CarPlay screen at all. A mouse is one contact.
const contactLimit = Math.min(10, Math.max(1, navigator.maxTouchPoints || 0));
const contacts = new Map<number, TouchContact>();
// [local PoC patch — not upstream] 点击即时反馈：真实 UI 更新要走一趟公网（点击→iPhone→编码→回传），
// 空档期屏幕完全没反应。按下时先在本地点一个涟漪，手感立刻有回应——不改变真实延迟，只填掉无反馈的空档。
const rippleStyle = document.createElement('style');
rippleStyle.textContent = `@keyframes oxpTap { from { transform: scale(.35); opacity: .85 } to { transform: scale(1.2); opacity: 0 } }
.oxpTap { position: fixed; width: 44px; height: 44px; margin: -22px 0 0 -22px; border-radius: 50%;
  border: 2px solid rgba(255,255,255,.9); background: rgba(120,180,255,.30); pointer-events: none;
  z-index: 2147483000; animation: oxpTap 240ms ease-out forwards }`;
// 懒挂载：模块顶层直接 append 会在没有 <head> 的环境（单元测试的 DOM shim、head 尚未解析的
// 极端情形）抛出 TypeError，从而让整个接收页初始化失败——第一次点击时再挂，更稳。
let rippleStyleAttached = false;
function ensureRippleStyle(): boolean {
  if (rippleStyleAttached) return true;
  const host = document.head ?? document.documentElement;
  if (!host || typeof (host as Element).append !== 'function') return false;
  host.append(rippleStyle); rippleStyleAttached = true; return true;
}

// [local PoC patch — not upstream] 点击遮罩：全屏半透明 + 转菊花，遮住 iPhone 侧转场的空档。
// 只做视觉遮掩，pointer-events:none，绝不影响触控上报；层级压在涟漪之下。
let maskStyleAttached = false, maskEl: HTMLDivElement | null = null, maskTimer: number | null = null, maskFadeTimer: number | null = null;
const maskStyle = document.createElement('style');
maskStyle.textContent = `
.oxpMask{position:fixed;inset:0;display:grid;place-items:center;background:rgba(0,0,0,.42);
  opacity:1;transition:opacity .22s ease-out;pointer-events:none;z-index:2147482990}
.oxpMask::after{content:'';width:84px;height:84px;border-radius:50%;
  border:6px solid rgba(255,255,255,.22);border-top-color:rgba(255,255,255,.88);
  animation:oxpSpin .85s linear infinite}
@keyframes oxpSpin{from{transform:rotate(0)}to{transform:rotate(360deg)}}`;
function ensureMaskStyle(): boolean {
  if (maskStyleAttached) return true;
  const host = document.head ?? document.documentElement;
  if (!host || typeof (host as Element).append !== 'function') return false;
  host.append(maskStyle); maskStyleAttached = true; return true;
}
let maskStartedAt = 0;
function showTapMask(): void {
  try {
    if (!TAP_MASK || TAP_MASK_MS <= 0) return;
    if (!ensureMaskStyle() || typeof document.body?.append !== 'function') return;
    if (maskTimer !== null) clearTimeout(maskTimer);
    if (maskFadeTimer !== null) clearTimeout(maskFadeTimer);
    if (!maskEl) { maskEl = document.createElement('div'); maskEl.className = 'oxpMask'; document.body.append(maskEl); }
    maskEl.style.opacity = '1';
    maskStartedAt = performance.now();
    // 兜底：到上限还没收到"稳定"通知就强制收起
    maskTimer = window.setTimeout(() => hideTapMask(0), TAP_MASK_MS);
  } catch { /* 纯视觉，失败不影响触控 */ }
}
function hideTapMask(notBeforeMs = 0): void {
  try {
    if (!maskEl || maskTimer === null && maskFadeTimer !== null) return;
    const waited = performance.now() - maskStartedAt;
    const need = Math.max(notBeforeMs, TAP_MASK_MIN_MS);
    if (waited < need) { window.setTimeout(() => hideTapMask(need), Math.round(need - waited)); return; }
    if (maskTimer !== null) { clearTimeout(maskTimer); maskTimer = null; }
    if (maskFadeTimer !== null) clearTimeout(maskFadeTimer);
    maskEl.style.opacity = '0';
    maskFadeTimer = window.setTimeout(() => { maskEl?.remove(); maskEl = null; }, 260);
  } catch { /* 纯视觉 */ }
}
function tapRipple(x: number, y: number): void {
  // 视觉反馈只是锦上添花：任何 DOM 差异都不允许影响触控上报，所以整段兜住异常。
  try {
    if (!ensureRippleStyle() || typeof document.body?.append !== 'function') return;
    const el = document.createElement('div');
    el.className = 'oxpTap'; el.style.left = `${x}px`; el.style.top = `${y}px`;
    document.body.append(el);
    setTimeout(() => el.remove(), 280);
  } catch { }
}
// [local PoC patch — not upstream] pointermove 合并上报用的待发帧句柄
let moveFrame = 0;
let videoWidth = 0, videoHeight = 0, worker: Worker | null = null, hello: Hello;
let micAvailable = false;
const captureLifecycle = new CaptureLifecycle();
let supportResult: ((aac: boolean, opus: boolean) => void) | null = null;
function stopCapture(): void { captureLifecycle.stop(); showMic('idle'); post({ type: 'mic-detach' }); }
async function microphone(request: MicFormat | null, token: number): Promise<void> {
  post({ type: 'mic-detach' });
  const fence = captureLifecycle.begin();
  if (!request) { showMic('idle'); return; }
  if (!audioContext || request.codec !== 'PCM_S16LE' || request.frameMs !== 20 ||
      request.sampleRate < 8000 || request.sampleRate > 48000 || request.sampleRate % 50 || ![1, 2].includes(request.channels)) { showMic('unavailable'); return; }
  showMic('requesting');
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1,
    } });
  } catch { if (captureLifecycle.current(fence)) showMic('denied'); return; }
  if (!captureLifecycle.adopt(fence, stream)) return;
  for (const track of stream.getAudioTracks()) track.onended = () => {
    if (captureLifecycle.current(fence)) { stopCapture(); showMic('denied'); }
  };
  try {
    const captureSource = audioContext.createMediaStreamSource(stream);
    const capture = new AudioWorkletNode(audioContext, 'oxp-capture', { processorOptions: { rate: request.sampleRate, channels: request.channels, token } });
    captureLifecycle.attach(captureSource, capture);
    const channel = new MessageChannel();
    capture.port.postMessage({ port: channel.port1 }, [channel.port1]);
    worker?.postMessage({ type: 'mic-port', port: channel.port2, token } satisfies PageCommand, [channel.port2]);
    captureSource.connect(capture); capture.connect(audioContext.destination); showMic('capturing');
  } catch { stopCapture(); showMic('unavailable'); }
}
// Only these events grant user activation for touch input (pointerdown does so only for a mouse).
for (const type of ['pointerup', 'touchend', 'click', 'keydown']) {
  document.addEventListener(type, () => {
    // [local PoC patch — not upstream] 一次轻触要同时解决两件事：拿到浏览器手势（解锁
    // AudioContext）以及把声音开关打开。只做前者时，如果 `oxp.sound` 被存成 false，用户面对的是
    // 彻底静音，而且提示卡片在开关关闭时不出现——等于没有任何线索。实测车机上就是
    // "提示一闪而过 → 标签页被浏览器静音 → 之后怎么点都没声"。
    if (!preferences.sound) {
      preferences.sound = true; storage.save(preferences);
      element('quick-sound').setAttribute('aria-pressed', 'true');
    }
    if (gain && audioContext) gain.gain.setValueAtTime(1, audioContext.currentTime);
    // [local PoC patch — not upstream] iOS 上只调 resume() 有时不够：上下文不是在手势里创建的，
    // state 会一直停在 suspended，于是"画面在播 + 声音挂起提示常驻 + 标签页没有音频指示"。
    // 标准做法是在手势里真的播一小段静音缓冲区，把输出通道激活。
    unlockAudio();
    syncSound();
  }, { passive: true });
}
function unlockAudio(): void {
  const ctx = audioContext;
  if (!ctx) return;
  try {
    if (ctx.state !== 'running') void ctx.resume().catch(() => { });
    if (ctx.state === 'running') return;
    const buffer = ctx.createBuffer(1, 1, 22050);
    const source = ctx.createBufferSource();
    source.buffer = buffer; source.connect(ctx.destination); source.start(0);
  } catch { }
}
async function prepareAudio(): Promise<boolean> {
  try {
    if (typeof AudioContext === 'undefined' || typeof AudioWorkletNode === 'undefined') return false;
    audioContext = new AudioContext({ latencyHint: 'interactive' });
    await audioContext.audioWorklet.addModule(workletUrl);
    player = new AudioWorkletNode(audioContext, 'oxp-player', { outputChannelCount: [2] });
    gain = audioContext.createGain(); gain.gain.value = preferences.sound ? 1 : 0;
    player.connect(gain); gain.connect(audioContext.destination);
    const channel = new MessageChannel();
    player.port.postMessage({ port: channel.port1 }, [channel.port1]);
    worker!.postMessage({ type: 'audio-port', port: channel.port2 } satisfies PageCommand, [channel.port2]);
    audioContext.onstatechange = syncSound; syncSound();
    return true;
  } catch { void audioContext?.close(); audioContext = null; syncSound(); return false; }
}
function safeArea(dpr: number) {
  const style = getComputedStyle(document.documentElement);
  const inset = (side: string) => (parseFloat(style.getPropertyValue(`--safe-${side}`)) || 0) * dpr;
  return { top: inset('top'), right: inset('right'), bottom: inset('bottom'), left: inset('left') };
}
function post(message: PageCommand): void { worker?.postMessage(message); }
function releaseAll(): void { contacts.clear(); post({ type: 'touch', contacts: [] }); }
function resize(): void {
  pluginSlot.refresh(); updatePictureSize();
  const box = canvas.getBoundingClientRect(), dpr = devicePixelRatio || 1;
  const width = Math.max(1, Math.round(box.width * dpr)), height = Math.max(1, Math.round(box.height * dpr));
  if (worker) post({ type: 'resize', width, height }); else { canvas.width = width; canvas.height = height; }
}
// [local PoC patch — not upstream] 固定上报的车机几何。
// 中继是按“客户端上报的 screen / viewport”来决定 CarPlay 画布的：换一个浏览器或改一下窗口大小，
// 车机身份(headUnit)就跟着变，画布尺寸随之改变，而 CarPlay 的显示尺寸只能在会话建立时协商，
// 于是每次换浏览器都要重建连接、播放中断。这里把所有客户端都钉成同一套常量，
// 任何浏览器连上都报告同样的几何 → 中继不再重建连接。
const FIXED_SCREEN = { width: 748, height: 540, dpr: 1 };   // [local] 540p：480p(666×480) 实测更卡，回退
const FIXED_VIEWPORT = { width: 1256, height: 906 };   // 车机真实视口 1257×906（偶数化），16:9 会在上下留黑边

// [local PoC patch — not upstream] 几何信标：车机浏览器没有 CDP，窗口真实尺寸只能靠访问日志读。
// 把 screen/innerWidth/canvas 等真实值打到 /__oxp_geom 上，openresty access_log 会留下完整 query。
function reportRealGeometry(): void {
  try {
    const dpr = devicePixelRatio || 1;
    const box = canvas.getBoundingClientRect();
    const q = new URLSearchParams({
      sw: String(screen.width), sh: String(screen.height), dpr: String(dpr),
      vw: String(innerWidth), vh: String(innerHeight),
      cw: String(canvas.width), ch: String(canvas.height),
      iw: String(Math.round(box.width * dpr)), ih: String(Math.round(box.height * dpr)),
      fs: document.fullscreenElement ? '1' : '0',
    });
    fetch(`/__oxp_geom?${q}`, { cache: 'no-store' }).catch(() => {});
  } catch { /* 诊断用，失败不影响播放 */ }
}


// [local PoC patch — not upstream] 点击音效：合成两个短音（"嗒"），不加载音频文件。
let tapAudio: AudioContext | null = null;
function playTapSound(): void {
  if (!TAP_SOUND) return;
  try {
    tapAudio ??= new AudioContext();
    if (tapAudio.state === 'suspended') void tapAudio.resume();
    const ctx = tapAudio, t0 = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.09, t0 + 0.004);   // 起音 4 ms
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.055);  // 衰减到 55 ms
    gain.connect(ctx.destination);
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(1500, t0);
    osc.frequency.exponentialRampToValueAtTime(700, t0 + 0.05);
    osc.connect(gain);
    osc.start(t0); osc.stop(t0 + 0.06);
  } catch { /* 诊断用途，失败不影响点击 */ }
}

function measuredDisplay(): DisplayInfo {
  // [local PoC patch] FIXED_GEOMETRY=false 时回到上游：按客户端真实屏幕/视口上报（单元测试用这条）。
  if (!FIXED_GEOMETRY) {
    const dpr = devicePixelRatio || 1, box = canvas.getBoundingClientRect();
    return { ...hello.displays[0], ...stableScreen.measure(screen.width, screen.height, dpr), safeArea: safeArea(dpr),
      viewport: { width: Math.max(1, Math.round(box.width * dpr)), height: Math.max(1, Math.round(box.height * dpr)) },
      fullscreen: !!document.fullscreenElement, fullscreenPreferred: fullscreen.intent };
  }
  return { ...hello.displays[0], ...FIXED_SCREEN,
    safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    viewport: { ...FIXED_VIEWPORT },
    fullscreen: false, fullscreenPreferred: false };
}
function reportDisplay(): void {
  if (!initialized || !hello) return;
  const display = fullscreen.display(measuredDisplay());
  if (displayDebounce.observe(display, performance.now())) {
    hello = { ...hello, displays: [display] }; post({ type: 'hello', hello }); resize();
    reportRealGeometry();
  }
}
// Screen, DPR and safe-area changes may leave the CSS canvas box unchanged.
setInterval(reportDisplay, 100);
// [local PoC patch — not upstream] 页面自愈：worker 每秒发 worker-tick，长时间收不到说明 worker 已死
// （或主线程曾被彻底卡死）。用户看到的现象就是"保持一段时间后莫名其妙失去点击响应，刷新才恢复"，
// 这里把他手动做的事做成自动的；5 分钟冷却避免重载风暴，页面不可见时不判。
const WORKER_SILENCE_MS = 20000;      // worker 死了（连心跳都没了）
const CONNECTION_SILENCE_MS = 30000;  // worker 活着，但连接长时间建立不起来（重连链自己断了）
let lastWorkerTick = 0, lastReadyAt = 0, everReady = false, lastReloadAt = 0;
setInterval(() => {
  if (lastWorkerTick === 0 || document.visibilityState !== 'visible') return;
  const now = performance.now();
  const workerDead = now - lastWorkerTick > WORKER_SILENCE_MS;
  const linkDead = everReady && now - lastReadyAt > CONNECTION_SILENCE_MS;
  if (!workerDead && !linkDead) return;
  if (now - lastReloadAt < 300000) { setState('error'); return; }
  lastReloadAt = now;
  location.reload();
}, 1000);
// [local PoC patch] 几何信标：启动后必打一次，之后每次几何变化再打
setTimeout(reportRealGeometry, 3000);
function position(event: PointerEvent, clamp: boolean) {
  const box = canvas.getBoundingClientRect();
  const rect = videoRect(box.width, box.height, viewArea?.width ?? videoWidth, viewArea?.height ?? videoHeight, preferences.fit);
  return canvasTouch(mapTouch(event.clientX - box.left, event.clientY - box.top, rect, clamp), viewArea);
}
canvas.addEventListener('pointerdown', event => {
  event.preventDefault();
  const point = position(event, false); if (!point) { wakeGear(); return; }
  if (contacts.has(event.pointerId) || contacts.size >= contactLimit || event.button !== 0) return;
  tapRipple(event.clientX, event.clientY);   // [local PoC patch] 本地即时反馈（视觉）
  showTapMask();                             // [local PoC patch] 全屏遮罩 + 转菊花，遮掩转场空档
  playTapSound();                            // [local PoC patch] 点击音效反馈
  worker?.postMessage({ type: 'flush' } satisfies PageCommand);   // 清空积压，下一帧立刻上屏
  const used = new Set([...contacts.values()].map(c => c.id));
  const id = Array.from({ length: contactLimit }, (_, i) => i).find(i => !used.has(i));
  if (id === undefined) return;
  contacts.set(event.pointerId, { id, pressed: true, ...point }); canvas.setPointerCapture(event.pointerId);
  post({ type: 'touch', contacts: [...contacts.values()] });
});
canvas.addEventListener('pointermove', event => {
  const contact = contacts.get(event.pointerId); if (!contact) return;
  event.preventDefault(); const point = position(event, true); if (!point) return;
  contacts.set(event.pointerId, { ...contact, ...point });
  // [local PoC patch — not upstream] 拖动时每个 pointermove 都整帧上报，和视频抢同一条 WebSocket。
  // 合并到一帧一次（同一帧内只发最后的坐标），抬手时取消待发的合并帧，保证释放事件不被覆盖。
  if (moveFrame) return;
  moveFrame = requestAnimationFrame(() => { moveFrame = 0; if (contacts.size) post({ type: 'touch', contacts: [...contacts.values()] }); });
});
canvas.addEventListener('pointerup', event => {
  const contact = contacts.get(event.pointerId); if (!contact) return;
  const point = position(event, true) ?? contact;
  contacts.delete(event.pointerId);
  if (moveFrame) { cancelAnimationFrame(moveFrame); moveFrame = 0; }   // [local PoC patch] 释放优先
  post({ type: 'touch', contacts: [...contacts.values(), { ...contact, x: point.x, y: point.y, pressed: false }] });
  if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
});
canvas.addEventListener('pointercancel', releaseAll);
canvas.addEventListener('lostpointercapture', event => { if (contacts.has(event.pointerId)) releaseAll(); });
document.addEventListener('visibilitychange', () => {
  fullscreenHistory.visibility(document.hidden, performance.now());
  if (!document.hidden) requestAnimationFrame(reportFullscreenExit);
  releaseAll(); post({ type: 'visibility', visible: !document.hidden });
});
window.addEventListener('pagehide', () => { stopCapture(); void audioContext?.close(); releaseAll(); post({ type: 'stop' }); });
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
new ResizeObserver(resize).observe(canvas);
let receiverInfoStarted = false;
let lag: number[] = [], longTaskCount = 0, longTaskTotalMs = 0, previousTick = performance.now(), pageWindow = previousTick;
try {
  new PerformanceObserver(list => { for (const entry of list.getEntries()) { longTaskCount++; longTaskTotalMs += entry.duration; } }).observe({ type: 'longtask', buffered: false });
} catch { /* Long tasks are unavailable in some browsers. */ }
setInterval(() => {
  const now = performance.now(); lag.push(Math.max(0, now - previousTick - 100)); previousTick = now;
  if (now - pageWindow < 1000) return;
  let usedJSHeapSize: number | undefined;
  try { usedJSHeapSize = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize; } catch { /* Optional Chromium heap measurement. */ }
  post({ type: 'page-metrics', metrics: { eventLoopLagAvgMs: lag.reduce((a, b) => a + b, 0) / lag.length, eventLoopLagMaxMs: Math.max(...lag), longTaskCount, longTaskTotalMs, usedJSHeapSize } });
  lag = []; longTaskCount = 0; longTaskTotalMs = 0; pageWindow = now;
}, 100);
async function start(): Promise<void> {
  if (starting || initialized) return;
  starting = true;
  try {
    if (!isSecureContext || !canvas.transferControlToOffscreen || typeof Worker === 'undefined' || typeof VideoDecoder === 'undefined') {
      setState('unsupported'); return;
    }
    setState('connecting');
    const hardware = new Map<string, boolean>();
    void Promise.all(codecCandidates.map(async codec => hardware.set(codec, await codecPowerEfficient(codec)))).then(() => {
      if (hello) { hello = { ...hello, decoders: hello.decoders.map(d => ({ ...d, hardware: hardware.get(d.codecString) ?? false })) }; if (initialized) post({ type: 'hello', hello }); }
    });
    const [probes, refreshHz] = await Promise.all([probeDecoders(), estimateRefreshHz()]);
    hello = { type: 'hello', version: 0, token: pairing.token ?? '',
      decoders: [...new Set(probes.filter(p => p.supported).map(p => p.codecString))].map(codecString => ({ codecString, hardware: hardware.get(codecString) ?? false })),
      // [local PoC patch — not upstream] 首帧 hello 也要用固定几何，否则中继在接入瞬间就按
      // 客户端真实窗口改写 headUnit（之后才被 measuredDisplay 覆盖），连接过程仍会变几何。
      displays: [{ screen: 0, ...(FIXED_GEOMETRY
          ? { ...FIXED_SCREEN, safeArea: { top: 0, right: 0, bottom: 0, left: 0 } }
          : { ...stableScreen.measure(screen.width, screen.height, devicePixelRatio || 1), safeArea: safeArea(devicePixelRatio || 1) }),
        refreshHz }], maxTouchContacts: contactLimit, audio: [], microphone: false };
    hello = withPlayback(frameRateSync.hello(hello), preferences.playback);
    hello = { ...hello, displays: [fullscreen.display(measuredDisplay())] }; displayDebounce.seed(hello.displays[0]);
    resize();
    worker?.terminate(); void audioContext?.close(); audioContext = null; gain = null;
    let workerFailed = false;
    worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    worker.postMessage({ type: 'pacing', enabled: PRESENT_PACING, delayMs: PRESENT_PACING_DELAY } satisfies PageCommand);
    worker.postMessage({ type: 'latestOnly', enabled: LATEST_ONLY } satisfies PageCommand);
    worker.postMessage({ type: 'tapKeySuppress', ms: TAP_KEY_SUPPRESS } satisfies PageCommand);
    worker.postMessage({ type: 'cornerFill', percent: CORNER_FILL } satisfies PageCommand);
    worker.postMessage({ type: 'stallMs', ms: STALL_MS } satisfies PageCommand);
    worker.postMessage({ type: 'audioFade', ms: AUDIO_FADE_MS } satisfies PageCommand);
    lastWorkerTick = performance.now();
    worker.onmessage = (event: MessageEvent<WorkerNotice>) => {
      const message = event.data;
      switch (message.type) {
        case 'worker-tick': {
          // 用主线程自己的时钟，避免 worker 与页面 time origin 不一致
          lastWorkerTick = performance.now();
          if (message.ready) { everReady = true; lastReadyAt = lastWorkerTick; }
          // [local PoC patch] 两条连接各自的活性证据（累计条数 + 静默毫秒）。
          // 用于区分"链路真的停了"和"客户端不再处理消息"：视频停摆时若 mainSilentMs 涨而
          // audioSilentMs 不涨，就是主 socket 的消息不再被处理，而不是网络断。
          try {
            linkDiag = `主socket ${message.mainSilentMs ?? -1}ms前/${message.mainMsgs ?? 0}条 音频socket ${message.audioSilentMs ?? -1}ms前/${message.audioMsgs ?? 0}条`;
            (window as unknown as Record<string, unknown>).__oxpDiag = { ...message, at: Date.now() };
            element('audio-diag').textContent = `${audioDiag} · ${linkDiag}`;
          } catch { }
          break;
        }
        case 'audio-support': supportResult?.(message.aac, !!message.opus); supportResult = null; break;
        case 'audio-active': audioActive = message.active; syncSound(); break;
        case 'mic': requestedMic = message; void microphone(message.request, message.token); break;
        case 'status':
          protocolState = message.text;
          updatePlayback(message); break;
        case 'retry': {
          const until = performance.now() + message.delayMs;
          const tick = () => { if (uiState === 'reconnecting') element('subline').textContent = text.attempt.replace('{attempt}', String(message.attempt)).replace('{seconds}', String(Math.max(0, Math.ceil((until - performance.now()) / 1000)))); };
          tick(); countdown = setInterval(tick, 1000); break;
        }
        case 'hold': updatePlayback(message); break;
        case 'ended': updatePlayback(message); break;
        case 'playing': if (!frameRateSync.synced) applying(false); updatePlayback(message); wakeGear(); break;
        case 'rejected': {
          protocolState = 'Pairing rejected (4401)'; const rejectedState = pairing.rejected(message.token); fragment.delete('k');
          const hash = fragment.toString();
          history.replaceState(null, '', `${location.pathname}${location.search}${hash ? `#${hash}` : ''}`);
          codeInput.value = ''; renderCode(); playback = { state: rejectedState, protocol: protocolState, holding: false }; setState(rejectedState);
          if (rejectedState === 'incorrect' && !reducedMotion()) element('digits').animate?.([{ transform: 'translateX(0)' }, { transform: 'translateX(-6px)' }, { transform: 'translateX(6px)' }, { transform: 'translateX(0)' }], { duration: 250 });
          codeInput.focus(); break;
        }
        case 'view-area': releaseAll(); viewArea = message; pluginSlot.refresh(); break;
        case 'host-ui': if (!fallbackGear) drawer.open(); break;
        case 'display-disconnected': {
          releaseAll(); viewArea = undefined; pluginSlot.refresh(); fullscreen.viewAreas = false; displayGate.welcome();
          const wasSynced = frameRateSync.synced; frameRateSync.disconnect();
          const { frameRate: _, ...legacy } = currentDisplaySettings; currentDisplaySettings = legacy;
          if (wasSynced && hello) { hello = frameRateSync.hello(hello); post({ type: 'hello', hello }); }
          unlockFrameRate(); updateDisplaySettings(); break;
        }
        case 'display-settings':
          unlockFrameRate(); currentDisplaySettings = message; frameRateSync.receive(message); updateDisplaySettings();
          if (message.frameRate !== undefined) {
            preferences.frameRate = frameRateSync.preference; storage.save(preferences); updateSettings();
            if (hello.displays.some(display => display.frameRate !== undefined)) { hello = frameRateSync.hello(hello); post({ type: 'hello', hello }); }
          }
          break;
        case 'welcome':
          if (shouldReload(message.receiverBuild, () => sessionStorage)) { location.reload(); break; }
          fallbackGear = fallbackSettings(message.features); syncGear();
          viewArea = undefined;
          fullscreen.viewAreas = message.features?.includes('view-area') === true;
          displayGate.welcome(message.features); updateDisplaySettings();
          element('relay-version-row').hidden = !message.relay;
          element('relay-name').textContent = message.relay?.name ?? '';
          element('relay-version').textContent = message.relay?.version ?? '';
          pluginSlot.configure(message);
          if (!receiverInfoStarted) { receiverInfoStarted = true; void collectReceiverInfo().then(info => post({ type: 'receiver-info', info })); }
          pairing.welcome(message.token); source.href = message.sourceUrl;
          if (!codeInput.value) break;
          element('paired').hidden = false;
          element('paired').textContent = `✓ ${text.paired}`;
          setTimeout(() => { element('paired').hidden = true; }, reducedMotion() ? 0 : 250);
          break;
        case 'format':
          releaseAll(); videoWidth = message.format?.width ?? 0; videoHeight = message.format?.height ?? 0;
          showCodecInUse(message.format?.codec); updatePictureSize();
          break;
        // [local PoC patch] 画面已稳定（或到上限）→ 立即收起点击遮罩
        case 'tapSettled': hideTapMask(0); break;
        case 'stats': statistics(message); break;
      }
    };
    worker.onerror = () => { workerFailed = true; supportResult?.(false, false); supportResult = null; stopCapture(); releaseAll(); setState('error'); };
    const worklet = await prepareAudio();
    const [aac, opus] = await new Promise<[boolean, boolean]>(resolve => {
      const timeout = setTimeout(() => { supportResult = null; resolve([false, false]); }, 2000);
      supportResult = (supported, opusSupported) => { clearTimeout(timeout); resolve([supported, opusSupported]); };
      post({ type: 'audio-probe' });
    });
    if (workerFailed) throw new Error('Receiver worker failed');
    micAvailable = worklet && typeof navigator.mediaDevices?.getUserMedia === 'function';
    hello = { ...hello, ...audioCapabilities(worklet, aac, preferences.microphone && micAvailable, opus) };
    hello = { ...hello, decoders: hello.decoders.map(d => ({ ...d, hardware: hardware.get(d.codecString) ?? false })) };
    const offscreen = canvas.transferControlToOffscreen();
    const message: PageCommand = { type: 'init', canvas: offscreen, url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/oxp/v0`, hello,
      queueDepth: renderQueueDepth(fragment.get('queue')), audioLink: AUDIO_LINK };
    worker.postMessage(message, [offscreen]); initialized = true;
    post({ type: 'fit', fit: preferences.fit });
    post({ type: 'visibility', visible: !document.hidden });
  } finally { starting = false; }
}
void start().catch(() => setState('error'));

/** [local PoC patch — not upstream] 版本自愈：中继换了产物后，正在跑的旧页面自己换新代码。
 *  背景：每次重建 dist 之后旧页面还在跑老 bundle，得靠人手动加 ?r=… 绕缓存。
 *  做法：用 `cache: 'no-store'` 拉一次自己的 HTML（服务器对 HTML 已发 no-store），把里面引用的
 *  `assets/receiver-*.js` 与正在跑的那个比较；不一致就 reload 一次，并用 sessionStorage 记住
 *  已针对哪个版本 reload 过，避免来回刷新。中继重启期间 fetch 会失败，忽略即可。 */
const runningBundle = (): string | null => {
  for (const el of Array.from(document.scripts)) {
    const m = /assets\/(receiver-[A-Za-z0-9_-]+\.js)/.exec(el.src || '');
    if (m) return m[1];
  }
  return null;
};
async function selfUpdate(intervalMs = 120000): Promise<void> {
  const tick = async (): Promise<void> => {
    try {
      const mine = runningBundle();
      if (!mine) return;
      const response = await fetch(location.pathname, { cache: 'no-store' });
      if (!response.ok) return;
      const m = /assets\/(receiver-[A-Za-z0-9_-]+\.js)/.exec(await response.text());
      if (!m || m[1] === mine) return;
      try { if (sessionStorage.getItem('oxp.bundle') === m[1]) return; sessionStorage.setItem('oxp.bundle', m[1]); } catch { }
      location.reload();
    } catch { /* 中继重启中：下一次再试 */ }
  };
  await tick();
  setInterval(() => void tick(), intervalMs);
}
void selfUpdate();
