/**
 * HTTP helper tests for `src/http.js` (`requestJson`, `redact`).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { redact, requestJson } from "../src/http.js";
import { makeFakeJwt } from "./helpers.mjs";

test("requestJson cancels response.body on HTTP 401, 403, and 429", async () => {
  for (const status of [401, 403, 429]) {
    let cancelled = false;
    const response = {
      ok: false,
      status,
      headers: new Headers(status === 429 ? { "retry-after": "30" } : {}),
      body: {
        cancel: async () => {
          cancelled = true;
        },
      },
      text: async () => {
        throw new Error("body should not be buffered on 401/403/429");
      },
    };
    const res = await requestJson("https://example.invalid/auth", {
      fetchFn: async () => /** @type {any} */ (response),
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, status);
    assert.equal(cancelled, true, `response.body.cancel() must be called on HTTP ${status}`);
  }
});

test("requestJson caps error body streaming at 16 KB and cancels oversized streams early", async () => {
  const jwt = makeFakeJwt({ sub: "secret-in-error" });
  let chunksPulled = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled === 1) {
        controller.enqueue(new TextEncoder().encode(`prefix ${jwt} ` + "x".repeat(4096)));
      } else {
        controller.enqueue(new Uint8Array(8192).fill(65));
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  const res = await requestJson("https://example.invalid/500", {
    fetchFn: async () => new Response(stream, { status: 500 }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 500);
  assert.equal(cancelled, true, "oversized error stream must be cancelled at 16 KB cap");
  assert.ok(chunksPulled <= 4, `expected bounded chunk reads, pulled ${chunksPulled}`);
  assert.equal((res.error ?? "").includes("eyJ"), false);
  assert.match(res.error ?? "", /<jwt>/);
});

test("requestJson caps 200 OK body streaming at 2 MB", async () => {
  let cancelled = false;
  const chunk = new Uint8Array(256 * 1024).fill(97);
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });

  const res = await requestJson("https://example.invalid/huge", {
    fetchFn: async () => new Response(stream, { status: 200 }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 200);
  assert.equal(cancelled, true);
  assert.match(res.error ?? "", /size limit/i);
});

test("requestJson treats TimeoutError and aborted signal as timeout", async () => {
  const timeoutErrResult = await requestJson("https://example.invalid/timeout-error", {
    timeoutMs: 500,
    fetchFn: async () => {
      const err = new Error("The operation timed out");
      err.name = "TimeoutError";
      throw err;
    },
  });
  assert.equal(timeoutErrResult.ok, false);
  assert.equal(timeoutErrResult.error, "timed out after 500ms");

  const abortedSignalResult = await requestJson("https://example.invalid/aborted-generic", {
    timeoutMs: 25,
    fetchFn: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new TypeError("terminated"));
        });
      }),
  });
  assert.equal(abortedSignalResult.ok, false);
  assert.equal(abortedSignalResult.error, "timed out after 25ms");
});

test("redact email regex is linear-time on pathological non-email input and redacts real emails", () => {
  assert.equal(redact("contact alice.smith+tag@sub.example.co.uk now"), "contact <email> now");
  assert.equal(redact("a@b@c.com"), "a@<email>");

  const start = Date.now();
  const longNoAt = "a".repeat(120_000);
  assert.equal(redact(longNoAt), longNoAt);
  const longWithAt = "a".repeat(80_000) + "@no-dot-host";
  assert.equal(redact(longWithAt), longWithAt);
  const longDots = "user@" + "a.".repeat(25_000) + "!";
  assert.equal(redact(longDots), longDots);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 500, `redact() took ${elapsed}ms on large inputs (possible catastrophic backtracking)`);
});

test("P2-5: requestJson slices non-JSON 200 OK body before redact without leaking boundary secrets", async () => {
  const secret = "sk-ant-oat01-BOUNDARYSECRETVALUE12345";
  const prefix = "x".repeat(16 * 1024 - 10);
  // Nearly 2 MB non-JSON HTML/text payload with a secret straddling 16 KB.
  const hugeNonJson = `${prefix} ${secret} ${"y".repeat(1_500_000)}`;

  const start = Date.now();
  const res = await requestJson("https://example.invalid/huge-html", {
    fetchFn: async () => new Response(hugeNonJson, { status: 200 }),
  });
  const elapsed = Date.now() - start;

  assert.equal(res.ok, false);
  assert.equal(res.status, 200);
  assert.equal(res.error, "response was not valid JSON");
  assert.ok((res.text ?? "").length <= 16 * 1024);
  assert.equal((res.text ?? "").includes("BOUNDARYSECRETVALUE12345"), false);
  assert.ok(elapsed < 500, `expected fast pre-sliced redact on 1.5MB non-JSON body, took ${elapsed}ms`);
});
