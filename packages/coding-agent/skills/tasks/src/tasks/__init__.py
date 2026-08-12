"""Task graph: a DAG of subtasks with typed status and durable checkpoints,
so a killed/interrupted long run resumes from the last completed node
instead of restarting, rather than a flat turn/token/time budget with no
memory of what was already done (see UPGRADE_SPECS.md #3).

Thin wrapper around the host's `tasks.*` request bridge -- the same
kernel<->host comm mechanism `rlm.run` uses. The checkpoint file lives
host-side under this session's own artifact dir (`.../tasks/task_graph.json`)
and requires a persisted session; a non-persisted (`--no-session`) run will
get a clear error from the host instead of silently losing state.

Decomposing a goal into nodes is the *model's* job (typically a first
`rlm()` planning pass this skill's `create()` records); this skill only
persists and reports on the graph the model builds, and integrates with
`--goal` as the plan that serves that objective, not a replacement for it.
"""

from __future__ import annotations

from typing import Any

from rlm import host_request

__all__ = ["create", "set_status", "list_nodes", "run"]


async def create(
	description: str,
	*,
	id: str | None = None,
	dependencies: list[str] | None = None,
) -> dict[str, Any]:
	"""Create a task graph node and return it.

	`dependencies` are other node ids that must reach status "done" before
	this node is ready to run (see `list_nodes()`'s `ready` list). Omitting
	`id` derives one from `description`.
	"""
	payload: dict[str, Any] = {"description": description}
	if id is not None:
		payload["id"] = id
	if dependencies is not None:
		payload["dependencies"] = dependencies
	return await host_request("tasks.create", payload)


async def set_status(
	id: str,
	status: str,
	*,
	result: str | None = None,
	rlm_child_id: str | None = None,
) -> dict[str, Any]:
	"""Update a node's status ("pending" | "running" | "done" | "failed") and return it.

	Pass `rlm_child_id` (the `rlm_child_id` from an `rlm()` spawn handle) to
	record which subagent worked the node, and `result` with a short summary
	once it reaches "done" or "failed".
	"""
	payload: dict[str, Any] = {"id": id, "status": status}
	if result is not None:
		payload["result"] = result
	if rlm_child_id is not None:
		payload["rlm_child_id"] = rlm_child_id
	return await host_request("tasks.update_status", payload)


async def list_nodes() -> dict[str, Any]:
	"""List every node plus which ids are currently "ready" (pending, all dependencies done).

	On a resumed session, nodes already "done" are unchanged and excluded
	from `ready`; a node left "running" when a previous process was killed
	is reset to "pending" (and included in `ready`, dependencies permitting)
	the first time this or any other `tasks.*` call runs in the session.
	"""
	return await host_request("tasks.list")


async def run(description: str, **kwargs: Any) -> dict[str, Any]:
	"""Alias for `create()` so the skill is directly callable: `await tasks(description)`."""
	return await create(description, **kwargs)
