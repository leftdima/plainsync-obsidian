import { isTransientNetworkError, type WaitChangesResult } from "./client.ts";
import {
	DEFAULT_WAIT_TIMEOUT_SECS,
	DESKTOP_TRANSFER_CONCURRENCY,
	LOCAL_DEBOUNCE_MS,
	MIN_POLL_INTERVAL_SECONDS,
	MOBILE_TRANSFER_CONCURRENCY,
	PERIODIC_FULL_SCAN_INTERVAL_MS,
	RESUME_DEBOUNCE_MS,
	SILENT_RETRY_DELAYS_MS,
	SMALL_FILE_THRESHOLD_BYTES,
	TYPING_IDLE_DEBOUNCE_MS,
	WAIT_ERROR_FALLBACK_MS,
	WAIT_UNSUPPORTED_RETRY_MS,
	type PrefetchedChanges,
	type SyncStatusInfo,
} from "./types.ts";

export interface LifecycleTimers {
	now: () => number;
	setTimeout: (fn: () => void, ms: number) => number;
	clearTimeout: (id: number) => void;
	setInterval: (fn: () => void, ms: number) => number;
	clearInterval: (id: number) => void;
}

export function defaultLifecycleTimers(): LifecycleTimers {
	return {
		now: () => Date.now(),
		setTimeout: (fn, ms) => window.setTimeout(fn, ms),
		clearTimeout: (id) => window.clearTimeout(id),
		setInterval: (fn, ms) => window.setInterval(fn, ms),
		clearInterval: (id) => window.clearInterval(id),
	};
}

export function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	}
	if (bytes >= 1024) {
		return `${(bytes / 1024).toFixed(1)} KiB`;
	}
	return `${bytes} B`;
}

export function checkUploadSizeLimit(
	path: string,
	sizeBytes: number,
	maxFileSizeBytes: number,
): string | null {
	if (maxFileSizeBytes > 0 && sizeBytes > maxFileSizeBytes) {
		return `${path}: exceeds server file size limit (${formatBytes(maxFileSizeBytes)})`;
	}
	return null;
}

export function getSmallFileConcurrency(isMobile: boolean): number {
	return isMobile ? MOBILE_TRANSFER_CONCURRENCY : DESKTOP_TRANSFER_CONCURRENCY;
}

/**
 * Runs transfer tasks with adaptive concurrency:
 * - small files (<= 5 MiB) run in a bounded pool (6 desktop / 3 mobile);
 * - large files (> 5 MiB) run strictly sequentially (concurrency = 1) to bound RAM usage.
 */
export async function runAdaptiveTransfers<T>(
	items: readonly T[],
	getSize: (item: T) => number,
	isMobile: boolean,
	worker: (item: T) => Promise<void>,
	shouldStop?: () => boolean,
): Promise<void> {
	if (items.length === 0) {
		return;
	}

	const small: T[] = [];
	const large: T[] = [];
	for (const item of items) {
		if (getSize(item) > SMALL_FILE_THRESHOLD_BYTES) {
			large.push(item);
		} else {
			small.push(item);
		}
	}

	if (small.length > 0) {
		const concurrency = Math.min(getSmallFileConcurrency(isMobile), small.length);
		let nextIndex = 0;
		let firstError: unknown;
		let hasError = false;

		const runWorker = async (): Promise<void> => {
			while (!hasError && !shouldStop?.()) {
				const idx = nextIndex++;
				if (idx >= small.length) {
					return;
				}
				try {
					await worker(small[idx]);
				} catch (err) {
					if (!hasError) {
						hasError = true;
						firstError = err;
					}
					return;
				}
			}
		};

		await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
		if (hasError) {
			throw firstError;
		}
	}

	for (const item of large) {
		if (shouldStop?.()) {
			return;
		}
		await worker(item);
	}
}

export interface SilentRetryOptions {
	delaysMs?: readonly number[];
	shouldRetry?: (err: unknown) => boolean;
	shouldCancel?: () => boolean;
	timers?: Pick<LifecycleTimers, "setTimeout" | "clearTimeout">;
}

/**
 * Retries transient network errors silently with backoff delays (default 1.5s, 3s).
 * Cancels immediately if `shouldCancel()` becomes true before or during backoff.
 */
