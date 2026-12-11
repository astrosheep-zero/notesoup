import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SystemMessage, Tool, ToolReference } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { estimateContextTokens } from "./estimate.js";
import { convertToLlm, type CustomEntry, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { BOOT_TYPE, CONTINUATION_TYPE, ENABLED_TYPE, MANUAL_WIPE_TYPE, MARKER_TYPE, RESET_LAST_WORD_TYPE, RESET_MARKER_TYPE, TURNOVER_TRIGGER_TYPE, WARNING_TYPE } from "./entries.js";
import type { ResetOrigin } from "../../src/budget/text.js";
import { NOTES_PROTOCOL_OPEN_TAG, NOTES_PROTOCOL_CLOSE_TAG, WINDOW_IDENTITY_OPEN_TAG, WINDOW_IDENTITY_CLOSE_TAG } from "../../src/boot/text.js";
import type { SessionReader } from "./session-reader.js";

export type WindowMarkerData = { readonly windowId: string; readonly origin?: ResetOrigin; readonly betweenTurns?: boolean };
export type WindowMarker = CustomEntry<WindowMarkerData> & { data: WindowMarkerData };

export function isWindowMarker(entry: SessionEntry): entry is WindowMarker {
	return entry.type === "custom" && entry.customType === RESET_MARKER_TYPE &&
		typeof entry.data === "object" && entry.data !== null &&
		typeof (entry.data as { windowId?: unknown }).windowId === "string" &&
		(entry.data as { windowId: string }).windowId.length > 0;
}

/**
 * The origin a marker records for missing-tail repair. A marker written before the fact was
 * carried, or with an unreadable one, was the model's own reset.
 */
export function markerResetOrigin(marker: WindowMarker): ResetOrigin {
	return marker.data.origin === "forced" ? "forced" : "normal";
}

function lastWindowMarker(entries: readonly SessionEntry[]): WindowMarker | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry && isWindowMarker(entry)) return entry;
	}
	return undefined;
}

/** Branch entries after the latest compaction, or the full branch before any compaction. */
export function activeBranchTail(branch: readonly SessionEntry[]): readonly SessionEntry[] {
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i]?.type === "compaction") return branch.slice(i + 1);
	}
	return branch;
}

/** Only a reset marker still ahead of any later native compaction owns the active projection boundary. */
export function currentReset(ctx: SessionReader): WindowMarker | undefined {
	return lastWindowMarker(activeBranchTail(ctx.sessionManager.getBranch()));
}

/** The explicit `/notesoup on|off|reset` choice for this branch, or undefined when never chosen. */
export function sessionEnabled(branch: readonly SessionEntry[]): boolean | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== "custom" || entry.customType !== ENABLED_TYPE) continue;
		const data = entry.data;
		if (typeof data !== "object" || data === null) continue;
		const enabled = (data as { enabled?: unknown }).enabled;
		if (enabled === true) return true;
		if (enabled === false) return false;
		if (enabled === null) return undefined;
		// Malformed data: keep scanning for an older readable choice.
	}
	return undefined;
}

/**
 * Whether pi-souls reports a mode (`naked` or restricted `tools` `"none"`/`"rw"`) that disables
 * notesoup by default. Ask the loaded pi-souls extension synchronously first; when absent,
 * read its durable entries (`pi-souls:naked`, `pi-souls:tools`).
 */
function isDisabledByPiSouls(
	pi: { events?: { emit(channel: string, data: unknown): void } },
	branch: readonly SessionEntry[],
): boolean {
	const query: { branch: readonly SessionEntry[]; naked?: boolean; tools?: string | null } = { branch };
	pi.events?.emit("pi-souls:state", query);
	if (query.naked === true || query.tools === "none" || query.tools === "rw") return true;
	const checkDurable = (customType: string, disabled: (data: Record<string, unknown>) => boolean | undefined): boolean => {
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type !== "custom" || entry.customType !== customType) continue;
			if (typeof entry.data !== "object" || entry.data === null) continue;
			const result = disabled(entry.data as Record<string, unknown>);
			if (result !== undefined) return result;
		}
		return false;
	};
	const nakedDisabled = typeof query.naked === "boolean"
		? false
		: checkDurable("pi-souls:naked", (data) => data.naked === true ? true : data.naked === false || data.naked === null ? false : undefined);
	if (nakedDisabled) return true;
	return query.tools !== undefined
		? false
		: checkDurable("pi-souls:tools", (data) =>
			data.tools === "none" || data.tools === "rw" ? true
				: data.tools === null ? false : undefined);
}

