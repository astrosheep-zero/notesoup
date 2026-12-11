import assert from "node:assert/strict";
import fs, { mkdtemp, mkdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import zlib, { zstdCompressSync } from "node:zlib";
import { Check } from "typebox/value";
import { localHistoryCorpus, type LocalHistoryRoots } from "../src/history/local.js";
import { parseSessionSelector, type HistoryContext, type HistoryHarness, type HistorySession } from "../src/history/corpus.js";
import { allItems, projectHistory, type DecodedHistoryItem, type HistoryProjection } from "../src/history/history.js";
import { claudeHistoryFromJsonl, offlineClaudeHead, offlineClaudeHistoryFromJsonl } from "../src/history/claude.js";
import { piHistoryFromJsonl } from "../src/history/pi.js";
import { historyList, historySearch, historyRead, historySessions } from "../src/tools/history.js";
import { TOOL_OUTPUT_MAX_BYTES } from "../src/tools/output.js";
import type { Outcome } from "../src/result.js";

const AT = "2026-10-06T01:02:03.000Z";
const CODEX = "019a0000-0000-7000-8000-000000000001";
const WINDOW = "019a0000-0000-7000-8000-000000000010";
const rows = (values: unknown[]) => values.map((value) => JSON.stringify(value) + "\n").join("");
function data<T>(outcome: Outcome<T>): T { assert.ok(outcome.ok, JSON.stringify(outcome)); return outcome.data; }
function refusal(outcome: Outcome<unknown>, code: string): string { assert.ok(!outcome.ok); assert.equal(outcome.error.code, code); return outcome.error.message; }
function projection(text = "needle", role: DecodedHistoryItem["role"] = "user"): HistoryProjection {
	const items: DecodedHistoryItem[] = [1, 2, 3, 4, 5].map((seq) => ({ seq, windowId: "w", role, text: `${text} ${seq}`, createdAt: new Date(Date.parse(AT) + seq * 1000).toISOString() }));
	return projectHistory([{ windowId: "w", items }], 5, new Set(items.map((item) => item.seq)));
}
function descriptor(harness: HistoryHarness, id: string, p = projection()): HistorySession {
	return { harness, id, modifiedAt: 0, load: async () => ({ projection: p }) };
}
function context(sessions: HistorySession[], currentHarness: HistoryHarness = "pi"): HistoryContext {
	return { current: () => projection("current"), corpus: { currentHarness, sessions: async () => sessions } };
}

async function fixture(t: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "notesoup-history-corpus-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const roots = { pi: join(home, ".pi/agent/sessions"), claude: join(home, ".claude/projects"), codex: join(home, ".codex/sessions") };
	async function put(path: string, content: string | Buffer, modified = 1) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, content);
		await utimes(path, modified, modified);
		return path;
	}
	const piPath = await put(join(roots.pi, "--workspace--", "2026-10-06T01-02-03_pi-one.jsonl"), rows([
		{ type: "session", version: 3, id: "pi-one", cwd: "/workspace", timestamp: AT },
		{ type: "message", id: "u", parentId: null, timestamp: AT, message: { role: "user", content: "😀 Pi NEEDLE" } },
		{ type: "message", id: "a", parentId: "u", timestamp: "2026-10-06T01:02:05Z", message: { role: "assistant", content: [{ type: "toolCall", id: "t", name: "read", arguments: { path: "needle.md" } }] } },
		{ type: "message", id: "r", parentId: "a", timestamp: "2026-10-06T01:02:06Z", message: { role: "toolResult", toolCallId: "t", toolName: "read", content: [{ type: "text", text: "needle tool output" }] } },
	]), 10);
	const claudePath = await put(join(roots.claude, "--workspace--", "claude-one.jsonl"), rows([
		{ type: "user", uuid: "c1", parentUuid: null, sessionId: "claude-one", timestamp: "2026-10-06T01:02:04Z", message: { role: "user", content: "Claude needle" } },
		{ type: "system", uuid: "c2", parentUuid: "c1", sessionId: "claude-one", timestamp: "2026-10-06T01:02:07Z", content: "Claude context needle" },
	]), 20);
	const codexText = rows([
		{ type: "session_meta", timestamp: AT, payload: { id: CODEX, cwd: "/workspace", cli_version: "0.160.1", context_window: { window_id: WINDOW } } },
		{ type: "response_item", timestamp: "2026-10-06T01:02:08Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Codex needle" }] } },
	]);
	const codexPath = await put(join(roots.codex, "2026/10/06", `rollout-2026-10-06T01-02-03-${CODEX}.jsonl.zst`), zstdCompressSync(Buffer.from(codexText)), 30);
	const current = descriptor("pi", "current", projection("current"));
	const corpus = localHistoryCorpus({ home, env: {}, summaryCacheRoot: join(home, "history-cache"), current });
	const ctx: HistoryContext = { current: () => projection("current"), corpus };
	return { home, roots, put, ctx, corpus, piPath, claudePath, codexPath, codexText };
}

test("session schemas are optional and non-empty, while the current projection keeps its exact wire shape", async () => {
	for (const operation of [historySessions, historyList, historySearch, historyRead]) {
		const params = operation === historyRead ? { seq: 1 } : operation === historySearch ? { query: "needle" } : {};
		assert.equal(Check(operation.parameters, params), true);
		assert.equal(Check(operation.parameters, { ...params, session: "" }), false);
		assert.equal(Check(operation.parameters, { ...params, session: "claude:a" }), true);
	}
	const p = projection();
	const page = await historyList.execute({ limit: 1 }, p);
	assert.equal("session" in data(page).items[0]!, false);
	assert.equal(data(page).has_older, true);
	assert.match(historyList.render(page), /^seq 5 \| user/);
	assert.doesNotMatch(historyList.render(page), /session/);
	const read = await historyRead.execute({ seq: 3 }, p);
	assert.equal("session" in data(read), false);
	assert.doesNotMatch(historyRead.render(read), /session/);
});

test("single selectors resolve exact before prefix, prefer the current harness, then fall back across harnesses", async () => {
	const ctx = context([descriptor("pi", "same-long"), descriptor("claude", "same"), descriptor("codex", "other-exact"), descriptor("pi", "exact"), descriptor("pi", "exact-long")]);
	assert.equal(data(await historyRead.execute({ session: "same", seq: 1 }, ctx)).session, "pi:same-long");
	assert.equal(data(await historyRead.execute({ session: "claude:same", seq: 1 }, ctx)).session, "claude:same");
	assert.equal(data(await historyRead.execute({ session: "exact", seq: 1 }, ctx)).session, "pi:exact");
	assert.equal(data(await historyRead.execute({ session: "other-", seq: 1 }, ctx)).session, "codex:other-exact");
	refusal(await historyRead.execute({ session: "absent", seq: 1 }, ctx), "unknown_session");
	refusal(await historyList.execute({ session: "dsh:absent" }, ctx), "unknown_session");
	refusal(await historyRead.execute({ session: "pi:exact", seq: 1 }, projection()), "unknown_session");
	for (const session of ["", "wat:id", "pi:", "pi:a:b"]) {
		refusal(await historyList.execute({ session }, ctx), "invalid_session");
	}
	assert.equal(parseSessionSelector("dsh:a").ok, true);
});

test("ambiguous selectors name at most five qualified candidates and never load a guessed session", async () => {
	const sessions = Array.from({ length: 7 }, (_, index) => ({ ...descriptor("pi", `prefix-${index}`), load: async () => { throw new Error("must not load"); } }));
	const ctx = context(sessions);
	const message = refusal(await historyList.execute({ session: "prefix" }, ctx), "ambiguous_session");
	for (let index = 0; index < 5; index++) assert.ok(message.includes(`pi:prefix-${index}`));
	assert.ok(!message.includes("pi:prefix-5"));
	refusal(await historyRead.execute({ session: "prefix", seq: 1 }, ctx), "ambiguous_session");
	const foreign = context([descriptor("claude", "same"), descriptor("codex", "same")]);
	const across = refusal(await historyList.execute({ session: "same" }, foreign), "ambiguous_session");
	assert.match(across, /claude:same/);
	assert.match(across, /codex:same/);
});

