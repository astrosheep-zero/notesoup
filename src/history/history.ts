/** Recorded details live once, in the pageable event document; tools expose a small summary. */
import { Type, type Static } from "typebox";
import { sliceCodePoints } from "../text-match.js";

/** The four public roles a history event carries on the wire, in presentation order. */
export const HistoryRoleSchema = Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("tool"), Type.Literal("context")]);
export type HistoryRole = Static<typeof HistoryRoleSchema>;

/** How a recorded tool run ended. A call with no recorded result has not ended. */
export const ToolCallStatusSchema = Type.Union([Type.Literal("ok"), Type.Literal("error"), Type.Literal("unfinished")]);
export type ToolCallStatus = Static<typeof ToolCallStatusSchema>;

/** Internal recorded facts, not a second copy in the public read schema. */
export type NestedCallRecord = {
	id: string;
	name: string;
	arguments?: Record<string, unknown>;
	argumentsBytes?: number;
	status: ToolCallStatus;
	durationMs?: number;
	error?: string;
};
export type RecordedNestedCalls = { calls: NestedCallRecord[]; complete: boolean };
export type ToolExecutionFacts = {
	name: string;
	status: ToolCallStatus;
	arguments?: Record<string, unknown>;
	outputTruncated?: boolean;
	fullOutputPath?: string;
	nestedCalls?: RecordedNestedCalls;
};

/** One projection event: its facts, and the document they render to. */
export type HistoryEvent = {
	seq: number;
	windowId: string;
	role: HistoryRole;
	createdAt: string | undefined;
	/** Message body for user/assistant/context; the run's output for a tool event. */
	text: string;
	/** Whole recorded facts, rendered by eventDocument. */
	execution?: ToolExecutionFacts;
};

export type HistoryWindow = { windowId: string; createdAt?: string; items: HistoryEvent[] };

/** Paired result seqs stay on the branch but redirect readers to the call's event. */
export type HistoryProjection = { windows: HistoryWindow[]; highestSeq: number; branchSeqs: Set<number>; pairedResults: Map<number, number> };
/** The filters one selection applies before paging: roles, seq bounds, and parsed epoch-ms time bounds. */
export type HistoryBound = { seq: number } | { at: number };
export type HistoryFilter = { roles?: HistoryRole[]; after?: HistoryBound; before?: HistoryBound };

/** Native entries after the adapter allocates seqs and selects the active branch. */
export type DecodedHistoryItem = {
	seq: number;
	windowId: string;
	role: "user" | "assistant" | "tool_call" | "tool" | "system" | "developer";
	/** Message body; for a tool call or result, the arguments or output text respectively. */
	text: string;
	createdAt?: string;
	toolName?: string;
	/** Internal pairing key; never serialized. */
	toolCallId?: string;
	/** The recorded arguments object, exactly as the host stored it. */
	arguments?: Record<string, unknown>;
	outputTruncated?: boolean;
	fullOutputPath?: string;
	/** The run reported an error. */
	toolError?: boolean;
	/** Native outcome for a standalone run (e.g. bash exit status). */
	recordedStatus?: ToolCallStatus;
	/** toolResult only: the calls this run made to other tools. */
	nestedCalls?: RecordedNestedCalls;
};

export type DecodedHistoryWindow = { windowId: string; createdAt?: string; items: DecodedHistoryItem[] };

function isTextContent(part: unknown): part is { type: "text"; text: string } {
	return typeof part === "object" && part !== null && (part as { type: "text"; text: string }).type === "text" && typeof (part as { type: "text"; text: string }).text === "string";
}

export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.filter(isTextContent).map((part) => part.text).join("\n") : "";
}

function argumentText(execution: ToolExecutionFacts): string {
	return execution.arguments === undefined ? "(arguments not recorded)" : JSON.stringify(execution.arguments);
}

function nestedCallLine(call: NestedCallRecord): string {
	const parts = [`${call.id} ${call.name} [${call.status}]`];
	if (call.durationMs !== undefined) parts.push(`${call.durationMs}ms`);
	if (call.error !== undefined) parts.push(`error: ${call.error}`);
	parts.push(call.arguments === undefined ? (call.argumentsBytes === undefined ? "(arguments not recorded)" : `(arguments omitted: ${call.argumentsBytes} bytes)`) : JSON.stringify(call.arguments));
	return `- ${parts.join(" ")}`;
}

