import { describe, expect, it } from "vitest";
import {
	applyRefinementProposal,
	getLocalHarnessStateDir,
	getTeamHarnessStateDir,
	loadHarnessState,
	saveHarnessState,
} from "../../src/core/refinement/index.js";
import { createHarness } from "./harness.js";

describe("/refine promote (shared team continual harness)", () => {
	it("copies a local entry into the project's shared team scope", async () => {
		const harness = await createHarness({ persistSession: true });
		try {
			const localDir = getLocalHarnessStateDir(harness.session.sessionManager.getSessionArtifactDir());
			if (!localDir) throw new Error("expected a persisted session to have a local harness dir");
			const localState = loadHarnessState(localDir, "local");
			applyRefinementProposal(
				localState,
				{
					summary: "Record a lesson",
					rationale: "test",
					expectedOutcome: "test",
					edits: [
						{
							action: "create",
							kind: "memory",
							id: "shared_lesson",
							title: "Shared lesson",
							content: "Always run the linter before committing.",
						},
					],
				},
				{ id: "refine_seed", scope: "local" },
			);
			saveHarnessState(localDir, localState);

			const result = await harness.session.refine({ promote: { kind: "memory", id: "shared_lesson" } });

			expect(result.scope).toBe("team");
			expect(result.appliedEdits).toHaveLength(1);
			expect(result.appliedEdits[0]).toMatchObject({ action: "create", applied: true });
			expect(result.appliedEdits[0]?.after).toMatchObject({
				id: "shared_lesson",
				content: "Always run the linter before committing.",
				scope: "team",
			});

			// A fresh read of the team state (simulating a different session/clone
			// of the same project) sees the promoted entry.
			const teamDir = getTeamHarnessStateDir(harness.tempDir);
			const reloaded = loadHarnessState(teamDir, "team");
			expect(reloaded.entries.memory.shared_lesson).toMatchObject({
				content: "Always run the linter before committing.",
				scope: "team",
			});
		} finally {
			harness.cleanup();
		}
	});

	it("updates (not duplicates) an already-promoted entry on re-promotion", async () => {
		const harness = await createHarness({ persistSession: true });
		try {
			const localDir = getLocalHarnessStateDir(harness.session.sessionManager.getSessionArtifactDir());
			if (!localDir) throw new Error("expected a persisted session to have a local harness dir");
			const localState = loadHarnessState(localDir, "local");
			applyRefinementProposal(
				localState,
				{
					summary: "Record a lesson",
					rationale: "test",
					expectedOutcome: "test",
					edits: [{ action: "create", kind: "memory", id: "note", title: "Note", content: "v1" }],
				},
				{ id: "refine_seed_1", scope: "local" },
			);
			saveHarnessState(localDir, localState);

			const first = await harness.session.refine({ promote: { kind: "memory", id: "note" } });
			expect(first.appliedEdits[0]).toMatchObject({ action: "create", applied: true });

			applyRefinementProposal(
				localState,
				{
					summary: "Update the lesson",
					rationale: "test",
					expectedOutcome: "test",
					edits: [{ action: "update", kind: "memory", id: "note", title: "Note", content: "v2" }],
				},
				{ id: "refine_seed_2", scope: "local" },
			);
			saveHarnessState(localDir, localState);

			const second = await harness.session.refine({ promote: { kind: "memory", id: "note" } });
			expect(second.appliedEdits[0]).toMatchObject({ action: "update", applied: true });
			expect(second.appliedEdits[0]?.after).toMatchObject({ content: "v2" });

			const teamDir = getTeamHarnessStateDir(harness.tempDir);
			const reloaded = loadHarnessState(teamDir, "team");
			expect(Object.keys(reloaded.entries.memory)).toEqual(["note"]);
			expect(reloaded.entries.memory.note).toMatchObject({ content: "v2", version: 2 });
		} finally {
			harness.cleanup();
		}
	});

	it("rejects promoting an entry that does not exist", async () => {
		const harness = await createHarness({ persistSession: true });
		try {
			await expect(harness.session.refine({ promote: { kind: "memory", id: "does_not_exist" } })).rejects.toThrow(
				'No memory harness entry found for id "does_not_exist" to promote',
			);
		} finally {
			harness.cleanup();
		}
	});

	it("makes a promoted team entry visible in the session's merged harness overview", async () => {
		const harness = await createHarness({ persistSession: true });
		try {
			const localDir = getLocalHarnessStateDir(harness.session.sessionManager.getSessionArtifactDir());
			if (!localDir) throw new Error("expected a persisted session to have a local harness dir");
			const localState = loadHarnessState(localDir, "local");
			applyRefinementProposal(
				localState,
				{
					summary: "Record a lesson",
					rationale: "test",
					expectedOutcome: "test",
					edits: [
						{
							action: "create",
							kind: "memory",
							id: "team_visible",
							title: "Team visible",
							content: "shared fact",
						},
					],
				},
				{ id: "refine_seed", scope: "local" },
			);
			saveHarnessState(localDir, localState);

			await harness.session.refine({ promote: { kind: "memory", id: "team_visible" } });

			const overview = (
				harness.session as unknown as { _loadMergedHarnessState(): unknown }
			)._loadMergedHarnessState();
			expect(JSON.stringify(overview)).toContain("shared fact");
		} finally {
			harness.cleanup();
		}
	});
});
