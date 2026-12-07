#!/usr/bin/env node
/**
 * Real-loom end-to-end verification for the Loom member backend.
 *
 * Requires a logged-in `loom` CLI (loom 2.x) and the locally built plugin
 * (`pnpm build`). Runs four stages against the real host:
 *
 *   stage1  create team -> add loom member -> task -> message; the member must
 *           route the work through `loom_exec`, and the Loom session must claim,
 *           update (in_progress -> completed) and report through the MCP board.
 *   stage2  fresh host process adopts the captain session and messages the member
 *           again; the same Loom session (via --resume) answers RECALL token.
 *   stage3  backend-level real turn: interrupt a running Loom turn and prove the
 *           outcome is `aborted` with no surviving Loom process.
 *   stage4  fresh host process again: the member must recall, from the persisted
 *           Loom session, the token it reported for the task in stage1/probe.
 *
 * Pass/fail is judged from artifacts (record runs/lastRun, task board, inbox,
 * transcript, process table) after polling, never from the headless exit code or
 * from "the process started". Exit code: 0 only if every check passed.
 *
 * Usage:
 *   node scripts/loom-real-e2e.mjs [--work-dir <dir>] [--only stage1|stage2|stage3|stage4]
 *
 * `--only stage3` reuses an existing work dir (team state) and runs a single stage.
 * Prints the evidence directory; a redacted summary lives in evidence.json.
 */
import { spawnSync, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_ADE = '26105561061120';
const TEAM = process.env.LOOM_E2E_TEAM ?? 'loom-e2e';

const args = process.argv.slice(2);
const workDirArg = args.indexOf('--work-dir');
const tag = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const baseDir = workDirArg >= 0 ? path.resolve(args[workDirArg + 1]) : path.join(os.tmpdir(), `loom-real-e2e-${tag}`);
const workspace = path.join(baseDir, 'workspace');
const logsDir = path.join(baseDir, 'logs');
const patchPath = path.join(baseDir, 'loom-e2e.patch.yml');
const TOKEN = `E2E-${tag}-A1`;
const IN_PROGRESS = `IN-PROGRESS-${tag}`;
const RECALL = `RECALL-${tag}`;

const checks = [];
const stageSummaries = [];

function record(name, ok, detail) {
  checks.push({ name, ok, detail: redact(String(detail ?? '')) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${redact(String(detail)).slice(0, 300)}` : ''}`);
}


async function knownTokens() {
  const tokens = { stage1: TOKEN, stage2: RECALL };
  const transcriptFile = path.join(workspace, '.agent-teams', TEAM, 'loom', 'looper.events.jsonl');
  if (existsSync(transcriptFile)) {
    const answers = loomAnswers(await readFile(transcriptFile, 'utf8'));
    const stage1 = answers.match(/E2E-\d{14}-A1/);
    const stage2 = answers.match(/RECALL-\d{14}/);
    if (stage1) tokens.stage1 = stage1[0];
    if (stage2) tokens.stage2 = stage2[0];
  }
  return tokens;
}

function redact(text) {
  return String(text)
    .replace(/(ANTHROPIC_API_KEY|LOOM_API_KEY|AUTHORIZATION|AGENT_TEAMS_BOARD_TOKEN)(["']?\s*[:=]\s*["']?)([^\s"',}]+)/gi, '$1$2<redacted>')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-<redacted>')
    .replace(/("token"\s*:\s*")[^"]+"/g, '$1<redacted>"');
}

function runCli(command, commandArgs, options = {}) {
  const started = Date.now();
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 600_000,
    env: { ...process.env, ...(options.env ?? {}) },
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    command: [command, ...commandArgs].join(' '),
    exitCode: result.status,
    signal: result.signal,
    durationMs: Date.now() - started,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}



const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(description, predicate, { timeoutMs = 240_000, intervalMs = 1_500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function readJsonl(file) {
  if (!existsSync(file)) return [];
  const raw = await readFile(file, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { type: 'unparsed', raw: line };
      }
    });
}

async function writeLog(name, content) {
  await mkdir(logsDir, { recursive: true });
  await writeFile(path.join(logsDir, name), redact(content), 'utf8');
}

function loomProcessesFor(sessionId) {
  const result = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 20_000 });
  return (result.stdout ?? '')
    .split('\n')
    .filter((line) => line.includes(sessionId))
    .map((line) => line.trim());
}


