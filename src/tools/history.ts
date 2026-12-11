/** Host-neutral history operations: schemas, parameter normalization, corpus orchestration, and <= 32 KiB plain-text rendering. */
import { Type, type Static } from "typebox";
import { localIso } from "../notes/frontmatter.js";
import { failure, success, type Outcome } from "../result.js";
import { InvalidQueryError, searchQueries, type SearchMatchMode } from "../text-match.js";
import {
	contextCwd,
	currentHistory,
	loadCachedHistorySession,
	loadHistoryOverview,
	loadHistorySession,
	matchesSession,
	parseSessionSelector,
	readHistorySessionEvent,
	resolveSession,
	sessionDisjointFromBounds,
	sessionIdentity,
	type HistoryContext,
	type SessionSelector,
} from "../history/corpus.js";
import { matchesCwd, parseCwdFilter, type CwdFilter } from "../history/cwd.js";
import {
	allItems,
	eventDocument,
	nestedCallSummary,
	stringEnum,
	toolSummary,
	type HistoryEvent,
	type HistoryFoldedRow,
	type HistoryPageItem,
	type HistoryProjection,
	type HistoryRole,
	type NestedCallSummary,
	type ToolSummary,
} from "../history/history.js";
import {
	CorpusCollector,
	passesSessionCursor,
	selectDirectoryPage,
	selectPage,
	type BoundedPageResult,
	type HistoryPage,
	type HistorySelection,
	type SearchCursor,
	type SelectedDirectoryPage,
	type SessionCursor,
	type SessionDirectoryCandidate,
	type SessionDirectoryItem,
} from "../history/query.js";
import { HISTORY_PREVIEW_CHARS, HISTORY_READ_WINDOW_CHARS, MAX_READ_WINDOW_CHARS, TOOL_OUTPUT_LIMIT } from "./output.js";
import { fitsText, readTextWindow, renderOutcome, renderTextWindow, TextWindowRequestSchema, type Operation, type TextWindow } from "./result.js";
import { historyRoles, parseIsoTimestamp, searchQuery } from "./schema.js";

const WILDCARD_CONCURRENCY = 12;
export const DEFAULT_WILDCARD_MATCHES_PER_SESSION = 5;

export type { SessionDirectoryItem } from "../history/query.js";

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
const EMPTY_SESSIONS = "No sessions match these filters.";

function pageNotices(page: HistoryPage, noticesBySession: ReadonlyMap<string, string>): string | undefined {
	if (noticesBySession.size === 0 || page.items.length === 0) return undefined;
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const item of page.items) {
		if (item.context || !item.session || seen.has(item.session)) continue;
		seen.add(item.session);
		const notice = noticesBySession.get(item.session);
		if (notice) lines.push(notice);
	}
	return lines.length ? lines.join("") : undefined;
}

function compactParams<T extends Record<string, unknown>>(params: T): Partial<T> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined) out[key] = value;
	}
	return out as Partial<T>;
}

export type TimelinePage = HistoryPage & { paging: Omit<Static<typeof historyListParameters>, "after" | "before"> };

function renderTimelinePage(page: TimelinePage): string {
	const { session } = page.paging;
	const body = [...page.items.flatMap((item) => [...(item.folded_before ? [renderFoldedRow(item.folded_before, session)] : []), renderPageItem(item)]), ...(page.folded_after ? [renderFoldedRow(page.folded_after, session)] : [])].join("\n\n");
	const cursors = [
		page.has_older ? `→ older: ${JSON.stringify({ ...page.paging, before: page.items[0]!.seq })}` : "",
		page.has_newer ? `→ newer: ${JSON.stringify({ ...page.paging, after: page.items.at(-1)!.seq })}` : "",
	].filter(Boolean);
	return (page.notice ?? "") + sessionBanner(session) + (body || EMPTY_PAGE) + (cursors.length ? `\n\n${cursors.join(" | ")}` : "");
}

