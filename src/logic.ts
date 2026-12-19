// Pure logic for the ReelReply plugin. Nothing in this file imports `obsidian`,
// so it can be unit-tested directly.

export interface Limits {
	max_notes: number;
	max_chars: number;
}

export const DEFAULT_BASE_URL = "https://reelreply.ai";

export const DEFAULT_LIMITS: Limits = { max_notes: 500, max_chars: 20000 };

/** The most notes the API accepts in one POST. */
export const BATCH_SIZE = 50;

export interface Selection {
	/** Vault-relative folder paths, no leading or trailing slash. "/" means the whole vault. */
	folders: string[];
	/** Tag names without the leading "#". Nested tags match their parent ("work" matches "work/acme"). */
	tags: string[];
}

/** A markdown file as the plugin reads it from the vault. */
export interface NoteSource {
	path: string;
	title: string;
	/** Raw file text, frontmatter included. */
	raw: string;
	/** Modified time in ms since the epoch. */
	mtime: number;
	/** Extra tags Obsidian's metadata cache knows about (with or without "#"). */
	cacheTags?: string[];
}

/** One note as the API expects it. */
export interface NotePayload {
	path: string;
	title: string;
	content: string;
	updated_at: string;
}

export type SkipReason = "private" | "too_long" | "over_note_limit" | "empty" | "path_too_long";

/** ReelReply stores a note's path as its id, up to 191 characters; a longer one would fail its whole batch. */
export const MAX_PATH_LENGTH = 191;

export interface SkippedNote {
	path: string;
	reason: SkipReason;
}

export interface SyncPlan {
	/** Every note in the chosen set that will live on ReelReply after this sync. */
	selected: NotePayload[];
	/** Notes whose content changed since the last sync (or were never sent). */
	upserts: NotePayload[];
	/** Paths ReelReply has that should be removed. */
	deletes: string[];
	/** Notes in the chosen folders or tags that will not be sent, and why. */
	skipped: SkippedNote[];
	/** Hashes for every selected note, keyed by path. */
	hashes: Record<string, string>;
}

const FRONTMATTER_OPEN = /^﻿?---[ \t]*\r?\n/;
const FRONTMATTER_CLOSE = /^(---|\.\.\.)[ \t]*$/;

/** Splits a note into its YAML frontmatter (without fences) and its body. */
export function splitFrontmatter(raw: string): { frontmatter: string | null; body: string } {
	const open = FRONTMATTER_OPEN.exec(raw);
	if (!open) {
		return { frontmatter: null, body: raw.replace(/^﻿/, "") };
	}
	const rest = raw.slice(open[0].length);
	const lines = rest.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		if (FRONTMATTER_CLOSE.test(lines[i])) {
			return {
				frontmatter: lines.slice(0, i).join("\n"),
				body: lines.slice(i + 1).join("\n"),
			};
		}
	}
	// No closing fence: Obsidian does not treat it as frontmatter either.
	return { frontmatter: null, body: raw.replace(/^﻿/, "") };
}

/** Removes YAML frontmatter and the blank lines right after it. */
export function stripFrontmatter(raw: string): string {
	const { frontmatter, body } = splitFrontmatter(raw);
	return frontmatter === null ? body : body.replace(/^(?:[ \t]*\r?\n)+/, "");
}

