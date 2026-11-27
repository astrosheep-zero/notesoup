import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { projectKey, slugify, snapshotNotesIdentity } from "../../../src/notes/index.js";
import { NAMELESS_AGENT } from "../../../src/boot/text.js";
import { notesToolContext, type NotesToolContext } from "../../../src/tools/notes-context.js";

const PREFIX = "antigravity.google/";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export class AntigravityIdentityError extends Error {
	constructor(readonly code: string, message: string) { super(message); }
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function conversationId(value: unknown): string {
	if (typeof value !== "string" || !UUID.test(value)) throw new AntigravityIdentityError("invalid_conversation", "Antigravity did not supply a valid native conversation ID.");
	return value;
}

function modelName(value: unknown): string {
	const id = text(value)?.split("/").pop();
	if (!id || !/[a-z0-9]/i.test(id) || /^(?:auto|default)$/i.test(id)) throw new AntigravityIdentityError("missing_model", "The Antigravity hook did not name a concrete model; select a specific model before using Notesoup.");
	return slugify(id);
}

function absolute(value: unknown, field: string): string {
	if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) throw new AntigravityIdentityError("invalid_identity", `Antigravity ${field} is not an absolute path.`);
	return resolve(value);
}

export function notesHome(env: NodeJS.ProcessEnv): string {
	return env.NOTESOUP_HOME === undefined ? join(homedir(), ".agents", "notes") : absolute(env.NOTESOUP_HOME, "NOTESOUP_HOME");
}

export type ConversationBinding = Readonly<{
	conversationId: string;
	rootConversationId?: string;
	parentConversationId?: string;
	cwd: string;
	model: string;
	/** Absent in many native hooks, including 1.5.17's dynamically defined subagents. */
	agent?: string;
	home: string;
	bootEmitted: boolean;
}>;

export function bindingFromHook(payload: Record<string, unknown>, env: NodeJS.ProcessEnv): ConversationBinding {
	const id = conversationId(payload.conversationId);
	const parent = text(payload.parentConversationId);
	const root = text(payload.rootConversationId);
	if (parent !== undefined) conversationId(parent);
	if (root !== undefined) conversationId(root);
	if (parent === id || (root === id && parent !== undefined)) throw new AntigravityIdentityError("invalid_identity", "The Antigravity hook's conversation ancestry is inconsistent.");
	const agent = text(payload.agentName);
	return {
		conversationId: id, ...(root === undefined ? {} : { rootConversationId: root }), ...(parent === undefined ? {} : { parentConversationId: parent }),
		cwd: absolute(payload.cwd, "hook cwd"), model: modelName(payload.modelName),
		...(agent === undefined ? {} : { agent: slugify(agent) }), home: notesHome(env), bootEmitted: false,
	};
}

function bindingPath(env: NodeJS.ProcessEnv, id: string): string {
	return join(absolute(env.PLUGIN_DATA, "PLUGIN_DATA"), "conversations", `${conversationId(id)}.json`);
}

export function contextForBinding(binding: ConversationBinding, agent = binding.agent ?? NAMELESS_AGENT): NotesToolContext {
	return notesToolContext(snapshotNotesIdentity({
		home: binding.home, sessionId: binding.conversationId, projectKey: projectKey(binding.cwd, binding.home),
		agent, model: binding.model,
	}), binding.cwd);
}

export async function readBinding(env: NodeJS.ProcessEnv, id: string): Promise<ConversationBinding | undefined> {
	let content: string;
	try { content = await readFile(bindingPath(env, id), "utf8"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const row: ConversationBinding = JSON.parse(content);
	if (!row || row.conversationId !== id || typeof row.bootEmitted !== "boolean" || typeof row.model !== "string" || slugify(row.model) !== row.model ||
		(row.agent !== undefined && (typeof row.agent !== "string" || slugify(row.agent) !== row.agent))) throw new AntigravityIdentityError("invalid_binding", "Antigravity's saved conversation binding is invalid.");
	if (row.rootConversationId !== undefined) conversationId(row.rootConversationId);
	if (row.parentConversationId !== undefined) conversationId(row.parentConversationId);
	if (row.parentConversationId === id || (row.rootConversationId === id && row.parentConversationId !== undefined)) throw new AntigravityIdentityError("invalid_binding", "Antigravity's saved conversation ancestry is inconsistent.");
	absolute(row.cwd, "saved cwd");
	if (absolute(row.home, "saved notes home") !== notesHome(env)) throw new AntigravityIdentityError("mismatched_home", "The conversation binding belongs to another NOTESOUP_HOME. Start a new conversation with the intended home.");
	return row;
}

export async function writeBinding(env: NodeJS.ProcessEnv, binding: ConversationBinding): Promise<void> {
	const path = bindingPath(env, binding.conversationId);
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, `${JSON.stringify(binding)}\n`, { mode: 0o600 });
		await rename(temp, path);
	} finally { await unlink(temp).catch(() => {}); }
}

/** A hook lacking current model/cwd facts must not leave a usable older binding. */
export async function invalidateBinding(env: NodeJS.ProcessEnv, id: unknown): Promise<void> {
	try { await unlink(bindingPath(env, conversationId(id))); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

/** Never fall back to root ID, MCP process cwd, a previous call, or model-supplied arguments. */
export async function resolveContext(meta: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): Promise<NotesToolContext> {
	const id = conversationId(meta[`${PREFIX}conversation_id`]);
	const root = conversationId(meta[`${PREFIX}root_conversation_id`]);
	const binding = await readBinding(env, id);
	if (!binding) throw new AntigravityIdentityError("unknown_conversation", "No Notesoup hook binding exists for this Antigravity conversation. Enable the plugin hooks and start a model invocation in this conversation.");
	const parent = text(meta[`${PREFIX}parent_conversation_id`]);
	const agent = text(meta[`${PREFIX}agent_name`]);
	if (parent !== undefined) conversationId(parent);
	if ((binding.rootConversationId !== undefined && binding.rootConversationId !== root) ||
		(binding.parentConversationId !== undefined && parent !== undefined && parent !== binding.parentConversationId) ||
		(binding.agent !== undefined && agent !== undefined && slugify(agent) !== binding.agent) || parent === id || (parent !== undefined && root === id)) {
		throw new AntigravityIdentityError("mismatched_conversation", "The Antigravity call disagrees with its own hook identity; no notes were accessed.");
	}
	return contextForBinding(binding, agent === undefined ? binding.agent : slugify(agent));
}
