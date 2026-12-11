import { resetBoundaryCommitted } from "../plugins/pi/reset/committed.js";
import { inspectResetTail } from "../plugins/pi/reset/artifacts.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { historyFromSession } from "../plugins/pi/history.js";
import { BOOT_TYPE, MARKER_TYPE, RESET_MARKER_TYPE, WARNING_TYPE } from "../plugins/pi/entries.js";
import { MAPS_BLOCK, NOTES_PROTOCOL_OPEN_TAG, WINDOW_IDENTITY_CLOSE_TAG, WINDOW_IDENTITY_OPEN_TAG } from "../src/boot/text.js";
import { NOTESOUP_TOOL_NAMES, rootWindowId } from "../plugins/pi/window.js";
import { FORCED_CONTINUATIONS, NORMAL_CONTINUATIONS } from "../src/budget/text.js";
import { listNotes, physicalPath } from "./helpers/notes.js";
import { CONTINUATION_TYPE, MANUAL_WIPE_TYPE } from "../plugins/pi/entries.js";
import {
	appendText,
	assertBootHistory,
	call,
	commitTurnEndBoundary,
	context,
	explicitBoot,
	makeExtension,
	manager,
	noticesOf,
	resultJson,
	resultText,
	runContextHook,
	runContextWithSystemHook,
	runHandlers,
	runManualCompact,
	runBeforeAgentStart,
	runCommand,
	runInput,
	sentOf,
} from "./helpers/extension.js";
import { installExtensionTestHooks } from "./helpers/extension-test-environment.js";

const testEnvironment = installExtensionTestHooks("notesoup-integration");

test("custom reset marker removes old provider context while history remains searchable", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	const oldUserId = appendText(sessionManager, "user", "OLD-UNIQUE-TRANSCRIPT needle");
	appendText(sessionManager, "assistant", "I will use a tool");
	const toolResultId = appendText(sessionManager, "toolResult", "tool result safely recorded");
	await call(captured, "empty_brain", {}, ctx);
	const boundary = await commitTurnEndBoundary(captured, sessionManager, ctx);
	assert.equal(boundary.continue, true);
	const branch = sessionManager.getBranch();
	const marker = branch.find((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE);
	assert.ok(marker && marker.type === "custom");
	const checkpoint = branch.find((entry) => entry.type === "compaction");
	assert.ok(checkpoint && checkpoint.type === "compaction", "reset persists a native retain-none checkpoint");
	assert.equal(checkpoint.parentId, toolResultId, "checkpoint follows the completed tool result");
	assert.equal(checkpoint.summary, "");
	assert.equal(checkpoint.firstKeptEntryId, checkpoint.id);
	assert.equal(marker.parentId, checkpoint.id, "marker follows the native checkpoint");
	assert.deepEqual(Object.keys(marker.data as object), ["windowId", "origin"]);
	assert.equal((marker.data as { origin?: string }).origin, "normal", "an explicit tool wipe records the model's own call as the origin");
	const projected = await runContextWithSystemHook(captured, ctx, sessionManager.buildSessionContext().messages);
	const providerText = JSON.stringify(projected?.messages ?? []);
	assert.equal(providerText.includes("OLD-UNIQUE-TRANSCRIPT"), false);
	assert.equal(providerText.includes(WINDOW_IDENTITY_OPEN_TAG), true);
	assert.equal(providerText.includes(RESET_MARKER_TYPE), false, "plain reset state never reaches the provider");

	const projection = historyFromSession(ctx);
	const windows = projection.windows;
	assert.equal(windows.length, 2);
	const oldWindow = windows[0]?.windowId;
	assert.ok(oldWindow);
	const oldSeq = windows[0]?.items.find((item) => item.text.includes("OLD-UNIQUE-TRANSCRIPT"))?.seq;
	assert.ok(oldSeq);
	const read = resultText(await call(captured, "history_read", { seq: oldSeq }, ctx));
	assert.match(read, /OLD-UNIQUE-TRANSCRIPT/);
	const found = resultText(await call(captured, "history_search", { query: "needle" }, ctx));
	assert.match(found, new RegExp(`seq ${oldSeq} \\| user`));
	assert.match(found, /\bneedle\b/);
});

test("a checkpoint-backed reset projects from its boot and drops the empty compaction wrapper", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	appendText(sessionManager, "user", "before the reset");
	await call(captured, "empty_brain", {}, ctx);
	assert.equal((await commitTurnEndBoundary(captured, sessionManager, ctx)).continue, true);

	// Pi projects the empty retain-none checkpoint into a compactionSummary that precedes the boot.
	const sessionMessages = sessionManager.buildSessionProjection().messages;
	const wrapperIndex = sessionMessages.findIndex((message) => message.role === "compactionSummary");
	const bootIndex = sessionMessages.findIndex((message) => message.role === "custom" && message.customType === BOOT_TYPE);
	assert.ok(wrapperIndex >= 0 && wrapperIndex < bootIndex, "the empty wrapper sits before the boot");

	const projected = await runContextWithSystemHook(captured, ctx, [
		{ role: "system", content: "SYSTEM HEAD", timestamp: 0 },
		...sessionMessages,
	]);
	const messages = (projected?.messages ?? []) as Array<{ role?: string; content?: unknown; customType?: string }>;
	assert.equal(messages[0]?.role, "system", "the leading system message survives");
	assert.equal(messages[0]?.role === "system" ? messages[0].content : undefined, "SYSTEM HEAD");
	const first = messages[1];
	assert.ok(first?.role === "custom", "the window starts at its boot");
	assert.equal(first.customType, BOOT_TYPE);
	assert.equal(messages.some((message) => message.role === "compactionSummary"), false, "the empty checkpoint wrapper never reaches the provider");
});

