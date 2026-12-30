import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planSync } from "../src/planner.ts";
import { parseSyncState, serializeSyncState } from "../src/syncState.ts";
import type { RemoteEntry, SyncState } from "../src/types.ts";

const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

void describe("syncState persistence and corruption recovery", () => {
	void it("roundtrips valid sync state and normalizes keys to NFC", () => {
		const state: SyncState = {
			version: 1,
			vaultUuid: "11111111-2222-4333-8444-555555555555",
			vaultId: "main",
			deviceName: "laptop",
			lastSeq: 42,
			base: {
				"папка/и\u0306.md": { hash: H1.toUpperCase(), seq: 42 },
			},
			hashCache: {
				"папка/и\u0306.md": { hash: H1, size: 100, mtime: 1700000000000 },
			},
		};

		const raw = serializeSyncState(state);
		const parsed = parseSyncState(raw);
		assert.equal(parsed.recoveredFromCorruption, false);
		assert.equal(parsed.state.vaultUuid, state.vaultUuid);
		assert.equal(parsed.state.lastSeq, 42);
		assert.deepEqual(parsed.state.base["папка/й.md"], { hash: H1, seq: 42 });
		assert.deepEqual(parsed.state.hashCache["папка/й.md"], {
			hash: H1,
			size: 100,
			mtime: 1700000000000,
		});
	});

	void it("safely falls back to empty state on damaged JSON and reconciles matching files without re-downloading", () => {
		const corruptedInputs = [
			"{not valid json",
			"",
			"null",
			"[]",
			JSON.stringify({ version: 2, lastSeq: 0, vaultUuid: null, base: {}, hashCache: {} }),
			JSON.stringify({ version: 1, lastSeq: -5, vaultUuid: null, base: {}, hashCache: {} }),
			JSON.stringify({ version: 1, lastSeq: 1, vaultUuid: 123, base: {}, hashCache: {} }),
			JSON.stringify({ version: 1, lastSeq: 1, vaultUuid: null, base: { "a.md": { hash: "short", seq: 1 } }, hashCache: {} }),
		];

		for (const bad of corruptedInputs) {
			const parsed = parseSyncState(bad);
			assert.equal(parsed.recoveredFromCorruption, true, `expected corruption recovery for: ${bad}`);
			assert.equal(parsed.state.lastSeq, 0);
			assert.equal(parsed.state.vaultUuid, null);
			assert.equal(Object.keys(parsed.state.base).length, 0);
			assert.equal(Object.keys(parsed.state.hashCache).length, 0);
		}

		// Feed recovered empty state into planSync: identical local/remote files match without transfer.
		const recovered = parseSyncState("{broken");
		const local = new Map([["note.md", { hash: H1 }], ["extra.md", { hash: H2 }]]);
		const remote = new Map<string, RemoteEntry>([
			["note.md", { path: "note.md", seq: 5, hash: H1, size: 10, mtime_ns: 0, deleted: false }],
		]);

		const plan = planSync(local, recovered.state.base, remote, {
			isInitialSync: recovered.state.lastSeq === 0 && Object.keys(recovered.state.base).length === 0,
			initialMode: "merge",
		});
		assert.equal(plan.summary.matched, 1);
		assert.equal(plan.summary.pull, 0);
		assert.equal(plan.summary.push, 1);
		assert.equal(plan.summary.conflicts, 0);
	});
});


void it("keeps valid vault filenames that are also object property names", () => {
	const hash = "a".repeat(64);
	const { state } = parseSyncState(
		`{"version":1,"lastSeq":1,"vaultUuid":null,"base":{"__proto__":{"hash":"${hash}","seq":1}}}`,
	);
	assert.equal(state.base["__proto__"]?.hash, hash);
	assert.equal(Object.hasOwn(state.base, "__proto__"), true);
});
