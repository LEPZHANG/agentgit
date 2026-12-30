import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import type { InboxItem } from "./discovery.ts";
import type { ResumeOptions } from "./service.ts";

export interface LaunchAgit {
	cachedHandoffs(cwd: string): InboxItem[];
	ignoreHandoff(handoffId: string): void;
	newTask(title: string, cwd: string): void;
	resume(options: ResumeOptions): void;
}

export interface LaunchDependencies {
	interactive: boolean;
	question(query: string): Promise<string>;
	write(message: string): void;
	run(args: string[], cwd: string): number;
}

const PI_COMMANDS = new Set(["install", "remove", "uninstall", "update", "list", "config", "auth", "mcp"]);
const PI_NONINTERACTIVE_FLAGS = new Set([
	"--print",
	"-p",
	"--help",
	"-h",
	"--version",
	"-v",
	"--export",
	"--list-models",
]);
const PI_SESSION_FLAGS = new Set([
	"--continue",
	"-c",
	"--resume",
	"-r",
	"--session",
	"--session-id",
	"--fork",
	"--no-session",
]);

export function isInteractivePiInvocation(args: string[], stdinIsTTY: boolean, stdoutIsTTY: boolean): boolean {
	if (!stdinIsTTY || !stdoutIsTTY || (args[0] && PI_COMMANDS.has(args[0]))) return false;
	for (let index = 0; index < args.length; index += 1) {
		const argument = args[index];
		if (argument === "--") break;
		if (PI_NONINTERACTIVE_FLAGS.has(argument) || PI_SESSION_FLAGS.has(argument)) return false;
		if (argument === "--mode" && (args[index + 1] === "json" || args[index + 1] === "rpc")) return false;
	}
	return true;
}

export function shellInit(): string {
	return ["pi() {", '\tcommand agit launch pi "$@"', "}", ""].join("\n");
}

export function runPi(args: string[], cwd: string): number {
	const result = spawnSync("pi", args, { cwd, env: process.env, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== null) return result.status;
	return result.signal ? 128 + constants.signals[result.signal] : 1;
}

function printHandoffs(items: InboxItem[], write: (message: string) => void): void {
	write(`Agent Git：当前项目有 ${items.length} 条交接（本地缓存）`);
	items.forEach((item, index) => {
		const handoff = item.remoteTask?.handoff;
		write(`[${index + 1}] ${item.title} · 来自 ${handoff?.from ?? "未知设备"}`);
		if (handoff) write(`    下一步：${handoff.next_action}`);
	});
	write("[Enter] 继续第一项  [编号] 继续指定项  [N] 新建  [I] 忽略  [D] 直接进入");
}

function selectedItem(items: InboxItem[], answer: string): InboxItem | undefined {
	const index = answer === "" ? 0 : Number(answer) - 1;
	return Number.isInteger(index) ? items[index] : undefined;
}

export async function launchPi(
	agit: LaunchAgit | null,
	args: string[],
	cwd: string,
	dependencies: LaunchDependencies,
): Promise<number> {
	if (!dependencies.interactive || !agit) return dependencies.run(args, cwd);
	const items = agit.cachedHandoffs(cwd);
	if (items.length === 0) return dependencies.run(args, cwd);
	printHandoffs(items, dependencies.write);
	while (true) {
		const answer = (await dependencies.question("agit-launch> ")).trim();
		const item = selectedItem(items, answer);
		if (item) {
			agit.resume({ cwd, taskId: item.taskId, harness: "pi", harnessArgs: args });
			return 0;
		}
		const choice = answer.toLowerCase();
		if (choice === "d") return dependencies.run(args, cwd);
		if (choice === "n") {
			const title = (await dependencies.question("新任务标题：")).trim();
			if (title) agit.newTask(title, cwd);
			return dependencies.run(args, cwd);
		}
		if (choice === "i") {
			let ignored = items[0];
			if (items.length > 1) {
				const selection = (await dependencies.question("忽略编号：")).trim();
				const candidate = selectedItem(items, selection);
				if (!candidate) {
					dependencies.write("请输入有效的交接编号。");
					continue;
				}
				ignored = candidate;
			}
			const handoffId = ignored.remoteTask?.handoff?.id;
			if (handoffId) agit.ignoreHandoff(handoffId);
			return dependencies.run(args, cwd);
		}
		dependencies.write("请输入交接编号、N、I 或 D。");
	}
}