test("all single-session recipes preserve the resolved identity, including folded expand and read neighborhood", async () => {
	const p = projectHistory([{ windowId: "w", items: [
		{ seq: 1, windowId: "w", role: "user", text: "first" },
		{ seq: 2, windowId: "w", role: "system", text: "hidden context" },
		{ seq: 3, windowId: "w", role: "user", text: "middle" },
		{ seq: 4, windowId: "w", role: "assistant", text: "last" },
	] }], 4, new Set([1, 2, 3, 4]));
	const ctx = context([descriptor("claude", "target-session", p)]);
	const filters = { roles: ["user", "assistant"] as ("user" | "assistant")[], limit: 1, max_chars_per_item: 3 };
	const page = await historyList.execute({ session: "claude:target", before: 5, ...filters }, ctx);
	assert.equal(data(page).has_older, true);
	assert.deepEqual(JSON.parse(/→ older: (\{[^}]+\})/.exec(historyList.render(page))![1]!), { session: "claude:target-session", ...filters, before: 4 });
	const first = await historyList.execute({ session: "target", after: 0, before: 5, ...filters }, ctx);
	assert.equal(data(first).has_newer, true);
	assert.deepEqual(JSON.parse(/→ newer: (\{[^}]+\})/.exec(historyList.render(first))![1]!), { session: "claude:target-session", ...filters, after: 1 });
	const foldPage = await historyList.execute({ session: "target", limit: 3 }, ctx);
	const expand = /→ expand: (\{[^\n]+\})/.exec(historyList.render(foldPage));
	assert.ok(expand);
	const recipe = JSON.parse(expand[1]!);
	assert.equal(recipe.session, "claude:target-session");
	assert.deepEqual(data(await historyList.execute(recipe, ctx)).items.map((item) => item.seq), [2]);
	assert.match(historyList.render(foldPage), /=== session claude:target-session ===\nseq 1 \| user/);
	const read = await historyRead.execute({ session: "target", seq: 3 }, ctx);
	assert.equal(data(read).session, "claude:target-session");
	assert.match(historyRead.render(read), /^session claude:target-session \| seq 3 \| user/);
	assert.match(historyRead.render(read), /→ history_list: .*"session":"claude:target-session"/);
	const searched = await historySearch.execute({ session: "target", query: ["first", "middle", "last"], ...filters }, ctx);
	const continuation = JSON.parse(/→ older: (\{[^\n]+\})/.exec(historySearch.render(searched))![1]!);
	assert.equal(continuation.session, "claude:target-session");
	assert.deepEqual(data(await historySearch.execute(continuation, ctx)).items.map((item) => item.seq), [3]);
});

test("recipes expand a fold at seq 1 and read its neighborhood from the start", async () => {
	const p = projectHistory([{ windowId: "w", items: [
		{ seq: 1, windowId: "w", role: "system", text: "context one" },
		{ seq: 2, windowId: "w", role: "system", text: "context two" },
		{ seq: 3, windowId: "w", role: "user", text: "hello" },
	] }], 3, new Set([1, 2, 3]));
	const ctx = context([descriptor("claude", "first-fold", p)]);
	const folded = await historyList.execute({ session: "first-fold", before: 3 }, ctx);
	assert.match(historyList.render(folded), /^=== session claude:first-fold ===\nseqs 1-2/);
	const expand = /→ expand: (\{[^\n]+\})/.exec(historyList.render(folded));
	assert.ok(expand);
	const recipe = JSON.parse(expand[1]!);
	assert.equal(recipe.after, 0);
	assert.ok(Check(historyList.parameters, recipe));
	assert.deepEqual(data(await historyList.execute(recipe, ctx)).items.map((item) => item.seq), [1, 2]);
	const read = await historyRead.execute({ session: "first-fold", seq: 3 }, ctx);
	const neighborhood = /→ history_list: (\{[^\n]+\})/.exec(historyRead.render(read));
	assert.ok(neighborhood);
	const nearby = JSON.parse(neighborhood[1]!);
	assert.equal(nearby.after, 0);
	assert.ok(Check(historyList.parameters, nearby));
	assert.ok(data(await historyList.execute(nearby, ctx)).items.length > 0);
});

test("bounds and wildcard refusals precede discovery, and read accepts no wildcard selector", async () => {
	const ctx: HistoryContext = { current: () => { throw new Error("must not load current"); }, corpus: { currentHarness: "pi", sessions: async () => { throw new Error("must not discover"); } } };
	refusal(await historyList.execute({ session: "pi:*" }, ctx), "invalid_session");
	refusal(await historyList.execute({ session: "*", after: 1 }, ctx), "invalid_session");
	refusal(await historySessions.execute({ since: "3" }, ctx), "invalid_bounds");
	refusal(await historyRead.execute({ session: "*", seq: 1 }, ctx), "invalid_session");
	refusal(await historySearch.execute({ session: "*", query: "needle", since: "3" }, ctx), "invalid_bounds");
	assert.deepEqual(data(await historySearch.execute({ session: "*", query: "" }, ctx)), { items: [], has_older: false, has_newer: false });
});

test("native filesystem discovery decodes three harnesses, compressed Codex, and keeps source bytes/mtime unchanged", async (t) => {
	const f = await fixture(t);
	const paths = [f.piPath, f.claudePath, f.codexPath];
	const before = await Promise.all(paths.map(async (path) => ({ bytes: await readFile(path), time: (await stat(path)).mtimeMs })));
	const sessions = await f.corpus.sessions();
	assert.deepEqual(sessions.map((session) => `${session.harness}:${session.id}`), ["pi:current", `codex:${CODEX}`, "claude:claude-one", "pi:pi-one"]);
	const expected: [string, number, string][] = [["pi:pi-one", 1, "😀 Pi NEEDLE"], ["claude:claude-one", 1, "Claude needle"], [`codex:${CODEX}`, 2, "Codex needle"]];
	for (const [session, seq, text] of expected) {
		const read = await historyRead.execute({ session, seq }, f.ctx);
		assert.equal(data(read).text, text);
		assert.equal(data(read).session, session);
		assert.match(historyRead.render(read), new RegExp(`^session ${session} \\| seq ${seq} \\|`));
	}
	const tool = data(await historyRead.execute({ session: "pi:pi-one", seq: 3 }, f.ctx));
	assert.equal(tool.tool, "read");
	assert.match(tool.text, /needle\.md.*\n--- output ---\nneedle tool output/);
	assert.equal(data(await historyRead.execute({ session: "pi:pi-one", seq: 4 }, f.ctx)).seq, 3);
	for (let index = 0; index < paths.length; index++) {
		assert.deepEqual(await readFile(paths[index]!), before[index]!.bytes);
		assert.equal((await stat(paths[index]!)).mtimeMs, before[index]!.time);
	}
});

