/**
 * OWNER: notesoup (adopted).
 * STATUS: tracked acceptance spec for the real-file notes store and its five tools.
 * CLAIM: notes live as markdown files under $NOTESOUP_HOME with harness-owned frontmatter;
 *   the five tools (notes_write/update/read/list/search) are the only note surface, and the
 *   boot index reads the physical store across scopes.
 * HERMETIC: every test points NOTESOUP_HOME at its own temp root; no real ~/.agents is touched.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { parseNote } from "../src/notes/frontmatter.js";
import { createNotesStore, projectKey } from "../src/notes/index.js";
import { globToRegExp } from "../src/notes/address.js";
import type { Scope } from "../src/notes/index.js";
import { listNotes, physicalPath, scopeDir } from "./helpers/notes.js";
import { notesList, type NotesReadData } from "../src/tools/notes.js";
import { notesIdentityFromPi } from "../plugins/pi/notes/adapter.js";
import { notesToolContext } from "../src/tools/notes-context.js";
import { call, context, explicitBoot, makeExtension, manager, resultData, resultError, resultRead, resultText, resultTextError } from "./helpers/extension.js";
import { installExtensionTestHooks } from "./helpers/extension-test-environment.js";

const testEnvironment = installExtensionTestHooks("notesoup-notes");

function freshRoot(): string {
	return testEnvironment.newNotesRoot();
}

function assertReceiptIdentity(value: { address: string; project_key?: string }, address: string, scope: Scope, ctx: ReturnType<typeof context>): void {
	assert.equal(value.address, address);
	assert.equal(value.project_key, scope === "project" ? projectKey(ctx.cwd, process.env.NOTESOUP_HOME!) : undefined);
}

test("tools register their namespaces and sequential note mutations", () => {
	const captured = makeExtension(manager());
	assert.equal(captured.tools.get("notes_write")?.executionMode, "sequential");
	assert.equal(captured.tools.get("notes_update")?.executionMode, "sequential");
	assert.equal(captured.tools.get("notes_read")?.executionMode, undefined);
	for (const name of ["notes_write", "notes_update", "notes_read", "notes_list"]) {
		assert.equal(captured.tools.get(name)?.namespace?.name, "notes", `${name} is in notes`);
	}
	for (const name of ["history_sessions", "history_list", "history_read", "history_search"]) {
		assert.equal(captured.tools.get(name)?.namespace?.name, "history", `${name} is in history`);
	}
});

test("only notes_read declares a result schema and emits a structured payload", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	await call(captured, "notes_write", { address: "schema.md", content: "needle body" }, ctx);
	const delivered: Array<[string, Awaited<ReturnType<typeof call>>]> = [
		["notes_write", await call(captured, "notes_write", { address: "schema.md", content: "needle body again" }, ctx)],
		["notes_update", await call(captured, "notes_update", { address: "schema.md", edits: [{ oldText: "again", newText: "once" }] }, ctx)],
		["notes_read", await call(captured, "notes_read", { address: "schema.md" }, ctx)],
		["notes_list", await call(captured, "notes_list", {}, ctx)],
		["notes_list", await call(captured, "notes_list", { query: "needle" }, ctx)],
		["notes_read", await call(captured, "notes_read", { address: "absent.md" }, ctx)],
	];
	for (const [name, result] of delivered) {
		const schema = captured.tools.get(name)!.outputSchema as TSchema | undefined;
		if (name === "notes_read") {
			assert.ok(schema, "notes_read registers an outputSchema");
			assert.equal(Check(schema, result.structuredContent), true);
		} else {
			assert.equal(schema, undefined, `${name} has no outputSchema`);
			resultText(result);
			if (name === "notes_write" || name === "notes_update") {
				const receipt = (result.details as { receipt?: unknown }).receipt;
				assert.ok(receipt && typeof receipt === "object" && "address" in receipt);
				assert.equal(receipt.address, "schema.md");
			}
		}
	}
});

test("note schemas accept their operations, reject unknown fields, and expose crumpled listing", () => {
	const captured = makeExtension(manager());
	for (const [name, params] of [
		["notes_write", { address: "a.md", content: "x" }],
		["notes_update", { address: "a.md", crumpled: true }],
		["notes_read", { address: "a.md" }],
		["notes_list", { crumpled: true }],
		["notes_list", { query: "x", crumpled: true }],
	] as const) {
		const schema = captured.tools.get(name)!.parameters as TSchema;
		assert.equal(Check(schema, params), true, name);
		assert.equal(Check(schema, { ...params, unsupported: true }), false, `${name} refuses unknown fields`);
	}
	assert.equal(Check(captured.tools.get("notes_write")!.parameters, { address: "a.md", content: "x", crumpled: true }), false, "restoration belongs to notes_update");
});

test("Pi resolves a per-call relative cwd against the session cwd", async () => {
	freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const base = join(testEnvironment.cwd, "base");
	const other = join(testEnvironment.cwd, "other");
	mkdirSync(base);
	mkdirSync(other);
	const ctx = context(session, undefined, undefined, true, base);
	const result = resultText(await call(captured, "notes_write", { address: "@project/selected", content: "other project", cwd: "../other" }, ctx));
	assert.ok(result.includes(`project ${projectKey(other, process.env.NOTESOUP_HOME!)}`));
	const read = resultData<NotesReadData>(await call(captured, "notes_read", { address: "@project/selected", cwd: other }, ctx));
	assert.equal(read.text, "other project");
	const missing = resultError(await call(captured, "notes_read", { address: "@project/selected" }, ctx));
	assert.equal(missing.code, "not_found", "the override does not retarget later calls");
});

test("write lands a real markdown file with harness frontmatter and a pure body", async () => {
	const root = freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	const sessionId = session.getSessionId();

	const result = resultText(await call(captured, "notes_write", { address: "a/b.md", content: "hello" }, ctx));
	const file = physicalPath("session", "a/b.md", ctx);
	assert.equal(file, join(root, "pi", "session", sessionId, "a", "b.md"));
	assert.ok(existsSync(file), "the note is a real file under the session scope dir");
	const raw = readFileSync(file, "utf8");
	assert.match(raw, /^---\n/, "the file opens with frontmatter");
	assert.match(raw, /\n---\n\nhello$/, "frontmatter is followed by a blank line and the exact body");
	assert.match(raw, /^origin: self$/m, "frontmatter carries origin=self");
	assert.equal(/^accessCount:/m.test(raw), false, "new notes carry no dead accessCount");
	assert.equal(/^lastAccessed:/m.test(raw), false, "new notes carry no dead lastAccessed");
	assert.equal(/^scope:/m.test(raw), false, "scope is derived from the file notebook, never persisted");
	assert.equal(/^crumpledAt:/m.test(raw), false, "a fresh note is uncrumpled");
	for (const key of ["createdAt", "updatedAt"]) {
		assert.match(raw, new RegExp(`^${key}: \\d{4}-\\d{2}-\\d{2}T`, "m"), `frontmatter renders ${key} via localIso`);
	}
	assert.equal(parseNote(raw).meta.project, projectKey(ctx.cwd, root), "a newly-created session note records its existing project key");
	assert.equal(result, "created a/b.md", "path-default policy adds no receipt noise");
	assert.equal(existsSync(join(scopeDir("session", ctx), ".session.json")), false, "ownership is stored in note frontmatter, not a sidecar");

	// A leading YAML block in user content is stripped from the body.
	await call(captured, "notes_write", { address: "stripped.md", content: "---\nscope: human\nnonsense: true\n---\nreal body" }, ctx);
	const stripped = readFileSync(physicalPath("session", "stripped.md", ctx), "utf8");
	assert.match(stripped, /\n---\n\nreal body$/, "the injected block is not part of the body");
	assert.equal(stripped.includes("nonsense"), false, "the injected block never reaches the file");
});

test("session-note project ownership is per note, persistent across sessions, and not reassigned by cwd", async () => {
	freshRoot();
	const cwdA = join(testEnvironment.cwd, "project-a");
	const cwdB = join(testEnvironment.cwd, "project-b");
	mkdirSync(cwdA, { recursive: true });
	mkdirSync(cwdB, { recursive: true });
	const projectA = projectKey(cwdA, process.env.NOTESOUP_HOME!);
	const projectB = projectKey(cwdB, process.env.NOTESOUP_HOME!);
	assert.notEqual(projectA, projectB);

	const firstSession = manager();
	const firstCaptured = makeExtension(firstSession);
	const firstCtx = context(firstSession, undefined, undefined, true, cwdA);
	await call(firstCaptured, "notes_write", { address: "first.md", content: "first project session" }, firstCtx);
	const firstFile = physicalPath("session", "first.md", firstCtx);
	assert.equal(parseNote(readFileSync(firstFile, "utf8")).meta.project, projectA);

	const secondSession = manager();
	const secondCaptured = makeExtension(secondSession);
	const secondCtx = context(secondSession, undefined, undefined, true, cwdA);
	await call(secondCaptured, "notes_write", { address: "second.md", content: "same project, another session" }, secondCtx);
	const secondFile = physicalPath("session", "second.md", secondCtx);
	assert.equal(parseNote(readFileSync(secondFile, "utf8")).meta.project, projectA, "another session in the same project carries the matching key");

	const thirdSession = manager();
	const thirdCaptured = makeExtension(thirdSession);
	const thirdCtx = context(thirdSession, undefined, undefined, true, cwdB);
	await call(thirdCaptured, "notes_write", { address: "third.md", content: "different project" }, thirdCtx);
	const thirdFile = physicalPath("session", "third.md", thirdCtx);
	assert.equal(parseNote(readFileSync(thirdFile, "utf8")).meta.project, projectB);
	const projectASessions = [firstFile, secondFile, thirdFile].filter((file) => parseNote(readFileSync(file, "utf8")).meta.project === projectA);
	assert.deepEqual(projectASessions.sort(), [firstFile, secondFile].sort(), "exact frontmatter project matching recognizes only sessions from the same project");

	const movedContext = context(firstSession, undefined, undefined, true, cwdB);
	await call(firstCaptured, "notes_write", { address: "first.md", content: "overwritten from another cwd" }, movedContext);
	assert.equal(parseNote(readFileSync(firstFile, "utf8")).meta.project, projectA, "overwriting an existing note does not silently reassign it");
	await call(firstCaptured, "notes_update", { address: "first.md", edits: [{ oldText: "overwritten", newText: "edited" }] }, movedContext);
	assert.equal(parseNote(readFileSync(firstFile, "utf8")).meta.project, projectA, "editing an existing note preserves its original project key");
	await call(firstCaptured, "notes_read", { address: "first.md" }, movedContext);
	assert.equal(parseNote(readFileSync(firstFile, "utf8")).meta.project, projectA, "reading preserves existing project ownership");

	await call(firstCaptured, "notes_write", { address: "new-from-project-b.md", content: "new note" }, movedContext);
	assert.equal(parseNote(readFileSync(physicalPath("session", "new-from-project-b.md", movedContext), "utf8")).meta.project, projectB, "only a newly-created session note uses the current project key");
	await call(firstCaptured, "notes_write", { address: "@project/project-note.md", content: "project notebook note" }, movedContext);
	assert.equal(parseNote(readFileSync(physicalPath("project", "project-note.md", movedContext), "utf8")).meta.project, undefined, "project-notebook notes do not receive session ownership metadata");
	assert.equal((await listNotes(movedContext)).filter(row => row.scope === "session").length, 2, "project ownership remains frontmatter, not a separate note");
});

test("linked git worktrees share the main checkout's project key", () => {
	freshRoot();
	// The fixture root is used as spelled: a symlinked temp root must still hash to one key.
	const root = testEnvironment.cwd;
	const main = join(root, "repo");
	mkdirSync(main, { recursive: true });
	const git = (args: string[]): void => {
		execFileSync("git", ["-c", "user.email=test@test", "-c", "user.name=test", ...args], { cwd: main, stdio: "ignore" });
	};
	git(["init", "-q"]);
	git(["commit", "-q", "--allow-empty", "-m", "init"]);
	const worktree = join(root, "wt");
	git(["worktree", "add", "-q", "--detach", worktree]);
	assert.equal(projectKey(worktree, process.env.NOTESOUP_HOME!), projectKey(main, process.env.NOTESOUP_HOME!), "a linked worktree resolves to the main checkout's key");
	assert.equal(projectKey(join(worktree, "gone", "deeper"), process.env.NOTESOUP_HOME!), projectKey(main, process.env.NOTESOUP_HOME!), "a nonexistent subdirectory still resolves through its worktree");
	assert.equal(scopeDir("project", context(manager(), undefined, undefined, true, worktree)), scopeDir("project", context(manager(), undefined, undefined, true, main)), "@project uses the same physical notebook from both checkouts");
});

test("unrecognized metadata remains ordinary frontmatter; invalid project ownership stays unknown", async () => {
	freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	const legacyFile = physicalPath("session", "legacy.md", ctx);
	mkdirSync(scopeDir("session", ctx), { recursive: true });
	writeFileSync(legacyFile, `---
origin: self
created_at: 2026-01-01T00:00:00.000+00:00
updated_at: 2026-01-01T00:00:00.000+00:00
last_accessed: 2026-01-01T00:00:00.000+00:00
access_count: 0
source_window: old-window
recurrence_count: 2
recurrence_windows: old-window
---

legacy body`);
	const parsed = parseNote(readFileSync(legacyFile, "utf8"), Date.parse("2026-02-01T00:00:00Z"));
	assert.equal(parsed.meta.createdAt, Date.parse("2026-02-01T00:00:00Z"), "missing canonical timestamp takes the normal default");
	assert.equal(parsed.meta.created_at, "2026-01-01T00:00:00.000+00:00", "unrecognized fields remain ordinary extras");
	assert.equal((await listNotes(ctx))[0]?.address, "legacy.md");
	const legacyRead = await call(captured, "notes_read", { address: "legacy.md" }, ctx);
	assert.match(resultRead(legacyRead).content, /legacy body$/);
	assert.equal(resultData<NotesReadData>(legacyRead).metadata.extra.last_accessed, parsed.meta.last_accessed, "a literal legacy last_accessed remains ordinary extra frontmatter");
	await call(captured, "notes_update", { address: "legacy.md", edits: [{ oldText: "legacy body", newText: "edited body" }] }, ctx);
	await call(captured, "notes_write", { address: "legacy.md", content: "overwritten body" }, ctx);
	const rewritten = parseNote(readFileSync(legacyFile, "utf8"));
	assert.equal(rewritten.body, "overwritten body");
	for (const key of ["created_at", "updated_at", "last_accessed", "access_count", "source_window", "recurrence_count", "recurrence_windows"]) {
		assert.deepEqual(rewritten.meta[key], parsed.meta[key], `${key} is preserved as unrecognized frontmatter, not migrated`);
	}

	const invalidFile = physicalPath("session", "invalid.md", ctx);
	writeFileSync(invalidFile, `---
origin: self
createdAt: 2026-01-01T00:00:00.000+00:00
updatedAt: 2026-01-01T00:00:00.000+00:00
lastAccessed: 2026-01-01T00:00:00.000+00:00
accessCount: 0
project: 17
---

invalid owner`);
	assert.equal(parseNote(readFileSync(invalidFile, "utf8")).meta.project, 17);
	assert.notEqual(parseNote(readFileSync(invalidFile, "utf8")).meta.project, projectKey(ctx.cwd, process.env.NOTESOUP_HOME!), "invalid ownership does not match the current project key");
	await call(captured, "notes_write", { address: "invalid.md", content: "still invalid" }, ctx);
	assert.equal(parseNote(readFileSync(invalidFile, "utf8")).meta.project, 17, "an invalid value remains unknown and is not replaced with cwd-derived ownership");
	assert.equal(existsSync(join(scopeDir("session", ctx), ".session.json")), false, "new notes use no ownership sidecar");
});

test("edit is body-scoped with named failures and a replace_all escape hatch", async () => {
	freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);

	await call(captured, "notes_write", { address: "edit.md", content: "alpha\nbeta\nbeta\ngamma" }, ctx);
	const ambiguous = resultTextError(await call(captured, "notes_update", { address: "edit.md", edits: [{ oldText: "beta", newText: "B" }] }, ctx));
	assert.match(ambiguous.message, /2 times/);
	assert.equal(ambiguous.code, "ambiguous_edit");
	assert.match(ambiguous.message, /edits\[0\]\.oldText appears 2 times \(lines 2, 3\)/, "the message names the failing edit index and every match line");

	const missing = resultTextError(await call(captured, "notes_update", { address: "edit.md", edits: [{ oldText: "absent", newText: "x" }] }, ctx));
	assert.equal(missing.code, "no_match");
	assert.match(missing.message, /edits\[0\]/, "a zero-match anchor names the failing edit index");

	const all = resultText(await call(captured, "notes_update", { address: "edit.md", edits: [{ oldText: "beta", newText: "B" }], replace_all: true }, ctx));
	assert.equal(all, "updated edit.md");
	assert.equal(resultRead(await call(captured, "notes_read", { address: "edit.md" }, ctx)).content, "alpha\nB\nB\ngamma", "replace_all replaces every occurrence");

	// An anchor that occurs only in frontmatter is not matched: edits are body-only.
	const frontmatterOnly = resultTextError(await call(captured, "notes_update", { address: "edit.md", edits: [{ oldText: "origin", newText: "x" }] }, ctx));
	assert.match(frontmatterOnly.message, /edits\[0\]/, "a frontmatter-only anchor is not a body match");
});

test("per-edit replace_all overrides the call default in one atomic batch", async () => {
	freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);

	await call(captured, "notes_write", { address: "mixed.md", content: "alpha\nbeta\nbeta\ngamma\ndelta" }, ctx);
	const mixed = resultText(await call(captured, "notes_update", { address: "mixed.md", edits: [{ oldText: "alpha", newText: "A" }, { oldText: "beta", newText: "B", replace_all: true }] }, ctx));
	assert.equal(mixed, "updated mixed.md");
	assert.equal(resultRead(await call(captured, "notes_read", { address: "mixed.md" }, ctx)).content, "A\nB\nB\ngamma\ndelta", "a unique edit and a per-edit replace_all edit run in the same call");

	const file = physicalPath("session", "mixed.md", ctx);
	const before = readFileSync(file, "utf8");
	const override = resultTextError(await call(captured, "notes_update", { address: "mixed.md", replace_all: true, edits: [{ oldText: "delta", newText: "D" }, { oldText: "B", newText: "Z", replace_all: false }] }, ctx));
	assert.equal(override.code, "ambiguous_edit", "edits[].replace_all: false overrides a true call default");
	assert.match(override.message, /edits\[1\]/, "the refusing edit is the one that opted out");
	assert.equal(readFileSync(file, "utf8"), before, "the refused batch saves nothing, not even the earlier edit");

	const zero = resultTextError(await call(captured, "notes_update", { address: "mixed.md", edits: [{ oldText: "zzz", newText: "y", replace_all: true }] }, ctx));
	assert.equal(zero.code, "no_match", "a per-edit replace_all with zero matches still refuses as no_match");
	assert.equal(resultRead(await call(captured, "notes_read", { address: "mixed.md" }, ctx)).content, "A\nB\nB\ngamma\ndelta", "a zero-match per-edit replace_all leaves the note untouched");

	// The store validates the field itself, so a non-boolean cannot slip through a direct caller.
	const store = createNotesStore(notesIdentityFromPi(ctx));
	await assert.rejects(
		() => store.update("mixed.md", [{ oldText: "A", newText: "x", replaceAll: "yes" as unknown as boolean }]),
		(error: { code?: string; message?: string }) => error.code === "invalid_edit" && /edits\[0\]\.replaceAll must be a boolean/.test(error.message ?? ""),
	);
});

test("nothing-to-do, not-found, atomic batches, and replace_all zero-match are named", async () => {
	freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);

	const nameOnly = resultTextError(await call(captured, "notes_update", { address: "edit.md" }, ctx));
	assert.equal(nameOnly.code, "nothing_to_do", "neither edits nor setters is a named error");

	await call(captured, "notes_write", { address: "edit.md", content: "alpha\nbeta" }, ctx);
	const empty = resultTextError(await call(captured, "notes_update", { address: "edit.md", edits: [] }, ctx));
	assert.equal(empty.code, "nothing_to_do", "an empty edits list with no setters is also nothing to do");

	const editMissing = resultTextError(await call(captured, "notes_update", { address: "missing.md", crumpled: true }, ctx));
	assert.equal(editMissing.code, "not_found");
	const readMissing = resultError(await call(captured, "notes_read", { address: "missing.md" }, ctx));
	assert.equal(readMissing.code, "not_found");
	assert.equal(readMissing.code, "not_found");
	assert.deepEqual(Object.keys(readMissing).sort(), ["code", "message"], "a plain refusal carries only a code and message");

	const file = physicalPath("session", "edit.md", ctx);
	const before = readFileSync(file, "utf8");
	const failed = resultTextError(await call(captured, "notes_update", { address: "edit.md", edits: [{ oldText: "alpha", newText: "A" }, { oldText: "absent", newText: "x" }] }, ctx));
	assert.match(failed.message, /edits\[1\]/, "the failing edit is named");
	assert.equal(readFileSync(file, "utf8"), before, "a failing batch leaves the file byte-identical, frontmatter included");

	const applied = resultText(await call(captured, "notes_update", { address: "edit.md", edits: [{ oldText: "alpha", newText: "A" }, { oldText: "beta", newText: "B" }] }, ctx));
	assert.equal(applied, "updated edit.md");
	assert.equal(resultRead(await call(captured, "notes_read", { address: "edit.md" }, ctx)).content, "A\nB");

	const zero = resultTextError(await call(captured, "notes_update", { address: "edit.md", edits: [{ oldText: "zzz", newText: "y" }], replace_all: true }, ctx));
	assert.match(zero.message, /edits\[0\]/, "replace_all with zero matches is the same zero-match error, not a silent no-op");
});

test("notes_update combines rename_to with edits and metadata but protects live targets", async () => {
	freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);

	await call(captured, "notes_write", { address: "move-me.md", content: "body" }, ctx);
	const failed = resultTextError(await call(captured, "notes_update", { address: "move-me.md", rename_to: "moved.md", edits: [{ oldText: "absent", newText: "x" }] }, ctx));
	assert.equal(failed.code, "no_match", "a failed edit does not move the note");

	await call(captured, "notes_write", { address: "occupied.md", content: "live target" }, ctx);
	const conflict = resultTextError(await call(captured, "notes_update", { address: "move-me.md", rename_to: "occupied.md" }, ctx));
	assert.match(conflict.message, /occupied\.md/, "a live target refuses the move");

	const renamed = resultText(await call(captured, "notes_update", { address: "move-me.md", rename_to: "moved.md", edits: [{ oldText: "body", newText: "x" }], origin: "external", crumpled: true }, ctx));
	assert.equal(renamed, "moved move-me.md -> moved.md");

	const gone = resultError(await call(captured, "notes_read", { address: "move-me.md" }, ctx));
	assert.equal(gone.code, "not_found", "the old address is gone");
	assert.equal(resultRead(await call(captured, "notes_read", { address: "moved.md" }, ctx)).content, "x");
	const movedMeta = (await listNotes(ctx, { crumpled: true }))[0]!.meta;
	assert.equal(movedMeta.origin, "external");
	assert.ok(movedMeta.crumpledAt);

	// Empty filler values are not a combination: a model passing every parameter still gets its crumple.
	const crumpled = resultText(await call(captured, "notes_update", { address: "moved.md", crumpled: true, edits: [], origin: "self", rename_to: "", replace_all: false }, ctx));
	assert.equal(crumpled, "updated moved.md", "an empty rename_to is ignored as if omitted");
	const listedCrumpled = resultText(await call(captured, "notes_list", { crumpled: true }, ctx));
	assert.match(listedCrumpled, /- moved\.md \|/, "the note was crumpled");

	const fillerRename = resultText(await call(captured, "notes_update", { address: "moved.md", rename_to: "moved-again.md", edits: [], replace_all: false }, ctx));
	assert.match(fillerRename, /^moved moved\.md -> moved-again\.md/, "empty edits and replace_all: false ride along with a rename");

	const realCombo = resultText(await call(captured, "notes_update", { address: "moved-again.md", rename_to: "final.md", replace_all: true, crumpled: false }, ctx));
	assert.match(realCombo, /^moved moved-again\.md -> final\.md/, "replace_all is harmless without edits, and restoration can accompany the move");
});

test("write and update receipts distinguish outcomes and no-op edits", async () => {
	freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	const alias = resultText(await call(captured, "notes_write", { address: "@self/alias", content: "body" }, ctx));
	assert.match(alias, /^created @self\/alias\.md/);
	assert.match(resultText(await call(captured, "notes_write", { address: "@agents/anonymous/alias.md", content: "new body" }, ctx)), /^overwrote /);
	await call(captured, "notes_update", { address: "@self/alias", crumpled: true }, ctx);
	assert.match(resultText(await call(captured, "notes_write", { address: "@self/alias", content: "restored" }, ctx)), /^uncrumpled /);
	const noChangeRaw = await call(captured, "notes_update", { address: "@self/alias", edits: [{ oldText: "restored", newText: "restored" }], crumpled: false }, ctx);
	assert.match(resultText(noChangeRaw), /^unchanged /);
	assert.equal((noChangeRaw.details as { diff?: string }).diff, undefined);
	const mixed = resultText(await call(captured, "notes_update", { address: "@self/alias", edits: [{ oldText: "restored", newText: "restored" }, { oldText: "restored", newText: "changed" }] }, ctx));
	assert.match(mixed, /^updated /);
	// A body edit that also rewrites frontmatter is still a body change; details.diff carries the rest.
	const combinedRaw = await call(captured, "notes_update", { address: "@self/alias", edits: [{ oldText: "changed", newText: "changed once more" }], origin: "user" }, ctx);
	assert.match(resultText(combinedRaw), /^updated /);
	assert.match((combinedRaw.details as { diff?: string } | undefined)?.diff ?? "", /origin/, "details.diff still carries the frontmatter part");
});

test("empty results distinguish hidden notes and unavailable notebooks", async () => {
	freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	const empty = resultText(await call(captured, "notes_list", { glob: "@human/**" }, ctx));
	assert.equal(empty, "0 notes");
	await call(captured, "notes_write", { address: "@human/hidden.md", content: "needle" }, ctx);
	await call(captured, "notes_update", { address: "@human/hidden.md", crumpled: true }, ctx);
	const hidden = resultText(await call(captured, "notes_list", { query: "needle", glob: "@human/**" }, ctx));
	assert.equal(hidden, "0 notes", "a crumpled note is hidden from search");
	const identity = notesIdentityFromPi(ctx);
	const broken = scopeDir("project", ctx);
	mkdirSync(join(broken, ".."), { recursive: true });
	rmSync(broken, { recursive: true });
	writeFileSync(broken, "not a directory");
	const partialResult = await notesList.execute({ glob: "**" }, notesToolContext(identity, ctx.cwd));
	assert.ok(partialResult.ok);
	const partial = partialResult.data;
	assert.deepEqual(partial.namespaces_unavailable, ["@project"]);
	assert.deepEqual(partial.files, []);
	const searchResult = await notesList.execute({ query: "needle", glob: "**" }, notesToolContext(identity, ctx.cwd));
	assert.ok(searchResult.ok);
	assert.deepEqual(searchResult.data.namespaces_unavailable, ["@project"]);
	writeFileSync(join(process.env.NOTESOUP_HOME!, "agents"), "not a directory");
	const namespace = resultText(await call(captured, "notes_list", { glob: "@agents/*/note.md" }, ctx));
	assert.match(namespace, /@agents could not be read/);
});

