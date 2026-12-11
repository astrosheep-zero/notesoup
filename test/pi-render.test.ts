import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNotesStore, notesRead, notesToolContext, notesUpdate, notesWrite } from "../src/index.js";
import { initTheme, type AgentToolResult, type ExtensionAPI, type ExtensionContext, type MessageRenderOptions, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
	contextRemainingRenderers,
	dreamBeginRenderers,
	dreamEndRenderers,
	dreamForgetRenderers,
	emptyBrainRenderers,
	historyListRenderers,
	historyReadRenderers,
	historySearchRenderers,
	historySessionsRenderers,
	notesListRenderers,
	notesReadRenderers,
	notesUpdateRenderers,
	notesWriteRenderers,
} from "../plugins/pi/ui/tools.js";
import { registerMessageRenderers, renderBootSummaryEntry, renderCarriedInputMessage, renderLastWordMessage, type PiCustomEntry, type PiCustomMessage } from "../plugins/pi/ui/messages.js";
import { formatNotesoupStatus, NOTESOUP_STATUS_KEY, registerStatus } from "../plugins/pi/ui/status.js";
import { LAST_WORD_PREFIX } from "../plugins/pi/reset/artifacts.js";
import { BOOT_SUMMARY_TYPE, CARRIED_INPUT_TYPE, RESET_LAST_WORD_TYPE } from "../plugins/pi/entries.js";
import { summarizeBootNotes } from "../src/boot/render.js";
import { loadNotesSnapshot } from "../src/boot/snapshot.js";
import { success, type Outcome } from "../src/result.js";
import { wireResult, type WireResult } from "../src/tools/result.js";

/** Flat theme for content assertions; strikethrough marks its text so crumple stays visible. */
const flatTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	strikethrough: (text: string) => `~~${text}~~`,
} as unknown as Theme;

const msgOptions: MessageRenderOptions = {
	expanded: false,
	outputPad: 1,
	keyText: (action) => action,
	keyHint: (action, description) => `${action} ${description}`,
};

function toolResult<T, D = undefined>(outcome: Outcome<T>, details?: D, text = "receipt"): AgentToolResult<D> {
	return { content: [{ type: "text", text }], structuredContent: wireResult(outcome) as never, isError: !outcome.ok, details: details as D };
}

function receiptResult<T>(outcome: Outcome<T>, diff?: string, text = "receipt"): AgentToolResult<{ receipt: WireResult<T>; diff?: string }> {
	return { content: [{ type: "text", text }], isError: !outcome.ok, details: { receipt: wireResult(outcome), ...(diff ? { diff } : {}) } };
}

function jsonResult(value: unknown, isError = false): AgentToolResult<unknown> {
	return { content: [{ type: "text", text: JSON.stringify(value) }], isError, details: undefined };
}

function lines(component: { render: (width: number) => string[] }, width = 80): string {
	return component.render(width).map((line) => stripTerminalSequences(line).trimEnd()).join("\n");
}

test("notes_read expanded: truncation points at the next offset", () => {
	const result = toolResult(success({ address: "a.md", metadata: { pinned: false, budget: 8192, readonly: false, origin: "self", created_at: "x", updated_at: "y", extra: {} }, warnings: [], text: "part", total_chars: 10, next_offset_chars: 4 }));
	const component = notesReadRenderers.renderResult(result, { expanded: true }, flatTheme);
	const text = lines(component);
	assert.ok(text.includes("a.md") && text.includes("part"));
	assert.ok(text.includes("offset_chars=4"), "a truncated read names its resume cursor");
});

