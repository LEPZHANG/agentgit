#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { harnessAdapter, harnessName } from "./adapters.ts";
import { installBackgroundService, uninstallBackgroundService } from "./background-service.ts";
import { agitPaths } from "./config.ts";
import type { ContextLevel } from "./context.ts";
import { startWatch } from "./daemon.ts";
import type { InboxItem } from "./discovery.ts";
import type { HarnessSessionInspection } from "./harness.ts";
import { isInteractivePiInvocation, launchPi, runPi, shellInit } from "./launcher.ts";
import { discoverHistoricalMaterials, type HistoricalInspection, inspectHistoricalMaterial } from "./materials.ts";
import { Agit, type InboxResult, type ResumeResult } from "./service.ts";
import { openReviewInTerminal } from "./system-notifications.ts";

interface ParsedArguments {
	positionals: string[];
	values: Map<string, string>;
	flags: Set<string>;
}

type WrapperCommand = { kind: "shell-init" } | { kind: "launch"; home?: string; harness: "pi"; harnessArgs: string[] };

const VALUE_OPTIONS = new Set([
	"home",
	"state",
	"device",
	"key",
	"key-file",
	"message",
	"next",
	"to",
	"task",
	"path",
	"harness",
	"session-id",
	"title",
	"fingerprint",
	"level",
	"max-tokens",
	"output",
	"cwd",
	"session-dir",
	"native-session",
]);
const FLAG_OPTIONS = new Set([
	"json",
	"yes",
	"view-only",
	"no-launch",
	"content",
	"new-task",
	"archive-only",
	"dry-run",
	"remote",
	"help",
]);

function parseArguments(args: string[]): ParsedArguments {
	const parsed: ParsedArguments = { positionals: [], values: new Map(), flags: new Set() };
	for (let index = 0; index < args.length; index += 1) {
		let argument = args[index];
		if (argument === "-m") argument = "--message";
		if (!argument.startsWith("--")) {
			parsed.positionals.push(argument);
			continue;
		}
		const equal = argument.indexOf("=");
		const name = argument.slice(2, equal < 0 ? undefined : equal);
		if (FLAG_OPTIONS.has(name)) {
			if (equal >= 0) throw new Error(`--${name} does not take a value`);
			parsed.flags.add(name);
			continue;
		}
		if (!VALUE_OPTIONS.has(name)) throw new Error(`Unknown option: --${name}`);
		const value = equal >= 0 ? argument.slice(equal + 1) : args[++index];
		if (value === undefined || value.length === 0) throw new Error(`--${name} requires a value`);
		parsed.values.set(name, value);
	}
	return parsed;
}

function parseWrapperCommand(args: string[]): WrapperCommand | null {
	let index = 0;
	let home: string | undefined;
	while (args[index] === "--home" || args[index]?.startsWith("--home=")) {
		const argument = args[index];
		if (argument === "--home") {
			home = args[index + 1];
			if (!home) throw new Error("--home requires a value");
			index += 2;
		} else {
			home = argument.slice("--home=".length);
			if (!home) throw new Error("--home requires a value");
			index += 1;
		}
	}
	const command = args[index];
	if (command === "shell-init") {
		if (args.length !== index + 1) throw new Error("shell-init does not take arguments");
		return { kind: "shell-init" };
	}
	if (command !== "launch") return null;
	const harness = args[index + 1];
	if (harness !== "pi") throw new Error("launch requires the pi harness");
	return { kind: "launch", home, harness, harnessArgs: args.slice(index + 2) };
}

