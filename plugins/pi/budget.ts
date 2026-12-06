import { DEFAULT_BOOT_TOOL_NAMES } from "../../src/boot/text.js";
import { remainingBudget, type ResolvedThresholds } from "../../src/budget/policy.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { convertToLlm, defineTool, type ExtensionAPI, type ExtensionContext, type SessionBoundaryDraft, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { GUIDANCE_TYPE, TURNOVER_TRIGGER_TYPE, WARNING_TYPE } from "./entries.js";
import { estimateContextTokens } from "./estimate.js";
import { warningContent } from "./text.js";
import { readThresholdSettings, type ThresholdSettingsResolution } from "./thresholds.js";
import { currentWindowId, hasWindowMessage, windowUsage } from "./window.js";
import { tokenBudgetGuidance } from "../../src/budget/text.js";
import { arrangeAnchoredReminders, type AnchorDetails } from "./anchored.js";
import { output } from "./tool-result.js";

export const ContextRemainingOutputSchema = Type.Object({
	remaining_tokens: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
}, { additionalProperties: false });

/** Remaining tokens in the provider's active window, or null without a usable estimate. */
function remainingTokens(ctx: Pick<ExtensionContext, "sessionManager" | "getContextUsage" | "model">, cap?: number): number | null {
	const usage = windowUsage(ctx);
	return !usage || usage.tokens === null ? null : Math.max(0, Math.min(usage.contextWindow, cap ?? Infinity) - usage.tokens);
}

