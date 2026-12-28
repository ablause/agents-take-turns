import { expect, test } from 'claude-code/testing'

import { bandModelOf, cellsOf, ordinalOf, reasonTextOf, tableOf } from '../hooks/band'
import { usualHoldsOf } from '../hooks/table'
import type { MachineLocksBandView, MachineLocksHolder } from '../types'

const TOOL = 'mcp__agents-take-turns__locks'

const view = (locks: MachineLocksBandView['locks'], session = 'a'): MachineLocksBandView => ({
  session,
  at: 15 * 60_000,
  locks,
  room: { memoryMb: 8192, cores: 4 },
  totalMb: 32_768,
})

const MIN = 60_000
const who = (session: string, minutes: number, name = session): MachineLocksHolder => ({ session, name, since: 200 * MIN - minutes * MIN })
const at200 = (locks: MachineLocksBandView['locks'], usualMs = {}): MachineLocksBandView => ({ ...view(locks), at: 200 * MIN, usualMs })
const sim = (queue: MachineLocksHolder[], holders = [who('b', 23, 'beta')]) => ({ capacity: 1, holders, queue, scale: { max: 1, memoryMb: 4096 } })

test('a session that neither holds nor waits has no band, whoever waits elsewhere', () => {
  expect(bandModelOf(at200({ 'ios-simulator': sim([who('c', 4)]) }))).toBeNull()
})

test('the rank counts the whole line a budgeted resource shares, and a plain resource has its own', () => {
  const five = at200({ 'ios-simulator': sim([who('c', 9), who('a', 4), who('d', 3)]), 'android-emulator': sim([who('e', 6), who('f', 1)]) })
  expect(bandModelOf(five)?.wait).toMatchObject({ resource: 'ios-simulator', rank: 3, reason: { holder: 'beta', since: '23 min' } })
  const { rows, shared } = tableOf(five, 120, 16)
  expect(rows.map(r => [r.resource, r.waiter?.text])).toEqual([
    ['ios-simulator', '1. c'],
    ['', '3. you'],
    ['', '4. d'],
    ['android-emulator', '2. e'],
    ['', '5. f'],
  ])
  expect(shared).toBe('Ranks count one line shared by ios-simulator, android-emulator')
  const plain = at200({ db: { capacity: 1, holders: [who('b', 5, 'beta')], queue: [who('c', 4), who('a', 1)] }, 'ios-simulator': sim([who('d', 9)]) })
  expect(bandModelOf(plain)?.wait?.rank).toBe(2)
  expect(bandModelOf(at200({ db: one([who('a', 5, 'alpha')], [{ ...who('a', 1, 'alpha'), label: 'T2' }]) }))?.wait?.reason).toEqual({ holder: 'you', since: '5 min' })
  expect([1, 2, 3, 4, 11, 12, 13, 21, 111].map(ordinalOf)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '111th'])
})

test('a wait says who holds the slot, the name cut first, or that memory is low', () => {
  const reason = { holder: 'Marmelade : fiches', since: '1 h 05 min' }
  expect(reasonTextOf(reason, 40)).toBe('Marmelade : fiches 1h05m')
  expect(reasonTextOf(reason, 15)).toBe('Marmelad… 1h05m')
  expect(reasonTextOf(reason, 10)).toBe('')
  const short = { ...at200({ sim: { capacity: 3, holders: [who('b', 5)], queue: [who('a', 1)], scale: { max: 3, memoryMb: 4096 } } }), room: { memoryMb: 100, cores: 4 } }
  expect(bandModelOf(short)?.wait?.reason).toEqual({ shortage: 'memory is low' })
  expect([reasonTextOf({ shortage: 'memory is low' }, 13), reasonTextOf({ shortage: 'memory is low' }, 12)]).toEqual(['memory is low', ''])
})

test('the sessions that wait for what this one holds are counted once each, its own waits left out', () => {
  const model = bandModelOf(at200({ db: { capacity: 1, holders: [who('a', 5)], queue: [who('b', 2), who('a', 1)] }, disk: { capacity: 1, holders: [who('a', 5)], queue: [who('b', 1)] } }))
  expect(model?.wanted).toEqual({ by: 1, resources: 'db, disk' })
  expect(bandModelOf(at200({ db: { capacity: 1, holders: [who('a', 5)], queue: [] } }))?.wanted).toBeNull()
})

test('the usual hold is a median, unsaid under five holds', () => {
  const holds = (resource: string, minutes: number[]) => minutes.map(m => ({ resource, name: 'x', releasedAt: 0, heldMs: m * MIN, waitedMs: 0 }))
  expect(usualHoldsOf([...holds('db', [9, 31, 12, 14, 15]), ...holds('sim', [1, 2, 3, 4])], ['db', 'sim', 'none'])).toEqual({ db: 14 * MIN })
  expect(tableOf(at200({ sim: sim([who('a', 1)]) }, { sim: 14 * MIN }), 120, 16).notes).toBe('8 GB free · sim usually held 14 min')
})

