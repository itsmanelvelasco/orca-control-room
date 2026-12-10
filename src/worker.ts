// Control Room worker. Slice 1: the CLI bridge. Slice 2: waits on you. Slice 3: the shipping line.
// Slice 4: the Agents view. Funnel slice 2: the funnel, built from the Waits data.
// - `cli.status`: the CLI path and one timed `bot list` (slice 1's live check).
// - Waits on you (R4, R5, R9): reads every 30 s while a Control Room or Funnel graph panel is open
//   (none open: bot items and gates every 5 minutes), applies each agent event, answers
//   `waits.get`, posts `waits.changed`, opens a wait's place on `waits.open`, notifies new waits
//   once, and keeps the status bar count.
// - The shipping line (R6): src/views/line.
// - The Agents view (R7): src/views/agents, no CLI.
// - The funnel: src/views/funnel, built from the Waits data.
// - The Funnel graph panel (funnel slice 4): src/views/graph, built from the funnel; bot pictures
//   are read here and sent to the panel as data.
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol.ts'
import { createHostCliRunner } from './cli/index.ts'
import type { CliRequest } from './cli/commands.ts'
import { parseBotList, type AgentStatusEvent } from './model/index.ts'
import { createNotifier, NOTIFIED_KEY, NOTIFY_SETTING, STATUS_ITEM, statusBarOf } from './notify.ts'
import { AGENT_READ_GAP_MS, CHECK_MS, createWaitsRefresher, ITEMS_EVERY, PASS_MS, type WaitsSnapshot } from './views/waits/refresh.ts'
import { createWatch } from './watch.ts'
import { registerLine } from './views/line/worker.ts'
import { registerAgents } from './views/agents/worker.ts'
import { registerFunnel } from './views/funnel/worker.ts'
import { registerGraph } from './views/graph/worker.ts'
import type { PictureDeps } from './views/graph/mascots.ts'

export const ORCA_CLI_SETTING = 'orcaCli'
/** Gate id -> when this plugin first saw it, so a restart keeps "since". */
export const GATES_SEEN_KEY = 'waits.gatesSeen'

/** Seams for the worker test: a fake CLI runner and timers. Orca never changes them. */
export const runtime = { createRunner: createHostCliRunner, setInterval, setTimeout, now: (): number => Date.now(), pictureDeps: undefined as (() => PictureDeps) | undefined }

