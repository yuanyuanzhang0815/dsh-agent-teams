/**
 * Independent data plane for the global AgentTeams console.
 *
 * The console reads the same host route as the conversation surfaces, but it
 * deliberately owns its snapshot, ETags, and polling timer. It never writes the
 * shared activity-monitor snapshot used by the floating panel and right tab.
 * @module dsh-agent-teams/client/team-console-state
 */
/** Live route aggregated across every workspace (no `session` scope). */
export const CONSOLE_LIVE_URL = '/plugins/dsh-agent-teams/state?summary=1';
/** Archived route aggregated across every workspace (no `session` scope). */
export const CONSOLE_ARCHIVE_URL = '/plugins/dsh-agent-teams/state?archived=1';
/** Cadence while any non-archived team exists. */
export const CONSOLE_ACTIVE_POLL_MS = 1000;
/** Cadence for a pure-history or empty console. */
export const CONSOLE_IDLE_POLL_MS = 5000;
/** Slow background cadence for cross-workspace archive rescans. */
export const CONSOLE_ARCHIVE_POLL_MS = 30_000;
/** Browser key for the last workspace filter and team selection. */
export const CONSOLE_SELECTION_STORAGE_KEY = 'agent-teams:console:selection';
/** Collapse-store key of one team root row. */
export function consoleTreeTeamKey(row) {
    return `team:${row.key}`;
}
/** Collapse-store key of one member/helper row (and its helper subtree). */
export function consoleTreeMemberKey(row, sessionId) {
    return `member:${row.key}:${sessionId}`;
}
function sessionParent(session) {
    return session.parentId ?? session.parentSessionId;
}
function sessionTitle(session) {
    const display = session.displayTitle?.trim();
    if (display !== undefined && display !== '')
        return display;
    const title = session.title?.trim();
    if (title !== undefined && title !== '')
        return title;
    return session.id;
}
function normalizeCwd(cwd) {
    const trimmed = cwd.replace(/\/+$/, '');
    return trimmed === '' ? '/' : trimmed;
}
/**
 * Working directory shared by the team, in trust order: the captain session's
 * cwd, then the first roster member session's cwd. `undefined` means no session
 * row carries a cwd (evicted rows); ghost helpers are then rejected because the
 * workspace display name is a renameable title, not proof of ownership.
 */
function resolveTeamCwd(row, sessions) {
    const byId = new Map();
    for (const session of sessions)
        byId.set(session.id, session);
    const captain = byId.get(row.team.captainSessionId);
    if (captain?.cwd !== undefined && captain.cwd !== '')
        return normalizeCwd(captain.cwd);
    for (const member of row.team.members) {
        const session = byId.get(member.id);
        if (session?.cwd !== undefined && session.cwd !== '')
            return normalizeCwd(session.cwd);
    }
    return undefined;
}
/**
 * Project raw session-list rows into the minimal console shape. Every field the
 * tree builder needs must be copied explicitly: the host session row carries
 * `cwd`, and dropping it here silently disables the cwd attribution gate.
 */
export function toConsoleSessionSummaries(sessions) {
    return [...sessions].map(session => ({
        id: session.id,
        ...session.parentId === undefined ? {} : { parentId: session.parentId },
        ...session.parentSessionId === undefined ? {} : { parentSessionId: session.parentSessionId },
        ...session.title === undefined ? {} : { title: session.title },
        ...session.displayTitle === undefined ? {} : { displayTitle: session.displayTitle },
        ...session.running === undefined ? {} : { running: session.running },
        ...session.origin === undefined ? {} : { origin: session.origin },
        ...session.cwd === undefined ? {} : { cwd: session.cwd },
        ...session.updatedAt === undefined ? {} : { updatedAt: session.updatedAt },
        ...session.blank === undefined ? {} : { blank: session.blank },
    }));
}
/** Ghost/cycle helpers older than the team are leftovers of a previous team. */
const HELPERS_CREATED_AFTER_SKEW_MS = 60_000;
/**
 * Sessions that belong to one team: rows whose lineage reaches the captain or
 * a roster member, direct children of either (the parent row itself may have
 * been evicted), and subagent rows whose parent row is gone ("ghost parent").
 * Ghost rows cannot be attributed by lineage, so they are kept and later
 * promoted to the captain layer instead of being silently dropped.
 *
 * Cross-workspace protection: the session list is global, so a subagent from
 * another cwd must never be adopted as a helper. Lineage wins first: a session
 * whose parent chain reaches the captain or a roster member is authoritative
 * and needs no cwd (host catalog rows often omit it). Only unresolved
 * ghost/cycle helpers are gated by cwd, must have been updated at or after team
 * creation, and a shared `claimed` set keeps one ghost from entering several
 * trees.
 */