function formatSearchCursor(cursor: SearchCursor): string {
	const stamp = Number.isFinite(cursor.atMs) ? localIso(cursor.atMs) : "untimed";
	const session = cursor.session || "-";
	return `${stamp} ${session} ${cursor.seq}`;
}

function parseSearchCursorParam(raw: string | undefined): Outcome<SearchCursor | undefined> {
	if (raw === undefined) return success(undefined);
	const parts = raw.trim().split(/\s+/);
	if (parts.length !== 3) return failure("invalid_cursor", "`cursor` must be `<timestamp|untimed> <session|-> <seq>`.");
	const [stamp, rawSession, rawSeq] = parts as [string, string, string];
	let atMs: number;
	if (stamp === "untimed") atMs = -Infinity;
	else {
		const parsed = parseIsoTimestamp(stamp);
		if (parsed === undefined) return failure("invalid_cursor", "`cursor` starts with an invalid ISO 8601 timestamp.");
		atMs = parsed;
	}
	let session = "";
	if (rawSession !== "-") {
		const sel = parseSessionSelector(rawSession);
		if (!sel.ok || sel.data.wildcard || !sel.data.harness) {
			return failure("invalid_cursor", "`cursor` must carry `-` or a canonical `<harness>:<id>` session.");
		}
		session = rawSession;
	}
	if (!/^\d+$/.test(rawSeq)) return failure("invalid_cursor", "`cursor` ends with an invalid event seq.");
	const seq = Number(rawSeq);
	if (!Number.isSafeInteger(seq) || seq < 1) return failure("invalid_cursor", "`cursor` ends with an invalid event seq.");
	return success({ atMs, session, seq });
}

export type SearchPage = HistoryPage & {
	session?: string;
	paging?: Omit<Static<typeof historySearchParameters>, "cursor">;
};

function renderSearchPage(page: SearchPage): string {
	const sessions = new Map(page.items.filter(item => !item.context).map(item => [item.session, [] as HistoryPageItem[]]));
	for (const item of page.items) sessions.get(item.session)!.push(item);
	const body = [...sessions].map(([session, items]) => {
		const cwd = session ? page.cwd_by_session?.[session] : undefined;
		const cwdLine = session && cwd ? `cwd ${cwd}\n` : "";
		const more = session ? page.more_by_session?.[session] : undefined;
		const moreLine = session && more
			? `\n(+${more} more ${more === 1 ? "match" : "matches"} in this session; pass session: ${JSON.stringify(session)} to search all)`
			: "";
		return sessionBanner(session) + cwdLine + items.sort((a, b) => a.seq - b.seq).map(renderPageItem).join("\n\n") + moreLine;
	}).join("\n\n");
	const base = page.paging ? compactParams(page.paging) : {};
	const cursors: string[] = [];
	if (page.has_older) {
		cursors.push(page.older_cursor
			? `→ older: ${JSON.stringify({ ...base, cursor: formatSearchCursor(page.older_cursor) })}`
			: "→ more older results: narrow with since/until, query, roles or the session pattern");
	}
	if (page.has_newer) {
		cursors.push(page.newer_cursor
			? `→ newer: ${JSON.stringify({ ...base, cursor: formatSearchCursor(page.newer_cursor) })}`
			: "→ more newer results: narrow with since/until, query, roles or the session pattern");
	}
	return (page.notice ?? "") + (body || sessionBanner(page.session) + EMPTY_PAGE) + (cursors.length ? `\n\n${cursors.join(" | ")}` : "");
}

export type SessionDirectoryPage = SelectedDirectoryPage & {
	notice?: string;
	single_session?: string;
	paging: Omit<Static<typeof historySessionsParameters>, "cursor">;
};

function formatSessionCursor(item: SessionDirectoryItem): string {
	const stamp = localIso(item.modified_at);
	return `${stamp} ${item.session}`;
}

