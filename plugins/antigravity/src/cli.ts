import { runToolServer, type Meta } from "../../mcp/server.js";
import { bindOperation, createNoteTools } from "../../mcp/operations.js";
import type { HistoryContext } from "../../../src/history/corpus.js";
import { localHistoryCorpus } from "../../../src/history/local.js";
import { historyList, historyRead, historySearch, historySessions } from "../../../src/tools/history.js";
import { preInvocation } from "./hooks.js";
import { resolveContext } from "./identity.js";

async function main(): Promise<void> {
	if (process.argv[2] === "mcp") {
		const history = async (meta: Meta): Promise<HistoryContext> => {
			const notes = await resolveContext(meta);
			return { cwd: notes.cwd, corpus: localHistoryCorpus({}) };
		};
		await runToolServer({
			name: "notesoup",
			...createNoteTools(
				meta => resolveContext(meta),
				[
					bindOperation(historySessions, history),
					bindOperation(historyList, history),
					bindOperation(historySearch, history),
					bindOperation(historyRead, history),
				],
			),
		});
		return;
	}
	if (process.argv[2] !== "pre-invocation") throw new Error("Expected mcp or pre-invocation.");
	let raw = "";
	for await (const chunk of process.stdin) {
		raw += chunk;
		if (Buffer.byteLength(raw) > 1024 * 1024) throw new Error("Hook input exceeds 1 MiB.");
	}
	const value: unknown = JSON.parse(raw);
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a hook object.");
	process.stdout.write(JSON.stringify(await preInvocation(value as Record<string, unknown>)) + "\n");
}

main().catch(error => { process.stderr.write(`notesoup: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
