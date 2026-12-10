// The worker on a mock host with the fixture CLI: waits.get, waits.open, notifications,
// the status bar, agent events. No real CLI runs.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { CliRunner } from '../src/cli/run.ts'
import * as main from '../src/worker.ts'
import { FIXTURE_CLI_PATH, fixtureRun } from './waits-fixture.ts'

const fakeRunner = (): CliRunner => ({
  run: fixtureRun(),
  current: () => ({ path: FIXTURE_CLI_PATH, source: 'app' }),
  lastResolution: () => ({ ok: true, path: FIXTURE_CLI_PATH, source: 'app', tried: [{ path: FIXTURE_CLI_PATH, source: 'app' }] }),
  reset: () => undefined
})

/** Starts the worker; with `open` (the default) a Control Room panel opens at once (`room.alive`). */
async function start(storage: Record<string, any> = { 'waits.notified': [] }, settings: Record<string, any> = { orcaCli: '', notifyNewWaits: true }, open = true) {
  const real = { ...main.runtime }
  const timers: (() => void)[] = []
  /** The "read `worktree ps` soon after an event" timeouts, run by the test. */
  const soon: (() => void)[] = []
  /** Every CLI call, by argv without `--json`. */
  const keys: string[] = []
  let clock = 1795400900000
  main.runtime.now = () => clock
  main.runtime.createRunner = () => ({ ...fakeRunner(), run: fixtureRun((k) => keys.push(k)) })
  main.runtime.setInterval = ((fn: () => void) => (timers.push(fn), 0)) as unknown as typeof setInterval
  main.runtime.setTimeout = ((fn: () => void) => (soon.push(fn), 0)) as unknown as typeof setTimeout
  const host = mockHost({ storage, settings })
  const worker = await mountWorker(main, { host, events: ['agent.status.changed'] })
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((d) => setTimeout(d, 0))
  }
  await settle()
  if (open) {
    await worker.request('room.alive')
    await settle()
  }
  /**
   * Moves the worker's clock `ms` on in 5 s steps, firing its timers at each. With `open`, the
   * panel says it is open at each step, as the real one does every 5 s.
   */
  const later = async (ms: number, open = true) => {
    for (let left = ms; left > 0; left -= 5_000) {
      clock += Math.min(5_000, left)
      if (open) await worker.request('room.alive')
      for (const t of timers) t()
      await settle()
    }
  }
  const done = async () => {
    await worker.deactivate()
    Object.assign(main.runtime, real)
  }
  return { host, worker, settle, timers, soon, keys, later, done }
}

test('no panel open: a check of bots, Runs, items and gates every 5 minutes, which notifies and counts; agent events count at once', async () => {
  const { host, worker, keys, soon, later, settle, done } = await start(undefined, undefined, false)
  const count = (prefix: string) => keys.filter((k) => k.startsWith(prefix)).length
  // The first check runs at the first tick; the next 5 minutes later.
  await later(5_000, false)
  assert.equal(count('bot item list'), 2, 'the 2 bots of the waits case')
  assert.equal(count('orchestration gate-list'), 1)
  assert.equal(count('orchestration run-list'), 1)
  assert.equal(count('bot list'), 2, 'cli.status at start, and the check')
  assert.equal(count('worktree ps'), 0, 'agent waits come from events')
  assert.equal(count('orchestration task-list') + count('orchestration worker-list'), 2, 'only for the pending gate whose task was not read yet')
  // What the check found reaches the status bar and the notifications (R9).
  const bar = (host.callsOf('statusBar.update').at(-1) as any).text as string
  assert.match(bar, /^\d+ waiting$/)
  assert.ok(host.callsOf('notifications.show').length > 0)
  await later(4 * 60_000 + 50_000, false)
  assert.equal(count('bot item list'), 2, 'no read before 5 minutes')
  await later(10_000, false)
  assert.equal(count('bot item list'), 4, 'the check at 5 minutes')
  const n = keys.length
  await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'pane-loose:1', terminalId: 'term_8e4f3fb7-bd76-4a6c-8e92-3f5e3a3a9d44', title: 'Loose agent', state: 'blocked', receivedAt: 1795400800000 })
  await settle()
  assert.equal((host.callsOf('statusBar.update').at(-1) as any).text, `${Number(bar.split(' ')[0]) + 1} waiting`, 'the event adds its wait at once, no CLI call')
  assert.equal(soon.length, 0, 'no `worktree ps` read after the event while no panel is open')
  assert.equal(keys.length, n)
  await done()
})