/** Explicit branch choice wins; otherwise the CLI flag and naked/restricted-tools pi-souls runs disable. */
export function isNotesoupEnabled(
	pi: { getFlag?(name: string): unknown; events?: { emit(channel: string, data: unknown): void } },
	ctx: SessionReader,
): boolean {
	const branch = ctx.sessionManager.getBranch();
	const explicit = sessionEnabled(branch);
	if (explicit !== undefined) return explicit;
	return pi.getFlag?.("no-notesoup") !== true && !isDisabledByPiSouls(pi, branch);
}

/** A reset is checkpoint-backed only when its marker directly follows a native compaction. */
export function isCheckpointBackedReset(ctx: SessionReader, marker = currentReset(ctx)): boolean {
	if (!marker?.parentId) return false;
	const branch = ctx.sessionManager.getBranch();
	const markerIndex = branch.findIndex((entry) => entry.id === marker.id);
	const checkpoint = branch[markerIndex - 1];
	return markerIndex > 0 && checkpoint?.id === marker.parentId && checkpoint.type === "compaction" &&
		checkpoint.summary === "" && checkpoint.firstKeptEntryId === checkpoint.id;
}

/** Mint the durable identity of a session's root history window. */
export function rootWindowId(sessionId: string): string {
	return `pcw:${sessionId.slice(0, 8)}:root`;
}

/** Persisted messages in the active window segment, excluding earlier windows and compacted prefixes. */
export function hasWindowMessage(ctx: SessionReader, customType: string): boolean {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (!entry) continue;
		if (isWindowMarker(entry) || entry.type === "compaction") break;
		if (entry.type === "custom_message" && entry.customType === customType) return true;
	}
	return false;
}

/** The root or latest durable window identity on the active branch, matching history windows. */
export function currentWindowId(ctx: SessionReader): string {
	return lastWindowMarker(ctx.sessionManager.getBranch())?.data.windowId ?? rootWindowId(ctx.sessionManager.getSessionId());
}

/** The durable window active just before the marker: the last earlier marker, else the root window. */
export function previousWindowId(ctx: SessionReader, markerId: string): string {
	let previousId = rootWindowId(ctx.sessionManager.getSessionId());
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.id === markerId) break;
		if (isWindowMarker(entry)) previousId = entry.data.windowId;
	}
	return previousId;
}

function hasWindowId(details: unknown, windowId: string): boolean {
	return typeof details === "object" && details !== null &&
		typeof (details as { windowId?: unknown }).windowId === "string" &&
		(details as { windowId: string }).windowId === windowId;
}

/**
 * An entry that cannot appear between a reset marker and its boot/continuation without
 * breaking the closed reset shape. Shared so confirmation and repair cannot drift apart.
 */
export function isForeignResetTailEntry(entry: SessionEntry): boolean {
	return isWindowMarker(entry) || entry.type === "message" || entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary";
}

/** Match a provider-facing boot message, optionally by window identity. */
export function isWindowBoot(message: AgentMessage, windowId?: string): boolean {
	return message.role === "custom" && message.customType === BOOT_TYPE && (windowId === undefined || hasWindowId(message.details, windowId));
}

/** Match a persisted boot entry by raw identity, even when a later edit hides it from projection. */
export function isWindowBootEntry(entry: SessionEntry, windowId: string): boolean {
	return entry.type === "custom_message" && entry.customType === BOOT_TYPE && hasWindowId(entry.details, windowId);
}