test("notes_list refuses malformed cursors and treats an empty cursor as absent", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	await call(captured, "notes_write", { address: "a.md", content: "needle" }, ctx);
	await call(captured, "notes_write", { address: "b.md", content: "needle" }, ctx);
	const baseline = resultText(await call(captured, "notes_list", { limit: 1 }, ctx));
	assert.equal(resultText(await call(captured, "notes_list", { limit: 1, cursor: "" }, ctx)), baseline);
	for (const cursor of ["nospace", "not-a-date a.md", "2026-01-01T00:00:00+08:00", "2026-01-01T00:00:00+08:00 ../escape.md"]) {
		const refusal = resultTextError(await call(captured, "notes_list", { cursor }, ctx));
		assert.equal(refusal.code, "invalid_params");
		assert.match(refusal.message, /`cursor`/);
	}
	assert.equal(resultTextError(await call(captured, "notes_list", { cursor: "not-a-date a.md" }, ctx)).message, "`cursor` starts with an invalid ISO 8601 timestamp.");
	assert.equal(resultTextError(await call(captured, "notes_list", { cursor: "2026-01-01T00:00:00+08:00 ../escape.md" }, ctx)).message, "`cursor` ends with an invalid note address.");
});

test("notes_list names the cursor and match cap and refuses their legacy spellings", () => {
	const schema = makeExtension(manager()).tools.get("notes_list")!.parameters as TSchema;
	assert.equal(Check(schema, { cursor: "2026-01-01T00:00:00+08:00 a.md", max_matches_per_note: 2 }), true);
	assert.equal(Check(schema, { before: "2026-01-01T00:00:00+08:00 a.md" }), false, "`before` is not an alias");
	assert.equal(Check(schema, { max_matches_per_file: 2 }), false, "`max_matches_per_file` is not an alias");
});

