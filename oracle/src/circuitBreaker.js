'use strict';

/**
 * Circuit breaker stopping auto-submissions after consecutive challenge losses.
 *
 * State machine: CLOSED -> OPEN -> HALF_OPEN -> CLOSED | OPEN
 *
 * - CLOSED: normal operation, submissions allowed.
 * - OPEN: tripped after `maxLosses` consecutive losses, submissions blocked.
 * - HALF_OPEN: entered after `cooldownMs` has elapsed since tripping; allows
 *   exactly one probe submission. A success re-closes the breaker, a loss
 *   re-trips it to OPEN.
 *
 * State is persisted in PostgreSQL (`oracle_circuit_breaker_state`) on every
 * transition so that pod restarts cannot bypass a tripped breaker.
 */

const STATE_CLOSED = 'CLOSED';
const STATE_OPEN = 'OPEN';
const STATE_HALF_OPEN = 'HALF_OPEN';

const DEFAULT_SERVICE_NAME = 'oracle';

/**
 * In-memory persistence backend used when no database pool is supplied.
 * Mirrors the PostgreSQL row shape so tests can simulate restarts by
 * constructing a new CircuitBreaker against the same store.
 */
class MemoryStore {
  constructor() {
    this.rows = new Map();
  }

  async load(serviceName) {
    const row = this.rows.get(serviceName);
    return row ? { ...row } : null;
  }

  async save(serviceName, state) {
    this.rows.set(serviceName, {
      service_name: serviceName,
      consecutive_losses: state.consecutiveLosses,
      tripped_at: state.trippedAt,
      state: state.state,
      updated_at: state.updatedAt,
    });
  }
}

/**
 * PostgreSQL-backed store for circuit breaker state.
 */
class PostgresStore {
  constructor(pool, tableName = 'oracle_circuit_breaker_state') {
    this.pool = pool;
    this.tableName = tableName;
  }

  async load(serviceName) {
    const result = await this.pool.query(
      `SELECT service_name, consecutive_losses, tripped_at, state, updated_at
         FROM ${this.tableName}
        WHERE service_name = $1`,
      [serviceName]
    );
    if (!result || !result.rows || result.rows.length === 0) return null;
    const row = result.rows[0];
    return {
      service_name: row.service_name,
      consecutive_losses: Number(row.consecutive_losses) || 0,
      tripped_at: row.tripped_at ? new Date(row.tripped_at).getTime() : null,
      state: row.state || STATE_CLOSED,
      updated_at: row.updated_at ? new Date(row.updated_at).getTime() : null,
    };
  }

  async save(serviceName, state) {
    await this.pool.query(
      `INSERT INTO ${this.tableName}
         (service_name, consecutive_losses, tripped_at, state, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (service_name) DO UPDATE SET
         consecutive_losses = EXCLUDED.consecutive_losses,
         tripped_at = EXCLUDED.tripped_at,
         state = EXCLUDED.state,
         updated_at = EXCLUDED.updated_at`,
      [
        serviceName,
        state.consecutiveLosses,
        state.trippedAt ? new Date(state.trippedAt) : null,
        state.state,
        new Date(state.updatedAt),
      ]
    );
  }
}

class CircuitBreaker {
  /**
   * @param {number} maxLosses - consecutive losses required to trip the breaker
   * @param {number} cooldownMs - time in OPEN before entering HALF_OPEN
   * @param {object} [options]
   * @param {object} [options.pool] - PostgreSQL pool; if omitted an in-memory store is used
   * @param {string} [options.serviceName] - key for persisted state
   * @param {object} [options.store] - custom store implementation (load/save)
   * @param {function} [options.now] - clock function, defaults to Date.now
   */
  constructor(maxLosses = 3, cooldownMs = 3600000, options = {}) {
    this.maxLosses = maxLosses;
    this.cooldownMs = cooldownMs;
    this.serviceName = options.serviceName || DEFAULT_SERVICE_NAME;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();

    if (options.store) {
      this.store = options.store;
    } else if (options.pool) {
      this.store = new PostgresStore(options.pool);
    } else {
      this.store = new MemoryStore();
    }

    this.consecutiveLosses = 0;
    this.trippedAt = null;
    this.state = STATE_CLOSED;
    this.updatedAt = this.now();
    this._loaded = false;
    this._probeInFlight = false;
    this._pendingWrite = Promise.resolve();
  }

