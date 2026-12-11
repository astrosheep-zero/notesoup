/** Derived SQLite + FTS5 trigram history cache. Transcripts remain the sole source of truth. */
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { readdir, realpath, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { codePointCount, compileSearchQueries, matchQuerySpan, type SearchMatchMode } from "../text-match.js";
import { validateCodexLineageSources, type CodexLineageSource } from "./codex-transcript.js";
import {
	sessionDisjointFromBounds,
	sessionIdentity,
	type HistoryEventRead,
	type HistorySession,
	type HistorySessionData,
	type HistorySessionMeta,
	type SessionSearchMatch,
} from "./corpus.js";
import { matchesCwd, type CwdFilter } from "./cwd.js";
import { fileFingerprint, filesUnchanged, FingerprintSchema, type FileFingerprint } from "./fingerprint.js";
import {
	allItems,
	eventDocument,
	eventTimestampMs,
	HistoryRoleSchema,
	hydrateHistoryEvent,
	ToolCallStatusSchema,
	type HistoryEvent,
	type HistoryRole,
	type HistoryWindow,
	type ToolCallStatus,
} from "./history.js";
import {
	compareCandidateToCursor,
	isVisibleHistoryEvent,
	overviewFromProjection,
	summarizeProjection,
	type HistorySelection,
	type HistorySessionOverview,
	type SessionSearchHit,
} from "./query.js";

type DatabaseSync = import("node:sqlite").DatabaseSync;

function sqliteModule(): typeof import("node:sqlite") | undefined {
	return process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
}

const SCHEMA_VERSION = 1;
export const HISTORY_SQLITE_FILENAME = "history-index-v1.sqlite";
export const HISTORY_CACHE_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_DB_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_CACHED_EVENT_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_SESSION_BYTES = 64 * 1024 * 1024;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const TMP_TTL_MS = 60 * 60 * 1000;
const lastSweep = new Map<string, number>();

const FingerprintsArraySchema = Type.Array(FingerprintSchema, { minItems: 1, maxItems: 64 });
const LineageArraySchema = Type.Array(
	Type.Object({ home: Type.String(), rolloutId: Type.String(), path: Type.String() }, { additionalProperties: false }),
	{ maxItems: 63 },
);
const WindowsArraySchema = Type.Array(
	Type.Object({ windowId: Type.String(), createdAt: Type.Optional(Type.String()) }, { additionalProperties: false }),
);
const PairedArraySchema = Type.Array(Type.Tuple([Type.Integer({ minimum: 1 }), Type.Integer({ minimum: 1 })]));
const ExtraBranchArraySchema = Type.Array(Type.Integer({ minimum: 1 }));

/** Internal root selection; the host's home/env seams also keep filesystem tests hermetic. */
export function historyCacheRoot(home = homedir(), env = process.env, platform = process.platform): string {
	return platform === "darwin" ? join(home, "Library/Caches/notesoup/history") : join(env.XDG_CACHE_HOME || join(home, ".cache"), "notesoup/history");
}

function completeDependencies(path: string, harness: HistorySession["harness"], sources: FileFingerprint[], lineage: CodexLineageSource[]): boolean {
	if (harness !== "codex" && lineage.length !== 0) return false;
	const expected = [path, ...lineage.map((source) => source.path)];
	return sources.length === expected.length && new Set(expected).size === expected.length && sources.every((source, index) => source.path === expected[index]);
}

const SCHEMA_SQL = `
	CREATE TABLE IF NOT EXISTS sessions (
		session_key TEXT PRIMARY KEY,
		canonical_path TEXT NOT NULL,
		harness TEXT NOT NULL,
		session_id TEXT NOT NULL,
		cwd TEXT,
		highest_seq INTEGER NOT NULL,
		min_created_at INTEGER,
		max_created_at INTEGER,
		has_untimed INTEGER NOT NULL,
		visible_count INTEGER NOT NULL,
		notice TEXT,
		windows_json TEXT NOT NULL,
		paired_json TEXT NOT NULL,
		extra_branch_seqs_json TEXT NOT NULL,
		fingerprints_json TEXT NOT NULL,
		lineage_json TEXT NOT NULL,
		indexed_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS events (
		id INTEGER PRIMARY KEY,
		session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
		seq INTEGER NOT NULL,
		window_ord INTEGER NOT NULL,
		window_id TEXT NOT NULL,
		role TEXT NOT NULL,
		created_at TEXT,
		created_at_ms INTEGER,
		visible INTEGER NOT NULL,
		visible_ord INTEGER,
		tool_name TEXT,
		tool_status TEXT,
		output_truncated INTEGER NOT NULL,
		full_output_path TEXT,
		nested_count INTEGER,
		nested_complete INTEGER,
		doc TEXT NOT NULL,
		UNIQUE(session_key, seq)
	);
	CREATE INDEX IF NOT EXISTS events_session_visible_idx ON events(session_key, visible, id);
	CREATE INDEX IF NOT EXISTS events_session_vis_ord_idx ON events(session_key, visible_ord);
	CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
		doc,
		content='events',
		content_rowid='id',
		tokenize='trigram'
	);
	CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
		INSERT INTO events_fts(rowid, doc) VALUES (new.id, new.doc);
	END;
	CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
		INSERT INTO events_fts(events_fts, rowid, doc) VALUES ('delete', old.id, old.doc);
	END;
`;

function dropDbFiles(dbPath: string): void {
	for (const suffix of ["", "-wal", "-shm"]) {
		try { rmSync(dbPath + suffix, { force: true }); }
		catch { /* Ignore unwritable or absent files. */ }
	}
}

function openCacheDb(cacheRoot: string, create: boolean): DatabaseSync | undefined {
	const sqlite = sqliteModule();
	if (!sqlite?.DatabaseSync) return undefined;
	const dbPath = join(cacheRoot, HISTORY_SQLITE_FILENAME);
	if (!existsSync(dbPath)) {
		if (!create) return undefined;
		try { mkdirSync(cacheRoot, { recursive: true, mode: 0o700 }); }
		catch { return undefined; }
	} else {
		try {
			const info = statSync(dbPath);
			if (!info.isFile() || info.size > MAX_DB_BYTES || (!create && info.size === 0)) {
				if (create) dropDbFiles(dbPath);
				else return undefined;
			}
		} catch {
			return undefined;
		}
	}
	let db: DatabaseSync | undefined;
	try {
		db = new sqlite.DatabaseSync(dbPath);
		db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;");
		const versionRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
		const version = versionRow?.user_version ?? 0;
		if (version !== SCHEMA_VERSION) {
			if (!create) {
				db.close();
				return undefined;
			}
			db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
			db.exec(`
				BEGIN IMMEDIATE;
				DROP TRIGGER IF EXISTS events_ai;
				DROP TRIGGER IF EXISTS events_ad;
				DROP TABLE IF EXISTS events_fts;
				DROP TABLE IF EXISTS events;
				DROP TABLE IF EXISTS sessions;
			`);
			db.exec(SCHEMA_SQL);
			db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`);
		}
		return db;
	} catch (error) {
		try { db?.close(); } catch { /* ignore */ }
		// Contention, permissions and transient I/O failures are misses, not evidence of corruption.
		const code = (error as { errcode?: number }).errcode;
		if (create && (code === 11 || code === 26)) {
			dropDbFiles(dbPath);
			let fresh: DatabaseSync | undefined;
			try {
				mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
				fresh = new sqlite.DatabaseSync(dbPath);
				fresh.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;");
				fresh.exec(SCHEMA_SQL);
				fresh.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
				return fresh;
			} catch {
				try { fresh?.close(); } catch { /* ignore */ }
				return undefined;
			}
		}
		return undefined;
	}
}

type StoredSessionRow = {
	session_key: string;
	canonical_path: string;
	harness: string;
	session_id: string;
	cwd: string | null;
	highest_seq: number;
	min_created_at: number | null;
	max_created_at: number | null;
	has_untimed: number;
	visible_count: number;
	notice: string | null;
	windows_json: string;
	paired_json: string;
	extra_branch_seqs_json: string;
	fingerprints_json: string;
	lineage_json: string;
	indexed_at: number;
};

type StoredEventRow = {
	id: number;
	session_key: string;
	seq: number;
	window_ord: number;
	window_id: string;
	role: string;
	created_at: string | null;
	created_at_ms: number | null;
	visible: number;
	visible_ord: number | null;
	tool_name: string | null;
	tool_status: string | null;
	output_truncated: number;
	full_output_path: string | null;
	nested_count: number | null;
	nested_complete: number | null;
	doc: string;
};

function hydrateEventRow(row: StoredEventRow): HistoryEvent | undefined {
	if (!Check(HistoryRoleSchema, row.role) || typeof row.seq !== "number" || row.seq < 1 || typeof row.doc !== "string" || typeof row.window_id !== "string") {
		return undefined;
	}
	let execution: HistoryEvent["execution"];
	if (row.tool_name !== null) {
		if (!Check(ToolCallStatusSchema, row.tool_status)) return undefined;
		execution = {
			name: row.tool_name,
			status: row.tool_status as ToolCallStatus,
			...(row.output_truncated === 1 ? { outputTruncated: true } : {}),
			...(row.full_output_path !== null ? { fullOutputPath: row.full_output_path } : {}),
			...(row.nested_count !== null ? {
				nestedCalls: {
					complete: row.nested_complete === 1,
					calls: Array.from({ length: row.nested_count }, (_, i) => ({ id: String(i), name: "call", status: "ok" as const })),
				},
			} : {}),
		};
	}
	const event: HistoryEvent = {
		seq: row.seq,
		windowId: row.window_id,
		role: row.role as HistoryRole,
		createdAt: row.created_at ?? undefined,
		text: row.tool_name === null ? row.doc : "",
		...(execution ? { execution } : {}),
	};
	return hydrateHistoryEvent(event, row.doc);
}

type ValidatedSessionRow = {
	row: StoredSessionRow;
	windows: Array<{ windowId: string; createdAt?: string }>;
	paired: Array<[number, number]>;
	extraBranchSeqs: number[];
	fingerprints: FileFingerprint[];
	lineageSources: CodexLineageSource[];
};

function parseStoredSessionRow(
	row: StoredSessionRow | undefined,
	session: Pick<HistorySession, "harness" | "id">,
	canonicalPath: string,
	now: number,
): ValidatedSessionRow | undefined {
	if (!row) return undefined;
	const identity = sessionIdentity(session);
	if (row.session_key !== identity || row.canonical_path !== canonicalPath || row.harness !== session.harness || row.session_id !== session.id) {
		return undefined;
	}
	if (typeof row.indexed_at !== "number" || now - row.indexed_at > HISTORY_CACHE_TTL_MS) return undefined;
	if (row.notice !== null && typeof row.notice !== "string") return undefined;
	if (row.cwd !== null && typeof row.cwd !== "string") return undefined;
	try {
		const fingerprints: unknown = JSON.parse(row.fingerprints_json);
		const lineageSources: unknown = JSON.parse(row.lineage_json);
		const windows: unknown = JSON.parse(row.windows_json);
		const paired: unknown = JSON.parse(row.paired_json);
		const extraBranchSeqs: unknown = JSON.parse(row.extra_branch_seqs_json);
		if (
			!Check(FingerprintsArraySchema, fingerprints)
			|| !Check(LineageArraySchema, lineageSources)
			|| !Check(WindowsArraySchema, windows)
			|| !Check(PairedArraySchema, paired)
			|| !Check(ExtraBranchArraySchema, extraBranchSeqs)
		) return undefined;
		if (!completeDependencies(canonicalPath, session.harness, fingerprints, lineageSources)) return undefined;
		return { row, windows, paired, extraBranchSeqs, fingerprints, lineageSources };
	} catch {
		return undefined;
	}
}

async function verifySessionDependencies(validated: ValidatedSessionRow, transcriptPath: string, primaryFp?: FileFingerprint): Promise<boolean> {
	const first = validated.fingerprints[0]!;
	if (primaryFp) {
		if (
			primaryFp.path !== first.path
			|| primaryFp.dev !== first.dev
			|| primaryFp.ino !== first.ino
			|| primaryFp.size !== first.size
			|| primaryFp.mtimeNs !== first.mtimeNs
			|| primaryFp.ctimeNs !== first.ctimeNs
		) return false;
		if (validated.lineageSources.length === 0) return true;
		return await validateCodexLineageSources(validated.lineageSources) && await filesUnchanged(validated.fingerprints.slice(1));
	}
	if (!await validateCodexLineageSources(validated.lineageSources)) return false;
	if (!await filesUnchanged(validated.fingerprints)) return false;
	try { return await realpath(transcriptPath) === validated.row.canonical_path; }
	catch { return false; }
}

/** Remove expired (>3 days) SQLite session rows, legacy JSON entries, and stale `.tmp` files. */
export async function pruneHistoryCache(cacheRoot: string, now = Date.now()): Promise<void> {
	let entries;
	try { entries = await readdir(cacheRoot, { withFileTypes: true }); }
	catch { return; }
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const full = join(cacheRoot, entry.name);
		try {
			if (entry.name.endsWith(".tmp")) {
				const info = await stat(full);
				if (now - info.mtimeMs > TMP_TTL_MS) await unlink(full).catch(() => {});
				continue;
			}
			// Legacy per-session JSON cache files are superseded by SQLite.
			if (entry.name.endsWith(".json")) {
				await unlink(full).catch(() => {});
			}
		} catch { /* Concurrent unlink or unreadable file: ignore. */ }
	}
	const db = openCacheDb(cacheRoot, false);
	if (!db) return;
	try {
		db.prepare("DELETE FROM sessions WHERE indexed_at < ?").run(now - HISTORY_CACHE_TTL_MS);
	} catch { /* Ignore read-only/locked DB during background sweep. */ }
	finally {
		try { db.close(); } catch { /* ignore */ }
	}
}

function maybeSweepCacheRoot(cacheRoot: string): void {
	const now = Date.now();
	const previous = lastSweep.get(cacheRoot);
	if (previous !== undefined && now - previous < SWEEP_INTERVAL_MS) return;
	lastSweep.set(cacheRoot, now);
	void pruneHistoryCache(cacheRoot, now).catch(() => {});
}

export type TranscriptDecodeLoader = (track: (path: string) => Promise<void>) => Promise<{ data: HistorySessionData; lineageSources?: CodexLineageSource[] }>;

function storeSessionInDb(
	cacheRoot: string,
	session: Pick<HistorySession, "harness" | "id">,
	canonicalPath: string,
	data: HistorySessionData,
	sources: FileFingerprint[],
	lineageSources: CodexLineageSource[],
	now = Date.now(),
): void {
	const { projection, notice } = data;
	let totalBytes = 0;
	const preparedEvents: Array<{
		event: HistoryEvent;
		windowOrd: number;
		doc: string;
		visible: number;
		visibleOrd: number | null;
		createdAtMs: number | null;
	}> = [];
	const storedSeqs = new Set<number>();
	let visibleOrd = 0;
	for (let windowOrd = 0; windowOrd < projection.windows.length; windowOrd++) {
		const win = projection.windows[windowOrd]!;
		for (const event of win.items) {
			const doc = eventDocument(event);
			const bytes = Buffer.byteLength(doc, "utf8");
			if (bytes >= MAX_CACHED_EVENT_BYTES) return;
			totalBytes += bytes;
			if (totalBytes > MAX_CACHED_SESSION_BYTES) return;
			const vis = isVisibleHistoryEvent(event);
			const at = eventTimestampMs(event);
			preparedEvents.push({
				event,
				windowOrd,
				doc,
				visible: vis ? 1 : 0,
				visibleOrd: vis ? visibleOrd++ : null,
				createdAtMs: Number.isFinite(at) ? at : null,
			});
			storedSeqs.add(event.seq);
		}
	}
	const paired = [...projection.pairedResults.entries()];
	for (const [resSeq] of paired) storedSeqs.add(resSeq);
	const extraBranchSeqs: number[] = [];
	for (const seq of projection.branchSeqs) {
		if (!storedSeqs.has(seq)) extraBranchSeqs.push(seq);
	}
	const summary = summarizeProjection(projection);
	const windowsMeta = projection.windows.map((w) => ({ windowId: w.windowId, ...(w.createdAt ? { createdAt: w.createdAt } : {}) }));

	const db = openCacheDb(cacheRoot, true);
	if (!db) return;
	try {
		const sessionKey = sessionIdentity(session);
		db.exec("BEGIN IMMEDIATE");
		try {
			db.prepare("DELETE FROM sessions WHERE session_key = ?").run(sessionKey);
			db.prepare(`
				INSERT INTO sessions (
					session_key, canonical_path, harness, session_id, cwd,
					highest_seq, min_created_at, max_created_at, has_untimed, visible_count,
					notice, windows_json, paired_json, extra_branch_seqs_json,
					fingerprints_json, lineage_json, indexed_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				sessionKey,
				canonicalPath,
				session.harness,
				session.id,
				projection.cwd ?? null,
				projection.highestSeq,
				summary.minCreatedAt,
				summary.maxCreatedAt,
				summary.hasUntimed ? 1 : 0,
				summary.visibleCount,
				notice ?? null,
				JSON.stringify(windowsMeta),
				JSON.stringify(paired),
				JSON.stringify(extraBranchSeqs),
				JSON.stringify(sources),
				JSON.stringify(lineageSources),
				now,
			);
			const insertEvent = db.prepare(`
				INSERT INTO events (
					session_key, seq, window_ord, window_id, role,
					created_at, created_at_ms, visible, visible_ord,
					tool_name, tool_status, output_truncated, full_output_path,
					nested_count, nested_complete, doc
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`);
			for (const item of preparedEvents) {
				const exec = item.event.execution;
				insertEvent.run(
					sessionKey,
					item.event.seq,
					item.windowOrd,
					item.event.windowId,
					item.event.role,
					item.event.createdAt ?? null,
					item.createdAtMs,
					item.visible,
					item.visibleOrd,
					exec?.name ?? null,
					exec?.status ?? null,
					exec?.outputTruncated ? 1 : 0,
					exec?.fullOutputPath ?? null,
					exec?.nestedCalls ? exec.nestedCalls.calls.length : null,
					exec?.nestedCalls ? (exec.nestedCalls.complete ? 1 : 0) : null,
					item.doc,
				);
			}
			db.exec("COMMIT");
			maybeSweepCacheRoot(cacheRoot);
		} catch (error) {
			try { db.exec("ROLLBACK"); } catch { /* ignore */ }
			throw error;
		}
	} catch {
		/* Cache write failures never turn readable history into a refusal. */
	} finally {
		try { db.close(); } catch { /* ignore */ }
	}
}

function hydrateProjectionFromDb(db: DatabaseSync, validated: ValidatedSessionRow): HistorySessionData | undefined {
	const rows = db.prepare("SELECT * FROM events WHERE session_key = ? ORDER BY id ASC").all(validated.row.session_key) as StoredEventRow[];
	const windows: HistoryWindow[] = validated.windows.map((w) => ({ windowId: w.windowId, ...(w.createdAt ? { createdAt: w.createdAt } : {}), items: [] }));
	const branchSeqs = new Set<number>(validated.extraBranchSeqs);
	const pairedResults = new Map<number, number>(validated.paired);
	for (const [resSeq] of validated.paired) branchSeqs.add(resSeq);
	for (const row of rows) {
		const win = windows[row.window_ord];
		const event = hydrateEventRow(row);
		if (!win || !event) return undefined;
		win.items.push(event);
		branchSeqs.add(event.seq);
	}
	return {
		projection: {
			windows,
			highestSeq: validated.row.highest_seq,
			branchSeqs,
			pairedResults,
			...(validated.row.cwd !== null ? { cwd: validated.row.cwd } : {}),
		},
		...(validated.row.notice !== null ? { notice: validated.row.notice } : {}),
	};
}

function sessionMetaFromRow(validated: ValidatedSessionRow): HistorySessionMeta {
	const { row } = validated;
	return {
		...(row.cwd !== null ? { cwd: row.cwd } : {}),
		visibleCount: row.visible_count,
		minCreatedAt: row.min_created_at,
		maxCreatedAt: row.max_created_at,
		hasUntimed: row.has_untimed === 1,
		...(row.notice !== null ? { notice: row.notice } : {}),
	};
}

function timeWhereClause(scoped: HistorySelection, params: (string | number)[]): string {
	const clauses: string[] = [];
	const afterAt = scoped.after && "at" in scoped.after ? scoped.after.at : scoped.since;
	const beforeAt = scoped.before && "at" in scoped.before ? scoped.before.at : scoped.until;
	if (afterAt !== undefined) {
		clauses.push("created_at_ms IS NOT NULL AND created_at_ms > ?");
		params.push(afterAt);
	}
	if (beforeAt !== undefined) {
		clauses.push("created_at_ms IS NOT NULL AND created_at_ms < ?");
		params.push(beforeAt);
	}
	if (scoped.roles?.length) {
		clauses.push(`role IN (${scoped.roles.map(() => "?").join(", ")})`);
		params.push(...scoped.roles);
	}
	return clauses.length ? ` AND ${clauses.join(" AND ")}` : "";
}

function queryOverviewFromDb(db: DatabaseSync, validated: ValidatedSessionRow, scoped: HistorySelection): HistorySessionOverview | undefined {
	const { row } = validated;
	const base = sessionMetaFromRow(validated);
	if (sessionDisjointFromBounds(base, scoped)) return { ...base, event: undefined };
	const filterArgs: (string | number)[] = [row.session_key];
	const extra = timeWhereClause(scoped, filterArgs);
	let repRow: StoredEventRow | undefined;
	if (scoped.roles?.length) {
		repRow = db.prepare(`SELECT * FROM events WHERE session_key = ? AND visible = 1${extra} ORDER BY id DESC LIMIT 1`).get(...filterArgs) as StoredEventRow | undefined;
	} else {
		repRow = (db.prepare(`SELECT * FROM events WHERE session_key = ? AND visible = 1 AND role = 'user'${extra} ORDER BY id ASC LIMIT 1`).get(...filterArgs) as StoredEventRow | undefined)
			?? (db.prepare(`SELECT * FROM events WHERE session_key = ? AND visible = 1 AND role = 'assistant'${extra} ORDER BY id DESC LIMIT 1`).get(...filterArgs) as StoredEventRow | undefined)
			?? (db.prepare(`SELECT * FROM events WHERE session_key = ? AND visible = 1${extra} ORDER BY id DESC LIMIT 1`).get(...filterArgs) as StoredEventRow | undefined);
	}
	if (!repRow) return { ...base, event: undefined };
	const event = hydrateEventRow(repRow);
	return event ? { ...base, event } : undefined;
}

function queryPointEventFromDb(db: DatabaseSync, validated: ValidatedSessionRow, seq: number): HistoryEventRead | undefined {
	if (seq > validated.row.highest_seq) {
		return { kind: "unknown_seq", highestSeq: validated.row.highest_seq };
	}
	const pairedMap = new Map<number, number>(validated.paired);
	const targetSeq = pairedMap.get(seq) ?? seq;
	const row = db.prepare("SELECT * FROM events WHERE session_key = ? AND seq = ?").get(validated.row.session_key, targetSeq) as StoredEventRow | undefined;
	if (row) {
		const event = hydrateEventRow(row);
		if (!event) return undefined;
		return {
			kind: "event",
			event,
			...(validated.row.cwd !== null ? { cwd: validated.row.cwd } : {}),
			...(validated.row.notice !== null ? { notice: validated.row.notice } : {}),
		};
	}
	if (validated.extraBranchSeqs.includes(seq)) return { kind: "empty_seq" };
	return { kind: "off_branch", ...(validated.row.notice !== null ? { notice: validated.row.notice } : {}) };
}

function ftsPhrase(term: string): string {
	return `"${term.replaceAll('"', '""')}"`;
}

function buildFtsMatchExpression(rawQueries: readonly string[], mode: SearchMatchMode): string | undefined {
	if (rawQueries.length === 0) return undefined;
	const trigramReady = rawQueries.filter((q) => codePointCount(q) >= 3 && !q.includes("\0"));
	if (mode === "all") {
		return trigramReady.length > 0 ? trigramReady.map(ftsPhrase).join(" AND ") : undefined;
	}
	return trigramReady.length === rawQueries.length ? trigramReady.map(ftsPhrase).join(" OR ") : undefined;
}

export type LocalSessionCacheTarget = {
	session: HistorySession;
	path: string;
	fingerprint?: FileFingerprint;
};

export type SqliteHistoryCache = {
	loadSession(session: Pick<HistorySession, "harness" | "id">, transcriptPath: string, load: TranscriptDecodeLoader): Promise<HistorySessionData>;
	decodeFresh(session: Pick<HistorySession, "harness" | "id">, transcriptPath: string, load: TranscriptDecodeLoader): Promise<HistorySessionData>;
	loadOverview(session: Pick<HistorySession, "harness" | "id">, transcriptPath: string, scoped: HistorySelection, load: TranscriptDecodeLoader): Promise<HistorySessionOverview>;
	peekMeta(session: Pick<HistorySession, "harness" | "id">, transcriptPath: string): Promise<HistorySessionMeta | undefined>;
	readEvent(session: Pick<HistorySession, "harness" | "id">, transcriptPath: string, seq: number, load: TranscriptDecodeLoader): Promise<HistoryEventRead>;
	search(
		targets: readonly LocalSessionCacheTarget[],
		scoped: HistorySelection,
		cwdFilter: CwdFilter | undefined,
		onMatch: (match: SessionSearchMatch) => void,
	): Promise<ReadonlySet<HistorySession>>;
};

async function decodeAndStore(
	cacheRoot: string,
	session: Pick<HistorySession, "harness" | "id">,
	transcriptPath: string,
	canonical: string | undefined,
	load: TranscriptDecodeLoader,
): Promise<{ data: HistorySessionData; canonical?: string }> {
	const fingerprints = new Map<string, FileFingerprint>();
	let stable = canonical !== undefined;
	const track = async (path: string) => {
		try { if (!fingerprints.has(path)) fingerprints.set(path, await fileFingerprint(path)); }
		catch { stable = false; }
	};
	if (canonical) await track(canonical);
	const { data, lineageSources = [] } = await load(track);
	try {
		const sources = [...fingerprints.values()];
		if (
			stable && canonical
			&& completeDependencies(canonical, session.harness, sources, lineageSources)
			&& await validateCodexLineageSources(lineageSources)
			&& await filesUnchanged(sources)
			&& await realpath(transcriptPath) === canonical
		) {
			storeSessionInDb(cacheRoot, session, canonical, data, sources, lineageSources);
		}
	} catch { /* Cache admission errors never reject decoded history. */ }
	return { data, canonical };
}

async function withValidatedSession<T>(
	cacheRoot: string,
	session: Pick<HistorySession, "harness" | "id">,
	transcriptPath: string,
	fromDb: (db: DatabaseSync, validated: ValidatedSessionRow) => T | undefined,
): Promise<{ hit?: T; canonical?: string }> {
	let canonical: string | undefined;
	try { canonical = await realpath(transcriptPath); }
	catch { return {}; }
	const db = openCacheDb(cacheRoot, false);
	if (!db) return { canonical };
	let validated: ValidatedSessionRow | undefined;
	try {
		const raw = db.prepare("SELECT * FROM sessions WHERE session_key = ?").get(sessionIdentity(session)) as StoredSessionRow | undefined;
		validated = parseStoredSessionRow(raw, session, canonical, Date.now());
	} catch {
		try { db.close(); } catch { /* ignore */ }
		return { canonical };
	}
	if (!validated) {
		try { db.close(); } catch { /* ignore */ }
		return { canonical };
	}
	try {
		if (!await verifySessionDependencies(validated, transcriptPath)) return { canonical };
		const hit = fromDb(db, validated);
		return hit === undefined ? { canonical } : { hit, canonical };
	} catch {
		return { canonical };
	} finally {
		try { db.close(); } catch { /* ignore */ }
	}
}

export function createSqliteHistoryCache(cacheRoot: string): SqliteHistoryCache {
	return {
		async loadSession(session, transcriptPath, load) {
			const { hit, canonical } = await withValidatedSession(cacheRoot, session, transcriptPath, hydrateProjectionFromDb);
			if (hit) return hit;
			return (await decodeAndStore(cacheRoot, session, transcriptPath, canonical, load)).data;
		},

		async decodeFresh(session, transcriptPath, load) {
			let canonical: string | undefined;
			try { canonical = await realpath(transcriptPath); }
			catch { /* still run strict loader so native ENOENT/error surfaces */ }
			return (await decodeAndStore(cacheRoot, session, transcriptPath, canonical, load)).data;
		},

		async loadOverview(session, transcriptPath, scoped, load) {
			const { hit, canonical } = await withValidatedSession(cacheRoot, session, transcriptPath, (db, validated) => queryOverviewFromDb(db, validated, scoped));
			if (hit) return hit;
			const { data } = await decodeAndStore(cacheRoot, session, transcriptPath, canonical, load);
			return overviewFromProjection(data.projection, scoped, data.notice);
		},

		async peekMeta(session, transcriptPath) {
			return (await withValidatedSession(cacheRoot, session, transcriptPath, (_db, validated) => sessionMetaFromRow(validated))).hit;
		},

		async readEvent(session, transcriptPath, seq, load) {
			const { hit, canonical } = await withValidatedSession(cacheRoot, session, transcriptPath, (db, validated) => queryPointEventFromDb(db, validated, seq));
			if (hit) return hit;
			const { data } = await decodeAndStore(cacheRoot, session, transcriptPath, canonical, load);
			const { projection, notice } = data;
			if (seq > projection.highestSeq) return { kind: "unknown_seq", highestSeq: projection.highestSeq };
			if (!projection.branchSeqs.has(seq)) return { kind: "off_branch", notice };
			const targetSeq = projection.pairedResults.get(seq) ?? seq;
			const event = allItems(projection).find((item) => item.seq === targetSeq);
			if (!event) return { kind: "empty_seq" };
			return { kind: "event", event, cwd: projection.cwd, notice };
		},

		async search(targets, scoped, cwdFilter, onMatch) {
			const handled = new Set<HistorySession>();
			const rawQueries = scoped.query ?? [];
			if (targets.length === 0 || rawQueries.length === 0) return handled;
			const compiledQueries = compileSearchQueries(rawQueries);
			const matchMode: SearchMatchMode = scoped.matchMode ?? "any";
			const db = openCacheDb(cacheRoot, false);
			if (!db) return handled;
			try {
				const now = Date.now();
				const storedRows = db.prepare("SELECT * FROM sessions").all() as StoredSessionRow[];
				const byKey = new Map<string, StoredSessionRow>();
				for (const row of storedRows) byKey.set(row.session_key, row);

				const sessionByKey = new Map<string, HistorySession>();
				const warmMeta = new Map<string, { cwd?: string; notice?: string }>();
				const qualifying = new Set<string>();
				const afterAt = scoped.after && "at" in scoped.after ? scoped.after.at : scoped.since;
				const beforeAt = scoped.before && "at" in scoped.before ? scoped.before.at : scoped.until;

				for (const target of targets) {
					const key = sessionIdentity(target.session);
					const stored = byKey.get(key);
					if (!stored) continue;
					let canonical: string;
					try { canonical = realpathSync(target.path); }
					catch { continue; }
					const primaryFp = target.fingerprint ? { ...target.fingerprint, path: canonical } : undefined;
					const validated = parseStoredSessionRow(stored, target.session, canonical, now);
					if (!validated) continue;
					if (!await verifySessionDependencies(validated, target.path, primaryFp)) continue;
					handled.add(target.session);
					sessionByKey.set(key, target.session);
					const meta = {
						...(stored.cwd !== null ? { cwd: stored.cwd } : {}),
						...(stored.notice !== null ? { notice: stored.notice } : {}),
					};
					warmMeta.set(key, meta);
					if (!matchesCwd(stored.cwd ?? undefined, cwdFilter)) continue;
					if (sessionDisjointFromBounds({ minCreatedAt: stored.min_created_at, maxCreatedAt: stored.max_created_at }, scoped)) continue;
					qualifying.add(key);
				}

				type RawHit = { event: HistoryEvent; matchOffset: number; matchLength: number; visibleOrd: number };
				const rawHitsByKey = new Map<string, RawHit[]>();

				if (qualifying.size > 0) {
					const ftsExpr = buildFtsMatchExpression(rawQueries, matchMode);
					const sqlParams: (string | number)[] = [];
					const whereParts: string[] = ["e.visible = 1"];
					if (ftsExpr !== undefined) {
						whereParts.unshift("events_fts MATCH ?");
						sqlParams.push(ftsExpr);
					}
					if (qualifying.size <= 64) {
						const keys = [...qualifying];
						whereParts.push(`e.session_key IN (${keys.map(() => "?").join(", ")})`);
						sqlParams.push(...keys);
					}
					if (afterAt !== undefined) {
						whereParts.push("e.created_at_ms IS NOT NULL AND e.created_at_ms > ?");
						sqlParams.push(afterAt);
					}
					if (beforeAt !== undefined) {
						whereParts.push("e.created_at_ms IS NOT NULL AND e.created_at_ms < ?");
						sqlParams.push(beforeAt);
					}
					if (scoped.roles?.length) {
						whereParts.push(`e.role IN (${scoped.roles.map(() => "?").join(", ")})`);
						sqlParams.push(...scoped.roles);
					}
					const sql = ftsExpr !== undefined
						? `SELECT e.* FROM events_fts f JOIN events e ON e.id = f.rowid WHERE ${whereParts.join(" AND ")} ORDER BY e.id ASC`
						: `SELECT e.* FROM events e WHERE ${whereParts.join(" AND ")} ORDER BY e.id ASC`;
					const candidateRows = db.prepare(sql).all(...sqlParams) as StoredEventRow[];
					for (const row of candidateRows) {
						if (!qualifying.has(row.session_key)) continue;
						const span = matchQuerySpan(row.doc, compiledQueries, matchMode);
						if (!span) continue;
						const event = hydrateEventRow(row);
						if (!event) {
							const sess = sessionByKey.get(row.session_key);
							if (sess) handled.delete(sess);
							warmMeta.delete(row.session_key);
							qualifying.delete(row.session_key);
							rawHitsByKey.delete(row.session_key);
							continue;
						}
						let list = rawHitsByKey.get(row.session_key);
						if (!list) {
							list = [];
							rawHitsByKey.set(row.session_key, list);
						}
						list.push({
							event,
							matchOffset: span.offsetChars,
							matchLength: span.lengthChars,
							visibleOrd: row.visible_ord ?? 0,
						});
					}
				}

				const radius = scoped.context ?? 0;
				const neighborStmt = radius > 0
					? db.prepare("SELECT * FROM events WHERE session_key = ? AND visible = 1 AND visible_ord BETWEEN ? AND ? ORDER BY visible_ord ASC")
					: undefined;
				const pageLimit = Math.min(500, Math.max(1, scoped.limit ?? 20));

				for (const [key, meta] of warmMeta) {
					const rawHits = rawHitsByKey.get(key) ?? [];
					let hits: SessionSearchHit[];
					if (!neighborStmt || rawHits.length === 0) {
						hits = rawHits;
					} else {
						// Pre-load neighbors only for hits that can survive per-session capping, cursor, and page limit,
						// so the SQLite connection closes cleanly inside this method without leaking lifecycle handles.
						const earliest = (ev: HistoryEvent) => {
							const at = eventTimestampMs(ev);
							return Number.isNaN(at) ? -Infinity : at;
						};
						const sorted = [...rawHits].sort((a, b) => earliest(a.event) - earliest(b.event) || a.event.seq - b.event.seq);
						const cap = scoped.maxMatchesPerSession;
						const capped = cap !== undefined && sorted.length > cap
							? (scoped.after ? sorted.slice(0, cap) : sorted.slice(sorted.length - cap))
							: sorted;
						const postCursor = scoped.cursor === undefined
							? capped
							: capped.filter((h) => {
								const cmp = compareCandidateToCursor({ event: h.event, session: key }, scoped.cursor!);
								return scoped.after !== undefined ? cmp > 0 : cmp < 0;
							});
						const eligible = new Set(
							(scoped.after ? postCursor.slice(0, pageLimit) : postCursor.slice(Math.max(0, postCursor.length - pageLimit)))
								.map((h) => h.event.seq),
						);
						hits = rawHits.map((h): SessionSearchHit => {
							if (!eligible.has(h.event.seq)) return h;
							const rows = neighborStmt.all(key, Math.max(0, h.visibleOrd - radius), h.visibleOrd + radius) as StoredEventRow[];
							const byOrd = new Map<number, HistoryEvent>();
							for (const row of rows) {
								if (row.visible_ord === null) continue;
								const ev = hydrateEventRow(row);
								if (ev) byOrd.set(row.visible_ord, ev);
							}
							return {
								...h,
								neighborsAt: (d) => [byOrd.get(h.visibleOrd - d), byOrd.get(h.visibleOrd + d)],
							};
						});
					}
					onMatch({ session: key, ...meta, hits });
				}
				return handled;
			} catch {
				return new Set();
			} finally {
				try { db.close(); } catch { /* ignore */ }
			}
		},
	};
}