test("the root boot and reset boot carry durable window identity", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	appendText(sessionManager, "user", "task before reset");
	appendText(sessionManager, "assistant", "working");
	await call(captured, "notes_write", { address: "decisions.md", content: "use terra" }, ctx);

	// Root windows boot lazily: startup alone writes nothing, the first input does.
	await runHandlers(captured, "session_start", { reason: "startup" }, ctx);
	assert.equal(captured.sent.length, 0, "session_start never builds a root boot");
	await runInput(captured, ctx);
	assert.equal(captured.sent.length, 1);
	const rootBoot = captured.sent[0];
	assert.equal(rootBoot?.message.customType, BOOT_TYPE);
	assert.equal(rootBoot?.message.display, false, "boot block stays out of the TUI");
	assert.equal(rootBoot?.options?.triggerTurn, false);
	assert.equal(noticesOf(ctx).length, 0, "initial boot is silent");
	await runHandlers(captured, "session_start", { reason: "reload" }, ctx);
	await runInput(captured, ctx);
	assert.equal(captured.sent.length, 1, "reload never duplicates the existing root boot");
	assert.equal(noticesOf(ctx).length, 0, "reload is silent");
	assert.deepEqual(rootBoot?.message.details, { windowId: `pcw:${sessionManager.getSessionId().slice(0, 8)}:root` });
	const rootText = typeof rootBoot?.message.content === "string" ? rootBoot.message.content : "";
	assert.ok(rootText.startsWith(WINDOW_IDENTITY_OPEN_TAG), "root block omits the reset line");
	assert.equal(rootText.includes(NORMAL_CONTINUATIONS[0]!), false, "root startup carries no reset handoff");
	assertBootHistory(rootText, historyFromSession(ctx));
	assert.ok(rootText.includes("decisions.md"));
	const decisionsMeta = (await listNotes(ctx)).find((row) => row.path === "decisions.md")?.meta;
	assert.ok(decisionsMeta);
	assert.match(rootText, /decisions\.md · (?:just now|\d+s ago)/, "boot note metadata carries a relative update time");
	assert.equal(rootText.includes(NOTES_PROTOCOL_OPEN_TAG), false, "fixed teaching is not part of the user boot");
	assert.equal(rootText.includes(MAPS_BLOCK), false);

	// Reset: the marker and boot are committed together at the turn boundary.
	await call(captured, "empty_brain", {}, ctx);
	assert.equal(noticesOf(ctx).length, 0, "requesting a reset does not announce success");
	const boundary = await commitTurnEndBoundary(captured, sessionManager, ctx);
	assert.equal(boundary.continue, true);
	await runHandlers(captured, "turn_start", {}, ctx);
	await runHandlers(captured, "agent_settled", {}, ctx);
	assert.deepEqual(noticesOf(ctx), [], "normal reset completion stays silent");
	const entries = sessionManager.getBranch();
	const marker = entries.find((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE);
	assert.ok(marker && marker.type === "custom");
	const resetWindowId = (marker.data as { windowId: string }).windowId;
	const resetBoot = entries.find((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE && entry.details && typeof entry.details === "object" && (entry.details as { windowId?: unknown }).windowId === resetWindowId);
	assert.ok(resetBoot && resetBoot.type === "custom_message");
	assert.equal((resetBoot.details as { windowId: string }).windowId, (marker.data as { windowId: string }).windowId);
	assertBootHistory(String(resetBoot.content), historyFromSession(ctx));
	assert.equal(String(resetBoot.content).includes(NOTES_PROTOCOL_OPEN_TAG), false);
	const continuation = entries.find((entry) => entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE);
	assert.ok(continuation && continuation.type === "custom_message" && continuation.display === false, "the resumed run is represented by one hidden continuation");
	assert.ok(NORMAL_CONTINUATIONS.includes(String(continuation.content)), "a tool-requested reset draws the normal handoff");
});

test("resuming old root/reset boots removes only top-level teaching in projection, preserving notes and raw history", async () => {
	for (const reset of [false, true]) {
		const sm = manager(), captured = makeExtension(sm), ctx = context(sm);
		const noteBody = `Quoted teaching is notes data:\n${NOTES_PROTOCOL_OPEN_TAG}\nkeep this note's protocol quote\n</notesoup:notes_protocol>\n${MAPS_BLOCK}`;
		await call(captured, "notes_write", { address: "MAP.md", content: noteBody }, ctx);
		const windowId = reset ? "pcw:resume:legacy" : rootWindowId(sm.getSessionId());
		if (reset) sm.appendCustomEntry(RESET_MARKER_TYPE, { windowId });
		const oldBoot = await explicitBoot(ctx, windowId, undefined);
		sm.appendCustomMessageEntry(BOOT_TYPE, oldBoot, false, { windowId });
		appendText(sm, "user", oldBoot); // An ordinary user's identical quoted block is not a boot.
		const before = sm.getBranch();
		const expected = oldBoot.slice(0, oldBoot.indexOf(WINDOW_IDENTITY_CLOSE_TAG) + WINDOW_IDENTITY_CLOSE_TAG.length) + "\n\n" + oldBoot.slice(oldBoot.indexOf("YOUR NOTES\n"));
		const projected = await runContextWithSystemHook(captured, ctx, [{ role: "system", content: "REAL SYSTEM", timestamp: 0 }, ...sm.buildSessionProjection().messages]);
		const messages = projected?.messages as AgentMessage[];
		const boot = messages.find((message) => message.role === "custom" && message.customType === BOOT_TYPE);
		assert.equal(boot?.role === "custom" ? boot.content : undefined, expected);
		assert.ok(messages.some((message) => message.role === "user" && JSON.stringify(message.content) === JSON.stringify([{ type: "text", text: oldBoot }])), "ordinary user content is not rewritten");
		assert.deepEqual(sm.getBranch(), before, "projection never migrates or edits the persisted boot/history");
		const persisted = sm.getBranch().find((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE);
		assert.equal(persisted?.type === "custom_message" ? persisted.content : undefined, oldBoot);
	}
});

test("an empty root boot starts at the first projected seq", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	await runHandlers(captured, "session_start", { reason: "startup" }, ctx);
	await runInput(captured, ctx);
	const body = String(captured.sent[0]?.message.content);
	const projection = historyFromSession(ctx);
	assert.equal(projection.windows.length, 1);
	assert.equal(projection.windows[0]!.items[0]!.seq, 1);
	assertBootHistory(body, projection);
});

test("boot ranges include tool-call slots and both completed reset checkpoints", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	await runHandlers(captured, "session_start", { reason: "startup" }, ctx);
	await runInput(captured, ctx);
	appendText(sessionManager, "user", "before tools");
	sessionManager.appendMessage({
		role: "assistant",
		content: [
			{ type: "toolCall", id: "boot-call-1", name: "read", arguments: { path: "one" } },
			{ type: "toolCall", id: "boot-call-2", name: "read", arguments: { path: "two" } },
		],
		stopReason: "toolUse",
		timestamp: Date.now(),
	} as unknown as Parameters<typeof sessionManager.appendMessage>[0]);
	for (const id of ["boot-call-1", "boot-call-2"]) {
		sessionManager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: id }], isError: false, timestamp: Date.now() });
	}
	for (let reset = 0; reset < 2; reset++) {
		await call(captured, "empty_brain", {}, ctx);
		await commitTurnEndBoundary(captured, sessionManager, ctx);
		const boot = sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE).at(-1);
		assert.ok(boot?.type === "custom_message");
		const projection = historyFromSession(ctx);
		assertBootHistory(String(boot.content), projection);
		assert.equal(projection.pairedResults.size, 2, "paired results still occupy seq slots");
		for (let index = 0; index < projection.windows.length - 1; index++) {
			const old = projection.windows[index]!;
			assert.equal(Math.max(...old.items.map((item) => item.seq)), projection.windows[index + 1]!.items[0]!.seq - 1);
		}
	}
});

