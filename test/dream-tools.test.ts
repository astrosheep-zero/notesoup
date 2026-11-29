import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { createNotesStore, projectKey, type NotesIdentity } from "../src/notes/index.js";
import { abandonDream, dreamBegin, dreamEnd, dreamForget, dreamingIdentity, type DreamState } from "../src/tools/dream.js";
import { notesRead, notesUpdate, notesWrite } from "../src/tools/notes.js";
import { notesToolContext } from "../src/tools/notes-context.js";
import { TOOL_OUTPUT_MAX_BYTES } from "../src/tools/output.js";

function fixture(t: test.TestContext) {
	const home = mkdtempSync(join(tmpdir(), "dream-tools-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const mark = (name: string) => {
		mkdirSync(join(home, "project", name), { recursive: true });
		writeFileSync(join(home, "project", name, ".project"), JSON.stringify({ id: name, path: `/work/${name}` }));
	};
	mark("alpha");
	mark("beta");
	const as = (sessionId: string, projectKey: string): NotesIdentity => ({ home, sessionId, projectKey, agent: "root", model: "m" });
	return { home, as };
}

test("a dream opens one other project, writes its notes, deletes only crumpled ones, then closes", async (t) => {
	const { home, as } = fixture(t);
	// Seed: beta's project note and two beta sessions, plus one alpha session.
	await createNotesStore(as("b1", "beta")).write("@project/rule", "keep");
	await createNotesStore(as("b1", "beta")).write("checkpoint", "old");
	await createNotesStore(as("b2", "beta")).write("trash", "x");
	await createNotesStore(as("b2", "beta")).update("trash", undefined, { crumpled: true });
	await createNotesStore(as("a1", "alpha")).write("mine", "alpha only");

	const me = as("now", "alpha");
	const state: DreamState = {};
	const ident = () => notesToolContext(dreamingIdentity(me, state), "/work/alpha");

	// Closed: named notebooks are read-only and forget refuses.
	assert.equal((await notesWrite.execute({ address: "@projects/beta/rule", content: "x" }, ident())).ok, false);
	assert.equal((await dreamForget.execute({ address: "@sessions/b2/trash" }, me, state)).ok, false);

	const begun = await dreamBegin.execute({ project: "beta" }, notesToolContext(me, "/work/alpha"), state);
	assert.ok(begun.ok);
	assert.deepEqual(begun.data.files.map(f => f.address).sort(), ["@projects/beta/rule.md", "@sessions/b1/checkpoint.md", "@sessions/b2/trash.md"]);
	assert.ok(begun.data.files.every(f => typeof f.last_accessed === "string"), "the dream's list shows each note's last access");
	const beganText = dreamBegin.render(begun);
	assert.match(beganText, /\| accessed /);
	assert.match(beganText, /^dreaming over beta \(baseline [0-9a-f]+, project_root \/work\/beta\)/);
	assert.equal(beganText.split("/work/beta").length - 1, 1, "the project root is printed once in the header, not on every row");
	assert.doesNotMatch(beganText, /pinned false|budget 4096|readonly false/, "path-default policy adds no row noise");
	assert.equal((await dreamBegin.execute({}, notesToolContext(me, "/work/alpha"), state)).ok, false, "only one dream at a time");
	assert.equal((await dreamBegin.execute({ project: "beta" }, notesToolContext(as("other", "alpha"), "/work/alpha"), {})).ok, false, "another session can't dream the same project");

	assert.ok((await notesWrite.execute({ address: "@projects/beta/rule", content: "merged" }, ident())).ok);
	assert.ok((await notesUpdate.execute({ address: "@sessions/b1/checkpoint", edits: [{ oldText: "old", newText: "new" }] }, ident())).ok);
	assert.equal((await notesWrite.execute({ address: "@sessions/a1/mine", content: "x" }, ident())).ok, false, "another project's session stays read-only");
	assert.equal((await notesWrite.execute({ address: "@projects/alpha/x", content: "x" }, ident())).ok, false, "other projects stay read-only");

	const read = await notesRead.execute({ address: "@human/none" }, ident());
	assert.equal(read.ok, false);
	await createNotesStore(me).write("@human/pref", "p");
	const before = (await createNotesStore(me).list({ glob: "@human/**" }))[0]!.meta.accessCount;
	assert.ok((await notesRead.execute({ address: "@human/pref" }, ident())).ok);
	assert.equal((await createNotesStore(me).list({ glob: "@human/**" }))[0]!.meta.accessCount, before, "dream reads leave no stamp");

	assert.equal((await dreamForget.execute({ address: "@sessions/b1/checkpoint" }, me, state)).ok, false, "live notes refuse");
	assert.ok((await dreamForget.execute({ address: "@sessions/b2/trash" }, me, state)).ok);
	assert.equal(existsSync(join(home, "pi", "session", "b2", "trash.md")), false);

	const ended = await dreamEnd.execute({}, me, state);
	assert.ok(ended.ok && ended.data.commit && ended.data.commit !== begun.data.baseline, "dream_end commits the changes");
	assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: home, encoding: "utf8" }), "", "the audit leaves a clean tree");
	assert.equal((await notesWrite.execute({ address: "@projects/beta/rule", content: "x" }, ident())).ok, false, "closed again");
	assert.equal((await dreamEnd.execute({}, me, state)).ok, false);
});

