/**
 * Independent data plane for the global AgentTeams console.
 *
 * The console reads the same host route as the conversation surfaces, but it
 * deliberately owns its snapshot, ETags, and polling timer. It never writes the
 * shared activity-monitor snapshot used by the floating panel and right tab.
 * @module dsh-agent-teams/client/team-console-state
 */

import type { ActivityTeam } from './activity-monitor.ts'

/** Live route aggregated across every workspace (no `session` scope). */
export const CONSOLE_LIVE_URL = '/plugins/dsh-agent-teams/state?summary=1'
/** Archived route aggregated across every workspace (no `session` scope). */
export const CONSOLE_ARCHIVE_URL = '/plugins/dsh-agent-teams/state?archived=1'
/** Cadence while any non-archived team exists. */
export const CONSOLE_ACTIVE_POLL_MS = 1000
/** Cadence for a pure-history or empty console. */
export const CONSOLE_IDLE_POLL_MS = 5000
/** Slow background cadence for cross-workspace archive rescans. */
export const CONSOLE_ARCHIVE_POLL_MS = 30_000
/** Browser key for the last workspace filter and team selection. */
export const CONSOLE_SELECTION_STORAGE_KEY = 'agent-teams:console:selection'

export type ConsoleConnectionStatus = 'loading' | 'ready' | 'error'

/** One team row addressed by workspace + captain session + team id. */
export interface ConsoleTeamRow {
  /** Stable key; the same team id in two workspaces must not collide. */
  readonly key: string
  readonly team: ActivityTeam
  /** True for archive rows; these render with `TeamSection historic`. */
  readonly historic: boolean
}

/** Snapshot exposed to the console UI through React's external-store shape. */
export interface TeamConsoleSnapshot {
  readonly status: ConsoleConnectionStatus
  readonly live: readonly ActivityTeam[]
  readonly archivedTeams: readonly ActivityTeam[]
  readonly rows: readonly ConsoleTeamRow[]
  readonly workspaces: readonly string[]
  /** Null means all workspaces. */
  readonly workspaceFilter: string | null
  /** Effective selection inside the current filter, or null. */
  readonly selectedKey: string | null
  /** Null until the first successful response. */
  readonly updatedAt: number | null
  /** Last failure marker; the last successful rows remain visible. */
  readonly error: string | null
}

/**
 * Minimal session-list row needed to rebuild the console tree. It mirrors the
 * public `SessionListState.byId` entry (`SessionSummary`), whose parent field
 * is `parentId`; the manager-level `SessionListEntry.parentSessionId` spelling
 * is accepted as a fallback so either shape can feed the builder.
 */
export interface ConsoleSessionSummary {
  readonly id: string
  /** Public `SessionSummary` parent field. */
  readonly parentId?: string
  /** `SessionListEntry` spelling, accepted as a tuple-level fallback. */
  readonly parentSessionId?: string
  readonly title?: string
  readonly displayTitle?: string
  readonly running?: boolean
  readonly origin?: 'subagent'
  /** Working directory of the session; helpers must share the team's cwd. */
  readonly cwd?: string
  readonly updatedAt?: number
  /** A blank subagent has no persisted transcript and cannot be opened. */
  readonly blank?: boolean
}

/** Narrow view of `ctx.sessions.list` used to rebuild the console tree. */
export interface ConsoleSessionStore {
  getSnapshot(): { readonly byId: Readonly<Record<string, ConsoleSessionSummary>> }
  subscribe(listener: () => void): () => void
}

export type ConsoleNodeKind = 'captain' | 'member' | 'helper'
export type ConsoleNodeStatus = 'running' | 'waiting' | 'completed'

/** One row of the layered console tree. */
export interface ConsoleSessionNode {
  readonly sessionId: string
  readonly parentSessionId: string | null
  readonly kind: ConsoleNodeKind
  /** 0 = captain (team root), 1 = member, 2+ = helper nesting. */
  readonly depth: number
  readonly name: string
  readonly role: string
  readonly status: ConsoleNodeStatus
  /** Member current task or helper title. */
  readonly task: string
  /** Compact progress (`done/total`) or an empty string. */
  readonly progress: string
  readonly openable: boolean
  readonly disabledReason: 'blank' | 'archived' | null
  readonly children: readonly ConsoleSessionNode[]
}

