import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager, SettingsManager, type SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { BOOT_TYPE, CONTINUATION_TYPE, MANUAL_WIPE_TYPE, MARKER_TYPE, RESET_LAST_WORD_TYPE, RESET_MARKER_TYPE } from "../plugins/pi/entries.js";
import { nextHistorySeq } from "../plugins/pi/history.js";
import { buildMarkerDraft, MARKER_INTERVAL } from "../plugins/pi/marker.js";
import { rootWindowId } from "../plugins/pi/window.js";
import { appendText, call, commitTurnEndBoundary, context, installExtensionTestEnvironment, makeExtension, runCommand, runHandlers, sentOf } from "./helpers/extension.js";

const env = installExtensionTestEnvironment("notesoup-marker-test");
test.beforeEach(env.beforeEach);
test.afterEach(env.afterEach);
test.after(env.dispose);

async function beforeAgentStart(
	captured: ReturnType<typeof makeExtension>,
	ctx: ReturnType<typeof context>,
	trigger: { messageType: "user"; prompt: string } | { messageType: "custom"; message: { role: "custom"; customType: string; content: string; display: boolean; timestamp: number } } = {
		messageType: "custom",
		message: { role: "custom", customType: "test/trigger", content: "go", display: false, timestamp: Date.now() },
	},
) {
	const results: unknown[] = [];
	const event = { type: "before_agent_start", systemPromptOptions: { sections: {}, skills: [] }, ...trigger };
	for (const handler of captured.handlers.get("before_agent_start") ?? []) results.push(await handler(event as never, ctx));
	return results;
}

test("marker stamps its own seq at run start once the interval is reached, never mid-turn", async () => {
	assert.equal(MARKER_INTERVAL, 30);
	const sessionManager = bootedManagerWithMessages(MARKER_INTERVAL - 1);
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);

	// Mid-run tool turns never inject a standalone marker message.
	await runHandlers(captured, "turn_start", { type: "turn_start" }, ctx);
	assert.equal(sentOf(captured, MARKER_TYPE).length, 0);

	await beforeAgentStart(captured, ctx);
	const sent = sentOf(captured, MARKER_TYPE);
	assert.equal(sent.length, 1);
	const firstSeq = MARKER_INTERVAL + 1; // boot@1 + (MARKER_INTERVAL - 1) messages -> marker at MARKER_INTERVAL + 1
	assert.deepEqual(sent[0]!.message.details, { seq: firstSeq });
	assert.equal(sent[0]!.message.display, false);
	assert.equal(sent[0]!.options?.triggerTurn, false);
	assert.equal(sent[0]!.message.content, `<notesoup:marker seq="${firstSeq}" />`);
	assert.equal(nextHistorySeq(ctx), firstSeq + 1, "the marker occupies the seq it names");

	// An immediate second run (even a user turn) never stamps a duplicate marker right after a marker.
	await beforeAgentStart(captured, ctx, { messageType: "user", prompt: "immediately after marker" });
	assert.equal(sentOf(captured, MARKER_TYPE).length, 1);

	// The next interval marker lands MARKER_INTERVAL seqs after the last.
	appendText(sessionManager, "user", "x");
	for (let i = 0; i < MARKER_INTERVAL - 2; i++) appendText(sessionManager, "assistant", "y");
	await beforeAgentStart(captured, ctx);
	const all = sentOf(captured, MARKER_TYPE);
	assert.equal(all.length, 2);
	assert.deepEqual(all[1]!.message.details, { seq: firstSeq + MARKER_INTERVAL });
});

test("idle user turns always stamp a marker once the window has conversation, never right after boot", async () => {
	const sessionManager = bootedManagerWithMessages(0);
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);

	// Fresh window right after boot: boot already anchors seq 1.
	await beforeAgentStart(captured, ctx, { messageType: "user", prompt: "first prompt" });
	assert.equal(sentOf(captured, MARKER_TYPE).length, 0);

	// After one turn, the next user turn always gets a marker even well below MARKER_INTERVAL.
	appendText(sessionManager, "user", "first prompt");
	appendText(sessionManager, "assistant", "first reply");
	await beforeAgentStart(captured, ctx, { messageType: "user", prompt: "second prompt" });
	const sent = sentOf(captured, MARKER_TYPE);
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0]!.message.details, { seq: 4 });
	assert.equal(sent[0]!.message.content, '<notesoup:marker seq="4" />');
});