test("pending openings exclude concurrent begins and stale cleanup preserves a newer generation", async (t) => {
	const { as } = fixture(t);
	const me = as("s", "alpha");
	const state: DreamState = {};
	const old = dreamBegin.execute({}, notesToolContext(me, "/work/alpha"), state);
	const pending = state.pending;
	assert.ok(pending, "ownership is visible before the first await");
	assert.equal(state.project, undefined, "opening does not publish dream permissions yet");
	assert.equal(dreamingIdentity(me, state), me);
	const concurrent = await dreamBegin.execute({ project: "beta" }, notesToolContext(me, "/work/alpha"), state);
	assert.ok(!concurrent.ok && concurrent.error.code === "already_dreaming");
	assert.equal(state.pending, pending);

	abandonDream(state);
	const newer = dreamBegin.execute({ project: "beta" }, notesToolContext(me, "/work/alpha"), state);
	const newerPending = state.pending;
	assert.ok(newerPending && newerPending.generation > pending.generation);
	const cancelled = await old;
	assert.ok(!cancelled.ok && cancelled.error.code === "cancelled");
	const refused = await dreamBegin.execute({}, notesToolContext(me, "/work/alpha"), {});
	assert.ok(!refused.ok && refused.error.code === "already_dreaming");
	const begun = await newer;
	assert.ok(begun.ok);
	assert.equal(state.project, "beta");
	assert.equal(state.pending, undefined);
	assert.ok((await dreamEnd.execute({}, me, state)).ok);
});

