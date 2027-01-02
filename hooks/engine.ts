import type { MachineLocks, MachineLocksGuard as Guard, MachineLocksHold as Hold, MachineLocksHolder as Holder, MachineLocksRelease as Release, MachineLocksTable as Locks } from '../types'
import {
  acquireIn,
  admitIn,
  alivePidsOf,
  budgetOf,
  budgetQueueOf,
  builtInLockOf,
  deadHoldersOf,
  defineIn,
  historyStatsOf,
  historyWith,
  holderPidsOf,
  linuxBudgetOf,
  liveSessionsOf,
  LOCKS_KEY,
  longHeldOf,
  nameOf,
  releaseIn,
  removeIn,
  resourceNameOf,
  roomOf,
  untoldIn,
  untoldOf,
  waitReasonOf,
  withBuiltIns,
  withHolder,
} from './table'
import { HEAVY_RESOURCE } from './heavy'
import type { AgentRow, Budget, Shortage } from './table'

export type Run = { exitCode: number; stdout: string; stderr?: string }

/**
 * What the lock engine needs of its host: Claude Code's `$` in the mod, or a Node process in the Codex MCP server.
 * The table and its history are files every host on the machine shares; `get` and `set` keep what only this host
 * reads (when it last swept, which long holds it already flagged).
 */
export type Ops = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown) => Promise<void>
  readShared: (name: string) => Promise<unknown>
  writeShared: (name: string, value: unknown) => Promise<void>
  now: () => Promise<number>
  sleep: (ms: number) => Promise<void>
  id: () => Promise<string>
  /** What another session's list shows for this one's slots. */
  name: () => Promise<string>
  run: (argv: string[], timeoutMs: number) => Promise<Run>
  /** Whether a process runs, for a host that can ask the system itself: the others run `ps`. */
  isAlive?: (pid: number) => boolean
  log: (text: string) => void
  /** How the answers name the lock tool. */
  tool: string
  /** This session's `codex` process: set in Codex, whose holders are known by it. */
  pid?: number
  /** Reaches one subagent of this session, which a message to the session itself would not. */
  sendAgent?: (agentId: string, text: string) => Promise<boolean>
  submit?: (text: string) => Promise<unknown>
  /** Reaches this session inside its running turn, where `submit` waits for the turn to end. */
  submitNow?: (text: string) => Promise<unknown>
  /** Set in Codex, for the life of its process: the slots it queued for and has not heard of since, with the calls that wait for each. */
  queued?: Map<string, { resource: string; label: string; calls: number }>
  /** True once the host gave up on this call: nobody reads its answer. */
  isCancelled?: () => boolean
  /** The slots lost by the person's hand that this session could not be told of yet: its sweep tries again. */
  unsent?: { resource: string; slot: Holder; text: string }[]
  /** `claude agents --json --all`, null when it cannot be read: what tells a Claude holder alive. */
  agents?: () => Promise<AgentRow[] | null>
  /** Set where nothing can wake a waiting session: `acquire` then waits for the slot that long before answering. */
  waitMs?: number
  /** Tells the caller of a waiting `acquire` it is still in line. */
  progress?: (text: string) => void
  /** Set inside a tool call, where a prompt.submit would wait on the very turn the hook holds: grants to this session land here and go out in the tool's answer. */
  ownGrants?: string[]
  /** The subagent loop the tool call runs in, absent on the main loop: workers of one session are told apart by it. */
  agent?: string
  /** The heavy commands' line, as `list` shows it and as the tool sizes it: absent in Codex, whose commands do not wait in it. */
  heavy?: { lock: () => Promise<unknown>; respond: (input: Input) => Promise<string> }
}

/**
 * Where every host on the machine keeps the table, unless MACHINE_LOCKS_DIR says otherwise: under the user's home, never a folder other users can write.
 *
 * This folder, `MUTEX_DIR`, the gate files of `turn.ts`, `MACHINE_LOCKS_*` and `$.machineLocks` keep the name the mod had
 * before it became agents-take-turns: sessions still on the old version must share one table with the new ones.
 */