/** The night the band drew 21 resources, 15 of them ports, under invented names. */
function crowded(isWaiting: boolean): MachineLocksBandView {
  const [fiches, events, review, checks] = ['Marmelade : fiches produit et visuels', 'Événements en ligne Marmelade', 'Relecture de la PR Dependabot #412 (orchard)', '새 온보딩 화면 검토와 시각적 확인']
  const mine = isWaiting ? who('a', 12) : who('r', 12, review)
  const users = [who('m', 23, fiches), who('v', 2, events), who('r', 8, review), who('k', 8, checks)]
  const portUser = (i: number) => (i < 8 ? { ...mine, since: 200 * MIN - 37 * MIN } : (users[i % 4] as MachineLocksHolder))
  const one = (holder?: MachineLocksHolder) => ({ capacity: 1, holders: holder ? [holder] : [], queue: [] })
  return at200(
    {
      'ios-simulator': { capacity: 3, holders: [mine], queue: [], scale: { max: 3, memoryMb: 4096 } },
      'pepin-e2e': { ...one(users[3]), capacity: 2 },
      'orchard-dev-server': { capacity: 2, holders: users.slice(0, 2), queue: [isWaiting ? who('a', 4) : who('w', 4)], scale: { max: 2, memoryMb: 3072 } },
      'android-emulator': one(users[0]),
      'pepin-db': one(users[2]),
      'orchard-db': one(users[3]),
      ...Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`port:${8800 + i}`, one(portUser(i))])),
    },
    { 'orchard-dev-server': 14 * MIN },
  )
}
const BODY_AT_120 = 115
const BODY_AT_80 = 75

test('the table fits its width and height, counts the ports in one row and says how many rows are left out', () => {
  for (const columns of [BODY_AT_80, BODY_AT_120, 195]) {
    const { rows, left, ports, widths } = tableOf(crowded(true), columns, 16)
    expect(Object.values(widths).reduce((total, w) => total + w, 8)).toBeLessThanOrEqual(columns)
    expect(rows.map(r => r.resource)).toEqual(['orchard-dev-server', '', 'ios-simulator', 'pepin-e2e', 'android-emulator', 'pepin-db', 'orchard-db'])
    expect(rows[0]).toMatchObject({ user: { text: 'Marmelade : fiches produit et visuels' }, since: '23 min', waiter: { text: '1. you', isOwn: true } })
    expect(left).toBe(0)
    expect(ports).toBe('15 taken by 5 sessions, 8 of them yours')
  }
  const short = tableOf(crowded(true), BODY_AT_80, 7)
  expect([short.rows.length, short.left]).toEqual([3, 4])
})

test('a table cut short keeps the rows of this session, each under its resource', () => {
  const queue = ['c', 'd', 'e', 'f', 'a', 'g'].map((session, i) => who(session, 9 - i))
  const v = at200({ db: { capacity: 1, holders: [who('b', 5)], queue }, disk: { capacity: 1, holders: [who('b', 5)], queue: [who('c', 3), who('a', 1)] } })
  const { rows, left } = tableOf(v, 120, 7)
  expect(tableOf(v, 120, 5).rows).toMatchObject([{ resource: 'db', places: { taken: 1, free: 0 }, waiter: { text: '5. you' } }, { resource: 'disk', places: { taken: 1, free: 0 } }])
  expect(rows.map(r => [r.resource, r.waiter?.text])).toEqual([['db', '1. c'], ['', '2. d'], ['', '5. you'], ['disk', '2. you']])
  expect(left).toBe(4)
})

test('the width of a text counts the cells a terminal gives it', () => {
  expect(['Événements', 'E\u0301', '화면', '✅ ok', '…·●'].map(cellsOf)).toEqual([10, 1, 4, 5, 3])
})

test('a port someone waits for has a row of its own', () => {
  const port = (queue: MachineLocksHolder[]) => ({ capacity: 1, holders: [who('b', 5, 'beta')], queue })
  const { rows, ports } = tableOf(at200({ 'port:8081': port([who('a', 1)]), 'port:8082': port([]), 'port:8083': port([]) }), 120, 16)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ resource: 'port:8081', user: { text: 'beta' }, waiter: { text: '1. you' } })
  expect(ports).toBe('2 taken by 1 session')
})

type Mounted = { find: (by: object) => Promise<unknown>; press: (by: object) => Promise<unknown>; unmount: () => Promise<void> }
type Tester = Parameters<Parameters<typeof test>[1]>
/** Holds back what reads the machine's load while `gate` is closed. */
type Measure = { gate?: Promise<void>; reached?: Promise<void>; onRead?: () => void }
const TABLE = '/h/.local/state/machine-locks/locks.json'

