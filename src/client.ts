import { isValidSha256Hex, normalizeRelPath, validateSyncPath } from "./paths.ts";
import { sha256Hex } from "./sha256.ts";
import {
	ACTIVE_URL_TTL_MS,
	DEFAULT_CHANGES_LIMIT,
	DEFAULT_WAIT_TIMEOUT_SECS,
	LOCAL_URL_PROBE_TIMEOUT_MS,
	PROTOCOL_VERSION,
	type ChangesResponse,
	type RemoteEntry,
	type ServerErrorBody,
	type ServerInfo,
} from "./types.ts";

export interface HttpRequest {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string | ArrayBuffer;
	throw?: boolean;
}

export interface HttpResponse {
	status: number;
	headers: Record<string, string>;
	text: string;
	json: unknown;
	arrayBuffer: ArrayBuffer;
}

export type HttpTransport = (req: HttpRequest) => Promise<HttpResponse>;

export interface ClientTimers {
	now: () => number;
	setTimeout: (fn: () => void, ms: number) => number;
	clearTimeout: (id: number) => void;
}

export interface PlainSyncClientConfig {
	serverUrl: string;
	localUrl: string;
	token: string;
	localProbeTimeoutMs?: number;
	activeUrlTtlMs?: number;
}

export type ApiErrorKind =
	| "config"
	| "network"
	| "timeout"
	| "auth"
	| "rate_limited"
	| "protocol_mismatch"
	| "vault_mismatch"
	| "conflict"
	| "not_found"
	| "payload_too_large"
	| "bad_request"
	| "server";

export class PlainSyncApiError extends Error {
	readonly kind: ApiErrorKind;
	readonly status?: number;
	readonly code?: string;
	readonly current?: RemoteEntry | null;

	constructor(
		kind: ApiErrorKind,
		message: string,
		details: {
			status?: number;
			code?: string;
			current?: RemoteEntry | null;
		} = {},
	) {
		super(message);
		this.name = "PlainSyncApiError";
		this.kind = kind;
		this.status = details.status;
		this.code = details.code;
		this.current = details.current;
	}
}

export function normalizeBaseUrl(raw: string): string {
	const url = raw.trim().replace(/\/+$/, "");
	if (!url) return "";
	try {
		const parsed = new URL(url);
		if ((parsed.protocol === "http:" || parsed.protocol === "https:") &&
			!parsed.username && !parsed.password && !parsed.search && !parsed.hash &&
			!/[?#]/.test(url)) {
			return parsed.href.replace(/\/+$/, "");
		}
	} catch {
		// Invalid or incomplete address.
	}
	return "";
}

function getHeaderCaseInsensitive(
	headers: Record<string, string> | undefined,
	name: string,
): string | undefined {
	if (!headers) {
		return undefined;
	}
	const target = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === target) {
			return v;
		}
	}
	return undefined;
}

function parseEtagHash(raw: string | undefined): string | null {
	if (!raw) {
		return null;
	}
	const trimmed = raw.trim().replace(/^W\//i, "").replace(/^"+|"+$/g, "").trim();
	return isValidSha256Hex(trimmed) ? trimmed.toLowerCase() : null;
}

function toServerErrorBody(obj: Record<string, unknown>): ServerErrorBody {
	return {
		error: typeof obj.error === "string" ? obj.error : undefined,
		code: typeof obj.code === "string" ? obj.code : undefined,
		current: obj.current === null
			? null
			: obj.current && typeof obj.current === "object" && !Array.isArray(obj.current)
				? (obj.current as RemoteEntry)
				: undefined,
	};
}

function parseErrorBody(resp: HttpResponse): ServerErrorBody {
	try {
		if (resp.json && typeof resp.json === "object" && !Array.isArray(resp.json)) {
			return toServerErrorBody(resp.json as Record<string, unknown>);
		}
	} catch {
		// Fall through to text parsing.
	}
	if (resp.text) {
		try {
			const parsed: unknown = JSON.parse(resp.text);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return toServerErrorBody(parsed as Record<string, unknown>);
			}
		} catch {
			return { error: resp.text.slice(0, 200) };
		}
	}
	return {};
}