export function registerBudget(
	pi: ExtensionAPI,
	isEnabled: (ctx: ExtensionContext) => boolean,
	settingsManager?: SettingsManager,
) {
	let cap: number | undefined;
	let cachedPolicy: { thresholds: ResolvedThresholds; automatic: boolean } | undefined;
	const notifiedWarnings = new Set<string>();
	const resolvePolicy = (ctx: ExtensionContext): ThresholdSettingsResolution => {
		if (!settingsManager && cachedPolicy) return { ...cachedPolicy, warnings: [] };
		const resolution = readThresholdSettings(ctx, settingsManager);
		for (const warning of resolution.warnings) {
			if (notifiedWarnings.has(warning)) continue;
			notifiedWarnings.add(warning);
			ctx.ui.notify(warning, "warning");
		}
		if (!settingsManager) cachedPolicy = { thresholds: resolution.thresholds, automatic: resolution.automatic };
		return resolution;
	};
	const thresholdsFor = (ctx: ExtensionContext): ResolvedThresholds => resolvePolicy(ctx).thresholds;
	const automaticResetEnabled = (ctx: ExtensionContext): boolean => resolvePolicy(ctx).automatic;
	const hardReserveDue = (ctx: ExtensionContext, preSendMessages?: AgentMessage[]): boolean => {
		if (!automaticResetEnabled(ctx)) return false;
		const { reserve } = thresholdsFor(ctx);
		const remaining = ctx.sessionManager ? remainingTokens(ctx, cap) : null;
		if (preSendMessages) {
			if (remaining !== null && remaining <= reserve) return true;
			const nativeWindow = ctx.model?.contextWindow ?? ctx.getContextUsage()?.contextWindow;
			if (!nativeWindow || nativeWindow <= 0) return false;
			const contextWindow = Math.min(nativeWindow, cap ?? Infinity);
			const estimate = estimateContextTokens(convertToLlm(preSendMessages));
			if (remaining !== null) return remaining - estimate.trailingTokens <= reserve;
			return contextWindow - estimate.tokens <= reserve;
		}
		return remaining !== null && remaining <= reserve;
	};
	const inputTokensFor = (content: string | Array<TextContent | ImageContent>): number =>
		estimateContextTokens([{ role: "user", content, timestamp: 0 }]).tokens;
	const hardReserveDueForInput = (ctx: ExtensionContext, content: string | Array<TextContent | ImageContent>): boolean => {
		if (!automaticResetEnabled(ctx)) return false;
		const { reserve } = thresholdsFor(ctx);
		const remaining = ctx.sessionManager ? remainingTokens(ctx, cap) : null;
		if (remaining === null) return false;
		return remaining <= reserve || remaining - inputTokensFor(content) <= reserve;
	};
	const fitsInFreshWindow = (ctx: ExtensionContext, content: string | Array<TextContent | ImageContent>): boolean => {
		const nativeWindow = ctx.model?.contextWindow ?? ctx.getContextUsage()?.contextWindow;
		if (!nativeWindow || nativeWindow <= 0) return true;
		const contextWindow = Math.min(nativeWindow, cap ?? Infinity);
		const { reserve } = thresholdsFor(ctx);
		const freshBudget = Math.max(0, contextWindow - reserve);
		return inputTokensFor(content) <= Math.floor(freshBudget / 2);
	};
	let pendingGuidance: { windowId: string; content: string } | undefined;
	let pendingWarning: { windowId: string; content: string } | undefined;
	const notifiedWindows = new Set<string>();

	const clearStaged = () => {
		pendingGuidance = undefined;
		pendingWarning = undefined;
	};
	const resetForTransition = () => {
		clearStaged();
		notifiedWindows.clear();
		cachedPolicy = undefined;
		notifiedWarnings.clear();
	};

	const consumeTurnEnd = (ctx: ExtensionContext, anchorEntryId: string): SessionBoundaryDraft[] => {
		const staged = [
			pendingGuidance ? { ...pendingGuidance, customType: GUIDANCE_TYPE } : undefined,
			pendingWarning ? { ...pendingWarning, customType: WARNING_TYPE } : undefined,
		];
		clearStaged();
		const windowId = currentWindowId(ctx);
		const drafts = staged.filter((draft): draft is NonNullable<typeof draft> => draft !== undefined && draft.windowId === windowId);
		return drafts.map((draft) => ({
			type: "custom_message" as const,
			customType: draft.customType,
			content: draft.content,
			display: false,
			details: { anchorEntryId } satisfies AnchorDetails,
		}));
	};

	pi.on("session_start", (_event, ctx) => { cap = undefined; resetForTransition(); if (isEnabled(ctx)) thresholdsFor(ctx); });
	pi.on("session_tree", resetForTransition);
	pi.on("model_select", resetForTransition);
	pi.on("session_shutdown", () => { cap = undefined; resetForTransition(); });
	pi.on("agent_settled", clearStaged);
	pi.on("context", (event, ctx) => {
		if (!isEnabled(ctx)) return undefined;
		// Durable reminders return to the slot where the model first read them.
		const messages = arrangeAnchoredReminders(event.messages, ctx);
		const result = (extra?: { customType: string; content: string }) => {
			if (!extra) return messages === event.messages ? undefined : { messages };
			return { messages: [...messages, { role: "custom" as const, ...extra, display: false, timestamp: Date.now() }] };
		};
		// Each crossing reaches the model in the request that crosses it, with the count
		// measured for that request, and persists the same text at its successful turn_end.
		// Without automatic reset nothing gets cleared, so there is nothing to remind about.
		if (!automaticResetEnabled(ctx)) return result();
		const last = event.messages.at(-1);
		if (last?.role === "custom" && last.customType === TURNOVER_TRIGGER_TYPE) return result();
		const remaining = remainingTokens(ctx, cap);
		if (remaining === null) return result();
		const windowId = currentWindowId(ctx);
		const { reminder, warning, reserve } = thresholdsFor(ctx);
		if (remaining <= warning) {
			if (hasWindowMessage(ctx, WARNING_TYPE)) return result();
			// The critical close-out starts at reserve + runway, not at the hard reserve.
			// Another request in the same turn re-sends the staged text instead of re-measuring.
			pendingGuidance = undefined;
			if (pendingWarning?.windowId !== windowId) pendingWarning = { windowId, content: warningContent() };
			// Notify when injected, not after tools finish or a reset has already committed.
			// An aborted request does not undo the low-budget condition or repeat the toast.
			if (!notifiedWindows.has(windowId)) {
				notifiedWindows.add(windowId);
				ctx.ui.notify("🥣 Brain almost full", "warning");
			}
			return result({ customType: WARNING_TYPE, content: pendingWarning.content });
		}
		if (hasWindowMessage(ctx, WARNING_TYPE) || pendingWarning?.windowId === windowId) return result();
		if (hasWindowMessage(ctx, GUIDANCE_TYPE)) return result();
		if (pendingGuidance?.windowId !== windowId) {
			if (remaining > reminder) return result();
			pendingGuidance = { windowId, content: tokenBudgetGuidance(remainingBudget(remaining, reserve) ?? 0, DEFAULT_BOOT_TOOL_NAMES.wipe) };
		}
		return result({ customType: GUIDANCE_TYPE, content: pendingGuidance.content });
	});

	pi.registerTool(defineTool({
		name: "get_context_remaining",
		label: "Get context remaining",
		description: "Check how much room your brain has left before it gets forcibly emptied. Returns null when unknown.",
		parameters: Type.Object({}, { additionalProperties: false }),
		outputSchema: ContextRemainingOutputSchema,
		async execute(_id, _params, _signal, _update, ctx) {
			// Report room to the hard-reserve wipe, including the warning runway.
			const remaining = remainingTokens(ctx, cap);
			const value = { remaining_tokens: remainingBudget(remaining, thresholdsFor(ctx as ExtensionContext).reserve) };
			return { ...output(value), structuredContent: value };
		},
	}));

	return {
		automaticResetEnabled,
		hardReserveDue,
		hardReserveDueForInput,
		fitsInFreshWindow,
		consumeTurnEnd,
		/** The same room before the hard-reserve wipe the model sees; null when usage is unknown. */
		statusFor: (ctx: ExtensionContext) => ({ remaining: remainingBudget(remainingTokens(ctx, cap), thresholdsFor(ctx).reserve), cap }),
		/** Runtime-only cap; reserve and all warning margins keep their existing meanings. */
		setCap: (value: number | undefined, ctx: ExtensionContext): string | undefined => {
			const reserve = thresholdsFor(ctx).reserve;
			if (value !== undefined && value <= reserve) return `Cap must exceed the ${reserve.toLocaleString("en-US")}-token reset reserve`;
			cap = value;
			clearStaged();
			return undefined;
		},
		clear: () => { clearStaged(); notifiedWindows.clear(); },
	};
}
