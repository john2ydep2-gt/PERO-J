/**
 * Tests for indexer/src/reorg.js
 *
 * Covers:
 *  - fetchLedgerHashes timeout (AbortSignal.timeout)
 *  - HTTP 502 non-ok response
 *  - JSON-RPC -32600 ledger-out-of-retention (LedgerPrunedError)
 *  - Successful hash fetch
 *  - Jittered delay helper
 *  - detectReorg fork detection
 *  - detectReorg with LedgerPrunedError returns null (graceful skip)
 */

import { describe, it, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  fetchLedgerHashes,
  detectReorg,
  jitteredDelay,
  LedgerPrunedError,
  HttpError,
} from "../src/reorg.js";

// ── fetch mock helpers ─────────────────────────────────────────────────────────

/**
 * Replace the global `fetch` with a mock that returns the given responses in
 * order. Each response is either:
 *   - { ok: true, json: object }     → successful HTTP + JSON body
 *   - { ok: false, status, text }    → non-2xx HTTP response
 *   - { throw: Error }               → fetch() itself throws (timeout / network)
 *
 * Returns the mock function so callers can inspect call counts.
 */
function mockFetch(responses) {
  const queue = [...responses];
  const mockFn = mock.fn(async () => {
    const spec = queue.shift();
    if (!spec) {
      throw new Error("mockFetch: no more responses queued");
    }
    if (spec.throw) {
      throw spec.throw;
    }
    if (!spec.ok) {
      return {
        ok: false,
        status: spec.status ?? 502,
        statusText: spec.statusText ?? "Bad Gateway",
        json: () => Promise.reject(new SyntaxError("not JSON")),
      };
    }
    const body = spec.json;
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: () => Promise.resolve(body),
    };
  });

  globalThis.fetch = mockFn;
  return mockFn;
}

function restoreFetch() {
  delete globalThis.fetch;
}

// Shared no-sleep option to keep tests fast.
const noRetryOpts = { maxRetries: 0, timeoutMs: 100 };
const fastRetryOpts = { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0, timeoutMs: 100 };

afterEach(() => {
  restoreFetch();
  mock.restoreAll();
});

// ── jitteredDelay ──────────────────────────────────────────────────────────────

describe("jitteredDelay()", () => {
  it("returns a positive number", () => {
    const d = jitteredDelay(0);
    assert.ok(d > 0, `expected positive delay, got ${d}`);
  });

  it("grows with attempt number (on average)", () => {
    // Run several samples to smooth out jitter.
    const avg = (attempt) =>
      Array.from({ length: 100 }, () => jitteredDelay(attempt)).reduce((a, b) => a + b, 0) / 100;

    assert.ok(avg(1) > avg(0), "attempt 1 should average higher than attempt 0");
    assert.ok(avg(2) > avg(1), "attempt 2 should average higher than attempt 1");
  });

  it("never exceeds maxMs", () => {
    for (let i = 0; i < 100; i++) {
      const d = jitteredDelay(10, 200, 1000);
      assert.ok(d <= 1000, `delay ${d} exceeded maxMs 1000`);
    }
  });
});

// ── fetchLedgerHashes — timeout ────────────────────────────────────────────────

describe("fetchLedgerHashes() — timeout", () => {
  it("re-throws after maxRetries when every request times out", async () => {
    const timeoutErr = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    mockFetch([
      { throw: timeoutErr },
      { throw: timeoutErr },
      { throw: timeoutErr },
      { throw: timeoutErr }, // attempt 0–3 (maxRetries = 3)
    ]);

    await assert.rejects(
      () => fetchLedgerHashes("http://rpc.local", 100, 5, fastRetryOpts),
      (err) => {
        assert.match(err.message, /timed out/i);
        return true;
      },
    );
  });

  it("retries on timeout then succeeds", async () => {
    const timeoutErr = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    mockFetch([
      { throw: timeoutErr },
      {
        ok: true,
        json: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            ledgers: [{ sequence: 100, hash: "abc" }],
          },
        },
      },
    ]);

    const entries = await fetchLedgerHashes("http://rpc.local", 100, 1, fastRetryOpts);
    assert.deepEqual(entries, [{ sequence: 100, hash: "abc" }]);
  });
});

// ── fetchLedgerHashes — HTTP 502 ───────────────────────────────────────────────

describe("fetchLedgerHashes() — HTTP 502", () => {
  it("throws HttpError immediately (no retry) on 502", async () => {
    mockFetch([{ ok: false, status: 502, statusText: "Bad Gateway" }]);

    await assert.rejects(
      () => fetchLedgerHashes("http://rpc.local", 100, 5, noRetryOpts),
      (err) => {
        assert.ok(err instanceof HttpError, `expected HttpError, got ${err.constructor.name}`);
        assert.equal(err.status, 502);
        assert.match(err.message, /502/);
        return true;
      },
    );
  });

  it("throws HttpError on 404", async () => {
    mockFetch([{ ok: false, status: 404, statusText: "Not Found" }]);

    await assert.rejects(
      () => fetchLedgerHashes("http://rpc.local", 100, 5, noRetryOpts),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 404);
        return true;
      },
    );
  });
});

// ── fetchLedgerHashes — JSON-RPC -32600 ───────────────────────────────────────

