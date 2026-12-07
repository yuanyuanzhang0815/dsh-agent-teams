import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
/** Tool names the MCP bridge exposes, in design order. */
export declare const BOARD_TOOL_NAMES: readonly ["claim_task", "update_task", "send_message", "status"];
/** One of the four board tools. */
export type BoardToolName = typeof BOARD_TOOL_NAMES[number];
/** Default token lifetime; a token only has to outlive one Loom turn. */
export declare const DEFAULT_TOKEN_TTL_MS: number;
/** Public handle handed to the runtime and the HTTP layer. */
export interface BoardServer {
    /** Loopback RPC URL the MCP bridge posts to. */
    readonly url: string;
    /**
     * Issue a fresh short-lived token for one member.
     * @param input - member identity and optional lifetime.
     * @returns the plaintext token (never logged or persisted).
     */
    issueToken(input: {
        teamId: string;
        member: string;
        bridgeSessionId: string;
        teamDir: string;
        ttlMs?: number;
    }): Promise<{
        token: string;
        expiresAt: number;
    }>;
    /** Revoke every token of one member (member removed / halted). */
    revokeMember(teamId: string, member: string): Promise<void>;
    /** Stop the HTTP listener. */
    close(): Promise<void>;
}
/** Authority callbacks the plugin supplies. */
export interface BoardServerOptions {
    /** Resolve the live DSH agent that owns a bridge session id. */
    resolveAgent(bridgeSessionId: string): Agent | undefined;
    /** Run one source tool on behalf of the authenticated member. */
    callTool(tool: BoardToolName, caller: Agent, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
    /** Warn sink; the server never passes tokens to it. */
    logger?: {
        warn(message: string): void;
    };
    /** Default token lifetime. */
    defaultTtlMs?: number;
}
/** The installed board server, or undefined when the board is not exposed. */
export declare function activeBoardServer(): BoardServer | undefined;
/** Install the loopback board endpoint for this plugin instance. */
export declare function installBoardServer(options: BoardServerOptions): Promise<BoardServer>;
/** Reset the module-level server (tests and plugin disposal). */
export declare function clearBoardServer(): void;
/** Map one MCP tool name to its DSH tool. */
export declare function boardAgentTeamsTool(name: BoardToolName): string;
/** Minimal host surface needed to execute a registered board tool. */
export interface BoardToolHost {
    tools: {
        get(name: string): {
            execute(args: Record<string, unknown>, exec: ToolRunContext): Promise<unknown>;
        } | undefined;
    };
}
/**
 * Run one board tool on behalf of an authenticated Loom member.
 *
 * The token check already proved which member is calling; this layer proves the
 * member still exists in the team the host can see, refuses captain-only work,
 * and then executes the registered tool body unchanged, so attempt ids, status
 * transitions and locks behave exactly as they do for DSH members.
 * @param host - tool registry of the running plugin.
 * @param stateDir - configured state directory (relative to the caller workspace).
 * @param tool - board tool name.
 * @param caller - live bridge agent that owns the member session.
 * @param args - tool arguments forwarded from MCP (identity fields already rejected).
 * @param signal - abort signal tied to the bridge request.
 * @returns the tool result.
 */
export declare function callBoardToolFor(host: BoardToolHost, stateDir: string, tool: BoardToolName, caller: Agent, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
/**
 * Write the `--mcp-config` file for one Loom turn.
 *
 * The file carries a live token in its `env` block, so it must never live in a
 * repository checkout: it is written under the system temp directory, readable
 * only by the current user, and removed when the turn ends.
 * @param input - endpoint, token and identity to embed.
 * @returns the config path to pass to `loom exec`.
 */
export declare function writeLoomMcpConfig(input: {
    member: string;
    boardUrl: string;
    token: string;
    teamId: string;
    bridgeScript: string;
    runId: string;
    root?: string;
}): Promise<string>;
/**
 * Directory that holds per-turn MCP configs for one team.
 * @param teamId - team id.
 * @param root - temp root override (tests).
 * @returns the directory path outside the workspace.
 */
export declare function mcpConfigDir(teamId: string, root?: string): string;
/**
 * Remove one per-turn MCP config; failures are ignored because the token dies
 * with the in-memory record anyway.
 * @param path - config file written for the turn.
 */
export declare function removeLoomMcpConfig(path: string): Promise<void>;
/**
 * Read a persisted token hash record (diagnostics and revocation on reload).
 * @param teamDir - the team directory.
 * @param member - member name.
 * @returns the stored record, or undefined when none exists.
 */
export declare function readTokenRecord(teamDir: string, member: string): Promise<Record<string, unknown> | undefined>;
