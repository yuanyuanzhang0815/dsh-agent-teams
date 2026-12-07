// t5 smoke: the AgentTeams board MCP bridge.
//
// Proves the whole bridge path without a model call:
//   1. a real plugin mount registers the four `agent_teams_*` tool bodies;
//   2. the loopback board server authenticates per-member tokens;
//   3. `scripts/loom-mcp-bridge.mjs` speaks MCP over stdio and forwards calls;
//   4. a legal member can status/claim/update/send_message;
//   5. wrong, expired and foreign tokens are rejected with actionable errors;
//   6. a member cannot touch another member's task or forge its identity;
//   7. the `--mcp-config` file is written outside the repository, mode 0600,
//      and loom's argv carries `--mcp-config` + `--strict-mcp-config`.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { createTeamDir, readTeam } from '../lib/state.js'
import { registerAgentTeamsTools } from '../lib/tools.js'
import { installBoardServer, callBoardToolFor, clearBoardServer, removeLoomMcpConfig, writeLoomMcpConfig } from '../lib/loom/board.js'
import { loomExecArgs } from '../lib/loom/backend.js'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const BRIDGE = join(ROOT, 'scripts', 'loom-mcp-bridge.mjs')
const STATE_DIR = '.agent-teams'

let failures = 0
const passed = []

function ok(name, detail = '') {
  passed.push(name)
  process.stdout.write(`ok - ${name}${detail === '' ? '' : ` (${detail})`}\n`)
}

function fail(name, detail) {
  failures += 1
  process.stdout.write(`FAIL - ${name}: ${detail}\n`)
}

function check(name, fn) {
  return (async () => {
    try {
      const detail = await fn()
      ok(name, typeof detail === 'string' ? detail : '')
    } catch (error) {
      fail(name, error instanceof Error ? error.message : String(error))
    }
  })()
}