function parseSessionCursorParam(raw: string | undefined): Outcome<SessionCursor | undefined> {
	if (raw === undefined) return success(undefined);
	const trimmed = raw.trim();
	const space = trimmed.indexOf(" ");
	if (space <= 0 || space === trimmed.length - 1) return failure("invalid_cursor", "`cursor` must be `<timestamp|untimed> <harness>:<id>`.");
	const stamp = trimmed.slice(0, space);
	const session = trimmed.slice(space + 1).trim();
	let atMs: number;
	if (stamp === "untimed") atMs = -Infinity;
	else {
		const parsed = parseIsoTimestamp(stamp);
		if (parsed === undefined) return failure("invalid_cursor", "`cursor` starts with an invalid ISO 8601 timestamp.");
		atMs = parsed;
	}
	const sel = parseSessionSelector(session);
	if (!sel.ok || sel.data.wildcard || !sel.data.harness) {
		return failure("invalid_cursor", "`cursor` must end with a canonical `<harness>:<id>` session.");
	}
	return success({ atMs, session });
}

function renderSessionDirectoryItem(entry: SessionDirectoryItem): string {
	const meta: string[] = [];
	if (entry.cwd) meta.push(`cwd ${entry.cwd}`);
	meta.push(`${entry.visible_count} ${entry.visible_count === 1 ? "event" : "events"}`);
	if (entry.min_created_at && entry.max_created_at) {
		const minMs = Date.parse(entry.min_created_at);
		const maxMs = Date.parse(entry.max_created_at);
		if (Number.isFinite(minMs) && Number.isFinite(maxMs)) {
			const minIso = localIso(minMs);
			const maxIso = localIso(maxMs);
			meta.push(minIso === maxIso ? minIso : `${minIso} .. ${maxIso}`);
		}
	}
	return `${sessionBanner(entry.session)}${meta.join(" | ")}\n${renderPageItem(entry.representative)}`;
}

function renderSessionsPage(page: SessionDirectoryPage): string {
	const body = page.sessions.map(renderSessionDirectoryItem).join("\n\n");
	const base = compactParams(page.paging);
	const cursors: string[] = [];
	const last = page.sessions.at(-1);
	if (page.has_older && last) {
		cursors.push(`→ older: ${JSON.stringify({ ...base, cursor: formatSessionCursor(last) })}`);
	}
	if (page.has_newer && last) {
		cursors.push(`→ newer: ${JSON.stringify({ ...base, cursor: formatSessionCursor(last) })}`);
	}
	const emptyPrefix = page.single_session ? sessionBanner(page.single_session) : "";
	return (page.notice ?? "") + (body || emptyPrefix + EMPTY_SESSIONS) + (cursors.length ? `\n\n${cursors.join(" | ")}` : "");
}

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
function pageOutcome<TPage>(result: BoundedPageResult<TPage>, noun: string, narrow: string): Outcome<TPage> {
	if (!("pageTooLarge" in result)) return result;
	return failure("page_too_large", `These ${noun} exceed the ${TOOL_OUTPUT_LIMIT} limit; ${narrow}, or use history_read for one event.`);
}

async function loadNamedSession(context: HistoryContext, selector: SessionSelector) {
	if (!("corpus" in context)) return failure("unknown_session", "Other sessions are unavailable here.");
	const target = await resolveSession(context.corpus, selector);
	if (!target.ok) return target;
	const loaded = await loadCachedHistorySession(target.data);
	return loaded.ok ? success({ ...loaded.data, session: sessionIdentity(target.data) }) : loaded;
}

async function loadCurrent(context: HistoryContext): Promise<Outcome<HistoryProjection>> {
	const projection = await currentHistory(context);
	return projection !== undefined
		? success(projection)
		: failure("history_unavailable", "Current-session history is unavailable here; pass a session selector (e.g. \"pi:<id>\", \"claude:<id>\", or \"codex:<id>\") or use history_sessions / history_search to query local sessions.");
}

