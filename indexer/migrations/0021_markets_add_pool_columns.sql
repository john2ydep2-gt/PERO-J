-- Migration 0021: ensure markets pool-total columns exist
--
-- Guards with ADD COLUMN IF NOT EXISTS so this is safe to run against a
-- database that already has the columns from migration 0017.

ALTER TABLE markets
  ADD COLUMN IF NOT EXISTS total_yes  NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_no   NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS bet_count  INTEGER NOT NULL DEFAULT 0;
