/** Dream operations: open one project's notes for consolidation, delete crumpled notes, close. */
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { localIso } from "../notes/frontmatter.js";
import { compareNoteRows, createNotesStore, noteIdentity, type NoteRow, type NotesIdentity } from "../notes/index.js";
import { projectNamespaces, projectReceipt, type ProjectReceipt } from "../notes/project-namespace.js";
import { gitCommit } from "../dream/git.js";
import { trySqliteLock } from "../sqlite-lock.js";
import { failure, success, type Outcome } from "../result.js";
import { renderOutcome } from "./result.js";
import { failureOf, listedFile, renderListData, snapshot, type ListedFile, type Snapshot } from "./notes.js";
import { notesIdentityForCall, type NotesToolContext } from "./notes-context.js";

/** The one open dream per session; the host owns where it lives. */
type DreamOpening = { project: string; release: () => void; generation: number };
export type DreamState = { project?: string; release?: () => void; pending?: DreamOpening; generation?: number };

function currentOpening(state: DreamState, opening: DreamOpening): boolean {
	return state.pending === opening && state.generation === opening.generation;
}

function nextGeneration(state: DreamState): number {
	const generation = (state.generation ?? 0) + 1;
	state.generation = generation;
	return generation;
}

/** Drop an open dream without an end commit, e.g. when its session shuts down. */
export function abandonDream(state: DreamState): void {
	state.pending?.release();
	state.release?.();
	nextGeneration(state);
	delete state.project;
	delete state.release;
	delete state.pending;
}

/** Release an opening without disturbing a newer opening in the same state. */
function releaseOpening(state: DreamState, opening: DreamOpening): void {
	if (!currentOpening(state, opening)) return;
	opening.release();
	delete state.pending;
}

function cancelledOpening(state: DreamState, opening: DreamOpening): Outcome<never> {
	releaseOpening(state, opening);
	return failure("cancelled", "The dream opening was cancelled before it completed.");
}

/** The identity a store uses while `state` holds an open dream. */
export function dreamingIdentity(identity: NotesIdentity, state: DreamState): NotesIdentity {
	return state.project === undefined ? identity : { ...identity, dreaming: state.project };
}

const NOT_DREAMING = "No dream is open; call dream_begin first.";

export const dreamBeginParameters = Type.Object({
	project: Type.Optional(Type.String({ description: "Project slug to dream over (see `notes_list` with `@projects/*/**`). Omit for the current project." })),
	cwd: Type.Optional(Type.String({ minLength: 1, description: "Treat this directory's project as the current project (cannot be combined with `project`)." })),
}, { additionalProperties: false });

export type DreamBeginData = Snapshot<ListedFile & { last_accessed: string }> & { project: string; baseline: string } & ProjectReceipt;

function renderBeginData(data: DreamBeginData): string {
	const header = `dreaming over ${data.project} (baseline ${data.baseline}${data.project_root === undefined ? "" : `, project_root ${data.project_root}`})`;
	const siblings = data.project_siblings === undefined ? "" : `\n  Same-basename projects: ${data.project_siblings.map(sibling => `${sibling.name} (${sibling.path})`).join(", ")}`;
	return `${header}${siblings}\n${renderListData(data, undefined, { omitNamedProjectContext: true })}`;
}

