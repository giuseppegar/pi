import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { readVaultFile, UnlockedVault, VAULT_FILE, withVaultLock } from "../src/core/secrets-vault.ts";

let directory: string;
const passphrase = "fake, long, test-only passphrase";

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "pi-vault-test-"));
});

afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

test("encrypts names and values with a fresh nonce, and rejects wrong passwords and tampering", async () => {
	const entries = [{ name: "supabase-dev-test", value: "fake-password-only-for-tests" }];
	const vault = await UnlockedVault.create(passphrase);
	const initial = await vault.save(directory, entries);
	const bytes = await vault.save(directory);
	vault.close();
	expect(bytes.equals(initial)).toBe(false);
	for (const text of [passphrase, entries[0]!.name, entries[0]!.value]) {
		expect(bytes.includes(text)).toBe(false);
	}
	if (process.platform !== "win32") expect((await stat(join(directory, VAULT_FILE))).mode & 0o777).toBe(0o600);
	await expect(UnlockedVault.unlock("incorrect", bytes)).rejects.toThrow("Wrong passphrase or damaged vault");
	const corrupted = Buffer.from(bytes);
	corrupted[corrupted.length - 1] ^= 1;
	await expect(UnlockedVault.unlock(passphrase, corrupted)).rejects.toThrow("Wrong passphrase or damaged vault");
	const reopened = await UnlockedVault.unlock(passphrase, (await readVaultFile(directory))!);
	expect(reopened.entries).toEqual(entries);
	reopened.close();
});

test("serializes vault access across Pi sessions", async () => {
	await withVaultLock(directory, async () => {
		await expect(withVaultLock(directory, async () => {})).rejects.toThrow("Close /secrets in any other Pi session");
	});
	await expect(withVaultLock(directory, async () => "unlocked")).resolves.toBe("unlocked");
});