function usage(): string {
	return `Agent Git：跨设备任务发现与接续

用法：
  agit init --state <git-remote> --device <alias> [--key <base64url> | --key-file <path>]
  agit key
  agit new "任务标题"
  agit commit -m "阶段进展" [--task <id>] [--next "下一步"]
  agit push
  agit handoff [--to <device>] --next "下一步" [--task <id>]
  agit [inbox] [--json]
  agit discover --path <directory> [--json]
  agit inspect --path <file> [--content] [--json]
  agit import --path <file> (--new-task --title <title> | --task <id> | --archive-only) [--dry-run] [--json]
  agit context --task <id> [--level <0|1|2|3|4>] [--max-tokens <count>] [--remote] [--json]
  agit harness [--harness <pi|kimi-code>] [--json]
  agit sessions [--harness <pi|kimi-code>] [--session-dir <directory>] [--json]
  agit session inspect (--path <pi-file> | --harness kimi-code --session-id <id>) [--content] [--json]
  agit session export (--path <pi-file> | --harness kimi-code --session-id <id>) --output <file> [--json]
  agit resume [--task <id>] [--path <directory>] [--view-only] [--yes] [--no-launch]
  agit resume [--task <id>] [--path <directory>] --native-session <pi-file> [--session-id <new-id>] [--yes]
  agit resume [--task <id>] [--path <directory>] --harness kimi-code --session-id <id> [--yes]
  agit launch pi [pi arguments...]
  agit shell-init
  agit notifications [--json]
  agit watch
  agit service <install|uninstall>

通用选项：--home <directory>、--json
接续默认启动新的 pi Session；--harness none 与 --no-launch 等价。
在 Shell 中执行 eval "$(agit shell-init)" 后，直接输入 pi 即可启用启动提醒。
agit service install 在 macOS 使用 launchd，在 Ubuntu 使用 systemd --user。`;
}

function printJson(value: unknown): void {
	console.log(JSON.stringify(value, null, 2));
}

function categoryLabel(item: InboxItem): string {
	switch (item.category) {
		case "handoff":
			return "交接给我";
		case "paused":
			return "其他暂停任务";
		case "same":
		case "synced":
			return "进度一致";
		case "remote_ahead":
			return "远端有更新";
		case "local_ahead":
		case "local_only":
			return "本地未上传";
		case "diverged":
			return "进度分叉";
		case "invalid":
			return "无法判断";
		case "remote_only":
			return "远端任务";
	}
}

function printInbox(result: InboxResult, deviceAlias: string): void {
	console.log(`${deviceAlias} · ${result.refresh.ok ? "远端已刷新" : "离线缓存"}`);
	if (!result.refresh.ok) {
		console.log(`刷新失败：${result.refresh.error}`);
		console.log(`上次成功刷新：${result.refresh.last_success ?? "从未"}`);
	}
	if (result.items.length === 0) {
		console.log("\n没有待接续任务。[N] 新建  [R] 刷新  [Q] 退出");
		return;
	}
	console.log("");
	result.items.forEach((item, index) => {
		console.log(`[${index + 1}] ${item.title} · ${categoryLabel(item)}`);
		const handoff = item.remoteTask?.handoff;
		if (handoff) console.log(`    下一步：${handoff.next_action}`);
		if (item.error) console.log(`    ${item.error}`);
	});
	console.log("\n[Enter] 接续第一项  [编号] 选择任务  [N] 新建  [R] 刷新  [Q] 退出");
}

function printPlan(result: ResumeResult): void {
	console.log(`任务：${result.task.title}`);
	console.log(`项目：${result.project.repository ?? "未知"}`);
	console.log(`提交：${result.checkpoint.code.commit ?? "未知"}`);
	console.log(`检查点：${result.checkpoint.checkpoint_id}`);
	console.log(`下一步：${result.task.handoff?.next_action ?? "继续当前任务"}`);
}

function printNativeInspection(result: HarnessSessionInspection): void {
	console.log(`Session：${result.session.name ?? result.session.session_id}`);
	console.log(`Harness：${result.session.harness}`);
	console.log(`路径：${result.session.path}`);
	console.log(`工作区：${result.session.cwd ?? "未知"}`);
	console.log(`创建时间：${result.session.created_at ?? "未知"}`);
	console.log(`修改时间：${result.session.modified_at ?? "未知"}`);
	console.log(`Session 版本：${result.session_version ?? "未知"}`);
	console.log(`父 Session：${result.parent_session_path ?? "未知"}`);
	console.log(`记录数：${result.record_count ?? "未知"}`);
	console.log(`用户消息：${result.user_messages ?? "未知"}`);
	console.log(`助手消息：${result.assistant_messages ?? "未知"}`);
	console.log(`工具调用：${result.tool_calls ?? "未知"}`);
}

