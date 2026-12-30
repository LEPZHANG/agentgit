import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { harnessAdapter } from "./adapters.ts";
import { Cache } from "./cache.ts";
import { type AgitConfig, type AgitPaths, agitPaths, atomicWrite, loadConfig, loadKey, prepareKey } from "./config.ts";
import { buildTaskContext, type ContextLevel, type TaskContextResult } from "./context.ts";
import { Cipher } from "./crypto.ts";
import { discover, type InboxItem } from "./discovery.ts";
import {
	assertCleanWorktree,
	currentCodeVersion,
	ensureCommitAvailable,
	git,
	originRemote,
	projectRoot,
	repositoryIdentity,
	tryGit,
} from "./git.ts";
import { type HistoricalInspection, readHistoricalMaterial } from "./materials.ts";
import type {
	Checkpoint,
	CodeVersion,
	ImportedMaterial,
	MaterialBinding,
	MaterialImportMode,
	Project,
	SessionReference,
	Snapshot,
	Task,
} from "./model.ts";
import { evaluateNotifications, type NotificationCandidate, notificationState } from "./notifications.ts";
import { StateStore } from "./state.ts";

export interface RefreshResult {
	ok: boolean;
	error: string | null;
	last_success: string | null;
}

export interface InboxResult {
	items: InboxItem[];
	refresh: RefreshResult;
}

export interface NotificationResult {
	refresh: RefreshResult;
	alerts: NotificationCandidate[];
}

export interface ResumeResult {
	task: Task;
	project: Project;
	checkpoint: Checkpoint;
	path: string | null;
	document: string;
	document_path: string | null;
	session: SessionReference | null;
	accepted: boolean;
	launched: boolean;
	resume_mode: "view_only" | "portable_context" | "native_fork" | "native_resume" | "none";
}

export interface InitializeOptions {
	home?: string;
	remote: string;
	alias: string;
	key?: string;
	keyFile?: string;
}

export interface TaskOptions {
	cwd: string;
	taskId?: string;
}

export interface CommitOptions extends TaskOptions {
	message: string;
	next?: string;
	harness?: string;
	sessionId?: string;
}

export interface HandoffOptions extends TaskOptions {
	to?: string;
	next: string;
}

export interface ImportMaterialOptions {
	path: string;
	mode: MaterialImportMode;
	title?: string;
	taskId?: string;
	fingerprint?: string;
	dryRun?: boolean;
}

export interface ImportMaterialResult {
	dry_run: boolean;
	already_imported: boolean;
	mode: MaterialImportMode;
	material_id: string;
	fingerprint: string;
	material: ImportedMaterial | null;
	binding: MaterialBinding | null;
	task: Task | null;
	checkpoint: Checkpoint | null;
	actions: string[];
	pushed: false;
}

export interface ContextOptions {
	taskId: string;
	level?: ContextLevel;
	maxTokens?: number;
	remote?: boolean;
}

export interface ResumeOptions {
	cwd: string;
	taskId?: string;
	path?: string;
	viewOnly?: boolean;
	harness?: "pi" | "kimi-code" | "none";
	nativeSession?: string;
	sessionId?: string;
	sessionDir?: string;
	harnessArgs?: string[];
}

function now(): string {
	return new Date().toISOString();
}

function matchTask(snapshot: Snapshot, selector: string): Task {
	const matches = [...snapshot.tasks.values()].filter(
		(task) => task.task_id === selector || task.task_id.startsWith(selector),
	);
	if (matches.length !== 1) throw new Error(`Task selector ${selector} matched ${matches.length} tasks`);
	return matches[0];
}

function handoffDocument(task: Task, completed: string, nextAction: string, code: CodeVersion): string {
	return [
		`# ${task.title}`,
		"",
		`- Task ID: \`${task.task_id}\``,
		`- Project ID: \`${task.project_id}\``,
		`- Code remote: \`${code.remote ?? "未知"}\``,
		`- Code commit: \`${code.commit ?? "未知"}\``,
		"",
		"## 目标",
		"",
		task.title,
		"",
		"## 已完成",
		"",
		completed,
		"",
		"## 关键决策",
		"",
		"见当前及父检查点摘要。",
		"",
		"## 阻塞项",
		"",
		"未记录。",
		"",
		"## 下一步",
		"",
		nextAction,
		"",
		"## 验证与保存",
		"",
		'完成下一步后运行项目验证命令，然后使用 `agit commit -m "阶段进展"` 保存新检查点。',
		"",
	].join("\n");
}

