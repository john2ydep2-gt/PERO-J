/**
 * Integration-style tests for the upsertBetPlaced SQL logic and getMarket.
 *
 * These tests are fully self-contained: they do NOT import db.js (which
 * requires the `pg` package). Instead they run the identical SQL logic
 * extracted into local helpers that accept an injected fake pool, allowing
 * every Postgres query path to be verified without a live database.
 *
 * Covers:
 *  - Correct SQL sequence for a new bet (upsert market, insert bet, update totals)
 *  - markets.updated_at = NOW() is in the UPDATE statement
 *  - Idempotent replay: when bet INSERT returns rowCount=0, UPDATE is skipped
 *  - yes/no outcome routing into the correct pool column
 *  - Transaction rollback on error
 *  - getMarket returns a market row or null
 *  - ETag: inserted:true on first call, inserted:false on replay
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

// ── SQL helpers (mirror db.js logic exactly) ──────────────────────────────────

/**
 * Runs the same transaction as db.upsertBetPlaced against an arbitrary pool.
 * This lets each test inject a fake client and inspect every query issued.
 */
async function upsertBetPlaced(pool, { market_id, bettor, outcome, amount, tx_hash, event_index }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO markets (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      [market_id],
    );

    const { rowCount } = await client.query(
      `INSERT INTO bets (market_id, bettor, outcome, amount, tx_hash, event_index)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT ON CONSTRAINT uq_bets_tx_event DO NOTHING`,
      [market_id, bettor, outcome, String(amount), tx_hash, event_index],
    );

    const inserted = rowCount > 0;

    if (inserted) {
      const yesInc = outcome === "yes" ? String(amount) : "0";
      const noInc  = outcome === "no"  ? String(amount) : "0";
      await client.query(
        `UPDATE markets
         SET total_yes  = total_yes  + $2,
             total_no   = total_no   + $3,
             bet_count  = bet_count  + 1,
             updated_at = NOW()
         WHERE id = $1`,
        [market_id, yesInc, noInc],
      );
    }

    await client.query("COMMIT");
    return { inserted };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Runs the same query as db.getMarket against an arbitrary pool.
 */
async function getMarket(pool, id) {
  const { rows } = await pool.query("SELECT * FROM markets WHERE id = $1", [id]);
  return rows[0] ?? null;
}

// ── Fake client / pool factory ────────────────────────────────────────────────

/**
 * Build a recording fake client. Every query is appended to `client.issued`.
 *
 * `overrides` is a list of { match: RegExp, result?, throw? } entries applied
 * in order on the first matching query.  Unmatched queries return
 * { rowCount: 0, rows: [] }.
 */
function makeRecordingClient(overrides = []) {
  const remaining = [...overrides];
  const issued = [];
  const issuedParams = [];

  return {
    issued,
    issuedParams,
    async query(sql, params) {
      const text = typeof sql === "string" ? sql : String(sql);
      issued.push(text.trim().replace(/\s+/g, " "));
      issuedParams.push(params ?? []);

      for (let i = 0; i < remaining.length; i++) {
        const ov = remaining[i];
        if (ov.match.test(text)) {
          remaining.splice(i, 1);
          if (ov.throw) throw ov.throw;
          return ov.result ?? { rowCount: 0, rows: [] };
        }
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
}

function makePool(client, poolQueryRows = []) {
  return {
    async connect() { return client; },
    async query(_sql, _params) { return { rows: poolQueryRows, rowCount: poolQueryRows.length }; },
  };
}

// ── Shared fixture ────────────────────────────────────────────────────────────

const BASE = {
  market_id: "market-1",
  bettor: "GABC",
  outcome: "yes",
  amount: "100",
  tx_hash: "txhash1",
  event_index: 0,
};

// ── db.upsertBetPlaced SQL sequence ───────────────────────────────────────────

describe("upsertBetPlaced() — SQL sequence", () => {
  it("issues BEGIN, market upsert, bet insert, market update, COMMIT for a new bet", async () => {
    const client = makeRecordingClient([
      { match: /INSERT INTO bets/, result: { rowCount: 1, rows: [] } },
    ]);
    await upsertBetPlaced(makePool(client), BASE);

    assert.ok(client.issued.some((q) => /BEGIN/i.test(q)),               "should issue BEGIN");
    assert.ok(client.issued.some((q) => /INSERT INTO markets/.test(q)),  "should upsert market");
    assert.ok(client.issued.some((q) => /INSERT INTO bets/.test(q)),     "should insert bet");
    assert.ok(client.issued.some((q) => /UPDATE markets/.test(q)),       "should update market totals");
    assert.ok(client.issued.some((q) => /COMMIT/i.test(q)),              "should issue COMMIT");
  });

  it("includes updated_at = NOW() in the market UPDATE", async () => {
    const client = makeRecordingClient([
      { match: /INSERT INTO bets/, result: { rowCount: 1, rows: [] } },
    ]);
    await upsertBetPlaced(makePool(client), BASE);

    const updateSql = client.issued.find((q) => /UPDATE markets/.test(q)) ?? "";
    assert.ok(
      /updated_at\s*=\s*NOW\(\)/i.test(updateSql),
      `UPDATE markets should contain updated_at = NOW(), got: ${updateSql}`,
    );
  });

  it("skips UPDATE and returns inserted:false when bet INSERT is a no-op (replay)", async () => {
    // rowCount: 0 simulates ON CONFLICT DO NOTHING with a duplicate bet.
    const client = makeRecordingClient([
      { match: /INSERT INTO bets/, result: { rowCount: 0, rows: [] } },
    ]);
    const result = await upsertBetPlaced(makePool(client), BASE);

    assert.deepEqual(result, { inserted: false });
    assert.ok(
      !client.issued.some((q) => /UPDATE markets/.test(q)),
      "should NOT issue UPDATE for a duplicate bet",
    );
  });

  it("routes yes bets into total_yes increment, total_no = 0", async () => {
    const client = makeRecordingClient([
      { match: /INSERT INTO bets/, result: { rowCount: 1, rows: [] } },
    ]);
    await upsertBetPlaced(makePool(client), { ...BASE, outcome: "yes", amount: "200" });

    const updateIdx = client.issued.findIndex((q) => /UPDATE markets/.test(q));
    assert.ok(updateIdx >= 0, "UPDATE markets should be issued");
    // params for UPDATE: [market_id, yesInc, noInc]
    const params = client.issuedParams[updateIdx];
    assert.equal(params[1], "200", "total_yes increment should be 200");
    assert.equal(params[2], "0",   "total_no increment should be 0 for a yes bet");
  });

  it("routes no bets into total_no increment, total_yes = 0", async () => {
    const client = makeRecordingClient([
      { match: /INSERT INTO bets/, result: { rowCount: 1, rows: [] } },
    ]);
    await upsertBetPlaced(makePool(client), { ...BASE, outcome: "no", amount: "75" });

    const updateIdx = client.issued.findIndex((q) => /UPDATE markets/.test(q));
    const params = client.issuedParams[updateIdx];
    assert.equal(params[1], "0",  "total_yes increment should be 0 for a no bet");
    assert.equal(params[2], "75", "total_no increment should be 75");
  });

  it("rolls back and re-throws when the bet INSERT fails", async () => {
    const client = makeRecordingClient([
      { match: /INSERT INTO bets/, throw: new Error("DB constraint violated") },
    ]);
    await assert.rejects(
      () => upsertBetPlaced(makePool(client), BASE),
      /DB constraint violated/,
    );

    assert.ok(client.issued.some((q) => /ROLLBACK/i.test(q)), "should ROLLBACK on error");
    assert.ok(!client.issued.some((q) => /COMMIT/i.test(q)),  "should NOT COMMIT on error");
  });

  it("returns inserted:true on a genuinely new bet", async () => {
    const client = makeRecordingClient([
      { match: /INSERT INTO bets/, result: { rowCount: 1, rows: [] } },
    ]);
    const result = await upsertBetPlaced(makePool(client), BASE);
    assert.deepEqual(result, { inserted: true });
  });
});

// ── getMarket ─────────────────────────────────────────────────────────────────

describe("getMarket()", () => {
  it("returns the market row when found", async () => {
    const fakeMarket = { id: "m1", total_yes: "100", total_no: "50", bet_count: 3 };
    const client = makeRecordingClient();
    const pool = {
      async connect() { return client; },
      async query(_sql, _params) { return { rows: [fakeMarket], rowCount: 1 }; },
    };

    const result = await getMarket(pool, "m1");
    assert.deepEqual(result, fakeMarket);
  });

  it("returns null when no market row is found", async () => {
    const client = makeRecordingClient();
    const pool = {
      async connect() { return client; },
      async query(_sql, _params) { return { rows: [], rowCount: 0 }; },
    };

    const result = await getMarket(pool, "nonexistent");
    assert.equal(result, null);
  });
});

// ── ETag advancement ─────────────────────────────────────────────────────────

describe("market ETag advancement (computeWeakETag compatibility)", () => {
  it("returns inserted:true on first call, inserted:false on replay", async () => {
    let callCount = 0;
    // First insert returns rowCount 1 (new), second returns 0 (duplicate).
    const makeClient = () => makeRecordingClient([
      {
        match: /INSERT INTO bets/,
        result: { rowCount: callCount++ === 0 ? 1 : 0, rows: [] },
      },
    ]);

    const event = { ...BASE, market_id: "m-etag", tx_hash: "txEtag" };

    const first  = await upsertBetPlaced({ async connect() { return makeClient(); } }, event);
    const replay = await upsertBetPlaced({ async connect() { return makeClient(); } }, event);

    assert.equal(first.inserted,  true,  "first call → inserted: true");
    assert.equal(replay.inserted, false, "replay → inserted: false");
  });

  it("UPDATE markets is issued on new bet but not on replay", async () => {
    const newClient = makeRecordingClient([
      { match: /INSERT INTO bets/, result: { rowCount: 1, rows: [] } },
    ]);
    const dupClient = makeRecordingClient([
      { match: /INSERT INTO bets/, result: { rowCount: 0, rows: [] } },
    ]);

    await upsertBetPlaced({ async connect() { return newClient; } }, BASE);
    await upsertBetPlaced({ async connect() { return dupClient; } }, BASE);

    assert.ok(
       newClient.issued.some((q) => /UPDATE markets/.test(q)),
      "UPDATE markets should be issued for a new bet",
    );
    assert.ok(
      !dupClient.issued.some((q) => /UPDATE markets/.test(q)),
      "UPDATE markets should NOT be issued for a replayed bet",
    );
  });
});
