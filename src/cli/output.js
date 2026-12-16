/**
 * CLI output and timing helpers.
 */

/**
 * @param {string} text
 */
export function out(text) {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

/**
 * @param {string} text
 */
export function err(text) {
  process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
}

const MAX_SLEEP_MS = 2_147_483_647;

/**
 * @param {number} seconds
 * @returns {Promise<void>}
 */
export function sleep(seconds) {
  const ms = Number.isFinite(seconds) && seconds > 0 ? Math.min(MAX_SLEEP_MS, Math.round(seconds * 1000)) : 0;
  return new Promise((resolve) => setTimeout(resolve, ms));
}