test("wildcard query merges every role chronologically, limits from either end, and returns no folds/cursors", async (t) => {
	const { ctx } = await fixture(t);
	const result = await historySearch.execute({ session: "*", query: ["", "nEeDlE"], limit: 20 }, ctx);
	const page = data(result);
	assert.deepEqual(page.items.map((item) => "role" in item ? [item.session, item.seq, item.role] : null), [
		["pi:pi-one", 1, "user"], ["claude:claude-one", 1, "user"], ["pi:pi-one", 3, "tool"], ["claude:claude-one", 2, "context"], [`codex:${CODEX}`, 2, "assistant"],
	]);
	assert.equal(page.has_older, false);
	assert.equal(page.has_newer, false);
	const newestResult = await historySearch.execute({ session: "*", query: "needle", limit: 2 }, ctx);
	const newest = data(newestResult);
	assert.deepEqual(newest.items, page.items.slice(-2));
	assert.equal(newest.has_older, true);
	assert.equal(newest.has_newer, false);
	const oldestResult = await historySearch.execute({ session: "*", query: "needle", limit: 2, since: "2026-10-06" }, ctx);
	const oldest = data(oldestResult);
	assert.deepEqual(oldest.items, page.items.slice(0, 2));
	assert.equal(oldest.has_older, false);
	assert.equal(oldest.has_newer, true);
	const filtered = data(await historySearch.execute({ session: "*", query: "needle", roles: ["tool", "context"], since: "2026-10-06T01:02:04", until: "2026-10-06T01:02:07Z" }, ctx));
	assert.deepEqual(filtered.items.map((item) => item.role), ["tool"]);
	const harness = data(await historySearch.execute({ session: "claude:*", query: "needle" }, ctx));
	assert.ok(harness.items.every((item) => "session" in item && item.session === "claude:claude-one"));
	assert.equal(data(await historySearch.execute({ session: "pi:absent*", query: "needle" }, ctx)).items.length, 0);
	const text = historySearch.render(result);
	assert.deepEqual([...text.matchAll(/^=== session (.+) ===$/gm)].map(match => match[1]), ["pi:pi-one", "claude:claude-one", `codex:${CODEX}`]);
	assert.match(text, /=== session pi:pi-one ===\ncwd \/workspace\nseq 1 \| user[\s\S]*?\nseq 3 \| tool[\s\S]*?\n=== session claude:claude-one ===/);
});

test("bounded wildcard search scans every session and orders untimed and tied matches", async () => {
	const seen: string[] = [];
	const sessions = ["z", "a", "m"].map((id): HistorySession => ({
		harness: "pi", id, modifiedAt: 0,
		async load() {
			seen.push(id);
			const items: DecodedHistoryItem[] = Array.from({ length: 200 }, (_, index) => ({
				seq: index + 1, windowId: "w", role: "user", text: `needle ${index}`,
				...(index < 2 ? {} : { createdAt: AT }),
			}));
			return { projection: projectHistory([{ windowId: "w", items }], 200, new Set(items.map((item) => item.seq))) };
		},
	}));
	const ctx = context(sessions);
	const ids = (page: ReturnType<typeof data<import("../src/history/query.js").HistoryPage>>) => page.items.map((item) => "seq" in item ? [item.session, item.seq] : null);
	assert.deepEqual(ids(data(await historySearch.execute({ session: "*", query: "needle", since: "2026-10-06", limit: 3 }, ctx))), [["pi:a", 3], ["pi:a", 4], ["pi:a", 5]]);
	assert.deepEqual(seen, ["z", "a", "m"]);
	seen.length = 0;
	assert.deepEqual(ids(data(await historySearch.execute({ session: "*", query: "needle", limit: 3 }, ctx))), [["pi:z", 198], ["pi:z", 199], ["pi:z", 200]]);
	assert.deepEqual(seen, ["z", "a", "m"]);
});

test("history_sessions browses recent sessions with cwd/counts/spans, while history_search returns empty for empty queries", async (t) => {
	const { ctx } = await fixture(t);
	const result = await historySessions.execute({}, ctx);
	const page = data(result);
	assert.deepEqual(page.sessions.map((entry) => [entry.session, entry.representative.seq, entry.representative.role]), [
		["pi:current", 1, "user"],
		[`codex:${CODEX}`, 2, "assistant"],
		["claude:claude-one", 1, "user"],
		["pi:pi-one", 1, "user"],
	]);
	assert.equal(page.has_older, false);
	assert.equal(page.has_newer, false);
	const rendered = historySessions.render(result);
	assert.match(rendered, /=== session pi:pi-one ===\ncwd \/workspace \| 2 events \| /);
	for (const query of ["", [], ["", ""]]) {
		assert.deepEqual(data(await historySearch.execute({ session: "*", query }, ctx)), { items: [], has_older: false, has_newer: false });
	}
	const harness = data(await historySessions.execute({ session: "claude:*" }, ctx));
	assert.deepEqual(harness.sessions.map((entry) => entry.session), ["claude:claude-one"]);
	assert.equal(data(await historySessions.execute({ session: "pi:absent*" }, ctx)).sessions.length, 0);
});

test("history_sessions uses update time consistently and bounds each cold page to limit+1 reads", async () => {
	const loaded: number[] = [];
	const sessions = Array.from({ length: 25 }, (_, index): HistorySession => {
		const createdAt = new Date(Date.parse(AT) + index * 1000).toISOString();
		return {
			harness: "pi", id: `s-${index}`, modifiedAt: index,
			async load(queries) {
				assert.equal(queries, undefined);
				loaded.push(index);
				return { projection: projectHistory([{ windowId: "w", items: [{ seq: 1, windowId: "w", role: "user", text: `topic ${index}`, createdAt }] }], 1, new Set([1])) };
			},
		};
	});
	const ctx = context(sessions);
	const recent = data(await historySessions.execute({}, ctx));
	assert.equal(recent.has_older, true);
	assert.equal(recent.has_newer, false);
	assert.deepEqual(loaded, Array.from({ length: 21 }, (_, index) => 24 - index));
	assert.deepEqual(recent.sessions.map((entry) => entry.session), Array.from({ length: 20 }, (_, index) => `pi:s-${24 - index}`));
	loaded.length = 0;
	const oldest = data(await historySessions.execute({ since: AT, limit: 2 }, ctx));
	assert.equal(oldest.has_older, false);
	assert.equal(oldest.has_newer, true);
	// index 0 is AT (excluded by exclusive `since: AT`), so index 1, 2, 3 are loaded to fill 2 + 1 lookahead.
	assert.deepEqual(loaded, [0, 1, 2, 3]);
	assert.deepEqual(oldest.sessions.map((entry) => entry.session), ["pi:s-1", "pi:s-2"]);
	loaded.length = 0;
	const pattern = data(await historySessions.execute({ session: "pi:s-2*", limit: 2 }, ctx));
	assert.deepEqual(loaded, [24, 23, 22]);
	assert.deepEqual(pattern.sessions.map((entry) => entry.session), ["pi:s-24", "pi:s-23"]);
	const all = data(await historySessions.execute({ limit: 25 }, ctx));
	assert.equal(all.has_older, false);
	assert.equal(all.has_newer, false);

	// File update order need not agree with message timestamps. Ties and clock skew must not lose sessions.
	for (const s of sessions) s.modifiedAt = Math.floor((25 - Number(s.id.slice(2))) / 2) * 1000;
	for (const since of [undefined, AT]) {
		let cursor: string | undefined;
		const seen: string[] = [];
		do {
			loaded.length = 0;
			const result = await historySessions.execute({ since, limit: 2, cursor }, ctx);
			const page = data(result);
			seen.push(...page.sessions.map((entry) => entry.session));
			assert.ok(loaded.length <= 3, "cursor discards prior pages before decoding");
			const footer = /→ (?:older|newer): (\{[^\n]+\})/.exec(historySessions.render(result));
			cursor = footer ? JSON.parse(footer[1]!).cursor : undefined;
		} while (cursor);
		const expected = sessions.filter((s) => since === undefined || s.id !== "s-0")
			.sort((a, b) => (since ? a.modifiedAt - b.modifiedAt : b.modifiedAt - a.modifiedAt) || a.id.localeCompare(b.id))
			.map((s) => `pi:${s.id}`);
		assert.deepEqual(seen, expected);
	}
});

