import { expect, test } from 'claude-code/testing'

import { resultOf } from '../codex/result'
import { release, releaseByPerson, respond, sharedDirOf, sweep } from '../hooks/engine'
import type { Ops, Run } from '../hooks/engine'

/** One machine: the table's files, the mutex, the clock and the running processes every host shares. */
function machine() {
  const files = new Map<string, unknown>()
  const clock = { now: 1_000_000, onSleep: async () => {} }
  const running = new Set<number>()
  /** How the next `ps` ends in place of answering, as `execFile` reports it. */
  const probe: { failure?: { error: object; stdout: string; stderr?: string } } = {}
  let mutex = false
  const run = async (argv: string[]): Promise<Run> => {
    if (argv[0] === 'mkdir') return mutex ? { exitCode: 1, stdout: '' } : ((mutex = true), { exitCode: 0, stdout: '' })
    if (argv[0] === 'rmdir') return (mutex = false), { exitCode: 0, stdout: '' }
    if (argv[0] === 'ps') {
      if (probe.failure) return resultOf(probe.failure.error, probe.failure.stdout, probe.failure.stderr)
      const alive = (argv[argv.length - 1] ?? '').split(',').map(Number).filter(pid => running.has(pid))
      return { exitCode: alive.length ? 0 : 1, stdout: alive.map(pid => `${pid}\n`).join('') }
    }
    return { exitCode: 1, stdout: '' }
  }
  const submitted: string[] = []
  const base = (session: string): Ops => {
    const scratch = new Map<string, unknown>()
    return {
      get: async key => scratch.get(key),
      set: async (key, value) => void scratch.set(key, value),
      readShared: async name => (files.has(name) ? JSON.parse(JSON.stringify(files.get(name))) : undefined),
      writeShared: async (name, value) => void files.set(name, JSON.parse(JSON.stringify(value))),
      now: async () => clock.now,
      sleep: async ms => {
        clock.now += ms
        await clock.onSleep()
      },
      id: async () => session,
      name: async () => session,
      run,
      log: () => {},
      tool: 'locks',
    }
  }
  const claude = (session: string): Ops => ({
    ...base(session),
    submit: async text => void submitted.push(text),
    agents: async () => [{ sessionId: 'claude-a', state: 'working', pid: 1 }, { sessionId: 'claude-b', state: 'working', pid: 2 }],
  })
  const codex = (pid: number, waitMs = 60_000): Ops => (running.add(pid), { ...base(`codex:${pid}`), pid, waitMs, queued: new Map() })
  return { files, clock, running, probe, submitted, claude, codex }
}

test('a Codex session waits in its acquire call until a Claude session releases, and is never marked untold', async () => {
  const m = machine()
  const a = m.claude('claude-a')
  await respond(a, { action: 'define', resource: 'db', capacity: 1 })
  expect(await respond(a, { action: 'acquire', resource: 'db' })).toContain('granted')
  let polls = 0
  m.clock.onSleep = async () => {
    if (++polls === 3) await release(a, 'db', { session: 'claude-a' })
  }
  expect(await respond(m.codex(41), { action: 'acquire', resource: 'db', label: 'T1' })).toBe('db granted: it is yours until you release it')
  expect(polls).toBe(3)
  expect(JSON.stringify(m.files.get('locks'))).not.toContain('untold')
})

test('a waiting Codex acquire answers still queued past its wait, and the same call keeps its place', async () => {
  const m = machine()
  const a = m.claude('claude-a')
  await respond(a, { action: 'define', resource: 'db', capacity: 1 })
  await respond(a, { action: 'acquire', resource: 'db' })
  const x = m.codex(41, 10_000)
  expect(await respond(x, { action: 'acquire', resource: 'db', label: 'T1' })).toBe(
    'db still queued, 0 ahead, held by claude-a for less than 1 min: your place is kept after 0 min of waiting. Do not use db yet; call acquire again with the same resource and label to go on waiting.',
  )
  await respond(m.codex(42, 4_000), { action: 'acquire', resource: 'db' })
  const table = (await x.readShared('locks')) as { db: { queue: { session: string }[] } }
  expect(table.db.queue.map(q => q.session)).toEqual(['codex:41', 'codex:42'])
})