test("a boot beyond three windows shows only root, the previous window, and the current one", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	await runHandlers(captured, "session_start", { reason: "startup" }, ctx);
	await runInput(captured, ctx);
	for (let round = 0; round < 4; round++) {
		appendText(sessionManager, "user", `work before reset ${round}`);
		await call(captured, "empty_brain", {}, ctx);
		await commitTurnEndBoundary(captured, sessionManager, ctx);
	}
	const projection = historyFromSession(ctx);
	assert.equal(projection.windows.length, 5);
	const boot = sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE).at(-1);
	assert.ok(boot?.type === "custom_message");
	const identity = String(boot.content).split(WINDOW_IDENTITY_CLOSE_TAG)[0]!;
	assertBootHistory(String(boot.content), projection);
	// The block is rewritten once per window, so naming every old window would repeat the whole
	// history every time. The omitted middle windows stay reachable through history_*.
	const named = [...identity.matchAll(/^[├└]─ (\S+)/gm)].map((line) => line[1]);
	assert.deepEqual(named, ["root", projection.windows.at(-2)!.windowId.slice(-8), projection.windows.at(-1)!.windowId.slice(-8)]);
	assert.equal(identity.includes(projection.windows[1]!.windowId.slice(-8)), false, "an old middle window is not listed");
});

test("an aborted async boot repair emits no boot, continuation, or incomplete-notes notice", async () => {
	const notesHome = process.env.NOTESOUP_HOME;
	assert.ok(notesHome);
	rmSync(notesHome, { recursive: true, force: true });
	writeFileSync(notesHome, "not a directory");
	const sessionManager = manager();
	const windowId = "pcw:aborted-boot-repair";
	sessionManager.appendCustomEntry(RESET_MARKER_TYPE, { windowId });
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	const controller = new AbortController();
	ctx.signal = controller.signal;
	const sessionStart = captured.handlers.get("session_start")?.[0];
	assert.ok(sessionStart);
	const pending = sessionStart({ reason: "startup" } as never, ctx);
	controller.abort();
	await pending;

	assert.equal(captured.sent.length, 0, "aborted snapshot work cannot append the reset boot or continuation");
	assert.equal(noticesOf(ctx).length, 0, "aborted snapshot work cannot notify");
	assert.equal(sessionManager.getBranch().some((entry) => entry.type === "custom_message" && [BOOT_TYPE, CONTINUATION_TYPE].includes(entry.customType)), false);
});

