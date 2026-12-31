import { Notice, Plugin, requestUrl, requireApiVersion } from "obsidian";
import { PlainSyncClient } from "./client.ts";
import { StatusDetailModal } from "./modals.ts";
import { PlainSyncSettingTab } from "./settings.ts";
import { SyncEngine, type UpdateSettingsOptions } from "./syncEngine.ts";
import {
	getSecretStore,
	migrateLegacyToken,
	resolveAccessToken,
} from "./tokenStorage.ts";
import {
	DEFAULT_SETTINGS,
	type PlainSyncSettings,
	type SyncStatusInfo,
} from "./types.ts";
import { VaultFs } from "./vaultFs.ts";

export default class PlainSyncPlugin extends Plugin {
	settings: PlainSyncSettings = { ...DEFAULT_SETTINGS };
	client!: PlainSyncClient;
	syncEngine!: SyncEngine;

	private statusBarEl: HTMLElement | null = null;
	private ribbonEl: HTMLElement | null = null;
	private settingTab: PlainSyncSettingTab | null = null;
	private isUnloaded = false;

	async onload(): Promise<void> {
		await this.loadSettings();
		if (this.isUnloaded) return;

		if (migrateLegacyToken(this.getKeychainStore(), this.settings, this.app.vault.getName())) {
			await this.saveData(this.settings);
			if (this.isUnloaded) return;
		}

		this.client = new PlainSyncClient(
			{
				serverUrl: this.settings.serverUrl,
				localUrl: this.settings.localUrl,
				token: this.getEffectiveToken(),
			},
			(req) => requestUrl(req),
		);

		const vaultFs = new VaultFs(this.app, this.manifest.id);

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass("plainsync-status");
		this.registerDomEvent(this.statusBarEl, "click", () => {
			this.openStatusModal();
		});

		this.ribbonEl = this.addRibbonIcon("refresh-cw", "Show PlainSync status", () => {
			this.openStatusModal();
		});

		this.syncEngine = new SyncEngine(
			this.app,
			this.settings,
			this.client,
			vaultFs,
			(status) => this.handleStatusChange(status),
		);

		this.handleStatusChange(this.syncEngine.getStatus());

		this.addCommand({
			id: "show-sync-status",
			name: "Show sync status",
			callback: () => {
				this.openStatusModal();
			},
		});

		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: () => {
				void this.syncEngine.triggerSync({ manual: true });
			},
		});

		this.addCommand({
			id: "toggle-pause",
			name: "Pause or resume sync",
			callback: () => {
				void this.togglePause();
			},
		});

		this.addCommand({
			id: "full-rescan",
			name: "Full rescan",
			callback: () => {
				void this.syncEngine.triggerSync({ manual: true, fullRescan: true });
			},
		});

		this.settingTab = new PlainSyncSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.registerDomEvent(window.document, "visibilitychange", () => {
			this.syncEngine.handleVisibilityChange(window.document.hidden);
		});
		this.registerDomEvent(window, "pagehide", () => {
			this.syncEngine.handleVisibilityChange(true);
		});
		this.registerDomEvent(window, "online", () => {
			this.syncEngine.handleOnlineChange(true);
		});
		this.registerDomEvent(window, "offline", () => {
			this.syncEngine.handleOnlineChange(false);
		});

		this.app.workspace.onLayoutReady(() => {
			if (this.isUnloaded) {
				return;
			}
			this.registerEvent(
				this.app.vault.on("create", (file) => this.syncEngine.handleVaultEvent(file)),
			);
			this.registerEvent(
				this.app.vault.on("modify", (file) => this.syncEngine.handleVaultEvent(file)),
			);
			this.registerEvent(
				this.app.vault.on("delete", (file) => this.syncEngine.handleVaultEvent(file)),
			);
			this.registerEvent(
				this.app.vault.on("rename", (file, oldPath) =>
					this.syncEngine.handleVaultEvent(file, oldPath),
				),
			);
			this.registerEvent(
				this.app.workspace.on("editor-change", () =>
					this.syncEngine.handleEditorActivity(),
				),
			);

			void this.syncEngine.init().then(() => {
				if (!this.isUnloaded) {
					this.syncEngine.start();
				}
			}).catch((err) => {
				console.error("[PlainSync] Failed to initialize sync state:", err);
			});
		});
	}

	getKeychainStore() {
		return requireApiVersion("1.11.4") ? getSecretStore(this.app) : null;
	}

	getEffectiveToken(): string {
		return resolveAccessToken(this.getKeychainStore(), this.settings);
	}

	async togglePause(): Promise<void> {
		this.settings.paused = !this.settings.paused;
		await this.saveSettings();
		new Notice(this.settings.paused ? "PlainSync paused." : "PlainSync resumed.");
	}

	openStatusModal(): void {
		new StatusDetailModal(
			this.app,
			this.syncEngine.getStatus(),
			this.settings.paused,
			() => {
				void this.togglePause();
			},
			() => {
				void this.syncEngine.triggerSync({ manual: true });
			},
		).open();
	}

	onunload(): void {
		this.isUnloaded = true;
		if (this.syncEngine) {
			this.syncEngine.dispose();
		}
	}

	async loadSettings(): Promise<void> {
		const raw: unknown = await this.loadData();
		const loaded = raw && typeof raw === "object" && !Array.isArray(raw)
			? (raw as Partial<PlainSyncSettings>)
			: {};
		this.settings = {
			...DEFAULT_SETTINGS,
			...loaded,
			ignorePatterns: Array.isArray(loaded.ignorePatterns)
				? loaded.ignorePatterns.filter((p): p is string => typeof p === "string")
				: [...DEFAULT_SETTINGS.ignorePatterns],
		};
	}

	async saveSettings(opts?: UpdateSettingsOptions): Promise<void> {
		await this.saveData(this.settings);
		if (this.syncEngine) {
			this.syncEngine.updateSettings(this.settings, {
				...opts,
				effectiveToken: this.getEffectiveToken(),
			});
		}
	}

	private handleStatusChange(status: SyncStatusInfo): void {
		const statusClasses = [
			"plainsync-status-syncing",
			"plainsync-status-paused",
			"plainsync-status-offline",
			"plainsync-status-conflicts",
			"plainsync-status-error",
		];
		const label = `PlainSync: ${status.summary}`;
		const tooltip = status.detail || status.summary;

		if (this.statusBarEl) {
			this.statusBarEl.setText(label);
			this.statusBarEl.setAttribute("aria-label", tooltip);
			this.statusBarEl.setAttribute("title", tooltip);
			this.statusBarEl.removeClass(...statusClasses);
			if (status.kind !== "idle") {
				this.statusBarEl.addClass(`plainsync-status-${status.kind}`);
			}
		}

		if (this.ribbonEl) {
			this.ribbonEl.setAttribute("aria-label", `${label} — ${tooltip}`);
			this.ribbonEl.removeClass(...statusClasses);
			if (status.kind !== "idle") {
				this.ribbonEl.addClass(`plainsync-status-${status.kind}`);
			}
		}

		this.settingTab?.updateStatus(status);
	}
}
