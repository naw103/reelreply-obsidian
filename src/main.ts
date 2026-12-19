import { debounce, getAllTags, Notice, Plugin, TAbstractFile, TFile, TFolder } from "obsidian";
import { ApiError, ReelReplyApi } from "./api";
import {
	BATCH_SIZE,
	chunk,
	DEFAULT_BASE_URL,
	DEFAULT_LIMITS,
	describeSkip,
	hasSelection,
	inFolder,
	Limits,
	normalizeTag,
	NoteSource,
	planSync,
	Selection,
	selectionKey,
	SkipReason,
	SyncPlan,
} from "./logic";
import { ReelReplySettingTab } from "./settings";

const SYNC_DELAY_MS = 3000;

export interface ReportedSkip {
	path: string;
	reason: string;
}

export interface ReelReplyData {
	baseUrl: string;
	token: string | null;
	vaultName: string | null;
	connectedAt: string | null;
	limits: Limits;
	selection: Selection;
	/** selectionKey() of the set the user last confirmed; nothing syncs until it matches. */
	confirmedSelection: string | null;
	/** Hash of each note as last sent, keyed by path. */
	synced: Record<string, string>;
	lastSyncAt: string | null;
	lastSkipped: ReportedSkip[];
	lastError: string | null;
}

export const DEFAULT_DATA: ReelReplyData = {
	baseUrl: DEFAULT_BASE_URL,
	token: null,
	vaultName: null,
	connectedAt: null,
	limits: { ...DEFAULT_LIMITS },
	selection: { folders: [], tags: [] },
	confirmedSelection: null,
	synced: {},
	lastSyncAt: null,
	lastSkipped: [],
	lastError: null,
};

const SKIP_REASONS: SkipReason[] = ["private", "too_long", "over_note_limit", "empty", "path_too_long"];

export default class ReelReplyPlugin extends Plugin {
	data: ReelReplyData = structuredClone(DEFAULT_DATA);
	private settingTab: ReelReplySettingTab | null = null;
	private syncing = false;
	private syncAgain = false;
	private featureOffShown = false;
	private readonly scheduleSync = debounce(() => void this.sync(false), SYNC_DELAY_MS, true);