test("receipts and list rows show only policy that differs from the path defaults", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	assert.equal(resultText(await call(captured, "notes_write", { address: "plain.md", content: "body" }, ctx)), "created plain.md");
	assert.equal(resultText(await call(captured, "notes_write", { address: "pinned.md", content: "body", pinned: true }, ctx)), "created pinned.md | pinned");
	await createNotesStore(notesIdentityFromPi(ctx)).write("budgeted.md", "seed", { budget: 10 });
	assert.equal(resultText(await call(captured, "notes_write", { address: "budgeted.md", content: "body" }, ctx)), "overwrote budgeted.md | budget 10");
	assert.equal(resultText(await call(captured, "notes_write", { address: "locked.md", content: "body", readonly: true }, ctx)), "created locked.md | readonly");
	assert.equal(resultText(await call(captured, "notes_write", { address: "CHEATSHEET.md", content: "body" }, ctx)), "created CHEATSHEET.md | pinned", "the default pin is announced once, without the default budget");
	assert.equal(resultText(await call(captured, "notes_write", { address: "CHEATSHEET.md", content: "body", pinned: false }, ctx)), "overwrote CHEATSHEET.md | pinned false");

	assert.equal(resultText(await call(captured, "notes_update", { address: "plain.md", edits: [{ oldText: "body", newText: "text" }] }, ctx)), "updated plain.md");
	const listed = resultText(await call(captured, "notes_list", {}, ctx));
	assert.match(listed, /^- plain\.md \| updated /m);
	assert.match(listed, /^- pinned\.md \| pinned \| updated /m);
	assert.match(listed, /^- budgeted\.md \| budget 10 \| updated /m);
	assert.match(listed, /^- locked\.md \| readonly \| updated /m);
	assert.match(listed, /^- CHEATSHEET\.md \| pinned false \| updated /m, "the one pin default that was explicitly turned off is named");
	assert.doesNotMatch(listed, /budget 8192|readonly false|budget 4096/);
	const readPlain = resultData<NotesReadData>(await call(captured, "notes_read", { address: "plain.md" }, ctx)).metadata;
	assert.deepEqual({ pinned: readPlain.pinned, budget: readPlain.budget, readonly: readPlain.readonly }, { pinned: false, budget: 8192, readonly: false }, "read metadata keeps the full effective policy");

	await call(captured, "notes_write", { address: "@project/decision.md", content: "body" }, ctx);
	const scoped = resultText(await call(captured, "notes_list", { glob: "@project/**" }, ctx));
	assert.match(scoped, /^- @project\/decision\.md \| updated /m, "the current project needs no label on its own rows");
	assert.doesNotMatch(scoped, /\(project /);
});

