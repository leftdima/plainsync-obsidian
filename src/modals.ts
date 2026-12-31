import { type App, Modal, Setting, TFile, normalizePath } from "obsidian";
import { parseImportUri } from "./importConfig.ts";
import {
	buildInitialSyncPreview,
	type InitialSyncPreviewGroup,
	type SyncPlan,
	type SyncPlanSummary,
} from "./planner.ts";
import type { ImportConfig, InitialSyncMode, SyncStatusInfo } from "./types.ts";

export class ImportConfigModal extends Modal {
	private readonly onImported: (config: ImportConfig) => Promise<void>;

	constructor(app: App, onImported: (config: ImportConfig) => Promise<void>) {
		super(app);
		this.onImported = onImported;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();

		this.setTitle("Import configuration");

		contentEl.createEl("p", {
			text: "Paste the single-line import URI generated on the server.",
		});

		const textarea = contentEl.createEl("textarea", {
			cls: "plainsync-import-input",
			attr: {
				placeholder: "plainsync://import#...",
				spellcheck: "false",
			},
		});

		const errorEl = contentEl.createDiv({ cls: "plainsync-modal-error" });

		const actionsEl = contentEl.createDiv({ cls: "plainsync-modal-actions" });
		const cancelBtn = actionsEl.createEl("button", { text: "Cancel" });
		cancelBtn.addEventListener("click", () => {
			this.close();
		});

		const importBtn = actionsEl.createEl("button", {
			text: "Import",
			cls: "mod-cta",
		});
		importBtn.addEventListener("click", () => {
			errorEl.setText("");
			try {
				const parsed = parseImportUri(textarea.value);
				void this.onImported(parsed).then(() => {
					this.close();
				}).catch(() => {
					errorEl.setText("Could not save connection settings.");
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				errorEl.setText(msg);
			}
		});

		textarea.focus();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

export interface InitialSyncModalOptions {
	vaultId: string;
	deviceName: string;
	recoveredFromCorruption: boolean;
	mergePlan: SyncPlan;
	matchServerPlan: SyncPlan;
	dirCollisionWarnings?: string[];
	onResolve: (mode: InitialSyncMode | null) => void;
}

export class InitialSyncModal extends Modal {
	private readonly opts: InitialSyncModalOptions;
	private selectedMode: InitialSyncMode = "merge";
	private resolved = false;

	constructor(app: App, opts: InitialSyncModalOptions) {
		super(app);
		this.opts = opts;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();

		this.setTitle("Confirm initial sync");

		const intro = this.opts.recoveredFromCorruption
			? "Local sync state was missing or damaged. Choose how to reconcile this vault with the server."
			: `Ready to sync vault "${this.opts.vaultId}" as "${this.opts.deviceName}". Choose how to reconcile existing local files.`;
		contentEl.createEl("p", { text: intro });
		contentEl.createDiv({
			cls: "plainsync-modal-warning",
			text: "Back up your vault before your first sync, especially before using match server.",
		});

		const modeGroup = contentEl.createDiv({ cls: "plainsync-mode-group" });
		const summaryEl = contentEl.createDiv({ cls: "plainsync-modal-summary" });
		const previewEl = contentEl.createDiv({ cls: "plainsync-preview-container" });

		const mergeOption = this.buildModeOption(
			modeGroup,
			"merge",
			"Merge (safe)",
			"Upload new local files, keep matching files without re-downloading, and save differing files as conflict copies.",
		);
		const matchOption = this.buildModeOption(
			modeGroup,
			"match_server",
			"Match server",
			"Make the local vault match the server. Extra local files are moved to trash and differing files are updated from the server.",
		);

		const updateView = () => {
			mergeOption.container.toggleClass("plainsync-mode-option-selected", this.selectedMode === "merge");
			matchOption.container.toggleClass("plainsync-mode-option-selected", this.selectedMode === "match_server");
			mergeOption.radio.checked = this.selectedMode === "merge";
			matchOption.radio.checked = this.selectedMode === "match_server";

			const plan = this.selectedMode === "merge"
				? this.opts.mergePlan
				: this.opts.matchServerPlan;
			this.renderSummary(summaryEl, plan.summary);
			this.renderPreview(previewEl, plan);
		};

		mergeOption.container.addEventListener("click", () => {
			this.selectedMode = "merge";
			updateView();
		});
		matchOption.container.addEventListener("click", () => {
			this.selectedMode = "match_server";
			updateView();
		});

		updateView();

		if (this.opts.dirCollisionWarnings && this.opts.dirCollisionWarnings.length > 0) {
			contentEl.createDiv({
				cls: "plainsync-modal-warning",
				text: "Conflicting folder names on server will be skipped:",
			});
			const listEl = contentEl.createEl("ul", { cls: "plainsync-modal-list" });
			for (const warning of this.opts.dirCollisionWarnings) {
				listEl.createEl("li", { text: warning });
			}
		}

		const actionsEl = contentEl.createDiv({ cls: "plainsync-modal-actions" });
		const cancelBtn = actionsEl.createEl("button", { text: "Cancel" });
		cancelBtn.addEventListener("click", () => {
			this.finish(null);
		});

		const startBtn = actionsEl.createEl("button", {
			text: "Start sync",
			cls: "mod-cta",
		});
		startBtn.addEventListener("click", () => {
			this.finish(this.selectedMode);
		});
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolved = true;
			this.opts.onResolve(null);
		}
	}

	private finish(mode: InitialSyncMode | null): void {
		if (!this.resolved) {
			this.resolved = true;
			this.opts.onResolve(mode);
		}
		this.close();
	}

	private buildModeOption(
		parent: HTMLElement,
		mode: InitialSyncMode,
		label: string,
		desc: string,
	): { container: HTMLElement; radio: HTMLInputElement } {
		const container = parent.createDiv({ cls: "plainsync-mode-option" });
		const radio = container.createEl("input", {
			attr: {
				type: "radio",
				name: "plainsync-initial-mode",
				value: mode,
			},
		});
		const textWrap = container.createDiv();
		textWrap.createDiv({ text: label });
		textWrap.createDiv({ text: desc, cls: "plainsync-mode-desc" });
		return { container, radio };
	}

	private renderSummary(container: HTMLElement, summary: SyncPlanSummary): void {
		container.empty();
		this.addSummaryRow(container, "Already matched", summary.matched);
		this.addSummaryRow(container, "Pull from server", summary.pull);
		this.addSummaryRow(container, "Push to server", summary.push);
		this.addSummaryRow(container, "Conflict copies", summary.conflicts);
		this.addSummaryRow(container, "Move local files to trash", summary.deleteLocal);
		if (summary.skippedDirCollisions > 0) {
			this.addSummaryRow(
				container,
				"Skipped (folder case conflicts)",
				summary.skippedDirCollisions,
			);
		}
	}

	private addSummaryRow(parent: HTMLElement, label: string, count: number): void {
		const row = parent.createDiv({ cls: "plainsync-modal-summary-row" });
		row.createSpan({ text: label });
		row.createEl("strong", { text: String(count) });
	}

	private renderPreview(container: HTMLElement, plan: SyncPlan): void {
		container.empty();
		const preview = buildInitialSyncPreview(plan);
		this.renderPreviewGroup(container, "Pull from server", preview.pull);
		this.renderPreviewGroup(container, "Push to server", preview.push);
		this.renderPreviewGroup(container, "Conflict copies", preview.conflicts);
		this.renderPreviewGroup(container, "Move local files to trash", preview.deleteLocal);
	}

	private renderPreviewGroup(
		parent: HTMLElement,
		label: string,
		group: InitialSyncPreviewGroup,
	): void {
		if (group.total === 0) {
			return;
		}
		const details = parent.createEl("details", { cls: "plainsync-preview-details" });
		details.createEl("summary", {
			cls: "plainsync-preview-summary",
			text: `${label} (${group.total})`,
		});
		const listEl = details.createEl("ul", { cls: "plainsync-modal-list" });
		for (const p of group.paths) {
			listEl.createEl("li", { text: p });
		}
		if (group.remaining > 0) {
			listEl.createEl("li", {
				text: `...and ${group.remaining} more ${group.remaining === 1 ? "file" : "files"}`,
			});
		}
	}
}

export interface MassDeleteModalOptions {
	destination: string;
	fileCount: number;
	samplePaths: string[];
	onResolve: (allow: boolean) => void;
}

export class MassDeleteModal extends Modal {
	private readonly opts: MassDeleteModalOptions;
	private resolved = false;

	constructor(app: App, opts: MassDeleteModalOptions) {
		super(app);
		this.opts = opts;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();

		this.setTitle("Confirm mass deletion");

		contentEl.createDiv({
			cls: "plainsync-modal-warning",
			text: `Sync would delete ${this.opts.samplePaths.length} of ${this.opts.fileCount} files in the ${this.opts.destination}.`,
		});

		contentEl.createEl("p", {
			text: "Sync paused to protect your vault. Review the files below before allowing deletion.",
		});

		const listEl = contentEl.createEl("ul", { cls: "plainsync-modal-list" });
		const preview = this.opts.samplePaths.slice(0, 15);
		for (const p of preview) {
			listEl.createEl("li", { text: p });
		}
		if (this.opts.samplePaths.length > preview.length) {
			listEl.createEl("li", {
				text: `...and ${this.opts.samplePaths.length - preview.length} more files`,
			});
		}

		const actionsEl = contentEl.createDiv({ cls: "plainsync-modal-actions" });
		const cancelBtn = actionsEl.createEl("button", {
			text: "Cancel",
			cls: "mod-cta",
		});
		cancelBtn.addEventListener("click", () => {
			this.finish(false);
		});

		const allowBtn = actionsEl.createEl("button", {
			text: "Allow deletions",
			cls: "mod-warning",
		});
		allowBtn.addEventListener("click", () => {
			this.finish(true);
		});
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolved = true;
			this.opts.onResolve(false);
		}
	}

	private finish(allow: boolean): void {
		if (!this.resolved) {
			this.resolved = true;
			this.opts.onResolve(allow);
		}
		this.close();
	}
}

export class StatusDetailModal extends Modal {
	private readonly status: SyncStatusInfo;
	private readonly paused: boolean;
	private readonly onTogglePause: () => void;
	private readonly onSyncNow: () => void;

	constructor(
		app: App,
		status: SyncStatusInfo,
		paused: boolean,
		onTogglePause: () => void,
		onSyncNow: () => void,
	) {
		super(app);
		this.status = status;
		this.paused = paused;
		this.onTogglePause = onTogglePause;
		this.onSyncNow = onSyncNow;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();

		this.setTitle("Sync status");

		const summary = contentEl.createDiv({ cls: "plainsync-modal-summary" });
		this.addRow(summary, "State", this.status.summary);
		if (this.status.detail) {
			this.addRow(summary, "Details", this.status.detail);
		}
		if (this.status.activeUrl) {
			this.addRow(summary, "Active URL", this.status.activeUrl);
		}
		if (this.status.vaultId) {
			this.addRow(summary, "Vault ID", this.status.vaultId);
		}
		if (this.status.deviceName) {
			this.addRow(summary, "Device", this.status.deviceName);
		}
		this.addRow(summary, "Sequence", String(this.status.lastSeq));
		if (this.status.lastSyncAt) {
			this.addRow(summary, "Last sync", new Date(this.status.lastSyncAt).toLocaleTimeString());
		}

		if (this.status.conflicts.length > 0) {
			new Setting(contentEl).setName("Conflict copies").setHeading();
			const list = contentEl.createEl("ul", { cls: "plainsync-modal-list" });
			for (const c of this.status.conflicts) {
				const li = list.createEl("li");
				const file = this.app.vault.getAbstractFileByPath(normalizePath(c));
				if (file instanceof TFile) {
					const link = li.createEl("a", {
						text: c,
						cls: "plainsync-conflict-link",
						href: "#",
					});
					link.addEventListener("click", (evt) => {
						evt.preventDefault();
						this.close();
						void this.app.workspace.getLeaf(false).openFile(file);
					});
				} else {
					li.setText(c);
				}
			}
		}

		if (this.status.skippedErrors.length > 0) {
			new Setting(contentEl).setName("Skipped files").setHeading();
			const list = contentEl.createEl("ul", { cls: "plainsync-modal-list" });
			for (const err of this.status.skippedErrors) {
				list.createEl("li", { text: err });
			}
		}

		const actions = contentEl.createDiv({ cls: "plainsync-modal-actions" });
		const closeBtn = actions.createEl("button", { text: "Close" });
		closeBtn.addEventListener("click", () => {
			this.close();
		});
		const pauseBtn = actions.createEl("button", {
			text: this.paused ? "Resume sync" : "Pause sync",
		});
		pauseBtn.addEventListener("click", () => {
			this.close();
			this.onTogglePause();
		});
		const syncBtn = actions.createEl("button", {
			text: "Sync now",
			cls: "mod-cta",
		});
		syncBtn.addEventListener("click", () => {
			this.close();
			this.onSyncNow();
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private addRow(parent: HTMLElement, label: string, value: string): void {
		const row = parent.createDiv({ cls: "plainsync-modal-summary-row" });
		row.createSpan({ text: label });
		row.createEl("strong", { text: value });
	}
}