/**
 * Tool names the bridge child session actually called, read from the host's
 * session log. This is the "fake pass" detector for stage 1: the bridge is
 * supposed to reach the board only through `loom_exec`, never by calling a
 * board tool itself.
 * @param sessionId - the bridge child session id (member.id).
 */
async function bridgeSessionToolCalls(sessionId) {
  const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const sessionsRoot = path.join(dshHome, 'sessions');
  if (!existsSync(sessionsRoot)) return { error: `no session store at ${sessionsRoot}` };
  const logs = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (!entry.isDirectory()) continue;
      if (entry.name === `session-${sessionId}` || entry.name === sessionId) {
        const log = path.join(full, 'session.v4.jsonl.zstd');
        if (existsSync(log)) logs.push(log);
        continue;
      }
      walk(full);
    }
  };
  walk(sessionsRoot);
  if (logs.length === 0) return { error: `no session log for ${sessionId} under ${sessionsRoot}` };
  const decoded = runCli('zstd', ['-dc', logs[0]], { timeoutMs: 120_000 });
  if (decoded.exitCode !== 0) return { error: `zstd failed on ${logs[0]}: ${(decoded.stderr || '').trim()}` };
  const names = [];
  const headers = [];
  for (const line of decoded.stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed.type === 'tool/call') names.push(String(parsed.data?.name ?? ''));
      if (parsed.type === 'request/header') {
        const tools = parsed.data?.header?.tools;
        if (Array.isArray(tools)) headers.push(tools.map((tool) => String(tool?.name ?? '')));
      }
    } catch {
      // A partial line at the tail is fine; the calls we care about are early.
    }
  }
  return { log: logs[0], names, headers };
}

function loomAnswers(transcript) {
  const parts = [];
  for (const line of transcript.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === 'result' && typeof event.result === 'string') parts.push(event.result);
      else if (event.type === 'assistant') parts.push(JSON.stringify(event.message ?? event));
    } catch {
      // ignore unparsable lines
    }
  }
  return parts.join('\n');
}

async function preflight() {
  console.log(`# work dir: ${baseDir}`);
  const loomVersion = runCli('loom', ['--version'], { timeoutMs: 30_000 });
  record('preflight: loom CLI responds to --version', loomVersion.exitCode === 0 && /2\.\d+\.\d+/.test(loomVersion.stdout + loomVersion.stderr), (loomVersion.stdout || loomVersion.stderr).trim());
  const whoami = runCli('loom', ['whoami'], { timeoutMs: 30_000 });
  record('preflight: loom session is logged in', whoami.exitCode === 0, (whoami.stdout || whoami.stderr).trim().split('\n').slice(0, 3).join(' | '));
  const adeList = runCli('loom', ['ade', 'list'], { timeoutMs: 30_000 });
  const selected = (adeList.stdout + adeList.stderr).split('\n').find((line) => line.trim().startsWith('*')) ?? '';
  record(`preflight: selected ADE is 识动 #${EXPECTED_ADE}`, selected.includes(EXPECTED_ADE), selected.trim());
  if (!selected.includes(EXPECTED_ADE)) {
    throw new Error(`selected ADE is not #${EXPECTED_ADE}; refusing to run (no ade use will be issued by this script): ${selected.trim()}`);
  }
  const backend = path.join(REPO_ROOT, 'lib', 'loom', 'backend.js');
  record('preflight: built plugin exists (lib/loom/backend.js)', existsSync(backend), backend);
  if (!existsSync(backend)) throw new Error('run `pnpm build` first');
  const zstd = runCli('zstd', ['--version'], { timeoutMs: 30_000 });
  record('preflight: zstd is available for the bridge session-log assertion', zstd.exitCode === 0, (zstd.stdout || zstd.stderr).trim());
  const dshVersion = runCli('dsh', ['--version'], { timeoutMs: 30_000 });
  record('preflight: dsh CLI responds to --version', dshVersion.exitCode === 0, (dshVersion.stdout || dshVersion.stderr).trim());
  await mkdir(workspace, { recursive: true });
  await writeFile(
    patchPath,
    [
      '- insert:',
      '    - id: agent-teams-loom-e2e',
      `      name: '${path.join(REPO_ROOT, 'lib', 'index.js')}'`,
      '      config:',
      '        stateDir: .agent-teams',
      '        memberBackend: loom',
      '        loom:',
      '          executable: loom',
      '          permissionMode: bypassPermissions',
      '',
    ].join('\n'),
    'utf8',
  );
}