test('a queued acquire says who holds the slot and since when, in Claude and in Codex', async () => {
  const m = machine()
  const a = m.claude('claude-a')
  await respond(a, { action: 'define', resource: 'db', capacity: 1 })
  await respond(a, { action: 'acquire', resource: 'db' })
  m.clock.now += 12 * 60_000
  expect(await respond(m.claude('claude-b'), { action: 'acquire', resource: 'db' })).toStartWith('db queued, 0 ahead, held by claude-a for 12 min: do not use it yet')
  const told: string[] = []
  await respond({ ...m.codex(41, 2_000), progress: text => void told.push(text) }, { action: 'acquire', resource: 'db' })
  expect(told).toEqual(['db: queued, 1 ahead, held by claude-a for 12 min; waiting for 0 min so far'])
})

test('a queued acquire says the machine is short of memory rather than name a holder', async () => {
  const m = machine()
  const measured = (o: Ops): Ops => ({
    ...o,
    run: async (argv, timeoutMs) => {
      if (argv[0] === 'sysctl') return { exitCode: 0, stdout: '{ 1.00 1.00 1.00 }\n8\n17179869184\n' }
      if (argv[0] === 'memory_pressure') return { exitCode: 0, stdout: 'System-wide memory free percentage: 50%' }
      return o.run(argv, timeoutMs)
    },
  })
  const a = measured(m.claude('claude-a'))
  await respond(a, { action: 'define', resource: 'sim', capacity: 3, memoryGb: 4 })
  expect(await respond(a, { action: 'acquire', resource: 'sim' })).toContain('granted')
  expect(await respond(measured(m.claude('claude-b')), { action: 'acquire', resource: 'sim' })).toStartWith('sim queued, 0 ahead, memory is low:')
  expect(await respond(measured(m.codex(41, 2_000)), { action: 'acquire', resource: 'sim' })).toStartWith('sim still queued, 1 ahead, memory is low:')
})

test('a Claude session granted from Codex is marked untold, and its own sweep tells it once', async () => {
  const m = machine()
  const x = m.codex(41)
  await respond(x, { action: 'define', resource: 'db', capacity: 1 })
  await respond(x, { action: 'acquire', resource: 'db' })
  const a = m.claude('claude-a')
  expect(await respond(a, { action: 'acquire', resource: 'db' })).toContain('queued, 0 ahead')
  expect(await respond(x, { action: 'release', resource: 'db' })).toBe('db released, granted to claude-a')
  const table = (await x.readShared('locks')) as { db: { holders: { session: string; untold?: boolean }[] } }
  expect(table.db.holders).toEqual([expect.objectContaining({ session: 'claude-a', untold: true })])
  await sweep(a)
  await sweep(a)
  expect(m.submitted.filter(s => s.includes('GRANTED db'))).toHaveLength(1)
  const after = (await a.readShared('locks')) as { db: { holders: { untold?: boolean }[] } }
  expect(after.db.holders[0]?.untold).toBeUndefined()
})

test('a Codex holder whose process is gone is freed once someone waits, and a live one keeps its slot', async () => {
  const m = machine()
  const x = m.codex(41)
  await respond(x, { action: 'define', resource: 'db', capacity: 1 })
  await respond(x, { action: 'acquire', resource: 'db' })
  const a = m.claude('claude-a')
  await respond(a, { action: 'acquire', resource: 'db' })
  expect(await respond(a, { action: 'release', resource: 'db', holder: 'codex:41' })).toContain('still running')
  m.running.delete(41)
  expect(await respond(a, { action: 'release', resource: 'db', holder: 'codex:41' })).toBe('db released, granted to claude-a')
})

const UNRUN: { how: string; error: object; stdout: string; stderr?: string }[] = [
  { how: 'timed out', error: { killed: true, code: null, signal: 'SIGTERM' }, stdout: '' },
  { how: 'timed out after part of its answer', error: { killed: true, code: null, signal: 'SIGTERM' }, stdout: '42\n' },
  { how: 'timed out yet exited with a code', error: { killed: true, code: 1, signal: null }, stdout: '' },
  { how: 'is missing', error: { code: 'ENOENT' }, stdout: '' },
  { how: 'exits with another code', error: { killed: false, code: 2, signal: null }, stdout: '' },
  { how: 'exits 1 with an error', error: { killed: false, code: 1, signal: null }, stdout: '', stderr: 'ps: unrecognized option: p\n' },
]

