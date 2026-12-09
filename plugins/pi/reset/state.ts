import type { ResetOrigin } from "../../../src/budget/text.js";
import type { CarriedInput } from "./artifacts.js";

export type ResetRequest =
	| { readonly phase: "none" }
	| { readonly phase: "pending"; readonly windowId: string;
		readonly command?: { readonly continueAfterReset: boolean; readonly inputs?: readonly CarriedInput[] };
		readonly tool?: { readonly lastWord?: string; readonly terminate?: boolean } };
export type ResetOverflowPhase = "idle" | "pending" | "pending-spent" | "spent";

export interface ResetControlState {
	readonly request: ResetRequest;
	/** Await settlement after a safety reset; retain its intent to retry if it never committed. */
	readonly stopAfterReset?: ResetBoundaryIntent;
	readonly overflow: ResetOverflowPhase;
}

const NO_REQUEST: ResetRequest = { phase: "none" };

export function initialResetControl(): ResetControlState {
	return { request: NO_REQUEST, overflow: "idle" };
}

/** Facts for a completed turn. Guard values stay lazy to preserve policy resolution order. */
export interface ResetTurnEndFacts {
	readonly windowId: string;
	readonly aborted: boolean;
	readonly overflow: boolean;
	readonly failed: boolean;
	readonly enabled: boolean;
	readonly queued: boolean;
	readonly automaticResetEnabled: boolean;
	readonly hardReserveDue: boolean;
	/** True when this turn still has follow-up work (tool batch, pre-send cutoff, or queued input). */
	readonly hasPendingWork: boolean;
	/** True when the host view erases scrollback on reset (Pi TUI), so clean answers defer rollover until next input. */
	readonly deferBetweenTurns?: boolean;
}

/** Facts for the pre-settlement boundary; policy guards stay lazy for the same reason. */
export interface ResetBeforeSettleFacts {
	readonly windowId: string;
	readonly queued: boolean;
	readonly enabled: boolean;
	readonly automaticResetEnabled: boolean;
	readonly aborted: boolean;
	readonly failed: boolean;
}

export type ResetControlEvent =
	| { readonly type: "command"; readonly windowId: string; readonly continueAfterReset: boolean; readonly input?: CarriedInput }
	| { readonly type: "input"; readonly windowId: string; readonly input: CarriedInput }
	| { readonly type: "tool_request"; readonly windowId: string; readonly lastWord?: string; readonly terminate?: boolean }
	| { readonly type: "turn_end"; readonly facts: ResetTurnEndFacts }
	| { readonly type: "before_settle"; readonly facts: ResetBeforeSettleFacts };

/** Construction intent, not final state: handled inputs can still arrive while notes load.
 * Only `turn-end` may latch a stop; overflow kinds spend recovery. */
export interface ResetBoundaryIntent {
	readonly effect: "build-boundary";
	readonly boundary: "turn-end" | "settle" | "command-overflow" | "overflow-recovery";
	readonly windowId: string;
	readonly continueAfterReset: boolean;
	readonly origin: ResetOrigin;
	readonly betweenTurns?: boolean;
	readonly tool?: { readonly lastWord?: string; readonly terminate?: boolean };
}

export type ResetControlResult = ResetBoundaryIntent |
	{ readonly state: ResetControlState; readonly effect: "none" | "close-out-armed" | "already-pending" | "stop" };

function requestForWindow(request: ResetRequest, windowId: string): ResetRequest {
	return request.phase === "pending" && request.windowId === windowId ? request : NO_REQUEST;
}

const spendsOverflow = (boundary: ResetBoundaryIntent["boundary"]) => boundary === "command-overflow" || boundary === "overflow-recovery";

function boundaryIntent(request: ResetRequest, windowId: string, boundary: ResetBoundaryIntent["boundary"]): ResetBoundaryIntent {
	const tool = request.phase === "none" ? undefined : request.tool;
	const continueAfterReset = request.phase === "pending" ? request.command?.continueAfterReset ?? !request.tool?.terminate : true;
	return { effect: "build-boundary", boundary, windowId, tool, continueAfterReset, origin: spendsOverflow(boundary) || !tool ? "forced" : "normal" };
}

/** Resolve once, after a successful current build. Only inputs withheld from the closing model cross the reset. */
export function finalizeResetBoundary(intent: ResetBoundaryIntent, request: ResetRequest) {
	const inputs = request.phase === "pending" ? request.command?.inputs ?? [] : [];
	const resumeModel = intent.continueAfterReset || inputs.length > 0;
	const state: ResetControlState = {
		request: NO_REQUEST,
		...(intent.boundary === "turn-end" && !resumeModel && !intent.betweenTurns ? { stopAfterReset: intent } : {}),
		overflow: spendsOverflow(intent.boundary) ? "spent" : "idle",
	};
	return { state, inputs, resumeModel };
}

