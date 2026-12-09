// Member delegation depth: AgentTeams bounds a member-relative budget
// (`memberMaxDepth`), while the Host bounds absolute delegation depth
// (`subagent.maxDepth`, default 1). A member already occupies Host depth 1, so
// the two gates disagree by construction and the Host refusal used to surface
// as the bare `subagent depth 2 exceeds maxDepth 1`.
//
// These cases pin the behaviour that makes that state actionable without
// misattributing unrelated sessions' refusals:
//   T1  the Host refusal for an AgentTeams member is translated (numbers, setting path, member, cause)
//   T2  every other failure passes through untouched
//   T3  `memberMaxDepth: 0` keeps the plugin's own existing message
//   T4/T5 the spawn-time advisory fires only for an unreachable configuration
//   T6/T7 the Host capability probes degrade instead of throwing
//   T8  a class name alone is not a depth refusal
//   T9  a non-AgentTeams session hitting Host depth limit is NOT rewritten
//   T10 a captain session hitting Host depth limit is NOT rewritten
//   T11 a disposed guard does NOT rewrite Host depth refusals
//   T12 tree-boundary hosts keep `startActivation` tracking + scoped rewriting
//   T13 ranged `snapshotEvents` sessions resolve the member descriptor without `ownEvents`
//   T14 the helper budget refuses at depth 0 and reports usage
//   T15 the per-member helper cap refuses and a release frees the slot
//   T16 the team-wide helper cap refuses across members
//   T17 prune drops helpers whose child stopped running
//   T18 spawnHelper starts a labelled child with the helper filter and no roster entry
//   T19 a refused delegation never calls the host
//   T20 a settled helper releases its slot
//   T21 capabilities give a helper the lowest privilege set, a member the board, a captain the rest
//   T22 an unlabelled child below a member is a helper by lineage, never an ordinary session
//   T23 a helper label that cannot be parsed still degrades to a helper
//   T24 member and helper labels survive colons, spaces, and slashes
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { delegationAdvisory, installMemberDelegationGuard, spawnHelper } from '../lib/members.js'
import { hostDelegationBudget, hostDelegationDepth, isHostDepthRefusal } from '../lib/harness-compat.js'
import { HelperBudget, helperLabel, memberLabel, parseHelperLabel, parseMemberLabel, requireLabelPart } from '../lib/helpers.js'
import { CAPTAIN_TOOL_NAMES, MEMBER_DELEGATE_TOOL_NAME, MEMBER_TOOL_NAMES, TEAM_TOOL_NAMES } from '../lib/tool-names.js'
import { NESTING_DENY_TOOLS } from '../lib/tool-policies.js'
import { installTeamCapabilities, TEAM_ACTIVATION_PROMPT, TEAM_HELPER_PROMPT, TEAM_MEMBER_PROMPT } from '../lib/capabilities.js'

const { SUBAGENT_DESCRIPTOR_VERSION } = await import('@deepseek-ai/dsh-subagent')

const STATE_DIR = '.agent-teams'
const CAPTAIN_ID = 'captain-session-0001'
const MEMBER_ID = 'member-session-0001'
const MEMBER_NAME = 'verifier'
const TEAM_ID = 'team-a'
const NOW = 1_700_000_000_000

const validTeam = (overrides = {}) => ({
  id: TEAM_ID,
  name: 'Delegation Depth Team',
  captainSessionId: CAPTAIN_ID,
  createdAt: NOW,
  members: [{ id: MEMBER_ID, name: MEMBER_NAME, role: 'engineer', joinedAt: NOW, status: 'idle' }],
  tasks: [],
  taskSeq: 0,
  ...overrides,
})

async function workspaceWith(team) {
  const root = await mkdtemp(join(tmpdir(), 'member-delegation-depth-'))
  const stateRoot = join(root, STATE_DIR)
  await mkdir(join(stateRoot, TEAM_ID, 'inbox'), { recursive: true })
  await writeFile(join(stateRoot, TEAM_ID, 'team.json'), JSON.stringify(team, null, 2))
  return { root }
}

function memberSession(cwd, label = `agent-teams:${TEAM_ID}:${MEMBER_NAME}`) {
  return {
    header: { cwd },
    ownEvents: () => [{
      type: 'subagent/descriptor',
      data: { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'continuable', provider: 'in-process', label },
    }],
  }
}