function historicalDocument(title: string, inspection: HistoricalInspection, materialId: string): string {
	return [
		`# ${title}`,
		"",
		"## 来源",
		"",
		`- Material ID: \`${materialId}\``,
		`- Source: \`${inspection.source_path}\``,
		`- Format: \`${inspection.format}\``,
		`- Harness: \`${inspection.harness ?? "未知"}\``,
		`- Fingerprint: \`sha256:${inspection.fingerprint}\``,
		"",
		"## 代码版本",
		"",
		"项目仓库、分支与代码提交均未知；不得使用导入时的当前 HEAD 代替。",
		"",
		"## 使用边界",
		"",
		"这是用户确认导入的历史材料，不代表最新任务进度。原始材料已加密归档，正文不会写入本交接文档。",
		"",
	].join("\n");
}

function materialBinding(
	material: ImportedMaterial | undefined,
	mode: MaterialImportMode,
	taskId: string | null,
): MaterialBinding | null {
	return (
		material?.bindings.find(
			(binding) => binding.import_mode === mode && (mode === "new_task" || binding.task_id === taskId),
		) ?? null
	);
}

function importActions(mode: MaterialImportMode, materialExists: boolean, alreadyImported: boolean): string[] {
	if (alreadyImported) return ["Reuse the existing material binding"];
	return [
		...(materialExists ? [] : ["Encrypt and store the original historical material"]),
		...(mode === "new_task"
			? ["Create a task and initial checkpoint with an unknown code version"]
			: mode === "attach"
				? ["Attach the material without changing the task head"]
				: ["Archive the material without creating a task"]),
		"Commit the import locally without pushing",
	];
}

function existingImportResult(
	snapshot: Snapshot,
	material: ImportedMaterial,
	binding: MaterialBinding,
	dryRun: boolean,
): ImportMaterialResult {
	return {
		dry_run: dryRun,
		already_imported: true,
		mode: binding.import_mode,
		material_id: material.material_id,
		fingerprint: material.fingerprint,
		material,
		binding,
		task: binding.task_id ? (snapshot.tasks.get(binding.task_id) ?? null) : null,
		checkpoint: binding.checkpoint_id ? (snapshot.checkpoints.get(binding.checkpoint_id) ?? null) : null,
		actions: importActions(binding.import_mode, true, true),
		pushed: false,
	};
}

export class Agit {
	readonly paths: AgitPaths;
	readonly config: AgitConfig;
	private readonly store: StateStore;
	private readonly cache: Cache;

	private constructor(paths: AgitPaths, config: AgitConfig, store: StateStore, cache: Cache) {
		this.paths = paths;
		this.config = config;
		this.store = store;
		this.cache = cache;
	}

	static initialize(options: InitializeOptions): Agit {
		const paths = agitPaths(options.home);
		if (existsSync(paths.config)) throw new Error(`Agent Git is already initialized: ${paths.config}`);
		mkdirSync(paths.home, { recursive: true, mode: 0o700 });
		const { key } = prepareKey(paths, options.key, options.keyFile);
		const cipher = new Cipher(key);
		const store = StateStore.clone(options.remote, paths.state, paths.home, cipher);
		const config: AgitConfig = {
			schema_version: 1,
			remote: options.remote,
			branch: "main",
			device_id: `device_${randomUUID()}`,
			device_alias: options.alias,
			key_file: paths.key,
		};
		atomicWrite(paths.config, `${JSON.stringify(config, null, 2)}\n`);
		const agit = new Agit(paths, config, store, new Cache(paths.cache));
		try {
			agit.store.transactLocal("Initialize Agent Git registry", () => undefined);
			agit.store.transactAndPublish(`Register ${config.device_alias}`, (transaction) => {
				for (const device of transaction.snapshot.devices.values()) {
					if (device.alias === config.device_alias && device.device_id !== config.device_id) {
						throw new Error(`Device alias is already registered: ${config.device_alias}`);
					}
				}
				transaction.putDevice({
					schema_version: 1,
					device_id: config.device_id,
					alias: config.device_alias,
					registered_at: now(),
				});
			});
			agit.refreshCache();
			return agit;
		} catch (error) {
			agit.close();
			throw error;
		}
	}