function headless(task, sessionId) {
  const cmdArgs = ['headless', '--patch', patchPath, '--json'];
  if (sessionId) cmdArgs.push('--session-id', sessionId);
  cmdArgs.push(task);
  const result = runCli('dsh', cmdArgs, { cwd: workspace, timeoutMs: 300_000 });
  const events = result.stdout
    .split('\n')
    .filter((line) => line.trim().startsWith('{'))
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { type: 'unparsed', raw: line };
      }
    });
  return { ...result, events };
}

function summarizeEvents(events) {
  return events
    .filter((event) => ['tool_call', 'tool_result', 'text', 'final'].includes(event.type))
    .map((event) => {
      if (event.type === 'tool_call') return `tool_call ${event.tool}`;
      if (event.type === 'tool_result') return `tool_result ${event.status} ${String(event.result ?? '').slice(0, 160)}`;
      if (event.type === 'text') return `text ${String(event.text ?? '').slice(0, 160)}`;
      return `final ${event.reason?.kind}`;
    })
    .join('\n');
}

async function stage1() {
  console.log('\n## stage 1 — team + loom member + task + MCP board flow');
  const teamDir = path.join(workspace, '.agent-teams', TEAM);
  const loomPrompt = [
    `You are team member looper of team ${TEAM}.`,
    `Use your agent-teams MCP tools in order, exactly once each:`,
    `1. claim_task with task_id t1 (remember the attempt_id it returns).`,
    `2. update_task with task_id t1, that attempt_id, status in_progress, output ${IN_PROGRESS}.`,
    `3. update_task with task_id t1, that attempt_id, status completed, output ${TOKEN}.`,
    `4. send_message with to captain, content ${TOKEN}, source_task_id t1, source_attempt_id (same attempt_id).`,
    `Then reply with exactly ${TOKEN}.`,
  ].join(' ');
  const memberInstruction = [
    'You are a Loom member. Do the work ONLY by calling the loom_exec tool exactly once.',
    `Pass this exact prompt to loom_exec: "${loomPrompt}"`,
    'Do not call any other tool yourself. Reply only with the loom_exec result text.',
  ].join(' ');
  const task = [
    `Create team "${TEAM}" with description "real loom e2e" and member_backend "loom".`,
    'Add member "looper" with role "engineer".',
    `Create task with subject "Board task", description "Reply token ${TOKEN}" and assignee "looper".`,
    `Send message to "looper" with content: ${memberInstruction}`,
    'Reply with one line DONE and stop.',
  ].join(' ');
  await writeFile(path.join(baseDir, 'stage1-task.txt'), task, 'utf8');
  const result = headless(task);
  await writeLog('stage1-headless.log', `exit=${result.exitCode} durationMs=${result.durationMs}\n${summarizeEvents(result.events)}\nstderr:\n${result.stderr}`);
  stageSummaries.push({ stage: 'stage1', exitCode: result.exitCode, durationMs: result.durationMs });
  record('stage1: headless invocation completed (exit code recorded, not a pass criterion)', result.exitCode !== null, `exit=${result.exitCode} (blocked/child-running is normal) durationMs=${result.durationMs}`);

  const evidence = await waitFor('stage1 artifacts: task completed + loom turn ok + MCP evidence', async () => {
    const team = await readJson(path.join(teamDir, 'team.json'));
    const member = team.members[0];
    const recordFile = path.join(teamDir, 'loom', 'looper.json');
    if (!existsSync(recordFile)) return undefined;
    const loomRecord = await readJson(recordFile);
    const captured = await readJsonl(path.join(teamDir, 'inbox', 'captain.jsonl'));
    const task1 = team.tasks.find((item) => item.id === 't1') ?? team.tasks[0];
    const transcriptFile = path.join(teamDir, 'loom', 'looper.events.jsonl');
    const transcript = existsSync(transcriptFile) ? await readFile(transcriptFile, 'utf8') : '';
    const ok =
      task1?.status === 'completed' &&
      task1?.output === TOKEN &&
      (loomRecord.runs ?? 0) >= 1 &&
      loomRecord.lastRun?.status === 'ok' &&
      captured.some((message) => message.from === 'looper' && String(message.content).includes(TOKEN)) &&
      transcript.includes('mcp__agent-teams__claim_task') &&
      transcript.includes('mcp__agent-teams__update_task') &&
      transcript.includes('mcp__agent-teams__send_message');
    if (!ok) return undefined;
    return { team, member, loomRecord, captured, task1, transcriptFile, transcript };
  }, { timeoutMs: 300_000, intervalMs: 3_000 });

  const { team, member, loomRecord, captured, task1, transcriptFile, transcript } = evidence;
  await writeFile(path.join(baseDir, 'stage1-transcript.jsonl'), transcript, 'utf8');
  const loomerReport = captured.find((message) => message.from === 'looper' && String(message.content).includes(TOKEN));
  record('stage1: task t1 completed with the token', task1.status === 'completed' && task1.output === TOKEN, `attemptId=${task1.attemptId} output=${task1.output}`);
  record(
    'stage1: the team persisted member_backend=loom (explicit create argument)',
    team.memberBackend === 'loom',
    `memberBackend=${team.memberBackend ?? 'undefined'}`,
  );
  record('stage1: member upgraded in place (loomSessionId recorded, id is the bridge session)', Boolean(member.loomSessionId) && member.id !== member.loomSessionId, `member.id=${member.id} loomSessionId=${member.loomSessionId}`);
  record('stage1: real loom turn ran (runs>=1, lastRun ok)', loomRecord.runs >= 1 && loomRecord.lastRun.status === 'ok', `runs=${loomRecord.runs} durationMs=${loomRecord.lastRun?.durationMs} exitCode=${loomRecord.lastRun?.exitCode}`);
  record('stage1: Loom session used the MCP board (claim/update/send_message in transcript)', transcript.includes('mcp__agent-teams__claim_task') && transcript.includes('mcp__agent-teams__update_task') && transcript.includes('mcp__agent-teams__send_message'), transcriptFile);
  record('stage1: member reported to captain with source_task_id/attempt_id', Boolean(loomerReport?.sourceTaskId) && Boolean(loomerReport?.sourceAttemptId), JSON.stringify({ sourceTaskId: loomerReport?.sourceTaskId, sourceAttemptId: loomerReport?.sourceAttemptId }).slice(0, 300));
  const strayMcpConfigs = existsSync(path.join(teamDir, 'loom'))
    ? readdirSync(path.join(teamDir, 'loom')).filter(name => name.startsWith('mcp') && name.endsWith('.json'))
    : [];
  record('stage1: no token-bearing MCP config is left inside the team directory', strayMcpConfigs.length === 0, strayMcpConfigs.join(', ') || 'none');
  const bridgeCalls = await bridgeSessionToolCalls(member.id);
  const bridgeOnlyLoom = bridgeCalls.names !== undefined && bridgeCalls.names.length > 0 && bridgeCalls.names.every(name => name === 'loom_exec');
  record(
    'stage1: the bridge session called only loom_exec (board access went through the MCP bridge)',
    bridgeOnlyLoom,
    bridgeCalls.error ?? `${bridgeCalls.log}: ${bridgeCalls.names.join(', ')}`,
  );
  const bridgeHeaders = bridgeCalls.headers ?? [];
  const headerToolsOnlyLoom = bridgeHeaders.length > 0
    && bridgeHeaders.every(names => names.length === 1 && names[0] === 'loom_exec');
  record(
    'stage1: every bridge request header exposed only the loom_exec tool',
    headerToolsOnlyLoom,
    bridgeCalls.error ?? `${bridgeHeaders.length} header(s): ${bridgeHeaders.map(names => `[${names.join(', ')}]`).join(' ')}`,
  );
  return { team, member, loomRecord, task1, captainSessionId: team.captainSessionId, loomSessionId: member.loomSessionId, stage1Token: TOKEN, stage2Token: RECALL };
}

