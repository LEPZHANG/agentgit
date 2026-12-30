import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Cipher, objectId } from "./crypto.ts";
import { GitError, git, tryGit } from "./git.ts";
import {
	type Checkpoint,
	type Device,
	emptyRegistry,
	emptySnapshot,
	type ImportedMaterial,
	type Project,
	parseCheckpoint,
	parseDevice,
	parseImportedMaterial,
	parseProject,
	parseRegistry,
	parseTask,
	type Registry,
	type Snapshot,
	type Task,
} from "./model.ts";

interface StateData {
	registry: Registry;
	snapshot: Snapshot;
}

function json(value: unknown): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

export class StateTransaction {
	readonly snapshot: Snapshot;
	private readonly registry: Registry;
	private readonly cipher: Cipher;
	private readonly worktree: string;

	constructor(worktree: string, cipher: Cipher, data: StateData) {
		this.worktree = worktree;
		this.cipher = cipher;
		this.snapshot = data.snapshot;
		this.registry = data.registry;
	}

	putProject(project: Project): void {
		const path = `projects/${project.project_id}.json`;
		this.writeEncrypted(path, json(project));
		if (!this.registry.projects.includes(project.project_id)) this.registry.projects.push(project.project_id);
		this.snapshot.projects.set(project.project_id, project);
	}

	putDevice(device: Device): void {
		const path = `devices/${device.device_id}.json`;
		this.writeEncrypted(path, json(device));
		if (!this.registry.devices.includes(device.device_id)) this.registry.devices.push(device.device_id);
		this.snapshot.devices.set(device.device_id, device);
	}

	putTask(task: Task): void {
		const path = `tasks/${task.task_id}/task.json`;
		this.writeEncrypted(path, json(task));
		if (!this.registry.tasks.includes(task.task_id)) this.registry.tasks.push(task.task_id);
		this.snapshot.tasks.set(task.task_id, task);
	}

	putCheckpoint(checkpoint: Checkpoint): void {
		const path = `tasks/${checkpoint.task_id}/checkpoints/${checkpoint.checkpoint_id}`;
		this.writeEncrypted(path, json(checkpoint));
		this.snapshot.checkpoints.set(checkpoint.checkpoint_id, checkpoint);
	}

	putMaterial(material: ImportedMaterial): void {
		const path = `materials/${material.material_id}.json`;
		this.writeEncrypted(path, json(material));
		if (!this.registry.materials.includes(material.material_id)) this.registry.materials.push(material.material_id);
		this.snapshot.materials.set(material.material_id, material);
	}

	putObject(plaintext: string): string {
		const id = objectId(plaintext);
		const path = join(this.worktree, "objects", `${id}.enc`);
		if (!existsSync(path)) {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, this.cipher.encrypt(plaintext, `objects/${id}`), "utf8");
		}
		return id;
	}

	finish(message: string): string | null {
		writeFileSync(join(this.worktree, "registry.json"), json(this.registry), "utf8");
		git(this.worktree, ["add", "-A", "--", "registry.json"]);
		for (const directory of ["projects", "devices", "tasks", "materials", "objects"]) {
			if (existsSync(join(this.worktree, directory))) git(this.worktree, ["add", "-A", "--", directory]);
		}
		if (tryGit(this.worktree, ["diff", "--cached", "--quiet"]).ok) return null;
		git(this.worktree, ["commit", "-m", message]);
		return git(this.worktree, ["rev-parse", "HEAD"]);
	}

	private writeEncrypted(path: string, plaintext: string): void {
		const destination = join(this.worktree, `${path}.enc`);
		mkdirSync(dirname(destination), { recursive: true });
		writeFileSync(destination, this.cipher.encrypt(plaintext, path), "utf8");
	}
}

export class StateStore {
	readonly worktree: string;
	private readonly cipher: Cipher;
	private readonly publishRoot: string;

	constructor(worktree: string, publishRoot: string, cipher: Cipher) {
		this.worktree = worktree;
		this.publishRoot = publishRoot;
		this.cipher = cipher;
	}