for (const { how, error, stdout, stderr } of UNRUN) {
  test(`a live Codex holder keeps its slot when ps ${how}`, async () => {
    const m = machine()
    const a = m.claude('claude-a')
    await respond(m.codex(41), { action: 'acquire', resource: 'port:8081' })
    await respond(a, { action: 'acquire', resource: 'port:8081' })
    m.probe.failure = { error, stdout, stderr }
    await sweep(a)
    expect(await respond(a, { action: 'release', resource: 'port:8081', holder: 'codex:41' })).toContain('still running')
    const table = (await a.readShared('locks')) as Record<string, { holders: { session: string }[] }>
    expect(table['port:8081']?.holders.map(h => h.session)).toEqual(['codex:41'])
  })
}

test('a ps that ran and found no process exits with a code, and frees the gone holder', async () => {
  const m = machine()
  const a = m.claude('claude-a')
  await respond(m.codex(41), { action: 'acquire', resource: 'port:8081' })
  await respond(a, { action: 'acquire', resource: 'port:8081' })
  m.probe.failure = { error: { killed: false, code: 1, signal: null }, stdout: '' }
  await sweep(a)
  const table = (await a.readShared('locks')) as Record<string, { holders: { session: string }[] }>
  expect(table['port:8081']?.holders.map(h => h.session)).toEqual(['claude-a'])
})

test('a ps that lists the live processes frees the gone holder, whatever else it warns of', async () => {
  const m = machine()
  const a = m.claude('claude-a')
  await respond(m.codex(41), { action: 'acquire', resource: 'port:8081' })
  m.probe.failure = { error: { code: 0 }, stdout: '42\n', stderr: 'warning: a library could not be preloaded\n' }
  expect(await respond(a, { action: 'release', resource: 'port:8081', holder: 'codex:41' })).toBe('port:8081 released')
})

test('a host that asks the system itself frees a gone Codex holder without ps, and keeps a live one', async () => {
  const m = machine()
  const x = { ...m.codex(41), isAlive: (pid: number) => m.running.has(pid) }
  await respond(m.codex(42), { action: 'acquire', resource: 'port:8081' })
  await respond(m.codex(43), { action: 'acquire', resource: 'port:8082' })
  await respond(x, { action: 'define', resource: 'db', capacity: 1 })
  m.probe.failure = { error: { code: 'ENOENT' }, stdout: '' }
  m.running.delete(42)
  expect(await respond(x, { action: 'release', resource: 'port:8081', holder: 'codex:42' })).toBe('port:8081 released')
  expect(await respond(x, { action: 'release', resource: 'port:8082', holder: 'codex:43' })).toContain('still running')
})

test('a mkdir that could not run is tried again, and the table changes under the mutex', async () => {
  const m = machine()
  const x = m.codex(41)
  const logs: string[] = []
  let tries = 0
  const run: Ops['run'] = async (argv, timeoutMs) => {
    if (argv[0] === 'mkdir' && ++tries === 1) return resultOf({ killed: true, code: null, signal: 'SIGTERM' }, '')
    return x.run(argv, timeoutMs)
  }
  await respond({ ...x, run, log: text => void logs.push(text) }, { action: 'acquire', resource: 'port:8081' })
  expect(logs.filter(text => text.includes('not taken'))).toEqual([])
})

/** A session whose `mkdir` fails as `fail` says, and what it logs of the mutex. */
function withoutMkdir(m: ReturnType<typeof machine>, fail: (tries: number) => Run | undefined) {
  const x = m.codex(41)
  const logs: string[] = []
  let tries = 0
  const run: Ops['run'] = async (argv, timeoutMs) => (argv[0] === 'mkdir' ? fail(++tries) : undefined) ?? x.run(argv, timeoutMs)
  return { o: { ...x, run, log: (text: string) => void logs.push(text) }, untaken: () => logs.filter(text => text.includes('not taken')) }
}

for (const [host, error] of [['Node', { code: 'ENOENT' }], ['Claude Code', new Error('Executable not found in $PATH: "mkdir"')]] as const) {
  test(`a mkdir that can never start, as ${host} says it, holds a table change for less than a second`, async () => {
    const m = machine()
    const { o, untaken } = withoutMkdir(m, () => resultOf(error, ''))
    const start = m.clock.now
    await respond(o, { action: 'define', resource: 'db', capacity: 1 })
    expect(m.clock.now - start).toBeLessThan(1000)
    expect(untaken()).toHaveLength(1)
  })
}

