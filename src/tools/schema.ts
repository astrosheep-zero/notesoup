import { Type, type TSchema } from "typebox";
import { Errors } from "typebox/value";
import { HistoryRoleSchema } from "../history/history.js";
export { stringEnum } from "../history/history.js";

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

/** Strict ISO date or timestamp; a missing offset denotes the host local timezone. */
export function parseIsoTimestamp(value: string): number | undefined {
	const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(value);
	if (!match) return undefined;
	const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
	const hour = Number(match[4] ?? 0), minute = Number(match[5] ?? 0), second = Number(match[6] ?? 0);
	if (hour > 23 || minute > 59 || second > 59) return undefined;
	const check = new Date(0);
	check.setUTCFullYear(year, month - 1, day);
	if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;
	if (match[8]) {
		const at = Date.parse(value);
		return Number.isFinite(at) ? at : undefined;
	}
	const ms = match[7] ? Number(match[7].slice(0, 3).padEnd(3, "0")) : 0;
	const local = new Date(year, month - 1, day, hour, minute, second, ms);
	// Years 0000-0099 map to 1900+ through the Date constructor; set them back explicitly.
	local.setFullYear(year, month - 1, day);
	return Number.isFinite(local.getTime()) ? local.getTime() : undefined;
}
