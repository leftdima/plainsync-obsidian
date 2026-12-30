import { ancestorDirs, buildConflictPath, normalizeRelPath } from "./paths.ts";
import {
	MASS_DELETE_MIN_FILES,
	MASS_DELETE_THRESHOLD_PERCENT,
	type BaseEntry,
	type InitialSyncMode,
	type RemoteEntry,
} from "./types.ts";

export interface LocalPlanEntry {
	hash: string;
	size?: number;
	mtime?: number;
}

export type SyncActionType =
	| "push"
	| "pull"
	| "delete_remote"
	| "delete_local"
	| "conflict"
	| "noop";

export type ConflictKind = "edit_edit" | "edit_delete";

export interface SyncAction {
	type: SyncActionType;
	path: string;
	localHash: string | null;
	baseHash: string | null;
	remoteHash: string | null;
	remoteSeq: number | null;
	expectedRemoteHash?: string | null;
	conflictKind?: ConflictKind;
	conflictPath?: string;
	matched?: boolean;
	pruneBase?: boolean;
}

export interface DirCaseCollision {
	path: string;
	conflictDir: string;
	conflictingDirs: string[];
}

export interface SyncPlanSummary {
	matched: number;
	pull: number;
	push: number;
	conflicts: number;
	deleteLocal: number;
	deleteRemote: number;
	noop: number;
	skippedDirCollisions: number;
}

export interface SyncPlan {
	actions: SyncAction[];
	summary: SyncPlanSummary;
	dirCaseCollisions: DirCaseCollision[];
	remoteDeleteLocalCount: number;
	massDeleteTriggered: boolean;
}

export interface PlanSyncOptions {
	isInitialSync?: boolean;
	initialMode?: InitialSyncMode;
	deviceName?: string;
	now?: Date;
	unreadablePaths?: ReadonlySet<string>;
	massDeleteMinFiles?: number;
	massDeleteThresholdPercent?: number;
}

export function isMassDeleteTriggered(
	localFileCount: number,
	deleteLocalCount: number,
	minFiles = MASS_DELETE_MIN_FILES,
	thresholdPercent = MASS_DELETE_THRESHOLD_PERCENT,
): boolean {
	if (localFileCount <= 0 || deleteLocalCount < minFiles) {
		return false;
	}
	return deleteLocalCount * 100 >= localFileCount * thresholdPercent;
}

function isReadonlyMap<V>(
	input: ReadonlyMap<string, V> | Record<string, V>,
): input is ReadonlyMap<string, V> {
	return input instanceof Map;
}

function normalizeMapKeys<T>(
	input: ReadonlyMap<string, T> | Record<string, T>,
): Map<string, T> {
	const out = new Map<string, T>();
	if (isReadonlyMap(input)) {
		for (const [k, v] of input.entries()) {
			out.set(normalizeRelPath(k), v);
		}
	} else {
		for (const [k, v] of Object.entries(input)) {
			out.set(normalizeRelPath(k), v);
		}
	}
	return out;
}

function normalizeRemoteMap(
	input: ReadonlyMap<string, RemoteEntry> | Record<string, RemoteEntry>,
): Map<string, RemoteEntry> {
	const out = new Map<string, RemoteEntry>();
	const entries: Iterable<[string, RemoteEntry]> = isReadonlyMap(input)
		? input.entries()
		: Object.entries(input);
	for (const [rawKey, entry] of entries) {
		const path = normalizeRelPath(entry.path || rawKey);
		const prev = out.get(path);
		if (!prev || entry.seq >= prev.seq) {
			out.set(path, {
				...entry,
				path,
				hash: entry.deleted ? null : entry.hash?.toLowerCase() ?? null,
			});
		}
	}
	return out;
}