test("notes receipts report resolved identity across scopes", async () => {
	freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	const notes = [
		{ address: "session.md", body: "session needle", scope: "session" },
		{ address: "@project/project.md", body: "project needle", scope: "project" },
		{ address: "@human/human.md", body: "human needle", scope: "human" },
	] as const;

	for (const note of notes) {
		const written = resultText(await call(captured, "notes_write", { address: note.address, content: note.body }, ctx));
		assert.ok(written.startsWith(`created ${note.address}`));

		const edited = resultText(await call(captured, "notes_update", { address: note.address, edits: [{ oldText: "needle", newText: "match" }] }, ctx));
		assert.ok(edited.startsWith(`updated ${note.address}`));

		const rawRead = await call(captured, "notes_read", { address: note.address }, ctx);
		const read = resultRead(rawRead);
		assertReceiptIdentity(resultData<NotesReadData>(rawRead), note.address, note.scope, ctx);
		assert.equal(read.content, note.body.replace("needle", "match"), "the window carries the body only");
		assert.equal("scope" in read.metadata!, false, "scope is derivable from the address and never echoed");
		assert.equal(read.metadata!.project !== undefined, note.scope === "session", "stored project ownership is exposed as metadata");
		assert.equal(rawRead.content[0]!.type === "text" && rawRead.content[0]!.text.includes("---"), false, "the rendered read carries no frontmatter block");
	}

	const listed = resultText(await call(captured, "notes_list", { glob: "**" }, ctx));
	const searched = resultText(await call(captured, "notes_list", { query: "match", glob: "**" }, ctx));
	assert.match(listed, /^3 notes\n/);
	assert.match(searched, /^3 notes\n/);
	for (const note of notes) {
		assert.ok(listed.includes(`- ${note.address}`));
		assert.ok(searched.includes(`- ${note.address}`));
	}
});

