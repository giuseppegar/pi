import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText, fauxAssistantMessage, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/compat";
import { expect, test } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createProjectMemoryExtension } from "../../src/extensions/project-memory/index.ts";
import { readNotes } from "../../src/extensions/project-memory/notes.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

const decision = "SQLite offline";
const body = "Use SQLite because exports must work without internet access.";
const user = "We decided to use SQLite for offline exports.";
const reply = "Confirmed: offline export functionality will use SQLite for local storage.";
const result = fauxAssistantMessage(reply);

// Exercise actual request assembly and the configured model registry, with no network calls.
test("uses memory by default, isolates project notes, and honors a persisted opt-out", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-project-memory-test-"));
	const harnesses: Harness[] = [];
	const notifications: string[] = [];
	async function start(cwd: string) {
		const harness = await createHarness({
			sessionManager: SessionManager.create(cwd, join(root, "sessions")),
			extensionFactories: [createProjectMemoryExtension(root)],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				confirm: async () => true,
				notify: (message) => notifications.push(message),
			}),
		});
		return harness;
	}

	try {
		const first = await start(root);
		let extractedInput = "";
		first.setResponses([
			result,
			(context) => {
				const input = context.messages.at(-1);
				if (input?.role === "user") extractedInput = contentText(input.content);
				return fauxAssistantMessage(JSON.stringify([{ kind: "decision", title: decision, body, links: [] }]));
			},
		]);
		await first.session.prompt(user);
		expect(first.getPendingResponseCount()).toBe(0);
		expect(extractedInput).toContain(user);
		const [project] = await readdir(join(root, "memory"));
		const [note] = await readNotes(join(root, "memory", project!));
		expect(note).toMatchObject({ title: decision, body, source: { session: first.sessionManager.getSessionId() } });
		expect(first.sessionManager.getEntry(note!.source.user)).toMatchObject({
			type: "message",
			message: { role: "user" },
		});

		const second = await start(root);
		let systemPrompt = "";
		second.setResponses([
			(context) => {
				systemPrompt = getCurrentSystemPrompt(context.messages);
				return fauxAssistantMessage("Yes, exports need to work while offline.");
			},
			fauxAssistantMessage("[]"),
		]);
		await second.session.prompt("Why choose SQLite for exports?");
		expect(systemPrompt).toContain("Historical project notes");
		expect(systemPrompt).toContain(body);

		const other = await start(join(root, "sessions"));
		other.setResponses([
			(context) => {
				systemPrompt = getCurrentSystemPrompt(context.messages);
				return result;
			},
			fauxAssistantMessage("[]"),
		]);
		await other.session.prompt("Why choose SQLite for exports?");
		expect(systemPrompt).not.toContain(body);

		second.setResponses([result]);
		await second.session.prompt("DATABASE_URL=postgres://user:fake-password@localhost/test");
		const notesDirectory = join(root, "memory", project!);
		expect(await readNotes(notesDirectory)).toHaveLength(1);

		second.setResponses([
			fauxAssistantMessage("Confirmed: project exports will use Postgres instead of SQLite."),
			fauxAssistantMessage(
				JSON.stringify([
					{
						kind: "decision",
						title: "Postgres exports",
						body: "Use Postgres for exports instead of SQLite.",
						links: [note!.id, "not-a-known-note"],
						supersedes: note!.id,
					},
				]),
			),
		]);
		await second.session.prompt("Decision: replace SQLite with Postgres for exports.");
		const notes = await readNotes(notesDirectory);
		expect(notes).toHaveLength(2);
		expect(notes.find((item) => item.kind === "decision" && item.id !== note!.id)).toMatchObject({
			links: [note!.id],
			supersedes: note!.id,
		});
		second.setResponses([
			(context) => {
				systemPrompt = getCurrentSystemPrompt(context.messages);
				return fauxAssistantMessage("I see.");
			},
		]);
		await second.session.prompt("SQLite or Postgres for exports?");
		expect(systemPrompt).toContain("Postgres exports");
		expect(systemPrompt).not.toContain(body);

		await second.session.prompt("/memory disable");
		const disabled = await start(root);
		const askAboutExports: FauxResponseFactory = (context) => {
			systemPrompt = getCurrentSystemPrompt(context.messages);
			return result;
		};
		const emptyExtraction = fauxAssistantMessage("[]");
		disabled.setResponses([askAboutExports, emptyExtraction]);
		await disabled.session.prompt("SQLite or Postgres for exports?");
		expect(systemPrompt).not.toContain("Historical project notes");
		expect(disabled.getPendingResponseCount()).toBe(1);
		expect(await readNotes(notesDirectory)).toHaveLength(2);

		await disabled.session.prompt("/memory enable");
		disabled.setResponses([askAboutExports, emptyExtraction]);
		await disabled.session.prompt("SQLite or Postgres for exports?");
		expect(systemPrompt).toContain("Postgres exports");
		expect(disabled.getPendingResponseCount()).toBe(0);
		expect(notifications).toEqual(["Project memory disabled. Existing notes were kept.", "Project memory enabled."]);
	} finally {
		for (const harness of harnesses) harness.cleanup();
		await rm(root, { recursive: true, force: true });
	}
});
