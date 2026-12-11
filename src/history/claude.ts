/** Claude's persisted main transcript -> the shared history projection. No inference-context API. */
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { contentText, projectHistory, type DecodedHistoryItem, type DecodedHistoryWindow, type HistoryProjection } from "./history.js";

const STREAM_FILE_BYTES = 64 * 1024 * 1024;

class UnpersistedClaudeHead extends Error {
	constructor() { super("Claude history active head is not persisted yet; retry after the transcript write"); }
}

type Row = Record<string, unknown>;
type WindowPosition = { ordinal: number } | { unknownAncestor: string };
type Version = { row: Row; ancestorUuid?: string; ancestor?: Version; fallbackAncestorUuid?: string; fallbackAncestor?: Version; position?: WindowPosition };
type Node = { first: Version; latest: Version; items: DecodedHistoryItem[] };
export type ClaudeHistorySource = { sessionId: string; transcriptPath: string; headUuid?: string };
/** Claude graph evidence stays in the adapter; shared queries only see addressed windows. */
export type ClaudeHistoryProjection = HistoryProjection & { missingAncestors: string[]; currentWindowOrdinal: number | undefined };
const MESSAGE_TYPES = new Set(["user", "assistant", "system", "attachment"]);
const NON_TEXT_BLOCKS = new Set(["thinking", "redacted_thinking", "image", "document", "audio", "video", "server_tool_use", "web_search_tool_result", "tool_reference"]);
function object(value: unknown): value is Row { return typeof value === "object" && value !== null && !Array.isArray(value); }
function requiredString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`invalid Claude transcript ${field}`);
	return value;
}
function parent(row: Row): string | undefined {
	if (row.parentUuid === null) return undefined;
	return requiredString(row.parentUuid, "parentUuid");
}
function boundary(row: Row): boolean { return row.type === "system" && row.subtype === "compact_boundary"; }
/** Claude can point `logicalParentUuid` at a trailing virtual entry in `preservedMessages.allUuids` while `preservedSegment.tailUuid` is persisted. */
function virtualLogicalParentFallback(row: Row): string | undefined {
	if (!boundary(row) || typeof row.logicalParentUuid !== "string") return undefined;
	const meta = row.compactMetadata;
	if (!object(meta) || !object(meta.preservedSegment) || !object(meta.preservedMessages)) return undefined;
	const tail = meta.preservedSegment.tailUuid;
	const all = meta.preservedMessages.allUuids;
	const persisted = meta.preservedMessages.uuids;
	if (typeof tail !== "string" || tail.length === 0 || !Array.isArray(all)) return undefined;
	const tailIndex = all.indexOf(tail);
	const logicalIndex = all.indexOf(row.logicalParentUuid);
	if (tailIndex < 0 || logicalIndex <= tailIndex) return undefined;
	if (Array.isArray(persisted) && persisted.includes(row.logicalParentUuid)) return undefined;
	return tail;
}

/** A trailing incomplete write is not a committed line. Valid unterminated JSON is still readable. */
function rowsOf(text: string): Row[] {
	const lines = text.split("\n"), rows: Row[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		if (line.trim() === "") continue;
		let value: unknown;
		try { value = JSON.parse(line); }
		catch {
			if (index === lines.length - 1 && !text.endsWith("\n")) break;
			throw new Error(`malformed Claude transcript JSON at line ${index + 1}`);
		}
		if (!object(value) || typeof value.type !== "string") throw new Error(`invalid Claude transcript record at line ${index + 1}`);
		rows.push(value);
	}
	return rows;
}

