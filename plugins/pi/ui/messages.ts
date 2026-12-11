/** Pi TUI renderers for visible notesoup custom messages and boot-summary entries. */
import { getMarkdownTheme, type EntryRenderer, type EntryRenderOptions, type ExtensionAPI, type MessageRenderer, type MessageRenderOptions, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text, TruncatedText, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { BootNotesSummary } from "../../../src/boot/render.js";
import { BOOT_SUMMARY_TYPE, CARRIED_INPUT_TYPE, RESET_LAST_WORD_TYPE } from "../entries.js";
import { LAST_WORD_PREFIX } from "../reset/artifacts.js";

export type PiCustomMessage = Parameters<MessageRenderer>[0];
export type PiCustomEntry = Parameters<EntryRenderer>[0];

function extractContent(content: PiCustomMessage["content"]): { text: string; images: number } {
	if (typeof content === "string") return { text: content, images: 0 };
	let images = 0;
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") parts.push(block.text);
		else if (block.type === "image") images++;
	}
	return { text: parts.join("\n"), images };
}

function asBootSummary(value: unknown): BootNotesSummary | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const obj = value as Partial<BootNotesSummary>;
	if (!Array.isArray(obj.pinned) || !Array.isArray(obj.omittedPinned) || typeof obj.indexed !== "number" || !Array.isArray(obj.unavailable)) {
		return undefined;
	}
	return obj as BootNotesSummary;
}

export function renderBootSummary(summary: BootNotesSummary, options: Pick<EntryRenderOptions, "expanded">, theme: Theme): Component {
	const explicitPins = summary.pinned.filter((note) => !note.default);
	const truncatedDefaults = summary.pinned.filter((note) => note.default && note.truncated);
	const truncatedCount = summary.pinned.filter((note) => note.truncated).length;
	if (!options.expanded) {
		const sep = theme.fg("dim", " · ");
		const parts: string[] = [];
		if (explicitPins.length > 0) {
			const addresses = explicitPins.map((note) => theme.fg("accent", note.address)).join(theme.fg("dim", ", "));
			parts.push(`${theme.fg("dim", "🥣 pinned · ")}${addresses}`);
		} else {
			parts.push(theme.fg("dim", "🥣 pinned · none"));
		}
		if (truncatedCount > 0) parts.push(theme.fg("warning", `${truncatedCount} truncated`));
		if (summary.omittedPinned.length > 0) parts.push(theme.fg("warning", `+${summary.omittedPinned.length} omitted`));
		if (summary.unavailable.length > 0) parts.push(theme.fg("warning", `${summary.unavailable.join(", ")} unavailable`));
		return new TruncatedText(parts.join(sep), 1, 0);
	}
	const container = new Container();
	const pinLabel = explicitPins.length === 0 ? "no pinned notes" : `${explicitPins.length} pinned`;
	container.addChild(new Text(theme.fg("dim", `🥣 boot · ${pinLabel} · ${summary.indexed} indexed`), 1, 0));
	for (const note of explicitPins) {
		const size = typeof note.chars === "number" ? theme.fg("dim", ` · ${note.chars} chars`) : "";
		let line = `${theme.fg("dim", "  - ")}${theme.fg("accent", note.address)}${size}`;
		if (note.truncated) line += theme.fg("warning", " · truncated");
		if (note.summary) line += theme.fg("dim", ` — ${note.summary}`);
		container.addChild(new Text(line, 1, 0));
	}
	for (const note of truncatedDefaults) {
		const size = typeof note.chars === "number" ? ` (${note.chars} chars)` : "";
		container.addChild(new Text(theme.fg("warning", `  truncated default pin: ${note.address}${size}`), 1, 0));
	}
	if (summary.omittedPinned.length > 0) {
		container.addChild(new Text(theme.fg("warning", `  omitted pins (cap): ${summary.omittedPinned.join(", ")}`), 1, 0));
	}
	if (summary.unavailable.length > 0) {
		container.addChild(new Text(theme.fg("warning", `  unavailable: ${summary.unavailable.join(", ")}`), 1, 0));
	}
	return container;
}

export function renderBootSummaryEntry(entry: PiCustomEntry, options: EntryRenderOptions, theme: Theme): Component | undefined {
	const summary = asBootSummary(entry.data);
	return summary ? renderBootSummary(summary, options, theme) : undefined;
}

/** Strip the internal forehead-peel prose so the TUI renders just the sticky note itself. */
export function stripLastWordPrefix(raw: string): string {
	return (raw.startsWith(LAST_WORD_PREFIX) ? raw.slice(LAST_WORD_PREFIX.length) : raw).trim();
}

export function renderLastWordMessage(message: PiCustomMessage, options: MessageRenderOptions, theme: Theme): Component {
	const { text } = extractContent(message.content);
	const body = stripLastWordPrefix(text);
	const pad = Math.max(0, options.outputPad);
	const indent = " ".repeat(pad);
	return {
		invalidate() {},
		render(width: number): string[] {
			if (width <= 0) return [];
			const innerWidth = Math.max(1, width - pad * 2);
			const label = "✂ sticky note";
			const prefix = "── ";
			const fill = Math.max(0, innerWidth - visibleWidth(prefix) - visibleWidth(label) - 1);
			const header = `${indent}${theme.fg("dim", prefix)}${theme.fg("warning", label)}${theme.fg("dim", ` ${"─".repeat(fill)}`)}`;
			const lines = [truncateToWidth(header, width, "")];
			if (body !== "") {
				for (const line of new Text(theme.fg("text", theme.italic(body)), 0, 0).render(innerWidth)) {
					lines.push(truncateToWidth(`${indent}${line}`, width, ""));
				}
			}
			return lines;
		},
	};
}

export function renderCarriedInputMessage(message: PiCustomMessage, options: MessageRenderOptions, theme: Theme): Component {
	const { text, images } = extractContent(message.content);
	const imageNote = images === 0 ? "" : images === 1 ? "[image]" : `[${images} images]`;
	const display = [text.trimEnd(), imageNote].filter(Boolean).join("\n\n");
	const container = new Container();
	const pad = Math.max(0, options.outputPad);
	container.addChild(new Text(theme.fg("dim", "↳ carried"), pad, 0));
	if (display !== "") {
		container.addChild(new Markdown(display, pad, 1, getMarkdownTheme(), {
			color: (chunk) => theme.fg("userMessageText", chunk),
			bgColor: (chunk) => theme.bg("userMessageBg", chunk),
		}));
	}
	return container;
}

export function registerMessageRenderers(pi: ExtensionAPI): void {
	if (typeof pi.registerMessageRenderer === "function") {
		pi.registerMessageRenderer(RESET_LAST_WORD_TYPE, renderLastWordMessage);
		pi.registerMessageRenderer(CARRIED_INPUT_TYPE, renderCarriedInputMessage);
	}
	if (typeof pi.registerEntryRenderer === "function") {
		pi.registerEntryRenderer(BOOT_SUMMARY_TYPE, renderBootSummaryEntry);
	}
}
