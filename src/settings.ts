import {
	type App,
	type ButtonComponent,
	Notice,
	PluginSettingTab,
	requireApiVersion,
	SecretComponent,
	Setting,
	type SettingDefinitionItem,
} from "obsidian";
import { ImportConfigModal } from "./modals.ts";
import type PlainSyncPlugin from "./main.ts";
import { storeAccessToken } from "./tokenStorage.ts";
import {
	DEFAULT_POLL_INTERVAL_SECONDS,
	MIN_POLL_INTERVAL_SECONDS,
	type SyncStatusInfo,
} from "./types.ts";

export class PlainSyncSettingTab extends PluginSettingTab {
	private readonly plugin: PlainSyncPlugin;
	private statusSetting: Setting | null = null;
	private pauseButton: ButtonComponent | null = null;

	constructor(app: App, plugin: PlainSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	updateStatus(status: SyncStatusInfo): void {
		if (this.statusSetting && this.statusSetting.settingEl.isConnected) {
			this.renderStatusDescription(this.statusSetting, status);
		}
		if (this.pauseButton) {
			this.pauseButton.setButtonText(this.plugin.settings.paused ? "Resume" : "Pause");
		}
	}

	hide(): void {
		this.statusSetting = null;
		this.pauseButton = null;
		super.hide();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				type: "group",
				heading: "Status",
				items: [
					{
						name: "Sync status",
						desc: "",
						render: (setting) => {
							this.bindStatusSetting(setting);
						},
					},
				],
			},
			{
				type: "group",
				heading: "Connection",
				items: [
					{
						name: "Import config",
						desc: "Paste the single-line import URI generated on the server.",
						render: (setting) => {
							setting.addButton((button) =>
								button
									.setButtonText("Import config")
									.setCta()
									.onClick(() => this.openImportModal()),
							);
						},
					},
					{
						name: "Server URL",
						desc: "Primary server address, such as your public tunnel or HTTPS endpoint.",
						control: {
							type: "text",
							key: "serverUrl",
							placeholder: "https://sync.example.com",
						},
					},
					{
						name: "Local URL",
						desc: "Optional LAN server address tried first with a short timeout before falling back to server URL.",
						control: {
							type: "text",
							key: "localUrl",
							placeholder: "http://192.168.1.10:8787",
						},
					},
					{
						name: "Access token",
						desc: "Device bearer token created on the server.",
						render: (setting) => {
							this.renderTokenControl(setting);
						},
					},
				],
			},
			{
				type: "group",
				heading: "Synchronization",
				items: [
					{
						name: "Sync hidden files",
						desc: "Include dotfiles outside the configuration folder, such as .gitignore.",
						control: {
							type: "toggle",
							key: "syncHiddenFiles",
						},
					},
					{
						name: "Ignore patterns",
						desc: "One glob pattern per line (for example **/*.bak or private/).",
						control: {
							type: "textarea",
							key: "ignorePatterns",
							placeholder: "**/*.bak\nprivate/",
							rows: 4,
						},
					},
					{
						name: "Poll interval (seconds)",
						desc: "How often to check the server for remote changes (minimum 2 seconds).",
						control: {
							type: "number",
							key: "pollIntervalSeconds",
							placeholder: String(DEFAULT_POLL_INTERVAL_SECONDS),
							min: MIN_POLL_INTERVAL_SECONDS,
							step: 1,
							validate: (value) =>
								Number.isFinite(value) && value >= MIN_POLL_INTERVAL_SECONDS
									? undefined
									: `Must be at least ${MIN_POLL_INTERVAL_SECONDS} seconds.`,
						},
					},
					{
						name: "Sync activity notifications",
						desc: "Show brief notifications when files are uploaded, downloaded, or deleted.",
						control: {
							type: "toggle",
							key: "notifyOnSync",
						},
					},
					{
						name: "Debug logging",
						desc: "Write diagnostic sync messages to the developer console.",
						control: {
							type: "toggle",
							key: "debugLogging",
						},
					},
				],
			},
			{
				type: "group",
				heading: "Actions",
				items: [
					{
						name: "Test connection",
						desc: "Verify server reachability, protocol compatibility, and vault identity.",
						render: (setting) => {
							setting.addButton((button) =>
								button
									.setButtonText("Test connection")
									.onClick(() => {
										void this.handleTestConnection(button);
									}),
							);
						},
					},
					{
						name: "Full rescan",
						desc: "Re-hash all local files and reconcile against the full server index.",
						render: (setting) => {
							setting.addButton((button) =>
								button
									.setButtonText("Full rescan")
									.onClick(() => {
										void this.plugin.syncEngine.triggerSync({
											manual: true,
											fullRescan: true,
										});
									}),
							);
						},
					},
				],
			},
		];
	}

	getControlValue(key: string): unknown {
		switch (key) {
			case "serverUrl":
				return this.plugin.settings.serverUrl;
			case "localUrl":
				return this.plugin.settings.localUrl;
			case "syncHiddenFiles":
				return this.plugin.settings.syncHiddenFiles;
			case "ignorePatterns":
				return this.plugin.settings.ignorePatterns.join("\n");
			case "pollIntervalSeconds":
				return this.plugin.settings.pollIntervalSeconds;
			case "notifyOnSync":
				return this.plugin.settings.notifyOnSync;
			case "debugLogging":
				return this.plugin.settings.debugLogging;
			default:
				return undefined;
		}
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		switch (key) {
			case "serverUrl":
				if (typeof value === "string") {
					this.plugin.settings.serverUrl = value.trim().replace(/\/+$/, "");
					await this.plugin.saveSettings();
				}
				break;
			case "localUrl":
				if (typeof value === "string") {
					this.plugin.settings.localUrl = value.trim().replace(/\/+$/, "");
					await this.plugin.saveSettings();
				}
				break;
			case "syncHiddenFiles":
				if (typeof value === "boolean") {
					this.plugin.settings.syncHiddenFiles = value;
					await this.plugin.saveSettings();
				}
				break;
			case "ignorePatterns":
				if (typeof value === "string") {
					this.plugin.settings.ignorePatterns = value
						.split(/\r?\n/)
						.map((line) => line.trim())
						.filter((line) => line.length > 0);
					await this.plugin.saveSettings();
				}
				break;
			case "pollIntervalSeconds":
				if (typeof value === "number" && Number.isFinite(value)) {
					const parsed = Math.floor(value);
					if (parsed >= MIN_POLL_INTERVAL_SECONDS) {
						this.plugin.settings.pollIntervalSeconds = parsed;
						await this.plugin.saveSettings();
					}
				}
				break;
			case "notifyOnSync":
				if (typeof value === "boolean") {
					this.plugin.settings.notifyOnSync = value;
					await this.plugin.saveSettings();
				}
				break;
			case "debugLogging":
				if (typeof value === "boolean") {
					this.plugin.settings.debugLogging = value;
					await this.plugin.saveSettings();
				}
				break;
		}
	}

	// Fallback for Obsidian versions older than 1.13.0 (minAppVersion is 1.6.6).
	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl).setName("Status").setHeading();
		this.bindStatusSetting(new Setting(containerEl).setName("Sync status"));

		new Setting(containerEl).setName("Connection").setHeading();

		new Setting(containerEl)
			.setName("Import config")
			.setDesc("Paste the single-line import URI generated on the server.")
			.addButton((button) =>
				button
					.setButtonText("Import config")
					.setCta()
					.onClick(() => this.openImportModal()),
			);

		new Setting(containerEl)
			.setName("Server URL")
			.setDesc("Primary server address, such as your public tunnel or HTTPS endpoint.")
			.addText((text) =>
				text
					.setPlaceholder("https://sync.example.com")
					.setValue(this.plugin.settings.serverUrl)
					.onChange(async (value) => {
						await this.setControlValue("serverUrl", value);
					}),
			);

		new Setting(containerEl)
			.setName("Local URL")
			.setDesc("Optional LAN server address tried first with a short timeout before falling back to server URL.")
			.addText((text) =>
				text
					.setPlaceholder("http://192.168.1.10:8787")
					.setValue(this.plugin.settings.localUrl)
					.onChange(async (value) => {
						await this.setControlValue("localUrl", value);
					}),
			);

		this.renderTokenControl(
			new Setting(containerEl)
				.setName("Access token")
				.setDesc("Device bearer token created on the server."),
		);

		new Setting(containerEl).setName("Synchronization").setHeading();

		new Setting(containerEl)
			.setName("Sync hidden files")
			.setDesc("Include dotfiles outside the configuration folder, such as .gitignore.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.syncHiddenFiles)
					.onChange(async (value) => {
						await this.setControlValue("syncHiddenFiles", value);
					}),
			);

		new Setting(containerEl)
			.setName("Ignore patterns")
			.setDesc("One glob pattern per line (for example **/*.bak or private/).")
			.addTextArea((textArea) => {
				textArea.inputEl.addClass("plainsync-ignore-textarea");
				textArea
					.setPlaceholder("**/*.bak\nprivate/")
					.setValue(this.plugin.settings.ignorePatterns.join("\n"))
					.onChange(async (value) => {
						await this.setControlValue("ignorePatterns", value);
					});
			});

		new Setting(containerEl)
			.setName("Poll interval (seconds)")
			.setDesc("How often to check the server for remote changes (minimum 2 seconds).")
			.addText((text) =>
				text
					.setPlaceholder(String(DEFAULT_POLL_INTERVAL_SECONDS))
					.setValue(String(this.plugin.settings.pollIntervalSeconds))
					.onChange(async (value) => {
						const parsed = Number.parseInt(value.trim(), 10);
						if (Number.isFinite(parsed) && parsed >= MIN_POLL_INTERVAL_SECONDS) {
							await this.setControlValue("pollIntervalSeconds", parsed);
						}
					}),
			);

		new Setting(containerEl)
			.setName("Sync activity notifications")
			.setDesc("Show brief notifications when files are uploaded, downloaded, or deleted.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.notifyOnSync)
					.onChange(async (value) => {
						await this.setControlValue("notifyOnSync", value);
					}),
			);

		new Setting(containerEl)
			.setName("Debug logging")
			.setDesc("Write diagnostic sync messages to the developer console.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.debugLogging)
					.onChange(async (value) => {
						await this.setControlValue("debugLogging", value);
					}),
			);

		new Setting(containerEl).setName("Actions").setHeading();

		new Setting(containerEl)
			.setName("Test connection")
			.setDesc("Verify server reachability, protocol compatibility, and vault identity.")
			.addButton((button) =>
				button
					.setButtonText("Test connection")
					.onClick(() => {
						void this.handleTestConnection(button);
					}),
			);

		new Setting(containerEl)
			.setName("Full rescan")
			.setDesc("Re-hash all local files and reconcile against the full server index.")
			.addButton((button) =>
				button
					.setButtonText("Full rescan")
					.onClick(() => {
						void this.plugin.syncEngine.triggerSync({ manual: true, fullRescan: true });
					}),
			);
	}

	private renderTokenControl(setting: Setting): void {
		const store = this.plugin.getKeychainStore();
		if (
			store &&
			requireApiVersion("1.11.4") &&
			typeof SecretComponent === "function" &&
			typeof setting.addComponent === "function"
		) {
			setting.setDesc("Device bearer token stored in Obsidian keychain.");
			setting.addComponent((el) =>
				new SecretComponent(this.app, el)
					.setValue(this.plugin.settings.tokenSecretId)
					.onChange(async (value) => {
						this.plugin.settings.tokenSecretId = (value ?? "").trim();
						if (this.plugin.settings.tokenSecretId) {
							this.plugin.settings.token = "";
						}
						await this.plugin.saveSettings();
					}),
			);
			return;
		}
		setting.addText((text) => {
			text.inputEl.type = "password";
			text
				.setPlaceholder("Enter access token")
				.setValue(this.plugin.settings.token)
				.onChange(async (value) => {
					this.plugin.settings.token = value.trim();
					await this.plugin.saveSettings();
				});
		});
	}

	private bindStatusSetting(setting: Setting): void {
		this.statusSetting = setting;
		this.renderStatusDescription(setting, this.plugin.syncEngine.getStatus());
		setting.addButton((button) => {
			this.pauseButton = button;
			button
				.setButtonText(this.plugin.settings.paused ? "Resume" : "Pause")
				.onClick(() => {
					void this.plugin.togglePause();
				});
		});
		setting.addButton((button) =>
			button
				.setButtonText("Details")
				.onClick(() => {
					this.plugin.openStatusModal();
				}),
		);
		setting.addButton((button) =>
			button
				.setButtonText("Sync now")
				.setCta()
				.onClick(() => {
					void this.plugin.syncEngine.triggerSync({ manual: true });
				}),
		);
	}

	private renderStatusDescription(setting: Setting, status: SyncStatusInfo): void {
		const { descEl } = setting;
		descEl.empty();
		const stateEl = descEl.createSpan({
			text: status.summary,
			cls: "plainsync-settings-status-state",
		});
		if (status.kind !== "idle") {
			stateEl.addClass(`plainsync-status-${status.kind}`);
		}
		if (status.detail) {
			descEl.createSpan({ text: ` — ${status.detail}` });
		}
	}

	private openImportModal(): void {
		new ImportConfigModal(this.app, async (imported) => {
			if (imported.serverUrl) {
				this.plugin.settings.serverUrl = imported.serverUrl;
			}
			if (imported.localUrl) {
				this.plugin.settings.localUrl = imported.localUrl;
			}
			const storedInKeychain = storeAccessToken(
				this.plugin.getKeychainStore(),
				this.plugin.settings,
				imported.token,
				imported.vault,
			);
			await this.plugin.saveSettings({ deferInitialSync: true });
			this.refreshTab();
			const suffix = storedInKeychain ? " (saved in keychain)" : "";
			new Notice(
				this.plugin.syncEngine.isInitialSyncNeeded()
					? `Connection configuration imported${suffix}. Run sync when ready.`
					: `Connection configuration imported${suffix}.`,
			);
		}).open();
	}

	private refreshTab(): void {
		if (typeof this.update === "function") {
			this.update();
		} else {
			this.display();
		}
	}

	private async handleTestConnection(button: { setDisabled: (disabled: boolean) => unknown }): Promise<void> {
		button.setDisabled(true);
		try {
			this.plugin.client.resetActiveUrl();
			const info = await this.plugin.client.getInfo(this.plugin.syncEngine.getExpectedVaultUuid());
			const activeUrl = this.plugin.client.getActiveUrl() ?? "";
			new Notice(
				`Connected to ${activeUrl} (vault "${info.vault_id}", device "${info.device}", seq ${info.seq}).`,
				6000,
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`Connection test failed: ${msg}`, 8000);
		} finally {
			button.setDisabled(false);
		}
	}
}
