import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import type { NotificationCandidate } from "./notifications.ts";

export type NotificationAction = "none" | "snooze" | "view";

export interface CommandResult {
	status: number | null;
	stdout: string;
	error?: Error;
}

export type CommandRunner = (command: string, args: string[]) => CommandResult;

export interface SystemNotificationOptions {
	platform?: NodeJS.Platform;
	run?: CommandRunner;
}

function run(command: string, args: string[]): CommandResult {
	const result = spawnSync(command, args, { encoding: "utf8", env: process.env });
	return { status: result.status, stdout: result.stdout ?? "", error: result.error };
}

function assertCommand(result: CommandResult, command: string): void {
	if (result.error || result.status !== 0) {
		throw new Error(`${command} failed: ${result.error?.message ?? `exit ${result.status}`}`);
	}
}

function appleScriptString(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function notificationMessage(alerts: NotificationCandidate[]): { title: string; body: string } {
	const handoffs = alerts.filter((alert) => alert.kind === "handoff").length;
	const diverged = alerts.filter((alert) => alert.kind === "diverged").length;
	const parts: string[] = [];
	if (handoffs) parts.push(`${handoffs} 项交接等待处理`);
	if (diverged) parts.push(`${diverged} 项任务进度分叉`);
	return { title: "Agent Git", body: parts.join("，") };
}

export function deliverSystemNotification(
	alerts: NotificationCandidate[],
	options: SystemNotificationOptions = {},
): NotificationAction {
	if (alerts.length === 0) return "none";
	const platform = options.platform ?? process.platform;
	const runner = options.run ?? run;
	const { title, body } = notificationMessage(alerts);
	if (platform === "darwin") {
		const script = `display dialog "${appleScriptString(body)}" with title "${appleScriptString(title)}" buttons {"稍后提醒", "查看接续方案"} default button "查看接续方案"`;
		const result = runner("osascript", ["-e", script]);
		assertCommand(result, "osascript");
		return result.stdout.includes("button returned:查看接续方案") ? "view" : "snooze";
	}
	if (platform === "linux") {
		assertCommand(runner("notify-send", [title, body]), "notify-send");
		return "none";
	}
	throw new Error(`Background notifications are not supported on ${platform}`);
}

export function openReviewInTerminal(home: string): void {
	const executable = process.argv[1];
	if (!executable) throw new Error("Cannot locate the agit CLI for the review window");
	const args = [
		"-a",
		"Terminal",
		process.execPath,
		"--args",
		...process.execArgv,
		resolve(executable),
		"--home",
		home,
		"inbox",
	];
	assertCommand(run("open", args), "open");
}
