/** Codex alone owns its hook bindings, window validation and native history. */
import { bindOperation, createNoteTools } from "../../mcp/operations.js";
import { createToolServer, runToolServer } from "../../mcp/server.js";
import type { Meta } from "../../mcp/server.js";
import type { HistoryContext } from "../../../src/history/corpus.js";
import { historyList, historyRead, historySearch, historySessions } from "../../../src/tools/history.js";
import { CodexIdentityError, notesIdentityFor, mcpPluginDataRoot, readBinding, rootSessionIdOf, safeThreadId, turnModel, type ThreadBinding } from "./identity.js";
import { readCodexHistory } from "../../../src/history/codex.js";
import { localHistoryCorpus } from "../../../src/history/local.js";
import { createStartStateReader } from "./state.js";
import { notesToolContext } from "../../../src/tools/notes-context.js";

type NativeFacts = { threadId: string; rootSessionId: string; currentWindowId?: string; currentWindowNumber?: number };

/** MCP metadata is the caller's claim; it must agree with the hook binding before any read. */
function metaFacts(meta: Record<string, unknown>, binding: ThreadBinding): { rootSessionId: string } {
	const rootSessionId = rootSessionIdOf(meta);
	if (binding.rootSessionId !== rootSessionId) {
		throw new CodexIdentityError("stale_thread_binding", "This thread's hook binding disagrees with Codex's current root session. Resume the thread once so its hooks rebind it; notesoup will not read or write through stale identity.");
	}
	const windowId = typeof meta.windowId === "string" && meta.windowId !== "" ? meta.windowId : undefined;
	if (windowId === undefined) throw new CodexIdentityError("missing_window", "Codex did not supply the current native window in MCP metadata; refusing to use a possibly stale binding.");
	const numberedId = binding.windowNumber === undefined ? undefined : `${binding.threadId}:${binding.windowNumber}`;
	if (binding.windowId !== windowId && numberedId !== windowId) throw new CodexIdentityError("stale_thread_binding", "This thread's hook binding belongs to a different native window. Resume or compact once so the SessionStart hook rebinds it; notesoup will not read or write through stale identity.");
	return { rootSessionId };
}

async function identityFor(meta: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<{ binding: ThreadBinding; rootSessionId: string; model: string }> {
	const threadId = safeThreadId(meta.threadId, "MCP threadId");
	const binding = await readBinding(mcpPluginDataRoot(env), threadId);
	const { rootSessionId } = metaFacts(meta, binding);
	return { binding, rootSessionId, model: turnModel(meta) };
}

/** The binding is only a cache: the transcript is the fact. Both notes and history must pass this. */
function verifyNativeFacts(binding: ThreadBinding, rootSessionId: string, native: NativeFacts): void {
	if (native.threadId !== binding.threadId) throw new CodexIdentityError("stale_native_state", "The native transcript belongs to a different thread than the hook binding; refusing to read or write through it.");
	if (native.rootSessionId !== binding.rootSessionId || native.rootSessionId !== rootSessionId) {
		throw new CodexIdentityError("stale_native_state", "The native transcript no longer matches this thread's root session; refusing to read or write mixed or stale identity.");
	}
	if (native.currentWindowId === undefined) throw new CodexIdentityError("missing_window", "The native transcript has no materialized current window; refusing to guess one.");
	if (native.currentWindowId !== binding.windowId || (binding.windowNumber !== undefined && native.currentWindowNumber !== binding.windowNumber)) {
		throw new CodexIdentityError("stale_native_state", "The native transcript advanced to a different window. Resume or compact once so the SessionStart hook rebinds it; notesoup will not read or write through stale identity.");
	}
}

function sameBinding(left: ThreadBinding, right: ThreadBinding): boolean {
	return left.version === right.version
		&& left.threadId === right.threadId
		&& left.rootSessionId === right.rootSessionId
		&& left.cwd === right.cwd
		&& left.agent === right.agent
		&& left.home === right.home
		&& left.transcriptPath === right.transcriptPath
		&& left.windowId === right.windowId
		&& left.windowNumber === right.windowNumber
		&& left.agentType === right.agentType;
}

async function readNative(binding: ThreadBinding, rootSessionId: string, read: () => Promise<Awaited<ReturnType<typeof readCodexHistory>> | NativeFacts>, meta: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<Awaited<ReturnType<typeof readCodexHistory>> | NativeFacts> {
	if (binding.transcriptPath === "") throw new CodexIdentityError("missing_transcript", "This thread's hook binding has no native transcript path; notes and history are unavailable until Codex materializes a transcript and the hook rebinds it.");
	const native = await read();
	verifyNativeFacts(binding, rootSessionId, native);
	// Native reads are asynchronous: a hook may have rebound this thread while we were
	// reading. Compare again before trusting either the cached binding or a mutation.
	const reread = await readBinding(mcpPluginDataRoot(env), binding.threadId);
	if (!sameBinding(binding, reread)) {
		throw new CodexIdentityError("stale_thread_binding", "This thread's hook binding changed while notesoup was reading native facts; retry once the new native window is settled.");
	}
	// The caller's metadata and the fresh binding must still agree after the await.
	metaFacts(meta, reread);
	verifyNativeFacts(reread, rootSessionId, native);
	return native;
}

function toolSet(env: NodeJS.ProcessEnv) {
	const readState = createStartStateReader();
	const sourceOf = (binding: ThreadBinding) => ({ transcriptPath: binding.transcriptPath, threadId: binding.threadId });
	const notes = async (meta: Meta) => {
		const { binding, rootSessionId, model } = await identityFor(meta, env);
		await readNative(binding, rootSessionId, () => readState(sourceOf(binding)), meta, env);
		return notesToolContext(notesIdentityFor(binding, model), binding.cwd);
	};
	const history = (alwaysCorpus = false) => async (meta: Meta, params: Record<string, unknown>): Promise<HistoryContext> => {
		const { binding, rootSessionId } = await identityFor(meta, env);
		const current = async () => (await readNative(binding, rootSessionId, () => readCodexHistory(sourceOf(binding)), meta, env) as Awaited<ReturnType<typeof readCodexHistory>>).projection;
		if (!alwaysCorpus && params.session === undefined) return current();
		await readNative(binding, rootSessionId, () => readState(sourceOf(binding)), meta, env);
		return { current, cwd: binding.cwd, corpus: localHistoryCorpus({ env, current: { harness: "codex", id: binding.threadId, load: async () => ({ projection: await current() }) } }) };
	};
	return {
		name: "notesoup",
		...createNoteTools(
			notes,
			[
				bindOperation(historySessions, history(true)),
				bindOperation(historyList, history()),
				bindOperation(historySearch, history()),
				bindOperation(historyRead, history()),
			],
			"codex_error",
		),
	};
}

export const createServer = (env: NodeJS.ProcessEnv = process.env) => createToolServer(toolSet(env));
export const runMcp = (env: NodeJS.ProcessEnv = process.env) => runToolServer(toolSet(env));
