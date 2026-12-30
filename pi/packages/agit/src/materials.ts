import { createHash } from "node:crypto";
import {
	closeSync,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { readZipArchive, type ZipEntry } from "./zip.ts";

export type HistoricalMaterialFormat = "jsonl" | "markdown" | "zip";

export interface HistoricalMaterialSource {
	path: string;
	format: HistoricalMaterialFormat;
	modified_at: string;
}

export interface HistoricalCandidate {
	candidate_id: string;
	suggested_title: string;
	status: "needs_confirmation";
	code_version: null;
	modified_at: string;
	sources: HistoricalMaterialSource[];
}

export interface HistoricalDiscoveryResult {
	root: string;
	candidates: HistoricalCandidate[];
}

interface ScannedMaterial {
	fingerprint: string;
	suggestedTitle: string;
	source: HistoricalMaterialSource;
}

const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);

function materialFormat(path: string): HistoricalMaterialFormat | null {
	switch (extname(path).toLowerCase()) {
		case ".jsonl":
			return "jsonl";
		case ".md":
			return "markdown";
		case ".zip":
			return "zip";
		default:
			return null;
	}
}

function suggestedTitle(path: string, format: HistoricalMaterialFormat, prefix: string): string {
	let title = basename(path, extname(path));
	if (format === "markdown") {
		const heading = /^#\s+(.+?)\s*#*\s*$/m.exec(prefix);
		if (heading?.[1]) title = heading[1];
	}
	return [...title].slice(0, 120).join("");
}

function scanFile(path: string, format: HistoricalMaterialFormat): ScannedMaterial {
	const descriptor = openSync(path, "r");
	try {
		const stats = fstatSync(descriptor);
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(64 * 1024);
		let prefix = "";
		let position = 0;
		while (true) {
			const bytesRead = readSync(descriptor, buffer, 0, buffer.length, position);
			if (bytesRead === 0) break;
			if (position === 0) prefix = buffer.subarray(0, bytesRead).toString("utf8");
			hash.update(buffer.subarray(0, bytesRead));
			position += bytesRead;
		}
		return {
			fingerprint: hash.digest("hex"),
			suggestedTitle: suggestedTitle(path, format, prefix),
			source: { path, format, modified_at: stats.mtime.toISOString() },
		};
	} finally {
		closeSync(descriptor);
	}
}

function scanDirectory(directory: string, materials: ScannedMaterial[]): void {
	const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
		left.name.localeCompare(right.name),
	);
	for (const entry of entries) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			if (!SKIPPED_DIRECTORIES.has(entry.name)) scanDirectory(path, materials);
			continue;
		}
		if (!entry.isFile()) continue;
		const format = materialFormat(path);
		if (format) materials.push(scanFile(path, format));
	}
}

export function discoverHistoricalMaterials(directory: string): HistoricalDiscoveryResult {
	const root = realpathSync(resolve(directory));
	if (!statSync(root).isDirectory()) throw new Error(`Historical material path is not a directory: ${root}`);
	const materials: ScannedMaterial[] = [];
	scanDirectory(root, materials);
	const grouped = new Map<string, ScannedMaterial[]>();
	for (const material of materials) {
		const matches = grouped.get(material.fingerprint) ?? [];
		matches.push(material);
		grouped.set(material.fingerprint, matches);
	}
	const candidates = [...grouped.entries()].map(([fingerprint, matches]) => {
		const sources = matches
			.map((material) => material.source)
			.sort((left, right) => left.path.localeCompare(right.path));
		return {
			candidate_id: `material_${fingerprint}`,
			suggested_title: matches[0].suggestedTitle,
			status: "needs_confirmation" as const,
			code_version: null,
			modified_at:
				sources
					.map((source) => source.modified_at)
					.sort()
					.at(-1) ?? "",
			sources,
		};
	});
	candidates.sort(
		(left, right) =>
			left.suggested_title.localeCompare(right.suggested_title) ||
			left.candidate_id.localeCompare(right.candidate_id),
	);
	return { root, candidates };
}

export const MAX_HISTORICAL_MATERIAL_BYTES = 16 * 1024 * 1024;

export interface ZipEntryInspection {
	name: string;
	format: HistoricalMaterialFormat | null;
	compressed_size: number;
	uncompressed_size: number;
}

export interface HistoricalInspection {
	source_path: string;
	format: HistoricalMaterialFormat;
	material_kind: "pi_session" | "agentao_replay" | "messages" | "records" | "markdown" | "zip_archive";
	suggested_title: string;
	status: "needs_confirmation";
	fingerprint: string;
	harness: "pi" | "agentao" | null;
	size_bytes: number;
	record_count: number | null;
	user_messages: number | null;
	assistant_messages: number | null;
	tool_calls: number | null;
	created_at: string | null;
	modified_at: string;
	project_path: string | null;
	branch: null;
	code_version: { remote: null; commit: null };
	zip_entries: ZipEntryInspection[] | null;
	content?: string;
}