	static clone(remote: string, worktree: string, publishRoot: string, cipher: Cipher): StateStore {
		if (existsSync(worktree)) throw new GitError(`State worktree already exists: ${worktree}`);
		mkdirSync(dirname(worktree), { recursive: true });
		git(dirname(worktree), ["clone", remote, worktree]);
		git(worktree, ["config", "user.name", "Agent Git"]);
		git(worktree, ["config", "user.email", "agit@localhost"]);
		if (tryGit(worktree, ["show-ref", "--verify", "refs/remotes/origin/main"]).ok) {
			if (tryGit(worktree, ["show-ref", "--verify", "refs/heads/main"]).ok) {
				git(worktree, ["switch", "main"]);
			} else {
				git(worktree, ["switch", "--track", "-c", "main", "origin/main"]);
			}
		} else {
			git(worktree, ["symbolic-ref", "HEAD", "refs/heads/main"]);
		}
		return new StateStore(worktree, publishRoot, cipher);
	}

	fetchRemote(): void {
		const result = tryGit(this.worktree, ["fetch", "origin", "main"]);
		if (
			!result.ok &&
			!result.stderr.includes("couldn't find remote ref main") &&
			!result.stderr.includes("no such ref")
		) {
			throw new GitError(`git fetch origin main failed: ${result.stderr}`);
		}
	}

	localSnapshot(): Snapshot {
		return this.readData(this.worktree, "HEAD").snapshot;
	}

	remoteSnapshot(): Snapshot {
		return this.readData(this.worktree, "origin/main").snapshot;
	}

	readObject(id: string, ref = "HEAD"): string {
		if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Invalid object ID");
		const encrypted = git(this.worktree, ["show", `${ref}:objects/${id}.enc`]);
		const plaintext = this.cipher.decrypt(encrypted, `objects/${id}`);
		if (objectId(plaintext) !== id) throw new Error(`Object hash mismatch: ${id}`);
		return plaintext;
	}

	transactLocal<T>(message: string, mutate: (transaction: StateTransaction) => T): T {
		this.syncRemote();
		const transaction = this.transactionAt(this.worktree);
		const result = mutate(transaction);
		transaction.finish(message);
		return result;
	}

	transactLocalAtomic<T>(message: string, mutate: (transaction: StateTransaction) => T): T {
		this.syncRemote();
		const temporary = join(this.publishRoot, `local-${process.pid}-${randomUUID()}`);
		let added = false;
		try {
			git(this.worktree, ["worktree", "add", "--detach", temporary, "HEAD"]);
			added = true;
			const transaction = this.transactionAt(temporary);
			const result = mutate(transaction);
			const commit = transaction.finish(message);
			if (commit) git(this.worktree, ["merge", "--ff-only", commit]);
			return result;
		} finally {
			if (added) git(this.worktree, ["worktree", "remove", "--force", temporary]);
			rmSync(temporary, { recursive: true, force: true });
		}
	}

	push(): void {
		this.syncRemote();
		git(this.worktree, ["push", "origin", "HEAD:refs/heads/main"]);
	}

	transactAndPublish<T>(message: string, mutate: (transaction: StateTransaction) => T): T {
		this.syncRemote();
		const temporary = join(this.publishRoot, `publish-${process.pid}-${randomUUID()}`);
		let added = false;
		try {
			git(this.worktree, ["worktree", "add", "--detach", temporary, "HEAD"]);
			added = true;
			const transaction = this.transactionAt(temporary);
			const result = mutate(transaction);
			const commit = transaction.finish(message);
			if (commit) {
				git(temporary, ["push", "origin", "HEAD:refs/heads/main"]);
				git(this.worktree, ["merge", "--ff-only", commit]);
			}
			return result;
		} finally {
			if (added) git(this.worktree, ["worktree", "remove", "--force", temporary]);
			rmSync(temporary, { recursive: true, force: true });
		}
	}

