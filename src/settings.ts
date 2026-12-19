import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import { ApiError } from "./api";
import { DEFAULT_BASE_URL, normalizeBaseUrl, normalizeFolder, normalizeTag, SyncPlan } from "./logic";
import type ReelReplyPlugin from "./main";

const LIST_PREVIEW_LIMIT = 500;

export class ReelReplySettingTab extends PluginSettingTab {
	private isOpen = false;
	private renderToken = 0;

	constructor(
		app: App,
		private readonly plugin: ReelReplyPlugin,
	) {
		super(app, plugin);
	}

	refreshIfOpen(): void {
		if (this.isOpen) this.display();
	}

	hide(): void {
		this.isOpen = false;
		super.hide();
	}

	display(): void {
		this.isOpen = true;
		const render = ++this.renderToken;
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass("reelreply-settings");

		const privacy = containerEl.createDiv({ cls: "reelreply-privacy" });
		privacy.createEl("p", {
			text: "The notes you choose are sent to ReelReply and summarised with OpenAI to improve your replies. Nothing is sent until you choose folders or tags and confirm the list. Notes tagged #private are never sent.",
		});
		privacy.createEl("p", {
			cls: "setting-item-description",
			text: "Your notes are stored encrypted, never shared with your team, and only used for your own replies.",
		});

		this.renderConnection(containerEl);

		if (this.plugin.isConnected) {
			this.renderSelection(containerEl);
			void this.renderPreview(containerEl, render);
		}

		this.renderAdvanced(containerEl);
	}

	// ---- Connection ----------------------------------------------------------

	private renderConnection(containerEl: HTMLElement): void {
		new Setting(containerEl).setName("Connection").setHeading();
		const data = this.plugin.data;

		if (data.token) {
			const since = data.connectedAt ? new Date(data.connectedAt).toLocaleDateString() : "";
			const setting = new Setting(containerEl)
				.setName("Connected")
				.setDesc(
					`Vault "${data.vaultName ?? this.app.vault.getName()}"${since ? `, since ${since}` : ""}. Disconnecting forgets the token on this device; to delete notes ReelReply already has, disconnect Obsidian in ReelReply under Account → Context.`,
				)
				.addButton((button) =>
					button
						.setButtonText("Disconnect")
						.setWarning()
						.onClick(async () => {
							await this.plugin.disconnect();
							new Notice("Disconnected from ReelReply on this device.");
						}),
				);
			setting.nameEl.addClass("reelreply-connected");
			return;
		}

		let code = "";
		new Setting(containerEl)
			.setName("Connect code")
			.setDesc("In ReelReply, open Account → Context and choose Connect Obsidian. Codes last 10 minutes and work once.")
			.addText((text) =>
				text.setPlaceholder("ABCD-EFGH").onChange((value) => {
					code = value;
				}),
			)
			.addButton((button) =>
				button
					.setButtonText("Connect")
					.setCta()
					.onClick(async () => {
						if (!code.trim()) {
							new Notice("Paste the connect code from ReelReply first.");
							return;
						}
						button.setDisabled(true).setButtonText("Connecting…");
						try {
							await this.plugin.connect(code);
							new Notice("Connected. Now choose the folders or tags you want to share.");
						} catch (error) {
							new Notice(connectErrorMessage(error), 8000);
							button.setDisabled(false).setButtonText("Connect");
						}
					}),
			);

		if (data.lastError) {
			containerEl.createEl("p", { cls: "reelreply-error", text: data.lastError });
		}
	}

	// ---- Folders and tags ----------------------------------------------------

