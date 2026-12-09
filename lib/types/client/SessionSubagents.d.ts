/**
 * Sidebar Session-row decorations for AgentTeams subagent children.
 *
 * The native Session list deliberately keeps subagent Sessions out of its rows,
 * so a captain or member row offers no trace of the workers it spawned. These
 * occupants read the row's own projection (already present in the list
 * snapshot) and add the two ambient surfaces the host exposes:
 *
 * - a leading count chip whenever the Session has local child Sessions;
 * - a hover-card section that names up to four children and opens one.
 *
 * They never bind or retain a Session: the chip is display-only, and the card
 * only materializes while the host mounts it.
 * @module dsh-agent-teams/client/SessionSubagents
 */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { type SidebarSubagentListState } from './session-subagents.ts';
/** Read-only snapshot source the host list service already implements. */
export interface SidebarSubagentListSource {
    getSnapshot(): SidebarSubagentListState;
    subscribe(listener: () => void): () => void;
}
/**
 * Runtime the occupants read. Inline Session-row slots do not deliver an
 * `inject` face to their occupants (the framework renders inline list seats
 * with their owner props only), so the plugin binds the shared list and the
 * member navigation once in `apply` instead of threading them through props.
 */
export interface SessionSubagentRuntime {
    readonly list: SidebarSubagentListSource;
    /** Open one child transcript as a member does. */
    readonly openChild: (parentId: SessionId, childId: SessionId) => void;
}
/**
 * Bind the long-lived runtime both row occupants read.
 * @param runtime - the host session list and the owner's member navigation.
 */
export declare function bindSessionSubagentRuntime(runtime: SessionSubagentRuntime): void;
/** Full props of the leading chip. */
export type SessionSubagentBadgeProps = PropsRuntime<'sidebar.session.row.leading'> & PropsLocale<'agentTeams'>;
/** Full props of the hover-card section. */
export type SessionSubagentHoverProps = PropsRuntime<'sidebar.session.row.hover'> & PropsLocale<'agentTeams'>;
/**
 * Render the row's child count beside its title glyph.
 * @param props.sessionId - Session this row shows.
 * @param props.list - session-list snapshot source.
 * @param props.t - AgentTeams locale seat.
 * @returns a small chip, or nothing for a childless Session.
 */
export declare function SessionSubagentBadge({ sessionId, t }: SessionSubagentBadgeProps): import("react").JSX.Element | null;
/**
 * Render the child list inside the row's hover card.
 * @param props.sessionId - Session this row shows.
 * @param props.list - session-list snapshot source.
 * @param props.openChild - owner navigation into one child transcript.
 * @param props.t - AgentTeams locale seat.
 * @returns up to four child rows plus an omission line.
 */
export declare function SessionSubagentHover({ sessionId, t }: SessionSubagentHoverProps): import("react").JSX.Element | null;
