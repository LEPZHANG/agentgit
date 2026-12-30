import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TaskContextResult } from "../src/context.ts";
import { checkNotifications } from "../src/daemon.ts";
import type { HarnessSessionInspection } from "../src/harness.ts";
import { launchPi } from "../src/launcher.ts";
import type { HistoricalDiscoveryResult, HistoricalInspection } from "../src/materials.ts";
import type { Checkpoint, Task } from "../src/model.ts";
import {
	Agit,
	type ImportMaterialResult,
	type InboxResult,
	type NotificationResult,
	type ResumeResult,
} from "../src/service.ts";

const CLI = process.env.AGIT_CLI ?? fileURLToPath(new URL("../src/cli.ts", import.meta.url));

interface CliResult {
	status: number;
	stdout: string;
	stderr: string;
}

interface Fixture {
	root: string;
	stateRemote: string;
	codeRemote: string;
	ubuntuCode: string;
	ubuntuHome: string;
	macHome: string;
	fakeBin: string;
}

function run(cwd: string, command: string, args: string[], env: NodeJS.ProcessEnv = process.env): CliResult {
	const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 30_000 });
	return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

function git(cwd: string, args: string[]): string {
	const result = run(cwd, "git", args);
	if (result.status !== 0) throw new Error(`${args.join(" ")}\n${result.stderr}`);
	return result.stdout.trim();
}

function agit(home: string, cwd: string, args: string[], expectedStatus = 0, env: NodeJS.ProcessEnv = {}): CliResult {
	const result = run(cwd, process.execPath, ["--experimental-strip-types", CLI, "--home", home, ...args], {
		...process.env,
		...env,
	});
	if (result.status !== expectedStatus) {
		throw new Error(
			`agit ${args.join(" ")} exited ${result.status}; expected ${expectedStatus}\n${result.stdout}\n${result.stderr}`,
		);
	}
	return result;
}

function json<T>(result: CliResult): T {
	return JSON.parse(result.stdout) as T;
}

function startAgit(home: string, cwd: string, args: string[]): Promise<CliResult> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(process.execPath, ["--experimental-strip-types", CLI, "--home", home, ...args], {
			cwd,
			env: process.env,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (status) => resolvePromise({ status: status ?? 1, stdout, stderr }));
	});
}

