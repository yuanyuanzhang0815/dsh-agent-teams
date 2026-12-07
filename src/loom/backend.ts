/**
 * Loom member backend: the activation registry and the turn runner.
 *
 * The plugin mounts exactly one runtime. It owns the plugin-wide Loom settings,
 * the in-process map of active turns (so an interrupt can kill the right process
 * group), and the durable per-member records under the team state directory.
 *
 * A turn is deliberately narrow: resolve the member record, take the run lock,
 * spawn `loom exec` detached, parse stream-json, persist the outcome. All
 * protocol text lives in {@link ./prompt.ts}, all process mechanics in
 * {@link ./process.ts}, all files in {@link ./state.ts}.
 * @module dsh-agent-teams/loom/backend
 */

import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { activeBoardServer, removeLoomMcpConfig, writeLoomMcpConfig } from './board.ts'
import { appendMailbox, CAPTAIN_KEY, createMessage } from '../state.ts'
import type { TeamMember, TeamState } from '../types.ts'
import { loomMemberPersona } from './prompt.ts'
import {
  isSessionAlreadyInUse,
  isUnknownSession,
  killProcessGroup,
  runLoomExec,
  type LoomExecResult,
  type LoomStreamEvent,
} from './process.ts'
import {
  acquireLoomLock,
  appendLoomTranscriptLine,
  appendLoomTurnMarker,
  findStaleLoomLocks,
  loomTranscriptPath,
  readLoomRecord,
  writeLoomRecord,
  type LoomLastRun,
  type LoomMemberRecord,
  type LoomPermissionMode,
} from './state.ts'

/** Plugin-wide Loom configuration resolved from the plugin config. */
export interface LoomRuntimeOptions {
  /** Configured state directory (relative to the workspace). */
  stateDir: string
  /** Plugin-level default member backend. */
  memberBackend: 'dsh' | 'loom'
  /** `loom` executable path or PATH name. */
  executable: string
  /** Optional Loom model hint (`--model`). */
  model?: string
  /** `--permission-mode`; `bypassPermissions` by explicit product decision. */
  permissionMode: LoomPermissionMode
  /** Wall-clock budget for one turn. */
  turnTimeoutMs: number
  /** Result text cap; the full transcript stays on disk. */
  maxResultChars: number
  /** Optional MCP config file injected with `--mcp-config --strict-mcp-config`. */
  mcpConfigPath?: string
  /** Expose the team board to Loom through the MCP bridge (default true). */
  mcp?: boolean
  /** Lifetime of the per-turn board token. */
  mcpTokenTtlMs?: number
}

/** One delivered turn. */
export interface LoomTurnRequest {
  /** The Harness bridge child session id (`member.id`). */
  bridgeSessionId: string
  team: TeamState
  member: TeamMember
  /** Workspace root the member works in (Loom keys sessions by cwd). */
  workspace: string
  /** The user message forwarded by the bridge model, verbatim. */
  prompt: string
  signal?: AbortSignal
}

/** Structured turn result surfaced to the bridge model. */
export interface LoomTurnOutcome {
  runId: string
  /** Final result text (truncated); never empty on success. */
  text: string
  /** Loom session id used by this turn. */
  sessionId: string
  /** True when this turn created the Loom session (`--session-id`). */
  created: boolean
  /** True when the previous session was gone and a new one was created. */
  sessionLost: boolean
  stopReason?: string
  isError: boolean
  transcriptPath: string
  durationMs: number
  eventCount: number
}

interface ActiveTurn {
  controller: AbortController
  member: string
  runId: string
}

/** Runtime surface installed once per plugin mount. */
export interface LoomRuntime {
  readonly options: LoomRuntimeOptions
  /** Whether a member's team uses the Loom backend. */
  isLoomTeam(team: TeamState): boolean
  /** Write (or refresh) the durable record for a spawned bridge session. */
  prepareMember(input: PrepareLoomMemberInput): Promise<LoomMemberRecord>
  /** Run one forwarded message to completion. */
  runTurn(request: LoomTurnRequest): Promise<LoomTurnOutcome>
  /** Abort the active turn of one bridge session; returns whether one existed. */
  interrupt(bridgeSessionId: string): boolean
  /** Abort every active turn whose bridge id is listed. */
  interruptMany(bridgeSessionIds: readonly string[]): number
  /** Kill process groups left behind by a crashed host and mark them interrupted. */
  sweepOrphans(workspace: string): Promise<number>
  /** Stop every background activity (plugin unload). */
  dispose(): void
}

