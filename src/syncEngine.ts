import { type App, type Modal, Notice, Platform, TAbstractFile, TFolder } from "obsidian";
import {
	PlainSyncApiError,
	PlainSyncClient,
	isTransientNetworkError,
} from "./client.ts";
import { InitialSyncModal, MassDeleteModal } from "./modals.ts";
import {
	IgnoreMatcher,
	buildConflictPath,
	isHiddenPath,
	normalizeRelPath,
} from "./paths.ts";
import {
	expandTargetedPaths,
	formatDirCaseCollisionWarnings,
	hasDirCaseCollisionRisk,
	isMassDeleteTriggered,
	planSync,
	type SyncAction,
	type SyncPlan,
} from "./planner.ts";
import { sha256Hex } from "./sha256.ts";
import {
	DirtyPathTracker,
	SyncLifecycleController,
	checkUploadSizeLimit,
	computeLocalDebounceMs,
	formatSyncActivityNotice,
	resolveSyncOutcome,
	runAdaptiveTransfers,
	runWithSilentRetry,
	type DirtyScanSnapshot,
} from "./syncControl.ts";
import { createEmptySyncState } from "./syncState.ts";
import {
	LOCAL_DEBOUNCE_MS,
	TYPING_IDLE_DEBOUNCE_MS,
	type BaseEntry,
	type InitialSyncMode,
	type LocalFileEntry,
	type PlainSyncSettings,
	type PrefetchedChanges,
	type SyncState,
	type SyncStatusInfo,
} from "./types.ts";
import { type LocalScanResult, VaultFs } from "./vaultFs.ts";

export interface TriggerSyncOptions {
	manual?: boolean;
	fullRescan?: boolean;
	afterResume?: boolean;
	resetActiveUrl?: boolean;
	flushOnHide?: boolean;
	prefetchedChanges?: PrefetchedChanges;
}

