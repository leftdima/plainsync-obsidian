import { isValidSha256Hex, toNfc } from "./paths.ts";
import type { BaseEntry, HashCacheEntry, SyncState } from "./types.ts";

export function createEmptySyncState(): SyncState {
	return {
		version: 1,
		vaultUuid: null,
		vaultId: null,
		deviceName: null,
		lastSeq: 0,
		base: Object.create(null) as Record<string, BaseEntry>,
		hashCache: Object.create(null) as Record<string, HashCacheEntry>,
	};
}

export interface ParsedSyncState {
	state: SyncState;
	recoveredFromCorruption: boolean;
}

export function parseSyncState(raw: string): ParsedSyncState {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { state: createEmptySyncState(), recoveredFromCorruption: true };
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { state: createEmptySyncState(), recoveredFromCorruption: true };
	}

	const obj = parsed as Record<string, unknown>;
	if (obj.version !== 1) {
		return { state: createEmptySyncState(), recoveredFromCorruption: true };
	}

	if (
		typeof obj.lastSeq !== "number" ||
		!Number.isInteger(obj.lastSeq) ||
		obj.lastSeq < 0
	) {
		return { state: createEmptySyncState(), recoveredFromCorruption: true };
	}

	const vaultUuid = typeof obj.vaultUuid === "string" && obj.vaultUuid.length > 0
		? obj.vaultUuid
		: obj.vaultUuid === null
			? null
			: undefined;
	if (vaultUuid === undefined) {
		return { state: createEmptySyncState(), recoveredFromCorruption: true };
	}

	const vaultId = typeof obj.vaultId === "string" ? obj.vaultId : null;
	const deviceName = typeof obj.deviceName === "string" ? obj.deviceName : null;

	const base = parseBaseMap(obj.base);
	if (!base) {
		return { state: createEmptySyncState(), recoveredFromCorruption: true };
	}

	const hashCache = parseHashCacheMap(obj.hashCache);
	if (!hashCache) {
		return { state: createEmptySyncState(), recoveredFromCorruption: true };
	}

	return {
		state: {
			version: 1,
			vaultUuid,
			vaultId,
			deviceName,
			lastSeq: obj.lastSeq,
			...(obj.initialSyncPending === true ? { initialSyncPending: true } : {}),
			base,
			hashCache,
		},
		recoveredFromCorruption: false,
	};
}

function parseBaseMap(raw: unknown): Record<string, BaseEntry> | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return null;
	}
	const out = Object.create(null) as Record<string, BaseEntry>;
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (!v || typeof v !== "object" || Array.isArray(v)) {
			return null;
		}
		const rec = v as Record<string, unknown>;
		if (
			typeof rec.hash !== "string" ||
			!isValidSha256Hex(rec.hash) ||
			typeof rec.seq !== "number" ||
			!Number.isInteger(rec.seq) ||
			rec.seq < 0
		) {
			return null;
		}
		out[toNfc(k)] = { hash: rec.hash.toLowerCase(), seq: rec.seq };
	}
	return out;
}

function parseHashCacheMap(raw: unknown): Record<string, HashCacheEntry> | null {
	if (raw === undefined) {
		return Object.create(null) as Record<string, HashCacheEntry>;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return null;
	}
	const out = Object.create(null) as Record<string, HashCacheEntry>;
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (!v || typeof v !== "object" || Array.isArray(v)) {
			continue;
		}
		const rec = v as Record<string, unknown>;
		if (
			typeof rec.hash === "string" &&
			isValidSha256Hex(rec.hash) &&
			typeof rec.size === "number" &&
			Number.isFinite(rec.size) &&
			rec.size >= 0 &&
			typeof rec.mtime === "number" &&
			Number.isFinite(rec.mtime)
		) {
			out[toNfc(k)] = {
				hash: rec.hash.toLowerCase(),
				size: rec.size,
				mtime: rec.mtime,
			};
		}
	}
	return out;
}

export function serializeSyncState(state: SyncState): string {
	return JSON.stringify(state);
}