/** Strip only the old boot's leading teaching blocks, never tags quoted inside its notes. */
function withoutBootTeaching(message: AgentMessage): AgentMessage {
	if (message.role !== "custom" || typeof message.content !== "string" || !message.content.startsWith(`${WINDOW_IDENTITY_OPEN_TAG}\n`)) return message;
	const identityEnd = message.content.indexOf(`\n${WINDOW_IDENTITY_CLOSE_TAG}\n\n`);
	if (identityEnd < 0) return message;
	const start = identityEnd + `\n${WINDOW_IDENTITY_CLOSE_TAG}\n\n`.length;
	let rest = message.content.slice(start);
	for (const [open, close] of [[NOTES_PROTOCOL_OPEN_TAG, NOTES_PROTOCOL_CLOSE_TAG], ["<notesoup:maps>", "</notesoup:maps>"]]) {
		if (!rest.startsWith(`${open}\n`)) return message;
		const end = rest.indexOf(`\n${close}\n\n`);
		if (end < 0) return message;
		rest = rest.slice(end + `\n${close}\n\n`.length);
	}
	if (!rest.startsWith("YOUR NOTES\n──────────\n")) return message;
	return { ...message, content: message.content.slice(0, start) + rest };
}

/**
 * The durable marker selects a boot message by identity, never by wall-clock time.
 * The boot is the first conversation message of the window. Folding only its prefix
 * preserves later prompt/tool patches in place, including their cacheable ordering.
 */
export function projectWindow(messages: AgentMessage[], windowId: string): AgentMessage[] {
	const cut = messages.findIndex((message) => isWindowBoot(message, windowId));
	if (cut < 0) throw new Error(`Missing boot for context window ${windowId}`);
	const head = getCurrentSystemMessage(messages.slice(0, cut));
	const suffix = messages.slice(cut);
	suffix[0] = withoutBootTeaching(suffix[0]!);
	return head ? [head, ...suffix] : suffix;
}

/**
 * Root windows are not reset boundaries. A forked session can copy a root boot whose
 * details name the source session; refresh that boot in-place in the provider projection
 * while retaining every user/assistant/tool message from the copied root transcript.
 */
export function projectRootWindow(messages: AgentMessage[], windowId: string): AgentMessage[] {
	const matching = messages.filter((message) => isWindowBoot(message, windowId));
	if (matching.length === 0) return messages;
	const activeBoot = withoutBootTeaching(matching[matching.length - 1]!);
	const firstBoot = messages.findIndex((message) => isWindowBoot(message));
	const withoutBoots = messages.filter((message) => !isWindowBoot(message));
	return [...withoutBoots.slice(0, firstBoot), activeBoot, ...withoutBoots.slice(firstBoot)];
}

/** Every tool the notesoup extension registers. */
export const NOTESOUP_TOOL_NAMES: ReadonlySet<string> = new Set([
	"empty_brain",
	"get_context_remaining",
	"notes_write",
	"notes_update",
	"notes_read",
	"notes_list",
	"dream_begin",
	"dream_forget",
	"dream_end",
	"history_sessions",
	"history_list",
	"history_search",
	"history_read",
]);

const NOTESOUP_MESSAGE_TYPES: ReadonlySet<string> = new Set([
	BOOT_TYPE,
	"notesoup/guidance", // Legacy first-tier reminder persisted by earlier versions.
	WARNING_TYPE,
	MANUAL_WIPE_TYPE,
	TURNOVER_TRIGGER_TYPE,
	CONTINUATION_TYPE,
	RESET_LAST_WORD_TYPE,
	MARKER_TYPE,
]);

function normalizedPath(path: string): string {
	try { return realpathSync(path); }
	catch { return resolve(path); }
}

/** Whether a skill file lives under notesoup's own `skills/` roots (symlink-resolved). */
export function isNotesoupSkillPath(filePath: string, skillRoots: readonly string[] = []): boolean {
	if (!filePath || skillRoots.length === 0) return false;
	const candidate = normalizedPath(filePath);
	return skillRoots.some((root) => {
		const base = normalizedPath(root);
		return candidate === base || candidate.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
	});
}

const NOTESOUP_NAMESPACE_NAMES: ReadonlySet<string> = new Set(["notes", "history", "dream"]);