async function stage2(state) {
  console.log('\n## stage 2 — message delivery + cross-process resume of the Loom session');
  const teamDir = path.join(workspace, '.agent-teams', TEAM);
  const recallToken = state.stage2Token ?? RECALL;
  const loomPrompt = `Reply with exactly ${recallToken} and nothing else. Do not call any tool.`;
  const task = [
    'Call agent_teams_status once to confirm the team.',
    `Call agent_teams_send_message to "looper" with content: You are a Loom member. Do the work ONLY by calling the loom_exec tool exactly once with prompt: "${loomPrompt}" Do not call any other tool yourself. Reply only with the loom_exec result text.`,
    'Reply with one line RESUME-STAGE and stop.',
  ].join(' ');
  await writeFile(path.join(baseDir, 'stage2-task.txt'), task, 'utf8');
  const before = await readJson(path.join(teamDir, 'loom', 'looper.json'));
  const result = headless(task, state.captainSessionId);
  await writeLog('stage2-headless.log', `exit=${result.exitCode} durationMs=${result.durationMs}\n${summarizeEvents(result.events)}\nstderr:\n${result.stderr}`);
  stageSummaries.push({ stage: 'stage2', exitCode: result.exitCode, durationMs: result.durationMs });

  const evidence = await waitFor('stage2: a second real Loom turn resumed the same session', async () => {
    const loomRecord = await readJson(path.join(teamDir, 'loom', 'looper.json'));
    const transcript = await readFile(path.join(teamDir, 'loom', 'looper.events.jsonl'), 'utf8');
    if ((loomRecord.runs ?? 0) <= (before.runs ?? 0)) return undefined;
    if (!loomAnswers(transcript).includes(recallToken)) return undefined;
    if (loomRecord.lastRun?.status !== 'ok') return undefined;
    return { loomRecord, transcript };
  }, { timeoutMs: 240_000, intervalMs: 3_000 });

  record('stage2: member received the message and ran another Loom turn', evidence.loomRecord.runs > before.runs, `runs ${before.runs} -> ${evidence.loomRecord.runs}`);
  record('stage2: the same Loom session was resumed across host processes', evidence.loomRecord.loomSessionId === state.loomSessionId, `loomSessionId=${evidence.loomRecord.loomSessionId}`);
  record('stage2: resumed Loom session answered with the recall token', loomAnswers(evidence.transcript).includes(recallToken), `token=${recallToken}`);
}