test("session representatives respect visibility, role/time filters, opening users and dialogue/any fallbacks", async () => {
	const at = (seconds: number) => new Date(Date.parse(AT) + seconds * 1000).toISOString();
	const messages: [DecodedHistoryItem["role"], string, number][] = [
		["system", "early context", 0], ["user", "", 0], ["user", "opening topic", 1],
		["assistant", "visible reply", 2], ["user", "later topic", 3], ["tool", "tool output", 4],
		["assistant", "", 5], ["system", "late context", 6],
	];
	const p = projectHistory([{ windowId: "w", items: messages.map(([role, text, seconds], index) => ({ seq: index + 1, windowId: "w", role, text, createdAt: at(seconds) })) }], 8, new Set([1, 2, 3, 4, 5, 6, 7, 8]));
	const ctx = context([descriptor("claude", "topic", p)]);
	const chosen = async (params: Partial<Parameters<typeof historySessions.execute>[0]>) => data(await historySessions.execute({ session: "*", ...params }, ctx)).sessions.map((entry) => entry.representative.seq);
	assert.deepEqual(await chosen({}), [3]);
	assert.deepEqual(await chosen({ roles: ["user"] }), [5]);
	assert.deepEqual(await chosen({ roles: ["assistant"] }), [4]);
	assert.deepEqual(await chosen({ roles: ["user", "assistant"] }), [5]);
	assert.deepEqual(await chosen({ roles: ["context", "tool"] }), [8]);
	assert.deepEqual(await chosen({ roles: ["tool"] }), [6]);
	assert.deepEqual(await chosen({ roles: [] }), []);
	assert.deepEqual(await chosen({ since: at(1), until: at(3) }), [4]);
	assert.deepEqual(await chosen({ since: at(2) }), [5]);
	assert.deepEqual(await chosen({ until: at(1) }), [1]);
	assert.deepEqual(await chosen({ since: at(4) }), [8]);
	assert.deepEqual(await chosen({ since: at(4), roles: ["user"] }), []);
	const noUsers = { ...p, windows: p.windows.map((window) => ({ ...window, items: window.items.filter((item) => item.role !== "user") })) };
	const fallback = data(await historySessions.execute({}, context([descriptor("pi", "assistant-topic", noUsers)])));
	assert.deepEqual(fallback.sessions.map((entry) => entry.representative.seq), [4]);
});

test("empty, filtered-out and unavailable sessions do not consume overview slots", async () => {
	const loaded: string[] = [];
	const sessions = [
		{ ...descriptor("pi", "broken"), modifiedAt: 6, load: async () => { throw new Error("unreadable"); } },
		{ ...descriptor("pi", "empty", projectHistory([], 0, new Set())), modifiedAt: 5 },
		{ ...descriptor("pi", "filtered", projection("context", "system")), modifiedAt: 4 },
		{ ...descriptor("pi", "topic"), modifiedAt: 3 },
		{ ...descriptor("pi", "topic-two"), modifiedAt: 2 },
		{ ...descriptor("pi", "unneeded"), modifiedAt: 1, load: async () => { throw new Error("must not load beyond limit+1"); } },
	].map((session) => ({ ...session, async load() { loaded.push(session.id); return session.load(); } }));
	const page = data(await historySessions.execute({ roles: ["user"], limit: 1 }, context(sessions)));
	assert.deepEqual(page.sessions.map((entry) => entry.session), ["pi:topic"]);
	assert.equal(page.has_older, true);
	assert.ok(loaded.includes("empty") && loaded.includes("filtered") && !loaded.includes("unneeded"));
	assert.equal(data(await historySessions.execute({}, context([]))).sessions.length, 0);
});

test("wildcard queries reach lazy loaders and pre-filtered misses are not errors", async () => {
	const seen: (readonly string[] | undefined)[] = [];
	const ctx = context([
		{ ...descriptor("pi", "miss"), async load(queries) { seen.push(queries); return undefined; } },
		{ ...descriptor("pi", "broken"), async load(queries) { seen.push(queries); throw new Error("unsupported"); } },
		{ ...descriptor("claude", "hit"), async load(queries) { seen.push(queries); return { projection: projection("other") }; } },
	]);
	const page = data(await historySearch.execute({ session: "*", query: ["", "needle", "other"] }, ctx));
	assert.equal(page.items.length, 5);
	assert.ok(page.items.every((item) => item.session === "claude:hit"));
	assert.deepEqual(seen, [["needle", "other"], ["needle", "other"], ["needle", "other"]]);
	refusal(await historyList.execute({ session: "pi:miss" }, ctx), "history_unavailable");
	refusal(await historyRead.execute({ session: "pi:broken", seq: 1 }, ctx), "history_unavailable");
});

test("query offsets and text continuation retain cross-session identity and Unicode coordinates", async (t) => {
	const { ctx } = await fixture(t);
	const result = await historySearch.execute({ session: "pi:pi-one", query: "NEEDLE", roles: ["user"], max_chars_per_item: 3 }, ctx);
	assert.match(historySearch.render(result), /^=== session pi:pi-one ===\ncwd \/workspace\nseq 1 \| user \| [^|\n]+ \| offset_chars 5\nNEE \[truncated\]/);
	const page = data(result);
	const hit = page.items[0]!;
	assert.ok("seq" in hit);
	assert.equal(hit.offset_chars, 5);
	assert.equal(hit.content, "NEE");
	const read = data(await historyRead.execute({ session: hit.session, seq: hit.seq, offset_chars: hit.offset_chars, max_chars: 3 }, ctx));
	assert.equal(read.text, hit.content);
	assert.equal(read.next_offset_chars, 8);
	const tail = data(await historyRead.execute({ session: read.session, seq: hit.seq, offset_chars: read.next_offset_chars! }, ctx));
	assert.equal(tail.text, "DLE");
	assert.equal(tail.session, "pi:pi-one");
});

test("wildcard glob metacharacters other than * stay literal, with deterministic timestamp ties", async () => {
	const ctx = context([descriptor("pi", "a.b"), descriptor("pi", "axb"), descriptor("claude", "a.b")]);
	const page = data(await historySearch.execute({ session: "a.*", query: "needle", limit: 500 }, ctx));
	assert.ok(page.items.every((item) => "session" in item && ["pi:a.b", "claude:a.b"].includes(item.session!)));
	assert.deepEqual(page.items.slice(0, 2).map((item) => "session" in item ? item.session : ""), ["claude:a.b", "pi:a.b"]);
});

test("root overrides/env homes are hermetic, missing roots are empty, and foreign reads never require the current projection", async (t) => {
	const f = await fixture(t);
	const roots: LocalHistoryRoots = { pi: f.roots.pi, claude: null, codex: null };
	const current = { harness: "dsh" as const, id: "unreadable", load: async () => { throw new Error("current unavailable"); } };
	const ctx: HistoryContext = { current: () => { throw new Error("must not read current"); }, corpus: localHistoryCorpus({ roots, env: {}, summaryCacheRoot: join(f.home, "history-cache"), home: join(f.home, "absent"), current }) };
	assert.equal(data(await historyRead.execute({ session: "pi:pi-one", seq: 1 }, ctx)).session, "pi:pi-one");
	assert.equal(data(await historySearch.execute({ session: "pi:*", query: "needle" }, ctx)).items.length, 2);
	const env = { PI_CODING_AGENT_DIR: dirname(f.roots.pi), CLAUDE_CONFIG_DIR: dirname(f.roots.claude), CODEX_HOME: dirname(f.roots.codex) };
	const configured = localHistoryCorpus({ current, summaryCacheRoot: join(f.home, "history-cache"), home: join(f.home, "absent"), env });
	assert.equal((await configured.sessions()).length, 4);
	const explicit = localHistoryCorpus({ current, summaryCacheRoot: join(f.home, "history-cache"), home: join(f.home, "absent"), env: { NOTESOUP_HISTORY_PI_ROOT: f.roots.pi, NOTESOUP_HISTORY_CLAUDE_ROOT: f.roots.claude, NOTESOUP_HISTORY_CODEX_ROOT: f.roots.codex } });
	assert.equal((await explicit.sessions()).length, 4);
	refusal(await historyRead.execute({ session: "dsh:unreadable", seq: 1 }, ctx), "history_unavailable");
});