test("a marker tail with only metadata repairs its missing boot and continuation without moving the boundary", async () => {
	const sessionManager = manager(true);
	const windowId = "pcw:metadata-tail";
	const markerId = sessionManager.appendCustomEntry(RESET_MARKER_TYPE, { windowId });
	const modelChangeId = sessionManager.appendModelChange("openai", "scripted-model");
	sessionManager.appendThinkingLevelChange("low");
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);

	await runHandlers(captured, "session_start", { reason: "startup" }, ctx);
	const branch = sessionManager.getBranch();
	const markerIndex = branch.findIndex((entry) => entry.id === markerId);
	const bootEntries = branch.filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE && entry.details && typeof entry.details === "object" && (entry.details as { windowId?: unknown }).windowId === windowId);
	const continuationEntries = branch.filter((entry) => entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE);
	assert.equal(bootEntries.length, 1, "an incomplete marker tail gets one repaired boot");
	assert.equal(continuationEntries.length, 1, "the same repair completes the missing continuation");
	assert.ok(branch.findIndex((entry) => entry.id === modelChangeId) > markerIndex, "metadata remains after the marker");
	assert.ok(branch.findIndex((entry) => entry.id === bootEntries[0]?.id) > markerIndex, "the repaired boot remains in the marked window");
	assert.ok(branch.findIndex((entry) => entry.id === continuationEntries[0]?.id) > branch.findIndex((entry) => entry.id === bootEntries[0]?.id), "the continuation follows its boot");
	assert.equal(captured.sent.length, 2, "repair emits only the missing boot and continuation, without a model turn");
	assert.equal(captured.sent[0]?.message.customType, BOOT_TYPE);
	const repairedIdentity = String(captured.sent[0]?.message.content).split(WINDOW_IDENTITY_CLOSE_TAG)[0]!;
	const branches = [...repairedIdentity.matchAll(/^[├└]─ (\S+)(.*)$/gm)];
	assert.deepEqual(branches.map((line) => line[1]), ["root", "metadata-tail"]);
	assert.equal(branches.some((line) => /\d+–/.test(line[2]!)), false, "repair must not invent seq ranges");
	assert.equal(captured.sent[1]?.message.customType, CONTINUATION_TYPE);
	assert.equal(noticesOf(ctx).length, 0, "repairing a reset tail is not a new reset");
});

test("a bare marker tail repairs the full ordered reset shape", async () => {
	const sessionManager = manager(true);
	const windowId = "pcw:bare-marker";
	const markerId = sessionManager.appendCustomEntry(RESET_MARKER_TYPE, { windowId });
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);

	await runHandlers(captured, "session_start", { reason: "startup" }, ctx);
	assert.equal(captured.sent.length, 2, "a bare marker emits a boot and a continuation");
	const branch = sessionManager.getBranch();
	const markerIndex = branch.findIndex((entry) => entry.id === markerId);
	const bootIndex = branch.findIndex((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE && (entry.details as { windowId?: string } | undefined)?.windowId === windowId);
	const continuationIndex = branch.findIndex((entry) => entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE);
	assert.ok(bootIndex > markerIndex, "the repaired boot follows its marker");
	assert.ok(continuationIndex > bootIndex, "the repaired continuation follows its boot");
});

test("a marker tail that already carries a boot repairs only its missing continuation, once", async () => {
	const sessionManager = manager(true);
	const windowId = "pcw:missing-continuation";
	const markerId = sessionManager.appendCustomEntry(RESET_MARKER_TYPE, { windowId });
	sessionManager.appendModelChange("openai", "scripted-model");
	sessionManager.appendCustomMessageEntry(BOOT_TYPE, "already-persisted boot", false, { windowId });
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);

	await runHandlers(captured, "session_start", { reason: "startup" }, ctx);
	assert.equal(captured.sent.length, 1, "only the missing continuation is emitted");
	assert.equal(captured.sent[0]?.message.customType, CONTINUATION_TYPE);
	assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE).length, 1, "the existing boot is never duplicated");
	assert.ok(sessionManager.getBranch().findIndex((entry) => entry.id === markerId) >= 0);

	await runHandlers(captured, "session_start", { reason: "reload" }, ctx);
	assert.equal(captured.sent.length, 1, "a complete reset tail is idempotent");
	assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE).length, 1);
});

test("repair draws a missing continuation from its marker's pool and never replaces a persisted one", async () => {
	const random = Math.random;
	Math.random = () => 0;
	try {
		const forced = manager(true);
		forced.appendCustomEntry(RESET_MARKER_TYPE, { windowId: "pcw:forced-tail", origin: "forced" });
		const forcedCapture = makeExtension(forced);
		await runHandlers(forcedCapture, "session_start", { reason: "startup" }, context(forced));
		const repaired = forced.getBranch().find((entry) => entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE);
		assert.ok(repaired?.type === "custom_message");
		assert.equal(repaired.content, FORCED_CONTINUATIONS[0], "a repaired tail uses the origin its marker recorded");

		const legacy = manager(true);
		legacy.appendCustomEntry(RESET_MARKER_TYPE, { windowId: "pcw:legacy-tail" });
		const legacyCapture = makeExtension(legacy);
		await runHandlers(legacyCapture, "session_start", { reason: "startup" }, context(legacy));
		const legacyRepair = legacy.getBranch().find((entry) => entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE);
		assert.ok(legacyRepair?.type === "custom_message");
		assert.equal(legacyRepair.content, NORMAL_CONTINUATIONS[0], "a marker written before the fact defaults to normal");

		const kept = manager(true);
		kept.appendCustomEntry(RESET_MARKER_TYPE, { windowId: "pcw:kept-tail", origin: "forced" });
		kept.appendCustomMessageEntry(BOOT_TYPE, "already-persisted boot", false, { windowId: "pcw:kept-tail" });
		kept.appendCustomMessageEntry(CONTINUATION_TYPE, NORMAL_CONTINUATIONS[1]!, false);
		const keptCapture = makeExtension(kept);
		await runHandlers(keptCapture, "session_start", { reason: "reload" }, context(kept));
		assert.equal(keptCapture.sent.length, 0, "a complete tail is never touched");
		const persisted = kept.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE);
		assert.equal(persisted.length, 1);
		assert.equal((persisted[0] as { content?: string }).content, NORMAL_CONTINUATIONS[1], "an existing handoff is never redrawn, even when its marker disagrees");
	} finally {
		Math.random = random;
	}
});

