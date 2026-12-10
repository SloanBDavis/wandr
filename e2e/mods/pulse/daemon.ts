/**
 * The computer's half of Pulse (web.tsx draws the rest): a pulse asked for from
 * one device is sent, as an event, to the web code on every device that listens.
 */
import type { Wandr } from '@wandr/mod-api';

export interface Pulse {
  n: number;
}

export function activate(wandr: Wandr): () => void {
  let n = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  // The answer says nothing: what the devices hear comes as an event, a moment later.
  wandr.rpc('pulse', () => {
    n += 1;
    const pulse: Pulse = { n };
    const timer = setTimeout(() => {
      timers.delete(timer);
      wandr.emit('pulse', pulse);
    }, 50);
    timers.add(timer);
  });
  // More than an event may carry: emit throws, and the call fails with its words.
  wandr.rpc('too-much', () => wandr.emit('pulse', { text: 'x'.repeat(70_000) }));

  return () => {
    for (const timer of timers) clearTimeout(timer);
  };
}
