import type { CustomMessageEntryDraft, ExtensionAPI, ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { piSequenceCount } from "../../src/history/pi.js";
import { BOOT_TYPE, CONTINUATION_TYPE, MARKER_TYPE, RESET_LAST_WORD_TYPE, RESET_MARKER_TYPE } from "./entries.js";
import { nextHistorySeq } from "./history.js";
import { inspectResetTail } from "./reset/artifacts.js";
import { markerContent, type BrainCapacity } from "./text.js";
import { currentReset } from "./window.js";

/** Spacing between durable seq breadcrumbs, in active-branch history seqs. */
export const MARKER_INTERVAL = 30;

export type MarkerOptions = Readonly<{ force?: boolean }>;

type AnchorState = {
	readonly seqsAfterAnchor: number;
	readonly lastIsMarker: boolean;
	readonly hasConversation: boolean;
};

/** Inspect the active branch back to its latest boot, marker, or compaction anchor. */
function branchAnchorState(ctx: ExtensionContext, pending: readonly SessionBoundaryDraft[]): AnchorState {
	const entries = [...ctx.sessionManager.getBranch(), ...pending];
	let seqsAfterAnchor = 0;
	let lastIsMarker = false;
	let sawSeqEntry = false;
	let hasConversation = false;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.type === "custom" && entry.customType === RESET_MARKER_TYPE) break;
		const count = piSequenceCount(entry);
		if (count === 0) continue;
		const isMarker = entry.type === "custom_message" && entry.customType === MARKER_TYPE;
		if (!sawSeqEntry) {
			sawSeqEntry = true;
			lastIsMarker = isMarker;
		}
		if (isMarker || entry.type === "compaction" || (entry.type === "custom_message" && entry.customType === BOOT_TYPE)) {
			break;
		}
		seqsAfterAnchor += count;
		if (!(entry.type === "custom_message" && (entry.customType === CONTINUATION_TYPE || entry.customType === RESET_LAST_WORD_TYPE))) {
			hasConversation = true;
		}
	}
	return { seqsAfterAnchor, lastIsMarker, hasConversation };
}

/**
 * Stamp a marker naming its own global history seq (and brain capacity when known) every
 * MARKER_INTERVAL active-branch seqs, or whenever `force` is set before user input (once
 * the window has real conversation and is not already tipped by a marker). Skipped while a
 * reset tail awaits boot/continuation or a reset is drafted in `pending`.
 */
export function buildMarkerDraft(
	ctx: ExtensionContext,
	pending: readonly SessionBoundaryDraft[] = [],
	capacity?: BrainCapacity,
	options?: MarkerOptions,
): CustomMessageEntryDraft | undefined {
	if (pending.some((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE)) return;
	const reset = currentReset(ctx);
	if (reset) {
		const tail = inspectResetTail(ctx, reset.id, reset.data.windowId);
		if (tail && (!tail.boot || !tail.continuation)) return;
	}
	const anchor = branchAnchorState(ctx, pending);
	if (anchor.lastIsMarker) return;
	const due = options?.force ? anchor.hasConversation : anchor.seqsAfterAnchor + 1 >= MARKER_INTERVAL;
	if (!due) return;
	const seq = nextHistorySeq(ctx, pending);
	return { type: "custom_message", customType: MARKER_TYPE, content: markerContent(seq, capacity), display: false, details: { seq } };
}

/** Stamp a due marker before a run starts; active runs append the same draft at turn_end. */
export function maybeSendMarker(pi: ExtensionAPI, ctx: ExtensionContext, capacity?: BrainCapacity, options?: MarkerOptions): void {
	const draft = buildMarkerDraft(ctx, [], capacity, options);
	if (!draft) return;
	const { type: _type, ...message } = draft;
	pi.sendMessage(message, { triggerTurn: false });
}
