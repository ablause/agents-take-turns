import type { MachineLocksBandView, MachineLocksHolder as Holder, MachineLocksLock as Lock } from '../types'
import { admitIn, budgetQueueOf, isPort, MEMORY_FLOOR, shortNameOf, SHORTAGE_TEXT, spentOf } from './table'

/** What the band draws, as the last refresh of this session saw the machine. */
export type BandView = MachineLocksBandView

export type Slot = { resource: string; label: string }

/** This session's place in line that comes first. */
export type Wait = Slot & { rank: number; reason: { holder: string; since: string } | { shortage: string } | null }

export type BandModel = {
  wait: Wait | null
  /** The other places this session has in a line. */
  otherWaits: number
  held: Slot[]
  /** What this session holds, its ports in one count. */
  holding: string
  /** The sessions that wait for something this session holds, and what they wait for. */
  wanted: { by: number; resources: string } | null
}

const gbOf = (mb: number) => (mb < 1024 ? Math.round(mb / 102.4) / 10 : Math.round(mb / 1024))
const timeOf = (ms: number) => (ms < 60_000 ? '<1 min' : spentOf(ms))
export const ordinalOf = (n: number): string => {
  const suffix = Math.floor(n / 10) % 10 === 1 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')
  return `${n}${suffix}`
}

export const countOf = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u
const ZERO = /[\p{Mn}\p{Me}\u1160-\u11ff\u200b-\u200d\ufe00-\ufe0f]/u

/** The terminal cells a text takes: a Korean letter takes two, a combining accent none. */
export const cellsOf = (text: string): number => [...text].reduce((total, c) => total + (ZERO.test(c) ? 0 : WIDE.test(c) ? 2 : 1), 0)

const isSame = (x: Holder, y: Holder) => x.session === y.session && (x.label ?? '') === (y.label ?? '')

/** The rank of `holder` in the line it waits in: a budgeted resource shares one with every other budgeted resource. */
function rankOf(locks: BandView['locks'], resource: string, holder: Holder): number {
  const lock = locks[resource] as Lock
  const line = lock.scale ? budgetQueueOf(locks) : lock.queue.map(h => ({ resource, holder: h }))
  return line.findIndex(w => w.resource === resource && isSame(w.holder, holder)) + 1
}

/** What concerns this session: what it waits for and what it holds. Null when it does neither. */
export function bandModelOf(view: BandView): BandModel | null {
  const { locks, session, at } = view
  const { shortage } = admitIn(locks, view.room, at)
  const entries = Object.entries(locks)
  const isMine = (h: Holder) => h.session === session
  const waits = entries
    .flatMap(([resource, lock]) =>
      lock.queue.filter(isMine).map((h): Wait => {
        const [oldest] = [...lock.holders].sort((x, y) => (x.since ?? at) - (y.since ?? at))
        const isFull = lock.holders.length >= (lock.scale?.max ?? lock.capacity)
        const reason =
          isFull && oldest
            ? { holder: isMine(oldest) ? 'you' : shortNameOf(oldest.name, 48) || 'an unnamed session', since: oldest.since === undefined ? '' : timeOf(at - oldest.since) }
            : shortage
              ? { shortage: SHORTAGE_TEXT[shortage] }
              : null
        return { resource, label: h.label ?? '', rank: rankOf(locks, resource, h), reason }
      }),
    )
    .sort((x, y) => x.rank - y.rank)
  const held = entries.flatMap(([resource, l]) => l.holders.filter(isMine).map(h => ({ resource, label: h.label ?? '' })))
  if (held.length === 0 && waits.length === 0) return null

  const resources = [...new Set(held.map(s => s.resource))]
  const ports = resources.filter(isPort)
  const holding = ports.length > 1 ? [...resources.filter(r => !isPort(r)), `${ports.length} ports`] : resources
  const wanted = entries.flatMap(([resource, l]) => (l.holders.some(isMine) ? l.queue.filter(h => !isMine(h)).map(h => ({ resource, by: h.session })) : []))
  return { wait: waits[0] ?? null, otherWaits: Math.max(0, waits.length - 1), held, holding: holding.join(', '), wanted: wanted.length > 0 ? { by: new Set(wanted.map(w => w.by)).size, resources: [...new Set(wanted.map(w => w.resource))].join(', ') } : null }
}

