import { describe, expect, it } from "vitest";
import type { InboxItem } from "../src/discovery.ts";
import {
	isInteractivePiInvocation,
	type LaunchAgit,
	type LaunchDependencies,
	launchPi,
	shellInit,
} from "../src/launcher.ts";
import type { ResumeOptions } from "../src/service.ts";

function handoffItem(id: string, title = "跨设备任务"): InboxItem {
	const handoff = {
		id,
		from_device_id: "device_00000000-0000-0000-0000-000000000001",
		from: "ubuntu",
		to_device_id: null,
		to: null,
		checkpoint: "cp_00000000-0000-0000-0000-000000000001",
		next_action: "继续验证",
		status: "pending" as const,
		created_at: "2026-01-01T00:00:00.000Z",
		accepted_by: null,
		accepted_at: null,
	};
	const task = {
		schema_version: 1 as const,
		task_id: "task_00000000-0000-0000-0000-000000000001",
		project_id: "project_00000000-0000-0000-0000-000000000001",
		title,
		status: "handoff_ready" as const,
		revision: 1,
		head_checkpoint: handoff.checkpoint,
		last_harness: null,
		handoff,
		created_at: "2026-01-01T00:00:00.000Z",
		updated_at: "2026-01-01T00:00:00.000Z",
	};
	return {
		task,
		localTask: null,
		remoteTask: task,
		taskId: task.task_id,
		title,
		category: "handoff",
		relation: "remote_only",
	};
}

class FakeAgit implements LaunchAgit {
	items: InboxItem[];
	cacheCalls = 0;
	ignored: string[] = [];
	created: string[] = [];
	resumed: ResumeOptions[] = [];

	constructor(items: InboxItem[] = []) {
		this.items = items;
	}

	cachedHandoffs(): InboxItem[] {
		this.cacheCalls += 1;
		return this.items;
	}

	ignoreHandoff(handoffId: string): void {
		this.ignored.push(handoffId);
	}

	newTask(title: string): void {
		this.created.push(title);
	}

	resume(options: ResumeOptions): void {
		this.resumed.push(options);
	}
}

function dependencies(answers: string[] = [], interactive = true) {
	const writes: string[] = [];
	const runs: string[][] = [];
	let answerIndex = 0;
	const value: LaunchDependencies = {
		interactive,
		question: async () => answers[answerIndex++] ?? "",
		write: (message) => writes.push(message),
		run: (args) => {
			runs.push(args);
			return 23;
		},
	};
	return { value, writes, runs };
}

describe("pi launch wrapper", () => {
	it("detects interactive invocations without taking over one-shot commands", () => {
		expect(isInteractivePiInvocation([], true, true)).toBe(true);
		expect(isInteractivePiInvocation(["--model", "sonnet", "help"], true, true)).toBe(true);
		expect(isInteractivePiInvocation(["--", "-p"], true, true)).toBe(true);
		expect(isInteractivePiInvocation(["--print", "help"], true, true)).toBe(false);
		expect(isInteractivePiInvocation(["--mode", "rpc"], true, true)).toBe(false);
		expect(isInteractivePiInvocation(["--continue"], true, true)).toBe(false);
		expect(isInteractivePiInvocation(["auth", "status"], true, true)).toBe(false);
		expect(isInteractivePiInvocation([], false, true)).toBe(false);
	});

	it("generates an opt-in shell function", () => {
		expect(shellInit()).toBe('pi() {\n\tcommand agit launch pi "$@"\n}\n');
	});

	it("passes noninteractive calls through without reading the cache", async () => {
		const agit = new FakeAgit([handoffItem("handoff_1")]);
		const deps = dependencies([], false);
		const args = ["--model", "two words", "--print", "prompt with spaces"];
		expect(await launchPi(agit, args, "/work", deps.value)).toBe(23);
		expect(agit.cacheCalls).toBe(0);
		expect(deps.runs).toEqual([args]);
	});

	it("passes through silently when no cached handoff matches", async () => {
		const agit = new FakeAgit();
		const deps = dependencies();
		expect(await launchPi(agit, ["--verbose"], "/work", deps.value)).toBe(23);
		expect(deps.runs).toEqual([["--verbose"]]);
		expect(deps.writes).toEqual([]);
	});

	it("resumes the selected handoff with the original pi arguments", async () => {
		const agit = new FakeAgit([handoffItem("handoff_1")]);
		const deps = dependencies([""]);
		const args = ["--model", "two words", "original prompt"];
		expect(await launchPi(agit, args, "/work", deps.value)).toBe(0);
		expect(agit.resumed).toEqual([{ cwd: "/work", taskId: agit.items[0].taskId, harness: "pi", harnessArgs: args }]);
		expect(deps.runs).toEqual([]);
	});

	it("creates an explicitly named new task and then enters pi", async () => {
		const agit = new FakeAgit([handoffItem("handoff_1")]);
		const deps = dependencies(["n", "  新任务  "]);
		expect(await launchPi(agit, [], "/work", deps.value)).toBe(23);
		expect(agit.created).toEqual(["新任务"]);
		expect(agit.resumed).toEqual([]);
		expect(deps.runs).toEqual([[]]);
	});

	it("dismisses only the selected local reminder", async () => {
		const first = handoffItem("handoff_1", "第一项");
		const second = handoffItem("handoff_2", "第二项");
		const agit = new FakeAgit([first, second]);
		const deps = dependencies(["i", "2"]);
		expect(await launchPi(agit, ["--verbose"], "/work", deps.value)).toBe(23);
		expect(agit.ignored).toEqual(["handoff_2"]);
		expect(agit.resumed).toEqual([]);
		expect(deps.runs).toEqual([["--verbose"]]);
	});

	it("can enter pi directly without changing the task", async () => {
		const agit = new FakeAgit([handoffItem("handoff_1")]);
		const deps = dependencies(["d"]);
		expect(await launchPi(agit, [], "/work", deps.value)).toBe(23);
		expect(agit.ignored).toEqual([]);
		expect(agit.created).toEqual([]);
		expect(agit.resumed).toEqual([]);
	});
});