test("DSH service descriptors participate in resolution/search only when supplied; a live descriptor wins over disk", async (t) => {
	const f = await fixture(t);
	const corpus = localHistoryCorpus({ home: f.home, env: {}, summaryCacheRoot: join(f.home, "history-cache"), current: descriptor("pi", "pi-one", projection("live needle")), dshSessions: async () => [descriptor("dsh", "dsh-one", projection("DSH needle", "system"))] });
	const ctx: HistoryContext = { current: () => projection(), corpus };
	assert.equal(data(await historyRead.execute({ session: "dsh:dsh", seq: 1 }, ctx)).session, "dsh:dsh-one");
	assert.equal(data(await historyRead.execute({ session: "pi-one", seq: 1 }, ctx)).text, "live needle 1");
	const page = data(await historySearch.execute({ session: "dsh:*", query: "needle" }, ctx));
	assert.equal(page.items.length, 5);
	assert.ok(page.items.every((item) => "role" in item && item.role === "context"));
	assert.equal((await corpus.sessions()).filter((session) => session.harness === "pi" && session.id === "pi-one").length, 1);
});

test("oversized cross-session reads/searches obey the rendered text budget and retain canonical identities", async () => {
	const p = projection("😀".repeat(40_000));
	const ctx = context([descriptor("codex", "long-id", p)]);
	const list = await historySearch.execute({ session: "*", query: "😀", max_chars_per_item: 50_000, limit: 500 }, ctx);
	const page = data(list);
	assert.ok(Buffer.byteLength(historySearch.render(list)) <= TOOL_OUTPUT_MAX_BYTES);
	assert.equal(page.items.length, 1);
	assert.equal(page.has_older, true);
	assert.equal(page.has_newer, false);
	const item = page.items[0]!;
	assert.ok("seq" in item && item.truncated);
	assert.equal(item.session, "codex:long-id");
	const read = await historyRead.execute({ session: item.session, seq: item.seq, max_chars: 50_000 }, ctx);
	assert.ok(Buffer.byteLength(historyRead.render(read)) <= TOOL_OUTPUT_MAX_BYTES);
	assert.equal(data(read).session, "codex:long-id");
	assert.ok(data(read).next_offset_chars! > 0);
	const overview = await historySessions.execute({ session: "*", max_chars_per_item: 50_000 }, ctx);
	assert.ok(Buffer.byteLength(historySessions.render(overview)) <= TOOL_OUTPUT_MAX_BYTES);
	assert.equal(data(overview).sessions.length, 1);
	assert.equal(data(overview).has_older, false);
	assert.equal(data(overview).has_newer, false);
});

test("wildcard byte budgets report retained candidates beyond either end", async () => {
	const ctx = context([descriptor("pi", "large", projection("needle " + "x".repeat(20_000)))]);
	for (const since of [undefined, AT]) {
		const result = await historySearch.execute({ session: "*", query: "needle", since, limit: 5, max_chars_per_item: 50_000 }, ctx);
		const page = data(result);
		assert.ok(page.items.length < 5);
		assert.equal(page.has_older, since === undefined);
		assert.equal(page.has_newer, since !== undefined);
	}
});

test("qualified lookup and current-harness matches do not inspect unrelated roots", async (t) => {
	const f = await fixture(t);
	const notDirectory = join(f.home, "not-a-directory");
	await writeFile(notDirectory, "unrelated root must not be traversed");
	const current = descriptor("pi", "current");
	const ctx: HistoryContext = { current: () => projection(), corpus: localHistoryCorpus({ current, summaryCacheRoot: join(f.home, "history-cache"), roots: { pi: f.roots.pi, claude: notDirectory, codex: null }, env: {} }) };
	assert.equal(data(await historyRead.execute({ session: "pi-one", seq: 1 }, ctx)).session, "pi:pi-one");
	assert.equal(data(await historyRead.execute({ session: "pi:pi-one", seq: 1 }, ctx)).session, "pi:pi-one");
	assert.equal(data(await historySearch.execute({ session: "pi:*", query: "needle" }, ctx)).items.length, 7);
});

test("cross-session Claude gaps are visible even on an empty page, budgeted, and preserve leading-context Unicode offsets", async (t) => {
	const f = await fixture(t);
	const leadEmojis = "😀".repeat(60);
	await f.put(f.claudePath, rows([{ type: "assistant", uuid: "head", parentUuid: "missing", sessionId: "claude-one", timestamp: AT, message: { role: "assistant", content: leadEmojis + "needle" + "x".repeat(50_000) } }]));
	const empty = await historySearch.execute({ session: "claude:claude-one", query: "absent" }, f.ctx);
	assert.equal(data(empty).items.length, 0);
	assert.match(data(empty).notice!, /missing ancestor.*"missing"/);
	const emptyText = historySearch.render(empty);
	assert.match(emptyText, /=== session claude:claude-one ===\nNo events match/);
	assert.ok(emptyText.includes(data(empty).notice!), "the gap notice survives an empty page");
	const list = await historySearch.execute({ session: "claude:*", query: "needle", max_chars_per_item: 50_000 }, f.ctx);
	assert.ok(Buffer.byteLength(historySearch.render(list)) <= TOOL_OUTPUT_MAX_BYTES);
	const hit = data(list).items[0]!;
	assert.ok("seq" in hit);
	assert.equal(hit.offset_chars, 12, "48 code points of leading context before matchOffset 60 starts at code point 12");
	const read = await historyRead.execute({ session: hit.session, seq: hit.seq, offset_chars: hit.offset_chars, max_chars: 50_000 }, f.ctx);
	assert.match(data(read).notice!, /history is incomplete/);
	assert.ok(data(read).text.startsWith("😀".repeat(48) + "needle"));
	assert.ok(!data(read).text.includes("missing ancestor"));
	assert.ok(Buffer.byteLength(historyRead.render(read)) <= TOOL_OUTPUT_MAX_BYTES);
});

test("wildcard history_search omits gap notices for sessions absent from the returned page", async (t) => {
	const f = await fixture(t);
	await f.put(f.claudePath, rows([
		{ type: "api-request-blob", payload: "raw-only-token" },
		{ type: "assistant", uuid: "head", parentUuid: "missing", sessionId: "claude-one", timestamp: "2026-10-05T10:00:00.000Z", message: { role: "assistant", content: "needle older" } },
	]));
	// Raw prefilter hit inside non-message metadata yields 0 matches and no notice on a wildcard query.
	const wildEmpty = await historySearch.execute({ session: "claude:*", query: "raw-only-token" }, f.ctx);
	assert.equal(data(wildEmpty).items.length, 0);
	assert.equal(data(wildEmpty).notice, undefined);
	assert.equal(historySearch.render(wildEmpty), "No events match these filters.");
	// When a broken session's hit is evicted by limit, its notice does not pollute the page either.
	const evicted = await historySearch.execute({ session: "*", query: "needle", limit: 1 }, f.ctx);
	assert.equal(data(evicted).items.length, 1);
	assert.notEqual(data(evicted).items[0]!.session, "claude:claude-one");
	assert.equal(data(evicted).notice, undefined);
	// When the broken session DOES appear in the returned page, its notice is shown.
	const included = await historySearch.execute({ session: "claude:*", query: "needle" }, f.ctx);
	assert.equal(data(included).items.length, 1);
	assert.match(data(included).notice!, /session claude:claude-one:.*missing ancestor.*"missing"/);
});

