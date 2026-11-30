/** Host-neutral history operations: bounded plain-text output. */
import { Type, type Static } from "typebox";
import { HISTORY_PREVIEW_CHARS, HISTORY_READ_WINDOW_CHARS, MAX_READ_WINDOW_CHARS, TOOL_OUTPUT_LIMIT } from "./output.js";
import { failure, success, type Outcome } from "../result.js";
import { fitsText, readTextWindow, renderOutcome, renderTextWindow, TextWindowRequestSchema, type TextWindow, type Operation } from "./result.js";
import { historyRoles, parseIsoTimestamp, searchQuery } from "./schema.js";
import { localIso } from "../notes/frontmatter.js";
import { InvalidQueryError, searchQueries } from "../text-match.js";
import { CorpusCollector, selectPage, type HistoryPage, type HistoryPageResult, type HistorySelection } from "../history/query.js";
import { currentHistory, loadHistoryRepresentative, loadHistorySession, loadHistorySummary, matchesSession, parseSessionSelector, resolveSession, resolveSummaryForSelection, sessionIdentity, type HistoryContext, type HistorySession, type SessionSelector } from "../history/corpus.js";
import { allItems, eventDocument, nestedCallSummary, toolSummary, type HistoryRole, type NestedCallSummary, type ToolSummary, type HistoryEvent, type HistoryFoldedRow, type HistoryPageItem, type HistoryProjection } from "../history/history.js";

const WILDCARD_CONCURRENCY = 12;

async function loadOverviewSession(
	session: HistorySession,
	scoped: HistorySelection,
): Promise<{ projection?: HistoryProjection; event?: HistoryEvent; notice?: string } | undefined> {
	if (session.loadSummary) {
		const summary = await loadHistorySummary(session);
		if (!summary.ok) return undefined;
		const resolved = resolveSummaryForSelection(summary.data, scoped);
		if (resolved.kind === "empty") return undefined;
		if (resolved.kind === "hit") return { event: resolved.event, notice: resolved.notice };
		if (summary.data.loaded) return summary.data.loaded;
	} else if (!scoped.roles && !scoped.after && !scoped.before && session.loadRepresentative) {
		const rep = await loadHistoryRepresentative(session);
		return rep.ok ? rep.data : undefined;
	}
	const loaded = await loadHistorySession(session);
	return loaded.ok ? loaded.data : undefined;
}

/** One read: identity, tool summary and a flat document slice. */
type HistoryReadData = ToolSummary & TextWindow & {
	session?: string; notice?: string; seq: number; role: HistoryRole;
	created_at: string | null; nested_calls?: NestedCallSummary;
};

/* ------------------------------------------------------------------ rendering */

function header(item: { session?: string; seq: number; role: string; created_at?: string | null }): string {
	const atMs = item.created_at ? Date.parse(item.created_at) : NaN;
	const at = Number.isFinite(atMs) ? localIso(atMs) : undefined;
	return [item.session === undefined ? undefined : `session ${item.session}`, `seq ${item.seq}`, item.role, ...(at === undefined ? [] : [at])].filter(Boolean).join(" | ");
}

function toolHeader(item: { role: string; tool?: string; tool_status?: string; output_truncated?: true; full_output_path?: string; nested_calls?: { call_count: number; complete: boolean } }): string | undefined {
	if (item.role !== "tool") return undefined;
	const parts = [...(item.tool ? [`tool ${item.tool}`] : []), `status ${item.tool_status}`];
	if (item.output_truncated) parts.push(`output truncated${item.full_output_path ? `, full text at ${item.full_output_path}` : ""}`);
	if (item.nested_calls) {
		parts.push(`nested calls ${item.nested_calls.call_count} recorded, ${item.nested_calls.complete ? "complete" : "incomplete"}`);
	}
	return parts.join(" | ");
}

function renderPageItem(item: HistoryPageItem): string {
	const tool = toolHeader(item);
	const offset = (item.offset_chars ?? 0) > 0 ? ` | offset_chars ${item.offset_chars}` : "";
	// The session banner already names the session above its rows; per-row identity stays local.
	const lines = [header({ seq: item.seq, role: item.role, created_at: item.created_at }) + offset + (item.context ? " | search context" : ""), ...(tool ? [tool] : [])];
	lines.push(item.truncated ? (item.content ? `${item.content} [truncated]` : "[truncated]") : item.content);
	return lines.join("\n");
}

