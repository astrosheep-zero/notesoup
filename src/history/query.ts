/** Stable-anchor paging, folding, directory selection, and literal matching. Pure data only; no I/O or tool schemas. */
import { success, type Outcome } from "../result.js";
import { codePointCount, compileSearchQueries, matchQuerySpan, prefixFit, type SearchMatchMode } from "../text-match.js";
import {
	allItems,
	eventDocument,
	eventTimestampMs,
	filteredItems,
	matchesFilter,
	visibleItem,
	MAX_FOLD_TOOL_NAMES,
	MAX_FOLD_TOOL_NAME_CHARS,
	type HistoryEvent,
	type HistoryFilter,
	type HistoryFoldedRow,
	type HistoryPageItem,
	type HistoryProjection,
} from "./history.js";

export type CwdFilter =
	| { kind: "prefix"; dir: string }
	| { kind: "substring"; needle: string };

export type SessionSearchHit = {
	event: HistoryEvent;
	matchOffset: number;
	matchLength: number;
	/** Optional pre-bound neighbor lookup at `±distance` visible positions around this hit. */
	neighborsAt?: (distance: number) => readonly [HistoryEvent | undefined, HistoryEvent | undefined];
};

export type HistorySessionOverview = {
	cwd?: string;
	visibleCount: number;
	minCreatedAt: number | null;
	maxCreatedAt: number | null;
	hasUntimed: boolean;
	event: HistoryEvent | undefined;
	notice?: string;
};

type Candidate = {
	event: HistoryEvent;
	session?: string;
	matchOffset?: number;
	matchLength?: number;
	preview?: HistoryPageItem;
	before?: HistoryFoldedRow;
	neighbors?: { events: HistoryEvent[]; index: number };
	neighborsAt?: (distance: number) => readonly [HistoryEvent | undefined, HistoryEvent | undefined];
};
type PreparedSelection = { candidates: Candidate[]; tail?: HistoryFoldedRow; discarded?: boolean; forward?: boolean };
type TimelineSelection = HistoryFilter & { limit?: number };
export type SearchCursor = { atMs: number; session: string; seq: number };
export type SessionCursor = { atMs: number; session: string };
export type HistorySelection = TimelineSelection & {
	query?: string[];
	matchMode?: SearchMatchMode;
	context?: number;
	maxMatchesPerSession?: number;
	cursor?: SearchCursor;
};

/** One whole timeline or search page payload, before it becomes an outcome. */
export type HistoryPage = {
	notice?: string;
	items: HistoryPageItem[];
	folded_after?: HistoryFoldedRow;
	has_older: boolean;
	has_newer: boolean;
	older_cursor?: SearchCursor;
	newer_cursor?: SearchCursor;
	more_by_session?: Record<string, number>;
	cwd_by_session?: Record<string, string>;
};
/** A caller's budget rejected even the shortest page; tool limits and refusal copy belong to the caller. */
export type BoundedPageResult<TPage> = Outcome<TPage> | { ok: false; pageTooLarge: true };
export type HistoryPageResult = BoundedPageResult<HistoryPage>;

export type SessionDirectoryCandidate = {
	session: string;
	cwd?: string;
	visibleCount: number;
	minCreatedAt: number | null;
	maxCreatedAt: number | null;
	modifiedAt: number;
	event: HistoryEvent;
	notice?: string;
};

export type SessionDirectoryItem = {
	session: string;
	cwd?: string;
	visible_count: number;
	min_created_at: string | null;
	max_created_at: string | null;
	modified_at: number;
	representative: HistoryPageItem;
};

export type SelectedDirectoryPage = {
	sessions: SessionDirectoryItem[];
	has_older: boolean;
	has_newer: boolean;
};

/** Shorten preview text first; omit an oversized tool name rather than invent a partial name. */
function truncateHistoryItem(item: HistoryPageItem, fits: (candidate: HistoryPageItem) => boolean): HistoryPageItem {
	if (fits(item)) return item;
	const shrinkContent = (base: HistoryPageItem): HistoryPageItem => ({
		...base,
		truncated: true,
		content: prefixFit(base.content, (candidate) => fits({ ...base, truncated: true, content: candidate })),
	});
	const withContent = shrinkContent(item);
	if (fits(withContent)) return withContent;
	if (item.tool === undefined) return withContent;
	const { tool: _dropped, ...withoutName } = item;
	return fits(withoutName) ? withoutName : shrinkContent(withoutName);
}

