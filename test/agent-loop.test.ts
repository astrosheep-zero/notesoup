import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, getCurrentSystemMessage, getCurrentTools, getSystemMessageText, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentContext } from "@earendil-works/pi-agent-core";
import {
	createAgentSession,
	convertToLlm,
	createCodemodeExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionAPI,
	type ExtensionFactory,
	type ExtensionUIContext,
	type SessionBoundaryDraft,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import notesoup, { createNotesoup } from "../plugins/pi/extension.js";
import { BOOT_TYPE, CARRIED_INPUT_TYPE, CONTINUATION_TYPE, ENABLED_TYPE, MANUAL_WIPE_TYPE, MARKER_TYPE, RESET_LAST_WORD_TYPE, RESET_MARKER_TYPE, WARNING_TYPE } from "../plugins/pi/entries.js";
import { historyFromSession } from "../plugins/pi/history.js";
import { MARKER_INTERVAL } from "../plugins/pi/marker.js";
import { NOTESOUP_TOOL_NAMES, rootWindowId } from "../plugins/pi/window.js";
import { assertBootHistory } from "./helpers/extension.js";
import { DEFAULT_BOOT_TOOL_NAMES, MAPS_BLOCK, NAMELESS_AGENT, NOTES_PROTOCOL_OPEN_TAG, WINDOW_IDENTITY_OPEN_TAG, renderProtocolBlock } from "../src/boot/text.js";
import { createNotesStore } from "../src/notes/index.js";
import { agentSlug } from "../plugins/pi/notes/adapter.js";
import { registerBudget } from "../plugins/pi/budget.js";
import { estimateContextTokens } from "../plugins/pi/estimate.js";
import { BETWEEN_TURNS_CONTINUATIONS, FORCED_CONTINUATIONS, GUIDANCE_OPEN_TAG, NORMAL_CONTINUATIONS, warningPrompt } from "../src/budget/text.js";
import { commandWarningContent, PI_PRE_RESET_HINTS } from "../plugins/pi/text.js";
import { DREAM_NAMESPACE, HISTORY_NAMESPACE, NOTES_NAMESPACE } from "../plugins/pi/tool-result.js";

type StreamScript = (request: number, context: AgentContext) => AssistantMessage | Promise<AssistantMessage>;
type Hook = (pi: ExtensionAPI, getSession: () => AgentSession, requests: AgentContext[]) => void;

type Fixture = {
	dir: string;
	notesRoot: string;
	sessionManager: SessionManager;
	session: AgentSession;
	model: Awaited<ReturnType<ModelRuntime["getModels"]>>[number];
	requests: AgentContext[];
	streamContexts: AgentContext[];
	streamSignals: boolean[];
	events: Array<{ type: string; [key: string]: unknown }>;
	notices: string[];
	close: () => void;
};

async function openFixture(options: {
	compactionEnabled?: boolean;
	keepRecentTokens?: number;
	contextWindow?: number;
	notesRootFile?: boolean;
	systemPrompt?: string;
	tools?: string[];
	codemode?: boolean;
	cwd?: string;
	agentDir?: string;
	notesRoot?: string;
	writeSettings?: boolean;
	defaultCompactionEnabled?: boolean;
	defaultReserveTokens?: number;
	projectSettings?: Record<string, unknown>;
	settingsManager?: SettingsManager | ((model: Fixture["model"]) => SettingsManager);
	manageEnvironment?: boolean;
	projectTrusted?: boolean;
	sessionDir?: string;
	sessionManager?: SessionManager;
	skillPaths?: string[];
	mode?: "tui" | "rpc" | "json" | "print";
	seed?: (sessionManager: SessionManager) => void;
	script: StreamScript;
	extensionFactory?: ExtensionFactory;
	hook?: Hook;
}): Promise<Fixture> {
	const dir = options.cwd ?? mkdtempSync(join(tmpdir(), "notesoup-agent-loop-"));
	const ownsDir = options.cwd === undefined;
	const notesRoot = options.notesRoot ?? mkdtempSync(join(tmpdir(), "notesoup-agent-loop-notes-"));
	const ownsNotesRoot = options.notesRoot === undefined;
	const agentDir = options.agentDir ?? dir;
	const managesEnvironment = options.manageEnvironment ?? true;
	const previousDir = managesEnvironment ? process.env.PI_CODING_AGENT_DIR : undefined;
	const previousNotesRoot = managesEnvironment ? process.env.NOTESOUP_HOME : undefined;
	if (managesEnvironment) {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.NOTESOUP_HOME = notesRoot;
	}
	if (options.notesRootFile) {
		rmSync(notesRoot, { recursive: true, force: true });
		writeFileSync(notesRoot, "blocked notes root");
	}
	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models"),
		refreshOnCreate: false,
	});
	await runtime.setRuntimeApiKey("openai", "scripted-test-key");
	const base = runtime.getModels("openai")[0];
	assert.ok(base, "the installed SDK exposes a scripted model");
	const model = { ...base, contextWindow: options.contextWindow ?? 100_000, maxTokens: 4096 };
	runtime.stream = (() => { throw new Error("unexpected native model request"); }) as typeof runtime.stream;
	runtime.complete = (() => { throw new Error("unexpected native model request"); }) as typeof runtime.complete;
	runtime.streamSimple = (() => { throw new Error("unexpected native model request"); }) as typeof runtime.streamSimple;
	runtime.completeSimple = (() => { throw new Error("unexpected native model request"); }) as typeof runtime.completeSimple;
	if (options.writeSettings !== false) writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
		compaction: {
			enabled: options.defaultCompactionEnabled ?? options.compactionEnabled ?? true,
			reserveTokens: options.defaultReserveTokens ?? 32_768,
			keepRecentTokens: options.keepRecentTokens ?? 200,
		},
		retry: { enabled: false },
	}));
	if (options.projectSettings !== undefined) {
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify(options.projectSettings));
	}
	const settingsManager = typeof options.settingsManager === "function"
		? options.settingsManager(model)
		: options.settingsManager ?? SettingsManager.create(dir, agentDir, { projectTrusted: options.projectTrusted ?? true });
	const requests: AgentContext[] = [];
	const streamContexts: AgentContext[] = [];
	const streamSignals: boolean[] = [];
	const events: Array<{ type: string; [key: string]: unknown }> = [];
	const notices: string[] = [];
	let session!: AgentSession;
	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: options.skillPaths === undefined,
		additionalSkillPaths: options.skillPaths,
		noThemes: true,
		noPromptTemplates: true,
		systemPromptOverride: () => options.systemPrompt ?? "Use the tools as requested.",
		agentsFilesOverride: () => ({ agentsFiles: [] }),
		extensionFactories: [...(options.codemode ? [createCodemodeExtension({ models: false })] : []), options.extensionFactory ?? (options.settingsManager ? createNotesoup({ settingsManager }) : notesoup), (pi) => {
		options.hook?.(pi, () => session, requests);
	}],
	});
	await loader.reload();
	const sessionManager = options.sessionManager ?? (options.sessionDir ? SessionManager.create(dir, options.sessionDir) : SessionManager.inMemory(dir));
	options.seed?.(sessionManager);
	const created = await createAgentSession({
		cwd: dir,
		agentDir,
		modelRuntime: runtime,
		model,
		settingsManager,
		sessionManager,
		resourceLoader: loader,
		tools: options.tools ?? ["empty_brain", "notes_write", "get_context_remaining"],
	});
	session = created.session;
	session.subscribe((event) => events.push(event as unknown as { type: string; [key: string]: unknown }));
	session.agent.streamFunction = async (_model, context, streamOptions) => {
		const aborted = streamOptions?.signal?.aborted === true;
		streamContexts.push(context);
		streamSignals.push(aborted);
		if (aborted) {
			const message: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content: [],
				stopReason: "aborted",
				errorMessage: "scripted request aborted",
				timestamp: Date.now(),
				usage: usage(0, 0),
			};
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "error", reason: "aborted", error: message });
			stream.end();
			return stream;
		}
		requests.push(context);
		const request = requests.length;
		const message = await options.script(request, context);
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: (message.stopReason === "error" || message.stopReason === "aborted" ? "stop" : message.stopReason) as "stop" | "toolUse" | "length" | "deferred", message });
		stream.end();
		return stream;
	};
	await session.bindExtensions({
		mode: options.mode,
		uiContext: {
			notify(message: string) {
				notices.push(message);
			},
		} as ExtensionUIContext,
	});
	return {
		dir,
		notesRoot,
		sessionManager,
		session,
		model,
		requests,
		streamContexts,
		streamSignals,
		events,
		notices,
		close: () => {
			session.dispose();
			if (managesEnvironment) {
				if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = previousDir;
				if (previousNotesRoot === undefined) delete process.env.NOTESOUP_HOME;
				else process.env.NOTESOUP_HOME = previousNotesRoot;
			}
			if (ownsDir) rmSync(dir, { recursive: true, force: true });
			if (ownsNotesRoot) rmSync(notesRoot, { recursive: true, force: true });
		},
	};
}

function usage(input: number, output = 1) {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistant(fixture: Fixture, content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop", extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		api: fixture.model.api,
		provider: fixture.model.provider,
		model: fixture.model.id,
		content,
		stopReason,
		timestamp: Date.now(),
		usage: usage(100),
		...extra,
	};
}

function text(message: AgentContext | undefined): string {
	return JSON.stringify(message?.messages ?? []);
}

/** `text()` serializes to JSON, so match the reset prose in its escaped form. */
const CONTINUATION_JSON_LINES = [...NORMAL_CONTINUATIONS, ...FORCED_CONTINUATIONS, ...BETWEEN_TURNS_CONTINUATIONS].map((line) => JSON.stringify(line).slice(1, -1));

/** How many distinct reset paragraphs a serialized request carries; one fresh window carries one. */
function continuationLinesIn(body: string): string[] {
	return CONTINUATION_JSON_LINES.filter((line) => body.includes(line));
}
const WARNING_JSON = JSON.stringify(warningPrompt()).slice(1, -1);
const COMMAND_WARNING_JSON = JSON.stringify(commandWarningContent()).slice(1, -1);

function assertUserContent(context: AgentContext | undefined, content: unknown): void {
	assert.ok(context?.messages.some((message) => message.role === "user" && JSON.stringify(message.content) === JSON.stringify(content)), "carried input reaches the provider verbatim as user content");
}

function resetMarkers(fixture: Fixture) {
	return fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE);
}

function contextRemainingResults(fixture: Fixture): Array<number | null> {
	const results: Array<number | null> = [];
	for (const entry of fixture.sessionManager.getBranch()) {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "get_context_remaining") continue;
		const content = (entry.message.content as Array<{ type?: string; text?: string }>).find((part) => part.type === "text")?.text;
		if (content === undefined) continue;
		const value = JSON.parse(content) as { remaining_tokens?: unknown };
		if (typeof value.remaining_tokens === "number" || value.remaining_tokens === null) results.push(value.remaining_tokens);
	}
	return results;
}

function assertFreshRequest(fixture: Fixture, requestIndex: number, oldSentinel: string): void {
	const body = text(fixture.requests[requestIndex]);
	assert.equal(body.includes(oldSentinel), false, "the new provider request excludes the old window transcript");
	assert.ok(body.includes(WINDOW_IDENTITY_OPEN_TAG), "the new provider request includes the fresh context-window boot");
	assert.deepEqual(continuationLinesIn(body).length, 1, "the fresh window carries exactly one reset paragraph");
}