test("a marker tail followed by real conversation is never repaired", async () => {
	const sessionManager = manager(true);
	const windowId = "pcw:unsafe-tail";
	sessionManager.appendCustomEntry(RESET_MARKER_TYPE, { windowId });
	appendText(sessionManager, "user", "post-marker work that must not be pushed behind a late boot");
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);

	await runHandlers(captured, "session_start", { reason: "startup" }, ctx);
	assert.equal(captured.sent.length, 0, "an unsafe marker tail emits nothing");
	assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE).length, 0, "no boot is appended after real work");
	assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === CONTINUATION_TYPE).length, 0, "no continuation is appended after real work");
});

test("off preserves an existing reset window before compaction, allows native compaction, and lets re-enabling re-boot cleanly", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	appendText(sessionManager, "user", "old context must stay hidden");
	const windowId = "pcw:test:existing";
	sessionManager.appendCompaction("", null, 0);
	sessionManager.appendCustomEntry(RESET_MARKER_TYPE, { windowId });
	sessionManager.appendCustomMessageEntry(BOOT_TYPE, "fresh boot", false, { windowId });
	sessionManager.appendCustomMessageEntry(WARNING_TYPE, "old warning", false);
	appendText(sessionManager, "user", "post-reset message");
	await runCommand(captured, "notesoup", "off", ctx);

	const before = await runManualCompact(captured, ctx);
	assert.equal(before, undefined, "off hands manual/auto compaction back to native Pi");
	const beforeCompact = await runContextWithSystemHook(captured, ctx, sessionManager.buildSessionProjection().messages);
	const beforeMessages = (beforeCompact?.messages ?? []) as AgentMessage[];
	assert.equal(JSON.stringify(beforeMessages).includes("old context must stay hidden"), false);
	assert.equal(beforeMessages.some((m) => m.role === "compactionSummary"), false, "empty reset wrapper stays hidden before native compaction");
	assert.equal(historyFromSession(ctx).windows.at(-1)?.windowId, windowId);

	// Native compaction runs while off and compacts away the old boot and warning.
	const keptId = appendText(sessionManager, "user", "kept after native compact");
	sessionManager.appendCompaction("NATIVE_COMPACT_SUMMARY", keptId, 12_000);
	appendText(sessionManager, "user", "after native compact");
	const afterCompactOff = await runContextWithSystemHook(captured, ctx, sessionManager.buildSessionProjection().messages);
	const offJson = JSON.stringify(afterCompactOff?.messages ?? []);
	assert.ok(offJson.includes("NATIVE_COMPACT_SUMMARY"), "native compaction summary reaches the model while off");
	assert.ok(offJson.includes("kept after native compact"));
	assert.equal(offJson.includes("old context must stay hidden"), false);
	assert.equal(historyFromSession(ctx).windows.at(-1)?.windowId, windowId);

	// Re-enabling notesoup after native compaction lazily re-boots for the current window and resets warning eligibility.
	await runCommand(captured, "notesoup", "on", ctx);
	const started = await runBeforeAgentStart(captured, ctx);
	const bootMsg = started.result?.message as { customType?: string; content?: string; details?: { windowId?: string } } | undefined;
	assert.equal(bootMsg?.customType, BOOT_TYPE, "re-enabling after native compaction injects a fresh boot");
	assert.deepEqual(bootMsg?.details, { windowId }, "the fresh boot stays on the branch's logical window");
	sessionManager.appendCustomMessageEntry(BOOT_TYPE, bootMsg!.content!, false, bootMsg!.details);
	const afterCompactOn = await runContextWithSystemHook(captured, ctx, sessionManager.buildSessionProjection().messages);
	const onMessages = (afterCompactOn?.messages ?? []) as AgentMessage[];
	const onJson = JSON.stringify(onMessages);
	assert.ok(onJson.includes("NATIVE_COMPACT_SUMMARY"), "re-enabling notesoup preserves the native compaction summary");
	assert.equal(onMessages.some((m) => m.role === "custom" && m.customType === BOOT_TYPE), true);
	const low = context(sessionManager, undefined, { tokens: 170_000, contextWindow: 200_000, percent: 85 });
	const budgetHook = await runContextHook(captured, low);
	const budgetMessages = (budgetHook?.messages ?? []) as AgentMessage[];
	assert.equal(budgetMessages.some((m) => m.role === "custom" && m.customType === WARNING_TYPE), true, "warning eligibility resets after native compaction");
});

