/** Stable-anchor paging, folding and literal matching. The operation supplies the full-response budget check. */
import { success, type Outcome } from "../result.js";
import { codePointCount, compileSearchQueries, earliestMatchOffsetChars, prefixFit } from "../text-match.js";
import { eventDocument, eventTimestampMs, filteredItems, matchesFilter, visibleItem, MAX_FOLD_TOOL_NAMES, MAX_FOLD_TOOL_NAME_CHARS, type HistoryEvent, type HistoryFilter, type HistoryFoldedRow, type HistoryPageItem, type HistoryProjection, type HistoryRole } from "./history.js";

type Candidate = { event: HistoryEvent; session?: string; matchOffset?: number; preview?: HistoryPageItem; before?: HistoryFoldedRow; neighbors?: { events: HistoryEvent[]; index: number } };
type PreparedSelection = { candidates: Candidate[]; tail?: HistoryFoldedRow; discarded?: boolean; forward?: boolean };
type TimelineSelection = HistoryFilter & { limit?: number };
export type HistorySelection = TimelineSelection & { query?: string[]; context?: number };

/** One whole page payload, before it becomes an outcome. */
export type HistoryPage = { notice?: string; items: HistoryPageItem[]; folded_after?: HistoryFoldedRow; has_older: boolean; has_newer: boolean };
/** A caller's budget rejected even the shortest page; tool limits and refusal copy belong to the caller. */
export type HistoryPageResult = Outcome<HistoryPage> | { ok: false; pageTooLarge: true };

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
const visible = (event: HistoryEvent) => (event.role !== "user" && event.role !== "assistant") || eventDocument(event) !== "";

function* queryHits(projection: HistoryProjection, params: HistorySelection, patterns: readonly RegExp[], session?: string): Generator<Candidate> {
	const { context } = params;
	const events = filteredItems(projection, context ? {} : params).filter(visible);
	for (const [index, event] of events.entries()) {
		if (context && !matchesFilter(event, params)) continue;
		const matchOffset = earliestMatchOffsetChars(eventDocument(event), patterns);
		if (matchOffset >= 0) yield { event, session, matchOffset, neighbors: context ? { events, index } : undefined };
	}
}