test('a mkdir the machine has no process left for is tried until it starts, and the table changes under the mutex', async () => {
  const m = machine()
  const start = m.clock.now
  const { o, untaken } = withoutMkdir(m, () => (m.clock.now - start < 2000 ? resultOf({ code: 'EAGAIN' }, '') : undefined))
  await respond(o, { action: 'define', resource: 'db', capacity: 1 })
  expect(untaken()).toEqual([])
})

test('a mkdir that times out twice is tried a third time, and the table changes under the mutex', async () => {
  const m = machine()
  const { o, untaken } = withoutMkdir(m, tries => {
    if (tries > 2) return undefined
    m.clock.now += 2000
    return resultOf({ killed: true, code: null, signal: 'SIGTERM' }, '')
  })
  await respond(o, { action: 'define', resource: 'db', capacity: 1 })
  expect(untaken()).toEqual([])
})

test('a Codex session shares the built-in devices and ports, and the heavy commands are not its line', async () => {
  const m = machine()
  const x = m.codex(41)
  expect(Object.keys(JSON.parse(await respond(x, { action: 'list' })))).toEqual(['ios-simulator', 'android-emulator'])
  expect(await respond(x, { action: 'acquire', resource: 'port:08081' })).toContain('port:8081 granted')
  expect(await respond(m.claude('claude-a'), { action: 'acquire', resource: 'port:8081' })).toContain('port:8081 queued, 0 ahead')
  expect(await respond(x, { action: 'define', resource: 'heavy-commands', capacity: 0 })).toContain('Claude Code sessions only')
  expect(Object.keys((await x.readShared('locks')) as object)).toEqual(['port:8081'])
})

test('the sweep frees a gone Codex holder only once someone waits, and keeps a live one', async () => {
  const m = machine()
  const a = m.claude('claude-a')
  await respond(m.codex(41), { action: 'acquire', resource: 'port:8081' })
  await respond(m.codex(42), { action: 'acquire', resource: 'port:8082' })
  await respond(a, { action: 'acquire', resource: 'port:8082' })
  m.running.delete(41)
  const holders = async () => Object.values((await a.readShared('locks')) as Record<string, { holders: { session: string }[] }>).map(l => l.holders.map(h => h.session))
  await sweep(a)
  expect(await holders()).toEqual([['codex:41'], ['codex:42']])
  await respond(a, { action: 'acquire', resource: 'port:8081' })
  m.clock.now += 3 * 60_000
  await sweep(a)
  expect(await holders()).toEqual([['claude-a'], ['codex:42']])
})

test('the table is read from the store until its file exists', async () => {
  const m = machine()
  const a = m.claude('claude-a')
  await a.set('locks', { db: { capacity: 1, holders: [], queue: [] } })
  expect(await respond(a, { action: 'acquire', resource: 'db' })).toContain('granted')
  expect(m.files.has('locks')).toBe(true)
})

test('the table lives under the home folder, never in a folder other users can write', () => {
  expect(sharedDirOf({ HOME: '/home/u' })).toBe('/home/u/.local/state/machine-locks')
  expect(sharedDirOf({ MACHINE_LOCKS_DIR: '/d', HOME: '/home/u' })).toBe('/d')
  expect(() => sharedDirOf({})).toThrow('neither MACHINE_LOCKS_DIR nor HOME')
})

test('a session that waits for two budgeted resources is told its rank for the one it asks', async () => {
  const m = machine()
  const measured = (o: Ops): Ops => ({ ...o, run: async (argv, timeoutMs) => (argv[0] === 'sysctl' ? { exitCode: 0, stdout: '{ 2.00 2.00 2.00 }\n16\n34359738368' } : argv[0] === 'memory_pressure' ? { exitCode: 0, stdout: 'free percentage: 21%' } : o.run(argv, timeoutMs)) })
  const [a, b] = [measured(m.claude('claude-a')), measured(m.claude('claude-b'))]
  for (const resource of ['sim', 'emulator']) await respond(a, { action: 'define', resource, capacity: 2, memoryGb: 4 })
  expect(await respond(a, { action: 'acquire', resource: 'sim' })).toStartWith('sim queued, 0 ahead')
  m.clock.now += 1000
  expect(await respond(b, { action: 'acquire', resource: 'sim' })).toStartWith('sim queued, 1 ahead')
  m.clock.now += 1000
  expect(await respond(a, { action: 'acquire', resource: 'emulator' })).toStartWith('emulator queued, 2 ahead')
})

