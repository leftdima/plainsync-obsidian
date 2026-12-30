import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	PlainSyncApiError,
	PlainSyncClient,
	verifyVaultIdentity,
	type ClientTimers,
	type HttpRequest,
	type HttpResponse,
	type HttpTransport,
} from "../src/client.ts";
import { sha256Hex } from "../src/sha256.ts";
import {
	ACTIVE_URL_TTL_MS,
	LOCAL_DEBOUNCE_MS,
	LOCAL_URL_PROBE_TIMEOUT_MS,
} from "../src/types.ts";

function jsonResp(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
	const text = JSON.stringify(body);
	const bytes = new TextEncoder().encode(text);
	return {
		status,
		headers,
		text,
		json: body,
		arrayBuffer: bytes.buffer,
	};
}

function binResp(status: number, data: Uint8Array, headers: Record<string, string> = {}): HttpResponse {
	const copy = new Uint8Array(data);
	return {
		status,
		headers,
		text: "",
		json: undefined,
		arrayBuffer: copy.buffer,
	};
}

function makeFakeClock(startMs = 1_000_000): { timers: ClientTimers; advance: (ms: number) => void } {
	let nowMs = startMs;
	let nextId = 1;
	const scheduled = new Map<number, { fireAt: number; fn: () => void }>();

	const timers: ClientTimers = {
		now: () => nowMs,
		setTimeout: (fn, ms) => {
			const id = nextId++;
			scheduled.set(id, { fireAt: nowMs + ms, fn });
			return id;
		},
		clearTimeout: (id) => {
			scheduled.delete(id);
		},
	};

	return {
		timers,
		advance: (ms: number) => {
			nowMs += ms;
			for (const [id, item] of Array.from(scheduled.entries())) {
				if (item.fireAt <= nowMs) {
					scheduled.delete(id);
					item.fn();
				}
			}
		},
	};
}

