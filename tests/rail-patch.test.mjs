/**
 * Rail patch contract tests.
 *
 * These pin the properties that keep a third-party package safe to edit: the edit
 * is narrow, idempotent, reversible, and refused outright when the file does not
 * look like the revision this module knows. The fixture reproduces the real
 * gentle-pi 3.3.0 shape, including a decoy `quota` string that must not be touched.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { afterEach } from "node:test";

import { runGentlePiCommand } from "../src/cli/commands/gentle-pi.js";
import {
  GENTLE_PI_PART,
  applyRailPatch,
  ensureRailPatch,
  inspectRailPatch,
  resolveGentlePiLayout,
  revertRailPatch,
  runRailPatchAction,
} from "../src/gentle-pi/rail-patch.js";

const LAYOUT_RELATIVE = join("lib", "shell-sidebar-layout.ts");

/** The real allowlist line, surrounded by enough context to prove nothing else moves. */
const FIXTURE = `import { ScrollView, VStack, visibleWidth } from "@earendil-works/pi-tui";
import { sidebarState } from "./shell-sidebar.ts";

export const SIDEBAR_BREAKPOINT = 140;
const RAIL_WIDTH = 50;
const QUOTA_HINT = "quota is not a rail key in this revision";
const unrelated = ["quota"];

export function installSidebar(tui, theme) {
  const prepare = (width, root) => {
    const sections = ["footer", "agents", "todo"].map((key) => {
      const component = state.parts.get(key);
      return { key, component, lines: [] };
    }).filter((section) => section.component !== undefined);
    const railLines = [];
    for (const section of sections) railLines.push(...section.lines);
    return railLines;
  };
  return prepare;
}
`;

/** @type {string[]} */
const activeTempDirs = [];

afterEach(() => {
  while (activeTempDirs.length > 0) {
    const dir = activeTempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * @param {string} prefix
 * @returns {string}
 */
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  activeTempDirs.push(dir);
  return dir;
}

/**
 * @param {string} contents
 * @returns {{ dir: string, layoutPath: string }}
 */
function fixture(contents = FIXTURE) {
  const dir = makeTempDir("pi-quota-rail-");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "gentle-pi", version: "3.3.0" }), "utf-8");
  mkdirSync(join(dir, "lib"), { recursive: true });
  const layoutPath = join(dir, LAYOUT_RELATIVE);
  writeFileSync(layoutPath, contents, "utf-8");
  return { dir, layoutPath };
}

test("resolveGentlePiLayout uses an explicit dir and reports a missing layout", () => {
  const present = fixture();
  const found = resolveGentlePiLayout({ dir: present.dir });
  assert.equal(found.present, true);
  assert.equal(found.layoutPath, present.layoutPath);

  const empty = makeTempDir("pi-quota-rail-empty-");
  const absent = resolveGentlePiLayout({ dir: empty });
  assert.equal(absent.present, false);
  assert.equal(absent.layoutPath, join(empty, LAYOUT_RELATIVE));
});

test("resolveGentlePiLayout honours PI_QUOTA_GENTLE_PI_DIR", () => {
  const target = fixture();
  const previous = process.env.PI_QUOTA_GENTLE_PI_DIR;
  process.env.PI_QUOTA_GENTLE_PI_DIR = target.dir;
  try {
    const found = resolveGentlePiLayout();
    assert.equal(found.layoutPath, target.layoutPath);
    assert.equal(found.present, true);
  } finally {
    if (previous === undefined) delete process.env.PI_QUOTA_GENTLE_PI_DIR;
    else process.env.PI_QUOTA_GENTLE_PI_DIR = previous;
  }
});

test("inspectRailPatch reads the real allowlist as unpatched", () => {
  const { layoutPath } = fixture();
  const inspected = inspectRailPatch({ layoutPath });
  assert.equal(inspected.state, "unpatched");
  assert.deepEqual(inspected.sections, ["footer", "agents", "todo"]);
});

test("applyRailPatch appends the part and leaves every other byte identical", () => {
  const { layoutPath } = fixture();
  const before = readFileSync(layoutPath, "utf-8");
  const result = applyRailPatch({ layoutPath });

  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.state, "patched");

  const after = readFileSync(layoutPath, "utf-8");
  assert.ok(after.includes(`const sections = ["footer", "agents", "todo", "${GENTLE_PI_PART}"]`));
  assert.equal(after, before.replace('["footer", "agents", "todo"]', `["footer", "agents", "todo", "${GENTLE_PI_PART}"]`));
  assert.deepEqual(inspectRailPatch({ layoutPath }).sections, ["footer", "agents", "todo", "quota"]);
});

