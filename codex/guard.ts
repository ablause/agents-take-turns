import { loadLocks } from '../hooks/engine'
import type { Ops } from '../hooks/engine'
import { guardVerdictOf } from '../hooks/table'
import { CODEX_TOOL, codexPidOf, nodeFiles, sessionOf } from './node'

/**
 * Codex's PreToolUse hook on Bash: the same check the Claude Code mod runs, against the same table. It reads the
 * command text, so it stops the slip, not a script that boots a device; and a guard that fails lets the command run.
 */
async function verdict(): Promise<string | null> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tool_input?: { command?: unknown } }
  const command = input.tool_input?.command
  if (typeof command !== 'string') return null
  const reader = { ...nodeFiles(), get: async () => undefined } as unknown as Ops
  const all = await loadLocks(reader)
  const verdictFor = (session: string) => guardVerdictOf(all, command, session, CODEX_TOOL, undefined, false)
  // What a session without a slot may run, any session may: `ps` only runs for the rest. When it fails, no slot is this session's.
  const withoutSlot = verdictFor('')
  if (withoutSlot === null) return null
  const pid = await codexPidOf().catch(error => void process.stderr.write(`agents-take-turns guard: ${String(error)}\n`))
  return pid === undefined ? withoutSlot : verdictFor(sessionOf(pid))
}

try {
  const reason = await verdict()
  if (reason) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }))
} catch (error) {
  process.stderr.write(`agents-take-turns guard: ${String(error)}\n`)
}
