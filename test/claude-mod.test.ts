import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { dispatch, handleLine, type ClaudeToolResult } from "../plugins/claude/src/helper.js";
import { DEFAULT_CLAUDE_RESET_MARGIN_TOKENS, resolveClaudeLimits } from "../plugins/claude/src/thresholds.js";
import { WARNING_RUNWAY_TOKENS } from "../src/budget/constants.js";
import { MAPS_BLOCK, NOTES_PROTOCOL_OPEN_TAG, PROTOCOL_WIPE_SENTENCE, renderProtocolBlock } from "../src/boot/text.js";
import { CLAUDE_WARNING_PROMPT, claudeCommandWarningContent } from "../plugins/claude/src/text.js";
import { BETWEEN_TURNS_CONTINUATIONS, COUNTDOWN_LINE, FORCED_CONTINUATIONS, GUIDANCE_CLOSE_TAG, NORMAL_CONTINUATIONS, warningNotice } from "../src/budget/text.js";
import { createNotesStore } from "../src/notes/index.js";
import { resolveProjectNamespace } from "../src/notes/project-namespace.js";
import { notesIdentityFromPi } from "../plugins/pi/notes/adapter.js";
import { context, manager } from "./helpers/extension.js";

const identity = { home: mkdtempSync(join(tmpdir(), "claude-mod-")), sessionId: "session", cwd: process.cwd(), agent: "claude", model: "claude" };

type HookToolSpec = { name: string; description: string; inputSchema: Record<string, unknown>; isDeferred?: boolean };

/** One engine handler: it receives the engine, the event, and the rest of the chain. */
type HookHandler = ($: HookEngine, e: Record<string, unknown>, next: (e: unknown) => Promise<unknown>) => Promise<unknown>;
type TurnCompleteReason = "answer" | "aborted" | "refusal" | "error";
type TurnCompleteEvent = {
  [key: string]: unknown;
  answer: string; durationMs: number; isAborted: boolean; turnId: string; reason: TurnCompleteReason;
  refusal?: { category: string | null; explanation: string | null };
};
/** Every fake completion satisfies the host contract; success is explicit, never an omitted reason. */
function turnComplete(overrides: Partial<TurnCompleteEvent> = {}): TurnCompleteEvent {
  const reason = overrides.reason ?? "answer";
  return {
    answer: reason === "answer" ? "done" : "", durationMs: 1, turnId: "turn-1",
    ...overrides, reason, isAborted: reason === "aborted",
    ...(reason === "refusal" ? { refusal: overrides.refusal ?? { category: null, explanation: null } } : {}),
  };
}
/** One measured context plus the undocumented breakdown fields the mod reads. */
type HookUsageContext = {
  tokens?: number; window?: number; percent?: number;
  breakdown?: { autoCompactThreshold?: number; isAutoCompactEnabled?: boolean; model?: string };
};
/** The engine surface the hook actually touches; no live model or user configuration. */
type HookEngine = {
  env: { get: (name: string) => Promise<string | undefined> };
  session: {
    id: () => Promise<string>;
    cwd: () => Promise<string>;
    model: () => Promise<string>;
    messages: () => Promise<Array<{ role: string; text: string }>>;
    usage: (options?: { breakdown?: "summary" | "full" }) => Promise<{ context: HookUsageContext }>;
    compact: (options: { instructions: string }) => Promise<{ skip?: string; messages?: Array<{ role: string; text: string }> }>;
  };
  settings: { read: () => Promise<unknown> };
  command: { run: (input: { command: string; args?: string }) => Promise<{ text?: string }>; register: (spec: { name: string; description: string; immediate?: boolean }) => Promise<unknown> };
  clock: { after: (ms: number, callback: () => void | Promise<void>) => unknown };
  prompt: { submit: (input: { text: string }) => Promise<{ text: string } | { drop: string }> };
  tool: { register: (spec: HookToolSpec) => Promise<{ tool: string }> };
  ui?: { toast?: (text: string, options?: { title?: string }) => Promise<unknown>; log?: (text: string) => void };
  process: { run: (argv: readonly string[], init?: { cwd?: string; stdin?: string; timeoutMs?: number }) => Promise<{ exitCode: number; stdout: string }> };
};

// Let the unit fixture's pending Promise jobs settle. These tests exercise
// hooks and failure policy; the installed-host loopback probe covers scheduling.
const settleHooks = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Publish the kept rows separately from the compaction hook's proposal. */
async function keepCompaction<T extends { messages?: Array<{ role: string; text: string }>; skip?: string }>(host: HookEngine, handlers: Map<string, HookHandler>, result: T): Promise<T> {
  if (!result.messages || result.skip !== undefined) return result;
  const append = async (door: string, message: Record<string, unknown>) => {
    const uuid = crypto.randomUUID();
    await handlers.get("session.append")!(host, { door, message, uuid, origin: { kind: "plugin", name: "notesoup" } }, async () => ({ uuid, message }));
  };
  await append("compaction", { type: "system", name: "compact_boundary", content: [] });
  for (const message of result.messages) await append("prompt", { type: message.role, role: message.role, content: [{ type: "text", text: message.text }] });
  host.session.messages = async () => result.messages!;
  return result;
}

async function nativeCompaction(host: HookEngine, handlers: Map<string, HookHandler>, instructions?: string) {
  const result = await handlers.get("session.compact")!(host, { trigger: "manual", instructions }, async () => ({ skip: "unexpected native summary" })) as { messages?: Array<{ role: string; text: string }>; skip?: string };
  return keepCompaction(host, handlers, result);
}

async function callTool(tool: string, params: Record<string, unknown>): Promise<ClaudeToolResult> {
  return await dispatch({ op: "tool", tool, identity, params }) as ClaudeToolResult;
}

/**
 * Load the hooks module the way the engine loads it: its own directory decides where the helper is,
 * which `import.meta.dir` expresses at run time. Node has no such global, so the transpiled copy
 * gets the real one; nothing else about the module is changed.
 */
async function loadHookModule(t: test.TestContext): Promise<{ register: (on: (event: string, handler: HookHandler) => void) => void }> {
  const hooksDir = join(process.cwd(), "plugins/claude/hooks");
  const transpiled = await build({
    stdin: { contents: readFileSync(join(hooksDir, "register.ts"), "utf8"), loader: "ts", resolveDir: hooksDir, sourcefile: "register.ts" },
    bundle: false, format: "esm", platform: "node", target: "node22", write: false,
    banner: { js: `import.meta.dir = ${JSON.stringify(hooksDir)};` },
  });
  const loaded = mkdtempSync(join(tmpdir(), "claude-hook-module-"));
  t.after(() => rmSync(loaded, { recursive: true, force: true }));
  const module = join(loaded, "register.mjs");
  writeFileSync(module, transpiled.outputFiles[0]!.text);
  const hooks = await import(pathToFileURL(module).href) as { register: (on: (event: string, matcherOrHandler: Record<string, unknown> | HookHandler, handler?: HookHandler) => void) => void };
  return { register: (on) => hooks.register((event, matcherOrHandler, handler) => {
    if (typeof matcherOrHandler === "function") on(event, matcherOrHandler);
    else on(event, ($, e, next) => Object.entries(matcherOrHandler).every(([key, value]) => Array.isArray(value) ? value.includes(e[key]) : e[key] === value) ? handler!($, e, next) : next(e));
  }) };
}

/** Plugin skill names whose bare slash-command aliases collide with $.command.register in Claude Code. */
function claudePluginOwnedBareCommands(): Set<string> {
  const manifest = JSON.parse(readFileSync(join(process.cwd(), "plugins/claude/.claude-plugin/plugin.json"), "utf8")) as { name: string };
  const skillsDir = join(process.cwd(), "plugins/claude/skills");
  const names = new Set<string>();
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name === manifest.name) names.add(entry.name);
    }
  }
  return names;
}

/** An engine that answers the hook by running the real helper against a throwaway notes home. */
function fakeEngine(home: string): { host: HookEngine; registered: HookToolSpec[]; notifications: string[] } {
  const registered: HookToolSpec[] = [];
  const notifications: string[] = [];
  const reservedCommands = claudePluginOwnedBareCommands();
  return {
    registered,
    notifications,
    host: {
      env: { get: async (name) => name === "NOTESOUP_HOME" ? home : undefined },
      session: { id: async () => "hook-session", cwd: async () => home, model: async () => "claude", messages: async () => [], usage: async () => ({ context: {} }), compact: async () => ({ skip: "test default" }) },
      settings: { read: async () => ({}) },
      command: {
        run: async () => ({}),
        register: async (spec) => {
          if (reservedCommands.has(spec.name)) {
            throw new Error(`notesoup: $.command.register: "/${spec.name}" refused: it is the plugin's /${spec.name}:${spec.name}`);
          }
          return { command: spec.name };
        },
      },
      clock: { after: () => { throw new Error("test has no pending manual timer") } },
      prompt: { submit: async ({ text }) => ({ text }) },
      tool: { register: async (spec) => { registered.push(structuredClone(spec)); return { tool: `mcp__notesoup__${spec.name}` }; } },
      ui: { toast: async (text) => { notifications.push(text); }, log: (text) => { notifications.push(text); } },
      process: { run: async (argv, init) => ({
        exitCode: 0,
        stdout: execFileSync(argv[0]!, argv.slice(1), { cwd: init?.cwd, input: init?.stdin, encoding: "utf8" }),
      }) },
    },
  };
}

test("Claude notes survive removal of the session's worktree cwd", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "claude-deleted-worktree-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo"), home = join(root, "notes"), worktree = join(repo, ".worktrees", "job");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "fixture");
  git("worktree", "add", "--detach", worktree);
  const { host } = fakeEngine(home);
  host.session.cwd = async () => worktree;
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  await handlers.get("session.start")!(host, { cwd: worktree, isInteractive: true }, async () => ({}));
  const call = (tool: string, params: Record<string, unknown>) => handlers.get("tool.call")!(host,
    { tool: `mcp__notesoup__${tool}`, tool_use_id: "probe", ...params }, async () => ({})) as Promise<{ result: string; isError?: boolean }>;
  for (const address of ["task.md", "@project/task.md"]) {
    assert.equal((await call("notes_write", { address, content: "pending" })).isError, undefined);
  }
  git("worktree", "remove", worktree);
  for (const address of ["task.md", "@project/task.md"]) {
    const updated = await call("notes_update", { address, edits: [{ oldText: "pending", newText: "done" }] });
    assert.equal(updated.isError, undefined, updated.result);
    assert.match((await call("notes_read", { address })).result, /done/);
  }
});

test("Claude helper exposes the shared notes/history schemas", async () => {
  const schemas = await dispatch({ op: "schemas" }) as Array<{ name: string; description: string; inputSchema: { type: string } }>;
  assert.deepEqual(schemas.map((schema) => schema.name), ["notes_write", "notes_update", "notes_read", "notes_list", "history_sessions", "history_list", "history_search", "history_read"]);
  assert.ok(schemas.every((schema) => schema.description.length > 20 && schema.inputSchema.type === "object"));
});

test("Claude helper delivers only shared rendered text and success", async () => {
  const write = await callTool("notes_write", { address: "checkpoint.md", content: "hello" });
  assert.equal(write.ok, true);
  assert.match(write.text, /checkpoint\.md/);
  assert.equal(write.text.includes("READ WINDOW"), false, "Claude reads the same presentation as Pi");
  const missing = await callTool("notes_read", { address: "absent.md" });
  assert.equal(missing.ok, false);
  assert.deepEqual(Object.keys(missing).sort(), ["ok", "text"]);
  assert.match(missing.text, /^error: not_found: /, "the refusal renders as the shared error line");
});

test("Claude resolves relative cwd against the request identity, not the helper process", async (t) => {
  const base = join(identity.home, "base"), other = join(identity.home, "other");
  mkdirSync(base);
  mkdirSync(other);
  t.after(() => { rmSync(base, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); });
  const requestIdentity = { ...identity, cwd: base };
  const written = await dispatch({ op: "tool", tool: "notes_write", identity: requestIdentity, params: { address: "@project/selected", content: "from Claude", cwd: "../other" } }) as ClaudeToolResult;
  assert.equal(written.ok, true, written.text);
  const project = resolveProjectNamespace(other, identity.home);
  assert.match(readFileSync(join(project.dir, "selected.md"), "utf8"), /from Claude/);
  const read = await dispatch({ op: "tool", tool: "notes_read", identity: requestIdentity, params: { address: "@project/selected", cwd: "../other" } }) as ClaudeToolResult;
  assert.equal(read.ok, true, read.text);
  assert.match(read.text, /from Claude/);
});

test("Claude helper rejects malformed or unknown requests", async () => {
  const malformed = JSON.parse(await handleLine("not json")) as { ok: boolean; error: string };
  assert.equal(malformed.ok, false);
  assert.match(malformed.error, /Unexpected|malformed/);
  const unknown = JSON.parse(await handleLine(JSON.stringify({ op: "tool", tool: "history_unknown", identity, params: {} }))) as { ok: boolean; error: string };
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, "unknown tool");
});

test("Claude helper refuses schema-invalid parameters before any operation runs", async () => {
  const address = "boundary.md";
  const written = await callTool("notes_write", { address, content: "boundary body" });
  assert.equal(written.ok, true, "the fixture note exists before anything is refused");

  const cases: Array<{ name: string; params: Record<string, unknown> }> = [
    { name: "a string offset", params: { address, offset_chars: "0" } },
    { name: "a fractional offset", params: { address, offset_chars: 0.5 } },
    { name: "a zero limit", params: { address, max_chars: 0 } },
    { name: "a limit past the maximum", params: { address, max_chars: 999_999_999 } },
  ];
  for (const { name, params } of cases) {
    const refused = JSON.parse(await handleLine(JSON.stringify({ op: "tool", tool: "notes_read", identity, params }))) as { ok: boolean; error?: string };
    assert.equal(refused.ok, false, `${name} is refused at the boundary`);
    assert.match(refused.error ?? "", /^invalid notes_read parameters: (offset_chars|max_chars) /, `${name} names the refused parameter`);
  }
  await assert.rejects(callTool("notes_read", { address, offset_chars: "0" }), /invalid notes_read parameters/);

  // Refusal happens before execute: a rejected mutation leaves nothing on disk.
  await assert.rejects(callTool("notes_write", { address: "rejected.md", content: 42 }), /invalid notes_write parameters/);
  const absent = await callTool("notes_read", { address: "rejected.md" });
  assert.equal(absent.ok, false);
  assert.match(absent.text, /^error: not_found: /, "the refused write never reached the store");

  const valid = await callTool("notes_read", { address, offset_chars: 0, max_chars: 8 });
  assert.equal(valid.ok, true, "a schema-valid window still reads");
  assert.match(valid.text, /^boundary\.md/);
});

test("Claude helper boot uses actual Claude note tool bindings and a fresh snapshot", async () => {
  const boot = await dispatch({ op: "boot", identity, openedAt: 1700000000000, tools: {
    notes: "mcp__notesoup__notes_*", notesList: "mcp__notesoup__notes_list",
    history: "history unavailable",
    remaining: "remaining unavailable", wipe: "wipe unavailable",
  } }) as string;
  assert.match(boot, /mcp__notesoup__notes_\*/);
  assert.match(boot, /claude:session/);
  assert.ok(boot.includes(NOTES_PROTOCOL_OPEN_TAG) && boot.includes(MAPS_BLOCK), "Claude keeps both teaching blocks in its existing boot injection");
  assert.doesNotMatch(boot, /brain empty|continuation/);
  assert.equal(boot.includes("chat view"), false, "a Claude boot never claims a reset clears the human's view");
});

