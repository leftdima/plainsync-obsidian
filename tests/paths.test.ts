import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	IgnoreMatcher,
	buildConflictPath,
	isConflictCopyPath,
	isHiddenPath,
	toNfc,
	validateSyncPath,
} from "../src/paths.ts";

void describe("paths and NFC normalization", () => {
	void it("normalizes NFD strings to NFC", () => {
		const nfd = "папка/и\u0306.md";
		assert.equal(toNfc(nfd), "папка/й.md");
		assert.equal(toNfc("cafe\u0301/note.md"), "café/note.md");
	});

	void it("validates cross-platform paths matching server rules", () => {
		assert.equal(validateSyncPath("!Kava/C# 100% + тест & заметка.md"), null);
		assert.equal(validateSyncPath(".gitignore"), null);
		assert.equal(validateSyncPath("папка/и\u0306.md"), null);

		const invalid = [
			"",
			"/abs.md",
			"trailing/",
			"a//b.md",
			"../secret.md",
			"a/../b.md",
			"a/./b.md",
			"a\\b.md",
			"a:b.md",
			"a*b.md",
			"a?b.md",
			"a<b.md",
			"a>b.md",
			"a|b.md",
			"a\"b.md",
			"CON",
			"con.md",
			"dir/LPT1.txt",
			"nul .md",
			"note.",
			"dir./a.md",
			"note ",
			"dir /a.md",
			"a\x00b.md",
			"a\nb.md",
			`${"a".repeat(255)}.md`,
			Array.from({ length: 11 }, () => "a".repeat(100)).join("/"),
		];
		for (const p of invalid) {
			assert.notEqual(validateSyncPath(p), null, `expected invalid path: ${p}`);
		}
	});

	void it("ignores configDir, built-in junk, and custom glob rules", () => {
		const matcher = new IgnoreMatcher(".obsidian-work", [
			"**/*.bak",
			"private/",
			"docs/**/draft-*.md",
			"single/*/only.md",
			"# comment line",
		]);

		const ignored = [
			".obsidian-work/workspace.json",
			".obsidian-work/plugins/plainsync/sync-state.json",
			"sub/.git/config",
			".trash/old.md",
			".sync-trash/123/a.md",
			".DS_Store",
			"dir/Thumbs.db",
			"dir/desktop.ini",
			"dir/.nomedia",
			".NOMEDIA",
			".Spotlight-V100/Store-V2/index",
			".Trashes/501/old.md",
			".fseventsd/fseventsd-uuid",
			".stfolder",
			".stversions/note~20260101.md",
			"._note.md",
			"docs/~$budget.xlsx",
			"downloads/archive.zip.crdownload",
			"downloads/file.pdf.part",
			"photo.icloud",
			".note.md.swp",
			"file.tmp",
			"backup~",
			".#draft.md",
			"root.bak",
			"notes/old.bak",
			"a/b/c/deep.bak",
			"private/secret.md",
			"docs/draft-1.md",
			"docs/a/draft-2.md",
			"docs/a/b/c/draft-3.md",
			"single/x/only.md",
		];
		for (const p of ignored) {
			assert.equal(matcher.isIgnored(p), true, `expected ignored: ${p}`);
		}

		assert.equal(matcher.isDirIgnored(".obsidian-work"), true);
		assert.equal(matcher.isDirIgnored("private"), true);
		assert.equal(matcher.isDirIgnored(".git"), true);

		const allowed = [
			".gitignore",
			".env.example",
			".space/def.json",
			"Drawings/sketch.excalidraw.md",
			"board.canvas",
			"a/b/c.md",
			"other/a/draft-1.md",
			"single/x/y/only.md",
			"docs/final.md",
		];
		for (const p of allowed) {
			assert.equal(matcher.isIgnored(p), false, `expected allowed: ${p}`);
		}

		assert.equal(isHiddenPath(".gitignore"), true);
		assert.equal(isHiddenPath(".hidden/file.md"), true);
		assert.equal(isHiddenPath("notes/file.md"), false);
	});
});

void describe("buildConflictPath", () => {
	const fixedDate = new Date(2026, 3, 15, 9, 5, 7); // 2026-04-15-090507 local

	void it("formats conflict copy names cleanly for normal, extensionless, and hidden files", () => {
		const existing = new Set<string>();
		assert.equal(
			buildConflictPath("Заметки/План.md", "MacBook Pro", fixedDate, existing),
			"Заметки/План (conflict-2026-04-15-090507-MacBook-Pro).md",
		);
		assert.equal(
			buildConflictPath("README", "phone_1", fixedDate, existing),
			"README (conflict-2026-04-15-090507-phone_1)",
		);
		assert.equal(
			buildConflictPath(".gitignore", "linux", fixedDate, existing),
			".gitignore (conflict-2026-04-15-090507-linux)",
		);
	});

	void it("adds numeric suffix on collision (case-insensitive) and avoids recursive conflict chains", () => {
		const existing = new Set<string>([
			"notes/plan (conflict-2026-04-15-090507-laptop).md",
			"notes/plan (conflict-2026-04-15-090507-laptop-2).md",
		]);
		const next = buildConflictPath("Notes/Plan.md", "laptop", fixedDate, existing);
		assert.equal(next, "Notes/Plan (conflict-2026-04-15-090507-laptop-3).md");

		// Re-conflicting an existing conflict copy strips the old tag instead of chaining.
		const alreadyConflict = "Notes/Plan (conflict-2026-04-14-080000-ipad).md";
		const reconflicted = buildConflictPath(alreadyConflict, "laptop", fixedDate, new Set());
		assert.equal(reconflicted, "Notes/Plan (conflict-2026-04-15-090507-laptop).md");

		// Also strips chained numeric conflict suffixes.
		const numberedConflict = "Notes/Plan (conflict-2026-04-14-080000-ipad-2).md";
		const reconflicted2 = buildConflictPath(numberedConflict, "laptop", fixedDate, new Set());
		assert.equal(reconflicted2, "Notes/Plan (conflict-2026-04-15-090507-laptop).md");
	});

	void it("detects conflict copy filenames accurately without false positives", () => {
		assert.equal(isConflictCopyPath("Заметки/План (conflict-2026-04-15-090507-MacBook-Pro).md"), true);
		assert.equal(isConflictCopyPath("Notes/Plan (conflict-2026-04-15-090507-laptop-2).md"), true);
		assert.equal(isConflictCopyPath("README (conflict-2026-04-15-090507-phone_1)"), true);
		assert.equal(isConflictCopyPath(".gitignore (conflict-2026-04-15-090507-linux)"), true);

		assert.equal(isConflictCopyPath("Notes/Plan.md"), false);
		assert.equal(isConflictCopyPath("Notes/Plan (conflict-notes).md"), false);
		assert.equal(isConflictCopyPath("Folder (conflict-2026-04-15-090507-mac)/note.md"), false);
		assert.equal(isConflictCopyPath(""), false);
	});
});