test("a thrown scan releases pending ownership before propagating the defect", async (t) => {
	const { home, as } = fixture(t);
	const state: DreamState = {};
	const sentinel = new TypeError("scan defect");
	const original = fs.readdir;
	t.mock.method(fs, "readdir", async (...args: Parameters<typeof fs.readdir>) => {
		if (args[0] === join(home, "project", "alpha")) throw sentinel;
		return original(...args);
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	await assert.rejects(dreamBegin.execute({}, notesToolContext(as("s", "alpha"), "/work/alpha"), state), error => error === sentinel);
	assert.equal(state.pending, undefined);
	assert.equal(state.project, undefined);
	assert.equal(state.release, undefined);
	t.mock.restoreAll();
	syncBuiltinESMExports();
	assert.ok((await dreamBegin.execute({}, notesToolContext(as("s", "alpha"), "/work/alpha"), state)).ok, "the same state can retry after a failed scan");
	assert.ok((await dreamEnd.execute({}, as("s", "alpha"), state)).ok);
});

test("baseline failure releases pending ownership and permits a retry", async (t) => {
	const { home, as } = fixture(t);
	const me = as("s", "alpha");
	const state: DreamState = {};
	writeFileSync(join(home, ".git"), "not a Git repository");
	const failed = await dreamBegin.execute({}, notesToolContext(me, "/work/alpha"), state);
	assert.ok(!failed.ok && failed.error.code === "audit_failed");
	assert.equal(state.pending, undefined);
	assert.equal(state.project, undefined);
	assert.equal(state.release, undefined);
	const ended = await dreamEnd.execute({}, me, state);
	assert.ok(!ended.ok && ended.error.code === "not_dreaming");
	rmSync(join(home, ".git"));
	assert.ok((await dreamBegin.execute({}, notesToolContext(me, "/work/alpha"), state)).ok);
	assert.ok((await dreamEnd.execute({}, me, state)).ok);
});

test("dream_begin reports the stored access, and dream reads do not refresh it", async (t) => {
	const { home, as } = fixture(t);
	const me = as("s", "alpha");
	const state: DreamState = {};
	const old = "2026-01-01T08:00:00.000+08:00";
	writeFileSync(join(home, "project", "alpha", "stale.md"), `---\norigin: self\ncreatedAt: ${old}\nupdatedAt: ${old}\nlastAccessed: ${old}\naccessCount: 0\n---\n\nbody`);

	const first = await dreamBegin.execute({}, notesToolContext(me, "/work/alpha"), state);
	assert.ok(first.ok);
	const row = first.data.files[0]!;
	assert.equal(row.address, "@projects/alpha/stale.md");
	assert.equal(Date.parse(row.last_accessed), Date.parse(old), "the dream shows the pre-dream access");
	assert.ok(dreamBegin.render(first).includes(` | accessed ${row.last_accessed}`));
	const read = await notesRead.execute({ address: "@project/stale" }, notesToolContext(dreamingIdentity(me, state), "/work/alpha"));
	assert.ok(read.ok && read.data.text === "body");
	const during = (await createNotesStore(me).list({ glob: "@project/**" }))[0]!;
	assert.equal(during.meta.lastAccessed, Date.parse(old));
	assert.equal(during.meta.accessCount, 0, "dream reads leave storage untouched");
	assert.ok((await dreamEnd.execute({}, me, state)).ok);

	const second = await dreamBegin.execute({}, notesToolContext(me, "/work/alpha"), state);
	assert.ok(second.ok);
	assert.equal(second.data.files[0]!.last_accessed, row.last_accessed, "a later dream sees the same pre-dream access");
	assert.ok((await dreamEnd.execute({}, me, state)).ok);

	assert.ok((await notesRead.execute({ address: "@project/stale" }, notesToolContext(me, "/work/alpha"))).ok);
	const after = (await createNotesStore(me).list({ glob: "@project/**" }))[0]!;
	assert.equal(after.meta.accessCount, 1, "ordinary reads still stamp storage");
	const third = await dreamBegin.execute({}, notesToolContext(me, "/work/alpha"), state);
	assert.ok(third.ok);
	assert.equal(Date.parse(third.data.files[0]!.last_accessed), after.meta.lastAccessed);
	assert.ok(after.meta.lastAccessed > Date.parse(old));
	assert.ok((await dreamEnd.execute({}, me, state)).ok);
});

test("dream_begin bounds the complete rendered snapshot, not JSON", async (t) => {
	const { as } = fixture(t);
	const me = as("s", "alpha"), state: DreamState = {};
	t.after(() => abandonDream(state));
	const store = createNotesStore(me);
	for (let i = 0; i < 120; i++) await store.write(`@project/note-${i}`, "body", { description: "\\".repeat(160) });
	const result = await dreamBegin.execute({}, notesToolContext(me, "/work/alpha"), state);
	assert.ok(result.ok);
	const text = dreamBegin.render(result);
	assert.ok(Buffer.byteLength(text) <= TOOL_OUTPUT_MAX_BYTES);
	assert.ok(Buffer.byteLength(JSON.stringify(result.data)) > TOOL_OUTPUT_MAX_BYTES, "JSON is not charged");
	assert.ok(result.data.more > 0);
	assert.equal(result.data.files.length + result.data.more, 120);
	assert.match(text, /^dreaming over alpha \(baseline [0-9a-f]+, project_root \/work\/alpha\)/);
	assert.match(text, /more matching notes omitted/);
});

test("dream_begin rejects conflicting or invalid directory arguments before locking", async (t) => {
	const { home, as } = fixture(t);
	const me = as("s", "alpha");
	const context = notesToolContext(me, home);
	const state: DreamState = {};
	const file = join(home, "file");
	writeFileSync(file, "not a directory");
	for (const [params, code] of [
		[{ project: "alpha", cwd: home }, "invalid_params"],
		[{ cwd: join(home, "missing") }, "invalid_cwd"],
		[{ cwd: file }, "invalid_cwd"],
	] as const) {
		const result = await dreamBegin.execute(params, context, state);
		assert.ok(!result.ok && result.error.code === code);
		assert.deepEqual(state, {});
		assert.equal(existsSync(join(home, ".dream.lock.sqlite")), false);
	}
	assert.ok((await dreamBegin.execute({}, context, state)).ok);
	const already = await dreamBegin.execute({ project: "alpha", cwd: file }, context, state);
	assert.ok(!already.ok && already.error.code === "already_dreaming");
	assert.ok((await dreamEnd.execute({}, me, state)).ok);
});

test("dream_begin refuses an unknown project", async (t) => {
	const { as } = fixture(t);
	const state: DreamState = {};
	assert.equal((await dreamBegin.execute({ project: "nope" }, notesToolContext(as("s", "alpha"), "/work/alpha"), state)).ok, false);
	assert.equal(state.project, undefined);
});

test("dream_forget resolves address aliases before authorizing deletion", async (t) => {
	const { home, as } = fixture(t);
	const alpha = as("alpha-session", "alpha");
	await createNotesStore(alpha).write("@project/precious", "keep alpha");
	await createNotesStore(alpha).update("@project/precious", undefined, { crumpled: true });
	await createNotesStore(alpha).write("local", "keep alpha session");
	await createNotesStore(alpha).update("local", undefined, { crumpled: true });
	await createNotesStore(as("beta-session", "beta")).write("@project/trash", "delete beta");
	await createNotesStore(as("beta-session", "beta")).update("@project/trash", undefined, { crumpled: true });

	const state: DreamState = {};
	assert.ok((await dreamBegin.execute({ project: "beta" }, notesToolContext(alpha, "/work/alpha"), state)).ok);
	for (const address of ["@projects/alpha/precious", "@project/precious", "local"]) {
		const refused = await dreamForget.execute({ address }, alpha, state);
		assert.equal(refused.ok, false, `${address} is outside the beta dream`);
		assert.ok(!refused.ok && refused.error.code === "invalid_scope");
	}
	assert.equal(await createNotesStore(alpha).read("@project/precious").then(note => note?.body), "keep alpha");
	assert.equal(await createNotesStore(alpha).read("local").then(note => note?.body), "keep alpha session");
	assert.ok((await dreamForget.execute({ address: "@projects/beta/trash" }, alpha, state)).ok, "the named note in the dreamed project remains deletable");
	assert.equal(existsSync(join(home, "project", "beta", "trash.md")), false);
	assert.ok((await dreamEnd.execute({}, alpha, state)).ok);
});

test("named-project mutation receipts carry their project metadata and fit their own schemas", async (t) => {
	const { home, as } = fixture(t);
	// A same-basename checkout makes the dreamed notebook carry a sibling hint.
	mkdirSync(join(home, "project", "beta-1"), { recursive: true });
	writeFileSync(join(home, "project", "beta-1", ".project"), JSON.stringify({ id: "host/two/beta", path: "/work/two/beta" }));
	const me = as("now", "alpha");
	const state: DreamState = {};
	const ident = () => notesToolContext(dreamingIdentity(me, state), "/work/alpha");

	assert.equal((await notesWrite.execute({ address: "@projects/beta-1/rule", content: "x" }, ident())).ok, false, "named projects stay read-only outside a dream");
	const begun = await dreamBegin.execute({ project: "beta-1" }, notesToolContext(me, "/work/alpha"), state);
	assert.ok(begun.ok);
	const header = dreamBegin.render(begun);
	assert.match(header, /^dreaming over beta-1 \(baseline [0-9a-f]+, project_root \/work\/two\/beta\)\n  Same-basename projects: beta \(\/work\/beta\)\n/);
	assert.doesNotMatch(header, /\(project_root/, "rows never repeat the header's project context");

	const written = await notesWrite.execute({ address: "@projects/beta-1/rule", content: "merged" }, ident());
	assert.ok(written.ok);
	assert.equal(written.data.project_root, "/work/two/beta");
	assert.deepEqual(written.data.project_siblings, [{ name: "beta", path: "/work/beta" }]);

	const updated = await notesUpdate.execute({ address: "@projects/beta-1/rule", edits: [{ oldText: "merged", newText: "done" }] }, ident());
	assert.ok(updated.ok);
	assert.equal(updated.data.project_root, "/work/two/beta");
	assert.deepEqual(updated.data.project_siblings, [{ name: "beta", path: "/work/beta" }]);

	assert.ok((await notesUpdate.execute({ address: "@projects/beta-1/rule", crumpled: true }, ident())).ok);
	const forgotten = await dreamForget.execute({ address: "@projects/beta-1/rule" }, me, state);
	assert.ok(forgotten.ok);
	assert.equal(forgotten.data.project_root, "/work/two/beta");
	assert.deepEqual(forgotten.data.project_siblings, [{ name: "beta", path: "/work/beta" }]);
	assert.ok((await dreamEnd.execute({}, me, state)).ok);
});

test("a killed dream releases its lock without blocking project claims or note writes", { timeout: 20_000 }, async t => {
	const { as } = fixture(t);
	const script = `
		import { dreamBegin } from ${JSON.stringify(new URL("../src/tools/dream.js", import.meta.url).href)};
		import { notesToolContext } from ${JSON.stringify(new URL("../src/tools/notes-context.js", import.meta.url).href)};
		globalThis.dream = {};
		const result = await dreamBegin.execute({}, notesToolContext(JSON.parse(process.argv[1]), "/work/alpha"), globalThis.dream);
		if (!result.ok) throw new Error(result.error.message);
		process.send("open");
		setInterval(() => {}, 60000);
	`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(as("child", "alpha"))], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
	t.after(() => { child.kill("SIGKILL"); });
	const exit = once(child, "exit");
	assert.equal(await Promise.race([once(child, "message").then(([message]) => message), exit]), "open");
	const next = as("next", "beta");
	const state: DreamState = {};
	const refused = await dreamBegin.execute({}, notesToolContext(next, "/work/alpha"), state);
	assert.ok(!refused.ok && refused.error.code === "already_dreaming");
	assert.equal(projectKey("/work/another", next.home), "another");
	await createNotesStore(next).write("@project/live", "still writable");

	assert.ok(child.kill("SIGKILL"));
	assert.deepEqual(await exit, [null, "SIGKILL"]);
	assert.ok((await dreamBegin.execute({}, notesToolContext(next, "/work/alpha"), state)).ok);
	assert.equal((await createNotesStore(next).read("@project/live"))?.body, "still writable");
	assert.ok((await dreamEnd.execute({}, next, state)).ok);
});

test("a notes-home lock prevents interleaved dream Git audits", async (t) => {
	const { home, as } = fixture(t);
	const alpha = as("alpha-session", "alpha"), beta = as("beta-session", "beta");
	await createNotesStore(alpha).write("@project/note", "before alpha");
	await createNotesStore(beta).write("@project/note", "before beta");
	// A crashed project claim may leave a staged marker. Neither it nor the lock DB belongs in Git.
	const staged = mkdtempSync(join(home, ".project-pending-"));
	writeFileSync(join(staged, ".project"), "{}");
	projectKey("/work/another", home);
	const alphaState: DreamState = {}, betaState: DreamState = {};
	const begun = await dreamBegin.execute({ project: "alpha" }, notesToolContext(alpha, "/work/alpha"), alphaState);
	assert.ok(begun.ok);
	assert.ok((await notesWrite.execute({ address: "@project/note", content: "after alpha" }, notesToolContext(dreamingIdentity(alpha, alphaState), "/work/alpha"))).ok);

	const refused = await dreamBegin.execute({ project: "beta" }, notesToolContext(beta, "/work/alpha"), betaState);
	assert.equal(refused.ok, false, "a different project cannot share the home's Git audit");
	assert.ok(!refused.ok && refused.error.code === "already_dreaming");
	assert.deepEqual(betaState, {}, "a refused dream publishes no state");
	assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: home, encoding: "utf8" }).trim(), begun.data.baseline, "a refused begin creates no baseline");

	const ended = await dreamEnd.execute({}, alpha, alphaState);
	assert.ok(ended.ok && ended.data.commit !== undefined);
	assert.notEqual(ended.data.commit, begun.data.baseline);
	for (const commit of [begun.data.baseline, ended.data.commit]) {
		assert.equal(execFileSync("git", ["ls-tree", "--name-only", commit], { cwd: home, encoding: "utf8" }), "project\n");
	}
	const changed = execFileSync("git", ["show", "--format=", "--name-only", ended.data.commit], { cwd: home, encoding: "utf8" });
	assert.match(changed, /project\/alpha\/note\.md/);
	assert.doesNotMatch(changed, /project\/beta\/note\.md/);
	assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: home, encoding: "utf8" }), "");
	assert.ok((await dreamBegin.execute({ project: "beta" }, notesToolContext(beta, "/work/alpha"), betaState)).ok, "the next dream can start after the home lock is released");
	assert.ok((await dreamEnd.execute({}, beta, betaState)).ok);
});