/**
 * Default Loom permission mode for member turns.
 *
 * The user explicitly chose `bypassPermissions`: members run arbitrary commands
 * inside their own workspace without per-command approval. The team or plugin
 * configuration can override it, but the default must not drift silently.
 */
export const DEFAULT_LOOM_PERMISSION_MODE: LoomPermissionMode = 'bypassPermissions'

/** Inputs of {@link LoomRuntime.prepareMember}. */
export interface PrepareLoomMemberInput {
  team: TeamState
  member: TeamMember
  workspace: string
  /** The spawned bridge child session id. */
  bridgeSessionId: string
  /** Bridge model route, for diagnostics. */
  bridgeProvider?: string
  bridgeModel?: string
  /** Plugin execution guidance, forwarded into the Loom-side persona. */
  executionPrompt?: string
}

/** Loom files live inside the team directory: `<workspace>/<stateDir>/<team>/loom`. */
function teamStateRoot(workspace: string, stateDir: string, teamId: string): string {
  return join(workspace, stateDir, teamId)
}

let current: LoomRuntime | undefined

/** The installed runtime, or undefined when the plugin did not mount one. */
export function activeLoomRuntime(): LoomRuntime | undefined {
  return current
}

/**
 * Whether one team runs its members through Loom.
 *
 * Resolution order is team explicit → plugin default. A team created before the
 * feature existed has no field and follows the plugin default, which is `dsh`
 * unless the operator opted in.
 * @param team - the durable team record.
 * @param fallback - plugin default when no runtime is installed.
 */
export function isLoomBackend(team: TeamState, fallback: 'dsh' | 'loom' = 'dsh'): boolean {
  if (team.memberBackend !== undefined) return team.memberBackend === 'loom'
  // A team that already ran Loom members keeps its backend even when the
  // plugin/team config is flipped back to `dsh`: silently routing its members
  // through the DSH path would orphan their Loom sessions.
  if (team.members.some(member => member.status !== 'removed' && member.loomSessionId !== undefined)) return true
  return (current?.options.memberBackend ?? fallback) === 'loom'
}

/**
 * Install the Loom runtime for one plugin mount.
 * @param options - resolved plugin configuration.
 * @param logger - plugin logger (warn/info surface).
 * @param cwd - process working directory, swept for orphaned turns.
 * @returns the runtime; the caller disposes it on unload.
 */