export interface UpdateSettingsOptions {
	deferInitialSync?: boolean;
	effectiveToken?: string;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export class SyncEngine {
	private readonly app: App;
	private readonly client: PlainSyncClient;
	private readonly vaultFs: VaultFs;
	private readonly onStatusChange: (status: SyncStatusInfo) => void;

	private settings: PlainSyncSettings;
	private ignoreMatcher: IgnoreMatcher;
	private state: SyncState = createEmptySyncState();
	private recoveredFromCorruption = false;
	private stateLoaded = false;

	private unloaded = false;
	private syncing = false;
	private rerunRequested = false;
	private rerunManual = false;
	private rerunFullRescan = false;
	private rerunResetActiveUrl = false;
	private retryLater = false;
	private configRevision = 0;
	private awaitingUserAction = false;
	private hardBlockedReason: string | null = null;

	private debounceTimer: number | null = null;
	private lastEditorActivityAt = 0;
	private activeModal: Modal | null = null;
	private progressNotice: Notice | null = null;
	private activityToastEl: HTMLDivElement | null = null;
	private activityToastTimer: number | null = null;
	private lastProgressUpdateAt = 0;
	private lastProgressMessage = "";
	private readonly dirtyTracker = new DirtyPathTracker();
	private readonly lifecycle: SyncLifecycleController;
	private readonly retryTimers = new Map<number, () => void>();
	private persistPromise: Promise<void> | null = null;
	private persistPending = false;
	private persistFailed = false;

	private status: SyncStatusInfo = {
		kind: "idle",
		summary: "Idle",
		detail: "Not synced yet.",
		lastSyncAt: null,
		activeUrl: null,
		vaultId: null,
		deviceName: null,
		lastSeq: 0,
		conflicts: [],
		skippedErrors: [],
	};

	constructor(
		app: App,
		settings: PlainSyncSettings,
		client: PlainSyncClient,
		vaultFs: VaultFs,
		onStatusChange: (status: SyncStatusInfo) => void,
	) {
		this.app = app;
		this.settings = { ...settings };
		this.client = client;
		this.vaultFs = vaultFs;
		this.onStatusChange = onStatusChange;
		this.ignoreMatcher = new IgnoreMatcher(this.vaultFs.configDir, settings.ignorePatterns);
		this.lifecycle = new SyncLifecycleController(
			{
				canRun: () =>
					!this.unloaded &&
					!this.syncing &&
					!this.awaitingUserAction &&
					!this.hardBlockedReason &&
					this.client.hasCredentials(),
				getLastSeq: () => this.state.lastSeq,
				waitChanges: (since, timeoutSecs) => this.client.waitChanges(since, timeoutSecs),
				triggerSync: ({ afterResume, resetActiveUrl, prefetchedChanges }) => {
					void this.triggerSync({
						manual: false,
						afterResume,
						resetActiveUrl,
						prefetchedChanges,
					});
				},
				onOffline: () => {
					if (!this.hardBlockedReason) {
						this.updateStatus({
							kind: "offline",
							summary: "Offline",
							detail: "Network offline.",
							activeUrl: this.client.getActiveUrl(),
						});
					}
				},
				onWaitFallback: (reason, err) => {
					if (reason === "error") {
						this.client.invalidateInfoCache();
						if (isTransientNetworkError(err)) {
							this.client.resetActiveUrl();
						}
					}
					this.debug("Falling back from /wait to interval polling:", reason, err ?? "");
				},
			},
			{
				pollIntervalSeconds: settings.pollIntervalSeconds,
				initialHidden: typeof window !== "undefined" ? window.document.hidden : false,
				initialOnline: typeof navigator !== "undefined" ? navigator.onLine !== false : true,
				initialManualPaused: settings.paused,
			},
		);
	}

	async init(): Promise<void> {
		if (this.stateLoaded || this.unloaded) return;
		const loaded = await this.vaultFs.loadSyncState();
		if (this.stateLoaded || this.unloaded) {
			return;
		}
		this.state = loaded.state;
		this.recoveredFromCorruption = loaded.recoveredFromCorruption;
		this.stateLoaded = true;
		const existingConflicts = await this.vaultFs.listConflictFiles(
			this.ignoreMatcher,
			this.settings.syncHiddenFiles,
			Object.keys(this.state.base),
		);
		if (this.unloaded) return;
		if (this.settings.paused) {
			this.updateStatus({
				kind: "paused",
				summary: "Paused",
				vaultId: this.state.vaultId,
				deviceName: this.state.deviceName,
				lastSeq: this.state.lastSeq,
				conflicts: existingConflicts,
				detail: "Sync paused. Resume when ready.",
			});
			return;
		}
		this.updateStatus({
			kind: existingConflicts.length > 0 ? "conflicts" : "idle",
			summary: existingConflicts.length > 0 ? `Conflicts (${existingConflicts.length})` : "Idle",
			vaultId: this.state.vaultId,
			deviceName: this.state.deviceName,
			lastSeq: this.state.lastSeq,
			conflicts: existingConflicts,
			detail: this.recoveredFromCorruption
				? "Recovered from damaged sync state; ready to reconcile."
				: existingConflicts.length > 0
					? `${existingConflicts.length} conflict ${existingConflicts.length === 1 ? "copy" : "copies"} in vault.`
					: this.client.hasCredentials()
						? "Ready."
						: "Configure server URL and token in settings.",
		});
	}

	start(): void {
		if (this.unloaded || !this.client.hasCredentials()) {
			return;
		}
		if (this.lifecycle.isPaused()) {
			return;
		}
		void this.triggerSync({ manual: false });
	}

	getStatus(): SyncStatusInfo {
		return this.status;
	}

	getExpectedVaultUuid(): string | null {
		return this.state.vaultUuid;
	}

	isPaused(): boolean {
		return this.lifecycle.isManualPaused();
	}

	isInitialSyncNeeded(): boolean {
		return (
			this.state.initialSyncPending === true ||
			(this.state.lastSeq === 0 && Object.keys(this.state.base).length === 0)
		);
	}

	updateSettings(settings: PlainSyncSettings, opts: UpdateSettingsOptions = {}): void {
		const effectiveToken = opts.effectiveToken ?? settings.token;
		const rescan =
			settings.syncHiddenFiles !== this.settings.syncHiddenFiles ||
			JSON.stringify(settings.ignorePatterns) !== JSON.stringify(this.settings.ignorePatterns);
		const connectionChanged =
			settings.serverUrl !== this.settings.serverUrl ||
			settings.localUrl !== this.settings.localUrl ||
			settings.token !== this.settings.token ||
			settings.tokenSecretId !== this.settings.tokenSecretId;
		const pauseChanged = settings.paused !== this.settings.paused;
		this.configRevision++;
		this.cancelPendingRetryTimers();
		this.activeModal?.close();
		this.hideProgressNotice();
		this.rerunFullRescan ||= rescan;
		if (rescan || connectionChanged) {
			this.dirtyTracker.markFullScanNeeded();
		}
		this.settings = { ...settings };
		this.ignoreMatcher = new IgnoreMatcher(this.vaultFs.configDir, settings.ignorePatterns);
		this.client.updateConfig({
			serverUrl: settings.serverUrl,
			localUrl: settings.localUrl,
			token: effectiveToken,
		});
		this.client.invalidateInfoCache();
		this.hardBlockedReason = null;
		this.lifecycle.updatePollInterval(settings.pollIntervalSeconds);
		this.lifecycle.setManualPaused(settings.paused);

		if (settings.paused) {
			if (this.debounceTimer !== null) {
				window.clearTimeout(this.debounceTimer);
				this.debounceTimer = null;
			}
			if (!this.syncing) {
				this.client.cancelPending();
			}
			this.updateStatus({
				kind: "paused",
				summary: "Paused",
				detail: "Sync paused. Resume when ready.",
				activeUrl: this.client.getActiveUrl(),
			});
			return;
		}

		const deferInitial =
			this.client.hasCredentials() &&
			(!this.stateLoaded || this.isInitialSyncNeeded()) &&
			(Boolean(opts.deferInitialSync) || this.awaitingUserAction);
		if (deferInitial) {
			this.awaitingUserAction = true;
			this.updateStatus({
				kind: this.status.conflicts.length > 0 ? "conflicts" : "idle",
				summary: this.status.conflicts.length > 0 ? `Conflicts (${this.status.conflicts.length})` : "Idle",
				detail: "Configuration imported. Run sync when ready.",
				activeUrl: this.client.getActiveUrl(),
			});
			return;
		}

		this.awaitingUserAction = false;
		if (this.stateLoaded) {
			if (this.syncing && this.client.hasCredentials()) {
				this.rerunRequested = true;
			}
			if (pauseChanged && this.client.hasCredentials()) {
				void this.triggerSync({ manual: false });
				return;
			}
			this.lifecycle.onSettingsUpdated();
		}
	}

	handleVisibilityChange(hidden: boolean): void {
		if (this.unloaded) {
			return;
		}
		if (hidden) {
			this.lastEditorActivityAt = 0;
			const hasPendingLocalChanges =
				this.debounceTimer !== null || this.dirtyTracker.getDirtyPaths().size > 0;
			if (this.debounceTimer !== null) {
				window.clearTimeout(this.debounceTimer);
				this.debounceTimer = null;
			}
			this.activeModal?.close();
			this.hideProgressNotice();
			this.hideActivityToast();
			this.cancelPendingRetryTimers();
			this.lifecycle.setHidden(true);

			const shouldFlush =
				hasPendingLocalChanges &&
				!this.syncing &&
				this.stateLoaded &&
				this.client.hasCredentials() &&
				!this.lifecycle.isManualPaused() &&
				!this.lifecycle.isOffline() &&
				!this.awaitingUserAction &&
				!this.hardBlockedReason &&
				!this.isInitialSyncNeeded();
			if (shouldFlush) {
				void this.triggerSync({ flushOnHide: true });
			} else if (!this.syncing) {
				this.client.cancelPending();
			}
			return;
		}
		this.lifecycle.setHidden(false);
	}

	handleOnlineChange(online: boolean): void {
		if (this.unloaded) {
			return;
		}
		if (online) {
			this.client.resetActiveUrl();
		}
		if (!online && this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		if (!online) {
			this.activeModal?.close();
			this.hideProgressNotice();
			this.hideActivityToast();
			this.cancelPendingRetryTimers();
			if (!this.syncing) this.client.cancelPending();
		}
		this.lifecycle.setOnline(online);
	}

	handleEditorActivity(): void {
		if (this.unloaded || !this.client.hasCredentials()) {
			return;
		}
		this.lastEditorActivityAt = Date.now();
		if (this.debounceTimer !== null) {
			this.scheduleDebouncedSync(TYPING_IDLE_DEBOUNCE_MS);
		}
	}

	handleVaultEvent(file: TAbstractFile, oldPath?: string): void {
		if (this.unloaded || !this.client.hasCredentials()) {
			return;
		}
		const affectedPaths = oldPath ? [file.path, oldPath] : [file.path];
		if (file instanceof TFolder) {
			let relevant = false;
			for (const rawPath of affectedPaths) {
				const nfc = normalizeRelPath(rawPath);
				if (!nfc || this.ignoreMatcher.isDirIgnored(nfc)) {
					continue;
				}
				if (!this.settings.syncHiddenFiles && isHiddenPath(nfc)) {
					continue;
				}
				relevant = true;
			}
			if (!relevant) {
				return;
			}
			this.dirtyTracker.recordFolderEvent();
			this.scheduleDebouncedSync();
			return;
		}

		let relevant = false;
		for (const rawPath of affectedPaths) {
			const nfc = normalizeRelPath(rawPath);
			if (!nfc || this.ignoreMatcher.isIgnored(nfc)) {
				continue;
			}
			if (!this.settings.syncHiddenFiles && isHiddenPath(nfc)) {
				continue;
			}
			delete this.state.hashCache[nfc];
			this.dirtyTracker.recordFilePath(nfc);
			relevant = true;
		}
		if (!relevant) {
			return;
		}
		const delayMs = computeLocalDebounceMs(Date.now(), this.lastEditorActivityAt);
		this.scheduleDebouncedSync(delayMs);
	}

	scheduleDebouncedSync(delayMs = LOCAL_DEBOUNCE_MS): void {
		if (
			this.unloaded ||
			this.awaitingUserAction ||
			this.hardBlockedReason ||
			this.lifecycle.isPaused()
		) {
			return;
		}
		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
		}
		this.debounceTimer = window.setTimeout(() => {
			this.debounceTimer = null;
			if (
				!this.unloaded &&
				!this.awaitingUserAction &&
				!this.hardBlockedReason &&
				!this.lifecycle.isPaused()
			) {
				void this.triggerSync({ manual: false });
			}
		}, delayMs);
	}

	async triggerSync(opts: TriggerSyncOptions = {}): Promise<void> {
		if (this.unloaded) {
			return;
		}
		if (this.lifecycle.isManualPaused()) {
			if (opts.manual) {
				new Notice("PlainSync is paused. Resume sync first.");
			}
			return;
		}
		if (opts.flushOnHide) {
			if (this.lifecycle.isOffline() || this.awaitingUserAction || this.hardBlockedReason) {
				return;
			}
		} else if (!opts.manual && (this.lifecycle.isPaused() || this.awaitingUserAction || this.hardBlockedReason)) {
			return;
		}
		if (!this.stateLoaded) {
			try {
				await this.init();
			} catch {
				this.handleSyncError(new Error("Could not read the sync state."), Boolean(opts.manual));
				return;
			}
			if (this.unloaded || this.lifecycle.isManualPaused()) return;
		}

		if (opts.manual) {
			this.awaitingUserAction = false;
			if (this.debounceTimer !== null) {
				window.clearTimeout(this.debounceTimer);
				this.debounceTimer = null;
			}
		}

		if (!this.client.hasCredentials()) {
			this.updateStatus({
				kind: "idle",
				summary: "Idle",
				detail: "Server URL or access token is not configured.",
			});
			if (opts.manual) {
				new Notice("Configure server URL and access token in settings first.");
			}
			return;
		}

		if (this.syncing) {
			if (!opts.flushOnHide) {
				this.rerunRequested = true;
				if (opts.manual) {
					this.rerunManual = true;
				}
				if (opts.fullRescan) {
					this.rerunFullRescan = true;
				}
				if (opts.resetActiveUrl) {
					this.rerunResetActiveUrl = true;
				}
			}
			return;
		}

		this.syncing = true;
		this.lifecycle.onSyncStarted();
		let nextManual = Boolean(opts.manual);
		let nextFullRescan = Boolean(opts.fullRescan) || this.rerunFullRescan;
		let nextAfterResume = Boolean(opts.afterResume);
		let nextResetActiveUrl = Boolean(opts.resetActiveUrl) || this.rerunResetActiveUrl;
		let nextFlushOnHide = Boolean(opts.flushOnHide);
		let nextPrefetched = opts.prefetchedChanges;

		try {
			for (;;) {
				this.rerunRequested = false;
				this.rerunManual = false;
				this.rerunFullRescan = false;
				this.rerunResetActiveUrl = false;
				this.retryLater = false;

				await this.runSinglePassWithRetry(
					nextManual,
					nextFullRescan,
					nextAfterResume,
					nextResetActiveUrl,
					nextFlushOnHide,
					nextPrefetched,
				);

				if (
					this.unloaded ||
					!this.rerunRequested ||
					this.awaitingUserAction ||
					this.hardBlockedReason ||
					this.lifecycle.isManualPaused() ||
					(!this.rerunManual && this.lifecycle.isPaused())
				) {
					break;
				}
				nextManual = this.rerunManual;
				nextFullRescan = this.rerunFullRescan;
				nextAfterResume = false;
				nextResetActiveUrl = this.rerunResetActiveUrl;
				nextFlushOnHide = false;
				nextPrefetched = undefined;
			}
		} finally {
			this.syncing = false;
			if (!this.unloaded) {
				this.lifecycle.onSyncFinished(this.retryLater);
			}
		}
	}

	dispose(): void {
		this.unloaded = true;
		this.lifecycle.dispose();
		this.cancelPendingRetryTimers();
		this.hideProgressNotice();
		this.hideActivityToast();
		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		if (this.activeModal) {
			this.activeModal.close();
			this.activeModal = null;
		}
		this.client.cancelPending();
	}

	private cancelPendingRetryTimers(): void {
		for (const [id, cancel] of Array.from(this.retryTimers.entries())) {
			window.clearTimeout(id);
			this.retryTimers.delete(id);
			cancel();
		}
	}

	private async runSinglePassWithRetry(
		manual: boolean,
		fullRescan: boolean,
		afterResume: boolean,
		resetActiveUrl: boolean,
		flushOnHide: boolean,
		prefetchedChanges?: PrefetchedChanges,
	): Promise<void> {
		const allowSilentRetry = !flushOnHide && (!manual || afterResume);
		const revision = this.configRevision;
		const showErrorNotice = manual || (!flushOnHide && this.isInitialSyncNeeded());
		const isStopped = () =>
			this.unloaded ||
			revision !== this.configRevision ||
			this.lifecycle.isManualPaused() ||
			(flushOnHide ? this.lifecycle.isOffline() : (!manual && this.lifecycle.isPaused()));
		let firstAttempt = true;

		try {
			if (allowSilentRetry) {
				await runWithSilentRetry(
					async () => {
						const resetUrl = firstAttempt ? resetActiveUrl : true;
						const prefetched = firstAttempt ? prefetchedChanges : undefined;
						if (!firstAttempt) {
							this.client.invalidateInfoCache();
						}
						firstAttempt = false;
						await this.runSinglePass(manual, fullRescan, afterResume, resetUrl, flushOnHide, prefetched);
					},
					{
						shouldRetry: isTransientNetworkError,
						shouldCancel: isStopped,
						timers: {
							setTimeout: (fn, ms) => {
								const id = window.setTimeout(() => {
									this.retryTimers.delete(id);
									fn();
								}, ms);
								this.retryTimers.set(id, fn);
								return id;
							},
							clearTimeout: (id) => {
								window.clearTimeout(id);
								this.retryTimers.delete(id);
							},
						},
					},
				);
			} else {
				await this.runSinglePass(manual, fullRescan, afterResume, resetActiveUrl, flushOnHide, prefetchedChanges);
			}
		} catch (err) {
			if (isStopped()) {
				return;
			}
			this.client.invalidateInfoCache();
			if (isTransientNetworkError(err)) {
				this.client.resetActiveUrl();
			}
			this.dirtyTracker.markFullScanNeeded();
			this.retryLater = true;
			if (!flushOnHide) {
				this.handleSyncError(err, showErrorNotice);
			}
		}
	}

	private async runSinglePass(
		manual: boolean,
		fullRescan: boolean,
		afterResume: boolean,
		resetUrlBeforeProbe: boolean,
		flushOnHide: boolean,
		prefetchedChanges?: PrefetchedChanges,
	): Promise<void> {
		const isInitialSync = this.isInitialSyncNeeded();
		if (flushOnHide && isInitialSync) {
			return;
		}
		const showProgress = !flushOnHide && (manual || isInitialSync);
		const revision = this.configRevision;
		const shouldStop = () =>
			this.unloaded ||
			revision !== this.configRevision ||
			this.lifecycle.isManualPaused() ||
			(flushOnHide ? this.lifecycle.isOffline() : (!manual && this.lifecycle.isPaused()));
		const skippedErrors: string[] = [];
		const conflicts: string[] = [];
		let stateDirty = this.persistFailed;
		let dirtySnapshot: DirtyScanSnapshot | null = null;
		let usedFullScan = false;
		let passCompleted = false;

		this.reportProgress(
			showProgress,
			fullRescan ? "Running full rescan..." : "Connecting to server...",
			true,
		);

		try {
			if (fullRescan || resetUrlBeforeProbe) {
				this.client.resetActiveUrl();
			}
			if (fullRescan) {
				this.state.hashCache = createEmptySyncState().hashCache;
				stateDirty = true;
			}

			// 1. Verify server reachability, protocol_version, and vault_uuid (cached per session).
			const info = await this.client.getInfo(this.state.vaultUuid, {
				useCache: !isInitialSync && !fullRescan,
			});
			if (shouldStop()) return;

			if (this.state.vaultUuid === null) {
				this.state.vaultUuid = info.vault_uuid;
				stateDirty = true;
			}
			if (this.state.vaultId !== info.vault_id) {
				this.state.vaultId = info.vault_id;
				stateDirty = true;
			}
			if (this.state.deviceName !== info.device) {
				this.state.deviceName = info.device;
				stateDirty = true;
			}

			this.hardBlockedReason = null;

			// 2. Fetch paginated remote delta (reusing /wait payload when available).
			const since = (isInitialSync || fullRescan) ? 0 : this.state.lastSeq;
			const initialPage =
				!isInitialSync &&
				!fullRescan &&
				prefetchedChanges &&
				prefetchedChanges.since === since
					? prefetchedChanges.response
					: undefined;
			if (!initialPage || initialPage.has_more) {
				this.reportProgress(showProgress, "Fetching remote changes...", true);
			}
			const changes = await this.client.getAllChanges(since, undefined, shouldStop, initialPage);
			if (shouldStop()) return;

			// Filter out remote paths that are ignored locally or hidden when hidden sync is disabled.
			for (const path of Array.from(changes.entries.keys())) {
				if (
					this.ignoreMatcher.isIgnored(path) ||
					(!this.settings.syncHiddenFiles && isHiddenPath(path))
				) {
					changes.entries.delete(path);
				}
			}

			// 3. Scan local files: targeted for ordinary incremental runs, full when required.
			const fullBase = new Map<string, BaseEntry>(
				Object.entries(this.state.base).filter(([path]) =>
					!this.ignoreMatcher.isIgnored(path) && (this.settings.syncHiddenFiles || !isHiddenPath(path)),
				),
			);
			const forceFull =
				isInitialSync ||
				manual ||
				fullRescan ||
				this.recoveredFromCorruption ||
				(afterResume && this.dirtyTracker.shouldFullScanOnResume(Date.now()));
			dirtySnapshot = this.dirtyTracker.consumeForPass(forceFull);
			usedFullScan =
				dirtySnapshot.fullScan ||
				hasDirCaseCollisionRisk(fullBase, changes.entries, dirtySnapshot.dirtyPaths);

			let scan: LocalScanResult = {
				files: new Map(),
				unreadablePaths: new Set(),
				skippedErrors: [],
				cacheChanged: false,
			};
			let planBase: Map<string, BaseEntry> = fullBase;
			let isTargeted = false;

			if (!usedFullScan) {
				const targetPaths = expandTargetedPaths(
					dirtySnapshot.dirtyPaths,
					changes.entries,
					fullBase,
				);
				if (targetPaths.size === 0) {
					planBase = new Map();
					isTargeted = true;
				} else {
					const targetedScan = await this.vaultFs.scanTargetPaths(
						targetPaths,
						this.ignoreMatcher,
						this.settings.syncHiddenFiles,
						this.state.hashCache,
						shouldStop,
					);
					if (shouldStop()) return;
					if (targetedScan.cacheChanged) {
						stateDirty = true;
					}
					if (targetedScan.needsFullScan) {
						usedFullScan = true;
					} else {
						scan = targetedScan;
						planBase = new Map();
						for (const p of targetPaths) {
							const entry = fullBase.get(p);
							if (entry) {
								planBase.set(p, entry);
							}
						}
						isTargeted = true;
					}
				}
			}

			if (usedFullScan) {
				if (flushOnHide) {
					return;
				}
				this.reportProgress(showProgress, "Scanning local files...", true);
				scan = await this.vaultFs.scanLocalFiles(
					this.ignoreMatcher,
					this.settings.syncHiddenFiles,
					this.state.hashCache,
					shouldStop,
					(done, total) => {
						this.reportProgress(
							showProgress,
							`Scanning local files (${done}/${total})...`,
							done === 0 || done === total,
						);
					},
				);
				if (shouldStop()) return;
			}

			if (scan.cacheChanged) {
				stateDirty = true;
			}
			skippedErrors.push(...scan.skippedErrors);

			const deviceName = info.device || this.state.deviceName || "device";
			const now = new Date();
			let plan: SyncPlan;

			// 4. Plan sync (with initial confirmation modal if connecting to a non-empty local vault).
			if (isInitialSync) {
				if (scan.files.size === 0) {
					plan = planSync(scan.files, fullBase, changes.entries, {
						isInitialSync: true,
						initialMode: "merge",
						deviceName,
						now,
						unreadablePaths: scan.unreadablePaths,
					});
				} else {
					const mergePlan = planSync(scan.files, fullBase, changes.entries, {
						isInitialSync: true,
						initialMode: "merge",
						deviceName,
						now,
						unreadablePaths: scan.unreadablePaths,
					});
					const matchPlan = planSync(scan.files, fullBase, changes.entries, {
						isInitialSync: true,
						initialMode: "match_server",
						deviceName,
						now,
						unreadablePaths: scan.unreadablePaths,
					});

					this.hideProgressNotice();
					const chosenMode = await this.askInitialSyncMode(
						info.vault_id,
						deviceName,
						mergePlan,
						matchPlan,
					);
					if (shouldStop()) return;
					if (!chosenMode) {
						this.awaitingUserAction = true;
						if (stateDirty) {
							await this.persistState();
						}
						this.updateStatus({
							kind: this.status.conflicts.length > 0 ? "conflicts" : "idle",
							summary: this.status.conflicts.length > 0
								? `Conflicts (${this.status.conflicts.length})`
								: "Idle",
							detail: "Initial sync cancelled. Run sync when ready.",
							activeUrl: this.client.getActiveUrl(),
							vaultId: info.vault_id,
							deviceName,
							lastSeq: this.state.lastSeq,
						});
						return;
					}
					plan = chosenMode === "merge" ? mergePlan : matchPlan;
					if (chosenMode === "match_server" && !this.state.initialSyncPending) {
						this.state.initialSyncPending = true;
						stateDirty = true;
					}
				}
			} else {
				plan = planSync(scan.files, planBase, changes.entries, {
					isInitialSync: false,
					deviceName,
					now,
					unreadablePaths: scan.unreadablePaths,
					...(isTargeted
						? {
							massDeleteTotalCount: fullBase.size,
							existingPaths: fullBase.keys(),
						}
						: {}),
				});
			}

			// 5. Confirm bulk deletions in either direction (always relative to full vault size).
			const localTotalForFuse = isTargeted ? fullBase.size : scan.files.size;
			const deletions = [
				{
					destination: "local vault",
					triggered: plan.massDeleteTriggered,
					total: localTotalForFuse,
					actions: plan.actions.filter((a) => a.type === "delete_local" ||
						(a.type === "conflict" && a.conflictKind === "edit_delete")),
				},
				{
					destination: "server vault",
					triggered: isMassDeleteTriggered(fullBase.size, plan.summary.deleteRemote),
					total: fullBase.size,
					actions: plan.actions.filter((a) => a.type === "delete_remote"),
				},
			];
			for (const { destination, triggered, total, actions } of deletions) {
				if (!triggered) continue;
				if (flushOnHide) {
					return;
				}
				this.hideProgressNotice();
				const allowed = await this.askMassDeleteConfirmation(
					destination,
					total,
					actions.map((a) => a.path),
				);
				if (shouldStop()) return;
				if (!allowed) {
					this.awaitingUserAction = true;
					if (stateDirty) {
						await this.persistState();
					}
					this.updateStatus({
						kind: "error",
						summary: "Error",
						detail: `Mass deletion paused (${actions.length} files). Run sync to review again.`,
						activeUrl: this.client.getActiveUrl(),
						vaultId: info.vault_id,
						deviceName,
						lastSeq: this.state.lastSeq,
					});
					return;
				}
			}

			const collisionWarnings = formatDirCaseCollisionWarnings(plan.dirCaseCollisions);
			for (const warning of collisionWarnings) {
				this.debug(warning);
				skippedErrors.push(warning);
			}

			this.debug(
				"Sync plan:",
				`targeted=${String(isTargeted)}`,
				`matched=${plan.summary.matched}`,
				`pull=${plan.summary.pull}`,
				`push=${plan.summary.push}`,
				`conflicts=${plan.summary.conflicts}`,
				`deleteLocal=${plan.summary.deleteLocal}`,
				`deleteRemote=${plan.summary.deleteRemote}`,
				`skippedDirCollisions=${plan.summary.skippedDirCollisions}`,
			);

			// 6. Apply matched/pruned noops in memory first (persisted once before transfers).
			for (const action of plan.actions) {
				if (action.type !== "noop") continue;
				if (action.matched && action.remoteHash) {
					const seq = action.remoteSeq ?? changes.nextSeq;
					const previous = this.state.base[action.path];
					if (previous?.hash !== action.remoteHash || previous.seq !== seq) {
						this.state.base[action.path] = { hash: action.remoteHash, seq };
						stateDirty = true;
					}
				} else if (action.pruneBase && this.state.base[action.path]) {
					delete this.state.base[action.path];
					stateDirty = true;
				}
			}
			if (stateDirty) {
				await this.persistState();
				stateDirty = false;
			}

			// Build live case-insensitive path set for runtime 409 conflict path generation.
			const existingPathsLower = new Set<string>();
			if (isTargeted) {
				for (const p of fullBase.keys()) {
					existingPathsLower.add(p.toLowerCase());
				}
			}
			for (const p of scan.files.keys()) {
				existingPathsLower.add(p.toLowerCase());
			}
			for (const [p, entry] of changes.entries.entries()) {
				if (!entry.deleted && entry.hash) {
					existingPathsLower.add(p.toLowerCase());
				}
			}
			for (const a of plan.actions) {
				if (a.conflictPath) {
					existingPathsLower.add(a.conflictPath.toLowerCase());
				}
			}

			// 7. Execute planned actions in strict order:
			// `delete_local` / `edit_delete` -> `edit_edit` -> adaptive `pull` -> `delete_remote` -> adaptive `push`.
			let remoteDeltaComplete = true;
			for (const p of scan.unreadablePaths) {
				if (changes.entries.has(p)) {
					remoteDeltaComplete = false;
				}
			}
			for (const c of plan.dirCaseCollisions) {
				if (changes.entries.has(c.path)) {
					remoteDeltaComplete = false;
				}
			}

			const activity = {
				pushed: 0,
				pulled: 0,
				deletedLocal: 0,
				deletedRemote: 0,
			};

			const runOneAction = async (action: SyncAction): Promise<void> => {
				if (shouldStop()) return;
				const errorsBefore = skippedErrors.length;
				const outcome = await this.executeAction(
					action,
					scan.files.get(action.path),
					deviceName,
					info.max_file_size_bytes,
					existingPathsLower,
					conflicts,
					skippedErrors,
					shouldStop,
				);

				if (outcome.stateChanged) {
					this.schedulePersistState();
				}
				if (outcome.remoteIncomplete) {
					remoteDeltaComplete = false;
				}
				if (outcome.requestRerun) {
					delete this.state.hashCache[action.path];
					this.dirtyTracker.recordFilePath(action.path);
					skippedErrors.push(`${action.path}: File changed or is busy. Sync will retry.`);
					this.retryLater = true;
				} else if (!outcome.remoteIncomplete && skippedErrors.length === errorsBefore) {
					if (action.type === "push") activity.pushed++;
					else if (action.type === "pull") activity.pulled++;
					else if (action.type === "delete_local") activity.deletedLocal++;
					else if (action.type === "delete_remote") activity.deletedRemote++;
				}
			};

			const deleteLocalAndEditDelete = plan.actions.filter(
				(a) =>
					a.type === "delete_local" ||
					(a.type === "conflict" && a.conflictKind === "edit_delete"),
			);
			const editEditConflicts = plan.actions.filter(
				(a) => a.type === "conflict" && a.conflictKind === "edit_edit",
			);
			const pullActions = plan.actions.filter((a) => a.type === "pull");
			const deleteRemoteActions = plan.actions.filter((a) => a.type === "delete_remote");
			const pushActions = plan.actions.filter((a) => a.type === "push");

			const runSequentialPhase = async (items: SyncAction[], label: string): Promise<void> => {
				if (items.length === 0) return;
				let done = 0;
				const total = items.length;
				this.reportProgress(showProgress, `${label} (0/${total})...`, true);
				for (const action of items) {
					if (shouldStop()) return;
					await runOneAction(action);
					done++;
					this.reportProgress(showProgress, `${label} (${done}/${total})...`, done === total);
				}
			};

			const runTransferPhase = async (
				items: SyncAction[],
				label: string,
				getSize: (action: SyncAction) => number,
			): Promise<void> => {
				if (items.length === 0) return;
				let done = 0;
				const total = items.length;
				this.reportProgress(showProgress, `${label} (0/${total})...`, true);
				await runAdaptiveTransfers(
					items,
					getSize,
					Platform.isMobile,
					async (action) => {
						await runOneAction(action);
						done++;
						this.reportProgress(showProgress, `${label} (${done}/${total})...`, done === total);
					},
					shouldStop,
				);
			};

			try {
				await runSequentialPhase(deleteLocalAndEditDelete, "Moving local files to trash");
				if (shouldStop()) return;
				await runSequentialPhase(editEditConflicts, "Saving conflict copies");
				if (shouldStop()) return;
				await runTransferPhase(
					pullActions,
					"Downloading files",
					(action) => changes.entries.get(action.path)?.size ?? 0,
				);
				if (shouldStop()) return;
				await runSequentialPhase(deleteRemoteActions, "Removing deleted files on server");
				if (shouldStop()) return;
				await runTransferPhase(
					pushActions,
					"Uploading files",
					(action) => scan.files.get(action.path)?.size ?? 0,
				);
			} finally {
				await this.flushPersistState();
			}
			if (shouldStop()) return;

			this.retryLater ||= !remoteDeltaComplete || skippedErrors.length > 0;
			if (!remoteDeltaComplete || skippedErrors.length > 0) {
				this.dirtyTracker.markFullScanNeeded();
			}

			if (remoteDeltaComplete && this.state.initialSyncPending) {
				delete this.state.initialSyncPending;
				stateDirty = true;
			}

			// 8. Advance lastSeq ONLY after the complete remote delta has been applied cleanly.
			if (remoteDeltaComplete && changes.nextSeq > this.state.lastSeq) {
				const previousSeq = this.state.lastSeq;
				this.state.lastSeq = changes.nextSeq;
				try {
					await this.persistState();
				} catch (err) {
					this.state.lastSeq = previousSeq;
					throw err;
				}
			}
			if (isInitialSync && remoteDeltaComplete) {
				this.recoveredFromCorruption = false;
			}
			if (
				isInitialSync &&
				!remoteDeltaComplete &&
				(this.state.initialSyncPending ||
					(Object.keys(this.state.base).length === 0 && this.state.lastSeq === 0))
			) {
				this.awaitingUserAction = true;
			}
			if (stateDirty) {
				await this.persistState();
			}

			const extraHiddenConflictCandidates = new Set<string>([
				...conflicts,
				...this.status.conflicts,
				...Object.keys(this.state.base),
				...scan.files.keys(),
			]);
			const existingConflicts = await this.vaultFs.listConflictFiles(
				this.ignoreMatcher,
				this.settings.syncHiddenFiles,
				extraHiddenConflictCandidates,
			);
			if (shouldStop()) return;

			const outcome = resolveSyncOutcome({
				existingConflicts,
				newConflictCount: conflicts.length,
				skippedErrors,
				dirCaseCollisionCount: plan.dirCaseCollisions.length,
				onlyDirCollisions:
					plan.dirCaseCollisions.length > 0 &&
					skippedErrors.length === collisionWarnings.length,
				lastSeq: this.state.lastSeq,
				nowMs: Date.now(),
				activeUrl: this.client.getActiveUrl(),
				vaultId: info.vault_id,
				deviceName,
			});

			const activityNotice = formatSyncActivityNotice({
				...activity,
				conflicts: conflicts.length,
			});
			passCompleted = true;
			if (usedFullScan) {
				this.dirtyTracker.markFullScanCompleted(Date.now());
			}
			this.hideProgressNotice();
			this.updateStatus(outcome.status);
			if (showProgress) {
				if (skippedErrors.length === 0 && conflicts.length === 0 && activityNotice) {
					this.showActivityToast(activityNotice);
				} else {
					new Notice(outcome.notice.message, outcome.notice.duration);
				}
			} else if (!flushOnHide && this.settings.notifyOnSync && activityNotice) {
				this.showActivityToast(activityNotice);
			}
		} finally {
			this.hideProgressNotice();
			if (!passCompleted && dirtySnapshot) {
				this.dirtyTracker.restoreAfterAbort(dirtySnapshot, usedFullScan);
			}
		}
	}

	private async executeAction(
		action: SyncAction,
		localEntry: LocalFileEntry | undefined,
		deviceName: string,
		maxFileSizeBytes: number,
		existingPathsLower: Set<string>,
		conflicts: string[],
		skippedErrors: string[],
		shouldStop: () => boolean,
	): Promise<{ stateChanged: boolean; remoteIncomplete: boolean; requestRerun: boolean }> {
		const stopped = { stateChanged: false, remoteIncomplete: true, requestRerun: false };
		try {
			switch (action.type) {
				case "delete_local": {
					const res = await this.vaultFs.deleteLocalFile(
						action.path,
						localEntry,
						shouldStop,
					);
					if (res.changedConcurrently) {
						this.debug("Skipped delete_local due to concurrent local edit:", action.path);
						return { stateChanged: false, remoteIncomplete: true, requestRerun: true };
					}
					delete this.state.base[action.path];
					delete this.state.hashCache[action.path];
					return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
				}

				case "pull": {
					const downloaded = await this.client.downloadFile(action.path);
					if (shouldStop()) return stopped;
					if (action.remoteHash && downloaded.hash !== action.remoteHash) {
						// Server changed between changes poll and GET; rerun to reconcile cleanly.
						return { stateChanged: false, remoteIncomplete: true, requestRerun: true };
					}
					const writeRes = await this.vaultFs.writePulledFile(
						action.path,
						downloaded.data,
						downloaded.hash,
						localEntry,
						shouldStop,
					);
					if (writeRes.changedConcurrently) {
						this.debug("Skipped pull overwrite due to concurrent local edit:", action.path);
						return { stateChanged: false, remoteIncomplete: true, requestRerun: true };
					}
					this.state.base[action.path] = {
						hash: downloaded.hash,
						seq: action.remoteSeq ?? this.state.lastSeq,
					};
					delete this.state.hashCache[action.path];
					return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
				}

				case "conflict": {
					const conflictPath = action.conflictPath
						?? buildConflictPath(action.path, deviceName, new Date(), existingPathsLower);
					existingPathsLower.add(conflictPath.toLowerCase());

					if (action.conflictKind === "edit_delete") {
						const localBytes = await this.vaultFs.readLocalBytes(action.path, localEntry?.rawPath);
						if (shouldStop()) return stopped;
						if (!localEntry || sha256Hex(localBytes) !== localEntry.hash) {
							delete this.state.hashCache[action.path];
							return { ...stopped, requestRerun: true };
						}
						await this.vaultFs.writeConflictCopy(conflictPath, localBytes, shouldStop);
						if (shouldStop()) return stopped;
						const delRes = await this.vaultFs.deleteLocalFile(action.path, localEntry, shouldStop);
						if (delRes.changedConcurrently) {
							return { stateChanged: false, remoteIncomplete: true, requestRerun: true };
						}
						delete this.state.base[action.path];
						delete this.state.hashCache[action.path];
						conflicts.push(conflictPath);
						return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
					}

					// Download first so a network error cannot leave a stray conflict copy.
					const downloaded = await this.client.downloadFile(action.path);
					if (shouldStop()) return stopped;
					if (downloaded.hash !== action.remoteHash) return { ...stopped, requestRerun: true };
					const localBytes = await this.vaultFs.readLocalBytes(action.path, localEntry?.rawPath);
					if (shouldStop()) return stopped;
					const curLocalHash = localEntry ? sha256Hex(localBytes) : null;
					if (localEntry && curLocalHash !== localEntry.hash) {
						// File changed in editor while downloading; rerun so conflict copy captures clean state.
						return { stateChanged: false, remoteIncomplete: true, requestRerun: true };
					}
					await this.vaultFs.writeConflictCopy(conflictPath, localBytes, shouldStop);
					if (shouldStop()) return stopped;
					const writeRes = await this.vaultFs.writePulledFile(
						action.path,
						downloaded.data,
						downloaded.hash,
						localEntry,
						shouldStop,
					);
					if (writeRes.changedConcurrently) {
						return { stateChanged: false, remoteIncomplete: true, requestRerun: true };
					}
					this.state.base[action.path] = {
						hash: downloaded.hash,
						seq: action.remoteSeq ?? this.state.lastSeq,
					};
					delete this.state.hashCache[action.path];
					conflicts.push(conflictPath);
					return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
				}

				case "delete_remote": {
					if (!action.expectedRemoteHash) {
						delete this.state.base[action.path];
						return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
					}
					if (await this.vaultFs.localFileExists(action.path)) {
						return { ...stopped, requestRerun: true };
					}
					if (shouldStop()) return stopped;
					try {
						await this.client.deleteFile(action.path, action.expectedRemoteHash);
						delete this.state.base[action.path];
						delete this.state.hashCache[action.path];
						return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
					} catch (err) {
						if (err instanceof PlainSyncApiError && err.kind === "conflict"
							&& (err.code === "etag_mismatch" || err.code === "file_busy")) {
							return { ...stopped, requestRerun: true };
						}
						throw err;
					}
				}

				case "push": {
					if (!localEntry) {
						return { stateChanged: false, remoteIncomplete: false, requestRerun: false };
					}
					const preLimitErr = checkUploadSizeLimit(
						action.path,
						localEntry.size,
						maxFileSizeBytes,
					);
					if (preLimitErr) {
						this.debug("Skipping", preLimitErr);
						skippedErrors.push(preLimitErr);
						return { stateChanged: false, remoteIncomplete: false, requestRerun: false };
					}
					const readRes = await this.vaultFs.readLocalFileForPush(localEntry);
					if (shouldStop()) return stopped;
					if (readRes.hash !== localEntry.hash) {
						delete this.state.hashCache[action.path];
						return { ...stopped, requestRerun: true };
					}
					const postLimitErr = checkUploadSizeLimit(
						action.path,
						readRes.data.byteLength,
						maxFileSizeBytes,
					);
					if (postLimitErr) {
						this.debug("Skipping", postLimitErr);
						skippedErrors.push(postLimitErr);
						return { stateChanged: false, remoteIncomplete: false, requestRerun: false };
					}

					try {
						const uploaded = await this.client.uploadFile(
							action.path,
							readRes.data,
							readRes.hash,
							action.expectedRemoteHash ?? null,
						);
						// Record the exact uploaded hash so concurrent user typing is still detected later.
						this.state.base[action.path] = {
							hash: readRes.hash,
							seq: uploaded.seq,
						};
						return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
					} catch (err) {
						if (err instanceof PlainSyncApiError && err.kind === "conflict") {
							if (err.code === "file_busy") {
								return { stateChanged: false, remoteIncomplete: false, requestRerun: true };
							}
							if (err.code === "etag_mismatch") {
								return { ...stopped, requestRerun: true };
							}
						}
						throw err;
					}
				}

				default:
					return { stateChanged: false, remoteIncomplete: false, requestRerun: false };
			}
		} catch (err) {
			if (
				isTransientNetworkError(err) ||
				(err instanceof PlainSyncApiError &&
					(err.kind === "auth" ||
						err.kind === "rate_limited" ||
						err.kind === "protocol_mismatch" ||
						err.kind === "vault_mismatch"))
			) {
				throw err;
			}
			const msg = this.client.redact(errorMessage(err));
			console.error("[PlainSync] Failed action", action.type, action.path, msg);
			skippedErrors.push(`${action.path}: ${msg}`);
			const remoteAction = action.type === "pull" || action.type === "delete_local" || action.type === "conflict";
			return { stateChanged: false, remoteIncomplete: remoteAction, requestRerun: false };
		}
	}

	private handleSyncError(err: unknown, showNotice: boolean): void {
		if (isTransientNetworkError(err)) {
			const msg = this.client.redact(errorMessage(err));
			this.debug("Server offline:", msg);
			this.updateStatus({
				kind: "offline",
				summary: "Offline",
				detail: msg,
				activeUrl: this.client.getActiveUrl(),
			});
			if (showNotice) {
				new Notice(`Sync failed: ${msg}`, 6000);
			}
			return;
		}
		if (err instanceof PlainSyncApiError) {
			if (err.kind === "vault_mismatch" || err.kind === "protocol_mismatch") {
				this.hardBlockedReason = err.message;
				console.error("[PlainSync] Sync stopped:", err.message);
				this.updateStatus({
					kind: "error",
					summary: "Error",
					detail: err.message,
					activeUrl: this.client.getActiveUrl(),
				});
				new Notice(err.message, 10_000);
				return;
			}
			console.error("[PlainSync] Sync error:", err.message);
			this.updateStatus({
				kind: "error",
				summary: "Error",
				detail: err.message,
				activeUrl: this.client.getActiveUrl(),
			});
			if (showNotice) {
				new Notice(`Sync failed: ${err.message}`, 6000);
			}
			return;
		}

		const msg = this.client.redact(errorMessage(err));
		console.error("[PlainSync] Unexpected sync error:", msg);
		this.updateStatus({
			kind: "error",
			summary: "Error",
			detail: msg,
			activeUrl: this.client.getActiveUrl(),
		});
		if (showNotice) {
			new Notice(`Sync failed: ${msg}`, 6000);
		}
	}

	private askInitialSyncMode(
		vaultId: string,
		deviceName: string,
		mergePlan: SyncPlan,
		matchPlan: SyncPlan,
	): Promise<InitialSyncMode | null> {
		return new Promise((resolve) => {
			if (this.unloaded) {
				resolve(null);
				return;
			}
			const modal = new InitialSyncModal(this.app, {
				vaultId,
				deviceName,
				recoveredFromCorruption: this.recoveredFromCorruption,
				mergePlan,
				matchServerPlan: matchPlan,
				dirCollisionWarnings: formatDirCaseCollisionWarnings(mergePlan.dirCaseCollisions),
				onResolve: (mode) => {
					if (this.activeModal === modal) {
						this.activeModal = null;
					}
					resolve(mode);
				},
			});
			this.activeModal = modal;
			modal.open();
		});
	}

	private askMassDeleteConfirmation(
		destination: string,
		fileCount: number,
		samplePaths: string[],
	): Promise<boolean> {
		return new Promise((resolve) => {
			if (this.unloaded) {
				resolve(false);
				return;
			}
			const modal = new MassDeleteModal(this.app, {
				destination,
				fileCount,
				samplePaths,
				onResolve: (allow) => {
					if (this.activeModal === modal) {
						this.activeModal = null;
					}
					resolve(allow);
				},
			});
			this.activeModal = modal;
			modal.open();
		});
	}

	private schedulePersistState(): void {
		this.persistPending = true;
		if (!this.persistPromise) {
			this.persistPromise = this.drainPersistState();
		}
	}

	private async flushPersistState(): Promise<void> {
		await this.persistPromise;
		if (this.persistFailed) await this.persistState();
	}

	private async drainPersistState(): Promise<void> {
		try {
			while (this.persistPending) {
				this.persistPending = false;
				await this.persistState();
			}
		} catch {
			// The next flush retries the dirty state before advancing the cursor.
		} finally {
			this.persistPromise = null;
		}
	}

	private async persistState(): Promise<void> {
		try {
			await this.vaultFs.saveSyncState(this.state);
			this.persistFailed = false;
		} catch {
			this.persistFailed = true;
			throw new Error("Could not write the sync state.");
		}
	}

	private reportProgress(showNotice: boolean, detail: string, force = false): void {
		const now = Date.now();
		if (!force && detail === this.lastProgressMessage) {
			return;
		}
		if (!force && now - this.lastProgressUpdateAt < 120) {
			return;
		}
		this.lastProgressUpdateAt = now;
		this.lastProgressMessage = detail;
		this.updateStatus({
			kind: "syncing",
			summary: "Syncing",
			detail,
		});
		if (showNotice) {
			const message = `PlainSync: ${detail}`;
			if (this.progressNotice) {
				this.progressNotice.setMessage(message);
			} else {
				this.progressNotice = new Notice(message, 0);
			}
		}
	}

	private showActivityToast(message: string, durationMs = 2200): void {
		if (this.unloaded || typeof window === "undefined" || !window.document.body) {
			return;
		}
		if (this.activityToastTimer !== null) {
			window.clearTimeout(this.activityToastTimer);
			this.activityToastTimer = null;
		}
		if (!this.activityToastEl || !this.activityToastEl.isConnected) {
			this.activityToastEl = window.document.body.createDiv({
				cls: "plainsync-toast",
				attr: {
					role: "status",
					"aria-live": "polite",
				},
			});
		}
		this.activityToastEl.setText(message);
		this.activityToastEl.addClass("plainsync-toast-visible");
		this.activityToastTimer = window.setTimeout(() => {
			this.activityToastTimer = null;
			this.hideActivityToast();
		}, durationMs);
	}

	private hideActivityToast(): void {
		if (this.activityToastTimer !== null) {
			window.clearTimeout(this.activityToastTimer);
			this.activityToastTimer = null;
		}
		if (this.activityToastEl) {
			this.activityToastEl.remove();
			this.activityToastEl = null;
		}
	}

	private hideProgressNotice(): void {
		if (this.progressNotice) {
			this.progressNotice.hide();
			this.progressNotice = null;
		}
		this.lastProgressMessage = "";
		this.lastProgressUpdateAt = 0;
	}

	private updateStatus(patch: Partial<SyncStatusInfo>): void {
		this.status = { ...this.status, ...patch };
		if (!this.unloaded) this.onStatusChange(this.status);
	}

	private debug(...args: unknown[]): void {
		if (this.settings.debugLogging) {
			console.debug("[PlainSync]", ...args);
		}
	}
}
