import assert from "node:assert/strict";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import ts from "typescript";
import { dependencyViolations, moduleReferences } from "./helpers/dependency-graph.js";
import * as core from "../src/index.js";
import * as pi from "../plugins/pi/index.js";
import notesoup, { createNotesoup } from "../plugins/pi/index.js";

function repository(): string {
	let root = dirname(fileURLToPath(import.meta.url));
	while (!existsSync(join(root, "tsconfig.json"))) root = dirname(root);
	return root;
}

function sources(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? sources(join(directory, entry.name)) : entry.name.endsWith(".ts") ? [join(directory, entry.name)] : []);
}

function run(command: string, args: string[], cwd: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
		child.on("error", reject);
		child.on("close", (status) => resolve({ status, stdout, stderr }));
	});
}

const options: ts.CompilerOptions = { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2022 };

test("the host-neutral core resolves without any SDK or plugin dependency", () => {
	const root = repository();
	const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
	assert.equal(config.error, undefined);
	const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
	assert.deepEqual(parsed.errors, []);
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const shared = sources(join(root, "src"));
	for (const domain of ["notes", "boot", "history", "budget", "tools", "dream"]) assert.ok(shared.some((file) => file.startsWith(join(root, "src", domain) + "/")), `${domain} is included`);
	const sharedRuntime = new Set(["typebox"]);
	assert.deepEqual(dependencyViolations(root, shared, parsed.options, sharedRuntime), []);
	for (const name of sharedRuntime) {
		assert.equal(manifest.dependencies?.[name], undefined, `${name} is supplied by the host`);
		assert.equal(manifest.peerDependencies?.[name], "*", `${name} is a host-supplied peer dependency`);
		assert.equal(typeof manifest.devDependencies?.[name], "string", `${name} is pinned in devDependencies`);
	}
	const piVersion = manifest.devDependencies["@earendil-works/pi-coding-agent"];
	for (const name of ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
		assert.equal(manifest.devDependencies[name], piVersion, `${name} uses the same exact development release`);
		assert.equal(manifest.dependencies?.[name], undefined, `${name} is supplied by the host`);
		assert.equal(manifest.peerDependencies[name], `^${piVersion}`, `${name} requires the supported Pi host release`);
		assert.equal(manifest.peerDependenciesMeta[name]?.optional, true, `${name} stays an optional peer`);
	}
});

test("history resolves without a direct or transitive tool-layer dependency", () => {
	const root = repository();
	const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
	assert.equal(config.error, undefined);
	const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
	assert.deepEqual(parsed.errors, []);
	assert.deepEqual(dependencyViolations(root, sources(join(root, "src/history")), parsed.options, new Set(["typebox"])), []);
});

test("resolved history layers stay pure or storage-agnostic across transitive edges", () => {
	const root = repository();
	const path = (name: string) => resolve(root, "src/history", name + ".ts");
	const codecs = ["history", "pi", "claude", "codex", "codex-transcript", "prefilter"].map(path);
	const query = path("query"), corpus = path("corpus");
	const tool = resolve(root, "src/tools/history.ts");
	const permitted = new Map([
		...codecs.map((entry) => [entry, new Set(codecs)] as const),
		[query, new Set([path("history"), query])],
		[corpus, new Set([path("history"), query, corpus])],
		[tool, new Set([path("history"), query, corpus, path("cwd")])],
	]);
	const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
	const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
	assert.deepEqual(dependencyViolations(root, [...permitted.keys()], parsed.options, new Set(["typebox"]), (entry, target) => {
		if (target.startsWith(resolve(root, "src/history") + "/")) return permitted.get(entry)!.has(target);
		return !((entry === query || entry === corpus) && target.startsWith("node:"));
	}), []);
});

