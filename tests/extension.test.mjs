/**
 * Extension contract tests.
 *
 * The extension is loaded through Node's TypeScript type-stripping, so these run
 * without the Pi TUI. They pin the parts that are easy to break silently:
 * the default surface, the used-percent semantics, the brand colours, and the
 * fact that nothing touches the LLM context.
 */

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { mergeLastGood } from "../src/sticky.js";

const TS_STRIP_SUPPORTED = Boolean(process.features?.typescript);
const TS_SKIP = TS_STRIP_SUPPORTED ? false : "native TypeScript type-stripping requires Node >= 22.6";

const EXTENSION = new URL("../extensions/quota-panel.ts", import.meta.url).href;
const RAIL_PATCH_MODULE = fileURLToPath(new URL("../src/gentle-pi/rail-patch.js", import.meta.url));
const FS_UTILS_MODULE = fileURLToPath(new URL("../src/fs-utils.js", import.meta.url));
const ISOLATED_HOME = mkdtempSync(join(tmpdir(), "pi-quota-extension-home-"));
process.env.HOME = ISOLATED_HOME;
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "pi-quota-extension-cache-"));
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "pi-quota-extension-state-"));
delete process.env.PI_QUOTA_OMARCHY_DIR;
// These tests must never edit the real gentle-pi package, so the default lookup is
// pointed at an empty directory. The rail tests opt back in with their own fixture.
process.env.PI_QUOTA_GENTLE_PI_DIR = mkdtempSync(join(tmpdir(), "pi-quota-extension-no-gentle-pi-"));

/** Strips SGR sequences so assertions can talk about visible text. */
const plain = (text) => String(text).replace(/\u001b\[[0-9;]*m/g, "");

function renderWidget(widget, theme = { fg: (_key, text) => text, bold: (text) => text }, width = 100, tui = { terminal: {} }) {
  if (Array.isArray(widget)) return widget;
  return widget(tui, theme).render(width);
}

const SIDEBAR_STATE = Symbol.for("gentle-pi.experimental-sidebar.state");
const STOCK_RAIL = 'const sections = ["footer", "agents", "todo"].map((key) => key);\n';

const PATCHED_RAIL = 'const sections = ["footer", "agents", "todo", "quota"].map((key) => key);\n';

/** A throwaway gentle-pi package so the rail tests never touch the real install. */
function makeGentlePiFixture(patched = false) {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-gentle-pi-"));
  mkdirSync(join(dir, "lib"), { recursive: true });
  writeFileSync(join(dir, "lib", "shell-sidebar-layout.ts"), patched ? PATCHED_RAIL : STOCK_RAIL, "utf-8");
  return dir;
}

/**
 * A throwaway CLI tree holding the rail patcher where the extension looks for it,
 * so `PI_QUOTA_BIN` can point the extension at it instead of the real install.
 */
function makeCliTree() {
  const root = mkdtempSync(join(tmpdir(), "pi-quota-cli-tree-"));
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "src", "gentle-pi"), { recursive: true });
  writeFileSync(join(root, "bin", "piquota.js"), "#!/usr/bin/env node\n", "utf-8");
  copyFileSync(FS_UTILS_MODULE, join(root, "src", "fs-utils.js"));
  copyFileSync(RAIL_PATCH_MODULE, join(root, "src", "gentle-pi", "rail-patch.js"));
  return join(root, "bin", "piquota.js");
}

/**
 * Run a body with `PI_QUOTA_BIN` and `PI_QUOTA_GENTLE_PI_DIR` pointed at fixtures,
 * restoring both afterwards so the other tests keep their hermetic defaults.
 */
async function withRailFixtures(body, { patched = false } = {}) {
  const gentlePiDir = makeGentlePiFixture(patched);
  const previousBin = process.env.PI_QUOTA_BIN;
  const previousDir = process.env.PI_QUOTA_GENTLE_PI_DIR;
  process.env.PI_QUOTA_BIN = makeCliTree();
  process.env.PI_QUOTA_GENTLE_PI_DIR = gentlePiDir;
  try {
    await body({ gentlePiDir, layoutPath: join(gentlePiDir, "lib", "shell-sidebar-layout.ts") });
  } finally {
    if (previousBin === undefined) delete process.env.PI_QUOTA_BIN;
    else process.env.PI_QUOTA_BIN = previousBin;
    if (previousDir === undefined) delete process.env.PI_QUOTA_GENTLE_PI_DIR;
    else process.env.PI_QUOTA_GENTLE_PI_DIR = previousDir;
  }
}

const REPORT = {
  providers: [
    {
      family: "claude",
      label: "Claude (Pi)",
      primaryWindowId: "5h",
      account: "fixture@example.com",
      plan: null,
      windows: [
        { id: "5h", label: "5h window", usedPercent: 4, remainingPercent: 96, resetsAt: null, resetsInSec: 3600, note: null },
        { id: "weekly", label: "Weekly window", usedPercent: 11, remainingPercent: 89, resetsAt: null, resetsInSec: 500000, note: null },
      ],
      error: null,
      ok: true,
      updatedAt: "2030-01-01T00:00:00.000Z",
      expiresInMin: 600,
    },
    {
      family: "codex",
      label: "Codex (Pi)",
      primaryWindowId: "5h",
      account: "fixture@example.com",
      plan: "plus",
      windows: [
        { id: "5h", label: "5h window", usedPercent: 19, remainingPercent: 81, resetsAt: null, resetsInSec: 7200, note: null },
      ],
      error: null,
      ok: true,
      updatedAt: "2030-01-01T00:00:00.000Z",
      expiresInMin: 600,
    },
    {
      family: "antigravity",
      label: "Antigravity (Pi)",
      primaryWindowId: "gemini-5h",
      account: "fixture@example.com",
      plan: null,
      windows: [
        { id: "gemini-5h", label: "Gemini · 5h", usedPercent: 62, remainingPercent: 38, resetsAt: null, resetsInSec: 300, note: null },
        { id: "gemini-weekly", label: "Gemini · weekly", usedPercent: 3, remainingPercent: 97, resetsAt: null, resetsInSec: 900000, note: null },
        { id: "claude-gpt-5h", label: "Claude/GPT · 5h", usedPercent: 18, remainingPercent: 82, resetsAt: null, resetsInSec: 1800, note: null },
      ],
      error: null,
      ok: true,
      updatedAt: "2030-01-01T00:00:00.000Z",
      expiresInMin: 600,
    },
    {
      family: "opencode-go",
      label: "OpenCode Go (Pi)",
      primaryWindowId: null,
      account: "workspace wrk_x",
      plan: "Go subscription",
      windows: [],
      error: "no auth cookie",
      ok: false,
      updatedAt: "2030-01-01T00:00:00.000Z",
      expiresInMin: null,
    },
  ],
  generatedAt: "2030-01-01T00:00:00.000Z",
  sources: ["/tmp/auth.json"],
  warnings: [],
};

/**
 * Minimal fake of the ExtensionAPI subset the extension uses.
 *
 * @param {{ report?: unknown, fail?: boolean }} [options]
 */
function withFamilies(report) {
  return {
    ...report,
    byFamily:
      report.byFamily ??
      Object.fromEntries(report.providers.map((provider) => [provider.family, report.providers.filter((other) => other.family === provider.family)])),
  };
}

function makeHarness(options = {}) {
  const commands = [];
  const handlers = new Map();
  const statuses = [];
  const widgets = [];
  const notifications = [];
  const forbidden = [];
  const execCalls = [];

  const pi = {
    on: (name, handler) => handlers.set(name, handler),
    exec: async (runner, args, execOptions) => {
      execCalls.push({ runner, args, options: execOptions });
      if (typeof options.execImpl === "function") {
        return options.execImpl(runner, args, execOptions);
      }
      if (options.fail) throw new Error("piquota exploded");
      return { stdout: JSON.stringify(withFamilies(options.report ?? REPORT)), stderr: "", code: 0 };
    },
    registerCommand: (name, definition) => commands.push({ name, definition }),
    registerTool: () => forbidden.push("registerTool"),
    registerFlag: () => forbidden.push("registerFlag"),
    sendMessage: () => forbidden.push("sendMessage"),
    appendEntry: () => forbidden.push("appendEntry"),
    registerEntryRenderer: () => forbidden.push("registerEntryRenderer"),
  };

  const ctx = {
    hasUI: true,
    ui: {
      theme: options.theme ?? { fg: (_key, text) => text, bold: (text) => text },
      setStatus: (_key, value) => statuses.push(value),
      setWidget: (_key, value) => widgets.push(value),
      notify: (message) => notifications.push(message),
    },
  };

  return { pi, ctx, commands, handlers, statuses, widgets, notifications, forbidden, execCalls };
}

async function startSession(harness) {
  await harness.handlers.get("session_start")({}, harness.ctx);
  await new Promise((resolve) => setTimeout(resolve, 50));
}

test("extension tests guard native .ts imports behind the Node TypeScript capability probe", () => {
  assert.equal(TS_STRIP_SUPPORTED, Boolean(process.features?.typescript));
  assert.equal(TS_SKIP === false, TS_STRIP_SUPPORTED);
  if (!TS_STRIP_SUPPORTED) {
    assert.match(String(TS_SKIP), /Node >= 22\.6/);
  }
});

test("the extension loads and registers /quota and /usage", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  assert.equal(typeof module.default, "function");

  const harness = makeHarness();
  module.default(harness.pi);

  assert.deepEqual(harness.commands.map((command) => command.name), ["quota", "usage"]);
  for (const command of harness.commands) {
    assert.equal(typeof command.definition.handler, "function");
    assert.equal(typeof command.definition.description, "string");
  }
  assert.equal(harness.forbidden.length, 0, "extension must not register context-affecting APIs");
});

test("the boxed widget is the default surface and the footer is left alone", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness();
  module.default(harness.pi);
  await startSession(harness);

  const widget = renderWidget(harness.widgets.at(-1));
  assert.ok(Array.isArray(widget), "the quota surface must be a Pi widget: gentle-pi truncates the footer from the end");
  assert.equal(widget.length, 7, "the default surface is the five-row box with borders");
  assert.equal(harness.statuses.at(-1), undefined, "the footer must stay untouched by default");
});