	async onload(): Promise<void> {
		await this.loadPluginData();

		this.settingTab = new ReelReplySettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: () => void this.sync(true),
		});

		this.app.workspace.onLayoutReady(() => {
			// Register after layout is ready so the startup file index doesn't fire a create per note.
			this.registerEvent(
				this.app.metadataCache.on("changed", (file) => {
					if (this.isMarkdown(file)) this.scheduleSync();
				}),
			);
			this.registerEvent(this.app.metadataCache.on("resolved", () => this.scheduleSync()));
			this.registerEvent(
				this.app.vault.on("delete", (file) => {
					if (this.isMarkdown(file)) this.scheduleSync();
				}),
			);
			this.registerEvent(
				this.app.vault.on("rename", (file) => {
					if (this.isMarkdown(file)) this.scheduleSync();
				}),
			);
			void this.sync(false);
		});
	}

	onunload(): void {
		this.scheduleSync.cancel();
	}

	private isMarkdown(file: TAbstractFile): boolean {
		return file instanceof TFile && file.extension === "md";
	}

	async loadPluginData(): Promise<void> {
		const saved = ((await this.loadData()) ?? {}) as Partial<ReelReplyData>;
		this.data = {
			...structuredClone(DEFAULT_DATA),
			...saved,
			limits: { ...DEFAULT_LIMITS, ...(saved.limits ?? {}) },
			selection: {
				folders: saved.selection?.folders ?? [],
				tags: saved.selection?.tags ?? [],
			},
			synced: saved.synced ?? {},
			lastSkipped: saved.lastSkipped ?? [],
		};
	}

	async savePluginData(): Promise<void> {
		await this.saveData(this.data);
	}

	get isConnected(): boolean {
		return Boolean(this.data.token);
	}

	get needsConfirmation(): boolean {
		return this.data.confirmedSelection !== selectionKey(this.data.selection);
	}

	private refreshSettings(): void {
		this.settingTab?.refreshIfOpen();
	}

	// ---- Connection ----------------------------------------------------------

	async connect(code: string): Promise<void> {
		const api = new ReelReplyApi(this.data.baseUrl);
		const vault = this.app.vault.getName();
		const result = await api.connect(code, vault);
		this.data.token = result.token;
		this.data.limits = result.limits;
		this.data.vaultName = vault;
		this.data.connectedAt = new Date().toISOString();
		this.data.synced = {};
		this.data.lastError = null;
		this.featureOffShown = false;
		await this.savePluginData();
		this.refreshSettings();
	}

	/** Forgets the token on this device. Notes already on ReelReply stay until removed there. */
	async disconnect(): Promise<void> {
		this.forgetConnection();
		await this.savePluginData();
		this.refreshSettings();
	}

	private forgetConnection(): void {
		this.data.token = null;
		this.data.connectedAt = null;
		this.data.synced = {};
		this.data.lastSyncAt = null;
		this.data.lastSkipped = [];
	}

	// ---- Choosing notes ------------------------------------------------------

	/** Every folder in the vault, "/" (the whole vault) first. */
	listFolders(): string[] {
		const folders = this.app.vault
			.getAllLoadedFiles()
			.filter((f): f is TFolder => f instanceof TFolder)
			.map((f) => (f.isRoot() ? "/" : f.path));
		return folders.sort((a, b) => (a === "/" ? -1 : b === "/" ? 1 : a.localeCompare(b)));
	}

	/** Every tag Obsidian knows about, without "#". */
	listTags(): string[] {
		const tags = new Set<string>();
		for (const file of this.app.vault.getMarkdownFiles()) {
			const cache = this.app.metadataCache.getFileCache(file);
			for (const tag of (cache && getAllTags(cache)) ?? []) tags.add(normalizeTag(tag));
		}
		tags.delete("");
		return Array.from(tags).sort();
	}

	/** Reads the notes that could be in the chosen set. */
	async collectSources(selection: Selection = this.data.selection): Promise<NoteSource[]> {
		if (!hasSelection(selection)) return [];
		const wantedTags = selection.tags.map(normalizeTag).filter(Boolean);
		const sources: NoteSource[] = [];

		for (const file of this.app.vault.getMarkdownFiles()) {
			const cache = this.app.metadataCache.getFileCache(file);
			const cacheTags = (cache && getAllTags(cache)) ?? [];
			const byFolder = selection.folders.some((folder) => inFolder(file.path, folder));
			// Without a cache entry yet we can't tell its tags, so read it and let planSync decide.
			const maybeByTag =
				wantedTags.length > 0 &&
				(!cache ||
					cacheTags.some((t) => {
						const tag = normalizeTag(t);
						return wantedTags.some((w) => tag === w || tag.startsWith(w + "/"));
					}));
			if (!byFolder && !maybeByTag) continue;

			sources.push({
				path: file.path,
				title: file.basename,
				raw: await this.app.vault.cachedRead(file),
				mtime: file.stat.mtime,
				cacheTags,
			});
		}
		return sources;
	}

	/** What a sync of the current selection would do, without sending anything. */
	async preview(): Promise<SyncPlan> {
		return planSync(await this.collectSources(), this.data.selection, this.data.synced, this.data.limits);
	}

	async confirmSelection(): Promise<void> {
		this.data.confirmedSelection = selectionKey(this.data.selection);
		await this.savePluginData();
		await this.sync(true);
	}

	describeReason(reason: string): string {
		return (SKIP_REASONS as string[]).includes(reason)
			? describeSkip(reason as SkipReason, this.data.limits)
			: reason.replace(/_/g, " ");
	}

	// ---- Sync ----------------------------------------------------------------

	async sync(manual: boolean): Promise<void> {
		if (!this.data.token) {
			if (manual) new Notice("Connect ReelReply first: paste a connect code in the plugin settings.");
			return;
		}
		if (this.needsConfirmation) {
			if (manual) new Notice("Check the list of notes to share in ReelReply settings, then press Confirm.");
			return;
		}
		if (this.syncing) {
			this.syncAgain = true;
			return;
		}

		this.syncing = true;
		try {
			const result = await this.runSync();
			this.data.lastError = null;
			if (manual) new Notice(result);
		} catch (error) {
			this.handleError(error, manual);
		} finally {
			this.syncing = false;
			await this.savePluginData();
			this.refreshSettings();
		}

		if (this.syncAgain) {
			this.syncAgain = false;
			this.scheduleSync();
		}
	}

	private async runSync(): Promise<string> {
		const api = new ReelReplyApi(this.data.baseUrl, this.data.token);
		const plan = await this.preview();
		const serverSkipped: ReportedSkip[] = [];
		let sent = 0;
		let removed = 0;

		for (const paths of chunk(plan.deletes, BATCH_SIZE)) {
			await api.deleteNotes(paths);
			for (const path of paths) delete this.data.synced[path];
			removed += paths.length;
			await this.savePluginData();
		}

		for (const batch of chunk(plan.upserts, BATCH_SIZE)) {
			const response = await api.pushNotes(batch);
			// Record skipped notes too: unchanged, they'd be skipped again.
			for (const note of batch) this.data.synced[note.path] = plan.hashes[note.path];
			serverSkipped.push(...response.skipped);
			sent += batch.length - response.skipped.length;
			await this.savePluginData();
		}

		const skippedNow = new Set(serverSkipped.map((s) => s.path));
		// Keep earlier server skips for notes that didn't change this time.
		const carried = this.data.lastSkipped.filter(
			(s) => !(SKIP_REASONS as string[]).includes(s.reason) && plan.hashes[s.path] && !plan.upserts.some((u) => u.path === s.path),
		);
		this.data.lastSkipped = [
			...plan.skipped,
			...serverSkipped,
			...carried.filter((s) => !skippedNow.has(s.path)),
		].sort((a, b) => a.path.localeCompare(b.path));
		this.data.lastSyncAt = new Date().toISOString();

		const tooLong = this.data.lastSkipped.filter((s) => s.reason === "too_long").length;
		const parts: string[] = [];
		if (sent) parts.push(`${sent} sent`);
		if (removed) parts.push(`${removed} removed`);
		if (this.data.lastSkipped.length) parts.push(`${this.data.lastSkipped.length} skipped`);
		const summary = parts.length ? `ReelReply sync: ${parts.join(", ")}.` : "ReelReply is up to date.";
		return tooLong
			? `${summary} ${tooLong} ${tooLong === 1 ? "note is" : "notes are"} too long to send; see settings.`
			: summary;
	}

	private handleError(error: unknown, manual: boolean): void {
		const apiError =
			error instanceof ApiError ? error : new ApiError("network", "Sync didn't finish. We'll try again shortly.");
		this.data.lastError = apiError.message;

		switch (apiError.kind) {
			case "unauthorized":
				this.forgetConnection();
				new Notice(`ReelReply disconnected. ${apiError.message}`, 10000);
				return;
			case "feature_off":
				if (manual || !this.featureOffShown) new Notice(apiError.message, 8000);
				this.featureOffShown = true;
				return;
			default:
				if (manual) new Notice(apiError.message, 8000);
		}
	}
}
