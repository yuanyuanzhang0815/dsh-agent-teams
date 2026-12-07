/**
 * The `loom_exec` tool: the bridge member's only tool.
 *
 * A Loom-backed member keeps a continuable Harness subagent ("bridge") whose
 * model has no other capability than forwarding the message. The actual work
 * happens in the member's persistent Loom session, which this tool drives.
 * @module dsh-agent-teams/loom/tool
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { join } from 'node:path';
import { findTeamByParticipant, readTeam, withTeamLock, writeTeam } from "../state.js";
import { activeLoomRuntime, isLoomBackend } from "./backend.js";
/** Team state directory for one workspace. */
function stateRootOf(workspace, stateDir) {
    return join(workspace, stateDir);
}
/**
 * Register `loom_exec` globally.
 *
 * It is registered regardless of the plugin default, because a single team may
 * opt into Loom while the plugin default stays `dsh`; every other caller gets a
 * clear refusal. Bridge members see it because their tool filter allows it and
 * nothing else.
 * @param ctx - plugin context.
 * @param options - resolved plugin options.
 * @returns a disposer that unregisters the tool.
 */
export function registerLoomExecTool(ctx, options) {
    return ctx.tools.register(defineTool({
        name: 'loom_exec',
        description: 'Send one message to the Loom session that backs this team member and return its reply. Use it exactly once per user message and answer with the returned text. This tool exists only for Loom-backed members.',
        parameters: {
            prompt: {
                type: 'string',
                required: true,
                description: 'The user message to forward to the Loom session, verbatim and complete (task assignment, feedback, or a direct reply).',
            },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    run_id: { type: 'string', required: true },
                    text: { type: 'string', required: true },
                    session_id: { type: 'string', required: true },
                    created: { type: 'boolean', required: true },
                    session_lost: { type: 'boolean', required: true },
                    is_error: { type: 'boolean', required: true },
                    stop_reason: { type: 'string', required: true },
                    transcript_path: { type: 'string', required: true },
                    duration_ms: { type: 'number', required: true },
                    event_count: { type: 'number', required: true },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: `${value.is_error ? 'Loom turn failed' : 'Loom turn finished'} (session ${value.session_id}${value.session_lost ? ', recreated' : ''}, ${Math.round(value.duration_ms / 100) / 10}s, ${value.event_count} events).`
                        + (value.transcript_path === '' ? '' : `\nRaw transcript: ${value.transcript_path}`)
                        + `\n\n${value.text}`,
                }],
        },
        async execute(args, exec) {
            const runtime = activeLoomRuntime();
            if (runtime === undefined)
                throw new Error('agent-teams: the Loom runtime is not installed in this plugin mount');
            const bridge = callerAgent(exec);
            const workspace = bridge.session.header.cwd ?? process.cwd();
            const stateRoot = stateRootOf(workspace, options.stateDir);
            const team = await findTeamByParticipant(stateRoot, bridge.id);
            if (team === undefined)
                throw new Error('loom_exec is only available to Loom-backed members');
            const member = team.members.find(candidate => candidate.id === bridge.id && candidate.status !== 'removed');
            if (member === undefined || !isLoomBackend(team, options.memberBackend)) {
                throw new Error('loom_exec is only available to Loom-backed members');
            }
            if (team.halted === true) {
                throw new Error(`agent-teams: team "${team.id}" is halted; loom_exec is disabled until the captain resumes the team`);
            }
            const outcome = await runtime.runTurn({
                bridgeSessionId: bridge.id,
                team,
                member,
                workspace,
                prompt: args.prompt,
                signal: exec.signal,
            });
            await mirrorLoomSession(stateRoot, team.id, bridge.id, outcome.sessionId, ctx).catch(() => undefined);
            return {
                run_id: outcome.runId,
                text: outcome.text,
                session_id: outcome.sessionId,
                created: outcome.created,
                session_lost: outcome.sessionLost,
                is_error: outcome.isError,
                stop_reason: outcome.stopReason ?? '',
                transcript_path: outcome.transcriptPath,
                duration_ms: outcome.durationMs,
                event_count: outcome.eventCount,
            };
        },
    }));
}
/**
 * Keep the team record's mirror of the Loom session id current.
 *
 * The authoritative record is the member file; team state carries the id so the
 * console and the captain can see which Loom session is in use. The lock key
 * matches the one `src/tools.ts` uses for the same team directory.
 */
async function mirrorLoomSession(stateRoot, teamId, bridgeSessionId, sessionId, ctx) {
    await withTeamLock(`team:${stateRoot}:${teamId}`, async () => {
        const team = await readTeam(stateRoot, teamId);
        const member = team?.members.find(candidate => candidate.id === bridgeSessionId);
        if (team === undefined || member === undefined)
            return;
        if (member.loomSessionId === sessionId)
            return;
        member.loomSessionId = sessionId;
        await writeTeam(stateRoot, team);
        ctx.logger.info(`agent-teams: member "${member.name}" runs on Loom session ${sessionId}`);
    });
}
/** The calling agent, which must have a live session. */
function callerAgent(exec) {
    if (exec.agent === undefined)
        throw new Error('loom_exec requires a calling agent session');
    return exec.agent;
}
