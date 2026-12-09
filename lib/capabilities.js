/** Stable, agent-scoped presentation. Business authority stays in the tools. */
import { onAgentReady, restrictableToolNames } from "./harness-compat.js";
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readTeamSync, readRetiredMemberIdsSync } from "./state.js";
import { leadIdentityOf, teamLeadMatch, LINEAGE_MAX_DEPTH } from "./lineage.js";
import { MEMBER_DELEGATE_TOOL_NAME, MEMBER_TOOL_NAMES, TEAM_TOOL_NAMES } from "./tool-names.js";
import { descriptorLabelOf, helperAgentLabel, isHelperLabel } from "./helpers.js";
import { helperToolFilter, NESTING_DENY_TOOLS } from "./tool-policies.js";
export const TEAM_ACTIVATION_PROMPT = 'AgentTeams (Agent Teams) provides multi-agent team collaboration. Apply these rules when the user requests it (including /agent-teams) or when continuing an existing team. Mentioning, quoting, discussing, or declining AgentTeams alone is not a request to start work.';
export const TEAM_MEMBER_PROMPT = 'You are an AgentTeams member. Follow your assigned member persona and task contract. Use agent_teams_claim_task, agent_teams_update_task, agent_teams_send_message and agent_teams_status for your own work. Include the current attempt_id in updates; report completion or failure to the captain. Do not create, approve, edit or resume a team. If your durable membership is unavailable, report that to the parent instead of creating a replacement.';
export const TEAM_HELPER_PROMPT = 'You are a private helper session of an AgentTeams member: a subcontract, not a team member. Execute only the delegated sub-work described in your task, then answer with a complete result the member can integrate. You have no agent_teams_* tools, you must not spawn agents, and you must not contact the captain. The member that delegated to you owns your output and reports it onward.';
function stateRoot(agent, config) {
    return join(agent.session.header.cwd ?? process.cwd(), config.stateDir);
}
/** Synchronous startup/HMR hydration must finish before the first assembly. */
function currentTeam(ctx, agent, config) {
    const lead = leadIdentityOf(ctx, agent.session);
    const root = stateRoot(agent, config);
    let entries;
    try {
        entries = readdirSync(root, { withFileTypes: true });
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return undefined;
        throw error;
    }
    let found;
    for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === 'archive')
            continue;
        const team = readTeamSync(root, entry.name);
        if (team === undefined || (!teamLeadMatch(team, lead)
            && !team.members.some(member => member.id === agent.id)))
            continue;
        if (found !== undefined)
            throw new Error('ambiguous AgentTeams membership');
        found = team;
    }
    return found;
}
/** Call once, after all business definitions have registered. Never per member. */
export function installTeamCapabilities(ctx, config) {
    const states = new WeakMap();
    const active = new Set();
    let mounted = true;
    // Snapshot policy once: profiles, team state, and tool results must never
    // rewrite this prefix or control whether core instructions are available.
    const captainPrompt = `${TEAM_ACTIVATION_PROMPT}\n\n${config.captainPrompt()}`;
    /**
     * Whether the durable record already knows this session as a member. The
     * roster is matched by session id, so this needs no label and survives a
     * label that cannot be parsed.
     */
    function durableOrPendingMember(agent) {
        try {
            if (config.isPendingMember(agent))
                return true;
            if (readRetiredMemberIdsSync(stateRoot(agent, config)).has(agent.id))
                return true;
            const team = currentTeam(ctx, agent, config);
            return team !== undefined && !teamLeadMatch(team, leadIdentityOf(ctx, agent.session));
        }
        catch {
            // Damaged state must not decide a privilege question; the tools still
            // validate durable state before acting.
            return false;
        }
    }
    /**
     * Whether any live ancestor is a member (or a helper of one). Lineage is the
     * authority, not the label: a subagent a member spawned outside
     * `agent_teams_delegate` has no helper label but must still receive the
     * lowest privilege set instead of the captain prompt and every team tool.
     */
    function belowMember(agent) {
        const seen = new Set([agent.id]);
        let parentId = agent.session.header.parentSession;
        let hops = 0;
        while (parentId !== undefined && hops < LINEAGE_MAX_DEPTH) {
            if (seen.has(parentId))
                return false;
            seen.add(parentId);
            const ancestor = ctx.agents.get(parentId);
            if (ancestor === undefined)
                return false;
            const exposure = states.get(ancestor);
            if (exposure !== undefined) {
                if (exposure.member || exposure.helper)
                    return true;
            }
            else if (isHelperLabel(descriptorLabelOf(ancestor)) || durableOrPendingMember(ancestor)) {
                return true;
            }
            parentId = ancestor.session.header.parentSession;
            hops += 1;
        }
        return false;
    }
    /** Keep only names the host would admit, so an absent tool is never named. */
    function knownNames(names, known) {
        return [...new Set(names)].filter(name => known === undefined || known.has(name));
    }
    function attach(agent) {
        const prior = states.get(agent);
        if (prior !== undefined)
            return prior;
        if (!mounted)
            throw new Error('AgentTeams capability provider is disposed');
        // Determine a member's role before its first request and retain it for the
        // lifetime of this scope. Team creation/archive must never rewrite the
        // captain's system/tools prefix, even after a long ordinary conversation.
        // A private helper is never a member: it has no roster entry, no task
        // board, and its own (stricter) tool filter. Detect it first so member
        // hydration can never reclassify the subcontract session.
        let helper = false;
        let member = false;
        try {
            const label = descriptorLabelOf(agent);
            // A label that claims to be a helper wins even when it cannot be parsed:
            // an ambiguous label must degrade to the lowest privilege, never to an
            // ordinary session with every team tool.
            helper = isHelperLabel(label) || helperAgentLabel(agent) !== undefined;
            member = !helper && durableOrPendingMember(agent);
            if (!member)
                helper ||= belowMember(agent);
        }
        catch (error) {
            // Unrelated damaged state must not disable ordinary conversation.
            // Business tools still validate durable team state before acting.
            ctx.logger.warn(`agent-teams: capability hydration failed: ${String(error)}`);
        }
        const state = { member, helper, dispose: () => undefined };
        let revoke;
        let disposed = false;
        let releaseLifetime;
        state.dispose = () => {
            if (disposed)
                return;
            disposed = true;
            revoke?.();
            releaseLifetime?.();
            states.delete(agent);
            active.delete(state);
        };
        states.set(agent, state);
        active.add(state);
        try {
            // Three stable exposures: helpers execute sub-work only, members keep the
            // four coordination tools plus private delegation when it is enabled, and
            // every other agent (captain, ordinary sessions) must not see the
            // member-private delegation tool.
            const known = restrictableToolNames(agent);
            const deny = helper
                // Exactly the filter the spawn path would have handed a legacy
                // provider, so a managed activation exposes the same tool set (#H3).
                ? helperToolFilter(known).deny
                : member
                    // Delegation is opt-in: with the cap at 0 a member must not even see
                    // the tool, so presentation and the spawn-time filter agree. Native
                    // nesting is refused at every depth: members delegate through
                    // agent_teams_delegate, which owns the helper budget (#H1).
                    ? knownNames([
                        ...TEAM_TOOL_NAMES.filter(name => !MEMBER_TOOL_NAMES.includes(name)),
                        ...NESTING_DENY_TOOLS,
                        ...(config.memberMaxDepth ?? 0) === 0 ? [MEMBER_DELEGATE_TOOL_NAME] : [],
                    ], known)
                    : knownNames([MEMBER_DELEGATE_TOOL_NAME], known);
            if (deny.length > 0)
                revoke = agent.ctx.tools.restrict({ deny });
            releaseLifetime = agent.ctx.effect(() => state.dispose, 'agent-teams: capability lifetime');
            return state;
        }
        catch (error) {
            state.dispose();
            throw error;
        }
    }
    ctx.systemPrompt.section({
        name: 'agent-teams:usage', order: config.order ?? 117,
        text: ({ agent }) => {
            if (agent === undefined)
                return captainPrompt;
            const exposure = states.get(agent);
            if (exposure?.helper === true)
                return TEAM_HELPER_PROMPT;
            return exposure?.member === true ? TEAM_MEMBER_PROMPT : captainPrompt;
        },
    });
    onAgentReady(ctx, agent => { attach(agent); });
    ctx.effect(() => () => {
        mounted = false;
        for (const state of [...active])
            state.dispose();
    }, 'agent-teams: capability scopes');
    for (const agent of ctx.agents.list())
        attach(agent);
}
