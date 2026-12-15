/**
 * Gentle-pi subcommands: inspect, apply, or revert rail patch.
 */

import { runRailPatchAction } from "../../gentle-pi/rail-patch.js";
import { err, out } from "../output.js";

/**
 * @param {string} sub
 * @returns {number}
 */
export function runGentlePiCommand(sub) {
  return runRailPatchAction(sub, { out, err });
}
