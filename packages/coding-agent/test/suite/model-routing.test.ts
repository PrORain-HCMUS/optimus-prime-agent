import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { formatModelRoutingRubric } from "../../src/core/model-routing.js";
import { createHarness } from "./harness.js";

const provider = "faux-model-routing";

describe("cost-aware model routing rubric for rlm() subagents", () => {
	it("inherits the parent model when task_kind is untagged, even with roles configured", async () => {
		const harness = await createHarness({
			provider,
			models: [{ id: "parent-model" }, { id: "cheap-model" }],
			settings: { modelRouting: { enabled: true, roles: { grunt: { model: `${provider}/cheap-model` } } } },
		});
		try {
			let seenModel: string | undefined;
			harness.setResponses([
				(_context, _options, _state, model) => {
					seenModel = model.id;
					return fauxAssistantMessage("untagged child answer");
				},
			]);

			await harness.session.runRlmChild("do something");
			await vi.waitFor(() => expect(seenModel).toBe("parent-model"));
		} finally {
			harness.cleanup();
		}
	});

	it("routes a task_kind matching a configured role to that role's model", async () => {
		const harness = await createHarness({
			provider,
			models: [{ id: "parent-model" }, { id: "cheap-model" }],
			settings: {
				modelRouting: {
					enabled: true,
					roles: { grunt: { model: `${provider}/cheap-model`, description: "Formatting and boilerplate" } },
				},
			},
		});
		try {
			let seenModel: string | undefined;
			harness.setResponses([
				(_context, _options, _state, model) => {
					seenModel = model.id;
					return fauxAssistantMessage("grunt child answer");
				},
			]);

			const result = await harness.session.runRlmChild("format this file", { task_kind: "grunt" });
			await vi.waitFor(() => expect(seenModel).toBe("cheap-model"));
			expect(result.model).toBe(`${provider}/cheap-model`);

			const childEntry = (await harness.session.listRlmSubagents()).subagents[0];
			expect(childEntry?.status).toBeDefined();
		} finally {
			harness.cleanup();
		}
	});

	it("supports multiple roles, each routing independently", async () => {
		const harness = await createHarness({
			provider,
			models: [{ id: "parent-model" }, { id: "cheap-model" }, { id: "reviewer-model" }],
			settings: {
				modelRouting: {
					enabled: true,
					roles: {
						grunt: { model: `${provider}/cheap-model` },
						reviewer: { model: `${provider}/reviewer-model` },
					},
				},
			},
		});
		try {
			let seenModel: string | undefined;
			harness.setResponses([
				(_context, _options, _state, model) => {
					seenModel = model.id;
					return fauxAssistantMessage("reviewer child answer");
				},
			]);

			const result = await harness.session.runRlmChild("review this diff", { task_kind: "reviewer" });
			await vi.waitFor(() => expect(seenModel).toBe("reviewer-model"));
			expect(result.model).toBe(`${provider}/reviewer-model`);
		} finally {
			harness.cleanup();
		}
	});

	it("an explicit model= kwarg always wins over routing", async () => {
		const harness = await createHarness({
			provider,
			models: [{ id: "parent-model" }, { id: "cheap-model" }, { id: "explicit-model" }],
			settings: { modelRouting: { enabled: true, roles: { grunt: { model: `${provider}/cheap-model` } } } },
		});
		try {
			harness.setResponses([fauxAssistantMessage("explicit child answer")]);

			const result = await harness.session.runRlmChild("format this file", {
				task_kind: "grunt",
				model: `${provider}/explicit-model`,
			});
			expect(result.model).toBe(`${provider}/explicit-model`);
		} finally {
			harness.cleanup();
		}
	});

	it("falls back to the parent model when routing is disabled globally", async () => {
		const harness = await createHarness({
			provider,
			models: [{ id: "parent-model" }, { id: "cheap-model" }],
			settings: { modelRouting: { enabled: false, roles: { grunt: { model: `${provider}/cheap-model` } } } },
		});
		try {
			let seenModel: string | undefined;
			harness.setResponses([
				(_context, _options, _state, model) => {
					seenModel = model.id;
					return fauxAssistantMessage("disabled-routing child answer");
				},
			]);

			await harness.session.runRlmChild("format this file", { task_kind: "grunt" });
			await vi.waitFor(() => expect(seenModel).toBe("parent-model"));
		} finally {
			harness.cleanup();
		}
	});

	it("falls back to the parent model when the task_kind matches no configured role", async () => {
		const harness = await createHarness({
			provider,
			models: [{ id: "parent-model" }, { id: "cheap-model" }],
			settings: { modelRouting: { enabled: true, roles: { grunt: { model: `${provider}/cheap-model` } } } },
		});
		try {
			let seenModel: string | undefined;
			harness.setResponses([
				(_context, _options, _state, model) => {
					seenModel = model.id;
					return fauxAssistantMessage("unconfigured child answer");
				},
			]);

			await harness.session.runRlmChild("think hard", { task_kind: "reasoning" });
			await vi.waitFor(() => expect(seenModel).toBe("parent-model"));
		} finally {
			harness.cleanup();
		}
	});

	it("falls back to the parent model instead of failing when the role's model is unavailable", async () => {
		const harness = await createHarness({
			provider,
			models: [{ id: "parent-model" }],
			settings: { modelRouting: { enabled: true, roles: { grunt: { model: `${provider}/does-not-exist` } } } },
		});
		try {
			let seenModel: string | undefined;
			harness.setResponses([
				(_context, _options, _state, model) => {
					seenModel = model.id;
					return fauxAssistantMessage("misconfigured-routing child answer");
				},
			]);

			await harness.session.runRlmChild("format this file", { task_kind: "grunt" });
			await vi.waitFor(() => expect(seenModel).toBe("parent-model"));
		} finally {
			harness.cleanup();
		}
	});

	it("rejects a task_kind that is not a short lowercase identifier", async () => {
		const harness = await createHarness({
			provider,
			models: [{ id: "parent-model" }],
		});
		try {
			await expect(harness.session.runRlmChild("bad kind", { task_kind: "Not Valid!" })).rejects.toThrow(
				"rlm.run task_kind must be a short lowercase identifier",
			);
		} finally {
			harness.cleanup();
		}
	});

	it("adds, lists, and removes roles via the settings manager (as /model-routing does)", async () => {
		const harness = await createHarness({ provider, models: [{ id: "parent-model" }] });
		try {
			harness.settingsManager.setModelRoutingRole("grunt", `${provider}/cheap-model`, "Boilerplate and formatting");
			harness.settingsManager.setModelRoutingRole("reviewer", `${provider}/reviewer-model`);
			expect(harness.settingsManager.getModelRoutingRoles()).toEqual({
				grunt: { model: `${provider}/cheap-model`, description: "Boilerplate and formatting" },
				reviewer: { model: `${provider}/reviewer-model`, description: undefined },
			});

			expect(harness.settingsManager.removeModelRoutingRole("grunt")).toBe(true);
			expect(harness.settingsManager.removeModelRoutingRole("grunt")).toBe(false);
			expect(Object.keys(harness.settingsManager.getModelRoutingRoles())).toEqual(["reviewer"]);
		} finally {
			harness.cleanup();
		}
	});
});

