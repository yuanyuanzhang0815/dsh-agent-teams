import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en } from '../lib/client/locales.js'

const reactUrl = import.meta.resolve('react')
const hook = registerHooks({
  resolve(specifier, context, next) {
    let source
    if (specifier.endsWith('.module.css')) source = 'export default new Proxy({}, { get: (_, key) => key })'
    if (context.parentURL?.endsWith('/client/ActivityPanel.js')) {
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives') source = 'export const Modal = () => null'
      if (specifier === './AgentTeamsCard.js') source = 'export const OPEN_PANEL_EVENT = "test-open"'
      if (specifier === './StagingPlanEditor.js') {
        source = `import React from ${JSON.stringify(reactUrl)}; export const StagingPlanEditor = () => React.createElement("div", { "data-staging-editor-stub": "true" }, "staging-stub")`
      }
    }
    return source === undefined
      ? next(specifier, context)
      : { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  },
})
const { TeamSection } = await import('../lib/client/ActivityPanel.js')
const { TeamList, WorkspaceFilter } = await import('../lib/client/TeamList.js')
const { ConsoleReturnButton, CONSOLE_PANEL_ID, restoreConsoleTarget } = await import('../lib/client/TeamConsole.js')
const {
  buildConsoleTree,
  collectTeamSessions,
  consoleTreeMemberKey,
  consoleTreeTeamKey,
  createTeamConsoleState,
  teamRecordKey,
} = await import('../lib/client/team-console-state.js')
const { SessionTree, sessionTreeCollapse } = await import('../lib/client/SessionTree.js')
const { createConsoleReturnTarget, openMemberFromConsole } = await import('../lib/client/session-navigation.js')
hook.deregister()

const t = (key, values = {}) => en[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]))

function team(workspace, teamId, overrides = {}) {
  return {
    workspace,
    teamId,
    captainSessionId: 'captain',
    name: `${workspace} crew`,
    phase: 'running',
    members: [{
      id: 'member-1', name: 'Developer', role: 'engineer', activity: 'working',
      progress: 0, done: 0, total: 1, currentTask: 't1', unread: 0, status: 'working',
    }],
    tasks: [{ id: 't1', subject: 'Implement', status: 'in_progress', state: 'running', assignee: 'Developer', dependencies: [], depth: 0 }],
    messageCount: 0,
    captainInbox: [],
    ...overrides,
  }
}

test('team list groups by workspace and marks archive rows as history', () => {
  const live = team('A', 'same')
  const archived = team('B', 'same', { name: 'B crew' })
  const rows = [
    { key: JSON.stringify(['A', 'captain', 'same']), team: live, historic: false },
    { key: JSON.stringify(['B', 'captain', 'same']), team: archived, historic: true },
  ]
  const html = renderToStaticMarkup(React.createElement(TeamList, {
    rows, selectedKey: rows[0].key, onSelect() {}, t,
  }))
  assert.match(html, /data-workspace="A"/)
  assert.match(html, /data-workspace="B"/)
  assert.match(html, /aria-pressed="true"/)
  assert.match(html, /data-console-team-state="history"/)
  assert.ok(html.includes(en['console.history']))
  assert.ok(html.includes(en['console.progress'].replace('{completed}', '0').replace('{total}', '1')))
})

test('workspace filter is hidden for one workspace and exposes counts otherwise', () => {
  const single = renderToStaticMarkup(React.createElement(WorkspaceFilter, {
    workspaces: ['A'], counts: new Map([['A', 1]]), total: 1, value: null, onChange() {}, t,
  }))
  assert.equal(single, '')

  const multi = renderToStaticMarkup(React.createElement(WorkspaceFilter, {
    workspaces: ['A', 'B'],
    counts: new Map([['A', 2], ['B', 1]]),
    total: 3,
    value: 'B',
    onChange() {},
    t,
  }))
  assert.match(multi, /data-console-workspace-filter/)
  assert.ok(multi.includes(en['console.allWorkspaces']))
  assert.match(multi, /aria-pressed="true"[^>]*data-workspace="B"|data-workspace="B"[^>]*aria-pressed="true"/)
})

test('read-only console details keep member navigation but hide stop and staging controls', () => {
  const runningHtml = renderToStaticMarkup(React.createElement(TeamSection, {
    team: team('A', 'live'),
    workspace: true,
    readOnly: false,
    onNavigate() {},
    t,
  }))
  assert.match(runningHtml, /teamStopButton/, 'editable running view must expose the stop button (falsifiability control)')

  const html = renderToStaticMarkup(React.createElement(TeamSection, {
    team: team('A', 'live'),
    workspace: true,
    readOnly: true,
    onNavigate() {},
    t,
  }))
  assert.match(html, /data-workspace-team="true"/)
  assert.doesNotMatch(html, /teamStopButton/)
  assert.ok(html.includes('Developer'))

  const staged = team('A', 'staged-plan', { phase: 'staged' })
  const stagingEditable = renderToStaticMarkup(React.createElement(TeamSection, {
    team: staged,
    workspace: true,
    readOnly: false,
    modelDirectory: {},
    onContinuePlanning() {},
    onDiscarded() {},
    onNavigate() {},
    t,
  }))
  assert.match(stagingEditable, /data-staging-editor-stub="true"/, 'editable staged view must render StagingPlanEditor')

  const stagingReadOnly = renderToStaticMarkup(React.createElement(TeamSection, {
    team: staged,
    workspace: true,
    readOnly: true,
    modelDirectory: {},
    onContinuePlanning() {},
    onDiscarded() {},
    onNavigate() {},
    t,
  }))
  assert.doesNotMatch(stagingReadOnly, /data-staging-editor-stub="true"/, 'read-only staged view must hide StagingPlanEditor')

  const historic = renderToStaticMarkup(React.createElement(TeamSection, {
    team: team('A', 'old'),
    workspace: true,
    historic: true,
    readOnly: true,
    onNavigate() {},
    t,
  }))
  assert.ok(historic.includes(en['team.ended']))
})

