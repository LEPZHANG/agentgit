import type { NotificationCandidate } from "./notifications.ts";
import type { NotificationResult } from "./service.ts";
import { deliverSystemNotification, type NotificationAction } from "./system-notifications.ts";

export const DEFAULT_WATCH_INTERVAL_MS = 5 * 60 * 1000;
export const DEFAULT_SNOOZE_MS = 30 * 60 * 1000;

export interface NotificationAgit {
	notifications(): NotificationResult;
	markNotification(candidate: NotificationCandidate, notifiedAt: string): void;
	snoozeNotification(candidate: NotificationCandidate, until: string): void;
}

export interface NotificationCheckDependencies {
	now?: () => Date;
	deliver?: (alerts: NotificationCandidate[]) => NotificationAction;
	openReview?: () => void;
}

export interface WatchOptions extends NotificationCheckDependencies {
	intervalMs?: number;
	onError?: (error: Error) => void;
}

export function checkNotifications(
	agit: NotificationAgit,
	dependencies: NotificationCheckDependencies = {},
): NotificationResult {
	const result = agit.notifications();
	if (!result.refresh.ok || result.alerts.length === 0) return result;
	const now = dependencies.now?.() ?? new Date();
	const deliver = dependencies.deliver ?? deliverSystemNotification;
	const action = deliver(result.alerts);
	if (action === "snooze") {
		const until = new Date(now.getTime() + DEFAULT_SNOOZE_MS).toISOString();
		for (const alert of result.alerts) agit.snoozeNotification(alert, until);
	} else {
		const notifiedAt = now.toISOString();
		for (const alert of result.alerts) agit.markNotification(alert, notifiedAt);
		if (action === "view") dependencies.openReview?.();
	}
	return result;
}

export function startWatch(agit: NotificationAgit, options: WatchOptions = {}): () => void {
	let stopped = false;
	const check = () => {
		if (stopped) return;
		try {
			checkNotifications(agit, options);
		} catch (cause) {
			const error = cause instanceof Error ? cause : new Error(String(cause));
			if (options.onError) options.onError(error);
			else console.error(`agit watch: ${error.message}`);
		}
	};
	check();
	const timer = setInterval(check, options.intervalMs ?? DEFAULT_WATCH_INTERVAL_MS);
	return () => {
		stopped = true;
		clearInterval(timer);
	};
}
