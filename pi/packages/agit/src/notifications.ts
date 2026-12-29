import type { Cache, NotificationState } from "./cache.ts";
import type { InboxItem } from "./discovery.ts";

export type NotificationKind = "handoff" | "diverged";

export interface NotificationCandidate {
	key: string;
	kind: NotificationKind;
	taskId: string;
	title: string;
	handoffId: string | null;
	checkpointId: string | null;
}

export interface NotificationEvaluation {
	activeKeys: string[];
	pending: NotificationCandidate[];
}

export type NotificationStore = Pick<Cache, "getNotificationState" | "isHandoffDismissed">;

export function evaluateNotifications(
	items: InboxItem[],
	deviceId: string,
	store: NotificationStore,
	now: Date,
): NotificationEvaluation {
	const activeKeys = new Set<string>();
	const pending: NotificationCandidate[] = [];
	for (const item of items) {
		let candidate: NotificationCandidate | null = null;
		const handoff = item.remoteTask?.handoff;
		if (item.category === "handoff" && handoff && !store.isHandoffDismissed(handoff.id)) {
			candidate = {
				key: `${deviceId}:handoff:${handoff.id}:${handoff.checkpoint}`,
				kind: "handoff",
				taskId: item.taskId,
				title: item.title,
				handoffId: handoff.id,
				checkpointId: handoff.checkpoint,
			};
		} else if (item.category === "diverged") {
			const localHead = item.localTask?.head_checkpoint ?? "none";
			const remoteHead = item.remoteTask?.head_checkpoint ?? "none";
			candidate = {
				key: `${deviceId}:diverged:${item.taskId}:${localHead}:${remoteHead}`,
				kind: "diverged",
				taskId: item.taskId,
				title: item.title,
				handoffId: null,
				checkpointId: item.remoteTask?.head_checkpoint ?? null,
			};
		}
		if (!candidate) continue;
		activeKeys.add(candidate.key);
		const state = store.getNotificationState(candidate.key);
		const snoozed = state?.snoozed_until ? Date.parse(state.snoozed_until) > now.getTime() : false;
		const expiredSnooze = state?.snoozed_until ? Date.parse(state.snoozed_until) <= now.getTime() : false;
		if (!snoozed && (!state?.last_notified_at || expiredSnooze)) pending.push(candidate);
	}
	return { activeKeys: [...activeKeys], pending };
}

export function notificationState(
	candidate: NotificationCandidate,
	state: NotificationState | null,
	values: { lastNotifiedAt?: string | null; snoozedUntil?: string | null },
): NotificationState {
	return {
		key: candidate.key,
		device_id: candidate.key.split(":", 1)[0],
		handoff_id: candidate.handoffId,
		checkpoint_id: candidate.checkpointId,
		last_notified_at: values.lastNotifiedAt === undefined ? (state?.last_notified_at ?? null) : values.lastNotifiedAt,
		snoozed_until: values.snoozedUntil === undefined ? (state?.snoozed_until ?? null) : values.snoozedUntil,
	};
}
