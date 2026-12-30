import { Plugin, requestUrl } from "obsidian";
import { PlainSyncClient } from "./client.ts";
import { StatusDetailModal } from "./modals.ts";
import { PlainSyncSettingTab } from "./settings.ts";
import { SyncEngine } from "./syncEngine.ts";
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
	private isUnloaded = false;

	async onload(): Promise<void> {
		await this.loadSettings();

		this.client = new PlainSyncClient(
			{
				serverUrl: this.settings.serverUrl,
				localUrl: this.settings.localUrl,
				token: this.settings.token,
			},
			(req) => requestUrl(req),
		);

		const vaultFs = new VaultFs(this.app, this.manifest.id);

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass("plainsync-status");
		this.registerDomEvent(this.statusBarEl, "click", () => {
			new StatusDetailModal(this.app, this.syncEngine.getStatus(), () => {
				void this.syncEngine.triggerSync({ manual: true });
			}).open();
		});

		this.syncEngine = new SyncEngine(
			this.app,
			this.settings,
			this.client,
			vaultFs,
			(status) => this.renderStatusBar(status),
		);

		this.renderStatusBar(this.syncEngine.getStatus());

		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: () => {
				void this.syncEngine.triggerSync({ manual: true });
			},
		});

		this.addCommand({
			id: "full-rescan",
			name: "Full rescan",
			callback: () => {
				void this.syncEngine.triggerSync({ manual: true, fullRescan: true });
			},
		});

		this.addSettingTab(new PlainSyncSettingTab(this.app, this));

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

		await this.syncEngine.init();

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

			this.syncEngine.start();
		});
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

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		if (this.syncEngine) {
			this.syncEngine.updateSettings(this.settings);
		}
	}

	private renderStatusBar(status: SyncStatusInfo): void {
		if (!this.statusBarEl) {
			return;
		}
		this.statusBarEl.setText(`PlainSync: ${status.summary}`);
		this.statusBarEl.setAttribute("aria-label", status.detail || status.summary);
		this.statusBarEl.setAttribute("title", status.detail || status.summary);

		this.statusBarEl.removeClass(
			"plainsync-status-syncing",
			"plainsync-status-offline",
			"plainsync-status-conflicts",
			"plainsync-status-error",
		);
		if (status.kind !== "idle") {
			this.statusBarEl.addClass(`plainsync-status-${status.kind}`);
		}
	}
}