export function collectTeamSessions(row, sessions, claimed) {
    const captainId = row.team.captainSessionId;
    const byId = new Map();
    for (const session of sessions)
        byId.set(session.id, session);
    const memberIds = new Set(row.team.members.map(member => member.id).filter(id => id !== ''));
    const teamCwd = resolveTeamCwd(row, sessions);
    const inTeamCwd = (session) => {
        // No known team cwd: refuse to guess from the workspace title. A ghost
        // without a cwd cannot prove ownership either, so it stays out.
        if (teamCwd === undefined)
            return false;
        if (session.cwd === undefined || session.cwd === '')
            return false;
        return normalizeCwd(session.cwd) === teamCwd;
    };
    const createdAt = row.team.createdAt ?? 0;
    const included = new Set();
    for (const session of sessions) {
        if (session.id === captainId)
            continue;
        if (memberIds.has(session.id)) {
            included.add(session.id);
            continue;
        }
        let current = session;
        const walked = new Set([session.id]);
        let belongs = false;
        let unresolved = false;
        while (true) {
            const parentId = sessionParent(current);
            if (parentId === undefined || parentId === '')
                break;
            // A roster member (or the captain) is authoritative even when its own
            // session row is missing from the list.
            if (parentId === captainId || memberIds.has(parentId)) {
                belongs = true;
                break;
            }
            const parent = byId.get(parentId);
            if (parent === undefined) {
                // Ghost parent: the lineage is broken, but the helper is still here.
                unresolved = true;
                break;
            }
            if (walked.has(parent.id)) {
                // Cycle: keep both ends and let the tree builder fail soft.
                unresolved = true;
                break;
            }
            walked.add(parent.id);
            current = parent;
        }
        if (belongs) {
            included.add(session.id);
            continue;
        }
        if (!unresolved || session.origin !== 'subagent')
            continue;
        // Ghost rows have no lineage proof, so they must at least share the team
        // cwd. A helper from a previous team in the same cwd also has an updatedAt
        // before this team existed; keep only fresh ghosts.
        if (!inTeamCwd(session))
            continue;
        if (session.updatedAt === undefined
            || session.updatedAt < createdAt - HELPERS_CREATED_AFTER_SKEW_MS)
            continue;
        if (claimed?.has(session.id) === true)
            continue;
        claimed?.add(session.id);
        included.add(session.id);
    }
    return sessions.filter(session => session.id !== captainId && included.has(session.id));
}
function memberNodeStatus(row, member) {
    if (member.activity === 'working')
        return 'running';
    if (row.historic || row.team.halted === true)
        return 'completed';
    const assigned = row.team.tasks.filter(task => task.assignee === member.name);
    if (assigned.length > 0 && assigned.every(task => task.state === 'completed' || task.status === 'completed')) {
        return 'completed';
    }
    return 'waiting';
}
function captainNodeStatus(row) {
    if (row.historic || row.team.halted === true)
        return 'completed';
    return row.team.phase === 'running' ? 'running' : 'waiting';
}
/**
 * Build one team's layered tree: captain → member → helper. Membership comes
 * from the team snapshot, helpers from the real session parent links. Nodes
 * whose parent cannot be resolved (missing row, cycle, orphan retained
 * subagent) are promoted to the captain row instead of being dropped.
 */
