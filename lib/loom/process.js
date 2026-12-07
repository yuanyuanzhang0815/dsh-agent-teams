/**
 * One `loom exec` turn: detached process-group launch, tolerant stream-json
 * parsing, timeout/abort cancellation and a bounded result envelope.
 *
 * The Loom member backend runs the real member work in the local `loom` CLI
 * instead of a nested Harness session. This module owns only the process
 * boundary; session bookkeeping lives in {@link ./state.ts} and routing in
 * {@link ./backend.ts}.
 *
 * Cancellation contract (see docs/loom-members-ade-spike.md): the CLI wrapper
 * forwards SIGTERM to its child tree, so a cancelled turn kills the whole
 * process group and escalates to SIGKILL when SIGTERM does not settle. The
 * process is spawned `detached` so it owns its own group even when the Harness
 * itself is a child of a terminal multiplexer.
 * @module dsh-agent-teams/loom/process
 */
import { spawn } from 'node:child_process';
/** Grace period between SIGTERM and SIGKILL for one cancelled turn. */
export const LOOM_KILL_GRACE_MS = 5_000;
/** Most stderr characters retained for diagnostics / error text. */
const STDERR_TAIL_CHARS = 8_192;
/**
 * Run one `loom exec` turn to completion.
 * @param options - executable, argv, cancellation and sinks.
 * @returns the structured turn outcome; never throws for a failed CLI run.
 */
export async function runLoomExec(options) {
    const result = {
        exitCode: null,
        exitSignal: null,
        stderrTail: '',
        events: [],
        resultText: undefined,
        stopReason: undefined,
        isError: false,
        errorsText: undefined,
        sessionId: undefined,
        timedOut: false,
        aborted: false,
        spawnError: undefined,
    };
    if (options.signal?.aborted === true) {
        result.aborted = true;
        return result;
    }
    const child = spawn(options.executable, [...options.args], {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        // stdin stays closed: this backend only sends the positional prompt.
        stdio: ['ignore', 'pipe', 'pipe'],
        // Own process group → cancellation can take down the wrapper *and* the
        // binary it supervises with one killpg.
        detached: true,
        windowsHide: true,
    });
    let settled = false;
    let killTimer;
    let hardKillTimer;
    const killGroup = () => {
        const pid = child.pid;
        if (pid === undefined)
            return;
        if (process.platform === 'win32') {
            child.kill('SIGTERM');
            return;
        }
        try {
            process.kill(-pid, 'SIGTERM');
        }
        catch {
            try {
                child.kill('SIGTERM');
            }
            catch { /* already gone */ }
        }
        hardKillTimer = setTimeout(() => {
            try {
                process.kill(-pid, 'SIGKILL');
            }
            catch { /* already gone */ }
        }, LOOM_KILL_GRACE_MS);
        hardKillTimer.unref?.();
    };
    const onAbort = () => {
        result.aborted = true;
        killGroup();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    killTimer = setTimeout(() => {
        result.timedOut = true;
        killGroup();
    }, Math.max(1_000, options.timeoutMs));
    killTimer.unref?.();
    const stderrChunks = [];
    let stderrLength = 0;
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
        stderrChunks.push(chunk);
        stderrLength += chunk.length;
        while (stderrLength > STDERR_TAIL_CHARS * 2 && stderrChunks.length > 1) {
            stderrLength -= stderrChunks[0]?.length ?? 0;
            stderrChunks.shift();
        }
    });
    let stdoutBuffer = '';
    const handleLine = (line) => {
        const trimmed = line.trim();
        if (trimmed === '')
            return;
        options.onLine?.(trimmed);
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        }
        catch {
            // `json` mode prints a bare token_usage line before the array; a wrapper
            // banner can leak into stdout. Only object events are meaningful.
            return;
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
            return;
        const event = parsed;
        if (typeof event.type !== 'string')
            return;
        result.events.push(event);
        const sessionId = event['session_id'] ?? event['sessionId'];
        if (typeof sessionId === 'string' && sessionId !== '' && sessionId !== 'unknown')
            result.sessionId = sessionId;
        if (event.type === 'result') {
            const text = event['result'];
            if (typeof text === 'string')
                result.resultText = text;
            const stopReason = event['stop_reason'];
            if (typeof stopReason === 'string')
                result.stopReason = stopReason;
            result.isError = event['is_error'] === true;
            const errors = event['errors'];
            if (Array.isArray(errors)) {
                const joined = errors.filter((entry) => typeof entry === 'string').join('\n').trim();
                if (joined !== '')
                    result.errorsText = joined;
            }
            const error = event['error'];
            if (result.isError && result.resultText === undefined && typeof error === 'string')
                result.resultText = error;
        }
        options.onEvent?.(event);
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
        stdoutBuffer += chunk;
        let index = stdoutBuffer.indexOf('\n');
        while (index !== -1) {
            handleLine(stdoutBuffer.slice(0, index));
            stdoutBuffer = stdoutBuffer.slice(index + 1);
            index = stdoutBuffer.indexOf('\n');
        }
    });
    await new Promise((resolve) => {
        child.on('error', (error) => {
            result.spawnError = error.message;
            if (!settled) {
                settled = true;
                resolve();
            }
        });
        child.on('close', (code, signal) => {
            result.exitCode = code;
            result.exitSignal = signal;
            if (!settled) {
                settled = true;
                resolve();
            }
        });
    });
    if (killTimer !== undefined)
        clearTimeout(killTimer);
    if (hardKillTimer !== undefined)
        clearTimeout(hardKillTimer);
    options.signal?.removeEventListener('abort', onAbort);
    if (stdoutBuffer.trim() !== '')
        handleLine(stdoutBuffer);
    if (child.stderr !== null)
        child.stderr.destroy();
    child.stdout?.destroy();
    result.stderrTail = stderrChunks.join('').slice(-STDERR_TAIL_CHARS);
    return result;
}
/** True when the CLI reported that the requested session id does not exist. */
export function isUnknownSession(result) {
    if (result.sessionId !== undefined && result.resultText !== undefined && !result.isError)
        return false;
    const haystack = `${result.stderrTail}\n${result.resultText ?? ''}\n${result.errorsText ?? ''}`;
    return /No conversation found|Session not found|no such session/i.test(haystack);
}
/** True when the CLI rejected `--session-id` because it already exists. */
export function isSessionAlreadyInUse(result) {
    const haystack = `${result.stderrTail}\n${result.resultText ?? ''}\n${result.errorsText ?? ''}`;
    return /already in use|already exists|session .* exists/i.test(haystack);
}
/** Kill every process group recorded by a stale lock (restart recovery). */
export function killProcessGroup(pid) {
    if (!Number.isInteger(pid) || pid <= 1)
        return false;
    if (process.platform === 'win32')
        return false;
    try {
        process.kill(-pid, 'SIGTERM');
    }
    catch {
        return false;
    }
    const timer = setTimeout(() => {
        try {
            process.kill(-pid, 'SIGKILL');
        }
        catch { /* already gone */ }
    }, LOOM_KILL_GRACE_MS);
    timer.unref?.();
    return true;
}
/** True when a pid is still alive (used for stale lock detection). */
export function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 1)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch {
        return false;
    }
}
