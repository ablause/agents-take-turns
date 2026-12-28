import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sharedDirOf } from '../hooks/engine'
import type { Ops, Run } from '../hooks/engine'
import { resultOf } from './result'

export const run: Ops['run'] = (argv, timeoutMs) =>
  new Promise<Run>((resolve, reject) => {
    const child = execFile(argv[0] ?? '', argv.slice(1), { timeout: timeoutMs }, (error, stdout, stderr) => {
      // A command that traps the signal of its time limit and exits 0 is no error to `execFile`.
      if (child.killed) return reject(error ?? new Error(`${argv[0]} timed out after ${timeoutMs} ms`))
      try {
        resolve(resultOf(error, String(stdout ?? ''), String(stderr ?? '')))
      } catch (failure) {
        reject(failure)
      }
    })
  })

/** The table's files, the same the Claude Code mod reads: a write lands whole, by a rename. */
export function nodeFiles(dir = sharedDirOf(process.env)): Pick<Ops, 'readShared' | 'writeShared'> {
  return {
    readShared: async name => {
      const file = join(dir, `${name}.json`)
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
    },
    writeShared: async (name, value) => {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const file = join(dir, `${name}.json`)
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(value))
      renameSync(tmp, file)
    },
  }
}

/** Signal 0 reaches nobody: it only fails, with ESRCH when the process is gone, with EPERM when it is another user's. */
export function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch (error) {
    return (error as { code?: string }).code !== 'ESRCH'
  }
}

const PS_TRIES = 3

/** The parent and the name of a running process: a `ps` that does not say is tried again, then throws. */
async function processAt(pid: number): Promise<{ parent: number; name: string }> {
  let failure = ''
  for (let tries = 0; tries < PS_TRIES; tries++) {
    if (tries > 0) await new Promise(resolve => setTimeout(resolve, 100))
    try {
      const ps = await run(['ps', '-o', 'ppid=,comm=', '-p', String(pid)], 2000)
      const found = /^\s*(\d+)\s+(.+?)\s*$/.exec(ps.stdout)
      if (ps.exitCode === 0 && found) return { parent: Number(found[1]), name: found[2] ?? '' }
      failure = ps.stderr?.trim() || `exit ${ps.exitCode}`
    } catch (error) {
      failure = String(error)
    }
  }
  throw new Error(`ps could not read process ${pid} (${failure}), so this Codex session cannot be told apart from the others`)
}

/**
 * The nearest `codex` process above this one: the session the MCP server and the Bash hook both run under, since
 * Codex hands neither of them its session id. It lives as long as the session, which is what a holder's pid stands for.
 * Throws when `ps` fails: a slot held under a guessed pid is freed while in use, or never. The parent stands in only
 * once `ps` has shown that nothing above is named codex.
 */
export async function codexPidOf(from = process.pid): Promise<number> {
  let pid = from
  for (let depth = 0; depth < 16 && pid > 1; depth++) {
    const { parent, name } = await processAt(pid)
    if (pid !== from && /(^|\/)codex[^/]*$/.test(name)) return pid
    pid = parent
  }
  if (pid > 1) throw new Error('codex was not found among the nearest processes above, so this Codex session cannot be told apart from the others')
  return process.ppid
}

export const sessionOf = (pid: number) => `codex:${pid}`

/** How Codex names this server's tool to the model. */
export const CODEX_TOOL = 'the agents-take-turns `locks` tool'
