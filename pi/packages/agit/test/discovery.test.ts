import { describe, expect, it } from "vitest";
import { discover } from "../src/discovery.ts";
import { type Checkpoint, emptySnapshot, type Handoff, type Snapshot, type Task } from "../src/model.ts";

const DEVICE = "device_00000000-0000-0000-0000-000000000001";
const OTHER = "device_00000000-0000-0000-0000-000000000002";

function task(id: string, head: string | null, handoff: Handoff | null = null): Task {
	return {
		schema_version: 1,
		task_id: id,
		project_id: "project_00000000-0000-0000-0000-000000000001",
		title: id,
		status: handoff ? "handoff_ready" : "paused",
		revision: 1,
		head_checkpoint: head,
		last_harness: null,
		handoff,
		created_at: "2026-01-01T00:00:00.000Z",
		updated_at: "2026-01-01T00:00:00.000Z",
	};
}

function checkpoint(taskId: string, id: string, parent: string | null): Checkpoint {
	return {
		schema_version: 1,
		checkpoint_id: id,
		task_id: taskId,
		project_id: "project_00000000-0000-0000-0000-000000000001",
		parent_id: parent,
		code: { remote: "example.test/repo", commit: "a".repeat(40) },
		summary: id,
		document_object: "b".repeat(64),
		session: null,
		device_id: DEVICE,
		created_at: "2026-01-01T00:00:00.000Z",
	};
}

function handoff(checkpointId: string, target: string | null = DEVICE): Handoff {
	return {
		id: "handoff_00000000-0000-0000-0000-000000000001",
		from_device_id: OTHER,
		from: "ubuntu",
		to_device_id: target,
		to: target ? "mac" : null,
		checkpoint: checkpointId,
		next_action: "continue",
		status: "pending",
		created_at: "2026-01-01T00:00:00.000Z",
		accepted_by: null,
		accepted_at: null,
	};
}

function snapshots(localTask: Task | null, remoteTask: Task | null, checkpoints: Checkpoint[]): [Snapshot, Snapshot] {
	const local = emptySnapshot();
	const remote = emptySnapshot();
	if (localTask) local.tasks.set(localTask.task_id, localTask);
	if (remoteTask) remote.tasks.set(remoteTask.task_id, remoteTask);
	for (const value of checkpoints) {
		local.checkpoints.set(value.checkpoint_id, value);
		remote.checkpoints.set(value.checkpoint_id, value);
	}
	return [local, remote];
}

describe("discovery", () => {
	const taskId = "task_00000000-0000-0000-0000-000000000001";
	const first = "cp_00000000-0000-0000-0000-000000000001";
	const second = "cp_00000000-0000-0000-0000-000000000002";
	const third = "cp_00000000-0000-0000-0000-000000000003";

	it("prioritizes a targeted handoff without a local task", () => {
		const remoteTask = task(taskId, first, handoff(first));
		const [local, remote] = snapshots(null, remoteTask, [checkpoint(taskId, first, null)]);
		expect(discover(local, remote, DEVICE)[0]).toMatchObject({ category: "handoff", relation: "remote_only" });
	});

	it("treats an ordinary remote task as paused", () => {
		const [local, remote] = snapshots(null, task(taskId, first), [checkpoint(taskId, first, null)]);
		expect(discover(local, remote, DEVICE)[0].category).toBe("paused");
	});

	it("does not surface another device's handoff", () => {
		const remoteTask = task(taskId, first, handoff(first, OTHER));
		const [local, remote] = snapshots(null, remoteTask, [checkpoint(taskId, first, null)]);
		expect(discover(local, remote, DEVICE)[0].category).toBe("paused");
	});

	it("compares checkpoint ancestry in both directions", () => {
		const chain = [checkpoint(taskId, first, null), checkpoint(taskId, second, first)];
		const [localBehind, remoteAhead] = snapshots(task(taskId, first), task(taskId, second), chain);
		expect(discover(localBehind, remoteAhead, DEVICE)[0].category).toBe("remote_ahead");
		const [localAhead, remoteBehind] = snapshots(task(taskId, second), task(taskId, first), chain);
		expect(discover(localAhead, remoteBehind, DEVICE)[0].category).toBe("local_ahead");
	});

	it("detects divergent heads", () => {
		const chain = [
			checkpoint(taskId, first, null),
			checkpoint(taskId, second, first),
			checkpoint(taskId, third, first),
		];
		const [local, remote] = snapshots(task(taskId, second), task(taskId, third), chain);
		expect(discover(local, remote, DEVICE)[0].category).toBe("diverged");
	});

	it("marks missing parents as invalid", () => {
		const [local, remote] = snapshots(task(taskId, second), task(taskId, second), [
			checkpoint(taskId, second, first),
		]);
		expect(discover(local, remote, DEVICE)[0]).toMatchObject({
			category: "invalid",
			error: `Missing checkpoint ${first}`,
		});
	});

	it("marks an undecryptable task as invalid instead of empty", () => {
		const remote = emptySnapshot();
		remote.errors.set(taskId, "wrong key");
		expect(discover(null, remote, DEVICE)[0]).toMatchObject({ category: "invalid", error: "wrong key" });
	});
});
