import { extractToolEnvelope, stripToolPrefix } from "@astrosheep/paseo-ui/envelope";

// Paseo's Pi and Claude adapters use different tool-result envelopes.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Strip only Notesoup's exact MCP server prefix, never another server's. */
export function notesoupToolName(name: string): string {
  if (!name.startsWith("mcp__notesoup__")) return name;
  return stripToolPrefix(name, "notesoup") ?? name;
}

/** Pi live/history: content blocks. Claude: buildToolOutput's output field. */
export function resultText(output: unknown): string | undefined {
  if (!isRecord(output)) return undefined;
  return extractToolEnvelope(output).text;
}

/** Claude failures have no output; handleToolResult preserves the raw block in error. */
export function resultError(output: unknown, error: unknown): string {
  const envelope = extractToolEnvelope(isRecord(output) ? output : undefined, error);
  return envelope.text ?? envelope.errorFull ?? "failed";
}
