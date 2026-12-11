/** Conservative streaming proof-of-miss. A possible hit still needs the normal strict decoder. */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import * as zlib from "node:zlib";
import { CODEX_TRANSCRIPT_MAX_BYTES } from "./codex-transcript.js";
import type { SearchMatchMode } from "../text-match.js";

const PRESENTATION = `Codex unknown arguments not recorded output nested calls complete incomplete terminal ms image audio items null
	copied subagent inference prefix omitted child-local history starts at native ordinal copied model context
	does not prove original parent event addresses compaction boundary replacement_history is an inference checkpoint
	not new conversation events opaque content omitted not recovered plaintext MCP completion without a recorded raw call
	FunctionCallOutput display without raw output encrypted content unavailable world_state snapshot patch omitted from
	the text projection not a newly spoken message native structured retained context not newly spoken dialogue`;
const HISTORY_BASE = '"history_base"';
export type HistoryPrefilter = (chunks: AsyncIterable<Uint8Array>, codex?: boolean, stopOnHit?: boolean) => Promise<boolean>;

const STREAM_HIGH_WATER_MARK = 256 * 1024;

function isHex(code: number): boolean {
	return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

/** Linear-time one-pass `\uXXXX` decoder: skips non-`\u` backslashes and bounds any trailing run to <= 6 chars. */
function decodeEscapes(source: string, final: boolean): { decoded: string; pending: string } {
	const len = source.length;
	let pending = "";
	let limit = len;
	if (!final && len > 0) {
		let end = len;
		let hexCount = 0;
		while (end > 0 && hexCount < 3 && isHex(source.charCodeAt(end - 1))) {
			end--;
			hexCount++;
		}
		if (end >= 2 && source.charCodeAt(end - 1) === 117 && source.charCodeAt(end - 2) === 92) {
			let slashStart = end - 2;
			while (slashStart > 0 && source.charCodeAt(slashStart - 1) === 92) slashStart--;
			pending = `\\u${source.slice(end, len)}`;
			limit = slashStart;
		} else if (source.charCodeAt(len - 1) === 92) {
			let slashStart = len - 1;
			while (slashStart > 0 && source.charCodeAt(slashStart - 1) === 92) slashStart--;
			pending = "\\";
			limit = slashStart;
		}
	}
	if (limit < 6) {
		return { decoded: limit === len ? source : source.slice(0, limit), pending };
	}
	let pos = source.indexOf("\\u");
	if (pos < 0 || pos >= limit) {
		return { decoded: limit === len ? source : source.slice(0, limit), pending };
	}
	let out = "";
	let cursor = 0;
	while (pos >= 0 && pos < limit) {
		if (
			pos + 6 <= limit
			&& isHex(source.charCodeAt(pos + 2))
			&& isHex(source.charCodeAt(pos + 3))
			&& isHex(source.charCodeAt(pos + 4))
			&& isHex(source.charCodeAt(pos + 5))
		) {
			let slashStart = pos;
			while (slashStart > cursor && source.charCodeAt(slashStart - 1) === 92) slashStart--;
			if (slashStart > cursor) out += source.slice(cursor, slashStart);
			out += String.fromCharCode(Number.parseInt(source.slice(pos + 2, pos + 6), 16));
			cursor = pos + 6;
			pos = source.indexOf("\\u", cursor);
		} else {
			pos = source.indexOf("\\u", pos + 2);
		}
	}
	if (cursor < limit) out += source.slice(cursor, limit);
	return { decoded: out, pending };
}

/** Compile literal Unicode case matching once, then keep only per-file token bits and a bounded tail. */
export function createHistoryPrefilter(queries: readonly string[], mode: SearchMatchMode = "any"): HistoryPrefilter {
	let overlap = HISTORY_BASE.length;
	const alternatives = queries.map((query) => (query.match(/[\p{L}\p{N}_-]+/gu) ?? []).flatMap((token) => {
		const parts = /^\d+ms$/iu.test(token) ? [token.slice(0, -2), "ms"] : [token];
		return parts.map((part) => {
			overlap = Math.max(overlap, part.length);
			return new RegExp(part, "iu");
		}).filter((literal) => !literal.test(PRESENTATION));
	}));
	// No safe tokens (or generated text alone) cannot prove a miss.
	const fallback = !alternatives.length || (mode === "all"
		? alternatives.every((tokens) => tokens.length === 0)
		: alternatives.some((tokens) => tokens.length === 0));
	return async (chunks, codex = false, stopOnHit = false) => {
		const decoder = new StringDecoder("utf8");
		const seen = alternatives.map((tokens) => tokens.map(() => false));
		let rawTail = "", normalizedTail = "", pending = "", possible = fallback;
		const scan = (chunk: string, final = false) => {
			const raw = rawTail + chunk;
			const needsNormalization = pending.length > 0 || chunk.includes("\\u") || (!final && chunk.endsWith("\\"));
			let decoded = chunk;
			if (needsNormalization) {
				const result = decodeEscapes(pending + chunk, final);
				decoded = result.decoded;
				pending = result.pending;
			} else {
				pending = "";
			}
			const normalized = decoded === chunk && normalizedTail === rawTail ? raw : normalizedTail + decoded;
			if (codex && raw.includes(HISTORY_BASE)) possible = true;
			else {
				const matched = alternatives.map((tokens, index) => {
					const bits = seen[index]!;
					for (let token = 0; token < tokens.length; token++) bits[token] ||= tokens[token]!.test(raw) || (normalized !== raw && tokens[token]!.test(normalized));
					return bits.every(Boolean);
				});
				possible = mode === "all" ? matched.every(Boolean) : matched.some(Boolean);
			}
			rawTail = raw.slice(-overlap);
			normalizedTail = normalized.slice(-overlap);
		};
		for await (const chunk of chunks) {
			if (!possible) scan(decoder.write(chunk));
			if (possible && stopOnHit) return true;
		}
		if (!possible) scan(decoder.end(), true);
		return possible;
	};
}

/** The byte budget comes from the strict Codex reader; Pi/Claude have no such native limit. */
export async function historyFileMayMatch(path: string, prefilter: HistoryPrefilter, codex = false, maxBytes = codex ? CODEX_TRANSCRIPT_MAX_BYTES : Infinity): Promise<boolean> {
	// Plain Pi/Claude files will be read and validated by the strict decoder on a possible
	// hit. Don't drain a potentially huge file just to read it from the beginning again.
	if (!codex) return prefilter(createReadStream(path, { highWaterMark: STREAM_HIGH_WATER_MARK }), false, true);
	const info = await stat(path);
	if (!info.isFile() || info.size > maxBytes) throw new Error("Unavailable Codex transcript: read size limit exceeded or not a regular file");
	// Native Codex compression is zstd; scan through EOF to enforce the decoded size limit.
	const compressed = path.endsWith(".jsonl.zst");
	if (compressed && typeof zlib.createZstdDecompress !== "function") throw new Error("Compressed Codex rollouts require Node >=22.15 (createZstdDecompress)");
	const input = createReadStream(path, { highWaterMark: STREAM_HIGH_WATER_MARK });
	const consume = async (chunks: AsyncIterable<Buffer>) => {
		let size = 0;
		async function* bounded() {
			for await (const chunk of chunks) {
				size += chunk.length;
				if (size > maxBytes) throw new Error("Unavailable Codex transcript: decoded size limit exceeded");
				yield chunk;
			}
		}
		return prefilter(bounded(), codex);
	};
	return compressed ? pipeline(input, zlib.createZstdDecompress(), consume) : pipeline(input, consume);
}
