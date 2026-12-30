import { DatabaseSync } from "node:sqlite";
import {
	emptySnapshot,
	parseCheckpoint,
	parseDevice,
	parseImportedMaterial,
	parseProject,
	parseTask,
	type SessionReference,
	type Snapshot,
} from "./model.ts";

export type SnapshotKind = "local" | "remote";

export interface ProjectMapping {
	project_id: string;
	cwd: string;
	repository: string;
	current_task_id: string | null;
}

export interface NotificationState {
	key: string;
	device_id: string;
	handoff_id: string | null;
	checkpoint_id: string | null;
	last_notified_at: string | null;
	snoozed_until: string | null;
}

export class Cache {
	private readonly database: DatabaseSync;

	constructor(path: string) {
		this.database = new DatabaseSync(path, { timeout: 5000 });
		this.database.exec("PRAGMA journal_mode = WAL;");
		this.database.exec(`
			CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS projects (
				kind TEXT NOT NULL, project_id TEXT NOT NULL, json TEXT NOT NULL,
				PRIMARY KEY (kind, project_id)
			);
			CREATE TABLE IF NOT EXISTS devices (
				kind TEXT NOT NULL, device_id TEXT NOT NULL, json TEXT NOT NULL,
				PRIMARY KEY (kind, device_id)
			);
			CREATE TABLE IF NOT EXISTS tasks (
				kind TEXT NOT NULL, task_id TEXT NOT NULL, json TEXT NOT NULL,
				PRIMARY KEY (kind, task_id)
			);
			CREATE TABLE IF NOT EXISTS checkpoints (
				kind TEXT NOT NULL, checkpoint_id TEXT NOT NULL, json TEXT NOT NULL,
				PRIMARY KEY (kind, checkpoint_id)
			);
			CREATE TABLE IF NOT EXISTS snapshot_errors (
				kind TEXT NOT NULL, object_id TEXT NOT NULL, error TEXT NOT NULL,
				PRIMARY KEY (kind, object_id)
			);
			CREATE TABLE IF NOT EXISTS materials (
				kind TEXT NOT NULL, material_id TEXT NOT NULL, json TEXT NOT NULL,
				PRIMARY KEY (kind, material_id)
			);
			CREATE TABLE IF NOT EXISTS project_mappings (
				project_id TEXT PRIMARY KEY, cwd TEXT NOT NULL, repository TEXT NOT NULL,
				current_task_id TEXT
			);
			CREATE TABLE IF NOT EXISTS session_links (
				harness TEXT NOT NULL, session_id TEXT NOT NULL, task_id TEXT NOT NULL,
				checkpoint_id TEXT NOT NULL, device_id TEXT NOT NULL, created_at TEXT NOT NULL,
				PRIMARY KEY (harness, session_id)
			);
			CREATE TABLE IF NOT EXISTS launch_dismissals (
				handoff_id TEXT PRIMARY KEY, dismissed_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS notification_states (
				key TEXT PRIMARY KEY, device_id TEXT NOT NULL, handoff_id TEXT, checkpoint_id TEXT,
				last_notified_at TEXT, snoozed_until TEXT
			);
		`);
	}

	close(): void {
		this.database.close();
	}

	getMeta(key: string): string | null {
		const row = this.database.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
			| { value: string }
			| undefined;
		return row?.value ?? null;
	}

	setMeta(key: string, value: string): void {
		this.database.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
	}

	saveSnapshot(kind: SnapshotKind, snapshot: Snapshot): void {
		this.database.exec("BEGIN IMMEDIATE");
		try {
			for (const table of ["projects", "devices", "tasks", "checkpoints", "materials", "snapshot_errors"]) {
				this.database.prepare(`DELETE FROM ${table} WHERE kind = ?`).run(kind);
			}
			const project = this.database.prepare("INSERT INTO projects (kind, project_id, json) VALUES (?, ?, ?)");
			const device = this.database.prepare("INSERT INTO devices (kind, device_id, json) VALUES (?, ?, ?)");
			const task = this.database.prepare("INSERT INTO tasks (kind, task_id, json) VALUES (?, ?, ?)");
			const checkpoint = this.database.prepare(
				"INSERT INTO checkpoints (kind, checkpoint_id, json) VALUES (?, ?, ?)",
			);
			const error = this.database.prepare("INSERT INTO snapshot_errors (kind, object_id, error) VALUES (?, ?, ?)");
			const material = this.database.prepare("INSERT INTO materials (kind, material_id, json) VALUES (?, ?, ?)");
			for (const value of snapshot.projects.values()) project.run(kind, value.project_id, JSON.stringify(value));
			for (const value of snapshot.devices.values()) device.run(kind, value.device_id, JSON.stringify(value));
			for (const value of snapshot.tasks.values()) task.run(kind, value.task_id, JSON.stringify(value));
			for (const value of snapshot.checkpoints.values())
				checkpoint.run(kind, value.checkpoint_id, JSON.stringify(value));
			for (const value of snapshot.materials.values()) material.run(kind, value.material_id, JSON.stringify(value));
			for (const [id, message] of snapshot.errors) error.run(kind, id, message);
			this.database.exec("COMMIT");
		} catch (error) {
			this.database.exec("ROLLBACK");
			throw error;
		}
	}

