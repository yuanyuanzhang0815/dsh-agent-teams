/**
 * The `loom_exec` tool: the bridge member's only tool.
 *
 * A Loom-backed member keeps a continuable Harness subagent ("bridge") whose
 * model has no other capability than forwarding the message. The actual work
 * happens in the member's persistent Loom session, which this tool drives.
 * @module dsh-agent-teams/loom/tool
 */
import type { Context } from '@deepseek-ai/cordis';
/** Options of {@link registerLoomExecTool}. */
export interface LoomExecToolOptions {
    /** Configured state directory, relative to the workspace. */
    stateDir: string;
    /** Plugin-level member backend, used when the team has no explicit value. */
    memberBackend: 'dsh' | 'loom';
}
/**
 * Register `loom_exec` globally.
 *
 * It is registered regardless of the plugin default, because a single team may
 * opt into Loom while the plugin default stays `dsh`; every other caller gets a
 * clear refusal. Bridge members see it because their tool filter allows it and
 * nothing else.
 * @param ctx - plugin context.
 * @param options - resolved plugin options.
 * @returns a disposer that unregisters the tool.
 */
export declare function registerLoomExecTool(ctx: Context, options: LoomExecToolOptions): () => void;
