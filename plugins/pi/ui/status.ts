/** Quiet footer status for notesoup: hidden when normal, visible only on off / cap / dreaming / low budget. */
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";

export const NOTESOUP_STATUS_KEY = "notesoup";

export type NotesoupStatusState = {
	enabled: boolean;
	cap?: number;
	dreaming?: string;
	/** Remaining tokens before the hard-reserve wipe (null when unknown). */
	remaining: number | null;
	/** True when automatic reset is active and the current window has crossed into the warning runway. */
	lowBudget: boolean;
};

function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(tokens);
}

/** Format the footer string, or undefined to hide the slot when nothing notable is active. */
export function formatNotesoupStatus(state: NotesoupStatusState, theme?: Pick<Theme, "fg">): string | undefined {
	const fg = (color: "dim" | "accent" | "warning" | "muted", text: string) => theme ? theme.fg(color, text) : text;
	if (!state.enabled) return fg("dim", "🥣 off");
	const pills: string[] = [];
	if (state.dreaming) pills.push(fg("accent", "dreaming"));
	if (state.cap !== undefined) pills.push(fg("muted", `cap ${formatTokens(state.cap)}`));
	if (state.lowBudget && state.remaining !== null) pills.push(fg("warning", `${formatTokens(state.remaining)} left`));
	if (pills.length === 0) return undefined;
	return `🥣 ${pills.join(fg("dim", " · "))}`;
}

export type StatusSources = {
	isEnabled: (ctx: ExtensionContext) => boolean;
	budgetStatus: (ctx: ExtensionContext) => { remaining: number | null; cap?: number; lowBudget: boolean };
	dreamingProject: (ctx: ExtensionContext) => string | undefined;
};

export function registerStatus(pi: ExtensionAPI, sources: StatusSources): { refresh: (ctx: ExtensionContext) => void } {
	const refresh = (ctx: ExtensionContext): void => {
		const setStatus = ctx.ui?.setStatus;
		if (typeof setStatus !== "function") return;
		const enabled = sources.isEnabled(ctx);
		const budget = enabled ? sources.budgetStatus(ctx) : { remaining: null, lowBudget: false };
		const state: NotesoupStatusState = {
			enabled,
			cap: budget.cap,
			dreaming: enabled ? sources.dreamingProject(ctx) : undefined,
			remaining: budget.remaining,
			lowBudget: budget.lowBudget,
		};
		setStatus.call(ctx.ui, NOTESOUP_STATUS_KEY, formatNotesoupStatus(state, ctx.ui.theme));
	};
	pi.on("session_start", (_event, ctx) => refresh(ctx));
	pi.on("session_tree", (_event, ctx) => refresh(ctx));
	pi.on("model_select", (_event, ctx) => refresh(ctx));
	pi.on("turn_start", (_event, ctx) => refresh(ctx));
	pi.on("turn_end", (_event, ctx) => refresh(ctx));
	pi.on("agent_settled", (_event, ctx) => refresh(ctx));
	return { refresh };
}
