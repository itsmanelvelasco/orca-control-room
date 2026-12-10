// How many Orca CLI calls the worker starts per minute, per open panel. Each call starts a new
// orca.exe (0.72-0.80 CPU-s on Windows), so this count is the plugin's CPU cost.
// The worker runs on a virtual clock: its timers, Date.now and every CLI call (2.5 s each, the
// middle of the 1.7-4.3 s measured live) move with it. 10 bots, 2 live Runs, every call answers. The panels are
// simulated by their requests, at the rate the real panels send them.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { CliRequest } from '../src/cli/commands.ts'
import type { CliResult, CliRunner } from '../src/cli/run.ts'
import * as main from '../src/worker.ts'
import { resultOf } from './helpers.ts'
import { cliKey, FIXTURE_CLI_PATH, fixtureRun } from './waits-fixture.ts'

const LATENCY_MS = 2_500
const MINUTES = 6
/** The first minute is the warm-up (the read at open); the rate is over the 5 minutes after it. */
const WARMUP_MS = 60_000
const T0 = 1_795_400_000_000
/** The 9 bots and 4 Runs (2 live) of the recorded CLI fixtures; the other answers come from the waits case. */
const BOTS = (resultOf('cli/bot-list.json') as { bots: unknown[] }).bots
const RUNS = resultOf('cli/orchestration-run-list.json')
/** The 10th bot, added to the 9 of the fixture. */
const EXTRA_BOT = { id: '0b8c9e43-2f1d-4c55-9a77-5e1f3b2a6c90', name: 'Tenth', agent: 'claude', paused: false, linked: [], specialty: 'Spare bot (specialty 10)', chats: { count: 1, home: true } }

type Timer = { at: number; every: number | null; fn: () => void; dead: boolean }
/** A panel: the requests it sends, `every` ms apart (null: once, at open). */
type Ask = { name: string; input?: unknown; every: number | null }

export type Rate = { total: number; perMinute: number; byCommand: Record<string, number> }

async function flush(): Promise<void> {
  // setImmediate, not setTimeout(0): Windows clamps the latter, and the loop runs about 2,000 times.
  for (let i = 0; i < 4; i++) await new Promise((d) => setImmediate(d))
}

/** Runs the worker for MINUTES virtual minutes with `asks` as the open panels; counts CLI calls after the warm-up. */
export async function measure(asks: Ask[]): Promise<Rate> {
  let clock = T0
  const timers: Timer[] = []
  const add = (fn: () => void, ms: number, every: boolean): Timer => {
    const t = { at: clock + Math.max(ms, 0), every: every ? Math.max(ms, 1) : null, fn, dead: false }
    timers.push(t)
    return t
  }
  const calls: { at: number; key: string }[] = []
  const base = fixtureRun()
  const run = (r: CliRequest): Promise<CliResult> => {
    const key = cliKey(r)
    calls.push({ at: clock, key })
    return new Promise((done) => {
      add(() => {
        void base(r).then((res) => {
          // Every call answers: the fixture's failures would end passes early and hide calls.
          const ok = (result: unknown): CliResult => ({ ok: true, result, ms: LATENCY_MS, cliPath: FIXTURE_CLI_PATH })
          if (key === 'bot list') done(ok({ bots: [...BOTS, EXTRA_BOT] }))
          else if (key === 'orchestration run-list') done(ok(RUNS))
          else done(res.ok ? res : ok({}))
        })
      }, LATENCY_MS, false)
    })
  }
  const runner: CliRunner = {
    run,
    current: () => ({ path: FIXTURE_CLI_PATH, source: 'app' }),
    lastResolution: () => ({ ok: true, path: FIXTURE_CLI_PATH, source: 'app', tried: [{ path: FIXTURE_CLI_PATH, source: 'app' }] }),
    reset: () => undefined
  }
  const real = { ...main.runtime }
  const realNow = Date.now
  Date.now = () => clock
  main.runtime.createRunner = () => runner
  main.runtime.now = () => clock
  main.runtime.setInterval = ((fn: () => void, ms: number) => add(fn, ms, true)) as unknown as typeof setInterval
  main.runtime.setTimeout = ((fn: () => void, ms: number) => add(fn, ms, false)) as unknown as typeof setTimeout
  main.runtime.pictureDeps = () => ({ platform: 'linux', execPath: '/opt/Orca/orca', homedir: '/home/alex', readdir: async () => [], stat: async () => ({ isFile: false, size: 0, mtimeMs: 0 }), readFile: async () => new Uint8Array() })
  try {
    const host = mockHost({ storage: { 'waits.notified': [] }, settings: { orcaCli: '', notifyNewWaits: true } })
    const worker = await mountWorker(main, { host, events: ['agent.status.changed'] })
    await flush()
    // Each panel ask, like the real panels: never two of one kind at once.
    for (const a of asks) {
      let busy = false
      const ask = (): void => {
        if (busy) return
        busy = true
        void Promise.resolve(worker.request(a.name as never, a.input as never))
          .catch(() => undefined)
          .finally(() => {
            busy = false
          })
      }
      ask()
      if (a.every !== null) add(ask, a.every, true)
    }
    await flush()
    const end = T0 + MINUTES * 60_000
    for (;;) {
      const next = timers.filter((t) => !t.dead).sort((a, b) => a.at - b.at)[0]
      if (!next || next.at > end) break
      clock = next.at
      if (next.every === null) next.dead = true
      else next.at += next.every
      next.fn()
      await flush()
    }
    await worker.deactivate()
  } finally {
    Object.assign(main.runtime, real)
    Date.now = realNow
  }
  const counted = calls.filter((c) => c.at >= T0 + WARMUP_MS)
  const byCommand: Record<string, number> = {}
  for (const c of counted) {
    const name = c.key.replace(/ --(bot|run|id|task|limit) \S+/g, '')
    byCommand[name] = (byCommand[name] ?? 0) + 1
  }
  const minutes = (MINUTES * 60_000 - WARMUP_MS) / 60_000
  return { total: counted.length, perMinute: Math.round((counted.length / minutes) * 10) / 10, byCommand }
}

