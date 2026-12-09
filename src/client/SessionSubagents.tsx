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

import { useSyncExternalStore } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AgentTeamsTranslate } from './locales.ts'
import {
  sidebarSubagentListing,
  type SidebarSubagentListState,
  type SidebarSubagentRow,
} from './session-subagents.ts'
import css from './SessionSubagents.module.css'

/** Read-only snapshot source the host list service already implements. */
export interface SidebarSubagentListSource {
  getSnapshot(): SidebarSubagentListState
  subscribe(listener: () => void): () => void
}

/**
 * Runtime the occupants read. Inline Session-row slots do not deliver an
 * `inject` face to their occupants (the framework renders inline list seats
 * with their owner props only), so the plugin binds the shared list and the
 * member navigation once in `apply` instead of threading them through props.
 */
export interface SessionSubagentRuntime {
  readonly list: SidebarSubagentListSource
  /** Open one child transcript as a member does. */
  readonly openChild: (parentId: SessionId, childId: SessionId) => void
}

let boundRuntime: SessionSubagentRuntime | undefined

/**
 * Bind the long-lived runtime both row occupants read.
 * @param runtime - the host session list and the owner's member navigation.
 */
export function bindSessionSubagentRuntime(runtime: SessionSubagentRuntime): void {
  boundRuntime = runtime
}

/** Full props of the leading chip. */
export type SessionSubagentBadgeProps =
  PropsRuntime<'sidebar.session.row.leading'>
  & PropsLocale<'agentTeams'>

/** Full props of the hover-card section. */
export type SessionSubagentHoverProps =
  PropsRuntime<'sidebar.session.row.hover'>
  & PropsLocale<'agentTeams'>

/** The hover card's accessible section title. */
function childCountLabel(t: AgentTeamsTranslate, total: number, running: number): string {
  return running > 0 ? t('row.subagentRunning', { running, count: total }) : t('row.subagentCount', { count: total })
}

/**
 * Render the row's child count beside its title glyph.
 * @param props.sessionId - Session this row shows.
 * @param props.list - session-list snapshot source.
 * @param props.t - AgentTeams locale seat.
 * @returns a small chip, or nothing for a childless Session.
 */
export function SessionSubagentBadge({ sessionId, t }: SessionSubagentBadgeProps) {
  const list = boundRuntime?.list
  if (list === undefined) return null
  const state = useSyncExternalStore(list.subscribe, list.getSnapshot)
  const listing = sidebarSubagentListing(state, sessionId)
  if (listing.total === 0) return null
  const label = childCountLabel(t, listing.total, listing.running)
  return (
    <span
      className={css.chip}
      data-session-subagents=""
      {...(listing.running > 0 ? { 'data-running': '' } : {})}
      title={label}
      aria-label={label}
    >
      <svg className={css.glyph} viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
        <path d="M3 1.6v3.3a2.1 2.1 0 0 0 2.1 2.1h4.1" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M7.5 5 9.4 6.9 7.5 8.8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {listing.total}
    </span>
  )
}

/**
 * Render the child list inside the row's hover card.
 * @param props.sessionId - Session this row shows.
 * @param props.list - session-list snapshot source.
 * @param props.openChild - owner navigation into one child transcript.
 * @param props.t - AgentTeams locale seat.
 * @returns up to four child rows plus an omission line.
 */
export function SessionSubagentHover({ sessionId, t }: SessionSubagentHoverProps) {
  const list = boundRuntime?.list
  if (list === undefined) return null
  const state = useSyncExternalStore(list.subscribe, list.getSnapshot)
  const listing = sidebarSubagentListing(state, sessionId)
  if (listing.total === 0) return null
  const openChild = boundRuntime?.openChild
  return (
    <div className={css.hover} data-session-subagents-hover="">
      <div className={css.head}>{`${t('row.subagentTitle')} · ${listing.total}`}</div>
      {listing.rows.map((row: SidebarSubagentRow) => (
        <button
          key={row.id}
          type="button"
          className={css.child}
          disabled={!row.available}
          {...(row.running ? { 'data-running': '' } : {})}
          {...(row.available ? {} : { 'data-unavailable': '' })}
          title={row.available ? row.title : t('row.subagentUnavailable')}
          onClick={() => { if (row.available && openChild !== undefined) openChild(sessionId, row.id) }}
        >
          <i className={css.dot} aria-hidden="true" />
          <span className={css.childTitle}>{row.title}</span>
        </button>
      ))}
      {listing.omitted > 0 && (
        <div className={css.more}>{t('row.subagentMore', { count: listing.omitted })}</div>
      )}
    </div>
  )
}