async function loadTimeline(context: HistoryContext, session: string | undefined, tool: string): Promise<Outcome<{ projection: HistoryProjection; notice?: string; session?: string }>> {
	if (session === undefined) {
		const loaded = await loadCurrent(context);
		return loaded.ok ? success({ projection: loaded.data }) : loaded;
	}
	const selector = parseSessionSelector(session);
	if (!selector.ok) return selector;
	if (selector.data.wildcard) return failure("invalid_session", `${tool} needs one session ID or prefix. Use history_sessions to list sessions, or history_search to search across sessions.`);
	return loadNamedSession(context, selector.data);
}

/* ------------------------------------------------------------------ parameter building blocks */

const sessionParameter = (description: string) => Type.Optional(Type.String({ minLength: 1, description }));
const cwdParameter = Type.Optional(Type.String({ minLength: 1, description: "Filter by session working directory (`.` for current cwd, path prefix, or case-insensitive substring)." }));
const limitParameter = (description: string) => Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description }));
const previewParameter = Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_READ_WINDOW_CHARS, description: "Maximum characters per preview." }));
const seqBound = (description: string) => Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description }));
const timeBound = (description: string) => Type.Optional(Type.String({ description: `${description} ISO 8601 (local time if no offset).` }));

function parseTimeBounds(params: { since?: string; until?: string }): Outcome<{ since?: number; until?: number }> {
	const since = params.since === undefined ? undefined : parseIsoTimestamp(params.since);
	const until = params.until === undefined ? undefined : parseIsoTimestamp(params.until);
	if (params.since !== undefined && since === undefined) return failure("invalid_bounds", `since must be an ISO 8601 time; got ${JSON.stringify(params.since)}.`);
	if (params.until !== undefined && until === undefined) return failure("invalid_bounds", `until must be an ISO 8601 time; got ${JSON.stringify(params.until)}.`);
	return success({ since, until });
}

/* ------------------------------------------------------------------ history_sessions */

export const historySessionsParameters = Type.Object({
	session: sessionParameter("Session pattern (e.g. `*`, `pi:*`, `claude:prefix*`) or ID/prefix. Omit for `*`."),
	cwd: cwdParameter,
	roles: historyRoles(),
	since: timeBound("Exclusive event start time; list least recently updated sessions first when `until` is omitted."),
	until: timeBound("Exclusive event end time; otherwise list most recently updated sessions first."),
	limit: limitParameter("Sessions per page."),
	cursor: Type.Optional(Type.String({ minLength: 1, description: "Pagination cursor from an `→ older` or `→ newer` footer." })),
	max_chars_per_item: previewParameter,
}, { additionalProperties: false });

