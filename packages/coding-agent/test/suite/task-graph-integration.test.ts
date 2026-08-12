import { describe, expect, it } from "vitest";
import type { CustomMessage } from "../../src/core/messages.js";
import {
	getReadyTaskNodes,
	getTaskGraphStateDir,
	loadTaskGraphState,
	resetInterruptedTaskNodes,
} from "../../src/core/task-graph.js";
import { createHarness } from "./harness.js";

type TasksHandlers = {
	"tasks.create": (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
	"tasks.update_status": (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
	"tasks.list": (payload?: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

type SessionInternals = {
	_createKernelHostHandlers: () => TasksHandlers;
};

describe("task graph host bridge (rlm task_kind/tasks helpers)", () => {
	it("requires a persisted session", async () => {
		const harness = await createHarness();
		try {
			const handlers = (harness.session as unknown as SessionInternals)._createKernelHostHandlers();
			expect(handlers["tasks.create"]).toBeUndefined();
		} finally {
			harness.cleanup();
		}
	});

	it("creates, lists, and updates nodes; ready nodes respect dependency order", async () => {
		const harness = await createHarness({ persistSession: true });
		try {
			const handlers = (harness.session as unknown as SessionInternals)._createKernelHostHandlers();

			const a = await handlers["tasks.create"]({ id: "a", description: "Set up scaffolding" });
			expect(a).toMatchObject({ id: "a", status: "pending", dependencies: [] });

			const b = await handlers["tasks.create"]({
				id: "b",
				description: "Build on scaffolding",
				dependencies: ["a"],
			});
			expect(b).toMatchObject({ id: "b", dependencies: ["a"] });

			const listed1 = await handlers["tasks.list"]();
			expect(listed1.ready).toEqual(["a"]);
			expect((listed1.nodes as unknown[]).length).toBe(2);

			await handlers["tasks.update_status"]({ id: "a", status: "running" });
			const updated = await handlers["tasks.update_status"]({
				id: "a",
				status: "done",
				result: "scaffolding created",
				rlm_child_id: "sub-123",
			});
			expect(updated).toMatchObject({ status: "done", result: "scaffolding created", rlmChildId: "sub-123" });

			const listed2 = await handlers["tasks.list"]();
			expect(listed2.ready).toEqual(["b"]);
		} finally {
			harness.cleanup();
		}
	});

	it("rejects an unknown dependency and a duplicate id", async () => {
		const harness = await createHarness({ persistSession: true });
		try {
			const handlers = (harness.session as unknown as SessionInternals)._createKernelHostHandlers();
			await handlers["tasks.create"]({ id: "a", description: "first" });
			await expect(
				handlers["tasks.create"]({ id: "b", description: "bad", dependencies: ["missing"] }),
			).rejects.toThrow('task node "b" depends on unknown node "missing"');
			await expect(handlers["tasks.create"]({ id: "a", description: "dup" })).rejects.toThrow(
				'task node "a" already exists',
			);
		} finally {
			harness.cleanup();
		}
	});

	it("checkpoints every mutation durably to disk, so a killed-and-restarted process can resume from it", async () => {
		const harness = await createHarness({ persistSession: true });
		try {
			const handlers = (harness.session as unknown as SessionInternals)._createKernelHostHandlers();
			await handlers["tasks.create"]({ id: "a", description: "finished before the crash" });
			await handlers["tasks.create"]({ id: "b", description: "in progress when killed" });
			await handlers["tasks.create"]({ id: "c", description: "blocked on a", dependencies: ["a"] });
			await handlers["tasks.update_status"]({ id: "a", status: "done", result: "ok" });
			await handlers["tasks.update_status"]({ id: "b", status: "running" });

			const artifactDir = harness.session.sessionManager.getSessionArtifactDir();
			if (!artifactDir) throw new Error("expected a persisted session to have an artifact dir");
			// Read the raw on-disk checkpoint directly (bypassing the in-process
			// session entirely) -- this is what a *different*, freshly restarted
			// process would see after `-r`/`--resume` reopens the same session.
			const onDisk = loadTaskGraphState(getTaskGraphStateDir(artifactDir));
			expect(onDisk.nodes.a).toMatchObject({ status: "done", result: "ok" });
			// "b" was left mid-work (never reached "done" or "failed") -- exactly
			// the case resetInterruptedTaskNodes() fixes up on the next load, so a
			// resumed run treats it as not-yet-started rather than stuck or skipped.
			expect(onDisk.nodes.b?.status).toBe("running");
			expect(resetInterruptedTaskNodes(onDisk)).toEqual(["b"]);
			expect(
				getReadyTaskNodes(onDisk)
					.map((n) => n.id)
					.sort(),
			).toEqual(["b", "c"]);
		} finally {
			harness.cleanup();
		}
	});

	it("/tasks prints a human-readable listing", async () => {
		const harness = await createHarness({ persistSession: true });
		try {
			const handlers = (harness.session as unknown as SessionInternals)._createKernelHostHandlers();
			await handlers["tasks.create"]({ id: "a", description: "first task" });
			await handlers["tasks.update_status"]({ id: "a", status: "done", result: "shipped" });

			await harness.session.prompt("/tasks");

			const resultMessage = harness.session.messages.find(
				(message): message is CustomMessage =>
					message.role === "custom" &&
					typeof message.content === "string" &&
					message.content.includes("first task"),
			);
			expect(resultMessage?.content).toContain("[a] first task");
			expect(resultMessage?.content).toContain("shipped");
			expect(resultMessage?.content).toContain("Progress: 1/1 done");
		} finally {
			harness.cleanup();
		}
	});
});