export async function runWithSilentRetry<T>(
	operation: () => Promise<T>,
	opts: SilentRetryOptions = {},
): Promise<T> {
	const delays = opts.delaysMs ?? SILENT_RETRY_DELAYS_MS;
	const shouldRetry = opts.shouldRetry ?? isTransientNetworkError;
	const shouldCancel = opts.shouldCancel;
	const timers = opts.timers ?? defaultLifecycleTimers();

	for (let attempt = 0; ; attempt++) {
		try {
			return await operation();
		} catch (err) {
			if (attempt >= delays.length || !shouldRetry(err) || shouldCancel?.()) {
				throw err;
			}
			const delayMs = delays[attempt];
			let timerId: number | null = null;
			await new Promise<void>((resolve) => {
				timerId = timers.setTimeout(() => {
					timerId = null;
					resolve();
				}, delayMs);
			});
			if (timerId !== null) {
				timers.clearTimeout(timerId);
			}
			if (shouldCancel?.()) {
				throw err;
			}
		}
	}
}

export interface LifecycleTriggerOptions {
	afterResume?: boolean;
	resetActiveUrl?: boolean;
	prefetchedChanges?: PrefetchedChanges;
}

export interface SyncLifecycleHooks {
	canRun: () => boolean;
	getLastSeq: () => number;
	waitChanges: (since: number, timeoutSecs: number) => Promise<WaitChangesResult>;
	triggerSync: (opts: LifecycleTriggerOptions) => void;
	onOffline?: () => void;
	onWaitFallback?: (reason: string, err?: unknown) => void;
}

export interface SyncLifecycleOptions {
	pollIntervalSeconds: number;
	initialHidden?: boolean;
	initialOnline?: boolean;
	initialManualPaused?: boolean;
	waitTimeoutSecs?: number;
	resumeDebounceMs?: number;
	unsupportedRetryMs?: number;
	errorFallbackMs?: number;
	timers?: LifecycleTimers;
}

/**
 * Coordinates foreground `/api/v1/wait` long-polling, fallback interval polling,
 * and mobile/desktop background/offline pause + debounced resume.
 */
export class SyncLifecycleController {
	private readonly hooks: SyncLifecycleHooks;
	private readonly timers: LifecycleTimers;
	private readonly waitTimeoutSecs: number;
	private readonly resumeDebounceMs: number;
	private readonly unsupportedRetryMs: number;
	private readonly errorFallbackMs: number;

	private pollIntervalSeconds: number;
	private hidden: boolean;
	private online: boolean;
	private manualPaused: boolean;
	private disposed = false;

	private waitGeneration = 0;
	private waitInFlight = false;
	private waitFallbackUntil = 0;

	private resumeTimer: number | null = null;
	private pendingResumeAfterResume = false;
	private pendingResetActiveUrl = false;
	private pollTimer: number | null = null;

	constructor(hooks: SyncLifecycleHooks, opts: SyncLifecycleOptions) {
		this.hooks = hooks;
		this.timers = opts.timers ?? defaultLifecycleTimers();
		this.pollIntervalSeconds = Math.max(
			MIN_POLL_INTERVAL_SECONDS,
			Math.floor(opts.pollIntervalSeconds || MIN_POLL_INTERVAL_SECONDS),
		);
		this.hidden = opts.initialHidden ?? false;
		this.online = opts.initialOnline ?? true;
		this.manualPaused = opts.initialManualPaused ?? false;
		this.waitTimeoutSecs = opts.waitTimeoutSecs ?? DEFAULT_WAIT_TIMEOUT_SECS;
		this.resumeDebounceMs = opts.resumeDebounceMs ?? RESUME_DEBOUNCE_MS;
		this.unsupportedRetryMs = opts.unsupportedRetryMs ?? WAIT_UNSUPPORTED_RETRY_MS;
		this.errorFallbackMs = opts.errorFallbackMs ?? WAIT_ERROR_FALLBACK_MS;
	}

	isPaused(): boolean {
		return this.disposed || this.hidden || !this.online || this.manualPaused;
	}

	isHidden(): boolean {
		return this.hidden;
	}

	isOffline(): boolean {
		return !this.online;
	}

	isManualPaused(): boolean {
		return this.manualPaused;
	}

