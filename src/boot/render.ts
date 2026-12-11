import type { NotesNamespace, NotesSnapshot } from "./snapshot.js";
import { effectiveNotePolicy, isDefaultPinnedPath, MAX_DESCRIPTION_CHARS, MAX_PINNED_NOTES, noteBudgetWarnings, pinnedPageOrder, renderWarnings, truncateToChars } from "../notes/policy.js";
import { collapseDescription } from "../notes/frontmatter.js";
import type { NoteRow } from "../notes/index.js";
import { codePointCount, sliceCodePoints } from "../text-match.js";
import { WINDOW_IDENTITY_OPEN_TAG, WINDOW_IDENTITY_CLOSE_TAG, MAPS_BLOCK, NAMELESS_AGENT, renderProtocolBlock, type BootToolNames } from "./text.js";

function relativeTime(timestamp: number, now: number): string {
	const seconds = Math.trunc((timestamp - now) / 1000);
	if (seconds === 0) return "just now";
	const [unit, size] = ([["d", 86400], ["h", 3600], ["m", 60], ["s", 1]] as const)
		.find(([unit, size]) => Math.abs(seconds) >= size || unit === "s")!;
	const amount = `${Math.abs(Math.trunc(seconds / size))}${unit}`;
	return seconds > 0 ? `in ${amount}` : `${amount} ago`;
}

/** The shelf index is bounded: enough to find a page, never the whole drawer. */
export const SHELF_INDEX_MAX_ENTRIES = 25;
export const SHELF_INDEX_MAX_CHARS = 4096;
/** A fallback title is the note's own first heading or line, cut short. */
export const FALLBACK_TITLE_MAX_CHARS = 80;

function truncated(text: string, max: number): string {
	const cut = sliceCodePoints(text, 0, max);
	return cut.truncated ? `${cut.text}…` : cut.text;
}

