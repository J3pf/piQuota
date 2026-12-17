/**
 * Atomic writer for Omarchy agent usage records.
 *
 * This is the one place piQuota writes outside its own cache and state
 * directories, and it is opt-in (`piquota omarchy`). It only ever creates or
 * removes files named `pi-<family>.json` in Omarchy's usage directory, so
 * Omarchy's own `claude.json` / `codex.json` records are never touched.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveStateDir, writeFileAtomically } from "../fs-utils.js";
import { isPiRecordId, RECORD_PREFIX } from "./record.js";

const ASSET_SYNC_STAMP_VERSION = 1;
const AGENT_PLUGIN_DIR_RE = /^(?:(?:[a-z0-9_-]+\.)?agents|(?:[a-z0-9_-]+\.)?quota)$/i;
const AGENT_MANIFEST_ID_RE = /^(?:(?:[a-z0-9_-]+\.)?agents|(?:[a-z0-9_-]+\.)?quota)$/i;
const AGENT_MANIFEST_NAME_RE = /^(?:(?:ai|omarchy)\s+)?(?:agents|quota)$/i;

/**
 * `PI_QUOTA_OMARCHY_DIR` wins; otherwise Omarchy's own location under
 * `$XDG_STATE_HOME` (default `~/.local/state`). An explicit `options.home`
 * takes precedence over ambient `process.env.XDG_STATE_HOME`.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {string}
 */
export function resolveOmarchyDir(options = {}) {
  const env = options.env ?? process.env;
  if (env.PI_QUOTA_OMARCHY_DIR) return env.PI_QUOTA_OMARCHY_DIR;
  const explicitXdg = options.env && options.env !== process.env ? options.env.XDG_STATE_HOME : undefined;
  const state =
    explicitXdg ||
    (options.home
      ? join(options.home, ".local", "state")
      : env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"));
  return join(state, "omarchy", "agents", "usage");
}

/**
 * Resolve the piQuota state stamp path used to short-circuit steady-state SVG syncs.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {string}
 */
function resolveAssetSyncStampPath(options = {}) {
  return join(resolveStateDir(options), "omarchy-assets-sync.json");
}

/**
 * Mask volatile fetch timestamps on an Omarchy record so equality comparison
 * detects genuine quota/status changes without rewriting unchanged snapshots.
 *
 * @param {Record<string, unknown>} rec
 * @returns {Record<string, unknown>}
 */
function normalizeRecordForComparison(rec) {
  const normalized = {
    ...rec,
    updatedAt: "",
    limitsFetchedAt: 0,
  };
  if (Array.isArray(rec.accounts)) {
    normalized.accounts = rec.accounts.map((acct) =>
      acct && typeof acct === "object" && !Array.isArray(acct)
        ? { ...acct, fetchedAt: 0 }
        : acct,
    );
  }
  return normalized;
}

/**
 * Compare two serialized Omarchy records ignoring volatile fetch timestamps
 * (`updatedAt`, `limitsFetchedAt`, and `accounts[].fetchedAt`) so identical
 * quota snapshots do not trigger redundant disk writes and `inotify` reloads.
 *
 * @param {string} existingRaw
 * @param {Record<string, unknown>} nextRecord
 * @returns {boolean}
 */
function recordsEqualIgnoringTimestamp(existingRaw, nextRecord) {
  try {
    const existing = JSON.parse(existingRaw);
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) return false;
    return (
      JSON.stringify(normalizeRecordForComparison(existing)) ===
      JSON.stringify(normalizeRecordForComparison(nextRecord))
    );
  } catch {
    return false;
  }
}

/**
 * @param {string} dir
 * @param {string} id
 * @param {Record<string, unknown>} record
 * @returns {{ path: string, created: boolean }}
 */