test("Claude helper serves the same reset notice as Pi", async () => {
  const texts = await dispatch({ op: "texts" }) as { warning: string; continuation?: unknown };
  assert.equal(texts.warning, CLAUDE_WARNING_PROMPT, "the helper owns the one warning text the mod shows");
  assert.equal(texts.warning, warningNotice());
  assert.equal(texts.warning.endsWith(`${COUNTDOWN_LINE}\n${GUIDANCE_CLOSE_TAG}`), true);
  assert.equal(texts.continuation, undefined, "a plain text read never draws the reset handoff");
  const random = Math.random;
  Math.random = () => 0;
  try {
    assert.deepEqual(await dispatch({ op: "continuation", origin: "forced" }), { text: FORCED_CONTINUATIONS[0] }, "Claude's system-triggered reset draws the forced pool");
    await assert.rejects(dispatch({ op: "continuation", origin: "user" }), /invalid reset origin/, "a third origin is refused, not invented");
  } finally {
    Math.random = random;
  }
});

/** The point values the resolver produced, without the margin bookkeeping. */
function limitPoints(facts: unknown): { source: string; unit: string; autoCompact: boolean; native: number; reset: number; warn: number } {
  const limits = resolveClaudeLimits(facts);
  return { source: limits.source, unit: limits.unit, autoCompact: limits.autoCompact, native: limits.native, reset: limits.reset, warn: limits.warn };
}

// Claude compacts at min(floor((W-20000)*pct/100), W-20000-13000); warning math uses the old reset intermediate 8192 below
// that and warns 20480 earlier. These are the numbers, not prose.
const CLAUDE_200K = { native: 167_000, reset: 158_808, warn: 138_328 };

test("Claude limits derive from Claude's own auto-compact point, never a fixed percent", () => {
  // (a) Claude's own threshold is the most faithful source, and the percent override can only lower it.
  const fromBreakdown = { usage: { tokens: 166_000, window: 200_000 }, breakdown: { autoCompactThreshold: 167_000, isAutoCompactEnabled: true } };
  assert.deepEqual(limitPoints(fromBreakdown), { source: "auto-compact", unit: "tokens", autoCompact: true, ...CLAUDE_200K });
  assert.deepEqual(limitPoints({ ...fromBreakdown, env: { pctOverride: "50" } }),
    { source: "auto-compact", unit: "tokens", autoCompact: true, native: 90_000, reset: 81_808, warn: 61_328 }, "floor((167000+13000)*50/100)");
  assert.deepEqual(limitPoints({ ...fromBreakdown, env: { pctOverride: "96" } }), { source: "auto-compact", unit: "tokens", autoCompact: true, ...CLAUDE_200K }, "an override above the default cannot raise the point");
  for (const pctOverride of ["0", "101", "abc", ""])
    assert.deepEqual(limitPoints({ ...fromBreakdown, env: { pctOverride } }), { source: "auto-compact", unit: "tokens", autoCompact: true, ...CLAUDE_200K }, `pct ${pctOverride} is ignored`);

  // (b) The same point computed from the reported window, settings and environment.
  assert.deepEqual(limitPoints({ usage: { tokens: 960_000, window: 1_000_000 } }),
    { source: "window", unit: "tokens", autoCompact: true, native: 967_000, reset: 958_808, warn: 938_328 });
  assert.equal(limitPoints({ usage: { window: 1_000_000 }, settings: { autoCompactWindow: 500_000 } }).native, 467_000);
  assert.equal(limitPoints({
    usage: { window: 1_000_000 },
    breakdown: { model: "claude-opus-4-6" },
    env: { autoCompactWindow: "400000" },
    settings: { autoCompactWindow: 500_000, modelSettings: { "claude-opus-4-6": { autoCompactWindow: 300_000 } } },
  }).native, 267_000, "the smallest configured window wins");

  for (const [pctOverride, native, warn] of [["65", 117_000, 88_328], ["75", 135_000, 106_328]] as const) {
    assert.equal(resolveClaudeLimits({ ...fromBreakdown, env: { pctOverride } }).warn, warn);
    const fallback = resolveClaudeLimits({ usage: { window: 200_000 }, env: { pctOverride, autoCompactWindow: "200000" } });
    assert.equal(fallback.source, "window");
    assert.equal(fallback.native, native);
    assert.equal(fallback.warn, warn);
  }
  for (const pctOverride of ["0", "101", "abc", "", "96"])
    assert.equal(resolveClaudeLimits({ usage: { window: 200_000 }, env: { pctOverride } }).native, 167_000);
  // Auto-compact off: the point moves to the hard window, and the margins stay.
  const offSettings = { usage: { tokens: 171_808, window: 200_000 }, settings: { autoCompactEnabled: false } };
  assert.deepEqual(limitPoints({ ...offSettings, env: { pctOverride: "65" } }), { source: "window", unit: "tokens", autoCompact: false, native: 180_000, reset: 171_808, warn: 151_328 }, "disabled auto-compaction ignores pct");
  assert.deepEqual(limitPoints(offSettings), { source: "window", unit: "tokens", autoCompact: false, native: 180_000, reset: 171_808, warn: 151_328 });
  assert.deepEqual(limitPoints({ usage: { window: 200_000 }, env: { disableAutoCompact: "1" } }), { source: "window", unit: "tokens", autoCompact: false, native: 180_000, reset: 171_808, warn: 151_328 });
  assert.deepEqual(limitPoints({ usage: { window: 200_000 }, breakdown: { isAutoCompactEnabled: false } }), { source: "window", unit: "tokens", autoCompact: false, native: 180_000, reset: 171_808, warn: 151_328 });
  assert.deepEqual(limitPoints({ usage: { window: 200_000 }, breakdown: { autoCompactThreshold: 167_000, isAutoCompactEnabled: false } }), { source: "window", unit: "tokens", autoCompact: false, native: 180_000, reset: 171_808, warn: 151_328 }, "an off session ignores a stale threshold");

  // (c) No window, no breakdown: the same reserves expressed on the classic 200K window.
  const percent = limitPoints({});
  assert.equal(percent.source, "percent");
  assert.equal(percent.unit, "percent");
  assert.ok(Math.abs(percent.native - 83.5) < 1e-9 && Math.abs(percent.reset - 79.404) < 1e-9 && Math.abs(percent.warn - 69.164) < 1e-9, "83.5 / 79.4 / 69.2 on 200K");
  for (const facts of [
    { env: { pctOverride: "50" } },
    { settings: { autoCompactEnabled: false }, env: { pctOverride: "10" } },
    { settings: { autoCompactWindow: 100_000 } },
  ]) {
    const fallback = resolveClaudeLimits(facts);
    const tokens = resolveClaudeLimits({ ...facts, usage: { window: 200_000 } });
    for (const point of ["native", "reset", "warn"] as const)
      assert.ok(Math.abs(fallback[point] - tokens[point] / 200_000 * 100) < 1e-9, `${point}: percent fallback uses the same token derivation`);
    assert.equal(fallback.autoCompact, tokens.autoCompact);
  }
  // A real window is never re-expressed on the assumed 200K window, and no point is zero:
  // the mod treats `measured >= reset` as due, so a zero point would clear memory every turn.
  const tiny = limitPoints({ usage: { window: 8_000 } });
  assert.deepEqual({ source: tiny.source, unit: tiny.unit }, { source: "window", unit: "tokens" }, "a real window answers even below the reserves");
  assert.ok(tiny.reset >= 1 && tiny.warn >= 1, "a window smaller than the reserves still has a point");
  const absurdMargin = limitPoints({ settings: { notesoup: { resetMarginTokens: 400_000 } } });
  assert.equal(absurdMargin.source, "percent");
  assert.ok(absurdMargin.reset > 0 && absurdMargin.warn > 0, "an absurd margin cannot zero the percent fallback either");
});

test("Claude caps the capacity before deriving the same warning and hard points", () => {
  const facts = { usage: { window: 200_000 }, breakdown: { autoCompactThreshold: 167_000 }, capTokens: 100_000 };
  assert.deepEqual(limitPoints(facts), { source: "window", unit: "tokens", autoCompact: true, native: 67_000, reset: 58_808, warn: 38_328 });
  assert.equal(resolveClaudeLimits({ ...facts, capTokens: 1_000_000 }).reset, 158_808, "a cap never enlarges the model window");
  assert.equal(resolveClaudeLimits({ usage: { window: 64_000 }, capTokens: 100_000 }).reset, 22_808, "a smaller model keeps its own limit");
  assert.equal(resolveClaudeLimits({ ...facts, breakdown: { autoCompactThreshold: 50_000 } }).reset, 41_808, "an earlier native hard point still wins");
  assert.equal(resolveClaudeLimits({ ...facts, settings: { autoCompactWindow: 80_000 }, breakdown: {} }).reset, 38_808, "a smaller configured window still wins");
});

test("Claude limits read margins from the notesoup settings shape and ignore garbage", () => {
  const base = { usage: { window: 200_000 }, breakdown: { autoCompactThreshold: 167_000, isAutoCompactEnabled: true } };
  assert.deepEqual(limitPoints({ ...base, settings: { notesoup: { resetMarginTokens: 10_000, warningRunwayTokens: 5_000 } } }),
    { source: "auto-compact", unit: "tokens", autoCompact: true, native: 167_000, reset: 157_000, warn: 152_000 });
  for (const notesoup of [{ resetMarginTokens: 0 }, { resetMarginTokens: 8.5 }, { warningRunwayTokens: -1 }, { warningRunwayTokens: "big" }, "nonsense", null])
    assert.deepEqual(limitPoints({ ...base, settings: { notesoup } }),
      { source: "auto-compact", unit: "tokens", autoCompact: true, ...CLAUDE_200K }, `notesoup ${JSON.stringify(notesoup)} degrades to the defaults`);
  assert.equal(limitPoints({ ...base, settings: "nonsense", env: "nonsense", usage: "nonsense", breakdown: "nonsense" }).unit, "percent", "malformed facts degrade rather than throw");
  // Malformed facts never throw: the resolver is the mod-helper boundary.
  for (const facts of [undefined, null, "x", 7, [], { usage: { window: "nope" }, breakdown: { autoCompactThreshold: null } }])
    assert.equal(resolveClaudeLimits(facts).unit, "percent");
});

test("Claude helper resolves limits across the boundary and never throws on nonsense", async () => {
  const resolved = await dispatch({ op: "limits", facts: { usage: { window: 200_000 }, breakdown: { autoCompactThreshold: 167_000 } } }) as { native: number; reset: number };
  assert.equal(resolved.native, 167_000);
  assert.equal(resolved.reset, 167_000 - DEFAULT_CLAUDE_RESET_MARGIN_TOKENS);
  assert.equal(DEFAULT_CLAUDE_RESET_MARGIN_TOKENS, 8_192);
  assert.equal(WARNING_RUNWAY_TOKENS, 20_480);
  const nonsense = JSON.parse(await handleLine(JSON.stringify({ op: "limits", facts: "nonsense" }))) as { ok: boolean; result: { unit: string; warn: number } };
  assert.equal(nonsense.ok, true);
  assert.equal(nonsense.result.unit, "percent");
  assert.ok(nonsense.result.warn > 0 && nonsense.result.warn < 100);
});

test("Claude binds the shared reset sentence to its model-facing tool", () => {
  const tools = { notes: "notes_*", notesList: "notes_list", history: "history_*", remaining: "get_context_remaining", wipe: "empty_brain" };
  const pi = renderProtocolBlock(tools);
  assert.ok(pi.includes(PROTOCOL_WIPE_SENTENCE));
  const claude = renderProtocolBlock({ ...tools, wipe: "mcp__notesoup__empty_brain" });
  assert.equal(claude, pi.replaceAll("empty_brain", "mcp__notesoup__empty_brain"));
  assert.doesNotMatch(claude, /ask the human to run/);
});

test("Claude Mod helper runs from a standalone copied plugin directory", () => {
  const fixture = mkdtempSync(join(tmpdir(), "claude-mod-install-"));
  try {
    const plugin = join(fixture, "notesoup");
    cpSync(join(process.cwd(), "plugins/claude"), plugin, { recursive: true });
    const hook = readFileSync(join(plugin, "hooks/register.ts"), "utf8");
    assert.ok(hook.includes('${import.meta.dir}/../dist/claude/helper.js'));
    const helper = join(plugin, "dist/claude/helper.js");
    const run = (input: string) => JSON.parse(execFileSync(process.execPath, [helper], {
      cwd: fixture, input, encoding: "utf8",
    })) as { ok: boolean; result?: Array<{ name: string }>; error?: string };
    const schemas = run('{"op":"schemas"}');
    assert.equal(schemas.ok, true);
    assert.equal(schemas.result?.length, 8);
    assert.equal(run("not json").ok, false);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("Claude Mod appends boot once and reuses persisted blocks after re-registration", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-hook-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  // Count the boot requests the hook actually sends while the real helper still answers every one.
  let bootRequests = 0;
  const { host, notifications } = fakeEngine(home);
  const runProcess = host.process.run;
  host.process.run = async (argv, init) => {
    const request = JSON.parse(String(init?.stdin ?? "")) as { op?: string };
    if (request.op === "boot") bootRequests += 1;
    return await runProcess(argv, init);
  };

  // Each registration is a fresh hook closure, so any dedup it shows lives in the persisted result.
  const registerSession = async () => {
    const hooks = await loadHookModule(t);
    const handlers = new Map<string, HookHandler>();
    hooks.register((event, handler) => handlers.set(event, handler));
    await handlers.get("session.start")!(host, { cwd: home, isInteractive: true }, async (event: unknown) => event);
    return handlers;
  };

  let nextCalls = 0;
  const promptContext = (handlers: Map<string, HookHandler>, result: Record<string, unknown>) =>
    handlers.get("prompt.context")!(host, { cwd: home }, async () => { nextCalls += 1; return result; }) as Promise<{ blocks: Array<{ name: string; text: string }> } & Record<string, unknown>>;

  const upstream = { blocks: [{ name: "claude:user-context", text: "unrelated upstream block" }], sentinel: "kept" };

  const first = await promptContext(await registerSession(), structuredClone(upstream));
  assert.equal(first.blocks.length, 2, "exactly one boot block joins the upstream blocks");
  assert.deepEqual(first.blocks[0], upstream.blocks[0], "the upstream block is preserved untouched");
  const boot = first.blocks[1]!;
  assert.equal(boot.name, "notesoup:boot");
  assert.ok(boot.text.length > 0, "the boot block carries real boot text");
  assert.match(boot.text, /mcp__notesoup__notes_\*/, "the boot text names the actual Claude note tool binding");
  assert.ok(boot.text.includes("call `mcp__notesoup__empty_brain` and erase yourself with dignity."), "the boot names the registered reset tool");
  assert.equal(boot.text.includes("chat view"), false, "the Claude boot block carries no Pi-only pre-reset hints");
  assert.equal(first.sentinel, "kept", "unrelated result fields survive");
  assert.equal(bootRequests, 1, "the first prompt makes exactly one boot helper request");
  assert.equal(nextCalls, 1, "the upstream chain runs exactly once per prompt");

  const second = await promptContext(await registerSession(), structuredClone(first));
  assert.deepEqual(second, first, "the persisted result, boot block and sentinel included, is reused unchanged");
  assert.equal(bootRequests, 1, "a persisted boot block needs no second boot helper request");
  assert.equal(nextCalls, 2, "the upstream chain still runs exactly once per prompt");
  assert.deepEqual(notifications, [], "successful boot never notifies");
});

test("Claude fork replaces a copied boot with the current identity without resetting the window ordinal", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-fork-boot-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host } = fakeEngine(home);
  const copied = "<notesoup:window_identity>\nAgent name: claude (brain: claude)\n\nclaude:parent-session\n</notesoup:window_identity>\n\n<notesoup:notes_protocol>\nParent protocol\n</notesoup:notes_protocol>\nCurrent context window id: claude:parent-session:3";
  host.session.messages = async () => [{ role: "user", text: copied }];
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, event: Record<string, unknown> = {}, result: unknown = {}) => handlers.get(name)!(host, event, async () => result);
  await invoke("session.start", { cwd: home, isInteractive: true });
  const upstream = { blocks: [{ name: "other", text: "keep me" }, { name: "notesoup:boot", text: copied }], sentinel: "kept" };
  const current = await invoke("prompt.context", {}, upstream) as typeof upstream;
  assert.equal(current.sentinel, "kept");
  assert.deepEqual(current.blocks[0], upstream.blocks[0]);
  assert.equal(current.blocks.length, 2, "replace the copied context block rather than adding another");
  assert.match(current.blocks[1]!.text, /Current context window id: claude:hook-session:3/);
  assert.doesNotMatch(current.blocks[1]!.text, /claude:parent-session/);
  assert.deepEqual(await invoke("prompt.context", {}, current), current, "reuse the now-current block on reload");
  const compacted = await invoke("session.compact", { trigger: "auto", messages: [] }) as { messages: Array<{ text: string }> };
  assert.match(compacted.messages[0]!.text, /Current context window id: claude:hook-session:4/);
});