test("applyRailPatch is idempotent", () => {
  const { layoutPath } = fixture();
  assert.equal(applyRailPatch({ layoutPath }).changed, true);
  const patched = readFileSync(layoutPath, "utf-8");

  const second = applyRailPatch({ layoutPath });
  assert.equal(second.ok, true);
  assert.equal(second.changed, false);
  assert.equal(readFileSync(layoutPath, "utf-8"), patched, "a second apply must not write again");
});

test("revertRailPatch restores the exact original bytes", () => {
  const { layoutPath } = fixture();
  const original = readFileSync(layoutPath, "utf-8");
  applyRailPatch({ layoutPath });

  const result = revertRailPatch({ layoutPath });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.state, "unpatched");
  assert.equal(readFileSync(layoutPath, "utf-8"), original, "the revert must be byte-exact");
});

test("revertRailPatch is a no-op when the part is already absent", () => {
  const { layoutPath } = fixture();
  const before = readFileSync(layoutPath, "utf-8");
  const result = revertRailPatch({ layoutPath });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(readFileSync(layoutPath, "utf-8"), before);
});

test("an unrecognized shape is reported instead of rewritten", () => {
  const { layoutPath } = fixture("const sections = readSections();\nconst other = 1;\n");
  const before = readFileSync(layoutPath, "utf-8");

  const inspected = inspectRailPatch({ layoutPath });
  assert.equal(inspected.state, "unknown");

  const result = applyRailPatch({ layoutPath });
  assert.equal(result.ok, false);
  assert.equal(result.changed, false);
  assert.equal(readFileSync(layoutPath, "utf-8"), before, "an unknown shape must never be written");
});

test("two candidate allowlists are refused rather than guessed at", () => {
  const { layoutPath } = fixture(
    'const sections = ["footer", "agents", "todo"].map((key) => key);\nconst sections = ["footer", "todo"].map((key) => key);\n',
  );
  const before = readFileSync(layoutPath, "utf-8");

  assert.equal(inspectRailPatch({ layoutPath }).state, "unknown");
  assert.equal(applyRailPatch({ layoutPath }).ok, false);
  assert.equal(readFileSync(layoutPath, "utf-8"), before);
});

test("a missing layout file is reported and never throws", () => {
  const dir = makeTempDir("pi-quota-rail-missing-");
  const layoutPath = join(dir, LAYOUT_RELATIVE);

  assert.equal(inspectRailPatch({ layoutPath }).state, "missing");
  const applied = applyRailPatch({ layoutPath });
  assert.equal(applied.ok, false);
  assert.equal(applied.changed, false);
  assert.equal(revertRailPatch({ layoutPath }).ok, false);
  assert.equal(ensureRailPatch({ layoutPath }).ok, false);
});

test("an allowlist with different keys still receives the part", () => {
  const { layoutPath } = fixture('const sections = ["footer", "changes", "todo"].map((key) => key);\n');
  const result = applyRailPatch({ layoutPath });
  assert.equal(result.ok, true);
  assert.deepEqual(inspectRailPatch({ layoutPath }).sections, ["footer", "changes", "todo", "quota"]);
});

test("an empty allowlist becomes a single entry", () => {
  const { layoutPath } = fixture("const sections = [].map((key) => key);\n");
  assert.equal(applyRailPatch({ layoutPath }).ok, true);
  assert.deepEqual(inspectRailPatch({ layoutPath }).sections, ["quota"]);
  assert.equal(revertRailPatch({ layoutPath }).ok, true);
  assert.deepEqual(inspectRailPatch({ layoutPath }).sections, []);
});

test("the backup keeps the pre-patch bytes and is written once", () => {
  const { layoutPath } = fixture();
  const original = readFileSync(layoutPath, "utf-8");
  const backupPath = `${layoutPath}.pi-quota-backup`;

  const first = applyRailPatch({ layoutPath });
  assert.equal(first.backupPath, backupPath);
  assert.equal(readFileSync(backupPath, "utf-8"), original);

  revertRailPatch({ layoutPath });
  applyRailPatch({ layoutPath });
  assert.equal(readFileSync(backupPath, "utf-8"), original, "a later apply must not overwrite the backup");
});

test("other occurrences of the word quota are never touched", () => {
  const { layoutPath } = fixture();
  applyRailPatch({ layoutPath });
  const after = readFileSync(layoutPath, "utf-8");

  assert.ok(after.includes('const QUOTA_HINT = "quota is not a rail key in this revision";'));
  assert.ok(after.includes('const unrelated = ["quota"];'), "a different array must not be rewritten");
  assert.equal(after.match(/"quota"/g)?.length, 2, "only the decoy array and the appended part carry the quoted key");
});