export function buildConsoleTree(row, sessions) {
    const captainId = row.team.captainSessionId;
    const memberIds = new Set(row.team.members.map(member => member.id).filter(id => id !== ''));
    const childrenOf = new Map();
    for (const session of sessions) {
        const parentId = sessionParent(session);
        if (parentId === undefined || parentId === '' || parentId === session.id)
            continue;
        const bucket = childrenOf.get(parentId);
        if (bucket !== undefined)
            bucket.push(session);
        else
            childrenOf.set(parentId, [session]);
    }
    const visited = new Set([captainId]);
    for (const id of memberIds)
        visited.add(id);
    const helperNode = (session, depth) => {
        visited.add(session.id);
        const children = (childrenOf.get(session.id) ?? [])
            .filter(child => !visited.has(child.id))
            .map(child => helperNode(child, depth + 1));
        return {
            sessionId: session.id,
            parentSessionId: sessionParent(session) ?? null,
            kind: 'helper',
            depth,
            name: sessionTitle(session),
            role: '',
            status: session.running === true ? 'running' : 'completed',
            task: '',
            progress: '',
            openable: session.blank !== true,
            disabledReason: session.blank === true ? 'blank' : null,
            children,
        };
    };
    const attachedHelpers = (parentId) => (childrenOf.get(parentId) ?? [])
        .filter(child => !visited.has(child.id))
        .map(child => helperNode(child, 2));
    const members = row.team.members.map(member => {
        const children = member.id === '' ? [] : attachedHelpers(member.id);
        return {
            sessionId: member.id,
            parentSessionId: captainId,
            kind: 'member',
            depth: 1,
            name: member.name !== '' ? member.name : member.role !== '' ? member.role : member.id,
            role: member.role,
            status: memberNodeStatus(row, member),
            task: member.currentTask,
            progress: member.total > 0 ? `${member.done}/${member.total}` : '',
            openable: member.id !== '',
            disabledReason: member.id === '' ? 'archived' : null,
            children,
        };
    });
    // A live subagent directly under the captain that the snapshot has not
    // projected as a member yet still belongs in the tree.
    const sessionMembers = [];
    for (const session of sessions) {
        if (session.id === captainId || visited.has(session.id) || sessionParent(session) !== captainId)
            continue;
        visited.add(session.id);
        const children = attachedHelpers(session.id);
        sessionMembers.push({
            sessionId: session.id,
            parentSessionId: captainId,
            kind: 'member',
            depth: 1,
            name: sessionTitle(session),
            role: '',
            status: session.running === true ? 'running' : 'completed',
            task: '',
            progress: '',
            openable: session.blank !== true,
            disabledReason: session.blank === true ? 'blank' : null,
            children,
        });
    }
    // Unresolved leftovers are promoted to the captain row (never dropped).
    const orphans = [];
    for (const session of sessions) {
        if (visited.has(session.id) || session.id === captainId)
            continue;
        orphans.push(helperNode(session, 1));
    }
    const children = [...members, ...sessionMembers, ...orphans];
    const countHelpers = (nodes) => nodes.reduce((total, node) => total + (node.kind === 'helper' ? 1 : 0) + countHelpers(node.children), 0);
    const captain = {
        sessionId: captainId,
        parentSessionId: null,
        kind: 'captain',
        depth: 0,
        name: row.team.name,
        role: '',
        status: captainNodeStatus(row),
        task: '',
        progress: '',
        openable: true,
        disabledReason: null,
        children,
    };
    return {
        row,
        captain,
        memberCount: members.length + sessionMembers.length,
        helperCount: countHelpers(children),
    };
}
/**
 * Build every visible tree with one shared claim set, in display order. A
 * ghost/cycle helper cannot prove which team it belongs to, so the first team
 * that accepts it owns it; later teams must not duplicate the same row.
 */
export function buildConsoleTrees(rows, sessions) {
    const claimed = new Set();
    return rows.map(row => buildConsoleTree(row, collectTeamSessions(row, sessions, claimed)));
}
/**
 * Console identity key. The workspace and captain session are required: a
 * `teamId` alone is not unique across workspaces or session generations.
 * @param team - durable team row.
 * @returns JSON tuple stable in storage and in DOM data attributes.
 */