test("Claude Mod with NOTESOUP_DISABLED registers nothing and passes every event through", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-hook-disabled-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host, registered, notifications } = fakeEngine(home);
  const readEnv = host.env.get;
  host.env.get = async (name) => name === "NOTESOUP_DISABLED" ? "1" : await readEnv(name);
  const commands: string[] = [];
  host.command.register = async (spec) => { commands.push(spec.name); return spec; };
  let helperCalls = 0;
  const runProcess = host.process.run;
  host.process.run = async (argv, init) => { helperCalls += 1; return await runProcess(argv, init); };

  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const startResult = { session: "started" };
  const started = await handlers.get("session.start")!(host, { cwd: home, isInteractive: true }, async () => startResult);
  assert.equal(started, startResult, "session.start passes through untouched");
  assert.deepEqual(registered, [], "no tools are registered");
  assert.deepEqual(commands, [], "no commands are registered");
  assert.ok(notifications.some((text) => text.includes("NOTESOUP_DISABLED")), "the off state is logged");

  const upstream = { blocks: [{ name: "claude:user-context", text: "unrelated upstream block" }] };
  const prompt = await handlers.get("prompt.context")!(host, {}, async () => upstream);
  assert.equal(prompt, upstream, "prompt.context gets no boot block");

  const native = { skip: "engine default" };
  const compact = await handlers.get("session.compact")!(host, { trigger: "auto" }, async () => native);
  assert.equal(compact, native, "native compaction runs exactly as if the mod were absent");

  const completed = await handlers.get("turn.complete")!(host, turnComplete(), async () => ({ done: true }));
  assert.deepEqual(completed, { done: true }, "turn.complete passes through without a reset");
  assert.equal(handlers.has("session.measure"), false, "measure has no reset hook");
  assert.equal(helperCalls, 0, "the helper never runs while disabled");
  const event = { text: "continue", context: ["upstream"] };
  assert.equal(await handlers.get("prompt.submit")!(host, event, async (e) => e), event);
  const tool = { result: "upstream" };
  assert.equal(await handlers.get("tool.call")!(host, { tool: "Read" }, async () => tool), tool);
  assert.equal(helperCalls, 0, "disabled warning routes are transparent too");
});

test("Claude Mod omits context_management always and memory unless kept; disabled passes through", async (t) => {
  for (const mode of ["default", "keep", "disabled"] as const) {
    await t.test(mode, async (t) => {
      const home = mkdtempSync(join(tmpdir(), "claude-context-section-"));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const { host } = fakeEngine(home);
      const readEnv = host.env.get;
      host.env.get = async (name) => name === "NOTESOUP_KEEP_MEMORY" ? (mode === "keep" ? " YES " : undefined)
        : name === "NOTESOUP_DISABLED" && mode === "disabled" ? "1" : readEnv(name);
      const handlers = new Map<string, HookHandler>(), sections: HookHandler[] = [];
      (await loadHookModule(t)).register((event, handler) => event === "prompt.section" ? sections.push(handler) : handlers.set(event, handler));
      await handlers.get("session.start")!(host, { cwd: home, isInteractive: true }, async () => ({}));

      for (const name of ["context_management", "memory"]) {
        const event = { name, text: `engine ${name}` };
        const upstream = { text: event.text };
        let calls = 0;
        const next = async (e: unknown) => { assert.equal(e, event); calls++; return upstream; };
        // Chain the section hooks as the engine does; each matcher passes other names along.
        const result = await sections.reduceRight<(e: unknown) => Promise<unknown>>((rest, handler) => (e) => handler(host, e as Record<string, unknown>, rest), next)(event);
        const kept = mode === "disabled" || (mode === "keep" && name === "memory");
        if (kept) { assert.equal(result, upstream); assert.equal(calls, 1); }
        else { assert.deepEqual(result, { text: null }); assert.equal(calls, 0); }
      }
    });
  }
});

test("Claude Mod boot failure preserves fallback with available, absent, or failing notifications", async (t) => {
  for (const mode of ["available", "no ui", "no toast", "throws", "rejects"] as const) {
    await t.test(mode, async (t) => {
      const hooks = await loadHookModule(t);
      const home = mkdtempSync(join(tmpdir(), "claude-hook-home-"));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const { host, notifications } = fakeEngine(home);
      if (mode === "no ui") delete host.ui;
      else if (mode === "no toast") host.ui = {};
      else if (mode === "throws" || mode === "rejects") {
        host.ui = { toast: (text) => {
          notifications.push(text);
          if (mode === "throws") throw new Error("notification unavailable");
          return Promise.reject(new Error("notification unavailable"));
        } };
      }

      let bootRequests = 0;
      const runProcess = host.process.run;
      host.process.run = async (argv, init) => {
        const request = JSON.parse(String(init?.stdin ?? "")) as { op?: string };
        if (request.op === "boot") {
          bootRequests += 1;
          return { exitCode: 1, stdout: "" };
        }
        return await runProcess(argv, init);
      };
      const handlers = new Map<string, HookHandler>();
      hooks.register((event, handler) => handlers.set(event, handler));
      await handlers.get("session.start")!(host, { cwd: home, isInteractive: true }, async (event: unknown) => event);
      let nextCalls = 0;
      const promptContext = (result: Record<string, unknown>) =>
        handlers.get("prompt.context")!(host, { cwd: home }, async () => { nextCalls += 1; return result; });
      const upstream = { blocks: [{ name: "claude:user-context", text: "unrelated upstream block" }], sentinel: "kept" };
      const failed = await promptContext(structuredClone(upstream));
      assert.deepEqual(failed, {
        ...upstream,
        blocks: [...upstream.blocks, { name: "notesoup:boot", text: "# notesoup\nYour notes didn't load this time (helper exited unsuccessfully). Try `mcp__notesoup__notes_list`; if it fails too, tell the human." }],
      }, "boot failure keeps the original fallback and upstream fields even if notify is absent or fails");
      const expectedNotifications = mode === "no ui" || mode === "no toast" ? 0 : 1;
      assert.equal(notifications.length, expectedNotifications, "one user-facing notification reports the notes boot failure");
      assert.equal(bootRequests, 1);
      assert.equal(nextCalls, 1);

      assert.deepEqual(await promptContext(structuredClone(failed) as Record<string, unknown>), failed);
      assert.equal(notifications.length, expectedNotifications, "a persisted fallback does not notify again");
      assert.equal(bootRequests, 1, "a persisted fallback needs no second boot request");
      assert.equal(nextCalls, 2, "the upstream chain still runs exactly once per prompt");
    });
  }
});

test("Claude Mod hook delivers the helper's shared text, and marks only a refusal as an error", async (t) => {
  const hooks = await loadHookModule(t);
  const home = mkdtempSync(join(tmpdir(), "claude-hook-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host, registered } = fakeEngine(home);
  const handlers = new Map<string, HookHandler>();
  hooks.register((event, handler) => handlers.set(event, handler));
  await handlers.get("session.start")!(host, { cwd: home, isInteractive: true }, async (event: unknown) => event);
  assert.deepEqual(registered.map((spec) => spec.name), ["empty_brain", "get_context_remaining", "notes_write", "notes_update", "notes_read", "notes_list", "history_sessions", "history_list", "history_search", "history_read"]);
  for (const spec of registered) {
    assert.equal(spec.isDeferred, false, `${spec.name} is available from the start without tool search`);
    assert.ok(spec.description.length > 20);
    assert.equal(spec.inputSchema.type, "object");
  }

  const wipeSchema = registered[0]!.inputSchema as { properties: Record<string, { type: string; default?: boolean }>; required?: string[]; additionalProperties: boolean };
  assert.deepEqual(Object.keys(wipeSchema.properties), ["last_word", "terminate"]);
  assert.equal(wipeSchema.properties.last_word!.type, "string");
  assert.equal(wipeSchema.properties.terminate!.type, "boolean");
  assert.equal(wipeSchema.properties.terminate!.default, false);
  assert.equal(wipeSchema.required, undefined, "both arguments are optional");
  assert.equal(wipeSchema.additionalProperties, false);

  const call = (tool: string, params: Record<string, unknown>) => handlers.get("tool.call")!(host, { tool: `mcp__notesoup__${tool}`, tool_use_id: "hook-1", ...params }, async (event: unknown) => event) as Promise<{ result: unknown; isError?: unknown }>;

  let helperText: unknown;
  const run = host.process.run;
  host.process.run = async (argv, init) => {
    const response = await run(argv, init);
    if (JSON.parse(init!.stdin!).op === "tool") helperText = JSON.parse(response.stdout).result.text;
    return response;
  };
  const written = await call("notes_write", { address: "hook.md", content: "hook body" });
  assert.equal(typeof helperText, "string");
  assert.equal(written.result, helperText, "the hook hands back the shared text unchanged");
  assert.equal("isError" in written, false, "a success carries no discriminator at all, not a false one");

  const refused = await call("notes_read", { address: "absent.md" });
  assert.equal(refused.isError, true, "a refusal carries the literal the public ToolCallResult declares");
  assert.match(String(refused.result), /^error: not_found: /, "the refusal reads as the shared error line");

  // A tool this plugin never registered is somebody else's answer, not a notesoup refusal.
  const foreign = await call("other_tool", {});
  assert.equal("result" in foreign, false, "an unregistered tool falls through to the engine's own handling");

  // A rejected host call is the only diagnosis there is, so its reason must reach the model.
  const ran = host.process.run;
  host.process.run = async () => { throw new Error("spawn timed out after 10000ms") };
  const crashed = await call("notes_write", { address: "hook.md", content: "again" });
  host.process.run = ran;
  assert.equal(crashed.isError, true);
  assert.match(String(crashed.result), /^notesoup: helper execution failed: Error: spawn timed out after 10000ms$/, "the host's own reason survives the catch");
});


test("Claude Mod clears at the shared hard point after successful settlement and retains one fresh boot", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-reset-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host, registered, notifications } = fakeEngine(home);
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, event: Record<string, unknown> = {}) => handlers.get(name)!(host, event, async () => ({ sentinel: name }));
  assert.equal(handlers.has("session.measure"), false, "measure has no reset hook");
  // Warning and automatic reset share the same native-derived points.
  let tokens: number | undefined = 140_000;
  let compactions = 0;
  let kept: Array<{ role: string; text: string }> = [];
  const measured = () => ({ context: { tokens, window: 200_000, percent: tokens === undefined ? undefined : (tokens / 200_000) * 100 } });
  host.session.usage = async () => measured();
  host.command.run = async ({ args }) => {
    compactions++;
    const result = await nativeCompaction(host, handlers, args);
    kept = result.messages!;
    tokens = undefined; // The real engine invalidates token usage after compact.
    return {};
  };
  await invoke("session.start", { cwd: home, isInteractive: true });
  const initial = await handlers.get("prompt.context")!(host, {}, async () => ({ blocks: [] })) as { blocks: Array<{ name: string; text: string }> };
  assert.equal(initial.blocks.length, 1, "below the warn point no warning joins the boot");
  assert.match(initial.blocks[0]!.text, /Current context window id: claude:hook-session:0/);
  await invoke("turn.start");
  await invoke("turn.complete", turnComplete());
  assert.equal(compactions, 0, "140000 is below every resolved point");
  host.session.usage = async () => { throw new Error("usage unavailable"); };
  await invoke("turn.complete", turnComplete());
  await invoke("tool.call", { tool: "Read" });
  assert.equal(notifications.filter((text) => text.includes("Brain fullness unknown")).length, 1, "warning usage failure logs once per session");
  host.session.usage = async () => measured();
  await dispatch({ op: "tool", tool: "notes_write", identity: { ...identity, home, cwd: home, sessionId: "hook-session" }, params: { address: "@human/MAP.md", content: "FRESH_NOTES_AT_RESET" } });
  await invoke("turn.start");
  tokens = 158_807;
  await invoke("turn.complete", turnComplete());
  assert.equal(compactions, 0, "one token below the resolved reset point");
  await invoke("turn.start");
  tokens = 158_808;
  assert.equal(compactions, 0, "measurement alone cannot compact under a running turn");
  assert.deepEqual(await invoke("turn.complete", turnComplete()), { sentinel: "turn.complete" });
  await settleHooks();
  assert.equal(compactions, 1);
  assert.equal(kept.length, 2, "the reset is the notes boot followed by the one reset message");
  assert.equal(kept[0]!.role, "user");
  assert.match(kept[0]!.text, /Current context window id: claude:hook-session:1/);
  assert.match(kept[0]!.text, /Previous context window id: claude:hook-session:0/);
  assert.match(kept[0]!.text, /FRESH_NOTES_AT_RESET/);
  assert.doesNotMatch(kept[0]!.text, /OLD_SECRET/);
  assert.ok(BETWEEN_TURNS_CONTINUATIONS.includes(kept[1]!.text), "a post-answer hard clear uses the honest between-turns pool");
  assert.equal(compactions, 1, "invalidated tokens cannot immediately reset twice");
  const upstream = { blocks: [{ name: "unrelated", text: "leave this alone" }], sentinel: "kept" };
  assert.deepEqual(await handlers.get("prompt.context")!(host, {}, async () => upstream), upstream, "the retained boot is not injected a second time");
});

test("Claude Mod preserves context and cancels a queued reset after an unsuccessful turn", async (t) => {
  for (const reason of ["aborted", "error", "refusal"] as const) {
    await t.test(reason, async (t) => {
      const home = mkdtempSync(join(tmpdir(), `claude-reset-${reason}-`));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const { host, notifications } = fakeEngine(home);
      const handlers = new Map<string, HookHandler>();
      (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
      const invoke = (name: string, event: Record<string, unknown> = {}) => handlers.get(name)!(host, event, async () => ({ sentinel: name }));
      let compactions = 0;
      host.command.run = async () => { compactions++; return { text: "reset must not run" }; };
      await invoke("session.start", { cwd: home, isInteractive: true });
      await invoke("turn.start");
      await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: `reset-${reason}`, last_word: "DO_NOT_KEEP" });

      await invoke("turn.complete", turnComplete({ reason }));
      await settleHooks();
      assert.equal(compactions, 0, `${reason} never submits the queued reset`);
      assert.ok(notifications.some(text => text.includes("cancelled") && text.includes(reason)), `${reason} reports that its request was cancelled`);
      await invoke("turn.start");
      await invoke("turn.complete", turnComplete());
      await settleHooks();
      assert.equal(compactions, 0, `${reason} leaves no pending reset for a later successful turn`);
    });
  }
});

