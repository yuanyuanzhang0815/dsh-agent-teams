// Loom member backend end-to-end, without credentials: a fake `loom` stands in
// for the CLI and a fake Harness host stands in for subagent spawning/delivery.
//
// Scenario per test is in the test title and in the assertion messages.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createFakeLoom, useFakeLoom, waitFor } from './fixtures/fake-loom-support.mjs'

if (!existsSync(new URL('../lib/loom/backend.js', import.meta.url))) {
  throw new Error('agent-teams: loom tests run against lib/ — run `pnpm build` first (the tests are wired into `pnpm verify`)')
}
const {
  installLoomRuntime, activeLoomRuntime, isLoomBackend, loomExecArgs,
} = await import('../lib/loom/backend.js')
const {
  readLoomRecord, loomRecordPath, loomLockPath, loomTranscriptPath, findStaleLoomLocks,
} = await import('../lib/loom/state.js')
const { isPidAlive } = await import('../lib/loom/process.js')
const { spawnMember, deliverToMember } = await import('../lib/members.js')
const { loomBridgePersona } = await import('../lib/loom/prompt.js')

const STATE_DIR = '.agent-teams'

/**
 * Fresh workspace; removed after the test.
 * @param t - node:test context.
 */
async function makeWorkspace(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-loom-ws-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  return workspace
}

/**
 * A Loom-backed team with one member.
 * @param member - the member row (mutable, `spawnMember` fills its id).
 */
function makeTeam(member) {
  return {
    id: 'loom-team',
    name: 'Loom test team',
    description: 'Prove the Loom backend without credentials',
    captainSessionId: 'captain-1',
    createdAt: 1,
    phase: 'running',
    taskSeq: 1,
    members: [member],
    tasks: [],
    memberBackend: 'loom',
  }
}

/**
 * The member row every test starts from.
 */
function makeMember() {
  return { id: '', name: 'worker', role: 'engineer', joinedAt: 1, status: 'idle' }
}

/**
 * Install a runtime pointed at the fake loom; disposed after the test.
 * @param t - node:test context.
 * @param fake - fake loom handle.
 * @param workspace - repo workspace holding `.agent-teams`.
 * @param overrides - runtime option overrides.
 */
function installRuntime(t, fake, workspace, overrides = {}) {
  const warnings = []
  const runtime = installLoomRuntime({
    stateDir: STATE_DIR,
    memberBackend: 'loom',
    executable: fake.executable,
    permissionMode: 'bypassPermissions',
    turnTimeoutMs: 15_000,
    maxResultChars: 20_000,
    mcp: false,
    ...overrides,
  }, { warn: message => warnings.push(message), info: () => {} }, workspace)
  t.after(() => runtime.dispose())
  return { runtime, warnings }
}

/**
 * Run one turn for the standard member/bridge.
 * @param runtime - installed runtime.
 * @param team - team record.
 * @param member - member record.
 * @param workspace - repo workspace.
 * @param prompt - the next prompt.
 * @param extra - overrides (signal).
 */
function runTurn(runtime, team, member, workspace, prompt, extra = {}) {
  return runtime.runTurn({ bridgeSessionId: 'bridge-1', team, member, workspace, prompt, ...extra })
}

/** Path of a Loom artifact for the standard member. */
function artifact(workspace, name) {
  return join(workspace, STATE_DIR, 'loom-team', 'loom', name)
}

