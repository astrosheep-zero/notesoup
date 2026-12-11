import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { loadNotesSnapshot } from "../src/boot/snapshot.js";
import { renderBootBlock } from "../src/boot/render.js";
import { deriveThresholds, remainingBudget } from "../src/budget/policy.js";
import { HistoryRoleSchema, ToolCallStatusSchema, projectHistory } from "../src/history/history.js";
import { createNotesStore } from "../src/notes/store.js";
import type { NotesIdentity } from "../src/notes/identity.js";
import { notesWrite, notesUpdate, notesRead } from "../src/tools/notes.js";
import { notesToolContext } from "../src/tools/notes-context.js";
import { historyList, historySearch, historyRead } from "../src/tools/history.js";
import { historyRoles, paramProblem, parseIsoTimestamp, stringEnum } from "../src/tools/schema.js";
import { MAX_READ_WINDOW_CHARS, TOOL_OUTPUT_MAX_BYTES } from "../src/tools/output.js";
import { ERROR_MESSAGE_MAX_CHARS, failure, success, type OperationError, type Outcome } from "../src/result.js";
import {
	fitsResult,
	resultSchema,
	wireResult,
	readTextWindow,
	renderOutcome,
	renderTextWindow,
	structuredBytes,
	type TextWindow,
} from "../src/tools/result.js";

