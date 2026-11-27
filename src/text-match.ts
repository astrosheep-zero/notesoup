/** Expected search-query refusal, distinct from any other Error an operation may raise. */
export class InvalidQueryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InvalidQueryError";
	}
}

/** Missing/empty queries disable filtering; empty list entries are ignored, not OR wildcards. */
export function searchQueries(query: unknown): string[] {
	const candidates = query === undefined ? [] : typeof query === "string" ? [query] : query;
	if (!Array.isArray(candidates)) throw new InvalidQueryError("`query` must be a string or a list of strings.");
	if (!candidates.every((candidate) => typeof candidate === "string")) throw new InvalidQueryError("Every item in the `query` list must be a string.");
	return candidates.filter((candidate) => candidate !== "") as string[];
}

/** Longest fitting code-point prefix, without inserted markers. Callers report omissions. */
export function prefixFit(text: string, fits: (content: string) => boolean): string {
	if (fits(text)) return text;
	const chars = Array.from(text);
	// Serialized size is non-decreasing in the kept count, so the largest fitting prefix is
	// found by a monotone binary search instead of a quadratic shrink loop.
	let low = 0;
	let high = chars.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (fits(chars.slice(0, mid).join(""))) low = mid;
		else high = mid - 1;
	}
	return chars.slice(0, low).join("");
}

/** Compile literal Unicode case-insensitive patterns once per search operation. */
export function compileSearchQueries(queries: readonly string[]): RegExp[] {
	return queries.map((query) => new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu"));
}

/** Count Unicode code points in `text.slice(0, utf16End)` without allocating an array. */
export function codePointCount(text: string, utf16End = text.length): number {
	let count = utf16End;
	for (let i = 0; i < utf16End - 1; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				count--;
				i++;
			}
		}
	}
	return count;
}

/** Slice `[start, start + limit)` code points without splitting the entire string into an array. */
export function sliceCodePoints(text: string, start: number, limit: number): { text: string; truncated: boolean } {
	const len = text.length;
	let utf16Start = 0;
	let cp = 0;
	while (cp < start && utf16Start < len) {
		const code = text.charCodeAt(utf16Start);
		utf16Start += code >= 0xd800 && code <= 0xdbff && utf16Start + 1 < len && text.charCodeAt(utf16Start + 1) >= 0xdc00 && text.charCodeAt(utf16Start + 1) <= 0xdfff ? 2 : 1;
		cp++;
	}
	let utf16End = utf16Start;
	let taken = 0;
	while (taken < limit && utf16End < len) {
		const code = text.charCodeAt(utf16End);
		utf16End += code >= 0xd800 && code <= 0xdbff && utf16End + 1 < len && text.charCodeAt(utf16End + 1) >= 0xdc00 && text.charCodeAt(utf16End + 1) <= 0xdfff ? 2 : 1;
		taken++;
	}
	const truncated = start > 0 || utf16End < len;
	return { text: truncated ? text.slice(utf16Start, utf16End) : text, truncated };
}

/**
 * Code-point offset of the earliest case-insensitive literal match, or -1 when
 * none occurs. Match against the original text so Unicode casing cannot shift offsets.
 */
export function earliestMatchOffsetChars(text: string, queries: readonly (string | RegExp)[]): number {
	let earliest = -1;
	for (const query of queries) {
		const pattern = typeof query === "string" ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu") : query;
		const index = pattern.exec(text)?.index ?? -1;
		if (index < 0) continue;
		if (earliest < 0 || index < earliest) earliest = index;
	}
	return earliest < 0 ? -1 : codePointCount(text, earliest);
}
