/**
 * Team-board bridge for Loom members.
 *
 * A Loom session runs in its own process and cannot reach the plugin's
 * in-process team state, so the board is exposed in two hops:
 *
 * 1. `scripts/loom-mcp-bridge.mjs` is a zero-dependency stdio MCP server that
 *    Loom launches through `--mcp-config`. It forwards `tools/call` to this
 *    module's loopback HTTP endpoint.
 * 2. This module authenticates the per-member token, resolves the member's DSH
 *    bridge session to its live agent and hands the call to the host tool
 *    implementations, so identity checks, attempt ids and locks stay exactly
 *    the ones the DSH tools use.
 *
 * Tokens are short-lived and per member: only their SHA-256 hash is written to
 * disk (mode 0600), never the token itself, and nothing here logs the secret.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTeamByParticipant } from "../state.js";
import { markBoardBridgeExec } from "./bridge-exec.js";
/** Tool names the MCP bridge exposes, in design order. */
export const BOARD_TOOL_NAMES = [
    'claim_task',
    'update_task',
    'send_message',
    'status',
];
/** Source DSH tool behind each MCP tool name. */
const AGENT_TEAMS_TOOL = {
    claim_task: 'agent_teams_claim_task',
    update_task: 'agent_teams_update_task',
    send_message: 'agent_teams_send_message',
    status: 'agent_teams_status',
};
/** Default token lifetime; a token only has to outlive one Loom turn. */
export const DEFAULT_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
/** Live server for this plugin instance, if one was installed. */
let current;
/** The installed board server, or undefined when the board is not exposed. */
export function activeBoardServer() {
    return current;
}
/** Install the loopback board endpoint for this plugin instance. */
export async function installBoardServer(options) {
    const tokens = new Map();
    const ttlDefault = options.defaultTtlMs ?? DEFAULT_TOKEN_TTL_MS;
    const handler = async (request, response) => {
        if (request.method !== 'POST' || (request.url ?? '') !== '/rpc') {
            response.writeHead(404, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ ok: false, error: 'not found' }));
            return;
        }
        const body = await readBody(request);
        const reply = await dispatch(body).catch((error) => ({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
        }));
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(reply));
    };
    const dispatch = async (body) => {
        if (!isRecord(body))
            return { ok: false, error: 'the bridge request must be a JSON object' };
        const token = typeof body['token'] === 'string' ? body['token'] : '';
        const member = typeof body['member'] === 'string' ? body['member'] : '';
        const teamId = typeof body['team'] === 'string' ? body['team'] : '';
        const tool = typeof body['tool'] === 'string' ? body['tool'] : '';
        const args = isRecord(body['arguments']) ? body['arguments'] : {};
        if (token === '' || member === '' || teamId === '') {
            return { ok: false, error: 'the bridge request is missing its member identity or token' };
        }
        if (!isBoardTool(tool))
            return { ok: false, error: `unknown board tool "${tool}"` };
        if (args['member'] !== undefined || args['team_id'] !== undefined || args['from'] !== undefined) {
            return { ok: false, error: 'board tool arguments must not override the member or team identity' };
        }
        const record = tokens.get(hashToken(token));
        if (record === undefined)
            return { ok: false, error: 'unknown or expired board token; the member must start a new Loom turn' };
        if (!safeEqual(record.sha256, hashToken(token)))
            return { ok: false, error: 'unknown or expired board token' };
        if (record.member !== member || record.teamId !== teamId) {
            return { ok: false, error: `this board token does not belong to member "${member}" of team "${teamId}"` };
        }
        if (record.expiresAt <= Date.now())
            return { ok: false, error: `the board token for member "${member}" expired; the member must start a new Loom turn` };
        const caller = options.resolveAgent(record.bridgeSessionId);
        if (caller === undefined) {
            return { ok: false, error: `the bridge session ${record.bridgeSessionId} of member "${member}" is not live in this host process` };
        }
        if (caller.id !== record.bridgeSessionId) {
            return { ok: false, error: 'the resolved agent does not match the token bridge session' };
        }
        const result = await options.callTool(tool, caller, args, AbortSignal.timeout(10 * 60 * 1000));
        return { ok: true, result };
    };
    const server = createServer((request, response) => {
        void handler(request, response);
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const board = {
        url: `http://127.0.0.1:${port}/rpc`,
        async issueToken(input) {
            const token = randomBytes(32).toString('hex');
            const sha256 = hashToken(token);
            const expiresAt = Date.now() + (input.ttlMs ?? ttlDefault);
            const record = {
                member: input.member,
                bridgeSessionId: input.bridgeSessionId,
                teamId: input.teamId,
                teamDir: input.teamDir,
                sha256,
                issuedAt: Date.now(),
                expiresAt,
            };
            tokens.set(sha256, record);
            await persistTokenRecord(record);
            return { token, expiresAt };
        },
        async revokeMember(teamId, member) {
            for (const [hash, record] of tokens) {
                if (record.teamId === teamId && record.member === member)
                    tokens.delete(hash);
            }
        },
        async close() {
            await new Promise(resolve => {
                server.close(() => resolve());
            });
        },
    };
    current = board;
    return board;
}
/** Reset the module-level server (tests and plugin disposal). */
export function clearBoardServer() {
    current = undefined;
}
/** True when the name is one of the four board tools. */
function isBoardTool(value) {
    return BOARD_TOOL_NAMES.includes(value);
}
/** Map one MCP tool name to its DSH tool. */
export function boardAgentTeamsTool(name) {
    return AGENT_TEAMS_TOOL[name];
}
/** Hash a token the way it is stored on disk. */
function hashToken(token) {
    return createHash('sha256').update(token).digest('hex');
}
/** Constant-time comparison of two hex digests. */
function safeEqual(left, right) {
    const a = Buffer.from(left, 'utf8');
    const b = Buffer.from(right, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
}
/** Persist the hash (never the token) beside the member's Loom files. */
async function persistTokenRecord(record) {
    const dir = join(record.teamDir, 'loom', 'tokens');
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${record.member}.json`);
    const payload = JSON.stringify({
        member: record.member,
        bridgeSessionId: record.bridgeSessionId,
        teamId: record.teamId,
        sha256: record.sha256,
        issuedAt: record.issuedAt,
        expiresAt: record.expiresAt,
    }, null, 2);
    await writeFile(path, `${payload}\n`, { mode: 0o600 });
    await chmod(path, 0o600).catch(() => undefined);
}
/** Read a JSON request body with a hard size cap. */
async function readBody(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += buffer.length;
        if (size > MAX_BODY_BYTES)
            throw new Error('the bridge request body is too large');
        chunks.push(buffer);
    }
    if (size === 0)
        return undefined;
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    catch {
        throw new Error('the bridge request body is not valid JSON');
    }
}
/** Narrow an unknown value to a plain object. */
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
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
export async function callBoardToolFor(host, stateDir, tool, caller, args, signal) {
    const workspace = caller.session.header.cwd ?? process.cwd();
    const stateRoot = join(workspace, stateDir);
    const team = await findTeamByParticipant(stateRoot, caller.id);
    if (team === undefined) {
        throw new Error('the calling bridge session does not belong to a current team');
    }
    if (team.halted === true) {
        throw new Error(`team "${team.id}" is halted; the board stays closed until the captain resumes it`);
    }
    if (team.captainSessionId === caller.id) {
        throw new Error('the board bridge is for members; captains call the agent_teams_* tools directly');
    }
    const member = team.members.find(candidate => candidate.id === caller.id);
    if (member === undefined || member.status === 'removed') {
        throw new Error(`the calling session is not an active member of team "${team.id}"`);
    }
    const definition = host.tools.get(boardAgentTeamsTool(tool));
    if (definition === undefined) {
        throw new Error(`the AgentTeams tool for "${tool}" is not registered in this host`);
    }
    return await definition.execute(args, markBoardBridgeExec({ agent: caller, signal }));
}
/**
 * Write the `--mcp-config` file for one Loom turn.
 *
 * The file carries a live token in its `env` block, so it must never live in a
 * repository checkout: it is written under the system temp directory, readable
 * only by the current user, and removed when the turn ends.
 * @param input - endpoint, token and identity to embed.
 * @returns the config path to pass to `loom exec`.
 */
export async function writeLoomMcpConfig(input) {
    const dir = mcpConfigDir(input.teamId, input.root);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${sanitizeName(input.member)}-${sanitizeName(input.runId)}.json`);
    const config = {
        mcpServers: {
            'agent-teams': {
                command: process.execPath,
                args: [input.bridgeScript],
                env: {
                    AGENT_TEAMS_BOARD_URL: input.boardUrl,
                    AGENT_TEAMS_BOARD_TOKEN: input.token,
                    AGENT_TEAMS_TEAM: input.teamId,
                    AGENT_TEAMS_MEMBER: input.member,
                },
            },
        },
    };
    await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await chmod(path, 0o600).catch(() => undefined);
    return path;
}
/**
 * Directory that holds per-turn MCP configs for one team.
 * @param teamId - team id.
 * @param root - temp root override (tests).
 * @returns the directory path outside the workspace.
 */
export function mcpConfigDir(teamId, root) {
    return join(root ?? tmpdir(), 'agent-teams-mcp', sanitizeName(teamId));
}
/**
 * Remove one per-turn MCP config; failures are ignored because the token dies
 * with the in-memory record anyway.
 * @param path - config file written for the turn.
 */
export async function removeLoomMcpConfig(path) {
    await rm(path, { force: true }).catch(() => undefined);
}
/**
 * Keep temp paths readable while avoiding separators and traversal.
 * @param value - team, member or run id.
 * @returns a filesystem-safe fragment.
 */
function sanitizeName(value) {
    return value.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 96);
}
/**
 * Read a persisted token hash record (diagnostics and revocation on reload).
 * @param teamDir - the team directory.
 * @param member - member name.
 * @returns the stored record, or undefined when none exists.
 */
export async function readTokenRecord(teamDir, member) {
    try {
        const raw = await readFile(join(teamDir, 'loom', 'tokens', `${member}.json`), 'utf8');
        const parsed = JSON.parse(raw);
        return isRecord(parsed) ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