test("the widget collapses to a single line when sidebar symbols are present and inactive", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness();
  module.default(harness.pi);
  await startSession(harness);

  const tui = {
    terminal: {
      [Symbol.for("gentle-pi.experimental-sidebar.state")]: { active: false, ownsHost: () => true, parts: new Map() },
      [Symbol.for("gentle-pi.experimental-sidebar.cache")]: { revision: 0 },
    },
  };
  const lines = renderWidget(harness.widgets.at(-1), harness.ctx.ui.theme, 100, tui);
  assert.equal(lines.length, 1, "inactive gentle-pi sidebar collapses to a single compact line");
  assert.match(plain(lines[0]), /Claude:○\s+4%/);
});

test("a patched active rail registers quota natively and suppresses the above-editor widget", { skip: TS_SKIP }, async () => {
  await withRailFixtures(async ({ layoutPath }) => {
    const originalLayout = readFileSync(layoutPath, "utf-8");
    const module = await import(EXTENSION);
    const harness = makeHarness();
    module.default(harness.pi);
    await startSession(harness);

    assert.equal(readFileSync(layoutPath, "utf-8"), originalLayout, "startup must leave the installed layout unchanged");

    const state = { active: true, ownsHost: () => true, parts: new Map() };
    const lines = renderWidget(harness.widgets.at(-1), harness.ctx.ui.theme, 100, { terminal: { [SIDEBAR_STATE]: state } });
    assert.deepEqual(lines, [], "the rail is painting the card, so the box must not duplicate it");
    assert.ok(state.parts.get("quota"), "the rail part must be registered under the patched key");
  }, { patched: true });
});

test("todo rail mounting suppresses the above-editor widget without ownsHost", { skip: TS_SKIP }, async () => {
  await withRailFixtures(async () => {
    const module = await import(EXTENSION);
    const harness = makeHarness();
    module.default(harness.pi);
    await startSession(harness);

    const widget = harness.widgets.at(-1);
    const state = { active: false, parts: new Map([["todo", {}]]) };
    const tui = { terminal: { [SIDEBAR_STATE]: state } };
    const mountedWidget = widget(tui, harness.ctx.ui.theme);

    tui.terminal[SIDEBAR_STATE] = { active: true, ownsHost: () => false, parts: new Map([["todo", {}]]) };
    assert.deepEqual(mountedWidget.render(100), [], "a live active rail suppresses the duplicate even when ownsHost() is false");

    for (const activeState of [
      { active: true, parts: new Map([["todo", {}]]) },
      { active: false, parts: new Map([["todo", {}]]) },
    ]) {
      const activeTui = { terminal: { [SIDEBAR_STATE]: activeState } };
      const activeWidget = widget(activeTui, harness.ctx.ui.theme);
      if (!activeState.active) {
        activeTui.mode = "fullscreen";
        activeTui.terminal.columns = 140;
      }
      assert.deepEqual(activeWidget.render(100), [], "active state or a wide fullscreen rail suppresses the box");
    }
  });
});

test("an inactive rail collapses to the compact line by default and allows opting into the box", { skip: TS_SKIP }, async () => {
  await withRailFixtures(async () => {
    const module = await import(EXTENSION);
    const harness = makeHarness();
    module.default(harness.pi);
    await startSession(harness);

    const state = { active: false, ownsHost: () => true, parts: new Map() };
    const tui = { terminal: { [SIDEBAR_STATE]: state } };
    const defaultLines = renderWidget(harness.widgets.at(-1), harness.ctx.ui.theme, 100, tui);
    assert.equal(defaultLines.length, 1, "the compact line is used when the rail is inactive");
    assert.match(plain(defaultLines[0]), /Claude:○\s+4%/);

    const quota = harness.commands.find((command) => command.name === "quota");
    await quota.definition.handler("box", harness.ctx);
    const lines = renderWidget(harness.widgets.at(-1), harness.ctx.ui.theme, 100, tui);
    assert.equal(lines.length, 7, "explicit /quota box opts into the 5-row box surface");
    assert.match(plain(lines.join("\n")), /Claude:\s+○\s+4%/);

    const boxBottleneck = module.renderBox(
      {
        generatedAt: "2030-01-01T00:00:00.000Z",
        providers: [
          {
            family: "codex",
            label: "Codex (Pi)",
            account: "fixture@example.com",
            plan: "plus",
            ok: true,
            error: null,
            windows: [
              { id: "5h", label: "5h window", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600 },
              { id: "weekly", label: "Weekly window", usedPercent: 82, remainingPercent: 18, resetsAt: null, resetsInSec: 2 * 86400 + 3600 },
            ],
          },
        ],
      },
      harness.ctx.ui.theme,
      80,
    );
    assert.match(plain(boxBottleneck.join("\n")), /Codex:\s+●\s+82%\s+7d\s+R:2d 1h/, "renderBox promotes 7d window with 7d tag when weekly usage >= 60%");

    assert.equal(module.resolveActiveFamily({ provider: "antigravity", id: "gemini-3.8-flash" }), "antigravity");
    assert.equal(module.resolveActiveFamily({ provider: "openai-codex", id: "gpt-5" }), "codex");
    const activeLine = plain(
      module.renderLine(
        {
          generatedAt: "2030-01-01T00:00:00.000Z",
          providers: [
            {
              family: "claude",
              label: "Claude (Pi)",
              account: "a",
              plan: "pro",
              ok: true,
              error: null,
              windows: [{ id: "5h", label: "5h", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600 }],
            },
            {
              family: "codex",
              label: "Codex (Pi)",
              account: "b",
              plan: "plus",
              ok: true,
              error: null,
              windows: [{ id: "5h", label: "5h", usedPercent: 55, remainingPercent: 45, resetsAt: null, resetsInSec: 4 * 3600 }],
            },
          ],
        },
        harness.ctx.ui.theme,
        "codex",
      ),
    );
    assert.match(activeLine, /^▸Codex:◕ 55%↑\s+Claude:○ 10%$/, "renderLine promotes active model family to the front with ▸ and ↑ pace arrow");
  }, { patched: true });
});

test("an unpatched active rail uses the runtime hook without changing gentle-pi files", { skip: TS_SKIP }, async () => {
  await withRailFixtures(async ({ layoutPath }) => {
    const originalLayout = readFileSync(layoutPath, "utf-8");
    const module = await import(EXTENSION);
    const harness = makeHarness();
    module.default(harness.pi);
    await startSession(harness);

    const originalFooter = {
      digest: () => "footer",
      render: (width) => [`▾ INTEGRATIONS  1`, `  piquota ${width}`],
      cardGroups: () => ({ groups: [{ start: 0, end: 2 }], loose: [] }),
    };
    const cache = { revision: 0 };
    const state = { active: true, ownsHost: () => true, parts: new Map([["footer", originalFooter]]) };
    const tui = {
      terminal: {
        [SIDEBAR_STATE]: state,
        [Symbol.for("gentle-pi.experimental-sidebar.cache")]: cache,
      },
    };
    const widget = harness.widgets.at(-1)(tui, harness.ctx.ui.theme);

    assert.deepEqual(widget.render(100), [], "the active rail owns the quota surface");
    assert.equal(readFileSync(layoutPath, "utf-8"), originalLayout, "an unpatched layout stays byte-for-byte pristine");
    assert.equal(existsSync(`${layoutPath}.pi-quota-backup`), false, "startup creates no patch backup");
    assert.equal(originalLayout, STOCK_RAIL);
    assert.equal(harness.notifications.length, 0, "runtime fallback needs no restart warning");
    const chainedFooter = state.parts.get("footer");
    assert.notEqual(chainedFooter, originalFooter);
    assert.ok(state.parts.has("quota"), "the runtime quota part remains registered");
    const railLines = chainedFooter.render(40);
    assert.equal(railLines[0], "▾ INTEGRATIONS  1");
    assert.match(plain(railLines.join("\n")), /Quota/);
    assert.match(plain(railLines.join("\n")), /Claude:/);
    const groups = chainedFooter.cardGroups(40);
    assert.deepEqual(groups.groups, [{ start: 0, end: 2 }], "original footer card groups stay intact");
    assert.equal(groups.loose.length, 7, "carded rail surface receives all 7 quota box rows via loose indices");
    assert.match(plain(railLines[groups.loose[0]]), /╭─ Quota/);

    // Simulate gentle-shell re-mounting the footer after setWidget ran.
    const replacementFooter = {
      digest: () => "footer-2",
      render: (width) => [`footer-2 ${width}`],
      cardGroups: () => ({ groups: [{ start: 0, end: 1 }], loose: [] }),
    };
    state.parts.set("footer", replacementFooter);
    const prevRevision = cache.revision;
    widget.render(100);
    assert.notEqual(state.parts.get("footer"), replacementFooter, "render() re-chains a replaced footer");
    assert.ok(cache.revision > prevRevision, "re-chaining invalidates the sidebar cache");

    widget.dispose();
    assert.equal(state.parts.get("footer"), replacementFooter, "disposal restores the latest original footer component");
    assert.equal(state.parts.has("quota"), false, "disposal removes the quota rail part");
  });
});

test("a gentle-pi update that removes the rail slot stays untouched and needs no restart warning", { skip: TS_SKIP }, async () => {
  await withRailFixtures(async ({ layoutPath }) => {
    const module = await import(EXTENSION);
    const first = makeHarness();
    module.default(first.pi);
    await startSession(first);
    assert.equal(readFileSync(layoutPath, "utf-8"), PATCHED_RAIL, "startup leaves the native rail layout unchanged");

    writeFileSync(layoutPath, STOCK_RAIL, "utf-8");

    const second = makeHarness();
    module.default(second.pi);
    await startSession(second);
    assert.equal(readFileSync(layoutPath, "utf-8"), STOCK_RAIL, "a package update remains unmodified");
    assert.equal(second.notifications.length, 0, "the runtime fallback does not ask for a restart");
  }, { patched: true });
});

