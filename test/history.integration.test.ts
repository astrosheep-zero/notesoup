import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { TOOL_OUTPUT_MAX_BYTES } from "../src/tools/output.js";
import { earliestMatchOffsetChars } from "../src/text-match.js";
import { historyList, historySearch, historyRead, historySessions } from "../src/tools/history.js";
import { historyDocument, projectHistory, type DecodedHistoryItem } from "../src/history/history.js";
import { CorpusCollector, selectDirectoryPage, selectPage, type HistoryPage } from "../src/history/query.js";
import {
	appendText,
	assertWithinBudget,
	call,
	context,
	makeExtension,
	manager,
	resultText,
	resultTextError,
} from "./helpers/extension.js";
import { installExtensionTestHooks } from "./helpers/extension-test-environment.js";
import { historyFromSession } from "../plugins/pi/history.js";
import { isolateHistoryRoots, writePiTranscript } from "./helpers/history-corpus.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

installExtensionTestHooks("notesoup-history-v2");

type Page = HistoryPage;
type Appendable = Parameters<SessionManager["appendMessage"]>[0];

/** Append a message the way the host records one, without the harness's per-role sugar. */
function append(session: SessionManager, message: Record<string, unknown>): string {
	return session.appendMessage(message as unknown as Appendable);
}

function toolCall(session: SessionManager, id: string, name: string, args: unknown): string {
	return append(session, { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse", timestamp: Date.now() });
}

function toolResult(session: SessionManager, id: string, name: string, text: string, extra: Record<string, unknown> = {}): string {
	return append(session, { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: false, timestamp: Date.now(), ...extra });
}

async function listData(session: SessionManager, params: Parameters<typeof historyList.execute>[0] = {}): Promise<Page> {
	const result = await historyList.execute(params, historyFromSession({ sessionManager: session }));
	assert.ok(result.ok);
	return result.data;
}

async function searchData(session: SessionManager, params: Parameters<typeof historySearch.execute>[0]): Promise<Page> {
	const result = await historySearch.execute(params, historyFromSession({ sessionManager: session }));
	assert.ok(result.ok);
	return result.data;
}

async function readData(session: SessionManager, params: Parameters<typeof historyRead.execute>[0]) {
	const result = await historyRead.execute(params, historyFromSession({ sessionManager: session }));
	assert.ok(result.ok);
	return result.data;
}

/** What the model reads for one result, so a test can check the text surface directly. */
function rendered(result: Awaited<ReturnType<typeof call>>): string {
	return result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
}

test("Pi registered tools resolve another persisted session and propagate its identity", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "notesoup-pi-corpus-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const roots = isolateHistoryRoots(t, home);
	await writePiTranscript(roots.pi, "foreign-pi");
	const session = manager(), captured = makeExtension(session), ctx = context(session);
	appendText(session, "user", "live needle");
	const read = await call(captured, "history_read", { session: "pi:foreign", seq: 1 }, ctx);
	assert.match(resultText(read), /session pi:foreign-pi \| seq 1/);
	assert.match(rendered(read), /foreign needle/);
	const across = resultText(await call(captured, "history_search", { session: "pi:*", query: "needle" }, ctx));
	assert.match(across, /=== session pi:foreign-pi ===\n(?:cwd [^\n]+\n)?seq 1/);
	assert.match(across, new RegExp(`session pi:${session.getSessionId()} ===\\n(?:cwd [^\\n]+\\n)?seq 1`));
	const sessionsText = resultText(await call(captured, "history_sessions", { session: "pi:*" }, ctx));
	assert.match(sessionsText, /=== session pi:foreign-pi ===/);
	assert.ok(sessionsText.includes(`=== session pi:${session.getSessionId()} ===`));
	const current = resultText(await call(captured, "history_read", { session: `pi:${session.getSessionId()}`, seq: 1 }, ctx));
	assert.ok(current.includes(`session pi:${session.getSessionId()} | seq 1`));
});

test("Pi registers the shared history schemas", () => {
	const captured = makeExtension(manager());
	assert.deepEqual(captured.tools.get("history_sessions")!.parameters, historySessions.parameters);
	const listSchema = captured.tools.get("history_list")!.parameters;
	assert.deepEqual(listSchema, historyList.parameters);
	assert.ok(Check(listSchema, { after: 0, before: 10 }));
	assert.ok(Check(listSchema, { since: "2026-10-10", until: "2026-10-11" }));
	for (const params of [{ after: "2" }, { before: "2026-10-10" }, { after: -1 }, { query: "needle" }, { context: 1 }]) assert.equal(Check(listSchema, params), false);
	const searchSchema = captured.tools.get("history_search")!.parameters;
	assert.deepEqual(searchSchema, historySearch.parameters);
	assert.ok(Check(searchSchema, { since: "2026-10-10", query: "needle", context: 1 }));
	assert.equal(Check(searchSchema, { after: 1 }), false);
	assert.equal(Check(searchSchema, { session: "*" }), false);
	assert.deepEqual(captured.tools.get("history_read")!.parameters, historyRead.parameters);
});

test("history tools expose bounded plain text and plain-text refusals", async () => {
	const session = manager(), captured = makeExtension(session), ctx = context(session);
	appendText(session, "user", "hello");
	for (const name of ["history_sessions", "history_list", "history_search", "history_read"] as const) {
		assert.equal(captured.tools.get(name)!.outputSchema, undefined);
		const result = await call(captured, name, name === "history_read" ? { seq: 1 } : name === "history_search" ? { query: "hello" } : {}, ctx);
		assert.match(resultText(result), /hello/);
		assertWithinBudget(result, name);
	}
	assert.equal(resultTextError(await call(captured, "history_read", { seq: 999 }, ctx)).code, "unknown_seq");
});

test("pairing uses append seq rather than the presentation order of unnumbered segments", async () => {
	const projection = projectHistory([
		{ windowId: "unknown-a", items: [
			{ seq: 1, windowId: "unknown-a", role: "system", text: "notice" },
			{ seq: 3, windowId: "unknown-a", role: "tool", toolCallId: "t", text: "output" },
		] },
		{ windowId: "unknown-b", items: [{ seq: 2, windowId: "unknown-b", role: "tool_call", toolCallId: "t", toolName: "bash", text: "" }] },
	], 3, new Set([1, 2, 3]));
	assert.deepEqual(projection.windows.map((window) => window.windowId), ["unknown-a", "unknown-b"], "pairing must not invent segment chronology");
	assert.deepEqual(projection.windows.flatMap((window) => window.items).filter((event) => event.role === "tool").map((event) => [event.seq, event.text]), [[2, "output"]]);
	const alias = await historyRead.execute({ seq: 3 }, projection);
	assert.ok(alias.ok);
	assert.equal(alias.data.seq, 2);
});

test("seq is stable across branch changes, abandoned entries stay unreadable, and a paired result seq is refused precisely", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	const firstId = appendText(session, "user", "first");
	const abandonedId = appendText(session, "assistant", "abandoned reply");
	const before = (await listData(session, { roles: ["user", "assistant"] }));
	assert.deepEqual(before.items.map((item) => [item.seq, item.content]), [[1, "first"], [2, "abandoned reply"]]);

	session.branch(firstId);
	const branchId = appendText(session, "user", "new branch");
	const after = (await listData(session, { roles: ["user", "assistant"] }));
	assert.deepEqual(after.items.map((item) => [item.seq, item.content]), [[1, "first"], [3, "new branch"]]);
	assert.equal(branchId !== abandonedId, true);

	const offBranch = resultTextError(await call(captured, "history_read", { seq: 2 }, ctx));
	assert.equal(offBranch.code, "not_on_branch");
	assert.equal(JSON.stringify(offBranch).includes("abandoned"), false, "the refusal does not leak the abandoned entry's text");

	const unknown = resultTextError(await call(captured, "history_read", { seq: 4 }, ctx));
	assert.equal(unknown.code, "unknown_seq");
	assert.match(unknown.message, /\b4\b.*\b3\b/);
});