test("Claude headless resets through its own manual command, retries failure and keeps user compact vetoed", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-headless-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host, notifications } = fakeEngine(home);
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
  let kept: Array<{ role: string; text: string }> = [];
  let attempts = 0;
  let reject = true;
  host.session.messages = async () => kept;
  host.session.compact = async () => { throw new Error("headless must not call session.compact"); };
  host.command.run = async ({ command }) => {
    attempts++;
    assert.equal(command, "compact");
    if (reject) throw new Error("command unavailable");
    return { text: "Not compacted" };
  };
  // Exercise the user veto before the internally owned command is in flight.
  await invoke("session.start", { cwd: home, isInteractive: false });
  assert.match(JSON.stringify(await invoke("session.compact", { trigger: "manual" })), /use \/fresh-window/);
  await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", last_word: "STICKY", tool_use_id: "reset" });
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(attempts, 1);
  assert.ok(notifications.some(x => x.includes("command unavailable")));
  reject = false;
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(attempts, 2, "failed requests remain pending");
  assert.ok(notifications.some(x => x.includes("Brain not emptied")));
  // The host skips our command hook; the exact one-use instructions admit it.
  host.command.run = async ({ command, args }) => {
    attempts++;
    assert.equal(command, "compact");
    const user = await invoke("session.compact", { trigger: "manual", instructions: "unrelated user instructions" });
    assert.match(JSON.stringify(user), /use \/fresh-window/, "a pending reset does not admit the user's command");
    kept = (await nativeCompaction(host, handlers, args)).messages!;
    return {};
  };
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.match(kept[0]!.text, /claude:hook-session:1/);
  assert.equal(kept[2]!.text, "*You peel a sticky note off your forehead.*\nSTICKY");
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(attempts, 3, "success clears pending exactly once");
  assert.match(JSON.stringify(await invoke("session.compact", { trigger: "manual" })), /use \/fresh-window/);
  await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "reset2" });
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.match(kept[0]!.text, /claude:hook-session:2/);
  assert.equal(kept.length, 2, "sticky is consumed once");
});

test("Claude headless warns, automatically resets at the hard point, and supports both manual aliases", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-headless-auto-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host } = fakeEngine(home);
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
  let tokens: number | undefined = CLAUDE_200K.warn;
  let attempts = 0, prompts = 0;
  host.session.usage = async () => ({ context: { tokens, window: 200_000 } });
  host.prompt.submit = async ({ text }) => { prompts++; await invoke("turn.start"); await invoke("turn.complete", turnComplete()); return { text }; };
  host.command.run = async ({ args }) => {
    attempts++;
    const result = await nativeCompaction(host, handlers, args);
    assert.match(result.messages![0]!.text, new RegExp(`claude:hook-session:${attempts}`));
    tokens = undefined;
    return {};
  };
  await invoke("session.start", { cwd: home, isInteractive: false });
  const warning = await handlers.get("prompt.submit")!(host, { text: "continue" }, async e => e) as { context: string[] };
  assert.deepEqual(warning.context, [CLAUDE_WARNING_PROMPT]);
  tokens = CLAUDE_200K.reset;
  await invoke("turn.start");
  assert.equal(attempts, 0);
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(attempts, 1, "the hard point clears after successful settlement without a tool request");
  for (const command of ["empty", "fresh-window"]) {
    assert.deepEqual(await invoke("command.run", { command }), { text: "🥣 Dumping Brain" });
    await settleHooks();
  }
  assert.equal(attempts, 3);
  assert.equal(prompts, 2, "post-answer auto-reset submits no ghost continuation; only the two idle aliases submit close-outs");
});

test("Claude Mod keeps its window numbering from a boot written before the tag rename", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-legacy-boot-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host } = fakeEngine(home);
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, event: Record<string, unknown> = {}, next: () => Promise<unknown> = async () => ({ sentinel: name })) => handlers.get(name)!(host, event, next);
  const boot = (spelling: "notesoup:window_identity" | "context_window") => `<${spelling}>\nAgent name: claude (brain: claude)\n\nhook-session\n</${spelling}>\n\nCurrent context window id: claude:hook-session:3`;
  for (const spelling of ["context_window", "notesoup:window_identity"] as const) {
    const text = boot(spelling);
    host.session.messages = async () => [{ role: "user", text }];
    await invoke("session.start", { cwd: home, isInteractive: true });
    // A recognised retained boot is not injected a second time into prompt context.
    const context = await invoke("prompt.context", {}, async () => ({ blocks: [] })) as { blocks: Array<{ name: string }> };
    assert.deepEqual(context.blocks, [], `${spelling} is recognised as this session's retained boot`);
    const compacted = await invoke("session.compact", { trigger: "auto", instructions: "", messages: [] }) as { messages: Array<{ text: string }> };
    assert.match(compacted.messages[0]!.text, /Current context window id: claude:hook-session:4/, `${spelling} keeps its window ordinal`);
  }
});

test("Claude Mod refuses to wipe on boot failure and can retry without advancing the window", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-reset-failure-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host } = fakeEngine(home);
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
  await invoke("session.start", { cwd: home, isInteractive: true });
  const run = host.process.run;
  let failBoot = true;
  host.process.run = async (argv, init) => {
    if (JSON.parse(init!.stdin!).op === "boot" && failBoot) return { exitCode: 1, stdout: "" };
    return run(argv, init);
  };
  host.session.usage = async () => ({ context: { tokens: 170_000, window: 200_000 } });
  let result: Awaited<ReturnType<HookEngine["session"]["compact"]>> = {};
  host.command.run = async ({ args }) => {
    result = await nativeCompaction(host, handlers, args);
    return result.skip ? { text: result.skip } : {};
  };
  await invoke("turn.start");
  await invoke("command.run", { command: "empty" });
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.match(result.skip!, /notes didn't load/);
  assert.equal(result.messages, undefined, "a failed builder must veto rather than fall through to summary");
  failBoot = false;
  await invoke("turn.start");
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(result.skip, undefined);
  assert.equal(result.messages!.length, 2);
  assert.match(result.messages![0]!.text, /Current context window id: claude:hook-session:1/, "a failed reset never consumes a window ordinal");
  assert.ok(FORCED_CONTINUATIONS.includes(result.messages![1]!.text));
});

test("Claude Mod manual reset uses one hidden close-out turn, then recovers its boot on reload", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-manual-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host } = fakeEngine(home);
  const commands: string[] = [];
  host.command.register = async (spec) => { commands.push(spec.name); return { command: spec.name }; };
  let handlers = new Map<string, HookHandler>();
  const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
  const prompts: string[] = [];
  let kept: Array<{ role: string; text: string }> = [];
  let compactions = 0;
  host.command.run = async ({ args }) => {
    compactions++;
    kept = (await nativeCompaction(host, handlers, args)).messages!;
    return {};
  };
  host.prompt.submit = async ({ text }) => {
    prompts.push(text);
    await invoke("turn.start", { turnId: "closeout" });
    await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "closeout-reset", terminate: false });
    await invoke("turn.complete", turnComplete());
    return { text };
  };
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  await invoke("session.start", { cwd: home, isInteractive: true });
  assert.deepEqual(commands.sort(), ["empty", "fresh-window", "notesoup"], "the cap command and both reset aliases are registered");
  assert.deepEqual(await invoke("command.run", { command: "empty-brain" }), {}, "the retired spelling passes through instead of resetting");
  assert.equal(compactions, 0);
  const command = await invoke("command.run", { command: "empty" }) as { text: string };
  assert.equal(command.text, "🥣 Dumping Brain");
  await settleHooks();
  assert.equal(prompts.length, 1, "exactly one hidden normal-model close-out turn, not a summary");
  assert.equal(prompts[0], claudeCommandWarningContent(), "the manual close-out uses the command notice without false budget timing");
  assert.equal(compactions, 1);
  assert.equal(kept.length, 2);
  assert.match(kept[0]!.text, /Current context window id: claude:hook-session:1/);
  assert.ok(NORMAL_CONTINUATIONS.includes(kept[1]!.text), "the close-out called the tool, while the command still keeps STOP policy");
  host.session.messages = async () => [{ role: "user", text: "OLD_SECRET" }, ...kept];
  handlers = new Map();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  await invoke("session.start", { cwd: home, isInteractive: true });
  assert.deepEqual(await handlers.get("prompt.context")!(host, {}, async () => ({ blocks: [] })), { blocks: [] }, "reload does not duplicate the already-retained boot");
  await invoke("turn.start");
  await invoke("command.run", { command: "empty" });
  const busyTool = await invoke("tool.call", { tool: "Read" }) as { context?: string[] };
  assert.deepEqual(busyTool.context, [claudeCommandWarningContent()], "busy /empty injects its close-out notice into the running turn's tool result");
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(prompts.length, 1, "a busy manual request that delivered its notice in-turn reuses the current turn instead of submitting another");
  assert.match(kept[0]!.text, /Current context window id: claude:hook-session:2/);
});


test("Claude failed close-outs release the request so manual reset can retry", async (t) => {
  for (const failure of ["texts", "submit", "drop"]) await t.test(failure, async (t) => {
    const home = mkdtempSync(join(tmpdir(), "claude-closeout-retry-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const { host, notifications } = fakeEngine(home);
    const helper = host.process.run;
    let failing = true, resets = 0;
    host.process.run = async (argv, init) => failing && failure === "texts" && JSON.parse(init!.stdin!).op === "texts"
      ? { exitCode: 1, stdout: "" } : helper(argv, init);
    const handlers = new Map<string, HookHandler>();
    (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
    const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
    host.prompt.submit = async ({ text }) => {
      if (failing && failure === "submit") throw new Error("submission unavailable");
      if (failing && failure === "drop") return { drop: "another plugin refused" };
      await invoke("turn.start");
      await invoke("turn.complete", turnComplete());
      return { text };
    };
    host.command.run = async ({ args }) => {
      resets++;
      await nativeCompaction(host, handlers, args);
      return {};
    };
    await invoke("session.start", { isInteractive: true });
    await invoke("command.run", { command: "fresh-window" });
    await settleHooks();
    assert.equal(resets, 0);
    assert.ok(notifications.some(text => text.includes("close-out")), "failure is visible");
    await invoke("turn.start");
    await invoke("turn.complete", turnComplete());
    assert.equal(resets, 0, "a failed close-out must not spring a reset on an unrelated turn");
    failing = false;
    assert.deepEqual(await invoke("command.run", { command: "fresh-window" }), { text: "🥣 Dumping Brain" });
    await settleHooks();
    assert.equal(resets, 1);
  });
});

test("Claude Mod delivers one warning per window through main tools or prompt submission, never boot", async (t) => {
  const { host, invoke, context } = await retainedFixture(t);
  const texts = await dispatch({ op: "texts" }) as { warning: string };
  let tokens = CLAUDE_200K.warn - 1;
  host.session.usage = async () => ({ context: { tokens, window: 200_000 } });
  const foreign = { result: "upstream result", context: ["upstream context"], ref: 1 };
  const tool = (event: Record<string, unknown> = { tool: "Read" }, result: unknown = foreign) => invoke("tool.call", event, result) as Promise<{ result?: string; context?: string[] }>;
  const submit = () => invoke("prompt.submit", { text: "continue", context: ["earlier plugin"] }, {}, async (e) => e) as Promise<{ context: string[] }>;
  assert.equal(await tool(), foreign, "below the warn point the result passes through untouched");
  tokens++;
  assert.deepEqual((await context()).blocks, [], "prompt.context never delivers a warning, even above the runway");
  const denied = { deny: "upstream refusal" };
  assert.equal(await tool({ tool: "Read" }, denied), denied, "deny stays unchanged and does not consume the warning");
  assert.equal(await invoke("tool.call", { tool: "Read", agentId: "child" }, foreign), foreign, "subagent results do not warn");
  const own = await tool({ tool: "mcp__notesoup__notes_list" });
  assert.equal(typeof own.result, "string", "a self-registered result still carries its original text");
  assert.deepEqual(own.context, [texts.warning]);
  assert.equal(await tool(), foreign, "another tool cannot warn twice in the same window");
  assert.deepEqual((await submit()).context, ["earlier plugin"], "tool delivery also consumes the prompt route");

  const reset = () => invoke("session.compact", { trigger: "auto", messages: [] });
  await reset();
  assert.deepEqual(await tool(), { ...foreign, context: [...foreign.context, texts.warning] }, "a new window can warn through a next() tool result");
  assert.equal(await tool(), foreign);
  await reset();
  assert.deepEqual((await submit()).context, ["earlier plugin", texts.warning], "prompt submission preserves earlier context and warns once");
  assert.deepEqual((await submit()).context, ["earlier plugin"]);
  assert.equal(await tool(), foreign, "prompt delivery wins over the later tool route");
  assert.deepEqual((await context()).blocks, [], "no notesoup:warning block is ever added to prompt context");
});

test("Claude warnings read the public nested breakdown and apply pct even without its threshold", async (t) => {
  for (const threshold of [167_000, undefined]) {
    const { host, invoke } = await retainedFixture(t);
    const env = host.env.get;
    host.env.get = async name => name === "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE" ? "65" : name === "CLAUDE_CODE_AUTO_COMPACT_WINDOW" ? "200000" : env(name);
    let tokens = 88_327;
    host.session.usage = async options => ({ context: {
      tokens, window: 200_000,
      ...(options?.breakdown ? { breakdown: { autoCompactThreshold: threshold, isAutoCompactEnabled: true, model: "claude" } } : {}),
    } });
    const run = host.process.run;
    host.process.run = async (argv, init) => {
      const request = JSON.parse(init?.stdin ?? "{}");
      if (request.op === "limits") assert.deepEqual(request.facts.breakdown, { ...(threshold === undefined ? {} : { autoCompactThreshold: threshold }), isAutoCompactEnabled: true, model: "claude" });
      return run(argv, init);
    };
    let resets = 0;
    host.command.run = async () => { resets++; return {}; };
    const submit = () => invoke("prompt.submit", { text: "continue" }, {}, async e => e) as Promise<{ context?: string[] }>;
    assert.equal((await submit()).context, undefined);
    tokens++;
    assert.deepEqual((await submit()).context, [CLAUDE_WARNING_PROMPT]);
    assert.equal((await submit()).context, undefined, "one warning per window");
    await invoke("turn.complete", turnComplete());
    await settleHooks();
    assert.equal(resets, 0, "warning and turn completion never proactively clear");
    assert.equal((await invoke("session.compact", { trigger: "auto" }) as { messages: unknown[] }).messages.length, 2);
    assert.deepEqual((await submit()).context, [CLAUDE_WARNING_PROMPT], "native auto starts a new warning window");
  }
});

test("Claude warning limits follow live model, threshold and settings changes without re-resolving for fill", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-live-limits-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host } = fakeEngine(home);
  let model = "claude-a", threshold = 167_000, tokens = 10_000;
  const settings = { notesoup: { warningRunwayTokens: WARNING_RUNWAY_TOKENS } };
  host.session.model = async () => model;
  host.session.usage = async () => ({ context: { tokens, window: 200_000, breakdown: { model, autoCompactThreshold: threshold } } });
  host.settings.read = async () => settings;
  const helper = host.process.run;
  let resolutions = 0;
  host.process.run = async (argv, init) => {
    if (JSON.parse(init!.stdin!).op === "limits") resolutions++;
    return helper(argv, init);
  };
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  await handlers.get("session.start")!(host, { isInteractive: true }, async e => e);
  const submit = () => handlers.get("prompt.submit")!(host, { text: "continue" }, async e => e) as Promise<{ context?: string[] }>;
  assert.equal((await submit()).context, undefined);
  tokens = 30_000;
  assert.equal((await submit()).context, undefined);
  assert.equal(resolutions, 1, "changing fill reuses the points");
  model = "claude-b";
  assert.equal((await submit()).context, undefined);
  assert.equal(resolutions, 2, "a model change invalidates points even at the same capacity");
  threshold = 67_000;
  assert.equal((await submit()).context, undefined);
  assert.equal(resolutions, 3, "a live threshold change invalidates points without a model change");
  settings.notesoup.warningRunwayTokens = 30_000;
  assert.deepEqual((await submit()).context, [CLAUDE_WARNING_PROMPT]);
  assert.equal(resolutions, 4, "settings changes apply without a session or capacity change");
});

test("Claude Mod consumes a warning only after an accepted delivery and ignores stale generations", async (t) => {
  const { host, invoke } = await retainedFixture(t);
  const texts = await dispatch({ op: "texts" }) as { warning: string };
  host.session.usage = async () => ({ context: { tokens: CLAUDE_200K.warn, window: 200_000 } });
  const event = { text: "continue", context: ["upstream"] };
  const drop = { drop: "another plugin refused" };
  assert.equal(await invoke("prompt.submit", event, drop), drop);
  await assert.rejects(invoke("prompt.submit", event, {}, async () => { throw new Error("submission failed"); }), /submission failed/);
  assert.deepEqual(await invoke("prompt.submit", event, event), event, "a downstream context rewrite does not count as delivery");
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const pending = invoke("prompt.submit", event, {}, async (e) => {
    assert.deepEqual((e as typeof event).context, [...event.context, texts.warning]);
    entered(); await held; return e;
  });
  await ready;
  const result = { result: "tool while prompt enters" };
  assert.equal(await invoke("tool.call", { tool: "Read" }, result), result, "an in-flight accepted route reserves this window against duplicate tool delivery");
  await invoke("session.end", { reason: "clear" });
  host.session.id = async () => "next-session";
  host.session.messages = async () => [];
  await invoke("prompt.context", {}, { blocks: [] });
  release(); await pending;
  const delivered = await invoke("prompt.submit", event, {}, async (e) => e) as typeof event;
  assert.deepEqual(delivered.context, [...event.context, texts.warning], "an old delivery cannot mark the new generation warned");
  assert.equal(await invoke("prompt.submit", event, event), event, "only an accepted delivery consumes the new window");
});

test("Claude Mod keeps warning timing when auto-compact is off without clearing at the old reset point", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-off-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host, notifications } = fakeEngine(home);
  host.settings = { read: async () => ({ autoCompactEnabled: false }) };
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
  let tokens = 151_327;
  let compactions = 0;
  host.session.usage = async () => ({ context: { tokens, window: 200_000 } });
  host.command.run = async ({ args }) => { compactions++; await nativeCompaction(host, handlers, args); return {}; };
  await invoke("session.start", { cwd: home, isInteractive: true });
  await invoke("turn.start");
  await invoke("turn.complete", turnComplete());
  const submit = () => handlers.get("prompt.submit")!(host, { text: "continue" }, async e => e) as Promise<{ context?: string[] }>;
  assert.equal((await submit()).context, undefined);
  tokens = 151_328;
  assert.deepEqual((await submit()).context, [CLAUDE_WARNING_PROMPT], "the hard-window warning point stays 180000 - 8192 - 20480");
  assert.equal(compactions, 0);
  await invoke("turn.start");
  tokens = 171_808;
  await invoke("turn.complete", turnComplete());
  assert.equal(compactions, 0, "the former 200000 - 20000 - 8192 reset point is not a clear trigger");
  assert.deepEqual(notifications.filter((text) => text.includes("unavailable") || text.includes("Couldn't")), [], "a resolvable configuration logs no failure");
});

