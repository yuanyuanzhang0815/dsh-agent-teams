/**
 * Mark a tool execution as coming from the Loom board bridge.
 * @param exec - execution context handed to the tool body.
 * @returns the same object, so callers can inline the mark.
 */
export declare function markBoardBridgeExec<T extends object>(exec: T): T;
/**
 * Report whether a tool execution came from the Loom board bridge.
 * @param exec - execution context handed to the tool body.
 * @returns true for bridge calls, false for host or model calls.
 */
export declare function isBoardBridgeExec(exec: unknown): boolean;
