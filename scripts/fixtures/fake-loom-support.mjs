/**
 * Test-side helpers for the fake `loom` executable.
 *
 * Each fake lives in its own temp directory (scenario + call log + session
 * store), so tests never share state and can run in parallel. The executable is
 * a tiny `sh` launcher around {@link ./fake-loom.mjs}; the launcher makes the
 * fixture independent of git's executable bit and of the test runner's PATH.
 */
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const FAKE_LOOM_SCRIPT = fileURLToPath(new URL('./fake-loom.mjs', import.meta.url))

/**
 * Create one fake loom.
 * @param {{ after?: (fn: () => void | Promise<void>) => void }} t - node:test context (cleanup hook).
 * @param {object} [scenario] - initial `scenario.json` contents.
 * @returns the fake handle (`dir`, `executable`, call inspection helpers).
 */
export async function createFakeLoom(t, scenario = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-teams-fake-loom-'))
  const launcher = join(dir, 'loom')
  await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_LOOM_SCRIPT}" "$@"\n`, { mode: 0o755 })
  await chmod(launcher, 0o755)
  await writeFile(join(dir, 'scenario.json'), `${JSON.stringify(scenario, null, 2)}\n`)
  t?.after?.(() => rm(dir, { recursive: true, force: true }))
  return {
    dir,
    executable: launcher,
    /** Replace the scenario and reset the invocation counter. */
    async setScenario(next) {
      await writeFile(join(dir, 'scenario.json'), `${JSON.stringify(next, null, 2)}\n`)
      await rm(join(dir, 'count'), { force: true })
    },
    /** Every invocation recorded so far. */
    async calls() {
      try {
        return (await readFile(join(dir, 'calls.jsonl'), 'utf8'))
          .split('\n')
          .filter(line => line.trim() !== '')
          .map(line => JSON.parse(line))
      } catch {
        return []
      }
    },
    /** Remove the fake session store so the next `--resume` is unknown. */
    async forgetSessions() {
      await rm(join(dir, 'sessions.json'), { force: true })
    },
    /** Drop the call log and counter (a fresh turn sequence on the same dir). */
    async resetCalls() {
      await rm(join(dir, 'calls.jsonl'), { force: true })
      await rm(join(dir, 'count'), { force: true })
    },
  }
}

/**
 * Point the fake loom at one directory for the duration of `t`.
 * @param t - node:test context.
 * @param fake - handle from {@link createFakeLoom}.
 */
export function useFakeLoom(t, fake) {
  const previous = process.env['FAKE_LOOM_DIR']
  process.env['FAKE_LOOM_DIR'] = fake.dir
  t?.after?.(() => {
    if (previous === undefined) delete process.env['FAKE_LOOM_DIR']
    else process.env['FAKE_LOOM_DIR'] = previous
  })
  return fake
}

/**
 * Poll until `predicate` returns true or the budget elapses.
 * @param predicate - condition to wait for.
 * @param options - timeout and poll interval.
 */
export async function waitFor(predicate, { timeoutMs = 5_000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw new Error(`condition not met within ${timeoutMs}ms`)
}
