/**
 * One `loom exec` turn: detached process-group launch, tolerant stream-json
 * parsing, timeout/abort cancellation and a bounded result envelope.
 *
 * The Loom member backend runs the real member work in the local `loom` CLI
 * instead of a nested Harness session. This module owns only the process
 * boundary; session bookkeeping lives in {@link ./state.ts} and routing in
 * {@link ./backend.ts}.
 *
 * Cancellation contract (see docs/loom-members-ade-spike.md): the CLI wrapper
 * forwards SIGTERM to its child tree, so a cancelled turn kills the whole
 * process group and escalates to SIGKILL when SIGTERM does not settle. The
 * process is spawned `detached` so it owns its own group even when the Harness
 * itself is a child of a terminal multiplexer.
 * @module dsh-agent-teams/loom/process
 */
/** Grace period between SIGTERM and SIGKILL for one cancelled turn. */
export declare const LOOM_KILL_GRACE_MS = 5000;
/** One parsed stdout line. Non-object lines (bare text, empty) are dropped. */
export interface LoomStreamEvent {
    type: string;
    [key: string]: unknown;
}
/** Outcome of one `loom exec` invocation. */
export interface LoomExecResult {
    /** Process exit code, or null when the process was killed by a signal. */
    exitCode: number | null;
    exitSignal: NodeJS.Signals | null;
    /** Tail of stderr (wrapper log + binary progress). */
    stderrTail: string;
    /** Parsed stream-json events, in arrival order. */
    events: LoomStreamEvent[];
    /** `result.result` when the CLI emitted a final result event. */
    resultText: string | undefined;
    /** `result.stop_reason` when present. */
    stopReason: string | undefined;
    /** `result.is_error`, false when no result event arrived. */
    isError: boolean;
    /** Joined `result.errors[]` entries (the CLI puts actionable failures there). */
    errorsText: string | undefined;
    /** Session id reported by the CLI (authoritative over our requested id). */
    sessionId: string | undefined;
    timedOut: boolean;
    aborted: boolean;
    /** Set when the executable could not be spawned at all. */
    spawnError: string | undefined;
}
/** Inputs for one turn. */
export interface LoomExecOptions {
    /** Executable path or PATH name (`loom`, or a team override). */
    executable: string;
    /** Full argv after the executable, prompt included. */
    args: readonly string[];
    /** Working directory: the team workspace (Loom keys sessions by cwd). */
    cwd: string;
    /** Extra environment entries on top of the inherited environment. */
    env?: Readonly<Record<string, string>>;
    /** Wall-clock budget for the turn. */
    timeoutMs: number;
    /** Caller cancellation (Harness interrupt). */
    signal?: AbortSignal;
    /** Called for every raw stdout line, before parsing (transcript sink). */
    onLine?: (line: string) => void;
    /** Called for every parsed object event. */
    onEvent?: (event: LoomStreamEvent) => void;
}
/**
 * Run one `loom exec` turn to completion.
 * @param options - executable, argv, cancellation and sinks.
 * @returns the structured turn outcome; never throws for a failed CLI run.
 */
export declare function runLoomExec(options: LoomExecOptions): Promise<LoomExecResult>;
/** True when the CLI reported that the requested session id does not exist. */
export declare function isUnknownSession(result: LoomExecResult): boolean;
/** True when the CLI rejected `--session-id` because it already exists. */
export declare function isSessionAlreadyInUse(result: LoomExecResult): boolean;
/** Kill every process group recorded by a stale lock (restart recovery). */
export declare function killProcessGroup(pid: number): boolean;
/** True when a pid is still alive (used for stale lock detection). */
export declare function isPidAlive(pid: number): boolean;
