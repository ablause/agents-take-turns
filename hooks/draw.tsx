import type { EngineInterface, RenderElement } from 'claude-code'
import type { MachineLocksBandOpen } from '../types'
import { cellsOf, countOf, HEADINGS, MAX_DOTS, ordinalOf, placesTextOf, reasonTextOf, tableOf } from './band'
import type { BandModel, BandView, Cell, Slot } from './band'
import { shortNameOf } from './table'

export type BandOpen = MachineLocksBandOpen

type RenderEvent = Parameters<EngineInterface['ui']['resolve']>[0]
type Show = (next: BandOpen) => Promise<unknown>
type Free = (slot: Slot) => Promise<void>

/** The tallest the open table gets, whatever the terminal's height. */
const TABLE_ROWS = 16
/** The rows the prompt takes in the half of the terminal it shares with the band. */
const PROMPT_ROWS = 4

/** How tall the open table may be. On the main screen `maxRows` is the whole terminal, so half of it counts too. */
export const tableRowsOf = (maxRows: number, terminalRows = maxRows * 2) => Math.min(TABLE_ROWS, Math.max(5, Math.min(maxRows, Math.floor(terminalRows / 2) - PROMPT_ROWS)))

/** The command that opens the table, from any session. */
export const COMMAND = 'locks'
const SHOW = `/${COMMAND}`
const LEAVE = 'leave'
const RELEASE = 'release'
const SEPARATOR = ' · '

/** One row: this session's place in line and why it waits, else who waits for what it holds. Null when neither. */
export function drawBand($: EngineInterface, e: RenderEvent, model: BandModel, columns: number, show: Show) {
  const { Box, Text } = $.ui.resolve(e)
  const { wait, wanted } = model
  if (!wait && !wanted) return null
  const rowOf = (end: string, content: unknown) => (
    <Box>
      {content as never}
      <Box flexShrink={0}>
        {end && <Text color="warning">{end}</Text>}
        <Text dimColor>{SEPARATOR}</Text>
        {press($, e, 'show-all', SHOW, () => show('table'), true)}
      </Box>
    </Box>
  )
  if (!wait) {
    return rowOf(
      '',
      <Text wrap="truncate-end">
        <Text color="success">● </Text>
        <Text>{wanted && `${countOf(wanted.by, 'session')} waiting for your ${wanted.resources}`}</Text>
      </Text>,
    )
  }
  const others = model.otherWaits > 0 ? `${SEPARATOR}+${countOf(model.otherWaits, 'other wait')}` : ''
  const long = `${SEPARATOR}${ordinalOf(wait.rank)} in line${others}`
  const short = `${SEPARATOR}${ordinalOf(wait.rank)}${others}`
  const named = wanted ? `${SEPARATOR}${wanted.by} want${wanted.by === 1 ? 's' : ''} ${wanted.resources}` : ''
  const unnamed = wanted ? `${SEPARATOR}${wanted.by} waiting on you` : ''
  const roomFor = (rankText: string, end: string) => columns - cellsOf(`◷ Waiting for ${wait.resource}${rankText}${end}${SEPARATOR}${SHOW}`)
  const [rank, asked] = ([[long, named], [short, named], [long, unnamed]] as const).find(([r, end]) => roomFor(r, end) >= 0) ?? [short, unnamed]
  const reason = reasonTextOf(wait.reason, roomFor(rank, asked) - SEPARATOR.length)
  return rowOf(
    asked,
    <Text wrap="truncate-end">
      <Text color="warning">◷ </Text>
      <Text>{`Waiting for ${wait.resource}`}</Text>
      <Text dimColor>{`${rank}${reason && `${SEPARATOR}${reason}`}`}</Text>
    </Text>,
  )
}

/** The one row of the band sits beside the engine's own mark, not under a blank line. */
export function flush(column: RenderElement): RenderElement {
  if (column.type !== 'Box') return column
  const children = (column.children ?? []).map(c => (typeof c === 'object' && c.type === 'Box' && c.props?.key === 'band:agents-take-turns' ? { ...c, props: { ...c.props, marginTop: 0 } } : c))
  return { ...column, children }
}

/** What this session holds, as the footer's own pills say what runs. */
export const footerTextOf = (model: BandModel) => `holding ${model.holding}`

function press($: EngineInterface, e: RenderEvent, key: string, label: string, onPress: () => Promise<unknown>, isQuiet = false) {
  const { Button, Text } = $.ui.resolve(e)
  return (
    <Button key={key} plain dimColor={isQuiet} onPress={onPress}>
      {isQuiet ? label : <Text color="suggestion">{label}</Text>}
    </Button>
  )
}

/** The slot a question is about, null once the table moved on: a place in line may have become a slot in use. */
function askedOf({ locks, session }: BandView, open: BandOpen) {
  if (open === null || typeof open === 'string') return null
  const lock = locks[open.resource]
  const line = open.ask === 'leave' ? lock?.queue : lock?.holders
  return line?.some(s => s.session === session && (s.label ?? '') === open.label) ? open : null
}

/** What stays open once the table moved on: a question about a slot that is gone never comes back on a later one. */
export function currentOpen(view: BandView, open: BandOpen): BandOpen {
  if (open === null || open === 'table') return open
  if (open === 'ports') return tableOf(view, 80, TABLE_ROWS).ownPorts.length > 1 ? open : 'table'
  return askedOf(view, open) ? open : 'table'
}

