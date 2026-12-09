/** Layered console tree: workspace → team (captain) → member → helper. */

import { useSyncExternalStore } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AgentTeamsTranslate } from './locales.ts'
import {
  consoleTreeMemberKey,
  consoleTreeTeamKey,
  type ConsoleSessionNode,
  type ConsoleTeamRow,
  type ConsoleTeamTree,
} from './team-console-state.ts'
import { consoleWorkspaceLabel, statusTone, teamStatusLabel } from './TeamList.tsx'
import css from './TeamConsole.module.css'

/**
 * In-session collapse state for the console tree. The console panel can be
 * unmounted while the user visits a member conversation, so the state lives
 * outside React; it is never persisted (a reload starts fully expanded).
 */
const collapseListeners = new Set<() => void>()
let collapsedKeys: ReadonlySet<string> = new Set()

export const sessionTreeCollapse = {
  getSnapshot: (): ReadonlySet<string> => collapsedKeys,
  subscribe: (listener: () => void): (() => void) => {
    collapseListeners.add(listener)
    return () => { collapseListeners.delete(listener) }
  },
  isCollapsed: (key: string): boolean => collapsedKeys.has(key),
  toggle: (key: string): void => {
    const next = new Set(collapsedKeys)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    collapsedKeys = next
    for (const listener of [...collapseListeners]) listener()
  },
  reset: (): void => {
    if (collapsedKeys.size === 0) return
    collapsedKeys = new Set()
    for (const listener of [...collapseListeners]) listener()
  },
}

function groupTrees(trees: readonly ConsoleTeamTree[]): readonly {
  readonly workspace: string
  readonly trees: readonly ConsoleTeamTree[]
}[] {
  const groups = new Map<string, ConsoleTeamTree[]>()
  for (const tree of trees) {
    const group = groups.get(tree.row.team.workspace)
    if (group === undefined) groups.set(tree.row.team.workspace, [tree])
    else group.push(tree)
  }
  return [...groups].map(([workspace, group]) => ({ workspace, trees: group }))
}

function nodeStatusLabel(node: ConsoleSessionNode, t: AgentTeamsTranslate): string {
  if (node.status === 'running') return t('console.running')
  if (node.status === 'completed') return t('console.completed')
  return t('console.waiting')
}

