import type { PlainSyncSettings } from "./types.ts";

export interface SecretStoreLike {
	getSecret(id: string): string | null;
	setSecret(id: string, secret: string): void;
}

export function getSecretStore(app: { secretStorage?: unknown }): SecretStoreLike | null {
	const candidate = app.secretStorage;
	if (
		candidate &&
		typeof candidate === "object" &&
		typeof (candidate as SecretStoreLike).getSecret === "function" &&
		typeof (candidate as SecretStoreLike).setSecret === "function"
	) {
		return candidate as SecretStoreLike;
	}
	return null;
}

/**
 * Produces a valid Obsidian SecretStorage ID (lowercase alphanumeric + dashes).
 */
export function buildSecretId(vaultId?: string | null): string {
	const slug = (vaultId ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return slug ? `plainsync-${slug}-token` : "plainsync-token";
}

export function resolveAccessToken(
	store: SecretStoreLike | null,
	settings: Pick<PlainSyncSettings, "token" | "tokenSecretId">,
): string {
	if (store && settings.tokenSecretId) {
		try {
			const stored = store.getSecret(settings.tokenSecretId);
			if (typeof stored === "string" && stored.trim().length > 0) {
				return stored.trim();
			}
		} catch {
			// Fall back to legacy token if keychain read fails.
		}
	}
	return settings.token.trim();
}

/**
 * Stores a token in Obsidian SecretStorage when available and verifies read-back before clearing
 * the plaintext `settings.token` fallback. Returns true if stored in keychain.
 */
export function storeAccessToken(
	store: SecretStoreLike | null,
	settings: Pick<PlainSyncSettings, "token" | "tokenSecretId">,
	token: string,
	vaultId?: string | null,
): boolean {
	const trimmed = token.trim();
	if (!trimmed) {
		settings.token = "";
		return false;
	}
	if (store) {
		const id = settings.tokenSecretId || buildSecretId(vaultId);
		try {
			store.setSecret(id, trimmed);
			if (store.getSecret(id) === trimmed) {
				settings.tokenSecretId = id;
				settings.token = "";
				return true;
			}
		} catch {
			// Fall back to data.json storage on older/restricted environments.
		}
	}
	settings.token = trimmed;
	return false;
}

/**
 * Migrates a legacy plaintext `settings.token` into SecretStorage on startup when supported.
 * Returns true if settings were modified and should be saved.
 */
export function migrateLegacyToken(
	store: SecretStoreLike | null,
	settings: Pick<PlainSyncSettings, "token" | "tokenSecretId">,
	vaultId?: string | null,
): boolean {
	if (!store || settings.tokenSecretId || !settings.token.trim()) {
		return false;
	}
	return storeAccessToken(store, settings, settings.token, vaultId);
}
