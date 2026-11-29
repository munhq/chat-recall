/**
 * Give the event loop one turn.
 *
 * An `await` on a promise that is already settled only runs the next microtask,
 * so a loop of such awaits never reaches the timer phase. The collector pings the
 * systemd watchdog from a timer: a loop of 19 awaits that each scan 8 MB held the
 * ping back for 7 s, and the same shape over a larger session held it past the
 * 5-minute limit. `setImmediate` runs in the check phase, after the timers of
 * the turn, so the ping and the signal handlers run between two iterations.
 *
 * Costs about 2.4 µs a call, measured on 15,727 sessions in the walk of
 * `syncToTargetInScope`.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}