test("list and search merge scopes and carry addresses; the path jail rejects escapes", async () => {
	freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);

	await call(captured, "notes_write", { address: "one.md", content: "needle one" }, ctx);
	await call(captured, "notes_write", { address: "@project/two.md", content: "needle two" }, ctx);
	await call(captured, "notes_write", { address: "@human/three.md", content: "needle three" }, ctx);

	const listed = resultText(await call(captured, "notes_list", {}, ctx));
	assert.match(listed, /^3 notes\n/);
	for (const address of ["@human/three.md", "@project/two.md", "one.md"]) assert.ok(listed.includes(`- ${address}`));
	const scoped = resultText(await call(captured, "notes_list", { glob: "@human/**" }, ctx));
	assert.match(scoped, /^1 note\n- @human\/three\.md/, "an address glob filter narrows the set");

	const searched = resultText(await call(captured, "notes_list", { query: "needle" }, ctx));
	assert.match(searched, /^3 notes\n/);
	for (const address of ["@human/three.md", "@project/two.md", "one.md"]) assert.ok(searched.includes(`- ${address}`));
	assert.equal((searched.match(/line 1 at offset_chars 0: needle/g) ?? []).length, 3);
	assert.equal(resultRead(await call(captured, "notes_read", { address: "one.md", offset_chars: 0 }, ctx)).content.startsWith("needle"), true, "the search offset starts a read at the match");

	const escaped = ["../evil", "/abs", "a\\b"];
	for (const tool of ["notes_write", "notes_update", "notes_read"] as const) {
		for (const path of escaped) {
			const result = await call(captured, tool, { address: path, content: "x", edits: [{ oldText: "a", newText: "b" }] }, ctx);
			assert.equal((tool === "notes_read" ? resultError(result) : resultTextError(result)).code, "invalid_address");
		}
	}
	assert.equal(resultError(await call(captured, "notes_read", { address: "one.md", offset_chars: 99999 }, ctx)).code, "invalid_offset");
	assert.equal(resultTextError(await call(captured, "notes_list", { glob: "bad\\glob" }, ctx)).code, "invalid_pattern");
});

