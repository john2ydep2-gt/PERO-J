-- Migration 0020: auto-update markets.updated_at on every row modification
--
-- computeWeakETag in indexer/src/api.js uses markets.updated_at as the ETag
-- seed, so it must advance on every new bet even when total_yes/total_no do
-- not change (e.g. a cancelled bet that is replayed).

CREATE OR REPLACE FUNCTION set_updated_at()
  RETURNS TRIGGER
  LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS markets_set_updated_at ON markets;

CREATE TRIGGER markets_set_updated_at
  BEFORE UPDATE ON markets
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();
