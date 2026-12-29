export const SCHEMA_VERSION = 1;

export interface Project {
	schema_version: 1;
	project_id: string;
	repository: string | null;
	identity: string | null;
	created_at: string;
}

export interface Device {
	schema_version: 1;
	device_id: string;
	alias: string;
	registered_at: string;
}

export interface SessionReference {
	harness: string;
	session_id: string;
	device_id: string;
}

export interface Handoff {
	id: string;
	from_device_id: string;
	from: string;
	to_device_id: string | null;
	to: string | null;
	checkpoint: string;
	next_action: string;
	status: "pending" | "accepted";
	created_at: string;
	accepted_by: string | null;
	accepted_at: string | null;
}

export interface Task {
	schema_version: 1;
	task_id: string;
	project_id: string;
	title: string;
	status: "paused" | "handoff_ready" | "accepted" | "done";
	revision: number;
	head_checkpoint: string | null;
	last_harness: string | null;
	handoff: Handoff | null;
	created_at: string;
	updated_at: string;
}

export interface CodeVersion {
	remote: string | null;
	commit: string | null;
}

export interface KnownCodeVersion extends CodeVersion {
	remote: string;
	commit: string;
}

export interface Checkpoint {
	schema_version: 1;
	checkpoint_id: string;
	task_id: string;
	project_id: string;
	parent_id: string | null;
	code: CodeVersion;
	summary: string;
	document_object: string;
	session: SessionReference | null;
	device_id: string;
	created_at: string;
}

export type MaterialImportMode = "new_task" | "attach" | "archive";

export interface MaterialBinding {
	task_id: string | null;
	checkpoint_id: string | null;
	import_mode: MaterialImportMode;
	imported_at: string;
}

export interface ImportedMaterial {
	schema_version: 1;
	material_id: string;
	fingerprint: string;
	format: "jsonl" | "markdown" | "zip";
	source_harness: string | null;
	source_path: string;
	object_id: string;
	imported_at: string;
	bindings: MaterialBinding[];
}

export interface Registry {
	schema_version: 1;
	projects: string[];
	tasks: string[];
	devices: string[];
	materials: string[];
}

export interface Snapshot {
	projects: Map<string, Project>;
	tasks: Map<string, Task>;
	checkpoints: Map<string, Checkpoint>;
	devices: Map<string, Device>;
	materials: Map<string, ImportedMaterial>;
	errors: Map<string, string>;
}

export function emptySnapshot(): Snapshot {
	return {
		projects: new Map(),
		tasks: new Map(),
		checkpoints: new Map(),
		devices: new Map(),
		materials: new Map(),
		errors: new Map(),
	};
}

