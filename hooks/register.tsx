import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import { ADMIT_MS, apiOf, claudeAgentsVia, INPUT_SCHEMA, loadHistory, loadLocks, machineBudget, releaseByPerson, releaseSession, respond, sharedDirOf, sweep } from './engine'
import type { Input, Ops } from './engine'
import { guardVerdictOf, roomOf, usualHoldsOf } from './table'
import { HEAVY_RESOURCE } from './heavy'
import { gatedOf, gateProblemOf, heavyLockOf, heavyWorkOf, openLostGate, resumeGates, runGated, runInPlace, setHeavyCapacity, takeTurn, withWaitNote } from './turn'
import type { TurnOps } from './turn'
import { bandModelOf } from './band'
import { stackBands } from './bands'
import type { BandView, Slot } from './band'
import { COMMAND, currentOpen, drawBand, drawTable, flush, footerTextOf, tableRowsOf } from './draw'
import type { BandOpen } from './draw'

const bandView = atom({ plugin: 'agents-take-turns', key: 'band' } as const, null as BandView | null)
const bandOpen = atom({ plugin: 'agents-take-turns', key: 'open' } as const, null as BandOpen)

const TOOL = 'locks'
const TOOL_ID = 'mcp__agents-take-turns__locks'

const DESCRIPTION = `Exclusive resources shared by every Claude session on this machine (a simulator or device, a local database, fixed ports, build capacity), so two sessions never use one at once.
Ready without a define: "ios-simulator" and "android-emulator" (one session at a time, Bash refuses their boot commands without a slot) and "port:<number>" for any fixed port, such as "port:8081" for Metro (one session at a time). Acquire one before booting or driving the device, or before starting a server on that port, and release it when done.
Actions: "list" (every resource with its capacity, holders and queue); "history" (per resource, how often a slot was queued for and how long slots waited and were held: what to size a capacity or memoryGb on); "define" (resource, capacity; add memoryGb and/or cores, what one slot uses, and the resource draws on the machine's memory and cores, shared with every other resource defined so, capacity becoming its own max; add guard to have Bash refuse the commands that need a slot of it, or that act on every session's instance at once); "acquire" (resource, label: answers granted, or queued with how many are ahead; when queued, do not touch the resource and end your turn on "Waiting on <resource> for <label>": a GRANTED <resource> message wakes you once a slot frees); "release" (resource, label: frees your slot as soon as you are done, and the next session in line is told); "remove" (resource, refused while another session holds or waits on it).
"label" says what the slot is for, such as a task id; a second slot of the same resource takes another label (T2#2). Every slot of this session is freed when it exits.
Test suites, typechecks, builds and a git push that runs them need no acquire: Bash holds each one back until the machine has room, then runs it. Only when the user asks, change that for the whole machine with "define" on "heavy-commands": capacity is how many suites or builds run at once (2 by default), 0 turns it off, and "remove" goes back to the default.`

type FileIo = {
  exists: (path: string) => Promise<boolean>
  read: (path: string) => Promise<unknown>
  write: (path: string, text: string) => Promise<void>
  run: Ops['run']
  tag: () => Promise<string>
}

/** The variables that place the table, as the Claude Code process has them: `$.process.hookEnv` holds only the session's, while `run` inherits the process's. */
async function tableEnvOf(run: Ops['run']): Promise<Record<string, string>> {
  const out = await run(['/bin/sh', '-c', 'printf "%s\\n%s" "${MACHINE_LOCKS_DIR-}" "${HOME-}"'], 2000)
  const [dir = '', home = ''] = out.stdout.split('\n')
  return { MACHINE_LOCKS_DIR: dir, HOME: home }
}

/**
 * The table's files, shared with every Claude and Codex session on the machine; a write lands whole, by a rename.
 * Only a file that does not exist reads as absent: one that cannot be read throws, rather than pass for an empty table.
 */
function sharedFilesOf(io: FileIo): Pick<Ops, 'readShared' | 'writeShared'> {
  let dir: string | null = null
  const dirOf = async () => (dir ??= sharedDirOf(await tableEnvOf(io.run)))
  return {
    readShared: async name => {
      const file = `${await dirOf()}/${name}.json`
      if (!(await io.exists(file))) return undefined
      const text = await io.read(file)
      if (typeof text !== 'string') throw new Error(`agents-take-turns: ${file} is not text`)
      return JSON.parse(text)
    },
    writeShared: async (name, value) => {
      const file = `${await dirOf()}/${name}.json`
      const tmp = `${file}.${await io.tag()}.tmp`
      await io.write(tmp, JSON.stringify(value))
      const moved = await io.run(['mv', '-f', tmp, file], 2000)
      if (moved.exitCode !== 0) throw new Error(`agents-take-turns: ${tmp} could not replace ${file}`)
    },
  }
}

