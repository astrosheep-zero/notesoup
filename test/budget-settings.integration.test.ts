import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { DEFAULT_REMINDER_MARGIN_TOKENS, DEFAULT_RESERVE_TOKENS } from "../src/budget/constants.js";
import { tokenBudgetGuidance } from "../src/budget/text.js";
import { GUIDANCE_TYPE, RESET_MARKER_TYPE, WARNING_TYPE } from "../plugins/pi/entries.js";
import { deriveThresholds } from "../src/budget/policy.js";
import { parseContextCap } from "../src/budget/cap.js";
import { readThresholdSettings } from "../plugins/pi/thresholds.js";
import { NOTESOUP_SETTINGS_KEY } from "../src/settings.js";
import {
	appendText,
	call,
	commitTurnEndBoundary,
	context,
	makeExtension,
	manager,
	noticesOf,
	resultJson,
	runContextHook,
	runHandlers,
	runCommand,
	sentOf,
	settingsFixture,
	writeJson,
} from "./helpers/extension.js";
import { installExtensionTestHooks } from "./helpers/extension-test-environment.js";

const testEnvironment = installExtensionTestHooks("notesoup-integration");
const explicitBudgetSettings = {
	compaction: { enabled: true, reserveTokens: 16_384 },
	notesoup: { reminderMarginTokens: 24_576, warningRunwayTokens: 16_384 },
};

test("budget derivation preserves defaults and validates overrides independently", () => {
	assert.deepEqual(deriveThresholds(32_768, {}), {
		thresholds: { reserve: 32_768, reminder: 57_344, warning: 49_152 }, warnings: [],
	});
	assert.deepEqual(deriveThresholds(32_768, { reserveTokens: 8192, warningRunwayTokens: "16384" }), {
		thresholds: { reserve: 8192, reminder: 32_768, warning: 24_576 }, warnings: [],
	});
	const invalid = deriveThresholds(32_768, { reserveTokens: 0, warningRunwayTokens: 1.5, reminderMarginTokens: -1 });
	assert.deepEqual(invalid.thresholds, deriveThresholds(32_768, {}).thresholds);
	assert.equal(invalid.warnings.length, 3);
	for (const key of ["reserveTokens", "warningRunwayTokens", "reminderMarginTokens"]) {
		assert.equal(invalid.warnings.filter((warning) => warning.includes(`notesoup.${key}`)).length, 1);
	}
	assert.deepEqual(deriveThresholds(32_768, { reserveTokens: 8192, warningRunwayTokens: null }).thresholds,
		{ reserve: 8192, reminder: 32_768, warning: 24_576 }, "an invalid runway does not discard a valid reserve");
});

test("context caps accept whole tokens and decimal k/m suffixes without lossy rounding", () => {
	for (const [text, tokens] of [["100k", 100_000], ["100000", 100_000], [" 1M ", 1_000_000], ["1.5k", 1500], ["off", null]] as const) {
		assert.equal(parseContextCap(text), tokens);
	}
	for (const text of ["", "0", "-1k", "1.5", "NaN", "Infinity", "100k extra", "1e5", "9007199254740992"]) assert.equal(parseContextCap(text), undefined, text);
});

