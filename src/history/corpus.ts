/** Abstract read-only history corpus: pure identity/selector resolution and lazy session contract. No filesystem or SQLite dependencies. */
import { failure, success, type Outcome } from "../result.js";
import type { SearchMatchMode } from "../text-match.js";
import type { HistoryEvent, HistoryProjection } from "./history.js";
import {
	overviewFromProjection,
	type CwdFilter,
	type HistorySelection,
	type HistorySessionOverview,
	type ProjectionSummary,
	type SessionSearchHit,
} from "./query.js";

export type { HistorySessionOverview, SessionSearchHit } from "./query.js";
export type HistoryHarness = "pi" | "claude" | "codex" | "dsh";
export type HistorySessionData = { projection: HistoryProjection; notice?: string };
export type HistorySessionMeta = ProjectionSummary & { notice?: string };
export type HistoryEventRead =
	| { kind: "event"; event: HistoryEvent; cwd?: string; notice?: string }
	| { kind: "unknown_seq"; highestSeq: number }
	| { kind: "empty_seq" }
	| { kind: "off_branch"; notice?: string };
export type SessionSearchMatch = {
	session: string;
	cwd?: string;
	notice?: string;
	hits: readonly SessionSearchHit[];
};
export type HistorySession = {
	harness: HistoryHarness;
	id: string;
	modifiedAt: number;
	/** Strict uncached decode from the persisted source (after optional streaming prefilter). */
	load(queries?: readonly string[], matchMode?: SearchMatchMode): Promise<HistorySessionData | undefined>;
	/** Cached projection read (validates source fingerprints before reusing derived cache). */
	loadCached?(): Promise<HistorySessionData>;
	/** Fast overview (representative, cwd, event count, and activity span) for `history_sessions`. */
	loadOverview?(scoped: HistorySelection): Promise<HistorySessionOverview>;
	/** Read-only check of already warm, validated session metadata; returns undefined on miss without decoding. */
	peekMeta?(): Promise<HistorySessionMeta | undefined>;
	/** Fast point read of a single event seq without materializing the whole session in memory. */
	readEvent?(seq: number): Promise<HistoryEventRead>;
};
export type HistoryCorpus = {
	currentHarness?: HistoryHarness;
	sessions(harness?: HistoryHarness): Promise<HistorySession[]>;
	/**
	 * Optional corpus-level search accelerator (such as an indexed local cache).
	 * Emits matches for every session it answers directly and returns the set of handled `HistorySession`s;
	 * unhandled sessions fall back to `session.load`.
	 */
	search?(
		sessions: readonly HistorySession[],
		scoped: HistorySelection,
		cwdFilter: CwdFilter | undefined,
		onMatch: (match: SessionSearchMatch) => void,
	): Promise<ReadonlySet<HistorySession>>;
};
/** A lazy current projection preserves native host checks, without requiring it for a foreign read or corpus-only host. */
export type HistoryContext = HistoryProjection | { current?: () => HistoryProjection | Promise<HistoryProjection>; cwd?: string; corpus: HistoryCorpus };
export type SessionSelector = { harness?: HistoryHarness; id: string; wildcard: boolean };
const HARNESSES = new Set<string>(["pi", "claude", "codex", "dsh"]);

export function sessionIdentity(session: Pick<HistorySession, "harness" | "id">): string {
	return `${session.harness}:${session.id}`;
}

export function contextCwd(context: HistoryContext): string | undefined {
	return context.cwd;
}

export function parseSessionSelector(value: string): Outcome<SessionSelector> {
	const colon = value.indexOf(":");
	const harness = colon < 0 ? undefined : value.slice(0, colon);
	const id = colon < 0 ? value : value.slice(colon + 1);
	if (id.length === 0 || id.includes(":") || (harness !== undefined && !HARNESSES.has(harness))) {
		return failure("invalid_session", "Pass a session ID or prefix, optionally prefixed by pi:, claude:, codex:, or dsh:.");
	}
	return success({ ...(harness === undefined ? {} : { harness: harness as HistoryHarness }), id, wildcard: id.includes("*") });
}

/** '*' is the only metacharacter; all other characters match literally. */
export function matchesSession(session: HistorySession, selector: SessionSelector): boolean {
	if (selector.harness !== undefined && selector.harness !== session.harness) return false;
	const escaped = selector.id.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
	return new RegExp(`^${escaped}$`).test(session.id);
}

