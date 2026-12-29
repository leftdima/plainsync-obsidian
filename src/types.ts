export const PROTOCOL_VERSION = 1;
export const DEFAULT_CHANGES_LIMIT = 1000;
export const DEFAULT_POLL_INTERVAL_SECONDS = 5;
export const MIN_POLL_INTERVAL_SECONDS = 2;
export const LOCAL_DEBOUNCE_MS = 2500;
export const LOCAL_URL_PROBE_TIMEOUT_MS = 1500;
export const ACTIVE_URL_TTL_MS = 60_000;
export const MASS_DELETE_THRESHOLD_PERCENT = 30;
export const MASS_DELETE_MIN_FILES = 20;

export interface ServerInfo {
	protocol_version: number;
	server_version: string;
	vault_id: string;
	vault_uuid: string;
	device: string;
	seq: number;
	max_file_size_bytes: number;
}

export interface RemoteEntry {
	path: string;
	seq: number;
	hash: string | null;
	size: number;
	mtime_ns: number;
	deleted: boolean;
}

export interface ChangesResponse {
	entries: RemoteEntry[];
	next_seq: number;
	has_more: boolean;
}

export interface ServerErrorBody {
	error?: string;
	code?: string;
	current?: RemoteEntry | null;
	conflict_path?: string;
}

export interface ImportConfig {
	v: number;
	vault: string;
	device: string;
	token: string;
	serverUrl?: string;
	localUrl?: string;
}

export interface PlainSyncSettings {
	serverUrl: string;
	localUrl: string;
	token: string;
	syncHiddenFiles: boolean;
	ignorePatterns: string[];
	pollIntervalSeconds: number;
	debugLogging: boolean;
}

export const DEFAULT_SETTINGS: PlainSyncSettings = {
	serverUrl: "",
	localUrl: "",
	token: "",
	syncHiddenFiles: true,
	ignorePatterns: [],
	pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
	debugLogging: false,
};

export interface BaseEntry {
	hash: string;
	seq: number;
}

export interface HashCacheEntry {
	hash: string;
	size: number;
	mtime: number;
}

export interface SyncState {
	version: 1;
	vaultUuid: string | null;
	vaultId: string | null;
	deviceName: string | null;
	lastSeq: number;
	base: Record<string, BaseEntry>;
	hashCache: Record<string, HashCacheEntry>;
}

export interface LocalFileEntry {
	path: string;
	rawPath: string;
	hash: string;
	size: number;
	mtime: number;
	hidden: boolean;
}

export type InitialSyncMode = "merge" | "match_server";

export type SyncStatusKind = "idle" | "syncing" | "offline" | "conflicts" | "error";

export interface SyncStatusInfo {
	kind: SyncStatusKind;
	summary: string;
	detail: string;
	lastSyncAt: number | null;
	activeUrl: string | null;
	vaultId: string | null;
	deviceName: string | null;
	lastSeq: number;
	conflicts: string[];
	skippedErrors: string[];
}
