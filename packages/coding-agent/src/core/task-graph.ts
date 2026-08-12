/**
 * Task Graph With Checkpointing (see UPGRADE_SPECS.md #3).
 *
 * A DAG of subtasks -- each meant to become an `rlm()` call -- with typed
 * status and durable checkpoints, so a killed/interrupted long run can
 * resume from the last completed node instead of restarting from scratch.
 *
 * Storage follows the existing harness-state convention exactly: a single
 * JSON snapshot file, atomically rewritten on every mutation, under the
 * session's own artifact directory (see `agent-session.ts`'s
 * `_localHarnessStateDir()` for the sibling `harness/` convention this
 * mirrors). Resumability falls out of that for free: `-r`/`--resume` reopens
 * the same session artifact dir, so loading the snapshot on demand already
 * reflects whatever was last checkpointed, without any separate resume path.
 *
 * This is deliberately independent of `--autonomous` mode's flat turn/token/
 * time budget: the task graph is the *plan* a run works through; `--goal` is
 * the *objective* it serves. Both can be used together or independently.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type TaskNodeStatus = "pending" | "running" | "done" | "failed";

export interface TaskNode {
	id: string;
	description: string;
	/** Other node ids that must be "done" before this node is ready to run. */
	dependencies: string[];
	status: TaskNodeStatus;
	/** Summary of the `rlm()` result once the node completes (`done` or `failed`). */
	result?: string;
	/** id of the `rlm()` child that most recently worked this node, if any. */
	rlmChildId?: string;
	attempts: number;
	createdAt: string;
	updatedAt: string;
}

export interface TaskGraphState {
	schema: number;
	/** Free-text objective this graph serves; typically the active `--goal`. */
	goal?: string;
	nodes: Record<string, TaskNode>;
	createdAt: string;
	updatedAt: string;
}

const TASK_GRAPH_DIR_NAME = "tasks";
const TASK_GRAPH_FILE_NAME = "task_graph.json";
const CURRENT_SCHEMA = 1;

function now(): string {
	return new Date().toISOString();
}

export function emptyTaskGraphState(goal?: string): TaskGraphState {
	const timestamp = now();
	return { schema: CURRENT_SCHEMA, goal, nodes: {}, createdAt: timestamp, updatedAt: timestamp };
}

export function getTaskGraphStateDir(sessionArtifactDir: string): string {
	return join(sessionArtifactDir, TASK_GRAPH_DIR_NAME);
}

export function getTaskGraphStatePath(taskGraphStateDir: string): string {
	return join(taskGraphStateDir, TASK_GRAPH_FILE_NAME);
}

/** Loads the persisted graph, or an empty one if none exists yet or the file is unreadable/corrupt. */
export function loadTaskGraphState(taskGraphStateDir: string): TaskGraphState {
	const statePath = getTaskGraphStatePath(taskGraphStateDir);
	if (!existsSync(statePath)) {
		return emptyTaskGraphState();
	}
	try {
		const raw = JSON.parse(readFileSync(statePath, "utf8"));
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
			return emptyTaskGraphState();
		}
		const parsed = raw as Partial<TaskGraphState>;
		const nodes: Record<string, TaskNode> = {};
		if (parsed.nodes && typeof parsed.nodes === "object") {
			for (const [id, rawNode] of Object.entries(parsed.nodes)) {
				const node = normalizeLoadedNode(id, rawNode);
				if (node) nodes[id] = node;
			}
		}
		return {
			schema: typeof parsed.schema === "number" ? parsed.schema : 1,
			goal: typeof parsed.goal === "string" ? parsed.goal : undefined,
			nodes,
			createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : now(),
			updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : now(),
		};
	} catch {
		// A corrupt or unreadable state file must not crash the session; the
		// next save() rewrites it cleanly, matching loadHarnessState's contract.
		return emptyTaskGraphState();
	}
}

function normalizeLoadedNode(id: string, raw: unknown): TaskNode | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const entry = raw as Record<string, unknown>;
	if (typeof entry.description !== "string") return undefined;
	const status: TaskNodeStatus =
		entry.status === "pending" || entry.status === "running" || entry.status === "done" || entry.status === "failed"
			? entry.status
			: "pending";
	return {
		id,
		description: entry.description,
		dependencies: Array.isArray(entry.dependencies) ? entry.dependencies.filter((d) => typeof d === "string") : [],
		status,
		result: typeof entry.result === "string" ? entry.result : undefined,
		rlmChildId: typeof entry.rlmChildId === "string" ? entry.rlmChildId : undefined,
		attempts: typeof entry.attempts === "number" ? entry.attempts : 0,
		createdAt: typeof entry.createdAt === "string" ? entry.createdAt : now(),
		updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : now(),
	};
}