test("a result address consumed by a pairing resolves directly to its call event", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	toolCall(session, "paired", "edit", { path: "a.md" });
	toolResult(session, "paired", "edit", "edited");
	// The assistant message takes seq 1 and its tool call seq 2; the result at seq 3 is absorbed.
	assert.deepEqual((await listData(session, { roles: ["tool"] })).items.map(item => item.seq), [2], "the pairing is one event at the call's address");

	const consumed = (await readData(session, { seq: 3 }));
	assert.equal(consumed.seq, 2);
	assert.equal(consumed.text, 'edit {"path":"a.md"}\n--- output ---\nedited');

	const callSeq = (await readData(session, { seq: 2 }));
	assert.equal(callSeq.seq, 2);
	assert.equal(callSeq.text, 'edit {"path":"a.md"}\n--- output ---\nedited');
});

test("history_list pages forward with after and otherwise back from before", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	for (let index = 1; index <= 7; index++) appendText(session, "user", `message-${index}`);
	const list = async (params: Parameters<typeof historyList.execute>[0]) => (await listData(session, params)).items.map(item => item.seq);
	assert.deepEqual(await list({ limit: 2 }), [6, 7]);
	assert.deepEqual(await list({ after: 0, limit: 2 }), [1, 2]);
	assert.deepEqual(await list({ after: 2, limit: 2 }), [3, 4]);
	const older = await list({ before: 6, limit: 2 });
	assert.deepEqual(older, [4, 5]);
	assert.match(resultText(await call(captured, "history_list", { before: 6, limit: 2 }, ctx)), /→ older: \{"limit":2,"before":4\}/);
	assert.deepEqual(await list({ after: 1, before: 5 }), [2, 3, 4]);
});

test("history_search merges visible neighbors outside hit filters without consuming the hit limit", async () => {
	const texts = ["setup", "needle one", "shared reply", "needle two", "follow-up", "unrelated", "needle three"];
	const items: DecodedHistoryItem[] = texts.map((text, index) => ({ seq: index + 1, windowId: "w", role: text.startsWith("needle") ? "user" : "assistant", text, createdAt: new Date(Date.UTC(2026, 9, 10, 0, 0, index)).toISOString() }));
	const projection = projectHistory([{ windowId: "w", items }], 7, new Set(items.map(item => item.seq)));
	const result = await historySearch.execute({ since: "2026-10-10", query: "needle", roles: ["user"], limit: 2, context: 1 }, projection);
	assert.ok(result.ok);
	assert.deepEqual(result.data.items.map(item => [item.content, !!item.context]), [
		["setup", true], ["needle one", false], ["shared reply", true], ["needle two", false], ["follow-up", true],
	]);
	const rendered = historySearch.render(result);
	const newerMatch = /→ newer: (\{[^\n]+\})/.exec(rendered);
	assert.ok(newerMatch, "search pagination emits a reusable → newer cursor recipe");
	assert.match(rendered, /seq 3 \| assistant \| [^|\n]+ \| search context/);
	assert.doesNotMatch(rendered, /=== session/);
	const pageTwo = await historySearch.execute(JSON.parse(newerMatch[1]!), projection);
	assert.ok(pageTwo.ok);
	assert.deepEqual(pageTwo.data.items.map(item => [item.content, !!item.context]), [
		["unrelated", true], ["needle three", false],
	]);
	assert.equal(pageTwo.data.has_newer, false);
});

test("a one-row page budget admits the newest candidate first", () => {
	const windowId = "w1";
	const items: DecodedHistoryItem[] = [1, 2, 3].map((seq) => ({ seq, windowId, role: "user", text: `message-${seq}`, createdAt: undefined }));
	const projection = projectHistory([{ windowId, items }], 12, new Set([1, 2, 3]));
	const keptSeqs = (fitsRows: number, after?: { seq: number }): number[] => {
		const outcome = selectPage(projection, { limit: 3, after }, (candidate: HistoryPage) => candidate.items.length <= fitsRows, 200);
		assert.equal(outcome.ok, true);
		return outcome.ok ? outcome.data.items.map((item) => item.seq) : [];
	};
	assert.deepEqual(keptSeqs(1), [3], "a budget for one row admits the newest candidate, not the oldest");
	assert.deepEqual(keptSeqs(2), [2, 3], "a truncated prefix is the newest rows, delivered in chronological order");
	assert.deepEqual(keptSeqs(1, { seq: 0 }), [1], "after keeps the forward end when the budget is short");
});

test("query reports budget failures while tools refuse the page", async () => {
	const projection = projectHistory([{ windowId: "w1", items: [{ seq: 1, windowId: "w1", role: "user", text: "message" }] }], 1, new Set([1]));
	assert.deepEqual(selectPage(projection, {}, () => false, 100), { ok: false, pageTooLarge: true });
	const collector = new CorpusCollector({ query: ["message"] });
	collector.addMatches("pi:budget", projection);
	assert.deepEqual(collector.page(() => false, 100), { ok: false, pageTooLarge: true });
	assert.deepEqual(selectDirectoryPage([{
		session: "pi:budget",
		modifiedAt: 0,
		visibleCount: 1,
		minCreatedAt: null,
		maxCreatedAt: null,
		event: projection.windows[0]!.items[0]!,
	}], { forward: false, maxChars: 100 }, () => false), { ok: false, pageTooLarge: true });
	const context = {
		current: () => projection,
		corpus: { currentHarness: "pi" as const, async sessions() {
			return [{ harness: "pi" as const, id: "budget", modifiedAt: 0, async load() { return { projection }; } }];
		} },
	};
	const wrap = (text: string) => "x".repeat(TOOL_OUTPUT_MAX_BYTES + 1) + text;
	for (const [operation, session] of [[historySessions, undefined], [historySessions, "*"], [historyList, undefined], [historyList, "pi:budget"], [historySearch, undefined], [historySearch, "pi:budget"], [historySearch, "*"]] as const) {
		const result = operation === historySessions
			? await historySessions.execute({ session }, context, wrap)
			: operation === historyList
				? await historyList.execute({ session }, context, wrap)
				: await historySearch.execute({ session, query: "message" }, context, wrap);
		assert.ok(!result.ok);
		assert.equal(result.error.code, "page_too_large");
	}
});

