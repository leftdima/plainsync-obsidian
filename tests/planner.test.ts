import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildInitialSyncPreview,
	expandTargetedPaths,
	formatDirCaseCollisionWarnings,
	hasDirCaseCollisionRisk,
	isMassDeleteTriggered,
	planSync,
} from "../src/planner.ts";
import type { BaseEntry, RemoteEntry } from "../src/types.ts";

const h = (ch: string) => ch.repeat(64);
const H1 = h("1");
const H2 = h("2");
const H3 = h("3");
const FIXED_NOW = new Date(2026, 4, 20, 14, 30, 0); // 2026-05-20-143000

function remoteLive(path: string, hash: string, seq: number): RemoteEntry {
	return { path, seq, hash, size: 10, mtime_ns: 1000, deleted: false };
}

function remoteDeleted(path: string, seq: number): RemoteEntry {
	return { path, seq, hash: null, size: 0, mtime_ns: 0, deleted: true };
}

void describe("planSync incremental 3-way reconciliation", () => {
	void it("handles offline creates, edits, deletes, convergence, and tombstones from both sides", () => {
		const local = new Map([
			["unchanged.md", { hash: H1 }],
			["local-new.md", { hash: H1 }],
			["local-edit.md", { hash: H2 }],
			["remote-edit.md", { hash: H1 }],
			["remote-del.md", { hash: H1 }],
			["converged.md", { hash: H2 }],
			["resurrect.md", { hash: H2 }],
		]);

		const base: Record<string, BaseEntry> = {
			"unchanged.md": { hash: H1, seq: 1 },
			"local-edit.md": { hash: H1, seq: 2 },
			"local-del.md": { hash: H1, seq: 3 },
			"remote-edit.md": { hash: H1, seq: 4 },
			"remote-del.md": { hash: H1, seq: 5 },
			"converged.md": { hash: H1, seq: 6 },
			"both-del.md": { hash: H1, seq: 7 },
			"delete-edit.md": { hash: H1, seq: 8 },
		};

		const remote = new Map<string, RemoteEntry>([
			["remote-new.md", remoteLive("remote-new.md", H1, 9)],
			["remote-edit.md", remoteLive("remote-edit.md", H2, 10)],
			["remote-del.md", remoteDeleted("remote-del.md", 11)],
			["converged.md", remoteLive("converged.md", H2, 12)],
			["both-del.md", remoteDeleted("both-del.md", 13)],
			["resurrect.md", remoteDeleted("resurrect.md", 14)],
			["delete-edit.md", remoteLive("delete-edit.md", H2, 15)],
		]);

		const plan = planSync(local, base, remote, {
			isInitialSync: false,
			deviceName: "laptop",
			now: FIXED_NOW,
		});

		const byPath = new Map(plan.actions.map((a) => [a.path, a]));
		assert.equal(byPath.get("unchanged.md")?.type, "noop");

		assert.equal(byPath.get("local-new.md")?.type, "push");
		assert.equal(byPath.get("local-new.md")?.expectedRemoteHash, null);

		assert.equal(byPath.get("local-edit.md")?.type, "push");
		assert.equal(byPath.get("local-edit.md")?.expectedRemoteHash, H1);

		assert.equal(byPath.get("local-del.md")?.type, "delete_remote");
		assert.equal(byPath.get("local-del.md")?.expectedRemoteHash, H1);

		assert.equal(byPath.get("remote-new.md")?.type, "pull");
		assert.equal(byPath.get("remote-edit.md")?.type, "pull");
		assert.equal(byPath.get("remote-del.md")?.type, "delete_local");

		assert.equal(byPath.get("converged.md")?.type, "noop");
		assert.equal(byPath.get("converged.md")?.matched, true);

		assert.equal(byPath.get("both-del.md")?.type, "noop");
		assert.equal(byPath.get("both-del.md")?.pruneBase, true);

		// Local created a file where server only has an older tombstone -> push with If-Match: none.
		assert.equal(byPath.get("resurrect.md")?.type, "push");
		assert.equal(byPath.get("resurrect.md")?.expectedRemoteHash, null);

		// Local deleted while remote edited -> restore remote edits via pull (no silent edit loss).
		assert.equal(byPath.get("delete-edit.md")?.type, "pull");
		assert.equal(byPath.get("delete-edit.md")?.remoteHash, H2);
	});

	void it("handles edit/edit and edit/delete conflicts without recursive conflict copy names", () => {
		const alreadyConflict = "Notes/Other (conflict-2026-05-19-100000-phone).md";
		const preExistingTarget = "Notes/Doc (conflict-2026-05-20-143000-MacBook).md";
		const local = new Map([
			["Notes/Doc.md", { hash: H2 }],
			[preExistingTarget, { hash: H1 }],
			["Notes/Gone.md", { hash: H2 }],
			[alreadyConflict, { hash: H2 }],
		]);
		const base: Record<string, BaseEntry> = {
			"Notes/Doc.md": { hash: H1, seq: 1 },
			[preExistingTarget]: { hash: H1, seq: 2 },
			"Notes/Gone.md": { hash: H1, seq: 3 },
			[alreadyConflict]: { hash: H1, seq: 4 },
		};
		const remote = new Map<string, RemoteEntry>([
			["Notes/Doc.md", remoteLive("Notes/Doc.md", H3, 5)],
			["Notes/Gone.md", remoteDeleted("Notes/Gone.md", 6)],
			[alreadyConflict, remoteLive(alreadyConflict, H3, 7)],
		]);

		const plan = planSync(local, base, remote, {
			isInitialSync: false,
			deviceName: "MacBook",
			now: FIXED_NOW,
		});

		const byPath = new Map(plan.actions.map((a) => [a.path, a]));
		// Existing conflict copy at exact target name -> increments numeric suffix to `-2`.
		const editEdit = byPath.get("Notes/Doc.md");
		assert.equal(editEdit?.type, "conflict");
		assert.equal(editEdit?.conflictKind, "edit_edit");
		assert.equal(editEdit?.conflictPath, "Notes/Doc (conflict-2026-05-20-143000-MacBook-2).md");

		const editDel = byPath.get("Notes/Gone.md");
		assert.equal(editDel?.type, "conflict");
		assert.equal(editDel?.conflictKind, "edit_delete");
		assert.equal(editDel?.conflictPath, "Notes/Gone (conflict-2026-05-20-143000-MacBook).md");

		// Conflict on an existing conflict copy replaces its old conflict tag instead of nesting tags.
		const reConflict = byPath.get(alreadyConflict);
		assert.equal(reConflict?.type, "conflict");
		assert.equal(reConflict?.conflictPath, "Notes/Other (conflict-2026-05-20-143000-MacBook).md");
	});

	void it("orders delete_local before pull and delete_remote before push for case-only renames", () => {
		// Server renamed plan.md -> Plan.md; client renamed note.md -> Note.md.
		const local = new Map([
			["plan.md", { hash: H1 }],
			["Note.md", { hash: H2 }],
		]);
		const base: Record<string, BaseEntry> = {
			"plan.md": { hash: H1, seq: 1 },
			"note.md": { hash: H2, seq: 2 },
		};
		const remote = new Map<string, RemoteEntry>([
			["plan.md", remoteDeleted("plan.md", 3)],
			["Plan.md", remoteLive("Plan.md", H1, 4)],
		]);

		const plan = planSync(local, base, remote, { isInitialSync: false });
		const idxDeleteLocal = plan.actions.findIndex((a) => a.type === "delete_local" && a.path === "plan.md");
		const idxPull = plan.actions.findIndex((a) => a.type === "pull" && a.path === "Plan.md");
		const idxDeleteRemote = plan.actions.findIndex((a) => a.type === "delete_remote" && a.path === "note.md");
		const idxPush = plan.actions.findIndex((a) => a.type === "push" && a.path === "Note.md");

		assert.ok(idxDeleteLocal >= 0 && idxPull > idxDeleteLocal, "delete_local must precede pull");
		assert.ok(idxDeleteRemote >= 0 && idxPush > idxDeleteRemote, "delete_remote must precede push");
	});

	void it("orders edit_delete conflict before pull when server case-renamed a locally edited file", () => {
		const local = new Map([["plan.md", { hash: H2 }]]);
		const base: Record<string, BaseEntry> = { "plan.md": { hash: H1, seq: 1 } };
		const remote = new Map<string, RemoteEntry>([
			["plan.md", remoteDeleted("plan.md", 2)],
			["Plan.md", remoteLive("Plan.md", H1, 3)],
		]);

		const plan = planSync(local, base, remote, { isInitialSync: false, deviceName: "win", now: FIXED_NOW });
		const idxEditDelete = plan.actions.findIndex((a) => a.type === "conflict" && a.conflictKind === "edit_delete");
		const idxPull = plan.actions.findIndex((a) => a.type === "pull" && a.path === "Plan.md");
		assert.ok(idxEditDelete >= 0 && idxPull > idxEditDelete);
	});

	void it("normalizes NFD local paths and NFC remote paths to the same key", () => {
		const local = new Map([["папка/и\u0306.md", { hash: H1 }]]);
		const base: Record<string, BaseEntry> = { "папка/й.md": { hash: H1, seq: 1 } };
		const remote = new Map<string, RemoteEntry>([
			["папка/й.md", remoteLive("папка/й.md", H1, 1)],
		]);

		const plan = planSync(local, base, remote, { isInitialSync: false });
		assert.equal(plan.actions.length, 1);
		assert.equal(plan.actions[0].path, "папка/й.md");
		assert.equal(plan.actions[0].type, "noop");
	});

	void it("skips unreadable local files instead of treating them as local deletions", () => {
		const local = new Map<string, { hash: string }>();
		const base: Record<string, BaseEntry> = { "locked.pdf": { hash: H1, seq: 1 } };
		const remote = new Map<string, RemoteEntry>();

		const plan = planSync(local, base, remote, {
			isInitialSync: false,
			unreadablePaths: new Set(["locked.pdf"]),
		});
		assert.equal(plan.actions.length, 0);
		assert.equal(plan.summary.deleteRemote, 0);
	});
});