test("unbooted sessions mint lazy boot before markers, and internal wipe triggers skip markers", async () => {
	const unbooted = managerWithMessages(MARKER_INTERVAL);
	const captured = makeExtension(unbooted);
	const ctx = context(unbooted);
	const results = await beforeAgentStart(captured, ctx, { messageType: "user", prompt: "hi" });
	assert.ok(results.some((r) => (r as { message?: { customType?: string } } | undefined)?.message?.customType === BOOT_TYPE));
	assert.equal(sentOf(captured, MARKER_TYPE).length, 0, "lazy boot is not preceded by a stray marker");

	const booted = bootedManagerWithMessages(MARKER_INTERVAL);
	const capturedBooted = makeExtension(booted);
	await beforeAgentStart(capturedBooted, context(booted), {
		messageType: "custom",
		message: { role: "custom", customType: MANUAL_WIPE_TYPE, content: "wipe", display: false, timestamp: Date.now() },
	});
	assert.equal(sentOf(capturedBooted, MARKER_TYPE).length, 0, "internal wipe trigger skips markers");
});

test("turn-end appends a due marker without requesting continuation or duplicating it at run start", async () => {
	const sessionManager = bootedManagerWithMessages(MARKER_INTERVAL - 1);
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	const boundary = await commitTurnEndBoundary(captured, sessionManager, ctx);
	const expectedSeq = MARKER_INTERVAL + 1;
	assert.equal(boundary.continue, false);
	assert.deepEqual(boundary.entries, [{ type: "custom_message", customType: MARKER_TYPE, content: `<notesoup:marker seq="${expectedSeq}" />`, display: false, details: { seq: expectedSeq } }]);
	assert.equal(nextHistorySeq(ctx), expectedSeq + 1);
	await beforeAgentStart(captured, ctx, { messageType: "user", prompt: "next" });
	assert.equal(sentOf(captured, MARKER_TYPE).length, 0, "the committed turn-end marker already anchored this interval and user turn");
});

test("marker seq includes incoming boundary drafts, and a drafted reset or boot suppresses another marker", () => {
	const ctx = context(bootedManagerWithMessages(MARKER_INTERVAL - 2));
	const incoming: SessionBoundaryDraft[] = [{ type: "custom_message", customType: "other/context", content: "context", display: false }];
	assert.deepEqual(buildMarkerDraft(ctx, incoming)?.details, { seq: MARKER_INTERVAL + 1 });
	assert.equal(buildMarkerDraft(ctx, [{ type: "custom", customType: RESET_MARKER_TYPE, data: { windowId: "pcw:new" } }]), undefined);
	assert.equal(buildMarkerDraft(ctx, [{ type: "custom_message", customType: BOOT_TYPE, content: "boot", display: false }]), undefined);
});

test("marker interval follows active branch only while keeping global history seq", () => {
	const sessionManager = bootedManagerWithMessages(10); // boot@1 + 10 messages (seq 2..11)
	const forkPoint = sessionManager.getLeafId()!;
	// Dead sibling branch gets a marker at seq 12.
	sessionManager.appendCustomMessageEntry(MARKER_TYPE, '<notesoup:marker seq="12" />', false, { seq: 12 });
	appendText(sessionManager, "assistant", "dead sibling"); // seq 13
	// Switch back to forkPoint and add 19 active-branch messages (10 + 19 = 29 since boot@1, global seq 14..32).
	sessionManager.branch(forkPoint);
	for (let i = 0; i < MARKER_INTERVAL - 11; i++) appendText(sessionManager, "assistant", `b${i}`);
	const draft = buildMarkerDraft(context(sessionManager));
	assert.ok(draft, "an off-branch sibling marker must not suppress the active branch");
	assert.deepEqual(draft.details, { seq: 1 + 10 + 2 + (MARKER_INTERVAL - 11) + 1 }, "stamped seq stays the global file-wide history address");
});