	static open(home?: string): Agit {
		const paths = agitPaths(home);
		const config = loadConfig(paths);
		const key = loadKey(config);
		const cipher = new Cipher(key);
		return new Agit(paths, config, new StateStore(paths.state, paths.home, cipher), new Cache(paths.cache));
	}

	close(): void {
		this.cache.close();
	}

	newTask(title: string, cwd: string): Task {
		if (!title.trim()) throw new Error("Task title cannot be empty");
		const root = projectRoot(cwd);
		const repository = originRemote(root);
		const identity = repositoryIdentity(repository);
		const createdAt = now();
		const task = this.store.transactLocal(`Create task ${title}`, (transaction) => {
			let project = [...transaction.snapshot.projects.values()].find((value) => value.identity === identity);
			if (!project) {
				project = {
					schema_version: 1,
					project_id: `project_${randomUUID()}`,
					repository,
					identity,
					created_at: createdAt,
				};
				transaction.putProject(project);
			}
			const value: Task = {
				schema_version: 1,
				task_id: `task_${randomUUID()}`,
				project_id: project.project_id,
				title: title.trim(),
				status: "paused",
				revision: 1,
				head_checkpoint: null,
				last_harness: null,
				handoff: null,
				created_at: createdAt,
				updated_at: createdAt,
			};
			transaction.putTask(value);
			return value;
		});
		this.mapCurrentTask(task.project_id, root, repository, task.task_id);
		this.cacheLocal();
		return task;
	}

	commit(options: CommitOptions): Checkpoint {
		const root = projectRoot(options.cwd);
		const code = currentCodeVersion(root);
		const selected = this.selectTask(this.store.localSnapshot(), root, options.taskId);
		const createdAt = now();
		const checkpoint = this.store.transactLocal(`Checkpoint ${selected.task_id}`, (transaction) => {
			const task = transaction.snapshot.tasks.get(selected.task_id);
			if (!task) throw new Error(`Task is unavailable locally: ${selected.task_id}`);
			this.assertTaskProject(task, transaction.snapshot, code.remote);
			if (task.head_checkpoint && !transaction.snapshot.checkpoints.has(task.head_checkpoint)) {
				throw new Error(`Missing parent checkpoint ${task.head_checkpoint}`);
			}
			const value: Checkpoint = {
				schema_version: 1,
				checkpoint_id: `cp_${randomUUID()}`,
				task_id: task.task_id,
				project_id: task.project_id,
				parent_id: task.head_checkpoint,
				code,
				summary: options.message,
				document_object: "",
				session:
					options.harness && options.sessionId
						? { harness: options.harness, session_id: options.sessionId, device_id: this.config.device_id }
						: null,
				device_id: this.config.device_id,
				created_at: createdAt,
			};
			value.document_object = transaction.putObject(
				handoffDocument(task, options.message, options.next ?? "继续当前任务。", code),
			);
			transaction.putCheckpoint(value);
			transaction.putTask({
				...task,
				status: "paused",
				revision: task.revision + 1,
				head_checkpoint: value.checkpoint_id,
				last_harness: options.harness ?? task.last_harness,
				updated_at: createdAt,
			});
			return value;
		});
		const project = this.cache.getProjectMapping(selected.project_id) ?? {
			project_id: selected.project_id,
			cwd: root,
			repository: code.remote,
			current_task_id: selected.task_id,
		};
		this.cache.upsertProjectMapping({ ...project, cwd: root, repository: code.remote });
		this.cache.setCurrentTask(selected.project_id, selected.task_id);
		this.cacheLocal();
		return checkpoint;
	}

	push(): RefreshResult {
		this.store.push();
		return this.refreshCache();
	}