test("ensureRailPatch reports a repair only when a wipe was actually undone", () => {
  const { layoutPath } = fixture();

  const first = ensureRailPatch({ layoutPath });
  assert.equal(first.repaired, true);
  assert.equal(first.state, "patched");

  const second = ensureRailPatch({ layoutPath });
  assert.equal(second.repaired, false);
  assert.equal(second.ok, true);

  // Simulate a gentle-pi update replacing the file with the stock revision.
  writeFileSync(layoutPath, FIXTURE, "utf-8");
  assert.equal(inspectRailPatch({ layoutPath }).state, "unpatched");

  const third = ensureRailPatch({ layoutPath });
  assert.equal(third.repaired, true);
  assert.equal(third.ok, true);
  assert.equal(inspectRailPatch({ layoutPath }).state, "patched");
});

test("gentle-shell 4.0.0 pipeline with .filter().map() is recognized and patched cleanly", () => {
  const v4Fixture = `export function installSidebar(tui, theme) {
    const sections = ["footer", "agents", "todo"].filter((key) => key !== "todo" || state.visibility?.todo !== false).map((key) => {
      const component = state.parts.get(key);
      return { key, component, lines: [] };
    });
    return sections;
  }`;
  const { layoutPath } = fixture(v4Fixture);

  const inspected = inspectRailPatch({ layoutPath });
  assert.equal(inspected.state, "unpatched");
  assert.deepEqual(inspected.sections, ["footer", "agents", "todo"]);

  const applied = applyRailPatch({ layoutPath });
  assert.equal(applied.ok, true);
  assert.equal(applied.changed, true);
  assert.equal(applied.state, "patched");

  const content = readFileSync(layoutPath, "utf-8");
  assert.ok(content.includes('const sections = ["footer", "agents", "todo", "quota"].filter('));
  assert.ok(content.includes('.filter((key) => key !== "todo" || state.visibility?.todo !== false).map('));

  const reverted = revertRailPatch({ layoutPath });
  assert.equal(reverted.ok, true);
  assert.equal(readFileSync(layoutPath, "utf-8"), v4Fixture);
});

test("single-quoted and multiline allowlists are recognized and patched", () => {
  const multilineFixture = `const sections = [
    'footer',
    'agents',
    'todo'
  ].map((k) => k);`;
  const { layoutPath } = fixture(multilineFixture);

  const inspected = inspectRailPatch({ layoutPath });
  assert.equal(inspected.state, "unpatched");
  assert.deepEqual(inspected.sections, ["footer", "agents", "todo"]);

  const applied = applyRailPatch({ layoutPath });
  assert.equal(applied.ok, true);
  assert.equal(applied.state, "patched");

  const content = readFileSync(layoutPath, "utf-8");
  assert.ok(content.includes("'quota'"));

  const reverted = revertRailPatch({ layoutPath });
  assert.equal(reverted.ok, true);
  assert.deepEqual(inspectRailPatch({ layoutPath }).sections, ["footer", "agents", "todo"]);
});

test("un-chained sections array declaration is recognized", () => {
  const simpleFixture = 'const sections = ["footer", "agents", "todo"];\nfor (const s of sections) {}';
  const { layoutPath } = fixture(simpleFixture);

  assert.equal(inspectRailPatch({ layoutPath }).state, "unpatched");
  assert.equal(applyRailPatch({ layoutPath }).ok, true);
  assert.deepEqual(inspectRailPatch({ layoutPath }).sections, ["footer", "agents", "todo", "quota"]);
  assert.equal(revertRailPatch({ layoutPath }).ok, true);
  assert.deepEqual(inspectRailPatch({ layoutPath }).sections, ["footer", "agents", "todo"]);
});

test("trailing-comma allowlists are patched without creating sparse arrays", () => {
  const singleLine = 'const sections = ["footer", "todo",];\n';
  const single = fixture(singleLine);
  const singleApplied = applyRailPatch({ layoutPath: single.layoutPath });
  assert.equal(singleApplied.ok, true);
  const singlePatched = readFileSync(single.layoutPath, "utf-8");
  assert.equal(singlePatched, 'const sections = ["footer", "todo", "quota"];\n');
  assert.ok(!singlePatched.includes(",,"), "must never produce a double comma");
  assert.deepEqual(inspectRailPatch({ layoutPath: single.layoutPath }).sections, ["footer", "todo", "quota"]);
  assert.equal(revertRailPatch({ layoutPath: single.layoutPath }).ok, true);
  assert.deepEqual(inspectRailPatch({ layoutPath: single.layoutPath }).sections, ["footer", "todo"]);

  const multiLine = `const sections = [\n  'footer',\n  'todo',\n].map((k) => k);\n`;
  const multi = fixture(multiLine);
  const multiApplied = applyRailPatch({ layoutPath: multi.layoutPath });
  assert.equal(multiApplied.ok, true);
  const multiPatched = readFileSync(multi.layoutPath, "utf-8");
  assert.ok(!multiPatched.includes(",,"), "multiline trailing comma must never produce a double comma");
  assert.deepEqual(inspectRailPatch({ layoutPath: multi.layoutPath }).sections, ["footer", "todo", "quota"]);
  assert.equal(revertRailPatch({ layoutPath: multi.layoutPath }).ok, true);
  assert.deepEqual(inspectRailPatch({ layoutPath: multi.layoutPath }).sections, ["footer", "todo"]);
});