function rangedMemberSession(cwd) {
  const events = [{
    seq: 0,
    type: 'subagent/descriptor',
    data: { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'continuable', provider: 'in-process', label: `agent-teams:${TEAM_ID}:${MEMBER_NAME}` },
  }]
  return {
    header: { cwd },
    inheritedEventCount: 0,
    seq: events.length,
    snapshotEvents: (from, to) => events.slice(from, to),
  }
}

function plainSession(cwd, label) {
  return {
    header: { cwd },
    ownEvents: () => label === undefined ? [] : [{
      type: 'subagent/descriptor',
      data: { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'continuable', provider: 'in-process', label },
    }],
  }
}

const hostRefusal = () => Object.assign(new Error('subagent depth 2 exceeds maxDepth 1'), {
  name: 'SubagentDepthError', attemptedDepth: 2, maxDepth: 1,
})

function mount(root, maxDepth, failure, options = {}) {
  const host = { calls: 0, signals: [] }
  const disposers = []
  const runtime = {
    start: async () => { host.calls++; throw failure() },
    startContinuable: async () => { host.calls++; throw failure() },
    startActivation: async spec => {
      host.calls++
      if (spec?.signal !== undefined) host.signals.push(spec.signal)
      throw failure()
    },
    ...(options.treeBoundary ? {
      rootOf: caller => caller,
      prompt: async () => {},
      manager: {
        deliverToMember: async () => {},
        dispose: async () => {},
        resident: new Map(),
      },
    } : {}),
  }
  const agents = new Map(options.agents ?? [])
  const ctx = {
    subagents: runtime,
    agents: { get: id => agents.get(id) },
    effect: fn => {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
  }
  installMemberDelegationGuard(ctx, STATE_DIR, maxDepth)
  return {
    runtime,
    host,
    parent: { id: MEMBER_ID, session: memberSession(root) },
    dispose: () => { for (const cleanup of disposers) cleanup() },
  }
}

const activation = parent => ({ request: { parent }, delivery: 'parent' })
const treeActivation = parent => ({ parent, signal: new AbortController().signal, delivery: 'parent' })

test('T1: the Host depth refusal becomes an actionable AgentTeams error', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const failure = hostRefusal()
  const { runtime, host, parent } = mount(root, 1, () => failure)
  await assert.rejects(
    runtime.startActivation(activation(parent)),
    error => {
      assert.match(error.message, /Maximum recursion depth/, 'must name the Host setting')
      assert.match(error.message, /Plugins → Subagent/, 'must name the UI path')
      assert.match(error.message, /at least 2/, 'must state the required depth')
      assert.match(error.message, new RegExp(MEMBER_NAME), 'must name the delegating member')
      assert.match(error.message, /subagent depth 2 exceeds maxDepth 1/, 'must keep the Host text')
      assert.equal(error.cause, failure, 'the Host error must be preserved as the cause')
      return true
    },
  )
  assert.equal(host.calls, 1, 'the Host must still be the authority that rejects')
})

test('T2: non-depth failures pass through untouched', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const { runtime, parent } = mount(root, 1, () => new Error('quota exceeded'))
  await assert.rejects(runtime.startActivation(activation(parent)), error => {
    assert.equal(error.message, 'quota exceeded')
    assert.doesNotMatch(error.message, /Maximum recursion depth/)
    assert.equal(error.cause, undefined)
    return true
  })
})

test('T3: memberMaxDepth 0 keeps the plugin limit message and never calls the Host', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const { runtime, host, parent } = mount(root, 0, hostRefusal)
  await assert.rejects(runtime.startActivation(activation(parent)), /AgentTeams member delegation limit \(0\) reached/)
  assert.equal(host.calls, 0, 'the plugin guard must decide before the Host runs')
})

test('T4: the spawn advisory explains a member budget the Host cannot admit', () => {
  const advisory = delegationAdvisory({ memberMaxDepth: 1, memberDepth: 1, hostMaxDepth: 1, memberName: MEMBER_NAME })
  assert.equal(typeof advisory, 'string')
  assert.match(advisory, /subagent\.maxDepth/)
  assert.match(advisory, /at least 2/)
  assert.match(advisory, new RegExp(MEMBER_NAME))
})