test('prepare: the member persona is frozen and a re-prepare keeps the Loom session (cold bridge respawn)', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {}))
  const workspace = await makeWorkspace(t)
  const { runtime } = installRuntime(t, fake, workspace)
  const member = makeMember()
  const team = makeTeam(member)

  const first = await runtime.prepareMember({
    team, member, workspace, bridgeSessionId: 'bridge-1', bridgeProvider: 'bailian', bridgeModel: 'glm-5.4',
  })
  assert.equal(first.teamId, 'loom-team')
  assert.equal(first.member, 'worker')
  assert.match(first.loomSessionId, /^[0-9a-f-]{36}$/i, 'the Loom session id is a UUID')
  assert.equal(first.runs, 0)
  assert.equal(first.bridgeSessionId, 'bridge-1')
  assert.match(first.memberPersona, /You are worker, a member of the multi-agent team "Loom test team"/)
  assert.match(first.memberPersona, /persistent Loom CLI session/)

  const recordPath = loomRecordPath(join(workspace, STATE_DIR, 'loom-team'), 'worker')
  assert.equal((await stat(recordPath)).mode & 0o777, 0o600, 'the Loom record holds session + persona and must be 0600')

  // A cold bridge respawn (new Harness child, same member) must reuse the Loom
  // session: only the bridge id moves.
  const second = await runtime.prepareMember({
    team, member, workspace, bridgeSessionId: 'bridge-2', bridgeProvider: 'bailian', bridgeModel: 'glm-5.4',
  })
  assert.equal(second.loomSessionId, first.loomSessionId, 'cold respawn must keep the Loom session')
  assert.equal(second.bridgeSessionId, 'bridge-2')
  assert.equal(second.memberPersona, first.memberPersona, 'the member persona is frozen at spawn time')
  assert.equal(await readLoomRecord(join(workspace, STATE_DIR, 'loom-team'), 'worker').then(record => record?.runs), 0)
})

test('turns: the first turn creates the Loom session and the second resumes it', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {}))
  const workspace = await makeWorkspace(t)
  const { runtime } = installRuntime(t, fake, workspace)
  const member = makeMember()
  const team = makeTeam(member)
  const record = await runtime.prepareMember({ team, member, workspace, bridgeSessionId: 'bridge-1' })

  const first = await runTurn(runtime, team, member, workspace, 'first message')
  assert.equal(first.isError, false, `first turn failed: ${first.text}`)
  assert.equal(first.created, true, 'runs=0 must create the session with --session-id')
  assert.equal(first.text, 'FAKE-RESULT 0')
  assert.equal(first.sessionId, record.loomSessionId)
  assert.equal(first.eventCount, 3)

  const [call] = await fake.calls()
  assert.deepEqual(call.argv.slice(0, 5), ['exec', '--output-format', 'stream-json', '--permission-mode', 'bypassPermissions'])
  assert.equal(call.argv[5], '--session-id', 'a fresh session must be created with --session-id')
  assert.equal(call.argv[6], record.loomSessionId)
  assert.match(call.argv[7], /^You are worker, a member of the multi-agent team "Loom test team"[\s\S]*\n\n---\n\nfirst message$/, 'the first prompt carries the frozen persona')
  assert.equal(call.env['AGENT_TEAMS_TEAM_ID'], 'loom-team')
  assert.equal(call.env['AGENT_TEAMS_MEMBER'], 'worker')
  assert.equal(call.env['AGENT_TEAMS_BRIDGE_SESSION'], 'bridge-1')

  const transcript = await readFile(first.transcriptPath, 'utf8')
  assert.match(transcript, /"type":"agent_teams\/turn"/, 'the transcript records turn bookkeeping')
  assert.match(transcript, /FAKE-RESULT 0/, 'the transcript keeps the raw stream lines')
  assert.equal((await stat(first.transcriptPath)).mode & 0o777, 0o600)

  const second = await runTurn(runtime, team, member, workspace, 'second message')
  assert.equal(second.isError, false, `second turn failed: ${second.text}`)
  assert.equal(second.created, false, 'a continued member must resume the existing session')
  assert.equal(second.sessionId, record.loomSessionId)
  const calls = await fake.calls()
  assert.equal(calls[1].argv[5], '--resume', 'later turns must use --resume')
  assert.equal(calls[1].argv[6], record.loomSessionId)
  assert.equal(calls[1].argv[7], 'second message', 'later prompts are forwarded verbatim, without the persona')

  const after = await readLoomRecord(join(workspace, STATE_DIR, 'loom-team'), 'worker')
  assert.equal(after?.runs, 2)
  assert.equal(after?.lastRun?.status, 'ok')
  assert.equal(after?.lastRun?.exitCode, 0)
  await assert.rejects(stat(loomLockPath(join(workspace, STATE_DIR, 'loom-team'), 'worker')), /ENOENT/)
})

