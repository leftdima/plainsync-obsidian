import { type App, TFile, normalizePath } from "obsidian";
import {
	IgnoreMatcher,
	isHiddenPath,
	normalizeRelPath,
	parentDir,
	validateSyncPath,
} from "./paths.ts";
import { sha256Hex } from "./sha256.ts";
import {
	createEmptySyncState,
	parseSyncState,
	serializeSyncState,
	type ParsedSyncState,
} from "./syncState.ts";
import type { HashCacheEntry, LocalFileEntry, SyncState } from "./types.ts";

const ECHO_GRACE_MS = 2500;

interface EchoRecord {
	expiresAt: number;
	expectedSize?: number;
	deleted?: boolean;
}

export class EchoGuard {
	private readonly inFlight = new Set<string>();
	private readonly recent = new Map<string, EchoRecord>();

	begin(nfcPath: string): void {
		this.inFlight.add(nfcPath);
	}

	endWrite(nfcPath: string, size: number): void {
		this.inFlight.delete(nfcPath);
		this.recent.set(nfcPath, {
			expiresAt: Date.now() + ECHO_GRACE_MS,
			expectedSize: size,
		});
		this.pruneExpired();
	}

	endDelete(nfcPath: string): void {
		this.inFlight.delete(nfcPath);
		this.recent.set(nfcPath, {
			expiresAt: Date.now() + ECHO_GRACE_MS,
			deleted: true,
		});
		this.pruneExpired();
	}

	endAborted(nfcPath: string): void {
		this.inFlight.delete(nfcPath);
	}

	shouldSuppress(nfcPath: string, currentSize?: number): boolean {
		if (this.inFlight.has(nfcPath)) {
			return true;
		}
		const rec = this.recent.get(nfcPath);
		if (!rec) {
			return false;
		}
		if (Date.now() > rec.expiresAt) {
			this.recent.delete(nfcPath);
			return false;
		}
		if (rec.deleted) {
			return true;
		}
		if (currentSize !== undefined && rec.expectedSize !== undefined && currentSize !== rec.expectedSize) {
			this.recent.delete(nfcPath);
			return false;
		}
		return true;
	}

	clear(): void {
		this.inFlight.clear();
		this.recent.clear();
	}

	private pruneExpired(): void {
		if (this.recent.size <= 256) {
			return;
		}
		const now = Date.now();
		for (const [k, v] of this.recent.entries()) {
			if (now > v.expiresAt) {
				this.recent.delete(k);
			}
		}
	}
}

export interface LocalScanResult {
	files: Map<string, LocalFileEntry>;
	unreadablePaths: Set<string>;
	skippedErrors: string[];
	cacheChanged: boolean;
}

export interface WritePullResult {
	written: boolean;
	changedConcurrently?: boolean;
	size?: number;
	mtime?: number;
}

export interface DeleteLocalResult {
	deleted: boolean;
	changedConcurrently?: boolean;
}