test('T5: the spawn advisory stays silent for coherent or unknown configurations', () => {
  assert.equal(delegationAdvisory({ memberMaxDepth: 0, memberDepth: 1, hostMaxDepth: 1 }), undefined,
    'delegation disabled is not a misconfiguration')
  assert.equal(delegationAdvisory({ memberMaxDepth: 1, memberDepth: 1, hostMaxDepth: undefined }), undefined,
    'an unreadable Host budget cannot be judged')
  assert.equal(delegationAdvisory({ memberMaxDepth: 1, memberDepth: 1, hostMaxDepth: 2 }), undefined,
    'a budget that admits one child is coherent')
})

test('T6: an unavailable or invalid Host budget probe degrades to undefined', () => {
  assert.equal(hostDelegationBudget({}), undefined, 'missing API')
  assert.equal(hostDelegationBudget({ resolveMaxDepth() { throw new Error('unavailable') } }), undefined, 'throwing API')
  assert.equal(hostDelegationBudget({ resolveMaxDepth() { return 'provider-managed' } }), undefined, 'provider-managed')
  assert.equal(hostDelegationBudget({ resolveMaxDepth() { return 2 } }), 2, 'a numeric Host setting is reported')
})

test('T7: agent depth falls back to the persisted header without the Host function', () => {
  assert.equal(hostDelegationDepth({ session: { header: { delegationDepth: 1 } } }), 1)
  assert.equal(hostDelegationDepth({ session: { header: {} } }), 0)
})

test('T8: a class name alone is not a depth refusal', () => {
  assert.equal(isHostDepthRefusal(Object.assign(new Error('opaque'), { name: 'SubagentDepthError' })), false,
    'the numeric fields are part of the contract')
  assert.equal(isHostDepthRefusal(hostRefusal()), true)
})

test('T9: a non-AgentTeams session hitting Host depth limit is not rewritten', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const failure = hostRefusal()
  const { runtime, host } = mount(root, 1, () => failure)
  const unrelated = { id: 'unrelated-subagent-1', session: plainSession(root, 'other-plugin:worker') }
  await assert.rejects(
    runtime.startActivation(activation(unrelated)),
    error => {
      assert.equal(error, failure, 'must return the exact original Host error')
      assert.doesNotMatch(error.message, /AgentTeams/)
      return true
    },
  )
  assert.equal(host.calls, 1)
})

test('T10: a captain session hitting Host depth limit is not rewritten', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const failure = hostRefusal()
  const { runtime, host } = mount(root, 1, () => failure)
  const captain = { id: CAPTAIN_ID, session: plainSession(root) }
  await assert.rejects(
    runtime.start('spawn', { parent: captain }),
    error => {
      assert.equal(error, failure, 'captain depth refusals must not be attributed to an AgentTeams member')
      assert.doesNotMatch(error.message, /AgentTeams/)
      return true
    },
  )
  assert.equal(host.calls, 1)
})

test('T11: a disposed guard does not rewrite Host depth refusals', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const failure = hostRefusal()
  const { runtime, parent, dispose } = mount(root, 1, () => failure)
  dispose()
  await assert.rejects(
    runtime.startActivation(activation(parent)),
    error => {
      assert.equal(error, failure)
      return true
    },
  )
})

test('T12: tree-boundary startActivation preserves AbortSignal tracking and scoped refusal rewriting', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const memberFailure = hostRefusal()
  const { runtime, host, parent } = mount(root, 1, () => memberFailure, { treeBoundary: true })
  const request = treeActivation(parent)
  await assert.rejects(
    runtime.startActivation(request),
    error => {
      assert.match(error.message, /AgentTeams: member "verifier" cannot delegate/)
      assert.equal(error.cause, memberFailure)
      return true
    },
  )
  assert.equal(host.calls, 1)
  assert.equal(host.signals.length, 1)
  assert.notEqual(host.signals[0], request.signal, 'trackTreeWork must compose a branch-abortable signal')

  const captain = { id: CAPTAIN_ID, session: plainSession(root) }
  await assert.rejects(
    runtime.startActivation(treeActivation(captain)),
    error => {
      assert.equal(error, memberFailure, 'non-member refusal on tree boundary must stay untouched')
      return true
    },
  )
})