test("wildcards skip corrupt and unreadable sessions, while single-session lists and reads still refuse", async (t) => {
	const f = await fixture(t);
	await f.put(join(f.roots.pi, "--workspace--", "2026-10-06_broken.jsonl"), "not-json needle\n", 100);
	const sessions = await f.corpus.sessions();
	await rm(f.claudePath);
	const ctx: HistoryContext = { current: () => projection(), corpus: { currentHarness: "pi", sessions: async () => sessions } };
	const dirRes = data(await historySessions.execute({ session: "*" }, ctx));
	assert.ok(dirRes.sessions.length > 0);
	assert.ok(dirRes.sessions.every((entry) => entry.session !== "pi:broken" && entry.session !== "claude:claude-one"));
	const searchRes = data(await historySearch.execute({ session: "*", query: "needle" }, ctx));
	assert.ok(searchRes.items.length > 0);
	assert.ok(searchRes.items.every((item) => item.session !== "pi:broken" && item.session !== "claude:claude-one"));
	for (const session of ["pi:broken", "claude:claude-one"]) {
		assert.ok(refusal(await historySearch.execute({ session, query: "absent" }, ctx), "history_unavailable").includes(session));
		refusal(await historyRead.execute({ session, seq: 1 }, ctx), "history_unavailable");
	}
});

test("escaped streaming misses never call whole-file reads, synchronous decompression, or strict JSON parsing", async (t) => {
	const f = await fixture(t), read = fs.readFile, decompress = zlib.zstdDecompressSync, parse = JSON.parse;
	for (const path of [f.piPath, f.claudePath]) await f.put(path, (await readFile(path, "utf8")).replace(/needle/iu, String.raw`\u006eeedle`));
	const escapedCodex = f.codexText.replace("needle", String.raw`\u006eeedle`);
	await f.put(f.codexPath, zstdCompressSync(Buffer.from(escapedCodex)));
	const fullReads: string[] = [];
	let decompressions = 0, parses = 0;
	t.mock.method(fs, "readFile", (...args: Parameters<typeof fs.readFile>) => { fullReads.push(String(args[0])); return read(...args); });
	t.mock.method(zlib, "zstdDecompressSync", (...args: Parameters<typeof decompress>) => { decompressions++; return decompress(...args); });
	t.mock.method(JSON, "parse", (...args: Parameters<typeof parse>) => { parses++; return parse(...args); });
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	for (const compressed of [true, false]) {
		if (!compressed) { await rm(f.codexPath); await f.put(f.codexPath.replace(/\.zst$/, ""), escapedCodex); }
		for (const session of (await f.corpus.sessions()).filter((session) => session.id !== "current")) assert.equal(await session.load(["absentword"]), undefined, session.harness);
	}
	assert.deepEqual(fullReads, []);
	assert.equal(decompressions, 0);
	assert.equal(parses, 0);
});

test("Codex local query handoff reads each full source once per load, compressed or plain", async (t) => {
	const f = await fixture(t), read = fs.readFile, decompress = zlib.zstdDecompressSync;
	const fullReads: string[] = [];
	let decompressions = 0;
	t.mock.method(fs, "readFile", (...args: Parameters<typeof fs.readFile>) => { fullReads.push(String(args[0])); return read(...args); });
	t.mock.method(zlib, "zstdDecompressSync", (...args: Parameters<typeof decompress>) => { decompressions++; return decompress(...args); });
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	for (const compressed of [true, false]) {
		const path = compressed ? f.codexPath : f.codexPath.replace(/\.zst$/, "");
		const put = (text: string) => f.put(path, compressed ? zstdCompressSync(Buffer.from(text)) : text, 100);
		await put(f.codexText);
		const session = (await f.corpus.sessions("codex"))[0]!;
		for (const queries of [undefined, [], ["NEEDLE"]]) {
			fullReads.length = 0;
			decompressions = 0;
			assert.equal(allItems((await session.load(queries))!.projection)[0]?.text, "Codex needle");
			assert.deepEqual(fullReads, [await realpath(path)]);
			assert.equal(decompressions, compressed ? 1 : 0);
		}
		await put(f.codexText.replace("Codex needle", "updated needle"));
		fullReads.length = 0;
		assert.equal(allItems((await session.load(["NEEDLE"]))!.projection)[0]?.text, "updated needle");
		assert.deepEqual(fullReads, [await realpath(path)]);
	}
});

test("local query misses skip full decoding for Pi, Claude and compressed/uncompressed Codex", async (t) => {
	const f = await fixture(t);
	for (const session of (await f.corpus.sessions()).filter((session) => session.id !== "current")) {
		assert.equal(await session.load(["absentword"]), undefined, session.harness);
		assert.ok(await session.load(["absentword", "NEEDLE"]), session.harness);
	}
	await f.put(f.codexPath.replace(/\.zst$/, ""), f.codexText, 100);
	const uncompressed = (await f.corpus.sessions("codex"))[0]!;
	assert.equal(await uncompressed.load(["absentword"]), undefined);
	assert.ok(await uncompressed.load(["NEEDLE"]));
	await f.put(f.piPath, "not-json unrelated\n");
	await f.put(f.claudePath, "not-json unrelated\n");
	await f.put(f.codexPath, zstdCompressSync(Buffer.from("not-json unrelated\n")));
	await f.put(f.codexPath.replace(/\.zst$/, ""), "not-json unrelated\n", 100);
	for (const session of (await f.corpus.sessions()).filter((session) => session.id !== "current")) {
		assert.equal(await session.load(["needle"]), undefined, session.harness);
		assert.equal(await session.load(["entirelyabsent phrasewithoutmatch"]), undefined, session.harness);
		await assert.rejects(() => session.load());
		await assert.rejects(() => session.load([]));
		await assert.rejects(() => session.load(["unrelated"]));
	}
	await rm(f.codexPath.replace(/\.zst$/, ""));
	const compressed = (await f.corpus.sessions("codex"))[0]!;
	assert.equal(await compressed.load(["needle"]), undefined);
	await assert.rejects(() => compressed.load());
});

test("streaming filtering never loses escaped JSON, Unicode or OR-query matches", async (t) => {
	const f = await fixture(t);
	const content = 'NEEDLE 你好 😀 quote"slash\\ line\nbreak İ LONGſ CASEΣ';
	const escapeText = (text: string) => text.replaceAll("NEEDLE", "\\u004e\\u0045\\u0045\\u0044\\u004c\\u0045")
		.replaceAll("你好", "\\u4f60\\u597d").replaceAll("😀", "\\ud83d\\ude00").replaceAll("İ", "\\u0130");
	await f.put(f.piPath, escapeText(rows([
		{ type: "session", id: "pi-one" },
		{ type: "message", id: "u", parentId: null, timestamp: AT, message: { role: "user", content } },
	])));
	await f.put(f.claudePath, escapeText(rows([
		{ type: "user", uuid: "u", parentUuid: null, sessionId: "claude-one", timestamp: AT, message: { role: "user", content } },
	])));
	const codexText = escapeText(f.codexText.replace("Codex needle", JSON.stringify(content).slice(1, -1)));
	await f.put(f.codexPath, zstdCompressSync(Buffer.from(codexText)));
	for (const query of ["needle", "你好", "😀", 'quote"slash\\', "line\nbreak", "İ", "longs", "caseς", ["absentword", "needle"]]) {
		const page = data(await historySearch.execute({ session: "*", query }, f.ctx));
		assert.deepEqual(page.items.map((item) => item.session), ["claude:claude-one", "pi:pi-one", `codex:${CODEX}`], JSON.stringify(query));
	}
	assert.deepEqual(data(await historySearch.execute({ session: "*", query: "absentword" }, f.ctx)).items, []);
});

