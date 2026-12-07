/**
 * Marks the tool execution that the Loom board bridge runs on behalf of an
 * authenticated member.
 *
 * The member tool bodies refuse direct calls from a Loom member's DSH bridge
 * session: real work has to flow through `loom_exec` and the MCP bridge, never
 * through the bridge model calling `agent_teams_*` itself. The bridge executes
 * the very same bodies, so it has to prove where the call came from. A symbol
 * on the execution object keeps that proof local to the process and out of the
 * model-visible arguments.
 */
const BOARD_BRIDGE_EXEC = Symbol.for('dsh-agent-teams.loom-board-exec')

/**
 * Mark a tool execution as coming from the Loom board bridge.
 * @param exec - execution context handed to the tool body.
 * @returns the same object, so callers can inline the mark.
 */
export function markBoardBridgeExec<T extends object>(exec: T): T {
  Object.defineProperty(exec, BOARD_BRIDGE_EXEC, { value: true, enumerable: false, configurable: false })
  return exec
}

/**
 * Report whether a tool execution came from the Loom board bridge.
 * @param exec - execution context handed to the tool body.
 * @returns true for bridge calls, false for host or model calls.
 */
export function isBoardBridgeExec(exec: unknown): boolean {
  if (typeof exec !== 'object' || exec === null) {
    return false
  }
  return (exec as Record<symbol, unknown>)[BOARD_BRIDGE_EXEC] === true
}
