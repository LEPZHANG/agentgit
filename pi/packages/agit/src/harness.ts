import { spawnSync } from "node:child_process";

export type HarnessName = "pi" | "kimi-code";

export interface HarnessCapabilities {
	nativeSessionRead: boolean;
	nativeSessionExport: boolean;
	nativeSessionImport: boolean;
	nativeSessionResume: boolean;
	workspaceRelocation: boolean;
	portableContext: boolean;
	lifecycleHooks: boolean;
}

export interface HarnessSession {
	harness: HarnessName;
	session_id: string;
	path: string;
	cwd: string | null;
	name: string | null;
	created_at: string | null;
	modified_at: string | null;
}

export interface HarnessSessionInspection {
	session: HarnessSession;
	session_version: number | null;
	parent_session_path: string | null;
	fingerprint: string | null;
	record_count: number | null;
	user_messages: number | null;
	assistant_messages: number | null;
	tool_calls: number | null;
	content?: string;
}

export interface HarnessSessionArchive {
	harness: HarnessName;
	session_id: string;
	path: string;
}

export interface NativeResumeResult {
	harness: HarnessName;
	session_id: string;
	source_path: string;
	cwd: string;
	action: "fork" | "resume";
}

export interface ListHarnessSessionsOptions {
	sessionDir?: string;
}

export interface InspectHarnessSessionOptions {
	session: string;
	includeContent?: boolean;
}

export interface ExportHarnessSessionOptions {
	session: string;
	output: string;
	cwd?: string;
}

export interface NativeResumeOptions {
	session: string;
	cwd: string;
	targetSessionId?: string;
	prompt?: string;
	sessionDir?: string;
	harnessArgs?: string[];
}

export interface HarnessAdapter {
	readonly name: HarnessName;
	detect(): boolean;
	listSessions(options?: ListHarnessSessionsOptions): HarnessSession[];
	inspectSession(options: InspectHarnessSessionOptions): HarnessSessionInspection;
	exportSession(options: ExportHarnessSessionOptions): HarnessSessionArchive;
	getCapabilities(): HarnessCapabilities;
	resume(options: NativeResumeOptions): NativeResumeResult;
}

export type HarnessRunner = (command: string, args: string[], cwd: string) => void;

export interface HarnessAdapterOptions {
	home?: string;
	sessionDir?: string;
	env?: NodeJS.ProcessEnv;
	run?: HarnessRunner;
}

export function runHarnessProcess(command: string, args: string[], cwd: string): void {
	const result = spawnSync(command, args, { cwd, env: process.env, stdio: "inherit" });
	if (result.error || result.status !== 0) {
		throw new Error(
			`${command} could not be started: ${result.error?.message ?? `exit ${result.status ?? "unknown"}`}`,
		);
	}
}

export function rejectHarnessSessionArguments(args: string[], reserved: Set<string>): void {
	const conflict = args.find((argument) => reserved.has(argument.split("=", 1)[0]));
	if (conflict) throw new Error(`Harness arguments cannot override native session selection: ${conflict}`);
}
