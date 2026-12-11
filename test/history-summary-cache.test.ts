import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { localHistoryCorpus } from "../src/history/local.js";
import { piHistoryFromFile, piHistoryFromJsonl } from "../src/history/pi.js";
import { offlineClaudeHistoryFromFile, offlineClaudeHistoryFromJsonl } from "../src/history/claude.js";
import {
	createSqliteHistoryCache,
	HISTORY_CACHE_TTL_MS,
	HISTORY_SQLITE_FILENAME,
	historyCacheRoot,
	pruneHistoryCache,
} from "../src/history/sqlite-cache.js";
import { projectHistory, type HistoryProjection } from "../src/history/history.js";
import type { HistoryContext, HistoryCorpus } from "../src/history/corpus.js";
import { historyList, historyRead, historySearch, historySessions } from "../src/tools/history.js";
import type { Outcome } from "../src/result.js";

type DatabaseSync = import("node:sqlite").DatabaseSync;
const { DatabaseSync: OpenSqlite } = process.getBuiltinModule!("node:sqlite") as typeof import("node:sqlite");

const AT = "2026-10-06T01:02:03.000Z";
const ROOT = "019a0000-0000-7000-8000-000000000001";
const CHILD = "019a0000-0000-7000-8000-000000000002";
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");
function data<T>(result: Outcome<T>): T { assert.ok(result.ok, JSON.stringify(result)); return result.data; }
function projection(text: string): HistoryProjection {
	return projectHistory([{ windowId: "w", items: [{ seq: 2, windowId: "w", role: "user", text, createdAt: AT }] }], 2, new Set([2]));
}
function piText(text: string, extra: unknown[] = []): string {
	return jsonl([
		{ type: "session", version: 3, id: "offline", cwd: "/workspace", timestamp: AT },
		{ type: "message", id: "u", parentId: null, timestamp: AT, message: { role: "user", content: text } }, ...extra,
	]);
}
async function fixture(t: TestContext) {
	const home = await fs.mkdtemp(join(tmpdir(), "notesoup-history-sqlite-"));
	t.after(() => fs.rm(home, { recursive: true, force: true }));
	const roots = { pi: join(home, "pi"), claude: join(home, "claude"), codex: join(home, "codex/sessions") };
	const cacheRoot = join(home, "cache");
	async function put(path: string, content: string | Buffer) {
		await fs.mkdir(dirname(path), { recursive: true });
		await fs.writeFile(path, content);
		return path;
	}
	const piPath = join(roots.pi, "workspace", "2026-10-06_offline.jsonl");
	function corpus(root = cacheRoot): HistoryCorpus {
		return localHistoryCorpus({ roots, home, env: {}, summaryCacheRoot: root, current: { harness: "dsh", id: "live", load: async () => ({ projection: projection("live") }) } });
	}
	function context(root = cacheRoot): HistoryContext { return { current: () => projection("live"), corpus: corpus(root) }; }
	return { home, roots, piPath, cacheRoot, dbPath: join(cacheRoot, HISTORY_SQLITE_FILENAME), put, corpus, context };
}
function transcriptReads(t: TestContext, paths: string[]) {
	const readFile = fs.readFile;
	const watched = new Set(paths.flatMap((path) => [path, realpathSync(path)]));
	const reads: string[] = [];
	const spy = t.mock.method(fs, "readFile", (...args: Parameters<typeof fs.readFile>) => {
		if (watched.has(String(args[0]))) reads.push(String(args[0]));
		return readFile(...args);
	});
	syncBuiltinESMExports();
	t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
	return reads;
}

test("cache roots follow platform conventions without adding a public setting", () => {
	assert.equal(historyCacheRoot("/home/u", {}, "darwin"), "/home/u/Library/Caches/notesoup/history");
	assert.equal(historyCacheRoot("/home/u", {}, "linux"), "/home/u/.cache/notesoup/history");
	assert.equal(historyCacheRoot("/home/u", { XDG_CACHE_HOME: "/xdg" }, "linux"), "/xdg/notesoup/history");
});