function renderFoldedRow(row: HistoryFoldedRow, session?: string): string {
	const tools = Object.entries(row.tools).map(([name, count]) => `${name} ${count}`).join(", ");
	const expand = JSON.stringify({ session, after: row.first_seq - 1, before: row.last_seq + 1, roles: ["tool", "context"] });
	return `seqs ${row.first_seq}-${row.last_seq} | folded ${row.count} events${tools ? ` | ${tools}` : ""}\n\t→ expand: ${expand}`;
}

const sessionBanner = (session?: string) => session === undefined ? "" : `=== session ${session} ===\n`;
const EMPTY_PAGE = "No events match these filters.";

type TimelinePage = HistoryPage & { paging: Omit<Static<typeof historyListParameters>, "after" | "before"> };

function renderTimelinePage(page: TimelinePage): string {
	const { session } = page.paging;
	const body = [...page.items.flatMap((item) => [...(item.folded_before ? [renderFoldedRow(item.folded_before, session)] : []), renderPageItem(item)]), ...(page.folded_after ? [renderFoldedRow(page.folded_after, session)] : [])].join("\n\n");
	const cursors = [
		page.has_older ? `→ older: ${JSON.stringify({ ...page.paging, before: page.items[0]!.seq })}` : "",
		page.has_newer ? `→ newer: ${JSON.stringify({ ...page.paging, after: page.items.at(-1)!.seq })}` : "",
	].filter(Boolean);
	return (page.notice ?? "") + sessionBanner(session) + (body || EMPTY_PAGE) + (cursors.length ? `\n\n${cursors.join(" | ")}` : "");
}

type SearchPage = HistoryPage & { session?: string };

function renderCollectionPage(page: SearchPage, narrow: string): string {
	const sessions = new Map(page.items.filter(item => !item.context).map(item => [item.session, [] as HistoryPageItem[]]));
	for (const item of page.items) sessions.get(item.session)!.push(item);
	const body = [...sessions].map(([session, items]) => sessionBanner(session) + items.sort((a, b) => a.seq - b.seq).map(renderPageItem).join("\n\n")).join("\n\n");
	const directions = [page.has_older && "older", page.has_newer && "newer"].filter(Boolean).join("|");
	return (page.notice ?? "") + (body || sessionBanner(page.session) + EMPTY_PAGE) + (directions ? `\n\n→ more ${directions} results: ${narrow}` : "");
}

const renderOverviewPage = (page: SearchPage) => renderCollectionPage(page, "narrow with since/until, roles or the session pattern");
const renderSearchPage = (page: SearchPage) => renderCollectionPage(page, "narrow with since/until, query, roles or the session pattern");

function renderRead(data: HistoryReadData): string {
	const tool = toolHeader(data);
	const neighborhood = `→ history_list: ${JSON.stringify({ session: data.session, after: Math.max(0, data.seq - 10), before: data.seq + 10 })}`;
	return (data.notice ?? "") + [header(data), ...(tool ? [tool] : []), neighborhood, "", data.total_chars === 0 ? "No visible text recorded for this event." : renderTextWindow(data)].join("\n");
}

/* ------------------------------------------------------------------ shared bounding */

/** Pure host decoration, measured during selection and applied unchanged by the caller at delivery. */
export type HistoryTextWrapper = (text: string) => string;
const plainText: HistoryTextWrapper = (text) => text;

/** Translate query budget facts into this tool's bounded refusal; successful pages are unchanged. */
function pageOutcome(result: HistoryPageResult, narrow: string): Outcome<HistoryPage> {
	if (!("pageTooLarge" in result)) return result;
	return failure("page_too_large", `These events exceed the ${TOOL_OUTPUT_LIMIT} limit; ${narrow}, or use history_read for one event.`);
}

async function loadNamedSession(context: HistoryContext, selector: SessionSelector) {
	if (!("corpus" in context)) return failure("unknown_session", "Other sessions are unavailable here.");
	const target = await resolveSession(context.corpus, selector);
	if (!target.ok) return target;
	const loaded = await loadHistorySession(target.data);
	return loaded.ok ? success({ ...loaded.data, session: sessionIdentity(target.data) }) : loaded;
}