	setManualPaused(paused: boolean): void {
		if (this.disposed || this.manualPaused === paused) {
			return;
		}
		this.manualPaused = paused;
		if (paused) {
			this.pauseActivity();
			return;
		}
		if (!this.hidden && this.online) {
			this.scheduleResumeSync(false, false);
		}
	}

	getWaitGeneration(): number {
		return this.waitGeneration;
	}

	isInWaitFallback(): boolean {
		return this.timers.now() < this.waitFallbackUntil;
	}

	start(): void {
		if (!this.isPaused()) {
			this.ensureActivity();
		}
	}

	setHidden(hidden: boolean): void {
		if (this.disposed) {
			return;
		}
		if (hidden) {
			this.hidden = true;
			this.pauseActivity();
			return;
		}
		const wasHidden = this.hidden;
		this.hidden = false;
		if (wasHidden && this.online && !this.manualPaused) {
			this.scheduleResumeSync(true, false);
		}
	}

	setOnline(online: boolean): void {
		if (this.disposed) {
			return;
		}
		if (!online) {
			this.online = false;
			this.pauseActivity();
			this.hooks.onOffline?.();
			return;
		}
		const wasOffline = !this.online;
		this.online = true;
		if (wasOffline && !this.hidden && !this.manualPaused) {
			this.scheduleResumeSync(true, true);
		}
	}

	updatePollInterval(seconds: number): void {
		this.pollIntervalSeconds = Math.max(
			MIN_POLL_INTERVAL_SECONDS,
			Math.floor(seconds || MIN_POLL_INTERVAL_SECONDS),
		);
		if (this.pollTimer !== null) {
			this.stopPolling();
			if (!this.isPaused()) {
				this.startPolling();
			}
		}
	}

	onSettingsUpdated(): void {
		if (this.disposed) {
			return;
		}
		this.waitFallbackUntil = 0;
		this.pauseActivity();
		if (!this.isPaused()) {
			this.scheduleResumeSync(false, false);
		}
	}

	onSyncStarted(): void {
		// Invalidate any in-flight /wait response so it cannot trigger a redundant sync later.
		this.waitGeneration++;
		this.waitInFlight = false;
		this.stopPolling();
	}

	onSyncFinished(retryLater = false): void {
		if (this.isPaused() || this.resumeTimer !== null) {
			return;
		}
		if (retryLater) {
			this.waitFallbackUntil = Math.max(
				this.waitFallbackUntil,
				this.timers.now() + this.errorFallbackMs,
			);
		}
		this.ensureActivity();
	}

	dispose(): void {
		this.disposed = true;
		this.pauseActivity();
	}

	private pauseActivity(): void {
		this.waitGeneration++;
		this.waitInFlight = false;
		this.pendingResumeAfterResume = false;
		this.pendingResetActiveUrl = false;
		this.clearResumeTimer();
		this.stopPolling();
	}

	private scheduleResumeSync(afterResume = true, resetActiveUrl = false): void {
		this.pendingResumeAfterResume ||= afterResume;
		this.pendingResetActiveUrl ||= resetActiveUrl;
		this.clearResumeTimer();
		this.resumeTimer = this.timers.setTimeout(() => {
			this.resumeTimer = null;
			const nextAfterResume = this.pendingResumeAfterResume;
			const nextResetActiveUrl = this.pendingResetActiveUrl;
			this.pendingResumeAfterResume = false;
			this.pendingResetActiveUrl = false;
			if (this.isPaused()) {
				return;
			}
			if (this.hooks.canRun()) {
				this.hooks.triggerSync({
					afterResume: nextAfterResume,
					resetActiveUrl: nextResetActiveUrl,
				});
			} else {
				this.ensureActivity();
			}
		}, this.resumeDebounceMs);
	}

	private clearResumeTimer(): void {
		if (this.resumeTimer !== null) {
			this.timers.clearTimeout(this.resumeTimer);
			this.resumeTimer = null;
		}
	}

	private ensureActivity(): void {
		if (this.isPaused() || !this.hooks.canRun()) {
			return;
		}
		if (this.timers.now() >= this.waitFallbackUntil) {
			this.stopPolling();
			this.startWaitRound();
		} else {
			this.startPolling();
		}
	}