/** Only recorded visible text; never stringify unknown blocks or attachment internals (thinking included). */
function blocksOf(value: unknown): Row[] {
	if (typeof value === "string") return [{ type: "text", text: value }];
	if (!Array.isArray(value)) throw new Error("invalid Claude transcript message content");
	return value.map((block) => {
		if (!object(block) || typeof block.type !== "string") throw new Error("invalid Claude transcript content block");
		if (block.type === "text") {
			if (typeof block.text !== "string") throw new Error("invalid Claude transcript text block");
		} else if (block.type !== "tool_use" && block.type !== "tool_result" && !NON_TEXT_BLOCKS.has(block.type)) {
			throw new Error(`unsupported Claude transcript content block: ${block.type}`);
		}
		return block;
	});
}
function decode(row: Row, seq: number): DecodedHistoryItem[] {
	// A system record without a body is graph metadata, not a message.
	if (row.type === "system" && row.content == null) return [];
	const common = { windowId: "", ...(typeof row.timestamp === "string" ? { createdAt: row.timestamp } : {}) };
	let blocks: Row[], role: DecodedHistoryItem["role"];
	if (row.type === "user" || row.type === "assistant") {
		if (!object(row.message) || row.message.role !== row.type) throw new Error("invalid Claude transcript message role");
		blocks = blocksOf(row.message.content);
		role = row.isCompactSummary === true || row.isMeta === true ? "system" : row.type;
	} else if (row.type === "system") {
		blocks = blocksOf(row.content);
		role = "system";
	} else {
		// Old/new attachments are graph nodes even when they put no bytes in the request.
		// `rendered` is a list of native rendered messages, not raw attachment payloads.
		if (row.rendered === undefined) blocks = [];
		else if (Array.isArray(row.rendered)) blocks = row.rendered.flatMap((message) => {
			if (!object(message)) throw new Error("invalid Claude transcript rendered attachment");
			return blocksOf(message.content);
		});
		else throw new Error("invalid Claude transcript rendered attachment");
		role = "system";
	}
	const items: DecodedHistoryItem[] = [{ ...common, seq, role, text: contentText(blocks) }];
	for (const block of blocks) {
		if (block.type === "tool_use") {
			if (!object(block.input)) throw new Error("invalid Claude transcript tool arguments");
			items.push({ ...common, seq: seq + items.length, role: "tool_call", text: "", toolName: requiredString(block.name, "tool name"), toolCallId: requiredString(block.id, "tool id"), arguments: block.input });
		} else if (block.type === "tool_result") {
			if (block.is_error !== undefined && typeof block.is_error !== "boolean") throw new Error("invalid Claude transcript tool error flag");
			const output = block.content === undefined ? "" : contentText(blocksOf(block.content));
			items.push({ ...common, seq: seq + items.length, role: "tool", text: output, toolCallId: requiredString(block.tool_use_id, "tool result id"), toolError: block.is_error === true });
		}
	}
	return items;
}

/**
 * The protocol tags a complete boot carries; `context_window` is the pre-rename spelling that
 * sessions and Claude transcripts already on disk still use, so both stay readable.
 */
