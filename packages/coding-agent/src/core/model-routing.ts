/**
 * Cost-aware model routing rubric for `rlm()` subagents (see UPGRADE_SPECS.md #5).
 *
 * The rubric is a small, user-editable roster (`/model-routing`): named
 * delegation roles, each mapped to a model and a short description of what
 * the role is for. `rlm(..., task_kind="<role>")` looks the role up at
 * spawn time; an untagged call, or a `task_kind` with no matching role,
 * always inherits the parent's current model unchanged.
 *
 * `formatModelRoutingRubric` renders the roster together with a short,
 * fixed explanation of the actual delegation protocol (admission, handover,
 * fallback), so the rubric doubles as a compact "how this team works"
 * reference for whoever is configuring it, not just a bare settings dump.
 */

import type { ModelRoutingRole } from "./settings-manager.js";

export interface ModelRoutingRubricOptions {
	enabled: boolean;
	roles: Record<string, ModelRoutingRole>;
	/** "provider/id" the parent session is currently using, if any. */
	parentModelSelector?: string;
}

function formatRolesTable(roles: Record<string, ModelRoutingRole>): string {
	const names = Object.keys(roles).sort((a, b) => a.localeCompare(b));
	if (names.length === 0) {
		return [
			"No roles configured yet.",
			"Add one with: /model-routing set <role> <provider/id> [description...]",
			"Example:      /model-routing set grunt zai/glm-4.6 Formatting, boilerplate, mechanical edits",
		].join("\n");
	}
	const rows = names.map((name) => {
		const role = roles[name]!;
		const description = role.description?.trim();
		return `| ${name} | ${role.model} | ${description || "(no description)"} |`;
	});
	return ["| Role | Model | Description |", "| --- | --- | --- |", ...rows].join("\n");
}

/**
 * Render the routing roster plus a fixed explanation of the delegation
 * protocol (tagging, admission, fallback, handover) it governs -- the
 * "rubric" a user configures to define how their subagent team is composed
 * and how work moves through it.
 */
export function formatModelRoutingRubric(options: ModelRoutingRubricOptions): string {
	const parentModel = options.parentModelSelector ?? "(no model selected)";
	const lines = [
		`Model routing: ${options.enabled ? "on" : "off"}`,
		"",
		"## Roster",
		formatRolesTable(options.roles),
		"",
		"## How this team delegates work",
		'1. The parent tags a call with a role: `await rlm("task", task_kind="<role>")`.',
		options.enabled
			? `2. If "<role>" is in the roster above, the child spawns on that role's model. Otherwise (untagged, unknown role, or the role's model is unavailable) it inherits the parent's current model (${parentModel}) unchanged -- always the safe default, in particular for reasoning-heavy work that has no role configured for it.`
			: `2. Routing is off: every child inherits the parent's current model (${parentModel}) unchanged, regardless of task_kind, until you run \`/model-routing on\`.`,
		"3. Admission returns immediately with a handle (id, session dir, model) -- not the answer.",
		'4. Handover back to the parent: the child works independently, then reports with `await agent_message.send(message, receiver_role="parent")`, which arrives as an ordinary prompt in the parent session.',
		"5. Check on any outstanding child at any time with `await rlm.list_subagents()`.",
	];
	return lines.join("\n");
}
