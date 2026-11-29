import {
	Container,
	CURSOR_MARKER,
	type Focusable,
	Input,
	renderFakeCursor,
	replaceControlCharacters,
	Text,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "../../../core/extensions/types.ts";
import { GitVaultBackup, validateVaultRemote } from "../../../core/secrets-git.ts";
import {
	isVaultSecretName,
	readVaultFile,
	UnlockedVault,
	VaultError,
	withVaultLock,
} from "../../../core/secrets-vault.ts";
import { isSupabaseProjectRef, listSupabaseTables } from "../../../core/supabase-tables.ts";
import { copyToClipboard } from "../../../utils/clipboard.ts";
import { openBrowser } from "../../../utils/open-browser.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint } from "./keybinding-hints.ts";

type VaultUI = Pick<ExtensionUIContext, "select" | "confirm" | "input" | "custom" | "notify">;

const GIT_PROMPT = "Repository URL (use a dedicated private repository; do not embed credentials)";

export async function showSecretsPanel(directory: string, ui: VaultUI): Promise<void> {
	try {
		await withVaultLock(directory, async () => {
			const backup = new GitVaultBackup(directory);
			const vault = await openVault(directory, backup, ui);
			if (!vault) return;
			try {
				await manageVault(directory, vault, backup, ui);
			} finally {
				vault.close();
			}
		});
	} catch (error) {
		reportError(ui, error);
	}
}

export async function showSupabaseTables(directory: string, ref: string, ui: VaultUI): Promise<void> {
	try {
		if (!isSupabaseProjectRef(ref)) throw new VaultError("Usage: /supabase-tables <20-letter project reference>");
		await withVaultLock(directory, async () => {
			const backup = new GitVaultBackup(directory);
			const vault = await openVault(directory, backup, ui);
			if (!vault) return;
			try {
				await showTablesWithVault(directory, ref, vault, backup, ui);
			} finally {
				vault.close();
			}
		});
	} catch (error) {
		reportError(ui, error);
	}
}

async function showTablesWithVault(
	directory: string,
	ref: string,
	vault: UnlockedVault,
	backup: GitVaultBackup,
	ui: VaultUI,
): Promise<void> {
	const name = `supabase-postgres-${ref}`;
	const existing = vault.entries.find((entry) => entry.name === name);
	if (!existing) {
		const dashboard = `https://supabase.com/dashboard/project/${ref}`;
		const choice = await ui.select(`Postgres password required for ${name}\n${dashboard}`, [
			"Enter Postgres password",
			"Open Supabase dashboard, then enter password",
			"Cancel",
		]);
		if (!choice || choice === "Cancel") return;
		if (choice === "Open Supabase dashboard, then enter password") openBrowser(dashboard);
	}
	const password = existing?.value ?? (await promptSecret(ui, `Postgres password for ${name}`));
	if (!password) return;
	const tables = await showVaultProgress(ui, "Connecting to Supabase…", () =>
		listSupabaseTables(directory, ref, password),
	);
	if (!existing) {
		await vault.save(directory, [...vault.entries, { name, value: password }]);
		const remote = await backup.getRemote();
		if (remote) await syncVault(directory, vault, backup, remote, ui);
	}
	await ui.select(`Supabase tables (${ref})${tables.length > 100 ? " · first 100" : ""}`, [
		...(tables.length
			? tables.slice(0, 100).map(([schema, table]) => replaceControlCharacters(`${schema}.${table}`))
			: ["No tables found."]),
	]);
}

async function openVault(directory: string, backup: GitVaultBackup, ui: VaultUI): Promise<UnlockedVault | undefined> {
	const bytes = await readVaultFile(directory);
	if (bytes) {
		const passphrase = await promptSecret(ui, "Unlock vault");
		if (passphrase === undefined) return undefined;
		const vault = await UnlockedVault.unlock(passphrase, bytes);
		try {
			const remote = await backup.getRemote();
			if (remote) await syncVault(directory, vault, backup, remote, ui);
			return vault;
		} catch (error) {
			vault.close();
			throw error;
		}
	}

	const choice = await ui.select("Set up Pi’s encrypted vault", ["Local only", "Set up or restore from Git"]);
	if (!choice) return undefined;
	const url = choice === "Set up or restore from Git" ? await ui.input(GIT_PROMPT) : undefined;
	if (choice === "Set up or restore from Git" && !url) return undefined;
	const remote = url ? validateVaultRemote(url.trim()) : undefined;
	const snapshot = remote
		? await showVaultProgress(ui, "Checking encrypted Git backup…", () => backup.fetch(remote))
		: undefined;
	const passphrase = await promptSecret(
		ui,
		snapshot ? "Unlock the Git backup" : "Choose a vault passphrase (at least 16 characters; keep it outside Git)",
	);
	if (passphrase === undefined) return undefined;
	if (!snapshot) {
		const confirmation = await promptSecret(ui, "Repeat the vault passphrase");
		if (confirmation === undefined) return undefined;
		if (confirmation !== passphrase) throw new VaultError("Passphrases did not match. No vault was created.");
	}
	const vault = snapshot
		? await UnlockedVault.unlock(passphrase, snapshot.bytes)
		: await UnlockedVault.create(passphrase);
	try {
		if (snapshot) await vault.restore(directory, snapshot.bytes);
		else await vault.save(directory);
		if (remote) {
			try {
				await backup.configure(remote, snapshot, vault.encrypted);
				if (!snapshot) await syncVault(directory, vault, backup, remote, ui);
			} catch (error) {
				reportError(ui, error);
			}
		}
		return vault;
	} catch (error) {
		vault.close();
		throw error;
	}
}

async function manageVault(
	directory: string,
	vault: UnlockedVault,
	backup: GitVaultBackup,
	ui: VaultUI,
): Promise<void> {
	while (true) {
		const remote = await backup.getRemote();
		const choice = await ui.select("Secrets (locks when closed)", [
			"Add or replace a secret",
			...(vault.entries.length ? ["View, copy, or delete a secret"] : []),
			remote ? "Sync Git backup now" : "Enable Git backup",
			"Lock and close",
		]);
		try {
			switch (choice) {
				case "Add or replace a secret": {
					const name = (await ui.input("Secret name (for example, supabase-dev)"))?.trim();
					if (!name) break;
					if (!isVaultSecretName(name)) throw new VaultError("Invalid secret name.");
					const exists = vault.entries.some((entry) => entry.name === name);
					if (exists && !(await ui.confirm("Replace this secret?", name))) break;
					const value = await promptSecret(ui, `Enter secret for ${name}`);
					if (!value) break;
					await vault.save(directory, [...vault.entries.filter((entry) => entry.name !== name), { name, value }]);
					if (remote) await syncVault(directory, vault, backup, remote, ui);
					break;
				}
				case "View, copy, or delete a secret": {
					const name = await ui.select(
						"Select a secret",
						vault.entries.map((entry) => entry.name),
					);
					const entry = vault.entries.find((item) => item.name === name);
					if (!entry) break;
					const action = await ui.select(entry.name, [
						"Show in terminal",
						"Copy to clipboard",
						"Delete from vault",
					]);
					if (action === "Show in terminal") {
						if (process.env.PI_TUI_WRITE_LOG)
							throw new VaultError("Display disabled while terminal output is logged.");
						await ui.custom<void>(
							(_tui, _theme, keys, done) => ({
								render: (width) => [
									truncateToWidth(replaceControlCharacters(entry.value), width),
									truncateToWidth(keyHint("tui.select.cancel", "hide"), width),
								],
								invalidate() {},
								handleInput: (data) => {
									if (keys.matches(data, "tui.select.cancel")) done();
								},
							}),
							{ overlay: true, blocked: { kind: "auth", message: "Viewing private vault data" } },
						);
					} else if (action === "Copy to clipboard") {
						if (process.env.PI_TUI_WRITE_LOG)
							throw new VaultError("Copy disabled while terminal output is logged.");
						await copyToClipboard(entry.value);
						ui.notify("Secret copied. Clipboard history may retain it.", "info");
					} else if (action === "Delete from vault") {
						if (!(await ui.confirm("Delete this secret?", "This does not revoke it or erase older Git backups.")))
							break;
						await vault.save(
							directory,
							vault.entries.filter((item) => item !== entry),
						);
						if (remote) await syncVault(directory, vault, backup, remote, ui);
					}
					break;
				}
				case "Enable Git backup": {
					const url = (await ui.input(GIT_PROMPT))?.trim();
					if (!url) break;
					const target = validateVaultRemote(url);
					const snapshot = await showVaultProgress(ui, "Checking encrypted Git backup…", () =>
						backup.fetch(target),
					);
					await backup.configure(target, snapshot, vault.encrypted);
					await syncVault(directory, vault, backup, target, ui);
					break;
				}
				case "Sync Git backup now":
					if (remote) await syncVault(directory, vault, backup, remote, ui);
					break;
				default:
					return;
			}
		} catch (error) {
			reportError(ui, error);
		}
	}
}

async function syncVault(
	directory: string,
	vault: UnlockedVault,
	backup: GitVaultBackup,
	remote: string,
	ui: VaultUI,
): Promise<void> {
	try {
		await showVaultProgress(ui, "Checking encrypted Git backup…", () =>
			backup.sync(remote, vault.encrypted, (bytes) => vault.restore(directory, bytes)),
		);
		ui.notify("Encrypted vault synchronized.", "info");
	} catch (error) {
		ui.notify(
			"Git sync incomplete. The local vault is still available; use Sync Git backup now to retry.",
			"warning",
		);
		reportError(ui, error);
	}
}

async function showVaultProgress<T>(ui: VaultUI, message: string, operation: () => Promise<T>): Promise<T> {
	type Result = { kind: "success"; value: T } | { kind: "error"; error: unknown };
	const result = await ui.custom<Result>((_tui, theme, _keys, done) => {
		void operation().then(
			(value) => done({ kind: "success", value }),
			(error: unknown) => done({ kind: "error", error }),
		);
		return new Text(theme.fg("muted", message), 1, 0);
	});
	if (result.kind === "error") throw result.error;
	return result.value;
}

function reportError(ui: VaultUI, error: unknown): void {
	ui.notify(error instanceof VaultError ? error.message : "Vault operation failed.", "error");
}

function promptSecret(ui: VaultUI, title: string): Promise<string | undefined> {
	return ui.custom((_tui, theme, _keybindings, done) => new SecretPrompt(theme.fg("accent", title), done), {
		blocked: { kind: "auth", message: "Waiting for private vault input" },
	});
}

class SecretPrompt extends Container implements Focusable {
	focused = false;
	private readonly input = new Input();
	private readonly mask: Text;

	constructor(heading: string, done: (value: string | undefined) => void) {
		super();
		this.addChild(new DynamicBorder());
		this.addChild(new Text(heading, 1, 0));
		this.mask = new Text("", 1, 0);
		this.addChild(this.mask);
		this.addChild(
			new Text(`${keyHint("tui.input.submit", "submit")}  ${keyHint("tui.select.cancel", "cancel")}`, 1, 0),
		);
		this.addChild(new DynamicBorder());
		// The editor is never a child of the dialog, so its render method cannot expose the value.
		this.input.onSubmit = (value) => done(value);
		this.input.onEscape = () => done(undefined);
	}

	handleInput(data: string): void {
		this.input.handleInput(data);
	}

	override render(width: number): readonly string[] {
		const marker = this.focused ? CURSOR_MARKER : "";
		this.mask.setText(
			truncateToWidth(
				`${this.input.getValue() ? "••••••••" : ""}${marker}${renderFakeCursor(" ")}`,
				Math.max(0, width - 2),
			),
		);
		return super.render(width);
	}

	dispose(): void {
		this.input.setValue("");
	}
}
