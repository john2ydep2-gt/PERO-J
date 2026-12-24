/**
 * handlers/bet-placed.js
 *
 * Handles BetPlaced contract events emitted by the prediction-market contract.
 *
 * Schema alignment
 * ────────────────
 * Column names match the canonical migrations (0017–0021) and all oracle /
 * drift-detector queries:
 *   • markets.id          (not market_id)
 *   • bets.created_at     (not placed_at)
 *   • markets.updated_at advances on every new bet so that computeWeakETag
 *     in api.js produces a fresh ETag for every state change.
 *
 * Idempotency
 * ───────────
 * db.upsertBetPlaced wraps the INSERT into bets and the UPDATE to markets in
 * a single transaction. The UNIQUE constraint on bets(tx_hash, event_index)
 * makes replaying the same on-chain event an atomic no-op.
 */

import { db } from "../db.js";
import { validateBetPlacedEvent } from "./bet-placed-validate.js";

// Re-export so callers that only need the validator don't have to import db.js.
export { validateBetPlacedEvent };

/**
 * Process a BetPlaced event: persist the bet and update the market pool.
 *
 * Returns `{ inserted: true }` when the bet was new, `{ inserted: false }`
 * when the same (tx_hash, event_index) has been seen before (idempotent replay).
 *
 * @param {import('./bet-placed-validate.js').BetPlacedEvent} event
 * @returns {Promise<{ inserted: boolean }>}
 */
export async function handleBetPlaced(event) {
  validateBetPlacedEvent(event);

  return db.upsertBetPlaced({
    market_id:   event.market_id,
    bettor:      event.bettor,
    outcome:     event.outcome,
    amount:      event.amount,
    tx_hash:     event.tx_hash,
    event_index: event.event_index,
  });
}
