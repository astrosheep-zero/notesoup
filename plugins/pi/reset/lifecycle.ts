import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, isContextOverflow, isRecoverableLength } from "@earendil-works/pi-ai";
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { TURNOVER_TRIGGER_TYPE } from "../entries.js";
import { currentReset, currentWindowId } from "../window.js";
import { nextHistorySeq } from "../history.js";
import { buildMarkerDraft } from "../marker.js";
import type { BrainCapacity } from "../text.js";
import { resetBoundaryCommitted } from "./committed.js";
import type { ResetOrigin } from "../../../src/budget/text.js";
import { errorMessage } from "../../../src/error-message.js";
import { carriedInputDrafts, isCarriedInputEntry, type CarriedInput } from "./artifacts.js";
import {
	finalizeResetBoundary,
	initialResetControl,
	reduceResetControl,
	type ResetBeforeSettleFacts,
	type ResetBoundaryIntent,
	type ResetControlEvent,
	type ResetControlResult,
	type ResetControlState,
	type ResetOverflowPhase,
	type ResetRequest,
	type ResetTurnEndFacts,
} from "./state.js";

export {
	finalizeResetBoundary,
	initialResetControl,
	reduceResetControl,
	type ResetBeforeSettleFacts,
	type ResetBoundaryIntent,
	type ResetControlEvent,
	type ResetControlResult,
	type ResetControlState,
	type ResetOverflowPhase,
	type ResetRequest,
	type ResetTurnEndFacts,
};

type BudgetOwner = {
	automaticResetEnabled: (ctx: ExtensionContext) => boolean;
	hardReserveDue: (ctx: ExtensionContext, preSendMessages?: AgentMessage[]) => boolean;
	hardReserveDueForInput?: (ctx: ExtensionContext, content: CarriedInput) => boolean;
	fitsInFreshWindow?: (ctx: ExtensionContext, content: CarriedInput) => boolean;
	consumeTurnEnd: (ctx: ExtensionContext, anchorEntryId: string) => SessionBoundaryDraft[];
	capacityFor?: (ctx: ExtensionContext) => BrainCapacity | undefined;
	clear: () => void;
};

type ResetOptions = {
	isEnabled: (ctx: ExtensionContext) => boolean;
	budget: BudgetOwner;
	buildReset: (ctx: ExtensionContext, isCurrent: () => boolean, lastWord: string | undefined, firstSeq: number, origin: ResetOrigin, betweenTurns?: boolean) => SessionBoundaryDraft[] | Promise<SessionBoundaryDraft[]>;
	getLifecycleGeneration?: () => number;
	onResetReady?: (ctx: ExtensionContext, drafts: readonly SessionBoundaryDraft[]) => void;
};

function isAbort(message: AgentMessage, outcome: string | undefined, ctx: ExtensionContext): boolean {
	return outcome === "aborted" || (message.role === "assistant" && message.stopReason === "aborted") || ctx.signal?.aborted === true;
}

function isOverflowLike(message: AgentMessage, ctx: ExtensionContext): boolean {
	if (message.role !== "assistant") return false;
	return isContextOverflow(message, ctx.model?.contextWindow) ||
		(ctx.model !== undefined && isRecoverableLength(message, ctx.model.maxTokens));
}

/**
 * Tool-only requests commit at turn_end; command policy waits for settlement.
 * Hard reserve may commit earlier while preserving a command's stop latch.
 * Budget warnings carry no lifecycle state. Overflow recovery remains bounded.
 */
