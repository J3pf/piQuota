/**
 * Argument parsing for the piquota CLI.
 *
 * Deliberately small: this parser only owns the flags piquota itself
 * implements, and reports anything else as unknown.
 */

/** Maximum safe 32-bit signed delay for Node.js `setTimeout` / `setInterval` timers. */
export const MAX_TIMER_MS = 2_147_483_647;
export const MAX_WATCH_INTERVAL_SEC = Math.floor(MAX_TIMER_MS / 1000);

/**
 * @typedef {Object} ParsedArgs
 * @property {string[]} positionals
 * @property {boolean} json
 * @property {boolean} waybar
 * @property {boolean} compact
 * @property {boolean | undefined} color
 * @property {boolean} noCache
 * @property {boolean} noHistory
 * @property {boolean} noRefresh
 * @property {boolean} force
 * @property {boolean} explain
 * @property {boolean} help
 * @property {boolean} version
 * @property {boolean} status
 * @property {boolean} box
 * @property {boolean} syncOmarchy
 * @property {boolean} clearCache
 * @property {boolean} notify
 * @property {boolean} incidents
 * @property {boolean} all
 * @property {boolean} watch
 * @property {number | null} watchIntervalSec
 * @property {number} ttlMs
 * @property {number} timeoutMs
 * @property {string[]} unknown          Flags this parser does not own.
 * @property {string[]} raw              Original argv.
 */

const VALUE_FLAGS = new Set(["--ttl", "--timeout"]);

/**
 * Flags a subcommand consumes from the raw argv, collected here only so the parser
 * can tell a real typo apart from a flag that belongs to subcommands like `auth`.
 */
const SUBCOMMAND_VALUE_FLAGS = new Set(["--wait"]);

/** Boolean flags owned by a subcommand. */
const SUBCOMMAND_FLAGS = new Set(["--paste", "--no-browser", "--quiet", "-q"]);

/**
 * True when a token looks like an explicit numeric argument to `--watch`
 * (including invalid numeric tokens such as `0`, `-5`, `Infinity`, or `NaN`),
 * while leaving non-numeric positional family names (e.g. `claude`) and flags
 * (e.g. `--compact`, `-c`) untouched.
 *
 * @param {string | undefined} value
 * @returns {boolean}
 */
function isNumericWatchToken(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed === "") return false;
  return (
    /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed) ||
    /^[+-]?(?:infinity|nan)$/i.test(trimmed)
  );
}

/**
 * What to name in an "unknown flag" report.
 *
 * A bare flag is reported alone when nothing followed it or when what followed was
 * another flag: `--interval --fetch-ttl` must not claim that `--fetch-ttl` was the
 * value of `--interval`.
 *
 * @param {string} flag
 * @param {string | undefined} value
 * @returns {string[]}
 */
function flagWithValue(flag, value) {
  return value !== undefined && value.trim() !== "" && !value.startsWith("-") ? [flag, value] : [flag];
}

/**
 * @param {string[]} argv
 * @param {{ defaultTtlMs?: number, defaultTimeoutMs?: number, defaultWatchIntervalSec?: number }} [defaults]
 * @returns {ParsedArgs}
 */
export function parseArgs(argv, defaults = {}) {
  /** @type {ParsedArgs} */
  const parsed = {
    positionals: [],
    json: false,
    waybar: false,
    compact: false,
    color: undefined,
    noCache: false,
    noHistory: false,
    noRefresh: false,
    force: false,
    explain: false,
    help: false,
    version: false,
    status: false,
    box: false,
    syncOmarchy: false,
    clearCache: false,
    notify: false,
    incidents: false,
    all: false,
    watch: false,
    watchIntervalSec: null,
    ttlMs: defaults.defaultTtlMs ?? 60_000,
    timeoutMs: defaults.defaultTimeoutMs ?? 15_000,
    unknown: [],
    raw: [...argv],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (VALUE_FLAGS.has(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        parsed.unknown.push(arg);
        continue;
      }
      index += 1;
      const number = value.trim() === "" ? NaN : Number(value);
      if (!Number.isFinite(number) || number <= 0) {
        parsed.unknown.push(...flagWithValue(arg, value));
        continue;
      }
      if (arg === "--ttl") parsed.ttlMs = Math.min(MAX_TIMER_MS, number * 1000);
      if (arg === "--timeout") parsed.timeoutMs = Math.min(MAX_TIMER_MS, number);
      continue;
    }

    if (SUBCOMMAND_VALUE_FLAGS.has(arg)) {
      // The value is consumed here only so it cannot be mistaken for a
      // positional; the subcommand reads it from `raw` itself.
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        parsed.unknown.push(arg);
        continue;
      }
      index += 1;
      const number = value.trim() === "" ? NaN : Number(value);
      if (!Number.isFinite(number) || number <= 0) {
        parsed.unknown.push(...flagWithValue(arg, value));
        continue;
      }
      continue;
    }

    if (arg === "--watch") {
      const next = argv[index + 1];
      if (next !== undefined && next.trim() === "") {
        index += 1;
        parsed.unknown.push(arg);
        continue;
      }
      if (isNumericWatchToken(next)) {
        index += 1;
        const number = Number(next.trim());
        if (!Number.isFinite(number) || number <= 0) {
          parsed.unknown.push(arg, next);
          continue;
        }
        parsed.watch = true;
        parsed.watchIntervalSec = Math.min(MAX_WATCH_INTERVAL_SEC, number);
        continue;
      }
      parsed.watch = true;
      parsed.watchIntervalSec = defaults.defaultWatchIntervalSec ?? 30;
      continue;
    }

    switch (arg) {
      case "--json":
        parsed.json = true;
        break;
      case "--waybar":
        parsed.waybar = true;
        break;
      case "--compact":
      case "-c":
        parsed.compact = true;
        break;
      case "--no-color":
        parsed.color = false;
        break;
      case "--no-cache":
        parsed.noCache = true;
        break;
      case "--no-history":
        parsed.noHistory = true;
        break;
      case "--no-refresh":
        parsed.noRefresh = true;
        break;
      case "--force":
      case "--refresh":
        parsed.force = true;
        break;
      case "--explain":
        parsed.explain = true;
        break;
      case "--help":
      case "-h":
        parsed.help = true;
        break;
      case "--version":
      case "-v":
        parsed.version = true;
        break;
      case "--status":
        parsed.status = true;
        break;
      case "--box":
        parsed.box = true;
        break;
      case "--sync-omarchy":
        parsed.syncOmarchy = true;
        break;
      case "--clear-cache":
        parsed.clearCache = true;
        break;
      case "--notify":
        parsed.notify = true;
        break;
      case "--incidents":
        parsed.incidents = true;
        break;
      case "--all":
        parsed.all = true;
        break;
      default:
        // Owned by a subcommand, which reads it from `raw` itself.
        if (SUBCOMMAND_FLAGS.has(arg)) break;
        if (arg.startsWith("-")) parsed.unknown.push(arg);
        else parsed.positionals.push(arg);
    }
  }

  return parsed;
}
