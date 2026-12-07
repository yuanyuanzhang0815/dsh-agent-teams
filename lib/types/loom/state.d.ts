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
/** Permission mode accepted by `loom exec --permission-mode`. */
export type LoomPermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions';
/** Last completed/spawned turn summary, for diagnostics and recovery. */
export interface LoomLastRun {
    runId: string;
    startedAt: number;
    endedAt?: number;
    status: 'running' | 'ok' | 'error' | 'interrupted' | 'timeout' | 'aborted';
    exitCode?: number | null;
    /** Wall-clock duration in milliseconds. */
    durationMs?: number;
    /** Short human-readable failure reason. */
    error?: string;
}
/** Durable mapping between one team member and its Loom session. */
export interface LoomMemberRecord {
    version: 1;
    teamId: string;
    /** Member name as it appears in `team.json`. */
    member: string;
    /** DSH bridge child session id (`member.id`) when the record was written. */
    bridgeSessionId: string;
    /** Loom session UUID, created once and reused by `--resume`. */
    loomSessionId: string;
    /** Workspace cwd the Loom session was created in. */
    cwd: string;
    /** Bridge model route (for status/diagnostics; the Loom route lives elsewhere). */
    bridgeProvider?: string;
    bridgeModel?: string;
    /** Loom model hint, when configured. */
    model?: string;
    permissionMode: LoomPermissionMode;
    createdAt: number;
    updatedAt: number;
    /** Number of successfully started turns; 0 means `--session-id` creation. */
    runs: number;
    /** Set when the previous Loom session disappeared and a new one was created. */
    sessionLost?: boolean;
    /**
     * The member persona sent as the prefix of the first Loom turn. Frozen at
     * creation so a later plugin config change cannot silently rewrite the
     * conversation's opening instructions.
     */
    memberPersona?: string;
    lastRun?: LoomLastRun;
}
/** Directory holding one team's Loom files. */
export declare function loomDir(stateRoot: string): string;
/** Path of one member's record file. */
export declare function loomRecordPath(stateRoot: string, member: string): string;
/** Path of one member's run lock. */
export declare function loomLockPath(stateRoot: string, member: string): string;
/** Path of one member's stream-json transcript. */
export declare function loomTranscriptPath(stateRoot: string, member: string): string;
/** Ensure the per-team Loom directory exists. */
export declare function ensureLoomDir(stateRoot: string): Promise<string>;
/**
 * Read one member record.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param member - member name.
 * @returns the record, or undefined when the member was never prepared.
 * @throws when the file exists but is not a valid record.
 */
export declare function readLoomRecord(stateRoot: string, member: string): Promise<LoomMemberRecord | undefined>;
/** Read one member record synchronously (spawn path). */
export declare function readLoomRecordSync(stateRoot: string, member: string): LoomMemberRecord | undefined;
/**
 * Atomically write one member record with 0600 permissions.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param record - record to persist.
 */
export declare function writeLoomRecord(stateRoot: string, record: LoomMemberRecord): Promise<void>;
/**
 * Append one stream-json line to the transcript with 0600 permissions.
 * Best effort: a transcript write failure must never fail the turn.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param member - member name.
 * @param line - raw stdout line.
 */
export declare function appendLoomTranscriptLine(stateRoot: string, member: string, line: string): Promise<void>;
/** Event shape appended for a turn boundary marker. */
export interface LoomTurnMarker {
    /** `turn` bookkeeping, or a one-off session-loss notice. */
    type: 'agent_teams/turn' | 'agent_teams/session_lost' | 'agent_teams/bridge_respawned';
    runId?: string;
    phase?: 'start' | 'end';
    at: number;
    status?: LoomLastRun['status'];
    [key: string]: unknown;
}
/**
 * Append a structured bookkeeping event (turn start/end) to the transcript.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param member - member name.
 * @param event - event payload.
 */
export declare function appendLoomTurnMarker(stateRoot: string, member: string, event: LoomTurnMarker): Promise<void>;
/** Held run lock. */
export interface LoomRunLock {
    path: string;
    /** Release is idempotent. */
    release: () => Promise<void>;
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
export declare function acquireLoomLock(stateRoot: string, member: string, meta: {
    bridgeSessionId: string;
    runId: string;
    timeoutMs: number;
}): Promise<LoomRunLock>;
/** Recovered stale lock with the pid that must be killed. */
export interface StaleLoomLock {
    member: string;
    pid: number;
    runId?: string;
    startedAt?: number;
}
/**
 * Scan one team's Loom locks and report the stale ones (crashed host).
 * @param stateRoot - resolved `.agent-teams` root.
 * @returns stale locks, oldest first; the caller kills the groups and clears them.
 */
export declare function findStaleLoomLocks(stateRoot: string): Promise<StaleLoomLock[]>;
