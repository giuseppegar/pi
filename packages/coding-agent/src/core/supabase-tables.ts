import { execFile } from "node:child_process";
import { VaultError } from "./secrets-vault.ts";

const LIST_TABLES = `SELECT COALESCE(json_agg(json_build_array(schemaname, tablename) ORDER BY schemaname, tablename), '[]')
FROM (SELECT schemaname, tablename FROM pg_catalog.pg_tables
      WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
      ORDER BY schemaname, tablename LIMIT 101) AS tables`;

export function isSupabaseProjectRef(ref: string): boolean {
	return /^[a-z]{20}$/.test(ref);
}

/** Connects directly to the approved Supabase project and runs one fixed read-only query. */
export async function listSupabaseTables(
	directory: string,
	ref: string,
	password: string,
): Promise<[string, string][]> {
	if (!isSupabaseProjectRef(ref)) throw new VaultError("Enter the 20-letter Supabase project reference.");
	if (password.includes("\0")) throw new VaultError("The Postgres password contains an unsupported character.");
	// Do not inherit a service file, hostname, TLS override, or other libpq configuration.
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)));
	env.PGPASSWORD = password;
	env.PGSSLMODE = "verify-full";
	env.PGSSLROOTCERT = "system";
	env.PGGSSENCMODE = "disable";
	env.PGCONNECT_TIMEOUT = "8";
	env.PGOPTIONS = "-c default_transaction_read_only=on -c statement_timeout=5000 -c search_path=pg_catalog";
	return await new Promise((resolve, reject) => {
		execFile(
			"psql",
			[
				"--no-psqlrc",
				"--no-password",
				"--host",
				`db.${ref}.supabase.co`,
				"--port",
				"5432",
				"--username",
				"postgres",
				"--dbname",
				"postgres",
				"--quiet",
				"--tuples-only",
				"--no-align",
				"--command",
				LIST_TABLES,
			],
			// Older libpq interprets `system` as a relative filename. Never resolve it in the project.
			{ cwd: directory, env, timeout: 15_000, maxBuffer: 128 * 1024, windowsHide: true },
			(error, stdout) => {
				if (error) {
					reject(
						new VaultError(
							error.code === "ENOENT"
								? "Install PostgreSQL client tools (psql 17 or later) to list Supabase tables."
								: "Could not list tables. Check the password, psql version, TLS trust, and direct database connectivity.",
						),
					);
					return;
				}
				try {
					const rows: unknown = JSON.parse(stdout);
					if (Array.isArray(rows) && rows.every(isTableName)) {
						resolve(rows);
						return;
					}
				} catch {
					// Never report raw subprocess output in a credential-bearing operation.
				}
				reject(new VaultError("Unexpected response from the database."));
			},
		);
	});
}

function isTableName(value: unknown): value is [string, string] {
	return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string";
}