void describe("PlainSyncClient protocol, vault identity, pagination, and endpoints", () => {
	void it("verifies protocol_version and vault_uuid", async () => {
		const validInfo = {
			protocol_version: 1,
			server_version: "0.1.0",
			vault_id: "main",
			vault_uuid: "uuid-aaa",
			device: "mac",
			seq: 10,
			max_file_size_bytes: 94_371_840,
		};

		const client = new PlainSyncClient(
			{ serverUrl: "https://sync.example.com", localUrl: "", token: "tok123" },
			async (req) => {
				assert.equal(req.url, "https://sync.example.com/api/v1/info");
				assert.equal(req.headers?.Authorization, "Bearer tok123");
				return jsonResp(200, validInfo);
			},
			makeFakeClock().timers,
		);

		const info = await client.getInfo();
		assert.equal(info.vault_uuid, "uuid-aaa");
		verifyVaultIdentity(info, null);
		verifyVaultIdentity(info, "uuid-aaa");
		assert.throws(
			() => verifyVaultIdentity(info, "uuid-bbb"),
			(err: unknown) => err instanceof PlainSyncApiError && err.kind === "vault_mismatch",
		);

		const badProtoClient = new PlainSyncClient(
			{ serverUrl: "https://sync.example.com", localUrl: "", token: "tok123" },
			async () => jsonResp(200, { ...validInfo, protocol_version: 2 }),
			makeFakeClock().timers,
		);
		await assert.rejects(
			() => badProtoClient.getInfo(),
			(err: unknown) => err instanceof PlainSyncApiError && err.kind === "protocol_mismatch",
		);
	});

	void it("paginates GET /api/v1/changes until has_more is false and deduplicates NFC paths", async () => {
		const seenUrls: string[] = [];
		const h1 = "1".repeat(64);
		const h2 = "2".repeat(64);

		const client = new PlainSyncClient(
			{ serverUrl: "https://sync.example.com", localUrl: "", token: "tok" },
			async (req) => {
				seenUrls.push(req.url);
				if (req.url.includes("since=0&limit=2")) {
					return jsonResp(200, {
						entries: [
							{ path: "a.md", seq: 1, hash: h1, size: 1, mtime_ns: 0, deleted: false },
							{ path: "папка/и\u0306.md", seq: 2, hash: h1, size: 1, mtime_ns: 0, deleted: false },
						],
						next_seq: 2,
						has_more: true,
					});
				}
				if (req.url.includes("since=2&limit=2")) {
					return jsonResp(200, {
						entries: [
							{ path: "папка/й.md", seq: 3, hash: h2, size: 2, mtime_ns: 0, deleted: false },
						],
						next_seq: 3,
						has_more: false,
					});
				}
				throw new Error(`unexpected URL: ${req.url}`);
			},
			makeFakeClock().timers,
		);

		const result = await client.getAllChanges(0, 2);
		assert.equal(seenUrls.length, 2);
		assert.equal(result.nextSeq, 3);
		assert.equal(result.entries.size, 2);
		assert.equal(result.entries.get("папка/й.md")?.hash, h2);
		assert.equal(result.entries.get("папка/й.md")?.seq, 3);
	});

	void it("sends exact PUT/GET/DELETE headers, encodes special paths, verifies ETag, and parses 409", async () => {
		const trickyPath = "!Kava/C# 100% + тест & заметка.md";
		const bytes = new TextEncoder().encode("hello plainsync");
		const expectedHash = sha256Hex(bytes);
		const captured: HttpRequest[] = [];

		const client = new PlainSyncClient(
			{ serverUrl: "https://sync.example.com", localUrl: "", token: "tok" },
			async (req) => {
				captured.push(req);
				if (req.method === "PUT") {
					if (req.headers?.["If-Match"] === "none") {
						return jsonResp(200, {
							path: trickyPath,
							seq: 7,
							hash: expectedHash,
							size: bytes.byteLength,
							mtime_ns: 123,
							deleted: false,
						});
					}
					return jsonResp(409, {
						error: "If-Match mismatch",
						code: "etag_mismatch",
						current: {
							path: trickyPath,
							seq: 8,
							hash: "f".repeat(64),
							size: 5,
							mtime_ns: 124,
							deleted: false,
						},
					});
				}
				if (req.method === "GET") {
					return binResp(200, bytes, { ETag: `"${expectedHash}"` });
				}
				if (req.method === "DELETE") {
					return jsonResp(200, {
						path: trickyPath,
						seq: 9,
						hash: null,
						size: 0,
						mtime_ns: 0,
						deleted: true,
					});
				}
				return jsonResp(500, { error: "unexpected" });
			},
			makeFakeClock().timers,
		);

		const uploaded = await client.uploadFile(trickyPath, bytes.buffer, expectedHash, null);
		assert.equal(uploaded.seq, 7);
		assert.equal(
			captured[0].url,
			`https://sync.example.com/api/v1/file?path=${encodeURIComponent(trickyPath)}`,
		);
		assert.equal(captured[0].headers?.["Content-Type"], "application/octet-stream");
		assert.equal(captured[0].headers?.["X-Content-SHA256"], expectedHash);
		assert.equal(captured[0].headers?.["If-Match"], "none");

		await assert.rejects(
			() => client.uploadFile(trickyPath, bytes.buffer, expectedHash, "0".repeat(64)),
			(err: unknown) =>
				err instanceof PlainSyncApiError &&
				err.kind === "conflict" &&
				err.code === "etag_mismatch" &&
				err.current?.seq === 8,
		);

		const dl = await client.downloadFile(trickyPath);
		assert.equal(dl.hash, expectedHash);

		const del = await client.deleteFile(trickyPath, expectedHash);
		assert.equal(del?.deleted, true);
		assert.equal(captured[3].headers?.["If-Match"], expectedHash);
	});
});