void describe("planSync initial connection modes", () => {
	void it("pulls everything cleanly when local vault is empty", () => {
		const remote = new Map<string, RemoteEntry>([
			["a.md", remoteLive("a.md", H1, 1)],
			["b.md", remoteLive("b.md", H2, 2)],
			["old.md", remoteDeleted("old.md", 3)],
		]);

		const plan = planSync(new Map(), {}, remote, {
			isInitialSync: true,
			initialMode: "merge",
		});
		assert.equal(plan.summary.pull, 2);
		assert.equal(plan.summary.push, 0);
		assert.equal(plan.summary.conflicts, 0);
		assert.equal(plan.summary.deleteLocal, 0);
		assert.equal(plan.summary.matched, 0);
	});

	void it("reconciles non-empty vault in Merge (safe) and Match server modes without transferring matched files", () => {
		const local = new Map([
			["same.md", { hash: H1 }],
			["only-local.md", { hash: H2 }],
			["diverged.md", { hash: H2 }],
		]);
		const remote = new Map<string, RemoteEntry>([
			["same.md", remoteLive("same.md", H1, 1)],
			["only-remote.md", remoteLive("only-remote.md", H3, 2)],
			["diverged.md", remoteLive("diverged.md", H3, 3)],
			["tombstone.md", remoteDeleted("tombstone.md", 4)],
		]);

		// Merge (safe)
		const merge = planSync(local, {}, remote, {
			isInitialSync: true,
			initialMode: "merge",
			deviceName: "mac",
			now: FIXED_NOW,
		});
		assert.deepEqual(merge.summary, {
			matched: 1,
			pull: 1,
			push: 1,
			conflicts: 1,
			deleteLocal: 0,
			deleteRemote: 0,
			noop: 2, // same.md + tombstone.md
			skippedDirCollisions: 0,
		});
		const mergeByPath = new Map(merge.actions.map((a) => [a.path, a]));
		assert.equal(mergeByPath.get("same.md")?.type, "noop");
		assert.equal(mergeByPath.get("same.md")?.matched, true);
		assert.equal(mergeByPath.get("only-local.md")?.type, "push");
		assert.equal(mergeByPath.get("only-remote.md")?.type, "pull");
		assert.equal(mergeByPath.get("diverged.md")?.type, "conflict");
		assert.equal(
			mergeByPath.get("diverged.md")?.conflictPath,
			"diverged (conflict-2026-05-20-143000-mac).md",
		);

		// Match server
		const match = planSync(local, {}, remote, {
			isInitialSync: true,
			initialMode: "match_server",
			deviceName: "mac",
			now: FIXED_NOW,
		});
		assert.deepEqual(match.summary, {
			matched: 1,
			pull: 2, // only-remote.md + diverged.md
			push: 0,
			conflicts: 0,
			deleteLocal: 1, // only-local.md
			deleteRemote: 0,
			noop: 2,
			skippedDirCollisions: 0,
		});
		const matchByPath = new Map(match.actions.map((a) => [a.path, a]));
		assert.equal(matchByPath.get("only-local.md")?.type, "delete_local");
		assert.equal(matchByPath.get("diverged.md")?.type, "pull");
		assert.equal(match.massDeleteTriggered, false);
	});
});

