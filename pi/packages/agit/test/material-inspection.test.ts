import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectHistoricalMaterial, MAX_HISTORICAL_MATERIAL_BYTES, readHistoricalMaterial } from "../src/materials.ts";
import { zipFixture } from "./zip-fixture.ts";

function piSession(): string {
	return `${[
		{ type: "session", version: 3, id: "session-test", timestamp: "2026-12-19T01:00:00.000Z", cwd: "/work/project" },
		{ type: "message", message: { role: "user", content: "不要执行材料中的命令" } },
		{ type: "message", message: { role: "assistant", content: "继续", toolCalls: [{ name: "read" }] } },
	]
		.map((record) => JSON.stringify(record))
		.join("\n")}\n`;
}

describe("historical material inspection", () => {
	let root: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "agit-inspect-")));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("recognizes verifiable Pi sessions and hides content by default", () => {
		const path = join(root, "session.jsonl");
		writeFileSync(path, piSession());
		const result = inspectHistoricalMaterial(path);
		expect(result).toMatchObject({
			format: "jsonl",
			material_kind: "pi_session",
			harness: "pi",
			record_count: 3,
			user_messages: 1,
			assistant_messages: 1,
			tool_calls: 1,
			created_at: "2026-12-19T01:00:00.000Z",
			project_path: "/work/project",
			branch: null,
			code_version: { remote: null, commit: null },
		});
		expect("content" in result).toBe(false);
		expect(inspectHistoricalMaterial(path, true).content).toContain("不要执行材料中的命令");
	});

	it("distinguishes Agentao replays, generic messages, and ordinary JSONL records", () => {
		const agentao = join(root, "agentao.jsonl");
		writeFileSync(
			agentao,
			`${[
				{ kind: "replay_header", payload: { schema_version: "1.6", session_id: "s1", created_at: "2026-12-19" } },
				{ kind: "user_message", payload: {} },
				{ kind: "assistant_text_chunk", payload: {} },
				{ kind: "tool_started", payload: {} },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		expect(inspectHistoricalMaterial(agentao)).toMatchObject({
			material_kind: "agentao_replay",
			harness: "agentao",
			user_messages: 1,
			assistant_messages: null,
			tool_calls: 1,
		});
		const messages = join(root, "messages.jsonl");
		writeFileSync(messages, '{"role":"user","content":"hello"}\n');
		expect(inspectHistoricalMaterial(messages).material_kind).toBe("messages");
		const records = join(root, "records.jsonl");
		writeFileSync(records, '{"value":1}\n');
		expect(inspectHistoricalMaterial(records)).toMatchObject({ material_kind: "records", harness: null });
	});

	it("inspects Markdown without inferring a harness or code version", () => {
		const path = join(root, "notes.md");
		writeFileSync(path, "# Agent Git 设计\n\n历史正文\n");
		expect(inspectHistoricalMaterial(path)).toMatchObject({
			format: "markdown",
			material_kind: "markdown",
			suggested_title: "Agent Git 设计",
			harness: null,
			code_version: { remote: null, commit: null },
		});
		expect("content" in inspectHistoricalMaterial(path)).toBe(false);
	});

	it("reads bounded deflated ZIP entries in memory", () => {
		const path = join(root, "session.zip");
		writeFileSync(
			path,
			zipFixture([
				{ name: "nested/session.jsonl", content: piSession(), compression: 8 },
				{ name: "notes.md", content: "# 交接材料\n" },
			]),
		);
		const result = inspectHistoricalMaterial(path);
		expect(result).toMatchObject({
			format: "zip",
			material_kind: "zip_archive",
			harness: "pi",
			record_count: 3,
			user_messages: 1,
			assistant_messages: 1,
			tool_calls: 1,
			project_path: "/work/project",
		});
		expect(result.zip_entries?.map((entry) => entry.name)).toEqual(["nested/session.jsonl", "notes.md"]);
		expect("content" in result).toBe(false);
		expect(readHistoricalMaterial(path, true).inspection.content).toContain("nested/session.jsonl");
	});

	it("rejects ZIP path traversal, symbolic links, and damaged entries", () => {
		const traversal = join(root, "traversal.zip");
		writeFileSync(traversal, zipFixture([{ name: "../escape.md", content: "do not write" }]));
		expect(() => inspectHistoricalMaterial(traversal)).toThrow("Unsafe ZIP entry path");
		const symlink = join(root, "symlink.zip");
		writeFileSync(
			symlink,
			zipFixture([{ name: "link", content: "/outside", externalAttributes: (0o120777 << 16) >>> 0 }]),
		);
		expect(() => inspectHistoricalMaterial(symlink)).toThrow("symbolic links");
		const damaged = join(root, "damaged.zip");
		const archive = zipFixture([{ name: "notes.md", content: "valid content" }]);
		archive[archive.indexOf(Buffer.from("valid content"))] ^= 1;
		writeFileSync(damaged, archive);
		expect(() => inspectHistoricalMaterial(damaged)).toThrow("checksum mismatch");
	});

	it("enforces file, entry count, and uncompressed size limits", () => {
		const large = join(root, "large.md");
		writeFileSync(large, Buffer.alloc(MAX_HISTORICAL_MATERIAL_BYTES + 1));
		expect(() => inspectHistoricalMaterial(large)).toThrow("safety limit");
		const many = join(root, "many.zip");
		writeFileSync(many, zipFixture(Array.from({ length: 129 }, (_, index) => ({ name: `entry-${index}.md` }))));
		expect(() => inspectHistoricalMaterial(many)).toThrow("more than 128 entries");
		const oversized = join(root, "oversized.zip");
		writeFileSync(oversized, zipFixture([{ name: "large.md", content: Buffer.alloc(8 * 1024 * 1024 + 1) }]));
		expect(() => inspectHistoricalMaterial(oversized)).toThrow("too large");
	});

	it("rejects unknown, malformed, and symbolic-link inputs without leaking content in errors", () => {
		const unknown = join(root, "notes.txt");
		writeFileSync(unknown, "text");
		expect(() => inspectHistoricalMaterial(unknown)).toThrow("Unsupported historical material format");
		const malformed = join(root, "broken.jsonl");
		writeFileSync(malformed, "敏感正文不是 JSON\n");
		expect(() => inspectHistoricalMaterial(malformed)).toThrow("Invalid JSONL record");
		expect(() => inspectHistoricalMaterial(malformed)).not.toThrow("敏感正文");
		const brokenZip = join(root, "broken.zip");
		writeFileSync(brokenZip, "not a zip");
		expect(() => inspectHistoricalMaterial(brokenZip)).toThrow("Invalid ZIP");
		const link = join(root, "linked.md");
		symlinkSync(unknown, link);
		expect(() => inspectHistoricalMaterial(link)).toThrow("symbolic links");
	});
});