/** Summarize one already ordered gap; omitted tool names never change its exact count. */
function foldedRun(events: HistoryEvent[]): HistoryFoldedRow | undefined {
	if (events.length === 0) return undefined;
	const counts = new Map<string, number>();
	for (const event of events) {
		if (event.role !== "tool") continue;
		const name = event.execution?.name ?? "unknown";
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	const entries = [...counts].filter(([name]) => codePointCount(name) <= MAX_FOLD_TOOL_NAME_CHARS).slice(0, MAX_FOLD_TOOL_NAMES);
	// fromEntries preserves __proto__ as an ordinary key without mutating the prototype.
	const tools = Object.fromEntries(entries);
	return { first_seq: events[0]!.seq, last_seq: events.at(-1)!.seq, count: events.length, tools };
}

// Tool/thinking-only envelopes are not dialogue, even with explicit roles.
export const isVisibleHistoryEvent = (event: HistoryEvent): boolean =>
	(event.role !== "user" && event.role !== "assistant") || eventDocument(event) !== "";

function* queryHits(projection: HistoryProjection, params: HistorySelection, patterns: readonly RegExp[], mode: SearchMatchMode, session?: string): Generator<Candidate> {
	const { context } = params;
	const events = filteredItems(projection, context ? {} : params).filter(isVisibleHistoryEvent);
	for (const [index, event] of events.entries()) {
		if (context && !matchesFilter(event, params)) continue;
		const span = matchQuerySpan(eventDocument(event), patterns, mode);
		if (span) yield { event, session, matchOffset: span.offsetChars, matchLength: span.lengthChars, neighbors: context ? { events, index } : undefined };
	}
}

function prepareSelection(projection: HistoryProjection, params: TimelineSelection): PreparedSelection {
	const { roles } = params;
	const candidates: Candidate[] = [];
	let run: HistoryEvent[] = [];
	for (const event of filteredItems(projection, params).filter(isVisibleHistoryEvent)) {
		if (!roles && (event.role === "tool" || event.role === "context")) run.push(event);
		else {
			candidates.push({ event, before: foldedRun(run) });
			run = [];
		}
	}
	return { candidates, tail: foldedRun(run) };
}

/** Assemble only the admitted interval. Edge folds belong only to a page reaching that edge. */
function pageData(prepared: PreparedSelection, start: number, end: number, maxChars: number, preview?: HistoryPageItem): HistoryPage {
	const { candidates, tail } = prepared;
	const items: HistoryPage["items"] = [];
	for (let index = start; index < end; index++) {
		const candidate = candidates[index]!;
		const item = preview ?? (candidate.preview ??= { ...visibleItem(candidate.event, maxChars, candidate.matchOffset, candidate.matchLength), ...(candidate.session === undefined ? {} : { session: candidate.session }) });
		items.push(candidate.before && (index > start || start === 0) ? { ...item, folded_before: candidate.before } : item);
	}
	return {
		items,
		...(end === candidates.length && tail ? { folded_after: tail } : {}),
		has_older: (start > 0 && start < end) || (!!prepared.discarded && !prepared.forward),
		has_newer: (end < candidates.length && start < end) || (!!prepared.discarded && !!prepared.forward),
	};
}

export function selectPage(projection: HistoryProjection, params: TimelineSelection, fits: (page: HistoryPage) => boolean, maxChars: number): HistoryPageResult {
	return selectPrepared(prepareSelection(projection, params), params, fits, maxChars).result;
}

/** Strict single-pass session span and visibility summary. */
export type ProjectionSummary = {
	cwd?: string;
	visibleCount: number;
	minCreatedAt: number | null;
	maxCreatedAt: number | null;
	hasUntimed: boolean;
};

export function summarizeProjection(projection: HistoryProjection): ProjectionSummary {
	const events = allItems(projection).filter(isVisibleHistoryEvent);
	let minCreatedAt = Infinity;
	let maxCreatedAt = -Infinity;
	let hasUntimed = false;
	for (const event of events) {
		const at = eventTimestampMs(event);
		if (Number.isNaN(at)) hasUntimed = true;
		else {
			if (at < minCreatedAt) minCreatedAt = at;
			if (at > maxCreatedAt) maxCreatedAt = at;
		}
	}
	return {
		...(projection.cwd ? { cwd: projection.cwd } : {}),
		visibleCount: events.length,
		minCreatedAt: Number.isFinite(minCreatedAt) ? minCreatedAt : null,
		maxCreatedAt: Number.isFinite(maxCreatedAt) ? maxCreatedAt : null,
		hasUntimed,
	};
}

/** Compute full session overview metadata plus filtered representative and activity timestamp. */
export function overviewFromProjection(projection: HistoryProjection, scoped: HistorySelection, notice?: string): HistorySessionOverview {
	const summary = summarizeProjection(projection);
	const matching = filteredItems(projection, scoped).filter(isVisibleHistoryEvent);
	const event = scoped.roles
		? matching.at(-1)
		: matching.find((item) => item.role === "user")
			?? matching.filter((item) => item.role === "assistant").at(-1)
			?? matching.at(-1);
	return {
		...summary,
		event,
		...(notice ? { notice } : {}),
	};
}

const earliestIfUntimed = (at: number) => Number.isNaN(at) ? -Infinity : at;
const compareCorpus = (a: Candidate, b: Candidate) =>
	earliestIfUntimed(eventTimestampMs(a.event)) - earliestIfUntimed(eventTimestampMs(b.event))
	|| (a.session ?? "").localeCompare(b.session ?? "")
	|| a.event.seq - b.event.seq;

export function compareCandidateToCursor(candidate: Pick<Candidate, "event" | "session">, cursor: SearchCursor): number {
	const at = earliestIfUntimed(eventTimestampMs(candidate.event));
	return (at === cursor.atMs ? 0 : at < cursor.atMs ? -1 : 1)
		|| (candidate.session ?? "").localeCompare(cursor.session)
		|| candidate.event.seq - cursor.seq;
}

function cursorOf(candidate: Candidate): SearchCursor {
	return {
		atMs: earliestIfUntimed(eventTimestampMs(candidate.event)),
		session: candidate.session ?? "",
		seq: candidate.event.seq,
	};
}

export function passesSessionCursor(modifiedAt: number, session: string, cursor: SessionCursor | undefined, forward: boolean): boolean {
	if (!cursor) return true;
	const key = modifiedAt;
	if (key !== cursor.atMs) return forward ? key > cursor.atMs : key < cursor.atMs;
	return session.localeCompare(cursor.session) > 0;
}

/** Order, cursor-filter, and budget-fit a session directory page (`history_sessions`). */
export function selectDirectoryPage(
	rawCandidates: readonly SessionDirectoryCandidate[],
	options: { limit?: number; cursor?: SessionCursor; forward: boolean; maxChars: number },
	fits: (page: SelectedDirectoryPage) => boolean,
): BoundedPageResult<SelectedDirectoryPage> {
	const { cursor, forward, maxChars } = options;
	const targetCount = Math.min(500, Math.max(1, options.limit ?? 20));
	const keyOf = (entry: SessionDirectoryCandidate) => entry.modifiedAt;
	const filtered = rawCandidates.filter((entry) => passesSessionCursor(entry.modifiedAt, entry.session, cursor, forward));
	filtered.sort((a, b) => {
		const ka = keyOf(a), kb = keyOf(b);
		if (ka !== kb) return forward ? ka - kb : kb - ka;
		return a.session.localeCompare(b.session);
	});
	const previews = new Map<SessionDirectoryCandidate, HistoryPageItem>();
	const build = (count: number, override?: HistoryPageItem): SelectedDirectoryPage => {
		const slice = filtered.slice(0, count);
		const sessions: SessionDirectoryItem[] = slice.map((entry, index) => {
			let rep = index === 0 && count === 1 && override ? override : previews.get(entry);
			if (!rep) {
				rep = visibleItem(entry.event, maxChars);
				previews.set(entry, rep);
			}
			return {
				session: entry.session,
				...(entry.cwd ? { cwd: entry.cwd } : {}),
				visible_count: entry.visibleCount,
				min_created_at: entry.minCreatedAt === null ? null : new Date(entry.minCreatedAt).toISOString(),
				max_created_at: entry.maxCreatedAt === null ? null : new Date(entry.maxCreatedAt).toISOString(),
				modified_at: entry.modifiedAt,
				representative: rep,
			};
		});
		const hasMore = count < filtered.length && sessions.length > 0;
		return {
			sessions,
			has_older: !forward && hasMore,
			has_newer: forward && hasMore,
		};
	};
	let count = Math.min(targetCount, filtered.length);
	let override: HistoryPageItem | undefined;
	if (count > 0 && !fits(build(count))) {
		let low = 0, high = count - 1;
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			if (fits(build(mid))) low = mid;
			else high = mid - 1;
		}
		count = Math.max(1, low);
		if (low === 0) {
			const first = previews.get(filtered[0]!) ?? visibleItem(filtered[0]!.event, maxChars);
			override = truncateHistoryItem(first, (candidate) => fits(build(1, candidate)));
		}
	}
	const page = build(count, override);
	return fits(page) ? success(page) : { ok: false, pageTooLarge: true };
}