let stop: (() => void) | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let setting: string | null = null
  let notify = true
  const readSettings = async (): Promise<void> => {
    try {
      const all = await orca.settings.get()
      const v = all[ORCA_CLI_SETTING]
      setting = typeof v === 'string' && v.trim() ? v.trim() : null
      notify = all[NOTIFY_SETTING] !== false
    } catch {
      setting = null
    }
  }
  await readSettings()
  // Key names only, never values: enough to see what Orca's worker env lacks.
  orca.log(`worker env: platform=${process.platform} node=${process.version} keys=${Object.keys(process.env).sort().join(',')}`)
  const cli = runtime.createRunner(() => setting)
  // Waits, the Shipping line and the funnel share one runner: an identical call (same argv) made
  // while one runs gets that call's answer (src/cli/run.ts), so overlapping loops run it once.
  const run = (r: CliRequest) => cli.run(r)
  orca.settings.onDidChange(() => {
    void readSettings().then(() => cli.reset())
  })

  const status = async () => {
    const r = await run({ command: 'bot list' })
    const res = cli.lastResolution()
    const cur = cli.current()
    const out = {
      cliPath: cur?.path ?? null,
      source: cur?.source ?? null,
      tried: res?.tried ?? [],
      ok: r.ok,
      ms: r.ms,
      bots: r.ok ? parseBotList(r.result).length : 0,
      error: r.ok ? null : { kind: r.error.kind, message: r.error.message, ...(r.error.code ? { code: r.error.code } : {}) }
    }
    orca.log(`cli.status ${JSON.stringify(out)}`)
    return out
  }
  orca.panels.handle('cli.status', status)
  registerAgents(orca)

  registerLine(orca, { run })

  // One timed `bot list` at start: finds the path for the footer early and leaves a line in
  // `orca plugin logs` that shows the CLI answers from this worker (installed plugins take no dev request).
  void status()

  // ---------- waits ----------

  const notifier = createNotifier({
    show: (title, body) => orca.host.call('notifications.show', { title, body }),
    load: () => orca.storage.get(NOTIFIED_KEY),
    save: (ids) => orca.storage.set(NOTIFIED_KEY, ids),
    enabled: () => notify
  })
  let lastCount = -1
  const onChange = (snap: WaitsSnapshot): void => {
    orca.panels.post('waits.changed', snap)
    if (snap.waits.length !== lastCount) {
      lastCount = snap.waits.length
      void orca.host.call('statusBar.update', { id: STATUS_ITEM, ...statusBarOf(lastCount), icon: 'bell' }).catch((e: unknown) => orca.log(`statusBar.update failed: ${String((e as Error)?.message ?? e)}`))
    }
    void notifier.update(snap.waits, snap.primed).catch(() => undefined)
  }
  let funnel: ReturnType<typeof registerFunnel> | null = null
  const refresher = createWaitsRefresher({
    run,
    onChange,
    onData: () => funnel?.onWaitsChanged(),
    cliPath: () => cli.current()?.path ?? null,
    seen: { load: () => orca.storage.get(GATES_SEEN_KEY), save: (seen) => orca.storage.set(GATES_SEEN_KEY, seen) }
  })

  funnel = registerFunnel(orca, run, () => refresher.data())
  registerGraph(orca, funnel, () => refresher.data(), runtime.pictureDeps)

  // A panel that opens asks for the waits: that counts as open (src/watch.ts).
  orca.panels.handle('waits.get', () => {
    watch.touch()
    return refresher.snapshot()
  })
  orca.panels.handle('waits.open', async (input) => {
    const key = input && typeof input === 'object' && typeof input.key === 'string' ? input.key : ''
    const wait = refresher.snapshot().waits.find((w) => w.key === key)
    if (!wait) return { opened: false, reason: 'unknown' as const }
    const t = wait.target
    if (!t) return { opened: false, reason: 'no_target' as const }
    try {
      if (t.kind === 'terminal') {
        const r = await orca.host.call('terminal.focus', { terminalId: t.terminalId })
        return r.focused ? { opened: true } : { opened: false, reason: 'failed' as const }
      }
      await orca.host.call('workspace.open', { workspaceId: t.workspaceId })
      return { opened: true }
    } catch (e) {
      orca.log(`waits.open failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
      return { opened: false, reason: 'failed' as const }
    }
  })

  // Each CLI call starts a new orca.exe (about 0.8 CPU-s on Windows), so the loops run while a
  // Control Room or Funnel graph panel is open (src/watch.ts), and slowly: one pass every 30 s
  // reads `worktree ps` and the gates; every 2nd pass (60 s) also the bot items, bots, Runs, tasks
  // and workers. A panel that opens gets one full pass at once. With no panel open, one check every
  // 5 minutes reads bots, Runs, bot items and gates (R9: a new question or gate still notifies and
  // the status bar count stays right); agent events update the waits at once, with no CLI call. A
  // loop never starts while its last pass runs (R5: the agent loop never waits on slow item calls).
  const log = (e: unknown): void => orca.log(`waits cycle failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
  let agentRun: Promise<void> | null = null
  let lastAgentRead = -Infinity
  const agentCycle = (): Promise<void> => {
    if (agentRun) return agentRun
    lastAgentRead = runtime.now()
    agentRun = refresher.agentCycle().catch(log).finally(() => {
      agentRun = null
    })
    return agentRun
  }
  let itemRun: Promise<void> | null = null
  let slowDue = false
  const itemCycle = (slow: boolean): Promise<void> => {
    slowDue ||= slow
    if (itemRun) return itemRun
    const full = slowDue
    slowDue = false
    itemRun = refresher.itemCycle(full).catch(log).finally(() => {
      itemRun = null
    })
    return itemRun
  }
  let gateRun: Promise<void> | null = null
  const gateCycle = (): Promise<void> => {
    if (gateRun || itemRun) return gateRun ?? (itemRun as Promise<void>)
    gateRun = refresher.gateCycle().catch(log).finally(() => {
      gateRun = null
    })
    return gateRun
  }
  let passes = 0
  let lastPass = -Infinity
  /** When the no-panel check last ran (a pass counts: it read more). The first runs at start. */
  let lastCheck = -Infinity
  let checkRun: Promise<void> | null = null
  const check = (): void => {
    lastCheck = runtime.now()
    if (checkRun || itemRun) return
    checkRun = refresher.checkCycle().catch(log).finally(() => {
      checkRun = null
    })
  }
  const pass = (): void => {
    lastPass = runtime.now()
    lastCheck = lastPass
    const items = passes % ITEMS_EVERY === 0
    passes++
    void agentCycle()
    void (items ? itemCycle(true) : gateCycle())
  }
  // A panel opened (or came back after LEASE_MS hidden): read everything once, now.
  const watch = createWatch({
    now: () => runtime.now(),
    onOpen: () => {
      passes = 0
      pass()
    }
  })
  orca.panels.handle('room.alive', () => {
    watch.touch()
    return { open: true }
  })
  const timer = runtime.setInterval(() => {
    if (watch.open()) {
      if (runtime.now() - lastPass >= PASS_MS) pass()
    } else if (runtime.now() - lastCheck >= CHECK_MS) check()
  }, TICK_MS)
  // After an agent event: update at once from the event (no CLI call), and while a panel is open
  // read `worktree ps` soon after. An agent that now waits or is blocked may be at a trust prompt,
  // which only `worktree ps` names (R5: the label within 10 s), so that read starts in 0.5 s; after
  // any other event, at most every AGENT_READ_GAP_MS. A read already running when the timer fires
  // may have started before the event, so the read runs again after it: worst case one `ps` still
  // running plus one new `ps`, 2 x 4.3 s live.
  let soon: ReturnType<typeof setTimeout> | null = null
  let soonAt = Infinity
  orca.events.on('agent.status.changed', (e) => {
    const event = e as AgentStatusEvent
    refresher.onAgentEvent(event)
    if (!watch.open()) return
    const waits = event.state === 'waiting' || event.state === 'blocked'
    const wait = waits ? EVENT_READ_MS : Math.max(EVENT_READ_MS, lastAgentRead + AGENT_READ_GAP_MS - runtime.now())
    // A read is already due by then: keep it. A later one gives way to this sooner one.
    if (soon && soonAt <= runtime.now() + wait) return
    if (soon) clearTimeout(soon)
    soonAt = runtime.now() + wait
    soon = runtime.setTimeout(() => {
      soon = null
      soonAt = Infinity
      if (watch.open()) void (agentRun ? agentRun.then(agentCycle) : agentCycle())
    }, wait)
  })
  stop = () => {
    clearInterval(timer)
    if (soon) clearTimeout(soon)
    // End the CLI calls still running, so a stopped worker leaves no child process behind.
    cli.stop?.()
  }
}

/** How often the worker checks whether a pass is due. No CLI call. */
export const TICK_MS = 1_000
/** How soon after an agent event `worktree ps` is read at the earliest: a burst of events is one read. */
export const EVENT_READ_MS = 500

export function deactivate(): void {
  stop?.()
  stop = null
}