export const historySessions: Operation<typeof historySessionsParameters, SessionDirectoryPage, [HistoryContext, HistoryTextWrapper?]> = {
	name: "history_sessions",
	label: "List sessions",
	description: "List local sessions with working directory, activity span, event count, and one topic preview per session.",
	parameters: historySessionsParameters,
	async execute(params, context, wrapText = plainText) {
		const bounds = parseTimeBounds(params);
		if (!bounds.ok) return bounds;
		const { since, until } = bounds.data;
		const cursorOutcome = parseSessionCursorParam(params.cursor);
		if (!cursorOutcome.ok) return cursorOutcome;
		const cwdOutcome = parseCwdFilter(params.cwd, contextCwd(context));
		if (!cwdOutcome.ok) return cwdOutcome;
		const cwdFilter = cwdOutcome.data;

		if (!("corpus" in context)) return failure("unknown_session", "Other sessions are unavailable here.");
		const selector = parseSessionSelector(params.session ?? "*");
		if (!selector.ok) return selector;

		const scoped: HistorySelection = {
			after: since === undefined ? undefined : { at: since },
			before: until === undefined ? undefined : { at: until },
			roles: params.roles,
			limit: params.limit,
		};
		const forward = since !== undefined && until === undefined;
		const paging: Omit<Static<typeof historySessionsParameters>, "cursor"> = {
			session: params.session,
			cwd: params.cwd,
			roles: params.roles,
			since: params.since,
			until: params.until,
			limit: params.limit,
			max_chars_per_item: params.max_chars_per_item,
		};

		const noticesBySession = new Map<string, string>();
		const candidates: SessionDirectoryCandidate[] = [];
		let singleSession: string | undefined;

		if (!selector.data.wildcard) {
			const target = await resolveSession(context.corpus, selector.data);
			if (!target.ok) return target;
			const id = sessionIdentity(target.data);
			singleSession = id;
			const overview = await loadHistoryOverview(target.data, scoped);
			if (!overview.ok) return overview;
			const data = overview.data;
			if (data.notice) noticesBySession.set(id, data.notice);
			if (data.event && matchesCwd(data.cwd, cwdFilter)) {
				candidates.push({
					session: id,
					cwd: data.cwd,
					visibleCount: data.visibleCount,
					minCreatedAt: data.minCreatedAt,
					maxCreatedAt: data.maxCreatedAt,
					modifiedAt: target.data.modifiedAt,
					event: data.event,
					notice: data.notice,
				});
			}
		} else {
			const wild = selector.data;
			const sessions = (await context.corpus.sessions(wild.harness)).filter((s) =>
				matchesSession(s, wild) && passesSessionCursor(s.modifiedAt, sessionIdentity(s), cursorOutcome.data, forward));
			sessions.sort((a, b) => (forward ? a.modifiedAt - b.modifiedAt : b.modifiedAt - a.modifiedAt) || sessionIdentity(a).localeCompare(sessionIdentity(b)));
			const targetCount = Math.min(500, Math.max(1, params.limit ?? 20));
			let offset = 0;
			while (offset < sessions.length && candidates.length <= targetCount) {
				const batchSize = Math.min(WILDCARD_CONCURRENCY, targetCount + 1 - candidates.length, sessions.length - offset);
				const batch = sessions.slice(offset, offset + batchSize);
				const loaded = await Promise.all(batch.map(async (s): Promise<SessionDirectoryCandidate | undefined> => {
					if (cwdFilter && s.peekMeta) {
						const warm = await s.peekMeta();
						if (warm && !matchesCwd(warm.cwd, cwdFilter)) return undefined;
					}
					const overview = await loadHistoryOverview(s, scoped);
					if (!overview.ok) return undefined;
					const data = overview.data;
					if (!data.event || !matchesCwd(data.cwd, cwdFilter)) return undefined;
					return {
						session: sessionIdentity(s),
						cwd: data.cwd,
						visibleCount: data.visibleCount,
						minCreatedAt: data.minCreatedAt,
						maxCreatedAt: data.maxCreatedAt,
						modifiedAt: s.modifiedAt,
						event: data.event,
						notice: data.notice,
					};
				}));
				for (const item of loaded) {
					if (!item) continue;
					if (item.notice) noticesBySession.set(item.session, `session ${item.session}: ${item.notice}`);
					candidates.push(item);
				}
				offset += batch.length;
			}
		}

		const decorate = (selected: SelectedDirectoryPage): SessionDirectoryPage => {
			const lines: string[] = [];
			for (const entry of selected.sessions) {
				const n = noticesBySession.get(entry.session);
				if (n) lines.push(n);
			}
			const notice = lines.length
				? lines.join("")
				: (selected.sessions.length === 0 && singleSession ? noticesBySession.get(singleSession) : undefined);
			return {
				...selected,
				paging,
				...(singleSession ? { single_session: singleSession } : {}),
				...(notice ? { notice } : {}),
			};
		};

		const selected = pageOutcome(
			selectDirectoryPage(
				candidates,
				{
					limit: params.limit,
					cursor: cursorOutcome.data,
					forward,
					maxChars: params.max_chars_per_item ?? HISTORY_PREVIEW_CHARS,
				},
				(page) => fitsText(wrapText(renderSessionsPage(decorate(page)))),
			),
			"sessions",
			"narrow with since/until, cwd, roles or the session pattern",
		);
		return selected.ok ? success(decorate(selected.data)) : selected;
	},
	render: (result) => renderOutcome(result, renderSessionsPage),
};

/* ------------------------------------------------------------------ history_list */

