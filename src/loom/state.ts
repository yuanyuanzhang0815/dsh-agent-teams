/**
 * Durable per-member Loom bookkeeping inside the team state directory.
 *
 * One member has exactly one record under `.agent-teams/<team>/loom/`, next to
 * the existing `team.json` / `inbox/` files. The record is the single source of
 * truth for the Loom session id, the run lock and the last-run outcome; the
 * DSH bridge session id is mirrored into `team.json` (`member.id`) because that
 * is the Harness-side identity.
 *
 * Files (all inside `.agent-teams/<team>/loom/`):
 * - `<member>.json` — durable member ↔ Loom-session mapping (0600)
 * - `<member>.lock` — run guard with the owning pid and pgid (0600)
 * - `<member>.events.jsonl` — append-only stream-json transcript
 * @module dsh-agent-teams/loom/state
 */

import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sanitizeKey } from '../state.ts'
import type { LoomStreamEvent } from './process.ts'
import { isPidAlive } from './process.ts'

/** Permission mode accepted by `loom exec --permission-mode`. */
export type LoomPermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions'

/** Last completed/spawned turn summary, for diagnostics and recovery. */
export interface LoomLastRun {
  runId: string
  startedAt: number
  endedAt?: number
  status: 'running' | 'ok' | 'error' | 'interrupted' | 'timeout' | 'aborted'
  exitCode?: number | null
  /** Wall-clock duration in milliseconds. */
  durationMs?: number
  /** Short human-readable failure reason. */
  error?: string
}

/** Durable mapping between one team member and its Loom session. */
export interface LoomMemberRecord {
  version: 1
  teamId: string
  /** Member name as it appears in `team.json`. */
  member: string
  /** DSH bridge child session id (`member.id`) when the record was written. */
  bridgeSessionId: string
  /** Loom session UUID, created once and reused by `--resume`. */
  loomSessionId: string
  /** Workspace cwd the Loom session was created in. */
  cwd: string
  /** Bridge model route (for status/diagnostics; the Loom route lives elsewhere). */
  bridgeProvider?: string
  bridgeModel?: string
  /** Loom model hint, when configured. */
  model?: string
  permissionMode: LoomPermissionMode
  createdAt: number
  updatedAt: number
  /** Number of successfully started turns; 0 means `--session-id` creation. */
  runs: number
  /** Set when the previous Loom session disappeared and a new one was created. */
  sessionLost?: boolean
  /**
   * The member persona sent as the prefix of the first Loom turn. Frozen at
   * creation so a later plugin config change cannot silently rewrite the
   * conversation's opening instructions.
   */
  memberPersona?: string
  lastRun?: LoomLastRun
}

/** Directory holding one team's Loom files. */
export function loomDir(stateRoot: string): string {
  return join(stateRoot, 'loom')
}

/** Path of one member's record file. */
export function loomRecordPath(stateRoot: string, member: string): string {
  return join(loomDir(stateRoot), `${sanitizeKey(member)}.json`)
}

/** Path of one member's run lock. */
export function loomLockPath(stateRoot: string, member: string): string {
  return join(loomDir(stateRoot), `${sanitizeKey(member)}.lock`)
}

/** Path of one member's stream-json transcript. */
export function loomTranscriptPath(stateRoot: string, member: string): string {
  return join(loomDir(stateRoot), `${sanitizeKey(member)}.events.jsonl`)
}

/** Ensure the per-team Loom directory exists. */
export async function ensureLoomDir(stateRoot: string): Promise<string> {
  const dir = loomDir(stateRoot)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return dir
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read one member record.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param member - member name.
 * @returns the record, or undefined when the member was never prepared.
 * @throws when the file exists but is not a valid record.
 */
export async function readLoomRecord(stateRoot: string, member: string): Promise<LoomMemberRecord | undefined> {
  const path = loomRecordPath(stateRoot, member)
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`agent-teams: Loom member record ${path} is not valid JSON; delete it to re-create the Loom session`)
  }
  if (!isRecord(parsed) || parsed['version'] !== 1 || typeof parsed['loomSessionId'] !== 'string') {
    throw new Error(`agent-teams: Loom member record ${path} is not a supported record (version 1)`)
  }
  return parsed as unknown as LoomMemberRecord
}

/** Read one member record synchronously (spawn path). */
export function readLoomRecordSync(stateRoot: string, member: string): LoomMemberRecord | undefined {
  const path = loomRecordPath(stateRoot, member)
  if (!existsSync(path)) return undefined
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(parsed) || parsed['version'] !== 1 || typeof parsed['loomSessionId'] !== 'string') {
    throw new Error(`agent-teams: Loom member record ${path} is not a supported record (version 1)`)
  }
  return parsed as unknown as LoomMemberRecord
}

/**
 * Atomically write one member record with 0600 permissions.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param record - record to persist.
 */
export async function writeLoomRecord(stateRoot: string, record: LoomMemberRecord): Promise<void> {
  const dir = await ensureLoomDir(stateRoot)
  const path = join(dir, `${sanitizeKey(record.member)}.json`)
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  await rename(tmp, path)
  await chmod(path, 0o600).catch(() => undefined)
}