test("a read offsets the body in code points, not bytes or frontmatter", async () => {
	freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	await call(captured, "notes_write", { address: "emoji.md", content: "🐑字\nneedle tail" }, ctx);

	const search = resultText(await call(captured, "notes_list", { query: "needle", glob: "emoji.md" }, ctx));
	assert.match(search, /line 2 at offset_chars 3: needle tail/, "the emoji and CJK line contribute two code points plus the newline");
	const atMatch = resultRead(await call(captured, "notes_read", { address: "emoji.md", offset_chars: 3 }, ctx));
	assert.equal(atMatch.text.startsWith("needle"), true, "the offset lands on the match even with multi-byte characters above it");
	assert.equal(atMatch.total_chars, Array.from("🐑字\nneedle tail").length);

	const negative = resultRead(await call(captured, "notes_read", { address: "emoji.md", offset_chars: -4 }, ctx));
	assert.equal(negative.text, "tail", "a negative offset counts back from the end of the body");
	assert.equal(negative.next_offset_chars, null, "a tail read has no continuation");
	const start = resultRead(await call(captured, "notes_read", { address: "emoji.md", max_chars: 3 }, ctx));
	assert.equal(start.text, "🐑字\n");
	assert.equal(start.next_offset_chars, 3);
	assert.equal(resultRead(await call(captured, "notes_read", { address: "emoji.md", offset_chars: 14 }, ctx)).text, "", "the exact end is an empty window, not a refusal");
});