test("Pi cap controls warning, reported room and hard wipe, without changing the model or settings", async () => {
	const sm = manager();
	appendText(sm, "user", "ongoing work");
	const settings = SettingsManager.inMemory(explicitBudgetSettings);
	const captured = makeExtension(sm, settings);
	const at = (tokens: number, window = 200_000) => {
		const ctx = context(sm, undefined, { tokens, percent: tokens / window * 100, contextWindow: window });
		ctx.model = { provider: "test", id: "cap-model", contextWindow: window } as NonNullable<typeof ctx.model>;
		return ctx;
	};
	const native = at(0), beforeSettings = settings.getSettings();
	const room = async (ctx = at(0)) => resultJson<{ remaining_tokens: number }>(await call(captured, "get_context_remaining", {}, ctx)).remaining_tokens;
	await runCommand(captured, "notesoup", "cap 100k", native);
	assert.equal(await room(), 83_616);
	assert.equal(native.model?.contextWindow, 200_000);
	assert.deepEqual(settings.getSettings(), beforeSettings);
	for (const invalid of ["cap 0", "cap nonsense", "cap 100k extra", "cap 16k"]) {
		assert.equal((await runCommand(captured, "notesoup", invalid, at(0)))[0]?.type, "error");
		assert.equal(await room(), 83_616, "invalid caps leave the previous cap intact");
	}
	const warning = await runContextHook(captured, at(67_232));
	assert.equal((warning?.messages[0] as { customType?: string })?.customType, WARNING_TYPE);
	assert.equal(await room(at(83_615)), 1);
	assert.equal((await commitTurnEndBoundary(captured, sm, at(83_615), { stopReason: "toolUse" })).entries.some((e) => e.type === "custom" && e.customType === RESET_MARKER_TYPE), false);
	const hard = await commitTurnEndBoundary(captured, sm, at(83_616), { stopReason: "toolUse" });
	assert.equal(hard.entries.filter((e) => e.type === "custom" && e.customType === RESET_MARKER_TYPE).length, 1);
	assert.equal(await room(at(1000)), 82_616, "the cap survives a notesoup reset");
	assert.equal(await room(at(1000, 64_000)), 46_616, "a cap cannot enlarge a smaller model window");
	await runCommand(captured, "notesoup", "cap off", at(0));
	assert.equal(await room(), 183_616);
	await runCommand(captured, "notesoup", "cap 100k", at(0));
	await runHandlers(captured, "model_select", {}, at(0, 64_000));
	assert.equal(await room(at(0, 64_000)), 47_616, "switching models preserves the cap but uses the smaller window");
	await runHandlers(captured, "session_start", {}, at(0));
	assert.equal(await room(), 183_616, "a new/reloaded session does not inherit the runtime cap");
});

