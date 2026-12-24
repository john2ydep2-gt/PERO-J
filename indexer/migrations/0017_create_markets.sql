-- Migration 0017: create markets table
--
-- Uses `id` as the primary key (not `market_id`), matching the canonical
-- column name used by oracle/src/daemon.js and indexer/src/drift-detector.js.

CREATE TABLE IF NOT EXISTS markets (
  id          TEXT PRIMARY KEY,
  total_yes   NUMERIC NOT NULL DEFAULT 0,
  total_no    NUMERIC NOT NULL DEFAULT 0,
  bet_count   INTEGER NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_markets_updated_at ON markets (updated_at DESC);
