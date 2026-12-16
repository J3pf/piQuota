/**
 * GitHub Actions monthly quota from the user's already-authenticated `gh` CLI.
 *
 * The GitHub token is never read by piQuota: requests are delegated to `gh api`,
 * which receives GH_TOKEN/GITHUB_TOKEN only through its child-process environment.
 * The provider has no Pi-store credential; the engine passes a non-secret descriptor
 * so normal provider bookkeeping can remain shared without fabricating a token.
 */

import { runCommandAsync as defaultRunCommand } from "../exec.js";
import { buildWindow, degradedResult, windowFromSeconds } from "../model.js";
import { redact } from "../http.js";

const FAMILY = "github-actions";
const LABEL = "GitHub Actions";
const SOURCE = "gh CLI";
const DEFAULT_ORG = "KoralisSoft";
const ALLOWANCES = { free: 2000, pro: 3000, team: 3000, enterprise_cloud: 50000 };
const MONTHLY_WINDOW_SECONDS = 30 * 24 * 60 * 60;

/** @param {unknown} value */
function record(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null;
}

/**
 * @param {string} path
 * @param {{ runCommand: typeof defaultRunCommand | typeof import("../exec.js").runCommand, timeoutMs: number, env: Record<string, string | undefined> }} options
 * @returns {Promise<{ ok: true, body: unknown } | { ok: false, error: string, notFound?: boolean }>}
 */
async function requestGhJson(path, options) {
  let result;
  try {
    result = await options.runCommand(
      "gh",
      ["api", "-H", "Accept: application/vnd.github+json", path],
      { timeoutMs: options.timeoutMs, env: options.env },
    );
  } catch (error) {
    return {
      ok: false,
      error: `GitHub Actions could not run the gh CLI: ${redact(error?.message ?? error)}. Install GitHub CLI from https://cli.github.com/ and try again.`,
    };
  }

  if (result?.status === null) {
    if (result.timedOut || /ETIMEDOUT|timed out|killed/i.test(result.error ?? "")) {
      return {
        ok: false,
        error: `GitHub Actions gh CLI timed out after ${options.timeoutMs}ms; retry or increase --timeout.`,
      };
    }
    return {
      ok: false,
      error: "GitHub Actions requires the gh CLI, but it is not installed or could not start; install it from https://cli.github.com/ and try again.",
    };
  }
  if (result?.status !== 0) {
    const detail = redact(result?.stderr || result?.error || `gh exited with status ${result?.status ?? "unknown"}`);
    const lower = detail.toLowerCase();
    if (/\b404\b|not found/.test(lower)) {
      return {
        ok: false,
        notFound: true,
        error: `GitHub organization was not found or your account cannot access it (${detail}); verify PI_QUOTA_GITHUB_ORG and your organization membership.`,
      };
    }
    if (/\b401\b|not logged|authentication|unauthorized/.test(lower)) {
      return {
        ok: false,
        error: `GitHub gh CLI is not authenticated (${detail}); run \`gh auth login\` and confirm \`gh auth status\` succeeds.`,
      };
    }
    if (/\b403\b|forbidden|resource not accessible/.test(lower)) {
      return {
        ok: false,
        error: `GitHub denied organization billing access (${detail}); run \`gh auth refresh -h github.com -s read:org,repo,workflow\` and verify you can view the organization's billing usage.`,
      };
    }
    return {
      ok: false,
      error: `GitHub Actions gh request failed (${detail}); check \`gh auth status\`, organization membership, and billing access.`,
    };
  }

  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  if (stdout.trim() === "") {
    return { ok: false, error: `GitHub Actions received an empty response for ${redact(path)}; verify gh access and retry.` };
  }
  try {
    return { ok: true, body: JSON.parse(stdout) };
  } catch {
    return { ok: false, error: `GitHub Actions received malformed JSON for ${redact(path)}; verify gh access and update piQuota if the API response changed.` };
  }
}

/**
 * Return the included-minute multiplier for a standard GitHub-hosted runner SKU,
 * or `null` for non-compute or billed larger-runner SKUs (which do not draw
 * from the monthly included-minutes allowance).
 *
 * Standard multipliers per GitHub Actions billing rules:
 *   - Standard Linux:   1x
 *   - Standard Windows: 2x
 *   - Standard macOS:   10x
 *
 * @param {unknown} sku
 * @returns {number | null}
 */