test('a panel opens: one full read at once; then every 30 s, items every 60 s; it closes: reads stop after 15 s', async () => {
  const { worker, keys, later, settle, done } = await start(undefined, undefined, false)
  keys.length = 0
  await worker.request('waits.get')
  await settle()
  const count = (prefix: string) => keys.filter((k) => k.startsWith(prefix)).length
  assert.equal(count('worktree ps'), 1)
  assert.equal(count('bot list'), 1)
  assert.equal(count('bot item list'), 2, 'the 2 bots of the waits case')
  // The panel stays open (it says so every 5 s).
  await later(30_000)
  assert.equal(count('worktree ps'), 2, '30 s: `worktree ps` and gates')
  assert.equal(count('bot item list'), 2, 'items wait for the 2nd pass')
  assert.equal(count('orchestration gate-list'), 2)
  await later(30_000)
  assert.equal(count('bot item list'), 4, '60 s: items again')
  // No ask for more than LEASE_MS: the panel closed, nothing more is read.
  const n = keys.length
  await later(90_000, false)
  assert.equal(keys.length, n)
  // It opens again: one full read at once.
  await worker.request('room.alive')
  await settle()
  assert.equal(count('bot item list'), 6)
  await done()
})

test('worker: waits.get answers the fixture waits; status bar counts them; one notification each', async () => {
  const { host, worker, done } = await start()
  const snap = (await worker.request('waits.get')) as any
  assert.equal(snap.waits.length, 8, 'no events yet: the event-only agent is missing, and pane-perf:3 still waits (its working event has not come)')
  assert.equal(snap.cliPath, FIXTURE_CLI_PATH)
  const bar = host.callsOf('statusBar.update').at(-1) as any
  assert.equal(bar.text, '8 waiting')
  assert.equal(bar.id, 'waits')
  assert.equal(host.callsOf('notifications.show').length, 3, 'MAX_PER_UPDATE: two waits and one summary')
  assert.ok(worker.posts.some((p) => p.event === 'waits.changed'))
  assert.deepEqual(worker.refusals, [])
  await done()
})

test('worker: a later cycle with the same waits notifies nothing more', async () => {
  const { host, worker, keys, later, done } = await start()
  const n = host.callsOf('notifications.show').length
  const calls = keys.length
  await later(60_000)
  assert.ok(keys.length > calls, 'it read again')
  assert.equal(host.callsOf('notifications.show').length, n)
  assert.deepEqual(worker.refusals, [])
  await done()
})

test('worker: an agent event adds a wait at once and posts it', async () => {
  const { host, worker, settle, soon, done } = await start()
  await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'pane-loose:1', terminalId: 'term_8e4f3fb7-bd76-4a6c-8e92-3f5e3a3a9d44', title: 'Loose agent', state: 'blocked', receivedAt: 1795400800000 })
  await settle()
  const has = async () => ((await worker.request('waits.get')) as any).waits.some((w: any) => w.key === 'agent:term_8e4f3fb7-bd76-4a6c-8e92-3f5e3a3a9d44')
  assert.ok(await has())
  assert.equal((host.callsOf('statusBar.update').at(-1) as any).text, '9 waiting')
  // The read soon after: `worktree ps` does not list that pane (its terminal closed), so the row goes.
  assert.equal(soon.length, 1)
  soon[0]()
  await settle()
  assert.equal(await has(), false)
  assert.equal((host.callsOf('statusBar.update').at(-1) as any).text, '8 waiting')
  await done()
})

test('worker: waits.open focuses a terminal or opens a workspace, by key only', async () => {
  const { host, worker, done } = await start()
  host.respond('terminal.focus', { focused: true })
  host.respond('workspace.open', { opened: true })
  assert.deepEqual(await worker.request('waits.open', { key: 'task:task_a1b2c3d4e5f6' }), { opened: true })
  assert.deepEqual(host.callsOf('terminal.focus').at(-1), { terminalId: 'term_03d70d0b-6eff-4557-a980-036162fa9748' })
  assert.deepEqual(await worker.request('waits.open', { key: 'item:6f3df7d1-33d6-44c6-8e9d-6ac0e3e756d2' }), { opened: true })
  assert.deepEqual(host.callsOf('workspace.open').at(-1), { workspaceId: '90ea16a8-81c0-4382-a6b8-7a3f0ad9f019::/home/alex/bots/atlas' })
  assert.deepEqual(await worker.request('waits.open', { key: 'nope' }), { opened: false, reason: 'unknown' })
  assert.deepEqual(await worker.request('waits.open', { key: { evil: 1 } } as any), { opened: false, reason: 'unknown' })
  assert.deepEqual(worker.refusals, [])
  await done()
})

test('worker: notifications off in settings: none shown', async () => {
  const { host, done } = await start({ 'waits.notified': [] }, { orcaCli: '', notifyNewWaits: false })
  assert.equal(host.callsOf('notifications.show').length, 0)
  await done()
})

test('worker: logs env key names only', async () => {
  const { worker, done } = await start()
  assert.ok(worker.logs.some((l) => l.startsWith('worker env: ') && !l.includes('=C:') && !l.includes('=/')), 'env key names only')
  await done()
})