function findDirCaseCollisions(
	effectiveLiveRemotePaths: readonly string[],
): Map<string, string[]> {
	const variantsByLower = new Map<string, Set<string>>();
	for (const path of effectiveLiveRemotePaths) {
		for (const dir of ancestorDirs(path)) {
			const lower = dir.toLowerCase();
			let set = variantsByLower.get(lower);
			if (!set) {
				set = new Set<string>();
				variantsByLower.set(lower, set);
			}
			set.add(dir);
		}
	}

	const collisions = new Map<string, string[]>();
	for (const [lower, variants] of variantsByLower.entries()) {
		if (variants.size > 1) {
			collisions.set(lower, Array.from(variants).sort());
		}
	}
	return collisions;
}

function matchDirCaseCollision(
	path: string,
	collidingDirMap: ReadonlyMap<string, string[]>,
): DirCaseCollision | null {
	if (collidingDirMap.size === 0) {
		return null;
	}
	for (const dir of ancestorDirs(path)) {
		const variants = collidingDirMap.get(dir.toLowerCase());
		if (variants) {
			return {
				path,
				conflictDir: dir,
				conflictingDirs: variants,
			};
		}
	}
	return null;
}

export function formatDirCaseCollisionWarnings(
	collisions: readonly DirCaseCollision[],
): string[] {
	if (collisions.length === 0) {
		return [];
	}
	const grouped = new Map<string, { dirs: string[]; count: number }>();
	for (const c of collisions) {
		const key = c.conflictingDirs.join("\0");
		const existing = grouped.get(key);
		if (existing) {
			existing.count++;
		} else {
			grouped.set(key, { dirs: c.conflictingDirs, count: 1 });
		}
	}
	return Array.from(grouped.values())
		.sort((a, b) => a.dirs[0].localeCompare(b.dirs[0]))
		.map(({ dirs, count }) => {
			const quoted = dirs.map((d) => `"${d}"`).join(" vs ");
			const noun = count === 1 ? "file" : "files";
			return `Folder case conflict: ${quoted} (${count} ${noun} skipped; merge duplicate folders on server)`;
		});
}

/**
 * Pure 3-way sync planner (`local` / `base` / `remote`).
 * Emits actions ordered so `delete_local` and `edit_delete` conflicts execute before `pull`,
 * and `delete_remote` executes before `push` (required for case-only renames and file/dir swaps).
 */