test('recovery: a vanished Loom session is recreated and the captain gets a notice', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {}))
  const workspace = await makeWorkspace(t)
  const { runtime } = installRuntime(t, fake, workspace)
  const member = makeMember()
  const team = makeTeam(member)
  const record = await runtime.prepareMember({ team, member, workspace, bridgeSessionId: 'bridge-1' })
  const first = await runTurn(runtime, team, member, workspace, 'create it')
  assert.equal(first.isError, false)

  await fake.forgetSessions()
  const second = await runTurn(runtime, team, member, workspace, 'after the loss')
  assert.equal(second.sessionLost, true, 'a failed --resume must be reported as a lost session')
  assert.equal(second.created, true, 'the replacement session is created with --session-id')
  assert.notEqual(second.sessionId, record.loomSessionId, 'the replacement session id is new')
  assert.equal(second.isError, false, `the recovered turn still runs: ${second.text}`)

  const calls = await fake.calls()
  assert.equal(calls[1].argv[5], '--resume')
  assert.equal(calls[2].argv[5], '--session-id')
  assert.equal(calls[2].argv[6], second.sessionId)

  const after = await readLoomRecord(join(workspace, STATE_DIR, 'loom-team'), 'worker')
  assert.equal(after?.loomSessionId, second.sessionId)
  assert.equal(after?.sessionLost, true)
  assert.equal(after?.runs, 1, 'the replacement session starts its run count over')

  const inbox = await readFile(join(workspace, STATE_DIR, 'loom-team', 'inbox', 'captain.jsonl'), 'utf8')
  assert.match(inbox, /Loom session lost for member/)
  assert.equal(inbox.includes(record.loomSessionId), true, 'the notice names the lost session')
  const transcript = await readFile(loomTranscriptPath(join(workspace, STATE_DIR, 'loom-team'), 'worker'), 'utf8')
  assert.match(transcript, /agent_teams\/session_lost/, 'the loss also survives in the member transcript')
})

test('recovery: a create rejected as "already in use" continues the existing session', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {
    calls: [{ alreadyInUse: true }, { acceptUnknownResume: true }],
  }))
  const workspace = await makeWorkspace(t)
  const { runtime } = installRuntime(t, fake, workspace)
  const member = makeMember()
  const team = makeTeam(member)
  const record = await runtime.prepareMember({ team, member, workspace, bridgeSessionId: 'bridge-1' })

  const outcome = await runTurn(runtime, team, member, workspace, 'continue me')
  assert.equal(outcome.isError, false, `already-in-use recovery failed: ${outcome.text}`)
  assert.equal(outcome.created, false, 'a session that already exists is not created twice')
  assert.equal(outcome.sessionLost, false, 'already-in-use is not a lost session')
  const calls = await fake.calls()
  assert.equal(calls[0].argv[5], '--session-id')
  assert.equal(calls[1].argv[5], '--resume', 'the retry must resume the live session')
  assert.equal(calls[1].argv[6], record.loomSessionId)
})

test('interrupt: the run lock blocks a second turn and the interrupt kills the process group', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, { hang: true }))
  const workspace = await makeWorkspace(t)
  const { runtime } = installRuntime(t, fake, workspace)
  const member = makeMember()
  const team = makeTeam(member)
  await runtime.prepareMember({ team, member, workspace, bridgeSessionId: 'bridge-1' })

  const pending = runTurn(runtime, team, member, workspace, 'long turn')
  await waitFor(async () => (await fake.calls()).length === 1, { timeoutMs: 5_000 })
  const lock = JSON.parse(await readFile(artifact(workspace, 'worker.lock'), 'utf8'))
  assert.equal(lock.pid, process.pid, 'the lock is bound to the host process that owns the turn')
  const [running] = await fake.calls()
  const loomPid = running.pid
  assert.equal(isPidAlive(loomPid), true, 'the fake loom is running before the interrupt')

  await assert.rejects(
    runTurn(runtime, team, member, workspace, 'parallel turn'),
    /a Loom turn is already running for member "worker"/,
    'a second concurrent turn must be refused by the per-member lock',
  )

  assert.equal(runtime.interrupt('bridge-1'), true, 'an active bridge turn must be interruptible')
  const outcome = await pending
  assert.equal(outcome.isError, true, 'an interrupted turn is an error outcome')
  assert.equal(runtime.interrupt('bridge-1'), false, 'interrupting an idle bridge is a no-op')

  const after = await readLoomRecord(join(workspace, STATE_DIR, 'loom-team'), 'worker')
  assert.equal(after?.lastRun?.status, 'aborted')
  assert.match(after?.lastRun?.error ?? '', /aborted/)
  await waitFor(() => !isPidAlive(loomPid), { timeoutMs: 8_000 })
  await assert.rejects(stat(artifact(workspace, 'worker.lock')), /ENOENT/, 'the lock is released after an interrupt')

  // The member is usable again on the next turn. An interrupted turn never
  // returned a session id, so `runs` stays 0 and the next turn retries the
  // create call with the same reserved uuid (Loom has nothing to resume yet).
  assert.equal(after?.runs, 0, 'an aborted turn must not count as a confirmed session')
  await fake.setScenario({})
  await fake.resetCalls()
  const next = await runTurn(runtime, team, member, workspace, 'after interrupt')
  assert.equal(next.isError, false, `the member must recover after an interrupt: ${next.text}`)
  const [retried] = await fake.calls()
  assert.equal(retried.argv[5], '--session-id', 'the turn after an interrupt retries the create call')
  assert.equal(retried.argv[6], after?.loomSessionId, 'the retry keeps the reserved Loom session id')
})

