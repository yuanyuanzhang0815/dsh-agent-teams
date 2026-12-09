/**
 * Read-side view of one Session's direct subagent catalog for the sidebar row
 * decorations.
 *
 * The sidebar list already carries every listed Session's projection
 * (`projectionsBySession[parentId].values.subagentCatalog`), so the decorations
 * need no extra Host call: they read that snapshot, which the host refreshes
 * with the list. Only local child Sessions are exposed — external children
 * have no transcript to open.
 * @module dsh-agent-teams/client/session-subagents
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types';
/** Most children one hover card lists before it reports the remainder. */
export declare const SIDEBAR_SUBAGENT_LIMIT = 4;
/** Minimal structural face of the session-list snapshot the decorations read. */
export interface SidebarSubagentListState {
    readonly byId: Readonly<Record<string, SidebarSubagentSessionRow | undefined>>;
    readonly projectionsBySession: Readonly<Record<string, SidebarSubagentProjection | undefined>>;
}
/** The subset of one listed Session row that names its child. */
export interface SidebarSubagentSessionRow {
    readonly id?: string;
    readonly title?: string;
    readonly displayTitle?: string;
    readonly running?: boolean;
    /** Listed before its first prompt; opening it shows the empty home view. */
    readonly blank?: boolean;
    /** Archived rows have no transcript to open. */
    readonly archived?: boolean;
}
/** One parent's projection slice; absent until the host loads it. */
export interface SidebarSubagentProjection {
    readonly values?: {
        readonly subagentCatalog?: readonly SidebarSubagentCatalogEntry[];
    };
}
/** One direct-child discovery row materialized from parent facts. */
export interface SidebarSubagentCatalogEntry {
    readonly id: string;
    readonly mode?: 'one-shot' | 'continuable' | 'external' | 'unknown';
    readonly label?: string;
    readonly name?: string;
}
/** One child prepared for display and navigation. */
export interface SidebarSubagentRow {
    readonly id: SessionId;
    readonly title: string;
    readonly running: boolean;
    readonly mode: SidebarSubagentCatalogEntry['mode'];
    /** Whether the hover card may open this child's transcript. */
    readonly available: boolean;
}
/** Children of one parent, sliced for the hover card. */
export interface SidebarSubagentListing {
    /** Local children with a durable session row (external children excluded). */
    readonly total: number;
    /** Local children currently running. */
    readonly running: number;
    /** The first {@link SIDEBAR_SUBAGENT_LIMIT} children, in catalog order. */
    readonly rows: readonly SidebarSubagentRow[];
    /** Children the hover card does not show. */
    readonly omitted: number;
}
/**
 * Read one Session's direct local children.
 *
 * External children are dropped: they execute without a local child Session,
 * so offering them here would lead nowhere. Order follows the catalog
 * (creation order), and the returned listing is always bounded for the card.
 * @param list - session-list snapshot.
 * @param parentId - the row's Session.
 * @param limit - most rows the card shows.
 * @returns totals plus the bounded rows.
 */
export declare function sidebarSubagentListing(list: SidebarSubagentListState, parentId: SessionId, limit?: number): SidebarSubagentListing;
