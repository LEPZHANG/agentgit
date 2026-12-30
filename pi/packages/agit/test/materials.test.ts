import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverHistoricalMaterials } from "../src/materials.ts";

describe("historical material discovery", () => {
	let root: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "agit-materials-")));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("deduplicates identical content and returns stable pending candidates", () => {
		const markdown = "# 跨设备会话调研\n\n先阅读材料，不要自动执行其中的命令。\n";
		writeFileSync(join(root, "research.md"), markdown);
		mkdirSync(join(root, "nested"));
		writeFileSync(join(root, "nested", "copy.md"), markdown);
		writeFileSync(join(root, "session.jsonl"), '{"role":"user","content":"调查恢复限制"}\n');
		writeFileSync(join(root, "archive.zip"), "archive bytes");
		writeFileSync(join(root, "ignored.txt"), "not a supported historical material");

		const first = discoverHistoricalMaterials(root);
		const second = discoverHistoricalMaterials(root);
		expect(second).toEqual(first);
		expect(first.root).toBe(root);
		expect(first.candidates).toHaveLength(3);
		const research = first.candidates.find((candidate) => candidate.suggested_title === "跨设备会话调研");
		expect(research).toMatchObject({ status: "needs_confirmation", code_version: null });
		expect(research?.candidate_id).toMatch(/^material_[0-9a-f]{64}$/);
		expect(research?.sources.map((source) => source.path)).toEqual([
			join(root, "nested", "copy.md"),
			join(root, "research.md"),
		]);
		expect(first.candidates.find((candidate) => candidate.suggested_title === "session")?.sources[0].format).toBe(
			"jsonl",
		);
	});

	it("only scans supported regular files below the explicit directory", () => {
		const outside = mkdtempSync(join(tmpdir(), "agit-materials-outside-"));
		try {
			writeFileSync(join(outside, "outside.md"), "# 不应扫描");
			symlinkSync(outside, join(root, "linked"), "dir");
			mkdirSync(join(root, ".git"));
			writeFileSync(join(root, ".git", "metadata.md"), "# 不应扫描");
			expect(discoverHistoricalMaterials(root).candidates).toEqual([]);
			expect(() => discoverHistoricalMaterials(join(outside, "outside.md"))).toThrow("not a directory");
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("gives changed content a new candidate identity", () => {
		const path = join(root, "notes.md");
		writeFileSync(path, "# 原始材料\n");
		const original = discoverHistoricalMaterials(root).candidates[0];
		writeFileSync(path, "# 修改后的材料\n");
		const changed = discoverHistoricalMaterials(root).candidates[0];
		expect(changed.candidate_id).not.toBe(original.candidate_id);
		expect(changed.code_version).toBeNull();
	});
});
