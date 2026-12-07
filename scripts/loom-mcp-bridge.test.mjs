// The AgentTeams MCP board bridge, exercised over real stdio and loopback HTTP.
//
// No Loom login and no model call: a fake Harness host mounts the real plugin
// tools, the real board server authenticates per-member tokens, and
// `scripts/loom-mcp-bridge.mjs` speaks MCP to it. Scenarios are named in the
// subtest titles so a failure identifies the boundary that broke.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

if (!existsSync(new URL('../lib/loom/board.js', import.meta.url))) {
  throw new Error('agent-teams: loom tests run against lib/ — run `pnpm build` first (the tests are wired into `pnpm verify`)')
}
const { createTeamDir, readTeam, writeTeam } = await import('../lib/state.js')
const { registerAgentTeamsTools } = await import('../lib/tools.js')
const {
  installBoardServer, callBoardToolFor, clearBoardServer, writeLoomMcpConfig,
} = await import('../lib/loom/board.js')

const STATE_DIR = '.agent-teams'
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const BRIDGE = join(ROOT, 'scripts', 'loom-mcp-bridge.mjs')

/**
 * Minimal MCP stdio client (same protocol shape Loom speaks).
 * @param env - environment for the bridge child.
 */
function mcpClient(env) {
  const child = spawn(process.execPath, [BRIDGE], { env, stdio: ['pipe', 'pipe', 'pipe'] })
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
        const timer = setTimeout(() => rejectResponse(new Error(`MCP request "${method}" timed out; bridge stderr: ${stderr}`)), 30_000)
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

test('Loom MCP board bridge: stdio + loopback HTTP, no Loom login', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-loom-mcp-'))
  const stateRoot = join(workspace, STATE_DIR)
  /** @type {Awaited<ReturnType<typeof installBoardServer>> | undefined} */
  let board
  t.after(async () => {
    // `clearBoardServer()` only drops the module reference; the listening
    // socket must be closed explicitly or the test process never exits.
    await board?.close()
    clearBoardServer()
    await rm(workspace, { recursive: true, force: true })
  })

  const team = {
    id: 'loom-mcp',
    name: 'Loom MCP test',
    description: 'Token and board boundaries',
    captainSessionId: 'captain-1',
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

  const agent = id => ({
    id,
    status: 'working',
    session: { id, header: { cwd: workspace, seedLength: 0 }, events: [], append: () => {} },
  })
  const agents = new Map([
    ['captain-1', agent('captain-1')],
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
  const toolHost = {
    tools: { get: name => definitions.find(definition => definition.name === name) },
  }
  board = await installBoardServer({
    resolveAgent: id => agents.get(id),
    callTool: (tool, caller, args, signal) => callBoardToolFor(toolHost, STATE_DIR, tool, caller, args, signal),
  })

  const alphaToken = await board.issueToken({ teamId: team.id, member: 'alpha', bridgeSessionId: 'bridge-alpha', teamDir: stateRoot })
  const betaToken = await board.issueToken({ teamId: team.id, member: 'beta', bridgeSessionId: 'bridge-beta', teamDir: stateRoot })
  const configPath = await writeLoomMcpConfig({
    member: 'alpha', boardUrl: board.url, token: alphaToken.token, teamId: team.id, bridgeScript: BRIDGE, runId: 'run-bridge-test',
  })

  /** Bridge env for one member identity. */
  const envFor = (member, token) => ({
    ...process.env,
    AGENT_TEAMS_BOARD_URL: board.url,
    AGENT_TEAMS_BOARD_TOKEN: token,
    AGENT_TEAMS_TEAM: team.id,
    AGENT_TEAMS_MEMBER: member,
  })

  /** Run one bridge session against the board. */
  async function withBridge(member, token, body) {
    const client = mcpClient(envFor(member, token))
    try {
      return await body(client)
    } finally {
      await client.close()
    }
  }

  let attemptId

  await t.test('the board is reachable on loopback', () => {
    assert.match(board.url, /^http:\/\/127\.0\.0\.1:\d+\/rpc$/, `unexpected board url ${board.url}`)
  })

  await t.test('the MCP config lives outside the repository and workspace with mode 0600 and carries the token', async () => {
    assert.equal(configPath.startsWith(tmpdir()), true, `${configPath} must stay under the OS temp dir`)
    assert.equal(configPath.startsWith(workspace), false, `${configPath} must not be inside the workspace`)
    assert.equal(configPath.startsWith(ROOT), false, `${configPath} must not be inside the repository`)
    assert.equal((await stat(configPath)).mode & 0o777, 0o600)
    const config = JSON.parse(await readFile(configPath, 'utf8'))
    const server = config.mcpServers['agent-teams']
    assert.equal(server.env.AGENT_TEAMS_BOARD_URL, board.url)
    assert.equal(server.env.AGENT_TEAMS_BOARD_TOKEN, alphaToken.token)
    assert.equal(server.env.AGENT_TEAMS_MEMBER, 'alpha')
    assert.equal(server.command, process.execPath, 'the server is started with the running node')
    assert.equal(server.args[0], BRIDGE)
  })

  await t.test('the token record stores a sha256 hash, never the plaintext token', async () => {
    const record = await readFile(join(stateRoot, 'loom', 'tokens', 'alpha.json'), 'utf8')
    assert.equal(record.includes(alphaToken.token), false, 'plaintext token found in the token record')
    assert.match(record, /sha256/)
  })

  await t.test('initialize handshake returns the agent-teams server info', async () => {
    await withBridge('alpha', alphaToken.token, async client => {
      const response = await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
      assert.equal(response.result.serverInfo.name, 'agent-teams')
      assert.equal(response.result.protocolVersion, '2024-11-05')
      client.notify('notifications/initialized', {})
    })
  })

  await t.test('tools/list exposes exactly the four board tools', async () => {
    await withBridge('alpha', alphaToken.token, async client => {
      const response = await client.request('tools/list', {})
      const names = response.result.tools.map(tool => tool.name).sort()
      assert.deepEqual(names, ['claim_task', 'send_message', 'status', 'update_task'])
    })
  })

  await t.test('legal member status call returns its team snapshot', async () => {
    await withBridge('alpha', alphaToken.token, async client => {
      const response = await client.request('tools/call', { name: 'status', arguments: {} })
      assert.equal(response.result.isError, false, JSON.stringify(response.result))
      const snapshot = JSON.parse(response.result.content[0].text)
      assert.equal(snapshot.team_id, team.id)
      assert.equal(snapshot.members.length, 2)
    })
  })

  await t.test('legal member claims its own task and gets an attempt id', async () => {
    await withBridge('alpha', alphaToken.token, async client => {
      const response = await client.request('tools/call', { name: 'claim_task', arguments: { task_id: 't1' } })
      assert.equal(response.result.isError, false, JSON.stringify(response.result))
      const claimed = JSON.parse(response.result.content[0].text)
      assert.equal(claimed.task_id, 't1')
      assert.equal(typeof claimed.attempt_id, 'string')
      attemptId = claimed.attempt_id
    })
  })

  await t.test('legal member advances its task with the attempt id', async () => {
    await withBridge('alpha', alphaToken.token, async client => {
      const started = await client.request('tools/call', {
        name: 'update_task',
        arguments: { task_id: 't1', attempt_id: attemptId, status: 'in_progress', output: 'started' },
      })
      assert.equal(started.result.isError, false, JSON.stringify(started.result))
      const completed = await client.request('tools/call', {
        name: 'update_task',
        arguments: { task_id: 't1', attempt_id: attemptId, status: 'completed', output: 'done' },
      })
      assert.equal(completed.result.isError, false, JSON.stringify(completed.result))
      assert.equal(JSON.parse(completed.result.content[0].text).status, 'completed')
      const stored = await readTeam(stateRoot, team.id)
      assert.equal(stored.tasks.find(task => task.id === 't1').status, 'completed')
    })
  })

  await t.test('a stale attempt id is rejected with the existing attempt semantics', async () => {
    await withBridge('alpha', alphaToken.token, async client => {
      const response = await client.request('tools/call', {
        name: 'update_task',
        arguments: { task_id: 't1', attempt_id: 'not-the-current-attempt', status: 'failed', output: 'late' },
      })
      assert.equal(response.result.isError, true)
      assert.match(response.result.content[0].text, /attempt/i)
    })
  })

  await t.test('a member report reaches the captain inbox', async () => {
    await withBridge('alpha', alphaToken.token, async client => {
      const response = await client.request('tools/call', {
        name: 'send_message',
        arguments: { to: 'captain', content: 'mcp report', source_task_id: 't1', source_attempt_id: attemptId },
      })
      assert.equal(response.result.isError, false, JSON.stringify(response.result))
      const inbox = await readFile(join(stateRoot, team.id, 'inbox', 'captain.jsonl'), 'utf8')
      assert.match(inbox, /mcp report/)
    })
  })

  await t.test('a member cannot claim another member task', async () => {
    await withBridge('alpha', alphaToken.token, async client => {
      const response = await client.request('tools/call', { name: 'claim_task', arguments: { task_id: 't2' } })
      assert.equal(response.result.isError, true, 'alpha must not claim beta task')
      assert.match(response.result.content[0].text, /beta/)
    })
  })

  await t.test('a forged identity argument is rejected', async () => {
    await withBridge('alpha', alphaToken.token, async client => {
      const response = await client.request('tools/call', { name: 'status', arguments: { member: 'beta' } })
      assert.equal(response.result.isError, true)
      assert.match(response.result.content[0].text, /must not override/)
    })
  })

  await t.test('captain-only tool names are unknown to the bridge', async () => {
    await withBridge('alpha', alphaToken.token, async client => {
      const response = await client.request('tools/call', { name: 'agent_teams_create', arguments: {} })
      assert.equal(response.error.code, -32602)
      assert.match(response.error.message, /unknown tool/)
    })
  })

  await t.test('a wrong token is rejected with a diagnosable error', async () => {
    await withBridge('alpha', 'f'.repeat(64), async client => {
      const response = await client.request('tools/call', { name: 'status', arguments: {} })
      assert.equal(response.result.isError, true)
      assert.match(response.result.content[0].text, /unknown or expired board token/)
    })
  })

  await t.test('another member token cannot pose as alpha', async () => {
    await withBridge('alpha', betaToken.token, async client => {
      const response = await client.request('tools/call', { name: 'status', arguments: {} })
      assert.equal(response.result.isError, true)
      assert.match(response.result.content[0].text, /does not belong to member "alpha"/)
    })
  })

  await t.test('an expired token is rejected', async () => {
    const expiring = await board.issueToken({ teamId: team.id, member: 'alpha', bridgeSessionId: 'bridge-alpha', teamDir: stateRoot, ttlMs: 1 })
    await new Promise(resolveWait => setTimeout(resolveWait, 10))
    await withBridge('alpha', expiring.token, async client => {
      const response = await client.request('tools/call', { name: 'status', arguments: {} })
      assert.equal(response.result.isError, true)
      assert.match(response.result.content[0].text, /expired/)
    })
  })

  await t.test('a token of a removed member is refused', async () => {
    const snapshot = await readTeam(stateRoot, team.id)
    snapshot.members = snapshot.members.map(member => (member.name === 'alpha' ? { ...member, status: 'removed' } : member))
    await writeTeam(stateRoot, snapshot)
    await withBridge('alpha', alphaToken.token, async client => {
      const response = await client.request('tools/call', { name: 'status', arguments: {} })
      assert.equal(response.result.isError, true, 'the board accepted a removed member')
      assert.match(response.result.content[0].text, /removed|active member|current team/)
    })
  })

  await t.test('a halted team closes the board', async () => {
    const snapshot = await readTeam(stateRoot, team.id)
    snapshot.halted = true
    await writeTeam(stateRoot, snapshot)
    await assert.rejects(
      callBoardToolFor(toolHost, STATE_DIR, 'status', agents.get('bridge-beta'), {}, new AbortController().signal),
      /halted/,
    )
  })
})
