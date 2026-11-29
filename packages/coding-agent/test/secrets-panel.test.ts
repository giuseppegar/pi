import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessTerminal, setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { expect, test, vi } from "vitest";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { readVaultFile, UnlockedVault } from "../src/core/secrets-vault.ts";
import { showSecretsPanel, showSupabaseTables } from "../src/modes/interactive/components/secrets-panel.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

const passphrase = "fake, long, test-only passphrase";
const value = "test-only-supabase-password";
const ref = "abcdefghijklmnopqrst";
const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("../src/core/supabase-tables.ts", async (original) => ({
	...(await original<Record<string, unknown>>()),
	listSupabaseTables: connect,
}));

test("creates a local vault using masked prompts without routing the values through ordinary dialogs", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-vault-panel-test-"));
	try {
		const keys = new KeybindingsManager();
		setKeybindings(keys);
		initTheme("dark");
		const tui = new TuiMainScreen(new ProcessTerminal());
		const typed = [passphrase, passphrase, value];
		const choices = ["Local only", "Add or replace a secret", "Lock and close"];
		const privateFrames: string[] = [];
		const custom = customDialog(tui, keys, typed, privateFrames);
		const input = vi.fn(async () => "supabase-dev");
		const notify = vi.fn();
		await showSecretsPanel(directory, {
			select: async (_title, options) => {
				const choice = choices.shift();
				expect(options).toContain(choice);
				return choice;
			},
			confirm: async () => true,
			input,
			notify,
			custom,
		});

		expect(notify).not.toHaveBeenCalled();
		expect(input).toHaveBeenCalledExactlyOnceWith("Secret name (for example, supabase-dev)");
		expect(privateFrames).toHaveLength(3);
		for (const frame of privateFrames) {
			expect(frame).toContain("••••••••");
			expect(frame).not.toContain(passphrase);
			expect(frame).not.toContain(value);
		}
		const vault = await UnlockedVault.unlock(passphrase, (await readVaultFile(directory))!);
		expect(vault.entries).toEqual([{ name: "supabase-dev", value }]);
		vault.close();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("prompts for the Supabase password once, then reuses it after unlocking", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-supabase-panel-test-"));
	try {
		const keys = new KeybindingsManager();
		setKeybindings(keys);
		initTheme("dark");
		const tui = new TuiMainScreen(new ProcessTerminal());
		const typed = [passphrase, passphrase, value, passphrase];
		const frames: string[] = [];
		const select = vi
			.fn<ExtensionUIContext["select"]>()
			.mockResolvedValueOnce("Local only")
			.mockResolvedValueOnce("Enter Postgres password");
		const notify = vi.fn();
		connect.mockResolvedValue([["public", "widgets"]]);
		const ui = { select, notify, input: vi.fn(), confirm: vi.fn(), custom: customDialog(tui, keys, typed, frames) };
		await showSupabaseTables(directory, ref, ui);
		await showSupabaseTables(directory, ref, ui);
		expect(typed).toEqual([]);
		expect(notify).not.toHaveBeenCalled();
		expect(select).toHaveBeenCalledTimes(4);
		expect(select.mock.calls[1]?.[0]).toContain(`https://supabase.com/dashboard/project/${ref}`);
		expect(select.mock.calls[3]?.[1]).toEqual(["public.widgets"]);
		expect(connect.mock.calls).toEqual([
			[directory, ref, value],
			[directory, ref, value],
		]);
		expect(frames.join("\n")).not.toContain(value);
	} finally {
		connect.mockReset();
		await rm(directory, { recursive: true, force: true });
	}
});

function customDialog(
	tui: TuiMainScreen,
	keys: KeybindingsManager,
	typed: string[],
	frames: string[],
): ExtensionUIContext["custom"] {
	return async (factory) => {
		return new Promise((resolve, reject) => {
			void Promise.resolve(factory(tui, theme, keys, resolve))
				.then((component) => {
					if (!component.handleInput) return;
					const value = typed.shift();
					expect(value).toBeDefined();
					component.handleInput(`\x1b[200~${value}\x1b[201~`);
					frames.push(component.render(80).join("\n"));
					component.handleInput("\r");
					component.dispose?.();
				})
				.catch(reject);
		});
	};
}