export function sharedDirOf(env: Record<string, string | undefined>): string {
  if (env.MACHINE_LOCKS_DIR) return env.MACHINE_LOCKS_DIR
  if (!env.HOME) throw new Error('agents-take-turns: neither MACHINE_LOCKS_DIR nor HOME is set, so the table has no folder')
  return `${env.HOME}/.local/state/machine-locks`
}

/** A `mkdir` either creates the folder or fails, atomically: the claim every session of the machine takes before changing the table. */
export const MUTEX_DIR = '/tmp/claude-machine-locks.mutex'
/** A change holds the mutex for milliseconds: one older than this was left by a session killed mid-change. */
const MUTEX_STALE_MS = 10_000
const MUTEX_WAIT_MS = 5_000
/** How both hosts name a command that is not there to start: tried again, it fails the same way. One that timed out, or that a machine short of processes refused, may pass. */
const NEVER_STARTS = /ENOENT|EACCES|not found/i

const HISTORY_KEY = 'history'
const SWEEP_KEY = 'sweepAt'
/** How often a waiter on the machine's budget is checked again: memory frees as a device shuts down, not at its release. */
export const ADMIT_MS = 30_000
const ADMIT_KEY = 'admitAt'
const ALERTED_KEY = 'alerted'
const SWEEP_MS = 3 * 60_000
/** How often a waiting `acquire` reads the table again. */
export const WAIT_POLL_MS = 2_000

const runOrNull = (o: Ops, argv: string[]) => o.run(argv, 2000).catch(() => null)

async function isMutexStale(o: Ops): Promise<boolean> {
  // BSD stat first, GNU stat when it fails.
  let stat = await runOrNull(o, ['stat', '-f', '%m', MUTEX_DIR])
  if (!stat || stat.exitCode !== 0 || !/^\d+$/.test(stat.stdout.trim())) stat = await runOrNull(o, ['stat', '-c', '%Y', MUTEX_DIR])
  if (!stat || stat.exitCode !== 0) return false
  return (await o.now()) - Number(stat.stdout.trim()) * 1000 > MUTEX_STALE_MS
}

/** Runs `body` holding the machine's mutex; a mutex that cannot be taken never blocks the lock, it is only logged. */
async function withMutex<T>(o: Ops, body: () => Promise<T>): Promise<T> {
  const start = await o.now()
  let isHeld = false
  for (;;) {
    let canStart = true
    const made = await o.run(['mkdir', MUTEX_DIR], 2000).catch(error => {
      canStart = !NEVER_STARTS.test(`${(error as { code?: unknown } | null)?.code} ${String(error)}`)
      return null
    })
    if (made?.exitCode === 0) {
      isHeld = true
      break
    }
    if (!canStart || (await o.now()) - start > MUTEX_WAIT_MS) break
    if (await isMutexStale(o)) await runOrNull(o, ['rmdir', MUTEX_DIR])
    else await o.sleep(20)
  }
  if (!isHeld) o.log(`agents-take-turns: ${MUTEX_DIR} not taken, the table changes without it`)
  try {
    return await body()
  } finally {
    if (isHeld) await runOrNull(o, ['rmdir', MUTEX_DIR])
  }
}

/** The table as every session on the machine shares it; before its file exists, the one Claude Code's store held. */
export async function loadLocks(o: Ops): Promise<Locks> {
  return ((await o.readShared('locks')) ?? (await o.get(LOCKS_KEY)) ?? {}) as Locks
}

// A file has no compare-and-set across processes: without the mutex, two sessions that acquire at once both read
// the same table and the last write drops the other's slot, which then believes it holds one.
// Every grant to another Claude session is marked in the same write: a message to it would be held, then lost, when
// the two sessions run in different permission modes, and the send would still answer delivered.
async function changeLocks<T extends { next: Locks }>(o: Ops, change: (all: Locks) => T): Promise<T> {
  return withMutex(o, async () => {
    const all = await loadLocks(o)
    const result = change(all)
    await o.writeShared('locks', untoldIn(all, result.next, await o.id()))
    return result
  })
}