test('T13: ranged snapshotEvents sessions resolve member descriptors without ownEvents', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const failure = hostRefusal()
  const { runtime } = mount(root, 1, () => failure)
  const rangedParent = { id: MEMBER_ID, session: rangedMemberSession(root) }
  await assert.rejects(
    runtime.startActivation(activation(rangedParent)),
    error => {
      assert.match(error.message, /AgentTeams: member "verifier" cannot delegate/)
      assert.equal(error.cause, failure)
      return true
    },
  )
})

/** Budget caps used by the helper cases. */
function caps(overrides = {}) {
  return { depth: 1, member: 2, team: 8, ...overrides }
}

test('T14: the helper budget refuses at depth 0 and reports usage', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const budget = new HelperBudget()
  const stateRoot = join(root, STATE_DIR)
  const refused = budget.admit({ stateRoot, teamId: TEAM_ID, memberName: MEMBER_NAME, limits: caps({ depth: 0 }) })
  assert.equal(refused.accepted, false)
  assert.equal(refused.refusal, 'depth')
  assert.match(refused.message, /memberMaxDepth is 0/u)
  assert.deepEqual(refused.usage, { member: 0, team: 0 })
  assert.equal(refused.lease, undefined, 'a refusal never hands out a lease')

  const admitted = budget.admit({ stateRoot, teamId: TEAM_ID, memberName: MEMBER_NAME, limits: caps() })
  assert.equal(admitted.accepted, true)
  assert.equal(admitted.lease.helperName, 'helper-1')
  assert.deepEqual(admitted.usage, { member: 1, team: 1 })
})

test('T15: the per-member helper cap refuses and a release frees the slot', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const budget = new HelperBudget()
  const stateRoot = join(root, STATE_DIR)
  const limits = caps({ member: 1 })
  const first = budget.admit({ stateRoot, teamId: TEAM_ID, memberName: MEMBER_NAME, limits })
  assert.equal(first.accepted, true)
  const second = budget.admit({ stateRoot, teamId: TEAM_ID, memberName: MEMBER_NAME, limits })
  assert.equal(second.accepted, false)
  assert.equal(second.refusal, 'member_helpers')
  assert.match(second.message, /memberMaxHelpers is 1/u)
  assert.deepEqual(second.usage, { member: 1, team: 1 })

  budget.release(first.lease)
  budget.release(first.lease) // idempotent: a late settle cannot underflow
  assert.deepEqual(budget.usage(stateRoot, TEAM_ID, MEMBER_NAME), { member: 0, team: 0 })
  assert.equal(budget.admit({ stateRoot, teamId: TEAM_ID, memberName: MEMBER_NAME, limits }).accepted, true)
})

test('T16: the team-wide helper cap refuses across members', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const budget = new HelperBudget()
  const stateRoot = join(root, STATE_DIR)
  const limits = caps({ member: 2, team: 2 })
  assert.equal(budget.admit({ stateRoot, teamId: TEAM_ID, memberName: MEMBER_NAME, limits }).accepted, true)
  assert.equal(budget.admit({ stateRoot, teamId: TEAM_ID, memberName: 'researcher', limits }).accepted, true)
  const third = budget.admit({ stateRoot, teamId: TEAM_ID, memberName: 'reviewer', limits })
  assert.equal(third.accepted, false)
  assert.equal(third.refusal, 'team_helpers')
  assert.match(third.message, /teamMaxHelpers is 2/u)
  assert.deepEqual(third.usage, { member: 0, team: 2 })
})

test('T17: prune drops helpers whose child stopped running', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const budget = new HelperBudget()
  const stateRoot = join(root, STATE_DIR)
  const limits = caps({ member: 1 })
  const admission = budget.admit({ stateRoot, teamId: TEAM_ID, memberName: MEMBER_NAME, limits })
  budget.bind(admission.lease, 'helper-session-1')
  // The bound helper holds the member's only slot.
  assert.deepEqual(budget.usage(stateRoot, TEAM_ID, MEMBER_NAME), { member: 1, team: 1 })

  // Still running: the slot stays held.
  budget.prune(stateRoot, TEAM_ID, () => true)
  assert.deepEqual(budget.usage(stateRoot, TEAM_ID, MEMBER_NAME), { member: 1, team: 1 })
  // The child is gone: the leaked slot is reclaimed without a settle call.
  budget.prune(stateRoot, TEAM_ID, () => false)
  assert.deepEqual(budget.usage(stateRoot, TEAM_ID, MEMBER_NAME), { member: 0, team: 0 })
})

