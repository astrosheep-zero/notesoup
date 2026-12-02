import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNotesStore, notesRead, notesToolContext, notesUpdate, notesWrite } from "../src/index.js";
import { initTheme, type AgentToolResult, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { emptyBrainRenderers, notesReadRenderers, notesUpdateRenderers, notesWriteRenderers } from "../plugins/pi/render.js";
import { success, type Outcome } from "../src/result.js";
import { wireResult, type WireResult } from "../src/tools/result.js";

/** Flat theme for content assertions; strikethrough marks its text so crumple stays visible. */
const flatTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	strikethrough: (text: string) => `~~${text}~~`,
} as unknown as Theme;

function toolResult<T, D = undefined>(outcome: Outcome<T>, details?: D): AgentToolResult<D> {
	return { content: [{ type: "text", text: "receipt" }], structuredContent: wireResult(outcome) as never, isError: !outcome.ok, details: details as D };
}

function receiptResult<T>(outcome: Outcome<T>, diff?: string): AgentToolResult<{ receipt: WireResult<T>; diff?: string }> {
	return { content: [{ type: "text", text: "receipt" }], isError: !outcome.ok, details: { receipt: wireResult(outcome), ...(diff ? { diff } : {}) } };
}

function jsonResult(value: unknown, isError = false): AgentToolResult<unknown> {
	return { content: [{ type: "text", text: JSON.stringify(value) }], isError, details: undefined };
}

function lines(component: { render: (width: number) => string[] }, width = 80): string {
	return component.render(width).map((line) => stripTerminalSequences(line).trimEnd()).join("\n");
}

test("notes_read expanded: truncation points at the next offset", () => {
	const result = toolResult(success({ address: "a.md", metadata: { origin: "self", created_at: "x", updated_at: "y", extra: {} }, text: "part", total_chars: 10, next_offset_chars: 4 }));
	const component = notesReadRenderers.renderResult(result, { expanded: true }, flatTheme);
	const text = lines(component);
	assert.ok(text.includes("a.md") && text.includes("part"));
	assert.ok(text.includes("offset_chars=4"), "a truncated read names its resume cursor");
});

test("refusals render as one error line with the code", () => {
	const result = toolResult({ ok: false, error: { code: "not_found", message: "No note at x.md." } });
	const component = notesReadRenderers.renderResult(result, { expanded: false }, flatTheme);
	const text = lines(component);
	assert.ok(text.includes("not_found") && text.includes("No note at x.md."));
	assert.equal(text.split("\n").length, 1);
});

test("results without a structured payload fall back to the receipt line", () => {
	const result: AgentToolResult<undefined> = { content: [{ type: "text", text: "created a.md" }], isError: false, details: undefined };
	const component = notesWriteRenderers.renderResult(result, { expanded: false }, flatTheme, { args: { address: "a.md", content: "x" } });
	assert.equal(lines(component), "created a.md");
});

test("empty_brain preserves its handoff and refusal reason", () => {
	initTheme();
	const ok = emptyBrainRenderers.renderResult(jsonResult({ status: "rollover_requested" }), { expanded: false }, flatTheme, { args: { last_word: "cake was worth it" } });
	const rendered = lines(ok, 40).split("\n");
	assert.ok(rendered[0]?.length, "the reset has a visible header");
	assert.equal(rendered[1], "“cake was worth it”");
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

test("real policy receipts keep policy and budget warnings visible in collapsed and expanded Pi views", async t => {
	const home = mkdtempSync(join(tmpdir(), "policy-render-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const identity = { home, sessionId: "render", projectKey: "render", agent: "root", model: "test" };
	const context = notesToolContext(identity, home);
	await createNotesStore(identity).write("custom", "seed", { budget: 8, pinned: true });
	const writeArgs = { address: "custom", content: "😀".repeat(3), pinned: true, readonly: false };
	const written = receiptResult(await notesWrite.execute(writeArgs, context));
	const updateArgs = { address: "custom", readonly: true, edits: [{ oldText: "😀".repeat(3), newText: "😀".repeat(4) }] };
	const updated = receiptResult(await notesUpdate.execute(updateArgs, context));
	const read = toolResult(await notesRead.execute({ address: "custom", max_chars: 10 }, context));
	assert.equal(written.structuredContent, undefined);
	assert.equal(updated.structuredContent, undefined);
	assert.ok(read.structuredContent);
	for (const expanded of [false, true]) {
		const views = [
			{ component: notesWriteRenderers.renderResult(written, { expanded }, flatTheme, { args: writeArgs }), locked: false, bytes: 12 },
			{ component: notesUpdateRenderers.renderResult(updated, { expanded }, flatTheme, { args: updateArgs }), locked: true, bytes: 16 },
			{ component: notesReadRenderers.renderResult(read, { expanded }, flatTheme), locked: true, bytes: 16 },
		];
		for (const { component, locked, bytes } of views) {
			const text = lines(component, 48).replace(/\s+/g, " ");
			assert.ok(text.includes(`pinned true | budget 8 | readonly ${locked}`));
			assert.ok(text.includes(`note body is ${bytes} bytes (budget 8)`), `warning must not be clipped or hidden when expanded=${expanded}`);
		}
	}
});

test("notes_update expanded diff goes through the host's diff renderer", () => {
	initTheme();
	const result = receiptResult(success({ address: "a.md", change_kind: "body" as const, pinned: false, budget: 100, readonly: false, warnings: [] }), " 1 old\n-2 gone\n+2 here");
	const component = notesUpdateRenderers.renderResult(result, { expanded: true }, flatTheme, { args: { address: "a.md" } });
	const text = lines(component);
	assert.ok(text.includes("a.md"));
	assert.ok(text.includes(" 1 old\n-2 gone\n+2 here"), "expanded updates carry the full host-rendered diff");
});
