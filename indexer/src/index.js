import dotenv from "dotenv";
import { rpc as SorobanRpc, StrKey } from "@stellar/stellar-sdk";
import { db } from "./db.js";
import { registerFixtures } from "./registerFixtures.js";
import { reloadSacMap } from "./sac.js";
import { validateNetwork } from "./validateNetwork.js";
import { resolvePollMs } from "./resolvePollMs.js";
import { decode, evictContractMeta } from "./decoder.js";
import {
  dispatchContractEvent,
  isExplorerUpdateEvent,
  updateEventContractId,
} from "./router/registry.js";
import { registerAllHandlers } from "./handlers/index.js";
import { startDlqRetryWorker } from "./dlq-worker.js";
import { startDriftDetector } from "./drift-detector.js";
import {
  getCouncilInactivityConfig,
  startCouncilInactivityMonitor,
} from "./monitors/councilInactivity.js";
import { oracleDisputes } from "./oracleDisputes.js";
import { detectReorg, fetchLedgerHashes, REORG_WINDOW } from "./reorg.js";
import { health } from "./health-state.js";

dotenv.config();

export { health };

const RPC_URL = process.env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
const START_LEDGER = Number(process.env.START_LEDGER || 0);
const POLL_MS = resolvePollMs();
const LEADERBOARD_REFRESH_MS = 60_000;
const RPC_ERROR_THRESHOLD = 3;

/**
 * Advisory lock id for the single active writer. Only the instance holding
 * it polls the RPC and writes; others stand by and take over on release.
 */
const INDEXER_LOCK_ID = 837;
const WRITER_STANDBY_POLL_MS = 5000;
const WRITER_HEARTBEAT_MS = 5000;

let rpc = new SorobanRpc.Server(RPC_URL, { allowHttp: true });

/**
 * Recursively walk decoded topic/data values and collect every Stellar
 * public key (strkey `G…`, 56 chars) found in the structure.
 *
 * Handles nested arrays and plain objects so addresses embedded in
 * structs, vectors, and maps are all discovered.
 *
 * @param {*} values - Decoded value(s) to scan.
 * @param {Set<string>} [found] - Accumulator for deduplication.
 * @returns {string[]} Deduplicated list of Stellar public keys.
 */
export function extractAddresses(values, found = new Set()) {
  if (values === null || values === undefined) {
    return [...found];
  }

  if (typeof values === "string") {
    if (values.length === 56 && values.startsWith("G")) {
      try {
        if (StrKey.isValidEd25519PublicKey(values)) {
          found.add(values);
        }
      } catch {
        // Not a valid strkey — ignore.
      }
    }
    return [...found];
  }

  if (Array.isArray(values)) {
    for (const item of values) {
      extractAddresses(item, found);
    }
    return [...found];
  }

  if (typeof values === "object") {
    for (const value of Object.values(values)) {
      extractAddresses(value, found);
    }
  }

  return [...found];
}

export async function indexLedger(
  ledger,
  rpcClient = rpc,
  { onlyLedger = null, database = db, submitOnchain = true, persistCursor = false } = {},
) {
  const latestLedger = await rpcClient.getLatestLedger();
  const events = [];
  let cursor;
  while (true) {
    const res = await rpcClient.getEvents({
      startLedger: ledger,
      cursor,
      filters: [{ type: "contract" }],
      limit: 200,
    });
    if (res.latestLedger !== latestLedger.sequence) {
      throw new Error(
        `RPC ledger changed during event fetch (${res.latestLedger} -> ${latestLedger.sequence}); retrying`
      );
    }
    events.push(...res.events);
    if (res.events.length < 200) {
      break;
    }
    const nextCursor = res.events.at(-1)?.pagingToken;
    if (!nextCursor || nextCursor === cursor) {
      throw new Error("RPC event pagination did not advance; retrying");
    }
    cursor = nextCursor;
  }

  const decodedEvents = [];
  for (const [eventIndex, ev] of events.entries()) {
    // On-chain `update` events from the explorer contract let us invalidate
    // the in-memory ABI cache immediately, instead of waiting for the 60s LRU
    // TTL to expire, so an ABI update is reflected near-instantly.
    if (isExplorerUpdateEvent(ev)) {
      const targetContractId = updateEventContractId(ev);
      if (targetContractId) {
        evictContractMeta(targetContractId);
      }
    }

    try {
      const decoded = await decode(ev);
      decodedEvents.push({
        rawEvent: ev,
        decoded: {
          ...decoded,
          event_index: Number.isSafeInteger(ev.eventIndex) ? ev.eventIndex : eventIndex,
        },
      });
    } catch (error) {
      await sendToDeadLetter(ev, error instanceof Error ? error.message : String(error));
    }
  }

  for (const { decoded } of decodedEvents) {
    await database.upsertEvent(decoded);
  }
  for (const { rawEvent, decoded } of decodedEvents) {
    await dispatchContractEvent(rawEvent, {
      decodedEvent: decoded,
      database,
      submitOnchain,
    });
    console.log(`[${decoded.ledger}] ${decoded.function}: ${decoded.description}`);
  }

  // Record the time we finished processing this ledger batch
  health.lastIndexedAt = Date.now();
  health.lastLedger = latestLedger.sequence;
  if (persistCursor) {
    await database.setCursor(onlyLedger ?? latestLedger.sequence);
  }

  return onlyLedger ?? latestLedger.sequence;
}