function feedTitle(body: string): string | undefined {
	const lines = body.split("\n");
	const heading = lines.find((line) => /^#+\s+\S/.test(line));
	const raw = (heading ? heading.replace(/^#+\s+/, "") : lines.find((line) => line.trim().length > 0) ?? "").trim();
	return raw.length === 0 ? undefined : truncated(raw, FALLBACK_TITLE_MAX_CHARS);
}

/** Oversized descriptions are cut for display in the boot index. */
function summaryOf(row: NoteRow): string | undefined {
	if (typeof row.meta.description === "string") {
		const collapsed = collapseDescription(row.meta.description);
		return collapsed === undefined ? undefined : truncated(collapsed, MAX_DESCRIPTION_CHARS);
	}
	return feedTitle(row.body);
}

/** One index entry: where the page sits, how fresh it is, and one line saying whether to open it. */
function indexLine(row: NoteRow, openedAt: number): string {
	const locator = `${row.address} · ${relativeTime(row.meta.updatedAt, openedAt)}`;
	const summary = summaryOf(row);
	return summary === undefined ? locator : `${locator} — ${summary}`;
}

/** An underlined header is the classical plain-text document heading: no renderer required. */
function section(label: string, body: string): string {
	return `${label}\n${"─".repeat(codePointCount(label))}\n\n${body}`;
}

export type BootPinnedNote = {
	readonly address: string;
	readonly chars: number;
	readonly default?: boolean;
	readonly truncated?: boolean;
	readonly summary?: string;
};

export type BootNotesSummary = {
	readonly pinned: readonly BootPinnedNote[];
	readonly omittedPinned: readonly string[];
	readonly indexed: number;
	readonly unavailable: readonly string[];
};

const BOOT_SCOPE_ORDER: ReadonlyArray<NotesNamespace["scope"]> = ["session", "project", "agent", "model", "human"];

/** Compact UI summary of what `renderBootContext` injects from `snapshot`, using identical pin and truncation rules. */
export function summarizeBootNotes(snapshot: NotesSnapshot): BootNotesSummary {
	const pinned: BootPinnedNote[] = [];
	const omittedPinned: string[] = [];
	let indexed = 0;
	const unavailable = snapshot.unavailable.map((namespace) => namespace.label);
	for (const scope of BOOT_SCOPE_ORDER) {
		if (snapshot.unavailable.some((failed) => failed.scope === scope)) continue;
		const rows = (snapshot.namespaces.get(scope) ?? []).filter((row) => row.meta.crumpledAt === undefined);
		const pins = rows.filter((row) => effectiveNotePolicy(row.meta, row.path).pinned)
			.sort((a, b) => pinnedPageOrder(a.path) - pinnedPageOrder(b.path) || a.path.localeCompare(b.path));
		for (const row of pins.slice(0, MAX_PINNED_NOTES)) {
			const policy = effectiveNotePolicy(row.meta, row.path);
			const cut = truncateToChars(row.body, policy.budget);
			const summary = summaryOf(row);
			pinned.push({
				address: row.address,
				chars: cut.totalChars,
				...(isDefaultPinnedPath(row.path) ? { default: true } : {}),
				...(cut.truncated ? { truncated: true } : {}),
				...(summary === undefined ? {} : { summary }),
			});
		}
		for (const row of pins.slice(MAX_PINNED_NOTES)) omittedPinned.push(row.address);
		indexed += rows.length - pins.length;
	}
	return { pinned, omittedPinned, indexed, unavailable };
}

/** One closed boot snapshot: five tabbed shelves, current hands first, durable last; each shelf keeps its pinned pages and an auto-indexed glimpse of the rest. */
function notesIndex(snapshot: NotesSnapshot, tools: BootToolNames, agentName: string, modelName: string): string {
	const namespaces: ReadonlyArray<{ scope: NotesNamespace["scope"]; label: string }> = [
		{ scope: "session", label: "no @ — this session" },
		{ scope: "project", label: "@project — this project" },
		{ scope: "agent", label: agentName === NAMELESS_AGENT ? "@self — every nameless agent shares this" : `@self — ${agentName} only` },
		{ scope: "model", label: `@model — ${modelName} only` },
		{ scope: "human", label: "@human — the human" },
	];

	const shelves: string[] = [];
	for (const namespace of namespaces) {
		if (snapshot.unavailable.some((failed) => failed.scope === namespace.scope)) {
			shelves.push(section(namespace.label, `This drawer wouldn't open. Try \`${tools.notesList}\` again.`));
			continue;
		}
		const rows = (snapshot.namespaces.get(namespace.scope) ?? []).filter((row) => row.meta.crumpledAt === undefined);
		const pins = rows.filter(row => effectiveNotePolicy(row.meta, row.path).pinned)
			.sort((a, b) => pinnedPageOrder(a.path) - pinnedPageOrder(b.path) || a.path.localeCompare(b.path));
		const pinned = pins.slice(0, MAX_PINNED_NOTES);
		const unpinned = rows.filter(row => !effectiveNotePolicy(row.meta, row.path).pinned);
		// Both caps count joined lines; the first entry is always admitted, so a huge shelf still
		// shows its freshest page plus an honest count of what was left behind.
		const index: string[] = [];
		let usedChars = 0;
		for (const row of unpinned) {
			if (index.length >= SHELF_INDEX_MAX_ENTRIES) break;
			const line = indexLine(row, snapshot.openedAt);
			const nextChars = usedChars + (index.length > 0 ? 1 : 0) + codePointCount(line);
			if (index.length > 0 && nextChars > SHELF_INDEX_MAX_CHARS) break;
			index.push(line);
			usedChars = nextChars;
		}
		const omitted = unpinned.length - index.length;
		if (omitted > 0) index.push(`… and ${omitted} more (use ${tools.notesList})`);
		if (pinned.length === 0 && index.length === 0) continue;
		const parts = pinned.map(row => {
			const policy = effectiveNotePolicy(row.meta, row.path);
			const warnings = noteBudgetWarnings(row.body, policy);
			const cut = truncateToChars(row.body, policy.budget);
			const body = !cut.truncated
				? cut.text
				: `${cut.text === "" ? "" : `${cut.text}\n\n`}[truncated at ${cut.shownChars}/${cut.totalChars} chars; offset_chars=${cut.shownChars}]`;
			const note = [`── ${row.address} ──`, body, "── end of note ──"].join("\n\n");
			return warnings.length > 0 ? `${renderWarnings(warnings)}\n${note}` : note;
		});
		if (pins.length > MAX_PINNED_NOTES) {
			parts.push(renderWarnings([`only ${MAX_PINNED_NOTES} pinned notes per notebook are injected; omitted pins: ${pins.slice(MAX_PINNED_NOTES).map(row => row.address).join(", ")}. Unpin some notes or read the omitted pages with ${tools.notes}.`]));
		}
		if (index.length > 0) parts.push(pinned.length > 0 ? `── index ──\n\n${index.join("\n")}` : index.join("\n"));
		shelves.push(section(namespace.label, parts.join("\n\n")));
	}

	return shelves.length > 0
		? ["YOUR NOTES\n──────────", ...shelves].join("\n\n\n")
		: "YOUR NOTES\n──────────\n\nNone yet. A blank slate is a fine place to start — just don't finish there.";
}

export type BootWindowTree = {
	readonly trunk: string;
	readonly windows: ReadonlyArray<{
		readonly shortName: string;
		readonly firstSeq?: number;
		readonly lastSeq?: number;
		readonly isCurrent: boolean;
	}>;
};

export type BootRenderData = {
	readonly agentName: string;
	readonly modelName: string;
	readonly tree: BootWindowTree;
	readonly notes: NotesSnapshot;
	readonly tools: BootToolNames;
};

/** Render the window identity without reading notes or consulting the host. */
function renderIdentity(data: BootRenderData): string {
	// Root, the window before this one, and this one: the block is rewritten every window, so an
	// unbounded list would repeat the whole history once per window for no new information.
	const shown = new Set([0, data.tree.windows.length - 2, data.tree.windows.length - 1]);
	const windows = data.tree.windows.filter((_window, index) => shown.has(index));
	const width = Math.max(8, ...windows.map((window) => window.shortName.length));
	const lines = [
		`Agent name: ${data.agentName} (brain: ${data.modelName})`,
		"",
		data.tree.trunk,
		...windows.map((window) => {
			const range = window.firstSeq === undefined ? "" : `    ${window.firstSeq}–${window.isCurrent ? "" : window.lastSeq}`;
			const name = range ? window.shortName.padEnd(width) : window.shortName;
			return `${window.isCurrent ? "└─" : "├─"} ${name}${range}${window.isCurrent ? "    ← you are here" : ""}`;
		}),
	];
	return `${WINDOW_IDENTITY_OPEN_TAG}\n${lines.join("\n")}\n${WINDOW_IDENTITY_CLOSE_TAG}`;
}

/** Window data only: identity and the closed notes snapshot, never protocol teaching. */
export function renderBootContext(data: BootRenderData): string {
	return [renderIdentity(data), notesIndex(data.notes, data.tools, data.agentName, data.modelName)].join("\n\n");
}

/** Full boot for hosts that keep protocol teaching alongside their window data. */
export function renderBootBlock(data: BootRenderData): string {
	return [renderIdentity(data), renderProtocolBlock(data.tools, data.agentName), MAPS_BLOCK, notesIndex(data.notes, data.tools, data.agentName, data.modelName)].join("\n\n");
}
