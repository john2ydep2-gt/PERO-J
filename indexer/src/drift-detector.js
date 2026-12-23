import {
  Account,
  Contract,
  Networks,
  StrKey,
  TransactionBuilder,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import { addCounter } from './metrics.js';

const DEFAULT_INTERVAL_MS = 10 * 60_000;
const SAMPLE_SIZE = 10;

// Simulation is never signed or submitted, so the source only has to be a
// well-formed address: this is the all-zero public key.
const SIMULATION_SOURCE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32));

/** Cumulative drift metrics, exposed for health/metrics consumers. */
export const driftMetrics = {
  audits: 0,
  marketsChecked: 0,
  driftDetected: 0,
  lastRunAt: null,
};

function countDrift(n) {
  addCounter(
    'indexer_state_drift_markets_total',
    'Markets found with on-chain totals differing from the DB, per audit',
    {},
    n,
  );
}
// Expose the series at 0 so Prometheus sees the first increase.
countDrift(0);

/** Last market id audited, per database handle. */
const cursors = new WeakMap();

let defaultServer;
function getServer() {
  defaultServer ??= new rpc.Server(
    process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org',
    { allowHttp: true },
  );
  return defaultServer;
}

/**
 * Read a market's pool totals by simulating its contract's `get_market`.
 * Read-only: needs no secret key and submits nothing.
 *
 * Each market is its own contract instance, so `get_market` takes no argument;
 * the contract id is what selects the market.
 *
 * @param {string} marketId - used in error messages
 * @param {string} [contractId]
 * @param {{ simulateTransaction: Function }} [server]
 * @returns {Promise<{ total_yes: bigint, total_no: bigint }>}
 */
export async function fetchOnchainTotals(
  marketId,
  contractId = process.env.PERO_MARKET_CONTRACT_ID,
  server = getServer(),
) {
  if (!contractId) {
    throw new Error(`no contract id for market ${marketId}`);
  }
  const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, '0'), {
    fee: '100',
    networkPassphrase: process.env.NETWORK_PASSPHRASE || Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call('get_market'))
    .setTimeout(30)
    .build();

  const result = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(result)) {
    throw new Error(`get_market simulation failed: ${result.error}`);
  }
  if (!result.result?.retval) {
    throw new Error('get_market simulation returned no value');
  }
  const market = scValToNative(result.result.retval);
  return { total_yes: market.yes_pool, total_no: market.no_pool };
}

/**
 * Pick the next open markets in id order, wrapping around at the end, so every
 * market is audited in turn without sorting the whole table.
 */
async function sampleMarkets(db, sampleSize) {
  const select = `SELECT id, contract_id, total_yes, total_no FROM markets
      WHERE status = 'open' AND id > $1`;
  const after = cursors.get(db) ?? '';
  const { rows } = await db.query(`${select} ORDER BY id LIMIT $2`, [
    after,
    sampleSize,
  ]);

  if (rows.length < sampleSize && after !== '') {
    const wrapped = await db.query(
      `${select} AND id <= $2 ORDER BY id LIMIT $3`,
      ['', after, sampleSize - rows.length],
    );
    rows.push(...wrapped.rows);
  }

  cursors.set(db, rows.at(-1)?.id ?? '');
  return rows;
}

/**
 * Compare on-chain totals with the DB cache for the next sample of open
 * markets. Emits one structured alert per mismatching market.
 *
 * @param {{ query: Function }} db
 * @param {(marketId: string, contractId: string) => Promise<{ total_yes: any, total_no: any }>} [fetchTotals]
 * @param {number} [sampleSize]
 * @returns {Promise<{ checked: number, drifted: number, failed: number }>}
 */
export async function runDriftAudit(
  db,
  fetchTotals = fetchOnchainTotals,
  sampleSize = SAMPLE_SIZE,
) {
  const rows = await sampleMarkets(db, sampleSize);
  let drifted = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      const chain = await fetchTotals(row.id, row.contract_id);
      const yesDiff =
        BigInt(chain.total_yes) - BigInt(String(row.total_yes).split('.')[0]);
      const noDiff =
        BigInt(chain.total_no) - BigInt(String(row.total_no).split('.')[0]);
      if (yesDiff !== 0n || noDiff !== 0n) {
        drifted++;
        countDrift(1);
        console.error(
          JSON.stringify({
            level: 'alert',
            event: 'state_drift_detected',
            market_id: row.id,
            contract_id: row.contract_id,
            db: {
              total_yes: String(row.total_yes),
              total_no: String(row.total_no),
            },
            chain: {
              total_yes: String(chain.total_yes),
              total_no: String(chain.total_no),
            },
            drift: { total_yes: String(yesDiff), total_no: String(noDiff) },
          }),
        );
      }
    } catch (err) {
      failed++;
      console.error(`[drift] failed to audit market ${row.id}:`, err.message);
    }
  }

  driftMetrics.audits++;
  driftMetrics.marketsChecked += rows.length - failed;
  driftMetrics.driftDetected += drifted;
  driftMetrics.lastRunAt = Date.now();
  console.log(
    JSON.stringify({
      event: 'drift_audit_complete',
      checked: rows.length - failed,
      drifted,
      failed,
      totals: driftMetrics,
    }),
  );
  return { checked: rows.length - failed, drifted, failed };
}

/**
 * Start the periodic drift audit. Returns a function that stops it.
 *
 * @param {{ query: Function }} db
 * @param {{ intervalMs?: number }} [opts]
 * @returns {() => void}
 */
export function startDriftDetector(db, opts = {}) {
  const timer = setInterval(() => {
    runDriftAudit(db).catch((err) =>
      console.error('[drift] audit failed:', err.message),
    );
  }, opts.intervalMs ?? DEFAULT_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
