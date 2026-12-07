// Stream/process seam of the Loom member backend, driven by a fake `loom`.
//
// Scenario per test is named in the test title (and repeated in the assertion
// messages), so a failure points at the exact case instead of a bare assert.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createFakeLoom, useFakeLoom, waitFor } from './fixtures/fake-loom-support.mjs'

// The plugin tests run against the built output (scripts/*.test.mjs convention
// in this repository); fail with an actionable message instead of a module
// resolution stack when the build is missing.
if (!existsSync(new URL('../lib/loom/process.js', import.meta.url))) {
  throw new Error('agent-teams: loom tests run against lib/ — run `pnpm build` first (the tests are wired into `pnpm verify`)')
}
const { runLoomExec, isUnknownSession, isSessionAlreadyInUse } = await import('../lib/loom/process.js')

/**
 * Run one fake turn with the standard options.
 * @param fake - the fake loom handle.
 * @param overrides - argv/timeout/signal overrides.
 */
async function run(fake, overrides = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-teams-loom-cwd-'))
  try {
    return await runLoomExec({
      executable: fake.executable,
      args: ['exec', '--output-format', 'stream-json', '--session-id', 'session-1', 'hi'],
      cwd,
      timeoutMs: 15_000,
      ...overrides,
    })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

test('stream-json: object events are parsed, non-JSON stdout lines are kept for the transcript', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {
    calls: [{
      stdout: [
        'loom wrapper banner (not protocol)',
        { type: 'token_usage', input_tokens: 12 },
        { type: 'assistant', session_id: 's-1', message: { content: [{ type: 'text', text: 'assistant text' }] } },
        { type: 'result', session_id: 's-1', result: 'FINAL-TEXT', stop_reason: 'end_turn', is_error: false },
      ],
    }],
  }))
  const lines = []
  const result = await run(fake, { onLine: line => lines.push(line) })

  assert.equal(result.exitCode, 0, 'fake loom must exit 0')
  assert.deepEqual(lines, [
    'loom wrapper banner (not protocol)',
    '{"type":"token_usage","input_tokens":12}',
    '{"type":"assistant","session_id":"s-1","message":{"content":[{"type":"text","text":"assistant text"}]}}',
    '{"type":"result","session_id":"s-1","result":"FINAL-TEXT","stop_reason":"end_turn","is_error":false}',
  ], 'every non-empty stdout line must reach the transcript sink verbatim')
  assert.deepEqual(result.events.map(event => event.type), ['token_usage', 'assistant', 'result'], 'only typed JSON objects count as events')
  assert.equal(result.resultText, 'FINAL-TEXT')
  assert.equal(result.stopReason, 'end_turn')
  assert.equal(result.sessionId, 's-1')
  assert.equal(result.isError, false)
  assert.equal(result.timedOut, false)
  assert.equal(result.aborted, false)
})

test('stream diagnostics: "No conversation found" is classified as an unknown session', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {
    calls: [{ exit: 1, stderr: 'No conversation found with session ID: gone' }],
  }))
  const result = await run(fake, { args: ['exec', '--output-format', 'stream-json', '--resume', 'gone', 'hi'] })
  assert.equal(result.exitCode, 1)
  assert.match(result.stderrTail, /No conversation found/)
  assert.equal(isUnknownSession(result), true, 'recovery must key on this exact CLI error')
  assert.equal(isSessionAlreadyInUse(result), false)
})

test('stream diagnostics: "Session ID … already in use" is classified as a live session', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {
    calls: [{ exit: 1, stderr: 'Error: Session ID session-1 is already in use.' }],
  }))
  const result = await run(fake)
  assert.equal(result.exitCode, 1)
  assert.equal(isSessionAlreadyInUse(result), true, 'a create that reports already-in-use must fall back to --resume')
  assert.equal(isUnknownSession(result), false)
})

test('spawn failure: a missing executable resolves with spawnError instead of throwing', async t => {
  const fake = await createFakeLoom(t, {})
  useFakeLoom(t, fake)
  const result = await run(fake, { executable: join(fake.dir, 'does-not-exist', 'loom') })
  assert.notEqual(result.spawnError, undefined, 'the runtime reports the missing binary as a spawn error')
  assert.notEqual(result.exitCode, 0, 'a spawn failure must never look like a successful turn')
  assert.equal(result.events.length, 0)
})

test('timeout: a hanging turn is killed as a group and reported as timedOut', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, { hang: true }))
  const startedAt = Date.now()
  const result = await run(fake, { timeoutMs: 1_200 })
  const elapsed = Date.now() - startedAt
  assert.equal(result.timedOut, true, 'a turn past its budget must set timedOut')
  assert.ok(result.exitSignal === 'SIGTERM' || result.exitCode === 143, `the wrapper must die from the signal (signal=${String(result.exitSignal)}, code=${String(result.exitCode)})`)
  assert.ok(elapsed < 8_000, `timeout must not wait for the 5s grace before settling (took ${elapsed}ms)`)
})

test('abort: an AbortSignal kills the whole process group', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, { hang: true }))
  const controller = new AbortController()
  const pending = run(fake, { signal: controller.signal, timeoutMs: 30_000 })
  await waitFor(async () => (await fake.calls()).length === 1, { timeoutMs: 5_000 })
  controller.abort()
  const result = await pending
  assert.equal(result.aborted, true)
  assert.ok(result.exitSignal === 'SIGTERM' || result.exitCode === 143, `interrupt must kill the group (signal=${String(result.exitSignal)}, code=${String(result.exitCode)})`)
})

test('abort: an already-aborted signal never spawns loom', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {}))
  const controller = new AbortController()
  controller.abort()
  const result = await run(fake, { signal: controller.signal })
  assert.equal(result.aborted, true)
  assert.equal(result.events.length, 0)
  assert.equal((await fake.calls()).length, 0, 'an aborted request must not start a real loom process')
})