test("Pi budget settings merge per key without changing native compaction settings or enablement", async () => {
	const fixture = settingsFixture({
		reserveTokens: 32_768,
		global: { notesoup: { reserveTokens: 12_000, warningRunwayTokens: 20_000, reminderMarginTokens: 24_576 } },
		project: { notesoup: { reserveTokens: 8192 } },
	});
	const sm = manager();
	const ctx = context(sm, undefined, undefined, true, fixture.cwd);
	const sdk = SettingsManager.create(fixture.cwd, fixture.agentDir, { projectTrusted: true });
	const native = sdk.getCompactionSettings();
	assert.deepEqual(readThresholdSettings(ctx, sdk), {
		thresholds: { reserve: 8192, reminder: 32_768, warning: 28_192 }, automatic: true, warnings: [],
	});
	assert.deepEqual(sdk.getCompactionSettings(), native, "notesoup reserve does not mutate Pi's reserve or other compaction settings");
	writeJson(join(fixture.cwd, ".pi", "settings.json"), { notesoup: { warningRunwayTokens: 4096, reserveTokens: 0 } });
	const reloaded = SettingsManager.create(fixture.cwd, fixture.agentDir, { projectTrusted: true });
	const invalid = readThresholdSettings(ctx, reloaded);
	assert.deepEqual(invalid.thresholds, { reserve: 32_768, reminder: 57_344, warning: 36_864 }, "invalid project reserve falls back to native, not the global notesoup reserve; project runway wins");
	assert.equal(invalid.warnings.length, 1);
	assert.match(invalid.warnings[0]!, /notesoup.reserveTokens/);

	const disabledSettings = { compaction: { enabled: false, reserveTokens: 32_768 }, notesoup: { reserveTokens: 8192, warningRunwayTokens: 16_384 } };
	const disabled = SettingsManager.inMemory(disabledSettings);
	const captured = makeExtension(sm, disabled);
	const full = context(sm, undefined, { tokens: 199_999, percent: 99.9, contextWindow: 200_000 });
	assert.equal(readThresholdSettings(full, disabled).automatic, false);
	assert.equal(await runContextHook(captured, full), undefined, "new knobs do not enable warning injection when native compaction is off");
	const boundary = await commitTurnEndBoundary(captured, sm, full);
	assert.equal(boundary.entries.some((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE), false, "new knobs do not enable a hard wipe when native compaction is off");
	assert.equal(disabled.getCompactionSettings().enabled, false);
});

test("Pi warning, reported room, and hard wipe use the notesoup reserve override", async () => {
	const fixture = settingsFixture({ reserveTokens: 32_768, global: { notesoup: { reserveTokens: 8192, warningRunwayTokens: 16_384, reminderMarginTokens: 24_576 } } });
	const sm = manager();
	appendText(sm, "user", "ongoing work");
	const captured = makeExtension(sm);
	await runHandlers(captured, "session_tree", {}, context(sm, undefined, undefined, true, fixture.cwd));
	const at = (remaining: number) => context(sm, undefined, { tokens: 200_000 - remaining, percent: 0, contextWindow: 200_000 }, true, fixture.cwd);
	const early = await runContextHook(captured, at(24_577));
	assert.equal((early?.messages[0] as { customType?: string })?.customType, GUIDANCE_TYPE, "no warning above reserve + runway");
	assert.equal((early?.messages[0] as { content?: string })?.content, tokenBudgetGuidance(16_385, "empty_brain"), "guidance subtracts the overridden reserve");
	const warning = await runContextHook(captured, at(24_576));
	assert.equal((warning?.messages[0] as { customType?: string })?.customType, WARNING_TYPE, "warn at 8192 + 16384, not native reserve + runway");
	const room = async (remaining: number) => resultJson<{ remaining_tokens: number }>(await call(captured, "get_context_remaining", {}, at(remaining))).remaining_tokens;
	assert.equal(await room(24_576), 16_384);
	assert.equal(await room(8193), 1);
	const before = await commitTurnEndBoundary(captured, sm, at(8193), { stopReason: "toolUse" });
	assert.equal(before.entries.some((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE), false, "no wipe above the overridden reserve, even below Pi's reserve");
	assert.equal(await room(8192), 0);
	const hard = await commitTurnEndBoundary(captured, sm, at(8192), { stopReason: "toolUse" });
	assert.equal(hard.entries.filter((entry) => entry.type === "custom" && entry.customType === RESET_MARKER_TYPE).length, 1, "hard wipe at the overridden reserve");
});

test("low-budget guidance and warning persist at turn_end, once per active window", async () => {
	const sessionManager = manager();
	const captured = makeExtension(sessionManager, SettingsManager.inMemory(explicitBudgetSettings));
	const low = context(sessionManager, undefined, { tokens: 165_000, percent: 82.5, contextWindow: 200_000 });
	const guidance = await runContextHook(captured, low);
	assert.deepEqual(guidance?.messages.map((message) => (message as { customType?: string }).customType), [GUIDANCE_TYPE], "guidance reaches the crossing request");
	assert.equal((guidance?.messages[0] as { content?: string }).content, tokenBudgetGuidance(18_616, "empty_brain"), "the reminder reports room to the reserve, not to the warning");
	assert.equal(captured.sent.length, 0, "guidance does not trigger a detached turn");
	const guidanceBoundary = await commitTurnEndBoundary(captured, sessionManager, low);
	assert.equal(guidanceBoundary.entries.filter((entry) => entry.type === "custom_message" && entry.customType === GUIDANCE_TYPE).length, 1);
	assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === GUIDANCE_TYPE).length, 1);
	assert.equal(await runContextHook(captured, low), undefined, "the same window does not repeat guidance");

	const warningContext = context(sessionManager, undefined, { tokens: 199_000, percent: 99.5, contextWindow: 200_000 });
	const warning = await runContextHook(captured, warningContext);
	assert.equal(warning?.messages.length, 1, "the warning is visible in the current provider request");
	assert.equal((warning?.messages[0] as { customType?: string }).customType, WARNING_TYPE);
	const warningBoundary = await commitTurnEndBoundary(captured, sessionManager, warningContext);
	assert.equal(warningBoundary.entries.filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE).length, 1);
	assert.equal(sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE).length, 1);
});

test("early guidance stays silent and the final warning notifies immediately once", async () => {
	const sm = manager();
	const captured = makeExtension(sm, SettingsManager.inMemory(explicitBudgetSettings));
	const early = context(sm, undefined, { tokens: 165_000, percent: 82.5, contextWindow: 200_000 });
	assert.equal((await runContextHook(captured, early))?.messages.length, 1, "early guidance reaches the crossing request");
	await commitTurnEndBoundary(captured, sm, early);
	await runHandlers(captured, "agent_settled", {}, early);
	assert.equal(noticesOf(early).filter((notice) => notice.type === "warning").length, 0, "early model guidance has no UI toast");
	assert.equal(sm.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === GUIDANCE_TYPE).length, 1, "early guidance remains durable for the model");

	const final = context(sm, undefined, { tokens: 181_000, percent: 90.5, contextWindow: 200_000 });
	const warning = await runContextHook(captured, final);
	assert.equal((warning?.messages[0] as { customType?: string } | undefined)?.customType, WARNING_TYPE);
	assert.equal(noticesOf(final).filter((notice) => notice.type === "warning").length, 1, "notify at injection, before any turn_end");
	await runContextHook(captured, final);
	await commitTurnEndBoundary(captured, sm, final);
	await runHandlers(captured, "turn_start", {}, final);
	await runHandlers(captured, "agent_settled", {}, final);
	assert.equal(noticesOf(final).filter((notice) => notice.type === "warning").length, 1, "repeated injection and commit do not notify again");
});

