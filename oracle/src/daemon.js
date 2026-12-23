import http from "node:http";
import pg from "pg";
import {
  getCouncilInactivityConfig,
  startCouncilInactivityMonitor,
} from "./monitors/council-inactivity.ts";
import {
  BondEscrowGuard,
  getBondAuditConfig,
  startBondEscrowAudit,
} from "./workers/bond-escrow-audit.ts";
import { challengeWindowSeconds } from "./challenge-window.js";
import {
  DEFAULT_GRACE_MS,
  createHealthHandler,
  createShutdown,
} from "./lib/shutdown.js";
import { finalizeUncontestedMarkets } from "./workers/auto-finalizer.js";
import { submitExpiredMarket } from "./workers/auto-submitter.js";

const POLL_MS = Number(process.env.ORACLE_POLL_MS) || 15_000;
const FINALIZE_POLL_MS = Number(process.env.ORACLE_FINALIZE_POLL_MS) || 60_000;
const HEARTBEAT_MS = Number(process.env.ORACLE_HEARTBEAT_MS) || 60_000;
const HEALTH_PORT = Number(process.env.ORACLE_HEALTH_PORT) || 9101;
const SHUTDOWN_GRACE_MS =
  Number(process.env.ORACLE_SHUTDOWN_GRACE_MS) || DEFAULT_GRACE_MS;

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
});

export const metrics = {
  startedAt: Date.now(),
  lastPollAt: null,
  polls: 0,
  pollErrors: 0,
  marketsSubmitted: 0,
  resolutionHalts: 0,
  lastFinalizeAt: null,
  marketsFinalized: 0,
  finalizeErrors: 0,
};

/**
 * Scan for expired open markets and submit each one, stopping as soon as
 * `canResolve` reports that automated resolution is halted. Once `isStopping`
 * returns true, the current market finishes and no further one is started.
 */
export async function pollOnce(
  db = pool,
  submit = submitExpiredMarket,
  canResolve = async () => true,
  isStopping = () => false,
) {
  const { rows } = await db.query(
    "SELECT id, slug, category, params FROM markets WHERE ends_at <= NOW() AND status = 'open' ORDER BY ends_at",
  );
  for (const market of rows) {
    if (isStopping()) {
      break;
    }
    if (!(await canResolve())) {
      metrics.resolutionHalts++;
      console.error("[oracle] automated resolution halted by bond escrow audit");
      break;
    }
    try {
      if (await submit(db, market, { canResolve })) {
        metrics.marketsSubmitted++;
      }
    } catch (err) {
      metrics.pollErrors++;
      console.error(`[oracle] market ${market.id} failed: ${err.message}`);
    }
  }
  metrics.polls++;
  metrics.lastPollAt = Date.now();
}

/** Finalize uncontested submissions whose challenge window has closed. */
export async function finalizeOnce(
  db = pool,
  finalizeAll = finalizeUncontestedMarkets,
  isStopping = () => false,
) {
  const { finalized, failed } = await finalizeAll(db, { isStopping });
  metrics.marketsFinalized += finalized;
  metrics.finalizeErrors += failed;
  metrics.lastFinalizeAt = Date.now();
}

async function run() {
  challengeWindowSeconds(); // Refuse to start on an invalid window.
  let stopping = false;
  let timer;
  let finalizeTimer;
  let pollPromise;
  let finalizePromise;
  const isStopping = () => stopping;

  const councilConfig = getCouncilInactivityConfig();
  const stopCouncilMonitor = councilConfig
    ? startCouncilInactivityMonitor({ config: councilConfig })
    : null;
  if (!councilConfig) {
    console.warn(
      "[council-inactivity] disabled: set ORACLE_CONTRACT_ID, PAGERDUTY_ROUTING_KEY and ORACLE_COUNCIL_ROSTER",
    );
  }

  const auditConfig = getBondAuditConfig();
  const guard = auditConfig ? new BondEscrowGuard(pool, auditConfig) : null;
  const stopBondAudit = guard
    ? startBondEscrowAudit(guard, auditConfig.intervalMs)
    : null;
  if (!guard) {
    console.warn(
      "[bond-audit] disabled: set BOND_ESCROW_CONTRACT_ID to protect automated resolution",
    );
  }

  const loop = async () => {
    pollPromise = pollOnce(
      pool,
      submitExpiredMarket,
      guard ? () => guard.isResolutionAllowed() : undefined,
      isStopping,
    ).catch((err) => {
      metrics.pollErrors++;
      console.error("[oracle] poll failed:", err.message);
    });
    await pollPromise;
    if (!stopping) {
      timer = setTimeout(loop, POLL_MS);
    }
  };

  // Separate loop so slow data providers cannot delay finalization.
  const finalizeLoop = async () => {
    finalizePromise = finalizeOnce(pool, undefined, isStopping).catch((err) => {
      metrics.finalizeErrors++;
      console.error("[oracle] finalize poll failed:", err.message);
    });
    await finalizePromise;
    if (!stopping) {
      finalizeTimer = setTimeout(finalizeLoop, FINALIZE_POLL_MS);
    }
  };

  const heartbeat = setInterval(
    () =>
      console.log(
        JSON.stringify({ event: "heartbeat", ...metrics, ts: Date.now() }),
      ),
    HEARTBEAT_MS,
  );

  const server = http
    .createServer(
      createHealthHandler({
        isStopping,
        details: () => ({ ...metrics, bondEscrow: guard?.status ?? null }),
      }),
    )
    .listen(HEALTH_PORT);

  const shutdown = createShutdown({
    stop: () => {
      stopping = true;
      clearTimeout(timer);
      clearTimeout(finalizeTimer);
      clearInterval(heartbeat);
      stopCouncilMonitor?.();
      stopBondAudit?.();
    },
    inFlight: () => [pollPromise, finalizePromise],
    server,
    pool,
    graceMs: SHUTDOWN_GRACE_MS,
  });
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await Promise.all([loop(), finalizeLoop()]);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run();
}