test("the line shows used percent, not remaining", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness();
  module.default(harness.pi);
  await startSession(harness);

  const visible = plain(renderWidget(harness.widgets.at(-1)).join("\n"));
  // Claude 5h is 96% left => 4% used; Antigravity's shortest window is 62% used.
  assert.match(visible, /Claude:\s+○\s+4%/);
  assert.match(visible, /Codex:\s+○\s+19%/);
  assert.match(visible, /Agy:\s+◕\s+62%/);
  assert.match(visible, /Agy C\/G:\s+○\s+18%/);
  assert.match(visible, /OP-Go:\s+\?\s+unavailable/);
  assert.equal(/left/.test(visible), false, "must not report remaining");
});

test("each provider name is painted with its own brand colour", { skip: TS_SKIP }, async () => {
  const prevTerm = process.env.TERM;
  const prevNoColor = process.env.NO_COLOR;
  process.env.TERM = "xterm-256color";
  delete process.env.NO_COLOR;
  try {
    const module = await import(EXTENSION);
    const harness = makeHarness();
    module.default(harness.pi);
    await startSession(harness);

    const raw = String(renderWidget(harness.widgets.at(-1)).join("\n"));
    assert.match(raw, /\u001b\[38;2;217;119;87m/, "Claude clay");
    assert.match(raw, /\u001b\[38;2;16;163;127m/, "Codex teal");
    assert.match(raw, /\u001b\[38;2;66;133;244m/, "Google blue");
  } finally {
    process.env.TERM = prevTerm;
    if (prevNoColor !== undefined) process.env.NO_COLOR = prevNoColor;
    else delete process.env.NO_COLOR;
  }
});

test("the semaphore changes colour and shape with the used band", { skip: TS_SKIP }, async () => {
  const prevTerm = process.env.TERM;
  const prevNoColor = process.env.NO_COLOR;
  process.env.TERM = "xterm-256color";
  delete process.env.NO_COLOR;
  try {
    const module = await import(EXTENSION);
    const harness = makeHarness();
    module.default(harness.pi);
    await startSession(harness);
    const raw = String(renderWidget(harness.widgets.at(-1)).join("\n"));

    assert.ok(raw.includes("#3FB950") === false);
    assert.match(raw, /\u001b\[38;2;63;185;80m○/, "green empty circle for low usage");
    assert.match(raw, /\u001b\[38;2;210;153;34m◕/, "amber half circle for mid usage");
  } finally {
    process.env.TERM = prevTerm;
    if (prevNoColor !== undefined) process.env.NO_COLOR = prevNoColor;
    else delete process.env.NO_COLOR;
  }
});

test("NO_COLOR is honoured so a mono terminal stays readable", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness();
  module.default(harness.pi);
  const previous = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
  try {
    await startSession(harness);
    const raw = String(renderWidget(harness.widgets.at(-1)).join("\n"));
    assert.equal(/\u001b\[38;2;/.test(raw), false, "no truecolor when NO_COLOR is set");
    assert.match(raw, /Claude:\s+○\s+4%/);
  } finally {
    if (previous === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previous;
  }
});

test("the bare command reveals the full panel and summarises used percent", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness();
  module.default(harness.pi);
  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("", harness.ctx);

  const widget = harness.widgets.at(-1);
  assert.ok(widget.length > 1, "the panel lists every window");
  const text = plain(widget.join("\n"));
  assert.match(text, /5h window/);
  assert.match(text, /Weekly window/);
  assert.match(text, /Gemini · weekly/);
  assert.match(text, /used %/);

  assert.ok(harness.notifications.some((message) => message.includes("Claude: 4% used")));
  assert.ok(harness.notifications.some((message) => message.includes("OP-Go: unavailable")));
});

test("subcommands toggle the line, the panel, the footer and hide everything", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness();
  module.default(harness.pi);
  const quota = harness.commands.find((command) => command.name === "quota");

  await quota.definition.handler("panel", harness.ctx);
  assert.ok(harness.widgets.at(-1).length > 1);

  await quota.definition.handler("line", harness.ctx);
  assert.equal(renderWidget(harness.widgets.at(-1)).length, 1);

  await quota.definition.handler("box", harness.ctx);
  assert.equal(renderWidget(harness.widgets.at(-1)).length, 7);

  await quota.definition.handler("status", harness.ctx);
  assert.match(plain(harness.statuses.at(-1)), /Claude:○ 4%/);

  await quota.definition.handler("nostatus", harness.ctx);
  assert.equal(harness.statuses.at(-1), undefined);

  await quota.definition.handler("hide", harness.ctx);
  assert.equal(harness.widgets.at(-1), undefined);
});

test("a failing CLI reports an error instead of throwing and repaints out of loading state", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness({ fail: true });
  module.default(harness.pi);
  await startSession(harness);

  const visible = plain(renderWidget(harness.widgets.at(-1)).join("\n"));
  assert.match(visible, /quota unavailable: piquota exploded/);
  assert.equal(/quota …/.test(visible), false, "must not remain stuck on loading state after initial failure");

  const state = { active: true, ownsHost: () => true, parts: new Map() };
  renderWidget(harness.widgets.at(-1), harness.ctx.ui.theme, 100, { terminal: { [SIDEBAR_STATE]: state } });
  const railCard = plain(state.parts.get("quota").render(44).join("\n"));
  assert.match(railCard, /! quota unavailable/);
  assert.equal(/loading quota/.test(railCard), false, "sidebar card must not remain stuck on loading after failure");

  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("", harness.ctx);
  assert.ok(harness.notifications.some((message) => message.startsWith("Quota unavailable: piquota exploded")));
});

test("session_shutdown clears both the footer and the widget", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness();
  module.default(harness.pi);
  await startSession(harness);
  await harness.handlers.get("session_shutdown")({}, harness.ctx);

  assert.equal(harness.statuses.at(-1), undefined);
  assert.equal(harness.widgets.at(-1), undefined);
});

test("the line stays compact enough to fit one row", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness();
  module.default(harness.pi);
  await startSession(harness);

  const visible = plain(renderWidget(harness.widgets.at(-1)).join("\n"));
  assert.ok(visible.split("\n").every((line) => line.length <= 100), `box too wide: ${visible}`);
});

test("the first paint says loading, not unavailable", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness();
  module.default(harness.pi);

  // Paint before the async refresh resolves.
  await harness.handlers.get("session_start")({}, harness.ctx);
  const first = plain(renderWidget(harness.widgets.at(-1)).join("\n"));
  assert.match(first, /quota …/);
  assert.equal(/unavailable/.test(first), false, "no false error before the first fetch");

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(plain(renderWidget(harness.widgets.at(-1)).join("\n")), /Claude:\s+○\s+4%/);
});

test("unconfigured providers are omitted from the editor line and summary", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness({
    report: {
      generatedAt: "2030-01-01T00:00:00.000Z",
      sources: ["/tmp/auth.json"],
      warnings: [],
      providers: [
        {
          family: "claude",
          label: "Claude (Pi)",
          primaryWindowId: "5h",
          account: "fixture@example.com",
          plan: null,
          windows: [{ id: "5h", label: "5h", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600, note: null }],
          error: null,
          ok: true,
          updatedAt: "2030-01-01T00:00:00.000Z",
          expiresInMin: 60,
        },
        {
          family: "codex",
          label: "Codex (Pi)",
          primaryWindowId: "5h",
          account: "fixture@example.com",
          plan: "plus",
          windows: [{ id: "5h", label: "5h", usedPercent: 5, remainingPercent: 95, resetsAt: null, resetsInSec: 3600, note: null }],
          error: null,
          ok: true,
          updatedAt: "2030-01-01T00:00:00.000Z",
          expiresInMin: 60,
        },
        {
          family: "antigravity",
          label: "Antigravity (Pi)",
          primaryWindowId: null,
          account: "unknown",
          plan: null,
          windows: [],
          error: "no antigravity credential in the Pi store",
          ok: false,
          notConfigured: true,
          updatedAt: "2030-01-01T00:00:00.000Z",
          expiresInMin: null,
        },
        {
          family: "opencode-go",
          label: "OpenCode Go (Pi)",
          primaryWindowId: null,
          account: "unknown",
          plan: null,
          windows: [],
          error: "no opencode-go credential in the Pi store",
          ok: false,
          notConfigured: true,
          updatedAt: "2030-01-01T00:00:00.000Z",
          expiresInMin: null,
        },
      ],
    },
  });
  module.default(harness.pi);
  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("line", harness.ctx);

  const visible = plain(renderWidget(harness.widgets.at(-1)).join("\n"));
  // When only Claude and Codex are in auth.json, only those two appear!
  assert.match(visible, /Claude:\s*○\s+10%/);
  assert.match(visible, /Codex:\s*○\s+5%/);
  assert.equal(visible.includes("Agy"), false, "unconfigured Antigravity must not appear in the line");
  assert.equal(visible.includes("OP-Go"), false, "unconfigured OpenCode Go must not appear in the line");
});

test("renderLine distinguishes transient / throttle / expired / auth with category-specific glyphs", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const providers = [
    ["transient", "HTTP 503 upstream"],
    ["throttle", "HTTP 429 rate limited"],
    ["expired", "token expired"],
    ["auth", "HTTP 401 unauthorized"],
  ].map(([family, error]) => ({
    family,
    label: family,
    primaryWindowId: null,
    account: "fixture@example.com",
    plan: null,
    windows: [],
    error,
    ok: false,
    updatedAt: "2030-01-01T00:00:00.000Z",
    expiresInMin: null,
  }));
  const harness = makeHarness({
    report: { generatedAt: "2030-01-01T00:00:00.000Z", sources: [], warnings: [], providers },
    theme: { fg: (key, text) => `[${key}:${text}]`, bold: (text) => text },
  });
  module.default(harness.pi);
  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("line", harness.ctx);

  const line = plain(renderWidget(harness.widgets.at(-1), harness.ctx.ui.theme).join("\n"));
  assert.match(line, /transient:\[warning:~\]/);
  assert.match(line, /throttle:\[warning:…\]/);
  assert.match(line, /expired:\[error:!\]/);
  assert.match(line, /auth:\[error:!\]/);
});