async function loadTimeline(context: HistoryContext, session: string | undefined, tool: string): Promise<Outcome<{ projection: HistoryProjection; notice?: string; session?: string }>> {
	if (session === undefined) return success({ projection: await currentHistory(context) });
	const selector = parseSessionSelector(session);
	if (!selector.ok) return selector;
	if (selector.data.wildcard) return failure("invalid_session", `${tool} needs one session ID or prefix. Use history_list or history_search for wildcards.`);
	return loadNamedSession(context, selector.data);
}

/* ------------------------------------------------------------------ history_list */

const sessionParameter = (description: string) => Type.Optional(Type.String({ minLength: 1, description }));
const limitParameter = (description: string) => Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description }));
const previewParameter = Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_READ_WINDOW_CHARS, description: "Maximum characters per preview (default 2500)." }));
const seqBound = (description: string) => Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description }));
const timeBound = (description: string) => Type.Optional(Type.String({ description: `${description} ISO 8601 (local time if no offset).` }));

function parseTimeBounds(params: { since?: string; until?: string }): Outcome<{ since?: number; until?: number }> {
	const since = params.since === undefined ? undefined : parseIsoTimestamp(params.since);
	const until = params.until === undefined ? undefined : parseIsoTimestamp(params.until);
	if (params.since !== undefined && since === undefined) return failure("invalid_bounds", `since must be an ISO 8601 time; got ${JSON.stringify(params.since)}.`);
	if (params.until !== undefined && until === undefined) return failure("invalid_bounds", `until must be an ISO 8601 time; got ${JSON.stringify(params.until)}.`);
	return success({ since, until });
}

export const historyListParameters = Type.Object({
	session: sessionParameter("One session ID or prefix (optionally harness-qualified, e.g. pi:abc), or a wildcard pattern (e.g. * or pi:*) to list one representative event per session. Omit for the current session."),
	roles: historyRoles(true),
	after: seqBound("Exclusive seq; page forward. Use 0 to start at the beginning. Single-session only."),
	before: seqBound("Exclusive seq; without after, take the newest eligible events. Single-session only."),
	since: timeBound("Exclusive start time; take oldest matching events or sessions first."),
	until: timeBound("Exclusive end time; without since, take newest matching events or sessions first."),
	limit: limitParameter("Events or sessions per page (default 20); folded runs don't count."),
	max_chars_per_item: previewParameter,
}, { additionalProperties: false });

export const historyList: Operation<typeof historyListParameters, TimelinePage | SearchPage, [HistoryContext, HistoryTextWrapper?]> = {
	name: "history_list",
	label: "Browse history",
	description: "Browse one session's timeline, oldest to newest; or use a wildcard pattern (e.g. * or pi:*) to list one representative event per session. Follow older/newer to page, expand to see folded events, or use history_read to read one event.",
	parameters: historyListParameters,
	async execute(params, context, wrapText = plainText) {
		const { after, before, roles, limit, max_chars_per_item } = params;
		const bounds = parseTimeBounds(params);
		if (!bounds.ok) return bounds;
		const { since, until } = bounds.data;
		const selector = params.session === undefined ? undefined : parseSessionSelector(params.session);
		if (selector && !selector.ok) return selector;
		if (selector?.ok && selector.data.wildcard) {
			if (after !== undefined || before !== undefined) {
				return failure("invalid_bounds", "after and before are seq numbers for a single session; use since and until with wildcard sessions.");
			}
			const wild = selector.data;
			if (!("corpus" in context)) return failure("unknown_session", "Other sessions are unavailable here.");
			const scoped: HistorySelection = {
				after: since === undefined ? undefined : { at: since },
				before: until === undefined ? undefined : { at: until },
				roles,
				limit,
			};
			const sessions = (await context.corpus.sessions(wild.harness)).filter((s) => matchesSession(s, wild));
			sessions.sort((a, b) => (since !== undefined ? a.modifiedAt - b.modifiedAt : b.modifiedAt - a.modifiedAt) || sessionIdentity(a).localeCompare(sessionIdentity(b)));
			const targetCount = Math.min(500, Math.max(1, limit ?? 20));
			const collector = new CorpusCollector(scoped);
			const notices: string[] = [];
			let qualifying = 0, offset = 0;
			while (offset < sessions.length && qualifying < targetCount) {
				const batchSize = Math.min(WILDCARD_CONCURRENCY, targetCount - qualifying, sessions.length - offset);
				const batch = sessions.slice(offset, offset + batchSize);
				const loadedBatch = await Promise.all(batch.map((s) => loadOverviewSession(s, scoped)));
				for (let i = 0; i < batch.length; i++) {
					const s = batch[i]!;
					const item = loadedBatch[i];
					if (!item) continue;
					const added = item.projection !== undefined
						? collector.add(sessionIdentity(s), item.projection)
						: collector.addRepresentative(sessionIdentity(s), item.event);
					if (!added) continue;
					qualifying++;
					if (item.notice) notices.push(`session ${sessionIdentity(s)}: ${item.notice}`);
				}
				offset += batch.length;
			}
			const unvisited = offset < sessions.length;
			const decorateOverview = (page: HistoryPage): SearchPage => ({ ...page, ...(notices.length ? { notice: notices.join("") } : {}) });
			const overview = pageOutcome(collector.page((page) => fitsText(wrapText(renderOverviewPage(decorateOverview(page)))), max_chars_per_item ?? HISTORY_PREVIEW_CHARS, unvisited), "narrow with since/until, roles or the session pattern");
			return overview.ok ? success(decorateOverview(overview.data)) : overview;
		}
		const loaded = await loadTimeline(context, params.session, "history_list");
		if (!loaded.ok) return loaded;
		const { projection, session, notice } = loaded.data;
		const paging = { session, roles, since: params.since, until: params.until, limit, max_chars_per_item };
		const decorate = (page: HistoryPage): TimelinePage => ({ ...page, paging, ...(notice === undefined ? {} : { notice }) });
		const result = pageOutcome(selectPage(projection, {
			roles, limit,
			after: after === undefined ? undefined : { seq: after },
			before: before === undefined ? undefined : { seq: before },
			since, until,
		}, page => fitsText(wrapText(renderTimelinePage(decorate(page)))), max_chars_per_item ?? HISTORY_PREVIEW_CHARS), "narrow with after/before, since/until or specify roles");
		return result.ok ? success(decorate(result.data)) : result;
	},
	render: (result) => renderOutcome(result, (page) => "paging" in page ? renderTimelinePage(page) : renderOverviewPage(page)),
};