test("history page selection still charges host wrapping and session notices before delivering previews", async () => {
	const text = `needle ${"😀".repeat(20_000)}`;
	const projection = projectHistory([{ windowId: "w1", items: [{ seq: 1, windowId: "w1", role: "user", text }] }], 1, new Set([1]));
	const notice = "notice ".repeat(100);
	const context = {
		current: () => projection,
		corpus: { currentHarness: "pi" as const, async sessions() {
			return [{ harness: "pi" as const, id: "wrapped", modifiedAt: 0, async load() { return { projection, notice }; } }];
		} },
	};
	const wrap = (text: string) => "host ".repeat(200) + text;
	for (const session of [undefined, "pi:wrapped", "*"]) {
		const params = { session, query: "needle", max_chars_per_item: 50_000 };
		const plain = await historySearch.execute(params, context);
		const wrapped = await historySearch.execute(params, context, wrap);
		assert.ok(plain.ok && wrapped.ok);
		assert.ok(wrapped.data.items[0]!.content.length < plain.data.items[0]!.content.length);
		assert.ok(text.startsWith(wrapped.data.items[0]!.content), "the preview is still verbatim");
		if (session !== undefined) assert.ok(wrapped.data.notice?.includes(notice));
		assert.ok(Buffer.byteLength(wrap(historySearch.render(wrapped)), "utf8") <= TOOL_OUTPUT_MAX_BYTES);
		assert.ok(Buffer.byteLength(JSON.stringify(wrapped.data), "utf8") <= TOOL_OUTPUT_MAX_BYTES);
	}
});

test("conversation paging prepares ordered folds once, including during first-row shortening", () => {
	const windowId = "w1";
	const items: DecodedHistoryItem[] = [
		{ seq: 1, windowId, role: "system", text: "leading context" },
		{ seq: 2, windowId, role: "user", text: "first" },
		{ seq: 3, windowId, role: "tool", toolName: "read", text: "output" },
		{ seq: 4, windowId, role: "assistant", text: "" },
		{ seq: 5, windowId, role: "system", text: "interior context" },
		{ seq: 6, windowId, role: "assistant", text: "middle" },
		{ seq: 7, windowId, role: "tool", toolName: "bash", text: "output" },
		{ seq: 8, windowId, role: "user", text: "last ".repeat(100) },
		{ seq: 9, windowId, role: "system", text: "trailing context" },
	];
	const projection = projectHistory([{ windowId, items: [...items].reverse() }], 9, new Set(items.map((item) => item.seq)));
	const events = projection.windows[0]!.items;
	let traversals = 0;
	Object.defineProperty(projection.windows[0]!, "items", { get() { traversals++; return events; } });
	const full = selectPage(projection, { limit: 3 }, () => true, 1000);
	assert.equal(full.ok, true);
	if (!full.ok) return;
	assert.deepEqual(full.data.items.map((item) => [item.seq, item.folded_before]), [
		[2, { first_seq: 1, last_seq: 1, count: 1, tools: {} }], [6, { first_seq: 3, last_seq: 5, count: 2, tools: { read: 1 } }], [8, { first_seq: 7, last_seq: 7, count: 1, tools: { bash: 1 } }],
	]);
	assert.deepEqual(full.data.folded_after, { first_seq: 9, last_seq: 9, count: 1, tools: {} });
	assert.equal(traversals, 1, "growing the page never re-traverses the source windows");
	const oldest = selectPage(projection, { limit: 1, after: { seq: 0 } }, () => true, 1000);
	assert.ok(oldest.ok);
	if (oldest.ok) assert.deepEqual(oldest.data.items[0]!.folded_before, { first_seq: 1, last_seq: 1, count: 1, tools: {} });
	traversals = 0;
	let attempts = 0;
	const trimmed = selectPage(projection, { limit: 3 }, (candidate) => {
		attempts++;
		return candidate.items.length <= 2 && candidate.items.every((item) => item.content.length <= 10);
	}, 1000);
	assert.equal(trimmed.ok, true);
	if (!trimmed.ok) return;
	assert.deepEqual(trimmed.data.items.map((item) => item.seq), [8], "a short newest page keeps its tail fold, not the preceding gap");
	assert.equal(trimmed.data.items[0]!.folded_before, undefined);
	assert.deepEqual(trimmed.data.folded_after, { first_seq: 9, last_seq: 9, count: 1, tools: {} });
	assert.equal(trimmed.data.has_older, true);
	assert.equal(trimmed.data.has_newer, false);
	assert.ok(attempts > 3, "the first preview exercised repeated budget probes");
	assert.equal(traversals, 1, "shortening also reuses the same prepared folds");
});

test("list shortening charges folded rows against the rendered text budget", async () => {
	const windowId = "w1";
	const items: DecodedHistoryItem[] = [
		{ seq: 1, windowId, role: "user", text: "older" },
		{ seq: 2, windowId, role: "user", text: "\n".repeat(40_000) },
		{ seq: 3, windowId, role: "tool", toolName: "read", text: "output" },
	];
	const projection = projectHistory([{ windowId, items }], 3, new Set([1, 2, 3]));
	const folded = await historyList.execute({ limit: 1, max_chars_per_item: 50_000 }, projection);
	const expanded = await historyList.execute({ limit: 1, max_chars_per_item: 50_000, roles: ["user"] }, projection);
	assert.equal(folded.ok, true);
	assert.equal(expanded.ok, true);
	if (!folded.ok || !expanded.ok) return;
	const row = folded.data.items[0]!;
	const withoutFold = expanded.data.items[0]!;
	assert.ok(!("folded" in row) && !("folded" in withoutFold));
	assert.equal(row.seq, 2);
	assert.equal(row.truncated, true);
	assert.ok(row.content.length < withoutFold.content.length, "the fold consumes bytes but not the one-event limit");
	assert.deepEqual(folded.data.folded_after, { first_seq: 3, last_seq: 3, count: 1, tools: { read: 1 } });
	assert.equal(folded.data.has_older, true);
	assert.equal(folded.data.has_newer, false);
	assert.ok(Buffer.byteLength(JSON.stringify(folded.data), "utf8") > TOOL_OUTPUT_MAX_BYTES, "JSON escaping does not shrink a plain-text page");
	assert.ok(Buffer.byteLength(historyList.render(folded), "utf8") <= TOOL_OUTPUT_MAX_BYTES);
});