function SessionNodeRow({ node, row, collapsed, onOpen, t }: {
  readonly node: ConsoleSessionNode
  readonly row: ConsoleTeamRow
  readonly collapsed: ReadonlySet<string>
  readonly onOpen: (parentSessionId: SessionId, childSessionId: SessionId, teamKey: string) => void
  readonly t: AgentTeamsTranslate
}) {
  const helper = node.kind === 'helper'
  const hasChildren = node.children.length > 0
  const collapseKey = consoleTreeMemberKey(row, node.sessionId)
  const expanded = !collapsed.has(collapseKey)
  const disabled = !node.openable
  const detail = node.task !== '' ? node.task : node.role
  const disabledReason = node.disabledReason === 'blank'
    ? t('console.sessionBlank')
    : t('console.sessionUnavailable')
  return (
    <li
      className={css.treeItem}
      data-session-id={node.sessionId}
      data-session-role={node.kind}
      data-depth={node.depth}
    >
      <div className={css.treeRow} style={{ paddingInlineStart: `${node.depth * 10}px` }}>
        {hasChildren ? (
          <button
            type="button"
            className={css.treeCaret}
            aria-expanded={expanded}
            aria-label={`${t(expanded ? 'console.collapse' : 'console.expand')} ${node.name}`}
            data-console-session-toggle={node.sessionId}
            onClick={() => { sessionTreeCollapse.toggle(collapseKey) }}
          >
            <span aria-hidden>{expanded ? '▾' : '▸'}</span>
          </button>
        ) : (
          <span className={css.treeCaretSpace} aria-hidden />
        )}
        <button
          type="button"
          className={helper ? css.treeHelperRow : css.treeMemberRow}
          data-session-id={node.sessionId}
          data-session-role={node.kind}
          data-depth={node.depth}
          disabled={disabled}
          aria-disabled={disabled || undefined}
          title={disabled ? disabledReason : detail !== '' ? detail : node.name}
          onClick={() => {
            if (disabled) return
            onOpen(
              (node.parentSessionId ?? row.team.captainSessionId) as SessionId,
              node.sessionId as SessionId,
              row.key,
            )
          }}
        >
          <i className={css.statusDot} data-status={node.status} aria-hidden />
          <span className={css.treeSessionInfo}>
            <span className={css.treeSessionName} title={node.name}>{node.name}</span>
            {(helper ? t('console.helper') : detail) !== '' && (
              <span className={css.treeSessionDetail}>
                {helper && <span className={css.treeKind}>{t('console.helper')}</span>}
                {detail !== '' && <span>{detail}</span>}
              </span>
            )}
          </span>
          {node.progress !== '' && <span className={css.treeSessionMeta}>{node.progress}</span>}
          {disabled && <span className={css.treeSessionDisabled}>{disabledReason}</span>}
        </button>
      </div>
      {hasChildren && expanded && (
        <ul className={css.treeChildren} data-console-session-children={node.sessionId}>
          {node.children.map(child => (
            <SessionNodeRow
              key={child.sessionId}
              node={child}
              row={row}
              collapsed={collapsed}
              onOpen={onOpen}
              t={t}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

export function SessionTree({ trees, selectedKey, onSelect, onOpen, t }: {
  readonly trees: readonly ConsoleTeamTree[]
  readonly selectedKey: string | null
  readonly onSelect: (key: string) => void
  readonly onOpen: (parentSessionId: SessionId, childSessionId: SessionId, teamKey: string) => void
  readonly t: AgentTeamsTranslate
}) {
  const collapsed = useSyncExternalStore(
    sessionTreeCollapse.subscribe,
    sessionTreeCollapse.getSnapshot,
    sessionTreeCollapse.getSnapshot,
  )
  return (
    <div className={css.teamGroups} data-console-team-list data-console-session-tree>
      {groupTrees(trees).map(group => (
        <section key={group.workspace} className={css.teamGroup} data-workspace={group.workspace}>
          <header className={css.teamGroupHead}>
            <h2>{consoleWorkspaceLabel(group.workspace, t)}</h2>
            <span>{t('console.teamCount', { count: group.trees.length })}</span>
          </header>
          <div className={css.teamList}>
            {group.trees.map(tree => {
              const row = tree.row
              const teamKey = consoleTreeTeamKey(row)
              const expanded = !collapsed.has(teamKey)
              const selected = row.key === selectedKey
              const tone = statusTone(row)
              return (
                <div
                  key={row.key}
                  className={css.treeItem}
                  data-console-tree-team={row.key}
                  data-depth="0"
                >
                  <div className={css.treeRow} style={{ paddingInlineStart: '0px' }}>
                    <button
                      type="button"
                      className={css.treeCaret}
                      aria-expanded={expanded}
                      aria-label={`${t(expanded ? 'console.collapse' : 'console.expand')} ${row.team.name}`}
                      data-console-team-toggle={row.key}
                      onClick={() => { sessionTreeCollapse.toggle(teamKey) }}
                    >
                      <span aria-hidden>{expanded ? '▾' : '▸'}</span>
                    </button>
                    <button
                      type="button"
                      className={css.teamRow}
                      aria-pressed={selected}
                      data-console-team-key={row.key}
                      data-console-team-state={tone}
                      title={row.team.name}
                      onClick={() => { onSelect(row.key) }}
                    >
                      <span className={css.teamRowTop}>
                        <span className={css.teamName}>
                          <i className={css.statusDot} data-status={tone === 'running' ? 'running' : tone === 'planning' ? 'waiting' : 'completed'} aria-hidden />
                          {row.team.name}
                        </span>
                        <span className={css.teamBadge} data-tone={tone}>{teamStatusLabel(row, t)}</span>
                      </span>
                      <span className={css.teamMeta}>
                        <span>{t('console.members', { count: tree.memberCount })}</span>
                        <span>{t('console.progress', { completed: row.team.tasks.filter(task => task.status === 'completed').length, total: row.team.tasks.length })}</span>
                        {tree.helperCount > 0 && <span>{t('console.helperCount', { count: tree.helperCount })}</span>}
                      </span>
                    </button>
                  </div>
                  {expanded && tree.captain.children.length > 0 && (
                    <ul className={css.treeChildren} data-console-tree-members={row.key}>
                      {tree.captain.children.map(node => (
                        <SessionNodeRow
                          key={`${node.kind}:${node.sessionId}`}
                          node={node}
                          row={row}
                          collapsed={collapsed}
                          onOpen={onOpen}
                          t={t}
                        />
                      ))}
                    </ul>
                  )}
                </div>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}