/** `claude agents --json --all`, null when it cannot be read. */
export async function claudeAgentsVia(run: Ops['run']): Promise<AgentRow[] | null> {
  const listed = await run(['claude', 'agents', '--json', '--all'], 15_000).catch(() => null)
  if (!listed || listed.exitCode !== 0) return null
  try {
    return JSON.parse(listed.stdout) as AgentRow[]
  } catch {
    return null
  }
}

async function alivePids(o: Ops, pids: readonly number[]): Promise<Set<number>> {
  if (pids.length === 0) return new Set()
  const { isAlive } = o
  if (isAlive) return new Set(pids.filter(pid => isAlive(pid)))
  const ps = await runOrNull(o, ['ps', '-o', 'pid=', '-p', pids.join(',')])
  // ps exits 1 when none of them runs, and prints nothing. Any other failure says nothing of them: they count as alive.
  const isAnswer = ps && (ps.exitCode === 0 || (ps.exitCode === 1 && !ps.stdout.trim() && !ps.stderr?.trim()))
  return isAnswer ? alivePidsOf(ps.stdout) : new Set(pids)
}

const grantText = (o: Ops, resource: string, h: Holder) =>
  `GRANTED ${resource}${h.label ? ` ${h.label}` : ''}: the slot you queued for is yours now. Release it through ${o.tool} as soon as you are done with it.`

/** Not awaited: the message resolves once it enters a turn, which the caller may be holding up. `onLost` runs when it never entered one. */
function tellSelf(o: Ops, text: string, onLost?: () => Promise<unknown>): void {
  const send = o.submitNow ?? o.submit
  if (!send) return
  void send(`[agents-take-turns] ${text}`)
    .then(sent => (sent as { drop?: string } | undefined)?.drop, error => String(error))
    .then(lost => {
      if (lost === undefined) return
      o.log(`agents-take-turns: not told "${text}" (${lost})`)
      return onLost?.()
    })
    .catch(error => o.log(`agents-take-turns: ${String(error)}`))
}

/**
 * Tells a holder of this session it now has the slot; false when its loop cannot be reached. A Codex holder reads
 * its grant from the table, and another Claude session's own sweep finds it marked untold. A slot taken from a
 * subagent loop belongs to that loop, which only its own session can message.
 */
async function notify(o: Ops, resource: string, h: Holder): Promise<boolean> {
  if (h.pid !== undefined || h.session !== (await o.id())) return true
  const text = grantText(o, resource, h)
  // Marked, it is told again by this session's next sweep.
  const retry = () => changeLocks(o, all => ({ next: withHolder(all, resource, h, { untold: true }) }))
  try {
    if ((h.agent ?? '') === (o.agent ?? '')) {
      if (o.ownGrants) o.ownGrants.push(text)
      else tellSelf(o, text, retry)
      return true
    }
    if (h.agent && o.sendAgent) return await o.sendAgent(h.agent, text)
    tellSelf(o, text, retry)
    return true
  } catch {
    return false
  }
}

/** Tells each promoted holder of this session; a loop that cannot be reached is gone, so its slot goes on to the next in line. */
async function grant(o: Ops, resource: string, promoted: Holder[]): Promise<Holder[]> {
  const granted: Holder[] = []
  const pending = [...promoted]
  while (pending.length > 0) {
    const h = pending.shift() as Holder
    if (await notify(o, resource, h)) {
      granted.push(h)
      continue
    }
    o.log(`agents-take-turns: GRANTED ${resource} did not reach ${nameOf(h)}, its slot goes to the next in line`)
    const now = await o.now()
    pending.push(...(await changeLocks(o, all => releaseIn(all, resource, { session: h.session, label: h.label ?? '' }, now))).promoted)
  }
  return granted
}

export const loadHistory = async (o: Ops) => ((await o.readShared(HISTORY_KEY)) ?? (await o.get(HISTORY_KEY)) ?? []) as Hold[]

async function record(o: Ops, holds: Hold[]): Promise<void> {
  if (holds.length === 0) return
  await withMutex(o, async () => o.writeShared(HISTORY_KEY, historyWith(await loadHistory(o), holds))).catch(error => o.log(`agents-take-turns history: ${String(error)}`))
}