/** Fill the remaining budget nearest first. Shared session/seq keys merge overlapping windows. */
function addContext(page: HistoryPage, hits: Candidate[], radius: number, fits: (page: HistoryPage) => boolean, maxChars: number): void {
	const key = (session: string | undefined, seq: number) => `${session ?? ""}\0${seq}`;
	const seen = new Set(page.items.map(item => key(item.session, item.seq)));
	const compare = (a: HistoryPageItem, b: HistoryPageItem) => earliestIfUntimed(Date.parse(a.created_at ?? "")) - earliestIfUntimed(Date.parse(b.created_at ?? "")) || (a.session ?? "").localeCompare(b.session ?? "") || a.seq - b.seq;
	for (let distance = 1; distance <= radius; distance++) {
		let found = false;
		for (const { neighbors, neighborsAt, session } of hits) {
			const pair = neighbors
				? [neighbors.events[neighbors.index - distance], neighbors.events[neighbors.index + distance]]
				: neighborsAt
					? neighborsAt(distance)
					: undefined;
			if (!pair) continue;
			for (const event of pair) {
				if (!event) continue;
				found = true;
				const id = key(session, event.seq);
				if (seen.has(id)) continue;
				const item: HistoryPageItem = { ...visibleItem(event, maxChars), ...(session === undefined ? {} : { session }), context: true };
				const previous = page.items;
				page.items = [...previous, item].sort(compare);
				if (!fits(page)) { page.items = previous; return; }
				seen.add(id);
			}
		}
		if (!found) return;
	}
}