export const historyListParameters = Type.Object({
	session: sessionParameter("Session ID or prefix (e.g. `pi:<id>`, `claude:<id>`). Omit for current session."),
	roles: historyRoles(true),
	after: seqBound("Exclusive seq; page forward (0 starts at the beginning)."),
	before: seqBound("Exclusive seq; without `after`, takes newest events."),
	since: timeBound("Exclusive start time; oldest first."),
	until: timeBound("Exclusive end time; without `since`, newest first."),
	limit: limitParameter("Events per page."),
	max_chars_per_item: previewParameter,
}, { additionalProperties: false });

export const historyList: Operation<typeof historyListParameters, TimelinePage, [HistoryContext, HistoryTextWrapper?]> = {
	name: "history_list",
	label: "Browse timeline",
	description: "Browse one session's timeline (oldest to newest), folding tool/context runs unless `roles` is set.",
	parameters: historyListParameters,
	async execute(params, context, wrapText = plainText) {
		const { after, before, roles, limit, max_chars_per_item } = params;
		const bounds = parseTimeBounds(params);
		if (!bounds.ok) return bounds;
		const { since, until } = bounds.data;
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
		}, page => fitsText(wrapText(renderTimelinePage(decorate(page)))), max_chars_per_item ?? HISTORY_PREVIEW_CHARS), "events", "narrow with after/before, since/until or specify roles");
		return result.ok ? success(decorate(result.data)) : result;
	},
	render: (result) => renderOutcome(result, renderTimelinePage),
};

/* ------------------------------------------------------------------ history_search */

export const historySearchParameters = Type.Object({
	session: sessionParameter("Session ID, prefix, or wildcard (e.g. `*`, `pi:*`). Omit for current session."),
	cwd: cwdParameter,
	query: searchQuery("Case-insensitive literal text, or a list of terms."),
	match: Type.Optional(stringEnum(["any", "all"] as const, { description: "For a list `query`: `any` (default) matches any term; `all` requires every term in the same event." })),
	max_matches_per_session: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: "Maximum hits per session (defaults to 5 on wildcard searches)." })),
	since: timeBound("Exclusive start time; oldest matches first."),
	until: timeBound("Exclusive end time; without `since`, newest matches first."),
	roles: historyRoles(),
	context: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Neighboring events shown on each side of a hit." })),
	limit: limitParameter("Hits per page."),
	cursor: Type.Optional(Type.String({ minLength: 1, description: "Pagination cursor from an `→ older` or `→ newer` footer." })),
	max_chars_per_item: previewParameter,
}, { additionalProperties: false });

function searchSelection(params: Static<typeof historySearchParameters>, isWildcard: boolean): Outcome<{ selection: HistorySelection; matchMode: SearchMatchMode }> {
	const bounds = parseTimeBounds(params);
	if (!bounds.ok) return bounds;
	const { since, until } = bounds.data;
	const cursor = parseSearchCursorParam(params.cursor);
	if (!cursor.ok) return cursor;
	const matchMode: SearchMatchMode = params.match ?? "any";
	const maxMatchesPerSession = params.max_matches_per_session ?? (isWildcard ? DEFAULT_WILDCARD_MATCHES_PER_SESSION : undefined);
	try {
		const query = searchQueries(params.query);
		return success({
			matchMode,
			selection: {
				after: since === undefined ? undefined : { at: since },
				before: until === undefined ? undefined : { at: until },
				query,
				matchMode,
				roles: params.roles,
				context: params.context,
				limit: params.limit,
				maxMatchesPerSession,
				cursor: cursor.data,
			},
		});
	} catch (error) {
		if (error instanceof InvalidQueryError) return failure("invalid_query", error.message);
		throw error;
	}
}

