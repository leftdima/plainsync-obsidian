import { type App, type Modal, Notice, Platform, TAbstractFile } from "obsidian";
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
	formatDirCaseCollisionWarnings,
	isMassDeleteTriggered,
	planSync,
	type SyncAction,
	type SyncPlan,
} from "./planner.ts";
import { sha256Hex } from "./sha256.ts";
import {
	SyncLifecycleController,
	checkUploadSizeLimit,
	runAdaptiveTransfers,
	runWithSilentRetry,
} from "./syncControl.ts";
import { createEmptySyncState } from "./syncState.ts";
import {
	LOCAL_DEBOUNCE_MS,
	type InitialSyncMode,
	type LocalFileEntry,
	type PlainSyncSettings,
	type SyncState,
	type SyncStatusInfo,
} from "./types.ts";
import { VaultFs } from "./vaultFs.ts";

export interface TriggerSyncOptions {
	manual?: boolean;
	fullRescan?: boolean;
	afterResume?: boolean;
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
	private rerunFullRescan = false;
	private retryLater = false;
	private configRevision = 0;
	private awaitingUserAction = false;
	private hardBlockedReason: string | null = null;

	private debounceTimer: number | null = null;
	private activeModal: Modal | null = null;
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
				triggerSync: ({ afterResume }) => {
					void this.triggerSync({ manual: false, afterResume });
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
					this.debug("Falling back from /wait to interval polling:", reason, err ?? "");
				},
			},
			{
				pollIntervalSeconds: settings.pollIntervalSeconds,
				initialHidden: typeof window !== "undefined" ? window.document.hidden : false,
				initialOnline: typeof navigator !== "undefined" ? navigator.onLine !== false : true,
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
		this.updateStatus({
			vaultId: this.state.vaultId,
			deviceName: this.state.deviceName,
			lastSeq: this.state.lastSeq,
			detail: this.recoveredFromCorruption
				? "Recovered from damaged sync state; ready to reconcile."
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

	updateSettings(settings: PlainSyncSettings): void {
		const rescan =
			settings.syncHiddenFiles !== this.settings.syncHiddenFiles ||
			JSON.stringify(settings.ignorePatterns) !== JSON.stringify(this.settings.ignorePatterns);
		this.configRevision++;
		this.cancelPendingRetryTimers();
		this.activeModal?.close();
		this.rerunFullRescan ||= rescan;
		this.settings = { ...settings };
		this.ignoreMatcher = new IgnoreMatcher(this.vaultFs.configDir, settings.ignorePatterns);
		this.client.updateConfig({
			serverUrl: settings.serverUrl,
			localUrl: settings.localUrl,
			token: settings.token,
		});
		this.awaitingUserAction = false;
		this.hardBlockedReason = null;
		this.lifecycle.updatePollInterval(settings.pollIntervalSeconds);
		if (this.stateLoaded) {
			if (this.syncing && this.client.hasCredentials()) {
				this.rerunRequested = true;
			}
			this.lifecycle.onSettingsUpdated();
		}
	}

	handleVisibilityChange(hidden: boolean): void {
		if (this.unloaded) {
			return;
		}
		if (hidden && this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		if (hidden) {
			this.activeModal?.close();
			this.cancelPendingRetryTimers();
			if (!this.syncing) this.client.cancelPending();
		}
		this.lifecycle.setHidden(hidden);
	}

	handleOnlineChange(online: boolean): void {
		if (this.unloaded) {
			return;
		}
		if (!online && this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		if (!online) {
			this.activeModal?.close();
			this.cancelPendingRetryTimers();
			if (!this.syncing) this.client.cancelPending();
		}
		this.lifecycle.setOnline(online);
	}

	handleVaultEvent(file: TAbstractFile, oldPath?: string): void {
		if (this.unloaded || !this.client.hasCredentials()) {
			return;
		}
		const affectedPaths = oldPath ? [file.path, oldPath] : [file.path];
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
			relevant = true;
		}
		if (!relevant) {
			return;
		}
		this.scheduleDebouncedSync();
	}

	scheduleDebouncedSync(): void {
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
		}, LOCAL_DEBOUNCE_MS);
	}

	async triggerSync(opts: TriggerSyncOptions = {}): Promise<void> {
		if (this.unloaded) {
			return;
		}
		if (!opts.manual && this.lifecycle.isPaused()) {
			return;
		}
		if (!this.stateLoaded) {
			try {
				await this.init();
			} catch {
				this.handleSyncError(new Error("Could not read the sync state."), Boolean(opts.manual));
				return;
			}
			if (this.unloaded) return;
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
			this.rerunRequested = true;
			if (opts.fullRescan) {
				this.rerunFullRescan = true;
			}
			return;
		}

		this.syncing = true;
		this.lifecycle.onSyncStarted();
		let nextManual = Boolean(opts.manual);
		let nextFullRescan = Boolean(opts.fullRescan) || this.rerunFullRescan;
		let nextAfterResume = Boolean(opts.afterResume);

		try {
			for (;;) {
				this.rerunRequested = false;
				this.rerunFullRescan = false;
				this.retryLater = false;

				await this.runSinglePassWithRetry(nextManual, nextFullRescan, nextAfterResume);

				if (
					this.unloaded ||
					!this.rerunRequested ||
					this.awaitingUserAction ||
					this.hardBlockedReason ||
					this.lifecycle.isPaused()
				) {
					break;
				}
				nextManual = false;
				nextFullRescan = this.rerunFullRescan;
				nextAfterResume = false;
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
	): Promise<void> {
		const allowSilentRetry = !manual || afterResume;
		const revision = this.configRevision;
		let firstAttempt = true;

		try {
			if (allowSilentRetry) {
				await runWithSilentRetry(
					async () => {
						const resetUrl = firstAttempt ? afterResume : true;
						firstAttempt = false;
						await this.runSinglePass(manual, fullRescan, resetUrl);
					},
					{
						shouldRetry: isTransientNetworkError,
						shouldCancel: () => this.unloaded || revision !== this.configRevision || (!manual && this.lifecycle.isPaused()),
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
				await this.runSinglePass(manual, fullRescan, afterResume);
			}
		} catch (err) {
			if (this.unloaded || revision !== this.configRevision || (!manual && this.lifecycle.isPaused())) {
				return;
			}
			this.retryLater = true;
			this.handleSyncError(err, manual);
		}
	}

	private async runSinglePass(
		manual: boolean,
		fullRescan: boolean,
		resetUrlBeforeProbe: boolean,
	): Promise<void> {
		this.updateStatus({
			kind: "syncing",
			summary: "Syncing",
			detail: fullRescan ? "Running full rescan..." : "Checking server...",
		});

		const revision = this.configRevision;
		const shouldStop = () => this.unloaded || revision !== this.configRevision || (!manual && this.lifecycle.isPaused());
		const skippedErrors: string[] = [];
		const conflicts: string[] = [];
		let stateDirty = this.persistFailed;

		if (fullRescan || resetUrlBeforeProbe) {
			this.client.resetActiveUrl();
		}
		if (fullRescan) {
			this.state.hashCache = createEmptySyncState().hashCache;
			stateDirty = true;
		}

			// 1. Verify server reachability, protocol_version, and vault_uuid.
			const info = await this.client.getInfo(this.state.vaultUuid);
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

			// 2. Fetch paginated remote delta (or full manifest for initial sync / full rescan).
			const isInitialSync = this.state.initialSyncPending === true ||
				(this.state.lastSeq === 0 && Object.keys(this.state.base).length === 0);
			const since = (isInitialSync || fullRescan) ? 0 : this.state.lastSeq;
			const changes = await this.client.getAllChanges(since, undefined, shouldStop);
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

			// 3. Scan local files (reusing hashCache unless mtime or size changed).
			const base = new Map(Object.entries(this.state.base).filter(([path]) =>
				!this.ignoreMatcher.isIgnored(path) && (this.settings.syncHiddenFiles || !isHiddenPath(path)),
			));
			const scan = await this.vaultFs.scanLocalFiles(
				this.ignoreMatcher,
				this.settings.syncHiddenFiles,
				this.state.hashCache,
				shouldStop,
			);
			if (shouldStop()) return;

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
					plan = planSync(scan.files, base, changes.entries, {
						isInitialSync: true,
						initialMode: "merge",
						deviceName,
						now,
						unreadablePaths: scan.unreadablePaths,
					});
				} else {
					const mergePlan = planSync(scan.files, base, changes.entries, {
						isInitialSync: true,
						initialMode: "merge",
						deviceName,
						now,
						unreadablePaths: scan.unreadablePaths,
					});
					const matchPlan = planSync(scan.files, base, changes.entries, {
						isInitialSync: true,
						initialMode: "match_server",
						deviceName,
						now,
						unreadablePaths: scan.unreadablePaths,
					});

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
							kind: "idle",
							summary: "Idle",
							detail: "Initial sync cancelled. Run Sync now when ready.",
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
				plan = planSync(scan.files, base, changes.entries, {
					isInitialSync: false,
					deviceName,
					now,
					unreadablePaths: scan.unreadablePaths,
				});
			}

			// 5. Confirm bulk deletions in either direction.
			const deletions = [
				{ destination: "local vault", triggered: plan.massDeleteTriggered, total: scan.files.size,
					actions: plan.actions.filter((a) => a.type === "delete_local" ||
						(a.type === "conflict" && a.conflictKind === "edit_delete")) },
				{ destination: "server vault", triggered: isMassDeleteTriggered(base.size, plan.summary.deleteRemote),
					total: base.size, actions: plan.actions.filter((a) => a.type === "delete_remote") },
			];
			for (const { destination, triggered, total, actions } of deletions) {
				if (!triggered) continue;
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
						detail: `Mass deletion paused (${actions.length} files). Run Sync now to review again.`,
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

			const runOneAction = async (action: SyncAction): Promise<void> => {
				if (shouldStop()) return;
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
					skippedErrors.push(`${action.path}: File changed or is busy. Sync will retry.`);
					this.retryLater = true;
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

			try {
				for (const action of deleteLocalAndEditDelete) {
					if (shouldStop()) return;
					await runOneAction(action);
				}
				for (const action of editEditConflicts) {
					if (shouldStop()) return;
					await runOneAction(action);
				}
				await runAdaptiveTransfers(
					pullActions,
					(action) => changes.entries.get(action.path)?.size ?? 0,
					Platform.isMobile,
					runOneAction,
					shouldStop,
				);
				if (shouldStop()) return;
				for (const action of deleteRemoteActions) {
					if (shouldStop()) return;
					await runOneAction(action);
				}
				await runAdaptiveTransfers(
					pushActions,
					(action) => scan.files.get(action.path)?.size ?? 0,
					Platform.isMobile,
					runOneAction,
					shouldStop,
				);
			} finally {
				await this.flushPersistState();
			}
			if (shouldStop()) return;

			this.retryLater ||= !remoteDeltaComplete || skippedErrors.length > 0;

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

			const nowMs = Date.now();
			if (conflicts.length > 0) {
				this.updateStatus({
					kind: "conflicts",
					summary: `Conflicts (${conflicts.length})`,
					detail: `Created ${conflicts.length} conflict ${conflicts.length === 1 ? "copy" : "copies"}.`,
					lastSyncAt: nowMs,
					activeUrl: this.client.getActiveUrl(),
					vaultId: info.vault_id,
					deviceName,
					lastSeq: this.state.lastSeq,
					conflicts,
					skippedErrors,
				});
			} else if (skippedErrors.length > 0) {
				const onlyDirCollisions =
					plan.dirCaseCollisions.length > 0 &&
					skippedErrors.length === collisionWarnings.length;
				const detail = onlyDirCollisions
					? `Skipped ${plan.dirCaseCollisions.length} ${plan.dirCaseCollisions.length === 1 ? "file" : "files"} due to folder case conflicts.`
					: `Skipped ${skippedErrors.length} ${skippedErrors.length === 1 ? "file" : "files"} due to errors.`;
				this.updateStatus({
					kind: "error",
					summary: `Error (${skippedErrors.length})`,
					detail,
					lastSyncAt: nowMs,
					activeUrl: this.client.getActiveUrl(),
					vaultId: info.vault_id,
					deviceName,
					lastSeq: this.state.lastSeq,
					conflicts: [],
					skippedErrors,
				});
			} else {
				this.updateStatus({
					kind: "idle",
					summary: "Idle",
					detail: `Synced cleanly (seq ${this.state.lastSeq}).`,
					lastSyncAt: nowMs,
					activeUrl: this.client.getActiveUrl(),
					vaultId: info.vault_id,
					deviceName,
					lastSeq: this.state.lastSeq,
					conflicts: [],
					skippedErrors: [],
				});
				if (manual) {
					new Notice("Sync complete.");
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

	private handleSyncError(err: unknown, manual: boolean): void {
		if (isTransientNetworkError(err)) {
			const msg = this.client.redact(errorMessage(err));
			this.debug("Server offline:", msg);
			this.updateStatus({
				kind: "offline",
				summary: "Offline",
				detail: msg,
				activeUrl: this.client.getActiveUrl(),
			});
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
			if (manual) {
				new Notice(err.message, 6000);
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
		if (manual) {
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
				mergeSummary: mergePlan.summary,
				matchServerSummary: matchPlan.summary,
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