/** What the machine measures: `freePercent` of 32 GB, on idle cores. A slot of 4 GB needs a third free, the fifth always kept included. */
const withRoom = (o: Ops, room: { freePercent: number }): Ops => ({
  ...o,
  run: async (argv, timeoutMs) => {
    if (argv[0] === 'sysctl') return { exitCode: 0, stdout: '{ 1.00 1.00 1.00 }\n16\n34359738368' }
    if (argv[0] === 'memory_pressure') return { exitCode: 0, stdout: `free percentage: ${room.freePercent}%` }
    return o.run(argv, timeoutMs)
  },
})

for (const label of ['', 'T1']) {
  const slot = label ? { label } : {}
  const named = label ? ` ${label}` : ''

  test(`a session that asks for a second budgeted resource is told when that grants it the first${named && ', both labelled'}`, async () => {
    const m = machine()
    const room = { freePercent: 21 }
    const ownGrants: string[] = []
    const a: Ops = { ...withRoom(m.claude('claude-a'), room), ownGrants }
    for (const resource of ['sim', 'emulator']) await respond(a, { action: 'define', resource, capacity: 1, memoryGb: 4 })
    expect(await respond(a, { action: 'acquire', resource: 'sim', ...slot })).toStartWith('sim queued')
    m.clock.now += 1000
    room.freePercent = 40
    expect(await respond(a, { action: 'acquire', resource: 'emulator', ...slot })).toStartWith('emulator queued')
    expect(ownGrants).toEqual([expect.stringContaining(`GRANTED sim${named}: the slot you queued for is yours now`)])
  })

  test(`a Codex session is told of the first in the answer of its second acquire${named && ', both labelled'}`, async () => {
    const m = machine()
    const room = { freePercent: 21 }
    const ownGrants: string[] = []
    const x: Ops = { ...withRoom(m.codex(41, 4_000), room), ownGrants }
    for (const resource of ['sim', 'emulator']) await respond(x, { action: 'define', resource, capacity: 1, memoryGb: 4 })
    expect(await respond(x, { action: 'acquire', resource: 'sim', ...slot })).toStartWith('sim still queued')
    m.clock.now += 1000
    room.freePercent = 40
    expect(await respond(x, { action: 'acquire', resource: 'emulator', ...slot })).toStartWith('emulator still queued')
    await respond(x, { action: 'list' })
    expect(ownGrants).toEqual([expect.stringContaining(`GRANTED sim${named}: the slot you queued for is yours now`)])
  })
}

test('a Codex session waiting for one slot is told at once that another session freed the one it had queued for', async () => {
  const m = machine()
  const a = m.claude('claude-a')
  for (const resource of ['db', 'disk']) {
    await respond(a, { action: 'define', resource, capacity: 1 })
    await respond(a, { action: 'acquire', resource })
  }
  const ownGrants: string[] = []
  const x: Ops = { ...m.codex(41, 60_000), ownGrants }
  expect(await respond({ ...x, waitMs: 0 }, { action: 'acquire', resource: 'db' })).toStartWith('db still queued')
  let polls = 0
  m.clock.onSleep = async () => {
    if (++polls === 2) await release(a, 'db', { session: 'claude-a' })
  }
  const answer = await respond(x, { action: 'acquire', resource: 'disk' })
  expect(polls).toBe(2)
  expect(answer).toStartWith('disk still queued, 0 ahead')
  expect(ownGrants).toEqual([expect.stringContaining('GRANTED db: the slot you queued for is yours now')])
  await release(a, 'disk', { session: 'claude-a' })
  expect(await respond(x, { action: 'acquire', resource: 'disk' })).toBe('disk granted: it is yours until you release it')
  expect(await respond(x, { action: 'release', resource: 'disk' })).toBe('disk released')
  expect(ownGrants).toHaveLength(1)
})

/** `db` and `disk`, both held by the Claude session `a`. */
async function twoTaken(m: ReturnType<typeof machine>): Promise<Ops> {
  const a = m.claude('claude-a')
  for (const resource of ['db', 'disk']) {
    await respond(a, { action: 'define', resource, capacity: 1 })
    await respond(a, { action: 'acquire', resource })
  }
  return a
}