/** Records what a release freed and grants it on. */
async function handOn(o: Ops, resource: string, { released, promoted, holds }: ReturnType<typeof releaseIn>): Promise<Release[]> {
  await record(o, holds)
  if (released.length === 0) return []
  return [{ resource, released, granted: [...(await grant(o, resource, promoted)), ...(await admit(o)).granted] }]
}

export async function release(o: Ops, resource: string, slot: { session: string; label?: string }): Promise<Release[]> {
  const now = await o.now()
  return handOn(o, resource, await changeLocks(o, all => releaseIn(all, resource, slot, now)))
}

/**
 * Frees a slot the person released from the screen, or the place in line they left, and tells the loop that had it:
 * nothing else would stop it from using the slot, or from waiting for a GRANTED that never comes.
 */
export async function releaseByPerson(o: Ops, { resource, ...slot }: { resource: string; label: string; onlyQueued?: true }): Promise<void> {
  const session = await o.id()
  const now = await o.now()
  const freed = await changeLocks(o, all => releaseIn(all, resource, { ...slot, session }, now))
  const [lost] = freed.released
  if (lost) void tellLost(o, resource, lost, freed.holds.length > 0)
  await handOn(o, resource, freed)
}

async function tellLost(o: Ops, resource: string, { label, agent }: Holder, isHeld: boolean): Promise<void> {
  const name = `${resource}${label ? ` ${label}` : ''}`
  const lost = isHeld
    ? `The person released ${name}, which this session held. Stop using it now`
    : `The person left the line for ${name}: no GRANTED will come. Stop waiting for it`
  const text = `${lost}, and do not acquire it again on your own: if your task still needs it, say so and let them decide.`
  const isTold = agent && o.sendAgent ? await o.sendAgent(agent, `[agents-take-turns] ${text}`).catch(() => false) : false
  const slot = { session: await o.id(), name: '', label }
  if (!isTold) tellSelf(o, text, async () => o.unsent?.push({ resource, slot, text }))
}

/** Grants every budgeted waiter the machine has room for now, across resources, and tells each but `asked`, whose caller answers for it; `shortage` is what the next one lacks. */
async function admit(o: Ops, asked?: { resource: string; holder: Holder }): Promise<{ granted: Holder[]; shortage?: Shortage }> {
  if (budgetQueueOf(await loadLocks(o)).length === 0) return { granted: [] }
  const budget = await machineBudget(o)
  const now = await o.now()
  const { promoted, shortage } = await changeLocks(o, all => admitIn(all, budget ? roomOf(all, budget, now) : null, now))
  const granted: Holder[] = []
  let isLost = false
  for (const { resource, holder } of promoted) {
    if (asked?.resource === resource && isSlot(holder, asked.holder)) continue
    const told = await grant(o, resource, [holder])
    granted.push(...told)
    if (told.length === 0) isLost = true
  }
  // A grant that reached nobody freed its slot without promoting anyone: the machine's room goes to the next in line.
  if (!isLost) return { granted, shortage }
  const again = await admit(o, asked)
  return { ...again, granted: [...granted, ...again.granted] }
}

export async function releaseSession(o: Ops, session: string): Promise<Release[]> {
  const all = await loadLocks(o)
  const held = Object.entries(all).filter(([, l]) => [...l.holders, ...l.queue].some(h => h.session === session))
  // One after the other: each release rewrites the whole table.
  const done: Release[] = []
  for (const [resource] of held) done.push(...(await release(o, resource, { session })))
  return done
}

export const apiOf = (o: Ops): MachineLocks => ({
  list: async () => withBuiltIns(await loadLocks(o)),
  release: (resource, session, label) => release(o, resourceNameOf(resource), label === undefined ? { session } : { session, label }),
  releaseSession: session => releaseSession(o, session),
})

