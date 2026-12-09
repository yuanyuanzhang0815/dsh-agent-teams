import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** Layered console tree: workspace → team (captain) → member → helper. */
import { useSyncExternalStore } from 'react';
import { consoleTreeMemberKey, consoleTreeTeamKey, } from "./team-console-state.js";
import { consoleWorkspaceLabel, statusTone, teamStatusLabel } from "./TeamList.js";
import css from './TeamConsole.module.css';
/**
 * In-session collapse state for the console tree. The console panel can be
 * unmounted while the user visits a member conversation, so the state lives
 * outside React; it is never persisted (a reload starts fully expanded).
 */
const collapseListeners = new Set();
let collapsedKeys = new Set();
export const sessionTreeCollapse = {
    getSnapshot: () => collapsedKeys,
    subscribe: (listener) => {
        collapseListeners.add(listener);
        return () => { collapseListeners.delete(listener); };
    },
    isCollapsed: (key) => collapsedKeys.has(key),
    toggle: (key) => {
        const next = new Set(collapsedKeys);
        if (next.has(key))
            next.delete(key);
        else
            next.add(key);
        collapsedKeys = next;
        for (const listener of [...collapseListeners])
            listener();
    },
    reset: () => {
        if (collapsedKeys.size === 0)
            return;
        collapsedKeys = new Set();
        for (const listener of [...collapseListeners])
            listener();
    },
};
function groupTrees(trees) {
    const groups = new Map();
    for (const tree of trees) {
        const group = groups.get(tree.row.team.workspace);
        if (group === undefined)
            groups.set(tree.row.team.workspace, [tree]);
        else
            group.push(tree);
    }
    return [...groups].map(([workspace, group]) => ({ workspace, trees: group }));
}
function nodeStatusLabel(node, t) {
    if (node.status === 'running')
        return t('console.running');
    if (node.status === 'completed')
        return t('console.completed');
    return t('console.waiting');
}
function SessionNodeRow({ node, row, collapsed, onOpen, t }) {
    const helper = node.kind === 'helper';
    const hasChildren = node.children.length > 0;
    const collapseKey = consoleTreeMemberKey(row, node.sessionId);
    const expanded = !collapsed.has(collapseKey);
    const disabled = !node.openable;
    const detail = node.task !== '' ? node.task : node.role;
    const disabledReason = node.disabledReason === 'blank'
        ? t('console.sessionBlank')
        : t('console.sessionUnavailable');
    return (_jsxs("li", { className: css.treeItem, "data-session-id": node.sessionId, "data-session-role": node.kind, "data-depth": node.depth, children: [_jsxs("div", { className: css.treeRow, style: { paddingInlineStart: `${node.depth * 10}px` }, children: [hasChildren ? (_jsx("button", { type: "button", className: css.treeCaret, "aria-expanded": expanded, "aria-label": `${t(expanded ? 'console.collapse' : 'console.expand')} ${node.name}`, "data-console-session-toggle": node.sessionId, onClick: () => { sessionTreeCollapse.toggle(collapseKey); }, children: _jsx("span", { "aria-hidden": true, children: expanded ? '▾' : '▸' }) })) : (_jsx("span", { className: css.treeCaretSpace, "aria-hidden": true })), _jsxs("button", { type: "button", className: helper ? css.treeHelperRow : css.treeMemberRow, "data-session-id": node.sessionId, "data-session-role": node.kind, "data-depth": node.depth, disabled: disabled, "aria-disabled": disabled || undefined, title: disabled ? disabledReason : detail !== '' ? detail : node.name, onClick: () => {
                            if (disabled)
                                return;
                            onOpen((node.parentSessionId ?? row.team.captainSessionId), node.sessionId, row.key);
                        }, children: [_jsx("i", { className: css.statusDot, "data-status": node.status, "aria-hidden": true }), _jsxs("span", { className: css.treeSessionInfo, children: [_jsx("span", { className: css.treeSessionName, title: node.name, children: node.name }), (helper ? t('console.helper') : detail) !== '' && (_jsxs("span", { className: css.treeSessionDetail, children: [helper && _jsx("span", { className: css.treeKind, children: t('console.helper') }), detail !== '' && _jsx("span", { children: detail })] }))] }), node.progress !== '' && _jsx("span", { className: css.treeSessionMeta, children: node.progress }), disabled && _jsx("span", { className: css.treeSessionDisabled, children: disabledReason })] })] }), hasChildren && expanded && (_jsx("ul", { className: css.treeChildren, "data-console-session-children": node.sessionId, children: node.children.map(child => (_jsx(SessionNodeRow, { node: child, row: row, collapsed: collapsed, onOpen: onOpen, t: t }, child.sessionId))) }))] }));
}
export function SessionTree({ trees, selectedKey, onSelect, onOpen, t }) {
    const collapsed = useSyncExternalStore(sessionTreeCollapse.subscribe, sessionTreeCollapse.getSnapshot, sessionTreeCollapse.getSnapshot);
    return (_jsx("div", { className: css.teamGroups, "data-console-team-list": true, "data-console-session-tree": true, children: groupTrees(trees).map(group => (_jsxs("section", { className: css.teamGroup, "data-workspace": group.workspace, children: [_jsxs("header", { className: css.teamGroupHead, children: [_jsx("h2", { children: consoleWorkspaceLabel(group.workspace, t) }), _jsx("span", { children: t('console.teamCount', { count: group.trees.length }) })] }), _jsx("div", { className: css.teamList, children: group.trees.map(tree => {
                        const row = tree.row;
                        const teamKey = consoleTreeTeamKey(row);
                        const expanded = !collapsed.has(teamKey);
                        const selected = row.key === selectedKey;
                        const tone = statusTone(row);
                        return (_jsxs("div", { className: css.treeItem, "data-console-tree-team": row.key, "data-depth": "0", children: [_jsxs("div", { className: css.treeRow, style: { paddingInlineStart: '0px' }, children: [_jsx("button", { type: "button", className: css.treeCaret, "aria-expanded": expanded, "aria-label": `${t(expanded ? 'console.collapse' : 'console.expand')} ${row.team.name}`, "data-console-team-toggle": row.key, onClick: () => { sessionTreeCollapse.toggle(teamKey); }, children: _jsx("span", { "aria-hidden": true, children: expanded ? '▾' : '▸' }) }), _jsxs("button", { type: "button", className: css.teamRow, "aria-pressed": selected, "data-console-team-key": row.key, "data-console-team-state": tone, title: row.team.name, onClick: () => { onSelect(row.key); }, children: [_jsxs("span", { className: css.teamRowTop, children: [_jsxs("span", { className: css.teamName, children: [_jsx("i", { className: css.statusDot, "data-status": tone === 'running' ? 'running' : tone === 'planning' ? 'waiting' : 'completed', "aria-hidden": true }), row.team.name] }), _jsx("span", { className: css.teamBadge, "data-tone": tone, children: teamStatusLabel(row, t) })] }), _jsxs("span", { className: css.teamMeta, children: [_jsx("span", { children: t('console.members', { count: tree.memberCount }) }), _jsx("span", { children: t('console.progress', { completed: row.team.tasks.filter(task => task.status === 'completed').length, total: row.team.tasks.length }) }), tree.helperCount > 0 && _jsx("span", { children: t('console.helperCount', { count: tree.helperCount }) })] })] })] }), expanded && tree.captain.children.length > 0 && (_jsx("ul", { className: css.treeChildren, "data-console-tree-members": row.key, children: tree.captain.children.map(node => (_jsx(SessionNodeRow, { node: node, row: row, collapsed: collapsed, onOpen: onOpen, t: t }, `${node.kind}:${node.sessionId}`))) }))] }, row.key));
                    }) })] }, group.workspace))) }));
}
