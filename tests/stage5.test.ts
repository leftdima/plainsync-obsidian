import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	PlainSyncApiError,
	PlainSyncClient,
	isTransientNetworkError,
	type HttpResponse,
	type WaitChangesResult,
} from "../src/client.ts";
import {
	DirtyPathTracker,
	SyncLifecycleController,
	checkUploadSizeLimit,
	computeLocalDebounceMs,
	formatSyncActivityNotice,
	resolveSyncOutcome,
	runAdaptiveTransfers,
	runWithSilentRetry,
	type LifecycleTimers,
	type LifecycleTriggerOptions,
} from "../src/syncControl.ts";
import { SMALL_FILE_THRESHOLD_BYTES } from "../src/types.ts";

function jsonResp(status: number, body: unknown): HttpResponse {
	const text = JSON.stringify(body);
	const bytes = new TextEncoder().encode(text);
	return {
		status,
		headers: {},
		text,
		json: body,
		arrayBuffer: bytes.buffer,
	};
}

function emptyResp(status: number): HttpResponse {
	return {
		status,
		headers: {},
		text: "",
		json: undefined,
		arrayBuffer: new ArrayBuffer(0),
	};
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (val: T) => void;
	reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (val: T) => void;
	let reject!: (err: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function makeFakeClock(startMs = 1_000_000): {
	timers: LifecycleTimers;
	advance: (ms: number) => void;
	pendingCount: () => number;
} {
	let nowMs = startMs;
	let nextId = 1;
	const timeouts = new Map<number, { fireAt: number; fn: () => void }>();
	const intervals = new Map<number, { nextAt: number; every: number; fn: () => void }>();

	const timers: LifecycleTimers = {
		now: () => nowMs,
		setTimeout: (fn, ms) => {
			const id = nextId++;
			timeouts.set(id, { fireAt: nowMs + ms, fn });
			return id;
		},
		clearTimeout: (id) => {
			timeouts.delete(id);
		},
		setInterval: (fn, ms) => {
			const id = nextId++;
			intervals.set(id, { nextAt: nowMs + ms, every: ms, fn });
			return id;
		},
		clearInterval: (id) => {
			intervals.delete(id);
		},
	};

	const advance = (ms: number): void => {
		const target = nowMs + ms;
		for (;;) {
			let earliest = target + 1;
			let kind: "timeout" | "interval" | null = null;
			let chosenId = -1;

			for (const [id, item] of timeouts.entries()) {
				if (item.fireAt <= target && item.fireAt < earliest) {
					earliest = item.fireAt;
					kind = "timeout";
					chosenId = id;
				}
			}
			for (const [id, item] of intervals.entries()) {
				if (item.nextAt <= target && item.nextAt < earliest) {
					earliest = item.nextAt;
					kind = "interval";
					chosenId = id;
				}
			}

			if (!kind) {
				nowMs = target;
				return;
			}
			nowMs = earliest;
			if (kind === "timeout") {
				const item = timeouts.get(chosenId);
				timeouts.delete(chosenId);
				item?.fn();
			} else {
				const item = intervals.get(chosenId);
				if (item) {
					item.nextAt += item.every;
					item.fn();
				}
			}
		}
	};

	return {
		timers,
		advance,
		pendingCount: () => timeouts.size + intervals.size,
	};
}

void describe("PlainSyncClient.waitChanges", () => {
	void it("handles 200 changes, 204 timeout, 404 unsupported, and 502/504 errors", async () => {
		const clock = makeFakeClock();
		const responses: HttpResponse[] = [
			jsonResp(200, {
				entries: [
					{
						path: "note.md",
						seq: 5,
						hash: "a".repeat(64),
						size: 12,
						mtime_ns: 100,
						deleted: false,
					},
				],
				next_seq: 5,
				has_more: false,
			}),
			emptyResp(204),
			emptyResp(404),
			jsonResp(502, { error: "bad gateway" }),
		];
		const seenUrls: string[] = [];

		const client = new PlainSyncClient(
			{ serverUrl: "https://sync.example.com", localUrl: "", token: "tok" },
			async (req) => {
				seenUrls.push(req.url);
				const next = responses.shift();
				assert.ok(next);
				return next;
			},
			clock.timers,
		);

		const r200 = await client.waitChanges(4, 25, 1000);
		assert.equal(r200.kind, "changes");
		if (r200.kind === "changes") {
			assert.equal(r200.response.next_seq, 5);
			assert.equal(r200.response.entries[0].path, "note.md");
		}
		assert.equal(
			seenUrls[0],
			"https://sync.example.com/api/v1/wait?since=4&timeout=25&limit=1000",
		);

		const r204 = await client.waitChanges(5, 25);
		assert.deepEqual(r204, { kind: "timeout" });

		const r404 = await client.waitChanges(5, 25);
		assert.deepEqual(r404, { kind: "unsupported" });

		await assert.rejects(
			() => client.waitChanges(5, 25),
			(err: unknown) =>
				err instanceof PlainSyncApiError &&
				err.status === 502 &&
				isTransientNetworkError(err),
		);
	});
});

void describe("Adaptive transfer concurrency and file size limit", () => {
	void it("caps small files (<= 5 MiB) to 6 on desktop and 3 on mobile, and runs > 5 MiB sequentially", async () => {
		const items = [
			...Array.from({ length: 10 }, (_, i) => ({
				id: `small-${i}`,
				size: i === 0 ? SMALL_FILE_THRESHOLD_BYTES : 1024,
			})),
			{ id: "large-1", size: SMALL_FILE_THRESHOLD_BYTES + 1 },
			{ id: "large-2", size: SMALL_FILE_THRESHOLD_BYTES + 2 * 1024 * 1024 },
		];

		for (const isMobile of [false, true]) {
			const expectedCap = isMobile ? 3 : 6;
			let inFlightSmall = 0;
			let maxSmall = 0;
			let inFlightLarge = 0;
			let maxLarge = 0;
			let largeStartedWhileSmallRunning = false;
			const completedLargeOrder: string[] = [];

			await runAdaptiveTransfers(
				items,
				(item) => item.size,
				isMobile,
				async (item) => {
					const isLarge = item.size > SMALL_FILE_THRESHOLD_BYTES;
					if (isLarge) {
						if (inFlightSmall > 0) {
							largeStartedWhileSmallRunning = true;
						}
						inFlightLarge++;
						maxLarge = Math.max(maxLarge, inFlightLarge);
						await new Promise((r) => setTimeout(r, 10));
						completedLargeOrder.push(item.id);
						inFlightLarge--;
					} else {
						inFlightSmall++;
						maxSmall = Math.max(maxSmall, inFlightSmall);
						await new Promise((r) => setTimeout(r, 10));
						inFlightSmall--;
					}
				},
			);

			assert.equal(maxSmall, expectedCap, `isMobile=${String(isMobile)} small cap`);
			assert.equal(maxLarge, 1, `isMobile=${String(isMobile)} large cap must be 1`);
			assert.equal(largeStartedWhileSmallRunning, false);
			assert.deepEqual(completedLargeOrder, ["large-1", "large-2"]);
		}
	});

	void it("skips files larger than max_file_size_bytes without calling PUT or blocking other files", async () => {
		const maxBytes = 10 * 1024 * 1024;
		const files = [
			{ path: "notes/ok.md", size: 2048 },
			{ path: "media/huge.mp4", size: 25 * 1024 * 1024 },
			{ path: "notes/second.md", size: 4096 },
		];
		const uploaded: string[] = [];
		const skipped: string[] = [];

		await runAdaptiveTransfers(
			files,
			(f) => f.size,
			true,
			async (f) => {
				const err = checkUploadSizeLimit(f.path, f.size, maxBytes);
				if (err) {
					skipped.push(err);
					return;
				}
				uploaded.push(f.path);
			},
		);

		assert.deepEqual(uploaded.sort(), ["notes/ok.md", "notes/second.md"]);
		assert.equal(skipped.length, 1);
		assert.match(skipped[0], /media\/huge\.mp4: exceeds server file size limit \(10\.0 MiB\)/);
	});
});

void describe("Silent transient retry with backoff", () => {
	void it("retries transient network errors with 1.5s and 3s backoff and succeeds on 3rd attempt", async () => {
		const clock = makeFakeClock();
		const attemptTimes: number[] = [];
		let attempts = 0;

		const promise = runWithSilentRetry(
			async () => {
				attemptTimes.push(clock.timers.now());
				attempts++;
				if (attempts === 1) {
					throw new PlainSyncApiError("network", "offline");
				}
				if (attempts === 2) {
					throw new PlainSyncApiError("server", "bad gateway", { status: 502 });
				}
				return "synced";
			},
			{ timers: clock.timers },
		);

		await flushMicrotasks();
		assert.equal(attempts, 1);

		clock.advance(1499);
		await flushMicrotasks();
		assert.equal(attempts, 1);

		clock.advance(1);
		await flushMicrotasks();
		assert.equal(attempts, 2);

		clock.advance(2999);
		await flushMicrotasks();
		assert.equal(attempts, 2);

		clock.advance(1);
		const result = await promise;
		assert.equal(result, "synced");
		assert.equal(attempts, 3);
		assert.deepEqual(
			attemptTimes.map((t) => t - attemptTimes[0]),
			[0, 1500, 4500],
		);
	});

	void it("does not retry auth errors and stops retrying if cancelled during backoff", async () => {
		const clock = makeFakeClock();
		let authAttempts = 0;
		await assert.rejects(
			() =>
				runWithSilentRetry(
					async () => {
						authAttempts++;
						throw new PlainSyncApiError("auth", "unauthorized", { status: 401 });
					},
					{ timers: clock.timers },
				),
			(err: unknown) => err instanceof PlainSyncApiError && err.kind === "auth",
		);
		assert.equal(authAttempts, 1);

		let cancelled = false;
		let netAttempts = 0;
		const netPromise = runWithSilentRetry(
			async () => {
				netAttempts++;
				throw new PlainSyncApiError("timeout", "timed out");
			},
			{
				shouldCancel: () => cancelled,
				timers: clock.timers,
			},
		);
		await flushMicrotasks();
		assert.equal(netAttempts, 1);

		cancelled = true;
		clock.advance(1500);
		await assert.rejects(
			() => netPromise,
			(err: unknown) => err instanceof PlainSyncApiError && err.kind === "timeout",
		);
		assert.equal(netAttempts, 1);
	});
});

void describe("SyncLifecycleController /wait loop, fallback, and generation guard", () => {
	void it("handles 204 next round, 200 immediate sync, and 404 fallback to poll interval", async () => {
		const clock = makeFakeClock();
		const waitCalls: number[] = [];
		const waitQueue: Deferred<WaitChangesResult>[] = [];
		let syncCount = 0;
		let lastSeq = 10;

		const ctrl = new SyncLifecycleController(
			{
				canRun: () => true,
				getLastSeq: () => lastSeq,
				waitChanges: (since) => {
					waitCalls.push(since);
					const d = deferred<WaitChangesResult>();
					waitQueue.push(d);
					return d.promise;
				},
				triggerSync: () => {
					syncCount++;
					ctrl.onSyncStarted();
					lastSeq++;
					ctrl.onSyncFinished();
				},
			},
			{
				pollIntervalSeconds: 5,
				unsupportedRetryMs: 15_000,
				timers: clock.timers,
			},
		);

		ctrl.start();
		assert.deepEqual(waitCalls, [10]);

		// 204 No Content -> immediately starts next /wait round without triggering full sync.
		waitQueue.shift()?.resolve({ kind: "timeout" });
		await flushMicrotasks();
		assert.equal(syncCount, 0);
		assert.deepEqual(waitCalls, [10, 10]);

		// 200 OK -> triggers sync immediately, then starts next /wait with updated seq.
		waitQueue.shift()?.resolve({
			kind: "changes",
			response: { entries: [], next_seq: 11, has_more: false },
		});
		await flushMicrotasks();
		assert.equal(syncCount, 1);
		assert.deepEqual(waitCalls, [10, 10, 11]);

		// 404 Not Found -> falls back to poll interval (5s) and probes /wait again after 15s.
		waitQueue.shift()?.resolve({ kind: "unsupported" });
		await flushMicrotasks();
		assert.equal(ctrl.isInWaitFallback(), true);
		assert.equal(waitCalls.length, 3);

		clock.advance(5000);
		assert.equal(syncCount, 2);
		assert.equal(waitCalls.length, 3);

		clock.advance(5000);
		assert.equal(syncCount, 3);
		assert.equal(waitCalls.length, 3);

		// At t=15s fallback expires -> probes /wait again instead of regular poll.
		clock.advance(5000);
		assert.equal(ctrl.isInWaitFallback(), false);
		assert.equal(waitCalls.length, 4);

		ctrl.dispose();
	});

	void it("ignores stale /wait responses after hidden/offline/unload and debounces resume", async () => {
		const clock = makeFakeClock();
		const waitQueue: Deferred<WaitChangesResult>[] = [];
		const syncEvents: LifecycleTriggerOptions[] = [];
		let offlineCount = 0;

		const ctrl = new SyncLifecycleController(
			{
				canRun: () => true,
				getLastSeq: () => 1,
				waitChanges: () => {
					const d = deferred<WaitChangesResult>();
					waitQueue.push(d);
					return d.promise;
				},
				triggerSync: (opts: LifecycleTriggerOptions) => {
					syncEvents.push(opts);
					ctrl.onSyncStarted();
					ctrl.onSyncFinished();
				},
				onOffline: () => {
					offlineCount++;
				},
			},
			{
				pollIntervalSeconds: 5,
				resumeDebounceMs: 800,
				timers: clock.timers,
			},
		);

		ctrl.start();
		assert.equal(waitQueue.length, 1);
		const genBeforeHide = ctrl.getWaitGeneration();

		// App goes to background -> pauses and invalidates waitGeneration.
		ctrl.setHidden(true);
		assert.equal(ctrl.isPaused(), true);
		assert.ok(ctrl.getWaitGeneration() > genBeforeHide);

		// Stale 200 arrives while hidden -> must be ignored completely.
		waitQueue.shift()?.resolve({
			kind: "changes",
			response: { entries: [], next_seq: 2, has_more: false },
		});
		await flushMicrotasks();
		assert.equal(syncEvents.length, 0);
		assert.equal(waitQueue.length, 0);

		// Return to foreground -> waits 800ms debounce before syncing without resetting activeUrl.
		ctrl.setHidden(false);
		clock.advance(799);
		assert.equal(syncEvents.length, 0);
		clock.advance(1);
		assert.equal(syncEvents.length, 1);
		assert.equal(syncEvents[0].afterResume, true);
		assert.equal(syncEvents[0].resetActiveUrl, false);
		// After sync finishes, a fresh /wait is started.
		assert.equal(waitQueue.length, 1);

		// Network goes offline -> pauses, reports offline, ignores stale /wait error.
		const staleOnlineWait = waitQueue.shift();
		ctrl.setOnline(false);
		assert.equal(offlineCount, 1);
		staleOnlineWait?.reject(new PlainSyncApiError("network", "dropped"));
		await flushMicrotasks();
		assert.equal(ctrl.isInWaitFallback(), false);

		// Network back online -> debounced 800ms resume sync WITH resetActiveUrl = true.
		ctrl.setOnline(true);
		clock.advance(800);
		assert.equal(syncEvents.length, 2);
		assert.equal(syncEvents[1].afterResume, true);
		assert.equal(syncEvents[1].resetActiveUrl, true);
		assert.equal(waitQueue.length, 1);

		// Unload plugin -> invalidates waitGeneration and ignores late 200 response.
		const waitBeforeDispose = waitQueue.shift();
		ctrl.dispose();
		assert.equal(clock.pendingCount(), 0);
		waitBeforeDispose?.resolve({
			kind: "changes",
			response: { entries: [], next_seq: 9, has_more: false },
		});
		await flushMicrotasks();
		assert.equal(syncEvents.length, 2);
		assert.equal(waitQueue.length, 0);
	});

	void it("ignores stale waitGeneration even after resuming, and falls back on 502/network errors", async () => {
		const clock = makeFakeClock();
		const waitQueue: Deferred<WaitChangesResult>[] = [];
		let syncCount = 0;

		const ctrl = new SyncLifecycleController(
			{
				canRun: () => true,
				getLastSeq: () => 1,
				waitChanges: () => {
					const d = deferred<WaitChangesResult>();
					waitQueue.push(d);
					return d.promise;
				},
				triggerSync: () => {
					syncCount++;
					ctrl.onSyncStarted();
					ctrl.onSyncFinished();
				},
			},
			{
				pollIntervalSeconds: 5,
				resumeDebounceMs: 800,
				errorFallbackMs: 10_000,
				timers: clock.timers,
			},
		);

		ctrl.start();
		const staleWait = waitQueue.shift();
		ctrl.setHidden(true);
		ctrl.setHidden(false);
		clock.advance(800);
		assert.equal(syncCount, 1);
		assert.equal(waitQueue.length, 1);

		// Late 200 from the pre-hide generation arrives while foreground is active again -> must be ignored.
		staleWait?.resolve({
			kind: "changes",
			response: { entries: [], next_seq: 2, has_more: false },
		});
		await flushMicrotasks();
		assert.equal(syncCount, 1);
		assert.equal(waitQueue.length, 1);

		// Active /wait fails with 504 -> falls back to interval polling, then retries /wait after errorFallbackMs.
		waitQueue.shift()?.reject(new PlainSyncApiError("server", "gateway timeout", { status: 504 }));
		await flushMicrotasks();
		assert.equal(ctrl.isInWaitFallback(), true);

		clock.advance(5000);
		assert.equal(syncCount, 2);
		assert.equal(waitQueue.length, 0);

		clock.advance(5000);
		assert.equal(ctrl.isInWaitFallback(), false);
		assert.equal(waitQueue.length, 1);

		ctrl.dispose();
	});

	void it("triggers initial sync after saving/importing settings even when server vault is empty", async () => {
		const clock = makeFakeClock();
		const waitCalls: number[] = [];
		const waitQueue: Deferred<WaitChangesResult>[] = [];
		const syncEvents: LifecycleTriggerOptions[] = [];
		let hasCredentials = false;

		const ctrl = new SyncLifecycleController(
			{
				canRun: () => hasCredentials,
				getLastSeq: () => 0,
				waitChanges: (since) => {
					waitCalls.push(since);
					const d = deferred<WaitChangesResult>();
					waitQueue.push(d);
					return d.promise;
				},
				triggerSync: (opts) => {
					syncEvents.push(opts);
					ctrl.onSyncStarted();
					ctrl.onSyncFinished();
				},
			},
			{
				pollIntervalSeconds: 5,
				resumeDebounceMs: 800,
				timers: clock.timers,
			},
		);

		// Plugin loads without credentials: neither sync nor /wait starts.
		ctrl.start();
		assert.equal(syncEvents.length, 0);
		assert.equal(waitCalls.length, 0);

		// User imports config or finishes typing settings (rapid saves coalesce into one sync).
		hasCredentials = true;
		ctrl.onSettingsUpdated();
		clock.advance(400);
		ctrl.onSettingsUpdated();
		clock.advance(799);
		assert.equal(syncEvents.length, 0);
		assert.equal(waitCalls.length, 0);

		// After debounce: triggers initial sync first (pushing local files to empty server),
		// then starts /wait on seq 0.
		clock.advance(1);
		assert.equal(syncEvents.length, 1);
		assert.equal(syncEvents[0].afterResume, false);
		assert.deepEqual(waitCalls, [0]);

		// Empty server responds 204 on /wait -> continues waiting without extra syncs.
		waitQueue.shift()?.resolve({ kind: "timeout" });
		await flushMicrotasks();
		assert.equal(syncEvents.length, 1);
		assert.deepEqual(waitCalls, [0, 0]);

		// Settings change while hidden stays paused until returning to foreground.
		ctrl.setHidden(true);
		ctrl.onSettingsUpdated();
		clock.advance(2000);
		assert.equal(syncEvents.length, 1);

		ctrl.setHidden(false);
		clock.advance(800);
		assert.equal(syncEvents.length, 2);

		ctrl.dispose();
	});

	void it("forwards prefetched /wait ChangesResponse (including has_more) directly to triggerSync", async () => {
		const clock = makeFakeClock();
		const waitQueue: Deferred<WaitChangesResult>[] = [];
		const triggered: LifecycleTriggerOptions[] = [];
		let lastSeq = 20;

		const ctrl = new SyncLifecycleController(
			{
				canRun: () => true,
				getLastSeq: () => lastSeq,
				waitChanges: () => {
					const d = deferred<WaitChangesResult>();
					waitQueue.push(d);
					return d.promise;
				},
				triggerSync: (opts) => {
					triggered.push(opts);
					ctrl.onSyncStarted();
					lastSeq = 22;
					ctrl.onSyncFinished();
				},
			},
			{ pollIntervalSeconds: 5, timers: clock.timers },
		);

		ctrl.start();
		const payload = {
			entries: [
				{
					path: "notes/a.md",
					seq: 21,
					hash: "a".repeat(64),
					size: 10,
					mtime_ns: 0,
					deleted: false,
				},
			],
			next_seq: 21,
			has_more: true,
		};
		waitQueue.shift()?.resolve({ kind: "changes", response: payload });
		await flushMicrotasks();

		assert.equal(triggered.length, 1);
		assert.deepEqual(triggered[0].prefetchedChanges, { since: 20, response: payload });
		ctrl.dispose();
	});
});

void describe("DirtyPathTracker targeted sync and folder fallback", () => {
	void it("runs full scan on startup, targeted scan for file edits, falls back on folder events, and preserves dirty paths on abort", () => {
		const tracker = new DirtyPathTracker();
		assert.equal(tracker.needsFullScanNext(), true);

		// Startup pass consumes fullScan and clears the flag.
		const startup = tracker.consumeForPass(false);
		assert.equal(startup.fullScan, true);
		assert.equal(tracker.needsFullScanNext(), false);

		// Regular file edits stay targeted and survive backgrounding (tracker is not cleared on hide).
		tracker.recordFilePath("notes/a.md");
		tracker.recordFilePath("notes/b.md");
		const targeted = tracker.consumeForPass(false);
		assert.equal(targeted.fullScan, false);
		assert.deepEqual(Array.from(targeted.dirtyPaths).sort(), ["notes/a.md", "notes/b.md"]);

		// Aborted targeted pass restores its dirty paths alongside any new edits made during the pass.
		tracker.recordFilePath("notes/c.md");
		tracker.restoreAfterAbort(targeted);
		assert.deepEqual(
			Array.from(tracker.getDirtyPaths()).sort(),
			["notes/a.md", "notes/b.md", "notes/c.md"],
		);
		assert.equal(tracker.needsFullScanNext(), false);

		// Folder event forces fallback to full scan.
		tracker.recordFolderEvent();
		assert.equal(tracker.needsFullScanNext(), true);
		const afterFolder = tracker.consumeForPass(false);
		assert.equal(afterFolder.fullScan, true);
		assert.equal(tracker.needsFullScanNext(), false);

		// Aborting a full scan restores needsFullScan so recovery still does a full scan.
		tracker.restoreAfterAbort(afterFolder);
		assert.equal(tracker.needsFullScanNext(), true);
	});
});

void describe("resolveSyncOutcome conflict retention across empty runs", () => {
	void it("keeps existing conflict copies visible on subsequent clean empty runs until deleted from vault", () => {
		const conflictFile = "Notes/Plan (conflict-2026-05-20-143000-phone).md";

		// Pass 1: conflict copy created.
		const pass1 = resolveSyncOutcome({
			existingConflicts: [conflictFile],
			newConflictCount: 1,
			skippedErrors: [],
			dirCaseCollisionCount: 0,
			onlyDirCollisions: false,
			lastSeq: 10,
			nowMs: 1000,
			activeUrl: "https://sync.example.com",
			vaultId: "main",
			deviceName: "phone",
		});
		assert.equal(pass1.status.kind, "conflicts");
		assert.equal(pass1.status.summary, "Conflicts (1)");
		assert.deepEqual(pass1.status.conflicts, [conflictFile]);
		assert.match(pass1.notice.message, /1 conflict copy/);

		// Pass 2: clean empty run while conflict copy still exists -> NOT reset to Idle / [].
		const pass2 = resolveSyncOutcome({
			existingConflicts: [conflictFile],
			newConflictCount: 0,
			skippedErrors: [],
			dirCaseCollisionCount: 0,
			onlyDirCollisions: false,
			lastSeq: 10,
			nowMs: 2000,
			activeUrl: "https://sync.example.com",
			vaultId: "main",
			deviceName: "phone",
		});
		assert.equal(pass2.status.kind, "conflicts");
		assert.equal(pass2.status.summary, "Conflicts (1)");
		assert.deepEqual(pass2.status.conflicts, [conflictFile]);
		assert.match(pass2.status.detail, /1 conflict copy in vault/);
		assert.equal(pass2.notice.message, "Synced cleanly.");

		// Pass 3: skipped error alongside existing conflict copy preserves conflict list too.
		const pass3 = resolveSyncOutcome({
			existingConflicts: [conflictFile],
			newConflictCount: 0,
			skippedErrors: ["huge.bin: exceeds server file size limit (10.0 MiB)"],
			dirCaseCollisionCount: 0,
			onlyDirCollisions: false,
			lastSeq: 10,
			nowMs: 2500,
			activeUrl: "https://sync.example.com",
			vaultId: "main",
			deviceName: "phone",
		});
		assert.equal(pass3.status.kind, "error");
		assert.deepEqual(pass3.status.conflicts, [conflictFile]);

		// Pass 4: user deleted the conflict file -> status returns to Idle with empty conflicts.
		const pass4 = resolveSyncOutcome({
			existingConflicts: [],
			newConflictCount: 0,
			skippedErrors: [],
			dirCaseCollisionCount: 0,
			onlyDirCollisions: false,
			lastSeq: 11,
			nowMs: 3000,
			activeUrl: "https://sync.example.com",
			vaultId: "main",
			deviceName: "phone",
		});
		assert.equal(pass4.status.kind, "idle");
		assert.equal(pass4.status.summary, "Idle");
		assert.deepEqual(pass4.status.conflicts, []);
		assert.equal(pass4.notice.message, "Synced cleanly.");
	});
});

void describe("SyncLifecycleController manual pause and resume", () => {
	void it("stops /wait and suppresses hidden/online resume triggers while manually paused", async () => {
		const clock = makeFakeClock();
		const waitQueue: Deferred<WaitChangesResult>[] = [];
		const syncEvents: LifecycleTriggerOptions[] = [];

		const ctrl = new SyncLifecycleController(
			{
				canRun: () => true,
				getLastSeq: () => 5,
				waitChanges: () => {
					const d = deferred<WaitChangesResult>();
					waitQueue.push(d);
					return d.promise;
				},
				triggerSync: (opts) => {
					syncEvents.push(opts);
				},
			},
			{
				pollIntervalSeconds: 5,
				resumeDebounceMs: 800,
				timers: clock.timers,
			},
		);

		ctrl.start();
		assert.equal(waitQueue.length, 1);

		ctrl.setManualPaused(true);
		assert.equal(ctrl.isPaused(), true);
		assert.equal(ctrl.isManualPaused(), true);

		// Stale /wait resolving after manual pause is ignored.
		waitQueue.shift()?.resolve({
			kind: "changes",
			response: { entries: [], next_seq: 6, has_more: false },
		});
		await flushMicrotasks();
		assert.equal(syncEvents.length, 0);

		// Foreground/online transitions while manually paused do not trigger sync.
		ctrl.setHidden(true);
		ctrl.setHidden(false);
		ctrl.setOnline(false);
		ctrl.setOnline(true);
		clock.advance(5000);
		assert.equal(syncEvents.length, 0);

		// Resuming schedules a sync and allows /wait again.
		ctrl.setManualPaused(false);
		assert.equal(ctrl.isManualPaused(), false);
		assert.equal(ctrl.isPaused(), false);
		clock.advance(800);
		assert.equal(syncEvents.length, 1);

		ctrl.dispose();
	});
});

void describe("formatSyncActivityNotice", () => {
	void it("returns null for empty runs and concise directional counts for real transfers", () => {
		assert.equal(
			formatSyncActivityNotice({
				pushed: 0,
				pulled: 0,
				deletedLocal: 0,
				deletedRemote: 0,
				conflicts: 0,
			}),
			null,
		);
		assert.equal(
			formatSyncActivityNotice({
				pushed: 1,
				pulled: 0,
				deletedLocal: 0,
				deletedRemote: 0,
				conflicts: 0,
			}),
			"PlainSync ↑1",
		);
		assert.equal(
			formatSyncActivityNotice({
				pushed: 2,
				pulled: 3,
				deletedLocal: 1,
				deletedRemote: 1,
				conflicts: 1,
			}),
			"PlainSync ↑2 ↓3 −2 !1",
		);
	});
});

void describe("typing-idle debounce and fast resume full-scan cadence", () => {
	void it("waits for typing idle remainder during active typing and uses base delay otherwise", () => {
		// No recent typing -> standard 1000ms debounce.
		assert.equal(computeLocalDebounceMs(10_000, 0), 1000);
		assert.equal(computeLocalDebounceMs(10_000, 5_000), 1000);

		// Typed 500ms ago -> waits remaining 2000ms of 2500ms typing idle window.
		assert.equal(computeLocalDebounceMs(10_000, 9_500), 2000);

		// Typed 2200ms ago (Obsidian autosave fired right after pause) -> clamps to 500ms floor.
		assert.equal(computeLocalDebounceMs(10_000, 7_800), 500);
	});

	void it("skips full scan on quick resume and runs full scan again after interval or folder event", () => {
		const tracker = new DirtyPathTracker();
		assert.equal(tracker.shouldFullScanOnResume(1_000, 600_000), true);

		// Complete initial full scan at t=1_000.
		tracker.consumeForPass(true);
		tracker.markFullScanCompleted(1_000);

		// Quick app switch 2 minutes later -> targeted resume (no full scan).
		assert.equal(tracker.shouldFullScanOnResume(121_000, 600_000), false);

		// Resume after 10 minutes -> periodic full scan.
		assert.equal(tracker.shouldFullScanOnResume(601_000, 600_000), true);

		// Folder event forces full scan immediately even within the interval.
		tracker.markFullScanCompleted(601_000);
		assert.equal(tracker.shouldFullScanOnResume(605_000, 600_000), false);
		tracker.recordFolderEvent();
		assert.equal(tracker.shouldFullScanOnResume(605_000, 600_000), true);
	});
});