test('two conversations of one Codex process that wait each hear only of their own slot', async () => {
  const m = machine()
  const a = await twoTaken(m)
  const x = m.codex(41)
  const calls = (['db', 'disk'] as const).map(resource => ({ resource, ownGrants: [] as string[] }))
  let polls = 0
  m.clock.onSleep = async () => {
    if (++polls === 4) await release(a, 'db', { session: 'claude-a' })
    if (polls === 12) await release(a, 'disk', { session: 'claude-a' })
  }
  const answers = await Promise.all(calls.map(({ resource, ownGrants }) => respond({ ...x, ownGrants }, { action: 'acquire', resource })))
  expect(answers).toEqual(['db granted: it is yours until you release it', 'disk granted: it is yours until you release it'])
  expect(calls.flatMap(c => c.ownGrants)).toEqual([])
})

test('a Codex call given up on stops waiting, keeps its place, and leaves its grant for the next answer', async () => {
  const m = machine()
  const a = await twoTaken(m)
  const ownGrants: string[] = []
  const x: Ops = { ...m.codex(41), ownGrants }
  let isCancelled = false
  let polls = 0
  m.clock.onSleep = async () => {
    polls += 1
    isCancelled = true
    await release(a, 'db', { session: 'claude-a' })
  }
  await respond({ ...x, isCancelled: () => isCancelled }, { action: 'acquire', resource: 'db' })
  expect([polls, ownGrants]).toEqual([1, []])
  await respond(x, { action: 'list' })
  expect(ownGrants).toEqual([expect.stringContaining('GRANTED db:')])
})

test('a cancelled Codex call asked again is answered once, and tells no other conversation', async () => {
  const m = machine()
  const a = await twoTaken(m)
  const x = m.codex(41)
  let polls = 0
  m.clock.onSleep = async () => {
    if (++polls === 9) await release(a, 'db', { session: 'claude-a' })
    if (polls === 18) await release(a, 'disk', { session: 'claude-a' })
  }
  const others: string[] = []
  const [, again, other] = await Promise.all([
    respond({ ...x, isCancelled: () => polls > 2 }, { action: 'acquire', resource: 'db' }),
    respond(x, { action: 'acquire', resource: 'db' }),
    respond({ ...x, ownGrants: others }, { action: 'acquire', resource: 'disk' }),
  ])
  expect([again, other]).toEqual(['db granted: it is yours until you release it', 'disk granted: it is yours until you release it'])
  expect(others).toEqual([])
})

test('a slot another server of the same Codex process took is nobody else\'s news', async () => {
  const m = machine()
  await respond(m.codex(41), { action: 'acquire', resource: 'port:8081' })
  const ownGrants: string[] = []
  await respond({ ...m.codex(41), ownGrants }, { action: 'list' })
  expect(ownGrants).toEqual([])
})

test('a GRANTED the host refused is sent again by the next sweep', async () => {
  const m = machine()
  const prompts: string[] = []
  const answers = [{ drop: 'a Stop stands' }, { text: '' }]
  const a: Ops = { ...m.claude('claude-a'), submitNow: async text => (prompts.push(text), answers.shift()) }
  await respond(a, { action: 'define', resource: 'db', capacity: 1 })
  for (const label of ['T1', 'T2']) await respond(a, { action: 'acquire', resource: 'db', label })
  await release(a, 'db', { session: 'claude-a', label: 'T1' })
  for (let i = 0; i < 3; i++) await sweep(a)
  expect(prompts).toEqual([expect.stringContaining('GRANTED db T2'), expect.stringContaining('GRANTED db T2')])
})

test('a cancelled Codex call that wakes after its slot was asked again and granted says nothing more', async () => {
  const m = machine()
  const a = await twoTaken(m)
  const ownGrants: string[] = []
  const x: Ops = { ...m.codex(41), ownGrants }
  let again = ''
  let isCancelled = false
  m.clock.onSleep = async () => {
    if (isCancelled) return
    isCancelled = true
    await release(a, 'db', { session: 'claude-a' })
    again = await respond(x, { action: 'acquire', resource: 'db' })
  }
  await respond({ ...x, isCancelled: () => isCancelled }, { action: 'acquire', resource: 'db' })
  await respond(x, { action: 'list' })
  expect(again).toContain('db granted')
  expect(ownGrants).toEqual([])
})

