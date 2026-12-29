import type { ImportConfig } from "./types.ts";

const IMPORT_PREFIX = "plainsync://import#";
const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64URL_ALPHABET.length; i++) {
	BASE64URL_LOOKUP[BASE64URL_ALPHABET.charCodeAt(i)] = i;
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function decodeBase64Url(input: string): Uint8Array {
	const cleaned = input.replace(/=+$/, "");
	if (!cleaned || cleaned.length % 4 === 1) {
		throw new Error("Invalid base64url payload");
	}

	const outLen = Math.floor((cleaned.length * 3) / 4);
	const out = new Uint8Array(outLen);
	let outIdx = 0;

	for (let i = 0; i < cleaned.length; i += 4) {
		const rem = cleaned.length - i;
		const c0 = charToSextet(cleaned, i);
		const c1 = charToSextet(cleaned, i + 1);
		const c2 = rem > 2 ? charToSextet(cleaned, i + 2) : 0;
		const c3 = rem > 3 ? charToSextet(cleaned, i + 3) : 0;

		const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
		out[outIdx++] = (triple >>> 16) & 0xff;
		if (rem > 2) {
			out[outIdx++] = (triple >>> 8) & 0xff;
		}
		if (rem > 3) {
			out[outIdx++] = triple & 0xff;
		}
	}

	return out;
}

function charToSextet(str: string, index: number): number {
	const code = str.charCodeAt(index);
	if (code >= 128) {
		throw new Error("Invalid base64url character");
	}
	const val = BASE64URL_LOOKUP[code];
	if (val < 0) {
		throw new Error("Invalid base64url character");
	}
	return val;
}

function normalizeOptionalUrl(value: unknown, field: string): string | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw new Error(`Invalid ${field} in import config`);
	}
	const trimmed = value.trim().replace(/\/+$/, "");
	if (!trimmed) {
		return undefined;
	}
	if (!/^https?:\/\/\S+$/i.test(trimmed)) {
		throw new Error(`${field} must start with http:// or https://`);
	}
	return trimmed;
}

function requireNonEmptyString(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new Error(`Missing or empty ${field} in import config`);
	}
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) {
			throw new Error(`Invalid control character in ${field}`);
		}
	}
	return value.trim();
}

export function parseImportUri(raw: string): ImportConfig {
	const trimmed = raw.trim();
	if (!trimmed.startsWith(IMPORT_PREFIX)) {
		throw new Error("Import string must start with plainsync://import#");
	}

	const encoded = trimmed.slice(IMPORT_PREFIX.length).trim();
	if (!encoded) {
		throw new Error("Import payload is empty");
	}

	let jsonText: string;
	try {
		const bytes = decodeBase64Url(encoded);
		jsonText = UTF8_DECODER.decode(bytes);
	} catch {
		throw new Error("Import payload is not valid UTF-8 base64url");
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(jsonText);
	} catch {
		throw new Error("Import payload is not valid JSON");
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Import payload must be a JSON object");
	}

	const obj = parsed as Record<string, unknown>;
	if (obj.v !== 1) {
		throw new Error(`Unsupported import config version: ${String(obj.v)}`);
	}

	const vault = requireNonEmptyString(obj.vault, "vault");
	const device = requireNonEmptyString(obj.device, "device");
	const token = requireNonEmptyString(obj.token, "token");
	if (/\s/.test(token)) {
		throw new Error("Token must not contain whitespace");
	}

	const serverUrl = normalizeOptionalUrl(obj.server_url, "server_url");
	const localUrl = normalizeOptionalUrl(obj.local_url, "local_url");

	return {
		v: 1,
		vault,
		device,
		token,
		serverUrl,
		localUrl,
	};
}
