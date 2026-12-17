/**
 * Minimal timed JSON HTTP helpers.
 *
 * Every outbound request in this project goes through here so that timeouts,
 * redaction of secrets and error normalization stay in one place.
 */

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_OK_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Redact credential-looking substrings from arbitrary text before it can reach
 * a log, a terminal or an error message.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function redact(value) {
  let text = typeof value === "string" ? value : String(value ?? "");
  if (text.includes("@")) {
    text = text.replace(/(?<![\w.+-])[\w.+-]+@(?:[A-Za-z0-9_-]+\.)+[A-Za-z]{2,}/g, "<email>");
  }
  text = text.replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}\b/g, "<jwt>");
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, "$1<redacted>");
  text = text.replace(/\b(gh[pousr]_)[A-Za-z0-9_]+/g, "$1<redacted>");
  text = text.replace(/\b(github_pat_)[A-Za-z0-9_]+/g, "$1<redacted>");
  text = text.replace(/\b(GOCSPX-)[A-Za-z0-9_-]+/g, "$1<redacted>");
  text = text.replace(/\b(Fe26\.2\*)[A-Za-z0-9._~*-]+/g, "$1<redacted>");
  text = text.replace(/\b(ya29\.)[A-Za-z0-9._-]+/g, "$1<redacted>");
  text = text.replace(/\b(1\/\/)[A-Za-z0-9._/-]+/g, "$1<redacted>");
  text = text.replace(/\b(rt\.[\w.]{4})[A-Za-z0-9_-]+/g, "$1<redacted>");
  text = text.replace(/\b(st_)[A-Za-z0-9._-]{8,}/g, "$1<redacted>");
  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1<redacted>");
  text = text.replace(/\b((?:__Host-console_session|auth)=)[^;\s]+/gi, "$1<redacted>");
  return text;
}

/**
 * Cancel an unread response body so underlying HTTP keep-alive connections can
 * be returned to the pool instead of leaking sockets.
 *
 * @param {Response | { body?: { cancel?: () => Promise<unknown> } | null }} response
 */
function cancelResponseBody(response) {
  try {
    const promise = response?.body?.cancel?.();
    if (promise && typeof promise.catch === "function") {
      promise.catch(() => {});
    }
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Read a response body up to `maxBytes` UTF-8 bytes without buffering an
 * unbounded payload into memory.
 *
 * @param {Response | { body?: ReadableStream<Uint8Array> | null, text: () => Promise<string> }} response
 * @param {number} maxBytes
 * @param {{ discardOnTruncate?: boolean }} [options]
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
async function readBoundedText(response, maxBytes, options = {}) {
  const discardOnTruncate = options?.discardOnTruncate === true;
  const body = response?.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let totalBytes = 0;
    let truncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxBytes - totalBytes;
        if (value.byteLength > remaining) {
          if (!discardOnTruncate && remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be released or closed.
      }
    }
    if (truncated && discardOnTruncate) {
      return { text: "", truncated: true };
    }
    const text = totalBytes > 0 ? Buffer.concat(chunks, totalBytes).toString("utf-8") : "";
    return { text, truncated };
  }

  const raw = await response.text();
  if (Buffer.byteLength(raw, "utf-8") > maxBytes) {
    if (discardOnTruncate) {
      return { text: "", truncated: true };
    }
    return {
      text: Buffer.from(raw, "utf-8").subarray(0, maxBytes).toString("utf-8"),
      truncated: true,
    };
  }
  return { text: raw, truncated: false };
}

/**
 * @typedef {Object} HttpResult
 * @property {boolean} ok
 * @property {number} status
 * @property {unknown} [body]      Parsed JSON body when parsing succeeded.
 * @property {string} [text]       Raw body when JSON parsing failed or on error.
 * @property {string} [error]      Redacted, human-readable failure reason.
 * @property {boolean} [authError] True for 401/403, which callers surface as a
 *                                 "sign in again" degradation.
 */

/**
 * Perform one request and parse a JSON body.
 *
 * @param {string} url
 * @param {{
 *   method?: string,
 *   headers?: Record<string, string>,
 *   body?: string,
 *   timeoutMs?: number,
 *   fetchFn?: typeof fetch,
 * }} [options]
 * @returns {Promise<HttpResult>}
 */
export async function requestJson(url, options = {}) {
  const fetchFn = options.fetchFn ?? fetch;
  const controller = new AbortController();
  const rawTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutMs =
    typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs)
      ? Math.min(Math.max(1, Math.floor(rawTimeoutMs)), 2_147_483_647)
      : DEFAULT_TIMEOUT_MS;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(url, {
      method: options.method ?? "GET",
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
    });

    if (response.status === 401 || response.status === 403) {
      cancelResponseBody(response);
      return {
        ok: false,
        status: response.status,
        authError: true,
        error: `sign-in expired (HTTP ${response.status})`,
      };
    }

    if (response.status === 429) {
      cancelResponseBody(response);
      const rawHeader = response.headers?.get?.("retry-after")?.trim();
      let retrySec = null;
      if (rawHeader) {
        if (/^\d+$/.test(rawHeader)) {
          retrySec = Number(rawHeader);
        } else {
          const parsed = Date.parse(rawHeader);
          if (!Number.isNaN(parsed)) {
            retrySec = Math.max(0, Math.round((parsed - Date.now()) / 1000));
          }
        }
      }
      return {
        ok: false,
        status: 429,
        error: retrySec !== null
          ? `rate limited (HTTP 429); retry in ${retrySec}s`
          : "rate limited (HTTP 429); retry in a minute",
      };
    }

    if (!response.ok) {
      let detail = "";
      try {
        const { text: rawBody } = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
        detail = redact(rawBody).replace(/\s+/g, " ").trim().slice(0, 200);
      } catch {
        // Body is optional: the status alone is enough to report the failure.
      }
      return {
        ok: false,
        status: response.status,
        error: detail
          ? `HTTP ${response.status}: ${detail}`
          : `HTTP ${response.status}`,
      };
    }

    const { text: raw, truncated } = await readBoundedText(response, MAX_OK_BODY_BYTES, {
      discardOnTruncate: true,
    });
    if (truncated) {
      return {
        ok: false,
        status: response.status,
        error: "response body exceeded size limit",
      };
    }
    if (raw.trim() === "") {
      return { ok: true, status: response.status, body: null };
    }
    try {
      return { ok: true, status: response.status, body: JSON.parse(raw) };
    } catch {
      return {
        ok: false,
        status: response.status,
        text: redact(raw.slice(0, MAX_ERROR_BODY_BYTES + 256)).slice(0, MAX_ERROR_BODY_BYTES),
        error: "response was not valid JSON",
      };
    }
  } catch (error) {
    const name = /** @type {{ name?: string, message?: string }} */ (error)?.name;
    const message = /** @type {{ message?: string }} */ (error)?.message ?? String(error);
    const cause = /** @type {{ cause?: { code?: string, message?: string } }} */ (error)?.cause;
    const causeCode = cause?.code ?? cause?.message;
    const detail = causeCode && typeof causeCode === "string" && !message.includes(causeCode)
      ? `${message}: ${causeCode}`
      : message;
    const isTimeout = controller.signal.aborted || name === "AbortError" || name === "TimeoutError";
    return {
      ok: false,
      status: 0,
      error: isTimeout ? `timed out after ${timeoutMs}ms` : redact(detail),
    };
  } finally {
    clearTimeout(timeout);
  }
}