/* ------------------------------------------------------------------ history_search */

export const historySearchParameters = Type.Object({
	session: sessionParameter("Session ID, prefix, or wildcard pattern (e.g. * or pi:*). Omit for the current session."),
	query: searchQuery("Case-insensitive literal text, or a list (any match)."),
	since: timeBound("Exclusive start time; take oldest matches first."),
	until: timeBound("Exclusive end time; without since, take newest matches first."),
	roles: historyRoles(),
	context: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Visible neighboring events on each side of a hit." })),
	limit: limitParameter("Hits per page (default 20); search context doesn't count."),
	max_chars_per_item: previewParameter,
}, { additionalProperties: false });

function searchSelection(params: Static<typeof historySearchParameters>): Outcome<HistorySelection> {
	const bounds = parseTimeBounds(params);
	if (!bounds.ok) return bounds;
	const { since, until } = bounds.data;
	try {
		const query = searchQueries(params.query);
		if (!query.length) return failure("invalid_query", "query must not be empty; use history_list to browse a timeline or list sessions.");
		return success({ after: since === undefined ? undefined : { at: since }, before: until === undefined ? undefined : { at: until }, query, roles: params.roles, context: params.context, limit: params.limit });
	} catch (error) {
		if (error instanceof InvalidQueryError) return failure("invalid_query", error.message);
		throw error;
	}
}

