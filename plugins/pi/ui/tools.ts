/** Pi TUI tool renderers: one-line collapsed slips with sparse policy, expandable bodies. */
import { renderDiff, type AgentToolResult, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, TruncatedText, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { Static } from "typebox";
import type { WireError, WireResult } from "../../../src/tools/result.js";
import type { NotePolicy } from "../../../src/notes/index.js";
import { codePointCount } from "../../../src/text-match.js";
import {
	notesListParameters,
	notesReadParameters,
	notesUpdateParameters,
	notesWriteParameters,
	renderSparsePolicy,
	type NotesReadData,
	type NotesUpdateData,
	type NotesWriteData,
} from "../../../src/tools/notes.js";
import type {
	historyListParameters,
	historyReadParameters,
	historySearchParameters,
	historySessionsParameters,
} from "../../../src/tools/history.js";
import type {
	dreamBeginParameters,
	dreamEndParameters,
	dreamForgetParameters,
} from "../../../src/tools/dream.js";

/** Only the render-context members these renderers read; the host's ToolRenderContext satisfies this. */
type CallContext<TArgs> = { args: TArgs };

/** Expanded bodies show this many lines before a "more lines" marker; the full text is in the receipt. */
const EXPANDED_LINE_CAP = 80;

function textContent(result: AgentToolResult<unknown>): string {
	return result.content.find((c) => c.type === "text")?.text ?? "";
}

/** Structured payload from live structuredContent or persisted details.receipt. */
function wireOf<T>(result: AgentToolResult<unknown>): { data?: T; error?: WireError } {
	const sc = result.structuredContent ?? (result.details as { receipt?: unknown } | undefined)?.receipt;
	if (sc !== null && typeof sc === "object" && !Array.isArray(sc)) {
		const obj = sc as Record<string, unknown>;
		if (typeof obj.error === "string") return { error: { error: obj.error, code: typeof obj.code === "string" ? obj.code : "error" } };
		return { data: obj as T };
	}
	return {};
}

function detailsSummary<T>(result: AgentToolResult<unknown>): { summary?: T; error?: WireError } {
	const { error } = wireOf<never>(result);
	if (error) return { error };
	const summary = (result.details as { summary?: T } | undefined)?.summary;
	return { summary };
}

/** Results without a structured payload (resumed legacy sessions) fall back to the receipt text. */
function receiptFallback(result: AgentToolResult<unknown>, expanded: boolean, theme: Theme): Component {
	const text = textContent(result);
	if (!expanded) return new TruncatedText(theme.fg("dim", text.split("\n")[0] ?? ""), 0, 0);
	return new Text(theme.fg("dim", boundedLines(text, theme)), 0, 0);
}

function errorComponent(theme: Theme, error: WireError, expanded: boolean): Component {
	if (!expanded) return new TruncatedText(theme.fg("error", `${error.code}: ${error.error.split("\n")[0]}`), 0, 0);
	return new Text(theme.fg("error", `${error.code}: ${error.error}`), 0, 0);
}

function addressText(theme: Theme, address: string): string {
	return theme.fg("accent", address);
}

function callLine(theme: Theme, tool: string, target?: string, suffix = ""): Component {
	let line = theme.fg("toolTitle", theme.bold(tool));
	if (target !== undefined && target !== "") line += " " + addressText(theme, target);
	if (suffix !== "") line += theme.fg("dim", suffix);
	return new TruncatedText(line, 0, 0);
}

function firstNonEmptyLine(text: string): string | undefined {
	const line = text.split("\n").find((l) => l.trim() !== "");
	return line?.trim();
}

function formatCount(n: number): string {
	if (n >= 10_000) return `${Math.round(n / 1000)}k`;
	if (n >= 1_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
	return String(n);
}

function formatQuery(query: string | string[] | undefined): string {
	if (query === undefined) return "";
	const raw = Array.isArray(query) ? query.join(" | ") : query;
	return raw === "" ? "" : ` "${raw}"`;
}

/** First `+` line of a generateDiffString diff; skips YAML frontmatter when `skipFrontmatter` is set. */
function firstAddedLine(diff: string, skipFrontmatter = false): string | undefined {
	let inFrontmatter = skipFrontmatter;
	let sawBreak = false;
	for (const line of diff.split("\n")) {
		if (inFrontmatter && line.trim() === "...") {
			sawBreak = true;
			continue;
		}
		const match = /^([ +-])\s*(\d*)\s?(.*)$/.exec(line);
		if (!match) continue;
		const [, kind, numStr, content] = match;
		const trimmed = content!.trim();
		if (inFrontmatter) {
			const lineNo = numStr ? Number(numStr) : 0;
			if (trimmed === "---" && lineNo > 1) {
				inFrontmatter = false;
				continue;
			}
			if (sawBreak && trimmed !== "---" && !/^[a-zA-Z_][a-zA-Z0-9_-]*:(\s|$)/.test(trimmed)) {
				inFrontmatter = false;
			} else {
				continue;
			}
		}
		if (kind === "+" && trimmed !== "") return trimmed;
	}
	return undefined;
}

function metadataChangeSummary(args: Partial<NotesUpdateArgs> | undefined): string {
	if (!args) return "";
	const parts: string[] = [];
	if (args.pinned === true) parts.push("pinned");
	else if (args.pinned === false) parts.push("unpinned");
	if (args.readonly === true) parts.push("readonly");
	else if (args.readonly === false) parts.push("writable");
	if (args.description !== undefined) parts.push(args.description === "" ? "cleared description" : "description");
	if (args.origin !== undefined) parts.push(`origin ${args.origin}`);
	return parts.join(", ");
}

function boundedLines(text: string, theme: Theme): string {
	const lines = text.split("\n");
	if (lines.length <= EXPANDED_LINE_CAP) return text;
	return `${lines.slice(0, EXPANDED_LINE_CAP).join("\n")}\n${theme.fg("dim", `… ${lines.length - EXPANDED_LINE_CAP} more lines`)}`;
}

function slip(head: string, expanded: boolean, body: string | undefined, theme: Theme, extraLines: string[] = []): Component {
	const result = new Container();
	result.addChild(expanded ? new Text(head, 0, 0) : new TruncatedText(head, 0, 0));
	for (const line of extraLines) result.addChild(new Text(line, 0, 0));
	if (expanded && body) result.addChild(new Text(`\n${body}`, 0, 0));
	return result;
}

/**
 * Show policy only when it differs from the address's defaults, keeping ordinary notes to a single
 * line while ensuring non-default policy and warnings stay unclipped even on narrow widths.
 */
function noteResult(
	head: string,
	address: string,
	policy: Partial<NotePolicy> | undefined,
	warnings: string[] | undefined,
	expanded: boolean,
	body: string | undefined,
	theme: Theme,
): Component {
	const extra: string[] = [];
	if (policy?.pinned !== undefined && policy.budget !== undefined && policy.readonly !== undefined) {
		const sparse = renderSparsePolicy(policy as NotePolicy, address);
		if (sparse !== "") extra.push(theme.fg("dim", sparse));
	}
	for (const warning of warnings ?? []) extra.push(theme.fg("warning", warning));
	return slip(head, expanded, body, theme, extra);
}

/** Extract the body slice from a persisted notes_read receipt without duplicating body text in details. */
function readBodyFromContent(result: AgentToolResult<unknown>, totalChars: number, nextOffsetChars: number | null): string {
	const raw = textContent(result);
	const sep = raw.indexOf("\n\n");
	if (sep < 0) return "";
	let body = raw.slice(sep + 2);
	if (nextOffsetChars !== null) {
		const suffix = `\n\n[truncated at ${nextOffsetChars}/${totalChars} chars; continue at offset_chars=${nextOffsetChars}]`;
		if (body.endsWith(suffix)) body = body.slice(0, -suffix.length);
	}
	return body;
}

function dividerComponent(label: string, note: string | undefined, theme: Theme): Component {
	return {
		invalidate() {},
		render(width: number): string[] {
			if (width <= 0) return [];
			const prefix = "── ";
			const fill = Math.max(0, width - visibleWidth(prefix) - visibleWidth(label) - 1);
			const lines = [theme.fg("dim", `${prefix}${label} ${"─".repeat(fill)}`)];
			if (note !== undefined) lines.push(...new Text(theme.fg("warning", theme.italic(`“${note}”`)), 0, 0).render(width));
			// The divider, or a wide glyph in a one-column viewport, may still need clipping.
			return lines.map((line) => truncateToWidth(line, width, ""));
		},
	};
}

/* ------------------------------------------------------------------ notes_* */

export type NotesWriteDetails = { receipt: WireResult<NotesWriteData> };
export type NotesWriteArgs = Static<typeof notesWriteParameters>;
export const notesWriteRenderers = {
	renderCall: (args: NotesWriteArgs, theme: Theme): Component => callLine(theme, "notes_write", args.address),
	renderResult(result: AgentToolResult<NotesWriteDetails | undefined>, options: { expanded: boolean }, theme: Theme, context: CallContext<NotesWriteArgs>): Component {
		const { data, error } = wireOf<NotesWriteData>(result);
		if (error) return errorComponent(theme, error, options.expanded);
		if (!data) return receiptFallback(result, options.expanded, theme);
		const content = typeof context.args?.content === "string" ? context.args.content : "";
		const qualifier = data.outcome === "created" ? "" : theme.fg("dim", ` · ${data.outcome}`);
		const chars = data.chars ?? codePointCount(content);
		let head = `wrote ${addressText(theme, data.address)}${qualifier}${theme.fg("dim", ` · ${chars} chars`)}`;
		const peek = firstNonEmptyLine(content);
		if (peek !== undefined) head += theme.fg("dim", ` — ${peek}`);
		return noteResult(head, data.address, data, data.warnings, options.expanded, options.expanded ? boundedLines(content, theme) : undefined, theme);
	},
};

export type NotesUpdateArgs = Static<typeof notesUpdateParameters>;
export type NotesUpdateDetails = { receipt: WireResult<NotesUpdateData>; diff?: string };
export const notesUpdateRenderers = {
	renderCall(args: NotesUpdateArgs, theme: Theme): Component {
		let suffix = "";
		if (args.crumpled === true) suffix = " · crumple";
		else if (args.crumpled === false) suffix = " · restore";
		if (typeof args.rename_to === "string" && args.rename_to !== "") suffix += ` → ${args.rename_to}`;
		return callLine(theme, "notes_update", args.address, suffix);
	},
	renderResult(result: AgentToolResult<NotesUpdateDetails | undefined>, options: { expanded: boolean }, theme: Theme, context: CallContext<NotesUpdateArgs>): Component {
		const { data, error } = wireOf<NotesUpdateData>(result);
		if (error) return errorComponent(theme, error, options.expanded);
		if (!data) return receiptFallback(result, options.expanded, theme);
		const diff = result.details?.diff ?? "";
		const args = context.args;
		const hasBodyEdit = (args?.edits?.length ?? 0) > 0 || data.change_kind === "body";
		const hasFrontmatterInDiff = data.rename_from !== undefined || args?.pinned !== undefined || args?.readonly !== undefined || args?.description !== undefined || args?.origin !== undefined || args?.crumpled !== undefined;
		let head: string;
		if (data.change_kind === "none" && args?.crumpled === undefined && data.rename_from === undefined) {
			head = theme.fg("dim", "unchanged ") + addressText(theme, data.address);
		} else {
			const address = args?.crumpled === true ? theme.strikethrough(theme.fg("dim", data.address)) : addressText(theme, data.address);
			if (data.rename_from !== undefined) {
				head = `renamed ${theme.fg("dim", data.rename_from)}${theme.fg("dim", " → ")}${address}`;
				if (args?.crumpled === true) head += theme.fg("dim", " · crumpled");
				else if (args?.crumpled === false) head += theme.fg("dim", " · restored");
				if (hasBodyEdit) head += theme.fg("dim", " · edited");
			} else if (args?.crumpled === true) {
				head = `✂ crumpled ${address}`;
				if (hasBodyEdit) head += theme.fg("dim", " · edited");
			} else if (args?.crumpled === false) {
				head = `restored ${address}`;
				if (hasBodyEdit) head += theme.fg("dim", " · edited");
			} else if (data.change_kind === "metadata") {
				const summary = metadataChangeSummary(args);
				head = `updated ${address}${summary ? theme.fg("dim", ` · ${summary}`) : ""}`;
			} else {
				head = `edited ${address}`;
			}
			if (hasBodyEdit && diff !== "") {
				const peek = firstAddedLine(diff, hasFrontmatterInDiff);
				if (peek !== undefined && peek !== "") head += theme.fg("dim", " · ") + theme.fg("toolDiffAdded", `+ ${peek}`);
			}
		}
		return noteResult(head, data.address, data, data.warnings, options.expanded, options.expanded && diff !== "" ? renderDiff(diff) : undefined, theme);
	},
};

export type NotesReadReceipt = Omit<NotesReadData, "text"> & { text?: string };
export type NotesReadDetails = { receipt: WireResult<NotesReadReceipt> };
export type NotesReadArgs = Static<typeof notesReadParameters>;
export const notesReadRenderers = {
	renderCall: (args: NotesReadArgs, theme: Theme): Component =>
		callLine(theme, "notes_read", args.address, args.offset_chars !== undefined && args.offset_chars !== 0 ? ` · offset ${args.offset_chars}` : ""),
	renderResult(result: AgentToolResult<NotesReadDetails | undefined>, options: { expanded: boolean }, theme: Theme): Component {
		const { data, error } = wireOf<NotesReadReceipt>(result);
		if (error) return errorComponent(theme, error, options.expanded);
		if (!data) return receiptFallback(result, options.expanded, theme);
		const text = typeof data.text === "string" ? data.text : readBodyFromContent(result, data.total_chars, data.next_offset_chars);
		const truncated = data.next_offset_chars !== null;
		let head = `read ${addressText(theme, data.address)}${theme.fg("dim", ` · ${data.total_chars} chars${truncated ? " · truncated" : ""}`)}`;
		const peek = firstNonEmptyLine(text);
		if (peek !== undefined) head += theme.fg("dim", ` — ${peek}`);
		const tail = truncated ? `\n${theme.fg("dim", `… continue at offset_chars=${data.next_offset_chars}`)}` : "";
		return noteResult(head, data.address, data.metadata, data.warnings, options.expanded, options.expanded ? `${boundedLines(text, theme)}${tail}` : undefined, theme);
	},
};

export type NotesListSummary = {
	count: number;
	more: number;
	pinned: number;
	matches?: number;
	crumpled?: boolean;
	unavailable: number;
};
export type NotesListDetails = { summary?: NotesListSummary; receipt?: WireError };
export type NotesListArgs = Static<typeof notesListParameters>;
export const notesListRenderers = {
	renderCall(args: NotesListArgs, theme: Theme): Component {
		const suffix = `${formatQuery(args.query)}${args.crumpled ? " · crumpled" : ""}`;
		return callLine(theme, "notes_list", args.glob, suffix);
	},
	renderResult(result: AgentToolResult<NotesListDetails | undefined>, options: { expanded: boolean }, theme: Theme): Component {
		const { summary, error } = detailsSummary<NotesListSummary>(result);
		if (error) return errorComponent(theme, error, options.expanded);
		if (!summary) return receiptFallback(result, options.expanded, theme);
		const noun = summary.count === 1 ? "note" : "notes";
		const parts: string[] = [];
		if (summary.matches !== undefined) {
			parts.push(`found ${summary.count} ${noun} (${summary.matches} ${summary.matches === 1 ? "match" : "matches"})`);
		} else {
			parts.push(`listed ${summary.count} ${noun}`);
		}
		if (summary.pinned > 0) parts.push(theme.fg("dim", `${summary.pinned} pinned`));
		if (summary.crumpled) parts.push(theme.fg("dim", "crumpled"));
		if (summary.more > 0) parts.push(theme.fg("dim", `+${summary.more} more`));
		const head = parts.join(theme.fg("dim", " · "));
		const warnings = summary.unavailable > 0
			? [theme.fg("warning", `${summary.unavailable} ${summary.unavailable === 1 ? "notebook" : "notebooks"} unavailable`)]
			: [];
		return slip(head, options.expanded, options.expanded ? boundedLines(textContent(result), theme) : undefined, theme, warnings);
	},
};

/* ------------------------------------------------------------------ history_* */

export type HistorySessionsSummary = {
	count: number;
	hasOlder: boolean;
	hasNewer: boolean;
};
export type HistorySessionsDetails = { summary?: HistorySessionsSummary; receipt?: WireError };
export type HistorySessionsArgs = Static<typeof historySessionsParameters>;
export const historySessionsRenderers = {
	renderCall(args: HistorySessionsArgs, theme: Theme): Component {
		const parts: string[] = [];
		if (args.cwd) parts.push(`cwd ${args.cwd}`);
		if (args.roles?.length) parts.push(args.roles.join(","));
		return callLine(theme, "history_sessions", args.session, parts.length ? ` · ${parts.join(" · ")}` : "");
	},
	renderResult(result: AgentToolResult<HistorySessionsDetails | undefined>, options: { expanded: boolean }, theme: Theme): Component {
		const { summary, error } = detailsSummary<HistorySessionsSummary>(result);
		if (error) return errorComponent(theme, error, options.expanded);
		if (!summary) return receiptFallback(result, options.expanded, theme);
		const parts = [`history · ${summary.count} ${summary.count === 1 ? "session" : "sessions"}`];
		const more = [summary.hasOlder && "older", summary.hasNewer && "newer"].filter(Boolean).join("/");
		if (more) parts.push(theme.fg("dim", `more ${more}`));
		return slip(parts.join(theme.fg("dim", " · ")), options.expanded, options.expanded ? boundedLines(textContent(result), theme) : undefined, theme);
	},
};

export type HistoryListSummary = {
	mode?: "timeline" | "sessions";
	count: number;
	folded: number;
	hasOlder: boolean;
	hasNewer: boolean;
};
export type HistoryListDetails = { summary?: HistoryListSummary; receipt?: WireError };
export type HistoryListArgs = Static<typeof historyListParameters>;
export const historyListRenderers = {
	renderCall(args: HistoryListArgs, theme: Theme): Component {
		const parts: string[] = [];
		if (args.roles?.length) parts.push(args.roles.join(","));
		if (args.after !== undefined) parts.push(`after #${args.after}`);
		if (args.before !== undefined) parts.push(`before #${args.before}`);
		return callLine(theme, "history_list", args.session, parts.length ? ` · ${parts.join(" · ")}` : "");
	},
	renderResult(result: AgentToolResult<HistoryListDetails | undefined>, options: { expanded: boolean }, theme: Theme): Component {
		const { summary, error } = detailsSummary<HistoryListSummary>(result);
		if (error) return errorComponent(theme, error, options.expanded);
		if (!summary) return receiptFallback(result, options.expanded, theme);
		const unit = summary.mode === "sessions"
			? (summary.count === 1 ? "session" : "sessions")
			: (summary.count === 1 ? "event" : "events");
		const parts = [`history · ${summary.count} ${unit}`];
		if (summary.folded > 0) parts.push(theme.fg("dim", `${summary.folded} folded`));
		const more = [summary.hasOlder && "older", summary.hasNewer && "newer"].filter(Boolean).join("/");
		if (more) parts.push(theme.fg("dim", `more ${more}`));
		return slip(parts.join(theme.fg("dim", " · ")), options.expanded, options.expanded ? boundedLines(textContent(result), theme) : undefined, theme);
	},
};

export type HistorySearchSummary = {
	hits: number;
	sessions: number;
	hasOlder: boolean;
	hasNewer: boolean;
};
export type HistorySearchDetails = { summary?: HistorySearchSummary; receipt?: WireError };
export type HistorySearchArgs = Static<typeof historySearchParameters>;
export const historySearchRenderers = {
	renderCall(args: HistorySearchArgs, theme: Theme): Component {
		const extra = args.cwd ? ` · cwd ${args.cwd}` : "";
		return callLine(theme, "history_search", args.session, `${formatQuery(args.query)}${extra}`);
	},
	renderResult(result: AgentToolResult<HistorySearchDetails | undefined>, options: { expanded: boolean }, theme: Theme): Component {
		const { summary, error } = detailsSummary<HistorySearchSummary>(result);
		if (error) return errorComponent(theme, error, options.expanded);
		if (!summary) return receiptFallback(result, options.expanded, theme);
		const parts = [`found ${summary.hits} ${summary.hits === 1 ? "hit" : "hits"}`];
		if (summary.sessions > 1) parts.push(theme.fg("dim", `${summary.sessions} sessions`));
		if (summary.hasOlder || summary.hasNewer) parts.push(theme.fg("dim", "more available"));
		return slip(parts.join(theme.fg("dim", " · ")), options.expanded, options.expanded ? boundedLines(textContent(result), theme) : undefined, theme);
	},
};

export type HistoryReadSummary = {
	seq: number;
	session?: string;
	role: string;
	tool?: string;
	totalChars: number;
	nextOffsetChars: number | null;
	peek?: string;
};
export type HistoryReadDetails = { summary?: HistoryReadSummary; receipt?: WireError };
export type HistoryReadArgs = Static<typeof historyReadParameters>;
export const historyReadRenderers = {
	renderCall(args: HistoryReadArgs, theme: Theme): Component {
		const target = args.session ? `${args.session} #${args.seq}` : `#${args.seq}`;
		const suffix = args.offset_chars !== undefined && args.offset_chars !== 0 ? ` · offset ${args.offset_chars}` : "";
		return callLine(theme, "history_read", target, suffix);
	},
	renderResult(result: AgentToolResult<HistoryReadDetails | undefined>, options: { expanded: boolean }, theme: Theme): Component {
		const { summary, error } = detailsSummary<HistoryReadSummary>(result);
		if (error) return errorComponent(theme, error, options.expanded);
		if (!summary) return receiptFallback(result, options.expanded, theme);
		const role = summary.tool ? `tool ${summary.tool}` : summary.role;
		const truncated = summary.nextOffsetChars !== null;
		let head = `history ${addressText(theme, `#${summary.seq}`)}${theme.fg("dim", ` · ${role} · ${summary.totalChars} chars${truncated ? " · truncated" : ""}`)}`;
		if (summary.peek) head += theme.fg("dim", ` — ${summary.peek}`);
		return slip(head, options.expanded, options.expanded ? boundedLines(textContent(result), theme) : undefined, theme);
	},
};

/* ------------------------------------------------------------------ dream_* */

export type DreamBeginSummary = { project: string; baseline: string; count: number; more: number };
export type DreamBeginDetails = { summary?: DreamBeginSummary; receipt?: WireError };
export type DreamBeginArgs = Static<typeof dreamBeginParameters>;
export const dreamBeginRenderers = {
	renderCall: (args: DreamBeginArgs, theme: Theme): Component => callLine(theme, "dream_begin", args.cwd),
	renderResult(result: AgentToolResult<DreamBeginDetails | undefined>, options: { expanded: boolean }, theme: Theme): Component {
		const { summary, error } = detailsSummary<DreamBeginSummary>(result);
		if (error) return errorComponent(theme, error, options.expanded);
		if (!summary) return receiptFallback(result, options.expanded, theme);
		const more = summary.more > 0 ? ` (+${summary.more})` : "";
		const head = `dream began · ${addressText(theme, summary.project)}${theme.fg("dim", ` · ${summary.count}${more} ${summary.count === 1 && summary.more === 0 ? "note" : "notes"} · ${summary.baseline}`)}`;
		return slip(head, options.expanded, options.expanded ? boundedLines(textContent(result), theme) : undefined, theme);
	},
};

export type DreamForgetSummary = { address: string };
export type DreamForgetDetails = { summary?: DreamForgetSummary; receipt?: WireError };
export type DreamForgetArgs = Static<typeof dreamForgetParameters>;
export const dreamForgetRenderers = {
	renderCall: (args: DreamForgetArgs, theme: Theme): Component => callLine(theme, "dream_forget", args.address),
	renderResult(result: AgentToolResult<DreamForgetDetails | undefined>, options: { expanded: boolean }, theme: Theme): Component {
		const { summary, error } = detailsSummary<DreamForgetSummary>(result);
		if (error) return errorComponent(theme, error, options.expanded);
		if (!summary) return receiptFallback(result, options.expanded, theme);
		return new TruncatedText(`✂ forgot ${theme.strikethrough(theme.fg("dim", summary.address))}`, 0, 0);
	},
};

export type DreamEndSummary = { project: string; commit?: string; auditError?: string };
export type DreamEndDetails = { summary?: DreamEndSummary; receipt?: WireError };
export type DreamEndArgs = Static<typeof dreamEndParameters>;
export const dreamEndRenderers = {
	renderCall: (_args: DreamEndArgs, theme: Theme): Component => callLine(theme, "dream_end"),
	renderResult(result: AgentToolResult<DreamEndDetails | undefined>, options: { expanded: boolean }, theme: Theme): Component {
		const { summary, error } = detailsSummary<DreamEndSummary>(result);
		if (error) return errorComponent(theme, error, options.expanded);
		if (!summary) return receiptFallback(result, options.expanded, theme);
		const suffix = summary.commit ? theme.fg("dim", ` · ${summary.commit}`) : "";
		const head = `dream ended · ${addressText(theme, summary.project)}${suffix}`;
		const warnings = summary.auditError ? [theme.fg("warning", `git commit failed: ${summary.auditError}`)] : [];
		return slip(head, options.expanded, undefined, theme, warnings);
	},
};

/* ------------------------------------------------------------------ budget & empty_brain */

export const contextRemainingRenderers = {
	renderCall: (_args: object, theme: Theme): Component => callLine(theme, "get_context_remaining"),
	renderResult(result: AgentToolResult<unknown>, options: { expanded: boolean }, theme: Theme): Component {
		try {
			const parsed = JSON.parse(textContent(result)) as { remaining_tokens?: number | null };
			if ("remaining_tokens" in parsed) {
				const rem = parsed.remaining_tokens;
				if (rem === null || rem === undefined) return new TruncatedText(theme.fg("dim", "brain · unknown"), 0, 0);
				const label = options.expanded ? `${rem.toLocaleString("en-US")} tokens left` : `${formatCount(rem)} tokens left`;
				return new TruncatedText(rem === 0 ? theme.fg("warning", `brain · ${label}`) : `brain · ${theme.fg("accent", label)}`, 0, 0);
			}
		} catch { /* fall through to receipt fallback */ }
		return receiptFallback(result, options.expanded, theme);
	},
};

export type EmptyBrainArgs = { last_word?: string; terminate?: boolean };

/** The empty_brain result is the JSON receipt text; there is no structured payload. */
function emptyBrainPayload(result: AgentToolResult<unknown>): { status?: string; error?: string } {
	try {
		const parsed: unknown = JSON.parse(textContent(result));
		if (parsed !== null && typeof parsed === "object") return parsed as { status?: string; error?: string };
	} catch { /* a non-JSON receipt renders as a plain line */ }
	return {};
}

export const emptyBrainRenderers = {
	renderCall: (args: EmptyBrainArgs, theme: Theme): Component =>
		callLine(theme, "empty_brain", undefined, args?.terminate ? " · stop" : ""),
	renderResult(result: AgentToolResult<unknown>, _options: { expanded: boolean }, theme: Theme, context: CallContext<EmptyBrainArgs>): Component {
		const payload = emptyBrainPayload(result);
		if (result.isError || payload.error !== undefined) {
			return new TruncatedText(theme.fg("error", `✂ brain refused to empty — ${payload.error ?? "unknown error"}`), 0, 0);
		}
		if (payload.status === "rollover_already_pending") return new TruncatedText(theme.fg("dim", "✂ brain already being emptied"), 0, 0);
		const lastWord = typeof context.args?.last_word === "string" && context.args.last_word.trim() !== "" ? context.args.last_word.trim() : undefined;
		const label = context.args?.terminate ? "✂ emptying brain · stop" : "✂ emptying brain";
		return dividerComponent(label, lastWord, theme);
	},
};
