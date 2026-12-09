import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resetBoundaryCommitted } from "./reset/committed.js";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { VERSION, defineTool, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { registerBudget } from "./budget.js";
import { DREAM_NAMESPACE, HISTORY_NAMESPACE, NOTES_NAMESPACE, output } from "./tool-result.js";
import { emptyBrainRenderers } from "./ui/tools.js";
import { activeBranchTail, currentReset, currentWindowId, isCheckpointBackedReset, isNotesoupEnabled, isNotesoupSkillPath, isWindowBoot, isWindowBootEntry, isWindowMarker, markerResetOrigin, projectRootWindow, projectWindow, stripNotesoupProjection, type WindowMarker } from "./window.js";
import { registerResetLifecycle } from "./reset/lifecycle.js";
import { buildResetDrafts, LAST_WORD_ADVERTISED_CHARS, MAX_LAST_WORD_CHARS, repairResetTail, sanitizeLastWord } from "./reset/artifacts.js";
import { BOOT_TYPE, ENABLED_TYPE, MANUAL_WIPE_TYPE, TURNOVER_TRIGGER_TYPE } from "./entries.js";
import { commandWarningContent, PI_PRE_RESET_HINTS } from "./text.js";
import { DEFAULT_BOOT_TOOL_NAMES, MAPS_BLOCK, renderProtocolBlock } from "../../src/boot/text.js";
import { agentSlug } from "./notes/adapter.js";
import { appendBootSummary, buildBootMessage, sendBoot, type BootMessage, type IncompleteNotesNotifier } from "./boot.js";
import type { BootNotesSummary } from "../../src/boot/render.js";
import { maybeSendMarker } from "./marker.js";
import { nextHistorySeq } from "./history.js";
import { errorMessage } from "../../src/error-message.js";
import { parseContextCap } from "../../src/budget/cap.js";
import type { SessionReader } from "./session-reader.js";

function readPackageVersion(): string {
	for (const up of ["../../package.json", "../../../package.json"]) {
		try { const { version } = JSON.parse(readFileSync(new URL(up, import.meta.url), "utf8")) as { version?: string }; if (version) return version; }
		catch { /* try the next candidate */ }
	}
	return "dev";
}

const buildLabel = `v${readPackageVersion()}`;
const notesoupTools = [NOTES_NAMESPACE, HISTORY_NAMESPACE, DREAM_NAMESPACE]
	.map(({ name, description }) => `${name}: ${description}`)
	.join("\n") + "\nDiscover deferred tools through codemode or tool_search when available.";

function branchHasWindowMarker(ctx: ExtensionContext, fromId?: string): boolean {
	return ctx.sessionManager.getBranch(fromId).some((entry) => isWindowMarker(entry));
}

/**
 * Resolve notesoup's own `skills/` directory in both layouts: direct TypeScript source
 * (`plugins/pi/runtime.ts`) and the compiled package (`dist/plugins/pi/runtime.js`).
 */
function resolveNotesoupSkillDirs(): string[] {
	const dirs = new Set<string>();
	for (const candidate of ["../../skills", "../../../skills"]) {
		try {
			const path = fileURLToPath(new URL(candidate, import.meta.url));
			if (existsSync(path)) dirs.add(realpathSync(path));
		} catch { /* not a source or compiled layout */ }
	}
	return [...dirs];
}

const notesoupSkillDirs = resolveNotesoupSkillDirs();

/** Register the context-window runtime and its context-owned commands/tools. */
export function registerContext(pi: ExtensionAPI, settingsManager?: SettingsManager, onStatusChange?: (ctx: ExtensionContext) => void) {
	pi.registerFlag("no-notesoup", { description: "Start with notesoup off (/notesoup on overrides)", type: "boolean", default: false });
	const isEnabled = (ctx: SessionReader) => isNotesoupEnabled(pi, ctx);
	let lifecycleGeneration = 0;
	let missingBootNotice: string | undefined;
	const incompleteNotesNotified = new Set<string>();
	const pendingResetNotices = new Set<string>();
	const pendingResetSummaries = new Map<string, BootNotesSummary>();
	// Announce only a fully committed reset (marker + matching boot + continuation), not a
	// reset request or a partial boot repair.
	const notifyCommittedResets = (ctx: ExtensionContext, addedWindowId?: string) => {
		if (addedWindowId) pendingResetNotices.add(addedWindowId);
		if (pendingResetNotices.size === 0) return;
		const branch = ctx.sessionManager.getBranch();
		for (const windowId of pendingResetNotices) {
			const marker = branch.find((entry): entry is WindowMarker => isWindowMarker(entry) && entry.data.windowId === windowId);
			if (!marker || !isCheckpointBackedReset(ctx, marker) || !resetBoundaryCommitted(ctx, marker.id, windowId)) continue;
			pendingResetNotices.delete(windowId);
			const summary = pendingResetSummaries.get(windowId);
			if (summary) {
				pendingResetSummaries.delete(windowId);
				appendBootSummary(pi, summary);
			}
			if (markerResetOrigin(marker) === "forced" && !marker.data.betweenTurns) ctx.ui.notify("🥣 Brain forcibly emptied: overflow", "warning");
		}
	};
	/** Complete a reset tail that a previous process left half-written. */
	const ensureResetRepair = async (ctx: ExtensionContext, isCurrent: () => boolean): Promise<void> => {
		const reset = currentReset(ctx);
		if (!reset) return;
		const sessionId = ctx.sessionManager.getSessionId();
		const windowId = reset.data.windowId;
		const stillCurrent = () => isCurrent() && ctx.signal?.aborted !== true &&
			ctx.sessionManager.getSessionId() === sessionId && currentWindowId(ctx) === windowId;
		await repairResetTail(pi, ctx, reset, notifyIncompleteNotes, stillCurrent);
	};
	/** Root windows (or windows after a native compaction while off) boot lazily before the first provider-facing turn. */
	const buildLazyBoot = async (ctx: ExtensionContext, isCurrent: () => boolean): Promise<BootMessage | undefined> => {
		if (currentReset(ctx)) return undefined;
		const sessionId = ctx.sessionManager.getSessionId();
		const windowId = currentWindowId(ctx);
		const hasBoot = () =>
			activeBranchTail(ctx.sessionManager.getBranch()).some((entry) => isWindowBootEntry(entry, windowId)) ||
			ctx.sessionManager.buildSessionProjection().messages.some((message) => isWindowBoot(message, windowId));
		if (hasBoot()) return undefined;
		const stillCurrent = () => isCurrent() && ctx.signal?.aborted !== true &&
			ctx.sessionManager.getSessionId() === sessionId && currentWindowId(ctx) === windowId && !currentReset(ctx);
		const boot = await buildBootMessage(ctx, windowId, nextHistorySeq(ctx), notifyIncompleteNotes, stillCurrent);
		if (!stillCurrent() || hasBoot()) return undefined;
		return boot;
	};
	pi.on("before_agent_start", async (event, ctx) => {
		if (!isEnabled(ctx)) {
			event.systemPromptOptions.skills = event.systemPromptOptions.skills.filter((skill) =>
				!isNotesoupSkillPath(skill.filePath, notesoupSkillDirs));
			return undefined;
		}
		event.systemPromptOptions.sections.notesoup_tools = notesoupTools;
		event.systemPromptOptions.sections.notesoup_protocol = `${renderProtocolBlock({ ...DEFAULT_BOOT_TOOL_NAMES, preResetHints: PI_PRE_RESET_HINTS }, agentSlug())}\n\n${MAPS_BLOCK}`;
		const internalTrigger = event.messageType === "custom" && (event.message.customType === MANUAL_WIPE_TYPE || event.message.customType === TURNOVER_TRIGGER_TYPE);
		if (!internalTrigger) {
			if (!currentReset(ctx)) {
				const generation = lifecycleGeneration;
				const boot = await buildLazyBoot(ctx, () => generation === lifecycleGeneration && isEnabled(ctx));
				if (boot) {
					appendBootSummary(pi, boot.summary);
					return { message: { customType: boot.customType, content: boot.content, display: boot.display, details: boot.details } };
				}
			}
			maybeSendMarker(pi, ctx, budget.capacityFor(ctx), { force: event.messageType === "user" });
		}
		return undefined;
	});
	pi.on("turn_start", (_event, ctx) => {
		notifyCommittedResets(ctx);
	});
	pi.on("agent_settled", (_event, ctx) => {
		notifyCommittedResets(ctx);
		if (!resets.hasPendingTrigger()) {
			pendingResetNotices.clear();
			pendingResetSummaries.clear();
		}
	});
	const notifyIncompleteNotes: IncompleteNotesNotifier = (ctx, windowId, snapshot) => {
		if (snapshot.unavailable.length === 0 || incompleteNotesNotified.has(windowId)) return;
		incompleteNotesNotified.add(windowId);
		const namespaces = snapshot.unavailable.map((namespace) => namespace.label).join(", ");
		ctx.ui.notify(`🥣 Some notes went missing: ${namespaces}`, "warning");
	};
	const budget = registerBudget(pi, (ctx) => isEnabled(ctx), settingsManager);

	pi.on("session_start", async (_event, ctx) => {
		const generation = ++lifecycleGeneration;
		missingBootNotice = undefined;
		pendingResetNotices.clear();
		pendingResetSummaries.clear();
		if (isEnabled(ctx)) await ensureResetRepair(ctx, () => generation === lifecycleGeneration && isEnabled(ctx));
	});
	pi.on("session_tree", async (_event, ctx) => {
		const generation = ++lifecycleGeneration;
		missingBootNotice = undefined;
		pendingResetNotices.clear();
		pendingResetSummaries.clear();
		if (isEnabled(ctx)) await ensureResetRepair(ctx, () => generation === lifecycleGeneration && isEnabled(ctx));
	});
	pi.on("session_shutdown", () => {
		lifecycleGeneration++;
		pendingResetNotices.clear();
		pendingResetSummaries.clear();
	});

	// Pi's branch summarizer receives raw entries and bypasses context_with_system. Do not
	// let a summary of a reset branch smuggle erased history back into the destination.
	pi.on("session_before_tree", (event, ctx) => {
		if (!event.preparation.userWantsSummary) return undefined;
		if (!branchHasWindowMarker(ctx) && !branchHasWindowMarker(ctx, event.preparation.targetId)) return undefined;
		ctx.ui.notify("🥣 Branch summary skipped · it remembers too much", "info");
		return { summary: { summary: "" } };
	});

	// This is the final provider-facing projection. Reset windows cut at their matching boot;
	// root windows only refresh a forked boot identity and retain the copied root transcript.
	pi.on("context_with_system", (event, ctx) => {
		const reset = currentReset(ctx);
		const windowId = currentWindowId(ctx);
		try {
			const projected = reset ? projectWindow(event.messages, windowId) : projectRootWindow(event.messages, windowId);
			return { messages: isEnabled(ctx) ? projected : stripNotesoupProjection(projected, notesoupSkillDirs) };
		} catch (error) {
			if (missingBootNotice !== windowId) {
				missingBootNotice = windowId;
				ctx.ui.notify("🥣 Request cancelled · brain is broken, run /fresh-window", "error");
			}
			ctx.abort();
			const safeHead = getCurrentSystemMessage(event.messages);
			return { messages: safeHead ? [safeHead] : [] };
		}
	});

	pi.registerCommand("notesoup", {
		description: "Show notesoup status, toggle context windows, or cap their capacity",
		getArgumentCompletions: (prefix) =>
			["on", "off", "reset", "cap", "cap off"].filter((a) => a.startsWith(prefix)).map((a) => ({ value: a, label: a })),
		handler: async (args, cmdCtx) => {
			const arg = args.trim().toLowerCase();
			const parts = arg.split(/\s+/);
			if (parts[0] === "cap") {
				if (parts.length > 1) {
					const value = parts.length === 2 ? parseContextCap(parts[1]!) : undefined;
					if (value === undefined) {
						cmdCtx.ui.notify("Usage: /notesoup cap [100k|1m|tokens|off]", "error");
						return;
					}
					const error = budget.setCap(value ?? undefined, cmdCtx);
					if (error) { cmdCtx.ui.notify(`🥣 ${error}`, "error"); return; }
				}
			} else if (arg === "on" || arg === "off" || arg === "reset") {
				pi.appendEntry(ENABLED_TYPE, { version: 1, enabled: arg === "reset" ? null : arg === "on" });
				if (isEnabled(cmdCtx)) {
					const generation = ++lifecycleGeneration;
					await ensureResetRepair(cmdCtx, () => generation === lifecycleGeneration && isEnabled(cmdCtx));
				} else {
					lifecycleGeneration++;
					pendingResetNotices.clear();
					pendingResetSummaries.clear();
					incompleteNotesNotified.clear();
					missingBootNotice = undefined;
					budget.clear();
					resets.clear();
				}
			} else if (arg !== "") {
				cmdCtx.ui.notify("Usage: /notesoup [on|off|reset|cap [100k|1m|tokens|off]]", "error");
				return;
			}
			const { remaining, cap } = budget.statusFor(cmdCtx);
			onStatusChange?.(cmdCtx);
			cmdCtx.ui.notify(`🥣 notesoup ${isEnabled(cmdCtx) ? "on" : "off"} · ${buildLabel} · Pi ${VERSION} · cap ${cap === undefined ? "off" : cap.toLocaleString("en-US")}${remaining === null ? "" : ` · ${remaining.toLocaleString("en-US")} tokens left`}`, "info");
		},
	});

	const emptyBrainCommand = (name: "empty" | "fresh-window") => ({
		description: "Flush memory to notes, reset, and stop; optional text provides close-out context",
		handler: async (args: string, cmdCtx: ExtensionCommandContext) => {
			if (!isEnabled(cmdCtx)) {
				cmdCtx.ui.notify("🥣 notesoup is off · no brain to empty", "error");
				return;
			}
			const requestedWindowId = currentWindowId(cmdCtx);
			if (!cmdCtx.isIdle() && !cmdCtx.signal) {
				await cmdCtx.waitForIdle();
				if (!isEnabled(cmdCtx) || currentWindowId(cmdCtx) !== requestedWindowId) return;
			}
			// Manual wipes close out at settlement, then stop unless later human input arrives. The hidden warning is triggered when idle,
			// steered into the running turn when busy — so the agent closes out promptly
			// instead of the reset waiting for the whole run.
			const prompt = args.trim() ? args : undefined;
			const armed = resets.command(requestedWindowId, false);
			if (armed === "already-pending") {
				cmdCtx.ui.notify("🥣 Brain already being emptied", "info");
				return;
			}
			cmdCtx.ui.notify("🥣 Dumping Brain", "info");
			try {
				pi.sendMessage({ customType: MANUAL_WIPE_TYPE, content: commandWarningContent(prompt !== undefined ? `/${name} ${prompt}` : undefined), display: false }, { triggerTurn: true, deliverAs: "steer" });
			} catch (error) {
				resets.clear();
				cmdCtx.ui.notify(`🥣 Brain refused to empty: ${errorMessage(error)}`, "error");
			}
		},
	});
	pi.registerCommand("empty", emptyBrainCommand("empty"));
	pi.registerCommand("fresh-window", emptyBrainCommand("fresh-window"));

	pi.registerTool(defineTool({
		name: "empty_brain",
		label: "Empty Brain",
		description: "Clear your in-context memory and start a fresh context window. Your session, notes, and history survive. Pass `last_word` to stick a tiny note on your forehead for after the wipe.",
		parameters: Type.Object({
			last_word: Type.Optional(Type.String({ description: `A tiny sticky note (at most ${LAST_WORD_ADVERTISED_CHARS} characters), slapped on your forehead after the wipe.` })),
			terminate: Type.Optional(Type.Boolean({ description: "Stop after the wipe." })),
		}, { additionalProperties: false }),
		renderCall: emptyBrainRenderers.renderCall,
		renderResult: emptyBrainRenderers.renderResult,
		async execute(_id, params, _signal, _update, ctx) {
			if (!isEnabled(ctx)) return output({ error: "notesoup is off, so memory can't be cleared; the user can turn it on with `/notesoup on`." });
			const lastWord = sanitizeLastWord(params.last_word);
			const length = lastWord ? Array.from(lastWord).length : 0;
			if (length > MAX_LAST_WORD_CHARS) return output({ error: `last_word is ${length} characters; the sticky note holds ${MAX_LAST_WORD_CHARS}. Shorten it and call again.` });
			return output({ status: resets.request(currentWindowId(ctx), lastWord, params.terminate) }, undefined, true);
		},
	}));

	const resets = registerResetLifecycle(pi, {
		isEnabled: (ctx) => isEnabled(ctx),
		buildReset: (ctx, isCurrent, lastWord, firstSeq, origin, betweenTurns) =>
			buildResetDrafts(ctx, notifyIncompleteNotes, isCurrent, lastWord, firstSeq, origin, betweenTurns, (windowId, summary) => pendingResetSummaries.set(windowId, summary)),
		getLifecycleGeneration: () => lifecycleGeneration,
		onResetReady: (_ctx, drafts) => {
			const boot = drafts.find((draft) => draft.type === "custom_message" && draft.customType === BOOT_TYPE);
			if (boot?.type === "custom_message" && boot.details && typeof boot.details === "object") {
				const windowId = (boot.details as { windowId?: unknown }).windowId;
				if (typeof windowId === "string") pendingResetNotices.add(windowId);
			}
		},
		budget,
	});

	// Registered after the reset lifecycle so a reset that swallows this input (`handled`)
	// never gets a root boot for a turn that will not run.
	pi.on("input", async (event, ctx) => {
		if (!ctx.isIdle() || event.streamingBehavior || !isEnabled(ctx) || currentReset(ctx)) return undefined;
		const generation = lifecycleGeneration;
		const boot = await buildLazyBoot(ctx, () => generation === lifecycleGeneration && isEnabled(ctx));
		if (boot) {
			sendBoot(pi, boot);
			appendBootSummary(pi, boot.summary);
		}
		return undefined;
	});

	return { isEnabled, budget };
}
