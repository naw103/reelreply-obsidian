import { describe, expect, it } from "vitest";
import {
	chunk,
	diffHashes,
	frontmatterTags,
	hashNote,
	inlineTags,
	isPrivate,
	isSelected,
	normalizeBaseUrl,
	NoteSource,
	planSync,
	selectionKey,
	splitFrontmatter,
	stripFrontmatter,
} from "../src/logic";

describe("stripFrontmatter", () => {
	it("removes YAML frontmatter and the blank lines after it", () => {
		expect(stripFrontmatter("---\ntitle: Hi\ntags: [a]\n---\n\nBody text\n")).toBe("Body text\n");
	});

	it("handles CRLF line endings and a BOM", () => {
		expect(stripFrontmatter("﻿---\r\na: 1\r\n---\r\nBody")).toBe("Body");
	});

	it("accepts ... as the closing fence", () => {
		expect(stripFrontmatter("---\na: 1\n...\nBody")).toBe("Body");
	});

	it("leaves notes without frontmatter alone", () => {
		expect(stripFrontmatter("# Heading\n---\nnot frontmatter")).toBe("# Heading\n---\nnot frontmatter");
	});

	it("leaves an unclosed fence alone", () => {
		expect(stripFrontmatter("---\na: 1\nBody")).toBe("---\na: 1\nBody");
	});

	it("does not treat a later --- as frontmatter", () => {
		const { frontmatter } = splitFrontmatter("Intro\n---\na: 1\n---\n");
		expect(frontmatter).toBeNull();
	});
});

describe("tags", () => {
	it("reads inline, comma and block lists from frontmatter", () => {
		expect(frontmatterTags("tags: [Work, \"ideas\"]")).toEqual(["work", "ideas"]);
		expect(frontmatterTags("tags: work, ideas")).toEqual(["work", "ideas"]);
		expect(frontmatterTags("tag: '#solo'")).toEqual(["solo"]);
		expect(frontmatterTags("title: x\ntags:\n  - one\n  - two\nother: y")).toEqual(["one", "two"]);
	});

	it("finds inline tags but ignores headings, code and numbers", () => {
		const body = "# Heading\nSome #idea and (#work/acme).\n`#notatag`\n```\n#alsonot\n```\nIssue #123";
		expect(inlineTags(body)).toEqual(["idea", "work/acme"]);
	});

	it("ignores anchors inside words and links", () => {
		expect(inlineTags("see page#section and [[Note#Heading]]")).toEqual([]);
	});
});

describe("isPrivate", () => {
	it("detects an inline #private tag", () => {
		expect(isPrivate("Diary entry #private")).toBe(true);
	});

	it("detects private in frontmatter tags, any case", () => {
		expect(isPrivate("---\ntags: [journal, Private]\n---\nText")).toBe(true);
		expect(isPrivate("---\ntags:\n  - private\n---\nText")).toBe(true);
	});

	it("detects nested #private/... tags", () => {
		expect(isPrivate("Text #private/health")).toBe(true);
	});

	it("uses tags from the metadata cache", () => {
		expect(isPrivate("No tags here", ["#private"])).toBe(true);
	});

	it("does not match look-alikes", () => {
		expect(isPrivate("#privateer and #notprivate and `#private`")).toBe(false);
		expect(isPrivate("```\n#private\n```")).toBe(false);
	});
});

describe("isSelected", () => {
	const nothing = { folders: [], tags: [] };

	it("matches nothing when nothing is chosen", () => {
		expect(isSelected("Work/a.md", ["work"], nothing)).toBe(false);
	});

	it("matches notes in a chosen folder and its subfolders only", () => {
		const sel = { folders: ["Work"], tags: [] };
		expect(isSelected("Work/a.md", [], sel)).toBe(true);
		expect(isSelected("Work/Clients/b.md", [], sel)).toBe(true);
		expect(isSelected("Workshop/c.md", [], sel)).toBe(false);
		expect(isSelected("a.md", [], sel)).toBe(false);
	});

	it("treats / as the whole vault", () => {
		expect(isSelected("anything/here.md", [], { folders: ["/"], tags: [] })).toBe(true);
	});

	it("matches chosen tags and their nested children", () => {
		const sel = { folders: [], tags: ["#Work"] };
		expect(isSelected("x.md", ["work"], sel)).toBe(true);
		expect(isSelected("x.md", ["work/acme"], sel)).toBe(true);
		expect(isSelected("x.md", ["workshop"], sel)).toBe(false);
	});

	it("is a union of folders and tags", () => {
		const sel = { folders: ["Work"], tags: ["idea"] };
		expect(isSelected("Home/a.md", ["idea"], sel)).toBe(true);
		expect(isSelected("Work/a.md", [], sel)).toBe(true);
		expect(isSelected("Home/b.md", [], sel)).toBe(false);
	});

	it("gives the same key regardless of order, case or slashes", () => {
		expect(selectionKey({ folders: ["/Work/", "Home"], tags: ["#Idea"] })).toBe(
			selectionKey({ folders: ["Home", "Work"], tags: ["idea"] }),
		);
	});
});

