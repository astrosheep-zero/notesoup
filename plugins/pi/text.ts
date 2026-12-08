import { COUNTDOWN_LINE, GUIDANCE_CLOSE_TAG, GUIDANCE_OPEN_TAG, WARNING_BODY, WARNING_CALL } from "../../src/budget/text.js";

export type BrainCapacity = { readonly used: number; readonly limit: number };

/**
 * Pi-only protocol hints. Pi's TUI drops the human's visible transcript when a window resets,
 * the model owns when that reset happens, and Pi stamps periodic seq markers. A host without
 * those behaviors must not carry these — the claims would be false there. The bare `empty_brain`
 * token is interpolated by renderProtocolBlock; the prose itself stays plain English.
 */
export const PI_PRE_RESET_HINTS = `Anything you say here is erased with the reset — the human can't read it afterward either. Put the handoff in your notes; explanations belong after the reset.
Unless the human explicitly directs otherwise, decide for yourself when to call empty_brain. Don't keep asking them whether to reset.
Periodic <notesoup:marker seq="N" brain_capacity="used/limit" /> tags mark history position and brain fill at that point: each marker itself occupies that history seq, and brain_capacity shows used/usable tokens before wipe.`;

export { warningNotice as warningContent } from "../../src/budget/text.js";

/** Odometer breadcrumb: names its own history seq and optional brain capacity snapshot (used/usable before wipe). */
export function markerContent(seq: number, capacity?: BrainCapacity): string {
	return capacity
		? `<notesoup:marker seq="${seq}" brain_capacity="${capacity.used}/${capacity.limit}" />`
		: `<notesoup:marker seq="${seq}" />`;
}

/** Approved manual close-out notices; both variants live here. */
export const COMMAND_NOTICE = {
	prompted: "The human ran /empty. Save your notes now and call `empty_brain` immediately. Anything you say here will be erased afterward — put the handoff in your notes. The command below is context for your notes, not a task for the fresh window. Anything the human sends separately from now on should be handled after the reset.",
	bare: "The human ran /empty. Save your notes now and call `empty_brain` immediately. Anything you say here will be erased afterward — put the handoff in your notes. Anything the human sends from now on should be handled after the reset.",
};

/** Manual orders omit budget timing hints; deferred work sits outside the notice. */
export function commandWarningContent(commandLine?: string): string {
	const notice = commandLine ? COMMAND_NOTICE.prompted : COMMAND_NOTICE.bare;
	return `${GUIDANCE_OPEN_TAG}\n${notice}\n${WARNING_BODY}\n${WARNING_CALL}\n${COUNTDOWN_LINE}\n${GUIDANCE_CLOSE_TAG}${commandLine ? `\n${commandLine}` : ""}`;
}