test("native compaction that retains an earlier reset boot does not slice away the native summary", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	const windowId = "pcw:test:retained-boot";
	sessionManager.appendCompaction("", null, 0);
	sessionManager.appendCustomEntry(RESET_MARKER_TYPE, { windowId });
	const bootId = sessionManager.appendCustomMessageEntry(BOOT_TYPE, "retained boot", false, { windowId });
	appendText(sessionManager, "user", "kept user turn");
	await runCommand(captured, "notesoup", "off", ctx);
	sessionManager.appendCompaction("RETAINED_BOOT_NATIVE_SUMMARY", bootId, 12_000);

	const projectedOff = await runContextWithSystemHook(captured, ctx, sessionManager.buildSessionProjection().messages);
	const offMessages = (projectedOff?.messages ?? []) as AgentMessage[];
	assert.ok(JSON.stringify(offMessages).includes("RETAINED_BOOT_NATIVE_SUMMARY"));
	assert.equal(offMessages.some((m) => m.role === "custom" && m.customType === BOOT_TYPE), false, "retained boot stays stripped while off");

	await runCommand(captured, "notesoup", "on", ctx);
	const started = await runBeforeAgentStart(captured, ctx);
	assert.equal(started.result, undefined, "retained boot is reused without emitting a duplicate");
	const projectedOn = await runContextWithSystemHook(captured, ctx, sessionManager.buildSessionProjection().messages);
	const onMessages = (projectedOn?.messages ?? []) as AgentMessage[];
	assert.ok(JSON.stringify(onMessages).includes("RETAINED_BOOT_NATIVE_SUMMARY"));
	assert.equal(onMessages.some((m) => m.role === "custom" && m.customType === BOOT_TYPE), true);
});

test("empty_brain uses one turn boundary and never calls ctx.compact", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager, () => assert.fail("ctx.compact must not be used"));
	appendText(sessionManager, "user", "enough history for the boundary test");
	const result = resultJson<{ status?: string }>(await call(captured, "empty_brain", {}, ctx));
	assert.ok(result.status);
	const boundary = await commitTurnEndBoundary(captured, sessionManager, ctx);
	assert.equal(boundary.continue, true);
	assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE).length, 1);
	assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === BOOT_TYPE && entry.details && typeof entry.details === "object" && "windowId" in entry.details).length, 1);
});

test("/empty waits out non-agent busy work before starting its single-turn request", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const cmd = captured.commands.get("empty");
	assert.ok(cmd);
	let waits = 0;
	const ctx = Object.assign(context(sessionManager, undefined, undefined, false), {
		signal: undefined,
		waitForIdle: async () => { waits++; },
	});
	await cmd.handler("", ctx as unknown as Parameters<typeof cmd.handler>[1]);
	assert.equal(waits, 1);
	assert.equal(captured.sent.length, 1);
	assert.equal(captured.sent[0]?.options?.triggerTurn, true);
});

test("notesoup command toggles future work, /empty schedules a turn-end reset, and /compact remains disabled", async () => {
	const sessionManager = manager();
	appendText(sessionManager, "user", "hello");
	const captured = makeExtension(sessionManager);
	const low = context(sessionManager, undefined, { tokens: 170_000, contextWindow: 200_000, percent: 85 });

	// On by default: the first input persists the root boot block.
	await runHandlers(captured, "session_start", { reason: "startup" }, low);
	assert.equal(captured.sent.length, 0, "startup alone is lazy");
	await runInput(captured, low);
	assert.equal(captured.sent.length, 1);
	assert.equal(captured.sent[0]?.message.customType, BOOT_TYPE);

	let notices = await runCommand(captured, "notesoup", "off", low);
	assert.equal(await runContextHook(captured, low), undefined, "no warning while off");
	assert.equal(sentOf(captured, WARNING_TYPE).length, 0, "no warning persisted while off");
	await runHandlers(captured, "session_start", { reason: "startup" }, low);
	await runInput(captured, low);
	assert.equal(captured.sent.length, 1, "no new boot block is persisted while off");
	const offResultRaw = await call(captured, "empty_brain", {}, low);
	assert.equal(offResultRaw.isError, true, "a refusal is a failed tool call, not a successful answer");

	notices = await runCommand(captured, "notesoup", "on", low);
	notices = await runCommand(captured, "empty", "", low);
	assert.equal(notices.length, 1, "the command acknowledges the reset request");
	assert.equal(captured.sent.length, 2, "the command persists one hidden warning after the startup boot");
	assert.equal(captured.sent[1]?.options?.triggerTurn, true, "the manual checkpoint prompt starts an ordinary agent turn");
	assert.equal(captured.sent[1]?.message.customType, MANUAL_WIPE_TYPE);
	assert.equal(captured.sent[1]?.message.display, false);
	assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE).length, 0, "no reset is claimed until close-out completes");
	const markerContext = await runManualCompact(captured, low);
	assert.deepEqual(markerContext, { cancel: true }, "/compact is canceled while context windows are enabled");
	const projected = await runContextWithSystemHook(captured, low, sessionManager.buildSessionContext().messages);
	assert.equal(JSON.stringify(projected?.messages ?? []).includes("hello"), true, "the old window remains active until the close-out commits");

	notices = await runCommand(captured, "notesoup", "maybe", low);
	assert.equal(notices[0]?.type, "error", "unknown argument rejected");

	// Bare command reports current state without changing it.
	notices = await runCommand(captured, "notesoup", "", low);
	assert.match(notices[0]?.message ?? "", /on/);
});


