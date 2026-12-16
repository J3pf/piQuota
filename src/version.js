/**
 * Lightweight read-only package version lookup with zero internal module
 * dependencies so CLI fast-paths (`--version`, `--help`, `ingest`) avoid
 * loading the quota engine or provider graph.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_JSON_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");

/** @type {string | null} */
let cachedPackageVersion = null;

/**
 * Read the package version from `package.json` strictly read-only.
 *
 * @param {string} [fallback]
 * @returns {string}
 */
export function readPackageVersion(fallback = "0.0.0") {
  if (cachedPackageVersion !== null) return cachedPackageVersion;
  try {
    const raw = readFileSync(PACKAGE_JSON_PATH, { encoding: "utf-8", flag: "r" });
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === "string" && parsed.version.trim() !== "") {
      cachedPackageVersion = parsed.version.trim();
      return cachedPackageVersion;
    }
  } catch {
    // Fall back when package.json is unreadable.
  }
  return fallback;
}