/** One team's captain → member → helper tree. */
export interface ConsoleTeamTree {
  readonly row: ConsoleTeamRow
  readonly captain: ConsoleSessionNode
  readonly memberCount: number
  readonly helperCount: number
}

/** Collapse-store key of one team root row. */
export function consoleTreeTeamKey(row: ConsoleTeamRow): string {
  return `team:${row.key}`
}

/** Collapse-store key of one member/helper row (and its helper subtree). */
export function consoleTreeMemberKey(row: ConsoleTeamRow, sessionId: string): string {
  return `member:${row.key}:${sessionId}`
}

function sessionParent(session: ConsoleSessionSummary): string | undefined {
  return session.parentId ?? session.parentSessionId
}

function sessionTitle(session: ConsoleSessionSummary): string {
  const display = session.displayTitle?.trim()
  if (display !== undefined && display !== '') return display
  const title = session.title?.trim()
  if (title !== undefined && title !== '') return title
  return session.id
}

function normalizeCwd(cwd: string): string {
  const trimmed = cwd.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

/**
 * Working directory shared by the team, in trust order: the captain session's
 * cwd, then the first roster member session's cwd. `undefined` means no session
 * row carries a cwd (evicted rows); ghost helpers are then rejected because the
 * workspace display name is a renameable title, not proof of ownership.
 */
function resolveTeamCwd(
  row: ConsoleTeamRow,
  sessions: readonly ConsoleSessionSummary[],
): string | undefined {
  const byId = new Map<string, ConsoleSessionSummary>()
  for (const session of sessions) byId.set(session.id, session)
  const captain = byId.get(row.team.captainSessionId)
  if (captain?.cwd !== undefined && captain.cwd !== '') return normalizeCwd(captain.cwd)
  for (const member of row.team.members) {
    const session = byId.get(member.id)
    if (session?.cwd !== undefined && session.cwd !== '') return normalizeCwd(session.cwd)
  }
  return undefined
}

/**
 * Project raw session-list rows into the minimal console shape. Every field the
 * tree builder needs must be copied explicitly: the host session row carries
 * `cwd`, and dropping it here silently disables the cwd attribution gate.
 */
export function toConsoleSessionSummaries(
  sessions: Iterable<ConsoleSessionSummary>,
): readonly ConsoleSessionSummary[] {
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
  }))
}

/** Ghost/cycle helpers older than the team are leftovers of a previous team. */
const HELPERS_CREATED_AFTER_SKEW_MS = 60_000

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
export function collectTeamSessions(
  row: ConsoleTeamRow,
  sessions: readonly ConsoleSessionSummary[],
  claimed?: Set<string>,
): readonly ConsoleSessionSummary[] {
  const captainId = row.team.captainSessionId
  const byId = new Map<string, ConsoleSessionSummary>()
  for (const session of sessions) byId.set(session.id, session)
  const memberIds = new Set(row.team.members.map(member => member.id).filter(id => id !== ''))
  const teamCwd = resolveTeamCwd(row, sessions)
  const inTeamCwd = (session: ConsoleSessionSummary): boolean => {
    // No known team cwd: refuse to guess from the workspace title. A ghost
    // without a cwd cannot prove ownership either, so it stays out.
    if (teamCwd === undefined) return false
    if (session.cwd === undefined || session.cwd === '') return false
    return normalizeCwd(session.cwd) === teamCwd
  }
  const createdAt = row.team.createdAt ?? 0
  const included = new Set<string>()
  for (const session of sessions) {
    if (session.id === captainId) continue
    if (memberIds.has(session.id)) {
      included.add(session.id)
      continue
    }
    let current = session
    const walked = new Set<string>([session.id])
    let belongs = false
    let unresolved = false
    while (true) {
      const parentId = sessionParent(current)
      if (parentId === undefined || parentId === '') break
      // A roster member (or the captain) is authoritative even when its own
      // session row is missing from the list.
      if (parentId === captainId || memberIds.has(parentId)) {
        belongs = true
        break
      }
      const parent = byId.get(parentId)
      if (parent === undefined) {
        // Ghost parent: the lineage is broken, but the helper is still here.
        unresolved = true
        break
      }
      if (walked.has(parent.id)) {
        // Cycle: keep both ends and let the tree builder fail soft.
        unresolved = true
        break
      }
      walked.add(parent.id)
      current = parent
    }
    if (belongs) {
      included.add(session.id)
      continue
    }
    if (!unresolved || session.origin !== 'subagent') continue
    // Ghost rows have no lineage proof, so they must at least share the team
    // cwd. A helper from a previous team in the same cwd also has an updatedAt
    // before this team existed; keep only fresh ghosts.
    if (!inTeamCwd(session)) continue
    if (session.updatedAt === undefined
      || session.updatedAt < createdAt - HELPERS_CREATED_AFTER_SKEW_MS) continue
    if (claimed?.has(session.id) === true) continue
    claimed?.add(session.id)
    included.add(session.id)
  }
  return sessions.filter(session => session.id !== captainId && included.has(session.id))
}