test("warm SQLite cache serves history_sessions, history_search (with FTS5 & context), history_list, and history_read without rereading transcripts", async (t) => {
	const f = await fixture(t), text = "😀 opening " + "full content ".repeat(600);
	await f.put(f.piPath, piText(text, [
		{ type: "message", id: "a", parentId: "u", timestamp: "2026-10-07T00:00:00Z", message: { role: "assistant", content: "later compact_boundary reply" } },
	]));
	const reads = transcriptReads(t, [f.piPath]);
	const before = await fs.stat(f.piPath);

	// Cold session directory read decodes once and populates SQLite.
	const cold = data(await historySessions.execute({ session: "pi:*", max_chars_per_item: 5 }, f.context()));
	assert.equal(reads.length, 1);
	assert.equal(cold.sessions[0]!.representative.truncated, true);
	assert.ok(existsSync(f.dbPath));

	// Warm directory, FTS5 search (including context & partial time overlaps), timeline list, and point read all use SQLite (0 transcript reads).
	const warm = data(await historySessions.execute({ session: "pi:*", max_chars_per_item: 16000 }, f.context()));
	assert.equal(reads.length, 1, "warm history_sessions reads only SQLite");
	assert.equal(warm.sessions[0]!.representative.content, text);
	assert.equal(warm.sessions[0]!.cwd, "/workspace");
	assert.equal(warm.sessions[0]!.visible_count, 2);

	const plain: HistoryContext = {
		current: () => projection("live"),
		corpus: {
			currentHarness: "dsh",
			sessions: async (harness) => (await f.corpus().sessions(harness)).map(({ loadOverview: _o, peekMeta: _p, readEvent: _e, loadCached: _c, ...session }) => session),
		},
	};

	for (const params of [
		{ session: "pi:*", roles: ["assistant"] as ["assistant"] },
		{ session: "pi:*", since: AT },
		{ session: "pi:*", until: AT },
		{ session: "pi:*", cwd: "/workspace" },
		{ session: "pi:*", cwd: "other-project" },
	]) {
		const beforeReads: number = reads.length;
		const res = await historySessions.execute(params, f.context());
		assert.equal(reads.length, beforeReads, `expected SQLite hit for history_sessions ${JSON.stringify(params)}`);
		assert.deepEqual(res, await historySessions.execute(params, plain));
	}

	for (const params of [
		{ session: "pi:*", query: "compact_boundary", context: 1 },
		{ session: "pi:*", query: ["later", "reply"], match: "all" as const },
		{ session: "pi:*", query: "opening", until: "2026-10-07" },
		{ session: "pi:offline", query: "compact_boundary", context: 1 },
	]) {
		const beforeReads: number = reads.length;
		const res = await historySearch.execute(params, f.context());
		assert.equal(reads.length, beforeReads, `expected SQLite FTS5 hit for history_search ${JSON.stringify(params)}`);
		assert.deepEqual(res, await historySearch.execute(params, plain));
	}

	const beforeTimeline = reads.length;
	const timeline = await historyList.execute({ session: "pi:offline" }, f.context());
	assert.equal(reads.length, beforeTimeline, "warm history_list reads from SQLite");
	assert.deepEqual(timeline, await historyList.execute({ session: "pi:offline" }, plain));

	const beforePoint = reads.length;
	const pointRead = await historyRead.execute({ session: "pi:offline", seq: 2 }, f.context());
	assert.equal(reads.length, beforePoint, "warm history_read point-queries SQLite without reading the transcript");
	assert.deepEqual(pointRead, await historyRead.execute({ session: "pi:offline", seq: 2 }, plain));

	assert.equal((await fs.stat(f.piPath)).mtimeMs, before.mtimeMs);
	assert.equal((await fs.stat(f.piPath)).ctimeMs, before.ctimeMs);
});