test("escape-heavy history fits by rendered UTF-8 bytes, not JSON bytes", async () => {
	const text = '\n"\\😀'.repeat(4_500);
	const projection = projectHistory([{ windowId: "w", items: [{ seq: 1, windowId: "w", role: "user", text }] }], 1, new Set([1]));
	const list = await historyList.execute({ max_chars_per_item: 50_000 }, projection);
	assert.ok(list.ok);
	assert.equal(list.data.items[0]!.content, text);
	assert.equal(list.data.items[0]!.truncated, false);
	assert.ok(Buffer.byteLength(historyList.render(list), "utf8") <= TOOL_OUTPUT_MAX_BYTES);
	assert.ok(Buffer.byteLength(JSON.stringify(list.data), "utf8") > TOOL_OUTPUT_MAX_BYTES);

	const read = await historyRead.execute({ seq: 1, max_chars: 50_000 }, projection);
	assert.ok(read.ok);
	assert.equal(read.data.text, text);
	assert.equal(read.data.next_offset_chars, null);
	assert.ok(Buffer.byteLength(historyRead.render(read), "utf8") <= TOOL_OUTPUT_MAX_BYTES);
	assert.ok(Buffer.byteLength(JSON.stringify(read.data), "utf8") > TOOL_OUTPUT_MAX_BYTES);
});

test("since and until accept exclusive ISO 8601 times, reading offset-less values as host local time", async () => {
	const items: DecodedHistoryItem[] = [
		{ seq: 1, windowId: "w1", role: "user", text: "first needle", createdAt: "2026-10-10T00:00:00.000Z" },
		{ seq: 2, windowId: "w1", role: "assistant", text: "second", createdAt: "2026-10-10T06:00:00.000Z" },
		{ seq: 3, windowId: "w1", role: "user", text: "third needle", createdAt: "2026-10-10T12:00:00.000Z" },
		{ seq: 4, windowId: "w1", role: "assistant", text: "fourth", createdAt: "2026-10-10T18:00:00.000Z" },
		{ seq: 5, windowId: "w1", role: "user", text: "fifth needle", createdAt: undefined },
	];
	const projection = projectHistory([{ windowId: "w1", items }], 5, new Set([1, 2, 3, 4, 5]));
	const selected = async (params: Parameters<typeof historySearch.execute>[0]): Promise<number[]> => {
		const outcome = await historySearch.execute(params, projection);
		assert.equal(outcome.ok, true, JSON.stringify(outcome));
		return outcome.ok ? outcome.data.items.map((item) => item.seq) : [];
	};
	const all = ["first", "second", "third", "fourth", "fifth"];
	const after = (at: number): number[] => items.filter((item) => item.createdAt !== undefined && Date.parse(item.createdAt) > at).map((item) => item.seq);

	// No offset means the host wall clock, so the expectation follows the local date constructor.
	assert.deepEqual(await selected({ query: all, since: "2026-10-09T23:00" }), after(new Date(2026, 9, 9, 23, 0).getTime()));
	assert.deepEqual(await selected({ query: all, limit: 1, since: "2026-10-10T06:00" }), after(new Date(2026, 9, 10, 6, 0).getTime()).slice(0, 1));

	// An explicit offset fixes the instant regardless of the host timezone.
	assert.deepEqual(await selected({ query: all, since: "2026-10-10T06:00Z" }), [3, 4]);
	assert.deepEqual(await selected({ query: all, since: "2026-10-10T14:00:00+08:00" }), [3, 4]);
	assert.deepEqual(await selected({ query: all, since: "2026-10-09T00:00:00Z", until: "2026-10-10T06:00Z" }), [1]);
	const listWindow = await historyList.execute({ since: "2026-10-09T00:00:00Z", until: "2026-10-11T00:00:00Z", limit: 2 }, projection);
	assert.equal(listWindow.ok, true);
	if (listWindow.ok) {
		assert.deepEqual(listWindow.data.items.map((item) => item.seq), [1, 2]);
		assert.equal(listWindow.data.has_newer, true);
		const newerMatch = /→ newer: (\{[^\n]+\})/.exec(historyList.render(listWindow));
		assert.ok(newerMatch);
		const next = await historyList.execute(JSON.parse(newerMatch[1]!), projection);
		assert.equal(next.ok, true);
		if (next.ok) assert.deepEqual(next.data.items.map((item) => item.seq), [3, 4]);
	}
	const malformed = await historySearch.execute({ query: all, since: "yesterday" }, projection);
	assert.ok(!malformed.ok);
	assert.match(malformed.error.message, /since.*"yesterday"/);
	for (const value of ["2026-02-30", "2026-13-01"]) {
		for (const bound of ["since", "until"] as const) {
			const invalid = await historySearch.execute({ query: all, [bound]: value }, projection);
			assert.ok(!invalid.ok);
			assert.equal(invalid.error.code, "invalid_bounds");
			assert.ok(invalid.error.message.includes(value));
		}
	}
});

test("time bounds keep untimed matching events out of search", async () => {
	const items: DecodedHistoryItem[] = [
		{ seq: 1, windowId: "w1", role: "user", text: "before", createdAt: "2026-10-10T00:00:00.000Z" },
		{ seq: 2, windowId: "w1", role: "tool", text: "output", createdAt: undefined },
		{ seq: 3, windowId: "w1", role: "user", text: "after", createdAt: "2026-10-10T12:00:00.000Z" },
	];
	const projection = projectHistory([{ windowId: "w1", items }], 3, new Set([1, 2, 3]));
	const bounded = await historySearch.execute({ query: ["before", "after", "output"], until: "2026-10-11" }, projection);
	assert.equal(bounded.ok, true);
	if (bounded.ok) assert.deepEqual(bounded.data.items.map((item) => `seq ${item.seq}`), ["seq 1", "seq 3"], "an untimed event is excluded by the time bound");
	const unbounded = await historyList.execute({}, projection);
	assert.equal(unbounded.ok, true);
	if (unbounded.ok) assert.equal(unbounded.data.items.some((item) => item.folded_before !== undefined), true, "without bounds the untimed run still folds");
});