/** A name cut to `cells` cells, a wide letter counting for two. */
export function cutTo(text: string, cells: number): string {
  if (cellsOf(text) <= cells) return text
  let cut = ''
  for (const letter of text) {
    if (cellsOf(cut + letter) > cells - 1) break
    cut += letter
  }
  return `${cut.trimEnd()}…`
}

/** Under this many cells a cut name says nobody's name. */
const MIN_NAME = 8

/** Why this session waits, in `cells` cells, the holder's name cut first; empty when even that says nothing. */
export function reasonTextOf(reason: Wait['reason'], cells: number): string {
  if (!reason) return ''
  if ('shortage' in reason) return cellsOf(reason.shortage) <= cells ? reason.shortage : ''
  const since = reason.since && ` ${reason.since.replace(' h ', 'h').replace(' min', 'm')}`
  const room = cells - cellsOf(since)
  return room >= Math.min(cellsOf(reason.holder), MIN_NAME) ? `${cutTo(reason.holder, room)}${since}` : ''
}

const GAP = 2

export type Cell = { text: string; isOwn: boolean }
export type TableRow = { resource: string; places: { taken: number; free: number } | null; user: Cell | null; since: string; waiter: Cell | null; release: Slot | null; leave: Slot | null; rank: number }
export type TableModel = {
  rows: TableRow[]
  /** The rows there is no room for. */
  left: number
  ports: string
  ownPorts: Slot[]
  /** What the band leaves out: free memory, and how long a slot this session waits for is usually held. */
  notes: string
  /** Set when the ranks count one line that several resources share. */
  shared: string
  widths: { resource: number; places: number; user: number; since: number; waiter: number }
}

export const HEADINGS = { resource: 'RESOURCE', places: 'PLACES', user: 'IN USE BY', since: 'SINCE', waiter: 'WAITING' }
const NOBODY: Cell = { text: 'nobody', isOwn: false }
/** Past this many places, a count reads better than dots. */
export const MAX_DOTS = 8
export const placesTextOf = ({ taken, free }: { taken: number; free: number }) => (taken + free > MAX_DOTS ? `${taken}/${taken + free}` : '●'.repeat(taken) + '○'.repeat(free))

function rowsOf(view: BandView, resource: string, lock: Lock): TableRow[] {
  const { session, at, locks } = view
  const ownSlots = [...lock.holders, ...lock.queue].filter(h => h.session === session).length
  const cellOf = (h: Holder, prefix = ''): Cell => {
    const isOwn = h.session === session
    const name = isOwn ? `you${ownSlots > 1 && h.label ? ` (${shortNameOf(h.label)})` : ''}` : shortNameOf(h.name, 48) || 'an unnamed session'
    return { text: `${prefix}${name}`, isOwn }
  }
  const slotOf = (h: Holder | undefined): Slot | null => (h?.session === session ? { resource, label: h.label ?? '' } : null)
  const users = [...lock.holders].sort((x, y) => (x.since ?? at) - (y.since ?? at))
  const max = lock.scale?.max ?? lock.capacity
  return Array.from({ length: Math.max(1, users.length, lock.queue.length) }, (_, i): TableRow => {
    const user = users[i]
    const waiter = lock.queue[i]
    return {
      resource,
      places: { taken: users.length, free: Math.max(0, max - users.length) },
      user: user ? cellOf(user) : i === 0 ? NOBODY : null,
      since: user?.since === undefined ? '' : timeOf(at - user.since),
      waiter: waiter ? cellOf(waiter, `${rankOf(locks, resource, waiter)}. `) : i === 0 ? NOBODY : null,
      release: slotOf(user),
      leave: slotOf(waiter),
      rank: waiter ? rankOf(locks, resource, waiter) : 0,
    }
  })
}

/** The rows that fit in `room`, in order: this session's own go last to be left out, and the first one kept of a resource names it. */
function fitted(rows: readonly TableRow[], room: number): TableRow[] {
  const weightOf = (r: TableRow) => (r.waiter?.isOwn ? 0 : r.user?.isOwn ? 1 : 2)
  const kept = new Set(rows.map((r, i) => ({ i, weight: weightOf(r) })).sort((x, y) => x.weight - y.weight || x.i - y.i).slice(0, room).map(r => r.i))
  return rows
    .filter((_, i) => kept.has(i))
    .map((row, i, shown) => (shown[i - 1]?.resource === row.resource ? { ...row, resource: '', places: null } : row))
}

