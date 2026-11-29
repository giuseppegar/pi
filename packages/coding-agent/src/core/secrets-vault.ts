import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";

export const VAULT_FILE = "vault.enc";
export const MAX_VAULT_BYTES = 1024 * 1024;

const MAGIC = Buffer.from("pi-secrets-v1\0");
const SALT_SIZE = 16;
const IV_SIZE = 12;
const TAG_SIZE = 16;
const HEADER_SIZE = MAGIC.length + SALT_SIZE + IV_SIZE;

export interface SecretEntry {
	name: string;
	value: string;
}

export class VaultError extends Error {}

export function isVaultSecretName(name: string): boolean {
	return /^[\p{L}\p{N}_. -]{1,80}$/u.test(name) && name.trim() === name;
}

export async function withVaultLock<T>(directory: string, run: () => Promise<T>): Promise<T> {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const release = await lockfile.lock(directory).catch(() => {
		throw new VaultError("Could not lock the vault. Close /secrets in any other Pi session and retry.");
	});
	try {
		return await run();
	} finally {
		await release();
	}
}

export async function readVaultFile(directory: string): Promise<Buffer | undefined> {
	const bytes = await readIfExists(join(directory, VAULT_FILE));
	if (bytes) checkEnvelope(bytes);
	return bytes;
}

export async function readIfExists(file: string): Promise<Buffer | undefined> {
	try {
		return await readFile(file);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

export async function writePrivateFile(file: string, bytes: Buffer | string): Promise<void> {
	const temporary = `${file}.${randomBytes(12).toString("hex")}.tmp`;
	try {
		await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
		await rename(temporary, file);
	} finally {
		await rm(temporary, { force: true });
	}
}

export class UnlockedVault {
	private readonly salt: Buffer;
	private readonly key: Buffer;
	private secrets: SecretEntry[] = [];
	private snapshot: Buffer | undefined;

	private constructor(salt: Buffer, key: Buffer) {
		this.salt = salt;
		this.key = key;
	}

	static async create(passphrase: string): Promise<UnlockedVault> {
		if (passphrase.length < 16) throw new VaultError("Use a vault passphrase of at least 16 characters.");
		const salt = randomBytes(SALT_SIZE);
		return new UnlockedVault(salt, await deriveKey(passphrase, salt));
	}

	static async unlock(passphrase: string, bytes: Buffer): Promise<UnlockedVault> {
		checkEnvelope(bytes);
		const salt = Buffer.from(bytes.subarray(MAGIC.length, MAGIC.length + SALT_SIZE));
		const vault = new UnlockedVault(salt, await deriveKey(passphrase, salt));
		try {
			vault.secrets = vault.decrypt(bytes);
			vault.snapshot = bytes;
			return vault;
		} catch (error) {
			vault.close();
			throw error;
		}
	}

	get entries(): readonly SecretEntry[] {
		return this.secrets;
	}

	get encrypted(): Buffer {
		if (!this.snapshot) throw new VaultError("The vault has not been saved.");
		return this.snapshot;
	}

	async save(directory: string, entries: readonly SecretEntry[] = this.secrets): Promise<Buffer> {
		const bytes = this.encrypt(entries);
		await writePrivateFile(join(directory, VAULT_FILE), bytes);
		this.secrets = [...entries];
		this.snapshot = bytes;
		return bytes;
	}

	async restore(directory: string, bytes: Buffer): Promise<void> {
		const entries = this.decrypt(bytes);
		await writePrivateFile(join(directory, VAULT_FILE), bytes);
		this.secrets = entries;
		this.snapshot = bytes;
	}

	close(): void {
		this.key.fill(0);
		this.secrets = [];
		this.snapshot = undefined;
	}

	private decrypt(bytes: Buffer): SecretEntry[] {
		checkEnvelope(bytes);
		if (!this.salt.equals(bytes.subarray(MAGIC.length, MAGIC.length + SALT_SIZE))) {
			throw new VaultError("The backup belongs to a different vault.");
		}
		const header = bytes.subarray(0, HEADER_SIZE);
		const decipher = createDecipheriv("aes-256-gcm", this.key, header.subarray(MAGIC.length + SALT_SIZE));
		decipher.setAAD(header);
		decipher.setAuthTag(bytes.subarray(HEADER_SIZE, HEADER_SIZE + TAG_SIZE));
		let clear: Buffer | undefined;
		let tail: Buffer | undefined;
		let payload: Buffer | undefined;
		try {
			clear = decipher.update(bytes.subarray(HEADER_SIZE + TAG_SIZE));
			tail = decipher.final();
			payload = Buffer.concat([clear, tail]);
			const entries: unknown = JSON.parse(payload.toString("utf8"));
			if (Array.isArray(entries) && entries.every(isEntry)) return entries;
		} catch {
			// Do not surface decryption or JSON errors that might include payload fragments.
		} finally {
			clear?.fill(0);
			tail?.fill(0);
			payload?.fill(0);
		}
		throw new VaultError("Wrong passphrase or damaged vault. No data was changed.");
	}

	private encrypt(entries: readonly SecretEntry[]): Buffer {
		const iv = randomBytes(IV_SIZE);
		const header = Buffer.concat([MAGIC, this.salt, iv]);
		const clear = Buffer.from(JSON.stringify(entries));
		try {
			if (header.length + TAG_SIZE + clear.length > MAX_VAULT_BYTES) throw new VaultError("The vault is full.");
			const cipher = createCipheriv("aes-256-gcm", this.key, iv);
			cipher.setAAD(header);
			const encrypted = Buffer.concat([cipher.update(clear), cipher.final()]);
			return Buffer.concat([header, cipher.getAuthTag(), encrypted]);
		} finally {
			clear.fill(0);
		}
	}
}

function checkEnvelope(bytes: Buffer): void {
	if (
		bytes.length <= HEADER_SIZE + TAG_SIZE ||
		bytes.length > MAX_VAULT_BYTES ||
		!bytes.subarray(0, MAGIC.length).equals(MAGIC)
	) {
		throw new VaultError("Invalid or unsupported encrypted vault.");
	}
}

function isEntry(value: unknown): value is SecretEntry {
	return (
		value !== null &&
		typeof value === "object" &&
		"name" in value &&
		typeof value.name === "string" &&
		isVaultSecretName(value.name) &&
		"value" in value &&
		typeof value.value === "string"
	);
}

function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(passphrase, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 * 1024 }, (error, key) => {
			if (error) reject(error);
			else resolve(key);
		});
	});
}
