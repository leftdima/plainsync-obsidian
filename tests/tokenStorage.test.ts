import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildSecretId,
	getSecretStore,
	migrateLegacyToken,
	resolveAccessToken,
	storeAccessToken,
	type SecretStoreLike,
} from "../src/tokenStorage.ts";

function makeMemoryStore(): SecretStoreLike & { data: Map<string, string> } {
	const data = new Map<string, string>();
	return {
		data,
		getSecret(id: string): string | null {
			return data.get(id) ?? null;
		},
		setSecret(id: string, secret: string): void {
			data.set(id, secret);
		},
	};
}

void describe("tokenStorage SecretStorage integration and fallback", () => {
	void it("builds valid lowercase alphanumeric-dash secret IDs", () => {
		assert.equal(buildSecretId("main"), "plainsync-main-token");
		assert.equal(buildSecretId("Work_Vault 2026!"), "plainsync-work-vault-2026-token");
		assert.equal(buildSecretId(""), "plainsync-token");
		assert.equal(buildSecretId(null), "plainsync-token");
	});

	void it("stores imported token in keychain and clears plaintext fallback", () => {
		const store = makeMemoryStore();
		const settings = { token: "old-plain", tokenSecretId: "" };

		const inKeychain = storeAccessToken(store, settings, "  secret-tok-123  ", "main");
		assert.equal(inKeychain, true);
		assert.equal(settings.tokenSecretId, "plainsync-main-token");
		assert.equal(settings.token, "");
		assert.equal(store.data.get("plainsync-main-token"), "secret-tok-123");
		assert.equal(resolveAccessToken(store, settings), "secret-tok-123");
	});

	void it("falls back to plaintext settings.token when SecretStorage is unavailable or throws", () => {
		const settings = { token: "", tokenSecretId: "" };
		assert.equal(storeAccessToken(null, settings, "fallback-tok", "main"), false);
		assert.equal(settings.token, "fallback-tok");
		assert.equal(resolveAccessToken(null, settings), "fallback-tok");

		const brokenStore: SecretStoreLike = {
			getSecret: () => null,
			setSecret: () => {
				throw new Error("keychain locked");
			},
		};
		const settings2 = { token: "legacy-tok", tokenSecretId: "" };
		assert.equal(migrateLegacyToken(brokenStore, settings2, "main"), false);
		assert.equal(settings2.token, "legacy-tok");
		assert.equal(settings2.tokenSecretId, "");
	});

	void it("migrates legacy plaintext token to keychain once on startup", () => {
		const store = makeMemoryStore();
		const settings = { token: "legacy-123", tokenSecretId: "" };

		assert.equal(migrateLegacyToken(store, settings, "main"), true);
		assert.equal(settings.token, "");
		assert.equal(settings.tokenSecretId, "plainsync-main-token");
		assert.equal(resolveAccessToken(store, settings), "legacy-123");

		// Second call is a no-op.
		assert.equal(migrateLegacyToken(store, settings, "main"), false);
		assert.equal(getSecretStore({}), null);
		assert.equal(getSecretStore({ secretStorage: store }), store);
	});
});