test("let and var declarations are preserved across apply and revert", () => {
  for (const keyword of ["let", "var"]) {
    const source = `${keyword} sections = ["footer", "todo"];\nsections = sections.filter(Boolean);\n`;
    const { layoutPath } = fixture(source);

    const applied = applyRailPatch({ layoutPath });
    assert.equal(applied.ok, true);
    const patched = readFileSync(layoutPath, "utf-8");
    assert.equal(patched, `${keyword} sections = ["footer", "todo", "quota"];\nsections = sections.filter(Boolean);\n`);

    const reverted = revertRailPatch({ layoutPath });
    assert.equal(reverted.ok, true);
    assert.equal(readFileSync(layoutPath, "utf-8"), source);
  }
});

test("backup refreshes after a gentle-pi upgrade and is removed on clean revert", () => {
  const { layoutPath } = fixture();
  const backupPath = `${layoutPath}.pi-quota-backup`;
  const v3Original = readFileSync(layoutPath, "utf-8");

  assert.equal(applyRailPatch({ layoutPath }).ok, true);
  assert.equal(readFileSync(backupPath, "utf-8"), v3Original);

  // Simulate gentle-pi upgrading in place while the old backup file still exists.
  const v4Upgraded = 'const sections = ["footer", "agents", "changes", "todo"].map((k) => k);\n';
  writeFileSync(layoutPath, v4Upgraded, "utf-8");

  const reapplied = applyRailPatch({ layoutPath });
  assert.equal(reapplied.ok, true);
  assert.equal(reapplied.changed, true);
  assert.equal(readFileSync(backupPath, "utf-8"), v4Upgraded, "backup must refresh to the upgraded pre-patch bytes");

  const reverted = revertRailPatch({ layoutPath });
  assert.equal(reverted.ok, true);
  assert.equal(reverted.changed, true);
  assert.equal(reverted.backupPath, undefined);
  assert.equal(readFileSync(layoutPath, "utf-8"), v4Upgraded);
  assert.equal(existsSync(backupPath), false, "clean revert must remove the backup file");
});

test("runRailPatchAction and runGentlePiCommand share CLI behavior without stale auto-repair messaging", () => {
  const { dir, layoutPath } = fixture();
  const outLines = [];
  const errLines = [];
  const writers = {
    out: (line) => outLines.push(line),
    err: (line) => errLines.push(line),
  };

  assert.equal(runRailPatchAction("bogus", { dir, ...writers }), 2);
  assert.ok(errLines.some((line) => line.includes("unknown gentle-pi action: bogus")));

  outLines.length = 0;
  assert.equal(runRailPatchAction("status", { dir, ...writers }), 0);
  assert.ok(outLines.some((line) => line.includes("piquota gentle-pi apply")));
  assert.ok(!outLines.some((line) => line.includes("session start")), "must not claim session-start auto-repair");

  outLines.length = 0;
  assert.equal(runRailPatchAction("apply", { dir, ...writers }), 0);
  assert.equal(inspectRailPatch({ layoutPath }).state, "patched");

  outLines.length = 0;
  assert.equal(runRailPatchAction("revert", { dir, ...writers }), 0);
  assert.equal(inspectRailPatch({ layoutPath }).state, "unpatched");
  assert.ok(!outLines.some((line) => line.startsWith("backup:")), "clean revert should not advertise a deleted backup");

  // Verify runGentlePiCommand delegates cleanly via PI_QUOTA_GENTLE_PI_DIR.
  const previous = process.env.PI_QUOTA_GENTLE_PI_DIR;
  process.env.PI_QUOTA_GENTLE_PI_DIR = dir;
  try {
    assert.equal(runGentlePiCommand("bogus"), 2);
  } finally {
    if (previous === undefined) delete process.env.PI_QUOTA_GENTLE_PI_DIR;
    else process.env.PI_QUOTA_GENTLE_PI_DIR = previous;
  }
});