export interface ReadHistoricalMaterialResult {
	inspection: HistoricalInspection;
	bytes: Buffer;
}

interface MaterialAnalysis {
	kind: HistoricalInspection["material_kind"];
	harness: HistoricalInspection["harness"];
	recordCount: number | null;
	userMessages: number | null;
	assistantMessages: number | null;
	toolCalls: number | null;
	createdAt: string | null;
	projectPath: string | null;
}

function unknownAnalysis(kind: MaterialAnalysis["kind"]): MaterialAnalysis {
	return {
		kind,
		harness: null,
		recordCount: null,
		userMessages: null,
		assistantMessages: null,
		toolCalls: null,
		createdAt: null,
		projectPath: null,
	};
}

function decodeText(content: Buffer, source: string): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(content).replace(/^\uFEFF/, "");
	} catch {
		throw new Error(`Historical material is not valid UTF-8: ${source}`);
	}
}

function jsonRecord(value: unknown, source: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`JSONL records must be objects: ${source}`);
	}
	return value as Record<string, unknown>;
}

function stringValue(value: unknown): string | null {
	return typeof value === "string" && value ? value : null;
}

function analyzeJsonl(text: string, source: string): MaterialAnalysis {
	const records: Record<string, unknown>[] = [];
	const lines = text.split(/\r?\n/);
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (!line.trim()) continue;
		try {
			records.push(jsonRecord(JSON.parse(line), source));
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("JSONL records")) throw error;
			throw new Error(`Invalid JSONL record at ${source}:${index + 1}`);
		}
	}
	const analysis = unknownAnalysis("records");
	analysis.recordCount = records.length;
	const first = records[0];
	if (
		first?.type === "session" &&
		typeof first.id === "string" &&
		typeof first.timestamp === "string" &&
		typeof first.cwd === "string"
	) {
		analysis.kind = "pi_session";
		analysis.harness = "pi";
		analysis.createdAt = first.timestamp;
		analysis.projectPath = first.cwd;
		analysis.userMessages = 0;
		analysis.assistantMessages = 0;
		analysis.toolCalls = 0;
	}
	const firstPayload = first?.payload;
	const headerPayload =
		typeof firstPayload === "object" && firstPayload !== null && !Array.isArray(firstPayload)
			? (firstPayload as Record<string, unknown>)
			: null;
	if (
		first?.kind === "replay_header" &&
		headerPayload &&
		typeof headerPayload.schema_version === "string" &&
		typeof headerPayload.session_id === "string"
	) {
		analysis.kind = "agentao_replay";
		analysis.harness = "agentao";
		analysis.createdAt = stringValue(headerPayload.created_at);
		analysis.userMessages = 0;
		analysis.toolCalls = 0;
	}
	for (const record of records) {
		const message = record.message;
		const messageRecord =
			typeof message === "object" && message !== null && !Array.isArray(message)
				? (message as Record<string, unknown>)
				: null;
		const role = record.type === "message" && messageRecord ? messageRecord.role : record.role;
		if (role === "user") analysis.userMessages = (analysis.userMessages ?? 0) + 1;
		if (role === "assistant") analysis.assistantMessages = (analysis.assistantMessages ?? 0) + 1;
		if (analysis.kind === "records" && (role === "user" || role === "assistant")) analysis.kind = "messages";
		if (analysis.harness === "pi" && role === "assistant" && messageRecord) {
			const calls = messageRecord.toolCalls;
			if (Array.isArray(calls)) analysis.toolCalls = (analysis.toolCalls ?? 0) + calls.length;
		}
		if (analysis.harness === "agentao") {
			if (record.kind === "user_message") analysis.userMessages = (analysis.userMessages ?? 0) + 1;
			if (record.kind === "tool_started") analysis.toolCalls = (analysis.toolCalls ?? 0) + 1;
		}
	}
	return analysis;
}

function analyzeEntry(entry: ZipEntry): MaterialAnalysis | null {
	if (!entry.content) return null;
	const format = materialFormat(entry.name);
	if (format === "jsonl") return analyzeJsonl(decodeText(entry.content, entry.name), entry.name);
	if (format === "markdown") return unknownAnalysis("markdown");
	return null;
}

function sumCounts(values: Array<number | null>): number | null {
	const known = values.filter((value) => value !== null);
	return known.length ? known.reduce((total, value) => total + value, 0) : null;
}