function standardRunnerMultiplier(sku) {
  if (typeof sku !== "string") return null;
  const normalized = sku.trim().toLowerCase();
  if (!normalized) return null;
  if (/(?:^|_|-)(?:storage|self[_-]?hosted|gpu|larger|large|xlarge|medium|custom)(?:$|_|-)/.test(normalized)) {
    return null;
  }
  const coreMatch = normalized.match(/(?:^|_|-)(\d+)[_-]?cores?(?:$|_|-)/);
  if (coreMatch && Number(coreMatch[1]) > 2) return null;
  if (normalized.includes("macos")) return 10;
  if (normalized.includes("windows")) return 2;
  if (normalized.includes("linux")) return 1;
  return null;
}

/**
 * Sum included-minute consumption across standard GitHub-hosted runners
 * (Linux 1x, Windows 2x, macOS 10x), excluding billed larger runners.
 *
 * @param {unknown[]} items
 * @param {"grossQuantity" | "quantity"} quantityField
 * @returns {{ total: number, count: number }}
 */
function sumIncludedMinutes(items, quantityField) {
  let total = 0;
  let count = 0;
  for (const item of items) {
    const row = record(item);
    if (!row) continue;
    const product = typeof row.product === "string" ? row.product.trim().toLowerCase() : "";
    const unitType = typeof row.unitType === "string" ? row.unitType.trim().toLowerCase() : "";
    if (product !== "actions" || unitType !== "minutes") continue;
    const multiplier = standardRunnerMultiplier(row.sku);
    if (multiplier === null) continue;
    const quantity = row[quantityField];
    if (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity < 0) continue;
    total += quantity * multiplier;
    count += 1;
  }
  return { total, count };
}

/**
 * @param {unknown} items
 * @param {string[]} repoFilter
 * @returns {Array<{ name: string, minutes: number }> | null}
 */
function repoAttributions(items, repoFilter) {
  if (!Array.isArray(items)) return null;
  const allowed = new Set(repoFilter);
  const totals = new Map();
  for (const item of items) {
    const row = record(item);
    if (!row) continue;
    const product = typeof row.product === "string" ? row.product.trim().toLowerCase() : "";
    const unitType = typeof row.unitType === "string" ? row.unitType.trim().toLowerCase() : "";
    if (product !== "actions" || unitType !== "minutes") continue;
    const multiplier = standardRunnerMultiplier(row.sku);
    if (multiplier === null) continue;
    if (typeof row.quantity !== "number" || !Number.isFinite(row.quantity) || row.quantity < 0) continue;
    if (typeof row.repositoryName !== "string" || row.repositoryName.trim() === "") continue;
    const name = redact(row.repositoryName.trim());
    if (repoFilter.length > 0 && !allowed.has(row.repositoryName.trim())) continue;
    totals.set(name, (totals.get(name) ?? 0) + row.quantity * multiplier);
  }
  return [...totals].map(([name, minutes]) => ({ name, minutes }))
    .sort((a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name));
}

/** @param {number} value */
function formatMinutes(value) {
  return String(Number.isInteger(value) ? value : Number(value.toFixed(2)));
}

/**
 * @param {number} now
 * @returns {{ at: string, inSeconds: number }}
 */
function nextMonthReset(now) {
  const current = new Date(now);
  const reset = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1));
  return { at: reset.toISOString(), inSeconds: Math.max(0, Math.round((reset.getTime() - now) / 1000)) };
}

/**
 * @param {string} org
 * @param {{
 *   now: number,
 *   env: Record<string, string | undefined>,
 *   overrideAllowance?: number,
 *   runCommand: typeof defaultRunCommand,
 *   timeoutMs: number,
 *   repoFilter: string[],
 * }} options
 * @returns {Promise<{
 *   ok: true,
 *   org: string,
 *   plan: string | null,
 *   allowance: number,
 *   usageTotal: number,
 *   usedPercent: number,
 *   remainingPercent: number,
 *   reset: { at: string, inSeconds: number },
 *   window: { id: string, label: string },
 *   note: string,
 * } | { ok: false, error: string }>}
 */