function memberNodeStatus(row: ConsoleTeamRow, member: ActivityTeam['members'][number]): ConsoleNodeStatus {
  if (member.activity === 'working') return 'running'
  if (row.historic || row.team.halted === true) return 'completed'
  const assigned = row.team.tasks.filter(task => task.assignee === member.name)
  if (assigned.length > 0 && assigned.every(task => task.state === 'completed' || task.status === 'completed')) {
    return 'completed'
  }
  return 'waiting'
}

function captainNodeStatus(row: ConsoleTeamRow): ConsoleNodeStatus {
  if (row.historic || row.team.halted === true) return 'completed'
  return row.team.phase === 'running' ? 'running' : 'waiting'
}

/**
 * Build one team's layered tree: captain → member → helper. Membership comes
 * from the team snapshot, helpers from the real session parent links. Nodes
 * whose parent cannot be resolved (missing row, cycle, orphan retained
 * subagent) are promoted to the captain row instead of being dropped.
 */
export function buildConsoleTree(
  row: ConsoleTeamRow,
  sessions: readonly ConsoleSessionSummary[],
): ConsoleTeamTree {
  const captainId = row.team.captainSessionId
  const memberIds = new Set(row.team.members.map(member => member.id).filter(id => id !== ''))
  const childrenOf = new Map<string, ConsoleSessionSummary[]>()
  for (const session of sessions) {
    const parentId = sessionParent(session)
    if (parentId === undefined || parentId === '' || parentId === session.id) continue
    const bucket = childrenOf.get(parentId)
    if (bucket !== undefined) bucket.push(session)
    else childrenOf.set(parentId, [session])
  }

  const visited = new Set<string>([captainId])
  for (const id of memberIds) visited.add(id)

  const helperNode = (session: ConsoleSessionSummary, depth: number): ConsoleSessionNode => {
    visited.add(session.id)
    const children = (childrenOf.get(session.id) ?? [])
      .filter(child => !visited.has(child.id))
      .map(child => helperNode(child, depth + 1))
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
    }
  }

  const attachedHelpers = (parentId: string): readonly ConsoleSessionNode[] =>
    (childrenOf.get(parentId) ?? [])
      .filter(child => !visited.has(child.id))
      .map(child => helperNode(child, 2))

  const members: ConsoleSessionNode[] = row.team.members.map(member => {
    const children = member.id === '' ? [] : attachedHelpers(member.id)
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
    }
  })

  // A live subagent directly under the captain that the snapshot has not
  // projected as a member yet still belongs in the tree.
  const sessionMembers: ConsoleSessionNode[] = []
  for (const session of sessions) {
    if (session.id === captainId || visited.has(session.id) || sessionParent(session) !== captainId) continue
    visited.add(session.id)
    const children = attachedHelpers(session.id)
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
    })
  }

  // Unresolved leftovers are promoted to the captain row (never dropped).
  const orphans: ConsoleSessionNode[] = []
  for (const session of sessions) {
    if (visited.has(session.id) || session.id === captainId) continue
    orphans.push(helperNode(session, 1))
  }

  const children = [...members, ...sessionMembers, ...orphans]
  const countHelpers = (nodes: readonly ConsoleSessionNode[]): number =>
    nodes.reduce((total, node) => total + (node.kind === 'helper' ? 1 : 0) + countHelpers(node.children), 0)
  const captain: ConsoleSessionNode = {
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
  }
  return {
    row,
    captain,
    memberCount: members.length + sessionMembers.length,
    helperCount: countHelpers(children),
  }
}