function identity(t: test.TestContext): NotesIdentity {
	const home = mkdtempSync(join(tmpdir(), "host-neutral-notes-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	return { home, sessionId: "explicit-session", projectKey: "explicit-12345678", agent: "explicit-agent", model: "explicit-model" };
}

/** The data of a successful outcome, or a failed assertion naming the refusal. */
function data<T>(result: Outcome<T>): T {
	assert.ok(result.ok, `expected success, got ${result.ok ? "" : JSON.stringify(result.error)}`);
	return result.data;
}

/** The refusal of a failed outcome, or a failed assertion naming the data. */
function refusal<T>(result: Outcome<T>): OperationError {
	assert.ok(!result.ok, `expected a refusal, got success ${JSON.stringify(result.ok ? result.data : null)}`);
	return result.error;
}

/** A synthetic read operation: the window is the payload, and the header counts against the budget. */
type ReadData = { header: string; window: TextWindow };
const makeData = (window: TextWindow): ReadData => ({ header: "identity, metadata, cursors, and a footer".repeat(4), window });
const renderData = (result: Outcome<ReadData>): string =>
	result.ok ? `${result.data.header}\n${renderTextWindow(result.data.window)}` : renderOutcome(result, () => "");
const read = (text: string, offset?: number, limit?: number): Outcome<ReadData> => readTextWindow(text, offset, limit, makeData, renderData, (result) => fitsResult(result, renderData));

test("shared boot uses only explicit identity, loader, captured time and logical tool bindings", async (t) => {
	const notesIdentity = identity(t);
	const openedAt = 1_700_000_000_000;
	const scopes: string[] = [];
	const snapshot = await loadNotesSnapshot(notesIdentity, openedAt, (scope) => {
		scopes.push(scope);
		if (scope === "human") throw Object.assign(new Error("unavailable"), { code: "EIO" });
		return scope === "session" ? [{ address: "checkpoint.md", path: "checkpoint.md", scope, body: "😀", sizeBytes: 4, meta: { scope, origin: "self", createdAt: openedAt, updatedAt: openedAt - 60_000, lastAccessed: openedAt, accessCount: 0 } }] : [];
	});
	assert.deepEqual(scopes, ["session", "project", "human", "agent", "model"]);
	assert.equal(snapshot.openedAt, openedAt);
	const tools = { notes: "memo_*", notesList: "memo_list", history: "archive_*", remaining: "room", wipe: "forget" };
	const block = { agentName: notesIdentity.agent, modelName: notesIdentity.model, tree: { trunk: "test", windows: [{ shortName: "root", isCurrent: false }, { shortName: "next", isCurrent: true }] }, notes: snapshot, tools };
	const rendered = renderBootBlock(block);
	assert.equal(renderBootBlock(block), rendered);
	assert.ok(rendered.includes("\ncheckpoint.md · 1m ago — 😀"), "an index entry is the locator plus the note's own first line, without indentation");
	assert.ok(rendered.includes("Try `memo_list` again"));
	assert.equal(/notes_\*|notes_list|history_\*|history_list|history_read|get_context_remaining|empty_brain/.test(rendered), false);
});

test("the shared result module bounds both surfaces and resumes by offset", () => {
	const text = `${"a".repeat(120)}😀${"b".repeat(30)}`;
	const chars = Array.from(text);

	// The requested count stops the read, and the footer states delivered/total and where to continue.
	const first = data(read(text, 0, 10));
	assert.equal(first.window.text, chars.slice(0, 10).join(""));
	assert.equal(first.window.next_offset_chars, 10);
	assert.equal(first.window.total_chars, chars.length);
	assert.match(renderData(success(first)), /\[truncated at 10\/151 chars; continue at offset_chars=10\]$/);

	// Concatenating windows by their cursors reproduces the source, marker-free.
	const second = data(read(text, first.window.next_offset_chars ?? 0, 10));
	assert.equal(`${first.window.text}${second.window.text}`, chars.slice(0, 20).join(""));

	// A negative offset counts back from the end and reaches a complete window: no footer at all.
	const tail = data(read(text, -4));
	assert.equal(tail.window.text, "bbbb");
	assert.equal(tail.window.next_offset_chars, null);
	assert.equal(renderTextWindow(tail.window), "bbbb");

	// The byte cap, not the requested count, is what stops an oversized read, and the rendered
	// header is counted against the same budget as the payload.
	const huge = "b".repeat(4 * MAX_READ_WINDOW_CHARS);
	const capped = data(read(huge, 0, MAX_READ_WINDOW_CHARS));
	const cappedEnd = capped.window.next_offset_chars ?? 0;
	assert.ok(cappedEnd < MAX_READ_WINDOW_CHARS, "the byte cap cut the requested window short");
	assert.equal(fitsResult(success(capped), renderData), true);
	assert.ok(Buffer.byteLength(renderData(success(capped)), "utf8") <= TOOL_OUTPUT_MAX_BYTES, "the model text fits");
	assert.ok(Buffer.byteLength(JSON.stringify(wireResult(success(capped))), "utf8") <= TOOL_OUTPUT_MAX_BYTES, "the structured outcome fits");
	assert.equal(capped.window.text, huge.slice(0, cappedEnd), "the delivered slice is a verbatim prefix");
	assert.match(renderData(success(capped)), new RegExp(`\\[truncated at ${cappedEnd}/${capped.window.total_chars} chars; continue at offset_chars=${cappedEnd}\\]$`));

	// Code points, not UTF-16 units.
	const emoji = data(read("😀😀😀", 1, 1));
	assert.equal(emoji.window.text, "😀");
	assert.equal(emoji.window.total_chars, 3);
	assert.equal(emoji.window.next_offset_chars, 2);

	// An empty source is a complete, footer-free window rather than a refusal.
	const empty = data(read("", 0, 10));
	assert.equal(empty.window.text, "");
	assert.equal(empty.window.total_chars, 0);
	assert.equal(empty.window.next_offset_chars, null);

	assert.equal(renderOutcome(success(first), () => "model text"), "model text");
	assert.equal(renderOutcome(failure("not_found", "note not found"), () => "never"), "error: not_found: note not found");
	assert.equal(renderOutcome(failure("ambiguous_edit", "edit 0: occurs 2 times"), () => "never"), "error: ambiguous_edit: edit 0: occurs 2 times");

	const schema = resultSchema(Type.Object({ name: Type.String() }));
	assert.equal(Check(schema, wireResult(success({ name: "test" }))), true);
	assert.equal(Check(schema, wireResult(failure("not_found", "missing"))), true);
	assert.equal(Check(schema, { name: 123 }), false);
	assert.equal(Check(schema, success({ name: "test" })), false, "the old success envelope is not the wire contract");
	assert.equal(Check(schema, failure("not_found", "missing")), false, "the old error envelope is not the wire contract");
});

test("an envelope that cannot fit is refused rather than resumed forever", () => {
	const text = "c".repeat(1000);
	// An operation whose rendered text is over budget whatever window it delivers.
	const envelope = (header: string) => ({
		makeData: (window: TextWindow) => ({ header, window }),
		render: (result: Outcome<ReadData>) => result.ok ? `${result.data.header}\n${renderTextWindow(result.data.window)}` : renderOutcome(result, () => ""),
	});
	const oversized = envelope("h".repeat(2 * TOOL_OUTPUT_MAX_BYTES));
	const refusing = readTextWindow(text, 0, undefined, oversized.makeData, oversized.render);
	const error = refusal(refusing);
	assert.equal(error.code, "output_too_large");
	assert.ok(structuredBytes(wireResult(refusing)) <= TOOL_OUTPUT_MAX_BYTES, "the refusal that replaces an unresumable window is itself bounded");
	assert.equal(fitsResult(refusing, oversized.render), true);

	// Empty text fitting is insufficient when not even one source character can fit.
	const noProgressRender = (result: Outcome<ReadData>) => result.ok ? "x".repeat(TOOL_OUTPUT_MAX_BYTES) + result.data.window.text : renderOutcome(result, () => "");
	assert.equal(refusal(readTextWindow("😀", 0, 1, makeData, noProgressRender)).code, "output_too_large");

	// At the document end, removing the footer can make the full window fit even though prefixes do not.
	const endFitsRender = (result: Outcome<ReadData>) => result.ok ? (result.data.window.next_offset_chars === null ? result.data.window.text : "x".repeat(TOOL_OUTPUT_MAX_BYTES + 1)) : renderOutcome(result, () => "");
	assert.equal(data(readTextWindow("abc", 0, 3, makeData, endFitsRender)).window.text, "abc");

	// The same text is delivered normally as soon as the envelope fits.
	const fitting = envelope("ok");
	const delivered = data(readTextWindow(text, 0, undefined, fitting.makeData, fitting.render));
	assert.equal(delivered.window.text, text);
	assert.equal(delivered.window.next_offset_chars, null);
});

test("every resumed window advances the cursor and reconstructs the source exactly", () => {
	const text = `${"é".repeat(50)}👨‍👩‍👧${"x".repeat(200_000)}\r\n😀${"漢".repeat(1000)}`;
	const chars = Array.from(text);
	assert.notEqual(text.length, chars.length, "the fixture would not catch UTF-16 counting");

	const windows: TextWindow[] = [];
	for (let offset = 0; offset < chars.length;) {
		const window = data(read(text, offset, MAX_READ_WINDOW_CHARS)).window;
		assert.equal(window.total_chars, chars.length, "one source, one length");
		if (window.next_offset_chars === null) {
			assert.equal(offset + Array.from(window.text).length, window.total_chars, "the last window reaches the true end");
			windows.push(window);
			break;
		}
		assert.ok(window.next_offset_chars > offset, "a window with text left always advances the cursor");
		windows.push(window);
		offset = window.next_offset_chars;
	}
	assert.ok(windows.length > 1, "the fixture needed more than one window");
	assert.equal(windows.map((window) => window.text).join(""), text, "concatenating the windows reproduces the source code point for code point");
	for (const window of windows) {
		assert.ok(structuredBytes(wireResult(success({ window }))) <= TOOL_OUTPUT_MAX_BYTES, "each window fits the structured surface");
	}
});

test("window offsets count code points, not UTF-16 units or graphemes", () => {
	const cases = [
		{ name: "astral", text: "😀😀😀", cursor: 1 },
		{ name: "zwj sequence", text: "👨‍👩‍👧", cursor: 2 },
		{ name: "combining mark", text: "é", cursor: 1 },
		{ name: "cjk", text: "漢字", cursor: 1 },
		{ name: "crlf", text: "a\r\nb", cursor: 3 },
		{ name: "mixed", text: "a😀b👨‍👩‍👧c", cursor: 1 },
	];
	for (const { name, text, cursor } of cases) {
		const chars = Array.from(text);
		const window = data(read(text, cursor, undefined)).window;
		assert.equal(window.total_chars, chars.length, `${name}: totals count code points`);
		assert.equal(window.text, chars.slice(cursor).join(""), `${name}: the slice starts on a code-point boundary`);
		assert.equal(window.text.includes("�"), false, `${name}: no surrogate is split`);
	}

	// Negative offsets resolve from the code-point end, not the byte or unit end.
	const emoji = "😀".repeat(3);
	const tail = data(read(emoji, -1)).window;
	assert.equal(tail.text, "😀");
	assert.equal(tail.next_offset_chars, null);
});

test("a runaway refusal message is clipped with its lost length", () => {
	const long = refusal(failure("internal_error", "m".repeat(50_000)));
	assert.ok(Array.from(long.message).length < ERROR_MESSAGE_MAX_CHARS + 40, "a runaway message is clipped with a marker");
	assert.match(long.message, /…\[truncated \d+ chars\]$/, "the clip says how much was dropped");
	assert.ok(structuredBytes(wireResult(failure("internal_error", "m".repeat(50_000)))) <= TOOL_OUTPUT_MAX_BYTES, "even a pathological refusal fits the budget");
});

test("structuredBytes has no size for a value with no JSON representation", () => {
	assert.throws(() => structuredBytes(undefined), TypeError, "undefined has no structured size");
});

test("shared note operations return canonical outcomes with a body-only read window", async (t) => {
	const notesIdentity = identity(t);
	const toolContext = notesToolContext(notesIdentity, "/work/explicit");
	const written = data(await notesWrite.execute({ address: "@project/test.md", content: "alpha\nbeta" }, toolContext));
	assert.equal(written.address, "@project/test.md");
	assert.equal(written.project_key, notesIdentity.projectKey);
	assert.equal(written.outcome, "created");

	let observedKind = "";
	const updated = data(await notesUpdate.execute({ address: "@project/test.md", edits: [{ oldText: "alpha", newText: "gamma" }] }, toolContext, (change) => {
		observedKind = change.kind;
	}));
	assert.equal(observedKind, "body");
	assert.equal(updated.change_kind, "body");
	assert.ok(notesUpdate.render(success(updated)).startsWith(`updated @project/test.md (project ${notesIdentity.projectKey})`));
	await notesWrite.execute({ address: "owned.md", content: "first", origin: "user" }, toolContext);
	await notesWrite.execute({ address: "owned.md", content: "rewritten" }, toolContext);
	assert.equal(data(await notesRead.execute({ address: "owned.md" }, toolContext)).metadata.origin, "user", "tool overwrites preserve an omitted origin");
	const invalid = refusal(await notesUpdate.execute({ address: "owned.md", edits: [{ oldText: "", newText: "x" }] }, toolContext));
	assert.equal(invalid.code, "invalid_edit");
	const moved = data(await notesUpdate.execute({ address: "owned.md", rename_to: "@project/renamed.md", edits: [{ oldText: "rewritten", newText: "final" }], origin: "external" }, toolContext));
	assert.equal(moved.change_kind, "moved");
	assert.equal(moved.rename_from, "owned.md");
	assert.ok(notesUpdate.render(success(moved)).startsWith("moved owned.md -> @project/renamed.md"));
	const renamed = data(await notesRead.execute({ address: moved.address }, toolContext));
	assert.equal(renamed.text, "final");
	assert.equal(renamed.metadata.origin, "external");
	const unchanged = data(await notesUpdate.execute({ address: "@project/test.md", edits: [{ oldText: "gamma", newText: "gamma" }] }, toolContext));
	assert.equal(unchanged.change_kind, "none");

	// Frontmatter is metadata, not body: the window addresses the body and counts only the body.
	const stored = await createNotesStore(notesIdentity).read("@project/test.md");
	assert.ok(stored, "the note is on disk");
	const body = Array.from(stored.body);
	const read = data(await notesRead.execute({ address: "@project/test.md" }, toolContext));
	assert.equal(read.text, stored.body, "a complete read is the whole body and nothing else");
	assert.equal(read.total_chars, body.length);
	assert.equal(read.next_offset_chars, null);
	assert.equal(read.metadata.origin, "self");
	assert.equal(notesRead.render(success(read)).includes("READ WINDOW"), false, "a read presents no metadata block");

	// A negative offset resolves against the body, never against the serialized file.
	const tail = data(await notesRead.execute({ address: "@project/test.md", offset_chars: -4 }, toolContext));
	assert.equal(tail.text, body.slice(-4).join(""));
	assert.equal(tail.total_chars, body.length, "metadata length never enters the body cursor");
	assert.equal(tail.next_offset_chars, null);

	assert.equal(refusal(await notesRead.execute({ address: "@project/missing.md" }, toolContext)).code, "not_found");
	assert.equal(refusal(await notesWrite.execute({ address: "../escape", content: "x" }, toolContext)).code, "invalid_address");
	assert.equal(refusal(await notesRead.execute({ address: "@project/test.md", offset_chars: 99_999 }, toolContext)).code, "invalid_offset");
});

test("shared history operations read typed events through the addresses the adapter allocated", async () => {
	const projection = projectHistory([{ windowId: "root", items: [
		{ seq: 1, windowId: "root", role: "user", text: "hello there" },
		{ seq: 2, windowId: "root", role: "tool_call", text: "", toolName: "read", toolCallId: "call", arguments: { path: "one.md" } },
		{ seq: 3, windowId: "root", role: "tool", text: "😀 earlier context ".repeat(10) + "needle output", toolName: "read", toolCallId: "call" },
	] }], 3, new Set([1, 2, 3]));

	const listed = data(await historyList.execute({ roles: ["tool"] }, projection));
	assert.deepEqual(listed.items.map((item) => "seq" in item ? item.seq : -1), [2], "a call and its result are one event, not two");
	const item = listed.items[0];
	assert.ok(item && !('folded' in item), "the tool event carries an address");
	const seq = item.seq;
	assert.notEqual(seq, 3, "a paired result address is not an event of its own");

	// A tool event is one typed event whose document carries the call, its arguments, and its result.
	const full = data(await historyRead.execute({ seq }, projection));
	assert.equal(full.seq, seq);
	assert.equal(full.role, "tool");
	assert.match(full.text, /one\.md/, "the document carries the arguments");
	assert.match(full.text, /needle output/, "the document carries the result");
	assert.equal(full.next_offset_chars, null);

	// A preview offset addresses that same document, including context before the match.
	const searched = data(await historySearch.execute({ query: "NEEDLE", roles: ["tool"] }, projection));
	assert.equal(searched.items.length, 1);
	const hit = searched.items[0]!;
	if ("folded" in hit) assert.fail("a query returns event rows only");
	assert.equal(hit.seq, seq);
	assert.ok((hit.offset_chars ?? 0) > 0);
	const fromMatch = data(await historyRead.execute({ seq: hit.seq, offset_chars: hit.offset_chars }, projection));
	assert.ok(fromMatch.text.startsWith(hit.content), "the preview offset resumes at the displayed context");
	assert.ok(fromMatch.text.includes("needle output"));
	assert.ok(!fromMatch.text.startsWith("needle"), "the match retains preceding context");
	assert.equal(fromMatch.total_chars, full.total_chars, "one document, one length");

	assert.match(refusal(await historyRead.execute({ seq: 9_999 }, projection)).message, /9,?999/, "an unknown address is refused by name");
	assert.equal(data(await historyRead.execute({ seq: 3 }, projection)).seq, 2, "a paired result address resolves to its call event");
});

test("ISO 8601 parameters without an offset mean host local time", () => {
	// Date and clock fields without an offset are read on the host clock, like the notes store does.
	assert.equal(parseIsoTimestamp("2026-11-27"), new Date(2026, 10, 27).getTime());
	assert.equal(parseIsoTimestamp("2026-11-27T13:40"), new Date(2026, 10, 27, 13, 40).getTime());
	assert.equal(parseIsoTimestamp("2026-11-27T13:40:05"), new Date(2026, 10, 27, 13, 40, 5).getTime());
	assert.equal(parseIsoTimestamp("2026-11-27T13:40:05.2509"), new Date(2026, 10, 27, 13, 40, 5, 250).getTime(), "fractional seconds truncate to milliseconds");
	assert.equal(parseIsoTimestamp("0099-01-01"), new Date("0099-01-01T00:00:00").getTime(), "years below 100 keep their literal value");

	// Explicit offsets fix the instant.
	assert.equal(parseIsoTimestamp("2026-11-27T13:40:05Z"), Date.UTC(2026, 10, 27, 13, 40, 5));
	assert.equal(parseIsoTimestamp("2026-11-27T13:40:05+08:00"), Date.UTC(2026, 10, 27, 5, 40, 5));
	assert.equal(parseIsoTimestamp("2026-11-27T13:40:05-0530"), Date.UTC(2026, 10, 27, 19, 10, 5));

	for (const invalid of ["2026-02-30", "2026-13-01", "2026-11-27T25:00", "2026-11-27T13:60", "2026-11-27T13:40:60", "yesterday", "2026-11-27 13:40", "2026-11-27T13", "2026-11-27T13:40:05 Z", ""]) {
		assert.equal(parseIsoTimestamp(invalid), undefined, `${JSON.stringify(invalid)} is refused`);
	}
});

test("tool literal enums serialize as string enums and validate their values", () => {
	const values = ["a", "b"] as const;
	const example = stringEnum(values, { description: "example", type: "number" });
	type Example = Static<typeof example>;
	const valid: Example = "a";
	// @ts-expect-error literal unions must not widen to arbitrary strings
	const invalid: Example = "c";
	assert.equal(valid, "a");
	assert.equal(invalid, "c");
	const serialized = (schema: unknown) => JSON.parse(JSON.stringify(schema));
	assert.equal(serialized(example).type, "string");
	assert.equal(serialized(example).description, "example");
	const origins = ["user", "self", "external"];
	const roles = ["user", "assistant", "tool", "context"];
	const shapes = [
		[serialized(notesWrite.parameters).properties.origin, origins],
		[serialized(notesUpdate.parameters).properties.origin, origins],
		[serialized(notesRead.outputSchema).anyOf[0].properties.metadata.properties.origin, origins],
		[serialized(historyList.parameters).properties.roles.items, roles],
		[serialized(historySearch.parameters).properties.roles.items, roles],
		[serialized(ToolCallStatusSchema), ["ok", "error", "unfinished"]],
	] as const;
	for (const [schema, expected] of shapes) {
		assert.equal(schema.type, "string");
		assert.deepEqual(schema.enum, expected);
		assert.equal(schema.anyOf, undefined);
	}
	for (const [schema, allowed] of [[notesWrite.parameters.properties.origin, origins], [HistoryRoleSchema, roles], [ToolCallStatusSchema, ["ok", "error", "unfinished"]]] as const) {
		for (const value of allowed) assert.equal(Check(schema, value), true);
		for (const value of ["invalid", 1, true, {}, null]) {
			assert.equal(Check(schema, value), false, `${JSON.stringify(value)} is rejected`);
			assert.notEqual(paramProblem(schema, value), "unrecognized shape");
		}
	}
	for (const [parameters, base] of [[notesWrite.parameters, { address: "a", content: "b" }], [notesUpdate.parameters, { address: "a" }]] as const) {
		for (const value of ["invalid", 1, true, {}, null]) {
			const params = { ...base, origin: value };
			assert.equal(Check(parameters.properties.origin, value), false);
			assert.match(paramProblem(parameters, params), /origin/);
		}
	}
});

test("the role filter uses the four public history roles", () => {
	assert.deepEqual(historyRoles().items, HistoryRoleSchema);
	for (const role of ["user", "assistant", "tool", "context"]) {
		assert.equal(Check(HistoryRoleSchema, role), true, `${role} is a public role`);
	}
	assert.equal(Check(HistoryRoleSchema, "developer"), false);
});

test("history paging bounds are the schema's, and a zero limit still pages one event", async () => {
	const items = Array.from({ length: 3 }, (_, index) => ({ seq: index + 1, windowId: "root", role: "user" as const, text: `message-${index}` }));
	const projection = projectHistory([{ windowId: "root", items }], 3, new Set([1, 2, 3]));
	assert.equal(Check(historyList.parameters, { limit: 0 }), false, "the schema refuses a zero limit");
	assert.equal(Check(historyList.parameters, { limit: 501 }), false, "the schema refuses a limit past its maximum");
	assert.equal(Check(historyList.parameters, { max_chars_per_item: 0 }), false, "the schema refuses a zero preview budget");

	const zero = data(await historyList.execute({ limit: 0, after: 0, roles: ["user"] }, projection));
	assert.equal(zero.items.length, 1, "an unvalidated zero limit still returns one row instead of none");
	const negative = data(await historyList.execute({ max_chars_per_item: -5, roles: ["user"] }, projection));
	const row = negative.items[0]!;
	if ("folded" in row) assert.fail("a role filter returns event rows only");
	assert.equal(row.content, "", "a negative budget delivers nothing instead of cutting the tail");
	assert.equal(row.truncated, true, "the empty preview says it was truncated");
});