test("renderLine excludes notConfigured providers using the flag, not the error string", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness({
    report: {
      generatedAt: "2030-01-01T00:00:00.000Z",
      sources: [],
      warnings: [],
      providers: [
        {
          family: "codex", label: "Codex", primaryWindowId: null, account: "fixture@example.com", plan: null, windows: [],
          error: "no credential in the Pi store", ok: false, updatedAt: "2030-01-01T00:00:00.000Z", expiresInMin: null,
        },
        {
          family: "claude", label: "Claude", primaryWindowId: null, account: "unknown", plan: null, windows: [],
          error: "token expired", ok: false, notConfigured: true, updatedAt: "2030-01-01T00:00:00.000Z", expiresInMin: null,
        },
      ],
    },
  });
  module.default(harness.pi);
  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("line", harness.ctx);

  const line = plain(renderWidget(harness.widgets.at(-1)).join("\n"));
  assert.match(line, /Codex:\?/);
  assert.equal(line.includes("Claude"), false);
});

test("when mergeLastGood restores a transient failure, the line paints the carried value and not !", { skip: TS_SKIP }, async () => {
  const path = join(mkdtempSync(join(tmpdir(), "pi-quota-extension-")), "last-good.json");
  const good = structuredClone(REPORT.providers[0]);
  const initial = withFamilies({ generatedAt: "2030-01-01T00:00:00.000Z", sources: [], warnings: [], providers: [good] });
  mergeLastGood(initial, { path, now: 1_000 });
  const failed = withFamilies({
    generatedAt: "2030-01-01T00:01:00.000Z",
    sources: [],
    warnings: [],
    providers: [{ ...good, windows: [], error: "request timed out", ok: false, note: null }],
  });
  const merged = mergeLastGood(failed, { path, now: 61_000 }).report;
  const module = await import(EXTENSION);
  const harness = makeHarness({ report: merged });
  module.default(harness.pi);
  await startSession(harness);

  const line = plain(renderWidget(harness.widgets.at(-1)).join("\n"));
  assert.match(line, /Claude:\s+○\s+4%/);
  assert.equal(line.includes("Claude:!"), false);
  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("", harness.ctx);
  assert.match(plain(harness.widgets.at(-1).join("\n")), /last known values, 1 min old/);
});

test("renderPanel footer lists notConfigured providers using the flag", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness({
    report: {
      generatedAt: "2030-01-01T00:00:00.000Z",
      sources: [],
      warnings: [],
      providers: [
        { ...structuredClone(REPORT.providers[0]), error: "no credential in the Pi store", ok: false, windows: [] },
        { ...structuredClone(REPORT.providers[1]), error: "token expired", ok: false, windows: [], notConfigured: true },
      ],
    },
  });
  module.default(harness.pi);
  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("panel", harness.ctx);

  const panel = plain(harness.widgets.at(-1).join("\n"));
  assert.match(panel, /Codex/);
  assert.match(panel, /not configured in Pi: Codex/);
  assert.equal(/not configured in Pi: Claude/.test(panel), false);
});

test("the bare /quota summary uses category captions, not the word unavailable for everything", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness({
    report: {
      generatedAt: "2030-01-01T00:00:00.000Z",
      sources: [],
      warnings: [],
      providers: [{ ...structuredClone(REPORT.providers[0]), error: "token expired", ok: false, windows: [], expiresInMin: -1 }],
    },
  });
  module.default(harness.pi);
  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("", harness.ctx);

  const summary = harness.notifications.at(-1);
  assert.match(summary, /Claude: token expired/);
  assert.equal(summary.includes("unavailable"), false);
});

test("the panel names the Claude store, and the line never does", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const harness = makeHarness({
    report: {
      generatedAt: "2030-01-01T00:00:00.000Z",
      sources: ["/tmp/auth.json"],
      warnings: [],
      providers: [
        {
          family: "claude",
          label: "Claude (Pi)",
          primaryWindowId: "5h",
          account: "fixture@example.com",
          plan: "pro",
          sourceKind: "claude-code",
          windows: [{ id: "5h", label: "5h", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600, note: null }],
          error: null,
          ok: true,
          updatedAt: "2030-01-01T00:00:00.000Z",
          expiresInMin: 60,
        },
      ],
    },
  });
  module.default(harness.pi);
  await startSession(harness);

  const line = plain(renderWidget(harness.widgets.at(-1)).join("\n"));
  assert.equal(/Claude Code CLI/.test(line), false, "the compact widget must stay short");
  assert.match(line, /Claude:\s+○\s+10%/);

  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("", harness.ctx);
  const panel = plain(harness.widgets.at(-1).join("\n"));
  assert.match(panel, /Claude Code CLI/, "the panel says which store was read");
});

