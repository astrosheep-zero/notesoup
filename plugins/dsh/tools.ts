import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { HarnessError } from "@deepseek-ai/dsh-llm";
import { defineTool, type JsonSchemaNode, type ObjectJsonSchema, type ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { Static, TSchema } from "typebox";
import { Check, Errors } from "typebox/value";
import { notesList, notesRead, notesUpdate, notesWrite } from "../../src/tools/notes.js";
import { historyList, historyRead, historySearch, historySessions } from "../../src/tools/history.js";
import { success } from "../../src/result.js";
import type { Operation } from "../../src/tools/result.js";
import { historyContext } from "./history.js";
import { notesCwd, notesIdentity, type PendingReset } from "./window.js";
import { notesToolContext } from "../../src/tools/notes-context.js";
import { measureBudget } from "./budget.js";
import { preflight, type NotesoupCompactionEngine } from "./engine.js";

/** dsh enforces a small schema subset; TypeBox remains the full validator at execution. */
function hostSchema(schema: TSchema): JsonSchemaNode {
	const value = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
	const result: Record<string, unknown> = {};
	for (const key of ["type", "required", "additionalProperties", "enum", "const", "description", "title", "default", "examples"]) if (value[key] !== undefined) result[key] = value[key];
	if (Array.isArray(value.anyOf)) result.oneOf = value.anyOf.map((branch) => hostSchema(branch as TSchema));
	if (value.properties) result.properties = Object.fromEntries(Object.entries(value.properties as Record<string, TSchema>).map(([key, child]) => [key, hostSchema(child)]));
	if (value.items) result.items = hostSchema(value.items as TSchema);
	return result as JsonSchemaNode;
}
function requireAgent(exec: ToolRunContext): Agent {
	if (!exec.agent) throw new HarnessError("notesoup: this tool needs an agent session; call it from a dsh agent.", "AGENT_REQUIRED");
	exec.signal.throwIfAborted();
	return exec.agent;
}

function register<P extends TSchema, D, R extends readonly unknown[]>(ctx: Context, operation: Operation<P, D, R>, inputs: (agent: Agent) => Readonly<R> | Promise<Readonly<R>>): void {
	ctx.tools.register({
		name: operation.name,
		description: operation.description,
		parameters: hostSchema(operation.parameters) as ObjectJsonSchema & Record<string, unknown>,
		output: operation.outputSchema !== undefined ? {
			schema: hostSchema(operation.outputSchema),
			render: (_args, value) => [{ type: "text", text: operation.render(success(value as D)) }],
		} : {
			schema: { type: "string" },
			render: (_args, value) => [{ type: "text", text: value as string }],
		},
		async execute(args, exec) {
			const agent = requireAgent(exec);
			preflight(ctx);
			if (!Check(operation.parameters, args)) {
				const error = Errors(operation.parameters, args).find((problem) => problem.keyword !== "boolean");
				throw new HarnessError(`notesoup: invalid ${operation.name} parameter ${error?.instancePath || "/"}: ${error?.message ?? "invalid value"}; use the tool schema's bounds.`, "INVALID_PARAMS");
			}
			const rest = await inputs(agent);
			exec.signal.throwIfAborted();
			const result = await operation.execute(args as Static<P>, ...rest);
			if (!result.ok) throw new HarnessError(operation.render(result), result.error.code);
			return operation.outputSchema !== undefined ? result.data : operation.render(result);
		},
	});
}

export function registerTools(ctx: Context, engine: NotesoupCompactionEngine): void {
	const nestedResets = new WeakMap<Agent, Map<string, PendingReset>>();
	ctx.on("tools/result", (exec, result) => {
		if (!exec.agent) return;
		const state = engine.windows.get(exec.agent.session);
		if (exec.name === "empty_brain" && !result.isError) {
			const value = result.value as { window_id?: string; last_word?: string; terminate?: boolean };
			if (value.window_id === state.snapshot.windowId) {
				const pending: PendingReset = { ...(value.last_word ? { lastWord: value.last_word } : {}), terminate: value.terminate === true };
				if (!exec.parent) state.pendingReset ??= pending;
				else {
					const roots = nestedResets.get(exec.agent) ?? new Map<string, PendingReset>();
					if (!roots.has(exec.rootCallId)) roots.set(exec.rootCallId, pending);
					nestedResets.set(exec.agent, roots);
				}
			}
		}
		const nested = !exec.parent ? nestedResets.get(exec.agent)?.get(exec.rootCallId) : undefined;
		if (nested) {
			nestedResets.get(exec.agent)?.delete(exec.rootCallId);
			if (!result.isError) state.pendingReset ??= nested;
		}
	});
	const toolContext = (agent: Agent) => notesToolContext(notesIdentity(agent, engine.config), notesCwd(agent));
	register(ctx, notesWrite, (agent) => [toolContext(agent)] as const);
	register(ctx, notesUpdate, (agent) => [toolContext(agent)] as const);
	register(ctx, notesRead, (agent) => [toolContext(agent)] as const);
	register(ctx, notesList, (agent) => [toolContext(agent)] as const);
	register(ctx, historySessions, (agent) => [historyContext(ctx, agent.session.id, notesCwd(agent))] as const);
	register(ctx, historyList, (agent) => [historyContext(ctx, agent.session.id, notesCwd(agent))] as const);
	register(ctx, historySearch, (agent) => [historyContext(ctx, agent.session.id, notesCwd(agent))] as const);
	register(ctx, historyRead, (agent) => [historyContext(ctx, agent.session.id, notesCwd(agent))] as const);
	ctx.tools.register(defineTool({
		name: "empty_brain",
		description: "Clear your in-context memory and start a fresh context window after this tool batch. Your session, notes, and history survive. Pass `last_word` to stick a tiny note on your forehead for after the wipe.",
		parameters: {
			last_word: { type: "string", description: "A tiny sticky note (at most 300 characters), slapped on your forehead after the wipe." },
			terminate: { type: "boolean", description: "Stop after the wipe." },
		},
		output: {
			schema: {
				type: "object",
				properties: {
					window_id: { type: "string", required: true },
					reset_requested: { type: "boolean", required: true },
					last_word: { type: "string" },
					terminate: { type: "boolean", required: true },
				},
				additionalProperties: false,
			},
			render: (_args, value) => [{ type: "text", text: `notesoup: reset requested for ${value.window_id}; finish this tool batch, then recover from your notes.` }],
		},
		async execute(args, exec) {
			const agent = requireAgent(exec);
			preflight(ctx);
			const lastWord = typeof args.last_word === "string" ? args.last_word.trim() || undefined : undefined;
			const length = lastWord ? Array.from(lastWord).length : 0;
			if (length > 500) throw new HarnessError(`last_word is ${length} characters; the sticky note holds 500. Shorten it and call again.`, "INVALID_PARAMS");
			const terminate = args.terminate === true;
			if (terminate) exec.concludeTurn();
			const state = engine.windows.get(agent.session);
			return { window_id: state.snapshot.windowId, reset_requested: true, ...(lastWord ? { last_word: lastWord } : {}), terminate };
		},
	}));
	ctx.tools.register(defineTool({
		name: "get_context_remaining",
		description: "Check how much room your brain has left before it gets forcibly emptied. Returns null when unknown.",
		parameters: {},
		output: { schema: { type: "object", properties: { remaining_tokens: { oneOf: [{ type: "integer" }, { type: "null" }], required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
		async execute(_args, exec) {
			const agent = requireAgent(exec);
			preflight(ctx);
			const budget = await measureBudget(ctx, agent, engine.config, exec.signal);
			return { remaining_tokens: budget?.countdown ?? null };
		},
	}));
}