/** Session `a` on a machine whose table is `locks`, its band and its footer drawn in `columns` cells. */
async function session($: Tester[0], on: Tester[1], locks: MachineLocksBandView['locks'], columns = 90, measure: Measure = {}) {
  const store = new Map<string, unknown>()
  const files = new Map([[TABLE, JSON.stringify(locks)]])
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box } = $.ui.resolve(e)
    return h(Box, { key: 'engine-band' }) as never
  })
  on('ui.render', { component: 'PromptHint' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return h(Text, {}, `tail:${String(e.props.tail)}`) as never
  })
  on('store.get', (_$, e) => ({ value: store.get(e.key) }))
  on('store.set', (_$, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('fs.exists', (_$, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_$, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', (_$, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  const prompts: string[] = []
  on('prompt.submit', (_$, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('clock.now', () => ({ value: 200 * MIN }))
  on('session.id', () => ({ value: 'a' }))
  on('session.cwd', () => ({ value: '/w/a' }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.send', () => ({ isDelivered: true }))
  on('session.receive', (_$, e) => ({ text: e.text }))
  on('tool.register', (_$, e) => ({ value: { tool: e.name } }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  // The 30 second timer never comes round: what the band shows is due to what happened.
  on('clock.every', () => new Promise<never>(() => {}))
  on('ui.log', () => ({ value: undefined }))
  on('process.run', async (_$, e) => {
    if (e.argv[0] === 'sysctl' && measure.gate) {
      measure.onRead?.()
      await measure.gate
    }
    if (e.argv[0] === 'mv') {
      files.set(e.argv[3] ?? '', files.get(e.argv[2] ?? '') ?? '')
      files.delete(e.argv[2] ?? '')
    }
    return { value: { exitCode: e.argv[0] === 'claude' ? 1 : 0, stdout: e.argv[0] === '/bin/sh' ? '\n/h' : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd: '/w/a', surface: null, isInteractive: false })
  const mount = (component: string, props: object) => $.ui.mount({ plugin: 'agents-take-turns', surface: 'terminal', component, props } as never) as unknown as Promise<Mounted>
  const band = await mount('AbovePrompt', { hasSurvey: false, isWorking: false, maxRows: 40, bodyColumns: columns })
  const footer = await mount('PromptHint', { tail: 'engine' })
  return {
    band,
    prompts,
    write: (next: MachineLocksBandView['locks']) => void files.set(TABLE, JSON.stringify(next)),
    says: async (text: RegExp, where = band) => (await where.find({ type: 'Text', text })) !== undefined,
    footer,
    mine: () => Object.entries(JSON.parse(files.get(TABLE) ?? '{}') as MachineLocksBandView['locks']).flatMap(([r, l]) => (l.holders.some(x => x.session === 'a') ? [r] : [])),
    close: async () => (await band.unmount(), footer.unmount()),
  }
}

const one = (holders: MachineLocksHolder[], queue: MachineLocksHolder[] = []) => ({ capacity: 1, holders, queue })

test('a session not concerned draws nothing, and /locks still opens the table', async ($, on) => {
  const s = await session($, on, { db: one([who('b', 5, 'beta')], [who('c', 1)]) })
  expect(await s.band.find({ type: 'Button' })).toBeUndefined()
  expect(await s.says(/tail:engine$/, s.footer)).toBe(true)
  await $.command.run({ command: 'locks', args: '' } as never)
  expect(await s.says(/IN USE BY/)).toBe(true)
  expect(await s.says(/beta/)).toBe(true)
  await s.band.press({ key: 'hide' })
  expect(await s.band.find({ type: 'Button' })).toBeUndefined()
  await s.close()
})

test('a session that only holds says so in the footer, and above the prompt once somebody waits for it', async ($, on) => {
  const s = await session($, on, { db: one([who('a', 5)]), 'port:8081': one([who('a', 5)]), 'port:8082': one([who('a', 5)]) }, BODY_AT_80)
  expect(await s.says(/tail:engine · holding db, 2 ports$/, s.footer)).toBe(true)
  expect(await s.band.find({ type: 'Button' })).toBeUndefined()
  s.write({ db: one([who('a', 5)], [who('b', 1), who('c', 1)]) })
  await $.tool.call({ tool: TOOL, action: 'list' } as never)
  expect(await s.says(/2 sessions waiting for your db/)).toBe(true)
  await s.band.press({ key: 'show-all' })
  expect(await s.says(/IN USE BY/)).toBe(true)
  await s.close()
})

test('at 80 columns a session that waits and holds what others want says both on one row', async ($, on) => {
  const holder = who('b', 23, 'Marmelade : fiches produit et visuels')
  const s = await session($, on, { 'orchard-dev-server': one([holder], [who('c', 9), who('a', 4)]), disk: one([holder], [who('a', 1)]), db: one([who('a', 5)], [who('d', 1)]) }, BODY_AT_80)
  expect(await s.says(/^Waiting for disk$/)).toBe(true)
  expect(await s.says(/^ · 1st in line · \+1 other wait$/)).toBe(true)
  expect(await s.says(/^ · 1 wants db$/)).toBe(true)
  expect(cellsOf('◷ Waiting for disk · 1st in line · +1 other wait · 1 wants db · /locks')).toBeLessThanOrEqual(BODY_AT_80)
  await s.close()
})

test('a GRANTED that arrives ends the wait on screen at once', async ($, on) => {
  const s = await session($, on, { db: one([who('b', 5)], [who('a', 4)]) })
  expect(await s.says(/^Waiting for db$/)).toBe(true)
  s.write({ db: one([who('a', 0)]) })
  await $.session.receive({ origin: { kind: 'peer' }, text: 'GRANTED db: the slot you queued for is yours now.' } as never)
  expect(await s.says(/^Waiting for db$/)).toBe(false)
  expect(await s.says(/holding db$/, s.footer)).toBe(true)
  await s.close()
})

test('the table asks before it frees a slot or a place in line, and frees that one only', async ($, on) => {
  const s = await session($, on, { db: one([who('a', 5)]), disk: one([who('b', 5)], [who('a', 1)]), 'port:8081': one([who('a', 5)]), 'port:8082': one([who('a', 5)]) })
  await s.band.press({ key: 'show-all' })
  await s.band.press({ key: 'release-db-' })
  expect(await s.says(/^Release db\? In use here\.$/)).toBe(true)
  await s.band.press({ key: 'keep' })
  expect(s.mine()).toEqual(['db', 'port:8081', 'port:8082'])
  await s.band.press({ key: 'release-db-' })
  await s.band.press({ key: 'confirm' })
  expect(s.mine()).toEqual(['port:8081', 'port:8082'])
  await s.band.press({ key: 'release-ports' })
  await s.band.press({ key: 'release-port:8081-' })
  expect(s.mine()).toEqual(['port:8082'])
  await s.band.press({ key: 'release-port:8082-' })
  expect(s.mine()).toEqual(['port:8082'])
  await s.band.press({ key: 'keep' })
  await s.band.press({ key: 'leave-disk-' })
  expect(await s.says(/^Give up 1st place for disk\?$/)).toBe(true)
  await s.band.press({ key: 'confirm' })
  expect(await s.band.find({ type: 'Button', key: 'leave-disk-' })).toBeUndefined()
  expect(s.prompts).toEqual(['released db', 'released port:8081', 'left the line for disk'].map(what => expect.stringContaining(`The person ${what}`)))
  await s.close()
})

test('leaving a line whose slot was granted meanwhile keeps the slot', async ($, on) => {
  const s = await session($, on, { disk: one([who('b', 5)], [who('a', 1)]) })
  await s.band.press({ key: 'show-all' })
  await s.band.press({ key: 'leave-disk-' })
  s.write({ disk: one([who('a', 0)], [who('c', 0)]) })
  await s.band.press({ key: 'confirm' })
  expect(s.mine()).toEqual(['disk'])
  expect(await s.band.find({ type: 'Button', key: 'release-disk-' })).toBeDefined()
  await s.close()
})

test('a question about a slot that is gone does not come back with the next one', async ($, on) => {
  const db = { db: one([who('a', 5)], [who('c', 1)]) }
  const s = await session($, on, db)
  await s.band.press({ key: 'show-all' })
  await s.band.press({ key: 'release-db-' })
  expect(await s.says(/^Release db\? In use here, 1 waiting for it\.$/)).toBe(true)
  for (const next of [{}, db]) {
    s.write(next)
    await $.tool.call({ tool: TOOL, action: 'list' } as never)
  }
  expect(await s.says(/^Release db/)).toBe(false)
  expect(await s.says(/IN USE BY/)).toBe(true)
  await s.close()
})

test('a refresh still measuring the machine never brings back the wait a later one ended', async ($, on) => {
  let reach = () => {}
  const measure: Measure = { reached: new Promise(resolve => (reach = resolve)) }
  const s = await session($, on, { sim: sim([who('a', 4)]) }, 90, measure)
  let open = () => {}
  measure.gate = new Promise(resolve => (open = resolve))
  measure.onRead = reach
  const slow = $.tool.call({ tool: TOOL, action: 'history' } as never)
  await measure.reached
  s.write({ sim: sim([], [who('a', 0)]) })
  await $.session.receive({ origin: { kind: 'peer' }, text: 'GRANTED sim: the slot you queued for is yours now.' } as never)
  open()
  await slow
  expect(await s.says(/^Waiting for sim$/)).toBe(false)
  await s.close()
})
