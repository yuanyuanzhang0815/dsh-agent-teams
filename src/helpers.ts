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

import type { Agent } from '@deepseek-ai/dsh-agent'
import { foldSubagentDescriptor } from '@deepseek-ai/dsh-subagent'
import { findOwnSessionEvent } from './harness-compat.ts'

/** Descriptor-label prefix of a team member (`agent-teams:<team>:<member>`). */
export const MEMBER_LABEL_PREFIX = 'agent-teams:'

/** Descriptor-label prefix of a private helper; never a team member. */
export const HELPER_LABEL_PREFIX = 'agent-teams-helper'

/** Separator between the encoded label parts. */
const LABEL_SEPARATOR = ':'

/** Helper names are derived from a per-member monotonic sequence. */
const HELPER_NAME_BASE = 'helper'

/** Helper delegation caps resolved from the plugin config. */
export interface HelperLimits {
  /** `memberMaxDepth`: 0 closes delegation entirely. */
  depth: number
  /** `memberMaxHelpers`: concurrent helpers one member may hold. */
  member: number
  /** `teamMaxHelpers`: concurrent helpers one team may hold. */
  team: number
}

/** Why a delegation request was refused. */
export type HelperRefusalKind = 'depth' | 'member_helpers' | 'team_helpers'

/** Current helper usage for the requesting member and its team. */
export interface HelperUsage {
  /** Live helpers of the requesting member. */
  member: number
  /** Live helpers of the whole team. */
  team: number
}

/** A ticket for one admitted helper; the lease releases the budget slot. */
export interface HelperLease {
  readonly token: string
  readonly stateRoot: string
  readonly teamId: string
  readonly memberName: string
  readonly helperName: string
}

/** Outcome of one budget check. */
export interface HelperAdmission {
  readonly accepted: boolean
  readonly refusal?: HelperRefusalKind
  readonly message: string
  readonly limits: HelperLimits
  readonly usage: HelperUsage
  readonly lease?: HelperLease
}

/** One admitted helper and, once started, its child session. */
interface HelperRecord {
  readonly memberName: string
  readonly helperName: string
  /** Set once the child session exists; still live until released. */
  childId?: string
  /**
   * True when the child's own settlement promise releases the slot. Those
   * records must never be pruned by liveness: a lazily created child is absent
   * from the agent registry until its first turn, and dropping it early would
   * let the same member over-spend its helper cap.
   */
  settleTracked?: boolean
}

/** Label parts recovered from a member's descriptor. */
export interface MemberLabelParts {
  readonly teamId: string
  readonly memberName: string
}

/** Label parts recovered from a helper's descriptor. */
export interface HelperLabelParts {
  readonly teamId: string
  readonly memberName: string
  readonly helperName: string
}

/**
 * Encode one label part so a separator can never appear inside it. Team ids,
 * member names, and helper names are model-supplied strings: a colon in any of
 * them used to make the label ambiguous, and an ambiguous helper label was read
 * as an ordinary session with every team tool (#H2).
 */
function encodeLabelPart(value: string): string {
  return encodeURIComponent(value)
}

/**
 * Decode one label part, but only when it round-trips: a label written before
 * the encoding existed (or a name that merely looks encoded) stays verbatim, so
 * existing sessions keep resolving after the upgrade.
 */
function decodeLabelPart(token: string): string {
  try {
    const decoded = decodeURIComponent(token)
    return encodeLabelPart(decoded) === token ? decoded : token
  } catch {
    return token
  }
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
export function requireLabelPart(value: string, what: string): string {
  const trimmed = value.trim()
  if (trimmed === '') throw new Error(`${what} must not be empty`)
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new Error(`${what} must not contain control characters (colons are encoded, control characters are not accepted)`)
  }
  return trimmed
}

/** Build the descriptor label of a team member. */
export function memberLabel(teamId: string, memberName: string): string {
  return `${MEMBER_LABEL_PREFIX}${encodeLabelPart(teamId)}${LABEL_SEPARATOR}${encodeLabelPart(memberName)}`
}

/**
 * Parse a member label; returns undefined for any other label shape. The team
 * id is split off at the first separator (team ids never contain one), so a
 * pre-encoding label whose member name contains `:` still resolves.
 */
export function parseMemberLabel(label: string | undefined): MemberLabelParts | undefined {
  if (label === undefined || !label.startsWith(MEMBER_LABEL_PREFIX)) return undefined
  const rest = label.slice(MEMBER_LABEL_PREFIX.length)
  const separator = rest.indexOf(LABEL_SEPARATOR)
  if (separator <= 0 || separator === rest.length - 1) return undefined
  const teamId = decodeLabelPart(rest.slice(0, separator))
  const memberName = decodeLabelPart(rest.slice(separator + 1))
  if (teamId === '' || memberName === '') return undefined
  return { teamId, memberName }
}

/** Whether a descriptor label claims to be a private helper, parseable or not. */
export function isHelperLabel(label: string | undefined): boolean {
  return label !== undefined && label.startsWith(`${HELPER_LABEL_PREFIX}${LABEL_SEPARATOR}`)
}

/**
 * Build the descriptor label of a helper. Members use
 * `agent-teams:<team>:<member>`, helpers extend it, so the prefix never looks
 * like a member label to member resolution. Every part is encoded, so a colon
 * in a team id, member name, or helper name cannot split the label.
 */
export function helperLabel(teamId: string, memberName: string, helperName: string): string {
  return [
    HELPER_LABEL_PREFIX,
    encodeLabelPart(teamId),
    encodeLabelPart(memberName),
    encodeLabelPart(helperName),
  ].join(LABEL_SEPARATOR)
}