	private renderSelection(containerEl: HTMLElement): void {
		new Setting(containerEl)
			.setName("Notes to share")
			.setDesc("Pick folders, tags or both. A note is shared if it's in a chosen folder or has a chosen tag.")
			.setHeading();

		const selection = this.plugin.data.selection;

		this.renderPicker(containerEl, {
			name: "Folders",
			emptyText: "No folders chosen.",
			options: this.plugin.listFolders().filter((f) => !selection.folders.includes(f)),
			label: (folder) => (folder === "/" ? "Whole vault" : folder),
			chosen: selection.folders,
			add: (folder) => {
				const value = normalizeFolder(folder);
				if (value && !selection.folders.includes(value)) selection.folders.push(value);
			},
			remove: (folder) => {
				selection.folders = selection.folders.filter((f) => f !== folder);
			},
		});

		this.renderPicker(containerEl, {
			name: "Tags",
			emptyText: "No tags chosen.",
			options: this.plugin
				.listTags()
				.filter((t) => t !== "private" && !t.startsWith("private/") && !selection.tags.includes(t)),
			label: (tag) => `#${tag}`,
			chosen: selection.tags,
			add: (tag) => {
				const value = normalizeTag(tag);
				if (value && !selection.tags.includes(value)) selection.tags.push(value);
			},
			remove: (tag) => {
				selection.tags = selection.tags.filter((t) => t !== tag);
			},
		});
	}

	private renderPicker(
		containerEl: HTMLElement,
		opts: {
			name: string;
			emptyText: string;
			options: string[];
			label: (value: string) => string;
			chosen: string[];
			add: (value: string) => void;
			remove: (value: string) => void;
		},
	): void {
		let pick = "";
		const setting = new Setting(containerEl).setName(opts.name);
		setting.addDropdown((dropdown) => {
			dropdown.addOption("", opts.options.length ? "Choose…" : "Nothing to add");
			for (const option of opts.options) dropdown.addOption(option, opts.label(option));
			dropdown.onChange((value) => {
				pick = value;
			});
		});
		setting.addButton((button) =>
			button.setButtonText("Add").onClick(async () => {
				if (!pick) return;
				opts.add(pick);
				await this.plugin.savePluginData();
				this.display();
			}),
		);

		const chips = containerEl.createDiv({ cls: "reelreply-chips" });
		if (opts.chosen.length === 0) {
			chips.createSpan({ cls: "reelreply-muted", text: opts.emptyText });
			return;
		}
		for (const value of [...opts.chosen]) {
			const chip = chips.createSpan({ cls: "reelreply-chip" });
			chip.createSpan({ text: opts.label(value) });
			const remove = chip.createEl("button", {
				cls: "reelreply-chip-remove",
				text: "×",
				attr: { "aria-label": `Stop sharing ${opts.label(value)}` },
			});
			remove.addEventListener("click", async () => {
				opts.remove(value);
				await this.plugin.savePluginData();
				this.display();
			});
		}
	}

	// ---- Preview and confirm -------------------------------------------------