export interface ReadForPushResult {
	data: ArrayBuffer;
	hash: string;
	size: number;
	mtime: number;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export class VaultFs {
	private readonly app: App;
	private readonly pluginId: string;
	readonly echoGuard = new EchoGuard();

	constructor(app: App, pluginId: string) {
		this.app = app;
		this.pluginId = pluginId;
	}

	get configDir(): string {
		return normalizeRelPath(this.app.vault.configDir);
	}

	private stateFilePath(): string {
		return normalizePath(`${this.app.vault.configDir}/plugins/${this.pluginId}/sync-state.json`);
	}

	async loadSyncState(): Promise<ParsedSyncState> {
		const path = this.stateFilePath();
		try {
			const exists = await this.app.vault.adapter.exists(path);
			if (!exists) {
				return { state: createEmptySyncState(), recoveredFromCorruption: false };
			}
			const raw = await this.app.vault.adapter.read(path);
			return parseSyncState(raw);
		} catch {
			return { state: createEmptySyncState(), recoveredFromCorruption: true };
		}
	}

	async saveSyncState(state: SyncState): Promise<void> {
		const path = this.stateFilePath();
		const dir = parentDir(path);
		if (dir) {
			await this.ensureAdapterDir(dir);
		}
		await this.app.vault.adapter.write(path, serializeSyncState(state));
	}

	async scanLocalFiles(
		ignoreMatcher: IgnoreMatcher,
		syncHiddenFiles: boolean,
		hashCache: Record<string, HashCacheEntry>,
		shouldStop?: () => boolean,
	): Promise<LocalScanResult> {
		const files = new Map<string, LocalFileEntry>();
		const unreadablePaths = new Set<string>();
		const skippedErrors: string[] = [];
		let cacheChanged = false;

		const seenRawPaths = new Set<string>();
		const candidates: Array<{
			nfcPath: string;
			rawPath: string;
			size: number;
			mtime: number;
			hidden: boolean;
			tfile?: TFile;
		}> = [];

		// 1. Standard non-hidden files from Obsidian Vault cache.
		for (const tfile of this.app.vault.getFiles()) {
			const nfcPath = normalizeRelPath(tfile.path);
			seenRawPaths.add(normalizePath(tfile.path));
			if (ignoreMatcher.isIgnored(nfcPath)) {
				continue;
			}
			if (!syncHiddenFiles && isHiddenPath(nfcPath)) {
				continue;
			}
			const pathErr = validateSyncPath(nfcPath);
			if (pathErr) {
				unreadablePaths.add(nfcPath);
				skippedErrors.push(`${nfcPath}: ${pathErr}`);
				continue;
			}
			candidates.push({
				nfcPath,
				rawPath: tfile.path,
				size: tfile.stat.size,
				mtime: tfile.stat.mtime,
				hidden: isHiddenPath(nfcPath),
				tfile,
			});
		}

		// 2. Hidden dotfiles outside configDir via vault adapter.
		if (syncHiddenFiles) {
			await this.walkAdapterHiddenFiles(
				"",
				ignoreMatcher,
				seenRawPaths,
				candidates,
				unreadablePaths,
				skippedErrors,
				shouldStop,
			);
		}

		// 3. Detect duplicate NFC collisions and compute SHA-256 only when mtime/size changed.
		for (const cand of candidates) {
			if (shouldStop?.()) {
				break;
			}
			if (files.has(cand.nfcPath)) {
				unreadablePaths.add(cand.nfcPath);
				files.delete(cand.nfcPath);
				skippedErrors.push(`${cand.nfcPath}: duplicate Unicode NFC filename on disk`);
				continue;
			}
			if (unreadablePaths.has(cand.nfcPath)) {
				continue;
			}

			const cached = hashCache[cand.nfcPath];
			if (cached && cached.mtime === cand.mtime && cached.size === cand.size) {
				files.set(cand.nfcPath, {
					path: cand.nfcPath,
					rawPath: cand.rawPath,
					hash: cached.hash,
					size: cand.size,
					mtime: cand.mtime,
					hidden: cand.hidden,
				});
				continue;
			}

			try {
				const buf = cand.tfile && !cand.hidden
					? await this.app.vault.readBinary(cand.tfile)
					: await this.app.vault.adapter.readBinary(cand.rawPath);
				const hash = sha256Hex(buf);
				hashCache[cand.nfcPath] = {
					hash,
					size: cand.size,
					mtime: cand.mtime,
				};
				cacheChanged = true;
				files.set(cand.nfcPath, {
					path: cand.nfcPath,
					rawPath: cand.rawPath,
					hash,
					size: cand.size,
					mtime: cand.mtime,
					hidden: cand.hidden,
				});
			} catch (err) {
				unreadablePaths.add(cand.nfcPath);
				skippedErrors.push(`${cand.nfcPath}: failed to read (${errorMessage(err)})`);
			}
		}

		// 4. Prune stale cache entries for deleted files (unless scan was aborted early).
		if (!shouldStop?.()) {
			for (const key of Object.keys(hashCache)) {
				if (!files.has(key) && !unreadablePaths.has(key)) {
					delete hashCache[key];
					cacheChanged = true;
				}
			}
		}

		return { files, unreadablePaths, skippedErrors, cacheChanged };
	}

	private async walkAdapterHiddenFiles(
		dir: string,
		ignoreMatcher: IgnoreMatcher,
		seenRawPaths: Set<string>,
		out: Array<{
			nfcPath: string;
			rawPath: string;
			size: number;
			mtime: number;
			hidden: boolean;
		}>,
		unreadablePaths: Set<string>,
		skippedErrors: string[],
		shouldStop?: () => boolean,
	): Promise<void> {
		if (shouldStop?.()) {
			return;
		}
		let listed: { files: string[]; folders: string[] };
		try {
			listed = await this.app.vault.adapter.list(dir);
		} catch (err) {
			if (dir) {
				skippedErrors.push(`${dir}: failed to list directory (${errorMessage(err)})`);
			}
			return;
		}

		for (const fileRaw of listed.files) {
			if (shouldStop?.()) {
				return;
			}
			const normRaw = normalizePath(fileRaw);
			if (seenRawPaths.has(normRaw)) {
				continue;
			}
			const nfcPath = normalizeRelPath(normRaw);
			if (ignoreMatcher.isIgnored(nfcPath)) {
				continue;
			}
			// Only manage dotfiles or files inside hidden folders via adapter.
			if (!isHiddenPath(nfcPath)) {
				continue;
			}
			const pathErr = validateSyncPath(nfcPath);
			if (pathErr) {
				unreadablePaths.add(nfcPath);
				skippedErrors.push(`${nfcPath}: ${pathErr}`);
				continue;
			}
			try {
				const st = await this.app.vault.adapter.stat(normRaw);
				if (!st || st.type !== "file") {
					continue;
				}
				out.push({
					nfcPath,
					rawPath: normRaw,
					size: st.size,
					mtime: st.mtime,
					hidden: true,
				});
			} catch (err) {
				unreadablePaths.add(nfcPath);
				skippedErrors.push(`${nfcPath}: failed to stat (${errorMessage(err)})`);
			}
		}

		for (const folderRaw of listed.folders) {
			if (shouldStop?.()) {
				return;
			}
			const normFolder = normalizePath(folderRaw);
			const nfcFolder = normalizeRelPath(normFolder);
			if (ignoreMatcher.isDirIgnored(nfcFolder)) {
				continue;
			}
			await this.walkAdapterHiddenFiles(
				normFolder,
				ignoreMatcher,
				seenRawPaths,
				out,
				unreadablePaths,
				skippedErrors,
				shouldStop,
			);
		}
	}

	async readLocalFileForPush(localEntry: LocalFileEntry): Promise<ReadForPushResult> {
		if (!localEntry.hidden) {
			const existing = this.getNormalTFile(localEntry.rawPath) ?? this.getNormalTFile(localEntry.path);
			if (!existing) {
				throw new Error("Local file disappeared before upload");
			}
			const data = await this.app.vault.readBinary(existing);
			return {
				data,
				hash: sha256Hex(data),
				size: existing.stat.size,
				mtime: existing.stat.mtime,
			};
		}

		const data = await this.app.vault.adapter.readBinary(localEntry.rawPath);
		const st = await this.app.vault.adapter.stat(localEntry.rawPath);
		return {
			data,
			hash: sha256Hex(data),
			size: st?.size ?? data.byteLength,
			mtime: st?.mtime ?? localEntry.mtime,
		};
	}

	async readLocalBytes(nfcPath: string, rawPath?: string): Promise<ArrayBuffer> {
		const targetRaw = rawPath ?? normalizePath(nfcPath);
		if (!isHiddenPath(nfcPath)) {
			const existing = this.getNormalTFile(targetRaw) ?? this.getNormalTFile(nfcPath);
			if (existing) {
				return this.app.vault.readBinary(existing);
			}
		}
		return this.app.vault.adapter.readBinary(targetRaw);
	}

	/**
	 * Safely writes a pulled file, re-checking whether the local file changed during the sync pass
	 * so fresh edits in an open editor tab are never overwritten.
	 */
	async writePulledFile(
		nfcPath: string,
		data: ArrayBuffer,
		incomingHash: string,
		expectedLocal: LocalFileEntry | undefined,
	): Promise<WritePullResult> {
		const pathErr = validateSyncPath(nfcPath);
		if (pathErr) {
			throw new Error(`Invalid remote path ${nfcPath}: ${pathErr}`);
		}

		const hidden = isHiddenPath(nfcPath);
		const targetPath = normalizePath(expectedLocal?.rawPath ?? nfcPath);

		if (!hidden) {
			const existing = this.getNormalTFile(targetPath) ?? this.getNormalTFile(nfcPath);
			if (existing) {
				if (await this.hasNormalFileChanged(existing, expectedLocal, incomingHash)) {
					return { written: false, changedConcurrently: true };
				}
				this.echoGuard.begin(nfcPath);
				try {
					await this.app.vault.modifyBinary(existing, data);
					this.echoGuard.endWrite(nfcPath, existing.stat.size);
					return {
						written: true,
						size: existing.stat.size,
						mtime: existing.stat.mtime,
					};
				} catch (err) {
					this.echoGuard.endAborted(nfcPath);
					throw err;
				}
			}

			// File does not exist locally yet: make sure no hidden/raw race created it.
			const parent = parentDir(nfcPath);
			if (parent) {
				await this.ensureNormalFolder(parent);
			}
			this.echoGuard.begin(nfcPath);
			try {
				const created = await this.app.vault.createBinary(normalizePath(nfcPath), data);
				this.echoGuard.endWrite(nfcPath, created.stat.size);
				return {
					written: true,
					size: created.stat.size,
					mtime: created.stat.mtime,
				};
			} catch (err) {
				this.echoGuard.endAborted(nfcPath);
				throw err;
			}
		}

		// Hidden file: operate via vault.adapter without casting to FileSystemAdapter.
		const existingStat = await this.app.vault.adapter.stat(targetPath);
		if (existingStat && existingStat.type === "file") {
			if (await this.hasHiddenFileChanged(targetPath, existingStat, expectedLocal, incomingHash)) {
				return { written: false, changedConcurrently: true };
			}
		}
		const parent = parentDir(nfcPath);
		if (parent) {
			await this.ensureAdapterDir(parent);
		}
		this.echoGuard.begin(nfcPath);
		try {
			await this.app.vault.adapter.writeBinary(targetPath, data);
			const st = await this.app.vault.adapter.stat(targetPath);
			const size = st?.size ?? data.byteLength;
			this.echoGuard.endWrite(nfcPath, size);
			return {
				written: true,
				size,
				mtime: st?.mtime ?? Date.now(),
			};
		} catch (err) {
			this.echoGuard.endAborted(nfcPath);
			throw err;
		}
	}

	async writeConflictCopy(conflictNfcPath: string, data: ArrayBuffer): Promise<void> {
		const pathErr = validateSyncPath(conflictNfcPath);
		if (pathErr) {
			throw new Error(`Invalid conflict path ${conflictNfcPath}: ${pathErr}`);
		}
		const norm = normalizePath(conflictNfcPath);
		const hidden = isHiddenPath(conflictNfcPath);

		if (!hidden) {
			const parent = parentDir(conflictNfcPath);
			if (parent) {
				await this.ensureNormalFolder(parent);
			}
			this.echoGuard.begin(conflictNfcPath);
			try {
				const existing = this.getNormalTFile(norm);
				if (existing) {
					await this.app.vault.modifyBinary(existing, data);
				} else {
					await this.app.vault.createBinary(norm, data);
				}
				this.echoGuard.endWrite(conflictNfcPath, data.byteLength);
			} catch (err) {
				this.echoGuard.endAborted(conflictNfcPath);
				throw err;
			}
			return;
		}

		const parent = parentDir(conflictNfcPath);
		if (parent) {
			await this.ensureAdapterDir(parent);
		}
		this.echoGuard.begin(conflictNfcPath);
		try {
			await this.app.vault.adapter.writeBinary(norm, data);
			this.echoGuard.endWrite(conflictNfcPath, data.byteLength);
		} catch (err) {
			this.echoGuard.endAborted(conflictNfcPath);
			throw err;
		}
	}

	async deleteLocalFile(
		nfcPath: string,
		expectedLocal: LocalFileEntry | undefined,
		moveHiddenToTrash: boolean,
	): Promise<DeleteLocalResult> {
		const hidden = isHiddenPath(nfcPath);
		const targetRaw = normalizePath(expectedLocal?.rawPath ?? nfcPath);

		if (!hidden) {
			const existing = this.getNormalTFile(targetRaw) ?? this.getNormalTFile(nfcPath);
			if (!existing) {
				await this.cleanupEmptyParentDirs(nfcPath);
				return { deleted: true };
			}
			if (expectedLocal && await this.hasNormalFileChanged(existing, expectedLocal, null)) {
				return { deleted: false, changedConcurrently: true };
			}
			this.echoGuard.begin(nfcPath);
			try {
				await this.app.fileManager.trashFile(existing);
				this.echoGuard.endDelete(nfcPath);
			} catch (err) {
				this.echoGuard.endAborted(nfcPath);
				throw err;
			}
			await this.cleanupEmptyParentDirs(nfcPath);
			return { deleted: true };
		}

		const st = await this.app.vault.adapter.stat(targetRaw);
		if (!st || st.type !== "file") {
			await this.cleanupEmptyParentDirs(nfcPath);
			return { deleted: true };
		}
		if (expectedLocal && await this.hasHiddenFileChanged(targetRaw, st, expectedLocal, null)) {
			return { deleted: false, changedConcurrently: true };
		}

		this.echoGuard.begin(nfcPath);
		try {
			if (moveHiddenToTrash) {
				await this.archiveHiddenToObsidianTrash(targetRaw, nfcPath);
			}
			await this.app.vault.adapter.remove(targetRaw);
			this.echoGuard.endDelete(nfcPath);
		} catch (err) {
			this.echoGuard.endAborted(nfcPath);
			throw err;
		}
		await this.cleanupEmptyParentDirs(nfcPath);
		return { deleted: true };
	}

	async cleanupEmptyParentDirs(nfcPath: string): Promise<void> {
		let dir = parentDir(nfcPath);
		const configLower = this.configDir.toLowerCase();

		while (dir) {
			const lower = dir.toLowerCase();
			if (
				lower === configLower ||
				lower === ".trash" ||
				lower === ".git" ||
				lower === ".sync-trash"
			) {
				break;
			}
			const normDir = normalizePath(dir);
			try {
				const listed = await this.app.vault.adapter.list(normDir);
				if (listed.files.length > 0 || listed.folders.length > 0) {
					break;
				}
				await this.app.vault.adapter.rmdir(normDir, false);
			} catch {
				break;
			}
			dir = parentDir(dir);
		}
	}

	private async archiveHiddenToObsidianTrash(rawPath: string, nfcPath: string): Promise<void> {
		const data = await this.app.vault.adapter.readBinary(rawPath);
		const trashPath = normalizePath(`.trash/${nfcPath}`);
		const trashParent = parentDir(trashPath);
		if (trashParent) {
			await this.ensureAdapterDir(trashParent);
		}
		await this.app.vault.adapter.writeBinary(trashPath, data);
	}

	private async hasNormalFileChanged(
		file: TFile,
		expectedLocal: LocalFileEntry | undefined,
		incomingHash: string | null,
	): Promise<boolean> {
		if (!expectedLocal) {
			const curBytes = await this.app.vault.readBinary(file);
			const curHash = sha256Hex(curBytes);
			return incomingHash === null || curHash !== incomingHash;
		}
		if (file.stat.mtime === expectedLocal.mtime && file.stat.size === expectedLocal.size) {
			return false;
		}
		const curBytes = await this.app.vault.readBinary(file);
		const curHash = sha256Hex(curBytes);
		if (curHash === expectedLocal.hash) {
			return false;
		}
		if (incomingHash !== null && curHash === incomingHash) {
			return false;
		}
		return true;
	}

	private async hasHiddenFileChanged(
		rawPath: string,
		st: { mtime: number; size: number },
		expectedLocal: LocalFileEntry | undefined,
		incomingHash: string | null,
	): Promise<boolean> {
		if (!expectedLocal) {
			const curBytes = await this.app.vault.adapter.readBinary(rawPath);
			const curHash = sha256Hex(curBytes);
			return incomingHash === null || curHash !== incomingHash;
		}
		if (st.mtime === expectedLocal.mtime && st.size === expectedLocal.size) {
			return false;
		}
		const curBytes = await this.app.vault.adapter.readBinary(rawPath);
		const curHash = sha256Hex(curBytes);
		if (curHash === expectedLocal.hash) {
			return false;
		}
		if (incomingHash !== null && curHash === incomingHash) {
			return false;
		}
		return true;
	}

	private getNormalTFile(path: string): TFile | null {
		const found = this.app.vault.getAbstractFileByPath(normalizePath(path));
		return found instanceof TFile ? found : null;
	}

	private async ensureNormalFolder(nfcDir: string): Promise<void> {
		const segments = nfcDir.split("/").filter(Boolean);
		let current = "";
		for (const seg of segments) {
			current = current ? `${current}/${seg}` : seg;
			const norm = normalizePath(current);
			if (!this.app.vault.getAbstractFileByPath(norm)) {
				try {
					await this.app.vault.createFolder(norm);
				} catch {
					// Folder may already exist on disk or have been created concurrently.
				}
			}
		}
	}

	private async ensureAdapterDir(nfcDir: string): Promise<void> {
		const segments = nfcDir.split("/").filter(Boolean);
		let current = "";
		for (const seg of segments) {
			current = current ? `${current}/${seg}` : seg;
			const norm = normalizePath(current);
			if (!(await this.app.vault.adapter.exists(norm))) {
				try {
					await this.app.vault.adapter.mkdir(norm);
				} catch {
					// Directory may already exist concurrently.
				}
			}
		}
	}
}