export async function machineBudget(o: Ops): Promise<Budget | null> {
  const sys = await runOrNull(o, ['sysctl', '-n', 'vm.loadavg', 'hw.ncpu', 'hw.memsize'])
  const pressure = await runOrNull(o, ['memory_pressure', '-Q'])
  if (sys?.exitCode === 0 && pressure?.exitCode === 0) return budgetOf(sys.stdout, pressure.stdout)
  const [loadavg, nproc, meminfo] = await Promise.all([runOrNull(o, ['cat', '/proc/loadavg']), runOrNull(o, ['nproc']), runOrNull(o, ['cat', '/proc/meminfo'])])
  if (loadavg?.exitCode !== 0 || nproc?.exitCode !== 0 || meminfo?.exitCode !== 0) return null
  return linuxBudgetOf(loadavg.stdout, nproc.stdout, meminfo.stdout)
}

/** A holder whose session is gone never releases: its slot is freed here, and goes to the next in line. */
async function freeDead(o: Ops): Promise<void> {
  const all = await loadLocks(o)
  if (!Object.values(all).some(l => l.holders.length > 0)) return
  const rows = o.agents ? await o.agents() : null
  const alive = await alivePids(o, holderPidsOf(all))
  const dead = deadHoldersOf(all, rows, alive)
  for (const { resource, holder } of dead) {
    const now = await o.now()
    const freed = await changeLocks(o, table => {
      // Started again since `claude agents` was read, its session has told itself of the slot.
      const isStill = table[resource]?.holders.some(h => isSlot(h, holder) && h.since === holder.since && h.untold === holder.untold)
      return isStill ? releaseIn(table, resource, { session: holder.session, label: holder.label ?? '' }, now) : { next: table, released: [], promoted: [], holds: [] }
    })
    if (freed.released.length > 0) o.log(`agents-take-turns: ${nameOf(holder)} is gone, its ${resource} slot is released`)
    await handOn(o, resource, freed)
  }
  // The next in line may be gone too.
  if (dead.length > 0) await freeDead(o)
}

/** Sends the GRANTED of each slot another session's change gave this one: it is marked untold for this session to find. */
async function tellUntold(o: Ops): Promise<void> {
  const session = await o.id()
  for (const { resource, holder } of untoldOf(await loadLocks(o), session)) {
    const { isUntold } = await changeLocks(o, all => ({
      next: withHolder(all, resource, holder, { untold: undefined }),
      isUntold: untoldOf(all, session).some(u => u.resource === resource && isSlot(u.holder, holder)),
    }))
    // Released since it was read, or told by the answer to an acquire.
    if (!isUntold || (await notify(o, resource, holder))) continue
    // Its loop cannot be reached: the main one knows it by its label.
    await notify(o, resource, { ...holder, agent: undefined })
  }
}

/** Says again what the host refused, but for a slot this session has asked for since. */
async function tellUnsent(o: Ops): Promise<void> {
  const again = o.unsent?.splice(0) ?? []
  if (again.length === 0) return
  const all = await loadLocks(o)
  for (const lost of again) {
    const lock = all[lost.resource]
    if (![...(lock?.holders ?? []), ...(lock?.queue ?? [])].some(h => isSlot(h, lost.slot))) tellSelf(o, lost.text, async () => o.unsent?.push(lost))
  }
}

async function alertLongHolds(o: Ops, now: number): Promise<void> {
  if (!o.submit) return
  const session = await o.id()
  const all = await loadLocks(o)
  const alerted = ((await o.get(ALERTED_KEY)) as Record<string, number> | undefined) ?? {}
  const found = longHeldOf(all, session, now, alerted)
  if (found.length === 0) return
  // Keys of holds that ended are dropped, so the record never outgrows the table.
  const current = new Set(Object.entries(all).flatMap(([r, l]) => l.holders.map(h => `${r}:${h.session}:${h.label ?? ''}:${h.since}`)))
  const kept = Object.fromEntries(Object.entries(alerted).filter(([k]) => current.has(k)))
  await o.set(ALERTED_KEY, { ...kept, ...Object.fromEntries(found.map(f => [f.key, now])) })
  void o.submit(
    `[agents-take-turns] This session has held a shared machine slot for long:\n${found.map(f => f.line).join('\n')}\nRelease each one you no longer use through ${o.tool}; when a job still runs under it, keep the slot while the job makes progress, and stop the job only if it is stuck.`,
  )
}

