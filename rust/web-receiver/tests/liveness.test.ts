// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { PONG_TIMEOUT_MS, isSocketStale } from '../receiver/liveness';

const base = { nowMs: 100_000, lastPongMs: 98_000, hasPong: true, open: true, ready: true, visible: true };

describe('half-open socket liveness', () => {
  it('keeps a connection that answered recently', () => {
    expect(isSocketStale(base)).toBe(false);
  });
  it('abandons a connection that stops answering pings while the page is front and streaming', () => {
    expect(isSocketStale({ ...base, lastPongMs: base.nowMs - PONG_TIMEOUT_MS - 1 })).toBe(true);
  });
  it('does not judge before the socket ever answered a ping', () => {
    expect(isSocketStale({ ...base, lastPongMs: 0, hasPong: false })).toBe(false);
  });
  it('does not fight a hidden page, a closed socket or an unfinished handshake', () => {
    const silent = base.nowMs - PONG_TIMEOUT_MS - 1;
    expect(isSocketStale({ ...base, lastPongMs: silent, visible: false })).toBe(false);
    expect(isSocketStale({ ...base, lastPongMs: silent, open: false })).toBe(false);
    expect(isSocketStale({ ...base, lastPongMs: silent, ready: false })).toBe(false);
  });
  it('honours an explicit timeout', () => {
    expect(isSocketStale({ ...base, lastPongMs: base.nowMs - 3000, timeoutMs: 2000 })).toBe(true);
    expect(isSocketStale({ ...base, lastPongMs: base.nowMs - 3000, timeoutMs: 9000 })).toBe(false);
  });
});