/**
 * Append one stream-json line to the transcript with 0600 permissions.
 * Best effort: a transcript write failure must never fail the turn.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param member - member name.
 * @param line - raw stdout line.
 */
export async function appendLoomTranscriptLine(stateRoot: string, member: string, line: string): Promise<void> {
  const path = loomTranscriptPath(stateRoot, member)
  try {
    await ensureLoomDir(stateRoot)
    const handle = await open(path, 'a', 0o600)
    try {
      await handle.appendFile(`${line}\n`)
    } finally {
      await handle.close()
    }
  } catch {
    // Diagnostics only; the turn result is already reported through the tool.
  }
}

/** Event shape appended for a turn boundary marker. */
export interface LoomTurnMarker {
  /** `turn` bookkeeping, or a one-off session-loss notice. */
  type: 'agent_teams/turn' | 'agent_teams/session_lost' | 'agent_teams/bridge_respawned'
  runId?: string
  phase?: 'start' | 'end'
  at: number
  status?: LoomLastRun['status']
  [key: string]: unknown
}

/**
 * Append a structured bookkeeping event (turn start/end) to the transcript.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param member - member name.
 * @param event - event payload.
 */
export async function appendLoomTurnMarker(stateRoot: string, member: string, event: LoomTurnMarker): Promise<void> {
  await ensureLoomDir(stateRoot)
  await appendLoomTranscriptLine(stateRoot, member, JSON.stringify(event as unknown as LoomStreamEvent))
}

/** Held run lock. */
export interface LoomRunLock {
  path: string
  /** Release is idempotent. */
  release: () => Promise<void>
}

/**
 * Acquire the per-member run lock.
 *
 * The lock is a file (cross-process on one machine) plus the in-process pid
 * check: a live owner pid means a turn is already running and the caller must
 * not start a second one. A dead pid or an expired `startedAt` is stale and is
 * taken over, which is how a crashed host recovers without a duplicate turn.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param member - member name.
 * @param meta - owner identification.
 * @returns the held lock.
 * @throws when another live process owns the member's turn.
 */
export async function acquireLoomLock(
  stateRoot: string,
  member: string,
  meta: { bridgeSessionId: string; runId: string; timeoutMs: number },
): Promise<LoomRunLock> {
  await ensureLoomDir(stateRoot)
  const path = loomLockPath(stateRoot, member)
  const payload = JSON.stringify({
    pid: process.pid,
    runId: meta.runId,
    bridgeSessionId: meta.bridgeSessionId,
    startedAt: Date.now(),
    timeoutMs: meta.timeoutMs,
  })
  const stale = await readStaleLock(path, meta.timeoutMs)
  if (stale !== undefined && stale) {
    await rm(path, { force: true })
  }
  try {
    await writeFile(path, payload, { flag: 'wx', mode: 0o600 })
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`agent-teams: a Loom turn is already running for member "${member}"; wait for it or interrupt the member first`)
    }
    throw error
  }
  let released = false
  return {
    path,
    release: async () => {
      if (released) return
      released = true
      await rm(path, { force: true }).catch(() => undefined)
    },
  }
}

/**
 * Whether an existing lock file belongs to a dead or expired owner.
 * @returns undefined when no lock exists, true when stale, false when live.
 */
async function readStaleLock(path: string, timeoutMs: number): Promise<boolean | undefined> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return true
  }
  if (!isRecord(parsed)) return true
  const pid = parsed['pid']
  const startedAt = parsed['startedAt']
  if (typeof pid !== 'number' || !isPidAlive(pid)) return true
  if (typeof startedAt === 'number' && Date.now() - startedAt > timeoutMs * 2) return true
  return false
}

/** Recovered stale lock with the pid that must be killed. */
export interface StaleLoomLock {
  member: string
  pid: number
  runId?: string
  startedAt?: number
}

/**
 * Scan one team's Loom locks and report the stale ones (crashed host).
 * @param stateRoot - resolved `.agent-teams` root.
 * @returns stale locks, oldest first; the caller kills the groups and clears them.
 */
export async function findStaleLoomLocks(stateRoot: string): Promise<StaleLoomLock[]> {
  const dir = loomDir(stateRoot)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const stale: StaleLoomLock[] = []
  for (const name of names) {
    if (!name.endsWith('.lock')) continue
    const path = join(dir, name)
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(path, 'utf8'))
    } catch {
      await rm(path, { force: true })
      continue
    }
    if (!isRecord(parsed)) continue
    const pid = parsed['pid']
    if (typeof pid === 'number' && !isPidAlive(pid)) {
      stale.push({
        member: name.slice(0, -'.lock'.length),
        pid,
        ...(typeof parsed['runId'] === 'string' ? { runId: parsed['runId'] } : {}),
        ...(typeof parsed['startedAt'] === 'number' ? { startedAt: parsed['startedAt'] } : {}),
      })
      await rm(path, { force: true })
    }
  }
  return stale
}