/** Lower-cases a tag and drops a leading "#". */
export function normalizeTag(tag: string): string {
	return tag.trim().replace(/^#+/, "").toLowerCase();
}

function cleanYamlScalar(value: string): string {
	return value.trim().replace(/^["']|["']$/g, "").trim();
}

/** Reads `tags:` / `tag:` from YAML frontmatter: inline lists, comma lists, single values and block lists. */
export function frontmatterTags(frontmatter: string | null): string[] {
	if (!frontmatter) return [];
	const tags: string[] = [];
	const lines = frontmatter.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const match = /^(tags?)\s*:\s*(.*)$/i.exec(lines[i]);
		if (!match) continue;
		let value = match[2].trim();
		if (value === "") {
			// Block list on the following indented "- item" lines.
			for (let j = i + 1; j < lines.length; j++) {
				const item = /^\s*-\s*(.*)$/.exec(lines[j]);
				if (!item) {
					if (lines[j].trim() === "") continue;
					break;
				}
				tags.push(cleanYamlScalar(item[1]));
			}
			continue;
		}
		if (value.startsWith("[") && value.endsWith("]")) {
			value = value.slice(1, -1);
		}
		for (const part of value.split(/[,\s]+/)) {
			const cleaned = cleanYamlScalar(part);
			if (cleaned) tags.push(cleaned);
		}
	}
	return tags.map(normalizeTag).filter(Boolean);
}

/** Finds inline #tags in a note body, ignoring code blocks, inline code and headings. */
export function inlineTags(body: string): string[] {
	const withoutCode = body
		.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "")
		.replace(/`[^`\n]*`/g, "");
	const tags: string[] = [];
	const re = /(^|[\s(,;])#([\p{L}\p{N}_\-/]+)/gu;
	let match: RegExpExecArray | null;
	while ((match = re.exec(withoutCode)) !== null) {
		const tag = match[2];
		// Obsidian needs at least one non-digit character in a tag.
		if (/^[\d/]+$/.test(tag)) continue;
		tags.push(normalizeTag(tag));
	}
	return tags;
}

/** All tags on a note: frontmatter, inline, and anything the metadata cache adds. */
export function noteTags(raw: string, cacheTags: string[] = []): string[] {
	const { frontmatter, body } = splitFrontmatter(raw);
	const all = [...frontmatterTags(frontmatter), ...inlineTags(body), ...cacheTags.map(normalizeTag)];
	return Array.from(new Set(all.filter(Boolean)));
}

function tagMatches(tag: string, wanted: string): boolean {
	return tag === wanted || tag.startsWith(wanted + "/");
}

/** True when a note carries #private (or a nested #private/... tag) anywhere. */
export function isPrivate(raw: string, cacheTags: string[] = []): boolean {
	return noteTags(raw, cacheTags).some((tag) => tagMatches(tag, "private"));
}

/** Cleans a folder path typed or picked by the user. */
export function normalizeFolder(folder: string): string {
	const trimmed = folder.trim().replace(/\\/g, "/");
	if (trimmed === "/" || trimmed === "") return trimmed === "/" ? "/" : "";
	return trimmed.replace(/^\/+|\/+$/g, "");
}

export function inFolder(path: string, folder: string): boolean {
	const f = normalizeFolder(folder);
	if (f === "") return false;
	if (f === "/") return true;
	return path === f || path.startsWith(f + "/");
}

export function hasSelection(selection: Selection): boolean {
	return selection.folders.some((f) => normalizeFolder(f) !== "") || selection.tags.some((t) => normalizeTag(t) !== "");
}

/** Whether a note is in the chosen folders or carries a chosen tag. An empty selection matches nothing. */
export function isSelected(path: string, tags: string[], selection: Selection): boolean {
	if (selection.folders.some((folder) => inFolder(path, folder))) return true;
	const wanted = selection.tags.map(normalizeTag).filter(Boolean);
	const have = tags.map(normalizeTag);
	return wanted.some((w) => have.some((t) => tagMatches(t, w)));
}

/** A stable key for a selection, used to tell whether the user confirmed this exact set. */
export function selectionKey(selection: Selection): string {
	const folders = Array.from(new Set(selection.folders.map(normalizeFolder).filter(Boolean))).sort();
	const tags = Array.from(new Set(selection.tags.map(normalizeTag).filter(Boolean))).sort();
	return JSON.stringify({ folders, tags });
}

/** cyrb53: a fast, non-cryptographic 53-bit string hash. Only used to spot changed notes. */
export function hashString(input: string, seed = 0): string {
	let h1 = 0xdeadbeef ^ seed;
	let h2 = 0x41c6ce57 ^ seed;
	for (let i = 0; i < input.length; i++) {
		const ch = input.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function hashNote(note: Pick<NotePayload, "path" | "title" | "content">): string {
	return hashString(`${note.path}\u0000${note.title}\u0000${note.content}`);
}

/** Splits a list into chunks of at most `size`. */
export function chunk<T>(items: T[], size: number = BATCH_SIZE): T[][] {
	if (size < 1) throw new Error("chunk size must be at least 1");
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		out.push(items.slice(i, i + size));
	}
	return out;
}

/** Compares current hashes with the last-synced ones. */
export function diffHashes(
	previous: Record<string, string>,
	current: Record<string, string>,
): { changed: string[]; removed: string[] } {
	const changed = Object.keys(current).filter((path) => previous[path] !== current[path]);
	const removed = Object.keys(previous).filter((path) => !(path in current));
	return { changed: changed.sort(), removed: removed.sort() };
}

/**
 * Works out what to send. Notes outside the selection, tagged #private, over the size
 * limit or past the note limit are left out, and anything ReelReply already has from
 * them is deleted.
 */
export function planSync(
	sources: NoteSource[],
	selection: Selection,
	previous: Record<string, string>,
	limits: Limits = DEFAULT_LIMITS,
): SyncPlan {
	const skipped: SkippedNote[] = [];
	const eligible: Array<{ payload: NotePayload; mtime: number }> = [];

	for (const source of sources) {
		const tags = noteTags(source.raw, source.cacheTags);
		if (!isSelected(source.path, tags, selection)) continue;
		if ([...source.path].length > MAX_PATH_LENGTH) {
			skipped.push({ path: source.path, reason: "path_too_long" });
			continue;
		}
		if (tags.some((tag) => tagMatches(tag, "private"))) {
			skipped.push({ path: source.path, reason: "private" });
			continue;
		}
		const content = stripFrontmatter(source.raw);
		if (content.trim() === "") {
			skipped.push({ path: source.path, reason: "empty" });
			continue;
		}
		if (content.length > limits.max_chars) {
			skipped.push({ path: source.path, reason: "too_long" });
			continue;
		}
		eligible.push({
			payload: {
				path: source.path,
				title: source.title,
				content,
				updated_at: new Date(source.mtime).toISOString(),
			},
			mtime: source.mtime,
		});
	}

	// Past the note limit, keep the most recently edited notes.
	eligible.sort((a, b) => b.mtime - a.mtime || a.payload.path.localeCompare(b.payload.path));
	const kept = eligible.slice(0, Math.max(0, limits.max_notes));
	for (const extra of eligible.slice(kept.length)) {
		skipped.push({ path: extra.payload.path, reason: "over_note_limit" });
	}

	const selected = kept.map((k) => k.payload).sort((a, b) => a.path.localeCompare(b.path));
	const hashes: Record<string, string> = {};
	for (const note of selected) hashes[note.path] = hashNote(note);

	const { changed, removed } = diffHashes(previous, hashes);
	const changedSet = new Set(changed);

	return {
		selected,
		upserts: selected.filter((n) => changedSet.has(n.path)),
		deletes: removed,
		skipped: skipped.sort((a, b) => a.path.localeCompare(b.path)),
		hashes,
	};
}

export function describeSkip(reason: SkipReason, limits: Limits = DEFAULT_LIMITS): string {
	switch (reason) {
		case "private":
			return "tagged #private";
		case "too_long":
			return `longer than ${limits.max_chars.toLocaleString("en-US")} characters`;
		case "over_note_limit":
			return `over the ${limits.max_notes.toLocaleString("en-US")}-note limit`;
		case "empty":
			return "empty";
		case "path_too_long":
			return `path longer than ${MAX_PATH_LENGTH} characters`;
	}
}

/** Accepts https URLs, and http only for local development. Returns the URL without a trailing slash. */
export function normalizeBaseUrl(input: string): string | null {
	const trimmed = input.trim().replace(/\/+$/, "");
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return null;
	}
	const localHost = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname) || url.hostname.endsWith(".test") || url.hostname.endsWith(".localhost");
	if (url.protocol === "https:" || (url.protocol === "http:" && localHost)) {
		return trimmed;
	}
	return null;
}
