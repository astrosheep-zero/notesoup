/** Exact filesystem stat fingerprints for immutable/append-only transcript validation. */
import { stat } from "node:fs/promises";
import { Type, type Static } from "typebox";

export const FingerprintSchema = Type.Object({
	path: Type.String(),
	dev: Type.String(),
	ino: Type.String(),
	size: Type.String(),
	mtimeNs: Type.String(),
	ctimeNs: Type.String(),
}, { additionalProperties: false });

export type FileFingerprint = Static<typeof FingerprintSchema>;

export async function fileFingerprint(path: string): Promise<FileFingerprint> {
	const info = await stat(path, { bigint: true });
	if (!info.isFile()) throw new Error("Not a regular transcript file");
	return {
		path,
		dev: String(info.dev),
		ino: String(info.ino),
		size: String(info.size),
		mtimeNs: String(info.mtimeNs),
		ctimeNs: String(info.ctimeNs),
	};
}

export async function filesUnchanged(sources: readonly FileFingerprint[]): Promise<boolean> {
	try {
		for (const source of sources) {
			const current = await fileFingerprint(source.path);
			if (
				current.path !== source.path
				|| current.dev !== source.dev
				|| current.ino !== source.ino
				|| current.size !== source.size
				|| current.mtimeNs !== source.mtimeNs
				|| current.ctimeNs !== source.ctimeNs
			) return false;
		}
		return true;
	} catch {
		return false;
	}
}