  /**
   * Load persisted state from the store. Safe to call multiple times.
   */
  async load() {
    const row = await this.store.load(this.serviceName);
    if (row) {
      this.consecutiveLosses = Number(row.consecutive_losses) || 0;
      this.trippedAt = row.tripped_at != null ? Number(row.tripped_at) : null;
      this.state = row.state || STATE_CLOSED;
      this.updatedAt = row.updated_at != null ? Number(row.updated_at) : this.now();
      // Reconcile state with elapsed cooldown.
      this._refreshState();
    } else {
      this.consecutiveLosses = 0;
      this.trippedAt = null;
      this.state = STATE_CLOSED;
      this.updatedAt = this.now();
    }
    this._loaded = true;
    return this;
  }

  /**
   * Persist the current state. Writes are serialized to avoid races.
   */
  async persist() {
    const snapshot = {
      consecutiveLosses: this.consecutiveLosses,
      trippedAt: this.trippedAt,
      state: this.state,
      updatedAt: this.updatedAt,
    };
    this._pendingWrite = this._pendingWrite
      .catch(() => {})
      .then(() => this.store.save(this.serviceName, snapshot));
    return this._pendingWrite;
  }

  /**
   * Wait for any in-flight persistence writes to complete.
   */
  async flush() {
    try {
      await this._pendingWrite;
    } catch (_) {
      // Swallow persistence errors on flush; callers can inspect state.
    }
  }

  /**
   * Recompute state based on elapsed cooldown without persisting.
   * @returns {boolean} true if the state changed
   */
  _refreshState() {
    if (this.state === STATE_OPEN && this.trippedAt != null) {
      if (this.now() - this.trippedAt >= this.cooldownMs) {
        this.state = STATE_HALF_OPEN;
        this._probeInFlight = false;
        this.updatedAt = this.now();
        return true;
      }
    }
    return false;
  }

  recordLoss() {
    this.consecutiveLosses += 1;
    const wasHalfOpen = this.state === STATE_HALF_OPEN;
    if (wasHalfOpen || this.consecutiveLosses >= this.maxLosses) {
      this.state = STATE_OPEN;
      this.trippedAt = this.now();
      this._probeInFlight = false;
    }
    this.updatedAt = this.now();
    this.persist().catch(() => {});
  }

  recordSuccess() {
    this.consecutiveLosses = 0;
    this.trippedAt = null;
    this.state = STATE_CLOSED;
    this._probeInFlight = false;
    this.updatedAt = this.now();
    this.persist().catch(() => {});
  }

  /**
   * Explicit operator reset back to CLOSED.
   */
  reset() {
    this.consecutiveLosses = 0;
    this.trippedAt = null;
    this.state = STATE_CLOSED;
    this._probeInFlight = false;
    this.updatedAt = this.now();
    this.persist().catch(() => {});
  }

  /**
   * Returns true when submissions should be blocked.
   * In HALF_OPEN, the first caller is allowed through as the probe; subsequent
   * callers are blocked until the probe resolves via recordSuccess/recordLoss.
   */
  isOpen() {
    const changed = this._refreshState();
    if (changed) {
      this.persist().catch(() => {});
    }
    if (this.state === STATE_CLOSED) return false;
    if (this.state === STATE_OPEN) return true;
    // HALF_OPEN: allow exactly one probe submission.
    if (this._probeInFlight) return true;
    this._probeInFlight = true;
    return false;
  }

  /**
   * Current state string: CLOSED | OPEN | HALF_OPEN.
   */
  getState() {
    const changed = this._refreshState();
    if (changed) {
      this.persist().catch(() => {});
    }
    return this.state;
  }

  /**
   * Gauge value for metrics: 1 when OPEN (or HALF_OPEN probe in flight), 0 otherwise.
   */
  isTripped() {
    const state = this.getState();
    return state === STATE_OPEN || state === STATE_HALF_OPEN ? 1 : 0;
  }
}

module.exports = {
  CircuitBreaker,
  MemoryStore,
  PostgresStore,
  STATE_CLOSED,
  STATE_OPEN,
  STATE_HALF_OPEN,
};