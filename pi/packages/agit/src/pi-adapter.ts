import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
	ListHarnessSessionsOptions,
	NativeResumeOptions,
	NativeResumeResult,
} from "./harness.ts";
import { rejectHarnessSessionArguments, runHarnessProcess } from "./harness.ts";
import { type ReadHistoricalMaterialResult, readHistoricalMaterial } from "./materials.ts";

const MAX_PI_SESSION_FILES = 1000;
const PI_SESSION_CONTROL_ARGUMENTS = new Set([
	"--fork",
	"--session",
	"--session-id",
	"--continue",
	"-c",
	"--resume",
	"-r",
	"--no-session",
	"--session-dir",
]);

function piSessionFiles(root: string): string[] {
	if (!existsSync(root)) return [];
	const files: string[] = [];
	const visit = (directory: string): void => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) visit(path);
			else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
			if (files.length > MAX_PI_SESSION_FILES) {
				throw new Error(`Pi session directory exceeds the ${MAX_PI_SESSION_FILES}-file safety limit`);
			}
		}
	};
	visit(root);
	return files.sort();
}

function piHeader(content: Buffer, source: string): Record<string, unknown> {
	const firstLine = content.toString("utf8").split(/\r?\n/, 1)[0];
	let value: unknown;
	try {
		value = JSON.parse(firstLine);
	} catch {
		throw new Error(`Invalid Pi session header: ${source}`);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`Invalid Pi session header: ${source}`);
	}
	return value as Record<string, unknown>;
}

function inspectPiMaterial(material: ReadHistoricalMaterialResult): HarnessSessionInspection {
	if (material.inspection.material_kind !== "pi_session") {
		throw new Error(`Not a native Pi Session: ${material.inspection.source_path}`);
	}
	const header = piHeader(material.bytes, material.inspection.source_path);
	if (typeof header.id !== "string" || !header.id) throw new Error("Pi Session header id must be a string");
	if (header.version !== undefined && (!Number.isSafeInteger(header.version) || Number(header.version) < 1)) {
		throw new Error("Pi Session header version must be a positive integer");
	}
	if (header.parentSession !== undefined && typeof header.parentSession !== "string") {
		throw new Error("Pi Session parentSession must be a string");
	}
	const inspection: HarnessSessionInspection = {
		session: {
			harness: "pi",
			session_id: header.id,
			path: material.inspection.source_path,
			cwd: material.inspection.project_path,
			name: null,
			created_at: material.inspection.created_at,
			modified_at: material.inspection.modified_at,
		},
		session_version: typeof header.version === "number" ? header.version : null,
		parent_session_path: typeof header.parentSession === "string" ? header.parentSession : null,
		fingerprint: material.inspection.fingerprint,
		record_count: material.inspection.record_count,
		user_messages: material.inspection.user_messages,
		assistant_messages: material.inspection.assistant_messages,
		tool_calls: material.inspection.tool_calls,
	};
	if (material.inspection.content !== undefined) inspection.content = material.inspection.content;
	return inspection;
}

export class PiHarnessAdapter implements HarnessAdapter {
	readonly name = "pi" as const;
	private readonly options: HarnessAdapterOptions;
	private readonly run: HarnessRunner;

	constructor(options: HarnessAdapterOptions = {}) {
		this.options = options;
		this.run = options.run ?? runHarnessProcess;
	}

	detect(): boolean {
		return existsSync(this.sessionRoot());
	}

	listSessions(options: ListHarnessSessionsOptions = {}): HarnessSession[] {
		const root = options.sessionDir ? resolve(options.sessionDir) : this.sessionRoot();
		return piSessionFiles(root)
			.map((path) => this.inspectSession({ session: path }).session)
			.sort((left, right) => (right.modified_at ?? "").localeCompare(left.modified_at ?? ""));
	}

	inspectSession(options: InspectHarnessSessionOptions): HarnessSessionInspection {
		return inspectPiMaterial(readHistoricalMaterial(options.session, options.includeContent));
	}

	exportSession(options: ExportHarnessSessionOptions): HarnessSessionArchive {
		const material = readHistoricalMaterial(options.session);
		const inspection = inspectPiMaterial(material);
		const output = resolve(options.output);
		mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
		const temporary = `${output}.${process.pid}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, material.bytes, { flag: "wx", mode: 0o600 });
			linkSync(temporary, output);
		} finally {
			rmSync(temporary, { force: true });
		}
		return { harness: "pi", session_id: inspection.session.session_id, path: output };
	}

	getCapabilities(): HarnessCapabilities {
		return {
			nativeSessionRead: true,
			nativeSessionExport: true,
			nativeSessionImport: true,
			nativeSessionResume: true,
			workspaceRelocation: true,
			portableContext: true,
			lifecycleHooks: false,
		};
	}

	resume(options: NativeResumeOptions): NativeResumeResult {
		const inspection = this.inspectSession({ session: options.session });
		const harnessArgs = options.harnessArgs ?? [];
		rejectHarnessSessionArguments(harnessArgs, PI_SESSION_CONTROL_ARGUMENTS);
		const sessionId = options.targetSessionId ?? randomUUID();
		if (!sessionId.trim()) throw new Error("Pi target Session ID cannot be empty");
		const args = ["--fork", inspection.session.path, "--session-id", sessionId];
		if (options.sessionDir) args.push("--session-dir", resolve(options.sessionDir));
		if (options.prompt) args.push(options.prompt);
		args.push(...harnessArgs);
		const cwd = resolve(options.cwd);
		this.run("pi", args, cwd);
		return {
			harness: "pi",
			session_id: sessionId,
			source_path: inspection.session.path,
			cwd,
			action: "fork",
		};
	}

	private sessionRoot(): string {
		if (this.options.sessionDir) return resolve(this.options.sessionDir);
		const env = this.options.env ?? process.env;
		if (env.PI_CODING_AGENT_SESSION_DIR) return resolve(env.PI_CODING_AGENT_SESSION_DIR);
		const agentDir = env.PI_CODING_AGENT_DIR ?? join(this.options.home ?? homedir(), ".pi", "agent");
		return resolve(agentDir, "sessions");
	}
}