test("conversation view folds tools and injected messages, while explicit roles expand them", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	appendText(session, "user", "please inspect");
	const turnId = append(session, {
		role: "assistant",
		content: [
			{ type: "text", text: "I will inspect" },
			{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "pwd" } },
			{ type: "toolCall", id: "tc-2", name: "read", arguments: { path: "README.md" } },
		],
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
	toolResult(session, "tc-1", "bash", "ok");
	toolResult(session, "tc-2", "read", "contents");
	session.appendCustomMessageEntry("square", "injected event", false);
	append(session, { role: "assistant", content: [], stopReason: "toolUse", timestamp: Date.now() });

	const conversation = (await listData(session, {}));
	assert.ok(conversation.folded_after);
	assert.ok(conversation.items.every((item) => "seq" in item && !("folded" in item)));
	assert.equal(conversation.items.some((item) => (item.role as string) === "developer"), false);
	assert.equal(conversation.items.some((item) => item.role === "tool"), false);
	assert.equal(conversation.items.some((item) => item.role === "assistant" && item.content === ""), false);
	const folded = conversation.folded_after!;
	assert.equal(folded.count, 3, "two tool events and one injected context are folded, not the empty assistant message");
	assert.deepEqual(folded.tools, { bash: 1, read: 1 });
	assert.equal("custom_types" in folded, false);

	const empty = (await listData(session, { roles: ["context"], before: 2 }));
	assert.deepEqual(empty.items, []);
	const hiddenOnly = (await listData(session, { after: 2, before: 6 }));
	assert.deepEqual(hiddenOnly.items, []);
	assert.deepEqual(hiddenOnly.folded_after, { first_seq: 3, last_seq: 4, count: 2, tools: { bash: 1, read: 1 } });

	const expanded = (await listData(session, { roles: ["tool"] }));
	assert.deepEqual(expanded.items.map((item) => [item.seq, item.role, item.tool, item.tool_status]), [[3, "tool", "bash", "ok"], [4, "tool", "read", "ok"]]);
	assert.equal(expanded.items[0]!.content, 'bash {"command":"pwd"}\n--- output ---\nok');
	assert.equal(expanded.items[1]!.content, 'read {"path":"README.md"}\n--- output ---\ncontents');
	assert.equal(expanded.items.every((item) => !("call_seq" in item || "result_seq" in item || "tool_name" in item)), true);

	assert.deepEqual((await searchData(session, { query: "bash", roles: ["tool"] })).items.map(item => item.seq), [3]);
	const injected = (await listData(session, { roles: ["context"] }));
	assert.deepEqual(injected.items.map((item) => [item.role, item.content]), [["context", "injected event"]]);
	assert.equal(turnId.length > 0, true);
});

test("tool summaries and documents preserve pending, errored, and orphan runs", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	append(session, { role: "assistant", content: [{ type: "toolCall", id: "paired", name: "edit", arguments: { path: "😀.md", oldText: "before" } }], stopReason: "toolUse", timestamp: Date.now() });
	toolResult(session, "paired", "edit", "replacement OK", { isError: true });
	append(session, { role: "assistant", content: [{ type: "toolCall", id: "pending", name: "edit", arguments: { path: "pending.md" } }], stopReason: "toolUse", timestamp: Date.now() });
	toolResult(session, "orphan", "edit", "orphan output", {
		nestedCalls: { complete: true, calls: [{ id: "orphan/1", name: "read", arguments: { path: "orphan-nested.md" }, status: "ok" }] },
	});

	const events = (await listData(session, { roles: ["tool"] }));
	// The orphan result ran and succeeded; nothing about its missing call changes that. Only the
	// pending call, which no result ended, is unfinished.
	assert.deepEqual(events.items.map((item) => [item.seq, item.tool_status]), [[2, "error"], [5, "unfinished"], [6, "ok"]]);
	assert.equal(events.items[0]!.content, 'edit {"path":"😀.md","oldText":"before"}\n--- output ---\nreplacement OK');
	assert.equal(events.items[1]!.content, 'edit {"path":"pending.md"}', "an unfinished call claims no output");
	assert.equal(events.items[2]!.content, 'edit (arguments not recorded)\n--- output ---\norphan output\n--- nested calls (complete, 1 recorded) ---\n- orphan/1 read [ok] {"path":"orphan-nested.md"}', "an orphan result invents no arguments, and keeps the nested evidence the host recorded");

	const errored = (await readData(session, { seq: 2 }));
	assert.equal(errored.tool, "edit");
	assert.equal(errored.tool_status, "error");
	assert.equal(errored.text, events.items[0]!.content);
	assert.equal("execution" in errored, false, "arguments are delivered once, in the document");

	const pending = (await readData(session, { seq: 5 }));
	assert.equal(pending.tool_status, "unfinished");

	const orphan = (await readData(session, { seq: 6 }));
	assert.deepEqual(orphan.nested_calls, { call_count: 1, complete: true });
	assert.equal(orphan.text, events.items[2]!.content, "an orphan's nested evidence stays readable despite the missing call");

	assert.deepEqual((await searchData(session, { query: "edit", roles: ["tool"] })).items.map(item => item.seq), [2, 5, 6]);
	assert.deepEqual((await searchData(session, { query: "pending.md", roles: ["tool"] })).items.map(item => item.seq), [5]);
	assert.deepEqual((await searchData(session, { query: "orphan output", roles: ["tool"] })).items.map(item => item.seq), [6]);
	assert.deepEqual((await searchData(session, { query: "orphan-nested.md", roles: ["tool"] })).items.map(item => item.seq), [6], "nested evidence stays findable even when the call it belongs to was never recorded");
});

test("native nested-call records are searchable, readable, and never gain a result or an address", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	toolCall(session, "codemode", "codemode", { script: "run()" });
	toolResult(session, "codemode", "codemode", "script finished", {
		nestedCalls: {
			complete: false,
			calls: [
				{ id: "codemode/1", name: "read", arguments: { path: "nested-needle.md" }, status: "ok", durationMs: 12 },
				{ id: "codemode/2", name: "bash", status: "error", durationMs: 4, error: "exit 1" },
				{ id: "codemode/3", name: "spawn", status: "unfinished" },
			],
		},
	});

	const found = (await searchData(session, { query: "nested-needle" }));
	assert.deepEqual(found.items.map((item) => item.seq), [2], "nested arguments are part of the searchable document");

	const read = (await readData(session, { seq: 2 }));
	assert.deepEqual(read.nested_calls, { call_count: 3, complete: false }, "the host's completeness flag stays unchanged");
	assert.equal(read.text, 'codemode {"script":"run()"}\n--- output ---\nscript finished\n--- nested calls (incomplete, 3 recorded) ---\n- codemode/1 read [ok] 12ms {"path":"nested-needle.md"}\n- codemode/2 bash [error] 4ms error: exit 1 (arguments not recorded)\n- codemode/3 spawn [unfinished] (arguments not recorded)');
	assert.equal(read.next_offset_chars, null);
	assert.equal("execution" in read, false, "nested records are not duplicated outside the document");
	const rendered = read.text;
	for (const [needle, offset] of [["nested-needle.md", earliestMatchOffsetChars(read.text, ["nested-needle.md"])], ["exit 1", earliestMatchOffsetChars(read.text, ["exit 1"])], ["unfinished", earliestMatchOffsetChars(read.text, ["unfinished"])]] as const) {
		assert.ok(offset >= 0 && rendered.slice(offset).startsWith(needle), `nested evidence "${needle}" is readable in the document`);
	}
});