test("Claude Mod suppresses warnings and explicit reset requests under DISABLE_COMPACT", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-disabled-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host, notifications } = fakeEngine(home);
  host.env = { get: async (name) => name === "NOTESOUP_HOME" ? home : name === "DISABLE_COMPACT" ? "1" : undefined };
  let prompts = 0;
  host.prompt.submit = async ({ text }) => { prompts++; return { text }; };
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
  let compactions = 0;
  host.session.usage = async () => ({ context: { tokens: 190_000, window: 200_000 } });
  host.command.run = async () => { compactions++; return {}; };
  await invoke("session.start", { cwd: home, isInteractive: true });
  assert.equal(notifications.length, 1, "one startup line");
  assert.match(notifications[0]!, /DISABLE_COMPACT/);
  const manual = await invoke("command.run", { command: "empty" }) as { text: string };
  assert.match(manual.text, /DISABLE_COMPACT/);
  const tool = await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "disabled-compact" }) as { result: string; isError?: boolean };
  assert.equal(tool.isError, true);
  assert.match(tool.result, /DISABLE_COMPACT/);
  await invoke("turn.start");
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(prompts, 0, "no close-out turn is queued");
  assert.equal(compactions, 0, "disabled reset requests never run");
  assert.equal(notifications.length, 1, "detection logs once, not per turn");
  const upstream = { result: "upstream", context: ["other plugin"] };
  assert.equal(await handlers.get("tool.call")!(host, { tool: "Read" }, async () => upstream), upstream, "DISABLE_COMPACT also suppresses warnings");
});

test("Claude Mod skips the warning when thresholds cannot be resolved", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-nolimits-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host, notifications } = fakeEngine(home);
  const run = host.process.run;
  host.process.run = async (argv, init) => {
    if (init?.stdin && JSON.parse(init.stdin).op === "limits") return { exitCode: 1, stdout: "" };
    return run(argv, init);
  };
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
  let compactions = 0;
  host.session.usage = async () => ({ context: { tokens: 190_000, window: 200_000 } });
  host.command.run = async () => { compactions++; return {}; };
  await invoke("session.start", { cwd: home, isInteractive: true });
  await invoke("turn.start");
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  await invoke("tool.call", { tool: "Read" });
  assert.equal(compactions, 0, "an unresolvable point never resets");
  assert.equal(notifications.filter((text) => text.includes("Brain size unknown")).length, 1, "one line, not one per turn");
});

test("Claude skill projections stay byte-identical to canonical shared files and never collide with commands", () => {
  assert.deepEqual(
    readFileSync(join(process.cwd(), "plugins/claude/skills/notesoup-guide/SKILL.md")),
    readFileSync(join(process.cwd(), "skills/notesoup-guide/SKILL.md")),
  );
  assert.equal(existsSync(join(process.cwd(), "plugins/claude/skills/dream/SKILL.md")), false, "Claude does not ship the Pi-only dream skill");
  assert.equal(existsSync(join(process.cwd(), "plugins/claude/playbook.md")), false, "Claude does not ship the dream playbook");
  assert.equal(claudePluginOwnedBareCommands().size, 0, "no plugin skill shares the plugin's own bare slash-command name");
});

test("Claude Mod keeps the turn latch through subagent turns", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "claude-subagent-home-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const { host } = fakeEngine(home);
	const handlers = new Map<string, HookHandler>();
	(await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
	const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
	let compactions = 0;
	host.session.usage = async () => ({ context: { tokens: 190_000, window: 200_000 } });
	host.command.run = async ({ args }) => { compactions++; await nativeCompaction(host, handlers, args); return {}; };
	await invoke("session.start", { cwd: home, isInteractive: true });
	await invoke("turn.start");
	await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "explicit" });
	await invoke("turn.start", { agentId: "sub-1" });
	await invoke("turn.complete", turnComplete({ agentId: "sub-1" }));
	assert.equal(compactions, 0, "a subagent turn cannot release the main turn's latch");
	await invoke("turn.complete", turnComplete());
	await settleHooks();
	assert.equal(compactions, 1, "the main turn still resets at its own end");
});

test("Claude Mod treats DISABLE_COMPACT=off as not disabled", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "claude-flag-off-home-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const { host, notifications } = fakeEngine(home);
	host.env = { get: async (name) => name === "NOTESOUP_HOME" ? home : name === "DISABLE_COMPACT" ? "off" : undefined };
	const handlers = new Map<string, HookHandler>();
	(await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
	const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
	let compactions = 0;
	host.session.usage = async () => ({ context: { tokens: 190_000, window: 200_000 } });
	host.command.run = async ({ args }) => { compactions++; await nativeCompaction(host, handlers, args); return {}; };
	await invoke("session.start", { cwd: home, isInteractive: true });
	assert.deepEqual(notifications.filter((text) => text.includes("DISABLE_COMPACT")), [], "an explicit off is not a disable");
	await invoke("turn.start");
	await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "explicit" });
	await invoke("turn.complete", turnComplete());
	await settleHooks();
	assert.equal(compactions, 1, "the explicit reset still runs");
});

test("Claude Mod retries an unresolvable warning threshold inside the same window", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "claude-retry-home-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const { host } = fakeEngine(home);
	const helper = host.process.run;
	let limitsCalls = 0;
	host.process.run = async (argv, init) => {
		const request = JSON.parse(String(init?.stdin ?? "{}")) as { op?: string };
		if (request.op === "limits" && ++limitsCalls === 1) return { exitCode: 1, stdout: "" };
		return await helper(argv, init);
	};
	const handlers = new Map<string, HookHandler>();
	(await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
	const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
	let compactions = 0;
	host.session.usage = async () => ({ context: { tokens: 190_000, window: 200_000 } });
	host.command.run = async ({ args }) => { compactions++; await nativeCompaction(host, handlers, args); return {}; };
	await invoke("session.start", { cwd: home, isInteractive: true });
	await handlers.get("prompt.submit")!(host, { text: "continue" }, async e => e);
	assert.equal(limitsCalls, 1, "the first limits round trip failed");
	assert.equal(compactions, 0, "one failed resolution does not disable the window");
	const retried = await handlers.get("prompt.submit")!(host, { text: "continue" }, async e => e) as { context: string[] };
	assert.deepEqual(retried.context, [CLAUDE_WARNING_PROMPT]);
	assert.equal(limitsCalls, 2, "the retry runs in the same window");
	assert.equal(compactions, 0, "warning threshold resolution never resets");
});

/** Start from a real retained boot, as after notesoup reset or a plugin reload. */
async function retainedFixture(t: test.TestContext) {
  const home = mkdtempSync(join(tmpdir(), "claude-lifecycle-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host, notifications } = fakeEngine(home);
  const boot = await dispatch({ op: "boot", identity: { ...identity, home, cwd: home, sessionId: "hook-session" }, window: 2, tools: {
    notes: "mcp__notesoup__notes_*", notesList: "mcp__notesoup__notes_list",
    history: "unavailable", remaining: "unavailable", wipe: "/fresh-window",
  } }) as string;
  host.session.messages = async () => [{ role: "user", text: `# notesoup:boot\n${boot}` }];
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, e: Record<string, unknown> = {}, result: unknown = {}, next?: (e: unknown) => Promise<unknown>) =>
    handlers.get(name)!(host, e, next ?? (async () => result));
  const context = async () => await invoke("prompt.context", {}, { blocks: [] }) as { blocks: Array<{ name: string; text: string }> };
  await invoke("session.start", { cwd: home, isInteractive: true });
  assert.deepEqual((await context()).blocks, [], "the existing boot is retained, not injected twice");
  return { home, host, invoke, context, boot, handlers, notifications };
}

test("Claude runtime cap warns and clears at a safe main batch boundary, then survives the reset", async (t) => {
  const { host, invoke, handlers } = await retainedFixture(t);
  let tokens: number | undefined = 38_327, window = 200_000, resets = 0;
  const prompts: string[] = [];
  const settings = { autoCompactWindow: 200_000 };
  host.settings.read = async () => settings;
  host.session.usage = async () => ({ context: { tokens, window, breakdown: { autoCompactThreshold: window - 33_000, isAutoCompactEnabled: true, model: "claude" } } });
  host.prompt.submit = async ({ text }) => { prompts.push(text); return { text }; };
  host.command.run = async ({ command, args }) => {
    assert.equal(command, "compact", "the existing notes-only reset runs; /autocompact is never called");
    resets++;
    await nativeCompaction(host, handlers, args);
    tokens = undefined;
    return {};
  };
  const cap = async (args: string) => await invoke("command.run", { command: "notesoup", args }) as { text: string };
  assert.match((await cap("cap 100k")).text, /100,000/);
  for (const value of ["cap 0", "cap garbage", "cap 100k extra", "cap 1k"]) {
    assert.match((await cap(value)).text, /Usage:|too small/);
    assert.match((await cap("cap")).text, /100,000/, "a refused cap keeps the previous one");
  }
  assert.equal((await invoke("tool.call", { tool: "Read" }) as { context?: string[] }).context, undefined);
  tokens = 38_328;
  assert.deepEqual((await invoke("tool.call", { tool: "Read" }) as { context?: string[] }).context, [CLAUDE_WARNING_PROMPT]);
  tokens = 58_807;
  await invoke("turn.start", { turnId: "main" });
  type Step = ($: HookEngine, e: Record<string, unknown>, next: (e: unknown) => AsyncGenerator<Record<string, unknown>, unknown>) => AsyncGenerator<Record<string, unknown>, unknown>;
  const step = handlers.get("turn.step")! as unknown as Step;
  const chunks = async (agentId?: string) => {
    const result = [];
    for await (const chunk of step(host, { turnId: "main", index: 1, ...(agentId ? { agentId } : {}) }, async function* () { yield { kind: "text", text: "model" }; return {}; })) result.push(chunk);
    return result;
  };
  assert.deepEqual(await chunks(), [{ kind: "text", text: "model" }]);
  tokens = 58_808;
  await Promise.all([invoke("tool.call", { tool: "Read" }), invoke("tool.call", { tool: "Bash" })]);
  assert.equal(resets, 0, "all sibling tool results finish before the hard point can act");
  assert.deepEqual(await chunks("child"), [{ kind: "text", text: "model" }], "child steps never reset the main brain");
  assert.deepEqual(await chunks(), [{ kind: "stop", stopReason: "end_turn", usage: null }]);
  await invoke("turn.complete", turnComplete({ turnId: "main", reason: "error" }));
  await settleHooks();
  assert.equal(resets, 0, "a failed turn cannot commit a budget reset");
  await invoke("turn.start", { turnId: "main" });
  await chunks();
  await invoke("turn.complete", turnComplete({ turnId: "main" }));
  await settleHooks();
  assert.equal(resets, 1);
  assert.equal(prompts.length, 1, "a confirmed automatic reset continues exactly once");
  assert.ok(FORCED_CONTINUATIONS.includes((await host.session.messages())[1]!.text), "only a real tool request uses the normal handoff pool");
  assert.match((await cap("cap")).text, /100,000/, "cap survives notesoup rollover");
  assert.deepEqual(settings, { autoCompactWindow: 200_000 }, "the user's settings stay untouched");
  await cap("cap off");
  tokens = 80_000;
  await invoke("turn.start", { turnId: "main" });
  assert.deepEqual(await chunks(), [{ kind: "text", text: "model" }], "off immediately restores the native budget");
  window = 64_000;
  tokens = 22_807;
  await cap("cap 100k");
  assert.deepEqual(await chunks(), [{ kind: "text", text: "model" }]);
  tokens++;
  await invoke("turn.complete", turnComplete({ turnId: "main" }));
  await settleHooks();
  assert.equal(resets, 2, "a smaller model clears at its own point, not at the cap's point");
  await invoke("session.end");
  assert.match((await cap("cap")).text, /cap off/, "a different session does not inherit the runtime cap");
});

test("Claude empty_brain stops at the batch boundary, carries last_word, and resumes once after commit", async (t) => {
  const { host, invoke, handlers } = await retainedFixture(t);
  host.session.usage = async () => ({ context: { tokens: 100, window: 200_000 } });
  const resets: Array<{ messages: Array<{ role: string; text: string }> }> = [];
  const origins: string[] = [];
  const run = host.process.run;
  host.process.run = async (argv, init) => {
    const request = JSON.parse(init!.stdin!) as { op: string; origin?: string };
    if (request.op === "continuation") origins.push(request.origin!);
    return run(argv, init);
  };
  const prompts: string[] = [];
  host.prompt.submit = async ({ text }) => { prompts.push(text); return { text }; };
  host.command.run = async ({ args }) => {
    const result = await nativeCompaction(host, handlers, args);
    resets.push(result as typeof resets[number]);
    return {};
  };
  await invoke("turn.start");
  const call = (params: Record<string, unknown> = {}) => invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "wipe", ...params }) as Promise<{ result: string; isError?: boolean }>;
  const accepted = await call({ last_word: "  next move: test  " });
  assert.equal(accepted.isError, undefined);
  assert.match(accepted.result, /tool batch will finish/);
  await call({ last_word: "must not replace the first request" });
  await invoke("turn.complete", turnComplete({ agentId: "child" }));
  assert.equal(resets.length, 0, "neither tool execution nor a child completion resets a running main turn");
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(resets.length, 1, "the tool requests a reset even far below the budget threshold");
  assert.equal(prompts.length, 1, "the committed reset explicitly starts one continuation");
  assert.deepEqual(origins, ["normal"]);
  assert.ok(NORMAL_CONTINUATIONS.includes(resets[0]!.messages[1]!.text));
  assert.deepEqual(resets[0]!.messages.slice(2).map((row) => row.text), ["*You peel a sticky note off your forehead.*\nnext move: test"]);
  assert.match(resets[0]!.messages[0]!.text, /mcp__notesoup__empty_brain/);
  await invoke("turn.start");
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(resets.length, 1, "the successful tool request does not leak into the next window");
  assert.equal(prompts.length, 1, "later completion cannot resubmit the consumed continuation");
  const forced = await invoke("session.compact", { trigger: "auto" }) as { messages: Array<{ role: string; text: string }> };
  assert.deepEqual(origins, ["normal", "forced"]);
  assert.equal(forced.messages.length, 2, "the sticky note does not leak into the next reset");
  assert.ok(FORCED_CONTINUATIONS.includes(forced.messages[1]!.text));
});