test("real AgentSession: markers land before steered and idle user input as well as every interval during tool loops", async () => {
	let starts = 0;
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: false,
		hook: (pi, getSession) => {
			pi.on("before_agent_start", () => { starts++; });
			pi.on("tool_call", async () => { await getSession().steer("MARKER_MID_RUN_USER"); });
		},
		script: (request) => {
			if (request === 1) return assistant(fixture, [{ type: "toolCall", id: "marker-tool", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(10_000) });
			if (request === 2) return assistant(fixture, [{ type: "text", text: "steered input handled" }], "stop", { usage: usage(12_000) });
			return assistant(fixture, [{ type: "text", text: "idle follow-up handled" }], "stop", { usage: usage(14_000) });
		},
	});
	try {
		await fixture.session.prompt("MARKER_INITIAL_USER");
		await fixture.session.waitForIdle();
		assert.equal(starts, 1);
		assert.equal(fixture.requests.length, 2, "the marker does not create another model request");
		const hasMarkerMessage = (req: AgentContext | undefined) =>
			req?.messages.some((message) => message.role !== "system" && JSON.stringify(message).includes("<notesoup:marker seq=")) ?? false;
		assert.equal(hasMarkerMessage(fixture.requests[0]), false, "no redundant marker right after fresh boot");
		assert.equal(hasMarkerMessage(fixture.requests[1]), true, "steered user input is preceded by a marker");
		assert.equal(text(fixture.requests[1]).split("MARKER_MID_RUN_USER").length - 1, 1);

		await fixture.session.prompt("MARKER_IDLE_USER");
		await fixture.session.waitForIdle();
		assert.equal(starts, 2);
		const branch = fixture.sessionManager.getBranch();
		const markers = branch.filter((entry) => entry.type === "custom_message" && entry.customType === MARKER_TYPE);
		assert.equal(markers.length, 2, "both steered and idle user messages receive a marker");
		const steeredMarkerIndex = branch.indexOf(markers[0]!);
		const steeredUserIndex = branch.findIndex((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("MARKER_MID_RUN_USER"));
		assert.ok(steeredMarkerIndex > 0 && steeredMarkerIndex < steeredUserIndex, "steered marker sits directly before the steered user message");
		assert.ok(branch.slice(0, steeredMarkerIndex).some((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "marker-tool"));

		const idleMarkerIndex = branch.indexOf(markers[1]!);
		const idleUserIndex = branch.findIndex((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("MARKER_IDLE_USER"));
		assert.equal(idleMarkerIndex + 1, idleUserIndex, "idle marker sits directly before the idle user message");

		const projection = historyFromSession({ sessionManager: fixture.sessionManager });
		const addressed = projection.windows.flatMap((window) => window.items).filter((item) => item.text.includes("<notesoup:marker"));
		assert.equal(addressed.length, 2);
		for (let i = 0; i < 2; i++) {
			const marker = markers[i]!;
			assert.deepEqual(marker.type === "custom_message" ? marker.details : undefined, { seq: addressed[i]!.seq });
			assert.match(addressed[i]!.text, new RegExp(`^<notesoup:marker seq="${addressed[i]!.seq}" brain_capacity="\\d+/67232" />$`));
		}
	} finally {
		fixture.close();
	}

	// Autonomous tool loop without user speech still stamps once MARKER_INTERVAL active-branch seqs elapse.
	let loop!: Fixture;
	const toolTurns = Math.ceil(MARKER_INTERVAL / 3);
	loop = await openFixture({
		compactionEnabled: false,
		script: (request) => request <= toolTurns
			? assistant(loop, [{ type: "toolCall", id: `loop-${request}`, name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(10_000 + request * 500) })
			: assistant(loop, [{ type: "text", text: "loop done" }], "stop", { usage: usage(20_000) }),
	});
	try {
		await loop.session.prompt("START_AUTONOMOUS_LOOP");
		await loop.session.waitForIdle();
		const loopMarkers = loop.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === MARKER_TYPE);
		assert.equal(loopMarkers.length, 1, "one periodic marker lands during a long tool loop");
		assert.equal(loop.requests.at(-1)?.messages.some((message) => message.role !== "system" && JSON.stringify(message).includes("<notesoup:marker seq=")), true, "the periodic marker reaches the next tool-loop request");
	} finally {
		loop.close();
	}

	// A follow-up queued during a multi-step tool loop waits until the loop stops, so it stamps once right before delivery — never on earlier tool turns.
	let followUp!: Fixture;
	let queuedFollowUp = false;
	followUp = await openFixture({
		compactionEnabled: false,
		hook: (pi, getSession) => {
			pi.on("tool_call", async () => {
				if (queuedFollowUp) return;
				queuedFollowUp = true;
				await getSession().followUp("MARKER_QUEUED_FOLLOWUP");
			});
		},
		script: (request) => {
			if (request === 1) return assistant(followUp, [{ type: "toolCall", id: "fu-1", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(10_000) });
			if (request === 2) return assistant(followUp, [{ type: "toolCall", id: "fu-2", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(12_000) });
			if (request === 3) return assistant(followUp, [{ type: "text", text: "tools done" }], "stop", { usage: usage(14_000) });
			return assistant(followUp, [{ type: "text", text: "follow-up handled" }], "stop", { usage: usage(16_000) });
		},
	});
	try {
		await followUp.session.prompt("START_WITH_FOLLOWUP");
		await followUp.session.waitForIdle();
		const fuBranch = followUp.sessionManager.getBranch();
		const fuMarkers = fuBranch.filter((entry) => entry.type === "custom_message" && entry.customType === MARKER_TYPE);
		assert.equal(fuMarkers.length, 1, "queued follow-up stamps once when delivered, not on every tool turn");
		const fuMarkerIndex = fuBranch.indexOf(fuMarkers[0]!);
		const fuUserIndex = fuBranch.findIndex((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("MARKER_QUEUED_FOLLOWUP"));
		assert.equal(fuMarkerIndex + 1, fuUserIndex, "the follow-up marker sits directly before the delivered follow-up");
	} finally {
		followUp.close();
	}
});

test("real AgentSession: protocol and tool directory stay in system while window snapshots remain user data across reset", async (t) => {
	let fixture!: Fixture;
	let directory: string | undefined;
	const notesRoot = mkdtempSync(join(tmpdir(), "notesoup-system-split-"));
	t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
	const notes = createNotesStore({ home: notesRoot, sessionId: "seed", projectKey: "seed", agent: "anonymous", model: "default" });
	await notes.write("@human/CHEATSHEET.md", "HUMAN_PIN_BEFORE_RESET");
	const activeTools = ["empty_brain", "get_context_remaining", "notes_write"];
	const namespaces = [NOTES_NAMESPACE, HISTORY_NAMESPACE, DREAM_NAMESPACE];
	fixture = await openFixture({
		notesRoot,
		compactionEnabled: false,
		tools: activeTools,
		hook: (pi) => pi.on("before_agent_start", (event) => {
			event.systemPromptOptions.sections.host_context = "Host-owned context";
		}),
		script: (request, context) => {
			const system = getCurrentSystemMessage(context.messages);
			const section = system?.sections?.notesoup_tools;
			assert.equal(system?.sections?.notesoup_protocol, `<notesoup_protocol>\n${renderProtocolBlock({ ...DEFAULT_BOOT_TOOL_NAMES, preResetHints: PI_PRE_RESET_HINTS }, agentSlug())}\n\n${MAPS_BLOCK}\n</notesoup_protocol>`, "only existing fixed teaching enters the named system section");
			assert.equal(getSystemMessageText(system!).includes("HUMAN_PIN_"), false, "even @human pins never become system instructions");
			const boots = context.messages.filter((message) => message.role === "user" && JSON.stringify(message.content).includes(WINDOW_IDENTITY_OPEN_TAG));
			assert.equal(boots.length, 1, "one user boot reaches the provider");
			const boot = JSON.stringify(boots[0]);
			assert.ok(boot.includes(request === 3 ? "HUMAN_PIN_AFTER_RESET" : "HUMAN_PIN_BEFORE_RESET"), "the notes snapshot changes only at reset");
			assert.equal(boot.includes(NOTES_PROTOCOL_OPEN_TAG), false);
			assert.equal(boot.includes("<notesoup:maps>"), false);
			assert.equal(context.messages.filter((message) => message.role === "system" && message.sections?.notesoup_protocol !== undefined).length, 1, "unchanged teaching adds no duplicate delta");
			if (request === 1) {
				// Place the reserve between the same request with and without the teaching section.
				const withoutProtocol = context.messages.map((message) => message.role === "system" ? { ...message, sections: { ...message.sections, notesoup_protocol: null } } : message);
				const withTokens = estimateContextTokens(convertToLlm(context.messages)).tokens;
				const withoutTokens = estimateContextTokens(convertToLlm(withoutProtocol)).tokens;
				assert.ok(withTokens > withoutTokens);
				const probe = registerBudget({ on() {}, registerTool() {} } as unknown as ExtensionAPI, () => true, SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: fixture.model.contextWindow - Math.floor((withTokens + withoutTokens) / 2) } }));
				const ctx = { model: fixture.model, getContextUsage: () => undefined } as unknown as Parameters<typeof probe.hardReserveDue>[0];
				assert.equal(probe.hardReserveDue(ctx, context.messages), true, "pre-send accounting includes the real system protocol");
				assert.equal(probe.hardReserveDue(ctx, withoutProtocol), false);
			}
			assert.equal(typeof section, "string", "the directory reaches the model as a named system section");
			for (const { name, description } of namespaces) assert.ok(section!.includes(`${name}: ${description}`));
			assert.ok(system?.sections?.preamble?.includes("Use the tools as requested."), "the host prompt is preserved");
			assert.ok(system?.sections?.host_context?.includes("Host-owned context"), "other sections are preserved");
			assert.deepEqual(system?.toolsAdded?.map((tool) => tool.name).sort(), activeTools, "discovery does not activate tools");
			if (directory === undefined) directory = section!;
			else assert.equal(section, directory, "the directory is unchanged across requests and reset");
			assert.equal(context.messages.filter((message) => message.role === "system" && message.sections?.notesoup_tools !== undefined).length, 1, "unchanged content adds no section delta");
			return request === 2
				? assistant(fixture, [{ type: "toolCall", id: "directory-reset", name: "empty_brain", arguments: {} }], "toolUse")
				: assistant(fixture, [{ type: "text", text: "directory available" }]);
		},
	});
	try {
		await fixture.session.prompt("Read the directory.");
		await fixture.session.waitForIdle();
		await notes.write("@human/CHEATSHEET.md", "HUMAN_PIN_AFTER_RESET");
		await fixture.session.prompt("DIRECTORY_RESET_SENTINEL");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 3, "two prompts and one reset continuation");
		assert.equal(resetMarkers(fixture).length, 1);
		assertFreshRequest(fixture, 2, "DIRECTORY_RESET_SENTINEL");
	} finally {
		fixture.close();
	}
});

test("real AgentSession: identity changes update system teaching and the next boot; reload reuses that snapshot", async () => {
	const previousAgent = process.env.NOTESOUP_AGENT;
	delete process.env.NOTESOUP_AGENT;
	let fixture!: Fixture;
	try {
		fixture = await openFixture({
			compactionEnabled: false,
			script: (request, context) => {
				const protocol = getCurrentSystemMessage(context.messages)?.sections?.notesoup_protocol;
				assert.ok(protocol?.includes(renderProtocolBlock({ ...DEFAULT_BOOT_TOOL_NAMES, preResetHints: PI_PRE_RESET_HINTS }, request === 1 ? NAMELESS_AGENT : "boot-tester")), "the protocol follows the live named/nameless identity");
				if (request >= 3) {
					const boot = context.messages.find((message) => message.role === "user" && JSON.stringify(message.content).includes(WINDOW_IDENTITY_OPEN_TAG));
					assert.ok(JSON.stringify(boot).includes("Agent name: boot-tester (brain: boot-split-model)"));
				}
				return request === 2
					? assistant(fixture, [{ type: "toolCall", id: "identity-reset", name: "empty_brain", arguments: {} }], "toolUse")
					: assistant(fixture, [{ type: "text", text: "identity checked" }]);
			},
		});
		await fixture.session.prompt("Anonymous startup.");
		process.env.NOTESOUP_AGENT = "boot-tester";
		fixture.model = { ...fixture.model, id: "boot-split-model" };
		await fixture.session.setModel(fixture.model, { persist: false });
		await fixture.session.prompt("Reset with the changed identity.");
		await fixture.session.waitForIdle();
		const boots = fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE);
		assert.equal(boots.length, 2);
		await fixture.session.reload();
		await fixture.session.prompt("Resume after reload.");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 4);
		assert.deepEqual(fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE), boots, "reload never replaces or duplicates a per-window notes snapshot");
	} finally {
		fixture?.close();
		if (previousAgent === undefined) delete process.env.NOTESOUP_AGENT;
		else process.env.NOTESOUP_AGENT = previousAgent;
	}
});

test("real Pi codemode receives strings except structured notes_read, including refusals", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		codemode: true,
		compactionEnabled: false,
		tools: ["codemode", "notes_write", "notes_read", "notes_list", "history_list", "history_read", "history_search"],
		script: (request) => {
			if (request === 1) return assistant(fixture, [{ type: "toolCall", id: "structured-smoke", name: "codemode", arguments: { code: `
const written = await tools.notes_write({ address: "smoke.md", content: "A😀界Z" });
const listed = await tools.notes_list({});
const read = await tools.notes_read({ address: "smoke.md", offset_chars: 1, max_chars: 2 });
const refused = await tools.notes_read({ address: "missing.md" });
if (typeof written !== "string" || !written.includes("smoke.md") || typeof listed !== "string" || !listed.includes("smoke.md")) throw new Error("wrong text outcomes");
if (read.text !== "😀界" || read.next_offset_chars !== 3) throw new Error("wrong window");
if (refused.code !== "not_found") throw new Error("missing typed refusal");
let plainRefusal;
try { await tools.notes_write({ address: "../invalid", content: "no" }); }
catch (error) { plainRefusal = String(error); }
if (!plainRefusal || !plainRefusal.includes("invalid_address")) throw new Error("missing text refusal");
text({ marker: "TYPED_SMOKE", body: read.text, error: refused.code });
` } }], "toolUse");
			if (request === 2) return assistant(fixture, [{ type: "toolCall", id: "structured-history-smoke", name: "codemode", arguments: { code: `
const page = await tools.history_list({ roles: ["tool"] });
if (typeof page !== "string") throw new Error("history list must be text");
const parent = /seq (\\d+) \\| tool(?: \\| [^|\\n]+)?\\ntool codemode/.exec(page);
if (!parent) throw new Error("missing codemode parent");
const read = await tools.history_read({ seq: Number(parent[1]) });
if (typeof read !== "string" || !read.includes("tool codemode")) throw new Error("missing tool summary");
if (!read.includes("nested calls 5 recorded, complete") || !read.includes("notes_read [error]")) throw new Error("missing nested refusal evidence");
text({ marker: "HISTORY_SMOKE" });
` } }], "toolUse");
			return assistant(fixture, [{ type: "text", text: "structured smoke complete" }]);
		},
	});
	try {
		await fixture.session.prompt("Exercise notes and history through real codemode.");
		const results = fixture.sessionManager.getBranch().flatMap(entry => entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []);
		assert.equal(results.length, 2, "nested calls are not separate transcript events");
		assert.ok(results.every(result => !result.isError), JSON.stringify(results));
		const output = results.map(result => result.content.filter(part => part.type === "text").map(part => part.text).join("\n")).join("\n");
		assert.match(output, /TYPED_SMOKE/);
		assert.match(output, /HISTORY_SMOKE/);
		assert.equal(results[0]!.nestedCalls?.calls.length, 5);
		assert.equal(results[0]!.nestedCalls?.complete, true);
	} finally {
		fixture.close();
	}
});

test("real AgentSession: no budget warning while automatic reset is disabled", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: false,
		script: (request) => assistant(fixture, [{ type: "text", text: `response ${request}` }], "stop", { usage: usage(62_000) }),
	});
	try {
		for (const prompt of ["Establish usage below the warning line.", "Cross the warning line."]) {
			await fixture.session.prompt(prompt);
			await fixture.session.waitForIdle();
		}
		const warnings = fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE);
		assert.equal(warnings.length, 0, "nothing will be cleared, so nothing is announced");
	} finally {
		fixture.close();
	}
});

test("real AgentSession: budget warning reaches its crossing request and later requests keep one copy in place", async () => {
	let fixture!: Fixture;
	const contexts: string[][] = [];
	fixture = await openFixture({
		script: (request, context) => {
			contexts.push((context?.messages ?? []).map((message) => JSON.stringify(message).includes(GUIDANCE_OPEN_TAG) ? WARNING_TYPE : message.role));
			// 60k of 100k leaves 40k: below the warning line (53,248), above the reserve (32,768).
			return assistant(fixture, [{ type: "text", text: `response ${request}` }], "stop", { usage: usage(60_000) });
		},
	});
	try {
		await fixture.session.prompt("Establish usage below the warning line.");
		await fixture.session.waitForIdle();
		await fixture.session.prompt("Cross the warning line.");
		await fixture.session.waitForIdle();
		await fixture.session.prompt("Continue in the same window.");
		await fixture.session.waitForIdle();
		const crossing = contexts[1]!;
		assert.equal(crossing.filter((type) => type === WARNING_TYPE).length, 1, "the crossing request carries the warning");
		assert.equal(crossing.at(-1), WARNING_TYPE, "the warning follows the crossing user message");
		const later = contexts[2]!;
		assert.equal(later.filter((type) => type === WARNING_TYPE).length, 1, "later requests carry exactly one copy");
		assert.deepEqual(later.slice(0, crossing.length), crossing, "the durable copy sits where the crossing request had it");
		assert.equal(later[crossing.length], "assistant", "the anchor reply directly follows the warning");
	} finally {
		fixture.close();
	}
});

test("real AgentSession: a budget warning notifies before the response, even if aborted, without repeating on retry", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: true,
		script: (request, context) => {
			if (request === 1) return assistant(fixture, [{ type: "toolCall", id: "abort-budget-probe-1", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(40_000) });
			if (request === 2) return assistant(fixture, [{ type: "toolCall", id: "abort-budget-probe-2", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(60_000) });
			assert.ok(text(context).includes(WARNING_JSON), "the warning reaches the model on both attempts");
			assert.equal(fixture.notices.length, 1, "the UI is notified before the model responds, once across retries");
			return assistant(fixture, [{ type: "text", text: `response ${request}` }], request === 3 ? "aborted" : "stop", { usage: usage(60_000) });
		},
	});
	try {
		const warnings = () => fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE);
		await fixture.session.prompt("Establish usage and reach the final runway.");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 3, "budget probes reach one final-warning attempt");
		assert.equal(warnings().length, 0, "the aborted attempt leaves no durable warning");
		assert.equal(fixture.notices.length, 1, "the aborted request already notified at injection");
		await fixture.session.prompt("Retry successfully.");
		await fixture.session.waitForIdle();
		assert.equal(warnings().length, 1, "the successful retry commits one hidden warning");
		assert.equal(resetMarkers(fixture).length, 0, "committing the warning does not authorize a reset at normal stop");
		assert.equal(fixture.requests.length, 4, "the retry settles without a fresh-window continuation");
		assert.equal(fixture.notices.length, 1, "committing the retry does not repeat the notification");
	} finally {
		fixture.close();
	}
});