export const historySearch: Operation<typeof historySearchParameters, SearchPage, [HistoryContext, HistoryTextWrapper?]> = {
	name: "history_search",
	label: "Search history",
	description: "Find passages by literal text in one or more sessions, including tool arguments and output. Use the returned session, seq and offset with history_read.",
	parameters: historySearchParameters,
	async execute(params, context, wrapText = plainText) {
		const selection = searchSelection(params);
		if (!selection.ok) return selection;
		const scoped = selection.data;
		const { after, before, query } = scoped;
		const collector = new CorpusCollector(scoped);
		const notices: string[] = [];
		let session: string | undefined;
		if (params.session === undefined) collector.add("", await currentHistory(context));
		else {
			const selector = parseSessionSelector(params.session);
			if (!selector.ok) return selector;
			const corpus = "corpus" in context ? context.corpus : undefined;
			if (!selector.data.wildcard) {
				const loaded = await loadNamedSession(context, selector.data);
				if (!loaded.ok) return loaded;
				session = loaded.data.session;
				collector.add(session, loaded.data.projection);
				if (loaded.data.notice) notices.push(loaded.data.notice);
			} else {
				if (!corpus) return failure("unknown_session", "Other sessions are unavailable here.");
				const sessions = (await corpus.sessions(selector.data.harness)).filter((session) => matchesSession(session, selector.data));
				const hasTimeBounds = after !== undefined || before !== undefined;
				const noticesByIndex = new Array<string | undefined>(sessions.length);
				let next = 0;
				const workers = Math.min(WILDCARD_CONCURRENCY, sessions.length);
				await Promise.all(Array.from({ length: workers }, async () => {
					while (next < sessions.length) {
						const index = next++;
						const session = sessions[index]!;
						if (hasTimeBounds && session.peekSummary) {
							const summary = await session.peekSummary();
							if (summary && resolveSummaryForSelection(summary, scoped).kind === "empty") continue;
						}
						const result = await loadHistorySession(session, query);
						if (!result.ok || !result.data) continue;
						collector.add(sessionIdentity(session), result.data.projection);
						if (result.data.notice) noticesByIndex[index] = `session ${sessionIdentity(session)}: ${result.data.notice}`;
					}
				}));
				for (const entry of noticesByIndex) if (entry) notices.push(entry);
			}
		}
		const decorate = (page: HistoryPage): SearchPage => ({ ...page, ...(session === undefined ? {} : { session }), ...(notices.length ? { notice: notices.join("") } : {}) });
		const result = pageOutcome(collector.page(page => fitsText(wrapText(renderSearchPage(decorate(page)))), params.max_chars_per_item ?? HISTORY_PREVIEW_CHARS), "narrow with since/until, query, roles or the session pattern");
		return result.ok ? success(decorate(result.data)) : result;
	},
	render: (result) => renderOutcome(result, renderSearchPage),
};

/* ------------------------------------------------------------------ history_read */

export const historyReadParameters = Type.Object({ session: sessionParameter("Session ID or prefix. Omit for the current session."), seq: Type.Integer({ minimum: 1, description: "Event seq from history_list or history_search; include its session if shown." }), ...TextWindowRequestSchema }, { additionalProperties: false });

export const historyRead: Operation<typeof historyReadParameters, HistoryReadData, [HistoryContext, HistoryTextWrapper?]> = {
	name: "history_read",
	label: "Read history event",
	description: "Read one event, including recorded tool arguments, output and nested calls. For long events, follow the continuation offset_chars.",
	parameters: historyReadParameters,
	async execute(params, context, wrapText = plainText) {
		const loaded = await loadTimeline(context, params.session, "history_read");
		if (!loaded.ok) return loaded;
		const { projection, ...identity } = loaded.data;
		// Address checks run in one order: past the end of the file, off this branch, then
		// resolved through any tool-result pairing to its call event.
		if (params.seq > projection.highestSeq) {
			return failure("unknown_seq", `There is no seq ${params.seq}; this session runs from seq 1 to ${projection.highestSeq}.`);
		}
		if (!projection.branchSeqs.has(params.seq)) {
			if (identity.notice) return failure("unconfirmed_seq", `Seq ${params.seq} is outside the confirmed selected history; it may be on another branch or beyond an unresolved ancestry gap.`);
			return failure("not_on_branch", `Seq ${params.seq} is on another branch of this session; it can't be read from here.`);
		}
		const targetSeq = projection.pairedResults.get(params.seq) ?? params.seq;
		const item = allItems(projection).find((event) => event.seq === targetSeq);
		if (item === undefined) {
			return failure("unknown_seq", `Seq ${params.seq} holds nothing to read.`);
		}
		const document = eventDocument(item);
		const totalChars = Array.from(document).length;
		if (typeof params.offset_chars === "number" && params.offset_chars > totalChars) {
			return failure("invalid_offset", `This event ends at char ${totalChars}; offset_chars ${params.offset_chars} is past the last word.`);
		}
		return readTextWindow(
			document,
			params.offset_chars,
			params.max_chars ?? HISTORY_READ_WINDOW_CHARS,
			(window) => ({
				...identity,
				seq: item.seq,
				role: item.role,
				created_at: item.createdAt ?? null,
				...toolSummary(item),
				...nestedCallSummary(item),
				...window,
			}),
			(result) => wrapText(renderOutcome(result, renderRead)),
		);
	},
	render: (result) => renderOutcome(result, renderRead),
};