async function fetchOrgQuota(org, { now, env, overrideAllowance, runCommand, timeoutMs, repoFilter }) {
  const encodedOrg = encodeURIComponent(org);
  const current = new Date(now);
  const year = current.getUTCFullYear();
  const month = current.getUTCMonth() + 1;
  const fetchBillingPair = (basePath) =>
    Promise.all([
      requestGhJson(`${basePath}/settings/billing/usage/summary?product=Actions`, { runCommand, timeoutMs, env }),
      requestGhJson(`${basePath}/settings/billing/usage?year=${year}&month=${month}`, { runCommand, timeoutMs, env }),
    ]);

  let allowance;
  let plan = null;
  let summary;
  let detailed;

  if (overrideAllowance !== undefined) {
    allowance = overrideAllowance;
    [summary, detailed] = await fetchBillingPair(`/organizations/${encodedOrg}`);
    if (!summary.ok && summary.notFound) {
      const userBilling = await fetchBillingPair(`/users/${encodedOrg}`);
      if (userBilling[0].ok) {
        [summary, detailed] = userBilling;
      }
    }
  } else {
    // Speculatively parallelize `/orgs/<org>` with organization billing calls
    // so healthy organization lookups complete in a single round-trip.
    const [orgResp, orgSummary, orgDetailed] = await Promise.all([
      requestGhJson(`/orgs/${encodedOrg}`, { runCommand, timeoutMs, env }),
      requestGhJson(`/organizations/${encodedOrg}/settings/billing/usage/summary?product=Actions`, { runCommand, timeoutMs, env }),
      requestGhJson(`/organizations/${encodedOrg}/settings/billing/usage?year=${year}&month=${month}`, { runCommand, timeoutMs, env }),
    ]);

    let accountResp = orgResp;
    let isUser = false;
    if (!orgResp.ok) {
      // Only fall back to `/users/<org>` on a 404 Not Found; never double-spawn
      // on auth failures (401/403), rate limits, or timeouts.
      if (!orgResp.notFound) {
        return { ok: false, error: orgResp.error };
      }
      const userResp = await requestGhJson(`/users/${encodedOrg}`, { runCommand, timeoutMs, env });
      if (!userResp.ok) {
        return { ok: false, error: orgResp.error };
      }
      accountResp = userResp;
      isUser = true;
    }

    const organizationBody = record(accountResp.body);
    const rawPlan = record(organizationBody?.plan)?.name;
    const normalizedPlan = typeof rawPlan === "string" ? rawPlan.toLowerCase() : "";
    const planAllowance = ALLOWANCES[normalizedPlan];
    if (!planAllowance) {
      return { ok: false, error: `GitHub organization plan is missing or unsupported; set PI_QUOTA_GITHUB_ACTIONS_MINUTES to a positive monthly allowance (supported plans: free, pro, team, enterprise_cloud).` };
    }
    allowance = planAllowance;
    plan = normalizedPlan;

    if (isUser) {
      [summary, detailed] = await fetchBillingPair(`/users/${encodedOrg}`);
    } else {
      summary = orgSummary;
      detailed = orgDetailed;
    }
  }

  if (!summary.ok) return { ok: false, error: summary.error };
  const summaryBody = record(summary.body);
  if (!summaryBody || !Array.isArray(summaryBody.usageItems)) {
    return { ok: false, error: "GitHub Actions usage summary was empty or malformed; verify organization billing access and the GitHub API response shape." };
  }
  const usage = sumIncludedMinutes(summaryBody.usageItems, "grossQuantity");

  // Per-repo attribution is optional enrichment for `note`; degrade gracefully
  // when `/settings/billing/usage` fails or has an unexpected shape while summary succeeded.
  const detailedBody = detailed.ok ? record(detailed.body) : null;
  const attributions = detailedBody && Array.isArray(detailedBody.usageItems)
    ? (repoAttributions(detailedBody.usageItems, repoFilter) ?? [])
    : [];

  const usedPercent = Math.min(100, Math.max(0, Math.round((usage.total / allowance) * 100 * 100) / 100));
  const remainingPercent = Math.min(100, Math.max(0, Math.round((100 - usedPercent) * 100) / 100));
  const reset = nextMonthReset(now);
  const window = windowFromSeconds(MONTHLY_WINDOW_SECONDS);
  const left = Math.max(0, allowance - usage.total);
  const multipleReposExist = attributions.length > 1;
  const topRepos = repoFilter.length > 0 || multipleReposExist
    ? attributions.slice(0, 3).map(({ name, minutes }) => `${name} ${formatMinutes(minutes)}`)
    : [];
  const note = `${formatMinutes(usage.total)} of ${formatMinutes(allowance)} min used | ${formatMinutes(left)} left${topRepos.length ? ` · ${topRepos.join(" · ")}` : ""}`;

  return {
    ok: true,
    org,
    plan,
    allowance,
    usageTotal: usage.total,
    usedPercent,
    remainingPercent,
    reset,
    window,
    note,
  };
}

