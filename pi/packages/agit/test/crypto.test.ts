import { describe, expect, it } from "vitest";
import { Cipher, decodeKey, generateKey, objectId } from "../src/crypto.ts";

describe("Agent Git object encryption", () => {
	it("round-trips authenticated encrypted objects", () => {
		const cipher = new Cipher(generateKey());
		const encrypted = cipher.encrypt("secret task contents", "tasks/task_test/task.json");
		expect(encrypted).not.toContain("secret task contents");
		expect(cipher.decrypt(encrypted, "tasks/task_test/task.json")).toBe("secret task contents");
	});

	it("rejects the wrong key and a changed path", () => {
		const cipher = new Cipher(generateKey());
		const encrypted = cipher.encrypt("secret", "objects/abc");
		expect(() => new Cipher(generateKey()).decrypt(encrypted, "objects/abc")).toThrow("decryption or integrity");
		expect(() => cipher.decrypt(encrypted, "objects/other")).toThrow("decryption or integrity");
	});

	it("uses stable base64url keys and content object IDs", () => {
		const key = generateKey();
		expect(decodeKey(key.toString("base64url"))).toEqual(key);
		expect(objectId("handoff")).toBe(objectId("handoff"));
		expect(objectId("handoff")).not.toBe(objectId("other"));
	});
});