export function installLoomRuntime(
  options: LoomRuntimeOptions,
  logger: { warn(message: string): void; info?(message: string): void },
  cwd: string,
): LoomRuntime {
  const active = new Map<string, ActiveTurn>()

  const runtime: LoomRuntime = {
    options,
    isLoomTeam: team => isLoomBackend(team),

    async prepareMember(input) {
      const stateRoot = teamStateRoot(input.workspace, options.stateDir, input.team.id)
      const existing = await readLoomRecord(stateRoot, input.member.name)
      const now = Date.now()
      const effective = resolveRuntimeOptions(options, input.team)
      // Loom keys conversations by the working directory it created them in, so a
      // moved workspace silently resumes nothing: treat it as a lost session.
      const moved = existing !== undefined && existing.cwd !== input.workspace
      const record: LoomMemberRecord = existing === undefined
        ? {
            version: 1,
            teamId: input.team.id,
            member: input.member.name,
            bridgeSessionId: input.bridgeSessionId,
            loomSessionId: randomUUID(),
            cwd: input.workspace,
            ...(input.bridgeProvider === undefined ? {} : { bridgeProvider: input.bridgeProvider }),
            ...(input.bridgeModel === undefined ? {} : { bridgeModel: input.bridgeModel }),
            ...(effective.model === undefined ? {} : { model: effective.model }),
            permissionMode: effective.permissionMode,
            createdAt: now,
            updatedAt: now,
            runs: 0,
            memberPersona: loomMemberPersona(input.team, input.member, options.stateDir, input.executionPrompt),
          }
        : {
            ...existing,
            // The Harness bridge may be a fresh child (cold respawn) while the
            // Loom session — the authoritative conversation — stays the same.
            bridgeSessionId: input.bridgeSessionId,
            cwd: input.workspace,
            ...(moved
              ? { loomSessionId: randomUUID(), runs: 0, sessionLost: true }
              : {}),
            bridgeProvider: input.bridgeProvider ?? existing.bridgeProvider,
            bridgeModel: input.bridgeModel ?? existing.bridgeModel,
            permissionMode: effective.permissionMode,
            model: effective.model ?? existing.model,
            updatedAt: now,
          }
      if (existing !== undefined && existing.bridgeSessionId !== input.bridgeSessionId) {
        await appendLoomTurnMarker(stateRoot, input.member.name, {
          type: 'agent_teams/bridge_respawned',
          at: now,
          member: input.member.name,
          bridgeSessionId: input.bridgeSessionId,
        })
      }
      await writeLoomRecord(stateRoot, record)
      if (moved && existing !== undefined) {
        await notifySessionLost(
          join(input.workspace, options.stateDir),
          stateRoot,
          { team: input.team, member: input.member, bridgeSessionId: input.bridgeSessionId, workspace: input.workspace, prompt: '' },
          existing.loomSessionId,
          record.loomSessionId,
          `the member workspace moved from ${existing.cwd} to ${input.workspace}`,
        ).catch(() => undefined)
      }
      return record
    },

    async runTurn(request) {
      const stateRoot = teamStateRoot(request.workspace, options.stateDir, request.team.id)
      const memberName = request.member.name
      const record = await readLoomRecord(stateRoot, memberName)
      if (record === undefined) {
        throw new Error(
          `agent-teams: no Loom session is recorded for member "${memberName}" in ${stateRoot}/loom — `
          + 're-add the member so its bridge session is prepared again',
        )
      }
      await runtime.sweepOrphans(request.workspace).catch(() => undefined)
      const effective = resolveRuntimeOptions(options, request.team)
      const runId = randomUUID()
      const timeoutMs = effective.turnTimeoutMs
      const lock = await acquireLoomLock(stateRoot, memberName, {
        bridgeSessionId: request.bridgeSessionId,
        runId,
        timeoutMs,
      })
      const controller = new AbortController()
      const onOuterAbort = (): void => controller.abort()
      request.signal?.addEventListener('abort', onOuterAbort, { once: true })
      active.set(request.bridgeSessionId, { controller, member: memberName, runId })
      const startedAt = Date.now()
      const access = await prepareBoardAccess(stateRoot, request, effective, runId).catch((error: unknown) => {
        logger.warn(`agent-teams: could not prepare the board bridge for member "${memberName}": ${String(error)}`)
        return undefined
      })
      const mcpConfigPath = access?.path ?? effective.mcpConfigPath
      const turnOptions = mcpConfigPath === undefined ? effective : { ...effective, mcpConfigPath }
      await appendLoomTurnMarker(stateRoot, memberName, {
        type: 'agent_teams/turn', runId, phase: 'start', at: startedAt,
        member: memberName, bridgeSessionId: request.bridgeSessionId,
      })
      try {
        const first = record.runs === 0
        let result = await runOnce({
          options: turnOptions,
          record,
          prompt: request.prompt,
          workspace: request.workspace,
          create: first,
          signal: controller.signal,
          onLine: line => { void appendLoomTranscriptLine(stateRoot, memberName, line) },
        })
        let sessionLost = false
        let created = first
        let sessionId = record.loomSessionId
        // Runs counted from the record this turn actually continued: a replaced
        // session starts over at 0.
        let runsBase = record.runs
        if (first && isSessionAlreadyInUse(result)) {
          // The previous create reached Loom but our process died before the
          // record was updated; the session exists, so continue it.
          result = await runOnce({
            options: turnOptions,
            record,
            prompt: request.prompt,
            workspace: request.workspace,
            create: false,
            signal: controller.signal,
            onLine: line => { void appendLoomTranscriptLine(stateRoot, memberName, line) },
          })
          created = false
        } else if (!first && isUnknownSession(result)) {
          sessionLost = true
          const replacement: LoomMemberRecord = {
            ...record,
            loomSessionId: randomUUID(),
            runs: 0,
            sessionLost: true,
            updatedAt: Date.now(),
          }
          await writeLoomRecord(stateRoot, replacement)
          logger.warn(
            `agent-teams: Loom session ${record.loomSessionId} for member "${memberName}" no longer exists; `
            + `created ${replacement.loomSessionId} and told the captain`,
          )
          await notifySessionLost(join(request.workspace, options.stateDir), stateRoot, request, record.loomSessionId, replacement.loomSessionId)
          result = await runOnce({
            options: turnOptions,
            record: replacement,
            prompt: request.prompt,
            workspace: request.workspace,
            create: true,
            signal: controller.signal,
            onLine: line => { void appendLoomTranscriptLine(stateRoot, memberName, line) },
          })
          created = true
          sessionId = replacement.loomSessionId
          runsBase = 0
        }
        const durationMs = Date.now() - startedAt
        const status = turnStatus(result)
        const text = finalText(result, effective.maxResultChars)
        const isError = result.isError || result.spawnError !== undefined
          || result.timedOut || result.aborted
          || (result.exitCode !== null && result.exitCode !== 0 && result.resultText === undefined)
        if (result.sessionId !== undefined) sessionId = result.sessionId
        const lastRun: LoomLastRun = {
          runId,
          startedAt,
          endedAt: Date.now(),
          status,
          exitCode: result.exitCode,
          durationMs,
          ...(isError ? { error: errorSummary(result, text, effective.turnTimeoutMs) } : {}),
        }
        await writeLoomRecord(stateRoot, {
          ...record,
          loomSessionId: sessionId,
          // A create that never reached Loom leaves runs at 0 so the next turn
          // retries `--session-id` instead of resuming a session that is not there.
          runs: result.sessionId === undefined && runsBase === 0 ? 0 : runsBase + 1,
          updatedAt: Date.now(),
          ...(sessionLost ? { sessionLost: true } : {}),
          lastRun,
        })
        await appendLoomTurnMarker(stateRoot, memberName, {
          type: 'agent_teams/turn', runId, phase: 'end', at: Date.now(),
          status, durationMs, exitCode: result.exitCode,
          ...(isError ? { error: lastRun.error } : {}),
        })
        return {
          runId,
          text: isError ? `${text === '' ? '(no output)' : text}` : text,
          sessionId,
          created,
          sessionLost,
          ...(result.stopReason === undefined ? {} : { stopReason: result.stopReason }),
          isError,
          transcriptPath: loomTranscriptPath(stateRoot, memberName),
          durationMs,
          eventCount: result.events.length,
        }
      } finally {
        request.signal?.removeEventListener('abort', onOuterAbort)
        active.delete(request.bridgeSessionId)
        await access?.cleanup()
        await lock.release()
      }
    },

    interrupt(bridgeSessionId) {
      const turn = active.get(bridgeSessionId)
      if (turn === undefined) return false
      turn.controller.abort()
      return true
    },

    interruptMany(bridgeSessionIds) {
      let count = 0
      for (const id of bridgeSessionIds) {
        if (runtime.interrupt(id)) count += 1
      }
      return count
    },

    async sweepOrphans(workspace) {
      // Every team keeps its own Loom directory, so sweep each one that exists.
      const base = join(workspace, options.stateDir)
      let teamIds: string[]
      try {
        teamIds = (await readdir(base, { withFileTypes: true }))
          .filter(entry => entry.isDirectory() && entry.name !== 'archive')
          .map(entry => entry.name)
      } catch {
        return 0
      }
      let killed = 0
      for (const teamId of teamIds) killed += await sweepTeamOrphans(join(base, teamId))
      return killed
    },

    dispose() {
      for (const turn of active.values()) turn.controller.abort()
      active.clear()
      if (current === runtime) current = undefined
    },
  }

  current = runtime
  void runtime.sweepOrphans(cwd).catch(() => undefined)
  return runtime
}