test("absent nested calls mean unavailable, not a known-empty record", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	toolCall(session, "plain", "read", { path: "a.md" });
	toolResult(session, "plain", "read", "contents");
	const listed = (await listData(session, { roles: ["tool"] }));
	assert.equal("nested_calls" in listed.items[0]!, false, "a page row never carries nested-call evidence; one read does");
	const read = (await readData(session, { seq: 2 }));
	assert.equal("nested_calls" in read, false);
	assert.equal(read.text.includes("nested calls"), false);
});

test("oversized arguments and long nested records remain fully pageable and searchable", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	const huge = "x".repeat(TOOL_OUTPUT_MAX_BYTES * 2);
	toolCall(session, "big", "write", { path: "big.md", content: huge });
	toolResult(session, "big", "write", "written", {
		nestedCalls: {
			complete: true,
			calls: Array.from({ length: 400 }, (_, index) => ({ id: `big/${index}`, name: "read", arguments: { path: `p${index}.md` }, status: "ok" as const, durationMs: 1 })),
		},
	});

	let read = (await readData(session, { seq: 2, max_chars: 50_000 }));
	assert.deepEqual(read.nested_calls, { call_count: 400, complete: true }, "the read counts every recorded call, not only the records one page can carry");
	let document = read.text;
	while (read.next_offset_chars !== null) {
		const next = read.next_offset_chars;
		const result = await call(captured, "history_read", { seq: 2, offset_chars: next, max_chars: 50_000 }, ctx);
		assertWithinBudget(result, "bounded document page");
		assert.ok(resultText(result).length > 0);
		read = await readData(session, { seq: 2, offset_chars: next, max_chars: 50_000 });
		assert.ok(read.text.length > 0, "every continuation makes progress");
		document += read.text;
	}
	const expectedCalls = Array.from({ length: 400 }, (_, index) => `- big/${index} read [ok] 1ms {"path":"p${index}.md"}`).join("\n");
	assert.equal(document, `write ${JSON.stringify({ path: "big.md", content: huge })}\n--- output ---\nwritten\n--- nested calls (complete, 400 recorded) ---\n${expectedCalls}`, "paging reconstructs all arguments and all recorded calls exactly");
	assertWithinBudget(await call(captured, "history_read", { seq: 2 }, ctx), "bounded first read");
	assertWithinBudget(await call(captured, "history_list", { roles: ["tool"] }, ctx), "bounded list row");

	const hit = (await searchData(session, { query: "big.md", max_chars_per_item: 40 }));
	assert.deepEqual(hit.items.map((item) => item.seq), [2], "the document still carries the real arguments, so a query still finds them");
	const late = (await searchData(session, { query: "p399.md" })).items[0]!;
	assert.equal(late.seq, 2);
	const resumed = (await readData(session, { seq: 2, offset_chars: late.offset_chars }));
	assert.ok(resumed.text.startsWith(late.content), "read at offset_chars opens the exact leading-context slice shown in search");
	assert.ok(resumed.text.includes("p399.md"), "a query can jump directly to evidence beyond the first read");
});

test("standalone bash execution retains command, output, and truncation path", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	append(session, { role: "bashExecution", command: "echo needle", output: "needle output", exitCode: 0, cancelled: false, truncated: true, fullOutputPath: "/tmp/bash-output.txt", timestamp: Date.now() });
	const raw = await call(captured, "history_list", { roles: ["tool"] }, ctx);
	assert.match(resultText(raw), /output truncated/);
	const found = await listData(session, { roles: ["tool"] });
	assert.equal(found.items.length, 1);
	assert.deepEqual(found.items[0], {
		seq: 1,
		role: "tool",
		created_at: found.items[0]!.created_at,
		tool: "bash",
		tool_status: "ok",
		output_truncated: true,
		full_output_path: "/tmp/bash-output.txt",
		truncated: false,
		content: 'bash {"command":"echo needle"}\n--- output ---\nneedle output',
	});
	const query = (await searchData(session, { roles: ["tool"], query: "NEEDLE OUTPUT" }));
	assert.deepEqual(query.items.map((item) => item.seq), [1]);
	assert.equal(query.items[0]!.offset_chars, 0, "leading context reaches the start of the short event");
	const read = (await readData(session, { seq: 1, offset_chars: query.items[0]!.offset_chars as number }));
	assert.equal(read.text, 'bash {"command":"echo needle"}\n--- output ---\nneedle output');
	assert.equal(read.seq, 1);
	const tight = (await searchData(session, { roles: ["tool"], query: "NEEDLE OUTPUT", max_chars_per_item: 13 }));
	assert.equal((await readData(session, { seq: 1, offset_chars: tight.items[0]!.offset_chars as number })).text, "needle output");
});

test("a truncated tool run without a recorded path still reports output_truncated", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	append(session, { role: "bashExecution", command: "echo big", output: "big output", exitCode: 0, cancelled: false, truncated: true, timestamp: Date.now() });
	const raw = await call(captured, "history_list", { roles: ["tool"] }, ctx);
	assert.match(resultText(raw), /output truncated/);
	const found = await listData(session, { roles: ["tool"] });
	assert.equal(found.items.length, 1);
	const item = found.items[0]!;
	assert.equal(item.output_truncated, true, "the truncation is reported even with no path");
	assert.equal("full_output_path" in item, false, "no path is invented");
	const read = (await readData(session, { seq: 1 }));
	assert.equal(read.output_truncated, true, "the read reports the same truncation");
	assert.equal("full_output_path" in read, false);
});

test("list renders paging and fold recipes across resets, and read renders a neighborhood call", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	for (let i = 0; i < 30; i++) appendText(session, "user", `older window ${i}`);
	session.appendCustomEntry("notesoup/reset-marker", { windowId: "pcw:test:w2" });
	appendText(session, "user", "current window");

	const listed = await call(captured, "history_list", {}, ctx);
	assert.match(rendered(listed), /→ older: \{"before":\d+\}/, "the footer prints the call to page older");

	const earlier = (await listData(session, { before: 31, limit: 30 }));
	assert.deepEqual(earlier.items.map((item) => item.seq), Array.from({ length: 30 }, (_, index) => index + 1));
	const earlierQuery = (await searchData(session, { query: "older window", limit: 30 }));
	assert.equal(earlierQuery.items.length, 30, "search recovers earlier windows without a separate address");
	const current = (await listData(session, { after: 30 }));
	assert.deepEqual(current.items.map((item) => [item.seq, item.content]), [[31, "current window"]], "the reset marker consumes no address");

	toolCall(session, "t1", "bash", { command: "ls" });
	toolResult(session, "t1", "bash", "done");
	appendText(session, "user", "after tools");
	const folded = await call(captured, "history_list", {}, ctx);
	assert.match(rendered(folded), /→ expand: \{"after":\d+,"before":\d+,"roles":\["tool","context"\]\}/, "a folded row prints its own expand recipe");

	appendText(session, "user", "needle read target");
	const hits = (await searchData(session, { query: "needle read target" }));
	const read = await call(captured, "history_read", { seq: hits.items[0]!.seq }, ctx);
	assert.match(rendered(read), /→ history_list: \{"after":\d+,"before":\d+\}/, "a read prints the call for surrounding events");
});

