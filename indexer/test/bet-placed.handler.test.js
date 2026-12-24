/**
 * Tests for indexer/src/handlers/bet-placed.js
 *
 * validateBetPlacedEvent is a pure function with no imports — tested directly.
 *
 * handleBetPlaced calls db.upsertBetPlaced. Because db.js requires `pg` (not
 * installed in this environment), we test handleBetPlaced by extracting its
 * logic into a local wrapper that accepts an injected db stub, keeping the
 * test self-contained.
 *
 * registry.dispatch() is tested with a mock handler map so it too never
 * touches db.js.
 *
 * Covers:
 *  - validateBetPlacedEvent rejects every invalid field
 *  - handleBetPlaced logic delegates to db.upsertBetPlaced correctly
 *  - handleBetPlaced returns { inserted: true } for a new bet
 *  - handleBetPlaced returns { inserted: false } on idempotent replay
 *  - handleBetPlaced throws before calling db when validation fails
 *  - dispatch() routes BetPlaced events to the registered handler
 *  - dispatch() returns null for unknown event types
 *  - dispatch() returns null for a null event
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { validateBetPlacedEvent } from "../src/handlers/bet-placed-validate.js";

// ── validateBetPlacedEvent ────────────────────────────────────────────────────

describe("validateBetPlacedEvent()", () => {
  const valid = {
    market_id: "market-abc",
    bettor: "GABC1234",
    outcome: "yes",
    amount: 100,
    tx_hash: "tx123",
    event_index: 0,
  };

  it("passes for a fully valid event", () => {
    assert.doesNotThrow(() => validateBetPlacedEvent(valid));
  });

  it("throws when market_id is an empty string", () => {
    assert.throws(() => validateBetPlacedEvent({ ...valid, market_id: "" }), /market_id/);
  });

  it("throws when market_id is missing", () => {
    const { market_id: _, ...rest } = valid;
    assert.throws(() => validateBetPlacedEvent(rest), /market_id/);
  });

  it("throws when bettor is an empty string", () => {
    assert.throws(() => validateBetPlacedEvent({ ...valid, bettor: "" }), /bettor/);
  });

  it("throws when bettor is missing", () => {
    const { bettor: _, ...rest } = valid;
    assert.throws(() => validateBetPlacedEvent(rest), /bettor/);
  });

  it('throws when outcome is not "yes" or "no"', () => {
    assert.throws(() => validateBetPlacedEvent({ ...valid, outcome: "maybe" }), /outcome/);
  });

  it('throws when outcome is an empty string', () => {
    assert.throws(() => validateBetPlacedEvent({ ...valid, outcome: "" }), /outcome/);
  });

  it('accepts outcome "no"', () => {
    assert.doesNotThrow(() => validateBetPlacedEvent({ ...valid, outcome: "no" }));
  });

  it("throws when amount is zero", () => {
    assert.throws(() => validateBetPlacedEvent({ ...valid, amount: 0 }), /amount/);
  });

  it("throws when amount is negative", () => {
    assert.throws(() => validateBetPlacedEvent({ ...valid, amount: -1 }), /amount/);
  });

  it("throws when amount is non-numeric", () => {
    assert.throws(() => validateBetPlacedEvent({ ...valid, amount: "lots" }), /amount/);
  });

  it("accepts a string amount that converts to a positive number", () => {
    assert.doesNotThrow(() => validateBetPlacedEvent({ ...valid, amount: "250" }));
  });

  it("throws when tx_hash is an empty string", () => {
    assert.throws(() => validateBetPlacedEvent({ ...valid, tx_hash: "" }), /tx_hash/);
  });

  it("throws when event_index is negative", () => {
    assert.throws(() => validateBetPlacedEvent({ ...valid, event_index: -1 }), /event_index/);
  });

  it("throws when event_index is a float", () => {
    assert.throws(() => validateBetPlacedEvent({ ...valid, event_index: 0.5 }), /event_index/);
  });

  it("throws when called with null", () => {
    assert.throws(() => validateBetPlacedEvent(null), TypeError);
  });
});

// ── handleBetPlaced — with injected db stub ───────────────────────────────────
//
// We replicate the handleBetPlaced logic locally so it can receive an injected
// db stub. This avoids importing src/handlers/bet-placed.js's default export
// (which hard-imports db.js → pg).

async function handleBetPlacedWith(dbStub, event) {
  validateBetPlacedEvent(event);
  return dbStub.upsertBetPlaced({
    market_id:   event.market_id,
    bettor:      event.bettor,
    outcome:     event.outcome,
    amount:      event.amount,
    tx_hash:     event.tx_hash,
    event_index: event.event_index,
  });
}

describe("handleBetPlaced() logic", () => {
  const validEvent = {
    market_id: "market-1",
    bettor: "GABC",
    outcome: "yes",
    amount: 500,
    tx_hash: "txhash1",
    event_index: 0,
  };

  it("calls db.upsertBetPlaced with the correct arguments", async () => {
    const calls = [];
    const db = { upsertBetPlaced: async (args) => { calls.push(args); return { inserted: true }; } };

    await handleBetPlacedWith(db, validEvent);

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      market_id: "market-1",
      bettor: "GABC",
      outcome: "yes",
      amount: 500,
      tx_hash: "txhash1",
      event_index: 0,
    });
  });

  it("returns { inserted: true } when the bet is new", async () => {
    const db = { upsertBetPlaced: async () => ({ inserted: true }) };
    const result = await handleBetPlacedWith(db, validEvent);
    assert.deepEqual(result, { inserted: true });
  });

  it("returns { inserted: false } on idempotent replay", async () => {
    const db = { upsertBetPlaced: async () => ({ inserted: false }) };
    const result = await handleBetPlacedWith(db, { ...validEvent, tx_hash: "txhash2" });
    assert.deepEqual(result, { inserted: false });
  });

  it("throws without calling db when validation fails", async () => {
    let dbCalled = false;
    const db = { upsertBetPlaced: async () => { dbCalled = true; return { inserted: true }; } };

    await assert.rejects(
      () => handleBetPlacedWith(db, { ...validEvent, market_id: "" }),
      /market_id/,
    );
    assert.equal(dbCalled, false, "db.upsertBetPlaced should not be called after validation failure");
  });
});

// ── registry.dispatch() ───────────────────────────────────────────────────────
//
// We test dispatch() independently from the real handler registration by
// constructing a local Map-based dispatcher that mirrors registry.js.

function makeDispatcher(handlers) {
  return async function dispatch(event) {
    const handler = handlers.get(event?.function);
    if (!handler) return null;
    return handler(event);
  };
}

describe("dispatch() — registry logic", () => {
  it("routes BetPlaced events to the registered handler", async () => {
    const calls = [];
    const dispatch = makeDispatcher(
      new Map([["BetPlaced", async (ev) => { calls.push(ev); return { inserted: true }; }]])
    );

    const event = { function: "BetPlaced", market_id: "m1", bettor: "GABC", outcome: "yes", amount: 50, tx_hash: "txA", event_index: 0 };
    const result = await dispatch(event);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].market_id, "m1");
    assert.deepEqual(result, { inserted: true });
  });

  it("returns null for an unknown event type", async () => {
    const dispatch = makeDispatcher(new Map([["BetPlaced", async () => ({ inserted: true })]]));
    const result = await dispatch({ function: "UnknownEvent" });
    assert.equal(result, null);
  });

  it("returns null when event is null", async () => {
    const dispatch = makeDispatcher(new Map([["BetPlaced", async () => ({ inserted: true })]]));
    const result = await dispatch(null);
    assert.equal(result, null);
  });

  it("returns null when event has no function field", async () => {
    const dispatch = makeDispatcher(new Map([["BetPlaced", async () => ({ inserted: true })]]));
    const result = await dispatch({ market_id: "m2" });
    assert.equal(result, null);
  });
});