void describe("PlainSyncClient Local URL fallback and 60s caching", () => {
	void it("falls back to Server URL after Local URL timeout and caches Server URL for 60s", async () => {
		const clock = makeFakeClock();
		const calledUrls: string[] = [];
		let localOnline = false;

		const transport: HttpTransport = async (req) => {
			calledUrls.push(req.url);
			if (req.url.startsWith("http://192.168.1.10:8787")) {
				if (!localOnline) {
					// Simulate hanging LAN socket that never resolves.
					return new Promise<HttpResponse>(() => {
						// Intentionally unresolved to trigger timeout.
					});
				}
				return jsonResp(200, {
					protocol_version: 1,
					server_version: "0.1.0",
					vault_id: "main",
					vault_uuid: "uuid-1",
					device: "mac",
					seq: 1,
					max_file_size_bytes: 1000,
				});
			}
			return jsonResp(200, {
				protocol_version: 1,
				server_version: "0.1.0",
				vault_id: "main",
				vault_uuid: "uuid-1",
				device: "mac",
				seq: 1,
				max_file_size_bytes: 1000,
			});
		};

		const client = new PlainSyncClient(
			{
				serverUrl: "https://sync.example.com",
				localUrl: "http://192.168.1.10:8787",
				token: "tok",
				localProbeTimeoutMs: 1500,
				activeUrlTtlMs: 60_000,
			},
			transport,
			clock.timers,
		);

		// First call probes Local URL, times out at 1500ms, falls back to Server URL.
		const infoPromise = client.getInfo();
		clock.advance(1500);
		const info1 = await infoPromise;
		assert.equal(info1.vault_id, "main");
		assert.equal(client.getActiveUrl(), "https://sync.example.com");
		assert.deepEqual(calledUrls, [
			"http://192.168.1.10:8787/api/v1/info",
			"https://sync.example.com/api/v1/info",
		]);

		// Within 60s window: skips Local URL completely!
		calledUrls.length = 0;
		clock.advance(30_000);
		await client.getInfo();
		assert.deepEqual(calledUrls, ["https://sync.example.com/api/v1/info"]);

		// After 60s expires and LAN is back: switches back to Local URL!
		calledUrls.length = 0;
		localOnline = true;
		clock.advance(31_000);
		await client.getInfo();
		assert.equal(client.getActiveUrl(), "http://192.168.1.10:8787");
		assert.deepEqual(calledUrls, ["http://192.168.1.10:8787/api/v1/info"]);
	});

	void it("does not swallow 401 auth errors from Local URL as network fallback", async () => {
		const calledUrls: string[] = [];
		const client = new PlainSyncClient(
			{
				serverUrl: "https://sync.example.com",
				localUrl: "http://192.168.1.10:8787",
				token: "wrong",
			},
			async (req) => {
				calledUrls.push(req.url);
				return jsonResp(401, { error: "invalid token", code: "unauthorized" });
			},
			makeFakeClock().timers,
		);

		await assert.rejects(
			() => client.getInfo(),
			(err: unknown) => err instanceof PlainSyncApiError && err.kind === "auth",
		);
		assert.deepEqual(calledUrls, ["http://192.168.1.10:8787/api/v1/info"]);
	});
});


void it("does not send a file write to an alternate URL until its vault is verified", async () => {
	const requests: HttpRequest[] = [];
	const client = new PlainSyncClient(
		{ serverUrl: "https://sync.example.com", localUrl: "http://vault.local", token: "secret-device-token" },
		async (req) => {
			requests.push(req);
			if (req.url.endsWith("/info")) {
				return jsonResp(200, {
					protocol_version: 1, vault_uuid: req.url.startsWith("https:") ? "wrong" : "right",
					vault_id: "vault", device: "device", seq: 0,
				});
			}
			return jsonResp(503, {});
		},
		makeFakeClock().timers,
	);
	await client.getInfo();
	const bytes = new TextEncoder().encode("note");
	await assert.rejects(
		client.uploadFile("note.md", bytes.buffer, sha256Hex(bytes), null),
		(err: unknown) => err instanceof PlainSyncApiError && err.kind === "vault_mismatch",
	);
	assert.equal(requests.filter((req) => req.method === "PUT").length, 1);
	assert.equal(requests.at(-1)?.url, "https://sync.example.com/api/v1/info");
});

void it("keeps bearer tokens out of transport errors and server error messages", async () => {
	const token = "secret-device-token";
	let failTransport = true;
	const client = new PlainSyncClient(
		{ serverUrl: "https://sync.example.com", localUrl: "", token },
		async () => {
			if (failTransport) throw new Error(`Authorization: Bearer ${token}`);
			return jsonResp(401, { error: `Rejected ${token}` });
		},
		makeFakeClock().timers,
	);
	await assert.rejects(client.getInfo(), /Could not contact the server/);
	failTransport = false;
	await assert.rejects(client.getInfo(), (err: unknown) =>
		err instanceof PlainSyncApiError && err.kind === "auth" && !err.message.includes(token),
	);
});

