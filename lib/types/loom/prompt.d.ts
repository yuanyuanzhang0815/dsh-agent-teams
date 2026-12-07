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
import type { TeamMember, TeamState } from '../types.ts';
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
export declare function loomBridgePersona(team: TeamState, member: TeamMember): string;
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
export declare function loomMemberPersona(team: TeamState, member: TeamMember, stateDir: string, executionPrompt?: string): string;
