import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harnessAdapter, harnessName } from "../src/adapters.ts";
import type { HarnessRunner } from "../src/harness.ts";
import { KimiHarnessAdapter } from "../src/kimi-adapter.ts";
import { PiHarnessAdapter } from "../src/pi-adapter.ts";

function piSession(version?: number): string {
	return `${[
		{
			type: "session",
			version,
			id: "pi-source",
			timestamp: "2026-12-19T01:00:00.000Z",
			cwd: "/old/project",
		},
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-12-19T01:01:00.000Z",
			message: { role: "user", content: "不要执行历史命令" },
		},
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: "2026-12-19T01:02:00.000Z",
			message: { role: "assistant", content: "继续", toolCalls: [{ name: "read" }] },
		},
	]
		.map((record) => JSON.stringify(record))
		.join("\n")}\n`;
}

describe("native Harness adapters", () => {
	let root: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "agit-harness-")));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("inspects and exports Pi sessions without changing source bytes or exposing content by default", () => {
		const sessionDir = join(root, "pi-sessions", "project");
		mkdirSync(sessionDir, { recursive: true });
		const source = join(sessionDir, "source.jsonl");
		writeFileSync(source, piSession(3));
		const before = readFileSync(source);
		const adapter = new PiHarnessAdapter({ sessionDir: join(root, "pi-sessions") });
		expect(adapter.detect()).toBe(true);
		expect(adapter.listSessions()).toHaveLength(1);
		const inspection = adapter.inspectSession({ session: source });
		expect(inspection).toMatchObject({
			session: { session_id: "pi-source", cwd: "/old/project" },
			session_version: 3,
			parent_session_path: null,
			record_count: 3,
			user_messages: 1,
			assistant_messages: 1,
			tool_calls: 1,
		});
		expect("content" in inspection).toBe(false);
		expect(adapter.inspectSession({ session: source, includeContent: true }).content).toContain("不要执行历史命令");
		const output = join(root, "exports", "session.jsonl");
		expect(adapter.exportSession({ session: source, output })).toEqual({
			harness: "pi",
			session_id: "pi-source",
			path: output,
		});
		expect(readFileSync(output)).toEqual(before);
		expect(readFileSync(source)).toEqual(before);
		expect(() => adapter.exportSession({ session: source, output })).toThrow("EEXIST");

		writeFileSync(source, piSession(2));
		const legacy = readFileSync(source);
		expect(adapter.inspectSession({ session: source }).session_version).toBe(2);
		expect(readFileSync(source)).toEqual(legacy);
		const link = join(root, "linked.jsonl");
		symlinkSync(source, link);
		expect(() => adapter.inspectSession({ session: link })).toThrow("symbolic links");
	});

	it("forks Pi sessions into a relocated workspace with exact arguments", () => {
		const source = join(root, "source.jsonl");
		writeFileSync(source, piSession(3));
		const before = readFileSync(source);
		const workspace = join(root, "new-workspace");
		mkdirSync(workspace);
		const calls: Array<{ command: string; args: string[]; cwd: string }> = [];
		const run: HarnessRunner = (command, args, cwd) => calls.push({ command, args, cwd });
		const adapter = new PiHarnessAdapter({ run });
		const result = adapter.resume({
			session: source,
			cwd: workspace,
			targetSessionId: "new-pi-session",
			prompt: "read the handoff",
			sessionDir: join(root, "target-sessions"),
			harnessArgs: ["--model", "two words"],
		});
		expect(result).toMatchObject({
			action: "fork",
			session_id: "new-pi-session",
			source_path: source,
			cwd: workspace,
		});
		expect(calls).toEqual([
			{
				command: "pi",
				args: [
					"--fork",
					source,
					"--session-id",
					"new-pi-session",
					"--session-dir",
					join(root, "target-sessions"),
					"read the handoff",
					"--model",
					"two words",
				],
				cwd: workspace,
			},
		]);
		expect(readFileSync(source)).toEqual(before);
		expect(() =>
			adapter.resume({ session: source, cwd: workspace, harnessArgs: ["--session-id", "override"] }),
		).toThrow("cannot override native session selection");
		expect(calls).toHaveLength(1);
	});

	it("reads, exports and resumes Kimi sessions through documented interfaces", () => {
		const home = join(root, "kimi-home");
		const workspace = join(root, "workspace");
		const sessionPath = join(home, "sessions", "wd_test", "session-kimi");
		mkdirSync(join(sessionPath, "agents", "main"), { recursive: true });
		mkdirSync(workspace);
		writeFileSync(
			join(home, "session_index.jsonl"),
			`${JSON.stringify({ sessionId: "session-kimi", sessionDir: sessionPath, workDir: workspace })}\n`,
		);
		writeFileSync(
			join(sessionPath, "state.json"),
			JSON.stringify({ title: "Kimi 原生任务", createdAt: "2026-12-19T01:00:00.000Z" }),
		);
		writeFileSync(join(sessionPath, "agents", "main", "wire.jsonl"), '{"type":"context.append_message"}\n');
		const adapter = new KimiHarnessAdapter({ home });
		expect(adapter.detect()).toBe(true);
		expect(adapter.getCapabilities()).toMatchObject({
			nativeSessionRead: true,
			nativeSessionExport: true,
			nativeSessionImport: false,
			nativeSessionResume: true,
			workspaceRelocation: false,
			lifecycleHooks: true,
		});
		expect(adapter.listSessions()).toHaveLength(1);
		const inspection = adapter.inspectSession({ session: "session-kimi" });
		expect(inspection.session).toMatchObject({ name: "Kimi 原生任务", cwd: workspace, path: sessionPath });
		expect(inspection.record_count).toBeNull();
		expect("content" in inspection).toBe(false);
		expect(adapter.inspectSession({ session: "session-kimi", includeContent: true }).content).toContain(
			"context.append_message",
		);

		const calls: Array<{ command: string; args: string[]; cwd: string }> = [];
		const output = join(root, "kimi.zip");
		const run: HarnessRunner = (command, args, cwd) => {
			calls.push({ command, args, cwd });
			if (args[0] === "export") writeFileSync(output, "zip fixture");
		};
		const runnable = new KimiHarnessAdapter({ home, run });
		expect(runnable.exportSession({ session: "session-kimi", output }).path).toBe(output);
		expect(calls[0]).toEqual({
			command: "kimi",
			args: ["export", "session-kimi", "--output", output, "--yes", "--no-include-global-log"],
			cwd: workspace,
		});
		expect(runnable.resume({ session: "session-kimi", cwd: workspace, prompt: "continue" })).toMatchObject({
			action: "resume",
			session_id: "session-kimi",
		});
		expect(calls[1]).toEqual({ command: "kimi", args: ["--session", "session-kimi", "continue"], cwd: workspace });
		const relocated = join(root, "relocated");
		mkdirSync(relocated);
		expect(() => runnable.resume({ session: "session-kimi", cwd: relocated })).toThrow("original workspace");
		expect(() => runnable.resume({ session: "session-kimi", cwd: workspace, targetSessionId: "fork" })).toThrow(
			"cannot create a fork",
		);
		expect(calls).toHaveLength(2);
	});

	it("rejects unknown Harnesses, malformed native data and index path escapes", () => {
		expect(() => harnessName("unknown")).toThrow("Unsupported Harness");
		expect(harnessAdapter("kimi-code", { home: join(root, "missing") }).detect()).toBe(false);
		const home = join(root, "unsafe-kimi");
		const outside = join(root, "outside");
		mkdirSync(join(home, "sessions"), { recursive: true });
		mkdirSync(outside);
		writeFileSync(
			join(home, "session_index.jsonl"),
			`${JSON.stringify({ sessionId: "unsafe", sessionDir: outside, workDir: outside })}\n`,
		);
		expect(() => new KimiHarnessAdapter({ home }).listSessions()).toThrow("escapes its data directory");
		const broken = join(root, "broken.jsonl");
		writeFileSync(broken, "sensitive text\n");
		expect(() => new PiHarnessAdapter().inspectSession({ session: broken })).toThrow("Invalid JSONL record");
		expect(() => new PiHarnessAdapter().inspectSession({ session: broken })).not.toThrow("sensitive text");
	});
});