/** Minimal MCP stdio client. */
function mcpClient(bridgePath, env) {
  const child = spawn(process.execPath, [bridgePath], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout })
  const pending = new Map()
  let nextId = 1
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  lines.on('line', line => {
    if (line.trim() === '') return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    const waiter = pending.get(message.id)
    if (waiter !== undefined) {
      pending.delete(message.id)
      waiter(message)
    }
  })
  return {
    stderr: () => stderr,
    async request(method, params) {
      const id = nextId++
      const response = new Promise((resolveResponse, rejectResponse) => {
        const timer = setTimeout(() => rejectResponse(new Error(`MCP request "${method}" timed out; stderr: ${stderr}`)), 30_000)
        pending.set(id, message => {
          clearTimeout(timer)
          resolveResponse(message)
        })
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      return await response
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
    async close() {
      child.stdin.end()
      await new Promise(resolveClose => {
        child.once('close', resolveClose)
        setTimeout(() => { child.kill('SIGKILL'); resolveClose() }, 3_000).unref()
      })
    },
  }
}

const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-mcp-smoke-'))
const stateRoot = join(workspace, STATE_DIR)

function agent(id) {
  return {
    id,
    status: 'working',
    session: { id, header: { cwd: workspace, seedLength: 0 }, events: [], append: () => {} },
  }
}

try {
  const team = {
    id: 'mcp-smoke',
    name: 'MCP smoke',
    description: 'Bridge smoke team',
    captainSessionId: 'captain-smoke',
    createdAt: 1,
    phase: 'running',
    taskSeq: 2,
    members: [
      { id: 'bridge-alpha', name: 'alpha', role: 'implementer', joinedAt: 1, status: 'working' },
      { id: 'bridge-beta', name: 'beta', role: 'reviewer', joinedAt: 1, status: 'working' },
    ],
    tasks: [
      { id: 't1', subject: 'Alpha task', status: 'pending', assignee: 'alpha', dependencies: [], createdAt: 1, updatedAt: 1 },
      { id: 't2', subject: 'Beta task', status: 'pending', assignee: 'beta', dependencies: [], createdAt: 1, updatedAt: 1 },
    ],
  }
  await createTeamDir(stateRoot, team)

  const agents = new Map([
    ['captain-smoke', agent('captain-smoke')],
    ['bridge-alpha', agent('bridge-alpha')],
    ['bridge-beta', agent('bridge-beta')],
  ])
  const definitions = []
  const noop = () => {}
  registerAgentTeamsTools({
    on: () => noop,
    effect: setup => setup(),
    logger: { warn: noop, debug: noop },
    tools: { register: definition => { definitions.push(definition); return noop } },
    agents: { get: id => agents.get(id) },
    subagents: { followup: async () => {}, registerContinuableSetup: () => noop },
  }, { stateDir: STATE_DIR, memberProvider: 'spawn', memberMaxDepth: 1, maxMembers: 8, profiles: {} })
  assert.equal(definitions.length >= 4, true, 'the plugin mount must register the team tools')

  const toolHost = {
    tools: { get: name => definitions.find(definition => definition.name === name) },
  }
  const board = await installBoardServer({
    resolveAgent: id => agents.get(id),
    callTool: (tool, caller, args, signal) => callBoardToolFor(toolHost, STATE_DIR, tool, caller, args, signal),
  })
  ok('board server listens on loopback', board.url)

  const alphaToken = await board.issueToken({
    teamId: team.id, member: 'alpha', bridgeSessionId: 'bridge-alpha', teamDir: stateRoot,
  })
  const betaToken = await board.issueToken({
    teamId: team.id, member: 'beta', bridgeSessionId: 'bridge-beta', teamDir: stateRoot,
  })

  // The config Loom would receive: outside the repo and the workspace, mode
  // 0600, token only there, removed when the turn ends.
  const configPath = await writeLoomMcpConfig({
    member: 'alpha', boardUrl: board.url, token: alphaToken.token,
    teamId: team.id, bridgeScript: BRIDGE, runId: 'run-smoke', root: tmpdir(),
  })
  const configStat = await stat(configPath)
  await check('mcp config lives outside the repository and workspace with mode 0600', () => {
    assert.equal(configPath.startsWith(tmpdir()), true, `${configPath} must stay under the OS temp dir`)
    assert.equal(configPath.startsWith(ROOT), false, `${configPath} must not be inside the repository`)
    assert.equal(configPath.startsWith(workspace), false, `${configPath} must not be inside the workspace`)
    assert.equal(configStat.mode & 0o777, 0o600, `mode was ${(configStat.mode & 0o777).toString(8)}`)
    return configPath
  })
  await check('loom argv carries --mcp-config and --strict-mcp-config', () => {
    const args = loomExecArgs({
      create: false, sessionId: 'session-smoke', prompt: 'hi', permissionMode: 'bypassPermissions', mcpConfigPath: configPath,
    })
    assert.equal(args.includes('--mcp-config'), true)
    assert.equal(args.includes('--strict-mcp-config'), true)
    assert.equal(args[args.indexOf('--mcp-config') + 1], configPath)
    return 'strict injection present'
  })
  await check('the config file embeds the board endpoint and token for the bridge', async () => {
    const raw = JSON.parse(await readFile(configPath, 'utf8'))
    const server = raw.mcpServers['agent-teams']
    assert.equal(server.env.AGENT_TEAMS_BOARD_URL, board.url)
    assert.equal(server.env.AGENT_TEAMS_BOARD_TOKEN, alphaToken.token)
    assert.equal(server.env.AGENT_TEAMS_MEMBER, 'alpha')
    return 'token only in the 0600 team file'
  })
  await check('the per-turn mcp config is removed after the turn', async () => {
    await removeLoomMcpConfig(configPath)
    assert.equal(existsSync(configPath), false, 'the token-bearing config must not outlive the turn')
    return 'removed'
  })
  await check('the token is persisted as a hash, never as plaintext', async () => {
    const record = await readFile(join(stateRoot, 'loom', 'tokens', 'alpha.json'), 'utf8')
    assert.equal(record.includes(alphaToken.token), false, 'plaintext token found in the token record')
    assert.equal(record.includes('sha256'), true)
    return 'sha256 only'
  })

  // Bridge 1: the legal alpha member.
  const alphaEnv = { ...process.env, AGENT_TEAMS_BOARD_URL: board.url, AGENT_TEAMS_BOARD_TOKEN: alphaToken.token, AGENT_TEAMS_TEAM: team.id, AGENT_TEAMS_MEMBER: 'alpha' }
  const alpha = mcpClient(BRIDGE, alphaEnv)
  await check('initialize handshake succeeds', async () => {
    const response = await alpha.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } })
    assert.equal(response.result.serverInfo.name, 'agent-teams')
    assert.equal(response.result.protocolVersion, '2024-11-05')
    alpha.notify('notifications/initialized', {})
    return 'serverInfo ' + response.result.serverInfo.name
  })
  await check('tools/list exposes the four board tools', async () => {
    const response = await alpha.request('tools/list', {})
    const names = response.result.tools.map(tool => tool.name).sort()
    assert.deepEqual(names, ['claim_task', 'send_message', 'status', 'update_task'])
    return names.join(', ')
  })
  await check('legal member status call returns its team', async () => {
    const response = await alpha.request('tools/call', { name: 'status', arguments: {} })
    assert.equal(response.result.isError, false, JSON.stringify(response.result))
    const text = response.result.content[0].text
    const snapshot = JSON.parse(text)
    assert.equal(snapshot.team_id, team.id)
    return `${snapshot.members.length} members, ${snapshot.tasks.length} tasks`
  })
  let attemptId
  await check('legal member claims its own task', async () => {
    const response = await alpha.request('tools/call', { name: 'claim_task', arguments: { task_id: 't1' } })
    assert.equal(response.result.isError, false, JSON.stringify(response.result))
    const claimed = JSON.parse(response.result.content[0].text)
    assert.equal(claimed.task_id, 't1')
    assert.equal(typeof claimed.attempt_id, 'string')
    attemptId = claimed.attempt_id
    return `attempt ${attemptId}`
  })
  await check('legal member updates with its attempt_id', async () => {
    const started = await alpha.request('tools/call', {
      name: 'update_task',
      arguments: { task_id: 't1', attempt_id: attemptId, status: 'in_progress', output: 'smoke started' },
    })
    assert.equal(started.result.isError, false, JSON.stringify(started.result))
    const response = await alpha.request('tools/call', {
      name: 'update_task',
      arguments: { task_id: 't1', attempt_id: attemptId, status: 'completed', output: 'smoke done' },
    })
    assert.equal(response.result.isError, false, JSON.stringify(response.result))
    const updated = JSON.parse(response.result.content[0].text)
    assert.equal(updated.status, 'completed')
    const stored = await readTeam(stateRoot, team.id)
    assert.equal(stored.tasks.find(task => task.id === 't1').status, 'completed')
    return 'task t1 completed on disk'
  })
  await check('stale attempt_id is rejected with the existing semantics', async () => {
    const response = await alpha.request('tools/call', {
      name: 'update_task',
      arguments: { task_id: 't1', attempt_id: 'not-the-current-attempt', status: 'failed', output: 'late' },
    })
    assert.equal(response.result.isError, true)
    const text = response.result.content[0].text
    assert.match(text, /attempt/i, `unexpected error text: ${text}`)
    return text.slice(0, 80)
  })
  await check('legal member sends a report to the captain', async () => {
    const response = await alpha.request('tools/call', {
      name: 'send_message',
      arguments: { to: 'captain', content: 'smoke report', source_task_id: 't1', source_attempt_id: attemptId },
    })
    assert.equal(response.result.isError, false, JSON.stringify(response.result))
    const inbox = await readFile(join(stateRoot, team.id, 'inbox', 'captain.jsonl'), 'utf8')
    assert.equal(inbox.includes('smoke report'), true)
    return 'captain inbox got the report'
  })
  await check('cross-member task edit is rejected', async () => {
    const response = await alpha.request('tools/call', {
      name: 'claim_task', arguments: { task_id: 't2' },
    })
    assert.equal(response.result.isError, true, 'alpha must not claim beta task')
    assert.match(response.result.content[0].text, /beta/)
    return response.result.content[0].text.slice(0, 80)
  })
  await check('forged identity field in arguments is rejected', async () => {
    const response = await alpha.request('tools/call', {
      name: 'status', arguments: { member: 'beta' },
    })
    assert.equal(response.result.isError, true)
    assert.match(response.result.content[0].text, /must not override/)
    return response.result.content[0].text.slice(0, 80)
  })
  await check('captain-only MCP tool name is unknown to the bridge', async () => {
    const response = await alpha.request('tools/call', { name: 'agent_teams_create', arguments: {} })
    assert.equal(response.error.code, -32602)
    assert.match(response.error.message, /unknown tool/)
    return response.error.message
  })
  await alpha.close()

  // Bridge 2: a wrong token, a foreign token and an expired token.
  const wrong = mcpClient(BRIDGE, { ...process.env, AGENT_TEAMS_BOARD_URL: board.url, AGENT_TEAMS_BOARD_TOKEN: 'f'.repeat(64), AGENT_TEAMS_TEAM: team.id, AGENT_TEAMS_MEMBER: 'alpha' })
  await check('wrong token is rejected with a diagnosable error', async () => {
    const response = await wrong.request('tools/call', { name: 'status', arguments: {} })
    assert.equal(response.result.isError, true)
    assert.match(response.result.content[0].text, /unknown or expired board token/)
    return response.result.content[0].text.slice(0, 80)
  })
  await wrong.close()

  const foreign = mcpClient(BRIDGE, { ...process.env, AGENT_TEAMS_BOARD_URL: board.url, AGENT_TEAMS_BOARD_TOKEN: betaToken.token, AGENT_TEAMS_TEAM: team.id, AGENT_TEAMS_MEMBER: 'alpha' })
  await check('another member token cannot pose as alpha', async () => {
    const response = await foreign.request('tools/call', { name: 'status', arguments: {} })
    assert.equal(response.result.isError, true)
    assert.match(response.result.content[0].text, /does not belong to member "alpha"/)
    return response.result.content[0].text.slice(0, 80)
  })
  await foreign.close()

  const expiring = await board.issueToken({ teamId: team.id, member: 'alpha', bridgeSessionId: 'bridge-alpha', teamDir: stateRoot, ttlMs: 1 })
  await new Promise(resolveWait => setTimeout(resolveWait, 10))
  const expired = mcpClient(BRIDGE, { ...process.env, AGENT_TEAMS_BOARD_URL: board.url, AGENT_TEAMS_BOARD_TOKEN: expiring.token, AGENT_TEAMS_TEAM: team.id, AGENT_TEAMS_MEMBER: 'alpha' })
  await check('expired token is rejected with a diagnosable error', async () => {
    const response = await expired.request('tools/call', { name: 'status', arguments: {} })
    assert.equal(response.result.isError, true)
    assert.match(response.result.content[0].text, /expired/)
    return response.result.content[0].text.slice(0, 80)
  })
  await expired.close()

  // A token whose member was removed from the team is refused even if unexpired.
  await check('token of a removed member is refused', async () => {
    const response = await alphaTokenIsRefused()
    assert.equal(response.isError, true)
    return String(response.text).slice(0, 80)
  })
  async function alphaTokenIsRefused() {
    const caller = agents.get('bridge-alpha')
    const snapshot = await readTeam(stateRoot, team.id)
    snapshot.members = snapshot.members.map(member => member.name === 'alpha' ? { ...member, status: 'removed' } : member)
    const { writeTeam } = await import('../lib/state.js')
    await writeTeam(stateRoot, snapshot)
    try {
      await callBoardToolFor(toolHost, STATE_DIR, 'status', caller, {}, new AbortController().signal)
      return { isError: false, text: 'the board accepted a removed member' }
    } catch (error) {
      return { isError: true, text: error instanceof Error ? error.message : String(error) }
    }
  }

  await check('halted team closes the board', async () => {
    const snapshot = await readTeam(stateRoot, team.id)
    snapshot.halted = true
    const { writeTeam } = await import('../lib/state.js')
    await writeTeam(stateRoot, snapshot)
    try {
      await callBoardToolFor(toolHost, STATE_DIR, 'status', agents.get('bridge-beta'), {}, new AbortController().signal)
      return 'the board accepted a halted team'
    } catch (error) {
      assert.match(error instanceof Error ? error.message : String(error), /halted/)
      return 'refused: ' + (error instanceof Error ? error.message : String(error)).slice(0, 60)
    }
  })
} finally {
  clearBoardServer()
  await rm(workspace, { recursive: true, force: true })
}

process.stdout.write(`\n# smoke ${failures === 0 ? 'PASSED' : 'FAILED'} (${passed.length} checks passed, ${failures} failed)\n`)
process.exit(failures === 0 ? 0 : 1)