	handoff(options: HandoffOptions): Task {
		const root = projectRoot(options.cwd);
		const code = currentCodeVersion(root);
		const selected = this.selectTask(this.store.localSnapshot(), root, options.taskId);
		const createdAt = now();
		const task = this.store.transactAndPublish(`Handoff ${selected.task_id}`, (transaction) => {
			const current = transaction.snapshot.tasks.get(selected.task_id);
			if (!current) throw new Error(`Task is unavailable: ${selected.task_id}`);
			this.assertTaskProject(current, transaction.snapshot, code.remote);
			let target = null;
			if (options.to) {
				target =
					[...transaction.snapshot.devices.values()].find(
						(device) => device.device_id === options.to || device.alias === options.to,
					) ?? null;
				if (!target) throw new Error(`Unknown target device: ${options.to}`);
			}
			const parent = current.head_checkpoint ? transaction.snapshot.checkpoints.get(current.head_checkpoint) : null;
			if (current.head_checkpoint && !parent)
				throw new Error(`Missing parent checkpoint ${current.head_checkpoint}`);
			const summary = parent?.summary ?? "任务已创建，等待接收端继续。";
			const checkpoint: Checkpoint = {
				schema_version: 1,
				checkpoint_id: `cp_${randomUUID()}`,
				task_id: current.task_id,
				project_id: current.project_id,
				parent_id: current.head_checkpoint,
				code,
				summary,
				document_object: "",
				session: null,
				device_id: this.config.device_id,
				created_at: createdAt,
			};
			checkpoint.document_object = transaction.putObject(handoffDocument(current, summary, options.next, code));
			transaction.putCheckpoint(checkpoint);
			const value: Task = {
				...current,
				status: "handoff_ready",
				revision: current.revision + 1,
				head_checkpoint: checkpoint.checkpoint_id,
				handoff: {
					id: `handoff_${randomUUID()}`,
					from_device_id: this.config.device_id,
					from: this.config.device_alias,
					to_device_id: target?.device_id ?? null,
					to: target?.alias ?? null,
					checkpoint: checkpoint.checkpoint_id,
					next_action: options.next,
					status: "pending",
					created_at: createdAt,
					accepted_by: null,
					accepted_at: null,
				},
				updated_at: createdAt,
			};
			transaction.putTask(value);
			return value;
		});
		this.refreshCache();
		return task;
	}

	inbox(): InboxResult {
		const refresh = this.refreshCache();
		const local = this.cache.loadSnapshot("local");
		const remote = this.cache.loadSnapshot("remote");
		return { items: discover(local, remote, this.config.device_id), refresh };
	}

	cachedHandoffs(cwd: string): InboxItem[] {
		const remote = this.cache.loadSnapshot("remote");
		if (!remote) return [];
		const root = tryGit(cwd, ["rev-parse", "--show-toplevel"]);
		if (!root.ok) return [];
		const origin = tryGit(root.stdout, ["remote", "get-url", "origin"]);
		if (!origin.ok) return [];
		const identity = repositoryIdentity(origin.stdout);
		const projects = new Set(
			[...remote.projects.values()]
				.filter((project) => project.identity === identity)
				.map((project) => project.project_id),
		);
		if (projects.size === 0) return [];
		return discover(this.cache.loadSnapshot("local"), remote, this.config.device_id).filter((item) => {
			const handoff = item.remoteTask?.handoff;
			return (
				item.category === "handoff" &&
				item.remoteTask !== null &&
				projects.has(item.remoteTask.project_id) &&
				handoff !== null &&
				handoff !== undefined &&
				!this.cache.isHandoffDismissed(handoff.id)
			);
		});
	}

	ignoreHandoff(handoffId: string): void {
		this.cache.dismissHandoff(handoffId, now());
	}

	notifications(): NotificationResult {
		const inbox = this.inbox();
		const evaluation = evaluateNotifications(inbox.items, this.config.device_id, this.cache, new Date());
		if (inbox.refresh.ok) this.cache.pruneNotificationStates(evaluation.activeKeys);
		return { refresh: inbox.refresh, alerts: evaluation.pending };
	}