	private async renderPreview(containerEl: HTMLElement, render: number): Promise<void> {
		const section = containerEl.createDiv({ cls: "reelreply-preview" });
		section.createEl("p", { cls: "reelreply-muted", text: "Checking which notes match…" });

		let plan: SyncPlan;
		try {
			plan = await this.plugin.preview();
		} catch {
			section.empty();
			section.createEl("p", { cls: "reelreply-error", text: "Couldn't read your notes. Try reopening settings." });
			return;
		}
		if (render !== this.renderToken) return; // A newer render replaced this one.
		section.empty();

		const needsConfirm = this.plugin.needsConfirmation;
		const count = plan.selected.length;
		const noun = count === 1 ? "note" : "notes";
		const removing = plan.deletes.length;

		new Setting(section)
			.setName(needsConfirm ? `These ${count} ${noun} will be sent` : `Sharing ${count} ${noun}`)
			.setDesc(
				needsConfirm
					? "Check the list, then confirm. After that, changes to these notes sync while Obsidian is open."
					: this.lastSyncText(),
			)
			.setHeading();

		this.renderList(section, plan.selected.map((n) => n.path), needsConfirm);

		if (removing > 0) {
			section.createEl("p", {
				text: `${removing} ${removing === 1 ? "note" : "notes"} ReelReply already has will be removed, because ${removing === 1 ? "it's" : "they're"} no longer in your chosen set.`,
			});
			this.renderList(section, plan.deletes, false);
		}

		if (plan.skipped.length > 0) {
			section.createEl("p", {
				text: `${plan.skipped.length} matching ${plan.skipped.length === 1 ? "note won't" : "notes won't"} be sent:`,
			});
			const list = section.createEl("ul", { cls: "reelreply-list" });
			for (const skip of plan.skipped.slice(0, LIST_PREVIEW_LIMIT)) {
				list.createEl("li", { text: `${skip.path} (${this.plugin.describeReason(skip.reason)})` });
			}
		}

		const serverSkipped = this.plugin.data.lastSkipped.filter(
			(s) => !plan.skipped.some((p) => p.path === s.path) && plan.hashes[s.path],
		);
		if (!needsConfirm && serverSkipped.length > 0) {
			section.createEl("p", { text: "ReelReply skipped these on the last sync:" });
			const list = section.createEl("ul", { cls: "reelreply-list" });
			for (const skip of serverSkipped) {
				list.createEl("li", { text: `${skip.path} (${this.plugin.describeReason(skip.reason)})` });
			}
		}

		const actions = new Setting(section);
		if (needsConfirm) {
			actions.addButton((button) =>
				button
					.setButtonText(count === 0 && removing === 0 ? "Confirm" : `Confirm and sync`)
					.setCta()
					.onClick(async () => {
						button.setDisabled(true);
						await this.plugin.confirmSelection();
					}),
			);
		} else {
			actions.addButton((button) =>
				button.setButtonText("Sync now").onClick(async () => {
					button.setDisabled(true).setButtonText("Syncing…");
					await this.plugin.sync(true);
				}),
			);
		}

		if (this.plugin.data.lastError) {
			section.createEl("p", { cls: "reelreply-error", text: this.plugin.data.lastError });
		}
	}

	private renderList(containerEl: HTMLElement, paths: string[], open: boolean): void {
		if (paths.length === 0) return;
		const details = containerEl.createEl("details", { cls: "reelreply-details" });
		if (open) details.setAttr("open", "");
		details.createEl("summary", { text: open ? "Notes" : "Show notes" });
		const list = details.createEl("ul", { cls: "reelreply-list" });
		for (const path of paths.slice(0, LIST_PREVIEW_LIMIT)) list.createEl("li", { text: path });
		if (paths.length > LIST_PREVIEW_LIMIT) {
			list.createEl("li", { cls: "reelreply-muted", text: `…and ${paths.length - LIST_PREVIEW_LIMIT} more` });
		}
	}

	private lastSyncText(): string {
		const at = this.plugin.data.lastSyncAt;
		return at ? `Last synced ${new Date(at).toLocaleString()}.` : "Not synced yet.";
	}

	// ---- Advanced ------------------------------------------------------------

	private renderAdvanced(containerEl: HTMLElement): void {
		new Setting(containerEl).setName("Advanced").setHeading();
		new Setting(containerEl)
			.setName("ReelReply address")
			.setDesc(`Leave this as ${DEFAULT_BASE_URL} unless ReelReply support asks you to change it.`)
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_BASE_URL)
					.setValue(this.plugin.data.baseUrl)
					.onChange(async (value) => {
						const normalized = normalizeBaseUrl(value || DEFAULT_BASE_URL);
						text.inputEl.toggleClass("reelreply-invalid", normalized === null);
						if (normalized === null) return;
						this.plugin.data.baseUrl = normalized;
						await this.plugin.savePluginData();
					}),
			);
	}
}

function connectErrorMessage(error: unknown): string {
	if (error instanceof ApiError) {
		return error.kind === "invalid"
			? "That code didn't work. It may have expired; get a new one in ReelReply and try again."
			: error.message;
	}
	return "Couldn't connect to ReelReply. Try again.";
}
