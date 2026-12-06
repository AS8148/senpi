import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CredentialStore,
	type OAuthAuth,
	type OAuthCredential,
	refreshOAuthCredential,
} from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";

function deferred() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const stale: OAuthCredential = { type: "oauth", access: "old-access", refresh: "old-refresh", expires: 1 };
const fresh: OAuthCredential = {
	type: "oauth",
	access: "new-access",
	refresh: "new-refresh",
	expires: 4_102_444_800_000,
};

// #3543: separate auth.json clients must distinguish a completed refresh from a replacement.
test.each([undefined, "default"])(
	"file-backed refresh waiters adopt the completed exchange for %s",
	async (slotName) => {
		const directory = mkdtempSync(join(tmpdir(), "senpi-refresh-continuity-"));
		const started = deferred();
		const release = deferred();
		const waiting = deferred();
		try {
			const path = join(directory, "auth.json");
			const writer = AuthStorage.create(path);
			const reader = AuthStorage.create(path);
			await writer.modify("fixture", async () => ({ ...stale, accounts: [{ ...stale, name: "default" }] }));
			const lock = reader.withRefreshLock;
			if (!lock) throw new Error("File-backed store has no refresh lock");
			const observed: CredentialStore = {
				read: reader.read.bind(reader),
				list: reader.list.bind(reader),
				modify: reader.modify.bind(reader),
				delete: reader.delete.bind(reader),
				withRefreshLock: (providerId, slotName, fn, options) => {
					waiting.resolve();
					return lock(providerId, slotName, fn, options);
				},
			};
			let exchanges = 0;
			const oauth: OAuthAuth = {
				name: "fixture",
				login: async () => fresh,
				refresh: async () => {
					exchanges++;
					started.resolve();
					await release.promise;
					return fresh;
				},
				toAuth: async (credential) => ({ apiKey: credential.access }),
			};
			const request = (credentials: CredentialStore) =>
				refreshOAuthCredential({
					credentials,
					providerId: "fixture",
					oauth,
					stale,
					slotName,
					isStale: (credential) => credential.expires === 1,
					signal: AbortSignal.timeout(5_000),
					owning: true,
				});

			const first = request(writer);
			await started.promise;
			const second = request(observed);
			await waiting.promise;
			release.resolve();
			const results = await Promise.all([first, second]);

			expect(exchanges).toBe(1);
			expect(results.map((result) => (result?.type === "oauth" ? result.access : undefined))).toEqual([
				fresh.access,
				fresh.access,
			]);
			expect(await AuthStorage.create(path).read("fixture")).toMatchObject(fresh);
		} finally {
			release.resolve();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("file-backed refresh does not adopt a replacement account", async () => {
	const directory = mkdtempSync(join(tmpdir(), "senpi-refresh-replacement-"));
	const started = deferred();
	const release = deferred();
	try {
		const path = join(directory, "auth.json");
		const writer = AuthStorage.create(path);
		const replacer = AuthStorage.create(path);
		await writer.modify("fixture", async () => ({ ...stale, accounts: [{ ...stale, name: "default" }] }));
		const oauth: OAuthAuth = {
			name: "fixture",
			login: async () => fresh,
			refresh: async () => {
				started.resolve();
				await release.promise;
				return fresh;
			},
			toAuth: async (credential) => ({ apiKey: credential.access }),
		};
		const resolving = refreshOAuthCredential({
			credentials: writer,
			providerId: "fixture",
			oauth,
			stale,
			isStale: (credential) => credential.expires === 1,
			signal: AbortSignal.timeout(5_000),
			owning: true,
		});
		const rejected = expect(resolving).rejects.toMatchObject({ name: "OAuthRefreshIdentityError" });
		await started.promise;
		const replacement = { ...fresh, access: "replacement-access", refresh: "replacement-refresh" };
		await replacer.modify("fixture", async (current) =>
			current?.type === "oauth"
				? { ...current, ...replacement, accounts: [{ ...replacement, name: "default" }] }
				: undefined,
		);
		release.resolve();

		await rejected;
		expect(await AuthStorage.create(path).read("fixture")).toMatchObject(replacement);
	} finally {
		release.resolve();
		rmSync(directory, { recursive: true, force: true });
	}
});

const siwcStale: OAuthCredential = {
	type: "oauth",
	access: "siwc-old-access",
	refresh: "siwc-old-refresh",
	expires: 1,
	route: "siwc",
	issuer: "https://auth.openai.com",
	subject: "subject-1",
	clientId: "client-1",
};

/** A provider that names both credentials as one account, which a sign-in route alone must not be trusted to mean. */
function sameIdentityOauth(onRefresh: () => Promise<OAuthCredential>): OAuthAuth {
	return {
		name: "fixture",
		login: async () => fresh,
		refresh: async () => onRefresh(),
		toAuth: async (credential) => ({ apiKey: credential.access }),
		accountIdentity: () => "same-account",
	};
}

async function storedReplacement(
	replacement: OAuthCredential,
): Promise<{ path: string; read: () => Promise<unknown> }> {
	const directory = mkdtempSync(join(tmpdir(), "senpi-refresh-route-"));
	const path = join(directory, "auth.json");
	await AuthStorage.create(path).modify("fixture", async () => ({
		...replacement,
		accounts: [{ ...replacement, name: "default" }],
	}));
	return { path, read: async () => AuthStorage.create(path).read("fixture") };
}

test("a replacement on another sign-in route is rejected even when the token identity matches", async () => {
	const replacement: OAuthCredential = { ...fresh, access: "codex-access", refresh: "codex-refresh" };
	const store = await storedReplacement(replacement);
	let exchanges = 0;
	try {
		await expect(
			refreshOAuthCredential({
				credentials: AuthStorage.create(store.path),
				providerId: "fixture",
				oauth: sameIdentityOauth(async () => {
					exchanges++;
					return fresh;
				}),
				stale: siwcStale,
				isStale: (credential) => credential.expires === 1,
				signal: AbortSignal.timeout(5_000),
				owning: true,
			}),
		).rejects.toMatchObject({ name: "OAuthRefreshIdentityError" });
		expect(exchanges).toBe(0);
		expect(await store.read()).toMatchObject(replacement);
	} finally {
		rmSync(join(store.path, ".."), { recursive: true, force: true });
	}
});

test("a SIWC replacement issued to another client is rejected under the same token identity", async () => {
	const replacement: OAuthCredential = {
		...fresh,
		route: "siwc",
		issuer: siwcStale.issuer,
		subject: siwcStale.subject,
		clientId: "client-2",
		access: "siwc-other-client-access",
		refresh: "siwc-other-client-refresh",
	};
	const store = await storedReplacement(replacement);
	let exchanges = 0;
	try {
		await expect(
			refreshOAuthCredential({
				credentials: AuthStorage.create(store.path),
				providerId: "fixture",
				oauth: sameIdentityOauth(async () => {
					exchanges++;
					return fresh;
				}),
				stale: siwcStale,
				isStale: (credential) => credential.expires === 1,
				signal: AbortSignal.timeout(5_000),
				owning: true,
			}),
		).rejects.toMatchObject({ name: "OAuthRefreshIdentityError" });
		expect(exchanges).toBe(0);
	} finally {
		rmSync(join(store.path, ".."), { recursive: true, force: true });
	}
});

test("a SIWC replacement from the same registration is adopted without an exchange", async () => {
	const replacement: OAuthCredential = {
		...fresh,
		route: "siwc",
		issuer: siwcStale.issuer,
		subject: siwcStale.subject,
		clientId: siwcStale.clientId,
		access: "siwc-same-client-access",
		refresh: "siwc-same-client-refresh",
	};
	const store = await storedReplacement(replacement);
	let exchanges = 0;
	try {
		const result = await refreshOAuthCredential({
			credentials: AuthStorage.create(store.path),
			providerId: "fixture",
			oauth: sameIdentityOauth(async () => {
				exchanges++;
				return fresh;
			}),
			stale: siwcStale,
			isStale: (credential) => credential.expires === 1,
			signal: AbortSignal.timeout(5_000),
			owning: true,
		});
		expect(exchanges).toBe(0);
		expect(result?.type === "oauth" ? result.access : undefined).toBe(replacement.access);
	} finally {
		rmSync(join(store.path, ".."), { recursive: true, force: true });
	}
});