test("real AgentSession: final warning survives its reset boundary and notifies once", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: true,
		script: (request, context) => {
			if (request === 1) return assistant(fixture, [{ type: "toolCall", id: "final-budget-probe-1", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(40_000) });
			if (request === 2) return assistant(fixture, [{ type: "toolCall", id: "final-budget-probe-2", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(60_000) });
			if (request === 3) {
				assert.ok(text(context).includes(WARNING_JSON), "the final warning reaches the model");
				assert.equal(fixture.notices.length, 1, "warning notifies before the wipe tool runs");
				return assistant(fixture, [{ type: "toolCall", id: "final-budget-wipe", name: "empty_brain", arguments: {} }], "toolUse", { usage: usage(60_000) });
			}
			return assistant(fixture, [{ type: "text", text: "fresh window ready" }]);
		},
	});
	try {
		assert.equal(fixture.notices.length, 0, "boot is silent");
		await fixture.session.prompt("FINAL_WARNING_RESET_SENTINEL");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 4, "two budget probes, close-out tool, and fresh-window request run");
		assertFreshRequest(fixture, 3, "FINAL_WARNING_RESET_SENTINEL");
		assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE).length, 1);
		assert.equal(resetMarkers(fixture).length, 1, "the reset commits in the same boundary as the final warning");
		assert.equal(fixture.notices.length, 1, "the old-window committed warning reaches the UI after reset");
		await fixture.session.prompt("Continue after reset.");
		await fixture.session.waitForIdle();
		assert.equal(fixture.notices.length, 1, "later turns cannot repeat the consumed final warning");
	} finally {
		fixture.close();
	}
});

test("real AgentSession: explicit tiny-session wipe ignores keepRecentTokens and preserves raw history", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: false,
		keepRecentTokens: 1_000_000,
		script: (request, context) => request === 1
			? assistant(fixture, [{ type: "toolCall", id: "wipe-1", name: "empty_brain", arguments: { last_word: "shoe" } }], "toolUse")
			: assistant(fixture, [{ type: "text", text: "resumed in a new window" }]),
	});
	try {
		assert.equal(fixture.requests.length, 0, "startup boot does not trigger a model request");
		assert.equal(fixture.notices.length, 0, "startup boot is silent");
		await fixture.session.prompt("OLD_CONTEXT_SENTINEL: retain this only in durable history.");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2, "the tool starts exactly one continuation");
		assert.ok(text(fixture.requests[0]).includes("OLD_CONTEXT_SENTINEL"));
		assertFreshRequest(fixture, 1, "OLD_CONTEXT_SENTINEL");
		assert.equal(resetMarkers(fixture).length, 1, "explicit wipe does not depend on Pi's compaction keep window");
		const marker = resetMarkers(fixture)[0]!;
		assert.equal(marker.type, "custom");
		assert.deepEqual(Object.keys(marker.data as object), ["windowId", "origin"]);
		assert.equal((marker.data as { origin?: string }).origin, "normal", "the model's own wipe opens the normal handoff");
		const windowId = (marker.data as { windowId: string }).windowId;
		const boot = fixture.sessionManager.getBranch().find((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE && entry.details && typeof entry.details === "object" && (entry.details as { windowId?: unknown }).windowId === windowId);
		assert.ok(boot && boot.type === "custom_message", "the reset boot is persisted after the marker");
		assert.equal((boot.details as { windowId: string }).windowId, windowId);
		const checkpoint = fixture.sessionManager.getBranch().find((entry) => entry.type === "compaction");
		assert.ok(checkpoint && checkpoint.type === "compaction", "explicit wipe commits a native checkpoint without a summary model call");
		assert.equal(checkpoint.summary, "");
		assert.equal(checkpoint.firstKeptEntryId, checkpoint.id, "the checkpoint retains none of the preceding context");
		assert.ok(JSON.stringify(fixture.sessionManager.getBranch()).includes("OLD_CONTEXT_SENTINEL"), "raw history remains readable");
	} finally {
		fixture.close();
	}
});

test("real AgentSession: terminate wipes and stops, including a mixed tool batch, without closing the session", async () => {
	for (const mixedBatch of [false, true]) {
		let fixture!: Fixture;
		fixture = await openFixture({
			compactionEnabled: false,
			script: (request) => request === 1
				? assistant(fixture, [
					{ type: "toolCall", id: "wipe-stop", name: "empty_brain", arguments: { terminate: true, last_word: "saved for later" } },
					...(mixedBatch ? [{ type: "toolCall" as const, id: "remaining", name: "get_context_remaining", arguments: {} }] : []),
				], "toolUse")
				: assistant(fixture, [{ type: "text", text: "answering new input" }]),
		});
		try {
			await fixture.session.prompt("TERMINATE_OLD_CONTEXT");
			await fixture.session.waitForIdle();
			assert.equal(fixture.requests.length, 1, "no automatic provider request after wiping");
			assert.equal(resetMarkers(fixture).length, 1);
			assert.ok(fixture.sessionManager.getBranch().some((entry) => entry.type === "custom_message" && entry.customType === RESET_LAST_WORD_TYPE));
			await fixture.session.prompt("A new task");
			await fixture.session.waitForIdle();
			assert.equal(fixture.requests.length, 2, "new user input still runs");
			assertFreshRequest(fixture, 1, "TERMINATE_OLD_CONTEXT");
			assert.ok(text(fixture.requests[1]).includes("saved for later"));
		} finally {
			fixture.close();
		}
	}
});

test("real AgentSession: a model-requested reset does not carry its original text-and-image prompt", async () => {
	let fixture!: Fixture;
	const input = "IMAGE_RESET_UNANSWERED: describe this image";
	const image = { type: "image" as const, data: "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAn0lEQVRoge2SQQkAQRDD6qSOT20ErIh7hIFCBKSh4etpohuwAdUrsgv1LtEN2IDqFdmFepfoBmxA9YrsQr1LdAM2oHpFdqHeJboBG1C9IrtQ7xLdgA2oXpFdqHeJbsAGVK/ILtS7RDdgA6pXZBfqXaIbsAHVK7IL9S7RDdiA6hXZhXqX6AZsQPWK7EK9S3QDNqB6RXah3iW6ARtQveIfHlqMEYdT3J7gAAAAAElFTkSuQmCC", mimeType: "image/png" };
	fixture = await openFixture({
		compactionEnabled: false,
		script: (request, context) => {
			if (request === 1) return assistant(fixture, [{ type: "toolCall", id: "wipe-image-input", name: "empty_brain", arguments: {} }], "toolUse");
			assert.equal(request, 2);
			assert.equal(JSON.stringify(context.messages).includes(input) || JSON.stringify(context.messages).includes(image.data), false, "the model-requested reset does not replay the input it already received");
			return assistant(fixture, [{ type: "text", text: "image prompt answered" }]);
		},
	});
	try {
		await fixture.session.prompt(input, { images: [image] });
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2);
		const carried = fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE);
		assert.equal(carried.length, 0, "a model-requested reset owns its handoff through notes and last_word");
	} finally {
		fixture.close();
	}
});

test("real AgentSession: manual command spans its tool batch and stops at settlement", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: false,
		script: (request, context) => {
			if (request === 1) return assistant(fixture, [{ type: "text", text: "before manual reset" }]);
			if (request === 2) {
				assert.ok(text(context).includes(COMMAND_WARNING_JSON), "idle /empty sends the manual close-out notice");
				return assistant(fixture, [{ type: "toolCall", id: "manual-note", name: "notes_write", arguments: { address: "manual-a.md", content: "MANUAL_NOTE_ALPHA" } }], "toolUse");
			}
			assert.equal(request, 3, "the close-out turn finishes in the old window");
			assert.ok(text(context).includes("MANUAL_CLOSEOUT_OLD_SENTINEL"), "no reset commits before settlement");
			return assistant(fixture, [{ type: "text", text: "close-out complete" }]);
		},
	});
	try {
		await fixture.session.prompt("MANUAL_CLOSEOUT_OLD_SENTINEL");
		await fixture.session.waitForIdle();
		await fixture.session.prompt("/empty");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 3, "the run stops at settlement instead of continuing in the fresh window");
		assert.equal(resetMarkers(fixture).length, 1);
		assert.equal(fixture.sessionManager.getBranch().some((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE), false, "a bare command with no later human input carries nothing");
		const branch = fixture.sessionManager.getBranch();
		const warningIndex = branch.findIndex((entry) => entry.type === "custom_message" && entry.customType === MANUAL_WIPE_TYPE);
		const checkpointIndex = branch.findIndex((entry) => entry.type === "compaction");
		const markerIndex = branch.findIndex((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE);
		assert.ok(warningIndex >= 0 && warningIndex < checkpointIndex, "the idle warning is durable before the checkpoint");
		const warning = branch[warningIndex];
		assert.ok(warning?.type === "custom_message");
		assert.equal(warning.content, commandWarningContent());
		assert.equal(branch[markerIndex - 1]?.id, branch[checkpointIndex]?.id);
		assert.ok(branch.slice(0, checkpointIndex).some((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "notes_write"), "note write finishes before the checkpoint");
		const marker = resetMarkers(fixture)[0]!;
		assert.equal(marker.type, "custom");
		const windowId = (marker.data as { windowId: string }).windowId;
		const boot = branch.find((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE && (entry.details as { windowId?: string } | undefined)?.windowId === windowId);
		assert.ok(boot && boot.type === "custom_message");
		assert.ok(typeof boot.content === "string" && boot.content.includes("manual-a.md"), "fresh boot indexes the completed note");
		assert.equal(boot.display, false);
		assert.equal(JSON.stringify(fixture.sessionManager.buildSessionProjection().messages).includes("MANUAL_CLOSEOUT_OLD_SENTINEL"), false);
		assert.ok(JSON.stringify(branch).includes("MANUAL_CLOSEOUT_OLD_SENTINEL"), "raw history remains intact");
	} finally {
		fixture.close();
	}
});

test("real AgentSession: /empty text is close-out context and stops after reset", async () => {
	let fixture!: Fixture;
	const prompt = 'AFTER_CLEAR_PROMPT_SENTINEL /cm "literal text"  \nsecond line';
	fixture = await openFixture({
		compactionEnabled: false,
		script: (request, context) => {
			if (request === 1) return assistant(fixture, [{ type: "text", text: "initial work" }]);
			if (request === 2) {
				assert.ok(text(context).includes(JSON.stringify(`/empty ${prompt}`).slice(1, -1)));
				return assistant(fixture, [{ type: "toolCall", id: "prompt-wipe", name: "empty_brain", arguments: { last_word: "saved" } }], "toolUse");
			}
			throw new Error("command argument must not start fresh-window work");
		},
	});
	try {
		await fixture.session.prompt("PROMPT_RESET_OLD_SENTINEL");
		await fixture.session.prompt(`/empty ${prompt}`);
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2);
		assert.equal(resetMarkers(fixture).length, 1);
		const branch = fixture.sessionManager.getBranch();
		assert.equal(branch.some((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE), false);
		assert.equal(JSON.stringify(fixture.sessionManager.buildSessionProjection().messages).includes("AFTER_CLEAR_PROMPT_SENTINEL"), false);
	} finally { fixture.close(); }
});

test("real AgentSession: whitespace-only /fresh-window clears and stops", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: false,
		script: (request) => {
			assert.equal(request, 1, "bare alias never starts a fresh-window request");
			return assistant(fixture, [{ type: "text", text: "notes complete" }]);
		},
	});
	try {
		await fixture.session.prompt("/fresh-window   ");
		await fixture.session.waitForIdle();
		assert.equal(resetMarkers(fixture).length, 1);
		assert.equal(fixture.sessionManager.getBranch().some((entry) => entry.type === "custom_message" && entry.customType === "notesoup/reset-prompt"), false);
	} finally { fixture.close(); }
});

test("real AgentSession: streaming clear prompt keeps the first request", async () => {
	let fixture!: Fixture;
	let started!: () => void;
	let release!: () => void;
	const ready = new Promise<void>((resolve) => { started = resolve; });
	const gate = new Promise<void>((resolve) => { release = resolve; });
	fixture = await openFixture({
		compactionEnabled: false,
		script: async (request, context) => {
			if (request === 1) { started(); await gate; }
			if (request === 1) assert.equal(text(context).includes("FIRST_RESET_PROMPT"), false, "the prompt belongs to the close-out, not the turn already running");
			// The close-out embeds the human's command line verbatim, so the closing turn sees
			// the command context. Only the accepted command appears.
			if (request === 2) {
				assert.ok(text(context).includes(JSON.stringify("/fresh-window FIRST_RESET_PROMPT").slice(1, -1)), "the close-out carries the original command line as plain text");
				assert.equal(text(context).includes("IGNORED_RESET_PROMPT"), false, "the refused repeat never enters the close-out");
			}
			assert.ok(request <= 2);
			return assistant(fixture, [{ type: "text", text: "done" }]);
		},
	});
	try {
		const running = fixture.session.prompt("streaming old work");
		await ready;
		await fixture.session.prompt("/fresh-window FIRST_RESET_PROMPT", { streamingBehavior: "steer" });
		await fixture.session.prompt("/empty IGNORED_RESET_PROMPT", { streamingBehavior: "steer" });
		release();
		await running;
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2);
		assert.equal(fixture.sessionManager.getBranch().some((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE), false);
		assert.equal(resetMarkers(fixture).length, 1);
	} finally { release(); fixture.close(); }
});