function parseJsonBody(resp: HttpResponse): unknown {
	try {
		if (resp.json !== undefined) {
			return resp.json;
		}
	} catch {
		// Fall back to text.
	}
	try {
		return JSON.parse(resp.text);
	} catch {
		throw new PlainSyncApiError("server", "Server returned invalid JSON.");
	}
}

function normalizeRemoteEntry(raw: unknown): RemoteEntry {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new PlainSyncApiError("server", "Server returned malformed file metadata.");
	}
	const obj = raw as Record<string, unknown>;
	if (
		typeof obj.path !== "string" ||
		validateSyncPath(obj.path) !== null ||
		typeof obj.seq !== "number" || !Number.isSafeInteger(obj.seq) || obj.seq <= 0 ||
		typeof obj.deleted !== "boolean"
	) {
		throw new PlainSyncApiError("server", "Server returned incomplete file metadata.");
	}
	const hash = typeof obj.hash === "string" && isValidSha256Hex(obj.hash)
		? obj.hash.toLowerCase()
		: null;
	if (!obj.deleted && hash === null) {
		throw new PlainSyncApiError("server", "Server returned a file without a valid checksum.");
	}
	return {
		path: normalizeRelPath(obj.path),
		seq: obj.seq,
		hash: obj.deleted ? null : hash,
		size: typeof obj.size === "number" ? obj.size : 0,
		mtime_ns: typeof obj.mtime_ns === "number" ? obj.mtime_ns : 0,
		deleted: obj.deleted,
	};
}

export type WaitChangesResult =
	| { kind: "changes"; response: ChangesResponse }
	| { kind: "timeout" }
	| { kind: "unsupported" };

export function isTransientNetworkError(err: unknown): boolean {
	if (!(err instanceof PlainSyncApiError)) {
		return false;
	}
	if (err.kind === "network" || err.kind === "timeout") {
		return true;
	}
	return (
		err.kind === "server" &&
		(err.status === 502 || err.status === 503 || err.status === 504)
	);
}

function isGatewayError(status: number): boolean {
	return status === 502 || status === 503 || status === 504;
}

export function verifyVaultIdentity(
	info: ServerInfo,
	expectedVaultUuid: string | null,
): void {
	if (expectedVaultUuid !== null && expectedVaultUuid !== info.vault_uuid) {
		throw new PlainSyncApiError(
			"vault_mismatch",
			"The server returned a different vault UUID. Sync stopped to protect your vault.",
		);
	}
}

function defaultTimers(): ClientTimers {
	return {
		now: () => Date.now(),
		setTimeout: (fn, ms) => window.setTimeout(fn, ms),
		clearTimeout: (id) => window.clearTimeout(id),
	};
}

export class PlainSyncClient {
	private readonly transport: HttpTransport;
	private readonly timers: ClientTimers;
	private serverUrl: string;
	private localUrl: string;
	private token: string;
	private readonly localProbeTimeoutMs: number;
	private readonly activeUrlTtlMs: number;

	private activeUrl: string | null = null;
	private activeUrlExpiresAt = 0;
	private readonly pendingTimers = new Map<number, () => void>();
	private configRevision = 0;
	private verifiedVault: { base: string; uuid: string } | null = null;
	private cachedInfo: { base: string; info: ServerInfo } | null = null;

	constructor(
		config: PlainSyncClientConfig,
		transport: HttpTransport,
		timers?: ClientTimers,
	) {
		this.transport = transport;
		this.timers = timers ?? defaultTimers();
		this.serverUrl = normalizeBaseUrl(config.serverUrl);
		this.localUrl = normalizeBaseUrl(config.localUrl);
		this.token = config.token.trim();
		this.localProbeTimeoutMs = config.localProbeTimeoutMs ?? LOCAL_URL_PROBE_TIMEOUT_MS;
		this.activeUrlTtlMs = config.activeUrlTtlMs ?? ACTIVE_URL_TTL_MS;
	}