/** A fake host that records the activation spec, plus its parent member. */
function fakeAgent({ id, cwd, label, restricted: makeRestricted, parentId }) {
  const restricted = makeRestricted() ?? []
  const agent = {
    id,
    session: {
      id,
      header: { cwd, ...(parentId === undefined ? {} : { parentSession: parentId }) },
      ownEvents: () => (label === undefined ? [] : [{
        type: 'subagent/descriptor',
        seq: 1,
        time: 0,
        data: { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'continuable', provider: 'in-process', label },
      }]),
    },
    ctx: {
      tools: { restrict: filter => { restricted.push(filter); return () => undefined } },
      effect: fn => { const dispose = fn(); return () => dispose?.() },
      on: () => () => undefined,
    },
  }
  return { agent, restricted }
}

function helperHarness(root, options = {}) {
  const calls = []
  let settle
  const settlement = new Promise(resolve => { settle = resolve })
  const runtime = {
    list: () => ['in-process'],
    getProvider: name => (name === 'in-process'
      ? { prepareContinuable: () => undefined, capabilities: { persona: true, toolFilter: true } }
      : undefined),
    ...(options.legacy === true ? {
      startContinuable: async spec => {
        calls.push(spec)
        return { childId: 'helper-session-0001' }
      },
    } : {
      startActivation: async spec => {
        calls.push(spec)
        return { childId: 'helper-session-0001', result: settlement }
      },
    }),
  }
  const known = [
    'read', 'bash', 'glob', 'grep', 'edit', 'write', 'run_code', 'skill',
    'subagent', 'subagent_fork', 'send_message',
    ...TEAM_TOOL_NAMES, MEMBER_DELEGATE_TOOL_NAME,
  ]
  const parent = {
    id: MEMBER_ID,
    session: { header: { cwd: root } },
    ctx: { tools: { view: () => ({ restrictableNames: new Set(known) }) } },
  }
  const ctx = {
    subagents: runtime,
    agents: { get: () => undefined },
    logger: { warn: () => undefined },
  }
  return { ctx, parent, calls, settle }
}

test('T18: spawnHelper starts a labelled child with the helper filter and no roster entry', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const teamFile = join(root, STATE_DIR, TEAM_ID, 'team.json')
  const before = await readFile(teamFile, 'utf8')
  const { ctx, parent, calls } = helperHarness(root, { legacy: true })
  const budget = new HelperBudget()

  const result = await spawnHelper(ctx, { provider: 'in-process' }, {
    team: validTeam(),
    memberName: MEMBER_NAME,
    parent,
    task: 'Measure the padding of the settings page at 1200px.',
    label: 'measure-padding',
    signal: new AbortController().signal,
    budget,
    limits: caps(),
    stateDir: STATE_DIR,
  })

  assert.equal(result.accepted, true)
  assert.equal(result.helper, 'measure-padding')
  assert.equal(result.sessionId, 'helper-session-0001')
  assert.deepEqual(result.usage, { member: 1, team: 1 }, 'the slot is held while the helper runs')

  assert.equal(calls.length, 1)
  const spec = calls[0]
  assert.equal(spec.label, helperLabel(TEAM_ID, MEMBER_NAME, 'measure-padding'))
  assert.deepEqual(parseHelperLabel(spec.label), { teamId: TEAM_ID, memberName: MEMBER_NAME, helperName: 'measure-padding' })
  assert.equal(spec.request.parent, parent, 'the helper is a child of the delegating member')
  assert.match(spec.request.prompt[0].text, /private helper session of "verifier"/)
  assert.match(spec.request.prompt[0].text, /Measure the padding/, 'the sub-work reaches the helper')
  assert.match(spec.request.prompt[0].text, /not a team member/u)
  // Every team tool and the delegation tool are denied; execution tools survive.
  for (const name of [...TEAM_TOOL_NAMES, MEMBER_DELEGATE_TOOL_NAME]) {
    assert.ok(spec.request.toolFilter.deny.includes(name), `${name} must be denied to a helper`)
  }
  assert.ok(spec.request.toolFilter.deny.includes('subagent'), 'a helper cannot spawn further agents')
  assert.ok(spec.request.toolFilter.deny.includes('subagent_fork'), 'a helper cannot fork work either')
  assert.ok(spec.request.toolFilter.deny.includes('send_message'), 'a helper never messages anyone directly')
  assert.ok(!spec.request.toolFilter.deny.includes('read'))
  assert.ok(!spec.request.toolFilter.deny.includes('bash'))

  assert.equal(await readFile(teamFile, 'utf8'), before, 'a helper is never written to team.json')
  assert.equal(validTeam().members.length, 1)
})