test("notes_read resumed without structuredContent slices body from persisted content without duplicating it", async t => {
	const home = mkdtempSync(join(tmpdir(), "read-replay-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const identity = { home, sessionId: "replay", projectKey: "replay", agent: "root", model: "test" };
	const context = notesToolContext(identity, home);
	await createNotesStore(identity).write("story.md", "first line of story\nsecond line of story");
	const outcome = await notesRead.execute({ address: "story.md", max_chars: 25 }, context);
	assert.ok(outcome.ok);
	const { text: _body, ...receipt } = outcome.data;
	// Simulate Pi session replay: structuredContent is gone, details only holds metadata receipt.
	const replayed: AgentToolResult<{ receipt: typeof receipt }> = {
		content: [{ type: "text", text: notesRead.render(outcome) }],
		isError: false,
		details: { receipt },
	};
	const collapsed = lines(notesReadRenderers.renderResult(replayed, { expanded: false }, flatTheme));
	assert.ok(collapsed.includes("read story.md"));
	assert.ok(collapsed.includes("first line of story"), "collapsed replay still previews the body");
	assert.ok(collapsed.includes("truncated"));
	assert.equal(collapsed.split("\n").length, 1, "ordinary note stays on a single line without default policy noise");
	const expanded = lines(notesReadRenderers.renderResult(replayed, { expanded: true }, flatTheme));
	assert.ok(expanded.includes("first line of story"), "expanded replay renders the body");
	assert.ok(expanded.includes("offset_chars=25"));
	assert.ok(!expanded.includes("[truncated at"), "duplicate truncation footer from model receipt is stripped cleanly");
});

test("notes_write collapses to one line with peek for default policy and expands full body", () => {
	const outcome = success({ address: "plan.md", outcome: "created" as const, pinned: false, budget: 8192, readonly: false, warnings: [] });
	const res = receiptResult(outcome);
	const collapsed = lines(notesWriteRenderers.renderResult(res, { expanded: false }, flatTheme, { args: { address: "plan.md", content: "\nship clean TUI\nsecond line" } }));
	assert.equal(collapsed.split("\n").length, 1, "ordinary write has no default policy line");
	assert.ok(collapsed.includes("wrote plan.md") && collapsed.includes("ship clean TUI"));
	assert.ok(!collapsed.includes("pinned false"), "default policy is suppressed");
	const expanded = lines(notesWriteRenderers.renderResult(res, { expanded: true }, flatTheme, { args: { address: "plan.md", content: "ship clean TUI\nsecond line" } }));
	assert.ok(expanded.includes("second line"));
});

test("notes_update separates metadata edits from frontmatter diff noise and composes rename + body edit", () => {
	initTheme();
	const metaOutcome = success({ address: "a.md", change_kind: "metadata" as const, pinned: true, budget: 8192, readonly: false, warnings: [] });
	const metaDiff = "-1 pinned: false\n+1 pinned: true\n-2 updated: 2026-01-01\n+2 updated: 2026-01-02";
	const metaRes = receiptResult(metaOutcome, metaDiff);
	const metaText = lines(notesUpdateRenderers.renderResult(metaRes, { expanded: false }, flatTheme, { args: { address: "a.md", pinned: true } }));
	assert.ok(metaText.includes("updated a.md · pinned"));
	assert.ok(!metaText.includes("updated: 2026"), "metadata update must not leak raw frontmatter timestamp diff into collapsed head");

	const comboOutcome = success({ address: "b.md", rename_from: "a.md", change_kind: "moved" as const, pinned: false, budget: 8192, readonly: false, warnings: [] });
	const comboDiff = " 1 ---\n-2 updated: old\n+2 updated: new\n 3 ---\n-4 old line\n+4 fresh sentence";
	const comboRes = receiptResult(comboOutcome, comboDiff);
	const comboText = lines(notesUpdateRenderers.renderResult(comboRes, { expanded: false }, flatTheme, { args: { address: "a.md", rename_to: "b.md", edits: [{ oldText: "old line", newText: "fresh sentence" }] } }));
	assert.ok(comboText.includes("renamed a.md → b.md · edited · + fresh sentence"), `got: ${comboText}`);

	// Context-trimmed hunk where line 1 opening `---` is omitted and only the closing `---` appears before the body hunk.
	const trimmedDiff = " 3 created: old\n-4 updated: old\n+4 updated: new\n 5 ---\n    ...\n-20 old\n+20 body after closing fence";
	const trimmedRes = receiptResult(comboOutcome, trimmedDiff);
	const trimmedText = lines(notesUpdateRenderers.renderResult(trimmedRes, { expanded: false }, flatTheme, { args: { address: "a.md", rename_to: "b.md", edits: [{ oldText: "old", newText: "body after closing fence" }] } }));
	assert.ok(trimmedText.includes("+ body after closing fence"), `got: ${trimmedText}`);
});

test("refusals render as one error line with the code", () => {
	const result = toolResult({ ok: false, error: { code: "not_found", message: "No note at x.md." } });
	const component = notesReadRenderers.renderResult(result, { expanded: false }, flatTheme);
	const text = lines(component);
	assert.ok(text.includes("not_found") && text.includes("No note at x.md."));
	assert.equal(text.split("\n").length, 1);
});

test("results without a structured payload fall back to receipt line collapsed and full text expanded", () => {
	const result: AgentToolResult<undefined> = { content: [{ type: "text", text: "created a.md\ndetail line" }], isError: false, details: undefined };
	assert.equal(lines(notesWriteRenderers.renderResult(result, { expanded: false }, flatTheme, { args: { address: "a.md", content: "x" } })), "created a.md");
	assert.equal(lines(notesWriteRenderers.renderResult(result, { expanded: true }, flatTheme, { args: { address: "a.md", content: "x" } })), "created a.md\ndetail line");
});

test("notes_list, history_*, dream_*, and get_context_remaining render compact slips", () => {
	const listRes: AgentToolResult<{ summary: { count: number; more: number; pinned: number; unavailable: number } }> = {
		content: [{ type: "text", text: "3 notes\n- a.md\n- b.md\n- c.md" }],
		isError: false,
		details: { summary: { count: 3, more: 2, pinned: 1, unavailable: 1 } },
	};
	const listCollapsed = lines(notesListRenderers.renderResult(listRes, { expanded: false }, flatTheme));
	assert.ok(listCollapsed.includes("listed 3 notes · 1 pinned · +2 more"));
	assert.ok(listCollapsed.includes("1 notebook unavailable"));
	assert.ok(lines(notesListRenderers.renderResult(listRes, { expanded: true }, flatTheme)).includes("- b.md"));

	const hSessions = lines(historySessionsRenderers.renderResult({
		content: [{ type: "text", text: "sessions" }],
		isError: false,
		details: { summary: { count: 4, hasOlder: true, hasNewer: false } },
	}, { expanded: false }, flatTheme));
	assert.equal(hSessions, "history · 4 sessions · more older");

	const hList = lines(historyListRenderers.renderResult({
		content: [{ type: "text", text: "timeline" }],
		isError: false,
		details: { summary: { mode: "timeline", count: 8, folded: 4, hasOlder: true, hasNewer: false } },
	}, { expanded: false }, flatTheme));
	assert.equal(hList, "history · 8 events · 4 folded · more older");

	const hSearch = lines(historySearchRenderers.renderResult({
		content: [{ type: "text", text: "hits" }],
		isError: false,
		details: { summary: { hits: 5, sessions: 2, hasOlder: false, hasNewer: false } },
	}, { expanded: false }, flatTheme));
	assert.equal(hSearch, "found 5 hits · 2 sessions");

	const hRead = lines(historyReadRenderers.renderResult({
		content: [{ type: "text", text: "full event" }],
		isError: false,
		details: { summary: { seq: 42, role: "tool", tool: "bash", totalChars: 620, nextOffsetChars: null, peek: "npm test" } },
	}, { expanded: false }, flatTheme));
	assert.equal(hRead, "history #42 · tool bash · 620 chars — npm test");

	const dBegin = lines(dreamBeginRenderers.renderResult({
		content: [{ type: "text", text: "dreaming" }],
		isError: false,
		details: { summary: { project: "pi-context", baseline: "abc12345", count: 6, more: 0 } },
	}, { expanded: false }, flatTheme));
	assert.equal(dBegin, "dream began · pi-context · 6 notes · abc12345");

	const dForget = lines(dreamForgetRenderers.renderResult({
		content: [{ type: "text", text: "forgot old.md" }],
		isError: false,
		details: { summary: { address: "old.md" } },
	}, { expanded: false }, flatTheme));
	assert.equal(dForget, "✂ forgot ~~old.md~~");

	const dEnd = lines(dreamEndRenderers.renderResult({
		content: [{ type: "text", text: "woke" }],
		isError: false,
		details: { summary: { project: "pi-context", auditError: "locked" } },
	}, { expanded: false }, flatTheme));
	assert.ok(dEnd.includes("dream ended · pi-context") && dEnd.includes("git commit failed: locked"));

	assert.equal(lines(contextRemainingRenderers.renderResult(jsonResult({ remaining_tokens: 124500 }), { expanded: false }, flatTheme)), "brain · 125k tokens left");
	assert.equal(lines(contextRemainingRenderers.renderResult(jsonResult({ remaining_tokens: 124500 }), { expanded: true }, flatTheme)), "brain · 124,500 tokens left");
	assert.equal(lines(contextRemainingRenderers.renderResult(jsonResult({ remaining_tokens: null }), { expanded: false }, flatTheme)), "brain · unknown");
});

test("empty_brain preserves its handoff, stop flag, and refusal reason", () => {
	initTheme();
	const ok = emptyBrainRenderers.renderResult(jsonResult({ status: "rollover_requested" }), { expanded: false }, flatTheme, { args: { last_word: "cake was worth it", terminate: true } });
	const rendered = lines(ok, 40).split("\n");
	assert.ok(rendered[0]?.includes("emptying brain · stop"), "the reset has a visible header with stop marker");
	assert.equal(rendered[1], "“cake was worth it”");
	assert.ok(lines(emptyBrainRenderers.renderCall({ terminate: true }, flatTheme)).includes("stop"));
	const refused = emptyBrainRenderers.renderResult(jsonResult({ error: "notesoup is off" }, true), { expanded: false }, flatTheme, { args: {} });
	assert.ok(lines(refused).includes("notesoup is off"), "the refusal reason survives rendering");
});

test("empty_brain wraps styled Unicode and multiline handoffs when resized", () => {
	const styledTheme = {
		...flatTheme,
		fg: (_color: string, text: string) => `\u001b[33m${text}\u001b[39m`,
		italic: (text: string) => `\u001b[3m${text}\u001b[23m`,
	} as Theme;
	const lastWord = `${"界🥣e\u0301".repeat(30)}\nnext step`;
	const component = emptyBrainRenderers.renderResult(jsonResult({ status: "rollover_requested" }), { expanded: false }, styledTheme, { args: { last_word: lastWord } });
	const box = new Box(1, 0);
	box.addChild(component);
	for (const width of [80, 12, 40]) {
		const rendered = box.render(width);
		assert.ok(rendered.every((line) => visibleWidth(line) <= width), `styled output must fit width ${width}`);
		assert.equal(rendered.slice(1).map((line) => stripTerminalSequences(line).trim()).join(""), `“${lastWord.replace("\n", "")}”`);
	}
});

test("empty_brain keeps the divider and handoff within very narrow widths", () => {
	for (const lastWord of [undefined, "resume", "界🥣"]) {
		const component = emptyBrainRenderers.renderResult(jsonResult({ status: "rollover_requested" }), { expanded: false }, flatTheme, { args: { last_word: lastWord } });
		for (const width of [0, 1, 2, 5, 12, 19, 20, 21]) {
			assert.ok(component.render(width).every((line) => visibleWidth(line) <= width), `output must fit width ${width}, last_word=${lastWord}`);
		}
	}
});

test("real policy receipts keep non-default policy and budget warnings visible in collapsed and expanded Pi views", async t => {
	const home = mkdtempSync(join(tmpdir(), "policy-render-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const identity = { home, sessionId: "render", projectKey: "render", agent: "root", model: "test" };
	const context = notesToolContext(identity, home);
	await createNotesStore(identity).write("custom", "seed", { budget: 2, pinned: true });
	const writeArgs = { address: "custom", content: "---\ntitle: ignored\n---\n\n" + "😀".repeat(3), pinned: true, readonly: false };
	const written = receiptResult(await notesWrite.execute(writeArgs, context));
	const updateArgs = { address: "custom", readonly: true, edits: [{ oldText: "😀".repeat(3), newText: "😀".repeat(4) }] };
	const updated = receiptResult(await notesUpdate.execute(updateArgs, context));
	const read = toolResult(await notesRead.execute({ address: "custom", max_chars: 10 }, context));
	assert.equal(written.structuredContent, undefined);
	assert.equal(updated.structuredContent, undefined);
	assert.ok(read.structuredContent);
	for (const expanded of [false, true]) {
		const views = [
			{ component: notesWriteRenderers.renderResult(written, { expanded }, flatTheme, { args: writeArgs }), locked: false, chars: 3 },
			{ component: notesUpdateRenderers.renderResult(updated, { expanded }, flatTheme, { args: updateArgs }), locked: true, chars: 4 },
			{ component: notesReadRenderers.renderResult(read, { expanded }, flatTheme), locked: true, chars: 4 },
		];
		for (const { component, locked, chars } of views) {
			const text = lines(component, 60).replace(/\s+/g, " ");
			assert.ok(text.includes(locked ? "pinned | budget 2 | readonly" : "pinned | budget 2"), `got: ${text}`);
			assert.ok(text.includes(`note body is ${chars} chars (budget 2)`), `warning must report chars and stay visible when expanded=${expanded}`);
		}
		assert.ok(lines(views[0]!.component, 80).includes("3 chars"), "notes_write counts persisted body chars without stripped frontmatter");
	}
});

test("notes_update expanded diff goes through the host's diff renderer", () => {
	initTheme();
	const result = receiptResult(success({ address: "a.md", change_kind: "body" as const, pinned: false, budget: 8192, readonly: false, warnings: [] }), " 1 old\n-2 gone\n+2 here");
	const component = notesUpdateRenderers.renderResult(result, { expanded: true }, flatTheme, { args: { address: "a.md" } });
	const text = lines(component);
	assert.ok(text.includes("a.md"));
	assert.ok(text.includes(" 1 old\n-2 gone\n+2 here"), "expanded updates carry the full host-rendered diff");
});

test("custom message renderers strip forehead prose and style carried user input cleanly", () => {
	initTheme();
	const registered = new Map<string, unknown>();
	registerMessageRenderers({ registerMessageRenderer: (type: string, fn: unknown) => registered.set(type, fn) } as unknown as ExtensionAPI);
	assert.ok(registered.has(RESET_LAST_WORD_TYPE));
	assert.ok(registered.has(CARRIED_INPUT_TYPE));

	const stickyMsg: PiCustomMessage = { role: "custom", customType: RESET_LAST_WORD_TYPE, content: `${LAST_WORD_PREFIX}check the lock file`, display: true, timestamp: 0 };
	const sticky = renderLastWordMessage(stickyMsg, msgOptions, flatTheme);
	const stickyText = lines(sticky, 40);
	assert.ok(stickyText.includes("sticky note") && stickyText.includes("check the lock file"));
	assert.ok(!stickyText.includes("peel a sticky note"), "internal forehead prompt prose is hidden from the human");
	for (const width of [0, 1, 8, 40]) {
		assert.ok(sticky.render(width).every((line) => visibleWidth(line) <= width), `sticky fits width ${width}`);
	}

	const carriedMsg: PiCustomMessage = {
		role: "custom",
		customType: CARRIED_INPUT_TYPE,
		content: [{ type: "text", text: "continue the audit" }, { type: "image", data: "", mimeType: "image/png" }],
		display: true,
		timestamp: 0,
	};
	const carriedText = lines(renderCarriedInputMessage(carriedMsg, msgOptions, flatTheme), 60);
	assert.ok(carriedText.includes("carried") && carriedText.includes("continue the audit") && carriedText.includes("[image]"));
});

test("footer status stays hidden when normal and surfaces only off, cap, dreaming, or low budget", () => {
	assert.equal(formatNotesoupStatus({ enabled: true, remaining: 120_000, lowBudget: false }), undefined);
	assert.equal(formatNotesoupStatus({ enabled: false, remaining: 120_000, lowBudget: false }), "🥣 off");
	assert.equal(formatNotesoupStatus({ enabled: true, cap: 100_000, remaining: 80_000, lowBudget: false }), "🥣 cap 100k");
	assert.equal(formatNotesoupStatus({ enabled: true, dreaming: "notesoup", cap: 100_000, remaining: 18_400, lowBudget: true }), "🥣 dreaming · cap 100k · 18k left");

	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void>>();
	const fakePi = {
		on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => void) => {
			handlers.set(event, [...(handlers.get(event) ?? []), fn]);
		},
	} as unknown as ExtensionAPI;
	let cap: number | undefined;
	const status = registerStatus(fakePi, {
		isEnabled: () => true,
		budgetStatus: () => ({ remaining: 90_000, cap, lowBudget: false }),
		dreamingProject: () => undefined,
	});
	const seen: Array<string | undefined> = [];
	const fakeCtx = { ui: { setStatus: (key: string, text: string | undefined) => { assert.equal(key, NOTESOUP_STATUS_KEY); seen.push(text); } } } as unknown as ExtensionContext;
	handlers.get("session_start")?.[0]?.({}, fakeCtx);
	cap = 100_000;
	status.refresh(fakeCtx);
	assert.deepEqual(seen, [undefined, "🥣 cap 100k"]);
});

test("boot summary entry renderer shows pinned notes, never hides when empty, and reads reset markers", async t => {
	const home = mkdtempSync(join(tmpdir(), "boot-summary-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const identity = { home, sessionId: "boot", projectKey: "boot", agent: "root", model: "test" };
	const store = createNotesStore(identity);
	await store.write("@project/arch.md", "architecture details", { pinned: true, description: "Core design" });
	await store.write("@project/big.md", "中文".repeat(16), { pinned: true, budget: 8 });
	await store.write("@self/CHEATSHEET.md", "规则".repeat(5), { budget: 8 });
	await store.write("@human/CHEATSHEET.md", "human cheatsheet");
	await store.write("@project/regular.md", "not pinned");
	const summary = summarizeBootNotes(await loadNotesSnapshot(identity, Date.now()));
	assert.equal(summary.pinned.length, 4);
	assert.equal(summary.pinned.filter((n) => !n.default).length, 2);
	assert.equal(summary.pinned.find((n) => n.address === "@project/big.md")?.chars, 32);
	assert.equal(summary.indexed, 1);

	const registeredMessages = new Map<string, unknown>();
	const registeredEntries = new Map<string, unknown>();
	registerMessageRenderers({
		registerMessageRenderer: (type: string, fn: unknown) => registeredMessages.set(type, fn),
		registerEntryRenderer: (type: string, fn: unknown) => registeredEntries.set(type, fn),
	} as unknown as ExtensionAPI);
	assert.ok(registeredEntries.has(BOOT_SUMMARY_TYPE));

	const bootEntry: PiCustomEntry = { type: "custom", id: "1", parentId: null, timestamp: "", customType: BOOT_SUMMARY_TYPE, data: summary };
	const collapsed = lines(renderBootSummaryEntry(bootEntry, { ...msgOptions, expanded: false }, flatTheme)!, 100);
	assert.ok(collapsed.includes("🥣 pinned · @project/arch.md, @project/big.md"));
	assert.ok(!collapsed.includes("CHEATSHEET.md"), "default-pinned cheatsheets are omitted from the pinned list");
	assert.ok(collapsed.includes("2 truncated"));
	assert.ok(!collapsed.includes("indexed"), "collapsed line stays focused on pinned notes");

	const expanded = lines(renderBootSummaryEntry(bootEntry, { ...msgOptions, expanded: true }, flatTheme)!, 100);
	assert.ok(expanded.includes("🥣 boot · 2 pinned · 1 indexed"));
	assert.ok(expanded.includes("@project/arch.md · 20 chars — Core design"));
	assert.ok(expanded.includes("@project/big.md · 32 chars · truncated"));
	assert.ok(expanded.includes("truncated default pin: @self/CHEATSHEET.md (10 chars)"));
	assert.ok(!expanded.includes("@human/CHEATSHEET.md"));

	// Only default-pinned cheatsheets present -> still shows `none` cleanly (never hidden).
	const defaultsOnly = { pinned: [{ address: "@self/CHEATSHEET.md", chars: 42, default: true }, { address: "@human/CHEATSHEET.md", chars: 42, default: true }], omittedPinned: [], indexed: 3, unavailable: [] };
	const emptyEntry: PiCustomEntry = { type: "custom", id: "2", parentId: null, timestamp: "", customType: BOOT_SUMMARY_TYPE, data: defaultsOnly };
	assert.equal(lines(renderBootSummaryEntry(emptyEntry, { ...msgOptions, expanded: false }, flatTheme)!, 80).trim(), "🥣 pinned · none");

	// Legacy persisted summaries without `chars` still render without bytes/KB or undefined.
	const legacyEntry: PiCustomEntry = { type: "custom", id: "2b", parentId: null, timestamp: "", customType: BOOT_SUMMARY_TYPE, data: { pinned: [{ address: "@project/old.md", bytes: 2048 }], omittedPinned: [], indexed: 0, unavailable: [] } };
	const legacyExpanded = lines(renderBootSummaryEntry(legacyEntry, { ...msgOptions, expanded: true }, flatTheme)!, 80);
	assert.ok(legacyExpanded.includes("@project/old.md") && !legacyExpanded.includes("KB") && !legacyExpanded.includes("undefined"));

	// Malformed or empty custom entries stay invisible.
	const malformed: PiCustomEntry = { type: "custom", id: "3", parentId: null, timestamp: "", customType: BOOT_SUMMARY_TYPE, data: {} };
	assert.equal(renderBootSummaryEntry(malformed, { ...msgOptions, expanded: false }, flatTheme), undefined);
});