/**
 * Kill process groups a crashed host left behind in one team directory and mark
 * their turns interrupted.
 * @param stateRoot - the team directory (`<workspace>/<stateDir>/<teamId>`).
 * @returns how many process groups were signalled.
 */
async function sweepTeamOrphans(stateRoot: string): Promise<number> {
  const stale = await findStaleLoomLocks(stateRoot)
  let killed = 0
  for (const lock of stale) {
    if (killProcessGroup(lock.pid)) killed += 1
    const record = await readLoomRecord(stateRoot, lock.member).catch(() => undefined)
    if (record?.lastRun?.status === 'running') {
      await writeLoomRecord(stateRoot, {
        ...record,
        updatedAt: Date.now(),
        lastRun: {
          ...record.lastRun,
          status: 'interrupted',
          endedAt: Date.now(),
          error: 'host restarted while the turn was running',
        },
      }).catch(() => undefined)
    }
  }
  return killed
}

/**
 * Merge team-level overrides over the plugin defaults.
 * @param base - plugin configuration.
 * @param team - the team whose `loom` block may override fields.
 */
export function resolveRuntimeOptions(base: LoomRuntimeOptions, team: TeamState): LoomRuntimeOptions {
  const loom = team.loom
  if (loom === undefined) return base
  return {
    ...base,
    executable: loom.executable ?? base.executable,
    model: loom.model ?? base.model,
    permissionMode: loom.permissionMode ?? base.permissionMode,
    turnTimeoutMs: loom.turnTimeoutMs ?? base.turnTimeoutMs,
    maxResultChars: loom.maxResultChars ?? base.maxResultChars,
  }
}