function runHarnessCommand(command: string, parsed: ParsedArguments, jsonOutput: boolean): boolean {
	if (command === "harness") {
		const action = parsed.positionals.shift();
		if (action !== undefined && action !== "capabilities") throw new Error("harness supports only capabilities");
		const requested = parsed.values.get("harness");
		const names = requested ? [harnessName(requested)] : [harnessName("pi"), harnessName("kimi-code")];
		const result = names.map((name) => {
			const adapter = harnessAdapter(name, { sessionDir: parsed.values.get("session-dir") });
			return { harness: name, detected: adapter.detect(), capabilities: adapter.getCapabilities() };
		});
		if (jsonOutput) printJson(result);
		else {
			for (const item of result) {
				console.log(`${item.harness} · ${item.detected ? "检测到原生数据" : "未检测到原生数据"}`);
				for (const [capability, supported] of Object.entries(item.capabilities)) {
					console.log(`    ${capability}: ${supported ? "是" : "否"}`);
				}
			}
		}
		return true;
	}
	if (command === "sessions") {
		const name = harnessName(parsed.values.get("harness") ?? "pi");
		const adapter = harnessAdapter(name);
		const sessions = adapter.listSessions({ sessionDir: parsed.values.get("session-dir") });
		if (jsonOutput) printJson(sessions);
		else if (sessions.length === 0) console.log("未发现原生 Session。");
		else {
			for (const session of sessions) {
				console.log(`${session.session_id} · ${session.name ?? session.cwd ?? "未知工作区"}`);
				console.log(`    ${session.path}`);
			}
		}
		return true;
	}
	if (command !== "session") return false;
	const action = parsed.positionals.shift();
	if (action !== "inspect" && action !== "export") throw new Error("session requires inspect or export");
	const path = parsed.values.get("path");
	const sessionId = parsed.values.get("session-id");
	if ((path === undefined) === (sessionId === undefined)) {
		throw new Error("session requires exactly one of --path or --session-id");
	}
	const name = harnessName(parsed.values.get("harness") ?? (sessionId ? "kimi-code" : "pi"));
	if ((name === "pi") !== (path !== undefined)) {
		throw new Error(name === "pi" ? "Pi session requires --path" : "Kimi session requires --session-id");
	}
	const adapter = harnessAdapter(name);
	const session = name === "pi" ? (path ?? "") : (sessionId ?? "");
	if (action === "inspect") {
		const result = adapter.inspectSession({ session, includeContent: parsed.flags.has("content") });
		if (jsonOutput) printJson(result);
		else {
			printNativeInspection(result);
			if (result.content !== undefined) console.log(`\n${result.content}`);
		}
	} else {
		const output = parsed.values.get("output");
		if (!output) throw new Error("session export requires --output <file>");
		const result = adapter.exportSession({ session, output, cwd: parsed.values.get("cwd") });
		if (jsonOutput) printJson(result);
		else console.log(`已导出 ${result.session_id}：${result.path}`);
	}
	return true;
}

function printInspection(result: HistoricalInspection): void {
	console.log(`材料：${result.suggested_title}`);
	console.log(`来源：${result.source_path}`);
	console.log(`格式：${result.format} · ${result.material_kind}`);
	console.log(`Harness：${result.harness ?? "未知"}`);
	console.log("状态：待确认");
	console.log(`指纹：sha256:${result.fingerprint}`);
	console.log(`记录数：${result.record_count ?? "未知"}`);
	console.log(`用户消息：${result.user_messages ?? "未知"}`);
	console.log(`助手消息：${result.assistant_messages ?? "未知"}`);
	console.log(`工具调用：${result.tool_calls ?? "未知"}`);
	console.log(`创建时间：${result.created_at ?? "未知"}`);
	console.log(`修改时间：${result.modified_at}`);
	console.log(`项目路径：${result.project_path ?? "未知"}`);
	console.log(`分支：${result.branch ?? "未知"}`);
	console.log(`提交：${result.code_version.commit ?? "未知"}`);
	for (const entry of result.zip_entries ?? []) {
		console.log(`ZIP 条目：${entry.name} · ${entry.uncompressed_size} bytes · ${entry.format ?? "未知格式"}`);
	}
}

