import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type {
	ExportHarnessSessionOptions,
	HarnessAdapter,
	HarnessAdapterOptions,
	HarnessCapabilities,
	HarnessRunner,
	HarnessSession,
	HarnessSessionArchive,
	HarnessSessionInspection,
	InspectHarnessSessionOptions,
	NativeResumeOptions,
	NativeResumeResult,
} from "./harness.ts";
import { rejectHarnessSessionArguments, runHarnessProcess } from "./harness.ts";
import { MAX_HISTORICAL_MATERIAL_BYTES } from "./materials.ts";

const MAX_KIMI_SESSIONS = 1000;
const KIMI_SESSION_CONTROL_ARGUMENTS = new Set([
	"--session",
	"-S",
	"--resume",
	"-r",
	"--continue",
	"-c",
	"--worktree",
	"-w",
	"--environment",
	"--environment-cwd",
]);

interface KimiSessionIndexEntry {
	sessionId: string;
	sessionDir: string;
	workDir: string;
}

function boundedText(path: string): string {
	const supplied = lstatSync(path);
	if (supplied.isSymbolicLink()) throw new Error(`Kimi Session symbolic links are not supported: ${path}`);
	if (!supplied.isFile()) throw new Error(`Kimi Session path is not a file: ${path}`);
	if (supplied.size > MAX_HISTORICAL_MATERIAL_BYTES) {
		throw new Error(`Kimi Session file exceeds the ${MAX_HISTORICAL_MATERIAL_BYTES}-byte safety limit`);
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
	} catch {
		throw new Error(`Kimi Session file is not valid UTF-8: ${path}`);
	}
}

function jsonObject(text: string, source: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(`Invalid Kimi Session JSON: ${source}`);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`Kimi Session JSON must be an object: ${source}`);
	}
	return value as Record<string, unknown>;
}

function indexEntry(value: Record<string, unknown>, source: string): KimiSessionIndexEntry {
	if (
		typeof value.sessionId !== "string" ||
		!value.sessionId ||
		typeof value.sessionDir !== "string" ||
		!value.sessionDir ||
		typeof value.workDir !== "string" ||
		!value.workDir
	) {
		throw new Error(`Invalid Kimi Session index entry: ${source}`);
	}
	return { sessionId: value.sessionId, sessionDir: value.sessionDir, workDir: value.workDir };
}

function nullableString(value: unknown): string | null {
	return typeof value === "string" && value ? value : null;
}