function prepareSelection(projection: HistoryProjection, params: TimelineSelection): PreparedSelection {
	const { roles } = params;
	const candidates: Candidate[] = [];
	let run: HistoryEvent[] = [];
	for (const event of filteredItems(projection, params).filter(visible)) {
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
		const item = preview ?? (candidate.preview ??= { ...visibleItem(candidate.event, maxChars, candidate.matchOffset), ...(candidate.session === undefined ? {} : { session: candidate.session }) });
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
	return selectPrepared(prepareSelection(projection, params), params, fits, maxChars);
}

/** Strict single-pass overview summary: default representative, latest per role, and exact time span. */
export type ProjectionSummary = {
	event: HistoryEvent | undefined;
	latestByRole: Partial<Record<HistoryRole, HistoryEvent>>;
	minCreatedAt: number | null;
	maxCreatedAt: number | null;
	hasUntimed: boolean;
};

export function summarizeProjection(projection: HistoryProjection): ProjectionSummary {
	const events = filteredItems(projection, {}).filter(visible);
	let firstUser: HistoryEvent | undefined;
	let lastAssistant: HistoryEvent | undefined;
	const latestByRole: Partial<Record<HistoryRole, HistoryEvent>> = {};
	let minCreatedAt = Infinity;
	let maxCreatedAt = -Infinity;
	let hasUntimed = false;
	for (const event of events) {
		if (firstUser === undefined && event.role === "user") firstUser = event;
		if (event.role === "assistant") lastAssistant = event;
		latestByRole[event.role] = event;
		const at = eventTimestampMs(event);
		if (Number.isNaN(at)) hasUntimed = true;
		else {
			if (at < minCreatedAt) minCreatedAt = at;
			if (at > maxCreatedAt) maxCreatedAt = at;
		}
	}
	return {
		event: firstUser ?? lastAssistant ?? events.at(-1),
		latestByRole,
		minCreatedAt: Number.isFinite(minCreatedAt) ? minCreatedAt : null,
		maxCreatedAt: Number.isFinite(maxCreatedAt) ? maxCreatedAt : null,
		hasUntimed,
	};
}

/** One topic per session, after role/time filtering; empty dialogue envelopes are not visible. */
export function sessionRepresentative(projection: HistoryProjection, scoped: HistorySelection): HistoryEvent | undefined {
	const events = filteredItems(projection, scoped).filter(visible);
	if (scoped.roles) return events.at(-1);
	return events.find((event) => event.role === "user")
		?? events.filter((event) => event.role === "assistant").at(-1)
		?? events.at(-1);
}

const earliestIfUntimed = (at: number) => Number.isNaN(at) ? -Infinity : at;
const compareCorpus = (a: Candidate, b: Candidate) => earliestIfUntimed(eventTimestampMs(a.event)) - earliestIfUntimed(eventTimestampMs(b.event)) || (a.session ?? "").localeCompare(b.session ?? "") || a.event.seq - b.event.seq;

/** Fill the remaining budget nearest first. Shared session/seq keys merge overlapping windows. */
function addContext(page: HistoryPage, hits: Candidate[], radius: number, fits: (page: HistoryPage) => boolean, maxChars: number): void {
	const key = (session: string | undefined, seq: number) => `${session ?? ""}\0${seq}`;
	const seen = new Set(page.items.map(item => key(item.session, item.seq)));
	const compare = (a: HistoryPageItem, b: HistoryPageItem) => earliestIfUntimed(Date.parse(a.created_at ?? "")) - earliestIfUntimed(Date.parse(b.created_at ?? "")) || (a.session ?? "").localeCompare(b.session ?? "") || a.seq - b.seq;
	for (let distance = 1; distance <= radius; distance++) {
		let found = false;
		for (const { neighbors, session } of hits) {
			if (!neighbors) continue;
			for (const index of [neighbors.index - distance, neighbors.index + distance]) {
				const event = neighbors.events[index];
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
	private discarded = false;
	constructor(private readonly scoped: HistorySelection) {
		this.limit = Math.min(500, Math.max(1, scoped.limit ?? 20));
		this.compiledQuery = scoped.query?.length ? compileSearchQueries(scoped.query) : [];
	}

	private admit(candidate: Candidate): void {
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

	/** Admit a session's overview representative (pre-selected or picked from a projection). */
	addRepresentative(session: string, source: HistoryEvent | HistoryProjection | undefined): boolean {
		const event = source && "windows" in source ? sessionRepresentative(source, this.scoped) : source;
		if (!event) return false;
		this.admit({ session: session || undefined, event });
		return true;
	}

	/** Admit every query match from one session; an empty query matches nothing. */
	addMatches(session: string, projection: HistoryProjection): void {
		if (this.compiledQuery.length === 0) return;
		for (const hit of queryHits(projection, this.scoped, this.compiledQuery, session || undefined)) this.admit(hit);
	}

	page(fits: (page: HistoryPage) => boolean, maxChars: number, unvisited = false): HistoryPageResult {
		const result = selectPrepared({ candidates: this.candidates, discarded: this.discarded || unvisited, forward: !!this.scoped.after }, this.scoped, fits, maxChars);
		if (result.ok && this.compiledQuery.length > 0 && this.scoped.context) {
			const count = result.data.items.length;
			const hits = this.scoped.after ? this.candidates.slice(0, count) : this.candidates.slice(this.candidates.length - count);
			addContext(result.data, hits, this.scoped.context, fits, maxChars);
		}
		return result;
	}
}

function selectPrepared(prepared: PreparedSelection, scoped: TimelineSelection, fits: (page: HistoryPage) => boolean, maxChars: number): HistoryPageResult {
	const { candidates } = prepared;
	// Keep a contiguous interval from the requested end, always presented oldest first.
	const newest = scoped.after === undefined && (scoped.before !== undefined || scoped.since === undefined);
	const start = (count: number) => newest ? candidates.length - count : 0;
	const pageFor = (count: number, preview?: HistoryPageItem) => pageData(prepared, start(count), start(count) + count, maxChars, preview);
	let count = Math.min(Math.max(1, scoped.limit ?? 20), candidates.length);
	if (count > 0 && !fits(pageFor(count))) {
		let low = 0, high = count - 1;
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			if (fits(pageFor(mid))) low = mid;
			else high = mid - 1;
		}
		count = Math.max(1, low);
		if (low === 0) {
			const candidate = candidates[start(1)]!;
			candidate.preview = truncateHistoryItem(candidate.preview!, preview => fits(pageFor(1, preview)));
		}
	}
	const page = pageFor(count);
	return fits(page) ? success(page) : { ok: false, pageTooLarge: true };
}
