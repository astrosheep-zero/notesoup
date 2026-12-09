import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { messagesServer } from "./helpers/dsh-messages.js";

const exec = promisify(execFile);
const repository = fileURLToPath(new URL("../../", import.meta.url));
const system = (request: { system?: string | { text: string }[] }) => typeof request.system === "string" ? request.system : request.system?.map((block) => block.text).join("\n") ?? "";

test("dsh profile loads our rows and a second process restores the on-disk window", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "notesoup-dsh-cli-"));
	const mock = await messagesServer();
	t.after(async () => { await mock.close(); await rm(directory, { recursive: true, force: true }); });
	const home = join(directory, "home");
	const profile = join(home, "profiles", "notesoup-test");
	await mkdir(profile, { recursive: true });
	await writeFile(join(home, "cordis.patch.yml"), "[]\n");
	await writeFile(join(profile, "cordis.yml"), "[]\n");
	await writeFile(join(profile, "package.json"), JSON.stringify({ name: "notesoup-test", private: true, version: "0.0.0", dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"] } } }));
	const example = await readFile(join(repository, "docs/dsh.profile.patch.yml"), "utf8");
	const patch = example
		.replace("'notesoup/dsh/engine'", `'${pathToFileURL(join(repository, "dist/plugins/dsh/engine.js")).href}'`)
		.replace("'notesoup/dsh'", `'${pathToFileURL(join(repository, "dist/plugins/dsh/index.js")).href}'`);
	await writeFile(join(profile, "cordis.patch.yml"), patch + `\n- id: notesoup-engine\n  config:\n    notesHome: ${JSON.stringify(join(directory, "notes"))}\n- id: session-title-llm\n  disabled: true\n`);
	// A broken ambient proxy must not intercept the local Messages server.
	const env = { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:1", http_proxy: "http://127.0.0.1:1", DSH_HOME: home, DEEPSEEK_API_KEY: "mock-key", DEEPSEEK_BASE_URL: mock.url, DSH_TOOLS_MODE: "native" };
	const cli = resolve(repository, "node_modules/@deepseek-ai/dsh/lib/bin.js");
	mock.script.push({ tool: "empty_brain", input: {} }, { text: "after reset" });
	const first = await exec(process.execPath, [cli, "--profile", "notesoup-test", "old conversation"], { cwd: directory, env, signal: t.signal, killSignal: "SIGKILL" });
	assert.equal(mock.requests.length, 2, JSON.stringify(first));
	assert.equal(mock.requests[1]!.messages.length, 1);
	assert.equal(system(mock.requests[0]!), system(mock.requests[1]!), "system prompt carries fixed protocol only and stays cache-stable across resets");
	assert.notEqual(JSON.stringify(mock.requests[0]!.messages), JSON.stringify(mock.requests[1]!.messages));
	const sessionPaths = await readdir(join(home, "sessions"), { recursive: true });
	const sessionId = sessionPaths.map((entry) => entry.split("/").at(-1)!).find((entry) => entry.startsWith("session-"))!;
	assert.ok(sessionId, JSON.stringify(sessionPaths));
	mock.script.push({ text: "reloaded" });
	const second = await exec(process.execPath, [cli, "--profile", "notesoup-test", "--session-id", sessionId, "resume"], { cwd: directory, env, signal: t.signal, killSignal: "SIGKILL" });
	assert.equal(mock.requests.length, 3, JSON.stringify(second));
	assert.equal(system(mock.requests[2]!), system(mock.requests[1]!));
	assert.equal(JSON.stringify(mock.requests[2]!.messages).includes("old conversation"), false);
	assert.equal(JSON.stringify(mock.requests[2]!.messages).includes("<notesoup-boot>"), true);
});
