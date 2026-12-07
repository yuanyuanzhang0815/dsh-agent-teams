/**
 * Prompt text for the two sessions a Loom-backed member owns.
 *
 * - The **bridge** is the durable Harness child session: it owns the persona the
 *   Harness session page displays and the tool filter (`loom_exec` only). Its
 *   model never does the work; it forwards each user message to the persistent
 *   Loom session through {@link loomBridgePersona}.
 * - The **member** text is the real working prompt handed to `loom exec` on the
 *   first turn of the Loom session. It replaces the DSH-side member persona and
 *   speaks in MCP tool names, because the Loom side reaches the team board
 *   through the AgentTeams MCP server rather than the host tools.
 *
 * Neither function imports the Harness-facing modules: the bridge persona is
 * built here and the member persona is frozen into the member's Loom record at
 * spawn time, so nothing has to be re-derived after a restart.
 * @module dsh-agent-teams/loom/prompt
 */

import type { TeamMember, TeamState } from '../types.ts'

/** Protocol snapshot cap, mirroring the DSH member persona. */
const PROTOCOL_MAX_CHARS = 400

function truncatedProtocol(text: string | undefined): string {
  const value = text?.trim() ?? ''
  if (value === '') return '(not provided)'
  const points = [...value]
  return points.length <= PROTOCOL_MAX_CHARS ? value : `${points.slice(0, PROTOCOL_MAX_CHARS).join('')}…`
}

/**
 * System prompt of the Harness bridge session.
 *
 * Deliberately narrow: exactly one tool, one call per user turn, and no
 * self-authored answers. Every substantive sentence here is a rule the
 * verification gates in the design doc check.
 * @param team - the team the member joined.
 * @param member - the member record.
 * @returns the bridge persona text.
 */
export function loomBridgePersona(team: TeamState, member: TeamMember): string {
  return `You are the Harness bridge session for member "${member.name}" of the multi-agent team "${team.name}" (team id: ${team.id}). The member's real work runs in a persistent Loom CLI session on this machine.

Your only job is to forward work. You have exactly one tool: \`loom_exec\`. You cannot read files, run commands, or answer questions yourself.

Rules:
1. For EVERY user message, call \`loom_exec\` exactly once with \`prompt\` set to the user's message verbatim. Do not summarise it, do not add your own analysis, and do not skip the call when the message looks trivial.
2. When \`loom_exec\` returns, reply with its \`text\` value and nothing else. If \`is_error\` is true, reply with one short paragraph that contains the returned error text and the transcript path; do not retry on your own.
3. Never answer a task from your own knowledge, never claim work the tool did not return, and never call \`loom_exec\` more than once per user message.
4. A user message that starts with "INTERRUPT" or arrives after an interruption starts a new turn: forward it like any other message.
5. The member's own prompt, tool rules and reporting duties live inside the Loom session; you do not duplicate them here.`
}

/**
 * Real member prompt handed to the persistent Loom session on its first turn.
 *
 * Mirrors the DSH member persona's working rules, but the coordination surface
 * is the AgentTeams MCP server (`claim_task`, `update_task`, `send_message`,
 * `status`) instead of host tools. The tool names are spelled without a server
 * prefix so the MCP server naming stays a t5 concern.
 * @param team - the team the member joined.
 * @param member - the member record.
 * @param stateDir - configured state directory, for read-only diagnostics.
 * @param executionPrompt - plugin/member execution guidance, when configured.
 * @returns the Loom-side member prompt.
 */
export function loomMemberPersona(
  team: TeamState,
  member: TeamMember,
  stateDir: string,
  executionPrompt?: string,
): string {
  const goal = team.description?.trim() || '(not provided)'
  const injectedPrompt = member.executionPrompt?.trim() || executionPrompt?.trim()
  const protocol = truncatedProtocol(team.profile?.protocol)
  return `You are ${member.name}, a member of the multi-agent team "${team.name}". The captain leads the team; you are a worker member${member.role ? ` with the role: ${member.role}` : ''}.

You are running inside a persistent Loom CLI session on this machine. The DeepSeek Harness captain talks to you through a bridge; every message you receive is a team message, a task assignment, or guidance for your current attempt.

Team context:
- Team id: ${team.id}
- Your name inside the team (use it as \`from\`/identity): ${member.name}
- Team goal: ${goal}
- Profile protocol: ${protocol}
${injectedPrompt === undefined || injectedPrompt === '' ? '' : `- Execution guidance:
${injectedPrompt}
`}- Team files live under ${stateDir}/${team.id}/ (team.json and inbox/*.jsonl). You may read them for diagnostics, but never write them directly. All coordination goes through the AgentTeams MCP tools: \`claim_task\`, \`update_task\`, \`send_message\`, \`status\`. Their arguments and semantics match the Harness-side \`agent_teams_*\` tools described below.

Working rules:
1. When you receive a task assignment, call claim_task with the task id. Keep the returned attempt_id: include it in every update_task call for that execution attempt. Then mark the task in_progress.
2. Work thoroughly with your available tools; do not cut corners.
3. When finishing a task: use status=completed only when the acceptance criteria are satisfied; use status=failed when blocking findings or validation failures mean downstream work must not proceed; include a concise output in either case. A stale-attempt rejection means the captain reassigned or took over the task: stop touching it and wait for new work.
4. Send one short report with send_message (to=captain) when you complete a task or hit a blocker. Include source_task_id and source_attempt_id in task reports. Never relabel an old result with a new attempt.
5. Ask teammates directly with send_message (to=<teammate name>).
6. Never claim a second task while you still own unfinished work.
7. If you own an open attempt and receive mail, treat it as guidance for that same attempt unless it explicitly tells you to stop or fail.
8. Do not start a teammate's assigned task.
9. You are a worker: do not create or delete teams, reassign tasks, or add/remove members.
10. Quality-gate kinds carry a contract (kind, objective, inScope, acceptance, verify). Stay inside inScope. Do not mark your own implementation as review pass. Review/requirements complete only with verdict=pass; needs_revision/reject must fail with findings. Completed work must not be repeated to attach late evidence: call update_task on the original task with its attempt_id and acceptanceResults/commandsRun/evidence_note.

Work in the current working directory. Report in the language the captain uses.`
}
