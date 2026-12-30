import { type App, MarkdownView, TFile, normalizePath } from "obsidian";
import {
	IgnoreMatcher,
	isConflictCopyPath,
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

export interface LocalScanResult {
	files: Map<string, LocalFileEntry>;
	unreadablePaths: Set<string>;
	skippedErrors: string[];
	cacheChanged: boolean;
}

export interface TargetedScanResult extends LocalScanResult {
	needsFullScan: boolean;
}

export interface WritePullResult {
	written: boolean;
	changedConcurrently?: boolean;
}

export interface DeleteLocalResult {
	deleted: boolean;
	changedConcurrently?: boolean;
}

export interface ReadForPushResult {
	data: ArrayBuffer;
	hash: string;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export class VaultFs {
	private readonly app: App;
	private readonly pluginId: string;
	private savedState: string | null = null;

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
		const adapter = this.app.vault.adapter;
		if (!await adapter.exists(path)) {
			return { state: createEmptySyncState(), recoveredFromCorruption: false };
		}
		const parsed = parseSyncState(await adapter.read(path));
		this.savedState = parsed.recoveredFromCorruption ? null : serializeSyncState(parsed.state);
		return parsed;
	}

	async saveSyncState(state: SyncState): Promise<void> {
		const serialized = serializeSyncState(state);
		if (serialized === this.savedState) return;
		const path = this.stateFilePath();
		const dir = parentDir(path);
		if (dir) {
			await this.ensureAdapterDir(dir);
		}
		await this.app.vault.adapter.write(path, serialized);
		this.savedState = serialized;
	}

	async scanLocalFiles(
		ignoreMatcher: IgnoreMatcher,
		syncHiddenFiles: boolean,
		hashCache: Record<string, HashCacheEntry>,
		shouldStop?: () => boolean,
		onProgress?: (done: number, total: number) => void,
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
		if (candidates.length > 0) {
			onProgress?.(0, candidates.length);
		}
		let processed = 0;
		for (const cand of candidates) {
			if (shouldStop?.()) {
				break;
			}
			processed++;
			if (files.has(cand.nfcPath)) {
				unreadablePaths.add(cand.nfcPath);
				files.delete(cand.nfcPath);
				skippedErrors.push(`${cand.nfcPath}: duplicate Unicode NFC filename on disk`);
				onProgress?.(processed, candidates.length);
				continue;
			}
			if (unreadablePaths.has(cand.nfcPath)) {
				onProgress?.(processed, candidates.length);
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
				onProgress?.(processed, candidates.length);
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
			onProgress?.(processed, candidates.length);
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

	async scanTargetPaths(
		targetPaths: ReadonlySet<string>,
		ignoreMatcher: IgnoreMatcher,
		syncHiddenFiles: boolean,
		hashCache: Record<string, HashCacheEntry>,
		shouldStop?: () => boolean,
	): Promise<TargetedScanResult> {
		const files = new Map<string, LocalFileEntry>();
		const unreadablePaths = new Set<string>();
		const skippedErrors: string[] = [];
		let cacheChanged = false;
		let needsFullScan = false;

		let normalIndexes: { byNfc: Map<string, TFile[]>; byLower: Map<string, string[]> } | null = null;
		const getNormalIndexes = () => {
			if (!normalIndexes) {
				const byNfc = new Map<string, TFile[]>();
				const byLower = new Map<string, string[]>();
				for (const tfile of this.app.vault.getFiles()) {
					const nfc = normalizeRelPath(tfile.path);
					let nfcList = byNfc.get(nfc);
					if (!nfcList) {
						nfcList = [];
						byNfc.set(nfc, nfcList);
					}
					nfcList.push(tfile);
					const lower = nfc.toLowerCase();
					let lowerList = byLower.get(lower);
					if (!lowerList) {
						lowerList = [];
						byLower.set(lower, lowerList);
					}
					lowerList.push(nfc);
				}
				normalIndexes = { byNfc, byLower };
			}
			return normalIndexes;
		};

		for (const rawTarget of targetPaths) {
			if (shouldStop?.()) {
				break;
			}
			const nfcPath = normalizeRelPath(rawTarget);
			if (!nfcPath || ignoreMatcher.isIgnored(nfcPath)) {
				continue;
			}
			const hidden = isHiddenPath(nfcPath);
			if (!syncHiddenFiles && hidden) {
				continue;
			}
			const pathErr = validateSyncPath(nfcPath);
			if (pathErr) {
				unreadablePaths.add(nfcPath);
				skippedErrors.push(`${nfcPath}: ${pathErr}`);
				continue;
			}

			if (!hidden) {
				const found = this.app.vault.getAbstractFileByPath(normalizePath(nfcPath));
				let matchedFile: TFile | null = null;
				if (found instanceof TFile) {
					const foundNfc = normalizeRelPath(found.path);
					if (foundNfc === nfcPath) {
						matchedFile = found;
					} else if (!targetPaths.has(foundNfc)) {
						needsFullScan = true;
					}
				} else if (found) {
					needsFullScan = true;
					continue;
				}

				if (!matchedFile) {
					const indexes = getNormalIndexes();
					const exact = indexes.byNfc.get(nfcPath);
					if (exact && exact.length > 1) {
						unreadablePaths.add(nfcPath);
						skippedErrors.push(`${nfcPath}: duplicate Unicode NFC filename on disk`);
						continue;
					}
					if (exact && exact.length === 1) {
						matchedFile = exact[0];
					} else {
						const lowerMatches = indexes.byLower.get(nfcPath.toLowerCase());
						if (lowerMatches?.some((p) => !targetPaths.has(p))) {
							needsFullScan = true;
						}
					}
				}

				if (!matchedFile) {
					if (Object.hasOwn(hashCache, nfcPath)) {
						delete hashCache[nfcPath];
						cacheChanged = true;
					}
					continue;
				}

				const { size, mtime } = matchedFile.stat;
				const cached = hashCache[nfcPath];
				if (cached && cached.mtime === mtime && cached.size === size) {
					files.set(nfcPath, {
						path: nfcPath,
						rawPath: matchedFile.path,
						hash: cached.hash,
						size,
						mtime,
						hidden: false,
					});
					continue;
				}
				try {
					const buf = await this.app.vault.readBinary(matchedFile);
					const hash = sha256Hex(buf);
					hashCache[nfcPath] = { hash, size, mtime };
					cacheChanged = true;
					files.set(nfcPath, {
						path: nfcPath,
						rawPath: matchedFile.path,
						hash,
						size,
						mtime,
						hidden: false,
					});
				} catch (err) {
					unreadablePaths.add(nfcPath);
					skippedErrors.push(`${nfcPath}: failed to read (${errorMessage(err)})`);
				}
				continue;
			}

			try {
				const resolved = await this.resolveExactAdapterFile(nfcPath, targetPaths);
				if (resolved.hasOtherCase) {
					needsFullScan = true;
				}
				if (resolved.kind === "duplicate") {
					unreadablePaths.add(nfcPath);
					skippedErrors.push(`${nfcPath}: duplicate Unicode NFC filename on disk`);
					continue;
				}
				if (resolved.kind === "missing") {
					if (Object.hasOwn(hashCache, nfcPath)) {
						delete hashCache[nfcPath];
						cacheChanged = true;
					}
					continue;
				}
				const st = await this.app.vault.adapter.stat(resolved.rawPath);
				if (!st || st.type !== "file") {
					if (Object.hasOwn(hashCache, nfcPath)) {
						delete hashCache[nfcPath];
						cacheChanged = true;
					}
					continue;
				}
				const cached = hashCache[nfcPath];
				if (cached && cached.mtime === st.mtime && cached.size === st.size) {
					files.set(nfcPath, {
						path: nfcPath,
						rawPath: resolved.rawPath,
						hash: cached.hash,
						size: st.size,
						mtime: st.mtime,
						hidden: true,
					});
					continue;
				}
				const buf = await this.app.vault.adapter.readBinary(resolved.rawPath);
				const hash = sha256Hex(buf);
				hashCache[nfcPath] = { hash, size: st.size, mtime: st.mtime };
				cacheChanged = true;
				files.set(nfcPath, {
					path: nfcPath,
					rawPath: resolved.rawPath,
					hash,
					size: st.size,
					mtime: st.mtime,
					hidden: true,
				});
			} catch (err) {
				needsFullScan = true;
				unreadablePaths.add(nfcPath);
				skippedErrors.push(`${nfcPath}: failed to read (${errorMessage(err)})`);
			}
		}

		return { files, unreadablePaths, skippedErrors, cacheChanged, needsFullScan };
	}

	async listConflictFiles(
		ignoreMatcher: IgnoreMatcher,
		syncHiddenFiles: boolean,
		extraHiddenCandidates: Iterable<string> = [],
	): Promise<string[]> {
		const found = new Set<string>();
		for (const tfile of this.app.vault.getFiles()) {
			const nfc = normalizeRelPath(tfile.path);
			if (
				!nfc ||
				ignoreMatcher.isIgnored(nfc) ||
				(!syncHiddenFiles && isHiddenPath(nfc)) ||
				!isConflictCopyPath(nfc)
			) {
				continue;
			}
			found.add(nfc);
		}
		if (syncHiddenFiles) {
			for (const raw of extraHiddenCandidates) {
				const nfc = normalizeRelPath(raw);
				if (
					!nfc ||
					!isHiddenPath(nfc) ||
					!isConflictCopyPath(nfc) ||
					ignoreMatcher.isIgnored(nfc) ||
					found.has(nfc)
				) {
					continue;
				}
				try {
					if (await this.localFileExists(nfc)) {
						found.add(nfc);
					}
				} catch {
					// Best-effort check for hidden conflict copies.
				}
			}
		}
		return Array.from(found).sort();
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
		// An unreadable directory is not evidence that its files were deleted.
		const listed = await this.app.vault.adapter.list(dir);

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
		const data = await this.readLocalBytes(localEntry.path, localEntry.rawPath);
		return { data, hash: sha256Hex(data) };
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

	async localFileExists(path: string): Promise<boolean> {
		const nfc = normalizeRelPath(path);
		if (!isHiddenPath(nfc)) {
			return normalizeRelPath(this.getNormalTFile(nfc)?.path ?? "") === nfc;
		}
		const resolved = await this.resolveExactAdapterFile(nfc);
		return resolved.kind === "file" || resolved.kind === "duplicate";
	}

	private async resolveExactAdapterFile(
		nfcPath: string,
		targetPaths?: ReadonlySet<string>,
	): Promise<
		| { kind: "missing"; hasOtherCase: boolean }
		| { kind: "duplicate"; hasOtherCase: boolean }
		| { kind: "file"; rawPath: string; hasOtherCase: boolean }
	> {
		// An adapter stat can match the new spelling of a case-only rename.
		const adapter = this.app.vault.adapter;
		let dir = "";
		let hasOtherCase = false;
		const segments = nfcPath.split("/");
		for (const segment of segments.slice(0, -1)) {
			const nextNfc = normalizeRelPath(dir ? `${dir}/${segment}` : segment);
			const nextLower = nextNfc.toLowerCase();
			const listed = await adapter.list(dir);
			let exact: string | undefined;
			for (const entry of listed.folders) {
				const entryNfc = normalizeRelPath(entry);
				if (entryNfc === nextNfc) {
					exact = entry;
				} else if (entryNfc.toLowerCase() === nextLower) {
					hasOtherCase = true;
				}
			}
			if (!exact) {
				return { kind: "missing", hasOtherCase };
			}
			dir = exact;
		}
		const listed = await adapter.list(dir);
		const targetLower = nfcPath.toLowerCase();
		const matches: string[] = [];
		for (const entry of listed.files) {
			const entryNfc = normalizeRelPath(entry);
			if (entryNfc === nfcPath) {
				matches.push(entry);
			} else if (entryNfc.toLowerCase() === targetLower && !targetPaths?.has(entryNfc)) {
				hasOtherCase = true;
			}
		}
		if (listed.folders.some((entry) => normalizeRelPath(entry).toLowerCase() === targetLower)) {
			hasOtherCase = true;
		}
		if (matches.length > 1) {
			return { kind: "duplicate", hasOtherCase };
		}
		if (matches.length === 1) {
			return { kind: "file", rawPath: matches[0], hasOtherCase };
		}
		return { kind: "missing", hasOtherCase };
	}

	async writePulledFile(
		nfcPath: string,
		data: ArrayBuffer,
		incomingHash: string,
		expectedLocal: LocalFileEntry | undefined,
		shouldStop: () => boolean,
	): Promise<WritePullResult> {
		const pathErr = validateSyncPath(nfcPath);
		if (pathErr) {
			throw new Error(`Invalid remote path ${nfcPath}: ${pathErr}`);
		}

		const hidden = isHiddenPath(nfcPath);
		const path = normalizePath(expectedLocal?.rawPath ?? nfcPath);
		const vault = this.app.vault;
		const existing = hidden ? null : this.getNormalTFile(path);
		const parent = parentDir(path);
		if (parent) {
			await (hidden ? this.ensureAdapterDir(parent) : this.ensureNormalFolder(parent));
		}

		const changed = { written: false, changedConcurrently: true };
		if (existing?.extension.toLowerCase() === "md") {
			const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
			const incoming = decoder.decode(data);
			const encoder = new TextEncoder();
			const concurrentEdit = new Error("Local file changed during sync.");
			try {
				await vault.process(existing, (current) => {
					const hash = sha256Hex(encoder.encode(current));
					if (shouldStop() || existing.path !== path || this.hasUnsavedEdits(existing, current) ||
						(hash !== expectedLocal?.hash && hash !== incomingHash)) {
						throw concurrentEdit;
					}
					return incoming;
				});
			} catch (err) {
				if (err === concurrentEdit) return changed;
				throw err;
			}
		} else if (existing || (hidden && await vault.adapter.exists(path))) {
			const current = await this.readLocalBytes(nfcPath, path);
			const hash = sha256Hex(current);
			if (shouldStop() || (hash !== expectedLocal?.hash && hash !== incomingHash)) return changed;
			if (existing) {
				if (existing.path !== path) return changed;
				await vault.modifyBinary(existing, data);
			} else {
				await vault.adapter.writeBinary(path, data);
			}
		} else {
			if (shouldStop() || expectedLocal) return changed;
			if (hidden) {
				await vault.adapter.writeBinary(path, data);
			} else {
				await vault.createBinary(path, data);
			}
		}
		return { written: true };
	}

	async writeConflictCopy(conflictNfcPath: string, data: ArrayBuffer, shouldStop: () => boolean): Promise<void> {
		const result = await this.writePulledFile(conflictNfcPath, data, sha256Hex(data), undefined, shouldStop);
		if (!result.written && !shouldStop()) {
			throw new Error("Conflict copy path is already in use.");
		}
	}

	async deleteLocalFile(
		nfcPath: string,
		expectedLocal: LocalFileEntry | undefined,
		shouldStop: () => boolean,
	): Promise<DeleteLocalResult> {
		const hidden = isHiddenPath(nfcPath);
		const path = normalizePath(expectedLocal?.rawPath ?? nfcPath);
		const vault = this.app.vault;
		const file = hidden ? null : this.getNormalTFile(path);
		if (file || (hidden && await vault.adapter.exists(path))) {
			const bytes = await this.readLocalBytes(nfcPath, path);
			if (shouldStop() || sha256Hex(bytes) !== expectedLocal?.hash ||
				(file && (file.path !== path || this.hasUnsavedEdits(file, new TextDecoder().decode(bytes))))) {
				return { deleted: false, changedConcurrently: true };
			}
			if (file) {
				await this.app.fileManager.trashFile(file);
			} else {
				await vault.adapter.trashLocal(path);
			}
		}
		if (!shouldStop()) await this.cleanupEmptyParentDirs(nfcPath);
		return { deleted: true };
	}

	private hasUnsavedEdits(file: TFile, diskText: string): boolean {
		if (file.extension.toLowerCase() !== "md") return false;
		const text = diskText.replace(/\r\n/g, "\n");
		return this.app.workspace.getLeavesOfType("markdown").some(({ view }) =>
			view instanceof MarkdownView && view.file === file && view.editor.getValue() !== text,
		);
	}

	private async cleanupEmptyParentDirs(nfcPath: string): Promise<void> {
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
				} catch (err) {
					if (!this.app.vault.getAbstractFileByPath(norm)) throw err;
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
				} catch (err) {
					if (!(await this.app.vault.adapter.exists(norm))) throw err;
				}
			}
		}
	}
}
