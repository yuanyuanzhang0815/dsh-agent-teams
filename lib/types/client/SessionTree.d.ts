/** Layered console tree: workspace → team (captain) → member → helper. */
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { AgentTeamsTranslate } from './locales.ts';
import { type ConsoleTeamTree } from './team-console-state.ts';
export declare const sessionTreeCollapse: {
    getSnapshot: () => ReadonlySet<string>;
    subscribe: (listener: () => void) => (() => void);
    isCollapsed: (key: string) => boolean;
    toggle: (key: string) => void;
    reset: () => void;
};
export declare function SessionTree({ trees, selectedKey, onSelect, onOpen, t }: {
    readonly trees: readonly ConsoleTeamTree[];
    readonly selectedKey: string | null;
    readonly onSelect: (key: string) => void;
    readonly onOpen: (parentSessionId: SessionId, childSessionId: SessionId, teamKey: string) => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