/** Parse a helper label; returns undefined for any other label shape. */
export function parseHelperLabel(label: string | undefined): HelperLabelParts | undefined {
  if (!isHelperLabel(label) || label === undefined) return undefined
  const parts = label.slice(HELPER_LABEL_PREFIX.length + 1).split(LABEL_SEPARATOR)
  if (parts.length !== 3) return undefined
  const [teamId, memberName, helperName] = parts.map(decodeLabelPart)
  if (teamId === undefined || memberName === undefined || helperName === undefined) return undefined
  if (teamId === '' || memberName === '' || helperName === '') return undefined
  return { teamId, memberName, helperName }
}

/** Descriptor label of a live agent's own subagent session, if it has one. */
export function descriptorLabelOf(agent: Agent): string | undefined {
  const descriptor = findOwnSessionEvent(agent.session, event => event.type === 'subagent/descriptor', { order: 'newest' })
  if (descriptor === undefined || descriptor.type !== 'subagent/descriptor') return undefined
  return foldSubagentDescriptor([descriptor])?.label
}

/** Read the helper label parts of a live agent, if it is a helper at all. */
export function helperAgentLabel(agent: Agent): HelperLabelParts | undefined {
  return parseHelperLabel(descriptorLabelOf(agent))
}

function nextHelperName(sequence: number): string {
  return `${HELPER_NAME_BASE}-${sequence}`
}

function budgetKey(stateRoot: string, teamId: string): string {
  return `${stateRoot}\u0000${teamId}`
}

/**
 * Per-team helper budget: depth gate, per-member concurrency, and team-wide
 * concurrency. Slots are held until the helper settles (release) so a burst of
 * delegation requests cannot overshoot the caps.
 */
export class HelperBudget {
  readonly #teams = new Map<string, Map<string, HelperRecord>>()
  readonly #sequences = new Map<string, number>()

  /**
   * Check all three caps and, when admitted, reserve one slot.
   * Refusals are values, never throws, so a member sees a structured refusal.
   */
  admit(input: {
    stateRoot: string
    teamId: string
    memberName: string
    limits: HelperLimits
  }): HelperAdmission {
    const key = budgetKey(input.stateRoot, input.teamId)
    const records = this.#teams.get(key) ?? new Map<string, HelperRecord>()
    const usage = this.#usage(records, input.memberName)
    const base = { limits: input.limits, usage }
    if (!Number.isFinite(input.limits.depth) || input.limits.depth <= 0) {
      return {
        accepted: false,
        refusal: 'depth',
        message:
          'helper delegation is disabled for this team (memberMaxDepth is 0); do the work yourself or report what blocked you to the captain',
        ...base,
      }
    }
    if (usage.member >= input.limits.member) {
      return {
        accepted: false,
        refusal: 'member_helpers',
        message: `member "${input.memberName}" already holds ${usage.member} live helper(s) (memberMaxHelpers is ${input.limits.member}); integrate those results before delegating more`,
        ...base,
      }
    }
    if (usage.team >= input.limits.team) {
      return {
        accepted: false,
        refusal: 'team_helpers',
        message: `the team already holds ${usage.team} live helper(s) (teamMaxHelpers is ${input.limits.team}); integrate outstanding results before delegating more`,
        ...base,
      }
    }
    const sequence = (this.#sequences.get(key) ?? 0) + 1
    this.#sequences.set(key, sequence)
    const token = `${key}\u0000${sequence}`
    const record: HelperRecord = { memberName: input.memberName, helperName: nextHelperName(sequence) }
    records.set(token, record)
    this.#teams.set(key, records)
    return {
      accepted: true,
      message: `helper "${record.helperName}" admitted`,
      limits: input.limits,
      usage: this.#usage(records, input.memberName),
      lease: { token, stateRoot: input.stateRoot, teamId: input.teamId, memberName: input.memberName, helperName: record.helperName },
    }
  }

  /**
   * Record the child session a lease produced. `settleTracked` marks helpers
   * whose slot is released by the child's settlement promise instead of a
   * liveness sweep.
   */
  bind(lease: HelperLease, childId: string, settleTracked = false): void {
    const records = this.#teams.get(budgetKey(lease.stateRoot, lease.teamId))
    const record = records?.get(lease.token)
    if (record === undefined) return
    record.childId = childId
    if (settleTracked) record.settleTracked = true
  }

  /** Release the slot; idempotent so a double settle cannot underflow. */
  release(lease: HelperLease): void {
    for (const [key, records] of this.#teams) {
      if (!records.delete(lease.token)) continue
      if (records.size === 0) this.#teams.delete(key)
      return
    }
  }

  /**
   * Drop helpers whose child session is gone (crash, cancel, host restart) so a
   * lost settle cannot leak a slot forever.
   */
  prune(stateRoot: string, teamId: string, isLive: (childId: string) => boolean): void {
    const key = budgetKey(stateRoot, teamId)
    const records = this.#teams.get(key)
    if (records === undefined) return
    for (const [token, record] of records) {
      if (record.settleTracked === true) continue
      // An admission that has not been bound yet is still in flight; its
      // failure path releases it explicitly.
      if (record.childId === undefined) continue
      if (isLive(record.childId)) continue
      records.delete(token)
    }
    if (records.size === 0) this.#teams.delete(key)
  }

  /** Current usage snapshot for one member. */
  usage(stateRoot: string, teamId: string, memberName: string): HelperUsage {
    return this.#usage(this.#teams.get(budgetKey(stateRoot, teamId)), memberName)
  }

  #usage(records: Map<string, HelperRecord> | undefined, memberName: string): HelperUsage {
    if (records === undefined) return { member: 0, team: 0 }
    let member = 0
    for (const record of records.values()) {
      if (record.memberName === memberName) member += 1
    }
    return { member, team: records.size }
  }
}