void describe("client-side mass-delete fuse", () => {
	void it("triggers iff deleteCount >= 20 and deleteCount >= 30% of local files", () => {
		assert.equal(isMassDeleteTriggered(0, 0), false);
		assert.equal(isMassDeleteTriggered(19, 19), false);
		assert.equal(isMassDeleteTriggered(100, 19), false);
		assert.equal(isMassDeleteTriggered(100, 29), false);
		assert.equal(isMassDeleteTriggered(67, 20), false); // 29.85%
		assert.equal(isMassDeleteTriggered(66, 20), true);  // 30.30%
		assert.equal(isMassDeleteTriggered(100, 30), true); // 30.00%
		assert.equal(isMassDeleteTriggered(20, 20), true);  // 100%
	});

	void it("sets massDeleteTriggered on incremental plan when threshold is crossed", () => {
		const local = new Map<string, { hash: string }>();
		const base: Record<string, BaseEntry> = {};
		const remote = new Map<string, RemoteEntry>();
		for (let i = 0; i < 60; i++) {
			const p = `f${i}.md`;
			local.set(p, { hash: H1 });
			base[p] = { hash: H1, seq: i + 1 };
			if (i < 20) {
				remote.set(p, remoteDeleted(p, 100 + i));
			}
		}

		const plan = planSync(local, base, remote, { isInitialSync: false });
		assert.equal(plan.remoteDeleteLocalCount, 20);
		assert.equal(plan.massDeleteTriggered, true);
	});
});

