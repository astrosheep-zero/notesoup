/** Pi's native reader and pending-boundary addressing use the shared Pi wire decoder. */
import type { SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import type { SessionReader } from "./session-reader.js";
import { piHistoryFromEntries, piSequenceCount } from "../../src/history/pi.js";
import type { HistoryProjection } from "../../src/history/history.js";

export function nextHistorySeq(ctx: SessionReader, pending: readonly SessionBoundaryDraft[] = []): number {
	return 1 + [...ctx.sessionManager.getEntries(), ...pending].reduce((sum, entry) => sum + piSequenceCount(entry), 0);
}

type CachedProjection = {
	sessionId: string;
	entryCount: number;
	lastEntry: unknown;
	branchCount: number;
	lastBranch: unknown;
	projection: HistoryProjection;
};

const projectionCache = new WeakMap<object, CachedProjection>();

export function historyFromSession(ctx: SessionReader): HistoryProjection {
	const manager = ctx.sessionManager;
	const sessionId = manager.getSessionId();
	const entries = manager.getEntries();
	const branch = manager.getBranch();
	const lastEntry = entries.at(-1);
	const lastBranch = branch.at(-1);
	const cached = projectionCache.get(manager);
	if (
		cached
		&& cached.sessionId === sessionId
		&& cached.entryCount === entries.length
		&& cached.lastEntry === lastEntry
		&& cached.branchCount === branch.length
		&& cached.lastBranch === lastBranch
	) {
		return cached.projection;
	}
	const projection = piHistoryFromEntries(sessionId, entries, branch);
	projectionCache.set(manager, { sessionId, entryCount: entries.length, lastEntry, branchCount: branch.length, lastBranch, projection });
	return projection;
}