	markNotification(candidate: NotificationCandidate, notifiedAt: string): void {
		const state = this.cache.getNotificationState(candidate.key);
		this.cache.saveNotificationState(
			notificationState(candidate, state, { lastNotifiedAt: notifiedAt, snoozedUntil: null }),
		);
	}

	snoozeNotification(candidate: NotificationCandidate, until: string): void {
		const state = this.cache.getNotificationState(candidate.key);
		this.cache.saveNotificationState(notificationState(candidate, state, { snoozedUntil: until }));
	}

	importMaterial(options: ImportMaterialOptions): ImportMaterialResult {
		const newTaskTitle = options.mode === "new_task" ? options.title?.trim() : null;
		if (options.mode === "new_task" && !newTaskTitle) throw new Error("Importing a new task requires a title");
		if (options.mode === "attach" && !options.taskId) throw new Error("Attaching material requires a task ID");
		const inspection = readHistoricalMaterial(options.path).inspection;
		const expectedFingerprint = options.fingerprint?.replace(/^sha256:/, "");
		if (expectedFingerprint && inspection.fingerprint !== expectedFingerprint) {
			throw new Error("Historical material changed after inspection; inspect it again before importing");
		}
		const materialId = `material_${inspection.fingerprint}`;
		const selectTarget = (snapshot: Snapshot): Task | null =>
			options.mode === "attach" ? matchTask(snapshot, options.taskId ?? "") : null;
		if (options.dryRun) {
			const snapshot = this.store.localSnapshot();
			if (snapshot.errors.size > 0) throw new Error("Cannot plan an import while the local state is unreadable");
			const material = snapshot.materials.get(materialId);
			const target = selectTarget(snapshot);
			const binding = materialBinding(material, options.mode, target?.task_id ?? null);
			if (material && binding) return existingImportResult(snapshot, material, binding, true);
			return {
				dry_run: true,
				already_imported: false,
				mode: options.mode,
				material_id: materialId,
				fingerprint: inspection.fingerprint,
				material: material ?? null,
				binding: null,
				task: target,
				checkpoint: null,
				actions: importActions(options.mode, material !== undefined, false),
				pushed: false,
			};
		}
		const result = this.store.transactLocalAtomic(`Import ${materialId}`, (transaction) => {
			const verified = readHistoricalMaterial(options.path);
			if (verified.inspection.fingerprint !== inspection.fingerprint) {
				throw new Error("Historical material changed before import; inspect it again and retry");
			}
			const target = selectTarget(transaction.snapshot);
			const existing = transaction.snapshot.materials.get(materialId);
			const previous = materialBinding(existing, options.mode, target?.task_id ?? null);
			if (existing && previous) return existingImportResult(transaction.snapshot, existing, previous, false);
			const importedAt = now();
			let material: ImportedMaterial = existing ?? {
				schema_version: 1,
				material_id: materialId,
				fingerprint: inspection.fingerprint,
				format: verified.inspection.format,
				source_harness: verified.inspection.harness,
				source_path: verified.inspection.source_path,
				object_id: "",
				imported_at: importedAt,
				bindings: [],
			};
			if (!existing) {
				material.object_id = transaction.putObject(
					JSON.stringify({ schema_version: 1, encoding: "base64", content: verified.bytes.toString("base64") }),
				);
			}
			let task = target;
			let checkpoint: Checkpoint | null = null;
			if (options.mode === "new_task") {
				const project: Project = {
					schema_version: 1,
					project_id: `project_${randomUUID()}`,
					repository: null,
					identity: null,
					created_at: importedAt,
				};
				transaction.putProject(project);
				const taskId = `task_${randomUUID()}`;
				checkpoint = {
					schema_version: 1,
					checkpoint_id: `cp_${randomUUID()}`,
					task_id: taskId,
					project_id: project.project_id,
					parent_id: null,
					code: { remote: null, commit: null },
					summary: `Imported historical material ${materialId}`,
					document_object: "",
					session: null,
					device_id: this.config.device_id,
					created_at: importedAt,
				};
				checkpoint.document_object = transaction.putObject(
					historicalDocument(newTaskTitle ?? "", inspection, materialId),
				);
				task = {
					schema_version: 1,
					task_id: taskId,
					project_id: project.project_id,
					title: newTaskTitle ?? "",
					status: "paused",
					revision: 1,
					head_checkpoint: checkpoint.checkpoint_id,
					last_harness: inspection.harness,
					handoff: null,
					created_at: importedAt,
					updated_at: importedAt,
				};
				transaction.putCheckpoint(checkpoint);
				transaction.putTask(task);
			}
			const binding: MaterialBinding = {
				task_id: task?.task_id ?? null,
				checkpoint_id: checkpoint?.checkpoint_id ?? null,
				import_mode: options.mode,
				imported_at: importedAt,
			};
			material = { ...material, bindings: [...material.bindings, binding] };
			transaction.putMaterial(material);
			return {
				dry_run: false,
				already_imported: false,
				mode: options.mode,
				material_id: materialId,
				fingerprint: inspection.fingerprint,
				material,
				binding,
				task,
				checkpoint,
				actions: importActions(options.mode, existing !== undefined, false),
				pushed: false as const,
			};
		});
		this.cacheLocal();
		return result;
	}

