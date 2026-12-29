import { type App, Notice, PluginSettingTab, Setting } from "obsidian";
import { verifyVaultIdentity } from "./client.ts";
import { ImportConfigModal } from "./modals.ts";
import type PlainSyncPlugin from "./main.ts";
import {
	DEFAULT_POLL_INTERVAL_SECONDS,
	MIN_POLL_INTERVAL_SECONDS,
} from "./types.ts";

export class PlainSyncSettingTab extends PluginSettingTab {
	private readonly plugin: PlainSyncPlugin;

	constructor(app: App, plugin: PlainSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl).setName("Connection").setHeading();

		new Setting(containerEl)
			.setName("Import config")
			.setDesc("Paste the single-line import URI generated on the server.")
			.addButton((button) =>
				button
					.setButtonText("Import config")
					.setCta()
					.onClick(() => {
						new ImportConfigModal(this.app, async (imported) => {
							if (imported.serverUrl) {
								this.plugin.settings.serverUrl = imported.serverUrl;
							}
							if (imported.localUrl) {
								this.plugin.settings.localUrl = imported.localUrl;
							}
							this.plugin.settings.token = imported.token;
							await this.plugin.saveSettings();
							this.display();
							new Notice(`Imported config for vault "${imported.vault}" (${imported.device}).`);
						}).open();
					}),
			);

		new Setting(containerEl)
			.setName("Server URL")
			.setDesc("Primary server address, such as your public tunnel or HTTPS endpoint.")
			.addText((text) =>
				text
					.setPlaceholder("https://sync.example.com")
					.setValue(this.plugin.settings.serverUrl)
					.onChange(async (value) => {
						this.plugin.settings.serverUrl = value.trim().replace(/\/+$/, "");
						await this.plugin.saveSettings();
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
						this.plugin.settings.localUrl = value.trim().replace(/\/+$/, "");
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Access token")
			.setDesc("Device bearer token created on the server.")
			.addText((text) => {
				text.inputEl.type = "password";
				text
					.setPlaceholder("Enter access token")
					.setValue(this.plugin.settings.token)
					.onChange(async (value) => {
						this.plugin.settings.token = value.trim();
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl).setName("Synchronization").setHeading();

		new Setting(containerEl)
			.setName("Sync hidden files")
			.setDesc("Include dotfiles outside the configuration folder, such as .gitignore.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.syncHiddenFiles)
					.onChange(async (value) => {
						this.plugin.settings.syncHiddenFiles = value;
						await this.plugin.saveSettings();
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
						this.plugin.settings.ignorePatterns = value
							.split(/\r?\n/)
							.map((line) => line.trim())
							.filter((line) => line.length > 0);
						await this.plugin.saveSettings();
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
							this.plugin.settings.pollIntervalSeconds = parsed;
							await this.plugin.saveSettings();
						}
					}),
			);

		new Setting(containerEl)
			.setName("Debug logging")
			.setDesc("Write diagnostic sync messages to the developer console.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.debugLogging)
					.onChange(async (value) => {
						this.plugin.settings.debugLogging = value;
						await this.plugin.saveSettings();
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

	private async handleTestConnection(button: { setDisabled: (disabled: boolean) => unknown }): Promise<void> {
		button.setDisabled(true);
		try {
			this.plugin.client.resetActiveUrl();
			const info = await this.plugin.client.getInfo();
			verifyVaultIdentity(info, this.plugin.syncEngine.getExpectedVaultUuid());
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
