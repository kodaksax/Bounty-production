/**
 * Did the swarm use the app at all?
 *
 * Shoal exits normally and writes "0 findings" even when every agent died before its
 * first step (a rejected API key, no browser). That reads as a clean run and turned CI
 * green four times on 2026-12-23. Shoal keeps the reason out of its report: only the
 * dashboard's websocket carries it, as each agent's last thought.
 */

/** True when no agent got far enough to say anything about the app. */
export function testedNothing(summary) {
  if (!summary) return true;
  return !(summary.total > 0) || summary.errored >= summary.total;
}

/** Distinct failure reasons from the events the dashboard replays, with their counts. */
export function errorReasons(events) {
  const last = new Map();
  for (const e of events) {
    if (e?.type === 'agent_state' && e.state?.agentId) last.set(e.state.agentId, e.state);
  }
  const counts = new Map();
  for (const s of last.values()) {
    if (s.status !== 'error') continue;
    const reason = String(s.lastThought || 'no reason given').replace(/\s+/g, ' ').slice(0, 400);
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts].map(([reason, count]) => ({ reason, count }));
}

/** Read the dashboard's replay. Best effort: a run never fails because this did. */
export function readDashboardEvents(port, waitMs = 1500) {
  return new Promise((resolve) => {
    const events = [];
    if (typeof WebSocket === 'undefined') return resolve(events);
    let socket;
    const finish = () => {
      try { socket?.close(); } catch { /* already closed */ }
      resolve(events);
    };
    try {
      socket = new WebSocket('ws://localhost:' + port + '/ws');
    } catch {
      return resolve(events);
    }
    setTimeout(finish, waitMs);
    socket.onerror = () => resolve(events);
    socket.onmessage = (m) => {
      try { events.push(JSON.parse(String(m.data))); } catch { /* not an event */ }
    };
  });
}