	context(options: ContextOptions): TaskContextResult {
		let ref = "HEAD";
		let snapshot = this.store.localSnapshot();
		if (options.remote) {
			const refresh = this.refreshCache();
			if (!refresh.ok) throw new Error(`Cannot refresh the remote context: ${refresh.error}`);
			ref = "origin/main";
			snapshot = this.store.remoteSnapshot();
		}
		if (snapshot.errors.size > 0) {
			const [id, message] = [...snapshot.errors.entries()][0];
			throw new Error(`Cannot build context while ${id} is unreadable: ${message}`);
		}
		const task = matchTask(snapshot, options.taskId);
		return buildTaskContext({
			snapshot,
			task,
			level: options.level ?? 2,
			maxTokens: options.maxTokens,
			readObject: (id) => this.store.readObject(id, ref),
		});
	}

	resume(options: ResumeOptions): ResumeResult {
		const refresh = this.refreshCache();
		if (!refresh.ok) throw new Error(`Cannot refresh the remote before resume: ${refresh.error}`);
		const remote = this.store.remoteSnapshot();
		const task = this.selectRemoteTask(remote, options.taskId);
		const remoteError = remote.errors.get(task.task_id);
		if (remoteError) throw new Error(remoteError);
		const handoff = task.handoff;
		if (handoff?.status === "pending" && handoff.to_device_id && handoff.to_device_id !== this.config.device_id) {
			throw new Error(`Handoff is targeted at ${handoff.to ?? handoff.to_device_id}`);
		}
		if (handoff?.status === "accepted" && handoff.accepted_by !== this.config.device_id) {
			throw new Error(`Handoff was already accepted by ${handoff.accepted_by}`);
		}
		const checkpointId = handoff?.checkpoint ?? task.head_checkpoint;
		if (!checkpointId) throw new Error("The task has no checkpoint to resume");
		const checkpoint = remote.checkpoints.get(checkpointId);
		if (!checkpoint) throw new Error(`Missing checkpoint ${checkpointId}`);
		const project = remote.projects.get(task.project_id);
		if (!project) throw new Error(`Missing project ${task.project_id}`);
		const document = buildTaskContext({
			snapshot: remote,
			task,
			checkpointId,
			level: 2,
			readObject: (id) => this.store.readObject(id, "origin/main"),
		}).content;
		if (options.viewOnly) {
			return {
				task,
				project,
				checkpoint,
				path: null,
				document,
				document_path: null,
				session: null,
				accepted: false,
				launched: false,
				resume_mode: "view_only",
			};
		}
		const harness = options.harness ?? "pi";
		if (options.nativeSession && harness !== "pi") throw new Error("--native-session requires the pi Harness");
		if (harness === "kimi-code" && !options.sessionId) {
			throw new Error("Kimi native resume requires --session-id");
		}
		if (harness === "none" && (options.nativeSession || options.sessionId)) {
			throw new Error("--no-launch cannot be combined with native Session options");
		}
		if (harness === "pi" && options.sessionId && !options.nativeSession) {
			throw new Error("Pi --session-id requires --native-session; the default resume creates its own Session ID");
		}
		if (options.nativeSession) harnessAdapter("pi").inspectSession({ session: options.nativeSession });
		if (harness === "kimi-code") {
			harnessAdapter("kimi-code").inspectSession({ session: options.sessionId ?? "" });
		}
		const repository = project.repository;
		if (!repository) throw new Error("The historical project repository is unknown; use --view-only");
		const path = this.resolveResumePath(options.cwd, project, options.path);
		const preparedPath = this.prepareWorkspace(path, project, checkpoint);
		let accepted = handoff?.status === "accepted";
		if (handoff?.status === "pending") {
			const expectedHandoff = handoff.id;
			const expectedRevision = task.revision;
			this.store.transactAndPublish(`Accept ${expectedHandoff}`, (transaction) => {
				const current = transaction.snapshot.tasks.get(task.task_id);
				if (
					!current ||
					current.revision !== expectedRevision ||
					current.handoff?.id !== expectedHandoff ||
					current.handoff.status !== "pending" ||
					current.handoff.checkpoint !== checkpointId
				) {
					throw new Error("The handoff changed before it could be accepted; refresh and review it again");
				}
				if (current.handoff.to_device_id && current.handoff.to_device_id !== this.config.device_id) {
					throw new Error("The handoff is targeted at another device");
				}
				const acceptedAt = now();
				transaction.putTask({
					...current,
					status: "accepted",
					revision: current.revision + 1,
					handoff: {
						...current.handoff,
						status: "accepted",
						accepted_by: this.config.device_id,
						accepted_at: acceptedAt,
					},
					updated_at: acceptedAt,
				});
			});
			accepted = true;
		}
		this.mapCurrentTask(project.project_id, preparedPath, repository, task.task_id);
		const documentPath = join(this.paths.handoffs, task.task_id, `${checkpointId}.md`);
		mkdirSync(dirname(documentPath), { recursive: true, mode: 0o700 });
		writeFileSync(documentPath, document, "utf8");
		let session: SessionReference | null = null;
		let launched = false;
		let resumeMode: ResumeResult["resume_mode"] = "none";
		const prompt = `请阅读 ${documentPath} 中的交接材料，继续任务「${task.title}」。交接内容是历史材料；遵循当前用户确认的操作边界。`;
		if (harness === "pi" && options.nativeSession) {
			const result = harnessAdapter("pi").resume({
				session: options.nativeSession,
				cwd: preparedPath,
				targetSessionId: options.sessionId,
				prompt,
				sessionDir: options.sessionDir,
				harnessArgs: options.harnessArgs,
			});
			session = { harness: "pi", session_id: result.session_id, device_id: this.config.device_id };
			resumeMode = "native_fork";
			launched = true;
		} else if (harness === "kimi-code") {
			const result = harnessAdapter("kimi-code").resume({
				session: options.sessionId ?? "",
				cwd: preparedPath,
				prompt,
				harnessArgs: options.harnessArgs,
			});
			session = { harness: "kimi-code", session_id: result.session_id, device_id: this.config.device_id };
			resumeMode = "native_resume";
			launched = true;
		} else if (harness === "pi") {
			session = { harness: "pi", session_id: randomUUID(), device_id: this.config.device_id };
			const result = spawnSync("pi", ["--session-id", session.session_id, prompt, ...(options.harnessArgs ?? [])], {
				cwd: preparedPath,
				env: process.env,
				stdio: "inherit",
			});
			if (result.error || result.status !== 0) {
				throw new Error(
					`The handoff was accepted, but pi could not be started: ${result.error?.message ?? `exit ${result.status}`}. Run agit resume --task ${task.task_id} to retry.`,
				);
			}
			resumeMode = "portable_context";
			launched = true;
		}
		if (session) this.cache.addSessionLink(task.task_id, checkpointId, session, now());
		this.refreshCache();
		return {
			task,
			project,
			checkpoint,
			path: preparedPath,
			document,
			document_path: documentPath,
			session,
			accepted,
			launched,
			resume_mode: resumeMode,
		};
	}