function inside(root: string, candidate: string): boolean {
	const path = relative(root, candidate);
	return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

export class KimiHarnessAdapter implements HarnessAdapter {
	readonly name = "kimi-code" as const;
	private readonly options: HarnessAdapterOptions;
	private readonly run: HarnessRunner;

	constructor(options: HarnessAdapterOptions = {}) {
		this.options = options;
		this.run = options.run ?? runHarnessProcess;
	}

	detect(): boolean {
		return existsSync(join(this.home(), "session_index.jsonl"));
	}

	listSessions(): HarnessSession[] {
		const indexPath = join(this.home(), "session_index.jsonl");
		if (!existsSync(indexPath)) return [];
		const sessions: HarnessSession[] = [];
		for (const entry of this.listEntries().values()) {
			try {
				sessions.push(this.readSession(entry).session);
			} catch (error) {
				if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
			}
		}
		return sessions.sort((left, right) => (right.modified_at ?? "").localeCompare(left.modified_at ?? ""));
	}

	inspectSession(options: InspectHarnessSessionOptions): HarnessSessionInspection {
		const entry = this.listEntries().get(options.session);
		if (!entry) throw new Error(`Kimi Session not found: ${options.session}`);
		const inspection = this.readSession(entry);
		if (options.includeContent) {
			inspection.content = boundedText(join(inspection.session.path, "agents", "main", "wire.jsonl"));
		}
		return inspection;
	}

	exportSession(options: ExportHarnessSessionOptions): HarnessSessionArchive {
		const inspection = this.inspectSession({ session: options.session });
		const cwd = this.matchingWorkspace(inspection.session, options.cwd);
		const output = resolve(options.output);
		if (existsSync(output)) throw new Error(`Kimi Session export already exists: ${output}`);
		this.run(
			"kimi",
			["export", inspection.session.session_id, "--output", output, "--yes", "--no-include-global-log"],
			cwd,
		);
		if (!existsSync(output)) throw new Error(`Kimi did not create the requested Session export: ${output}`);
		return { harness: "kimi-code", session_id: inspection.session.session_id, path: output };
	}

	getCapabilities(): HarnessCapabilities {
		return {
			nativeSessionRead: true,
			nativeSessionExport: true,
			nativeSessionImport: false,
			nativeSessionResume: true,
			workspaceRelocation: false,
			portableContext: true,
			lifecycleHooks: true,
		};
	}

	resume(options: NativeResumeOptions): NativeResumeResult {
		if (options.targetSessionId) throw new Error("Kimi native resume cannot create a fork with a target Session ID");
		if (options.sessionDir) throw new Error("Kimi native resume does not support a custom Pi session directory");
		const inspection = this.inspectSession({ session: options.session });
		const cwd = this.matchingWorkspace(inspection.session, options.cwd);
		const harnessArgs = options.harnessArgs ?? [];
		rejectHarnessSessionArguments(harnessArgs, KIMI_SESSION_CONTROL_ARGUMENTS);
		const args = ["--session", inspection.session.session_id];
		if (options.prompt) args.push(options.prompt);
		args.push(...harnessArgs);
		this.run("kimi", args, cwd);
		return {
			harness: "kimi-code",
			session_id: inspection.session.session_id,
			source_path: inspection.session.path,
			cwd,
			action: "resume",
		};
	}

	private home(): string {
		return resolve(
			this.options.home ?? (this.options.env ?? process.env).KIMI_CODE_HOME ?? join(homedir(), ".kimi-code"),
		);
	}

	private listEntries(): Map<string, KimiSessionIndexEntry> {
		const indexPath = join(this.home(), "session_index.jsonl");
		const entries = new Map<string, KimiSessionIndexEntry>();
		if (!existsSync(indexPath)) return entries;
		const lines = boundedText(indexPath).split(/\r?\n/);
		for (let index = 0; index < lines.length; index += 1) {
			if (!lines[index].trim()) continue;
			const entry = indexEntry(jsonObject(lines[index], `${indexPath}:${index + 1}`), `${indexPath}:${index + 1}`);
			entries.set(entry.sessionId, entry);
			if (entries.size > MAX_KIMI_SESSIONS) {
				throw new Error(`Kimi Session index exceeds the ${MAX_KIMI_SESSIONS}-entry safety limit`);
			}
		}
		return entries;
	}

	private readSession(entry: KimiSessionIndexEntry): HarnessSessionInspection {
		const home = realpathSync(this.home());
		const sessionsRoot = realpathSync(join(home, "sessions"));
		const suppliedPath = resolve(home, entry.sessionDir);
		if (lstatSync(suppliedPath).isSymbolicLink()) {
			throw new Error(`Kimi Session symbolic links are not supported: ${entry.sessionId}`);
		}
		const path = realpathSync(suppliedPath);
		if (!inside(sessionsRoot, path)) {
			throw new Error(`Kimi Session path escapes its data directory: ${entry.sessionId}`);
		}
		if (!statSync(path).isDirectory()) {
			throw new Error(`Invalid Kimi Session directory: ${entry.sessionId}`);
		}
		const state = jsonObject(boundedText(join(path, "state.json")), `${entry.sessionId}/state.json`);
		return {
			session: {
				harness: "kimi-code",
				session_id: entry.sessionId,
				path,
				cwd: entry.workDir,
				name: nullableString(state.title),
				created_at: nullableString(state.createdAt),
				modified_at: nullableString(state.updatedAt) ?? statSync(path).mtime.toISOString(),
			},
			session_version: null,
			parent_session_path: null,
			fingerprint: null,
			record_count: null,
			user_messages: null,
			assistant_messages: null,
			tool_calls: null,
		};
	}

	private matchingWorkspace(session: HarnessSession, supplied?: string): string {
		if (!session.cwd) throw new Error(`Kimi Session workspace is unknown: ${session.session_id}`);
		const cwd = resolve(supplied ?? session.cwd);
		if (realpathSync(cwd) !== realpathSync(session.cwd)) {
			throw new Error(`Kimi native resume requires its original workspace: ${session.cwd}`);
		}
		return cwd;
	}
}