	loadSnapshot(kind: SnapshotKind): Snapshot | null {
		const present = this.database.prepare("SELECT 1 AS present FROM tasks WHERE kind = ? LIMIT 1").get(kind);
		const initialized = this.getMeta(`${kind}_snapshot_initialized`) === "1";
		if (!present && !initialized) return null;
		const snapshot = emptySnapshot();
		for (const row of this.database.prepare("SELECT json FROM projects WHERE kind = ?").all(kind)) {
			const value = parseProject(JSON.parse((row as { json: string }).json));
			snapshot.projects.set(value.project_id, value);
		}
		for (const row of this.database.prepare("SELECT json FROM devices WHERE kind = ?").all(kind)) {
			const value = parseDevice(JSON.parse((row as { json: string }).json));
			snapshot.devices.set(value.device_id, value);
		}
		for (const row of this.database.prepare("SELECT json FROM tasks WHERE kind = ?").all(kind)) {
			const value = parseTask(JSON.parse((row as { json: string }).json));
			snapshot.tasks.set(value.task_id, value);
		}
		for (const row of this.database.prepare("SELECT json FROM checkpoints WHERE kind = ?").all(kind)) {
			const value = parseCheckpoint(JSON.parse((row as { json: string }).json));
			snapshot.checkpoints.set(value.checkpoint_id, value);
		}
		for (const row of this.database.prepare("SELECT json FROM materials WHERE kind = ?").all(kind)) {
			const value = parseImportedMaterial(JSON.parse((row as { json: string }).json));
			snapshot.materials.set(value.material_id, value);
		}
		for (const row of this.database
			.prepare("SELECT object_id, error FROM snapshot_errors WHERE kind = ?")
			.all(kind)) {
			const data = row as { object_id: string; error: string };
			snapshot.errors.set(data.object_id, data.error);
		}
		return snapshot;
	}

	markSnapshotInitialized(kind: SnapshotKind): void {
		this.setMeta(`${kind}_snapshot_initialized`, "1");
	}

	upsertProjectMapping(mapping: ProjectMapping): void {
		this.database
			.prepare(
				"INSERT OR REPLACE INTO project_mappings (project_id, cwd, repository, current_task_id) VALUES (?, ?, ?, ?)",
			)
			.run(mapping.project_id, mapping.cwd, mapping.repository, mapping.current_task_id);
	}

	getProjectMapping(projectId: string): ProjectMapping | null {
		const row = this.database
			.prepare("SELECT project_id, cwd, repository, current_task_id FROM project_mappings WHERE project_id = ?")
			.get(projectId) as ProjectMapping | undefined;
		return row ?? null;
	}

	findProjectMappingByCwd(cwd: string): ProjectMapping | null {
		const row = this.database
			.prepare("SELECT project_id, cwd, repository, current_task_id FROM project_mappings WHERE cwd = ?")
			.get(cwd) as ProjectMapping | undefined;
		return row ?? null;
	}

	setCurrentTask(projectId: string, taskId: string): void {
		this.database
			.prepare("UPDATE project_mappings SET current_task_id = ? WHERE project_id = ?")
			.run(taskId, projectId);
	}

	addSessionLink(taskId: string, checkpointId: string, session: SessionReference, createdAt: string): void {
		this.database
			.prepare(
				"INSERT OR REPLACE INTO session_links (harness, session_id, task_id, checkpoint_id, device_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(session.harness, session.session_id, taskId, checkpointId, session.device_id, createdAt);
	}

	dismissHandoff(handoffId: string, dismissedAt: string): void {
		this.database
			.prepare("INSERT OR REPLACE INTO launch_dismissals (handoff_id, dismissed_at) VALUES (?, ?)")
			.run(handoffId, dismissedAt);
	}

	isHandoffDismissed(handoffId: string): boolean {
		return this.database.prepare("SELECT 1 FROM launch_dismissals WHERE handoff_id = ?").get(handoffId) !== undefined;
	}

	getNotificationState(key: string): NotificationState | null {
		const row = this.database
			.prepare(
				"SELECT key, device_id, handoff_id, checkpoint_id, last_notified_at, snoozed_until FROM notification_states WHERE key = ?",
			)
			.get(key) as NotificationState | undefined;
		return row ?? null;
	}

	saveNotificationState(state: NotificationState): void {
		this.database
			.prepare(
				"INSERT OR REPLACE INTO notification_states (key, device_id, handoff_id, checkpoint_id, last_notified_at, snoozed_until) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(
				state.key,
				state.device_id,
				state.handoff_id,
				state.checkpoint_id,
				state.last_notified_at,
				state.snoozed_until,
			);
	}

	pruneNotificationStates(activeKeys: string[]): void {
		if (activeKeys.length === 0) {
			this.database.exec("DELETE FROM notification_states");
			return;
		}
		const placeholders = activeKeys.map(() => "?").join(", ");
		this.database.prepare(`DELETE FROM notification_states WHERE key NOT IN (${placeholders})`).run(...activeKeys);
	}
}
