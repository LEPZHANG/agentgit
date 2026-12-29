import { inflateRawSync } from "node:zlib";

export interface ZipEntry {
	name: string;
	compressed_size: number;
	uncompressed_size: number;
	content: Buffer | null;
}

export const MAX_ZIP_ENTRIES = 128;
export const MAX_ZIP_ENTRY_BYTES = 8 * 1024 * 1024;
export const MAX_ZIP_TOTAL_BYTES = 16 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
	let crc = value;
	for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
	return crc >>> 0;
});

function crc32(content: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of content) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

function endOfCentralDirectory(archive: Buffer): number {
	if (archive.length < 22) throw new Error("Invalid ZIP: file is too small");
	const firstPossible = Math.max(0, archive.length - 22 - 65535);
	for (let offset = archive.length - 22; offset >= firstPossible; offset -= 1) {
		if (archive.readUInt32LE(offset) !== EOCD_SIGNATURE) continue;
		if (offset + 22 + archive.readUInt16LE(offset + 20) === archive.length) return offset;
	}
	throw new Error("Invalid ZIP: end of central directory is missing or damaged");
}

function safeEntryName(name: string): string {
	if (!name || name.includes("\0")) throw new Error("Unsafe ZIP entry name");
	const normalized = name.replace(/\\/g, "/");
	if (
		normalized.startsWith("/") ||
		/^[A-Za-z]:/.test(normalized) ||
		normalized.split("/").some((segment) => segment === "..")
	) {
		throw new Error(`Unsafe ZIP entry path: ${name}`);
	}
	return normalized;
}

function entryContent(archive: Buffer, name: string, localOffset: number, compressedSize: number): Buffer {
	if (localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
		throw new Error(`Invalid ZIP local header: ${name}`);
	}
	const nameLength = archive.readUInt16LE(localOffset + 26);
	const extraLength = archive.readUInt16LE(localOffset + 28);
	const contentOffset = localOffset + 30 + nameLength + extraLength;
	if (contentOffset + compressedSize > archive.length) throw new Error(`Truncated ZIP entry: ${name}`);
	if (archive.subarray(localOffset + 30, localOffset + 30 + nameLength).toString("utf8") !== name) {
		throw new Error(`ZIP local and central entry names differ: ${name}`);
	}
	return archive.subarray(contentOffset, contentOffset + compressedSize);
}

function decompress(name: string, compression: number, compressed: Buffer, uncompressedSize: number): Buffer {
	let content: Buffer;
	try {
		if (compression === 0) content = compressed;
		else if (compression === 8) {
			content = inflateRawSync(compressed, { maxOutputLength: uncompressedSize + 1 });
		} else throw new Error(`Unsupported ZIP compression method ${compression}: ${name}`);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("Unsupported ZIP")) throw error;
		throw new Error(`Cannot decompress ZIP entry ${name}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (content.length !== uncompressedSize) throw new Error(`ZIP entry size mismatch: ${name}`);
	return content;
}

export function readZipArchive(archive: Buffer): ZipEntry[] {
	const eocd = endOfCentralDirectory(archive);
	if (
		archive.readUInt16LE(eocd + 4) !== 0 ||
		archive.readUInt16LE(eocd + 6) !== 0 ||
		archive.readUInt16LE(eocd + 8) !== archive.readUInt16LE(eocd + 10)
	) {
		throw new Error("Multi-disk ZIP archives are not supported");
	}
	const count = archive.readUInt16LE(eocd + 10);
	const centralSize = archive.readUInt32LE(eocd + 12);
	const centralOffset = archive.readUInt32LE(eocd + 16);
	if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
		throw new Error("ZIP64 archives are not supported");
	}
	if (count > MAX_ZIP_ENTRIES) throw new Error(`ZIP contains more than ${MAX_ZIP_ENTRIES} entries`);
	if (centralOffset + centralSize !== eocd) throw new Error("Invalid ZIP central directory bounds");
	const entries: ZipEntry[] = [];
	const names = new Set<string>();
	let offset = centralOffset;
	let totalSize = 0;
	for (let index = 0; index < count; index += 1) {
		if (offset + 46 > eocd || archive.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
			throw new Error("Invalid ZIP central directory entry");
		}
		const flags = archive.readUInt16LE(offset + 8);
		if (flags & 1) throw new Error("Encrypted ZIP entries are not supported");
		const compression = archive.readUInt16LE(offset + 10);
		const expectedCrc = archive.readUInt32LE(offset + 16);
		const compressedSize = archive.readUInt32LE(offset + 20);
		const uncompressedSize = archive.readUInt32LE(offset + 24);
		const nameLength = archive.readUInt16LE(offset + 28);
		const extraLength = archive.readUInt16LE(offset + 30);
		const commentLength = archive.readUInt16LE(offset + 32);
		const externalAttributes = archive.readUInt32LE(offset + 38);
		const localOffset = archive.readUInt32LE(offset + 42);
		if (offset + 46 + nameLength + extraLength + commentLength > eocd) {
			throw new Error("Invalid ZIP central directory entry length");
		}
		if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
			throw new Error("ZIP64 entries are not supported");
		}
		const name = safeEntryName(archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8"));
		if (names.has(name)) throw new Error(`Duplicate ZIP entry path: ${name}`);
		names.add(name);
		if (((externalAttributes >>> 16) & 0o170000) === 0o120000) {
			throw new Error(`ZIP symbolic links are not supported: ${name}`);
		}
		if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) throw new Error(`ZIP entry is too large: ${name}`);
		totalSize += uncompressedSize;
		if (totalSize > MAX_ZIP_TOTAL_BYTES) throw new Error("ZIP total uncompressed size exceeds the safety limit");
		const directory = name.endsWith("/");
		const compressed = entryContent(archive, name, localOffset, compressedSize);
		const content = directory ? null : decompress(name, compression, compressed, uncompressedSize);
		if (content && crc32(content) !== expectedCrc) throw new Error(`ZIP entry checksum mismatch: ${name}`);
		entries.push({ name, compressed_size: compressedSize, uncompressed_size: uncompressedSize, content });
		offset += 46 + nameLength + extraLength + commentLength;
	}
	if (offset !== eocd) throw new Error("ZIP central directory entry count mismatch");
	return entries;
}