void describe("PlainSyncClient prefetched /wait changes, ServerInfo cache, and default Local URL timings", () => {
	void it("reuses prefetched /wait response without calling /changes when has_more is false, and paginates remainder when has_more is true", async () => {
		const h1 = "1".repeat(64);
		const h2 = "2".repeat(64);
		const seenUrls: string[] = [];

		const client = new PlainSyncClient(
			{ serverUrl: "https://sync.example.com", localUrl: "", token: "tok" },
			async (req) => {
				seenUrls.push(req.url);
				if (req.url.includes("since=12&limit=2")) {
					return jsonResp(200, {
						entries: [
							{ path: "b.md", seq: 13, hash: h2, size: 4, mtime_ns: 0, deleted: false },
						],
						next_seq: 13,
						has_more: false,
					});
				}
				throw new Error(`unexpected URL: ${req.url}`);
			},
			makeFakeClock().timers,
		);

		// Case 1: has_more === false -> zero /api/v1/changes requests.
		const single = await client.getAllChanges(10, 2, undefined, {
			entries: [
				{ path: "папка/и\u0306.md", seq: 11, hash: h1, size: 2, mtime_ns: 0, deleted: false },
			],
			next_seq: 11,
			has_more: false,
		});
		assert.deepEqual(seenUrls, []);
		assert.equal(single.nextSeq, 11);
		assert.equal(single.entries.get("папка/й.md")?.hash, h1);

		// Case 2: has_more === true -> fetches only remainder starting at initialPage.next_seq.
		const paged = await client.getAllChanges(10, 2, undefined, {
			entries: [
				{ path: "a.md", seq: 11, hash: h1, size: 2, mtime_ns: 0, deleted: false },
				{ path: "b.md", seq: 12, hash: h1, size: 2, mtime_ns: 0, deleted: false },
			],
			next_seq: 12,
			has_more: true,
		});
		assert.deepEqual(seenUrls, ["https://sync.example.com/api/v1/changes?since=12&limit=2"]);
		assert.equal(paged.nextSeq, 13);
		assert.equal(paged.entries.get("a.md")?.hash, h1);
		assert.equal(paged.entries.get("b.md")?.hash, h2);
		assert.equal(paged.entries.get("b.md")?.seq, 13);

		// Case 3: non-advancing cursor with has_more === true throws.
		await assert.rejects(
			() =>
				client.getAllChanges(10, 2, undefined, {
					entries: [],
					next_seq: 10,
					has_more: true,
				}),
			(err: unknown) => err instanceof PlainSyncApiError && err.kind === "server",
		);
	});

	void it("caches ServerInfo per session and invalidates on settings change, resetActiveUrl, TTL expiry, and errors", async () => {
		const clock = makeFakeClock();
		let infoCalls = 0;
		let failNext = false;
		const infoPayload = {
			protocol_version: 1,
			server_version: "0.1.0",
			vault_id: "main",
			vault_uuid: "uuid-1",
			device: "phone",
			seq: 5,
			max_file_size_bytes: 10_000,
		};

		const client = new PlainSyncClient(
			{
				serverUrl: "https://sync.example.com",
				localUrl: "http://192.168.1.10:8787",
				token: "tok",
			},
			async (req) => {
				if (failNext) {
					failNext = false;
					throw new Error("network dropped");
				}
				if (req.url.endsWith("/api/v1/info")) {
					infoCalls++;
					return jsonResp(200, infoPayload);
				}
				return jsonResp(200, { entries: [], next_seq: 5, has_more: false });
			},
			clock.timers,
		);

		// Startup: fetches /api/v1/info once.
		const info1 = await client.getInfo("uuid-1", { useCache: true });
		assert.equal(info1.vault_id, "main");
		assert.equal(infoCalls, 1);

		// Subsequent incremental run within activeUrl TTL: uses cache, zero HTTP calls.
		clock.advance(60_000);
		const info2 = await client.getInfo("uuid-1", { useCache: true });
		assert.equal(info2.vault_uuid, "uuid-1");
		assert.equal(infoCalls, 1);

		// Still rejects vault_uuid mismatch even when served from cache.
		await assert.rejects(
			() => client.getInfo("uuid-other", { useCache: true }),
			(err: unknown) => err instanceof PlainSyncApiError && err.kind === "vault_mismatch",
		);

		// Explicit invalidation (e.g., error or settings change) triggers re-fetch.
		client.invalidateInfoCache();
		await client.getInfo("uuid-1", { useCache: true });
		assert.equal(infoCalls, 2);

		// Resetting activeUrl (e.g., fullRescan or online event) triggers re-fetch.
		client.resetActiveUrl();
		await client.getInfo("uuid-1", { useCache: true });
		assert.equal(infoCalls, 3);

		// Active URL TTL expiry (300s) triggers re-fetch.
		clock.advance(ACTIVE_URL_TTL_MS);
		await client.getInfo("uuid-1", { useCache: true });
		assert.equal(infoCalls, 4);

		// Fallback from Local URL to Server URL re-verifies /api/v1/info on the new activeUrl and caches it.
		failNext = true;
		await client.getChangesPage(5);
		assert.equal(client.getActiveUrl(), "https://sync.example.com");
		assert.equal(infoCalls, 5);
		await client.getInfo("uuid-1", { useCache: true });
		assert.equal(infoCalls, 5);

		// Transport failure on the active Server URL rejects and invalidates cached ServerInfo.
		failNext = true;
		await assert.rejects(() => client.getChangesPage(5));
		await client.getInfo("uuid-1", { useCache: true });
		assert.equal(infoCalls, 6);

		// Settings change via updateConfig invalidates cached ServerInfo.
		client.updateConfig({
			serverUrl: "https://sync.example.com",
			localUrl: "http://192.168.1.10:8787",
			token: "tok-rotated",
		});
		await client.getInfo("uuid-1", { useCache: true });
		assert.equal(infoCalls, 7);
	});

	void it("uses 600ms Local URL probe timeout and 5-minute fallback TTL by default", async () => {
		assert.equal(LOCAL_URL_PROBE_TIMEOUT_MS, 600);
		assert.equal(ACTIVE_URL_TTL_MS, 300_000);
		assert.equal(LOCAL_DEBOUNCE_MS, 1000);

		const clock = makeFakeClock();
		const calledUrls: string[] = [];
		let localReachable = false;

		const client = new PlainSyncClient(
			{
				serverUrl: "https://sync.example.com",
				localUrl: "http://192.168.1.10:8787",
				token: "tok",
			},
			async (req) => {
				calledUrls.push(req.url);
				if (req.url.startsWith("http://192.168.1.10:8787") && !localReachable) {
					return new Promise<HttpResponse>(() => {
						// Unresolved LAN probe away from home.
					});
				}
				return jsonResp(200, {
					protocol_version: 1,
					server_version: "0.1.0",
					vault_id: "main",
					vault_uuid: "uuid-1",
					device: "phone",
					seq: 1,
					max_file_size_bytes: 1000,
				});
			},
			clock.timers,
		);

		const p1 = client.getInfo();
		clock.advance(600);
		await p1;
		assert.equal(client.getActiveUrl(), "https://sync.example.com");
		assert.deepEqual(calledUrls, [
			"http://192.168.1.10:8787/api/v1/info",
			"https://sync.example.com/api/v1/info",
		]);

		// At 4 minutes (240s), still stays on Server URL without re-probing Local URL.
		calledUrls.length = 0;
		clock.advance(240_000);
		await client.getInfo();
		assert.deepEqual(calledUrls, ["https://sync.example.com/api/v1/info"]);

		// After 5 minutes (300s total), re-probes Local URL and switches back when LAN is reachable.
		calledUrls.length = 0;
		localReachable = true;
		clock.advance(60_000);
		await client.getInfo();
		assert.equal(client.getActiveUrl(), "http://192.168.1.10:8787");
		assert.deepEqual(calledUrls, ["http://192.168.1.10:8787/api/v1/info"]);
	});
});
