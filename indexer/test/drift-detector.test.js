import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { fetchOnchainTotals, runDriftAudit } from '../src/drift-detector.js';
import { renderMetrics } from '../src/metrics.js';

const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 1));

const marketScVal = (yes, no) =>
  xdr.ScVal.scvMap(
    [
      ['no_pool', nativeToScVal(no, { type: 'i128' })],
      ['status', xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Open')])],
      ['yes_pool', nativeToScVal(yes, { type: 'i128' })],
    ].map(
      ([key, val]) =>
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val }),
    ),
  );

/** Fake `markets` table answering the two keyset queries. */
function fakeDb(rows) {
  return {
    async query(sql, params) {
      const [after] = params;
      const upTo = sql.includes('id <=') ? params[1] : undefined;
      const limit = params.at(-1);
      return {
        rows: rows
          .filter(
            (r) => r.id > after && (upTo === undefined || r.id <= upTo),
          )
          .slice(0, limit),
      };
    },
  };
}

const market = (id, yes = '100', no = '50') => ({
  id,
  contract_id: `C-${id}`,
  total_yes: yes,
  total_no: no,
});

describe('fetchOnchainTotals', () => {
  it('simulates get_market with no arguments and no secret', async () => {
    let tx;
    const server = {
      async simulateTransaction(built) {
        tx = built;
        return { result: { retval: marketScVal(2n ** 70n, 5n) } };
      },
    };

    const totals = await fetchOnchainTotals('m1', CONTRACT_ID, server);

    assert.deepEqual(totals, { total_yes: 2n ** 70n, total_no: 5n });
    assert.equal(tx.signatures.length, 0);
    const { invokeContract } = tx.operations[0].func;
    assert.equal(invokeContract.functionName.toString(), 'get_market');
    assert.equal(invokeContract.args.length, 0);
  });

  it('throws on a simulation error', async () => {
    const server = {
      simulateTransaction: async () => ({ error: 'contract not found' }),
    };
    await assert.rejects(
      fetchOnchainTotals('m1', CONTRACT_ID, server),
      /contract not found/,
    );
  });
});

describe('runDriftAudit', () => {
  it('counts drift and logs structured alert JSON', async (t) => {
    t.mock.method(console, 'log', () => {});
    const error = t.mock.method(console, 'error', () => {});
    const db = fakeDb([market('a'), market('b', '999')]);
    const asked = [];

    const stats = await runDriftAudit(db, async (id, contractId) => {
      asked.push(contractId);
      return { total_yes: 100n, total_no: 50n };
    });

    assert.deepEqual(stats, { checked: 2, drifted: 1, failed: 0 });
    assert.deepEqual(asked, ['C-a', 'C-b']);
    const alert = JSON.parse(error.mock.calls[0].arguments[0]);
    assert.equal(alert.event, 'state_drift_detected');
    assert.equal(alert.market_id, 'b');
    assert.match(renderMetrics(), /^indexer_state_drift_markets_total 1$/m);
  });

  it('rotates through every market and wraps around', async (t) => {
    t.mock.method(console, 'log', () => {});
    const db = fakeDb(['a', 'b', 'c'].map((id) => market(id)));
    const seen = [];
    const fetchTotals = async (id) => {
      seen.push(id);
      return { total_yes: '100', total_no: '50' };
    };

    for (let i = 0; i < 3; i++) await runDriftAudit(db, fetchTotals, 2);

    assert.deepEqual(seen, ['a', 'b', 'c', 'a', 'b', 'c']);
  });

  it('reports failed lookups separately from clean markets', async (t) => {
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});

    const stats = await runDriftAudit(fakeDb([market('a')]), async () => {
      throw new Error('rpc down');
    });

    assert.deepEqual(stats, { checked: 0, drifted: 0, failed: 1 });
  });
});