test('T18b: an activation host still gets the label, and capabilities carries the restriction', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const { ctx, parent, calls } = helperHarness(root)
  const budget = new HelperBudget()

  const result = await spawnHelper(ctx, { provider: 'in-process' }, {
    team: validTeam(), memberName: MEMBER_NAME, parent, task: 'sub-work',
    signal: new AbortController().signal, budget, limits: caps(), stateDir: STATE_DIR,
  })

  assert.equal(result.accepted, true)
  assert.equal(calls.length, 1)
  const spec = calls[0]
  assert.equal(spec.label, helperLabel(TEAM_ID, MEMBER_NAME, 'helper-1'), 'default helper names are generated')
  assert.match(spec.request.prompt[0].text, /private helper session of "verifier"/)
  // The host's start request has no toolFilter field: on activation hosts the
  // deny list is applied to the child Agent by capabilities (covered by T21).
  assert.equal(spec.request.toolFilter, undefined, 'an activation request carries no toolFilter')
  assert.equal(spec.delivery, 'parent')
})

test('T19: a refused delegation never calls the host', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const { ctx, parent, calls } = helperHarness(root)
  const budget = new HelperBudget()
  const result = await spawnHelper(ctx, { provider: 'in-process' }, {
    team: validTeam(),
    memberName: MEMBER_NAME,
    parent,
    task: 'anything',
    signal: new AbortController().signal,
    budget,
    limits: caps({ depth: 0 }),
    stateDir: STATE_DIR,
  })
  assert.equal(result.accepted, false)
  assert.equal(result.refusal, 'depth')
  assert.equal(result.sessionId, '')
  assert.equal(calls.length, 0, 'the budget gate decides before any host creation')

  const overCap = new HelperBudget()
  await spawnHelper(ctx, { provider: 'in-process' }, {
    team: validTeam(), memberName: MEMBER_NAME, parent, task: 'a',
    signal: new AbortController().signal, budget: overCap, limits: caps({ member: 1 }), stateDir: STATE_DIR,
  })
  const second = await spawnHelper(ctx, { provider: 'in-process' }, {
    team: validTeam(), memberName: MEMBER_NAME, parent, task: 'b',
    signal: new AbortController().signal, budget: overCap, limits: caps({ member: 1 }), stateDir: STATE_DIR,
  })
  assert.equal(second.accepted, false)
  assert.equal(second.refusal, 'member_helpers')
  assert.equal(calls.length, 1, 'only the admitted helper reached the host')
})

test('T20: a settled helper releases its slot', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const { ctx, parent, settle } = helperHarness(root)
  const budget = new HelperBudget()
  const stateRoot = join(root, STATE_DIR)
  const result = await spawnHelper(ctx, { provider: 'in-process' }, {
    team: validTeam(), memberName: MEMBER_NAME, parent, task: 'sub-work',
    signal: new AbortController().signal, budget, limits: caps({ member: 1 }), stateDir: STATE_DIR,
  })
  assert.equal(result.accepted, true)
  assert.deepEqual(budget.usage(stateRoot, TEAM_ID, MEMBER_NAME), { member: 1, team: 1 })

  settle('done')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(budget.usage(stateRoot, TEAM_ID, MEMBER_NAME), { member: 0, team: 0 })
})

