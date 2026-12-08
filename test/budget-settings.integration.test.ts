import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { DEFAULT_RESERVE_TOKENS, WARNING_RUNWAY_TOKENS } from "../src/budget/constants.js";
import { RESET_MARKER_TYPE, WARNING_TYPE } from "../plugins/pi/entries.js";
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
	notesoup: { warningRunwayTokens: 20_480 },
};

test("budget derivation preserves defaults and validates overrides independently", () => {
	assert.deepEqual(deriveThresholds(32_768, {}), {
		thresholds: { reserve: 32_768, warning: 53_248 }, warnings: [],
	});
	assert.deepEqual(deriveThresholds(32_768, { reserveTokens: 8192, warningRunwayTokens: "16384" }), {
		thresholds: { reserve: 8192, warning: 24_576 }, warnings: [],
	});
	const invalid = deriveThresholds(32_768, { reserveTokens: 0, warningRunwayTokens: 1.5 });
	assert.deepEqual(invalid.thresholds, deriveThresholds(32_768, {}).thresholds);
	assert.equal(invalid.warnings.length, 2);
	for (const key of ["reserveTokens", "warningRunwayTokens"]) {
		assert.equal(invalid.warnings.filter((warning) => warning.includes(`notesoup.${key}`)).length, 1);
	}
	assert.deepEqual(deriveThresholds(32_768, { reserveTokens: 8192, warningRunwayTokens: null }).thresholds,
		{ reserve: 8192, warning: 28_672 }, "an invalid runway does not discard a valid reserve");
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
	const warning = await runContextHook(captured, at(63_136));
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
		global: { notesoup: { reserveTokens: 12_000, warningRunwayTokens: 20_000 } },
		project: { notesoup: { reserveTokens: 8192 } },
	});
	const sm = manager();
	const ctx = context(sm, undefined, undefined, true, fixture.cwd);
	const sdk = SettingsManager.create(fixture.cwd, fixture.agentDir, { projectTrusted: true });
	const native = sdk.getCompactionSettings();
	assert.deepEqual(readThresholdSettings(ctx, sdk), {
		thresholds: { reserve: 8192, warning: 28_192 }, automatic: true, warnings: [],
	});
	assert.deepEqual(sdk.getCompactionSettings(), native, "notesoup reserve does not mutate Pi's reserve or other compaction settings");
	writeJson(join(fixture.cwd, ".pi", "settings.json"), { notesoup: { warningRunwayTokens: 4096, reserveTokens: 0 } });
	const reloaded = SettingsManager.create(fixture.cwd, fixture.agentDir, { projectTrusted: true });
	const invalid = readThresholdSettings(ctx, reloaded);
	assert.deepEqual(invalid.thresholds, { reserve: 32_768, warning: 36_864 }, "invalid project reserve falls back to native, not the global notesoup reserve; project runway wins");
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
	const fixture = settingsFixture({ reserveTokens: 32_768, global: { notesoup: { reserveTokens: 8192, warningRunwayTokens: 16_384 } } });
	const sm = manager();
	appendText(sm, "user", "ongoing work");
	const captured = makeExtension(sm);
	await runHandlers(captured, "session_tree", {}, context(sm, undefined, undefined, true, fixture.cwd));
	const at = (remaining: number) => context(sm, undefined, { tokens: 200_000 - remaining, percent: 0, contextWindow: 200_000 }, true, fixture.cwd);
	assert.equal(await runContextHook(captured, at(24_577)), undefined, "nothing injected above reserve + runway");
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

test("budget warning notifies immediately once and persists at turn_end, once per active window", async () => {
	const sm = manager();
	const captured = makeExtension(sm, SettingsManager.inMemory(explicitBudgetSettings));
	const above = context(sm, undefined, { tokens: 163_135, percent: 81.5, contextWindow: 200_000 });
	assert.equal(await runContextHook(captured, above), undefined, "nothing injected above reserve + warning runway");
	assert.equal(noticesOf(above).length, 0);

	const crossing = context(sm, undefined, { tokens: 163_136, percent: 81.6, contextWindow: 200_000 });
	const warning = await runContextHook(captured, crossing);
	assert.deepEqual(warning?.messages.map((message) => (message as { customType?: string }).customType), [WARNING_TYPE]);
	assert.equal(captured.sent.length, 0, "warning does not trigger a detached turn");
	assert.equal(noticesOf(crossing).filter((notice) => notice.type === "warning").length, 1, "notify at injection, before any turn_end");
	await runContextHook(captured, crossing);
	const warningBoundary = await commitTurnEndBoundary(captured, sm, crossing);
	assert.equal(warningBoundary.entries.filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE).length, 1);
	assert.equal(sm.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE).length, 1);
	await runHandlers(captured, "turn_start", {}, crossing);
	await runHandlers(captured, "agent_settled", {}, crossing);
	assert.equal(noticesOf(crossing).filter((notice) => notice.type === "warning").length, 1, "repeated injection and commit do not notify again");
	assert.equal(await runContextHook(captured, crossing), undefined, "the same window does not repeat the warning");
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