describe("fetchLedgerHashes() — ledger out of retention", () => {
  it("throws LedgerPrunedError for JSON-RPC -32600", async () => {
    mockFetch([
      {
        ok: true,
        json: {
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32600,
            message: "ledger out of retention window",
            data: null,
          },
        },
      },
    ]);

    await assert.rejects(
      () => fetchLedgerHashes("http://rpc.local", 50, 5, noRetryOpts),
      (err) => {
        assert.ok(err instanceof LedgerPrunedError, `expected LedgerPrunedError, got ${err.constructor.name}`);
        assert.match(err.message, /retention/i);
        assert.equal(err.rpcError.code, -32600);
        return true;
      },
    );
  });

  it("does not retry on LedgerPrunedError", async () => {
    const fetchMock = mockFetch([
      {
        ok: true,
        json: {
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32600, message: "out of retention", data: null },
        },
      },
    ]);

    await assert.rejects(
      () => fetchLedgerHashes("http://rpc.local", 50, 5, fastRetryOpts),
      LedgerPrunedError,
    );

    assert.equal(fetchMock.mock.calls.length, 1, "should not retry LedgerPrunedError");
  });
});

// ── fetchLedgerHashes — success ────────────────────────────────────────────────

describe("fetchLedgerHashes() — success", () => {
  it("returns ledger entries on a valid response", async () => {
    mockFetch([
      {
        ok: true,
        json: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            ledgers: [
              { sequence: 200, hash: "hash-200" },
              { sequence: 201, hash: "hash-201" },
              { sequence: 202, hash: "hash-202" },
            ],
          },
        },
      },
    ]);

    const entries = await fetchLedgerHashes("http://rpc.local", 200, 3, noRetryOpts);
    assert.deepEqual(entries, [
      { sequence: 200, hash: "hash-200" },
      { sequence: 201, hash: "hash-201" },
      { sequence: 202, hash: "hash-202" },
    ]);
  });

  it("returns an empty array when result.ledgers is missing", async () => {
    mockFetch([
      {
        ok: true,
        json: { jsonrpc: "2.0", id: 1, result: {} },
      },
    ]);

    const entries = await fetchLedgerHashes("http://rpc.local", 200, 3, noRetryOpts);
    assert.deepEqual(entries, []);
  });

  it("retries on JSON parse error then succeeds", async () => {
    // First response: broken JSON (simulate by having json() throw).
    // We inject this via a custom spec shape.
    const badJsonSpec = { ok: true, _badJson: true };
    const goodSpec = {
      ok: true,
      json: {
        jsonrpc: "2.0",
        id: 1,
        result: { ledgers: [{ sequence: 300, hash: "hash-300" }] },
      },
    };

    const queue = [badJsonSpec, goodSpec];
    globalThis.fetch = mock.fn(async () => {
      const spec = queue.shift();
      if (spec._badJson) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: () => Promise.reject(new SyntaxError("Unexpected token < in JSON")),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: () => Promise.resolve(spec.json),
      };
    });

    const entries = await fetchLedgerHashes("http://rpc.local", 300, 1, fastRetryOpts);
    assert.deepEqual(entries, [{ sequence: 300, hash: "hash-300" }]);
  });
});

// ── detectReorg — fork detection ───────────────────────────────────────────────

describe("detectReorg() — fork detection", () => {
  it("returns null when all hashes match", async () => {
    mockFetch([
      {
        ok: true,
        json: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            ledgers: [
              { sequence: 100, hash: "h100" },
              { sequence: 101, hash: "h101" },
              { sequence: 102, hash: "h102" },
            ],
          },
        },
      },
    ]);

    const dbEntries = [
      { sequence: 100, hash: "h100" },
      { sequence: 101, hash: "h101" },
      { sequence: 102, hash: "h102" },
    ];

    const result = await detectReorg("http://rpc.local", dbEntries, noRetryOpts);
    assert.equal(result, null);
  });

  it("returns the first forked sequence number", async () => {
    mockFetch([
      {
        ok: true,
        json: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            ledgers: [
              { sequence: 100, hash: "h100" },
              { sequence: 101, hash: "FORKED-h101" }, // diverges here
              { sequence: 102, hash: "FORKED-h102" },
            ],
          },
        },
      },
    ]);

    const dbEntries = [
      { sequence: 100, hash: "h100" },
      { sequence: 101, hash: "h101" },
      { sequence: 102, hash: "h102" },
    ];

    const result = await detectReorg("http://rpc.local", dbEntries, noRetryOpts);
    assert.equal(result, 101);
  });

  it("returns null for an empty dbEntries array without calling fetch", async () => {
    // fetch should never be called.
    let fetchCalled = false;
    globalThis.fetch = mock.fn(async () => {
      fetchCalled = true;
      return { ok: true, json: () => Promise.resolve({ result: { ledgers: [] } }) };
    });

    const result = await detectReorg("http://rpc.local", [], noRetryOpts);
    assert.equal(result, null);
    assert.equal(fetchCalled, false, "fetch should not be called for empty dbEntries");
  });

  it("returns null and logs a warning when LedgerPrunedError is thrown", async () => {
    mockFetch([
      {
        ok: true,
        json: {
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32600, message: "out of retention", data: null },
        },
      },
    ]);

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));

    try {
      const result = await detectReorg(
        "http://rpc.local",
        [{ sequence: 10, hash: "old-hash" }],
        noRetryOpts,
      );
      assert.equal(result, null, "detectReorg should return null on LedgerPrunedError");
      assert.ok(
        warnings.some((w) => /reorg/i.test(w)),
        "should emit a reorg warning",
      );
    } finally {
      console.warn = originalWarn;
    }
  });

  it("re-throws non-pruned errors from fetchLedgerHashes", async () => {
    mockFetch([{ ok: false, status: 503, statusText: "Service Unavailable" }]);

    await assert.rejects(
      () =>
        detectReorg(
          "http://rpc.local",
          [{ sequence: 100, hash: "h100" }],
          noRetryOpts,
        ),
      HttpError,
    );
  });
});