	private startWaitRound(): void {
		if (this.isPaused() || !this.hooks.canRun() || this.waitInFlight) {
			return;
		}
		const gen = ++this.waitGeneration;
		this.waitInFlight = true;
		void this.executeWaitRound(gen);
	}

	private async executeWaitRound(gen: number): Promise<void> {
		try {
			const since = this.hooks.getLastSeq();
			const result = await this.hooks.waitChanges(
				since,
				this.waitTimeoutSecs,
			);
			if (gen !== this.waitGeneration || this.isPaused()) {
				return;
			}
			this.waitInFlight = false;

			if (result.kind === "changes") {
				this.hooks.triggerSync({
					afterResume: false,
					prefetchedChanges: { since, response: result.response },
				});
				return;
			}
			if (result.kind === "timeout") {
				if (this.hooks.canRun()) {
					this.startWaitRound();
				}
				return;
			}

			// 404: server does not support /api/v1/wait yet; fall back to interval polling.
			this.waitFallbackUntil = this.timers.now() + this.unsupportedRetryMs;
			this.hooks.onWaitFallback?.("unsupported");
			this.startPolling();
		} catch (err) {
			if (gen !== this.waitGeneration || this.isPaused()) {
				return;
			}
			this.waitInFlight = false;
			this.waitFallbackUntil = this.timers.now() + this.errorFallbackMs;
			this.hooks.onWaitFallback?.("error", err);
			this.startPolling();
		}
	}

	private startPolling(): void {
		if (this.pollTimer !== null || this.isPaused()) {
			return;
		}
		this.pollTimer = this.timers.setInterval(() => {
			if (this.isPaused() || !this.hooks.canRun()) {
				return;
			}
			if (this.timers.now() >= this.waitFallbackUntil) {
				this.stopPolling();
				this.startWaitRound();
				return;
			}
			this.hooks.triggerSync({ afterResume: false });
		}, this.pollIntervalSeconds * 1000);
	}

	private stopPolling(): void {
		if (this.pollTimer !== null) {
			this.timers.clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
	}
}

export interface DirtyScanSnapshot {
	fullScan: boolean;
	dirtyPaths: Set<string>;
}

export const MIN_TYPING_REMAINDER_MS = 500;

/**
 * Computes the debounce delay for a local vault modification.
 * When the user was recently typing (`editor-change`), waits until `typingIdleMs`
 * have elapsed since the last keystroke instead of syncing mid-sentence.
 */
export function computeLocalDebounceMs(
	nowMs: number,
	lastEditorActivityAt: number,
	baseDelayMs = LOCAL_DEBOUNCE_MS,
	typingIdleMs = TYPING_IDLE_DEBOUNCE_MS,
): number {
	if (lastEditorActivityAt <= 0 || nowMs < lastEditorActivityAt) {
		return baseDelayMs;
	}
	const elapsed = nowMs - lastEditorActivityAt;
	if (elapsed >= typingIdleMs) {
		return baseDelayMs;
	}
	return Math.max(MIN_TYPING_REMAINDER_MS, typingIdleMs - elapsed);
}

/**
 * Tracks locally modified file paths between sync runs and falls back to full scan
 * on startup, folder events, settings changes, or after errors/aborts.
 */
export class DirtyPathTracker {
	private dirtyPaths = new Set<string>();
	private needsFullScan = true;
	private lastFullScanAt = 0;

	recordFilePath(nfcPath: string): void {
		if (nfcPath) {
			this.dirtyPaths.add(nfcPath);
		}
	}

	recordFolderEvent(): void {
		this.needsFullScan = true;
	}

	markFullScanNeeded(): void {
		this.needsFullScan = true;
	}

	markFullScanCompleted(nowMs: number): void {
		this.lastFullScanAt = nowMs;
	}

	shouldFullScanOnResume(
		nowMs: number,
		intervalMs = PERIODIC_FULL_SCAN_INTERVAL_MS,
	): boolean {
		if (this.needsFullScan || this.lastFullScanAt <= 0) {
			return true;
		}
		return nowMs - this.lastFullScanAt >= intervalMs;
	}

	needsFullScanNext(): boolean {
		return this.needsFullScan;
	}

	getDirtyPaths(): ReadonlySet<string> {
		return this.dirtyPaths;
	}