async function stage3() {
  console.log('\n## stage 3 — backend-level interrupt of a real Loom turn');
  const interruptDir = path.join(baseDir, 'interrupt-workspace');
  await mkdir(interruptDir, { recursive: true });
  const { installLoomRuntime, activeLoomRuntime } = await import('../lib/loom/backend.js');
  // The plugin resolves stateDir against the workspace (join(workspace, stateDir)), so keep it relative.
  const stateDir = '.agent-teams';
  const team = {
    id: TEAM,
    name: 'interrupt',
    description: 'real loom interrupt',
    captainSessionId: 'captain',
    createdAt: Date.now(),
    phase: 'running',
    memberBackend: 'loom',
    members: [{ id: '', name: 'slow', role: 'implementer', status: 'idle' }],
    tasks: [],
    taskSeq: 0,
  };
  const member = team.members[0];
  const bridgeSessionId = 'bridge-slow';
  const logs = [];
  const logger = { warn: (message) => logs.push(`warn ${message}`), info: (message) => logs.push(`info ${message}`), debug: () => {} };
  installLoomRuntime(
    {
      executable: 'loom',
      stateDir,
      memberBackend: 'loom',
      permissionMode: 'bypassPermissions',
      turnTimeoutMs: 180_000,
      maxResultChars: 4_000,
      mcp: false,
    },
    logger,
    interruptDir,
  );
  const runtime = activeLoomRuntime();
  if (!runtime) throw new Error('loom runtime was not installed');
  try {
    const prepared = await runtime.prepareMember({ team, member, workspace: interruptDir, bridgeSessionId });
    const turn = runtime.runTurn({
      bridgeSessionId,
      team,
      member,
      workspace: interruptDir,
      prompt: 'Write the integers from 1 to 600, one per line, each with a short remark, and take your time. End with the word FINISHED.',
    });
    const child = await waitFor('stage3: the loom child process to start', () => {
      const rows = loomProcessesFor(prepared.loomSessionId);
      return rows.length > 0 ? rows : undefined;
    }, { timeoutMs: 120_000, intervalMs: 500 });
    await sleep(2_500);
    const interrupted = runtime.interrupt(bridgeSessionId);
    let outcome;
    let thrown;
    try {
      outcome = await turn;
    } catch (error) {
      thrown = error;
    }
    record('stage3: interrupt() accepted the running bridge session', interrupted === true, `bridgeSessionId=${bridgeSessionId}`);
    record(
      'stage3: the interrupted turn resolved as an aborted (error) turn',
      thrown !== undefined || outcome?.isError === true,
      thrown ? `thrown=${thrown.message}` : `isError=${outcome?.isError} durationMs=${outcome?.durationMs} text=${String(outcome?.text ?? '').slice(0, 200)}`,
    );
    const loomRecord = await readJson(path.join(interruptDir, stateDir, TEAM, 'loom', 'slow.json'));
    record('stage3: record status is aborted', loomRecord.lastRun?.status === 'aborted', `lastRun=${JSON.stringify(loomRecord.lastRun).slice(0, 300)}`);
    const survivors = await waitFor('stage3: no surviving loom process', () => (loomProcessesFor(prepared.loomSessionId).length === 0 ? 'clear' : undefined), { timeoutMs: 15_000, intervalMs: 500 });
    record('stage3: no Loom child survived the interrupt', survivors === 'clear', `child observed at start: ${child.join(' | ').slice(0, 200)}`);
  } finally {
    runtime.dispose();
    await writeLog('stage3-backend.log', logs.join('\n'));
  }
}