describe("diffing and batching", () => {
	it("finds changed, new and removed paths", () => {
		const previous = { "a.md": "1", "b.md": "2", "gone.md": "3" };
		const current = { "a.md": "1", "b.md": "changed", "new.md": "4" };
		expect(diffHashes(previous, current)).toEqual({ changed: ["b.md", "new.md"], removed: ["gone.md"] });
	});

	it("hashes change with content, title or path", () => {
		const base = { path: "a.md", title: "a", content: "hello" };
		expect(hashNote(base)).toBe(hashNote({ ...base }));
		expect(hashNote(base)).not.toBe(hashNote({ ...base, content: "hello!" }));
		expect(hashNote(base)).not.toBe(hashNote({ ...base, title: "b" }));
		expect(hashNote(base)).not.toBe(hashNote({ ...base, path: "b.md" }));
	});

	it("chunks into batches of at most 50 by default", () => {
		const items = Array.from({ length: 120 }, (_, i) => i);
		const batches = chunk(items);
		expect(batches.map((b) => b.length)).toEqual([50, 50, 20]);
		expect(batches.flat()).toEqual(items);
		expect(chunk([])).toEqual([]);
		expect(() => chunk([1], 0)).toThrow();
	});
});

describe("planSync", () => {
	const note = (path: string, raw: string, mtime = 1_700_000_000_000): NoteSource => ({
		path,
		title: path.replace(/^.*\//, "").replace(/\.md$/, ""),
		raw,
		mtime,
	});
	const sel = { folders: ["Work"], tags: ["share"] };

	it("sends nothing and deletes everything when nothing is chosen", () => {
		const plan = planSync([note("Work/a.md", "A")], { folders: [], tags: [] }, { "Work/a.md": "x" });
		expect(plan.selected).toEqual([]);
		expect(plan.upserts).toEqual([]);
		expect(plan.deletes).toEqual(["Work/a.md"]);
	});

	it("strips frontmatter, skips #private and reports both kinds of skip", () => {
		const plan = planSync(
			[
				note("Work/a.md", "---\ntags: [x]\n---\nHello"),
				note("Work/secret.md", "---\ntags: private\n---\nNope"),
				note("Home/b.md", "Shared via #share"),
				note("Home/c.md", "Not chosen"),
				note("Work/blank.md", "---\na: 1\n---\n\n"),
			],
			sel,
			{},
		);
		expect(plan.selected.map((n) => n.path)).toEqual(["Home/b.md", "Work/a.md"]);
		expect(plan.selected.find((n) => n.path === "Work/a.md")?.content).toBe("Hello");
		expect(plan.skipped).toEqual([
			{ path: "Work/blank.md", reason: "empty" },
			{ path: "Work/secret.md", reason: "private" },
		]);
		expect(plan.upserts).toHaveLength(2);
		expect(plan.selected[0].updated_at).toBe(new Date(1_700_000_000_000).toISOString());
	});

	it("skips notes over max_chars and keeps the newest notes up to max_notes", () => {
		const limits = { max_notes: 2, max_chars: 10 };
		const plan = planSync(
			[
				note("Work/long.md", "x".repeat(11), 5),
				note("Work/old.md", "old", 1),
				note("Work/mid.md", "mid", 2),
				note("Work/new.md", "new", 3),
			],
			sel,
			{},
			limits,
		);
		expect(plan.selected.map((n) => n.path)).toEqual(["Work/mid.md", "Work/new.md"]);
		expect(plan.skipped).toEqual([
			{ path: "Work/long.md", reason: "too_long" },
			{ path: "Work/old.md", reason: "over_note_limit" },
		]);
	});

	it("skips notes whose path is longer than the server stores, so one note cannot fail its batch", () => {
		const longPath = "Work/" + "n".repeat(183) + ".md"; // 191 characters
		const tooLong = "Work/" + "n".repeat(184) + ".md"; // 192 characters
		const plan = planSync([note(longPath, "fits"), note(tooLong, "does not")], sel, {});
		expect(plan.selected.map((n) => n.path)).toEqual([longPath]);
		expect(plan.skipped).toEqual([{ path: tooLong, reason: "path_too_long" }]);
	});

	it("only sends changes, and deletes notes that left the set or became private", () => {
		const first = planSync([note("Work/a.md", "A"), note("Work/b.md", "B"), note("Work/c.md", "C")], sel, {});
		const second = planSync(
			[
				note("Work/a.md", "A"), // unchanged
				note("Work/b.md", "B edited"),
				note("Work/c.md", "C #private"),
				note("Archive/d.md", "D"), // never selected
			],
			sel,
			first.hashes,
		);
		expect(second.upserts.map((n) => n.path)).toEqual(["Work/b.md"]);
		expect(second.deletes).toEqual(["Work/c.md"]);
	});

	it("treats a rename as a delete of the old path and an upsert of the new one", () => {
		const first = planSync([note("Work/a.md", "A")], sel, {});
		const second = planSync([note("Work/renamed.md", "A")], sel, first.hashes);
		expect(second.deletes).toEqual(["Work/a.md"]);
		expect(second.upserts.map((n) => n.path)).toEqual(["Work/renamed.md"]);
	});
});

describe("normalizeBaseUrl", () => {
	it("accepts https and trims trailing slashes", () => {
		expect(normalizeBaseUrl("https://reelreply.ai/")).toBe("https://reelreply.ai");
	});

	it("allows http only for local development hosts", () => {
		expect(normalizeBaseUrl("http://localhost:8000")).toBe("http://localhost:8000");
		expect(normalizeBaseUrl("http://reelreply.test")).toBe("http://reelreply.test");
		expect(normalizeBaseUrl("http://reelreply.ai")).toBeNull();
		expect(normalizeBaseUrl("not a url")).toBeNull();
	});
});