/** Canonical searchable/readable text, without UI headers or continuation footers. */
export function historyDocument(event: HistoryEvent): string {
	if (event.execution === undefined) return event.text;
	const sections = [`${event.execution.name} ${argumentText(event.execution)}`];
	// An unfinished call has no recorded output at all, and saying so by omission is truthful.
	if (event.text !== "") sections.push(`--- output ---\n${event.text}`);
	const nested = event.execution.nestedCalls;
	if (nested !== undefined) {
		const header = nested.complete ? "complete" : "incomplete";
		sections.push(`--- nested calls (${header}, ${nested.calls.length} recorded) ---\n${nested.calls.map(nestedCallLine).join("\n")}`);
	}
	return sections.join("\n");
}

const documents = new WeakMap<HistoryEvent, string>();

/** Memoized `historyDocument`: search, preview, and read must agree on the same characters. */
export function eventDocument(event: HistoryEvent): string {
	const cached = documents.get(event);
	if (cached !== undefined) return cached;
	const text = historyDocument(event);
	documents.set(event, text);
	return text;
}

/** Pair a call with its result, or preserve a standalone run's recorded outcome. */
function toolEvent(item: DecodedHistoryItem, result?: DecodedHistoryItem): HistoryEvent {
	const run = result ?? item;
	// Only a call without a result is unfinished; standalone results carry their own outcome.
	const status: ToolCallStatus = item.role === "tool_call" && result === undefined
		? "unfinished"
		: run.recordedStatus ?? (run.toolError === true ? "error" : "ok");
	const truncated = run.outputTruncated === true;
	return {
		seq: item.seq,
		windowId: item.windowId,
		role: "tool",
		text: result?.text ?? (item.role === "tool" ? item.text : ""),
		createdAt: item.createdAt,
		execution: {
			name: item.toolName ?? "unknown",
			status,
			// A call records its arguments; a bare result records none, and gets none invented.
			...(item.arguments === undefined ? {} : { arguments: item.arguments }),
			...(truncated ? { outputTruncated: true, ...(run.fullOutputPath ? { fullOutputPath: run.fullOutputPath } : {}) } : {}),
			...(run.nestedCalls ? { nestedCalls: run.nestedCalls } : {}),
		},
	};
}

/** Pair results into call events; consumed result seqs redirect to their call event on read. */
export function projectHistory(rawWindows: DecodedHistoryWindow[], highestSeq: number, branchSeqs: Set<number>): HistoryProjection {
	// Pair in durable address order, not window presentation order. Unnumbered
	// segments need not have a provable chronological order relative to each other.
	const raw = rawWindows.flatMap((current) => current.items).sort((a, b) => a.seq - b.seq);
	const resultsById = new Map<string, DecodedHistoryItem>();
	for (const item of raw) {
		if (item.role === "tool" && item.toolCallId && !resultsById.has(item.toolCallId)) resultsById.set(item.toolCallId, item);
	}
	const pairedResults = new Map<number, number>();
	for (const item of raw) {
		const result = item.role === "tool_call" && item.toolCallId ? resultsById.get(item.toolCallId) : undefined;
		if (result && result.seq > item.seq && !pairedResults.has(result.seq)) {
			pairedResults.set(result.seq, item.seq);
		}
	}
	const windows: HistoryWindow[] = rawWindows.map((current) => ({
		windowId: current.windowId,
		...(current.createdAt ? { createdAt: current.createdAt } : {}),
		items: current.items.flatMap((item): HistoryEvent[] => {
			if (pairedResults.has(item.seq)) return [];
			if (item.role === "tool_call" || item.role === "tool") {
				const result = item.toolCallId ? resultsById.get(item.toolCallId) : undefined;
				const paired = result && pairedResults.get(result.seq) === item.seq ? result : undefined;
				return [toolEvent(item, paired)];
			}
			return [{ seq: item.seq, windowId: item.windowId, role: item.role === "system" || item.role === "developer" ? "context" : item.role, text: item.text, createdAt: item.createdAt }];
		}),
	}));
	return { windows, highestSeq, branchSeqs, pairedResults };
}

/** Summary shared by list, search and read. Full arguments/calls are in the document. */
export const NestedCallSummarySchema = Type.Object({
	call_count: Type.Integer({ minimum: 0 }),
	complete: Type.Boolean({ description: "true = every nested call was recorded." }),
}, { additionalProperties: false });

/** Tool-run facts shared by list rows and reads; full arguments and calls live in the document. */
export const ToolSummarySchema = Type.Object({
	tool: Type.Optional(Type.String()),
	tool_status: Type.Optional(ToolCallStatusSchema),
	output_truncated: Type.Optional(Type.Literal(true)),
	full_output_path: Type.Optional(Type.String()),
}, { additionalProperties: false });

