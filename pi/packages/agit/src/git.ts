import { spawnSync } from "node:child_process";
import type { KnownCodeVersion } from "./model.ts";

export class GitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GitError";
	}
}

export function git(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		timeout: 120_000,
		maxBuffer: 16 * 1024 * 1024,
	});
	if (result.error) throw new GitError(result.error.message);
	if (result.status !== 0) {
		throw new GitError(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`);
	}
	return result.stdout.trim();
}

export function tryGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		timeout: 120_000,
		maxBuffer: 16 * 1024 * 1024,
	});
	return {
		ok: result.status === 0 && !result.error,
		stdout: result.stdout?.trim() ?? "",
		stderr: result.stderr?.trim() || result.error?.message || "",
	};
}

export function repositoryIdentity(remote: string): string {
	let value = remote
		.trim()
		.replace(/\\/g, "/")
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "");
	const scp = value.match(/^(?:[^@]+@)?([^/:]+):(.+)$/);
	if (scp && !value.includes("://")) {
		return `${scp[1].toLowerCase()}/${scp[2].replace(/^\/+/, "")}`;
	}
	try {
		const url = new URL(value);
		return `${url.hostname.toLowerCase()}${url.pathname.replace(/\.git$/i, "").replace(/\/+$/, "")}`;
	} catch {
		value = value.replace(/^file:\/\//, "");
		return value.replace(/\/+$/, "");
	}
}

export function projectRoot(cwd: string): string {
	return git(cwd, ["rev-parse", "--show-toplevel"]);
}

export function originRemote(cwd: string): string {
	return git(cwd, ["remote", "get-url", "origin"]);
}

export function assertCleanWorktree(cwd: string): void {
	const status = git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
	if (status) throw new GitError("The code worktree has uncommitted or untracked files; commit or remove them first");
}

export function currentCodeVersion(cwd: string): KnownCodeVersion {
	assertCleanWorktree(cwd);
	const root = projectRoot(cwd);
	const remote = originRemote(root);
	const commit = git(root, ["rev-parse", "HEAD"]);
	git(root, ["fetch", "origin"]);
	const containing = git(root, ["branch", "-r", "--contains", commit]);
	if (!containing) {
		throw new GitError(`Code commit ${commit} is not reachable from a branch on ${remote}; push it first`);
	}
	return { remote, commit };
}

export function ensureCommitAvailable(cwd: string, commit: string): void {
	if (tryGit(cwd, ["cat-file", "-e", `${commit}^{commit}`]).ok) return;
	git(cwd, ["fetch", "origin"]);
	if (!tryGit(cwd, ["cat-file", "-e", `${commit}^{commit}`]).ok) {
		throw new GitError(`Code commit ${commit} is unavailable from ${originRemote(cwd)}`);
	}
}
