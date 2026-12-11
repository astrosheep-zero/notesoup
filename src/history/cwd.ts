/** Session working-directory filter normalization and matching. */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { failure, success, type Outcome } from "../result.js";

import type { CwdFilter } from "./query.js";
export type { CwdFilter } from "./query.js";

function canonicalDir(path: string): string {
	let resolved: string;
	try { resolved = realpathSync(path); }
	catch { resolved = resolve(path); }
	return resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
}

export function parseCwdFilter(raw: string | undefined, currentCwd?: string, home = homedir()): Outcome<CwdFilter | undefined> {
	if (raw === undefined) return success(undefined);
	const trimmed = raw.trim();
	if (trimmed === "") return failure("invalid_cwd", "`cwd` must not be empty.");
	if (trimmed === ".") {
		if (!currentCwd) return failure("invalid_cwd", "Current working directory is unavailable here; pass a path or substring for `cwd`.");
		return success({ kind: "prefix", dir: canonicalDir(currentCwd) });
	}
	if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		const expanded = trimmed === "~" ? home : resolve(home, trimmed.slice(2));
		return success({ kind: "prefix", dir: canonicalDir(expanded) });
	}
	if (isAbsolute(trimmed)) return success({ kind: "prefix", dir: canonicalDir(trimmed) });
	return success({ kind: "substring", needle: trimmed.toLowerCase() });
}

export function matchesCwd(sessionCwd: string | undefined, filter: CwdFilter | undefined): boolean {
	if (filter === undefined) return true;
	if (!sessionCwd) return false;
	if (filter.kind === "substring") {
		return sessionCwd.toLowerCase().includes(filter.needle) || canonicalDir(sessionCwd).toLowerCase().includes(filter.needle);
	}
	const dir = canonicalDir(sessionCwd);
	return dir === filter.dir || dir.startsWith(filter.dir === sep ? sep : `${filter.dir}${sep}`);
}
