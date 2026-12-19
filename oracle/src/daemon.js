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
import { finalizeUncontestedMarkets } from "./workers/auto-finalizer.js";
import { submitExpiredMarket } from "./workers/auto-submitter.js";
import { CircuitBreaker } from "./circuitBreaker.js";
import { checkHotWalletBalance } from "./walletMonitor.js";
import { SorobanRpc, Keypair } from "@stellar/stellar-sdk";

const POLL_MS = Number(process.env.ORACLE_POLL_MS) || 15_000;
const FINALIZE_POLL_MS = Number(process.env.ORACLE_FINALIZE_POLL_MS) || 60_000;
const HEARTBEAT_MS = Number(process.env.ORACLE_HEARTBEAT_MS) || 60_000;
const HEALTH_PORT = Number(process.env.ORACLE_HEALTH_PORT) || 8081;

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
  circuitBreakerOpen: false,
  walletBalance: null,
  walletLow: false,
};

function escapeLabel(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

export function renderPrometheusMetrics() {
  const uptimeSeconds = Math.floor((Date.now() - metrics.startedAt) / 1000);
  return [
    "# HELP peroj_oracle_uptime_seconds Oracle daemon uptime.",
    "# TYPE peroj_oracle_uptime_seconds gauge",
    `peroj_oracle_uptime_seconds ${uptimeSeconds}`,
    "# HELP peroj_oracle_polls_total Oracle poll cycles.",
    "# TYPE peroj_oracle_polls_total counter",
    `peroj_oracle_polls_total ${metrics.polls}`,
    "# HELP peroj_oracle_poll_errors_total Oracle poll errors.",
    "# TYPE peroj_oracle_poll_errors_total counter",
    `peroj_oracle_poll_errors_total ${metrics.pollErrors}`,
    "# HELP peroj_oracle_markets_submitted_total Markets submitted by the oracle.",
    "# TYPE peroj_oracle_markets_submitted_total counter",
    `peroj_oracle_markets_submitted_total ${metrics.marketsSubmitted}`,
    "# HELP peroj_oracle_resolution_halts_total Resolution halt events.",
    "# TYPE peroj_oracle_resolution_halts_total counter",
    `peroj_oracle_resolution_halts_total ${metrics.resolutionHalts}`,
    "# HELP peroj_oracle_finalizations_total Markets finalized.",
    "# TYPE peroj_oracle_finalizations_total counter",
    `peroj_oracle_finalizations_total ${metrics.marketsFinalized}`,
    "# HELP peroj_oracle_finalize_errors_total Finalization errors.",
    "# TYPE peroj_oracle_finalize_errors_total counter",
    `peroj_oracle_finalize_errors_total ${metrics.finalizeErrors}`,
    "# HELP peroj_oracle_circuit_breaker_open Circuit breaker open state.",
    "# TYPE peroj_oracle_circuit_breaker_open gauge",
    `peroj_oracle_circuit_breaker_open ${metrics.circuitBreakerOpen ? 1 : 0}`,
    "# HELP peroj_oracle_wallet_low Hot-wallet balance below configured floor.",
    "# TYPE peroj_oracle_wallet_low gauge",
    `peroj_oracle_wallet_low ${metrics.walletLow ? 1 : 0}`,
    ...(metrics.walletBalance === null
      ? []
      : [
          "# HELP peroj_oracle_wallet_balance_xlm Hot-wallet native balance.",
          "# TYPE peroj_oracle_wallet_balance_xlm gauge",
          `peroj_oracle_wallet_balance_xlm ${escapeLabel(metrics.walletBalance)}`,
        ]),
    "",
  ].join("\n");
}

/**
 * Scan for expired open markets and submit each one, stopping as soon as
 * `canResolve` reports that automated resolution is halted.
 */
export async function pollOnce(
  db = pool,
  submit = submitExpiredMarket,
  canResolve = async () => true,
  submitDeps = {},
) {
  const { rows } = await db.query(
    "SELECT id, slug, category, params FROM markets WHERE ends_at <= NOW() AND status = 'open' ORDER BY ends_at",
  );
  for (const market of rows) {
    if (!(await canResolve())) {
      metrics.resolutionHalts++;
      console.error("[oracle] automated resolution halted by bond escrow audit");
      break;
    }
    try {
      if (await submit(db, market, { canResolve, ...submitDeps })) {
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
) {
  const { finalized, failed } = await finalizeAll(db);
  metrics.marketsFinalized += finalized;
  metrics.finalizeErrors += failed;
  metrics.lastFinalizeAt = Date.now();
}

async function run() {
  challengeWindowSeconds(); // Refuse to start on an invalid window.
  let stopping = false;
  let timer;
  let finalizeTimer;

  const circuitBreaker = new CircuitBreaker(
    Number(process.env.ORACLE_CIRCUIT_BREAKER_MAX_LOSSES) || 3,
    Number(process.env.ORACLE_CIRCUIT_BREAKER_COOLDOWN_MS) || 3600000,
  );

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
    try {
      const canResolve = async () => {
        if (circuitBreaker.isOpen()) {
          metrics.circuitBreakerOpen = true;
          return false;
        }
        metrics.circuitBreakerOpen = false;
        return guard ? guard.isResolutionAllowed() : true;
      };
      await pollOnce(
        pool,
        submitExpiredMarket,
        canResolve,
        { circuitBreaker },
      );
    } catch (err) {
      metrics.pollErrors++;
      console.error("[oracle] poll failed:", err.message);
    }
    if (!stopping) {
      timer = setTimeout(loop, POLL_MS);
    }
  };

  // Separate loop so slow data providers cannot delay finalization.
  const finalizeLoop = async () => {
    try {
      await finalizeOnce();
    } catch (err) {
      metrics.finalizeErrors++;
      console.error("[oracle] finalize poll failed:", err.message);
    }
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

  let walletTimer = null;
  const walletPublicKey = process.env.ORACLE_HOT_WALLET_PUBLIC_KEY
    || (process.env.ORACLE_HOT_WALLET_SECRET
      ? Keypair.fromSecret(process.env.ORACLE_HOT_WALLET_SECRET).publicKey()
      : null);
  if (walletPublicKey) {
    const rpcUrl = process.env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
    const walletServer = new SorobanRpc.Server(rpcUrl, { allowHttp: true });
    const walletFloor = Number(process.env.ORACLE_HOT_WALLET_MIN_FLOOR_XLM) || 50;
    const checkWallet = async () => {
      try {
        const status = await checkHotWalletBalance(walletServer, walletPublicKey, walletFloor);
        metrics.walletBalance = status.balance;
        metrics.walletLow = status.isLow;
        if (status.isLow) {
          console.warn(
            `[wallet-monitor] low hot-wallet balance: ${status.balance} XLM < ${status.minFloor} XLM`,
          );
        }
      } catch (err) {
        console.error(`[wallet-monitor] failed: ${err.message}`);
      }
    };
    await checkWallet();
    walletTimer = setInterval(checkWallet, HEARTBEAT_MS);
  } else {
    console.warn("[wallet-monitor] disabled: set ORACLE_HOT_WALLET_PUBLIC_KEY or ORACLE_HOT_WALLET_SECRET");
  }

  const server = http
    .createServer((req, res) => {
      if (req.url === "/metrics") {
        res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
        res.end(renderPrometheusMetrics());
        return;
      }
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/health") {
        res.end(JSON.stringify({
            status: "ok",
            ...metrics,
            bondEscrow: guard?.status ?? null,
          }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    })
    .listen(HEALTH_PORT);

  const shutdown = async (signal) => {
    if (stopping) {
      return;
    }
    stopping = true;
    console.log(`[oracle] ${signal} received, shutting down`);
    clearTimeout(timer);
    clearTimeout(finalizeTimer);
    clearInterval(heartbeat);
    clearInterval(walletTimer);
    stopCouncilMonitor?.();
    stopBondAudit?.();
    server.close();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await Promise.all([loop(), finalizeLoop()]);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run();
}