test("get_context_remaining declares its output and returns matching structured and text values", async () => {
	const fixture = settingsFixture({ reserveTokens: 16_384 });
	const sm = manager();
	const captured = makeExtension(sm);
	const schema = captured.tools.get("get_context_remaining")?.outputSchema as TSchema | undefined;
	assert.ok(schema, "the registered tool declares an output schema");
	for (const [tokens, expected] of [[72_563, 111_053], [null, null]] as const) {
		const ctx = context(sm, undefined, { tokens, contextWindow: 200_000, percent: tokens === null ? null : tokens / 2000 }, true, fixture.cwd);
		const result = await call(captured, "get_context_remaining", {}, ctx);
		assert.deepEqual(result.structuredContent, { remaining_tokens: expected });
		assert.deepEqual(result.structuredContent, resultJson(result));
		assert.equal(Check(schema, result.structuredContent), true);
		const text = result.content[0];
		assert.ok(text && text.type === "text");
		assert.equal(text.text, JSON.stringify(result.structuredContent));
	}
});

test("the reported room ends at the hard reserve, clamps at zero, and preserves unknown usage", async () => {
	const fixture = settingsFixture({
		reserveTokens: 16_384,
		project: { compaction: { reserveTokens: 32_768 } },
	});
	const sm = manager();
	const captured = makeExtension(sm);
	await runHandlers(captured, "session_tree", {}, context(sm, undefined, undefined, true, fixture.cwd, true));
	const readBudget = async (tokens: number | null, trusted = true) => {
		const ctx = context(sm, undefined, { tokens, contextWindow: 200_000, percent: tokens === null ? null : tokens / 2000 }, true, fixture.cwd, trusted);
		return resultJson<{ remaining_tokens: number | null }>(await call(captured, "get_context_remaining", {}, ctx)).remaining_tokens;
	};
	assert.equal(await readBudget(72_563), 94_669, "the reported room excludes only the project reserve (32768)");
	assert.equal(await readBudget(150_848), 16_384, "an intermediate usage reports the room above the configured reserve");
	assert.equal(await readBudget(167_232), 0, "the hard reserve reads zero");
	assert.equal(await readBudget(190_000), 0, "below the reserve, still zero");
	assert.equal(await readBudget(210_000), 0, "over the physical window");
	assert.equal(await readBudget(null), null, "unknown usage remains unknown");
	const absent = context(sm, undefined, undefined, true, fixture.cwd);
	assert.equal(resultJson<{ remaining_tokens: number | null }>(await call(captured, "get_context_remaining", {}, absent)).remaining_tokens, null);
	const untrusted = context(sm, undefined, { tokens: 72_563, contextWindow: 200_000, percent: 36.2815 }, true, fixture.cwd, false);
	await runHandlers(captured, "session_start", {}, untrusted);
	assert.equal(await readBudget(72_563, false), 111_053, "session start reloads the global reserve when the project is untrusted");
});

test("absent notesoup key or margins reproduce the default reminder threshold at Pi's default reserve", async () => {
	assert.equal(DEFAULT_RESERVE_TOKENS, 16_384);
	assert.equal(DEFAULT_RESERVE_TOKENS + DEFAULT_REMINDER_MARGIN_TOKENS, 40_960);

	for (const [label, options] of [
		["absent key", { global: {} }],
		["absent margins", { global: { [NOTESOUP_SETTINGS_KEY]: {} } }],
	] as const) {
		const fixture = settingsFixture(options);
		const sm = manager();
		const captured = makeExtension(sm);
		// Thresholds are resolved once per session and cached; branch navigation clears the
		// cache without emitting a boot block, so the next read uses this fixture.
		await runHandlers(captured, "session_tree", {}, context(sm, undefined, undefined, true, fixture.cwd));
		const window = 200_000;
		const at = (remaining: number) => context(sm, undefined, { tokens: window - remaining, percent: 0, contextWindow: window }, true, fixture.cwd);
		const first = at(40_961);
		assert.equal(await runContextHook(captured, first), undefined, `${label}: nothing injected above the default reminder`);
		assert.equal(sentOf(captured, GUIDANCE_TYPE).length, 0, `${label}: no guidance above the default reminder`);
		const crossing = at(40_960);
		assert.equal((await runContextHook(captured, crossing))?.messages.length, 1, `${label}: default reminder crossing reaches the request`);
		await commitTurnEndBoundary(captured, sm, crossing);
		assert.equal(sm.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === GUIDANCE_TYPE).length, 1, `${label}: default reminder fires`);
		assert.equal(noticesOf(first).length, 0, `${label}: valid defaults warn nobody`);
	}
});