test('timeout: a turn past its budget is killed and recorded as timeout', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, { hang: true }))
  const workspace = await makeWorkspace(t)
  const { runtime } = installRuntime(t, fake, workspace, { turnTimeoutMs: 1_200 })
  const member = makeMember()
  const team = makeTeam(member)
  await runtime.prepareMember({ team, member, workspace, bridgeSessionId: 'bridge-1' })

  const startedAt = Date.now()
  const outcome = await runTurn(runtime, team, member, workspace, 'hang forever')
  const elapsed = Date.now() - startedAt
  assert.equal(outcome.isError, true)
  assert.ok(elapsed < 8_000, `the timeout must settle without waiting out the 5s kill grace (took ${elapsed}ms)`)
  const after = await readLoomRecord(join(workspace, STATE_DIR, 'loom-team'), 'worker')
  assert.equal(after?.lastRun?.status, 'timeout')
  assert.match(after?.lastRun?.error ?? '', /timed out after 1200ms/)
})

test('errors: a crashing loom surfaces stderr in the recorded error', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {
    calls: [{ exit: 2, stderr: 'fake loom crashed: permission denied' }],
  }))
  const workspace = await makeWorkspace(t)
  const { runtime } = installRuntime(t, fake, workspace)
  const member = makeMember()
  const team = makeTeam(member)
  await runtime.prepareMember({ team, member, workspace, bridgeSessionId: 'bridge-1' })

  const outcome = await runTurn(runtime, team, member, workspace, 'boom')
  assert.equal(outcome.isError, true)
  assert.equal(outcome.text, '(no output)', 'a crash without a result event reports the placeholder text')
  const after = await readLoomRecord(join(workspace, STATE_DIR, 'loom-team'), 'worker')
  assert.equal(after?.lastRun?.status, 'error')
  assert.equal(after?.lastRun?.exitCode, 2)
  assert.match(after?.lastRun?.error ?? '', /fake loom crashed: permission denied/)
})

test('sweep: locks left by a crashed host are detected, killed and cleared', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {}))
  const workspace = await makeWorkspace(t)
  const teamDir = join(workspace, STATE_DIR, 'loom-team')
  const { runtime } = installRuntime(t, fake, workspace)
  const member = makeMember()
  await runtime.prepareMember({ team: makeTeam(member), member, workspace, bridgeSessionId: 'bridge-1' })

  const deadPid = 999_999
  await writeFile(artifact(workspace, 'worker.lock'), JSON.stringify({ pid: deadPid, runId: 'run-x', startedAt: 1 }))
  const stale = await findStaleLoomLocks(teamDir)
  assert.deepEqual(stale.map(lock => lock.member), ['worker'], 'a dead pid marks the lock stale')
  assert.equal(stale[0].pid, deadPid)

  await writeFile(artifact(workspace, 'worker.lock'), JSON.stringify({ pid: deadPid, runId: 'run-x', startedAt: 1 }))
  const killed = await runtime.sweepOrphans(workspace)
  assert.equal(killed, 0, 'an already-dead group cannot be killed again')
  await assert.rejects(stat(artifact(workspace, 'worker.lock')), /ENOENT/, 'the stale lock is removed')
})