function writeRecord(dir, id, record) {
  const target = join(dir, `${id}.json`);
  const content = `${JSON.stringify(record)}\n`;
  let existed = false;
  try {
    const existingRaw = readFileSync(target, "utf-8");
    existed = true;
    if (existingRaw === content || recordsEqualIgnoringTimestamp(existingRaw, record)) {
      return { path: target, created: false };
    }
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error)?.code !== "ENOENT") {
      existed = existsSync(target);
    }
  }
  // The dot-prefixed temp name does not end in `.json`, so Omarchy's `*.json`
  // watcher never sees a half-written file.
  writeFileAtomically(target, content, { mode: 0o644, dirMode: 0o755, dotfile: true });
  return { path: target, created: !existed };
}

/** @type {{ assetsSrc: string, svgSignature: string, assets: Array<{ file: string, buf: Buffer }>, hash: string } | null} */
let cachedSvgBundle = null;

/**
 * Build a lightweight stat signature (`name:mtimeMs:size`) for every bundled
 * `.svg` file so in-place icon edits invalidate the sync stamp even in fresh
 * one-shot CLI invocations where `cachedSvgBundle` starts empty.
 *
 * @param {string} assetsSrc
 * @returns {string}
 */
function computeBundledSvgSignature(assetsSrc) {
  try {
    const files = readdirSync(assetsSrc)
      .filter((file) => file.endsWith(".svg"))
      .sort();
    const parts = [];
    for (const file of files) {
      const st = statSync(join(assetsSrc, file));
      parts.push(`${file}:${st.mtimeMs}:${st.size}`);
    }
    return parts.join("|");
  } catch {
    return "";
  }
}

/**
 * Build a stat signature for `manifest.json` across every candidate entry under
 * `pluginsDir` so editing or adding `manifest.json` inside a pre-existing
 * directory invalidates the sync stamp.
 *
 * @param {string} pluginsDir
 * @returns {string}
 */
function computePluginManifestsSignature(pluginsDir) {
  try {
    const entries = readdirSync(pluginsDir).sort();
    const parts = [];
    for (const name of entries) {
      const manifestPath = join(pluginsDir, name, "manifest.json");
      try {
        const st = statSync(manifestPath);
        parts.push(`${name}:${st.mtimeMs}:${st.size}`);
      } catch {
        parts.push(`${name}:missing`);
      }
    }
    return parts.join("|");
  } catch {
    return "";
  }
}

/**
 * Load bundled SVG assets from `assetsSrc` (default `src/omarchy/assets/`),
 * memoized per process while its file stat signature remains unchanged.
 *
 * @param {string} assetsSrc
 * @param {string} svgSignature
 * @returns {{ assets: Array<{ file: string, buf: Buffer }>, hash: string }}
 */
function loadBundledSvgAssets(assetsSrc, svgSignature) {
  if (
    cachedSvgBundle &&
    cachedSvgBundle.assetsSrc === assetsSrc &&
    cachedSvgBundle.svgSignature === svgSignature
  ) {
    return cachedSvgBundle;
  }
  const entries = [];
  const hasher = createHash("sha256");
  try {
    const files = readdirSync(assetsSrc)
      .filter((file) => file.endsWith(".svg"))
      .sort();
    for (const file of files) {
      const buf = readFileSync(join(assetsSrc, file));
      entries.push({ file, buf });
      hasher.update(file);
      hasher.update("\0");
      hasher.update(buf);
      hasher.update("\0");
    }
    const bundle = { assetsSrc, svgSignature, assets: entries, hash: hasher.digest("hex") };
    if (entries.length > 0) cachedSvgBundle = bundle;
    return bundle;
  } catch {
    return { assets: [], hash: "" };
  }
}

/**
 * Atomically create an additive-only asset via `flag: "wx"`, ensuring existing
 * Omarchy plugin icons are never overwritten (no check-then-rename TOCTOU).
 *
 * @param {Buffer} srcBuf
 * @param {string} dstPath
 * @returns {{ written: boolean, error?: unknown }}
 */