test("the resolved history boundary rejects direct and indirect tool edges even through a previously visited shared module", t => {
	const root = mkdtempSync(join(tmpdir(), "notesoup-history-boundary-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const put = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
	put("package.json", '{"type":"module"}');
	put("src/tools/result.ts", "export type Value = string; export const value = 1;");
	put("src/shared.ts", 'export type { Value } from "@tool-result";');
	const fixtureOptions = { ...options, baseUrl: root, paths: { "@tool-result": ["src/tools/result.ts"] } };
	for (const edge of [
		'import type { Value } from "../shared.js"; export type Query = Value;',
		'export type { Value } from "../shared.js";',
		'export const load = () => import("../shared.js");',
		'export type Query = import("../shared.js").Value;',
	]) {
		put("src/history/query.ts", edge);
		assert.deepEqual(dependencyViolations(root, ["src/shared.ts", "src/history/query.ts"], fixtureOptions, new Set()), [
			"src/history/query.ts -> src/shared.ts -> src/tools/result.ts",
		]);
	}
	put("src/history/query.ts", 'export { value } from "@tool-result";');
	assert.deepEqual(dependencyViolations(root, ["src/history/query.ts"], fixtureOptions, new Set()), ["src/history/query.ts -> src/tools/result.ts"]);
	put("src/shared.ts", 'export type Value = string;');
	put("src/history/query.ts", 'export type { Value } from "../shared.js";');
	assert.deepEqual(dependencyViolations(root, ["src/history/query.ts"], fixtureOptions, new Set()), []);

	// A domain policy sees resolved aliases and transitive built-ins, even if the shared entry was visited first.
	const query = resolve(realpathSync(root), "src/history/query.ts");
	const decoder = resolve(realpathSync(root), "src/history/pi.ts");
	const allowed = (entry: string, target: string) => entry !== query || (target !== decoder && target !== "node:fs");
	put("src/history/pi.ts", "export type Value = string;");
	const aliased = { ...fixtureOptions, paths: { "@storage": ["src/history/pi.ts"] } };
	put("src/shared.ts", 'export type { Value } from "@storage";');
	assert.deepEqual(dependencyViolations(root, ["src/shared.ts", "src/history/query.ts"], aliased, new Set(), allowed), [
		"src/history/query.ts -> src/shared.ts -> src/history/pi.ts",
	]);
	put("src/shared.ts", 'export type { Stats as Value } from "node:fs";');
	assert.deepEqual(dependencyViolations(root, ["src/shared.ts", "src/history/query.ts"], options, new Set(), allowed), [
		"src/history/query.ts -> src/shared.ts -> node:fs",
	]);
});

test("a clean production tarball install loads both public entries", async (t) => {
	const root = repository();
	const work = mkdtempSync(join(tmpdir(), "notesoup-install-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const pack = (directory: string) => {
		const name = execFileSync("npm", ["pack", "--pack-destination", work, "--ignore-scripts", "--silent"], { cwd: directory, encoding: "utf8" }).trim().split(/\r?\n/).at(-1);
		assert.ok(name, `npm pack produced a tarball in ${directory}`);
		return name;
	};
	const notesoupTarball = pack(root);
	// `npm test` builds `dist` before any test runs; skipping prepack avoids rebuilding it while other test files import it.
	const typeboxDirectory = join(root, "node_modules/typebox");
	const typeboxManifest = JSON.parse(readFileSync(join(typeboxDirectory, "package.json"), "utf8"));
	const typeboxTarball = readFileSync(join(work, pack(typeboxDirectory)));
	const integrity = `sha512-${createHash("sha512").update(typeboxTarball).digest("base64")}`;
	const shasum = createHash("sha1").update(typeboxTarball).digest("hex");
	// A loopback registry serves the pinned TypeBox tarball so the install needs no external network.
	let base = "";
	const server = createServer((request, response) => {
		if (request.url === "/typebox") {
			const version = { ...typeboxManifest, dist: { tarball: `${base}/typebox/-/typebox-${typeboxManifest.version}.tgz`, integrity, shasum } };
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ name: "typebox", "dist-tags": { latest: typeboxManifest.version }, versions: { [typeboxManifest.version]: version } }));
			return;
		}
		if (request.url === `/typebox/-/typebox-${typeboxManifest.version}.tgz`) {
			response.writeHead(200, { "content-type": "application/octet-stream" });
			response.end(typeboxTarball);
			return;
		}
		response.writeHead(404);
		response.end();
	});
	await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
	t.after(() => server.close());
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const consumer = join(work, "consumer");
	mkdirSync(consumer);
	writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "notesoup-consumer", version: "1.0.0", private: true }));
	const install = await run("npm", ["install", "--registry", base, "--no-audit", "--no-fund", "--ignore-scripts", join(work, notesoupTarball)], consumer);
	assert.equal(install.status, 0, `npm install failed:\n${install.stdout}\n${install.stderr}`);
	assert.ok(existsSync(join(consumer, "node_modules/typebox/package.json")), "TypeBox is installed as a production dependency");
	const imported = await run(process.execPath, ["--input-type=module", "--eval", 'const root = await import("notesoup"); const notes = await import("notesoup/notes"); if (!("notesRead" in root) || typeof notes.createNotesStore !== "function") throw new Error("public entries are incomplete");'], consumer);
	assert.equal(imported.status, 0, `importing the installed entries failed:\n${imported.stdout}\n${imported.stderr}`);
});

