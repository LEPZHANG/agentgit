import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Cache } from "../src/cache.ts";
import { checkNotifications, DEFAULT_SNOOZE_MS, type NotificationAgit } from "../src/daemon.ts";
import type { InboxCategory, InboxItem } from "../src/discovery.ts";
import type { Handoff, Task } from "../src/model.ts";
import { evaluateNotifications, type NotificationCandidate, notificationState } from "../src/notifications.ts";
import type { NotificationResult } from "../src/service.ts";
import { deliverSystemNotification, notificationMessage } from "../src/system-notifications.ts";

const DEVICE = "device_00000000-0000-0000-0000-000000000001";
const NOW = new Date("2026-01-01T00:00:00.000Z");

function item(category: InboxCategory, taskId: string, handoffId?: string): InboxItem {
	const checkpoint = "cp_00000000-0000-0000-0000-000000000001";
	const handoff: Handoff | null = handoffId
		? {
				id: handoffId,
				from_device_id: "device_00000000-0000-0000-0000-000000000002",
				from: "ubuntu",
				to_device_id: DEVICE,
				to: "mac",
				checkpoint,
				next_action: "继续",
				status: "pending",
				created_at: NOW.toISOString(),
				accepted_by: null,
				accepted_at: null,
			}
		: null;
	const task: Task = {
		schema_version: 1,
		task_id: taskId,
		project_id: "project_00000000-0000-0000-0000-000000000001",
		title: `敏感标题 ${taskId}`,
		status: handoff ? "handoff_ready" : "paused",
		revision: 1,
		head_checkpoint: checkpoint,
		last_harness: null,
		handoff,
		created_at: NOW.toISOString(),
		updated_at: NOW.toISOString(),
	};
	const localTask =
		category === "diverged" ? { ...task, head_checkpoint: "cp_00000000-0000-0000-0000-000000000002" } : null;
	return { task, localTask, remoteTask: task, taskId, title: task.title, category, relation: "remote_only" };
}

function candidate(cache: Cache, handoffId = "handoff_1"): NotificationCandidate {
	return evaluateNotifications([item("handoff", "task_1", handoffId)], DEVICE, cache, NOW).pending[0];
}

class FakeNotificationAgit implements NotificationAgit {
	result: NotificationResult;
	marked: NotificationCandidate[] = [];
	snoozed: Array<{ candidate: NotificationCandidate; until: string }> = [];

	constructor(result: NotificationResult) {
		this.result = result;
	}

	notifications(): NotificationResult {
		return this.result;
	}

	markNotification(value: NotificationCandidate): void {
		this.marked.push(value);
	}

	snoozeNotification(value: NotificationCandidate, until: string): void {
		this.snoozed.push({ candidate: value, until });
	}
}

