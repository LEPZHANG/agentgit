import type { Checkpoint, Snapshot, Task } from "./model.ts";

export type VersionRelation = "same" | "local_ahead" | "remote_ahead" | "diverged" | "local_only" | "remote_only";
export type InboxCategory = "handoff" | "paused" | "synced" | VersionRelation | "invalid";

export interface InboxItem {
	task: Task | null;
	localTask: Task | null;
	remoteTask: Task | null;
	taskId: string;
	title: string;
	category: InboxCategory;
	relation: VersionRelation | "unknown";
	error?: string;
}

function isAncestor(ancestor: string | null, descendant: string | null, checkpoints: Map<string, Checkpoint>): boolean {
	if (ancestor === null) return true;
	let current = descendant;
	const visited = new Set<string>();
	while (current !== null) {
		if (current === ancestor) return true;
		if (visited.has(current)) throw new Error(`Checkpoint cycle detected at ${current}`);
		visited.add(current);
		const checkpoint = checkpoints.get(current);
		if (!checkpoint) throw new Error(`Missing checkpoint ${current}`);
		current = checkpoint.parent_id;
	}
	return false;
}

function validateChain(head: string | null, checkpoints: Map<string, Checkpoint>): void {
	let current = head;
	const visited = new Set<string>();
	while (current !== null) {
		if (visited.has(current)) throw new Error(`Checkpoint cycle detected at ${current}`);
		visited.add(current);
		const checkpoint = checkpoints.get(current);
		if (!checkpoint) throw new Error(`Missing checkpoint ${current}`);
		current = checkpoint.parent_id;
	}
}

function compare(local: Task | null, remote: Task | null, checkpoints: Map<string, Checkpoint>): VersionRelation {
	if (!local) return "remote_only";
	if (!remote) return "local_only";
	const localHead = local.head_checkpoint;
	const remoteHead = remote.head_checkpoint;
	validateChain(localHead, checkpoints);
	validateChain(remoteHead, checkpoints);
	if (localHead === remoteHead) return "same";
	if (isAncestor(localHead, remoteHead, checkpoints)) return "remote_ahead";
	if (isAncestor(remoteHead, localHead, checkpoints)) return "local_ahead";
	return "diverged";
}

function hasValidHandoffCheckpoint(task: Task, checkpoints: Map<string, Checkpoint>): string | null {
	if (task.handoff && !checkpoints.has(task.handoff.checkpoint)) {
		return `Missing handoff checkpoint ${task.handoff.checkpoint}`;
	}
	if (task.handoff) validateChain(task.handoff.checkpoint, checkpoints);
	if (task.head_checkpoint && !checkpoints.has(task.head_checkpoint)) {
		return `Missing checkpoint ${task.head_checkpoint}`;
	}
	return null;
}

export function discover(local: Snapshot | null, remote: Snapshot | null, deviceId: string): InboxItem[] {
	const ids = new Set<string>();
	for (const snapshot of [local, remote]) {
		for (const id of snapshot?.tasks.keys() ?? []) ids.add(id);
		for (const id of snapshot?.errors.keys() ?? []) {
			if (id.startsWith("task_")) ids.add(id);
		}
	}
	const checkpoints = new Map<string, Checkpoint>();
	for (const checkpoint of local?.checkpoints.values() ?? []) checkpoints.set(checkpoint.checkpoint_id, checkpoint);
	for (const checkpoint of remote?.checkpoints.values() ?? []) checkpoints.set(checkpoint.checkpoint_id, checkpoint);
	const items: InboxItem[] = [];
	for (const taskId of ids) {
		const localTask = local?.tasks.get(taskId) ?? null;
		const remoteTask = remote?.tasks.get(taskId) ?? null;
		const task = remoteTask ?? localTask;
		const title = task?.title ?? taskId;
		const error = remote?.errors.get(taskId) ?? local?.errors.get(taskId);
		if (error) {
			items.push({ task, localTask, remoteTask, taskId, title, category: "invalid", relation: "unknown", error });
			continue;
		}
		let relation: VersionRelation;
		try {
			relation = compare(localTask, remoteTask, checkpoints);
			const checkpointError = task ? hasValidHandoffCheckpoint(task, checkpoints) : null;
			if (checkpointError) throw new Error(checkpointError);
		} catch (cause) {
			items.push({
				task,
				localTask,
				remoteTask,
				taskId,
				title,
				category: "invalid",
				relation: "unknown",
				error: cause instanceof Error ? cause.message : String(cause),
			});
			continue;
		}
		const handoff = remoteTask?.handoff;
		const targetedHandoff =
			handoff?.status === "pending" &&
			(handoff.to_device_id === null || handoff.to_device_id === deviceId) &&
			handoff.from_device_id !== deviceId;
		const category: InboxCategory = targetedHandoff
			? "handoff"
			: relation === "same"
				? "synced"
				: relation === "remote_only"
					? "paused"
					: relation;
		items.push({ task, localTask, remoteTask, taskId, title, category, relation });
	}
	return items.sort((left, right) => {
		if (left.category === "handoff" && right.category !== "handoff") return -1;
		if (right.category === "handoff" && left.category !== "handoff") return 1;
		return left.title.localeCompare(right.title);
	});
}
