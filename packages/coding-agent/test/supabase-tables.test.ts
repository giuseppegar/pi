import { afterEach, expect, test, vi } from "vitest";
import { listSupabaseTables } from "../src/core/supabase-tables.ts";

const child = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", () => child);

const ref = "abcdefghijklmnopqrst";
const password = "test-only-postgres-password";
const directory = "/test/vault";

afterEach(() => {
	child.execFile.mockReset();
	vi.unstubAllEnvs();
});

test("uses the approved host and a fixed read-only query, with the password in the child environment only", async () => {
	vi.stubEnv("PGHOSTADDR", "wrong.invalid");
	vi.stubEnv("PGSERVICE", "wrong-service");
	vi.stubEnv("PGPASSWORD", "other-password");
	child.execFile.mockImplementation((_file, _args, _options, complete) => complete(null, '[["public","widgets"]]'));
	await expect(listSupabaseTables(directory, ref, password)).resolves.toEqual([["public", "widgets"]]);
	const [file, args, options] = child.execFile.mock.calls[0]!;
	expect(file).toBe("psql");
	expect(options.cwd).toBe(directory);
	expect(args).toEqual(expect.arrayContaining(["--no-psqlrc", "--no-password", `db.${ref}.supabase.co`]));
	expect(args.join(" ")).not.toContain(password);
	expect(args.at(-1)).toContain("FROM pg_catalog.pg_tables");
	expect(options.env).toMatchObject({ PGPASSWORD: password, PGSSLMODE: "verify-full", PGSSLROOTCERT: "system" });
	expect(options.env.PGOPTIONS).toContain("default_transaction_read_only=on");
	expect(options.env).not.toHaveProperty("PGHOSTADDR");
	expect(options.env).not.toHaveProperty("PGSERVICE");
	expect(process.env.PGPASSWORD).toBe("other-password");
});

test("rejects invalid project references before launching psql and hides raw errors", async () => {
	await expect(listSupabaseTables(directory, "wrong.invalid", password)).rejects.toThrow("project reference");
	expect(child.execFile).not.toHaveBeenCalled();
	child.execFile.mockImplementation((_file, _args, _options, complete) => complete(new Error(password), password));
	await expect(listSupabaseTables(directory, ref, password)).rejects.toThrow(/^Could not list tables\./);
	child.execFile.mockImplementation((_file, _args, _options, complete) => complete(null, password));
	await expect(listSupabaseTables(directory, ref, password)).rejects.toThrow(
		/^Unexpected response from the database\.$/,
	);
});
