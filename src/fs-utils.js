/**
 * Shared atomic filesystem write helper.
 *
 * Writes to a unique temporary file in the same directory using exclusive
 * creation (`flag: "wx"`), applies permissions best-effort, and atomically
 * renames into place. Any failed temporary file is cleaned up before rethrowing.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Atomically write text or binary content to `filePath`.
 *
 * @param {string} filePath
 * @param {string | Uint8Array} content
 * @param {{
 *   mode?: number,
 *   dirMode?: number,
 *   encoding?: BufferEncoding,
 *   dotfile?: boolean,
 * }} [options]
 */
export function writeFileAtomically(filePath, content, options = {}) {
  const mode = options.mode ?? 0o600;
  const dirMode = options.dirMode ?? 0o700;
  const dir = dirname(filePath);
  const nonce = randomBytes(6).toString("hex");
  const tmp = options.dotfile
    ? join(dir, `.${basename(filePath)}.${process.pid}.${Date.now()}.${nonce}.tmp`)
    : `${filePath}.${process.pid}.${Date.now()}.${nonce}.tmp`;

  try {
    mkdirSync(dir, { recursive: true, mode: dirMode });
    if (typeof content === "string") {
      writeFileSync(tmp, content, { flag: "wx", mode, encoding: options.encoding ?? "utf-8" });
    } else {
      writeFileSync(tmp, content, { flag: "wx", mode });
    }
    try {
      chmodSync(tmp, mode);
    } catch {
      // Best-effort in environments where chmod is not supported.
    }
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of failed temporary write.
    }
    throw error;
  }
}