test("absent notesoup key or margins reproduce the default warning threshold at Pi's default reserve", async () => {
	assert.equal(DEFAULT_RESERVE_TOKENS, 16_384);
	assert.equal(WARNING_RUNWAY_TOKENS, 20_480);
	assert.equal(DEFAULT_RESERVE_TOKENS + WARNING_RUNWAY_TOKENS, 36_864);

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
		const first = at(36_865);
		assert.equal(await runContextHook(captured, first), undefined, `${label}: nothing injected above the default warning`);
		assert.equal(sentOf(captured, WARNING_TYPE).length, 0, `${label}: no warning above the default threshold`);
		assert.equal(noticesOf(first).length, 0, `${label}: valid defaults warn nobody`);
		const crossing = at(36_864);
		assert.deepEqual((await runContextHook(captured, crossing))?.messages.map((message) => (message as { customType?: string }).customType), [WARNING_TYPE], `${label}: default warning crossing reaches the request`);
		await commitTurnEndBoundary(captured, sm, crossing);
		assert.equal(sm.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE).length, 1, `${label}: default warning fires`);
	}
});

test("project notesoup warning runway and reserve override global per key", async () => {
	const fixture = settingsFixture({
		reserveTokens: 20_000,
		global: { [NOTESOUP_SETTINGS_KEY]: { warningRunwayTokens: 30_000 } },
		project: { compaction: { reserveTokens: 50_000 }, [NOTESOUP_SETTINGS_KEY]: { warningRunwayTokens: 40_000 } },
	});
	// Project reserve wins: warning = 50000 + 40000 (project runway).
	const sm = manager();
	const captured = makeExtension(sm);
	await runHandlers(captured, "session_tree", {}, context(sm, undefined, undefined, true, fixture.cwd));
	const window = 300_000;
	const at = (remaining: number) => context(sm, undefined, { tokens: window - remaining, percent: 0, contextWindow: window }, true, fixture.cwd);
	assert.equal(await runContextHook(captured, at(90_001)), undefined, "nothing injected above the project-derived warning");
	assert.equal(sentOf(captured, WARNING_TYPE).length, 0);
	const crossing = at(90_000);
	assert.deepEqual((await runContextHook(captured, crossing))?.messages.map((message) => (message as { customType?: string }).customType), [WARNING_TYPE], "project-derived warning crossing reaches the request");
	await commitTurnEndBoundary(captured, sm, crossing);
	assert.equal(sm.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE).length, 1, "project warning runway wins");
});

test("an invalid warning runway degrades to its default with one warning and never throws", async () => {
	const fixture = settingsFixture({ global: { [NOTESOUP_SETTINGS_KEY]: { warningRunwayTokens: 0 } } });
	const sm = manager();
	const captured = makeExtension(sm);
	const ctx = context(sm, undefined, undefined, true, fixture.cwd);
	await assert.doesNotReject(() => runHandlers(captured, "session_start", { reason: "startup" }, ctx));
	const notices = noticesOf(ctx).filter((notice) => notice.type === "warning");
	assert.equal(notices.length, 1, "one warning for the offending key");
	assert.equal(notices[0]?.type, "warning");
	assert.match(notices[0]?.message ?? "", /warningRunwayTokens/);
	assert.match(notices[0]?.message ?? "", /using the default/);
	assert.equal(/\d+\s*k?\s*(remaining|tokens)/i.test(notices[0]?.message ?? ""), false, "UI notices do not expose token counts");

	const window = 200_000;
	const at = (remaining: number) => context(sm, undefined, { tokens: window - remaining, percent: 0, contextWindow: window }, true, fixture.cwd);
	// The degraded warning is Pi's default reserve + default runway = 36864.
	assert.equal(await runContextHook(captured, at(36_865)), undefined, "nothing injected above the degraded warning");
	const crossing = at(36_864);
	assert.deepEqual((await runContextHook(captured, crossing))?.messages.map((message) => (message as { customType?: string }).customType), [WARNING_TYPE], "degraded warning uses its default");
	await commitTurnEndBoundary(captured, sm, crossing);
	assert.equal(sm.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === WARNING_TYPE).length, 1, "the degraded warning is persisted once");
	assert.equal(noticesOf(ctx).filter((notice) => notice.type === "warning").length, 1, "settings warning stays one-time across handler calls");
});

test("persisted warning is not re-injected after reload", async () => {
	const sm = manager();
	appendText(sm, "user", "ongoing work");
	const captured = makeExtension(sm, SettingsManager.inMemory(explicitBudgetSettings));
	const ctx = context(sm, undefined, { tokens: 170_000, percent: 85, contextWindow: 200_000 }, false);
	const warningResult = await runContextHook(captured, ctx);
	assert.deepEqual(warningResult?.messages.map((message) => (message as { customType?: string }).customType), [WARNING_TYPE]);
	await commitTurnEndBoundary(captured, sm, ctx);
	const reloaded = makeExtension(sm, SettingsManager.inMemory(explicitBudgetSettings));
	assert.equal(await runContextHook(reloaded, ctx), undefined, "persisted warning suppresses duplicate injection after reload");
	assert.equal(reloaded.sent.length, 0);
});
