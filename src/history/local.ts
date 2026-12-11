/** Local read-only corpus. Wire decoders have no SDK dependencies; DSH supplies its query service. */
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SearchMatchMode } from "../text-match.js";
import { offlineClaudeHistoryFromFile } from "./claude.js";
import { readCodexHistory } from "./codex.js";
import { createCodexTranscriptReader } from "./codex-transcript.js";
import { sessionIdentity, type HistoryCorpus, type HistorySession } from "./corpus.js";
import type { FileFingerprint } from "./fingerprint.js";
import { piHistoryFromFile } from "./pi.js";
import { createHistoryPrefilter, historyFileMayMatch, type HistoryPrefilter } from "./prefilter.js";
import {
	createSqliteHistoryCache,
	historyCacheRoot,
	type LocalSessionCacheTarget,
	type SqliteHistoryCache,
	type TranscriptDecodeLoader,
} from "./sqlite-cache.js";

const DIR_CONCURRENCY = 32;
const STAT_CONCURRENCY = 64;

async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	if (items.length === 0) return [];
	const results = new Array<R>(items.length);
	let next = 0;
	const workers = Math.min(concurrency, items.length);
	await Promise.all(Array.from({ length: workers }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index]!);
		}
	}));
	return results;
}

export type LocalHistoryRoots = Partial<Record<"pi" | "claude" | "codex", string | null>>;
export type LocalHistoryOptions = {
	current?: Pick<HistorySession, "harness" | "id" | "load">;
	/** Undefined uses the harness default; null disables that harness's filesystem discovery. */
	roots?: LocalHistoryRoots;
	home?: string;
	env?: NodeJS.ProcessEnv;
	/** Internal hermetic-test seam, not a tool parameter or host setting. */
	summaryCacheRoot?: string;
	/** Available only inside DSH; descriptors load through ctx.sessionQuery.readSession. */
	dshSessions?: () => Promise<HistorySession[]>;
};

function rootsFor(options: LocalHistoryOptions): LocalHistoryRoots {
	const env = options.env ?? process.env;
	const home = options.home ?? env.HOME ?? homedir();
	return {
		pi: options.roots?.pi !== undefined ? options.roots.pi : env.NOTESOUP_HISTORY_PI_ROOT ?? join(env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent"), "sessions"),
		claude: options.roots?.claude !== undefined ? options.roots.claude : env.NOTESOUP_HISTORY_CLAUDE_ROOT ?? join(env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "projects"),
		codex: options.roots?.codex !== undefined ? options.roots.codex : env.NOTESOUP_HISTORY_CODEX_ROOT ?? join(env.CODEX_HOME ?? join(home, ".codex"), "sessions"),
	};
}

/** Match the native layouts, without following symlinks or wandering into subagent/attachment stores. */
async function filesAt(root: string, depth: number): Promise<string[]> {
	let entries;
	try { entries = await readdir(root, { withFileTypes: true }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
	if (depth === 0) {
		const paths: string[] = [];
		for (const entry of entries) if (entry.isFile()) paths.push(join(root, entry.name));
		return paths;
	}
	const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name));
	const nested = await mapConcurrent(dirs, DIR_CONCURRENCY, (dir) => filesAt(dir, depth - 1));
	return nested.flat();
}

function claudeGapNotice(missing: readonly string[]): string | undefined {
	if (missing.length === 0) return undefined;
	return `Claude history is incomplete: missing ancestor UUID(s): ${missing.slice(0, 5).map((uuid) => JSON.stringify(uuid.slice(0, 160))).join(", ")}. Only confirmed ancestry is returned; disconnected prefixes are excluded.\n\n`;
}

async function localSessions(
	harness: "pi" | "claude" | "codex",
	root: string,
	cache: SqliteHistoryCache,
	prefilters: Map<string, HistoryPrefilter>,
	targets: WeakMap<HistorySession, LocalSessionCacheTarget>,
): Promise<HistorySession[]> {
	const paths = await filesAt(root, harness === "codex" ? 3 : 1);
	const matched: Array<{ path: string; id: string }> = [];
	for (const path of paths) {
		const name = path.split(/[\\/]/).at(-1)!;
		const id = harness === "pi" ? /^.+_(.+)\.jsonl$/.exec(name)?.[1]
			: harness === "claude" ? /^(.+)\.jsonl$/.exec(name)?.[1]
			: /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f-]{36})?\.jsonl(?:\.zst)?$/.exec(name)?.[1];
		if (id) matched.push({ path, id });
	}
	const statted = await mapConcurrent(matched, STAT_CONCURRENCY, async ({ path, id }) => {
		try {
			const info = await stat(path, { bigint: true });
			if (!info.isFile()) return undefined;
			const fingerprint: FileFingerprint = {
				path,
				dev: String(info.dev),
				ino: String(info.ino),
				size: String(info.size),
				mtimeNs: String(info.mtimeNs),
				ctimeNs: String(info.ctimeNs),
			};
			return { path, id, modifiedAt: Number(info.mtimeMs), size: Number(info.size), fingerprint };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	});
	const sessions: HistorySession[] = [];
	for (const entry of statted) {
		if (!entry) continue;
		const { path, id, modifiedAt, size, fingerprint } = entry;
		const decodeStrict: TranscriptDecodeLoader = async (track) => {
			if (harness === "codex") {
				const readBytes = createCodexTranscriptReader();
				const history = await readCodexHistory({ threadId: id, transcriptPath: path }, async (source, remaining) => {
					await track(source);
					return readBytes(source, remaining);
				});
				return { data: { projection: history.projection }, lineageSources: history.lineageSources };
			}
			if (harness === "pi") {
				return { data: { projection: await piHistoryFromFile(path, id, size) } };
			}
			const projection = await offlineClaudeHistoryFromFile(path, id, size);
			const notice = claudeGapNotice(projection.missingAncestors);
			return { data: { projection, ...(notice ? { notice } : {}) } };
		};
		const session: HistorySession = {
			harness,
			id,
			modifiedAt,
			async loadOverview(scoped) {
				return cache.loadOverview(this, path, scoped, decodeStrict);
			},
			async peekMeta() {
				return cache.peekMeta(this, path);
			},
			async readEvent(seq) {
				return cache.readEvent(this, path, seq, decodeStrict);
			},
			async loadCached() {
				return cache.loadSession(this, path, decodeStrict);
			},
			async load(queries, matchMode: SearchMatchMode = "any") {
				if (queries?.length) {
					const key = `${matchMode}\0${JSON.stringify(queries)}`;
					let prefilter = prefilters.get(key);
					if (!prefilter) prefilters.set(key, prefilter = createHistoryPrefilter(queries, matchMode));
					if (!await historyFileMayMatch(path, prefilter, harness === "codex")) return undefined;
				}
				return cache.decodeFresh(this, path, decodeStrict);
			},
		};
		targets.set(session, { session, path, fingerprint });
		sessions.push(session);
	}
	return sessions;
}