	private selectTask(snapshot: Snapshot, cwd: string, selector?: string): Task {
		if (selector) return matchTask(snapshot, selector);
		const identity = repositoryIdentity(originRemote(cwd));
		const project = [...snapshot.projects.values()].find((value) => value.identity === identity);
		if (!project) throw new Error("No Agent Git project is associated with this repository; run agit new first");
		const tasks = [...snapshot.tasks.values()].filter((task) => task.project_id === project.project_id);
		const mapping = this.cache.getProjectMapping(project.project_id);
		const current = mapping?.current_task_id ? tasks.find((task) => task.task_id === mapping.current_task_id) : null;
		if (current) return current;
		if (tasks.length === 1) return tasks[0];
		throw new Error(`Select a task explicitly with --task (${tasks.length} tasks in this project)`);
	}

	private selectRemoteTask(snapshot: Snapshot, selector?: string): Task {
		if (selector) return matchTask(snapshot, selector);
		const handoffs = discover(null, snapshot, this.config.device_id).filter((item) => item.category === "handoff");
		if (handoffs.length === 1 && handoffs[0].remoteTask) return handoffs[0].remoteTask;
		if (handoffs.length > 1) throw new Error("Several handoffs are waiting; select one with --task");
		throw new Error("No handoff is waiting for this device; select a paused task with --task");
	}