test('a slot the person took back is told again until the host lets the message in, unless it was asked for since', async () => {
  const m = machine()
  const prompts: string[] = []
  const host = { isStopped: true }
  const a: Ops = { ...m.claude('claude-a'), unsent: [], submitNow: async text => (prompts.push(text), host.isStopped ? { drop: 'a Stop stands' } : { text }) }
  for (const resource of ['db', 'disk']) {
    await respond(a, { action: 'define', resource, capacity: 1 })
    await respond(a, { action: 'acquire', resource })
    await releaseByPerson(a, { resource, label: '' })
  }
  await sweep(a)
  await respond(a, { action: 'acquire', resource: 'disk' })
  host.isStopped = false
  prompts.length = 0
  await sweep(a)
  await sweep(a)
  expect(prompts).toEqual([expect.stringContaining('The person released db,')])
})

test('a session that waits for a slot it holds itself is not named as another', async () => {
  const m = machine()
  const a = m.claude('claude-a')
  await respond(a, { action: 'define', resource: 'db', capacity: 1 })
  await respond(a, { action: 'acquire', resource: 'db', label: 'T1' })
  expect(await respond(a, { action: 'acquire', resource: 'db', label: 'T2' })).toContain('held by this session for less than 1 min')
})

test('a Claude session granted from Codex that asks again before its sweep is told once', async () => {
  const m = machine()
  const x = m.codex(41)
  const a = m.claude('claude-a')
  await respond(x, { action: 'define', resource: 'db', capacity: 1 })
  await respond(x, { action: 'acquire', resource: 'db' })
  await respond(a, { action: 'acquire', resource: 'db' })
  await respond(x, { action: 'release', resource: 'db' })
  expect(await respond(a, { action: 'acquire', resource: 'db' })).toContain('granted')
  await sweep(a)
  expect(m.submitted).toEqual([])
})

/** A prompt that waits for a turn this very call holds up. */
const never = () => new Promise<never>(() => {})

test('a subagent whose acquire grants the main loop its slot is answered, whatever the running turn', async () => {
  const m = machine()
  const room = { freePercent: 21 }
  const prompts: string[] = []
  const a: Ops = { ...withRoom(m.claude('claude-a'), room), submit: never, submitNow: text => (prompts.push(text), never()) }
  for (const resource of ['sim', 'emulator']) await respond(a, { action: 'define', resource, capacity: 1, memoryGb: 4 })
  await respond({ ...a, ownGrants: [] }, { action: 'acquire', resource: 'sim' })
  m.clock.now += 1000
  room.freePercent = 40
  expect(await respond({ ...a, agent: 'w1', ownGrants: [] }, { action: 'acquire', resource: 'emulator', label: 'w1' })).toStartWith('emulator queued')
  expect(prompts).toEqual([expect.stringContaining('GRANTED sim')])
})

test('a slot the person releases is told before the grant it makes for this session, and the press never waits', async () => {
  const m = machine()
  const prompts: string[] = []
  const a: Ops = { ...m.claude('claude-a'), submit: never, submitNow: text => (prompts.push(text), never()) }
  await respond(a, { action: 'define', resource: 'db', capacity: 1 })
  for (const label of ['T1', 'T2']) await respond(a, { action: 'acquire', resource: 'db', label })
  await releaseByPerson(a, { resource: 'db', label: 'T1' })
  expect(prompts).toEqual([expect.stringContaining('The person released db T1'), expect.stringContaining('GRANTED db T2')])
})

test('a slot the person releases or leaves is told to the loop that had it, and to nobody when it was gone already', async () => {
  const m = machine()
  const now: string[] = []
  const agents: { to: string; text: string }[] = []
  const a: Ops = { ...m.claude('claude-a'), submitNow: async text => void now.push(text), sendAgent: async (to, text) => (agents.push({ to, text }), to !== 'gone') }
  const b = m.claude('claude-b')
  await respond(b, { action: 'define', resource: 'db', capacity: 1 })
  await respond(a, { action: 'acquire', resource: 'db', label: 'T1' })
  await respond(b, { action: 'acquire', resource: 'db' })
  await releaseByPerson(a, { resource: 'db', label: 'T1' })
  expect(now).toEqual([expect.stringContaining('[agents-take-turns] The person released db T1, which this session held. Stop using it now')])
  await sweep(b)
  expect(m.submitted).toEqual([expect.stringContaining('GRANTED db:')])
  await releaseByPerson(a, { resource: 'db', label: 'T1' })
  expect(now).toHaveLength(1)

  await respond(a, { action: 'acquire', resource: 'db' })
  await releaseByPerson(a, { resource: 'db', label: '' })
  expect(now[1]).toContain('[agents-take-turns] The person left the line for db: no GRANTED will come. Stop waiting for it')

  await respond({ ...a, agent: 'w1' }, { action: 'acquire', resource: 'db', label: 'w1' })
  await releaseByPerson(a, { resource: 'db', label: 'w1' })
  expect(agents).toEqual([{ to: 'w1', text: expect.stringContaining('The person left the line for db w1') }])
  await respond({ ...a, agent: 'gone' }, { action: 'acquire', resource: 'db', label: 'gone' })
  await releaseByPerson(a, { resource: 'db', label: 'gone' })
  expect(now).toHaveLength(3)
})