/** Keep only the requested end of the globally ordered selection while sessions are released. */
export class CorpusCollector {
	private readonly candidates: Candidate[] = [];
	private readonly limit: number;
	private readonly compiledQuery: readonly RegExp[];
	private readonly matchMode: SearchMatchMode;
	private readonly moreBySession = new Map<string, number>();
	private readonly cwdBySession = new Map<string, string>();
	private discarded = false;
	constructor(private readonly scoped: HistorySelection) {
		this.limit = Math.min(500, Math.max(1, scoped.limit ?? 20));
		this.compiledQuery = scoped.query?.length ? compileSearchQueries(scoped.query) : [];
		this.matchMode = scoped.matchMode ?? "any";
	}

	/** Minimum timestamp currently admitted when full in newest-first mode; older timed-only sessions cannot enter. */
	pruneFloorMs(): number | undefined {
		if (this.scoped.after !== undefined || this.candidates.length < this.limit) return undefined;
		const floor = earliestIfUntimed(eventTimestampMs(this.candidates[0]!.event));
		return Number.isFinite(floor) ? floor : undefined;
	}

	private admit(candidate: Candidate): void {
		if (this.scoped.cursor !== undefined) {
			const cmp = compareCandidateToCursor(candidate, this.scoped.cursor);
			if (this.scoped.after !== undefined ? cmp <= 0 : cmp >= 0) return;
		}
		// Upper bound preserves the stable ordering of equal candidates.
		let low = 0, high = this.candidates.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (compareCorpus(this.candidates[mid]!, candidate) <= 0) low = mid + 1;
			else high = mid;
		}
		if (this.candidates.length === this.limit) {
			this.discarded = true;
			if (this.scoped.after) {
				if (low === this.limit) return;
				this.candidates.pop();
			} else {
				if (low === 0) return;
				this.candidates.shift();
				low--;
			}
		}
		this.candidates.splice(low, 0, candidate);
	}

	private admitSessionHits(session: string, hits: Candidate[], cwd?: string): void {
		if (cwd && session) this.cwdBySession.set(session, cwd);
		if (hits.length === 0) return;
		let selected = hits;
		const cap = this.scoped.maxMatchesPerSession;
		if (cap !== undefined && hits.length > cap) {
			const ordered = [...hits].sort(compareCorpus);
			selected = this.scoped.after ? ordered.slice(0, cap) : ordered.slice(ordered.length - cap);
			if (session) this.moreBySession.set(session, hits.length - cap);
		}
		for (const hit of selected) this.admit(hit);
	}

	/** Admit every query match from one session; an empty query matches nothing. */
	addMatches(session: string, projection: HistoryProjection): void {
		if (this.compiledQuery.length === 0) return;
		const hits = [...queryHits(projection, this.scoped, this.compiledQuery, this.matchMode, session || undefined)];
		this.admitSessionHits(session, hits, projection.cwd);
	}

	/** Admit pre-matched hits from a corpus search accelerator. */
	addSearchHits(session: string, hits: readonly SessionSearchHit[], cwd?: string): void {
		if (this.compiledQuery.length === 0) return;
		const candidates: Candidate[] = hits.map((hit) => ({
			event: hit.event,
			session: session || undefined,
			matchOffset: hit.matchOffset,
			matchLength: hit.matchLength,
			...(this.scoped.context && hit.neighborsAt ? { neighborsAt: hit.neighborsAt } : {}),
		}));
		this.admitSessionHits(session, candidates, cwd);
	}

	page(fits: (page: HistoryPage) => boolean, maxChars: number, unvisited = false): HistoryPageResult {
		const decorateMeta = (page: HistoryPage, slice: Candidate[]): HistoryPage => {
			const more: Record<string, number> = {};
			const cwds: Record<string, string> = {};
			let hasMore = false, hasCwds = false;
			for (const candidate of slice) {
				const s = candidate.session;
				if (!s) continue;
				const omitted = this.moreBySession.get(s);
				if (omitted) { more[s] = omitted; hasMore = true; }
				const cwd = this.cwdBySession.get(s);
				if (cwd) { cwds[s] = cwd; hasCwds = true; }
			}
			return {
				...page,
				...(page.has_older && slice.length > 0 ? { older_cursor: cursorOf(slice[0]!) } : {}),
				...(page.has_newer && slice.length > 0 ? { newer_cursor: cursorOf(slice.at(-1)!) } : {}),
				...(hasMore ? { more_by_session: more } : {}),
				...(hasCwds ? { cwd_by_session: cwds } : {}),
			};
		};
		const { result, slice } = selectPrepared(
			{ candidates: this.candidates, discarded: this.discarded || unvisited, forward: !!this.scoped.after },
			this.scoped,
			(page, admitted) => fits(decorateMeta(page, admitted)),
			maxChars,
		);
		if (!result.ok) return result;
		const decorated = decorateMeta(result.data, slice);
		if (this.compiledQuery.length > 0 && this.scoped.context) {
			addContext(decorated, slice, this.scoped.context, fits, maxChars);
		}
		return success(decorated);
	}
}

