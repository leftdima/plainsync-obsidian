import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { sha256Hex } from "../src/sha256.ts";

void describe("sha256Hex (pure JS)", () => {
	void it("matches NIST standard vectors", () => {
		const enc = new TextEncoder();
		assert.equal(
			sha256Hex(new Uint8Array(0)),
			"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		);
		assert.equal(
			sha256Hex(enc.encode("abc")),
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
		assert.equal(
			sha256Hex(enc.encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")),
			"248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
		);
	});

	void it("matches node:crypto across padding boundaries, UTF-8, and binary payloads", () => {
		const sizes = [0, 1, 2, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 4096, 70_000];
		for (const size of sizes) {
			const buf = new Uint8Array(size);
			for (let i = 0; i < size; i++) {
				buf[i] = (i * 31 + 17) & 0xff;
			}
			const expected = createHash("sha256").update(buf).digest("hex");
			assert.equal(sha256Hex(buf), expected, `mismatch for Uint8Array length ${size}`);
			assert.equal(sha256Hex(buf.buffer), expected, `mismatch for ArrayBuffer length ${size}`);
		}

		const utf8 = new TextEncoder().encode("# Привет мир 🌍\nPlainSync test!");
		assert.equal(sha256Hex(utf8), createHash("sha256").update(utf8).digest("hex"));
	});
});