test('ConsoleReturnButton shows only for the remembered member session and restores panel and team selection', async () => {
  const state = createTeamConsoleState({ storage: null, now: () => 1 })
  const teamA = team('A', 'first')
  const teamB = team('B', 'second')
  state.apply({ live: [teamA, teamB] })
  assert.equal(state.getSnapshot().selectedKey, teamRecordKey(teamA))

  const navigation = createConsoleReturnTarget()
  const emptyHtml = renderToStaticMarkup(React.createElement(ConsoleReturnButton, {
    sessionId: 'member-1',
    navigation,
    state,
    openConsole: () => true,
    t,
  }))
  assert.equal(emptyHtml, '', 'button stays hidden with no remembered return target')

  navigation.remember({
    panelId: CONSOLE_PANEL_ID,
    teamKey: teamRecordKey(teamB),
    memberSessionId: 'member-1',
  })

  const otherSessionHtml = renderToStaticMarkup(React.createElement(ConsoleReturnButton, {
    sessionId: 'member-other',
    navigation,
    state,
    openConsole: () => true,
    t,
  }))
  assert.equal(otherSessionHtml, '', 'button stays hidden on unrelated sessions')

  const matchedHtml = renderToStaticMarkup(React.createElement(ConsoleReturnButton, {
    sessionId: 'member-1',
    navigation,
    state,
    openConsole: () => true,
    t,
  }))
  assert.match(matchedHtml, /data-console-return/)
  assert.ok(matchedHtml.includes(en['console.return']))
  assert.ok(matchedHtml.includes(en['console.returnHint']))

  // Returning when panel selection is rejected keeps navigation memory and selection intact.
  state.setWorkspaceFilter('A')
  assert.equal(state.getSnapshot().selectedKey, teamRecordKey(teamA))
  const rejected = restoreConsoleTarget(navigation.getSnapshot(), {
    state,
    openConsole: () => false,
    clear: navigation.clear,
  })
  assert.equal(rejected, false)
  assert.notEqual(navigation.getSnapshot(), undefined)
  assert.equal(state.getSnapshot().selectedKey, teamRecordKey(teamA))

  // Returning when panel selection succeeds restores the exact team (clearing a conflicting filter) and clears memory.
  const openedPanels = []
  const accepted = restoreConsoleTarget(navigation.getSnapshot(), {
    state,
    openConsole: (panelId) => { openedPanels.push(panelId); return true },
    clear: navigation.clear,
  })
  assert.equal(accepted, true)
  assert.deepEqual(openedPanels, [CONSOLE_PANEL_ID])
  assert.equal(state.getSnapshot().workspaceFilter, null)
  assert.equal(state.getSnapshot().selectedKey, teamRecordKey(teamB))
  assert.equal(navigation.getSnapshot(), undefined)

  // Failed or cancelled member navigation from console clears the remembered target
  // without clobbering a newer target if another click superseded it.
  const targetFail = { panelId: CONSOLE_PANEL_ID, teamKey: teamRecordKey(teamA), memberSessionId: 'member-fail' }
  assert.equal(await openMemberFromConsole(navigation, targetFail, async () => 'failed'), 'failed')
  assert.equal(navigation.getSnapshot(), undefined)

  const targetCancel = { panelId: CONSOLE_PANEL_ID, teamKey: teamRecordKey(teamA), memberSessionId: 'member-cancel' }
  assert.equal(await openMemberFromConsole(navigation, targetCancel, async () => 'cancelled'), 'cancelled')
  assert.equal(navigation.getSnapshot(), undefined)

  const targetOk = { panelId: CONSOLE_PANEL_ID, teamKey: teamRecordKey(teamB), memberSessionId: 'member-ok' }
  assert.equal(await openMemberFromConsole(navigation, targetOk, async () => 'subagent'), 'subagent')
  assert.equal(navigation.getSnapshot(), targetOk)
})

function treeFor(teamRow, sessions) {
  return buildConsoleTree(teamRow, collectTeamSessions(teamRow, sessions))
}