test("streaming filtering preserves generated tool documents, compact arguments and nested JSON escapes", async (t) => {
	const f = await fixture(t);
	await f.put(f.piPath, rows([
		{ type: "session", id: "pi-one" },
		{ type: "message", id: "t", parentId: null, timestamp: AT, message: { role: "toolResult", content: [{ type: "text", text: "done" }] } },
	]));
	for (const query of ["unknown", "arguments", "output"]) {
		const page = data(await historySearch.execute({ session: "pi:pi-*", query }, f.ctx));
		assert.equal(page.items.length, 1, query);
	}
	await f.put(f.piPath, rows([
		{ type: "session", id: "pi-one" },
		{ type: "message", id: "t", parentId: null, timestamp: AT, message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "read", arguments: { value: "\ud800" } }] } },
	]));
	assert.equal(data(await historySearch.execute({ session: "pi:pi-*", query: "ud" }, f.ctx)).items.length, 1);
	const codexRows = f.codexText.split("\n").filter(Boolean).map((line) => JSON.parse(line));
	codexRows[1].payload = { type: "function_call", call_id: "t", name: "read", arguments: '{ "path" : "\\u006eeedle" }' };
	await f.put(f.codexPath, zstdCompressSync(Buffer.from(rows(codexRows))));
	for (const query of ["needle", '"path":"needle"']) {
		const page = data(await historySearch.execute({ session: "codex:*", query }, f.ctx));
		assert.equal(page.items.length, 1, query);
	}
});

test("Codex streaming prefilter preserves query hits inherited through a split history_base", async (t) => {
	const f = await fixture(t);
	const child = "019a0000-0000-7000-8000-000000000002";
	const parent = rows([
		{ type: "session_meta", ordinal: 0, timestamp: AT, payload: { id: CODEX, cwd: "/workspace", cli_version: "0.160.1", history_mode: "paginated", context_window: { window_id: WINDOW } } },
		{ type: "response_item", ordinal: 1, timestamp: AT, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "ancestralneedle" }] } },
	]);
	await f.put(f.codexPath, zstdCompressSync(Buffer.from(parent)));
	const childText = rows([
		{ type: "session_meta", ordinal: 2, timestamp: AT, payload: { id: child, cwd: "/workspace", cli_version: "0.160.1", history_mode: "paginated", history_base: { thread_id: CODEX, end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(parent) }, context_window: { window_id: WINDOW } } },
		{ type: "response_item", ordinal: 3, timestamp: AT, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "local only" }] } },
	]);
	// Put the inheritance sentinel across the filesystem stream's 64KiB boundary.
	await f.put(join(dirname(f.codexPath), `rollout-2026-10-06T01-02-03-${child}.jsonl`), " ".repeat(65535 - childText.indexOf('"history_base"')) + childText);
	const page = data(await historySearch.execute({ session: `codex:${child}*`, query: "ancestralneedle" }, f.ctx));
	assert.deepEqual(page.items.map((item) => "seq" in item ? [item.session, item.seq] : null), [[`codex:${child}`, 2]]);
});

test("streaming search agrees with strict decoding across chunk and event-time boundaries", async (t) => {
	const f = await fixture(t);
	const content = "NEEDLE LONGſ CASEΣ K 𐐀 你好 😀";
	const pad = (text: string) => " ".repeat(65535 - Buffer.byteLength(text.slice(0, text.indexOf("NEEDLE")))) + text;
	await f.put(f.piPath, pad(rows([
		{ type: "session", id: "pi-one" },
		{ type: "message", id: "u", parentId: null, timestamp: AT, message: { role: "user", content } },
		{ type: "message", id: "a", parentId: "u", message: { role: "assistant", content: "untimed needle" } },
	])));
	await f.put(f.claudePath, pad(rows([
		{ type: "user", uuid: "u", parentUuid: null, sessionId: "claude-one", timestamp: "2026-10-06T01:02:04Z", message: { role: "user", content } },
	])));
	const codexText = pad(f.codexText.replace("Codex needle", content));
	await f.put(f.codexPath, zstdCompressSync(Buffer.from(codexText)));
	const plain = f.codexPath.replace(/\.zst$/, "");
	for (const compressed of [true, false]) {
		if (!compressed) { await rm(f.codexPath); await f.put(plain, codexText); }
		const sessions = await f.corpus.sessions();
		const strict: HistoryContext = { current: () => projection(), corpus: { currentHarness: "pi", sessions: async () => sessions.map((session) => ({ ...session, load: () => session.load() })) } };
		for (const query of ["needle", "longs", "caseς", "k", "𐐨", "你好", "😀", "absentword", ["absentword", "needle"]]) {
			for (const bounds of [{}, { since: AT, until: "2026-10-06T01:02:08Z" }, { since: "2026-10-06T01:02:08Z" }, { until: AT }]) {
				const args = { session: "*", query, limit: 20, ...bounds };
				assert.deepEqual(await historySearch.execute(args, f.ctx), await historySearch.execute(args, strict), JSON.stringify({ compressed, ...args }));
			}
		}
	}
});

test("stream failures skip wildcard sessions but explicit selections still refuse", async (t) => {
	const f = await fixture(t);
	await f.put(f.codexPath, "not-zstd");
	assert.deepEqual(data(await historySearch.execute({ session: "codex:*", query: "absentword" }, f.ctx)).items, []);
	refusal(await historySearch.execute({ session: `codex:${CODEX}`, query: "absentword" }, f.ctx), "history_unavailable");
});

test("offline Claude attachments and retry branches are readable and searchable through session selectors", async (t) => {
	const f = await fixture(t);
	await f.put(f.claudePath, rows([
		{ type: "user", uuid: "u", parentUuid: null, sessionId: "claude-one", timestamp: AT, message: { role: "user", content: "topic" } },
		{ type: "assistant", uuid: "left", parentUuid: "u", sessionId: "claude-one", timestamp: AT, message: { role: "assistant", content: "leftneedle" } },
		{ type: "assistant", uuid: "right", parentUuid: "u", sessionId: "claude-one", timestamp: AT, message: { role: "assistant", content: "rightneedle" } },
		{ type: "attachment", uuid: "hook", parentUuid: "u", sessionId: "claude-one", attachment: { type: "hook_success" } },
	]));
	assert.equal(data(await historyRead.execute({ session: "claude:claude-one", seq: 3 }, f.ctx)).text, "rightneedle");
	refusal(await historyRead.execute({ session: "claude:claude-one", seq: 2 }, f.ctx), "not_on_branch");
	for (const session of ["claude:claude-one", "claude:*"]) {
		const page = data(await historySearch.execute({ session, query: "needle" }, f.ctx));
		assert.deepEqual(page.items.map((item) => "seq" in item ? item.seq : null), [3]);
	}
	assert.deepEqual(data(await historySessions.execute({ session: "claude:*" }, f.ctx)).sessions.map((entry) => entry.representative.seq), [1]);
});