describe("formatModelRoutingRubric", () => {
	it("documents the roster, the delegation flow, and the parent-model fallback", () => {
		const rubric = formatModelRoutingRubric({
			enabled: true,
			roles: {
				grunt: { model: "zai/glm-4.6", description: "Formatting, boilerplate, mechanical edits" },
				reviewer: { model: "anthropic/claude-opus-4.6" },
			},
			parentModelSelector: "anthropic/claude-sonnet-4.6",
		});

		expect(rubric).toContain("Model routing: on");
		expect(rubric).toContain("| grunt | zai/glm-4.6 | Formatting, boilerplate, mechanical edits |");
		expect(rubric).toContain("| reviewer | anthropic/claude-opus-4.6 | (no description) |");
		expect(rubric).toContain('task_kind="<role>"');
		expect(rubric).toContain("anthropic/claude-sonnet-4.6");
		expect(rubric).toContain('agent_message.send(message, receiver_role="parent")');
		expect(rubric).toContain("rlm.list_subagents()");
	});

	it("shows a hint instead of an empty table when no roles are configured", () => {
		const rubric = formatModelRoutingRubric({ enabled: true, roles: {} });
		expect(rubric).toContain("No roles configured yet.");
		expect(rubric).toContain("/model-routing set <role> <provider/id>");
	});

	it("explains that routing is fully bypassed while disabled", () => {
		const rubric = formatModelRoutingRubric({ enabled: false, roles: { grunt: { model: "zai/glm-4.6" } } });
		expect(rubric).toContain("Model routing: off");
		expect(rubric).toContain("Routing is off");
	});
});
