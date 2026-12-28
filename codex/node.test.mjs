import './resolve-ts.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const { codexPidOf, isAlive, run } = await import('./node.ts')

test('run answers with the exit code and both streams of a command that ended', async () => {
  assert.deepEqual(await run(['sh', '-c', 'echo out; echo err >&2'], 5000), { exitCode: 0, stdout: 'out\n', stderr: 'err\n' })
  assert.deepEqual(await run(['sh', '-c', 'echo out; echo err >&2; exit 3'], 5000), { exitCode: 3, stdout: 'out\n', stderr: 'err\n' })
})

test('run rejects a command that cannot start', async () => {
  await assert.rejects(run(['agents-take-turns-no-such-command'], 5000), { code: 'ENOENT' })
})

test('run rejects a command killed at its time limit', async () => {
  await assert.rejects(run(['sleep', '5'], 100), { killed: true })
})

test('run rejects a command that traps the signal of its time limit and exits 0', async () => {
  await assert.rejects(run(['sh', '-c', 'trap "exit 0" TERM; echo partial; while :; do sleep 0.05; done'], 1000), /timed out/)
})

test('isAlive tells a running process, another user\'s included, from one that ended', async () => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' })
  assert.equal(isAlive(child.pid), true)
  child.kill()
  await once(child, 'exit')
  assert.equal(isAlive(child.pid), false)
  assert.equal(isAlive(1), true)
})

/** A throwaway folder, alone on the PATH, whose `ps` is `script`: none at all without one. */
function folderWithPs(t, script) {
  const dir = mkdtempSync(join(tmpdir(), 'agents-take-turns-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  if (script) {
    writeFileSync(join(dir, 'ps'), `#!/bin/sh\necho x >> "${dir}/calls"\nfor pid; do :; done\n${script}\n`)
    chmodSync(join(dir, 'ps'), 0o755)
  }
  return dir
}

function usePs(t, script) {
  const dir = folderWithPs(t, script)
  const before = process.env.PATH
  t.after(() => void (process.env.PATH = before))
  process.env.PATH = dir
  return { dir, calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').length : 0) }
}

const TREE = 'case $pid in 50) echo "40 node";; 40) echo "30 /opt/bin/codex";; 30) echo "1 zsh";; esac'

test('codexPidOf finds the nearest codex above', async t => {
  usePs(t, TREE)
  assert.equal(await codexPidOf(50), 40)
})

test('codexPidOf tries again a ps that fails once', async t => {
  const ps = usePs(t, `[ -e "\${0%/*}/failed" ] || { : > "\${0%/*}/failed"; echo broken >&2; exit 1; }\n${TREE}`)
  assert.equal(await codexPidOf(50), 40)
  assert.equal(ps.calls(), 3)
})

test('codexPidOf names no process when ps keeps failing', async t => {
  const ps = usePs(t, 'echo broken >&2; exit 1')
  await assert.rejects(codexPidOf(50), /ps could not read process 50.*broken/s)
  assert.equal(ps.calls(), 3)
})

test('codexPidOf names no process when ps fails partway up', async t => {
  usePs(t, '[ $pid = 50 ] && echo "45 node" || exit 1')
  await assert.rejects(codexPidOf(50), /ps could not read process 45/)
})

test('codexPidOf names no process when there is no ps', async t => {
  usePs(t)
  await assert.rejects(codexPidOf(50), /ps could not read process 50.*ENOENT/s)
})

test('codexPidOf falls back to its parent when ps answered and no codex is above', async t => {
  usePs(t, 'echo "1 zsh"')
  assert.equal(await codexPidOf(50), process.ppid)
})

test('codexPidOf names no process when it stops before the top', async t => {
  usePs(t, 'echo "60 zsh"')
  await assert.rejects(codexPidOf(50), /cannot be told apart/)
})

for (const { command, isDenied } of [
  { command: 'xcrun simctl boot X', isDenied: true },
  { command: 'ls', isDenied: false },
]) {
  test(`the hook ${isDenied ? 'refuses a guarded command' : 'lets another command run at once'} when ps cannot tell the session`, async t => {
    const dir = folderWithPs(t, 'exit 2')
    const guard = spawn(process.execPath, [fileURLToPath(new URL('./guard.mjs', import.meta.url))], { env: { PATH: dir, HOME: dir, MACHINE_LOCKS_DIR: dir }, stdio: ['pipe', 'pipe', 'ignore'] })
    guard.stdin.end(JSON.stringify({ tool_input: { command } }))
    let out = ''
    for await (const chunk of guard.stdout) out += chunk
    assert.equal(out.includes('"permissionDecision":"deny"'), isDenied)
    assert.equal(existsSync(join(dir, 'calls')), isDenied)
  })
}

test('a server that cannot tell its session still starts, and answers why it takes no slot', { timeout: 20_000 }, async t => {
  // It never gets as far as the table or the machine's mutex; the folder is a throwaway one all the same.
  const dir = folderWithPs(t)
  const server = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], { env: { PATH: dir, HOME: dir, MACHINE_LOCKS_DIR: dir }, stdio: ['pipe', 'pipe', 'ignore'] })
  t.after(() => server.kill())
  const messages = [
    { id: 1, method: 'initialize' },
    { id: 2, method: 'tools/call', params: { name: 'locks', arguments: { action: 'acquire', resource: 'port:1' } } },
  ]
  for (const message of messages) server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  let out = ''
  for await (const chunk of server.stdout) {
    out += chunk
    if (out.split('\n').length > messages.length) break
  }
  const [started, answered] = out.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(started.result.serverInfo.name, 'agents-take-turns')
  assert.equal(answered.result.isError, true)
  assert.match(answered.result.content[0].text, /cannot be told apart.*No slot was taken/)
  assert.equal(existsSync(join(dir, 'locks.json')), false)
})