function writeAdditiveExclusive(srcBuf, dstPath) {
  const tmpPath = join(
    dirname(dstPath),
    `.${basename(dstPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let createdTmp = false;
  try {
    writeFileSync(tmpPath, srcBuf, { flag: "wx", mode: 0o644 });
    createdTmp = true;
    try {
      linkSync(tmpPath, dstPath);
      return { written: true };
    } catch (linkError) {
      const code = /** @type {{ code?: string }} */ (linkError)?.code;
      if (code === "EEXIST") {
        return { written: false };
      }
      if (code === "EPERM" || code === "EXDEV" || code === "ENOSYS" || code === "ENOTSUP") {
        // Fallback for filesystems that do not support hard links (e.g., FAT/9P/some FUSE mounts).
        try {
          writeFileSync(dstPath, srcBuf, { flag: "wx", mode: 0o644 });
          return { written: true };
        } catch (wxError) {
          if (/** @type {{ code?: string }} */ (wxError)?.code === "EEXIST") {
            return { written: false };
          }
          try {
            unlinkSync(dstPath);
          } catch {}
          return { written: false, error: wxError };
        }
      }
      return { written: false, error: linkError };
    }
  } catch (error) {
    return { written: false, error };
  } finally {
    if (createdTmp) {
      try {
        unlinkSync(tmpPath);
      } catch {}
    }
  }
}

/**
 * Copy a buffer only if the target does not exist or its content differs.
 * This is critical when writing to directories watched by inotify, such as
 * Omarchy's plugins directory, where redundant writes trigger full shell reloads.
 *
 * @param {Buffer} srcBuf
 * @param {string} dstPath
 * @returns {{ written: boolean, error?: unknown }} Whether the file was written.
 */
function writeBufferIfChanged(srcBuf, dstPath) {
  try {
    try {
      const dstStat = statSync(dstPath);
      if (dstStat.size === srcBuf.length) {
        const dstBuf = readFileSync(dstPath);
        if (srcBuf.equals(dstBuf)) return { written: false };
      }
    } catch {}
    writeFileAtomically(dstPath, srcBuf, { mode: 0o644, dirMode: 0o755, dotfile: true });
    return { written: true };
  } catch (error) {
    return { written: false, error };
  }
}

/**
 * Verify that an Omarchy plugin directory actually targets the Agents/Quota
 * plugin rather than unrelated plugins such as `battery-status`, `system-stats`,
 * or `git-status`.
 *
 * @param {string} pluginName
 * @param {string} manifestPath
 * @returns {boolean}
 */
function isOmarchyAgentsPlugin(pluginName, manifestPath) {
  let raw;
  try {
    raw = readFileSync(manifestPath, { encoding: "utf-8", flag: "r" });
  } catch {
    return false;
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return false;
  }
  const id = typeof manifest.id === "string" ? manifest.id.trim() : "";
  if (id) {
    return AGENT_MANIFEST_ID_RE.test(id);
  }
  const name = typeof manifest.name === "string" ? manifest.name.trim() : "";
  if (name && AGENT_MANIFEST_NAME_RE.test(name)) {
    return true;
  }
  return AGENT_PLUGIN_DIR_RE.test(pluginName);
}

/**
 * Return true when the persisted asset-sync fingerprint still matches the live
 * plugins directory, bundled SVG directory, and every synced plugin's assets.
 *
 * @param {string} stampPath
 * @param {string} pluginsDir
 * @param {number} pluginsDirMtimeMs
 * @param {string} assetsSrc
 * @param {number} bundledDirMtimeMs
 * @param {string} bundledSvgSignature
 * @param {string} manifestsSignature
 * @returns {boolean}
 */
function isAssetSyncStampFresh(
  stampPath,
  pluginsDir,
  pluginsDirMtimeMs,
  assetsSrc,
  bundledDirMtimeMs,
  bundledSvgSignature,
  manifestsSignature,
) {
  let raw;
  try {
    raw = readFileSync(stampPath, { encoding: "utf-8", flag: "r" });
  } catch {
    return false;
  }
  let stamp;
  try {
    stamp = JSON.parse(raw);
  } catch {
    return false;
  }
  if (
    !stamp ||
    typeof stamp !== "object" ||
    stamp.version !== ASSET_SYNC_STAMP_VERSION ||
    stamp.pluginsDir !== pluginsDir ||
    stamp.pluginsDirMtimeMs !== pluginsDirMtimeMs ||
    stamp.bundledDir !== assetsSrc ||
    stamp.bundledDirMtimeMs !== bundledDirMtimeMs ||
    typeof stamp.bundledSvgSignature !== "string" ||
    stamp.bundledSvgSignature !== bundledSvgSignature ||
    typeof stamp.manifestsSignature !== "string" ||
    stamp.manifestsSignature !== manifestsSignature ||
    typeof stamp.bundledHash !== "string" ||
    !stamp.bundledHash ||
    !Array.isArray(stamp.targets)
  ) {
    return false;
  }
  if (cachedSvgBundle && cachedSvgBundle.assetsSrc === assetsSrc && stamp.bundledHash !== cachedSvgBundle.hash) {
    return false;
  }
  for (const target of stamp.targets) {
    if (
      !target ||
      typeof target.assetsDir !== "string" ||
      typeof target.assetsMtimeMs !== "number" ||
      !Array.isArray(target.expectedFiles)
    ) {
      return false;
    }
    try {
      const assetsStat = statSync(target.assetsDir);
      if (assetsStat.mtimeMs !== target.assetsMtimeMs) return false;
      const existing = new Set(readdirSync(target.assetsDir));
      for (const expected of target.expectedFiles) {
        if (!existing.has(expected)) return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Synchronize provider SVG icons into Omarchy's Agents plugin assets directories if present.
 *
 * Uses a lightweight fingerprint file under `~/.local/state/pi-quota/` so
 * steady-state ticks skip redundant SVG reads while still detecting newly
 * installed plugins, deleted icons, manifest changes, or bundled icon updates.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string, assetsDir?: string }} [options]
 * @returns {string[]} Paths of written assets.
 */
export function syncOmarchyAssets(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? (env.HOME || homedir());
  const explicitXdgConfig = options.env && options.env !== process.env ? options.env.XDG_CONFIG_HOME : undefined;
  const configBase =
    explicitXdgConfig ||
    (options.home ? join(options.home, ".config") : env.XDG_CONFIG_HOME || join(home, ".config"));
  const pluginsDir = join(configBase, "omarchy", "plugins");
  let pluginsDirStat;
  try {
    pluginsDirStat = statSync(pluginsDir);
    if (!pluginsDirStat.isDirectory()) return [];
  } catch {
    return [];
  }

  const assetsSrc = options.assetsDir ?? fileURLToPath(new URL("assets", import.meta.url));
  let assetsSrcStat;
  try {
    assetsSrcStat = statSync(assetsSrc);
    if (!assetsSrcStat.isDirectory()) return [];
  } catch {
    return [];
  }

  const bundledSvgSignature = computeBundledSvgSignature(assetsSrc);
  const manifestsSignature = computePluginManifestsSignature(pluginsDir);
  const stampPath = resolveAssetSyncStampPath(options);
  if (
    isAssetSyncStampFresh(
      stampPath,
      pluginsDir,
      pluginsDirStat.mtimeMs,
      assetsSrc,
      assetsSrcStat.mtimeMs,
      bundledSvgSignature,
      manifestsSignature,
    )
  ) {
    return [];
  }

  const { assets: svgAssets, hash: bundledHash } = loadBundledSvgAssets(assetsSrc, bundledSvgSignature);
  if (svgAssets.length === 0) return [];

  const expectedFiles = svgAssets.map(({ file }) => `pi-${file}`);
  const copied = [];
  const targets = [];
  let hadError = false;
  /** @type {string[]} */
  let pluginNames = [];
  try {
    pluginNames = readdirSync(pluginsDir).sort();
  } catch {
    hadError = true;
  }

  for (const plugin of pluginNames) {
    try {
      const pluginDir = join(pluginsDir, plugin);
      const manifestPath = join(pluginDir, "manifest.json");
      if (!isOmarchyAgentsPlugin(plugin, manifestPath)) continue;
      const targetAssetsDir = join(pluginDir, "assets");
      if (!existsSync(targetAssetsDir)) {
        mkdirSync(targetAssetsDir, { recursive: true });
      }

      let pluginHadError = false;
      for (const { file, buf } of svgAssets) {
        const dstPath = join(targetAssetsDir, file);
        const piDstPath = join(targetAssetsDir, `pi-${file}`);
        // Non-prefixed SVGs are strictly additive-only via atomic `flag: "wx"` so Omarchy's own icons are never overwritten.
        const additive = writeAdditiveExclusive(buf, dstPath);
        if (additive.written) copied.push(dstPath);
        if (additive.error) {
          pluginHadError = true;
          hadError = true;
        }
        const prefixed = writeBufferIfChanged(buf, piDstPath);
        if (prefixed.written) copied.push(piDstPath);
        if (prefixed.error) {
          pluginHadError = true;
          hadError = true;
        }
      }

      if (!pluginHadError) {
        const assetsStat = statSync(targetAssetsDir);
        targets.push({
          pluginDir,
          assetsDir: targetAssetsDir,
          assetsMtimeMs: assetsStat.mtimeMs,
          expectedFiles,
        });
      }
    } catch {
      hadError = true;
    }
  }

  if (!hadError) {
    try {
      const finalPluginsStat = statSync(pluginsDir);
      writeFileAtomically(
        stampPath,
        JSON.stringify({
          version: ASSET_SYNC_STAMP_VERSION,
          pluginsDir,
          pluginsDirMtimeMs: finalPluginsStat.mtimeMs,
          bundledDir: assetsSrc,
          bundledDirMtimeMs: assetsSrcStat.mtimeMs,
          bundledSvgSignature,
          manifestsSignature,
          bundledHash,
          targets,
        }),
        { mode: 0o600, dirMode: 0o700 },
      );
    } catch {
      // Best-effort fingerprint cache; never fail asset sync if state dir is read-only.
    }
  }

  return copied;
}

/**
 * Best-effort notification to the running Omarchy shell (`omarchy.agents`) so
 * newly created or deleted `pi-*.json` files are discovered immediately without
 * waiting for the 15-minute `refreshIntervalSec` rescan timer.
 */
function notifyOmarchyShell() {
  try {
    const child = spawn("omarchy-shell", ["-q", "omarchy.agents", "refresh"], {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

/**
 * Write the given records and optionally remove stale `pi-*.json` files whose
 * provider is no longer present.
 *
 * @param {Array<{ id: string, record: Record<string, unknown> }>} records
 * @param {{
 *   dir?: string,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   prune?: boolean,
 *   notify?: boolean,
 *   notifyFn?: (info: { dir: string, created: string[], removed: string[] }) => void,
 * }} [options]
 * @returns {{ dir: string, written: string[], created: string[], removed: string[] }}
 */
export function publishRecords(records, options = {}) {
  const env = options.env ?? process.env;
  const dir = options.dir ?? resolveOmarchyDir(options);
  const validRecords = Array.isArray(records) ? records.filter((entry) => entry && isPiRecordId(entry.id)) : [];

  if (validRecords.length === 0 && options.prune === false) {
    return { dir, written: [], created: [], removed: [] };
  }

  mkdirSync(dir, { recursive: true });

  const written = [];
  const created = [];
  for (const { id, record } of validRecords) {
    const outcome = writeRecord(dir, id, record);
    written.push(outcome.path);
    if (outcome.created) created.push(outcome.path);
  }

  const removed = [];
  if (options.prune !== false) {
    const keep = new Set(validRecords.map(({ id }) => `${id}.json`));
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(RECORD_PREFIX) || !name.endsWith(".json")) continue;
      if (!isPiRecordId(name.slice(0, -".json".length)) || keep.has(name)) continue;
      rmSync(join(dir, name), { force: true });
      removed.push(join(dir, name));
    }
  }

  const redirectedWithoutHome = Boolean((options.dir || env.PI_QUOTA_OMARCHY_DIR) && !options.home);
  if (options.prune !== false && !redirectedWithoutHome) {
    syncOmarchyAssets(options);
  }

  if (created.length > 0 || removed.length > 0) {
    if (typeof options.notifyFn === "function") {
      try {
        options.notifyFn({ dir, created, removed });
      } catch {}
    } else if (options.notify === true) {
      notifyOmarchyShell();
    }
  }

  return { dir, written, created, removed };
}
