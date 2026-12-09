import { VERSION, type ExtensionAPI, type ExtensionContext, type ExtensionFactory, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { presenceFlag } from "../../src/budget/parse.js";
import { registerHistoryTools } from "./history-tools.js";
import { registerNotesTools } from "./notes/tools.js";
import { registerContext } from "./runtime.js";
import { registerMessageRenderers } from "./ui/messages.js";
import { registerStatus } from "./ui/status.js";

function registerNotesoup(pi: ExtensionAPI, settingsManager?: SettingsManager): void {
	// Presence-style kill switch for the whole extension, same convention as the DISABLE_* flags.
	if (presenceFlag(process.env.NOTESOUP_DISABLED)) return;
	const [major, minor] = VERSION.split(".").map(Number);
	if (!(major > 0 || (major === 0 && minor >= 87))) {
		throw new Error(`notesoup requires Pi >= 0.87.0; running ${VERSION}. Upgrade Pi and restart the process; /reload only reloads extensions.`);
	}
	let refreshStatus: ((ctx: ExtensionContext) => void) | undefined;
	const notifyStatus = (ctx: ExtensionContext) => refreshStatus?.(ctx);
	const context = registerContext(pi, settingsManager, notifyStatus);
	registerHistoryTools(pi);
	const notes = registerNotesTools(pi, notifyStatus);
	registerMessageRenderers(pi);
	refreshStatus = registerStatus(pi, {
		isEnabled: context.isEnabled,
		budgetStatus: context.budget.statusFor,
		dreamingProject: notes.dreamingProject,
	}).refresh;
}

/**
 * Create an extension factory bound to an SDK settings authority. The host must pass
 * the same manager to createAgentSession and to this factory's resource loader.
 */
export function createNotesoup(options: { settingsManager?: SettingsManager } = {}): ExtensionFactory {
	return (pi) => registerNotesoup(pi, options.settingsManager);
}

/** The Pi-discovered extension keeps the standard file-backed settings behavior. */
export default function notesoup(pi: ExtensionAPI): void {
	registerNotesoup(pi);
}