const unsent: NonNullable<Ops['unsent']> = []
let ownName: { id: string; name: string } | null = null

/** This session's name as `claude agents` lists it, else its folder's: what another session's board shows for its slots. */
async function selfNameOf(id: string, cwd: () => Promise<string>, run: Ops['run']): Promise<string> {
  if (ownName?.id === id) return ownName.name
  const listed = (await claudeAgentsVia(run))?.find(r => r.sessionId === id)?.name
  ownName = { id, name: listed || (await cwd()).split('/').filter(Boolean).pop() || id.slice(0, 8) }
  return ownName.name
}

/**
 * What the lock engine needs of `$`, built from a hook's or from the one `engine.create` returns: the engine
 * takes `$` only as `$.noun.event(...)` at the call site, so that one is never handed to a function.
 */
const opsOf = ($: EngineInterface): Ops => {
  const run: Ops['run'] = (argv, timeoutMs) => $.process.run(argv, { timeoutMs })
  return {
    get: key => $.store.get(key),
    set: (key, value) => $.store.set(key, value),
    ...sharedFilesOf({ exists: file => $.fs.exists(file), read: file => $.fs.read(file), write: (file, text) => $.fs.write(file, text), run, tag: () => $.session.id() }),
    now: () => $.clock.now(),
    sleep: ms => $.clock.sleep(ms),
    id: () => $.session.id(),
    name: async () => selfNameOf(await $.session.id(), () => $.session.cwd(), run),
    run,
    log: text => $.ui.log(text, { to: 'debug' }),
    tool: TOOL_ID,
    send: async (sessionId, text) => (await $.session.send({ to: { sessionId }, text })).isDelivered,
    sendAgent: async (agentId, text) => (await $.session.send({ to: { agentId }, text })).isDelivered,
    submit: text => $.prompt.submit({ text }),
    submitNow: text => $.prompt.submit({ text, wait: false }),
    unsent,
    agents: () => claudeAgentsVia(run),
  }
}

const turnOpsOf = ($: EngineInterface): TurnOps => {
  const o = opsOf($)
  return {
    ...o,
    cwd: () => $.session.cwd(),
    getVersioned: key => $.store.get(key, { isVersioned: true }),
    setIfVersion: async (key, value, version) => (await $.store.set(key, value, { ifVersion: version })).isSet,
    pid: async () => Number((await $.process.hookEnv()).CLAUDE_PID),
    budget: () => machineBudget(o),
    status: text => $.ui.status(text),
  }
}

let refreshes = 0

/** Measures the machine only for what shows it: a wait, which may be for memory, or the open table. */
async function refreshBand($: EngineInterface, o: Ops): Promise<void> {
  const turn = ++refreshes
  const locks = await loadLocks(o)
  const session = await o.id()
  const isWaiting = Object.values(locks).some(l => l.queue.some(h => h.session === session))
  const isMeasured = (isWaiting || (await read($, bandOpen)) !== null) && Object.values(locks).some(l => l.scale)
  const budget = isMeasured ? await machineBudget(o) : null
  const awaited = Object.entries(locks).flatMap(([resource, l]) => (l.queue.some(h => h.session === session) ? [resource] : []))
  const usualMs = awaited.length > 0 ? usualHoldsOf(await loadHistory(o).catch(() => []), awaited) : {}
  const now = await o.now()
  const view: BandView = { session, at: now, locks, room: budget ? roomOf(locks, budget, now) : null, totalMb: budget?.totalMb ?? null, usualMs }
  // A later refresh read a later table, and measuring may have held this one back behind it.
  if (turn !== refreshes) return
  await update($, bandView, () => view)
  await update($, bandOpen, open => currentOpen(view, open))
}

function refreshSoon($: EngineInterface): void {
  const o = opsOf($)
  void refreshBand($, o).catch(error => o.log(`agents-take-turns band: ${String(error)}`))
}

const answer = (text: string) => ({ result: text }) as never

/** A subagent loop and every loop above it: a worker holds the slot its own verification subagent uses. */
async function lineageOf($: EngineInterface, agentId: string): Promise<string[]> {
  const parents = new Map((await $.agent.list().catch(() => [])).map(a => [a.id, a.parentId] as const))
  const lineage = [agentId]
  for (let id = parents.get(agentId); id !== undefined && lineage.length < 8; id = parents.get(id)) lineage.push(id)
  return lineage
}

