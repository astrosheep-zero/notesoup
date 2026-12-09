import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNotesStore, NoteError, type NotesIdentity } from "../src/notes/index.js";

function fixture(t: test.TestContext) {
	const home = mkdtempSync(join(tmpdir(), "notes-library-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const context: NotesIdentity = { home, sessionId: "session-a", projectKey: "project-12345678", agent: "root", model: "test-model" };
	return { home, context, notes: createNotesStore(context) };
}

test("standalone notes API persists camelCase metadata, edits, lists and searches full results", async (t) => {
	const { home, notes } = fixture(t);
	const first = await notes.write("checkpoint", "alpha\nneedle 😀", { origin: "user" });
	assert.equal(first.meta.project, "project-12345678");
	const read = (await notes.read("checkpoint.md"))!;
	assert.equal(read.body, "alpha\nneedle 😀");
	assert.equal(read.meta.origin, "user");
	assert.equal(read.meta.accessCount, undefined);
	assert.equal(await notes.read("missing.md"), undefined);
	const edited = await notes.update("checkpoint", [{ oldText: "alpha", newText: "beta" }]);
	assert.deepEqual(edited.change, { kind: "body", before: "alpha\nneedle 😀", after: "beta\nneedle 😀" });
	assert.equal(edited.resolvedScope, read.resolvedScope);
	assert.equal(edited.applied, 1);
	const updatedBefore = (await notes.read("checkpoint"))!.meta.updatedAt;
	const metadataEdit = await notes.update("checkpoint", undefined, { crumpled: true });
	assert.equal(metadataEdit.change.kind, "metadata");
	assert.equal(metadataEdit.change.before.includes("crumpledAt"), false);
	assert.match(metadataEdit.change.after, /\ncrumpledAt: \d{4}-\d{2}-\d{2}T/);
	assert.equal(metadataEdit.change.after.includes("needle"), false, "metadata-only diff excludes body");
	assert.equal((await notes.list()).some((row) => row.address === "checkpoint.md"), false, "a crumpled note leaves the live list");
	assert.equal((await notes.search(["needle"])).length, 0, "search also skips crumpled notes");
	const basket = (await notes.list({ crumpled: true }))[0]!;
	assert.equal(basket.address, "checkpoint.md");
	assert.ok(basket.meta.crumpledAt);
	assert.equal(basket.meta.updatedAt, updatedBefore, "crumpling does not bump updatedAt");
	const crumpledAt = basket.meta.crumpledAt;
	await notes.update("checkpoint", undefined, { crumpled: true });
	assert.equal((await notes.list({ crumpled: true }))[0]?.meta.crumpledAt, crumpledAt, "re-crumpling keeps the original time");
	await notes.update("checkpoint", undefined, { crumpled: false });
	assert.equal((await notes.list()).some((row) => row.address === "checkpoint.md"), true, "smoothing returns the note to the live list");
	assert.equal((await notes.list({ crumpled: true })).length, 0);
	const matches = await notes.search(["needle"]);
	assert.equal(matches[0]?.matches[0]?.line, 2);
	const body = (await notes.read("checkpoint"))!.body;
	assert.equal(Array.from(body).slice(matches[0]!.matches[0]!.offsetChars).join(""), "needle 😀", "offsets address the body, so they survive the access-counter rewrite a read performs");

	// An existing hand-written extra field and original ownership survive a new caller.
	const path = join(home, "pi/session/session-a/checkpoint.md");
	writeFileSync(path, readFileSync(path, "utf8").replace("\n---\n\n", "\nsourceWindow: pcw:test\nrecurrenceCount: 2\nrecurrenceWindows:\n  - pcw:one\n  - pcw:two\n__proto__: {\"sentinel\":true}\ncustom: preserved\n---\n\n"));
	const moved = createNotesStore({ home, sessionId: "session-a", projectKey: "other-12345678", agent: "root", model: "test-model" });
	const rewritten = await moved.write("checkpoint", "new body");
	assert.equal(rewritten.meta.createdAt, first.meta.createdAt);
	assert.equal(rewritten.meta.project, "project-12345678");
	assert.equal(rewritten.meta.custom, "preserved");
	assert.deepEqual(rewritten.meta["__proto__"], { sentinel: true });
	assert.deepEqual((await moved.read("checkpoint"))?.meta["__proto__"], { sentinel: true }, "unknown __proto__ metadata survives persistence and reread");
	assert.equal(rewritten.meta.sourceWindow, "pcw:test");
	assert.equal(rewritten.meta.recurrenceCount, 2);
	assert.deepEqual(rewritten.meta.recurrenceWindows, ["pcw:one", "pcw:two"]);
	assert.equal(rewritten.meta.crumpledAt, undefined, "writing always produces an uncrumpled note");
	const combined = await moved.update("checkpoint", [{ oldText: "new", newText: "final" }], { crumpled: true });
	assert.equal(combined.change.kind, "body");
	assert.match(combined.change.after, /\ncrumpledAt: \d{4}-\d{2}-\d{2}T/);
	assert.match(combined.change.after, /final body$/);
	assert.deepEqual((await moved.update("checkpoint", undefined, { crumpled: true })).change, { kind: "none", before: "", after: "" });
	assert.equal((await moved.write("checkpoint", "revived body")).meta.crumpledAt, undefined, "writing a crumpled address smooths it");
});

test("same-file read/modify/write operations serialize across stores and markdown aliases", async (t) => {
	const { home, context, notes } = fixture(t);
	const other = createNotesStore(context);
	await notes.write("shared", "alpha\nbeta");

	const firstEdit = notes.update("shared", [{ oldText: "alpha", newText: "A" }]);
	const secondEdit = other.update("shared.md", [{ oldText: "beta", newText: "B" }]);
	await Promise.all([firstEdit, secondEdit]);
	assert.equal((await notes.read("shared"))?.body, "A\nB", "edits through address aliases retain both changes");

	const file = join(home, "pi/session/session-a/shared.md");
	const beforeRead = readFileSync(file, "utf8");
	const [readA, readB] = await Promise.all([notes.read("shared.md"), other.read("shared")]);
	assert.ok(readA && readB);
	assert.equal(readFileSync(file, "utf8"), beforeRead, "parallel reads leave stored bytes untouched");
	const stableEdits = [{ oldText: "A", newText: "first" }];
	const operation = notes.update("shared", stableEdits);
	stableEdits[0]!.newText = "mutated after call";
	await operation;
	assert.equal((await notes.read("shared"))?.body, "first\nB", "edit arguments are snapshotted at method entry");
	assert.equal(readFileSync(file, "utf8").includes("mutated after call"), false);
});

test("stores snapshot explicit identity and do not leak notebooks across instances", async (t) => {
	const { home, context } = fixture(t);
	const mutable = { ...context };
	const notes = createNotesStore(mutable);
	const other = createNotesStore({ ...context, home: join(home, "other"), agent: "other-agent", model: "other-model" });
	assert.equal(existsSync(join(home, "other")), false, "construction does not create the supplied home");
	mutable.agent = "changed-after-construction";
	await notes.write("@self/private", "first");
	await other.write("@self/private", "second");
	assert.equal((await notes.read("@self/private"))?.body, "first");
	assert.equal((await other.read("@self/private"))?.body, "second");
	assert.equal((await notes.list())[0]?.address, "@self/private.md");
	assert.equal((await other.list())[0]?.address, "@self/private.md");

	mkdirSync(join(home, "agents/visitor"), { recursive: true });
	writeFileSync(join(home, "agents/visitor/hello.md"), "visiting");
	assert.equal((await notes.read("@agents/visitor/hello"))?.body, "visiting");
	await assert.rejects(() => notes.write("@agents/visitor/hello", "overwrite"), (error: unknown) => error instanceof NoteError && error.code === "invalid_scope");
});

test("list and search share scoped glob scans and search offsets count Unicode code points", async (t) => {
	const { notes } = fixture(t);
	await notes.write("shared.md", "😀 needle in session");
	await notes.write("@project/shared.md", "needle in project");
	await notes.write("@human/shared.md", "needle in human");
	await notes.write("@project/elsewhere.md", "unrelated");

	const glob = "**/shared.md";
	const listed = await notes.list({ glob });
	const searched = await notes.search(["needle"], { glob });
	const listedAddresses = listed.map((row) => row.address).sort();
	const searchedAddresses = searched.map((row) => row.address).sort();
	assert.deepEqual(searchedAddresses, ["@human/shared.md", "@project/shared.md", "shared.md"]);
	assert.deepEqual(searchedAddresses, listedAddresses, "list and search traverse the same filtered notebooks and files");

	const sessionMatch = searched.find((row) => row.address === "shared.md")!.matches[0]!;
	const body = (await notes.read("shared.md"))!.body;
	assert.equal(body, "😀 needle in session");
	assert.equal(Array.from(body).slice(sessionMatch.offsetChars).join(""), "needle in session", "the body offset counts the emoji as one code point and lands on the match");
});

test("search offsets address the body and reads never rewrite frontmatter", async (t) => {
	const { home, notes } = fixture(t);
	await notes.write("counted.md", "needle here");
	const file = join(home, "pi/session/session-a/counted.md");
	const before = readFileSync(file, "utf8");
	const offsetOf = async () => (await notes.search(["needle"])).find((row) => row.address === "counted.md")!.matches[0]!.offsetChars;
	assert.equal(await offsetOf(), 0, "a match at the first body character has body offset 0");
	for (let read = 0; read < 12; read++) await notes.read("counted.md");
	assert.equal(readFileSync(file, "utf8"), before, "repeated reads leave disk bytes unchanged");
	assert.equal(await offsetOf(), 0);

	await notes.write("front.md", `---\nbig: ${"x".repeat(200)}\n---\n\nneedle later`);
	const frontMatch = (await notes.search(["needle"])).find((row) => row.address === "front.md")!.matches[0]!;
	const frontBody = (await notes.read("front.md"))!.body;
	assert.equal(frontBody, "needle later");
	assert.equal(frontMatch.offsetChars, 0, "frontmatter length is not part of the body offset");
	assert.equal(Array.from(frontBody).slice(frontMatch.offsetChars).join(""), "needle later");
	assert.deepEqual(Object.keys((await notes.read("counted.md"))!).sort(), ["body", "meta", "resolvedScope"], "a read exposes metadata and the body, never a serialized rendering");
});

test("invalid addressing and failed edits leave stored bytes untouched without poisoning the queue", async (t) => {
	const { home, context, notes } = fixture(t);
	assert.throws(() => createNotesStore({ ...context, sessionId: "../escape" }));
	await assert.rejects(() => notes.write("@project/../escape", "bad"), (error: unknown) => error instanceof NoteError && error.code === "invalid_address");
	await assert.rejects(() => notes.list({ glob: "@agents/../escape/**" }));
	await notes.write("edit", "alpha\nbeta\nbeta");
	const path = join(home, "pi/session/session-a/edit.md");
	const before = readFileSync(path, "utf8");
	await assert.rejects(() => notes.update("edit", [{ oldText: "beta", newText: "B" }]), (error: unknown) => error instanceof NoteError && error.code === "ambiguous_edit" && error.lineNumbers?.join(",") === "2,3");
	await assert.rejects(() => notes.update("edit", [{ oldText: "alpha", newText: "A" }, { oldText: "absent", newText: "X" }]), (error: unknown) => error instanceof NoteError && error.code === "no_match" && error.editIndex === 1);
	await assert.rejects(() => notes.update("edit", [{ oldText: "", newText: "X" }]), (error: unknown) => error instanceof NoteError && error.code === "invalid_edit");
	// @ts-expect-error malformed JavaScript callers receive a parameter error, not no_match
	await assert.rejects(() => notes.update("edit", [{ oldText: "alpha", newText: 5 }]), (error: unknown) => error instanceof NoteError && error.code === "invalid_edit");
	assert.equal(readFileSync(path, "utf8"), before);
	await assert.rejects(() => notes.update("absent", undefined, { crumpled: true }), (error: unknown) => error instanceof NoteError && error.code === "not_found");
	await notes.update("edit", [{ oldText: "alpha", newText: "A" }]);
	assert.equal((await notes.read("edit"))?.body, "A\nbeta\nbeta", "failed operations do not poison later queue work");
});

test("rename moves a note with metadata intact across scopes and refuses live targets", async (t) => {
	const { context, notes } = fixture(t);
	const written = await notes.write("old-name", "body text", { origin: "user" });
	await notes.read("old-name.md");
	const moved = await notes.rename("old-name.md", "@project/new-name.md");
	assert.equal(moved.meta.createdAt, written.meta.createdAt, "createdAt survives the move");
	assert.equal(moved.meta.origin, "user");
	assert.ok(moved.meta.updatedAt >= written.meta.updatedAt, "updatedAt is bumped");
	assert.equal(moved.meta.project, undefined, "leaving the session scope drops project ownership");
	assert.equal(moved.replacedCrumpledTarget, false);
	assert.equal(await notes.read("old-name.md"), undefined, "the old address is gone");
	assert.equal((await notes.read("@project/new-name.md"))?.body, "body text");

	const back = await notes.rename("@project/new-name.md", "back.md");
	assert.equal(back.meta.project, context.projectKey, "entering the session scope stamps current project ownership");
	assert.equal((await notes.read("back.md"))?.meta.createdAt, written.meta.createdAt);

	const within = await notes.rename("back.md", "still-back.md");
	assert.equal(within.meta.project, context.projectKey, "a same-scope rename keeps project ownership untouched");

	await notes.write("occupied", "live target");
	await assert.rejects(() => notes.rename("still-back.md", "occupied.md"), (error: unknown) => error instanceof NoteError && error.code === "already_exists");
	await notes.update("occupied", undefined, { crumpled: true });
	const replaced = await notes.rename("still-back.md", "occupied.md");
	assert.equal(replaced.replacedCrumpledTarget, true, "a crumpled target is replaced");
	assert.equal((await notes.read("occupied.md"))?.meta.createdAt, written.meta.createdAt, "the moved note keeps its identity, not the target's");

	const beforeAlias = (await notes.read("occupied"))!.meta.updatedAt;
	assert.equal((await notes.rename("occupied", "occupied.md")).meta.updatedAt, beforeAlias, "a same-file move is a successful no-op");
	await assert.rejects(() => notes.rename("occupied.md", "@models/other-model/stolen.md"), (error: unknown) => error instanceof NoteError && error.code === "invalid_scope");
	await assert.rejects(() => notes.rename("@agents/someone-else/private.md", "mine.md"), (error: unknown) => error instanceof NoteError && error.code === "invalid_scope");
	await assert.rejects(() => notes.rename("absent.md", "anywhere.md"), (error: unknown) => error instanceof NoteError && error.code === "not_found");
});

test("combined moves validate everything before saving either endpoint", async (t) => {
	const { home, notes } = fixture(t);
	await notes.write("source", "alpha alpha", { origin: "user" });
	await notes.write("target", "keep me");
	const sourcePath = join(home, "pi/session/session-a/source.md");
	const targetPath = join(home, "pi/session/session-a/target.md");
	const sourceBefore = readFileSync(sourcePath, "utf8");
	const targetBefore = readFileSync(targetPath, "utf8");
	await assert.rejects(() => notes.update("source", [{ oldText: "alpha", newText: "A" }], { replaceAll: true, renameTo: "target" }), (error: unknown) => error instanceof NoteError && error.code === "already_exists");
	await notes.update("target", undefined, { crumpled: true });
	const crumpledBefore = readFileSync(targetPath, "utf8");
	await assert.rejects(() => notes.update("source", [{ oldText: "missing", newText: "A" }], { renameTo: "target", origin: "external", crumpled: false }), (error: unknown) => error instanceof NoteError && error.code === "no_match");
	assert.equal(readFileSync(sourcePath, "utf8"), sourceBefore);
	assert.notEqual(crumpledBefore, targetBefore);
	assert.equal(readFileSync(targetPath, "utf8"), crumpledBefore, "a failed edit does not consume a crumpled destination");
	const result = await notes.update("source", [{ oldText: "alpha", newText: "A" }], { renameTo: "@project/moved", replaceAll: true, origin: "external", crumpled: true });
	assert.equal(result.moved, true);
	assert.equal(result.meta.origin, "external");
	assert.ok(result.meta.crumpledAt);
	assert.equal(result.meta.project, undefined);
	assert.equal(existsSync(sourcePath), false);
	assert.equal((await notes.read("@project/moved"))!.body, "A A");
	const same = await notes.update("@project/moved", [{ oldText: "A A", newText: "B" }], { renameTo: "@project/moved.md", crumpled: false });
	assert.equal(same.moved, false);
	assert.equal(same.change.kind, "body");
	assert.equal(same.meta.crumpledAt, undefined);
});

test("same-file case and directory aliases cannot delete a moved note", async (t) => {
	const { home, notes } = fixture(t);
	await notes.write("Mixed.md", "precious", { origin: "user" });
	await notes.update("Mixed.md", undefined, { crumpled: true });
	const directory = join(home, "pi/session/session-a");
	symlinkSync(directory, join(directory, "linked"), "dir");
	const result = await notes.update("Mixed.md", [{ oldText: "precious", newText: "saved" }], { renameTo: "linked/Mixed.md", crumpled: false });
	assert.equal(result.moved, false);
	assert.equal(result.replacedCrumpledTarget, false);
	assert.equal((await notes.read("Mixed.md"))?.body, "saved");
	assert.equal((await notes.read("linked/Mixed.md"))?.body, "saved");
	// The host filesystem decides whether these two case spellings alias.
	if (existsSync(join(directory, "mixed.md"))) {
		await notes.update("Mixed.md", undefined, { crumpled: true });
		const caseResult = await notes.update("Mixed.md", [{ oldText: "saved", newText: "still here" }], { renameTo: "mixed.md" });
		assert.equal(caseResult.moved, false);
		assert.equal((await notes.read("Mixed.md"))?.body, "still here");
		assert.equal((await notes.read("mixed.md"))?.body, "still here");
	}
});

test("glob is the single query selector for a named project notebook", async (t) => {
	const { home, notes } = fixture(t);
	mkdirSync(join(home, "project/other"), { recursive: true });
	writeFileSync(join(home, "project/other/decision.md"), "needle");
	const rows = await notes.list({ glob: "@projects/other/**" });
	assert.deepEqual(rows.map(row => row.address), ["@projects/other/decision.md"]);
	assert.equal((await notes.search(["needle"], { glob: "@projects/other/**" }))[0]?.matches[0]?.text, "needle");
	await assert.rejects(() => notes.write(rows[0]!.address, "overwrite"), (error: unknown) => error instanceof NoteError && error.code === "invalid_scope", "named project queries do not grant writes");
});

test("ambiguous multiline anchors report each starting line", async (t) => {
	const { notes } = fixture(t);
	await notes.write("multiline", "a\nb\na\nb\na\nb");
	await assert.rejects(() => notes.update("multiline", [{ oldText: "a\nb", newText: "x" }]), (error: unknown) => {
		assert.ok(error instanceof NoteError);
		assert.deepEqual(error.lineNumbers, [1, 3, 5]);
		return true;
	});
});

test("a massively ambiguous edit still reports every match line to a library caller", async (t) => {
	const { notes } = fixture(t);
	await notes.write("many", `${"beta\n".repeat(2000)}end`);
	await assert.rejects(
		() => notes.update("many", [{ oldText: "beta", newText: "B" }]),
		(error: unknown) => {
			assert.ok(error instanceof NoteError);
			assert.equal(error.code, "ambiguous_edit");
			assert.equal(error.lineNumbers?.length, 2000, "the domain keeps every match line rather than a sample");
			assert.deepEqual(error.lineNumbers?.slice(0, 3), [1, 2, 3]);
			assert.equal(error.lineNumbers?.[1999], 2000);
			assert.match(error.message, /2000 times/, "the message names the exact total");
			assert.ok(error.message.length < error.lineNumbers!.length, "the message summarizes rather than enumerating every line");
			return true;
		},
	);
	assert.equal((await notes.read("many"))?.body.startsWith("beta\nbeta"), true, "the refused edit left the body alone");
});

test("one unreadable note is named without hiding its readable siblings", async (t) => {
	if (process.getuid?.() === 0 || process.platform === "win32") return t.skip("chmod 000 is not a read refusal for this user");
	const { home, notes } = fixture(t);
	await notes.write("@project/bad.md", "bad body");
	await notes.write("@project/good.md", "good body");
	chmodSync(join(home, "project", "project-12345678", "bad.md"), 0o000);
	const result = await notes.listWithStatus({ glob: "@project/**" });
	assert.deepEqual(result.rows.map((row) => row.address), ["@project/good.md"], "the readable sibling still lists");
	assert.deepEqual(result.status.namespacesUnavailable, ["@project/bad.md"], "the unreadable note is named on its own");
	await assert.rejects(() => notes.list({ glob: "@project/**" }), (error: unknown) => (error as NodeJS.ErrnoException).code === "EACCES", "a caller that asked for no status still sees the failure");
});

test("a hand-written quoted numeric extra survives a rewrite as a string", async (t) => {
	const { home, notes } = fixture(t);
	await notes.write("typed", "body");
	const path = join(home, "pi/session/session-a/typed.md");
	writeFileSync(path, readFileSync(path, "utf8").replace("\n---\n\n", "\ncount: \"1\"\n---\n\n"));
	assert.equal((await notes.read("typed"))?.meta.count, "1", "a quoted scalar is read as text");
	await notes.update("typed", [{ oldText: "body", newText: "updated" }]);
	const raw = readFileSync(path, "utf8");
	assert.match(raw, /^count: "1"$/m, "a bare 1 would read back as a number");
	assert.match(raw, /^origin: self$/m, "an ordinary string still stays bare");
});

test("cross-process concurrent updates and pin admission serialize via the home SQLite write lock", { timeout: 20_000 }, async (t) => {
	const { context, notes } = fixture(t);
	await notes.write("@project/shared", "alpha\nbeta\ngamma\ndelta");
	const notesUrl = new URL("../src/notes/index.js", import.meta.url).href;
	const runChild = (script: string, payload: unknown) => new Promise<{ code: number | null; stderr: string }>((resolveChild, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(payload)], { stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
		child.on("error", reject);
		child.on("close", (code) => resolveChild({ code, stderr }));
	});
	const editScript = `
		import { createNotesStore } from ${JSON.stringify(notesUrl)};
		const { identity, from, to } = JSON.parse(process.argv[1]);
		await createNotesStore(identity).update("@project/shared", [{ oldText: from, newText: to }]);
	`;
	const editResults = await Promise.all([
		runChild(editScript, { identity: context, from: "alpha", to: "A" }),
		runChild(editScript, { identity: context, from: "beta", to: "B" }),
		runChild(editScript, { identity: context, from: "gamma", to: "C" }),
		runChild(editScript, { identity: context, from: "delta", to: "D" }),
	]);
	assert.ok(editResults.every((r) => r.code === 0), JSON.stringify(editResults));
	assert.equal((await notes.read("@project/shared"))?.body, "A\nB\nC\nD", "concurrent cross-process edits keep every change");

	const pinScript = `
		import { createNotesStore, NoteError } from ${JSON.stringify(notesUrl)};
		const { identity, index } = JSON.parse(process.argv[1]);
		try {
			await createNotesStore(identity).write(\`@project/pin-\${index}\`, "pinned", { pinned: true });
		} catch (error) {
			if (error instanceof NoteError && error.code === "pin_limit") process.exit(42);
			throw error;
		}
	`;
	const pinResults = await Promise.all(Array.from({ length: 8 }, (_, index) => runChild(pinScript, { identity: context, index })));
	assert.equal(pinResults.filter((r) => r.code === 0).length, 5, JSON.stringify(pinResults));
	assert.equal(pinResults.filter((r) => r.code === 42).length, 3, JSON.stringify(pinResults));
});

test("writing keeps an existing note's origin unless the caller names one", async (t) => {
	const { notes } = fixture(t);
	await notes.write("owned", "first", { origin: "user" });
	assert.equal((await notes.write("owned", "second")).meta.origin, "user", "a rewrite does not re-attribute the note");
	assert.equal((await notes.write("owned", "third", { origin: "external" })).meta.origin, "external", "an explicit origin still wins");
	assert.equal((await notes.write("fresh", "new")).meta.origin, "self", "a new note still defaults to self");
});
