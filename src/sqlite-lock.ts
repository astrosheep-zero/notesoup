/** The open transaction is the lock. Never unlink the database, even after a crash. */
export function trySqliteLock(path: string, waitMs: 0 | 5000): (() => void) | undefined {
	const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
	if (!sqlite?.DatabaseSync) throw new Error("Notesoup locks require built-in node:sqlite (Node 22.13+).");
	const db = new sqlite.DatabaseSync(path);
	try {
		db.exec(`PRAGMA busy_timeout = ${waitMs}; BEGIN IMMEDIATE`);
	} catch (error) {
		db.close();
		if (error instanceof Error && "errcode" in error && error.errcode === 5) return undefined; // SQLITE_BUSY
		throw error;
	}
	return () => db.close(); // Closing rolls back the empty transaction.
}

/** Async non-blocking retry over `trySqliteLock(..., 0)` so waiting never stalls the event loop. */
export async function withSqliteLock<T>(path: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (let delay = 5; ; delay = Math.min(delay * 2, 50)) {
		const release = trySqliteLock(path, 0);
		if (release) {
			try { return await run(); }
			finally { release(); }
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw Object.assign(new Error(`Timed out waiting for lock at ${path}`), { code: "EBUSY" });
		await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
	}
}