export const historySearch: Operation<typeof historySearchParameters, SearchPage, [HistoryContext, HistoryTextWrapper?]> = {
	name: "history_search",
	label: "Search history",
	description: "Search passages by literal text in one or more sessions, including tool arguments and output.",
	parameters: historySearchParameters,
	async execute(params, context, wrapText = plainText) {
		const selector = params.session === undefined ? undefined : parseSessionSelector(params.session);
		if (selector && !selector.ok) return selector;
		const isWildcard = !!selector?.data.wildcard;
		const parsed = searchSelection(params, isWildcard);
		if (!parsed.ok) return parsed;
		const { selection: scoped, matchMode } = parsed.data;
		const cwdOutcome = parseCwdFilter(params.cwd, contextCwd(context));
		if (!cwdOutcome.ok) return cwdOutcome;
		const cwdFilter: CwdFilter | undefined = cwdOutcome.data;

		const { after, before, query } = scoped;
		const collector = new CorpusCollector(scoped);
		const sessionNotices = new Map<string, string>();
		let session: string | undefined;
		let singleNotice: string | undefined;

		const paging: Omit<Static<typeof historySearchParameters>, "cursor"> = {
			session: params.session,
			cwd: params.cwd,
			query: params.query,
			match: params.match,
			max_matches_per_session: params.max_matches_per_session,
			since: params.since,
			until: params.until,
			roles: params.roles,
			context: params.context,
			limit: params.limit,
			max_chars_per_item: params.max_chars_per_item,
		};

		if (params.session === undefined) {
			const loaded = await loadCurrent(context);
			if (!loaded.ok) return loaded;
			const currentDir = loaded.data.cwd ?? contextCwd(context);
			if (matchesCwd(currentDir, cwdFilter)) {
				collector.addMatches("", loaded.data);
			}
		} else {
			const sel = selector!.data;
			const corpus = "corpus" in context ? context.corpus : undefined;
			if (!corpus) return failure("unknown_session", "Other sessions are unavailable here.");
			if (!sel.wildcard) {
				const target = await resolveSession(corpus, sel);
				if (!target.ok) return target;
				session = sessionIdentity(target.data);
				paging.session = session;
				let handled = false;
				if (query && query.length > 0 && corpus.search) {
					const done = await corpus.search([target.data], scoped, cwdFilter, (match) => {
						singleNotice = match.notice;
						collector.addSearchHits(session!, match.hits, match.cwd);
					});
					handled = done.has(target.data);
				}
				if (!handled) {
					const loaded = await loadHistorySession(target.data);
					if (!loaded.ok) return loaded;
					singleNotice = loaded.data.notice;
					if (matchesCwd(loaded.data.projection.cwd, cwdFilter)) {
						collector.addMatches(session, loaded.data.projection);
					}
				}
			} else if (query && query.length > 0) {
				const sessions = (await corpus.sessions(sel.harness)).filter((s) => matchesSession(s, sel));
				const handled = corpus.search
					? await corpus.search(sessions, scoped, cwdFilter, (match) => {
						if (match.notice) sessionNotices.set(match.session, `session ${match.session}: ${match.notice}`);
						collector.addSearchHits(match.session, match.hits, match.cwd);
					})
					: undefined;
				const remaining = handled ? sessions.filter((s) => !handled.has(s)) : sessions;
				if (remaining.length > 0) {
					const hasTimeBounds = after !== undefined || before !== undefined;
					let next = 0;
					const workers = Math.min(WILDCARD_CONCURRENCY, remaining.length);
					await Promise.all(Array.from({ length: workers }, async () => {
						while (next < remaining.length) {
							const candidate = remaining[next++]!;
							const floorMs = collector.pruneFloorMs();
							if ((hasTimeBounds || cwdFilter !== undefined || floorMs !== undefined) && candidate.peekMeta) {
								const meta = await candidate.peekMeta();
								if (meta) {
									if (!matchesCwd(meta.cwd, cwdFilter)) continue;
									if (hasTimeBounds && sessionDisjointFromBounds(meta, scoped)) continue;
									if (floorMs !== undefined && !meta.hasUntimed && meta.maxCreatedAt !== null && meta.maxCreatedAt < floorMs) continue;
								}
							}
							const result = await loadHistorySession(candidate, query, matchMode);
							if (!result.ok || !result.data) continue;
							if (!matchesCwd(result.data.projection.cwd, cwdFilter)) continue;
							const id = sessionIdentity(candidate);
							collector.addMatches(id, result.data.projection);
							if (result.data.notice) sessionNotices.set(id, `session ${id}: ${result.data.notice}`);
						}
					}));
				}
			}
		}

		const decorate = (page: HistoryPage): SearchPage => {
			const notice = session !== undefined ? singleNotice : pageNotices(page, sessionNotices);
			return {
				...page,
				...((page.has_older || page.has_newer) ? { paging } : {}),
				...(session === undefined ? {} : { session }),
				...(notice === undefined ? {} : { notice }),
			};
		};
		const result = pageOutcome(
			collector.page(page => fitsText(wrapText(renderSearchPage(decorate(page)))), params.max_chars_per_item ?? HISTORY_PREVIEW_CHARS),
			"events",
			"narrow with since/until, cwd, query, roles or the session pattern",
		);
		return result.ok ? success(decorate(result.data)) : result;
	},
	render: (result) => renderOutcome(result, renderSearchPage),
};

