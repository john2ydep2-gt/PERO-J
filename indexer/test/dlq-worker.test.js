/**
 * Tests for src/dlq-worker.js
 *
 * The fake database models the one Postgres behaviour the worker relies on:
 * a row selected FOR UPDATE stays locked until COMMIT/ROLLBACK, and SKIP LOCKED
 * passes over it. If the worker drops the locking clause, nothing is locked and
 * the concurrency tests fail.
 */
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_BACKOFF_MS,
  backoffDelayMs,
  retryDlqBatch,
  startDlqRetryWorker,
} from '../src/dlq-worker.js';
import { renderMetrics } from '../src/metrics.js';

function fakeDb(count) {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    payload: { n: i + 1 },
    retry_count: 0,
    resolved: false,
    due: true,
  }));
  const locks = new Map(); // row id -> client holding the lock
  const open = { clients: 0 };

  return {
    rows,
    locks,
    open,
    async connect() {
      open.clients++;
      const client = {
        async query(sql, params) {
          if (sql === 'COMMIT' || sql === 'ROLLBACK') {
            for (const [id, owner] of locks) {
              if (owner === client) locks.delete(id);
            }
          } else if (sql.startsWith('SELECT')) {
            const locking = /FOR UPDATE SKIP LOCKED/.test(sql);
            const [maxRetries, afterId] = params;
            const row = rows.find(
              (r) =>
                !r.resolved &&
                r.due &&
                r.retry_count < maxRetries &&
                r.id > afterId &&
                !(locking && locks.has(r.id)),
            );
            if (row && locking) locks.set(row.id, client);
            return { rows: row ? [{ ...row }] : [] };
          } else if (sql.includes('SET resolved')) {
            rows.find((r) => r.id === params[0]).resolved = true;
          } else if (sql.includes('SET retry_count')) {
            const row = rows.find((r) => r.id === params[0]);
            row.retry_count = params[1];
            row.due = false;
          }
          return { rows: [] };
        },
        release() {
          open.clients--;
        },
      };
      return client;
    },
    async query(_sql, [maxRetries]) {
      const unresolved = rows.filter((r) => !r.resolved);
      return {
        rows: [
          {
            pending: String(
              unresolved.filter((r) => r.retry_count < maxRetries).length,
            ),
            exhausted: String(
              unresolved.filter((r) => r.retry_count >= maxRetries).length,
            ),
          },
        ],
      };
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('retryDlqBatch concurrency', () => {
  it('never dispatches the same row from two overlapping batches', async () => {
    const db = fakeDb(20);
    const active = new Set();
    const dispatched = [];
    const dispatch = async ({ n }) => {
      assert.ok(!active.has(n), `row ${n} dispatched concurrently`);
      active.add(n);
      dispatched.push(n);
      await tick();
      await tick();
      active.delete(n);
    };

    const results = await Promise.all([
      retryDlqBatch(db, dispatch),
      retryDlqBatch(db, dispatch),
      retryDlqBatch(db, dispatch),
    ]);

    assert.equal(dispatched.length, 20);
    assert.equal(new Set(dispatched).size, 20);
    assert.equal(
      results.reduce((sum, r) => sum + r.resolved, 0),
      20,
    );
    assert.equal(db.locks.size, 0);
    assert.equal(db.open.clients, 0);
  });

  it('skips interval ticks while a batch is still running', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const db = fakeDb(1);
    const connect = mock.method(db, 'connect');
    let finish;
    const dispatch = () => new Promise((resolve) => (finish = resolve));

    const stop = startDlqRetryWorker(db, dispatch, { intervalMs: 10 });
    t.mock.timers.tick(10);
    await tick();
    t.mock.timers.tick(10);
    await tick();
    assert.equal(connect.mock.callCount(), 1);

    finish();
    await tick();
    const afterFirstBatch = connect.mock.callCount();
    t.mock.timers.tick(10);
    await tick();
    assert.ok(connect.mock.callCount() > afterFirstBatch);
    stop();
  });
});

describe('retryDlqBatch failures', () => {
  it('exhausts a permanent error on the first attempt', async (t) => {
    const alert = t.mock.method(console, 'error', () => {});
    const db = fakeDb(1);
    const dispatch = mock.fn(async () => {
      throw Object.assign(new Error('duplicate key'), { code: '23505' });
    });

    const stats = await retryDlqBatch(db, dispatch, 5);
    assert.deepEqual(stats, { resolved: 0, failed: 1, exhausted: 1 });
    assert.equal(db.rows[0].retry_count, 5);
    assert.equal(alert.mock.callCount(), 1);

    db.rows[0].due = true;
    await retryDlqBatch(db, dispatch, 5);
    assert.equal(dispatch.mock.callCount(), 1);

    const metrics = renderMetrics();
    assert.match(metrics, /^dlq_exhausted_events 1$/m);
    assert.match(metrics, /^dlq_pending_events 0$/m);
    assert.match(metrics, /dlq_retries_total\{outcome="exhausted"\} 1/);
  });

  it('counts one retry for a transient error and carries on', async () => {
    const db = fakeDb(2);
    const stats = await retryDlqBatch(db, async ({ n }) => {
      if (n === 1) throw new Error('connection reset');
    });

    assert.deepEqual(stats, { resolved: 1, failed: 1, exhausted: 0 });
    assert.equal(db.rows[0].retry_count, 1);
    assert.equal(db.rows[1].resolved, true);
  });

  it('rolls back and releases the client when the database fails', async () => {
    const db = fakeDb(1);
    const connect = db.connect;
    db.connect = async () => {
      const client = await connect();
      const query = client.query;
      client.query = async (sql, params) => {
        if (sql.startsWith('UPDATE')) throw new Error('db down');
        return query(sql, params);
      };
      return client;
    };

    await assert.rejects(retryDlqBatch(db, async () => {}), /db down/);
    assert.equal(db.locks.size, 0);
    assert.equal(db.open.clients, 0);
    assert.equal(db.rows[0].retry_count, 0);
  });
});

describe('backoffDelayMs', () => {
  it('doubles from 30s and caps at one hour', () => {
    assert.equal(backoffDelayMs(0, () => 1), 30_000);
    assert.equal(backoffDelayMs(1, () => 1), 60_000);
    assert.equal(backoffDelayMs(50, () => 1), MAX_BACKOFF_MS);
  });

  it('jitters within the upper half of the delay', () => {
    assert.equal(backoffDelayMs(0, () => 0), 15_000);
    assert.equal(backoffDelayMs(50, () => 0), MAX_BACKOFF_MS / 2);
  });
});