/** `db` held by claude-a, with claude-b next in line. */
async function bWaits(m: ReturnType<typeof machine>, b: Ops, label = ''): Promise<Ops> {
  const a = m.claude('claude-a')
  await respond(a, { action: 'define', resource: 'db', capacity: 1 })
  await respond(a, { action: 'acquire', resource: 'db' })
  await respond(b, { action: 'acquire', resource: 'db', ...(label ? { label } : {}) })
  return a
}

test('a slot granted by another session to a subagent loop is told to that loop, with its label', async () => {
  const m = machine()
  const agents: { to: string; text: string }[] = []
  const b: Ops = { ...m.claude('claude-b'), sendAgent: async (to, text) => (agents.push({ to, text }), true) }
  const a = await bWaits(m, { ...b, agent: 'w1' }, 'T2')
  await release(a, 'db', { session: 'claude-a' })
  for (let i = 0; i < 2; i++) await sweep(b)
  expect(agents).toEqual([{ to: 'w1', text: expect.stringContaining('GRANTED db T2:') }])
  expect(m.submitted).toEqual([])
})

test('a slot granted by another session to a subagent loop that is gone is told to the main loop, with its label', async () => {
  const m = machine()
  const b: Ops = { ...m.claude('claude-b'), sendAgent: async () => false }
  const a = await bWaits(m, { ...b, agent: 'w1' }, 'T2')
  await release(a, 'db', { session: 'claude-a' })
  for (let i = 0; i < 2; i++) await sweep(b)
  expect(m.submitted).toEqual([expect.stringContaining('GRANTED db T2:')])
})

test('a paused session that starts again as its slot is about to be freed keeps it', async () => {
  const m = machine()
  const b = m.claude('claude-b')
  const a = await bWaits(m, b)
  await respond(m.claude('claude-c'), { action: 'acquire', resource: 'db' })
  await release(a, 'db', { session: 'claude-a' })
  const rows = async () => {
    await sweep({ ...b, agents: async () => null })
    return [{ sessionId: 'claude-b', state: 'done', pid: null }, { sessionId: 'claude-c', state: 'working', pid: 3 }]
  }
  await sweep({ ...a, agents: rows })
  expect(m.submitted).toEqual([expect.stringContaining('GRANTED db:')])
  expect((m.files.get('locks') as { db: { holders: { session: string }[] } }).db.holders.map(h => h.session)).toEqual(['claude-b'])
})

test('a grant that is answered or given back while the sweep finds it is not told', async () => {
  for (const action of ['acquire', 'release']) {
    const m = machine()
    const b = m.claude('claude-b')
    const a = await bWaits(m, b)
    await release(a, 'db', { session: 'claude-a' })
    let isFirst = true
    const racing: Ops = {
      ...b,
      readShared: async name => {
        const read = await b.readShared(name)
        if (isFirst) {
          isFirst = false
          await respond(b, { action, resource: 'db' })
        }
        return read
      },
    }
    await sweep(racing)
    expect(m.submitted).toEqual([])
  }
})

test('a grant is marked in the write that makes it, so an acquire asked right then is its only answer', async () => {
  const m = machine()
  const b = m.claude('claude-b')
  const a = await bWaits(m, b)
  const answers: string[] = []
  const racing: Ops = {
    ...a,
    writeShared: async (name, value) => {
      await a.writeShared(name, value)
      if (name === 'locks' && answers.length === 0) answers.push(JSON.stringify(value))
    },
  }
  await release(racing, 'db', { session: 'claude-a' })
  expect(answers).toEqual([expect.stringContaining('"untold":true')])
  expect(await respond(b, { action: 'acquire', resource: 'db' })).toContain('granted')
  await sweep(b)
  expect(m.submitted).toEqual([])
})