test("indexed search preserves literal Unicode/short-term matching and the requested context radius", async (t) => {
	const f = await fixture(t);
	const extra = Array.from({ length: 520 }, (_, i) => ({
		type: "message", id: `a${i}`, parentId: i === 0 ? "u" : `a${i - 1}`,
		message: { role: "user", content: "c" },
	}));
	await f.put(f.piPath, piText('needle ſoo Key ΣΣΣ 断链 %_ "quoted"\0 after', extra));
	await historySessions.execute({ session: "pi:*" }, f.context());
	const plain: HistoryContext = { corpus: {
		sessions: async () => (await f.corpus().sessions("pi")).map(({ loadOverview: _o, peekMeta: _p, readEvent: _e, loadCached: _c, ...session }) => session),
	} };
	const reads = transcriptReads(t, [f.piPath]);
	for (const options of [
		{ query: "needle", context: 510, max_chars_per_item: 1 },
		{ query: ["SOO", "key", "σσσ"], match: "all" as const },
		{ query: ["absent", "断链"] },
		{ query: ["%_", '"quoted"', "\0 after"], match: "all" as const },
	]) {
		const params = { session: "pi:*", ...options };
		const before: number = reads.length;
		const indexed = await historySearch.execute(params, f.context());
		assert.equal(reads.length, before, "warm literal search stays indexed");
		assert.deepEqual(indexed, await historySearch.execute(params, plain));
		if (options.context) assert.equal(data(indexed).items.length, 511);
	}
});

test("empty and tool-only sessions cache strict selection, full documents and nested-call summaries", async (t) => {
	const f = await fixture(t);
	const header = { type: "session", version: 3, id: "offline", cwd: "/workspace", timestamp: AT };
	await f.put(f.piPath, jsonl([header]));
	const reads = transcriptReads(t, [f.piPath]);
	const params = { session: "pi:*", max_chars_per_item: 16000 };
	assert.equal(data(await historySessions.execute(params, f.context())).sessions.length, 0);
	assert.equal(data(await historySessions.execute(params, f.context())).sessions.length, 0);
	assert.equal(reads.length, 1);
	await fs.writeFile(f.piPath, jsonl([header, { type: "message", id: "tool", parentId: null, timestamp: AT, message: { role: "toolResult", toolName: "delegate", content: "😀 full output", nestedCalls: { complete: true, calls: [{ id: "nested", name: "read", status: "ok", arguments: { path: "精确.json" }, durationMs: 7 }] } } }]));
	const cold = await historySessions.execute(params, f.context());
	assert.match(historySessions.render(cold), /full output/);
	assert.match(historySessions.render(cold), /精确\.json/);
	assert.deepEqual(await historySessions.execute(params, f.context()), cold);
	assert.equal(reads.length, 2);
	const readTool = await historyRead.execute({ session: "pi:offline", seq: 1 }, f.context());
	assert.equal(reads.length, 2, "point read of cached tool event hits SQLite");
	assert.match(historyRead.render(readTool), /nested calls 1 recorded, complete/);
});

test("append, equal-size rewrite with restored mtime, and atomic replacement invalidate SQLite entries", async (t) => {
	const f = await fixture(t);
	await f.put(f.piPath, piText("first"));
	const reads = transcriptReads(t, [f.piPath]);
	const params = { session: "pi:*" };
	await historySessions.execute(params, f.context());
	await fs.appendFile(f.piPath, jsonl([{ type: "message", id: "a", parentId: "u", timestamp: AT, message: { role: "assistant", content: "tail" } }]));
	await historySessions.execute(params, f.context());
	assert.equal(reads.length, 2);
	const before = await fs.stat(f.piPath);
	const old = await fs.readFile(f.piPath, "utf8");
	await fs.writeFile(f.piPath, old.replace("first", "other"));
	await fs.utimes(f.piPath, before.atime, before.mtime);
	const changed = data(await historySessions.execute(params, f.context()));
	assert.equal(reads.length, 4); // one explicit fixture read plus the strict rebuild
	assert.equal(changed.sessions[0]!.representative.content, "other");
	await f.put(f.piPath + ".replacement", piText("third"));
	await fs.rename(f.piPath + ".replacement", f.piPath);
	await fs.utimes(f.piPath, before.atime, before.mtime);
	const replaced = data(await historySessions.execute(params, f.context()));
	assert.equal(replaced.sessions[0]!.representative.content, "third");
	assert.equal(reads.length, 5);
});