export function teamRecordKey(team) {
    return JSON.stringify([team.workspace, team.captainSessionId, team.teamId]);
}
/** Build live-first rows, dropping a duplicate archive row for the same key. */
export function buildConsoleRows(live, archived) {
    const rows = [];
    const seen = new Set();
    const append = (teams, historic) => {
        for (const team of teams) {
            const key = teamRecordKey(team);
            if (seen.has(key))
                continue;
            seen.add(key);
            rows.push({ key, team, historic });
        }
    };
    append(live, false);
    append(archived, true);
    return rows;
}
function workspaceNames(rows) {
    return [...new Set(rows.map((row) => row.team.workspace))].sort((a, b) => a.localeCompare(b));
}
function visibleRows(rows, filter) {
    return filter === null ? rows : rows.filter((row) => row.team.workspace === filter);
}
/** Keep the preferred team when it is visible; otherwise select the first row. */
function effectiveSelection(rows, filter, preferredKey) {
    const visible = visibleRows(rows, filter);
    if (preferredKey !== null && visible.some((row) => row.key === preferredKey))
        return preferredKey;
    return visible[0]?.key ?? null;
}
function browserStorage() {
    try {
        return typeof localStorage === 'undefined' ? undefined : localStorage;
    }
    catch {
        return undefined;
    }
}
function readStoredSelection(storage, key) {
    if (storage === undefined)
        return { workspace: null, teamKey: null };
    try {
        const raw = storage.getItem(key);
        if (raw === null || raw === '')
            return { workspace: null, teamKey: null };
        const parsed = JSON.parse(raw);
        return {
            workspace: typeof parsed?.workspace === 'string' ? parsed.workspace : null,
            teamKey: typeof parsed?.teamKey === 'string' ? parsed.teamKey : null,
        };
    }
    catch {
        return { workspace: null, teamKey: null };
    }
}
function sameSnapshot(left, right) {
    return left.status === right.status
        && left.live === right.live
        && left.archivedTeams === right.archivedTeams
        && left.rows === right.rows
        && left.workspaces === right.workspaces
        && left.workspaceFilter === right.workspaceFilter
        && left.selectedKey === right.selectedKey
        && left.updatedAt === right.updatedAt
        && left.error === right.error;
}
/**
 * Create the console store. Persistence is injectable so tests can verify the
 * reload contract without touching a browser origin.
 * @param options - storage override, storage key, and clock for tests.
 * @returns independent console state.
 */