/** The real panels' asks. ALIVE: the panels' "I am open" ask (on main there is none: it is refused). */
const ALIVE: Ask = { name: 'room.alive', every: 5_000 }
export const SCENARIOS: Record<string, Ask[]> = {
  'no panel open': [],
  'Control Room, Waits tab': [ALIVE, { name: 'waits.get', every: null }],
  'Control Room, Shipping line tab': [ALIVE, { name: 'waits.get', every: null }, { name: 'line.snapshot', input: { force: false }, every: 1_000 }],
  'Control Room, Agents tab': [ALIVE, { name: 'waits.get', every: null }, { name: 'agents.get', input: { force: false }, every: 4_000 }],
  'Control Room, Funnel tab': [ALIVE, { name: 'waits.get', every: null }, { name: 'funnel.snapshot', input: { force: false }, every: 1_000 }],
  'Funnel graph panel': [ALIVE, { name: 'graph.snapshot', input: { force: false }, every: 1_000 }, { name: 'graph.pictures', every: 30_000 }]
}

test('polling rate: CLI calls per minute, per open panel (10 bots, 2.5 s a call)', async () => {
  const out: Record<string, Rate> = {}
  for (const [name, asks] of Object.entries(SCENARIOS)) out[name] = await measure(asks)
  for (const [name, r] of Object.entries(out)) console.log(`polling-rate | ${name} | ${r.perMinute}/min | ${JSON.stringify(r.byCommand)}`)
  // On v0.2.0 (main, 6973af7) the same test gave 45/min with no panel open (the status bar item
  // kept polling), 45 with the Control Room open, 66.8 on its Shipping line tab and 89.8 with the
  // Funnel tab or the graph panel open.
  // No panel open: one check every 5 minutes (bots, Runs, 10 bots' items, 2 Runs' gates: 14 calls).
  const idle = out['no panel open']
  assert.ok(idle.perMinute >= 2 && idle.perMinute <= 3, `no panel open: ${idle.perMinute}/min`)
  assert.equal(idle.byCommand['worktree ps --agent-wait'] ?? 0, 0, 'no panel open: agent waits come from events')
  for (const tab of ['Waits', 'Agents']) assert.ok(out[`Control Room, ${tab} tab`].perMinute <= 22, `${tab} tab: ${out[`Control Room, ${tab} tab`].perMinute}/min`)
  assert.ok(out['Control Room, Shipping line tab'].perMinute <= 45)
  assert.ok(out['Control Room, Funnel tab'].perMinute <= 53)
  assert.ok(out['Funnel graph panel'].perMinute <= 53)
})
