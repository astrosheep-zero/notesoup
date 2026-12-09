import { generateDiffString, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { notesWrite, notesUpdate, notesRead, notesList } from "../../../src/tools/notes.js";
import { abandonDream, dreamBegin, dreamEnd, dreamForget, dreamingIdentity, type DreamState } from "../../../src/tools/dream.js";
import { notesIdentityFromPi } from "./adapter.js";
import {
	dreamBeginRenderers,
	dreamEndRenderers,
	dreamForgetRenderers,
	notesListRenderers,
	notesReadRenderers,
	notesUpdateRenderers,
	notesWriteRenderers,
} from "../ui/tools.js";
import { DREAM_NAMESPACE, NOTES_NAMESPACE, registerOperation } from "../tool-result.js";
import type { NoteChange } from "../../../src/notes/index.js";
import { wireResult } from "../../../src/tools/result.js";
import { notesToolContext } from "../../../src/tools/notes-context.js";

function renderDiff(change: NoteChange): string {
	return change.kind === "none" ? "" : generateDiffString(change.before, change.after, 1).diff;
}

/** Register the shared note operations and the three hidden dream tools; an open dream widens the note identity. */
export function registerNotesTools(pi: ExtensionAPI, onDreamChange?: (ctx: ExtensionContext) => void) {
	// One pending or open dream per session: shutdown releases ownership without the end commit.
	const dreams = new Map<string, DreamState>();
	pi.on("session_shutdown", () => {
		for (const state of dreams.values()) abandonDream(state);
		dreams.clear();
	});
	const dreamOf = (ctx: ExtensionContext): DreamState => {
		const id = ctx.sessionManager.getSessionId();
		let state = dreams.get(id);
		if (!state) dreams.set(id, state = {});
		return state;
	};
	const identity = (ctx: ExtensionContext) => dreamingIdentity(notesIdentityFromPi(ctx), dreamOf(ctx));
	const toolContext = (ctx: ExtensionContext) => notesToolContext(identity(ctx), ctx.cwd);
	registerOperation(pi, notesWrite, async (params, ctx) => {
		const outcome = await notesWrite.execute(params, toolContext(ctx));
		return { ...outcome, details: { receipt: wireResult(outcome) } };
	}, NOTES_NAMESPACE, notesWriteRenderers);
	registerOperation(pi, notesUpdate, async (params, ctx) => {
		let diff = "";
		const outcome = await notesUpdate.execute(params, toolContext(ctx), (change) => { diff = renderDiff(change); });
		return { ...outcome, details: { receipt: wireResult(outcome), ...(diff ? { diff } : {}) } };
	}, NOTES_NAMESPACE, notesUpdateRenderers);
	registerOperation(pi, notesRead, async (params, ctx) => {
		const outcome = await notesRead.execute(params, toolContext(ctx));
		if (!outcome.ok) return { ...outcome, details: { receipt: wireResult<never>(outcome) } };
		// Omit `text` from details so the body is not persisted twice in session JSONL; renderers slice it from content.
		const { text: _body, ...receipt } = outcome.data;
		return { ...outcome, details: { receipt } };
	}, NOTES_NAMESPACE, notesReadRenderers);
	registerOperation(pi, notesList, async (params, ctx) => {
		const outcome = await notesList.execute(params, toolContext(ctx));
		if (!outcome.ok) return { ...outcome, details: { receipt: wireResult<never>(outcome) } };
		const { files, more, namespaces_unavailable } = outcome.data;
		const searching = params.query !== undefined && (Array.isArray(params.query) ? params.query.length > 0 : params.query !== "");
		const matches = searching ? files.reduce((sum, f) => sum + (f.matches?.length ?? 0) + (f.more_matches ?? 0), 0) : undefined;
		return {
			...outcome,
			details: {
				summary: {
					count: files.length,
					more,
					pinned: files.filter((f) => f.pinned).length,
					...(matches === undefined ? {} : { matches }),
					...(params.crumpled ? { crumpled: true } : {}),
					unavailable: namespaces_unavailable.length,
				},
			},
		};
	}, NOTES_NAMESPACE, notesListRenderers);
	registerOperation(pi, dreamBegin, async (params, ctx) => {
		const outcome = await dreamBegin.execute(params, notesToolContext(notesIdentityFromPi(ctx), ctx.cwd), dreamOf(ctx));
		if (!outcome.ok) return { ...outcome, details: { receipt: wireResult<never>(outcome) } };
		onDreamChange?.(ctx);
		return {
			...outcome,
			details: {
				summary: {
					project: outcome.data.project,
					baseline: outcome.data.baseline.slice(0, 8),
					count: outcome.data.files.length,
					more: outcome.data.more,
				},
			},
		};
	}, DREAM_NAMESPACE, dreamBeginRenderers, "deferred");
	registerOperation(pi, dreamForget, async (params, ctx) => {
		const outcome = await dreamForget.execute(params, notesIdentityFromPi(ctx), dreamOf(ctx));
		if (!outcome.ok) return { ...outcome, details: { receipt: wireResult<never>(outcome) } };
		return { ...outcome, details: { summary: { address: outcome.data.address } } };
	}, DREAM_NAMESPACE, dreamForgetRenderers, "deferred");
	registerOperation(pi, dreamEnd, async (params, ctx) => {
		const outcome = await dreamEnd.execute(params, notesIdentityFromPi(ctx), dreamOf(ctx));
		if (!outcome.ok) return { ...outcome, details: { receipt: wireResult<never>(outcome) } };
		onDreamChange?.(ctx);
		return {
			...outcome,
			details: {
				summary: {
					project: outcome.data.project,
					...(outcome.data.commit ? { commit: outcome.data.commit.slice(0, 8) } : {}),
					...(outcome.data.audit_error ? { auditError: outcome.data.audit_error } : {}),
				},
			},
		};
	}, DREAM_NAMESPACE, dreamEndRenderers, "deferred");
	return {
		dreamingProject: (ctx: ExtensionContext) => dreams.get(ctx.sessionManager.getSessionId())?.project,
	};
}