test("rail-patch strips JS/TS comments in keysOf, inserts safely before trailing comments, and rejects unsafe layouts (L-M14)", () => {
  // Commented-out "quota" must NOT falsely report state === "patched".
  const commentedOut = `const sections = [\n  "footer",\n  // "quota"\n  "todo" /* "quota" */\n].map((k) => k);\n`;
  const c1 = fixture(commentedOut);
  assert.equal(inspectRailPatch({ layoutPath: c1.layoutPath }).state, "unpatched");
  assert.deepEqual(inspectRailPatch({ layoutPath: c1.layoutPath }).sections, ["footer", "todo"]);

  const applied1 = applyRailPatch({ layoutPath: c1.layoutPath });
  assert.equal(applied1.ok, true);
  assert.equal(applied1.state, "patched");
  assert.deepEqual(inspectRailPatch({ layoutPath: c1.layoutPath }).sections, ["footer", "todo", "quota"]);
  const patched1 = readFileSync(c1.layoutPath, "utf-8");
  assert.ok(patched1.includes('"todo", "quota" /* "quota" */'), "must insert before trailing block comment");

  const reverted1 = revertRailPatch({ layoutPath: c1.layoutPath });
  assert.equal(reverted1.ok, true);
  assert.equal(readFileSync(c1.layoutPath, "utf-8"), commentedOut, "revert must be byte-exact even with inline comments");

  // Trailing line comment after the last entry must not swallow the appended "quota".
  const trailingLineComment = `const sections = [\n  "footer",\n  "todo", // keep last\n];\n`;
  const c2 = fixture(trailingLineComment);
  assert.equal(applyRailPatch({ layoutPath: c2.layoutPath }).ok, true);
  assert.equal(inspectRailPatch({ layoutPath: c2.layoutPath }).state, "patched");
  assert.deepEqual(inspectRailPatch({ layoutPath: c2.layoutPath }).sections, ["footer", "todo", "quota"]);
  assert.ok(readFileSync(c2.layoutPath, "utf-8").includes('"todo", "quota", // keep last'));
  assert.equal(revertRailPatch({ layoutPath: c2.layoutPath }).ok, true);
  assert.equal(readFileSync(c2.layoutPath, "utf-8"), trailingLineComment);

  // Comment-only empty arrays and non-literal spreads are rejected as unknown.
  const commentOnlyEmpty = fixture(`const sections = [ /* empty */ ];\n`);
  assert.equal(inspectRailPatch({ layoutPath: commentOnlyEmpty.layoutPath }).state, "unknown");
  assert.equal(applyRailPatch({ layoutPath: commentOnlyEmpty.layoutPath }).ok, false);

  const nonLiteral = fixture(`const sections = ["footer", ...extra];\n`);
  assert.equal(inspectRailPatch({ layoutPath: nonLiteral.layoutPath }).state, "unknown");
  assert.equal(applyRailPatch({ layoutPath: nonLiteral.layoutPath }).ok, false);
});