test("real AgentSession: mid-turn hard-reserve reset continues without replaying its original text or image, including pre-send oversized input", async () => {
	let fixture!: Fixture;
	const input = "HARD_RESERVE_IMAGE_INPUT";
	const oversized = `PRE_SEND_OVERSIZED_${"x".repeat(100_000)}`;
	const image = { type: "image" as const, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", mimeType: "image/png" };
	fixture = await openFixture({
		defaultReserveTokens: 80_000,
		script: (request, context) => {
			if (request === 1) return assistant(fixture, [{ type: "toolCall", id: "hr-tool", name: "notes_list", arguments: {} }], "toolUse", { usage: usage(80_000) });
			if (request === 2) {
				assertFreshRequest(fixture, 1, input);
				assert.equal(context.messages.some((message) => message.role === "user" && Array.isArray(message.content) && message.content.some((block) => block.type === "image")), false);
				return assistant(fixture, [{ type: "text", text: "continued from notes" }]);
			}
			assert.equal(request, 3, "pre-send oversized input never reaches the provider before resetting");
			assertFreshRequest(fixture, 2, "PRE_SEND_OVERSIZED_");
			return assistant(fixture, [{ type: "text", text: "continued after pre-send reset" }]);
		},
	});
	try {
		await fixture.session.prompt(input, { images: [image] });
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2);
		assert.equal(resetMarkers(fixture).length, 1);
		await fixture.session.prompt(oversized);
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 3);
		assert.equal(resetMarkers(fixture).length, 2);
		const branch = fixture.sessionManager.getBranch();
		assert.equal(branch.filter((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE).length, 0);
		const original = branch.find((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes(input));
		assert.ok(original?.type === "message" && original.message.role === "user", "the original input remains in raw history");
		assert.ok(Array.isArray(original.message.content) && original.message.content.some((block) => block.type === "image"), "the original image remains in raw history");
		const oversizedEntry = branch.find((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("PRE_SEND_OVERSIZED_"));
		assert.ok(oversizedEntry?.type === "message" && oversizedEntry.message.role === "user", "the pre-send oversized input remains in raw history");
	} finally { fixture.close(); }
});

test("real AgentSession: TUI clean final answer stays visible, rolls over cleanly on next input (including near-reserve pushes and /skill expansion), and preserves oversized pastes in history", async () => {
	let fixture!: Fixture;
	const skillDir = mkdtempSync(join(tmpdir(), "notesoup-turnover-skill-"));
	mkdirSync(join(skillDir, "expand-check"), { recursive: true });
	writeFileSync(join(skillDir, "expand-check", "SKILL.md"), "---\nname: expand-check\ndescription: verifies skill expansion across turnover\n---\nSKILL_BODY_EXPANDED_TOKEN\n");
	const image = { type: "image" as const, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", mimeType: "image/png" };
	const boundaryPush = `BOUNDARY_PUSH_${"a".repeat(4_000)}`;
	const oversized = `DEFERRED_OVERSIZED_${"x".repeat(100_000)}`;
	fixture = await openFixture({
		mode: "tui",
		skillPaths: [skillDir],
		defaultReserveTokens: 75_000,
		script: (request, context) => {
			if (request === 1) return assistant(fixture, [{ type: "text", text: "VISIBLE_FINAL_ANSWER" }], "stop", { usage: usage(75_000) });
			if (request === 2) {
				assertFreshRequest(fixture, 1, "VISIBLE_FINAL_ANSWER");
				assert.ok(text(context).includes("NEXT_HUMAN_FOLLOWUP"), "next human prompt reaches the fresh window directly");
				assert.ok(context.messages.some((message) => message.role === "user" && Array.isArray(message.content) && message.content.some((block) => block.type === "image")), "attached image crosses cleanly");
				// Just 500 tokens above reserve (remaining = 75_500 > 75_000), so the next ~1k-token message pushes over reserve.
				return assistant(fixture, [{ type: "text", text: "NEAR_RESERVE_ANSWER" }], "stop", { usage: usage(24_500) });
			}
			if (request === 3) {
				assertFreshRequest(fixture, 2, "NEAR_RESERVE_ANSWER");
				assert.ok(text(context).includes("BOUNDARY_PUSH_"), "normal message pushing past reserve rolls over cleanly into the fresh window instead of burying itself in history");
				return assistant(fixture, [{ type: "text", text: "BEFORE_SKILL_ANSWER" }], "stop", { usage: usage(75_000) });
			}
			if (request === 4) {
				assertFreshRequest(fixture, 3, "BEFORE_SKILL_ANSWER");
				assert.ok(text(context).includes("SKILL_BODY_EXPANDED_TOKEN"), "/skill commands expand cleanly after TUI between-turns turnover");
				return assistant(fixture, [{ type: "text", text: "AFTER_SKILL_ANSWER" }], "stop", { usage: usage(75_000) });
			}
			assert.equal(request, 5, "oversized prompt falls back to pre-send history reset without extra provider call");
			assertFreshRequest(fixture, 4, "DEFERRED_OVERSIZED_");
			return assistant(fixture, [{ type: "text", text: "handled oversized from history" }]);
		},
	});
	try {
		await fixture.session.prompt("FIRST_QUESTION");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 1, "no ghost continuation after a clean final answer");
		assert.equal(resetMarkers(fixture).length, 0, "final answer stays visible in TUI instead of wiping immediately");
		assert.ok(JSON.stringify(fixture.sessionManager.buildSessionProjection().messages).includes("VISIBLE_FINAL_ANSWER"));

		await fixture.session.prompt("NEXT_HUMAN_FOLLOWUP", { images: [image] });
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2, "turnover costs zero extra provider requests");
		assert.equal(resetMarkers(fixture).length, 1);
		const firstMarker = resetMarkers(fixture)[0] as { data: { origin?: string; betweenTurns?: boolean } };
		assert.equal(firstMarker.data.origin, "forced");
		assert.equal(firstMarker.data.betweenTurns, true);
		const continuations = fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE);
		assert.ok(BETWEEN_TURNS_CONTINUATIONS.includes(String((continuations[0] as { content: unknown }).content)), "between-turns turnover uses the honest between-turns pool");
		assert.equal(fixture.notices.some((n) => n.includes("overflow") || n.includes("Brain almost full")), false, "clean between-turns rollover does not flash an overflow or warning toast");
		const userCopies = fixture.sessionManager.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("NEXT_HUMAN_FOLLOWUP"));
		assert.equal(userCopies.length, 1, "withheld user message is recorded once as a real user entry in the fresh window");

		// Near-reserve boundary push (~1k tokens when remaining is reserve + 500) rotates cleanly instead of tripping pre-send overflow.
		await fixture.session.prompt(boundaryPush);
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 3);
		assert.equal(resetMarkers(fixture).length, 2);
		assert.equal((resetMarkers(fixture)[1] as { data: { betweenTurns?: boolean } }).data.betweenTurns, true);
		assert.equal(fixture.notices.some((n) => n.includes("overflow")), false);

		// /skill command right after a full window preserves template/skill expansion.
		await fixture.session.prompt("/skill:expand-check");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 4);
		assert.equal(resetMarkers(fixture).length, 3);
		assert.equal(fixture.notices.some((n) => n.includes("overflow")), false);

		// Oversized prompt falls back to pre-send history reset.
		await fixture.session.prompt(oversized);
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 5);
		assert.equal(resetMarkers(fixture).length, 4);
		const oversizedEntry = fixture.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("DEFERRED_OVERSIZED_"));
		assert.ok(oversizedEntry, "oversized follow-up is preserved in raw history rather than carried verbatim into the fresh window");
	} finally {
		fixture.close();
		rmSync(skillDir, { recursive: true, force: true });
	}
});

test("real AgentSession: RPC clean final answer rotates quietly at turn_end without breaking prompt disposition or splitting agent_settled", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		mode: "rpc",
		defaultReserveTokens: 80_000,
		script: (request, context) => {
			if (request === 1) return assistant(fixture, [{ type: "text", text: "RPC_FIRST_ANSWER" }], "stop", { usage: usage(80_000) });
			assert.equal(request, 2);
			assertFreshRequest(fixture, 1, "RPC_FIRST_ANSWER");
			assert.ok(text(context).includes("RPC_SECOND_QUESTION"));
			return assistant(fixture, [{ type: "text", text: "RPC_SECOND_ANSWER" }]);
		},
	});
	try {
		await fixture.session.prompt("RPC_FIRST_QUESTION", { source: "rpc" });
		assert.equal(fixture.requests.length, 1, "no ghost continuation after clean final answer in RPC");
		assert.equal(resetMarkers(fixture).length, 1, "non-TUI mode rotates quietly right at turn_end");
		const marker = resetMarkers(fixture)[0] as { data: { origin?: string; betweenTurns?: boolean } };
		assert.equal(marker.data.origin, "forced");
		assert.equal(marker.data.betweenTurns, true);
		const continuations = fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE);
		assert.ok(BETWEEN_TURNS_CONTINUATIONS.includes(String((continuations[0] as { content: unknown }).content)));
		assert.equal(fixture.notices.some((n) => n.includes("overflow")), false, "quiet between-turns rotation does not flash overflow");

		const settledBefore = fixture.events.filter((e) => e.type === "agent_settled").length;
		let disposition: string | undefined;
		await fixture.session.prompt("RPC_SECOND_QUESTION", {
			source: "rpc",
			preflightResult: (value) => { disposition = value; },
		});
		assert.equal(disposition, "started", "next RPC prompt starts directly without input interception");
		assert.equal(fixture.requests.length, 2, "await session.prompt resolves only after the assistant replies");
		assert.equal(fixture.events.filter((e) => e.type === "agent_settled").length - settledBefore, 1, "exactly one agent_settled for the second RPC turn");
	} finally { fixture.close(); }
});

test("real AgentSession: manual hard-reserve reset stops clean and mixed-tool turns without fresh provider work", async () => {
	for (const mixed of [false, true]) {
		let fixture!: Fixture;
		let newUserAllowed = false;
		fixture = await openFixture({
			script: (request) => {
				if (newUserAllowed) return assistant(fixture, [{ type: "text", text: "new user turn handled" }]);
				if (request === 1) return assistant(fixture, [{ type: "text", text: "before wipe" }]);
				assert.equal(request, 2, "no provider work follows the manual safety reset");
				return assistant(fixture, mixed ? [
					{ type: "toolCall", id: "pressure-note", name: "notes_write", arguments: { address: "pressure.md", content: "PRESERVED_PRESSURE_NOTE" } },
					{ type: "toolCall", id: "pressure-wipe", name: "empty_brain", arguments: {} },
				] : [{ type: "text", text: "close-out complete" }], mixed ? "toolUse" : "stop", { usage: usage(80_000) });
			},
		});
		try {
			await fixture.session.prompt("HARD_RESERVE_OLD_SENTINEL");
			await fixture.session.prompt("/empty");
			await fixture.session.waitForIdle();
			assert.equal(fixture.requests.length, 2);
			assert.equal(resetMarkers(fixture).length, 1, "the safety wipe is not repeated at settlement");
			assert.equal(JSON.stringify(fixture.sessionManager.buildSessionProjection().messages).includes("HARD_RESERVE_OLD_SENTINEL"), false);
			if (mixed) {
				assert.ok(existsSync(join(fixture.notesRoot, "pi", "session", fixture.sessionManager.getSessionId(), "pressure.md")), "the whole tool batch completes before the cut");
				assert.equal(fixture.streamSignals.at(-1), true, "Pi's unavoidable tool follow-up is cancelled before provider work");
			}
			// The stop latch belongs only to this run, not to future user input.
			newUserAllowed = true;
			await fixture.session.prompt("NEW_USER_AFTER_MANUAL_STOP");
			await fixture.session.waitForIdle();
			assert.equal(fixture.requests.length, 3);
			assert.equal(fixture.streamSignals.at(-1), false);
			assert.equal(resetMarkers(fixture).length, 1);
			assert.ok(JSON.stringify(fixture.sessionManager.getBranch()).includes("new user turn handled"));
		} finally {
			fixture.close();
		}
	}
});

test("real AgentSession: overflowing /empty close-out forces a reset and stops", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		script: (request) => {
			if (request === 1) return assistant(fixture, [{ type: "text", text: "before overflow" }]);
			assert.equal(request, 2, "command text must not trigger a retry");
			return assistant(fixture, [], "error", { errorMessage: "Prompt too long: context exceeds maximum context length" });
		},
	});
	try {
		await fixture.session.prompt("MANUAL_OVERFLOW_OLD_SENTINEL");
		await fixture.session.prompt("/empty OVERSIZED_MANUAL_PROMPT");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2);
		assert.equal(resetMarkers(fixture).length, 1);
		assert.equal(fixture.sessionManager.getBranch().some((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE), false);
		assert.equal((resetMarkers(fixture)[0] as { data: { origin: string } }).data.origin, "forced");
	} finally { fixture.close(); }
});

test("real AgentSession: streaming /empty steers a close-out and stops at settlement", async () => {
	let fixture!: Fixture;
	let announceStarted!: () => void;
	let releaseResponse!: () => void;
	const started = new Promise<void>((resolve) => { announceStarted = resolve; });
	const gate = new Promise<void>((resolve) => { releaseResponse = resolve; });
	fixture = await openFixture({
		compactionEnabled: false,
		script: async (request, context) => {
			if (request === 1) {
				announceStarted();
				await gate;
				return assistant(fixture, [{ type: "text", text: "current response finished" }]);
			}
			assert.equal(request, 2, "the steered warning gets exactly one close-out turn before the run stops");
			assert.ok(text(context).includes(COMMAND_WARNING_JSON), "the busy warning is delivered to the running agent");
			return assistant(fixture, [{ type: "text", text: "close-out complete" }]);
		},
	});
	try {
		const running = fixture.session.prompt("STREAMING_WIPE_OLD_SENTINEL");
		await started;
		await fixture.session.prompt("/empty", { streamingBehavior: "steer" });
		await fixture.session.prompt("/empty", { streamingBehavior: "followUp" });
		assert.equal(resetMarkers(fixture).length, 0, "the ongoing turn is not interrupted");
		releaseResponse();
		await running;
		await fixture.session.waitForIdle();
		assert.equal(resetMarkers(fixture).length, 1);
		assert.equal(fixture.requests.length, 2, "the warning closes out and the run stops — no continuation in the fresh window");
		assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === MANUAL_WIPE_TYPE).length, 1, "the busy warning is persisted once");
		assert.equal(JSON.stringify(fixture.sessionManager.buildSessionProjection().messages).includes("STREAMING_WIPE_OLD_SENTINEL"), false);
	} finally {
		releaseResponse();
		fixture.close();
	}
});

test("real AgentSession: repeated manual commands share one pending window", async () => {
	let fixture!: Fixture;
	let announceStarted!: () => void;
	let releaseResponse!: () => void;
	const started = new Promise<void>((resolve) => { announceStarted = resolve; });
	const gate = new Promise<void>((resolve) => { releaseResponse = resolve; });
	fixture = await openFixture({
		compactionEnabled: false,
		script: async (request) => {
			if (request === 1) {
				announceStarted();
				await gate;
			}
			return assistant(fixture, [{ type: "text", text: "close-out complete" }]);
		},
	});
	try {
		const first = fixture.session.prompt("/empty");
		await started;
		const second = fixture.session.prompt("/empty");
		releaseResponse();
		await Promise.all([first, second]);
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 1, "duplicate command waits do not schedule another model request");
		assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === MANUAL_WIPE_TYPE).length, 1, "the same pending-window warning is deduplicated");
		assert.equal(resetMarkers(fixture).length, 1, "normal stop commits exactly one reset");
		assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 1);
	} finally {
		releaseResponse();
		fixture.close();
	}
});

test("real AgentSession: user abort, synthetic aborted response, and generic error never fall back", async () => {
	for (const mode of ["ctx-abort", "synthetic-abort", "generic-error"] as const) {
		let fixture!: Fixture;
		let didAbort = false;
		fixture = await openFixture({
			compactionEnabled: false,
			hook: mode === "ctx-abort" ? (pi) => pi.on("context", (_event, ctx) => {
				if (!didAbort) {
					didAbort = true;
					ctx.abort();
				}
			}) : undefined,
			script: (request) => {
				if (request === 1 && mode === "synthetic-abort") return assistant(fixture, [{ type: "text", text: "synthetic aborted" }], "aborted");
				if (request === 1 && mode === "generic-error") return assistant(fixture, [{ type: "text", text: "request failed" }], "error", { errorMessage: "synthetic generic provider failure" });
				return assistant(fixture, [{ type: "text", text: "later user turn" }]);
			},
		});
		try {
			await fixture.session.prompt("/fresh-window SHOULD_NOT_RUN_AFTER_FAILURE");
			await fixture.session.waitForIdle();
			assert.equal(resetMarkers(fixture).length, 0, `${mode} does not force a reset`);
			assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 0);
			if (mode === "ctx-abort") assert.equal(fixture.streamSignals.at(-1), true, "this case aborts the real Pi operation signal");
			else assert.equal(fixture.streamSignals.at(-1), false, "synthetic abort/error is not a user abort signal");
			await fixture.session.prompt("AFTER_UNSUCCESSFUL_CLOSEOUT");
			await fixture.session.waitForIdle();
			assert.equal(resetMarkers(fixture).length, 0, "no pending close-out leaks into a later prompt");
			// The close-out is armed when the command is typed, so its text is durable before the
			// outcome is known. A cancelled close-out keeps the command line, but must never
			// publish it as the next window's prompt.
			const branch = fixture.sessionManager.getBranch();
			const wipe = branch.find((entry) => entry.type === "custom_message" && entry.customType === MANUAL_WIPE_TYPE);
			assert.ok(wipe && JSON.stringify(wipe).includes("SHOULD_NOT_RUN_AFTER_FAILURE"), `${mode} keeps the human's command line in the close-out it armed`);
			assert.equal(JSON.stringify(branch).includes("notesoup/reset-prompt"), false, `${mode} never publishes a prompt for a window that opened`);
		} finally {
			fixture.close();
		}
	}
});