/** Drop notesoup's tools and namespaces from Pi's `<codemode>` section; undefined when empty. */
function stripNotesoupCodemodeSection(text: string): string | undefined {
	const wrapped = /^<codemode>\n([\s\S]*)\n<\/codemode>$/.exec(text);
	const body = wrapped ? wrapped[1]! : text;
	const lines = body.split("\n");
	const out: string[] = [];
	let inFence = false;
	let skippingDecl = false;
	let skippingNamespace = false;
	let namespaceHeaderIndex = -1;
	let keptNamespaces = 0;

	for (const line of lines) {
		if (/^```/.test(line)) {
			inFence = !inFence;
			if (!skippingDecl && !skippingNamespace) out.push(line);
			continue;
		}
		if (!inFence) {
			const heading = /^### `([^`]+)`(?: \(`([^`]+)`\))?$/.exec(line);
			if (heading) {
				skippingDecl = skippingNamespace || NOTESOUP_TOOL_NAMES.has(heading[1]!) || (heading[2] !== undefined && NOTESOUP_TOOL_NAMES.has(heading[2]));
				if (!skippingDecl) out.push(line);
				continue;
			}
			if (line.startsWith("Tools scripts can call: ")) {
				skippingDecl = false;
				const kept = line.slice("Tools scripts can call: ".length).split(", ").filter((name) => name && !NOTESOUP_TOOL_NAMES.has(name));
				if (kept.length > 0) out.push(`Tools scripts can call: ${kept.join(", ")}`);
				continue;
			}
			if (line.startsWith("Namespaces of tools scripts can call")) {
				skippingDecl = false;
				skippingNamespace = false;
				namespaceHeaderIndex = out.length;
				out.push(line);
				continue;
			}
			if (namespaceHeaderIndex !== -1) {
				const ns = /^- ([^:\s]+)(?::|$)/.exec(line);
				if (ns) {
					skippingDecl = false;
					skippingNamespace = NOTESOUP_NAMESPACE_NAMES.has(ns[1]!);
					if (!skippingNamespace) {
						keptNamespaces++;
						out.push(line);
					}
					continue;
				}
			}
		}
		if (skippingDecl || skippingNamespace) continue;
		out.push(line);
	}

	if (namespaceHeaderIndex !== -1 && keptNamespaces === 0) out.splice(namespaceHeaderIndex, 1);
	const cleaned = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	if (!cleaned) return undefined;
	return wrapped ? `<codemode>\n${cleaned}\n</codemode>` : cleaned;
}

function stripSectionDelta(
	sections: Record<string, string | null>,
	key: string,
	previous: string | undefined,
	clean: (text: string) => string | undefined,
): string | undefined {
	const value = sections[key];
	if (typeof value === "string") {
		const cleaned = clean(value);
		if (cleaned === undefined) {
			if (previous !== undefined) {
				sections[key] = null;
				return undefined;
			}
			delete sections[key];
			return previous;
		}
		if (cleaned === previous) {
			delete sections[key];
			return previous;
		}
		sections[key] = cleaned;
		return cleaned;
	}
	if (value === null) {
		if (previous === undefined) delete sections[key];
		return undefined;
	}
	return previous;
}

/** Drop notesoup's own `<skill>` blocks; undefined when no skill block survives. */
function stripNotesoupSkillBlocks(text: string, skillRoots: readonly string[]): string | undefined {
	const stripped = text.replace(/^[ \t]*<skill>[\s\S]*?<\/skill>[ \t]*$\n?/gm, (block) => {
		const location = /<location>([\s\S]*?)<\/location>/.exec(block)?.[1]?.trim();
		return location !== undefined && isNotesoupSkillPath(location, skillRoots) ? "" : block;
	});
	if (!/<skill>/.test(stripped)) return undefined;
	return stripped.replace(/\n{3,}/g, "\n\n");
}

function isEmptyContent(content: string | readonly unknown[]): boolean {
	return content === "" || (Array.isArray(content) && content.length === 0);
}

/**
 * Provider projection for `/notesoup off`: erase this extension's custom messages, teaching
 * sections, skills and tool declarations so a disabled session looks like a plain Pi session.
 * `CARRIED_INPUT_TYPE` survives because it is the human's withheld input, not notesoup state.
 */
export function stripNotesoupProjection(messages: AgentMessage[], skillRoots: readonly string[] = []): AgentMessage[] {
	const result: AgentMessage[] = [];
	let seenSystem = false;
	let previousSkills: string | undefined;
	let previousCodemode: string | undefined;
	for (const message of messages) {
		if (message.role === "custom") {
			if (NOTESOUP_MESSAGE_TYPES.has(message.customType)) continue;
			result.push(message);
			continue;
		}
		if (message.role !== "system") {
			result.push(message);
			continue;
		}

		const cloned: SystemMessage = { ...message };
		if (message.toolsAdded) {
			const kept: Tool[] = message.toolsAdded.filter((tool) => !NOTESOUP_TOOL_NAMES.has(tool.name));
			if (kept.length === 0) delete cloned.toolsAdded;
			else cloned.toolsAdded = kept;
		}
		if (message.toolsRemoved) {
			const kept: ToolReference[] = message.toolsRemoved.filter((tool) => !NOTESOUP_TOOL_NAMES.has(tool.name));
			if (kept.length === 0) delete cloned.toolsRemoved;
			else cloned.toolsRemoved = kept;
		}

		let sections: Record<string, string | null> | undefined;
		if (message.sections) {
			sections = { ...message.sections };
			delete sections.notesoup_tools;
			delete sections.notesoup_protocol;
			previousSkills = stripSectionDelta(sections, "skills", previousSkills, (text) => stripNotesoupSkillBlocks(text, skillRoots));
			previousCodemode = stripSectionDelta(sections, "codemode", previousCodemode, stripNotesoupCodemodeSection);
			if (Object.keys(sections).length === 0) delete cloned.sections;
			else cloned.sections = sections;
		}

		const hasTools = Boolean(cloned.toolsAdded?.length || cloned.toolsRemoved?.length);
		if (seenSystem && isEmptyContent(cloned.content) && !hasTools && cloned.sections === undefined) continue;
		result.push(cloned);
		seenSystem = true;
	}
	return result;
}

/** Usage for the selected window, excluding provider usage recorded before its marker. */
export function windowUsage(ctx: Pick<ExtensionContext, "sessionManager" | "getContextUsage" | "model">) {
	const reset = currentReset(ctx);
	// Native checkpoints already cut the active projection and Pi invalidates usage
	// after context edits. Preserve that authority, including unknown/unavailable usage.
	if (!reset || isCheckpointBackedReset(ctx, reset)) return ctx.getContextUsage();
	const contextWindow = ctx.model?.contextWindow ?? ctx.getContextUsage()?.contextWindow;
	if (!contextWindow) return undefined;
	const windowId = reset.data.windowId;
	try {
		const projection = ctx.sessionManager.buildSessionProjection();
		const branch = ctx.sessionManager.getBranch();
		let invalidatedThrough = -1;
		for (let i = branch.length - 1; i >= 0; i--) {
			if (branch[i].type === "context_edit" || branch[i].type === "compaction") {
				invalidatedThrough = i;
				break;
			}
		}
		const staleIds = new Set(branch.slice(0, invalidatedThrough + 1).map((entry) => entry.id));
		const staleMessages = new Set(projection.entries
			.filter((entry) => staleIds.has(entry.sourceEntry.id))
			.flatMap((entry) => entry.messages));
		// Legacy marker-only windows still need slicing. Edits preserve assistant metadata,
		// so clear stale usage only in this estimate, never in the persisted projection.
		const messages = projectWindow(projection.messages, windowId).map((message) =>
			message.role === "assistant" && staleMessages.has(message)
				? { ...message, usage: { ...message.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } }
				: message);
		const { tokens } = estimateContextTokens(convertToLlm(messages));
		return { tokens, contextWindow, percent: tokens / contextWindow * 100 };
	} catch {
		// A marker can be durable before its boot when a process stops between the two
		// public writes. Startup/tree repair will append the missing boot; until then the
		// budget hook must not turn a recoverable partial append into a swallowed error.
		return undefined;
	}
}