test('argv: the exec contract carries permission mode, model and MCP injection', () => {
  const create = loomExecArgs({
    create: true,
    sessionId: 's',
    prompt: 'hi',
    permissionMode: 'bypassPermissions',
    model: 'glm-5.4',
    mcpConfigPath: '/tmp/mcp.json',
  })
  assert.deepEqual(create, [
    'exec', '--output-format', 'stream-json', '--permission-mode', 'bypassPermissions',
    '--model', 'glm-5.4', '--mcp-config', '/tmp/mcp.json', '--strict-mcp-config',
    '--session-id', 's', 'hi',
  ], 'the prompt must stay the last positional argument')
  const resume = loomExecArgs({ create: false, sessionId: 's', prompt: 'hi', permissionMode: 'default' })
  assert.deepEqual(resume, ['exec', '--output-format', 'stream-json', '--permission-mode', 'default', '--resume', 's', 'hi'])
})

/**
 * Minimal Harness host, enough for spawnMember/deliverToMember routing.
 * @param workspace - cwd handed to the bridge.
 * @param started - receives every start/followup/sendMessage call.
 */
function fakeHost(workspace, started) {
  const warnings = []
  const host = {
    subagents: {
      list: () => ['fake'],
      getProvider: () => ({ prepareContinuable: () => {}, capabilities: { persona: true, toolFilter: true } }),
      startContinuable: async spec => {
        started.push({ kind: 'start', spec })
        return { childId: 'bridge-child' }
      },
      followup: async (parent, childId, content, options) => {
        started.push({ kind: 'followup', parent, childId, content, options })
      },
      sendMessage: async (sender, targetId, content, options) => {
        started.push({ kind: 'sendMessage', sender, targetId, content, options })
      },
    },
    logger: { warn: message => warnings.push(message) },
    agents: { get: () => undefined },
  }
  return { host, warnings, workspace }
}

/**
 * Records the team state the spawn path persisted.
 * @param workspace - repo workspace.
 */
async function readTeamFile(workspace) {
  try {
    return JSON.parse(await readFile(join(workspace, STATE_DIR, 'loom-team', 'team.json'), 'utf8'))
  } catch {
    return undefined
  }
}

test('spawn (loom): the bridge child gets loom_exec only and the Loom record is persisted before the id', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {}))
  const workspace = await makeWorkspace(t)
  const { runtime } = installRuntime(t, fake, workspace)
  const member = makeMember()
  const team = makeTeam(member)
  const started = []
  const { host, warnings } = fakeHost(workspace, started)
  const captain = { id: 'captain-1', session: { header: { cwd: workspace } } }
  const selections = { withPending: (_parentId, _label, _selection, run) => run() }

  await spawnMember(
    host, { provider: 'fake', maxDepth: 1 }, selections,
    { provider: 'bailian', model: 'glm-5.4' }, captain, team, member, STATE_DIR, new AbortController().signal,
  )
  assert.equal(member.id, 'bridge-child', 'the bridge child id becomes member.id')

  const [spawned] = started.filter(entry => entry.kind === 'start')
  assert.equal(spawned.spec.provider, 'fake')
  assert.equal(spawned.spec.request.persona, loomBridgePersona(team, member), 'the bridge persona is the forwarding prompt')
  assert.deepEqual(spawned.spec.request.toolFilter.allow, ['loom_exec'], 'the bridge may only call loom_exec')
  assert.equal(spawned.spec.request.toolFilter.deny.includes('agent_teams_create'), true, 'captain-only tools are denied in the bridge')

  const record = await readLoomRecord(join(workspace, STATE_DIR, 'loom-team'), 'worker')
  assert.equal(record?.bridgeSessionId, 'bridge-child', 'the record is written for the spawned bridge')
  assert.equal(record?.loomSessionId, member.loomSessionId, 'the Loom session id is mirrored onto the member row')
  assert.equal(member.runtimeSetup, undefined, 'a legacy host has no runtimeSetup to carry the bridge persona')
  assert.deepEqual(warnings, [], 'a healthy spawn warns about nothing')

  // The member row that the store persisted must carry the Loom session id.
  const persisted = await readTeamFile(workspace)
  if (persisted !== undefined) {
    assert.equal(persisted.members[0].loomSessionId, record.loomSessionId)
  }
})