test("real AgentSession: input during prompted /empty is carried with images and answered after reset", async () => {
	let fixture!: Fixture;
	let closeoutStarted!: () => void;
	let releaseCloseout!: () => void;
	const closeoutReady = new Promise<void>((resolve) => { closeoutStarted = resolve; });
	const closeoutGate = new Promise<void>((resolve) => { releaseCloseout = resolve; });
	const input = "DEFERRED_HUMAN_INPUT\n  verbatim";
	const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
	fixture = await openFixture({
		script: async (request, context) => {
			if (request === 1) {
				closeoutStarted(); await closeoutGate;
				assert.ok(text(context).includes(JSON.stringify(commandWarningContent("/empty CLOSE_OUT_CONTEXT")).slice(1, -1)));
				assert.equal(text(context).includes(input), false, "the separate input is not sent to the closing model");
				assert.equal(text(context).includes("next_window_prompt"), false, "no hidden steer reaches the provider");
				return assistant(fixture, [{ type: "text", text: "close-out ready for reset" }], "stop", { usage: usage(80_000) });
			}
			assert.equal(request, 2, "the intercepted input resumes in the fresh window");
			assertUserContent(context, [{ type: "text", text: input }, image]);
			assert.equal(text(context).includes("CLOSE_OUT_CONTEXT"), false, "the fresh window excludes old-window close-out text");
			assert.equal(text(context).includes("next_window_prompt"), false, "the fresh provider request contains no hidden steer");
			return assistant(fixture, [{ type: "text", text: "deferred input answered" }]);
		},
	});
	try {
		const closing = fixture.session.prompt("/empty CLOSE_OUT_CONTEXT");
		await closeoutReady;
		await fixture.session.prompt(input, { images: [image], streamingBehavior: "followUp" });
		releaseCloseout();
		await closing;
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2);
		const branch = fixture.sessionManager.getBranch();
		assert.equal(branch.some((entry) => entry.type === "custom_message" && JSON.stringify(entry).includes("next-window-prompt")), false, "the branch contains no next-window steer");
		assert.equal(resetMarkers(fixture).length, 1, "one reset marker commits at settlement");
		const carried = branch.filter((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE);
		assert.equal(carried.length, 1);
		assert.deepEqual(carried[0]?.type === "custom_message" ? carried[0].content : undefined, [{ type: "text", text: input }, image]);
	} finally { releaseCloseout(); fixture.close(); }
});

test("real AgentSession: abort after handled input preserves originals without forcing a continuation", async () => {
	let fixture!: Fixture;
	let started!: () => void;
	let release!: () => void;
	const ready = new Promise<void>((resolve) => { started = resolve; });
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
	const original = [{ type: "text" as const, text: "ABORTED_HANDLED_INPUT" }, image];
	fixture = await openFixture({
		compactionEnabled: false,
		script: async (request, context) => {
			if (request === 1) {
				started(); await gate;
				return assistant(fixture, [], "aborted");
			}
			assert.equal(request, 2);
			assertUserContent(context, original);
			return assistant(fixture, [{ type: "text", text: "resumed after abort" }]);
		},
	});
	try {
		const closing = fixture.session.prompt("/empty");
		await ready;
		await fixture.session.prompt("ABORTED_HANDLED_INPUT", { images: [image], streamingBehavior: "steer" });
		const aborted = fixture.session.abort();
		release();
		await Promise.all([closing, aborted]);
		assert.equal(fixture.requests.length, 1, "an explicit abort must stay stopped");
		const originals = fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE);
		assert.equal(originals.length, 1, "handled input is durable even though close-out was cancelled");
		assert.deepEqual(originals[0]!.type === "custom_message" ? originals[0]!.content : undefined, original);
		await fixture.session.prompt("Resume after cancellation.");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2);
		assert.equal(resetMarkers(fixture).length, 0);
	} finally { release(); fixture.close(); }
});

test("real AgentSession: a close-out error answers handled input without resetting", async () => {
	let fixture!: Fixture;
	let started!: () => void;
	let release!: () => void;
	const ready = new Promise<void>((resolve) => { started = resolve; });
	const gate = new Promise<void>((resolve) => { release = resolve; });
	fixture = await openFixture({
		compactionEnabled: false,
		script: async (request, context) => {
			if (request === 1) {
				started(); await gate;
				return assistant(fixture, [], "error", { errorMessage: "ordinary close-out failure" });
			}
			assert.equal(request, 2);
			assertUserContent(context, [{ type: "text", text: "ERROR_HANDLED_INPUT" }]);
			assert.equal(text(context).includes("next_window_prompt"), false, "no hidden steer reaches the provider");
			return assistant(fixture, [{ type: "text", text: "handled input answered without reset" }]);
		},
	});
	try {
		const closing = fixture.session.prompt("/empty");
		await ready;
		await fixture.session.prompt("ERROR_HANDLED_INPUT", { streamingBehavior: "steer" });
		release();
		await closing;
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2);
		assertUserContent(fixture.requests[1], [{ type: "text", text: "ERROR_HANDLED_INPUT" }]);
		const originals = fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE);
		assert.equal(originals.length, 1, "the failed close-out restores one visible copy");
		assert.deepEqual(originals[0]?.type === "custom_message" ? originals[0].content : undefined, "ERROR_HANDLED_INPUT");
		assert.equal(resetMarkers(fixture).length, 0, "ordinary errors do not force a reset");
	} finally { release(); fixture.close(); }
});

test("real AgentSession: a reset survives all notes-home read failures with an incomplete boot", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: false,
		notesRootFile: true,
		script: (request) => request === 1
			? assistant(fixture, [{ type: "toolCall", id: "wipe-notes-failure", name: "empty_brain", arguments: {} }], "toolUse")
			: assistant(fixture, [{ type: "text", text: "resumed despite notes failure" }]),
	});
	try {
		await fixture.session.prompt("NOTES_FAILURE_RESET_SENTINEL");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2, "the failed notes index does not cancel the continuation");
		assertFreshRequest(fixture, 1, "NOTES_FAILURE_RESET_SENTINEL");
		assert.equal(resetMarkers(fixture).length, 1, "one reset marker is committed");
		const marker = resetMarkers(fixture)[0]!;
		assert.equal(marker.type, "custom");
		const windowId = (marker.data as { windowId: string }).windowId;
		const boot = fixture.sessionManager.getBranch().find((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE && entry.details && typeof entry.details === "object" && (entry.details as { windowId?: unknown }).windowId === windowId);
		assert.ok(boot && boot.type === "custom_message");
		const bootText = typeof boot.content === "string" ? boot.content : JSON.stringify(boot.content);
		assert.equal(bootText.includes("@human — the human"), true);
		assert.equal(bootText.match(/This drawer wouldn't open/g)?.length, 5, "each failed section gets one recovery line");
		assert.equal(bootText.includes(NOTES_PROTOCOL_OPEN_TAG), false);
		assert.ok(getSystemMessageText(getCurrentSystemMessage(fixture.requests[1]!.messages)!).includes(NOTES_PROTOCOL_OPEN_TAG), "a failed notes read cannot remove fixed system teaching");
	} finally {
		fixture.close();
	}
});

test("real AgentSession: reset projection drops legacy message shapes but keeps raw history and equal/backwards new timestamps", async () => {
	let fixture!: Fixture;
	const legacyTimestamp = Date.now();
	const legacyTexts = [
		"OLD_BASH_EXECUTION",
		"OLD_TOOL_RESULT",
		"OLD_COMPACTION_SUMMARY_WRAPPER",
		"OLD_BRANCH_SUMMARY",
	];
	fixture = await openFixture({
		compactionEnabled: false,
		seed: (sessionManager) => {
			type AppendableMessage = Parameters<SessionManager["appendMessage"]>[0];
			sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "OLD_USER_BEFORE_LEGACY_ENTRIES" }], timestamp: legacyTimestamp } as unknown as AppendableMessage);
			sessionManager.appendMessage({ role: "bashExecution", command: legacyTexts[0], output: legacyTexts[0], exitCode: 0, cancelled: false, truncated: false, timestamp: legacyTimestamp } as unknown as AppendableMessage);
			sessionManager.appendMessage({ role: "toolResult", content: [{ type: "text", text: legacyTexts[1] }], toolCallId: "legacy-tool", toolName: "bash", isError: false, timestamp: legacyTimestamp } as unknown as AppendableMessage);
			const compactionParent = sessionManager.getLeafId();
			sessionManager.appendCompaction(legacyTexts[2], compactionParent, 123, { legacy: true }, true);
			sessionManager.branchWithSummary(sessionManager.getLeafId(), legacyTexts[3], { legacy: true }, true);
		},
		script: (request, context) => {
			if (request === 1) return assistant(fixture, [{ type: "toolCall", id: "wipe-legacy", name: "empty_brain", arguments: {} }], "toolUse");
			if (request === 2) {
				const body = text(context);
				for (const legacy of legacyTexts) assert.equal(body.includes(legacy), false, `${legacy} is cut from the reset projection`);
				return assistant(fixture, [{ type: "toolCall", id: "new-timestamp", name: "notes_write", arguments: { address: "equal-timestamp.md", content: "NEW_EQUAL_BACKWARDS_MESSAGE" } }], "toolUse", { timestamp: legacyTimestamp - 1 });
			}
			const body = text(context);
			for (const legacy of legacyTexts) assert.equal(body.includes(legacy), false, `${legacy} stays absent after another fresh-window turn`);
			assert.ok(body.includes("NEW_EQUAL_BACKWARDS_MESSAGE"), "a new message with an equal/backwards timestamp survives the projection");
			const newAssistant = context.messages.find((message) => message.role === "assistant" && JSON.stringify(message).includes("NEW_EQUAL_BACKWARDS_MESSAGE"));
			assert.equal(newAssistant?.timestamp, legacyTimestamp - 1, "projection preserves the new message timestamp");
			return assistant(fixture, [{ type: "text", text: "legacy projection clean" }]);
		},
	});
	try {
		await fixture.session.prompt("NEW_WINDOW_PROJECTION_SENTINEL");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 3, "the fresh window accepts one additional new-window tool turn");
		assert.equal(resetMarkers(fixture).length, 1);
		const raw = JSON.stringify(fixture.sessionManager.getBranch());
		for (const legacy of legacyTexts) assert.ok(raw.includes(legacy), `${legacy} remains in durable raw history`);
	} finally {
		fixture.close();
	}
});

