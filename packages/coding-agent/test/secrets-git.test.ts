import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { GitVaultBackup, validateVaultRemote } from "../src/core/secrets-git.ts";
import { UnlockedVault, VAULT_FILE } from "../src/core/secrets-vault.ts";

let root: string;
const passphrase = "fake, long, test-only passphrase";

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-vault-git-test-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

test("pushes only the encrypted file and restores on another machine without overwriting divergent changes", async () => {
	const remote = join(root, "private.git");
	execFileSync("git", ["init", "--bare", "--template=", remote]);
	const left = join(root, "left");
	const right = join(root, "right");
	await Promise.all([mkdir(left), mkdir(right)]);
	const sender = new GitVaultBackup(left);
	const receiver = new GitVaultBackup(right);
	const original = await UnlockedVault.create(passphrase);
	const initial = await original.save(left, [{ name: "supabase-dev-test", value: "fake-db-password" }]);
	const missing = await sender.fetch(remote);
	expect(missing).toBeUndefined();
	await sender.configure(remote, missing, initial);

	// The first push can fail offline without damaging the local vault.
	const hidden = join(root, "offline.git");
	await rename(remote, hidden);
	await expect(sender.sync(remote, initial, async () => {})).rejects.toThrow("Git backup failed");
	expect(await readFile(join(left, VAULT_FILE))).toEqual(initial);
	await rename(hidden, remote);
	await sender.sync(remote, initial, async () => {});

	const git = (args: string[]) => execFileSync("git", [`--git-dir=${remote}`, ...args]);
	expect(git(["ls-tree", "--name-only", "pi-secrets"]).toString().trim()).toBe(VAULT_FILE);
	const blob = git(["show", `pi-secrets:${VAULT_FILE}`]);
	expect(blob).toEqual(initial);
	expect(blob.includes("fake-db-password")).toBe(false);
	expect(blob.includes("supabase-dev-test")).toBe(false);

	const snapshot = (await receiver.fetch(remote))!;
	const restored = await UnlockedVault.unlock(passphrase, snapshot.bytes);
	await restored.restore(right, snapshot.bytes);
	await receiver.configure(remote, snapshot, snapshot.bytes);
	expect(restored.entries).toEqual(original.entries);

	const next = await original.save(left, [{ name: "supabase-dev-test", value: "another-fake-password" }]);
	await sender.sync(remote, next, async () => {});
	await receiver.sync(remote, initial, (bytes) => restored.restore(right, bytes));
	expect(restored.entries).toEqual(original.entries);

	const divergent = await restored.save(right, []);
	const latest = await original.save(left, [{ name: "test", value: "third-fake-password" }]);
	await sender.sync(remote, latest, async () => {});
	await expect(receiver.sync(remote, divergent, (bytes) => restored.restore(right, bytes))).rejects.toThrow(
		"copies differ",
	);
	expect(git(["show", `pi-secrets:${VAULT_FILE}`])).toEqual(latest);
	expect(await readFile(join(right, VAULT_FILE))).toEqual(divergent);
	original.close();
	restored.close();
});

test("rejects URLs containing credentials and Git shell transports", () => {
	for (const url of [
		"https://user:password@example.test/vault.git",
		"https://token@example.test/vault.git",
		"https://example.test/vault.git?token=fake",
		"ext::helper",
	]) {
		expect(() => validateVaultRemote(url)).toThrow();
	}
	expect(validateVaultRemote("ssh://git@example.test/vault.git")).toBe("ssh://git@example.test/vault.git");
	expect(validateVaultRemote("git@github.com:example/vault.git")).toBe("git@github.com:example/vault.git");
});
