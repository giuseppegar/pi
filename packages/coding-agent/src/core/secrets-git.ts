import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { MAX_VAULT_BYTES, readIfExists, VAULT_FILE, VaultError, writePrivateFile } from "./secrets-vault.ts";

const BRANCH = "refs/heads/pi-secrets";
const TRACKED = "refs/pi-secrets/synced";
const CONFLICT = "Git vault copies differ. Local data was kept; Pi never force-pushes or merges vaults.";

export interface GitVaultSnapshot {
	commit: string;
	bytes: Buffer;
}

export function validateVaultRemote(value: string): string {
	if (!/[\x00-\x1f\x7f]/.test(value) && isAbsolute(value)) return value;
	if (!/[\x00-\x20\x7f]/.test(value)) {
		if (/^[\w][\w.-]*@[\w][\w.-]*:[\w./-]+$/.test(value)) return value;
		const url = URL.parse(value);
		if (url?.hostname && !url.password && !url.search && !url.hash) {
			if (url.protocol === "ssh:" || (url.protocol === "https:" && !url.username)) return value;
		}
	}
	throw new VaultError(
		"Use an HTTPS URL without credentials, an SSH repository address, or an absolute local repository path.",
	);
}

/** Uses a dedicated bare repository so only the encrypted blob can enter the backup commit. */
export class GitVaultBackup {
	private readonly directory: string;
	private readonly configFile: string;

	constructor(directory: string) {
		this.directory = directory;
		this.configFile = join(directory, "git-remote");
	}

	async getRemote(): Promise<string | undefined> {
		const config = await readIfExists(this.configFile);
		return config ? validateVaultRemote(config.toString("utf8")) : undefined;
	}

	async fetch(remote: string): Promise<GitVaultSnapshot | undefined> {
		await this.git(["init", "--bare", "--template="]);
		const found = await this.git(["ls-remote", "--exit-code", "--refs", "--", remote, BRANCH], undefined, 2);
		if (!found) return undefined;
		await this.git(["fetch", "--no-tags", "--no-recurse-submodules", "--", remote, BRANCH]);
		const commit = (await this.git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).toString().trim();
		return { commit, bytes: await this.git(["cat-file", "blob", `${commit}:${VAULT_FILE}`]) };
	}

	async configure(remote: string, snapshot: GitVaultSnapshot | undefined, local: Buffer): Promise<void> {
		if (snapshot) {
			if (!snapshot.bytes.equals(local)) throw new VaultError(CONFLICT);
			await this.git(["update-ref", TRACKED, snapshot.commit]);
		} else {
			await this.git(["update-ref", "-d", TRACKED]);
		}
		await writePrivateFile(this.configFile, remote);
	}

	async sync(remote: string, local: Buffer, restore: (bytes: Buffer) => Promise<void>): Promise<void> {
		const snapshot = await this.fetch(remote);
		const tracked = await this.git(["show-ref", "--hash", "--verify", TRACKED], undefined, 128);
		const base = tracked?.toString().trim();
		if (snapshot?.bytes.equals(local)) {
			await this.git(["update-ref", TRACKED, snapshot.commit]);
			return;
		}
		if (snapshot?.commit !== base) {
			if (snapshot && base) {
				const common = await this.git(["merge-base", base, snapshot.commit], undefined, 1);
				const previous = await this.git(["cat-file", "blob", `${base}:${VAULT_FILE}`]);
				if (common?.toString().trim() === base && previous.equals(local)) {
					await restore(snapshot.bytes);
					await this.git(["update-ref", TRACKED, snapshot.commit]);
					return;
				}
			}
			throw new VaultError(CONFLICT);
		}
		const blob = (await this.git(["hash-object", "-w", "--stdin"], local)).toString().trim();
		const tree = (await this.git(["mktree"], `100644 blob ${blob}\t${VAULT_FILE}\n`)).toString().trim();
		const commit = (
			await this.git(["commit-tree", tree, ...(base ? ["-p", base] : []), "-m", "Update encrypted Pi vault"])
		)
			.toString()
			.trim();
		await this.git(["push", "--", remote, `${commit}:${BRANCH}`]);
		await this.git(["update-ref", TRACKED, commit]);
	}

	private git(args: string[], input?: Buffer | string): Promise<Buffer>;
	private git(args: string[], input: undefined, absentCode: number): Promise<Buffer | undefined>;
	private git(args: string[], input?: Buffer | string, absentCode?: number): Promise<Buffer | undefined> {
		const env = Object.fromEntries(
			Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
		);
		env.GIT_TERMINAL_PROMPT = "0";
		env.GIT_ALLOW_PROTOCOL = "https:ssh:file";
		return new Promise((resolve, reject) => {
			const child = execFile(
				"git",
				[
					`--git-dir=${join(this.directory, "backup.git")}`,
					"-c",
					`core.hooksPath=${join(this.directory, "no-hooks")}`,
					"-c",
					"core.sshCommand=ssh -o BatchMode=yes",
					"-c",
					"credential.interactive=false",
					"-c",
					"commit.gpgSign=false",
					"-c",
					"user.name=Pi",
					"-c",
					"user.email=pi-secrets@localhost",
					...args,
				],
				{ cwd: this.directory, env, timeout: 30_000, maxBuffer: MAX_VAULT_BYTES + 4096, encoding: "buffer" },
				(error, stdout) => {
					if (!error) resolve(stdout);
					else if (absentCode !== undefined && error.code === absentCode) resolve(undefined);
					else
						reject(
							new VaultError(
								"Git backup failed. Check the repository, Git authentication, and network, then retry.",
							),
						);
				},
			);
			// Git can stop before consuming stdin (e.g. after a timeout).
			child.stdin?.on("error", () => {});
			child.stdin?.end(input);
		});
	}
}