/** True for the one session that gets there first in this period: each machine-wide check runs once, not once per session. */
async function isDue(o: Ops, key: string, periodMs: number, now: number): Promise<boolean> {
  if (now - Number((await o.get(key)) ?? 0) < periodMs - periodMs / 10) return false
  await o.set(key, now)
  return true
}

/** `openLostGate` lets go of a heavy command nobody waits for any more, one per period on the whole machine. */
export async function sweep(o: Ops, openLostGate?: () => Promise<void>): Promise<void> {
  const now = await o.now()
  await tellUntold(o)
  await tellUnsent(o)
  await alertLongHolds(o, now)
  if (await isDue(o, ADMIT_KEY, ADMIT_MS, now)) {
    await openLostGate?.().catch(error => o.log(`agents-take-turns heavy: ${String(error)}`))
    await admit(o)
  }
  if (await isDue(o, SWEEP_KEY, SWEEP_MS, now)) await freeDead(o)
}

export type Input = { action?: string; resource?: string; capacity?: number; memoryGb?: number; cores?: number; label?: string; holder?: string; guard?: Guard }

export const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    action: { enum: ['list', 'history', 'define', 'acquire', 'release', 'remove'] },
    resource: { type: 'string' },
    capacity: { type: 'number' },
    memoryGb: { type: 'number', description: 'define: the memory one slot uses, device and dev server included' },
    cores: { type: 'number', description: 'define: the cores one slot uses' },
    label: { type: 'string', description: 'acquire, release: what the slot is for, such as a task id' },
    holder: { type: 'string', description: 'release: the session id or name of a session that is gone, to free its slot' },
    guard: {
      type: 'object',
      description: 'define: regular expressions matched against Bash commands. ios-simulator and android-emulator watch their device commands without one; an empty object turns that off',
      properties: {
        needs: { type: 'array', items: { type: 'string' }, description: 'commands that run only while this session holds a slot' },
        forbid: { type: 'array', items: { type: 'string' }, description: 'commands that never run: they act on every session at once' },
      },
    },
  },
  required: ['action'],
} as const

async function define(o: Ops, resource: string, input: Input): Promise<string> {
  const capacity = Math.max(1, Math.floor(input.capacity ?? 1))
  const now = await o.now()
  const isBudgeted = (input.memoryGb ?? 0) > 0 || (input.cores ?? 0) > 0
  const scale = isBudgeted ? { max: capacity, ...(input.memoryGb ? { memoryMb: Math.round(input.memoryGb * 1024) } : {}), ...(input.cores ? { cores: input.cores } : {}) } : null
  const { promoted } = await changeLocks(o, all => defineIn(all, resource, capacity, now, scale, input.guard))
  const granted = [...(await grant(o, resource, promoted)), ...(await admit(o)).granted]
  const cost = [input.memoryGb ? `${input.memoryGb} GB` : '', input.cores ? `${input.cores} cores` : ''].filter(Boolean).join(' and ')
  const sizing = isBudgeted ? `, up to ${capacity} slots of ${cost} each, granted from the machine's memory and cores shared with every budgeted resource` : `, capacity ${capacity}`
  return `${resource} defined${sizing}${granted.length ? `, granted to ${granted.map(nameOf).join(', ')}` : ''}`
}

const isSlot = (h: Holder, slot: Holder) => h.session === slot.session && (h.label ?? '') === (slot.label ?? '')

/** Where `holder` stands in its line: a budgeted lock's line runs across every budgeted resource. */
function aheadOf(all: Locks, resource: string, holder: Holder): number {
  const lock = all[resource]
  if (!lock) return -1
  return lock.scale ? budgetQueueOf(all).findIndex(w => w.resource === resource && isSlot(w.holder, holder)) : lock.queue.findIndex(q => isSlot(q, holder))
}