/**
 * Build every visible tree with one shared claim set, in display order. A
 * ghost/cycle helper cannot prove which team it belongs to, so the first team
 * that accepts it owns it; later teams must not duplicate the same row.
 */
export function buildConsoleTrees(
  rows: readonly ConsoleTeamRow[],
  sessions: readonly ConsoleSessionSummary[],
): readonly ConsoleTeamTree[] {
  const claimed = new Set<string>()
  return rows.map(row => buildConsoleTree(row, collectTeamSessions(row, sessions, claimed)))
}

/** Partial response applied by the console poller. */
export interface ConsoleSnapshotUpdate {
  readonly live?: readonly ActivityTeam[]
  readonly archived?: readonly ActivityTeam[]
}

export interface ConsoleStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

interface StoredConsoleSelection {
  readonly workspace?: unknown
  readonly teamKey?: unknown
}

/**
 * Console identity key. The workspace and captain session are required: a
 * `teamId` alone is not unique across workspaces or session generations.
 * @param team - durable team row.
 * @returns JSON tuple stable in storage and in DOM data attributes.
 */
export function teamRecordKey(team: Pick<ActivityTeam, 'workspace' | 'captainSessionId' | 'teamId'>): string {
  return JSON.stringify([team.workspace, team.captainSessionId, team.teamId])
}

/** Build live-first rows, dropping a duplicate archive row for the same key. */
export function buildConsoleRows(
  live: readonly ActivityTeam[],
  archived: readonly ActivityTeam[],
): readonly ConsoleTeamRow[] {
  const rows: ConsoleTeamRow[] = []
  const seen = new Set<string>()
  const append = (teams: readonly ActivityTeam[], historic: boolean): void => {
    for (const team of teams) {
      const key = teamRecordKey(team)
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({ key, team, historic })
    }
  }
  append(live, false)
  append(archived, true)
  return rows
}

function workspaceNames(rows: readonly ConsoleTeamRow[]): readonly string[] {
  return [...new Set(rows.map((row) => row.team.workspace))].sort((a, b) => a.localeCompare(b))
}

function visibleRows(rows: readonly ConsoleTeamRow[], filter: string | null): readonly ConsoleTeamRow[] {
  return filter === null ? rows : rows.filter((row) => row.team.workspace === filter)
}

/** Keep the preferred team when it is visible; otherwise select the first row. */
function effectiveSelection(
  rows: readonly ConsoleTeamRow[],
  filter: string | null,
  preferredKey: string | null,
): string | null {
  const visible = visibleRows(rows, filter)
  if (preferredKey !== null && visible.some((row) => row.key === preferredKey)) return preferredKey
  return visible[0]?.key ?? null
}

function browserStorage(): ConsoleStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

function readStoredSelection(storage: ConsoleStorage | undefined, key: string): {
  readonly workspace: string | null
  readonly teamKey: string | null
} {
  if (storage === undefined) return { workspace: null, teamKey: null }
  try {
    const raw = storage.getItem(key)
    if (raw === null || raw === '') return { workspace: null, teamKey: null }
    const parsed = JSON.parse(raw) as StoredConsoleSelection | null
    return {
      workspace: typeof parsed?.workspace === 'string' ? parsed.workspace : null,
      teamKey: typeof parsed?.teamKey === 'string' ? parsed.teamKey : null,
    }
  } catch {
    return { workspace: null, teamKey: null }
  }
}

function sameSnapshot(left: TeamConsoleSnapshot, right: TeamConsoleSnapshot): boolean {
  return left.status === right.status
    && left.live === right.live
    && left.archivedTeams === right.archivedTeams
    && left.rows === right.rows
    && left.workspaces === right.workspaces
    && left.workspaceFilter === right.workspaceFilter
    && left.selectedKey === right.selectedKey
    && left.updatedAt === right.updatedAt
    && left.error === right.error
}

