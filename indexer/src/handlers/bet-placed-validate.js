/**
 * handlers/bet-placed-validate.js
 *
 * Pure validation for BetPlaced events — no database imports.
 * Separated from bet-placed.js so it can be imported by tests that run
 * without the `pg` package installed.
 */

/**
 * @typedef {object} BetPlacedEvent
 * @property {string}        market_id
 * @property {string}        bettor
 * @property {string}        outcome     - "yes" or "no"
 * @property {string|number} amount
 * @property {string}        tx_hash
 * @property {number}        event_index
 */

/**
 * Validate the shape of a BetPlaced event before writing to the database.
 * Throws a descriptive TypeError on the first invalid field.
 *
 * @param {BetPlacedEvent} event
 */
export function validateBetPlacedEvent(event) {
  const { market_id, bettor, outcome, amount, tx_hash, event_index } = event ?? {};

  if (typeof market_id !== "string" || market_id.trim() === "") {
    throw new TypeError("BetPlaced: market_id must be a non-empty string");
  }
  if (typeof bettor !== "string" || bettor.trim() === "") {
    throw new TypeError("BetPlaced: bettor must be a non-empty string");
  }
  if (outcome !== "yes" && outcome !== "no") {
    throw new TypeError(
      `BetPlaced: outcome must be "yes" or "no", got ${JSON.stringify(outcome)}`,
    );
  }
  const amountNum = Number(amount);
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    throw new TypeError(
      `BetPlaced: amount must be a positive number, got ${JSON.stringify(amount)}`,
    );
  }
  if (typeof tx_hash !== "string" || tx_hash.trim() === "") {
    throw new TypeError("BetPlaced: tx_hash must be a non-empty string");
  }
  if (!Number.isInteger(event_index) || event_index < 0) {
    throw new TypeError(
      `BetPlaced: event_index must be a non-negative integer, got ${JSON.stringify(event_index)}`,
    );
  }
}