test('console session tree indents member and helper rows by real depth', () => {
  const live = team('A', 'tree', { name: 'Tree crew' })
  const row = { key: teamRecordKey(live), team: live, historic: false }
  const tree = treeFor(row, [
    { id: 'captain', running: true },
    { id: 'member-1', parentId: 'captain', origin: 'subagent', displayTitle: 'Developer session', running: true },
    { id: 'helper-1', parentId: 'member-1', origin: 'subagent', displayTitle: 'Research helper' },
    { id: 'helper-2', parentId: 'member-1', origin: 'subagent', displayTitle: 'Test helper' },
  ])
  const html = renderToStaticMarkup(React.createElement(SessionTree, {
    trees: [tree], selectedKey: row.key, onSelect() {}, onOpen() {}, t,
  }))

  assert.match(html, /data-console-session-tree/)
  assert.match(html, /data-console-tree-team=/)
  assert.match(html, /data-session-role="member" data-depth="1"/)
  assert.match(html, /data-session-role="helper" data-depth="2"/)
  assert.equal((html.match(/data-session-role="helper"/g) ?? []).length, 4)
  assert.ok(html.includes('style="padding-inline-start:10px"'))
  assert.ok(html.includes('style="padding-inline-start:20px"'))
  assert.ok(html.includes('class="treeHelperRow"'))
  assert.ok(html.includes('Developer'))
  assert.ok(html.includes(en['console.helper']))
  assert.ok(html.includes('0/1'))
  assert.ok(html.includes(en['console.helperCount'].replace('{count}', '2')))
})

test('console session tree collapses helper groups and whole members without losing rows', () => {
  const live = team('A', 'collapse', { name: 'Collapse crew' })
  const row = { key: teamRecordKey(live), team: live, historic: false }
  const tree = treeFor(row, [
    { id: 'member-1', parentId: 'captain', origin: 'subagent', displayTitle: 'Developer session' },
    { id: 'helper-1', parentId: 'member-1', origin: 'subagent', displayTitle: 'Research helper' },
  ])
  const render = () => renderToStaticMarkup(React.createElement(SessionTree, {
    trees: [tree], selectedKey: row.key, onSelect() {}, onOpen() {}, t,
  }))

  sessionTreeCollapse.reset()
  const expanded = render()
  assert.ok(expanded.includes('Research helper'))
  assert.match(expanded, /data-console-session-toggle="member-1"/)

  // Member-level collapse hides helpers but keeps the member row.
  sessionTreeCollapse.toggle(consoleTreeMemberKey(row, 'member-1'))
  const memberCollapsed = render()
  assert.ok(!memberCollapsed.includes('Research helper'))
  assert.ok(memberCollapsed.includes('Developer'))
  assert.match(memberCollapsed, /aria-expanded="false"/)

  // Team-level collapse hides the member group, and re-expanding restores it.
  sessionTreeCollapse.toggle(consoleTreeTeamKey(row))
  sessionTreeCollapse.toggle(consoleTreeMemberKey(row, 'member-1'))
  const teamCollapsed = render()
  assert.ok(!teamCollapsed.includes('Developer'))
  assert.ok(teamCollapsed.includes('Collapse crew'))
  assert.match(teamCollapsed, /data-console-team-toggle=/)

  sessionTreeCollapse.reset()
  assert.ok(render().includes('Research helper'))
})

test('console session tree distinguishes blank sessions from archived ones', () => {
  const live = team('A', 'disabled', {
    name: 'Disabled crew',
    members: [
      {
        id: 'member-1', name: 'Developer', role: 'engineer', activity: 'working',
        progress: 0, done: 0, total: 1, currentTask: 't1', unread: 0, status: 'working',
      },
      {
        id: '', name: 'Archived member', role: 'reviewer', activity: 'idle',
        progress: 0, done: 0, total: 0, currentTask: '', unread: 0, status: 'idle',
      },
    ],
  })
  const row = { key: teamRecordKey(live), team: live, historic: false }
  const tree = treeFor(row, [
    { id: 'member-1', parentId: 'captain', origin: 'subagent', displayTitle: 'Developer session' },
    { id: 'helper-blank', parentId: 'member-1', origin: 'subagent', displayTitle: 'Blank helper', blank: true },
  ])
  const html = renderToStaticMarkup(React.createElement(SessionTree, {
    trees: [tree], selectedKey: row.key, onSelect() {}, onOpen() {}, t,
  }))
  const blankCopy = en['console.sessionBlank']
  const archivedCopy = en['console.sessionUnavailable']
  assert.notEqual(blankCopy, archivedCopy)
  assert.match(html, /data-session-id="helper-blank"[^>]*disabled=""/)
  // The blank helper's tooltip must name the blank reason, not "archived".
  assert.match(html, new RegExp(`data-session-id="helper-blank"[^>]*title="${blankCopy}"`))
  assert.match(html, new RegExp(`data-session-id=""[^>]*title="${archivedCopy}"`))
  assert.ok(html.includes(`title="${blankCopy}"`))
  assert.ok(html.includes(`title="${archivedCopy}"`))
  assert.ok(html.includes(blankCopy))
  assert.ok(html.includes(archivedCopy))
})