test("only forced resets notify, once and after their durable boundary commits", async () => {
	for (const forced of [false, true]) {
		const sessionManager = manager();
		const captured = makeExtension(sessionManager);
		const ctx = forced ? context(sessionManager, undefined, { tokens: 199_000, contextWindow: 200_000, percent: 99.5 }) : context(sessionManager);
		const severities: unknown[] = [];
		ctx.ui.notify = (_message, severity) => {
			const marker = sessionManager.getBranch().filter(entry => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE).at(-1);
			assert.ok(marker?.type === "custom");
			assert.ok(resetBoundaryCommitted(ctx, marker.id, (marker.data as { windowId: string }).windowId));
			severities.push(severity);
		};
		if (!forced) await call(captured, "empty_brain", {}, ctx);
		await commitTurnEndBoundary(captured, sessionManager, ctx, forced ? { stopReason: "toolUse" } : undefined);
		await runHandlers(captured, "agent_settled", {}, ctx);
		await runHandlers(captured, "agent_settled", {}, ctx);
		assert.deepEqual(severities, forced ? ["warning"] : []);
	}
});

test("committed reset confirmation survives later work while repair refuses that suffix", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	await call(captured, "empty_brain", {}, ctx);
	await commitTurnEndBoundary(captured, sessionManager, ctx);
	const marker = sessionManager.getBranch().find((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE);
	assert.ok(marker && marker.type === "custom");
	const windowId = (marker.data as { windowId: string }).windowId;
	assert.equal(resetBoundaryCommitted(ctx, marker.id, windowId), true);
	appendText(sessionManager, "user", "work after the completed boundary");
	assert.equal(inspectResetTail(ctx, marker.id, windowId), undefined, "conversation refuses suffix repair");
	assert.equal(resetBoundaryCommitted(ctx, marker.id, windowId), true, "later work does not undo a committed native boundary");
	await runHandlers(captured, "agent_settled", {}, ctx);
	await runHandlers(captured, "turn_start", {}, ctx);
	assert.equal(resetBoundaryCommitted(ctx, marker.id, "wrong-window"), false);

	const partial = manager();
	const partialCtx = context(partial);
	const partialMarker = partial.appendCustomEntry(RESET_MARKER_TYPE, { windowId });
	partial.appendCustomMessageEntry(BOOT_TYPE, "boot", false, { windowId });
	partial.appendCustomMessageEntry(CONTINUATION_TYPE, "continuation", false);
	assert.equal(resetBoundaryCommitted(partialCtx, partialMarker, windowId), false, "a bare legacy marker is not evidence of a new checkpoint commit");
});


test("--no-notesoup starts disabled; /notesoup on overrides it and /notesoup reset returns to the flag default", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager, undefined, { flags: { "no-notesoup": true } });
	const ctx = context(sessionManager);
	assert.deepEqual(captured.flags, ["no-notesoup"]);
	const notesoupSkills = join(process.cwd(), "skills");
	const skillPath = join(notesoupSkills, "notesoup", "SKILL.md");

	await runHandlers(captured, "session_start", { reason: "startup" }, ctx);
	await runInput(captured, ctx);
	const disabled = await runBeforeAgentStart(captured, ctx, { skills: [{ name: "notesoup", filePath: skillPath }] });
	assert.equal(captured.sent.length, 0, "the flag suppresses the root boot");
	assert.equal(disabled.result, undefined, "no lazy boot sneaks in from before_agent_start");
	assert.equal(disabled.event.systemPromptOptions.sections.notesoup_tools, undefined, "no tool directory");
	assert.equal(disabled.event.systemPromptOptions.sections.notesoup_protocol, undefined, "no protocol teaching");
	assert.deepEqual(disabled.event.systemPromptOptions.skills, [], "notesoup skills are filtered out");
	assert.match((await runCommand(captured, "notesoup", "", ctx))[0]?.message ?? "", /notesoup off/);

	const disabledMessages = [
		{ role: "system", content: "", timestamp: 0, sections: {
			preamble: "p",
			notesoup_tools: "tools",
			notesoup_protocol: "protocol",
			codemode: [
				"<codemode>",
				"### `empty_brain`",
				"```ts",
				"async function empty_brain(): Promise<string>",
				"```",
				"",
				"Tools scripts can call: empty_brain, keep_tool",
				'Namespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:',
				"- dream: Consolidate one project's notes",
				"- history: Session history",
				"- notes: Notes you choose to keep",
				"",
				"### `notes_read`",
				"```ts",
				"async function notes_read(): Promise<object>",
				"```",
				"",
				"- square: Shared square",
				"</codemode>",
			].join("\n"),
		},
			toolsAdded: [...NOTESOUP_TOOL_NAMES].map((name) => ({ name, description: name, parameters: {} })) },
		{ role: "custom", customType: MARKER_TYPE, content: "hidden marker", display: false, timestamp: 0 },
		{ role: "user", content: "hello", timestamp: 0 },
	];
	const projected = await runContextWithSystemHook(captured, ctx, disabledMessages);
	const providerMessages = projected?.messages as Array<{ role?: string; customType?: string; sections?: Record<string, string | null>; toolsAdded?: unknown[] }>;
	assert.deepEqual(providerMessages[0]?.sections, {
		preamble: "p",
		codemode: [
			"<codemode>",
			"Tools scripts can call: keep_tool",
			'Namespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:',
			"- square: Shared square",
			"</codemode>",
		].join("\n"),
	}, "notesoup sections and codemode entries never reach the provider");
	const notesoupOnlyCodemode = await runContextWithSystemHook(captured, ctx, [
		{ role: "system", content: "", timestamp: 0, sections: {
			preamble: "p",
			codemode: '<codemode>\nNamespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:\n- dream: Dream\n- history: History\n- notes: Notes\n</codemode>',
		} },
		{ role: "user", content: "hello", timestamp: 0 },
	]);
	const notesoupOnlySystem = (notesoupOnlyCodemode?.messages as Array<{ sections?: Record<string, string | null> }>)[0];
	assert.deepEqual(notesoupOnlySystem?.sections, { preamble: "p" }, "a codemode section with only notesoup namespaces is dropped completely");
	assert.equal(providerMessages[0]?.toolsAdded, undefined, "notesoup tools never reach the provider");
	assert.equal(providerMessages.some((message) => message.role === "custom" && message.customType === MARKER_TYPE), false);

	const on = await runCommand(captured, "notesoup", "on", ctx);
	assert.match(on[0]?.message ?? "", /notesoup on/, "the branch override wins over the flag");
	await runInput(captured, ctx);
	assert.equal(sentOf(captured, BOOT_TYPE).length, 1, "an explicit on boots the root window");

	const reset = await runCommand(captured, "notesoup", "reset", ctx);
	assert.match(reset[0]?.message ?? "", /notesoup off/, "reset clears the branch override back to the flag");
	const stillOff = await runBeforeAgentStart(captured, ctx, { skills: [{ name: "notesoup", filePath: skillPath }] });
	assert.equal(stillOff.event.systemPromptOptions.sections.notesoup_tools, undefined);
	assert.equal(stillOff.event.systemPromptOptions.skills.length, 0);
});