export function toolSummary(event: HistoryEvent): Static<typeof ToolSummarySchema> {
	const execution = event.execution;
	if (!execution) return {};
	return {
		tool: execution.name,
		tool_status: execution.status,
		...(execution.outputTruncated ? { output_truncated: true } : {}),
		...(execution.fullOutputPath ? { full_output_path: execution.fullOutputPath } : {}),
	};
}

/** Nested-call evidence is read with one event, not listed on every page row. */
export function nestedCallSummary(event: HistoryEvent): { nested_calls?: Static<typeof NestedCallSummarySchema> } {
	const nested = event.execution?.nestedCalls;
	return nested === undefined ? {} : { nested_calls: { call_count: nested.calls.length, complete: nested.complete } };
}

/** A run of tool/context events the conversation view replaces with counts. */
export const HistoryFoldedRowSchema = Type.Object({
	session: Type.Optional(Type.String()),
	first_seq: Type.Integer({ minimum: 1 }),
	last_seq: Type.Integer({ minimum: 1 }),
	count: Type.Integer({ minimum: 1 }),
	tools: Type.Record(Type.String(), Type.Integer({ minimum: 1 }), { description: "Count per tool name." }),
}, { additionalProperties: false });
export type HistoryFoldedRow = Static<typeof HistoryFoldedRowSchema>;

/** Stable identity and a verbatim preview, starting at the search match when present. */
export const HistoryPageItemSchema = Type.Object({
	session: Type.Optional(Type.String()),
	folded_before: Type.Optional(HistoryFoldedRowSchema),
	context: Type.Optional(Type.Literal(true, { description: "A neighbor of a search hit, not a hit in this page." })),
	seq: Type.Integer({ minimum: 1 }),
	role: HistoryRoleSchema,
	created_at: Type.Union([Type.String(), Type.Null()]),
	...ToolSummarySchema.properties,
	content: Type.String(),
	truncated: Type.Boolean({ description: "Preview is partial." }),
	offset_chars: Type.Optional(Type.Integer({ minimum: 0, description: "Where the preview starts." })),
}, { additionalProperties: false });
export type HistoryPageItem = Static<typeof HistoryPageItemSchema>;

/** Bound fold summaries; `count` stays exact even when some tool names do not fit. */
export const MAX_FOLD_TOOL_NAMES = 20;

/** Longest tool name a fold row lists. */
export const MAX_FOLD_TOOL_NAME_CHARS = 120;

/** A bounded preview of one event from `matchOffset` on, plus its identity facts. */
export function visibleItem(event: HistoryEvent, maxChars: number, matchOffset?: number): HistoryPageItem {
	const document = eventDocument(event);
	const start = matchOffset ?? 0;
	// A negative budget would cut the tail and still call the result a prefix.
	const limit = Math.max(0, maxChars);
	const { text: content, truncated } = sliceCodePoints(document, start, limit);
	return {
		seq: event.seq,
		role: event.role,
		created_at: event.createdAt ?? null,
		...toolSummary(event),
		content,
		truncated,
		...(matchOffset === undefined ? {} : { offset_chars: matchOffset }),
	};
}

export function allItems(projection: HistoryProjection): HistoryEvent[] {
	return projection.windows.flatMap((current) => current.items);
}

const timestamps = new WeakMap<HistoryEvent, number>();

/** Memoized `Date.parse(event.createdAt)` (NaN when missing or invalid). */
export function eventTimestampMs(event: HistoryEvent): number {
	const cached = timestamps.get(event);
	if (cached !== undefined) return cached;
	const parsed = event.createdAt ? Date.parse(event.createdAt) : NaN;
	timestamps.set(event, parsed);
	return parsed;
}

function compareBound(event: HistoryEvent, bound: HistoryBound): number {
	return "seq" in bound ? event.seq - bound.seq : eventTimestampMs(event) - bound.at;
}

export function matchesFilter(event: HistoryEvent, { after, before, roles }: HistoryFilter): boolean {
	return (!after || compareBound(event, after) > 0) && (!before || compareBound(event, before) < 0)
		&& (!roles || roles.includes(event.role));
}

/** Ordered events inside the requested seq/time range and optional roles, before folding. */
export function filteredItems(projection: HistoryProjection, params: HistoryFilter): HistoryEvent[] {
	return allItems(projection).filter(event => matchesFilter(event, params)).sort((a, b) => a.seq - b.seq);
}