test("systemd timer cadence and install.sh safety guards, PATH prepending, and SVG uninstall cleanup (P-M10, L-M14)", () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const timerText = readFileSync(join(repoRoot, "contrib", "systemd", "piquota-omarchy.timer"), "utf-8");
  assert.match(timerText, /^OnCalendar=\*:0\/5$/m);
  assert.match(timerText, /^Persistent=true$/m);
  assert.match(timerText, /^RandomizedDelaySec=15s$/m);

  const sandbox = mkdtempSync(join(tmpdir(), "pi-quota-install-test-"));
  try {
    const fakeHome = join(sandbox, "home");
    const fakeBin = join(sandbox, "bin");
    const fakeExt = join(sandbox, "ext");
    const fakePrefix = join(sandbox, "prefix");
    const fakeXdgConfig = join(sandbox, "xdg-config");
    const fakeXdgState = join(sandbox, "xdg-state");
    const fakeTools = join(sandbox, "tools");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(fakeTools, { recursive: true });

    // Stub systemctl and omarchy-shell so install.sh exercises systemd generation & uninstall refresh safely.
    const omarchyLog = join(sandbox, "omarchy-shell.log");
    const fakeSystemctl = join(fakeTools, "systemctl");
    writeFileSync(fakeSystemctl, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(fakeSystemctl, 0o755);
    const fakeOmarchyShell = join(fakeTools, "omarchy-shell");
    writeFileSync(fakeOmarchyShell, `#!/usr/bin/env bash\necho "$*" >> "${omarchyLog}"\n`);
    chmodSync(fakeOmarchyShell, 0o755);

    const baseEnv = {
      ...process.env,
      HOME: fakeHome,
      XDG_CONFIG_HOME: fakeXdgConfig,
      XDG_STATE_HOME: fakeXdgState,
      PI_QUOTA_BIN_DIR: fakeBin,
      PI_QUOTA_EXT_DIR: fakeExt,
      PI_QUOTA_GENTLE_PI_DIR: join(sandbox, "no-gentle-pi"),
      PATH: `${fakeTools}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
    };

    // Unsafe PI_QUOTA_PREFIX values (/, $HOME, repo root) must be rejected cleanly.
    for (const badPrefix of ["/", fakeHome, repoRoot]) {
      const rejected = spawnSync("bash", [join(repoRoot, "install.sh"), "--uninstall"], {
        encoding: "utf-8",
        env: { ...baseEnv, PI_QUOTA_PREFIX: badPrefix },
      });
      assert.notEqual(rejected.status, 0, `install.sh must reject unsafe PI_QUOTA_PREFIX=${badPrefix}`);
      assert.match(`${rejected.stdout}${rejected.stderr}`, /Refusing unsafe PI_QUOTA_PREFIX/);
    }

    // Install with --copy --omarchy-timer and verify Node's bin dir + BIN_DIR are prepended to systemd PATH.
    const installed = spawnSync("bash", [join(repoRoot, "install.sh"), "--copy", "--omarchy-timer"], {
      encoding: "utf-8",
      env: { ...baseEnv, PI_QUOTA_PREFIX: fakePrefix },
    });
    assert.equal(installed.status, 0, `install failed: ${installed.stdout}\n${installed.stderr}`);

    const unitPath = join(fakeXdgConfig, "systemd", "user", "piquota-omarchy.service");
    const unitContent = readFileSync(unitPath, "utf-8");
    const pathLine = unitContent.split("\n").find((line) => line.startsWith('Environment="PATH='));
    assert.ok(pathLine, "installed systemd unit must include Environment=PATH");
    assert.ok(pathLine.includes(fakeBin), "systemd PATH must include custom BIN_DIR");
    assert.ok(pathLine.includes(dirname(process.execPath)), "systemd PATH must include Node binary dir");

    // Seed Omarchy plugin SVGs (both native non-prefixed and pi-prefixed) under both XDG_CONFIG_HOME
    // and $HOME/.config/omarchy/plugins (including a manifest-matched plugin and an unrelated plugin).
    const agentsAssets = join(fakeXdgConfig, "omarchy", "plugins", "omarchy.agents", "assets");
    mkdirSync(agentsAssets, { recursive: true });
    writeFileSync(join(agentsAssets, "claude.svg"), "<svg>native</svg>");
    writeFileSync(join(agentsAssets, "pi-claude.svg"), "<svg>pi</svg>");

    const homeManifestPlugin = join(fakeHome, ".config", "omarchy", "plugins", "custom-panel");
    const homeManifestAssets = join(homeManifestPlugin, "assets");
    mkdirSync(homeManifestAssets, { recursive: true });
    writeFileSync(join(homeManifestPlugin, "manifest.json"), JSON.stringify({ id: "user.agents", name: "AI Agents" }));
    writeFileSync(join(homeManifestAssets, "claude.svg"), "<svg>native-home</svg>");
    writeFileSync(join(homeManifestAssets, "pi-claude.svg"), "<svg>pi-home</svg>");

    const unrelatedPlugin = join(fakeHome, ".config", "omarchy", "plugins", "battery-status");
    const unrelatedAssets = join(unrelatedPlugin, "assets");
    mkdirSync(unrelatedAssets, { recursive: true });
    writeFileSync(join(unrelatedPlugin, "manifest.json"), JSON.stringify({ id: "user.battery", name: "Battery" }));
    writeFileSync(join(unrelatedAssets, "pi-unrelated.svg"), "<svg>keep</svg>");

    const homeStamp = join(fakeHome, ".local", "state", "pi-quota", "omarchy-assets-sync.json");
    mkdirSync(dirname(homeStamp), { recursive: true });
    writeFileSync(homeStamp, "{}");

    const uninstalled = spawnSync("bash", [join(repoRoot, "install.sh"), "--uninstall"], {
      encoding: "utf-8",
      env: { ...baseEnv, PI_QUOTA_PREFIX: fakePrefix },
    });
    assert.equal(uninstalled.status, 0, `uninstall failed: ${uninstalled.stdout}\n${uninstalled.stderr}`);
    assert.equal(existsSync(join(agentsAssets, "pi-claude.svg")), false, "--uninstall must remove pi-*.svg");
    assert.equal(existsSync(join(agentsAssets, "claude.svg")), true, "--uninstall must preserve non-prefixed SVGs");
    assert.equal(
      existsSync(join(homeManifestAssets, "pi-claude.svg")),
      false,
      "--uninstall must remove pi-*.svg from manifest-matched plugins under $HOME/.config/omarchy/plugins",
    );
    assert.equal(existsSync(join(homeManifestAssets, "claude.svg")), true, "--uninstall must preserve non-prefixed SVGs in $HOME plugin");
    assert.equal(existsSync(join(unrelatedAssets, "pi-unrelated.svg")), true, "--uninstall must never touch unrelated plugins");
    assert.equal(existsSync(homeStamp), false, "--uninstall must remove ~/.local/state/pi-quota/omarchy-assets-sync.json");
    assert.match(readFileSync(omarchyLog, "utf-8"), /-q omarchy\.agents refresh/);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("JD2-I02: rail-patch handles template literals with apostrophes and backup-less revert preserves inline comments", () => {
  // Template literal containing an apostrophe must not corrupt comment masking for subsequent commented-out allowlists.
  const templateSource = [
    "const hint = `don't touch // commented sections`;",
    "const nested = `user's ${`inner's ${'ok'}`} rail`;",
    '// const sections = ["commented", "out"];',
    'const sections = ["footer", "agents", "todo"].map((k) => k);',
    "",
  ].join("\n");
  const tpl = fixture(templateSource);
  const tplInspected = inspectRailPatch({ layoutPath: tpl.layoutPath });
  assert.equal(tplInspected.state, "unpatched");
  assert.deepEqual(tplInspected.sections, ["footer", "agents", "todo"]);

  const tplApplied = applyRailPatch({ layoutPath: tpl.layoutPath });
  assert.equal(tplApplied.ok, true);
  assert.deepEqual(inspectRailPatch({ layoutPath: tpl.layoutPath }).sections, ["footer", "agents", "todo", "quota"]);
  const tplReverted = revertRailPatch({ layoutPath: tpl.layoutPath });
  assert.equal(tplReverted.ok, true);
  assert.equal(readFileSync(tpl.layoutPath, "utf-8"), templateSource);

  // Backup-less revert with inline block comment between preceding comma and "quota".
  const commentBeforeQuota = fixture('const sections = ["footer", /* keep before */ "quota"];\n');
  const rev1 = revertRailPatch({ layoutPath: commentBeforeQuota.layoutPath });
  assert.equal(rev1.ok, true);
  assert.equal(rev1.state, "unpatched");
  const after1 = readFileSync(commentBeforeQuota.layoutPath, "utf-8");
  assert.ok(after1.includes("/* keep before */"), `comment before quota was deleted: ${after1}`);
  assert.deepEqual(inspectRailPatch({ layoutPath: commentBeforeQuota.layoutPath }).sections, ["footer"]);

  // Backup-less revert with line comment between preceding comma and "quota".
  const lineCommentBeforeQuota = fixture('const sections = [\n  "footer",\n  // keep line comment\n  "quota"\n];\n');
  const rev2 = revertRailPatch({ layoutPath: lineCommentBeforeQuota.layoutPath });
  assert.equal(rev2.ok, true);
  const after2 = readFileSync(lineCommentBeforeQuota.layoutPath, "utf-8");
  assert.ok(after2.includes("// keep line comment"), `line comment before quota was deleted: ${after2}`);
  assert.deepEqual(inspectRailPatch({ layoutPath: lineCommentBeforeQuota.layoutPath }).sections, ["footer"]);

  // Backup-less revert with leading "quota" followed by a comment after its trailing comma.
  const commentAfterComma = fixture('const sections = ["quota", /* keep after */ "footer"];\n');
  const rev3 = revertRailPatch({ layoutPath: commentAfterComma.layoutPath });
  assert.equal(rev3.ok, true);
  const after3 = readFileSync(commentAfterComma.layoutPath, "utf-8");
  assert.ok(after3.includes("/* keep after */"), `comment after leading comma was deleted: ${after3}`);
  assert.deepEqual(inspectRailPatch({ layoutPath: commentAfterComma.layoutPath }).sections, ["footer"]);

  // Backup-less revert with leading "quota" followed by a comment before its trailing comma.
  const commentBeforeComma = fixture('const sections = ["quota" /* keep mid */, "footer"];\n');
  const rev4 = revertRailPatch({ layoutPath: commentBeforeComma.layoutPath });
  assert.equal(rev4.ok, true);
  const after4 = readFileSync(commentBeforeComma.layoutPath, "utf-8");
  assert.ok(after4.includes("/* keep mid */"), `comment between quota and comma was deleted: ${after4}`);
  assert.deepEqual(inspectRailPatch({ layoutPath: commentBeforeComma.layoutPath }).sections, ["footer"]);
});

test("rail-patch CLI executes when invoked through a symlink and systemd service enforces hardening limits (P1-02, RES-012)", () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const realScript = join(repoRoot, "src", "gentle-pi", "rail-patch.js");
  const linkRoot = makeTempDir("pi-quota-rail-symlink-");
  const linkedPrefix = join(linkRoot, "prefix");
  symlinkSync(repoRoot, linkedPrefix);
  const linkedScript = join(linkedPrefix, "src", "gentle-pi", "rail-patch.js");

  const { dir, layoutPath } = fixture();
  const applyRes = spawnSync(process.execPath, [linkedScript, "--apply", "--dir", dir], { encoding: "utf-8" });
  assert.equal(applyRes.status, 0, `symlinked --apply failed: ${applyRes.stdout}\n${applyRes.stderr}`);
  assert.match(applyRes.stdout, /rail patch: patched/);
  assert.equal(inspectRailPatch({ layoutPath }).state, "patched");

  const revertRes = spawnSync(process.execPath, [linkedScript, "--revert", "--dir", dir], { encoding: "utf-8" });
  assert.equal(revertRes.status, 0, `symlinked --revert failed: ${revertRes.stdout}\n${revertRes.stderr}`);
  assert.match(revertRes.stdout, /rail patch: unpatched/);
  assert.equal(inspectRailPatch({ layoutPath }).state, "unpatched");

  // Also verify systemd unit hardening directives (RES-012) and KillMode=process (P4-2).
  const serviceText = readFileSync(join(repoRoot, "contrib", "systemd", "piquota-omarchy.service"), "utf-8");
  assert.match(serviceText, /^KillMode=process$/m);
  assert.match(serviceText, /^TimeoutStopSec=10$/m);
  assert.match(serviceText, /^NoNewPrivileges=yes$/m);
  assert.match(serviceText, /^MemoryMax=256M$/m);
  assert.match(serviceText, /^TasksMax=32$/m);
  assert.match(serviceText, /^Nice=10$/m);
});

