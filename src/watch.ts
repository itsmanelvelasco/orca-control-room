// Whether a Control Room or Funnel graph panel is open. The worker API has no "panel opened" or
// "panel closed" event, so each request from a panel renews a lease: the Control Room panel sends
// `room.alive` every ALIVE_MS while it is visible, and the graph page asks every second while
// visible. No request for LEASE_MS: no panel is open, and the worker makes no CLI call.

/** How often a visible Control Room panel says it is open. */
export const ALIVE_MS = 5_000
/** No panel request for this long: every panel is closed or hidden. */
export const LEASE_MS = 15_000

export type Watch = {
  /** A panel asked something. Calls `onOpen` when no panel was open before. */
  touch(): void
  /** A panel asked within LEASE_MS. */
  open(): boolean
}

export function createWatch(opts: { now?: () => number; onOpen?: () => void }): Watch {
  const now = opts.now ?? Date.now
  let last = -Infinity
  const open = (): boolean => now() - last <= LEASE_MS
  return {
    open,
    touch() {
      const was = open()
      last = now()
      if (!was) opts.onOpen?.()
    }
  }
}