describe("background notifications", () => {
	let cache: Cache;

	beforeEach(() => {
		cache = new Cache(":memory:");
	});

	afterEach(() => {
		cache.close();
	});

	it("notifies only handoffs and divergent tasks", () => {
		const result = evaluateNotifications(
			[
				item("handoff", "task_1", "handoff_1"),
				item("paused", "task_2"),
				item("remote_ahead", "task_3"),
				item("diverged", "task_4"),
			],
			DEVICE,
			cache,
			NOW,
		);
		expect(result.pending.map((alert) => alert.kind)).toEqual(["handoff", "diverged"]);
		expect(result.activeKeys).toHaveLength(2);
	});

	it("deduplicates by handoff and checkpoint while resurfacing a new handoff", () => {
		const first = evaluateNotifications([item("handoff", "task_1", "handoff_1")], DEVICE, cache, NOW).pending[0];
		cache.saveNotificationState(notificationState(first, null, { lastNotifiedAt: NOW.toISOString() }));
		expect(evaluateNotifications([item("handoff", "task_1", "handoff_1")], DEVICE, cache, NOW).pending).toEqual([]);
		expect(evaluateNotifications([item("handoff", "task_1", "handoff_2")], DEVICE, cache, NOW).pending).toHaveLength(
			1,
		);
	});

	it("re-evaluates a snoozed handoff after thirty minutes", () => {
		const first = evaluateNotifications([item("handoff", "task_1", "handoff_1")], DEVICE, cache, NOW).pending[0];
		const until = new Date(NOW.getTime() + DEFAULT_SNOOZE_MS).toISOString();
		cache.saveNotificationState(
			notificationState(first, null, { lastNotifiedAt: NOW.toISOString(), snoozedUntil: until }),
		);
		expect(
			evaluateNotifications([item("handoff", "task_1", "handoff_1")], DEVICE, cache, new Date(NOW.getTime() + 1000))
				.pending,
		).toEqual([]);
		expect(
			evaluateNotifications(
				[item("handoff", "task_1", "handoff_1")],
				DEVICE,
				cache,
				new Date(NOW.getTime() + DEFAULT_SNOOZE_MS),
			).pending,
		).toHaveLength(1);
	});

	it("suppresses dismissed reminders and prunes inactive notification state", () => {
		const first = evaluateNotifications([item("handoff", "task_1", "handoff_1")], DEVICE, cache, NOW).pending[0];
		cache.saveNotificationState(notificationState(first, null, { lastNotifiedAt: NOW.toISOString() }));
		cache.dismissHandoff("handoff_1", NOW.toISOString());
		const result = evaluateNotifications([item("handoff", "task_1", "handoff_1")], DEVICE, cache, NOW);
		expect(result.pending).toEqual([]);
		expect(result.activeKeys).toEqual([]);
		cache.pruneNotificationStates(result.activeKeys);
		expect(cache.getNotificationState(first.key)).toBeNull();
	});

	it("keeps sensitive task titles out of notification text", () => {
		const alerts = [
			candidate(cache, "handoff_1"),
			candidate(cache, "handoff_2"),
			evaluateNotifications([item("diverged", "task_3")], DEVICE, cache, NOW).pending[0],
		];
		const message = notificationMessage(alerts);
		expect(message.body).toBe("2 项交接等待处理，1 项任务进度分叉");
		expect(message.body).not.toContain("敏感标题");
	});

	it("maps macOS dialog actions and uses Linux system notifications", () => {
		const alert = candidate(cache);
		const view = deliverSystemNotification([alert], {
			platform: "darwin",
			run: () => ({ status: 0, stdout: "button returned:查看接续方案" }),
		});
		expect(view).toBe("view");
		let command = "";
		let args: string[] = [];
		const linux = deliverSystemNotification([alert], {
			platform: "linux",
			run: (name, values) => {
				command = name;
				args = values;
				return { status: 0, stdout: "" };
			},
		});
		expect(linux).toBe("none");
		expect(command).toBe("notify-send");
		expect(args[1]).toBe("1 项交接等待处理");
		expect(args[1]).not.toContain("敏感标题");
	});

	it("does not notify from stale offline cache", () => {
		const agit = new FakeNotificationAgit({
			refresh: { ok: false, error: "offline", last_success: NOW.toISOString() },
			alerts: [candidate(cache)],
		});
		let delivered = 0;
		checkNotifications(agit, {
			deliver: () => {
				delivered += 1;
				return "none";
			},
		});
		expect(delivered).toBe(0);
		expect(agit.marked).toEqual([]);
	});

	it("snoozes all grouped alerts without marking them delivered", () => {
		const alerts = [candidate(cache, "handoff_1"), candidate(cache, "handoff_2")];
		const agit = new FakeNotificationAgit({
			refresh: { ok: true, error: null, last_success: NOW.toISOString() },
			alerts,
		});
		checkNotifications(agit, { now: () => NOW, deliver: () => "snooze" });
		expect(agit.marked).toEqual([]);
		expect(agit.snoozed).toEqual(
			alerts.map((candidate) => ({
				candidate,
				until: new Date(NOW.getTime() + DEFAULT_SNOOZE_MS).toISOString(),
			})),
		);
	});

	it("marks delivered alerts and opens review without resuming", () => {
		const alerts = [candidate(cache)];
		const agit = new FakeNotificationAgit({
			refresh: { ok: true, error: null, last_success: NOW.toISOString() },
			alerts,
		});
		let opened = 0;
		checkNotifications(agit, {
			now: () => NOW,
			deliver: () => "view",
			openReview: () => {
				opened += 1;
			},
		});
		expect(agit.marked).toEqual(alerts);
		expect(opened).toBe(1);
	});
});