test("project notesoup reminder margin and reserve override global per key", async () => {
	const fixture = settingsFixture({
		reserveTokens: 20_000,
		global: { [NOTESOUP_SETTINGS_KEY]: { reminderMarginTokens: 30_000 } },
		project: { compaction: { reserveTokens: 50_000 }, [NOTESOUP_SETTINGS_KEY]: { reminderMarginTokens: 40_000 } },
	});
	// Project reserve wins: reminder = 50000 + 40000 (project margin).
	const sm = manager();
	const captured = makeExtension(sm);
	await runHandlers(captured, "session_tree", {}, context(sm, undefined, undefined, true, fixture.cwd));
	const window = 300_000;
	const at = (remaining: number) => context(sm, undefined, { tokens: window - remaining, percent: 0, contextWindow: window }, true, fixture.cwd);
	assert.equal(await runContextHook(captured, at(90_001)), undefined, "nothing injected above the project-derived reminder");
	assert.equal(sentOf(captured, GUIDANCE_TYPE).length, 0);
	const crossing = at(90_000);
	assert.equal((await runContextHook(captured, crossing))?.messages.length, 1, "project-derived reminder crossing reaches the request");
	await commitTurnEndBoundary(captured, sm, crossing);
	assert.equal(sm.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === GUIDANCE_TYPE).length, 1, "project reminder margin wins");
});

test("an invalid reminder margin degrades to its default with one warning and never throws", async () => {
	const fixture = settingsFixture({ global: { [NOTESOUP_SETTINGS_KEY]: { reminderMarginTokens: 0 } } });
	const sm = manager();
	const captured = makeExtension(sm);
	const ctx = context(sm, undefined, undefined, true, fixture.cwd);
	await assert.doesNotReject(() => runHandlers(captured, "session_start", { reason: "startup" }, ctx));
	const notices = noticesOf(ctx).filter((notice) => notice.type === "warning");
	assert.equal(notices.length, 1, "one warning for the offending key");
	assert.equal(notices[0]?.type, "warning");
	assert.match(notices[0]?.message ?? "", /reminderMarginTokens/);
	assert.match(notices[0]?.message ?? "", /using the default/);
	assert.equal(/\d+\s*k?\s*(remaining|tokens)/i.test(notices[0]?.message ?? ""), false, "UI notices do not expose token counts");

	const window = 200_000;
	const at = (remaining: number) => context(sm, undefined, { tokens: window - remaining, percent: 0, contextWindow: window }, true, fixture.cwd);
	// The degraded reminder is Pi's default reserve + default margin = 40960.
	assert.equal(await runContextHook(captured, at(40_961)), undefined, "nothing injected above the degraded reminder");
	const crossing = at(40_960);
	assert.equal((await runContextHook(captured, crossing))?.messages.length, 1, "degraded reminder uses its default");
	await commitTurnEndBoundary(captured, sm, crossing);
	assert.equal(sm.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === GUIDANCE_TYPE).length, 1, "the degraded reminder is persisted once");
	assert.equal(noticesOf(ctx).filter((notice) => notice.type === "warning").length, 1, "warning stays one-time across handler calls");
});

test("the warning supersedes the early reminder when usage jumps across both thresholds", async () => {
	const sm = manager();
	appendText(sm, "user", "ongoing work");
	const captured = makeExtension(sm, SettingsManager.inMemory(explicitBudgetSettings));
	const ctx = context(sm, undefined, { tokens: 199_000, percent: 99.5, contextWindow: 200_000 }, false);
	const warningResult = await runContextHook(captured, ctx);
	assert.deepEqual(warningResult?.messages.map((message) => (message as { customType?: string }).customType), [WARNING_TYPE]);
	await commitTurnEndBoundary(captured, sm, ctx);
	const reloaded = makeExtension(sm, SettingsManager.inMemory(explicitBudgetSettings));
	await runHandlers(reloaded, "context", { messages: [] }, ctx);
	assert.equal(reloaded.sent.length, 0, "persisted warning also suppresses a late reminder after reload");
});