/**
 * @param {unknown} credential Unused; GitHub authentication belongs to the gh CLI.
 * @param {{
 *   now?: number,
 *   env?: Record<string, string | undefined>,
 *   timeoutMs?: number,
 *   runCommand?: typeof defaultRunCommand,
 * }} [options]
 * @returns {Promise<import("../model.js").QuotaResult>}
 */
export async function fetchQuota(credential, options = {}) {
  void credential;
  const now = options.now ?? Date.now();
  const env = options.env ?? process.env;
  const envOrgs = env.PI_QUOTA_GITHUB_ORG?.trim();
  const orgList = envOrgs
    ? envOrgs.split(",").map((s) => redact(s.trim())).filter(Boolean)
    : [DEFAULT_ORG];
  const orgs = orgList.length > 0 ? orgList : [DEFAULT_ORG];

  const primaryOrg = orgs.join(", ");
  const base = { family: FAMILY, label: LABEL, account: primaryOrg, plan: null, source: SOURCE };
  const fail = (error) => degradedResult({ ...base, error: redact(error), now });
  const runCommand = options.runCommand ?? defaultRunCommand;
  const timeoutMs = options.timeoutMs ?? 15_000;

  try {
    let overrideAllowance;
    const override = env.PI_QUOTA_GITHUB_ACTIONS_MINUTES;
    if (override !== undefined) {
      const numericOverride = Number(override);
      if (!Number.isFinite(numericOverride) || !Number.isInteger(numericOverride) || numericOverride <= 0) {
        return fail("PI_QUOTA_GITHUB_ACTIONS_MINUTES must be a positive finite integer; set it to a valid monthly minutes allowance.");
      }
      overrideAllowance = numericOverride;
    }

    const repoFilter = (env.PI_QUOTA_GITHUB_ACTIONS_REPOS ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);

    if (orgs.length === 1) {
      const org = orgs[0];
      const res = await fetchOrgQuota(org, { now, env, overrideAllowance, runCommand, timeoutMs, repoFilter });
      if (!res.ok) return fail(res.error);
      return {
        ...base,
        account: org,
        plan: res.plan,
        windows: [buildWindow({
          id: res.window.id,
          label: res.window.label,
          usedPercent: res.usedPercent,
          remainingPercent: res.remainingPercent,
          resetsAt: res.reset.at,
          resetsInSec: res.reset.inSeconds,
          windowSeconds: MONTHLY_WINDOW_SECONDS,
          note: res.note,
          now,
        })],
        error: null,
        ok: true,
        provenance: "cli-usage",
        updatedAt: new Date(now).toISOString(),
      };
    }

    const windows = [];
    const plans = [];
    const errors = [];
    const failedOrgs = [];
    const orgResults = await Promise.all(
      orgs.map((org) => fetchOrgQuota(org, { now, env, overrideAllowance, runCommand, timeoutMs, repoFilter })),
    );
    for (let i = 0; i < orgs.length; i++) {
      const org = orgs[i];
      const res = orgResults[i];
      if (!res.ok) {
        failedOrgs.push(org);
        errors.push(`${org}: ${res.error}`);
        continue;
      }
      if (res.plan) plans.push(res.plan);
      const windowId = windows.length === 0 ? "monthly" : `monthly-${org.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;
      windows.push(buildWindow({
        id: windowId,
        label: `${org} monthly`,
        usedPercent: res.usedPercent,
        remainingPercent: res.remainingPercent,
        resetsAt: res.reset.at,
        resetsInSec: res.reset.inSeconds,
        windowSeconds: MONTHLY_WINDOW_SECONDS,
        note: `${org}: ${res.note}`,
        now,
      }));
    }

    if (windows.length === 0) {
      return fail(errors.join("; "));
    }

    if (failedOrgs.length > 0) {
      const lastWindow = windows[windows.length - 1];
      lastWindow.note = `${lastWindow.note ?? ""} · failed: ${failedOrgs.join(", ")}`.trim();
    }

    const uniquePlans = Array.from(new Set(plans));
    const result = {
      ...base,
      account: orgs.join(", "),
      plan: uniquePlans.join(", ") || null,
      windows,
      error: null,
      ok: true,
      provenance: "cli-usage",
      updatedAt: new Date(now).toISOString(),
    };
    if (errors.length > 0) {
      result.note = redact(`partial failure: ${errors.join("; ")}`);
    }
    return result;
  } catch (error) {
    return fail(`GitHub Actions provider could not complete the gh CLI request; check gh installation, authentication, and organization billing access. ${redact(error?.message ?? error)}`);
  }
}
