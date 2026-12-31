export const PROTOCOL_VERSION = 1;
export const DEFAULT_CHANGES_LIMIT = 1000;
export const DEFAULT_POLL_INTERVAL_SECONDS = 5;
export const MIN_POLL_INTERVAL_SECONDS = 2;
export const DEFAULT_WAIT_TIMEOUT_SECS = 25;
export const RESUME_DEBOUNCE_MS = 800;
export const SILENT_RETRY_DELAYS_MS = [1500, 3000] as const;
export const WAIT_UNSUPPORTED_RETRY_MS = 5 * 60 * 1000;
export const WAIT_ERROR_FALLBACK_MS = 60_000;
export const SMALL_FILE_THRESHOLD_BYTES = 5 * 1024 * 1024;
export const DESKTOP_TRANSFER_CONCURRENCY = 6;
export const MOBILE_TRANSFER_CONCURRENCY = 3;
export const LOCAL_DEBOUNCE_MS = 1000;
export const TYPING_IDLE_DEBOUNCE_MS = 2500;
export const PERIODIC_FULL_SCAN_INTERVAL_MS = 10 * 60 * 1000;
export const LOCAL_URL_PROBE_TIMEOUT_MS = 600;
export const ACTIVE_URL_TTL_MS = 300_000;
export const INITIAL_SYNC_PREVIEW_LIMIT = 50;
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

export interface PrefetchedChanges {
	since: number;
	response: ChangesResponse;
}

export interface ServerErrorBody {
	error?: string;
	code?: string;
	current?: RemoteEntry | null;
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
	tokenSecretId: string;
	syncHiddenFiles: boolean;
	ignorePatterns: string[];
	pollIntervalSeconds: number;
	paused: boolean;
	notifyOnSync: boolean;
	debugLogging: boolean;
}

export const DEFAULT_SETTINGS: PlainSyncSettings = {
	serverUrl: "",
	localUrl: "",
	token: "",
	tokenSecretId: "",
	syncHiddenFiles: true,
	ignorePatterns: [],
	pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
	paused: false,
	notifyOnSync: false,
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
	initialSyncPending?: true;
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

export type SyncStatusKind =
	| "idle"
	| "syncing"
	| "paused"
	| "offline"
	| "conflicts"
	| "error";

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