test("each plugin resolves only its own host, the core, and the public notes entry", () => {
	const root = repository();
	const plugins: Array<[string, Set<string>]> = [
		["pi", new Set(["typebox"])],
		["claude", new Set(["typebox"])],
		["dsh", new Set(["typebox"])],
		["codex", new Set(["typebox", "@modelcontextprotocol/sdk"])],
		["antigravity", new Set(["typebox", "@modelcontextprotocol/sdk"])],
		["mcp", new Set(["typebox", "@modelcontextprotocol/sdk"])],
	];
	for (const [plugin, allowed] of plugins) {
		const entries = sources(join(root, "plugins", plugin));
		if (plugin === "claude") entries.push(...sources(join(root, "plugins/claude/hooks")));
		assert.deepEqual(dependencyViolations(root, entries, options, allowed), [], plugin);
	}
});

test("dependency guard follows indirect types, re-exports, dynamic imports and import-type edges through resolved aliases", (t) => {
	const root = mkdtempSync(join(tmpdir(), "notesoup-dependencies-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const put = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
	put("package.json", '{"type":"module"}');
	put("plugins/pi/native.ts", "export type Native = string;");
	put("src/notes/bridge.ts", 'export type { Native } from "@native";');
	put("src/notes/identity.ts", 'import type { Native } from "./bridge.js"; export type Identity = Native;');
	put("src/dream/jail.ts", 'export const backend = () => import("../../plugins/pi/native.js");');
	put("src/boot/snapshot.ts", 'export type Snapshot = import("../../plugins/pi/native.js").Native;');
	put("src/history/decoder.ts", 'import type { SessionEntry } from "@earendil-works/pi-coding-agent"; export type Entry = SessionEntry;');
	put("src/history/query.ts", 'export type { Entry } from "./decoder.js";');
	const fixtureOptions = { ...options, baseUrl: root, paths: { "@native": ["plugins/pi/native.ts"] } };
	const violations = dependencyViolations(root, ["src/notes/identity.ts", "src/dream/jail.ts", "src/boot/snapshot.ts", "src/history/query.ts"], fixtureOptions, new Set());
	assert.deepEqual(violations, [
		"src/notes/identity.ts -> src/notes/bridge.ts -> plugins/pi/native.ts",
		"src/dream/jail.ts -> plugins/pi/native.ts",
		"src/boot/snapshot.ts -> plugins/pi/native.ts",
		"src/history/query.ts -> src/history/decoder.ts -> @earendil-works/pi-coding-agent",
	]);
	put("src/boot/snapshot.ts", 'export type Snapshot = import("../../plugins/dsh/native.js").Native;');
	put("plugins/dsh/native.ts", "export type Native = string;");
	put("src/history/query.ts", 'export type { Session } from "@deepseek-ai/dsh-session";');
	assert.deepEqual(dependencyViolations(root, ["src/boot/snapshot.ts", "src/history/query.ts"], fixtureOptions, new Set()), [
		"src/boot/snapshot.ts -> plugins/dsh/native.ts",
		"src/history/query.ts -> @deepseek-ai/dsh-session",
	]);
	put("src/notes/bridge.ts", 'export type { Value as Native } from "./safe.js";');
	put("src/notes/safe.ts", "export type Value = string;");
	assert.deepEqual(dependencyViolations(root, ["src/notes/identity.ts"], fixtureOptions, new Set()), [], "a host-neutral type/re-export chain is allowed");
});

test("plugin policies reject foreign hosts and notes internals, including reachable Claude hooks", (t) => {
	const root = mkdtempSync(join(tmpdir(), "notesoup-plugins-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const put = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
	put("package.json", '{"type":"module"}');
	put("src/notes/index.ts", 'export type { Note } from "./store.js";');
	put("src/notes/store.ts", "export type Note = string;");
	const hosts = ["pi", "claude", "dsh"];
	const sdks = ["@earendil-works/pi-coding-agent", "claude-code", "@deepseek-ai/cordis"];
	for (const host of hosts) put(`plugins/${host}/native.ts`, "export const value = 1;");
	for (const [index, host] of hosts.entries()) {
		const entry = `plugins/${host}/entry.ts`;
		const check = () => dependencyViolations(root, [entry], options, new Set());
		put(entry, `export type { Note } from "../../src/notes/index.js"; import type { Native } from "${sdks[index]}";`);
		assert.deepEqual(check(), [], `${host} may use its SDK and the notes entry`);
		put(entry, 'export type { Note } from "../../src/notes/store.js";');
		assert.deepEqual(check(), [`${entry} -> src/notes/store.ts`]);
		const other = (index + 1) % hosts.length;
		put(entry, `export { value } from "../${hosts[other]}/native.js";`);
		assert.deepEqual(check(), [`${entry} -> plugins/${hosts[other]}/native.ts`]);
		put(entry, `export type { Native } from "${sdks[other]}";`);
		assert.deepEqual(check(), [`${entry} -> ${sdks[other]}`]);
	}
	// The Claude hook module is reachable from the Claude plugin and must obey the same rules.
	put("plugins/claude/src/entry.ts", 'export { value } from "../hooks/register.js";');
	put("plugins/claude/hooks/register.ts", 'export { value } from "../../pi/native.js";');
	assert.deepEqual(dependencyViolations(root, ["plugins/claude/src/entry.ts"], options, new Set()), ["plugins/claude/src/entry.ts -> plugins/claude/hooks/register.ts -> plugins/pi/native.ts"]);
	put("plugins/claude/hooks/register.ts", 'export type { Note } from "../../../src/notes/index.js";');
	assert.deepEqual(dependencyViolations(root, ["plugins/claude/src/entry.ts"], options, new Set()), []);
	put("plugins/pi/entry.ts", 'export type { Note } from "@notes-internal";');
	assert.deepEqual(dependencyViolations(root, ["plugins/pi/entry.ts"], { ...options, baseUrl: root, paths: { "@notes-internal": ["src/notes/store.ts"] } }, new Set()), ["plugins/pi/entry.ts -> src/notes/store.ts"]);
});

test("runtime cycles are rejected but explicit and implicitly erased type edges are allowed", (t) => {
	const root = mkdtempSync(join(tmpdir(), "notesoup-cycles-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "src/boot"), { recursive: true });
	writeFileSync(join(root, "package.json"), '{"type":"module"}');
	writeFileSync(join(root, "src/boot/a.ts"), 'import { b } from "./b.js"; export const a = () => b; export type A = string;');
	const check = () => dependencyViolations(root, ["src/boot/a.ts"], options, new Set());
	writeFileSync(join(root, "src/boot/b.ts"), 'export { a as b } from "./a.js";');
	assert.deepEqual(check(), ["runtime cycle: src/boot/a.ts -> src/boot/b.ts -> src/boot/a.ts"]);
	writeFileSync(join(root, "src/boot/b.ts"), 'export type B = import("./a.js").A; export const b = 1;');
	assert.deepEqual(check(), []);
	writeFileSync(join(root, "src/boot/b.ts"), 'import { A } from "./a.js"; export type B = A; export const b = 1;');
	assert.deepEqual(check(), []);
});

test("AST guard sees every literal module edge, not import-like prose or comments", () => {
	const source = ts.createSourceFile("edges.ts", `
		// import("not-an-edge")
		const prose = 'import("also-not-an-edge")';
		import type { T } from "type-import";
		export type { T } from "type-reexport";
		export * from "reexport";
		type T = import("import-type").T;
		const load = () => import("dynamic-import");
		import legacy = require("import-equals");
		const other = require("require-call");
	`, ts.ScriptTarget.Latest, true);
	assert.deepEqual(moduleReferences(source), ["type-import", "type-reexport", "reexport", "import-type", "dynamic-import", "import-equals", "require-call"]);
});

test("the core entry is host-neutral and the Pi plugin entry owns the extension", () => {
	assert.deepEqual(Object.keys(core).sort(), [
		"DEFAULT_BOOT_TOOL_NAMES", "NoteError", "createNotesStore", "deriveThresholds", "effectiveNotePolicy", "historyList", "historyRead", "historySearch", "historySessions",
		"loadNotesSnapshot", "noteIdentity", "notesIdentityForCall", "notesList", "notesRead", "notesToolContext", "notesUpdate", "notesWrite", "projectHistory",
		"projectKey", "remainingBudget", "renderBootBlock", "renderProtocolBlock", "selectContinuation", "slugify",
		"unavailableNotesSnapshot", "warningPrompt", "WARNING_BODY",
	].sort(), "the core exports a curated host-neutral surface and no extension");
	assert.deepEqual(Object.keys(pi).sort(), ["createNotesoup", "default"], "the Pi plugin entry owns the extension");
	assert.equal(pi.default, notesoup);
	assert.equal(pi.createNotesoup, createNotesoup);
	assert.equal(typeof createNotesoup(), "function");
});

test("the configured extension source is the executable current entry", async () => {
	const root = repository();
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	assert.deepEqual(manifest.pi.extensions, ["./plugins/pi/index.ts"], "Pi loads the plugin entry from TypeScript source");
	const entrySource = resolve(root, manifest.pi.extensions[0]);
	assert.ok(existsSync(entrySource), "the manifest entry exists as TypeScript source (Pi loads it directly; plain Node cannot)");
	const built = await import(pathToFileURL(resolve(root, "dist/plugins/pi/index.js")).href);
	const tools: ToolDefinition[] = [];
	const commands: string[] = [];
	built.default({
		on() {},
		registerFlag() {},
		registerTool(tool: ToolDefinition) { tools.push(tool); },
		registerCommand(name: string) { commands.push(name); },
	} as unknown as ExtensionAPI);
	assert.deepEqual(tools.map((tool) => tool.name).sort(), ["dream_begin", "dream_end", "dream_forget", "empty_brain", "get_context_remaining", "history_list", "history_read", "history_search", "history_sessions", "notes_list", "notes_read", "notes_update", "notes_write"]);
	assert.deepEqual(tools.filter((tool) => tool.exposure === "deferred").map((tool) => tool.name).sort(), ["dream_begin", "dream_end", "dream_forget", "history_list", "history_read", "history_search", "history_sessions"], "dream and history tools stay hidden until searched");
	assert.deepEqual(commands.sort(), ["empty", "fresh-window", "notesoup"]);
});

test("NOTESOUP_DISABLED turns the Pi extension fully off", async () => {
	const built = await import(pathToFileURL(resolve(repository(), "dist/plugins/pi/index.js")).href);
	const run = () => {
		const tools: ToolDefinition[] = [];
		const commands: string[] = [];
		const events: string[] = [];
		built.default({
			on(event: string) { events.push(event); },
			registerFlag() {},
			registerTool(tool: ToolDefinition) { tools.push(tool); },
			registerCommand(name: string) { commands.push(name); },
		} as unknown as ExtensionAPI);
		return { tools, commands, events };
	};
	const previous = process.env.NOTESOUP_DISABLED;
	try {
		process.env.NOTESOUP_DISABLED = "1";
		assert.deepEqual(run(), { tools: [], commands: [], events: [] }, "a present flag registers nothing at all");
		process.env.NOTESOUP_DISABLED = "0";
		assert.ok(run().tools.length > 0, "an explicit no keeps the extension on");
	} finally {
		if (previous === undefined) delete process.env.NOTESOUP_DISABLED;
		else process.env.NOTESOUP_DISABLED = previous;
	}
});