test("L4-8, L4-13 & L4-15: rail-patch CLI validates --dir/--dir=, uses in-memory original rollback, and install.sh sets 0644 on service unit", () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const scriptPath = join(repoRoot, "src", "gentle-pi", "rail-patch.js");

  // L4-13: --dir=<path> works cleanly for apply and revert.
  const { dir, layoutPath } = fixture();
  const applyEq = spawnSync(process.execPath, [scriptPath, "--apply", `--dir=${dir}`], { encoding: "utf-8" });
  assert.equal(applyEq.status, 0, `--dir= apply failed: ${applyEq.stdout}\n${applyEq.stderr}`);
  assert.equal(inspectRailPatch({ layoutPath }).state, "patched");

  const revertEq = spawnSync(process.execPath, [scriptPath, "--revert", `--dir=${dir}`], { encoding: "utf-8" });
  assert.equal(revertEq.status, 0, `--dir= revert failed: ${revertEq.stdout}\n${revertEq.stderr}`);
  assert.equal(inspectRailPatch({ layoutPath }).state, "unpatched");

  // L4-13: missing --dir value exits 2 instead of silently targeting live gentle-pi.
  for (const badArgs of [["--apply", "--dir"], ["--apply", "--dir="], ["--dir", "--apply"]]) {
    const res = spawnSync(process.execPath, [scriptPath, ...badArgs], { encoding: "utf-8" });
    assert.equal(res.status, 2, `expected exit 2 for ${JSON.stringify(badArgs)}, got ${res.status}`);
    assert.match(res.stderr, /--dir requires a path value/);
  }

  // L4-8: verification-failure rollback restores in-memory original directly instead of re-reading backupPath.
  const railSource = readFileSync(scriptPath, "utf-8");
  assert.equal(
    railSource.includes("writeFileAtomically(layoutPath, readFileSync(backupPath"),
    false,
    "rollback must restore in-memory original instead of reading potentially stale/missing backupPath",
  );
  assert.ok(
    railSource.includes("writeFileAtomically(layoutPath, original, LAYOUT_WRITE_OPTIONS)"),
    "rollback must write in-memory original directly",
  );

  // L4-15: install.sh --omarchy-timer sets 0644 mode on installed systemd unit and leaves no temp files.
  if (process.platform !== "win32") {
    const sandbox = makeTempDir("pi-quota-install-mode-");
    const fakeHome = join(sandbox, "home");
    const fakeBin = join(sandbox, "bin");
    const fakeExt = join(sandbox, "ext");
    const fakePrefix = join(sandbox, "prefix");
    const fakeXdgConfig = join(sandbox, "xdg-config");
    const fakeTools = join(sandbox, "tools");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(fakeTools, { recursive: true });
    const fakeSystemctl = join(fakeTools, "systemctl");
    writeFileSync(fakeSystemctl, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(fakeSystemctl, 0o755);

    const installed = spawnSync("bash", [join(repoRoot, "install.sh"), "--copy", "--omarchy-timer"], {
      encoding: "utf-8",
      env: {
        ...process.env,
        HOME: fakeHome,
        XDG_CONFIG_HOME: fakeXdgConfig,
        PI_QUOTA_PREFIX: fakePrefix,
        PI_QUOTA_BIN_DIR: fakeBin,
        PI_QUOTA_EXT_DIR: fakeExt,
        PI_QUOTA_GENTLE_PI_DIR: join(sandbox, "no-gentle-pi"),
        PATH: `${fakeTools}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      },
    });
    assert.equal(installed.status, 0, `install failed: ${installed.stdout}\n${installed.stderr}`);
    const unitPath = join(fakeXdgConfig, "systemd", "user", "piquota-omarchy.service");
    assert.equal(statSync(unitPath).mode & 0o777, 0o644, "installed systemd service unit must be mode 0644");
  }
});
