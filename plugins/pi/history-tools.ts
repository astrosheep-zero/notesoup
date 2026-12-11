import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { historyList, historySearch, historyRead } from "../../src/tools/history.js";
import { historyFromSession } from "./history.js";
import { localHistoryCorpus } from "../../src/history/local.js";
import { codePointCount, sliceCodePoints } from "../../src/text-match.js";
import { wireResult } from "../../src/tools/result.js";
import type { SessionReader } from "./session-reader.js";
import { HISTORY_NAMESPACE, registerOperation } from "./tool-result.js";
import { historyListRenderers, historyReadRenderers, historySearchRenderers } from "./ui/tools.js";

function historyContext(ctx: SessionReader) {
	const current = () => historyFromSession(ctx);
	return { current, corpus: localHistoryCorpus({ current: { harness: "pi", id: ctx.sessionManager.getSessionId(), load: async () => ({ projection: current() }) } }) };
}

function peekLine(text: string): string | undefined {
	const line = text.split("\n").find((l) => l.trim() !== "")?.trim();
	if (!line) return undefined;
	return codePointCount(line) <= 120 ? line : `${sliceCodePoints(line, 0, 119).text}…`;
}

/** Register the deferred history operations with compact TUI summaries that survive session replay. */
export function registerHistoryTools(pi: ExtensionAPI) {
	registerOperation(pi, historyList, async (params, ctx) => {
		const outcome = await historyList.execute(params, historyContext(ctx));
		if (!outcome.ok) return { ...outcome, details: { receipt: wireResult<never>(outcome) } };
		const data = outcome.data;
		const timeline = "paging" in data;
		const folded = data.items.reduce((sum, item) => sum + (item.folded_before?.count ?? 0), 0) + (data.folded_after?.count ?? 0);
		return {
			...outcome,
			details: {
				summary: {
					mode: timeline ? "timeline" as const : "sessions" as const,
					count: timeline ? data.items.length : new Set(data.items.map((item) => item.session)).size,
					folded,
					hasOlder: data.has_older,
					hasNewer: data.has_newer,
				},
			},
		};
	}, HISTORY_NAMESPACE, historyListRenderers, "deferred");
	registerOperation(pi, historySearch, async (params, ctx) => {
		const outcome = await historySearch.execute(params, historyContext(ctx));
		if (!outcome.ok) return { ...outcome, details: { receipt: wireResult<never>(outcome) } };
		const hits = outcome.data.items.filter((item) => !item.context);
		return {
			...outcome,
			details: {
				summary: {
					hits: hits.length,
					sessions: new Set(hits.map((item) => item.session)).size,
					hasOlder: outcome.data.has_older,
					hasNewer: outcome.data.has_newer,
				},
			},
		};
	}, HISTORY_NAMESPACE, historySearchRenderers, "deferred");
	registerOperation(pi, historyRead, async (params, ctx) => {
		const outcome = await historyRead.execute(params, historyContext(ctx));
		if (!outcome.ok) return { ...outcome, details: { receipt: wireResult<never>(outcome) } };
		const data = outcome.data;
		const peek = peekLine(data.text);
		return {
			...outcome,
			details: {
				summary: {
					seq: data.seq,
					...(data.session === undefined ? {} : { session: data.session }),
					role: data.role,
					...(data.tool === undefined ? {} : { tool: data.tool }),
					totalChars: data.total_chars,
					nextOffsetChars: data.next_offset_chars,
					...(peek === undefined ? {} : { peek }),
				},
			},
		};
	}, HISTORY_NAMESPACE, historyReadRenderers, "deferred");
}
