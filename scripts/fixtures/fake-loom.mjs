#!/usr/bin/env node
/**
 * Deterministic stand-in for the `loom exec` CLI, used by the credential-free
 * Loom member tests.
 *
 * The real CLI needs a logged-in Loom account; the Loom member backend only
 * needs a process that (a) records the argv/env it was started with, (b) prints
 * stream-json lines, (c) keeps a session id alive across `--resume`, and (d)
 * can hang or crash on demand. This script is that process.
 *
 * Every invocation is configured by the directory named in `FAKE_LOOM_DIR`:
 *
 * - `scenario.json` — `{ calls: [behavior, …], default?: behavior }`; the Nth
 *   invocation uses `calls[N]` (falling back to `default`, then to a successful
 *   default turn). A behavior is:
 *   `{ stdout?: (string | object)[], stderr?: string, exit?: number,
 *      sleepMs?: number, hang?: boolean, ignoreSigterm?: boolean,
 *      alreadyInUse?: boolean, acceptUnknownResume?: boolean }`
 * - `count` — invocation counter, so per-call behaviors stay deterministic.
 * - `calls.jsonl` — one JSON line per invocation: `{ index, argv, cwd, env }`,
 *   where `env` contains only the `AGENT_TEAMS_*` entries the backend injects.
 * - `sessions.json` — `{ ids: string[] }`, a minimal Loom session store. A
 *   `--resume <id>` for an unknown id prints the real CLI's error ("No
 *   conversation found with session ID: <id>") and exits 1, which is what the
 *   session-loss recovery path keys on.
 *
 * Diagnostic output goes to stderr; stdout carries protocol lines only.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const dir = process.env['FAKE_LOOM_DIR']
if (dir === undefined || dir === '') {
  process.stderr.write('fake-loom: FAKE_LOOM_DIR is required\n')
  process.exit(97)
}
mkdirSync(dir, { recursive: true })

/** Read a JSON file, or return the fallback when it is absent/invalid. */
function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

const argv = process.argv.slice(2)
const scenario = readJson(join(dir, 'scenario.json'), {})
const counterPath = join(dir, 'count')
let index = 0
try {
  index = Number(readFileSync(counterPath, 'utf8')) || 0
} catch {
  index = 0
}
writeFileSync(counterPath, String(index + 1))

const behavior = Array.isArray(scenario.calls) ? (scenario.calls[index] ?? scenario.default ?? {}) : (scenario.default ?? {})

/** Value of one positional flag (`--name value`), or undefined. */
function flag(name) {
  const at = argv.indexOf(name)
  return at === -1 ? undefined : argv[at + 1]
}

const injectedEnv = {}
for (const [key, value] of Object.entries(process.env)) {
  if (key.startsWith('AGENT_TEAMS_') && value !== undefined) injectedEnv[key] = value
}
appendFileSync(join(dir, 'calls.jsonl'), `${JSON.stringify({ index, pid: process.pid, argv, cwd: process.cwd(), env: injectedEnv })}\n`)

const createId = flag('--session-id')
const resumeId = flag('--resume')
const sessionsPath = join(dir, 'sessions.json')
const sessions = readJson(sessionsPath, { ids: [] })
if (!Array.isArray(sessions.ids)) sessions.ids = []

/** Report a CLI failure the way the real wrapper does (stderr + exit code). */
function fail(message, code = 1) {
  process.stderr.write(`${message}\n`)
  process.exitCode = code
  process.exit()
}

if (createId !== undefined && behavior.alreadyInUse === true) {
  fail(`Error: Session ID ${createId} is already in use.`)
}
if (resumeId !== undefined && behavior.unknownSession === true) {
  fail(`No conversation found with session ID: ${resumeId}`)
}
if (resumeId !== undefined && behavior.acceptUnknownResume !== true && !sessions.ids.includes(resumeId)) {
  fail(`No conversation found with session ID: ${resumeId}`)
}

const sessionId = createId ?? resumeId ?? 'fake-session'
if (!sessions.ids.includes(sessionId)) sessions.ids.push(sessionId)
writeFileSync(sessionsPath, JSON.stringify(sessions))

if (typeof behavior.sleepMs === 'number' && behavior.sleepMs > 0) await sleep(behavior.sleepMs)
if (scenario.hang === true || behavior.hang === true) {
  // Default Node behaviour already terminates on SIGTERM; a behavior may opt
  // into ignoring it so the backend's SIGKILL escalation is exercised too.
  process.on('SIGTERM', () => {
    if (behavior.ignoreSigterm !== true) process.exit(143)
  })
  await sleep(600_000)
}

const defaultLines = [
  { type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-model' },
  { type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text: `FAKE-ASSISTANT ${index}` }] } },
  { type: 'result', session_id: sessionId, result: `FAKE-RESULT ${index}`, stop_reason: 'end_turn', is_error: false },
]
// A crash behaviour (`exit` without an explicit stdout) prints nothing: that is
// what a failing CLI looks like to the parser.
const successDefault = behavior.exit === undefined || behavior.exit === 0
const lines = Array.isArray(behavior.stdout) ? behavior.stdout : (successDefault ? defaultLines : [])
for (const line of lines) {
  process.stdout.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`)
}
if (typeof behavior.stderr === 'string' && behavior.stderr !== '') {
  process.stderr.write(behavior.stderr.endsWith('\n') ? behavior.stderr : `${behavior.stderr}\n`)
}
process.exitCode = typeof behavior.exit === 'number' ? behavior.exit : 0
