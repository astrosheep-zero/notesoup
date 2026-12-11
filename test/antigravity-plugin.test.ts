import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createNotesStore } from "../src/notes/index.js";
import { bindingFromHook, contextForBinding, resolveContext } from "../plugins/antigravity/src/identity.js";
import { preInvocation } from "../plugins/antigravity/src/hooks.js";
import { writePiTranscript } from "./helpers/history-corpus.js";

const ROOT = "02a1590d-9743-492c-a7d1-644b408390c0";
const CHILD = "02a1590d-9743-492c-a7d1-644b408390c1";
const SIBLING = "02a1590d-9743-492c-a7d1-644b408390c2";
const prefix = "antigravity.google/";
const meta = (id = ROOT, root = ROOT, extra: Record<string, unknown> = {}) => ({ [`${prefix}conversation_id`]: id, [`${prefix}root_conversation_id`]: root, ...extra });
function repo(): string {
	let dir = dirname(fileURLToPath(import.meta.url));
	while (!existsSync(join(dir, "tsconfig.json"))) dir = dirname(dir);
	return dir;
}
const CLI = join(repo(), "plugins/antigravity/dist/antigravity/notesoup.js");

/** Producer-shaped fixtures: installed 1.5.17 root hook, native protobuf ancestry fields and MCP keys. */
test("Antigravity boots each conversation once with user-role notes and binds the current model per invocation", async t => {
	const root = await mkdtemp(join(tmpdir(), "notesoup-agy-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const env = { NOTESOUP_HOME: join(root, "notes"), PLUGIN_DATA: join(root, "data") };
	const cwd = join(root, "project"), childCwd = join(root, "child");
	await Promise.all([mkdir(cwd), mkdir(childCwd)]);
	const hook = { conversationId: ROOT, cwd, hookEventName: "PreInvocation", modelName: "gemini-3.1-pro-low", workspacePaths: [cwd], invocationNum: 0, initialNumSteps: 1 };
	const child = { ...hook, conversationId: CHILD, parentConversationId: ROOT, rootConversationId: ROOT, agentName: "Reviewer", modelName: "models/gemini-flash", cwd: childCwd };
	// Live 1.5.17 dynamic subagent hooks omit all ancestry and name fields.
	const sibling = { ...hook, conversationId: SIBLING, cwd: childCwd };
	await createNotesStore(contextForBinding(bindingFromHook(hook, env)).identity).write("CHEATSHEET.md", "ROOT_ONLY_PIN_12");
	await createNotesStore(contextForBinding(bindingFromHook(child, env)).identity).write("CHEATSHEET.md", "CHILD_ONLY_PIN_34");
	const boot = await preInvocation(hook, env);
	assert.equal(boot.injectSteps?.length, 2);
	const [protocol, data] = boot.injectSteps!;
	assert.ok(protocol && "systemMessage" in protocol && protocol.systemMessage.systemMessage.includes("notes_*"));
	assert.ok(data && "userMessage" in data && data.userMessage.includes("ROOT_ONLY_PIN_12") && !data.userMessage.includes("CHILD_ONLY_PIN_34"));
	assert.ok(!JSON.stringify(protocol).includes("ROOT_ONLY_PIN_12"));
	assert.deepEqual(await preInvocation({ ...hook, modelName: "gemini-3.1-pro-high" }, env), {});
	assert.equal((await resolveContext(meta(), env)).identity.model, "gemini-3-1-pro-high");
	const [childBoot, siblingBoot] = await Promise.all([preInvocation(child, env), preInvocation(sibling, env)]);
	assert.match(JSON.stringify(childBoot), /CHILD_ONLY_PIN_34/);
	assert.doesNotMatch(JSON.stringify(siblingBoot), /CHILD_ONLY_PIN_34|ROOT_ONLY_PIN_12/);
	const contexts = await Promise.all([resolveContext(meta(CHILD, ROOT, { [`${prefix}agent_name`]: "Reviewer", [`${prefix}parent_conversation_id`]: ROOT }), env), resolveContext(meta(SIBLING, ROOT, { [`${prefix}parent_conversation_id`]: ROOT }), env), resolveContext(meta(), env)]);
	assert.deepEqual(contexts.map(c => [c.identity.sessionId, c.identity.agent, c.cwd]), [[CHILD, "reviewer", childCwd], [SIBLING, "anonymous", childCwd], [ROOT, "anonymous", cwd]]);
	await assert.rejects(resolveContext({ [`${prefix}root_conversation_id`]: ROOT }, env), /native conversation ID/);
	await assert.rejects(resolveContext(meta(CHILD, SIBLING), env), /disagrees/);
	await assert.rejects(resolveContext(meta(CHILD, ROOT, { [`${prefix}agent_name`]: "Author" }), env), /disagrees/);
	await preInvocation({ ...hook, modelName: "auto" }, env);
	await assert.rejects(resolveContext(meta(), env), /No Notesoup hook binding/);
});

test("installed-shape stdio transport exposes notes and cross-harness history, refuses unbound calls, and interleaves conversation notes", async t => {
	const root = await mkdtemp(join(tmpdir(), "notesoup-agy-mcp-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const piRoot = join(root, "pi-sessions"), claudeRoot = join(root, "claude-projects"), codexRoot = join(root, "codex-sessions");
	await writePiTranscript(piRoot, "foreign-pi");
	const env = {
		NOTESOUP_HOME: join(root, "notes"),
		PLUGIN_DATA: join(root, "data"),
		NOTESOUP_HISTORY_PI_ROOT: piRoot,
		NOTESOUP_HISTORY_CLAUDE_ROOT: claudeRoot,
		NOTESOUP_HISTORY_CODEX_ROOT: codexRoot,
	};
	const base = { cwd: root, hookEventName: "PreInvocation", modelName: "gemini-3.1-pro-low" };
	for (const payload of [{ ...base, conversationId: ROOT }, { ...base, conversationId: CHILD }]) {
		const result = spawnSync(process.execPath, [CLI, "pre-invocation"], { env, input: JSON.stringify(payload), encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /YOUR NOTES/);
	}
	const client = new Client({ name: "fixture", version: "1" });
	await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], env }));
	t.after(() => client.close());
	const tools = (await client.listTools()).tools;
	assert.deepEqual(tools.map(x => x.name).sort(), ["history_list", "history_read", "history_search", "history_sessions", "notes_list", "notes_read", "notes_update", "notes_write"]);
	for (const tool of tools) {
		if (tool.name === "notes_read") assert.equal(tool.outputSchema?.type, "object");
		else assert.equal(tool.outputSchema, undefined);
	}
	const write = (id: string, content: string) => client.callTool({ name: "notes_write", arguments: { address: "scratch.md", content }, _meta: meta(id) });
	const read = (id: string) => client.callTool({ name: "notes_read", arguments: { address: "scratch.md" }, _meta: meta(id) });
	const writes = await Promise.all([write(ROOT, "ROOT_SENTINEL"), write(CHILD, "CHILD_SENTINEL")]);
	assert.ok(writes.every(result => !result.isError && result.structuredContent === undefined), JSON.stringify(writes));
	const rootRead = await read(ROOT), childRead = await read(CHILD);
	assert.equal((rootRead.structuredContent as { text: string }).text, "ROOT_SENTINEL");
	assert.equal((childRead.structuredContent as { text: string }).text, "CHILD_SENTINEL");
	assert.match(JSON.stringify(rootRead), /ROOT_SENTINEL/);
	assert.doesNotMatch(JSON.stringify(rootRead), /CHILD_SENTINEL/);
	assert.match(JSON.stringify(childRead), /CHILD_SENTINEL/);
	const update = await client.callTool({ name: "notes_update", arguments: { address: "scratch.md", edits: [{ oldText: "CHILD_SENTINEL", newText: "CHILD_EDITED" }] }, _meta: meta(CHILD) });
	assert.ok(!update.isError, JSON.stringify(update));
	assert.equal(update.structuredContent, undefined);
	assert.match(JSON.stringify(await read(CHILD)), /CHILD_EDITED/);
	const listing = await client.callTool({ name: "notes_list", arguments: {}, _meta: meta(CHILD) });
	assert.ok(!listing.isError, JSON.stringify(listing));
	assert.equal(listing.structuredContent, undefined);
	assert.match(JSON.stringify(listing), /scratch\.md/);
	const unbound = await client.callTool({ name: "notes_read", arguments: { address: "scratch.md" }, _meta: { [`${prefix}root_conversation_id`]: ROOT } });
	assert.equal(unbound.isError, true);
	assert.ok(unbound.structuredContent);
	assert.doesNotMatch(JSON.stringify(unbound), /ROOT_SENTINEL|CHILD_EDITED/);

	const noCurrent = await client.callTool({ name: "history_list", arguments: {}, _meta: meta(ROOT) });
	assert.equal(noCurrent.isError, true);
	assert.match(JSON.stringify(noCurrent), /history_unavailable/);
	const overview = await client.callTool({ name: "history_sessions", arguments: {}, _meta: meta(ROOT) });
	assert.notEqual(overview.isError, true, JSON.stringify(overview));
	assert.match(JSON.stringify(overview), /pi:foreign-pi/);
	const searched = await client.callTool({ name: "history_search", arguments: { session: "pi:*", query: "needle" }, _meta: meta(ROOT) });
	assert.notEqual(searched.isError, true, JSON.stringify(searched));
	assert.match(JSON.stringify(searched), /pi:foreign-pi/);
	const readEvent = await client.callTool({ name: "history_read", arguments: { session: "pi:foreign", seq: 1 }, _meta: meta(ROOT) });
	assert.notEqual(readEvent.isError, true, JSON.stringify(readEvent));
	assert.match(JSON.stringify(readEvent), /session pi:foreign-pi \| seq 1 \| user/);
	const unboundHistory = await client.callTool({ name: "history_sessions", arguments: {}, _meta: { [`${prefix}root_conversation_id`]: ROOT } });
	assert.equal(unboundHistory.isError, true);
	assert.doesNotMatch(JSON.stringify(unboundHistory), /foreign-pi/);
});