/* ------------------------------------------------------------------ history_read */

export const historyReadParameters = Type.Object({
	session: sessionParameter("Session ID or prefix. Omit for current session."),
	seq: Type.Integer({ minimum: 1, description: "Event seq to read." }),
	...TextWindowRequestSchema,
}, { additionalProperties: false });

export const historyRead: Operation<typeof historyReadParameters, HistoryReadData, [HistoryContext, HistoryTextWrapper?]> = {
	name: "history_read",
	label: "Read history event",
	description: "Read one history event, including tool arguments, output, and nested calls.",
	parameters: historyReadParameters,
	async execute(params, context, wrapText = plainText) {
		let item: HistoryEvent | undefined;
		let identity: { session?: string; notice?: string } = {};
		if (params.session === undefined) {
			const loaded = await loadCurrent(context);
			if (!loaded.ok) return loaded;
			const projection = loaded.data;
			if (params.seq > projection.highestSeq) {
				return failure("unknown_seq", `There is no seq ${params.seq}; this session runs from seq 1 to ${projection.highestSeq}.`);
			}
			if (!projection.branchSeqs.has(params.seq)) {
				return failure("not_on_branch", `Seq ${params.seq} is on another branch of this session; it can't be read from here.`);
			}
			const targetSeq = projection.pairedResults.get(params.seq) ?? params.seq;
			item = allItems(projection).find((event) => event.seq === targetSeq);
			if (item === undefined) {
				return failure("unknown_seq", `Seq ${params.seq} holds nothing to read.`);
			}
		} else {
			const selector = parseSessionSelector(params.session);
			if (!selector.ok) return selector;
			if (selector.data.wildcard) return failure("invalid_session", "history_read needs one session ID or prefix. Use history_sessions or history_search for wildcards.");
			if (!("corpus" in context)) return failure("unknown_session", "Other sessions are unavailable here.");
			const target = await resolveSession(context.corpus, selector.data);
			if (!target.ok) return target;
			const resolvedSession = sessionIdentity(target.data);
			const readResult = await readHistorySessionEvent(target.data, params.seq);
			if (!readResult.ok) return readResult;
			const outcome = readResult.data;
			if (outcome.kind === "unknown_seq") {
				return failure("unknown_seq", `There is no seq ${params.seq}; this session runs from seq 1 to ${outcome.highestSeq}.`);
			}
			if (outcome.kind === "off_branch") {
				if (outcome.notice) return failure("unconfirmed_seq", `Seq ${params.seq} is outside the confirmed selected history; it may be on another branch or beyond an unresolved ancestry gap.`);
				return failure("not_on_branch", `Seq ${params.seq} is on another branch of this session; it can't be read from here.`);
			}
			if (outcome.kind === "empty_seq") {
				return failure("unknown_seq", `Seq ${params.seq} holds nothing to read.`);
			}
			item = outcome.event;
			identity = { session: resolvedSession, ...(outcome.notice ? { notice: outcome.notice } : {}) };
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