/** The heavy commands' line is taken by Bash itself: the tool only sizes it. */
async function respondHeavy(t: TurnOps, input: Input): Promise<string> {
  if (input.action !== 'define' && input.action !== 'remove') return `${HEAVY_RESOURCE} needs no ${input.action}: Bash holds a heavy command back until the machine has room, then runs it`
  if (input.action === 'define' && !Number.isFinite(input.capacity)) return 'capacity is required: how many suites or builds run at once, 0 to turn it off'
  const capacity = input.action === 'define' ? Math.max(0, Math.floor(input.capacity as number)) : undefined
  if (!(await setHeavyCapacity(t, capacity))) return `${HEAVY_RESOURCE} not changed: other sessions kept writing to it, ask again`
  if (capacity === undefined) return `${HEAVY_RESOURCE} back to its default`
  return capacity === 0 ? `${HEAVY_RESOURCE} off: heavy commands no longer wait, in every session of this machine` : `${HEAVY_RESOURCE} defined, ${capacity} suites or builds at once`
}

/** The table shows the machine's room, which the band measures only for a wait. */
async function openTable($: EngineInterface, wanted: BandOpen): Promise<void> {
  await update($, bandOpen, () => wanted)
  await refreshBand($, opsOf($))
}

async function releaseFromBand($: EngineInterface, slot: Slot & { onlyQueued?: true }): Promise<void> {
  const o = opsOf($)
  await releaseByPerson(o, slot)
  await refreshBand($, o)
}

/** The tool's answer to one call, from whichever loop made it. */
async function answerCall($: EngineInterface, e: { agentId?: string }): Promise<string> {
  const ownGrants: string[] = []
  const input = e as unknown as Input
  // Every subagent of a session shares its id: a slot taken with no label is labelled by its loop, never the session's.
  const turns = turnOpsOf($)
  const heavy = { lock: () => heavyLockOf(turns), respond: (asked: Input) => respondHeavy(turns, asked) }
  const o = { ...opsOf($), ownGrants, heavy, ...(e.agentId ? { agent: e.agentId } : {}) }
  const reply = await respond(o, e.agentId && !input.label ? { ...input, label: e.agentId } : input)
  await refreshBand($, o).catch(error => o.log(`agents-take-turns band: ${String(error)}`))
  return [reply, ...ownGrants].join('\n')
}