const BOOT_IDENTITY = /^<(?:notesoup:window_identity|context_window)>\nAgent name: claude \(/;
const BOOT_PROTOCOL_OPEN = /\n<(?:notesoup:notes_protocol|context_window_protocol)>\n/;
const BOOT_PROTOCOL_CLOSE = /\n<\/(?:notesoup:notes_protocol|context_window_protocol)>/;

/** Match the complete retained notesoup boot, not a casually quoted window-id line. */
function bootOrdinal(row: Row, retained: boolean): number | undefined {
	if (!retained || row.type !== "user" || !object(row.message)) return undefined;
	const text = contentText(row.message.content);
	if (!BOOT_IDENTITY.test(text) || !BOOT_PROTOCOL_OPEN.test(text) || !BOOT_PROTOCOL_CLOSE.test(text)) return undefined;
	// A fork copies the retained boot verbatim. Its ordinal survives, while
	// public window ids below always belong to the current transcript session.
	const suffix = /^Current context window id: claude:[^\n]+:(\d+)$/m.exec(text)?.[1];
	if (suffix === undefined) return undefined;
	const ordinal = Number(suffix);
	return Number.isSafeInteger(ordinal) ? ordinal : undefined;
}

/** All addresses are allocated on the full first-occurrence log, before branch selection. */
export function claudeHistoryFromJsonl(text: string, source: Omit<ClaudeHistorySource, "transcriptPath">): ClaudeHistoryProjection {
	return claudeHistoryFromRows(rowsOf(text), source);
}

function claudeHistoryFromRows(rows: Row[], source: Omit<ClaudeHistorySource, "transcriptPath">): ClaudeHistoryProjection {
	const nodes = new Map<string, Node>();
	let nextSeq = 1;
	for (const row of rows) {
		// Ignore non-message records, including future metadata. If selected ancestry
		// reaches a skipped UUID, it becomes a gap, never permission to expose its payload.
		if (!MESSAGE_TYPES.has(row.type as string)) continue;
		const uuid = requiredString(row.uuid, "uuid");
		parent(row);
		if (row.sessionId !== source.sessionId) throw new Error("Claude transcript belongs to a different session");
		if (row.isSidechain === true || row.agentId !== undefined) throw new Error("Claude history supports only the main session transcript");
		// Resolve the window in the graph as it existed at this append, not the final
		// rewritten tree. A preserved old row stays in its original window; a NEW child
		// of its rewritten version belongs to the new window.
		const ancestor = boundary(row) && typeof row.logicalParentUuid === "string" ? row.logicalParentUuid : parent(row);
		const fallbackAncestorUuid = virtualLogicalParentFallback(row);
		const version: Version = {
			row,
			ancestorUuid: ancestor,
			ancestor: ancestor === undefined ? undefined : nodes.get(ancestor)?.latest,
			...(fallbackAncestorUuid === undefined ? {} : { fallbackAncestorUuid, fallbackAncestor: nodes.get(fallbackAncestorUuid)?.latest }),
		};
		const previous = nodes.get(uuid);
		if (previous) {
			// Native resume/compaction rewrites provenance and parent links, not logical identities.
			if (previous.first.row.type !== row.type || !["message", "content", "rendered"].every((field) => isDeepStrictEqual(previous.first.row[field], row[field]))) {
				throw new Error(`conflicting Claude transcript duplicate UUID: ${uuid}`);
			}
			previous.latest = version;
			continue;
		}
		const items = decode(row, nextSeq);
		nextSeq += items.length;
		nodes.set(uuid, { first: version, latest: version, items });
	}
	const missingAncestors = new Set<string>();
	function positionOf(version: Version): WindowPosition {
		// Resolve long chains iteratively. A gap destroys ordinal evidence, not the
		// confirmed suffix. Only a retained boot can re-anchor that suffix's ordinal.
		const chain: Version[] = [], calculating = new Set<Version>();
		let cursor = version;
		let before: WindowPosition = { ordinal: 0 };
		while (cursor.position === undefined) {
			// Forward references use the parent's first eventual version, not a rewrite.
			cursor.ancestor ??= cursor.ancestorUuid === undefined ? undefined : nodes.get(cursor.ancestorUuid)?.first;
			if (cursor.ancestor === undefined && cursor.fallbackAncestorUuid !== undefined) {
				cursor.ancestor = cursor.fallbackAncestor ?? nodes.get(cursor.fallbackAncestorUuid)?.first;
			}
			if (calculating.has(cursor)) throw new Error("cyclic Claude transcript ancestry");
			calculating.add(cursor);
			chain.push(cursor);
			if (cursor.ancestorUuid !== undefined && cursor.ancestor === undefined) {
				missingAncestors.add(cursor.ancestorUuid);
				before = { unknownAncestor: cursor.ancestorUuid };
				break;
			}
			if (cursor.ancestor === undefined) break;
			cursor = cursor.ancestor;
		}
		before = cursor.position ?? before;
		for (const current of chain.reverse()) {
			const retained = current.row.isCompactSummary === true || (current.ancestor !== undefined && boundary(current.ancestor.row));
			const marked = bootOrdinal(current.row, retained);
			current.position = marked !== undefined
				? { ordinal: "ordinal" in before ? Math.max(before.ordinal, marked) : marked }
				: "ordinal" in before ? { ordinal: before.ordinal + (boundary(current.row) ? 1 : 0) } : before;
			before = current.position;
		}
		return version.position!;
	}
	if (!source.headUuid) throw new Error("Claude history has no confirmed active head yet; wait for a main-session append after startup/resume");
	if (!nodes.has(source.headUuid)) throw new UnpersistedClaudeHead();

	// The inference tree uses the latest rewritten parents. At a compact boundary the logical
	// parent and preserved segments use ORIGINAL ancestry: the old context is still history.
	const selected = new Set<string>(), visited = new Set<string>(), visiting = new Set<string>();
	type Visit = { uuid: string; historical: boolean; exit?: boolean };
	const stack: Visit[] = [{ uuid: source.headUuid, historical: false }];
	while (stack.length > 0) {
		const step = stack.pop()!, { uuid, historical } = step;
		const key = `${historical ? "old" : "live"}:${uuid}`;
		if (step.exit) { visiting.delete(key); visited.add(key); continue; }
		if (visited.has(key)) continue;
		if (visiting.has(key)) throw new Error("cyclic Claude transcript ancestry");
		visiting.add(key);
		stack.push({ ...step, exit: true });
		const node = nodes.get(uuid);
		if (!node) { missingAncestors.add(uuid); continue; }
		selected.add(uuid);
		const row = (historical ? node.first : node.latest).row;
		const ancestor = parent(row);
		if (ancestor !== undefined) stack.push({ uuid: ancestor, historical });
		if (!boundary(row)) continue;
		if (row.logicalParentUuid != null) {
			const logicalParent = requiredString(row.logicalParentUuid, "logicalParentUuid");
			const fallback = virtualLogicalParentFallback(row);
			if (nodes.has(logicalParent) || fallback === undefined || !nodes.has(fallback)) {
				stack.push({ uuid: logicalParent, historical: true });
			}
		}
		const meta = row.compactMetadata;
		if (!object(meta)) continue;
		if (object(meta.preservedSegment)) {
			for (const field of ["headUuid", "tailUuid"]) if (meta.preservedSegment[field] !== undefined) stack.push({ uuid: requiredString(meta.preservedSegment[field], field), historical: true });
		}
		if (object(meta.preservedMessages)) {
			const uuids = meta.preservedMessages.allUuids ?? meta.preservedMessages.uuids;
			if (uuids === undefined) continue;
			if (!Array.isArray(uuids)) throw new Error("invalid Claude preserved messages");
			for (const id of uuids) {
				const uuid = requiredString(id, "preserved UUID");
				// allUuids also names virtual/non-persisted attachments. It is auxiliary
				// evidence, not a reason to pretend the stored parent chain is missing.
				if (nodes.has(uuid)) stack.push({ uuid, historical: true });
			}
		}
	}

	const current = positionOf(nodes.get(source.headUuid)!.latest);
	const windowId = (position: WindowPosition) => `claude:${source.sessionId}:${"ordinal" in position ? position.ordinal : `unknown:${position.unknownAncestor}`}`;
	const windowsById = new Map<string, DecodedHistoryWindow & { ordinal?: number }>();
	const branchSeqs = new Set<number>();
	let maxOrdinal = "ordinal" in current ? current.ordinal : 0;
	let cwd: string | undefined;
	for (const [uuid, node] of nodes) {
		if (!selected.has(uuid)) continue;
		if (typeof node.first.row.cwd === "string" && node.first.row.cwd.length > 0) cwd = node.first.row.cwd;
		const position = positionOf(node.first);
		if ("ordinal" in position) maxOrdinal = Math.max(maxOrdinal, position.ordinal);
		const id = windowId(position);
		let window = windowsById.get(id);
		if (!window) {
			window = { windowId: id, ...("ordinal" in position ? { ordinal: position.ordinal } : {}), items: [] };
			windowsById.set(id, window);
		}
		window.createdAt ??= node.items[0]?.createdAt;
		for (const item of node.items) { branchSeqs.add(item.seq); window.items.push({ ...item, windowId: id }); }
	}
	// Preserve complete-history empty windows (including copied boot ordinals).
	// With gaps, report only evidenced windows, never invent the missing ordinals.
	if (missingAncestors.size === 0) {
		for (let ordinal = 0; ordinal <= maxOrdinal; ordinal++) {
			const id = windowId({ ordinal });
			if (!windowsById.has(id)) windowsById.set(id, { windowId: id, ordinal, items: [] });
		}
	}
	// Forward references can put a newer numbered window on disk first. Unknown
	// segments are a separate, unordered group, not an inferred place in that timeline.
	const windows = [...windowsById.values()].sort((a, b) => a.ordinal === undefined
		? b.ordinal === undefined ? 0 : 1
		: b.ordinal === undefined ? -1 : a.ordinal - b.ordinal);
	return { ...projectHistory(windows, nextSeq - 1, branchSeqs, cwd), missingAncestors: [...missingAncestors], currentWindowOrdinal: "ordinal" in current ? current.ordinal : undefined };
}

/** Offline files have no live append binding: prefer non-attachment leaves, then transcript order. */
export function offlineClaudeHead(text: string): string {
	return offlineClaudeHeadFromRows(rowsOf(text));
}

function offlineClaudeHeadFromRows(rows: Row[]): string {
	const latest = new Map<string, Row>();
	for (const row of rows) {
		if (!MESSAGE_TYPES.has(row.type as string)) continue;
		const uuid = requiredString(row.uuid, "uuid");
		latest.delete(uuid);
		latest.set(uuid, row);
	}
	const ancestors = new Set<string>();
	for (const row of latest.values()) {
		const id = parent(row);
		if (id !== undefined) ancestors.add(id);
		if (!boundary(row)) continue;
		if (typeof row.logicalParentUuid === "string") ancestors.add(row.logicalParentUuid);
		const meta = row.compactMetadata;
		if (!object(meta)) continue;
		if (object(meta.preservedSegment)) {
			for (const field of ["headUuid", "tailUuid"]) {
				if (typeof meta.preservedSegment[field] === "string") ancestors.add(meta.preservedSegment[field]);
			}
		}
		if (object(meta.preservedMessages)) {
			const uuids = meta.preservedMessages.allUuids ?? meta.preservedMessages.uuids;
			if (Array.isArray(uuids)) for (const uuid of uuids) if (typeof uuid === "string") ancestors.add(uuid);
		}
	}
	const leaves = [...latest.keys()].filter((uuid) => !ancestors.has(uuid));
	if (leaves.length === 0) throw new Error("Offline Claude transcript has 0 possible heads");
	const nonAttachments = leaves.filter((uuid) => latest.get(uuid)!.type !== "attachment");
	const candidates = nonAttachments.length ? nonAttachments : leaves;
	return candidates.at(-1)!;
}

/** Select an offline head and build its projection from the same decoded records. */
export function offlineClaudeHistoryFromJsonl(text: string, sessionId: string): ClaudeHistoryProjection {
	const rows = rowsOf(text);
	return claudeHistoryFromRows(rows, { sessionId, headUuid: offlineClaudeHeadFromRows(rows) });
}

/** Stream oversized Claude JSONL files line-by-line so >512 MiB transcripts never hit V8's string limit. */
export async function offlineClaudeHistoryFromFile(path: string, sessionId: string, sizeHint?: number): Promise<ClaudeHistoryProjection> {
	const size = sizeHint ?? (await stat(path)).size;
	if (size < STREAM_FILE_BYTES) return offlineClaudeHistoryFromJsonl(await readFile(path, "utf8"), sessionId);
	const rows: Row[] = [];
	const decoder = new StringDecoder("utf8");
	let remainder = "";
	let lineNumber = 0;
	const parseLine = (line: string, allowIncompleteTail: boolean) => {
		if (line.trim() === "") return;
		let value: unknown;
		try { value = JSON.parse(line); }
		catch {
			if (allowIncompleteTail) return;
			throw new Error(`malformed Claude transcript JSON at line ${lineNumber}`);
		}
		if (!object(value) || typeof value.type !== "string") throw new Error(`invalid Claude transcript record at line ${lineNumber}`);
		if (MESSAGE_TYPES.has(value.type)) rows.push(value);
	};
	for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
		const text = remainder + decoder.write(chunk as Buffer);
		let start = 0;
		for (let nl = text.indexOf("\n"); nl >= 0; nl = text.indexOf("\n", start)) {
			lineNumber++;
			parseLine(text.slice(start, nl), false);
			start = nl + 1;
		}
		remainder = text.slice(start);
	}
	remainder += decoder.end();
	if (remainder.length > 0) {
		lineNumber++;
		parseLine(remainder, true);
	}
	return claudeHistoryFromRows(rows, { sessionId, headUuid: offlineClaudeHeadFromRows(rows) });
}