/** Where a waiter stands and what it waits for, in the words of every answer. */
const standingText = (all: Locks, resource: string, ahead: number, now: number, session: string, shortage?: Shortage) => {
  const reason = waitReasonOf(all[resource], now, session, shortage)
  return `${ahead} ahead${reason && `, ${reason}`}`
}

const grantedText = (resource: string) => `${resource} granted: it is yours until you release it`

async function acquire(o: Ops, resource: string, label: string): Promise<string> {
  const now = await o.now()
  const holder: Holder = { session: await o.id(), name: await o.name(), ...(label ? { label } : {}), ...(o.agent ? { agent: o.agent } : {}), ...(o.pid !== undefined ? { pid: o.pid } : {}), since: now }
  const queued = await changeLocks(o, all => acquireIn(all, resource, holder))
  let { outcome, ahead, next: all } = queued
  let shortage: Shortage | undefined
  if (outcome === 'queued' && queued.next[resource]?.scale) {
    shortage = (await admit(o, { resource, holder })).shortage
    all = await loadLocks(o)
    if (all[resource]?.holders.some(h => isSlot(h, holder))) outcome = 'granted'
    else ahead = aheadOf(all, resource, holder)
  }
  if (outcome === 'unknown') return `${resource} is not defined: "list" shows the resources, "define" adds one`
  if (outcome === 'granted') return grantedText(resource)
  if (o.waitMs !== undefined) return waitForGrant(o, resource, holder, shortage)
  return `${resource} queued, ${standingText(all, resource, ahead, now, holder.session, shortage)}: do not use it yet, end your turn on "Waiting on ${resource}${label ? ` for ${label}` : ''}"; a GRANTED ${resource} message wakes you`
}

/**
 * Holds the call until the slot is granted, for hosts that cannot be woken by a message. Past `waitMs` it answers
 * still queued and keeps the place: the same acquire, called again, goes on waiting from there.
 */
async function waitForGrant(o: Ops, resource: string, holder: Holder, shortage?: Shortage): Promise<string> {
  const start = await o.now()
  for (;;) {
    if (o.isCancelled?.()) return ''
    const all = await loadLocks(o)
    const lock = all[resource]
    if (!lock) return `${resource} was removed while this session waited for it`
    if (lock.holders.some(h => isSlot(h, holder))) return grantedText(resource)
    if (!lock.queue.some(q => isSlot(q, holder))) return `${resource}: this session's place in line was released; call acquire again to queue`
    const now = await o.now()
    // Another slot this session had queued for is its own now: it is told at once, rather than hold it unknowingly.
    const isGrantedAnother = unheardOf(o, all, holder.session).length > 0
    const standing = standingText(all, resource, aheadOf(all, resource, holder), now, holder.session, shortage)
    const minutes = Math.floor((now - start) / 60_000)
    if (isGrantedAnother || now - start >= (o.waitMs ?? 0)) {
      return `${resource} still queued, ${standing}: your place is kept after ${minutes} min of waiting. Do not use ${resource} yet; call acquire again with the same resource and label to go on waiting.`
    }
    o.progress?.(`${resource}: queued, ${standing}; waiting for ${minutes} min so far`)
    await o.sleep(WAIT_POLL_MS)
    if (lock.scale && (await isDue(o, ADMIT_KEY, ADMIT_MS, await o.now()))) shortage = (await admit(o, { resource, holder })).shortage
    if (await isDue(o, SWEEP_KEY, ADMIT_MS, await o.now())) await freeDead(o)
  }
}

/** Another session's slot is freed only once that session is gone: a live one is asked to release it itself. */
async function releaseFor(o: Ops, resource: string, input: Input): Promise<string> {
  const lock = (await loadLocks(o))[resource] ?? builtInLockOf(resource)
  if (!lock) return `${resource} is not defined`
  const own = await o.id()
  const found = input.holder ? [...lock.holders, ...lock.queue].find(h => h.session === input.holder || h.name === input.holder) : undefined
  const target = input.holder ? found?.session : own
  if (!target) return `${input.holder} holds no slot of ${resource}`
  if (target !== own) {
    const isRunning =
      found?.pid !== undefined
        ? (await alivePids(o, [found.pid])).has(found.pid)
        : await (async () => {
            const rows = o.agents ? await o.agents() : null
            return rows === null || liveSessionsOf(rows).has(target)
          })()
    if (isRunning) return `${input.holder} is still running: ask it to release ${resource}; nothing released`
  }
  const done = await release(o, resource, input.label ? { session: target, label: input.label } : { session: target })
  if (done.length === 0) return `${resource}: no slot of this session to release`
  const handed = done.flatMap(d => d.granted.map(nameOf))
  return `${resource} released${handed.length ? `, granted to ${handed.join(', ')}` : ''}`
}

