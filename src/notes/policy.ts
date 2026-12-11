import { NoteError } from "./errors.js";
import { codePointCount, sliceCodePoints } from "../text-match.js";

export type NotePolicyFields = { pinned?: boolean; budget?: number; readonly?: boolean };
export type NotePolicy = Required<NotePolicyFields>;
/** Per-note body budgets in Unicode code points (chars). */
export const DEFAULT_NOTE_BUDGET = 8192;
export const DEFAULT_CHEATSHEET_BUDGET = 4096;
export const MAX_PINNED_NOTES = 5;
export const WARNING_OPEN_TAG = "<notesoup:warning>";
export const WARNING_CLOSE_TAG = "</notesoup:warning>";
/** Boot index truncates descriptions past this code-point cap; longer values still save with a warning. */
export const MAX_DESCRIPTION_CHARS = 160;
/** Defaults and ordering live here; no other layer assigns behavior by page name. */
const DEFAULT_PINNED_PAGES = ["CHEATSHEET.md"] as const;

export function isDefaultPinnedPath(path: string): boolean {
	return DEFAULT_PINNED_PAGES.some(page => page === path);
}

export function validateNotePolicy(fields: NotePolicyFields): void {
	for (const key of ["pinned", "readonly"] as const) {
		if (fields[key] !== undefined && typeof fields[key] !== "boolean") throw new NoteError("invalid_policy", `${key} must be a boolean.`);
	}
	if (fields.budget !== undefined && (!Number.isSafeInteger(fields.budget) || fields.budget <= 0)) {
		throw new NoteError("invalid_policy", "budget must be a positive integer.");
	}
}

/** Only root default pages are pinned implicitly; an explicit false always wins. */
export function effectiveNotePolicy(fields: NotePolicyFields, path: string): NotePolicy {
	validateNotePolicy(fields);
	const defaultPage = DEFAULT_PINNED_PAGES.some(page => page === path);
	return {
		pinned: fields.pinned ?? defaultPage,
		budget: fields.budget ?? (defaultPage ? DEFAULT_CHEATSHEET_BUDGET : DEFAULT_NOTE_BUDGET),
		readonly: fields.readonly ?? false,
	};
}

export function pinnedPageOrder(path: string): number {
	const index = DEFAULT_PINNED_PAGES.findIndex(page => page === path);
	return index === -1 ? DEFAULT_PINNED_PAGES.length : index;
}

export function truncateToChars(text: string, maxChars: number): { text: string; shownChars: number; totalChars: number; truncated: boolean } {
	const totalChars = codePointCount(text);
	if (totalChars <= maxChars) return { text, shownChars: totalChars, totalChars, truncated: false };
	const shownChars = Math.max(0, maxChars);
	return { text: sliceCodePoints(text, 0, shownChars).text, shownChars, totalChars, truncated: true };
}

export function renderWarnings(warnings: readonly string[]): string {
	if (warnings.length === 0) return "";
	if (warnings.length === 1) return `${WARNING_OPEN_TAG}${warnings[0]}${WARNING_CLOSE_TAG}`;
	return `${WARNING_OPEN_TAG}\n${warnings.join("\n")}\n${WARNING_CLOSE_TAG}`;
}

export function noteBudgetWarnings(body: string, policy: NotePolicy): string[] {
	const chars = codePointCount(body);
	if (chars <= policy.budget) return [];
	const action = policy.pinned ? "boot truncates it to budget — trim, split, or unpin." : "trim or split it.";
	return [`note body is ${chars} chars (budget ${policy.budget}); ${action}`];
}

export function noteDescriptionWarnings(description?: string): string[] {
	if (description === undefined) return [];
	const count = codePointCount(description);
	return count > MAX_DESCRIPTION_CHARS
		? [`description is ${count} chars (max ${MAX_DESCRIPTION_CHARS}); boot index truncates it.`]
		: [];
}

export function noteWarnings(body: string, policy: NotePolicy, description?: string): string[] {
	return [...noteBudgetWarnings(body, policy), ...noteDescriptionWarnings(description)];
}

export function assertNoteUnlocked(fields: NotePolicyFields, unlock?: boolean): void {
	if (fields.readonly === true && unlock !== false) throw new NoteError("readonly", "This note has a soft readonly lock; explicitly set readonly:false to unlock before changing it (or in the same call).");
}

/** Apply only explicit values, leaving absent on-disk defaults absent across moves. */
export function applyNotePolicy(target: NotePolicyFields, fields: NotePolicyFields): void {
	validateNotePolicy(fields);
	for (const key of ["pinned", "budget", "readonly"] as const) {
		if (fields[key] !== undefined) Object.assign(target, { [key]: fields[key] });
	}
}