test("corrupt SQLite DB, tampered rows, and unwritable roots fall back cleanly; warm cache never hides malformed transcripts", async (t) => {
	const f = await fixture(t);
	await f.put(f.piPath, piText("opening"));
	const params = { session: "pi:*" };
	const expected = await historySessions.execute(params, f.context());

	// Overwrite SQLite file with garbage bytes: must self-heal and match expected output.
	for (const garbage of ["not a sqlite database", "", "\0\0\0invalid"]) {
		await fs.writeFile(f.dbPath, garbage);
		assert.deepEqual(await historySessions.execute(params, f.context()), expected);
	}

	// Tamper with stored event role inside SQLite: must treat as miss and repair from transcript.
	{
		const db: DatabaseSync = new OpenSqlite(f.dbPath);
		db.prepare("UPDATE events SET role = 'invented'").run();
		db.close();
		assert.deepEqual(await historySessions.execute(params, f.context()), expected);
	}

	const blockedRoot = await f.put(join(f.home, "cache-is-a-file"), "not a directory");
	assert.deepEqual(await historySessions.execute(params, f.context(blockedRoot)), expected);

	await fs.writeFile(f.piPath, piText("opening") + "malformed committed record\n");
	assert.equal(data(await historySessions.execute(params, f.context())).sessions.length, 0);
	assert.equal((await historyList.execute({ session: "pi:offline" }, f.context())).ok, false);
	assert.equal((await historyRead.execute({ session: "pi:offline", seq: 2 }, f.context())).ok, false);
});