test("agent_end triggers a debounced quota refresh and agent_start cancels pending", { skip: TS_SKIP }, async () => {
  const previousDebounce = process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
  process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = "40";
  try {
    const module = await import(EXTENSION);
    let execCalls = 0;
    const harness = makeHarness();
    const originalExec = harness.pi.exec;
    harness.pi.exec = async (...args) => {
      execCalls++;
      return originalExec(...args);
    };
    module.default(harness.pi);
    await startSession(harness);
    const initialCalls = execCalls;

    const onAgentEnd = harness.handlers.get("agent_end");
    assert.equal(typeof onAgentEnd, "function", "must register agent_end handler");

    // 1. Calling agent_start before debounce cancels it
    await onAgentEnd({}, harness.ctx);
    const onAgentStart = harness.handlers.get("agent_start");
    assert.equal(typeof onAgentStart, "function", "must register agent_start handler");
    onAgentStart({}, harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(execCalls, initialCalls, "agent_start must have cancelled the debounced refresh");

    // 2. Calling agent_end without interruption triggers refresh
    await onAgentEnd({}, harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(execCalls > initialCalls, "agent_end must have triggered a quota refresh");
  } finally {
    if (previousDebounce === undefined) delete process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
    else process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = previousDebounce;
  }
});

test("agent_end refreshes only the active model family with --ttl 30 while manual /quota refresh uses --force", { skip: TS_SKIP }, async () => {
  const previousDebounce = process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
  process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = "25";
  try {
    const module = await import(EXTENSION);
    /** @type {string[][]} */
    const recordedArgs = [];
    const harness = makeHarness();
    harness.ctx.model = { provider: "anthropic", id: "claude-sonnet-4" };
    const originalExec = harness.pi.exec;
    harness.pi.exec = async (cmd, args, opts) => {
      recordedArgs.push(args);
      return originalExec(cmd, args, opts);
    };
    module.default(harness.pi);
    await startSession(harness);

    const onAgentEnd = harness.handlers.get("agent_end");
    await onAgentEnd({}, harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const autoCall = recordedArgs.filter((a) => a.includes("--json")).at(-1) ?? [];
    assert.ok(autoCall.includes("claude"), `expected selective family 'claude' in args: ${JSON.stringify(autoCall)}`);
    const ttlIdx = autoCall.indexOf("--ttl");
    assert.ok(ttlIdx >= 0 && autoCall[ttlIdx + 1] === "30", `expected '--ttl 30' in args: ${JSON.stringify(autoCall)}`);
    assert.equal(autoCall.includes("--no-cache"), false, `agent_end must use '--ttl 30' rather than '--no-cache': ${JSON.stringify(autoCall)}`);
    assert.equal(autoCall.includes("--force"), false, `agent_end must never pass '--force' (would clear 429 backoff): ${JSON.stringify(autoCall)}`);
    assert.equal(autoCall.includes("--sync-omarchy"), false, `hermetic HOME/XDG_STATE_HOME must not leak host Omarchy dir: ${JSON.stringify(autoCall)}`);

    const quota = harness.commands.find((command) => command.name === "quota");
    await quota.definition.handler("refresh", harness.ctx);
    const manualCall = recordedArgs.filter((a) => a.includes("--json")).at(-1) ?? [];
    assert.ok(manualCall.includes("--force"), `explicit /quota refresh must pass '--force': ${JSON.stringify(manualCall)}`);
  } finally {
    if (previousDebounce === undefined) delete process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
    else process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = previousDebounce;
  }
});

test("single-family merge preserves unrelated warnings and updates warnings for the refreshed family", { skip: TS_SKIP }, async () => {
  const previousDebounce = process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
  process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = "20";
  try {
    const module = await import(EXTENSION);
    let callCount = 0;
    const initialReport = withFamilies({
      ...structuredClone(REPORT),
      warnings: ["claude: stale warning", "codex: keep this warning"],
    });
    const refreshedClaude = withFamilies({
      generatedAt: "2030-01-01T00:05:00.000Z",
      sources: ["/tmp/auth.json"],
      warnings: ["claude: throttled upstream; pausing that family for 60s"],
      providers: [
        {
          ...structuredClone(REPORT.providers[0]),
          windows: [{ id: "5h", label: "5h window", usedPercent: 18, remainingPercent: 82, resetsAt: null, resetsInSec: 3200, note: null }],
        },
      ],
    });
    const harness = makeHarness();
    harness.ctx.model = { provider: "anthropic", id: "claude-sonnet-4" };
    harness.pi.exec = async () => {
      callCount += 1;
      const payload = callCount === 1 ? initialReport : refreshedClaude;
      return { stdout: JSON.stringify(payload), stderr: "", code: 0 };
    };
    module.default(harness.pi);
    await startSession(harness);

    await harness.handlers.get("agent_end")({}, harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const quota = harness.commands.find((command) => command.name === "quota");
    await quota.definition.handler("panel", harness.ctx);
    const panel = plain(harness.widgets.at(-1).join("\n"));
    assert.match(panel, /codex: keep this warning/, "unrelated warnings must survive single-family merge");
    assert.match(panel, /claude: throttled upstream; pausing that family for 60s/, "new family warning must be preserved");
    assert.equal(panel.includes("claude: stale warning"), false, "old warning for refreshed family must be replaced");
  } finally {
    if (previousDebounce === undefined) delete process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
    else process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = previousDebounce;
  }
});

test("resolveCliPath does not permanently cache null when the binary is installed mid-session", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const tempHome = mkdtempSync(join(tmpdir(), "pi-quota-cli-discover-"));
  try {
    const before = module.resolveCliPath({ resetCache: true, siblingPath: null, homeDir: tempHome, env: {} });
    assert.equal(before, null, "missing CLI must return null");

    const installed = join(tempHome, ".local", "bin", "piquota");
    mkdirSync(join(tempHome, ".local", "bin"), { recursive: true });
    writeFileSync(installed, "#!/usr/bin/env node\n", "utf-8");

    const after = module.resolveCliPath({ siblingPath: null, homeDir: tempHome, env: {} });
    assert.equal(after, installed, "subsequent lookup must discover a newly installed CLI instead of returning cached null");
  } finally {
    module.resolveCliPath({ resetCache: true });
  }
});

test("explicit /quota refresh during an in-flight background poll coalesces and never notifies null", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  /** @type {string[][]} */
  const calls = [];
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const firstGate = new Promise((resolve) => {
    finishFirst = resolve;
  });

  const harness = makeHarness();
  harness.pi.exec = async (_cmd, args) => {
    calls.push(args);
    if (calls.length === 1) {
      releaseFirst();
      await firstGate;
    }
    return { stdout: JSON.stringify(withFamilies(REPORT)), stderr: "", code: 0 };
  };
  module.default(harness.pi);

  await harness.handlers.get("session_start")({}, harness.ctx);
  await firstStarted;

  const quota = harness.commands.find((command) => command.name === "quota");
  const manualRefresh = quota.definition.handler("refresh", harness.ctx);

  // Let the in-flight background poll complete while manual /quota refresh is waiting.
  finishFirst();
  await manualRefresh;

  assert.equal(calls.length, 2, "explicit /quota refresh must coalesce a follow-up forced run after the in-flight poll");
  assert.equal(calls[0].includes("--force"), false, "background startup poll must not force");
  assert.ok(calls[1].includes("--force"), "coalesced explicit refresh must pass --force");
  const lastNotice = harness.notifications.at(-1) ?? "";
  assert.match(lastNotice, /^Quota refreshed \(/);
  assert.equal(lastNotice.includes("null"), false, `notification must never contain null: ${lastNotice}`);
});

test("errorKind, errorCaption, and agy-cli panel metadata stay synced with provider classifiers", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  assert.equal(module.errorKind("agy is not signed in"), "auth");
  assert.equal(module.errorKind("OpenRouter API key rejected"), "auth");
  assert.equal(module.errorKind("Claude Code store has no access token"), "missing");
  assert.equal(module.errorKind("no Claude Code access token"), "missing");
  assert.equal(module.errorKind("store has no github-copilot access token"), "missing");
  assert.equal(module.errorCaption(null), "no data");

  const harness = makeHarness({
    report: {
      generatedAt: "2030-01-01T00:00:00.000Z",
      sources: [],
      warnings: [],
      providers: [
        {
          family: "antigravity",
          label: "Antigravity (agy)",
          primaryWindowId: "gemini-5h",
          account: "user@example.com",
          plan: "pro",
          sourceKind: "agy-cli",
          windows: [{ id: "gemini-5h", label: "Gemini · 5h", usedPercent: 12, remainingPercent: 88, resetsAt: null, resetsInSec: 3600, note: null }],
          error: null,
          ok: true,
          updatedAt: "2030-01-01T00:00:00.000Z",
          expiresInMin: null,
        },
      ],
    },
  });
  module.default(harness.pi);
  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("panel", harness.ctx);
  const panel = plain(harness.widgets.at(-1).join("\n"));
  assert.match(panel, /agy CLI/, "panel metadata must surface agy CLI when sourceKind is agy-cli");
});

test("single-group Antigravity omits Agy C/G instead of duplicating Gemini (L-H10)", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const theme = { fg: (_key, text) => text, bold: (text) => text };
  const singleGroupReport = {
    generatedAt: "2030-01-01T00:00:00.000Z",
    sources: [],
    warnings: [],
    providers: [
      {
        family: "antigravity",
        label: "Antigravity (Pi)",
        primaryWindowId: "gemini-5h",
        account: "fixture@example.com",
        plan: null,
        windows: [
          { id: "gemini-5h", label: "Gemini · 5h", usedPercent: 62, remainingPercent: 38, resetsAt: null, resetsInSec: 300, note: null },
          { id: "gemini-weekly", label: "Gemini · weekly", usedPercent: 3, remainingPercent: 97, resetsAt: null, resetsInSec: 900000, note: null },
        ],
        error: null,
        ok: true,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: 600,
      },
    ],
  };

  const boxText = plain(module.renderBox(singleGroupReport, theme, 80).join("\n"));
  assert.match(boxText, /Agy:\s+◕\s+62%/);
  assert.equal(boxText.includes("Agy C/G"), false, "single-group Antigravity must omit Agy C/G in renderBox");

  const lineText = plain(module.renderLine(singleGroupReport, theme));
  assert.match(lineText, /Agy:◕ 62%/);
  assert.equal(lineText.includes("Agy C/G"), false, "single-group Antigravity must omit Agy C/G in renderLine");
});

test("widget factory registers once per session, advances monotonic digest, and memoizes render(w) (P-M8)", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  let renderRequests = 0;
  const harness = makeHarness();
  module.default(harness.pi);
  await startSession(harness);

  assert.equal(harness.widgets.length, 1, "widget factory must be registered once per session");

  const state = { active: false, parts: new Map() };
  const cache = { revision: 0 };
  const tui = {
    terminal: {
      [SIDEBAR_STATE]: state,
      [Symbol.for("gentle-pi.experimental-sidebar.cache")]: cache,
    },
    requestRender: () => {
      renderRequests += 1;
    },
  };
  const mounted = harness.widgets[0](tui, harness.ctx.ui.theme);
  const firstDigest = state.parts.get("quota").digest();
  const firstRender = mounted.render(100);
  const secondRender = mounted.render(100);
  assert.strictEqual(secondRender, firstRender, "identical render(w) frame must return memoized array");

  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("refresh", harness.ctx);

  assert.equal(harness.widgets.length, 1, "refresh must not tear down and re-register the widget factory");
  assert.ok(renderRequests >= 1, "refresh nudges mounted TUI requestRender");
  const nextDigest = state.parts.get("quota").digest();
  assert.notEqual(nextDigest, firstDigest, "monotonic reportVersion must advance rail.digest()");
  const afterRefreshRender = mounted.render(100);
  assert.notStrictEqual(afterRefreshRender, firstRender, "version bump invalidates memoized render(w)");
});