export function createTeamConsoleState(options = {}) {
    const storage = options.storage === undefined ? browserStorage() : options.storage ?? undefined;
    const storageKey = options.storageKey ?? CONSOLE_SELECTION_STORAGE_KEY;
    const now = options.now ?? (() => Date.now());
    const stored = readStoredSelection(storage, storageKey);
    let preferredKey = stored.teamKey;
    let snapshot = {
        status: 'loading',
        live: [],
        archivedTeams: [],
        rows: [],
        workspaces: [],
        workspaceFilter: stored.workspace,
        selectedKey: null,
        updatedAt: null,
        error: null,
    };
    const listeners = new Set();
    const commit = (patch) => {
        const live = patch.live ?? snapshot.live;
        const archivedTeams = patch.archivedTeams ?? snapshot.archivedTeams;
        const rows = patch.rows ?? (live === snapshot.live && archivedTeams === snapshot.archivedTeams
            ? snapshot.rows
            : buildConsoleRows(live, archivedTeams));
        const workspaceFilter = patch.workspaceFilter === undefined ? snapshot.workspaceFilter : patch.workspaceFilter;
        const selectedKey = patch.selectedKey === undefined
            ? effectiveSelection(rows, workspaceFilter, preferredKey)
            : patch.selectedKey;
        const next = {
            status: patch.status ?? snapshot.status,
            live,
            archivedTeams,
            rows,
            workspaces: patch.workspaces ?? (rows === snapshot.rows ? snapshot.workspaces : workspaceNames(rows)),
            workspaceFilter,
            selectedKey,
            updatedAt: patch.updatedAt === undefined ? snapshot.updatedAt : patch.updatedAt,
            error: patch.error === undefined ? snapshot.error : patch.error,
        };
        if (sameSnapshot(snapshot, next))
            return;
        snapshot = next;
        for (const listener of listeners)
            listener();
    };
    const persist = () => {
        if (storage === undefined)
            return;
        try {
            storage.setItem(storageKey, JSON.stringify({
                workspace: snapshot.workspaceFilter,
                teamKey: preferredKey,
            }));
        }
        catch {
            // Selection persistence is best-effort; a restricted origin must not break the console.
        }
    };
    return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        begin() {
            if (snapshot.updatedAt !== null)
                return;
            commit({ status: 'loading', error: null });
        },
        status(value) {
            if (value === 'ready')
                commit({ status: 'ready', error: null });
            else
                commit({ status: 'error', error: snapshot.error ?? 'unavailable' });
        },
        apply(update) {
            if (update.live === undefined && update.archived === undefined)
                return;
            commit({
                live: update.live ?? snapshot.live,
                archivedTeams: update.archived ?? snapshot.archivedTeams,
                status: 'ready',
                error: null,
                updatedAt: now(),
            });
        },
        setWorkspaceFilter(workspace) {
            if (snapshot.workspaceFilter === workspace)
                return;
            commit({ workspaceFilter: workspace });
            persist();
        },
        selectTeam(key) {
            preferredKey = key;
            commit({});
            persist();
        },
        getRows(field) {
            return field === 'live' ? snapshot.live : snapshot.archivedTeams;
        },
    };
}
function isAbort(error) {
    return error?.name === 'AbortError';
}
function liveKeySet(teams) {
    return new Set(teams.map((team) => teamRecordKey(team)));
}
function sameKeySet(left, right) {
    if (left.size !== right.size)
        return false;
    for (const key of left) {
        if (!right.has(key))
            return false;
    }
    return true;
}
function readConsoleTeams(response) {
    if (!response.ok)
        throw new Error('Team console unavailable');
    return response.json().then((body) => {
        const teams = body?.teams;
        if (!Array.isArray(teams) || teams.some((team) => (typeof team?.teamId !== 'string' || typeof team?.captainSessionId !== 'string'))) {
            throw new Error('Invalid team console response');
        }
        return teams.map((team) => ({
            ...team,
            workspace: typeof team.workspace === 'string' ? team.workspace : '',
        }));
    });
}
/**
 * Start the console's independent polling loop.
 *
 * Live rows drive a 1s cadence; a pure archive or empty console falls back to
 * 5s. Full-disk archive scans run on mount, manual refresh, live team set
 * changes, error recovery, external store replacement, or a slow background
 * cadence (>= 30s) rather than every 1s live tick. Both routes use ETags, and
 * a stopped controller discards late responses.
 * @param runtime - injectable browser primitives.
 * @returns controller for the mount's lifetime.
 */