test("history headers carry local ISO timestamps, and preview markers stay inline", async () => {
	const windowId = "w1";
	const at = new Date(2026, 10, 27, 13, 40, 5, 250).toISOString();
	const items: DecodedHistoryItem[] = [
		{ seq: 1, windowId, role: "user", text: "timed needle", createdAt: at },
		{ seq: 2, windowId, role: "assistant", text: "reply without airtime", createdAt: undefined },
	];
	const projection = projectHistory([{ windowId, items }], 2, new Set([1, 2]));
	const stamp = "2026-11-27T13:40:05\\.250[+-]\\d{2}:\\d{2}";

	const listed = await historyList.execute({}, projection);
	assert.ok(listed.ok);
	assert.match(historyList.render(listed), new RegExp(`^seq 1 \\| user \\| ${stamp}\\ntimed needle`), "a timed row prints the local wall clock");
	assert.match(historyList.render(listed), /\nseq 2 \| assistant\nreply without airtime$/, "an untimed row ends at the role");

	const read = await historyRead.execute({ seq: 1 }, projection);
	assert.match(historyRead.render(read), new RegExp(`^seq 1 \\| user \\| ${stamp}\\n→ history_list: \\{"after":0,"before":11\\}`), "a read prints its header and a list recipe");
	const untimedRead = await historyRead.execute({ seq: 2 }, projection);
	assert.match(historyRead.render(untimedRead), /^seq 2 \| assistant\n→ history_list: /);

	// A search match names its start on the header line and marks the cut on the content line.
	const hit = await historySearch.execute({ query: "needle", max_chars_per_item: 5 }, projection);
	assert.ok(hit.ok);
	assert.match(historySearch.render(hit), new RegExp(`^seq 1 \\| user \\| ${stamp} \\| offset_chars 6\\nneedl \\[truncated\\]$`), "a match preview names its start and marks the cut");

	// A match at the document start still prints no offset marker.
	const fromStart = await historySearch.execute({ query: "timed", max_chars_per_item: 5 }, projection);
	assert.ok(fromStart.ok);
	assert.match(historySearch.render(fromStart), new RegExp(`^seq 1 \\| user \\| ${stamp}\\ntimed \\[truncated\\]$`), "a zero offset stays off the header");

	const zeroList = await historyList.execute({ max_chars_per_item: 5 }, projection);
	assert.ok(zeroList.ok);
	assert.doesNotMatch(historyList.render(zeroList), /offset_chars 0/, "a zero offset is not printed");
});

test("compaction summary becomes context and is folded in the default list", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	appendText(session, "user", "before checkpoint");
	session.appendCompaction("summary needle", session.getLeafId()!, 100);
	appendText(session, "assistant", "after checkpoint");
	const regular = (await listData(session, {}));
	assert.deepEqual(regular.items.map((item) => item.role), ["user", "assistant"]);
	const folded = regular.items[1]!.folded_before!;
	assert.equal(folded.count, 1);
	assert.deepEqual(folded.tools, {});
	const contextItems = (await listData(session, { roles: ["context"] }));
	assert.deepEqual(contextItems.items.map((item) => [item.role, item.content]), [["context", "summary needle"]]);
});

test("a query covers every role, carries match offsets and returns empty for empty queries", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	appendText(session, "user", "visible needle");
	session.appendCustomMessageEntry("notesoup/boot", "developer needle", false);
	appendText(session, "assistant", "assistant needle");
	const all = (await searchData(session, { query: "needle" }));
	assert.deepEqual(all.items.map((item) => item.role), ["user", "context", "assistant"]);
	assert.ok(all.items.every((item) => typeof item.seq === "number" && typeof item.offset_chars === "number"));
	const developers = (await searchData(session, { query: "needle", roles: ["context"] }));
	assert.deepEqual(developers.items.map((item) => item.role), ["context"]);
	assert.equal("custom_type" in developers.items[0]!, false);
	const absent = await call(captured, "history_search", { query: "absent" }, ctx);
	assert.deepEqual((await searchData(session, { query: "absent" })).items, []);
	assert.notEqual(rendered(absent).trim(), "", "an empty page says so instead of rendering nothing");
	for (const query of ["", [], ["", ""]]) {
		assert.deepEqual(await searchData(session, { query, context: 1 }), { items: [], has_older: false, has_newer: false });
	}
	assert.deepEqual((await searchData(session, { query: ["", "needle"] })), all, "empty entries do not turn OR into match-all");
});

test("has_older and has_newer round-trip a session with no duplicates and no gaps", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	for (let seq = 1; seq <= 10; seq++) appendText(session, "user", `needle ${seq}`);

	const forward: number[] = [];
	let current = (await listData(session, { after: 0, limit: 3 }));
	assert.deepEqual(current.items.map((item) => item.seq), [1, 2, 3]);
	assert.equal(current.has_older, false, "the first page in `from` oldest has nothing older");
	assert.equal(current.has_newer, true);
	forward.push(...current.items.map((item) => item.seq as number));
	while (current.has_newer) {
		const cursor = { after: current.items.at(-1)!.seq };
		current = (await listData(session, { ...cursor, limit: 3 }));
		forward.push(...current.items.map((item) => item.seq as number));
	}
	assert.deepEqual(forward, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "has_newer visits every event exactly once, in order");

	const backward: number[] = [];
	current = (await listData(session, { limit: 3 }));
	assert.deepEqual(current.items.map((item) => item.seq), [8, 9, 10]);
	assert.equal(current.has_older, true);
	backward.push(...current.items.map((item) => item.seq as number));
	while (current.has_older) {
		const cursor = { before: current.items[0]!.seq };
		current = (await listData(session, { ...cursor, limit: 3 }));
		backward.push(...current.items.map((item) => item.seq as number));
	}
	assert.deepEqual(backward, [8, 9, 10, 5, 6, 7, 2, 3, 4, 1], "has_older walks back with no duplicates and no gaps");
	assert.equal(current.has_older, false);
});