test("hiding surfaces pauses background agent_end polls and re-enabling triggers refresh (P-M9)", { skip: TS_SKIP }, async () => {
  const previousDebounce = process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
  process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = "20";
  try {
    const module = await import(EXTENSION);
    let execCalls = 0;
    const harness = makeHarness();
    const originalExec = harness.pi.exec;
    harness.pi.exec = async (...args) => {
      execCalls += 1;
      return originalExec(...args);
    };
    module.default(harness.pi);
    await startSession(harness);
    const afterStart = execCalls;

    const quota = harness.commands.find((command) => command.name === "quota");
    await quota.definition.handler("hide", harness.ctx);

    await harness.handlers.get("agent_end")({}, harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(execCalls, afterStart, "agent_end must not poll while all quota surfaces are hidden");

    await quota.definition.handler("line", harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(execCalls > afterStart, "re-enabling /quota line after hide must trigger a refresh");
  } finally {
    if (previousDebounce === undefined) delete process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
    else process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = previousDebounce;
  }
});

test("sessionEpoch isolates overlapping sessions and empty onlyFamily refresh preserves report (L-H11)", { skip: TS_SKIP }, async () => {
  const previousDebounce = process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
  process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = "20";
  try {
    const module = await import(EXTENSION);
    let releaseSession1;
    const session1Gate = new Promise((resolve) => {
      releaseSession1 = resolve;
    });
    let callIndex = 0;
    const session1Report = withFamilies({
      ...structuredClone(REPORT),
      providers: [
        {
          ...structuredClone(REPORT.providers[0]),
          windows: [{ id: "5h", label: "5h window", usedPercent: 99, remainingPercent: 1, resetsAt: null, resetsInSec: 60, note: null }],
        },
      ],
    });
    const session2Report = withFamilies(structuredClone(REPORT));
    const emptyClaudeReport = withFamilies({
      generatedAt: "2030-01-01T00:09:00.000Z",
      sources: [],
      warnings: [],
      providers: [],
    });

    const harness = makeHarness();
    const ctx1 = {
      hasUI: true,
      ui: {
        theme: harness.ctx.ui.theme,
        setStatus: (_k, v) => ctx1Statuses.push(v),
        setWidget: (_k, v) => ctx1Widgets.push(v),
        notify: () => {},
      },
    };
    const ctx1Statuses = [];
    const ctx1Widgets = [];

    harness.pi.exec = async () => {
      callIndex += 1;
      if (callIndex === 1) {
        await session1Gate;
        return { stdout: JSON.stringify(session1Report), stderr: "", code: 0 };
      }
      if (callIndex === 2) {
        return { stdout: JSON.stringify(session2Report), stderr: "", code: 0 };
      }
      return { stdout: JSON.stringify(emptyClaudeReport), stderr: "", code: 0 };
    };

    module.default(harness.pi);
    await harness.handlers.get("session_start")({}, ctx1);
    await harness.handlers.get("session_shutdown")({}, ctx1);
    const ctx1WidgetCountAfterShutdown = ctx1Widgets.length;

    // Session 2 starts while Session 1's exec is still hanging.
    harness.ctx.model = { provider: "anthropic", id: "claude-sonnet-4" };
    await harness.handlers.get("session_start")({}, harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Resolve stale Session 1 exec now: must be ignored without overwriting Session 2's report or painting ctx1.
    releaseSession1();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(ctx1Widgets.length, ctx1WidgetCountAfterShutdown, "stale Session 1 refresh must not paint ctx1");
    assert.match(plain(renderWidget(harness.widgets.at(-1)).join("\n")), /Claude:\s+○\s+4%/);

    // Trigger an onlyFamily refresh that returns 0 matching providers: existing report must be preserved.
    await harness.handlers.get("agent_end")({}, harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.match(
      plain(renderWidget(harness.widgets.at(-1)).join("\n")),
      /Claude:\s+○\s+4%/,
      "empty onlyFamily refresh must preserve existing multi-provider report",
    );
  } finally {
    if (previousDebounce === undefined) delete process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
    else process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = previousDebounce;
  }
});

test("loadRailPatcher resolves symlinked CLI via realpathSync and chainedFooter unwraps __piQuotaOriginal (L-M11)", { skip: TS_SKIP }, async () => {
  const gentlePiDir = makeGentlePiFixture(true);
  const cliReal = makeCliTree();
  const shimDir = mkdtempSync(join(tmpdir(), "pi-quota-shim-"));
  const symlinkCli = join(shimDir, "piquota");
  symlinkSync(cliReal, symlinkCli);

  const prevBin = process.env.PI_QUOTA_BIN;
  const prevDir = process.env.PI_QUOTA_GENTLE_PI_DIR;
  process.env.PI_QUOTA_BIN = symlinkCli;
  process.env.PI_QUOTA_GENTLE_PI_DIR = gentlePiDir;
  try {
    const module = await import(EXTENSION);
    const harness = makeHarness();
    module.default(harness.pi);
    await startSession(harness);

    // Because symlinkCli resolved through realpathSync to cliReal's tree, patched gentle-pi is detected (railMode = true),
    // so footer is NOT wrapped even when footer is present.
    const originalFooter = {
      digest: () => "footer",
      render: () => ["footer"],
    };
    const state = { active: true, parts: new Map([["footer", originalFooter]]) };
    renderWidget(harness.widgets.at(-1), harness.ctx.ui.theme, 100, { terminal: { [SIDEBAR_STATE]: state } });
    assert.strictEqual(state.parts.get("footer"), originalFooter, "symlinked CLI must resolve patched railMode cleanly");
  } finally {
    if (prevBin === undefined) delete process.env.PI_QUOTA_BIN;
    else process.env.PI_QUOTA_BIN = prevBin;
    if (prevDir === undefined) delete process.env.PI_QUOTA_GENTLE_PI_DIR;
    else process.env.PI_QUOTA_GENTLE_PI_DIR = prevDir;
  }

  // Unpatched rail: mounting a second widget instance unwraps __piQuotaOriginal instead of nesting wrappers.
  await withRailFixtures(async () => {
    const module = await import(EXTENSION);
    const harness = makeHarness();
    module.default(harness.pi);
    await startSession(harness);

    const baseFooter = { digest: () => "base", render: () => ["base"] };
    const staleWrapper = { ...baseFooter, __piQuotaChained: true, __piQuotaOriginal: baseFooter };
    const state = { active: true, parts: new Map([["footer", staleWrapper]]) };
    const widget = harness.widgets.at(-1)({ terminal: { [SIDEBAR_STATE]: state } }, harness.ctx.ui.theme);
    widget.render(100);
    const activeFooter = state.parts.get("footer");
    assert.strictEqual(activeFooter.__piQuotaOriginal, baseFooter, "chainedFooter must unwrap stale __piQuotaOriginal");
    widget.dispose();
    assert.strictEqual(state.parts.get("footer"), baseFooter, "dispose restores true base footer");
  });
});

test("renderLine and renderBox clip cleanly to narrow widths with /u and paint severity glyphs in compact rows (L-M12)", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const theme = { fg: (key, text) => `[${key}:${text}]`, bold: (text) => text };
  const severityReport = {
    generatedAt: "2030-01-01T00:00:00.000Z",
    sources: [],
    warnings: [],
    providers: [
      {
        family: "claude",
        label: "Claude",
        account: "a",
        plan: null,
        windows: [],
        error: "HTTP 503 upstream",
        ok: false,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: null,
      },
      {
        family: "codex",
        label: "Codex",
        account: "b",
        plan: null,
        windows: [],
        error: "HTTP 429 rate limited",
        ok: false,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: null,
      },
      {
        family: "antigravity",
        label: "Agy",
        account: "c",
        plan: null,
        windows: [],
        error: "token expired",
        ok: false,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: -5,
      },
      {
        family: "opencode-go",
        label: "OP-Go",
        account: "d",
        plan: null,
        windows: [],
        error: "unexpected failure",
        ok: false,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: null,
      },
    ],
  };

  const box = module.renderBox(severityReport, theme, 80).join("\n");
  assert.match(box, /Claude:\s+\[warning:~ upstream temporarily unavailable\]/);
  assert.match(box, /Codex:\s+\[warning:… rate-limited upstream\]/);
  assert.match(box, /Agy:\s+\[error:! token expired\]/);
  assert.match(box, /OP-Go:\s+\[dim:\? unavailable\]/);

  // Narrow width clipping for renderLine and renderBox (including astral emoji code points).
  const plainTheme = { fg: (_key, text) => text, bold: (text) => text };
  const emojiReport = {
    ...severityReport,
    providers: [
      {
        family: "🚀alpha-very-long-provider-name",
        label: "🚀alpha",
        account: "a",
        plan: null,
        windows: [{ id: "5h", label: "5h", usedPercent: 42, remainingPercent: 58, resetsAt: null, resetsInSec: 3600, note: null }],
        error: null,
        ok: true,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: 60,
      },
    ],
  };
  const clippedLine = plain(module.renderLine(emojiReport, plainTheme, null, 12));
  assert.ok([...clippedLine].length <= 12, `clipped line exceeded width 12: ${clippedLine}`);
  assert.equal(clippedLine.isWellFormed(), true, "clipVisible must never split surrogate pairs");
  const ultraNarrowEmoji = plain(module.renderLine(emojiReport, plainTheme, null, 2));
  assert.equal(ultraNarrowEmoji, "🚀…", "clipping right after an astral emoji keeps the full code point");
  assert.equal(ultraNarrowEmoji.isWellFormed(), true, "narrow clipping keeps well-formed UTF-16");

  const narrowBox = module.renderBox(severityReport, plainTheme, 22).map(plain);
  for (const row of narrowBox) {
    assert.ok([...row].length <= 22, `narrow box row exceeded width 22: ${row}`);
  }
});

test("JD2-I05: bypassCache takes precedence over ttlSec when coalescing pending refreshes and building CLI args", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const dummyCtx = /** @type {any} */ ({ hasUI: true });

  const ttlReq = { ctx: dummyCtx, bypassCache: false, bypassBackoff: false, ttlSec: 30, onlyFamily: "claude" };
  const noCacheReq = { ctx: dummyCtx, bypassCache: true, bypassBackoff: false, ttlSec: null, onlyFamily: null };

  // Merging bypassCache: true onto a queued ttlSec request must clear ttlSec and emit --no-cache.
  const mergedA = module.mergeRefreshRequests(ttlReq, noCacheReq);
  assert.equal(mergedA.bypassCache, true);
  assert.equal(mergedA.ttlSec, null);
  assert.deepEqual(module.refreshCacheArgs(mergedA), ["--no-cache"]);

  // Merging a ttlSec request onto a queued bypassCache: true request must keep ttlSec: null and emit --no-cache.
  const mergedB = module.mergeRefreshRequests(noCacheReq, ttlReq);
  assert.equal(mergedB.bypassCache, true);
  assert.equal(mergedB.ttlSec, null);
  assert.deepEqual(module.refreshCacheArgs(mergedB), ["--no-cache"]);

  // Direct executeRefresh arg builder also prefers --no-cache over --ttl and --force over both.
  assert.deepEqual(
    module.refreshCacheArgs({ bypassBackoff: false, bypassCache: true, ttlSec: 30 }),
    ["--no-cache"],
  );
  assert.deepEqual(
    module.refreshCacheArgs({ bypassBackoff: true, bypassCache: true, ttlSec: 30 }),
    ["--force"],
  );
  assert.deepEqual(
    module.refreshCacheArgs({ bypassBackoff: false, bypassCache: false, ttlSec: 30 }),
    ["--ttl", "30"],
  );
  assert.deepEqual(
    module.refreshCacheArgs({ bypassBackoff: false, bypassCache: false, ttlSec: null }),
    [],
  );
});

test("isHotPace prefers window.pace metadata, and renderLine/renderPanel surface stale provenance, pace ETA, and incidents", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const theme = { fg: (key, text) => `[${key}:${text}]`, bold: (text) => text };

  // 1. isHotPace uses window.pace when provided (even without windowSeconds).
  const hotWithPace = {
    id: "custom",
    label: "Custom",
    usedPercent: 45,
    remainingPercent: 55,
    resetsAt: null,
    resetsInSec: 1800,
    note: null,
    pace: { elapsedPercent: 15, deltaPercent: 30, status: "deficit", runsOutInSec: 1200, lastsUntilReset: false },
  };
  assert.equal(module.isHotPace(hotWithPace, 45), true);
  assert.equal(
    module.isHotPace(
      { ...hotWithPace, pace: { elapsedPercent: 40, deltaPercent: 5, status: "on-pace", runsOutInSec: null, lastsUntilReset: true } },
      45,
    ),
    false,
  );
  // Fallback when pace is absent still works.
  assert.equal(
    module.isHotPace({ id: "5h", label: "5h", usedPercent: 55, remainingPercent: 45, resetsAt: null, resetsInSec: 4 * 3600, note: null }, 55),
    true,
  );

  // 2. renderLine shows subtle ~ stale indicator for sticky-cache provenance.
  const staleAndIncidentReport = {
    generatedAt: "2030-01-01T00:00:00.000Z",
    sources: [],
    warnings: [],
    providers: [
      {
        family: "claude",
        label: "Claude (Pi)",
        primaryWindowId: "5h",
        account: "fixture@example.com",
        plan: "pro",
        provenance: "sticky-cache",
        staleAgeSec: 240,
        windows: [
          {
            id: "5h",
            label: "5h window",
            usedPercent: 45,
            remainingPercent: 55,
            resetsAt: null,
            resetsInSec: 7200,
            note: null,
            pace: { elapsedPercent: 20, deltaPercent: 25, status: "deficit", runsOutInSec: 3600, lastsUntilReset: false },
          },
        ],
        error: null,
        ok: true,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: 60,
      },
      {
        family: "codex",
        label: "Codex (Pi)",
        primaryWindowId: null,
        account: "fixture@example.com",
        plan: "plus",
        providerIncident: { indicator: "major", description: "Elevated API errors" },
        windows: [],
        error: "HTTP 503 upstream",
        ok: false,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: 60,
      },
    ],
  };

  const line = plain(module.renderLine(staleAndIncidentReport, theme));
  assert.match(line, /Claude:◔ 45%↑\[warning:~\]/);

  // 3. renderPanel surfaces stale age, pace ETA, and providerIncident.
  const harness = makeHarness({ report: staleAndIncidentReport });
  module.default(harness.pi);
  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("panel", harness.ctx);
  const panel = plain(harness.widgets.at(-1).join("\n"));
  assert.match(panel, /stale 4m/);
  assert.match(panel, /runs out in 1h 0m/);
  assert.match(panel, /status \(major\): Elevated API errors/);
});

test("renderPanel surfaces provider.resetCredits in header meta and accepts v0.17 extended report fields", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const reportWithCredits = {
    generatedAt: "2030-01-01T00:00:00.000Z",
    sources: [],
    warnings: [],
    recommended: { best: { family: "codex", score: 80 }, ranked: [{ family: "codex", score: 80 }], summary: "Use Codex (Pi)" },
    providers: [
      {
        family: "codex",
        label: "Codex (Pi)",
        primaryWindowId: "5h",
        account: "acct_a",
        plan: "plus",
        resetCredits: {
          available: 2,
          nextExpiresAt: "2030-01-10T00:00:00.000Z",
          expirations: ["2030-01-10T00:00:00.000Z", "2030-01-20T00:00:00.000Z"],
        },
        windows: [
          {
            id: "5h",
            label: "5h window",
            usedPercent: 20,
            remainingPercent: 80,
            resetsAt: null,
            resetsInSec: 7200,
            note: null,
            sparkline: "▁▂▃▄",
            recentBurnPctPerHour: 12.5,
          },
        ],
        error: null,
        ok: true,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: 60,
      },
      {
        family: "claude",
        label: "Claude (Pi)",
        primaryWindowId: "5h",
        account: "acct_b",
        plan: "pro",
        resetCredits: {
          available: 1,
          nextExpiresAt: null,
          expirations: [],
        },
        windows: [
          { id: "5h", label: "5h window", usedPercent: 30, remainingPercent: 70, resetsAt: null, resetsInSec: 3600, note: null },
        ],
        error: null,
        ok: true,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: 60,
      },
      {
        family: "antigravity",
        label: "Antigravity (Pi)",
        primaryWindowId: "gemini-5h",
        account: "acct_c",
        plan: null,
        resetCredits: {
          available: 0,
          nextExpiresAt: null,
          expirations: [],
        },
        windows: [
          { id: "gemini-5h", label: "Gemini · 5h", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600, note: null },
        ],
        error: null,
        ok: true,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: 60,
      },
    ],
  };

  const harness = makeHarness({ report: reportWithCredits });
  module.default(harness.pi);
  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("panel", harness.ctx);
  const panel = plain(harness.widgets.at(-1).join("\n"));

  assert.match(panel, /Codex \(Pi\) · acct_a · plan plus · token 60m · 2 reset credits/);
  assert.match(panel, /Claude \(Pi\) · acct_b · plan pro · token 60m · 1 reset credit(?!s)/);
  assert.match(panel, /Antigravity \(Pi\) · acct_c · token 60m(?![^\n]*reset credit)/);
});

