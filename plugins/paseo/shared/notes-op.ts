import { z } from "zod";

/** Client display budget, including the omission line; source history stays unchanged. */
export const OUTPUT_DISPLAY_MAX_CHARS = 32_000;
export const COLLAPSED_PREVIEW_MAX_CHARS = 1_000;
export function outputPreview(text: string, maxChars = OUTPUT_DISPLAY_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  const middle = "\n\n… Showing the beginning and end; the middle is hidden in this preview. …\n\n";
  const headChars = Math.floor((maxChars - middle.length) / 2);
  // Budget in UTF-16 units, but never split a surrogate pair.
  const head = text.slice(0, headChars).replace(/[\uD800-\uDBFF]$/, "");
  const tail = text.slice(-(maxChars - middle.length - headChars)).replace(/^[\uDC00-\uDFFF]/, "");
  return head + middle + tail;
}

export const NOTES_OP_KIND = "notes-op";
export const NOTES_OP_TOOLS = ["notes_read", "notes_write", "notes_update"] as const;
export type NotesOpTool = (typeof NOTES_OP_TOOLS)[number];

export const notesOpSchema = z.object({
  op: z.enum(["read", "write", "update"]),
  address: z.string(),
  status: z.enum(["running", "completed", "failed"]),
  error: z.string().optional(),
  // read
  text: z.string().optional(),
  // write
  preview: z.string().optional(),
  // update
  diff: z.string().optional(),
  renamedFrom: z.string().optional(),
  crumpled: z.boolean().optional(),
});
export type NotesOp = z.infer<typeof notesOpSchema>;

const FRONTMATTER_KEY = /^(?:origin|created|updated|pinned|budget|readonly|description|crumpled|project):(?:\s|$)/;

/** First added body line of a diff, skipping YAML frontmatter hunks and line-number prefixes. */
export function addedBodyLine(diff: string): string | undefined {
  let inFrontmatter = false;
  let sawBody = false;
  let sawBreak = false;
  for (const line of diff.split("\n")) {
    if (inFrontmatter && line.trim() === "...") {
      sawBreak = true;
      continue;
    }
    const match = /^([ +-])(?:\s*(\d+)\s+[+-](?=\s|$)|\s*(\d+))?\s?(.*)$/.exec(line);
    if (!match) continue;
    const kind = match[1]!;
    const lineNo = Number(match[2] ?? match[3] ?? 0);
    const trimmed = match[4]!.trim();
    if (!sawBody) {
      if (!inFrontmatter) {
        if ((trimmed === "---" && lineNo <= 1) || FRONTMATTER_KEY.test(trimmed)) {
          inFrontmatter = true;
          continue;
        }
        if (trimmed !== "") sawBody = true;
      } else {
        if (trimmed === "---" && (lineNo === 0 || lineNo > 1)) {
          inFrontmatter = false;
          sawBody = true;
          continue;
        }
        if (sawBreak && trimmed !== "---" && !FRONTMATTER_KEY.test(trimmed)) {
          inFrontmatter = false;
          sawBody = true;
        } else {
          continue;
        }
      }
    }
    if (kind === "+" && trimmed !== "") return trimmed;
  }
  return undefined;
}

function firstNonEmptyLine(text: string): string | undefined {
  const line = text.split("\n").find((l) => l.trim() !== "");
  return line?.trim();
}

/** Collapsed one-line preview for read, write, and update cards; undefined for crumples or pure metadata updates. */
export function collapsedPeek(data: NotesOp): { text: string; isAdded: boolean } | undefined {
  if (data.crumpled) return undefined;
  if (data.diff !== undefined) {
    const added = addedBodyLine(data.diff);
    return added === undefined ? undefined : { text: added, isAdded: true };
  }
  const source = data.preview ?? data.text;
  if (source === undefined) return undefined;
  const line = firstNonEmptyLine(source);
  return line === undefined ? undefined : { text: line, isAdded: false };
}