test("query previews start at case-insensitive literal matches and offsets read the same Unicode document", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	const prefix = "😀İ".repeat(1000);
	appendText(session, "user", prefix + "NeEdLe.* trailing");
	const found = (await searchData(session, { query: ["absent", "needle.*"], max_chars_per_item: 8 }));
	assert.equal(found.items.length, 1);
	const hit = found.items[0]!;
	assert.equal(hit.offset_chars, 2000);
	assert.equal("match_offset_chars" in hit, false);
	assert.equal(hit.content, "NeEdLe.*");
	assert.equal(hit.truncated, true);
	const read = (await readData(session, { seq: hit.seq as number, offset_chars: hit.offset_chars as number, max_chars: 8 }));
	assert.equal(read.text, hit.content);
	const listed = (await listData(session, { max_chars_per_item: 8 }));
	assert.equal(listed.items.length, 1);
	assert.equal("offset_chars" in listed.items[0]!, false, "a list preview reports no match offset");
	const atStart = (await searchData(session, { query: "😀", max_chars_per_item: 4 }));
	const zero = atStart.items[0]!;
	assert.equal(zero.offset_chars, 0, "a match at the document start reports an explicit zero offset");
	assert.equal(zero.content, "😀İ😀İ", "an explicit zero offset still previews from the document start");
	assert.equal(zero.truncated, true);
	assert.deepEqual((await searchData(session, { query: "needle.+" })).items, []);
});

test("history_read paginates one document with an accurate limit and a bounded byte cap", async () => {
	const session = manager();
	const captured = makeExtension(session);
	const ctx = context(session);
	const content = "z".repeat(TOOL_OUTPUT_MAX_BYTES * 2);
	appendText(session, "user", content);
	const seq = (await listData(session, { max_chars_per_item: 1 })).items.map(item => item.seq)[0]!;

	// 50k requested chars of 64 KiB of text exceeds the byte cap, so the delivered slice stops short
	// of the request rather than at it.
	const full = await call(captured, "history_read", { seq, max_chars: 50_000 }, ctx);
	assertWithinBudget(full, "history_read page");
	assert.match(resultText(full), /seq 1 \| user/);
	const read = await readData(session, { seq, max_chars: 50_000 });
	assert.equal(read.seq, seq);
	assert.equal(read.total_chars, content.length);
	assert.equal(read.text, content.slice(0, read.text.length), "the delivered slice is a verbatim prefix");
	assert.equal(read.next_offset_chars !== null, true);
	const text = full.content[0]!;
	assert.equal(text.type === "text" && text.text.includes("READ WINDOW"), false, "no READ WINDOW block survives");
	assert.match(text.type === "text" ? text.text : "", /\[truncated at \d+\/\d+ chars; continue at offset_chars=\d+\]$/, "a byte-capped window states delivered/total and where to continue");

	const next = (await readData(session, { seq, offset_chars: read.next_offset_chars!, max_chars: 50_000 }));
	assert.equal(read.text + next.text, content.slice(0, read.text.length + next.text.length));
	assert.equal(Array.from(read.text).length, read.next_offset_chars, "the cursor addresses the first undelivered character");

	const limited = (await readData(session, { seq, max_chars: 10 }));
	assert.equal(limited.text, "z".repeat(10));
	const limitedText = (await call(captured, "history_read", { seq, max_chars: 10 }, ctx)).content[0]!;
	const limitedSuffix = `\n\n[truncated at 10/${content.length} chars; continue at offset_chars=10]`;
	assert.equal(limitedText.type === "text" && limitedText.text.endsWith(limitedSuffix), true, "a count-limited window states where to resume");

	const tail = (await readData(session, { seq, offset_chars: -10 }));
	assert.equal(tail.text, "z".repeat(10));
	assert.equal(tail.next_offset_chars, null, "the true end has no continuation");
	const past = resultTextError(await call(captured, "history_read", { seq, offset_chars: content.length + 1 }, ctx));
	assert.equal(past.code, "invalid_offset");
	assert.match(past.message, new RegExp(`\\b${content.length}\\b`), "the refusal names the real length");
});

test("historyDocument is one deterministic projection of the facts, with no UI header or continuation suffix", async () => {
	const windowId = "w1";
	const items: DecodedHistoryItem[] = [
		{ seq: 2, windowId, role: "user", text: "hello", createdAt: undefined },
		{ seq: 5, windowId, role: "tool_call", text: "", toolName: "read", toolCallId: "call", createdAt: undefined, arguments: { path: "one" } },
		{ seq: 6, windowId, role: "tool", text: "😀 needle", toolName: "read", toolCallId: "call", createdAt: undefined },
		{ seq: 9, windowId, role: "assistant", text: "done", createdAt: undefined },
	];
	const projection = projectHistory([{ windowId, items }], 12, new Set([2, 5, 6, 9]));
	assert.deepEqual([...projection.pairedResults], [[6, 5]], "the pairing consumes the result address instead of aliasing it");
	assert.deepEqual(projection.windows[0]!.items.map((event) => event.seq), [2, 5, 9], "projection does not allocate or renumber native addresses");
	const tool = projection.windows[0]!.items[1]!;
	assert.equal(historyDocument(tool), 'read {"path":"one"}\n--- output ---\n😀 needle');
	assert.equal(historyDocument(projection.windows[0]!.items[0]!), "hello");
	assert.equal(historyDocument(tool).includes("READ WINDOW"), false);
	assert.equal(historyDocument(tool).includes("offset_chars"), false);
	assert.equal(historyDocument(tool).includes("seq "), false, "the document carries no UI identity block");

	const found = await historySearch.execute({ query: "NEEDLE" }, projection);
	assert.equal(found.ok, true);
	if (found.ok) {
		const hit = found.data.items[0] as { seq: number; offset_chars?: number };
		assert.equal(hit.seq, 5);
		assert.equal(hit.offset_chars, 0, "default window fits 37-char leading context before the match");
	}
	const tightFound = await historySearch.execute({ query: "NEEDLE", max_chars_per_item: 6 }, projection);
	assert.equal(tightFound.ok, true);
	if (tightFound.ok) {
		const hit = tightFound.data.items[0] as { seq: number; offset_chars?: number };
		assert.equal(hit.offset_chars, earliestMatchOffsetChars('read {"path":"one"}\n--- output ---\n😀 needle', ["NEEDLE"]));
	}
	const consumed = await historyRead.execute({ seq: 6 }, projection);
	assert.equal(consumed.ok, true);
	if (consumed.ok) assert.equal(consumed.data.seq, 5);
	const offBranch = await historyRead.execute({ seq: 12 }, projection);
	assert.equal(offBranch.ok, false);
	if (!offBranch.ok) assert.equal(offBranch.error.code, "not_on_branch");
	const unknown = await historyRead.execute({ seq: 13 }, projection);
	assert.equal(unknown.ok, false);
	if (!unknown.ok) assert.match(unknown.error.message, /\b13\b.*\b12\b/);
	const listed = await historyList.execute({}, projection);
	assert.equal(listed.ok, true);
	if (listed.ok) assert.equal(listed.data.items.some((item) => item.folded_before?.count === 1) || listed.data.folded_after?.count === 1, true);
});
