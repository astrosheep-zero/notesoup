import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { createNotesStore, projectKey } from "../src/notes/index.js";

const exec = promisify(execFile);
const agy = process.env.NOTESOUP_AGY_LIVE;
const PINS = ["SYNTHETIC_HUMAN_BOOT_2187", "SYNTHETIC_PROJECT_BOOT_4271", "SYNTHETIC_MODEL_BOOT_3364"];
const SERVER = "notesoup_notesoup";
const OPS = ["notes_read", "notes_write", "notes_update", "notes_list"];
type Part = { text?: string; functionCall?: { name: string; args: Record<string, unknown> }; functionResponse?: { name: string; response: unknown } };
type Message = { role: string; parts: Part[] };
type ModelRequest = { contents: Message[]; systemInstruction?: Message };

function repo(): string {
	let dir = dirname(fileURLToPath(import.meta.url));
	while (!existsSync(join(dir, "tsconfig.json"))) dir = dirname(dir);
	return dir;
}

function responseFor(body: ModelRequest, bootOnly: boolean): Part {
	if (bootOnly) return { text: "Synthetic boot-only turn complete." };
	const user = body.contents.filter(c => c.role === "user").flatMap(c => c.parts).map(p => p.text ?? "").join("\n");
	const tag = user.includes("CHILD_FIXTURE_PROBE 1") ? "CHILD_ONE" : user.includes("CHILD_FIXTURE_PROBE 2") ? "CHILD_TWO" : "ROOT";
	const calls = body.contents.flatMap(c => c.parts).flatMap(p => p.functionCall ? [p.functionCall.name] : []);
	const n = calls.filter(c => c === "call_mcp_tool").length;
	const mcp = (name: string, args: Record<string, unknown>): Part => ({ functionCall: { name: "call_mcp_tool", args: { ServerName: SERVER, ToolName: name, Arguments: args } } });
	if (n === 0) return mcp("notes_write", { address: "scratch.md", content: `${tag}_SENTINEL` });
	if (n === 1) return mcp("notes_read", { address: "scratch.md" });
	if (n === 2) return mcp("notes_update", { address: "scratch.md", edits: [{ oldText: `${tag}_SENTINEL`, newText: `${tag}_EDITED` }] });
	if (n === 3) return mcp("notes_list", {});
	if (tag !== "ROOT") return { text: "Child fixture done." };
	if (!calls.includes("define_subagent")) return { functionCall: { name: "define_subagent", args: { Name: "fixture-worker", Description: "Synthetic fixture worker", SystemPrompt: "Only run the fixture.", EnableMCPTools: true } } };
	const count = calls.filter(c => c === "invoke_subagent").length;
	if (count < 2) return { functionCall: { name: "invoke_subagent", args: { TypeName: "fixture-worker", Role: "Fixture Worker", Prompt: `CHILD_FIXTURE_PROBE ${count + 1}` } } };
	return { text: "Fixture responder finished." };
}