test("real AgentSession: successive resets and a mixed tool batch cut only after every tool result", async () => {
	for (const scenario of ["successive", "mixed"] as const) {
		let fixture!: Fixture;
		fixture = await openFixture({
			compactionEnabled: false,
			script: (request) => {
				if (scenario === "successive" && request < 3) return assistant(fixture, [{ type: "toolCall", id: `wipe-${request}`, name: "empty_brain", arguments: {} }], "toolUse");
				if (scenario === "mixed" && request === 1) return assistant(fixture, [
					{ type: "toolCall", id: "wipe-1", name: "empty_brain", arguments: {} },
					{ type: "toolCall", id: "note-1", name: "notes_write", arguments: { address: "batch.md", content: "MIXED_BATCH_NOTE" } },
				], "toolUse");
				return assistant(fixture, [{ type: "text", text: "fresh completion" }]);
			},
		});
		try {
			await fixture.session.prompt(`OLD_${scenario.toUpperCase()}_SENTINEL`);
			await fixture.session.waitForIdle();
			const expected = scenario === "successive" ? 2 : 1;
			assert.equal(resetMarkers(fixture).length, expected);
			assert.equal(fixture.requests.length, expected + 1);
			assertFreshRequest(fixture, fixture.requests.length - 1, `OLD_${scenario.toUpperCase()}_SENTINEL`);
			if (scenario === "mixed") {
				const branch = fixture.sessionManager.getBranch();
				const markerIndex = branch.findIndex((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE);
				assert.ok(markerIndex > 0, "the marker follows the completed tool batch");
				assert.ok(branch.slice(0, markerIndex).some((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "notes_write"), "notes_write completes before the cut");
				assert.ok(existsSync(join(fixture.notesRoot, "pi", "session", fixture.sessionManager.getSessionId(), "batch.md")));
			}
		} finally {
			fixture.close();
		}
	}
});

test("real AgentSession: two retain-none checkpoints survive session-file reopen", async () => {
	const sessionDir = mkdtempSync(join(tmpdir(), "notesoup-persisted-session-"));
	let fixture!: Fixture;
	let sessionFile = "";
	let sessionId = "";
	fixture = await openFixture({
		compactionEnabled: false,
		sessionDir,
		script: (request) => request < 3
			? assistant(fixture, [{ type: "toolCall", id: `persisted-wipe-${request}`, name: "empty_brain", arguments: {} }], "toolUse")
			: assistant(fixture, [{ type: "text", text: "second reset window complete" }]),
	});
	try {
		await fixture.session.prompt("PERSISTED_OLD_WINDOW_SENTINEL");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 3, "two explicit requests and one final continuation, with no summary-model request");
		assert.equal(resetMarkers(fixture).length, 2);
		assertFreshRequest(fixture, 2, "PERSISTED_OLD_WINDOW_SENTINEL");
		const branch = fixture.sessionManager.getBranch();
		const checkpoints = branch.filter((entry) => entry.type === "compaction");
		assert.equal(checkpoints.length, 2);
		const markers = resetMarkers(fixture);
		assert.equal(markers[0]?.parentId, checkpoints[0]?.id);
		assert.equal(markers[1]?.parentId, checkpoints[1]?.id);
		assert.equal(checkpoints[0]?.type === "compaction" ? checkpoints[0].firstKeptEntryId : undefined, checkpoints[0]?.id);
		assert.equal(checkpoints[1]?.type === "compaction" ? checkpoints[1].firstKeptEntryId : undefined, checkpoints[1]?.id);
		sessionFile = fixture.sessionManager.getSessionFile() ?? "";
		sessionId = fixture.sessionManager.getSessionId();
		assert.ok(sessionFile && existsSync(sessionFile), "the SDK persisted the real session file");
	} finally {
		fixture.close();
	}
	try {
		const reopened = SessionManager.open(sessionFile, sessionDir);
		assert.equal(reopened.getSessionId(), sessionId);
		const branch = reopened.getBranch();
		assert.equal(branch.filter((entry) => entry.type === "compaction").length, 2);
		assert.equal(branch.filter((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE).length, 2);
		assert.ok(JSON.stringify(branch).includes("PERSISTED_OLD_WINDOW_SENTINEL"), "raw history survives disk reopen");
		const canonical = reopened.buildSessionProjection().messages;
		assert.equal(JSON.stringify(canonical).includes("PERSISTED_OLD_WINDOW_SENTINEL"), false, "model-requested resets do not carry the original prompt");
		assert.ok(canonical.some((message) => message.role === "compactionSummary"), "the accepted empty-summary wrapper survives reload");
		const system = getCurrentSystemMessage(canonical);
		assert.ok(JSON.stringify(system).includes("Use the tools as requested."), "the complete system prompt survives the checkpoint");
		assert.ok(system?.toolsAdded?.some((tool) => tool.name === "empty_brain"), "the active tool loadout survives reopen");
		const reopenedMarkers = branch.filter((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE);
		const latestMarker = reopenedMarkers.at(-1);
		const previousMarker = reopenedMarkers[0];
		assert.ok(latestMarker?.type === "custom" && previousMarker?.type === "custom");
		const latestWindowId = (latestMarker.data as { windowId: string }).windowId;
		const previousWindowId = (previousMarker.data as { windowId: string }).windowId;
		const latestBoot = branch.find((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE && (entry.details as { windowId?: string } | undefined)?.windowId === latestWindowId);
		assert.ok(latestBoot && latestBoot.type === "custom_message" && typeof latestBoot.content === "string");
		const projection = historyFromSession({ sessionManager: reopened });
		assert.equal(projection.windows.at(-2)?.windowId, previousWindowId);
		assert.equal(projection.windows.at(-1)?.windowId, latestWindowId);
		assertBootHistory(latestBoot.content, projection);
	} finally {
		rmSync(sessionDir, { recursive: true, force: true });
	}
});

test("real AgentSession: steering and follow-up are delivered exactly once in the fresh window", async () => {
	for (const deliverAs of ["steer", "followUp"] as const) {
		let fixture!: Fixture;
		fixture = await openFixture({
			compactionEnabled: false,
			hook: (pi, getSession) => {
				pi.on("tool_call", async (event) => {
					if ((event as { toolName?: string }).toolName !== "empty_brain") return;
					if (deliverAs === "steer") await getSession().steer("QUEUED_ONCE");
					else await getSession().followUp("QUEUED_ONCE");
				});
			},
			script: (request) => request === 1
				? assistant(fixture, [{ type: "toolCall", id: "wipe-queue", name: "empty_brain", arguments: {} }], "toolUse")
				: assistant(fixture, [{ type: "text", text: "queued message handled" }]),
		});
		try {
			await fixture.session.prompt(`OLD_${deliverAs}_SENTINEL`);
			await fixture.session.waitForIdle();
			assert.equal(fixture.requests.length, 2, `${deliverAs} does not duplicate the resumed request`);
			assertFreshRequest(fixture, 1, `OLD_${deliverAs}_SENTINEL`);
			assert.equal(text(fixture.requests[1]).split("QUEUED_ONCE").length - 1, 1, `${deliverAs} arrives once in the new window`);
			const queued = fixture.sessionManager.getBranch().filter((entry) => entry.type === "message" && JSON.stringify(entry.message).includes("QUEUED_ONCE"));
			assert.equal(queued.length, 1, `${deliverAs} has one durable user message`);
		} finally {
			fixture.close();
		}
	}
});

test("real AgentSession: new input queued while a forced reset commits is delivered once in the fresh window", async () => {
	for (const boundaryEvent of ["turn_end", "agent_before_settle"] as const) {
		let fixture!: Fixture;
		let release!: () => void;
		let started!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const ready = new Promise<void>((resolve) => { started = resolve; });
		fixture = await openFixture({
			hook: (pi) => {
				const holdBoundary = async (event: { entries?: readonly SessionBoundaryDraft[] }) => {
					if (!event.entries?.some((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE)) return;
					started();
					await gate;
				};
				if (boundaryEvent === "turn_end") pi.on("turn_end", holdBoundary);
				else pi.on("agent_before_settle", holdBoundary);
			},
			script: (request) => {
				if (request === 1) return boundaryEvent === "turn_end"
					? assistant(fixture, [{ type: "toolCall", id: "hr-queue", name: "notes_list", arguments: {} }], "toolUse", { usage: usage(80_000) })
					: assistant(fixture, [], "error", { errorMessage: "Prompt too long: context exceeds maximum context length" });
				return assistant(fixture, [{ type: "text", text: "new input handled" }]);
			},
		});
		try {
			const running = fixture.session.prompt("ALREADY_SUBMITTED_BEFORE_RESET");
			await ready;
			await fixture.session.prompt("NEW_STEERING_INPUT", { streamingBehavior: "steer" });
			await fixture.session.prompt("NEW_FOLLOWUP_INPUT", { streamingBehavior: "followUp" });
			release();
			await running;
			await fixture.session.waitForIdle();
			assert.equal(resetMarkers(fixture).length, 1);
			for (let i = 1; i < fixture.requests.length; i++) assertFreshRequest(fixture, i, "ALREADY_SUBMITTED_BEFORE_RESET");
			for (const input of ["NEW_STEERING_INPUT", "NEW_FOLLOWUP_INPUT"]) {
				assert.equal(text(fixture.requests.at(-1)).split(input).length - 1, 1, "new input reaches the fresh provider context once");
				assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes(input)).length, 1);
			}
			assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE).length, 0, "native queued input needs no replay copy");
		} finally { release(); fixture.close(); }
	}
});

test("real AgentSession: hidden or missing reset boots refuse to move the boundary", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: false,
		script: () => assistant(fixture, [{ type: "text", text: "scripted acknowledgement" }]),
	});
	try {
		await fixture.session.prompt("ROOT_BEFORE_HIDDEN_BOOT");
		await fixture.session.waitForIdle();
		await fixture.session.prompt("/empty");
		await fixture.session.waitForIdle();
		await fixture.session.prompt("VALID_POST_MARKER_WORK");
		await fixture.session.waitForIdle();

		const marker = resetMarkers(fixture)[0];
		assert.ok(marker && marker.type === "custom");
		const windowId = (marker.data as { windowId: string }).windowId;
		const boot = fixture.sessionManager.getBranch().find((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE && entry.details && typeof entry.details === "object" && (entry.details as { windowId?: unknown }).windowId === windowId);
		assert.ok(boot && boot.type === "custom_message");
		fixture.sessionManager.appendContextEdit(boot.id, null);
		const bootCount = () => fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE && entry.details && typeof entry.details === "object" && (entry.details as { windowId?: unknown }).windowId === windowId).length;
		assert.equal(bootCount(), 1);

		await fixture.session.reload();
		assert.equal(bootCount(), 1, "a raw boot hidden by context_edit is not replaced at the tail");
		const requestsBeforeRefusal = fixture.requests.length;
		await fixture.session.prompt("MISSING_PROJECTED_BOOT_SENTINEL");
		await fixture.session.waitForIdle();
		assert.equal(bootCount(), 1, "a refused active window never receives a replacement boot");
		assert.ok(fixture.requests.length <= requestsBeforeRefusal, "the normal provider request is not generated from a shortened window");
		const safeContext = fixture.streamContexts.at(-1);
		assert.ok(safeContext, "the SDK may still invoke the stream function with an aborted signal");
		assert.ok(safeContext.messages.every((message) => message.role === "system"), "a refused request receives system-only safe context");
		assert.equal(fixture.streamSignals.at(-1), true, "the refused request is aborted before provider work");
		assert.ok(JSON.stringify(fixture.sessionManager.getBranch()).includes("VALID_POST_MARKER_WORK"), "raw post-marker work remains durable");
	} finally {
		fixture.close();
	}

	let missingRaw!: Fixture;
	missingRaw = await openFixture({
		compactionEnabled: false,
		seed: (sessionManager) => {
			sessionManager.appendCustomEntry(RESET_MARKER_TYPE, { windowId: "pcw:missing:boot" });
			sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "RAW_POST_MARKER_WORK" }], timestamp: Date.now() });
		},
		script: () => assistant(missingRaw, [{ type: "text", text: "must not be called normally" }]),
	});
	try {
		assert.equal(missingRaw.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE).length, 0, "post-marker conversation blocks startup repair");
		await missingRaw.session.prompt("MISSING_RAW_BOOT_SENTINEL");
		await missingRaw.session.waitForIdle();
		assert.equal(missingRaw.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE).length, 0, "later conversation without a boot is refused, not repaired");
		assert.equal(missingRaw.streamSignals.at(-1), true);
		assert.ok(missingRaw.streamContexts.at(-1)?.messages.every((message) => message.role === "system"));
	} finally {
		missingRaw.close();
	}
});

test("real AgentSession: the complete system message and a changed tool loadout survive the reset projection", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: false,
		systemPrompt: ["SYSTEM_SECTION_ALPHA", "SYSTEM_SECTION_BETA", "SYSTEM_TOOLS_SECTION", "SYSTEM_LOADOUT_SECTION"].join("\n"),
		tools: ["empty_brain"],
		script: (request, context) => {
			const systemText = JSON.stringify(context.messages.filter((message) => message.role === "system"));
			const currentSystem = getCurrentSystemMessage(context.messages);
			const effectiveToolNames = (currentSystem?.toolsAdded ?? []).map((tool) => tool.name).sort();
			assert.ok(systemText.includes("SYSTEM_SECTION_ALPHA"));
			assert.ok(systemText.includes("SYSTEM_SECTION_BETA"));
			assert.ok(systemText.includes("SYSTEM_TOOLS_SECTION"));
			assert.ok(systemText.includes("SYSTEM_LOADOUT_SECTION"));
			if (request === 1) {
				assert.deepEqual(effectiveToolNames, ["empty_brain"]);
				fixture.session.setActiveToolsByName(["empty_brain", "get_context_remaining"]);
				return assistant(fixture, [{ type: "toolCall", id: "wipe-system", name: "empty_brain", arguments: {} }], "toolUse");
			}
			assert.deepEqual(effectiveToolNames, ["empty_brain", "get_context_remaining"]);
			assert.ok(JSON.stringify(context.messages).includes(WINDOW_IDENTITY_OPEN_TAG));
			return assistant(fixture, [{ type: "text", text: "all system sections survived" }]);
		},
	});
	try {
		await fixture.session.prompt("SYSTEM_LOADOUT_SENTINEL");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 2);
		assertFreshRequest(fixture, 1, "SYSTEM_LOADOUT_SENTINEL");
	} finally {
		fixture.close();
	}
});

test("real AgentSession: overflow and recoverable length continue once without replay; repeated failure is bounded", async () => {
	for (const failure of ["overflow", "length"] as const) {
		let fixture!: Fixture;
		fixture = await openFixture({
			hook: failure === "overflow" ? (pi, getSession) => pi.on("tool_call", async () => {
				await getSession().steer("PASSIVE_STEERED_INPUT");
				await getSession().followUp("PASSIVE_FOLLOWUP_INPUT");
			}) : undefined,
			script: (request, context) => {
				if (failure === "overflow") {
					if (request === 1) return assistant(fixture, [{ type: "toolCall", id: "passive-probe", name: "get_context_remaining", arguments: {} }], "toolUse");
					if (request === 2) return assistant(fixture, [{ type: "text", text: "tool loop checkpoint" }]);
					if (request === 3) return assistant(fixture, [], "error", { errorMessage: "Prompt too long: context exceeds maximum context length" });
					assert.equal(request, 4);
					assert.equal(text(context).includes("PASSIVE_STEERED_INPUT"), false);
					assert.equal(text(context).includes("PASSIVE_FOLLOWUP_INPUT"), false);
				} else if (request === 1) return assistant(fixture, [], "length", { usage: { ...usage(4, 1), cacheWrite: 487_818, totalTokens: 487_823 } });
				return assistant(fixture, [{ type: "text", text: "recovered" }]);
			},
		});
		try {
			await fixture.session.prompt(`RECOVER_${failure}_SENTINEL`);
			await fixture.session.waitForIdle();
			assert.equal(resetMarkers(fixture).length, 1, `${failure} performs one reset`);
			assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 1, `${failure} commits one native reset checkpoint`);
			assert.equal(fixture.requests.length, failure === "overflow" ? 4 : 2, `${failure} resumes once after queued work drains`);
			assertFreshRequest(fixture, fixture.requests.length - 1, `RECOVER_${failure}_SENTINEL`);
			assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE).length, 0);
			assert.ok(fixture.sessionManager.getBranch().some((entry) => entry.type === "message" && JSON.stringify(entry.message).includes(`RECOVER_${failure}_SENTINEL`)), "submitted input stays available in raw history");
		} finally {
			fixture.close();
		}
	}

	let repeated!: Fixture;
	repeated = await openFixture({
		script: (request) => request === 1
			? assistant(repeated, [{ type: "toolCall", id: "automatic-start", name: "empty_brain", arguments: {} }], "toolUse")
			: assistant(repeated, [{ type: "text", text: `overflow-${request}` }], "error", { errorMessage: "Prompt too long: context exceeds maximum context length" }),
	});
	try {
		await repeated.session.prompt("REPEATED_OVERFLOW_SENTINEL");
		await repeated.session.waitForIdle();
		assert.equal(resetMarkers(repeated).length, 2, "the tool reset is followed by exactly one overflow recovery");
		assert.equal(repeated.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 2);
		assert.equal(repeated.requests.length, 3, "an automatic continuation still gets only one recovery request");
		assertFreshRequest(repeated, 2, "REPEATED_OVERFLOW_SENTINEL");
		assert.equal(repeated.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CARRIED_INPUT_TYPE).length, 0, "model-owned reset and its input-free continuation do not carry the original prompt");
	} finally {
		repeated.close();
	}
});

