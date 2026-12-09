import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Check } from "typebox/value";
import { createNotesStore, effectiveNotePolicy, NoteError, type NoteErrorCode, type NotesIdentity } from "../src/notes/index.js";
import { parseNote } from "../src/notes/frontmatter.js";
import { DEFAULT_BOOT_TOOL_NAMES, loadNotesSnapshot, notesList, notesRead, notesToolContext, notesUpdate, notesWrite, renderBootBlock } from "../src/index.js";
import type { Outcome } from "../src/result.js";
import { wireResult } from "../src/tools/result.js";

function fixture(t: test.TestContext) {
	const home = mkdtempSync(join(tmpdir(), "note-policy-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const identity: NotesIdentity = { home, sessionId: "session-a", projectKey: "project-12345678", agent: "root", model: "test-model" };
	return { home, identity, notes: createNotesStore(identity), context: notesToolContext(identity, home), file: (path: string) => join(home, "pi/session/session-a", path) };
}

function data<T>(outcome: Outcome<T>): T {
	if (!outcome.ok) assert.fail(JSON.stringify(outcome.error));
	return outcome.data;
}
const refused = (code: NoteErrorCode) => (error: unknown) => error instanceof NoteError && error.code === code;

async function fillPins(notes: ReturnType<typeof createNotesStore>, prefix = "") {
	for (const name of ["CHEATSHEET.md", "MAP.md", "one.md", "two.md", "three.md"]) {
		await notes.write(`${prefix}${name}`, `body ${name}`, { pinned: true });
	}
}

async function boot(identity: NotesIdentity) {
	return renderBootBlock({
		agentName: identity.agent, modelName: identity.model, tools: DEFAULT_BOOT_TOOL_NAMES,
		tree: { trunk: "policy-test", windows: [{ shortName: "root", isCurrent: true }] },
		notes: await loadNotesSnapshot(identity, Date.now()),
	}).split("YOUR NOTES\n──────────")[1]!;
}

test("frontmatter policy round-trips without materializing defaults; arbitrary extras survive", async t => {
	const { notes, file } = fixture(t);
	await notes.write("MAP", "index");
	const defaults = (await notes.read("MAP"))!.meta;
	assert.equal(defaults.pinned, undefined);
	assert.deepEqual(effectiveNotePolicy(defaults, "MAP.md"), { pinned: false, budget: 8192, readonly: false });
	assert.deepEqual(effectiveNotePolicy(defaults, "CHEATSHEET.md"), { pinned: true, budget: 4096, readonly: false });
	assert.equal(effectiveNotePolicy(defaults, "nested/MAP.md").pinned, false);
	writeFileSync(file("MAP.md"), readFileSync(file("MAP.md"), "utf8").replace("\n---\n\n", "\npinned: false\nbudget: 3000\nreadonly: true\ncustom: {\"nested\":[1,\"two\"]}\n---\n\n"));
	const meta = (await notes.read("MAP"))!.meta;
	assert.deepEqual(effectiveNotePolicy(meta, "MAP.md"), { pinned: false, budget: 3000, readonly: true });
	await notes.update("MAP", [{ oldText: "index", newText: "new index" }], { readonly: false });
	const persisted = parseNote(readFileSync(file("MAP.md"), "utf8"));
	assert.equal(persisted.meta.pinned, false);
	assert.equal(persisted.meta.budget, 3000);
	assert.equal(persisted.meta.readonly, false);
	assert.deepEqual(persisted.meta.custom, { nested: [1, "two"] });
	assert.equal(persisted.body, "new index");
});

test("default budgets distinguish root CHEATSHEET from ordinary notes, independently of pinning", async t => {
	const { context, notes } = fixture(t);
	for (const [address, budget, pinned] of [
		["MAP", 8192, undefined],
		["CHEATSHEET", 4096, undefined],
		["ordinary", 8192, undefined],
		["custom-pin", 8192, true],
		["nested/MAP", 8192, undefined],
		["nested/CHEATSHEET", 8192, undefined],
	] as const) {
		const written = data(await notesWrite.execute({ address, content: "body", pinned }, context));
		assert.equal(written.budget, budget, address);
		assert.equal((await notes.read(address))!.meta.budget, undefined, "defaults stay implicit");
	}
	await notes.write("ordinary", "replacement", { budget: 1234 });
	await notes.write("ordinary", "another replacement");
	assert.equal(data(await notesRead.execute({ address: "ordinary" }, context)).metadata.budget, 1234);
});

test("tools reject budget overrides, enforce UTF-8 byte warnings, and wrap warnings in <notesoup:warning>", async t => {
	const { context, notes, file } = fixture(t);
	for (const tool of [notesWrite, notesUpdate]) {
		const required = tool === notesWrite ? { address: "x", content: "body" } : { address: "x" };
		assert.equal(Check(tool.parameters, { ...required, pinned: false, readonly: true }), true);
		for (const invalid of [{ pinned: "false" }, { readonly: 1 }, { budget: 100 }, { budget: 0 }]) {
			assert.equal(Check(tool.parameters, { ...required, ...invalid }), false);
		}
	}
	// Frontmatter / store budget override still works: 2 astral chars = 8 UTF-8 bytes.
	await notes.write("custom", "😀".repeat(2), { budget: 8, pinned: true, readonly: true });
	const written = await notesWrite.execute({ address: "custom", content: "😀".repeat(2), pinned: true, readonly: false }, context);
	assert.equal("outputSchema" in notesWrite, false);
	assert.deepEqual(data(written).warnings, [], "8 UTF-8 bytes fit within budget 8");
	assert.equal(data(written).budget, 8);
	assert.match(notesWrite.render(written), /^overwrote custom\.md \| pinned \| budget 8$/);
	const updated = await notesUpdate.execute({ address: "custom", edits: [{ oldText: "😀".repeat(2), newText: "😀".repeat(3) }] }, context);
	assert.equal("outputSchema" in notesUpdate, false);
	assert.equal(data(updated).warnings.length, 1);
	assert.match(notesUpdate.render(updated), /<notesoup:warning>note body is 12 bytes \(budget 8\); boot truncates it to budget — trim, split, or unpin\.<\/notesoup:warning>/);
	assert.equal((await notes.read("custom"))!.body, "😀".repeat(3), "over budget saves the entire body");

	const read = await notesRead.execute({ address: "custom", max_chars: 10 }, context);
	assert.equal(Check(notesRead.outputSchema, wireResult(read)), true);
	assert.deepEqual({ pinned: data(read).metadata.pinned, budget: data(read).metadata.budget, readonly: data(read).metadata.readonly }, { pinned: true, budget: 8, readonly: false });
	assert.match(notesRead.render(read), /pinned true \| budget 8 \| readonly false/);
	assert.match(notesRead.render(read), /<notesoup:warning>note body is 12 bytes \(budget 8\)/);
	const list = await notesList.execute({}, context);
	assert.equal("outputSchema" in notesList, false);
	assert.equal(data(list).files[0]!.pinned, true);
	assert.match(notesList.render(list), /custom\.md \| pinned \| budget 8 \| updated/);
	assert.doesNotMatch(notesList.render(list), /readonly false/);
	assert.match(notesList.render(list), /<notesoup:warning>note body is 12 bytes \(budget 8\)/);
	const search = await notesList.execute({ query: "😀", max_matches_per_note: 1 }, context);
	assert.equal(data(search).files[0]!.budget, 8);
	assert.match(notesList.render(search), /custom\.md \| pinned \| budget 8 \| updated/);
	assert.doesNotMatch(notesList.render(search), /readonly false/);
	assert.match(notesList.render(search), /<notesoup:warning>note body is 12 bytes \(budget 8\)/);

	await notes.write("unpinned-over", "x".repeat(8193));
	const overflow = await notesRead.execute({ address: "unpinned-over" }, context);
	assert.match(notesRead.render(overflow), /<notesoup:warning>note body is 8193 bytes \(budget 8192\); trim or split it\.<\/notesoup:warning>/);

	const larger = await notes.update("custom", undefined, { budget: 16, pinned: false });
	assert.deepEqual(larger.warnings, []);
	assert.equal(larger.change.kind, "metadata");
	const before = readFileSync(file("custom.md"), "utf8");
	// Runtime JavaScript callers bypass schemas; the real store still validates before saving.
	for (const invalid of [{ pinned: "false" }, { budget: null }, { readonly: "yes" }]) {
		// @ts-expect-error intentionally malformed runtime input
		await assert.rejects(() => notes.update("custom", undefined, invalid), refused("invalid_policy"));
		assert.equal(readFileSync(file("custom.md"), "utf8"), before);
	}
	writeFileSync(file("custom.md"), before.replace("budget: 16", "budget: -1"));
	const badFrontmatter = await notesRead.execute({ address: "custom" }, context);
	assert.equal(badFrontmatter.ok, false);
	if (!badFrontmatter.ok) assert.equal(badFrontmatter.error.code, "invalid_policy");
});

test("readonly is a soft lock: all mutations require explicit unlock, reads still stamp access", async t => {
	const { notes, file, identity } = fixture(t);
	await notes.write("locked", "body", { readonly: true });
	const before = readFileSync(file("locked.md"), "utf8");
	for (const change of [
		() => notes.write("locked", "overwrite"),
		() => notes.update("locked", [{ oldText: "body", newText: "edit" }]),
		() => notes.update("locked", undefined, { crumpled: true }),
		() => notes.update("locked", undefined, { pinned: true }),
		() => notes.update("locked", undefined, { budget: 3000 }),
		() => notes.rename("locked", "moved"),
	]) {
		await assert.rejects(change, refused("readonly"));
		assert.equal(readFileSync(file("locked.md"), "utf8"), before);
	}
	assert.equal((await notes.read("locked"))!.body, "body", "soft lock does not prohibit reads");
	assert.equal(readFileSync(file("locked.md"), "utf8"), before, "reading a note leaves disk bytes untouched");
	await notes.update("locked", undefined, { readonly: false });
	await notes.update("locked", [{ oldText: "body", newText: "edit" }], { readonly: true });
	await notes.update("locked", [{ oldText: "edit", newText: "unlocked and moved" }], { readonly: false, renameTo: "moved", crumpled: true });
	await notes.write("moved", "locked again", { readonly: true });
	await notes.write("moved", "explicit overwrite", { readonly: false });
	assert.equal((await notes.read("moved"))!.body, "explicit overwrite");
	await notes.update("moved", undefined, { crumpled: true, readonly: true });
	await notes.write("source", "source body");
	await assert.rejects(() => notes.rename("source", "moved"), refused("readonly"));
	await notes.update("source", undefined, { renameTo: "moved", readonly: false });
	assert.equal((await notes.read("moved"))!.body, "source body");
	await notes.update("moved", undefined, { crumpled: true, readonly: true });
	const dream = createNotesStore({ ...identity, dreaming: identity.projectKey });
	await assert.rejects(() => dream.forget("moved"), refused("readonly"));
	await dream.update("moved", undefined, { readonly: false });
	await dream.forget("moved");
});

test("five-pin cap includes defaults per notebook, and failed writes/restores/moves do not mutate", async t => {
	const { notes, file } = fixture(t);
	await fillPins(notes);
	await fillPins(notes, "@project/");
	await assert.rejects(() => notes.write("sixth", "six", { pinned: true }), refused("pin_limit"));
	assert.equal(await notes.read("sixth"), undefined);
	await notes.write("ordinary", "not pinned");
	const ordinary = readFileSync(file("ordinary.md"), "utf8");
	await assert.rejects(() => notes.update("ordinary", undefined, { pinned: true }), refused("pin_limit"));
	assert.equal(readFileSync(file("ordinary.md"), "utf8"), ordinary);
	await notes.update("three", undefined, { crumpled: true });
	await notes.write("sixth", "six", { pinned: true });
	const crumpled = readFileSync(file("three.md"), "utf8");
	await assert.rejects(() => notes.update("three", undefined, { crumpled: false }), refused("pin_limit"));
	await assert.rejects(() => notes.write("three", "restore"), refused("pin_limit"));
	assert.equal(readFileSync(file("three.md"), "utf8"), crumpled);
	await assert.rejects(() => notes.rename("sixth", "@project/sixth"), refused("pin_limit"));
	assert.equal(await notes.read("@project/sixth"), undefined);
	assert.equal((await notes.read("sixth"))!.body, "six");
	await notes.rename("sixth", "renamed"); // same notebook, no additional pin
	await notes.update("three", undefined, { crumpled: false, pinned: false });
	await notes.update("renamed", undefined, { renameTo: "@project/moved-unpinned", pinned: false });
	await notes.update("MAP", undefined, { pinned: false });
	await notes.write("replacement", "replacement", { pinned: true });
	assert.equal((await notes.list()).filter(row => row.scope === "session" && effectiveNotePolicy(row.meta, row.path).pinned).length, 4);
});

test("pin admission serializes across store instances without blocking reads or opposite-direction moves", async t => {
	const { notes, identity } = fixture(t);
	const other = createNotesStore(identity);
	for (let n = 0; n < 4; n++) await notes.write(`pin-${n}`, "pin", { pinned: true });
	const admission = await Promise.allSettled([
		notes.write("first", "one", { pinned: true }),
		other.write("second", "two", { pinned: true }),
		notes.list(), other.read("pin-0"),
	]);
	assert.equal(admission.slice(0, 2).filter(result => result.status === "fulfilled").length, 1);
	const failure = admission.slice(0, 2).find(result => result.status === "rejected");
	assert.ok(failure?.status === "rejected" && refused("pin_limit")(failure.reason));
	await notes.write("@project/from-project", "project");
	await notes.write("from-session", "session");
	await Promise.all([
		notes.rename("from-session", "@project/to-project"),
		other.rename("@project/from-project", "to-session"),
	]);
	assert.equal((await notes.read("@project/to-project"))!.body, "session");
	assert.equal((await notes.read("to-session"))!.body, "project");
});

test("moves resolve absent policy at the new path, preserving explicit false/true", async t => {
	const { notes, file } = fixture(t);
	await notes.write("CHEATSHEET", "default");
	await notes.rename("CHEATSHEET", "ordinary");
	assert.deepEqual(effectiveNotePolicy((await notes.read("ordinary"))!.meta, "ordinary.md"), { pinned: false, budget: 8192, readonly: false });
	await notes.rename("ordinary", "CHEATSHEET");
	assert.equal(effectiveNotePolicy((await notes.read("CHEATSHEET"))!.meta, "CHEATSHEET.md").pinned, true);
	assert.equal(parseNote(readFileSync(file("CHEATSHEET.md"), "utf8")).meta.pinned, undefined);
	await notes.update("CHEATSHEET", undefined, { pinned: false, renameTo: "MAP" });
	assert.equal(effectiveNotePolicy((await notes.read("MAP"))!.meta, "MAP.md").pinned, false);
	await notes.update("MAP", undefined, { pinned: true, renameTo: "explicit" });
	assert.equal(effectiveNotePolicy((await notes.read("explicit"))!.meta, "explicit.md").pinned, true);
	for (let n = 0; n < 4; n++) await notes.write(`extra-${n}`, "pin", { pinned: true });
	await notes.write("candidate", "candidate");
	await assert.rejects(() => notes.rename("candidate", "CHEATSHEET"), refused("pin_limit"));
	assert.equal((await notes.read("candidate"))!.body, "candidate");
	await notes.update("candidate", undefined, { renameTo: "CHEATSHEET", pinned: false });
	assert.equal(effectiveNotePolicy((await notes.read("CHEATSHEET"))!.meta, "CHEATSHEET.md").pinned, false);
});

test("boot uses metadata pins, truncates over-budget pins at byte budget with outside warning, and names legacy over-cap omissions", async t => {
	const { identity, notes, file, context } = fixture(t);
	const body = "# Default rules\n\n- first rule\n  - nested rule\n\n```ts\n  const value = 1;\n```";
	await notes.write("CHEATSHEET", body);
	await notes.write("MAP", "# Unpinned map\nMAP_NOT_INJECTED", { pinned: false });
	// 5 emojis (20 bytes) + 12 ASCII chars = 32 bytes; budget 10 bytes fits 2 emojis (8 bytes, 2 chars).
	await notes.write("custom", "😀".repeat(5) + "TAIL_IS_HERE", { pinned: true, budget: 10 });
	await notes.write("nested/MAP", "# Nested map\nNESTED_NOT_INJECTED");
	await notes.write("roomy", "R".repeat(3000), { pinned: true, budget: 3000 });
	let rendered = await boot(identity);
	const pinned = `── CHEATSHEET.md ──\n\n${body}\n\n── end of note ──`;
	assert.ok(rendered.includes(pinned), "the pinned note retains its exact Markdown indentation");
	assert.ok(rendered.indexOf(pinned) < rendered.indexOf("── custom.md ──"));
	const customWarning = "<notesoup:warning>note body is 32 bytes (budget 10); boot truncates it to budget — trim, split, or unpin.</notesoup:warning>";
	const customBlock = `${customWarning}\n── custom.md ──\n\n${"😀".repeat(2)}\n\n[truncated at 2/17; offset_chars=2]\n\n── end of note ──`;
	assert.ok(rendered.includes(customBlock), "warning sits outside the note frame and body truncates cleanly on a code-point boundary");
	assert.equal(rendered.includes("TAIL_IS_HERE"), false, "overflow tail is truncated in boot");
	const resumed = data(await notesRead.execute({ address: "custom", offset_chars: 2 }, context));
	assert.equal(resumed.text, "😀".repeat(3) + "TAIL_IS_HERE", "offset_chars resumes cleanly from the exact truncated code point");
	assert.ok(rendered.includes("R".repeat(3000)));
	assert.equal(rendered.includes("MAP_NOT_INJECTED"), false);
	assert.equal(rendered.includes("NESTED_NOT_INJECTED"), false);
	assert.match(rendered, /MAP.md ·/); // explicit false gets a normal recent seat

	await notes.write("a", "body a", { pinned: true });
	await notes.write("b", "😀", { pinned: true, budget: 2 }); // first char exceeds budget
	await notes.write("z", "OMITTED_PIN_BODY");
	writeFileSync(file("z.md"), readFileSync(file("z.md"), "utf8").replace("\n---\n\n", "\npinned: true\n---\n\n"));
	rendered = await boot(identity);
	assert.ok(rendered.includes("── b.md ──\n\n[truncated at 0/1; offset_chars=0]\n\n── end of note ──"), "zero-char cut emits clean marker without leading blank lines");
	assert.match(rendered, /<notesoup:warning>only 5 pinned notes per notebook are injected; omitted pins: z.md/);
	assert.equal(rendered.includes("OMITTED_PIN_BODY"), false);
});

test("MAP.md is an ordinary note by default while CHEATSHEET.md stays the one default pin", async t => {
	const { notes, context } = fixture(t);
	await notes.write("MAP", "legacy hand-written index");
	await notes.write("CHEATSHEET", "rules");
	const map = (await notes.read("MAP"))!.meta;
	const cheatsheet = (await notes.read("CHEATSHEET"))!.meta;
	assert.deepEqual(effectiveNotePolicy(map, "MAP.md"), { pinned: false, budget: 8192, readonly: false });
	assert.deepEqual(effectiveNotePolicy(cheatsheet, "CHEATSHEET.md"), { pinned: true, budget: 4096, readonly: false });
	await notes.rename("MAP", "moved-map");
	assert.deepEqual(effectiveNotePolicy((await notes.read("moved-map"))!.meta, "moved-map.md"), { pinned: false, budget: 8192, readonly: false });
	const listed = data(await notesList.execute({}, context));
	assert.equal(listed.files.find(file => file.address === "CHEATSHEET.md")?.pinned, true);
	assert.equal(listed.files.find(file => file.address === "moved-map.md")?.pinned, false, "MAP.md keeps no special role after a move");
});

test("description normalizes to one line, persists, renders in read and list, and clears on empty", async t => {
	const { identity, notes, file, context } = fixture(t);
	const written = await notesWrite.execute({ address: "described", content: "body", description: "  first\n\tsecond   third  " }, context);
	assert.equal(written.ok, true);
	assert.equal((await notes.read("described"))!.meta.description, "first second third");
	assert.match(readFileSync(file("described.md"), "utf8"), /^description: "first second third"$/m);
	const read = data(await notesRead.execute({ address: "described" }, context));
	assert.equal(read.metadata.description, "first second third");
	assert.equal("description" in read.metadata.extra, false, "description is normalized metadata, not an extra");
	assert.match(notesRead.render(await notesRead.execute({ address: "described" }, context)), /description first second third/);
	const listed = data(await notesList.execute({}, context));
	assert.equal(listed.files.find(file => file.address === "described.md")?.description, "first second third");
	assert.match(notesList.render(await notesList.execute({}, context)), /described\.md — first second third/);

	// Omitting description on an edit keeps it; providing the same one is a valid no-op.
	await notes.update("described", [{ oldText: "body", newText: "body two" }]);
	assert.equal((await notes.read("described"))!.meta.description, "first second third");
	const unchanged = data(await notesUpdate.execute({ address: "described", description: "first second third" }, context));
	assert.equal(unchanged.change_kind, "none");
	const changed = data(await notesUpdate.execute({ address: "described", description: "now this" }, context));
	assert.equal(changed.change_kind, "metadata", "description alone is an operation");
	assert.equal((await notes.read("described"))!.meta.description, "now this");

	// An empty value clears the key; a whitespace-only value is empty too.
	await notesUpdate.execute({ address: "described", description: "  \n\t " }, context);
	assert.equal((await notes.read("described"))!.meta.description, undefined);
	assert.equal(/^description:/m.test(readFileSync(file("described.md"), "utf8")), false);

	// Exactly 160 code points saves cleanly; over 160 saves with a warning and truncates in boot.
	const exact = await notesWrite.execute({ address: "max", content: "body", description: "😀".repeat(160) }, context);
	assert.equal(exact.ok, true);
	assert.deepEqual(data(exact).warnings, [], "160 astral code points fit without warning");
	assert.equal((await notes.read("max"))!.meta.description, "😀".repeat(160), "160 astral code points fit");

	const tooLong = "😀".repeat(161);
	const writtenLong = await notesWrite.execute({ address: "too-long", content: "body", description: tooLong }, context);
	assert.equal(writtenLong.ok, true);
	assert.equal(data(writtenLong).warnings.length, 1);
	assert.match(notesWrite.render(writtenLong), /<notesoup:warning>description is 161 chars \(max 160\); boot index truncates it\.<\/notesoup:warning>/);
	assert.equal((await notes.read("too-long"))!.meta.description, tooLong, "an oversized description still saves whole");

	const updatedLong = await notesUpdate.execute({ address: "described", description: tooLong }, context);
	assert.equal(updatedLong.ok, true);
	assert.equal(data(updatedLong).warnings.length, 1);
	assert.match(notesUpdate.render(updatedLong), /<notesoup:warning>description is 161 chars \(max 160\); boot index truncates it\.<\/notesoup:warning>/);
	assert.equal((await notes.read("described"))!.meta.description, tooLong);

	const readLong = await notesRead.execute({ address: "too-long" }, context);
	assert.equal(data(readLong).warnings.length, 1);
	assert.match(notesRead.render(readLong), /<notesoup:warning>description is 161 chars \(max 160\)/);
	const listLong = await notesList.execute({ glob: "too-long.md" }, context);
	assert.equal(data(listLong).files[0]?.warnings.length, 1);
	assert.match(notesList.render(listLong), /<notesoup:warning>description is 161 chars \(max 160\)/);

	const renderedLong = await boot(identity);
	assert.ok(renderedLong.includes(`${"😀".repeat(160)}…`), "boot index truncates saved over-160 descriptions");
	assert.equal(renderedLong.includes(tooLong), false);

	const shortened = await notesUpdate.execute({ address: "described", description: "short again" }, context);
	assert.deepEqual(data(shortened).warnings, [], "shortening the description clears the warning");
});

test("boot auto-indexes unpinned notes newest first with description, fallback title, and pinned/crumpled omissions", async t => {
	const { identity, notes } = fixture(t);
	await notes.write("CHEATSHEET", "rules");
	await notes.write("described", "body", { description: "when to open this" });
	await notes.write("heading", "# Heading title\nbody");
	await notes.write("plain", "first line only\nsecond line");
	await notes.write("hidden", "PINNED_BODY", { pinned: true });
	await notes.write("gone", "CRUMPLED_BODY");
	await notes.update("gone", undefined, { crumpled: true });
	const rendered = await boot(identity);
	assert.equal(rendered.includes("recent"), false, "the old recent label is gone");
	assert.match(rendered, /^── index ──$/m, "the index follows pinned pages under one subheader");
	assert.match(rendered, /^plain\.md · just now — first line only$/m);
	assert.match(rendered, /^heading\.md · just now — Heading title$/m);
	assert.match(rendered, /^described\.md · just now — when to open this$/m);
	assert.ok(rendered.indexOf("plain.md ·") < rendered.indexOf("heading.md ·"), "newest unpinned note leads");
	assert.ok(rendered.indexOf("heading.md ·") < rendered.indexOf("described.md ·"));
	assert.equal(rendered.includes("hidden.md ·"), false, "pinned pages do not repeat in the index");
	assert.equal(rendered.includes("gone.md ·"), false, "crumpled pages do not index");
	assert.equal(rendered.includes("PINNED_BODY"), true, "pinned pages still load whole");
	assert.equal(rendered.includes("CRUMPLED_BODY"), false);

	// A shelf with no pinned pages drops the redundant subheader and still indexes.
	await notes.update("CHEATSHEET", undefined, { pinned: false, crumpled: true });
	await notes.update("hidden", undefined, { crumpled: true });
	const bare = await boot(identity);
	assert.equal(/^── index ──$/m.test(bare), false);
	assert.match(bare, /^plain\.md · just now — first line only$/m);
});

test("boot shelf index enforces entry and character caps with an explicit omission marker", async t => {
	const { identity, notes } = fixture(t);
	for (let index = 0; index < 26; index++) await notes.write(`bulk-${index}`, "body", { description: "d" });
	const entries = await boot(identity);
	assert.equal(entries.split(" · just now — d").length - 1, 25, "only 25 entries fit");
	assert.match(entries, /^… and 1 more \(use notes_list\)$/m);
	assert.equal(entries.includes("bulk-0.md ·"), false, "the oldest entry is the one left out");

	const wide = fixture(t);
	for (let index = 0; index < 25; index++) await wide.notes.write(`big-${index}`, "body", { description: `${index}`.padStart(2, "0") + "x".repeat(158) });
	const capped = await boot(wide.identity);
	const shown = capped.split("big-").length - 1;
	assert.ok(shown > 0 && shown < 25, `the character cap cuts the list (${shown} shown)`);
	assert.match(capped, /… and \d+ more \(use notes_list\)/);
	assert.equal(capped.includes("big-00.md ·"), false, "the oldest page falls past the character cap");
});

test("a hand-edited oversized description never breaks boot and is cut for display", async t => {
	const { identity, notes, file } = fixture(t);
	await notes.write("long", "body");
	const oversized = "z".repeat(200);
	writeFileSync(file("long.md"), readFileSync(file("long.md"), "utf8").replace("\n---\n\n", `\ndescription: ${oversized}\n---\n\n`));
	const snapshot = await loadNotesSnapshot(identity, Date.now());
	assert.equal(snapshot.namespaces.get("session")?.find(row => row.path === "long.md")?.meta.description, oversized, "reads tolerate a hand-edited oversize value");
	const rendered = await boot(identity);
	assert.ok(rendered.includes(`${"z".repeat(160)}…`), "display truncates at 160 code points");
	assert.equal(rendered.includes(oversized), false);
});