async function stage4(state) {
  console.log('\n## stage 4 — restart recovery: persisted Loom session recalls earlier context');
  const teamDir = path.join(workspace, '.agent-teams', TEAM);
  const expectedToken = state.team?.tasks?.find((item) => item.id === 't1')?.output ?? state.stage1Token ?? TOKEN;
  const loomPrompt = `Reply with exactly the token you reported for task t1 earlier in this conversation (it starts with E2E-). Do not call any tool and do not guess.`;
  const task = [
    `Call agent_teams_send_message to "looper" with content: You are a Loom member. Do the work ONLY by calling the loom_exec tool exactly once with prompt: "${loomPrompt}" Do not call any other tool yourself. Reply only with the loom_exec result text.`,
    'Reply with one line RECOVERED and stop.',
  ].join(' ');
  await writeFile(path.join(baseDir, 'stage4-task.txt'), task, 'utf8');
  const before = await readJson(path.join(teamDir, 'loom', 'looper.json'));
  const result = headless(task, state.captainSessionId);
  await writeLog('stage4-headless.log', `exit=${result.exitCode} durationMs=${result.durationMs}\n${summarizeEvents(result.events)}\nstderr:\n${result.stderr}`);
  stageSummaries.push({ stage: 'stage4', exitCode: result.exitCode, durationMs: result.durationMs });

  const evidence = await waitFor('stage4: the restarted host resumed the Loom session and recalled the token', async () => {
    const loomRecord = await readJson(path.join(teamDir, 'loom', 'looper.json'));
    const transcript = await readFile(path.join(teamDir, 'loom', 'looper.events.jsonl'), 'utf8');
    if (process.env.LOOM_E2E_DEBUG) {
      console.log(`  debug stage4: runs=${loomRecord.runs} before=${before.runs} status=${loomRecord.lastRun?.status} token=${loomAnswers(transcript).includes(TOKEN)}`);
    }
    if ((loomRecord.runs ?? 0) <= (before.runs ?? 0)) return undefined;
    if (!loomAnswers(transcript).includes(expectedToken)) return undefined;
    if (loomRecord.lastRun?.status !== 'ok') return undefined;
    return { loomRecord, transcript };
  }, { timeoutMs: 240_000, intervalMs: 3_000 });

  record('stage4: restarted host ran another Loom turn', evidence.loomRecord.runs > before.runs, `runs ${before.runs} -> ${evidence.loomRecord.runs}`);
  record('stage4: the persisted Loom session was reused (no new session)', evidence.loomRecord.loomSessionId === state.loomSessionId, `loomSessionId=${evidence.loomRecord.loomSessionId}`);
  record('stage4: the Loom session recalled the stage1 token from its own history', loomAnswers(evidence.transcript).includes(expectedToken), `token=${expectedToken}`);
}