void describe("parent directory case collision protection", () => {
	void it("skips colliding remote folders on initial sync while syncing unrelated files", () => {
		const remote = new Map<string, RemoteEntry>([
			["Документы/a.md", remoteLive("Документы/a.md", H1, 1)],
			["документы/b.md", remoteLive("документы/b.md", H2, 2)],
			["a/Юля/1.md", remoteLive("a/Юля/1.md", H1, 3)],
			["a/юля/2.md", remoteLive("a/юля/2.md", H2, 4)],
			["a/other/ok.md", remoteLive("a/other/ok.md", H3, 5)],
			["notes/ok.md", remoteLive("notes/ok.md", H3, 6)],
			["документы/old-tombstone.md", remoteDeleted("документы/old-tombstone.md", 7)],
		]);

		const plan = planSync(new Map(), {}, remote, {
			isInitialSync: true,
			initialMode: "merge",
		});

		assert.equal(plan.summary.pull, 2);
		assert.equal(plan.summary.push, 0);
		assert.equal(plan.summary.deleteRemote, 0);
		assert.equal(plan.summary.deleteLocal, 0);
		assert.equal(plan.summary.skippedDirCollisions, 4);

		const pulled = plan.actions.filter((a) => a.type === "pull").map((a) => a.path);
		assert.deepEqual(pulled, ["a/other/ok.md", "notes/ok.md"]);

		const skippedPaths = plan.dirCaseCollisions.map((c) => c.path);
		assert.deepEqual(skippedPaths, [
			"a/Юля/1.md",
			"a/юля/2.md",
			"Документы/a.md",
			"документы/b.md",
		]);

		const warnings = formatDirCaseCollisionWarnings(plan.dirCaseCollisions);
		assert.equal(warnings.length, 2);
		assert.ok(warnings.some((w) => w.includes('"Документы" vs "документы"') && w.includes("2 files skipped")));
		assert.ok(warnings.some((w) => w.includes('"a/Юля" vs "a/юля"') && w.includes("2 files skipped")));
	});

	void it("prevents delete_remote + push storm when base has colliding folders merged on Windows NTFS", () => {
		// Simulates Windows NTFS merging Документы/ and документы/ into one folder on disk.
		const base: Record<string, BaseEntry> = {
			"Документы/a.md": { hash: H1, seq: 1 },
			"документы/b.md": { hash: H2, seq: 2 },
			"notes/ok.md": { hash: H3, seq: 3 },
		};
		const remote = new Map<string, RemoteEntry>([
			["notes/new.md", remoteLive("notes/new.md", H1, 4)],
		]);

		// Case 1: NTFS kept uppercase Документы/
		const localUpper = new Map([
			["Документы/a.md", { hash: H1 }],
			["Документы/b.md", { hash: H2 }],
			["notes/ok.md", { hash: H3 }],
		]);
		const planUpper = planSync(localUpper, base, remote, { isInitialSync: false });
		assert.equal(planUpper.summary.deleteRemote, 0);
		assert.equal(planUpper.summary.push, 0);
		assert.equal(planUpper.summary.deleteLocal, 0);
		assert.equal(planUpper.summary.pull, 1);
		assert.equal(planUpper.summary.skippedDirCollisions, 3);
		assert.equal(
			planUpper.actions.find((a) => a.type === "pull")?.path,
			"notes/new.md",
		);

		// Case 2: NTFS kept lowercase документы/
		const localLower = new Map([
			["документы/a.md", { hash: H1 }],
			["документы/b.md", { hash: H2 }],
			["notes/ok.md", { hash: H3 }],
		]);
		const planLower = planSync(localLower, base, remote, { isInitialSync: false });
		assert.equal(planLower.summary.deleteRemote, 0);
		assert.equal(planLower.summary.push, 0);
		assert.equal(planLower.summary.deleteLocal, 0);
		assert.equal(planLower.summary.pull, 1);
		assert.equal(planLower.summary.skippedDirCollisions, 3);
	});

	void it("skips incoming colliding remote folder without touching synced base folder", () => {
		const local = new Map([
			["Документы/a.md", { hash: H1 }],
			["notes/keep.md", { hash: H2 }],
		]);
		const base: Record<string, BaseEntry> = {
			"Документы/a.md": { hash: H1, seq: 1 },
			"notes/keep.md": { hash: H2, seq: 2 },
		};
		const remote = new Map<string, RemoteEntry>([
			["документы/b.md", remoteLive("документы/b.md", H3, 3)],
			["notes/added.md", remoteLive("notes/added.md", H3, 4)],
		]);

		const plan = planSync(local, base, remote, { isInitialSync: false });
		assert.equal(plan.summary.deleteRemote, 0);
		assert.equal(plan.summary.push, 0);
		assert.equal(plan.summary.deleteLocal, 0);
		assert.equal(plan.summary.pull, 1);
		assert.equal(plan.summary.skippedDirCollisions, 2);
		assert.deepEqual(
			plan.actions.filter((a) => a.type === "pull").map((a) => a.path),
			["notes/added.md"],
		);
	});

	void it("preserves single-file and whole-folder case-only renames when no collision remains", () => {
		// Server renames Notes/plan.md -> Notes/Plan.md and docs/ -> Docs/ (old files tombstoned).
		const local = new Map([
			["Notes/plan.md", { hash: H1 }],
			["docs/x.md", { hash: H2 }],
			["local-dir/y.md", { hash: H3 }],
		]);
		const base: Record<string, BaseEntry> = {
			"Notes/plan.md": { hash: H1, seq: 1 },
			"docs/x.md": { hash: H2, seq: 2 },
			"Local-Dir/y.md": { hash: H3, seq: 3 },
		};
		const remote = new Map<string, RemoteEntry>([
			["Notes/plan.md", remoteDeleted("Notes/plan.md", 4)],
			["Notes/Plan.md", remoteLive("Notes/Plan.md", H1, 5)],
			["docs/x.md", remoteDeleted("docs/x.md", 6)],
			["Docs/x.md", remoteLive("Docs/x.md", H2, 7)],
		]);

		const plan = planSync(local, base, remote, { isInitialSync: false });
		assert.equal(plan.summary.skippedDirCollisions, 0);
		assert.equal(plan.dirCaseCollisions.length, 0);

		const idxDelPlan = plan.actions.findIndex((a) => a.type === "delete_local" && a.path === "Notes/plan.md");
		const idxPullPlan = plan.actions.findIndex((a) => a.type === "pull" && a.path === "Notes/Plan.md");
		assert.ok(idxDelPlan >= 0 && idxPullPlan > idxDelPlan);

		const idxDelDocs = plan.actions.findIndex((a) => a.type === "delete_local" && a.path === "docs/x.md");
		const idxPullDocs = plan.actions.findIndex((a) => a.type === "pull" && a.path === "Docs/x.md");
		assert.ok(idxDelDocs >= 0 && idxPullDocs > idxDelDocs);

		const idxDelRemoteDir = plan.actions.findIndex((a) => a.type === "delete_remote" && a.path === "Local-Dir/y.md");
		const idxPushDir = plan.actions.findIndex((a) => a.type === "push" && a.path === "local-dir/y.md");
		assert.ok(idxDelRemoteDir >= 0 && idxPushDir > idxDelRemoteDir);
	});
});

