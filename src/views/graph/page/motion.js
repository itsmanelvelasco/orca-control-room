// @ts-check
// Funnel graph: stops the wire motion when nobody needs it. The wires tick (graph.css), and each
// tick costs a re-raster of the SVG, so `still` goes on <body> (it pauses every wire):
// - 30 s after the graph last changed. page.js redraws #graph only when its markup changes, so a
//   change there is a new snapshot that shows something new. Any change starts the motion again.
// - while the page is hidden. It comes back on show only if the graph changed in the last 30 s.
// Under reduced motion the CSS keeps everything still anyway. No network, no `orca`, no Node.

export const IDLE_MS = 30_000

/**
 * The still/moving state, apart from the DOM so the tests can drive it with their own timers.
 * @param {(still: boolean) => void} setStill
 * @param {{ set: (f: () => void, ms: number) => unknown, clear: (t: any) => void }} timers
 */
export function createMotion(setStill, timers) {
  /** @type {unknown} */
  let timer
  let idle = false
  let hidden = false
  const show = () => setStill(idle || hidden)
  return {
    /** The graph changed: move for IDLE_MS more. */
    changed() {
      idle = false
      timers.clear(timer)
      timer = timers.set(() => {
        idle = true
        show()
      }, IDLE_MS)
      show()
    },
    /** @param {boolean} h */
    setHidden(h) {
      hidden = h
      show()
    }
  }
}

const graph = typeof document === 'undefined' ? null : document.getElementById('graph')
if (graph) {
  const motion = createMotion((still) => document.body.classList.toggle('still', still), {
    set: (f, ms) => setTimeout(f, ms),
    clear: (t) => clearTimeout(t)
  })
  new MutationObserver(() => motion.changed()).observe(graph, { childList: true })
  document.addEventListener('visibilitychange', () => motion.setHidden(document.hidden))
  motion.setHidden(document.hidden)
  motion.changed()
}