async function confirm(question: string): Promise<boolean> {
	const readline = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return (await readline.question(`${question} [y/N] `)).trim().toLowerCase() === "y";
	} finally {
		readline.close();
	}
}

async function resume(agit: Agit, parsed: ParsedArguments, jsonOutput: boolean): Promise<void> {
	const requestedHarness = parsed.values.get("harness");
	const base = {
		cwd: process.cwd(),
		taskId: parsed.values.get("task"),
		path: parsed.values.get("path"),
		harness:
			parsed.flags.has("no-launch") || requestedHarness === "none"
				? ("none" as const)
				: harnessName(requestedHarness ?? "pi"),
		nativeSession: parsed.values.get("native-session"),
		sessionId: parsed.values.get("session-id"),
		sessionDir: parsed.values.get("session-dir"),
	};
	const plan = agit.resume({ ...base, viewOnly: true });
	if (jsonOutput && parsed.flags.has("view-only")) {
		printJson(plan);
		return;
	}
	if (!jsonOutput) printPlan(plan);
	if (parsed.flags.has("view-only")) {
		console.log(`\n${plan.document}`);
		return;
	}
	if (!parsed.flags.has("yes")) {
		if (!process.stdin.isTTY) throw new Error("Resume requires confirmation; pass --yes after reviewing --view-only");
		if (!(await confirm("确认准备项目并接续该任务？"))) return;
	}
	const result = agit.resume(base);
	if (jsonOutput) {
		printJson(result);
	} else {
		console.log(`交接文档：${result.document_path}`);
		if (result.resume_mode === "native_fork") console.log("已 fork 并启动新的 Pi Session。");
		else if (result.resume_mode === "native_resume") console.log("已恢复 Kimi 原生 Session。");
		else console.log(result.launched ? "已启动新的 pi Session。" : "接续已准备完成。");
	}
}

async function interactiveInbox(agit: Agit, jsonOutput: boolean): Promise<void> {
	let result = agit.inbox();
	if (jsonOutput) {
		printJson(result);
		return;
	}
	printInbox(result, agit.config.device_alias);
	if (!process.stdin.isTTY || !process.stdout.isTTY) return;
	const readline = createInterface({ input: process.stdin, output: process.stdout });
	let readlineOpen = true;
	try {
		while (true) {
			const answer = (await readline.question("agit> ")).trim();
			if (answer.toLowerCase() === "q") return;
			if (answer.toLowerCase() === "r") {
				result = agit.inbox();
				printInbox(result, agit.config.device_alias);
				continue;
			}
			if (answer.toLowerCase() === "n") {
				const title = await readline.question("任务标题：");
				if (title.trim()) agit.newTask(title, process.cwd());
				result = agit.inbox();
				printInbox(result, agit.config.device_alias);
				continue;
			}
			const index = answer === "" ? 0 : Number(answer) - 1;
			const item = Number.isInteger(index) ? result.items[index] : undefined;
			if (!item) {
				console.log("请输入任务编号、N、R 或 Q。");
				continue;
			}
			readline.close();
			readlineOpen = false;
			await resume(agit, parseArguments(["--task", item.taskId]), false);
			return;
		}
	} finally {
		if (readlineOpen) readline.close();
	}
}