export const dreamBegin = {
	name: "dream_begin", label: "Dream begin",
	description: "Open a project's notes (`@projects/<project>/**` and its session notes, live and crumpled) for consolidation after recording a Git baseline. Unlocks writes across those notes until `dream_end`.",
	parameters: dreamBeginParameters,
	async execute(params: Static<typeof dreamBeginParameters>, context: NotesToolContext, state: DreamState): Promise<Outcome<DreamBeginData>> {
		if (state.project !== undefined || state.pending !== undefined) {
			const project = state.project ?? state.pending?.project;
			return failure("already_dreaming", `Already dreaming over ${project}; call dream_end before opening another project.`);
		}
		if (params.project !== undefined && params.cwd !== undefined) {
			return failure("invalid_params", "Pass either `project` or `cwd`, not both.");
		}
		let identity: NotesIdentity;
		try { identity = notesIdentityForCall(context, params.cwd); } catch (error) { return failureOf(error); }
		const project = params.project ?? identity.projectKey;
		if (project !== identity.projectKey && !projectNamespaces(identity.home).some(namespace => namespace.name === project)) {
			return failure("not_found", `No project named ${JSON.stringify(project)}; notes_list with glob @projects/*/** shows the names.`);
		}
		const receipt = projectReceipt(identity.home, project);
		const release = trySqliteLock(join(identity.home, ".dream.lock.sqlite"), 0);
		if (!release) return failure("already_dreaming", "Another dream is open in this notes home.");
		// Publish ownership before the first await so shutdown can release this transaction.
		const opening: DreamOpening = { project, release, generation: nextGeneration(state) };
		state.pending = opening;
		try {
			const store = createNotesStore({ ...identity, dreaming: project });
			const rows: NoteRow[] = [];
			const unavailable: string[] = [];
			for (const crumpled of [false, true]) {
				for (const glob of [`@projects/${project}/**`, "@sessions/*/**"]) {
					const result = await store.listWithStatus({ glob, crumpled });
					if (!currentOpening(state, opening)) return cancelledOpening(state, opening);
					rows.push(...result.rows.filter(row => row.scope === "project" || row.meta.project === project));
					unavailable.push(...result.status.namespacesUnavailable);
				}
			}
			rows.sort(compareNoteRows);
			const listed = snapshot(rows.map(row => ({ ...listedFile(row, identity), last_accessed: localIso(row.meta.lastAccessed) })), undefined, { namespacesUnavailable: unavailable },
				// Reserve the header before committing; Git object IDs are at most 64 hex digits.
				(data) => renderBeginData({ ...data, project, baseline: "0".repeat(64), ...receipt }));
			if (!listed.ok) {
				releaseOpening(state, opening);
				return listed;
			}
			if (!currentOpening(state, opening)) return cancelledOpening(state, opening);
			const baseline = gitCommit(identity.home, `dream baseline ${project}`);
			if (!baseline.ok) {
				releaseOpening(state, opening);
				return failure("audit_failed", `Couldn't commit the Git baseline, so nothing could be rolled back; no dream was opened: ${baseline.error}`);
			}
			if (!currentOpening(state, opening)) return cancelledOpening(state, opening);
			state.project = opening.project;
			state.release = opening.release;
			delete state.pending;
			return success({ project, baseline: baseline.commit, ...receipt, ...listed.data });
		} catch (error) {
			if (!currentOpening(state, opening)) return cancelledOpening(state, opening);
			releaseOpening(state, opening);
			return failureOf(error);
		}
	},
	render: (result: Outcome<DreamBeginData>): string => renderOutcome(result, renderBeginData),
} as const;

export const dreamForgetParameters = Type.Object({ address: Type.String({ description: "Address of the crumpled note to delete." }) }, { additionalProperties: false });
export type DreamForgetData = ReturnType<typeof noteIdentity>;

export const dreamForget = {
	name: "dream_forget", label: "Dream forget",
	description: "Permanently delete a crumpled note in the open dream. Refuses live or readonly notes.",
	parameters: dreamForgetParameters,
	async execute(params: Static<typeof dreamForgetParameters>, identity: NotesIdentity, state: DreamState): Promise<Outcome<DreamForgetData>> {
		if (state.project === undefined) return failure("not_dreaming", NOT_DREAMING);
		try {
			const dreaming = dreamingIdentity(identity, state);
			await createNotesStore(dreaming).forget(params.address);
			return success(noteIdentity(dreaming, params.address));
		} catch (error) { return failureOf(error); }
	},
	render: (result: Outcome<DreamForgetData>): string => renderOutcome(result, data => `forgot ${data.address}`),
} as const;

export const dreamEndParameters = Type.Object({}, { additionalProperties: false });
export type DreamEndData = { project: string; commit?: string; audit_error?: string };

export const dreamEnd = {
	name: "dream_end", label: "Dream end",
	description: "Commit dream changes to the notes Git repo and close the open dream.",
	parameters: dreamEndParameters,
	async execute(_params: Static<typeof dreamEndParameters>, identity: NotesIdentity, state: DreamState): Promise<Outcome<DreamEndData>> {
		const project = state.project;
		if (project === undefined) return failure("not_dreaming", NOT_DREAMING);
		// The dream closes even when the audit commit fails; the uncommitted changes stay in the work tree.
		const audit = gitCommit(identity.home, `dream ${project}`);
		abandonDream(state);
		return success(audit.ok ? { project, commit: audit.commit } : { project, audit_error: audit.error });
	},
	render: (result: Outcome<DreamEndData>): string => renderOutcome(result, data => data.commit !== undefined
		? `woke from ${data.project} (commit ${data.commit})`
		: `woke from ${data.project}; the Git commit failed, changes are uncommitted: ${data.audit_error}`),
} as const;