test("Claude empty_brain keeps the first terminate policy and sticky, defaulting to resume", async (t) => {
  for (const terminate of [undefined, false, true]) await t.test(terminate === undefined ? "omitted" : String(terminate), async (t) => {
    const { host, invoke, handlers } = await retainedFixture(t);
    let resets = 0, prompts = 0;
    const kept: Array<Array<{ role: string; text: string }>> = [];
    host.command.run = async ({ args }) => {
      resets++;
      kept.push((await nativeCompaction(host, handlers, args)).messages!);
      return {};
    };
    host.prompt.submit = async ({ text }) => { prompts++; return { text }; };
    await invoke("turn.start", { turnId: "first" });
    const first = await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "first", last_word: "FIRST_STICKY", ...(terminate === undefined ? {} : { terminate }) }) as { isError?: boolean };
    assert.equal(first.isError, undefined);
    await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "duplicate", last_word: "SECOND_STICKY", terminate: terminate !== true });
    await invoke("turn.complete", turnComplete({ turnId: "first" }));
    await settleHooks();
    assert.equal(resets, 1);
    assert.equal(prompts, terminate === true ? 0 : 1, "the first call's policy wins over the duplicate");
    assert.equal(kept[0]![2]!.text, "*You peel a sticky note off your forehead.*\nFIRST_STICKY");
    await invoke("turn.start", { turnId: "next" });
    await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "next" });
    await invoke("turn.complete", turnComplete({ turnId: "next" }));
    await settleHooks();
    assert.equal(resets, 2);
    assert.equal(prompts, terminate === true ? 1 : 2, "STOP is consumed by its reset and does not poison the next request");
    assert.equal(kept[1]!.length, 2, "the first sticky is consumed too");
  });
});

test("Claude native auto compaction preserves a pending STOP until the current turn ends", async (t) => {
  for (const origin of ["tool", "command"]) await t.test(origin, async (t) => {
    const { host, invoke, handlers } = await retainedFixture(t);
    let resets = 0, prompts = 0, requests = 0;
    host.command.run = async ({ args }) => { resets++; await nativeCompaction(host, handlers, args); return {}; };
    host.prompt.submit = async ({ text }) => { prompts++; return { text }; };
    const step = handlers.get("turn.step")! as unknown as ($: HookEngine, e: Record<string, unknown>, next: (e: unknown) => AsyncGenerator<Record<string, unknown>, unknown>) => AsyncGenerator<Record<string, unknown>, unknown>;
    const chunks = async (turnId: string) => {
      const output = [];
      for await (const chunk of step(host, { turnId, index: 1 }, async function* () { requests++; yield { kind: "text", index: 0, text: "model" }; return {}; })) output.push(chunk);
      return output;
    };
    await invoke("turn.start", { turnId: "stopping" });
    if (origin === "tool") await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "stop", terminate: true });
    else await invoke("command.run", { command: "empty" });
    await invoke("session.compact", { trigger: "auto" });
    await invoke("session.compact", { trigger: "auto" });
    assert.deepEqual(await chunks("stopping"), [{ kind: "stop", stopReason: "end_turn", usage: null }], "another auto reset cannot disarm the current-turn cutoff");
    await invoke("turn.complete", turnComplete({ turnId: "stopping" }));
    await settleHooks();
    assert.equal(requests, 0, "auto compaction cannot consume the explicit STOP and send another request");
    assert.equal(resets, 0, "the completed auto reset is not repeated at turn completion");
    assert.equal(prompts, 0);
    await invoke("turn.start", { turnId: "later" });
    assert.deepEqual(await chunks("later"), [{ kind: "text", index: 0, text: "model" }]);
    await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "default" });
    await invoke("turn.complete", turnComplete({ turnId: "later" }));
    await settleHooks();
    assert.equal(resets, 1);
    assert.equal(prompts, 1, "the consumed auto STOP does not leak into a later default reset");
  });
});

test("Claude a new reset after auto commit and natural input owns its own terminate policy", async (t) => {
  const { host, invoke, handlers } = await retainedFixture(t);
  let resets = 0, prompts = 0, requests = 0;
  host.command.run = async ({ args }) => { resets++; await nativeCompaction(host, handlers, args); return {}; };
  host.prompt.submit = async ({ text }) => { prompts++; return { text }; };
  type Step = ($: HookEngine, e: Record<string, unknown>, next: (e: unknown) => AsyncGenerator<never, unknown>) => AsyncGenerator<unknown, unknown>;
  const step = handlers.get("turn.step")! as unknown as Step;
  const request = async (toolUses: unknown[] = []) => {
    const iterator = step(host, { turnId: "main", index: requests }, async function* () {
      requests++;
      return { toolUses, stopReason: toolUses.length ? "tool_use" : "end_turn" };
    });
    return iterator.next();
  };
  await invoke("turn.start", { turnId: "main" });
  await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "old", terminate: true, last_word: "OLD_STICKY" });
  const auto = await invoke("session.compact", { trigger: "auto" }) as { messages: Array<{ text: string }> };
  assert.match(auto.messages[2]!.text, /OLD_STICKY/);
  await invoke("prompt.submit", { text: "handle new work", turnId: "main" }, { text: "accepted" });
  const read = { name: "Read", input: { file_path: "fixture" } };
  assert.deepEqual(await request([read]), { done: true, value: { toolUses: [read], stopReason: "tool_use" } });
  await invoke("tool.call", { tool: "Read", tool_use_id: "new-work" }, { result: "file body" });
  assert.deepEqual(await request(), { done: true, value: { toolUses: [], stopReason: "end_turn" } }, "input releases the entire subsequent tool workflow");
  await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "new" });
  assert.deepEqual(await request(), { done: false, value: { kind: "stop", stopReason: "end_turn", usage: null } }, "the new request re-arms its own cutoff");
  await invoke("turn.complete", turnComplete({ turnId: "main" }));
  await settleHooks();
  assert.equal(requests, 2);
  assert.equal(resets, 1, "only the new request needs an explicit reset");
  assert.equal(prompts, 1, "the consumed request's terminate policy does not leak into the new default request");
  assert.equal((await host.session.messages()).length, 2, "the consumed sticky does not leak either");
});

test("Claude turn.step streams an end_turn only for the requesting main turn", async (t) => {
  const { host, invoke, handlers } = await retainedFixture(t);
  type StepResult = { turnId: string; index: number; answer: string; toolUses: unknown[]; stopReason: string; usage: null };
  type Step = ($: HookEngine, e: Record<string, unknown>, next: (e: Record<string, unknown>) => AsyncGenerator<Record<string, unknown>, StepResult>) => AsyncGenerator<Record<string, unknown>, StepResult>;
  const step = handlers.get("turn.step")! as unknown as Step;
  let requests = 0, toolReply = false;
  const next = async function* (e: Record<string, unknown>): AsyncGenerator<Record<string, unknown>, StepResult> {
    requests++;
    if (toolReply) {
      yield { kind: "tool", index: 0, id: "natural-tool", name: "Read" };
      yield { kind: "input", index: 0, json: '{"file_path":"fixture"}' };
      yield { kind: "stop", stopReason: "tool_use", usage: null };
      return { turnId: String(e.turnId), index: Number(e.index), answer: "", toolUses: [{ name: "Read", input: { file_path: "fixture" } }], stopReason: "tool_use", usage: null };
    }
    yield { kind: "text", index: 0, text: "from model" };
    return { turnId: String(e.turnId), index: Number(e.index), answer: "from model", toolUses: [], stopReason: "end_turn", usage: null };
  };
  const drain = async (event: Record<string, unknown>) => {
    const iterator = step(host, event, next), chunks = [];
    while (true) {
      const item = await iterator.next();
      if (item.done) return { chunks, result: item.value };
      chunks.push(item.value);
    }
  };
  const main = { turnId: "main", index: 1, model: "claude", messageCount: 4 };
  assert.equal((await drain(main)).result.answer, "from model");
  assert.equal((await drain({ ...main, agentId: "child" })).result.answer, "from model");
  await invoke("turn.start", { turnId: "main" });
  await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "cut" });
  assert.equal((await drain({ ...main, agentId: "child" })).result.answer, "from model", "a child still reaches its model with the main latch set");
  const stopped = await drain(main);
  assert.equal(requests, 3, "the requesting main step never calls next");
  assert.deepEqual(stopped.chunks, [{ kind: "stop", stopReason: "end_turn", usage: null }]);
  assert.deepEqual(stopped.result, { turnId: "main", index: 1, answer: "", toolUses: [], stopReason: "end_turn", usage: null });
  await invoke("prompt.submit", { text: "new input", turnId: "main" }, { text: "new input" });
  toolReply = true;
  assert.equal((await drain(main)).result.stopReason, "tool_use", "same-turn input can ask for tools");
  toolReply = false;
  assert.equal((await drain({ ...main, index: 2 })).result.answer, "from model", "the following request also proceeds; the old cutoff stays released");
  await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "rearm", last_word: "second sticky" });
  assert.deepEqual((await drain(main)).chunks, stopped.chunks, "another valid tool call re-arms the cutoff after processing new input");
  assert.equal(requests, 5);

  // The input can be accepted before the first empty_brain call has latched.
  await invoke("session.start", { isInteractive: true });
  await invoke("turn.start", { turnId: "main" });
  await invoke("prompt.submit", { text: "early input", turnId: "main" }, { text: "early input" });
  await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "late-latch" });
  assert.equal((await drain(main)).result.answer, "from model");
  assert.equal((await drain({ ...main, index: 2 })).result.answer, "from model");
  assert.equal(requests, 7, "input accepted before the latch releases it for the whole remainder of the turn");
  let resets = 0;
  host.command.run = async () => { resets++; return {}; };
  await invoke("prompt.submit", { text: "arrived after the last request", turnId: "main" }, { text: "accepted" });
  await invoke("turn.complete", turnComplete({ turnId: "main" }));
  await settleHooks();
  assert.equal(resets, 0, "completion cannot clear accepted input that no step has delivered yet");
  await invoke("turn.start", { turnId: "natural" });
  assert.equal((await drain({ ...main, turnId: "natural", index: 0 })).result.answer, "from model");
  await invoke("turn.complete", turnComplete({ turnId: "natural" }));
  await settleHooks();
  assert.equal(resets, 1, "the natural turn's successful completion can release the pending reset");
});

test("Claude headless waits for actual kept boot after an early command receipt", async (t) => {
  const { host, invoke, handlers } = await retainedFixture(t);
  await invoke("session.start", { isInteractive: false });
  let built: Awaited<ReturnType<typeof nativeCompaction>> = {}, receipt = false, prompts = 0;
  host.command.run = async ({ args }) => {
    built = await handlers.get("session.compact")!(host, { trigger: "manual", instructions: args }, async () => ({})) as typeof built;
    receipt = true;
    return {};
  };
  host.prompt.submit = async ({ text }) => { prompts++; return { text }; };
  await invoke("turn.start", { turnId: "main" });
  await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "early-receipt" });
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(receipt, true);
  assert.equal(prompts, 0, "a proposal and command receipt do not prove commit");
  await keepCompaction(host, handlers, built);
  await settleHooks();
  assert.equal(prompts, 1, "the host's kept boot releases exactly one continuation");
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(prompts, 1);
});

test("Claude uncommitted compaction and rewritten kept boot never resume", async (t) => {
  for (const mode of ["headless veto", "interactive veto", "rewritten boot"]) await t.test(mode, async (t) => {
    const { host, invoke, handlers, notifications } = await retainedFixture(t);
    const interactive = mode === "interactive veto";
    await invoke("session.start", { isInteractive: interactive });
    let prompts = 0;
    host.prompt.submit = async ({ text }) => { prompts++; return { text }; };
    host.command.run = async ({ args }) => {
      const built = await handlers.get("session.compact")!(host, { trigger: "manual", instructions: args }, async () => ({})) as { messages: Array<{ role: string; text: string }> };
      if (mode === "rewritten boot") {
        await keepCompaction(host, handlers, { messages: [{ role: "user", text: "REWRITTEN_BOOT" }, ...built.messages.slice(1)] });
      } else if (!interactive) {
        // No boundary was kept. Native command rows still finish a refused
        // command and release the waiter even if our proposal was prepared.
        const message = { type: "user", content: [{ type: "text", text: "Not compacted" }] };
        await handlers.get("session.append")!(host, { door: "command", origin: { kind: "plugin", name: "notesoup" }, message }, async () => ({ uuid: "veto-command", message }));
      }
      return { text: "Not compacted" };
    };
    await invoke("turn.start");
    await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: mode });
    await invoke("turn.complete", turnComplete());
    await settleHooks();
    assert.equal(prompts, 0);
    assert.ok(notifications.some((text) => text.includes("Brain not emptied")), "a missing boundary or rewritten boot releases the worker with a failure");
  });
});

test("Claude manual STOP can override a tool reset while its command is in flight", async (t) => {
  const { host, invoke, handlers } = await retainedFixture(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let prompts = 0;
  host.prompt.submit = async ({ text }) => { prompts++; return { text }; };
  host.command.run = async ({ args }) => {
    await held;
    await nativeCompaction(host, handlers, args);
    return {};
  };
  await invoke("turn.start");
  await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "tool" });
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  await invoke("command.run", { command: "fresh-window" });
  release();
  await settleHooks();
  assert.equal(prompts, 0, "the late command wins until continuation submission");
  assert.match((await host.session.messages())[0]!.text, /claude:hook-session:3/);
});

test("Claude naturally queued input takes over without an extra plugin continuation", async (t) => {
  const { host, invoke, handlers } = await retainedFixture(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let prompts = 0, resets = 0;
  host.prompt.submit = async ({ text }) => { prompts++; return { text }; };
  host.command.run = async ({ args }) => { resets++; await held; await nativeCompaction(host, handlers, args); return {}; };
  await invoke("turn.start", { turnId: "old" });
  await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "tool" });
  await invoke("turn.complete", turnComplete({ turnId: "old" }));
  await settleHooks();
  await invoke("prompt.submit", { text: "HANDLE_THIS_ONCE", origin: { kind: "sdk" } }, { text: "HANDLE_THIS_ONCE" });
  release();
  await settleHooks();
  assert.equal(prompts, 0, "acceptance alone suppresses continuation before the natural turn starts");
  await invoke("turn.start", { turnId: "human", text: "HANDLE_THIS_ONCE" });
  const step = handlers.get("turn.step")! as unknown as ($: HookEngine, e: Record<string, unknown>, next: (e: unknown) => AsyncGenerator<never, unknown>) => AsyncGenerator<unknown, unknown>;
  let requests = 0;
  const iterator = step(host, { turnId: "human", index: 0 }, async function* () { requests++; return { answer: "handled" }; });
  assert.deepEqual(await iterator.next(), { done: true, value: { answer: "handled" } });
  await invoke("turn.complete", turnComplete({ turnId: "human" }));
  await settleHooks();
  assert.equal(requests, 1);
  assert.equal(resets, 1);
  assert.equal(prompts, 0, "the natural turn handles its input; nothing replays or starts a duplicate turn");
});

