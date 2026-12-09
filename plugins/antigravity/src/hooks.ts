import { renderBootContext } from "../../../src/boot/render.js";
import { loadNotesSnapshot } from "../../../src/boot/snapshot.js";
import { DEFAULT_BOOT_TOOL_NAMES, MAPS_BLOCK, renderProtocolBlock } from "../../../src/boot/text.js";
import { AntigravityIdentityError, bindingFromHook, contextForBinding, invalidateBinding, readBinding, writeBinding, type ConversationBinding } from "./identity.js";

const TOOLS = {
	...DEFAULT_BOOT_TOOL_NAMES,
	historySentence: "Notesoup has no native Antigravity current-session history; record important details from this conversation in notes. You can still use `history_*` with an explicit `session` selector (such as `*`, `pi:<id>`, `claude:<id>`, or `codex:<id>`) to read or search other local sessions.",
	budgetParagraph: "Notesoup has no Antigravity context-budget or reset tool. The host manages its own conversation context; this plugin does not promise recovery after native context compaction.",
};
const MAX_BOOT_BYTES = 128 * 1024;

type InjectedStep = { systemMessage: { systemMessage: string } } | { userMessage: string } | { errorMessage: { userMessage: string } };
type HookOutput = { injectSteps?: InjectedStep[]; terminationBehavior?: "terminate" };
function inject(message: string): HookOutput { return { injectSteps: [{ systemMessage: { systemMessage: message } }] }; }

/** PreInvocation is the host's model boundary, for both a new conversation and subsequent invocations. */
export async function preInvocation(payload: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): Promise<HookOutput> {
	let binding: ConversationBinding;
	try {
		if (payload.hookEventName !== "PreInvocation") throw new Error("Unexpected hook event.");
		binding = bindingFromHook(payload, env);
		const existing = await readBinding(env, binding.conversationId);
		if (existing && ((existing.rootConversationId !== undefined && binding.rootConversationId !== undefined && existing.rootConversationId !== binding.rootConversationId) || (existing.parentConversationId !== undefined && binding.parentConversationId !== undefined && existing.parentConversationId !== binding.parentConversationId))) throw new Error("Conversation ancestry changed; refusing to overwrite an existing binding.");
		// Retain known ancestry through later hooks that omit these optional fields.
		binding = { ...binding, bootEmitted: existing?.bootEmitted ?? false, ...(existing?.rootConversationId === undefined ? {} : { rootConversationId: existing.rootConversationId }), ...(existing?.parentConversationId === undefined ? {} : { parentConversationId: existing.parentConversationId }) };
		await writeBinding(env, binding);
	} catch (error) {
		if (!(error instanceof AntigravityIdentityError && error.code === "mismatched_home")) await invalidateBinding(env, payload.conversationId).catch(() => {});
		// Never let a failed identity refresh continue the invocation with an older model/cwd.
		return { injectSteps: [{ errorMessage: { userMessage: `Notesoup: could not establish this invocation (${error instanceof Error ? error.message : String(error)}).` } }], terminationBehavior: "terminate" };
	}
	// The first PreInvocation is a model boundary for both root and child conversations.
	if (binding.bootEmitted) return {};
	try {
		const { identity } = contextForBinding(binding);
		const notes = await loadNotesSnapshot(identity, Date.now());
		const protocol = `${renderProtocolBlock(TOOLS, identity.agent)}\n\n${MAPS_BLOCK}`;
		const boot = renderBootContext({
			agentName: identity.agent, modelName: binding.model, notes, tools: TOOLS,
			tree: { trunk: `Antigravity conversation ${binding.conversationId}`, windows: [{ shortName: "conversation", isCurrent: true }] },
		});
		if (Buffer.byteLength(protocol + boot, "utf8") > MAX_BOOT_BYTES) throw new Error("Boot exceeds 128 KiB; slim the pinned notes. No partial boot was injected.");
		await writeBinding(env, { ...binding, bootEmitted: true });
		return { injectSteps: [{ systemMessage: { systemMessage: protocol } }, { userMessage: boot }] };
	} catch (error) {
		// Do not place diagnostics derived from note contents into a trusted message.
		process.stderr.write(`notesoup: boot failed: ${error instanceof Error ? error.message : String(error)}\n`);
		return inject("Notesoup: could not render the notes boot. No partial boot was injected; use notes_list to inspect the library.");
	}
}