/** Pure transitions: command policy schedules a reset without disguising actual tool calls. */
export function reduceResetControl(state: ResetControlState, event: Extract<ResetControlEvent, { type: "input" | "command" | "tool_request" }>): Extract<ResetControlResult, { state: ResetControlState }>;
export function reduceResetControl(state: ResetControlState, event: ResetControlEvent): ResetControlResult;
export function reduceResetControl(state: ResetControlState, event: ResetControlEvent): ResetControlResult {
	switch (event.type) {
		case "input": {
			const request = requestForWindow(state.request, event.windowId);
			if (request.phase !== "pending" || !request.command) return { state, effect: "none" };
			return { state: { ...state, request: { ...request, command: { ...request.command, inputs: [...(request.command.inputs ?? []), event.input] } } }, effect: "none" };
		}
		case "command":
		case "tool_request": {
			if (state.stopAfterReset) return { state, effect: "already-pending" };
			const current = requestForWindow(state.request, event.windowId);
			const request = current.phase === "pending" ? current : { phase: "pending" as const, windowId: event.windowId };
			if (event.type === "command") {
				if (request.command) return { state, effect: "already-pending" };
				return { state: { ...state, request: { ...request, command: { continueAfterReset: event.continueAfterReset, ...(event.input !== undefined ? { inputs: [event.input] } : {}) } } }, effect: "close-out-armed" };
			}
			// The call remains a real request even when command policy delays its commit.
			const duplicate = request.tool !== undefined;
			const lastWord = request.tool?.lastWord ?? event.lastWord;
			const tool = duplicate && !request.command ? request.tool : {
				...(lastWord ? { lastWord } : {}),
				...((duplicate ? request.tool?.terminate : event.terminate) ? { terminate: true } : {}),
			};
			return { state: { ...state, request: { ...request, tool } }, effect: duplicate ? "already-pending" : "close-out-armed" };
		}
		case "turn_end": {
			const facts = event.facts;
			const request = requestForWindow(state.request, facts.windowId);
			if (facts.aborted) return { state: initialResetControl(), effect: "none" };
			if (state.stopAfterReset) return { state: { ...state, overflow: "idle" }, effect: "none" };
			const manual = request.phase === "pending" && request.command !== undefined;
			if (facts.overflow) {
				const pending = manual ? facts.enabled : !facts.queued && facts.enabled && facts.automaticResetEnabled;
				const spent = state.overflow === "pending-spent" || state.overflow === "spent";
				const overflow: ResetOverflowPhase = pending
					? (spent ? "pending-spent" : "pending")
					: (spent ? "spent" : "idle");
				return { state: { request: manual ? request : NO_REQUEST, overflow }, effect: "none" };
			}
			if (facts.failed) return { state: { request: NO_REQUEST, overflow: state.overflow }, effect: "none" };
			if (!facts.enabled) {
				return { state: { request: NO_REQUEST, overflow: "idle" }, effect: "none" };
			}
			// A direct tool request commits after the whole tool batch. An automatic hard-reserve
			// cutoff fires at turn_end with continuation while work is still in flight (tool batch,
			// pre-send, queued input, or manual close-out). For a clean final answer:
			// - non-erasing views (RPC/print/JSON) rotate quietly at turn_end with continue:false;
			// - scrollback-erasing views (Pi TUI) defer rollover until the human's next input.
			const toolReset = request.phase === "pending" && request.tool !== undefined;
			if (toolReset && !manual) {
				return boundaryIntent(request, facts.windowId, "turn-end");
			}
			if (facts.hardReserveDue) {
				if (manual || toolReset || facts.hasPendingWork) {
					return boundaryIntent(request, facts.windowId, "turn-end");
				}
				if (!facts.deferBetweenTurns) {
					return {
						effect: "build-boundary",
						boundary: "turn-end",
						windowId: facts.windowId,
						continueAfterReset: false,
						origin: "forced",
						betweenTurns: true,
					};
				}
			}
			return { state: { request, overflow: "idle" }, effect: "none" };
		}
		case "before_settle": {
			const facts = event.facts;
			if (facts.aborted) return { state: initialResetControl(), effect: "none" };
			const request = requestForWindow(state.request, facts.windowId);
			if (state.stopAfterReset) {
				if (facts.queued) return { state, effect: "none" };
				// A changed window confirms commit: stop without wiping twice. Otherwise retry.
				if (state.stopAfterReset.windowId !== facts.windowId) return { state: initialResetControl(), effect: "stop" };
				if (facts.failed || !facts.enabled) return { state: initialResetControl(), effect: "none" };
				return { ...state.stopAfterReset, boundary: "settle" };
			}
			const manual = request.phase === "pending" && request.command !== undefined;
			if (state.overflow === "pending" || state.overflow === "pending-spent") {
				if (facts.queued) {
					return { state: { ...state, request: facts.failed && !manual ? NO_REQUEST : request }, effect: "none" };
				}
				// An explicit manual wipe is not an automatic recovery/retry. It must still
				// clear on overflow, including when automatic reset is disabled.
				if (manual && facts.enabled) return boundaryIntent(request, facts.windowId, "command-overflow");
				const spent = state.overflow === "pending-spent";
				if (!facts.enabled || !facts.automaticResetEnabled) {
					return { state: { request: facts.failed ? NO_REQUEST : request, overflow: spent ? "spent" : "idle" }, effect: "none" };
				}
				if (spent) return { state: { request: NO_REQUEST, overflow: "spent" }, effect: "none" };
				return boundaryIntent(request, facts.windowId, "overflow-recovery");
			}
			if (facts.failed || !facts.enabled || !manual) {
				return { state: { ...state, request: NO_REQUEST }, effect: "none" };
			}
			if (facts.queued) return { state: { ...state, request }, effect: "none" };
			return boundaryIntent(request, facts.windowId, "settle");
		}
	}
}