export async function readClaudeHistory(source: ClaudeHistorySource, { waitForHead = false } = {}): Promise<ClaudeHistoryProjection> {
	if (!source || typeof source.transcriptPath !== "string" || !source.transcriptPath || typeof source.sessionId !== "string") throw new Error("Claude history transcript_path is unavailable");
	const snapshot = { ...source };
	const read = async () => claudeHistoryFromJsonl(await readFile(snapshot.transcriptPath, "utf8"), snapshot);
	if (!waitForHead || !snapshot.headUuid) return read();
	const revision = async () => {
		const { dev, ino, size, mtimeNs, ctimeNs } = await stat(snapshot.transcriptPath, { bigint: true });
		return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
	};
	let seen = await revision();
	try { return await read(); }
	catch (error) {
		if (!(error instanceof UnpersistedClaudeHead)) throw error;
		// A kept append can reach the tool before its disk write. Only retry that same
		// head, and only reparse on file changes. Never fall back to an offline leaf.
		for (const delay of [50, 100, 200, 300, 350]) {
			await sleep(delay);
			const current = await revision();
			if (current === seen) continue;
			seen = current;
			try { return await read(); }
			catch (retry) { if (!(retry instanceof UnpersistedClaudeHead)) throw retry; }
		}
		throw error;
	}
}
