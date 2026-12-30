import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const KEY_BYTES = 32;
const IV_BYTES = 12;

export class Cipher {
	private readonly key: Buffer;

	constructor(key: Buffer) {
		if (key.length !== KEY_BYTES) throw new Error("Agent Git encryption keys must contain 32 bytes");
		this.key = key;
	}

	encrypt(plaintext: string, aad: string): string {
		const iv = randomBytes(IV_BYTES);
		const cipher = createCipheriv("aes-256-gcm", this.key, iv);
		cipher.setAAD(Buffer.from(aad, "utf8"));
		const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
		return `${JSON.stringify({
			schema_version: 1,
			algorithm: "AES-256-GCM",
			iv: iv.toString("base64url"),
			tag: cipher.getAuthTag().toString("base64url"),
			ciphertext: ciphertext.toString("base64url"),
		})}\n`;
	}

	decrypt(serialized: string, aad: string): string {
		let envelope: unknown;
		try {
			envelope = JSON.parse(serialized);
		} catch {
			throw new Error("Encrypted object is not valid JSON");
		}
		if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
			throw new Error("Encrypted object must be a JSON object");
		}
		const data = envelope as Record<string, unknown>;
		if (
			data.schema_version !== 1 ||
			data.algorithm !== "AES-256-GCM" ||
			typeof data.iv !== "string" ||
			typeof data.tag !== "string" ||
			typeof data.ciphertext !== "string"
		) {
			throw new Error("Unsupported encrypted object");
		}
		try {
			const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(data.iv, "base64url"));
			decipher.setAAD(Buffer.from(aad, "utf8"));
			decipher.setAuthTag(Buffer.from(data.tag, "base64url"));
			return Buffer.concat([decipher.update(Buffer.from(data.ciphertext, "base64url")), decipher.final()]).toString(
				"utf8",
			);
		} catch {
			throw new Error("Object decryption or integrity verification failed");
		}
	}
}

export function generateKey(): Buffer {
	return randomBytes(KEY_BYTES);
}

export function decodeKey(value: string): Buffer {
	const key = Buffer.from(value.trim(), "base64url");
	if (key.length !== KEY_BYTES) throw new Error("The Agent Git key must be 32 bytes encoded as base64url");
	return key;
}

export function objectId(plaintext: string): string {
	return createHash("sha256").update(plaintext, "utf8").digest("hex");
}