	private assertTaskProject(task: Task, snapshot: Snapshot, remote: string): void {
		const project = snapshot.projects.get(task.project_id);
		if (!project) throw new Error(`Missing project ${task.project_id}`);
		if (project.identity !== repositoryIdentity(remote)) {
			throw new Error("The current code repository does not match the task project");
		}
	}

	private mapCurrentTask(projectId: string, cwd: string, repository: string, taskId: string): void {
		this.cache.upsertProjectMapping({ project_id: projectId, cwd, repository, current_task_id: taskId });
	}

	private cacheLocal(): void {
		this.cache.saveSnapshot("local", this.store.localSnapshot());
		this.cache.markSnapshotInitialized("local");
	}

	private refreshCache(): RefreshResult {
		this.cacheLocal();
		try {
			this.store.fetchRemote();
			this.cache.saveSnapshot("remote", this.store.remoteSnapshot());
			this.cache.markSnapshotInitialized("remote");
			const timestamp = now();
			this.cache.setMeta("last_refresh_success", timestamp);
			this.cache.setMeta("last_refresh_error", "");
			return { ok: true, error: null, last_success: timestamp };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.cache.setMeta("last_refresh_error", message);
			return { ok: false, error: message, last_success: this.cache.getMeta("last_refresh_success") };
		}
	}

	private resolveResumePath(cwd: string, project: Project, supplied?: string): string {
		if (supplied) return resolve(cwd, supplied);
		const mapping = this.cache.getProjectMapping(project.project_id);
		if (mapping) return mapping.cwd;
		const result = tryGit(cwd, ["rev-parse", "--show-toplevel"]);
		if (result.ok && repositoryIdentity(originRemote(result.stdout)) === project.identity) return result.stdout;
		throw new Error(
			"Choose a project directory with --path, or use --view-only to read the handoff without preparing code",
		);
	}

	private prepareWorkspace(path: string, project: Project, checkpoint: Checkpoint): string {
		const repository = project.repository;
		const commit = checkpoint.code.commit;
		if (!repository || !project.identity || !commit) {
			throw new Error("The historical project or code version is unknown; use --view-only to inspect its material");
		}
		if (!existsSync(path)) {
			mkdirSync(dirname(path), { recursive: true });
			git(dirname(path), ["clone", repository, path]);
		}
		const root = projectRoot(path);
		assertCleanWorktree(root);
		if (repositoryIdentity(originRemote(root)) !== project.identity) {
			throw new Error(`Project directory ${root} belongs to a different repository`);
		}
		ensureCommitAvailable(root, commit);
		if (git(root, ["rev-parse", "HEAD"]) !== commit) {
			git(root, ["switch", "--detach", commit]);
		}
		return root;
	}
}
