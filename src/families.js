/**
 * Canonical provider families, CLI aliases, and family selection helpers.
 *
 * Kept dependency-free so `bin/piquota.js` can parse arguments and serve warm
 * cache hits without eagerly loading the quota collection engine or providers.
 */

import { isTruthyFlag } from "./model.js";

/** Canonical family order used by every surface. */
export const FAMILIES = ["claude", "codex", "antigravity", "opencode-go", "github-actions"];

/** Complete set of canonical families including auto-enabled optional providers. */
export const ALL_FAMILIES = Object.freeze([...FAMILIES, "copilot", "openrouter"]);

/** Accepted positional aliases mapped to canonical family identifiers. */
export const FAMILY_ALIASES = {
  claude: "claude",
  anthropic: "claude",
  codex: "codex",
  "openai-codex": "codex",
  chatgpt: "codex",
  antigravity: "antigravity",
  google: "antigravity",
  agy: "antigravity",
  "opencode-go": "opencode-go",
  opencode: "opencode-go",
  go: "opencode-go",
  zen: "opencode-go",
  copilot: "copilot",
  "github-copilot": "copilot",
  openrouter: "openrouter",
  or: "openrouter",
  "github-actions": "github-actions",
  gh: "github-actions",
  actions: "github-actions",
};

/**
 * Return the ordered families enabled for a run.
 *
 * GitHub Actions joins a default family list only when the env flag is truthy.
 * A positional family selection sets `explicit` to record user consent directly,
 * independent of whether the requested array has been copied or transformed.
 *
 * @param {{ env?: Record<string, string | undefined>, requested?: string[], explicit?: boolean }} [input]
 * @returns {string[]}
 */
export function enabledFamilies(input = {}) {
  const env = input.env ?? process.env;
  const requested = input.requested;
  const families = requested ?? FAMILIES;
  const explicit = input.explicit ?? false;
  const includeGithubActions = isTruthyFlag(env.PI_QUOTA_GITHUB_ACTIONS) || explicit;
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const normalized = [];
  for (const raw of families) {
    const family = String(raw ?? "").trim().toLowerCase();
    if (!family || seen.has(family)) continue;
    if (family === "github-actions" && !includeGithubActions) continue;
    seen.add(family);
    normalized.push(family);
  }
  return normalized;
}

/**
 * Resolve positional CLI arguments into canonical families and unknown tokens.
 *
 * @param {string[]} positionals
 * @returns {{ families: string[], unknown: string[], explicit: boolean }}
 */
export function resolveFamilies(positionals) {
  /** @type {string[]} */
  const families = [];
  /** @type {string[]} */
  const unknown = [];
  for (const positional of positionals) {
    if (positional.toLowerCase() === "all") continue;
    const family = FAMILY_ALIASES[positional.toLowerCase()];
    if (!family) {
      unknown.push(positional);
      continue;
    }
    if (!families.includes(family)) families.push(family);
  }
  return { families, unknown, explicit: families.length > 0 };
}