	private transactionAt(worktree: string): StateTransaction {
		const data = this.readData(worktree, "HEAD");
		if (data.snapshot.errors.size > 0) {
			const [id, message] = [...data.snapshot.errors.entries()][0];
			throw new Error(`Cannot update Agent Git state while ${id} is unreadable: ${message}`);
		}
		return new StateTransaction(worktree, this.cipher, data);
	}

	private syncRemote(): void {
		this.fetchRemote();
		if (!tryGit(this.worktree, ["show-ref", "--verify", "refs/remotes/origin/main"]).ok) return;
		if (!tryGit(this.worktree, ["show-ref", "--verify", "refs/heads/main"]).ok) return;
		const local = git(this.worktree, ["rev-parse", "HEAD"]);
		const remote = git(this.worktree, ["rev-parse", "origin/main"]);
		if (local === remote) return;
		if (tryGit(this.worktree, ["merge-base", "--is-ancestor", remote, local]).ok) return;
		if (tryGit(this.worktree, ["merge-base", "--is-ancestor", local, remote]).ok) {
			git(this.worktree, ["merge", "--ff-only", "origin/main"]);
			return;
		}
		throw new GitError("Local and remote Agent Git histories have diverged; both were preserved for review");
	}

	private readData(worktree: string, ref: string): StateData {
		const registryResult = tryGit(worktree, ["show", `${ref}:registry.json`]);
		const registry = registryResult.ok ? parseRegistry(JSON.parse(registryResult.stdout)) : emptyRegistry();
		const snapshot = emptySnapshot();
		for (const id of registry.projects) {
			this.readEncrypted(worktree, ref, `projects/${id}.json`, id, snapshot, (value) => {
				const project = parseProject(value);
				if (project.project_id !== id) throw new Error("Project ID does not match its path");
				snapshot.projects.set(id, project);
			});
		}
		for (const id of registry.devices) {
			this.readEncrypted(worktree, ref, `devices/${id}.json`, id, snapshot, (value) => {
				const device = parseDevice(value);
				if (device.device_id !== id) throw new Error("Device ID does not match its path");
				snapshot.devices.set(id, device);
			});
		}
		for (const taskId of registry.tasks) {
			this.readEncrypted(worktree, ref, `tasks/${taskId}/task.json`, taskId, snapshot, (value) => {
				const task = parseTask(value);
				if (task.task_id !== taskId) throw new Error("Task ID does not match its path");
				snapshot.tasks.set(taskId, task);
			});
			const listing = tryGit(worktree, ["ls-tree", "-r", "--name-only", ref, "--", `tasks/${taskId}/checkpoints`]);
			if (!listing.ok) continue;
			for (const file of listing.stdout.split("\n").filter((path) => path.endsWith(".enc"))) {
				const checkpointId = file.slice(file.lastIndexOf("/") + 1, -4);
				this.readEncrypted(worktree, ref, file.slice(0, -4), taskId, snapshot, (value) => {
					const checkpoint = parseCheckpoint(value);
					if (checkpoint.checkpoint_id !== checkpointId || checkpoint.task_id !== taskId) {
						throw new Error("Checkpoint identity does not match its path");
					}
					snapshot.checkpoints.set(checkpointId, checkpoint);
				});
			}
		}
		for (const materialId of registry.materials) {
			this.readEncrypted(worktree, ref, `materials/${materialId}.json`, materialId, snapshot, (value) => {
				const material = parseImportedMaterial(value);
				if (material.material_id !== materialId) throw new Error("Material ID does not match its path");
				snapshot.materials.set(materialId, material);
			});
		}
		return { registry, snapshot };
	}

	private readEncrypted(
		worktree: string,
		ref: string,
		path: string,
		errorId: string,
		snapshot: Snapshot,
		consume: (value: unknown) => void,
	): void {
		try {
			const encrypted = git(worktree, ["show", `${ref}:${path}.enc`]);
			consume(JSON.parse(this.cipher.decrypt(encrypted, path)));
		} catch (error) {
			snapshot.errors.set(errorId, error instanceof Error ? error.message : String(error));
		}
	}
}