test("Claude continuation submission failure never recompacts a committed reset", async (t) => {
  for (const failure of ["drop", "throw"]) await t.test(failure, async (t) => {
    const { host, invoke, handlers } = await retainedFixture(t);
    let resets = 0;
    host.command.run = async ({ args }) => { resets++; await nativeCompaction(host, handlers, args); return {}; };
    host.prompt.submit = async () => { if (failure === "throw") throw new Error("submit unavailable"); return { drop: "refused" }; };
    await invoke("turn.start");
    await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: failure });
    await invoke("turn.complete", turnComplete());
    await settleHooks();
    await invoke("turn.start");
    await invoke("turn.complete", turnComplete());
    await settleHooks();
    assert.equal(resets, 1);
  });
});

test("Claude empty_brain accepts 500 code points", async (t) => {
  const { host, invoke } = await retainedFixture(t);
  host.session.usage = async () => ({ context: { tokens: 100, window: 200_000 } });
  const sticky = "🐟".repeat(500);
  const accepted = await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "limit-wipe", last_word: `  ${sticky}  ` }) as { isError?: boolean };
  assert.equal(accepted.isError, undefined);
  const result = await invoke("session.compact", { trigger: "auto" }) as { messages: Array<{ text: string }> };
  assert.equal(result.messages[2]!.text, `*You peel a sticky note off your forehead.*\n${sticky}`);
});

test("Claude empty_brain refuses unsupported calls without queuing a reset", async (t) => {
  const { host, invoke, handlers } = await retainedFixture(t);
  let resets = 0, prompts = 0;
  host.command.run = async ({ args }) => { resets++; await nativeCompaction(host, handlers, args); return {}; };
  host.prompt.submit = async ({ text }) => { prompts++; return { text }; };
  await invoke("turn.start");
  const call = (params: Record<string, unknown>) => invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "bad-wipe", ...params }) as Promise<{ result: string; isError?: boolean }>;
  for (const [params, reason] of [[{ agentId: "child" }, /only the main agent/], [{ last_word: "x".repeat(501) }, /Shorten it/], [{ last_word: 7 }, /must be a string/], [{ terminate: "false" }, /terminate must be a boolean/], [{ terminate: null }, /terminate must be a boolean/], [{ terminate: 0 }, /terminate must be a boolean/]] as const) {
    const refused = await call(params);
    assert.equal(refused.isError, true);
    assert.match(refused.result, reason);
  }
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(resets, 0);
  assert.equal(prompts, 0);
  await invoke("turn.start");
  await call({});
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(resets, 1);
  assert.equal(prompts, 1, "invalid arguments leave neither a pending reset nor a sticky STOP policy");
});

test("Claude asks for one handoff per compaction and reuses it when the same window retries", async (t) => {
  const { host, invoke } = await retainedFixture(t);
  const run = host.process.run;
  const draws: string[] = [];
  host.process.run = async (argv, init) => {
    const request = init?.stdin ? JSON.parse(init.stdin) as { op?: string } : {};
    if (request.op === "continuation") draws.push(init?.stdin!);
    return run(argv, init);
  };
  // Every read path stays pure: no boot, warning, context, or measure draws a handoff.
  await invoke("prompt.context", {}, { blocks: [] });
  await invoke("turn.start");
  await invoke("turn.complete", turnComplete());
  assert.equal(draws.length, 0, "only a reset draws, never a read");

  const lines: string[] = [];
  host.prompt.submit = async ({ text }) => { await invoke("turn.start"); return { text }; };
  // The host retries one plugin compaction for the same window: one artifact, one draw.
  host.command.run = async ({ args }) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await invoke("session.compact", { trigger: "manual", instructions: args }) as { messages: Array<{ role: string; text: string }> };
      lines.push(result.messages[1]!.text);
    }
    return { text: "not committed" };
  };
  assert.equal(((await invoke("command.run", { command: "fresh-window", args: "" })) as { text: string }).text, "🥣 Dumping Brain");
  await settleHooks();
  await invoke("turn.complete", turnComplete());
  await settleHooks();
  assert.equal(draws.length, 1, "a retried compaction adds no second draw");
  assert.equal(lines.length, 2, "both attempts returned a handoff");
  assert.equal(lines[0], lines[1], "both attempts carry the same artifact's paragraph");
  assert.ok(FORCED_CONTINUATIONS.includes(lines[0]!), "a command without a model tool request still uses the forced pool");
});

test("Claude session.end gives /clear, /resume and /branch a fresh boot and identity", async (t) => {
  for (const action of ["clear", "resume", "branch"]) {
    await t.test(action, async (t) => {
      const { host, invoke, context } = await retainedFixture(t);
      host.session.usage = async () => ({ context: { tokens: 138_328, window: 200_000 } });
      assert.deepEqual((await invoke("prompt.submit", { text: "continue" }, {}, async (e) => e) as { context: string[] }).context, [CLAUDE_WARNING_PROMPT], "the old window has already warned");
      await invoke("turn.start");
      await invoke("command.run", { command: "empty" });
      const ended = { sentinel: action };
      assert.equal(await invoke("session.end", { reason: action === "clear" ? "clear" : "resume", sessionId: "hook-session" }, ended), ended);
      host.session.id = async () => `after-${action}`;
      host.session.messages = async () => [];
      // Clear the old running-turn and queued-reset state, not just the retained boot.
      let compactions = 0;
      host.command.run = async () => { compactions++; return {}; };
      await invoke("turn.complete", turnComplete());
      await settleHooks();
      assert.equal(compactions, 0, "the old queued reset cannot spill into the new session");
      const fresh = await context();
      assert.deepEqual(fresh.blocks.map((block) => block.name), ["notesoup:boot"]);
      assert.deepEqual((await invoke("prompt.submit", { text: "continue" }, {}, async (e) => e) as { context: string[] }).context, [CLAUDE_WARNING_PROMPT], "the new session can warn again");
      assert.match(fresh.blocks[0]!.text, new RegExp(`Current context window id: claude:after-${action}:0`));
      assert.doesNotMatch(fresh.blocks[0]!.text, /claude:hook-session:/);
      const requests: Array<{ identity?: { sessionId: string }; params?: Record<string, unknown> }> = [];
      const run = host.process.run;
      host.process.run = async (argv, init) => { requests.push(JSON.parse(init!.stdin!)); return run(argv, init); };
      const written = await invoke("tool.call", { tool: "mcp__notesoup__notes_write", tool_use_id: "new-session", address: "session.md", content: action }) as { result: string };
      assert.match(written.result, /^created session\.md\b/);
      assert.equal(requests[0]!.identity?.sessionId, `after-${action}`, "tools also use the new session notebook");
    });
  }
});

test("Claude lazy identity detects a switched session without session.start or session.end", async (t) => {
  const { host, context } = await retainedFixture(t);
  host.session.id = async () => "lazy-session";
  host.session.messages = async () => [];
  const fresh = await context();
  assert.deepEqual(fresh.blocks.map((block) => block.name), ["notesoup:boot"]);
  assert.match(fresh.blocks[0]!.text, /Current context window id: claude:lazy-session:0/);
});

test("Claude native compaction becomes a notes-only reset, a veto, or a pass-through", async (t) => {
  await t.test("manual and precompute are vetoed before upstream", async (t) => {
    for (const [trigger, pattern] of [["manual", /No compacting brains here/], ["precompute", /No precomputing brains here/]] as const) {
      const { invoke, context } = await retainedFixture(t);
      let upstreamCalls = 0;
      const result = await invoke("session.compact", { trigger, messages: [{ role: "user", text: "OLD" }] }, {},
        async () => { upstreamCalls++; return { messages: [{ role: "user", text: "SUMMARY" }] }; }) as { skip?: string; messages?: unknown };
      assert.equal(upstreamCalls, 0, `${trigger} never runs the summarizer`);
      assert.match(result.skip!, pattern);
      assert.equal(result.messages, undefined);
      assert.deepEqual((await context()).blocks, [], "the retained boot is untouched");
    }
  });
  await t.test("auto becomes the next window's notes boot", async (t) => {
    const { invoke } = await retainedFixture(t);
    let upstreamCalls = 0;
    const result = await invoke("session.compact", { trigger: "auto", messages: [{ role: "user", text: "OLD" }] }, {},
      async () => { upstreamCalls++; return { messages: [{ role: "user", text: "SUMMARY" }] }; }) as { messages: Array<{ role: string; text: string }> };
    assert.equal(upstreamCalls, 0, "an automatic compaction never runs the summarizer");
    assert.equal(result.messages.length, 2);
    assert.match(result.messages[0]!.text, /Current context window id: claude:hook-session:3/);
    assert.doesNotMatch(result.messages[0]!.text, /OLD/);
    assert.ok(FORCED_CONTINUATIONS.includes(result.messages[1]!.text));
    const upstream = { blocks: [{ name: "claude:user-context", text: "upstream" }] };
    const context = await invoke("prompt.context", {}, upstream) as { blocks: typeof upstream.blocks };
    assert.deepEqual(context.blocks, upstream.blocks, "the hijacked boot is retained, not injected again");
  });
  await t.test("a failed auto build falls back to native compaction", async (t) => {
    const { host, invoke } = await retainedFixture(t);
    const run = host.process.run;
    host.process.run = async (argv, init) => JSON.parse(init!.stdin!).op === "boot" ? { exitCode: 1, stdout: "" } : run(argv, init);
    const upstream = { messages: [{ role: "user", text: "SUMMARY" }], sentinel: "native" };
    let upstreamCalls = 0;
    const result = await invoke("session.compact", { trigger: "auto", messages: [{ role: "user", text: "OLD" }] }, upstream,
      async () => { upstreamCalls++; return upstream; });
    assert.equal(upstreamCalls, 1, "an over-long prompt still compacts natively");
    assert.equal(result, upstream);
  });
  await t.test("foreign plugin, veto, subagent and kept boot still pass through", async (t) => {
    for (const mode of ["foreign plugin", "veto", "subagent", "kept boot"]) {
      await t.test(mode, async (t) => {
        const { host, invoke, context } = await retainedFixture(t);
        const event = { trigger: mode === "subagent" ? "manual" : "plugin", messages: [{ role: "user", text: "OLD" }], ...(mode === "subagent" ? { agentId: "child" } : {}) };
        const upstream = mode === "veto" ? { skip: "user veto" } : {
          messages: mode === "kept boot" ? await host.session.messages() : [{ role: "user", text: "SUMMARY" }], sentinel: mode,
        };
        let upstreamCalls = 0;
        const result = await invoke("session.compact", event, upstream, async () => { upstreamCalls++; return upstream; });
        assert.equal(upstreamCalls, 1, "the engine's compaction is passed through");
        assert.equal(result, upstream);
        const after = await context();
        if (mode === "foreign plugin") {
          assert.deepEqual(after.blocks.map((block) => block.name), ["notesoup:boot"]);
          assert.match(after.blocks[0]!.text, /Current context window id: claude:hook-session:2/);
        } else {
          assert.deepEqual(after.blocks, [], "veto, subagent and kept boot leave the main boot alone");
        }
      });
    }
  });
});

test("Claude serves every registered notes tool to subagents without leaking event fields into params", async (t) => {
  const { invoke } = await retainedFixture(t);
  const call = (tool: string, params: Record<string, unknown>) => invoke("tool.call", {
    tool: `mcp__notesoup__${tool}`, tool_use_id: "child-call", agentId: "child", ...params,
  }) as Promise<{ result: string; isError?: boolean }>;
  assert.equal((await call("notes_write", { address: "child.md", content: "child body" })).isError, undefined);
  assert.match((await call("notes_read", { address: "child.md" })).result, /child body/);
  assert.equal((await call("notes_update", { address: "child.md", edits: [{ oldText: "child body", newText: "updated body" }] })).isError, undefined);
  assert.match((await call("notes_list", {})).result, /child\.md/);
  assert.match((await call("notes_list", { query: "updated body" })).result, /child\.md/);
  assert.equal((await call("notes_read", { address: "absent.md" })).isError, true, "refusals retain the error discriminator in subagents");
});