/** Every resource in use or waited for, those of this session first; the ports nobody waits for in one row. */
export function tableOf(view: BandView, columns: number, maxRows: number, actions = { release: 0, leave: 0 }): TableModel {
  const { locks, session } = view
  const isMine = (h: Holder) => h.session === session
  const used = Object.entries(locks).filter(([, l]) => l.holders.length > 0 || l.queue.length > 0)
  const quietPorts = used.filter(([r, l]) => isPort(r) && l.queue.length === 0)
  const grouped = quietPorts.length > 1 ? quietPorts : []
  const orderOf = (l: Lock) => (l.queue.some(isMine) ? 0 : l.queue.length > 0 ? 1 : l.holders.some(isMine) ? 2 : 3)
  const all = used
    .filter(entry => !grouped.includes(entry))
    .sort(([, x], [, y]) => orderOf(x) - orderOf(y))
    .flatMap(([resource, lock]) => rowsOf(view, resource, lock))

  const own = grouped.filter(([, l]) => l.holders.some(isMine)).length
  const sessions = new Set(grouped.flatMap(([, l]) => l.holders.map(h => h.session))).size
  const ports =
    grouped.length === 0 ? '' : own === grouped.length ? `${own} taken, all yours` : `${grouped.length} taken by ${countOf(sessions, 'session')}${own ? `, ${own} of them yours` : ''}`
  const inLine = [...new Set(budgetQueueOf(locks).map(w => w.resource))]
  const shared = inLine.length > 1 && maxRows > 5 ? `Ranks count one line shared by ${inLine.join(', ')}` : ''

  // The headings and the row of "Hide", then the ports, the note on the shared line and the count of what is left out.
  const room = Math.max(1, maxRows - 2 - (shared ? 1 : 0) - (ports ? 1 : 0))
  const rows = fitted(all, all.length > room ? Math.max(1, room - 1) : all.length)
  const ownPorts = grouped.flatMap(([resource, l]) => l.holders.filter(isMine).map(h => ({ resource, label: h.label ?? '' })))
  return { rows, left: all.length - rows.length, ports, ownPorts, shared, notes: notesOf(view), widths: widthsOf(all, ports !== '', columns, actions) }
}

function notesOf({ locks, room, totalMb, usualMs = {} }: BandView): string {
  const isMemoryShared = Object.values(locks).some(l => l.scale?.memoryMb)
  const freeMb = Math.min((totalMb ?? 0) * (1 - MEMORY_FLOOR), Math.max(0, room?.memoryMb ?? 0))
  const usual = Object.entries(usualMs).map(([resource, ms]) => `${resource} usually held ${timeOf(ms)}`)
  return [...(room && isMemoryShared ? [`${gbOf(freeMb)} GB free`] : []), ...usual].join(' · ')
}

/** `actions` is what a button takes beside a slot of this session, in the cell of that slot. */
function widthsOf(rows: readonly TableRow[], hasPorts: boolean, columns: number, actions: { release: number; leave: number }): TableModel['widths'] {
  const widest = (heading: string, texts: readonly string[]) => Math.max(cellsOf(heading), ...texts.map(cellsOf))
  const resource = Math.min(widest(HEADINGS.resource, [...rows.map(r => r.resource), hasPorts ? 'ports' : '']), Math.max(8, Math.floor(columns * 0.28)))
  const places = widest(HEADINGS.places, rows.map(r => (r.places ? placesTextOf(r.places) : '')))
  const since = widest(HEADINGS.since, rows.map(r => r.since))
  const user = Math.max(widest(HEADINGS.user, rows.map(r => r.user?.text ?? '')), ...rows.map(r => (r.release ? cellsOf(r.user?.text ?? '') + actions.release : 0)))
  const waiter = Math.max(widest(HEADINGS.waiter, rows.map(r => r.waiter?.text ?? '')), ...rows.map(r => (r.leave ? cellsOf(r.waiter?.text ?? '') + actions.leave : 0)))
  const room = Math.max(16, columns - resource - places - since - 4 * GAP)
  if (user + waiter <= room) return { resource, places, user, since, waiter }
  const cut = Math.min(waiter, Math.max(Math.floor(room / 2), room - user))
  return { resource, places, user: room - cut, since, waiter: cut }
}