export function startConsolePolling(runtime = {}) {
    const fetchState = runtime.fetchState ?? ((url, init) => fetch(url, init));
    const schedule = runtime.schedule ?? ((callback, intervalMs) => setInterval(callback, intervalMs));
    const cancel = runtime.cancel ?? ((timer) => { clearInterval(timer); });
    const publish = runtime.publish ?? (() => { });
    const getRows = runtime.getRows;
    const activePollMs = runtime.activePollMs ?? CONSOLE_ACTIVE_POLL_MS;
    const idlePollMs = runtime.idlePollMs ?? CONSOLE_IDLE_POLL_MS;
    const archivePollMs = runtime.archivePollMs ?? CONSOLE_ARCHIVE_POLL_MS;
    const now = runtime.now ?? (() => Date.now());
    let cancelled = false;
    let inFlight = false;
    let generation = 0;
    let controller;
    let timer;
    let publishedLive;
    let publishedArchive;
    let previousLiveKeys;
    let lastArchiveSyncAt = null;
    let liveHadError = false;
    let archiveHadError = false;
    const stillPublished = (field, rows) => getRows === undefined || getRows(field) === rows?.teams;
    const fetchRows = async (url, tag, signal) => {
        const response = await fetchState(url, {
            cache: 'no-store',
            signal,
            ...tag === undefined ? {} : { headers: { 'if-none-match': tag } },
        });
        if (response.status === 304)
            return { notModified: true };
        const teams = await readConsoleTeams(response);
        return { notModified: false, teams, tag: response.headers?.get('etag') ?? undefined };
    };
    const reschedule = () => {
        if (cancelled)
            return;
        if (timer !== undefined)
            cancel(timer);
        const hasLive = (publishedLive?.teams.length ?? 0) > 0;
        timer = schedule(() => { void tick(); }, hasLive ? activePollMs : idlePollMs);
    };
    const tick = async (forceArchive = false) => {
        if (inFlight || cancelled)
            return;
        inFlight = true;
        const current = ++generation;
        const request = new AbortController();
        controller = request;
        const liveTag = stillPublished('live', publishedLive) ? publishedLive?.tag : undefined;
        const archiveReplaced = publishedArchive !== undefined && !stillPublished('archived', publishedArchive);
        const archiveTag = archiveReplaced ? undefined : publishedArchive?.tag;
        const archiveDueNow = forceArchive
            || lastArchiveSyncAt === null
            || archiveReplaced
            || archiveHadError
            || now() - lastArchiveSyncAt >= archivePollMs;
        try {
            const livePromise = fetchRows(CONSOLE_LIVE_URL, liveTag, request.signal);
            let liveResult;
            let archiveResult;
            if (archiveDueNow) {
                ;
                [liveResult, archiveResult] = await Promise.allSettled([
                    livePromise,
                    fetchRows(CONSOLE_ARCHIVE_URL, archiveTag, request.signal),
                ]);
            }
            else {
                ;
                [liveResult] = await Promise.allSettled([livePromise]);
            }
            if (cancelled || current !== generation)
                return;
            let failed = false;
            let liveSetChanged = false;
            let recoveredFromLiveError = false;
            if (liveResult.status === 'fulfilled') {
                recoveredFromLiveError = liveHadError;
                liveHadError = false;
                if (!liveResult.value.notModified) {
                    publishedLive = { teams: liveResult.value.teams, tag: liveResult.value.tag };
                    publish({ live: liveResult.value.teams });
                    const nextLiveKeys = liveKeySet(liveResult.value.teams);
                    if (previousLiveKeys !== undefined && !sameKeySet(previousLiveKeys, nextLiveKeys)) {
                        liveSetChanged = true;
                    }
                    previousLiveKeys = nextLiveKeys;
                }
            }
            else if (!isAbort(liveResult.reason)) {
                failed = true;
                liveHadError = true;
            }
            if (archiveResult === undefined && (liveSetChanged || (recoveredFromLiveError && archiveHadError))) {
                ;
                [archiveResult] = await Promise.allSettled([
                    fetchRows(CONSOLE_ARCHIVE_URL, archiveTag, request.signal),
                ]);
                if (cancelled || current !== generation)
                    return;
            }
            if (archiveResult !== undefined) {
                if (archiveResult.status === 'fulfilled') {
                    lastArchiveSyncAt = now();
                    archiveHadError = false;
                    if (!archiveResult.value.notModified) {
                        publishedArchive = { teams: archiveResult.value.teams, tag: archiveResult.value.tag };
                        publish({ archived: archiveResult.value.teams });
                    }
                }
                else if (!isAbort(archiveResult.reason)) {
                    failed = true;
                    archiveHadError = true;
                }
            }
            runtime.onStatus?.((failed || archiveHadError) ? 'error' : 'ready');
        }
        catch (error) {
            if (!cancelled && !isAbort(error))
                runtime.onStatus?.('error');
        }
        finally {
            inFlight = false;
            if (!cancelled)
                reschedule();
        }
    };
    timer = schedule(() => { void tick(); }, activePollMs);
    const firstTick = tick(true);
    return {
        firstTick,
        requestNow: () => tick(true),
        stop() {
            if (cancelled)
                return;
            cancelled = true;
            controller?.abort();
            cancel(timer);
            timer = undefined;
        },
    };
}