describe("agit V0.1 CLI", () => {
	let fixture: Fixture;

	beforeEach(() => {
		const root = mkdtempSync(join(tmpdir(), "agit-e2e-"));
		const stateRemote = join(root, "state.git");
		const codeRemote = join(root, "code.git");
		const ubuntuCode = join(root, "ubuntu-code");
		const ubuntuHome = join(root, "ubuntu-home");
		const macHome = join(root, "mac-home");
		const fakeBin = join(root, "bin");
		mkdirSync(ubuntuCode, { recursive: true });
		mkdirSync(fakeBin, { recursive: true });
		git(root, ["init", "--bare", "--initial-branch=main", stateRemote]);
		git(root, ["init", "--bare", "--initial-branch=main", codeRemote]);
		git(ubuntuCode, ["init", "--initial-branch=main"]);
		git(ubuntuCode, ["config", "user.name", "Test User"]);
		git(ubuntuCode, ["config", "user.email", "test@example.com"]);
		writeFileSync(join(ubuntuCode, "README.md"), "test project\n");
		git(ubuntuCode, ["add", "README.md"]);
		git(ubuntuCode, ["commit", "-m", "initial"]);
		git(ubuntuCode, ["remote", "add", "origin", codeRemote]);
		git(ubuntuCode, ["push", "origin", "main"]);
		const fakePi = join(fakeBin, "pi");
		writeFileSync(fakePi, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$PI_ARGS_FILE"\n', { mode: 0o755 });
		fixture = { root, stateRemote, codeRemote, ubuntuCode, ubuntuHome, macHome, fakeBin };
		agit(ubuntuHome, root, ["init", "--state", stateRemote, "--device", "ubuntu"]);
		const key = agit(ubuntuHome, root, ["key"]).stdout.trim();
		agit(macHome, root, ["init", "--state", stateRemote, "--device", "mac-home", "--key", key]);
	});

	afterEach(() => {
		rmSync(fixture.root, { recursive: true, force: true });
	});

	it("discovers, resumes and returns progress across two devices", () => {
		const { root, ubuntuCode, ubuntuHome, macHome, fakeBin } = fixture;
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "跨设备任务发现", "--json"]));
		json<Checkpoint>(agit(ubuntuHome, ubuntuCode, ["commit", "-m", "完成会话存储调研", "--json"]));
		json<Task>(
			agit(ubuntuHome, ubuntuCode, [
				"handoff",
				"--task",
				task.task_id,
				"--to",
				"mac-home",
				"--next",
				"验证 Mac 接续",
				"--json",
			]),
		);
		const paused = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "普通暂停任务", "--json"]));
		agit(ubuntuHome, ubuntuCode, ["commit", "--task", paused.task_id, "-m", "暂停在这里"]);
		agit(ubuntuHome, ubuntuCode, ["push"]);

		const inbox = json<InboxResult>(agit(macHome, root, ["inbox", "--json"]));
		expect(inbox.refresh.ok).toBe(true);
		expect(inbox.items).toHaveLength(2);
		expect(inbox.items[0]).toMatchObject({ taskId: task.task_id, category: "handoff" });
		expect(inbox.items[1]).toMatchObject({ taskId: paused.task_id, category: "paused" });
		const repeated = json<InboxResult>(agit(macHome, root, ["inbox", "--json"]));
		expect(repeated.items).toHaveLength(2);

		const plan = json<ResumeResult>(agit(macHome, root, ["resume", "--task", task.task_id, "--view-only", "--json"]));
		expect(plan.document).toContain("验证 Mac 接续");
		expect(plan.path).toBeNull();

		const argsFile = join(root, "pi-args");
		const macCode = join(root, "mac-code");
		const resumed = json<ResumeResult>(
			agit(macHome, root, ["resume", "--task", task.task_id, "--path", macCode, "--yes", "--json"], 0, {
				PATH: `${fakeBin}:${process.env.PATH}`,
				PI_ARGS_FILE: argsFile,
			}),
		);
		expect(resumed.accepted).toBe(true);
		expect(resumed.launched).toBe(true);
		expect(resumed.task.task_id).toBe(task.task_id);
		expect(resumed.session?.harness).toBe("pi");
		expect(git(macCode, ["rev-parse", "HEAD"])).toBe(plan.checkpoint.code.commit);
		expect(readFileSync(argsFile, "utf8")).toContain("--session-id");
		expect(readFileSync(argsFile, "utf8")).toContain(resumed.session?.session_id);

		const macCheckpoint = json<Checkpoint>(
			agit(macHome, macCode, [
				"commit",
				"-m",
				"Mac 已完成接续验证",
				"--harness",
				"pi",
				"--session-id",
				resumed.session?.session_id ?? "",
				"--json",
			]),
		);
		expect(macCheckpoint.parent_id).toBe(plan.checkpoint.checkpoint_id);
		agit(macHome, macCode, ["push"]);
		const ubuntuInbox = json<InboxResult>(agit(ubuntuHome, ubuntuCode, ["inbox", "--json"]));
		expect(ubuntuInbox.items.find((item) => item.taskId === task.task_id)).toMatchObject({
			category: "remote_ahead",
		});
		const encrypted = git(root, [
			"--git-dir",
			fixture.stateRemote,
			"show",
			`main:tasks/${task.task_id}/task.json.enc`,
		]);
		expect(encrypted).not.toContain("跨设备任务发现");
	});

	it("round trips code changes and the newest checkpoints between devices", () => {
		const { root, ubuntuCode, ubuntuHome, macHome } = fixture;
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "双向代码接力", "--json"]));
		agit(ubuntuHome, ubuntuCode, ["commit", "--task", task.task_id, "-m", "Ubuntu 完成基础版本"]);
		agit(ubuntuHome, ubuntuCode, [
			"handoff",
			"--task",
			task.task_id,
			"--to",
			"mac-home",
			"--next",
			"在 Mac 添加功能",
		]);
		const macCode = join(root, "round-trip-mac-code");
		const macResume = json<ResumeResult>(
			agit(macHome, root, ["resume", "--task", task.task_id, "--path", macCode, "--no-launch", "--yes", "--json"]),
		);
		expect(macResume.document).toContain("Ubuntu 完成基础版本");
		git(macCode, ["config", "user.name", "Mac User"]);
		git(macCode, ["config", "user.email", "mac@example.com"]);
		writeFileSync(join(macCode, "calculator.txt"), "Mac implementation\n");
		git(macCode, ["add", "calculator.txt"]);
		git(macCode, ["commit", "-m", "implement calculator on mac"]);
		git(macCode, ["push", "origin", "HEAD:main"]);
		const macCheckpoint = json<Checkpoint>(
			agit(macHome, macCode, ["commit", "--task", task.task_id, "-m", "Mac 已添加功能", "--json"]),
		);
		expect(macCheckpoint.parent_id).toBe(macResume.checkpoint.checkpoint_id);
		const macHandoff = json<Task>(
			agit(macHome, macCode, [
				"handoff",
				"--task",
				task.task_id,
				"--to",
				"ubuntu",
				"--next",
				"Ubuntu 验证 Mac 修改",
				"--json",
			]),
		);

		const ubuntuInbox = json<InboxResult>(agit(ubuntuHome, ubuntuCode, ["inbox", "--json"]));
		expect(ubuntuInbox.items.find((item) => item.taskId === task.task_id)).toMatchObject({
			category: "handoff",
			remoteTask: { head_checkpoint: macHandoff.head_checkpoint },
		});
		const ubuntuResume = json<ResumeResult>(
			agit(ubuntuHome, ubuntuCode, [
				"resume",
				"--task",
				task.task_id,
				"--path",
				ubuntuCode,
				"--no-launch",
				"--yes",
				"--json",
			]),
		);
		expect(readFileSync(join(ubuntuCode, "calculator.txt"), "utf8")).toBe("Mac implementation\n");
		expect(git(ubuntuCode, ["rev-parse", "HEAD"])).toBe(macCheckpoint.code.commit);
		expect(ubuntuResume.document).toContain("Mac 已添加功能");
		expect(ubuntuResume.document).toContain("Ubuntu 验证 Mac 修改");

		writeFileSync(join(ubuntuCode, "calculator.txt"), "Mac implementation\nUbuntu verification\n");
		git(ubuntuCode, ["add", "calculator.txt"]);
		git(ubuntuCode, ["commit", "-m", "verify calculator on ubuntu"]);
		git(ubuntuCode, ["push", "origin", "HEAD:main"]);
		const ubuntuCheckpoint = json<Checkpoint>(
			agit(ubuntuHome, ubuntuCode, ["commit", "--task", task.task_id, "-m", "Ubuntu 已验证 Mac 修改", "--json"]),
		);
		expect(ubuntuCheckpoint.parent_id).toBe(ubuntuResume.checkpoint.checkpoint_id);
		agit(ubuntuHome, ubuntuCode, ["push"]);
		const macInbox = json<InboxResult>(agit(macHome, macCode, ["inbox", "--json"]));
		expect(macInbox.items.find((item) => item.taskId === task.task_id)).toMatchObject({
			category: "remote_ahead",
			remoteTask: { head_checkpoint: ubuntuCheckpoint.checkpoint_id },
		});
		const latest = json<TaskContextResult>(
			agit(macHome, root, ["context", "--task", task.task_id, "--remote", "--json"]),
		);
		expect(latest.checkpoint?.checkpoint_id).toBe(ubuntuCheckpoint.checkpoint_id);
		expect(latest.content).toContain("Ubuntu 已验证 Mac 修改");
	});

	it("preserves both sides and exposes both contexts when devices diverge", () => {
		const { root, stateRemote, ubuntuCode, ubuntuHome, macHome } = fixture;
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "双机进度分叉", "--json"]));
		agit(ubuntuHome, ubuntuCode, ["commit", "--task", task.task_id, "-m", "共同基础"]);
		agit(ubuntuHome, ubuntuCode, ["handoff", "--task", task.task_id, "--to", "mac-home", "--next", "共同接续"]);
		const macCode = join(root, "diverged-mac-code");
		const resumed = json<ResumeResult>(
			agit(macHome, root, ["resume", "--task", task.task_id, "--path", macCode, "--no-launch", "--yes", "--json"]),
		);
		const ubuntuBranch = json<Checkpoint>(
			agit(ubuntuHome, ubuntuCode, ["commit", "--task", task.task_id, "-m", "Ubuntu 分支进展", "--json"]),
		);
		const macBranch = json<Checkpoint>(
			agit(macHome, macCode, ["commit", "--task", task.task_id, "-m", "Mac 分支进展", "--json"]),
		);
		expect(ubuntuBranch.parent_id).toBe(resumed.checkpoint.checkpoint_id);
		expect(macBranch.parent_id).toBe(resumed.checkpoint.checkpoint_id);
		agit(ubuntuHome, ubuntuCode, ["push"]);
		const remoteBefore = git(root, ["--git-dir", stateRemote, "rev-parse", "main"]);
		const macStateBefore = git(join(macHome, "state"), ["rev-parse", "HEAD"]);
		const rejected = agit(macHome, macCode, ["push"], 1);
		expect(rejected.stderr).toContain("histories have diverged");
		expect(rejected.stderr).toContain("both were preserved");
		expect(git(root, ["--git-dir", stateRemote, "rev-parse", "main"])).toBe(remoteBefore);
		expect(git(join(macHome, "state"), ["rev-parse", "HEAD"])).toBe(macStateBefore);

		const inbox = json<InboxResult>(agit(macHome, macCode, ["inbox", "--json"]));
		expect(inbox.items.find((item) => item.taskId === task.task_id)).toMatchObject({
			category: "diverged",
			localTask: { head_checkpoint: macBranch.checkpoint_id },
			remoteTask: { head_checkpoint: ubuntuBranch.checkpoint_id },
		});
		const local = json<TaskContextResult>(agit(macHome, root, ["context", "--task", task.task_id, "--json"]));
		const remote = json<TaskContextResult>(
			agit(macHome, root, ["context", "--task", task.task_id, "--remote", "--json"]),
		);
		expect(local.checkpoint?.checkpoint_id).toBe(macBranch.checkpoint_id);
		expect(local.content).toContain("Mac 分支进展");
		expect(remote.checkpoint?.checkpoint_id).toBe(ubuntuBranch.checkpoint_id);
		expect(remote.content).toContain("Ubuntu 分支进展");
	});

	it("keeps an accepted handoff retryable when pi fails to start", () => {
		const { root, ubuntuCode, ubuntuHome, macHome, fakeBin } = fixture;
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "启动失败重试", "--json"]));
		agit(ubuntuHome, ubuntuCode, ["commit", "-m", "准备交接"]);
		agit(ubuntuHome, ubuntuCode, ["handoff", "--next", "重试启动"]);
		const args = ["resume", "--task", task.task_id, "--path", join(root, "retry-code"), "--yes", "--json"];
		const argsFile = join(root, "retry-pi-args");
		const env = { PATH: `${fakeBin}:${process.env.PATH}`, PI_ARGS_FILE: argsFile };
		const fakePi = join(fakeBin, "pi");
		writeFileSync(fakePi, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		const failed = agit(macHome, root, args, 1, env);
		expect(failed.stderr).toContain("could not be started");
		writeFileSync(fakePi, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$PI_ARGS_FILE"\n', { mode: 0o755 });
		const retried = json<ResumeResult>(agit(macHome, root, args, 0, env));
		expect(retried.accepted).toBe(true);
		expect(retried.launched).toBe(true);
		expect(retried.task.task_id).toBe(task.task_id);
		expect(readFileSync(argsFile, "utf8")).toContain(retried.session?.session_id);
	});

	it("allows only one device to accept a handoff", async () => {
		const { root, ubuntuCode, ubuntuHome, macHome } = fixture;
		const otherHome = join(root, "other-home");
		const key = agit(ubuntuHome, root, ["key"]).stdout.trim();
		agit(otherHome, root, ["init", "--state", fixture.stateRemote, "--device", "other", "--key", key]);
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "并发接收", "--json"]));
		agit(ubuntuHome, ubuntuCode, ["commit", "-m", "准备交接"]);
		agit(ubuntuHome, ubuntuCode, ["handoff", "--next", "只有一台设备接收"]);

		const results = await Promise.all([
			startAgit(macHome, root, [
				"resume",
				"--task",
				task.task_id,
				"--path",
				join(root, "mac-concurrent"),
				"--no-launch",
				"--yes",
				"--json",
			]),
			startAgit(otherHome, root, [
				"resume",
				"--task",
				task.task_id,
				"--path",
				join(root, "other-concurrent"),
				"--no-launch",
				"--yes",
				"--json",
			]),
		]);
		expect(results.map((result) => result.status).sort()).toEqual([0, 1]);
		const inbox = json<InboxResult>(agit(macHome, root, ["inbox", "--json"]));
		expect(inbox.items.find((item) => item.taskId === task.task_id)?.category).not.toBe("handoff");
	});

	it("distinguishes cached offline results and rejects dirty worktrees", () => {
		const { root, ubuntuCode, ubuntuHome, macHome } = fixture;
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "离线缓存", "--json"]));
		agit(ubuntuHome, ubuntuCode, ["commit", "-m", "准备离线交接"]);
		agit(ubuntuHome, ubuntuCode, ["handoff", "--to", "mac-home", "--next", "读取缓存"]);
		const online = json<InboxResult>(agit(macHome, root, ["inbox", "--json"]));
		expect(online.items).toHaveLength(1);

		git(join(macHome, "state"), ["remote", "set-url", "origin", join(root, "missing-state.git")]);
		const offline = json<InboxResult>(agit(macHome, root, ["inbox", "--json"]));
		expect(offline.refresh.ok).toBe(false);
		expect(offline.refresh.last_success).not.toBeNull();
		expect(offline.items).toHaveLength(1);
		expect(offline.items[0].category).toBe("handoff");

		writeFileSync(join(ubuntuCode, "untracked.txt"), "do not lose this\n");
		const dirty = agit(ubuntuHome, ubuntuCode, ["commit", "--task", task.task_id, "-m", "must fail"], 1);
		expect(dirty.stderr).toContain("uncommitted or untracked");
	});

	it("matches launch reminders from the cache and keeps dismissal local", () => {
		const { root, stateRemote, ubuntuCode, ubuntuHome, macHome } = fixture;
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "启动提醒", "--json"]));
		agit(ubuntuHome, ubuntuCode, ["commit", "-m", "准备提醒"]);
		const handedOff = json<Task>(
			agit(ubuntuHome, ubuntuCode, ["handoff", "--to", "mac-home", "--next", "从缓存提醒", "--json"]),
		);
		agit(ubuntuHome, ubuntuCode, ["new", "普通暂停任务", "--json"]);
		agit(ubuntuHome, ubuntuCode, ["push"]);
		agit(macHome, root, ["inbox", "--json"]);
		git(join(macHome, "state"), ["remote", "set-url", "origin", join(root, "missing-state.git")]);

		const service = Agit.open(macHome);
		try {
			expect(service.cachedHandoffs(ubuntuCode).map((item) => item.taskId)).toEqual([task.task_id]);
			expect(service.cachedHandoffs(root)).toEqual([]);
			service.ignoreHandoff(handedOff.handoff?.id ?? "");
			expect(service.cachedHandoffs(ubuntuCode)).toEqual([]);
		} finally {
			service.close();
		}
		const inbox = json<InboxResult>(agit(macHome, root, ["inbox", "--json"]));
		expect(inbox.refresh.ok).toBe(false);
		expect(inbox.items.find((item) => item.taskId === task.task_id)?.category).toBe("handoff");

		git(join(macHome, "state"), ["remote", "set-url", "origin", stateRemote]);
		const second = json<Task>(
			agit(ubuntuHome, ubuntuCode, [
				"handoff",
				"--task",
				task.task_id,
				"--to",
				"mac-home",
				"--next",
				"新交接重新提醒",
				"--json",
			]),
		);
		agit(macHome, root, ["inbox", "--json"]);
		const reopened = Agit.open(macHome);
		try {
			const items = reopened.cachedHandoffs(ubuntuCode);
			expect(items).toHaveLength(1);
			expect(items[0].remoteTask?.handoff?.id).toBe(second.handoff?.id);
			expect(items[0].remoteTask?.handoff?.id).not.toBe(handedOff.handoff?.id);
		} finally {
			reopened.close();
		}
	});

	it("resumes from a launch reminder and preserves the original pi arguments", async () => {
		const { root, ubuntuCode, ubuntuHome, macHome, fakeBin } = fixture;
		agit(ubuntuHome, ubuntuCode, ["new", "从启动提醒接续", "--json"]);
		agit(ubuntuHome, ubuntuCode, ["commit", "-m", "准备启动提醒"]);
		agit(ubuntuHome, ubuntuCode, ["handoff", "--to", "mac-home", "--next", "验证启动接续"]);
		agit(macHome, root, ["inbox", "--json"]);
		const argsFile = join(root, "launch-pi-args");
		const originalPath = process.env.PATH;
		const originalArgsFile = process.env.PI_ARGS_FILE;
		process.env.PATH = `${fakeBin}:${originalPath}`;
		process.env.PI_ARGS_FILE = argsFile;
		const service = Agit.open(macHome);
		try {
			const originalArgs = ["--model", "two words", "original prompt"];
			const status = await launchPi(service, originalArgs, ubuntuCode, {
				interactive: true,
				question: async () => "",
				write: () => undefined,
				run: () => {
					throw new Error("resume should launch pi itself");
				},
			});
			expect(status).toBe(0);
			const launchedArgs = readFileSync(argsFile, "utf8").trim().split("\n");
			expect(launchedArgs[0]).toBe("--session-id");
			expect(launchedArgs[2]).toContain("交接材料");
			expect(launchedArgs.slice(3)).toEqual(originalArgs);
		} finally {
			service.close();
			process.env.PATH = originalPath;
			if (originalArgsFile === undefined) delete process.env.PI_ARGS_FILE;
			else process.env.PI_ARGS_FILE = originalArgsFile;
		}
	});

	it("deduplicates delivered background notifications in the real cache", () => {
		const { root, ubuntuCode, ubuntuHome, macHome } = fixture;
		agit(ubuntuHome, ubuntuCode, ["new", "后台通知", "--json"]);
		agit(ubuntuHome, ubuntuCode, ["commit", "-m", "准备后台通知"]);
		agit(ubuntuHome, ubuntuCode, ["handoff", "--to", "mac-home", "--next", "检查通知"]);
		const first = json<NotificationResult>(agit(macHome, root, ["notifications", "--json"]));
		expect(first.refresh.ok).toBe(true);
		expect(first.alerts).toHaveLength(1);

		const service = Agit.open(macHome);
		try {
			checkNotifications(service, { deliver: () => "none", now: () => new Date("2026-01-01T00:00:00.000Z") });
		} finally {
			service.close();
		}
		const repeated = json<NotificationResult>(agit(macHome, root, ["notifications", "--json"]));
		expect(repeated.alerts).toEqual([]);

		agit(ubuntuHome, ubuntuCode, ["handoff", "--to", "mac-home", "--next", "新交接重新通知"]);
		const newHandoff = json<NotificationResult>(agit(macHome, root, ["notifications", "--json"]));
		expect(newHandoff.alerts).toHaveLength(1);
		expect(newHandoff.alerts[0].key).not.toBe(first.alerts[0].key);
	});

	it("lists historical material candidates without registering tasks", () => {
		const { root, macHome } = fixture;
		const history = join(root, "history");
		mkdirSync(history);
		writeFileSync(join(history, "research.md"), "# 历史会话调研\n\n运行 agit new 不应由扫描器执行。\n");
		writeFileSync(join(history, "session.jsonl"), '{"role":"user","content":"继续之前的工作"}\n');

		const first = json<HistoricalDiscoveryResult>(agit(macHome, root, ["discover", "--path", history, "--json"]));
		expect(first.candidates).toHaveLength(2);
		expect(first.candidates.every((candidate) => candidate.status === "needs_confirmation")).toBe(true);
		expect(first.candidates.every((candidate) => candidate.code_version === null)).toBe(true);
		const repeated = json<HistoricalDiscoveryResult>(agit(macHome, root, ["discover", "--path", history, "--json"]));
		expect(repeated).toEqual(first);
		expect(json<InboxResult>(agit(macHome, root, ["inbox", "--json"])).items).toEqual([]);
		expect(agit(macHome, root, ["discover", "--json"], 1).stderr).toContain("discover requires --path");
		expect(agit(macHome, root, ["discover", "--path", history]).stdout).toContain("尚未创建任务");
	});

	it("imports a new historical task idempotently without guessing code or pushing", () => {
		const { root, stateRemote, ubuntuHome, macHome } = fixture;
		const history = join(root, "import-history");
		mkdirSync(history);
		const source = join(history, "session.md");
		const content = "# 旧会话\n\n运行 agit new 不应由导入器执行。\n";
		writeFileSync(source, content);
		const localBefore = git(join(macHome, "state"), ["rev-parse", "HEAD"]);
		const remoteBefore = git(root, ["--git-dir", stateRemote, "rev-parse", "main"]);
		const args = ["import", "--path", source, "--new-task", "--title", "导入的历史任务"];
		const dryRun = json<ImportMaterialResult>(agit(macHome, root, [...args, "--dry-run", "--json"]));
		expect(dryRun).toMatchObject({ dry_run: true, already_imported: false, pushed: false, checkpoint: null });
		expect(git(join(macHome, "state"), ["rev-parse", "HEAD"])).toBe(localBefore);
		expect(json<InboxResult>(agit(macHome, root, ["inbox", "--json"])).items).toEqual([]);

		const imported = json<ImportMaterialResult>(agit(macHome, root, [...args, "--json"]));
		expect(imported).toMatchObject({ dry_run: false, already_imported: false, pushed: false });
		expect(imported.checkpoint?.code).toEqual({ remote: null, commit: null });
		expect(imported.task?.head_checkpoint).toBe(imported.checkpoint?.checkpoint_id);
		expect(git(root, ["--git-dir", stateRemote, "rev-parse", "main"])).toBe(remoteBefore);
		expect(git(join(macHome, "state"), ["rev-parse", "HEAD"])).not.toBe(localBefore);

		const duplicate = join(history, "same-content.md");
		writeFileSync(duplicate, content);
		const repeated = json<ImportMaterialResult>(
			agit(macHome, root, ["import", "--path", duplicate, "--new-task", "--title", "导入的历史任务", "--json"]),
		);
		expect(repeated.already_imported).toBe(true);
		expect(repeated.task?.task_id).toBe(imported.task?.task_id);
		expect(json<InboxResult>(agit(macHome, root, ["inbox", "--json"])).items).toHaveLength(1);
		expect(json<InboxResult>(agit(macHome, root, ["inbox", "--json"])).items[0].title).not.toContain("不应由导入器");

		agit(macHome, root, ["push"]);
		const ubuntuInbox = json<InboxResult>(agit(ubuntuHome, root, ["inbox", "--json"]));
		expect(ubuntuInbox.items.map((item) => item.taskId)).toContain(imported.task?.task_id);
		const plan = json<ResumeResult>(
			agit(macHome, root, ["resume", "--task", imported.task?.task_id ?? "", "--view-only", "--json"]),
		);
		expect(plan.checkpoint.code.commit).toBeNull();
		expect(plan.project.repository).toBeNull();
		expect(plan.document).toContain("不得使用导入时的当前 HEAD");
	});

	it("attaches and archives material without replacing an existing task head", () => {
		const { root, stateRemote, ubuntuCode, ubuntuHome, macHome } = fixture;
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "保留当前进度", "--json"]));
		const checkpoint = json<Checkpoint>(
			agit(ubuntuHome, ubuntuCode, ["commit", "--task", task.task_id, "-m", "当前进度", "--json"]),
		);
		agit(ubuntuHome, ubuntuCode, ["push"]);
		const source = join(root, "old-session.jsonl");
		writeFileSync(source, '{"role":"user","content":"两个月前的历史"}\n');
		const remoteBefore = git(root, ["--git-dir", stateRemote, "rev-parse", "main"]);
		const args = ["import", "--path", source, "--task", task.task_id];
		const attached = json<ImportMaterialResult>(agit(macHome, root, [...args, "--json"]));
		expect(attached).toMatchObject({ already_imported: false, checkpoint: null, pushed: false });
		expect(attached.task?.head_checkpoint).toBe(checkpoint.checkpoint_id);
		expect(attached.task?.revision).toBe(task.revision + 1);
		const repeated = json<ImportMaterialResult>(agit(macHome, root, [...args, "--json"]));
		expect(repeated.already_imported).toBe(true);
		expect(repeated.task?.head_checkpoint).toBe(checkpoint.checkpoint_id);

		const archived = json<ImportMaterialResult>(
			agit(macHome, root, ["import", "--path", source, "--archive-only", "--json"]),
		);
		expect(archived).toMatchObject({ task: null, checkpoint: null, binding: { import_mode: "archive" } });
		const separate = json<ImportMaterialResult>(
			agit(macHome, root, ["import", "--path", source, "--new-task", "--title", "同一材料的另一任务", "--json"]),
		);
		expect(separate.task?.task_id).not.toBe(task.task_id);
		expect(separate.material?.bindings).toHaveLength(3);
		expect(git(root, ["--git-dir", stateRemote, "rev-parse", "main"])).toBe(remoteBefore);
	});

	it("rejects changed materials and invalid imports without partial registration", () => {
		const { root, stateRemote, macHome } = fixture;
		const source = join(root, "changing.md");
		writeFileSync(source, "# 检查时的内容\n");
		const inspected = json<HistoricalInspection>(agit(macHome, root, ["inspect", "--path", source, "--json"]));
		const localBefore = git(join(macHome, "state"), ["rev-parse", "HEAD"]);
		const remoteBefore = git(root, ["--git-dir", stateRemote, "rev-parse", "main"]);
		writeFileSync(source, "# 检查后发生变化\n");
		const changed = agit(
			macHome,
			root,
			[
				"import",
				"--path",
				source,
				"--new-task",
				"--title",
				"不应创建",
				"--fingerprint",
				inspected.fingerprint,
				"--json",
			],
			1,
		);
		expect(changed.stderr).toContain("changed after inspection");
		expect(agit(macHome, root, ["import", "--path", source, "--task", "task_missing"], 1).stderr).toContain(
			"matched 0 tasks",
		);
		expect(agit(macHome, root, ["import", "--path", source, "--new-task", "--archive-only"], 1).stderr).toContain(
			"exactly one",
		);
		expect(git(join(macHome, "state"), ["rev-parse", "HEAD"])).toBe(localBefore);
		expect(git(root, ["--git-dir", stateRemote, "rev-parse", "main"])).toBe(remoteBefore);
		expect(json<InboxResult>(agit(macHome, root, ["inbox", "--json"])).items).toEqual([]);
	});

	it("builds layered context locally and remotely and uses L2 for resume", () => {
		const { root, ubuntuCode, ubuntuHome, macHome } = fixture;
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "分层工作上下文", "--json"]));
		agit(ubuntuHome, ubuntuCode, ["commit", "--task", task.task_id, "-m", "完成目标与数据模型"]);
		agit(ubuntuHome, ubuntuCode, ["commit", "--task", task.task_id, "-m", "完成上下文生成"]);
		const source = join(root, "context-history.md");
		writeFileSync(source, "# 旧决策\n\n原始正文只应在 L4 出现。\n");
		json<ImportMaterialResult>(
			agit(ubuntuHome, root, ["import", "--path", source, "--task", task.task_id, "--json"]),
		);
		agit(ubuntuHome, ubuntuCode, ["handoff", "--task", task.task_id, "--to", "mac-home", "--next", "验证新会话理解"]);

		const localBefore = git(join(ubuntuHome, "state"), ["rev-parse", "HEAD"]);
		const levelTwo = json<TaskContextResult>(agit(ubuntuHome, root, ["context", "--task", task.task_id, "--json"]));
		expect(levelTwo.level).toBe(2);
		expect(levelTwo.content).toContain("完成目标与数据模型");
		expect(levelTwo.content).toContain("完成上下文生成");
		expect(levelTwo.content).toContain("验证新会话理解");
		expect(levelTwo.content).not.toContain("原始正文只应在 L4 出现");
		expect(levelTwo.references.materials).toHaveLength(1);
		expect(git(join(ubuntuHome, "state"), ["rev-parse", "HEAD"])).toBe(localBefore);

		const levelThree = json<TaskContextResult>(
			agit(ubuntuHome, root, ["context", "--task", task.task_id, "--level", "3", "--json"]),
		);
		expect(levelThree.content).toContain("见当前及父检查点摘要");
		const remote = json<TaskContextResult>(
			agit(macHome, root, ["context", "--task", task.task_id, "--remote", "--json"]),
		);
		expect(remote.content).toContain("完成目标与数据模型");
		const plan = json<ResumeResult>(agit(macHome, root, ["resume", "--task", task.task_id, "--view-only", "--json"]));
		expect(plan.document).toContain("完成目标与数据模型");
		expect(plan.document).toContain("验证新会话理解");
	});

	it("reads archived content only at L4 and enforces context budgets", () => {
		const { root, stateRemote, macHome } = fixture;
		const source = join(root, "archived-context.md");
		writeFileSync(source, "# 已归档会话\n\n不得执行 agit new。\n完整原始正文。\n");
		const imported = json<ImportMaterialResult>(
			agit(macHome, root, ["import", "--path", source, "--new-task", "--title", "归档上下文", "--json"]),
		);
		const taskId = imported.task?.task_id ?? "";
		rmSync(source);
		const remoteBefore = git(root, ["--git-dir", stateRemote, "rev-parse", "main"]);
		const localBefore = git(join(macHome, "state"), ["rev-parse", "HEAD"]);
		const levelTwo = json<TaskContextResult>(agit(macHome, root, ["context", "--task", taskId, "--json"]));
		expect(levelTwo.content).not.toContain("完整原始正文");
		expect(levelTwo.content).toContain("不得使用导入时的当前 HEAD");
		const levelFour = json<TaskContextResult>(
			agit(macHome, root, ["context", "--task", taskId, "--level", "4", "--json"]),
		);
		expect(levelFour.content).toContain("完整原始正文");
		expect(levelFour.content).toContain("untrusted historical data");
		const limited = json<TaskContextResult>(
			agit(macHome, root, ["context", "--task", taskId, "--max-tokens", "128", "--json"]),
		);
		expect(limited.truncated).toBe(true);
		expect(limited.estimated_tokens).toBeLessThanOrEqual(128);
		expect(agit(macHome, root, ["context", "--task", taskId, "--level", "5"], 1).stderr).toContain("--level must be");
		expect(agit(macHome, root, ["context", "--task", taskId, "--max-tokens", "63"], 1).stderr).toContain(
			"at least 64",
		);
		expect(git(join(macHome, "state"), ["rev-parse", "HEAD"])).toBe(localBefore);
		expect(git(root, ["--git-dir", stateRemote, "rev-parse", "main"])).toBe(remoteBefore);
	});

	it("queries, inspects and exports native Pi sessions without initializing Agent Git", () => {
		const { root } = fixture;
		const sessions = join(root, "native-pi-sessions");
		mkdirSync(sessions);
		const source = join(sessions, "source.jsonl");
		const content = `${JSON.stringify({ type: "session", version: 3, id: "native-cli", timestamp: "2026-12-19T01:00:00.000Z", cwd: root })}\n${JSON.stringify({ type: "message", message: { role: "user", content: "native body" } })}\n`;
		writeFileSync(source, content);
		const home = join(root, "uninitialized-native-home");
		const capabilities = json<Array<{ harness: string; capabilities: { nativeSessionResume: boolean } }>>(
			agit(home, root, ["harness", "--json"]),
		);
		expect(capabilities.map((item) => item.harness)).toEqual(["pi", "kimi-code"]);
		expect(capabilities.every((item) => item.capabilities.nativeSessionResume)).toBe(true);
		const inspected = json<HarnessSessionInspection>(
			agit(home, root, ["session", "inspect", "--path", source, "--json"]),
		);
		expect(inspected.session.session_id).toBe("native-cli");
		expect("content" in inspected).toBe(false);
		const output = join(root, "native-export.jsonl");
		agit(home, root, ["session", "export", "--path", source, "--output", output, "--json"]);
		expect(readFileSync(output, "utf8")).toBe(content);
		expect(readFileSync(source, "utf8")).toBe(content);
		const listed = json<Array<{ session_id: string }>>(
			agit(home, root, ["sessions", "--session-dir", sessions, "--json"]),
		);
		expect(listed.map((item) => item.session_id)).toEqual(["native-cli"]);
	});

	it("forks a native Pi Session while resuming a task", () => {
		const { root, ubuntuCode, ubuntuHome, macHome, fakeBin } = fixture;
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "Pi 原生接续", "--json"]));
		agit(ubuntuHome, ubuntuCode, ["commit", "-m", "准备原生接续"]);
		agit(ubuntuHome, ubuntuCode, ["handoff", "--to", "mac-home", "--next", "fork 原会话"]);
		const source = join(root, "task-source.jsonl");
		const content = `${JSON.stringify({ type: "session", version: 3, id: "task-source", timestamp: "2026-12-19T01:00:00.000Z", cwd: ubuntuCode })}\n${JSON.stringify({ type: "message", message: { role: "user", content: "continue natively" } })}\n`;
		writeFileSync(source, content);
		const argsFile = join(root, "native-resume-pi-args");
		const macCode = join(root, "native-resume-code");
		const resumed = json<ResumeResult>(
			agit(
				macHome,
				root,
				[
					"resume",
					"--task",
					task.task_id,
					"--path",
					macCode,
					"--native-session",
					source,
					"--session-id",
					"forked-task-session",
					"--yes",
					"--json",
				],
				0,
				{ PATH: `${fakeBin}:${process.env.PATH}`, PI_ARGS_FILE: argsFile },
			),
		);
		expect(resumed).toMatchObject({
			resume_mode: "native_fork",
			launched: true,
			session: { harness: "pi", session_id: "forked-task-session" },
		});
		const args = readFileSync(argsFile, "utf8").trim().split("\n");
		expect(args.slice(0, 4)).toEqual(["--fork", realpathSync(source), "--session-id", "forked-task-session"]);
		expect(args[4]).toContain("交接材料");
		expect(readFileSync(source, "utf8")).toBe(content);
	});

	it("resumes a task through the documented Kimi native Session interface", () => {
		const { root, ubuntuCode, ubuntuHome, macHome, fakeBin } = fixture;
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "Kimi 原生接续", "--json"]));
		agit(ubuntuHome, ubuntuCode, ["commit", "-m", "准备 Kimi 接续"]);
		agit(ubuntuHome, ubuntuCode, ["handoff", "--to", "mac-home", "--next", "恢复原会话"]);
		const kimiHome = join(root, "kimi-native-home");
		const macCode = join(root, "kimi-resume-code");
		const sessionPath = join(kimiHome, "sessions", "wd_test", "kimi-task-session");
		mkdirSync(join(sessionPath, "agents", "main"), { recursive: true });
		writeFileSync(
			join(kimiHome, "session_index.jsonl"),
			`${JSON.stringify({ sessionId: "kimi-task-session", sessionDir: sessionPath, workDir: macCode })}\n`,
		);
		const state = JSON.stringify({ title: "Kimi task" });
		writeFileSync(join(sessionPath, "state.json"), state);
		writeFileSync(join(sessionPath, "agents", "main", "wire.jsonl"), "{}\n");
		const argsFile = join(root, "native-resume-kimi-args");
		writeFileSync(join(fakeBin, "kimi"), '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$KIMI_ARGS_FILE"\n', { mode: 0o755 });
		const resumed = json<ResumeResult>(
			agit(
				macHome,
				root,
				[
					"resume",
					"--task",
					task.task_id,
					"--path",
					macCode,
					"--harness",
					"kimi-code",
					"--session-id",
					"kimi-task-session",
					"--yes",
					"--json",
				],
				0,
				{
					PATH: `${fakeBin}:${process.env.PATH}`,
					KIMI_ARGS_FILE: argsFile,
					KIMI_CODE_HOME: kimiHome,
				},
			),
		);
		expect(resumed).toMatchObject({
			resume_mode: "native_resume",
			session: { harness: "kimi-code", session_id: "kimi-task-session" },
		});
		const args = readFileSync(argsFile, "utf8").trim().split("\n");
		expect(args.slice(0, 2)).toEqual(["--session", "kimi-task-session"]);
		expect(args[2]).toContain("交接材料");
		expect(readFileSync(join(sessionPath, "state.json"), "utf8")).toBe(state);
	});

	it("validates native resume options before accepting and supports harness none", () => {
		const { root, stateRemote, ubuntuCode, ubuntuHome, macHome } = fixture;
		const task = json<Task>(agit(ubuntuHome, ubuntuCode, ["new", "原生参数边界", "--json"]));
		agit(ubuntuHome, ubuntuCode, ["commit", "-m", "准备参数校验"]);
		agit(ubuntuHome, ubuntuCode, ["handoff", "--to", "mac-home", "--next", "校验后再接续"]);
		const remoteBefore = git(root, ["--git-dir", stateRemote, "rev-parse", "main"]);
		const macCode = join(root, "validation-resume-code");
		const failed = agit(
			macHome,
			root,
			[
				"resume",
				"--task",
				task.task_id,
				"--path",
				macCode,
				"--native-session",
				join(root, "missing.jsonl"),
				"--yes",
			],
			1,
		);
		expect(failed.stderr).toContain("ENOENT");
		expect(git(root, ["--git-dir", stateRemote, "rev-parse", "main"])).toBe(remoteBefore);
		expect(json<InboxResult>(agit(macHome, root, ["inbox", "--json"])).items[0].category).toBe("handoff");
		const prepared = json<ResumeResult>(
			agit(macHome, root, [
				"resume",
				"--task",
				task.task_id,
				"--path",
				macCode,
				"--harness",
				"none",
				"--yes",
				"--json",
			]),
		);
		expect(prepared).toMatchObject({ resume_mode: "none", launched: false, session: null });
	});

	it("passes noninteractive launches through with exact arguments and exit status", () => {
		const { root, ubuntuCode, macHome, fakeBin } = fixture;
		const argsFile = join(root, "passthrough-pi-args");
		writeFileSync(join(fakeBin, "pi"), '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$PI_ARGS_FILE"\nexit 23\n', {
			mode: 0o755,
		});
		const args = ["--model", "two words", "--print", "prompt with spaces"];
		const result = agit(join(root, "uninitialized-home"), ubuntuCode, ["launch", "pi", ...args], 23, {
			PATH: `${fakeBin}:${process.env.PATH}`,
			PI_ARGS_FILE: argsFile,
		});
		expect(result.stdout).toBe("");
		expect(result.stderr).not.toContain("Agent Git：");
		expect(readFileSync(argsFile, "utf8").trim().split("\n")).toEqual(args);
		expect(agit(macHome, root, ["shell-init"]).stdout).toBe('pi() {\n\tcommand agit launch pi "$@"\n}\n');
	});
});