export async function resolveSession(corpus: HistoryCorpus | undefined, selector: SessionSelector): Promise<Outcome<HistorySession>> {
	if (corpus === undefined) return failure("unknown_session", "This host supplied no cross-session history corpus.");
	const matching = (pool: HistorySession[]) => {
		const exact = pool.filter((session) => session.id === selector.id);
		return exact.length ? exact : pool.filter((session) => session.id.startsWith(selector.id));
	};
	let matches: HistorySession[];
	if (selector.harness !== undefined) matches = matching((await corpus.sessions(selector.harness)).filter((session) => session.harness === selector.harness));
	else if (corpus.currentHarness !== undefined) {
		matches = matching((await corpus.sessions(corpus.currentHarness)).filter((session) => session.harness === corpus.currentHarness));
		if (matches.length === 0) matches = matching((await corpus.sessions()).filter((session) => session.harness !== corpus.currentHarness));
	} else {
		matches = matching(await corpus.sessions());
	}
	if (matches.length === 0) return failure("unknown_session", `No local session matches ${JSON.stringify(selector.harness ? `${selector.harness}:${selector.id}` : selector.id)}.`);
	if (matches.length > 1) return failure("ambiguous_session", `Session selector is ambiguous: ${matches.slice(0, 5).map(sessionIdentity).join(", ")}${matches.length > 5 ? ` (${matches.length - 5} more)` : ""}. Pass a longer ID or a harness-qualified ID.`);
	return success(matches[0]!);
}

/** True when a session's recorded timestamp span cannot intersect exclusive `after`/`before` time bounds. */
export function sessionDisjointFromBounds(
	meta: Pick<HistorySessionMeta, "minCreatedAt" | "maxCreatedAt">,
	scoped: HistorySelection,
): boolean {
	const afterAt = scoped.after && "at" in scoped.after ? scoped.after.at : scoped.since;
	const beforeAt = scoped.before && "at" in scoped.before ? scoped.before.at : scoped.until;
	if (afterAt === undefined && beforeAt === undefined) return false;
	if (meta.maxCreatedAt === null || meta.minCreatedAt === null) return true;
	return (afterAt !== undefined && meta.maxCreatedAt <= afterAt)
		|| (beforeAt !== undefined && meta.minCreatedAt >= beforeAt);
}

export async function loadHistoryOverview(session: HistorySession, scoped: HistorySelection): Promise<Outcome<HistorySessionOverview>> {
	if (session.loadOverview) {
		try { return success(await session.loadOverview(scoped)); }
		catch (error) { return unavailableSession(session, error); }
	}
	const loaded = await loadHistorySession(session);
	if (!loaded.ok) return loaded;
	return success(overviewFromProjection(loaded.data.projection, scoped, loaded.data.notice));
}

function unavailableSession(session: HistorySession, error: unknown): Outcome<never> {
	return failure("history_unavailable", `Cannot read session ${sessionIdentity(session)}: ${error instanceof Error ? error.message : String(error)}`);
}

export async function loadCachedHistorySession(session: HistorySession): Promise<Outcome<HistorySessionData>> {
	if (session.loadCached) {
		try { return success(await session.loadCached()); }
		catch (error) { return unavailableSession(session, error); }
	}
	return loadHistorySession(session);
}

export function loadHistorySession(session: HistorySession): Promise<Outcome<HistorySessionData>>;
export function loadHistorySession(session: HistorySession, queries: readonly string[] | undefined, matchMode?: SearchMatchMode): Promise<Outcome<HistorySessionData | undefined>>;
export async function loadHistorySession(session: HistorySession, queries?: readonly string[], matchMode?: SearchMatchMode): Promise<Outcome<HistorySessionData | undefined>> {
	try {
		const data = await session.load(queries, matchMode);
		if (data === undefined && !queries?.length) throw new Error("Session returned no history");
		return success(data);
	}
	catch (error) {
		return unavailableSession(session, error);
	}
}

export async function readHistorySessionEvent(session: HistorySession, seq: number): Promise<Outcome<HistoryEventRead>> {
	if (session.readEvent) {
		try { return success(await session.readEvent(seq)); }
		catch (error) { return unavailableSession(session, error); }
	}
	const loaded = await loadHistorySession(session);
	if (!loaded.ok) return loaded;
	const { projection, notice } = loaded.data;
	if (seq > projection.highestSeq) return success({ kind: "unknown_seq", highestSeq: projection.highestSeq });
	if (!projection.branchSeqs.has(seq)) return success({ kind: "off_branch", notice });
	const targetSeq = projection.pairedResults.get(seq) ?? seq;
	const event = projection.windows.flatMap((w) => w.items).find((item) => item.seq === targetSeq);
	if (!event) return success({ kind: "empty_seq" });
	return success({ kind: "event", event, cwd: projection.cwd, notice });
}

export function currentHistory(context: HistoryContext): HistoryProjection | Promise<HistoryProjection> | undefined {
	return "corpus" in context ? context.current?.() : context;
}
