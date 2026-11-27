import { runToolServer } from "../../mcp/server.js";
import { createNoteTools } from "../../mcp/operations.js";
import { preInvocation } from "./hooks.js";
import { resolveContext } from "./identity.js";

async function main(): Promise<void> {
	if (process.argv[2] === "mcp") {
		await runToolServer({ name: "notesoup", ...createNoteTools(meta => resolveContext(meta)) });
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
