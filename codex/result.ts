import type { Run } from '../hooks/engine'

/**
 * What `execFile` answers, read as the engine reads a probe. A command that exits has a numeric code; one that could
 * not run, or was killed before it ended, throws, so its silence is never read as an answer. `run`
 * itself rejects the one case that carries no error: a command that exits 0 on the signal of its time limit.
 */
export function resultOf(error: object | null, stdout: string, stderr = ''): Run {
  if (!error) return { exitCode: 0, stdout, stderr }
  const { code, killed } = error as { code?: unknown; killed?: boolean }
  if (killed || typeof code !== 'number') throw error
  return { exitCode: code, stdout, stderr }
}
