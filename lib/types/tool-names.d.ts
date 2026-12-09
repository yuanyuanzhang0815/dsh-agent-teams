/** Stable business API names; exposure changes never rename these operations. */
export declare const TEAM_TOOL_NAMES: readonly ["agent_teams_create", "agent_teams_approve", "agent_teams_edit_plan", "agent_teams_add_member", "agent_teams_remove_member", "agent_teams_create_task", "agent_teams_reassign_task", "agent_teams_claim_task", "agent_teams_update_task", "agent_teams_amend_task", "agent_teams_send_message", "agent_teams_status", "agent_teams_resume", "agent_teams_delete"];
export declare const MEMBER_TOOL_NAMES: readonly string[];
export declare const CAPTAIN_TOOL_NAMES: ("agent_teams_create" | "agent_teams_approve" | "agent_teams_edit_plan" | "agent_teams_add_member" | "agent_teams_remove_member" | "agent_teams_create_task" | "agent_teams_reassign_task" | "agent_teams_claim_task" | "agent_teams_update_task" | "agent_teams_amend_task" | "agent_teams_send_message" | "agent_teams_status" | "agent_teams_resume" | "agent_teams_delete")[];
/**
 * Private subcontract tool of a member. It is deliberately outside
 * {@link TEAM_TOOL_NAMES}: helpers and the captain must never see it, and it is
 * gated by `memberMaxDepth` rather than by the captain/member split.
 */
export declare const MEMBER_DELEGATE_TOOL_NAME = "agent_teams_delegate";
