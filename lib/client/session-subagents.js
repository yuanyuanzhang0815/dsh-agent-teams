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
/** Most children one hover card lists before it reports the remainder. */
export const SIDEBAR_SUBAGENT_LIMIT = 4;
/**
 * Resolve the display title of one catalog child.
 *
 * The listed Session row owns the durable title; the catalog label is the
 * creation-time fallback for rows the list has not materialized yet.
 * @param list - session-list snapshot.
 * @param entry - one catalog entry.
 * @returns the most specific title available.
 */
function childTitle(list, entry) {
    const row = list.byId[entry.id];
    return row?.displayTitle ?? row?.title ?? entry.label ?? entry.name ?? entry.id;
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
export function sidebarSubagentListing(list, parentId, limit = SIDEBAR_SUBAGENT_LIMIT) {
    const entries = list.projectionsBySession[parentId]?.values?.subagentCatalog ?? [];
    const local = entries.filter(entry => entry.mode !== 'external');
    const rows = [];
    let running = 0;
    for (const entry of local) {
        const row = list.byId[entry.id];
        const childRunning = row?.running === true;
        if (childRunning)
            running += 1;
        if (rows.length < limit) {
            rows.push({
                id: entry.id,
                title: childTitle(list, entry),
                running: childRunning,
                mode: entry.mode,
                // Open only children the list still knows about and has not archived;
                // opening an absent or archived child would drop the reader onto an
                // empty home view and look like the conversation vanished.
                available: row !== undefined && row.archived !== true,
            });
        }
    }
    return { total: local.length, running, rows, omitted: local.length - rows.length };
}
