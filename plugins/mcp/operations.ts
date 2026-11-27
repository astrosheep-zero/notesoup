/** Bind each core operation to host context, resolved only after validating this request. */
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Static, TSchema } from "typebox";
import { Check } from "typebox/value";
import { notesList, notesRead, notesUpdate, notesWrite } from "../../src/tools/notes.js";
import type { NotesToolContext } from "../../src/tools/notes-context.js";
import { wireResult, type Operation } from "../../src/tools/result.js";
import { paramProblem } from "../../src/tools/schema.js";
import type { Meta, ToolSet } from "./server.js";

type Bound = { tool: Tool; structured: boolean; call(args: unknown, meta: Meta): Promise<CallToolResult> };
type Resolve<C> = (meta: Meta, params: Record<string, unknown>) => Promise<C>;

function refusal(code: string, message: string, structured = false): CallToolResult {
	return { content: [{ type: "text", text: `error: ${code}: ${message}` }], ...(structured ? { structuredContent: { error: message, code } } : {}), isError: true };
}

export function bindOperation<P extends TSchema, D, C>(op: Operation<P, D, [C]>, resolve: Resolve<C>): Bound {
	const structured = op.outputSchema !== undefined;
	return {
		structured,
		tool: { name: op.name, description: op.description, inputSchema: JSON.parse(JSON.stringify(op.parameters)),
			...(structured ? { outputSchema: { type: "object", ...JSON.parse(JSON.stringify(op.outputSchema)) } } : {}) },
		async call(args, meta) {
			const params = args ?? {};
			if (!Check(op.parameters, params)) return refusal("invalid_params", `invalid ${op.name} parameters: ${paramProblem(op.parameters, params)}`, structured);
			const ctx = await resolve(meta, params as Record<string, unknown>);
			const outcome = await op.execute(params as Static<P>, ctx);
			return { content: [{ type: "text", text: op.render(outcome) }], ...(structured ? { structuredContent: wireResult(outcome) as Record<string, unknown> } : {}),
				...(outcome.ok ? {} : { isError: true }) };
		},
	};
}

export function createNoteTools(resolve: Resolve<NotesToolContext>, additional: Bound[] = [], fallbackCode = "notesoup_error"): ToolSet {
	const entries = [bindOperation(notesWrite, resolve), bindOperation(notesUpdate, resolve), bindOperation(notesRead, resolve), bindOperation(notesList, resolve), ...additional];
	const byName = new Map(entries.map(entry => [entry.tool.name, entry]));
	return {
		tools: () => entries.map(entry => entry.tool),
		async callTool(name, args, meta) {
			const entry = byName.get(name);
			if (!entry) return refusal("unknown_tool", `No notesoup operation named ${JSON.stringify(name)}.`);
			try { return await entry.call(args, meta); }
			catch (e) {
				const code = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : fallbackCode;
				return refusal(code, (e instanceof Error ? e.message : String(e)).replace(/[\r\n]+/g, " ").slice(0, 500), entry.structured);
			}
		},
	};
}