/** Convenience for callers that only have a bridge session id. */
export function interruptLoomRun(bridgeSessionId: string): boolean {
  return current?.interrupt(bridgeSessionId) ?? false
}

/** Convenience for teardown paths that have a list of bridge session ids. */
export function interruptLoomRuns(bridgeSessionIds: readonly string[]): number {
  return current?.interruptMany(bridgeSessionIds) ?? 0
}

interface RunOnceInput {
  options: LoomRuntimeOptions
  record: LoomMemberRecord
  prompt: string
  workspace: string
  create: boolean
  signal: AbortSignal
  onLine: (line: string) => void
}

/**
 * Issue a short-lived board token for this turn and write the MCP config Loom
 * should load. The token is regenerated every turn; the config file lives in the
 * team's Loom directory with mode 0600 and is never part of the repository.
 * @param stateRoot - team directory that owns the Loom files.
 * @param request - the turn being prepared.
 * @param options - effective runtime options.
 * @returns the `--mcp-config` path, or undefined when the board is not exposed.
 */
async function prepareBoardAccess(
  stateRoot: string,
  request: LoomTurnRequest,
  options: LoomRuntimeOptions,
  runId: string,
): Promise<{ path: string; cleanup: () => Promise<void> } | undefined> {
  if (options.mcp === false) return undefined
  const board = activeBoardServer()
  if (board === undefined) return undefined
  const issued = await board.issueToken({
    teamId: request.team.id,
    member: request.member.name,
    bridgeSessionId: request.bridgeSessionId,
    teamDir: stateRoot,
    ...(options.mcpTokenTtlMs === undefined ? {} : { ttlMs: options.mcpTokenTtlMs }),
  })
  const path = await writeLoomMcpConfig({
    member: request.member.name,
    boardUrl: board.url,
    token: issued.token,
    teamId: request.team.id,
    bridgeScript: fileURLToPath(new URL('../../scripts/loom-mcp-bridge.mjs', import.meta.url)),
    runId,
  })
  return { path, cleanup: () => removeLoomMcpConfig(path) }
}

/** Build argv for one turn (prompt last, so it stays a single positional arg). */
export function loomExecArgs(input: {
  create: boolean
  sessionId: string
  prompt: string
  permissionMode: LoomPermissionMode
  model?: string
  mcpConfigPath?: string
}): string[] {
  const args = ['exec', '--output-format', 'stream-json', '--permission-mode', input.permissionMode]
  if (input.model !== undefined && input.model !== '') args.push('--model', input.model)
  if (input.mcpConfigPath !== undefined && input.mcpConfigPath !== '') {
    args.push('--mcp-config', input.mcpConfigPath, '--strict-mcp-config')
  }
  if (input.create) args.push('--session-id', input.sessionId)
  else args.push('--resume', input.sessionId)
  args.push(input.prompt)
  return args
}