test("Claude identity uses the documented current model and cwd, with a safe model fallback", async (t) => {
  const { host, home, invoke } = await retainedFixture(t);
  let model = "Claude Opus 4.6";
  let cwd = home;
  host.session.model = async () => model;
  host.session.cwd = async () => cwd;
  const seen: Array<{ identity: { model: string; cwd: string }; params: unknown }> = [];
  const run = host.process.run;
  host.process.run = async (argv, init) => {
    const request = JSON.parse(init!.stdin!);
    if (request.op === "tool") seen.push(request);
    return run(argv, init);
  };
  const write = (address: string, content: string) => invoke("tool.call", { tool: "mcp__notesoup__notes_write", tool_use_id: "model-call", address, content }) as Promise<{ result: string }>;
  await write("@model/model.md", "opus");
  assert.equal(seen.at(-1)!.identity.model, "claude-opus-4-6");
  assert.ok(readFileSync(join(home, "models/claude-opus-4-6/model.md"), "utf8").includes("opus"));
  model = "Claude Sonnet 4.6";
  cwd = mkdtempSync(join(tmpdir(), "claude-cwd-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  await write("@model/model.md", "sonnet");
  assert.equal(seen.at(-1)!.identity.model, "claude-sonnet-4-6");
  assert.equal(seen.at(-1)!.identity.cwd, cwd, "a /cd or worktree move is not frozen at session.start");
  assert.ok(readFileSync(join(home, "models/claude-sonnet-4-6/model.md"), "utf8").includes("sonnet"));
  host.session.model = async () => { throw new Error("model unavailable"); };
  await write("@model/model.md", "fallback");
  assert.equal(seen.at(-1)!.identity.model, "claude");
});

test("Claude current-cwd project resolution shares Pi's remote notebook across checkout spellings", async (t) => {
  const { host, home, invoke } = await retainedFixture(t);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-project-notebook-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, "api");
  const second = join(root, "renamed");
  for (const [cwd, remote] of [[first, "git@HOST:team/backend.git"], [second, "https://host/team/backend.git"]]) {
    mkdirSync(join(cwd!, ".git"), { recursive: true });
    writeFileSync(join(cwd!, ".git/config"), `[remote "origin"]\nurl = ${remote}\n`);
  }
  let cwd = first;
  host.session.cwd = async () => cwd;
  const piIdentity = notesIdentityFromPi(context(manager(), undefined, undefined, true, first), home);
  assert.equal(piIdentity.projectKey, "api");
  await createNotesStore(piIdentity).write("@project/shared", "Pi body");
  const call = (tool: string, params: Record<string, unknown>) => invoke("tool.call", {
    tool: `mcp__notesoup__${tool}`, tool_use_id: "project-call", ...params,
  }) as Promise<{ result: string; isError?: boolean }>;
  assert.match((await call("notes_read", { address: "@project/shared" })).result, /Pi body/);
  cwd = second;
  const written = await call("notes_write", { address: "@project/shared", content: "Claude body" });
  assert.equal(written.isError, undefined);
  assert.equal((await createNotesStore(piIdentity).read("@project/shared"))?.body, "Claude body");
  assert.deepEqual(JSON.parse(readFileSync(join(home, "project/api/.project"), "utf8")), { id: "host/team/backend", path: second });
  assert.equal(resolveProjectNamespace(second, home).name, piIdentity.projectKey);
});

test("Claude session.end cannot be undone by an in-flight old reset", async (t) => {
  const { host, invoke, context } = await retainedFixture(t);
  let prepared!: () => void;
  const ready = new Promise<void>((resolve) => { prepared = resolve; });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  host.session.usage = async () => ({ context: { tokens: 170_000, window: 200_000 } });
  host.command.run = async ({ args }) => {
    await invoke("session.compact", { trigger: "manual", instructions: args });
    prepared();
    await hold;
    return {};
  };
  await invoke("tool.call", { tool: "mcp__notesoup__empty_brain", tool_use_id: "in-flight" });
  const finishing = invoke("turn.complete", turnComplete());
  await ready;
  await invoke("session.end", { reason: "clear", sessionId: "hook-session" });
  host.session.id = async () => "after-flight";
  host.session.messages = async () => [];
  host.session.usage = async () => ({ context: {} });
  release();
  await finishing;
  await settleHooks();
  const fresh = await context();
  assert.deepEqual(fresh.blocks.map((block) => block.name), ["notesoup:boot"]);
  assert.match(fresh.blocks[0]!.text, /Current context window id: claude:after-flight:0/);
});

test("Claude history keeps classic transcript_path across startup, confirms append heads, and refuses subagent leakage", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-history-hook-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host, registered } = fakeEngine(home);
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, event: Record<string, unknown> = {}, result: unknown = {}) => handlers.get(name)!(host, event, async () => result);
  const budgets = new Map<string, number | undefined>();
  const run = host.process.run;
  host.process.run = (argv, init) => {
    const request = JSON.parse(init!.stdin!);
    budgets.set(request.tool ?? request.op, init?.timeoutMs);
    return run(argv, init);
  };
  const transcriptPath = join(home, "transcript.jsonl");
  const root = { type: "user", uuid: "root", parentUuid: null, sessionId: "hook-session", message: { role: "user", content: "old request" } };
  const attachment = { type: "attachment", uuid: "startup", parentUuid: "root", sessionId: "hook-session", rendered: [{ content: [{ type: "text", text: "startup injection" }] }] };
  const sibling = { type: "assistant", uuid: "sibling", parentUuid: "root", sessionId: "hook-session", message: { role: "assistant", content: "another branch" } };
  writeFileSync(transcriptPath, [root, attachment, sibling].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const call = (tool: string, params = {}, agentId?: string) => invoke("tool.call", { tool: `mcp__notesoup__${tool}`, tool_use_id: "probe", ...params, ...(agentId ? { agentId } : {}) }) as Promise<{ result: string; isError?: boolean }>;
  await invoke("classic.SessionStart", { session_id: "hook-session", transcript_path: transcriptPath, source: "startup" });
  // Real order: classic -> startup attachment appends -> typed session.start.
  await invoke("session.append", { uuid: "startup" }, { uuid: "startup", message: {} });
  await invoke("session.start", { cwd: home, isInteractive: true });
  assert.ok(registered.some((tool) => tool.name === "history_list"));
  const listed = await call("history_list", { roles: ["user", "context"] });
  assert.equal(listed.isError, undefined, listed.result);
  assert.match(listed.result, /old request/);
  assert.match(listed.result, /startup injection/);
  assert.doesNotMatch(listed.result, /another branch/);
  const boot = await invoke("prompt.context", {}, { blocks: [] }) as { blocks: Array<{ text: string }> };
  assert.match(boot.blocks[0]!.text, /mcp__notesoup__history_\*/);
  const search = await call("history_search", { query: "startup injection" });
  assert.match(search.result, /startup injection/);
  const subagent = await call("history_search", {}, "worker");
  assert.equal(subagent.isError, true);
  assert.match(subagent.result, /unavailable for subagents/);
  // Subagent classic payloads/append results must not overwrite the main binding.
  await invoke("classic.SessionStart", { session_id: "hook-session", transcript_path: "/wrong/subagent.jsonl", source: "startup", agent_id: "worker" });
  await invoke("session.append", { uuid: "subagent", agentId: "worker" }, { uuid: "subagent" });
  assert.equal((await call("history_read", { seq: 1 })).isError, undefined);
  // A resumed head is not supplied by SessionStart or messages(); don't use the last file row.
  await invoke("classic.SessionStart", { session_id: "hook-session", transcript_path: transcriptPath, source: "resume" });
  const beforeAppend = await call("history_list");
  assert.equal(beforeAppend.isError, true);
  assert.match(beforeAppend.result, /no confirmed active head/);
  await invoke("session.append", { uuid: "sibling" }, { uuid: "sibling" });
  const switched = await call("history_list");
  assert.match(switched.result, /another branch/);
  assert.doesNotMatch(switched.result, /startup injection/);
  const subagentSessions = await call("history_sessions", {}, "worker");
  assert.equal(subagentSessions.isError, true);
  assert.match(subagentSessions.result, /unavailable for subagents/);
  const sessionsDir = await call("history_sessions", {});
  assert.equal(sessionsDir.isError, undefined, sessionsDir.result);
  await call("notes_list");
  assert.equal(budgets.get("history_sessions"), 120_000);
  assert.equal(budgets.get("history_list"), 120_000);
  assert.equal(budgets.get("history_read"), 120_000);
  assert.equal(budgets.get("history_search"), 120_000);
  assert.equal(budgets.get("notes_list"), 10_000);
  assert.equal(budgets.get("history_state"), 10_000);
});

test("Claude history without a documented path refuses honestly and keeps notes usable", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-no-history-path-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host } = fakeEngine(home);
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  await handlers.get("session.start")!(host, { cwd: home, isInteractive: true }, async () => ({}));
  const history = await handlers.get("tool.call")!(host, { tool: "mcp__notesoup__history_list", tool_use_id: "history" }, async () => ({})) as { result: string; isError?: boolean };
  assert.equal(history.isError, true);
  assert.match(history.result, /transcript_path is unavailable/);
  const notes = await handlers.get("tool.call")!(host, { tool: "mcp__notesoup__notes_list", tool_use_id: "notes" }, async () => ({})) as { result: string; isError?: boolean };
  assert.equal(notes.isError, undefined);
  const boot = await handlers.get("prompt.context")!(host, {}, async () => ({ blocks: [] })) as { blocks: Array<{ text: string }> };
  assert.match(boot.blocks[0]!.text, /History isn't available.*no main transcript_path/);
});

test("Claude Mod isolates command registration failures and disarms auto-reset when core tools fail to load", async (t) => {
  await t.test("command failure keeps all tools registered and logs/toasts loudly", async (t) => {
    const home = mkdtempSync(join(tmpdir(), "claude-cmd-fail-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const { host, registered, notifications } = fakeEngine(home);
    const toasts: string[] = [];
    host.ui!.toast = async (text) => { toasts.push(text); };
    host.command.register = async (spec) => {
      throw new Error(`"/${spec.name}" refused`);
    };
    const handlers = new Map<string, HookHandler>();
    (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
    await handlers.get("session.start")!(host, { cwd: home, isInteractive: true }, async () => ({}));
    assert.equal(registered.length, 10, "every notesoup tool registers even when every slash command fails");
    for (const cmd of ["/notesoup", "/empty", "/fresh-window"]) {
      assert.ok(notifications.some((line) => line.includes(cmd) && line.includes("failed")), `log mentions ${cmd}`);
      assert.ok(toasts.some((line) => line.includes(cmd)), `toast mentions ${cmd}`);
    }
  });

  await t.test("core tool failure notifies, keeps native compaction, and never lies in boot or wipes blind", async (t) => {
    const home = mkdtempSync(join(tmpdir(), "claude-tools-degraded-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const { host, notifications } = fakeEngine(home);
    const run = host.process.run;
    host.process.run = async (argv, init) => {
      if (init?.stdin && JSON.parse(init.stdin).op === "schemas") return { exitCode: 1, stdout: "" };
      return run(argv, init);
    };
    let compactions = 0;
    host.session.usage = async () => ({ context: { tokens: 190_000, window: 200_000 } });
    host.command.run = async () => { compactions++; return {}; };
    const handlers = new Map<string, HookHandler>();
    (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
    const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
    await invoke("session.start", { cwd: home, isInteractive: true });
    assert.ok(notifications.some((line) => line.includes("automatic brain reset disabled")));
    await invoke("turn.start");
    await invoke("turn.complete", turnComplete());
    await settleHooks();
    assert.equal(compactions, 0, "degraded startup never runs blind automatic reset");
    const nativeCompact = { messages: [{ role: "user", text: "native summary" }] };
    assert.deepEqual(
      await handlers.get("session.compact")!(host, { trigger: "auto" }, async () => nativeCompact),
      nativeCompact,
      "auto compaction falls back to Claude's native summary when tools are missing",
    );
    const boot = await handlers.get("prompt.context")!(host, {}, async () => ({ blocks: [] })) as { blocks: Array<{ text: string }> };
    assert.match(boot.blocks[0]!.text, /Notesoup tools failed to load/);
    assert.doesNotMatch(boot.blocks[0]!.text, /mcp__notesoup__notes_\*/);
    const emptyReply = await invoke("command.run", { command: "empty", args: "" }) as { text: string };
    assert.match(emptyReply.text, /Notesoup tools unavailable/);
    const statusReply = await invoke("command.run", { command: "notesoup", args: "" }) as { text: string };
    assert.match(statusReply.text, /degraded/);
  });
});

test("Claude Mod serves get_context_remaining, rich /notesoup status, and /empty args on idle and busy turns", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "claude-ux-parity-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { host } = fakeEngine(home);
  let tokens: number | undefined = 100_000;
  host.session.usage = async () => ({ context: { tokens, window: 200_000 } });
  const prompts: string[] = [];
  host.prompt.submit = async ({ text }) => { prompts.push(text); return { text }; };
  const handlers = new Map<string, HookHandler>();
  (await loadHookModule(t)).register((event, handler) => handlers.set(event, handler));
  const invoke = (name: string, e: Record<string, unknown> = {}) => handlers.get(name)!(host, e, async () => ({}));
  await invoke("classic.SessionStart", { session_id: "hook-session", transcript_path: join(home, "t.jsonl") });
  await invoke("session.start", { cwd: home, isInteractive: true });

  const rem = await invoke("tool.call", { tool: "mcp__notesoup__get_context_remaining", tool_use_id: "rem-1" }) as { result: string; isError?: boolean };
  assert.equal(rem.isError, undefined);
  assert.deepEqual(JSON.parse(rem.result), { remaining_tokens: CLAUDE_200K.reset - 100_000 });

  const subRem = await invoke("tool.call", { tool: "mcp__notesoup__get_context_remaining", tool_use_id: "rem-sub", agentId: "child" }) as { result: string; isError?: boolean };
  assert.equal(subRem.isError, true);

  const status = await invoke("command.run", { command: "notesoup", args: "" }) as { text: string };
  assert.match(status.text, /notesoup v/);
  assert.match(status.text, /cap off/);
  assert.match(status.text, /58,808 tokens left/);
  assert.match(status.text, /tools 10\/10/);
  assert.match(status.text, /history ready/);

  tokens = undefined;
  const unknownRem = await invoke("tool.call", { tool: "mcp__notesoup__get_context_remaining", tool_use_id: "rem-2" }) as { result: string };
  assert.deepEqual(JSON.parse(unknownRem.result), { remaining_tokens: null });

  // Idle /empty <args> includes close-out context verbatim.
  assert.deepEqual(await invoke("command.run", { command: "empty", args: "keep Prefer untouched" }), { text: "🥣 Dumping Brain" });
  await settleHooks();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0], claudeCommandWarningContent("/empty keep Prefer untouched"));

  // Busy /empty <args> injects close-out context into the running turn's next tool result once.
  await invoke("turn.start", { turnId: "t-busy" });
  await invoke("turn.complete", turnComplete({ turnId: "t-busy", reason: "aborted" }));
  await invoke("turn.start", { turnId: "t-busy-2" });
  assert.deepEqual(await invoke("command.run", { command: "empty", args: "save frog findings" }), { text: "🥣 Dumping Brain" });
  const firstTool = await invoke("tool.call", { tool: "Read" }) as { context?: string[] };
  assert.deepEqual(firstTool.context, [claudeCommandWarningContent("/empty save frog findings")]);
  const secondTool = await invoke("tool.call", { tool: "Bash" }) as { context?: string[] };
  assert.equal(secondTool.context, undefined, "busy close-out notice is delivered once");
  await invoke("turn.complete", turnComplete({ turnId: "t-busy-2", reason: "aborted" }));

  // Busy /empty <args> when the turn finishes final text with NO further tool calls: runs one close-out turn so notes/args are never dropped.
  tokens = 50_000;
  let compactions = 0;
  host.command.run = async ({ args }) => {
    compactions++;
    await nativeCompaction(host, handlers, args);
    return {};
  };
  host.prompt.submit = async ({ text }) => {
    prompts.push(text);
    await invoke("turn.start", { turnId: "t-closeout-fallback" });
    await invoke("turn.complete", turnComplete({ turnId: "t-closeout-fallback" }));
    return { text };
  };
  await invoke("turn.start", { turnId: "t-text-only" });
  assert.deepEqual(await invoke("command.run", { command: "empty", args: "remember to fix A" }), { text: "🥣 Dumping Brain" });
  await invoke("turn.complete", turnComplete({ turnId: "t-text-only" }));
  await settleHooks();
  assert.equal(prompts.length, 2, "busy /empty without any tool call falls back to one close-out turn instead of dropping args");
  assert.equal(prompts[1], claudeCommandWarningContent("/empty remember to fix A"));
  assert.equal(compactions, 1, "close-out turn then commits one reset and stops");
});

test("Claude post-answer hard clear stays quiet while mid-turn cutoff resumes unfinished work", async (t) => {
  const { host, invoke, handlers } = await retainedFixture(t);
  let tokens: number | undefined = CLAUDE_200K.reset;
  host.session.usage = async () => ({ context: { tokens, window: 200_000 } });
  const prompts: string[] = [];
  const continuations: string[] = [];
  host.prompt.submit = async ({ text }) => { prompts.push(text); return { text }; };
  host.command.run = async ({ args }) => {
    const result = await nativeCompaction(host, handlers, args);
    continuations.push(result.messages![1]!.text);
    tokens = undefined;
    return {};
  };

  // Post-answer hard clear (turn.complete with no turn.step cutoff): clears quietly without waking the model.
  await invoke("turn.start", { turnId: "post-answer" });
  await invoke("turn.complete", turnComplete({ turnId: "post-answer" }));
  await settleHooks();
  assert.equal(continuations.length, 1);
  assert.ok(BETWEEN_TURNS_CONTINUATIONS.includes(continuations[0]!), "post-answer clear uses honest between-turns prose");
  assert.equal(prompts.length, 0, "post-answer clear never submits a ghost continuation turn");

  // Mid-turn cutoff (turn.step): stops the batch and resumes once with forced mid-flight prose.
  tokens = CLAUDE_200K.reset;
  await invoke("turn.start", { turnId: "mid-turn" });
  type Step = ($: HookEngine, e: Record<string, unknown>, next: (e: unknown) => AsyncGenerator<Record<string, unknown>, unknown>) => AsyncGenerator<Record<string, unknown>, unknown>;
  const step = handlers.get("turn.step")! as unknown as Step;
  const chunks = [];
  for await (const chunk of step(host, { turnId: "mid-turn", index: 1 }, async function* () { yield { kind: "text", text: "nope" }; return {}; })) chunks.push(chunk);
  assert.deepEqual(chunks, [{ kind: "stop", stopReason: "end_turn", usage: null }]);
  await invoke("turn.complete", turnComplete({ turnId: "mid-turn" }));
  await settleHooks();
  assert.equal(continuations.length, 2);
  assert.ok(FORCED_CONTINUATIONS.includes(continuations[1]!), "mid-turn cutoff keeps urgent forced prose");
  assert.equal(prompts.length, 1, "mid-turn cutoff continues once to finish the interrupted turn");
});