/** Atomically rewrite the snapshot (tmp file + rename), matching `saveHarnessState`. */
export function saveTaskGraphState(taskGraphStateDir: string, state: TaskGraphState): string {
	const statePath = getTaskGraphStatePath(taskGraphStateDir);
	const tempPath = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
	mkdirSync(taskGraphStateDir, { recursive: true });
	state.updatedAt = now();
	try {
		writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
		renameSync(tempPath, statePath);
	} finally {
		if (existsSync(tempPath)) {
			unlinkSync(tempPath);
		}
	}
	return statePath;
}

export class TaskGraphValidationError extends Error {}

/**
 * Add a node. Dependencies must already exist in the graph -- a node cannot
 * depend on itself or on a node created later -- which makes the graph
 * acyclic by construction without a separate cycle-detection pass.
 */
export function createTaskNode(
	state: TaskGraphState,
	options: { id?: string; description: string; dependencies?: string[] },
): TaskNode {
	const description = options.description?.trim();
	if (!description) {
		throw new TaskGraphValidationError("task description must not be empty");
	}
	const id = options.id?.trim() || slugifyTaskId(description);
	if (state.nodes[id]) {
		throw new TaskGraphValidationError(`task node "${id}" already exists`);
	}
	const dependencies = [...new Set(options.dependencies ?? [])];
	for (const dep of dependencies) {
		if (!state.nodes[dep]) {
			throw new TaskGraphValidationError(`task node "${id}" depends on unknown node "${dep}"`);
		}
	}
	const timestamp = now();
	const node: TaskNode = {
		id,
		description,
		dependencies,
		status: "pending",
		attempts: 0,
		createdAt: timestamp,
		updatedAt: timestamp,
	};
	state.nodes[id] = node;
	return node;
}

function slugifyTaskId(description: string): string {
	return (
		description
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "_")
			.replace(/^_+|_+$/g, "")
			.slice(0, 48) || "task"
	);
}

export function updateTaskNodeStatus(
	state: TaskGraphState,
	id: string,
	status: TaskNodeStatus,
	options: { result?: string; rlmChildId?: string } = {},
): TaskNode {
	const node = state.nodes[id];
	if (!node) {
		throw new TaskGraphValidationError(`task node "${id}" not found`);
	}
	if (status === "running") {
		node.attempts += 1;
	}
	node.status = status;
	if (options.result !== undefined) node.result = options.result;
	if (options.rlmChildId !== undefined) node.rlmChildId = options.rlmChildId;
	node.updatedAt = now();
	return node;
}

/**
 * Nodes whose dependencies are all "done" and that are themselves still
 * "pending" -- exactly the set safe to admit next, respecting dependency
 * order. A resumed run naturally skips anything already "done".
 */
export function getReadyTaskNodes(state: TaskGraphState): TaskNode[] {
	return Object.values(state.nodes)
		.filter((node) => node.status === "pending")
		.filter((node) => node.dependencies.every((depId) => state.nodes[depId]?.status === "done"))
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/**
 * On resume, a node still marked "running" means the process was killed
 * mid-work: that work never completed, so treat it as not-yet-started again
 * rather than permanently stuck (and rather than silently marking it "done").
 * Call once when a session picks the graph back up, not on every load.
 */
export function resetInterruptedTaskNodes(state: TaskGraphState): string[] {
	const reset: string[] = [];
	for (const node of Object.values(state.nodes)) {
		if (node.status === "running") {
			node.status = "pending";
			node.updatedAt = now();
			reset.push(node.id);
		}
	}
	return reset;
}

export function taskGraphProgress(state: TaskGraphState): {
	total: number;
	done: number;
	failed: number;
	pending: number;
	running: number;
} {
	const nodes = Object.values(state.nodes);
	return {
		total: nodes.length,
		done: nodes.filter((n) => n.status === "done").length,
		failed: nodes.filter((n) => n.status === "failed").length,
		pending: nodes.filter((n) => n.status === "pending").length,
		running: nodes.filter((n) => n.status === "running").length,
	};
}

const STATUS_ICON: Record<TaskNodeStatus, string> = {
	pending: "○",
	running: "◐",
	done: "✓",
	failed: "✗",
};

/** Human-readable listing for `/tasks` and for the system-prompt hint. */
export function formatTaskGraphForDisplay(state: TaskGraphState): string {
	const nodes = Object.values(state.nodes).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	if (nodes.length === 0) {
		return "No task graph nodes yet.";
	}
	const progress = taskGraphProgress(state);
	const lines = [
		state.goal ? `Goal: ${state.goal}` : undefined,
		`Progress: ${progress.done}/${progress.total} done${progress.failed > 0 ? `, ${progress.failed} failed` : ""}${progress.running > 0 ? `, ${progress.running} running` : ""}`,
		"",
	].filter((line): line is string => line !== undefined);
	for (const node of nodes) {
		const deps = node.dependencies.length > 0 ? ` (needs: ${node.dependencies.join(", ")})` : "";
		const resultText = node.result ? ` -- ${node.result}` : "";
		lines.push(`${STATUS_ICON[node.status]} [${node.id}] ${node.description}${deps}${resultText}`);
	}
	return lines.join("\n");
}