test("headline skips auxiliary windows and inferWindowSeconds supports daily/24h/1-day and thirty (P1-11)", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);

  const picked = module.headline({
    family: "claude",
    label: "Claude (Pi)",
    account: "acct_1",
    plan: "pro",
    ok: true,
    error: null,
    updatedAt: "2030-01-01T00:00:00.000Z",
    expiresInMin: 60,
    windows: [
      { id: "code-review", label: "Code review", usedPercent: 95, remainingPercent: 5, resetsAt: null, resetsInSec: 3600, windowSeconds: 18_000, note: null },
      { id: "weekly-opus", label: "Weekly Opus", usedPercent: 90, remainingPercent: 10, resetsAt: null, resetsInSec: 86_400, windowSeconds: 7 * 86_400, note: null },
      { id: "extra-usage", label: "Extra usage", usedPercent: 80, remainingPercent: 20, resetsAt: null, resetsInSec: 3600, windowSeconds: 18_000, note: null },
      { id: "weekly", label: "Weekly window", usedPercent: 25, remainingPercent: 75, resetsAt: null, resetsInSec: 86_400, windowSeconds: 7 * 86_400, note: null },
    ],
  });
  assert.equal(picked?.id, "weekly", "headline must prefer non-auxiliary windows over higher-ranked auxiliary windows");

  // Falls back to auxiliary when no primary window exists.
  const auxOnly = module.headline({
    family: "codex",
    label: "Codex (Pi)",
    account: "acct_1",
    plan: "plus",
    ok: true,
    error: null,
    updatedAt: "2030-01-01T00:00:00.000Z",
    expiresInMin: 60,
    windows: [
      { id: "code-review", label: "Code review", usedPercent: 40, remainingPercent: 60, resetsAt: null, resetsInSec: 3600, note: null },
    ],
  });
  assert.equal(auxOnly?.id, "code-review");

  assert.equal(module.inferWindowSeconds({ id: "daily", label: "Daily window", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600, note: null }), 86_400);
  assert.equal(module.inferWindowSeconds({ id: "custom", label: "24h rolling", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600, note: null }), 86_400);
  assert.equal(module.inferWindowSeconds({ id: "custom", label: "1-day cap", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600, note: null }), 86_400);
  assert.equal(module.inferWindowSeconds({ id: "custom", label: "Thirty day quota", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600, note: null }), 30 * 86_400);
});

test("renderBox supports multi-account providers and PI_QUOTA_ANTIGRAVITY_SOURCE=both disambiguation (P1-11, REL-007)", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const theme = { fg: (_key, text) => text, bold: (text) => text };
  const multiReport = {
    generatedAt: "2030-01-01T00:00:00.000Z",
    sources: [],
    warnings: [],
    byFamily: {},
    providers: [
      {
        family: "claude",
        label: "Claude (Pi)",
        account: "acct_1",
        plan: "max",
        ok: true,
        error: null,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: 60,
        windows: [{ id: "5h", label: "5h window", usedPercent: 12, remainingPercent: 88, resetsAt: null, resetsInSec: 3600, note: null }],
      },
      {
        family: "claude",
        label: "Claude (Pi)",
        account: "acct_2",
        plan: "pro",
        ok: true,
        error: null,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: 60,
        windows: [{ id: "5h", label: "5h window", usedPercent: 64, remainingPercent: 36, resetsAt: null, resetsInSec: 7200, note: null }],
      },
      {
        family: "antigravity",
        label: "Antigravity (agy CLI)",
        sourceKind: "agy-cli",
        account: "agy CLI",
        plan: null,
        ok: true,
        error: null,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: null,
        windows: [
          { id: "gemini-5h", label: "Gemini · 5h", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600, note: null },
          { id: "claude-gpt-5h", label: "Claude/GPT · 5h", usedPercent: 20, remainingPercent: 80, resetsAt: null, resetsInSec: 3600, note: null },
        ],
      },
      {
        family: "antigravity",
        label: "Antigravity (Pi)",
        sourceKind: "pi",
        account: "acct_pi",
        plan: null,
        ok: true,
        error: null,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: 60,
        windows: [
          { id: "gemini-5h", label: "Gemini · 5h", usedPercent: 30, remainingPercent: 70, resetsAt: null, resetsInSec: 3600, note: null },
          { id: "claude-gpt-5h", label: "Claude/GPT · 5h", usedPercent: 40, remainingPercent: 60, resetsAt: null, resetsInSec: 3600, note: null },
        ],
      },
    ],
  };

  const box = plain(module.renderBox(multiReport, theme, 80).join("\n"));
  assert.match(box, /Claude:\s+○\s+12%/);
  assert.match(box, /Claude:\s+◕\s+64%/);
  assert.match(box, /Agy:\s+○\s+10%/);
  assert.match(box, /Agy C\/G:\s+○\s+20%/);
  assert.match(box, /Agy Pi:\s+◔\s+30%/);
  assert.match(box, /Agy PiC:\s+◔\s+40%/);
});

test("renderPanel displays sparklines and renders 'resetting now' when resetsInSec <= 0 (P1-11, REL-009)", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  const report = {
    generatedAt: "2030-01-01T00:00:00.000Z",
    sources: [],
    warnings: [],
    byFamily: {},
    providers: [
      {
        family: "codex",
        label: "Codex (Pi)",
        account: "acct_a",
        plan: "plus",
        ok: true,
        error: null,
        updatedAt: "2030-01-01T00:00:00.000Z",
        expiresInMin: 60,
        windows: [
          {
            id: "5h",
            label: "5h window",
            usedPercent: 35,
            remainingPercent: 65,
            resetsAt: null,
            resetsInSec: 0,
            note: null,
            sparkline: "▁▂▄▆",
          },
        ],
      },
    ],
  };

  const harness = makeHarness({ report });
  module.default(harness.pi);
  const quota = harness.commands.find((command) => command.name === "quota");
  await quota.definition.handler("panel", harness.ctx);
  const panel = plain(harness.widgets.at(-1).join("\n"));

  assert.match(panel, /▁▂▄▆/, "renderPanel must display window.sparkline when present");
  assert.match(panel, /· resetting now/, "resetsInSec <= 0 must render 'resetting now'");
  assert.equal(panel.includes("reset in now"), false, "must never render 'reset in now'");
});