/**
 * Route an unparseable event to the dead-letter table with the failure reason.
 * Never throws, so a bad event cannot crash the ingestion loop.
 *
 * @param {object} ev - Raw event object
 * @param {string} reason
 */
async function sendToDeadLetter(ev, reason) {
  console.warn(`[dlq] ledger=${ev?.ledger} tx=${ev?.txHash}: ${reason}`);
  try {
    let raw;
    try {
      raw = JSON.stringify(ev, (_, v) => (typeof v === "bigint" ? v.toString() : v));
    } catch {
      raw = String(ev);
    }
    await db.insertDeadLetter({
      contract_id: typeof ev?.contractId === "string" ? ev.contractId : undefined,
      ledger: ev?.ledger,
      tx_hash: typeof ev?.txHash === "string" ? ev.txHash : undefined,
      reason,
      raw_event: raw,
    });
  } catch (err) {
    console.error("[dlq] failed to persist dead-letter event:", err.message);
  }
}

/**
 * Return true when an event is the explorer contract's `update` event, which
 * signals that a registered contract's ABI metadata changed on-chain.
 *
 * The first topic is the `update` symbol; the second is the target contract's
 * raw 32-byte id held in `BytesN<32>`.
 *
 * @param {object} ev - Raw event object from SorobanRpc.getEvents()
 * @returns {boolean}
 */
export { isExplorerUpdateEvent };

let shuttingDown = false;
let stopCouncilInactivityMonitor;

function gracefulShutdown() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  stopCouncilInactivityMonitor?.();
  console.log("Shutdown signal received, finishing current iteration…");
}

process.on("SIGTERM", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);
process.on("SIGHUP", () => {
  console.log("SIGHUP received, reloading environment and SAC map...");
  dotenv.config({ override: true });
  reloadSacMap();
});

/**
 * Run migrations before starting the API/poller.
 *
 * `db.init()` acquires its own Postgres advisory lock internally (see db.js),
 * so two indexer instances starting concurrently cannot run migrations at the
 * same time. There is no need for an additional outer lock here.
 */
async function runMigrations() {
  await db.init();
}

async function run() {
  registerAllHandlers();
  await runMigrations();
  await registerFixtures().catch((err) => {
    console.error("[fixtures] failed to register ABI fixtures:", err.message);
  });

  try {
    const { startApi } = await import("./api.js");
    startApi();
  } catch (error) {
    console.error("[indexer] API failed to start:", error.message);
  }

  const stopDlqWorker = startDlqRetryWorker(db, (payload) => db.upsertEvent(payload));
  const stopDriftDetector = startDriftDetector(db);

  await validateNetwork(rpc);

  const councilMonitorConfig = getCouncilInactivityConfig();
  if (councilMonitorConfig) {
    stopCouncilInactivityMonitor = startCouncilInactivityMonitor({
      fetchActive: oracleDisputes.fetchActive,
      config: councilMonitorConfig,
    });
    console.log("[oracle monitor] council inactivity monitoring enabled");
  } else {
    console.warn(
      "[oracle monitor] disabled: configure ORACLE_CONTRACT_ID, PAGERDUTY_ROUTING_KEY, and ORACLE_COUNCIL_ROSTER",
    );
  }

  const persisted = await db.getCursor();
  let cursor = persisted ?? (START_LEDGER || (await rpc.getLatestLedger()).sequence - 100);
  if (persisted !== null) {
    console.log(`Resuming after persisted ledger ${persisted}`);
  }

  let consecutiveErrors = 0;

  while (!shuttingDown) {
    try {
      const forkLedger = await detectReorg((start, limit) =>
        fetchLedgerHashes(RPC_URL, start, limit)
      );
      if (forkLedger !== null) {
        console.warn(`[reorg] ledger hash mismatch at ${forkLedger} — rolling back and re-indexing`);
        await db.rollbackToLedger(forkLedger);
        cursor = forkLedger;
      }

      const latest = await indexLedger(cursor, rpc, { persistCursor: true });
      const hashes = await fetchLedgerHashes(RPC_URL, latest, 1);
      if (hashes.has(latest)) {
        await db.recordLedger(latest, hashes.get(latest), REORG_WINDOW);
      }
      cursor = latest + 1;
      consecutiveErrors = 0;
    } catch (err) {
      consecutiveErrors++;
      console.error("Indexer error:", err.message);
      if (consecutiveErrors >= RPC_ERROR_THRESHOLD) {
        console.warn(`${consecutiveErrors} consecutive RPC errors — recreating RPC client`);
        rpc = new SorobanRpc.Server(RPC_URL, { allowHttp: true });
        consecutiveErrors = 0;
      }
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }

  stopDlqWorker();
  stopDriftDetector();
  await db.close();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run();
}
