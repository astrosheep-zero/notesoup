import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const plugin = join(process.cwd(), "plugins/claude");
const CLAUDE_VALIDATE_TIMEOUT_MS = 60_000;

/** Only an absent executable may skip the real loader gate; other failures fail the suite. */
function validate(t: test.TestContext, dir: string) {
  const result = spawnSync("claude", ["plugin", "validate", dir, "--strict", "--json"], {
    encoding: "utf8",
    timeout: CLAUDE_VALIDATE_TIMEOUT_MS,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    t.skip("Claude mod validation skipped: claude is not installed (not found on PATH)");
    return undefined;
  }
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  const report = JSON.parse(result.stdout) as {
    success: boolean;
    contents: Array<{ errors: Array<{ path: string; code: string | null }> }>;
  };
  return { ...result, report };
}

test("Claude mod passes the installed engine's strict loader validation", (t) => {
  const result = validate(t, plugin);
  if (!result) return;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.report.success, true, result.stdout);
  t.diagnostic("claude plugin validate plugins/claude --strict: passed");
});

test("Claude mod typechecks against the vendored engine contract without Node globals", () => {
  const result = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "plugins/claude/tsconfig.json"], {
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// Test each original ScanRefusal independently against the real scanner. A regression must
// fail the gate rather than silently transpile in our fake engine's lifecycle tests.
for (const mutation of [
  {
    name: "variable environment names",
    from: 'return await $.env.get("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE")',
    to: 'const name = "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"; return await $.env.get(name)',
  },
  {
    name: "bound session usage ops",
    from: "const context = (await $.session.usage()).context",
    to: "const read = $.session.usage; const context = (await read()).context",
  },
  {
    name: "bound settings nouns",
    from: "return await $.settings.read()",
    to: "const settings = $.settings; return await settings.read()",
  },
]) {
  test(`Claude loader gate rejects ${mutation.name}`, (t) => {
    const fixture = mkdtempSync(join(tmpdir(), "claude-scanner-gate-"));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const dir = join(fixture, "notesoup");
    cpSync(plugin, dir, { recursive: true });
    const source = join(dir, "hooks/register.ts");
    const text = readFileSync(source, "utf8");
    assert.equal(text.split(mutation.from).length, 2, "one scanner-safe call site is mutated");
    writeFileSync(source, text.replace(mutation.from, mutation.to));
    const result = validate(t, dir);
    if (!result) return;
    assert.notEqual(result.status, 0, "the strict gate must fail a loader refusal");
    assert.equal(result.report.success, false);
    // This build emits a null error code for ScanRefusal, so use the module error path.
    assert.ok(result.report.contents.some((entry) => entry.errors.some((error) => error.path === "modules../register.ts")), result.stdout);
  });
}

test("Claude mod loads cleanly in the installed engine and registers every tool and command", async (t) => {
  const probe = spawnSync("claude", ["--version"], { encoding: "utf8", timeout: 10_000 });
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    t.skip("Claude runtime load check skipped: claude is not installed (not found on PATH)");
    return;
  }
  assert.ifError(probe.error);
  const fixture = mkdtempSync(join(tmpdir(), "claude-runtime-load-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const debugFile = join(fixture, "claude-debug.log");
  const child = spawn(
    "claude",
    ["-p", "ok", "--plugin-dir", plugin, "--setting-sources", "", "--no-session-persistence", "--debug-file", debugFile],
    {
      cwd: fixture,
      stdio: ["ignore", "ignore", "ignore"],
      env: {
        ...process.env,
        ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
        ANTHROPIC_AUTH_TOKEN: "notesoup-load-smoke",
        API_TIMEOUT_MS: "2000",
        NOTESOUP_HOME: join(fixture, "notes"),
      },
    },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const deadline = Date.now() + 20_000;
  let log = "";
  while (Date.now() < deadline) {
    if (existsSync(debugFile)) {
      log = readFileSync(debugFile, "utf8");
      if (log.includes("session.start settled") && log.includes("notesoup")) break;
      if (log.includes("notesoup: session.start hook skipped")) break;
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(undefined); }, 2000);
      child.once("exit", () => { clearTimeout(timer); resolve(undefined); });
    });
  }
  if (existsSync(debugFile)) log = readFileSync(debugFile, "utf8");
  assert.equal(log.includes("hook failed: notesoup"), false, `notesoup hook failed during session.start:\n${log}`);
  assert.equal(log.includes("notesoup: session.start hook skipped"), false, `notesoup session.start skipped:\n${log}`);
  for (const tool of [
    "mcp__notesoup__empty_brain",
    "mcp__notesoup__get_context_remaining",
    "mcp__notesoup__notes_write",
    "mcp__notesoup__notes_update",
    "mcp__notesoup__notes_read",
    "mcp__notesoup__notes_list",
    "mcp__notesoup__history_sessions",
    "mcp__notesoup__history_list",
    "mcp__notesoup__history_search",
    "mcp__notesoup__history_read",
  ]) {
    assert.ok(log.includes(`$.tool.register (notesoup): ${tool}`), `missing tool registration ${tool}`);
  }
  for (const command of ["/notesoup", "/empty", "/fresh-window"]) {
    assert.ok(log.includes(`$.command.register (notesoup): ${command} listed`), `missing command registration ${command}`);
  }
});
