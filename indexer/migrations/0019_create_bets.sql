-- Migration 0019: create bets table
--
-- Uses `created_at` (not `placed_at`) to match the column name referenced in
-- oracle/src/daemon.js and indexer/src/drift-detector.js.
--
-- (tx_hash, event_index) is UNIQUE so replaying the same on-chain event is a
-- guaranteed no-op via ON CONFLICT DO NOTHING.

CREATE TABLE IF NOT EXISTS bets (
  id           BIGSERIAL PRIMARY KEY,
  market_id    TEXT NOT NULL REFERENCES markets (id),
  bettor       TEXT NOT NULL,
  outcome      TEXT NOT NULL,
  amount       NUMERIC NOT NULL,
  tx_hash      TEXT NOT NULL,
  event_index  INTEGER NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_bets_tx_event UNIQUE (tx_hash, event_index)
);

CREATE INDEX IF NOT EXISTS idx_bets_market_id  ON bets (market_id);
CREATE INDEX IF NOT EXISTS idx_bets_bettor     ON bets (bettor);
CREATE INDEX IF NOT EXISTS idx_bets_created_at ON bets (created_at DESC);
