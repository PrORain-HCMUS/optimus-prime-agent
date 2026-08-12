import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createTaskNode,
	emptyTaskGraphState,
	formatTaskGraphForDisplay,
	getReadyTaskNodes,
	getTaskGraphStateDir,
	getTaskGraphStatePath,
	loadTaskGraphState,
	resetInterruptedTaskNodes,
	saveTaskGraphState,
	TaskGraphValidationError,
	taskGraphProgress,
	updateTaskNodeStatus,
} from "../src/core/task-graph.js";

describe("task graph", () => {
	const tempDirs: string[] = [];
	function makeTempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "prime-agent-task-graph-test-"));
		tempDirs.push(dir);
		return dir;
	}
	afterEach(() => {
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	it("uses a tasks/task_graph.json path under the session artifact dir", () => {
		const artifactDir = makeTempDir();
		const dir = getTaskGraphStateDir(artifactDir);
		expect(dir).toBe(join(artifactDir, "tasks"));
		expect(getTaskGraphStatePath(dir)).toBe(join(dir, "task_graph.json"));
	});

	it("loads an empty graph when nothing is persisted yet", () => {
		const dir = getTaskGraphStateDir(makeTempDir());
		const state = loadTaskGraphState(dir);
		expect(state.nodes).toEqual({});
		expect(state.schema).toBe(1);
	});

	it("creates nodes, rejects unknown dependencies, and rejects duplicate ids", () => {
		const state = emptyTaskGraphState("ship the feature");
		const a = createTaskNode(state, { id: "a", description: "Set up scaffolding" });
		expect(a).toMatchObject({ id: "a", status: "pending", dependencies: [], attempts: 0 });

		const b = createTaskNode(state, { id: "b", description: "Build on scaffolding", dependencies: ["a"] });
		expect(b.dependencies).toEqual(["a"]);

		expect(() => createTaskNode(state, { id: "a", description: "duplicate" })).toThrow(TaskGraphValidationError);
		expect(() => createTaskNode(state, { id: "c", description: "bad dep", dependencies: ["missing"] })).toThrow(
			TaskGraphValidationError,
		);
		expect(() => createTaskNode(state, { id: "d", description: "  " })).toThrow(TaskGraphValidationError);
	});

	it("derives an id from the description when none is given", () => {
		const state = emptyTaskGraphState();
		const node = createTaskNode(state, { description: "Write the README!" });
		expect(node.id).toBe("write_the_readme");
	});

	it("computes ready nodes respecting dependency order", () => {
		const state = emptyTaskGraphState();
		createTaskNode(state, { id: "a", description: "first" });
		createTaskNode(state, { id: "b", description: "second", dependencies: ["a"] });
		createTaskNode(state, { id: "c", description: "third", dependencies: ["b"] });

		expect(getReadyTaskNodes(state).map((n) => n.id)).toEqual(["a"]);

		updateTaskNodeStatus(state, "a", "done", { result: "scaffolding created" });
		expect(getReadyTaskNodes(state).map((n) => n.id)).toEqual(["b"]);

		updateTaskNodeStatus(state, "b", "failed", { result: "hit an error" });
		expect(getReadyTaskNodes(state)).toEqual([]);
	});

	it("tracks attempts only on transitions into running", () => {
		const state = emptyTaskGraphState();
		createTaskNode(state, { id: "a", description: "first" });
		updateTaskNodeStatus(state, "a", "running");
		updateTaskNodeStatus(state, "a", "failed", { result: "boom" });
		updateTaskNodeStatus(state, "a", "running");
		expect(state.nodes.a?.attempts).toBe(2);
	});

	it("rejects updating an unknown node", () => {
		const state = emptyTaskGraphState();
		expect(() => updateTaskNodeStatus(state, "missing", "done")).toThrow(TaskGraphValidationError);
	});

	it("round-trips through save/load, preserving node state", () => {
		const dir = getTaskGraphStateDir(makeTempDir());
		const state = emptyTaskGraphState("ship it");
		createTaskNode(state, { id: "a", description: "first" });
		createTaskNode(state, { id: "b", description: "second", dependencies: ["a"] });
		updateTaskNodeStatus(state, "a", "done", { result: "ok", rlmChildId: "sub-123" });
		saveTaskGraphState(dir, state);

		const reloaded = loadTaskGraphState(dir);
		expect(reloaded.goal).toBe("ship it");
		expect(reloaded.nodes.a).toMatchObject({ status: "done", result: "ok", rlmChildId: "sub-123" });
		expect(reloaded.nodes.b).toMatchObject({ status: "pending", dependencies: ["a"] });
	});

	it("resumes correctly: a checkpointed done node is not re-run, a stale running node is reset to pending", () => {
		const dir = getTaskGraphStateDir(makeTempDir());
		const state = emptyTaskGraphState();
		createTaskNode(state, { id: "a", description: "finished before the crash" });
		createTaskNode(state, { id: "b", description: "in progress when the process was killed" });
		createTaskNode(state, { id: "c", description: "never started", dependencies: ["a"] });
		updateTaskNodeStatus(state, "a", "done", { result: "done before crash" });
		updateTaskNodeStatus(state, "b", "running");
		saveTaskGraphState(dir, state);

		// Simulate a fresh process reopening the same session artifact dir.
		const resumed = loadTaskGraphState(dir);
		expect(resumed.nodes.a?.status).toBe("done");
		expect(resumed.nodes.b?.status).toBe("running");

		const reset = resetInterruptedTaskNodes(resumed);
		expect(reset).toEqual(["b"]);
		expect(resumed.nodes.b?.status).toBe("pending");

		// "a" (done) is correctly skipped; "b" (reset) and "c" (blocked on "a",
		// which is done) both become ready without redoing "a"'s work.
		expect(
			getReadyTaskNodes(resumed)
				.map((n) => n.id)
				.sort(),
		).toEqual(["b", "c"]);
	});

	it("degrades to an empty graph instead of throwing on a corrupt state file", () => {
		const dir = getTaskGraphStateDir(makeTempDir());
		mkdirSync(dir, { recursive: true });
		writeFileSync(getTaskGraphStatePath(dir), "not json", "utf8");

		expect(loadTaskGraphState(dir).nodes).toEqual({});
	});

	it("reports progress and formats a human-readable listing", () => {
		const state = emptyTaskGraphState("ship it");
		createTaskNode(state, { id: "a", description: "first" });
		createTaskNode(state, { id: "b", description: "second", dependencies: ["a"] });
		updateTaskNodeStatus(state, "a", "done", { result: "ok" });
		updateTaskNodeStatus(state, "b", "running");

		expect(taskGraphProgress(state)).toEqual({ total: 2, done: 1, failed: 0, pending: 0, running: 1 });
		const display = formatTaskGraphForDisplay(state);
		expect(display).toContain("Goal: ship it");
		expect(display).toContain("Progress: 1/2 done, 1 running");
		expect(display).toContain("[a] first");
		expect(display).toContain("[b] second (needs: a)");
	});

	it("reports 'no nodes yet' for an empty graph", () => {
		expect(formatTaskGraphForDisplay(emptyTaskGraphState())).toBe("No task graph nodes yet.");
	});
});