test("pi-souls naked state disables notesoup, /notesoup on overrides it, and /soul naked off restores the default", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager);
	const ctx = context(sessionManager);
	captured.events.on("pi-souls:state", (data) => { (data as { naked?: boolean }).naked = true; });

	assert.match((await runCommand(captured, "notesoup", "", ctx))[0]?.message ?? "", /notesoup off/, "a naked run starts disabled");
	assert.match((await runCommand(captured, "notesoup", "on", ctx))[0]?.message ?? "", /notesoup on/, "/notesoup on overrides pi-souls");
	assert.match((await runCommand(captured, "notesoup", "", ctx))[0]?.message ?? "", /notesoup on/, "the explicit choice outranks the naked signal");

	// The durable fallback entry, as written by pi-souls when its extension is not loaded.
	const fallback = manager();
	const fallbackCaptured = makeExtension(fallback);
	const fallbackCtx = context(fallback);
	fallback.appendCustomEntry("pi-souls:naked", { naked: true });
	assert.match((await runCommand(fallbackCaptured, "notesoup", "", fallbackCtx))[0]?.message ?? "", /notesoup off/, "the naked entry disables on its own");
	fallback.appendCustomEntry("pi-souls:naked", { naked: false });
	assert.match((await runCommand(fallbackCaptured, "notesoup", "", fallbackCtx))[0]?.message ?? "", /notesoup on/, "/soul naked off re-enables notesoup when no explicit choice exists");

	// Same contract for pi-souls /soul tools none|rw|reset: live event and durable fallback both disable unless overridden.
	for (const mode of ["none", "rw"] as const) {
		const restrictedManager = manager();
		const restrictedCaptured = makeExtension(restrictedManager);
		const restrictedCtx = context(restrictedManager);
		restrictedCaptured.events.on("pi-souls:state", (data) => { (data as { tools?: string | null }).tools = mode; });
		assert.match((await runCommand(restrictedCaptured, "notesoup", "", restrictedCtx))[0]?.message ?? "", /notesoup off/, `tools=${mode} disables notesoup by default`);
		assert.match((await runCommand(restrictedCaptured, "notesoup", "on", restrictedCtx))[0]?.message ?? "", /notesoup on/, `/notesoup on overrides tools=${mode}`);
	}
	fallback.appendCustomEntry("pi-souls:tools", { version: 1, tools: "rw" });
	assert.match((await runCommand(fallbackCaptured, "notesoup", "", fallbackCtx))[0]?.message ?? "", /notesoup off/, "durable tools=rw disables notesoup");
	fallback.appendCustomEntry("pi-souls:tools", { version: 1, tools: "none" });
	assert.match((await runCommand(fallbackCaptured, "notesoup", "", fallbackCtx))[0]?.message ?? "", /notesoup off/, "durable tools=none disables notesoup");
	// Live tools: null means pi-souls answered authoritatively (unrestricted), overriding durable fallback.
	const authoritative = manager();
	authoritative.appendCustomEntry("pi-souls:tools", { version: 1, tools: "none" });
	const authoritativeCaptured = makeExtension(authoritative);
	const authoritativeCtx = context(authoritative);
	authoritativeCaptured.events.on("pi-souls:state", (data) => { (data as { tools?: string | null }).tools = null; });
	assert.match((await runCommand(authoritativeCaptured, "notesoup", "", authoritativeCtx))[0]?.message ?? "", /notesoup on/, "live tools=null answers authoritatively");
	fallback.appendCustomEntry("pi-souls:tools", { version: 1, tools: null });
	assert.match((await runCommand(fallbackCaptured, "notesoup", "", fallbackCtx))[0]?.message ?? "", /notesoup on/, "/soul tools reset re-enables notesoup");
});
