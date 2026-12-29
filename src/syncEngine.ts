import { type App, type Modal, Notice, TAbstractFile, TFile } from "obsidian";
import { PlainSyncApiError, PlainSyncClient, verifyVaultIdentity } from "./client.ts";
import { InitialSyncModal, MassDeleteModal } from "./modals.ts";
import {
	IgnoreMatcher,
	buildConflictPath,
	isHiddenPath,
	normalizeRelPath,
} from "./paths.ts";
import {
	formatDirCaseCollisionWarnings,
	planSync,
	type SyncAction,
	type SyncPlan,
} from "./planner.ts";
import { sha256Hex } from "./sha256.ts";
import { createEmptySyncState } from "./syncState.ts";
import {
	LOCAL_DEBOUNCE_MS,
	MIN_POLL_INTERVAL_SECONDS,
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
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	}
	if (bytes >= 1024) {
		return `${(bytes / 1024).toFixed(1)} KiB`;
	}
	return `${bytes} B`;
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
	private awaitingUserAction = false;
	private hardBlockedReason: string | null = null;

	private debounceTimer: number | null = null;
	private pollTimer: number | null = null;
	private activeModal: Modal | null = null;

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
		this.settings = settings;
		this.client = client;
		this.vaultFs = vaultFs;
		this.onStatusChange = onStatusChange;
		this.ignoreMatcher = new IgnoreMatcher(this.vaultFs.configDir, settings.ignorePatterns);
	}

	async init(): Promise<void> {
		const loaded = await this.vaultFs.loadSyncState();
		if (this.unloaded) {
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
		this.restartPolling();
	}

	getStatus(): SyncStatusInfo {
		return this.status;
	}

	getExpectedVaultUuid(): string | null {
		return this.state.vaultUuid;
	}

	updateSettings(settings: PlainSyncSettings): void {
		this.settings = settings;
		this.ignoreMatcher = new IgnoreMatcher(this.vaultFs.configDir, settings.ignorePatterns);
		this.client.updateConfig({
			serverUrl: settings.serverUrl,
			localUrl: settings.localUrl,
			token: settings.token,
		});
		this.awaitingUserAction = false;
		this.hardBlockedReason = null;
		this.restartPolling();
	}

	restartPolling(): void {
		if (this.pollTimer !== null) {
			window.clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
		if (this.unloaded) {
			return;
		}
		const seconds = Math.max(
			MIN_POLL_INTERVAL_SECONDS,
			Math.floor(this.settings.pollIntervalSeconds || MIN_POLL_INTERVAL_SECONDS),
		);
		this.pollTimer = window.setInterval(() => {
			if (this.unloaded || this.syncing || this.awaitingUserAction || this.hardBlockedReason) {
				return;
			}
			if (!this.client.hasCredentials()) {
				return;
			}
			void this.triggerSync({ manual: false });
		}, seconds * 1000);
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
			const size = file instanceof TFile && rawPath === file.path ? file.stat.size : undefined;
			if (this.vaultFs.echoGuard.shouldSuppress(nfc, size)) {
				this.debug("Suppressed echo event for", nfc);
				continue;
			}
			relevant = true;
		}
		if (!relevant) {
			return;
		}
		this.scheduleDebouncedSync();
	}

	scheduleDebouncedSync(): void {
		if (this.unloaded || this.awaitingUserAction || this.hardBlockedReason) {
			return;
		}
		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
		}
		this.debounceTimer = window.setTimeout(() => {
			this.debounceTimer = null;
			if (!this.unloaded && !this.awaitingUserAction && !this.hardBlockedReason) {
				void this.triggerSync({ manual: false });
			}
		}, LOCAL_DEBOUNCE_MS);
	}

	async triggerSync(opts: TriggerSyncOptions = {}): Promise<void> {
		if (this.unloaded) {
			return;
		}
		if (!this.stateLoaded) {
			await this.init();
			if (this.unloaded) {
				return;
			}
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
		let nextManual = Boolean(opts.manual);
		let nextFullRescan = Boolean(opts.fullRescan);

		try {
			for (;;) {
				this.rerunRequested = false;
				this.rerunFullRescan = false;

				await this.runSinglePass(nextManual, nextFullRescan);

				if (this.unloaded || !this.rerunRequested || this.awaitingUserAction || this.hardBlockedReason) {
					break;
				}
				nextManual = false;
				nextFullRescan = this.rerunFullRescan;
			}
		} finally {
			this.syncing = false;
		}
	}

	dispose(): void {
		this.unloaded = true;
		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		if (this.pollTimer !== null) {
			window.clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
		if (this.activeModal) {
			this.activeModal.close();
			this.activeModal = null;
		}
		this.client.cancelPending();
		this.vaultFs.echoGuard.clear();
	}

	private async runSinglePass(manual: boolean, fullRescan: boolean): Promise<void> {
		this.updateStatus({
			kind: "syncing",
			summary: "Syncing",
			detail: fullRescan ? "Running full rescan..." : "Checking server...",
		});

		const shouldStop = () => this.unloaded;
		const skippedErrors: string[] = [];
		const conflicts: string[] = [];
		let stateDirty = false;

		try {
			if (fullRescan) {
				this.client.resetActiveUrl();
				this.state.hashCache = {};
				stateDirty = true;
			}

			// 1. Verify server reachability, protocol_version, and vault_uuid.
			const info = await this.client.getInfo();
			if (shouldStop()) return;

			verifyVaultIdentity(info, this.state.vaultUuid);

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
			const isInitialSync = this.state.lastSeq === 0 && Object.keys(this.state.base).length === 0;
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
					plan = planSync(scan.files, this.state.base, changes.entries, {
						isInitialSync: true,
						initialMode: "merge",
						deviceName,
						now,
						unreadablePaths: scan.unreadablePaths,
					});
				} else {
					const mergePlan = planSync(scan.files, this.state.base, changes.entries, {
						isInitialSync: true,
						initialMode: "merge",
						deviceName,
						now,
						unreadablePaths: scan.unreadablePaths,
					});
					const matchPlan = planSync(scan.files, this.state.base, changes.entries, {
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
				}
			} else {
				plan = planSync(scan.files, this.state.base, changes.entries, {
					isInitialSync: false,
					deviceName,
					now,
					unreadablePaths: scan.unreadablePaths,
				});
			}

			// 5. Client-side mass-delete fuse check.
			if (plan.massDeleteTriggered) {
				const samplePaths = plan.actions
					.filter((a) => a.type === "delete_local" || (a.type === "conflict" && a.conflictKind === "edit_delete"))
					.map((a) => a.path);
				const allowed = await this.askMassDeleteConfirmation(
					plan.remoteDeleteLocalCount,
					scan.files.size,
					samplePaths,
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
						detail: `Mass deletion paused (${plan.remoteDeleteLocalCount} files). Run Sync now to review again.`,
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
				console.warn("[PlainSync]", warning);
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
					this.state.base[action.path] = {
						hash: action.remoteHash,
						seq: action.remoteSeq ?? changes.nextSeq,
					};
					stateDirty = true;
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

			// 7. Execute planned actions in strict order (`delete_local` / `edit_delete` -> `edit_edit` / `pull` -> `delete_remote` -> `push`).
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

			for (const action of plan.actions) {
				if (shouldStop()) return;
				if (action.type === "noop") continue;

				const outcome = await this.executeAction(
					action,
					scan.files.get(action.path),
					deviceName,
					info.max_file_size_bytes,
					existingPathsLower,
					conflicts,
					skippedErrors,
				);

				if (outcome.stateChanged) {
					await this.persistState();
				}
				if (outcome.remoteIncomplete) {
					remoteDeltaComplete = false;
				}
				if (outcome.requestRerun) {
					this.rerunRequested = true;
				}
			}

			// 8. Advance lastSeq ONLY after the complete remote delta has been applied cleanly.
			if (remoteDeltaComplete && changes.nextSeq > this.state.lastSeq) {
				this.state.lastSeq = changes.nextSeq;
				stateDirty = true;
			}
			if (isInitialSync && remoteDeltaComplete) {
				this.recoveredFromCorruption = false;
			}
			if (
				isInitialSync &&
				!remoteDeltaComplete &&
				Object.keys(this.state.base).length === 0 &&
				this.state.lastSeq === 0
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
		} catch (err) {
			if (shouldStop()) return;
			this.handleSyncError(err, manual);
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
	): Promise<{ stateChanged: boolean; remoteIncomplete: boolean; requestRerun: boolean }> {
		try {
			switch (action.type) {
				case "delete_local": {
					const res = await this.vaultFs.deleteLocalFile(
						action.path,
						localEntry,
						Boolean(action.moveToTrash),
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
					if (action.remoteHash && downloaded.hash !== action.remoteHash) {
						// Server changed between changes poll and GET; rerun to reconcile cleanly.
						return { stateChanged: false, remoteIncomplete: true, requestRerun: true };
					}
					const writeRes = await this.vaultFs.writePulledFile(
						action.path,
						downloaded.data,
						downloaded.hash,
						localEntry,
					);
					if (writeRes.changedConcurrently) {
						this.debug("Skipped pull overwrite due to concurrent local edit:", action.path);
						return { stateChanged: false, remoteIncomplete: true, requestRerun: true };
					}
					this.state.base[action.path] = {
						hash: downloaded.hash,
						seq: action.remoteSeq ?? this.state.lastSeq,
					};
					if (writeRes.size !== undefined && writeRes.mtime !== undefined) {
						this.state.hashCache[action.path] = {
							hash: downloaded.hash,
							size: writeRes.size,
							mtime: writeRes.mtime,
						};
					}
					return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
				}

				case "conflict": {
					const conflictPath = action.conflictPath
						?? buildConflictPath(action.path, deviceName, new Date(), existingPathsLower);
					existingPathsLower.add(conflictPath.toLowerCase());

					if (action.conflictKind === "edit_delete") {
						const localBytes = await this.vaultFs.readLocalBytes(action.path, localEntry?.rawPath);
						await this.vaultFs.writeConflictCopy(conflictPath, localBytes);
						const delRes = await this.vaultFs.deleteLocalFile(action.path, localEntry, false);
						if (delRes.changedConcurrently) {
							return { stateChanged: false, remoteIncomplete: true, requestRerun: true };
						}
						delete this.state.base[action.path];
						delete this.state.hashCache[action.path];
						conflicts.push(conflictPath);
						return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
					}

					// edit_edit: download remote first so network errors leave no stray conflict copy.
					const downloaded = await this.client.downloadFile(action.path);
					const localBytes = await this.vaultFs.readLocalBytes(action.path, localEntry?.rawPath);
					const curLocalHash = localEntry ? sha256Hex(localBytes) : null;
					if (localEntry && curLocalHash !== localEntry.hash) {
						// File changed in editor while downloading; rerun so conflict copy captures clean state.
						return { stateChanged: false, remoteIncomplete: true, requestRerun: true };
					}
					await this.vaultFs.writeConflictCopy(conflictPath, localBytes);
					const writeRes = await this.vaultFs.writePulledFile(
						action.path,
						downloaded.data,
						downloaded.hash,
						localEntry,
					);
					if (writeRes.changedConcurrently) {
						return { stateChanged: false, remoteIncomplete: true, requestRerun: true };
					}
					this.state.base[action.path] = {
						hash: downloaded.hash,
						seq: action.remoteSeq ?? this.state.lastSeq,
					};
					if (writeRes.size !== undefined && writeRes.mtime !== undefined) {
						this.state.hashCache[action.path] = {
							hash: downloaded.hash,
							size: writeRes.size,
							mtime: writeRes.mtime,
						};
					}
					conflicts.push(conflictPath);
					return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
				}

				case "delete_remote": {
					if (!action.expectedRemoteHash) {
						delete this.state.base[action.path];
						return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
					}
					try {
						await this.client.deleteFile(action.path, action.expectedRemoteHash);
						delete this.state.base[action.path];
						delete this.state.hashCache[action.path];
						return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
					} catch (err) {
						if (err instanceof PlainSyncApiError && err.kind === "conflict") {
							if (err.code === "etag_mismatch") {
								// Remote changed before our delete: restore remote edits locally.
								const downloaded = await this.client.downloadFile(action.path);
								const writeRes = await this.vaultFs.writePulledFile(
									action.path,
									downloaded.data,
									downloaded.hash,
									undefined,
								);
								if (writeRes.written) {
									this.state.base[action.path] = {
										hash: downloaded.hash,
										seq: err.current?.seq ?? this.state.lastSeq,
									};
									if (writeRes.size !== undefined && writeRes.mtime !== undefined) {
										this.state.hashCache[action.path] = {
											hash: downloaded.hash,
											size: writeRes.size,
											mtime: writeRes.mtime,
										};
									}
									return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
								}
								return { stateChanged: false, remoteIncomplete: false, requestRerun: true };
							}
							if (err.code === "file_busy") {
								return { stateChanged: false, remoteIncomplete: false, requestRerun: true };
							}
						}
						throw err;
					}
				}

				case "push": {
					if (!localEntry) {
						return { stateChanged: false, remoteIncomplete: false, requestRerun: false };
					}
					const readRes = await this.vaultFs.readLocalFileForPush(localEntry);
					if (maxFileSizeBytes > 0 && readRes.data.byteLength > maxFileSizeBytes) {
						skippedErrors.push(
							`${action.path}: exceeds server file size limit (${formatBytes(maxFileSizeBytes)})`,
						);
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
						this.state.hashCache[action.path] = {
							hash: readRes.hash,
							size: readRes.size,
							mtime: readRes.mtime,
						};
						return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
					} catch (err) {
						if (err instanceof PlainSyncApiError && err.kind === "conflict") {
							if (err.code === "file_busy") {
								return { stateChanged: false, remoteIncomplete: false, requestRerun: true };
							}
							if (err.code === "etag_mismatch") {
								return this.handlePutConflict(
									action,
									localEntry,
									readRes.data,
									readRes.hash,
									err,
									deviceName,
									existingPathsLower,
									conflicts,
								);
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
				err instanceof PlainSyncApiError &&
				(err.kind === "network" ||
					err.kind === "timeout" ||
					err.kind === "auth" ||
					err.kind === "rate_limited" ||
					err.kind === "protocol_mismatch" ||
					err.kind === "vault_mismatch")
			) {
				throw err;
			}
			const msg = errorMessage(err);
			console.error("[PlainSync] Failed action", action.type, action.path, err);
			skippedErrors.push(`${action.path}: ${msg}`);
			const remoteAction = action.type === "pull" || action.type === "delete_local" || action.type === "conflict";
			return { stateChanged: false, remoteIncomplete: remoteAction, requestRerun: false };
		}
	}

	private async handlePutConflict(
		action: SyncAction,
		localEntry: LocalFileEntry,
		uploadedData: ArrayBuffer,
		uploadedHash: string,
		err: PlainSyncApiError,
		deviceName: string,
		existingPathsLower: Set<string>,
		conflicts: string[],
	): Promise<{ stateChanged: boolean; remoteIncomplete: boolean; requestRerun: boolean }> {
		const current = err.current;
		if (current && !current.deleted && current.hash === uploadedHash) {
			this.state.base[action.path] = {
				hash: uploadedHash,
				seq: current.seq,
			};
			return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
		}

		const conflictPath = buildConflictPath(action.path, deviceName, new Date(), existingPathsLower);
		existingPathsLower.add(conflictPath.toLowerCase());

		if (!current || current.deleted) {
			// Server deleted (or no longer has) the file while we edited.
			await this.vaultFs.writeConflictCopy(conflictPath, uploadedData);
			await this.vaultFs.deleteLocalFile(action.path, localEntry, false);
			delete this.state.base[action.path];
			delete this.state.hashCache[action.path];
			conflicts.push(conflictPath);
			return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
		}

		// Server has a different live version: save local version as conflict copy, pull remote.
		const downloaded = await this.client.downloadFile(action.path);
		await this.vaultFs.writeConflictCopy(conflictPath, uploadedData);
		const writeRes = await this.vaultFs.writePulledFile(
			action.path,
			downloaded.data,
			downloaded.hash,
			localEntry,
		);
		if (writeRes.changedConcurrently) {
			return { stateChanged: false, remoteIncomplete: false, requestRerun: true };
		}
		this.state.base[action.path] = {
			hash: downloaded.hash,
			seq: current?.seq ?? this.state.lastSeq,
		};
		if (writeRes.size !== undefined && writeRes.mtime !== undefined) {
			this.state.hashCache[action.path] = {
				hash: downloaded.hash,
				size: writeRes.size,
				mtime: writeRes.mtime,
			};
		}
		conflicts.push(conflictPath);
		return { stateChanged: true, remoteIncomplete: false, requestRerun: false };
	}

	private handleSyncError(err: unknown, manual: boolean): void {
		if (err instanceof PlainSyncApiError) {
			if (err.kind === "network" || err.kind === "timeout") {
				this.debug("Server offline:", err.message);
				this.updateStatus({
					kind: "offline",
					summary: "Offline",
					detail: err.message,
					activeUrl: this.client.getActiveUrl(),
				});
				return;
			}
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

		const msg = errorMessage(err);
		console.error("[PlainSync] Unexpected sync error:", err);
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
		deleteCount: number,
		localCount: number,
		samplePaths: string[],
	): Promise<boolean> {
		return new Promise((resolve) => {
			if (this.unloaded) {
				resolve(false);
				return;
			}
			const modal = new MassDeleteModal(this.app, {
				deleteCount,
				localCount,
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

	private async persistState(): Promise<void> {
		try {
			await this.vaultFs.saveSyncState(this.state);
		} catch (err) {
			console.error("[PlainSync] Failed to write sync-state.json:", err);
		}
	}

	private updateStatus(patch: Partial<SyncStatusInfo>): void {
		this.status = {
			...this.status,
			...patch,
		};
		this.onStatusChange(this.status);
	}

	private debug(...args: unknown[]): void {
		if (this.settings.debugLogging) {
			console.debug("[PlainSync]", ...args);
		}
	}
}
