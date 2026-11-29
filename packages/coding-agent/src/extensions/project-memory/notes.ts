import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { link, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type NoteKind = "decision" | "feature" | "open-question";

export interface NoteDraft {
	kind: NoteKind;
	title: string;
	body: string;
	links: string[];
	supersedes?: string;
}

export interface NoteSource {
	session: string;
	user: string;
	assistant: string;
}

export interface Note extends NoteDraft {
	id: string;
	source: NoteSource;
}

const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const SOURCE = /^[a-zA-Z0-9._-]{1,128}$/;
const MAX_FILE_BYTES = 8192;
const MAX_NOTES = 500;
const STOP_WORDS = new Set(
	"what which this that with from have about for the how can and then per con del della come che una uno delle degli perche when where aggiungi aggiungere add fix change please".split(
		" ",
	),
);

export async function readNotes(directory: string): Promise<Note[]> {
	let files: Dirent[];
	try {
		files = await readdir(directory, { withFileTypes: true });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
	const names = files.filter((file) => file.isFile() && file.name.endsWith(".md"));
	if (names.length > MAX_NOTES)
		throw new Error("Project memory has too many notes. Archive old notes before adding more.");
	const notes: Note[] = [];
	for (const file of names) {
		const id = file.name.slice(0, -3);
		if (!ID.test(id)) continue;
		try {
			const path = join(directory, file.name);
			const stat = await lstat(path);
			if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
			const note = parseNote(id, await readFile(path, "utf8"));
			if (note) notes.push(note);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		}
	}
	return notes;
}

export function searchNotes(notes: readonly Note[], query: string, limit = 4): Note[] {
	const words = terms(query);
	if (!words.size) return [];
	const superseded = new Set(notes.map((note) => note.supersedes));
	return notes
		.flatMap((note) => {
			if (superseded.has(note.id)) return [];
			const title = terms(note.title);
			const body = terms(note.body);
			let score = 0;
			for (const word of words) score += title.has(word) ? 3 : body.has(word) ? 1 : 0;
			return score > 0 ? [{ note, score }] : [];
		})
		.sort((a, b) => b.score - a.score || a.note.id.localeCompare(b.note.id))
		.slice(0, limit)
		.map(({ note }) => note);
}

export async function saveNotes(directory: string, drafts: NoteDraft[], source: NoteSource): Promise<void> {
	if (![source.session, source.user, source.assistant].every((value) => SOURCE.test(value))) return;
	const existing = await readNotes(directory);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	for (const draft of drafts.slice(0, Math.max(0, MAX_NOTES - existing.length))) {
		if (existing.some((note) => note.kind === draft.kind && note.title === draft.title && note.body === draft.body))
			continue;
		const hash = createHash("sha256")
			.update(`${source.session}\0${source.assistant}\0${draft.title}`)
			.digest("hex")
			.slice(0, 16);
		const slug = draft.title
			.toLowerCase()
			.normalize("NFKD")
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 48);
		const id = `${slug || draft.kind}-${hash}`;
		const text = `# ${draft.title}\n\nKind: ${draft.kind}\nSource: ${source.session}/${source.user}/${source.assistant}\nLinks: ${draft.links.map((link) => `[[${link}]]`).join(" ")}\nSupersedes: ${draft.supersedes ? `[[${draft.supersedes}]]` : ""}\n\n${draft.body}\n`;
		const temporary = join(directory, `${randomUUID()}.tmp`);
		try {
			await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
			// Preserve edits if two Pi sessions extract the same note or the source is replayed.
			await link(temporary, join(directory, `${id}.md`));
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
		} finally {
			await rm(temporary, { force: true });
		}
	}
}

/** A best-effort filter, not a guarantee that chat text contains no secrets. */
export function looksSensitive(text: string): boolean {
	return /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b[a-z][\w+.-]*:\/\/[^\s/@]+:[^\s/@]+@|\bBearer\s+\S+|\b(?:sk|gh[pousr]|github_pat|sb_secret)[_-][a-z0-9_-]{12,}|\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]+|\b(?:password|passwd|passphrase|secret|token|api[ _-]?key|database_url)\s*["']?\s*[:=]\s*\S+/i.test(
		text,
	);
}

export function isNoteKind(value: unknown): value is NoteKind {
	return value === "decision" || value === "feature" || value === "open-question";
}

function parseNote(id: string, text: string): Note | undefined {
	const match =
		/^# ([^\n]{1,100})\n\nKind: ([^\n]+)\nSource: ([^/\n]+)\/([^/\n]+)\/([^/\n]+)\nLinks: ([^\n]*)\nSupersedes: ([^\n]*)\n\n([\s\S]+)$/.exec(
			text.replaceAll("\r\n", "\n"),
		);
	if (!match || looksSensitive(text)) return undefined;
	const [, title, kind, session, user, assistant, linksText, supersedesText, body] = match;
	if (!isNoteKind(kind) || ![session, user, assistant].every((value) => SOURCE.test(value!))) return undefined;
	const links = Array.from(linksText!.matchAll(/\[\[([^\]]+)\]\]/g), (link) => link[1]!).filter((link) =>
		ID.test(link),
	);
	const supersedes = /^\[\[([a-z0-9-]+)\]\]$/.exec(supersedesText!)?.[1];
	return {
		id,
		title: title!,
		kind,
		body: body!.trim().slice(0, 1000),
		links,
		supersedes,
		source: { session: session!, user: user!, assistant: assistant! },
	};
}

function terms(text: string): Set<string> {
	return new Set(
		(
			text
				.normalize("NFKD")
				.replace(/\p{M}/gu, "")
				.toLowerCase()
				.match(/[\p{L}\p{N}]{3,}/gu) ?? []
		).filter((word) => !STOP_WORDS.has(word)),
	);
}