test('T21: capabilities restrict a helper away from every coordination surface', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const sections = []
  const agents = []
  const ctx = {
    systemPrompt: { section: definition => { sections.push(definition); return () => undefined } },
    on: () => () => undefined,
    agents: { list: () => agents, get: () => undefined },
    logger: { warn: () => undefined },
    effect: fn => { const dispose = fn(); return () => dispose?.() },
  }
  const restrictedOf = () => []
  const helperAgent = fakeAgent({ id: 'helper-session-0001', cwd: root, label: helperLabel(TEAM_ID, MEMBER_NAME, 'helper-1'), restricted: restrictedOf })
  const memberAgent = fakeAgent({ id: MEMBER_ID, cwd: root, label: undefined, restricted: restrictedOf })
  const captainAgent = fakeAgent({ id: CAPTAIN_ID, cwd: root, label: undefined, restricted: restrictedOf })
  agents.push(helperAgent.agent, memberAgent.agent, captainAgent.agent)
  installTeamCapabilities(ctx, {
    stateDir: STATE_DIR,
    isPendingMember: agent => agent === memberAgent.agent,
    memberMaxDepth: 1,
    captainPrompt: () => 'CAPTAIN PROMPT',
  })

  const usage = sections.find(section => section.name === 'agent-teams:usage')
  assert.ok(usage !== undefined, 'the usage section is registered')

  // Helper: every coordination surface, native nesting, and delegate are
  // denied; the prompt says what it is.
  for (const name of [...TEAM_TOOL_NAMES, MEMBER_DELEGATE_TOOL_NAME, ...NESTING_DENY_TOOLS]) {
    assert.ok(helperAgent.restricted[0].deny.includes(name), `${name} must be denied to a helper`)
  }
  assert.ok(!helperAgent.restricted[0].deny.includes('read'))
  assert.equal(usage.text({ agent: helperAgent.agent }), TEAM_HELPER_PROMPT)

  // Member: unchanged coordination set, native nesting refused at every depth,
  // and it may delegate.
  assert.deepEqual(memberAgent.restricted[0].deny, [...CAPTAIN_TOOL_NAMES, ...NESTING_DENY_TOOLS])
  assert.ok(!memberAgent.restricted[0].deny.includes(MEMBER_DELEGATE_TOOL_NAME))
  assert.equal(usage.text({ agent: memberAgent.agent }), TEAM_MEMBER_PROMPT)

  // Disabled delegation: the member must not even see the tool.
  const disabledSections = []
  const disabledAgents = []
  const disabledCtx = {
    systemPrompt: { section: definition => { disabledSections.push(definition); return () => undefined } },
    on: () => () => undefined,
    agents: { list: () => disabledAgents, get: () => undefined },
    logger: { warn: () => undefined },
    effect: fn => { const dispose = fn(); return () => dispose?.() },
  }
  const closedMember = fakeAgent({ id: MEMBER_ID, cwd: root, label: undefined, restricted: () => [] })
  disabledAgents.push(closedMember.agent)
  installTeamCapabilities(disabledCtx, {
    stateDir: STATE_DIR,
    isPendingMember: agent => agent === closedMember.agent,
    captainPrompt: () => 'CAPTAIN PROMPT',
  })
  assert.ok(closedMember.restricted[0].deny.includes(MEMBER_DELEGATE_TOOL_NAME), 'memberMaxDepth 0 hides delegation from members')
  assert.equal(disabledSections[0].text({ agent: closedMember.agent }), TEAM_MEMBER_PROMPT)

  // Captain: keeps every tool except private delegation.
  assert.deepEqual(captainAgent.restricted[0].deny, [MEMBER_DELEGATE_TOOL_NAME])
  assert.equal(usage.text({ agent: captainAgent.agent }), `${TEAM_ACTIVATION_PROMPT}\n\nCAPTAIN PROMPT`)
})

/** A capability host holding one visible agent registry. */
function capabilityHarness(root, registry) {
  const sections = []
  const agents = [...registry.values()]
  const ctx = {
    systemPrompt: { section: definition => { sections.push(definition); return () => undefined } },
    on: () => () => undefined,
    agents: { list: () => agents, get: id => registry.get(id) },
    logger: { warn: () => undefined },
    effect: fn => { const dispose = fn(); return () => dispose?.() },
  }
  return { ctx, sections, usage: () => sections.find(section => section.name === 'agent-teams:usage') }
}