	consumeForPass(forceFullScan: boolean): DirtyScanSnapshot {
		const fullScan = forceFullScan || this.needsFullScan;
		const dirtyPaths = new Set(this.dirtyPaths);
		this.dirtyPaths.clear();
		if (fullScan) {
			this.needsFullScan = false;
		}
		return { fullScan, dirtyPaths };
	}

	restoreAfterAbort(snapshot: DirtyScanSnapshot, forceFullScan = false): void {
		for (const p of snapshot.dirtyPaths) {
			this.dirtyPaths.add(p);
		}
		if (forceFullScan || snapshot.fullScan) {
			this.needsFullScan = true;
		}
	}
}

export interface SyncActivityCounts {
	pushed: number;
	pulled: number;
	deletedLocal: number;
	deletedRemote: number;
	conflicts: number;
}

export function formatSyncActivityNotice(counts: SyncActivityCounts): string | null {
	const parts: string[] = [];
	if (counts.pushed > 0) {
		parts.push(`↑${counts.pushed}`);
	}
	if (counts.pulled > 0) {
		parts.push(`↓${counts.pulled}`);
	}
	const deleted = counts.deletedLocal + counts.deletedRemote;
	if (deleted > 0) {
		parts.push(`−${deleted}`);
	}
	if (counts.conflicts > 0) {
		parts.push(`!${counts.conflicts}`);
	}
	if (parts.length === 0) {
		return null;
	}
	return `PlainSync ${parts.join(" ")}`;
}

export interface SyncOutcomeInput {
	existingConflicts: string[];
	newConflictCount: number;
	skippedErrors: string[];
	dirCaseCollisionCount: number;
	onlyDirCollisions: boolean;
	lastSeq: number;
	nowMs: number;
	activeUrl: string | null;
	vaultId: string;
	deviceName: string;
}

export interface ResolvedSyncOutcome {
	status: SyncStatusInfo;
	notice: { message: string; duration?: number };
}

export function resolveSyncOutcome(input: SyncOutcomeInput): ResolvedSyncOutcome {
	const {
		existingConflicts,
		newConflictCount,
		skippedErrors,
		dirCaseCollisionCount,
		onlyDirCollisions,
		lastSeq,
		nowMs,
		activeUrl,
		vaultId,
		deviceName,
	} = input;

	if (skippedErrors.length > 0) {
		const detail = onlyDirCollisions
			? `Skipped ${dirCaseCollisionCount} ${dirCaseCollisionCount === 1 ? "file" : "files"} due to folder case conflicts.`
			: `Skipped ${skippedErrors.length} ${skippedErrors.length === 1 ? "file" : "files"} due to errors.`;
		return {
			status: {
				kind: "error",
				summary: `Error (${skippedErrors.length})`,
				detail,
				lastSyncAt: nowMs,
				activeUrl,
				vaultId,
				deviceName,
				lastSeq,
				conflicts: existingConflicts,
				skippedErrors,
			},
			notice: { message: detail, duration: 8000 },
		};
	}

	if (existingConflicts.length > 0) {
		const copyWord = (n: number) => (n === 1 ? "copy" : "copies");
		const detail = newConflictCount > 0
			? `Created ${newConflictCount} conflict ${copyWord(newConflictCount)}.`
			: `Synced cleanly (seq ${lastSeq}); ${existingConflicts.length} conflict ${copyWord(existingConflicts.length)} in vault.`;
		const noticeMessage = newConflictCount > 0
			? `Sync completed with ${newConflictCount} conflict ${copyWord(newConflictCount)}.`
			: "Synced cleanly.";
		return {
			status: {
				kind: "conflicts",
				summary: `Conflicts (${existingConflicts.length})`,
				detail,
				lastSyncAt: nowMs,
				activeUrl,
				vaultId,
				deviceName,
				lastSeq,
				conflicts: existingConflicts,
				skippedErrors: [],
			},
			notice: newConflictCount > 0 ? { message: noticeMessage, duration: 8000 } : { message: noticeMessage },
		};
	}

	return {
		status: {
			kind: "idle",
			summary: "Idle",
			detail: `Synced cleanly (seq ${lastSeq}).`,
			lastSyncAt: nowMs,
			activeUrl,
			vaultId,
			deviceName,
			lastSeq,
			conflicts: [],
			skippedErrors: [],
		},
		notice: { message: "Synced cleanly." },
	};
}