test("real AgentSession: a smaller-model downgrade rolls over proactively, and passive smaller-model overflow recovers without replaying submitted input", async () => {
	// (a) In TUI, downgrading to a smaller model whose window is already below persisted usage rolls over cleanly between turns before hitting the provider.
	{
		let fixture!: Fixture;
		fixture = await openFixture({
			mode: "tui",
			contextWindow: 200_000,
			script: (request, context) => {
				if (request === 1) return assistant(fixture, [{ type: "text", text: "LARGE_MODEL_HISTORY" }], "stop", { usage: usage(150_000) });
				assert.equal(request, 2, "proactive rollover avoids a doomed overflow request on the smaller model");
				assertFreshRequest(fixture, 1, "LARGE_MODEL_HISTORY");
				assert.ok(text(context).includes("CONTINUE_AFTER_MODEL_SWITCH"), "withheld user message reaches the fresh smaller-model window directly");
				return assistant(fixture, [{ type: "text", text: "continued on smaller model" }]);
			},
		});
		try {
			await fixture.session.prompt("LARGE_MODEL_TASK");
			await fixture.session.waitForIdle();
			assert.equal(resetMarkers(fixture).length, 0, "150k fits the original model's reserve");
			const smaller = { ...fixture.model, id: `${fixture.model.id}-small`, contextWindow: 100_000 };
			fixture.model = smaller;
			await fixture.session.setModel(smaller, { persist: false });
			await fixture.session.prompt("CONTINUE_AFTER_MODEL_SWITCH");
			await fixture.session.waitForIdle();
			assert.equal(resetMarkers(fixture).length, 1, "model downgrade triggers one clean between-turns rollover");
			assert.equal(fixture.requests.length, 2);
			assert.equal(fixture.session.model?.id, smaller.id, "rollover stays on the selected model");
		} finally {
			fixture.close();
		}
	}

	// (b) When usage still appears below the smaller model's nominal reserve, a real provider overflow recovers without replaying submitted input.
	{
		let fixture!: Fixture;
		fixture = await openFixture({
			contextWindow: 200_000,
			script: (request, context) => {
				if (request === 1) return assistant(fixture, [{ type: "text", text: "LARGE_MODEL_HISTORY" }], "stop", { usage: usage(50_000) });
				if (request === 2) return assistant(fixture, [], "error", { errorMessage: "Prompt too long: context exceeds maximum context length" });
				assert.equal(request, 3);
				assert.equal(text(context).includes("CONTINUE_AFTER_MODEL_SWITCH"), false);
				return assistant(fixture, [{ type: "text", text: "continued on smaller model" }]);
			},
		});
		try {
			await fixture.session.prompt("LARGE_MODEL_TASK");
			await fixture.session.waitForIdle();
			assert.equal(resetMarkers(fixture).length, 0);
			const smaller = { ...fixture.model, id: `${fixture.model.id}-small`, contextWindow: 100_000 };
			fixture.model = smaller;
			await fixture.session.setModel(smaller, { persist: false });
			await fixture.session.prompt("CONTINUE_AFTER_MODEL_SWITCH");
			await fixture.session.waitForIdle();
			assert.equal(resetMarkers(fixture).length, 1, "passive model downgrade overflow commits one reset");
			assert.equal(fixture.requests.length, 3, "one failed small-model request and one recovery request");
			assert.equal(fixture.session.model?.id, smaller.id, "recovery stays on the selected model");
			assertFreshRequest(fixture, 2, "LARGE_MODEL_HISTORY");
			assertFreshRequest(fixture, 2, "CONTINUE_AFTER_MODEL_SWITCH");
			assert.ok(FORCED_CONTINUATIONS.some((line) => text(fixture.requests[2]!).includes(JSON.stringify(line).slice(1, -1))), "recovery uses the forced continuation");
			assert.ok(fixture.sessionManager.getBranch().some((entry) => entry.type === "message" && JSON.stringify(entry.message).includes("CONTINUE_AFTER_MODEL_SWITCH")), "the latest user request survives in raw history");
		} finally {
			fixture.close();
		}
	}
});

test("real AgentSession: concurrent trusted projects keep reserve and automatic policy isolated", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "notesoup-shared-agent-"));
	const notesRoot = mkdtempSync(join(tmpdir(), "notesoup-shared-notes-"));
	const cwdAutomatic = mkdtempSync(join(tmpdir(), "notesoup-project-automatic-"));
	const cwdModel = mkdtempSync(join(tmpdir(), "notesoup-project-model-"));
	const cwdSession = mkdtempSync(join(tmpdir(), "notesoup-project-session-"));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
		compaction: { enabled: true, reserveTokens: 70_000, keepRecentTokens: 200 },
		retry: { enabled: false },
	}));
	let automatic!: Fixture;
	let modelInvalidated!: Fixture;
	let sessionInvalidated!: Fixture;
	const script = (fixture: () => Fixture, highUsage: { next: boolean }) => () => {
		const isHigh = highUsage.next;
		highUsage.next = false;
		return isHigh
			? assistant(fixture(), [{ type: "toolCall", id: "policy-probe", name: "notes_list", arguments: {} }], "toolUse", { usage: usage(85_000) })
			: assistant(fixture(), [{ type: "text", text: "policy isolation response" }], "stop", { usage: usage(100) });
	};
	const automaticUsage = { next: true };
	const modelUsage = { next: true };
	const sessionUsage = { next: true };
	try {
		// All three sessions share one stable global settings root. Only their trusted
		// project settings differ, so this cannot pass by rotating PI_CODING_AGENT_DIR.
		automatic = await openFixture({
			contextWindow: 100_000,
			cwd: cwdAutomatic,
			agentDir,
			notesRoot,
			writeSettings: false,
			projectSettings: { compaction: { enabled: true, reserveTokens: 20_000 } },
			script: script(() => automatic, automaticUsage),
		});
		modelInvalidated = await openFixture({
			contextWindow: 100_000,
			cwd: cwdModel,
			agentDir,
			notesRoot,
			writeSettings: false,
			projectSettings: { compaction: { enabled: false, reserveTokens: 80_000 } },
			script: script(() => modelInvalidated, modelUsage),
		});
		sessionInvalidated = await openFixture({
			contextWindow: 100_000,
			cwd: cwdSession,
			agentDir,
			notesRoot,
			writeSettings: false,
			projectSettings: { compaction: { enabled: false, reserveTokens: 80_000 } },
			script: script(() => sessionInvalidated, sessionUsage),
		});

		await Promise.all([
			automatic.session.prompt("AUTOMATIC_POLICY_PROJECT"),
			modelInvalidated.session.prompt("MODEL_POLICY_PROJECT"),
			sessionInvalidated.session.prompt("SESSION_POLICY_PROJECT"),
		]);
		await Promise.all([automatic.session.waitForIdle(), modelInvalidated.session.waitForIdle(), sessionInvalidated.session.waitForIdle()]);
		assert.equal(resetMarkers(automatic).length, 1, "the low reserve and enabled project resets automatically");
		assert.equal(automatic.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE).length, 1, "the automatic reset persists exactly one continuation");
		assert.equal(resetMarkers(modelInvalidated).length, 0, "the high reserve and disabled project does not reset");
		assert.equal(resetMarkers(sessionInvalidated).length, 0, "the second high reserve and disabled session does not reset");

		writeFileSync(join(cwdModel, ".pi", "settings.json"), JSON.stringify({ compaction: { enabled: true, reserveTokens: 20_000 } }));
		modelUsage.next = true;
		const changedModel = { ...modelInvalidated.model, id: `${modelInvalidated.model.id}-changed` };
		modelInvalidated.model = changedModel;
		await modelInvalidated.session.setModel(changedModel, { persist: false });
		await modelInvalidated.session.prompt("MODEL_POLICY_AFTER_INVALIDATION");
		await modelInvalidated.session.waitForIdle();
		assert.equal(resetMarkers(modelInvalidated).length, 1, "model_select invalidates the instance policy cache");

		writeFileSync(join(cwdSession, ".pi", "settings.json"), JSON.stringify({ compaction: { enabled: true, reserveTokens: 20_000 } }));
		sessionUsage.next = true;
		await sessionInvalidated.session.reload();
		await sessionInvalidated.session.prompt("SESSION_POLICY_AFTER_INVALIDATION");
		await sessionInvalidated.session.waitForIdle();
		assert.equal(resetMarkers(sessionInvalidated).length, 1, "session reload invalidates the instance policy cache");
	} finally {
		sessionInvalidated?.close();
		modelInvalidated?.close();
		automatic?.close();
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(notesRoot, { recursive: true, force: true });
		rmSync(cwdAutomatic, { recursive: true, force: true });
		rmSync(cwdModel, { recursive: true, force: true });
		rmSync(cwdSession, { recursive: true, force: true });
	}
});

test("real AgentSession: injected settings managers own live policy and ignore conflicting default files", async () => {
	const firstManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 80_000 } });
	const secondManager = SettingsManager.inMemory({ compaction: { enabled: false, reserveTokens: 20_000 } });
	const defaultAgentDir = mkdtempSync(join(tmpdir(), "notesoup-injected-default-agent-"));
	const notesRoot = mkdtempSync(join(tmpdir(), "notesoup-injected-notes-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousNotesRoot = process.env.NOTESOUP_HOME;
	writeFileSync(join(defaultAgentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false, reserveTokens: 1_000 } }));
	process.env.PI_CODING_AGENT_DIR = defaultAgentDir;
	process.env.NOTESOUP_HOME = notesRoot;
	let first!: Fixture;
	let second!: Fixture;
	const firstHighUsage = { next: false };
	const secondHighUsage = { next: false };
	const script = (getFixture: () => Fixture, highUsage: { next: boolean }) => (request: number) => {
		const fixture = getFixture();
		if (request === 1) {
			highUsage.next = false;
			return assistant(fixture, [{ type: "toolCall", id: "remaining", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(20_000) });
		}
		// Leave 20k free: above the low reserve plus the 16k warning runway.
		const input = highUsage.next ? 80_000 : 100;
		highUsage.next = false;
		return assistant(fixture, [{ type: "text", text: "scripted policy response" }], "stop", { usage: usage(input) });
	};
	try {
		first = await openFixture({
			contextWindow: 100_000,
			agentDir: defaultAgentDir,
			notesRoot,
			writeSettings: false,
			defaultCompactionEnabled: false,
			defaultReserveTokens: 1_000,
			settingsManager: firstManager,
			manageEnvironment: false,
			tools: ["get_context_remaining"],
			script: script(() => first, firstHighUsage),
		});
		second = await openFixture({
			contextWindow: 100_000,
			agentDir: defaultAgentDir,
			notesRoot,
			writeSettings: false,
			defaultCompactionEnabled: true,
			defaultReserveTokens: 95_000,
			settingsManager: secondManager,
			manageEnvironment: false,
			tools: ["get_context_remaining"],
			script: script(() => second, secondHighUsage),
		});

		await Promise.all([first.session.prompt("INJECTED_FIRST"), second.session.prompt("INJECTED_SECOND")]);
		await Promise.all([first.session.waitForIdle(), second.session.waitForIdle()]);
		assert.deepEqual(contextRemainingResults(first), [0], "the injected high reserve reaches the hard-reserve line in the real tool result");
		assert.ok((contextRemainingResults(second)[0] ?? 0) > 0, "the second injected reserve produces a distinct real tool result");
		assert.equal(resetMarkers(first).length, 1, "enabled injected policy resets at the first session's reserve");
		assert.equal(resetMarkers(second).length, 0, "disabled injected policy does not inherit the first session's reset decision");

		firstHighUsage.next = true;
		firstManager.setCompactionEnabled(false);
		firstManager.applyOverrides({ compaction: { reserveTokens: 90_000 } });
		await first.session.prompt("INJECTED_LIVE_DISABLE");
		await first.session.waitForIdle();
		assert.equal(resetMarkers(first).length, 1, "a public setter disables the next turn without reload");
		assert.equal(resetMarkers(second).length, 0, "the second live manager remains unchanged");

		firstHighUsage.next = true;
		firstManager.setCompactionEnabled(true);
		firstManager.applyOverrides({ compaction: { reserveTokens: 1_000 } });
		await first.session.prompt("INJECTED_LIVE_ENABLE_LOW_RESERVE");
		await first.session.waitForIdle();
		assert.equal(resetMarkers(first).length, 1, "live enablement and a lower reserve apply on the next turn");

		firstManager.applyOverrides({ compaction: { reserveTokens: 80_000 } });
		await first.session.prompt("INJECTED_LIVE_HIGH_RESERVE");
		await first.session.waitForIdle();
		assert.equal(resetMarkers(first).length, 2, "a live reserve increase drives the next reset decision");
	} finally {
		second?.close();
		first?.close();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousNotesRoot === undefined) delete process.env.NOTESOUP_HOME;
		else process.env.NOTESOUP_HOME = previousNotesRoot;
		rmSync(defaultAgentDir, { recursive: true, force: true });
		rmSync(notesRoot, { recursive: true, force: true });
	}
});

test("real AgentSession: injected model overrides select the active model's reserve", async () => {
	let settingsManager!: SettingsManager;
	let modelBId = "";
	const notesRoot = mkdtempSync(join(tmpdir(), "notesoup-model-override-notes-"));
	const previousNotesRoot = process.env.NOTESOUP_HOME;
	process.env.NOTESOUP_HOME = notesRoot;
	let fixture!: Fixture;
	fixture = await openFixture({
		contextWindow: 100_000,
		notesRoot,
		settingsManager: (model) => {
			modelBId = `${model.id}-changed`;
			settingsManager = SettingsManager.inMemory({
				compaction: {
					enabled: false,
					reserveTokens: 10_000,
					modelOverrides: {
						[`${model.provider}/${model.id}`]: { reserveTokens: 70_000 },
						[`${model.provider}/${modelBId}`]: { reserveTokens: 1_000 },
					},
				},
			});
			return settingsManager;
		},
		manageEnvironment: false,
		tools: ["get_context_remaining"],
		script: (request) => request === 1 || request === 3
			? assistant(fixture, [{ type: "toolCall", id: `remaining-${request}`, name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(30_000) })
			: assistant(fixture, [{ type: "text", text: "scripted model override response" }], "stop", { usage: usage(1_000) }),
	});
	try {
		await fixture.session.prompt("MODEL_OVERRIDE_A");
		await fixture.session.waitForIdle();
		assert.deepEqual(contextRemainingResults(fixture), [0], "model-a's high reserve reaches zero in the real tool result");

		const changedModel = { ...fixture.model, id: modelBId };
		fixture.model = changedModel;
		await fixture.session.setModel(changedModel, { persist: false });
		await fixture.session.prompt("MODEL_OVERRIDE_B");
		await fixture.session.waitForIdle();
		const results = contextRemainingResults(fixture);
		assert.equal(results.length, 2);
		assert.ok((results[1] ?? 0) > 0, "model-b's lower reserve is selected for the next real tool result");
	} finally {
		fixture.close();
		if (previousNotesRoot === undefined) delete process.env.NOTESOUP_HOME;
		else process.env.NOTESOUP_HOME = previousNotesRoot;
		rmSync(notesRoot, { recursive: true, force: true });
	}
});

test("real AgentSession: persisted budget warning re-arms after a later abort/error", async () => {
	for (const mode of ["ctx-abort", "generic-error"] as const) {
		let fixture!: Fixture;
		let warningTurnStarted!: () => void;
		let releaseWarningTurn!: () => void;
		let didAbort = false;
		const warningStarted = new Promise<void>((resolve) => { warningTurnStarted = resolve; });
		const warningGate = new Promise<void>((resolve) => { releaseWarningTurn = resolve; });
		fixture = await openFixture({
			compactionEnabled: true,
			hook: mode === "ctx-abort" ? (pi, _getSession, requests) => pi.on("context", (_event, ctx) => {
				if (!didAbort && requests.length === 3) {
					didAbort = true;
					ctx.abort();
				}
			}) : undefined,
			script: async (request, context) => {
				if (request === 1) return assistant(fixture, [{ type: "toolCall", id: "rearm-probe-1", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(50_000) });
				if (request === 2) return assistant(fixture, [{ type: "toolCall", id: "rearm-probe-2", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(60_000) });
				if (request === 3) {
					assert.ok(text(context).includes(WARNING_JSON), "the low-budget request carries the close-out warning");
					warningTurnStarted();
					await warningGate;
					return assistant(fixture, [{ type: "toolCall", id: "rearm-note", name: "notes_write", arguments: { address: "warning-rearm.md", content: "DURABLE_WARNING_CHECKPOINT" } }], "toolUse", { usage: usage(60_000) });
				}
				if (request === 4 && mode === "generic-error") {
					assert.equal(text(context).split(WARNING_JSON).length - 1, 1, "the durable warning is not injected a second time");
					assert.ok(text(context).includes("REARM_QUEUED_FOLLOWUP"));
					return assistant(fixture, [{ type: "text", text: "ordinary provider failure" }], "error", { errorMessage: "synthetic non-overflow failure", usage: usage(60_000) });
				}
				return assistant(fixture, [{ type: "text", text: `normal response ${request}` }], "stop", { usage: usage(60_000) });
			},
		});
		try {
			const initialTurn = fixture.session.prompt(`REARM_${mode}_INITIAL`);
			await warningStarted;
			fixture.session.steer("REARM_QUEUED_FOLLOWUP");
			releaseWarningTurn();
			await initialTurn;
			await fixture.session.waitForIdle();
			const afterFailure = fixture.sessionManager.getBranch();
			assert.equal(afterFailure.filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE).length, 1, "the warning was persisted exactly once before the failed follow-up");
			assert.ok(existsSync(join(fixture.notesRoot, "pi", "session", fixture.sessionManager.getSessionId(), "warning-rearm.md")), "the preceding note/tool turn completed");
			assert.equal(resetMarkers(fixture).length, 0, `${mode} itself must not reset`);
			assert.equal(afterFailure.filter((entry) => entry.type === "compaction").length, 0);
			const failedContext = fixture.streamContexts[3];
			assert.ok(failedContext);
			assert.equal(text(failedContext).split(WARNING_JSON).length - 1, 1, "the persisted warning appears once, without duplicate injection");
			assert.equal(text(failedContext).split("REARM_QUEUED_FOLLOWUP").length - 1, 1, "queued follow-up reaches the failed request once");
			assert.equal(fixture.streamSignals.at(-1), mode === "ctx-abort", "the abort case cancels Pi's real signal; the error case does not");

			await fixture.session.prompt("REARM_AFTER_FAILED_TURN");
			await fixture.session.waitForIdle();
			assert.equal(resetMarkers(fixture).length, 0, "a later normal stop still does not authorize a budget reset");
			assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE).length, 1, "re-arming does not duplicate the durable warning");
			assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 0);
			assert.ok(text(fixture.requests.at(-1)).includes(`REARM_${mode}_INITIAL`), "the original task survives settlement");
		} finally {
			releaseWarningTurn();
			fixture.close();
		}
	}
});

