// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// Created by riko chen on 2026-10-15

import { expect, it } from 'vitest';
import { soundPrompt } from '../receiver/ui';
import { previewOptions, previewSizes, previewStates } from '../preview-options';

it('chooses exactly one blocked audio action and clears it when audio resumes or sound is disabled', () => {
  for (const playing of [false, true]) {
    expect(soundPrompt(playing, true, 'suspended')).toBe(playing ? 'pill' : 'card');
    for (const state of ['running', 'closed', undefined]) expect(soundPrompt(playing, true, state)).toBeNull();
    expect(soundPrompt(playing, false, 'suspended')).toBeNull();
    // [local PoC patch — not upstream] 提示不再要求"已经有音频流"（audioActive）。原断言是
    // `false` 时不提示，实测那样会一闪而过：浏览器说支持 opus、真 configure 却抛错时，
    // 音频流被立刻拆掉，用户来不及点，随后标签页被静音、画面有声无音却毫无线索。
    expect(soundPrompt(playing, true, 'suspended', false)).toBe(playing ? 'pill' : 'card');
  }
  // A video starting or ending moves the prompt rather than duplicating it.
  expect([false, true, false].map(playing => soundPrompt(playing, true, 'suspended'))).toEqual(['card', 'pill', 'card']);
});
it('defaults to the complete viewport matrix and validates screenshot parameters', () => {
  expect(previewOptions(new URLSearchParams())).toEqual({ state: 'code', language: 'en', page: 'root', sheet: false, large: false, motion: false, sizes: previewSizes });
  expect(previewOptions(new URLSearchParams('state=playingSoundBlocked&lang=zh-CN&sheet=true&large=1&motion=reduce&size=1920x720'))).toEqual({ state: 'playingSoundBlocked', language: 'zh-CN', page: 'root', sheet: true, large: true, motion: true, sizes: [[1920, 720]] });
  for (const state of previewStates) expect(previewOptions(new URLSearchParams({ state })).state).toBe(state);
  expect(previewOptions(new URLSearchParams('state=unknown&lang=fr&sheet=0&large=false&motion=off')).state).toBe('code');
  expect(previewOptions(new URLSearchParams('sheet=0&large=false&motion=off'))).toMatchObject({ sheet: false, large: false, motion: false });
  for (const size of ['0x480', '800x0', '-800x480', '800x480x2', '9999x720', 'all']) expect(previewOptions(new URLSearchParams({ size })).sizes).toEqual(previewSizes);
  expect(previewOptions(new URLSearchParams('size=800X480&sheet&large&motion')).sizes).toEqual([[800, 480]]);
});

it('selects drawer fixtures without retaining floating button coordinates', () => {
  expect(previewOptions(new URLSearchParams('sheet=codec')).page).toBe('codec');
  expect(previewOptions(new URLSearchParams('sheet=missing')).page).toBe('root');
  expect(previewOptions(new URLSearchParams('gear=left:0.3'))).not.toHaveProperty('gear');
});
