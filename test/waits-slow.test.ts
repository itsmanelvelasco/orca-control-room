// R5 AC with a slow CLI: an agent at a trust prompt gets its "trust this folder" label within
// 10 s, even when every other CLI call takes 2.5 s (live: 1.6-2.7 s each). The real worker runs
// with its timers, clock and the fake CLI's delays scaled down 5 times, so 10 s of Orca time is 2 s.
// The worker reads only while a panel is open, so a Control Room panel is open throughout; the
// prompt sends an agent event (Claude Code's trust prompt arrives as `waiting`), and the worker
// reads `worktree ps` 0.5 s after it. The worst case: the event lands 0.5 s after a `ps` read
// started (too early to see the prompt), and `ps` takes 4.3 s, the slowest seen live.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { CliRequest } from '../src/cli/commands.ts'
import type { CliResult, CliRunner } from '../src/cli/run.ts'
import * as main from '../src/worker.ts'
import { TRUST_LABEL } from '../src/views/waits/collect.ts'
import { fixture } from './helpers.ts'
import { FIXTURE_CLI_PATH } from './waits-fixture.ts'

const SCALE = 5
/** Orca time in ms -> test time in ms. */
const t = (ms: number): number => ms / SCALE
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

const OTHER_MS = 2_500
const BOTS = Array.from({ length: 4 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`)
const TRUST_CASE = fixture('cases/trust-blocked-agent.json')
const TRUST = TRUST_CASE.worktreePsAgentWait as { ok: true; result: unknown }
/** The event Orca sent live at that prompt: `waiting`, no reason. */
const TRUST_EVENT = TRUST_CASE.agentStatusChanged[1]

/**
 * Runs the worker with a panel open; `when` waits for the moment of the prompt (given the start
 * times of each `worktree ps` read, test time). Returns the Orca ms from the prompt to its label.
 */
async function trustLabelAfter(PS_MS: number, when: (psStarts: number[], t0: number) => Promise<void>): Promise<{ ms: number; kinds: string[] }> {
  let trustFrom = Infinity
  const kinds: string[] = []
  const psStarts: number[] = []
  const run = async (r: CliRequest): Promise<CliResult> => {
    kinds.push(r.command)
    const started = Date.now()
    if (r.command === 'worktree ps') psStarts.push(started)
    await sleep(t(r.command === 'worktree ps' ? PS_MS : OTHER_MS))
    // `worktree ps` reports the prompt only when the call starts after the agent reached it.
    if (r.command === 'worktree ps' && started >= trustFrom) return { ok: true, result: TRUST.result, ms: PS_MS, cliPath: FIXTURE_CLI_PATH }
    // 4 bots and 2 Runs, as on a live account: a full item pass is 4 x 2.5 s of items after
    // 2.5 s of lists and 2 x 2.5 s of tasks, about 17.5 s.
    if (r.command === 'bot list') return { ok: true, result: { bots: BOTS.map((id, i) => ({ id, name: `Bot ${i}` })) }, ms: OTHER_MS, cliPath: FIXTURE_CLI_PATH }
    if (r.command === 'orchestration run-list') return { ok: true, result: { runs: [{ id: 'run_aaa' }, { id: 'run_bbb' }] }, ms: OTHER_MS, cliPath: FIXTURE_CLI_PATH }
    // Before the prompt, no agent waits (the fixture's own list has trust prompts already).
    if (r.command === 'worktree ps') return { ok: true, result: { worktrees: [] }, ms: PS_MS, cliPath: FIXTURE_CLI_PATH }
    return { ok: true, result: {}, ms: OTHER_MS, cliPath: FIXTURE_CLI_PATH }
  }
  const runner: CliRunner = {
    run,
    current: () => ({ path: FIXTURE_CLI_PATH, source: 'app' }),
    lastResolution: () => ({ ok: true, path: FIXTURE_CLI_PATH, source: 'app', tried: [{ path: FIXTURE_CLI_PATH, source: 'app' }] }),
    reset: () => undefined
  }
  const real = { ...main.runtime }
  main.runtime.createRunner = () => runner
  const t0 = Date.now()
  main.runtime.now = () => t0 + (Date.now() - t0) * SCALE
  main.runtime.setInterval = ((fn: () => void, ms: number) => setInterval(fn, t(ms))) as unknown as typeof setInterval
  main.runtime.setTimeout = ((fn: () => void, ms: number) => setTimeout(fn, t(ms))) as unknown as typeof setTimeout
  const host = mockHost({ storage: { 'waits.notified': [] }, settings: { orcaCli: '', notifyNewWaits: true } })
  const worker = await mountWorker(main, { host, events: ['agent.status.changed'] })
  // The panel says it is open every 5 s of Orca time, as the real one does.
  const alive = setInterval(() => void worker.request('room.alive'), t(5_000))
  await worker.request('room.alive')
  try {
    await when(psStarts, t0)
    trustFrom = Date.now()
    await worker.emit('agent.status.changed', TRUST_EVENT)
    let shownAfter = Infinity
    while (Date.now() - trustFrom < t(20_000)) {
      const snap = (await worker.request('waits.get')) as { waits: { label: string }[] }
      if (snap.waits.some((w) => w.label === TRUST_LABEL)) {
        shownAfter = (Date.now() - trustFrom) * SCALE
        break
      }
      await sleep(2)
    }
    return { ms: shownAfter, kinds }
  } finally {
    clearInterval(alive)
    await worker.deactivate()
    Object.assign(main.runtime, real)
  }
}

test('R5 AC, slow CLI: the trust label shows within 10 s while item and gate calls take 2.5 s each', async () => {
  // Both loops run a while (12 s of Orca time), then the agent reaches the trust prompt.
  const { ms, kinds } = await trustLabelAfter(2_000, () => sleep(t(12_000)))
  assert.ok(ms <= 10_000, `trust label after ${Math.round(ms)} ms of Orca time`)
  // The test means something: the item loop read every bot, so its pass is longer than 10 s.
  assert.ok(kinds.filter((k) => k === 'bot item list').length >= BOTS.length, 'every bot read')
})

test('R5 AC, worst case: the prompt comes 0.5 s after a `worktree ps` read starts, and `ps` takes 4.3 s', async () => {
  // The 30 s pass: its `ps` read starts at 30 s of Orca time, after the first item pass ended.
  const { ms } = await trustLabelAfter(4_300, async (psStarts, t0) => {
    while (!psStarts.some((s) => s - t0 >= t(25_000))) await sleep(2)
    const start = psStarts.find((s) => s - t0 >= t(25_000)) as number
    await sleep(Math.max(0, start + t(500) - Date.now()))
  })
  // That read misses the prompt; the next starts when it ends: 3.8 s + 4.3 s, about 8.1 s.
  assert.ok(ms <= 10_000, `trust label after ${Math.round(ms)} ms of Orca time`)
})