test("real AgentSession: warning precedes a durable checkpoint, including failed writes and an ignored warning", async () => {
	for (const scenario of ["checkpoint", "write-error", "ignored-warning"] as const) {
		let fixture!: Fixture;
		fixture = await openFixture({
			compactionEnabled: true,
			script: (request, context) => {
				if (request === 3) {
					assert.ok(text(context).includes(GUIDANCE_OPEN_TAG), "the warning remains in its hidden guidance wrapper");
					assert.ok(text(context).includes(WARNING_JSON), "the shared close-out warning reaches the provider before checkpoint choice");
				}
				if (request === 1) return assistant(fixture, [{ type: "toolCall", id: "budget-probe-1", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(40_000) });
				if (request === 2) return assistant(fixture, [{ type: "toolCall", id: "budget-probe-2", name: "get_context_remaining", arguments: {} }], "toolUse", { usage: usage(60_000) });
				if (request === 3 && scenario !== "ignored-warning") return assistant(fixture, [{ type: "toolCall", id: "checkpoint", name: "notes_write", arguments: {
					address: scenario === "write-error" ? "../invalid.md" : "checkpoint.md",
					content: "CHECKPOINT_SENTINEL",
				} }], "toolUse", { usage: usage(60_000) });
				if (request === 4 && scenario !== "ignored-warning") return assistant(fixture, [{ type: "toolCall", id: "wipe-after-checkpoint", name: "empty_brain", arguments: {} }], "toolUse", { usage: usage(60_000) });
				return assistant(fixture, [{ type: "text", text: scenario === "ignored-warning" ? "warning intentionally ignored" : "checkpoint and wipe complete" }], "stop", { usage: usage(60_000) });
			},
		});
		try {
			await fixture.session.prompt(`WARNING_${scenario.toUpperCase()}_SENTINEL`);
			await fixture.session.waitForIdle();
			const branch = fixture.sessionManager.getBranch();
			assert.equal(branch.filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE).length, 1, "one budget warning is durable");
			const noteFile = join(fixture.notesRoot, "pi", "session", fixture.sessionManager.getSessionId(), "checkpoint.md");
			if (scenario === "checkpoint") {
				assert.equal(resetMarkers(fixture).length, 1);
				assert.equal(existsSync(noteFile), true, "a successful checkpoint reaches the notes store before reset");
				assert.ok(text(fixture.requests.at(-1)).includes("checkpoint.md"), "the fresh boot indexes the successful checkpoint");
			} else if (scenario === "write-error") {
				assert.equal(resetMarkers(fixture).length, 1);
				assert.equal(existsSync(noteFile), false, "a failed checkpoint does not create a note");
				assert.ok(branch.some((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "notes_write" && entry.message.isError && entry.message.content.some((part) => part.type === "text" && part.text.startsWith("error: invalid_address: "))), "the failed write persists its coded refusal as an error result");
			} else {
				assert.equal(resetMarkers(fixture).length, 0, "an ignored warning must not erase the task at normal stop");
				assert.equal(fixture.requests.length, 3, "settlement must not manufacture a fresh-window request");
				assert.equal(branch.filter((entry) => entry.type === "compaction").length, 0);
				assert.equal(existsSync(noteFile), false);
				await fixture.session.prompt("Continue the same task.");
				await fixture.session.waitForIdle();
				assert.equal(resetMarkers(fixture).length, 0);
				assert.ok(text(fixture.requests.at(-1)).includes(`WARNING_${scenario.toUpperCase()}_SENTINEL`));
				assert.equal(text(fixture.requests.at(-1)).split(WARNING_JSON).length - 1, 1, "the persisted warning remains visible without duplicate injection");
			}
		} finally {
			fixture.close();
		}
	}
});


function bootEntries(fixture: Fixture) {
	return fixture.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE);
}

function branchIndex(fixture: Fixture, predicate: (entry: SessionEntry) => boolean): number {
	return fixture.sessionManager.getBranch().findIndex(predicate);
}

test("real AgentSession: the root boot is lazy, beats the first user message, and also serves an idle custom turn", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: false,
		script: () => assistant(fixture, [{ type: "text", text: "ok" }]),
	});
	try {
		await fixture.session.prompt("/notesoup off");
		await fixture.session.prompt("OFF_BEFORE_FIRST_TURN");
		await fixture.session.waitForIdle();
		assert.equal(bootEntries(fixture).length, 0, "a disabled session writes no root boot");
		assert.equal(fixture.requests.length, 1);

		await fixture.session.prompt("/notesoup on");
		await fixture.session.prompt("FIRST_ON_TURN");
		await fixture.session.waitForIdle();
		const boots = bootEntries(fixture);
		assert.equal(boots.length, 1, "the first enabled turn writes exactly one root boot");
		const bootIndex = fixture.sessionManager.getBranch().indexOf(boots[0]!);
		const userIndex = branchIndex(fixture, (entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("FIRST_ON_TURN"));
		assert.ok(bootIndex >= 0 && bootIndex < userIndex, "the boot is persisted before the user message it introduces");
	} finally {
		fixture.close();
	}

	let custom!: Fixture;
	custom = await openFixture({
		compactionEnabled: false,
		script: () => assistant(custom, [{ type: "text", text: "custom ok" }]),
	});
	try {
		custom.session.sendCustomMessage({ customType: "test/custom-turn", content: "CUSTOM_TRIGGER", display: false }, { triggerTurn: true });
		await custom.session.waitForIdle();
		const boots = bootEntries(custom);
		assert.equal(boots.length, 1, "before_agent_start boots a custom-triggered idle turn");
		const bootIndex = custom.sessionManager.getBranch().indexOf(boots[0]!);
		const assistantIndex = branchIndex(custom, (entry) => entry.type === "message" && entry.message.role === "assistant");
		assert.ok(assistantIndex >= 0, "the custom turn produced a response");
		assert.ok(bootIndex >= 0 && bootIndex < assistantIndex, "the boot is persisted before the response it introduces");
	} finally {
		custom.close();
	}
});

test("real AgentSession: /notesoup off strips teaching, skills and tools, survives reload, and /notesoup on restores them", async (t) => {
	const customSkillDir = mkdtempSync(join(tmpdir(), "notesoup-keep-skill-"));
	t.after(() => rmSync(customSkillDir, { recursive: true, force: true }));
	writeFileSync(join(customSkillDir, "SKILL.md"), "---\nname: keep-skill\ndescription: a non-notesoup skill\n---\n");
	const allTools = [...NOTESOUP_TOOL_NAMES].sort();
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: false,
		skillPaths: [join(process.cwd(), "skills"), customSkillDir],
		tools: [...NOTESOUP_TOOL_NAMES],
		script: (request, context) => {
			const system = getCurrentSystemMessage(context.messages);
			const customTypes = context.messages.filter((message) => message.role === "custom").map((message) => message.customType);
			if (request === 2 || request === 3) {
				assert.equal(system?.sections?.notesoup_protocol, undefined, "the protocol section is stripped while off");
				assert.equal(system?.sections?.notesoup_tools, undefined, "the tool directory section is stripped while off");
				const skills = system?.sections?.skills ?? "";
				assert.ok(skills.includes("<name>keep-skill</name>"), "a non-notesoup skill survives");
				assert.equal(skills.includes("<name>notesoup-guide</name>"), false, "notesoup-guide skill is stripped");
				assert.equal(skills.includes("<name>dream</name>"), false, "notesoup dream skill is stripped");
				assert.deepEqual(getCurrentTools(context.messages), [], "all 12 notesoup tools leave the projection");
				for (const type of [BOOT_TYPE, MARKER_TYPE, "notesoup/guidance", WARNING_TYPE, CONTINUATION_TYPE, RESET_LAST_WORD_TYPE, MANUAL_WIPE_TYPE]) {
					assert.equal(customTypes.includes(type), false, `${type} is stripped while off`);
				}
				assert.ok(customTypes.includes(CARRIED_INPUT_TYPE), "carried human input survives");
				const deltas = context.messages.filter((message) => message.role === "system").slice(1);
				assert.equal(deltas.some((message) => {
					const delta = message as { content?: string | unknown[]; sections?: Record<string, string | null>; toolsAdded?: unknown[]; toolsRemoved?: unknown[] };
					const emptyContent = delta.content === "" || (Array.isArray(delta.content) && delta.content.length === 0);
					return emptyContent && !delta.toolsAdded?.length && !delta.toolsRemoved?.length && !(delta.sections && Object.keys(delta.sections).length > 0);
				}), false, "empty delta system messages are dropped while off");
			} else if (request === 4) {
				assert.ok(system?.sections?.notesoup_protocol?.includes(NOTES_PROTOCOL_OPEN_TAG), "the protocol returns after /notesoup on");
				assert.equal(typeof system?.sections?.notesoup_tools, "string", "the tool directory returns");
				const skills = system?.sections?.skills ?? "";
				for (const name of ["notesoup", "dream", "keep-skill"]) assert.ok(skills.includes(`<name>${name}</name>`), `${name} skill is visible after on`);
				assert.deepEqual(getCurrentTools(context.messages).map((tool) => tool.name).sort(), allTools, "all 12 notesoup tools return");
			}
			return assistant(fixture, [{ type: "text", text: "done" }]);
		},
	});
	try {
		await fixture.session.prompt("FIRST_TURN_SENTINEL");
		await fixture.session.waitForIdle();
		assert.equal(bootEntries(fixture).length, 1);
		for (const type of [MARKER_TYPE, "notesoup/guidance", WARNING_TYPE, CONTINUATION_TYPE, RESET_LAST_WORD_TYPE, MANUAL_WIPE_TYPE, CARRIED_INPUT_TYPE]) {
			fixture.sessionManager.appendCustomMessageEntry(type, `${type}-sentinel`, false);
		}
		await fixture.session.prompt("/notesoup off");
		assert.equal(resetMarkers(fixture).length, 0);
		await fixture.session.prompt("OFF_TURN");
		await fixture.session.waitForIdle();
		assert.equal(fixture.sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === ENABLED_TYPE && (entry.data as { enabled?: unknown }).enabled === false), true, "the off choice is durable on the branch");

		await fixture.session.reload();
		await fixture.session.prompt("AFTER_RELOAD");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 3, "reload neither boots nor adds a request");

		await fixture.session.prompt("/notesoup on");
		await fixture.session.prompt("RESTORED_TURN");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 4);
	} finally {
		fixture.close();
	}
});

test("real AgentSession: /notesoup off after reset allows native compaction and /notesoup on re-boots cleanly", async () => {
	let fixture!: Fixture;
	fixture = await openFixture({
		compactionEnabled: true,
		tools: [...NOTESOUP_TOOL_NAMES],
		script: (request, context) => {
			if (request === 1) {
				return assistant(fixture, [{ type: "toolCall", id: "wipe-1", name: "empty_brain", arguments: {} }], "toolUse");
			}
			if (request === 2) {
				return assistant(fixture, [{ type: "text", text: "POST_RESET_REPLY" }]);
			}
			if (request === 3) {
				const rendered = text(context);
				assert.equal(rendered.includes("PRE_RESET_SENTINEL"), false, "pre-reset history stays hidden while off");
				assert.equal(context.messages.some((m) => m.role === "compactionSummary"), false, "empty reset wrapper stays stripped before native compaction");
				return assistant(fixture, [{ type: "text", text: "OFF_BEFORE_COMPACT_REPLY" }]);
			}
			if (request === 4) {
				const rendered = text(context);
				assert.ok(rendered.includes("NATIVE_SUMMARY_WHILE_OFF"), "native compaction summary reaches the model while off");
				assert.equal(rendered.includes("PRE_RESET_SENTINEL"), false);
				return assistant(fixture, [{ type: "text", text: "OFF_AFTER_COMPACT_REPLY" }]);
			}
			if (request === 5) {
				const rendered = text(context);
				assert.ok(rendered.includes("NATIVE_SUMMARY_WHILE_OFF"), "re-enabling notesoup keeps the native compaction summary");
				assert.ok(context.messages.some((m) => m.role === "custom" && m.customType === BOOT_TYPE), "re-enabling notesoup lazily injects a fresh boot");
				return assistant(fixture, [{ type: "text", text: "BACK_ON_REPLY" }]);
			}
			return assistant(fixture, [{ type: "text", text: `reply-${request}` }]);
		},
	});
	try {
		await fixture.session.prompt("PRE_RESET_SENTINEL");
		await fixture.session.waitForIdle();
		assert.equal(resetMarkers(fixture).length, 1);

		await fixture.session.prompt("/notesoup off");
		await fixture.session.prompt("OFF_BEFORE_COMPACT_PROMPT");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 3);

		// Simulate Pi native compaction landing while notesoup is off (keeping only the latest turn).
		const keptId = [...fixture.sessionManager.getBranch()].reverse().find((entry) => entry.type === "message")?.id ?? null;
		fixture.sessionManager.appendCompaction("NATIVE_SUMMARY_WHILE_OFF", keptId, 42_000);

		await fixture.session.prompt("OFF_AFTER_COMPACT_PROMPT");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 4);

		await fixture.session.prompt("/notesoup on");
		await fixture.session.prompt("BACK_ON_PROMPT");
		await fixture.session.waitForIdle();
		assert.equal(fixture.requests.length, 5);
		assert.equal(bootEntries(fixture).length, 3, "root boot + reset boot + post-compaction re-enable boot");
	} finally {
		fixture.close();
	}
});