async function run(args: string[]): Promise<void> {
	const wrapper = parseWrapperCommand(args);
	if (wrapper?.kind === "shell-init") {
		process.stdout.write(shellInit());
		return;
	}
	if (wrapper?.kind === "launch") {
		const interactive = isInteractivePiInvocation(
			wrapper.harnessArgs,
			process.stdin.isTTY === true,
			process.stdout.isTTY === true,
		);
		const agit = interactive && existsSync(agitPaths(wrapper.home).config) ? Agit.open(wrapper.home) : null;
		let readline: ReturnType<typeof createInterface> | undefined;
		try {
			process.exitCode = await launchPi(agit, wrapper.harnessArgs, process.cwd(), {
				interactive,
				write: (message) => console.log(message),
				question: (query) => {
					readline ??= createInterface({ input: process.stdin, output: process.stdout });
					return readline.question(query);
				},
				run: runPi,
			});
		} finally {
			readline?.close();
			agit?.close();
		}
		return;
	}
	const parsed = parseArguments(args);
	if (parsed.flags.has("help")) {
		console.log(usage());
		return;
	}
	const jsonOutput = parsed.flags.has("json");
	const command = parsed.positionals.shift() ?? "inbox";
	if (command === "init") {
		const remote = parsed.values.get("state");
		const alias = parsed.values.get("device");
		if (!remote || !alias) throw new Error("init requires --state and --device");
		const agit = Agit.initialize({
			home: parsed.values.get("home"),
			remote,
			alias,
			key: parsed.values.get("key"),
			keyFile: parsed.values.get("key-file"),
		});
		try {
			const result = { device_id: agit.config.device_id, alias: agit.config.device_alias, home: agit.paths.home };
			if (jsonOutput) printJson(result);
			else {
				console.log(`已注册设备 ${alias}。`);
				console.log(`配置目录：${agit.paths.home}`);
				console.log("在另一台设备上使用 agit key 显示的密钥完成 init。");
			}
		} finally {
			agit.close();
		}
		return;
	}
	if (runHarnessCommand(command, parsed, jsonOutput)) return;
	const agit = Agit.open(parsed.values.get("home"));
	try {
		switch (command) {
			case "key": {
				const key = readFileSync(agit.config.key_file, "utf8").trim();
				if (jsonOutput) printJson({ key });
				else console.log(key);
				break;
			}
			case "new": {
				const task = agit.newTask(parsed.positionals.join(" "), process.cwd());
				if (jsonOutput) printJson(task);
				else console.log(`已创建 ${task.title}\nTask ID: ${task.task_id}`);
				break;
			}
			case "commit": {
				const message = parsed.values.get("message");
				if (!message) throw new Error("commit requires -m or --message");
				const checkpoint = agit.commit({
					cwd: process.cwd(),
					taskId: parsed.values.get("task"),
					message,
					next: parsed.values.get("next"),
					harness: parsed.values.get("harness"),
					sessionId: parsed.values.get("session-id"),
				});
				if (jsonOutput) printJson(checkpoint);
				else console.log(`已保存检查点 ${checkpoint.checkpoint_id}\n代码提交：${checkpoint.code.commit}`);
				break;
			}
			case "push": {
				const result = agit.push();
				if (jsonOutput) printJson(result);
				else console.log(result.ok ? "已推送任务进度。" : `推送后刷新失败：${result.error}`);
				break;
			}
			case "handoff": {
				const next = parsed.values.get("next");
				if (!next) throw new Error("handoff requires --next");
				const task = agit.handoff({
					cwd: process.cwd(),
					taskId: parsed.values.get("task"),
					to: parsed.values.get("to"),
					next,
				});
				if (jsonOutput) printJson(task);
				else console.log(`已发布交接 ${task.handoff?.id}\n目标：${task.handoff?.to ?? "任意授权设备"}`);
				break;
			}
			case "inbox":
				await interactiveInbox(agit, jsonOutput);
				break;
			case "discover": {
				const directory = parsed.values.get("path");
				if (!directory) throw new Error("discover requires --path <directory>");
				const result = discoverHistoricalMaterials(directory);
				if (jsonOutput) {
					printJson(result);
				} else if (result.candidates.length === 0) {
					console.log("未发现 ZIP、JSONL 或 Markdown 历史材料。");
				} else {
					console.log(`发现 ${result.candidates.length} 项待确认历史材料；尚未创建任务。`);
					for (const candidate of result.candidates) {
						console.log(`\n${candidate.suggested_title} · 待确认`);
						console.log(`    来源：${candidate.sources.map((source) => source.path).join("、")}`);
						console.log(`    时间：${candidate.modified_at}`);
						console.log("    代码版本：未知");
					}
				}
				break;
			}
			case "inspect": {
				const path = parsed.values.get("path");
				if (!path) throw new Error("inspect requires --path <file>");
				const result = inspectHistoricalMaterial(path, parsed.flags.has("content"));
				if (jsonOutput) printJson(result);
				else {
					printInspection(result);
					if (result.content !== undefined) console.log(`\n${result.content}`);
				}
				break;
			}
			case "import": {
				const path = parsed.values.get("path");
				if (!path) throw new Error("import requires --path <file>");
				const modes = [
					parsed.flags.has("new-task") ? ("new_task" as const) : null,
					parsed.values.has("task") ? ("attach" as const) : null,
					parsed.flags.has("archive-only") ? ("archive" as const) : null,
				].filter((mode) => mode !== null);
				if (modes.length !== 1)
					throw new Error("import requires exactly one of --new-task, --task or --archive-only");
				const mode = modes[0];
				const result = agit.importMaterial({
					path,
					mode,
					title: parsed.values.get("title"),
					taskId: parsed.values.get("task"),
					fingerprint: parsed.values.get("fingerprint"),
					dryRun: parsed.flags.has("dry-run"),
				});
				if (jsonOutput) printJson(result);
				else if (result.dry_run) {
					console.log(result.already_imported ? "将复用已有导入记录。" : "导入预览：");
					for (const action of result.actions) console.log(`- ${action}`);
				} else {
					console.log(result.already_imported ? "该材料已导入，复用原绑定。" : `已导入 ${result.material_id}`);
					if (result.task) console.log(`Task ID: ${result.task.task_id}`);
					if (result.checkpoint) console.log(`初始检查点：${result.checkpoint.checkpoint_id}`);
					console.log("已保存在本地任务仓库，尚未推送。");
				}
				break;
			}
			case "context": {
				const taskId = parsed.values.get("task");
				if (!taskId) throw new Error("context requires --task <id>");
				const levelValue = parsed.values.get("level") ?? "2";
				if (!["0", "1", "2", "3", "4"].includes(levelValue)) {
					throw new Error("context --level must be 0, 1, 2, 3 or 4");
				}
				const maxTokensValue = parsed.values.get("max-tokens");
				const result = agit.context({
					taskId,
					level: Number(levelValue) as ContextLevel,
					maxTokens: maxTokensValue === undefined ? undefined : Number(maxTokensValue),
					remote: parsed.flags.has("remote"),
				});
				if (jsonOutput) printJson(result);
				else process.stdout.write(result.content.endsWith("\n") ? result.content : `${result.content}\n`);
				break;
			}
			case "notifications": {
				const result = agit.notifications();
				if (jsonOutput) printJson(result);
				else if (!result.refresh.ok) console.log(`刷新失败：${result.refresh.error}`);
				else console.log(result.alerts.length ? `待通知：${result.alerts.length} 项` : "没有待通知事项。");
				break;
			}
			case "watch": {
				const stop = startWatch(agit, {
					openReview: () => openReviewInTerminal(agit.paths.home),
				});
				await new Promise<void>((resolvePromise) => {
					const shutdown = () => {
						stop();
						process.off("SIGINT", shutdown);
						process.off("SIGTERM", shutdown);
						resolvePromise();
					};
					process.once("SIGINT", shutdown);
					process.once("SIGTERM", shutdown);
				});
				break;
			}
			case "service": {
				const action = parsed.positionals.shift();
				if (action !== "install" && action !== "uninstall")
					throw new Error("service requires install or uninstall");
				const files =
					action === "install"
						? installBackgroundService(agit.paths.home)
						: uninstallBackgroundService(agit.paths.home);
				if (jsonOutput) printJson({ action, files });
				else {
					console.log(action === "install" ? "后台发现服务已安装并启动。" : "后台发现服务已停用并移除。");
					for (const file of files) console.log(file);
				}
				break;
			}
			case "resume":
				await resume(agit, parsed, jsonOutput);
				break;
			default:
				throw new Error(`Unknown command: ${command}\n\n${usage()}`);
		}
	} finally {
		agit.close();
	}
}

const invoked = process.argv[1] ? realpathSync(resolve(process.argv[1])) : "";
if (invoked === fileURLToPath(import.meta.url)) {
	run(process.argv.slice(2)).catch((error) => {
		console.error(`agit: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