function analyzeZip(entries: ZipEntry[]): { analysis: MaterialAnalysis; texts: Array<{ name: string; text: string }> } {
	const analyses: MaterialAnalysis[] = [];
	const texts: Array<{ name: string; text: string }> = [];
	for (const entry of entries) {
		const analysis = analyzeEntry(entry);
		if (analysis) analyses.push(analysis);
		if (entry.content && materialFormat(entry.name)) {
			texts.push({ name: entry.name, text: decodeText(entry.content, entry.name) });
		}
	}
	const harnesses = new Set(analyses.map((analysis) => analysis.harness).filter((value) => value !== null));
	const projectPaths = new Set(analyses.map((analysis) => analysis.projectPath).filter((value) => value !== null));
	const createdAt =
		analyses
			.map((analysis) => analysis.createdAt)
			.filter((value) => value !== null)
			.sort()[0] ?? null;
	return {
		analysis: {
			kind: "zip_archive",
			harness: harnesses.size === 1 ? ([...harnesses][0] ?? null) : null,
			recordCount: sumCounts(analyses.map((analysis) => analysis.recordCount)),
			userMessages: sumCounts(analyses.map((analysis) => analysis.userMessages)),
			assistantMessages: sumCounts(analyses.map((analysis) => analysis.assistantMessages)),
			toolCalls: sumCounts(analyses.map((analysis) => analysis.toolCalls)),
			createdAt,
			projectPath: projectPaths.size === 1 ? ([...projectPaths][0] ?? null) : null,
		},
		texts,
	};
}

export function readHistoricalMaterial(input: string, includeContent = false): ReadHistoricalMaterialResult {
	const suppliedPath = resolve(input);
	const suppliedStats = lstatSync(suppliedPath);
	if (suppliedStats.isSymbolicLink())
		throw new Error(`Historical material symbolic links are not supported: ${input}`);
	if (!suppliedStats.isFile()) throw new Error(`Historical material path is not a file: ${input}`);
	const sourcePath = realpathSync(suppliedPath);
	const bytes = readFileSync(sourcePath);
	if (bytes.length > MAX_HISTORICAL_MATERIAL_BYTES) {
		throw new Error(`Historical material exceeds the ${MAX_HISTORICAL_MATERIAL_BYTES}-byte safety limit`);
	}
	const extension = extname(sourcePath).toLowerCase();
	const zipMagic = bytes.length >= 4 && (bytes.readUInt32LE(0) === 0x04034b50 || bytes.readUInt32LE(0) === 0x06054b50);
	let format: HistoricalMaterialFormat;
	let analysis: MaterialAnalysis;
	let zipEntries: ZipEntryInspection[] | null = null;
	let texts: Array<{ name: string; text: string }> = [];
	if (zipMagic || extension === ".zip") {
		format = "zip";
		const entries = readZipArchive(bytes);
		const result = analyzeZip(entries);
		analysis = result.analysis;
		texts = result.texts;
		zipEntries = entries.map((entry) => ({
			name: entry.name,
			format: materialFormat(entry.name),
			compressed_size: entry.compressed_size,
			uncompressed_size: entry.uncompressed_size,
		}));
	} else if (extension === ".jsonl") {
		format = "jsonl";
		const text = decodeText(bytes, sourcePath);
		analysis = analyzeJsonl(text, sourcePath);
		texts = [{ name: basename(sourcePath), text }];
	} else if (extension === ".md") {
		format = "markdown";
		analysis = unknownAnalysis("markdown");
		texts = [{ name: basename(sourcePath), text: decodeText(bytes, sourcePath) }];
	} else {
		throw new Error(`Unsupported historical material format: ${sourcePath}`);
	}
	const inspection: HistoricalInspection = {
		source_path: sourcePath,
		format,
		material_kind: analysis.kind,
		suggested_title: suggestedTitle(sourcePath, format, texts[0]?.text ?? ""),
		status: "needs_confirmation",
		fingerprint: createHash("sha256").update(bytes).digest("hex"),
		harness: analysis.harness,
		size_bytes: bytes.length,
		record_count: analysis.recordCount,
		user_messages: analysis.userMessages,
		assistant_messages: analysis.assistantMessages,
		tool_calls: analysis.toolCalls,
		created_at: analysis.createdAt,
		modified_at: statSync(sourcePath).mtime.toISOString(),
		project_path: analysis.projectPath,
		branch: null,
		code_version: { remote: null, commit: null },
		zip_entries: zipEntries,
	};
	if (includeContent) {
		inspection.content = texts
			.map(({ name, text }) => (texts.length === 1 ? text : `--- ${name} ---\n${text}`))
			.join("\n");
	}
	return { inspection, bytes };
}

export function inspectHistoricalMaterial(path: string, includeContent = false): HistoricalInspection {
	return readHistoricalMaterial(path, includeContent).inspection;
}
