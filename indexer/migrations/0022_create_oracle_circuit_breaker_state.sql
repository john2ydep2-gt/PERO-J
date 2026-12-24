-- Migration: Create oracle_circuit_breaker_state table
-- Purpose: Persist CircuitBreaker state (failure counts, trip timestamps, and
--          CLOSED/OPEN/HALF_OPEN state) in PostgreSQL so that a tripped oracle
--          circuit breaker survives pod restarts and re-deployments.

CREATE TABLE IF NOT EXISTS oracle_circuit_breaker_state (
    service_name        TEXT PRIMARY KEY,
    consecutive_losses  INT NOT NULL DEFAULT 0,
    tripped_at          TIMESTAMPTZ,
    state               TEXT NOT NULL DEFAULT 'CLOSED',
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT oracle_circuit_breaker_state_state_check
        CHECK (state IN ('CLOSED', 'OPEN', 'HALF_OPEN')),
    CONSTRAINT oracle_circuit_breaker_state_consecutive_losses_check
        CHECK (consecutive_losses >= 0)
);

-- Keep updated_at fresh on every write.
CREATE OR REPLACE FUNCTION oracle_circuit_breaker_state_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_oracle_circuit_breaker_state_updated_at
    ON oracle_circuit_breaker_state;

CREATE TRIGGER trg_oracle_circuit_breaker_state_updated_at
    BEFORE UPDATE ON oracle_circuit_breaker_state
    FOR EACH ROW
    EXECUTE FUNCTION oracle_circuit_breaker_state_set_updated_at();

-- Seed the default oracle service row so reads never miss on first boot.
INSERT INTO oracle_circuit_breaker_state (service_name, consecutive_losses, tripped_at, state)
VALUES ('oracle', 0, NULL, 'CLOSED')
ON CONFLICT (service_name) DO NOTHING;