test('spawn (loom): an unwritable Loom record fails loud and leaves the member unspawned', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {}))
  const workspace = await makeWorkspace(t)
  const { runtime } = installRuntime(t, fake, workspace)
  const member = makeMember()
  const team = makeTeam(member)
  const started = []
  const { host } = fakeHost(workspace, started)
  const captain = { id: 'captain-1', session: { header: { cwd: workspace } } }
  const selections = { withPending: (_parentId, _label, _selection, run) => run() }

  // A corrupt record is the cheapest way to make prepareMember fail after the
  // bridge started: the spawn must not hand the captain a bridge that cannot
  // reach a Loom session.
  await mkdir(artifact(workspace, '.'), { recursive: true })
  await writeFile(artifact(workspace, 'worker.json'), '{ not json')
  await assert.rejects(
    spawnMember(host, { provider: 'fake', maxDepth: 1 }, selections, { provider: 'bailian', model: 'glm-5.4' }, captain, team, member, STATE_DIR, new AbortController().signal),
    /could not prepare the Loom session for member "worker"/,
  )
  assert.equal(member.id, '', 'a member whose Loom session could not be prepared stays unspawned')
  assert.equal(started.filter(entry => entry.kind === 'start').length, 1, 'the bridge start is attempted exactly once')
})

test('spawn (dsh): the default backend keeps the legacy persona and creates no Loom files', async t => {
  const fake = useFakeLoom(t, await createFakeLoom(t, {}))
  const workspace = await makeWorkspace(t)
  installRuntime(t, fake, workspace, { memberBackend: 'dsh' })
  const member = makeMember()
  const team = makeTeam(member)
  delete team.memberBackend
  const started = []
  const { host } = fakeHost(workspace, started)
  const captain = { id: 'captain-1', session: { header: { cwd: workspace } } }
  const selections = { withPending: (_parentId, _label, _selection, run) => run() }

  assert.equal(isLoomBackend(team, 'dsh'), false, 'a team without memberBackend is a dsh team by default')
  assert.equal(activeLoomRuntime()?.isLoomTeam(team), false)

  await spawnMember(host, { provider: 'fake', maxDepth: 1 }, selections, { provider: 'bailian', model: 'glm-5.4' }, captain, team, member, STATE_DIR, new AbortController().signal)
  const [spawned] = started
  assert.equal(member.id, 'bridge-child')
  assert.equal(member.loomSessionId, undefined, 'a dsh member has no Loom session')
  assert.match(spawned.spec.request.persona, /multi-agent team "Loom test team"/)
  assert.doesNotMatch(spawned.spec.request.persona, /bridge session/, 'the dsh path must not use the Loom bridge persona')
  assert.equal(spawned.spec.request.toolFilter.allow, undefined, 'the legacy filter is deny-only; dsh members never get a loom_exec allow list')
  assert.equal(spawned.spec.request.toolFilter.deny.includes('agent_teams_create'), true, 'members keep the captain-only deny list')
  await assert.rejects(stat(artifact(workspace, 'worker.json')), /ENOENT/, 'no Loom record is written for a dsh member')
})

test('delivery: queue and steer stay on the bridge child and failures are reported', async t => {
  const workspace = await makeWorkspace(t)
  const started = []
  const { host, warnings } = fakeHost(workspace, started)
  const captain = { id: 'captain-1', session: { header: { cwd: workspace } } }

  assert.equal(await deliverToMember(host, captain, 'bridge-child', 'task: do the thing', new AbortController().signal, 'queue'), true)
  const queued = started.find(entry => entry.kind === 'followup')
  assert.equal(queued.childId, 'bridge-child', 'queue delivery targets the Loom member bridge child')
  assert.equal(queued.content[0].text, 'task: do the thing')
  assert.equal(queued.options.source.kind, 'agent-teams')

  assert.equal(await deliverToMember(host, captain, 'bridge-child', 'steer: hurry', new AbortController().signal, 'steer'), true)
  const steered = started.find(entry => entry.kind === 'sendMessage')
  assert.equal(steered.targetId, 'bridge-child')
  assert.equal(steered.content[0].text, 'steer: hurry')

  const failing = {
    ...host,
    subagents: {
      ...host.subagents,
      followup: async () => { throw new Error('member gone') },
    },
  }
  assert.equal(await deliverToMember(failing, captain, 'bridge-child', 'lost', new AbortController().signal, 'queue'), false)
  assert.match(warnings.at(-1) ?? '', /prompt delivery to member bridge-child failed: Error: member gone/)
})