/** Console-owned selection and connection state. */
export interface TeamConsoleState {
  getSnapshot(): TeamConsoleSnapshot
  subscribe(listener: () => void): () => void
  /** Mark the first load without hiding an existing snapshot. */
  begin(): void
  /** Record poller health; failures never clear the last rows. */
  status(value: Exclude<ConsoleConnectionStatus, 'loading'>): void
  /** Apply live/archive rows and mark the snapshot ready. */
  apply(update: ConsoleSnapshotUpdate): void
  setWorkspaceFilter(workspace: string | null): void
  selectTeam(key: string | null): void
  /** Rows owned by one route, for ETag validation. */
  getRows(field: 'live' | 'archived'): readonly ActivityTeam[] | undefined
}

/**
 * Create the console store. Persistence is injectable so tests can verify the
 * reload contract without touching a browser origin.
 * @param options - storage override, storage key, and clock for tests.
 * @returns independent console state.
 */
export function createTeamConsoleState(options: {
  readonly storage?: ConsoleStorage | null
  readonly storageKey?: string
  readonly now?: () => number
} = {}): TeamConsoleState {
  const storage = options.storage === undefined ? browserStorage() : options.storage ?? undefined
  const storageKey = options.storageKey ?? CONSOLE_SELECTION_STORAGE_KEY
  const now = options.now ?? (() => Date.now())
  const stored = readStoredSelection(storage, storageKey)
  let preferredKey = stored.teamKey
  let snapshot: TeamConsoleSnapshot = {
    status: 'loading',
    live: [],
    archivedTeams: [],
    rows: [],
    workspaces: [],
    workspaceFilter: stored.workspace,
    selectedKey: null,
    updatedAt: null,
    error: null,
  }
  const listeners = new Set<() => void>()

  const commit = (patch: Partial<TeamConsoleSnapshot>): void => {
    const live = patch.live ?? snapshot.live
    const archivedTeams = patch.archivedTeams ?? snapshot.archivedTeams
    const rows = patch.rows ?? (
      live === snapshot.live && archivedTeams === snapshot.archivedTeams
        ? snapshot.rows
        : buildConsoleRows(live, archivedTeams)
    )
    const workspaceFilter = patch.workspaceFilter === undefined ? snapshot.workspaceFilter : patch.workspaceFilter
    const selectedKey = patch.selectedKey === undefined
      ? effectiveSelection(rows, workspaceFilter, preferredKey)
      : patch.selectedKey
    const next: TeamConsoleSnapshot = {
      status: patch.status ?? snapshot.status,
      live,
      archivedTeams,
      rows,
      workspaces: patch.workspaces ?? (rows === snapshot.rows ? snapshot.workspaces : workspaceNames(rows)),
      workspaceFilter,
      selectedKey,
      updatedAt: patch.updatedAt === undefined ? snapshot.updatedAt : patch.updatedAt,
      error: patch.error === undefined ? snapshot.error : patch.error,
    }
    if (sameSnapshot(snapshot, next)) return
    snapshot = next
    for (const listener of listeners) listener()
  }

  const persist = (): void => {
    if (storage === undefined) return
    try {
      storage.setItem(storageKey, JSON.stringify({
        workspace: snapshot.workspaceFilter,
        teamKey: preferredKey,
      }))
    } catch {
      // Selection persistence is best-effort; a restricted origin must not break the console.
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    begin() {
      if (snapshot.updatedAt !== null) return
      commit({ status: 'loading', error: null })
    },
    status(value) {
      if (value === 'ready') commit({ status: 'ready', error: null })
      else commit({ status: 'error', error: snapshot.error ?? 'unavailable' })
    },
    apply(update) {
      if (update.live === undefined && update.archived === undefined) return
      commit({
        live: update.live ?? snapshot.live,
        archivedTeams: update.archived ?? snapshot.archivedTeams,
        status: 'ready',
        error: null,
        updatedAt: now(),
      })
    },
    setWorkspaceFilter(workspace) {
      if (snapshot.workspaceFilter === workspace) return
      commit({ workspaceFilter: workspace })
      persist()
    },
    selectTeam(key) {
      preferredKey = key
      commit({})
      persist()
    },
    getRows(field) {
      return field === 'live' ? snapshot.live : snapshot.archivedTeams
    },
  }
}

export type TeamConsoleStore = ReturnType<typeof createTeamConsoleState>

/** Injectable browser primitives used by the console poller and its tests. */
export interface ConsolePollingRuntime {
  readonly fetchState?: (
    url: string,
    init: {
      readonly cache: 'no-store'
      readonly signal: AbortSignal
      readonly headers?: Readonly<Record<string, string>>
    },
  ) => Promise<ConsoleFetchResponse>
  readonly schedule?: (callback: () => void, intervalMs: number) => unknown
  readonly cancel?: (timer: unknown) => void
  readonly onStatus?: (status: Exclude<ConsoleConnectionStatus, 'loading'>) => void
  readonly publish?: (update: ConsoleSnapshotUpdate) => void
  /** Read back the console rows so a tag is only sent for the displayed body. */
  readonly getRows?: (field: 'live' | 'archived') => readonly ActivityTeam[] | undefined
  readonly activePollMs?: number
  readonly idlePollMs?: number
  readonly archivePollMs?: number
  readonly now?: () => number
}

interface ConsoleFetchResponse {
  readonly ok: boolean
  readonly status?: number
  readonly headers?: { get(name: string): string | null }
  json(): Promise<unknown>
}

interface PublishedConsoleRows {
  readonly teams: readonly ActivityTeam[]
  readonly tag: string | undefined
}

type FetchOutcome =
  | { readonly notModified: true }
  | { readonly notModified: false; readonly teams: readonly ActivityTeam[]; readonly tag: string | undefined }

function isAbort(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'AbortError'
}

function liveKeySet(teams: readonly ActivityTeam[]): ReadonlySet<string> {
  return new Set(teams.map((team) => teamRecordKey(team)))
}

function sameKeySet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false
  for (const key of left) {
    if (!right.has(key)) return false
  }
  return true
}