test('T22: an unlabelled child below a member is a helper by lineage', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  const memberAgent = fakeAgent({ id: MEMBER_ID, cwd: root, restricted: () => [] })
  // A native subagent (or any other child the member started itself) carries
  // no helper label: its lineage must still decide the exposure (#H1).
  const childAgent = fakeAgent({ id: 'anonymous-child-0001', cwd: root, parentId: MEMBER_ID, restricted: () => [] })
  const registry = new Map([[MEMBER_ID, memberAgent.agent], [childAgent.agent.id, childAgent.agent]])
  const { ctx, usage } = capabilityHarness(root, registry)
  installTeamCapabilities(ctx, {
    stateDir: STATE_DIR,
    isPendingMember: agent => agent === memberAgent.agent,
    memberMaxDepth: 2,
    captainPrompt: () => 'CAPTAIN PROMPT',
  })

  for (const name of [...TEAM_TOOL_NAMES, MEMBER_DELEGATE_TOOL_NAME, ...NESTING_DENY_TOOLS]) {
    assert.ok(childAgent.restricted[0].deny.includes(name), `${name} must be denied to a child of a member`)
  }
  assert.equal(usage().text({ agent: childAgent.agent }), TEAM_HELPER_PROMPT, 'never the captain prompt')
  assert.ok(!childAgent.restricted[0].deny.includes('read'), 'the child can still execute its sub-work')
})

test('T23: an ambiguous helper label still degrades to a helper', async t => {
  const { root } = await workspaceWith(validTeam())
  t.after(() => rm(root, { recursive: true, force: true }))
  // A label a damaged writer produced: it claims to be a helper but carries no
  // member or helper name. It must degrade to the lowest privilege.
  const broken = fakeAgent({ id: 'helper-session-0002', cwd: root, label: 'agent-teams-helper:team-a', restricted: () => [] })
  const registry = new Map([[broken.agent.id, broken.agent]])
  const { ctx, usage } = capabilityHarness(root, registry)
  installTeamCapabilities(ctx, {
    stateDir: STATE_DIR,
    isPendingMember: () => false,
    memberMaxDepth: 1,
    captainPrompt: () => 'CAPTAIN PROMPT',
  })

  assert.ok(broken.restricted.length === 1, 'the session is restricted, never left ordinary')
  assert.ok(broken.restricted[0].deny.includes(MEMBER_DELEGATE_TOOL_NAME))
  assert.ok(broken.restricted[0].deny.includes('agent_teams_create'))
  assert.equal(usage().text({ agent: broken.agent }), TEAM_HELPER_PROMPT)
})

test('T24: member and helper labels survive colons, spaces, and slashes', () => {
  for (const [teamId, memberName] of [
    [TEAM_ID, 'ui:spacing'],
    [TEAM_ID, 'back:end'],
    ['team:a', 'docs / writer'],
    [TEAM_ID, '张源渊:产品'],
  ]) {
    const label = memberLabel(teamId, memberName)
    assert.deepEqual(parseMemberLabel(label), { teamId, memberName }, `round-trips ${label}`)
    // A colon inside a part must be encoded, so the payload stays unambiguous.
    if (memberName.includes(':')) assert.ok(!label.slice(label.indexOf(':') + 1).includes(':') || label.includes('%3A'))
  }
  assert.deepEqual(
    parseHelperLabel(helperLabel('team:a', 'back:end', 'probe:one')),
    { teamId: 'team:a', memberName: 'back:end', helperName: 'probe:one' },
  )
  assert.equal(parseMemberLabel('agent-teams:'), undefined, 'an incomplete label never parses')
  assert.equal(parseHelperLabel('agent-teams-helper:team-a'), undefined, 'an incomplete helper label never parses')
  assert.equal(parseHelperLabel('agent-teams:team-a:worker'), undefined, 'a member label is never a helper label')
  // A pre-encoding writer whose helper name contained a colon still resolves as
  // *some* helper (safe: helpers keep the lowest privilege), never as an
  // ordinary session.
  assert.deepEqual(
    parseHelperLabel('agent-teams-helper:team-a:back:end'),
    { teamId: 'team-a', memberName: 'back', helperName: 'end' },
    'a legacy colon-bearing label still parses as a helper',
  )

  // Owner-supplied names reach the label encoder, so control characters are
  // refused with a message that names the fix instead of corrupting the label.
  assert.throws(() => requireLabelPart('bad\u0001name', 'helper label'), /control characters/u)
  assert.throws(() => requireLabelPart('   ', 'helper label'), /must not be empty/u)
  assert.equal(requireLabelPart('  measure padding  ', 'helper label'), 'measure padding')
})
