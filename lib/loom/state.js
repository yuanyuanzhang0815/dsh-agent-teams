/**
 * Durable per-member Loom bookkeeping inside the team state directory.
 *
 * One member has exactly one record under `.agent-teams/<team>/loom/`, next to
 * the existing `team.json` / `inbox/` files. The record is the single source of
 * truth for the Loom session id, the run lock and the last-run outcome; the
 * DSH bridge session id is mirrored into `team.json` (`member.id`) because that
 * is the Harness-side identity.
 *
 * Files (all inside `.agent-teams/<team>/loom/`):
 * - `<member>.json` — durable member ↔ Loom-session mapping (0600)
 * - `<member>.lock` — run guard with the owning pid and pgid (0600)
 * - `<member>.events.jsonl` — append-only stream-json transcript
 * @module dsh-agent-teams/loom/state
 */
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sanitizeKey } from "../state.js";
import { isPidAlive } from "./process.js";
/** Directory holding one team's Loom files. */
export function loomDir(stateRoot) {
    return join(stateRoot, 'loom');
}
/** Path of one member's record file. */
export function loomRecordPath(stateRoot, member) {
    return join(loomDir(stateRoot), `${sanitizeKey(member)}.json`);
}
/** Path of one member's run lock. */
export function loomLockPath(stateRoot, member) {
    return join(loomDir(stateRoot), `${sanitizeKey(member)}.lock`);
}
/** Path of one member's stream-json transcript. */
export function loomTranscriptPath(stateRoot, member) {
    return join(loomDir(stateRoot), `${sanitizeKey(member)}.events.jsonl`);
}
/** Ensure the per-team Loom directory exists. */
export async function ensureLoomDir(stateRoot) {
    const dir = loomDir(stateRoot);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Read one member record.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param member - member name.
 * @returns the record, or undefined when the member was never prepared.
 * @throws when the file exists but is not a valid record.
 */
export async function readLoomRecord(stateRoot, member) {
    const path = loomRecordPath(stateRoot, member);
    let raw;
    try {
        raw = await readFile(path, 'utf8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return undefined;
        throw error;
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new Error(`agent-teams: Loom member record ${path} is not valid JSON; delete it to re-create the Loom session`);
    }
    if (!isRecord(parsed) || parsed['version'] !== 1 || typeof parsed['loomSessionId'] !== 'string') {
        throw new Error(`agent-teams: Loom member record ${path} is not a supported record (version 1)`);
    }
    return parsed;
}
/** Read one member record synchronously (spawn path). */
export function readLoomRecordSync(stateRoot, member) {
    const path = loomRecordPath(stateRoot, member);
    if (!existsSync(path))
        return undefined;
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed) || parsed['version'] !== 1 || typeof parsed['loomSessionId'] !== 'string') {
        throw new Error(`agent-teams: Loom member record ${path} is not a supported record (version 1)`);
    }
    return parsed;
}
/**
 * Atomically write one member record with 0600 permissions.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param record - record to persist.
 */
export async function writeLoomRecord(stateRoot, record) {
    const dir = await ensureLoomDir(stateRoot);
    const path = join(dir, `${sanitizeKey(record.member)}.json`);
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, path);
    await chmod(path, 0o600).catch(() => undefined);
}
/**
 * Append one stream-json line to the transcript with 0600 permissions.
 * Best effort: a transcript write failure must never fail the turn.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param member - member name.
 * @param line - raw stdout line.
 */
export async function appendLoomTranscriptLine(stateRoot, member, line) {
    const path = loomTranscriptPath(stateRoot, member);
    try {
        await ensureLoomDir(stateRoot);
        const handle = await open(path, 'a', 0o600);
        try {
            await handle.appendFile(`${line}\n`);
        }
        finally {
            await handle.close();
        }
    }
    catch {
        // Diagnostics only; the turn result is already reported through the tool.
    }
}
/**
 * Append a structured bookkeeping event (turn start/end) to the transcript.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param member - member name.
 * @param event - event payload.
 */
export async function appendLoomTurnMarker(stateRoot, member, event) {
    await ensureLoomDir(stateRoot);
    await appendLoomTranscriptLine(stateRoot, member, JSON.stringify(event));
}
/**
 * Acquire the per-member run lock.
 *
 * The lock is a file (cross-process on one machine) plus the in-process pid
 * check: a live owner pid means a turn is already running and the caller must
 * not start a second one. A dead pid or an expired `startedAt` is stale and is
 * taken over, which is how a crashed host recovers without a duplicate turn.
 * @param stateRoot - resolved `.agent-teams` root.
 * @param member - member name.
 * @param meta - owner identification.
 * @returns the held lock.
 * @throws when another live process owns the member's turn.
 */
export async function acquireLoomLock(stateRoot, member, meta) {
    await ensureLoomDir(stateRoot);
    const path = loomLockPath(stateRoot, member);
    const payload = JSON.stringify({
        pid: process.pid,
        runId: meta.runId,
        bridgeSessionId: meta.bridgeSessionId,
        startedAt: Date.now(),
        timeoutMs: meta.timeoutMs,
    });
    const stale = await readStaleLock(path, meta.timeoutMs);
    if (stale !== undefined && stale) {
        await rm(path, { force: true });
    }
    try {
        await writeFile(path, payload, { flag: 'wx', mode: 0o600 });
    }
    catch (error) {
        if (error.code === 'EEXIST') {
            throw new Error(`agent-teams: a Loom turn is already running for member "${member}"; wait for it or interrupt the member first`);
        }
        throw error;
    }
    let released = false;
    return {
        path,
        release: async () => {
            if (released)
                return;
            released = true;
            await rm(path, { force: true }).catch(() => undefined);
        },
    };
}
/**
 * Whether an existing lock file belongs to a dead or expired owner.
 * @returns undefined when no lock exists, true when stale, false when live.
 */
async function readStaleLock(path, timeoutMs) {
    let raw;
    try {
        raw = await readFile(path, 'utf8');
    }
    catch {
        return undefined;
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return true;
    }
    if (!isRecord(parsed))
        return true;
    const pid = parsed['pid'];
    const startedAt = parsed['startedAt'];
    if (typeof pid !== 'number' || !isPidAlive(pid))
        return true;
    if (typeof startedAt === 'number' && Date.now() - startedAt > timeoutMs * 2)
        return true;
    return false;
}
/**
 * Scan one team's Loom locks and report the stale ones (crashed host).
 * @param stateRoot - resolved `.agent-teams` root.
 * @returns stale locks, oldest first; the caller kills the groups and clears them.
 */
export async function findStaleLoomLocks(stateRoot) {
    const dir = loomDir(stateRoot);
    let names;
    try {
        names = await readdir(dir);
    }
    catch {
        return [];
    }
    const stale = [];
    for (const name of names) {
        if (!name.endsWith('.lock'))
            continue;
        const path = join(dir, name);
        let parsed;
        try {
            parsed = JSON.parse(await readFile(path, 'utf8'));
        }
        catch {
            await rm(path, { force: true });
            continue;
        }
        if (!isRecord(parsed))
            continue;
        const pid = parsed['pid'];
        if (typeof pid === 'number' && !isPidAlive(pid)) {
            stale.push({
                member: name.slice(0, -'.lock'.length),
                pid,
                ...(typeof parsed['runId'] === 'string' ? { runId: parsed['runId'] } : {}),
                ...(typeof parsed['startedAt'] === 'number' ? { startedAt: parsed['startedAt'] } : {}),
            });
            await rm(path, { force: true });
        }
    }
    return stale;
}
