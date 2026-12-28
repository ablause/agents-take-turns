import './resolve-ts.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { run } = await import('./node.ts')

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