test("cwd filter, match:all, max_matches_per_session, and cursor pagination work across history_sessions and history_search", async (t) => {
	const f = await fixture(t);
	const alphaDir = join(f.home, "projects/alpha-app");
	const betaDir = join(f.home, "projects/beta-lib");
	await mkdir(join(alphaDir, "sub"), { recursive: true });
	await mkdir(betaDir, { recursive: true });

	await f.put(join(f.roots.pi, "--alpha--", "2026-10-06T01-00-00_alpha.jsonl"), rows([
		{ type: "session", version: 3, id: "alpha", cwd: join(alphaDir, "sub"), timestamp: AT },
		...Array.from({ length: 8 }, (_, idx) => ({
			type: "message",
			id: `m-${idx}`,
			parentId: idx === 0 ? null : `m-${idx - 1}`,
			timestamp: new Date(Date.parse(AT) + (idx + 1) * 1000).toISOString(),
			message: { role: "user", content: idx % 2 === 0 ? `alpha tokenA and tokenB #${idx}` : `alpha tokenA only #${idx}` },
		})),
	]), 50);
	await f.put(join(f.roots.claude, "--beta--", "beta.jsonl"), rows([
		{ type: "user", uuid: "b1", parentUuid: null, sessionId: "beta", cwd: betaDir, timestamp: new Date(Date.parse(AT) + 2000).toISOString(), message: { role: "user", content: "beta tokenA and tokenB" } },
	]), 60);

	const corpus = localHistoryCorpus({ home: f.home, env: {}, summaryCacheRoot: join(f.home, "history-cache") });
	const ctx: HistoryContext = { cwd: alphaDir, corpus };

	// cwd: "." matches alphaDir and its subdirectory, excluding betaDir and /workspace.
	const hereSessions = data(await historySessions.execute({ cwd: "." }, ctx));
	assert.deepEqual(hereSessions.sessions.map((s) => s.session), ["pi:alpha"]);
	// Substring cwd match works case-insensitively.
	const subSessions = data(await historySessions.execute({ cwd: "BETA-LIB" }, ctx));
	assert.deepEqual(subSessions.sessions.map((s) => s.session), ["claude:beta"]);

	// match: "all" requires every term in the same event; default "any" matches either.
	const allHits = data(await historySearch.execute({ session: "*", query: ["tokenA", "tokenB"], match: "all" }, ctx));
	assert.equal(allHits.items.length, 5); // 4 in pi:alpha + 1 in claude:beta
	const anyDefaultCapped = await historySearch.execute({ session: "*", query: ["tokenA", "tokenB"] }, ctx);
	// pi:alpha has 8 matches for tokenA, capped to 5 by default on wildcard searches!
	assert.equal(data(anyDefaultCapped).items.length, 6); // 5 capped from pi:alpha + 1 from claude:beta
	assert.match(historySearch.render(anyDefaultCapped), /\(\+3 more matches in this session; pass session: "pi:alpha" to search all\)/);

	// Explicit max_matches_per_session: 20 lifts the cap; cursor pages through all 9 hits without overlap or gaps.
	const collected: string[] = [];
	let cursor: string | undefined;
	for (let step = 0; step < 10; step++) {
		const pageRes = await historySearch.execute({ session: "*", query: "tokenA", max_matches_per_session: 20, limit: 2, ...(cursor ? { cursor } : {}) }, ctx);
		const text = historySearch.render(pageRes);
		for (const item of data(pageRes).items) collected.push(`${item.session}#${item.seq}`);
		const nextMatch = /→ older: (\{[^\n]+\})/.exec(text);
		if (!nextMatch) {
			assert.equal(data(pageRes).has_older, false);
			break;
		}
		cursor = (JSON.parse(nextMatch[1]!) as { cursor: string }).cursor;
	}
	assert.equal(collected.length, 9);
	assert.equal(new Set(collected).size, 9, "cursor visits every hit once without duplicates");

	// Session directory cursor pages cleanly across all sessions.
	const seenSessions: string[] = [];
	let dirCursor: string | undefined;
	for (let step = 0; step < 10; step++) {
		const dirPage = await historySessions.execute({ limit: 2, ...(dirCursor ? { cursor: dirCursor } : {}) }, ctx);
		const text = historySessions.render(dirPage);
		for (const s of data(dirPage).sessions) seenSessions.push(s.session);
		const nextMatch = /→ older: (\{[^\n]+\})/.exec(text);
		if (!nextMatch) break;
		dirCursor = (JSON.parse(nextMatch[1]!) as { cursor: string }).cursor;
	}
	assert.equal(seenSessions.length, 5);
	assert.equal(new Set(seenSessions).size, 5);
});

test("offline Pi follows persisted parent links, preserves branch seq holes and rejects corrupt ancestry", async () => {
	const base = { type: "session", version: 3, id: "branch", timestamp: AT };
	const entry = (id: string, parentId: string | null, content: string) => ({ type: "message", id, parentId, timestamp: AT, message: { role: "user", content } });
	const text = rows([base, entry("root", null, "root"), entry("left", "root", "left"), entry("right", "root", "right")]);
	const p = piHistoryFromJsonl(text + '{"partial":', "branch");
	assert.deepEqual(allItems(p).map((item) => [item.seq, item.text]), [[1, "root"], [3, "right"]]);
	refusal(await historyRead.execute({ seq: 2 }, p), "not_on_branch");
	assert.throws(() => piHistoryFromJsonl(rows([base, entry("gap", "missing", "gap")]), "branch"), /missing parent/);
	assert.throws(() => piHistoryFromJsonl(text + "bad\n", "branch"), /malformed Pi/);
	assert.throws(() => piHistoryFromJsonl(text, "wrong"), /different session/);
});

test("offline Claude prefers non-attachment leaves, then transcript order, and keeps compact links", () => {
	const user = (uuid: string, parentUuid: string | null) => ({ type: "user", uuid, parentUuid, sessionId: "s", message: { role: "user", content: "text" } });
	assert.equal(offlineClaudeHead(rows([user("u", null), user("a", "u")])), "a");
	assert.equal(offlineClaudeHead(rows([user("u", null), { type: "system", uuid: "b", parentUuid: null, logicalParentUuid: "u", subtype: "compact_boundary" }, user("a", "b")])), "a");
	assert.equal(offlineClaudeHead(rows([user("u", null), user("preserved", null), { type: "system", uuid: "b", parentUuid: null, logicalParentUuid: "u", subtype: "compact_boundary", compactMetadata: { preservedSegment: { headUuid: "preserved", tailUuid: "preserved" } } }, user("a", "b")])), "a");
	const attachment = (uuid: string, parentUuid: string | null) => ({ type: "attachment", uuid, parentUuid, sessionId: "s", attachment: { type: "hook_success" } });
	assert.equal(offlineClaudeHead(rows([user("u", null), user("left", "u"), user("right", "u")])), "right");
	assert.equal(offlineClaudeHead(rows([user("u", null), user("right", "u"), user("left", "u")])), "left");
	assert.equal(offlineClaudeHead(rows([user("u", null), user("left", "u"), user("right", "u"), user("left", "u")])), "left");
	assert.equal(offlineClaudeHead(rows([user("u", null), user("answer", "u"), attachment("hook", "u")])), "answer");
	assert.equal(offlineClaudeHead(rows([user("u", null), attachment("hook", "u")])), "hook");
	assert.equal(offlineClaudeHead(rows([attachment("first", null), attachment("last", null)])), "last");
	assert.throws(() => offlineClaudeHead(""), /0 possible heads/);
	assert.throws(() => offlineClaudeHead(rows([user("a", "b"), user("b", "a")])), /0 possible heads/);
	// Live decoding still requires a host-confirmed head, regardless of offline selection.
	const branch = rows([user("u", null), user("left", "u"), user("right", "u")]);
	assert.throws(() => claudeHistoryFromJsonl(branch, { sessionId: "s" }), /no confirmed active head/);
	assert.deepEqual(allItems(claudeHistoryFromJsonl(branch, { sessionId: "s", headUuid: "left" })).map((item) => item.seq), [1, 2]);
});

test("offline Claude parses each record once and preserves branch, attachment and gap projection", () => {
	const user = (uuid: string, parentUuid: string | null) => ({ type: "user", uuid, parentUuid, sessionId: "s", message: { role: "user", content: uuid } });
	const records = [user("root", "missing"), user("left", "root"), user("right", "root"),
		{ type: "attachment", uuid: "hook", parentUuid: "root", sessionId: "s" }];
	const text = rows(records);
	const expected = claudeHistoryFromJsonl(text, { sessionId: "s", headUuid: offlineClaudeHead(text) });
	const parse = JSON.parse;
	let calls = 0;
	let actual;
	try {
		JSON.parse = (...args: Parameters<typeof JSON.parse>) => { calls++; return parse(...args); };
		actual = offlineClaudeHistoryFromJsonl(text, "s");
	} finally { JSON.parse = parse; }
	assert.equal(calls, records.length);
	assert.deepEqual(actual, expected);
	assert.deepEqual(allItems(actual).map((item) => [item.seq, item.text]), [[1, "root"], [3, "right"]]);
	assert.deepEqual(actual.missingAncestors, ["missing"]);
	assert.deepEqual(offlineClaudeHistoryFromJsonl(text + '{"partial":', "s"), expected);
	assert.throws(() => offlineClaudeHistoryFromJsonl(text + "bad\n", "s"), /malformed Claude transcript JSON/);
});