test("@ addresses select one notebook, keep boundaries, and never fall back", async () => {
	const root = freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	await call(captured, "notes_write", { address: "same.md", content: "session" }, ctx);
	await call(captured, "notes_write", { address: "@project/same.md", content: "project" }, ctx);
	await call(captured, "notes_write", { address: "@human/same.md", content: "human" }, ctx);
	assert.ok(existsSync(physicalPath("project", "same.md", ctx)), "@project writes to the current project notebook");
	assert.ok(existsSync(physicalPath("human", "same.md", ctx)), "@human writes to the human notebook");
	assert.match(resultRead(await call(captured, "notes_read", { address: "same.md" }, ctx)).content, /session$/);
	assert.equal(resultError(await call(captured, "notes_read", { address: "@project/missing.md" }, ctx)).code, "not_found");
	assert.match(resultError(await call(captured, "notes_read", { address: "@glboal/same.md" }, ctx)).message, /isn't a note address.*@project\/.*@human\//);
	assert.equal(resultTextError(await call(captured, "notes_write", { address: "@glboal/same.md", content: "no" }, ctx)).code, "invalid_address", "an unknown leading head is still not a note address");
	assert.equal(resultTextError(await call(captured, "notes_write", { address: "@project/../escape.md", content: "no" }, ctx)).code, "invalid_address", "traversal never hides behind a known head");
	assert.equal(existsSync(join(root, "human", "escape.md")), false, "a refused address creates nothing anywhere");
});

test("interior @ in a note path round-trips through write, list, search, read, update and rename", async () => {
	const root = freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	assert.match(resultText(await call(captured, "notes_write", { address: "release@v1.md", content: "release needle" }, ctx)), /^created release@v1\.md/);
	assert.match(resultText(await call(captured, "notes_write", { address: "@project/mail/alice@example.com.md", content: "mail needle" }, ctx)), /^created @project\/mail\/alice@example\.com\.md/);
	assert.ok(existsSync(join(root, "pi", "session", session.getSessionId(), "release@v1.md")), "the session file keeps its interior @");
	assert.ok(existsSync(physicalPath("project", "mail/alice@example.com.md", ctx)), "the project file keeps its interior @ inside a folder");

	const listed = resultText(await call(captured, "notes_list", {}, ctx));
	assert.match(listed, /^2 notes\n/);
	for (const address of ["@project/mail/alice@example.com.md", "release@v1.md"]) assert.ok(listed.includes(`- ${address}`));
	const globbed = resultText(await call(captured, "notes_list", { glob: "@project/**" }, ctx));
	assert.match(globbed, /^1 note\n- @project\/mail\/alice@example\.com\.md/, "a notebook glob still narrows to that notebook");
	const searched = resultText(await call(captured, "notes_list", { query: "needle" }, ctx));
	assert.match(searched, /^2 notes\n/);
	for (const address of ["@project/mail/alice@example.com.md", "release@v1.md"]) assert.ok(searched.includes(`- ${address}`));
	assert.match(resultRead(await call(captured, "notes_read", { address: "@project/mail/alice@example.com.md" }, ctx)).content, /mail needle$/);

	await call(captured, "notes_update", { address: "release@v1.md", edits: [{ oldText: "release", newText: "shipped" }] }, ctx);
	assert.match(resultRead(await call(captured, "notes_read", { address: "release@v1.md" }, ctx)).content, /shipped needle$/);

	const store = createNotesStore(notesIdentityFromPi(ctx));
	await store.rename("release@v1.md", "shipped@v2.md");
	assert.match((await store.read("shipped@v2.md"))!.body, /shipped needle$/);
	assert.equal(await store.read("release@v1.md"), undefined, "the rename leaves no old name behind");

	// A file dropped on disk (before any address change) still lists and reads under its full address.
	mkdirSync(join(root, "human"), { recursive: true });
	writeFileSync(join(root, "human", "pre@existing.md"), "---\norigin: user\n---\n\nlegacy needle\n");
	const legacy = resultText(await call(captured, "notes_list", { glob: "@human/**" }, ctx));
	assert.match(legacy, /^1 note\n- @human\/pre@existing\.md/);
	assert.match(resultRead(await call(captured, "notes_read", { address: "@human/pre@existing.md" }, ctx)).content, /legacy needle/);
});

test("Pi adapter defaults to anonymous agent identity", async () => {
	const root = freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	await withAgent(undefined, async () => {
		await call(captured, "notes_write", { address: "@self/private.md", content: "anonymous agent note" }, ctx);
		const listed = resultText(await call(captured, "notes_list", {}, ctx));
		assert.match(listed, /^1 note\n- @self\/private\.md/);
		const explicit = resultText(await call(captured, "notes_list", { glob: "@agents/*/private.md" }, ctx));
		assert.match(explicit, /^1 note\n- @self\/private\.md/, "explicit-id globs still match the current notebook");
		assert.equal(existsSync(join(root, "agents", "anonymous", "private.md")), true);
	});
});

test("Pi adapter resolves agent and switched model identity on each notes call and boot", async () => {
	const root = freshRoot();
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session, undefined, undefined, true, testEnvironment.cwd, true, "provider/First.Model");
	await withAgent("Test Agent", async () => {
		await call(captured, "notes_write", { address: "@self/private.md", content: "agent note" }, ctx);
		await call(captured, "notes_write", { address: "@model/private.md", content: "first model note" }, ctx);
		ctx.model = context(session, undefined, undefined, true, testEnvironment.cwd, true, "other/Second.Model").model;
		assert.equal(resultError(await call(captured, "notes_read", { address: "@model/private.md" }, ctx)).code, "not_found", "switched model does not fall back to previous notebook");
		await call(captured, "notes_write", { address: "@model/private.md", content: "second model note" }, ctx);
		const listed = resultText(await call(captured, "notes_list", {}, ctx));
		assert.match(listed, /^2 notes\n/);
		assert.ok(listed.includes("- @model/private.md"));
		assert.ok(listed.includes("- @self/private.md"));
		const boot = await explicitBoot(ctx, "test-window", undefined);
		assert.ok(boot.includes("@model/private.md"));
		assert.equal(boot.includes("@models/first-model/private.md"), false);
		assert.match(resultRead(await call(captured, "notes_read", { address: "@models/first-model/private.md" }, ctx)).content, /first model note$/);
		const refused = resultTextError(await call(captured, "notes_update", { address: "@models/first-model/private.md", crumpled: true }, ctx));
		assert.match(refused.message, /someone else's notebook/);
		assert.match(readFileSync(join(root, "models/first-model/private.md"), "utf8"), /first model note$/);
	});
});

async function withAgent(name: string | undefined, run: () => Promise<void>): Promise<void> {
	const previous = process.env.NOTESOUP_AGENT;
	if (name === undefined) delete process.env.NOTESOUP_AGENT;
	else process.env.NOTESOUP_AGENT = name;
	try {
		// A plain `return run()` would run the finally block the moment the promise pends,
		// restoring the env while the callback still has awaits ahead of it.
		await run();
	} finally {
		if (previous === undefined) delete process.env.NOTESOUP_AGENT;
		else process.env.NOTESOUP_AGENT = previous;
	}
}

test("a symlinked checkout resolves the canonical root, so one checkout has one project notebook", () => {
	const root = realpathSync(testEnvironment.cwd);
	const real = join(root, "real-repo");
	mkdirSync(join(real, ".git"), { recursive: true });
	const linked = join(root, "linked-repo");
	symlinkSync(real, linked);
	assert.equal(projectKey(linked, process.env.NOTESOUP_HOME!), "real-repo", "the name comes from the canonical root");
	assert.equal(projectKey(real, process.env.NOTESOUP_HOME!), "real-repo", "both spellings reuse one notebook");
});

test("a glob ? matches exactly one non-slash character", () => {
	const pattern = globToRegExp("a?.md");
	assert.equal(pattern.test("ab.md"), true, "? matches one ordinary character");
	assert.equal(pattern.test("a.md"), false, "? is not optional");
	assert.equal(pattern.test("a/b.md"), false, "? never matches a path separator");
});