async function runOnce(input: RunOnceInput): Promise<LoomExecResult> {
  const options = input.options
  const prompt = input.record.runs === 0 && input.record.memberPersona !== undefined
    ? `${input.record.memberPersona}\n\n---\n\n${input.prompt}`
    : input.prompt
  const args = loomExecArgs({
    create: input.create,
    sessionId: input.record.loomSessionId,
    prompt,
    permissionMode: options.permissionMode,
    ...(input.record.model === undefined ? {} : { model: input.record.model }),
    ...(options.mcpConfigPath === undefined ? {} : { mcpConfigPath: options.mcpConfigPath }),
  })
  return runLoomExec({
    executable: options.executable,
    args,
    cwd: input.workspace,
    timeoutMs: options.turnTimeoutMs,
    signal: input.signal,
    env: {
      AGENT_TEAMS_TEAM_ID: input.record.teamId,
      AGENT_TEAMS_MEMBER: input.record.member,
      AGENT_TEAMS_BRIDGE_SESSION: input.record.bridgeSessionId,
    },
    onLine: input.onLine,
  })
}

function turnStatus(result: LoomExecResult): LoomLastRun['status'] {
  if (result.aborted) return 'aborted'
  if (result.timedOut) return 'timeout'
  if (result.spawnError !== undefined) return 'error'
  if (result.isError) return 'error'
  if (result.exitCode !== null && result.exitCode !== 0) return 'error'
  return 'ok'
}

/** Final text: `result.result`, else the accumulated assistant text blocks. */
function finalText(result: LoomExecResult, maxChars: number): string {
  const fromResult = result.resultText?.trim()
  if (fromResult !== undefined && fromResult !== '') return truncate(fromResult, maxChars)
  const collected: string[] = []
  for (const event of result.events) collected.push(...assistantText(event))
  const text = collected.join('\n').trim()
  if (text !== '') return truncate(text, maxChars)
  return truncate(result.errorsText ?? '', maxChars)
}

function assistantText(event: LoomStreamEvent): string[] {
  if (event.type !== 'assistant') return []
  const message = event['message']
  if (typeof message !== 'object' || message === null) return []
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as { type?: unknown; text?: unknown }
    if (record.type === 'text' && typeof record.text === 'string' && record.text.trim() !== '') out.push(record.text)
  }
  return out
}

function truncate(text: string, maxChars: number): string {
  const points = [...text]
  if (points.length <= maxChars) return text
  return `${points.slice(0, maxChars).join('')}\n\n… (truncated at ${maxChars} characters; full transcript on disk)`
}

function errorSummary(result: LoomExecResult, text: string, timeoutMs: number): string {
  if (result.spawnError !== undefined) return result.spawnError
  if (result.timedOut) return `turn timed out after ${timeoutMs}ms`
  if (result.aborted) return 'turn aborted by interrupt'
  const stderr = result.stderrTail.trim().split('\n').slice(-6).join('\n')
  const detail = result.errorsText ?? (text !== '' ? text : stderr)
  return detail.slice(0, 2_000)
}

async function notifySessionLost(
  baseRoot: string,
  stateRoot: string,
  request: LoomTurnRequest,
  previousSessionId: string,
  nextSessionId: string,
  reason?: string,
): Promise<void> {
  const because = reason ?? 'the previous session no longer exists in the Loom CLI'
  const text = `Loom session lost for member "${request.member.name}" (previous session ${previousSessionId}): `
    + `${because}, so a new session ${nextSessionId} was created for this member. `
    + 'Earlier Loom-side conversation is gone; re-send any context the member needs.'
  await appendMailbox(baseRoot, request.team.id, CAPTAIN_KEY, createMessage(request.member.name, CAPTAIN_KEY, text))
  // Keep a copy next to the member files so the notice survives a captain that
  // never reads its mailbox this session.
  await appendLoomTurnMarker(stateRoot, request.member.name, {
    type: 'agent_teams/session_lost', at: Date.now(), previousSessionId, nextSessionId,
  }).catch(() => undefined)
}
