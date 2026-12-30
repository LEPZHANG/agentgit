import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { decodeKey, generateKey } from "./crypto.ts";

export interface AgitConfig {
	schema_version: 1;
	remote: string;
	branch: "main";
	device_id: string;
	device_alias: string;
	key_file: string;
}

export interface AgitPaths {
	home: string;
	config: string;
	key: string;
	state: string;
	cache: string;
	handoffs: string;
}

export function agitPaths(home?: string): AgitPaths {
	const root = resolve(home ?? process.env.AGIT_HOME ?? join(homedir(), ".agit"));
	return {
		home: root,
		config: join(root, "config.json"),
		key: join(root, "key"),
		state: join(root, "state"),
		cache: join(root, "cache.sqlite3"),
		handoffs: join(root, "handoffs"),
	};
}

export function atomicWrite(path: string, content: string, mode = 0o600): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, content, { encoding: "utf8", mode });
	renameSync(temporary, path);
}

export function loadConfig(paths: AgitPaths): AgitConfig {
	if (!existsSync(paths.config)) throw new Error("Agent Git is not initialized; run agit init first");
	const value = JSON.parse(readFileSync(paths.config, "utf8")) as Partial<AgitConfig>;
	if (
		value.schema_version !== 1 ||
		typeof value.remote !== "string" ||
		value.branch !== "main" ||
		typeof value.device_id !== "string" ||
		typeof value.device_alias !== "string" ||
		typeof value.key_file !== "string"
	) {
		throw new Error(`Invalid Agent Git config: ${paths.config}`);
	}
	return value as AgitConfig;
}

export function loadKey(config: AgitConfig): Buffer {
	return decodeKey(readFileSync(config.key_file, "utf8"));
}

export function prepareKey(paths: AgitPaths, suppliedKey?: string, keyFile?: string): { key: Buffer; encoded: string } {
	const key = suppliedKey
		? decodeKey(suppliedKey)
		: keyFile
			? decodeKey(readFileSync(resolve(keyFile), "utf8"))
			: generateKey();
	const encoded = key.toString("base64url");
	atomicWrite(paths.key, `${encoded}\n`);
	return { key, encoded };
}