// Opt in with the real agy 1.5.17 executable. This is a local scripted provider, not an LLM quality test.
// It exercises native plugin install/discovery, native hook injection and actual MCP calls.
test("native AGY installs Notesoup and injects boot before any tool, including two concurrent children", { skip: !agy, timeout: 90_000 }, async t => {
	const root = await mkdtemp(join(tmpdir(), "notesoup-agy-live-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const home = join(root, "home"), notesHome = join(root, "notes"), cwd = join(root, "work");
	const settings = join(home, ".gemini", "antigravity-cli");
	await Promise.all([mkdir(settings, { recursive: true }), mkdir(cwd), mkdir(notesHome)]);
	await writeFile(join(settings, "settings.json"), JSON.stringify({ modelProvider: "gemini", permissions: { allow: OPS.map(op => `mcp(${SERVER}/${op})`) } }));
	const noExternal = "http://127.0.0.1:1";
	const env = { HOME: home, NOTESOUP_HOME: notesHome, PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
		XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local/share"),
		GEMINI_API_KEY: "dummy", BROWSER: "/usr/bin/false", HTTP_PROXY: noExternal, HTTPS_PROXY: noExternal, ALL_PROXY: noExternal,
		http_proxy: noExternal, https_proxy: noExternal, all_proxy: noExternal, NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" };
	const requestLog: ModelRequest[] = [];
	let bootOnly = true;
	let resumeRequests = 0;
	let resuming = false;
	const server = createServer(async (request, response) => {
		try {
			let raw = "";
			for await (const chunk of request) raw += chunk;
			const body: ModelRequest = JSON.parse(raw);
			requestLog.push(body);
			const part = resuming
				? resumeRequests++ === 0
					? { functionCall: { name: "call_mcp_tool", args: { ServerName: SERVER, ToolName: "notes_read", Arguments: { address: "scratch.md" } } } }
					: { text: "Resumed fixture complete." }
				: responseFor(body, bootOnly);
			const data = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 4, totalTokenCount: 24 } };
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			response.end(`data: ${JSON.stringify(data)}\n\n`);
		} catch (error) { response.writeHead(500); response.end(String(error)); }
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const options = { env: { ...env, GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${addr.port}` }, cwd, timeout: 35_000, maxBuffer: 4 * 1024 * 1024 };
	t.diagnostic(`agy ${(await exec(agy!, ["--version"], options)).stdout.trim()}`);
	const installed = await exec(agy!, ["plugin", "install", join(repo(), "plugins/antigravity")], options);
	assert.match(installed.stdout + installed.stderr, /Installed to/);
	const store = createNotesStore({ home: notesHome, sessionId: "seed", projectKey: projectKey(cwd, notesHome), agent: "anonymous", model: "gemini-3-1-pro-low" });
	await store.write("@human/CHEATSHEET.md", PINS[0]!);
	await store.write("@project/CHEATSHEET.md", PINS[1]!);
	await store.write("@model/CHEATSHEET.md", PINS[2]!);
	const args = ["-p", "Run notesoup fixture probe.", "--output-format", "stream-json", "--add-dir", cwd, "--disable-slash-commands"];
	const boot = await exec(agy!, args, options);
	assert.match(boot.stdout, /SUCCESS/);
	assert.equal(requestLog.length, 1);
	const verifyBoot = (body: ModelRequest): string => {
		const parts = body.contents.flatMap(c => c.parts.map(p => ({ ...p, role: c.role })));
		assert.ok(parts.every(p => p.functionCall === undefined && p.functionResponse === undefined), "boot must precede all tool calls");
		const protocol = parts.find(p => p.text?.includes("<notesoup:notes_protocol>"));
		assert.ok(protocol?.text?.includes("<SYSTEM_MESSAGE>"), "native hook protocol retains system-message provenance");
		const note = parts.find(p => p.text?.includes("YOUR NOTES"));
		assert.equal(note?.role, "user");
		assert.ok(PINS.every(pin => note?.text?.includes(pin) && !protocol?.text?.includes(pin) && !JSON.stringify(body.systemInstruction).includes(pin)));
		const id = /Antigravity conversation ([0-9a-f-]{36})/.exec(note!.text!)?.[1];
		assert.ok(id);
		return id;
	};
	verifyBoot(requestLog[0]!);
	bootOnly = false;
	const callRun = await exec(agy!, args, options);
	assert.match(callRun.stdout, /SUCCESS/);
	const fresh = requestLog.slice(1).filter(b => b.contents.flatMap(c => c.parts).every(p => !p.functionCall && !p.functionResponse));
	assert.equal(fresh.length, 3, "root and two parallel children each receive their own first request");
	const ids = fresh.map(verifyBoot);
	assert.equal(new Set(ids).size, 3);
	const sessions = join(notesHome, "pi", "session");
	const outputs: string[] = [];
	for (const id of ids) outputs.push((await readFile(join(sessions, id, "scratch.md"), "utf8")).trim().split("\n").at(-1)!);
	assert.deepEqual(outputs.sort(), ["CHILD_ONE_EDITED", "CHILD_TWO_EDITED", "ROOT_EDITED"]);
	assert.equal((await readdir(sessions)).filter(id => ids.includes(id)).length, 3);
	for (const tag of ["CHILD_ONE", "CHILD_TWO", "ROOT"]) {
		const completed = requestLog.find(b => b.contents.flatMap(c => c.parts).some(p => p.functionResponse?.name === "call_mcp_tool" && JSON.stringify(p.functionResponse).includes(`${tag}_SENTINEL`)));
		assert.ok(completed, `${tag} got its own read result`);
	}
	resuming = true;
	const start = requestLog.length;
	const resumed = await exec(agy!, ["--conversation", ids[0]!, ...args], options);
	assert.match(resumed.stdout, /SUCCESS/);
	const followup = requestLog.slice(start);
	const resumedParts = followup[0]!.contents.flatMap(c => c.parts);
	assert.equal(resumedParts.filter(p => p.text?.includes("YOUR NOTES")).length, 1, "resume retains its original boot without reinjecting");
	assert.ok(resumedParts.some(p => p.text?.includes(ids[0]!) && PINS.every(pin => p.text!.includes(pin))));
	assert.ok(followup.at(-1)!.contents.flatMap(c => c.parts).some(p => p.functionResponse?.name === "call_mcp_tool" && JSON.stringify(p.functionResponse).includes("ROOT_EDITED")), "resume reads same isolated session note");
});