function readConsoleTeams(response: ConsoleFetchResponse): Promise<readonly ActivityTeam[]> {
  if (!response.ok) throw new Error('Team console unavailable')
  return response.json().then((body: unknown) => {
    const teams = (body as { teams?: unknown } | null)?.teams
    if (!Array.isArray(teams) || teams.some((team) => (
      typeof team?.teamId !== 'string' || typeof team?.captainSessionId !== 'string'
    ))) {
      throw new Error('Invalid team console response')
    }
    return (teams as readonly ActivityTeam[]).map((team) => ({
      ...team,
      workspace: typeof team.workspace === 'string' ? team.workspace : '',
    }))
  })
}

/** Handle returned by one console polling loop. */
export interface ConsolePollingController {
  /** Immediate first pass, exposed for verification and deterministic tests. */
  readonly firstTick: Promise<void>
  /** Fetch immediately without waiting for the scheduled cadence. */
  requestNow(): Promise<void>
  /** Stop the timer and abort the in-flight requests. */
  stop(): void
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
export function startConsolePolling(runtime: ConsolePollingRuntime = {}): ConsolePollingController {
  const fetchState = runtime.fetchState ?? ((url, init) => fetch(url, init))
  const schedule = runtime.schedule ?? ((callback, intervalMs) => setInterval(callback, intervalMs))
  const cancel = runtime.cancel ?? ((timer) => { clearInterval(timer as ReturnType<typeof setInterval>) })
  const publish = runtime.publish ?? (() => {})
  const getRows = runtime.getRows
  const activePollMs = runtime.activePollMs ?? CONSOLE_ACTIVE_POLL_MS
  const idlePollMs = runtime.idlePollMs ?? CONSOLE_IDLE_POLL_MS
  const archivePollMs = runtime.archivePollMs ?? CONSOLE_ARCHIVE_POLL_MS
  const now = runtime.now ?? (() => Date.now())

  let cancelled = false
  let inFlight = false
  let generation = 0
  let controller: AbortController | undefined
  let timer: unknown
  let publishedLive: PublishedConsoleRows | undefined
  let publishedArchive: PublishedConsoleRows | undefined
  let previousLiveKeys: ReadonlySet<string> | undefined
  let lastArchiveSyncAt: number | null = null
  let liveHadError = false
  let archiveHadError = false

  const stillPublished = (field: 'live' | 'archived', rows: PublishedConsoleRows | undefined): boolean =>
    getRows === undefined || getRows(field) === rows?.teams

  const fetchRows = async (
    url: string,
    tag: string | undefined,
    signal: AbortSignal,
  ): Promise<FetchOutcome> => {
    const response = await fetchState(url, {
      cache: 'no-store',
      signal,
      ...tag === undefined ? {} : { headers: { 'if-none-match': tag } },
    })
    if (response.status === 304) return { notModified: true }
    const teams = await readConsoleTeams(response)
    return { notModified: false, teams, tag: response.headers?.get('etag') ?? undefined }
  }

  const reschedule = (): void => {
    if (cancelled) return
    if (timer !== undefined) cancel(timer)
    const hasLive = (publishedLive?.teams.length ?? 0) > 0
    timer = schedule(() => { void tick() }, hasLive ? activePollMs : idlePollMs)
  }

  const tick = async (forceArchive = false): Promise<void> => {
    if (inFlight || cancelled) return
    inFlight = true
    const current = ++generation
    const request = new AbortController()
    controller = request
    const liveTag = stillPublished('live', publishedLive) ? publishedLive?.tag : undefined
    const archiveReplaced = publishedArchive !== undefined && !stillPublished('archived', publishedArchive)
    const archiveTag = archiveReplaced ? undefined : publishedArchive?.tag
    const archiveDueNow = forceArchive
      || lastArchiveSyncAt === null
      || archiveReplaced
      || archiveHadError
      || now() - lastArchiveSyncAt >= archivePollMs
    try {
      const livePromise = fetchRows(CONSOLE_LIVE_URL, liveTag, request.signal)
      let liveResult: PromiseSettledResult<FetchOutcome>
      let archiveResult: PromiseSettledResult<FetchOutcome> | undefined

      if (archiveDueNow) {
        ;[liveResult, archiveResult] = await Promise.allSettled([
          livePromise,
          fetchRows(CONSOLE_ARCHIVE_URL, archiveTag, request.signal),
        ])
      } else {
        ;[liveResult] = await Promise.allSettled([livePromise])
      }
      if (cancelled || current !== generation) return
      let failed = false
      let liveSetChanged = false
      let recoveredFromLiveError = false

      if (liveResult.status === 'fulfilled') {
        recoveredFromLiveError = liveHadError
        liveHadError = false
        if (!liveResult.value.notModified) {
          publishedLive = { teams: liveResult.value.teams, tag: liveResult.value.tag }
          publish({ live: liveResult.value.teams })
          const nextLiveKeys = liveKeySet(liveResult.value.teams)
          if (previousLiveKeys !== undefined && !sameKeySet(previousLiveKeys, nextLiveKeys)) {
            liveSetChanged = true
          }
          previousLiveKeys = nextLiveKeys
        }
      } else if (!isAbort(liveResult.reason)) {
        failed = true
        liveHadError = true
      }

      if (archiveResult === undefined && (liveSetChanged || (recoveredFromLiveError && archiveHadError))) {
        ;[archiveResult] = await Promise.allSettled([
          fetchRows(CONSOLE_ARCHIVE_URL, archiveTag, request.signal),
        ])
        if (cancelled || current !== generation) return
      }

      if (archiveResult !== undefined) {
        if (archiveResult.status === 'fulfilled') {
          lastArchiveSyncAt = now()
          archiveHadError = false
          if (!archiveResult.value.notModified) {
            publishedArchive = { teams: archiveResult.value.teams, tag: archiveResult.value.tag }
            publish({ archived: archiveResult.value.teams })
          }
        } else if (!isAbort(archiveResult.reason)) {
          failed = true
          archiveHadError = true
        }
      }

      runtime.onStatus?.((failed || archiveHadError) ? 'error' : 'ready')
    } catch (error: unknown) {
      if (!cancelled && !isAbort(error)) runtime.onStatus?.('error')
    } finally {
      inFlight = false
      if (!cancelled) reschedule()
    }
  }

  timer = schedule(() => { void tick() }, activePollMs)
  const firstTick = tick(true)
  return {
    firstTick,
    requestNow: () => tick(true),
    stop() {
      if (cancelled) return
      cancelled = true
      controller?.abort()
      cancel(timer)
      timer = undefined
    },
  }
}
