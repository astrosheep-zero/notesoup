/** A read-only history corpus: identity/discovery is separate from loading a projection. */
import { failure, success, type Outcome } from "../result.js";
import type { HistoryEvent, HistoryProjection, HistoryRole } from "./history.js";
import { sessionRepresentative, type HistorySelection } from "./query.js";

export type HistoryHarness = "pi" | "claude" | "codex" | "dsh";
export type HistorySessionData = { projection: HistoryProjection; notice?: string };
export type HistorySessionRepresentative = { event: HistoryEvent | undefined; notice?: string };
export type HistorySessionSummary = {
	event: HistoryEvent | undefined;
	latestByRole: Partial<Record<HistoryRole, HistoryEvent>>;
	minCreatedAt: number | null;
	maxCreatedAt: number | null;
	hasUntimed: boolean;
	notice?: string;
	/** Populated only on a cold miss so partial-overlap callers reuse the decoded projection without rereading. */
	loaded?: HistorySessionData;
};
export type HistorySession = {
	harness: HistoryHarness;
	id: string;
	modifiedAt: number;
	load(queries?: readonly string[]): Promise<HistorySessionData | undefined>;
	/** Strict, unfiltered overview only; never used for a live binding or filtered history. */
	loadRepresentative?(): Promise<HistorySessionRepresentative>;
	/** Strict summary (default representative, latest per role, exact time span); loads & caches on miss. */
	loadSummary?(): Promise<HistorySessionSummary>;
	/** Read-only check of an already warm, validated summary; returns undefined on miss without decoding. */
	peekSummary?(): Promise<HistorySessionSummary | undefined>;
};
export type HistoryCorpus = {
	currentHarness?: HistoryHarness;
	sessions(harness?: HistoryHarness): Promise<HistorySession[]>;
};
/** A lazy current projection preserves native host checks, without requiring it for a foreign read or corpus-only host. */
export type HistoryContext = HistoryProjection | { current?: () => HistoryProjection | Promise<HistoryProjection>; corpus: HistoryCorpus };
export type SessionSelector = { harness?: HistoryHarness; id: string; wildcard: boolean };
const HARNESSES = new Set<string>(["pi", "claude", "codex", "dsh"]);

export function sessionIdentity(session: Pick<HistorySession, "harness" | "id">): string {
	return `${session.harness}:${session.id}`;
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

export type SummaryResolution =
	| { kind: "empty" }
	| { kind: "hit"; event: HistoryEvent | undefined; notice?: string }
	| { kind: "miss" };

/** Decide whether a strict summary proves 0 matches, gives an exact representative, or needs full decoding. */
export function resolveSummaryForSelection(summary: HistorySessionSummary, scoped: HistorySelection): SummaryResolution {
	const afterAt = scoped.after && "at" in scoped.after ? scoped.after.at : undefined;
	const beforeAt = scoped.before && "at" in scoped.before ? scoped.before.at : undefined;
	if (afterAt !== undefined || beforeAt !== undefined) {
		if (summary.maxCreatedAt === null || summary.minCreatedAt === null) return { kind: "empty" };
		if (afterAt !== undefined && summary.maxCreatedAt <= afterAt) return { kind: "empty" };
		if (beforeAt !== undefined && summary.minCreatedAt >= beforeAt) return { kind: "empty" };
	}
	if (scoped.query?.length) return { kind: "miss" };
	const fullyInsideBounds = (afterAt === undefined && beforeAt === undefined)
		|| (!summary.hasUntimed && summary.minCreatedAt !== null && summary.maxCreatedAt !== null
			&& (afterAt === undefined || summary.minCreatedAt > afterAt)
			&& (beforeAt === undefined || summary.maxCreatedAt < beforeAt));
	if (!fullyInsideBounds) return { kind: "miss" };
	if (!scoped.roles) return { kind: "hit", event: summary.event, notice: summary.notice };
	let best: HistoryEvent | undefined;
	for (const role of scoped.roles) {
		const candidate = summary.latestByRole[role];
		if (candidate && (!best || candidate.seq > best.seq)) best = candidate;
	}
	return { kind: "hit", event: best, notice: summary.notice };
}

export async function loadHistorySummary(session: HistorySession): Promise<Outcome<HistorySessionSummary>> {
	if (!session.loadSummary) return failure("history_unavailable", `Session ${sessionIdentity(session)} has no summary loader`);
	try { return success(await session.loadSummary()); }
	catch (error) { return unavailableSession(session, error); }
}

export async function loadHistoryRepresentative(session: HistorySession): Promise<Outcome<HistorySessionRepresentative>> {
	if (session.loadRepresentative) {
		try { return success(await session.loadRepresentative()); }
		catch (error) { return unavailableSession(session, error); }
	}
	const result = await loadHistorySession(session);
	return result.ok ? success({ event: sessionRepresentative(result.data.projection, {}), notice: result.data.notice }) : result;
}

function unavailableSession(session: HistorySession, error: unknown): Outcome<never> {
	return failure("history_unavailable", `Cannot read session ${sessionIdentity(session)}: ${error instanceof Error ? error.message : String(error)}`);
}

export function loadHistorySession(session: HistorySession): Promise<Outcome<HistorySessionData>>;
export function loadHistorySession(session: HistorySession, queries: readonly string[] | undefined): Promise<Outcome<HistorySessionData | undefined>>;
export async function loadHistorySession(session: HistorySession, queries?: readonly string[]): Promise<Outcome<HistorySessionData | undefined>> {
	try {
		const data = await session.load(queries);
		if (data === undefined && !queries?.length) throw new Error("Session returned no history");
		return success(data);
	}
	catch (error) {
		return unavailableSession(session, error);
	}
}

export function currentHistory(context: HistoryContext): HistoryProjection | Promise<HistoryProjection> | undefined {
	return "corpus" in context ? context.current?.() : context;
}