export function planSync(
	localInput: ReadonlyMap<string, LocalPlanEntry> | Record<string, LocalPlanEntry>,
	baseInput: ReadonlyMap<string, BaseEntry> | Record<string, BaseEntry>,
	remoteInput: ReadonlyMap<string, RemoteEntry> | Record<string, RemoteEntry>,
	options: PlanSyncOptions = {},
): SyncPlan {
	const local = normalizeMapKeys(localInput);
	const base = normalizeMapKeys(baseInput);
	const remote = normalizeRemoteMap(remoteInput);

	const unreadable = new Set<string>();
	if (options.unreadablePaths) {
		for (const p of options.unreadablePaths) {
			unreadable.add(normalizeRelPath(p));
		}
	}

	const isInitialSync = options.isInitialSync ?? base.size === 0;
	const initialMode: InitialSyncMode = options.initialMode ?? "merge";
	const deviceName = options.deviceName ?? "device";
	const now = options.now ?? new Date();

	const effectiveLiveRemotePaths: string[] = [];
	if (isInitialSync) {
		for (const [p, r] of remote.entries()) {
			if (!r.deleted && r.hash !== null) {
				effectiveLiveRemotePaths.push(p);
			}
		}
	} else {
		const remoteAndBase = new Set<string>();
		for (const p of base.keys()) remoteAndBase.add(p);
		for (const p of remote.keys()) remoteAndBase.add(p);
		for (const p of remoteAndBase) {
			const r = remote.get(p);
			if (r) {
				if (!r.deleted && r.hash !== null) {
					effectiveLiveRemotePaths.push(p);
				}
			} else if (base.has(p)) {
				effectiveLiveRemotePaths.push(p);
			}
		}
	}
	const collidingDirMap = findDirCaseCollisions(effectiveLiveRemotePaths);
	const localDirCollisions = findDirCaseCollisions([...local.keys()]);

	const allPaths = new Set<string>();
	for (const p of local.keys()) allPaths.add(p);
	for (const p of base.keys()) allPaths.add(p);
	for (const p of remote.keys()) allPaths.add(p);

	const existingPathsLower = new Set<string>();
	for (const p of local.keys()) {
		existingPathsLower.add(p.toLowerCase());
	}
	for (const [p, r] of remote.entries()) {
		if (!r.deleted && r.hash) {
			existingPathsLower.add(p.toLowerCase());
		}
	}

	const sortedPaths = Array.from(allPaths).sort();

	const deleteLocalActions: SyncAction[] = [];
	const editDeleteConflictActions: SyncAction[] = [];
	const editEditConflictActions: SyncAction[] = [];
	const pullActions: SyncAction[] = [];
	const deleteRemoteActions: SyncAction[] = [];
	const pushActions: SyncAction[] = [];
	const noopActions: SyncAction[] = [];
	const dirCaseCollisions: DirCaseCollision[] = [];

	const summary: SyncPlanSummary = {
		matched: 0,
		pull: 0,
		push: 0,
		conflicts: 0,
		deleteLocal: 0,
		deleteRemote: 0,
		noop: 0,
		skippedDirCollisions: 0,
	};

	const allocateConflictPath = (path: string): string => {
		const cp = buildConflictPath(path, deviceName, now, existingPathsLower);
		existingPathsLower.add(cp.toLowerCase());
		return cp;
	};

	for (const path of sortedPaths) {
		if (unreadable.has(path)) {
			continue;
		}

		const localHash = local.get(path)?.hash.toLowerCase() ?? null;
		const baseEntry = base.get(path) ?? null;
		const baseHash = baseEntry?.hash.toLowerCase() ?? null;
		const remoteEntry = remote.get(path) ?? null;
		const liveRemoteHash = isInitialSync
			? (remoteEntry && !remoteEntry.deleted ? remoteEntry.hash : null)
			: (remoteEntry ? (remoteEntry.deleted ? null : remoteEntry.hash) : baseHash);

		if (localHash !== null || baseHash !== null || liveRemoteHash !== null) {
			const collision = matchDirCaseCollision(path, collidingDirMap)
				?? matchDirCaseCollision(path, localDirCollisions);
			if (collision) {
				dirCaseCollisions.push(collision);
				summary.skippedDirCollisions++;
				continue;
			}
		}

		if (isInitialSync) {
			const remoteHash = remoteEntry && !remoteEntry.deleted ? remoteEntry.hash : null;
			const remoteSeq = remoteEntry?.seq ?? null;

			if (localHash !== null && remoteHash !== null) {
				if (localHash === remoteHash) {
					summary.matched++;
					summary.noop++;
					noopActions.push({
						type: "noop",
						path,
						localHash,
						baseHash,
						remoteHash,
						remoteSeq,
						matched: true,
					});
				} else if (initialMode === "match_server") {
					summary.pull++;
					pullActions.push({
						type: "pull",
						path,
						localHash,
						baseHash,
						remoteHash,
						remoteSeq,
					});
				} else {
					summary.conflicts++;
					editEditConflictActions.push({
						type: "conflict",
						path,
						localHash,
						baseHash,
						remoteHash,
						remoteSeq,
						conflictKind: "edit_edit",
						conflictPath: allocateConflictPath(path),
					});
				}
			} else if (localHash === null && remoteHash !== null) {
				summary.pull++;
				pullActions.push({
					type: "pull",
					path,
					localHash,
					baseHash,
					remoteHash,
					remoteSeq,
				});
			} else if (localHash !== null && remoteHash === null) {
				if (initialMode === "match_server") {
					summary.deleteLocal++;
					deleteLocalActions.push({
						type: "delete_local",
						path,
						localHash,
						baseHash,
						remoteHash: null,
						remoteSeq,
					});
				} else {
					summary.push++;
					pushActions.push({
						type: "push",
						path,
						localHash,
						baseHash,
						remoteHash: null,
						remoteSeq,
						expectedRemoteHash: null,
					});
				}
			} else {
				// Remote tombstone with no local file on initial sync -> nothing to do.
				summary.noop++;
				noopActions.push({
					type: "noop",
					path,
					localHash: null,
					baseHash,
					remoteHash: null,
					remoteSeq,
					pruneBase: baseHash !== null,
				});
			}
			continue;
		}

		// Incremental 3-way reconciliation.
		const effectiveRemoteHash = remoteEntry
			? (remoteEntry.deleted ? null : remoteEntry.hash)
			: baseHash;
		const remoteSeq = remoteEntry?.seq ?? baseEntry?.seq ?? null;
		const localChanged = localHash !== baseHash;
		const remoteChanged = effectiveRemoteHash !== baseHash;

		if (localHash === effectiveRemoteHash) {
			const converged = localHash !== null && baseHash !== localHash;
			const bothDeleted = localHash === null && baseHash !== null;
			if (converged) {
				summary.matched++;
			}
			summary.noop++;
			noopActions.push({
				type: "noop",
				path,
				localHash,
				baseHash,
				remoteHash: effectiveRemoteHash,
				remoteSeq,
				matched: converged || undefined,
				pruneBase: bothDeleted || undefined,
			});
		} else if (!localChanged && remoteChanged) {
			if (effectiveRemoteHash !== null) {
				summary.pull++;
				pullActions.push({
					type: "pull",
					path,
					localHash,
					baseHash,
					remoteHash: effectiveRemoteHash,
					remoteSeq,
				});
			} else {
				summary.deleteLocal++;
				deleteLocalActions.push({
					type: "delete_local",
					path,
					localHash,
					baseHash,
					remoteHash: null,
					remoteSeq,
				});
			}
		} else if (localChanged && !remoteChanged) {
			if (localHash !== null) {
				summary.push++;
				pushActions.push({
					type: "push",
					path,
					localHash,
					baseHash,
					remoteHash: effectiveRemoteHash,
					remoteSeq,
					expectedRemoteHash: baseHash,
				});
			} else {
				// Deleted locally while unchanged on server.
				summary.deleteRemote++;
				deleteRemoteActions.push({
					type: "delete_remote",
					path,
					localHash: null,
					baseHash,
					remoteHash: effectiveRemoteHash,
					remoteSeq,
					expectedRemoteHash: baseHash,
				});
			}
		} else {
			// Both local and remote changed and diverged (localHash !== effectiveRemoteHash).
			if (localHash !== null && effectiveRemoteHash !== null) {
				summary.conflicts++;
				editEditConflictActions.push({
					type: "conflict",
					path,
					localHash,
					baseHash,
					remoteHash: effectiveRemoteHash,
					remoteSeq,
					conflictKind: "edit_edit",
					conflictPath: allocateConflictPath(path),
				});
			} else if (localHash !== null && effectiveRemoteHash === null) {
				// Local edited while server deleted: preserve local copy as conflict file, remove original.
				summary.conflicts++;
				editDeleteConflictActions.push({
					type: "conflict",
					path,
					localHash,
					baseHash,
					remoteHash: null,
					remoteSeq,
					conflictKind: "edit_delete",
					conflictPath: allocateConflictPath(path),
				});
			} else if (localHash === null && effectiveRemoteHash !== null) {
				// Local deleted while server modified: restore remote version to avoid losing remote edits.
				summary.pull++;
				pullActions.push({
					type: "pull",
					path,
					localHash: null,
					baseHash,
					remoteHash: effectiveRemoteHash,
					remoteSeq,
				});
			}
		}
	}

	const actions: SyncAction[] = [
		...deleteLocalActions,
		...editDeleteConflictActions,
		...editEditConflictActions,
		...pullActions,
		...deleteRemoteActions,
		...pushActions,
		...noopActions,
	];

	const remoteDeleteLocalCount = deleteLocalActions.length + editDeleteConflictActions.length;
	const massDeleteTriggered = !isInitialSync && isMassDeleteTriggered(
		local.size,
		remoteDeleteLocalCount,
		options.massDeleteMinFiles,
		options.massDeleteThresholdPercent,
	);

	return {
		actions,
		summary,
		dirCaseCollisions,
		remoteDeleteLocalCount,
		massDeleteTriggered,
	};
}