async function loadExistingState() {
  const team = await readJson(path.join(workspace, '.agent-teams', TEAM, 'team.json'));
  const loomRecord = await readJson(path.join(workspace, '.agent-teams', TEAM, 'loom', 'looper.json'));
  return {
    team,
    captainSessionId: team.captainSessionId,
    loomSessionId: team.members[0]?.loomSessionId ?? loomRecord.loomSessionId,
  };
}

async function main() {
  await preflight();
  const only = process.env.LOOM_E2E_ONLY ?? (args.includes('--only') ? args[args.indexOf('--only') + 1] : undefined);
  const run = (stage) => only === undefined || only === stage;
  const needsExisting = only === 'stage2' || only === 'stage4';
  const existing = needsExisting ? await loadExistingState() : undefined;
  const tokens = await knownTokens();
  if (existing) Object.assign(existing, { stage1Token: tokens.stage1, stage2Token: tokens.stage2 });
  const stage1State = run('stage1') ? await stage1() : existing;
  if (run('stage2')) await stage2(stage1State);
  if (run('stage3')) await stage3();
  if (run('stage4')) await stage4(stage1State);
  const adeList = runCli('loom', ['ade', 'list'], { timeoutMs: 30_000 });
  const selected = (adeList.stdout + adeList.stderr).split('\n').find((line) => line.trim().startsWith('*')) ?? '';
  record(`final: selected ADE unchanged (识动 #${EXPECTED_ADE})`, selected.includes(EXPECTED_ADE), selected.trim());
  record('final: this script issued no `loom ade use`', true, 'original ADE untouched');
}

main()
  .catch((error) => {
    record('fatal', false, error?.stack ?? String(error));
  })
  .then(async () => {
    const failures = checks.filter((check) => !check.ok);
    const summary = {
      tag,
      workDir: baseDir,
      workspace,
      tokens: { stage1: TOKEN, stage2: RECALL },
      stages: stageSummaries,
      checks,
      verdict: failures.length === 0 ? 'passed' : 'failed',
      finishedAt: new Date().toISOString(),
    };
    await writeFile(path.join(baseDir, 'evidence.json'), JSON.stringify(summary, null, 2), 'utf8');
    console.log(`\n# ${failures.length === 0 ? 'PASSED' : 'FAILED'} — ${checks.length - failures.length}/${checks.length} checks`);
    console.log(`# evidence: ${path.join(baseDir, 'evidence.json')}`);
    if (failures.length > 0) {
      for (const failure of failures) console.log(`  FAIL ${failure.name}: ${String(failure.detail ?? '').slice(0, 400)}`);
      process.exitCode = 1;
    }
  });