/** Every resource in use, in place of the band until "Hide", with what this session can do beside each of its slots. */
export function drawTable($: EngineInterface, e: RenderEvent, view: BandView, open: BandOpen, site: { columns: number; rows: number }, { show, release, leave }: { show: Show; release: Free; leave: Free }) {
  const { Box, Text } = $.ui.resolve(e)
  const table = tableOf(view, site.columns, site.rows, { release: 2 + RELEASE.length, leave: 2 + LEAVE.length })
  const { rows, left, ports, ownPorts, shared, notes, widths } = table
  const drawCell = (cell: Cell | null, own: 'success' | 'warning') =>
    cell && (
      <Text wrap="truncate-end" {...(cell.isOwn ? { color: own } : { dimColor: cell.text === 'nobody' })}>
        {cell.text}
      </Text>
    )
  const asked = askedOf(view, open)
  const nameOf = (s: Slot) => `${s.resource}${s.label ? ` (${shortNameOf(s.label, 24)})` : ''}`
  const rankAsked = rows.find(r => r.leave?.resource === asked?.resource && r.leave?.label === asked?.label)?.rank
  const waiting = asked ? (view.locks[asked.resource]?.queue.filter(q => q.session !== view.session).length ?? 0) : 0
  const question = !asked
    ? ''
    : asked.ask === 'leave'
      ? `${rankAsked ? `Give up ${ordinalOf(rankAsked)} place` : 'Leave the line'} for ${nameOf(asked)}?`
      : `Release ${nameOf(asked)}? In use here${waiting > 0 ? `, ${waiting} waiting for it` : ''}.`
  const ask = (kind: 'release' | 'leave', slot: Slot) => show({ ask: kind, ...slot })
  const slotKey = (s: Slot) => `${s.resource}-${s.label}`
  const portText = (s: Slot) => `${s.resource.slice('port:'.length)}${s.label ? ` ${shortNameOf(s.label, 16)}` : ''}`
  const drawPorts = () =>
    open === 'ports' && ownPorts.length > 1 ? (
      <Box flexWrap="wrap" columnGap={2}>
        <Text>Release which port?</Text>
        {ownPorts.map(s => press($, e, `release-${slotKey(s)}`, portText(s), () => release(s)))}
        {press($, e, 'keep', 'cancel', () => show('table'), true)}
      </Box>
    ) : (
      <Box columnGap={2}>
        <Box width={widths.resource} flexShrink={0}><Text>ports</Text></Box>
        <Text dimColor wrap="truncate-end">{ports}</Text>
        {ownPorts.length > 1 && <Box flexShrink={0}>{press($, e, 'release-ports', `${RELEASE}…`, () => show('ports'))}</Box>}
        {ownPorts.length === 1 && <Box flexShrink={0}>{press($, e, `release-${slotKey(ownPorts[0] as Slot)}`, RELEASE, () => ask('release', ownPorts[0] as Slot))}</Box>}
      </Box>
    )
  return (
    <Box flexDirection="column">
      <Box columnGap={2}>
        <Box width={widths.resource}><Text dimColor wrap="truncate-end">{HEADINGS.resource}</Text></Box>
        <Box width={widths.places}><Text dimColor>{HEADINGS.places}</Text></Box>
        <Box width={widths.user}><Text dimColor wrap="truncate-end">{HEADINGS.user}</Text></Box>
        <Box width={widths.since} justifyContent="flex-end"><Text dimColor>{HEADINGS.since}</Text></Box>
        <Box width={widths.waiter}><Text dimColor wrap="truncate-end">{HEADINGS.waiter}</Text></Box>
      </Box>
      {rows.map((r, i) => (
        <Box key={`row-${i}`} columnGap={2}>
          <Box width={widths.resource}><Text wrap="truncate-end">{r.resource}</Text></Box>
          <Box width={widths.places}>
            {r.places && r.places.taken + r.places.free > MAX_DOTS && <Text color="claude">{placesTextOf(r.places)}</Text>}
            {r.places && r.places.taken + r.places.free <= MAX_DOTS && (
              <Text>
                <Text color="claude">{'●'.repeat(r.places.taken)}</Text>
                <Text dimColor>{'○'.repeat(r.places.free)}</Text>
              </Text>
            )}
          </Box>
          <Box width={widths.user} columnGap={2}>
            {drawCell(r.user, 'success')}
            {r.release && <Box flexShrink={0}>{press($, e, `release-${slotKey(r.release)}`, RELEASE, () => ask('release', r.release as Slot))}</Box>}
          </Box>
          <Box width={widths.since} justifyContent="flex-end"><Text>{r.since}</Text></Box>
          <Box width={widths.waiter} columnGap={2}>
            {drawCell(r.waiter, 'warning')}
            {r.leave && <Box flexShrink={0}>{press($, e, `leave-${slotKey(r.leave)}`, LEAVE, () => ask('leave', r.leave as Slot))}</Box>}
          </Box>
        </Box>
      ))}
      {rows.length === 0 && !ports && <Text dimColor>Nothing in use</Text>}
      {ports && drawPorts()}
      {left > 0 && <Text dimColor>{`${countOf(left, 'row')} not shown`}</Text>}
      {shared && <Text dimColor wrap="truncate-end">{shared}</Text>}
      {asked ? (
        <Box columnGap={2}>
          <Text wrap="truncate-end">{question}</Text>
          <Box flexShrink={0} columnGap={2}>
            {press($, e, 'confirm', asked.ask, () => (asked.ask === 'leave' ? leave(asked) : release(asked)))}
            {press($, e, 'keep', 'cancel', () => show('table'), true)}
          </Box>
        </Box>
      ) : (
        <Box columnGap={2}>
          {notes !== '' && <Text dimColor wrap="truncate-end">{notes}</Text>}
          <Box flexShrink={0}>{press($, e, 'hide', 'hide', () => show(null), true)}</Box>
        </Box>
      )}
    </Box>
  )
}
