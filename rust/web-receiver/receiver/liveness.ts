/**
 * [local PoC patch — not upstream] 半开连接（half-open socket）判定。
 *
 * 场景：中继侧已经把这条 WebSocket 关掉了（例如写进展超时 1011），但中间的反向代理 / NAT
 * 把 FIN 吞了，浏览器始终不触发 `onclose`。于是页面还显示最后一帧、按钮还亮着，
 * 点按却全部发进一条死管道 —— 用户看到的就是"保持一段时间后莫名其妙失去点击响应，刷新才恢复"。
 *
 * 判定依据：worker 每秒发一次 ping，中继每次都会回 pong。一条真正活着的连接不可能连续
 * PONG_TIMEOUT_MS 收不到任何 pong，所以"曾经收到过 pong，然后又长时间收不到"就是死连接。
 *
 * 只在 open + ready + visible 时判定：页面隐藏时会主动 pause（媒体停发），
 * 后台标签页计时器也会被节流，这时不该因为"安静"去重连。
 */
export const PONG_TIMEOUT_MS = 15000;

export function isSocketStale(state: {
  nowMs: number;
  /** 本连接最后一次收到 pong 的时刻（performance.now()）。 */
  lastPongMs: number;
  /** 本连接是否收到过至少一次 pong；没有就还没资格判死。 */
  hasPong: boolean;
  open: boolean;
  ready: boolean;
  visible: boolean;
  timeoutMs?: number;
}): boolean {
  const timeout = state.timeoutMs ?? PONG_TIMEOUT_MS;
  if (!state.open || !state.ready || !state.visible) return false;
  if (!state.hasPong) return false;
  return state.nowMs - state.lastPongMs > timeout;
}