export function registerResetLifecycle(pi: ExtensionAPI, options: ResetOptions) {
	let sessionActive = true;
	let lifecycleGeneration = 0;
	let control = initialResetControl();
	let preSendHardReserveWindowId: string | undefined;
	let pendingPreSendTrigger: Extract<SessionBoundaryDraft, { type: "custom_message" }> | undefined;
	let pendingTurnover: { readonly windowId: string; readonly inputs: CarriedInput[] } | undefined;
	let pendingUserReplays: CarriedInput[] = [];
	let failedTurnoverWindowId: string | undefined;
	let pendingSteerCount = 0;

	// Once input returns handled, Pi no longer owns its original content. If close-out
	// fails/cancels, restore it; only an ordinary error starts a turn to answer it.
	const restoreCommandInputs = (triggerTurn = false) => {
		const request = control.request;
		if (request.phase !== "pending" || !request.command?.inputs?.length) return;
		const inputs = request.command.inputs;
		control = { ...control, request: { ...request, command: { ...request.command, inputs: [] } } };
		for (const draft of carriedInputDrafts(inputs)) {
			pi.sendMessage(draft, { triggerTurn });
		}
	};
	const clear = (preserveInputs = true) => {
		lifecycleGeneration++;
		preSendHardReserveWindowId = undefined;
		pendingPreSendTrigger = undefined;
		const turnoverInputs = pendingTurnover?.inputs ?? [];
		pendingTurnover = undefined;
		pendingUserReplays = [];
		pendingSteerCount = 0;
		if (preserveInputs) {
			restoreCommandInputs();
			for (const draft of carriedInputDrafts(turnoverInputs)) {
				pi.sendMessage(draft, { triggerTurn: false });
			}
		}
		control = initialResetControl();
	};
	const resetBoundaryResult = async (
		entries: SessionBoundaryDraft[],
		ctx: ExtensionContext,
		intent: ResetBoundaryIntent,
		preSendHardReserve = false,
		turnover?: { readonly windowId: string; readonly inputs: CarriedInput[] },
	) => {
		// Keep command/turnover state live while notes load so input arriving during this await joins this boundary.
		const generation = lifecycleGeneration;
		const outerGeneration = options.getLifecycleGeneration?.();
		const sessionId = ctx.sessionManager.getSessionId();
		const windowId = currentWindowId(ctx);
		const isCurrent = () => sessionActive && lifecycleGeneration === generation &&
			(outerGeneration === undefined || options.getLifecycleGeneration?.() === outerGeneration) && options.isEnabled(ctx) &&
			(preSendHardReserve || ctx.signal?.aborted !== true) && ctx.sessionManager.getSessionId() === sessionId && currentWindowId(ctx) === windowId;
		// The retain-none checkpoint belongs to the old window; capture its successor before notes await.
		const firstSeq = nextHistorySeq(ctx, entries) + 1;
		let resetDrafts: SessionBoundaryDraft[];
		try {
			resetDrafts = await options.buildReset(ctx, isCurrent, intent.tool?.lastWord, firstSeq, intent.origin, turnover !== undefined || intent.betweenTurns === true);
		} catch (error) {
			if (turnover && pendingTurnover === turnover) {
				pendingUserReplays = [...turnover.inputs];
				pendingTurnover = undefined;
				failedTurnoverWindowId = windowId;
			}
			if (isCurrent()) ctx.ui.notify(`🥣 Brain still full: ${errorMessage(error)}`, "warning");
			return entries.length > 0 ? { entries } : undefined;
		}
		if (!isCurrent()) return entries.length > 0 ? { entries } : undefined;
		const finalized = finalizeResetBoundary(intent, control.request);
		control = finalized.state;
		options.onResetReady?.(ctx, resetDrafts);
		if (turnover && pendingTurnover === turnover) {
			// Commit the entire fresh window atomically; agent_settled delivers the withheld user prompt directly.
			pendingUserReplays = [...turnover.inputs];
			pendingTurnover = undefined;
			failedTurnoverWindowId = undefined;
			return { entries: [...entries, ...resetDrafts], continue: false };
		}
		const allDrafts = [...resetDrafts, ...carriedInputDrafts(finalized.inputs)];
		if (preSendHardReserve && finalized.resumeModel) {
			const last = allDrafts.at(-1);
			if (last?.type === "custom_message") {
				pendingPreSendTrigger = last;
				return { entries: [...entries, ...allDrafts.slice(0, -1)], continue: false };
			}
		}
		return { entries: [...entries, ...allDrafts], continue: finalized.resumeModel };
	};

	pi.on("input", (event, ctx) => {
		if (!sessionActive || !options.isEnabled(ctx)) return undefined;
		if (event.source === "extension") {
			if (event.streamingBehavior === "steer") pendingSteerCount++;
			return undefined;
		}
		const content: CarriedInput = event.images?.length
			? [{ type: "text", text: event.text }, ...event.images]
			: event.text;
		const windowId = currentWindowId(ctx);
		const request = control.request;
		if (request.phase === "pending" && request.command && request.windowId === windowId) {
			control = reduceResetControl(control, { type: "input", windowId, input: content }).state;
			return { action: "handled" };
		}
		if (pendingTurnover && pendingTurnover.windowId === windowId) {
			pendingTurnover.inputs.push(content);
			return { action: "handled" };
		}
		if (
			ctx.mode === "tui" &&
			event.source === "interactive" &&
			!event.streamingBehavior &&
			ctx.isIdle() &&
			request.phase === "none" &&
			!control.stopAfterReset &&
			failedTurnoverWindowId !== windowId &&
			(options.budget.hardReserveDueForInput
				? options.budget.hardReserveDueForInput(ctx, content)
				: options.budget.hardReserveDue(ctx))
		) {
			const fits = options.budget.fitsInFreshWindow ? options.budget.fitsInFreshWindow(ctx, content) : true;
			if (!fits) return undefined;
			pendingTurnover = { windowId, inputs: [content] };
			pi.sendMessage({ customType: TURNOVER_TRIGGER_TYPE, content: "", display: false }, { triggerTurn: true });
			return { action: "handled" };
		}
		if (event.streamingBehavior === "steer") pendingSteerCount++;
		return undefined;
	});

	// Boundary continue:false is not a veto of Pi's tool-batch follow-up. Once the
	// safety reset is actually committed, cancel that empty follow-up before provider
	// work. Real queued user input is allowed through and answered before settlement.
	pi.on("context_with_system", (event, ctx) => {
		if (!sessionActive) return undefined;
		const stop = control.stopAfterReset;
		if (stop) {
			if (ctx.hasPendingMessages()) return undefined;
			const marker = currentReset(ctx);
			if (!marker || marker.data.windowId === stop.windowId || !resetBoundaryCommitted(ctx, marker.id, marker.data.windowId)) return undefined;
			const branch = ctx.sessionManager.getBranch();
			const markerIndex = branch.findIndex((entry) => entry.id === marker.id);
			if (branch.slice(markerIndex + 1).some((entry) => (entry.type === "message" && entry.message.role === "user") || isCarriedInputEntry(entry))) return undefined;
			ctx.abort();
			const system = getCurrentSystemMessage(event.messages);
			return { messages: system ? [system] : [] };
		}
		if (!options.isEnabled(ctx) || ctx.signal?.aborted) return undefined;
		if (control.request.phase === "pending" && control.request.command !== undefined) return undefined;
		const windowId = currentWindowId(ctx);
		const turnoverDue = pendingTurnover !== undefined && pendingTurnover.windowId === windowId;
		if (!turnoverDue && (failedTurnoverWindowId === windowId || !options.budget.hardReserveDue(ctx, event.messages))) return undefined;
		preSendHardReserveWindowId = windowId;
		ctx.abort();
		const system = getCurrentSystemMessage(event.messages);
		return { messages: system ? [system] : [] };
	});

	pi.on("turn_end", async (event, ctx) => {
		if (!sessionActive) return undefined;
		const windowId = currentWindowId(ctx);
		const preSendHardReserve = preSendHardReserveWindowId !== undefined && preSendHardReserveWindowId === windowId;
		preSendHardReserveWindowId = undefined;
		const turnover = preSendHardReserve && pendingTurnover?.windowId === windowId ? pendingTurnover : undefined;
		const aborted = preSendHardReserve ? false : isAbort(event.message, event.outcome, ctx);
		const stagedBudgetEntries = options.budget.consumeTurnEnd(ctx, event.messageEntryId);
		const budgetEntries = options.isEnabled(ctx) && !aborted && event.outcome !== "error" ? stagedBudgetEntries : [];
		const entries = [...(event.entries ?? []), ...budgetEntries];
		const hasToolTurn = event.toolResults.length > 0 || (event.message.role === "assistant" && event.message.stopReason === "toolUse");
		const decision = reduceResetControl(control, {
			type: "turn_end",
			facts: {
				windowId,
				aborted,
				overflow: aborted ? false : isOverflowLike(event.message, ctx),
				failed: event.outcome === "error",
				enabled: options.isEnabled(ctx),
				get queued() { return event.context.pendingMessages.length > 0 || ctx.hasPendingMessages(); },
				get automaticResetEnabled() { return options.budget.automaticResetEnabled(ctx); },
				get hardReserveDue() { return preSendHardReserve || options.budget.hardReserveDue(ctx); },
				get hasPendingWork() { return preSendHardReserve || hasToolTurn || event.context.pendingMessages.length > 0 || ctx.hasPendingMessages(); },
				deferBetweenTurns: ctx.mode === "tui",
			},
		});
		if (decision.effect === "build-boundary") {
			pendingSteerCount = 0;
			return await resetBoundaryResult(entries, ctx, decision, preSendHardReserve, turnover);
		}
		if (aborted) restoreCommandInputs();
		else if (event.outcome === "error" && decision.state.request.phase === "none") restoreCommandInputs(true);
		control = decision.state;
		if (!aborted && event.outcome !== "error" && options.isEnabled(ctx)) {
			const hasPendingUser = event.context.pendingMessages.some((message) => message.role === "user");
			const userDeliveringNext = hasPendingUser && (!hasToolTurn || pendingSteerCount > 0);
			if (!hasPendingUser) pendingSteerCount = 0;
			else if (hasToolTurn && pendingSteerCount > 0) pendingSteerCount--;
			const marker = buildMarkerDraft(ctx, entries, options.budget.capacityFor?.(ctx), { force: userDeliveringNext });
			if (marker) entries.push(marker);
		}
		return entries.length > 0 ? { entries } : undefined;
	});

	pi.on("agent_before_settle", async (event: AgentBeforeSettleEvent, ctx) => {
		if (!sessionActive) return undefined;
		const decision = reduceResetControl(control, {
			type: "before_settle",
			facts: {
				windowId: currentWindowId(ctx),
				get queued() { return event.context.pendingMessages.length > 0 || ctx.hasPendingMessages(); },
				get enabled() { return options.isEnabled(ctx); },
				get automaticResetEnabled() { return options.budget.automaticResetEnabled(ctx); },
				aborted: event.outcome === "aborted" || ctx.signal?.aborted === true,
				failed: event.outcome === "error",
			},
		});
		if (decision.effect === "build-boundary") return await resetBoundaryResult(event.entries, ctx, decision);
		if (decision.state.request.phase === "none") restoreCommandInputs();
		control = decision.state;
		if (decision.effect === "stop") return { entries: event.entries, continue: false };
		return undefined;
	});

	pi.on("session_before_compact", (event, ctx) => {
		if (!sessionActive) return undefined;
		if (event.signal.aborted) return { cancel: true };
		if (options.isEnabled(ctx)) {
			if (event.reason === "manual") {
				ctx.ui.notify("🥣 No compacting brains here · use /fresh-window", "warning");
			}
			return { cancel: true };
		}
		return undefined;
	});

	pi.on("agent_end", (_event, ctx) => {
		if (ctx.signal?.aborted && !pendingPreSendTrigger && pendingUserReplays.length === 0) clear();
	});
	pi.on("agent_settled", () => {
		const trigger = pendingPreSendTrigger;
		const replays = pendingUserReplays;
		clear();
		if (replays.length > 0) {
			for (let i = 0; i < replays.length; i++) {
				pi.sendUserMessage(replays[i]!, {
					...(i > 0 ? { deliverAs: "followUp" } : {}),
					expandPromptTemplates: true,
				});
			}
		} else if (trigger) {
			pi.sendMessage(trigger, { triggerTurn: true });
		}
	});
	pi.on("session_start", () => { failedTurnoverWindowId = undefined; clear(false); sessionActive = true; });
	pi.on("session_tree", () => { failedTurnoverWindowId = undefined; clear(false); });
	pi.on("session_shutdown", () => { failedTurnoverWindowId = undefined; clear(false); options.budget.clear(); sessionActive = false; });

	return {
		command(windowId: string, continueAfterReset: boolean, input?: CarriedInput) {
			const decision = reduceResetControl(control, { type: "command", windowId, continueAfterReset, ...(input !== undefined ? { input } : {}) });
			control = decision.state;
			return decision.effect;
		},
		request(windowId: string, lastWord?: string, terminate = false) {
			const decision = reduceResetControl(control, { type: "tool_request", windowId, terminate, ...(lastWord ? { lastWord } : {}) });
			control = decision.state;
			return decision.effect === "already-pending" ? "rollover_already_pending" : "rollover_requested";
		},
		hasPendingTrigger: () => pendingPreSendTrigger !== undefined || pendingUserReplays.length > 0,
		clear,
	};
}
