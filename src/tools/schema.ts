import { Type, type TSchema } from "typebox";
import { Errors } from "typebox/value";
import { HistoryRoleSchema } from "../history/history.js";
export const historyRoles = (foldsWithoutRoles = false) => Type.Optional(Type.Array(HistoryRoleSchema, { minItems: 1, description: "Include only these roles: user, assistant, tool, context." + (foldsWithoutRoles ? " Omit roles to fold tool and context runs." : "") }));

/** First parameter violation; skip false subschemas so additionalProperties can name the field. */
export function paramProblem(schema: TSchema, params: unknown): string {
	const first = Errors(schema, params).find((error) => error.keyword !== "boolean");
	if (!first) return "unrecognized shape";
	const extra = first.keyword === "additionalProperties" ? `: ${(first.params as { additionalProperties: string[] }).additionalProperties.join(", ")}` : "";
	const field = first.instancePath.replace(/^\//, "").replaceAll("/", ".");
	return `${field ? `${field} ` : ""}${first.message}${extra}`;
}

/** Search query parameter: one literal, or several literals combined with OR. */
export const searchQuery = (description = "Text to look for, or a list (any match). Leave it out to just list the pages.") => Type.Union([Type.String(), Type.Array(Type.String())], { description });

/** Strict ISO date or timestamp; a missing offset denotes UTC. */
export function parseIsoTimestamp(value: string): number | undefined {
	const match = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(value);
	if (!match || match[0] !== value) return undefined;
	const date = value.slice(0, 10);
	const day = new Date(date);
	if (!Number.isFinite(day.getTime()) || !day.toISOString().startsWith(date)) return undefined;
	const at = Date.parse(match[1] || value.length === 10 ? value : `${value}Z`);
	return Number.isFinite(at) ? at : undefined;
}