export const register: Register = on => {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (e.props.hasSurvey) return below
    const view = await read($, bandView)
    if (!view) return below
    const open = await read($, bandOpen)
    const show = (wanted: BandOpen) => update($, bandOpen, () => wanted)
    const site = { columns: e.props.bodyColumns, rows: tableRowsOf(e.props.maxRows, e.viewport?.rows) }
    if (open) {
      const release = (slot: Slot) => show('table').then(() => releaseFromBand($, slot))
      const leave = (slot: Slot) => show('table').then(() => releaseFromBand($, { ...slot, onlyQueued: true }))
      return flush(stackBands(below, 'agents-take-turns', drawTable($, e, view, open, site, { show, release, leave })))
    }
    const model = bandModelOf(view)
    const band = model && drawBand($, e, model, site.columns, wanted => openTable($, wanted))
    return band ? flush(stackBands(below, 'agents-take-turns', band)) : below
  })

  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const view = await read($, bandView)
    const model = view && bandModelOf(view)
    if (!model || model.held.length === 0) return next(e)
    return next({ ...e, props: { ...e.props, tail: [e.props.tail, footerTextOf(model)].filter(Boolean).join(' · ') } })
  }).catch(($, e, next) => next(e))

  // A GRANTED comes from the session that freed the slot, once the table says so: the band stops saying it waits.
  on('session.receive', async ($, e, next) => {
    const received = await next(e)
    if (e.text.includes('GRANTED ')) refreshSoon($)
    return received
  }).catch(($, e, next) => next(e))

  on('command.run', { command: COMMAND }, async $ => {
    await openTable($, 'table')
    return {}
  })

  on('engine.create', async (_$, e, next) => {
    const built = await next(e)
    const run: Ops['run'] = (argv, timeoutMs) => built.process.run(argv, { timeoutMs })
    const ops: Ops = {
      get: key => built.store.get(key),
      set: (key, value) => built.store.set(key, value),
      ...sharedFilesOf({ exists: file => built.fs.exists(file), read: file => built.fs.read(file), write: (file, text) => built.fs.write(file, text), run, tag: () => built.session.id() }),
      now: () => built.clock.now(),
      sleep: ms => built.clock.sleep(ms),
      id: () => built.session.id(),
      name: async () => selfNameOf(await built.session.id(), () => built.session.cwd(), run),
      run,
      log: text => built.ui.log(text, { to: 'debug' }),
      tool: TOOL_ID,
      send: async (sessionId, text) => (await built.session.send({ to: { sessionId }, text })).isDelivered,
      sendAgent: async (agentId, text) => (await built.session.send({ to: { agentId }, text })).isDelivered,
      submit: text => built.prompt.submit({ text }),
      submitNow: text => built.prompt.submit({ text, wait: false }),
      agents: () => claudeAgentsVia(run),
    }
    return { ...built, machineLocks: apiOf(ops) }
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const o = opsOf($)
    await $.tool.register({
      name: TOOL,
      description: DESCRIPTION,
      inputSchema: INPUT_SCHEMA,
    })
    const turns = turnOpsOf($)
    const resume = () => void resumeGates(turns).catch(error => o.log(`agents-take-turns heavy: ${String(error)}`))
    resume()
    $.clock.every(ADMIT_MS, () => {
      resume()
      // The sweep may go on for seconds after a grant to this session itself: the band does not wait for its end.
      const submitNow = (text: string) => {
        refreshSoon($)
        return $.prompt.submit({ text, wait: false })
      }
      void sweep({ ...o, submitNow }, () => openLostGate(turns))
        .then(() => refreshBand($, o))
        .catch(error => o.log(`agents-take-turns sweep: ${String(error)}`))
    })
    await refreshBand($, o).catch(error => o.log(`agents-take-turns band: ${String(error)}`))
    await $.command.register({ name: COMMAND, description: 'Show who uses the shared resources of this machine and who waits', immediate: true }).catch(error => o.log(`agents-take-turns command: ${String(error)}`))
    return started
  })

  // A failed hook is absent, and the call then reads as a tool nobody answers. Every action is safe to
  // ask twice, so the call is tried again, and what failed is said in the answer either way.
  on('tool.call', { tool: TOOL_ID }, async ($, e) => answer(await answerCall($, e))).catch(async ($, e, next) => {
    const failed = `${next.error.kind}${next.error.message ? `: ${next.error.message}` : ''}`
    try {
      return answer(`${await answerCall($, e)}\n(agents-take-turns answered on its second try; the first failed, ${failed})`)
    } catch (error) {
      return answer(`agents-take-turns could not answer, twice (${failed}; then ${String(error)}). The table may not have changed: call "list" to read it, then ask again.`)
    }
  })

  // Matching the command text, not what it runs: a script that boots a device passes, this only stops the slip.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const command = (e as unknown as { command?: unknown }).command
    if (typeof command !== 'string') return next(e)
    const reason = guardVerdictOf(await loadLocks(opsOf($)), command, await $.session.id(), TOOL_ID, e.agentId ? await lineageOf($, e.agentId) : undefined)
    return reason ? { deny: reason } : next(e)
  })

  // After the permission check, so a command waits for the machine only once it may run. A failure here never
  // keeps a command from running.
  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    const command = (e as unknown as { command?: unknown }).command
    if (typeof command !== 'string') return next(e)
    const o = turnOpsOf($)
    const gated = gatedOf(command)
    const heavy = await heavyWorkOf(o, gated?.command ?? command)
    if (!heavy) return next(e)
    const ask = { heavy, command: gated?.command ?? command, agent: e.agentId }
    const call = e as unknown as { run_in_background?: unknown; timeout?: unknown }
    if (gated) {
      const problem = await gateProblemOf(o, gated.gate, call)
      return problem ? { deny: problem } : runGated(o, gated.gate, ask, () => next(e))
    }
    const turn = await takeTurn(o, { ...ask, isAborted: () => next.signal.aborted, isBackground: call.run_in_background === true })
    if (turn.kind === 'handback') return { deny: turn.text }
    if (turn.kind === 'aborted') return { deny: `agents-take-turns: interrupted while "${heavy.name}" waited for room; it did not run` }
    return withWaitNote(await (turn.id === undefined ? next(e) : runInPlace(o, turn.id, () => next(e))), turn.waitedMs)
  }).catch(($, e, next) => next(e))

  // A session that ends for good frees its slots. A background session paused by its supervisor ends with
  // `other` and comes back on a message, so it keeps them; a gone one is freed by the sweep once someone waits.
  on('session.end', async ($, e, next) => {
    const o = opsOf($)
    if (e.reason === 'prompt_input_exit' || e.reason === 'clear' || e.reason === 'logout') {
      await releaseSession(o, e.sessionId).catch(error => o.log(`agents-take-turns end: ${String(error)}`))
    }
    return next(e)
  })
}