/** The slots this Codex session queued for and was granted since, but those a call in progress will answer for. */
const unheardOf = (o: Ops, all: Locks, session: string): { key: string; resource: string; holder: Holder }[] =>
  [...(o.queued ?? [])].flatMap(([key, { resource, label, calls }]) => {
    const holder = calls === 0 ? all[resource]?.holders.find(h => isSlot(h, { session, name: '', label })) : undefined
    return holder ? [{ key, resource, holder }] : []
  })

/** `acquire`, whose granted answer counts as the GRANTED of that slot. */
async function acquireOnce(o: Ops, resource: string, label: string): Promise<string> {
  const key = JSON.stringify([resource, label])
  const callsNow = () => o.queued?.get(key)?.calls ?? 0
  o.queued?.set(key, { resource, label, calls: callsNow() + 1 })
  let isTold = false
  try {
    const reply = await acquire(o, resource, label)
    isTold = reply === grantedText(resource) && !o.isCancelled?.()
    if (!isTold || o.pid !== undefined) return reply
    const holder = { session: await o.id(), name: '', label }
    if ((await loadLocks(o))[resource]?.holders.some(h => isSlot(h, holder) && h.untold)) await changeLocks(o, all => ({ next: withHolder(all, resource, holder, { untold: undefined }) }))
    return reply
  } finally {
    if (isTold) o.queued?.delete(key)
    // Gone, another call of this process already said it is granted.
    else if (o.queued?.has(key)) o.queued.set(key, { resource, label, calls: Math.max(0, callsNow() - 1) })
  }
}

export async function respond(o: Ops, input: Input): Promise<string> {
  const reply = await answerTo(o, input)
  if (!o.queued?.size) return reply
  const all = await loadLocks(o)
  const session = await o.id()
  if (o.isCancelled?.()) return reply
  for (const { key, resource, holder } of unheardOf(o, all, session)) {
    o.queued.delete(key)
    o.ownGrants?.push(grantText(o, resource, holder))
  }
  for (const [key, { resource, label, calls }] of o.queued) {
    if (calls === 0 && !all[resource]?.queue.some(q => isSlot(q, { session, name: '', label }))) o.queued.delete(key)
  }
  return reply
}

async function answerTo(o: Ops, input: Input): Promise<string> {
  const { action = '', label = '' } = input
  const resource = resourceNameOf(input.resource ?? '')
  if (action === 'list') return JSON.stringify({ ...withBuiltIns(await loadLocks(o)), ...(o.heavy ? { [HEAVY_RESOURCE]: await o.heavy.lock() } : {}) }, null, 1)
  if (action === 'history') return JSON.stringify(historyStatsOf(await loadHistory(o)), null, 1)
  if (resource === '') return 'resource is required'
  if (resource === HEAVY_RESOURCE) return o.heavy ? o.heavy.respond(input) : `${HEAVY_RESOURCE} is a line of Claude Code sessions only: nothing to take or change from here`
  if (action === 'define') return define(o, resource, input)
  if (action === 'acquire') return acquireOnce(o, resource, label)
  if (action === 'release') return releaseFor(o, resource, input)
  if (action === 'remove') {
    const session = await o.id()
    const { heldBy } = await changeLocks(o, all => removeIn(all, resource, session))
    if (heldBy.length) return `${resource} kept: another session still holds or waits on it (${heldBy.join(', ')})`
    return builtInLockOf(resource) ? `${resource} is built in: back to its default, one session at a time` : `${resource} removed`
  }
  return `unknown action ${action}`
}