	updateConfig(config: Pick<PlainSyncClientConfig, "serverUrl" | "localUrl" | "token">): void {
		const nextServer = normalizeBaseUrl(config.serverUrl);
		const nextLocal = normalizeBaseUrl(config.localUrl);
		const nextToken = config.token.trim();
		if (nextServer !== this.serverUrl || nextLocal !== this.localUrl || nextToken !== this.token) {
			this.cancelPending();
			this.resetActiveUrl();
			this.verifiedVault = null;
		}
		this.serverUrl = nextServer;
		this.localUrl = nextLocal;
		this.token = nextToken;
	}

	hasCredentials(): boolean {
		return Boolean((this.serverUrl || this.localUrl) && this.token);
	}

	getActiveUrl(): string | null {
		const url = this.activeUrl ?? (this.serverUrl || this.localUrl || null);
		return url === null ? null : this.redact(url);
	}

	resetActiveUrl(): void {
		this.activeUrl = null;
		this.activeUrlExpiresAt = 0;
		this.cachedInfo = null;
	}

	invalidateInfoCache(): void {
		this.cachedInfo = null;
	}

	cancelPending(): void {
		this.configRevision++;
		for (const [id, reject] of this.pendingTimers) {
			this.timers.clearTimeout(id);
			reject();
		}
		this.pendingTimers.clear();
	}

	redact(value: string): string {
		return this.token ? value.replaceAll(this.token, "[redacted]") : value;
	}

	async getInfo(
		expectedVaultUuid: string | null = null,
		opts: { useCache?: boolean } = {},
	): Promise<ServerInfo> {
		if (opts.useCache && this.cachedInfo && this.isCachedInfoValid(this.cachedInfo.base)) {
			verifyVaultIdentity(
				this.cachedInfo.info,
				expectedVaultUuid ?? this.verifiedVault?.uuid ?? null,
			);
			return this.cachedInfo.info;
		}
		const revision = this.configRevision;
		const [resp, base] = await this.sendApiRequest("/api/v1/info", { method: "GET" }, true);
		const info = this.parseInfo(resp);
		verifyVaultIdentity(info, expectedVaultUuid ?? this.verifiedVault?.uuid ?? null);
		if (revision === this.configRevision) {
			this.verifiedVault = { base, uuid: info.vault_uuid };
			this.cachedInfo = { base, info };
		}
		return info;
	}

	private isCachedInfoValid(base: string): boolean {
		if (!this.hasCredentials()) {
			return false;
		}
		if (this.localUrl && this.serverUrl) {
			return this.activeUrl === base && this.timers.now() < this.activeUrlExpiresAt;
		}
		return base === (this.serverUrl || this.localUrl);
	}

