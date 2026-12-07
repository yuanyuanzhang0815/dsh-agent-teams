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
import type { TeamMember, TeamState } from '../types.ts';
import { type LoomMemberRecord, type LoomPermissionMode } from './state.ts';
/** Plugin-wide Loom configuration resolved from the plugin config. */
export interface LoomRuntimeOptions {
    /** Configured state directory (relative to the workspace). */
    stateDir: string;
    /** Plugin-level default member backend. */
    memberBackend: 'dsh' | 'loom';
    /** `loom` executable path or PATH name. */
    executable: string;
    /** Optional Loom model hint (`--model`). */
    model?: string;
    /** `--permission-mode`; `bypassPermissions` by explicit product decision. */
    permissionMode: LoomPermissionMode;
    /** Wall-clock budget for one turn. */
    turnTimeoutMs: number;
    /** Result text cap; the full transcript stays on disk. */
    maxResultChars: number;
    /** Optional MCP config file injected with `--mcp-config --strict-mcp-config`. */
    mcpConfigPath?: string;
    /** Expose the team board to Loom through the MCP bridge (default true). */
    mcp?: boolean;
    /** Lifetime of the per-turn board token. */
    mcpTokenTtlMs?: number;
}
/** One delivered turn. */
export interface LoomTurnRequest {
    /** The Harness bridge child session id (`member.id`). */
    bridgeSessionId: string;
    team: TeamState;
    member: TeamMember;
    /** Workspace root the member works in (Loom keys sessions by cwd). */
    workspace: string;
    /** The user message forwarded by the bridge model, verbatim. */
    prompt: string;
    signal?: AbortSignal;
}
/** Structured turn result surfaced to the bridge model. */
export interface LoomTurnOutcome {
    runId: string;
    /** Final result text (truncated); never empty on success. */
    text: string;
    /** Loom session id used by this turn. */
    sessionId: string;
    /** True when this turn created the Loom session (`--session-id`). */
    created: boolean;
    /** True when the previous session was gone and a new one was created. */
    sessionLost: boolean;
    stopReason?: string;
    isError: boolean;
    transcriptPath: string;
    durationMs: number;
    eventCount: number;
}
/** Runtime surface installed once per plugin mount. */
export interface LoomRuntime {
    readonly options: LoomRuntimeOptions;
    /** Whether a member's team uses the Loom backend. */
    isLoomTeam(team: TeamState): boolean;
    /** Write (or refresh) the durable record for a spawned bridge session. */
    prepareMember(input: PrepareLoomMemberInput): Promise<LoomMemberRecord>;
    /** Run one forwarded message to completion. */
    runTurn(request: LoomTurnRequest): Promise<LoomTurnOutcome>;
    /** Abort the active turn of one bridge session; returns whether one existed. */
    interrupt(bridgeSessionId: string): boolean;
    /** Abort every active turn whose bridge id is listed. */
    interruptMany(bridgeSessionIds: readonly string[]): number;
    /** Kill process groups left behind by a crashed host and mark them interrupted. */
    sweepOrphans(workspace: string): Promise<number>;
    /** Stop every background activity (plugin unload). */
    dispose(): void;
}
/**
 * Default Loom permission mode for member turns.
 *
 * The user explicitly chose `bypassPermissions`: members run arbitrary commands
 * inside their own workspace without per-command approval. The team or plugin
 * configuration can override it, but the default must not drift silently.
 */
export declare const DEFAULT_LOOM_PERMISSION_MODE: LoomPermissionMode;
/** Inputs of {@link LoomRuntime.prepareMember}. */
export interface PrepareLoomMemberInput {
    team: TeamState;
    member: TeamMember;
    workspace: string;
    /** The spawned bridge child session id. */
    bridgeSessionId: string;
    /** Bridge model route, for diagnostics. */
    bridgeProvider?: string;
    bridgeModel?: string;
    /** Plugin execution guidance, forwarded into the Loom-side persona. */
    executionPrompt?: string;
}
/** The installed runtime, or undefined when the plugin did not mount one. */
export declare function activeLoomRuntime(): LoomRuntime | undefined;
/**
 * Whether one team runs its members through Loom.
 *
 * Resolution order is team explicit → plugin default. A team created before the
 * feature existed has no field and follows the plugin default, which is `dsh`
 * unless the operator opted in.
 * @param team - the durable team record.
 * @param fallback - plugin default when no runtime is installed.
 */
export declare function isLoomBackend(team: TeamState, fallback?: 'dsh' | 'loom'): boolean;
/**
 * Install the Loom runtime for one plugin mount.
 * @param options - resolved plugin configuration.
 * @param logger - plugin logger (warn/info surface).
 * @param cwd - process working directory, swept for orphaned turns.
 * @returns the runtime; the caller disposes it on unload.
 */
export declare function installLoomRuntime(options: LoomRuntimeOptions, logger: {
    warn(message: string): void;
    info?(message: string): void;
}, cwd: string): LoomRuntime;
/**
 * Merge team-level overrides over the plugin defaults.
 * @param base - plugin configuration.
 * @param team - the team whose `loom` block may override fields.
 */
export declare function resolveRuntimeOptions(base: LoomRuntimeOptions, team: TeamState): LoomRuntimeOptions;
/** Convenience for callers that only have a bridge session id. */
export declare function interruptLoomRun(bridgeSessionId: string): boolean;
/** Convenience for teardown paths that have a list of bridge session ids. */
export declare function interruptLoomRuns(bridgeSessionIds: readonly string[]): number;
/** Build argv for one turn (prompt last, so it stays a single positional arg). */
export declare function loomExecArgs(input: {
    create: boolean;
    sessionId: string;
    prompt: string;
    permissionMode: LoomPermissionMode;
    model?: string;
    mcpConfigPath?: string;
}): string[];