function record(value: unknown, kind: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${kind} must be a JSON object`);
	}
	return value as Record<string, unknown>;
}

function stringField(value: Record<string, unknown>, field: string, kind: string): string {
	const result = value[field];
	if (typeof result !== "string" || result.length === 0) throw new Error(`${kind}.${field} must be a string`);
	return result;
}

function nullableStringField(value: Record<string, unknown>, field: string, kind: string): string | null {
	const result = value[field];
	if (result === null) return null;
	if (typeof result !== "string" || result.length === 0) {
		throw new Error(`${kind}.${field} must be a string or null`);
	}
	return result;
}

function schemaVersion(value: Record<string, unknown>, kind: string): 1 {
	if (value.schema_version !== SCHEMA_VERSION) throw new Error(`Unsupported ${kind} schema version`);
	return SCHEMA_VERSION;
}

export function assertObjectId(value: string, prefix: string): void {
	if (!value.startsWith(prefix) || !/^[a-z]+_[A-Za-z0-9-]+$/.test(value)) {
		throw new Error(`Invalid object ID: ${value}`);
	}
}

export function parseProject(value: unknown): Project {
	const data = record(value, "project");
	const project = {
		schema_version: schemaVersion(data, "project"),
		project_id: stringField(data, "project_id", "project"),
		repository: nullableStringField(data, "repository", "project"),
		identity: nullableStringField(data, "identity", "project"),
		created_at: stringField(data, "created_at", "project"),
	};
	assertObjectId(project.project_id, "project_");
	return project;
}

export function parseDevice(value: unknown): Device {
	const data = record(value, "device");
	const device = {
		schema_version: schemaVersion(data, "device"),
		device_id: stringField(data, "device_id", "device"),
		alias: stringField(data, "alias", "device"),
		registered_at: stringField(data, "registered_at", "device"),
	};
	assertObjectId(device.device_id, "device_");
	return device;
}

export function parseHandoff(value: unknown): Handoff {
	const data = record(value, "handoff");
	const status = data.status;
	if (status !== "pending" && status !== "accepted") throw new Error("Invalid handoff status");
	const handoff: Handoff = {
		id: stringField(data, "id", "handoff"),
		from_device_id: stringField(data, "from_device_id", "handoff"),
		from: stringField(data, "from", "handoff"),
		to_device_id: nullableStringField(data, "to_device_id", "handoff"),
		to: nullableStringField(data, "to", "handoff"),
		checkpoint: stringField(data, "checkpoint", "handoff"),
		next_action: stringField(data, "next_action", "handoff"),
		status,
		created_at: stringField(data, "created_at", "handoff"),
		accepted_by: nullableStringField(data, "accepted_by", "handoff"),
		accepted_at: nullableStringField(data, "accepted_at", "handoff"),
	};
	assertObjectId(handoff.id, "handoff_");
	assertObjectId(handoff.from_device_id, "device_");
	if (handoff.to_device_id) assertObjectId(handoff.to_device_id, "device_");
	assertObjectId(handoff.checkpoint, "cp_");
	return handoff;
}

export function parseTask(value: unknown): Task {
	const data = record(value, "task");
	const status = data.status;
	if (status !== "paused" && status !== "handoff_ready" && status !== "accepted" && status !== "done") {
		throw new Error("Invalid task status");
	}
	if (typeof data.revision !== "number" || !Number.isSafeInteger(data.revision) || data.revision < 1) {
		throw new Error("task.revision must be a positive integer");
	}
	const handoff = data.handoff === null ? null : parseHandoff(data.handoff);
	const head = nullableStringField(data, "head_checkpoint", "task");
	const task: Task = {
		schema_version: schemaVersion(data, "task"),
		task_id: stringField(data, "task_id", "task"),
		project_id: stringField(data, "project_id", "task"),
		title: stringField(data, "title", "task"),
		status,
		revision: data.revision,
		head_checkpoint: head,
		last_harness: nullableStringField(data, "last_harness", "task"),
		handoff,
		created_at: stringField(data, "created_at", "task"),
		updated_at: stringField(data, "updated_at", "task"),
	};
	assertObjectId(task.task_id, "task_");
	assertObjectId(task.project_id, "project_");
	if (head) assertObjectId(head, "cp_");
	return task;
}

export function parseCheckpoint(value: unknown): Checkpoint {
	const data = record(value, "checkpoint");
	const code = record(data.code, "checkpoint.code");
	const sessionData = data.session;
	let session: SessionReference | null = null;
	if (sessionData !== null) {
		const sessionRecord = record(sessionData, "checkpoint.session");
		session = {
			harness: stringField(sessionRecord, "harness", "checkpoint.session"),
			session_id: stringField(sessionRecord, "session_id", "checkpoint.session"),
			device_id: stringField(sessionRecord, "device_id", "checkpoint.session"),
		};
		assertObjectId(session.device_id, "device_");
	}
	const parent = nullableStringField(data, "parent_id", "checkpoint");
	const checkpoint = {
		schema_version: schemaVersion(data, "checkpoint"),
		checkpoint_id: stringField(data, "checkpoint_id", "checkpoint"),
		task_id: stringField(data, "task_id", "checkpoint"),
		project_id: stringField(data, "project_id", "checkpoint"),
		parent_id: parent,
		code: {
			remote: nullableStringField(code, "remote", "checkpoint.code"),
			commit: nullableStringField(code, "commit", "checkpoint.code"),
		},
		summary: stringField(data, "summary", "checkpoint"),
		document_object: stringField(data, "document_object", "checkpoint"),
		session,
		device_id: stringField(data, "device_id", "checkpoint"),
		created_at: stringField(data, "created_at", "checkpoint"),
	};
	assertObjectId(checkpoint.checkpoint_id, "cp_");
	assertObjectId(checkpoint.task_id, "task_");
	assertObjectId(checkpoint.project_id, "project_");
	assertObjectId(checkpoint.device_id, "device_");
	if (parent) assertObjectId(parent, "cp_");
	if (!/^[0-9a-f]{64}$/.test(checkpoint.document_object)) throw new Error("Invalid document object ID");
	if ((checkpoint.code.remote === null) !== (checkpoint.code.commit === null)) {
		throw new Error("Checkpoint code remote and commit must both be known or unknown");
	}
	if (checkpoint.code.commit && !/^[0-9a-f]{40,64}$/.test(checkpoint.code.commit)) {
		throw new Error("Invalid code commit");
	}
	return checkpoint;
}

export function parseImportedMaterial(value: unknown): ImportedMaterial {
	const data = record(value, "material");
	const format = data.format;
	if (format !== "jsonl" && format !== "markdown" && format !== "zip") throw new Error("Invalid material format");
	if (!Array.isArray(data.bindings)) throw new Error("material.bindings must be an array");
	const bindings = data.bindings.map((value): MaterialBinding => {
		const binding = record(value, "material.binding");
		const mode = binding.import_mode;
		if (mode !== "new_task" && mode !== "attach" && mode !== "archive") {
			throw new Error("Invalid material import mode");
		}
		const taskId = nullableStringField(binding, "task_id", "material.binding");
		const checkpointId = nullableStringField(binding, "checkpoint_id", "material.binding");
		if ((mode === "archive") !== (taskId === null)) throw new Error("Material binding task does not match its mode");
		if ((mode === "new_task") !== (checkpointId !== null)) {
			throw new Error("Material binding checkpoint does not match its mode");
		}
		if (taskId) assertObjectId(taskId, "task_");
		if (checkpointId) assertObjectId(checkpointId, "cp_");
		return {
			task_id: taskId,
			checkpoint_id: checkpointId,
			import_mode: mode,
			imported_at: stringField(binding, "imported_at", "material.binding"),
		};
	});
	const material: ImportedMaterial = {
		schema_version: schemaVersion(data, "material"),
		material_id: stringField(data, "material_id", "material"),
		fingerprint: stringField(data, "fingerprint", "material"),
		format,
		source_harness: nullableStringField(data, "source_harness", "material"),
		source_path: stringField(data, "source_path", "material"),
		object_id: stringField(data, "object_id", "material"),
		imported_at: stringField(data, "imported_at", "material"),
		bindings,
	};
	assertObjectId(material.material_id, "material_");
	if (!/^[0-9a-f]{64}$/.test(material.fingerprint) || material.material_id !== `material_${material.fingerprint}`) {
		throw new Error("Invalid material fingerprint");
	}
	if (!/^[0-9a-f]{64}$/.test(material.object_id)) throw new Error("Invalid material object ID");
	return material;
}

export function parseRegistry(value: unknown): Registry {
	const data = record(value, "registry");
	const readIds = (field: string, prefix: string): string[] => {
		const ids = field === "materials" && data[field] === undefined ? [] : data[field];
		if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
			throw new Error(`registry.${field} must be a string array`);
		}
		const result = [...new Set(ids)];
		for (const id of result) assertObjectId(id, prefix);
		return result;
	};
	return {
		schema_version: schemaVersion(data, "registry"),
		projects: readIds("projects", "project_"),
		tasks: readIds("tasks", "task_"),
		devices: readIds("devices", "device_"),
		materials: readIds("materials", "material_"),
	};
}

export function emptyRegistry(): Registry {
	return { schema_version: SCHEMA_VERSION, projects: [], tasks: [], devices: [], materials: [] };
}
