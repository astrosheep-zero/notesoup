import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { COUNTDOWN_LINE, warningPrompt } from "../../src/budget/text.js";
import { measureBudget } from "./budget.js";
import { BOOT_SECTION, hasSurfaceBoot, protocolSection, restoreWarnings } from "./window.js";
import { preflight } from "./engine.js";
import { registerTools } from "./tools.js";

export const name = "notesoup-dsh";
export const inject = ["tools", "sessions", "systemPrompt", "llm", "tokenMeter", "sessionQuery", "compaction"];

declare module "@deepseek-ai/dsh-llm" {
	interface MessageSourceMap {
		"notesoup-boot": { kind: "notesoup-boot"; windowId: string };
		"notesoup-budget": { kind: "notesoup-budget"; windowId: string; phase: "warning" };
		"notesoup-continuation": { kind: "notesoup-continuation" };
	}
}

export function apply(ctx: Context): void {
	const engine = preflight(ctx);
	ctx.on("agent/created", async ({ agent, signal }) => {
		preflight(ctx);
		await engine.windows.adopt(agent, signal);
	});
	// Fixed protocol stays in system prompt; writable note snapshots enter only as user-role messages.
	ctx.systemPrompt.section({ name: BOOT_SECTION, order: 2450, interpolate: false, text: ({ agent }) => agent ? protocolSection(engine.config) : "" });
	ctx.on("system-prompt/assemble", async (_assembly, input, next) => {
		const assembly = await next();
		if (input.agent && !assembly.sections.some((section) => section.name === BOOT_SECTION)) {
			throw Object.assign(new Error("notesoup: boot section was removed; restore notesoup:boot before running this agent."), { code: "BOOT_SECTION" });
		}
		return assembly;
	}, { prepend: true });
	ctx.on("agent/pre-step", async ({ agent, messages, step, signal }, next) => {
		preflight(ctx);
		const state = engine.windows.get(agent.session);
		if (!signal.aborted && engine.config.auto) {
			const budget = await measureBudget(ctx, agent, engine.config, signal);
			if (budget && budget.remaining <= budget.warning && !state.warned) {
				agent.steer(createUserMessage({ content: [{ type: "text", text: `${warningPrompt()}\n${COUNTDOWN_LINE}` }], source: { kind: "notesoup-budget", windowId: state.snapshot.windowId, phase: "warning" } }));
				state.warned = true;
			}
		}
		const decision = await next();
		if (decision.kind !== "enter" || signal.aborted) return decision;
		if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision;
		if (hasSurfaceBoot(agent.session, state.snapshot.windowId)) return decision;
		const boot = createUserMessage({ content: [{ type: "text", text: state.snapshot.boot }], source: { kind: "notesoup-boot", windowId: state.snapshot.windowId } });
		return { ...decision, messages: [boot, ...decision.messages] };
	});
	ctx.on("agent/turn-stopping", async ({ agent, signal }) => {
		if (signal.aborted) return;
		const state = engine.windows.get(agent.session);
		const requested = state.pendingReset;
		const result = await engine.compactIfNeeded(agent, "pressure", signal, { betweenTurns: !requested });
		// A clean between-turns budget rollover or terminate:true reset waits for the next human turn.
		if (result && requested && !requested.terminate && state.continuation !== undefined) {
			agent.steer(createUserMessage({ content: [{ type: "text", text: state.continuation }], source: { kind: "notesoup-continuation" } }));
		}
	});
	ctx.on("session/event", (session, event) => {
		if (event.type === "turn/end" && event.data.reason.kind !== "completed") {
			const state = engine.windows.get(session);
			state.pendingReset = undefined;
			restoreWarnings(state, session.snapshotEvents());
		}
	});
	registerTools(ctx, engine);
}
export default { name, inject, apply };
