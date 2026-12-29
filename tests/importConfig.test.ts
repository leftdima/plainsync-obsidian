import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseImportUri } from "../src/importConfig.ts";

function encodeBase64Url(obj: unknown): string {
	const json = JSON.stringify(obj);
	return Buffer.from(json, "utf8")
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

void describe("parseImportUri", () => {
	void it("parses exact format produced by plainsync token new", () => {
		const payload = {
			v: 1,
			vault: "main",
			device: "ipad-pro",
			token: "abcDEF0123456789-_xyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
			server_url: "https://sync.example.com/",
			local_url: "http://192.168.1.10:8787/",
		};
		const uri = `  plainsync://import#${encodeBase64Url(payload)}\n`;
		const parsed = parseImportUri(uri);
		assert.deepEqual(parsed, {
			v: 1,
			vault: "main",
			device: "ipad-pro",
			token: payload.token,
			serverUrl: "https://sync.example.com",
			localUrl: "http://192.168.1.10:8787",
		});
	});

	void it("handles optional URLs omitted and UTF-8 Cyrillic vault/device names", () => {
		const payload = {
			v: 1,
			vault: "основной",
			device: "Ноутбук-Ивана",
			token: "secret-token-value-123",
		};
		const parsed = parseImportUri(`plainsync://import#${encodeBase64Url(payload)}`);
		assert.deepEqual(parsed, {
			v: 1,
			vault: "основной",
			device: "Ноутбук-Ивана",
			token: "secret-token-value-123",
			serverUrl: undefined,
			localUrl: undefined,
		});
	});

	void it("rejects malformed URIs, unsupported versions, missing fields, and invalid URLs", () => {
		assert.throws(() => parseImportUri("https://example.com"), /plainsync:\/\/import#/);
		assert.throws(() => parseImportUri("plainsync://import#"), /empty/);
		assert.throws(() => parseImportUri("plainsync://import#***not-base64***"), /base64url/);
		assert.throws(
			() => parseImportUri(`plainsync://import#${encodeBase64Url({ v: 2, vault: "a", device: "b", token: "c" })}`),
			/Unsupported import config version/,
		);
		assert.throws(
			() => parseImportUri(`plainsync://import#${encodeBase64Url({ v: 1, vault: "a", device: "b", token: "" })}`),
			/token/,
		);
		assert.throws(
			() => parseImportUri(`plainsync://import#${encodeBase64Url({ v: 1, vault: "a", device: "b", token: "has space" })}`),
			/whitespace/,
		);
		assert.throws(
			() => parseImportUri(`plainsync://import#${encodeBase64Url({ v: 1, vault: "a", device: "b", token: "ok", server_url: "ftp://bad" })}`),
			/http:\/\/ or https:\/\//,
		);
	});
});