function selectPrepared(
	prepared: PreparedSelection,
	scoped: TimelineSelection,
	fits: (page: HistoryPage, admitted: Candidate[]) => boolean,
	maxChars: number,
): { result: HistoryPageResult; slice: Candidate[] } {
	const { candidates } = prepared;
	// Keep a contiguous interval from the requested end, always presented oldest first.
	const newest = scoped.after === undefined && (scoped.before !== undefined || scoped.since === undefined);
	const start = (count: number) => newest ? candidates.length - count : 0;
	const sliceFor = (count: number) => candidates.slice(start(count), start(count) + count);
	const pageFor = (count: number, preview?: HistoryPageItem) => pageData(prepared, start(count), start(count) + count, maxChars, preview);
	let count = Math.min(Math.max(1, scoped.limit ?? 20), candidates.length);
	if (count > 0 && !fits(pageFor(count), sliceFor(count))) {
		let low = 0, high = count - 1;
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			if (fits(pageFor(mid), sliceFor(mid))) low = mid;
			else high = mid - 1;
		}
		count = Math.max(1, low);
		if (low === 0) {
			const oneSlice = sliceFor(1);
			const candidate = oneSlice[0]!;
			candidate.preview = truncateHistoryItem(candidate.preview!, preview => fits(pageFor(1, preview), oneSlice));
		}
	}
	const page = pageFor(count);
	const slice = sliceFor(count);
	return { result: fits(page, slice) ? success(page) : { ok: false, pageTooLarge: true }, slice };
}