test("extension clamps env timers, honours PI_QUOTA_OMARCHY_SYNC=0, redacts stderr, and surfaces manual refresh failures over cached reports (RES-009, RISK-002)", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);

  // 1. Bounded timer clamping.
  assert.equal(module.resolveRefreshMs({ PI_QUOTA_REFRESH_MS: "1" }), 10_000);
  assert.equal(module.resolveRefreshMs({ PI_QUOTA_REFRESH_MS: "-50" }), 10_000);
  assert.equal(module.resolveRefreshMs({ PI_QUOTA_REFRESH_MS: "9999999999" }), 86_400_000);
  assert.equal(module.resolveRefreshMs({ PI_QUOTA_REFRESH_MS: "Infinity" }), 300_000);
  assert.equal(module.resolveRefreshMs({ PI_QUOTA_REFRESH_MS: "NaN" }), 300_000);
  assert.equal(module.resolveEventDebounceMs({ PI_QUOTA_EVENT_DEBOUNCE_MS: "0" }), 0);
  assert.equal(module.resolveEventDebounceMs({ PI_QUOTA_EVENT_DEBOUNCE_MS: "-10" }), 0);
  assert.equal(module.resolveEventDebounceMs({ PI_QUOTA_EVENT_DEBOUNCE_MS: "999999" }), 60_000);
  assert.equal(module.resolveEventDebounceMs({ PI_QUOTA_EVENT_DEBOUNCE_MS: "Infinity" }), 1_500);

  // 2. PI_QUOTA_OMARCHY_SYNC=0 disables automatic --sync-omarchy even when PI_QUOTA_OMARCHY_DIR is set.
  const prevDir = process.env.PI_QUOTA_OMARCHY_DIR;
  const prevSync = process.env.PI_QUOTA_OMARCHY_SYNC;
  process.env.PI_QUOTA_OMARCHY_DIR = "/tmp/fake-omarchy-dir";
  process.env.PI_QUOTA_OMARCHY_SYNC = "0";
  try {
    let callCount = 0;
    const harness = makeHarness({
      execImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            stdout: JSON.stringify({
              generatedAt: "2030-01-01T00:00:00.000Z",
              sources: [],
              warnings: [],
              byFamily: {},
              providers: [
                {
                  family: "claude",
                  label: "Claude (Pi)",
                  account: "acct",
                  plan: "pro",
                  ok: true,
                  error: null,
                  updatedAt: "2030-01-01T00:00:00.000Z",
                  expiresInMin: 60,
                  windows: [{ id: "5h", label: "5h window", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600, note: null }],
                },
              ],
            }),
            stderr: "",
          };
        }
        return {
          stdout: "",
          stderr: "auth failed for alice@example.com with Bearer secret_token_12345 and sk-ant-oat01-abcdef123456",
        };
      },
    });
    module.default(harness.pi);
    const quota = harness.commands.find((command) => command.name === "quota");

    // First refresh succeeds and populates cached report; verify --sync-omarchy was NOT passed.
    await quota.definition.handler("refresh", harness.ctx);
    assert.equal(harness.execCalls[0].args.includes("--sync-omarchy"), false, "PI_QUOTA_OMARCHY_SYNC=0 must omit --sync-omarchy");
    assert.match(harness.notifications.at(-1), /^Quota refreshed \(1\/1 providers\)/);

    // Second manual /quota refresh fails while cached report exists: must surface redacted error, NOT "Quota refreshed".
    await quota.definition.handler("refresh", harness.ctx);
    const refreshFailureNotice = harness.notifications.at(-1);
    assert.match(refreshFailureNotice, /^Quota refresh failed \(showing cached data\):/);
    assert.equal(refreshFailureNotice.includes("alice@example.com"), false, "stderr email must be redacted");
    assert.equal(refreshFailureNotice.includes("secret_token_12345"), false, "stderr Bearer token must be redacted");
    assert.equal(refreshFailureNotice.includes("abcdef123456"), false, "stderr sk- token must be redacted");

    // Bare /quota also surfaces refresh failure instead of silently pretending refresh succeeded.
    await quota.definition.handler("", harness.ctx);
    const bareFailureNotice = harness.notifications.at(-1);
    assert.match(bareFailureNotice, /^Quota refresh failed \(showing cached data\):/);
  } finally {
    if (prevDir === undefined) delete process.env.PI_QUOTA_OMARCHY_DIR;
    else process.env.PI_QUOTA_OMARCHY_DIR = prevDir;
    if (prevSync === undefined) delete process.env.PI_QUOTA_OMARCHY_SYNC;
    else process.env.PI_QUOTA_OMARCHY_SYNC = prevSync;
  }
});

test("quota-panel errorKind stays in parity with src/providers/error-kind.js for 403 rate limits and transient OAuth refresh failures", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);
  assert.equal(module.errorKind("GitHub API rate limit exceeded (403)"), "throttle");
  assert.equal(module.errorKind("HTTP 403: API rate limit exceeded"), "throttle");
  assert.equal(module.errorKind("Antigravity access token refresh failed: timed out after 15000ms"), "transient");
  assert.equal(module.errorKind("Antigravity access token refresh failed: HTTP 503"), "transient");
  assert.equal(module.errorKind("Antigravity access token refresh failed: invalid_grant"), "auth");
  assert.equal(module.errorKind("Antigravity access token refresh failed: revoked"), "auth");
});

test("L4-6, L4-12 & L2-2: resolveActiveFamily routes agy/antigravity providers first, redactErrorText masks Iron/Google/cookie secrets, and errorKind mirrors auth/missing patterns", { skip: TS_SKIP }, async () => {
  const module = await import(EXTENSION);

  // L4-6: Antigravity / agy providers running Claude/GPT models must route to antigravity.
  assert.equal(module.resolveActiveFamily({ provider: "google-antigravity", id: "claude-sonnet-4-5" }), "antigravity");
  assert.equal(module.resolveActiveFamily({ provider: "antigravity-bridge", id: "gpt-4o" }), "antigravity");
  assert.equal(module.resolveActiveFamily({ provider: "agy", id: "claude-opus-4-6" }), "antigravity");
  assert.equal(module.resolveActiveFamily({ provider: "anthropic", id: "claude-sonnet-4" }), "claude");

  // L4-12: redactErrorText mirrors src/http.js Iron, Google refresh, rt., st_, and cookie secret redaction.
  const leaked = [
    "Fe26.2*1*abcd1234~secret_iron_payload",
    "1//0gSECRET_GOOGLE_REFRESH_TOKEN",
    "rt.1234SECRET_REFRESH_SUFFIX",
    "st_SECRET_SESSION_TOKEN_98765",
    "Cookie: __Host-console_session=secret_console_val; auth=secret_auth_val",
  ].join(" ");
  const cleaned = module.redactErrorText(leaked);
  for (const secret of [
    "secret_iron_payload",
    "SECRET_GOOGLE_REFRESH_TOKEN",
    "SECRET_REFRESH_SUFFIX",
    "SECRET_SESSION_TOKEN_98765",
    "secret_console_val",
    "secret_auth_val",
  ]) {
    assert.equal(cleaned.includes(secret), false, `redactErrorText leaked ${secret}: ${cleaned}`);
  }

  // L2-2 mirror: errorKind parity for auth and missing classifications.
  assert.equal(module.errorKind("gh CLI is not authenticated"), "auth");
  assert.equal(module.errorKind("User is not logged in"), "auth");
  assert.equal(module.errorKind("GitHub denied organization billing access"), "auth");
  assert.equal(module.errorKind("credentials file has no claudeAiOauth block"), "missing");
  assert.equal(module.errorKind('keychain has no "Claude Code-credentials" item'), "missing");
  assert.equal(module.errorKind("agy CLI was not found on PATH"), "missing");
});

test("L4-7: full refresh arriving during an in-flight single-family refresh is queued instead of dropped", { skip: TS_SKIP }, async () => {
  const previousDebounce = process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
  process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = "10";
  try {
    const module = await import(EXTENSION);
    /** @type {string[][]} */
    const calls = [];
    let notifySingleStarted;
    const singleStarted = new Promise((resolve) => {
      notifySingleStarted = resolve;
    });
    let releaseSingle;
    const singleGate = new Promise((resolve) => {
      releaseSingle = resolve;
    });
    let notifyFullStarted;
    const fullStarted = new Promise((resolve) => {
      notifyFullStarted = resolve;
    });

    const harness = makeHarness();
    harness.ctx.model = { provider: "anthropic", id: "claude-sonnet-4" };
    harness.pi.exec = async (_cmd, args) => {
      calls.push(args);
      if (calls.length === 2) {
        notifySingleStarted();
        await singleGate;
      } else if (calls.length === 3) {
        notifyFullStarted();
      }
      return { stdout: JSON.stringify(withFamilies(REPORT)), stderr: "", code: 0 };
    };

    module.default(harness.pi);
    await startSession(harness);
    assert.equal(calls.length, 1);

    // Start an in-flight single-family refresh (`claude` only) via agent_end.
    await harness.handlers.get("agent_end")({}, harness.ctx);
    await singleStarted;
    assert.ok(calls[1].includes("claude"), `expected single-family claude call: ${JSON.stringify(calls[1])}`);

    // Trigger an overlapping full refresh (same non-forcing call shape as the 5-minute periodic timer)
    // via hide -> line while the single-family refresh is still in flight.
    const quota = harness.commands.find((command) => command.name === "quota");
    await quota.definition.handler("hide", harness.ctx);
    await quota.definition.handler("line", harness.ctx);

    releaseSingle();
    await fullStarted;
    assert.equal(calls.length, 3, "full refresh must be queued behind the in-flight single-family refresh");
    assert.equal(calls[2].includes("claude"), false, `queued follow-up must be a full refresh: ${JSON.stringify(calls[2])}`);
  } finally {
    if (previousDebounce === undefined) delete process.env.PI_QUOTA_EVENT_DEBOUNCE_MS;
    else process.env.PI_QUOTA_EVENT_DEBOUNCE_MS = previousDebounce;
  }
});