test("a due tool reset uses its boot instead of inserting a marker in the reset boundary", async () => {
	const sessionManager = bootedManagerWithMessages(MARKER_INTERVAL - 1);
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	await call(captured, "empty_brain", {}, ctx);
	const boundary = await commitTurnEndBoundary(captured, sessionManager, ctx);
	assert.ok(boundary.entries.some((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE));
	assert.equal(boundary.entries.some((entry) => entry.type === "custom_message" && entry.customType === MARKER_TYPE), false);
	await beforeAgentStart(captured, ctx, { messageType: "user", prompt: "fresh" });
	assert.equal(sentOf(captured, MARKER_TYPE).length, 0);
});

test("no marker before the interval on non-user runs", async () => {
	const sessionManager = bootedManagerWithMessages(MARKER_INTERVAL - 2);
	const captured = makeExtension(sessionManager);
	await beforeAgentStart(captured, context(sessionManager));
	assert.equal(sentOf(captured, MARKER_TYPE).length, 0);
});

test("a reset tail awaiting repair blocks markers, and boot anchors the new window's interval", async () => {
	const sessionManager = bootedManagerWithMessages(MARKER_INTERVAL - 1);
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);

	// A marker with neither boot nor continuation still expects repair; stay out of its tail.
	sessionManager.appendCustomEntry(RESET_MARKER_TYPE, { windowId: "pcw:test:w1" });
	await beforeAgentStart(captured, ctx, { messageType: "user", prompt: "hi" });
	assert.equal(sentOf(captured, MARKER_TYPE).length, 0);

	// Boot alone is still an open tail.
	sessionManager.appendCustomMessageEntry(BOOT_TYPE, "boot", false, { windowId: "pcw:test:w1" });
	await beforeAgentStart(captured, ctx, { messageType: "user", prompt: "hi" });
	assert.equal(sentOf(captured, MARKER_TYPE).length, 0);

	// Once the reset tail is closed, boot + continuation (+ optional last word) alone has no conversation yet.
	sessionManager.appendCustomMessageEntry(CONTINUATION_TYPE, "continued", false);
	sessionManager.appendCustomMessageEntry(RESET_LAST_WORD_TYPE, "stickynote", true);
	await beforeAgentStart(captured, ctx, { messageType: "user", prompt: "hi" });
	assert.equal(sentOf(captured, MARKER_TYPE).length, 0);

	for (let i = 0; i < MARKER_INTERVAL - 3; i++) appendText(sessionManager, "assistant", "y");
	await beforeAgentStart(captured, ctx);
	const sent = sentOf(captured, MARKER_TYPE);
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0]!.message.details, { seq: 1 + MARKER_INTERVAL * 2 });
});

test("marker includes brain_capacity as used/usable tokens before wipe, respecting runtime cap", async () => {
	const sessionManager = bootedManagerWithMessages(MARKER_INTERVAL - 1);
	const settings = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 16_384 } });
	const captured = makeExtension(sessionManager, settings);
	const withUsage = (tokens: number | null) => context(sessionManager, undefined, { tokens, contextWindow: 200_000, percent: tokens === null ? null : tokens / 2000 });
	const firstSeq = MARKER_INTERVAL + 1;

	const first = await commitTurnEndBoundary(captured, sessionManager, withUsage(50_000));
	assert.deepEqual(first.entries, [{
		type: "custom_message",
		customType: MARKER_TYPE,
		content: `<notesoup:marker seq="${firstSeq}" brain_capacity="50000/183616" />`,
		display: false,
		details: { seq: firstSeq },
	}]);

	await runCommand(captured, "notesoup", "cap 100k", withUsage(50_000));
	for (let i = 0; i < MARKER_INTERVAL - 1; i++) appendText(sessionManager, "assistant", "y");
	await beforeAgentStart(captured, withUsage(50_000));
	assert.equal(sentOf(captured, MARKER_TYPE).at(-1)?.message.content, `<notesoup:marker seq="${firstSeq + MARKER_INTERVAL}" brain_capacity="50000/83616" />`);

	for (let i = 0; i < MARKER_INTERVAL - 1; i++) appendText(sessionManager, "assistant", "z");
	await beforeAgentStart(captured, withUsage(null));
	assert.equal(sentOf(captured, MARKER_TYPE).at(-1)?.message.content, `<notesoup:marker seq="${firstSeq + MARKER_INTERVAL * 2}" />`);
});

test("notesoup off silences the odometer", async () => {
	const sessionManager = bootedManagerWithMessages(MARKER_INTERVAL - 1);
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	await runCommand(captured, "notesoup", "off", ctx);
	await beforeAgentStart(captured, ctx, { messageType: "user", prompt: "hi" });
	const boundary = await commitTurnEndBoundary(captured, sessionManager, ctx);
	assert.equal(boundary.entries.length, 0);
	assert.equal(sentOf(captured, MARKER_TYPE).length, 0);
});

function managerWithMessages(count: number) {
	const sessionManager = SessionManager.inMemory("/private/tmp/notesoup-marker-test");
	for (let i = 0; i < count; i++) appendText(sessionManager, i % 2 === 0 ? "user" : "assistant", `m${i}`);
	return sessionManager;
}

function bootedManagerWithMessages(count: number) {
	const sessionManager = SessionManager.inMemory("/private/tmp/notesoup-marker-test");
	sessionManager.appendCustomMessageEntry(BOOT_TYPE, "seed boot", false, { windowId: rootWindowId(sessionManager.getSessionId()) });
	for (let i = 0; i < count; i++) appendText(sessionManager, i % 2 === 0 ? "user" : "assistant", `m${i}`);
	return sessionManager;
}
