import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Cipher, generateKey } from "../src/crypto.ts";
import type { Device } from "../src/model.ts";
import { StateStore } from "../src/state.ts";

function git(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}

function device(id: string): Device {
	return { schema_version: 1, device_id: id, alias: id, registered_at: "2026-12-27T00:00:00.000Z" };
}

describe("isolated local state transactions", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "agit-state-"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("discards all temporary writes when an import transaction fails", () => {
		const remote = join(root, "state.git");
		const worktree = join(root, "state");
		mkdirSync(remote, { recursive: true });
		git(root, ["init", "--bare", "--initial-branch=main", remote]);
		const store = StateStore.clone(remote, worktree, root, new Cipher(generateKey()));
		const first = device("device_00000000-0000-0000-0000-000000000001");
		const second = device("device_00000000-0000-0000-0000-000000000002");
		store.transactLocal("Initialize", (transaction) => transaction.putDevice(first));
		const before = git(worktree, ["rev-parse", "HEAD"]);
		const registryBefore = readFileSync(join(worktree, "registry.json"), "utf8");
		expect(() =>
			store.transactLocalAtomic("Must roll back", (transaction) => {
				transaction.putDevice(second);
				throw new Error("injected import failure");
			}),
		).toThrow("injected import failure");
		expect(git(worktree, ["rev-parse", "HEAD"])).toBe(before);
		expect(readFileSync(join(worktree, "registry.json"), "utf8")).toBe(registryBefore);
		expect([...store.localSnapshot().devices.keys()]).toEqual([first.device_id]);
	});
});