	private parseInfo(resp: HttpResponse): ServerInfo {
		this.throwIfError(resp);
		const raw = parseJsonBody(resp);
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			throw new PlainSyncApiError("server", "Invalid /api/v1/info response.");
		}
		const obj = raw as Record<string, unknown>;
		if (typeof obj.protocol_version !== "number") {
			throw new PlainSyncApiError("server", "Missing protocol_version in server info.");
		}
		if (obj.protocol_version !== PROTOCOL_VERSION) {
			throw new PlainSyncApiError(
				"protocol_mismatch",
				`Unsupported server protocol version ${obj.protocol_version}; this plugin requires version ${PROTOCOL_VERSION}.`,
			);
		}
		if (
			typeof obj.vault_id !== "string" ||
			typeof obj.vault_uuid !== "string" ||
			!obj.vault_uuid ||
			typeof obj.device !== "string" ||
			typeof obj.seq !== "number"
		) {
			throw new PlainSyncApiError("server", "Incomplete /api/v1/info payload.");
		}
		return {
			protocol_version: obj.protocol_version,
			server_version: typeof obj.server_version === "string" ? obj.server_version : "",
			vault_id: this.redact(obj.vault_id),
			vault_uuid: obj.vault_uuid,
			device: this.redact(obj.device),
			seq: obj.seq,
			max_file_size_bytes:
				typeof obj.max_file_size_bytes === "number" ? obj.max_file_size_bytes : 0,
		};
	}

	async getChangesPage(since: number, limit = DEFAULT_CHANGES_LIMIT): Promise<ChangesResponse> {
		const [resp] = await this.sendApiRequest(
			`/api/v1/changes?since=${encodeURIComponent(String(since))}&limit=${encodeURIComponent(String(limit))}`,
			{ method: "GET" },
			false,
		);
		this.throwIfError(resp);
		return this.parseChangesPayload(resp, "/api/v1/changes");
	}

	async waitChanges(
		since: number,
		timeoutSecs = DEFAULT_WAIT_TIMEOUT_SECS,
		limit = DEFAULT_CHANGES_LIMIT,
	): Promise<WaitChangesResult> {
		const [resp] = await this.sendApiRequest(
			`/api/v1/wait?since=${encodeURIComponent(String(since))}&timeout=${encodeURIComponent(String(timeoutSecs))}&limit=${encodeURIComponent(String(limit))}`,
			{ method: "GET" },
			false,
		);
		if (resp.status === 204) {
			return { kind: "timeout" };
		}
		if (resp.status === 404) {
			return { kind: "unsupported" };
		}
		this.throwIfError(resp);
		return {
			kind: "changes",
			response: this.parseChangesPayload(resp, "/api/v1/wait"),
		};
	}

	private parseChangesPayload(resp: HttpResponse, endpoint: string): ChangesResponse {
		const raw = parseJsonBody(resp);
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			throw new PlainSyncApiError("server", `Invalid ${endpoint} response.`);
		}
		const obj = raw as Record<string, unknown>;
		if (
			!Array.isArray(obj.entries) ||
			typeof obj.next_seq !== "number" ||
			typeof obj.has_more !== "boolean"
		) {
			throw new PlainSyncApiError("server", `Incomplete ${endpoint} payload.`);
		}
		return {
			entries: obj.entries.map((entry) => normalizeRemoteEntry(entry)),
			next_seq: obj.next_seq,
			has_more: obj.has_more,
		};
	}

	async getAllChanges(
		since: number,
		limit = DEFAULT_CHANGES_LIMIT,
		shouldStop?: () => boolean,
		initialPage?: ChangesResponse,
	): Promise<{ entries: Map<string, RemoteEntry>; nextSeq: number }> {
		const merged = new Map<string, RemoteEntry>();
		let cursor = since;
		let firstPage = initialPage;

		for (;;) {
			if (shouldStop?.()) {
				return { entries: merged, nextSeq: cursor };
			}
			const page = firstPage ?? await this.getChangesPage(cursor, limit);
			firstPage = undefined;
			for (const entry of page.entries) {
				const path = normalizeRelPath(entry.path);
				const prev = merged.get(path);
				if (!prev || entry.seq >= prev.seq) {
					merged.set(path, path === entry.path ? entry : { ...entry, path });
				}
			}

			if (page.has_more) {
				if (page.next_seq <= cursor) {
					throw new PlainSyncApiError(
						"server",
						"Server changes pagination cursor did not advance.",
					);
				}
				cursor = page.next_seq;
			} else {
				cursor = Math.max(cursor, page.next_seq);
				break;
			}
		}

		return { entries: merged, nextSeq: cursor };
	}

	async downloadFile(nfcPath: string): Promise<{ data: ArrayBuffer; hash: string }> {
		const path = normalizeRelPath(nfcPath);
		const [resp] = await this.sendApiRequest(
			`/api/v1/file?path=${encodeURIComponent(path)}`,
			{ method: "GET" },
			false,
		);
		this.throwIfError(resp);
		const data = resp.arrayBuffer;
		const actualHash = sha256Hex(data);
		const etagHash = parseEtagHash(getHeaderCaseInsensitive(resp.headers, "etag"));
		if (etagHash && etagHash !== actualHash) {
			throw new PlainSyncApiError(
				"server",
				`Downloaded checksum mismatch for ${path}.`,
			);
		}
		return { data, hash: actualHash };
	}

	async uploadFile(
		nfcPath: string,
		data: ArrayBuffer,
		sha256: string,
		ifMatch: string | null,
	): Promise<RemoteEntry> {
		const path = normalizeRelPath(nfcPath);
		const [resp] = await this.sendApiRequest(
			`/api/v1/file?path=${encodeURIComponent(path)}`,
			{
				method: "PUT",
				headers: {
					"Content-Type": "application/octet-stream",
					"X-Content-SHA256": sha256.toLowerCase(),
					"If-Match": ifMatch ? ifMatch.toLowerCase() : "none",
				},
				body: data,
			},
			false,
		);
		this.throwIfError(resp);
		return normalizeRemoteEntry(parseJsonBody(resp));
	}

	async deleteFile(nfcPath: string, ifMatchHash: string): Promise<RemoteEntry | null> {
		const path = normalizeRelPath(nfcPath);
		const [resp] = await this.sendApiRequest(
			`/api/v1/file?path=${encodeURIComponent(path)}`,
			{
				method: "DELETE",
				headers: {
					"If-Match": ifMatchHash.toLowerCase(),
				},
			},
			false,
		);
		if (resp.status === 404) {
			return null;
		}
		this.throwIfError(resp);
		return normalizeRemoteEntry(parseJsonBody(resp));
	}

	private async sendApiRequest(
		pathAndQuery: string,
		init: { method: string; headers?: Record<string, string>; body?: ArrayBuffer },
		directLocalRace: boolean,
	): Promise<[HttpResponse, string]> {
		const { serverUrl, localUrl, token, configRevision, verifiedVault } = this;
		if (!token) {
			throw new PlainSyncApiError("config", "Access token is not configured.");
		}
		if (!serverUrl && !localUrl) {
			throw new PlainSyncApiError("config", "Configure a valid HTTP or HTTPS server URL.");
		}

		const authorization = { Authorization: `Bearer ${token}` };
		const checkRevision = () => {
			if (this.configRevision !== configRevision) {
				throw new PlainSyncApiError("config", "Connection settings changed or the request was cancelled.");
			}
		};
		const requestAt = async (base: string, timeout?: number): Promise<[HttpResponse, string]> => {
			checkRevision();
			if (!directLocalRace && verifiedVault && base !== verifiedVault.base) {
				const info = this.parseInfo(await this.executeTransport({
					url: `${base}/api/v1/info`,
					method: "GET",
					headers: authorization,
					throw: false,
				}));
				verifyVaultIdentity(info, verifiedVault.uuid);
				checkRevision();
				this.verifiedVault = { base, uuid: info.vault_uuid };
				this.cachedInfo = { base, info };
			}
			const req = {
				url: `${base}${pathAndQuery}`,
				method: init.method,
				headers: { ...authorization, ...init.headers },
				body: init.body,
				throw: false,
			};
			const resp = await (timeout ? this.executeWithTimeout(req, timeout) : this.executeTransport(req));
			checkRevision();
			return [resp, base];
		};

		if (!localUrl || !serverUrl) {
			return requestAt(serverUrl || localUrl);
		}
		const cached = this.timers.now() < this.activeUrlExpiresAt ? this.activeUrl : null;
		if (cached === serverUrl) {
			return requestAt(serverUrl);
		}
		try {
			if (cached === localUrl || directLocalRace || await this.probeLocalHealth(localUrl)) {
				const result = await requestAt(localUrl, directLocalRace ? this.localProbeTimeoutMs : undefined);
				if (!isGatewayError(result[0].status)) {
					this.cacheActiveUrl(localUrl);
					return result;
				}
			}
		} catch (err) {
			if (!this.isFallbackTriggerError(err)) throw err;
		}
		const result = await requestAt(serverUrl);
		this.cacheActiveUrl(serverUrl);
		return result;
	}

	private async probeLocalHealth(localUrl: string): Promise<boolean> {
		try {
			const resp = await this.executeWithTimeout(
				{
					url: `${localUrl}/healthz`,
					method: "GET",
					throw: false,
				},
				this.localProbeTimeoutMs,
			);
			return resp.status === 200;
		} catch {
			return false;
		}
	}

	private cacheActiveUrl(url: string): void {
		if (this.cachedInfo && this.cachedInfo.base !== url) {
			this.cachedInfo = null;
		}
		this.activeUrl = url;
		this.activeUrlExpiresAt = this.timers.now() + this.activeUrlTtlMs;
	}

	private isFallbackTriggerError(err: unknown): boolean {
		return (
			err instanceof PlainSyncApiError &&
			(err.kind === "network" || err.kind === "timeout")
		);
	}

	private async executeTransport(req: HttpRequest): Promise<HttpResponse> {
		try {
			return await this.transport(req);
		} catch {
			this.cachedInfo = null;
			throw new PlainSyncApiError("network", "Could not contact the server.");
		}
	}

	private async executeWithTimeout(req: HttpRequest, timeoutMs: number): Promise<HttpResponse> {
		let timerId: number | null = null;
		const timeoutPromise = new Promise<never>((_resolve, reject) => {
			timerId = this.timers.setTimeout(() => {
				if (timerId !== null) {
					this.pendingTimers.delete(timerId);
				}
				reject(new PlainSyncApiError("timeout", "Local URL timed out."));
			}, timeoutMs);
			this.pendingTimers.set(timerId, () => reject(new PlainSyncApiError("config", "Request cancelled.")));
		});

		try {
			return await Promise.race([this.executeTransport(req), timeoutPromise]);
		} finally {
			if (timerId !== null) {
				this.timers.clearTimeout(timerId);
				this.pendingTimers.delete(timerId);
			}
		}
	}

	private throwIfError(resp: HttpResponse): void {
		if (resp.status >= 200 && resp.status < 300) {
			return;
		}
		const body = parseErrorBody(resp);
		const msg = body.error ? this.redact(body.error) : `HTTP ${resp.status}`;

		if (resp.status === 401) {
			this.cachedInfo = null;
			throw new PlainSyncApiError("auth", `Authentication failed: ${msg}`, {
				status: resp.status,
				code: body.code ?? "unauthorized",
			});
		}
		if (resp.status === 429) {
			this.cachedInfo = null;
			throw new PlainSyncApiError("rate_limited", `Rate limited: ${msg}`, {
				status: resp.status,
				code: body.code ?? "rate_limited",
			});
		}
		if (resp.status === 404) {
			throw new PlainSyncApiError("not_found", msg, {
				status: resp.status,
				code: body.code ?? "not_found",
			});
		}
		if (resp.status === 409) {
			let current: RemoteEntry | null | undefined;
			if (body.current === null) {
				current = null;
			} else if (body.current && typeof body.current === "object") {
				try {
					current = normalizeRemoteEntry(body.current);
				} catch {
					current = undefined;
				}
			}
			throw new PlainSyncApiError("conflict", msg, {
				status: resp.status,
				code: body.code ?? "conflict",
				current,
			});
		}
		if (resp.status === 413) {
			throw new PlainSyncApiError("payload_too_large", msg, {
				status: resp.status,
				code: body.code ?? "payload_too_large",
			});
		}
		if (resp.status >= 400 && resp.status < 500) {
			throw new PlainSyncApiError("bad_request", msg, {
				status: resp.status,
				code: body.code ?? "bad_request",
			});
		}
		this.cachedInfo = null;
		throw new PlainSyncApiError("server", `Server error (${resp.status}): ${msg}`, {
			status: resp.status,
			code: body.code ?? "server_error",
		});
	}
}
