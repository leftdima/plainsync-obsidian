import { normalizeBaseUrl } from "./client.ts";
import type { ImportConfig } from "./types.ts";

const IMPORT_PREFIX = "plainsync://import#";
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function decodeBase64Url(input: string): Uint8Array {
	return Uint8Array.from(atob(input.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
}

function normalizeOptionalUrl(value: unknown, field: string): string | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw new Error(`Invalid ${field} in import config`);
	}
	if (!value.trim()) {
		return undefined;
	}
	const url = normalizeBaseUrl(value);
	if (!url) {
		throw new Error(`${field} must be an HTTP or HTTPS base URL without credentials, a query, or a fragment`);
	}
	return url;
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
		throw new Error("Unsupported import config version");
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