/** Fresh discovery per call; a live binding wins over its persisted descriptor. No transcript writes. */
export function localHistoryCorpus(options: LocalHistoryOptions): HistoryCorpus {
	const env = options.env ?? process.env;
	const cacheRoot = options.summaryCacheRoot ?? historyCacheRoot(options.home ?? env.HOME ?? homedir(), env);
	const cache = createSqliteHistoryCache(cacheRoot);
	const targets = new WeakMap<HistorySession, LocalSessionCacheTarget>();
	return {
		...(options.current === undefined ? {} : { currentHarness: options.current.harness }),
		async sessions(onlyHarness) {
			const roots = rootsFor(options);
			const prefilters = new Map<string, HistoryPrefilter>();
			const tasks: Array<Promise<HistorySession[]>> = [];
			for (const harness of ["pi", "claude", "codex"] as const) {
				if (onlyHarness !== undefined && onlyHarness !== harness) continue;
				const root = roots[harness];
				if (root != null) tasks.push(localSessions(harness, root, cache, prefilters, targets));
			}
			if (options.dshSessions && (onlyHarness === undefined || onlyHarness === "dsh")) tasks.push(options.dshSessions());
			const discovered = (await Promise.all(tasks)).flat();
			const unique = new Map<string, HistorySession>();
			for (const session of discovered) {
				const key = sessionIdentity(session);
				const existing = unique.get(key);
				if (!existing || session.modifiedAt > existing.modifiedAt) unique.set(key, session);
			}
			if (options.current !== undefined) {
				const current = { harness: options.current.harness, id: options.current.id, load: options.current.load, modifiedAt: Date.now() };
				if (onlyHarness === undefined || onlyHarness === current.harness) unique.set(sessionIdentity(current), current);
			}
			return [...unique.values()].sort((a, b) => b.modifiedAt - a.modifiedAt || sessionIdentity(a).localeCompare(sessionIdentity(b)));
		},
		async search(sessions, scoped, cwdFilter, onMatch) {
			const localTargets: LocalSessionCacheTarget[] = [];
			for (const session of sessions) {
				const target = targets.get(session);
				if (target) localTargets.push(target);
			}
			if (localTargets.length === 0) return new Set();
			return cache.search(localTargets, scoped, cwdFilter, onMatch);
		},
	};
}
