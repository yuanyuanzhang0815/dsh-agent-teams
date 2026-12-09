/**
 * Private helper sessions a member delegates to.
 *
 * A helper is a member's own subcontract, not a team member: it is never
 * written to team.json, never appears in the captain's roster, and carries no
 * agent_teams_* tools. Everything here is team-state free so the budget can be
 * unit tested without a running team.
 *
 * Descriptor labels are the transport between the spawn and the capability
 * layer, so they are encoded part by part: a colon in a team id, member name,
 * or helper name can neither split a label nor turn a helper into an ordinary
 * session. Classification never depends on the label alone — a session below a
 * member is a helper by lineage even when its label cannot be parsed.
 *
 * @module dsh-agent-teams/helpers
 */
import type { Agent } from '@deepseek-ai/dsh-agent';
/** Descriptor-label prefix of a team member (`agent-teams:<team>:<member>`). */
export declare const MEMBER_LABEL_PREFIX = "agent-teams:";
/** Descriptor-label prefix of a private helper; never a team member. */
export declare const HELPER_LABEL_PREFIX = "agent-teams-helper";
/** Helper delegation caps resolved from the plugin config. */
export interface HelperLimits {
    /** `memberMaxDepth`: 0 closes delegation entirely. */
    depth: number;
    /** `memberMaxHelpers`: concurrent helpers one member may hold. */
    member: number;
    /** `teamMaxHelpers`: concurrent helpers one team may hold. */
    team: number;
}
/** Why a delegation request was refused. */
export type HelperRefusalKind = 'depth' | 'member_helpers' | 'team_helpers';
/** Current helper usage for the requesting member and its team. */
export interface HelperUsage {
    /** Live helpers of the requesting member. */
    member: number;
    /** Live helpers of the whole team. */
    team: number;
}
/** A ticket for one admitted helper; the lease releases the budget slot. */
export interface HelperLease {
    readonly token: string;
    readonly stateRoot: string;
    readonly teamId: string;
    readonly memberName: string;
    readonly helperName: string;
}
/** Outcome of one budget check. */
export interface HelperAdmission {
    readonly accepted: boolean;
    readonly refusal?: HelperRefusalKind;
    readonly message: string;
    readonly limits: HelperLimits;
    readonly usage: HelperUsage;
    readonly lease?: HelperLease;
}
/** Label parts recovered from a member's descriptor. */
export interface MemberLabelParts {
    readonly teamId: string;
    readonly memberName: string;
}
/** Label parts recovered from a helper's descriptor. */
export interface HelperLabelParts {
    readonly teamId: string;
    readonly memberName: string;
    readonly helperName: string;
}
/**
 * Reject a label part that cannot be carried losslessly: the dispatcher and the
 * display name must never contain control characters, and a blank name would
 * collapse the label to a separator run. A colon is *not* rejected — it is
 * encoded, so `ui:spacing` survives the label round-trip.
 * @param value - the model-supplied part.
 * @param what - human name of the field, used in the error.
 * @returns the trimmed part.
 */
export declare function requireLabelPart(value: string, what: string): string;
/** Build the descriptor label of a team member. */
export declare function memberLabel(teamId: string, memberName: string): string;
/**
 * Parse a member label; returns undefined for any other label shape. The team
 * id is split off at the first separator (team ids never contain one), so a
 * pre-encoding label whose member name contains `:` still resolves.
 */
export declare function parseMemberLabel(label: string | undefined): MemberLabelParts | undefined;
/** Whether a descriptor label claims to be a private helper, parseable or not. */
export declare function isHelperLabel(label: string | undefined): boolean;
/**
 * Build the descriptor label of a helper. Members use
 * `agent-teams:<team>:<member>`, helpers extend it, so the prefix never looks
 * like a member label to member resolution. Every part is encoded, so a colon
 * in a team id, member name, or helper name cannot split the label.
 */
export declare function helperLabel(teamId: string, memberName: string, helperName: string): string;
/** Parse a helper label; returns undefined for any other label shape. */
export declare function parseHelperLabel(label: string | undefined): HelperLabelParts | undefined;
/** Descriptor label of a live agent's own subagent session, if it has one. */
export declare function descriptorLabelOf(agent: Agent): string | undefined;
/** Read the helper label parts of a live agent, if it is a helper at all. */
export declare function helperAgentLabel(agent: Agent): HelperLabelParts | undefined;
/**
 * Per-team helper budget: depth gate, per-member concurrency, and team-wide
 * concurrency. Slots are held until the helper settles (release) so a burst of
 * delegation requests cannot overshoot the caps.
 */
export declare class HelperBudget {
    #private;
    /**
     * Check all three caps and, when admitted, reserve one slot.
     * Refusals are values, never throws, so a member sees a structured refusal.
     */
    admit(input: {
        stateRoot: string;
        teamId: string;
        memberName: string;
        limits: HelperLimits;
    }): HelperAdmission;
    /**
     * Record the child session a lease produced. `settleTracked` marks helpers
     * whose slot is released by the child's settlement promise instead of a
     * liveness sweep.
     */
    bind(lease: HelperLease, childId: string, settleTracked?: boolean): void;
    /** Release the slot; idempotent so a double settle cannot underflow. */
    release(lease: HelperLease): void;
    /**
     * Drop helpers whose child session is gone (crash, cancel, host restart) so a
     * lost settle cannot leak a slot forever.
     */
    prune(stateRoot: string, teamId: string, isLive: (childId: string) => boolean): void;
    /** Current usage snapshot for one member. */
    usage(stateRoot: string, teamId: string, memberName: string): HelperUsage;
}
