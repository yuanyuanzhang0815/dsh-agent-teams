#!/usr/bin/env node
/**
 * AgentTeams board bridge: a zero-dependency MCP stdio server.
 *
 * Loom launches it through `--mcp-config` and talks JSON-RPC 2.0 over stdio.
 * Every `tools/call` is forwarded to the plugin's loopback endpoint, which
 * authenticates the per-member token and applies the same authority rules as
 * the in-process `agent_teams_*` tools.
 *
 * stdout carries protocol messages only; diagnostics go to stderr. The token is
 * read from the environment and never printed.
 */
import { createInterface } from 'node:readline'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'agent-teams', version: '1.0.0' }

const url = process.env.AGENT_TEAMS_BOARD_URL ?? ''
const token = process.env.AGENT_TEAMS_BOARD_TOKEN ?? ''
const team = process.env.AGENT_TEAMS_TEAM ?? ''
const member = process.env.AGENT_TEAMS_MEMBER ?? ''

const TOOLS = [
  {
    name: 'status',
    description: 'Read your team snapshot: members, tasks with statuses and ownership. Use it to decide what to work on next.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'claim_task',
    description: 'Claim a ready task assigned to you and receive the attempt_id required for later updates. A member cannot own two unfinished tasks.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string', description: 'The task id to claim.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'update_task',
    description: 'Update one of your tasks (progress, completion, verdict or review findings). Pass the attempt_id you were given; a stale attempt_id is rejected.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string', description: 'The task id to update.' },
        attempt_id: { type: 'string', description: 'The attempt_id from claim_task for this execution attempt.' },
        status: { type: 'string', description: 'New status: in_progress, completed, failed or cancelled.' },
        output: { type: 'string', description: 'Progress note or final result.' },
        verdict: { type: 'string', description: 'Review verdict for quality-gate tasks: pass, needs_revision or reject.' },
        findings: { type: 'array', items: { type: 'object' }, description: 'Structured review findings.' },
        acceptance_results: { type: 'array', items: { type: 'object' }, description: 'Acceptance evidence items.' },
        commands_run: { type: 'array', items: { type: 'object' }, description: 'Verification commands and their results.' },
        changed_paths: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative paths changed by this work.' },
        evidence_note: { type: 'string', description: 'Append-only supplementary evidence for a finished task.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'send_message',
    description: 'Send a team message to the captain or another member. Include source_task_id and source_attempt_id when reporting on a task.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        to: { type: 'string', description: 'Recipient: "captain" or a member name.' },
        content: { type: 'string', description: 'The message text.' },
        source_task_id: { type: 'string', description: 'Sender task id for a task report.' },
        source_attempt_id: { type: 'string', description: 'Sender attempt id paired with source_task_id.' },
      },
      required: ['to', 'content'],
    },
  },
]

/** Forward one tool call to the plugin endpoint. */
async function forward(tool, args) {
  if (url === '' || token === '') {
    return { ok: false, error: 'the AgentTeams board bridge is not configured (missing AGENT_TEAMS_BOARD_URL/TOKEN)' }
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team, member, token, tool, arguments: args }),
      signal: AbortSignal.timeout(10 * 60 * 1000),
    })
    const payload = await response.json()
    if (payload?.ok === true) return { ok: true, result: payload.result }
    return { ok: false, error: typeof payload?.error === 'string' ? payload.error : `board call failed with HTTP ${response.status}` }
  } catch (error) {
    return { ok: false, error: `could not reach the AgentTeams board endpoint: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** Render a tool result as MCP content. */
function toolContent(result) {
  const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2)
  return [{ type: 'text', text }]
}

/** Handle one JSON-RPC request and return the response (or undefined). */
async function handle(message) {
  const id = message.id
  switch (message.method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: typeof message.params?.protocolVersion === 'string'
            ? message.params.protocolVersion
            : PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      }
    case 'notifications/initialized':
      return undefined
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} }
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
    case 'tools/call': {
      const name = message.params?.name
      const tool = TOOLS.find(candidate => candidate.name === name)
      if (tool === undefined) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool "${String(name)}"` } }
      }
      const args = message.params?.arguments ?? {}
      const outcome = await forward(tool.name, args)
      if (outcome.ok) {
        return { jsonrpc: '2.0', id, result: { content: toolContent(outcome.result), isError: false } }
      }
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: outcome.error }], isError: true } }
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${String(message.method)}` } }
  }
}

/** Serve JSON-RPC lines until stdin closes. */
function serve() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  lines.on('line', line => {
    const trimmed = line.trim()
    if (trimmed === '') return
    void (async () => {
      let message
      try {
        message = JSON.parse(trimmed)
      } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`)
        return
      }
      const response = await handle(message)
      if (response !== undefined) process.stdout.write(`${JSON.stringify(response)}\n`)
    })()
  })
}

serve()