void describe("targeted sync helpers, mass-delete fuse, and initial sync preview", () => {
	void it("expands dirty and remote paths with case-insensitive pairs and file/folder prefixes from base", () => {
		const fullBase = new Map<string, BaseEntry>([
			["note.md", { hash: H1, seq: 1 }],
			["untouched.md", { hash: H1, seq: 2 }],
			["docs", { hash: H1, seq: 3 }],
			["archive/old.md", { hash: H1, seq: 4 }],
		]);
		const dirtyPaths = new Set<string>(["Note.md", "docs/child.md"]);
		const remoteChanges = new Map<string, RemoteEntry>([
			["archive", remoteLive("archive", H2, 5)],
		]);

		const targets = expandTargetedPaths(dirtyPaths, remoteChanges, fullBase);
		assert.deepEqual(
			Array.from(targets).sort(),
			["Note.md", "archive", "archive/old.md", "docs", "docs/child.md", "note.md"],
		);
		assert.equal(targets.has("untouched.md"), false);
	});

	void it("detects directory case collision risk across base, remote changes, and dirty paths", () => {
		const fullBase = new Map<string, BaseEntry>([
			["Документы/a.md", { hash: H1, seq: 1 }],
			["notes/keep.md", { hash: H2, seq: 2 }],
		]);

		// Normal edit/pull without folder casing conflict -> safe for targeted sync.
		assert.equal(
			hasDirCaseCollisionRisk(
				fullBase,
				new Map([["notes/added.md", remoteLive("notes/added.md", H3, 3)]]),
				new Set(["notes/keep.md"]),
			),
			false,
		);

		// Incoming remote file in differently-cased folder -> must fall back to full scan.
		assert.equal(
			hasDirCaseCollisionRisk(
				fullBase,
				new Map([["документы/b.md", remoteLive("документы/b.md", H3, 3)]]),
				new Set(),
			),
			true,
		);

		// Local dirty file in differently-cased folder -> must fall back to full scan.
		assert.equal(
			hasDirCaseCollisionRisk(fullBase, new Map(), new Set(["документы/local.md"])),
			true,
		);

		// Clean whole-folder rename where old folder is fully tombstoned -> no collision risk.
		const singleFolderBase = new Map<string, BaseEntry>([["docs/x.md", { hash: H1, seq: 1 }]]);
		assert.equal(
			hasDirCaseCollisionRisk(
				singleFolderBase,
				new Map([
					["docs/x.md", remoteDeleted("docs/x.md", 2)],
					["Docs/x.md", remoteLive("Docs/x.md", H1, 3)],
				]),
				new Set(),
			),
			false,
		);

		// Partial folder rename while another file remains in old casing -> collision risk!
		const multiFolderBase = new Map<string, BaseEntry>([
			["docs/x.md", { hash: H1, seq: 1 }],
			["docs/y.md", { hash: H2, seq: 2 }],
		]);
		assert.equal(
			hasDirCaseCollisionRisk(
				multiFolderBase,
				new Map([
					["docs/x.md", remoteDeleted("docs/x.md", 3)],
					["Docs/x.md", remoteLive("Docs/x.md", H1, 4)],
				]),
				new Set(),
			),
			true,
		);
	});

	void it("evaluates targeted mass-delete fuse relative to fullBase.size and avoids conflict name collisions against fullBase", () => {
		const fullBase = new Map<string, BaseEntry>();
		for (let i = 0; i < 100; i++) {
			fullBase.set(`f${i}.md`, { hash: H1, seq: i + 1 });
		}
		const existingConflict = "Notes/Doc (conflict-2026-05-20-143000-phone).md";
		fullBase.set("Notes/Doc.md", { hash: H1, seq: 101 });
		fullBase.set(existingConflict, { hash: H1, seq: 102 });

		// Targeted run: remote deletes 25 files out of 102 total -> 24.5% < 30% -> NO false trigger!
		const local25 = new Map<string, { hash: string }>();
		const base25 = new Map<string, BaseEntry>();
		const remote25 = new Map<string, RemoteEntry>();
		for (let i = 0; i < 25; i++) {
			const p = `f${i}.md`;
			local25.set(p, { hash: H1 });
			base25.set(p, { hash: H1, seq: i + 1 });
			remote25.set(p, remoteDeleted(p, 200 + i));
		}
		const plan25 = planSync(local25, base25, remote25, {
			isInitialSync: false,
			massDeleteTotalCount: fullBase.size,
			existingPaths: fullBase.keys(),
		});
		assert.equal(plan25.remoteDeleteLocalCount, 25);
		assert.equal(plan25.massDeleteTriggered, false);

		// Targeted run: remote deletes 35 files out of 102 total -> 34.3% >= 30% -> MUST trigger!
		const local35 = new Map(local25);
		const base35 = new Map(base25);
		const remote35 = new Map(remote25);
		for (let i = 25; i < 35; i++) {
			const p = `f${i}.md`;
			local35.set(p, { hash: H1 });
			base35.set(p, { hash: H1, seq: i + 1 });
			remote35.set(p, remoteDeleted(p, 200 + i));
		}
		const plan35 = planSync(local35, base35, remote35, {
			isInitialSync: false,
			massDeleteTotalCount: fullBase.size,
			existingPaths: fullBase.keys(),
		});
		assert.equal(plan35.remoteDeleteLocalCount, 35);
		assert.equal(plan35.massDeleteTriggered, true);

		// Targeted conflict avoids colliding with untouched conflict copy present in fullBase.
		const conflictPlan = planSync(
			new Map([["Notes/Doc.md", { hash: H2 }]]),
			new Map([["Notes/Doc.md", { hash: H1, seq: 101 }]]),
			new Map([["Notes/Doc.md", remoteLive("Notes/Doc.md", H3, 300)]]),
			{
				isInitialSync: false,
				deviceName: "phone",
				now: FIXED_NOW,
				massDeleteTotalCount: fullBase.size,
				existingPaths: fullBase.keys(),
			},
		);
		assert.equal(
			conflictPlan.actions[0].conflictPath,
			"Notes/Doc (conflict-2026-05-20-143000-phone-2).md",
		);
	});

	void it("builds capped initial sync path previews per category", () => {
		const local = new Map<string, { hash: string }>();
		const remote = new Map<string, RemoteEntry>();
		for (let i = 0; i < 5; i++) {
			local.set(`local-${i}.md`, { hash: H1 });
			remote.set(`remote-${i}.md`, remoteLive(`remote-${i}.md`, H2, i + 1));
		}
		local.set("both.md", { hash: H1 });
		remote.set("both.md", remoteLive("both.md", H3, 20));

		const mergePlan = planSync(local, {}, remote, {
			isInitialSync: true,
			initialMode: "merge",
			deviceName: "phone",
			now: FIXED_NOW,
		});
		const mergePreview = buildInitialSyncPreview(mergePlan, 3);
		assert.deepEqual(mergePreview.push, {
			paths: ["local-0.md", "local-1.md", "local-2.md"],
			total: 5,
			remaining: 2,
		});
		assert.deepEqual(mergePreview.pull, {
			paths: ["remote-0.md", "remote-1.md", "remote-2.md"],
			total: 5,
			remaining: 2,
		});
		assert.deepEqual(mergePreview.conflicts, {
			paths: ["both.md"],
			total: 1,
			remaining: 0,
		});
		assert.equal(mergePreview.deleteLocal.total, 0);

		const matchPlan = planSync(local, {}, remote, {
			isInitialSync: true,
			initialMode: "match_server",
			deviceName: "phone",
			now: FIXED_NOW,
		});
		const matchPreview = buildInitialSyncPreview(matchPlan, 3);
		assert.equal(matchPreview.push.total, 0);
		assert.equal(matchPreview.conflicts.total, 0);
		assert.deepEqual(matchPreview.deleteLocal, {
			paths: ["local-0.md", "local-1.md", "local-2.md"],
			total: 5,
			remaining: 2,
		});
		assert.equal(matchPreview.pull.total, 6);
		assert.equal(matchPreview.pull.remaining, 3);
	});
});