test("a locked cache migration falls back without replacing another connection's database", async (t) => {
	const f = await fixture(t);
	await f.put(f.piPath, piText("opening"));
	const expected = await historySessions.execute({ session: "pi:*" }, f.context());
	const inode = (await fs.stat(f.dbPath)).ino;
	const db: DatabaseSync = new OpenSqlite(f.dbPath);
	try {
		db.exec("PRAGMA user_version = 0; BEGIN IMMEDIATE;");
		assert.deepEqual(await historySessions.execute({ session: "pi:*" }, f.context()), expected);
		assert.equal((await fs.stat(f.dbPath)).ino, inode, "SQLITE_BUSY must not unlink a live cache");
		assert.equal((db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n, 1);
	} finally {
		db.exec("ROLLBACK");
		db.close();
	}
});

test("live bindings always replace offline SQLite descriptors", async (t) => {
	const f = await fixture(t);
	await f.put(f.piPath, piText("offline"));
	await historySessions.execute({ session: "pi:*" }, f.context());
	const reads = transcriptReads(t, [f.piPath]);
	let liveReads = 0;
	const current = {
		harness: "pi" as const,
		id: "offline",
		load: async () => { liveReads++; return { projection: projection("live version") }; },
		loadOverview: async () => { throw new Error("must not use any cached capability for current"); },
	};
	const corpus = localHistoryCorpus({ roots: f.roots, summaryCacheRoot: f.cacheRoot, current });
	for (let i = 0; i < 2; i++) {
		const page = data(await historySessions.execute({ session: "*" }, { current: () => projection("live version"), corpus }));
		assert.equal(page.sessions[0]!.representative.content, "live version");
	}
	assert.equal(liveReads, 2);
	assert.equal(reads.length, 0);
});

test("strict Claude branch selection and missing-ancestor notices survive cached sessions and searches", async (t) => {
	const f = await fixture(t), path = join(f.roots.claude, "workspace", "offline-claude.jsonl");
	const row = (uuid: string, parentUuid: string | null, content: string) => ({ type: "user", uuid, parentUuid, sessionId: "offline-claude", timestamp: AT, message: { role: "user", content } });
	await f.put(path, jsonl([row("old", null, "excluded branch"), row("selected", "missing", "selected topic")]));
	const reads = transcriptReads(t, [path]);
	const cold = await historySessions.execute({ session: "claude:*" }, f.context());
	const warm = await historySessions.execute({ session: "claude:*" }, f.context());
	assert.deepEqual(warm, cold);
	assert.equal(reads.length, 1);
	assert.match(data(warm).notice!, /missing ancestor/);
	assert.doesNotMatch(historySessions.render(warm), /excluded branch/);
	assert.match(historySessions.render(warm), /selected topic/);

	const searched = await historySearch.execute({ session: "claude:*", query: "topic" }, f.context());
	assert.equal(reads.length, 1, "warm FTS5 search preserves Claude gap notice without rereading file");
	assert.match(data(searched).notice!, /missing ancestor/);
});

test("raced rebuilds and single events >= 8 MiB are returned normally without polluting SQLite", async (t) => {
	const f = await fixture(t);
	await f.put(f.piPath, "source");
	let loads = 0;
	const raced = async () => {
		loads++;
		await fs.appendFile(f.piPath, "x");
		return { data: { projection: projection("strict result") } };
	};
	const cache = createSqliteHistoryCache(f.cacheRoot);
	for (let i = 0; i < 2; i++) {
		assert.equal((await cache.loadOverview({ harness: "pi", id: "offline" }, f.piPath, {}, raced)).event!.text, "strict result");
	}
	assert.equal(loads, 2);
	assert.equal(existsSync(f.dbPath), false);

	const huge = "x".repeat(8 * 1024 * 1024);
	await cache.loadOverview({ harness: "pi", id: "offline" }, f.piPath, {}, async () => ({ data: { projection: projection(huge) } }));
	assert.equal(existsSync(f.dbPath), false);
});

function codexRow(type: string, payload: unknown, ordinal: number) { return { timestamp: AT, type, payload, ordinal }; }
function codexMeta(id: string, extra: Record<string, unknown> = {}) { return { id, cwd: "/workspace", cli_version: "0.160.1", history_mode: "paginated", context_window: { window_id: "019a0000-0000-7000-8000-000000000010" }, ...extra }; }
function codexName(id: string) { return `rollout-2026-10-06T01-02-03-${id}.jsonl`; }
function codexMessage(text: string) { return { type: "message", role: "user", content: [{ type: "input_text", text }] }; }

test("Codex SQLite cache fingerprints archived compressed ancestors and revalidates discovery ambiguity/missing files", async (t) => {
	const f = await fixture(t);
	const ancestor = jsonl([codexRow("session_meta", codexMeta(ROOT), 0), codexRow("response_item", codexMessage("parent topic"), 1)]);
	const ancestorPath = join(f.home, "codex/archived_sessions", codexName(ROOT) + ".zst");
	const ancestorFile = ancestor + jsonl([codexRow("response_item", codexMessage("EXCLUDED PARENT SUFFIX"), 2)]);
	await f.put(ancestorPath, zstdCompressSync(Buffer.from(ancestorFile)));
	const childPath = join(f.roots.codex, "2026/10/06", codexName(CHILD));
	await f.put(childPath, jsonl([
		codexRow("session_meta", codexMeta(CHILD, { history_base: { thread_id: ROOT, end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(ancestor) }, forked_from_id: ROOT, forked_from_ordinal_exclusive: 2 }), 2),
		codexRow("response_item", codexMessage("child topic"), 3),
	]));
	const reads = transcriptReads(t, [childPath, ancestorPath]);
	const params = { session: `codex:${CHILD}*` };
	const cold = await historySessions.execute(params, f.context());
	assert.equal(data(cold).sessions.length, 1);
	assert.match(historySessions.render(cold), /parent topic/);
	assert.equal(reads.length, 2);
	assert.deepEqual(await historySessions.execute(params, f.context()), cold);
	assert.equal(reads.length, 2, "neither root nor ancestor body is reread on a warm hit");
	assert.doesNotMatch(historySessions.render(cold), /EXCLUDED/);

	const beforeEdit = reads.length;
	await fs.writeFile(ancestorPath, zstdCompressSync(Buffer.from(ancestorFile.replace("parent topic", "edited topic"))));
	const updated = await historySessions.execute(params, f.context());
	assert.match(historySessions.render(updated), /edited topic/);
	assert.equal(reads.length, beforeEdit + 2);

	const duplicatePath = join(f.roots.codex, "2026/10/07", codexName(ROOT));
	await f.put(duplicatePath, ancestor);
	assert.equal(data(await historySessions.execute(params, f.context())).sessions.length, 0, "new ambiguous discovery invalidates warm child cache");
	const explicit = await historyList.execute({ session: `codex:${CHILD}` }, f.context());
	assert.ok(!explicit.ok);
	assert.equal(explicit.error.code, "history_unavailable");
	await fs.unlink(duplicatePath);
	assert.match(historySessions.render(await historySessions.execute(params, f.context())), /edited topic/);
	await fs.unlink(ancestorPath);
	assert.equal(data(await historySessions.execute(params, f.context())).sessions.length, 0);
});

test("streaming Pi and Claude file decoders match in-memory JSONL decoding", async (t) => {
	const f = await fixture(t);
	const piBody = piText("opening", [
		{ type: "message", id: "a", parentId: "u", timestamp: "2026-10-07T00:00:00Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "ignored" }, { type: "text", text: "visible" }] } },
	]) + '{"unterminated":';
	await f.put(f.piPath, piBody);
	assert.deepEqual(await piHistoryFromFile(f.piPath, "offline", 100 * 1024 * 1024), piHistoryFromJsonl(piBody, "offline"));

	const claudePath = join(f.roots.claude, "workspace", "offline-claude.jsonl");
	const claudeBody = jsonl([
		{ type: "user", uuid: "u1", parentUuid: null, sessionId: "offline-claude", timestamp: AT, message: { role: "user", content: "hello" } },
		{ type: "assistant", uuid: "a1", parentUuid: "u1", sessionId: "offline-claude", timestamp: "2026-10-07T00:00:00Z", message: { role: "assistant", content: [{ type: "text", text: "world" }] } },
	]) + '{"partial":';
	await f.put(claudePath, claudeBody);
	assert.deepEqual(await offlineClaudeHistoryFromFile(claudePath, "offline-claude", 100 * 1024 * 1024), offlineClaudeHistoryFromJsonl(claudeBody, "offline-claude"));
});

test("SQLite cache rows expire after 3 days and pruning removes expired rows plus legacy .json/.tmp files", async (t) => {
	const f = await fixture(t);
	await f.put(f.piPath, piText("opening"));
	const reads = transcriptReads(t, [f.piPath]);
	await historySessions.execute({ session: "pi:*" }, f.context());
	assert.equal(reads.length, 1);

	const expiredAt = Date.now() - HISTORY_CACHE_TTL_MS - 60_000;
	const db: DatabaseSync = new OpenSqlite(f.dbPath);
	db.prepare("UPDATE sessions SET indexed_at = ?").run(expiredAt);
	db.close();

	// Expired row misses and triggers a strict reload.
	await historySessions.execute({ session: "pi:*" }, f.context());
	assert.equal(reads.length, 2);

	// Re-expire row and check pruneHistoryCache cleans both SQLite rows (+ FTS) and legacy JSON files.
	const db2: DatabaseSync = new OpenSqlite(f.dbPath);
	db2.prepare("UPDATE sessions SET indexed_at = ?").run(expiredAt);
	db2.close();
	const legacyJson = join(f.cacheRoot, "legacy-v3.json");
	await fs.writeFile(legacyJson, '{"version":"strict-summary-v3"}');
	await pruneHistoryCache(f.cacheRoot);
	assert.equal(existsSync(legacyJson), false);
	const db3: DatabaseSync = new OpenSqlite(f.dbPath);
	const count = (db3.prepare("SELECT count(*) AS c FROM sessions").get() as { c: number }).c;
	const eventCount = (db3.prepare("SELECT count(*) AS c FROM events").get() as { c: number }).c;
	db3.close();
	assert.equal(count, 0);
	assert.equal(eventCount, 0);
});
