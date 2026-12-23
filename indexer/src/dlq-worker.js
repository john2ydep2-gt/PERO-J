import { addCounter, registerGauge } from './metrics.js';

const DEFAULT_INTERVAL_MS = 5 * 60_000;
const DEFAULT_MAX_RETRIES = 5;
const BASE_BACKOFF_MS = 30_000;
export const MAX_BACKOFF_MS = 60 * 60_000;
const BATCH_SIZE = 50;

const depth = { pending: 0, exhausted: 0 };
registerGauge(
  'dlq_pending_events',
  'Unresolved DLQ rows still eligible for retry (as of the last batch)',
  () => depth.pending,
);
registerGauge(
  'dlq_exhausted_events',
  'Unresolved DLQ rows that reached the retry limit (as of the last batch)',
  () => depth.exhausted,
);

/**
 * Permanent errors (schema/constraint/data problems) will not succeed on retry.
 * Postgres classes 22 (data), 23 (integrity) and 42 (syntax/schema).
 *
 * @param {any} err
 * @returns {boolean}
 */
export function isPermanentError(err) {
  const code = String(err?.code ?? '');
  return (
    /^(22|23|42)/.test(code) ||
    err instanceof SyntaxError ||
    err instanceof TypeError
  );
}

/**
 * Exponential backoff capped at MAX_BACKOFF_MS. The upper half of the delay is
 * randomized so rows that failed together do not retry together.
 *
 * @param {number} retryCount - failures recorded before this one
 * @param {() => number} [random]
 * @returns {number} delay in whole milliseconds
 */
export function backoffDelayMs(retryCount, random = Math.random) {
  const ceiling = Math.min(BASE_BACKOFF_MS * 2 ** retryCount, MAX_BACKOFF_MS);
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/**
 * Claim the next due row after `afterId` and dispatch it, all in one
 * transaction. The row lock is held until COMMIT, so no other batch or worker
 * can pick up the same row while it is being dispatched; if this process dies,
 * Postgres releases the lock and the row becomes eligible again.
 *
 * @returns {Promise<{ id: number, outcome: 'resolved'|'failed'|'exhausted', error?: Error } | null>}
 *   null when there is nothing left to claim
 */
async function processNextRow(db, dispatch, maxRetries, afterId) {
  const client = await db.connect();
  let brokenClient;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, payload, retry_count FROM dlq_events
        WHERE NOT resolved AND retry_count < $1 AND next_retry_at <= NOW()
          AND id > $2
        ORDER BY id LIMIT 1
        FOR UPDATE SKIP LOCKED`,
      [maxRetries, afterId],
    );
    const row = rows[0];
    if (!row) {
      await client.query('COMMIT');
      return null;
    }

    let dispatchError;
    try {
      await dispatch(row.payload);
    } catch (err) {
      dispatchError = err;
    }

    let result = { id: row.id, outcome: 'resolved' };
    if (!dispatchError) {
      await client.query(
        'UPDATE dlq_events SET resolved = TRUE WHERE id = $1',
        [row.id],
      );
    } else {
      const retries = isPermanentError(dispatchError)
        ? maxRetries
        : row.retry_count + 1;
      // clock_timestamp(), not NOW(): NOW() is when the transaction began,
      // which would shorten the delay by however long the dispatch took.
      await client.query(
        `UPDATE dlq_events
            SET retry_count = $2, error = $3, stack = $4,
                next_retry_at = clock_timestamp() + ($5 * INTERVAL '1 millisecond')
          WHERE id = $1`,
        [
          row.id,
          retries,
          dispatchError.message,
          dispatchError.stack ?? null,
          backoffDelayMs(row.retry_count),
        ],
      );
      result = {
        id: row.id,
        outcome: retries >= maxRetries ? 'exhausted' : 'failed',
        error: dispatchError,
      };
    }
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      brokenClient = rollbackErr;
    }
    throw err;
  } finally {
    client.release(brokenClient);
  }
}

async function refreshDepthGauges(db, maxRetries) {
  const { rows } = await db.query(
    `SELECT COUNT(*) FILTER (WHERE retry_count < $1) AS pending,
            COUNT(*) FILTER (WHERE retry_count >= $1) AS exhausted
       FROM dlq_events WHERE NOT resolved`,
    [maxRetries],
  );
  depth.pending = Number(rows[0]?.pending ?? 0);
  depth.exhausted = Number(rows[0]?.exhausted ?? 0);
}

/**
 * Process up to one batch of pending DLQ rows, one locked row at a time. Each
 * row is re-dispatched; on failure `retry_count` is bumped and `next_retry_at`
 * pushed out with capped, jittered backoff. Rows hitting the retry limit (or a
 * permanent error) are left unresolved and an alert is logged with the stack
 * trace.
 *
 * Delivery is at-least-once: if the process dies between a successful dispatch
 * and COMMIT, the row is dispatched again, so `dispatch` should be idempotent.
 *
 * @param {{ query: Function, connect: Function }} db
 * @param {(payload: object) => Promise<void>} dispatch
 * @param {number} [maxRetries]
 * @returns {Promise<{ resolved: number, failed: number, exhausted: number }>}
 *   `failed` includes the rows counted in `exhausted`
 */
export async function retryDlqBatch(
  db,
  dispatch,
  maxRetries = DEFAULT_MAX_RETRIES,
) {
  const stats = { resolved: 0, failed: 0, exhausted: 0 };
  let afterId = 0;

  for (let i = 0; i < BATCH_SIZE; i++) {
    const result = await processNextRow(db, dispatch, maxRetries, afterId);
    if (!result) break;
    afterId = result.id;

    // Count and alert only after COMMIT, so they reflect what was persisted.
    addCounter('dlq_retries_total', 'DLQ retry attempts by outcome', {
      outcome: result.outcome,
    });
    if (result.outcome === 'resolved') {
      stats.resolved++;
      continue;
    }
    stats.failed++;
    if (result.outcome === 'exhausted') {
      stats.exhausted++;
      console.error(
        JSON.stringify({
          level: 'alert',
          event: 'dlq_max_retries_exceeded',
          dlq_id: result.id,
          error: result.error.message,
        }),
        result.error.stack,
      );
    }
  }

  await refreshDepthGauges(db, maxRetries);
  return stats;
}

/**
 * Start the periodic DLQ retry task. A tick that fires while the previous batch
 * is still running is skipped. Returns a function that stops the task.
 *
 * @param {{ query: Function, connect: Function }} db
 * @param {(payload: object) => Promise<void>} dispatch
 * @param {{ intervalMs?: number, maxRetries?: number }} [opts]
 * @returns {() => void}
 */
export function startDlqRetryWorker(db, dispatch, opts = {}) {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  let inFlight = false;
  const timer = setInterval(async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await retryDlqBatch(db, dispatch, opts.maxRetries);
    } catch (err) {
      console.error('[dlq] retry batch failed:', err.message);
    } finally {
      inFlight = false;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
